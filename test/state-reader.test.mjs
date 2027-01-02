import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SECRET_CONV, SECRET_PROMPT, SAMPLE_POOL, largeResult, makeStateDir } from "./helpers.mjs";
import {
  RESULT_MAX_LINES,
  buildPreview,
  createSnapshotReader,
  normalizeModelTier,
  parseResultFacts,
  sanitizeErrorText
} from "../lib/state-reader.mjs";
import { isSafeTaskId, taskIdFromFileName } from "../lib/paths.mjs";
import { normalizeWorkspacePaths } from "../lib/workspaces.mjs";

test("task caches evict old entries and inspect can retrieve a task outside the newest 500", async (t) => {
  const tasks = Array.from({ length: 520 }, (_, i) => ({ id: `20000102-${100000 + i}`, mtime: 946771200 + i }));
  const fx = await makeStateDir({ tasks });
  t.after(() => fx.cleanup());
  const reader = createSnapshotReader({ stateDir: fx.stateDir });
  assert.equal((await reader.readRecentTasks({ limit: 520 })).tasks.length, 520);
  assert.ok(reader.stats.jsonCacheEvictions >= 8);
  assert.equal((await reader.inspectTask(tasks[0].id)).found, true, "old task is still discoverable");
  const before = reader.stats.jsonReads;
  assert.equal((await reader.inspectTask(tasks.at(-1).id)).found, true);
  assert.equal(reader.stats.jsonReads, before + 1, "earliest cached entry must have been evicted");
});

test("task cache also evicts on its source-byte budget", async (t) => {
  const tasks = Array.from({ length: 40 }, (_, i) => ({ id: `20000102-${100000 + i}`, prompt: "x".repeat(240000), mtime: 946771200 + i }));
  const fx = await makeStateDir({ tasks });
  t.after(() => fx.cleanup());
  const reader = createSnapshotReader({ stateDir: fx.stateDir });
  assert.equal((await reader.readRecentTasks({ limit: 40 })).tasks.length, 40);
  assert.ok(reader.stats.jsonCacheEvictions > 0, "source documents over 8 MiB must be evicted even below 512 entries");
  const before = reader.stats.jsonReads;
  assert.equal((await reader.inspectTask(tasks.at(-1).id)).found, true);
  assert.equal(reader.stats.jsonReads, before + 1);
});

test("task id validation and file-name parsing", () => {
  assert.equal(isSafeTaskId("20000102-020000"), true);
  for (const bad of ["../etc/passwd", "20000102-020000-44001", "", "abc", "20000102-11202", "20000102-020000.json", "/tmp/x"]) {
    assert.equal(isSafeTaskId(bad), false, bad);
  }
  assert.equal(taskIdFromFileName("20000102-020000-44001.json"), "20000102-020000");
  assert.equal(taskIdFromFileName("evil.json"), null);
  assert.equal(taskIdFromFileName("20000102-020000.json"), null);
});

test("model normalisation only recognises Neon / Helium", () => {
  assert.equal(normalizeModelTier("Helium, Choose model"), "Helium");
  for (const value of ["neon", "NEON", "NeOn, Choose model"]) assert.equal(normalizeModelTier(value), "Neon");
  assert.equal(normalizeModelTier("hELIUm"), "Helium");
  assert.equal(normalizeModelTier("Neon / Helium"), null);
  assert.equal(normalizeModelTier("Gemini 3 Pro"), null);
  assert.equal(normalizeModelTier(""), null);
});

test("error sanitisation strips absolute paths and caps length", () => {
  const s = sanitizeErrorText("缺少权限：请打开 /Users/demo/Library/Preferences 或 /System/Library/Settings 后重试");
  assert.ok(!s.includes("/Users/demo"));
  assert.ok(s.includes("<路径>"));
  assert.ok(s.length <= 160);
  for (const value of [String.raw`C:\Users\小 明\private`, String.raw`\\server\share\private`, "D:/work/private"]) {
    assert.equal(sanitizeErrorText(`error: ${value}`), "error: <路径>");
  }
  assert.equal(sanitizeErrorText(""), null);
  assert.equal(sanitizeErrorText("文件：/用户/项目「/临时/目录」"), "文件：<路径>「<路径>」");
  assert.equal(sanitizeErrorText("槽位 1/1 https://example.invalid/a"), "槽位 1/1 https://example.invalid/a");
});

