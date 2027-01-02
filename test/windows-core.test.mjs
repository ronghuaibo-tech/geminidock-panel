import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reservationSeconds, checkAttention, prepare, register, verifyRegistration, sendOnce, original, finish, report, resume, receipt } from "../windows/core.mjs";
import { capabilities } from "../windows/self-check.mjs";
import { startDispatch } from "../windows/cli.mjs";
import { rpc } from "../windows/mcp.mjs";
import { windowsWaitCommand, buildWaitCommand } from "../lib/delegation-policy.mjs";
import { classifyCall } from "../lib/coordinator.mjs";
import { probeTask } from "../lib/task-waiter.mjs";
import { supportedWindows, processRunning, checkWindowsAcl, desktop, nativePowerShell } from "../lib/windows-native.mjs";

// Windows hosted runners may use a shared TEMP volume. Restrict just the
// newly-created test directory, not an existing user or system directory.
async function privateFixture(t, prefix) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  if (process.platform === "win32") {
    const { exe, args, env } = nativePowerShell(os.homedir(), process.env);
    const script = `
      $ErrorActionPreference = 'Stop'
      $who = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = [Security.AccessControl.DirectorySecurity]::new()
      $acl.SetOwner($who)
      $acl.SetAccessRuleProtection($true, $false)
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($who, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
      [IO.Directory]::SetAccessControl($env:TEST_TEMP_DIRECTORY, $acl)
      $readback = [IO.Directory]::GetAccessControl($env:TEST_TEMP_DIRECTORY)
      $rules = $readback.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      if (!$readback.AreAccessRulesProtected -or $readback.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $who.Value -or
          $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $who.Value -or
          $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw 'fixture_acl_mismatch' }`;
    execFileSync(exe, [...args, "-Command", script], { env: { ...env, TEST_TEMP_DIRECTORY: dir }, stdio: "pipe" });
  }
  return dir;
}

async function fixture(t) {
  const dir = await privateFixture(t, "工作 区 ' & ");
  const state = path.join(dir, "本地 状态");
  const actions = [];
  let number = 0;
  const account = "win-" + "a".repeat(24);
  const ui = async (action, args = {}) => {
    actions.push(action);
    const conv_id = action === "prepare" ? `thread-${++number}` : args.conv_id;
    return { ok: true, account, window: "123:456:789", conv_id, model: args.model,
      creation: action === "prepare" ? { id: conv_id, createdMs: Date.now() } : undefined };
  };
  const args = { dir, brief_text: "核对读写与中文路径", model: "Neon", kind: "dispatch" };
  const [first] = await prepare(state, dir, 1, ui);
  return { dir, state, actions, args, ui, first };
}

test("Windows host requirements and process query distinguish absence from probe failure", async () => {
  assert.equal(supportedWindows("10.0.22631"), false);
  assert.equal(supportedWindows("10.0.26100"), true);
  for (const [code, value] of [[1, false], [2, null], ["ENOENT", null]]) {
    const run = async () => { throw Object.assign(new Error(), { code }); };
    assert.equal(await processRunning("Antigravity", { platform: "darwin", run }), value);
  }
});

test("Windows wait command quotes paths for the configured shell; MCP, Hook and gate match", async t => {
  const { state, args } = await fixture(t);
  const { meta } = await register(state, args);
  const cmd = (await receipt(meta)).wait_command;
  assert.equal(cmd, buildWaitCommand(meta.task_id));
  const classify = CommandLine => classifyCall({ name: "run_command", args: { CommandLine } }).kind;
  assert.equal(classify(cmd), "wait");
  assert.equal(classify(cmd + " ; dir"), "command");
  const node = "C:\\Program Files\\node.exe";
  const script = "D:\\中文 资料\\O'Brien & Test\\wait.mjs";
  assert.equal(windowsWaitCommand(node, script, "id"), `& '${node}' '${script.replace("'", "''")}' --task-id id`);
  assert.equal(windowsWaitCommand(node, script, "id", "cmd"), `"${node}" "${script}" --task-id id`);
  assert.throws(() => windowsWaitCommand(node, script + "%USERPROFILE%", "id", "cmd"));
});

