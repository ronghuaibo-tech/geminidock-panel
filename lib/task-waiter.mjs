import { sameNativePath } from "./platform.mjs";
/** Read-only, single-task metadata waiting. No snapshot or result-file cache. */
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  isRealPathWithin,
  isSafeTaskId,
  mapFsErrorCode,
  readJsonFileSafe,
  resolveGeminiDockStateDir as resolveStateDir,
  resolveTasksDir,
  sameMeta,
  statMeta,
  taskIdFromFileName
} from "./paths.mjs";
import { defaultIsPidAlive, KNOWN_STATUSES, TASK_JSON_MAX_BYTES } from "./state-reader.mjs";

export { resolveStateDir };
export const DEFAULT_POLL_INTERVAL_MS = 5000;

const TASK_STATUSES = new Set([...KNOWN_STATUSES, "error", "dispatching", "needs_attention"]);
const TERMINAL_STATUSES = new Set(["done", "error", "failed", "timeout", "cancelled", "exited"]);
const OBSERVED_STATUSES = new Set([...TASK_STATUSES, "worker_exited", "not_found", "read_error", "unknown"]);
const defaultTimer = {
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (handle) => clearTimeout(handle)
};

function observation(status, taskStatus = null, detail = null, freshness = "current") {
  return { status, taskStatus, terminal: TERMINAL_STATUSES.has(status), freshness, detail };
}

function readError(detail) {
  return observation("read_error", null, detail, "read-error");
}

function checkedStateDir(stateDir) {
  if (stateDir === undefined) return resolveStateDir();
  if (typeof stateDir !== "string" || !stateDir.trim() || stateDir.includes("\0")) {
    throw new TypeError("invalid_state_dir");
  }
  return resolveStateDir({ GEMINI_APP_RUN_STATE_DIR: stateDir });
}

/**
 * Read fresh metadata for one safe task ID. The existing filename scheme has
 * a PID suffix, so ID-only lookup enumerates directory names. Only matching
 * files are opened. Multiple matches stay ambiguous, including an old done
 * file alongside a new running file. Nothing is selected by age or liveness.
 *
 * Returns { status, taskStatus, terminal, freshness, detail }. Unknown raw
 * strings and metadata contents are excluded from this whitelist.
 */
export async function probeTask(options = {}) {
  return probeTaskMetadata(options, { target: null });
}

function createTaskProbe() {
  const location = { target: null };
  return (options) => probeTaskMetadata(options, location);
}

