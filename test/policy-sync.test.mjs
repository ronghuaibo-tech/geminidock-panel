import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_FILES,
  POLICY_TARGETS,
  applySyncPlan,
  createSyncPlan,
  readSyncPlan,
  restoreSyncBackup,
  writeSyncPlan
} from "../lib/policy-sync.mjs";

const cli = fileURLToPath(new URL("../scripts/sync-policy.mjs", import.meta.url));
const hash = (data) => createHash("sha256").update(data).digest("hex");

function write(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, data, { mode });
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "policy-sync-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "source");
  const home = path.join(base, "home");
  const plugin = path.join(home, ".gemini/config/plugins/geminidock-panel");
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(home, { mode: 0o700 });
  for (const entry of PLUGIN_FILES) {
    const identity = entry === "plugin.json" || entry === "package.json";
    write(path.join(root, entry), identity
      ? JSON.stringify({ name: "geminidock-panel", version: "0.3.1" })
      : `TOP_SECRET_fixture_text new ${entry}\n`, 0o644);
    write(path.join(plugin, entry), identity
      ? JSON.stringify({ name: "geminidock-panel", version: "0.3.0" })
      : `old ${entry}\n`, 0o600);
  }
  const rule = path.join(home, POLICY_TARGETS[0].target);
  write(rule, "original rule\n", 0o640);
  const sentinels = [
    path.join(plugin, "hooks/local-user-customization.mjs"),
    path.join(plugin, "assets/custom.txt"),
    path.join(home, ".gemini/config/settings.json"),
    path.join(home, ".gemini/config/auth.json"),
    path.join(home, ".gemini/config/mcp.json"),
    path.join(home, ".gemini/config/plugins/unknown/plugin.json")
  ];
  sentinels.forEach((file) => write(file, `untouched ${file}\n`));
  return { base, root, home, plugin, rule, sentinels };
}

function tree(directory) {
  const result = {};
  function visit(current, relative) {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const key = path.join(relative, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) result[key] = { link: fs.readlinkSync(file) };
      else if (stat.isDirectory()) {
        result[key] = { directory: true, mode: stat.mode & 0o7777 };
        visit(file, key);
      } else result[key] = { data: fs.readFileSync(file).toString("base64"), mode: stat.mode & 0o7777 };
    }
  }
  visit(directory, "");
  return result;
}

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

function reseal(plan) {
  const { planId, ...body } = plan;
  return { ...body, planId: hash(JSON.stringify(body)) };
}

function refusesWithoutWrites(f, plan, pattern) {
  const before = tree(f.base);
  assert.throws(() => applySyncPlan(plan), pattern);
  assert.deepEqual(tree(f.base), before);
}

test("explicit manifest has the complete fixed allowlist and read-only preview omits contents", (t) => {
  const f = fixture(t);
  const before = tree(f.base);
  const plan = createSyncPlan(f);
  assert.equal(new Set(PLUGIN_FILES).size, PLUGIN_FILES.length);
  for (const file of ["lib/plugin-switch.mjs", "test/plugin-switch.test.mjs", "lib/panel-usage.mjs", "test/panel-usage.test.mjs", "sidecars/panel/style.css", "scripts/geminidock-wait-forever.patch"]) assert.ok(PLUGIN_FILES.includes(file));
  for (const entry of ["hooks.json", "hooks/pre-tool-use.mjs", "hooks/usage.mjs", "lib/task-usage.mjs", "lib/coordinator.mjs", "lib/host-surface.mjs", "lib/turn-state.mjs", "scripts/usage-report.mjs", "scripts/geminidock-coordinator.patch", "agents/geminidock-coordinator.md", "agents/geminidock-acceptance.md"]) assert.ok(PLUGIN_FILES.includes(entry), entry);
  assert.ok(PLUGIN_FILES.includes("scripts/geminidock-unlimited.patch"));
  assert.ok(PLUGIN_FILES.includes("test/verify-core-wait.py"));
  assert.ok(PLUGIN_FILES.includes("sidecars/panel/app.js"));
  assert.ok(PLUGIN_FILES.includes("sidecars/panel/server.mjs"));
  assert.equal(plan.entries.length, PLUGIN_FILES.length + POLICY_TARGETS.length);
  assert.deepEqual(plan.entries.map(({ target }) => target), [
    ...PLUGIN_FILES.map((file) => path.join(f.plugin, file)),
    ...POLICY_TARGETS.map(({ target }) => path.join(f.home, target))
  ]);
  for (const entry of plan.entries) {
    assert.equal(entry.sourceSha256, hash(fs.readFileSync(entry.source)));
    assert.equal(entry.targetSha256, fs.existsSync(entry.target) ? hash(fs.readFileSync(entry.target)) : null);
  }
  assert.ok(!JSON.stringify(plan).includes("TOP_SECRET_fixture_text"));
  assert.deepEqual(tree(f.base), before);
});

