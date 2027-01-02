/**
 * Host / session classification for SessionStart payloads.
 *
 * The hook must only inject into sessions whose host surface and session kind
 * have been *verified* in M0-5. Anything we cannot classify is "unknown" and is
 * never injected. Nothing here logs payload *values*; only key names and
 * booleans are recorded (see `describePayloadShape` / `describeEnvFlags`).
 */
import { nonEmptyString } from "./paths.mjs";

export const HOST_SURFACES = Object.freeze(["app", "ide", "cli", "unknown"]);
export const SESSION_KINDS = Object.freeze(["new", "resume", "unknown"]);

export function parseHookPayload(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return Array.isArray(raw) ? null : raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pickString(...values) {
  for (const v of values) {
    const s = nonEmptyString(v);
    if (s) return s;
  }
  return "";
}

/**
 * Detect which Antigravity surface is running the hook. Explicit fields win;
 * otherwise we infer from the transcript / artifact directory layout:
 *   ~/.gemini/antigravity-ide/  → ide
 *   ~/.gemini/antigravity-cli/  → cli
 *   ~/.gemini/antigravity/      → app
 */
export function detectHostSurface(payload, env = process.env) {
  const p = payload && typeof payload === "object" ? payload : {};
  const explicit = pickString(
    p.host_surface,
    p.hostSurface,
    p.surface,
    p.metadata?.host_surface,
    p.metadata?.hostSurface,
    p.metadata?.surface
  ).toLowerCase();
  if (HOST_SURFACES.includes(explicit) && explicit !== "unknown") return explicit;

  const candidates = [p.transcript_path, p.transcriptPath, p.artifact_directory_path, p.artifactDirectoryPath];
  for (const raw of candidates) {
    const s = nonEmptyString(raw);
    if (!s) continue;
    const norm = s.replace(/\\/g, "/").toLowerCase();
    if (/\/\.gemini\/antigravity-ide(?:\/|$)/.test(norm)) return "ide";
    if (/\/\.gemini\/antigravity-cli(?:\/|$)/.test(norm)) return "cli";
    if (/\/\.gemini\/antigravity(?:\/|$)/.test(norm)) return "app";
  }

  const envSurface = nonEmptyString(env?.ANTIGRAVITY_HOST_SURFACE).toLowerCase();
  if (HOST_SURFACES.includes(envSurface) && envSurface !== "unknown") return envSurface;
  return "unknown";
}

export function conversationId(p, env = process.env) {
  return pickString(p?.conversationId, p?.conversation_id, p?.metadata?.conversationId,
    p?.metadata?.conversation_id, env?.ANTIGRAVITY_CONVERSATION_ID);
}

/** Subagent / swarm-worker contexts never receive the delegation hint. */
export function isSubagentContext(payload, env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  if (nonEmptyString(e.ANTIGRAVITY_PARENT_CONVERSATION_ID)) return true;
  const flag = nonEmptyString(e.ANTIGRAVITY_SUBAGENT).toLowerCase();
  if (flag === "1" || flag === "true") return true;
  const swarm = nonEmptyString(e.ANTIGRAVITY_SWARM_WORKER).toLowerCase();
  if (swarm === "1" || swarm === "true") return true;

  const p = payload && typeof payload === "object" ? payload : {};
  const current = conversationId(p, e);
  const root = pickString(p.rootConversationId, p.root_conversation_id, p.metadata?.rootConversationId,
    p.metadata?.root_conversation_id, e.ANTIGRAVITY_ROOT_CONVERSATION_ID);
  if (current && root && current !== root) return true;
  if (Number(p.nestingDepth ?? p.nesting_depth ?? p.metadata?.nestingDepth) > 0) return true;
  const truthy = [
    p.subagent,
    p.is_subagent,
    p.isSubagent,
    p.swarm_worker,
    p.swarmWorker,
    p.metadata?.subagent,
    p.metadata?.is_subagent,
    p.metadata?.isSubagent
  ];
  if (truthy.some((v) => v === true)) return true;
  const ids = [
    p.subagent_id,
    p.subagentId,
    p.parent_conversation_id,
    p.parentConversationId,
    p.parent_session_id,
    p.parentSessionId,
    p.metadata?.subagent_id,
    p.metadata?.parent_conversation_id
  ];
  return ids.some((v) => Boolean(nonEmptyString(v)));
}

/**
 * New vs. resumed conversation. Antigravity's documented SessionStart fires
 * "when a new conversation is initialized"; whether resumed sessions trigger it
 * is exactly what M0-5 measures, so unknown stays unknown.
 */
export function detectSessionKind(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const raw = pickString(
    p.source,
    p.session_start_source,
    p.sessionStartSource,
    p.startup,
    p.trigger,
    p.metadata?.source,
    p.metadata?.session_start_source
  ).toLowerCase();
  if (!raw) return "unknown";
  if (raw === "resume" || raw === "resumed" || raw === "restart") return "resume";
  if (raw === "startup" || raw === "new" || raw === "clear" || raw === "compact" || raw === "fork") return "new";
  return "unknown";
}

/** Sanitised description of a payload: key names only, never values. */
export function describePayloadShape(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const safeKey = (k) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k);
  const keys = Object.keys(p)
    .filter(safeKey)
    .sort();
  const nested = {};
  for (const container of ["metadata", "capabilities"]) {
    if (p[container] && typeof p[container] === "object" && !Array.isArray(p[container])) {
      nested[container] = Object.keys(p[container])
        .filter(safeKey)
        .sort();
    }
  }
  return { keys, nested };
}

/** Which host-injected variables are present (booleans only). */
export function describeEnvFlags(env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  const has = (k) => Boolean(nonEmptyString(e[k]));
  return {
    hasPluginRoot: has("PLUGIN_ROOT"),
    hasPluginData: has("PLUGIN_DATA"),
    hasConversationId: has("ANTIGRAVITY_CONVERSATION_ID"),
    hasParentConversationId: has("ANTIGRAVITY_PARENT_CONVERSATION_ID"),
    hasSubagentFlag: has("ANTIGRAVITY_SUBAGENT"),
    hasLsAddress: has("ANTIGRAVITY_LS_ADDRESS"),
    hasCsrfToken: has("ANTIGRAVITY_CSRF_TOKEN"),
    hasUiToken: has("ANTIGRAVITY_SIDECAR_UI_TOKEN")
  };
}

export { nonEmptyString };
