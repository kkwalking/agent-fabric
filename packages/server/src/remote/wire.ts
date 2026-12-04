import { createHash, timingSafeEqual } from "node:crypto";

export const VERSION = 1;
export const MAX_REQUEST = 32 * 1024;
export const MAX_REPLY = 512 * 1024;
export const MAX_PENDING = 32;
export const keyPattern = /^[a-f0-9]{64}$/;
export const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function equalHash(hash: unknown, value: unknown): boolean {
  return typeof hash === "string" && keyPattern.test(hash) &&
    typeof value === "string" && keyPattern.test(value) &&
    timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(digest(value), "hex"));
}
export type Reply = { ok: true; data: unknown } | { ok: false; code: string; message: string };
export const failure = (code: string, message: string): Reply => ({ ok: false, code, message });
