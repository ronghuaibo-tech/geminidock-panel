#!/usr/bin/env node
/**
 * SessionStart hook (design v0.3 §4).
 *
 * Decision order — every branch except the last returns `{}` (no injection):
 *   1. no/invalid payload            → skip
 *   2. subagent / swarm worker       → skip (the main agent delegates)
 *   3. scope not yet verified (M0-5) → skip
 *   4. surface/kind not in scope     → skip
 *   5. settings unreadable/corrupt   → skip  ("设置未读取，未注入委派提示")
 *   6. autoDelegateHint=false        → skip
 *   7. risk not acknowledged         → skip
 *   8. otherwise                     → inject a short delegation hint
 *
 * Every invocation appends one sanitised observation (key names + booleans)
 * so M0-5 can be answered from evidence: which hosts actually fire the hook.
 * The hook never dispatches, never calls the CLI/MCP/AX, and never fails the
 * host: any error yields `{}`.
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

export function buildDelegationHint(requestedModel) {
  return [
    "[GeminiDock 委派提示]",
    `本会话已开启自动委派提示：**默认委派**。凡是需要读取/浏览/整理项目文件、编写或修改文件、调研、排查的请求（包括「看一下/列一下/找一下/整理一下」这类轻量请求，例如看文献、列目录、整理数据、改代码、代码审查），无需等用户开口要求，直接调用 gemini-app MCP 的 dispatch 派给 Gemini，并用 model 参数传入「${requestedModel}」；你只负责写 brief、验收 result.md 并整合输出。任务书规范按 gemini-app Skill 执行。`,
    `委派必须实际调用工具 call_mcp_tool（ServerName="gemini-app"，ToolName="dispatch"）：参数 dir=当前工作区目录、brief_text=任务书、model="${requestedModel}"、timeout_min 按需；不要用 run_command/read_file 自己完成属于委派范围的请求。若 gemini-app MCP 不可用或调用失败，才本地完成并在回复中说明原因。`,
    "纯闲聊、不涉及项目文件的简单问答、需要即时多轮交互、需要宿主机能力，或用户当次明确说「不要委派 / 本地直接做」时，由你本地完成。",
    "GeminiDock 不可用、目录未关联、任务失败、验收不通过时，由你（主 Agent）直接接手继续，不要要求用户手动重派。",
    "dispatch 返回 running 或等待超时不等于任务取消：不要自动重派，先用原 task_id 调 status 查询；结果不确定时告知用户「任务状态待确认」。",
    "若 dispatch 因「未找到空闲可复用会话槽位」失败（退出码 13），先运行一次 `gemini-app-run prepare-pool --dir <当前工作区目录>` 预建槽位，再重试 dispatch 一次；仍失败则由你直接接手。",
    "最终只由你输出整合结果；不要读取或复述 Gemini 的隐藏思维链。",
    "不要使用 Magpie 或任何模型网关，不要修改模型选择器。"
  ].join(" ");
}

export async function runSessionStart(rawInput, env = process.env, deps = {}) {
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
    buildObservationRecord({ surface, kind, subagent, modelName, payloadShape, envFlags, decided, reason });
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
      injectSteps: [{ systemMessage: { systemMessage: buildDelegationHint(settings.settings.requestedModel) } }]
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
    out = await runSessionStart(raw, process.env);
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
