/**
 * Installs the packaged app into /Applications: `npm run desktop:install`.
 *
 * This is the step after `dist:mac` that a person would otherwise do by hand in
 * Finder, and doing it by hand is where the two avoidable failures live:
 *
 * 1. Replacing a *running* app leaves the old process serving the old code and
 *    the new bundle half-referenced. Stage and verify first, then refuse an
 *    active host, close the client and explicitly stop the idle daemon.
 *    Quitting a normal desktop client alone does not stop the daemon.
 * 2. An `identity: null` build (see electron-builder.yml.js) carries Electron's
 *    own ad-hoc signature on the binary but no `Contents/_CodeSignature`, which
 *    does not verify and can make the app refuse to start. Re-signing ad-hoc
 *    only for unsigned local builds preserves certificate-signed releases.
 *
 * Smoke and UI checks run after replacement; a later check does not roll it back.
 *   --dmg         install from the built dmg instead of release/mac-<arch>/.app
 *   --no-launch   skip both the smoke launch and the UI checks
 *   --no-ui       skip the window-level check (smoke launch only)
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, renameSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import daemon from "../../daemon/index.cjs";
const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, "..");
const target = "/Applications/AgentFabric.app";
const args = process.argv.slice(2);
const fromDmg = args.includes("--dmg");
const launch = !args.includes("--no-launch");
const uiCheck = launch && !args.includes("--no-ui");
const arch = process.arch === "arm64" ? "arm64" : "x64";

if (process.platform !== "darwin") {
  console.error("[install] the macOS app can only be installed on macOS");
  process.exit(1);
}

/** Runs a command and returns its stdout; a non-zero status throws. */
function run(command, argv, opts = {}) {
  return execFileSync(command, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

/** Runs a command, ignoring failure — used for steps that are advisory. */
function tryRun(command, argv) {
  try {
    return run(command, argv);
  } catch {
    return "";
  }
}

/** Waits until `predicate` is true, polling; returns false on timeout. */
async function waitFor(predicate, timeoutMs, stepMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((done) => setTimeout(done, stepMs));
  }
  return false;
}

let sourceApp;
let mountPoint;
if (fromDmg) {
  const dmg = join(desktopRoot, "release", `AgentFabric-${arch}.dmg`);
  if (!existsSync(dmg)) {
    console.error(`[install] no dmg at ${dmg} — run \`npm run desktop:dmg\` first`);
    process.exit(1);
  }
  mountPoint = join(mkdtempSync(join(tmpdir(),"agentfabric-install-")), "mnt");
  run("mkdir", ["-p", mountPoint]);
  run("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountPoint, dmg]);
  sourceApp = join(mountPoint, "AgentFabric.app");
} else {
  sourceApp = join(desktopRoot, "release", `mac-${arch}`, "AgentFabric.app");
}
if (!existsSync(sourceApp)) {
  console.error(`[install] no app bundle at ${sourceApp} — run \`npm run desktop:dmg\` first`);
  process.exit(1);
}

const stage = mkdtempSync("/Applications/.agentfabric-");
const candidate = join(stage, "AgentFabric.app");
const previous = join(stage, "previous.app");
try {
  run("ditto", [sourceApp, candidate]);
  const info = spawnSync("codesign", ["-dv", "--verbose=4", candidate], { encoding: "utf8" });
  if (/^Authority=|^TeamIdentifier=(?!not set)/m.test(info.stderr)) {
    console.log("[install] preserving certificate signature");
  } else {
    if (process.env.FABRIC_SIGN_IDENTITY) throw Error("Missing certificate signature in build");
    console.log("[install] ad-hoc development build, macOS may request Keychain access");
    run("codesign", ["--force", "--deep", "--sign", "-", candidate]);
  }
  run("codesign", ["--verify", "--deep", "--strict", candidate]);
  const root = join(homedir(), ".fabric");
  const binary = target + "/Contents/MacOS/AgentFabric";
  const processes = () => run("ps", ["-ax", "-o", "pid=,command="]).split("\n")
    .map(line => line.trim().match(/^(\d+) (.*)$/))
    .filter(row => row && (row[2] === binary || row[2].startsWith(binary+" ")));
  const service = await daemon.call(root, "status").catch(error => {
    if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
  });
  const job = "gui/"+process.getuid()+"/com.agentfabric.daemon";
  const loaded = () => tryRun("launchctl", ["print", job]).length > 0;
  if (service?.active) throw Error("daemon-busy");
  if (!service && processes().some(row => row[2].includes("--fabric-daemon"))) throw Error("daemon-unavailable");
  if (!service && processes().length && existsSync(join(root,"db.json"))) {
    const db = JSON.parse(readFileSync(join(root,"db.json"),"utf8"));
    if ([...db.runs,...(db.kanbanSessions ?? [])].some(row =>
      ["starting","pending","running"].includes(row.status))) throw Error("desktop-busy");
  }
  const clients = () => processes().filter(row => !row[2].includes("--fabric-daemon"));
  for (const row of clients()) process.kill(Number(row[1]), "SIGTERM");
  if (!await waitFor(() => !clients().length,15000)) throw Error("desktop-stop-timeout");
  if (service) await daemon.call(root,"stop");
  if (!await waitFor(() => !processes().length,15000)) throw Error("daemon-stop-timeout");
  if (loaded()) {
    run("launchctl", ["bootout", job]);
    if (!await waitFor(() => !loaded(),10000)) throw Error("daemon-unload-timeout");
  }
  if (existsSync(target)) renameSync(target, previous);
  try {
    renameSync(candidate, target);
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, target);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
} finally {
  if (!existsSync(previous)) rmSync(stage, {recursive:true, force:true});
  if (mountPoint) {
    run("diskutil", ["eject", mountPoint]);
    rmSync(dirname(mountPoint), {recursive:true, force:true});
  }
}

// 5. Prove the installed bundle actually serves its API. The app picks a free
//    port, so the port is read from its own log line rather than guessed.
if (launch) {
  const version = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")).version;
  const binary = join(target, "Contents/MacOS/AgentFabric");
  console.log(`[install] smoke-launching ${target} (v${version})`);
  // No ELECTRON_RUN_AS_NODE: an inherited one turns the app into a plain Node
  // process with no window (see src/main.js).
  const env = { ...process.env, FABRIC_EPHEMERAL:"1", AGENTFABRIC_DATA_DIR:mkdtempSync(join(tmpdir(),"fabric-smoke-")) };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = (await import("node:child_process")).spawn(binary, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));
  const portOf = () => /listening on 127\.0\.0\.1:(\d+)/.exec(log)?.[1];
  try {
    // Every wait has a duration, and every request a deadline: a wedged app (or
    // a port that accepts the connection but never answers) must fail the
    // install instead of hanging it — this script already hung once that way.
    const listening = await waitFor(() => portOf() !== undefined, 30_000);
    if (!listening) throw new Error(`the app never reported a listening port. Output:\n${log || "(none)"}`);
    const port = portOf();
    const page = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10_000) });
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(10_000) });
    if (!page.ok) throw new Error(`the app did not serve its UI (status ${page.status})`);
    if (!health.ok) throw new Error(`/api/health answered ${health.status}`);
    console.log(`[install] ok — UI ${page.status}, /api/health ${health.status} on 127.0.0.1:${port}`);
  } finally {
    // Escalate: a SIGTERM-only kill leaves an app that ignores it running, and
    // the next step (and the next install) would meet a live single-instance
    // lock.
    child.kill("SIGTERM");
    const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 10_000);
    if (!exited) child.kill("SIGKILL");
    else rmSync(env.AGENTFABRIC_DATA_DIR,{recursive:true,force:true});
  }
}

