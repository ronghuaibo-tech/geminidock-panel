# Gemini 客户端控制台（geminidock-panel）

Antigravity App 侧边栏插件：**只读**查看 GeminiDock 最近任务、设置默认请求模型（Neon / Helium）与「自动委派提示」，并手动运行环境诊断。按 [设计方案 v0.3](docs/设计说明-v0.3.md) 实现。

## 它做什么 / 不做什么

| 做 | 不做 |
|---|---|
| 只读任务 JSON / 池 JSON / `result.md` 尾部，按白名单字段展示 | 不派发、不取消、不重派任务 |
| 轮询前先比较 mtime/size/inode，变化才重读；尾部最多 8 KB / 20 行 | 不在后台调用 `check` / `read-model` / MCP `status` / AX |
| 在**经 M0 验证**的 SessionStart 会话中注入一段委派提示（默认关闭） | 不阻止你直接调用 `gemini-app` MCP |
| 显示「请求模型」与「派发前客户端界面读值」 | 不声称服务端实际执行模型；不读取思维链 |
| 用户点击时运行诊断并逐项标注副作用 | 不自动 chmod、不改 GeminiDock、不改 Antigravity 模型/gateway 配置 |
| 用户点击「为当前工作区预建槽位」时运行一次 `prepare-pool`；提示里也会让主 Agent 在 exit 13 无槽位时自动预建后重试 | 不在后台轮询里自动操作 Gemini.app；不自动派发/自动重派 |
| 报告「当前连接」是否正常 | 不显示「插件已启用」（由 Antigravity 插件管理界面表达） |

## 目录

```
plugin.json                    插件清单
hooks.json                     SessionStart → hooks/session-start.mjs；PreInvocation → hooks/pre-invocation.mjs
sidecars/panel/sidecar.json    官方 Sidecar UI Extension（AUX_PANE）
sidecars/panel/server.mjs      sidecar：启动门禁、POST API、64 KB 体积限制、CSP
sidecars/panel/index.html|app.js|style.css   面板 UI 源文件；启动时内联为自包含单页（显式引入 /preload.js，内联脚本按响应 nonce 放行），不依赖外部资源路径
hooks/session-start.mjs        SessionStart Hook：默认委派提示（含 prepare-pool 自愈规则）+ 脱敏观察日志
hooks/pre-invocation.mjs       PreInvocation Hook：每轮用户消息前注入简短委派提醒（同一套门禁）
lib/*.mjs                      共享纯模块（设置 / 状态读取 / 宿主识别 / Hook 范围 / 诊断）
lib/workspaces.mjs             工作区路径匹配（会话级「当前任务」过滤 / 自动建槽判断）
lib/auto-prepare.mjs           会话工作区无空闲槽位时后台自动 prepare-pool（10 分钟冷却）
lib/account-config.mjs         读取 Gemini.app 当前账号别名（account_config protobuf 字段 4）
lib/account.mjs                账号切换检测：备份清理旧账号槽位并触发重建
test/*.test.mjs                node:test（含对真实 sidecar_sdk 的集成测试）
scripts/m0-report.mjs          汇总 Hook 观察日志，产出 M0-5 证据
docs/设计说明-v0.3.md          设计方案（已脱敏）
docs/M0-验证记录.md            M0 逐项记录（日期 / 版本 / 步骤 / 证据 / 结论）
.github/workflows/ci.yml       GitHub Actions：npm test
scripts/pack-release.mjs       打包 dist/geminidock-panel-<version>.zip
```

## 安装与启用

```bash
# 从 GitHub 安装到 Antigravity 全局插件目录
git clone https://github.com/ronghuaibo-tech/geminidock-panel.git ~/.gemini/config/plugins/geminidock-panel

cd ~/.gemini/config/plugins/geminidock-panel
npm test                               # 68 项测试（macOS 上含 sidecar_sdk 集成测试；CI 自动跳过）
agy plugin validate . --strict         # 官方校验
agy plugin enable geminidock-panel
```

也可以从 GitHub Release 下载 `geminidock-panel-<version>.zip` 解压到 `~/.gemini/config/plugins/geminidock-panel`。本地开发时 `npm run pack` 会重新生成该 zip。

启用后 Antigravity 启动 sidecar；在插件页或通过链接 `sidecar://geminidock-panel/panel/` 打开面板。

## 面板

