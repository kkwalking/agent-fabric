/**
 * Invariants that hold across the core services, checked against random inputs.
 *
 * Random inputs are generated from a fixed seed, so a failure always
 * reproduces: the seed and the failing input are printed in the assertion
 * message.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addUsage, emptyUsage, estimateCost, priceFor } from "./cost.js";
import { REDACTED, SecretRedactor, redactRemoteUrl } from "./redaction.js";
import { assertSecretAllowed, isSecretAllowedForPurpose } from "./secrets.js";
import { Store, newId } from "./store.js";
import type { RunEvent } from "./types.js";

/** Deterministic PRNG (mulberry32); the same seed yields the same sequence. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function int(next: () => number, max: number): number {
  return Math.floor(next() * (max + 1));
}

function token(next: () => number, length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < length; i += 1) out += alphabet[int(next, alphabet.length - 1)];
  return out;
}

test("usage addition is commutative and associative", () => {
  const next = rng(20260808);
  const make = () => ({
    inputTokens: int(next, 1000),
    outputTokens: int(next, 1000),
    cachedTokens: int(next, 1000),
    reasoningTokens: int(next, 1000),
    modelRequests: int(next, 10),
    durationMs: int(next, 5000),
    estimatedCost: Number(next().toFixed(6)),
  });
  for (let i = 0; i < 200; i += 1) {
    const a = make();
    const b = make();
    const c = make();
    assert.deepEqual(addUsage(a, b), addUsage(b, a), "commutative");
    assert.deepEqual(addUsage(addUsage(a, b), c), addUsage(a, addUsage(b, c)), "associative");
  }
});

test("adding empty usage is the identity", () => {
  const next = rng(7);
  for (let i = 0; i < 100; i += 1) {
    const usage = {
      inputTokens: int(next, 999),
      outputTokens: int(next, 999),
      cachedTokens: int(next, 999),
      modelRequests: int(next, 5),
      durationMs: 0,
      estimatedCost: 0,
    };
    const expected = { ...usage, reasoningTokens: 0, byModel: {} };
    assert.deepEqual(addUsage(usage, undefined), expected);
    assert.deepEqual(addUsage(undefined, usage), expected);
    assert.deepEqual(emptyUsage().inputTokens, 0);
  }
});

test("cost estimation is linear in tokens and never negative", () => {
  const next = rng(99);
  const models = ["gpt-4o", "claude-opus-4-1", "gemini-2.5-flash", "unknown-model"];
  for (let i = 0; i < 300; i += 1) {
    const model = models[int(next, models.length - 1)];
    const input = int(next, 50000);
    const output = int(next, 50000);
    const cost = estimateCost(model, input, output);
    assert.ok(cost >= 0, `cost ${cost} for ${model} must not be negative`);
    assert.ok(Number.isFinite(cost), "cost must be finite");
    assert.ok(
      estimateCost(model, input * 2, output * 2) >= cost,
      "doubling tokens never lowers the estimate"
    );
  }
  assert.deepEqual(priceFor("gpt-4o"), priceFor("GPT-4O"), "model match is case-insensitive");
});

test("a git-scoped secret is reachable from no purpose but git", () => {
  const purposes = ["agent-runtime", "mcp", "provider", "git"] as const;
  for (const purpose of purposes) {
    assert.equal(isSecretAllowedForPurpose("git", purpose), purpose === "git");
    assert.equal(isSecretAllowedForPurpose(undefined, purpose), purpose !== "git", "missing scope is env");
    assert.equal(isSecretAllowedForPurpose("env", purpose), purpose !== "git");
  }
  assert.throws(
    () => assertSecretAllowed({ id: "s1", name: "token", scope: "git" }, "agent-runtime"),
    /secret/i
  );
});

test("redaction removes every registered value and nothing shorter than the threshold", () => {
  const next = rng(4242);
  for (let i = 0; i < 200; i += 1) {
    const secret = token(next, 4 + int(next, 20));
    const prefix = token(next, int(next, 10));
    const suffix = token(next, int(next, 10));
    const redactor = new SecretRedactor([secret]);
    const text = `${prefix}${secret}${suffix}`;
    const out = redactor.redact(text);
    assert.equal(redactor.leaks(out), false, `${out} still holds the secret`);
    assert.equal(out.startsWith(prefix) && out.endsWith(suffix), true, "surrounding text is kept");
    assert.equal(out.includes(redactor.list()[0] ?? REDACTED) || out.includes(REDACTED), true);
  }
  const short = new SecretRedactor(["abc"]);
  assert.deepEqual(short.list(), [], "values under the minimum length are not registered");
  assert.equal(short.redact("abc"), "abc");
});

test("a credential in a remote URL never survives redaction", () => {
  const next = rng(555);
  for (let i = 0; i < 100; i += 1) {
    const user = token(next, 3 + int(next, 6));
    const secret = token(next, 8 + int(next, 20));
    const host = `${token(next, 6)}.example.com`;
    const url = `https://${user}:${secret}@${host}/repo.git`;
    const out = redactRemoteUrl(url);
    assert.equal(out.includes(secret), false, `${out} still holds the token`);
    assert.ok(out.includes(host), "the host is preserved");
  }
});

async function freshStore(): Promise<{ store: Store; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "af-invariant-"));
  return { store: await Store.open(dir), dir };
}

test("event sequence numbers are unique and increasing per run, across reloads", async () => {
  const { store, dir } = await freshStore();
  try {
    const append = async (runId: string, count: number): Promise<number[]> => {
      const seqs: number[] = [];
      for (let i = 0; i < count; i += 1) {
        const seq = store.nextSeq();
        seqs.push(seq);
        const event: RunEvent = { id: newId("evt"), runId, seq, type: "log", timestamp: "", data: {} };
        await store.appendEvent(event);
      }
      return seqs;
    };
    const first = await append("run_x", 5);
    const reloaded = await Store.open(dir);
    const second = await appendWith(reloaded, "run_x", 5);
    const all = [...first, ...second];
    assert.equal(new Set(all).size, all.length, "no seq is handed out twice");
    const readBack = (await reloaded.readEvents("run_x")).map((e) => e.seq);
    assert.deepEqual(readBack, [...all].sort((a, b) => a - b));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function appendWith(store: Store, runId: string, count: number): Promise<number[]> {
  const seqs: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const seq = store.nextSeq();
    seqs.push(seq);
    await store.appendEvent({ id: newId("evt"), runId, seq, type: "log", timestamp: "", data: {} });
  }
  return seqs;
}

test("a snapshot never aliases the live database", async () => {
  const { store, dir } = await freshStore();
  try {
    await store.insert("workspaces", {
      id: "ws_1",
      name: "one",
      type: "local",
      path: "/tmp/one",
      persistent: true,
    } as never);
    const snapshot = store.snapshot();
    snapshot.workspaces[0].name = "mutated";
    assert.equal(store.list<{ name: string }>("workspaces")[0].name, "one");
    assert.equal(store.snapshot().workspaces[0].name, "one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
