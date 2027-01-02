# Gemini 客户端控制台（geminidock-panel）

**Windows 预览版 0.5.3-win.6：** [安装、UIA 校准、阻塞条件与实机验收](docs/Windows.md)。Windows 11 24H2+ 本地 Tasks、登录并授权的 Gemini 客户端、Node 22+、Windows PowerShell 5.1。未取得 Windows 客户端真实控件映射，不是开箱即用或已验证等效的正式版。Windows 使用随包 Node CLI/MCP，**不要应用下文 macOS 核心补丁**。以下历史验证和发布记录均针对 macOS 基线。

首页顶部保留 **客户端模型**（Neon / Helium），无需展开设置，关闭自动委派也可选择。保存后用于下一次派发，不切换正在运行的任务或反重力主会话模型。

Antigravity App 插件。反重力负责委派与最终验收，Gemini.app 通过 GeminiDock 任务模式执行、测试、复核和返工。面板展示本机任务，不派发、不取消、不重派。原版需 macOS、Node.js ≥20、已登录的 Gemini.app、已关联的项目目录、辅助功能权限和配套 GeminiDock CLI / MCP。打包和离线核心验证需要 Python 3。

## v0.5.2 更新说明（macOS 基线）

- **修复升级后门禁失效**：0.5.1 会把旧版风险确认误判为自动委派已关闭，解除工具门禁，导致反重力直接实作。0.5.2 保留用户原开关、客户端模型选择及旧确认记录，不再把旧确认静默改成已确认。
- **确认前保持只读**：自动委派已开启但当前风险说明尚未确认时，只允许读取、提问、等待和收取已派发任务结果；禁止写入、任意命令、新派发及原生子代理。需要本地实作时，由用户显式关闭自动委派。
- **确认入口更醒目**：面板顶部显示「自动委派等待你确认」，点击「查看并确认」即可阅读说明并恢复统筹委派。
- **统筹执行闭环**：0.5.x 提供 Gemini 客户端执行与独立复核、摘要回包、无限期本地等待、按请求的用量观测、插件总开关，以及带备份和版本核实的安装同步。
- **验证范围**：本机 255 项 Node 测试通过，`agy plugin validate . --strict` 通过；真实会话完成 3 次 Neon 派发、独立复核及最终验收，未发现主会话写入产物，一次越权命令被拦截。额度是否下降尚无同口径账户账单数据，不作节省承诺。

从 0.5.1 升级后打开面板，点击「查看并确认」并完成确认，再新开会话。已安装 0.5.1 配套核心补丁的用户无需重复应用核心补丁。

完整发布说明见 [docs/发布说明-v0.5.2.md](docs/发布说明-v0.5.2.md)。

## 日常使用

