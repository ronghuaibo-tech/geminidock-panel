/**
 * Account-change handling for the conversation-slot pool.
 *
 * Gemini.app's connected folders and conversation slots belong to the active
 * Gemini.app account. When `account_config.active_user_alias` changes, the
 * entries in conv_pool.json are stale: dispatch would try conversations that
 * the new account cannot access. Detection therefore:
 *   1. reads the current alias and compares it with the last alias seen
 *      (PLUGIN_DATA/account-state.json);
 *   2. on change (or a manual rebuild) backs up conv_pool.json and removes the
 *      stale idle entries (busy entries with a live pid are kept);
 *   3. triggers slot creation for the current conversation's workspace.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { readActiveAccountAlias } from "./account-config.mjs";
import { findWorkspaceNeedingSlot, maybeAutoPrepare } from "./auto-prepare.mjs";
import { preparePoolSlot } from "./diagnostics.mjs";
import { nonEmptyString, readUtf8FileSafe, resolvePoolFile, sameMeta, statMeta } from "./paths.mjs";
import { defaultIsPidAlive } from "./state-reader.mjs";
import { normalizeWorkspacePaths, pathMatchesWorkspace, resolveRealPath } from "./workspaces.mjs";
import { withProcessLock } from "./process-lock.mjs";

export const ACCOUNT_STATE_FILE = "account-state.json";
export const POOL_BACKUP_PREFIX = "pool-backup-";

const syncLocks = new Map();
const poolCache = new Map();

async function withSyncLock(key, fn) {
  const prior = syncLocks.get(key) || Promise.resolve();
  const current = prior.then(fn, fn);
  const queued = current.catch(() => {});
  syncLocks.set(key, queued);
  try {
    return await current;
  } finally {
    if (syncLocks.get(key) === queued) syncLocks.delete(key);
  }
}

export async function readAccountState(dataDir) {
  const result = await readUtf8FileSafe(path.join(dataDir, ACCOUNT_STATE_FILE), { maxBytes: 64 * 1024 });
  if (!result.ok) return {};
  try {
    const state = JSON.parse(result.text);
    return state && typeof state === "object" && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

async function writeFileAtomic(filePath, content, beforeRename = async () => {}) {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await beforeRename();
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function writeAccountState(dataDir, state) {
  await writeFileAtomic(path.join(dataDir, ACCOUNT_STATE_FILE), JSON.stringify(state, null, 2) + "\n");
}

/**
 * Back up conv_pool.json and remove stale idle entries. With `onlyWorkspaces`
 * only entries matching those workspaces are removed; otherwise every idle
 * entry (an account switch invalidates all of them). Busy entries whose pid is
 * still alive are kept so an in-flight task is not forgotten.
 */
