/* Gemini 客户端控制台 — panel UI (design v0.3 §5).
 *
 * Rules encoded here:
 * - Every data request is `window.sidecar.fetch(url, { method: "POST" })`; the
 *   host preload adds X-Sidecar-Token. Without the host injection we show
 *   "不可用" and never fall back to an unauthenticated fetch.
 * - All dynamic text goes through textContent; no innerHTML with data.
 * - Polling only while the page is visible; the server does meta-compare
 *   caching, so a steady 1.5 s poll is cheap.
 * - Theme: detect the host's effective theme from the tokens the preload
 *   injects into :root (fallback: prefers-color-scheme) and set data-theme.
 */
(() => {
  "use strict";

  const POLL_MS = 1500;
  const SHORT_REQUEST_TIMEOUT_MS = 8000;
  const WAIT_TICK_MS = 1000;
  const $ = (id) => document.getElementById(id);

  const els = {
    refresh: $("btn-refresh"),
    conn: $("conn-state"),
    settingsSource: $("settings-source"),
    settingsError: $("settings-error"),
    toggleHint: $("toggle-hint"),
    hookScope: $("hook-scope-line"),
    modelSeg: $("model-seg"),
    riskLine: $("risk-line"),
    revoke: $("btn-revoke"),
    reset: $("btn-reset"),
    riskDialog: $("risk-dialog"),
    riskText: $("risk-text"),
    riskConfirm: $("btn-risk-confirm"),
    riskCancel: $("btn-risk-cancel"),
    currentMeta: $("current-meta"),
    taskProgress: $("task-progress"),
    taskElapsed: $("task-elapsed"),
    waitPolicy: $("wait-policy-line"),
    delegation: $("delegation-line"),
    hookInjection: $("hook-injection-line"),
    currentTask: $("current-task"),
    currentError: $("current-error"),
    previewLabel: $("preview-label"),
    previewName: $("preview-name"),
    previewTruncated: $("preview-truncated"),
    resultPreview: $("result-preview"),
    reread: $("btn-reread"),
    resultPathNote: $("result-path-note"),
    diagTime: $("diag-time"),
    poolLine: $("pool-line"),
    mcpLine: $("mcp-line"),
    hookLast: $("hook-last-line"),
    accountLine: $("account-line"),
    diag: $("btn-diag"),
    stopDiag: $("btn-stop-diag"),
    diagProgress: $("diag-progress"),
    diagList: $("diag-list"),
    prepare: $("btn-prepare"),
    stopPrepare: $("btn-stop-prepare"),
    prepareProgress: $("prepare-progress"),
    prepareResult: $("prepare-result"),
    account: $("btn-account"),
    stopAccount: $("btn-stop-account"),
    accountProgress: $("account-progress"),
    accountResult: $("account-result"),
    recentMeta: $("recent-meta"),
    recentList: $("recent-list"),
    toast: $("toast")
  };

  let state = null;
  let pollTimer = null;
  let inFlight = false;
  let pollAgain = false;
  let inFlightController = null;
  let workspaceGeneration = 0;
  let actionWorkspaceGeneration = 0;
  let actionRunGeneration = 0;
  let activeActionController = null;
  let actionBusy = false;
  let savingSettings = false;
  let settingsRevision = 0;
  let waitTimer = null;
  let waitSeconds = 0;
  let revokeArmed = false;
  let toastTimer = null;
  let pluginOff = false;
  let pluginSwitching = false;

  /* ------------------------------------------------------------------ */
  /* Theme                                                               */
  /* ------------------------------------------------------------------ */

  /** Relative luminance of any CSS colour, normalised through a hidden element. */
  function luminanceOf(colorText) {
    if (!colorText) return null;
    const probe = document.createElement("span");
    probe.style.color = colorText;
    probe.style.display = "none";
    document.body.append(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(computed);
    if (!m) return null;
    const lin = (c) => {
      const v = Number(c) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(m[1]) + 0.7152 * lin(m[2]) + 0.0722 * lin(m[3]);
  }

  function detectTheme() {
    const rootStyle = getComputedStyle(document.documentElement);
    const bg = rootStyle.getPropertyValue("--background").trim();
    const fg = rootStyle.getPropertyValue("--foreground").trim();
    let dark;
    const bgLum = luminanceOf(bg);
    const fgLum = luminanceOf(fg);
    if (bgLum !== null) dark = bgLum < 0.5;
    else if (fgLum !== null) dark = fgLum > 0.5;
    else dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }

  function initTheme() {
    detectTheme();
    // The preload applies inline body colours on DOMContentLoaded and whenever
    // the host posts theme-change; re-detect right after both.
    window.addEventListener("message", (ev) => {
      if (ev.data && ev.data.type === "theme-change") requestAnimationFrame(detectTheme);
    });
    window.addEventListener("DOMContentLoaded", () => requestAnimationFrame(detectTheme));
    window.addEventListener("load", () => requestAnimationFrame(detectTheme));
    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      if (mq.addEventListener) mq.addEventListener("change", detectTheme);
    }
  }

  /* ------------------------------------------------------------------ */
  /* API                                                                 */
  /* ------------------------------------------------------------------ */

  function hostFetch() {
    return window.sidecar && typeof window.sidecar.fetch === "function" ? window.sidecar.fetch.bind(window.sidecar) : null;
  }

  async function api(path, body, options = {}) {
    const fetchFn = hostFetch();
    if (!fetchFn) {
      const err = new Error("host_not_detected");
      err.code = "host_not_detected";
      throw err;
    }
    const controller = new AbortController();
    let timeout;
    let onAbort;
    // Some host fetch implementations ignore signal. Race the entire response,
    // including JSON decoding, so cancellation and deadlines still release callers.
    const interrupted = new Promise((_, reject) => {
      const cancel = (code) => {
        const err = new Error(code);
        err.code = code;
        reject(err);
        controller.abort();
      };
      onAbort = () => cancel("request_aborted");
      if (options.signal?.aborted) onAbort();
      else {
        options.signal?.addEventListener("abort", onAbort, { once: true });
        const timeoutMs = options.timeoutMs === undefined ? SHORT_REQUEST_TIMEOUT_MS : options.timeoutMs;
        if (timeoutMs > 0) timeout = setTimeout(() => cancel("request_timeout"), timeoutMs);
      }
    });
    const response = async () => {
      if (controller.signal.aborted) return null;
      let res;
      try {
        const requestOptions = { method: "POST", body: JSON.stringify(body || {}), signal: controller.signal };
        if (options.timeoutMs !== undefined) requestOptions.timeoutMs = options.timeoutMs;
        res = await fetchFn(path, requestOptions);
      } catch {
        const err = new Error("network_error");
        err.code = "network_error";
        throw err;
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (!res.ok) {
        const err = new Error(res.status === 401 ? "unauthorized" : (data && data.error) || `http_${res.status}`);
        err.code = err.message;
        err.status = res.status;
        throw err;
      }
      return data;
    };
    try {
      // Promise.race observes late rejections from hosts that cannot cancel work.
      return await Promise.race([interrupted, response()]);
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Formatting                                                          */
  /* ------------------------------------------------------------------ */

  const pad = (n) => String(n).padStart(2, "0");

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  /** HH:MM:SS for today, MM-DD HH:MM otherwise — so old failures don't look current. */
  function fmtWhen(epochSec) {
    if (typeof epochSec !== "number" || !Number.isFinite(epochSec)) return "时间未知";
    const d = new Date(epochSec * 1000);
    const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    return sameDay(d, new Date()) ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms.slice(0, 5)}`;
  }

  function fmtLocal(iso) {
    if (typeof iso !== "string" || !iso) return "未知";
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return "未知";
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtClockShort(iso) {
    if (typeof iso !== "string" || !iso) return "未知";
    const t = Date.parse(iso);
    return Number.isNaN(t) ? "未知" : fmtWhen(t / 1000);
  }

  function fmtElapsed(sec) {
    if (typeof sec !== "number" || !Number.isFinite(sec)) return "未知";
    const s = Math.max(0, Math.round(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
  }

  const STATE_LABELS = Object.freeze({
    queued: "排队中",
    running_no_result: "执行中 · 暂未写入结果",
    running_writing: "执行中 · 结果持续写入",
    finished: "CLI 任务结束",
    finished_partial: "已结束 · 结果自报不完整",
    failed: "失败",
    timeout: "超时结束",
    cancelled: "已取消",
    exited: "进程已退出",
    exited_unconfirmed: "进程已退出 · 最终状态待确认",
    unknown: "未知状态"
  });

  function stateBadgeClass(ds) {
    if (ds === "finished" || ds === "running_writing" || ds === "running_no_result") return "ok";
    if (ds === "failed" || ds === "timeout" || ds === "exited" || ds === "exited_unconfirmed") return "err";
    return "warn";
  }

  function taskDisplayState(task) {
    if (task && task.statusRaw === "running") {
      return task.resultAvailable ? "running_writing" : "running_no_result";
    }
    return task && task.displayState;
  }

  function taskElapsedSeconds(task) {
    if (!task) return null;
    if (typeof task.elapsedSec === "number" && Number.isFinite(task.elapsedSec)) return task.elapsedSec;
    if (task.statusRaw === "running" && typeof task.runStartedAt === "number") {
      return Math.max(0, Date.now() / 1000 - task.runStartedAt);
    }
    return null;
  }

  function outcomeLabel(v) {
    if (v === "pass" || v === "fail") return v.toUpperCase();
    return v === "ok" || v === "partial" || v === "blocked" ? v : "自报状态未知";
  }

  function reasonLabel(reason) {
    const map = {
      risk_ack_required: "需要先确认风险说明",
      invalid_model: "非法模型值（仅支持 Neon / Helium）",
      unknown_field: "包含未知字段，已拒绝",
      invalid_request: "请求格式不正确",
      corrupt: "设置文件损坏，未改动；可点击「恢复默认设置」",
      incompatible_schema: "设置 schemaVersion 不兼容，未迁移",
      EACCES: "没有权限读写设置文件",
      EIO: "读写设置文件失败",
      host_not_detected: "未检测到宿主注入（请从 Antigravity 侧边栏打开本面板）",
      network_error: "网络请求失败",
      request_timeout: "请求超时（服务端操作可能仍在继续，请先刷新状态确认）",
      request_aborted: "请求已取消",
      workspace_required: "未获取到当前工作区，未执行账号重建",
      payload_too_large: "请求体过大",
      invalid_task_id: "任务 ID 格式不正确",
      task_not_found: "未找到该任务",
      agy_not_found: "未找到 agy 命令，请在反重力的插件管理中操作",
      switch_failed: "agy 命令执行失败，请在反重力的插件管理中操作",
      switch_timeout: "agy 命令尚未返回，请稍后刷新状态确认",
      switch_unconfirmed: "命令已执行，但宿主记录的状态没有变化",
      unauthorized: "宿主未提供访问令牌（请从 Antigravity 侧边栏打开本面板，而不是直接访问本地地址）"
    };
    return map[reason] || reason;
  }

  function prepareErrorLabel(code) {
    const map = {
      dir_not_found: "目录不存在（当前会话的工作区文件夹可能已被移动或改名）",
      invalid_dir: "目录路径无效",
      cli_not_found: "未找到 gemini-app-run CLI",
      timeout: "执行超时",
      prepare_failed: "prepare-pool 执行失败",
      confirm_required: "缺少确认参数"
    };
    return map[code] || code || "未知错误";
  }

  /* ------------------------------------------------------------------ */
  /* DOM helpers                                                         */
  /* ------------------------------------------------------------------ */

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "hidden") node.hidden = Boolean(v);
      else node.setAttribute(k, String(v));
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function badge(text, cls) {
    return el("span", { class: `badge ${cls || "neutral"}`, text });
  }

  function toast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2600);
  }

  function setConn(text, cls) {
    els.conn.className = `pill ${cls || "muted"}`;
    els.conn.textContent = text;
  }

  function kvRow(term, valueNodes) {
    const dd = el("dd", { class: "inline" }, Array.isArray(valueNodes) ? valueNodes : [valueNodes]);
    return [el("dt", { text: term }), dd];
  }

  const windows = typeof navigator !== "undefined" && /^(?:Win|Windows)/i.test(navigator.userAgentData?.platform || navigator.platform || "");

  function uriToPath(uri) {
    try {
      if (typeof uri !== "string" || !/^file:\/\//i.test(uri)) return null;
      const u = new URL(uri);
      if (u.protocol !== "file:" || u.search || u.hash || /%2f/i.test(u.pathname)) return null;
      const p = decodeURIComponent(u.pathname);
      if (!p || !p.startsWith("/") || p.includes("\0")) return null;
      if (u.hostname && u.hostname !== "localhost") {
        if (!windows || /%5c/i.test(u.pathname) || !/^\/[^/]+/.test(p)) return null;
        return `\\\\${u.hostname}${p.replaceAll("/", "\\")}`;
      }
      if (windows && /^\/[a-z]:\//i.test(p)) {
        if (/%5c/i.test(u.pathname)) return null;
        return p.slice(1).replaceAll("/", "\\");
      }
      return windows ? null : p;
    } catch {
      return null;
    }
  }

  async function getWorkspacePaths(signal) {
    let timeout;
    let onAbort;
    try {
      if (signal?.aborted || !window.sidecar || typeof window.sidecar.getWorkspaceUris !== "function") return [];
      // The preload resolves this once the host pushes the initial
      // workspace-change message; never let polling hang if that is missing.
      const unavailable = new Promise((resolve) => {
        timeout = setTimeout(() => resolve([]), 700);
        onAbort = () => resolve([]);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const uris = await Promise.race([window.sidecar.getWorkspaceUris(), unavailable]);
      const unique = new Map();
      for (const value of (Array.isArray(uris) ? uris : []).map(uriToPath).filter(Boolean)) {
        const key = windows ? value.replace(/\\+$/, "").toLowerCase() : value;
        if (!unique.has(key)) unique.set(key, value);
      }
      return [...unique.values()];
    } catch {
      return [];
    } finally {
      clearTimeout(timeout);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  function baseName(p) {
    return String(p).split(windows ? /[\\/]/ : "/").filter(Boolean).pop() || p;
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  function renderSettings(s) {
    const st = s.settings || { readable: false, reason: "unknown", settings: null };
    clear(els.settingsError);
    const note = st.readable ? `下次派发使用 ${st.settings.requestedModel}，不影响正在执行的任务。` : "设置读取失败，请在下方设置中恢复。";
    if ($("model-note").textContent !== note) $("model-note").textContent = note;
    if (!st.readable) {
      els.riskDialog.hidden = true;
      $("risk-renew").hidden = true;
      els.settingsError.hidden = false;
      els.settingsError.textContent = `设置未读取（原因：${reasonLabel(st.reason)}）。主会话工具暂停，请先恢复设置。`;
      els.settingsSource.textContent = "";
      els.reset.hidden = false;
      els.toggleHint.disabled = true;
      els.toggleHint.setAttribute("aria-checked", "false");
      els.riskLine.textContent = "风险确认：未知（设置未读取）";
      els.revoke.hidden = true;
      for (const b of els.modelSeg.querySelectorAll("button")) {
        b.setAttribute("aria-checked", "false");
        b.disabled = true;
      }
      return;
    }
    els.settingsSource.textContent = st.source === "default" ? "默认值（尚未保存）" : "已保存";
    els.toggleHint.disabled = false;
    els.toggleHint.setAttribute("aria-checked", st.settings.autoDelegateHint ? "true" : "false");
    for (const b of els.modelSeg.querySelectorAll("button")) {
      b.disabled = false;
      b.setAttribute("aria-checked", b.dataset.model === st.settings.requestedModel ? "true" : "false");
    }
    els.riskLine.textContent = st.riskAcknowledged
      ? `风险确认：已确认于 ${fmtLocal(st.settings.riskAcknowledgedAt)}（说明版本 ${st.settings.riskAcknowledgementVersion}）`
      : st.riskAckOutdated
        ? `风险确认：说明有更新，之前的确认已失效（${st.settings.autoDelegateHint ? "请点上方「查看并确认」" : "重新开启自动委派时需再次确认"}）`
        : "风险确认：未确认（开启自动委派提示前需确认）";
    els.revoke.hidden = !st.riskAcknowledged;
    els.revoke.textContent = "撤回风险确认";
    revokeArmed = false;
    els.reset.hidden = st.source === "default";
    const riskText = (s.riskNotice && s.riskNotice.text) || "";
    if (els.riskText.textContent !== riskText) els.riskText.textContent = riskText;
    // The switch can be on without current consent after an update. Keep the
    // dialog open while the user reads it, and show the prompt outside settings.
    $("risk-renew").hidden = Boolean(st.riskAcknowledged) || !st.settings.autoDelegateHint;
    if (st.riskAcknowledged) els.riskDialog.hidden = true;

    const scope = s.hookScope || { status: "pending-m0", verified: [] };
    if (scope.status !== "verified") {
      els.hookScope.textContent = "Hook 注入范围：待 M0 验证（验证前不向任何会话注入；验证通过后从下一个已验证的 Hook 回调起生效）";
    } else {
      const parts = scope.verified.map((v) =>
        (v.sessionKinds || []).includes("*") ? `${v.surface} · 会话启动 + 按请求去重` : `${v.surface}/${(v.sessionKinds || []).join("+")}`
      );
      els.hookScope.textContent = `Hook 注入范围：${parts.join("、") || "无"}（仅主会话；策略更新后重新提示）`;
    }
  }

  function renderSignals(s, task) {
    const delegation = s.delegation || {};
    const settingEnabled = Boolean(s.settings && s.settings.settings && s.settings.settings.autoDelegateHint);
    const delegationEnabled = delegation.enabled === undefined ? settingEnabled : delegation.enabled;
    if (delegation.confirmationRequired === true) {
      els.delegation.textContent = "自动委派：已开启，等待确认风险说明 · 确认前主会话只读，不写入、不派发";
    } else if (delegationEnabled === true) {
      const model = delegation.requestedModel ? ` · ${delegation.requestedModel}` : "";
      els.delegation.textContent = `自动委派已启用${model} · Gemini 执行与复核，反重力最终验收`;
    } else if (delegationEnabled === false) {
      els.delegation.textContent = "自动委派：未启用";
    } else {
      els.delegation.textContent = "自动委派：状态未知";
    }

    const last = s.hook && s.hook.lastObservation;
    if (delegation.lastInjectionAt || last?.decided === "inject") {
      const at = delegation.lastInjectionAt || (last && last.at);
      const surface = last && last.surface ? ` · ${last.surface}` : "";
      els.hookInjection.textContent = `最近 Hook：提示已送达${at ? ` · ${fmtLocal(at)}` : ""}${surface} · 不代表任务已经派发`;
    } else {
      els.hookInjection.textContent = "最近 Hook：尚无提示送达记录";
    }

    els.waitPolicy.textContent = "无限期等待";
    els.waitPolicy.title = "等待原任务完成，不因耗时或读不到进度而退出；需要确认时请在客户端处理。";

    const displayState = taskDisplayState(task);
    els.taskProgress.textContent = task
      ? (STATE_LABELS[displayState] || "未知状态")
      : "等待任务状态";
    els.taskElapsed.textContent = task ? fmtElapsed(taskElapsedSeconds(task)) : "—";
  }

  function renderTask(task) {
    clear(els.currentTask);
    els.currentMeta.textContent = "";
    els.currentError.hidden = true;
    els.currentError.textContent = "";
    renderSignals(state || {}, task);
    if (!task) {
      els.currentTask.className = "empty";
      els.currentTask.textContent =
        state && state.workspaceScoped
          ? "本会话的工作区暂无任务记录（「当前任务」和「最近任务」按当前会话工作区过滤）"
          : "尚未读取到任务（状态目录中没有任务文件，或读取失败）";
      els.previewLabel.hidden = true;
      els.resultPreview.hidden = true;
      els.reread.hidden = true;
      els.resultPathNote.textContent = "";
      return;
    }
    els.currentTask.className = "";
    const rows = [];

    // Identity + status badges
    const displayState = taskDisplayState(task);
    const statusNodes = [el("span", { class: "id", text: task.taskId || "（无 task_id）" }), badge(STATE_LABELS[displayState] || "未知状态", stateBadgeClass(displayState))];
    if (!task.statusKnown) statusNodes.push(badge(`status=${task.statusRaw ?? "null"}（未知状态）`, "warn"));
    if (task.appStateRaw && task.appStateKnown === false) statusNodes.push(badge(`app_state=${task.appStateRaw}（未知）`, "neutral"));
    if (task.attention) statusNodes.push(badge("需要用户确认", "warn"));
    if (task.retrying) statusNodes.push(badge("已停止 · GeminiDock 续跑/等待续跑", "warn"));
    if (task.sourceFreshness === "stale") statusNodes.push(badge("陈旧 · 显示上次快照", "warn"));
    if (task.sourceFreshness === "read-error") statusNodes.push(badge("读取失败", "err"));
    if (task.pidAlive === false && task.statusRaw === "running") statusNodes.push(badge("PID 已退出", "warn"));
    rows.push(kvRow("任务", statusNodes));

    // Model evidence: requested vs. observed (never "server-confirmed").
    const modelNodes = [`请求 ${task.requestedModel ?? "未知"}`, " · ", `客户端读值 ${task.modelObservedRaw ?? "未知"}`];
    if (task.modelObservedNormalized && task.modelObservedNormalized !== task.modelObservedRaw) modelNodes.push(` → ${task.modelObservedNormalized}`);
    if (task.modelObservedAt) modelNodes.push(` @ ${task.modelObservedAt}`);
    const mismatch = task.requestedModel && task.modelObservedRaw && task.modelObservedNormalized !== task.requestedModel;
    const unrecognized = task.modelObservedRaw && !task.modelObservedNormalized;
    if (mismatch || unrecognized) modelNodes.push(badge(mismatch ? "请求与读值不一致" : "模型名无法识别", "warn"));
    rows.push(kvRow("模型", modelNodes));
    rows.push(kvRow("", el("span", { class: "hint", text: "「客户端读值」是派发前 Gemini 模型选择器的读值，不证明服务端实际执行模型。" })));

    // Timeline
    rows.push(
      kvRow("时间", [
        `排队 ${task.queuedAt != null ? fmtWhen(task.queuedAt) : "未知"} · `,
        `开始 ${task.runStartedAt != null ? fmtWhen(task.runStartedAt) : "未知"} · `,
        `耗时 ${fmtElapsed(taskElapsedSeconds(task))}`,
        task.redispatchCount != null ? ` · 重派 ${task.redispatchCount}` : "",
        task.qualityFollowupCount != null ? ` · 质量追问 ${task.qualityFollowupCount}` : ""
      ])
    );
    if (task.projectBasename) rows.push(kvRow("来源项目", task.projectBasename));

    // Result facts — DONE, self-reported outcome and downgrade flag are separate.
    const resultNodes = [];
    if (!task.resultAvailable && task.resultUnavailableReason === "ENOENT") {
      resultNodes.push(badge("暂无结果文件", "neutral"));
    } else if (!task.resultAvailable) {
      resultNodes.push(badge(`结果文件不可读取（${task.resultUnavailableReason}）`, "warn"));
    } else {
      resultNodes.push(task.doneMarkerObserved ? badge("检测到 DONE", "ok") : badge("未检测到 DONE", "neutral"));
      resultNodes.push(badge(`自报状态 ${outcomeLabel(task.reportedOutcome)}`, task.reportedOutcome === "fail" ? "err" : task.reportedOutcome === "partial" || task.reportedOutcome === "blocked" ? "warn" : "neutral"));
      resultNodes.push(
        task.qualityDowngraded === null ? badge("降级标记 未知", "neutral") : task.qualityDowngraded ? badge("自动自检降级", "warn") : badge("无降级标记", "neutral")
      );
      resultNodes.push(el("span", { class: "hint", text: `${task.resultBytesObserved ?? 0} B · 自报状态为 Gemini 自述，非外部测试/验收结论` }));
    }
    rows.push(kvRow("结果", resultNodes));
    if (task.errorSummary) {
      els.currentError.hidden = false;
      els.currentError.textContent = `错误原因：${task.errorSummary}`;
      rows.push(kvRow("原因", el("span", { text: task.errorSummary })));
      if (/空闲可复用会话|prepare-pool|退出码 13/.test(task.errorSummary)) {
        const slots = task.workspaceIdleSlots;
        const hintText =
          typeof slots === "number" && slots > 0
            ? `这是该任务的失败记录；该工作区现有 ${slots} 个空闲槽位，可重新派发（新任务会生成新 task_id 并显示在这里）。`
            : slots === 0
              ? "该工作区当前没有空闲会话槽位：可点击下方「为当前工作区预建槽位」后再派发。"
              : "该任务因工作区没有空闲会话槽位而失败。可点击下方「为当前工作区预建槽位」（按目录一次）后再派发。";
        rows.push(kvRow("提示", el("span", { class: "hint", text: hintText })));
      }
    }

    els.currentTask.append(el("dl", { class: "kv" }, rows.flat()));
    els.currentMeta.textContent = [
      task.finishedAt ? `结束于 ${task.finishedAt.replace("T", " ")}` : "",
      task.taskUpdatedAt ? `记录更新 ${fmtWhen(task.taskUpdatedAt / 1000)}` : ""
    ].filter(Boolean).join(" · ");

    // Preview (server-limited tail).
    if (task.resultAvailable && task.resultPreview) {
      const maxLines = (state && state.limits && state.limits.resultPreviewMaxLines) || 20;
      els.previewName.textContent = `${task.resultFileName} · 末尾预览`;
      els.previewTruncated.textContent = task.resultPreviewTruncated ? `仅末尾 ≤${maxLines} 行 / ≤8 KB（已截断）` : `仅末尾 ≤${maxLines} 行 / ≤8 KB`;
      els.previewLabel.hidden = false;
      els.resultPreview.textContent = task.resultPreview;
      els.resultPreview.hidden = false;
      els.resultPathNote.textContent = `完整结果位于项目「${task.projectBasename ?? "?"}」的 .gemini-task/${task.taskId}/ 下，请用本地编辑器打开。`;
    } else {
      els.previewLabel.hidden = true;
      els.resultPreview.hidden = true;
      els.resultPathNote.textContent = "";
    }
    els.reread.hidden = false;
  }

  function renderEnv(s) {
    const p = s.pool || {};
    const acc = s.account || {};
    if (acc.alias) {
      els.accountLine.textContent = `Gemini.app 账号：${acc.alias}${acc.changed ? `（上次记录 ${acc.previousAlias}，检测到切换，下一条消息时自动清理旧槽位并重建）` : acc.previousAlias ? `（上次记录 ${acc.previousAlias}）` : ""}`;
    } else {
      els.accountLine.textContent = "Gemini.app 账号：未知（未读取到 account_config；换号检测跳过）";
    }
    els.poolLine.textContent = `会话池：登记槽位 ${p.poolRegistered ?? "未知"} · 占用 ${p.poolBusy ?? "未知"} · 保留中 ${p.poolReserved ?? "未知"} · 可候选数量未知（未调用 AX 验证）`;
    els.mcpLine.textContent = `GeminiDock MCP：${s.geminiDockMcp ? s.geminiDockMcp.note : "未知"}`;
    const last = s.hook && s.hook.lastObservation;
    if (last) {
      const kindLabel = last.event === "PreInvocation" ? "请求提醒" : "会话启动";
      const modelLabel = last.modelName ? ` · 模型 ${last.modelName}` : "";
      const delivery = last.decided === "inject" ? "提示已送达" : `未送达（${last.reason}）`;
      els.hookLast.textContent = `Hook 观察：最近一次 ${fmtLocal(last.at)} · ${kindLabel} · 宿主 ${last.surface} · 会话 ${last.kind}${last.subagent ? " · 子代理" : ""}${modelLabel} · ${delivery} · 不代表任务已经派发`;
    } else {
      els.hookLast.textContent = "Hook 观察：尚无记录（启用插件并新开会话后出现）";
    }
    const d = s.lastDiagnostic;
    els.diagTime.textContent = d ? `上次手动诊断 ${fmtClockShort(d.observedAt)}` : "尚未运行诊断";
    clear(els.diagList);
    if (d && Array.isArray(d.items) && d.items.length) {
      for (const item of d.items) {
        const cls = item.status === "ok" ? "ok" : item.status === "warn" ? "warn" : "err";
        const children = [
          el("div", { class: "head" }, [
            el("span", { class: "label", text: item.label }),
            badge(item.status === "ok" ? "正常" : item.status === "warn" ? "注意" : "失败", cls),
            el("span", { class: "ms", text: `${item.elapsedMs} ms` })
          ]),
          el("div", { class: "summary", text: item.summary || "" })
        ];
        for (const sfx of Array.isArray(item.sideEffects) ? item.sideEffects : []) {
          children.push(el("div", { class: "side", text: `副作用：${sfx}` }));
        }
        if (item.details && Array.isArray(item.details.permissions)) {
          for (const perm of item.details.permissions) {
            children.push(
              el("div", {
                class: "detail",
                text: `${perm.label}: ${perm.exists ? perm.mode : "不存在"}（建议 ${perm.recommended}${perm.hardened === false ? " · 未加固" : ""}${perm.ownedByCurrentUser === false ? " · 非当前用户所有" : ""}）`
              })
            );
          }
          if (item.details.identity) {
            children.push(el("div", { class: "detail", text: `sidecar 身份：uid=${item.details.identity.uid} user=${item.details.identity.user ?? "?"}` }));
          }
        }
        els.diagList.append(el("li", { class: "diag-item" }, children));
      }
      els.diagList.hidden = false;
    } else {
      els.diagList.hidden = true;
    }
  }

  function renderRecent(tasks) {
    clear(els.recentList);
    const list = Array.isArray(tasks) ? tasks : [];
    const scoped = state && state.workspaceScoped;
    els.recentMeta.textContent = list.length
      ? `${scoped ? "本工作区 · " : ""}最近 ${list.length} 条 · 点击查看`
      : scoped
        ? "本工作区暂无其他任务"
        : "";
    if (state && state.scanLimited) {
      els.recentMeta.textContent += `${els.recentMeta.textContent ? " · " : ""}任务扫描已截断，部分记录可能未显示`;
    }
    if (list.length === 0) {
      els.recentList.append(el("li", { class: "empty", text: scoped ? "本工作区暂无其他任务" : "暂无其他任务" }));
      return;
    }
    for (const t of list) {
      const what = t.errorSummary ? t.errorSummary : t.requestedModel ? `请求模型 ${t.requestedModel}` : "";
      const li = el(
        "li",
        { class: "recent-item clickable", title: t.errorSummary || t.taskId },
        [
          el("span", { class: "line1" }, [
            el("span", { class: "id", text: t.taskId || "?" }),
            badge(STATE_LABELS[taskDisplayState(t)] || `未知（${t.statusRaw ?? "?"}）`, stateBadgeClass(taskDisplayState(t))),
            el("span", { class: "when", text: `${fmtWhen(t.queuedAt)} · ${fmtElapsed(taskElapsedSeconds(t))}` })
          ]),
          el("span", { class: "what", text: what }),
        ]
      );
      li.addEventListener("click", () => inspect(t.taskId));
      els.recentList.append(li);
    }
  }

  const usageRange = $("usage-range");
  const quotaNames = { "gemini-5h": "Gemini · 5 小时", "gemini-weekly": "Gemini · 本周", "3p-5h": "其他模型 · 5 小时", "3p-weekly": "其他模型 · 本周" };
  const asNumber = n => Number.isFinite(n) ? n.toLocaleString("zh-CN") : "—";
  const percent = v => Number.isFinite(v) ? `${(v * 100).toFixed(2)}%` : "—";
  const timeLabel = t => new Date(t).toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  let selectedRequest = null;
  let renderedUsage = "";
  let optionsKey = "";
  let lastUsage;
  let quotaRun = 0;

  function points(value) {
    if (!Number.isFinite(value)) return "—";
    if (value > 0 && value < 0.001) return "<0.001";
    return value.toLocaleString("zh-CN", { maximumFractionDigits: 3 });
  }

  function renderUsage(usage) {
    lastUsage = usage;
    const requests = usage?.requests || [];
    const scope = usage?.scope === "latest" ? "本机最近会话" : "当前会话";
    const options = JSON.stringify([scope, requests.map(t => t.startedAt)]);
    if (optionsKey !== options) {
      optionsKey = options;
      clear(usageRange);
      requests.forEach((t, i) => usageRange.append(el("option", { value: String(t.startedAt),
        text: `${i === 0 ? "最新 · " : ""}${timeLabel(t.startedAt)}` })));
      usageRange.hidden = !requests.length;
      $("usage-scope").textContent = scope;
    }
    const turn = requests.find(t => t.startedAt === selectedRequest) || requests[0];
    if (!turn || turn === requests[0]) selectedRequest = null;
    const key = JSON.stringify([turn, usage?.reason]);
    if (renderedUsage === key) return;
    renderedUsage = key;
    const body = $("usage-body");
    const detail = $("usage-detail");
    clear(body);
    clear(detail);
    $("usage-more").hidden = !turn;
    body.className = turn ? "" : "empty";
    if (!turn) {
      body.append(el("p", { text: usage?.reason === "unavailable" ? "用量记录暂时无法读取。" : "暂无请求记录。可先查余额，开启委派后按请求记录用量。" }));
      return;
    }
    usageRange.value = String(turn.startedAt);
    const phase = turn.finishedAt ? "已结束" : turn.waiting ? "等待客户端" : "尚未结束";
    body.append(el("p", { class:"usage-model", text: `${phase} · ${turn.models.join(" / ") || "模型未知"}${turn.partial ? " · 记录不完整" : ""}` }));
    const stats = el("dl", {class:"usage-counts"});
    for (const [label, n] of [["主模型生成",turn.generations], ["派发",turn.dispatches], ["状态查询",turn.statusQueries], ["拦截",turn.blockedCount]]) {
      stats.append(el("div",{},[el("dt",{text:label}),el("dd",{text:asNumber(n)})]));
    }
    body.append(stats);
    const table = el("table", {class:"quota-table", "aria-label":"请求开始与结束时的账户剩余额度"});
    const headings = ["额度窗口", "开始剩余", "结束剩余", "消耗¹"];
    table.append(el("thead",{},el("tr",{},headings.map(text => el("th", {scope:"col",text})))));
    const rows = el("tbody");
    const notes = new Set();
    let windows = 0;
    for (const [bucket, label] of Object.entries(quotaNames)) {
      const before = turn.before?.values?.[bucket];
      const after = turn.after?.values?.[bucket];
      if (!before && !after) continue;
      windows++;
      const used = turn.quotaUsedPoints?.[bucket];
      if (!Number.isFinite(used)) {
        if (!turn.finishedAt) notes.add("结束后计算");
        else if (!before || !after) notes.add("缺少样本");
        else if (!before.reset || !after.reset) notes.add("重置时间未知");
        else if (before.reset !== after.reset || before.reset <= turn.after.at) notes.add("窗口变化");
        else notes.add("样本不可比");
      }
      rows.append(el("tr",{},[el("th",{scope:"row",text:label}),el("td",{text:percent(before?.remaining)}),
        el("td",{text:percent(after?.remaining)}), el("td",{text:points(used)})]));
    }
    if (windows) {
      table.append(rows); body.append(table);
      body.append(el("p", { class:"hint", text:`¹ 单位：百分点${notes.size ? "。—：" + [...notes].join("、") : ""}` }));
    } else body.append(el("p", {class:"hint",text:"暂无可比额度样本，未计为零。"}));
    const items = [ ["追问",turn.followups], ["本地等待",turn.waiters], ["只读",turn.reads], ["直接实作",turn.directWork],
      ["原生子代理",turn.nativeAgents], ["定时或进度操作",turn.schedules], ["输入 Token",turn.tokens?.input_tokens],
      ["输出 Token",turn.tokens?.output_tokens], ["缓存读取 Token",turn.tokens?.cache_read_tokens] ];
    detail.append(el("dl", { class:"usage-lines" }, items.flatMap(([label,n])=>[el("dt",{text:label}),el("dd",{text:asNumber(n)})])));
    detail.append(el("p",{class:"hint",text:`${turn.tokensPartial ? "Token 样本不完整。" : ""}Token 按宿主原始计数分列，未记录的项目显示 —，不换算额度。`}));
    if (turn.taskIds.length) detail.append(el("p",{class:"hint",text:`关联任务：${turn.taskIds.join("、")}（按请求合并）`}));
    for (const [label,sample] of [["开始采样",turn.before],["结束采样",turn.after]]) {
      if (sample?.at) detail.append(el("p",{class:"hint",text:`${label}：${timeLabel(sample.at)}`}));
    }
  }

  usageRange.addEventListener("change", () => {
    selectedRequest = Number(usageRange.value);
    renderUsage(lastUsage);
  });

  $("btn-quota").addEventListener("click", async () => {
    const button = $("btn-quota");
    const live = $("quota-live");
    const generation = ++quotaRun;
    button.disabled = true;
    live.hidden = false;
    live.textContent = "正在查询官方账户额度…";
    try {
      const { balance } = await api("/api/quota", {}, {timeoutMs:0});
      if (generation !== quotaRun) return;
      if (!balance) {
        live.textContent = "未取得账户额度，请检查 agy 登录状态。";
        return;
      }
      live.textContent = `当前剩余 · ${timeLabel(balance.at)}`;
      for (const [bucket, label] of Object.entries(quotaNames)) {
        const value = balance.values?.[bucket];
        if (value) live.append(el("div", {class:"row"},[el("span",{text:label}),el("strong",{text:percent(value.remaining)})]));
      }
    } catch {
      if (generation === quotaRun) live.textContent = "查询失败，已保留请求记录。";
    } finally {
      if (generation === quotaRun) button.disabled = false;
    }
  });

  function render(s) {
    state = s;
    renderUsage(s.usage);
    setConn("当前连接正常", "ok");
    renderPlugin(s.plugin?.enabled === false);
    renderSettings(s);
    renderTask(s.currentTask);
    renderEnv(s);
    renderRecent(s.recentTasks);
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  async function inspect(taskId) {
    if (!taskId) return;
    const generation = workspaceGeneration;
    try {
      const res = await api("/api/tasks/inspect", { taskId });
      if (generation !== workspaceGeneration) return;
      renderTask(res.task);
      els.currentMeta.textContent = [`手动读取 · ${res.task.taskId}`, els.currentMeta.textContent].filter(Boolean).join(" · ");
    } catch (e) {
      if (generation === workspaceGeneration) toast(`读取失败：${reasonLabel(e.code)}`);
    }
  }

  async function saveSettings(patch, successText) {
    if (savingSettings) return;
    savingSettings = true;
    for (const b of els.modelSeg.querySelectorAll("button")) b.disabled = true;
    try {
      const res = await api("/api/settings", patch);
      settingsRevision++;
      if (state) {
        state.settings = res.settings;
        state.hookScope = res.hookScope;
        const saved = res.settings.settings;
        state.delegation = { ...state.delegation, enabled: saved.autoDelegateHint, requestedModel: saved.requestedModel,
          confirmationRequired: saved.autoDelegateHint && !res.settings.riskAcknowledged };
        renderSignals(state, state.currentTask);
      }
      if (successText) toast(successText);
    } catch (e) {
      toast(`保存失败：${reasonLabel(e.code)}`);
    } finally {
      savingSettings = false;
      if (state) renderSettings(state);
    }
  }

  els.toggleHint.addEventListener("click", () => {
    if (!state || !state.settings || !state.settings.readable || savingSettings) return;
    const on = state.settings.settings.autoDelegateHint;
    if (on) {
      saveSettings({ autoDelegateHint: false }, "已关闭自动委派提示（已解除主会话门禁，保留手动 MCP）");
      return;
    }
    if (state.settings.riskAcknowledged) {
      saveSettings({ autoDelegateHint: true }, "已开启自动委派提示（从下一个已验证的 Hook 回调起生效）");
      return;
    }
    els.riskDialog.hidden = false;
  });

  // The dialog sits inside the collapsed settings card, so open that first.
  $("btn-renew").addEventListener("click", () => {
    $("card-settings").open = true;
    els.riskDialog.hidden = false;
    els.riskDialog.scrollIntoView?.({ block: "nearest" });
  });

  els.riskCancel.addEventListener("click", () => {
    els.riskDialog.hidden = true;
  });

  els.riskConfirm.addEventListener("click", () => {
    els.riskDialog.hidden = true;
    saveSettings({ autoDelegateHint: true, acknowledgeRisk: true }, "已确认风险说明并开启自动委派提示（从下一个已验证的 Hook 回调起生效）");
  });

  els.modelSeg.addEventListener("click", (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest("button[data-model]") : null;
    if (!btn || !state || !state.settings || !state.settings.readable) return;
    saveSettings({ requestedModel: btn.dataset.model }, `默认请求模型已设为 ${btn.dataset.model}`);
  });

  els.revoke.addEventListener("click", () => {
    if (!revokeArmed) {
      revokeArmed = true;
      els.revoke.textContent = "再次点击确认撤回（将同时关闭提示）";
      return;
    }
    saveSettings({ revokeRiskAcknowledgement: true }, "已撤回风险确认并关闭自动委派提示");
  });

  els.reset.addEventListener("click", () => {
    saveSettings({ resetToDefaults: true }, "已恢复默认设置（提示关闭、Neon、未确认风险）");
  });

  els.reread.addEventListener("click", () => {
    const id = state && state.currentTask && state.currentTask.taskId;
    inspect(id);
  });

  function actionIsCurrent(run) {
    return activeActionController === run.controller && run.workspaceGeneration === actionWorkspaceGeneration && run.generation === actionRunGeneration;
  }

  function beginWait(button, stopButton, progress, label) {
    if (actionBusy) return null;
    actionBusy = true;
    actionRunGeneration += 1;
    const run = {
      controller: new AbortController(),
      generation: actionRunGeneration,
      workspaceGeneration: actionWorkspaceGeneration,
      button,
      stopButton,
      progress,
      label,
      stopped: false
    };
    activeActionController = run.controller;
    waitSeconds = 0;
    button.disabled = true;
    button.textContent = `${label}中…`;
    stopButton.hidden = false;
    progress.hidden = false;
    progress.textContent = "已等待 00:00 · 持续等待，直到完成或手动停止";
    waitTimer = setInterval(() => {
      if (activeActionController !== run.controller) return;
      waitSeconds += 1;
      progress.textContent = `已等待 ${fmtElapsed(waitSeconds)} · 持续等待，直到完成或手动停止`;
    }, WAIT_TICK_MS);
    return run;
  }

  function finishWait(run) {
    if (!run || activeActionController !== run.controller) return;
    clearInterval(waitTimer);
    waitTimer = null;
    activeActionController = null;
    actionBusy = false;
    run.button.disabled = false;
    run.button.textContent = run.label === "诊断" ? "运行诊断" : run.label === "预建" ? "预建槽位" : "检测并重建";
    run.stopButton.hidden = true;
    if (run.stopped) {
      run.progress.hidden = false;
      run.progress.textContent = "已停止面板等待 · 后台操作可能仍在继续 · 可刷新状态确认";
    } else {
      run.progress.hidden = true;
    }
  }

  function stopActiveWait() {
    if (!activeActionController) return;
    const run = activeActionController.__run;
    if (run) run.stopped = true;
    actionRunGeneration += 1;
    activeActionController.abort();
    if (run) finishWait(run);
  }

  function registerRun(run) {
    if (run) run.controller.__run = run;
    return run;
  }

  els.stopDiag.addEventListener("click", stopActiveWait);
  els.stopPrepare.addEventListener("click", stopActiveWait);
  els.stopAccount.addEventListener("click", stopActiveWait);

  els.diag.addEventListener("click", async () => {
    const run = registerRun(beginWait(els.diag, els.stopDiag, els.diagProgress, "诊断"));
    if (!run) return;
    try {
      const res = await api("/api/health-check", {}, { signal: run.controller.signal, timeoutMs: 0 });
      if (!actionIsCurrent(run)) return;
      if (state) state.lastDiagnostic = res;
      if (state) renderEnv(state);
    } catch (e) {
      if (actionIsCurrent(run) && e.code !== "request_aborted") toast(`诊断失败：${reasonLabel(e.code)}`);
    } finally {
      finishWait(run);
    }
  });

  els.prepare.addEventListener("click", async () => {
    const run = registerRun(beginWait(els.prepare, els.stopPrepare, els.prepareProgress, "预建"));
    if (!run) return;
    const results = [];
    try {
      const paths = await getWorkspacePaths(run.controller.signal);
      if (!actionIsCurrent(run)) return;
      if (paths.length === 0) {
        toast("未获取到当前对话的工作区目录（请从 Antigravity 会话中的面板打开后重试）");
        return;
      }
      for (const dir of paths) {
        try {
          const res = await api("/api/prepare-pool", { dir, confirm: true }, { signal: run.controller.signal, timeoutMs: 0 });
          results.push({ dir, ...res });
        } catch (e) {
          if (e.code === "request_aborted") return;
          results.push({ dir, ok: false, error: e.code });
        }
        if (!actionIsCurrent(run)) return;
      }
      els.prepareResult.hidden = false;
      els.prepareResult.className = `notice ${results.every((r) => r.ok) ? "info" : "error"}`;
      els.prepareResult.textContent = results
        .map((r) => {
          const name = baseName(r.dir);
          if (r.ok) return `${name}：槽位已就绪（${r.elapsedMs} ms）${r.summary ? " · " + r.summary.split("\n").filter(Boolean).pop() : ""}`;
          return `${name}：预建失败（${prepareErrorLabel(r.error || r.exitCode)}）${r.summary ? " · " + r.summary : ""}`;
        })
        .join("\n");
    } finally {
      finishWait(run);
    }
  });

  els.account.addEventListener("click", async () => {
    const run = registerRun(beginWait(els.account, els.stopAccount, els.accountProgress, "账号同步"));
    if (!run) return;
    try {
      const workspaces = await getWorkspacePaths(run.controller.signal);
      if (!actionIsCurrent(run)) return;
      if (workspaces.length === 0) {
        toast("未获取到当前对话的工作区目录，未执行账号重建（请从 Antigravity 会话中的面板打开后重试）");
        return;
      }
      const res = await api("/api/account/sync", { workspaces, rebuild: true }, { signal: run.controller.signal, timeoutMs: 0 });
      if (!actionIsCurrent(run)) return;
      els.accountResult.hidden = false;
      const lines = [];
      if (res.ok === false) lines.push(`同步失败（${reasonLabel(res.error || "unknown")}）`);
      lines.push(
        `账号：${res.alias ?? "未知"}${
          res.changed ? `（检测到由 ${res.previousAlias} 切换）` : res.previousAlias ? `（上次 ${res.previousAlias}，未变化）` : "（首次记录）"
        }`
      );
      const pr = res.poolReset || {};
      const resetFailed = Boolean(pr.reason && pr.reason !== "no_pool");
      if (pr.reset) lines.push(`旧槽位：已备份并清理 ${pr.removed} 个空闲槽位（保留忙碌 ${pr.kept} 个）`);
      else if (pr.reason === "no_pool") lines.push("旧槽位：当前没有会话池文件");
      else if (resetFailed) lines.push(`旧槽位：清理失败（${reasonLabel(pr.reason)}）`);
      else if (!res.poolReset) lines.push("旧槽位：未返回清理结果");
      else lines.push("旧槽位：无需清理");
      const p = res.prepared;
      if (!p) lines.push(res.ok === false || resetFailed ? "槽位：未执行重建" : "槽位：未返回重建结果");
      else if (p.needed === false) lines.push(`槽位：${p.summary || "当前工作区已有空闲槽位，无需重建"}`);
      else if (p.ok) lines.push(`槽位：已重建（${p.elapsedMs} ms）${p.summary ? " · " + String(p.summary).split("\n").filter(Boolean).pop() : ""}`);
      else lines.push(`槽位：重建失败（${prepareErrorLabel(p.error || p.exitCode)}）${p.summary ? " · " + p.summary : ""}`);
      els.accountResult.className = `notice ${res.ok === false || resetFailed || (p && p.ok === false) ? "error" : "info"}`;
      els.accountResult.textContent = lines.join("\n");
      requestPoll();
    } catch (e) {
      if (actionIsCurrent(run) && e.code !== "request_aborted") toast(`检测失败：${reasonLabel(e.code)}`);
    } finally {
      finishWait(run);
    }
  });

  // Master switch. The panel can only turn the plugin off: once the host unloads
  // it, this sidecar is gone and re-enabling happens in Antigravity itself.
  const PLUGIN_OFF_TEXT = "插件已关闭，设置和任务记录已保留。已打开的会话可能仍带旧提示，建议新开会话。";
  const PLUGIN_ENABLE_TEXT = "\n重新启用：在反重力的插件管理中打开，或在终端运行 agy plugin enable geminidock-panel";

  function renderPlugin(off, message = PLUGIN_OFF_TEXT) {
    const wasOff = pluginOff;
    pluginOff = off;
    const toggle = $("toggle-plugin");
    toggle.setAttribute("aria-checked", off ? "false" : "true");
    toggle.disabled = off || pluginSwitching;
    $("plugin-off").hidden = !off;
    // Nothing below the switch can work without the sidecar. Refresh stays usable in the header.
    $("panel-body").inert = off;
    if (off) {
      $("plugin-dialog").hidden = true;
      $("plugin-note").textContent = "面板已停止自动刷新。";
      $("plugin-off").textContent = message + PLUGIN_ENABLE_TEXT;
      setConn("插件已停用或断开", "muted");
      stopPoll();
    } else {
      $("plugin-note").textContent = pluginSwitching ? "正在关闭…" : "已启用。关闭后整个插件停止加载。";
      if (wasOff) startPoll();
    }
  }

  $("toggle-plugin").addEventListener("click", () => {
    if (pluginOff || pluginSwitching) return;
    if (actionBusy) {
      toast("有操作正在进行，请等它完成后再关闭插件");
      return;
    }
    $("plugin-dialog").hidden = false;
  });

  $("btn-plugin-cancel").addEventListener("click", () => {
    $("plugin-dialog").hidden = true;
  });

  $("btn-plugin-confirm").addEventListener("click", async () => {
    if (pluginOff || pluginSwitching) return;
    if (actionBusy) {
      toast("有操作正在进行，请等它完成后再关闭插件");
      return;
    }
    pluginSwitching = true;
    $("plugin-dialog").hidden = true;
    renderPlugin(false);
    let off = false;
    let message;
    try {
      const res = await api("/api/plugin/disable", { confirm: true }, { timeoutMs: 0 });
      off = res?.ok === true || res?.enabled === false;
      if (!off) toast(`关闭失败：${reasonLabel(res?.error || "switch_unconfirmed")}`);
    } catch (e) {
      // The host may stop the sidecar before its reply arrives.
      if (e.code === "network_error") {
        off = true;
        message = "面板连接已断开，插件可能已关闭，但未收到确认。请在反重力的插件管理中核实，或点「刷新状态」重试。";
      } else toast(`关闭失败：${reasonLabel(e.code)}`);
    } finally {
      pluginSwitching = false;
      if (off) {
        // Drop any poll that started before the switch.
        workspaceGeneration += 1;
        inFlightController?.abort();
        if (!pluginOff) renderPlugin(true, message);
      } else renderPlugin(pluginOff);
    }
  });

  els.refresh.addEventListener("click", () => {
    workspaceGeneration += 1;
    inFlightController?.abort();
    requestPoll();
  });

  /* ------------------------------------------------------------------ */
  /* Polling                                                             */
  /* ------------------------------------------------------------------ */

  async function poll() {
    if (inFlight || document.hidden) return;
    if (!hostFetch()) {
      setConn("不可用 · 未检测到宿主注入，请从 Antigravity 侧边栏打开", "err");
      return;
    }
    inFlight = true;
    const generation = workspaceGeneration;
    const controller = new AbortController();
    inFlightController = controller;
    try {
      const workspaces = await getWorkspacePaths(controller.signal);
      if (generation !== workspaceGeneration || controller.signal.aborted) return;
      const revision = settingsRevision;
      const id = window.sidecar?.conversationId;
      const query = { workspaces };
      if (typeof id === "string" && id) query.conversationId = id;
      const snapshot = await api("/api/state", query, { signal: controller.signal, timeoutMs: SHORT_REQUEST_TIMEOUT_MS });
      if (generation === workspaceGeneration && !controller.signal.aborted && revision === settingsRevision && !savingSettings) render(snapshot);
    } catch (e) {
      if (!controller.signal.aborted) setConn(`请求失败：${reasonLabel(e.code)}`, "err");
    } finally {
      if (inFlightController === controller) inFlightController = null;
      inFlight = false;
      if (pollAgain) {
        pollAgain = false;
        requestPoll();
      }
    }
  }

  function requestPoll() {
    if (document.hidden) return;
    if (inFlight) pollAgain = true;
    else void poll();
  }

  function startPoll() {
    stopPoll();
    if (document.hidden || pluginOff) return;
    requestPoll();
    pollTimer = setInterval(() => void poll(), POLL_MS);
  }

  function stopPoll() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPoll();
      pollAgain = false;
      workspaceGeneration += 1;
      inFlightController?.abort();
    } else startPoll();
  });

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === "function") {
    window.sidecar.onWorkspaceChange(() => {
      workspaceGeneration += 1;
      stopActiveWait();
      actionWorkspaceGeneration += 1;
      inFlightController?.abort();
      state = null;
      quotaRun++;
      $("btn-quota").disabled = false;
      $("quota-live").hidden = true;
      selectedRequest = null;
      renderUsage(null);
      renderTask(null);
      renderRecent([]);
      els.prepareResult.hidden = true;
      els.accountResult.hidden = true;
      requestPoll();
    });
  }

  initTheme();
  startPoll();
})();