test("Windows protocol handles native PID registration, concurrent duplicate dispatch, DONE and summary", async t => {
  const { state, actions, args, ui, first } = await fixture(t);
  const requests = await Promise.all(Array.from({ length: 5 }, () => register(state, args)));
  assert.equal(new Set(requests.map(r => r.meta.task_id)).size, 1);
  const [r] = requests.filter(r => !r.duplicate);
  await verifyRegistration(state, r.meta.task_id, process.pid);
  await assert.rejects(verifyRegistration(state, r.meta.task_id, process.pid + 1), /registration_mismatch/);
  await Promise.all(requests.map(item => sendOnce(state, item, ui)));
  assert.equal(actions.filter(a => a === "send").length, 1);
  assert.equal(r.meta.conv_id, first);
  const opt = { taskId: r.meta.task_id, stateDir: state };
  assert.equal((await probeTask(opt)).status, "running");
  await fs.writeFile(r.meta.result_path, "部分");
  assert.equal(await finish(state, r), false);
  await fs.writeFile(r.meta.result_path, "完成\r\n---\r\n证据\r\nDONE\r\n");
  assert.equal(await finish(state, r), true);
  assert.equal((await probeTask(opt)).status, "done");
  assert.equal((await receipt(r.meta)).summary, "完成");
  assert.equal((await report(r.meta, true)).result.includes("证据"), true);
  assert.equal(await report({ ...r.meta, result_path: r.meta.brief_copy }), null);
  const follow = await register(state, { kind: "followup", conv_id: first, dir: args.dir, text: "返工", model: "Helium" });
  assert.equal(await sendOnce(state, follow, ui), true);
  assert.equal(follow.meta.conv_id, first);
  assert.equal(follow.meta.model_tier, "Helium");
  const review = await register(state, { ...args, independent_review: true });
  assert.equal(await sendOnce(state, review, ui), true);
  assert.notEqual(review.meta.conv_id, first);
});

test("Windows preflight refuses the wrong account, conversation, unknown model and non-fresh review", async t => {
  for (const mismatch of [{ account: "other" }, { conv_id: "another-thread" }, { model: "unknown" }, { window: "" }, { reuse: true }]) {
    const { state, args, ui, actions, first } = await fixture(t);
    const r = await register(state, { ...args, independent_review: !!mismatch.reuse });
    const wrong = async (action, target) => {
      const next = await ui(action, target);
      if (mismatch.reuse && action === "prepare") return { ...next, conv_id: first };
      return action === "select" ? { ...next, ...mismatch } : next;
    };
    assert.equal(await sendOnce(state, r, wrong), false);
    assert.equal(actions.includes("send"), false);
    assert.equal((await receipt(r.meta)).status, "needs_attention");
  }
});

test("Windows final target switch or lost response preserves intent, never resends after restart", async t => {
  for (const error of ["target_changed", "response_lost"]) {
    const { state, args, ui } = await fixture(t);
    const r = await register(state, args);
    let invokes = 0;
    const changed = async (action, target) => {
      if (action === "send") {
        const { meta } = await original(state, r.meta.task_id);
        assert.equal(meta.phase, "send_intent");
        assert.equal(target.window, meta.window);
        if (error === "response_lost") invokes++;
        throw new Error(error);
      }
      return ui(action, target);
    };
    assert.equal(await sendOnce(state, r, changed), false);
    assert.equal((await receipt(r.meta)).status, "needs_attention");
    assert.equal((await register(state, args)).duplicate, true);
    await assert.rejects(resume(state, r.meta.task_id, true, () => false), /unsafe_recovery/);
    const recovered = await resume(state, r.meta.task_id, false, () => false);
    assert.equal(await sendOnce(state, recovered, changed), false);
    assert.equal(invokes, error === "response_lost" ? 1 : 0);
    await fs.writeFile(r.meta.result_path, "原任务证据\nDONE\n");
    assert.equal(await finish(state, recovered), true);
  }
});

