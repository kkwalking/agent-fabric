/**
 * Tests for host proxy environment variables and disabled or incomplete settings.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProxyEnv } from "./proxy.js";

test("proxy disabled or absent injects nothing", () => {
  assert.deepEqual(buildProxyEnv(undefined), {});
  assert.deepEqual(buildProxyEnv({}), {});
  assert.deepEqual(buildProxyEnv({ enabled: false, host: "127.0.0.1", port: 7890 }), {});
});

test("incomplete or out-of-range proxy config injects nothing", () => {
  assert.deepEqual(buildProxyEnv({ enabled: true }), {});
  assert.deepEqual(buildProxyEnv({ enabled: true, host: "  ", port: 7890 }), {});
  assert.deepEqual(buildProxyEnv({ enabled: true, host: "127.0.0.1" }), {});
  assert.deepEqual(buildProxyEnv({ enabled: true, host: "127.0.0.1", port: 0 }), {});
  assert.deepEqual(buildProxyEnv({ enabled: true, host: "127.0.0.1", port: 70000 }), {});
});

test("enabled http proxy sets the standard variable set plus NO_PROXY", () => {
  const env = buildProxyEnv({ enabled: true, scheme: "http", host: "127.0.0.1", port: 7890 });
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) {
    assert.equal(env[name], "http://127.0.0.1:7890", name);
  }
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(env.no_proxy, "localhost,127.0.0.1,::1");
});

test("socks5 scheme is honored", () => {
  const env = buildProxyEnv({ enabled: true, scheme: "socks5", host: "proxy.lan", port: 7891 });
  assert.equal(env.HTTPS_PROXY, "socks5://proxy.lan:7891");
});
