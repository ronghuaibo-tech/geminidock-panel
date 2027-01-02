# Windows 预览版：安装、控件核对与验收

**这不是已通过 Windows 实机验收的正式版。** ZIP 是 Antigravity App 原生插件，包含 Sidecar、Hooks、两个代理和独立的 Windows Node CLI/MCP；不是 VSIX。基线为 macOS 0.5.2，不会替换已安装的 macOS 核心。Windows 后端使用本机 Gemini 桌面应用和 Windows UI Automation（UIA），不调用付费 API，不使用浏览器或模拟成功。未随包提供未经核实的 Gemini 控件 ID；未完成下方本机校准前，能打开面板不代表可以派发。

## 环境

- 本地工作区任务：Windows 11 24H2（内部版本 26100）或以上、x64 或 ARM64、同一普通用户的交互式桌面。Windows 10 能安装 Gemini 客户端不代表可共享本地工作区。参见 [Google Windows 帮助](https://support.google.com/gemini/answer/18263854?hl=en) 和 [桌面客户端](https://gemini.google/desktop)。
- 安装并登录支持 Tasks 的官方 Gemini 客户端。打开 Task → Folder，手动选择并授权一个测试目录。不要授权整个用户目录。若缺少权限、任务模式或模型，请停止，不要改用聊天模式。
- Antigravity **App**（不是 IDE/CLI），其内置 sidecar_sdk、agy.exe，Node.js 22 LTS 或更高版本，Windows PowerShell 5.1 和系统 UIAutomationClient。运行不需要 Python；重新构建 ZIP 时需要可执行的 Python 3（Windows 命令 `python`）。不需安装 npm 包或编译原生模块。
- Windows 必须允许执行经审核的本地 PowerShell 脚本。遵守组织签名策略，不修改执行策略，不绕过 UAC。客户端须已手动打开、只留一个可见主窗口，安装路径和控件树需在本机确认。

## 第一步：双击只读自检，不用先安装插件

1. 将 ZIP 解压到一个全新目录。先手动打开已登录的官方 Gemini 客户端，只留一个主窗口，切到 Task。请勿把真实客户文件或涉及隐私的内容放在测试目录中。无需给本工具任何账号权限。
2. 安装 Node.js 22+，然后双击解压目录内的 **windows → SelfCheck.cmd**。也可以在解压目录的 PowerShell 中运行 `node .\windows\self-check.mjs`。如果实际客户端进程不叫 Gemini，手动指定已核实的路径：`node .\windows\self-check.mjs --exe 'C:\实际安装位置\Gemini.exe'`。
3. 窗口会打印一份中文 JSON 报告。**只需复制从第一个 `{` 到最后一个 `}` 的报告**。不需要附上命令、屏幕截图、聊天、账号、目录、UIA 配置或完整控件树。默认仅打印，不发送任务、不切换模型或会话、不触发授权、不写入工作区、插件配置或任务文件、不访问网络。Windows 或 PowerShell 在新用户环境下可能自行初始化 AppData 或模块缓存，这不是诊断报告或业务记录。只读助手不获取账号、聊天正文、工作目录的值或窗口标题。若系统阻止脚本执行，请保留“未确认”，不要关闭安全策略。
4. “已确认”只对应列出的环境/控件事实；Windows Server 与桌面版可共用构建号，构建号达标不能证明是 Windows 11 桌面环境；“未确认”可能是控件未展开、不同语言、没有校准文件、系统策略或客户端缺少该能力，不能据此判定不支持；“不支持或未达要求”仅表示检测到的系统或运行环境不满足目标。第一次检查无需任何控件配置，部分项目未确认是正常的。手动展开界面、校准选择器后可再运行。只读检查不读取文件夹的实际内容或授权清单，不能证明 Gemini 已获授权，也不能证明文件一定能回写。

## 初次安装

1. 退出 App，保留旧插件目录、原 MCP 配置、任务记录和用户设置的备份。不要将 ZIP 直接覆盖解压到旧目录。以下为 PowerShell 示例，先将 ZIP 改为实际文件名。若已有插件，先将其移动到不在 plugins 下的新备份目录。

```powershell
$plugin = Join-Path $env:USERPROFILE '.gemini\config\plugins\geminidock-panel'
if (Test-Path -LiteralPath $plugin) { throw '先备份并移出旧插件，不要覆盖' }
Expand-Archive -LiteralPath '.\geminidock-panel-0.5.3-win.6.zip' -DestinationPath $plugin
Set-Location -LiteralPath $plugin
$agy = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
& $agy plugin validate . --strict
if ($LASTEXITCODE -ne 0) { throw '插件校验未通过' }
& $agy plugin enable geminidock-panel
(Get-Command node.exe).Source
(Resolve-Path .\windows\mcp.mjs).Path
```

2. 自定义 agy 安装位置时，把 `$agy` 改为真实绝对路径，并为 App 和相关进程设置 `GEMINIDOCK_AGY_BIN` 指向该 agy.exe。确认 App 能通过 PATH 找到同一 Node。按最后两行结果将下方 **gemini-app 条目** 合并到 `%USERPROFILE%\.gemini\config\mcp_config.json` 的 `mcpServers`；保留已有服务，不存储凭据，JSON 中反斜杠写成双反斜杠。不要将以下示例路径照抄为真实配置。

```json
{
  "mcpServers": {
    "gemini-app": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\USER\\.gemini\\config\\plugins\\geminidock-panel\\windows\\mcp.mjs"]
    }
  }
}
```

3. Hook 启动命令、CLI 与 MCP 都不借助 .cmd 包装器。`run_command` 的 Shell 与 Hook 可不同：默认生成 PowerShell 的 `& '…'` 等待命令。若实际是 cmd.exe，在 App、Hook 与 MCP 的共同环境中将 `GEMINIDOCK_WAIT_SHELL` 设为 `cmd` 并重启。cmd 不能安全表示含 `%`、`!` 的安装路径，此时改用 PowerShell。Shell 或安装路径不兼容时在登记前拒绝派发；登记后的异常须保留原任务编号，严禁重派。不要自行改写等待命令或放宽门禁。确认 MCP 和 Hook 使用相同 Node 可执行文件及同一份插件路径。
4. 重启 App，打开 `sidecar://geminidock-panel/panel/`。新装保持自动委派关闭。升级时保留原开关、模型和旧确认；需要重新确认时，在确认前只读，不派发。确认后再开启自动委派并新开会话，选择 geminidock-coordinator。面板顶部 Neon / Helium 始终可选，修改只影响下次任务。禁用插件不会取消已发出的任务。

## UIA 校准（尚缺 Windows 真机数据）

在任务管理器确认 **Google 官方 Gemini 客户端** 可执行文件的完整路径。运行只读探测，替换示例路径：

```powershell
node .\windows\cli.mjs probe --exe 'C:\实际安装位置\Gemini.exe'
```

探测输出父子序号、控件类型、AutomationId 摘要、是否有名称、可见性和操作模式，不输出窗口标题、聊天内容、账号和路径。此输出只用于本机核对；摘要不是匿名化保证，不要上传原始控件树或配置。用 Windows SDK 的 Inspect 工具在本机核对各角色的父容器、类型、稳定属性及支持的操作模式。不要用 RuntimeId、位置序号、窗口标题、普通聊天标题或历史记录顺序作为持久会话编号。

在 `%LOCALAPPDATA%\GeminiDock\uia.json` 创建仅当前用户可信的 UTF-8 JSON 配置。以下是**格式示例**，不是实测选择器，不能直接派发。请逐项替换，确保每个选择器在目标窗口或父容器下只匹配一个控件；`folderItem` 和 `historyItem` 分别额外按完整路径和稳定 ID 筛选。

```json
{
  "exe": "C:\\实际安装位置\\Gemini.exe",
  "persistentIdsVerified": false,
  "creationReceiptVerified": false,
  "creationPattern": "^实际新建回执前缀(?<id>[A-Za-z0-9_-]{6,160}):(?<createdMs>[0-9]{13})$",
  "conversationPattern": "^实际前缀(?<id>[A-Za-z0-9_-]{6,160})$",
  "controls": {
    "creationReceipt": {"type":"Text", "id":"待核对的客户端新建回执", "field":"HelpText"},
    "account": {"type":"Button", "id":"待核对的账号入口", "field":"HelpText"},
    "newChat": {"type":"Button", "id":"待核对的新建入口"},
    "task": {"type":"TabItem", "name":"Task"},
    "folder": {"type":"Button", "name":"Folder"},
    "folderItem": {"type":"ListItem", "parentId":"待核对的授权列表", "field":"HelpText"},
    "selectedFolder": {"type":"Button", "id":"待核对的已关联目录", "field":"HelpText"},
    "activeThread": {"type":"Pane", "parentId":"待核对的当前会话容器", "field":"AutomationId"},
    "history": {"type":"List", "id":"待核对的历史列表"},
    "historyItem": {"type":"ListItem", "field":"AutomationId"},
    "model": {"type":"Button", "id":"待核对的模型选择器"},
    "Neon": {"type":"ListItem", "name":"Neon"},
    "Helium": {"type":"ListItem", "name":"Helium"},
    "editor": {"type":"Edit", "id":"待核对的任务输入框"},
    "send": {"type":"Button", "id":"待核对的发送按钮"}
  }
}
```

可选配置 `controls.attention`：仅用明确表示**当前会话**待审批的专属 UIA 控件（含稳定 ID），出现时唤回人工处理，消失后继续原任务；未校准时请自行留意客户端。

选择器 `type` 必填，可结合 `id`、`idHash`、`name`、`class`、`parentId` 或 `container`（另一个角色名，不可循环引用）。`field` 可选 Name（默认）、HelpText、Value、AutomationId。账号字段须唯一包含当前登录邮箱，仅存储摘要别名。目录字段须暴露完整绝对路径。Task 须支持选择或切换状态读回；编辑框须支持 ValuePattern，发送须支持 InvokePattern。虚拟列表若支持 ItemContainer，可指定顶层 `historyIdTemplate`，将稳定 ID 位置写为 `{id}`。列表不可见时，手动展开历史面板，不要认定会话丢失。

**必须有新建来源证据。** 空白编辑框、可见历史列表中找不到、本地池中从未登记，都不足以证明这是新建线程。当前适配器要求客户端专属新建回执 `creationReceipt` 在点击新建之后、操作 Task 或 Folder 之前能够读回，由 `creationPattern` 从完整字段中提取不可变线程 ID 和客户端创建时刻（Unix 毫秒，不是本机补填的观察时间）。仅当实际客户端提供这种回执、创建时刻可信且可与本次操作关联时，才允许把 `creationReceiptVerified` 设为 `true`。上述配置只是格式示例，不代表 Google 客户端确实提供该回执。若没有，**建槽及独立复核将阻塞**，需另行核实官方创建事件或可验证的配对接口，不能伪造回执。

**关键放行条件：**新建空 Task 在发送前就要暴露稳定 ID；活动视图与历史项可用同一正则 `id` 分组提取该编号；切换不同会话和重启后核对唯一性与持久性。只有实测满足才可将 `persistentIdsVerified` 改为 `true`。若实际客户端不暴露这些字段、不能操作正文、不能切换指定模型或不能写回结果，此版本仍阻塞，需要针对真实控件修订适配器。不可猜测、伪造 ID 或用当前任意会话替代。

```powershell
node .\windows\cli.mjs check
node .\windows\cli.mjs read-model
node .\windows\cli.mjs prepare-pool --dir 'D:\测试 工作区' --count 1
```

前两条只核对窗口、模型及账号，不证明可以派发。第三条会新建会话，须已手动授权目录。给本地工作区派发前确认目录内容可信、文件不含密钥。默认状态目录 `%LOCALAPPDATA%\GeminiDock\state`，可由所有进程共同使用绝对路径 `GEMINI_APP_RUN_STATE_DIR` 覆盖；设置仍由宿主 `PLUGIN_DATA` 管理。检查 Windows ACL；当前用户、系统或管理员以外的访问授权将阻止派发，不要放在多人共享目录。网络共享须同时得到客户端支持和人工授权，路径解析能识别 UNC 不等于 Gemini 允许访问。

### 如果空 Task 在首次发送前没有持久会话 ID

当前预览不会向未知线程发送真实任务。**备选方案仅供后续实机验证，当前未启用**：在用户单独同意后，由用户在新建的空 Task 内手动发送一次不含业务材料的随机配对标记；客户端生成正式线程后，核实官方会话链接或历史记录中的稳定 ID 与活动视图一致、与已有任务不同，切换后重开并确认原标记和目录，再把稳定 ID 绑定到本机槽位。若客户端不提供可读稳定 ID，必须依赖官方新会话/续接接口或保持人工核验，不能把随机标记本身、UIA RuntimeId、窗口句柄、标题、列表顺序或当前焦点当作持久 ID。只读自检不会自行创建或发送这条配对消息。

## 会话保留与交付

- 成功写回 DONE 后默认将原会话保留两小时，便于按原 ID 追问或返工。保留期内普通派发使用其他可用槽位；无合格空闲槽时明确阻塞，不能占用原线程。`GEMINI_APP_RUN_RESERVE_SEC` 可调整完成后的保留秒数，`0` 表示不保留。该设置与执行、排队、等候时间无关，业务等待不设期限。
- 摘要模式要求开头不超过 400 字，第一行写 `状态：PASS`、`状态：FAIL`、`状态：BLOCKED` 或 `状态：partial`，列明产物路径、实测与未验证项；分隔线 `---` 后放完整依据，最后单独一行 `DONE`。自报状态与最终验收是两回事。

## 实机验收和恢复

- 普通用户实际安装、严格校验、检查五类 Hook、两个主代理、SDK 资源与设置持久化、插件启停、用量与余额。验证路径含空格、中文、跨盘符、不同共享；手动及自动建槽、10 分钟冷却、忙碌保护；换号后核对旧池备份及重建。轮询仅展示最近一次核实的账号别名，不访问客户端。
- 在一次性测试目录真正执行 dispatch，核对桌面应用中的模型、任务消息、会话 ID、产物和 `.gemini-task\任务号\result.md`。先收到编号只是本地登记，绝不是发送成功。running 后原样执行一次 wait_command，无业务期限或最大检查次数。终态只按原编号收一次 status，核对摘要、DONE、自报结果和真实证据。followup 必须复用原线程；independent_review=true 必须使用新线程，失败不得复用；FAIL 回原线程返工。
- 新建后、选择 Task 前、选择目录前后分别切换至同账号、同目录、空草稿且不在本地池和当前可见历史中的旧线程，应立即阻塞，不得把该线程登记为新槽或向其发送任何消息。人工切换窗口、账号、会话或模型时应该阻塞。手动授权、缺少控件或发送结果不明时，先核查客户端和原任务记录，不新建相同任务。已明确在发送意图**之前**阻塞，原工作进程确认退出且问题已解决时，人工运行 `node .\windows\cli.mjs resume --task-id 任务号 --before-send`。写入发送意图之后只允许 `node .\windows\cli.mjs resume --task-id 任务号` 原号观察，永不重复点击。关闭该观察进程不会撤回已发任务。发送意图存在但实际是否发送不明时必须人工确认；未产生 DONE 不会推断失败。客户端内部审批界面仍需人工留意。
- 同步、备份与恢复使用 README 中的 `scripts/sync-policy.mjs`，需在独立源码目录执行。必须确认原生插件启用状态和真实重载版本；无法确认时手动重启。卸载前先处理未完成任务，再禁用插件、恢复原 MCP 条目与备份，保留记录供检查。
- `npm test` 为完整测试；`npm run test:windows` 为不依赖已登录客户端的专项回归，Windows CI 不代表 UIA 实机验收。`npm run pack` 构建独立 ZIP，不覆盖现有文件。macOS 的四层补丁只用于原 macOS Python 核心，**不要在 Windows 应用这些补丁**。
