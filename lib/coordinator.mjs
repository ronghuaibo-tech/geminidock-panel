import { buildWaitCommand, DELEGATION_POLICY } from "./delegation-policy.mjs";
import fs from "node:fs/promises";
import { isSafeTaskId, resolveTasksDir, taskIdFromFileName } from "./paths.mjs";
import { probeTask } from "./task-waiter.mjs";

// The App may serialize individual arguments as JSON strings. Never evaluate them.
function decode(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}
function object(value) {
  const parsed = decode(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

const reading = new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "find_by_name", "grep_search"]);
const coordination = new Set(["ask_question", "update_focus", "update_steps", "enter_plan_mode", "exit_plan_mode", "list_resources", "list_mcp_resources", "list_tools", "list_mcp_tools", "search_tools", "get_tool_description", "notify_user"]);
const native = new Set(["invoke_subagent", "invoke_subagents", "manage_subagents", "send_message", "swarm", "run_workflow", "generate_image", "browser_subagent"]);
const deny = (reason) => ({ decision: "deny", reason: `GeminiDock 统筹模式：${reason}` });

export function classifyCall(toolCall) {
  const name = String(toolCall?.name ?? "").toLowerCase().replace(/^cortex_step_type_/, "");
  const args = object(toolCall?.args);
  if (name === "run_command") {
    const line = decode(args.CommandLine);
    const id = typeof line === "string" && line.split(" ").at(-1);
    // Match one complete command, not a substring. No extra flags, pipes, redirects or user-controlled executable.
    if (isSafeTaskId(id) && line === buildWaitCommand(id) &&
        Object.keys(args).every(k => ["CommandLine", "WaitMsBeforeAsync", "toolSummary", "Cwd", "SafeToAutoRun", "Description"].includes(k))) {
      return { kind: "wait", taskId: id };
    }
    return { kind: "command" };
  }
  if (name === "call_mcp_tool") {
    const server = decode(args.ServerName ?? args.serverName ?? args.server_name);
    const tool = decode(args.ToolName ?? args.toolName ?? args.tool_name);
    const params = object(args.Arguments ?? args.arguments);
    if (server !== "gemini-app" || !["dispatch", "followup", "status"].includes(tool)) return { kind: "external" };
    return { kind: tool, params, taskId: params.task_id };
  }
  if (native.has(name)) return { kind: "native" };
  if (name === "schedule" || name === "manage_task" || name === "command_status") return { kind: "poll" };
  if (reading.has(name)) return { kind: "read" };
  if (coordination.has(name)) return { kind: "coordinate" };
  return { kind: "execution" };
}

export async function checkCall(call, { stateDir, probe = probeTask } = {}) {
  switch (call.kind) {
    case "read": case "coordinate": case "wait": return {};
    case "native": return deny("不启动或复用宿主子代理；用 gemini-app 派发，缺少能力则报告阻塞。");
    case "poll": return deny("不用定时唤醒或查询后台进度。仅启动一次本地等待器，等待宿主完成消息。");
    case "command": return deny(`仅允许运行 ${buildWaitCommand()}，其余命令和修改交给 Gemini 客户端。`);
    case "status": {
      if (call.params.all) return deny("仅可按单一 task_id 收取终态摘要，禁止扫描或轮询。");
      let taskId = call.taskId;
      // Legacy MCP replies occasionally contained only a PID. Do not trust a reused
      // PID or allow an unscoped status call; identify a unique local record first.
      if (stateDir && typeof taskId === "string" && /^[1-9]\d{0,9}$/.test(taskId)) {
        const dir = resolveTasksDir(stateDir);
        if ((await fs.lstat(dir)).isDirectory()) {
          const matches = (await fs.readdir(dir, {withFileTypes:true})).filter(f => f.isFile() &&
            f.name.endsWith(`-${taskId}.json`) && taskIdFromFileName(f.name));
          if (matches.length === 1) taskId = taskIdFromFileName(matches[0].name);
        }
      }
      if (!isSafeTaskId(taskId)) return deny("未找到唯一任务编号，请核对原记录，不要重派。");
      const result = await probe({ taskId, stateDir });
      if (result.freshness !== "current" || (!result.terminal && result.status !== "needs_attention")) {
        return deny(`不要轮询或重派。单独运行 ${buildWaitCommand(taskId)}，无限期等后台完成消息。`);
      }
      if (taskId !== call.taskId) return deny(`旧回包已定位到任务 ${taskId}，请只用该 task_id 收取一次摘要。`);
      break;
    }
    case "dispatch": case "followup": {
      const brief = call.kind === "dispatch" ? call.params.brief_text : call.params.text;
      if (typeof brief !== "string" || !brief.trim() || [...brief].length > DELEGATION_POLICY.maxBriefChars) return deny("任务书只写目标、输入路径、边界、验收条件（最多 1200 字）。长材料给路径，不删减限制。");
      if (call.kind === "followup" && call.params.independent_review) return deny("独立审查必须用 dispatch 并设 independent_review=true。");
      break;
    }
    default: return deny("主会话只统筹、只读抽验和最终判定。调研、写入、测试及返工均交 Gemini。需要本地实作请先由用户关闭面板自动委派。");
  }
  if (call.params.result_mode !== undefined && call.params.result_mode !== "summary") return deny("仅收摘要；按证据路径只读抽验。");
  return {};
}
