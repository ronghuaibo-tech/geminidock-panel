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

test("resetPoolForAccountChange preserves unknown pool metadata and never mutates when backup fails", async () => {
  const s = await tmpRoot();
  try {
    const original = {
      version: 7,
      otherMetadata: { retained: true },
      conversations: {
        target: { status: "idle", busy_pid: 0, mount_dir: s.ws, custom: "preserve" },
        outside: { status: "idle", busy_pid: 0, mount_dir: s.other },
        liveBusy: { status: "busy", busy_pid: 4242, mount_dir: s.ws }
      }
    };
    await fs.writeFile(path.join(s.stateDir, "conv_pool.json"), JSON.stringify(original));
    await fs.mkdir(s.dataDir, { recursive: true });
    await fs.rm(s.dataDir, { recursive: true });
    await fs.writeFile(s.dataDir, "not a directory");

    const failed = await resetPoolForAccountChange({
      dataDir: s.dataDir,
      stateDir: s.stateDir,
      onlyWorkspaces: [s.ws],
      now: () => 1700000000000,
      isPidAlive: (pid) => pid === 4242
    });
    assert.equal(failed.reset, false);
    assert.equal(failed.reason, "backup_failed");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8")), original);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("syncAccount rejects a force reset without an explicit workspace scope", async () => {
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
      prepare: async () => ({ action: "stub" }),
      aliasOverride: null
    });
    assert.equal(res.poolReset.reset, false);
    assert.equal(res.poolReset.reason, "workspace_required");
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8")).conversations), ["a", "b"]);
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

for (const reason of ["backup_failed", "pool_write_failed", "pool_corrupt", "pool_invalid", "pool_unreadable", "pool_changed"]) {
  test(`syncAccount stops before prepare and retains the previous alias on ${reason}`, async (t) => {
    const s = await tmpRoot();
    try {
      await fs.mkdir(s.dataDir, { recursive: true });
      await fs.writeFile(path.join(s.dataDir, "account-state.json"), JSON.stringify({ alias: "old" }));
      await writePool(s.stateDir, { old: { status: "idle", mount_dir: s.ws } });
      const poolPath = path.join(s.stateDir, "conv_pool.json");
      const original = await fs.readFile(poolPath, "utf8");
      let externalPool;
      if (reason === "pool_corrupt") await fs.writeFile(poolPath, "{broken");
      if (reason === "pool_invalid") await fs.writeFile(poolPath, JSON.stringify({ conversations: [] }));
      if (reason === "pool_unreadable") {
        await fs.unlink(poolPath);
        await fs.mkdir(poolPath);
      }
      if (reason === "backup_failed") {
        const open = fs.open;
        t.mock.method(fs, "open", async (file, ...args) => {
          if (String(file).startsWith(path.join(s.dataDir, "pool-backup-"))) throw new Error("backup refused");
          return open(file, ...args);
        });
      }
      if (reason === "pool_write_failed") {
        const rename = fs.rename;
        t.mock.method(fs, "rename", async (from, to) => {
          if (to === poolPath) throw new Error("pool rename refused");
          return rename(from, to);
        });
      }
      if (reason === "pool_changed") {
        const writeFile = fs.writeFile;
        externalPool = JSON.stringify({ conversations: { external: { status: "busy", busy_pid: 4242, mount_dir: s.ws } } });
        t.mock.method(fs, "writeFile", async (file, ...args) => {
          const result = await writeFile(file, ...args);
          if (path.basename(String(file)).startsWith(".conv_pool.json.")) await writeFile(poolPath, externalPool);
          return result;
        });
      }
      let prepares = 0;
      const res = await syncAccount({ ...s, aliasOverride: "new", workspaces: [s.ws], prepare: async () => { prepares++; } });
      assert.equal(res.ok, false);
      assert.equal(res.error, reason);
      assert.equal(res.poolReset.reason, reason);
      assert.equal(res.prepared, null);
      assert.equal(prepares, 0);
      assert.equal((await readAccountState(s.dataDir)).alias, "old");
      if (["backup_failed", "pool_write_failed"].includes(reason)) assert.equal(await fs.readFile(poolPath, "utf8"), original);
      if (reason === "pool_changed") assert.equal(await fs.readFile(poolPath, "utf8"), externalPool);
    } finally {
      t.mock.restoreAll();
      await fs.rm(s.root, { recursive: true, force: true });
    }
  });
}

test("syncAccount returns account-state write failures and retries before preparing", async (t) => {
  const s = await tmpRoot();
  try {
    await fs.mkdir(s.dataDir, { recursive: true });
    const statePath = path.join(s.dataDir, "account-state.json");
    await fs.writeFile(statePath, JSON.stringify({ alias: "old" }));
    await writePool(s.stateDir, { a: { status: "idle", mount_dir: s.ws } });
    const rename = fs.rename;
    const failure = t.mock.method(fs, "rename", async (from, to) => {
      if (to === statePath) throw new Error("state rename refused");
      return rename(from, to);
    });
    let prepares = 0;
    const opts = { ...s, aliasOverride: "new", workspaces: [s.ws], prepare: async () => { prepares++; return { action: "spawned" }; } };
    const failed = await syncAccount(opts);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "account_state_write_failed");
    assert.equal(failed.poolReset.reset, true);
    assert.equal(prepares, 0);
    assert.equal((await readAccountState(s.dataDir)).alias, "old");
    failure.mock.restore();
    const retry = await syncAccount(opts);
    assert.equal(retry.ok, true);
    assert.equal(retry.changed, true);
    assert.equal(prepares, 1);
    assert.equal((await readAccountState(s.dataDir)).alias, "new");
  } finally {
    t.mock.restoreAll();
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("syncAccount records a first alias and permits an account switch without an existing pool", async () => {
  const s = await tmpRoot();
  try {
    let prepares = 0;
    const opts = { ...s, workspaces: [s.ws], prepare: async () => { prepares++; return { action: "stub" }; } };
    assert.equal((await syncAccount({ ...opts, aliasOverride: "old" })).ok, true);
    const res = await syncAccount({ ...opts, aliasOverride: "new" });
    assert.equal(res.ok, true);
    assert.equal(res.poolReset.reason, "no_pool");
    assert.equal(prepares, 2);
    assert.equal((await readAccountState(s.dataDir)).alias, "new");
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("manual rebuild still requires a workspace when the account changed", async () => {
  const s = await tmpRoot();
  try {
    await fs.mkdir(s.dataDir, { recursive: true });
    await fs.writeFile(path.join(s.dataDir, "account-state.json"), JSON.stringify({ alias: "old" }));
    await writePool(s.stateDir, { a: { status: "idle", mount_dir: s.ws } });
    let prepares = 0;
    const res = await syncAccount({ ...s, aliasOverride: "new", forceReset: true, onlyWorkspaces: [null, " "], workspaces: [s.ws], prepare: async () => { prepares++; } });
    assert.equal(res.error, "workspace_required");
    assert.equal(prepares, 0);
    assert.equal((await readAccountState(s.dataDir)).alias, "old");
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8")).conversations), ["a"]);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("backup name collisions preserve an existing backup and the pool", async () => {
  const s = await tmpRoot();
  try {
    await writePool(s.stateDir, { a: { status: "idle", mount_dir: s.ws } });
    const opts = { ...s, now: () => 1700000000000, backupToken: "fixed" };
    const first = await resetPoolForAccountChange(opts);
    const backupPath = path.join(s.dataDir, first.backup);
    const originalBackup = await fs.readFile(backupPath, "utf8");
    await writePool(s.stateDir, { b: { status: "idle", mount_dir: s.other } });
    const originalPool = await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8");
    const collision = await resetPoolForAccountChange(opts);
    assert.equal(collision.reason, "backup_failed");
    assert.equal(await fs.readFile(backupPath, "utf8"), originalBackup);
    assert.equal(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8"), originalPool);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("concurrent syncAccount calls remain serialized and perform only one account reset", async () => {
  const s = await tmpRoot();
  try {
    await fs.mkdir(s.dataDir, { recursive: true });
    await fs.writeFile(path.join(s.dataDir, "account-state.json"), JSON.stringify({ alias: "old" }));
    await writePool(s.stateDir, { a: { status: "idle", mount_dir: s.ws }, live: { status: "busy", busy_pid: 4242, mount_dir: s.other } });
    let active = 0;
    let maximum = 0;
    const opts = { ...s, aliasOverride: "new", workspaces: [s.ws], isPidAlive: () => true, prepare: async () => {
      maximum = Math.max(maximum, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { action: "stub" };
    } };
    const results = await Promise.all(Array.from({ length: 6 }, () => syncAccount(opts)));
    assert.equal(maximum, 1);
    assert.ok(results.every((res) => res.ok));
    assert.equal(results.filter((res) => res.changed).length, 1);
    assert.equal(results.filter((res) => res.poolReset.reset).length, 1);
    assert.equal((await fs.readdir(s.dataDir)).filter((name) => name.startsWith("pool-backup-")).length, 1);
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8")).conversations), ["live"]);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("first alias write failure is returned before preparing and is recoverable", async () => {
  const s = await tmpRoot();
  try {
    const statePath = path.join(s.dataDir, "account-state.json");
    await fs.mkdir(statePath, { recursive: true });
    let prepares = 0;
    const opts = { ...s, workspaces: [s.ws], aliasOverride: "first", prepare: async () => { prepares++; return { action: "stub" }; } };
    const failed = await syncAccount(opts);
    assert.equal(failed.error, "account_state_write_failed");
    assert.equal(failed.changed, false);
    assert.equal(prepares, 0);
    await fs.rmdir(statePath);
    assert.equal((await syncAccount(opts)).ok, true);
    assert.equal((await readAccountState(s.dataDir)).alias, "first");
    assert.equal(prepares, 1);
  } finally {
    await fs.rm(s.root, { recursive: true, force: true });
  }
});

test("backup failure after creation removes only this attempt's partial backup", async (t) => {
  const s = await tmpRoot();
  try {
    await writePool(s.stateDir, { a: { status: "idle", mount_dir: s.ws } });
    const original = await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8");
    const open = fs.open;
    t.mock.method(fs, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (String(file).startsWith(path.join(s.dataDir, "pool-backup-"))) {
        t.mock.method(handle, "sync", async () => { throw new Error("backup sync failed"); });
      }
      return handle;
    });
    const res = await resetPoolForAccountChange({ ...s, backupToken: "partial" });
    assert.equal(res.reason, "backup_failed");
    assert.deepEqual(await fs.readdir(s.dataDir), []);
    assert.equal(await fs.readFile(path.join(s.stateDir, "conv_pool.json"), "utf8"), original);
  } finally {
    t.mock.restoreAll();
    await fs.rm(s.root, { recursive: true, force: true });
  }
});
