import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { encodeAccountConfigAlias, parseAccountConfigAlias, readActiveAccountAlias } from "../lib/account-config.mjs";
import {
  readAccountState,
  resetPoolForAccountChange,
  syncAccount
} from "../lib/account.mjs";

async function tmpRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-acct-"));
  const stateDir = path.join(root, "state");
  const dataDir = path.join(root, "plugin-data");
  const home = path.join(root, "home");
  const ws = path.join(root, "ws");
  const other = path.join(root, "other");
  await fs.mkdir(path.join(stateDir, "tasks"), { recursive: true });
  await fs.mkdir(path.join(home, "Library", "Application Support", "com.google.GeminiMacOS"), { recursive: true });
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  return { root, stateDir, dataDir, home, ws, other };
}

async function writePool(stateDir, conversations) {
  await fs.writeFile(path.join(stateDir, "conv_pool.json"), JSON.stringify({ conversations }, null, 2));
}

async function writeAccountConfig(home, alias) {
  const file = path.join(home, "Library", "Application Support", "com.google.GeminiMacOS", "account_config");
  await fs.writeFile(file, encodeAccountConfigAlias(alias));
  return file;
}

test("account_config protobuf: field 4 alias round-trips; garbage yields null", async () => {
  assert.equal(parseAccountConfigAlias(encodeAccountConfigAlias("user2")), "user2");
  assert.equal(parseAccountConfigAlias(Buffer.from([0x08, 0x01])), null, "no field 4");
  assert.equal(parseAccountConfigAlias(Buffer.from("not a protobuf")), null);

  const s = await tmpRoot();
  try {
    const file = await writeAccountConfig(s.home, "user3");
    assert.equal(await readActiveAccountAlias({ home: s.home, env: {} }), "user3");
    assert.equal(await readActiveAccountAlias({ home: s.home, env: {} }), "user3");
    assert.equal(await readActiveAccountAlias({ home: s.home, env: { GEMINI_APP_RUN_ACCOUNT_CONFIG: file } }), "user3");
    assert.equal(await readActiveAccountAlias({ home: path.join(s.root, "nope"), env: {} }), null);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("resetPoolForAccountChange backs up the pool, removes idle entries, keeps busy ones", async () => {
  const s = await tmpRoot();
  try {
    await writePool(s.stateDir, {
      a: { status: "idle", busy_pid: 0, mount_dir: s.ws },
      b: { status: "idle", busy_pid: 0, mount_dir: s.other },
      c: { status: "busy", busy_pid: 4242, mount_dir: s.ws }
    });
    const res = await resetPoolForAccountChange({ dataDir: s.dataDir, stateDir: s.stateDir, isPidAlive: (pid) => pid === 4242, now: () => 1700000000000 });
    assert.equal(res.reset, true);
    assert.equal(res.removed, 2);
    assert.equal(res.kept, 1);
    const pool = JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8"));
    assert.deepEqual(Object.keys(pool.conversations), ["c"]);
    const backups = (await fs.readdir(s.dataDir)).filter((n) => n.startsWith("pool-backup-"));
    assert.equal(backups.length, 1);

    // onlyWorkspaces scoped reset leaves other workspaces alone.
    await writePool(s.stateDir, {
      a: { status: "idle", busy_pid: 0, mount_dir: s.ws },
      b: { status: "idle", busy_pid: 0, mount_dir: s.other }
    });
    const scoped = await resetPoolForAccountChange({ dataDir: s.dataDir, stateDir: s.stateDir, onlyWorkspaces: [s.ws], isPidAlive: () => false });
    assert.equal(scoped.removed, 1);
    const pool2 = JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8"));
    assert.deepEqual(Object.keys(pool2.conversations), ["b"]);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("syncAccount: first run records the alias; a later change resets the pool and prepares", async () => {
  const s = await tmpRoot();
  try {
    await writeAccountConfig(s.home, "user1");
    await writePool(s.stateDir, { a: { status: "idle", busy_pid: 0, mount_dir: s.ws } });
    const calls = [];
    const prepare = async (opts) => {
      calls.push(opts);
      return { action: "stub" };
    };
    const first = await syncAccount({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, env: {}, prepare, now: () => 1000 });
    assert.equal(first.alias, "user1");
    assert.equal(first.previousAlias, null);
    assert.equal(first.changed, false);
    assert.equal(first.poolReset.reset, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].workspaces, [s.ws]);
    assert.equal((await readAccountState(s.dataDir)).alias, "user1");

    // Same account again: no reset, still prepares (auto-prepare decides if needed).
    const same = await syncAccount({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, env: {}, prepare, now: () => 2000 });
    assert.equal(same.changed, false);
    assert.equal(same.poolReset.reset, false);
    assert.equal(calls.length, 2);

    // Account switched → stale pool cleared and prepare triggered.
    await writeAccountConfig(s.home, "user2");
    const changed = await syncAccount({ dataDir: s.dataDir, stateDir: s.stateDir, workspaces: [s.ws], home: s.home, env: {}, prepare, now: () => 3000 });
    assert.equal(changed.alias, "user2");
    assert.equal(changed.previousAlias, "user1");
    assert.equal(changed.changed, true);
    assert.equal(changed.poolReset.reset, true);
    assert.equal(changed.poolReset.removed, 1);
    assert.equal(calls.length, 3);
    const st = await readAccountState(s.dataDir);
    assert.equal(st.alias, "user2");
    assert.equal(st.previousAlias, "user1");
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("syncAccount forceReset only clears the given workspaces", async () => {
  const s = await tmpRoot();
  try {
    await writePool(s.stateDir, {
      a: { status: "idle", busy_pid: 0, mount_dir: s.ws },
      b: { status: "idle", busy_pid: 0, mount_dir: s.other }
    });
    const res = await syncAccount({
      dataDir: s.dataDir,
      stateDir: s.stateDir,
      workspaces: [],
      home: s.home,
      env: {},
      forceReset: true,
      onlyWorkspaces: [s.ws],
      prepare: async () => ({ action: "stub" }),
      aliasOverride: null
    });
    assert.equal(res.changed, false);
    assert.equal(res.poolReset.removed, 1);
    const pool = JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8"));
    assert.deepEqual(Object.keys(pool.conversations), ["b"]);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});
