import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { directHost } from "./remote/direct.js";
import { openDesktopProxy, probeDesktop } from "./remote/device-client.js";
import { key } from "./remote/device-wire.js";
import { discoverDesktops, pairDirect, parseNetwork, verificationCode } from "./remote/tailnet.js";

test("discovery restricts addresses to connected Macs owned by the same user", () => {
  const mac = { ID:"mini", HostName:"Mac mini", OS:"macOS", UserID:1, Online:true, TailscaleIPs:["100.64.0.2"] };
  const self = {...mac, ID:"air", TailscaleIPs:["100.64.0.1"]};
  const status = { BackendState:"Running", Self:self, Peer:{
    mac, other:{...mac,UserID:2}, tagged:{...mac,Tags:["tag:example"]}, offline:{...mac,Online:false},
    wrong:{...mac,OS:"linux"}, outside:{...mac,TailscaleIPs:["192.168.0.9"]}, self,
  }};
  assert.deepEqual(parseNetwork(status).peers, [{id:"mini", label:"Mac mini", ip:"100.64.0.2"}]);
  assert.throws(()=>parseNetwork({...status,BackendState:"Stopped"}), /tailscale-offline/);
  assert.throws(()=>parseNetwork({...status,Self:{...self,UserID:null}}), /tailscale-identity/);
});

test("direct TLS discovers, requests consent, pins, restores and revokes a single paired Mac", {timeout:20000}, async()=>{
  const dir = await mkdtemp(join(tmpdir(),"af-direct-"));
  const mini = {id:"mini",label:"Mac mini",ip:"127.0.0.1"};
  const air = {id:"air",label:"Air",ip:"127.0.0.1"};
  const client = async()=>({self:air,peers:[mini]});
  let connected = true;
  const server = async()=>({self:mini,peers:connected ? [air] : []});
  const http = createServer((_req,res)=>res.end("mini"));
  http.listen(0,"127.0.0.1");
  await once(http,"listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const device = key();
  let count = 0, code = "";
  const summary = {active:0,tasks:[]};
  const make = () => directHost(dir,address.port,()=>summary,async (peer,shown)=>{
    assert.equal(peer.id,air.id);
    count++;
    return shown === code;
  },server);
  let host = make();
  let proxy: Awaited<ReturnType<typeof openDesktopProxy>> | undefined;
  try {
    await host.start();
    assert.equal(host.status().enabled,false);
    await host.start(true);
    assert.equal(host.status().online,true);
    const [target] = await discoverDesktops(client);
    assert.equal(target.label,mini.label);
    assert.equal(count,0);
    assert.equal(host.status().devices.length,0);
    await assert.rejects(pairDirect({...target,fingerprint:key()},device,client),/host-identity-mismatch/);
    await assert.rejects(pairDirect(target,key(),client),/pair-denied/);
    assert.equal(host.status().devices.length,0);
    host.close();
    host=make();
    await host.start();
    code = verificationCode(device,target.fingerprint);
    const profile = await pairDirect(target,device,client);
    assert.equal(count,2);
    await pairDirect(target,device,client);
    assert.equal(count,2);
    assert.deepEqual(await probeDesktop(profile,client),summary);
    assert.ok(!JSON.stringify(host.status()).includes(device));
    host.close();
    host=make();
    await host.start();
    assert.deepEqual(await probeDesktop(profile,client),summary);
    proxy=await openDesktopProxy(profile,client);
    const get = () => fetch(proxy!.origin,{headers:{[proxy!.header]:proxy!.windowKey}});
    assert.equal(await (await get()).text(),"mini");
    assert.equal(host.status().devices[0].active,true);
    host.revoke(air.id);
    await assert.rejects(probeDesktop(profile,client),/device-denied/);
    assert.equal((await get()).status,502);
    connected=false;
    assert.deepEqual(await discoverDesktops(client),[]);
    await host.disable();
    assert.deepEqual(await discoverDesktops(client),[]);
    assert.equal(host.status().enabled,false);
  } finally {
    proxy?.close();
    host.close();
    http.close();
    http.closeAllConnections();
    await rm(dir,{recursive:true,force:true});
  }
});
