import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";

type BrowserSession = {
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  run: (expression: string) => Promise<any>;
  until: <T>(read: () => Promise<T>, good: (value: T) => boolean) => Promise<T>;
  step: (value: string) => void;
};

export async function withTestChromium(chromium: string, profile: string, verify: (session: BrowserSession) => Promise<void>) {
  const chrome = spawn(chromium, ["--headless", "--disable-dev-shm-usage", "--remote-debugging-port=0",
    // The test runner is already isolated; invocation is explicit and never shipped with the relay.
    ...(process.env.FABRIC_TEST_CHROMIUM_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  const exited = new Promise<void>((resolve, reject) => { chrome.once("close", () => resolve()); chrome.once("error", reject); });
  let ws: WebSocket | undefined;
  let detail = "starting DevTools";
  try {
    async function until<T>(read: () => Promise<T>, good: (value: T) => boolean): Promise<T> {
      for (let i = 0; i < 100; i++) {
        const value = await read();
        if (good(value)) return value;
        if (chrome.exitCode !== null) break;
        await delay(75);
      }
      assert.fail(`Browser failed while ${detail}`);
    }
    const info = await until(() => readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => ""), Boolean);
    const base = `http://127.0.0.1:${info.split("\n")[0]}`;
    const pages: { type: string; webSocketDebuggerUrl: string }[] = await (await fetch(base + "/json/list")).json();
    const target = pages.find((x) => x.type === "page");
    assert.ok(target);
    const cdp = ws = new WebSocket(target.webSocketDebuggerUrl);
    await once(cdp, "open");
    let id = 0;
    const send = (method: string, params = {}): Promise<any> => {
      const next = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cdp.off("message", listener);
          reject(new Error(`CDP timeout: ${method}`));
        }, 4500);
        const listener = (line: Buffer) => {
          const value = JSON.parse(line.toString());
          if (value.id !== next) return;
          clearTimeout(timer);
          cdp.off("message", listener);
          if (value.error) reject(new Error(value.error.message));
          else resolve(value.result);
        };
        cdp.on("message", listener);
        cdp.send(JSON.stringify({ id: next, method, params }));
      });
    };
    const run = async (expression: string) => {
      const response = await send("Runtime.evaluate", { expression, returnByValue: true });
      assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    await verify({ send, run, until, step: (value) => { detail = value; } });
  } finally {
    ws?.terminate();
    chrome.kill("SIGTERM");
    await exited;
  }
}

/** Optional smoke test for the standalone Web console. */
export async function verifyRemoteBrowser(chromium: string, profile: string, url: string, invite: string) {
  await withTestChromium(chromium, profile, async ({ send, run, until, step }) => {
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    step('navigating');
    await send("Page.navigate", { url });
    await until(() => run("document.getElementById('invite') !== null && document.readyState === 'complete'"), Boolean);
    step('pairing');
    await run(`document.getElementById('invite').value=${JSON.stringify(invite)}; document.getElementById('pair').requestSubmit()`);
    await until(() => run("!document.getElementById('console').hidden && document.getElementById('workspace').options.length > 0"), Boolean);
    step('starting a run');
    await run("document.getElementById('prompt').value='Browser smoke test'; document.getElementById('start').requestSubmit()");
    await until(() => run("document.getElementById('status').textContent === 'completed' && document.getElementById('output').textContent.includes('assistant:')"), Boolean);
    assert.equal(await run("document.documentElement.scrollWidth <= innerWidth"), true, "console must fit a mobile viewport");
    step('reloading a completed run');
    await send("Page.reload");
    await until(() => run("document.getElementById('console')?.hidden === false && document.getElementById('output').textContent.includes('assistant:')"), Boolean);
  });
}
