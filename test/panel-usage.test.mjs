import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHandlers } from "../sidecars/panel/server.mjs";
import { digest } from "../lib/turn-state.mjs";
import { createUsageReader, publicRequest, validConversation } from "../lib/panel-usage.mjs";

const sample = (at,remaining,reset=8000) => ({at, account:"PRIVATE",values:{"gemini-5h":{remaining,reset,debug:"PRIVATE"}, other:{remaining:0}}});
const record = () => ({startedAt:100,finishedAt:200,request:"PRIVATE",generations:2,input:"PRIVATE",
  blocked:{command:1,status:2},taskIds:["20270102-163017","PRIVATE"],models:["gemini-4-neon-low","/PRIVATE"],
  before:sample(101,1),after:sample(201,.985),quotaUsedPoints:{"gemini-5h":50},
  tokens:{input_tokens:{sum:123,samples:2},output_tokens:{sum:23,samples:1}}});

async function fixture(t) {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),"gdp-panel-stats-"));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const dataDir=path.join(home,"data");
  const dir=path.join(dataDir,"coordinator");
  await fs.mkdir(dir,{recursive:true});
  const name = id => path.join(dir,digest(id)+".json");
  let samples=0;
  const api=createHandlers({Response,home,dataDir,stateDir:path.join(home,"state"),reader:{
    readRecentTasks: async()=>({tasks:[],freshness:"current"}), readPool:async()=>({})
  },sampleQuota:async()=>{ samples++;return sample(300,.97); }});
  return {dir,api,name,dataDir,samples:()=>samples};
}

test("usage projection recomputes comparable changes; missing, reset and zero remain distinct",()=>{
  const t=publicRequest(record());
  assert.deepEqual(t.quotaUsedPoints,{"gemini-5h":1.5});
  assert.equal(t.blockedCount,3); assert.equal(t.generations,2);
  assert.equal(t.tokens.input_tokens,123);assert.equal(t.tokens.cache_read_tokens,null);assert.equal(t.tokensPartial,true);
  assert.doesNotMatch(JSON.stringify(t),/PRIVATE|debug|account|other/);
  assert.deepEqual(publicRequest({...record(),after:sample(201,1)}).quotaUsedPoints,{"gemini-5h":0});
  for(const after of [null,sample(201,.1,9000),sample(201,2),sample(201,.7,null)]) {
    assert.equal(publicRequest({...record(),after}).quotaUsedPoints,null);
  }
  assert.equal(publicRequest({startedAt:-1}),null);
});

test("state is session-scoped, bounded and read-only. Only explicit balance clicks reach quota CLI",async t=>{
  const f=await fixture(t);
  await fs.writeFile(f.name("active"),JSON.stringify({current:record(),history:Array.from({length:40},(_,i)=>({...record(),startedAt:i+1}))}));
  const get=id=>f.api["/api/state"]({conversationId:id});
  const one=await get("active");assert.equal(one.usage.scope,"conversation");
  assert.equal(one.usage.requests.length,25); assert.equal(one.usage.requests[1].startedAt,40);
  assert.doesNotMatch(JSON.stringify(one.usage),/PRIVATE|active|\.json/);
  assert.deepEqual((await get("other")).usage.requests,[]);
  assert.equal((await f.api["/api/state"]({})).usage.scope,"latest");
  for(let i=0;i<5;i++)await get("active");
  assert.equal(f.samples(),0);
  const [a,b]=await Promise.all([f.api["/api/quota"]({}),f.api["/api/quota"]({})]);
  assert.deepEqual(a,b);assert.equal(f.samples(),1);assert.doesNotMatch(JSON.stringify(a),/PRIVATE/);
  assert.equal((await get("active")).usage.requests[0].after.values["gemini-5h"].remaining,.985);
  assert.equal(f.samples(),1);
  const tmp=path.join(f.dir,"next");await fs.writeFile(tmp,JSON.stringify({current:{...record(),generations:12}}));
  await fs.rename(tmp,f.name("active"));assert.equal((await get("active")).usage.requests[0].generations,12);
  await fs.unlink(f.name("active"));assert.equal((await get("active")).usage.requests.length,0);
});

test("unreadable data, unknown scope and symlinks do not disclose other conversations",async t=>{
  const f=await fixture(t); const read=createUsageReader(f.dataDir);
  for (const id of ["", "../x", [],"a".repeat(101)]) assert.equal(validConversation(id),false);
  await fs.writeFile(f.name("bad"),"{"); assert.equal((await read("bad")).reason,"unavailable");
  await fs.writeFile(f.name("private"),JSON.stringify({current:record()}));
  await fs.symlink(f.name("private"),f.name("link")); assert.deepEqual((await read("link")).requests,[]);
  assert.deepEqual((await read("../private")).requests,[]);
});
