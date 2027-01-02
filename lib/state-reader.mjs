/**
 * Read-only GeminiDock state adapter (design v0.3 §5.3, §5.4, §6.1, §6.3).
 *
 * What it does:
 * - Lists `<stateDir>/tasks/<taskId>-<pid>.json`, reads each JSON through a
 *   mtime/size/inode cache so 1–2 s polling never re-reads unchanged files.
 * - Reads `conv_pool.json` the same way.
 * - Reads only the head (1 KB) and tail (≤ 8 KB) of `result.md`, and only
 *   after a realpath-confinement check against the task's declared `dir`.
 * - Projects every task into a strict field whitelist. `prompt`, `brief`,
 *   `conv_id`, absolute paths and raw error strings never leave this module.
 *
 * What it never does: spawn `gemini-app-run`, call MCP `status`, touch AX,
 * or interpret "no result file" as anything other than "no result file yet".
 */
import fs from "node:fs/promises";
import path from "node:path";
import { pathMatchesWorkspace, resolveRealPath } from "./workspaces.mjs";
import {
  RESULT_FILE_BASENAME,
  isRealPathWithin,
  isSafeTaskId,
  nonEmptyString,
  readJsonFileSafe,
  readSlice,
  resolvePoolFile,
  resolveTasksDir,
  sameMeta,
  statMeta,
  taskIdFromFileName
} from "./paths.mjs";

export const RESULT_MAX_BYTES = 8192;
export const RESULT_MAX_LINES = 20;
export const HEAD_MAX_BYTES = 1024;
export const TASK_JSON_MAX_BYTES = 256 * 1024;
export const TASK_SCAN_LIMIT = 5000;

export const KNOWN_STATUSES = Object.freeze(["queued", "running", "done", "failed", "timeout", "cancelled", "exited"]);
export const KNOWN_APP_STATES = Object.freeze([
  "working",
  "queued",
  "needs_attention",
  "stopped_retrying",
  "done",
  "failed",
  "lost"
]);
export const KNOWN_OUTCOMES = Object.freeze(["ok", "partial", "blocked"]);