test("every file in the source tree is covered by the sync allowlist", () => {
  const sourceRoot = path.resolve(path.dirname(cli), "..");
  const skipped = new Set(["dist", "node_modules", "coverage"]);
  const missing = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(sourceRoot, relative), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || skipped.has(entry.name)) continue;
      const name = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(name);
      else if (!PLUGIN_FILES.includes(name)) missing.push(name);
    }
  };
  walk("");
  assert.deepEqual(missing, [], "add new files to PLUGIN_FILES, or a sync will silently skip them");
});

test("CLI preview and plan persistence emit one JSON document and require explicit apply", (t) => {
  const f = fixture(t);
  const before = tree(f.base);
  const preview = runCli(["--root", f.root, "--home", f.home]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stderr, "");
  assert.equal(JSON.parse(preview.stdout).entries.length, PLUGIN_FILES.length + POLICY_TARGETS.length);
  assert.ok(!preview.stdout.includes("TOP_SECRET_fixture_text"));
  assert.deepEqual(tree(f.base), before);
  const planPath = path.join(f.base, "plan.json");
  const saved = runCli(["--root", f.root, "--home", f.home, "--plan", planPath]);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(JSON.parse(saved.stdout), readSyncPlan(planPath));
  assert.equal(fs.statSync(planPath).mode & 0o777, 0o600);
  const second = runCli(["--root", f.root, "--home", f.home, "--plan", planPath]);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /target_changed/);
  const missing = runCli(["--apply"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /apply_requires_plan/);
  assert.equal(runCli(["--help"]).status, 0);
  for (const args of [["--apply", "--apply"], ["--unknown"], ["--home"], ["--help", "--apply"]]) {
    assert.equal(runCli(args).status, 1);
  }
});

test("apply backs up every original before copying, preserves modes and unrelated data, and is idempotent", (t) => {
  const f = fixture(t);
  // Exercise an input larger than a macOS stdin socket, including backup and publication.
  write(path.join(f.root, "README.md"), "文档".repeat(40000));
  write(path.join(f.plugin, "README.md"), "old".repeat(50000));
  // Exercise creation of an absent plugin file as well as absent skill trees.
  fs.unlinkSync(path.join(f.plugin, "lib/task-waiter.mjs"));
  const sentinels = new Map(f.sentinels.map((file) => [file, fs.readFileSync(file)]));
  const plan = createSyncPlan(f);
  const originals = new Map(plan.entries.map(({ target }) => [target, fs.existsSync(target) ? fs.readFileSync(target) : null]));
  const manifest = applySyncPlan(plan);
  assert.equal(manifest.status, "applied");
  assert.ok(path.basename(manifest.backupDirectory).startsWith("geminidock-panel-"));
  const persisted = JSON.parse(fs.readFileSync(path.join(manifest.backupDirectory, "manifest.json"), "utf8"));
  assert.deepEqual(persisted, manifest);
  assert.equal(manifest.files.length, PLUGIN_FILES.length + POLICY_TARGETS.length);
  for (const entry of plan.entries) {
    assert.deepEqual(fs.readFileSync(entry.target), fs.readFileSync(entry.source));
    const item = manifest.files.find(({ target }) => target === entry.target);
    if (originals.get(entry.target) === null) {
      assert.equal(item.wasAbsent, true);
      assert.equal(item.backup, null);
      assert.equal(fs.statSync(entry.target).mode & 0o777, 0o644);
    } else {
      assert.deepEqual(fs.readFileSync(item.backup), originals.get(entry.target));
      assert.equal(hash(fs.readFileSync(item.backup)), item.previousSha256);
      assert.equal(fs.statSync(item.backup).mode & 0o777, 0o600);
      assert.equal(fs.statSync(entry.target).mode & 0o777, item.previousMode);
    }
  }
  for (const [file, original] of sentinels) assert.deepEqual(fs.readFileSync(file), original);
  assert.ok(!fs.existsSync(path.join(f.home, ".geminidock-policy-sync-backups/.apply.lock")));
  const after = tree(f.base);
  assert.equal(applySyncPlan(plan).status, "unchanged");
  assert.deepEqual(tree(f.base), after);
  assert.equal(applySyncPlan(createSyncPlan(f)).status, "unchanged");
  assert.deepEqual(tree(f.base), after);
});

