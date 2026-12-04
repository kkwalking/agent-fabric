import { createHash, randomBytes } from "node:crypto";
import express, { type Request, type Response } from "express";
import { object, toolResult, type Delegation, type Services } from "./delegation.js";
import { missingCapability, RpcFault, type RpcId } from "./delegation-tasks.js";

export const filesExtension = "io.modelcontextprotocol/files";
export const uploadCapability = { upload: {} };
const maxSize = 1024 * 1024;
const maxSlots = 16;
const stagingMs = 5 * 60_000;
const attachmentMs = 30 * 60_000;
const token = () => randomBytes(32).toString("hex");
const opaqueId = /^[a-f0-9]{64}$/;
const mimeType = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const digestPattern = /^[A-Za-z0-9_-]{43}$/;
const octetStream = "application/octet-stream";
const uploadPath = /^\/uploads\/([a-f0-9]{64})$/;
export const matchUploadPath = (path: string) => uploadPath.exec(path)?.[1];

export const attachmentTool = {
  name: "stage_attachment",
  description: "Store a user-selected file as a temporary, administrator-retrievable Agent Fabric attachment for an approved workspace. Does not start a run or inject bytes into a harness.",
  inputSchema: {
    type: "object", required: ["workspaceId", "file"], additionalProperties: false,
    properties: {
      workspaceId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" },
      file: {
        type: "object", "x-mcp-file": { maxSize }, required: ["id", "mimeType", "size"], additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128 }, name: { type: "string", minLength: 1, maxLength: 255 },
          mimeType: { type: "string", pattern: mimeType.source.replaceAll("a-z", "a-zA-Z"), maxLength: 127 },
          size: { type: "integer", minimum: 0, maximum: maxSize },
          digest: { type: "object", required: ["algorithm", "value"], additionalProperties: false,
            properties: { algorithm: { const: "sha-256" }, value: { type: "string", pattern: digestPattern.source } } },
        },
      },
    },
  },
};

type FileArgs = { workspaceId: string; file: { id: string; mimeType: string; size: number; name?: string; digest?: string } };
type Upload = { kind: "upload"; args: FileArgs; state: string; rpcId: RpcId; expires: number; receiving: boolean; bytes?: Buffer };
type Attachment = { kind: "attachment"; workspaceId: string; expires: number; bytes: Buffer };
const uploadError = (code: string, message: string) => toolResult({ code, message }, true);
const invalidState = () => new RpcFault(-32602, "Invalid, expired, mismatched or consumed upload state");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("base64url");

function parseArgs(args: unknown): FileArgs | undefined {
  if (!object(args) || Object.keys(args).length !== 2 || typeof args.workspaceId !== "string" || !object(args.file)) return undefined;
  const { id, name, mimeType: type, size, digest } = args.file;
  if (Object.keys(args.file).some((key) => !["id", "name", "mimeType", "size", "digest"].includes(key)) ||
    typeof id !== "string" || id.length < 1 || id.length > 128 || typeof type !== "string" || type.length > 127 || !mimeType.test(type) ||
    typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > maxSize ||
    (name !== undefined && (typeof name !== "string" || name.length < 1 || name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(name) || name === "." || name === ".."))) return undefined;
  if (digest !== undefined && (!object(digest) || Object.keys(digest).length !== 2 || digest.algorithm !== "sha-256" ||
    typeof digest.value !== "string" || !digestPattern.test(digest.value))) return undefined;
  return { workspaceId: args.workspaceId, file: { id, name, mimeType: type, size, digest: digest?.value as string | undefined } };
}

