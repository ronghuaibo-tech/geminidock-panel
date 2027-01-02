import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWaitCommand } from "../lib/delegation-policy.mjs";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";
import { runSessionStart } from "../hooks/session-start.mjs";
import { isSubagentContext } from "../lib/host-surface.mjs";
import { saveSettingsPatch } from "../lib/settings.mjs";

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"dock-turn-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dataDir = path.join(root,"plugin_data/geminidock-panel");
  const id = "alpha-agent";
  const transcriptPath = path.join(root,"brain",id,".system_generated/logs/transcript.jsonl");
  await fs.mkdir(path.dirname(transcriptPath),{recursive:true});
  await saveSettingsPatch(dataDir,{autoDelegateHint:true,acknowledgeRisk:true});
  const payload = {hostSurface:"app",conversationId:id,rootConversationId:id,transcriptPath,lastUserInput:"PRIVATE brief",workspacePaths:[path.join(root,"example")]};
  let syncs = 0;
  const deps = {dataDir,sample:async()=>null,syncAccount:async ({workspaces})=>{assert.deepEqual(workspaces,payload.workspacePaths);syncs++;}};
  const pre = (fields={},options={})=>runPreInvocation({...payload,invocationNum:0,...fields},{},{...deps,...options});
  return {dataDir,transcriptPath,id,payload,pre,deps,syncs:()=>syncs};
}

test("real child IDs suppress both hooks and account/slot side effects", async t=>{
  const {payload,pre,deps,syncs}=await setup(t);
  const child = {...payload,conversationId:"child"};
  assert.equal(isSubagentContext(child,{}),true);
  assert.equal(isSubagentContext({root_conversation_id:"r",conversation_id:"c"},{}),true);
  assert.equal(isSubagentContext({rootConversationId:"r"},{ANTIGRAVITY_CONVERSATION_ID:"c"}),true);
  assert.equal(isSubagentContext(payload,{}),false);
  assert.deepEqual(await runSessionStart(child,{},deps),{});
  assert.deepEqual(await pre(child),{}); assert.equal(syncs(),0);
});

test("one startup injection, one per changed request or policy, never per tool step",async t=>{
  const {payload,pre,deps,syncs,dataDir}=await setup(t);
  assert.ok((await runSessionStart(payload,{},deps)).injectSteps);
  assert.deepEqual(await pre({initialNumSteps:2}),{});
  for(let i=1;i<8;i++) assert.deepEqual(await pre({invocationNum:i,initialNumSteps:2+i}),{});
  assert.equal(syncs(),9,"dedup does not change auto-prepare eligibility");
  const second={initialNumSteps:22};
  const outputs=await Promise.all([pre(second),pre(second),pre(second)]);
  assert.equal(outputs.filter(x=>x.injectSteps).length,1);
  assert.ok(outputs.find(x=>x.injectSteps).injectSteps[0].systemMessage.systemMessage.length<260);
  assert.ok((await pre({...second,invocationNum:5},{policyVersion:"v2"})).injectSteps);
  assert.deepEqual(await pre({...second,invocationNum:6},{policyVersion:"v2"}),{});
  assert.ok((await pre({conversationId:"other",rootConversationId:"other"})).injectSteps);
  await saveSettingsPatch(dataDir,{requestedModel:"Helium"});
  assert.match((await pre(second)).injectSteps[0].systemMessage.systemMessage,/Helium/);
  for (const file of await fs.readdir(path.join(dataDir,"coordinator"))) {
    if (file.endsWith(".json")) assert.doesNotMatch(await fs.readFile(path.join(dataDir,"coordinator",file),"utf8"),/PRIVATE|alpha-agent|example/);
  }
});

test("only the observed sole background wait launch suppresses a redundant model tick",async t=>{
  const {transcriptPath,id,pre}=await setup(t);
  const command=buildWaitCommand("20000104-030000");
  const steps=[{type:"USER_INPUT",step_index:0},{type:"PLANNER_RESPONSE",step_index:1,tool_calls:[{name:"run_command",args:{CommandLine:JSON.stringify(command)}}]},
    {type:"GENERIC",source:"MODEL",status:"RUNNING",step_index:2,content:`Created At: now\nTool is running as a background task with task id: ${id}/task-2\nTask Description: ${command}\n`}];
  const publish=()=>fs.writeFile(transcriptPath,steps.map(s=>JSON.stringify(s)).join("\n")+"\n");
  await publish();
  assert.deepEqual(await pre({invocationNum:1,initialNumSteps:3}),{terminationBehavior:"terminate"});
  assert.ok((await pre({invocationNum:0,initialNumSteps:3})).injectSteps);
  steps.push({type:"SYSTEM_MESSAGE",source:"SYSTEM",step_index:3,content:`sender=${id}/task-2 finished with result:`});
  await publish();
  assert.deepEqual(await pre({initialNumSteps:4}),{});
  steps.push({type:"USER_INPUT",step_index:4}); await publish();
  assert.ok((await pre({initialNumSteps:5})).injectSteps);
});