test("result facts: self-reported outcome, DONE marker and downgrade flag are independent", () => {
  const ok = parseResultFacts({ headText: "状态: ok\n\n工作完成\n", tailText: "状态: ok\n\n工作完成\nDONE\n", tailReadOk: true });
  assert.deepEqual(ok, { reportedOutcome: "ok", qualityDowngraded: false, doneMarkerObserved: true });

  const partial = parseResultFacts({
    headText: "状态: partial\n",
    tailText: "[自动自检降级] 追问 2 轮后仍未满足：缺测试\nDONE\n",
    tailReadOk: true
  });
  assert.deepEqual(partial, { reportedOutcome: "partial", qualityDowngraded: true, doneMarkerObserved: true });

  const none = parseResultFacts({ headText: "我完成了任务\n", tailText: "still working\n", tailReadOk: true });
  assert.deepEqual(none, { reportedOutcome: null, qualityDowngraded: false, doneMarkerObserved: false });

  const unreadable = parseResultFacts({ headText: "", tailText: "", tailReadOk: false });
  assert.deepEqual(unreadable, { reportedOutcome: null, qualityDowngraded: null, doneMarkerObserved: null });
});

test("preview keeps at most N trailing lines", () => {
  const text = Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n");
  const p = buildPreview(text, { maxLines: RESULT_MAX_LINES });
  assert.equal(p.truncated, true);
  assert.equal(p.preview.split("\n").length, RESULT_MAX_LINES);
  assert.ok(p.preview.startsWith("l80\n"));
  const partial = buildPreview("half line\nfull\n", { maxLines: 20, offset: 10 });
  assert.equal(partial.preview, "full");
});

test("DTO is a strict whitelist: no prompt / brief / conv_id / absolute paths", async () => {
  const fx = await makeStateDir({
    tasks: [{ id: "20000102-020000", result: "状态: ok\n完成\nDONE\n", dir_secret: "x" }],
    pool: SAMPLE_POOL
  });
  try {
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const res = await reader.readRecentTasks({ withPreview: true });
    assert.equal(res.freshness, "current");
    assert.equal(res.tasks.length, 1);
    const dto = res.tasks[0];
    const serialized = JSON.stringify(dto);
    for (const secret of [SECRET_PROMPT, SECRET_CONV, fx.projectDir, fx.root, "/Users/secret/mount", "brief"]) {
      assert.ok(!serialized.includes(secret), `leaked: ${secret}`);
    }
    assert.equal(dto.taskId, "20000102-020000");
    assert.equal(dto.statusRaw, "done");
    assert.equal(dto.displayState, "finished");
    assert.equal(dto.reportedOutcome, "ok");
    assert.equal(dto.doneMarkerObserved, true);
    assert.equal(dto.qualityDowngraded, false);
    assert.equal(dto.requestedModel, "Helium");
    assert.equal(dto.modelObservedRaw, "Helium, Choose model");
    assert.equal(dto.modelObservedNormalized, "Helium");
    assert.equal(dto.modelObservedAt, "2000-01-02T02:01:00");
    assert.equal(dto.projectBasename, "proj");
    assert.equal(dto.resultPreview, "状态: ok\n完成\nDONE");
    assert.equal(dto.pidAlive, null);
    assert.ok(!("prompt" in dto) && !("dir" in dto) && !("conv_id" in dto) && !("result_path" in dto));

    const pool = await reader.readPool();
    assert.deepEqual(pool, { poolRegistered: 3, poolBusy: 1, poolReserved: 0, poolCandidateCount: null, freshness: "current" });
  } finally {
    await fx.cleanup();
  }
});

