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
import { defaultStateDir, stateDirectory } from "./platform.mjs";

export const DEFAULT_GEMINIDOCK_STATE_DIR = defaultStateDir();
export const TASKS_SUBDIR = "tasks";
export const POOL_FILE_NAME = "conv_pool.json";
export const RESULT_FILE_BASENAME = "result.md";
export const PLUGIN_NAME = "geminidock-panel";

/** GeminiDock task ids look like `20000102-020000`; files are `<taskId>-<pid>.json`. */
// GeminiDock appends -01, -02, ... for same-second tasks, before the PID.
const TASK_ID_RE = /^\d{8}-\d{6}(?:-\d{2})?$/;
const TASK_FILE_RE = /^(\d{8}-\d{6}(?:-\d{2})?)-\d+\.json$/;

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

export function resolveGeminiDockStateDir(env = process.env, options = {}) {
  return stateDirectory(env, options);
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
    const st = await fs.lstat(filePath, { bigint: false });
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

async function openRegularFile(filePath) {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const before = process.platform === "win32" ? await fs.lstat(filePath) : null;
  if (before && !before.isFile()) return { ok: false, reason: "not_regular_file" };
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | noFollow);
  const st = await handle.stat();
  if (!st.isFile() || (before && (before.ino !== st.ino || before.dev !== st.dev))) {
    await handle.close();
    return { ok: false, reason: "not_regular_file" };
  }
  return { ok: true, handle, meta: { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino } };
}

async function readFileRange(handle, length, offset) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const result = await handle.read(buffer, read, length - read, offset + read);
    if (result.bytesRead === 0) break;
    read += result.bytesRead;
  }
  return read === length ? { ok: true, bytes: buffer } : { ok: false, reason: "short_read" };
}

export async function readBufferFileSafe(filePath, { maxBytes = 256 * 1024 } = {}) {
  let handle;
  try {
    const opened = await openRegularFile(filePath);
    if (!opened.ok) return opened;
    handle = opened.handle;
    const { meta } = opened;
    if (meta.size > maxBytes) return { ok: false, reason: "too_large", meta };
    const result = await readFileRange(handle, meta.size, 0);
    if (!result.ok) return { ...result, meta };
    const after = await handle.stat();
    if (after.size !== meta.size || after.ino !== meta.ino || after.mtimeMs !== meta.mtimeMs) {
      return { ok: false, reason: "file_changed", meta };
    }
    return { ok: true, bytes: result.bytes, meta };
  } catch (err) {
    return { ok: false, reason: mapFsErrorCode(err) };
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function readUtf8FileSafe(filePath, { maxBytes = 256 * 1024 } = {}) {
  let handle;
  try {
    const opened = await openRegularFile(filePath);
    if (!opened.ok) return opened;
    handle = opened.handle;
    const { meta } = opened;
    if (meta.size > maxBytes) return { ok: false, reason: "too_large", meta };
    const result = await readFileRange(handle, meta.size, 0);
    if (!result.ok) return { ...result, meta };
    const after = await handle.stat();
    if (after.size !== meta.size || after.ino !== meta.ino || after.mtimeMs !== meta.mtimeMs) {
      return { ok: false, reason: "file_changed", meta };
    }
    return { ok: true, text: result.bytes.toString("utf8"), meta };
  } catch (err) {
    return { ok: false, reason: mapFsErrorCode(err) };
  } finally {
    await handle?.close().catch(() => {});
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
  const result = await readUtf8FileSafe(filePath, { maxBytes });
  if (!result.ok) return result;
  try {
    return { ok: true, value: JSON.parse(result.text.replace(/^\uFEFF/, "")), meta: result.meta };
  } catch {
    return { ok: false, reason: "invalid_json", meta: result.meta };
  }
}

/**
 * Read at most `maxBytes` from the end (or start) of a regular file using a
 * positional read, so a multi-megabyte result never has to be loaded whole.
 */
export async function readSlice(filePath, { maxBytes = 8192, from = "tail" } = {}) {
  let handle;
  try {
    const opened = await openRegularFile(filePath);
    if (!opened.ok) return opened;
    handle = opened.handle;
    const { meta } = opened;
    const total = meta.size;
    const length = Math.min(total, maxBytes);
    const offset = from === "tail" ? total - length : 0;
    const result = await readFileRange(handle, length, offset);
    if (!result.ok) return { ...result, meta };
    const after = await handle.stat();
    if (after.size !== meta.size || after.ino !== meta.ino || after.mtimeMs !== meta.mtimeMs) {
      return { ok: false, reason: "file_changed", meta };
    }
    return { ok: true, bytes: result.bytes, totalSize: total, offset, truncated: total > length, meta };
  } catch (err) {
    return { ok: false, reason: mapFsErrorCode(err) };
  } finally {
    await handle?.close().catch(() => {});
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
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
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
