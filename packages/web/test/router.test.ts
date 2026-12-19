import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePath } from "../src/router.js";

test("a removed Harness settings bookmark opens Appearance", () => {
  assert.deepEqual(parsePath("/settings/harness"), { view: "settings", section: "appearance" });
  assert.deepEqual(parsePath("/settings/general"), { view: "settings", section: "appearance" });
  assert.deepEqual(parsePath("/settings/notifications"), { view: "settings", section: "appearance" });
});

test("the remaining settings routes stay accessible", () => {
  for (const section of ["appearance", "account", "devices-remote", "daemon", "llm", "proxy", "mcp", "trash", "about"]) {
    assert.deepEqual(parsePath(`/settings/${section}`), { view: "settings", section });
  }
});

test("native sessions and usage open inside Settings, including their existing URLs", () => {
  for (const section of ["sessions", "usage"]) {
    const expected = { view: "settings", section };
    assert.deepEqual(parsePath(`/settings/${section}`), expected);
    assert.deepEqual(parsePath(`/${section}`), expected);
  }
});

test("handoff views remain directly reachable without sidebar navigation", () => {
  assert.deepEqual(parsePath("/handoffs"), { view: "handoffs" });
  assert.deepEqual(parsePath("/handoffs/example"), { view: "handoff", id: "example" });
});
