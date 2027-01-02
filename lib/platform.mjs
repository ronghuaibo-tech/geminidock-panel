/** Shared platform layout for hooks, sidecar, CLI and the local task waiter. */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const text = value => typeof value === "string" ? value.trim() : "";

/** Windows environment names are case-insensitive, including in injected fixtures. */
export function envValue(env, key, platform = process.platform) {
  if (!env || typeof env !== "object") return "";
  if (Object.hasOwn(env, key)) return text(env[key]);
  if (platform !== "win32") return "";
  const found = Object.keys(env).find(name => name.toLowerCase() === key.toLowerCase());
  return found === undefined ? "" : text(env[found]);
}

/** A fully qualified Windows filesystem path, not a drive-relative or device path. */
export function windowsAbsolute(value, { allowUnc = true } = {}) {
  if (typeof value !== "string" || !value || /[\x00-\x1f<>"|?*]/.test(value)) return false;
  const p = value.replaceAll("/", "\\");
  if (/^[a-z]:\\/i.test(p)) return !p.slice(2).includes(":");
  if (!allowUnc || !p.startsWith("\\\\") || p.includes(":")) return false;
  const [server, share] = p.slice(2).split("\\");
  return Boolean(server && share && ![server, share].some(part => part === "." || part === ".."));
}

export function windowsLocalAppData(home, env = process.env) {
  const win = path.win32;
  if (!windowsAbsolute(home)) throw new Error("invalid_windows_home");
  const profile = envValue(env, "USERPROFILE", "win32");
  const local = envValue(env, "LOCALAPPDATA", "win32");
  // An explicitly supplied test/installation home must not accidentally address
  // the current desktop user's real CLI or state directory.
  const sameProfile = !profile || (windowsAbsolute(profile) && win.relative(home, profile) === "");
  if (sameProfile && windowsAbsolute(local)) return win.normalize(local);
  return win.join(home, "AppData", "Local");
}

export function defaultStateDir(env = process.env, { platform = process.platform, home } = {}) {
  if (platform !== "win32") return "/tmp/gemini-app-run-state";
  const profile = home ?? (envValue(env, "USERPROFILE", platform) || os.homedir());
  return path.win32.join(windowsLocalAppData(profile, env), "GeminiDock", "state");
}

export function stateDirectory(env = process.env, { platform = process.platform, home } = {}) {
  const custom = envValue(env, "GEMINI_APP_RUN_STATE_DIR", platform);
  if (!custom) return defaultStateDir(env, { platform, home });
  if (platform !== "win32") return path.posix.resolve(custom);
  // Relative overrides would resolve differently in hooks, sidecars and MCP.
  if (!windowsAbsolute(custom)) throw new Error("invalid_state_dir");
  return path.win32.normalize(custom);
}

/** Official Windows installer defaults to LOCALAPPDATA/agy/bin/agy.exe.
 * GEMINIDOCK_AGY_BIN is an explicit plugin override, not a host-owned variable.
 * Never search the workspace or launch a shell wrapper in place of the binary.
 */
export function agyExecutable(home = os.homedir(), env = process.env, platform = process.platform) {
  const override = envValue(env, "GEMINIDOCK_AGY_BIN", platform);
  if (platform === "win32") {
    if (override) {
      if (!windowsAbsolute(override, { allowUnc: false }) || path.win32.basename(override).toLowerCase() !== "agy.exe") return null;
      return path.win32.normalize(override);
    }
    return path.win32.join(windowsLocalAppData(home, env), "agy", "bin", "agy.exe");
  }
  if (override) return path.posix.isAbsolute(override) && !override.includes("\0") ? path.posix.normalize(override) : null;
  return path.posix.join(home, ".local", "bin", "agy");
}

/** Keep the CLI environment deliberately small; do not forward Sidecar tokens,
 * Node preloads, model credentials, arbitrary PATH entries or workspace settings.
 */
export function agyEnvironment(home = os.homedir(), env = process.env, platform = process.platform) {
  if (platform !== "win32") {
    return { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin", LANG: "en_US.UTF-8" };
  }
  const win = path.win32;
  const get = key => envValue(env, key, platform);
  const local = windowsLocalAppData(home, env);
  const profile = get("USERPROFILE");
  const sameProfile = !profile || (windowsAbsolute(profile) && win.relative(home, profile) === "");
  const root = get("SystemRoot") || get("WINDIR");
  if (!windowsAbsolute(root, { allowUnc: false })) throw new Error("windows_system_root_missing");
  const system = win.join(root, "System32");
  const userPath = (key, fallback) => sameProfile && windowsAbsolute(get(key)) ? get(key) : fallback;
  const result = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: local,
    APPDATA: userPath("APPDATA", win.join(home, "AppData", "Roaming")),
    TEMP: userPath("TEMP", win.join(local, "Temp")),
    TMP: userPath("TMP", win.join(local, "Temp")),
    SystemRoot: root,
    WINDIR: root,
    ComSpec: win.join(system, "cmd.exe"),
    PATH: [system, root, win.join(system, "Wbem"), win.join(system, "WindowsPowerShell", "v1.0")].join(";"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD"
  };
  for (const key of ["PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "NUMBER_OF_PROCESSORS"]) {
    if (get(key)) result[key] = get(key);
  }
  return result;
}

/** Normalize entrypoint paths without executing a module merely because it was imported. */
export function sameNativePath(left, right, platform = process.platform) {
  if (typeof left !== "string" || typeof right !== "string" || !left || !right) return false;
  if (platform === "win32") {
    if (!windowsAbsolute(left) || !windowsAbsolute(right)) return false;
    return path.win32.relative(path.win32.normalize(left), path.win32.normalize(right)) === "";
  }
  return path.posix.resolve(left) === path.posix.resolve(right);
}

export function isDirectEntry(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  const canonical = value => {
    const absolute = path.resolve(value);
    try { return fs.realpathSync.native(absolute); } catch { return absolute; }
  };
  return sameNativePath(canonical(entry), canonical(fileURLToPath(moduleUrl)));
}
