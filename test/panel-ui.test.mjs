import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const app = readFileSync(new URL("../sidecars/panel/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../sidecars/panel/index.html", import.meta.url), "utf8");
const flush = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const task = (taskId, extra = {}) => ({ taskId, displayState: "finished", statusKnown: true, ...extra });
const snapshot = (extra = {}) => ({
  settings: {
    readable: true, source: "default", riskAcknowledged: true,
    settings: { requestedModel: "Neon", autoDelegateHint: false }
  },
  hookScope: { status: "verified", verified: [] },
  currentTask: task("current"), recentTasks: [], ...extra
});

class MockNode {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.className = "";
    this.text = "";
  }
  set textContent(value) { this.text = String(value ?? ""); this.children = []; }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  set innerHTML(_) { throw new Error("Dynamic HTML is forbidden"); }
  get firstChild() { return this.children[0] || null; }
  append(...nodes) { for (const node of nodes) { this.children.push(node); node.parent = this; } }
  removeChild(node) { this.children.splice(this.children.indexOf(node), 1); node.parent = null; }
  remove() { this.parent?.removeChild(this); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(selector === "button" && child.tagName === "button" ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }
  closest(selector) { return selector === "button[data-model]" && this.dataset.model ? this : null; }
  addEventListener(name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(callback);
  }
  dispatch(name, event = {}) {
    if (name === "click" && this.disabled) return [];
    return (this.listeners.get(name) || []).map((callback) => callback({ target: this, ...event }));
  }
}

class Clock {
  now = 0;
  nextId = 1;
  timers = new Map();
  set(callback, delay, interval = false) {
    const id = this.nextId++;
    this.timers.set(id, { callback, at: this.now + delay, interval: interval ? delay : 0 });
    return id;
  }
  clear = (id) => this.timers.delete(id);
  async tick(ms) {
    await flush();
    const until = this.now + ms;
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      this.now = timer.at;
      if (timer.interval) timer.at += timer.interval;
      else this.timers.delete(id);
      timer.callback();
      await flush();
    }
    this.now = until;
    await flush();
  }
}

async function mount({ fetch: fetchImpl, workspace, hostPresent = true, hidden = false, initialState = snapshot(), platform = "MacIntel" } = {}) {
  const clock = new Clock();
  const nodes = new Map();
  for (const match of html.matchAll(/<([\w-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const node = new MockNode(match[1]);
    node.hidden = /\bhidden\b/.test(match[2]);
    nodes.set(match[3], node);
  }
  for (const model of ["Neon", "Helium"]) {
    const button = new MockNode("button");
    button.dataset.model = model;
    nodes.get("model-seg").append(button);
  }
  const document = new MockNode();
  document.hidden = hidden;
  document.getElementById = (id) => nodes.get(id);
  document.createElement = (tag) => new MockNode(tag);
  document.createTextNode = (text) => { const node = new MockNode("#text"); node.textContent = text; return node; };
  document.documentElement = new MockNode("html");
  document.body = new MockNode("body");
  const window = new MockNode("window");
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const calls = [];
  let uris = ["file:///mock/workspace"];
  let workspaceChange;
  const sidecar = {
    getWorkspaceUris() { return workspace ? workspace() : Promise.resolve(uris); },
    onWorkspaceChange(callback) { workspaceChange = callback; },
    fetch(path, options) {
      assert.equal(this, sidecar, "host fetch keeps its receiver");
      const call = { path, options, body: JSON.parse(options.body) };
      calls.push(call);
      assert.equal(options.method, "POST");
      const result = fetchImpl?.(call, calls);
      return result === undefined ? Promise.resolve(response(initialState)) : result;
    }
  };
  if (hostPresent) window.sidecar = sidecar;
  const context = vm.createContext({
    window, document, navigator: { platform }, Node: MockNode, Element: MockNode, URL, AbortController,
    setTimeout: (callback, ms) => clock.set(callback, ms), clearTimeout: clock.clear,
    setInterval: (callback, ms) => clock.set(callback, ms, true), clearInterval: clock.clear,
    requestAnimationFrame: (callback) => callback(),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    fetch() { assert.fail("The panel must never bypass host authorization"); }
  });
  vm.runInContext(app, context, { filename: "panel/app.js" });
  await flush();
  return {
    clock, nodes, calls, document,
    node: (id) => nodes.get(id),
    async click(id, event) { nodes.get(id).dispatch("click", event); await flush(); },
    async visibility(value) { document.hidden = value; document.dispatch("visibilitychange"); await flush(); },
    async changeWorkspace(next = ["file:///mock/new-workspace"]) { uris = next; workspaceChange?.(); await flush(); }
  };
}

const requests = (ui, path = "/api/state") => ui.calls.filter((call) => call.path === path);

test("panel uses only authorized host POSTs and remains unavailable without injection", async () => {
  const ui = await mount({ hostPresent: false });
  assert.match(ui.node("conn-state").textContent, /未检测到宿主注入/);
  await ui.click("btn-refresh");
  await ui.clock.tick(10_000);
  assert.equal(ui.calls.length, 0);
  await ui.click("btn-diag");
  assert.match(ui.node("toast").textContent, /未检测到宿主注入/);
});

test("polling is single-flight, bounded at eight seconds, and recovers when host fetch ignores signal", async () => {
  const old = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1 ? old.promise : undefined });
  await ui.clock.tick(7_999);
  assert.equal(requests(ui).length, 1);
  await ui.clock.tick(1);
  assert.equal(requests(ui)[0].options.signal.aborted, true);
  assert.match(ui.node("conn-state").textContent, /请求超时/);
  await ui.clock.tick(1_000);
  assert.equal(requests(ui).length, 2);
  assert.match(ui.node("conn-state").textContent, /正常/);
  old.reject(new Error("late host rejection"));
  await flush();
  await new Promise(setImmediate);
  assert.match(ui.node("conn-state").textContent, /正常/);
});

test("JSON decoding shares the same deadline and late failures are observed", async () => {
  const body = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1
    ? Promise.resolve({ ok: false, status: 503, json: () => body.promise }) : undefined });
  await ui.clock.tick(8_000);
  assert.match(ui.node("conn-state").textContent, /请求超时/);
  await ui.clock.tick(1_000);
  assert.equal(requests(ui).length, 2);
  body.reject(new Error("late JSON failure"));
  await flush();
  await new Promise(setImmediate);
  assert.match(ui.node("conn-state").textContent, /正常/);
});