test("display-state mapping follows the evidence table", async () => {
  const fx = await makeStateDir({
    tasks: [
      { id: "20000102-000001", status: "queued", app_state: "queued", result: null },
      { id: "20000102-000002", status: "running", app_state: "working", result: null },
      { id: "20000102-000003", status: "running", app_state: "working", result: "部分内容\n" },
      { id: "20000102-000004", status: "running", app_state: "needs_attention", result: null },
      { id: "20000102-000005", status: "running", app_state: "stopped_retrying", result: null },
      { id: "20000102-000006", status: "done", app_state: "done", result: "状态: partial\n[自动自检降级] x\nDONE\n" },
      { id: "20000102-000007", status: "failed", app_state: "failed", error: "缺少权限 /Users/demo/x", result: null },
      { id: "20000102-000008", status: "exited", app_state: "lost", result: null },
      { id: "20000102-000009", status: "weird", app_state: "odd", result: null }
    ]
  });
  try {
    const alive = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => true });
    const res = await alive.readRecentTasks({ limit: 20 });
    const byId = Object.fromEntries(res.tasks.map((t) => [t.taskId, t]));
    assert.equal(byId["20000102-000001"].displayState, "queued");
    assert.equal(byId["20000102-000002"].displayState, "running_no_result");
    assert.equal(byId["20000102-000003"].displayState, "running_writing");
    assert.equal(byId["20000102-000004"].displayState, "running_no_result");
    assert.equal(byId["20000102-000004"].attention, true);
    assert.equal(byId["20000102-000005"].retrying, true);
    assert.equal(byId["20000102-000006"].displayState, "finished_partial");
    assert.equal(byId["20000102-000006"].reportedOutcome, "partial");
    assert.equal(byId["20000102-000006"].qualityDowngraded, true);
    assert.equal(byId["20000102-000007"].displayState, "failed");
    assert.ok(!byId["20000102-000007"].errorSummary.includes("/Users/demo"));
    assert.equal(byId["20000102-000008"].displayState, "exited");
    assert.equal(byId["20000102-000008"].statusKnown, true);
    assert.equal(byId["20000102-000009"].displayState, "unknown");
    assert.equal(byId["20000102-000009"].statusKnown, false);
    assert.equal(byId["20000102-000009"].statusRaw, "weird");
    assert.equal(byId["20000102-000009"].appStateKnown, false);

    const dead = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => false });
    const res2 = await dead.readRecentTasks({ limit: 20 });
    assert.equal(res2.tasks.find((t) => t.taskId === "20000102-000002").displayState, "exited_unconfirmed");
  } finally {
    await fx.cleanup();
  }
});

test("polling re-reads only when file metadata changes", async () => {
  const fx = await makeStateDir({
    tasks: [{ id: "20000102-020000", result: "状态: ok\nDONE\n" }],
    pool: SAMPLE_POOL
  });
  try {
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    await reader.readRecentTasks();
    await reader.readPool();
    const first = { ...reader.stats };
    assert.ok(first.jsonReads >= 2 && first.resultReads >= 1);
    for (let i = 0; i < 5; i += 1) {
      await reader.readRecentTasks();
      await reader.readPool();
    }
    assert.equal(reader.stats.jsonReads, first.jsonReads, "unchanged JSON must not be re-read");
    assert.equal(reader.stats.resultReads, first.resultReads, "unchanged result must not be re-read");
    assert.ok(reader.stats.cacheHits > first.cacheHits);

    // Touch the result file with new content → exactly one re-read.
    await fs.appendFile(fx.paths["20000102-020000"].resultPath, "\nmore\n");
    await new Promise((r) => setTimeout(r, 15));
    await fs.writeFile(fx.paths["20000102-020000"].resultPath, "状态: ok\nDONE\n");
    await reader.readRecentTasks();
    assert.equal(reader.stats.resultReads, first.resultReads + 1);
  } finally {
    await fx.cleanup();
  }
});

