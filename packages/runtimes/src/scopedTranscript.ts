import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_BYTES = 32 * 1024 * 1024;
/** A denial and a missing session intentionally look the same to callers. */
export function noScopedThread(): Error {
  return new Error("No matching session is available in the selected workspace");
}

export function sameScopedCwd(expected: string, recorded: string | undefined): boolean {
  if (!recorded || !isAbsolute(recorded)) return false;
  try { return realpathSync(recorded) === realpathSync(expected); }
  catch { return false; }
}

/** Accept only canonical regular files, under the operator-configured native root. */
export function scopedFile(root: string, path: string): string {
  if (!isAbsolute(path) || path.includes("\0") || path.split(sep).some((part) => part === "." || part === "..")) throw noScopedThread();
  if (!lstatSync(root).isDirectory()) throw noScopedThread();
  const nativeRoot = realpathSync(root);
  if (!lstatSync(nativeRoot).isDirectory()) throw noScopedThread();
  for (const prefix of [resolve(root), nativeRoot]) {
    const rel = relative(prefix, path);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) continue;
    const nativePath = join(nativeRoot, rel);
    if (realpathSync(nativePath) !== nativePath) throw noScopedThread();
    const stat = lstatSync(nativePath);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw noScopedThread();
    return nativePath;
  }
  throw noScopedThread();
}

/** Read a single bounded transcript, checked both through the pathname and its open fd. */
export function readScopedFile(root: string, path: string): { raw: string; mtimeMs: number } {
  const file = scopedFile(root, path);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES) throw noScopedThread();
    const linked = lstatSync(scopedFile(root, path));
    if (before.dev !== linked.dev || before.ino !== linked.ino) throw noScopedThread();
    const buf = Buffer.alloc(before.size);
    let n = 0;
    while (n < buf.length) {
      const count = readSync(fd, buf, n, buf.length - n, n);
      if (count === 0) break;
      n += count;
    }
    const after = fstatSync(fd);
    if (n !== buf.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw noScopedThread();
    return { raw: buf.toString("utf8"), mtimeMs: before.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Restrict searches to the harness's project directory for the authorized cwd. */
export function scopedTranscriptCandidates(
  root: string, nativeDirectories: string[], nameMatches: (name: string) => boolean,
): string[] {
  if (!lstatSync(root).isDirectory()) throw noScopedThread();
  const nativeRoot = realpathSync(root);
  const candidates: string[] = [];
  for (const name of new Set(nativeDirectories)) {
    const dir = join(nativeRoot, name);
    try {
      if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && nameMatches(entry.name)) candidates.push(join(dir, entry.name));
        if (candidates.length >= 2) return candidates; // Fail closed on ambiguity.
      }
    } catch { /* no matching native project directory */ }
  }
  return candidates;
}
