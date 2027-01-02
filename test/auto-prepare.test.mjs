import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";

function spawnedChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  queueMicrotask(() => child.emit("spawn"));
  return child;
}
import {
  AUTO_PREPARE_COOLDOWN_MS,
  AUTO_PREPARE_STATE_FILE,
  findWorkspaceNeedingSlot,
  maybeAutoPrepare
} from "../lib/auto-prepare.mjs";

async function setup({ pool }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-auto-"));
  const stateDir = path.join(root, "state");
  const dataDir = path.join(root, "plugin-data");
  const home = path.join(root, "home");
  const ws = path.join(root, "workspace");
  const other = path.join(root, "other-ws");
  await fs.mkdir(path.join(stateDir, "tasks"), { recursive: true });
  await fs.mkdir(path.join(home, ".local", "bin"), { recursive: true });
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  if (pool) await fs.writeFile(path.join(stateDir, "conv_pool.json"), JSON.stringify(pool));
  return { root, stateDir, dataDir, home, ws, other };
}

test("cooldown replacement and log opening cannot follow file symlinks", async (t) => {
  const s = await setup({ pool: { conversations: {} } });
  t.after(() => fs.rm(s.root, { recursive: true, force: true }));
  await fs.mkdir(s.dataDir);
  await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const victim = path.join(s.root, "unrelated.txt");
  await fs.writeFile(victim, "preserve original bytes");
  const statePath = path.join(s.dataDir, AUTO_PREPARE_STATE_FILE);
  await fs.symlink(victim, statePath);
  const options = { ...s, workspaces: [s.ws], spawnFn: spawnedChild };
  assert.equal((await maybeAutoPrepare(options)).action, "spawned");
  assert.equal(await fs.readFile(victim, "utf8"), "preserve original bytes");
  assert.ok(!(await fs.lstat(statePath)).isSymbolicLink());
  await fs.unlink(statePath);
  const logPath = path.join(s.dataDir, "auto-prepare.log");
  await fs.unlink(logPath);
  await fs.symlink(victim, logPath);
  let spawned = false;
  const result = await maybeAutoPrepare({ ...options, spawnFn: () => { spawned = true; return spawnedChild(); } });
  assert.equal(result.action, "error");
  assert.equal(spawned, false);
  assert.equal(await fs.readFile(victim, "utf8"), "preserve original bytes");
});

test("cooldown state prunes expired entries and retains at most 64 recent workspaces", async (t) => {
  const s = await setup({ pool: { conversations: {} } });
  t.after(() => fs.rm(s.root, { recursive: true, force: true }));
  await fs.mkdir(s.dataDir);
  await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const statePath = path.join(s.dataDir, AUTO_PREPARE_STATE_FILE);
  const state = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`/tmp/recent-${i}`, 999999 - i]));
  state["/tmp/expired"] = 1;
  await fs.writeFile(statePath, JSON.stringify(state));
  assert.equal((await maybeAutoPrepare({ ...s, workspaces: [s.ws], now: () => 1000000, spawnFn: spawnedChild })).action, "spawned");
  const saved = JSON.parse(await fs.readFile(statePath, "utf8"));
  assert.equal(Object.keys(saved).length, 64);
  assert.equal(saved[s.ws], 1000000);
  assert.equal(Object.hasOwn(saved, "/tmp/expired"), false);
});

