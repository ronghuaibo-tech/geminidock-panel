#!/usr/bin/env node
/**
 * geminidock-panel sidecar (design v0.3 §3, §6).
 *
 * Startup gate: the official SDK needs ANTIGRAVITY_LS_ADDRESS / CSRF_TOKEN /
 * SIDECAR_WEB_PORT; we additionally require ANTIGRAVITY_SIDECAR_UI_TOKEN and
 * refuse to start without it (the SDK would otherwise accept every request).
 *
 * Data API is POST-only (the SDK only token-checks non-GET requests). Static
 * HTML/JS/CSS contain no data and carry a strict CSP. The SDK's default
 * agentapi routes are overridden with 403: this plugin never creates agents.
 *
 * Polling reads state without spawning GeminiDock. Manual diagnostics, slot
 * preparation and account rebuilds may launch CLI/AX operations.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareWorkspaceSlotSync, readAccountState, syncAccount } from "../../lib/account.mjs";
import { readActiveAccountAlias } from "../../lib/account-config.mjs";
import { preparePoolSlot, runDiagnostics, mcpConfigPath } from "../../lib/diagnostics.mjs";
import { describeHookScope, readObservations, HOOK_SCOPE } from "../../lib/hook-scope.mjs";
import { nonEmptyString, readJsonFileSafe, resolveGeminiDockStateDir, resolvePluginDataDir, sameMeta, statMeta } from "../../lib/paths.mjs";
import {
  CURRENT_RISK_ACK_VERSION,
  RISK_NOTICE_TEXT,
  isRiskAcknowledged,
  loadSettings,
  saveSettingsPatch,
  summarizeSettings
} from "../../lib/settings.mjs";
import { RESULT_MAX_BYTES, RESULT_MAX_LINES, createSnapshotReader } from "../../lib/state-reader.mjs";
import { normalizeWorkspacePaths } from "../../lib/workspaces.mjs";
import { withProcessLock } from "../../lib/process-lock.mjs";
import { createUsageReader, publicBalance, validConversation } from "../../lib/panel-usage.mjs";
import { readQuota } from "../../lib/task-usage.mjs";
import { ENABLE_COMMAND, readPluginEnabled, setPluginEnabled } from "../../lib/plugin-switch.mjs";

// plugin.json is the single source for the version shown in the panel and the API.
export const PLUGIN_VERSION = JSON.parse(fs.readFileSync(new URL("../../plugin.json", import.meta.url), "utf8")).version;
export const WAIT_POLICY = Object.freeze({
  taskTimeoutSeconds: 0,
  longOperationTimeoutSeconds: 0,
  completion: "terminal-state",
  pollIntervalMs: 1500
});
export const MAX_BODY_BYTES = 64 * 1024;
export const RECENT_TASK_LIMIT = 10;
export const REQUIRED_ENV = Object.freeze([
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_SIDECAR_WEB_PORT",
  "ANTIGRAVITY_SIDECAR_UI_TOKEN"
]);
export const SDK_AGENT_ROUTES = Object.freeze([
  "/_sidecar/send-message",
  "/_sidecar/new-conversation",
  "/_sidecar/get-conversation-metadata"
]);

/**
 * The host embeds the panel in a cross-origin iframe and may serve it through
 * its own scheme/gateway, so `frame-ancestors` must NOT be set (it would blank
 * the panel) and loopback sources are allowed alongside 'self'. Data still
 * only ever flows through token-authenticated POSTs to this sidecar.
 */
const LOOPBACK_SOURCES = "http://127.0.0.1:* http://localhost:*";
const CSP_TEMPLATE = (nonce) => [
  `default-src 'self' ${LOOPBACK_SOURCES}`,
  `script-src 'self' 'nonce-${nonce}' ${LOOPBACK_SOURCES}`,
  `style-src 'self' 'unsafe-inline' ${LOOPBACK_SOURCES}`,
  `connect-src 'self' ${LOOPBACK_SOURCES}`,
  "img-src 'self' data:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'"
].join("; ");