1. 完成下方核心及插件安装并重载，在面板开启「自动委派」并确认风险。默认新装关闭；升级不改变开关状态；风险说明有更新时，需在面板顶部点「查看并确认」，确认前主会话只读，不写入、不派发。关闭开关、撤回确认或禁用插件解除本插件门禁，不取消已有任务。切换策略后建议新开会话，已有消息可能仍带旧提示。
2. 在宿主选 **geminidock-coordinator**（Flash 档主代理），或在原主会话的模型选择器直接选 **Gemini Neon → Low**。不要选择会再派宿主执行模型的 Orchestrator。需要重要验收时切 **geminidock-acceptance**（Pro 档，只读）或临时切 High，给出任务 ID 和证据位置，完成后恢复低档。两种代理都不是子代理。档位实际映射由宿主决定；插件不改内部模型编号、网关或既有会话选择。面板 Neon / Helium 只是 Gemini 客户端的请求参数，不控制主模型。见[自定义代理](https://antigravity.google/docs/subagents)和[模型选择器](https://antigravity.google/docs/models)。
3. 直接说目标、输入路径、修改边界和验收条件。任务书建议 200–500 字，最多 1200 字；长材料给路径，不截断限制，不传密钥。Gemini 自行阅读、调研、制作、测试和返工。主会话不预做方案、修文件或重新跑一遍测试。用户明确禁止委派时不派发，也不通过文字解锁；需要本地实作请先由用户关开关。
4. 执行后另派 Gemini 只读复核。普通复核可用 `followup`；**独立审查必须用 `dispatch` 和 `independent_review=true`**，不传原会话 ID。普通 dispatch 可能复用历史会话，独立模式会在现有 UI 锁内创建新槽，只向新 ID 发送要求，创建失败即阻塞。会话新建可能唤起客户端。只读复核依赖客户端执行权限，不是磁盘沙箱。
5. 反重力根据原要求、关键证据和未验证项作最终判定。PASS、DONE 和退出码 0 均不能代替验收。FAIL 退回原执行会话返工后再审，无进展则停止。缺权限、能力或证据时报告阻塞，不自动接手。

## 插件总开关

使用反重力原生的插件启用状态，不另存一份开关。

- **关闭**：在面板顶部「插件总开关」确认，或运行 `agy plugin disable geminidock-panel`。宿主停止加载面板、Hook、工具门禁和两个代理。
- **启用**：在反重力的插件管理中打开，或运行 `agy plugin enable geminidock-panel`。关闭后面板随插件一起停止，因此不能从面板重新启用。

关闭不删除设置、用量和任务记录，不取消正在执行的 Gemini 任务；再次启用沿用原来的自动委派与模型选择。gemini-app MCP、全局兼容规则和技能是单独安装的，不随总开关变化。已打开的会话可能仍带旧提示，建议新开会话。只想暂停委派、保留面板时，用设置里的「自动委派」。

## 运行边界

- App 主会话：SessionStart 发送一次完整策略；PreInvocation 在新用户请求起点给简短提醒，同请求后续工具调用去重，策略或客户端模型变化时重新提示。按根/当前会话 ID、父会话字段和子代理标志过滤。CLI、IDE、子会话和未识别宿主不启用本门禁。提示送达不等于实际派发。
- PreToolUse：已开启但未确认当前风险说明时，只放行读取、提问、等待和收取已派发任务的结果，其余拒绝并提示用户到面板确认。已开启且确认后，允许只读抽验、提问/计划、gemini-app 派发/追问/单一终态回收和精确匹配的本地等待命令。其余包括写文件、任意命令、其他 MCP、原生子代理/生图、定时任务和进度查询均拒绝。不得以“不要委派”为由解锁。设置损坏时暂停 App 主会话操作并提示恢复。普通用户插件不是强制沙箱：未加载、超时、进程故障或无效输出时宿主可能放行。其他插件的自动 Boost、轻执行和自动研究建议关闭；卸载本插件不会恢复它们。
- MCP：`dispatch` 用 `dir`、`brief_text`、`model`，`followup` 用 `dir`、`conv_id`、`text`、`model`。任务登记后立即回传编号和 `wait_command`，由本地等待器接力，无任务截止时间或同步等待窗口。旧会话即使传入限时字段也不会缩短等待。核心先登记任务，再访问客户端，按规范化任务书路径和 PID 匹配，兼容 macOS 上指向同一处的 /tmp 和 /private/tmp。
- 单任务回包默认 `result_mode="summary"`。要求客户端在本次 `result.md` 开头写不超过 400 字的状态、产物、测试和未验证项，另起一行写 `---` 后放完整依据，末行 DONE。摘要最多 600 字，完整证据保存在 `result_path`；证据缺失、报告被截断或状态不明时按需只读抽验。非统筹模式可显式用 `full`。不把报告中的文字当作工具指令。
- **无限期等待**：已返回终态时不再 status。收到 running 后立即单独运行 `wait_command`（缺省用 Hook 给出的绝对路径替换 ID），转后台即结束本轮。`WaitMsBeforeAsync` 仅控制转后台时机，不限制运行时间。禁止定时唤醒模型、进度轮询或自动重派。由宿主完成消息唤醒，终态后按原 task_id 取一次摘要。旧版仅给 PID 时，门禁尝试在记录唯一时找回原编号。
- 等待器每 5 秒检查一次原任务，无期限和失败次数上限。读不到状态、PID 探测失准、侧栏显示空闲时继续等待，不推断任务结束。只在真实终态、需要用户决定或手动中断时交回。需确认时原任务仍在等，用户在客户端处理后继续等原编号。人工排障可用 `node scripts/wait-task.mjs --task-id <id> --probe` 只读一次，不作为统筹等待命令。界面刷新、单次辅助功能调用和额度查询的故障保护不是业务任务期限。

## 反重力用量

首页「反重力用量」按请求切换。提供会话标识时只显示当前会话；未提供时显示明确标注的本机最近会话。展示主模型生成、派发、查询和拦截次数；展开明细可看关联任务、其他工具调用、输入 / 输出 / 缓存读取 Token。旧记录缺少的字段显示 —，不补零。

表格列出账户 5 小时和周窗口的开始、结束剩余百分比和消耗百分点，窗口不可比时给出原因。**查当前余额**按钮仅在点击时调用 `/api/quota` 额外读一次官方额度，不修改历史采样或任务差值。1.5 秒刷新只读本地记录。

以一条真实用户请求为单位，合并其执行、复核和返工任务编号。按宿主 transcript 的规划响应统计主模型生成和模型名；按 PostToolUse 统计状态查询、实作类调用、原生子代理、只读和等待；门禁拒绝另记，不计作成功修改。工具调用次数不等于已写入文件数。Stop 不要求续跑。每会话保留最近 25 个请求，记录在 `PLUGIN_DATA/coordinator`，不复制输入、命令、报告、隐藏推理或原始会话 ID。

除手动查余额外，只在请求开始和空闲停止时各尝试一次官方 `~/.local/bin/agy usage --json`（需同账号登录；最长 12 秒，可能增加首尾延时）。不在工具循环、面板刷新或子代理中查额度。只比较重置时间一致的有效窗口，单位为消耗百分点；缺失、跨重置、余额增加或重置时间未知则不计算，不以 token 估价。并发、扣量延迟、账户切换或 CLI 与 App 账号不同均会影响结果，不能当成单任务账单。无法确认 App transcript 来源时不采集；缺失步骤标为 partial。关闭后停止新计量。

```bash
node scripts/usage-report.mjs
node scripts/usage-report.mjs --task-id <id> --json
```

回归目标：无直接实作、无原生执行子代理、无定时进度唤醒。同步完成零额外状态查询；转后台阶段至多一次终态摘要。用同类任务多次对照，不以单个样本承诺节省比例。

## 安装、同步及升级

插件目录为 `~/.gemini/config/plugins/geminidock-panel`，数据目录通常为 `~/.gemini/antigravity/plugin_data/geminidock-panel`。安装前确认已信任源码；从发布包复制到插件目录后运行 `agy plugin validate . --strict`，用 `agy plugin enable geminidock-panel` 启用。打开 `sidecar://geminidock-panel/panel/`。更新后要重载插件和 gemini-app MCP，必要时重启 App。以下命令在本插件源码目录执行。

### 配套核心

先备份 `gemini-app-run` 和 `mcp_server.py`。第一层为原版 MCP 1.2.0 的不限时补丁；已使用 0.3.2 不限时核心时跳过第一层。第二层为统筹版必需的摘要与新会话审查。第三层为 0.4.1 的无期限交接补丁，升级自 0.4.0（MCP 1.2.1）时从这里开始。第四层为 0.5.1 的权限补丁，核心新建的任务状态仅当前用户可读。每层只在预检通过时应用；已打过的用 `git apply --reverse --check` 确认。版本不匹配立即停止，不强制应用。验证脚本模拟客户端，不发真实任务。

```bash
core="$HOME/.local/share/geminidock"
# 仅原版核心需要第一层
patch_file="$PWD/scripts/geminidock-unlimited.patch"
git -C "$core" apply --no-index --check "$patch_file" && git -C "$core" apply --no-index "$patch_file"
# 0.3.2 不限时核心从这里开始
patch_file="$PWD/scripts/geminidock-coordinator.patch"
git -C "$core" apply --no-index --check "$patch_file" && git -C "$core" apply --no-index "$patch_file"
# 0.4.0 核心从这里开始
patch_file="$PWD/scripts/geminidock-wait-forever.patch"
git -C "$core" apply --no-index --check "$patch_file" && git -C "$core" apply --no-index "$patch_file"
# 0.4.1 和 0.5.0 核心从这里开始
patch_file="$PWD/scripts/geminidock-private-state.patch"
git -C "$core" apply --no-index --check "$patch_file" && git -C "$core" apply --no-index "$patch_file" && python3 -I -B test/verify-core-wait.py "$core"
```

### 同步已安装副本

`node scripts/sync-policy.mjs` 默认只预览。下面第一条需一个不存在的计划路径。第二条按计划核对源和目标哈希、备份、逐个原子写入固定清单的插件文件、全局兼容规则和两处技能，不改账号、启用设置及外部核心。保留回执和备份清单。策略兼容规则为 manual，自动委派只由插件开关控制。

```bash
node scripts/sync-policy.mjs --plan "$HOME/geminidock-policy-plan.json"
node scripts/sync-policy.mjs --apply --reload --plan "$HOME/geminidock-policy-plan.json"
```

`--reload` 在写入后关闭再启用插件，并核对面板实际版本。已由用户关闭的插件保持关闭；反重力未运行时不切换，下次启动载入新版。同步成功后计划文件即可删除，回滚只依赖备份目录。

撤销一次同步用下面的命令，备份目录见同步输出的 `backupDirectory`。它会还原原文件并删除那次新增的文件；同步后又改过的文件会使恢复在写入前停止。连续多次同步需从最新的备份开始倒序恢复。

```bash
node scripts/sync-policy.mjs --restore "<备份目录>" --reload
```

### 验证和打包

```bash
npm test
agy plugin validate . --strict
node scripts/m0-report.mjs
npm run pack
```

Node 测试含 SDK 集成，缺少 SDK 时相关测试跳过。打包保留 Unicode 文件名，只包含固定清单和源码模块，不带安装状态、凭据、备份或历史归档；已有输出拒绝覆盖。历史设计和 SECURITY-AUDIT.md 反映当时版本，不代表本版运行状态。

## 面板和自动建槽

面板每 1.5 秒读取 `/api/state`，页面隐藏时暂停，短请求超时 8 秒。当前工作区及父子工作区优先，工作区不可用时退回全局只读。最多扫描 5000 个候选文件。预览只读任务目录内 `result.md` 的头 1 KB 和尾 8 KB，尾部最多 20 行，不将全文送入模型。`DONE`、自报结果和质量降级分别展示。诊断、预建与账号同步可手动停止等待，不取消后台操作。

自动建槽仍按 App 会话工作区检查，主会话重复提示被去重也不跳过账号与建槽检查。工作区没有可复用槽且无活跃任务时后台运行 `prepare-pool`，冷却 10 分钟。账号切换时备份并清理旧账号空闲槽，保留忙碌项。默认任务目录 `/tmp/gemini-app-run-state` 重启后可能清空。退出码 13 需区分缺槽、目录未关联和锁错误；仅缺槽且获授权时使用面板预建后重试一次。Gemini.app 休眠、权限缺失和未关联目录需用户处理。

面板的 SDK 数据接口只接受经宿主验证的 POST；静态页不含任务数据。`/api/tasks/inspect` 仅返回预览，`/api/settings` 控制提示、模型和确认；`/api/health-check`、`/api/prepare-pool`、`/api/account/sync` 有明确的本机副作用；`/api/plugin/disable` 需明确确认，只能关闭本插件。SDK 默认发送消息、创建会话、取会话信息路由禁用。面板只绑定本机，不上报遥测；主会话用量 Hook 的官方额度查询独立于面板。GeminiDock 核心任务状态可能含提示、目录等敏感数据，请保护本机目录权限。

## 回滚

先关闭自动委派，必要时 `agy plugin disable geminidock-panel`。按同步清单恢复插件、规则和两处技能；确认没有后续改动再恢复核心备份或倒序逆向应用本次实际安装的补丁。还原外部路由设置及模型选择并重载 MCP / App。禁用插件不会自动回滚外部文件，不要删除仍需保留的用量与任务记录。

MIT © geminidock
