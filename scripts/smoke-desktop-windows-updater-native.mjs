// Real Windows PowerShell 5.1/WPF handoff using the Electron runtime.
// No real installer is ever authorized; the parent deliberately exits after ready.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

assert.equal(process.platform, "win32", "This test requires Windows, not a mock.");
const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const read = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function waitFor(check, description, ms = 90_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await sleep(150);
  }
  throw new Error("Timed out: " + description);
}

if (process.argv[2] === "--parent") {
  // Match production Electron's environment, not the RUN_AS_NODE bootstrap.
  delete process.env.ELECTRON_RUN_AS_NODE;
  assert.ok(process.versions.electron, "The parent must use Electron's actual Node runtime.");
  const directory = process.argv[3];
  const session = path.basename(directory);
  const root = path.dirname(path.dirname(directory));
  const installerPath = path.join(root, "downloads", "never-execute-fixture.exe");
  const request = path.join(directory, "request.json");
  const launcher = path.join(directory, "windows-launch.ps1");
  const payload = fs.readFileSync(installerPath);
  fs.writeFileSync(request, JSON.stringify({
    protocol: 1, session, targetVersion: "99.0.0", installerPath,
    sha256: createHash("sha256").update(payload).digest("hex"), size: payload.length,
    parentPid: process.pid, appPath: fs.realpathSync(process.execPath), backupCreated: false
  }));
  const fd = fs.openSync(path.join(directory, "helper.log"), "a");
  const broker = spawn(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass",
    "-File", launcher, "-RequestPath", request
  ], { detached: false, stdio: ["ignore", fd, fd], windowsHide: true, cwd: directory, shell: false });
  fs.closeSync(fd);
  let error, exit;
  broker.on("error", value => { error = value; });
  broker.on("exit", (code, signal) => { exit = code ?? signal; });
  broker.unref();
  const launched = await waitFor(() => {
    if (error) throw error;
    if (exit !== undefined && exit !== 0) throw new Error("Broker exit: " + exit);
    const value = read(path.join(directory, "launcher.json"));
    const state = read(path.join(directory, "status.json"));
    if (state?.phase === "error") throw new Error(state.message);
    if (exit === 0 && !value) throw new Error("Broker did not report helper PID");
    if (value?.session !== session || state?.session !== session || state.phase !== "ready") return null;
    assert.notEqual(value.helperPid, broker.pid);
    assert.ok(alive(value.helperPid));
    assert.equal(state.installerPid, undefined);
    return value;
  }, "real WPF readiness");
  fs.writeFileSync(path.join(directory, "parent-observed.json"), JSON.stringify({
    parentPid: process.pid, helperPid: launched.helperPid, electron: process.versions.electron
  }));
  console.log("native-updater: ready; Electron parent exiting without authorization");
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ya-native-update-"));
const downloads = path.join(root, "downloads");
const session = randomUUID();
const directory = path.join(root, "sessions", session);
let parent;
let helperPid;
try {
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(directory, { recursive: true });
  for (const name of ["windows-install.ps1", "windows-launch.ps1"]) {
    fs.copyFileSync(path.join("apps/desktop-app/resources/updater", name), path.join(directory, name));
  }
  fs.writeFileSync(path.join(downloads, "never-execute-fixture.exe"), "Not an executable; never authorize.");
  const electron = process.env.YA_WINDOWS_ELECTRON_EXE || createRequire(import.meta.url)("electron");
  const log = fs.openSync(path.join(directory, "parent.log"), "a");
  parent = spawn(electron, [fileURLToPath(import.meta.url), "--parent", directory], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true, stdio: ["ignore", log, log], shell: false
  });
  fs.closeSync(log);
  let parentError, parentExit;
  parent.on("error", error => { parentError = error; });
  parent.on("exit", (code, signal) => { parentExit = code ?? signal; });
  await waitFor(() => {
    if (parentError) throw parentError;
    return parentExit !== undefined;
  }, "Electron parent exit", 100_000);
  assert.equal(parentExit, 0);
  const observed = read(path.join(directory, "parent-observed.json"));
  assert.ok(observed?.electron);
  helperPid = observed.helperPid;
  assert.ok(alive(helperPid), "WPF helper must survive actual Electron shutdown");
  assert.equal(alive(observed.parentPid), false);
  // Never write proceed.json. The helper must reject missing authorization
  // even after its parent has exited, and write the terminal status itself.
  fs.writeFileSync(path.join(directory, "cancel.json"), JSON.stringify({ cancel: true }));
  const cancelled = await waitFor(() => {
    const state = read(path.join(directory, "status.json"));
    return state?.session === session && state.phase === "error" ? state : null;
  }, "safe cancellation after parent exit", 15_000);
  assert.match(cancelled.message, /Kurulum başlatılmadı/);
  assert.equal(cancelled.installerPid, undefined);
  assert.equal(fs.existsSync(path.join(directory, "proceed.json")), false);
  console.log("windows-native-updater-ok: real Electron exit, WPF helper survived, no authorization, safe cancellation");
} catch (error) {
  console.error("Native helper status:", read(path.join(directory, "status.json")));
  for (const name of ["parent.log", "helper.log"]) {
    const file = path.join(directory, name);
    if (fs.existsSync(file)) console.error(name + ":", fs.readFileSync(file, "utf8"));
  }
  throw error;
} finally {
  if (parent && parent.exitCode === null && parent.pid) parent.kill();
  // Only the isolated fixture's own helper can remain showing its terminal UI.
  const launched = read(path.join(directory, "launcher.json"));
  helperPid ??= launched?.session === session ? launched.helperPid : undefined;
  if (alive(helperPid)) {
    try { process.kill(helperPid); } catch { /* already exited */ }
    await sleep(500);
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