test("refresh immediately replaces an ignored-abort request and drops its stale snapshot", async () => {
  const old = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1 ? old.promise : undefined });
  await ui.click("btn-refresh");
  assert.equal(requests(ui).length, 2);
  assert.equal(requests(ui)[0].options.signal.aborted, true);
  old.resolve(response(snapshot({ currentTask: task("stale") })));
  await flush();
  assert.doesNotMatch(ui.node("current-task").textContent, /stale/);
  assert.match(ui.node("current-task").textContent, /current/);
});

test("hidden pages pause polling and immediately resume despite an ignored-abort request", async () => {
  const old = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1 ? old.promise : undefined });
  await ui.visibility(true);
  assert.equal(requests(ui)[0].options.signal.aborted, true);
  await ui.clock.tick(20_000);
  assert.equal(requests(ui).length, 1);
  await ui.visibility(false);
  assert.equal(requests(ui).length, 2);
  await ui.clock.tick(1_500);
  assert.equal(requests(ui).length, 3);
  old.resolve(response(snapshot({ currentTask: task("hidden-stale") })));
  await flush();
  assert.doesNotMatch(ui.node("current-task").textContent, /hidden-stale/);
});

test("Windows panel sends native drive and UNC paths without decoding separators twice", async () => {
  const ui = await mount({ platform: "Win32", workspace: () => [
    "file:///C:/Users/%E5%B0%8F%E6%98%8E/My%20Project",
    "file:///c:/users/小明/my%20project/",
    "file:///D%3A/%E9%A1%B9%E7%9B%AE/%2520",
    "file://server/share/%E4%B8%AD%E6%96%87%20A",
    "file:///C:/bad%5Cname", "file:///C:/bad%2Fname", "file:///C:/bad%ZZ",
    "file:///C:/bad%00name", "file:///C:/project?query", "https://example.invalid/project"
  ] });
  assert.deepEqual(requests(ui)[0].body.workspaces, [
    "C:\\Users\\小明\\My Project", "D:\\项目\\%20", "\\\\server\\share\\中文 A"
  ]);
});

test("macOS panel keeps local paths and rejects remote file authorities", async () => {
  const ui = await mount({ platform: "MacIntel", workspace: () => [
    "file:///C:/Project", "file:///Users/a%5Cb", "file:///Users/test/中文%20项目", "file://server/share/project"
  ] });
  assert.deepEqual(requests(ui)[0].body.workspaces, ["/C:/Project", "/Users/a\\b", "/Users/test/中文 项目"]);
});

test("workspace changes cancel pending URI lookup before it can issue stale state requests", async () => {
  const old = deferred();
  let lookups = 0;
  const ui = await mount({ workspace: () => ++lookups === 1 ? old.promise : ["file:///mock/new"] });
  assert.equal(ui.calls.length, 0);
  await ui.changeWorkspace();
  assert.equal(requests(ui).length, 1);
  assert.deepEqual(requests(ui)[0].body, { workspaces: ["/mock/new"] });
  old.resolve(["file:///mock/old"]);
  await flush();
  assert.equal(requests(ui).length, 1);
});

