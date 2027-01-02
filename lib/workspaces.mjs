/** Workspace paths shared by the panel, hooks, task reader and slot manager. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, domainToUnicode } from "node:url";
import { nonEmptyString } from "./paths.mjs";

/** Reject drive-relative paths, device namespaces and incomplete UNC roots. */
export function isWorkspaceAbsolute(value, paths = path) {
  if (typeof value !== "string" || !value || value.includes("\0")) return false;
  if (paths !== path.win32) return paths.isAbsolute(value);
  const native = value.replaceAll("/", "\\");
  if (/^[a-z]:\\/i.test(native)) return !/[<>:"|?*\x00-\x1f]/.test(native.slice(2));
  if (!native.startsWith("\\\\")) return false;
  const [server, share] = native.slice(2).split("\\");
  if (!server || !share || [server, share].some(part => part === "." || part === "..")) return false;
  return !/[<>:"|?*\x00-\x1f]/.test(native.slice(2));
}

function fromWorkspaceUri(raw, paths) {
  const url = new URL(raw);
  if (url.protocol !== "file:" || url.search || url.hash || url.username || url.password) return "";
  if (paths !== path.win32) {
    if (url.hostname && url.hostname !== "localhost") return "";
    if (process.platform !== "win32") return fileURLToPath(url);
    if (/%2f/i.test(url.pathname)) return "";
    return decodeURIComponent(url.pathname);
  }
  // Decode exactly once. Encoded separators must not change the path structure.
  // Keep this explicit so Windows parsing is testable on Node 20/macOS as well.
  if (/%(?:2f|5c)/i.test(url.pathname)) return "";
  const decoded = decodeURIComponent(url.pathname);
  if (url.hostname && url.hostname !== "localhost") {
    const host = domainToUnicode(url.hostname);
    if (!host || !decoded.startsWith("/") || decoded.startsWith("//")) return "";
    return `\\\\${host}${decoded.replaceAll("/", "\\")}`;
  }
  if (!/^\/[a-z]:\//i.test(decoded)) return "";
  return decoded.slice(1).replaceAll("/", "\\");
}

/** Convert hook paths and host file URIs into native absolute paths. */
export function normalizeWorkspacePaths(list, paths = path) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    let value = nonEmptyString(raw);
    if (!value) continue;
    try {
      if (/^file:\/\//i.test(value)) value = fromWorkspaceUri(value, paths);
      if (value.length < 2 || value.length > 1024 || !isWorkspaceAbsolute(value, paths)) continue;
      // WebView URL.hostname exposes IDNs in ASCII. Canonicalize native
      // UNC input here too, before both manual and automatic preparation.
      if (paths === path.win32 && /^[\\/]{2}/.test(value)) {
        value = value.replace(/^([\\/]{2})([^\\/]+)/, (_, prefix, host) =>
          prefix + (/^xn--|\.xn--/i.test(host) ? domainToUnicode(host) || host : host));
      }
      const normalized = paths.resolve(value);
      const key = paths === path.win32 ? normalized.toLowerCase() : normalized;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(normalized);
      if (out.length >= 20) break;
    } catch {
      // An invalid URI must not discard other valid workspaces.
    }
  }
  return out;
}

/** Lexical containment for workspace matching, never a substitute for realpath checks. */
export function isWithin(child, parent, paths = path) {
  if (!isWorkspaceAbsolute(child, paths) || !isWorkspaceAbsolute(parent, paths)) return false;
  const from = paths.resolve(parent);
  const to = paths.resolve(child);
  if (paths === path.win32 && paths.parse(from).root.toLowerCase() !== paths.parse(to).root.toLowerCase()) return false;
  const rel = paths.relative(from, to);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel));
}

/** Resolve existing workspace links without treating relative input as a workspace. */
export async function resolveRealPath(p) {
  const value = nonEmptyString(p);
  if (!isWorkspaceAbsolute(value)) return "";
  try {
    return await fs.realpath(value);
  } catch {
    return path.resolve(value);
  }
}

/** Parent/child matching stays within the same drive or UNC share, even at its root. */
export function pathMatchesWorkspace(candidate, workspace, paths = path) {
  return isWithin(candidate, workspace, paths) || isWithin(workspace, candidate, paths);
}
