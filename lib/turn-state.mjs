import { sameNativePath } from "./platform.mjs";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { conversationId } from "./host-surface.mjs";
import { readJsonFileSafe, readSlice } from "./paths.mjs";
import { withProcessLock } from "./process-lock.mjs";
import { buildWaitCommand, DELEGATION_POLICY } from "./delegation-policy.mjs";

export const digest = value => createHash("sha256").update(String(value)).digest("hex").slice(0, 24);

// Hooks execute as separate processes. Only hashed identifiers, counters and quota
// measurements are persisted. Never store the user's text, commands or transcript.
export async function updateSession(dataDir, id, change) {
  const dir = path.join(dataDir, "coordinator");
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error("invalid_state_directory");
  const key = digest(id);
  const file = path.join(dir, key + ".json");
  for (let retry = 0; retry < 10; retry++) {
    const lock = await withProcessLock(dir, key, async () => {
      const read = await readJsonFileSafe(file);
      if (!read.ok && read.reason !== "ENOENT") throw new Error("invalid_session_state");
      const state = read.ok ? read.value : {};
      const result = await change(state);
      const tmp = file + "." + randomBytes(8).toString("hex");
      await fs.writeFile(tmp, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 });
      try { await fs.rename(tmp, file); } finally { await fs.unlink(tmp).catch(() => {}); }
      return result;
    });
    if (lock.acquired) return lock.value;
    await pause(10 + retry * 5);
  }
  throw new Error("session_busy");
}

// Only trust this conversation's App transcript, not filenames derived from tool arguments.
export async function recentSteps(payload, id, dataDir) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return [];
  const file = path.resolve(dataDir, "../../brain", id, ".system_generated/logs/transcript.jsonl");
  const given = payload.transcriptPath ?? payload.transcript_path;
  const matches = (given, expected) => process.platform === "win32" ? sameNativePath(given, expected) : given === expected;
  if (!matches(given, file) && !matches(given, path.join(path.dirname(file), "transcript_full.jsonl"))) return [];
  const root = await fs.realpath(path.resolve(dataDir, "../..")).catch(() => null);
  if (!root || !matches(await fs.realpath(file).catch(() => null), path.join(root, "brain", id, ".system_generated/logs/transcript.jsonl"))) return [];
  const read = await readSlice(file, { maxBytes: 128 * 1024 });
  if (!read.ok) return [];
  const lines = read.bytes.toString("utf8").split("\n");
  if (read.truncated) lines.shift();
  const steps = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      const { step_index, type, status, source, content, tool_calls, model,
        input_tokens, output_tokens, cache_read_tokens } = JSON.parse(line);
      steps.push({ step_index, type, status, source, content, tool_calls, model,
        input_tokens, output_tokens, cache_read_tokens });
    } catch { return []; }
  }
  return steps;
}

// Only suppress the immediate model tick after the host has actually started our
// *sole* background command. A new input, synchronous result or completion always wins.
export function waiterStarted(steps, id, payload) {
  const step = steps.at(-1);
  const planner = steps.at(-2);
  if (!(Number(payload.invocationNum ?? payload.invocation_num) > 0) || step?.type !== "GENERIC" || step.source !== "MODEL" ||
      step.status !== "RUNNING" || !Number.isSafeInteger(step.step_index) ||
      Number(payload.initialNumSteps ?? payload.initial_num_steps) !== step.step_index + 1 ||
      planner?.type !== "PLANNER_RESPONSE" || planner.tool_calls?.length !== 1 || planner.tool_calls[0]?.name !== "run_command") return false;
  const lines = String(step.content).split(/\r?\n/);
  if (!lines.includes(`Tool is running as a background task with task id: ${id}/task-${step.step_index}`)) return false;
  const description = lines.find(l => l.startsWith("Task Description: "))?.slice(18);
  const task = description?.match(/\d{8}-\d{6}(?:-\d{2})?$/)?.[0];
  const command = planner.tool_calls[0].args?.CommandLine;
  return Boolean(task && description === buildWaitCommand(task) && (command === description || command === JSON.stringify(description)));
}

export async function decideHint(payload, env, dataDir, model, event, version = DELEGATION_POLICY.version, observedSteps) {
  const start = event === "SessionStart";
  const id = conversationId(payload, env);
  const invocation = Number(payload.invocationNum ?? payload.invocation_num ?? 0);
  if (!id) return start || invocation === 0 ? "full" : "duplicate";
  const steps = observedSteps ?? await recentSteps(payload, id, dataDir);
  if (!start && waiterStarted(steps, id, payload)) return "park";
  const user = steps.findLast(r => r.type === "USER_INPUT");
  const requestId = payload.userRequestId ?? payload.user_request_id ?? payload.lastUserInputId ?? user?.step_index;
  const text = payload.lastUserInput ?? payload.last_user_input;
  const stamp = digest([version, model, buildWaitCommand()].join(":"));
  return updateSession(dataDir, id, state => {
    const previous = state.hint;
    const changed = previous?.stamp !== stamp;
    // initialNumSteps changes on every tool result; use it only at a genuine turn start.
    const first = steps.at(-1)?.type === "USER_INPUT";
    const wake = steps.at(-1)?.type === "SYSTEM_MESSAGE" && steps.at(-1).source === "SYSTEM" && !first;
    const boundary = requestId ?? (invocation === 0 && !wake ? payload.initialNumSteps ?? payload.initial_num_steps : null);
    const input = typeof text === "string" && text ? digest(id + "\0" + text) : null;
    const request = boundary != null ? digest("turn:" + boundary) : input;
    let decision = "duplicate";
    if (changed) decision = "full";
    else if (!start && !wake && (!previous.start || (input && previous.input && input !== previous.input)) &&
        (invocation === 0 || requestId != null) && request && request !== previous.request) decision = "compact";
    if (decision !== "duplicate" || (!start && previous.start)) {
      state.hint = { stamp, request, input, start };
    }
    return decision;
  });
}
