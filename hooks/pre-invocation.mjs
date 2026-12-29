#!/usr/bin/env node
/**
 * PreInvocation hook — per-turn reinforcement of the delegation hint.
 *
 * SessionStart only runs once at conversation start; by the time the user
 * sends a task the model may have drifted back to doing everything locally.
 * PreInvocation fires before every user turn, so a short reminder keeps the
 * "default delegate" behaviour in front of the model without needing the user
 * to name gemini-app / dispatch in the prompt.
 *
 * Same gates as SessionStart: subagent → skip, unverified scope → skip,
 * settings unreadable / hint off / risk not acknowledged → skip. Any error
 * yields `{}` (never blocks the turn). Observations are recorded with
 * `event: "PreInvocation"` so M0-5 reporting can tell them apart.
 */
import { fileURLToPath } from "node:url";
import os from "node:os";
import { syncAccount } from "../lib/account.mjs";
import {
  detectHostSurface,
  detectSessionKind,
  describeEnvFlags,
  describePayloadShape,
  isSubagentContext,
  parseHookPayload
} from "../lib/host-surface.mjs";
import { HOOK_SCOPE, appendObservation, buildObservationRecord, isHookScopeVerified } from "../lib/hook-scope.mjs";
import { resolveGeminiDockStateDir, resolvePluginDataDir } from "../lib/paths.mjs";
import { isRiskAcknowledged, loadSettings } from "../lib/settings.mjs";
import { normalizeWorkspacePaths } from "../lib/workspaces.mjs";

export function buildPreInvocationReminder(requestedModel) {
  return [
    "[GeminiDock 委派提示]",
    `本轮请求若涉及读取/浏览/整理项目文件、编写或修改文件、调研或排查（含「看一下/列一下/找一下」这类请求），默认直接调用 gemini-app MCP 的 dispatch 交给 Gemini（model 参数传入「${requestedModel}」），你负责 brief、验收与整合；`,
    '必须实际调用工具 call_mcp_tool（ServerName="gemini-app"，ToolName="dispatch"），不要用 run_command/read_file 自己完成；MCP 不可用或调用失败时才本地完成并说明。',
    "纯闲聊、不涉及项目文件的简单问答、需要即时多轮交互或宿主机能力，或用户明确说「不要委派 / 本地直接做」时，本地完成。"
  ].join(" ");
}

export async function runPreInvocation(rawInput, env = process.env, deps = {}) {
  const payload = parseHookPayload(rawInput);
  const surface = detectHostSurface(payload, env);
  const kind = detectSessionKind(payload);
  const subagent = isSubagentContext(payload, env);
  const modelName = payload?.modelName ?? payload?.model_name ?? "";
  const payloadShape = describePayloadShape(payload);
  const envFlags = describeEnvFlags(env);
  const scope = deps.scope ?? HOOK_SCOPE;
  const dataDir = deps.dataDir ?? resolvePluginDataDir(env);
  const observe = deps.observe ?? appendObservation;
  const record = (decided, reason) =>
    buildObservationRecord({ event: "PreInvocation", surface, kind, subagent, modelName, payloadShape, envFlags, decided, reason });
  const skip = async (reason) => {
    await observe(dataDir, record("skip", reason));
    return {};
  };

  try {
    if (!payload) return await skip("no_payload");
    if (subagent) return await skip("subagent_context");
    if (scope.status !== "verified") return await skip("scope_pending_m0");
    if (!isHookScopeVerified(surface, kind, scope)) return await skip("scope_unverified");

    const settings = await loadSettings(dataDir);
    if (!settings.ok) {
      return await skip(settings.reason === "corrupt" || settings.reason === "invalid" ? "settings_corrupt" : "settings_unreadable");
    }
    if (!settings.settings.autoDelegateHint) return await skip("hint_disabled");
    if (!isRiskAcknowledged(settings.settings)) return await skip("risk_not_acknowledged");

    await observe(dataDir, record("inject", "ok"));
    try {
      const workspaces = normalizeWorkspacePaths(payload.workspacePaths ?? payload.workspace_paths);
      if (workspaces.length > 0) {
        const sync = deps.syncAccount ?? syncAccount;
        await sync({
          dataDir,
          stateDir: resolveGeminiDockStateDir(env),
          workspaces,
          home: deps.home ?? os.homedir(),
          env,
          ...(deps.autoPrepare ? { prepare: deps.autoPrepare } : {})
        });
      }
    } catch {
      /* auto slot creation is best-effort and must never affect the hook */
    }
    return {
      injectSteps: [{ systemMessage: { systemMessage: buildPreInvocationReminder(settings.settings.requestedModel) } }]
    };
  } catch {
    try {
      await observe(dataDir, record("skip", "hook_error"));
    } catch {
      /* observation is best-effort */
    }
    return {};
  }
}

function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (data.length < 256 * 1024) data += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function isDirectRun() {
  const self = fileURLToPath(import.meta.url);
  return Boolean(process.argv[1]) && process.argv[1] === self;
}

async function main() {
  const raw = await readStdin();
  let out = {};
  try {
    out = await runPreInvocation(raw, process.env);
  } catch {
    out = {};
  }
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (isDirectRun()) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
