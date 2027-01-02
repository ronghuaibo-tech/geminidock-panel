#!/usr/bin/env node
/**
 * PreInvocation hook reminding the coordinator to delegate execution and a
 * separate Gemini review before summarising, using the shared default policy.
 *
 * Same gates as SessionStart: subagent → skip, unverified scope → skip,
 * settings unreadable / hint off → skip, risk not acknowledged → ask the user
 * to confirm in the panel instead of sending the policy. Any error
 * yields `{}` (never blocks the turn). Observations are recorded with
 * `event: "PreInvocation"` so M0-5 reporting can tell them apart.
 */
import { fileURLToPath } from "node:url";
import os from "node:os";
import { syncAccount } from "../lib/account.mjs";
import { buildPolicyHint, CONFIRM_RISK_TEXT } from "../lib/delegation-policy.mjs";
import { decideHint, recentSteps } from "../lib/turn-state.mjs";
import { conversationId } from "../lib/host-surface.mjs";
import { trackRequest } from "../lib/task-usage.mjs";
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
  return buildPolicyHint(requestedModel, { compact: true });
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
    if (!isRiskAcknowledged(settings.settings)) {
      // Deduplicated like the policy; confirming changes the stamp, so the full policy follows.
      const notice = await decideHint(payload, env, dataDir, "risk-unconfirmed", "PreInvocation", deps.policyVersion);
      await observe(dataDir, record("skip", "risk_not_acknowledged"));
      if (notice === "park") return { terminationBehavior: "terminate" };
      return notice === "duplicate" ? {} : { injectSteps: [{ systemMessage: { systemMessage: CONFIRM_RISK_TEXT } }] };
    }

    // Account checks and the existing auto-prepare cooldown are independent of reminder deduplication.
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
    const model = settings.settings.requestedModel;
    const steps = await recentSteps(payload, conversationId(payload, env), dataDir);
    const action = await decideHint(payload, env, dataDir, model, "PreInvocation", deps.policyVersion, steps);
    if (steps.length) await trackRequest(payload, env, dataDir, { steps, sample: deps.sample, parked: action === "park" }).catch(() => {});
    if (action === "park") {
      await observe(dataDir, record("skip", "waiter_started"));
      return { terminationBehavior: "terminate" };
    }
    if (action === "duplicate") return skip("already_notified");
    await observe(dataDir, record("inject", "ok"));
    const message = action === "full" ? buildPolicyHint(model) : buildPreInvocationReminder(model);
    return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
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