/**
 * Render the self-contained panel page (same pattern as the working local
 * UI sidecars): the SDK preload is included explicitly, CSS and JS are
 * inlined, and the inline script is authorised through a per-response nonce.
 */
export function renderPanelHtml({ template, css, js, nonce, version = PLUGIN_VERSION }) {
  const safeNonce = /^[A-Za-z0-9+/=_-]{16,64}$/.test(nonce) ? nonce : null;
  if (!safeNonce) throw new Error("invalid_nonce");
  if (js.includes("</script")) throw new Error("unsafe_inline_script");
  if (css.includes("</style")) throw new Error("unsafe_inline_style");
  return template
    .replace("<!--APP_VERSION-->", version)
    .replace("<!--PRELOAD-->", '<script src="/preload.js"></script>')
    .replace("<!--APP_STYLE-->", `<style>${css}</style>`)
    .replace("<!--APP_SCRIPT-->", `<script nonce="${safeNonce}">${js}</script>`);
}

export const NO_STORE_HEADERS = Object.freeze({
  "Cache-Control": "no-store, max-age=0",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
});

/* ------------------------------------------------------------------ */
/* Startup helpers                                                     */
/* ------------------------------------------------------------------ */

export function checkStartupEnv(env = process.env) {
  const missing = REQUIRED_ENV.filter((k) => !nonEmptyString(env[k]));
  return { ok: missing.length === 0, missing };
}

/**
 * The host launches sidecars with `--import …/register_loader.js`, which makes
 * the bare `sidecar_sdk` specifier resolvable. The file-path candidates keep
 * standalone tests (and unusual installs) working.
 */
export async function loadSidecarSdk({ home = os.homedir() } = {}) {
  try {
    const mod = await import("sidecar_sdk");
    if (mod.SidecarApp) return { SidecarApp: mod.SidecarApp, Response: mod.Response || null, source: "loader" };
  } catch {
    /* fall through to explicit paths */
  }
  const candidates = [
    path.join(home, ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "index.mjs"),
    path.join(home, ".gemini", "config", "node_modules", "sidecar_sdk", "index.mjs")
  ];
  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(candidate).href);
      if (mod.SidecarApp) return { SidecarApp: mod.SidecarApp, Response: mod.Response || null, source: "file" };
    } catch {
      /* try next */
    }
  }
  throw new Error("sidecar_sdk_not_found");
}

/* ------------------------------------------------------------------ */
/* HTTP plumbing                                                       */
/* ------------------------------------------------------------------ */

function json(Response, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    contentType: "application/json; charset=utf-8",
    headers: { ...NO_STORE_HEADERS }
  });
}

/** Uniform handler wrapper: size check, error sanitisation, JSON envelope. */
function wrap(Response, fn) {
  return async (data) => {
    try {
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return json(Response, 400, { error: "invalid_request" });
      }
      if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_BODY_BYTES) {
        return json(Response, 413, { error: "payload_too_large" });
      }
      const result = await fn(data);
      return result;
    } catch {
      return json(Response, 500, { error: "internal_error" });
    }
  };
}

/**
 * Enforce a request-body cap in front of the SDK's own listener. Well-behaved
 * clients get a 413; a client that streams past the cap has its socket closed
 * so the SDK never sees an `end` event for a truncated body.
 */
