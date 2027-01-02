/**
 * Reload the installed plugin after a sync and confirm which version is served.
 * The host does not watch plugin files, so the plugin is switched off and on.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { PLUGIN_NAME, readJsonFileSafe } from "./paths.mjs";
import { ENABLE_COMMAND, readPluginEnabled, setPluginEnabled } from "./plugin-switch.mjs";

const POLL_MS = 250;

export function sidecarLogPath(home) {
  return path.join(home, ".gemini", "antigravity", "sidecar_data", PLUGIN_NAME, "panel", "logs", "sidecar.log");
}

// -a includes ancestors, for runs from a terminal inside Antigravity itself.
function hostRunning() {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-a", "-x", "Antigravity"], { timeout: 5000 }, (err) => resolve(!err));
  });
}

const readLog = (home) => fs.readFile(sidecarLogPath(home)).catch(() => Buffer.alloc(0));
const lastPort = (log) => [...log.toString("utf8").matchAll(/listening on 127\.0\.0\.1:(\d+)/g)].at(-1)?.[1] ?? null;

async function panelAt(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    return { up: true, version: /id="version-label"[^>]*>([^<]+)</.exec(await res.text())?.[1] ?? null };
  } catch {
    return { up: false, version: null };
  }
}

async function waitFor(check, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const value = await check();
    if (value || Date.now() >= deadline) return value;
    await pause(POLL_MS);
  }
}

/**
 * A plugin the user switched off stays off. `ok` is false whenever the new
 * version should be running but that could not be confirmed.
 */
export async function reloadPlugin({ home = os.homedir(), switchPlugin = setPluginEnabled, isHostRunning = hostRunning, waitMs = 30_000 } = {}) {
  const manifest = await readJsonFileSafe(path.join(home, ".gemini", "config", "plugins", PLUGIN_NAME, "plugin.json"));
  const expected = manifest.ok ? manifest.value?.version ?? null : null;
  const report = (ok, status, version = null) => ({ ok, status, expected, version });

  const enabled = await readPluginEnabled({ home });
  if (enabled === false) return report(true, "plugin_disabled");
  if (enabled === null) return report(false, "plugin_state_unknown");
  if (!(await isHostRunning())) return report(true, "host_not_running");

  const before = await readLog(home);
  const oldPort = lastPort(before);
  const off = await switchPlugin(false, { home });
  if (off.ok && oldPort) await waitFor(async () => !(await panelAt(oldPort)).up, Math.min(waitMs, 10_000));
  // Always switch back on, even when switching off failed or was unconfirmed.
  const on = await switchPlugin(true, { home });
  if (!on.ok) return { ...report(false, "enable_failed"), enableCommand: ENABLE_COMMAND };
  if (!off.ok) return report(false, "disable_failed");

  const version = await waitFor(async () => {
    const log = await readLog(home);
    const appended = log.length >= before.length && log.subarray(0, before.length).equals(before);
    const fresh = appended ? log.subarray(before.length) : log;
    const port = fresh.includes("sidecar ready") ? lastPort(fresh) : null;
    return port ? (await panelAt(port)).version : null;
  }, waitMs);
  if (!version) return report(false, "not_confirmed");
  return version === expected ? report(true, "reloaded", version) : report(false, "version_mismatch", version);
}