- **当前连接**：仅表示面板此刻能通过 `window.sidecar.fetch` 访问 sidecar。
- **自动委派提示**：开关只控制是否注入提示；首次开启必须确认风险说明（记录版本与时间，可撤回；撤回会同时关闭提示）。
- **自动触发**：SessionStart 注入「默认委派」完整提示；PreInvocation 在每个用户回合前注入一句简短提醒（含已存在的 App 会话，从下一条用户消息起生效）。默认委派覆盖「读取/浏览/整理项目文件、编写或修改文件、调研、排查」（含「看一下/列一下/找一下」这类请求）；用户当次说「不要委派 / 本地直接做」仍可覆盖；纯闲聊/不涉及项目文件的简单问答不委派。
- **自动建槽**：SessionStart / PreInvocation 在注入提示时检查当前会话工作区：若 `conv_pool.json` 里该工作区没有空闲槽位，后台自动 `gemini-app-run prepare-pool --dir <工作区>`（不阻塞 Hook，10 分钟冷却，日志 `PLUGIN_DATA/auto-prepare.log`）。Gemini.app 休眠时可能失败，Agent 遇到 exit 13 时仍会按提示重试一次。
- **账号切换检测**：Hook 每次注入时读取 Gemini.app 当前账号（`account_config` 的 `active_user_alias`）与上次记录（`PLUGIN_DATA/account-state.json`）比对；**发现换号**则备份并清理 `conv_pool.json` 里旧账号的空闲槽位（忙碌中保留），再自动为当前工作区 `prepare-pool` 重建。面板「环境」显示 `Gemini.app 账号：userN`（检测到切换会标注），并提供「**检测账号并重建槽位**」手动按钮（先清本工作区槽位再同步 prepare-pool，显示账号/清理数量/耗时结果）。换号后也需在新账号下关联过的目录才能建槽成功。
- **默认请求模型**：`Neon | Helium`，作为提示中的 `model` 参数。
- **Hook 注入范围**：M0-5 完成前显示「待 M0 验证」，此时 Hook 对任何会话都只记录观察、不注入。
- **当前任务 / 最近任务**：**按当前会话的工作区过滤**（面板把 `window.sidecar.getWorkspaceUris()` 传给 `/api/state`），不会把 A 会话的任务显示到 B 会话；`status`、`app_state` 未知枚举按原值显示并标注「未知」；`DONE`、Gemini 自报状态（`状态: ok|partial|blocked`）与「自动自检降级」标记分开显示，均不代表外部验收通过。
- **环境诊断**：仅在点击时运行；会访问辅助功能、可能唤起 Gemini.app 窗口、影响显示器状态或触发 helper 编译，每项单独显示耗时与副作用。

## Hook 生效范围（M0-5）

1. 启用插件后，分别开启：全新会话、恢复会话、子代理会话、Antigravity CLI、IDE 扩展会话。
2. 运行 `node scripts/m0-report.mjs`（或在面板「环境 → Hook 观察」查看最近一次），得到各宿主的 surface / kind 分布。
3. 把证据中确认的条目写入 `lib/hook-scope.mjs` 的 `HOOK_SCOPE.verified`，并将 `status` 改为 `"verified"`。未知宿主 / 未知会话类型永远不注入。
4. 重新 `cp -R` 到插件目录（重新启用插件或重启 Antigravity 后生效）。

说明：SessionStart 的注入范围经 M0-5 实测为 Antigravity App（payload 无会话类型字段，`kind=unknown`）。PreInvocation 每轮提醒在 App 会话（含已存在的会话）每次用户消息前生效，同样只对已验证的 App surface 注入；CLI / IDE / 子代理不注入。

## 旧全局规则（人工迁移，不随安装/卸载自动执行）

`~/.gemini/config/rules/gemini-client-first.md` 当前为 `manual`，本插件不会覆盖、删除或恢复它。若要迁移：

1. 再备份一次旧规则文件；
2. 保持其为 `manual`，或将其移出自动加载范围；
3. 在验证过的会话中开启「自动委派提示」；
4. 回滚：恢复旧规则备份并关闭插件提示。确认会话不会同时收到 Hook 提示与旧 `always_on` 规则，避免双重委派。

## 安全说明

