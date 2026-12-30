/**
 * Workspace path helpers shared by the state reader (conversation-scoped
 * current task) and the auto slot-creation logic.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { nonEmptyString } from "./paths.mjs";

/** Normalise `workspacePaths` from a hook payload or the panel's URI list. */
export function normalizeWorkspacePaths(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    let p = typeof raw === "string" ? raw.trim() : "";
    if (!p) continue;
    if (p.startsWith("file://")) {
      try {
        p = decodeURIComponent(new URL(p).pathname);
      } catch {
        continue;
      }
    }
    if (!path.isAbsolute(p) || p.length < 2 || p.length > 1024) continue;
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
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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
