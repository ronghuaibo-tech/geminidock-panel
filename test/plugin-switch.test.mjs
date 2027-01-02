import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agyCliPath, readPluginEnabled, setPluginEnabled } from "../lib/plugin-switch.mjs";
import { createHandlers } from "../sidecars/panel/server.mjs";

const configPath = (home) => path.join(home, ".gemini", "config", "config.json");

async function makeHome(t, { enabled = true, script } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-switch-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(configPath(home)), { recursive: true });
  await fs.writeFile(configPath(home), JSON.stringify({ plugins: { "geminidock-panel": { enabled } } }));
  if (script) {
    await fs.mkdir(path.dirname(agyCliPath(home)), { recursive: true });
    await fs.writeFile(agyCliPath(home), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  return home;
}

// Mimics the native command: records its arguments and writes the host state.
const WORKING_AGY = [
  'echo "$*" >> "$HOME/calls.txt"',
  'if [ "$2" = enable ]; then v=true; else v=false; fi',
  'printf \'{"plugins":{"geminidock-panel":{"enabled":%s}}}\' "$v" > "$HOME/.gemini/config/config.json"'
].join("\n");

test("the switch uses the native command in both directions and confirms the recorded state", async (t) => {
  const home = await makeHome(t, { script: WORKING_AGY });
  assert.equal(await readPluginEnabled({ home }), true);
  assert.deepEqual(await setPluginEnabled(false, { home }), { ok: true, enabled: false, error: null });
  assert.deepEqual(await setPluginEnabled(true, { home }), { ok: true, enabled: true, error: null });
  assert.equal(await fs.readFile(path.join(home, "calls.txt"), "utf8"),
    "plugin disable geminidock-panel\nplugin enable geminidock-panel\n");
});

test("failures never claim the plugin was switched", async (t) => {
  const missing = await makeHome(t);
  assert.deepEqual(await setPluginEnabled(false, { home: missing }), { ok: false, enabled: true, error: "agy_not_found" });
  const failing = await makeHome(t, { script: "exit 1" });
  assert.deepEqual(await setPluginEnabled(false, { home: failing }), { ok: false, enabled: true, error: "switch_failed" });
  const silent = await makeHome(t, { script: "exit 0" });
  assert.deepEqual(await setPluginEnabled(false, { home: silent }), { ok: false, enabled: true, error: "switch_unconfirmed" });
  const timedOut = await setPluginEnabled(false, { home: silent, run: async () => ({ code: null, timedOut: true }) });
  assert.deepEqual(timedOut, { ok: false, enabled: true, error: "switch_timeout" });
  assert.equal((await setPluginEnabled("false", { home: silent })).error, "invalid_request");
});

test("unreadable or absent host state is unknown rather than off", async (t) => {
  const home = await makeHome(t);
  await fs.writeFile(configPath(home), "{ not json");
  assert.equal(await readPluginEnabled({ home }), null);
  await fs.writeFile(configPath(home), "{}");
  assert.equal(await readPluginEnabled({ home }), null);
  await fs.rm(configPath(home));
  assert.equal(await readPluginEnabled({ home }), null);
});

test("the panel API only disables, and only after confirmation", async (t) => {
  const home = await makeHome(t);
  const calls = [];
  const handlers = createHandlers({
    Response, home, reader: {}, dataDir: path.join(home, "data"), stateDir: path.join(home, "state"),
    switchPlugin: async (...args) => { calls.push(args); return { ok: true, enabled: false, error: null }; }
  });
  for (const body of [{}, { confirm: "true" }, { confirm: false }]) {
    assert.equal((await handlers["/api/plugin/disable"](body)).status, 400);
  }
  assert.equal(calls.length, 0);
  const result = await handlers["/api/plugin/disable"]({ confirm: true });
  assert.equal(result.ok, true);
  assert.equal(result.enabled, false);
  assert.equal(result.enableCommand, "agy plugin enable geminidock-panel");
  assert.deepEqual(calls, [[false, { home }]]);
});
