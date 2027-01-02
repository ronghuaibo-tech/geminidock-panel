import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { checkWindowsAcl } from "./windows-native.mjs";
import { execFileSync } from "node:child_process";

export const PLUGIN_NAME = "geminidock-panel";
export const PLUGIN_FILES = Object.freeze([
  "lib/host-surface.mjs",
  "windows/SelfCheck.cmd", "windows/self-check.mjs", "windows/self-check.ps1",
  "windows/cli.mjs", "windows/core.mjs", "windows/mcp.mjs", "windows/desktop.ps1", "docs/Windows.md",
  "lib/windows-native.mjs", "test/windows-core.test.mjs",
  "lib/platform.mjs",
  "test/windows-platform.test.mjs",
  "lib/paths.mjs",
  "lib/process-lock.mjs",
  "lib/turn-state.mjs",
  "lib/coordinator.mjs",
  "lib/task-usage.mjs",
  "lib/panel-usage.mjs",
  "lib/plugin-switch.mjs",
  "lib/plugin-reload.mjs",
  "lib/account-config.mjs",
  "lib/account.mjs",
  "lib/auto-prepare.mjs",
  "lib/diagnostics.mjs",
  "lib/hook-scope.mjs",
  "lib/state-reader.mjs",
  "lib/workspaces.mjs",
  "sidecars/panel/sidecar.json",
  "scripts/m0-report.mjs",
  "assets/logo.svg",
  "docs/M0-验证记录.md",
  "docs/设计说明-v0.3.md",
  "docs/发布说明-v0.5.2.md",
  "LICENSE",
  "SECURITY-AUDIT.md",
  "test/account.test.mjs",
  "test/auto-prepare.test.mjs",
  "test/diagnostics.test.mjs",
  "test/helpers.mjs",
  "test/process-lock.test.mjs",
  "test/settings.test.mjs",
  "test/state-reader.test.mjs",
  "test/windows-workspaces.test.mjs",
  "agents/geminidock-coordinator.md",
  "agents/geminidock-acceptance.md",
  "scripts/usage-report.mjs",
  "scripts/geminidock-wait-forever.patch",
  "scripts/geminidock-private-state.patch",
  "scripts/geminidock-coordinator.patch",
  "hooks/pre-tool-use.mjs",
  "hooks/usage.mjs",
  "hooks/session-start.mjs",
  "hooks/pre-invocation.mjs",
  "lib/delegation-policy.mjs",
  "lib/settings.mjs",
  "lib/task-waiter.mjs",
  "lib/policy-sync.mjs",
  "scripts/wait-task.mjs",
  "scripts/sync-policy.mjs",
  "scripts/pack-release.mjs",
  "scripts/geminidock-unlimited.patch",
  "test/verify-core-wait.py",
  "test/coordinator.test.mjs",
  "test/delegation-policy.test.mjs",
  "test/hook.test.mjs",
  "test/pack-release.test.mjs",
  "test/panel-ui.test.mjs",
  "test/policy-sync.test.mjs",
  "test/server.test.mjs",
  "test/task-waiter.test.mjs",
  "test/turn-state.test.mjs",
  "test/usage.test.mjs",
  "test/panel-usage.test.mjs",
  "test/plugin-switch.test.mjs",
  "test/plugin-reload.test.mjs",
  "policy/gemini-client-first.md",
  "policy/gemini-app.SKILL.md",
  "README.md",
  "sidecars/panel/index.html",
  "sidecars/panel/app.js",
  "sidecars/panel/style.css",
  "sidecars/panel/server.mjs",
  "plugin.json",
  "package.json",
  "hooks.json"
]);
export const POLICY_TARGETS = Object.freeze([
  Object.freeze({ source: "policy/gemini-client-first.md", target: ".gemini/config/rules/gemini-client-first.md" }),
  Object.freeze({ source: "policy/gemini-app.SKILL.md", target: ".local/share/geminidock/skills/gemini-app/SKILL.md" }),
  Object.freeze({ source: "policy/gemini-app.SKILL.md", target: ".agents/skills/gemini-app/SKILL.md" })
]);

