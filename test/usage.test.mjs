import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";
import { runPreToolUse } from "../hooks/pre-tool-use.mjs";
import { runUsage } from "../hooks/usage.mjs";
import { quotaSnapshot, quotaChange } from "../lib/task-usage.mjs";
import { saveSettingsPatch } from "../lib/settings.mjs";

function snapshot(fraction, at, reset = 10000) {
  const b = { id: "gemini-5h", remaining_fraction: fraction, reset_time: new Date(reset).toISOString() };
  return quotaSnapshot({ status:"SUCCESS",num_turns:0,command:{data:{email:"PRIVATE",groups:[{buckets:[b]}]}} }, at);
}
test("quota is a measured delta in percentage points; missing, replenished or reset buckets do not become zero",()=>{
  const before = snapshot(.95,1);
  assert.deepEqual(quotaChange(before, snapshot(.945,2)),{"gemini-5h":.5});
  assert.deepEqual(quotaChange(before, snapshot(.95,2)),{"gemini-5h":0});
  for (const after of [null,snapshot(.1,0),snapshot(.5,12000),snapshot(.1,2,11000),snapshot(1,2),snapshot(-1,2)]) assert.equal(quotaChange(before,after),null);
  assert.equal(quotaSnapshot({status:"ERROR"}),null);
  assert.doesNotMatch(JSON.stringify(before), /PRIVATE/);
});

test("real transcript shape: no extra sampling during tool loops, no data leakage, no forced continuation",async t=>{
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"gdp-usage-")));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir = path.join(root,"plugin_data/geminidock-panel");
  const id = "test-main"; const tid="20270101-190231";
  const transcriptPath=path.join(root,"brain",id,".system_generated/logs/transcript.jsonl");
  const env={PLUGIN_DATA:dir}; const model="gemini-4-neon-low";
  const p={hostSurface:"app",conversationId:id,transcriptPath,modelName:model,lastUserInput:"PRIVATE text"};
  await saveSettingsPatch(dir,{autoDelegateHint:true,acknowledgeRisk:true});
  await fs.mkdir(path.dirname(transcriptPath),{recursive:true});
  let index=0, samples=0;
  const row=(type,fields)=>fs.appendFile(transcriptPath,JSON.stringify({step_index:index++,type,...fields})+"\n");
  const sample=async()=>snapshot(.99-0.01*samples,++samples);
  const debut=async()=>runPreInvocation({...p,invocationNum:0,initialNumSteps:index},env,{sample});
  const stop=(idle=true)=>runUsage({...p,hookEventName:"Stop",fullyIdle:idle},env,{sample});
  const tool=(stepIdx,name,args={})=>runUsage({...p,hookEventName:"PostToolUse",stepIdx,toolCall:{name,args}},env);
  await row("USER_INPUT",{content:"PRIVATE input"});
  await Promise.all([debut(),debut()]); assert.equal(samples,1);
  await row("PLANNER_RESPONSE",{model,thinking:"PRIVATE reasoning",input_tokens:120,output_tokens:15,cache_read_tokens:95});
  const dispatch={ServerName:"gemini-app",ToolName:"dispatch",Arguments:{brief_text:"PRIVATE"}};
  await tool(2,"call_mcp_tool",dispatch); await tool(2,"call_mcp_tool",dispatch);
  await row("GENERIC",{source:"MODEL",content:`Created At: now\n{\n "task_id":"${tid}", "summary":"PRIVATE evidence"}`});
  await runPreInvocation({...p,invocationNum:1,initialNumSteps:index},env,{sample});
  const denied={...p,stepIdx:5,toolCall:{name:"invoke_subagent",args:{}}};
  assert.equal((await runPreToolUse(denied,env)).decision,"deny");
  await runUsage({...denied,hookEventName:"PostToolUse",error:"denied"},env);
  await tool(6,"edit_file",{Path:"PRIVATE path"}); await tool(7,"invoke_subagent",{Subagents:[{},{}]});
  await tool(8,"call_mcp_tool",{...dispatch,ToolName:"status"});
  await stop(false); assert.equal(samples,1);
  await row("PLANNER_RESPONSE",{model,input_tokens:40,output_tokens:5,cache_read_tokens:0});
  assert.deepEqual(await stop(),{}); assert.deepEqual(await stop(),{}); assert.equal(samples,2);
  await row("USER_INPUT",{content:"PRIVATE next"}); await debut(); assert.equal(samples,3);
  const report=fileURLToPath(new URL("../scripts/usage-report.mjs",import.meta.url));
  const raw=execFileSync(process.execPath,[report,"--json","--task-id",tid],{env:{...process.env,...env},encoding:"utf8"});
  const [turn]=JSON.parse(raw); assert.doesNotMatch(raw,/PRIVATE|test-main/);
  assert.equal(turn.generations,2); assert.equal(turn.dispatches,1); assert.equal(turn.directWork,1);
  assert.equal(turn.nativeAgents,2); assert.equal(turn.blocked.native,1); assert.equal(turn.statusQueries,1);
  assert.deepEqual(turn.quotaUsedPoints,{"gemini-5h":1});
  assert.deepEqual(turn.tokens,{input_tokens:{sum:160,samples:2},output_tokens:{sum:20,samples:2},cache_read_tokens:{sum:95,samples:2}});
});
