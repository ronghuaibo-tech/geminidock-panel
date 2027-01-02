import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { buildDelegationHint } from "../hooks/session-start.mjs";
import { buildPreInvocationReminder } from "../hooks/pre-invocation.mjs";
import { buildPolicyHint, buildWaitCommand, DELEGATION_POLICY } from "../lib/delegation-policy.mjs";

for (const model of ["Neon", "Helium"]) {
  test(`full guidance and short turn reminder preserve the coordinator boundary for ${model}`, () => {
    const full = buildDelegationHint(model);
    const short = buildPreInvocationReminder(model);
    assert.equal(full, buildPolicyHint(model));
    assert.equal(short, buildPolicyHint(model, {compact:true}));
    for (const text of [full, short]) {
      for (const phrase of ["gemini-app MCP dispatch", `model="${model}"`, "最终验收", "调研、实施、测试和返工", "原生子代理", "独立审查", "independent_review=true", 'result_mode="summary"']) assert.ok(text.includes(phrase), phrase);
      assert.doesNotMatch(text, /仍失败由你接手|持续用 status|你仍负责核对文件|主会话只汇总/);
    }
    for (const phrase of ["没有期限", "wait_command", "不要重派", "needs_attention", "wait-task.mjs", "WaitMsBeforeAsync=500", "不用 schedule", "证据不足不通过", "只读复核", "返工再审", buildWaitCommand()]) assert.ok(full.includes(phrase),phrase);
    assert.doesNotMatch(full, /wait_seconds|timeout_min|145|165/); assert.ok(full.length < 1100); assert.ok(short.length < 260);
  });
}

test("default wait is unlimited and acceptance is separate from the reviewer", () => {
  const p = DELEGATION_POLICY;
  assert.equal(p.execution,"gemini-first"); assert.equal(p.review,"separate-gemini-followup");
  assert.equal(p.acceptance,"antigravity"); assert.equal(p.handoff,"registered");
  assert.equal(p.taskTimeoutMinutes,0); assert.equal(p.waitSeconds,undefined); assert.equal(p.localWaitSeconds,null);
  assert.ok(Object.isFrozen(p));
});

test("distributed rule and skill do not claim local take-over or independent followup", async () => {
  const rule = await fs.readFile(new URL("../policy/gemini-client-first.md",import.meta.url),"utf8");
  const skill = await fs.readFile(new URL("../policy/gemini-app.SKILL.md",import.meta.url),"utf8");
  for (const text of [rule,skill]) {
    for (const p of ["最终验收", "independent_review=true", "复核", "返工", "原生子代理", "调研", "证据"]) assert.ok(text.includes(p),p);
    assert.doesNotMatch(text, /失败时直接接手|默认 followup 独立|--timeout [1-9]|timeout_min=[1-9]/);
  }
  assert.match(rule,/trigger: manual/); assert.match(rule,/不独立启用委派或建槽/);
  assert.match(skill,/Gemini 客户端内部及子代理不递归调用/);
  assert.match(skill,/result_mode="summary"/); assert.match(skill,/正文参数 text/);
});
