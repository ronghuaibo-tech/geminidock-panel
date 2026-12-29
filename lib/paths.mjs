/**
 * Path resolution and guarded file helpers shared by the sidecar and the hook.
 *
 * Security rules (design v0.3 §5.3, §6.2, M0-9):
 * - Task IDs are strictly validated before they touch the filesystem.
 * - Result files are only read when their realpath stays inside the task's
 *   declared working directory (`dir`); symlink escapes are rejected.
 * - Only file *tails* / *heads* are read, never whole large files.
 */
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_GEMINIDOCK_STATE_DIR = "/tmp/gemini-app-run-state";
export const TASKS_SUBDIR = "tasks";
export const POOL_FILE_NAME = "conv_pool.json";
export const RESULT_FILE_BASENAME = "result.md";
export const PLUGIN_NAME = "geminidock-panel";

/** GeminiDock task ids look like `20261229-112028`; files are `<taskId>-<pid>.json`. */
const TASK_ID_RE = /^\d{8}-\d{6}$/;
const TASK_FILE_RE = /^(\d{8}-\d{6})-\d+\.json$/;

export function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

export function isSafeTaskId(value) {
  return typeof value === "string" && TASK_ID_RE.test(value);
}

/** Extract the task id from a state-file name, or `null` when the name is not a task file. */
export function taskIdFromFileName(fileName) {
  const match = TASK_FILE_RE.exec(fileName);
  return match ? match[1] : null;
}

export function resolveGeminiDockStateDir(env = process.env) {
  const custom = nonEmptyString(env.GEMINI_APP_RUN_STATE_DIR);
  return path.resolve(custom || DEFAULT_GEMINIDOCK_STATE_DIR);
}

export function resolveTasksDir(stateDir) {
  return path.join(stateDir, TASKS_SUBDIR);
}

export function resolvePoolFile(stateDir) {
  return path.join(stateDir, POOL_FILE_NAME);
}

/**
 * The host exports `PLUGIN_DATA` (…/plugin_data/<plugin-name>) to hooks, MCP
 * servers and sidecars. Fall back to the well-known Antigravity layout so the
 * server can also be exercised from a plain shell.
 */
export function resolvePluginDataDir(env = process.env, { homedir = os.homedir } = {}) {
  const injected = nonEmptyString(env.PLUGIN_DATA);
  if (injected && path.isAbsolute(injected)) {
    return path.resolve(injected);
  }
  const geminiDir = nonEmptyString(env.ANTIGRAVITY_GEMINI_DIR);
  if (geminiDir && path.isAbsolute(geminiDir)) {
    return path.join(path.resolve(geminiDir), "plugin_data", PLUGIN_NAME);
  }
  const geminiHome = nonEmptyString(env.GEMINI_HOME);
  if (geminiHome && path.isAbsolute(geminiHome)) {
    const resolved = path.resolve(geminiHome);
    const root = path.basename(resolved).toLowerCase() === ".gemini" ? resolved : path.join(resolved, ".gemini");
    return path.join(root, "antigravity", "plugin_data", PLUGIN_NAME);
  }
  return path.join(path.resolve(homedir()), ".gemini", "antigravity", "plugin_data", PLUGIN_NAME);
}

/** Metadata tuple used to decide whether a file must be re-read (design §5.4). */
export async function statMeta(filePath) {
  try {
    const st = await fs.stat(filePath, { bigint: false });
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

export function sameMeta(a, b) {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);
}

/**
 * Read a JSON file with a hard byte cap. Never throws; returns a reason code
 * instead of an Error so callers cannot leak filesystem paths into responses.
 */
export async function readJsonFileSafe(filePath, { maxBytes = 256 * 1024 } = {}) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close();
      return { ok: false, reason: "not_regular_file" };
    }
    const meta = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    if (st.size > maxBytes) {
      await handle.close();
      return { ok: false, reason: "too_large", meta };
    }
    const buf = Buffer.alloc(st.size);
    if (st.size > 0) await handle.read(buf, 0, st.size, 0);
    await handle.close();
    handle = null;
    let value;
    try {
      value = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      return { ok: false, reason: "invalid_json", meta };
    }
    return { ok: true, value, meta };
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    return { ok: false, reason: mapFsErrorCode(err) };
  }
}

/**
 * Read at most `maxBytes` from the end (or start) of a regular file using a
 * positional read, so a multi-megabyte result never has to be loaded whole.
 */
export async function readSlice(filePath, { maxBytes = 8192, from = "tail" } = {}) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close();
      return { ok: false, reason: "not_regular_file" };
    }
    const total = st.size;
    const length = Math.min(total, maxBytes);
    const offset = from === "tail" ? total - length : 0;
    const buf = Buffer.alloc(length);
    if (length > 0) {
      await handle.read(buf, 0, length, offset);
    }
    await handle.close();
    handle = null;
    const meta = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    return { ok: true, bytes: buf, totalSize: total, offset, truncated: total > length, meta };
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    return { ok: false, reason: mapFsErrorCode(err) };
  }
}

/**
 * realpath-confinement check. Both paths must exist; the resolved file must be
 * the root itself or live below it. Symlinks pointing outside the root fail.
 */
export async function isRealPathWithin(filePath, rootDir) {
  const file = nonEmptyString(filePath);
  const root = nonEmptyString(rootDir);
  if (!file || !root || !path.isAbsolute(file) || !path.isAbsolute(root)) return { ok: false, reason: "not_absolute" };
  let realFile;
  let realRoot;
  try {
    [realFile, realRoot] = await Promise.all([fs.realpath(file), fs.realpath(root)]);
  } catch {
    return { ok: false, reason: "unresolvable" };
  }
  const rel = path.relative(realRoot, realFile);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, reason: "outside_root" };
  }
  return { ok: true };
}

export async function pathExists(target) {
  try {
    await fs.access(target, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function isExecutableFile(target) {
  try {
    await fs.access(target, fsConstants.X_OK);
    const st = await fs.stat(target);
    return st.isFile();
  } catch {
    return false;
  }
}

export function mapFsErrorCode(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") return "ENOENT";
  if (code === "EACCES" || code === "EPERM") return "EACCES";
  if (code === "ELOOP") return "ELOOP";
  if (code === "ENAMETOOLONG") return "ENAMETOOLONG";
  return "EIO";
}

/** Octal permission string like `0755` (macOS ls style, 4 digits). */
export function formatMode(mode) {
  return typeof mode === "number" ? `0${(mode & 0o7777).toString(8)}` : null;
}
