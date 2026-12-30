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
import fs from "node:fs/promises";
import path from "node:path";
import { readActiveAccountAlias } from "./account-config.mjs";
import { findWorkspaceNeedingSlot, maybeAutoPrepare } from "./auto-prepare.mjs";
import { preparePoolSlot } from "./diagnostics.mjs";
import { nonEmptyString, resolvePoolFile } from "./paths.mjs";
import { defaultIsPidAlive } from "./state-reader.mjs";
import { pathMatchesWorkspace, resolveRealPath } from "./workspaces.mjs";

export const ACCOUNT_STATE_FILE = "account-state.json";
export const POOL_BACKUP_PREFIX = "pool-backup-";

export async function readAccountState(dataDir) {
  try {
    const s = JSON.parse(await fs.readFile(path.join(dataDir, ACCOUNT_STATE_FILE), "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

export async function writeAccountState(dataDir, state) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dataDir, ACCOUNT_STATE_FILE), JSON.stringify(state, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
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
  isPidAlive = defaultIsPidAlive
} = {}) {
  const poolPath = resolvePoolFile(stateDir);
  let raw;
  try {
    raw = await fs.readFile(poolPath, "utf8");
  } catch {
    return { reset: false, removed: 0, kept: 0, reason: "no_pool" };
  }
  let pool = null;
  try {
    pool = JSON.parse(raw);
  } catch {
    pool = { conversations: {} };
  }
  const convs =
    pool && pool.conversations && typeof pool.conversations === "object" && !Array.isArray(pool.conversations)
      ? pool.conversations
      : {};
  const scope = await Promise.all((Array.isArray(onlyWorkspaces) ? onlyWorkspaces : []).map((w) => resolveRealPath(w)));
  const kept = {};
  let removed = 0;
  for (const [id, c] of Object.entries(convs)) {
    const busy = c && typeof c === "object" && c.status === "busy" && Number.isInteger(c.busy_pid) && c.busy_pid > 0 && isPidAlive(c.busy_pid);
    let inScope = scope.length === 0;
    if (!inScope) {
      const mount = nonEmptyString(c?.mount_dir);
      const mountReal = await resolveRealPath(mount);
      inScope = scope.some((w) => pathMatchesWorkspace(mount, w) || pathMatchesWorkspace(mountReal, w));
    }
    if (busy || !inScope) kept[id] = c;
    else removed += 1;
  }
  if (removed === 0) return { reset: false, removed: 0, kept: Object.keys(kept).length };
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const backupName = `${POOL_BACKUP_PREFIX}${new Date(now()).toISOString().replace(/[:.]/g, "-")}.json`;
  await fs.writeFile(path.join(dataDir, backupName), raw, { encoding: "utf8", mode: 0o600 }).catch(() => {});
  await fs.writeFile(poolPath, JSON.stringify({ conversations: kept }, null, 2) + "\n", { encoding: "utf8" }).catch(() => {});
  return { reset: true, removed, kept: Object.keys(kept).length };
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
export async function syncAccount({
  dataDir,
  stateDir,
  workspaces = [],
  home = process.env.HOME,
  env = process.env,
  now = () => Date.now(),
  forceReset = false,
  onlyWorkspaces = [],
  prepare = maybeAutoPrepare,
  spawnFn,
  isPidAlive,
  aliasOverride
} = {}) {
  const alias = aliasOverride !== undefined ? aliasOverride : await readActiveAccountAlias({ home, env });
  const state = await readAccountState(dataDir);
  const previous = nonEmptyString(state.alias) || null;
  const changed = Boolean(alias && previous && alias !== previous);
  let poolReset = { reset: false, removed: 0, kept: 0 };
  if (changed || forceReset) {
    poolReset = await resetPoolForAccountChange({
      dataDir,
      stateDir,
      onlyWorkspaces: changed ? [] : onlyWorkspaces,
      now,
      ...(isPidAlive ? { isPidAlive } : {})
    });
  }
  if (alias && alias !== previous) {
    await writeAccountState(dataDir, {
      alias,
      previousAlias: previous,
      changedAt: changed ? new Date(now()).toISOString() : state.changedAt ?? null,
      checkedAt: new Date(now()).toISOString()
    }).catch(() => {});
  }
  let prepared = null;
  if (Array.isArray(workspaces) && workspaces.length > 0) {
    try {
      prepared = await prepare({ dataDir, stateDir, workspaces, home, env, now, ...(spawnFn ? { spawnFn } : {}) });
    } catch {
      prepared = { action: "error" };
    }
  }
  return { alias, previousAlias: previous, changed, poolReset, prepared };
}
