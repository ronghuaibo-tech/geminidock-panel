/**
 * Master switch: drives Antigravity's own plugin state through the official
 * `agy plugin enable|disable` command. config.json is only ever read here.
 *
 * Disabling makes the host unload the hooks, agents and this sidecar, so the
 * panel cannot turn the plugin back on. Re-enable it from Antigravity's plugin
 * manager or with ENABLE_COMMAND.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { PLUGIN_NAME, isExecutableFile, readJsonFileSafe } from "./paths.mjs";
import { agyEnvironment, agyExecutable } from "./platform.mjs";

export const ENABLE_COMMAND = `agy plugin enable ${PLUGIN_NAME}`;
export const SWITCH_WAIT_MS = 20_000;

export function agyCliPath(home = os.homedir(), env = process.env) {
  return agyExecutable(home, env);
}

/** true / false as recorded by the host, or null when it cannot be determined. */
export async function readPluginEnabled({ home = os.homedir() } = {}) {
  const file = path.join(home, ".gemini", "config", "config.json");
  const res = await readJsonFileSafe(file, { maxBytes: 2 * 1024 * 1024 });
  const enabled = res.ok ? res.value?.plugins?.[PLUGIN_NAME]?.enabled : null;
  return typeof enabled === "boolean" ? enabled : null;
}

// Detached: the host may stop this sidecar while the command is finishing.
// On timeout the command is left alone rather than killed during a config write.
function runAgy(cli, args, { home, waitMs, env = process.env }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cli, args, {
        cwd: home,
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: true,
        env: agyEnvironment(home, env)
      });
    } catch {
      resolve({ code: null, timedOut: false });
      return;
    }
    const timer = setTimeout(() => resolve({ code: null, timedOut: true }), waitMs);
    child.once("error", () => {
      clearTimeout(timer);
      resolve({ code: null, timedOut: false });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
    child.unref();
  });
}

/** Success requires both a zero exit code and the host's recorded state to match. */
export async function setPluginEnabled(enabled, { home = os.homedir(), env = process.env, run = runAgy, waitMs = SWITCH_WAIT_MS } = {}) {
  if (typeof enabled !== "boolean") return { ok: false, enabled: null, error: "invalid_request" };
  const cli = agyCliPath(home, env);
  if (!cli || !(await isExecutableFile(cli))) {
    return { ok: false, enabled: await readPluginEnabled({ home }), error: "agy_not_found" };
  }
  const result = await run(cli, ["plugin", enabled ? "enable" : "disable", PLUGIN_NAME], { home, waitMs, env });
  const actual = await readPluginEnabled({ home });
  if (result.timedOut) return { ok: false, enabled: actual, error: "switch_timeout" };
  if (result.code !== 0) return { ok: false, enabled: actual, error: "switch_failed" };
  if (actual !== enabled) return { ok: false, enabled: actual, error: "switch_unconfirmed" };
  return { ok: true, enabled: actual, error: null };
}
