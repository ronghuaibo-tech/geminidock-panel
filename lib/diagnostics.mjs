/**
 * Manual environment diagnostics (design v0.3 §5.2, §6.3, M0-10).
 *
 * Only ever runs when the user clicks "运行环境诊断" — never from polling.
 * Each check reports its own elapsed time and side-effect note. Output is
 * sanitised (absolute paths stripped, length capped) and kept in memory only.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatMode,
  isExecutableFile,
  nonEmptyString,
  pathExists,
  readJsonFileSafe,
  resolveTasksDir
} from "./paths.mjs";
import { readActiveAccountAlias } from "./account-config.mjs";

// Zero means wait for the CLI process to finish. The panel can stop waiting
// locally, but must never kill a long-running Gemini/GeminiDock operation.
export const CLI_CHECK_TIMEOUT_MS = 0;
export const CLI_READ_MODEL_TIMEOUT_MS = 0;
export const PGREP_TIMEOUT_MS = 5_000;
export const MCP_CONFIG_MAX_BYTES = 256 * 1024;

export function geminiDockCliPath(home = os.homedir()) {
  return path.join(home, ".local", "bin", "gemini-app-run");
}

export function mcpConfigPath(home = os.homedir()) {
  return path.join(home, ".gemini", "config", "mcp_config.json");
}

export function sanitizeDiagnosticText(raw, max = 400) {
  const s = typeof raw === "string" ? raw : "";
  const cleaned = s
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/(^|[\s=:：('"\[{（「『,，])(\/(?!\/)[^\s"'`<>「」『』（）()\[\]]+)/g, "$1<路径>")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .join("\n")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function runCommand(file, args, { timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      file,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, env, windowsHide: true },
      (err, stdout, stderr) => {
        const timedOut = Boolean(err && (err.killed || err.signal === "SIGKILL"));
        resolve({
          ok: !err,
          code: err ? (typeof err.code === "number" ? err.code : null) : 0,
          timedOut,
          notFound: Boolean(err && err.code === "ENOENT"),
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          elapsedMs: Date.now() - started
        });
      }
    );
  });
}

async function describeMode(target) {
  try {
    const st = await fs.stat(target);
    return { mode: formatMode(st.mode), uid: st.uid, isDir: st.isDirectory() };
  } catch {
    return null;
  }
}

/**
 * M0-10: who are we, and how readable is GeminiDock's state? The plugin never
 * chmods anything; it only reports so the user can decide (harden or accept).
 */
export async function collectIdentityAndPermissions({ stateDir }) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let user = null;
  try {
    user = os.userInfo().username;
  } catch {
    user = null;
  }
  const targets = [
    { id: "state_dir", label: "状态目录", target: stateDir, recommended: "0700" },
    { id: "tasks_dir", label: "任务目录", target: resolveTasksDir(stateDir), recommended: "0700" }
  ];
  // Sample one task json + its result file so the report reflects real files.
  try {
    const names = await fs.readdir(resolveTasksDir(stateDir));
    const first = names.find((n) => /\.json$/.test(n));
    if (first) {
      const taskPath = path.join(resolveTasksDir(stateDir), first);
      targets.push({ id: "task_json", label: "任务 JSON", target: taskPath, recommended: "0600" });
      const raw = await readJsonFileSafe(taskPath, { maxBytes: 256 * 1024 });
      const parsed = raw.ok && raw.value && typeof raw.value === "object" ? raw.value : null;
      const resultPath = nonEmptyString(parsed?.result_path);
      if (resultPath && (await pathExists(resultPath))) {
        targets.push({ id: "result_file", label: "结果文件", target: resultPath, recommended: "0600" });
      }
    }
  } catch {
    /* no tasks dir: nothing to sample */
  }
  const permissions = [];
  let allOwnedByUs = true;
  for (const t of targets) {
    const info = await describeMode(t.target);
    if (!info) {
      permissions.push({ id: t.id, label: t.label, mode: null, exists: false, recommended: t.recommended, hardened: null });
      continue;
    }
    const owned = uid === null ? null : info.uid === uid;
    if (owned === false) allOwnedByUs = false;
    const hardened = (() => {
      const m = parseInt(info.mode, 8);
      const limit = parseInt(t.recommended, 8);
      return (m & 0o077) <= (limit & 0o077);
    })();
    permissions.push({ id: t.id, label: t.label, mode: info.mode, exists: true, recommended: t.recommended, hardened, ownedByCurrentUser: owned });
  }
  const existing = permissions.filter((p) => p.exists);
  const missing = permissions.filter((p) => !p.exists);
  return {
    identity: { uid, user, note: "sidecar 与 Hook 若由同一宿主用户启动，则读取身份一致；此处为 sidecar 进程身份。" },
    permissions,
    allOwnedByCurrentUser: allOwnedByUs,
    hardeningSummary:
      existing.length === 0
        ? "权限状态未知：未找到可检查的运行状态文件。"
        : missing.length > 0
          ? "权限状态不完整：部分运行状态文件不存在，无法确认整体权限。"
          : permissions.every((p) => p.hardened === true && p.ownedByCurrentUser !== false)
            ? "已符合建议权限（目录 0700 / 文件 0600）。"
            : "存在 group/other 可读位或文件不属于当前用户；多用户机器上建议加固为 0700/0600（由你决定，插件不会自动 chmod）。"
  };
}

