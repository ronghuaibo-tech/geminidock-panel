/**
 * SessionStart injection scope + a bounded, sanitised observation log.
 *
 * Until M0-5 (hook trigger-range test) has produced evidence, `verified` is
 * empty and the hook injects into *nothing*. After M0-5, add the surfaces and
 * session kinds that were actually observed, e.g.
 *   { surface: "app", sessionKinds: ["new"] }
 *
 * Every invocation appends one sanitised record (key names + booleans only) so
 * `scripts/m0-report.mjs` can summarise which hosts actually fire the hook.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { nonEmptyString } from "./paths.mjs";

export const OBSERVATION_FILE_NAME = "hook-observations.jsonl";
export const OBSERVATION_MAX_ENTRIES = 100;
const OBSERVATION_MAX_BYTES = 64 * 1024;

/**
 * M0-5 result (2026-12-29, Antigravity App 2.43.1 / geminidock-panel 0.1.0):
 * SessionStart fired for fresh App conversations (observed at 19:10:37 and
 * 19:11:24 CST in hook-observations.jsonl, surface=app, subagent=false).
 * The payload carries no session-kind field (no `source`/`startup`), so
 * `detectSessionKind` yields "unknown"; the verified scope is therefore the
 * App surface as a whole, matching whatever SessionStart fires on. CLI / IDE /
 * subagent / resume have NOT been verified and are never injected.
 */
export const HOOK_SCOPE = Object.freeze({
  status: "verified",
  verified: Object.freeze([{ surface: "app", sessionKinds: ["*"] }]),
  note: "M0-5 实测（2026-12-29）：Antigravity App 新会话触发 SessionStart（payload 无会话类型字段，kind=unknown）。CLI / IDE / 子代理 / 恢复会话未验证，不注入。"
});

export function isHookScopeVerified(surface, kind, scope = HOOK_SCOPE) {
  if (!scope || scope.status !== "verified" || !Array.isArray(scope.verified)) return false;
  return scope.verified.some(
    (entry) =>
      entry &&
      entry.surface === surface &&
      Array.isArray(entry.sessionKinds) &&
      (entry.sessionKinds.includes(kind) || entry.sessionKinds.includes("*"))
  );
}

export function describeHookScope(scope = HOOK_SCOPE) {
  return {
    status: scope.status,
    verified: Array.isArray(scope.verified) ? scope.verified.map((e) => ({ ...e })) : [],
    note: scope.note
  };
}

function hostSurfaceOrUnknown(v) {
  return ["app", "ide", "cli"].includes(v) ? v : "unknown";
}

function sessionKindOrUnknown(v) {
  return ["new", "resume"].includes(v) ? v : "unknown";
}

/** Build the sanitised record. Anything that is not a boolean/enum/key-name is dropped. */
export function buildObservationRecord({ event, surface, kind, subagent, modelName, payloadShape, envFlags, decided, reason }) {
  const model = typeof modelName === "string" ? modelName.trim().slice(0, 60) : "";
  return {
    at: new Date().toISOString(),
    event: event === "PreInvocation" ? "PreInvocation" : "SessionStart",
    surface: hostSurfaceOrUnknown(surface),
    kind: sessionKindOrUnknown(kind),
    subagent: Boolean(subagent),
    modelName: /^[A-Za-z0-9._:-]{1,60}$/.test(model) ? model : null,
    payloadKeys: Array.isArray(payloadShape?.keys) ? payloadShape.keys.slice(0, 64) : [],
    nestedKeys: payloadShape?.nested && typeof payloadShape.nested === "object" ? payloadShape.nested : {},
    envFlags: envFlags && typeof envFlags === "object" ? envFlags : {},
    decided: decided === "inject" ? "inject" : "skip",
    reason: /^[a-z0-9_]{1,40}$/.test(String(reason)) ? String(reason) : "unspecified"
  };
}

export function observationFilePath(dataDir) {
  return path.join(dataDir, OBSERVATION_FILE_NAME);
}

export async function readObservations(dataDir, { limit = OBSERVATION_MAX_ENTRIES } = {}) {
  let raw;
  try {
    raw = await fs.readFile(observationFilePath(dataDir), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n").reverse()) {
    const s = line.trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === "object") out.push(obj);
    } catch {
      /* skip corrupt line */
    }
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Append one record; when the log grows past 64 KB it is compacted back to the
 * cap. Failures are swallowed: observation must never break the hook.
 */
export async function appendObservation(dataDir, record) {
  const filePath = observationFilePath(dataDir);
  const line = JSON.stringify(record) + "\n";
  try {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const st = await fs.stat(filePath).catch(() => null);
    if (st && st.size + Buffer.byteLength(line) > OBSERVATION_MAX_BYTES) {
      const all = await readObservations(dataDir, { limit: Infinity });
      // The panel reports the last delivered hint, so a long run of skips must not evict it.
      const lastInject = record?.decided === "inject" ? null : all.find((r) => r.decided === "inject");
      const pinned = lastInject ? JSON.stringify(lastInject) : null;
      const keptLines = all.slice(0, OBSERVATION_MAX_ENTRIES).reverse().map((r) => JSON.stringify(r));
      let totalBytes = Buffer.byteLength(line) + (pinned ? Buffer.byteLength(pinned) + 1 : 0);
      const kept = [];
      for (let i = keptLines.length - 1; i >= 0; i -= 1) {
        const bytes = Buffer.byteLength(keptLines[i]) + 1;
        if (totalBytes + bytes > OBSERVATION_MAX_BYTES) break;
        kept.unshift(keptLines[i]);
        totalBytes += bytes;
      }
      if (pinned && !kept.includes(pinned)) kept.unshift(pinned);
      await fs.writeFile(filePath, (kept.length ? kept.join("\n") + "\n" : "") + line, { encoding: "utf8", mode: 0o600 });
      return true;
    }
    await fs.appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export { nonEmptyString };
