import { Store } from "@agentfabric/core";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "./app.js";

test("independent readers see committed empty workspaces, mutations and reconnect barriers", {timeout:10000}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "catalog-"));
  const store=await Store.open(dataDir);
  const now=new Date().toISOString();
  await store.replaceCollection("tasks",Array.from({length:81},(_,i)=>({
    id:"task_"+i,title:"Task "+i,prompt:"private text",createdAt:now,
  })));
  const host = await createServer({dataDir, port:0});
  const server = host.server!;
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = { authorization:"Bearer " + (await readFile(join(dataDir,"token"),"utf8")).trim(), "content-type":"application/json" };
  const listen = async () => {
    const response = await fetch(base+"/api/catalog/stream",{headers,signal: AbortSignal.timeout(8000)});
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    return async () => {
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary < 0) {
          const next = await reader.read();
          assert.ok(!next.done);
          buffer += next.value;
          continue;
        }
        const frame = buffer.slice(0,boundary);
        buffer = buffer.slice(boundary+2);
        if (frame.startsWith("data: ")) return JSON.parse(frame.slice(6));
      }
    };
  };
  try {
    assert.equal((await fetch(base+"/api/catalog/stream")).status,401);
    const catalog=await (await fetch(base+"/api/catalog",{headers})).json();
    assert.equal(catalog.tasks.length,81);
    assert.ok(!JSON.stringify(catalog).includes("private text"));
    const [air, mini] = await Promise.all([listen(),listen()]);
    const initial = await air();
    assert.ok(initial.ready);
    assert.deepEqual(await mini(),initial);
    const write = (method:string,path:string,body?:unknown)=>fetch(base+"/api/workspaces"+path,{headers,method,body:JSON.stringify(body)});
    const created = await write("POST","",{name:"Private workspace",type:"local",path:join(dataDir,"project")});
    assert.equal(created.status,201);
    const {id} = await created.json();
    const change = await mini();
    assert.equal(change.id,id);
    assert.equal(change.collection,"workspaces");
    assert.deepEqual(await air(),change);
    assert.ok(!JSON.stringify(change).includes("Private"));
    assert.equal((await write("PUT","/"+id,{name:"Renamed"})).status,200);
    const renamed = await mini();
    assert.equal(renamed.revision,change.revision+1);
    assert.equal((await (await listen())()).revision,renamed.revision);
    assert.equal((await (await fetch(base+"/api/workspaces",{headers})).json())[0].name,"Renamed");
    assert.ok((await write("DELETE","/"+id)).ok);
    assert.equal((await mini()).revision,renamed.revision+1);
    const deltaPath="/api/sync/changes?epoch="+initial.epoch+"&after="+initial.revision;
    const delta=await (await fetch(base+deltaPath,{headers})).json();
    assert.deepEqual(delta.changes.map((c:any)=>c.row?.name??null),["Private workspace","Renamed",null]);
    assert.equal(delta.hasMore,false);
    assert.equal((await fetch(base+"/api/sync/changes?epoch=wrong&after=0",{headers})).status,409);
    host.shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    const again=await createServer({dataDir,port:0});
    try {
      const url="http://127.0.0.1:"+(again.server!.address() as AddressInfo).port;
      const replay=await (await fetch(url+deltaPath,{headers})).json();
      assert.deepEqual(replay,delta);
    } finally {again.shutdown();again.server!.closeAllConnections();again.server!.close();}
  } finally {
    host.shutdown();
    server.closeAllConnections();
    server.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});
