// Native Windows backend for the panel's GeminiDock protocol. The macOS CLI is independent.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { isSafeTaskId, readJsonFileSafe, resolvePoolFile, resolveTasksDir, taskIdFromFileName } from "../lib/paths.mjs";
import { withProcessLock } from "../lib/process-lock.mjs";
import { defaultIsPidAlive, parseResultFacts } from "../lib/state-reader.mjs";
import { desktop, windowsProfile, checkWindowsAcl } from "../lib/windows-native.mjs";
import { isWorkspaceAbsolute } from "../lib/workspaces.mjs";
import { buildWaitCommand } from "../lib/delegation-policy.mjs";

function requireThat(ok, reason) { if (!ok) throw new Error(reason); }
const same = (a, b) => path.relative(a, b) === "";
const validThread = id => typeof id === "string" && /^[A-Za-z0-9_-]{6,160}$/.test(id);
const hash = text => createHash("sha256").update(text).digest("hex");
const safeError = err => /^[a-z_]{2,64}$/.test(err.message) ? err.message : "desktop_or_filesystem_error";
async function directory(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  requireThat((await fs.lstat(dir)).isDirectory(), "unsafe_directory");
}
async function ensureState(state) {
  await directory(state);
  await directory(resolveTasksDir(state));
  if (process.platform === "win32" && !checkWindowsAcl([state, resolveTasksDir(state)], { privateData: true })) {
    throw new Error("private_state_acl_required");
  }
}
async function atomic(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = await fs.open(temp, "wx", 0o600);
  try { await fd.writeFile(JSON.stringify(data)); await fd.sync(); } finally { await fd.close(); }
  await fs.rename(temp, file);
}
async function locked(state, name, fn) {
  for (;;) {
    const result = await withProcessLock(state, name, fn);
    if (result.acquired) return result.value;
    await pause(80 + Math.random() * 80);
  }
}
async function project(input) {
  requireThat(isWorkspaceAbsolute(input), "absolute_workspace_required");
  const real = await fs.realpath(input);
  requireThat((await fs.stat(real)).isDirectory(), "workspace_required");
  return real;
}
async function poolFor(state) {
  const read = await readJsonFileSafe(resolvePoolFile(state), { maxBytes: 2 * 1024 * 1024 });
  if (!read.ok && read.reason === "ENOENT") return { conversations: {} };
  requireThat(read.ok && read.value?.conversations && typeof read.value.conversations === "object" && !Array.isArray(read.value.conversations), "pool_unreadable");
  return read.value;
}
export async function records(state, id) {
  const dir = resolveTasksDir(state);
  const result = [];
  for (const name of await fs.readdir(dir)) {
    const tid = taskIdFromFileName(name);
    if (!tid || (id && id !== tid && !name.endsWith(`-${id}.json`))) continue;
    const file = path.join(dir, name);
    const read = await readJsonFileSafe(file);
    requireThat(read.ok && read.value?.task_id === tid, "task_unreadable");
    result.push({ file, meta: read.value });
  }
  return result;
}
export async function original(state, id) {
  requireThat(isSafeTaskId(id) || /^[1-9]\d{0,9}$/.test(id), "task_id_required");
  const matches = await records(state, id);
  requireThat(matches.length === 1, "unique_task_required");
  return matches[0];
}
async function taskDirectory(dir, known) {
  const root = path.join(dir, ".gemini-task");
  await directory(root);
  for (;;) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    for (let n = 0; n <= 99; n++) {
      const id = stamp + (n ? `-${String(n).padStart(2, "0")}` : "");
      if (known.has(id)) continue;
      const target = path.join(root, id);
      try { await fs.mkdir(target); return { id, target }; }
      catch (err) { if (err.code !== "EEXIST") throw err; }
    }
    await pause(250);
  }
}
function deliveryBrief(brief, mode, resultMode) {
  const readOnly = mode === "independent_review" ? "独立只读审查：只核验已有产物和测试证据，不修改业务文件，只写本任务报告。\n" : "";
  const summary = resultMode === "full" ? "" : "\n\n交付约定（不得扩大用户授权）：依据任务范围自行调研、实施或返工、测试和自检；只读任务仅检查。" +
    "result.md 开头不超过 400 字，首行写“状态：PASS/FAIL/BLOCKED/partial”中的一个状态，再写产物路径、实测结果、未验证项。" +
    "另起一行写 --- 后放完整依据和检查日志路径，末行 DONE。不得代替主会话最终验收。";
  return readOnly + brief + summary;
}

