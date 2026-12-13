const {test}=require("node:test");
const assert=require("node:assert/strict");
const {mkdtemp,rm}=require("node:fs/promises");
const {tmpdir}=require("node:os");
const {join}=require("node:path");
const {serve,call}=require("./index.cjs");

test("one daemon owns a directory, drains active jobs and restarts independently",async t=>{
  const root=await mkdtemp(join(tmpdir(),"af-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let active=1,draining=false,stops=0;
  const server={pendingWrites:()=>0,summary:()=>({active}),isDraining:()=>draining,drain:()=>{draining=true;},
    shutdown:()=>stops++,server:{close(){},closeAllConnections(){}}};
  const start=async publish=>{
    publish([{deviceId:"other",deviceKey:"not-for-renderer"}]);
    return {port:1234,server,account:{close(){}}};
  };
  const launch=async()=>{
    const {promise,resolve}=Promise.withResolvers();
    const daemon=await serve({root,start,exit:resolve,version:"0.2.0"});
    return {...daemon,exit:promise};
  };
  const first=await launch();
  const status=await call(root,"status");
  assert.equal(status.connections,1);
  assert.ok(!JSON.stringify(status).includes("not-for-renderer"));
  await assert.rejects(launch(),/already-running/);
  await assert.rejects(call(root,"stop"),/daemon-busy/);
  assert.equal(stops,0);
  assert.equal((await call(root,"status")).draining,true);
  active=0;
  await call(root,"restart");
  assert.equal(await first.exit,75);
  const second=await launch();
  assert.notEqual((await call(root,"status")).instanceId,status.instanceId);
  await call(root,"stop");
  assert.equal(await second.exit,0);
  assert.equal(stops,2);
});
