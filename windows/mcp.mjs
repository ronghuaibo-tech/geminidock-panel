import { createInterface } from "node:readline";
import { isDirectEntry } from "../lib/platform.mjs";
import { command, reason } from "./cli.mjs";

const text = { type: "string", minLength: 1 };
const brief = { ...text, maxLength: 1200 };
const flag = { type: "boolean", default: false };
const project = { dir: text, model: { type: "string", enum: ["Neon", "Helium"] } };
const mode = { type: "string", enum: ["summary", "full"], default: "summary" };
function tool(name, description, fields, required) {
  return { name, description, inputSchema: { type: "object", properties: { ...fields, result_mode: mode }, required, additionalProperties: false } };
}
export const tools = [
  tool("dispatch", "派发本地 Gemini Task。独立只读复核须 independent_review=true。running 后单独执行 wait_command 一次，无期限等待。", { ...project, brief_text: brief, independent_review: flag }, ["dir", "brief_text"]),
  tool("followup", "只在原会话追问或返工。running 后单独执行 wait_command 一次，无期限等待。", { ...project, conv_id: text, text: brief }, ["dir", "conv_id", "text"]),
  tool("status", "按原 task_id 收取一次终态摘要及证据路径，不轮询。", { task_id: text, all: flag }, [])
];
export async function rpc(request, execute = command) {
  if (!request || !Object.hasOwn(request, "id")) return;
  const { id, method, params } = request;
  const base = { jsonrpc: "2.0", id };
  let result;
  if (method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "gemini-app", version: "1.2.2-win.preview" } };
  else if (method === "ping") result = {};
  else if (method === "tools/list") result = { tools };
  else if (method === "tools/call") {
    const item = tools.find(t => t.name === params?.name);
    const args = params?.arguments ?? {};
    try {
      if (!item || item.inputSchema.required.some(k => !Object.hasOwn(args, k)) ||
          Object.keys(args).some(k => !Object.hasOwn(item.inputSchema.properties, k) || typeof args[k] !== item.inputSchema.properties[k].type)) throw new Error("invalid_arguments");
      const out = await execute(item.name, args);
      result = { content: [{ type: "text", text: JSON.stringify(out) }] };
    } catch (err) { result = { isError: true, content: [{ type: "text", text: reason(err) }] }; }
  } else return { ...base, error: { code: -32601, message: "Method not found" } };
  return { ...base, result };
}
if (isDirectEntry(import.meta.url)) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", async line => {
    try {
      const result = await rpc(JSON.parse(line));
      if (result) process.stdout.write(JSON.stringify(result) + "\n");
    } catch { process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n'); }
  });
}
