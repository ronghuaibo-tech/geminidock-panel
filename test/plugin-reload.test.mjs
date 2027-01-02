import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reloadPlugin, sidecarLogPath } from "../lib/plugin-reload.mjs";

async function fixture(t, { enabled = true, served = "9.9.9" } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-reload-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const plugin = path.join(home, ".gemini", "config", "plugins", "geminidock-panel");
  await fs.mkdir(plugin, { recursive: true });
  await fs.writeFile(path.join(plugin, "plugin.json"), JSON.stringify({ name: "geminidock-panel", version: "9.9.9" }));
  await fs.writeFile(path.join(home, ".gemini", "config", "config.json"),
    JSON.stringify({ plugins: { "geminidock-panel": { enabled } } }));
  await fs.mkdir(path.dirname(sidecarLogPath(home)), { recursive: true });
  await fs.writeFile(sidecarLogPath(home), "earlier run without a port\n[geminidock-panel] sidecar ready\n");

  const server = http.createServer((_, res) => res.end(`<span id="version-label" class="version">${served}</span>`));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const calls = [];
  const switchPlugin = async (on) => {
    calls.push(on);
    if (on) await fs.appendFile(sidecarLogPath(home),
      `[sidecar] listening on 127.0.0.1:${server.address().port}\n[geminidock-panel] sidecar ready\n`);
    return { ok: true, enabled: on, error: null };
  };
  return { home, calls, options: { home, switchPlugin, isHostRunning: async () => true, waitMs: 1000 } };
}

test("reload switches off and on, then confirms the served version", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await reloadPlugin(f.options), { ok: true, status: "reloaded", expected: "9.9.9", version: "9.9.9" });
  assert.deepEqual(f.calls, [false, true]);
});

test("an old version still being served is a failure", async (t) => {
  const f = await fixture(t, { served: "1.0.0" });
  const result = await reloadPlugin(f.options);
  assert.equal(result.ok, false);
  assert.equal(result.status, "version_mismatch");
  assert.equal(result.version, "1.0.0");
});

test("a plugin the user switched off, or a closed host, is left alone", async (t) => {
  const off = await fixture(t, { enabled: false });
  assert.equal((await reloadPlugin(off.options)).status, "plugin_disabled");
  assert.deepEqual(off.calls, []);
  const closed = await fixture(t);
  const result = await reloadPlugin({ ...closed.options, isHostRunning: async () => false });
  assert.equal(result.ok, true);
  assert.equal(result.status, "host_not_running");
  assert.deepEqual(closed.calls, []);
});

test("failed switches are reported and re-enabling is always attempted", async (t) => {
  const f = await fixture(t);
  const attempts = [];
  const only = (failing) => async (on) => {
    attempts.push(on);
    return { ok: on !== failing, enabled: null, error: on === failing ? "switch_failed" : null };
  };
  const stuckOff = await reloadPlugin({ ...f.options, switchPlugin: only(true) });
  assert.equal(stuckOff.ok, false);
  assert.equal(stuckOff.status, "enable_failed");
  assert.equal(stuckOff.enableCommand, "agy plugin enable geminidock-panel");
  assert.equal((await reloadPlugin({ ...f.options, switchPlugin: only(false) })).status, "disable_failed");
  assert.deepEqual(attempts, [false, true, false, true]);
  const silent = await reloadPlugin({ ...f.options, switchPlugin: async (on) => ({ ok: true, enabled: on, error: null }) });
  assert.equal(silent.ok, false);
  assert.equal(silent.status, "not_confirmed");
});