const BACKUP_DIRECTORY = ".geminidock-policy-sync-backups";
const PLAN_VERSION = 1;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const inside = (base, candidate) => {
  const rel = path.relative(base, candidate);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

function fail(code, file) {
  const error = new Error(file ? `${code} ${file}` : code);
  error.code = code;
  throw error;
}

function parseJson(text, code) {
  try {
    return JSON.parse(text);
  } catch {
    fail(code);
  }
}

function directoryIdentity(stat) {
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o7777, uid: stat.uid };
}

/*
 * A child process pins the verified parent directory as its cwd. All operations
 * then use a single basename, so replacing an ancestor with a symlink cannot
 * redirect a later file operation through that symlink. O_NOFOLLOW protects
 * reads, and link/rename publishes a fully flushed file atomically.
 */
const FILE_WORKER = String.raw`
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
const windows = process.platform === "win32";
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const stop = (code) => { throw new Error(code); };
const dirIdentity = (s) => ({ dev: s.dev, ino: s.ino, mode: s.mode & 0o7777, uid: s.uid });
const identity = (s) => ({
  dev: s.dev, ino: s.ino, mode: s.mode & 0o7777, uid: s.uid,
  size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, nlink: s.nlink
});
function checkDirectory() {
  const stat = fs.statSync(".");
  if (!stat.isDirectory() || !same(dirIdentity(stat), request.directoryIdentity)
      || path.relative(fs.realpathSync("."), request.directory) !== "") stop("directory_changed");
}
function readFile(name) {
  const before = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!before) return { snapshot: null, data: null };
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1
      || (!windows && (before.uid !== process.getuid() || (before.mode & 0o7022)))) stop("unsafe_file");
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!same(identity(before), identity(opened))) stop("file_changed");
    const data = fs.readFileSync(fd);
    if (!same(identity(opened), identity(fs.fstatSync(fd)))
        || !same(identity(opened), identity(fs.lstatSync(name)))) stop("file_changed");
    return { snapshot: { ...identity(opened), sha256: hash(data) }, data: data.toString("base64") };
  } finally {
    fs.closeSync(fd);
  }
}
function checkName(name) {
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) || (windows && name.includes(":"))) stop("invalid_basename");
}
function run() {
  checkName(request.name);
  checkDirectory();
  if (request.action === "readDirectoryBatch") {
    return request.names.map(name => {
      checkName(name);
      checkDirectory();
      return readFile(name);
    });
  }
  if (request.action === "read") return readFile(request.name);
  if (request.action === "mkdir") {
    fs.mkdirSync(request.name, { mode: 0o700 });
    return dirIdentity(fs.lstatSync(request.name));
  }
  if (request.action === "rmdir") {
    const stat = fs.lstatSync(request.name);
    if (!stat.isDirectory() || !same(dirIdentity(stat), request.expected)) stop("directory_changed");
    fs.rmdirSync(request.name);
    return null;
  }
  if (request.action === "unlink") {
    if (!request.expected || !same(readFile(request.name).snapshot, request.expected)) stop("target_changed");
    fs.unlinkSync(request.name);
    return null;
  }
  if (request.action !== "write") stop("invalid_action");
  if (!same(readFile(request.name).snapshot, request.expected)) stop("target_changed");
  const temporary = ".policy-sync-" + process.pid + "-" + randomBytes(12).toString("hex") + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT
      | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, Buffer.from(request.data, "base64"));
    if (!windows) fs.fchmodSync(fd, request.mode);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    checkDirectory();
    if (!same(readFile(request.name).snapshot, request.expected)) stop("target_changed");
    if (request.expected === null) {
      fs.linkSync(temporary, request.name);
      fs.unlinkSync(temporary);
    } else {
      fs.renameSync(temporary, request.name);
    }
    if (!windows) {
      const directoryFd = fs.openSync(".", fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    }
    return readFile(request.name).snapshot;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.lstatSync(temporary, { throwIfNoEntry: false })) fs.unlinkSync(temporary);
  }
}
try {
  process.stdout.write(JSON.stringify({ result: run() }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.code || error.message }));
  process.exitCode = 1;
}
`;

