import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const sourceScript = fileURLToPath(new URL("../scripts/pack-release.mjs", import.meta.url));
const releaseFiles = [
  "windows/SelfCheck.cmd", "windows/self-check.mjs", "windows/self-check.ps1",
  "windows/cli.mjs", "windows/core.mjs", "windows/mcp.mjs", "windows/desktop.ps1", "docs/Windows.md",
  "plugin.json", "hooks.json", "package.json", "README.md", "LICENSE", "SECURITY-AUDIT.md",
  "assets/logo.svg", "hooks/session-start.mjs", "lib/main.mjs", "test/fixture.test.mjs",
  "sidecars/panel/sidecar.json", "sidecars/panel/server.mjs", "sidecars/panel/index.html",
  "sidecars/panel/app.js", "sidecars/panel/style.css", "docs/M0-验证记录.md",
  "docs/设计说明-v0.3.md", "docs/发布说明-v0.5.2.md", "scripts/m0-report.mjs", "scripts/pack-release.mjs",
  "scripts/wait-task.mjs", "scripts/sync-policy.mjs", "policy/gemini-client-first.md", "policy/gemini-app.SKILL.md",
  "scripts/geminidock-unlimited.patch", "test/verify-core-wait.py",
  "scripts/geminidock-wait-forever.patch",
  "scripts/geminidock-private-state.patch",
  "scripts/geminidock-coordinator.patch", "scripts/usage-report.mjs",
  "agents/geminidock-coordinator.md", "agents/geminidock-acceptance.md"
].sort();

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-pack-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of releaseFiles) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, name === "package.json" ? JSON.stringify({ version: "0.3.0" }) : `fixture ${name}\n`);
  }
  await fs.copyFile(sourceScript, path.join(root, "scripts/pack-release.mjs"));
  return root;
}

function pack(root, args = []) {
  return spawnSync(process.execPath, [path.join(root, "scripts/pack-release.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000
  });
}

const inspectZip = `
import hashlib, json, pathlib, stat, struct, sys, zipfile
root = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2]) as archive:
    entries = []
    for entry in archive.infolist():
        archive.fp.seek(entry.header_offset)
        local_header = archive.fp.read(30)
        entries.append({
            "name": entry.filename,
            "utf8": bool(entry.flag_bits & 0x800),
            "localUtf8": bool(struct.unpack_from("<H", local_header, 6)[0] & 0x800),
            "symlink": stat.S_ISLNK(entry.external_attr >> 16),
            "matches": hashlib.sha256(archive.read(entry)).digest() == hashlib.sha256((root / entry.filename).read_bytes()).digest()
        })
    print(json.dumps({"entries": entries, "badCrc": archive.testzip()}))
`;

function inspect(root, output) {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-X", "utf8", "-c", inspectZip, root, output], {
    cwd: root, encoding: "utf8", timeout: 20_000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("release ZIP preserves Unicode names and file contents, excluding unrelated state and credentials", async (t) => {
  const root = await fixture(t);
  for (const name of [
    ".env", ".claude/settings.local.json", "credentials.json", "conv_pool.json", "auto-prepare.log",
    "sidecars/panel/credentials.json", "sidecars/panel/state.json", "docs/private.md", "scripts/private.mjs",
    "lib/.hidden.mjs", "lib/node_modules/dependency/index.mjs", "lib/runtime.log", "json.py"
  ]) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, name === "json.py" ? 'raise RuntimeError("untrusted local Python import")\n' : "SECRET-FIXTURE\n");
  }
  await fs.symlink(path.join(root, "credentials.json"), path.join(root, "lib/linked.mjs"));
  const output = path.join(root, "新发布包 空格.zip");
  const result = pack(root, ["--out", output]);
  assert.equal(result.status, 0, result.stderr);
  const data = inspect(root, output);
  assert.equal(data.badCrc, null);
  assert.deepEqual(data.entries.map((entry) => entry.name), releaseFiles);
  assert.ok(data.entries.every((entry) => entry.matches && !entry.symlink));
  for (const entry of data.entries.filter((entry) => /[^\x00-\x7f]/.test(entry.name))) {
    assert.equal(entry.utf8, true, entry.name);
    assert.equal(entry.localUtf8, true, entry.name);
  }
  assert.ok(!(await fs.readdir(root)).some((name) => name.startsWith(".geminidock-panel-")));
});

test("release output refuses existing files and dangling links, preserving old bytes", async (t) => {
  const root = await fixture(t);
  const output = path.join(root, "existing.zip");
  const original = Buffer.from("previous release bytes");
  await fs.writeFile(output, original);
  const before = createHash("sha256").update(original).digest("hex");
  const result = pack(root, ["--out", output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /output_exists/);
  assert.equal(createHash("sha256").update(await fs.readFile(output)).digest("hex"), before);

  const target = path.join(root, "does-not-exist.zip");
  const link = path.join(root, "linked.zip");
  await fs.symlink(target, link);
  assert.notEqual(pack(root, ["--out", link]).status, 0);
  assert.ok((await fs.lstat(link)).isSymbolicLink());
  await assert.rejects(fs.stat(target), { code: "ENOENT" });
});

test("default releases have unique names and failed builds leave no output or temporary archives", async (t) => {
  const root = await fixture(t);
  assert.equal(pack(root).status, 0);
  assert.equal(pack(root).status, 0);
  const archives = await fs.readdir(path.join(root, "dist"));
  assert.equal(archives.length, 2);
  assert.notEqual(archives[0], archives[1]);
  assert.ok(archives.every((name) => name.endsWith(".zip") && !name.startsWith(".")));

  assert.match(pack(root, ["--out"]).stderr, /missing_output_path/);
  assert.match(pack(root, ["--unknown"]).stderr, /invalid_arguments/);
  await fs.rm(path.join(root, "LICENSE"));
  assert.match(pack(root, ["--out", "missing.zip"]).stderr, /missing_release_entry/);
  await assert.rejects(fs.stat(path.join(root, "missing.zip")), { code: "ENOENT" });
  await fs.writeFile(path.join(root, "LICENSE"), "fixture\n");
  await fs.rename(path.join(root, "assets"), path.join(root, "real-assets"));
  await fs.symlink(path.join(root, "real-assets"), path.join(root, "assets"));
  const failed = pack(root, ["--out", "unsafe.zip"]);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /symlink_release_entry/);
  await assert.rejects(fs.stat(path.join(root, "unsafe.zip")), { code: "ENOENT" });
  assert.ok(!(await fs.readdir(root)).some((name) => name.startsWith(".geminidock-panel-")));
});

test("public documents omit historical conversation identifiers and raw local startup logs", async () => {
  const root = path.resolve(path.dirname(sourceScript), "..");
  for (const name of releaseFiles.filter(file => file.endsWith(".md"))) {
    const document = await fs.readFile(path.join(root, name), "utf8");
    assert.doesNotMatch(document, /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|^\[sidecar\] listening on |^=== sidecar .* started at |\b20(?:2[0-9]|[3-9][0-9])\d{4}-\d{6}\b/im, name);
  }
});


test("Hook scope documentation contains no historic observation clock values", async () => {
  const scope = await fs.readFile(new URL("../lib/hook-scope.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(scope, /\b\d{1,2}:\d{2}:\d{2}\b|\bCST\b/);
});
