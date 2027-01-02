/**
 * Integration test against the real sidecar_sdk, started exactly the way the
 * Antigravity host starts it (`node --import …/register_loader.js server.mjs`)
 * with fake host environment variables and a throw-away HOME.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeStateDir, largeResult } from "./helpers.mjs";
import { createHandlers } from "../sidecars/panel/server.mjs";
import { withProcessLock } from "../lib/process-lock.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(PLUGIN_ROOT, "sidecars", "panel", "server.mjs");
const SDK_LOADER = process.env.GEMINIDOCK_SDK_LOADER || path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "register_loader.js");
const SDK_AVAILABLE = existsSync(SDK_LOADER);
const SKIP_NO_SDK = SDK_AVAILABLE ? false : "sidecar_sdk not installed (requires the Antigravity App)";
const TOKEN = "ui-token-for-tests";
const manifestVersion = (name) => JSON.parse(readFileSync(path.join(PLUGIN_ROOT, name), "utf8")).version;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startServer(env, { withLoader = true } = {}) {
  const args = withLoader ? ["--import", pathToFileURL(SDK_LOADER).href, SERVER] : [SERVER];
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return {
    child,
    exited,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    async waitReady(timeoutMs = 10_000) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        if (stdout.includes("sidecar ready")) return;
        if (child.exitCode !== null) throw new Error(`server exited early: ${stderr}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`server not ready: ${stderr}`);
    }
  };
}

function baseEnv(overrides) {
  return {
    HOME: overrides.home,
    TMPDIR: overrides.home,
    ...(process.platform === "win32" ? {
      USERPROFILE: overrides.home,
      LOCALAPPDATA: path.join(overrides.home, "AppData", "Local"),
      APPDATA: path.join(overrides.home, "AppData", "Roaming"),
      TEMP: overrides.home,
      TMP: overrides.home,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec
    } : {}),
    PLUGIN_DATA: path.join(overrides.home, "plugin_data", "geminidock-panel"),
    GEMINI_APP_RUN_STATE_DIR: overrides.stateDir,
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1",
    ANTIGRAVITY_CSRF_TOKEN: "csrf-not-used-for-ui",
    ANTIGRAVITY_SIDECAR_WEB_PORT: String(overrides.port),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: TOKEN
  };
}

async function post(port, route, body, { token = TOKEN, headers = {} } = {}) {
  const h = { "Content-Type": "application/json", ...headers };
  if (token) h["X-Sidecar-Token"] = token;
  const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: h, body: typeof body === "string" ? body : JSON.stringify(body ?? {}) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, text, json, headers: res.headers };
}

/** Chunked upload without Content-Length: exercises the streaming body guard. */
function postChunked(port, route, chunk, count, { prefix = "", suffix = "" } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: route, method: "POST", headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked", "X-Sidecar-Token": TOKEN } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on("error", (e) => resolve({ error: e.code || "error" }));
    if (prefix) req.write(prefix);
    for (let i = 0; i < count; i += 1) req.write(chunk);
    req.end(suffix);
  });
}

test("plugin.json and package.json carry the same version", () => {
  assert.match(manifestVersion("plugin.json"), /^\d+\.\d+\.\d+(?:-win\.\d+)?$/);
  assert.equal(manifestVersion("package.json"), manifestVersion("plugin.json"));
});

test("inspect accepts same-second task IDs and rejects PID suffixes and unsafe paths without reaching the reader", async () => {
  const seen = [];
  const handlers = createHandlers({
    Response, home: os.tmpdir(), dataDir: os.tmpdir(), stateDir: os.tmpdir(),
    reader: { inspectTask: async (taskId) => {
      seen.push(taskId);
      return { found: true, task: { taskId } };
    } }
  });
  const inspect = handlers["/api/tasks/inspect"];
  const valid = ["20000102-020000", "20000102-020000-01", "20000102-020000-99"];
  for (const taskId of valid) {
    const result = await inspect({ taskId });
    assert.equal(result.task.taskId, taskId);
  }
  for (const taskId of ["20000102-020000-44001", "20000102-020000-01-44001", "../secret", "C:\\private", "20000102-020000.json", null]) {
    assert.equal((await inspect({ taskId })).status, 400);
  }
  assert.deepEqual(seen, valid);
});

