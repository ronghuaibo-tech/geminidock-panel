import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  probeTask,
  resolveStateDir,
  waitForTask
} from "../lib/task-waiter.mjs";
import { TASK_JSON_MAX_BYTES } from "../lib/state-reader.mjs";
import { runWaitTaskCli, waitTaskExitCode } from "../scripts/wait-task.mjs";

const TASK_ID = "20000102-020000";
const FILE_NAME = `${TASK_ID}-44001.json`;
const CLI_PATH = fileURLToPath(new URL("../scripts/wait-task.mjs", import.meta.url));
const TERMINALS = ["done", "error", "failed", "timeout", "cancelled", "exited"];

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "geminidock-wait-test-"));
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  const file = path.join(tasksDir, FILE_NAME);
  await fs.mkdir(tasksDir, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return {
    root, stateDir, tasksDir, file,
    write: (raw = {}) => fs.writeFile(file, JSON.stringify({ task_id: TASK_ID, pid: process.pid, status: "running", ...raw }))
  };
}

function observed(status, overrides = {}) {
  const taskStatus = ["queued", "running", ...TERMINALS].includes(status) ? status : null;
  return { status, taskStatus, terminal: TERMINALS.includes(status), freshness: "current", detail: null, ...overrides };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeTime {
  milliseconds = 0;
  sequence = 0;
  pending = new Map();
  clock = () => this.milliseconds;
  timer = {
    setTimeout: (callback, delay) => {
      const id = ++this.sequence;
      this.pending.set(id, { at: this.milliseconds + delay, callback });
      return id;
    },
    clearTimeout: (id) => this.pending.delete(id)
  };
  async advance(milliseconds) {
    const end = this.milliseconds + milliseconds;
    await flush();
    while (true) {
      const next = [...this.pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      this.milliseconds = next[1].at;
      this.pending.delete(next[0]);
      next[1].callback();
      await flush();
    }
    this.milliseconds = end;
    await flush();
  }
}

function fakeWait(time, options = {}) {
  return waitForTask({ taskId: TASK_ID, stateDir: os.tmpdir(), clock: time.clock, timer: time.timer, ...options });
}

function outputCapture() {
  const lines = [];
  return { lines, stdout: { write: (text) => lines.push(text) }, signalSource: new EventEmitter() };
}

async function waitForPoll(time) {
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    if (time.pending.size >= 1) return;
    await flush();
  }
  assert.fail("metadata probe did not schedule its next poll");
}

function watchTaskReads(t) {
  const reads = { files: [], directories: [] };
  const originalOpen = fs.open;
  const originalOpendir = fs.opendir;
  fs.open = async (file, ...args) => { reads.files.push(file); return originalOpen(file, ...args); };
  fs.opendir = async (directory, ...args) => { reads.directories.push(directory); return originalOpendir(directory, ...args); };
  t.after(() => { fs.open = originalOpen; fs.opendir = originalOpendir; });
  return reads;
}

test("state resolver reuses the actual paths export", () => {
  assert.equal(resolveStateDir({ GEMINI_APP_RUN_STATE_DIR: "./state" }), path.resolve("./state"));
});

test("unsafe IDs fail before any probe or directory access", async (t) => {
  const fx = await fixture(t);
  for (const taskId of [undefined, "", "../secret", "/tmp/x", `${TASK_ID}-44001`, `${TASK_ID}.json`, `${TASK_ID}\n`]) {
    let called = false;
    await assert.rejects(waitForTask({ taskId, probe: () => { called = true; } }), /invalid_task_id/);
    assert.equal(called, false);
    await assert.rejects(probeTask({ taskId, stateDir: fx.stateDir }), /invalid_task_id/);
  }
});

test("probe opens only the matching metadata and omits private fields", async (t) => {
  const fx = await fixture(t);
  await fx.write({ prompt: "SECRET_PROMPT", brief: "SECRET_BRIEF", conv_id: "SECRET_CONV", error: "/secret/location", result_path: "/secret/result.md", app_state: "done" });
  await fs.writeFile(path.join(fx.tasksDir, "20000102-000001-1.json"), "unreadable historical JSON");
  await fs.mkdir(path.join(fx.tasksDir, "20000102-000002-2.json"));
  await fs.symlink("/missing/history", path.join(fx.tasksDir, "20000102-000003-3.json"));
  const opened = [];
  const originalOpen = fs.open;
  fs.open = async (file, ...args) => { opened.push(file); return originalOpen(file, ...args); };
  t.after(() => { fs.open = originalOpen; });
  const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir });
  assert.deepEqual(result, observed("running"));
  assert.deepEqual(opened, [await fs.realpath(fx.file)]);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|secret|result_path|prompt|brief|conv_id/);
});

