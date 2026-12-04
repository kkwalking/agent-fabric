import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { object } from "./delegation.js";

const maxEntries = 256;
const maxSkills = 64;
const maxSkillBytes = 128 * 1024;
const maxFrontmatterBytes = 8 * 1024;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
type Frontmatter = Record<string, unknown> & { name: string; description: string };

export function publishedSkill(frontmatter: Frontmatter, text: string, bytes: Buffer, builtIn = false) {
  const uri = `skill://${frontmatter.name}/SKILL.md`;
  const mimeType = "text/markdown";
  return {
    skill: { uri, frontmatter, resources: [{ uri, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), size: bytes.length }] },
    resource: { uri, mimeType, ...(builtIn ? { name: "SKILL.md" } : { name: frontmatter.name, description: frontmatter.description }) },
    content: { uri, mimeType, text },
  };
}

type PublishedSkill = ReturnType<typeof publishedSkill>;
class SkillsConfigError extends Error {
  readonly code = "mcp-skills-config-invalid";
}
const invalid = (message: string) => new SkillsConfigError(`mcp-delegation.json skillsDir: ${message}`);
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const textWithin = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && [...value].length <= limit;

function frontmatterOf(text: string, name: string): Frontmatter {
  const yaml = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  if (yaml === undefined || Buffer.byteLength(yaml) > maxFrontmatterBytes) {
    throw invalid(`${name}/SKILL.md requires YAML frontmatter of at most 8 KiB`);
  }
  let value: unknown;
  try {
    const doc = parseDocument(yaml, { stringKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error("Invalid YAML");
    value = doc.toJS({ maxAliasCount: 0 });
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Non-JSON number");
      return item;
    });
  } catch {
    throw invalid(`${name}/SKILL.md requires valid JSON-compatible YAML without aliases`);
  }
  if (!object(value) || value.name !== name || !textWithin(value.description, 1024) ||
    (value.license !== undefined && typeof value.license !== "string") ||
    (value.compatibility !== undefined && !textWithin(value.compatibility, 500)) ||
    (value["allowed-tools"] !== undefined && typeof value["allowed-tools"] !== "string") ||
    (value.metadata !== undefined && (!object(value.metadata) || Object.values(value.metadata).some((v) => typeof v !== "string")))) {
    throw invalid(`${name}/SKILL.md has invalid Agent Skills frontmatter (name must match its directory)`);
  }
  return { ...value, name, description: value.description };
}

async function readSkill(root: string, rootIdentity: Stats, name: string, reservedName: string): Promise<PublishedSkill | undefined> {
  const directory = join(root, name);
  const directoryIdentity = await lstat(directory);
  if (!directoryIdentity.isDirectory() || await realpath(directory) !== directory) throw invalid("Skill directory changed during discovery");
  const path = join(directory, "SKILL.md");
  const before = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!before) return undefined;
  if (name === reservedName) throw invalid(`${reservedName} is reserved for the built-in Skill`);
  if (name.length > 64 || !skillName.test(name)) throw invalid("invalid Skill directory name");
  if (!before.isFile() || before.nlink !== 1 || await realpath(path) !== path) {
    throw invalid(`${name}/SKILL.md must be a regular file inside the configured root (no symlinks or hard links)`);
  }
  if (before.size > maxSkillBytes) throw invalid(`${name}/SKILL.md exceeds 128 KiB`);

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened) ||
      await realpath(path) !== path || !sameFile(opened, await lstat(path)) ||
      !sameFile(directoryIdentity, await lstat(directory)) || !sameFile(rootIdentity, await lstat(root))) {
      throw invalid(`${name}/SKILL.md changed during discovery`);
    }
    // Bound the read itself, not just stat: a file can grow after the size check.
    const buffer = Buffer.alloc(maxSkillBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxSkillBytes) throw invalid(`${name}/SKILL.md exceeds 128 KiB`);
    bytes = buffer.subarray(0, length);
  } finally {
    await file.close();
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes("\0")) throw new Error("NUL character");
  } catch {
    throw invalid(`${name}/SKILL.md must be UTF-8 text`);
  }
  return publishedSkill(frontmatterOf(text, name), text, bytes);
}

/** Load a bounded, read-only startup snapshot. Requests never access the filesystem. */
export async function loadCustomSkills(directory: string | undefined, reservedName: string): Promise<PublishedSkill[]> {
  if (directory === undefined) return [];
  try {
    const configuredRoot = resolve(directory);
    const parent = dirname(configuredRoot);
    if (parent === configuredRoot) throw invalid("must name a dedicated directory, not a filesystem root");
    const rootIdentity = await lstat(configuredRoot);
    if (!rootIdentity.isDirectory()) throw invalid("must name a dedicated directory, not a symlink");
    // Canonicalize ancestors (e.g. macOS /var), but never follow a symlink at
    // the configured root or accept a different directory during discovery.
    const root = join(await realpath(parent), basename(configuredRoot));
    if (!sameFile(rootIdentity, await lstat(root)) || await realpath(root) !== root) {
      throw invalid("configured root changed during discovery");
    }
    const directories: string[] = [];
    let entries = 0;
    for await (const entry of await opendir(root)) {
      if (++entries > maxEntries) throw invalid(`root contains more than ${maxEntries} entries`);
      if (entry.isDirectory()) directories.push(entry.name);
    }
    const skills: PublishedSkill[] = [];
    for (const name of directories.sort()) {
      const skill = await readSkill(root, rootIdentity, name, reservedName);
      if (!skill) continue;
      if (skills.length === maxSkills) throw invalid(`root contains more than ${maxSkills} publishable Skills`);
      skills.push(skill);
    }
    return skills;
  } catch (error) {
    if (error instanceof SkillsConfigError) throw error;
    // Don't surface raw filesystem paths or YAML text in configuration errors.
    throw invalid("could not read the configured Skill directory");
  }
}