test("state API reports the last delivered hint even behind many skips", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-last-hint-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dataDir = path.join(home, "data");
  await fs.mkdir(dataDir);
  const at = "2027-01-01T00:00:00.000Z";
  const records = [
    { at, decided: "inject", reason: "ok" },
    ...Array.from({ length: 20 }, () => ({ at: "2027-01-01T01:00:00.000Z", decided: "skip", reason: "already_notified" }))
  ];
  await fs.writeFile(path.join(dataDir, "hook-observations.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const handlers = createHandlers({
    Response, dataDir, home, stateDir: path.join(home, "state"),
    reader: {
      readRecentTasks: async () => ({ tasks: [], freshness: "current" }),
      readPool: async () => ({ freshness: "unknown" })
    }
  });
  const result = await handlers["/api/state"]({});
  assert.equal(result.delegation.lastInjectionAt, at);
  assert.equal(result.hook.lastObservation.decided, "skip");
});

test("missing ANTIGRAVITY_SIDECAR_UI_TOKEN → exits 1 without serving", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-home-"));
  const port = await freePort();
  try {
    const env = baseEnv({ home, port, stateDir: path.join(home, "state") });
    delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    // The env gate runs before the SDK is ever imported, so this test does not
    // need the host's sidecar_sdk (keeps it runnable in CI).
    const proc = startServer(env, { withLoader: false });
    const { code } = await Promise.race([proc.exited, new Promise((r) => setTimeout(() => r({ code: "timeout" }), 8000))]);
    assert.equal(code, 1);
    assert.match(proc.stderr, /ANTIGRAVITY_SIDECAR_UI_TOKEN/);
    assert.ok(!proc.stdout.includes("sidecar ready"));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("HTTP contract: auth, POST-only data, body limits, whitelisted DTO, settings, diagnostics, shutdown", { skip: SKIP_NO_SDK }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-home-"));
  const fx = await makeStateDir({
    tasks: [
      { id: "20000102-020000", result: "状态: ok\n完成\nDONE\n", mtime: 946778420 },
      { id: "20000102-010000", pid: 44003, status: "failed", app_state: "failed", error: "缺少权限 /Users/demo/x", result: null, mtime: 946774820 }
    ],
    pool: { conversations: { a: { status: "idle", busy_pid: 0 }, b: { status: "busy", busy_pid: 7 } } }
  });
  const port = await freePort();
  const proc = startServer(baseEnv({ home, port, stateDir: fx.stateDir }));
  try {
    await proc.waitReady();

    await t.test("unauthenticated POST is rejected", async () => {
      const r = await post(port, "/api/state", {}, { token: null });
      assert.equal(r.status, 401);
    });

    await t.test("wrong token is rejected", async () => {
      const r = await post(port, "/api/state", {}, { token: "nope" });
      assert.equal(r.status, 401);
    });

    await t.test("data routes are POST-only (GET → 405)", async () => {
      const r = await fetch(`http://127.0.0.1:${port}/api/state`);
      assert.equal(r.status, 405);
    });

    await t.test("GET / serves the static page with CSP and no data", async () => {
      const r = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /text\/html/);
      const csp = r.headers.get("content-security-policy");
      assert.match(csp, /default-src 'self'/);
      assert.ok(!/frame-ancestors/.test(csp), "host embeds the panel in an iframe; frame-ancestors would blank it");
      assert.equal(r.headers.get("cache-control"), "no-store, max-age=0");
      const html = await r.text();
      assert.ok(html.includes("Gemini 客户端控制台"));
      assert.ok(html.includes(`class="version">${manifestVersion("plugin.json")}</span>`), "the page shows the manifest version");
      assert.ok(html.includes('<script src="/preload.js"></script>'), "SDK preload is included explicitly");
      assert.ok(!/src="\/app\.js"/.test(html) && !/href="\/style\.css"/.test(html), "page is self-contained");
      const nonceMatch = /script-src 'self' 'nonce-([^']+)'/.exec(csp);
      assert.ok(nonceMatch, "CSP carries a script nonce");
      assert.ok(html.includes(`<script nonce="${nonceMatch[1]}">`), "inline script carries the CSP nonce");
      assert.ok(!html.includes("<!--APP_"), "all template markers are replaced");
      assert.ok(!html.includes("SECRET"));
      assert.ok(!html.includes(fx.root));
    });

    await t.test("static JS/CSS are served with correct types", async () => {
      const js = await fetch(`http://127.0.0.1:${port}/app.js`);
      assert.equal(js.status, 200);
      assert.match(js.headers.get("content-type"), /javascript/);
      const css = await fetch(`http://127.0.0.1:${port}/style.css`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get("content-type"), /text\/css/);
    });

    await t.test("/api/state returns the whitelisted snapshot", async () => {
      const r = await post(port, "/api/state", {});
      assert.equal(r.status, 200);
      const s = r.json;
      assert.equal(s.connection, "ok");
      assert.equal(s.plugin.name, "geminidock-panel");
      assert.equal(s.plugin.version, manifestVersion("plugin.json"));
      assert.equal(s.plugin.enabled, null, "no host config in the temp HOME");
      assert.deepEqual(s.waitPolicy, { taskTimeoutSeconds: 0, longOperationTimeoutSeconds: 0, completion: "terminal-state", pollIntervalMs: 1500 });
      assert.equal(s.delegation.enabled, false);
      assert.equal(s.delegation.execution, "agent-dispatch");
      assert.equal(s.scanLimited, false);
      assert.equal(s.currentTask.taskId, "20000102-020000");
      assert.equal(s.currentTask.displayState, "finished");
      assert.equal(s.currentTask.resultPreview, "状态: ok\n完成\nDONE");
      assert.equal(s.recentTasks.length, 1);
      assert.equal(s.recentTasks[0].resultPreview, null, "list items carry no preview");
      assert.equal(s.settings.readable, true);
      assert.equal(s.settings.settings.autoDelegateHint, false);
      // M0-5 result: the App surface is verified, other surfaces are not.
      assert.equal(s.hookScope.status, "verified");
      assert.deepEqual(s.hookScope.verified, [{ surface: "app", sessionKinds: ["*"] }]);
      assert.equal(s.pool.poolRegistered, 2);
      assert.equal(s.pool.poolBusy, 1);
      assert.equal(s.lastDiagnostic, null);
      const serialized = r.text;
      for (const secret of ["SECRET-PROMPT", "c_SECRETCONV", fx.root, fx.projectDir, "/Users/demo", "brief_copy", "conv_id"]) {
        assert.ok(!serialized.includes(secret), `leaked ${secret}`);
      }

      // Conversation-scoped view: only tasks of the panel's workspace.
      const scoped = await post(port, "/api/state", { workspaces: [fx.projectDir] });
      assert.equal(scoped.status, 200);
      assert.equal(scoped.json.workspaceScoped, true);
      assert.equal(scoped.json.currentTask.taskId, "20000102-020000");
      const other = await post(port, "/api/state", { workspaces: [path.join(home, "not-a-real-workspace-xyz")] });
      assert.equal(other.json.workspaceScoped, true);
      assert.equal(other.json.currentTask, null);
      assert.deepEqual(other.json.recentTasks, []);
    });

    await t.test("invalid JSON shapes and workspace inputs cannot become unscoped operations", async () => {
      const originalPool = await fs.readFile(path.join(fx.stateDir, "conv_pool.json"), "utf8");
      for (const body of ["[]", "  []", "null", "42", '"text"', "true", '{"__proto__":{"rebuild":true}}']) {
        const result = await post(port, "/api/account/sync", body);
        assert.equal(result.status, 400, body);
      }
      const invalidAuthority = process.platform === "win32" ? "file://remote/" : "file://remote/tmp";
      for (const workspaces of [home, null, [null], ["relative"], [invalidAuthority], ["file:///tmp/%ZZ"], [`${home}\0x`], Array(21).fill(home)]) {
        for (const route of ["/api/state", "/api/account/sync"]) {
          const result = await post(port, route, { workspaces });
          assert.equal(result.status, 400, `${route} ${JSON.stringify(workspaces)}`);
          assert.equal(result.json.error, "invalid_workspaces");
        }
      }
      assert.equal((await post(port, "/api/account/sync", { rebuild: "true" })).json.error, "invalid_rebuild");
      for (const count of [0, 4, -1, "1", 1.5, null]) {
        const result = await post(port, "/api/prepare-pool", { dir: home, confirm: true, count });
        assert.equal(result.status, 400);
        assert.equal(result.json.error, "invalid_count");
      }
      assert.equal((await post(port, "/api/prepare-pool", { dir: `${home}\0x`, confirm: true })).json.error, "invalid_dir");
      assert.equal(await fs.readFile(path.join(fx.stateDir, "conv_pool.json"), "utf8"), originalPool);
      await assert.rejects(fs.stat(path.join(home, "plugin_data", "geminidock-panel", "account-state.json")), { code: "ENOENT" });
    });

    await t.test("inspect validates ids and returns 404 for unknown tasks", async () => {
      assert.equal((await post(port, "/api/tasks/inspect", { taskId: "../../x" })).status, 400);
      assert.equal((await post(port, "/api/tasks/inspect", { taskId: "20000102-020000-44001" })).status, 400);
      assert.equal((await post(port, "/api/tasks/inspect", { taskId: "20000102-999999" })).status, 404);
      const ok = await post(port, "/api/tasks/inspect", { taskId: "20000102-010000" });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.task.displayState, "failed");
      assert.ok(!ok.text.includes("/Users/demo"));
    });

    await t.test("settings: unknown fields, invalid model and missing acknowledgement are rejected", async () => {
      assert.equal((await post(port, "/api/settings", { nope: 1 })).json.error, "unknown_field");
      assert.equal((await post(port, "/api/settings", { requestedModel: "Magpie" })).json.error, "invalid_model");
      assert.equal((await post(port, "/api/settings", { autoDelegateHint: true })).json.error, "risk_ack_required");
    });

    await t.test("settings: valid patch persists to PLUGIN_DATA and is echoed back", async () => {
      const r = await post(port, "/api/settings", { requestedModel: "Neon", acknowledgeRisk: true, autoDelegateHint: true });
      assert.equal(r.status, 200);
      assert.equal(r.json.settings.settings.autoDelegateHint, true);
      assert.equal(r.json.settings.settings.requestedModel, "Neon");
      assert.equal(r.json.settings.riskAcknowledged, true);
      const onDisk = JSON.parse(await fs.readFile(path.join(home, "plugin_data", "geminidock-panel", "settings.json"), "utf8"));
      assert.equal(onDisk.autoDelegateHint, true);
      assert.equal(onDisk.schemaVersion, 1);
      const again = await post(port, "/api/state", {});
      assert.equal(again.json.settings.settings.requestedModel, "Neon");
    });

    await t.test("oversized bodies are refused (Content-Length and chunked)", async () => {
      const big = JSON.stringify({ pad: "x".repeat(70 * 1024) });
      const r = await post(port, "/api/state", big);
      assert.equal(r.status, 413);
      for (const chunk of ["y".repeat(16 * 1024), "汉".repeat(6000)]) {
        const chunked = await postChunked(port, "/api/state", chunk, 6, { prefix: '{"pad":"', suffix: '"}' });
        assert.ok(chunked.status === 413 || chunked.error, `expected 413 or socket error, got ${JSON.stringify(chunked)}`);
      }
    });

    await t.test("malformed JSON is rejected without leaking paths", async () => {
      const r = await post(port, "/api/state", "{not json");
      assert.ok(r.status >= 400);
      assert.ok(!r.text.includes(home));
    });

    await t.test("SDK agentapi routes are disabled", async () => {
      for (const route of ["/_sidecar/send-message", "/_sidecar/new-conversation", "/_sidecar/get-conversation-metadata"]) {
        const r = await post(port, route, { conversationId: "x", message: "hi" });
        assert.equal(r.status, 403, route);
        assert.equal(r.json.error, "disabled_by_plugin");
      }
    });

    await t.test("health-check runs once, on demand, and skips CLI items when the CLI is absent", async () => {
      const r = await post(port, "/api/health-check", {});
      assert.equal(r.status, 200);
      const ids = r.json.items.map((i) => i.id);
      assert.ok(ids.includes("identity_permissions"));
      assert.ok(ids.includes("mcp_config"));
      assert.ok(ids.includes("cli_present"));
      assert.ok(ids.includes("gemini_running"));
      assert.ok(!ids.includes("cli_check"));
      assert.ok(!ids.includes("cli_read_model"));
      for (const item of r.json.items) {
        assert.ok(typeof item.elapsedMs === "number");
        assert.ok(Array.isArray(item.sideEffects));
        assert.ok(!JSON.stringify(item).includes(home), "diagnostic output must not include tmp paths");
      }
      const state = await post(port, "/api/state", {});
      assert.ok(state.json.lastDiagnostic && Array.isArray(state.json.lastDiagnostic.items));
    });

    await t.test("prepare-pool validates input and reports a missing CLI without running anything", async () => {
      assert.equal((await post(port, "/api/prepare-pool", { dir: "relative/dir" })).status, 400);
      assert.equal((await post(port, "/api/prepare-pool", { dir: home, unexpected: true })).json.error, "unknown_field");
      assert.equal((await post(port, "/api/account/sync", { rebuild: true })).json.error, "workspace_required");
      const noConfirm = await post(port, "/api/prepare-pool", { dir: home });
      assert.equal(noConfirm.status, 400);
      assert.equal(noConfirm.json.error, "confirm_required");
      const r = await post(port, "/api/prepare-pool", { dir: home, confirm: true });
      assert.equal(r.status, 200);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error, "cli_not_found");
      assert.ok(Array.isArray(r.json.sideEffects) && r.json.sideEffects.length === 1);
    });

    await t.test("account sync: detects an alias switch, resets stale idle slots, and tries to rebuild", async () => {
      const initial = await post(port, "/api/state", {});
      assert.equal(initial.json.account.alias, null, "no account_config in the temp HOME");

      const windows = process.platform === "win32";
      const alias = n => windows ? `win-${String(n).repeat(24)}` : `user${n}`;
      const cfg = windows ? path.join(fx.stateDir, "active-account.json") :
        path.join(home, "Library", "Application Support", "com.google.GeminiMacOS", "account_config");
      await fs.mkdir(path.dirname(cfg), { recursive: true });
      const setAlias = n => fs.writeFile(cfg, windows ? JSON.stringify({ account: alias(n) }) : Buffer.from([0x22, 0x05, ...Buffer.from(alias(n))]));
      await setAlias(1);
      const s1 = await post(port, "/api/state", {});
      assert.equal(s1.json.account.alias, alias(1));
      assert.equal(s1.json.account.changed, false);

      const sync1 = await post(port, "/api/account/sync", { workspaces: [fx.projectDir], rebuild: false });
      assert.equal(sync1.status, 200);
      assert.equal(sync1.json.alias, alias(1));
      assert.equal(sync1.json.changed, false);
      assert.ok(sync1.json.prepared && sync1.json.prepared.needed === true && sync1.json.prepared.error === "cli_not_found");

      await setAlias(2);
      const s2 = await post(port, "/api/state", {});
      assert.equal(s2.json.account.alias, alias(2));
      assert.equal(s2.json.account.previousAlias, alias(1));
      assert.equal(s2.json.account.changed, true);

      const sync2 = await post(port, "/api/account/sync", { workspaces: [fx.projectDir], rebuild: false });
      assert.equal(sync2.json.changed, true);
      assert.equal(sync2.json.previousAlias, alias(1));
      assert.equal(sync2.json.poolReset.reset, true);
      assert.ok(sync2.json.poolReset.removed >= 1);
      assert.ok(Array.isArray(sync2.json.sideEffects));
    });

    await t.test("server survives a burst of polls", async () => {
      const results = await Promise.all(Array.from({ length: 20 }, () => post(port, "/api/state", {})));
      assert.ok(results.every((r) => r.status === 200));
    });

    await t.test("native process termination shuts down the server", async () => {
      proc.child.kill("SIGTERM");
      const { code, signal } = await Promise.race([proc.exited, new Promise((r) => setTimeout(() => r({ code: "timeout" }), 5000))]);
      if (process.platform === "win32") assert.equal(signal, "SIGTERM");
      else assert.equal(code, 0);
    });
  } finally {
    if (proc.child.exitCode === null) proc.child.kill("SIGKILL");
    await fx.cleanup();
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("manual prepare yields while another plugin process is synchronizing the account", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-manual-lock-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dataDir = path.join(home, "data");
  let release;
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  const held = withProcessLock(dataDir, "account-sync", async () => {
    entered();
    await new Promise((resolve) => { release = resolve; });
  });
  await ready;
  try {
    const handlers = createHandlers({ Response, dataDir, stateDir: path.join(home, "state"), home, reader: {} });
    const result = await handlers["/api/prepare-pool"]({ dir: home, confirm: true });
    assert.equal(result.ok, false);
    assert.equal(result.error, "sync_busy");
    assert.equal(result.retry, true);
  } finally {
    release();
    await held;
  }
});