test("restore returns every original, removes added files and refuses later edits", (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.plugin, "lib/task-waiter.mjs"));
  const read = (file) => fs.existsSync(file)
    ? { data: fs.readFileSync(file, "utf8"), mode: fs.statSync(file).mode & 0o777 } : null;
  const plan = createSyncPlan(f);
  const originals = new Map(plan.entries.map(({ target }) => [target, read(target)]));
  const { backupDirectory } = applySyncPlan(plan);
  const sentinels = new Map(f.sentinels.map((file) => [file, read(file)]));

  const synced = fs.readFileSync(f.rule);
  fs.writeFileSync(f.rule, "edited after the sync\n");
  const edited = tree(f.base);
  assert.throws(() => restoreSyncBackup({ home: f.home, backup: backupDirectory }), /target_changed/);
  assert.deepEqual(tree(f.base), edited, "a refused restore writes nothing");
  fs.writeFileSync(f.rule, synced);

  const restored = runCli(["--restore", backupDirectory, "--home", f.home]);
  assert.equal(restored.status, 0, restored.stderr);
  const result = JSON.parse(restored.stdout);
  assert.equal(result.status, "restored");
  assert.ok(result.files.some(({ action }) => action === "removed"));
  for (const [target, original] of originals) assert.deepEqual(read(target), original, target);
  for (const [file, original] of sentinels) assert.deepEqual(read(file), original, file);
  assert.equal(restoreSyncBackup({ home: f.home, backup: backupDirectory }).status, "unchanged");
  assert.ok(!fs.existsSync(path.join(f.home, ".geminidock-policy-sync-backups/.apply.lock")));
});

test("restore rejects foreign directories, edited manifests, damaged backups and conflicting arguments", (t) => {
  const f = fixture(t);
  const { backupDirectory, files } = applySyncPlan(createSyncPlan(f));
  const restore = (backup) => () => restoreSyncBackup({ home: f.home, backup });
  assert.throws(restore(f.plugin), /invalid_backup/);
  assert.throws(restore(`${backupDirectory}-missing`), /invalid_backup/);
  const manifestPath = path.join(backupDirectory, "manifest.json");
  const manifest = fs.readFileSync(manifestPath, "utf8");
  for (const edit of [
    (copy) => { copy.files[0].target = path.join(f.home, ".gemini/config/auth.json"); },
    (copy) => { copy.files[0].backup = path.join(f.home, ".gemini/config/auth.json"); },
    (copy) => { copy.files[1] = copy.files[0]; },
    (copy) => { copy.files[0].previousMode = 0o777; }
  ]) {
    const copy = JSON.parse(manifest);
    edit(copy);
    fs.writeFileSync(manifestPath, JSON.stringify(copy));
    const before = tree(f.base);
    assert.throws(restore(backupDirectory), /invalid_backup/);
    assert.deepEqual(tree(f.base), before);
  }
  fs.writeFileSync(manifestPath, manifest);
  fs.writeFileSync(files.find(({ backup }) => backup).backup, "damaged\n");
  const before = tree(f.base);
  assert.throws(restore(backupDirectory), /backup_changed/);
  assert.deepEqual(tree(f.base), before);
  for (const args of [["--reload"], ["--restore"], ["--restore", backupDirectory, "--apply"], ["--restore", backupDirectory, "--root", f.root]]) {
    assert.equal(runCli([...args]).status, 1, args.join(" "));
  }
  assert.deepEqual(tree(f.base), before);
});