function worker(directory, identity, action, name, extra = {}) {
  const request = { directory, directoryIdentity: identity, action, name, ...extra };
  // A caller's Node preload options must not execute inside the filesystem worker.
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  let output;
  const input = Buffer.from(JSON.stringify(request));
  let fd;
  try {
    // A large base64 plan can stall synchronous stdin sockets on macOS.
    // Positional writes to an unlinked file keep the child's stdin offset at zero.
    if (process.platform !== "win32" && input.length > 32 * 1024) {
      const temp = path.join(os.tmpdir(), `gdp-sync-${randomBytes(16).toString("hex")}`);
      fd = fs.openSync(temp, "wx+", 0o600);
      fs.unlinkSync(temp);
      for (let pos = 0; pos < input.length;) {
        const written = fs.writeSync(fd, input, pos, input.length - pos, pos);
        if (!written) fail("short_write");
        pos += written;
      }
    }
    output = execFileSync(process.execPath, ["--input-type=module", "--eval", FILE_WORKER], {
      cwd: directory, windowsHide: true,
      env,
      input: fd === undefined ? input : undefined,
      encoding: "utf8",
      timeout: 15000,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024 * 1024,
      stdio: [fd ?? "pipe", "pipe", "pipe"]
    });
  } catch (error) {
    const result = parseJson(error.stdout || "{}", "filesystem_worker_failed");
    fail(result.error || "filesystem_worker_failed", path.join(directory, name));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const result = parseJson(output, "filesystem_worker_failed");
  if (result.error) fail(result.error, path.join(directory, name));
  return result.result;
}

function absoluteDirectory(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value !== path.resolve(value)
      || value === path.parse(value).root || value.includes("\0")) fail(`invalid_${label}`);
  return value;
}

function pathsFor(root, home) {
  const pluginRoot = path.join(home, ".gemini/config/plugins", PLUGIN_NAME);
  const entries = PLUGIN_FILES.map((source) => ({ source: path.join(root, source), target: path.join(pluginRoot, source) }));
  entries.push(...POLICY_TARGETS.map(({ source, target }) => ({ source: path.join(root, source), target: path.join(home, target) })));
  const backupBase = path.join(home, BACKUP_DIRECTORY);
  const protectedPaths = [pluginRoot, backupBase, ...entries.slice(PLUGIN_FILES.length).map(({ target }) => target)];
  if (root === home || protectedPaths.some((target) => inside(root, target) || inside(target, root))) fail("overlapping_roots");
  return { pluginRoot, backupBase, entries };
}

function inspectDirectories(root, home, entries, backupBase) {
  const directories = new Map();
  function visit(directory) {
    if (directories.has(directory)) return directories.get(directory);
    const parent = path.dirname(directory);
    if (parent !== directory && visit(parent) === null) {
      directories.set(directory, null);
      return null;
    }
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) {
      directories.set(directory, null);
      return null;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("unsafe_directory", directory);
    if (process.platform === "win32") {
      // Native ACLs are checked below as a batch, not via synthetic uid/mode bits.
    } else if (inside(root, directory) || inside(home, directory)) {
      if (stat.uid !== process.getuid() || (stat.mode & 0o7022)) fail("unsafe_directory_identity", directory);
    } else if (stat.uid !== 0 && stat.uid !== process.getuid()) {
      fail("unsafe_ancestor_identity", directory);
    }
    const identity = directoryIdentity(stat);
    directories.set(directory, identity);
    return identity;
  }
  visit(root);
  visit(home);
  if (!directories.get(root) || !directories.get(home)) fail("missing_root_or_home");
  for (const entry of entries) {
    visit(path.dirname(entry.source));
    visit(path.dirname(entry.target));
  }
  visit(backupBase);
  if (process.platform === "win32") {
    const targets = [...directories].filter(([dir, identity]) => identity && (inside(root, dir) || inside(home, dir))).map(([dir]) => dir);
    for (const file of new Set(entries.flatMap(e => [e.source, e.target]))) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile()) targets.push(file);
    }
    if (!checkWindowsAcl(targets)) fail("unsafe_windows_acl");
  }
  return directories;
}

