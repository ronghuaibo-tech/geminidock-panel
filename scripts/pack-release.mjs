#!/usr/bin/env node
/** Build a review ZIP using Python 3's UTF-8-aware standard-library writer. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const args = process.argv.slice(2);
if (args.length && args[0] !== "--out") throw new Error("invalid_arguments");
if (args[0] === "--out" && (!args[1] || args[1].startsWith("--"))) throw new Error("missing_output_path");
if (args.length > 2) throw new Error("invalid_arguments");
const outputValue = args[1];
const outDir = outputValue ? path.dirname(path.resolve(root, outputValue)) : path.join(root, "dist");

function collectModules(relativeDir) {
  const rootDir = path.join(root, relativeDir);
  if (!fs.lstatSync(rootDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`missing_release_entry:${relativeDir}`);
  }
  const files = [];
  const visit = (absoluteDir, relativePath) => {
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const absolutePath = path.join(absoluteDir, entry.name);
      const archivePath = path.posix.join(relativePath, entry.name);
      if (entry.isDirectory()) visit(absolutePath, archivePath);
      else if (entry.isFile() && entry.name.endsWith(".mjs")) files.push(archivePath);
    }
  };
  visit(rootDir, relativeDir);
  return files;
}

const entries = [
  "windows/SelfCheck.cmd", "windows/self-check.mjs", "windows/self-check.ps1",
  "windows/cli.mjs", "windows/core.mjs", "windows/mcp.mjs", "windows/desktop.ps1", "docs/Windows.md",
  "plugin.json", "hooks.json", "package.json", "README.md", "LICENSE", "SECURITY-AUDIT.md",
  "assets/logo.svg",
  "sidecars/panel/sidecar.json", "sidecars/panel/server.mjs", "sidecars/panel/index.html",
  "sidecars/panel/app.js", "sidecars/panel/style.css",
  "docs/M0-验证记录.md", "docs/设计说明-v0.3.md", "docs/发布说明-v0.5.2.md",
  "scripts/m0-report.mjs", "scripts/pack-release.mjs", "scripts/wait-task.mjs", "scripts/sync-policy.mjs",
  "policy/gemini-client-first.md", "policy/gemini-app.SKILL.md",
  "scripts/geminidock-unlimited.patch", "test/verify-core-wait.py",
  "scripts/geminidock-wait-forever.patch",
  "scripts/geminidock-private-state.patch",
  "scripts/geminidock-coordinator.patch", "scripts/usage-report.mjs",
  "agents/geminidock-coordinator.md", "agents/geminidock-acceptance.md",
  ...collectModules("hooks"), ...collectModules("lib"), ...collectModules("test")
].sort();
for (const entry of entries) {
  if (!fs.lstatSync(path.join(root, entry), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`missing_release_entry:${entry}`);
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const finalPath = outputValue
  ? path.resolve(root, outputValue)
  : path.join(outDir, `geminidock-panel-${pkg.version}-${stamp}-${randomBytes(3).toString("hex")}.zip`);
fs.mkdirSync(outDir, { recursive: true });
if (fs.lstatSync(finalPath, { throwIfNoEntry: false })) throw new Error("output_exists");
const tempPath = path.join(outDir, `.geminidock-panel-${process.pid}-${randomBytes(6).toString("hex")}.zip`);

// Python sets the standard UTF-8 flag on non-ASCII names. Some system zip
// versions emit UTF-8 bytes without that flag, even with a UTF-8 locale.
// Isolated mode also excludes source-tree Python modules from import lookup.
const zipWriter = `
import json, pathlib, stat, sys, zipfile
root = pathlib.Path(sys.argv[1]).resolve(strict=True)
with zipfile.ZipFile(sys.argv[2], "x", compression=zipfile.ZIP_DEFLATED, compresslevel=9, strict_timestamps=False) as archive:
    for entry in json.load(sys.stdin):
        parts = pathlib.PurePosixPath(entry).parts
        if not parts or entry.startswith("/") or any(p in (".", "..") for p in parts):
            raise ValueError("invalid_release_entry")
        source = root
        for part in parts:
            source = source / part
            if source.is_symlink():
                raise ValueError("symlink_release_entry")
        if not stat.S_ISREG(source.stat().st_mode):
            raise ValueError("non_file_release_entry")
        archive.write(source, entry)
`;
try {
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-X", "utf8", "-c", zipWriter, root, tempPath], {
    cwd: root,
    input: JSON.stringify(entries),
    stdio: ["pipe", "inherit", "inherit"]
  });
  // Both paths share a directory. Linking publishes the completed file
  // atomically and refuses every existing target, including dangling links.
  fs.linkSync(tempPath, finalPath);
} finally {
  fs.rmSync(tempPath, { force: true });
}
const kb = fs.statSync(finalPath).size / 1024;
console.log(`packed ${path.relative(root, finalPath)} (${kb.toFixed(1)} KB)`);
