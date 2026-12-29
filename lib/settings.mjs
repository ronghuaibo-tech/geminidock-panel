/**
 * Settings store for geminidock-panel (design v0.3 §3.3).
 *
 * Schema (unknown keys are rejected, unknown schemaVersion is never migrated):
 *   { schemaVersion: 1, autoDelegateHint: false, requestedModel: "Neon",
 *     riskAcknowledgementVersion: 1, riskAcknowledgedAt: null }
 *
 * `autoDelegateHint` only controls whether the SessionStart hook injects a
 * delegation *hint*. It never blocks direct `gemini-app` MCP calls.
 * Enabling it requires an explicit, current risk acknowledgement.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { nonEmptyString } from "./paths.mjs";

export const SETTINGS_SCHEMA_VERSION = 1;
export const CURRENT_RISK_ACK_VERSION = 1;
export const REQUESTED_MODELS = Object.freeze(["Neon", "Helium"]);
export const SETTINGS_FILE_NAME = "settings.json";

export const RISK_NOTICE_TEXT = Object.freeze(
  [
    "开启后，插件会向「经 M0 验证会触发 SessionStart 的会话」注入一段委派建议，提示主 Agent 把适合的独立任务通过 gemini-app MCP 派发给 Gemini 桌面版。",
    "这只是提示，不是硬开关：关闭后主 Agent 仍可能被你手动要求直接调用 gemini-app MCP。",
    "GeminiDock 通过辅助功能控制 Gemini.app，可能唤起窗口、影响显示器状态或触发 helper 编译。",
    "任务状态文件包含 prompt、项目目录与会话信息；本面板只读取白名单字段，不显示这些内容。",
    "等待超时不等于任务取消；面板不提供取消/重试按钮，也不会自动重派。"
  ].join("\n")
);

const SETTABLE_FIELDS = Object.freeze([
  "autoDelegateHint",
  "requestedModel",
  "acknowledgeRisk",
  "revokeRiskAcknowledgement",
  "resetToDefaults"
]);

export function defaultSettings() {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    autoDelegateHint: false,
    requestedModel: "Neon",
    riskAcknowledgementVersion: CURRENT_RISK_ACK_VERSION,
    riskAcknowledgedAt: null
  };
}

export function isValidRiskTimestamp(value) {
  return typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

export function isRiskAcknowledged(settings) {
  return (
    Boolean(settings) &&
    settings.riskAcknowledgementVersion === CURRENT_RISK_ACK_VERSION &&
    isValidRiskTimestamp(settings.riskAcknowledgedAt)
  );
}

/** Structural validation. Returns `{ ok: true, settings }` or `{ ok: false, reason }`. */
export function validateSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "invalid" };
  }
  const allowed = new Set(Object.keys(defaultSettings()));
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return { ok: false, reason: "unknown_field" };
  }
  if (value.schemaVersion !== SETTINGS_SCHEMA_VERSION) {
    return { ok: false, reason: "incompatible_schema" };
  }
  if (typeof value.autoDelegateHint !== "boolean") return { ok: false, reason: "invalid" };
  if (!REQUESTED_MODELS.includes(value.requestedModel)) return { ok: false, reason: "invalid" };
  if (value.riskAcknowledgementVersion !== CURRENT_RISK_ACK_VERSION) return { ok: false, reason: "invalid" };
  if (value.riskAcknowledgedAt !== null && !isValidRiskTimestamp(value.riskAcknowledgedAt)) {
    return { ok: false, reason: "invalid" };
  }
  return {
    ok: true,
    settings: {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      autoDelegateHint: value.autoDelegateHint,
      requestedModel: value.requestedModel,
      riskAcknowledgementVersion: value.riskAcknowledgementVersion,
      riskAcknowledgedAt: value.riskAcknowledgedAt
    }
  };
}

export function settingsFilePath(dataDir) {
  return path.join(dataDir, SETTINGS_FILE_NAME);
}

/**
 * Load settings from disk. A missing file yields defaults (hint disabled).
 * Corrupt / incompatible files yield `ok: false` with a reason; the hook then
 * does not inject and the panel shows "设置未读取".
 */
export async function loadSettings(dataDir) {
  const filePath = settingsFilePath(dataDir);
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: true, settings: defaultSettings(), source: "default", filePath };
    }
    return { ok: false, reason: err && (err.code === "EACCES" || err.code === "EPERM") ? "EACCES" : "EIO", filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, reason: "corrupt", filePath };
  }
  const result = validateSettings(parsed);
  if (!result.ok) return { ok: false, reason: result.reason, filePath };
  return { ok: true, settings: result.settings, source: "file", filePath };
}