export async function runDiagnostics({ stateDir, home = os.homedir(), env = process.env, skipCli = false } = {}) {
  const items = [];
  const push = (item) => items.push(item);

  // 1. Identity + permissions (pure fs stat; no external process).
  {
    const started = Date.now();
    const idp = await collectIdentityAndPermissions({ stateDir });
    push({
      id: "identity_permissions",
      label: "运行身份与状态目录权限",
      status: idp.hardeningSummary.startsWith("已符合") ? "ok" : "warn",
      elapsedMs: Date.now() - started,
      summary: idp.hardeningSummary,
      sideEffects: [],
      details: { identity: idp.identity, permissions: idp.permissions }
    });
  }

  // 2. Gemini.app active account (per-account connected folders + slot pool).
  {
    const alias = await readActiveAccountAlias({ home, env });
    push({
      id: "account",
      label: "Gemini.app 当前账号",
      status: alias ? "ok" : "warn",
      elapsedMs: 0,
      summary: alias
        ? `当前账号：${alias}（关联文件夹与会话槽位按账号区分；切换账号后会自动清理旧槽位并重建）。`
        : "未读取到 Gemini.app 账号配置（account_config），换号检测跳过。",
      sideEffects: []
    });
  }

  // 2. MCP configuration: only key names, never contents.
  {
    const started = Date.now();
    let summary = "未检测到 mcp_config.json 中的 gemini-app 配置（MCP 由 Antigravity 配置，本面板不会禁用它）。";
    let status = "warn";
    try {
      const raw = await readJsonFileSafe(mcpConfigPath(home), { maxBytes: MCP_CONFIG_MAX_BYTES });
      if (!raw.ok) throw new Error(raw.reason);
      const parsed = raw.value;
      const servers = parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : parsed;
      if (servers && typeof servers === "object" && Object.hasOwn(servers, "gemini-app")) {
        summary = "已检测到 gemini-app MCP 配置键（MCP 由 Antigravity 配置，未被本面板禁用）。";
        status = "ok";
      }
    } catch {
      /* keep default summary */
    }
    push({ id: "mcp_config", label: "gemini-app MCP 配置", status, elapsedMs: Date.now() - started, summary, sideEffects: [] });
  }

  // 3. CLI presence.
  const cli = geminiDockCliPath(home);
  const cliPresent = await isExecutableFile(cli);
  push({
    id: "cli_present",
    label: "GeminiDock CLI",
    status: cliPresent ? "ok" : "error",
    elapsedMs: 0,
    summary: cliPresent ? "gemini-app-run 可执行（GeminiDock 1.4.x 预期路径）。" : "未找到 gemini-app-run，环境诊断的 CLI 项将跳过。",
    sideEffects: []
  });

  // 4. Gemini.app running? (process table only; no AX).
  {
    const r = await runCommand("/usr/bin/pgrep", ["-x", "Gemini"], { timeoutMs: PGREP_TIMEOUT_MS });
    const running = r.ok && nonEmptyString(r.stdout);
    push({
      id: "gemini_running",
      label: "Gemini.app 进程",
      status: "ok",
      elapsedMs: r.elapsedMs,
      summary: running ? "Gemini.app 正在运行。" : "Gemini.app 未运行（GeminiDock 派发时会后台启动）。",
      sideEffects: ["仅查询进程表（pgrep），不访问窗口。"]
    });
  }

  if (!skipCli && cliPresent) {
    // 5. `check` — may compile/replace the AX helper.
    {
      const r = await runCommand(cli, ["check"], { timeoutMs: CLI_CHECK_TIMEOUT_MS, env });
      push({
        id: "cli_check",
        label: "gemini-app-run check",
        status: r.timedOut ? "warn" : r.ok ? "ok" : "error",
        elapsedMs: r.elapsedMs,
        exitCode: r.code,
        summary: r.timedOut
          ? `超时（>${CLI_CHECK_TIMEOUT_MS / 1000}s），可能正在编译 helper。`
          : sanitizeDiagnosticText(r.ok ? r.stdout || "状态正常" : r.stderr || r.stdout || `退出码 ${r.code}`),
        sideEffects: ["可能触发 helper 编译/替换；访问 macOS 辅助功能权限状态。"]
      });
    }
    // 6. `read-model` — AX; may raise the Gemini window.
    {
      const r = await runCommand(cli, ["read-model"], { timeoutMs: CLI_READ_MODEL_TIMEOUT_MS, env });
      push({
        id: "cli_read_model",
        label: "gemini-app-run read-model",
        status: r.timedOut ? "warn" : r.ok ? "ok" : "error",
        elapsedMs: r.elapsedMs,
        exitCode: r.code,
        summary: r.timedOut
          ? `超时（>${CLI_READ_MODEL_TIMEOUT_MS / 1000}s）。`
          : sanitizeDiagnosticText(r.ok ? r.stdout || "(无输出)" : r.stderr || r.stdout || `退出码 ${r.code}`),
        sideEffects: ["通过辅助功能读取 Gemini 窗口的模型选择器；可能唤起/检查 Gemini.app 窗口或影响显示器状态。"]
      });
    }
  }

  return { observedAt: new Date().toISOString(), items };
}

