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
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { geminiDockCliPath, cliInvocation } from "./diagnostics.mjs";
import { isExecutableFile, nonEmptyString, readJsonFileSafe, resolvePoolFile } from "./paths.mjs";
import { defaultIsPidAlive } from "./state-reader.mjs";
import { pathMatchesWorkspace, resolveRealPath } from "./workspaces.mjs";
import { withProcessLock } from "./process-lock.mjs";

export function cooldownKey(workspace, paths = path) {
  return paths === path.win32 ? paths.resolve(workspace).toLowerCase() : workspace;
}

function isCoolingDown(state, workspace, nowMs) {
  const key = cooldownKey(workspace);
  return Object.entries(state).some(([saved, last]) => cooldownKey(saved) === key &&
    Number.isFinite(Number(last)) && nowMs - Number(last) < AUTO_PREPARE_COOLDOWN_MS);
}

export const AUTO_PREPARE_COOLDOWN_MS = 10 * 60_000;
export const AUTO_PREPARE_STATE_FILE = "auto-prepare-state.json";
export const AUTO_PREPARE_LOG_FILE = "auto-prepare.log";

/**
 * Return the first workspace that has no *reusable* idle slot and no in-flight
 * busy slot in conv_pool.json, or null.
 *
 * Mirrors GeminiDock's pool_candidates_for_mount: a slot is reusable only when
 * idle, not busy, NOT inside its post-success reservation window
 * (`reserved_until > now`, default 2h kept for the original owner's follow-up)
 * and its last task did not end unfinished/failed. A workspace with an active
 * busy slot is skipped (wait for the running task; its slot becomes reusable /
 * reservable afterwards and the next hook can then top up a new slot).
 */
export async function findWorkspaceNeedingSlot({ stateDir, workspaces, dataDir, now = () => Date.now(), isPidAlive = defaultIsPidAlive }) {
  const list = Array.isArray(workspaces) ? workspaces : [];
  if (list.length === 0) return null;
  let cooldownState = {};
  const nowMs = now();
  if (dataDir) {
    const saved = await readJsonFileSafe(path.join(dataDir, AUTO_PREPARE_STATE_FILE), { maxBytes: 256 * 1024 });
    if (saved.ok && saved.value && typeof saved.value === "object" && !Array.isArray(saved.value)) {
      cooldownState = saved.value;
      if (list.every((workspace) => isCoolingDown(cooldownState, workspace, nowMs))) {
        return { action: "cooldown", workspace: null };
      }
    }
  }
  const poolResult = await readJsonFileSafe(resolvePoolFile(stateDir), { maxBytes: 2 * 1024 * 1024 });
  const pool = poolResult.ok ? poolResult.value : null;
  const convs =
    pool && pool.conversations && typeof pool.conversations === "object" && !Array.isArray(pool.conversations)
      ? Object.values(pool.conversations)
      : [];
  const nowSec = nowMs / 1000;
  const reusableMounts = [];
  const busyMounts = [];
  for (const c of convs) {
    if (!c || typeof c !== "object") continue;
    const mount = nonEmptyString(c.mount_dir);
    if (!mount) continue;
    const busyActive =
      c.status === "busy" && ((c.task_id && c.account) || (Number.isInteger(c.busy_pid) && c.busy_pid > 0 && isPidAlive(c.busy_pid)));
    if (busyActive) {
      busyMounts.push(await resolveRealPath(mount));
      continue;
    }
    if (c.status !== "idle") continue;
    if (Number.isInteger(c.busy_pid) && c.busy_pid > 0) continue;
    if (Number(c.reserved_until) > nowSec) continue;
    if (c.last_done === false) continue;
    if (c.last_outcome && c.last_outcome !== "done") continue;
    reusableMounts.push(await resolveRealPath(mount));
  }
  let coolingDown = false;
  for (const w of list) {
    if (isCoolingDown(cooldownState, w, nowMs)) {
      coolingDown = true;
      continue;
    }
    const rw = await resolveRealPath(w);
    if (reusableMounts.some((m) => pathMatchesWorkspace(m, rw))) continue;
    if (busyMounts.some((m) => pathMatchesWorkspace(m, rw))) continue;
    return w;
  }
  return coolingDown ? { action: "cooldown", workspace: null } : null;
}

