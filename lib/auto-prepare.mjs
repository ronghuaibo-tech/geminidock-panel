/**
 * Auto slot creation (user request, 2026-12-29): when a verified App
 * conversation starts (or its workspace is seen for the first time) and the
 * conversation's workspace has no idle GeminiDock conversation slot, spawn a
 * detached `gemini-app-run prepare-pool --dir <workspace> --count 1`.
 *
 * The hook does not wait for it (prepare-pool takes seconds and drives
 * Gemini.app via AX); progress/errors go to PLUGIN_DATA/auto-prepare.log.
 * Per-workspace cooldown avoids repeated attempts on every PreInvocation turn.
 * Best-effort: any failure never blocks the hook or the conversation.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { geminiDockCliPath } from "./diagnostics.mjs";
import { isExecutableFile, nonEmptyString, resolvePoolFile } from "./paths.mjs";
import { pathMatchesWorkspace, resolveRealPath } from "./workspaces.mjs";

export const AUTO_PREPARE_COOLDOWN_MS = 10 * 60_000;
export const AUTO_PREPARE_STATE_FILE = "auto-prepare-state.json";
export const AUTO_PREPARE_LOG_FILE = "auto-prepare.log";

/** Return the first workspace that has no idle slot in conv_pool.json, or null. */
export async function findWorkspaceNeedingSlot({ stateDir, workspaces }) {
  let pool = null;
  try {
    pool = JSON.parse(await fs.readFile(resolvePoolFile(stateDir), "utf8"));
  } catch {
    pool = null;
  }
  const convs =
    pool && pool.conversations && typeof pool.conversations === "object" && !Array.isArray(pool.conversations)
      ? Object.values(pool.conversations)
      : [];
  const idleMounts = [];
  for (const c of convs) {
    if (!c || typeof c !== "object" || c.status !== "idle" || (Number.isInteger(c.busy_pid) && c.busy_pid > 0)) continue;
    const mount = nonEmptyString(c.mount_dir);
    if (mount) idleMounts.push(await resolveRealPath(mount));
  }
  const list = Array.isArray(workspaces) ? workspaces : [];
  for (const w of list) {
    const rw = await resolveRealPath(w);
    const hasIdle = idleMounts.some((m) => pathMatchesWorkspace(m, rw));
    if (!hasIdle) return w;
  }
  return null;
}

/**
 * Maybe spawn prepare-pool for the first workspace without an idle slot.
 * Returns `{ action: "spawned" | "no_need" | "cooldown" | "error", workspace? }`.
 */
export async function maybeAutoPrepare({
  dataDir,
  stateDir,
  workspaces,
  home = os.homedir(),
  env = process.env,
  now = () => Date.now(),
  spawnFn = spawn
} = {}) {
  try {
    const ws = await findWorkspaceNeedingSlot({ stateDir, workspaces });
    if (!ws) return { action: "no_need" };
    let st = null;
    try {
      st = await fs.stat(ws);
    } catch {
      st = null;
    }
    if (!st || !st.isDirectory()) return { action: "error", detail: "dir_not_found" };
    const cli = geminiDockCliPath(home);
    if (!(await isExecutableFile(cli))) return { action: "error", detail: "cli_not_found" };

    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(dataDir, AUTO_PREPARE_STATE_FILE);
    let state = {};
    try {
      state = JSON.parse(await fs.readFile(statePath, "utf8")) || {};
    } catch {
      state = {};
    }
    const last = Number(state[ws]) || 0;
    const nowMs = now();
    if (nowMs - last < AUTO_PREPARE_COOLDOWN_MS) return { action: "cooldown" };
    state[ws] = nowMs;
    await fs
      .writeFile(statePath, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
      .catch(() => {});

    const logPath = path.join(dataDir, AUTO_PREPARE_LOG_FILE);
    const log = await fs.open(logPath, "a", 0o600);
    try {
      log.write(`\n[${new Date(nowMs).toISOString()}] auto prepare-pool --dir ${ws}\n`);
    } catch {
      /* best effort */
    }
    const child = spawnFn(cli, ["prepare-pool", "--dir", ws, "--count", "1"], {
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env,
      windowsHide: true
    });
    child.unref?.();
    await log.close().catch(() => {});
    return { action: "spawned", workspace: path.basename(ws) };
  } catch {
    return { action: "error" };
  }
}