test("all explicit terminal metadata states are preserved without probing PID", async (t) => {
  const fx = await fixture(t);
  for (const status of TERMINALS) {
    await fx.write({ status });
    const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir, isPidAlive: () => { throw new Error("unexpected PID probe"); } });
    assert.deepEqual(result, observed(status));
  }
});

test("running, queued, missing PID and worker exit retain separate observations", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  assert.deepEqual(await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir, isPidAlive: () => false }),
    observed("worker_exited", { taskStatus: "running", detail: "pid_not_alive" }));
  for (const pid of [null, "44001", -1, 0, 2_147_483_648]) {
    await fx.write({ pid });
    assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir, isPidAlive: () => { throw new Error("invalid PID"); } })).status, "running");
  }
  await fx.write({ status: "queued" });
  assert.deepEqual(await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir, isPidAlive: () => false }), observed("queued"));
});

test("unknown statuses and DONE text cannot produce success", async (t) => {
  const fx = await fixture(t);
  const resultFile = path.join(fx.root, "result.md");
  await fs.writeFile(resultFile, "状态 ok\nDONE\n");
  for (const status of ["DONE", "future /secret/status", null, {}, " done "]) {
    await fx.write({ status, app_state: "done", result_path: resultFile, doneMarkerObserved: true });
    const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir });
    assert.deepEqual(result, observed("unknown", { detail: "unknown_status" }));
  }
  await fx.write({ status: "running", result_path: resultFile, app_state: "done" });
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "running");
});

test("no cached done survives changed, invalid, or removed metadata", async (t) => {
  const fx = await fixture(t);
  await fx.write({ status: "done" });
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "done");
  await fx.write({ status: "running" });
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "running");
  await fs.writeFile(fx.file, "{bad");
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "invalid_json");
  await fs.unlink(fx.file);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "not_found");
});

test("same-size and same-mtime updates are freshly read", async (t) => {
  const fx = await fixture(t);
  const timestamp = new Date("2026-12-29T12:00:00Z");
  await fx.write({ status: "done" });
  await fs.utimes(fx.file, timestamp, timestamp);
  const before = await fs.stat(fx.file);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "done");
  await fx.write({ status: "DONE" });
  await fs.utimes(fx.file, timestamp, timestamp);
  const after = await fs.stat(fx.file);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ino, before.ino);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "unknown");
});

test("replaced metadata cannot supply a terminal result from the old open handle", async (t) => {
  const fx = await fixture(t);
  await fx.write({ status: "done" });
  const replacement = path.join(fx.tasksDir, "replacement.json");
  await fs.writeFile(replacement, JSON.stringify({ task_id: TASK_ID, status: "running" }));
  const originalOpen = fs.open;
  fs.open = async (file, ...args) => {
    const handle = await originalOpen(file, ...args);
    await fs.rename(replacement, file);
    return handle;
  };
  t.after(() => { fs.open = originalOpen; });
  const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir });
  assert.equal(result.status, "read_error");
  assert.equal(result.detail, "file_changed");
  assert.equal(result.terminal, false);
});

test("task identity and JSON shape are checked", async (t) => {
  const fx = await fixture(t);
  for (const raw of [null, [], "done", 1]) {
    await fs.writeFile(fx.file, JSON.stringify(raw));
    assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "invalid_metadata");
  }
  for (const raw of [{ status: "done" }, { task_id: "20000102-000001", status: "done" }]) {
    await fs.writeFile(fx.file, JSON.stringify(raw));
    const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir });
    assert.equal(result.detail, "task_id_mismatch");
    assert.equal(result.terminal, false);
  }
});