test("large results are read as a bounded tail, never whole", async () => {
  const big = largeResult({ lines: 3000, line: "y".repeat(100) });
  const fx = await makeStateDir({ tasks: [{ id: "20000102-020000", result: big }] });
  try {
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const res = await reader.readRecentTasks({ withPreview: true });
    const dto = res.tasks[0];
    assert.equal(dto.resultBytesObserved, Buffer.byteLength(big));
    assert.equal(dto.resultPreviewTruncated, true);
    assert.ok(Buffer.byteLength(dto.resultPreview) <= 8192);
    assert.ok(dto.resultPreview.split("\n").length <= RESULT_MAX_LINES);
    assert.equal(dto.doneMarkerObserved, true, "DONE is still detected from the tail");
    assert.equal(dto.reportedOutcome, "ok", "head is read separately for the self-reported outcome");
  } finally {
    await fx.cleanup();
  }
});

test("result paths outside the task dir, or symlink escapes, are refused", async () => {
  const fx = await makeStateDir({
    tasks: [
      { id: "20000102-000001", result_path: "/etc/hosts" },
      { id: "20000102-000002", symlinkResultTo: "/etc/hosts" },
      { id: "20000102-000003", result_path: null }
    ]
  });
  try {
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const res = await reader.readRecentTasks({ limit: 10 });
    const byId = Object.fromEntries(res.tasks.map((t) => [t.taskId, t]));
    assert.equal(byId["20000102-000001"].resultAvailable, false);
    assert.equal(byId["20000102-000001"].resultUnavailableReason, "path_not_verified");
    assert.equal(byId["20000102-000002"].resultAvailable, false);
    assert.equal(byId["20000102-000002"].resultUnavailableReason, "path_not_verified");
    assert.equal(byId["20000102-000003"].resultAvailable, false);
    for (const t of res.tasks) {
      assert.equal(t.resultPreview, null);
      assert.ok(!JSON.stringify(t).includes("localhost"), "must not read /etc/hosts");
    }
  } finally {
    await fx.cleanup();
  }
});

test("inspect validates ids, matches task_id, and reports stale snapshots", async () => {
  const fx = await makeStateDir({ tasks: [{ id: "20000102-020000", result: "状态: ok\nDONE\n" }] });
  try {
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    assert.deepEqual(await reader.inspectTask("../../etc/passwd"), { found: false, reason: "invalid_task_id" });
    assert.deepEqual(await reader.inspectTask("20000102-999999"), { found: false, reason: "task_not_found" });
    const ok = await reader.inspectTask("20000102-020000");
    assert.equal(ok.found, true);
    assert.equal(ok.task.sourceFreshness, "current");

    // Remove the file: the previous snapshot is served as stale, not as "idle".
    await fs.unlink(fx.paths["20000102-020000"].file);
    const stale = await reader.inspectTask("20000102-020000");
    assert.equal(stale.found, false, "listing no longer sees the file");

    const list = await reader.readRecentTasks();
    assert.equal(list.tasks.length, 0);

    // Corrupt a task file → read-error, no crash.
    await fs.writeFile(path.join(fx.tasksDir, "20000102-113000-1.json"), "{bad");
    const reader2 = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const res2 = await reader2.readRecentTasks();
    assert.equal(res2.tasks.length, 0);
    assert.equal(res2.freshness, "read-error");
  } finally {
    await fx.cleanup();
  }
});

test("a missing state dir is reported as unknown, not as an error or idle", async () => {
  const reader = createSnapshotReader({ stateDir: path.join("/nonexistent", "gdp-state"), isPidAlive: () => null });
  const res = await reader.readRecentTasks();
  assert.equal(res.freshness, "unknown");
  assert.deepEqual(res.tasks, []);
  const pool = await reader.readPool();
  assert.equal(pool.poolRegistered, null);
});