/**
 * Maybe spawn prepare-pool for the first workspace without an idle slot.
 * Returns `{ action: "spawned" | "no_need" | "cooldown" | "error", workspace? }`.
 */
export async function maybeAutoPrepare(options = {}) {
  try {
    const locked = await withProcessLock(options.dataDir, "auto-prepare", () => autoPrepareUnlocked(options));
    return locked.acquired ? locked.value : { action: "busy", detail: "auto_prepare_busy", retry: true };
  } catch {
    return { action: "error", detail: "auto_prepare_lock_failed" };
  }
}

async function autoPrepareUnlocked({
  dataDir,
  stateDir,
  workspaces,
  home = os.homedir(),
  env = process.env,
  now = () => Date.now(),
  spawnFn = spawn
} = {}) {
  try {
    const candidate = await findWorkspaceNeedingSlot({ stateDir, workspaces, dataDir, now });
    if (candidate && typeof candidate === "object" && candidate.action === "cooldown") return { action: "cooldown" };
    const ws = candidate;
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
    const saved = await readJsonFileSafe(statePath, { maxBytes: 256 * 1024 });
    const state = saved.ok && saved.value && typeof saved.value === "object" && !Array.isArray(saved.value) ? saved.value : {};
    const nowMs = now();
    if (isCoolingDown(state, ws, nowMs)) return { action: "cooldown" };

    const logPath = path.join(dataDir, AUTO_PREPARE_LOG_FILE);
    if (process.platform === "win32") {
      const prior = await fs.lstat(logPath).catch(err => { if (err.code !== "ENOENT") throw err; });
      if (prior && (!prior.isFile() || prior.nlink !== 1)) throw new Error("unsafe_log");
    }
    const log = await fs.open(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      await log.write(`\n[${new Date(nowMs).toISOString()}] auto prepare-pool --dir ${ws}\n`);
      let child;
      try {
        child = spawnFn(...cliInvocation(cli, ["prepare-pool", "--dir", ws, "--count", "1"]), {
          detached: true,
          stdio: ["ignore", log.fd, log.fd],
          env,
          windowsHide: true
        });
        const started = await new Promise((resolve) => {
          // Keep the error listener after startup as well. Detached children may
          // report later errors after this function has returned and closed log.
          child.on("error", () => {
            resolve(false);
            void fs.appendFile(logPath, "auto prepare-pool spawn error\n", { mode: 0o600 }).catch(() => {});
          });
          child.once("spawn", () => resolve(true));
        });
        if (!started) return { action: "error", detail: "spawn_failed" };
        child.unref?.();
      } catch {
        return { action: "error", detail: "spawn_failed" };
      }
      state[cooldownKey(ws)] = nowMs;
      const recentState = Object.fromEntries(Object.entries(state)
        .filter(([workspace, timestamp]) => workspace.length <= 1024 && Number.isFinite(timestamp) && nowMs - timestamp < AUTO_PREPARE_COOLDOWN_MS)
        .sort(([a, left], [b, right]) => Number(b === cooldownKey(ws)) - Number(a === cooldownKey(ws)) || right - left)
        .slice(0, 64));
      const tempPath = `${statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await fs.writeFile(tempPath, JSON.stringify(recentState, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        await fs.rename(tempPath, statePath);
      } catch {
        return { action: "error", detail: "cooldown_write_failed", spawned: true, workspace: path.basename(ws) };
      } finally {
        await fs.unlink(tempPath).catch(() => {});
      }
      return { action: "spawned", workspace: path.basename(ws) };
    } finally {
      await log.close().catch(() => {});
    }
  } catch {
    return { action: "error" };
  }
}
