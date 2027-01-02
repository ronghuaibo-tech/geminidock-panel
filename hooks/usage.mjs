#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { detectHostSurface, detectSessionKind, isSubagentContext, parseHookPayload } from "../lib/host-surface.mjs";
import { isHookScopeVerified } from "../lib/hook-scope.mjs";
import { resolvePluginDataDir } from "../lib/paths.mjs";
import { loadSettings, isRiskAcknowledged } from "../lib/settings.mjs";
import { trackTool, trackRequest } from "../lib/task-usage.mjs";

export async function runUsage(raw, env = process.env, options = {}) {
  const p = parseHookPayload(raw);
  if (!p || isSubagentContext(p, env) || !isHookScopeVerified(detectHostSurface(p, env), detectSessionKind(p))) return {};
  const dir = resolvePluginDataDir(env);
  const settings = await loadSettings(dir);
  if (!settings.ok || !settings.settings.autoDelegateHint || !isRiskAcknowledged(settings.settings)) return {};
  if (p.hookEventName === "PostToolUse") await trackTool(p, env, dir);
  if (p.hookEventName === "Stop") await trackRequest(p, env, dir, { ...options, stop: true });
  return {}; // Never continue or retry a turn for metering.
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const part of process.stdin) {
      raw += part;
      if (raw.length > 4 * 1024 * 1024) break;
    }
    await runUsage(raw);
  } catch { /* Accounting cannot interfere with permissions or stopping. */ }
  process.stdout.write("{}\n");
}