test("Windows MCP tools reject unsupported parameters and do not advertise deadlines", async () => {
  const listing = await rpc({ id: 0, method: "tools/list" });
  assert.deepEqual(listing.result.tools.map(t => t.name), ["dispatch", "followup", "status"]);
  assert.doesNotMatch(JSON.stringify(listing), /timeout|deadline/i);
  const invalid = await rpc({ id: 1, method: "tools/call", params: { name: "followup", arguments: { dir: "D:\\工作", text: "test", conv_id: "thread-1", independent_review: true } } });
  assert.equal(invalid.result.isError, true);
});

test("Native Windows PowerShell parses the helper and runs a read-only absent-client probe", { skip: process.platform !== "win32" ? "requires Windows PowerShell and UIA" : false }, async () => {
  const script = fileURLToPath(new URL("../windows/desktop.ps1", import.meta.url));
  const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const input = Buffer.from(JSON.stringify({ action: "probe", exe: "C:\\absent\\not-a-gemini-client-1142.exe" })).toString("base64");
  assert.throws(() => execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Mta", "-File", script], { input, stdio: "pipe" }),
    err => JSON.parse(err.stdout.toString()).error === "client_window_required");
});

test("Approval interrupts the local waiter but never terminates, times out or re-sends the registered task", async t => {
  const { state, args, ui, actions } = await fixture(t);
  const r = await register(state, args);
  await sendOnce(state, r, ui);
  for (const attention of [true, false]) {
    await checkAttention(r, async () => ({ attention }));
    const current = await probeTask({ taskId: r.meta.task_id, stateDir: state });
    assert.equal(current.status, attention ? "needs_attention" : "running");
    assert.equal(current.terminal, false);
  }
  assert.equal(actions.filter(a => a === "send").length, 1);
});

test("MCP stdio handshake is independent of cwd, logging never contaminates JSON output", async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "MCP 中文 目录 "));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const server = fileURLToPath(new URL("../windows/mcp.mjs", import.meta.url));
  const input = [{ id: 1, method: "initialize" }, { method: "notifications/initialized" }, { id: 2, method: "tools/list" }]
    .map(r => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\r\n") + "\r\n";
  const lines = execFileSync(process.execPath, [server], { input, cwd, encoding: "utf8" }).trim().split(/\r?\n/).map(s => JSON.parse(s));
  assert.deepEqual(lines.map(r => r.id), [1, 2]);
  assert.equal(lines[0].result.serverInfo.name, "gemini-app");
  assert.equal(lines[1].result.tools.length, 3);
});

test("Native Windows MCP starts a direct Node worker and blocks without a calibrated desktop", { skip: process.platform !== "win32" ? "requires Windows child process semantics" : false }, async t => {
  const home = await privateFixture(t, "MCP 工作 区 ");
  const state = path.join(home, "private state");
  const env = { ...process.env, USERPROFILE: home, LOCALAPPDATA: home, HOME: home,
    GEMINI_APP_RUN_STATE_DIR: state, PLUGIN_DATA: path.join(home, "data") };
  const server = fileURLToPath(new URL("../windows/mcp.mjs", import.meta.url));
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dispatch",
    arguments: { dir: home, brief_text: "offline fixture", model: "Neon" } } }) + "\n";
  const response = JSON.parse(execFileSync(process.execPath, [server], { env, input, cwd: home, encoding: "utf8" }));
  const out = JSON.parse(response.result.content[0].text);
  assert.match(out.task_id, /^\d{8}-\d{6}/);
  const { meta } = await original(state, out.task_id);
  await verifyRegistration(state, meta.task_id, meta.pid);
  const duplicate = JSON.parse(execFileSync(process.execPath, [server], { env, input, cwd: home, encoding: "utf8" }));
  assert.equal(JSON.parse(duplicate.result.content[0].text).task_id, out.task_id);
  const after = await original(state, out.task_id);
  assert.equal(after.meta.app_state, "needs_attention");
  assert.ok(["windows_11_24h2_required", "uia_profile_required"].includes(after.meta.error));
});