test("findWorkspaceNeedingSlot returns the first workspace without an idle slot", async () => {
  const s = await setup({
    pool: { conversations: { a: { status: "idle", busy_pid: 0, mount_dir: "PLACEHOLDER" } } }
  });
  try {
    const poolPath = path.join(s.stateDir, "conv_pool.json");
    await fs.writeFile(
      poolPath,
      JSON.stringify({ conversations: { a: { status: "idle", busy_pid: 0, mount_dir: s.ws }, b: { status: "busy", busy_pid: 9, mount_dir: s.other } } })
    );
    // Explicit liveness stub: the fixture's busy_pid 9 is a *stale* lease, so
    // the behaviour must not depend on whether PID 9 happens to exist (Linux
    // CI runners have a live PID 9, macOS does not).
    const opts = { stateDir: s.stateDir, isPidAlive: () => false };
    assert.equal(await findWorkspaceNeedingSlot({ ...opts, workspaces: [s.ws] }), null);
    assert.equal(await findWorkspaceNeedingSlot({ ...opts, workspaces: [s.ws, s.other] }), s.other);
    assert.equal(await findWorkspaceNeedingSlot({ ...opts, workspaces: [s.other] }), s.other);
    // Parent workspace matches the slot in its child directory.
    assert.equal(await findWorkspaceNeedingSlot({ ...opts, workspaces: [s.root] }), null);
    // A live busy lease means "wait for the in-flight task", not "spawn another".
    assert.equal(await findWorkspaceNeedingSlot({ stateDir: s.stateDir, workspaces: [s.other], isPidAlive: () => true }), null);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("maybeAutoPrepare spawns prepare-pool once, then respects the cooldown", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    // Stub CLI in the fake home so isExecutableFile passes; spawn is stubbed.
    const cli = path.join(s.home, ".local", "bin", "gemini-app-run");
    await fs.writeFile(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const calls = [];
    const spawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return spawnedChild();
    };
    let now = 1_000_000;
    const first = await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, spawnFn, now: () => now });
    assert.equal(first.action, "spawned");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["prepare-pool", "--dir", s.ws, "--count", "1"]);
    assert.equal(calls[0].opts.detached, true);
    const state = JSON.parse(await fs.readFile(path.join(s.dataDir, AUTO_PREPARE_STATE_FILE), "utf8"));
    assert.equal(state[s.ws], now);
    const log = await fs.readFile(path.join(s.dataDir, "auto-prepare.log"), "utf8");
    assert.ok(log.includes("auto prepare-pool --dir"));

    now += 1000;
    const second = await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, spawnFn, now: () => now });
    assert.equal(second.action, "cooldown");
    assert.equal(calls.length, 1);

    now += AUTO_PREPARE_COOLDOWN_MS;
    const third = await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, spawnFn, now: () => now });
    assert.equal(third.action, "spawned");
    assert.equal(calls.length, 2);

    let attempted = 0;
    const failedSpawn = await maybeAutoPrepare({
      dataDir: path.join(s.root, "failed-spawn"),
      stateDir: s.stateDir,
      workspaces: [s.other],
      home: s.home,
      now: () => now,
      spawnFn: () => {
        attempted += 1;
        throw new Error("spawn rejected");
      }
    });
    assert.equal(failedSpawn.action, "error");
    assert.equal(attempted, 1);
    const retry = await maybeAutoPrepare({
      dataDir: path.join(s.root, "failed-spawn"),
      stateDir: s.stateDir,
      workspaces: [s.other],
      home: s.home,
      now: () => now,
      spawnFn
    });
    assert.equal(retry.action, "spawned", "a failed process creation must not record cooldown");
    assert.equal(calls.length, 3);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("maybeAutoPrepare reports no_need and missing CLI without spawning", async () => {
  const s = await setup({ pool: { conversations: { a: { status: "idle", busy_pid: 0, mount_dir: "PLACEHOLDER" } } } });
  try {
    const poolPath = path.join(s.stateDir, "conv_pool.json");
    await fs.writeFile(poolPath, JSON.stringify({ conversations: { a: { status: "idle", busy_pid: 0, mount_dir: s.ws } } }));
    let spawned = 0;
    const spawnFn = () => {
      spawned += 1;
      return { unref() {} };
    };
    assert.equal((await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, spawnFn })).action, "no_need");
    assert.equal((await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.other], home: s.home, spawnFn })).action, "error");
    assert.equal(spawned, 0);
    assert.deepEqual(await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [], home: s.home, spawnFn }), { action: "no_need" });
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("auto prepare follows symlinked workspaces and refuses missing directories", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    const link = path.join(s.root, "old-name");
    await fs.symlink(s.ws, link);
    // An idle slot living at the real path satisfies a workspace addressed via a symlink.
    await fs.writeFile(
      path.join(s.stateDir, "conv_pool.json"),
      JSON.stringify({ conversations: { a: { status: "idle", busy_pid: 0, mount_dir: s.ws } } })
    );
    assert.equal(await findWorkspaceNeedingSlot({ stateDir: s.stateDir, workspaces: [link] }), null);

    let spawned = 0;
    const spawnFn = () => {
      spawned += 1;
      return { unref() {} };
    };
    const missing = path.join(s.root, "does-not-exist");
    const res = await maybeAutoPrepare({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [missing], home: s.home, spawnFn });
    assert.deepEqual(res, { action: "error", detail: "dir_not_found" });
    assert.equal(spawned, 0);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("findWorkspaceNeedingSlot treats reserved, failed-last and busy slots as unavailable", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    const now = 1_800_000_000_000;
    const write = async (convs) => fs.writeFile(path.join(s.stateDir, "conv_pool.json"), JSON.stringify({ conversations: convs }));
    await write({ a: { status: "idle", busy_pid: 0, mount_dir: s.ws, last_done: true, last_outcome: "done", reserved_until: now / 1000 + 3600 } });
    assert.equal(await findWorkspaceNeedingSlot({ stateDir: s.stateDir, workspaces: [s.ws], now: () => now }), s.ws);
    await write({ a: { status: "idle", busy_pid: 0, mount_dir: s.ws, last_done: true, last_outcome: "done", reserved_until: now / 1000 - 1 } });
    assert.equal(await findWorkspaceNeedingSlot({ stateDir: s.stateDir, workspaces: [s.ws], now: () => now }), null);
    await write({ a: { status: "idle", busy_pid: 0, mount_dir: s.ws, last_done: false, last_outcome: "failed" } });
    assert.equal(await findWorkspaceNeedingSlot({ stateDir: s.stateDir, workspaces: [s.ws], now: () => now }), s.ws);
    await write({ a: { status: "busy", busy_pid: 4242, mount_dir: s.ws } });
    assert.equal(await findWorkspaceNeedingSlot({ stateDir: s.stateDir, workspaces: [s.ws], now: () => now, isPidAlive: (pid) => pid === 4242 }), null);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("auto prepare observes asynchronous startup errors, leaves cooldown unchanged, and permits retry", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.mkdir(s.dataDir, { recursive: true });
    const statePath = path.join(s.dataDir, AUTO_PREPARE_STATE_FILE);
    const prior = JSON.stringify({ [s.other]: 1_000_000 });
    await fs.writeFile(statePath, prior);
    const opts = { ...s, workspaces: [s.ws], now: () => 1_000_000 };
    let child;
    const failed = await maybeAutoPrepare({ ...opts, spawnFn: () => {
      child = new EventEmitter();
      child.unref = () => assert.fail("failed child must not be detached as a successful spawn");
      setImmediate(() => child.emit("error", new Error("ENOENT")));
      return child;
    } });
    assert.deepEqual(failed, { action: "error", detail: "spawn_failed" });
    assert.equal(await fs.readFile(statePath, "utf8"), prior);
    assert.doesNotThrow(() => child.emit("error", new Error("late startup error")));
    const retry = await maybeAutoPrepare({ ...opts, spawnFn: spawnedChild });
    assert.equal(retry.action, "spawned");
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("auto prepare waits only for spawn and handles errors after returning", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    let child;
    let detached = false;
    const res = await maybeAutoPrepare({ ...s, workspaces: [s.ws], spawnFn: () => {
      child = spawnedChild();
      child.unref = () => { detached = true; };
      return child;
    } });
    assert.equal(res.action, "spawned");
    assert.equal(detached, true);
    // No exit/close event is emitted by this child.
    assert.doesNotThrow(() => child.emit("error", new Error("late child error")));
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("auto prepare captures a real operating-system spawn error without recording cooldown", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    // Executable exists, but its interpreter does not. Node reports this through
    // ChildProcess 'error', after spawn() has returned.
    await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/missing-gdp-interpreter\n", { mode: 0o755 });
    assert.deepEqual(await maybeAutoPrepare({ ...s, workspaces: [s.ws], env: {} }), { action: "error", detail: "spawn_failed" });
    await assert.rejects(fs.stat(path.join(s.dataDir, AUTO_PREPARE_STATE_FILE)), { code: "ENOENT" });
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("concurrent auto prepare calls create one child and retain cooldown for distinct workspaces", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    let spawned = 0;
    const opts = { ...s, workspaces: [s.ws], now: () => 1000, spawnFn: () => { spawned++; return spawnedChild(); } };
    const results = await Promise.all(Array.from({ length: 8 }, () => maybeAutoPrepare(opts)));
    assert.ok(results.every((res) => ["spawned", "busy", "cooldown"].includes(res.action)));
    if (!results.some((res) => res.action === "spawned")) results.push(await maybeAutoPrepare(opts));
    assert.equal(results.filter((res) => res.action === "spawned").length, 1);
    assert.equal(spawned, 1);
    assert.equal((await maybeAutoPrepare({ ...opts, workspaces: [s.ws, s.other] })).action, "spawned");
    assert.equal(spawned, 2);
    const state = JSON.parse(await fs.readFile(path.join(s.dataDir, AUTO_PREPARE_STATE_FILE), "utf8"));
    assert.equal(state[s.ws], 1000);
    assert.equal(state[s.other], 1000);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("separate Node processes avoid duplicate auto prepare spawns", { timeout: 10000 }, async () => {
  const s = await setup({ pool: { conversations: {} } });
  const children = [];
  try {
    await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const moduleUrl = new URL("../lib/auto-prepare.mjs", import.meta.url).href;
    const marker = path.join(s.root, "spawn-count");
    const code = `
      import { maybeAutoPrepare } from ${JSON.stringify(moduleUrl)};
      import fs from 'node:fs/promises';
      import { EventEmitter } from 'node:events';
      const options = ${JSON.stringify({ ...s, workspaces: [s.ws] })};
      process.send('ready');
      process.once('message', async () => {
        const result = await maybeAutoPrepare({ ...options, now: () => 1000000, spawnFn: () => {
          const child = new EventEmitter();
          child.unref = () => {};
          void fs.appendFile(${JSON.stringify(marker)}, 'spawn\\n').then(() => child.emit('spawn'));
          return child;
        }});
        process.send(result);
        process.disconnect();
      });
    `;
    const ready = [];
    const finished = [];
    for (let i = 0; i < 6; i++) {
      const child = spawn(process.execPath, ["--input-type=module", "--eval", code], { cwd: s.root, env: { ...process.env, HOME: s.home, GEMINI_APP_RUN_STATE_DIR: s.stateDir, PLUGIN_DATA: s.dataDir }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
      children.push(child);
      ready.push(new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); }));
      finished.push(new Promise((resolve, reject) => {
        let result;
        let stderr = "";
        child.stderr.on("data", (data) => { stderr += data; });
        child.on("message", (message) => { if (message !== "ready") result = message; });
        child.once("error", reject);
        child.once("exit", (code) => code === 0 ? resolve(result) : reject(new Error(stderr || `child exit ${code}`)));
      }));
    }
    await Promise.all(ready);
    for (const child of children) child.send("go");
    const results = await Promise.all(finished);
    assert.ok(results.every((res) => ["spawned", "busy", "cooldown"].includes(res.action)), JSON.stringify(results));
    // Contenders may all yield while another participant is choosing. A later
    // hook must then acquire the lock and make the single preparation attempt.
    if (!results.some((res) => res.action === "spawned")) {
      results.push(await maybeAutoPrepare({ ...s, workspaces: [s.ws], now: () => 1000000, spawnFn: () => {
        const child = new EventEmitter();
        child.unref = () => {};
        void fs.appendFile(marker, "spawn\n").then(() => child.emit("spawn"));
        return child;
      } }));
    }
    assert.equal(results.filter((res) => res.action === "spawned").length, 1);
    assert.equal(await fs.readFile(marker, "utf8"), "spawn\n");
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("auto prepare discloses a cooldown persistence failure after successful startup", async () => {
  const s = await setup({ pool: { conversations: {} } });
  try {
    await fs.writeFile(path.join(s.home, ".local", "bin", "gemini-app-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const statePath = path.join(s.dataDir, AUTO_PREPARE_STATE_FILE);
    await fs.mkdir(statePath, { recursive: true });
    const res = await maybeAutoPrepare({ ...s, workspaces: [s.ws], spawnFn: spawnedChild });
    assert.deepEqual(res, { action: "error", detail: "cooldown_write_failed", spawned: true, workspace: path.basename(s.ws) });
    assert.ok((await fs.stat(statePath)).isDirectory());
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});
