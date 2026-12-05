# Fabric Remote Access v1

This guide is for the limited browser console. For a paired macOS app with the
full host workbench, see [Desktop Remote Workbench](desktop-remote.md). The two
features have separate host configuration and device credentials.

Remote Access is **off by default**. It lets one paired browser send requests to one
Agent Fabric host through a **self-hosted, trusted relay**. Fabric initiates the
outbound WebSocket; do not expose Fabric's normal UI, admin API, token, or MCP
port. Use a dedicated relay hostname. The relay serves only its small remote
console, health check, host WebSocket and a fixed RPC entry point.

This is a trusted-device feature, not team sharing: the remote browser can run
natural-language instructions in the explicitly allowed local workspaces through
the selected Codex, Claude Code or Pi Harness. Use a scratch workspace first.
The runtime retains its usual permissions and provider configuration. A
workspace allowlist is not an OS sandbox, and an agent can include sensitive
information in its output. Anything in the shared remote console should be
appropriate for both the paired device and the relay operator.

## 1. Start a relay you control

Generate **two independent** random values locally, one as the host registration
key and one for browser pairing. This command prints an example; do not post the
generated values in an issue, commit, or chat:

```sh
node --input-type=module -e '
  import { createHash, randomBytes } from "node:crypto";
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const relayKey = randomBytes(32).toString("hex");
  const invite = randomBytes(32).toString("hex");
  console.log(JSON.stringify({
    relayKey, relayKeySha256: sha(relayKey), invite, pairingSha256: sha(invite),
    pairingExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
  }, null, 2));
'
```

On the relay server, run from the checkout after installing dependencies:

```sh
FABRIC_RELAY_ORIGIN=https://relay.example.com \
FABRIC_RELAY_HOST_KEY_SHA256=<relayKeySha256> npm run remote:relay
```

Terminate TLS at a reverse proxy on the relay server and pass HTTP and WebSocket
upgrades to `127.0.0.1:8787` (for example, a Caddy site with
`reverse_proxy 127.0.0.1:8787`). Keep the backend private, preserve the
Authorization and Origin headers, and disable proxy request/response body
logging. Store only the SHA-256 of the host registration key on the relay.
`FABRIC_RELAY_ORIGIN` must be the exact browser origin, without a trailing slash.

Docker option from the repository root:

```sh
docker build -f deploy/relay/Dockerfile -t fabric-relay .
docker run --rm -p 127.0.0.1:8787:8787 \
  -e FABRIC_RELAY_ORIGIN=https://relay.example.com \
  -e FABRIC_RELAY_HOST_KEY_SHA256=<relayKeySha256> fabric-relay
```

For local testing only, use `http://127.0.0.1:8787` with the Node command
and a matching `ws://127.0.0.1:8787/host` host link.

## 2. Enroll the Fabric host and pair a browser

In the Fabric host's own data directory (normally `~/.fabric` for
`npm start`), create `remote-access.json` with permissions `0600`.
Use existing workspace/Harness IDs from your local Fabric UI or CLI.

```json
{
  "relayUrl": "wss://relay.example.com/host",
  "relayKey": "<relayKey>",
  "pairingSha256": "<pairingSha256>",
  "pairingExpiresAt": "<pairingExpiresAt>",
  "workspaceIds": ["<local workspace id>"],
  "harnesses": ["codex", "claude-code", "pi"]
}
```

Start or restart Fabric on the execution machine. Keep it awake. Open the relay
URL in a trusted browser and paste **only the invite**, not the host registration
key. The invite can enroll one browser, expires for new enrollments, and is not
a device credential. Each tab in the same browser profile shares the enrolled
browser credential; this is not suitable for a shared browser.

To **revoke**, remove `remote-access.json` or replace `pairingSha256` and
`pairingExpiresAt` with a freshly generated invite (keep the relay key and URL).
The next request rechecks the host policy, including on an existing browser
session. Revocation does not cancel work already accepted. Replace the policy
atomically when editing a running host. Changing the relay address/key or
reenabling after boot with the file absent requires restarting the host. To rotate
the registration key, update the relay's configured hash too and restart the relay.
“Forget this browser” only drops the local credential; revoke on the host before
re-pairing.

## What the remote console supports

- List authorized workspaces, Harnesses and recent headless tasks; start Codex,
  Claude Code and Pi and read bounded conversation/progress output.
- Stop an individual run without undoing workspace changes.
- Continue the same task only if its current adapter has a compatible native
  session and can resume locally. There is no implicit handoff or new harness
  selection on follow-up. Use local Fabric for cross-harness handoff.
- Reconnect/catch up by event sequence; losing the browser or relay link does
  not itself stop work already accepted. Browser output is capped and recovers
  from Fabric, not the relay. If a write's reply is lost, submit the same action
  and unchanged instruction again in the same tab so it reuses its request ID.
  The host checks persisted receipts and run records. If it reports an unknown
  outcome, check local Fabric before submitting a different request.

There is no remote desktop, arbitrary PTY input, file browser, or remote approval
routing in this version. Existing Kanban PTY/ACP live controls remain in the
local UI; headless execution does not gain approval capability from the relay.
This feature does not change or forward the Skills-over-MCP endpoint.

Do not use an untrusted hosted relay. HTTPS/WSS protects the two transport hops,
not payloads from the relay operator; this version has no end-to-end encryption.
The relay keeps bounded in-memory request routing only. It never writes
transcripts to disk, but it handles plaintext in memory and serves the browser
code. Use a private tailnet/HTTPS endpoint or your own dedicated TLS reverse
proxy and authenticate any administrative access independently. Browser pairing
enables the explicit capability scope, not general administrative access.

### Upgrading from Runtime IDs

Replace the old runtimeIds allowlist with the corresponding harnesses keys. Preserve only the authorizations you intend to keep. Rebuild the Relay image so it serves the matching browser UI, then restart the host. Use harness and optional harnessModel for direct start RPCs. Desktop pairing configuration is unchanged.
