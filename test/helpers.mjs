/** Shared fixture builder: creates a throw-away GeminiDock state dir in a tmp folder. */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const SECRET_PROMPT = "SECRET-PROMPT-DO-NOT-LEAK";
export const SECRET_CONV = "sidebar.conversation.c_SECRETCONV";

export async function makeStateDir({ tasks = [], pool = null, projectName = "proj" } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-test-"));
  const stateDir = path.join(root, "state");
  const tasksDir = path.join(stateDir, "tasks");
  const projectDir = path.join(root, projectName);
  await fs.mkdir(tasksDir, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });

  // All examples use synthetic January 2000 timestamps, not exported client records.
  const paths = {};
  for (const t of tasks) {
    const { id, pid = 1234, result, resultContent, symlinkResultTo, mtime, ...raw } = t;
    const taskDir = path.join(projectDir, ".gemini-task", id);
    await fs.mkdir(taskDir, { recursive: true });
    const resultPath = path.join(taskDir, "result.md");
    if (symlinkResultTo) {
      await fs.symlink(symlinkResultTo, resultPath);
    } else if (typeof result === "string") {
      await fs.writeFile(resultPath, result);
    } else if (resultContent) {
      await fs.writeFile(resultPath, resultContent);
    }
    const json = {
      task_id: id,
      pid,
      status: "done",
      app_state: "done",
      requested_model_tier: "Helium",
      model_readable: true,
      model_tier: "Helium, Choose model",
      app_checked_at: "2000-01-02T02:01:00",
      dir: projectDir,
      mount_dir: "/Users/secret/mount",
      brief_copy: path.join(taskDir, "brief.md"),
      result_path: resultPath,
      prompt: SECRET_PROMPT,
      conv_id: SECRET_CONV,
      queued_at: 946778400,
      dispatched_at: 946778410,
      deadline_ts: 946779010,
      started_ts: 946778410,
      elapsed_sec: 34.98,
      redispatch_count: 0,
      quality_followups: 0,
      ...raw
    };
    const file = path.join(tasksDir, `${id}-${pid}.json`);
    await fs.writeFile(file, JSON.stringify(json, null, 2));
    if (typeof mtime === "number") {
      await fs.utimes(file, mtime, mtime);
    }
    paths[id] = { file, resultPath, taskDir };
  }
  if (pool) {
    await fs.writeFile(path.join(stateDir, "conv_pool.json"), JSON.stringify(pool, null, 2));
  }
  return {
    root,
    stateDir,
    tasksDir,
    projectDir,
    paths,
    async cleanup() {
      await fs.rm(root, { recursive: true, force: true });
    }
  };
}

export const SAMPLE_POOL = {
  conversations: {
    "sidebar.conversation.c_aaa": { mount_dir: "/x", status: "idle", busy_pid: 0, task_id: "", turns: 1 },
    "sidebar.conversation.c_bbb": { mount_dir: "/x", status: "busy", busy_pid: 4242, task_id: "20000102-020000" },
    "sidebar.conversation.c_ccc": { mount_dir: "/x", status: "idle", busy_pid: 0 }
  }
};

export function largeResult({ lines = 2000, line = "x".repeat(80) } = {}) {
  const body = Array.from({ length: lines }, (_, i) => `line ${i} ${line}`).join("\n");
  return `状态: ok\n${body}\nDONE\n`;
}
