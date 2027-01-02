#!/usr/bin/env node
/**
 * SessionStart hook (design v0.3 §4).
 *
 * Decision order — branches 1 to 6 return `{}` (no injection):
 *   1. no/invalid payload            → skip
 *   2. subagent / swarm worker       → skip (the main agent delegates)
 *   3. scope not yet verified (M0-5) → skip
 *   4. surface/kind not in scope     → skip
 *   5. settings unreadable/corrupt   → skip  ("设置未读取，未注入委派提示")
 *   6. autoDelegateHint=false        → skip
 *   7. risk not acknowledged         → ask the user to confirm in the panel
 *   8. otherwise                     → inject Gemini execution/review guidance
 *
 * Every invocation appends one sanitised observation (key names + booleans)
 * so M0-5 can be answered from evidence: which hosts actually fire the hook.
 * The hook never dispatches. With hints enabled it may synchronize account
 * state and spawn background CLI slot preparation. Errors yield `{}`.
 */
import { fileURLToPath } from "node:url";
import os from "node:os";
import { syncAccount } from "../lib/account.mjs";
import { buildPolicyHint, CONFIRM_RISK_TEXT } from "../lib/delegation-policy.mjs";
import { decideHint } from "../lib/turn-state.mjs";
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
  return buildPolicyHint(requestedModel);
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
    if (!isRiskAcknowledged(settings.settings)) {
      const notice = await decideHint(payload, env, dataDir, "risk-unconfirmed", "SessionStart", deps.policyVersion);
      await observe(dataDir, record("skip", "risk_not_acknowledged"));
      return notice === "duplicate" ? {} : { injectSteps: [{ systemMessage: { systemMessage: CONFIRM_RISK_TEXT } }] };
    }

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
    const action = await decideHint(payload, env, dataDir, settings.settings.requestedModel, "SessionStart", deps.policyVersion);
    if (action === "duplicate") return skip("already_notified");
    await observe(dataDir, record("inject", "ok"));
    return { injectSteps: [{ systemMessage: { systemMessage: buildDelegationHint(settings.settings.requestedModel) } }] };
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