const DOWNGRADE_MARKER = "[自动自检降级]";
const OUTCOME_RE = /^(?:[#>*\-\s]*)状态\s*[:：]\s*(ok|partial|blocked|pass|fail)\b/i;
const MODEL_RE = /\b(Neon|Helium)\b/i;

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

export function normalizeModelTier(raw) {
  const s = nonEmptyString(raw);
  if (!s) return null;
  const m = MODEL_RE.exec(s);
  if (!m || MODEL_RE.test(s.slice(m.index + m[0].length))) return null;
  return m[1].toLowerCase() === "neon" ? "Neon" : "Helium";
}

/** Replace absolute paths and cap length so error text cannot leak locations. */
export function sanitizeErrorText(raw) {
  const s = nonEmptyString(raw);
  if (!s) return null;
  const stripped = s
    .replace(/(?:(?<![a-z])[a-z]:[\\/]|\\\\|(?<!:)\/\/)[^\r\n]*/gi, "<路径>")
    .replace(/(^|[\s=:：('"\[{（「『,，])(\/(?!\/)[^\s"'`<>「」『』（）()\[\]]+)/g, "$1<路径>")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return null;
  return stripped.length > 160 ? `${stripped.slice(0, 159)}…` : stripped;
}

export function isDoneMarker(line) {
  return typeof line === "string" && line.trim().replace(/[`*_\s]/g, "") === "DONE";
}

/** `reportedOutcome` is Gemini's self-reported first line — never a QA verdict. */
export function parseReportedOutcome(headText) {
  if (typeof headText !== "string") return null;
  for (const line of headText.split("\n")) {
    if (!line.trim()) continue;
    const m = OUTCOME_RE.exec(line.trim());
    return m ? m[1].toLowerCase() : null;
  }
  return null;
}

/**
 * Derive result facts from the head + tail slices.
 * `qualityDowngraded` is `null` only when the tail could not be read; the
 * GeminiDock marker is always appended at the very end, so a readable tail that
 * lacks it reliably means "not downgraded".
 */
export function parseResultFacts({ headText, tailText, tailReadOk }) {
  const facts = {
    reportedOutcome: parseReportedOutcome(headText),
    qualityDowngraded: null,
    doneMarkerObserved: null
  };
  if (!tailReadOk || typeof tailText !== "string") return facts;
  facts.qualityDowngraded = tailText.includes(DOWNGRADE_MARKER);
  const lines = tailText.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  facts.doneMarkerObserved = lines.length > 0 && isDoneMarker(lines[lines.length - 1]);
  return facts;
}

/** Build the ≤ N line preview from a tail slice. */
export function buildPreview(tailText, { maxLines = RESULT_MAX_LINES, offset = 0 } = {}) {
  if (typeof tailText !== "string") return { preview: null, truncated: false };
  let text = tailText;
  if (offset > 0) {
    // First line may start mid-character / mid-line; drop it.
    const nl = text.indexOf("\n");
    text = nl >= 0 ? text.slice(nl + 1) : "";
  }
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  const truncated = lines.length > maxLines;
  const kept = (truncated ? lines.slice(-maxLines) : lines).join("\n");
  return { preview: kept, truncated };
}

export function displayStateFor(raw, result, pidAlive) {
  const status = nonEmptyString(raw?.status);
  if (status === "queued") return "queued";
  if (status === "running") {
    if (pidAlive === false) return "exited_unconfirmed";
    return result?.available && (result.resultBytesObserved ?? 0) > 0 ? "running_writing" : "running_no_result";
  }
  if (status === "done") {
    return result?.reportedOutcome === "partial" || result?.qualityDowngraded === true ? "finished_partial" : "finished";
  }
  if (status === "failed" || status === "timeout" || status === "cancelled" || status === "exited") return status;
  return "unknown";
}

function finiteOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function stringOrNull(v, max = 200) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Project a raw task JSON into the public DTO whitelist (§6.1). Every missing
 * field stays `null`; nothing is defaulted or inferred.
 */
export function buildTaskDto(raw, result, { pidAlive = null } = {}) {
  const r = raw && typeof raw === "object" ? raw : {};
  const statusRaw = stringOrNull(r.status, 40);
  const appStateRaw = stringOrNull(r.app_state, 40);
  const modelObservedRaw = stringOrNull(r.model_tier, 120);
  const resultInfo =
    result && typeof result === "object"
      ? result
      : {
          available: false,
          reason: "no_result_path",
          reportedOutcome: null,
          qualityDowngraded: null,
          doneMarkerObserved: null,
          resultBytesObserved: null,
          resultPreview: null,
          resultPreviewTruncated: false
        };
  return {
    taskId: stringOrNull(r.task_id, 40),
    statusRaw,
    statusKnown: Boolean(statusRaw && KNOWN_STATUSES.includes(statusRaw)),
    appStateRaw,
    appStateKnown: appStateRaw === null ? null : KNOWN_APP_STATES.includes(appStateRaw),
    attention: appStateRaw === "needs_attention",
    retrying: appStateRaw === "stopped_retrying",
    queuedAt: finiteOrNull(r.queued_at),
    runStartedAt: finiteOrNull(r.dispatched_at ?? r.started_ts),
    deadlineAt: finiteOrNull(r.deadline_ts),
    finishedAt: stringOrNull(r.finished_at, 40),
    elapsedSec: finiteOrNull(r.elapsed_sec),
    requestedModel: stringOrNull(r.requested_model_tier, 40),
    modelObservedRaw,
    modelObservedNormalized: normalizeModelTier(modelObservedRaw),
    modelObservedAt: stringOrNull(r.app_checked_at, 40),
    redispatchCount: finiteOrNull(r.redispatch_count),
    qualityFollowupCount: finiteOrNull(r.quality_followups),
    pidAlive,
    errorSummary: sanitizeErrorText(r.error),
    projectBasename: r.dir ? stringOrNull(path.basename(nonEmptyString(r.dir)), 80) : null,
    displayState: displayStateFor(r, resultInfo, pidAlive),
    reportedOutcome: resultInfo.reportedOutcome ?? null,
    qualityDowngraded: resultInfo.qualityDowngraded ?? null,
    doneMarkerObserved: resultInfo.doneMarkerObserved ?? null,
    resultAvailable: Boolean(resultInfo.available),
    resultUnavailableReason: resultInfo.available ? null : (resultInfo.reason ?? "unknown"),
    resultFileName: resultInfo.available ? RESULT_FILE_BASENAME : null,
    resultBytesObserved: resultInfo.resultBytesObserved ?? null,
    resultPreview: resultInfo.resultPreview ?? null,
    resultPreviewTruncated: Boolean(resultInfo.resultPreviewTruncated)
  };
}

/** Default liveness probe: `kill(pid, 0)` is a local syscall, not an AX/CLI call. */
export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "ESRCH" ? false : err?.code === "EPERM" ? true : null;
  }
}

/* ------------------------------------------------------------------ */
/* Snapshot reader                                                     */
/* ------------------------------------------------------------------ */

export function createSnapshotReader({
  stateDir,
  now = () => new Date(),
  resultMaxBytes = RESULT_MAX_BYTES,
  resultMaxLines = RESULT_MAX_LINES,
  isPidAlive = defaultIsPidAlive,
  includePreview = true
} = {}) {
  const jsonCache = new Map(); // filePath → { meta, value }
  const resultCache = new Map(); // resultPath → { meta, info }
  const stats = { jsonReads: 0, resultReads: 0, cacheHits: 0, jsonCacheEvictions: 0 };
  let jsonCacheBytes = 0;

  function forgetJson(filePath) {
    const cached = jsonCache.get(filePath);
    if (cached) jsonCacheBytes -= cached.meta?.size || 0;
    jsonCache.delete(filePath);
  }

  function rememberJson(filePath, entry) {
    forgetJson(filePath);
    jsonCache.set(filePath, entry);
    jsonCacheBytes += entry.meta?.size || 0;
    // Bound retained parsed documents by both entry count and source bytes.
    while (jsonCache.size > 512 || jsonCacheBytes > 8 * 1024 * 1024) {
      forgetJson(jsonCache.keys().next().value);
      stats.jsonCacheEvictions += 1;
    }
  }

  async function readJsonCached(filePath) {
    const meta = await statMeta(filePath);
    if (!meta) {
      const cached = jsonCache.get(filePath);
      forgetJson(filePath);
      return cached
        ? { ok: true, value: cached.value, meta: cached.meta, freshness: "stale", fromCache: true }
        : { ok: false, reason: "ENOENT", freshness: "read-error" };
    }
    const cached = jsonCache.get(filePath);
    if (cached && sameMeta(cached.meta, meta)) {
      stats.cacheHits += 1;
      return { ok: true, value: cached.value, meta, freshness: "current", fromCache: true };
    }
    const res = await readJsonFileSafe(filePath, { maxBytes: TASK_JSON_MAX_BYTES });
    stats.jsonReads += 1;
    if (res.ok) {
      rememberJson(filePath, { meta: res.meta, value: res.value });
      return { ok: true, value: res.value, meta: res.meta, freshness: "current", fromCache: false };
    }
    if (cached) {
      return { ok: true, value: cached.value, meta: cached.meta, freshness: "stale", fromCache: true };
    }
    return { ok: false, reason: res.reason, freshness: "read-error" };
  }

  async function readResultInfo(rawTask) {
    const resultPath = nonEmptyString(rawTask?.result_path);
    const dir = nonEmptyString(rawTask?.dir);
    const base = { available: false, reportedOutcome: null, qualityDowngraded: null, doneMarkerObserved: null, resultBytesObserved: null, resultPreview: null, resultPreviewTruncated: false };
    if (!resultPath || !dir) return { ...base, reason: "no_result_path" };
    // Missing file first: "no result yet" is not a security rejection, even
    // when the project (and therefore its `dir`) is no longer resolvable.
    const meta = await statMeta(resultPath);
    if (!meta) {
      resultCache.delete(resultPath);
      try {
        const linkStat = await fs.lstat(resultPath);
        return { ...base, reason: linkStat.isSymbolicLink() ? "path_not_verified" : "ENOENT" };
      } catch (err) {
        return { ...base, reason: err?.code === "ENOENT" ? "ENOENT" : "path_not_verified" };
      }
    }
    const confinement = await isRealPathWithin(resultPath, dir);
    if (!confinement.ok) return { ...base, reason: "path_not_verified" };
    if (path.basename(resultPath) !== RESULT_FILE_BASENAME) return { ...base, reason: "unexpected_file" };
    const cached = resultCache.get(resultPath);
    if (cached && sameMeta(cached.meta, meta)) {
      stats.cacheHits += 1;
      return { ...cached.info, fromCache: true };
    }
    const tail = await readSlice(resultPath, { maxBytes: resultMaxBytes, from: "tail" });
    const head = await readSlice(resultPath, { maxBytes: HEAD_MAX_BYTES, from: "head" });
    stats.resultReads += 1;
    if (!tail.ok || !head.ok) {
      return { ...base, reason: tail.ok ? head.reason : tail.reason };
    }
    const facts = parseResultFacts({
      headText: head.bytes.toString("utf8"),
      tailText: tail.bytes.toString("utf8"),
      tailReadOk: true
    });
    const preview = includePreview ? buildPreview(tail.bytes.toString("utf8"), { maxLines: resultMaxLines, offset: tail.offset }) : { preview: null, truncated: false };
    const info = {
      available: true,
      reason: null,
      ...facts,
      resultBytesObserved: tail.totalSize,
      resultPreview: preview.preview,
      resultPreviewTruncated: tail.truncated || preview.truncated,
      fromCache: false
    };
    resultCache.delete(resultPath);
    resultCache.set(resultPath, { meta, info });
    if (resultCache.size > 128) resultCache.delete(resultCache.keys().next().value);
    return info;
  }

  async function listTaskEntries(limit = 50, { maxScan = 5000 } = {}) {
    const dir = resolveTasksDir(stateDir);
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (err) {
      const reason = err?.code === "ENOENT" ? "unknown" : "read-error";
      return { ok: false, reason, entries: [] };
    }
    const entries = [];
    let scanned = 0;
    for (const name of names) {
      if (scanned >= maxScan) break;
      const taskId = taskIdFromFileName(name);
      if (taskId) scanned += 1;
      if (!taskId) continue;
      const filePath = path.join(dir, name);
      const meta = await statMeta(filePath);
      if (!meta) continue;
      entries.push({ taskId, filePath, fileName: name, meta });
    }
    entries.sort((a, b) => b.meta.mtimeMs - a.meta.mtimeMs);
    return {
      ok: true,
      reason: "current",
      entries: entries.slice(0, limit),
      scanLimited: scanned >= maxScan && names.length > scanned
    };
  }

  async function loadTask(entry) {
    const res = await readJsonCached(entry.filePath);
    if (!res.ok) return { raw: null, freshness: "read-error" };
    const raw = res.value && typeof res.value === "object" ? res.value : null;
    if (!raw) return { raw: null, freshness: "read-error" };
    if (nonEmptyString(raw.task_id) && raw.task_id !== entry.taskId) {
      return { raw: null, freshness: "read-error" };
    }
    return { raw, freshness: res.freshness };
  }

  async function getReusablePoolSnapshot() {
    const res = await readJsonCached(resolvePoolFile(stateDir));
    if (!res.ok) return null;
    const conversations = res.value?.conversations;
    if (!conversations || typeof conversations !== "object" || Array.isArray(conversations)) return null;
    const nowSec = now().getTime() / 1000;
    const mounts = [];
    for (const c of Object.values(conversations)) {
      if (!c || typeof c !== "object") continue;
      if (c.status !== "idle") continue;
      if (Number.isInteger(c.busy_pid) && c.busy_pid > 0) continue;
      if (Number(c.reserved_until) > nowSec) continue;
      if (c.last_done === false) continue;
      if (c.last_outcome && c.last_outcome !== "done") continue;
      const mount = nonEmptyString(c.mount_dir);
      if (mount) mounts.push(await resolveRealPath(mount));
    }
    return mounts;
  }

  async function countIdleSlotsForDir(dir, mounts) {
    const d = nonEmptyString(dir);
    if (!d || !Array.isArray(mounts)) return null;
    const wanted = await resolveRealPath(d);
    return mounts.reduce((count, mount) => count + (mount && pathMatchesWorkspace(mount, wanted) ? 1 : 0), 0);
  }

  async function toDto(raw, freshness, entry, reusableMounts) {
    const [result, mounts] = await Promise.all([
      readResultInfo(raw),
      reusableMounts === undefined ? getReusablePoolSnapshot() : Promise.resolve(reusableMounts)
    ]);
    const pid = Number.isInteger(raw.pid) ? raw.pid : null;
    const pidAlive = pid ? isPidAlive(pid) : null;
    return {
      ...buildTaskDto(raw, result, { pidAlive }),
      sourceFreshness: freshness,
      taskUpdatedAt: entry && entry.meta && typeof entry.meta.mtimeMs === "number" ? entry.meta.mtimeMs : null,
      workspaceIdleSlots: await countIdleSlotsForDir(raw.dir, mounts)
    };
  }

  return {
    stateDir,
    stats,
    async readPool() {
      const res = await readJsonCached(resolvePoolFile(stateDir));
      const empty = { poolRegistered: null, poolBusy: null, poolReserved: null, poolCandidateCount: null, freshness: res.freshness ?? "unknown" };
      if (!res.ok) return empty;
      const conversations = res.value?.conversations;
      if (!conversations || typeof conversations !== "object" || Array.isArray(conversations)) return empty;
      const list = Object.values(conversations);
      const nowSec = now().getTime() / 1000;
      let busy = 0;
      let reserved = 0;
      for (const c of list) {
        if (!c || typeof c !== "object") continue;
        if (c.status === "busy" || (Number.isInteger(c.busy_pid) && c.busy_pid > 0)) {
          busy += 1;
          continue;
        }
        if (Number(c.reserved_until) > nowSec) reserved += 1;
      }
      return { poolRegistered: list.length, poolBusy: busy, poolReserved: reserved, poolCandidateCount: null, freshness: res.freshness };
    },

    /** Summaries for the "recent tasks" list and the current-task card. */
    async readRecentTasks({ limit = 10, withPreview = false, workspaces = [] } = {}) {
      const scope = Array.isArray(workspaces) ? workspaces : [];
      const scoped = scope.length > 0;
      const listed = await listTaskEntries(scoped ? TASK_SCAN_LIMIT : limit, { maxScan: TASK_SCAN_LIMIT });
      if (!listed.ok) return { freshness: listed.reason, tasks: [] };
      const resolvedScope = scoped ? await Promise.all(scope.map((w) => resolveRealPath(w))) : [];
      const reusableMounts = await getReusablePoolSnapshot();
      const tasks = [];
      for (const entry of listed.entries) {
        if (tasks.length >= limit) break;
        const { raw, freshness } = await loadTask(entry);
        if (!raw) continue;
        if (scoped) {
          const [rd, rm] = await Promise.all([resolveRealPath(raw.dir), resolveRealPath(raw.mount_dir)]);
          const inScope = resolvedScope.some((w) => pathMatchesWorkspace(rd, w) || pathMatchesWorkspace(rm, w));
          if (!inScope) continue;
        }
        const dto = await toDto(raw, freshness, entry, reusableMounts);
        if (!withPreview) {
          dto.resultPreview = null;
          dto.resultPreviewTruncated = false;
        }
        tasks.push(dto);
      }
      return {
        freshness: tasks.length === 0 && listed.entries.length > 0 && !scoped ? "read-error" : "current",
        tasks,
        workspaceScoped: scoped,
        scanLimited: Boolean(listed.scanLimited)
      };
    },

    /** Single task by id. The id must match a file in the tasks dir (never a path). */
    async inspectTask(taskId) {
      if (!isSafeTaskId(taskId)) return { found: false, reason: "invalid_task_id" };
      const listed = await listTaskEntries(TASK_SCAN_LIMIT);
      if (!listed.ok) return { found: false, reason: listed.reason };
      const entry = listed.entries.find((e) => e.taskId === taskId);
      if (!entry) return { found: false, reason: "task_not_found" };
      const { raw, freshness } = await loadTask(entry);
      if (!raw) return { found: false, reason: "task_unreadable" };
      const dto = await toDto(raw, freshness, entry);
      return { found: true, task: dto };
    },

    async readTasksDirFreshness() {
      const listed = await listTaskEntries(1);
      return listed.reason;
    }
  };
}
