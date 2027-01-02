#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applySyncPlan, createSyncPlan, readSyncPlan, writeSyncPlan } from "../lib/policy-sync.mjs";

const usage = `用法
  node scripts/sync-policy.mjs [--root <源码目录>] [--home <用户目录>]
  node scripts/sync-policy.mjs [--root <源码目录>] [--home <用户目录>] --plan <新建计划文件>
  node scripts/sync-policy.mjs --apply --plan <已保存计划文件> [--root <源码目录>] [--home <用户目录>]

默认只读预览，一次输出 JSON，包含所有源路径、目标路径及 SHA-256，不输出文件内容。
预览时传入 --plan 会以独占方式保存计划，同时将计划输出到标准输出。
应用必须同时传入 --apply 和 --plan，使用计划中固定的源码目录和用户目录。
显式指定的 --root 和 --home 必须与计划一致。目录必须为真实目录且归当前用户所有。
已安装插件的 plugin.json 和 package.json 名称均须为 geminidock-panel。
应用前核对全部路径、目录身份及源和目标快照，然后备份并逐文件原子替换。
应用输出 manifest JSON，含备份目录及每个目标对应的原始哈希、权限和备份文件。
备份位于用户目录的 .geminidock-policy-sync-backups 独立子目录，保留 manifest.json。
恢复已有文件时，按 manifest 的 backup 与 target 映射核对哈希并恢复 previousMode。
wasAbsent 为 true 的目标原先不存在，可按 manifest 单独确认恢复处理。
重复执行已完成的计划会输出 unchanged。多文件中途失败时保留备份和 prepared 清单。
`;

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") {
      if (args.length !== 1) throw new Error("invalid_arguments");
      return { help: true };
    }
    if (argument === "--apply") {
      if (options.apply) throw new Error("duplicate_argument --apply");
      options.apply = true;
      continue;
    }
    if (!["--root", "--home", "--plan"].includes(argument)) throw new Error(`invalid_argument ${argument}`);
    const key = argument.slice(2);
    const value = args[index + 1];
    if (options[key] !== undefined || !value || value.startsWith("--")) throw new Error(`invalid_argument ${argument}`);
    options[key] = path.resolve(value);
    index += 1;
  }
  if (options.apply && !options.plan) throw new Error("apply_requires_plan");
  return options;
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage);
  } else if (options.apply) {
    const plan = readSyncPlan(options.plan);
    const manifest = applySyncPlan(plan, {
      root: options.root ?? plan.root,
      home: options.home ?? plan.home
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  } else {
    const plan = createSyncPlan({
      root: options.root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      home: options.home ?? os.homedir()
    });
    if (options.plan) writeSyncPlan(plan, options.plan);
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({ error: error.message, backupDirectory: error.backupDirectory ?? null })}\n`);
  process.exitCode = 1;
}