test("workspace changes replace pending state requests and discard late errors", async () => {
  const old = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1 ? old.promise : undefined });
  await ui.changeWorkspace();
  assert.equal(requests(ui).length, 2);
  assert.deepEqual(requests(ui)[1].body, { workspaces: ["/mock/new-workspace"] });
  old.reject(new Error("old workspace disconnected"));
  await flush();
  await new Promise(setImmediate);
  assert.match(ui.node("conn-state").textContent, /正常/);
});

test("manual inspect cannot overwrite a new workspace and stale controls are cleared while loading", async () => {
  const inspect = deferred();
  const newState = deferred();
  const ui = await mount({ fetch: (call, calls) => {
    if (call.path === "/api/tasks/inspect") return inspect.promise;
    if (calls.filter((item) => item.path === "/api/state").length > 1) return newState.promise;
  } });
  await ui.click("btn-reread");
  assert.deepEqual(requests(ui, "/api/tasks/inspect")[0].body, { taskId: "current" });
  await ui.changeWorkspace();
  assert.equal(ui.node("btn-reread").hidden, true);
  await ui.click("btn-reread");
  assert.equal(requests(ui, "/api/tasks/inspect").length, 1);
  newState.resolve(response(snapshot({ currentTask: task("new-task") })));
  await flush();
  inspect.resolve(response({ task: task("old-inspected") }));
  await flush();
  assert.match(ui.node("current-task").textContent, /new-task/);
  assert.doesNotMatch(ui.node("current-task").textContent, /old-inspected/);
  assert.doesNotMatch(ui.node("current-meta").textContent, /手动读取/);
});

test("recent task inspect still works and unknown server fields and states remain displayable as text", async () => {
  const text = '<img src=x onerror="throw 1">';
  const ui = await mount({ initialState: snapshot({
    unknownFutureField: { ignored: true },
    currentTask: task(text, { displayState: "future", statusKnown: false, statusRaw: "future" }),
    recentTasks: [task("recent")]
  }), fetch: (call) => call.path === "/api/tasks/inspect" ? Promise.resolve(response({
    task: task("recent", { resultAvailable: true, resultPreview: text, resultFileName: "result.md" }), future: 1
  })) : undefined });
  assert.match(ui.node("current-task").textContent, /未知状态/);
  assert.ok(ui.node("current-task").textContent.includes(text));
  ui.node("recent-list").firstChild.dispatch("click");
  await flush();
  assert.equal(ui.node("current-meta").textContent, "手动读取 · recent");
  assert.equal(ui.node("result-preview").textContent, text);
  assert.equal(requests(ui, "/api/tasks/inspect").length, 1);
});

for (const [button, stopButton, progress, path, data] of [
  ["btn-prepare", "btn-stop-prepare", "prepare-progress", "/api/prepare-pool", { ok: true, elapsedMs: 150_000 }],
  ["btn-account", "btn-stop-account", "account-progress", "/api/account/sync", { alias: "mock", poolReset: { reset: true, removed: 1, kept: 0 }, prepared: { ok: true, elapsedMs: 150_000 } }],
  ["btn-diag", "btn-stop-diag", "diag-progress", "/api/health-check", { observedAt: "2027-01-01T00:00:00Z", items: [] }]
]) {
  test(`${path} keeps waiting beyond the former client deadline and uses an explicit infinite timeout`, async () => {
    const pending = deferred();
    const ui = await mount({ fetch: (call) => call.path === path ? pending.promise : undefined });
    await ui.click(button);
    await ui.clock.tick(150_001);
    assert.equal(ui.node(button).disabled, true);
    assert.equal(ui.node(stopButton).hidden, false);
    assert.equal(ui.node(progress).hidden, false);
    assert.match(ui.node(progress).textContent, /已等待/);
    assert.equal(requests(ui, path).length, 1);
    assert.equal(requests(ui, path)[0].options.timeoutMs, 0);
    assert.equal(requests(ui, path)[0].options.signal.aborted, false);
    pending.resolve(response(data));
    await flush();
    assert.equal(ui.node(button).disabled, false);
    assert.equal(ui.node(progress).hidden, true);
    assert.equal(ui.node("toast").hidden, true);
  });

  test(`${path} manual stop only ends panel waiting and discloses that background work may continue`, async () => {
    const pending = deferred();
    const ui = await mount({ fetch: (call) => call.path === path ? pending.promise : undefined });
    await ui.click(button);
    await ui.clock.tick(150_001);
    await ui.click(stopButton);
    assert.equal(ui.node(button).disabled, false);
    assert.equal(ui.node(stopButton).hidden, true);
    assert.equal(requests(ui, path)[0].options.signal.aborted, true);
    assert.match(ui.node(progress).textContent, /后台操作可能仍在继续/);
    assert.equal(ui.calls.some((call) => /cancel|redispatch/.test(call.path)), false);
    pending.resolve(response(data));
    await flush();
    assert.match(ui.node(progress).textContent, /后台操作可能仍在继续/);
  });
}