export function installBodyLimit(server, maxBytes = MAX_BODY_BYTES) {
  const listeners = server.listeners("request");
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...NO_STORE_HEADERS });
      res.end(JSON.stringify({ error: "payload_too_large" }));
      req.resume();
      return;
    }
    let seen = 0;
    let aborted = false;
    let shapeChecked = !(req.method === "POST" && req.url?.startsWith("/api/"));
    const reject = (status, error) => {
      aborted = true;
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...NO_STORE_HEADERS });
        res.end(JSON.stringify({ error }));
      }
      // The SDK must never receive an end event for a rejected request.
      req.destroy();
    };
    // Decode across chunk boundaries before the SDK concatenates chunks.
    // Continue enforcing the cap in UTF-8 bytes, including multibyte text.
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (aborted) return;
      seen += Buffer.byteLength(chunk, "utf8");
      if (seen > maxBytes) return reject(413, "payload_too_large");
      if (!shapeChecked) {
        const first = chunk.trimStart().charAt(0);
        if (!first) return;
        shapeChecked = true;
        // The SDK copies JSON onto an empty object, losing the original
        // array/scalar shape. Every nonempty API body must start an object.
        if (first !== "{") reject(400, "invalid_request");
      }
    });
    for (const listener of listeners) listener(req, res);
  });
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

function statusForSettingsReason(reason) {
  if (reason === "EIO" || reason === "EACCES") return 500;
  return 400;
}

const API_FIELDS = Object.freeze({
  "/api/state": new Set(["workspaces", "conversationId"]),
  "/api/quota": new Set(),
  "/api/tasks/inspect": new Set(["taskId"]),
  "/api/settings": new Set(["autoDelegateHint", "requestedModel", "acknowledgeRisk", "revokeRiskAcknowledgement", "resetToDefaults"]),
  "/api/health-check": new Set(),
  "/api/prepare-pool": new Set(["dir", "confirm", "count"]),
  "/api/plugin/disable": new Set(["confirm"]),
  "/api/account/sync": new Set(["workspaces", "rebuild"])
});

function hasOnlyFields(data, allowed) {
  return Object.keys(data).every((key) => allowed.has(key));
}

function validWorkspaceInput(data) {
  if (!Object.hasOwn(data, "workspaces")) return true;
  return Array.isArray(data.workspaces) && data.workspaces.length <= 20 &&
    data.workspaces.every((workspace) => normalizeWorkspacePaths([workspace]).length === 1);
}

function mcpConfiguredReader({ home }) {
  let cache = { meta: null, value: null };
  return async () => {
    const file = mcpConfigPath(home);
    const meta = await statMeta(file);
    if (!meta) {
      if (cache.meta) {
        cache = { meta: null, value: { configured: null, note: "未找到 mcp_config.json；MCP 由 Antigravity 配置，本面板不会禁用它。" } };
        return cache.value;
      }
      return { configured: null, note: "未找到 mcp_config.json；MCP 由 Antigravity 配置，本面板不会禁用它。" };
    }
    if (cache.meta && sameMeta(cache.meta, meta)) return cache.value;
    const res = await readJsonFileSafe(file, { maxBytes: 256 * 1024 });
    let value = { configured: null, note: "mcp_config.json 无法解析；MCP 由 Antigravity 配置，本面板不会禁用它。" };
    if (res.ok) {
      const servers =
        res.value?.mcpServers && typeof res.value.mcpServers === "object" ? res.value.mcpServers : res.value;
      const configured = Boolean(servers && typeof servers === "object" && Object.hasOwn(servers, "gemini-app"));
      value = {
        configured,
        note: configured
          ? "检测到 gemini-app MCP 配置键；MCP 由 Antigravity 配置，未被本面板禁用。"
          : "未检测到 gemini-app 配置键；MCP 由 Antigravity 配置，本面板不会禁用它。"
      };
    }
    cache = { meta, value };
    return value;
  };
}

