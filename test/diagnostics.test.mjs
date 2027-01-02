import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectIdentityAndPermissions, preparePoolSlot, sanitizeDiagnosticText } from "../lib/diagnostics.mjs";

async function stubCli(home, script) {
  const dir = path.join(home, ".local", "bin");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "gemini-app-run");
  await fs.writeFile(file, script, { mode: 0o755 });
  return file;
}

test("permission diagnostics do not report missing protected paths as hardened", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-perms-"));
  const stateDir = path.join(root, "missing-state");
  try {
    const result = await collectIdentityAndPermissions({ stateDir });
    assert.equal(result.hardeningSummary, "权限状态未知：未找到可检查的运行状态文件。");
    assert.ok(result.permissions.every((item) => item.hardened === null));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("preparePoolSlot validates the directory and CLI presence", async () => {
  assert.equal(sanitizeDiagnosticText("文件：/用户/项目「/临时/目录」"), "文件：<路径>「<路径>」");
  assert.equal(sanitizeDiagnosticText("槽位 1/1 https://example.invalid/a"), "槽位 1/1 https://example.invalid/a");
  assert.deepEqual(await preparePoolSlot({ dir: "relative/path" }), { ok: false, error: "invalid_dir" });
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-home-"));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-work-"));
  try {
    assert.deepEqual(await preparePoolSlot({ dir: "/definitely/not/here-gdp", home }), { ok: false, error: "dir_not_found" });
    assert.deepEqual(await preparePoolSlot({ dir: workDir, home }), { ok: false, error: "cli_not_found" });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test("preparePoolSlot runs prepare-pool --dir --count and strips absolute paths from output", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-home-"));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-work-"));
  try {
    const argsFile = path.join(home, "args.txt");
    await stubCli(
      home,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\necho "[gemini-app-run] 槽位 1/1 就绪：conv=sidebar.conversation.c_abc mount=/Users/secret/proj"\nexit 0\n`
    );
    const res = await preparePoolSlot({ dir: workDir, home, count: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.error, null);
    assert.ok(typeof res.elapsedMs === "number");
    assert.ok(res.summary.includes("槽位 1/1 就绪"));
    assert.ok(!res.summary.includes("/Users/secret"), "absolute paths are stripped");
    const args = (await fs.readFile(argsFile, "utf8")).trim().split("\n");
    assert.deepEqual(args, ["prepare-pool", "--dir", workDir, "--count", "1"]);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test("preparePoolSlot reports exit-13 failures and timeouts", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-home-"));
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-work-"));
  try {
    await stubCli(home, '#!/bin/sh\necho "预建槽位失败：没有辅助功能权限" >&2\nexit 13\n');
    const failed = await preparePoolSlot({ dir: workDir, home });
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "prepare_failed");
    assert.equal(failed.exitCode, 13);
    assert.ok(failed.summary.includes("预建槽位失败"));

    await stubCli(home, "#!/bin/sh\nsleep 5\nexit 0\n");
    const timedOut = await preparePoolSlot({ dir: workDir, home, timeoutMs: 200 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error, "timeout");
    assert.equal(timedOut.timedOut, true);

    await stubCli(home, "#!/bin/sh\nsleep 0.25\nexit 0\n");
    const unlimited = await preparePoolSlot({ dir: workDir, home, timeoutMs: 0 });
    assert.equal(unlimited.ok, true);
    assert.equal(unlimited.timedOut, false);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(workDir, { recursive: true, force: true });
  }
});