function readEntry(file, directories) {
  const parent = path.dirname(file);
  const identity = directories.get(parent);
  if (!identity) return { snapshot: null, data: null };
  return worker(parent, identity, "read", path.basename(file));
}

function verifyPlugin(entries, pluginRoot) {
  for (const filename of ["plugin.json", "package.json"]) {
    const entry = entries.find(({ target }) => target === path.join(pluginRoot, filename));
    for (const value of [entry?.sourceFile, entry?.targetFile]) {
      if (!value?.snapshot) fail("missing_installed_plugin_identity", path.join(pluginRoot, filename));
      const identity = parseJson(Buffer.from(value.data, "base64").toString("utf8"), "invalid_plugin_identity");
      if (identity?.name !== PLUGIN_NAME) fail("unknown_plugin_identity", path.join(pluginRoot, filename));
    }
  }
}

// One worker per pinned directory, not a fresh Node process per source file.
// Use the same identity and regular-file checks on every basename, including
// Windows where process creation is particularly expensive. Writes stay isolated.
function captureFiles(entries, directories) {
  const groups = new Map();
  const files = new Map();
  for (const { source, target } of entries) {
    for (const file of [source, target]) {
      const parent = path.dirname(file);
      if (!directories.get(parent)) {
        files.set(file, { snapshot: null, data: null });
        continue;
      }
      if (!groups.has(parent)) groups.set(parent, new Set());
      groups.get(parent).add(path.basename(file));
    }
  }
  for (const [parent, namesSet] of groups) {
    const names = [...namesSet];
    const results = worker(parent, directories.get(parent), "readDirectoryBatch", names[0], { names });
    names.forEach((name, index) => files.set(path.join(parent, name), results[index]));
  }
  return files;
}

function capture(root, home) {
  absoluteDirectory(root, "root");
  absoluteDirectory(home, "home");
  if (process.platform !== "win32") {
    if (typeof process.getuid !== "function") fail("unsupported_platform");
    if (process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) fail("unsafe_process_identity");
  }
  const layout = pathsFor(root, home);
  const directories = inspectDirectories(root, home, layout.entries, layout.backupBase);
  const files = captureFiles(layout.entries, directories);
  const entries = layout.entries.map((entry) => {
    const sourceFile = files.get(entry.source);
    if (!sourceFile.snapshot) fail("missing_source", entry.source);
    return { ...entry, sourceFile, targetFile: files.get(entry.target) };
  });
  verifyPlugin(entries, layout.pluginRoot);
  return { ...layout, directories, entries };
}

function serializedDirectories(directories) {
  return [...directories].sort(([left], [right]) => left.localeCompare(right)).map(([directory, identity]) => ({ path: directory, identity }));
}

function serializedEntries(entries) {
  return entries.map(({ source, target, sourceFile, targetFile }) => ({
    source,
    target,
    sourceSha256: sourceFile.snapshot.sha256,
    targetSha256: targetFile.snapshot?.sha256 ?? null,
    sourceSnapshot: sourceFile.snapshot,
    targetSnapshot: targetFile.snapshot
  }));
}

/** Read-only. Every entry is explicit, with hashes and identities but no file contents. */
export function createSyncPlan({ root, home }) {
  const state = capture(root, home);
  const body = {
    schemaVersion: PLAN_VERSION,
    plugin: PLUGIN_NAME,
    root,
    home,
    createdAt: new Date().toISOString(),
    directories: serializedDirectories(state.directories),
    entries: serializedEntries(state.entries)
  };
  return { ...body, planId: sha256(JSON.stringify(body)) };
}

