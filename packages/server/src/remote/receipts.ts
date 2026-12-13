import { link, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest } from "./wire.js";
export async function readOptional(file: string): Promise<string | undefined> {
  return readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}
export async function publish(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await rename(temp, file);
}
/** Keep the initial claim durable even if the response is lost or the host restarts. */
export async function claim(file: string, value: unknown): Promise<boolean> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(temp, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  } finally { await rm(temp, { force: true }); }
}


export function desktopRequests<T>(dataDir: string, lookup: (runId: string) => T | undefined) {
  const dir = join(dataDir, "desktop-requests");
  const problem = (code: string, message: string) => Object.assign(new Error(message), { code });
  function identity(key: string) {
    if (!/^[a-f0-9]{64}\.[a-f0-9-]{36}$/.test(key)) throw problem("invalid-request-id", "请求 ID 无效");
    return "run_desktop_" + digest(key);
  }
  const receipt = (key: string) => lookup(identity(key));
  async function send(key: string | undefined, input: unknown, execute: (id?: string) => Promise<T>) {
    if (!key) return execute();
    const id = identity(key);
    const file = join(dir, id + ".json");
    const fingerprint = digest(JSON.stringify(input));
    await mkdir(dir, { mode: 0o700, recursive: true });
    if (!await claim(file, { fingerprint })) {
      const previous = JSON.parse(await readFile(file, "utf8"));
      if (previous.fingerprint !== fingerprint) throw problem("request-conflict", "同一请求 ID 已用于另一条消息");
      const existing = lookup(id);
      if (!existing) throw problem("outcome-unknown", "尚无运行回执，请先核对主机会话");
      return existing;
    }
    return execute(id);
  }
  return { receipt, send };
}
