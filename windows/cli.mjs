import { syncAccount } from "../lib/account.mjs";
import { normalizeWorkspacePaths } from "../lib/workspaces.mjs";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import fs from "node:fs/promises";
import { isDirectEntry, stateDirectory } from "../lib/platform.mjs";
import { desktop } from "../lib/windows-native.mjs";
import { isSafeTaskId, resolvePluginDataDir } from "../lib/paths.mjs";
import { buildWaitCommand } from "../lib/delegation-policy.mjs";
import { loadSettings } from "../lib/settings.mjs";
import { requestIdentity, heldReceipt, holdRegistration, observe, original, prepare, receipt, records, register, resume, sendOnce, verifyRegistration } from "./core.mjs";

const cli = fileURLToPath(import.meta.url);
const state = stateDirectory();
export const reason = e => /^[a-z_]{2,64}$/.test(e?.message) ? e.message : "operation_failed";
export async function command(kind, args = {}) {
  if (process.platform !== "win32") throw new Error("windows_required");
  const mode = args.result_mode ?? "summary";
  if (!["summary", "full"].includes(mode)) throw new Error("invalid_result_mode");
  if (kind === "status") {
    if (args.task_id) return receipt((await original(state, args.task_id)).meta, mode);
    const entries = await records(state);
    return Promise.all(entries.filter(({ meta }) => args.all || meta.status !== "done").map(({ meta }) => receipt(meta, mode)));
  }
  if (!["dispatch", "followup"].includes(kind)) throw new Error("unknown_command");
  return startDispatch(kind, args, mode);
}
export async function startDispatch(kind, args, mode, { waitCommand = buildWaitCommand, launch = fork, stateDir = state } = {}) {
  // Reject unrepresentable cmd paths or an invalid shell BEFORE any child,
  // registration, UI interaction or independent-review slot creation.
  waitCommand();
  const preferences = args.model ? null : await loadSettings(resolvePluginDataDir());
  if (!args.model && !preferences.ok) throw new Error("model_preference_unavailable");
  const model = args.model ?? preferences.settings.requestedModel;
  const request = { ...args, kind, model };
  const { dir, key } = await requestIdentity(request);
  request.dir = dir;
  return new Promise((resolve, reject) => {
    // No cmd shim, Python launcher or shell: this PID writes its own record.
    const child = launch(cli, ["worker"], { execArgv: [], detached: true, windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, GEMINI_APP_RUN_STATE_DIR: stateDir } });
    let announced = false;
    child.once("error", err => { if (!child.pid && !announced) reject(err); });
    child.once("exit", async () => {
      if (announced) return;
      // A child can die between the atomic task write and its ID notification.
      // Recover by canonical request identity; never infer ownership from PID alone.
      try {
        const rows = await records(stateDir);
        const candidates = rows.filter(({ meta }) => meta.request_key === key && !["done", "failed", "cancelled"].includes(meta.status));
        if (candidates.length === 1) {
          const { meta } = candidates[0];
          return resolve(heldReceipt(meta.task_id, "worker_handoff_lost", meta.pid === child.pid && meta.phase === "registered" ? "not_sent" : "unknown"));
        }
      } catch { /* no trustworthy record */ }
      reject(new Error("registration_unconfirmed_do_not_resend"));
    });
    child.once("message", async packet => {
      announced = true;
      let activationAttempted = false;
      try {
        if (packet.error) throw new Error(packet.error);
        const meta = packet.duplicate ? (await original(stateDir, packet.id)).meta : await verifyRegistration(stateDir, packet.id, child.pid);
        if (meta.request_key !== key) throw new Error("registration_mismatch");
        const reply = await receipt(meta, mode, waitCommand);
        if (!packet.duplicate && reply.status === "running" && reply.wait_command) {
          activationAttempted = true;
          await new Promise((sent, failed) => child.send({ activate: packet.id }, err => err ? failed(err) : sent()));
        }
        resolve(reply);
      } catch (err) {
        if (isSafeTaskId(packet.id)) resolve(heldReceipt(packet.id, "handoff_unconfirmed",
          activationAttempted || packet.duplicate ? "unknown" : "not_sent"));
        else reject(err);
      } finally { if (child.connected) child.disconnect(); child.unref(); }
    });
    child.send(request);
  });
}
async function worker() {
  const args = await new Promise(resolve => process.once("message", resolve));
  let record;
  try { record = await register(state, args); }
  catch (err) { process.send({ error: reason(err) }); return; }
  const id = record.meta.task_id;
  if (record.duplicate) { if (process.connected) process.send({ id, duplicate: true }); return; }
  // Registration alone is not authority to send. The parent must first have
  // verified our PID and canonical brief and constructed a usable receipt.
  const activated = await new Promise(resolve => {
    if (!process.connected) return resolve(false);
    process.once("disconnect", () => resolve(false));
    process.once("message", ack => resolve(ack?.activate === id));
    process.send({ id }, err => { if (err) resolve(false); });
  });
  if (!activated) return holdRegistration(record);
  if (await sendOnce(state, record)) await observe(state, record);
}
async function main() {
  if (process.platform !== "win32") throw new Error("windows_required");
  const [kind, ...argv] = process.argv.slice(2);
  if (kind === "worker" && process.send) return worker();
  if (kind === "sync-account") {
    await syncAccount({ dataDir: resolvePluginDataDir(), stateDir: state, workspaces: normalizeWorkspacePaths(argv) });
    return;
  }
  const { values } = parseArgs({ args: argv, options: Object.fromEntries([
    ...["dir", "count", "exe", "task-id", "brief", "text", "conv-id", "model", "result-mode"].map(k => [k, { type: "string" }]),
    ...["all", "independent-review", "before-send"].map(k => [k, { type: "boolean" }])
  ]) });
  if (kind === "probe") return desktop("probe", { exe: values.exe });
  if (["read-model", "check"].includes(kind)) return desktop(kind);
  if (kind === "prepare-pool") return { prepared: (await prepare(state, values.dir, Number(values.count ?? 1))).length };
  if (kind === "resume") {
    if (values["before-send"]) buildWaitCommand();
    const record = await resume(state, values["task-id"], values["before-send"] === true);
    if (record.meta.phase === "registered" && !(await sendOnce(state, record))) return receipt(record.meta);
    await observe(state, record);
    return receipt(record.meta);
  }
  return command(kind, { dir: values.dir, task_id: values["task-id"], conv_id: values["conv-id"], model: values.model,
    brief_text: values.brief ? await fs.readFile(values.brief, "utf8") : undefined, text: values.text,
    all: values.all, independent_review: values["independent-review"], result_mode: values["result-mode"] });
}
if (isDirectEntry(import.meta.url)) main().then(out => { if (out) console.log(JSON.stringify(out)); }).catch(err => {
  console.error(reason(err)); process.exitCode = 1;
});