test("existing task JSON byte cap and regular-file guard are applied", async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(fx.file, " ".repeat(TASK_JSON_MAX_BYTES + 1));
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "too_large");
  await fs.unlink(fx.file);
  await fs.mkdir(fx.file);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "not_regular_file");
});

test("multiple matching PID suffixes remain ambiguous", async (t) => {
  const fx = await fixture(t);
  await fx.write({ status: "done" });
  await fs.writeFile(path.join(fx.tasksDir, `${TASK_ID}-44002.json`), JSON.stringify({ task_id: TASK_ID, status: "running" }));
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "ambiguous_task_id");
});

test("metadata symlinks and symlinked tasks directories are rejected", async (t) => {
  const fx = await fixture(t);
  const outside = path.join(fx.root, "outside.json");
  await fs.writeFile(outside, JSON.stringify({ task_id: TASK_ID, status: "done" }));
  await fs.symlink(outside, fx.file);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "path_not_verified");
  await fs.unlink(fx.file);
  await fs.rmdir(fx.tasksDir);
  await fs.symlink(fx.root, fx.tasksDir);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).detail, "path_not_verified");
});

test("a tasks directory redirected during lookup is rejected before opening metadata", async (t) => {
  const fx = await fixture(t);
  await fx.write({ status: "done" });
  const outside = path.join(fx.root, "outside-tasks");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, FILE_NAME), JSON.stringify({ task_id: TASK_ID, status: "done" }));
  const originalOpendir = fs.opendir;
  const originalOpen = fs.open;
  const opened = [];
  fs.opendir = async (...args) => {
    const directory = await originalOpendir(...args);
    await fs.rename(fx.tasksDir, path.join(fx.stateDir, "tasks-original"));
    await fs.symlink(outside, fx.tasksDir);
    return directory;
  };
  fs.open = async (file, ...args) => { opened.push(file); return originalOpen(file, ...args); };
  t.after(() => { fs.opendir = originalOpendir; fs.open = originalOpen; });
  const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir });
  assert.equal(result.detail, "path_not_verified");
  assert.deepEqual(opened, []);
});

test("explicit state-root aliases resolve within the selected root", async (t) => {
  const fx = await fixture(t);
  await fx.write({ status: "done" });
  const alias = path.join(fx.root, "alias");
  await fs.symlink(fx.stateDir, alias);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: alias })).status, "done");
});

test("missing state, missing tasks and newly dispatched metadata remain pending", async (t) => {
  const fx = await fixture(t);
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: path.join(fx.root, "absent") })).status, "not_found");
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.root })).status, "not_found");
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "not_found");
  await fx.write({ status: "done" });
  assert.equal((await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir })).status, "done");
});

test("filesystem permission failures return bounded reason codes", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const originalOpen = fs.open;
  fs.open = async () => { throw Object.assign(new Error("SECRET /secret/path"), { code: "EACCES" }); };
  t.after(() => { fs.open = originalOpen; });
  const result = await probeTask({ taskId: TASK_ID, stateDir: fx.stateDir });
  assert.equal(result.status, "read_error");
  assert.equal(result.detail, "EACCES");
  assert.doesNotMatch(JSON.stringify(result), /SECRET|secret/);
});

test("default wait locates once and freshly reads its target across metadata updates", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const reads = watchTaskReads(t);
  const time = new FakeTime();
  const promise = fakeWait(time, { stateDir: fx.stateDir });
  await waitForPoll(time);
  assert.equal(reads.directories.length, 1);

  await fs.writeFile(fx.file, "{invalid");
  await fs.writeFile(path.join(fx.tasksDir, "20000102-000001-1.json"), "historical task");
  await time.advance(5000);
  await waitForPoll(time);
  assert.equal(reads.directories.length, 1);

  const replacement = path.join(fx.root, "replacement.json");
  await fs.writeFile(replacement, JSON.stringify({ task_id: TASK_ID, status: "running", pid: process.pid }));
  await fs.rename(replacement, fx.file);
  await time.advance(5000);
  await waitForPoll(time);
  assert.equal(reads.directories.length, 1);

  await fx.write({ status: "done" });
  await time.advance(5000);
  const result = await promise;
  assert.equal(result.status, "done");
  assert.equal(result.reason, "terminal");
  assert.equal(result.checks, 4);
  assert.equal(reads.directories.length, 1);
  assert.deepEqual(reads.files, Array(4).fill(await fs.realpath(fx.file)));
  assert.equal(time.pending.size, 0);
});

