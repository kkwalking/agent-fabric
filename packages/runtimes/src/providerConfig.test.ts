import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOpenCodeConfig, writePiModelsJson } from "./provider-config.js";
import type { Model, Provider } from "@agentfabric/core";

const provider: Provider = {
  id: "prov_test",
  name: "Local Gateway",
  type: "openai-completions",
  baseUrl: "http://127.0.0.1:3425",
  apiKeySecretId: "sec_test",
  apiKeyMasked: "***",
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const model: Model = {
  id: "mod_test",
  providerId: provider.id,
  name: "local-model",
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

test("writePiModelsJson preserves a host loopback endpoint", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "af-pc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = writePiModelsJson(dir, provider, [model]);
  const doc = JSON.parse(readFileSync(path, "utf8")) as {
    providers: Record<string, { baseUrl?: string }>;
  };
  assert.equal(doc.providers["local-gateway"].baseUrl, provider.baseUrl);
});

test("buildOpenCodeConfig preserves a host loopback endpoint", () => {
  const config = buildOpenCodeConfig({ provider, models: [model] });
  const entry = (config.provider as Record<string, { options: { baseURL: string } }>)["local-gateway"];
  assert.equal(entry.options.baseURL, provider.baseUrl);
});