test("account rebuild without workspace is blocked before sending a mutation", async () => {
  const ui = await mount({ workspace: () => ["https://invalid.example/", "file://remote/share", "file:///mock/%00bad"] });
  await ui.click("btn-account");
  assert.equal(requests(ui, "/api/account/sync").length, 0);
  assert.match(ui.node("toast").textContent, /未执行账号重建/);
  assert.equal(ui.node("btn-account").disabled, false);
});

for (const reason of ["backup_failed", "pool_write_failed", "pool_corrupt", "pool_invalid", "pool_unreadable", "pool_changed", "workspace_required", "future_failure"]) {
  test(`account reset reports ${reason} as failure even if preparation succeeds`, async () => {
    const ui = await mount({ fetch: (call) => call.path === "/api/account/sync" ? Promise.resolve(response({
      alias: "mock", poolReset: { reset: false, reason }, prepared: { ok: true }
    })) : undefined });
    await ui.click("btn-account");
    assert.equal(ui.node("account-result").className, "notice error");
    assert.match(ui.node("account-result").textContent, /清理失败/);
    assert.doesNotMatch(ui.node("account-result").textContent, /无需清理/);
  });
}

test("account no_pool and an unchanged account are informational", async () => {
  for (const poolReset of [{ reset: false, reason: "no_pool" }, { reset: false }]) {
    const ui = await mount({ fetch: (call) => call.path === "/api/account/sync" ? Promise.resolve(response({
      alias: "mock", poolReset, prepared: { needed: false, ok: true }
    })) : undefined });
    await ui.click("btn-account");
    assert.equal(ui.node("account-result").className, "notice info");
    assert.doesNotMatch(ui.node("account-result").textContent, /清理失败/);
  }
});

test("workspace switch prevents remaining prepare requests and hides old operation results", async () => {
  const pending = deferred();
  const ui = await mount({ workspace: () => ["file:///mock/one", "file:///mock/two"],
    fetch: (call) => call.path === "/api/prepare-pool" ? pending.promise : undefined });
  await ui.click("btn-prepare");
  assert.equal(requests(ui, "/api/prepare-pool").length, 1);
  await ui.changeWorkspace();
  pending.resolve(response({ ok: true, elapsedMs: 1 }));
  await flush();
  assert.equal(requests(ui, "/api/prepare-pool").length, 1);
  assert.equal(ui.node("prepare-result").hidden, true);
  assert.equal(ui.node("btn-prepare").disabled, false);
});

test("stale account results are discarded after a workspace switch", async () => {
  const pending = deferred();
  const ui = await mount({ fetch: (call) => call.path === "/api/account/sync" ? pending.promise : undefined });
  await ui.click("btn-account");
  await ui.changeWorkspace();
  pending.resolve(response({ alias: "old", poolReset: { reset: true }, prepared: { ok: true } }));
  await flush();
  assert.equal(ui.node("account-result").hidden, true);
  assert.equal(ui.node("btn-account").disabled, false);
});

test("workspace URIs are decoded, deduplicated and validated without adding API fields", async () => {
  const ui = await mount({ workspace: () => [
    "file:///mock/a%20b", "file:///mock/a%20b", "FILE:///mock/upper", "file://localhost/mock/local",
    "file://remote/mock/bad", "https://example.invalid/", "file:///mock/%00", "file:///mock/%zz", null
  ] });
  assert.deepEqual(requests(ui)[0].body, { workspaces: ["/mock/a b", "/mock/upper", "/mock/local"] });
  await ui.click("btn-account");
  assert.deepEqual(requests(ui, "/api/account/sync")[0].body, {
    workspaces: ["/mock/a b", "/mock/upper", "/mock/local"], rebuild: true
  });
});

test("task scan truncation is disclosed with records and empty lists while unknown fields remain optional", async () => {
  for (const recentTasks of [[], [task("recent")]]) {
    const ui = await mount({ initialState: snapshot({ scanLimited: true, recentTasks }) });
    assert.match(ui.node("recent-meta").textContent, /任务扫描已截断/);
    assert.match(ui.node("recent-meta").textContent, /部分记录可能未显示/);
  }
  const ui = await mount();
  assert.doesNotMatch(ui.node("recent-meta").textContent, /截断/);
});