test("default wait relocates after its confirmed task file disappears", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const reads = watchTaskReads(t);
  const time = new FakeTime();
  const promise = fakeWait(time, { stateDir: fx.stateDir });
  await waitForPoll(time);
  await fs.unlink(fx.file);
  await time.advance(5000);
  await waitForPoll(time);
  assert.equal(reads.directories.length, 1);

  const newFile = path.join(fx.tasksDir, `${TASK_ID}-44002.json`);
  await fs.writeFile(newFile, JSON.stringify({ task_id: TASK_ID, status: "done" }));
  await time.advance(5000);
  const result = await promise;
  assert.equal(result.status, "done");
  assert.equal(result.checks, 3);
  assert.equal(reads.directories.length, 2);
  assert.equal(reads.files.at(-1), await fs.realpath(newFile));
});

test("default wait rejects changed task identity and subsequently relocates", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const reads = watchTaskReads(t);
  const time = new FakeTime();
  const promise = fakeWait(time, { stateDir: fx.stateDir });
  await waitForPoll(time);
  await fx.write({ task_id: "20000102-000001", status: "done" });
  await time.advance(5000);
  await waitForPoll(time);
  assert.equal(reads.directories.length, 1);

  await fs.rename(fx.file, path.join(fx.root, "changed-identity.json"));
  const newFile = path.join(fx.tasksDir, `${TASK_ID}-44002.json`);
  await fs.writeFile(newFile, JSON.stringify({ task_id: TASK_ID, status: "done" }));
  await time.advance(5000);
  const result = await promise;
  assert.equal(result.reason, "terminal");
  assert.equal(result.status, "done");
  assert.equal(result.checks, 3);
  assert.equal(reads.directories.length, 2);
  assert.equal(reads.files.at(-1), await fs.realpath(newFile));
});

test("default wait relocates after the tasks directory is replaced", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const reads = watchTaskReads(t);
  const time = new FakeTime();
  const promise = fakeWait(time, { stateDir: fx.stateDir });
  await waitForPoll(time);
  await fs.rename(fx.tasksDir, path.join(fx.root, "previous-tasks"));
  await fs.mkdir(fx.tasksDir);
  const newFile = path.join(fx.tasksDir, `${TASK_ID}-44002.json`);
  await fs.writeFile(newFile, JSON.stringify({ task_id: TASK_ID, status: "done" }));
  await time.advance(5000);
  const result = await promise;
  assert.equal(result.status, "done");
  assert.equal(result.checks, 2);
  assert.equal(reads.directories.length, 2);
  assert.equal(reads.files.at(-1), await fs.realpath(newFile));
});

test("default wait rechecks symlink safety at its confirmed path", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const reads = watchTaskReads(t);
  const time = new FakeTime();
  const controller = new AbortController();
  const promise = fakeWait(time, { stateDir: fx.stateDir, signal: controller.signal });
  await waitForPoll(time);
  const outside = path.join(fx.root, "outside.json");
  await fs.writeFile(outside, JSON.stringify({ task_id: TASK_ID, status: "done" }));
  await fs.unlink(fx.file);
  await fs.symlink(outside, fx.file);
  await time.advance(5000);
  await waitForPoll(time);
  controller.abort();
  const result = await promise;
  assert.equal(result.status, "read_error");
  assert.equal(result.detail, "path_not_verified");
  assert.equal(result.terminal, false);
  assert.equal(reads.directories.length, 1);
  assert.equal(reads.files.length, 1);
});

test("confirmed locations stay local to each wait invocation", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const reads = watchTaskReads(t);
  assert.equal((await waitForTask({ taskId: TASK_ID, stateDir: fx.stateDir, probeOnly: true })).status, "running");
  await fx.write({ status: "done" });
  assert.equal((await waitForTask({ taskId: TASK_ID, stateDir: fx.stateDir, probeOnly: true })).status, "done");
  assert.equal(reads.directories.length, 2);
  assert.equal(reads.files.length, 2);
});