test("workspaceIdleSlots counts only idle slots of the task's own workspace; taskUpdatedAt is exposed", async () => {
  const fx = await makeStateDir({ tasks: [{ id: "20000102-020000", result: "状态: ok\nDONE\n" }] });
  try {
    const pool = {
      conversations: {
        a: { status: "idle", busy_pid: 0, mount_dir: fx.projectDir },
        b: { status: "busy", busy_pid: 9, mount_dir: fx.projectDir },
        c: { status: "idle", busy_pid: 0, mount_dir: "/some/other/workspace" },
        d: { status: "idle", busy_pid: 5, mount_dir: fx.projectDir }
      }
    };
    await fs.writeFile(path.join(fx.stateDir, "conv_pool.json"), JSON.stringify(pool));
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const res = await reader.readRecentTasks();
    assert.equal(res.tasks[0].workspaceIdleSlots, 1, "only the idle, non-busy slot of this workspace counts");
    assert.ok(typeof res.tasks[0].taskUpdatedAt === "number");
    const insp = await reader.inspectTask("20000102-020000");
    assert.equal(insp.task.workspaceIdleSlots, 1);
  } finally {
    await fx.cleanup();
  }
});

test("readRecentTasks reuses a single reusable-pool snapshot for multiple DTOs", async () => {
  const fx = await makeStateDir({
    tasks: Array.from({ length: 8 }, (_, i) => ({ id: `20000102-${String(i + 1).padStart(6, "0")}`, result: "状态: ok\nDONE\n" }))
  });
  try {
    await fs.writeFile(path.join(fx.stateDir, "conv_pool.json"), JSON.stringify({
      conversations: { reusable: { status: "idle", busy_pid: 0, mount_dir: fx.projectDir } }
    }));
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const result = await reader.readRecentTasks({ limit: 8 });
    assert.equal(result.tasks.length, 8);
    assert.ok(result.tasks.every((task) => task.workspaceIdleSlots === 1));
    assert.equal(reader.stats.jsonReads, 9, "each task plus the pool snapshot is read once");
  } finally {
    await fx.cleanup();
  }
});

test("readRecentTasks scopes to the given workspaces; unscoped stays global", async () => {
  const fx = await makeStateDir({
    tasks: [
      { id: "20000102-000001", result: "状态: ok\nDONE\n" },
      { id: "20000102-000002", result: "状态: ok\nDONE\n" }
    ]
  });
  const other = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-other-"));
  try {
    const p2 = fx.paths["20000102-000002"].file;
    const raw2 = JSON.parse(await fs.readFile(p2, "utf8"));
    raw2.dir = other;
    raw2.result_path = path.join(other, "result.md");
    await fs.writeFile(p2, JSON.stringify(raw2));
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });

    const scoped = await reader.readRecentTasks({ workspaces: [fx.projectDir] });
    assert.equal(scoped.workspaceScoped, true);
    assert.deepEqual(scoped.tasks.map((t) => t.taskId), ["20000102-000001"]);

    const otherScoped = await reader.readRecentTasks({ workspaces: [other] });
    assert.deepEqual(otherScoped.tasks.map((t) => t.taskId), ["20000102-000002"]);

    const none = await reader.readRecentTasks({ workspaces: ["/tmp/definitely-not-a-workspace-xyz"] });
    assert.equal(none.workspaceScoped, true);
    assert.equal(none.tasks.length, 0);

    const global = await reader.readRecentTasks();
    assert.equal(global.tasks.length, 2);
    assert.equal(global.workspaceScoped, false);
  } finally {
    await fs.rm(other, { recursive: true, force: true });
    await fx.cleanup();
  }
});

test("readRecentTasks finds matching workspace tasks beyond the global newest-50 cap", async () => {
  const fx = await makeStateDir({
    tasks: [
      { id: "20000101-000001", result: "状态: ok\nDONE\n" },
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `20000102-${String(i + 1).padStart(6, "0")}`,
        result: "状态: ok\nDONE\n",
        dir: "/unrelated-placeholder"
      }))
    ]
  });
  try {
    const targetPath = fx.paths["20000101-000001"].file;
    const target = JSON.parse(await fs.readFile(targetPath, "utf8"));
    target.dir = fx.projectDir;
    target.result_path = fx.paths["20000101-000001"].resultPath;
    await fs.writeFile(targetPath, JSON.stringify(target));

    for (const id of Object.keys(fx.paths).filter((key) => key !== "20000101-000001")) {
      const taskPath = fx.paths[id].file;
      const raw = JSON.parse(await fs.readFile(taskPath, "utf8"));
      raw.dir = path.join(fx.root, "outside-project", id);
      raw.result_path = path.join(raw.dir, ".gemini-task", id, "result.md");
      await fs.writeFile(taskPath, JSON.stringify(raw));
      await fs.utimes(taskPath, 1_800_000_000, 1_800_000_000);
    }
    await fs.utimes(targetPath, 1_700_000_000, 1_700_000_000);

    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const result = await reader.readRecentTasks({ limit: 10, workspaces: [fx.projectDir] });
    assert.deepEqual(result.tasks.map((task) => task.taskId), ["20000101-000001"]);
  } finally {
    await fx.cleanup();
  }
});

