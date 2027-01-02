#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isSafeTaskId } from "../lib/paths.mjs";
import {
  DEFAULT_POLL_INTERVAL_MS,
  waitForTask
} from "../lib/task-waiter.mjs";

const INPUT_ERRORS = new Set(["invalid_task_id", "invalid_state_dir", "invalid_wait_seconds", "invalid_poll_interval"]);

/** Exit 3 is a diagnostic observation only. Waiting never expires. */
export function waitTaskExitCode(result) {
  if (result.reason === "interrupted") return 130;
  if (result.reason === "observed") return 3;
  if (result.reason === "needs_attention") return 4;
  if (result.reason === "invalid_arguments") return 2;
  return result.reason === "terminal" && result.status === "done" ? 0 : 1;
}

/** One JSON line, including argument errors and help. Importing has no effects. */
export async function runWaitTaskCli(argv = process.argv.slice(2), {
  stdout = process.stdout,
  signalSource = process,
  wait = waitForTask
} = {}) {
  let result;
  let taskId = null;
  let exitCode;
  const controller = new AbortController();
  let receivedSignal = null;
  const onSigint = () => { receivedSignal = "SIGINT"; controller.abort(); };
  const onSigterm = () => { receivedSignal = "SIGTERM"; controller.abort(); };
  try {
    const { values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "task-id": { type: "string" },
        "wait-seconds": { type: "string" }, // Legacy 0 (probe) or unlimited only.
        probe: { type: "boolean" },
        "state-dir": { type: "string" },
        help: { type: "boolean" }
      }
    });
    if (values.help) {
      result = {
        usage: "node scripts/wait-task.mjs --task-id <id> [--state-dir <dir>] [--probe]",
        taskIdFormat: "YYYYMMDD-HHMMSS[-NN]",
        unlimitedByDefault: true,
        waitPolicy: "无限期等待，直到终态、需要人工确认或手动中止。--probe 仅诊断一次。",
        pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
        exitCodes: { done: 0, taskFailure: 1, invalidArguments: 2, observed: 3, needsAttention: 4, SIGINT: 130, SIGTERM: 143 }
      };
      exitCode = 0;
    } else {
      if (!isSafeTaskId(values["task-id"])) throw new TypeError("invalid_task_id");
      taskId = values["task-id"];
      const rawWaitSeconds = values["wait-seconds"];
      if (rawWaitSeconds !== undefined && !["0", "unlimited"].includes(rawWaitSeconds)) {
        throw new TypeError("invalid_wait_seconds");
      }
      const probeOnly = Boolean(values.probe) || rawWaitSeconds === "0";
      if (values["state-dir"] !== undefined && (!values["state-dir"].trim() || values["state-dir"].includes("\0"))) {
        throw new TypeError("invalid_state_dir");
      }
      signalSource.on("SIGINT", onSigint);
      signalSource.on("SIGTERM", onSigterm);
      result = await wait({ taskId, stateDir: values["state-dir"], probeOnly, signal: controller.signal });
      exitCode = waitTaskExitCode(result);
      if (result.reason === "interrupted" && receivedSignal === "SIGTERM") exitCode = 143;
    }
  } catch (error) {
    const isInputError = INPUT_ERRORS.has(error?.message) || error?.code?.startsWith("ERR_PARSE_ARGS_");
    result = {
      taskId,
      status: isInputError ? "invalid_request" : "read_error",
      taskStatus: null,
      terminal: false,
      freshness: "unknown",
      reason: isInputError ? "invalid_arguments" : "internal_error",
      detail: INPUT_ERRORS.has(error?.message) ? error.message : (isInputError ? "invalid_arguments" : "wait_failed"),
      elapsedMs: 0,
      checks: 0
    };
    exitCode = waitTaskExitCode(result);
  } finally {
    signalSource.removeListener("SIGINT", onSigint);
    signalSource.removeListener("SIGTERM", onSigterm);
  }
  stdout.write(`${JSON.stringify(result)}\n`);
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runWaitTaskCli();
}
