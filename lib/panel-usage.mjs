import fs from "node:fs/promises";
import path from "node:path";
import { digest } from "./turn-state.mjs";
import { isSafeTaskId, readJsonFileSafe, sameMeta, statMeta } from "./paths.mjs";
import { QUOTA_BUCKETS, quotaChange } from "./task-usage.mjs";

const counts = ["generations", "dispatches", "followups", "statusQueries", "reads", "waiters", "directWork", "nativeAgents", "schedules"];
const number = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const timestamp = v => number(v) && v < 8.64e15 ? v : null;
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
export const validConversation = v => typeof v === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(v);

// A public projection, not a pass-through: never return stored keys, account identity,
// tool arguments, file paths, or untrusted arbitrary fields from the coordinator log.
export function publicBalance(snapshot) {
  const at = timestamp(snapshot?.at);
  if (!at) return null;
  const values = {};
  for (const key of QUOTA_BUCKETS) {
    const item = snapshot.values?.[key];
    const remaining = item?.remaining;
    if (Number.isFinite(remaining) && remaining >= 0 && remaining <= 1) {
      values[key] = { remaining, reset: timestamp(item.reset) };
    }
  }
  return Object.keys(values).length ? { at, values } : null;
}

export function publicRequest(raw) {
  if (!object(raw) || !timestamp(raw.startedAt)) return null;
  const before = publicBalance(raw.before);
  const after = publicBalance(raw.after);
  const result = {
    startedAt: raw.startedAt, finishedAt: timestamp(raw.finishedAt), waiting: number(raw.pendingWait) !== null,
    partial: raw.coverage === "partial", before, after, quotaUsedPoints: quotaChange(before, after),
    taskIds: Array.isArray(raw.taskIds) ? raw.taskIds.filter(isSafeTaskId).slice(0, 50) : [],
    models: Array.isArray(raw.models) ? raw.models.filter(v => typeof v === "string" && /^[a-z0-9._:-]{1,70}$/i.test(v)).slice(0,8) : [],
    blockedCount: object(raw.blocked) ? number(Object.values(raw.blocked).reduce((sum, v) => sum + (number(v) ?? 0), 0)) : null,
    tokens: {}, tokensPartial: false
  };
  for (const key of counts) result[key] = number(raw[key]);
  for (const field of ["input_tokens", "output_tokens", "cache_read_tokens"]) {
    const counter = raw.tokens?.[field];
    const samples = number(counter?.samples);
    result.tokens[field] = samples ? number(counter.sum) : null;
    if (samples && samples !== result.generations) result.tokensPartial = true;
  }
  return result;
}

// SDK conversationId selects exactly one hashed record. A panel opened globally
// (no ID) can show the latest local conversation, explicitly labelled as such.
export function createUsageReader(dataDir) {
  const dir = path.join(dataDir, "coordinator");
  let cached, latest;
  return async function readUsage(id) {
    const scope = id ? "conversation" : "latest";
    const empty = reason => ({ scope, requests: [], reason });
    try {
      if (id != null && !validConversation(id)) return empty("invalid_identity");
      const info = await fs.lstat(dir);
      if (!info.isDirectory()) return empty("unavailable");
      let file;
      if (id) file = path.join(dir, `${digest(id)}.json`);
      else {
        // updateSession publishes files with atomic rename, changing directory mtime.
        const version = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
        if (latest?.version !== version) {
          let newest = null;
          for (const name of await fs.readdir(dir)) {
            if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
            const entry = path.join(dir, name);
            const meta = await statMeta(entry);
            if (meta && (!newest || meta.mtimeMs > newest.at)) newest = { at: meta.mtimeMs, file: entry };
          }
          latest = { version, file: newest?.file };
        }
        file = latest.file;
      }
      if (!file) return empty("empty");
      const meta = await statMeta(file);
      if (!meta) return empty("empty");
      if (!cached || cached.file !== file || !sameMeta(cached.meta, meta)) {
        const res = await readJsonFileSafe(file);
        if (!res.ok || !object(res.value)) return empty("unavailable");
        const history = Array.isArray(res.value.history) ? res.value.history.slice(-24) : [];
        const requests = [res.value.current, ...history.reverse()].map(publicRequest).filter(Boolean);
        cached = { file, meta: res.meta, requests };
      }
      return { scope, requests: cached.requests };
    } catch (err) { return empty(err.code === "ENOENT" ? "empty" : "unavailable"); }
  };
}