// 6. Drive the installed window: the smoke launch proves the server answers, but
//    not that the pages the user opens actually work. `verify-ui.mjs` clicks
//    through the shipped UI against a scratch data directory.
if (uiCheck) {
  console.log("[install] checking the installed UI end to end");
  // Asynchronous on purpose: the check launches its own copy of the app and has
  // to wait for it, which a synchronous child-process call cannot do.
  const { spawn } = await import("node:child_process");
  const runChecker = (extra) =>
    new Promise((ok, fail) => {
      const checker = spawn(process.execPath, [join(here, "verify-ui.mjs"), target, ...extra], { stdio: "inherit" });
      checker.once("error", fail);
      checker.once("exit", (code) =>
        code === 0 ? ok() : fail(new Error(`verify-ui ${extra.join(" ")} exited with code ${code} — the installed UI has a problem`))
      );
    });
  await runChecker([]);
  // Then the same window against an empty data directory: that is what a fresh
  // install looks like, and nothing else in the chain ever runs without data.
  console.log("[install] checking the empty-install path");
  await runChecker(["--empty"]);
  console.log("[install] UI check passed");
}

console.log(`[install] done: ${target}`);
console.log("[install] open it from Finder or the Dock (a launch through LaunchServices from a non-GUI shell is not reliable).");
