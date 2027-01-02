import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  detectHostSurface,
  detectSessionKind,
  isSubagentContext
} from "../lib/host-surface.mjs";
import { HOOK_SCOPE, appendObservation, buildObservationRecord, isHookScopeVerified, readObservations } from "../lib/hook-scope.mjs";
import { buildDelegationHint, runSessionStart } from "../hooks/session-start.mjs";
import { buildPreInvocationReminder, runPreInvocation } from "../hooks/pre-invocation.mjs";
import { saveSettingsPatch } from "../lib/settings.mjs";

const APP_PAYLOAD = {
  source: "startup",
  transcript_path: "/Users/u/.gemini/antigravity/conversations/fixture-session.jsonl",
  cwd: "/Users/u/project",
  prompt: "SECRET user text"
};

const VERIFIED_APP_NEW = {
  status: "verified",
  verified: [{ surface: "app", sessionKinds: ["new"] }],
  note: "test"
};

const PENDING_SCOPE = { status: "pending-m0", verified: [], note: "test" };

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "gdp-hook-"));
}

async function enableHint(dataDir) {
  const res = await saveSettingsPatch(dataDir, { autoDelegateHint: true, acknowledgeRisk: true, requestedModel: "Helium" });
  assert.equal(res.ok, true);
}

test("host surface detection: explicit > path layout > unknown", () => {
  assert.equal(detectHostSurface({ host_surface: "ide" }), "ide");
  assert.equal(detectHostSurface({ metadata: { host_surface: "cli" } }), "cli");
  assert.equal(detectHostSurface(APP_PAYLOAD), "app");
  assert.equal(
    detectHostSurface({ transcript_path: "/Users/u/.gemini/antigravity-ide/sessions/x.trace" }),
    "ide"
  );
  assert.equal(detectHostSurface({ transcript_path: "/Users/u/.gemini/antigravity-cli/x.jsonl" }), "cli");
  assert.equal(detectHostSurface({ cwd: "/x" }), "unknown");
  assert.equal(detectHostSurface({ host_surface: "phone" }), "unknown");
});

test("session kind and subagent detection", () => {
  assert.equal(detectSessionKind({ source: "startup" }), "new");
  assert.equal(detectSessionKind({ source: "resume" }), "resume");
  assert.equal(detectSessionKind({}), "unknown");
  assert.equal(isSubagentContext({}, { ANTIGRAVITY_PARENT_CONVERSATION_ID: "c_1" }), true);
  assert.equal(isSubagentContext({ subagent: true }), true);
  assert.equal(isSubagentContext({}, {}), false);
});

test("scope gating: pending-m0 never injects; only verified surface/kind injects", () => {
  assert.equal(isHookScopeVerified("app", "new", PENDING_SCOPE), false);
  assert.equal(isHookScopeVerified("app", "unknown", PENDING_SCOPE), false);
  assert.equal(isHookScopeVerified("app", "new", VERIFIED_APP_NEW), true);
  assert.equal(isHookScopeVerified("app", "resume", VERIFIED_APP_NEW), false);
  assert.equal(isHookScopeVerified("ide", "new", VERIFIED_APP_NEW), false);
  assert.equal(isHookScopeVerified("unknown", "new", VERIFIED_APP_NEW), false);
  // M0-5 result: the App surface is verified for whatever SessionStart fires
  // on (the payload has no kind field, so kind is "unknown").
  assert.equal(HOOK_SCOPE.status, "verified");
  assert.equal(isHookScopeVerified("app", "unknown", HOOK_SCOPE), true);
  assert.equal(isHookScopeVerified("ide", "unknown", HOOK_SCOPE), false);
  assert.equal(isHookScopeVerified("cli", "new", HOOK_SCOPE), false);
});