| 项 | 实现 |
|---|---|
| 启动门禁 | 缺少 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_SIDECAR_WEB_PORT` / `ANTIGRAVITY_SIDECAR_UI_TOKEN` 任一 → 报错退出，不启动数据 API |
| 鉴权 | 数据 API 一律 POST（SDK 只对非 GET 校验 token）；UI 只走 `window.sidecar.fetch`，由 preload 自动加 `X-Sidecar-Token`；`ANTIGRAVITY_CSRF_TOKEN` 不是 UI 鉴权令牌 |
| SDK 默认路由 | `/_sidecar/send-message`、`/_sidecar/new-conversation`、`/_sidecar/get-conversation-metadata` 被覆盖为 403 `disabled_by_plugin`（本插件不创建 agent） |
| 静态资源 | GET 可取 HTML/JS/CSS，但不含任何任务/设置数据；带严格 CSP 与 no-store |
| 请求体 | 64 KB 上限（Content-Length 预检 + 流式守卫 + 处理器复检） |
| 输出 | 任务 DTO 字段白名单；不含 `prompt`、`brief`、`conv_id`、绝对路径；错误信息脱敏 |
| 结果读取 | `realpath` 必须位于任务声明的 `dir` 内且文件名为 `result.md`；符号链接逃逸拒绝；只读头 1 KB + 尾 8 KB |
| 数据目录 | 设置文件 0600、目录 0700；GeminiDock 状态目录权限只报告不修改（见诊断「运行身份与状态目录权限」） |
| 网络 | 仅 127.0.0.1（SDK 固定）；不联网、无遥测 |

### 接口清单

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/state` | 可传 `{workspaces:[...]}` 按会话工作区过滤；返回设置摘要、当前任务（含预览）、最近任务、池计数、Hook 范围与最近观察、上次诊断 |
| POST | `/api/tasks/inspect` | `{taskId}` → 单任务 DTO + 预览（无全文接口） |
| POST | `/api/settings` | `{autoDelegateHint?, requestedModel?, acknowledgeRisk?, revokeRiskAcknowledgement?, resetToDefaults?}` |
| POST | `/api/health-check` | 手动诊断（逐项耗时 / 结果 / 副作用） |
| POST | `/api/prepare-pool` | 手动为当前工作区预建会话槽位：`{dir, confirm: true}` → 调用 `gemini-app-run prepare-pool --dir <dir>`（可能短暂唤起/操作 Gemini.app；按目录一次即可） |
| GET | `/`、`/app.js`、`/style.css`、`/preload.js` | 静态资源（无数据） |
| POST | `/_sidecar/*` | 403 `disabled_by_plugin` |

### 预建会话槽位（每个工作目录一次）

GeminiDock 派发需要目标目录里有空闲可复用会话槽位；新目录第一次派发会以退出码 13 失败（"未找到空闲可复用会话"）。三种处理方式（按触发时机）：

1. **自动（会话启动/每轮）**：Hook 注入提示时读取 payload 的 `workspacePaths`，若当前工作区在池里没有空闲槽位，就后台（detached）启动 `prepare-pool --dir <工作区>`；不阻塞 Hook，10 分钟冷却，结果写 `PLUGIN_DATA/auto-prepare.log` 与 `auto-prepare-state.json`。
2. **自动（派发失败时）**：委派提示里包含一条规则——遇到 exit 13 时主 Agent 先运行 `gemini-app-run prepare-pool --dir <当前工作区目录>` 再重试 dispatch 一次，仍失败才接手。
3. **手动**：面板「环境」卡片 →「为当前工作区预建槽位」按钮：读取当前对话的工作区目录（`window.sidecar.getWorkspaceUris()`），依次调用 `/api/prepare-pool`，显示每个目录的耗时与结果。可能短暂唤起/切换 Gemini.app；按目录一次，之后派发自动复用。

槽位登记在 `/tmp/gemini-app-run-state/conv_pool.json`；机器重启或 `/tmp` 被清后需重新预建。

## 回滚

```bash
agy plugin disable geminidock-panel      # sidecar 与 hook 随之停止
rm -rf ~/.gemini/config/plugins/geminidock-panel
rm -rf ~/.gemini/antigravity/plugin_data/geminidock-panel   # 可选：删除设置与观察日志
```

GeminiDock 的 MCP / CLI / Skill 不受影响；旧全局规则未被改动。

## License

MIT © [ronghuaibo-tech](https://github.com/ronghuaibo-tech)