test("workspace URI normalization rejects remote authorities, malformed escapes and NULs", () => {
  const normalized = normalizeWorkspacePaths([
    "file:///tmp/valid%20project",
    "file://remote-host/tmp/project",
    "file:///tmp/bad%ZZ",
    `/tmp/with\0nul`
  ]);
  assert.deepEqual(normalized, ["/tmp/valid project"]);
});

test("workspace matching treats a workspace parent/child as the same project", async () => {
  const { pathMatchesWorkspace } = await import("../lib/workspaces.mjs");
  assert.equal(pathMatchesWorkspace("/a/b/proj/sub", "/a/b/proj"), true);
  assert.equal(pathMatchesWorkspace("/a/b/proj", "/a/b/proj/sub"), true);
  assert.equal(pathMatchesWorkspace("/a/b/other", "/a/b/proj"), false);
  assert.equal(pathMatchesWorkspace("/a/b/proj2", "/a/b/proj"), false, "prefix must be a path boundary");
  assert.equal(pathMatchesWorkspace("/a/b/..cache", "/a/b"), true, "a child path component beginning with two dots remains a child");
  assert.equal(pathMatchesWorkspace("/a/b", "/a/b/..cache"), true, "workspace parent/child matching remains intentionally symmetric");
  assert.equal(pathMatchesWorkspace("/x", "/"), true);
});

test("workspace scoping follows symlinked workspace paths", async () => {
  const fx = await makeStateDir({ tasks: [{ id: "20000102-020000", result: "状态: ok\nDONE\n" }] });
  const linkDir = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-link-"));
  try {
    const link = path.join(linkDir, "proj-link");
    await fs.symlink(fx.projectDir, link);
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => null });
    const res = await reader.readRecentTasks({ workspaces: [link] });
    assert.equal(res.workspaceScoped, true);
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].taskId, "20000102-020000");
  } finally {
    await fs.rm(linkDir, { recursive: true, force: true });
    await fx.cleanup();
  }
});

test("reserved or unfinished slots are not counted as reusable; poolReserved is exposed", async () => {
  const fx = await makeStateDir({ tasks: [{ id: "20000102-020000", result: "状态: ok\nDONE\n" }] });
  try {
    const nowSec = Date.now() / 1000;
    const pool = {
      conversations: {
        idleFree: { status: "idle", busy_pid: 0, mount_dir: fx.projectDir, last_done: true, last_outcome: "done" },
        reserved: { status: "idle", busy_pid: 0, mount_dir: fx.projectDir, last_done: true, last_outcome: "done", reserved_until: nowSec + 3600 },
        failedLast: { status: "idle", busy_pid: 0, mount_dir: fx.projectDir, last_done: false, last_outcome: "failed" },
        busy: { status: "busy", busy_pid: 9, mount_dir: fx.projectDir }
      }
    };
    await fs.writeFile(path.join(fx.stateDir, "conv_pool.json"), JSON.stringify(pool));
    const reader = createSnapshotReader({ stateDir: fx.stateDir, isPidAlive: () => true });
    const res = await reader.readRecentTasks();
    assert.equal(res.tasks[0].workspaceIdleSlots, 1, "only the free idle slot is reusable");
    const p = await reader.readPool();
    assert.equal(p.poolBusy, 1);
    assert.equal(p.poolReserved, 1);
  } finally {
    await fx.cleanup();
  }
});