/**
 * One-time slot creation for a workspace directory (user-triggered, or driven
 * by the main agent after a dispatch exit-13 "no idle reusable conversation"
 * failure). Runs `gemini-app-run prepare-pool --dir <dir>`, which creates an
 * idle conversation slot in Gemini.app via AX and records it in conv_pool.json.
 * State-changing + may briefly activate Gemini.app, so it is never called from
 * polling. Output is sanitised and length-capped.
 */
export async function preparePoolSlot({
  dir,
  count = 1,
  home = os.homedir(),
  env = process.env,
  timeoutMs = 0
} = {}) {
  const target = typeof dir === "string" ? dir.trim() : "";
  if (!target || !path.isAbsolute(target) || target.length > 1024) return { ok: false, error: "invalid_dir" };
  const n = Number.isInteger(count) ? Math.min(3, Math.max(1, count)) : 1;
  let st = null;
  try {
    st = await fs.stat(target);
  } catch {
    st = null;
  }
  if (!st || !st.isDirectory()) return { ok: false, error: "dir_not_found" };
  const cli = geminiDockCliPath(home);
  if (!(await isExecutableFile(cli))) return { ok: false, error: "cli_not_found" };
  const started = Date.now();
  const r = await runCommand(cli, ["prepare-pool", "--dir", target, "--count", String(n)], { timeoutMs, env });
  return {
    ok: r.ok,
    error: r.ok ? null : r.timedOut ? "timeout" : "prepare_failed",
    exitCode: r.code,
    timedOut: r.timedOut,
    elapsedMs: Date.now() - started,
    summary: sanitizeDiagnosticText(r.ok ? r.stdout || "槽位已就绪" : r.stderr || r.stdout || `退出码 ${r.code}`)
  };
}
