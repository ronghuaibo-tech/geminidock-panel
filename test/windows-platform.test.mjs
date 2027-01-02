import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { agyEnvironment, agyExecutable, defaultStateDir, envValue, sameNativePath, stateDirectory, windowsAbsolute, windowsLocalAppData } from "../lib/platform.mjs";

const win = path.win32;
const home = win.normalize("C:/Users/测试 用户");
const env = {
  UserProfile: home,
  LocalAppData: "D:/本地 数据/Local",
  AppData: "D:/本地 数据/Roaming",
  SystemRoot: "C:/Windows",
  Temp: "D:/临时 文件",
  Path: "C:/untrusted-workspace;C:/Windows/System32",
  NODE_OPTIONS: "--require untrusted.js",
  ANTIGRAVITY_SIDECAR_UI_TOKEN: "fixture-only",
  ANTIGRAVITY_CSRF_TOKEN: "fixture-only"
};

test("Windows state defaults are independent of cwd and honor redirected LocalAppData", () => {
  const options = { platform: "win32", home };
  assert.equal(envValue(env, "LOCALAPPDATA", "win32"), env.LocalAppData);
  assert.equal(defaultStateDir(env, options), win.normalize("D:/本地 数据/Local/GeminiDock/state"));
  assert.equal(stateDirectory(env, options), defaultStateDir(env, options));
  assert.equal(stateDirectory({ ...env, GEMINI_APP_RUN_STATE_DIR: "E:/任务 状态/中文" }, options), win.normalize("E:/任务 状态/中文"));
  assert.equal(stateDirectory({ ...env, GEMINI_APP_RUN_STATE_DIR: "//server/share/任务" }, options), win.normalize("//server/share/任务"));
  for (const invalid of ["relative", "C:relative", "/tmp/state", "\\\\.\\pipe\\state", "C:/state:stream", "C:/bad\0name"]) {
    assert.throws(() => stateDirectory({ ...env, GEMINI_APP_RUN_STATE_DIR: invalid }, options), /invalid_state_dir/);
  }
});

test("Windows agy uses the official install location and allows an explicit native executable", () => {
  assert.equal(agyExecutable(home, env, "win32"), win.normalize("D:/本地 数据/Local/agy/bin/agy.exe"));
  const custom = "E:/自定义 安装/Antigravity/agy.exe";
  assert.equal(agyExecutable(home, { ...env, GEMINIDOCK_AGY_BIN: custom }, "win32"), win.normalize(custom));
  for (const invalid of ["agy.exe", "C:agy.exe", "C:/tools/agy.cmd", "C:/tools/other.exe", "//server/share/agy.exe", "C:/tools/agy.exe --flag"]) {
    assert.equal(agyExecutable(home, { ...env, GEMINIDOCK_AGY_BIN: invalid }, "win32"), null, invalid);
  }
});

test("Windows CLI environment keeps required system paths without leaking host credentials or preloads", () => {
  const child = agyEnvironment(home, env, "win32");
  assert.equal(child.USERPROFILE, home);
  assert.equal(child.LOCALAPPDATA, win.normalize(env.LocalAppData));
  assert.equal(child.APPDATA, env.AppData);
  assert.equal(child.TEMP, env.Temp);
  assert.equal(child.ComSpec, win.normalize("C:/Windows/System32/cmd.exe"));
  assert.ok(child.PATH.split(";").every(value => windowsAbsolute(value)));
  assert.ok(!child.PATH.includes("untrusted-workspace"));
  for (const key of ["NODE_OPTIONS", "NODE_PATH", "ANTIGRAVITY_SIDECAR_UI_TOKEN", "ANTIGRAVITY_CSRF_TOKEN"]) {
    assert.equal(Object.hasOwn(child, key), false, key);
  }
  assert.throws(() => agyEnvironment(home, {}, "win32"), /windows_system_root_missing/);
});

test("explicit fixture home does not inherit the real desktop user's CLI or runtime data", () => {
  const fixture = win.normalize("E:/临时测试/用户");
  assert.equal(windowsLocalAppData(fixture, env), win.join(fixture, "AppData", "Local"));
  assert.equal(agyExecutable(fixture, env, "win32"), win.join(fixture, "AppData", "Local", "agy", "bin", "agy.exe"));
  const child = agyEnvironment(fixture, env, "win32");
  assert.equal(child.APPDATA, win.join(fixture, "AppData", "Roaming"));
  assert.equal(child.TEMP, win.join(fixture, "AppData", "Local", "Temp"));
});

test("native entrypoint comparison accepts Windows case and slash differences but not another volume", () => {
  assert.equal(sameNativePath("C:/目录 A/hooks/session-start.mjs", "c:\\目录 A\\HOOKS\\session-start.mjs", "win32"), true);
  assert.equal(sameNativePath("C:/项目/main.mjs", "D:/项目/main.mjs", "win32"), false);
  assert.equal(sameNativePath("//server/share/main.mjs", "//server/other/main.mjs", "win32"), false);
  assert.equal(sameNativePath("C:main.mjs", "C:/main.mjs", "win32"), false);
  assert.equal(sameNativePath("/Users/A/main.mjs", "/Users/a/main.mjs", "darwin"), false);
});

test("macOS CLI and state defaults retain the original behavior", () => {
  assert.equal(defaultStateDir({}, { platform: "darwin" }), "/tmp/gemini-app-run-state");
  assert.equal(stateDirectory({ GEMINI_APP_RUN_STATE_DIR: "/private/tmp/测试" }, { platform: "darwin" }), "/private/tmp/测试");
  assert.equal(agyExecutable("/Users/test", {}, "darwin"), "/Users/test/.local/bin/agy");
  assert.deepEqual(agyEnvironment("/Users/test", {}, "darwin"), {
    HOME: "/Users/test", PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin", LANG: "en_US.UTF-8"
  });
});