for (const error of ["account_state_write_failed", "sync_busy", "sync_failed"]) {
  test(`account sync reports top-level ${error} with no false workspace warning`, async () => {
    const ui = await mount({ fetch: (call) => call.path === "/api/account/sync"
      ? Promise.resolve(response({ ok: false, error, prepared: null })) : undefined });
    await ui.click("btn-account");
    assert.equal(ui.node("account-result").className, "notice error");
    assert.ok(ui.node("account-result").textContent.includes(error));
    assert.match(ui.node("account-result").textContent, /未执行重建/);
    assert.doesNotMatch(ui.node("account-result").textContent, /未获取到当前工作区|无需清理/);
  });
}

test("hidden startup has no poll timer and a rapid hide/show resumes without waiting for old work", async () => {
  const hidden = await mount({ hidden: true });
  assert.equal(hidden.calls.length, 0);
  assert.equal(hidden.clock.timers.size, 0);
  await hidden.visibility(false);
  assert.equal(requests(hidden).length, 1);

  const old = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1 ? old.promise : undefined });
  ui.document.hidden = true;
  ui.document.dispatch("visibilitychange");
  ui.document.hidden = false;
  ui.document.dispatch("visibilitychange");
  await flush();
  assert.equal(requests(ui).length, 2);
  old.reject(new Error("hidden request rejects late"));
  await flush();
  await new Promise(setImmediate);
  assert.match(ui.node("conn-state").textContent, /正常/);
});

test("rapid refresh clicks coalesce into one replacement poll and preserve the single-flight guard", async () => {
  const first = deferred();
  const second = deferred();
  const ui = await mount({ fetch: (_, calls) => calls.length === 1 ? first.promise : second.promise });
  for (let i = 0; i < 5; i += 1) ui.node("btn-refresh").dispatch("click");
  await flush();
  assert.equal(requests(ui).length, 2);
  assert.equal(requests(ui)[1].options.signal.aborted, false);
  first.resolve(response(snapshot({ currentTask: task("old") })));
  await flush();
  await ui.clock.tick(3_000);
  assert.equal(requests(ui).length, 2);
  second.resolve(response(snapshot({ currentTask: task("replacement") })));
  await flush();
  assert.match(ui.node("current-task").textContent, /replacement/);
});

test("workspace lookup has a 700 ms bound and observes a late rejection", async () => {
  const lookup = deferred();
  const ui = await mount({ workspace: () => lookup.promise });
  await ui.clock.tick(699);
  assert.equal(ui.calls.length, 0);
  await ui.clock.tick(1);
  assert.deepEqual(requests(ui)[0].body, { workspaces: [] });
  lookup.reject(new Error("preload missing workspace update"));
  await flush();
  await new Promise(setImmediate);
  assert.match(ui.node("conn-state").textContent, /正常/);
});

for (const button of ["btn-prepare", "btn-account"]) {
  test(`${button} does not mutate after the workspace changes during URI lookup`, async () => {
    let lookups = 0;
    const stale = deferred();
    const ui = await mount({ workspace: () => ++lookups === 2 ? stale.promise : ["file:///mock/new"] });
    await ui.click(button);
    await ui.changeWorkspace();
    stale.resolve(["file:///mock/stale"]);
    await flush();
    assert.equal(requests(ui, "/api/prepare-pool").length, 0);
    assert.equal(requests(ui, "/api/account/sync").length, 0);
    assert.equal(ui.node(button).disabled, false);
  });
}

test("short API errors retain server reason codes and authorization feedback", async () => {
  for (const [status, data, message] of [
    [401, { error: "ignored" }, /宿主未提供访问令牌/],
    [400, { error: "unknown_field" }, /包含未知字段/],
    [503, { error: "future_error" }, /future_error/]
  ]) {
    const ui = await mount({ fetch: () => Promise.resolve(response(data, status)) });
    assert.match(ui.node("conn-state").textContent, message);
  }
});

