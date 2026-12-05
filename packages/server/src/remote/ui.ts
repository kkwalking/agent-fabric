export const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Fabric Remote</title><style>
:root{color-scheme:light dark}body{font:16px system-ui;max-width:54rem;margin:auto;padding:1rem}
section,form{margin-block:1rem}input,button,textarea,select{font:inherit;margin:.25rem;padding:.5rem;max-width:100%;box-sizing:border-box}
textarea{width:100%;height:5rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:55vh;overflow:auto;border:1px solid #8888;padding:.75rem}
#notice{min-height:2em}label{display:inline-block}button:disabled{opacity:.65}
</style><script src="/app.js" defer></script></head><body>
<h1>Agent Fabric Remote</h1><p id="notice" role="status" aria-live="polite"></p>
<form id="pair"><label>One-time pairing code <input id="invite" required autocomplete="off" type="password"></label><button>Pair</button></form>
<main id="console" hidden>
<button id="forget" type="button">Forget this browser</button>
<form id="start"><h2>Start a task</h2>
<label>Workspace <select id="workspace" required></select></label><label>Harness <select id="runtime" required></select></label>
<label for="prompt">Instruction</label><textarea id="prompt" maxlength="12000" required></textarea><button id="startButton">Start task</button></form>
<section><h2>Tasks</h2><label>Task <select id="tasks"></select></label><label>Run <select id="runs"></select></label>
<button id="refresh">Refresh</button><button id="stop" disabled>Stop run</button><p id="status"></p>
<pre id="output" tabindex="0"></pre>
<form id="continue"><label for="followup">Follow-up in the same native session</label><textarea id="followup" maxlength="12000" required></textarea>
<button id="continueButton" disabled>Continue task</button></form></section></main></body></html>`;

export const script = String.raw`
"use strict";
const el = (id) => document.getElementById(id);
const tokenSlot = "fabric.remote.device.v1";
const pendingSlot = "fabric.remote.write.v1";
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2,"0")).join("");
let deviceKey = localStorage.getItem(tokenSlot) || "";
let cursor = 0, currentRun = "", generation = 0, watching = false, write = false, selecting = 0;
function note(text) { el("notice").textContent = text; }
function paired() {
  el("pair").hidden = !!deviceKey; el("console").hidden = !deviceKey;
  if (deviceKey && sessionStorage.getItem(pendingSlot)) note("There is an unconfirmed write. Re-submit without changing the action or instruction to check its result.");
}
async function rpc(op, args = {}) {
  const response = await fetch("/rpc", {method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({op, args, deviceKey}), signal:AbortSignal.timeout(20000)});
  const value = await response.json();
  if (!value.ok) throw Object.assign(new Error(value.message), {code:value.code});
  return value.data;
}
function select(id, rows, label, wanted) {
  const box = el(id);
  const old = wanted ?? box.value;
  box.replaceChildren(...rows.map(x => new Option(label(x), x.id)));
  if (rows.some(x => x.id === old)) box.value = old;
}
async function catalog(wanted) {
  const {workspaces,harnesses,tasks} = await rpc("catalog");
  select("workspace", workspaces, x=>x.name);
  select("runtime", harnesses, x=>x.name + " (" + x.kind + ")");
  select("tasks", tasks, x=>x.title, wanted);
}
function switchRun(id) {
  if (id === currentRun) return;
  currentRun = id; generation++; cursor = 0; el("output").textContent = ""; el("status").textContent = "";
}
async function task(wanted) {
  const request = ++selecting;
  const taskId = el("tasks").value;
  if (!taskId) { select("runs", [], x=>x.id); switchRun(""); return; }
  const data = await rpc("task", {taskId});
  if (request !== selecting || taskId !== el("tasks").value) return;
  const runs = [...data.runs].reverse();
  select("runs", runs, x=>x.createdAt + " · " + x.status, wanted);
  switchRun(el("runs").value);
  el("continueButton").disabled = write || !data.canContinue;
}
async function updates() {
  if (!deviceKey || watching || document.hidden || !currentRun) return;
  const stamp = generation, id = currentRun;
  watching = true;
  try {
    await task(currentRun);
    if (stamp !== generation) return;
    let data;
    for (let page=0; page<8; page++) {
      data = await rpc("events",{runId:id,after:cursor});
      if (stamp !== generation) return;
      cursor = data.cursor;
      const output = el("output");
      const extra = data.events.map(e => (e.role || e.type) + ": " + e.text).join("\n");
      if (extra) output.textContent = (output.textContent + extra + "\n").slice(-130000);
      if (!data.more) break;
    }
    el("status").textContent = data.run.status;
    el("stop").disabled = write || !["pending","starting","running"].includes(data.run.status);
    if (data.more) el("status").textContent += " · loading earlier events";
  } catch (e) {
    el("stop").disabled = true; el("continueButton").disabled = true;
    if (!write) note(e.message);
  } finally { watching = false; }
}
function guard(fn) {
  return (event) => { event?.preventDefault(); void Promise.resolve().then(fn).catch(e=>note(e.message)); };
}
el("pair").addEventListener("submit", guard(async () => {
  const slot = "fabric.remote.pair.pending";
  const candidate = sessionStorage.getItem(slot) || randomKey();
  sessionStorage.setItem(slot, candidate);
  await rpc("pair", {invite:el("invite").value.trim(),deviceKey:candidate});
  localStorage.setItem(tokenSlot, candidate); deviceKey=candidate;
  sessionStorage.removeItem(slot); el("invite").value="";
  note("Paired."); paired(); await catalog(); await task(); await updates();
}));
el("forget").addEventListener("click", () => {
  localStorage.removeItem(tokenSlot);
  sessionStorage.removeItem(pendingSlot);
  location.reload();
});
el("refresh").addEventListener("click",guard(async()=>{await catalog();await task();await updates();}));
el("tasks").addEventListener("change",guard(async()=>{switchRun("");await task("");await updates();}));
el("runs").addEventListener("change",guard(async()=>{switchRun(el("runs").value);await updates();}));
el("stop").addEventListener("click",guard(async()=>{
  if (write || !confirm("Stop this run? Workspace changes will remain.")) return;
  el("stop").disabled=true;
  await rpc("cancel",{runId:currentRun});await updates();
}));
async function mutate(op, args, field) {
  if (write) return;
  const signature = JSON.stringify([op,args]);
  // Store only the digest, not the prompt, between page reloads.
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature))),
    x => x.toString(16).padStart(2,"0")).join("");
  if (write) return;
  const old = JSON.parse(sessionStorage.getItem(pendingSlot) || "null");
  if (old && old.hash !== hash) throw new Error("An earlier write is unconfirmed. Re-submit that same action and instruction first, or check the host before clearing this browser tab.");
  const requestId = old?.requestId || randomKey();
  sessionStorage.setItem(pendingSlot,JSON.stringify({hash,requestId}));
  write = true; el("startButton").disabled=true; el("continueButton").disabled=true;
  try {
    const result = await rpc(op,{...args,requestId});
    sessionStorage.removeItem(pendingSlot); el(field).value="";
    note("Accepted on the Fabric host.");
    await catalog(result.taskId); await task(result.id);
  } catch (e) {
    if (["bad-request","not-found","scope-denied","device-denied","remote-disabled","resume-unavailable"].includes(e.code)) sessionStorage.removeItem(pendingSlot);
    throw e;
  } finally { write=false;el("startButton").disabled=false;void updates(); }
}
el("start").addEventListener("submit",guard(()=>mutate("start",{workspaceId:el("workspace").value,harness:el("runtime").value,prompt:el("prompt").value},"prompt")));
el("continue").addEventListener("submit",guard(()=>mutate("continue",{taskId:el("tasks").value,prompt:el("followup").value},"followup")));
paired();
if (deviceKey) guard(async()=>{await catalog();await task();await updates();})();
setInterval(updates, 2500);
document.addEventListener("visibilitychange",()=>{void updates();});
`;
