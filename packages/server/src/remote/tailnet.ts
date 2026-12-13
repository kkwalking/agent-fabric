import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIPv4 } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { HOST_NAME, isKey, line } from "./device-wire.js";
import { digest, record } from "./wire.js";

export const DIRECT_PORT = 47377;
export type Peer = { id: string; label: string; ip: string };
export type Network = { self: Peer; peers: Peer[] };
export type NetworkReader = () => Promise<Network>;
export type Discovered = { nodeId: string; route: string; label: string; fingerprint: string; origin: string };

function tailAddress(value: unknown): value is string {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 100 && b >= 64 && b < 128;
}

function peer(raw: unknown): Peer | undefined {
  if (!record(raw) || typeof raw.ID !== "string" || !raw.ID || !Array.isArray(raw.TailscaleIPs)) return;
  const ip = raw.TailscaleIPs.find(tailAddress);
  const label = raw.HostName;
  if (!ip || typeof label !== "string" || !label.trim() || label.length > 128 ||
      /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(label)) return;
  return {id: raw.ID, label: label.trim(), ip};
}

// Only accept the local daemon's connected, personal macOS nodes. Discovery
// never takes an address, port, executable or command line from the renderer.
export function parseNetwork(status: unknown): Network {
  if (!record(status) || status.BackendState !== "Running" || !record(status.Self)) {
    throw new Error("tailscale-offline: 请先登录并连接 Tailscale");
  }
  const tagged = (tags: unknown) => Array.isArray(tags) ? tags.length > 0 : !!tags;
  const self = peer(status.Self);
  const owner = status.Self.UserID;
  if (!self || typeof owner !== "number" || !Number.isSafeInteger(owner) || owner <= 0 || tagged(status.Self.Tags)) {
    throw new Error("tailscale-identity: 请使用个人 Tailscale 账号和 IPv4 地址");
  }
  const peers: Peer[] = [];
  for (const item of Object.values(record(status.Peer) ? status.Peer : {})) {
    if (!record(item) || item.UserID !== owner || tagged(item.Tags) || item.OS !== "macOS" ||
        item.Online !== true || item.Expired || item.ShareeNode) continue;
    const node = peer(item);
    if (node && node.id !== self.id && node.ip !== self.ip) peers.push(node);
  }
  return {self, peers};
}

const run = promisify(execFile);
let snapshot: Promise<Network> | undefined;
let expires = 0;
export function network(): Promise<Network> {
  if (snapshot && Date.now() < expires) return snapshot;
  const cli = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/bin/tailscale"].find(p => existsSync(p));
  if (!cli) return Promise.reject(new Error("tailscale-missing: 请先安装 Tailscale 并启用命令行工具"));
  expires = Date.now() + 3000;
  snapshot = run(cli, ["status","--json"], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => parseNetwork(JSON.parse(stdout)), () => {
      throw new Error("tailscale-offline: 无法获取设备列表，请确认 Tailscale 已连接");
    });
  return snapshot;
}

function dialPeer(local: Peer, remote: Peer, timeout: number, expected?: string): Promise<{socket: TLSSocket; fingerprint: string}> {
  return new Promise((resolve,reject) => {
    // The first probe sends only the public service identifier. Every subsequent
    // request pins the observed certificate before any credential is released.
    const options = {host: remote.ip, localAddress: local.ip, port: DIRECT_PORT,
      servername: HOST_NAME, minVersion: "TLSv1.3" as const, rejectUnauthorized: false};
    const socket = connect(options);
    const fail = () => { clearTimeout(timer); socket.destroy(); reject(new Error("host-offline: 目标主机没有响应")); };
    const timer = setTimeout(fail, timeout);
    socket.on("error", () => socket.destroy());
    socket.once("close", fail);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      socket.off("close", fail);
      const cert = socket.getPeerCertificate();
      const fingerprint = cert.fingerprint256?.replaceAll(":", "").toLowerCase();
      if (!isKey(fingerprint) || (expected !== undefined && fingerprint !== expected) ||
          !(Date.parse(cert.valid_from) <= Date.now() && Date.parse(cert.valid_to) > Date.now())) {
        socket.destroy();
        reject(new Error("host-identity-mismatch: 主机身份已改变或证书已过期"));
        return;
      }
      resolve({socket, fingerprint});
    });
  });
}

export async function discoverDesktops(read: NetworkReader = network): Promise<Discovered[]> {
  const {self,peers} = await read();
  const found: Discovered[] = [];
  const queue = peers.slice();
  async function worker() {
    while (queue.length) {
      const node = queue.shift()!;
      let channel;
      try {
        channel = await dialPeer(self,node,1800);
        channel.socket.write("DISCOVER AgentFabric/1\n");
        if (await line(channel.socket, 64, 1800) !== "AgentFabric/1") continue;
        found.push({nodeId:node.id, route:digest("tailscale:" + node.id), label:node.label,
          origin:"tailscale://" + node.ip, fingerprint:channel.fingerprint});
      } catch { /* Most Tailscale devices do not run AgentFabric. */ }
      finally { channel?.socket.destroy(); }
    }
  }
  await Promise.all(Array.from({length: Math.min(4, queue.length)},worker));
  return found.sort((a,b)=>a.label.localeCompare(b.label));
}

export async function directSocket(nodeId: string, fingerprint: string, read = network) {
  const {self, peers} = await read();
  const target = peers.find(p => p.id === nodeId);
  if (!target) throw new Error("host-offline: 目标主机不在当前账号的在线设备中");
  return (await dialPeer(self, target, 5000, fingerprint)).socket;
}

export function verificationCode(deviceKey: string, fingerprint: string) {
  return digest("AgentFabric pair " + deviceKey + fingerprint).slice(0,8).toUpperCase();
}

export async function pairDirect(target: Discovered, deviceKey: string, read = network) {
  if (!isKey(deviceKey) || !isKey(target.fingerprint)) throw new Error("invalid-device-key");
  const socket = await directSocket(target.nodeId, target.fingerprint, read);
  try {
    socket.write("REQUEST " + deviceKey + "\n");
    const answer = await line(socket, 80, 65000);
    if (answer === "BUSY") throw new Error("pair-busy: 主机正在处理其他请求，请稍后再试");
    if (answer !== "OK") throw new Error("pair-denied: 主机已拒绝或配对超时");
    return {...target,deviceKey};
  } finally { socket.destroy(); }
}