function validatePlan(plan, root, home) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) fail("invalid_plan");
  const { planId, ...body } = plan;
  if (plan.schemaVersion !== PLAN_VERSION || plan.plugin !== PLUGIN_NAME
      || typeof planId !== "string" || planId !== sha256(JSON.stringify(body))
      || plan.root !== root || plan.home !== home) fail("invalid_plan_identity");
  absoluteDirectory(root, "root");
  absoluteDirectory(home, "home");
  const expected = pathsFor(root, home).entries;
  if (!Array.isArray(plan.entries) || plan.entries.length !== expected.length
      || !same(plan.entries.map(({ source, target }) => ({ source, target })), expected)
      || !Array.isArray(plan.directories)) fail("invalid_plan_allowlist");
  for (const entry of plan.entries) {
    if (!entry.sourceSnapshot || entry.sourceSha256 !== entry.sourceSnapshot.sha256
        || entry.targetSha256 !== (entry.targetSnapshot?.sha256 ?? null)
        || !/^[a-f0-9]{64}$/.test(entry.sourceSha256)
        || (entry.targetSha256 !== null && !/^[a-f0-9]{64}$/.test(entry.targetSha256))) fail("invalid_plan_hash");
  }
}

function validateCurrent(plan, state, allowCompleted = false) {
  const actualEntries = serializedEntries(state.entries);
  for (let index = 0; index < plan.entries.length; index += 1) {
    if (!same(plan.entries[index].sourceSnapshot, actualEntries[index].sourceSnapshot)) fail("source_changed", plan.entries[index].source);
  }
  const expectedDirectories = serializedDirectories(state.directories);
  if (plan.directories.length !== expectedDirectories.length) fail("invalid_plan_directories");
  for (let index = 0; index < expectedDirectories.length; index += 1) {
    const expected = plan.directories[index];
    const actual = expectedDirectories[index];
    if (expected.path !== actual.path || (!same(expected.identity, actual.identity)
        && !(allowCompleted && expected.identity === null && actual.identity !== null))) fail("directory_changed", actual.path);
  }
  if (!allowCompleted) {
    for (let index = 0; index < plan.entries.length; index += 1) {
      if (!same(plan.entries[index].targetSnapshot, actualEntries[index].targetSnapshot)) fail("target_changed", plan.entries[index].target);
    }
  }
}

function ensureDirectory(directory, directories) {
  if (directories.get(directory)) return directories.get(directory);
  const parent = path.dirname(directory);
  if (parent === directory) fail("missing_directory", directory);
  const parentIdentity = ensureDirectory(parent, directories);
  const identity = worker(parent, parentIdentity, "mkdir", path.basename(directory));
  directories.set(directory, identity);
  return identity;
}

function writeFile(file, data, mode, expected, directories) {
  const parent = path.dirname(file);
  const identity = ensureDirectory(parent, directories);
  return worker(parent, identity, "write", path.basename(file), { data, mode, expected });
}

/** Save with exclusive creation. Plans cannot overwrite a source or a managed target. */
export function writeSyncPlan(plan, filename) {
  validatePlan(plan, plan.root, plan.home);
  const output = path.resolve(filename);
  const { pluginRoot, backupBase, entries } = pathsFor(plan.root, plan.home);
  if (inside(pluginRoot, output) || inside(backupBase, output)
      || entries.some(({ source, target }) => source === output || inside(path.dirname(target), output))) fail("unsafe_plan_output", output);
  const directories = inspectDirectories(plan.root, plan.home,
    [{ source: output, target: output }], backupBase);
  const parent = path.dirname(output);
  if (!directories.get(parent)) fail("missing_plan_parent", parent);
  worker(parent, directories.get(parent), "write", path.basename(output), {
    data: Buffer.from(`${JSON.stringify(plan, null, 2)}\n`).toString("base64"), mode: 0o600, expected: null
  });
  return output;
}

export function readSyncPlan(filename) {
  const output = path.resolve(filename);
  // Validate every ancestor before reading the user-supplied plan path.
  const parent = path.dirname(output);
  const directories = inspectDirectories(parent, parent, [{ source: output, target: output }], parent);
  const value = readEntry(output, directories);
  if (!value.snapshot) fail("missing_plan", output);
  return parseJson(Buffer.from(value.data, "base64").toString("utf8"), "invalid_plan_json");
}