test("manual prepare remains serialized across directories with the exact mutation payload", async () => {
  const first = deferred();
  const second = deferred();
  let prepares = 0;
  const ui = await mount({ workspace: () => ["file:///mock/one", "file:///mock/two"],
    fetch: (call) => call.path === "/api/prepare-pool" ? (++prepares === 1 ? first.promise : second.promise) : undefined });
  await ui.click("btn-prepare");
  await ui.click("btn-account");
  // Pausing automatic polling and refreshing must preserve the manual batch.
  await ui.visibility(true);
  await ui.visibility(false);
  await ui.click("btn-refresh");
  assert.equal(requests(ui, "/api/prepare-pool").length, 1);
  assert.equal(requests(ui, "/api/account/sync").length, 0);
  assert.deepEqual(requests(ui, "/api/prepare-pool")[0].body, { dir: "/mock/one", confirm: true });
  first.resolve(response({ ok: true, elapsedMs: 1 }));
  await flush();
  assert.equal(requests(ui, "/api/prepare-pool").length, 2);
  assert.deepEqual(requests(ui, "/api/prepare-pool")[1].body, { dir: "/mock/two", confirm: true });
  second.resolve(response({ ok: true, elapsedMs: 2 }));
  await flush();
  assert.match(ui.node("prepare-result").textContent, /one.*槽位已就绪/);
  assert.match(ui.node("prepare-result").textContent, /two.*槽位已就绪/);
  assert.equal(ui.node("btn-prepare").disabled, false);
});

test("polling keeps an unacknowledged risk notice open until the user cancels", async () => {
  const current = snapshot();
  current.settings.riskAcknowledged = false;
  current.riskNotice = { text: "风险说明需要足够阅读时间" };
  const ui = await mount({ initialState: current });
  await ui.click("toggle-hint");
  assert.equal(ui.node("risk-dialog").hidden, false);
  await ui.clock.tick(4_500);
  assert.equal(ui.node("risk-dialog").hidden, false);
  assert.equal(ui.node("risk-text").textContent, current.riskNotice.text);
  assert.equal(requests(ui, "/api/settings").length, 0);
  await ui.click("btn-risk-cancel");
  await ui.clock.tick(1_500);
  assert.equal(ui.node("risk-dialog").hidden, true);
});

test("enabling delegation communicates the next verified Hook callback", async () => {
  const ui = await mount({ fetch: (call) => call.path === "/api/settings"
    ? Promise.resolve(response({ settings: snapshot().settings, hookScope: snapshot().hookScope })) : undefined });
  await ui.click("toggle-hint");
  assert.deepEqual(requests(ui, "/api/settings")[0].body, { autoDelegateHint: true });
  assert.match(ui.node("toast").textContent, /下一个已验证的 Hook 回调/);
  assert.doesNotMatch(ui.node("toast").textContent, /仅对新会话/);
});

test("client model is always visible, saves with delegation off and ignores an older poll", async () => {
  assert.equal(html.match(/id="model-seg"/g).length, 1);
  assert.ok(html.indexOf('id="model-seg"') < html.indexOf('<details'));
  assert.ok(html.indexOf('id="model-seg"') < html.indexOf('id="card-current"'));
  const delayed = deferred();
  const ui = await mount({ fetch(call, calls) {
    if (call.path === "/api/settings") return Promise.resolve(response({ settings: {
      readable:true, source:"file", riskAcknowledged:true, settings:{requestedModel:call.body.requestedModel,autoDelegateHint:false}
    },hookScope:{status:"verified",verified:[]} }));
    if (calls.length === 2) return delayed.promise;
  }});
  const [neon, helium] = ui.node("model-seg").querySelectorAll("button");
  assert.equal(neon.getAttribute("aria-checked"), "true");
  assert.equal(helium.disabled, false);
  await ui.clock.tick(1500);
  await ui.click("model-seg", {target:helium});
  assert.deepEqual(requests(ui,"/api/settings")[0].body,{requestedModel:"Helium"});
  delayed.resolve(response(snapshot())); await flush();
  assert.equal(helium.getAttribute("aria-checked"), "true");
  assert.match(ui.node("model-note").textContent,/Helium/);
  await ui.click("model-seg", {target:neon});
  assert.equal(neon.getAttribute("aria-checked"), "true");
});

test("the narrow layout keeps version, task-first groups, delegation delivery, and wait policy visible", async () => {
  const current = task("running-task", { statusRaw: "running", displayState: "timeout", elapsedSec: 151, resultAvailable: false });
  const ui = await mount({ initialState: snapshot({
    currentTask: current,
    delegation: { enabled: true, requestedModel: "Neon", execution: "agent-dispatch", lastInjectionAt: "2027-01-01T00:01:00Z", confirmationRequired: false },
    hook: { lastObservation: { decided: "inject", at: "2027-01-01T00:01:00Z", surface: "Antigravity", kind: "main" } },
    waitPolicy: { taskTimeoutSeconds: 0, completion: "terminal-state", pollIntervalMs: 1500 }
  }) });
  assert.match(html, /id="version-label"[^>]*><!--APP_VERSION-->/);
  assert.match(html, /<details[^>]+id="card-settings"/);
  assert.match(html, /<details[^>]+id="card-env"/);
  assert.match(ui.node("task-progress").textContent, /执行中 · 暂未写入结果/);
  assert.doesNotMatch(ui.node("task-progress").textContent, /超时结束/);
  assert.match(ui.node("task-elapsed").textContent, /02:31/);
  assert.match(ui.node("delegation-line").textContent, /自动委派已启用/);
  assert.match(ui.node("delegation-line").textContent, /Gemini 执行与复核，反重力最终验收/);
  assert.match(ui.node("hook-injection-line").textContent, /提示已送达/);
  assert.match(ui.node("hook-injection-line").textContent, /不代表任务已经派发/);
  assert.equal(ui.node("wait-policy-line").textContent, "无限期等待");
});