test("default wait has no deadline and continues beyond 600 seconds until terminal", async () => {
  const time = new FakeTime();
  let finished = false;
  let settled = false;
  const promise = fakeWait(time, { probe: async () => finished ? observed("done") : observed("running") });
  promise.then(() => { settled = true; });
  await time.advance(600_000);
  assert.equal(settled, false);
  assert.equal(time.pending.size, 1);
  finished = true;
  await time.advance(5000);
  const result = await promise;
  assert.equal(result.reason, "terminal");
  assert.equal(result.status, "done");
  assert.equal(result.elapsedMs, 605_000);
  assert.equal(time.pending.size, 0);
});

test("no timeout even after days of missing metadata, unknown states, stale PID or a previous wait option",async()=>{
  for (const status of ["not_found", "read_error", "unknown", "worker_exited", "running", "queued"]) {
    const time = new FakeTime();
    let ready = false;
    const promise = fakeWait(time, {waitSeconds:1, pollIntervalMs:3600000, probe:async()=>observed(ready ? "done" : status)});
    await time.advance(168 * 3600000);
    assert.equal(time.pending.size,1,status);
    ready = true; await time.advance(3600000);
    const result = await promise;
    assert.equal(result.checks,170); assert.equal(result.reason,"terminal"); assert.equal(result.status,"done");
    assert.equal(time.pending.size,0);
  }
});

test("an arbitrarily slow terminal probe has no independent deadline",async()=>{
  const time = new FakeTime(); let resolve;
  const promise = fakeWait(time, {probe:()=>new Promise(done=>{resolve=done;})});
  await time.advance(1e10); assert.equal(time.pending.size,0);
  resolve(observed("done")); assert.equal((await promise).reason,"terminal");
});

test("explicit diagnostic performs exactly one immediate observation", async () => {
  for (const status of ["running", "done", "timeout"]) {
    const time = new FakeTime();
    const result = await fakeWait(time, { probeOnly: true, probe: async () => observed(status) });
    assert.equal(result.reason, TERMINALS.includes(status) ? "terminal" : "observed");
    assert.equal(result.checks, 1);
    assert.equal(result.status, status);
    assert.equal(time.pending.size, 0);
  }
});

test("all terminal states end immediately with their actual task status", async () => {
  for (const status of TERMINALS) {
    const time = new FakeTime();
    const result = await fakeWait(time, { probe: async () => observed(status) });
    assert.equal(result.reason, "terminal");
    assert.equal(result.taskStatus, status);
    assert.equal(result.terminal, true);
    assert.equal(time.pending.size, 0);
    assert.equal(waitTaskExitCode(result), status === "done" ? 0 : 1);
  }
});

test("missing metadata, read errors, unknown status and worker exit retry to done", async () => {
  const time = new FakeTime();
  const sequence = [
    observed("not_found", { freshness: "unknown" }),
    observed("read_error", { freshness: "read-error", detail: "invalid_json" }),
    observed("unknown"),
    observed("worker_exited", { taskStatus: "running" }),
    observed("running"),
    observed("done")
  ];
  const promise = fakeWait(time, { probe: async () => sequence.shift() });
  await time.advance(25_000);
  const result = await promise;
  assert.equal(result.reason, "terminal");
  assert.equal(result.status, "done");
  assert.equal(result.checks, 6);
  assert.equal(result.elapsedMs, 25_000);
  assert.equal(time.pending.size, 0);
});

test("a one-shot probe preserves each pending observation", async () => {
  for (const status of ["queued", "running", "worker_exited", "not_found", "read_error", "unknown"]) {
    const time = new FakeTime();
    const promise = fakeWait(time, { probeOnly: true, probe: async () => observed(status) });
    await time.advance(1000);
    const result = await promise;
    assert.equal(result.status, status);
    assert.equal(result.reason, "observed");
    assert.equal(result.terminal, false);
    assert.equal(waitTaskExitCode(result), 3);
  }
});

test("a probe rejects stale and mismatched terminal data", async () => {
  for (const current of [observed("done", { freshness: "stale" }), observed("done", { taskStatus: "running" }), observed("done", { freshness: undefined })]) {
    const time = new FakeTime();
    const promise = fakeWait(time, { probeOnly: true, probe: async () => current });
    await time.advance(1000);
    const result = await promise;
    assert.equal(result.status, "read_error");
    assert.equal(result.detail, "unconfirmed_terminal");
    assert.equal(result.reason, "observed");
    assert.equal(result.terminal, false);
  }
});