/** The router has exactly one authenticated principal. State and bytes never leave this instance. */
export function delegationFilesFor(config: Delegation, workspaces: Services["workspaces"]) {
  const slots = new Map<string, Upload | Attachment>();
  const sweep = () => {
    const now = Date.now();
    for (const [id, slot] of slots) if (slot.expires <= now) slots.delete(id);
  };
  const timer = setInterval(sweep, 30_000);
  timer.unref();
  const raw = express.raw({ type: () => true, limit: maxSize, inflate: false });
  const authorizedWorkspace = (id: string) => config.workspaceIds.includes(id) && workspaces.get(id)?.type === "local";

  function finish(args: FileArgs, bytes: Buffer) {
    const attachmentId = token();
    const expires = Date.now() + attachmentMs;
    slots.set(attachmentId, { kind: "attachment", workspaceId: args.workspaceId, expires, bytes });
    return toolResult({ attachmentId, workspaceId: args.workspaceId, size: bytes.length, expiresAt: new Date(expires).toISOString(),
      digest: { algorithm: "sha-256", value: sha256(bytes) } });
  }

  return {
    call(params: Record<string, unknown>, rpcId: RpcId, canUpload: boolean) {
      if (!canUpload) throw missingCapability({ extensions: { [filesExtension]: uploadCapability } });
      sweep();
      const args = parseArgs(params.arguments);
      if (params.inputResponses !== undefined) throw invalidState();
      if (params.requestState !== undefined) {
        const state = params.requestState;
        if (typeof state !== "string" || !opaqueId.test(state)) throw invalidState();
        const match = [...slots].find(([, entry]) => entry.kind === "upload" && entry.state === state);
        if (!match) throw invalidState();
        const [id, slot] = match as [string, Upload];
        if (!args || JSON.stringify(args) !== JSON.stringify(slot.args) || rpcId === slot.rpcId || !authorizedWorkspace(args.workspaceId)) throw invalidState();
        if (slot.receiving || !slot.bytes) return uploadError("upload-not-ready", "No verified file was received. The tool did not run.");
        // No await between verification, one-time consumption, and publication.
        slots.delete(id);
        return finish(args, slot.bytes);
      }
      if (!args) return uploadError("invalid-file-arguments", "Expected one valid file up to 1 MiB, without inline data.");
      if (!authorizedWorkspace(args.workspaceId)) return uploadError("workspace-not-allowed", "Select a workspace allowed for MCP delegation.");
      if (slots.size >= maxSlots) return uploadError("upload-capacity", "Attachment capacity is full. Wait for older attachments to expire.");
      if (args.file.size === 0) {
        const bytes = Buffer.alloc(0);
        if (args.file.digest !== undefined && args.file.digest !== sha256(bytes)) return uploadError("upload-digest-mismatch", "The empty file does not match its supplied digest.");
        return finish(args, bytes);
      }
      const id = token();
      const state = token();
      const expires = Date.now() + stagingMs;
      slots.set(id, { kind: "upload", args, state, rpcId, expires, receiving: false });
      return { resultType: "upload_required", requestState: state, uploads: [{ fileId: args.file.id, path: `/uploads/${id}`,
        method: "PUT", headers: { "Content-Type": octetStream }, credentials: "include", expiresAt: new Date(expires).toISOString() }] };
    },
    put(id: string, req: Request, res: Response): void {
      sweep();
      const slot = slots.get(id);
      if (!slot || slot.kind !== "upload" || !authorizedWorkspace(slot.args.workspaceId)) { res.sendStatus(404); return; }
      if (slot.receiving || slot.bytes) { res.sendStatus(409); return; }
      if (req.get("content-type") !== octetStream || (req.get("content-encoding") ?? "identity") !== "identity") { res.sendStatus(415); return; }
      if (req.get("content-length") !== String(slot.args.file.size)) { res.sendStatus(400); return; }
      slot.receiving = true;
      const deadline = setTimeout(() => req.destroy(), Math.min(30_000, slot.expires - Date.now()));
      deadline.unref();
      raw(req, res, (error?: { status?: number }) => {
        clearTimeout(deadline);
        slot.receiving = false;
        if (req.destroyed && !req.complete) return;
        if (error) { res.sendStatus(error.status === 413 ? 413 : 400); return; }
        if (slot.expires <= Date.now() || slots.get(id) !== slot) { res.sendStatus(410); return; }
        const bytes: unknown = req.body;
        if (!Buffer.isBuffer(bytes) || bytes.length !== slot.args.file.size) { res.sendStatus(400); return; }
        if (slot.args.file.digest !== undefined && sha256(bytes) !== slot.args.file.digest) { res.sendStatus(422); return; }
        slot.bytes = bytes;
        res.status(204).end();
      });
    },
    read(id: string): Buffer | undefined {
      sweep();
      const slot = slots.get(id);
      return slot?.kind === "attachment" && authorizedWorkspace(slot.workspaceId) ? slot.bytes : undefined;
    },
    close() { clearInterval(timer); slots.clear(); },
  };
}