test("usage shows observed changes and preserves a selected request across refresh; balance is manual only", async()=>{
  const sample=(remaining)=>({at:1234,values:{"gemini-weekly":{remaining,reset:9999}}});
  const t={startedAt:1000,finishedAt:2000,models:["neon-low"],taskIds:["20000103-123456"],generations:5,dispatches:1,statusQueries:1,
    blockedCount:0,before:sample(.94),after:sample(.93),quotaUsedPoints:{"gemini-weekly":1},tokens:{input_tokens:2345}};
  const usage={scope:"conversation",requests:[{...t,startedAt:3000,finishedAt:null,after:null,quotaUsedPoints:null,waiting:true},t]};
  const ui=await mount({initialState:snapshot({usage}),fetch:call=>call.path==="/api/quota"?Promise.resolve(response({balance:sample(.87)})):undefined});
  assert.match(ui.node("usage-body").textContent,/等待客户端/);
  assert.match(ui.node("usage-body").textContent,/结束后计算/);
  const select=ui.node("usage-range");select.value="1000"; select.dispatch("change");
  assert.match(ui.node("usage-body").textContent,/94.00%93.00%1/);
  assert.match(ui.node("usage-detail").textContent,/2,345/);
  assert.match(ui.node("usage-detail").textContent,/20000103-123456/);
  await ui.clock.tick(9000);
  assert.equal(select.value,"1000"); assert.equal(requests(ui,"/api/quota").length,0);
  await ui.click("btn-quota");assert.equal(requests(ui,"/api/quota").length,1);
  assert.match(ui.node("quota-live").textContent,/87.00%/);
  assert.match(ui.node("usage-body").textContent,/94.00%93.00%1/);
});

test("master switch asks first, disables once, then stops polling and explains how to re-enable", async () => {
  const ui = await mount({ fetch: (call) => call.path === "/api/plugin/disable"
    ? Promise.resolve(response({ ok: true, enabled: false })) : undefined });
  assert.equal(ui.node("toggle-plugin").getAttribute("aria-checked"), "true");
  await ui.click("toggle-plugin");
  assert.equal(ui.node("plugin-dialog").hidden, false);
  await ui.click("btn-plugin-cancel");
  assert.equal(ui.node("plugin-dialog").hidden, true);
  assert.equal(requests(ui, "/api/plugin/disable").length, 0);
  await ui.click("toggle-plugin");
  await ui.click("btn-plugin-confirm");
  assert.deepEqual(requests(ui, "/api/plugin/disable").map((call) => call.body), [{ confirm: true }]);
  assert.equal(ui.node("toggle-plugin").getAttribute("aria-checked"), "false");
  assert.equal(ui.node("toggle-plugin").disabled, true);
  assert.match(ui.node("plugin-off").textContent, /agy plugin enable geminidock-panel/);
  assert.equal(ui.node("panel-body").inert, true, "controls that need the sidecar are unavailable");
  const before = requests(ui).length;
  await ui.clock.tick(6_000);
  await ui.visibility(true);
  await ui.visibility(false);
  assert.equal(requests(ui).length, before);
  // A manual refresh that reaches an enabled plugin restores the normal panel.
  await ui.click("btn-refresh");
  assert.equal(ui.node("toggle-plugin").getAttribute("aria-checked"), "true");
  assert.equal(ui.node("plugin-off").hidden, true);
  assert.equal(ui.node("panel-body").inert, false);
  const resumed = requests(ui).length;
  await ui.clock.tick(3_000);
  assert.ok(requests(ui).length > resumed);
});

test("master switch failure stays on, while a lost reply is reported as unconfirmed", async () => {
  const failed = await mount({ fetch: (call) => call.path === "/api/plugin/disable"
    ? Promise.resolve(response({ ok: false, enabled: true, error: "switch_failed" })) : undefined });
  await failed.click("toggle-plugin");
  await failed.click("btn-plugin-confirm");
  assert.equal(failed.node("toggle-plugin").getAttribute("aria-checked"), "true");
  assert.equal(failed.node("toggle-plugin").disabled, false);
  assert.match(failed.node("toast").textContent, /关闭失败/);

  const lost = await mount({ fetch: (call) => call.path === "/api/plugin/disable"
    ? Promise.reject(new Error("sidecar stopped")) : undefined });
  await lost.click("toggle-plugin");
  await lost.click("btn-plugin-confirm");
  assert.match(lost.node("plugin-off").textContent, /未收到确认/);
  assert.doesNotMatch(lost.node("plugin-off").textContent, /插件已关闭，/);
});