test("probe exceptions and malformed probes are contained", async () => {
  for (const probe of [async () => { throw new Error("SECRET /secret/path"); }, async () => null, async () => ({ status: "future" })]) {
    const time = new FakeTime();
    const result = await fakeWait(time, { probeOnly: true, probe });
    assert.equal(result.status, "read_error");
    assert.equal(result.reason, "observed");
    assert.doesNotMatch(JSON.stringify(result), /SECRET|secret|future/);
  }
});

test("abort before the wait skips probing", async () => {
  const time = new FakeTime();
  const controller = new AbortController();
  controller.abort();
  const result = await fakeWait(time, { signal: controller.signal, probe: () => { throw new Error("unexpected"); } });
  assert.equal(result.reason, "interrupted");
  assert.equal(result.checks, 0);
  assert.equal(time.pending.size, 0);
});

test("abort during polling clears timers and retains last observation", async () => {
  const time = new FakeTime();
  const controller = new AbortController();
  const promise = fakeWait(time, { signal: controller.signal, probe: async () => observed("running") });
  await flush();
  controller.abort();
  const result = await promise;
  assert.equal(result.reason, "interrupted");
  assert.equal(result.status, "running");
  assert.equal(waitTaskExitCode(result), 130);
  assert.equal(time.pending.size, 0);
});

test("abort during a pending probe ignores its late rejection", async () => {
  const time = new FakeTime();
  const controller = new AbortController();
  let rejectProbe;
  const promise = fakeWait(time, {
    signal: controller.signal,
    probe: () => new Promise((resolve, reject) => { rejectProbe = reject; })
  });
  controller.abort();
  const result = await promise;
  assert.equal(result.reason, "interrupted");
  rejectProbe(new Error("late failure"));
  await flush();
  assert.equal(time.pending.size, 0);
});

test("invalid polling intervals and state paths fail before probing", async () => {
  for (const pollIntervalMs of [0, -1, NaN, Infinity, 2_147_483_648]) {
    await assert.rejects(waitForTask({ taskId: TASK_ID, pollIntervalMs }), /invalid_poll_interval/);
  }
  for (const stateDir of ["", " ", null, "/tmp/\0x"]) {
    await assert.rejects(waitForTask({ taskId: TASK_ID, stateDir }), /invalid_state_dir/);
  }
});

test("CLI passes an unlimited default and emits one JSON line", async () => {
  const capture = outputCapture();
  let options;
  const code = await runWaitTaskCli(["--task-id", TASK_ID], {
    ...capture,
    wait: async (args) => {
      options = args;
      return { taskId: args.taskId, status: "done", taskStatus: "done", terminal: true, reason: "terminal" };
    }
  });
  assert.equal(options.probeOnly, false);
  assert.equal(options.taskId, TASK_ID);
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(code, 0);
  assert.equal(capture.lines.length, 1);
  assert.equal(JSON.parse(capture.lines[0]).status, "done");
  assert.equal(capture.signalSource.listenerCount("SIGINT"), 0);
  assert.equal(capture.signalSource.listenerCount("SIGTERM"), 0);
});

test("CLI accepts explicit unlimited waiting as the default behavior", async () => {
  const capture = outputCapture();
  let options;
  const code = await runWaitTaskCli(["--task-id", TASK_ID, "--wait-seconds", "unlimited"], {
    ...capture,
    wait: async (args) => {
      options = args;
      return { taskId: args.taskId, status: "done", taskStatus: "done", terminal: true, reason: "terminal" };
    }
  });
  assert.equal(options.probeOnly, false);
  assert.equal(code, 0);
  assert.equal(capture.lines.length, 1);
});

test("CLI refuses legacy finite wait budgets, diagnostics are separate from indefinite waiting",async()=>{
  const cap=outputCapture();
  assert.equal(await runWaitTaskCli(["--task-id",TASK_ID,"--wait-seconds","600"],{...cap,wait:()=>assert.fail("should not start")}),2);
  const probe=outputCapture();
  assert.equal(await runWaitTaskCli(["--task-id",TASK_ID,"--probe"],{...probe,wait:async options=>{
    assert.equal(options.probeOnly,true); return {status:"running",terminal:false,reason:"observed"};
  }}),3);
});