test("state API exposes a truncated task scan to clients", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-scan-api-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const handlers = createHandlers({
    Response,
    dataDir: path.join(home, "data"),
    stateDir: path.join(home, "state"),
    home,
    reader: {
      readRecentTasks: async () => ({ tasks: [], freshness: "current", workspaceScoped: true, scanLimited: true }),
      readPool: async () => ({ freshness: "unknown" })
    }
  });
  const result = await handlers["/api/state"]({ workspaces: [home] });
  assert.equal(result.scanLimited, true);
  assert.equal(result.workspaceScoped, true);
  assert.deepEqual(result.recentTasks, []);
});

test("same-second (-01) large result files are previewed from the tail through the API", { skip: SKIP_NO_SDK }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "gdp-home-"));
  const fx = await makeStateDir({ tasks: [{ id: "20000102-020000-01", result: largeResult({ lines: 4000 }) }] });
  const port = await freePort();
  const proc = startServer(baseEnv({ home, port, stateDir: fx.stateDir }));
  try {
    await proc.waitReady();
    const r = await post(port, "/api/tasks/inspect", { taskId: "20000102-020000-01" });
    assert.equal(r.status, 200);
    assert.equal(r.json.task.resultPreviewTruncated, true);
    assert.ok(Buffer.byteLength(r.json.task.resultPreview) <= 8192);
    assert.equal(r.json.task.doneMarkerObserved, true);
  } finally {
    proc.child.kill("SIGKILL");
    await proc.exited;
    await fx.cleanup();
    await fs.rm(home, { recursive: true, force: true });
  }
});
