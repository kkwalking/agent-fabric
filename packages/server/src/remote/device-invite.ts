import { homedir } from "node:os";
import { join } from "node:path";
import { configureHost, registry, validateAccess } from "./registry.js";

const dir = process.env.AGENTFABRIC_DATA_DIR ?? join(homedir(), ".fabric");
const browser = process.argv[4] === "browser";
const access = browser ? {
  kind: "browser" as const,
  role: process.argv[6] as "read" | "operate",
  workspaceIds: (process.argv[7] ?? "").split(","),
  harnesses: (process.argv[8] ?? "").split(","),
} : { kind: "desktop" as const };
if (process.argv[4] && !["desktop", "browser"].includes(process.argv[4])) throw new Error("invalid-device-kind");
validateAccess(access);
const config = configureHost(dir, process.argv[2] ?? "", process.env.FABRIC_RELAY_HOST_KEY ?? "", process.argv[3] ?? "Mac mini");
console.log(registry(dir, config).invite(process.argv[5] ?? (browser ? "手机浏览器" : "MacBook Air"), access).code);
