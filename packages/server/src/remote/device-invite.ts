import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isKey, key, relayOrigin } from "./device-wire.js";
import { DEVICE_CERT, DEVICE_CONFIG, DEVICE_PRIVATE_KEY } from "./device-host.js";
import { digest } from "./wire.js";

const dataDir = process.env.AGENTFABRIC_DATA_DIR ?? join(homedir(), ".fabric");
const origin = relayOrigin(process.argv[2] ?? "");
const relayKey = process.env.FABRIC_RELAY_HOST_KEY;
if (!isKey(relayKey)) throw new Error("Set FABRIC_RELAY_HOST_KEY to the 64-hex host registration key.");
const label = (process.argv[3] ?? "Mac mini").trim();
if (!label || label.length > 64 || /[\x00-\x1f\x7f]/.test(label)) throw new Error("Invalid host label.");
mkdirSync(dataDir, { mode: 0o700, recursive: true });
const scratch = mkdtempSync(join(dataDir, ".desktop-invite-"));
try {
  const cert = join(dataDir, DEVICE_CERT);
  const priv = join(dataDir, DEVICE_PRIVATE_KEY);
  if (!existsSync(cert) && !existsSync(priv)) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", join(scratch, DEVICE_PRIVATE_KEY), "-out", join(scratch, DEVICE_CERT), "-days", "365",
      "-subj", "/CN=Agent Fabric Desktop"], { stdio: "pipe" });
    chmodSync(join(scratch, DEVICE_PRIVATE_KEY), 0o600);
    renameSync(join(scratch, DEVICE_PRIVATE_KEY), priv);
    renameSync(join(scratch, DEVICE_CERT), cert);
  }
  const identity = new X509Certificate(readFileSync(cert));
  if (!existsSync(priv) || Date.parse(identity.validTo) <= Date.now()) throw new Error("Host certificate is invalid or expired. Remove the certificate and key before generating a new invite.");
  const fingerprint = identity.fingerprint256.replaceAll(":", "").toLowerCase();
  const invite = key();
  const route = key();
  const expires = Date.now() + 15 * 60_000;
  writeFileSync(join(scratch, DEVICE_CONFIG), JSON.stringify({ origin, relayKey, route, inviteHash: digest(invite), expires }) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(join(scratch, DEVICE_CONFIG), join(dataDir, DEVICE_CONFIG));
  // Only this string goes to the paired device; the relay registration key never leaves the host config.
  console.log("af1." + Buffer.from(JSON.stringify({ origin, route, fingerprint, label, invite })).toString("base64url"));
} finally { rmSync(scratch, { force: true, recursive: true }); }