function acquireLock(backupBase, directories) {
  try {
    return worker(backupBase, directories.get(backupBase), "mkdir", ".apply.lock");
  } catch (error) {
    if (error.code === "EEXIST") fail("sync_locked", path.join(backupBase, ".apply.lock"));
    throw error;
  }
}

/** A manifest may only name managed targets, each once, with backups from its own directory. */
function validateBackup(manifest, home, backupDirectory) {
  const pluginRoot = path.join(home, ".gemini/config/plugins", PLUGIN_NAME);
  const allowed = new Set([
    ...PLUGIN_FILES.map((file) => path.join(pluginRoot, file)),
    ...POLICY_TARGETS.map(({ target }) => path.join(home, target))
  ]);
  const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const files = manifest?.files;
  if (manifest?.schemaVersion !== PLAN_VERSION || manifest.backupDirectory !== backupDirectory
      || !Array.isArray(files) || files.length === 0) fail("invalid_backup", backupDirectory);
  for (const file of files) {
    const valid = file && allowed.delete(file.target) && isHash(file.sourceSha256) && (file.wasAbsent === true
      ? file.previousSha256 === null && file.backup === null
      : file.wasAbsent === false && isHash(file.previousSha256) && typeof file.backup === "string"
        && path.dirname(file.backup) === backupDirectory
        && Number.isInteger(file.previousMode) && (file.previousMode & ~(process.platform === "win32" ? 0o777 : 0o755)) === 0);
    if (!valid) fail("invalid_backup", backupDirectory);
  }
  return files;
}

/**
 * Undo one sync. Every target must still hold what that sync wrote, or already
 * hold the original. Anything edited since is refused before the first write.
 */
export function restoreSyncBackup({ home, backup }) {
  absoluteDirectory(home, "home");
  const backupBase = path.join(home, BACKUP_DIRECTORY);
  const backupDirectory = path.resolve(backup);
  const manifestPath = path.join(backupDirectory, "manifest.json");
  if (path.dirname(backupDirectory) !== backupBase
      || !path.basename(backupDirectory).startsWith(`${PLUGIN_NAME}-`)) fail("invalid_backup", backupDirectory);
  const inspect = (targets) => inspectDirectories(home, home,
    targets.map((target) => ({ source: manifestPath, target })), backupBase);
  const base = inspect([manifestPath]);
  if (!base.get(backupDirectory)) fail("invalid_backup", backupDirectory);
  const lockIdentity = acquireLock(backupBase, base);
  try {
    const stored = readEntry(manifestPath, base);
    if (!stored.snapshot) fail("invalid_backup", manifestPath);
    const manifest = parseJson(Buffer.from(stored.data, "base64").toString("utf8"), "invalid_backup");
    const files = validateBackup(manifest, home, backupDirectory);
    const directories = inspect(files.map(({ target }) => target));
    const steps = [];
    for (const file of files) {
      const { snapshot } = readEntry(file.target, directories);
      const current = snapshot?.sha256 ?? null;
      if (current === file.previousSha256) continue;
      if (current !== file.sourceSha256) fail("target_changed", file.target);
      const original = file.wasAbsent ? null : readEntry(file.backup, base);
      if (original && original.snapshot?.sha256 !== file.previousSha256) fail("backup_changed", file.backup);
      steps.push({ file, snapshot, original });
    }
    for (const { file, snapshot, original } of steps) {
      if (original) writeFile(file.target, original.data, file.previousMode, snapshot, directories);
      else {
        const parent = path.dirname(file.target);
        worker(parent, directories.get(parent), "unlink", path.basename(file.target), { expected: snapshot });
      }
    }
    return {
      schemaVersion: PLAN_VERSION,
      status: steps.length ? "restored" : "unchanged",
      backupDirectory,
      files: steps.map(({ file, original }) => ({ target: file.target, action: original ? "restored" : "removed" }))
    };
  } finally {
    worker(backupBase, base.get(backupBase), "rmdir", ".apply.lock", { expected: lockIdentity });
  }
}