test("CLI SIGINT and SIGTERM interrupt only its local wait and emit once", async () => {
  for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    const capture = outputCapture();
    const time = new FakeTime();
    const promise = runWaitTaskCli(["--task-id", TASK_ID], {
      ...capture,
      wait: (args) => fakeWait(time, { ...args, probe: async () => observed("running") })
    });
    await flush();
    capture.signalSource.emit(signal);
    assert.equal(await promise, expected);
    assert.equal(capture.lines.length, 1);
    assert.equal(JSON.parse(capture.lines[0]).reason, "interrupted");
    assert.equal(time.pending.size, 0);
    assert.equal(capture.signalSource.listenerCount(signal), 0);
  }
});

test("CLI invalid arguments are JSON-only failures with no probing or raw input", async () => {
  for (const argv of [
    [], ["--task-id"], ["--task-id", "/secret/task"],
    ["--task-id", TASK_ID, "--wait-seconds", ""],
    ["--task-id", TASK_ID, "--wait-seconds", "-1"],
    ["--task-id", TASK_ID, "--wait-seconds", "Infinity"],
    ["--task-id", TASK_ID, "--wait-seconds", "0x10"],
    ["--task-id", TASK_ID, "--wait-seconds", "9999999999999"],
    ["--task-id", TASK_ID, "--state-dir", ""],
    ["--task-id", TASK_ID, "--unknown", "/secret/path"],
    ["--task-id", TASK_ID, "extra"]
  ]) {
    const capture = outputCapture();
    let called = false;
    const code = await runWaitTaskCli(argv, { ...capture, wait: async () => { called = true; } });
    assert.equal(code, 2, JSON.stringify(argv));
    assert.equal(called, false);
    assert.equal(capture.lines.length, 1);
    assert.equal(JSON.parse(capture.lines[0]).reason, "invalid_arguments");
    assert.doesNotMatch(capture.lines[0], /secret/);
  }
});

test("CLI help documents indefinite waiting and exit semantics in one JSON line", async () => {
  const capture = outputCapture();
  assert.equal(await runWaitTaskCli(["--help"], capture), 0);
  assert.equal(capture.lines.length, 1);
  const result = JSON.parse(capture.lines[0]);
  assert.equal(result.unlimitedByDefault,true);
  assert.match(result.waitPolicy,/无限期等待/);
  assert.ok(!("waitExpired" in result.exitCodes));
});

test("CLI real entry point reads local fixtures and writes exactly one summary", async (t) => {
  const fx = await fixture(t);
  await fx.write({ status: "done", prompt: "SECRET_PROMPT", result_path: "/secret/result.md" });
  const child = spawnSync(process.execPath, [CLI_PATH, "--task-id", TASK_ID, "--wait-seconds", "0", "--state-dir", fx.stateDir], {
    cwd: os.tmpdir(), encoding: "utf8", timeout: 5000
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  assert.equal(child.stdout.trim().split("\n").length, 1);
  const result = JSON.parse(child.stdout);
  assert.equal(result.taskId, TASK_ID);
  assert.equal(result.status, "done");
  assert.equal(result.reason, "terminal");
  assert.equal(result.checks, 1);
  assert.doesNotMatch(child.stdout, /SECRET|secret|result_path/);
});

test("CLI real entry point retains running status at diagnostic probe", async (t) => {
  const fx = await fixture(t);
  await fx.write();
  const child = spawnSync(process.execPath, [CLI_PATH, "--task-id", TASK_ID, "--wait-seconds", "0", "--state-dir", fx.stateDir], {
    cwd: os.tmpdir(), encoding: "utf8", timeout: 5000
  });
  assert.ifError(child.error);
  assert.equal(child.status, 3, child.stderr);
  assert.equal(child.stderr, "");
  assert.equal(child.stdout.trim().split("\n").length, 1);
  assert.equal(JSON.parse(child.stdout).status, "running");
  assert.equal(JSON.parse(child.stdout).reason, "observed");
});