async function probeTaskMetadata({ taskId, stateDir, isPidAlive = defaultIsPidAlive } = {}, location) {
  if (!isSafeTaskId(taskId)) throw new TypeError("invalid_task_id");
  const resolvedStateDir = checkedStateDir(stateDir);
  try {
    const realStateDir = await fs.realpath(resolvedStateDir);
    const tasksDir = resolveTasksDir(realStateDir);
    const directoryBefore = await fs.lstat(tasksDir);
    if (directoryBefore.isSymbolicLink() || !directoryBefore.isDirectory()) {
      return readError("path_not_verified");
    }
    // The canonical state root is intentional. A symlinked tasks directory
    // cannot redirect name lookup or reads outside that root.
    const target = location.target;
    let fileName = target?.taskId === taskId && target.realStateDir === realStateDir &&
      target.directoryIno === directoryBefore.ino && target.directoryDev === directoryBefore.dev
      ? target.fileName : null;
    if (fileName === null) {
      location.target = null;
      const directory = await fs.opendir(tasksDir);
      for await (const entry of directory) {
        if (taskIdFromFileName(entry.name) !== taskId) continue;
        if (fileName !== null) return readError("ambiguous_task_id");
        fileName = entry.name;
      }
      if (fileName === null) return observation("not_found", null, "task_not_found", "unknown");
    }

    const filePath = path.join(tasksDir, fileName);
    const fileStat = await fs.lstat(filePath);
    if (fileStat.isSymbolicLink()) return readError("path_not_verified");
    if (!fileStat.isFile()) return readError("not_regular_file");
    if (!sameNativePath(await fs.realpath(filePath), filePath) ||
        !(await isRealPathWithin(filePath, realStateDir)).ok) return readError("path_not_verified");
    const read = await readJsonFileSafe(filePath, { maxBytes: TASK_JSON_MAX_BYTES });
    if (!read.ok) {
      if (read.reason === "ENOENT") location.target = null;
      return readError(read.reason);
    }

    const directoryAfter = await fs.lstat(tasksDir);
    if (directoryAfter.isSymbolicLink() || !directoryAfter.isDirectory() ||
        directoryAfter.ino !== directoryBefore.ino || directoryAfter.dev !== directoryBefore.dev ||
        directoryAfter.mtimeMs !== directoryBefore.mtimeMs || directoryAfter.ctimeMs !== directoryBefore.ctimeMs ||
        !sameMeta(read.meta, await statMeta(filePath))) {
      return readError("file_changed");
    }
    const raw = read.value;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return readError("invalid_metadata");
    if (raw.task_id !== taskId) {
      location.target = null;
      return readError("task_id_mismatch");
    }
    // Retain only the confirmed location. Every observation still comes from
    // a new bounded read, including atomic replacement at the same filename.
    location.target = {
      taskId, realStateDir, fileName,
      directoryIno: directoryBefore.ino,
      directoryDev: directoryBefore.dev
    };
    const status = TASK_STATUSES.has(raw.status) ? raw.status : null;
    if (status === null) return observation("unknown", null, "unknown_status");
    if (!TERMINAL_STATUSES.has(status) && (raw.app_state === "needs_attention" || status === "needs_attention")) {
      return observation("needs_attention", status, "awaiting_user");
    }
    if (status === "running" || status === "dispatching") {
      const pid = Number.isInteger(raw.pid) && raw.pid > 0 && raw.pid <= 2_147_483_647 ? raw.pid : null;
      const pidAlive = pid === null ? null : await isPidAlive(pid);
      if (pidAlive === false) return observation("worker_exited", status, "pid_not_alive");
    }
    return observation(status, status);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      location.target = null;
      return observation("not_found", null, "ENOENT", "unknown");
    }
    return readError(mapFsErrorCode(error));
  }
}

/** No deadline or retry budget. Missing files, stale PIDs and transient read failures
 * are observations, not terminal receipts. Only the task producer may settle a task.
 * The separate one-shot diagnostic never runs in the host's wait command. */
export async function waitForTask({
  taskId,
  stateDir,
  probeOnly = false,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  signal,
  clock = () => performance.now(),
  timer = defaultTimer,
  probe = createTaskProbe()
} = {}) {
  if (!isSafeTaskId(taskId)) throw new TypeError("invalid_task_id");
  const resolvedStateDir = checkedStateDir(stateDir);
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 2_147_483_647) {
    throw new RangeError("invalid_poll_interval");
  }
  const startedAt = clock();
  return new Promise((resolve) => {
    let settled = false;
    let checks = 0;
    let pollTimer;
    let last = observation("unknown", null, "not_checked", "unknown");

    function finish(reason) {
      if (settled) return;
      settled = true;
      timer.clearTimeout(pollTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        taskId,
        status: last.status,
        taskStatus: last.taskStatus,
        terminal: last.terminal,
        freshness: last.freshness,
        reason,
        detail: last.detail,
        elapsedMs: Math.max(0, Math.round(clock() - startedAt)),
        checks
      });
    }

    function onAbort() {
      finish("interrupted");
    }

    async function check() {
      if (settled) return;
      checks += 1;
      try {
        const current = await probe({ taskId, stateDir: resolvedStateDir, signal });
        if (settled) return;
        if (!current || !OBSERVED_STATUSES.has(current.status)) {
          last = readError("invalid_probe");
        } else if (TERMINAL_STATUSES.has(current.status) &&
                   (current.freshness !== "current" || current.taskStatus !== current.status)) {
          last = readError("unconfirmed_terminal");
        } else {
          last = observation(current.status, TASK_STATUSES.has(current.taskStatus) ? current.taskStatus : null,
            current.detail ?? null, current.freshness ?? "unknown");
        }
      } catch {
        if (settled) return;
        last = readError("probe_failed");
      }
      if (signal?.aborted) return finish("interrupted");
      if (last.terminal) return finish("terminal");
      if (last.status === "needs_attention" && last.freshness === "current") return finish("needs_attention");
      if (probeOnly) return finish("observed");
      pollTimer = timer.setTimeout(check, pollIntervalMs);
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) return finish("interrupted");
    void check();
  });
}
