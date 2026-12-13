// The control socket is private to the macOS login session. Never expose it via the relay.
const fs = require("node:fs");
const {join} = require("node:path");
const http = require("node:http");
const {randomUUID} = require("node:crypto");
const {DatabaseSync} = require("node:sqlite");
const {execFileSync,spawn} = require("node:child_process");
const {setTimeout: delay} = require("node:timers/promises");
const label = "com.agentfabric.daemon";
const domain = "gui/"+process.getuid();
const socketPath = root => join(root,"runtime","control.sock");

function call(root,action,args={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socketPath(root),path:"/manage",method:"POST",agent:false},res=>{
      let result="";
      res.setEncoding("utf8");
      res.on("data",chunk=>result+=chunk);
      res.on("error",reject);
      res.on("end",()=>{
        try {
          const {error,data}=JSON.parse(result);
          if(error) reject(Error(error)); else resolve(data);
        } catch(e) {reject(e);}
      });
    });
    req.setTimeout(action.startsWith("account-")?120000:5000,()=>req.destroy(Error("daemon-timeout")));
    req.on("error",reject);
    req.end(JSON.stringify({action,args}));
  });
}

async function serve({root,start,exit,version,preferences}) {
  const runtime=join(root,"runtime");
  fs.mkdirSync(runtime,{recursive:true,mode:0o700});
  const st=fs.lstatSync(runtime);
  if(!st.isDirectory() || st.uid!==process.getuid() || (st.mode & 0o077)) throw Error("daemon-unsafe-runtime");
  const lock=new DatabaseSync(join(runtime,"owner.sqlite"));
  try {lock.exec("BEGIN EXCLUSIVE");} catch {lock.close();throw Error("daemon-already-running");}
  const instanceId=randomUUID(), startedAt=Date.now();
  let profiles=[], cached=[],erase=false, backend, timer, ending=false;
  const publish=(rows,clear=true,offline=[])=>{profiles=rows;cached=offline;erase=clear;};
  function status(){
    const active=backend.server.summary().active+backend.server.pendingWrites();
    return {version,protocol:2,instanceId,startedAt,active,connections:profiles.length,port:backend.port,
      draining:backend.server.isDraining()};
  }
  const socket=http.createServer(async(req,res)=>{
    if(req.method!=="POST" || req.url!=="/manage") {res.writeHead(404).end();return;}
    try{
      req.setEncoding("utf8");
      let input="";
      for await(const chunk of req) {
        input+=chunk;
        if(input.length>1024*1024) throw Error("daemon-input-too-large");
      }
      const {action,args}=JSON.parse(input);
      let data;
      if(action==="status") data=status();
      else if(action==="snapshot") data={...status(),secret:backend.secret,profiles,cached,erase,summary:backend.server.summary()};
      else if(action==="preferences") preferences(args);
      else if(action==="resume") backend.account.resume();
      else if(action.startsWith("account-")) data=await backend.account.command(action,args);
      else if(["stop","restart","drain"].includes(action)){
        backend.server.drain();
        if(action==="drain") data=status();
        else {
          if(status().active && !args.force) throw Error("daemon-busy");
          res.once("finish",()=>stop(action==="restart"?75:0));
        }
      } else throw Error("unknown-daemon-action");
      res.end(JSON.stringify({data}));
    }catch(error){res.end(JSON.stringify({error:error.message}));}
  });
  function stop(code=0){
    if(ending)return;
    ending=true;
    clearInterval(timer);
    socket.close();
    backend.account.close();
    backend.server.shutdown();
    backend.server.server.close();
    backend.server.server.closeAllConnections();
    setTimeout(()=>{lock.close();exit(code);},350);
  }
  try{
    backend=await start(publish,()=>{
      backend.server.drain();
      timer??=setInterval(()=>{if(!status().active)stop(75);},500);
    });
    fs.rmSync(socketPath(root),{force:true});
    await new Promise((resolve,reject)=>{
      socket.once("error",reject);
      socket.listen(socketPath(root),resolve);
    });
    return {stop,backend};
  }catch(e){lock.close();throw e;}
}

function register(binary,home,automatic=true,load=true){
  const dir=join(home,"Library","LaunchAgents");
  const file=join(dir,label+".plist");
  const logs=join(home,"Library","Logs","AgentFabric");
  fs.mkdirSync(dir,{recursive:true});
  fs.mkdirSync(logs,{recursive:true,mode:0o700});
  const log=join(logs,"daemon.log");
  if(fs.existsSync(log)&&fs.statSync(log).size>5*1024*1024) fs.renameSync(log,log+".1");
  const esc=s=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  const xml=`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${esc(binary)}</string><string>--fabric-daemon</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>5</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${esc(log)}</string>
<key>StandardErrorPath</key><string>${esc(log)}</string>
</dict></plist>`;
  if(!automatic){fs.rmSync(file,{force:true});return;}
  fs.writeFileSync(file,xml,{mode:0o600});
  if(!load)return;
  const ctl=(...args)=>execFileSync("/bin/launchctl",args,{stdio:"pipe"});
  try{ctl("print",domain+"/"+label);}catch{ctl("bootstrap",domain,file);return;}
  ctl("kickstart",domain+"/"+label);
}

async function connect({root,binary,home,automatic,packaged,version}){
  const read=async()=>{
    const state=await call(root,"snapshot");
    if(state.protocol!==2 || state.version!==version)throw Error("protocol-incompatible");
    return state;
  };
  try{return await read();}catch(e){if(!["ENOENT","ECONNREFUSED"].includes(e.code)) throw e;}
  if(automatic)register(binary,home);
  else {
    const child=spawn(binary,[...packaged?[]:[process.argv[1]],"--fabric-daemon"],{
      detached:true,stdio:"ignore",env:{...process.env,AGENTFABRIC_DATA_DIR:root}
    });
    child.unref();
  }
  for(let i=0;i<150;i++){
    await delay(150);
    try{return await read();}catch(e){if(!["ENOENT","ECONNREFUSED"].includes(e.code)) throw e;}
  }
  throw Error("daemon-unavailable");
}
module.exports={serve,register,call,connect};
