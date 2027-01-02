import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { isWithin, isWorkspaceAbsolute, normalizeWorkspacePaths, pathMatchesWorkspace } from "../lib/workspaces.mjs";

const win = path.win32;
const posix = path.posix;

test("Windows workspace URIs preserve Unicode, spaces, drive letters and literal percent signs", () => {
  const values = normalizeWorkspacePaths([
    "file:///C:/Users/%E5%B0%8F%E6%98%8E/My%20Project",
    "c:/users/小明/My Project",
    "file:///D%3A/%E9%A1%B9%E7%9B%AE/%2520",
    "file://localhost/E:/A%23B",
    "F:/中文路径/资料 目录"
  ], win);
  assert.deepEqual(values, [
    "C:\\Users\\小明\\My Project",
    "D:\\项目\\%20",
    "E:\\A#B",
    "F:\\中文路径\\资料 目录"
  ]);
});

test("Windows workspace parsing rejects relative, device and malformed paths", () => {
  for (const value of ["C:relative", "/current-drive", "\\current-drive", "\\\\server", "\\\\?\\C:\\project", "\\\\.\\pipe\\name", "C:\\file:stream", "C:\\bad\0name"]) {
    assert.equal(isWorkspaceAbsolute(value, win), false, value);
  }
  assert.deepEqual(normalizeWorkspacePaths([
    "file:///C:/bad%ZZ", "file:///C:/bad%00name", "file:///C:/a%2Fb", "file:///C:/a%5Cb",
    "file:///C:/a?query", "file:///C:/a#fragment", "file:///tmp/project", "https://example.invalid/a", "C:relative"
  ], win), []);
});

test("Windows drive roots cannot match workspaces or slots on another drive", () => {
  assert.equal(pathMatchesWorkspace("C:/项目/子目录", "c:/", win), true);
  assert.equal(pathMatchesWorkspace("D:/项目/子目录", "C:/", win), false);
  assert.equal(pathMatchesWorkspace("C:/项目", "C:/项目二", win), false);
  assert.equal(pathMatchesWorkspace("D:/Project", "d:/project/中文", win), true);
  assert.equal(isWithin("D:/Project/../other", "D:/Project", win), false);
});

test("UNC workspaces remain isolated by server and share", () => {
  const [workspace] = normalizeWorkspacePaths(["file://server/share/%E9%A1%B9%E7%9B%AE%20A"], win);
  assert.equal(workspace, "\\\\server\\share\\项目 A");
  assert.equal(pathMatchesWorkspace(workspace, "//SERVER/SHARE/", win), true);
  assert.equal(pathMatchesWorkspace(workspace, "//server/other/", win), false);
  assert.equal(pathMatchesWorkspace(workspace, "//elsewhere/share/", win), false);
  assert.equal(pathMatchesWorkspace(workspace, "C:/", win), false);
});

test("POSIX workspace behavior remains separate from Windows URI semantics", () => {
  assert.deepEqual(normalizeWorkspacePaths(["file:///tmp/中文%20项目", "file://remote/tmp/project", "/tmp/中文 项目"], posix), ["/tmp/中文 项目"]);
  assert.equal(pathMatchesWorkspace("/tmp/project/sub", "/tmp/project", posix), true);
  assert.equal(pathMatchesWorkspace("/tmp/project-2", "/tmp/project", posix), false);
  assert.equal(pathMatchesWorkspace("/tmp/project", "/", posix), true);
});

import { cooldownKey } from "../lib/auto-prepare.mjs";
test("Windows WebView IDN, Hook URI and cooldown key address the same share", () => {
  const uri = new URL("file://文件/Share/A");
  const native = `\\\\${uri.hostname}\\share\\a`;
  const [one, two] = normalizeWorkspacePaths([native, uri.href], path.win32);
  assert.equal(two, undefined);
  assert.equal(one, "\\\\文件\\share\\a");
  assert.equal(cooldownKey("C:/My Project", path.win32), cooldownKey("c:\\my project\\", path.win32));
});