test("CLI applies a saved injected-home plan and writes the restore manifest", (t) => {
  const f = fixture(t);
  const planPath = path.join(f.base, "apply-plan.json");
  writeSyncPlan(createSyncPlan(f), planPath);
  const applied = runCli(["--apply", "--plan", planPath]);
  assert.equal(applied.status, 0, applied.stderr);
  const manifest = JSON.parse(applied.stdout);
  assert.equal(manifest.status, "applied");
  assert.ok(fs.existsSync(path.join(manifest.backupDirectory, "manifest.json")));
  const after = tree(f.base);
  const repeated = runCli(["--apply", "--plan", planPath]);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).status, "unchanged");
  assert.deepEqual(tree(f.base), after);
});

test("late source drift is rejected before any backup or target write", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  write(path.join(f.root, "package.json"), JSON.stringify({ name: "geminidock-panel", version: "changed" }));
  refusesWithoutWrites(f, plan, /source_changed/);
});

test("late target drift and same-content inode replacement are rejected before writes", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  write(f.rule, "concurrent user rule\n");
  refusesWithoutWrites(f, plan, /target_changed/);
  const next = createSyncPlan(f);
  const replacement = path.join(f.base, "replacement");
  write(replacement, fs.readFileSync(f.rule), 0o640);
  fs.renameSync(replacement, f.rule);
  refusesWithoutWrites(f, next, /target_changed/);
});

test("new target files and directories appearing after preview are rejected before writes", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  write(path.join(f.home, POLICY_TARGETS[2].target), "concurrent skill\n");
  refusesWithoutWrites(f, plan, /directory_changed|target_changed/);
});

test("source and target symlinks, including dangling links, are refused", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  const file = path.join(f.plugin, "hooks/session-start.mjs");
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(f.base, "nonexistent"), file);
  refusesWithoutWrites(f, plan, /unsafe_file/);
  fs.unlinkSync(file);
  write(file, "old hooks/session-start.mjs\n");
  const source = path.join(f.root, "lib/settings.mjs");
  fs.unlinkSync(source);
  fs.symlinkSync(f.rule, source);
  const before = tree(f.base);
  assert.throws(() => createSyncPlan(f), /unsafe_file/);
  assert.deepEqual(tree(f.base), before);
});

test("directory symlink escape after preview cannot touch the outside fixture", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  const directory = path.join(f.plugin, "hooks");
  const outside = path.join(f.base, "outside");
  fs.renameSync(directory, outside);
  fs.symlinkSync(outside, directory);
  refusesWithoutWrites(f, plan, /unsafe_directory/);
});

test("directory replacement with equal contents is refused by identity", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  const original = path.join(f.plugin, "hooks");
  const replacement = path.join(f.base, "new-hooks");
  fs.cpSync(original, replacement, { recursive: true });
  fs.renameSync(original, path.join(f.base, "old-hooks"));
  fs.renameSync(replacement, original);
  refusesWithoutWrites(f, plan, /directory_changed/);
});

test("hardlinks and writable-by-others files are rejected", (t) => {
  const f = fixture(t);
  const file = path.join(f.plugin, "README.md");
  fs.linkSync(file, path.join(f.base, "linked-readme"));
  assert.throws(() => createSyncPlan(f), /unsafe_file/);
  fs.unlinkSync(path.join(f.base, "linked-readme"));
  fs.chmodSync(file, 0o666);
  assert.throws(() => createSyncPlan(f), /unsafe_file/);
});

test("unknown, missing, or malformed plugin identities cannot be overwritten", (t) => {
  const f = fixture(t);
  const file = path.join(f.plugin, "plugin.json");
  write(file, JSON.stringify({ name: "unknown-plugin" }));
  const before = tree(f.base);
  assert.throws(() => createSyncPlan(f), /unknown_plugin_identity/);
  assert.deepEqual(tree(f.base), before);
  write(file, "TOP_SECRET_malformed_json");
  assert.throws(() => createSyncPlan(f), (error) => /invalid_plugin_identity/.test(error.message) && !error.message.includes("TOP_SECRET"));
  fs.unlinkSync(file);
  assert.throws(() => createSyncPlan(f), /missing_installed_plugin_identity/);
});

test("source identity and absent source entries are required", (t) => {
  const f = fixture(t);
  write(path.join(f.root, "package.json"), JSON.stringify({ name: "other" }));
  assert.throws(() => createSyncPlan(f), /unknown_plugin_identity/);
  write(path.join(f.root, "package.json"), JSON.stringify({ name: "geminidock-panel" }));
  fs.unlinkSync(path.join(f.root, "lib/task-waiter.mjs"));
  assert.throws(() => createSyncPlan(f), /missing_source/);
});

