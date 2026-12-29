#!/usr/bin/env node
/**
 * Build dist/geminidock-panel-<version>.zip from the working tree
 * (excludes node_modules, .git, dist, .DS_Store).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const outDir = path.join(root, "dist");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `geminidock-panel-${pkg.version}.zip`);
fs.rmSync(out, { force: true });

const entries = fs
  .readdirSync(root)
  .filter((n) => !["node_modules", ".git", "dist", ".DS_Store"].includes(n))
  .sort();

execFileSync(
  "zip",
  ["-r", "-q", out, ...entries, "-x", "*/node_modules/*", "*/.git/*", "*.DS_Store"],
  { cwd: root, stdio: "inherit" }
);

const kb = fs.statSync(out).size / 1024;
console.log(`packed ${path.relative(root, out)} (${kb.toFixed(1)} KB)`);
