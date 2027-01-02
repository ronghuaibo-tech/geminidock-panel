import { fileURLToPath } from "node:url";

export const DELEGATION_POLICY = Object.freeze({
  version: "coordinator-2", execution: "gemini-first", review: "separate-gemini-followup",
  acceptance: "antigravity", handoff: "registered", taskTimeoutMinutes: 0,
  localWaitSeconds: null, maxBriefChars: 1200
});
const waitScript = fileURLToPath(new URL("../scripts/wait-task.mjs", import.meta.url));
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
export function windowsWaitCommand(node, script, taskId, shell = "powershell") {
  if (shell === "cmd") {
    if (/["%!]/.test(node + script)) throw new Error("unsafe_cmd_path_use_powershell");
    return `"${node}" "${script}" --task-id ${taskId}`;
  }
  if (shell !== "powershell") throw new Error("unknown_wait_shell");
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  return `& ${quote(node)} ${quote(script)} --task-id ${taskId}`;
}
export function buildWaitCommand(taskId = "<task_id>") {
  if (process.platform === "win32") return windowsWaitCommand(process.execPath, waitScript, taskId, process.env.GEMINIDOCK_WAIT_SHELL || "powershell");
  return `${shellQuote(process.execPath)} ${shellQuote(waitScript)} --task-id ${taskId}`;
}

// Used while delegation is on but the user has not accepted the current risk notice.
export const CONFIRM_RISK_TEXT = "[GeminiDock 待确认] 自动委派已开启，但风险说明有更新，用户尚未重新确认。确认前主会话只能读取文件、提问和收取已派发任务的结果；不要写文件、运行命令或派发，也不要自己接手。请立即停下，告诉用户：打开 GeminiDock 面板，点「查看并确认」后再继续；需要本地实作则由用户关闭自动委派。";

export function buildPolicyHint(requestedModel, { compact = false } = {}) {
  const p = DELEGATION_POLICY;
  const summary = [
    `[GeminiDock 统筹] 仅统筹和最终验收。授权任务直接调用 gemini-app MCP dispatch，model="${requestedModel}"，result_mode="summary"。`,
    "简述目标、路径、边界和验收条件；调研、实施、测试和返工交 Gemini。禁本地实作、原生子代理和定时查询。running 立即单独执行 wait_command，无限期等待。",
    "只读抽验；独立审查用新 dispatch(independent_review=true)。用户禁止委派时不派发。"
  ];
  if (compact) return summary.join("");
  return [...summary,
    `请求模型「${requestedModel}」。包括简短问答和轻量查看，不要等待用户再次手动派发。自包含 brief 建议 200–500 字、上限 ${p.maxBriefChars} 字；不预做方案或粘贴长材料；保留原限制和审批，不传密钥。`,
    "执行后另派 Gemini 只读复核，普通复核可 followup，独立审查须明确新会话。FAIL 退原执行会话返工再审，无进展或权限不足则报告 BLOCKED；不接手。复核 PASS 不替代你的最终判定；核对摘要、证据与未验证项，证据不足不通过。重要验收可请用户临时升档。",
    `派发、排队、执行、复核与等待都没有期限，不传时限参数。running 不要重派。立即单独用 run_command 执行返回的 wait_command，缺省用 ${buildWaitCommand()}，替换 ID；WaitMsBeforeAsync=500 只让命令转后台。转后台结束本轮，等宿主完成消息，不用 schedule、manage_task 或进度轮询。终态用原 task_id 调一次 status 取摘要。`,
    "needs_attention 请用户在客户端处理，确认后续等原任务；监测失败不推断成败。禁止委派时只读验收或说明限制，不自动解除门禁。仅缺槽且获授权才用面板 prepare-pool。不要使用 Magpie，不要读取或复述 Gemini 的隐藏思维链。"
  ].join("");
}