export function createHandlers({ Response, dataDir, stateDir, reader, runDiag, home, sampleQuota = readQuota, switchPlugin = setPluginEnabled }) {
  const readMcp = mcpConfiguredReader({ home });
  const readUsage = createUsageReader(dataDir);
  let quotaInFlight;
  const memory = { lastDiagnostic: null };

  const stripPreview = (task) => {
    if (!task) return task;
    const { resultPreview: _p, ...rest } = task;
    return { ...rest, resultPreview: null };
  };

  return {
    // Only an explicit button press may query the CLI. Never mix this reading into task deltas.
    "/api/quota": wrap(Response, async () => {
      quotaInFlight ??= Promise.resolve().then(sampleQuota).then(publicBalance).catch(() => null)
        .finally(() => { quotaInFlight = null; });
      const balance = await quotaInFlight;
      return { balance, available: Boolean(balance) };
    }),
    "/api/state": wrap(Response, async (data) => {
      if (!validWorkspaceInput(data)) return json(Response, 400, { error: "invalid_workspaces" });
      if (Object.hasOwn(data, "conversationId") && !validConversation(data.conversationId)) return json(Response, 400, { error: "invalid_conversation" });
      const workspaces = normalizeWorkspacePaths(data.workspaces);
      const [settingsRes, tasksRes, pool, observations, mcp, accountAlias, accountState, usage, pluginEnabled] = await Promise.all([
        loadSettings(dataDir),
        reader.readRecentTasks({ limit: RECENT_TASK_LIMIT, withPreview: true, workspaces }),
        reader.readPool(),
        readObservations(dataDir, { limit: Infinity }), // the log itself is capped at 64 KB
        readMcp(),
        readActiveAccountAlias({ home, env: process.env }),
        readAccountState(dataDir),
        readUsage(data.conversationId),
        readPluginEnabled({ home })
      ]);
      const [current, ...rest] = tasksRes.tasks;
      const latestInjection = observations.find((observation) => observation?.decided === "inject") ?? null;
      return {
        schemaVersion: 1,
        observedAt: new Date().toISOString(),
        connection: "ok",
        plugin: { name: "geminidock-panel", version: PLUGIN_VERSION, enabled: pluginEnabled },
        settings: summarizeSettings(settingsRes),
        waitPolicy: WAIT_POLICY,
        usage,
        delegation: {
          enabled: Boolean(settingsRes.ok && settingsRes.settings.autoDelegateHint),
          requestedModel: settingsRes.ok ? settingsRes.settings.requestedModel : null,
          execution: "agent-dispatch",
          lastInjectionAt: latestInjection?.at ?? null,
          confirmationRequired: Boolean(settingsRes.ok && settingsRes.settings.autoDelegateHint && !isRiskAcknowledged(settingsRes.settings))
        },
        riskNotice: { version: CURRENT_RISK_ACK_VERSION, text: RISK_NOTICE_TEXT },
        hookScope: describeHookScope(HOOK_SCOPE),
        hook: {
          lastObservation: observations[0] ?? null,
          recentObservations: observations.length,
          note: "Hook 注入：在已验证范围的 SessionStart 和每轮 PreInvocation 回调生效，不追溯此前消息。"
        },
        stateFreshness: tasksRes.freshness,
        workspaceScoped: Boolean(tasksRes.workspaceScoped),
        scanLimited: Boolean(tasksRes.scanLimited),
        currentTask: current ?? null,
        recentTasks: rest.map(stripPreview),
        pool,
        account: {
          alias: accountAlias,
          previousAlias: nonEmptyString(accountState.alias) || null,
          changed: Boolean(accountAlias && nonEmptyString(accountState.alias) && accountAlias !== nonEmptyString(accountState.alias))
        },
        geminiDockMcp: mcp,
        lastDiagnostic: memory.lastDiagnostic,
        limits: { resultPreviewMaxBytes: RESULT_MAX_BYTES, resultPreviewMaxLines: RESULT_MAX_LINES }
      };
    }),

    "/api/tasks/inspect": wrap(Response, async (data) => {
      const taskId = data.taskId;
      if (typeof taskId !== "string" || !/^\d{8}-\d{6}$/.test(taskId)) {
        return json(Response, 400, { error: "invalid_task_id" });
      }
      const res = await reader.inspectTask(taskId);
      if (!res.found) {
        return json(Response, res.reason === "task_not_found" ? 404 : 400, { error: res.reason });
      }
      return { schemaVersion: 1, observedAt: new Date().toISOString(), task: res.task };
    }),

    "/api/settings": wrap(Response, async (data) => {
      const res = await saveSettingsPatch(dataDir, data);
      if (!res.ok) {
        return json(Response, statusForSettingsReason(res.reason), { error: res.reason });
      }
      return {
        schemaVersion: 1,
        observedAt: new Date().toISOString(),
        settings: summarizeSettings(res),
        hookScope: describeHookScope(HOOK_SCOPE)
      };
    }),

    "/api/health-check": wrap(Response, async () => {
      const result = await runDiag({ stateDir });
      memory.lastDiagnostic = result;
      return { schemaVersion: 1, ...result, note: "诊断由你手动触发；每项检查的副作用见 sideEffects。" };
    }),

    "/api/prepare-pool": wrap(Response, async (data) => {
      const dir = data.dir;
      if (typeof dir !== "string" || !dir.trim() || !path.isAbsolute(dir) || dir.includes("\0") || dir.length > 1024) {
        return json(Response, 400, { error: "invalid_dir" });
      }
      if (data.confirm !== true) {
        return json(Response, 400, { error: "confirm_required" });
      }
      if (Object.hasOwn(data, "count") && (!Number.isInteger(data.count) || data.count < 1 || data.count > 3)) {
        return json(Response, 400, { error: "invalid_count" });
      }
      const count = data.count ?? 1;
      const locked = await withProcessLock(dataDir, "account-sync", () => preparePoolSlot({ dir: dir.trim(), count, home }));
      const res = locked.acquired ? locked.value : { ok: false, error: "sync_busy", retry: true };
      return {
        schemaVersion: 1,
        observedAt: new Date().toISOString(),
        ...res,
        sideEffects: [
          "调用 gemini-app-run prepare-pool：通过辅助功能操作 Gemini.app 并预建一个空闲会话槽位（可能短暂唤起/切换 Gemini.app 窗口）。"
        ]
      };
    }),

    // Disable only: once the host unloads the plugin, no sidecar is left to serve an enable call.
    "/api/plugin/disable": wrap(Response, async (data) => {
      if (data.confirm !== true) return json(Response, 400, { error: "confirm_required" });
      const res = await switchPlugin(false, { home });
      return { schemaVersion: 1, observedAt: new Date().toISOString(), ...res, enableCommand: ENABLE_COMMAND };
    }),

    "/api/account/sync": wrap(Response, async (data) => {
      if (!validWorkspaceInput(data)) return json(Response, 400, { error: "invalid_workspaces" });
      if (Object.hasOwn(data, "rebuild") && typeof data.rebuild !== "boolean") {
        return json(Response, 400, { error: "invalid_rebuild" });
      }
      const workspaces = normalizeWorkspacePaths(data.workspaces);
      if (data.rebuild === true && workspaces.length === 0) {
        return json(Response, 400, { error: "workspace_required" });
      }
      const rebuild = data.rebuild === true;
      const res = await syncAccount({
        dataDir,
        stateDir,
        workspaces,
        home,
        env: process.env,
        forceReset: rebuild,
        onlyWorkspaces: workspaces,
        prepare: prepareWorkspaceSlotSync,
        now: () => Date.now()
      });
      return {
        schemaVersion: 1,
        observedAt: new Date().toISOString(),
        ...res,
        sideEffects: [
          "检测 Gemini.app 当前账号；发现切换或手动重建时，先备份并清理旧账号的空闲会话槽位，再调用 gemini-app-run prepare-pool 重建（可能短暂唤起/操作 Gemini.app）。"
        ]
      };
    })
  };
}

