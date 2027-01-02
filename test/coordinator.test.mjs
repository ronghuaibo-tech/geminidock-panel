import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runPreToolUse } from "../hooks/pre-tool-use.mjs";
import { buildWaitCommand } from "../lib/delegation-policy.mjs";
import { saveSettingsPatch } from "../lib/settings.mjs";
import { waitForTask } from "../lib/task-waiter.mjs";
import { waitTaskExitCode } from "../scripts/wait-task.mjs";

const id = "20270102-121208";
const app = { hostSurface: "app", conversationId: "parent", rootConversationId: "parent" };
async function setup(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-control-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const env = { PLUGIN_DATA: dataDir, GEMINI_APP_RUN_STATE_DIR: dataDir };
  await fs.mkdir(path.join(dataDir, "tasks"));
  const state = raw => fs.writeFile(path.join(dataDir, "tasks", `${id}-${process.pid}.json`), JSON.stringify({task_id: id, pid: process.pid, ...raw}));
  const call = (name, args = {}, extra = {}) => runPreToolUse({ ...app, ...extra, toolCall: { name, args } }, env);
  const mcp = (tool, params = {}, server = "gemini-app") => call("call_mcp_tool", { ServerName: server, ToolName: tool, Arguments: JSON.stringify(params) });
  await saveSettingsPatch(dataDir, { autoDelegateHint: true, acknowledgeRisk: true });
  return {dataDir, env, call, mcp, state};
}

test("enabled App checks all tool calls, never grants permissions and never accepts textual overrides", async t => {
  const {call, mcp, dataDir} = await setup(t);
  for (const name of ["edit_file","write_file","write_to_file","multi_replace_file_content","apply_edits","run_checks","schedule","invoke_subagent","manage_subagents","generate_image","run_workflow","swarm","command_status","future_writer"]) {
    const r = await call(name, {Subagents: [{TypeName:"self"}]}, {lastUserInput:"本地直接做"});
    assert.equal(r.decision, "deny", name);
    assert.deepEqual(Object.keys(r).sort(), ["decision", "reason"]);
  }
  assert.equal((await mcp("edit", {}, "other")).decision,"deny");
  assert.equal((await mcp("dispatch", {brief_text:"x".repeat(1201)})).decision,"deny");
  assert.equal((await mcp("followup", {text:"check",independent_review:true})).decision,"deny");
  assert.deepEqual(await mcp("dispatch", {brief_text:"verify",independent_review:true}),{});
  assert.deepEqual(await mcp("followup", {text:"fix"}),{});
  for (const n of ["read_file", "ask_question", "update_steps"]) assert.deepEqual(await call(n),{});
  assert.deepEqual(await call("edit_file",{}, {hostSurface:"cli"}),{});
  await saveSettingsPatch(dataDir, {autoDelegateHint:false});
  assert.deepEqual(await call("write_file"),{});
});

test("command allowlist accepts exactly one installed waiter; status requires a confirmed event", async t => {
  const {call, mcp, state} = await setup(t);
  const line = buildWaitCommand(id);
  assert.deepEqual(await call("run_command",{CommandLine:line,WaitMsBeforeAsync:500}),{});
  assert.deepEqual(await call("run_command",{CommandLine:JSON.stringify(buildWaitCommand(`${id}-01`))}),{});
  for (const cmd of ["python build.py", "sh -c "+line, line+"\n", line+"; pwd", line+" --wait-seconds 0", line+" > out", "node /tmp/wait-task.mjs --task-id "+id]) {
    assert.equal((await call("run_command",{CommandLine:cmd})).decision,"deny");
  }
  assert.equal((await mcp("status",{all:true})).decision,"deny");
  await state({status:"running"});
  assert.equal((await mcp("status",{task_id:id})).decision,"deny");
  const legacy = await mcp("status",{task_id:String(process.pid)});
  assert.equal(legacy.decision,"deny");
  assert.ok(legacy.reason.includes(buildWaitCommand(id)), "PID-only receipt should recover the exact waiting command");
  await state({status:"done"});
  assert.deepEqual(await mcp("status",{task_id:id}),{});
  assert.equal((await mcp("status",{task_id:id,result_mode:"full"})).decision,"deny");
});

test("needs_attention wakes once without claiming completion or overriding terminal failure", async t => {
  const {state,dataDir} = await setup(t);
  await state({status:"running",app_state:"needs_attention"});
  const r = await waitForTask({taskId:id,stateDir:dataDir});
  assert.equal(r.reason,"needs_attention"); assert.equal(r.terminal,false); assert.equal(waitTaskExitCode(r),4);
  await state({status:"failed",app_state:"needs_attention"});
  assert.equal((await waitForTask({taskId:id,stateDir:dataDir})).reason,"terminal");
  let count=0;
  const delayed = await waitForTask({taskId:id,pollIntervalMs:1,probe:async()=> ++count > 20 ?
    {status:"done",taskStatus:"done",freshness:"current"} : {status:"worker_exited",taskStatus:"running",freshness:"current"}});
  assert.equal(delayed.reason,"terminal"); assert.equal(delayed.checks,21); assert.equal(waitTaskExitCode(delayed),0);
});

test("installed hook shape: deny is valid JSON on stdout, exit zero", async t => {
  const {env} = await setup(t);
  const root = fileURLToPath(new URL("../",import.meta.url));
  const hooks = JSON.parse(await fs.readFile(path.join(root,"hooks.json"),"utf8"))["geminidock-panel-delegation"];
  const group = hooks.PreToolUse[0]; assert.equal(group.matcher,"*");
  const input = JSON.stringify({...app,hookEventName:"PreToolUse",toolCall:{name:"edit_file",args:{Path:"never-written"}}});
  const child = spawnSync(group.hooks[0].command,{shell:true,cwd:root,input,env:{...process.env,...env},encoding:"utf8",timeout:4500});
  assert.equal(child.status,0,child.stderr); assert.equal(JSON.parse(child.stdout).decision,"deny");
});