test("Read-only report whitelists facts and never equates a visible control with successful action", () => {
  const input = { platform: "win32", arch: "arm64", release: "10.0.26100", node: 22, ram: 8 * 1024 ** 3, agy: true, sdk: true,
    probe: { ok: true, uia: true, client: true, uniqueWindow: true, task: true, taskActive: true, model: true,
      selectedFolderControl: true, threadKeyCandidate: true, sendPattern: true, windowTitle: "PRIVATE CHAT", name: "test@example.invalid",
      path: "C:\\PRIVATE\\DIR", id: "UNSAFE_ID", unknown: "SECRET" } };
  const output = capabilities(input);
  assert.doesNotMatch(JSON.stringify(output), /PRIVATE|example\.invalid|UNSAFE_ID|SECRET/);
  assert.equal(output.不支持或未达要求.length, 0);
  assert.match(output.已确认.join(" "), /Windows 构建号 ≥ 26100/);
  assert.doesNotMatch(output.已确认.join(" "), /Windows 11/);
  assert.match(output.未确认.join(" "), /Windows 11 24H2/);
  assert.match(output.已确认.join(" "), /InvokePattern/);
  assert.match(output.未确认.join(" "), /稳定会话身份.*写入指定结果文件/);
  assert.match(capabilities({ ...input, release: "10.0.19045" }).不支持或未达要求.join(" "), /24H2/);
});

