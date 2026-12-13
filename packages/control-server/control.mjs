import {execFileSync} from "node:child_process";
import {copyFileSync,existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from "node:fs";
import {homedir} from "node:os";
import {join,resolve} from "node:path";
import {DatabaseSync,backup} from "node:sqlite";
import {randomBytes,scryptSync} from "node:crypto";
import {fileURLToPath} from "node:url";

process.umask(0o077);
const source=fileURLToPath(new URL(".",import.meta.url));
const root=process.env.FABRIC_CONTROL_HOME||join(homedir(),"Library/Application Support/AgentFabricControl");
const file=join(root,"control.db"), program=join(root,"control.cjs");
const label="com.agentfabric.control", domain="gui/"+process.getuid(), target=domain+"/"+label;
const plist=join(homedir(),"Library/LaunchAgents",label+".plist");
const ctl=(...args)=>execFileSync("launchctl",args,{stdio:"pipe",encoding:"utf8"});
const loaded=()=>{try{ctl("print",target);return true;}catch{return false;}};
async function stop(){
  if(!loaded())return;
  ctl("bootout",target);
  // launchctl can still report the retiring job immediately after bootout.
  for(let i=0;i<100;i++){
    if(!loaded())return;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error("control-stop-timeout");
}
const start=()=>{if(!loaded())ctl("bootstrap",domain,plist);};
const readPassword=async()=>{
  if(process.stdin.isTTY)throw Error("pipe-password-on-stdin");
  let pw="";for await(const chunk of process.stdin)pw+=chunk;
  pw=pw.replace(/\r?\n$/,"");
  if(pw.length<10||pw.length>1024)throw Error("invalid-password");
  return pw;
};
async function snapshot(){
  const dest=join(root,"backups",Date.now()+".db");
  const db=new DatabaseSync(file,{readOnly:true});
  try{await backup(db,dest);}finally{db.close();}
  console.log(dest);
}
const op=process.argv[2];
if(op==="build"){
  const {build}=await import("esbuild");
  for(const [name,entry] of [["control","main"],["provision","provision"]])
    await build({entryPoints:[join(source,"../server/src/remote",entry+".ts")],bundle:true,platform:"node",target:"node24",outfile:join(source,"dist",name+".cjs")});
  process.exit(0);
}
for(const folder of [root,join(root,"backups"),join(root,"logs")])mkdirSync(folder,{recursive:true,mode:0o700});
if(op==="install"){
  const origin=process.env.FABRIC_RELAY_ORIGIN;
  if(!origin || new URL(origin).origin!==origin || !origin.startsWith("https://"))throw Error("https-origin-required");
  const port=Number(process.env.FABRIC_RELAY_PORT||18787);
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error("invalid-port");
  if(!existsSync(file))execFileSync(process.execPath,[join(source,"dist/provision.cjs")],{input:await readPassword(),env:{...process.env,FABRIC_ACCOUNT_FILE:file}});
  else await snapshot();
  mkdirSync(join(homedir(),"Library/LaunchAgents"),{recursive:true});
  const config={Label:label,ProgramArguments:[process.execPath,program],WorkingDirectory:root,RunAtLoad:true,KeepAlive:true,ThrottleInterval:10,
    EnvironmentVariables:{FABRIC_RELAY_ORIGIN:origin,FABRIC_RELAY_BIND:"127.0.0.1",FABRIC_RELAY_PORT:String(port),FABRIC_ACCOUNT_FILE:file},
    StandardOutPath:join(root,"logs/out.log"),StandardErrorPath:join(root,"logs/err.log")};
  copyFileSync(join(source,"dist/control.cjs"),program+".tmp");
  const xml=execFileSync("plutil",["-convert","xml1","-o","-","--","-"],{input:JSON.stringify(config)});
  await stop();renameSync(program+".tmp",program);
  writeFileSync(plist,xml);start();
}else if(op==="backup")await snapshot();
else if(op==="restore" || op==="reset-password"){
  const pw=op==="reset-password"?await readPassword():null;
  const saved=pw?null:resolve(process.argv[3]);
  if(saved){
    const db=new DatabaseSync(saved,{readOnly:true});
    try{
      if(db.prepare("PRAGMA integrity_check").get().integrity_check!=="ok" || !db.prepare("SELECT id FROM users JOIN credentials ON users.id=credentials.userId").get())throw Error("invalid-backup");
    }finally{db.close();}
  }
  const running=loaded();
  await stop();
  if(existsSync(file))await snapshot();
  if(saved){copyFileSync(saved,file+".restore");renameSync(file+".restore",file);}
  const db=new DatabaseSync(file);
  try{
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; DELETE FROM devices;");
    if(pw){
      const salt=randomBytes(32).toString("hex");
      db.prepare("UPDATE credentials SET salt=?,hash=?").run(salt,scryptSync(pw,salt,64).toString("hex"));
    }
    db.exec("COMMIT");
  }finally{db.close();}
  if(running)start();
}else if(op==="status")console.log(ctl("print",target).split("\n").filter(line=>/state =|pid =/.test(line)).join("\n"));
else if(op==="start")start();
else if(op==="stop")await stop();
else throw Error("unknown-control-command");
