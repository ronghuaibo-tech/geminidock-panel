import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { withProcessLock } from "../lib/process-lock.mjs";
import { syncAccount } from "../lib/account.mjs";

const lockUrl = new URL("../lib/process-lock.mjs", import.meta.url).href;
const accountUrl = new URL("../lib/account.mjs", import.meta.url).href;

function worker(code, directory) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: directory,
    env: { ...process.env, HOME: directory, GEMINI_APP_RUN_STATE_DIR: path.join(directory, "state"), PLUGIN_DATA: directory },
    stdio: ["ignore", "ignore", "pipe", "ipc"]
  });
  let output;
  let stderr = "";
  let readyResolve;
  let enteredResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  child.stderr.on("data", (data) => { stderr += data; });
  child.on("message", (message) => {
    if (message === "ready") readyResolve();
    else if (message === "entered") enteredResolve();
    else output = message;
  });
  const result = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(output) : reject(new Error(stderr || `worker exit ${code}`)));
  });
  return { child, ready, entered, result };
}

test("process lock excludes concurrent Node processes and supports quick retries", { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-lock-"));
  const workers = [];
  try {
    const code = `
      import { withProcessLock } from ${JSON.stringify(lockUrl)};
      import fs from 'node:fs/promises';
      const root = ${JSON.stringify(root)};
      process.send('ready');
      process.once('message', async () => {
        let acquired = 0;
        let busy = 0;
        for (let i = 0; i < 20; i++) {
          const result = await withProcessLock(root, 'stress', async () => {
            const marker = await fs.open(root + '/exclusive', 'wx');
            await new Promise(resolve => setTimeout(resolve, 3));
            await marker.close();
            await fs.unlink(root + '/exclusive');
          });
          if (result.acquired) acquired++; else busy++;
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        process.send({ acquired, busy });
        process.disconnect();
      });
    `;
    for (let i = 0; i < 6; i++) workers.push(worker(code, root));
    await Promise.all(workers.map((entry) => entry.ready));
    for (const entry of workers) entry.child.send("go");
    const results = await Promise.all(workers.map((entry) => entry.result));
    assert.ok(results.reduce((sum, result) => sum + result.acquired, 0) > 0);
    assert.ok(results.reduce((sum, result) => sum + result.busy, 0) > 0);
    assert.deepEqual(await fs.readdir(path.join(root, ".stress.lock")), []);
    assert.equal((await withProcessLock(root, "stress", async () => "retry")).value, "retry");
  } finally {
    for (const entry of workers) if (entry.child.exitCode === null) entry.child.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("process lock reclaims dead PID rows and yields to a live choosing process", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-lock-dead-"));
  try {
    const dead = spawn(process.execPath, ["--eval", ""], { cwd: root, stdio: "ignore" });
    await once(dead, "exit");
    const directory = path.join(root, ".sample.lock");
    await fs.mkdir(directory);
    const stale = path.join(directory, `${dead.pid}-${"a".repeat(32)}`);
    await fs.symlink("choosing", stale);
    await fs.symlink("1", `${stale}.pending`);
    assert.equal((await withProcessLock(root, "sample", async () => "recovered")).value, "recovered");
    assert.deepEqual(await fs.readdir(directory), []);
    const live = path.join(directory, `${process.pid}-${"b".repeat(32)}`);
    await fs.symlink("choosing", live);
    const started = Date.now();
    assert.deepEqual(await withProcessLock(root, "sample", async () => assert.fail("live chooser owns the turn")), { acquired: false });
    assert.ok(Date.now() - started < 1000);
    assert.equal(await fs.readlink(live), "choosing");
    await fs.unlink(live);
    assert.equal((await withProcessLock(root, "sample", async () => "retried")).value, "retried");
    // An unreadable live row must remain a conservative busy result.
    await fs.writeFile(live, "unexpected regular file");
    assert.deepEqual(await withProcessLock(root, "sample", async () => assert.fail("unreadable live row")), { acquired: false });
    await fs.unlink(live);
    await assert.rejects(withProcessLock(root, "sample", async () => { throw new Error("callback failed"); }), /callback failed/);
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("account synchronization shares a cross-process lock and resets the account once", { timeout: 10000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-lock-account-"));
  const workers = [];
  try {
    const stateDir = path.join(root, "state");
    const dataDir = path.join(root, "data");
    const ws = path.join(root, "workspace");
    await fs.mkdir(stateDir);
    await fs.mkdir(dataDir);
    await fs.mkdir(ws);
    await fs.writeFile(path.join(dataDir, "account-state.json"), JSON.stringify({ alias: "old" }));
    await fs.writeFile(path.join(stateDir, "conv_pool.json"), JSON.stringify({ conversations: { old: { status: "idle", mount_dir: ws } } }));
    const options = { dataDir, stateDir, home: root, env: {}, workspaces: [ws], aliasOverride: "new" };
    const first = worker(`
      import { syncAccount } from ${JSON.stringify(accountUrl)};
      process.send('ready');
      process.once('message', async () => {
        const result = await syncAccount({ ...${JSON.stringify(options)}, prepare: async () => {
          process.send('entered');
          await new Promise(resolve => process.once('message', resolve));
          return { action: 'stub' };
        }});
        process.send(result);
        process.disconnect();
      });
    `, root);
    workers.push(first);
    await first.ready;
    first.child.send("go");
    await first.entered;
    const second = worker(`
      import { syncAccount } from ${JSON.stringify(accountUrl)};
      process.send('ready');
      process.once('message', async () => {
        const result = await syncAccount({ ...${JSON.stringify(options)}, prepare: async () => { throw new Error('must not prepare'); } });
        process.send(result);
        process.disconnect();
      });
    `, root);
    workers.push(second);
    await second.ready;
    second.child.send("go");
    const competing = await second.result;
    assert.equal(competing.error, "sync_busy");
    assert.equal(competing.retry, true);
    assert.equal(competing.prepared, null);
    first.child.send("release");
    const winner = await first.result;
    assert.equal(winner.ok, true);
    assert.equal(winner.poolReset.removed, 1);
    const retry = await syncAccount({ ...options, prepare: async () => ({ action: "stub" }) });
    assert.equal(retry.ok, true);
    assert.equal(retry.changed, false);
    assert.equal((await fs.readdir(dataDir)).filter((name) => name.startsWith("pool-backup-")).length, 1);
  } finally {
    for (const entry of workers) if (entry.child.exitCode === null) entry.child.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
});