/* ------------------------------------------------------------------ */
/* Server assembly                                                     */
/* ------------------------------------------------------------------ */

export async function startServer({
  SidecarApp,
  Response,
  pluginRoot,
  dataDir,
  stateDir,
  reader,
  runDiag = (opts) => runDiagnostics(opts),
  home = os.homedir()
}) {
  const app = new SidecarApp();
  const panelDir = path.join(pluginRoot, "sidecars", "panel");
  const template = fs.readFileSync(path.join(panelDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(panelDir, "style.css"), "utf8");
  const js = fs.readFileSync(path.join(panelDir, "app.js"), "utf8");
  app.page("/", () => {
    const nonce = randomBytes(16).toString("base64");
    const html = renderPanelHtml({ template, css, js, nonce });
    return new Response(html, {
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { "Content-Security-Policy": CSP_TEMPLATE(nonce), ...NO_STORE_HEADERS }
    });
  });
  // Static sources kept reachable for debugging in a plain browser; the panel
  // itself does not reference them.
  app.page(
    "/app.js",
    () => new Response(js, { status: 200, contentType: "application/javascript; charset=utf-8", headers: { ...NO_STORE_HEADERS } })
  );
  app.page(
    "/style.css",
    () => new Response(css, { status: 200, contentType: "text/css; charset=utf-8", headers: { ...NO_STORE_HEADERS } })
  );

  const handlers = createHandlers({ Response, dataDir, stateDir, reader, runDiag, home });
  for (const [route, handler] of Object.entries(handlers)) {
    const allowed = API_FIELDS[route];
    app.api(route, async (data) => {
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.getPrototypeOf(data) !== Object.prototype) {
        return json(Response, 400, { error: "invalid_request" });
      }
      if (!hasOnlyFields(data, allowed)) return json(Response, 400, { error: "unknown_field" });
      return handler(data);
    }, "POST");
  }

  // run() registers the SDK's default agentapi routes synchronously before
  // listening; override them right after so nothing but 403 is reachable.
  const runPromise = app.run();
  for (const route of SDK_AGENT_ROUTES) {
    app.api(route, () => json(Response, 403, { error: "disabled_by_plugin" }), "POST");
  }
  const server = await runPromise;
  installBodyLimit(server, MAX_BODY_BYTES);
  return { app, server, close: () => app.close() };
}

