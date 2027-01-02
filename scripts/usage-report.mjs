#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { isSafeTaskId, readJsonFileSafe, resolvePluginDataDir } from "../lib/paths.mjs";

const { values } = parseArgs({options: {"task-id":{type:"string"}, json:{type:"boolean"}, limit:{type:"string",default:"20"}}});
const target = values["task-id"];
const limit = Number(values.limit);
if ((target !== undefined && !isSafeTaskId(target)) || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("invalid_filter");
const dir = path.join(resolvePluginDataDir(),"coordinator");
const names = await fs.readdir(dir).catch(e => { if (e.code !== "ENOENT") throw e; return []; });
const entries = [];
for (const f of names) {
  if (!/^[0-9a-f]{24}\.json$/.test(f)) continue;
  const read = await readJsonFileSafe(path.join(dir, f));
  if (!read.ok) continue;
  for (const item of [read.value.current, ...(read.value.history ?? [])]) {
    if (!item || (target && !item.taskIds.includes(target))) continue;
    entries.push(item);
  }
}
const rows = entries.sort((a,b)=>b.startedAt-a.startedAt).slice(0,limit);
if (values.json) console.log(JSON.stringify(rows,null,2));
else {
  console.log("按用户请求合并执行、复核和返工。额度为官方 CLI 账户窗口的观测差值（百分点），可能受并发、计量延迟或账户不同影响，非单任务账单。");
  if (!rows.length) console.log("暂无匹配的任务记录。");
  for (const t of rows) {
    console.log(`${new Date(t.startedAt).toLocaleString()} · ${t.request} · ${t.finishedAt ? "已结束" : "未收口"} · ${t.coverage === "partial" ? "记录不全" : "已观测"}`);
    console.log(`  任务 ${t.taskIds.join(", ") || "未取得 ID"} · 模型 ${t.models.join(", ")}`);
    console.log(`  主生成 ${t.generations} · 派发 ${t.dispatches} · 追问 ${t.followups} · 状态 ${t.statusQueries} · 本地等待 ${t.waiters} · 定时/查进度 ${t.schedules} · 只读 ${t.reads} · 实作 ${t.directWork} · 原生代理 ${t.nativeAgents}`);
    console.log(`  拦截 ${JSON.stringify(t.blocked)} · 额度 ${t.quotaUsedPoints ? JSON.stringify(t.quotaUsedPoints) : "无可比样本"}`);
  }
}
