import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { agyEnvironment, windowsLocalAppData } from "./platform.mjs";

const exec = promisify(execFile);
const checker = fileURLToPath(new URL("../windows/self-check.ps1", import.meta.url));
const helper = fileURLToPath(new URL("../windows/desktop.ps1", import.meta.url));
export const supportedWindows = (release = os.release()) => Number(release.split(".")[2]) >= 26100;
export const windowsProfile = (home = os.homedir(), env = process.env) =>
  path.win32.join(windowsLocalAppData(home, env), "GeminiDock", "uia.json");

export function nativePowerShell(home, env) {
  const safe = agyEnvironment(home, env, "win32");
  // Do not inherit a PowerShell 7 host's module directories in the 5.1 child.
  const psHome = path.win32.join(safe.SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  safe.PSModulePath = path.win32.join(psHome, "Modules");
  return { exe: path.win32.join(psHome, "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta"], env: safe };
}

// false means an authoritative negative. Never turn a failed query into 'not running'.
export async function processRunning(name, { platform = process.platform, run = exec } = {}) {
  try {
    const options = { timeout: 5000, windowsHide: true };
    if (platform === "win32") {
      const { exe, args, env } = nativePowerShell(os.homedir(), process.env);
      if (!["Antigravity", "Gemini"].includes(name)) return null;
      const query = `[bool]([Diagnostics.Process]::GetProcessesByName('${name}') | Where-Object { $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId })`;
      const { stdout } = await run(exe, [...args, "-Command", query], { ...options, env });
      return /^True$/i.test(stdout.trim()) ? true : /^False$/i.test(stdout.trim()) ? false : null;
    }
    await run("/usr/bin/pgrep", name === "Antigravity" ? ["-a", "-x", name] : ["-x", name], options);
    return true;
  } catch (err) { return platform !== "win32" && err.code === 1 ? false : null; }
}

// One ACL pass per batch. A writable third-party ACE or unknown owner fails closed.
// For private task state, even third-party read access is disallowed.
export function checkWindowsAcl(paths, { privateData = false } = {}) {
  if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== "string" || !p.trim())) return false;
  const { exe, args, env } = nativePowerShell(os.homedir(), process.env);
  const script = `
    $ErrorActionPreference = 'Stop'
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($me, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0')
    $paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
    if (!$paths) { throw 'missing_paths' }
    foreach ($item in $paths) {
      # Use the .NET Framework APIs in Windows PowerShell 5.1. No autoload of
      # Microsoft.PowerShell.Security, wildcard expansion or localized ACE names.
      if ([IO.Directory]::Exists($item)) { $acl = [IO.Directory]::GetAccessControl($item) }
      elseif ([IO.File]::Exists($item)) { $acl = [IO.File]::GetAccessControl($item) }
      else { throw 'missing_path' }
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'owner' }
      $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      if (!$rules.Count) { throw 'empty' }
      foreach ($rule in $rules) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
            ([int]$rule.FileSystemRights -band ${privateData ? -1 : 0xD0156})) { throw 'access' }
      }
    }
    'OK'`;
  try {
    return execFileSync(exe, [...args, "-Command", script], { env, windowsHide: true, timeout: 30000,
      input: Buffer.from(JSON.stringify(paths)).toString("base64"), encoding: "utf8", stdio: "pipe" }).trim() === "OK";
  } catch { return false; }
}

// User text, project paths and selectors are never interpolated into a shell command.
export async function desktop(action, payload = {}, { home = os.homedir(), env = process.env } = {}) {
  if (process.platform !== "win32") throw new Error("windows_required");
  const readOnly = action === "probe" || action === "self-check";
  if (!readOnly && !supportedWindows()) throw new Error("windows_11_24h2_required");
  const profile = windowsProfile(home, env);
  if (!readOnly && !(await fs.lstat(profile).catch(() => null))?.isFile()) throw new Error("uia_profile_required");
  const { exe, args, env: safe } = nativePowerShell(home, env);
  return new Promise((resolve, reject) => {
    const child = execFile(exe, [...args, "-File", action === "self-check" ? checker : helper], { windowsHide: true, env: safe,
      maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (err, stdout) => {
      let result;
      try { result = JSON.parse(stdout.replace(/^﻿/, "")); } catch {}
      if (err || !result?.ok || result.partial === true) {
        const message = /^[a-z_]{2,64}$/.test(result?.error) ? result.error : "uia_unavailable";
        reject(new Error(message));
      } else resolve(result);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(JSON.stringify({ ...payload, action, profile })).toString("base64"));
  });
}
