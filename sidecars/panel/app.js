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
    currentTask: $("current-task"),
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
    diagList: $("diag-list"),
    prepare: $("btn-prepare"),
    prepareResult: $("prepare-result"),
    account: $("btn-account"),
    accountResult: $("account-result"),
    recentMeta: $("recent-meta"),
    recentList: $("recent-list"),
    toast: $("toast")
  };

  let state = null;
  let pollTimer = null;
  let inFlight = false;
  let actionBusy = false;
  let revokeArmed = false;
  let toastTimer = null;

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

  async function api(path, body) {
    const fetchFn = hostFetch();
    if (!fetchFn) {
      const err = new Error("host_not_detected");
      err.code = "host_not_detected";
      throw err;
    }
    let res;
    try {
      res = await fetchFn(path, { method: "POST", body: JSON.stringify(body || {}) });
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
      if (res.status === 401) {
        const err = new Error("unauthorized");
        err.code = "unauthorized";
        err.status = 401;
        throw err;
      }
      const err = new Error((data && data.error) || `http_${res.status}`);
      err.code = err.message;
      err.status = res.status;
      throw err;
    }
    return data;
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
    exited_unconfirmed: "进程已退出 · 最终状态待确认",
    unknown: "未知状态"
  });

  function stateBadgeClass(ds) {
    if (ds === "finished" || ds === "running_writing" || ds === "running_no_result") return "ok";
    if (ds === "failed" || ds === "timeout" || ds === "exited_unconfirmed") return "err";
    return "warn";
  }

  function outcomeLabel(v) {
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
      payload_too_large: "请求体过大",
      invalid_task_id: "任务 ID 格式不正确",
      task_not_found: "未找到该任务",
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

  function uriToPath(uri) {
    try {
      if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
      const u = new URL(uri);
      if (u.hostname && u.hostname !== "localhost") return null;
      const p = decodeURIComponent(u.pathname);
      return p && p.startsWith("/") ? p : null;
    } catch {
      return null;
    }
  }

  async function getWorkspacePaths() {
    try {
      if (!window.sidecar || typeof window.sidecar.getWorkspaceUris !== "function") return [];
      // The preload resolves this once the host pushes the initial
      // workspace-change message; never let polling hang if that is missing.
      const uris = await Promise.race([
        window.sidecar.getWorkspaceUris(),
        new Promise((resolve) => setTimeout(() => resolve([]), 700))
      ]);
      return [...new Set((Array.isArray(uris) ? uris : []).map(uriToPath).filter(Boolean))];
    } catch {
      return [];
    }
  }

  function baseName(p) {
    return String(p).split("/").filter(Boolean).pop() || p;
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  function renderSettings(s) {
    const st = s.settings || { readable: false, reason: "unknown", settings: null };
    clear(els.settingsError);
    if (!st.readable) {
      els.settingsError.hidden = false;
      els.settingsError.textContent = `设置未读取（原因：${reasonLabel(st.reason)}）。Hook 不会注入委派提示；这不影响你手动调用 GeminiDock。`;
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
      : "风险确认：未确认（开启自动委派提示前需确认）";
    els.revoke.hidden = !st.riskAcknowledged;
    els.revoke.textContent = "撤回风险确认";
    revokeArmed = false;
    els.reset.hidden = st.source === "default";
    els.riskText.textContent = (s.riskNotice && s.riskNotice.text) || "";
    els.riskDialog.hidden = true;

    const scope = s.hookScope || { status: "pending-m0", verified: [] };
    if (scope.status !== "verified") {
      els.hookScope.textContent = "Hook 注入范围：待 M0 验证（验证前不向任何会话注入；开启后仅对新会话生效，已存在会话不追溯）";
    } else {
      const parts = scope.verified.map((v) =>
        (v.sessionKinds || []).includes("*") ? `${v.surface} · 会话启动 + 每轮提醒` : `${v.surface}/${(v.sessionKinds || []).join("+")}`
      );
      els.hookScope.textContent = `Hook 注入范围：${parts.join("、") || "无"}（启动提示对新会话生效；每轮提醒对已存在会话从下一条消息起生效）`;
    }
  }

  function renderTask(task) {
    clear(els.currentTask);
    els.currentMeta.textContent = "";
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
    const statusNodes = [el("span", { class: "id", text: task.taskId || "（无 task_id）" }), badge(STATE_LABELS[task.displayState] || "未知状态", stateBadgeClass(task.displayState))];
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
        `耗时 ${fmtElapsed(task.elapsedSec ?? (task.runStartedAt ? Date.now() / 1000 - task.runStartedAt : null))}`,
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
      resultNodes.push(badge(`自报状态 ${outcomeLabel(task.reportedOutcome)}`, task.reportedOutcome === "partial" || task.reportedOutcome === "blocked" ? "warn" : "neutral"));
      resultNodes.push(
        task.qualityDowngraded === null ? badge("降级标记 未知", "neutral") : task.qualityDowngraded ? badge("自动自检降级", "warn") : badge("无降级标记", "neutral")
      );
      resultNodes.push(el("span", { class: "hint", text: `${task.resultBytesObserved ?? 0} B · 自报状态为 Gemini 自述，非外部测试/验收结论` }));
    }
    rows.push(kvRow("结果", resultNodes));
    if (task.errorSummary) {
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
    els.currentMeta.textContent = task.taskUpdatedAt
      ? `记录更新 ${fmtWhen(task.taskUpdatedAt / 1000)}`
      : task.finishedAt
        ? `结束于 ${task.finishedAt.replace("T", " ")}`
        : "";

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
      const kindLabel = last.event === "PreInvocation" ? "每轮提醒" : "会话启动";
      const modelLabel = last.modelName ? ` · 模型 ${last.modelName}` : "";
      const decision = last.decided === "inject" ? "已注入" : `未注入（${last.reason}）`;
      els.hookLast.textContent = `Hook 观察：最近一次 ${fmtLocal(last.at)} · ${kindLabel} · 宿主 ${last.surface} · 会话 ${last.kind}${last.subagent ? " · 子代理" : ""}${modelLabel} · ${decision}`;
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
            badge(STATE_LABELS[t.displayState] || `未知（${t.statusRaw ?? "?"}）`, stateBadgeClass(t.displayState)),
            el("span", { class: "when", text: `${fmtWhen(t.queuedAt)} · ${fmtElapsed(t.elapsedSec)}` })
          ]),
          el("span", { class: "what", text: what }),
        ]
      );
      li.addEventListener("click", () => inspect(t.taskId));
      els.recentList.append(li);
    }
  }

  function render(s) {
    state = s;
    setConn("当前连接正常", "ok");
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
    try {
      const res = await api("/api/tasks/inspect", { taskId });
      renderTask(res.task);
      els.currentMeta.textContent = `手动读取 · ${res.task.taskId}`;
    } catch (e) {
      toast(`读取失败：${reasonLabel(e.code)}`);
    }
  }

  async function saveSettings(patch, successText) {
    if (actionBusy) return;
    actionBusy = true;
    try {
      const res = await api("/api/settings", patch);
      if (state) {
        state.settings = res.settings;
        state.hookScope = res.hookScope;
      }
      renderSettings(state || { settings: res.settings, hookScope: res.hookScope });
      if (successText) toast(successText);
    } catch (e) {
      toast(`保存失败：${reasonLabel(e.code)}`);
      renderSettings(state || {});
    } finally {
      actionBusy = false;
    }
  }

  els.toggleHint.addEventListener("click", () => {
    if (!state || !state.settings || !state.settings.readable || actionBusy) return;
    const on = state.settings.settings.autoDelegateHint;
    if (on) {
      saveSettings({ autoDelegateHint: false }, "已关闭自动委派提示（仅停止注入提示，不影响手动调用 MCP）");
      return;
    }
    if (state.settings.riskAcknowledged) {
      saveSettings({ autoDelegateHint: true }, "已开启自动委派提示（仅对新会话生效）");
      return;
    }
    els.riskDialog.hidden = false;
  });

  els.riskCancel.addEventListener("click", () => {
    els.riskDialog.hidden = true;
  });

  els.riskConfirm.addEventListener("click", () => {
    els.riskDialog.hidden = true;
    saveSettings({ autoDelegateHint: true, acknowledgeRisk: true }, "已确认风险说明并开启自动委派提示（仅对新会话生效）");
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

  els.diag.addEventListener("click", async () => {
    els.diag.disabled = true;
    els.diag.textContent = "诊断中…";
    try {
      const res = await api("/api/health-check", {});
      if (state) state.lastDiagnostic = res;
      if (state) renderEnv(state);
    } catch (e) {
      toast(`诊断失败：${reasonLabel(e.code)}`);
    } finally {
      els.diag.disabled = false;
      els.diag.textContent = "运行环境诊断";
    }
  });

  els.prepare.addEventListener("click", async () => {
    if (actionBusy) return;
    actionBusy = true;
    els.prepare.disabled = true;
    els.prepare.textContent = "预建中…";
    const results = [];
    try {
      const paths = await getWorkspacePaths();
      if (paths.length === 0) {
        toast("未获取到当前对话的工作区目录（请从 Antigravity 会话中的面板打开后重试）");
        return;
      }
      for (const dir of paths) {
        try {
          const res = await api("/api/prepare-pool", { dir, confirm: true });
          results.push({ dir, ...res });
        } catch (e) {
          results.push({ dir, ok: false, error: e.code });
        }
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
      actionBusy = false;
      els.prepare.disabled = false;
      els.prepare.textContent = "为当前工作区预建槽位";
    }
  });

  els.account.addEventListener("click", async () => {
    if (actionBusy) return;
    actionBusy = true;
    els.account.disabled = true;
    els.account.textContent = "检测中…";
    try {
      const workspaces = await getWorkspacePaths();
      const res = await api("/api/account/sync", { workspaces, rebuild: true });
      els.accountResult.hidden = false;
      const lines = [];
      lines.push(
        `账号：${res.alias ?? "未知"}${
          res.changed ? `（检测到由 ${res.previousAlias} 切换）` : res.previousAlias ? `（上次 ${res.previousAlias}，未变化）` : "（首次记录）"
        }`
      );
      const pr = res.poolReset || {};
      if (pr.reset) lines.push(`旧槽位：已备份并清理 ${pr.removed} 个空闲槽位（保留忙碌 ${pr.kept} 个）`);
      else if (pr.reason === "no_pool") lines.push("旧槽位：当前没有会话池文件");
      else lines.push("旧槽位：无需清理");
      const p = res.prepared;
      if (!p) lines.push("槽位：未获取到当前工作区，跳过重建");
      else if (p.needed === false) lines.push(`槽位：${p.summary || "当前工作区已有空闲槽位，无需重建"}`);
      else if (p.ok) lines.push(`槽位：已重建（${p.elapsedMs} ms）${p.summary ? " · " + String(p.summary).split("\n").filter(Boolean).pop() : ""}`);
      else lines.push(`槽位：重建失败（${prepareErrorLabel(p.error || p.exitCode)}）${p.summary ? " · " + p.summary : ""}`);
      els.accountResult.className = `notice ${p && p.ok === false ? "error" : "info"}`;
      els.accountResult.textContent = lines.join("\n");
      void poll();
    } catch (e) {
      toast(`检测失败：${reasonLabel(e.code)}`);
    } finally {
      actionBusy = false;
      els.account.disabled = false;
      els.account.textContent = "检测账号并重建槽位";
    }
  });

  els.refresh.addEventListener("click", () => poll());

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
    try {
      const workspaces = await getWorkspacePaths();
      render(await api("/api/state", { workspaces }));
    } catch (e) {
      setConn(`请求失败：${reasonLabel(e.code)}`, "err");
    } finally {
      inFlight = false;
    }
  }

  function startPoll() {
    stopPoll();
    void poll();
    pollTimer = setInterval(() => void poll(), POLL_MS);
  }

  function stopPoll() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPoll();
    else startPoll();
  });

  initTheme();
  startPoll();
})();