test("no payload → {} and a sanitised observation", async () => {
  const dataDir = await tmpDir();
  try {
    const out = await runSessionStart("", { PLUGIN_DATA: dataDir }, { dataDir });
    assert.deepEqual(out, {});
    const obs = await readObservations(dataDir);
    assert.equal(obs.length, 1);
    assert.equal(obs[0].decided, "skip");
    assert.equal(obs[0].reason, "no_payload");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("pending M0 scope: even an enabled+acknowledged setting does not inject", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    const out = await runSessionStart(JSON.stringify(APP_PAYLOAD), {}, { dataDir, scope: PENDING_SCOPE });
    assert.deepEqual(out, {});
    const obs = await readObservations(dataDir);
    assert.equal(obs[0].reason, "scope_pending_m0");
    assert.equal(obs[0].surface, "app");
    assert.equal(obs[0].kind, "new");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("verified scope + enabled + acknowledged → injects a short hint with the requested model", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    const out = await runSessionStart(JSON.stringify(APP_PAYLOAD), {}, { dataDir, scope: VERIFIED_APP_NEW });
    assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
    const text = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(text.includes("「Helium」"));
    assert.ok(text.includes("gemini-app"));
    assert.ok(text.includes("不要重派"));
    assert.ok(text.includes("自包含 brief"));
    assert.ok(text.includes("不要使用 Magpie"));
    assert.ok(text.includes("prepare-pool"), "hint tells the agent how to recover from a missing slot");
    assert.ok(text.includes("不要等待用户再次手动派发"), "qualified tasks should be dispatched without another manual request");
    assert.ok(text.length < 1400, "hint stays bounded");
    assert.ok(!JSON.stringify(out).includes("SECRET"));
    const obs = await readObservations(dataDir);
    assert.equal(obs[0].decided, "inject");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("subagent, unverified surface and disabled hint all skip with distinct reasons", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    const cases = [
      [{ ...APP_PAYLOAD, subagent: true }, {}, "subagent_context"],
      [{ ...APP_PAYLOAD, transcript_path: "/Users/u/.gemini/antigravity-cli/x.jsonl" }, {}, "scope_unverified"],
      [{ ...APP_PAYLOAD, source: "resume" }, {}, "scope_unverified"]
    ];
    for (const [payload, env, reason] of cases) {
      const out = await runSessionStart(JSON.stringify(payload), env, { dataDir, scope: VERIFIED_APP_NEW });
      assert.deepEqual(out, {});
      const obs = await readObservations(dataDir, { limit: 1 });
      assert.equal(obs[0].reason, reason);
    }
    const off = await saveSettingsPatch(dataDir, { autoDelegateHint: false });
    assert.equal(off.ok, true);
    const out = await runSessionStart(JSON.stringify(APP_PAYLOAD), {}, { dataDir, scope: VERIFIED_APP_NEW });
    assert.deepEqual(out, {});
    assert.equal((await readObservations(dataDir, { limit: 1 }))[0].reason, "hint_disabled");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("corrupt settings → no injection, reason settings_corrupt, hook never throws", async () => {
  const dataDir = await tmpDir();
  try {
    await fs.writeFile(path.join(dataDir, "settings.json"), "{broken");
    const out = await runSessionStart(JSON.stringify(APP_PAYLOAD), {}, { dataDir, scope: VERIFIED_APP_NEW });
    assert.deepEqual(out, {});
    assert.equal((await readObservations(dataDir, { limit: 1 }))[0].reason, "settings_corrupt");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("observation log never records payload values", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    await runSessionStart(
      JSON.stringify({ ...APP_PAYLOAD, cwd: "/Users/u/secret-project", transcript_path: "/Users/u/.gemini/antigravity/conversations/x.jsonl" }),
      { ANTIGRAVITY_CONVERSATION_ID: "sidebar.conversation.c_SECRET" },
      { dataDir, scope: VERIFIED_APP_NEW }
    );
    const raw = await fs.readFile(path.join(dataDir, "hook-observations.jsonl"), "utf8");
    assert.ok(!raw.includes("SECRET"));
    assert.ok(!raw.includes("secret-project"));
    assert.ok(!raw.includes("fixture-session"));
    assert.ok(raw.includes('"hasConversationId":true'));
    assert.ok(raw.includes('"transcript_path"'), "key names are recorded for M0-5 evidence");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("a long run of skips never evicts the last delivered hint", async () => {
  const dataDir = await tmpDir();
  try {
    const record = (decided, reason) => buildObservationRecord({ event: "PreInvocation", surface: "app", kind: "unknown", decided, reason });
    await appendObservation(dataDir, record("inject", "ok"));
    for (let i = 0; i < 700; i += 1) await appendObservation(dataDir, record("skip", "already_notified"));
    const all = await readObservations(dataDir, { limit: Infinity });
    assert.ok(all.length < 700, "the log was compacted");
    assert.equal(all.filter((o) => o.decided === "inject").length, 1);
    assert.equal(all[0].decided, "skip");
    assert.ok((await fs.stat(path.join(dataDir, "hook-observations.jsonl"))).size <= 64 * 1024);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("buildDelegationHint mentions the model and the no-redispatch rule", () => {
  const t = buildDelegationHint("Neon");
  assert.ok(t.includes("「Neon」"));
  assert.ok(t.includes("不要读取或复述 Gemini 的隐藏思维链"));
  assert.ok(t.includes("不预做方案"), "the host does not solve the task before delegation");
  assert.ok(t.includes("自包含 brief"));
  assert.ok(t.includes("status"), "the hint keeps the running-task recovery path");
  assert.ok(t.includes("用户禁止委派时不派发"), "honor opt-out without unlocking tool writes");
});

test("M0-5 observed App payload (no session-kind field) injects under the verified App scope", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    // Key set copied from the real observation of 2026-12-29 (no `source`/kind).
    const payload = {
      artifactDirectoryPath: "/Users/u/.gemini/antigravity/brain/00000000-0000",
      conversationId: "00000000-0000-4000-8000-000000000001",
      cwd: "/Users/u/project",
      hookEventName: "SessionStart",
      lastUserInput: "hi",
      modelName: "Helium",
      rootConversationId: "00000000-0000-4000-8000-000000000001",
      transcriptPath: "/Users/u/.gemini/antigravity/conversations/00000000.jsonl",
      workspacePaths: ["/Users/u/project"]
    };
    const out = await runSessionStart(JSON.stringify(payload), {}, { dataDir, autoPrepare: async () => ({ action: "stub" }) });
    assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
    assert.ok(out.injectSteps[0].systemMessage.systemMessage.includes("「Helium」"));
    const obs = await readObservations(dataDir, { limit: 1 });
    assert.equal(obs[0].surface, "app");
    assert.equal(obs[0].kind, "unknown");
    assert.equal(obs[0].subagent, false);
    assert.equal(obs[0].decided, "inject");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("PreInvocation reminder: injects per turn only when verified + enabled + acknowledged", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    const start = { ...APP_PAYLOAD, conversationId: "a1", invocationNum: 0, lastUserInput: "帮我整理这组文件" };
    const out = await runPreInvocation(JSON.stringify(start), {}, { dataDir });
    assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
    const text = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(text.includes("「Helium」"));
    assert.ok(text.includes("直接调用 gemini-app MCP dispatch"));
    assert.ok(text.includes("自包含 brief"));
    assert.ok(text.includes("不要等待用户再次手动派发"));
    assert.ok(text.length < 1100, "session with no prior hint receives the full policy once");
    const obs = await readObservations(dataDir, { limit: 1 });
    assert.equal(obs[0].event, "PreInvocation");
    assert.equal(obs[0].decided, "inject");

    await saveSettingsPatch(dataDir, { autoDelegateHint: false });
    assert.deepEqual(await runPreInvocation(JSON.stringify(APP_PAYLOAD), {}, { dataDir }), {});
    assert.equal((await readObservations(dataDir, { limit: 1 }))[0].reason, "hint_disabled");

    await saveSettingsPatch(dataDir, { autoDelegateHint: true });
    assert.deepEqual(await runPreInvocation(JSON.stringify({ ...APP_PAYLOAD, subagent: true }), {}, { dataDir }), {});
    assert.equal((await readObservations(dataDir, { limit: 1 }))[0].reason, "subagent_context");

    const ide = await runPreInvocation(JSON.stringify({ ...APP_PAYLOAD, transcript_path: "/Users/u/.gemini/antigravity-cli/x.jsonl" }), {}, { dataDir });
    assert.deepEqual(ide, {});
    assert.equal((await readObservations(dataDir, { limit: 1 }))[0].reason, "scope_unverified");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("an expired confirmation asks the user once per request, then confirming restores the full policy", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    const file = path.join(dataDir, "settings.json");
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...saved, riskAcknowledgementVersion: 1 }));
    let syncs = 0;
    const deps = { dataDir, syncAccount: async () => { syncs += 1; } };
    const payload = { ...APP_PAYLOAD, conversationId: "a1", lastUserInput: "核对合成测试样例", workspacePaths: ["/Users/u/project"] };
    const pre = (extra) => runPreInvocation(JSON.stringify({ ...payload, ...extra }), {}, deps);
    const textOf = (out) => out.injectSteps[0].systemMessage.systemMessage;

    const started = textOf(await runSessionStart(JSON.stringify(payload), {}, deps));
    assert.match(started, /查看并确认/);
    assert.doesNotMatch(started, /MCP dispatch/);
    assert.equal((await readObservations(dataDir, { limit: 1 }))[0].reason, "risk_not_acknowledged");
    assert.deepEqual(await pre({ invocationNum: 0 }), {}, "SessionStart already told this request");
    assert.deepEqual(await pre({ invocationNum: 1 }), {}, "tool results do not repeat the notice");
    assert.match(textOf(await pre({ invocationNum: 0, lastUserInput: "继续" })), /查看并确认/);
    assert.equal(syncs, 0, "account and slot work waits for consent");

    assert.equal((await saveSettingsPatch(dataDir, { autoDelegateHint: true, acknowledgeRisk: true })).ok, true);
    const resumed = textOf(await pre({ invocationNum: 1, lastUserInput: "继续" }));
    assert.match(resumed, /MCP dispatch/);
    assert.doesNotMatch(resumed, /查看并确认/);
    assert.equal(syncs, 1);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("buildPreInvocationReminder is short and keeps the override clause", () => {
  const t = buildPreInvocationReminder("Neon");
  assert.ok(t.includes('model="Neon"'));
  assert.ok(t.includes("用户禁止委派时不派发"));
  assert.ok(t.includes("直接调用 gemini-app MCP dispatch"));
  assert.ok(t.length < 260);
});

test("both hooks hand the conversation workspace to auto slot creation on inject", async () => {
  const dataDir = await tmpDir();
  try {
    await enableHint(dataDir);
    const payload = { ...APP_PAYLOAD, workspacePaths: ["/Users/u/project"] };
    let sessionOpts = null;
    let preOpts = null;
    await runSessionStart(JSON.stringify(payload), {}, { dataDir, autoPrepare: async (opts) => { sessionOpts = opts; return { action: "spawned" }; } });
    await runPreInvocation(JSON.stringify(payload), {}, { dataDir, autoPrepare: async (opts) => { preOpts = opts; return { action: "spawned" }; } });
    assert.deepEqual(sessionOpts.workspaces, ["/Users/u/project"]);
    assert.deepEqual(preOpts.workspaces, ["/Users/u/project"]);
    assert.ok(sessionOpts.stateDir && sessionOpts.dataDir === dataDir);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