/** Apply exactly the saved allowlist after a complete read-only preflight. */
export function applySyncPlan(plan, { root = plan?.root, home = plan?.home } = {}) {
  validatePlan(plan, root, home);
  const state = capture(root, home);
  const alreadyCurrent = state.entries.every(({ sourceFile, targetFile }) => sourceFile.snapshot.sha256 === targetFile.snapshot?.sha256);
  validateCurrent(plan, state, alreadyCurrent);
  if (alreadyCurrent) return { schemaVersion: PLAN_VERSION, planId: plan.planId, status: "unchanged", backupDirectory: null, files: [] };
  const changed = state.entries.filter(({ sourceFile, targetFile }) => sourceFile.snapshot.sha256 !== targetFile.snapshot?.sha256);
  const directories = state.directories;
  ensureDirectory(state.backupBase, directories);
  const lockIdentity = acquireLock(state.backupBase, directories);
  const backupDirectory = path.join(state.backupBase,
    `${PLUGIN_NAME}-${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.planId.slice(0, 12)}-${randomBytes(6).toString("hex")}`);
  let manifest;
  try {
    ensureDirectory(backupDirectory, directories);
    const files = changed.map((entry, index) => ({
      source: entry.source,
      target: entry.target,
      sourceSha256: entry.sourceFile.snapshot.sha256,
      previousSha256: entry.targetFile.snapshot?.sha256 ?? null,
      previousMode: entry.targetFile.snapshot?.mode ?? null,
      wasAbsent: entry.targetFile.snapshot === null,
      backup: entry.targetFile.snapshot ? path.join(backupDirectory, `${String(index + 1).padStart(2, "0")}-${path.basename(entry.target)}.bak`) : null
    }));
    // All original bytes are durable before the first managed target is changed.
    for (let index = 0; index < changed.length; index += 1) {
      if (files[index].backup) writeFile(files[index].backup, changed[index].targetFile.data, 0o600, null, directories);
    }
    manifest = { schemaVersion: PLAN_VERSION, planId: plan.planId, status: "prepared", backupDirectory, files };
    const manifestPath = path.join(backupDirectory, "manifest.json");
    let manifestSnapshot = writeFile(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`).toString("base64"), 0o600, null, directories);
    // Recheck the complete source/target set after backup and before publication.
    // Creating the isolated backup base is the only expected directory change.
    const beforeWrite = capture(root, home);
    const refreshedPlan = { ...plan, directories: serializedDirectories(directories) };
    refreshedPlan.directories = refreshedPlan.directories.filter(({ path: directory }) => beforeWrite.directories.has(directory));
    validateCurrent(refreshedPlan, beforeWrite);
    for (const entry of changed) {
      const currentSource = readEntry(entry.source, directories);
      if (!same(currentSource.snapshot, entry.sourceFile.snapshot)) fail("source_changed", entry.source);
      writeFile(entry.target, entry.sourceFile.data,
        entry.targetFile.snapshot?.mode ?? entry.sourceFile.snapshot.mode,
        entry.targetFile.snapshot, directories);
    }
    const finalState = capture(root, home);
    for (let index = 0; index < state.entries.length; index += 1) {
      if (!same(state.entries[index].sourceFile.snapshot, finalState.entries[index].sourceFile.snapshot)
          || finalState.entries[index].sourceFile.snapshot.sha256 !== finalState.entries[index].targetFile.snapshot?.sha256) {
        fail("post_apply_changed", state.entries[index].target);
      }
    }
    manifest = { ...manifest, status: "applied" };
    manifestSnapshot = writeFile(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`).toString("base64"), 0o600, manifestSnapshot, directories);
    return manifest;
  } catch (error) {
    error.backupDirectory = backupDirectory;
    throw error;
  } finally {
    worker(state.backupBase, directories.get(state.backupBase), "rmdir", ".apply.lock", { expected: lockIdentity });
  }
}