/**
 * Apply a patch from the panel. Only known fields are accepted; invalid values
 * and unknown keys are rejected with a stable reason code (never a stack trace).
 */
export function applySettingsPatch(current, patch, { nowIso = () => new Date().toISOString() } = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, reason: "invalid_request" };
  }
  for (const key of Object.keys(patch)) {
    if (!SETTABLE_FIELDS.includes(key)) return { ok: false, reason: "unknown_field" };
  }
  const base = validateSettings(current);
  if (!base.ok) return { ok: false, reason: "current_settings_invalid" };
  const next = { ...base.settings };

  if (Object.hasOwn(patch, "resetToDefaults")) {
    if (patch.resetToDefaults !== true || Object.keys(patch).length !== 1) {
      return { ok: false, reason: "invalid_request" };
    }
    return { ok: true, settings: defaultSettings() };
  }

  if (Object.hasOwn(patch, "requestedModel")) {
    if (!REQUESTED_MODELS.includes(patch.requestedModel)) return { ok: false, reason: "invalid_model" };
    next.requestedModel = patch.requestedModel;
  }
  if (Object.hasOwn(patch, "acknowledgeRisk")) {
    if (patch.acknowledgeRisk !== true) return { ok: false, reason: "invalid_request" };
    if (Object.hasOwn(patch, "revokeRiskAcknowledgement")) return { ok: false, reason: "invalid_request" };
    next.riskAcknowledgementVersion = CURRENT_RISK_ACK_VERSION;
    next.riskAcknowledgedAt = nowIso();
  }
  if (Object.hasOwn(patch, "revokeRiskAcknowledgement")) {
    if (patch.revokeRiskAcknowledgement !== true) return { ok: false, reason: "invalid_request" };
    next.riskAcknowledgedAt = null;
    // The acknowledgement is a precondition for the hint; revoking turns it off.
    next.autoDelegateHint = false;
  }
  if (Object.hasOwn(patch, "autoDelegateHint")) {
    if (typeof patch.autoDelegateHint !== "boolean") return { ok: false, reason: "invalid_request" };
    next.autoDelegateHint = patch.autoDelegateHint;
  }
  if (next.autoDelegateHint && !isRiskAcknowledged(next)) {
    return { ok: false, reason: "risk_ack_required" };
  }
  const validated = validateSettings(next);
  if (!validated.ok) return { ok: false, reason: "invalid" };
  return { ok: true, settings: validated.settings };
}

// Simple in-process write queue: serialises read-modify-write cycles so two
// quick clicks cannot interleave and lose an update (M0-7).
let writeQueue = Promise.resolve();

export async function ensureDataDir(dataDir) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
}

/** Atomic write: temp file (0600) + rename. Readers see old or new, never partial. */
async function writeFileAtomic(filePath, serialized) {
  await ensureDataDir(path.dirname(filePath));
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  );
  try {
    await fs.writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Persist a patch. `resetToDefaults` may recover from an unreadable file; any
 * other write against a corrupt file is refused so we never silently overwrite
 * something we could not understand.
 */
export function saveSettingsPatch(dataDir, patch, options = {}) {
  const run = async () => {
    const loaded = await loadSettings(dataDir);
    if (!loaded.ok && !(patch && patch.resetToDefaults === true)) {
      return { ok: false, reason: loaded.reason === "corrupt" ? "corrupt" : loaded.reason };
    }
    const current = loaded.ok ? loaded.settings : defaultSettings();
    const applied = applySettingsPatch(current, patch, options);
    if (!applied.ok) return applied;
    await writeFileAtomic(settingsFilePath(dataDir), JSON.stringify(applied.settings, null, 2) + "\n");
    return { ok: true, settings: applied.settings, source: "file" };
  };
  const result = writeQueue.then(run, run);
  writeQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/** Public settings summary safe to hand to the UI (no paths). */
export function summarizeSettings(loadResult) {
  if (!loadResult || !loadResult.ok) {
    return {
      readable: false,
      reason: loadResult ? loadResult.reason : "unknown",
      settings: null,
      riskAcknowledged: false
    };
  }
  return {
    readable: true,
    reason: null,
    source: loadResult.source,
    settings: loadResult.settings,
    riskAcknowledged: isRiskAcknowledged(loadResult.settings)
  };
}

export { nonEmptyString };