export async function resetPoolForAccountChange({
  dataDir,
  stateDir,
  onlyWorkspaces = [],
  now = () => Date.now(),
  isPidAlive = defaultIsPidAlive,
  backupToken = randomBytes(4).toString("hex"),
  requireWorkspaceScope = false
} = {}) {
  onlyWorkspaces = normalizeWorkspacePaths(onlyWorkspaces);
  if (requireWorkspaceScope && onlyWorkspaces.length === 0) {
    return { reset: false, removed: 0, kept: 0, reason: "workspace_required" };
  }
  const poolPath = resolvePoolFile(stateDir);
  const poolMeta = await statMeta(poolPath);
  let poolResult = null;
  const cachedPool = poolCache.get(poolPath);
  if (cachedPool && sameMeta(cachedPool.meta, poolMeta)) poolResult = cachedPool.result;
  else {
    const loadedPool = await readUtf8FileSafe(poolPath, { maxBytes: 2 * 1024 * 1024 });
    if (!loadedPool.ok) poolResult = loadedPool;
    else {
      try {
        poolResult = { ok: true, value: JSON.parse(loadedPool.text), text: loadedPool.text, meta: loadedPool.meta };
      } catch {
        poolResult = { ok: false, reason: "invalid_json", meta: loadedPool.meta };
      }
    }
    poolCache.set(poolPath, { meta: poolResult.meta ?? poolMeta, result: poolResult });
    if (poolCache.size > 16) poolCache.delete(poolCache.keys().next().value);
  }
  if (!poolResult.ok) {
    return { reset: false, removed: 0, kept: 0, reason: poolResult.reason === "ENOENT" ? "no_pool" : poolResult.reason === "invalid_json" ? "pool_corrupt" : "pool_unreadable" };
  }
  const raw = poolResult.text;
  const pool = poolResult.value;
  if (!pool || typeof pool !== "object" || Array.isArray(pool) ||
    (Object.hasOwn(pool, "conversations") && (!pool.conversations || typeof pool.conversations !== "object" || Array.isArray(pool.conversations)))) {
    return { reset: false, removed: 0, kept: 0, reason: "pool_invalid" };
  }
  const convs =
    pool && pool.conversations && typeof pool.conversations === "object" && !Array.isArray(pool.conversations)
      ? pool.conversations
      : {};
  const scope = await Promise.all((Array.isArray(onlyWorkspaces) ? onlyWorkspaces : []).map((w) => resolveRealPath(w)));
  if (requireWorkspaceScope && scope.length === 0) {
    return { reset: false, removed: 0, kept: Object.keys(convs).length, reason: "workspace_required" };
  }
  const kept = {};
  let removed = 0;
  for (const [id, c] of Object.entries(convs)) {
    const busy = c && typeof c === "object" && c.status === "busy" && ((c.task_id && c.account) || (Number.isInteger(c.busy_pid) && c.busy_pid > 0 && isPidAlive(c.busy_pid)));
    let inScope = scope.length === 0;
    if (!inScope) {
      const mount = nonEmptyString(c?.mount_dir);
      const mountReal = await resolveRealPath(mount);
      inScope = scope.some((w) => pathMatchesWorkspace(mount, w) || pathMatchesWorkspace(mountReal, w));
    }
    if (busy || !inScope) kept[id] = c;
    else removed += 1;
  }
  const convKeys = Object.keys(convs);
  if (removed === 0 && convKeys.length === Object.keys(kept).length) return { reset: false, removed: 0, kept: convKeys.length };
  let backupName;
  let backupCreated = false;
  try {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    backupName = `${POOL_BACKUP_PREFIX}${new Date(now()).toISOString().replace(/[:.]/g, "-")}-${backupToken}.json`;
    const backupPath = path.join(dataDir, backupName);
    const backupHandle = await fs.open(backupPath, "wx", 0o600);
    backupCreated = true;
    try {
      await backupHandle.writeFile(raw, "utf8");
      await backupHandle.sync();
    } finally {
      await backupHandle.close();
    }
  } catch {
    if (backupCreated) await fs.unlink(path.join(dataDir, backupName)).catch(() => {});
    return { reset: false, removed: 0, kept: Object.keys(convs).length, reason: "backup_failed" };
  }

  const nextPool = { ...pool, conversations: kept };
  try {
    await writeFileAtomic(poolPath, JSON.stringify(nextPool, null, 2) + "\n", async () => {
      // External CLI writers do not share the plugin lock. This detects changes
      // during backup, but a writer can still race this check and the rename.
      if (!sameMeta(poolResult.meta, await statMeta(poolPath))) {
        throw Object.assign(new Error("Pool changed during reset"), { code: "POOL_CHANGED" });
      }
    });
  } catch (err) {
    return { reset: false, removed: 0, kept: Object.keys(convs).length, reason: err?.code === "POOL_CHANGED" ? "pool_changed" : "pool_write_failed", backup: backupName };
  }
  return { reset: true, removed, kept: Object.keys(kept).length, backup: backupName };
}

/** Synchronous (awaited) slot preparation for the manual panel button. */
export async function prepareWorkspaceSlotSync({ stateDir, workspaces, home, env } = {}) {
  const ws = await findWorkspaceNeedingSlot({ stateDir, workspaces });
  if (!ws) return { needed: false, ok: true, summary: "当前工作区已有空闲槽位，无需重建。" };
  const res = await preparePoolSlot({ dir: ws, home, env });
  return { needed: true, workspace: path.basename(ws), ...res };
}