/* ------------------------------------------------------------------ */
/* Entry                                                               */
/* ------------------------------------------------------------------ */

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const norm = (p) => {
    const r = path.resolve(p);
    try {
      return fs.realpathSync(r);
    } catch {
      return r;
    }
  };
  return norm(entry) === norm(fileURLToPath(import.meta.url));
}

export async function main(env = process.env) {
  const gate = checkStartupEnv(env);
  if (!gate.ok) {
    console.error(`[geminidock-panel] missing required environment (${gate.missing.join(", ")}); data API not started.`);
    return 1;
  }
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  let sdk;
  try {
    sdk = await loadSidecarSdk();
  } catch {
    console.error("[geminidock-panel] sidecar_sdk not found; data API not started.");
    return 1;
  }
  const dataDir = resolvePluginDataDir(env);
  const stateDir = resolveGeminiDockStateDir(env);
  const reader = createSnapshotReader({ stateDir });
  const runtime = await startServer({ SidecarApp: sdk.SidecarApp, Response: sdk.Response, pluginRoot, dataDir, stateDir, reader });
  const shutdown = () => {
    // The SDK's close() waits for the server to drain; a webview holding an
    // idle keep-alive connection would keep us alive. Close idle connections
    // now and force the rest after a short grace period.
    const server = runtime.server;
    server.closeIdleConnections?.();
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 1500);
    forceTimer.unref?.();
    runtime.close().finally(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  console.log("[geminidock-panel] sidecar ready");
  return 0;
}

process.on("unhandledRejection", (err) => {
  console.error("[geminidock-panel] unhandled rejection:", err?.message || err);
});

if (isDirectRun()) {
  main(process.env).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (err) => {
      console.error("[geminidock-panel] fatal:", err?.message || err);
      process.exit(1);
    }
  );
}