test("an expired confirmation keeps the switch on and can be renewed from the top of the panel", async () => {
  assert.ok(html.indexOf('id="btn-renew"') < html.indexOf("<details"), "the prompt is not hidden in a collapsed card");
  const current = snapshot({ delegation: { enabled: true, requestedModel: "Neon", confirmationRequired: true } });
  Object.assign(current.settings, {
    source: "file", riskAcknowledged: false, riskAckOutdated: true,
    settings: { requestedModel: "Neon", autoDelegateHint: true }
  });
  const ui = await mount({ initialState: current, fetch: (call) => call.path === "/api/settings"
    ? Promise.resolve(response({
      settings: { ...current.settings, riskAcknowledged: true, riskAckOutdated: false }, hookScope: current.hookScope
    })) : undefined });
  assert.equal(ui.node("toggle-hint").getAttribute("aria-checked"), "true");
  assert.equal(ui.node("risk-renew").hidden, false);
  assert.match(ui.node("delegation-line").textContent, /等待确认风险说明/);
  assert.match(ui.node("risk-line").textContent, /之前的确认已失效.*查看并确认/);
  await ui.click("btn-renew");
  assert.equal(ui.node("card-settings").open, true);
  await ui.clock.tick(4_500);
  assert.equal(ui.node("risk-dialog").hidden, false, "polling does not close the notice while it is being read");
  assert.equal(requests(ui, "/api/settings").length, 0);
  await ui.click("btn-risk-confirm");
  assert.deepEqual(requests(ui, "/api/settings").map((call) => call.body), [{ autoDelegateHint: true, acknowledgeRisk: true }]);
  assert.equal(ui.node("risk-renew").hidden, true);
  assert.equal(ui.node("risk-dialog").hidden, true);
  assert.match(ui.node("delegation-line").textContent, /自动委派已启用/);
});

test("an expired confirmation with delegation off stays quiet until the user turns it on", async () => {
  const current = snapshot();
  Object.assign(current.settings, { source: "file", riskAcknowledged: false, riskAckOutdated: true });
  const ui = await mount({ initialState: current });
  assert.equal(ui.node("risk-renew").hidden, true);
  assert.match(ui.node("delegation-line").textContent, /未启用/);
  assert.match(ui.node("risk-line").textContent, /之前的确认已失效/);
  await ui.click("toggle-hint");
  assert.equal(ui.node("risk-dialog").hidden, false);
  assert.equal(requests(ui, "/api/settings").length, 0);
});

test("master switch waits for a running panel operation", async () => {
  const pending = deferred();
  const ui = await mount({ fetch: (call) => call.path === "/api/health-check" ? pending.promise : undefined });
  await ui.click("btn-diag");
  await ui.click("toggle-plugin");
  assert.equal(ui.node("plugin-dialog").hidden, true);
  assert.match(ui.node("toast").textContent, /操作正在进行/);
  pending.resolve(response({ observedAt: "2027-01-01T00:00:00Z", items: [] }));
  await flush();
});

test("unavailable request or current balance is never reported as zero", async()=>{
  const ui=await mount({fetch:call=>call.path==="/api/quota"?Promise.resolve(response({balance:null})):undefined});
  assert.match(ui.node("usage-body").textContent,/暂无请求记录/);
  await ui.click("btn-quota");assert.match(ui.node("quota-live").textContent,/未取得/);
  assert.doesNotMatch(ui.node("quota-live").textContent,/0%/);
});


test("completion time remains visible alongside file update time and the client self-report", async () => {
  for (const reportedOutcome of ["pass", "fail"]) {
    const currentTask = task("fixture-report", { resultAvailable: true, doneMarkerObserved: true, reportedOutcome,
      finishedAt: "2000-01-02T03:04:05.000Z", taskUpdatedAt: 946771200000 });
    const ui = await mount({ initialState: snapshot({ currentTask }) });
    assert.match(ui.node("current-meta").textContent, /结束于 2000-01-02 03:04:05.000Z · 记录更新/);
    assert.ok(ui.node("current-task").textContent.includes(`自报状态 ${reportedOutcome.toUpperCase()}`));
    assert.match(ui.node("current-task").textContent, /非外部测试/);
  }
});