/**
 * Detect an account change; reset stale slots when changed (or when
 * `forceReset`), then prepare slots for `workspaces` with the supplied
 * `prepare` strategy (default: detached background spawn; the manual API
 * passes `prepareWorkspaceSlotSync`).
 */
export async function syncAccount(options = {}) {
  const {
    dataDir,
    stateDir,
    workspaces = [],
    home = os.homedir(),
    env = process.env,
    now = () => Date.now(),
    forceReset = false,
    onlyWorkspaces = [],
    prepare = maybeAutoPrepare,
    spawnFn,
    isPidAlive,
    aliasOverride
  } = options;
  const lockKey = `${path.resolve(dataDir || "")}:${path.resolve(stateDir || "")}`;
  return withSyncLock(lockKey, async () => {
    try {
      const locked = await withProcessLock(dataDir, "account-sync", async () => {
        const alias = aliasOverride !== undefined ? aliasOverride : await readActiveAccountAlias({ home, env, stateDir, refresh: true });
        const state = await readAccountState(dataDir);
        const previous = nonEmptyString(state.alias) || null;
        const changed = Boolean(alias && previous && alias !== previous);
        let poolReset = { reset: false, removed: 0, kept: 0 };
        const result = () => ({ alias, previousAlias: previous, changed, poolReset, prepared: null });
        const scope = normalizeWorkspacePaths(onlyWorkspaces);
        if (forceReset && scope.length === 0) {
          poolReset = { ...poolReset, reason: "workspace_required" };
          return { ...result(), ok: false, error: poolReset.reason };
        }
        if (changed || forceReset) {
          const reset = () => resetPoolForAccountChange({
            dataDir,
            stateDir,
            onlyWorkspaces: changed ? [] : scope,
            requireWorkspaceScope: forceReset && !changed,
            now,
            ...(isPidAlive ? { isPidAlive } : {})
          });
          if (process.platform === "win32") {
            const result = await withProcessLock(stateDir, "desktop", reset);
            poolReset = result.acquired ? result.value : { reset: false, reason: "pool_changed" };
          } else poolReset = await reset();
          // A missing pool is a valid starting point. Every other reset failure
          // must leave the previous alias pending and prevent slot creation.
          if (poolReset.reason && poolReset.reason !== "no_pool") {
            return { ...result(), ok: false, error: poolReset.reason };
          }
        }
        if (alias && alias !== previous) {
          try {
            await writeAccountState(dataDir, {
              alias,
              previousAlias: previous,
              changedAt: changed ? new Date(now()).toISOString() : state.changedAt ?? null,
              checkedAt: new Date(now()).toISOString()
            });
          } catch {
            return { ...result(), ok: false, error: "account_state_write_failed" };
          }
        }
        let prepared = null;
        if (Array.isArray(workspaces) && workspaces.length > 0) {
          try {
            prepared = await prepare({ dataDir, stateDir, workspaces, home, env, now, ...(spawnFn ? { spawnFn } : {}) });
          } catch {
            prepared = { action: "error" };
          }
        }
        const ok = prepared?.action !== "error" && prepared?.ok !== false;
        return { ...result(), prepared, ok, ...(!ok ? { error: prepared?.error || prepared?.detail || "prepare_failed" } : {}) };
      });
      return locked.acquired ? locked.value : { ok: false, error: "sync_busy", retry: true, prepared: null };
    } catch {
      return { ok: false, error: "sync_failed", prepared: null };
    }
  });
}

// UIA can be stalled by a pending desktop dialog. The Hook must still be able
// to install its gate and return the policy; the detached job owns all UI work.
export function syncAccountForHook(options) {
  if (process.platform !== "win32" || options.prepare) return syncAccount(options);
  return new Promise((resolve, reject) => {
    const worker = fileURLToPath(new URL("../windows/cli.mjs", import.meta.url));
    const child = spawn(process.execPath, [worker, "sync-account", ...options.workspaces], {
      detached: true, windowsHide: true, shell: false, stdio: "ignore",
      env: { ...options.env, PLUGIN_DATA: options.dataDir, GEMINI_APP_RUN_STATE_DIR: options.stateDir }
    });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
