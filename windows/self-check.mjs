// Read-only preflight: produce a closed-schema report, not a dump of UIA output.
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { agyExecutable, isDirectEntry } from "../lib/platform.mjs";
import { desktop, supportedWindows } from "../lib/windows-native.mjs";

export function capabilities({ platform, arch, release, ram, node, agy, sdk, probe }) {
  const windows = platform === "win32";
  const supported = windows && supportedWindows(release) && ["x64", "arm64"].includes(arch);
  const checked = [], pending = [], unsupported = [];
  const known = (ok, label) => (ok ? checked : unsupported).push(label);
  const observed = (ok, label) => (ok === true ? checked : pending).push(label);
  if (supported) {
    checked.push("Windows 构建号 ≥ 26100，x64 或 ARM64");
    pending.push("是否为 Windows 11 24H2+ 桌面客户端系统（服务器也可使用同一构建号）");
  } else unsupported.push("Windows 11 24H2+ 所需构建号 ≥ 26100，x64 或 ARM64");
  known(ram >= 8 * 1024 ** 3, "系统报告至少 8 GiB 内存");
  known(node >= 22, "本预览版推荐的 Node.js 22+");
  observed(agy, "找到本机 agy.exe");
  observed(sdk, "找到默认位置的 Antigravity Sidecar SDK");
  observed(probe?.ok, "Windows PowerShell 只读助手可执行");
  observed(probe?.client, "同一桌面会话存在与客户端名称或指定路径匹配的进程窗口");
  observed(probe?.uia, "可加载 UI Automation");
  observed(probe?.uniqueWindow, "仅有一个可见的目标主窗口");
  observed(probe?.profile, "存在可解析的本机控件配置（不代表配置正确）");
  observed(probe?.task, "可见 Task 候选控件");
  observed(probe?.taskActive, "Task 候选控件显示已选中");
  observed(probe?.folder, "可见 Folder 候选控件");
  observed(probe?.selectedFolderControl, "检测到已关联目录的候选控件");
  observed(probe?.model, "可见模型候选控件");
  observed(probe?.modelAction, "模型候选控件提供调用或选择模式");
  observed(probe?.history, "存在历史会话列表候选控件");
  observed(probe?.creationReceiptControl, "存在新建回执候选控件（尚未核实来源和创建时间）");
  observed(probe?.threadControl, "存在当前会话候选控件");
  observed(probe?.threadKeyCandidate, "当前会话候选控件有非空 AutomationId（不是持久性证明）");
  observed(probe?.editorPattern, "输入框候选控件提供 ValuePattern");
  observed(probe?.sendPattern, "发送候选控件提供 InvokePattern（未调用）");
  pending.push("账号是否具备 Tasks 权限、指定工作区是否已授权（本工具不读账号和目录）",
    "Neon/Helium 实际切换与读回", "空 Task 发送前的稳定会话身份、跨重启续接及独立复核隔离",
    "客户端写入指定结果文件、产物完整性与 DONE 回收（本工具不写任务文件）");
  if (!probe?.ok && windows) pending.push("请检查系统脚本策略及 PowerShell 5.1，勿绕过安全策略");
  if (probe?.partial === true) pending.push("UIA 只读检查未完整返回；不要视为功能不支持");
  const build = windows ? Number(release.split(".")[2]) : null;
  return { 工具: "GeminiDock Windows 只读自检 v1", Windows构建号: Number.isInteger(build) ? build : null,
    架构: ["arm64", "x64", "ia32"].includes(arch) ? arch : "其他", Node主版本: Number.isInteger(node) ? node : null,
    已确认: checked, 未确认: pending, 不支持或未达要求: unsupported,
    说明: "仅核对环境和候选控件；未发送任务或写入业务文件，不能证明可派发。系统可能初始化 PowerShell 缓存。只需回传这份报告。" };
}
async function present(file) { return file ? (await fs.stat(file).catch(() => null))?.isFile() === true : false; }
export async function selfCheck(exe) {
  const platform = process.platform;
  const windows = platform === "win32";
  const probe = windows ? await desktop("self-check", { exe }).catch(err =>
    err.message === "self_check_failed" ? { ok: false, partial: true } : null) : null;
  return capabilities({ platform, arch: os.arch(), release: os.release(), ram: os.totalmem(), node: Number(process.versions.node.split(".")[0]),
    agy: windows && await present(agyExecutable()), sdk: windows && await present(path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "register_loader.js")), probe });
}
if (isDirectEntry(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { exe: { type: "string" } } });
    console.log(JSON.stringify(await selfCheck(values.exe), null, 2));
  } catch {
    console.error("只读自检未完成，请确认 Node.js 22+、系统环境和 --exe 参数。不要回传本机路径。");
    process.exitCode = 1;
  }
}
