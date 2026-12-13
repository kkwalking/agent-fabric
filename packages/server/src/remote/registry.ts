import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isKey, key, relayOrigin } from "./device-wire.js";
import { digest, equalHash, record } from "./wire.js";

export const DEVICE_CONFIG = "remote-host.json";
export const DEVICE_CERT = "desktop-relay.crt";
export const DEVICE_PRIVATE_KEY = "desktop-relay.key";
export interface HostConfig { origin: string; relayKey: string; route: string; label: string }
export type Access = { kind: "desktop" } | {
  kind: "browser"; role: "read" | "operate"; approvals?: boolean; workspaceIds: string[]; harnesses: string[];
};
export interface Grant {
  id: string;
  label: string;
  access: Access;
  inviteHash: string;
  expires: number;
  deviceHash?: string;
  pairedAt?: number;
}
function labelOf(name: string) {
  if (typeof name !== "string" || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) {
    throw new Error("invalid-label: 请输入有效的设备名");
  }
  return name.trim();
}

export function publish(file: string, value: unknown) {
  const tmp = file + "." + key();
  try {
    writeFileSync(tmp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

export function hostConfig(dir: string): HostConfig | undefined {
  const file = join(dir, DEVICE_CONFIG);
  if (!existsSync(file)) return;
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (!isKey(raw.relayKey) || !isKey(raw.route)) throw new Error("invalid-host-config: 请重新设置远程主机");
  return { origin: relayOrigin(raw.origin), relayKey: raw.relayKey, route: raw.route, label: labelOf(raw.label) };
}

export function fingerprint(dir: string) {
  const cert = new X509Certificate(readFileSync(join(dir, DEVICE_CERT)));
  if (!existsSync(join(dir, DEVICE_PRIVATE_KEY)) || Date.parse(cert.validTo) <= Date.now()) {
    throw new Error("host-certificate-invalid: 主机证书已失效，请关闭远程访问并更新证书");
  }
  return cert.fingerprint256.replaceAll(":", "").toLowerCase();
}

export function configureHost(dir: string, origin: string, relayKey: string, label: string) {
  const previous = hostConfig(dir);
  if (!isKey(relayKey)) throw new Error("invalid-registration-key: 请输入 64 位十六进制注册密钥");
  const config = { origin: relayOrigin(origin), relayKey, label: labelOf(label), route: previous?.route ?? key() };
  if (previous && previous.origin !== config.origin) throw new Error("relay-change: 请先关闭远程访问，再更换中继");
  ensureIdentity(dir);
  publish(join(dir, DEVICE_CONFIG), config);
  return config;
}

export function ensureIdentity(dir: string) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const cert = join(dir, DEVICE_CERT), priv = join(dir, DEVICE_PRIVATE_KEY);
  if (!existsSync(cert) && !existsSync(priv)) {
    const scratch = mkdtempSync(join(dir, ".identity-"));
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
        "-keyout", join(scratch, DEVICE_PRIVATE_KEY), "-out", join(scratch, DEVICE_CERT), "-days", "365",
        "-subj", "/CN=Agent Fabric Desktop"], { stdio: "pipe" });
      chmodSync(join(scratch, DEVICE_PRIVATE_KEY), 0o600);
      renameSync(join(scratch, DEVICE_PRIVATE_KEY), priv);
      renameSync(join(scratch, DEVICE_CERT), cert);
    } finally { rmSync(scratch, { force: true, recursive: true }); }
  }
  return fingerprint(dir);
}

export function validateAccess(access: Access) {
  const ids = (a: unknown) => Array.isArray(a) && a.length > 0 && a.length <= 100 &&
    a.every(x => typeof x === "string" && x.length > 0 && x.length <= 160);
  if (!access || (access.kind !== "desktop" && !(access.kind === "browser" &&
    ["read", "operate"].includes(access.role) && ids(access.workspaceIds) && ids(access.harnesses) &&
    (!access.approvals || access.role === "operate" && access.approvals === true)))) {
    throw new Error("invalid-scope: 请选择手机权限、工作区和 Harness");
  }
}

// Each invitation has its own file. Consuming it is exclusive even if several
// connections arrive together. Revocation removes the invitation before the key.
export function registry(dir: string, config: HostConfig) {
  const folder = join(dir, "remote-devices", config.route);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = (id: string) => {
    if (!isKey(id)) throw new Error("invalid-device: 设备 ID 无效");
    return join(folder, id);
  };
  function read(id: string): Grant | undefined {
    const file = path(id);
    if (!existsSync(file)) return;
    const row = JSON.parse(readFileSync(file, "utf8"));
    if (!record(row) || row.id !== id || !isKey(row.inviteHash) || !Number.isSafeInteger(row.expires)) throw new Error("invalid-grant");
    validateAccess(row.access as Access);
    const device = file + ".device";
    return { ...row, ...(existsSync(device) ? JSON.parse(readFileSync(device, "utf8")) : {}) } as Grant;
  }
  function list() {
    return readdirSync(folder).filter(isKey).map(read).filter((g): g is Grant => !!g);
  }
  function revoke(id: string) {
    rmSync(path(id), { force: true });
    rmSync(path(id) + ".device", { force: true });
  }
  function invite(label: string, access: Access) {
    validateAccess(access);
    const secret = key(), id = digest(secret);
    const expires = Date.now() + 900_000;
    const desktop = access.kind === "desktop";
    const data = { origin: config.origin, route: config.route, label: config.label, invite: secret,
      ...(desktop ? { fingerprint: fingerprint(dir) } : {}) };
    const code = (desktop ? "af1." : "afm1.") + Buffer.from(JSON.stringify(data)).toString("base64url");
    for (const row of list()) if (!row.deviceHash && row.expires <= Date.now()) revoke(row.id);
    publish(path(id), { id, label: labelOf(label), access, inviteHash: id, expires });
    return { id, code, expires, fingerprint: data.fingerprint };
  }
  function pair(kind: Access["kind"], secret: unknown, device: unknown) {
    if (!isKey(secret) || !isKey(device)) return false;
    const id = digest(secret);
    const row = read(id);
    if (!row || row.access.kind !== kind || !equalHash(row.inviteHash, secret)) return false;
    if (!row.deviceHash && row.expires > Date.now()) {
      try {
        writeFileSync(path(id) + ".device", JSON.stringify({ deviceHash: digest(device), pairedAt: Date.now() }),
          { mode: 0o600, flag: "wx" });
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    return equalHash(read(id)?.deviceHash, device);
  }
  function authorize(kind: Access["kind"], device: unknown) {
    if (!isKey(device)) return;
    return list().find(g => g.access.kind === kind && equalHash(g.deviceHash, device));
  }
  return { list, read, revoke, invite, pair, authorize };
}

export function disableHost(dir: string) {
  const config = hostConfig(dir);
  rmSync(join(dir, DEVICE_CONFIG), { force: true });
  if (config) {
    rmSync(join(dir, "remote-devices", config.route), { recursive: true, force: true });
    rmSync(join(dir, DEVICE_CERT), { force: true });
    rmSync(join(dir, DEVICE_PRIVATE_KEY), { force: true });
  }
}
