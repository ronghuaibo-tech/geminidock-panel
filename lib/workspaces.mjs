/**
 * Workspace path helpers shared by the state reader (conversation-scoped
 * current task) and the auto slot-creation logic.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nonEmptyString } from "./paths.mjs";

/** Normalise `workspacePaths` from a hook payload or the panel's URI list. */
export function normalizeWorkspacePaths(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    let p = typeof raw === "string" ? raw.trim() : "";
    if (!p) continue;
    if (/^file:\/\//i.test(p)) {
      try {
        const url = new URL(p);
        if (url.protocol !== "file:") continue;
        p = fileURLToPath(url);
      } catch {
        continue;
      }
    }
    if (p.includes("\0") || !path.isAbsolute(p) || p.length < 2 || p.length > 1024) continue;
    const norm = path.resolve(p);
    if (!out.includes(norm)) out.push(norm);
    if (out.length >= 20) break;
  }
  return out;
}

/** True when `child` is `parent` itself or lives below it. */
export function isWithin(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** os.path.realpath when possible, else path.resolve (for symlinked workspaces). */
export async function resolveRealPath(p) {
  const s = nonEmptyString(p);
  if (!s) return "";
  try {
    return await fs.realpath(s);
  } catch {
    return path.resolve(s);
  }
}

/**
 * A task belongs to a workspace when the task's `dir` (or its connected
 * `mount_dir` root) matches the workspace or sits inside / above it. Avoids
 * matching everything when a workspace is a very broad root.
 */
export function pathMatchesWorkspace(candidate, workspace) {
  if (!candidate || !workspace) return false;
  const w = path.resolve(workspace);
  if (w === "/" || w === path.parse(w).root) return true;
  return isWithin(candidate, w) || isWithin(w, candidate);
}
