import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Store, type AppConfig } from "@agentfabric/core";
import { makeFixtures, useBins } from "@agentfabric/core/testkit";
import { createServer } from "./app.js";
import { parseGeneratedTitle, provisionalTaskTitle } from "./taskTitles.js";

test("title validation handles Unicode and refuses multiline and labelled model output", () => {
  assert.equal(provisionalTaskTitle("  修复   任务标题\nstack trace"), "修复 任务标题");
  assert.equal(provisionalTaskTitle("🧩".repeat(70)), "🧩".repeat(63) + "…");
  assert.equal(parseGeneratedTitle("“修复标题刷新”\n"), "修复标题刷新");
  for (const text of ["", "标题：不写前缀", "Assistant: fix bug", "Short title\nExtra text", "🧩".repeat(65)]) {
    assert.equal(parseGeneratedTitle(text), undefined, text);
  }
});

test("workbench titles use an explicit text model without blocking runs or overriding rename", { timeout: 25000 }, async () => {
  const fx = makeFixtures();
  const restore = useBins(fx, { PI_CODING_AGENT_DIR: join(fx.dir, "pi-home") });
  const dataDir = join(fx.dir, "fabric"), path = join(fx.dir, "project");
  const requests: Array<{ body: any; respond: (content: string) => void; auth: string | undefined }> = [];
  const modelServer = httpServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    requests.push({ body, auth: req.headers.authorization, respond: (content) => {
      if (!res.destroyed) res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
    } });
  });
  modelServer.listen(0, "127.0.0.1");
  await once(modelServer, "listening");
  const modelOrigin = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`;
  await mkdir(path);
  await mkdir(dataDir);
  const config: AppConfig = {
    providers: [{ id: "test-titles", type: "openai-compatible", name: "Test local provider", baseUrl: modelOrigin,
      apiKey: "mock-fixture-key", models: [{ name: "fast" }] }],
  };
  await writeFile(join(dataDir, "config.json"), JSON.stringify(config));
  await (await Store.open(dataDir)).updateConfig(config); // same projection seed as server/index.ts
  const handle = await createServer({ dataDir, port: 0 });
  const server = handle.server!;
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const call = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${res.ok ? "" : await res.text()}`);
    return await res.json();
  };
  const waitFor = async (ok: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 150; i++) {
      if (await ok()) return;
      await delay(30);
    }
    assert.fail("Timed out waiting for the fixture");
  };
  const completed = (id: string) => waitFor(async () => {
    const run = await call(`/api/runs/${id}`);
    if (["pending", "starting", "running"].includes(run.status)) return false;
    assert.equal(run.status, "completed", run.error);
    return true;
  });
  const eventsAbort = new AbortController();
  try {
    const ws = await call("/api/workspaces", "POST", { type: "local", name: "Test", path });
    const payload = { workspaceId: ws.id, harness: "pi", harnessModel: "local/pi-fixture-model", titleMode: "auto" };
    const off = await call("/api/runs", "POST", { ...payload, prompt: "Naming not enabled" });
    assert.equal(off.task.title, "Naming not enabled");
    assert.equal(requests.length, 0);
    await call("/api/config", "PUT", { taskTitles: { enabled: true, providerId: "test-titles", modelId: "mod_fast" } });
    const events = await fetch(origin + "/api/tasks/title-events/stream", { headers, signal: eventsAbort.signal });
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    const manual = await call("/api/runs", "POST", { ...payload, prompt: "Old client title", title: "Explicit" });
    assert.equal(manual.task.title, "Explicit");
    assert.equal(requests.length, 0);
    const first = await call("/api/runs", "POST", { ...payload, prompt: "请修复超长任务的标题\n" + "字".repeat(2500) });
    assert.equal(first.task.title, "请修复超长任务的标题");
    await waitFor(() => requests.length === 1);
    await completed(first.run.id);
    assert.equal(requests[0].body.model, "fast");
    assert.equal(requests[0].auth, "Bearer mock-fixture-key");
    assert.equal(requests[0].body.tools, undefined);
    assert.equal(Array.from(JSON.parse(requests[0].body.messages[1].content).firstMessage).length, 1600);
    requests[0].respond("修复长任务的标题");
    let frames = "";
    while (!frames.includes(first.task.id)) {
      const frame = await reader.read();
      assert.equal(frame.done, false);
      frames += frame.value;
    }
    assert.equal((await call(`/api/tasks/${first.task.id}/thread`)).task.title, "修复长任务的标题");
    assert.equal((await call("/api/tasks")).find((task: any) => task.id === first.task.id).title, "修复长任务的标题");
    const second = await call("/api/runs", "POST", { ...payload, prompt: "Can be manually named" });
    await waitFor(() => requests.length === 2);
    await call(`/api/tasks/${second.task.id}`, "PATCH", { title: "My title" });
    requests[1].respond("Should not replace title");
    await completed(second.run.id);
    assert.equal((await call(`/api/tasks/${second.task.id}`)).title, "My title");
    const third = await call("/api/runs", "POST", { ...payload, prompt: "Malformed model output" });
    await waitFor(() => requests.length === 3);
    requests[2].respond("assistant: bad format");
    await completed(third.run.id);
    assert.equal((await call(`/api/tasks/${third.task.id}`)).title, "Malformed model output");
  } finally {
    eventsAbort.abort();
    handle.shutdown();
    server.closeAllConnections();
    modelServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => modelServer.close(() => resolve())),
    ]);
    restore();
    await rm(fx.dir, { recursive: true, force: true });
  }
});
