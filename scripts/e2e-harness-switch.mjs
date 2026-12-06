// npm run build:web; node --import tsx scripts/e2e-harness-switch.mjs
// Runs the production renderer against a disposable server and fixture CLIs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeFixtures, useBins } from "../packages/core/src/testkit.ts";
import { createServer } from "../packages/server/src/app.ts";

async function waitFor(fn, label) {
  const until = Date.now() + 12000;
  while (Date.now() < until) {
    const result = await fn();
    if (result) return result;
    await sleep(50);
  }
  throw new Error("Timed out: " + label);
}

const fx = makeFixtures();
const restore = useBins(fx, { FAKE_PI_SLEEP_MS: "2500", PI_CODING_AGENT_DIR: join(fx.dir, "pi-home") });
const dataDir = join(fx.dir, "data");
let server, handle, chrome, ws;
try {
  const path = join(fx.dir, "project");
  await mkdir(path);
  handle = await createServer({ dataDir, port: 0, staticDir: resolve("packages/web/dist") });
  server = handle.server;
  const base = "http://127.0.0.1:" + server.address().port;
  const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
  async function api(path, body) {
    const res = await fetch(base + "/api" + path, { method: body ? "POST" : "GET", headers: {
      Authorization: "Bearer " + token, "Content-Type": "application/json",
    }, body: body && JSON.stringify(body) });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify({ path, data }));
    return data;
  }
  const workspace = await api("/workspaces", { type: "local", name: "UI fixture", path });
  const { task, run: first } = await api("/runs", { workspaceId: workspace.id, harness: "pi", prompt: "Start in Pi." });
  const taskUrl = base + "/tasks/" + task.id;
  const profile = join(fx.dir, "chromium");
  chrome = spawn(process.env.CHROME_BIN ?? "chromium", [
    "--headless", "--no-sandbox", "--no-first-run", "--disable-dev-shm-usage", "--enable-unsafe-swiftshader",
    "--remote-debugging-port=0", "--user-data-dir=" + profile, taskUrl,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let chromeError = "";
  chrome.on("error", (e) => { chromeError += e.message; });
  chrome.stderr.on("data", (d) => { chromeError = (chromeError + d).slice(-2000); });
  const port = await waitFor(async () => {
    if (chrome.exitCode !== null || !chrome.pid) throw new Error("Chromium failed: " + chromeError);
    return (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0];
  }, "Chromium CDP");
  const target = await waitFor(async () => (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json())
    .find((tab) => tab.type === "page" && tab.url.startsWith(base)), "task browser tab");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");

  let seq = 0;
  async function evaluate(expression) {
    const id = ++seq;
    const response = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { ws.removeEventListener("message", listener); reject(new Error("CDP timed out")); }, 5000);
      function listener(event) {
        const message = JSON.parse(event.data);
        if (message.id !== id) return;
        ws.removeEventListener("message", listener);
        clearTimeout(timeout);
        if (message.error || message.result.exceptionDetails) reject(new Error(JSON.stringify(message)));
        else resolve(message.result.result.value);
      }
      ws.addEventListener("message", listener);
    });
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    return response;
  }
  const inspect = (js, label) => waitFor(() => evaluate(js), label);
  const click = (selector) => inspect(`(() => {const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return false; el.click(); return true;})()`, "click " + selector);
  const runs = () => api("/tasks/" + task.id + "/runs");
  const completed = (count) => waitFor(async () => {
    const current = await runs();
    return current.length === count && current.at(-1).status === "completed" && current.at(-1);
  }, "completed turn " + count);
  const picker = ".composer-combination";
  const combination = (harness, model) => `[role=dialog] button[data-harness="${harness}"][data-model="${model}"]`;
  const apply = "[role=dialog] .modal-actions .primary";
  const send = ".thread-composer .send";

  await click(picker);
  await click(combination("codex", "codex-fixture"));
  await click(apply);
  await inspect(`document.querySelector("${picker}")?.innerText.includes("codex-fixture")`, "staged combination");
  assert.equal((await runs()).length, 1, "closing the picker must not start or cancel a turn");
  assert.equal((await completed(1)).id, first.id);
  await evaluate("setTimeout(() => location.reload(), 0); true");
  await inspect(`document.querySelector("${picker}")?.innerText.includes("codex-fixture")`, "pending choice survives reload");
  assert.equal(await evaluate('Boolean(document.querySelector(".turn .handoff-banner"))'), false);

  async function sendText(text) {
    const textarea = ".thread-composer textarea";
    await inspect(`(() => { const node = document.querySelector("${textarea}");
      if (!node) return false;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(node, ${JSON.stringify(text)});
      node.dispatchEvent(new Event("input", { bubbles: true })); return true;
    })()`, "write the follow-up");
    await click(send);
  }

  await sendText("Switch to Codex.");
  const second = await completed(2);
  assert.equal(second.harness, "codex");
  assert.equal(second.harnessModel, "codex-fixture");
  await inspect('document.querySelector(".turn .handoff-banner")?.innerText.includes("→")', "in-thread switch marker");
  await click(picker);
  await click(combination("pi", "local/pi-fixture-model"));
  await inspect('Boolean(document.querySelector("[role=dialog] .combination-fresh"))', "parked session controls");
  await click(apply);
  await sendText("Resume Pi with the intervening context.");
  const third = await completed(3);
  assert.equal(third.harness, "pi");
  assert.equal(third.harnessModel, "local/pi-fixture-model");
  assert.equal(third.continuity, "resume");
  const handoff = await api("/handoffs/" + third.previousHandoffId);
  assert.deepEqual(handoff.generation.coveredRunIds, [second.id]);
  await inspect('document.querySelectorAll(".turn .handoff-banner").length === 2', "both switches remain in the conversation");
  await inspect('Boolean(document.querySelector(".turn .turn-run"))', "run details remain in the conversation");
  console.log("Passed CDP: defer, reload, exact model, same conversation, parked delta, and run details.");
} finally {
  ws?.close();
  if (chrome?.pid && chrome.exitCode === null) {
    const exited = once(chrome, "exit");
    chrome.kill();
    await exited;
  }
  if (server) {
    handle.shutdown();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  restore();
  await rm(fx.dir, { recursive: true, force: true, maxRetries: 5 });
}
