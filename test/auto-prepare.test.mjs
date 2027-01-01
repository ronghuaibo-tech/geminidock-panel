import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
      return { unref() {}, pid: 1 };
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
