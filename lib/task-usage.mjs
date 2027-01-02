import { execFile } from "node:child_process";
import os from "node:os";
import { agyEnvironment, agyExecutable } from "./platform.mjs";
import { promisify } from "node:util";
import { conversationId } from "./host-surface.mjs";
import { digest, recentSteps, updateSession } from "./turn-state.mjs";
import { classifyCall } from "./coordinator.mjs";
import { isSafeTaskId } from "./paths.mjs";

const run = promisify(execFile);
export const QUOTA_BUCKETS = Object.freeze(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
const safeModel = m => typeof m === "string" && /^[a-z0-9._:-]{1,70}$/i.test(m) ? m : "unknown";

// The authenticated CLI command returns quota counters, not a model response.
// Never copy account metadata, raw JSON, command errors or credentials into the log.
export async function readQuota({ home = os.homedir(), env = process.env, execute = run } = {}) {
  try {
    const cli = agyExecutable(home, env);
    if (!cli) return null;
    // This limit protects only the independent quota query, never a Gemini task.
    const { stdout } = await execute(cli, ["usage", "--json"], {
      cwd: home, timeout: 12000, maxBuffer: 128 * 1024, killSignal: "SIGKILL",
      shell: false, windowsHide: true, encoding: "utf8",
      env: agyEnvironment(home, env)
    });
    return quotaSnapshot(JSON.parse(stdout.replace(/^﻿/, "")));
  } catch { return null; }
}

export function quotaSnapshot(raw, at = Date.now()) {
  if (raw?.status !== "SUCCESS" || raw.num_turns !== 0 || !Array.isArray(raw.command?.data?.groups)) return null;
  const values = {};
  for (const group of raw.command.data.groups) {
    for (const b of group.buckets ?? []) {
      if (!QUOTA_BUCKETS.includes(b.id) || !Number.isFinite(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1) continue;
      const reset = Date.parse(b.reset_time);
      values[b.id] = { remaining: b.remaining_fraction, reset: Number.isFinite(reset) ? reset : null };
    }
  }
  return Object.keys(values).length ? { at, values } : null;
}

export function quotaChange(start, end) {
  if (!start || !end || start.at >= end.at) return null;
  const result = {};
  for (const [key, before] of Object.entries(start.values)) {
    const after = end.values[key];
    if (!after || !before.reset || before.reset !== after.reset || before.reset <= end.at || before.remaining < after.remaining) continue;
    result[key] = Number(((before.remaining - after.remaining) * 100).toFixed(5));
  }
  return Object.keys(result).length ? result : null;
}

function blank(id, start, model) {
  return {
    request: digest(`${id}:${start}`), start, startedAt: Date.now(), last: start - 1,
    taskIds: [], models: [safeModel(model)], generations: 0, statusQueries: 0, dispatches: 0, followups: 0,
    nativeAgents: 0, directWork: 0, reads: 0, waiters: 0, schedules: 0,
    blocked: {}, coverage: "observed", before: null, after: null, quotaUsedPoints: null
  };
}

// Count model generations from actual planner records, never from an injection attempt.
// Tool counts come from post-execution receipts; denials are accounted for separately.
function observe(turn, steps) {
  for (const r of steps) {
    if (!Number.isSafeInteger(r.step_index) || r.step_index <= turn.last) continue;
    if (r.step_index > turn.last + 1) turn.coverage = "partial";
    turn.last = r.step_index;
    if (r.type === "PLANNER_RESPONSE" && r.model) {
      turn.generations++;
      // Keep the host's three counters separate: cached input is not an additional charge.
      for (const field of ["input_tokens", "output_tokens", "cache_read_tokens"]) {
        const value = r[field];
        if (!Number.isSafeInteger(value) || value < 0) continue;
        const metric = (turn.tokens ??= {})[field] ??= { sum: 0, samples: 0 };
        metric.sum += value;
        metric.samples++;
      }
      const model = safeModel(r.model);
      if (!turn.models.includes(model) && turn.models.length < 8) turn.models.push(model);
    }
    if (r.type !== "GENERIC" || r.source !== "MODEL") continue;
    const tid = /"task_id"\s*:\s*"([0-9-]+)"/.exec(String(r.content).slice(0, 1000))?.[1];
    if (isSafeTaskId(tid) && !turn.taskIds.includes(tid) && turn.taskIds.length < 50) turn.taskIds.push(tid);
  }
}

export async function trackRequest(payload, env, dataDir, { stop = false, sample = readQuota, steps, parked = false } = {}) {
  const id = conversationId(payload, env);
  if (!id) return;
  const rows = steps ?? await recentSteps(payload, id, dataDir);
  const user = rows.findLast(s => s.type === "USER_INPUT");
  const action = await updateSession(dataDir, id, state => {
    let turn = state.current;
    // Attach only to a real user request, never create one for a background wake.
    if (!stop && user && Number.isSafeInteger(user.step_index) && (!turn || user.step_index > turn.start)) {
      if (turn) {
        if (!turn.finishedAt) turn.coverage = "partial";
        state.history = [...(state.history ?? []), turn].slice(-24);
      }
      state.current = turn = blank(id, user.step_index, payload.modelName ?? payload.model_name);
    }
    if (!turn || turn.finishedAt || (user && user.step_index !== turn.start)) return null;
    observe(turn, rows);
    if (parked) turn.pendingWait = rows.at(-1)?.step_index;
    if (turn.pendingWait != null && rows.some(r => r.type === "SYSTEM_MESSAGE" && r.source === "SYSTEM" &&
        String(r.content).includes(`sender=${id}/task-${turn.pendingWait} `) && String(r.content).includes("finished with result:"))) {
      delete turn.pendingWait;
    }
    if (stop) {
      if (payload.fullyIdle === false || payload.fully_idle === false || turn.closing || turn.pendingWait != null) return null;
      turn.closing = true;
      return { key: turn.request, field: "after" };
    }
    if (turn.opened) return null;
    turn.opened = true;
    if (turn.generations > 0) { turn.coverage = "partial"; return null; }
    return { key: turn.request, field: "before" };
  });
  if (!action) return;
  // Run the bounded, once-per-boundary query outside the lock. No timer or model wakeup.
  const snapshot = await sample().catch(() => null);
  await updateSession(dataDir, id, state => {
    const turn = [state.current, ...(state.history ?? [])].find(t => t?.request === action.key);
    if (!turn) return;
    turn[action.field] = snapshot;
    if (action.field === "after") {
      turn.finishedAt = Date.now();
      delete turn.closing;
    }
    turn.quotaUsedPoints = quotaChange(turn.before, turn.after);
  });
}

export async function trackTool(payload, env, dataDir, blocked = false) {
  const id = conversationId(payload, env);
  if (!id) return;
  const tool = payload.toolCall ?? payload.tool_call;
  const kind = classifyCall(tool).kind;
  const idx = payload.stepIdx ?? payload.step_idx ?? tool?.id;
  if (idx == null || kind === "coordinate") return;
  await updateSession(dataDir, id, state => {
    const turn = state.current;
    if (!turn || turn.finishedAt) return;
    const key = digest(`${idx}:${tool?.id ?? ""}:${kind}`);
    const seen = state.seen ??= [];
    if (seen.includes(key)) return;
    state.seen = [...seen, key].slice(-256);
    if (blocked) {
      turn.blocked[kind] = (turn.blocked[kind] ?? 0) + 1;
      return;
    }
    if (kind === "status") turn.statusQueries++;
    else if (kind === "dispatch") turn.dispatches++;
    else if (kind === "followup") turn.followups++;
    else if (kind === "wait") turn.waiters++;
    else if (kind === "read") turn.reads++;
    else if (kind === "poll") turn.schedules++;
    else if (kind === "native") {
      const items = tool?.args?.Subagents ?? tool?.args?.subagents;
      turn.nativeAgents += Array.isArray(items) ? items.length : 1;
    } else turn.directWork++;
  });
}
