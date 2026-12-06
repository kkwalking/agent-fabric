import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePath } from "../src/router.js";

test("a removed Harness settings bookmark opens General", () => {
  assert.deepEqual(parsePath("/settings/harness"), { view: "settings", section: "general" });
});

test("the remaining settings routes stay accessible", () => {
  for (const section of ["general", "llm", "proxy", "notifications", "trash", "about"]) {
    assert.deepEqual(parsePath(`/settings/${section}`), { view: "settings", section });
  }
});
