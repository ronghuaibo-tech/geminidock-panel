/**
 * Settings store for geminidock-panel (design v0.3 §3.3).
 *
 * Schema (unknown keys are rejected, unknown schemaVersion is never migrated):
 *   { schemaVersion: 1, autoDelegateHint: false, requestedModel: "Neon",
 *     riskAcknowledgementVersion: 2, riskAcknowledgedAt: null }
 *
 * `autoDelegateHint` controls SessionStart/PreInvocation hints and their
 * account-sync/background-prepare checks. Direct MCP calls remain available.
 * Enabling it requires an explicit, current risk acknowledgement.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { nonEmptyString, readJsonFileSafe } from "./paths.mjs";

export const SETTINGS_MAX_BYTES = 64 * 1024;

export const SETTINGS_SCHEMA_VERSION = 1;
// Bump whenever RISK_NOTICE_TEXT gains a new effect. Version 2 covers the tool
// gate, the separate Gemini review, local metering and unlimited waiting.
export const CURRENT_RISK_ACK_VERSION = 2;
export const REQUESTED_MODELS = Object.freeze(["Neon", "Helium"]);
export const SETTINGS_FILE_NAME = "settings.json";

export const RISK_NOTICE_TEXT = Object.freeze(
  [
    "启用后 App 主会话只统筹与最终验收。工具门禁限制文件写入、任意命令、其他 MCP、原生子代理和定时唤醒；需要本地实作请先关闭。宿主插件故障时并非安全沙箱。",
    "Gemini 执行、测试和返工，另派 Gemini 复核；需要独立审查时会新建客户端会话，可能唤起窗口。PASS 仅作验收依据。",
    "按用户请求去重；长任务由本地等待器等待完成、失败或人工确认。后台消息投递由宿主负责。",
    "本地按请求保存调用计数、模型、任务编号和额度观测；仅在请求开始及结束调用官方 agy usage 查询账户额度，不外传对话。关闭后停止记录。",
    "提示启用时，Hook 还会检测账号与工作区槽位，写入账号和冷却状态；换号时会备份并清理旧账号空闲槽位，缺槽时可后台启动 prepare-pool。",
    "GeminiDock 通过辅助功能控制 Gemini.app，建槽和诊断可能唤起窗口、影响显示器状态或触发 helper 编译。",
    "任务状态文件包含 prompt、项目目录与会话信息；本面板只读取白名单字段，不显示这些内容。",
    "派发和任务等待均无期限；面板不提供取消/重试按钮，也不会自动重派。"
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
  const ackVersion = value.riskAcknowledgementVersion;
  if (!Number.isInteger(ackVersion) || ackVersion < 1 || ackVersion > CURRENT_RISK_ACK_VERSION) {
    return { ok: false, reason: "invalid" };
  }
  if (value.riskAcknowledgedAt !== null && !isValidRiskTimestamp(value.riskAcknowledgedAt)) {
    return { ok: false, reason: "invalid" };
  }
  // Consent to an older notice does not cover the current one, but it must not
  // switch delegation off either: that lifts the tool gate and lets the main
  // session do the work itself. Keep what is stored. isRiskAcknowledged() rejects
  // the old version and the hooks hold the session read-only until it is renewed.
  const outdated = ackVersion < CURRENT_RISK_ACK_VERSION;
  return {
    ok: true,
    riskAckOutdated: outdated && value.riskAcknowledgedAt !== null,
    settings: {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      autoDelegateHint: value.autoDelegateHint,
      requestedModel: value.requestedModel,
      riskAcknowledgementVersion: ackVersion,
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
  const loaded = await readJsonFileSafe(filePath, { maxBytes: SETTINGS_MAX_BYTES });
  if (!loaded.ok) {
    if (loaded.reason === "ENOENT") return { ok: true, settings: defaultSettings(), source: "default", filePath };
    if (loaded.reason === "invalid_json") return { ok: false, reason: "corrupt", filePath };
    return { ok: false, reason: loaded.reason === "EACCES" ? "EACCES" : "EIO", filePath };
  }
  const result = validateSettings(loaded.value);
  if (!result.ok) return { ok: false, reason: result.reason, filePath };
  return { ok: true, settings: result.settings, riskAckOutdated: result.riskAckOutdated, source: "file", filePath };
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
  // Only turning it on needs current consent. A switch left on from before an
  // update stays on (and gated), so the model can still be changed meanwhile.
  if (patch.autoDelegateHint === true && !isRiskAcknowledged(next)) {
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
    const { riskAckOutdated } = validateSettings(applied.settings);
    return { ok: true, settings: applied.settings, riskAckOutdated, source: "file" };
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
    riskAcknowledged: isRiskAcknowledged(loadResult.settings),
    riskAckOutdated: Boolean(loadResult.riskAckOutdated)
  };
}

export { nonEmptyString };
