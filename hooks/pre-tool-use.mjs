#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { classifyCall, checkCall } from "../lib/coordinator.mjs";
import { CONFIRM_RISK_TEXT } from "../lib/delegation-policy.mjs";
import { trackTool } from "../lib/task-usage.mjs";
import { detectHostSurface, detectSessionKind, isSubagentContext, parseHookPayload } from "../lib/host-surface.mjs";
import { isHookScopeVerified } from "../lib/hook-scope.mjs";
import { resolveGeminiDockStateDir, resolvePluginDataDir } from "../lib/paths.mjs";
import { isRiskAcknowledged, loadSettings } from "../lib/settings.mjs";

const unavailable = { decision: "deny", reason: "GeminiDock 无法核实统筹策略，暂停工具调用。请检查面板设置。" };

export async function runPreToolUse(raw, env = process.env, deps = {}) {
  const payload = parseHookPayload(raw);
  if (!payload) return unavailable;
  if (!isHookScopeVerified(detectHostSurface(payload, env), detectSessionKind(payload)) || isSubagentContext(payload, env)) return {};
  const dataDir = deps.dataDir ?? resolvePluginDataDir(env);
  try {
    const loaded = await loadSettings(dataDir);
    if (!loaded.ok) return unavailable;
    if (!loaded.settings.autoDelegateHint) return {};
    const confirmed = isRiskAcknowledged(loaded.settings);
    const call = classifyCall(payload.toolCall ?? payload.tool_call);
    // A missing or expired confirmation never opens the gate. Tasks dispatched
    // earlier can still be awaited and collected; nothing new starts.
    if (!confirmed && !["read", "coordinate", "wait", "status"].includes(call.kind)) {
      return { decision: "deny", reason: CONFIRM_RISK_TEXT };
    }
    const result = await checkCall(call, { stateDir: resolveGeminiDockStateDir(env), probe: deps.probe });
    // Metering is part of the notice, so it waits for the confirmation too.
    if (confirmed && result.decision === "deny") await trackTool(payload, env, dataDir, true).catch(() => {});
    return result;
  } catch { return unavailable; }
}

async function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) {
    raw += part;
    if (raw.length > 4 * 1024 * 1024) return unavailable;
  }
  return runPreToolUse(raw);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => unavailable).then(out => process.stdout.write(JSON.stringify(out) + "\n"));
}