test("Self-check runs without a profile, leaves cwd empty, and has no UIA actions or text access", async t => {
  // The shell itself can initialize AppData/Microsoft under a fresh profile.
  // Keep its disposable profile separate from the empty user workspace.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "只读 自检 "));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const cwd = path.join(root, "工作区");
  const home = path.join(root, "用户");
  const local = path.join(home, "AppData", "Local");
  const roaming = path.join(home, "AppData", "Roaming");
  const data = path.join(home, ".gemini", "antigravity", "plugin_data", "geminidock-panel");
  const userState = path.join(local, "GeminiDock");
  for (const dir of [cwd, userState, roaming, data]) await fs.mkdir(dir, { recursive: true });
  const sentinel = path.join(userState, "fixture.txt");
  await fs.writeFile(sentinel, "unchanged", { flag: "wx" });
  const before = await fs.stat(sentinel);
  if (process.platform === "win32") {
    // Compare shell initialization with a *different* fresh profile using the
    // same merged home/AppData layout as the original CI failure. Only log
    // presence flags, never the actual profile path or directory contents.
    const control = path.join(root, "shell-only");
    await fs.mkdir(control);
    const { exe, args, env } = nativePowerShell(control, { ...process.env, USERPROFILE: control, LOCALAPPDATA: control, APPDATA: control });
    execFileSync(exe, [...args, "-Command", "'{}' | ConvertFrom-Json | ConvertTo-Json -Compress"], { cwd: control, env, stdio: "pipe" });
    const names = await fs.readdir(control);
    t.diagnostic(`Shell-only profile initialization: AppData=${names.includes("AppData")}, Microsoft=${names.includes("Microsoft")}`);
  }
  const script = fileURLToPath(new URL("../windows/self-check.mjs", import.meta.url));
  const input = execFileSync(process.execPath, [script, "--exe", "C:\\private-dir\\missing-offline-client.exe"], {
    encoding: "utf8", cwd, env: { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: local, APPDATA: roaming,
      PLUGIN_DATA: data, GEMINI_APP_RUN_STATE_DIR: path.join(userState, "state") }
  });
  const output = JSON.parse(input);
  assert.doesNotMatch(input, /private-dir|missing-offline-client/);
  assert.ok(output.未确认.length > 0);
  if (process.platform === "win32") assert.match(output.已确认.join(" "), /PowerShell/);
  assert.deepEqual(await fs.readdir(cwd), []);
  assert.deepEqual(await fs.readdir(data), []);
  assert.deepEqual(await fs.readdir(path.join(home, ".gemini")), ["antigravity"]);
  assert.deepEqual(await fs.readdir(path.join(home, ".gemini", "antigravity")), ["plugin_data"]);
  assert.deepEqual(await fs.readdir(userState), ["fixture.txt"]);
  assert.equal(await fs.readFile(sentinel, "utf8"), "unchanged");
  const after = await fs.stat(sentinel);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  const ps = await fs.readFile(new URL("../windows/self-check.ps1", import.meta.url), "utf8");
  assert.doesNotMatch(ps, /\.(Invoke|SetValue|Select|Toggle|SetFocus|Expand|ScrollIntoView|Realize)\(|\.Current\.(Name|Value|HelpText)|\.controls\.account|Get-Clipboard|Set-Content|Out-File|Add-Content|Start-Process|Invoke-WebRequest|Invoke-RestMethod|Net\.Http|Net\.WebClient/i);
  const js = await fs.readFile(script, "utf8");
  assert.doesNotMatch(js, /\bfetch\(|node:(?:http|https|net)|fs\.(?:writeFile|appendFile|mkdir|rm|rename|copyFile|unlink)\(/);
});

test("PowerShell input is read through the Console.In TextReader in every bridge", async () => {
  for (const file of ["../lib/windows-native.mjs", "../windows/desktop.ps1", "../windows/self-check.ps1"]) {
    const source = await fs.readFile(new URL(file, import.meta.url), "utf8");
    assert.equal(source.match(/\[Console\]::In\.ReadToEnd\(\)/gi)?.length, 1, file);
    assert.doesNotMatch(source, /\[(?:System\.)?Console\]::ReadToEnd\s*\(/i, file);
  }
});

test("Native Windows ACL recognizes private paths, rejects missing paths, and verifies both read-only bridges", {
  skip: process.platform !== "win32" ? "requires Windows ACL and PowerShell" : false
}, async t => {
  const home = await privateFixture(t, "仅当前用户 ACL ");
  const sub = path.join(home, "测试 & 子目录");
  await fs.mkdir(sub);
  assert.equal(checkWindowsAcl([home], { privateData: true }), true);
  assert.equal(checkWindowsAcl([home, sub], { privateData: true }), true);
  const example = path.join(sub, "测试 [文件].json");
  await fs.writeFile(example, "{}", { flag: "wx" });
  assert.equal(checkWindowsAcl([home, sub, example], { privateData: true }), true);
  assert.equal(checkWindowsAcl([home, path.join(sub, "missing")]), false);
  const exe = path.join(home, "offline-nonexistent-client.exe");
  await assert.rejects(desktop("probe", { exe }, { home }), /client_window_required/);
  const inspected = await desktop("self-check", { exe }, { home });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.partial, false);
  assert.equal(inspected.client, false);
  assert.equal(inspected.uniqueWindow, false);
});


test("An ordinary B cannot take A's two-hour slot; A followup and independent review are isolated", async t => {
  const { state, args, ui, first } = await fixture(t);
  const a = await register(state, args);
  assert.equal(await sendOnce(state, a, ui), true);
  const brief = await fs.readFile(a.meta.brief_copy, "utf8");
  for (const phrase of ["400 字", "PASS/FAIL/BLOCKED/partial", "产物路径", "实测结果", "未验证项", "完整依据", "---", "DONE"]) assert.ok(brief.includes(phrase));
  await fs.writeFile(a.meta.result_path, "状态：FAIL\r\n---\r\n证据\r\nDONE\r\n");
  const completedAt = Date.now();
  assert.equal(await finish(state, a, { env: {}, clock: () => completedAt }), true);
  assert.equal(a.meta.finished_at, new Date(completedAt).toISOString());
  assert.equal((await receipt(a.meta)).reported_outcome, "fail");
  const pool = JSON.parse(await fs.readFile(path.join(state, "conv_pool.json"), "utf8")).conversations;
  assert.equal(pool[first].reserved_until, completedAt / 1000 + 7200);
  assert.equal(pool[first].last_done, true);
  assert.equal(pool[first].last_outcome, "done");
  const blocked = await register(state, { ...args, brief_text: "no second slot" });
  assert.equal(await sendOnce(state, blocked, ui), false);
  assert.equal(blocked.meta.error, "idle_thread_required");
  const [second] = await prepare(state, args.dir, 1, ui);
  const b = await register(state, { ...args, brief_text: "B" });
  assert.equal(await sendOnce(state, b, ui), true);
  assert.equal(b.meta.conv_id, second);
  const follow = await register(state, { ...args, kind: "followup", conv_id: first, text: "A repair" });
  const review = await register(state, { ...args, independent_review: true });
  assert.deepEqual(await Promise.all([sendOnce(state, follow, ui), sendOnce(state, review, ui)]), [true, true]);
  assert.equal(follow.meta.conv_id, first);
  assert.equal(new Set([first, second, review.meta.conv_id]).size, 3);
  assert.match(await fs.readFile(review.meta.brief_copy, "utf8"), /^独立只读审查/);
});

test("Reservation expiry allows reuse, incomplete slots remain excluded and concurrent work cannot share a slot", async t => {
  assert.equal(reservationSeconds({}), 7200);
  for (const [value, expected] of [["0", 0], ["-1", 0], ["0.5", 0.5], ["bad", 7200], [" ", 7200]]) {
    assert.equal(reservationSeconds({ GEMINI_APP_RUN_RESERVE_SEC: value }), expected);
  }
  const { state, args, ui, first } = await fixture(t);
  const a = await register(state, args);
  assert.equal(await sendOnce(state, a, ui), true);
  await fs.writeFile(a.meta.result_path, "状态：PASS\n---\nDONE\n");
  assert.equal(await finish(state, a, { env: { GEMINI_APP_RUN_RESERVE_SEC: "2" }, clock: () => Date.now() - 3000 }), true);
  const poolFile = path.join(state, "conv_pool.json");
  const { conversations } = JSON.parse(await fs.readFile(poolFile, "utf8"));
  conversations["bad-slot-1"] = { ...conversations[first], turns: 0, last_done: false };
  conversations["bad-slot-2"] = { ...conversations[first], turns: 0, last_outcome: "needs_attention" };
  await fs.writeFile(poolFile, JSON.stringify({ conversations }));
  const records = await Promise.all(["B", "C"].map(brief_text => register(state, { ...args, brief_text })));
  const results = await Promise.all(records.map(row => sendOnce(state, row, ui)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(records[results.indexOf(true)].meta.conv_id, first);
  assert.equal(records[results.indexOf(false)].meta.error, "idle_thread_required");
});

test("An unseen old conversation, stale receipt or mid-creation switch is not a new slot", async t => {
  const { state, args, ui, actions, first } = await fixture(t);
  for (const [index, change] of [
    row => ({ ...row, creation: undefined }),
    row => ({ ...row, creation: { id: row.conv_id, createdMs: Date.now() - 30000 } }),
    row => ({ ...row, conv_id: "unseen-existing-thread" })
  ].entries()) {
    const item = await register(state, { ...args, brief_text: `review-${index}`, independent_review: true });
    assert.equal(await sendOnce(state, item, async (action, target) => {
      const result = await ui(action, target);
      return action === "prepare" ? change(result) : result;
    }), false);
    assert.equal(item.meta.error, "creation_unverified");
  }
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(state, "conv_pool.json"), "utf8")).conversations), [first]);
  assert.equal(actions.includes("send"), false);
});

test("Unusable wait shells stop all new work before fork; later receipt errors retain the task ID", async () => {
  const id = "20000101-120000";
  let launched = false;
  const launch = () => { launched = true; throw new Error("unexpected_fork"); };
  for (const [kind, args] of [["dispatch", {}], ["dispatch", { independent_review: true }], ["followup", { conv_id: "thread-1" }]]) {
    for (const [script, shell] of [["C:/tmp/wait.mjs", "invalid"], ["C:/%work%/wait.mjs", "cmd"], ["C:/a!/wait.mjs", "cmd"]]) {
      const waitCommand = () => windowsWaitCommand("C:/node.exe", script, id, shell);
      await assert.rejects(startDispatch(kind, args, "summary", { launch, waitCommand }), /unknown_wait_shell|unsafe_cmd_path/);
      const out = await receipt({ task_id: id, status: "running", pid: process.pid }, "summary", waitCommand);
      assert.equal(out.task_id, id);
      assert.equal(out.status, "needs_attention");
      assert.match(out.message, /禁止重新派发/);
    }
  }
  assert.equal(launched, false);
});


test("Fault-injected handoffs retain the registered ID, never authorize a send before a usable receipt", async t => {
  const { state, args } = await fixture(t);
  for (const fault of ["lost_id", "receipt_error", "activation_error", "success"]) {
    let record, activations = 0;
    const launch = () => {
      const child = Object.assign(new EventEmitter(), { pid: process.pid, connected: true, disconnect() { this.connected = false; }, unref() {} });
      child.send = async (packet, callback) => {
        if (packet.activate) {
          activations++;
          assert.equal(packet.activate, record.meta.task_id);
          callback(fault === "activation_error" ? new Error("ipc_closed") : null);
          return;
        }
        record = await register(state, packet);
        if (fault === "lost_id") child.emit("exit", 1);
        else child.emit("message", { id: record.meta.task_id });
      };
      return child;
    };
    const waitCommand = id => {
      if (id && fault === "receipt_error") throw new Error("receipt_error");
      return buildWaitCommand(id);
    };
    const out = await startDispatch("dispatch", { ...args, brief_text: fault }, "summary", { stateDir: state, launch, waitCommand });
    assert.equal(out.task_id, record.meta.task_id);
    assert.equal(activations, ["activation_error", "success"].includes(fault) ? 1 : 0);
    if (fault === "success") {
      assert.equal(out.status, "running");
      assert.equal(out.wait_command, buildWaitCommand(record.meta.task_id));
    } else {
      assert.equal(out.status, "needs_attention");
      assert.equal(out.send_state, fault === "activation_error" ? "unknown" : "not_sent");
      assert.match(out.message, /禁止重新派发/);
      assert.equal((await register(state, { ...args, brief_text: fault })).duplicate, true);
    }
  }
});

test("Creation and virtualized history selection pin just one immutable thread, never a UIA RuntimeId", async () => {
  const ps = await fs.readFile(new URL("../windows/desktop.ps1", import.meta.url), "utf8");
  assert.doesNotMatch(ps, /GetRuntimeId\s*\(/i);
  assert.match(ps, /FindItemByProperty[\s\S]*FindItemByProperty[\s\S]*VirtualizedItemPattern[\s\S]*\.Realize\(\)[\s\S]*Conversation \$rows\[0\][\s\S]*ScrollIntoView\(\)/);
  assert.match(ps, /\$creation = CreationReceipt\s+\$thread = \$creation\.id[\s\S]*VerifyThread\s+Click \$taskButton[\s\S]*VerifyThread\s+Click \$folderButton[\s\S]*VerifyThread\s+Click \$folderItem/);
  assert.match(ps, /VerifyWorkspace\s+Click \$selector[\s\S]*VerifyWorkspace\s+Click \$choice[\s\S]*VerifyTarget\s+\$action\.Invoke\(\)/);
});

test("Windows PowerShell uses the 5.1 system module directory, not the launching shell's module path", () => {
  const home = "C:/Users/test";
  const { env, exe } = nativePowerShell(home, { SystemRoot: "C:/Windows", USERPROFILE: home,
    PSModulePath: "D:/unrelated/PowerShell/7/Modules", NODE_OPTIONS: "not-inherited" });
  assert.equal(env.PSModulePath, path.win32.join(path.win32.dirname(exe), "Modules"));
  assert.equal(path.win32.basename(exe), "powershell.exe");
  assert.equal(env.NODE_OPTIONS, undefined);
});