// A completed thread is reserved for direct followups. This never limits
// queue time, execution, or observation of an in-flight task.
export function reservationSeconds(env = process.env) {
  const raw = env.GEMINI_APP_RUN_RESERVE_SEC?.trim();
  const seconds = Number(raw);
  return raw && Number.isFinite(seconds) ? Math.max(0, seconds) : 7200;
}

export async function requestIdentity(args) {
  const dir = await project(args.dir);
  const follow = args.kind === "followup";
  const brief = follow ? args.text : args.brief_text;
  requireThat(typeof brief === "string" && brief.trim() && [...brief].length <= 1200, "invalid_brief");
  requireThat(["Neon", "Helium"].includes(args.model), "invalid_model");
  requireThat(follow ? validThread(args.conv_id) && !args.independent_review : args.kind === "dispatch" && !args.conv_id, "invalid_conversation");
  requireThat(args.independent_review === undefined || typeof args.independent_review === "boolean", "invalid_review");
  const mode = follow ? "followup" : args.independent_review ? "independent_review" : "dispatch";
  const key = hash(JSON.stringify([process.platform === "win32" ? dir.toLowerCase() : dir, mode, args.conv_id || "", brief.trim(), args.model]));
  return { dir, brief, mode, key };
}
export async function register(state, args) {
  const { dir, brief, mode, key } = await requestIdentity(args);
  await ensureState(state);
  return locked(state, "registration", async () => {
    const all = await records(state);
    const existing = all.find(({ meta }) => meta.request_key === key && !["done", "cancelled", "failed"].includes(meta.status));
    if (existing) return { ...existing, duplicate: true };
    const { id, target } = await taskDirectory(dir, new Set(all.map(r => r.meta.task_id)));
    const brief_copy = path.join(target, "brief.md");
    await fs.writeFile(brief_copy, deliveryBrief(brief, mode, args.result_mode), { flag: "wx", mode: 0o600 });
    const file = path.join(resolveTasksDir(state), `${id}-${process.pid}.json`);
    const meta = { task_id: id, pid: process.pid, request_key: key, dir, mount_dir: dir, brief_copy,
      result_path: path.join(target, "result.md"), status: "queued", phase: "registered", queued_at: Date.now()/1000,
      requested_model_tier: args.model, dispatch_mode: mode, conv_id: args.conv_id || "" };
    await atomic(file, meta);
    return { file, meta };
  });
}
export async function verifyRegistration(state, id, pid) {
  const { meta, file } = await original(state, id);
  const expected = path.join(meta.dir, ".gemini-task", id, "brief.md");
  requireThat(meta.pid === pid && path.basename(file) === `${id}-${pid}.json` && same(meta.brief_copy, expected) &&
    same(await fs.realpath(meta.brief_copy), expected) && (await fs.lstat(expected)).isFile(), "registration_mismatch");
  return meta;
}
async function createSlot(ui, state, pool, dir, account) {
  const prior = new Set([...Object.keys(pool.conversations), ...(await records(state)).map(row => row.meta.conv_id).filter(Boolean)]);
  const requestedAt = Date.now();
  const result = await ui("prepare", { dir, account, excluded: [...prior] });
  requireThat(result.window && result.creation?.id === result.conv_id && Number.isSafeInteger(result.creation?.createdMs) &&
    result.creation.createdMs >= requestedAt && result.creation.createdMs <= Date.now(), "creation_unverified");
  requireThat(result.account === account && validThread(result.conv_id) && !prior.has(result.conv_id), "not_a_fresh_thread");
  pool.conversations[result.conv_id] = { mount_dir: dir, account, status: "idle", busy_pid: null, created_window: result.window };
  await atomic(resolvePoolFile(state), pool);
  return result.conv_id;
}
async function identify(state, ui) {
  const { account } = await ui("account");
  requireThat(/^win-[0-9a-f]{24}$/.test(account), "account_unverified");
  await atomic(path.join(state, "active-account.json"), { account });
  return account;
}
export async function prepare(state, input, count, ui = desktop) {
  const dir = await project(input);
  requireThat(Number.isInteger(count) && count >= 1 && count <= 3, "invalid_count");
  await ensureState(state);
  return locked(state, "desktop", async () => {
    const account = await identify(state, ui);
    const pool = await poolFor(state);
    const ids = [];
    for (let i = 0; i < count; i++) ids.push(await createSlot(ui, state, pool, dir, account));
    return ids;
  });
}
function promptFor(meta) {
  const prefix = meta.dispatch_mode === "independent_review" ? "独立只读复核，除本任务结果文件外不改动任何文件；给出 PASS、FAIL 或 BLOCKED 及证据。" : "";
  return `${prefix}只在已关联的工作区执行任务 ${meta.task_id}。读取 .gemini-task/${meta.task_id}/brief.md，遵守任务边界与审批。将验收摘要、换行 ---、详细证据和未验证项写入 .gemini-task/${meta.task_id}/result.md，最后单独一行 DONE；未完成不要写 DONE。`;
}
async function attention(record, err) {
  Object.assign(record.meta, { app_state: "needs_attention", error: safeError(err) });
  await atomic(record.file, record.meta);
}
export async function sendOnce(state, record, ui = desktop) {
  return locked(state, "desktop", async () => {
    const { meta, file } = record;
    const latest = await original(state, meta.task_id);
    if (record.duplicate || latest.meta.phase !== "registered" || latest.meta.pid !== process.pid) return false;
    requireThat(latest.file === file && latest.meta.request_key === meta.request_key, "registration_mismatch");
    try {
      const account = await identify(state, ui);
      requireThat(!meta.account || meta.account === account, "account_changed");
      const pool = await poolFor(state);
      const now = Date.now() / 1000;
      const followup = meta.dispatch_mode === "followup";
      const inFlight = new Set((await records(state)).filter(row => row.meta.task_id !== meta.task_id &&
        ["selecting", "send_intent", "sent"].includes(row.meta.phase)).map(row => row.meta.conv_id));
      const usable = id => {
        const slot = pool.conversations[id];
        if (!validThread(id) || !Object.hasOwn(pool.conversations, id) || slot?.status !== "idle" || slot.busy_pid ||
            slot.account !== account || !slot.mount_dir || !same(slot.mount_dir, meta.dir) || inFlight.has(id)) return false;
        return followup || (!(Number(slot.reserved_until) > now) && slot.last_done !== false &&
          (!slot.last_outcome || slot.last_outcome === "done"));
      };
      let id = meta.conv_id;
      if (meta.dispatch_mode === "independent_review") id = await createSlot(ui, state, pool, meta.dir, account);
      if (!id && !followup) {
        const slots = pool.conversations;
        id = Object.keys(slots).filter(usable).sort((a, b) => Number(slots[a].turns || 0) - Number(slots[b].turns || 0) ||
          Number(slots[a].last_used_ts || 0) - Number(slots[b].last_used_ts || 0))[0];
      }
      requireThat(usable(id), "idle_thread_required");
      Object.assign(meta, { conv_id: id, account, phase: "selecting", status: "running", started_ts: Date.now()/1000 });
      await atomic(file, meta);
      Object.assign(pool.conversations[id], { status: "busy", busy_pid: process.pid, task_id: meta.task_id });
      await atomic(resolvePoolFile(state), pool);
      const target = { account, dir: meta.dir, conv_id: id, model: meta.requested_model_tier };
      const createdWindow = meta.dispatch_mode === "independent_review" ? pool.conversations[id].created_window : null;
      const selected = await ui("select", createdWindow ? { ...target, window: createdWindow } : target);
      requireThat(!createdWindow || selected.window === createdWindow, "target_changed");
      requireThat(selected.window && selected.account === account && selected.conv_id === id && selected.model === target.model, "target_changed");
      requireThat(!(await fs.lstat(meta.result_path).catch(err => { if (err.code !== "ENOENT") throw err; })), "unexpected_result");
      Object.assign(meta, { phase: "send_intent", window: selected.window, model_tier: selected.model, app_checked_at: new Date().toISOString() });
      // Durable boundary: after this write no code path is allowed to re-invoke Send.
      await atomic(file, meta);
      const sent = await ui("send", { ...target, window: selected.window, prompt: promptFor(meta) });
      requireThat(sent.window === selected.window && sent.account === account && sent.conv_id === id && sent.model === target.model, "send_unconfirmed");
      Object.assign(meta, { phase: "sent", app_state: "running", dispatched_at: Date.now()/1000 });
      await atomic(file, meta);
      return true;
    } catch (err) {
      if (meta.phase === "registered") meta.phase = "blocked";
      await attention(record, err);
      return false;
    }
  });
}
export async function report(meta, full = false) {
  if (!isSafeTaskId(meta.task_id) || !isWorkspaceAbsolute(meta.dir)) return null;
  const file = path.join(meta.dir, ".gemini-task", meta.task_id, "result.md");
  if (!same(file, meta.result_path) || !same(file, await fs.realpath(file))) return null;
  const before = await fs.lstat(file);
  if (!before.isFile() || before.nlink !== 1 || !before.size) return null;
  const fd = await fs.open(file, "r");
  try {
    const read = async (start, size) => {
      const buf = Buffer.alloc(Math.min(size, before.size));
      const { bytesRead } = await fd.read(buf, 0, buf.length, start);
      return buf.subarray(0, bytesRead).toString("utf8");
    };
    const tail = await read(Math.max(0, before.size - 2048), 2048);
    const head = await read(0, full ? before.size : 4096);
    const after = await fd.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || after.nlink !== 1) return null;
    const summary = head.split(/\r?\n---/)[0].trim().replace(/\r?\nDONE$/, "");
    const facts = parseResultFacts({ headText: head, tailText: tail, tailReadOk: true });
    return { result_path: file, done_marker: facts.doneMarkerObserved, evidence_available: true,
      reported_outcome: facts.reportedOutcome, quality_downgraded: facts.qualityDowngraded,
      ...(full ? { result: head } : { summary: summary.slice(0, 600), summary_truncated: summary.length > 600 || (before.size > 4096 && !head.includes("\n---")) }) };
  } finally { await fd.close(); }
}
export async function finish(state, record, { env = process.env, clock = Date.now } = {}) {
  const { meta, file } = record;
  if (!["send_intent", "sent"].includes(meta.phase) || !(await report(meta).catch(() => null))?.done_marker) return false;
  return locked(state, "desktop", async () => {
    const pool = await poolFor(state);
    const slot = pool.conversations[meta.conv_id];
    const finished = clock();
    const now = finished / 1000;
    if (slot?.task_id === meta.task_id) {
      const seconds = reservationSeconds(env);
      Object.assign(slot, { status: "idle", busy_pid: null, task_id: null, last_used_ts: now,
        last_done: true, last_outcome: "done", turns: Number(slot.turns || 0) + 1,
        reserved_until: seconds > 0 ? now + seconds : 0 });
      await atomic(resolvePoolFile(state), pool);
    }
    const complete = { ...meta, phase: "complete", status: "done", app_state: "done", exit_code: 0,
      finished_at: new Date(finished).toISOString(), elapsed_sec: Math.max(0, now - meta.started_ts), error: null };
    await atomic(file, complete);
    Object.assign(meta, complete);
    return true;
  });
}
export async function checkAttention(record, ui = desktop) {
  const { meta, file } = record;
  // Ambiguous sends are resolved only by a person, never by absence of a notice.
  if (meta.phase !== "sent") return;
  const result = await ui("attention", { account: meta.account, conv_id: meta.conv_id });
  if (typeof result.attention !== "boolean") return;
  const next = result.attention ? "needs_attention" : "running";
  if (next === meta.app_state) return;
  const updated = { ...meta, app_state: next, error: result.attention ? "client_approval_required" : null };
  await atomic(file, updated);
  Object.assign(meta, updated);
}
export async function observe(state, record) {
  const profile = await readJsonFileSafe(windowsProfile());
  const inspect = profile.ok && !!profile.value?.controls?.attention;
  let checking = false;
  for (;;) {
    try { if (await finish(state, record)) return; } catch { /* transient state reads are not completion */ }
    // A hung desktop must never prevent reading a completed result. Inspection
    // is serialized with finish so late UIA replies cannot undo completion.
    if (inspect && !checking) {
      checking = true;
      desktop("attention", { account: record.meta.account, conv_id: record.meta.conv_id }).then(value =>
        locked(state, "desktop", () => checkAttention(record, async () => value))
      ).catch(() => {}).finally(() => { checking = false; });
    }
    await pause(5000);
  }
}
export function heldReceipt(id, error = "registration_unconfirmed", sendState = "unknown") {
  const prefix = sendState === "not_sent" ? "尚未发送。" : "发送状态未确认。";
  return { task_id: id, status: "needs_attention", send_state: sendState, error,
    message: `任务已登记，${prefix}请保留原编号并人工核查，禁止重新派发。` };

}
export async function holdRegistration(record) {
  record.meta.phase = "blocked";
  await attention(record, new Error("handoff_unconfirmed"));
}
export async function receipt(meta, mode = "summary", waitCommand = buildWaitCommand) {
  const attention = meta.app_state === "needs_attention" || (meta.status !== "done" && defaultIsPidAlive(meta.pid) === false);
  const result = { status: attention ? "needs_attention" : meta.status === "queued" ? "running" : meta.status,
    task_id: meta.task_id, conv_id: meta.conv_id || "", result_mode: mode, model_tier: meta.model_tier, exit_code: meta.exit_code,
    independent_review: meta.dispatch_mode === "independent_review", error: meta.error || undefined };
  if (result.status === "running") {
    try { result.wait_command = waitCommand(meta.task_id); }
    catch { Object.assign(result, heldReceipt(meta.task_id, "wait_command_unavailable", meta.phase === "registered" ? "not_sent" : "unknown")); }
  }
  if (attention) {
    const sendState = ["registered", "blocked", "selecting"].includes(meta.phase) ? "not_sent" : "unknown";
    Object.assign(result, heldReceipt(meta.task_id, meta.error || "check_original_task", sendState));
  }
  if (meta.status === "done" || mode === "full") Object.assign(result, await report(meta, mode === "full").catch(() => null) || { evidence_available: false });
  if (mode === "full") Object.assign(result, { pid: meta.pid, dir: meta.dir, elapsed_sec: meta.elapsed_sec });
  return result;
}

// Recovery is explicit. After durable intent the only permitted action is observation.
export async function resume(state, id, beforeSend = false, alive = defaultIsPidAlive) {
  return locked(state, "desktop", async () => {
    const record = await original(state, id);
    const { meta, file } = record;
    requireThat(meta.request_key && alive(meta.pid) === false, "worker_not_confirmed_stopped");
    const observeOnly = ["send_intent", "sent"].includes(meta.phase);
    requireThat(observeOnly ? !beforeSend : beforeSend && ["blocked", "registered", "selecting"].includes(meta.phase), "unsafe_recovery");
    const pool = await poolFor(state);
    const slot = pool.conversations[meta.conv_id];
    if (!observeOnly && slot?.task_id === id) {
      Object.assign(slot, { status: "idle", busy_pid: null, task_id: null });
      await atomic(resolvePoolFile(state), pool);
    }
    if (!observeOnly) {
      meta.phase = "registered";
      if (meta.dispatch_mode !== "followup") meta.conv_id = "";
    }
    Object.assign(meta, { pid: process.pid, status: "running", app_state: "running", error: null });
    await atomic(file, meta);
    return record;
  });
}