test("edited plans cannot expand, reorder, duplicate, or escape the allowlist even when resealed", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  const edits = [
    (copy) => { copy.entries[0].target = path.join(f.home, ".gemini/config/auth.json"); },
    (copy) => { copy.entries[0].source = path.join(f.root, "../outside"); },
    (copy) => { copy.entries.push(copy.entries[0]); },
    (copy) => { copy.entries.pop(); },
    (copy) => { copy.entries.reverse(); },
    (copy) => { copy.entries[1] = copy.entries[0]; },
    (copy) => { copy.directories[0].path = "/outside"; },
    (copy) => { copy.entries[0].sourceSha256 = "0".repeat(64); }
  ];
  for (const edit of edits) {
    const copy = structuredClone(plan);
    edit(copy);
    refusesWithoutWrites(f, reseal(copy), /invalid_plan|directory_changed/);
  }
  const copy = structuredClone(plan);
  copy.entries[0].targetSha256 = "0".repeat(64);
  refusesWithoutWrites(f, copy, /invalid_plan_identity/);
});

test("abnormal root/home identities, symlink roots, and overlapping managed roots are refused", (t) => {
  const f = fixture(t);
  assert.throws(() => createSyncPlan({ root: "/", home: f.home }), /invalid_root/);
  assert.throws(() => createSyncPlan({ root: f.root, home: "/" }), /invalid_home/);
  assert.throws(() => createSyncPlan({ root: f.home, home: f.home }), /overlapping_roots/);
  assert.throws(() => createSyncPlan({ root: f.plugin, home: f.home }), /overlapping_roots/);
  assert.throws(() => createSyncPlan({ root: `${f.root}/../source`, home: f.home }), /invalid_root/);
  const alias = path.join(f.base, "home-alias");
  fs.symlinkSync(f.home, alias);
  assert.throws(() => createSyncPlan({ root: f.root, home: alias }), /unsafe_directory/);
  fs.chmodSync(f.home, 0o777);
  assert.throws(() => createSyncPlan(f), /unsafe_directory_identity/);
});

test("apply rejects explicit root/home mismatches before any writes", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  const before = tree(f.base);
  assert.throws(() => applySyncPlan(plan, { root: f.base, home: f.home }), /invalid_plan_identity/);
  assert.throws(() => applySyncPlan(plan, { root: f.root, home: f.base }), /invalid_plan_identity/);
  assert.deepEqual(tree(f.base), before);
});

test("plan files use no-follow reads, exclusive writes, and cannot overwrite managed files", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  assert.throws(() => writeSyncPlan(plan, f.rule), /unsafe_plan_output/);
  assert.throws(() => writeSyncPlan(plan, path.join(f.root, "README.md")), /unsafe_plan_output/);
  const file = path.join(f.base, "plan.json");
  writeSyncPlan(plan, file);
  assert.throws(() => writeSyncPlan(plan, file), /target_changed/);
  const alias = path.join(f.base, "linked-plan.json");
  fs.symlinkSync(file, alias);
  assert.throws(() => readSyncPlan(alias), /unsafe_file/);
  assert.throws(() => writeSyncPlan(plan, alias), /unsafe_file/);
  const sourcePlan = path.join(f.root, "sync-plan.json");
  writeSyncPlan(plan, sourcePlan);
  assert.deepEqual(readSyncPlan(sourcePlan), plan);
});

test("backup-root symlinks are rejected without writes and an existing lock prevents apply", (t) => {
  const f = fixture(t);
  const plan = createSyncPlan(f);
  const backupBase = path.join(f.home, ".geminidock-policy-sync-backups");
  fs.symlinkSync(f.base, backupBase);
  refusesWithoutWrites(f, plan, /unsafe_directory/);
  fs.unlinkSync(backupBase);
  fs.mkdirSync(backupBase, { mode: 0o700 });
  fs.mkdirSync(path.join(backupBase, ".apply.lock"), { mode: 0o700 });
  const lockedPlan = createSyncPlan(f);
  refusesWithoutWrites(f, lockedPlan, /sync_locked/);
});
