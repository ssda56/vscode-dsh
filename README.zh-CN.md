# DSH for VS Code (`vscode-dsh`)

[English](./README.md) | 简体中文

一款完全原创的开源 Visual Studio Code 扩展（MIT 许可证），通过 **Agent Client Protocol (ACP v1)** 原生接入 **DeepSeek Harness (`@deepseek-ai/dsh`)**，而非套壳 Web UI。

## 开源版本：v0.1.1

- **v0.1.1** 是 `ssda56/vscode-dsh` 的首个公开源码版本，采用 [MIT 许可证](./LICENSE)，包含 P1–P6.6 能力：原生 ACP 模型目录、右侧对话、动态思考档位、会话抽屉、任务轨迹、当前文件上下文和折叠执行详情。
- 本扩展是本地优先的 Windows 扩展，仅面向本机、受信任的 Windows 单文件夹工作区；需要另行安装兼容的 DeepSeek Harness 运行时，不捆绑 DSH、模型凭据或第三方订阅插件。
- 共用源码验证：默认测试 **768 通过 / 4 个需显式开启的 live 用例跳过**，typecheck/build 通过，VS Code 1.151.1 真实 Extension Host 集成通过；最终 P6 改动后未重跑 VS Code 1.93.0。P2–P5 记录为内部原型阶段的历史证据，并如实列出尚未执行的检查。
- 安全边界：扩展没有遥测或上传代码，也不读取 DSH 凭据文件。用户提示词、当前文件**路径**和显式附件会发送给所选模型提供商。本地历史保存在扩展私有存储中，不保存思考正文、工具原始输入输出和附件正文。用户配置的 `dsh.acpPatchPath` 可以执行拥有当前用户权限的插件；插件能够访问 DSH 凭据和环境，只能使用可信叠加层。
- 验证证据：[P6 验证与发布检查](./docs/archive/p6-validation.md) · [历史验证归档说明](./docs/archive/README.md)。历史报告：[P1](./docs/archive/p1-validation.md)、[P2](./docs/archive/p2-validation.md)、[P3](./docs/archive/p3-validation.md)、[P4](./docs/archive/p4-validation.md)、[P5](./docs/archive/p5-validation.md)。

## 预览契约与边界（P1–P4）

- **真实工具审批硬门槛（P2 已闭合）**：在隔离工作区对真实 `write` 工具实测通过 `allow_once`（副作用字节精确匹配）、`reject_once`（再次发起审批且目标零副作用）、等待挂起中取消（本地 decider signal abort、本轮结算为 `cancelled`、零副作用）以及取消后同会话下一轮审批执行。P1 当时没有审批 UI、权限请求一律取消，该历史 P1 边界保持不变。
- **审批安全**：无活动视图、无运行中轮次、session 不匹配、缺少可核实摘要（剥离 C0/C1 控制字符后为空即不可靠）或无可选决定时，宿主一律失败关闭（返回 `cancelled`，不生成卡片）。宿主执行 `allow_once` 前按调用 ID 再复核当前卡片；不可靠摘要时 Webview 同步隐藏 Allow，但保留拒绝。只接受严格 4 键 `approval/decide` 消息，忽略重复或迟到决定。停止、断线、会话重置和关闭运行时均取消挂起审批；最后一个实时视图关闭时以 `view_closed` 取消挂起审批，绝不自动放行、不发送 `session/cancel`、也不结算当前轮次。侧栏与编辑器面板各自仅在可见时计 1，两者均隐藏计为 0 个可呈现视图，重新显示后恢复；隐藏不等于销毁 Webview。审批卡片从不默认聚焦“允许一次”。
- **终端上下文与脱敏**：采集仍由用户显式开启并由宿主权威读取，附加必须显式操作且从不自动发送 Prompt。脱敏是尽力过滤：敏感键、CLI flag 与 `curl -u` 的未闭合单/双引号值跨块、跨换行持续隐藏到首个对应闭引号，不解析反斜杠转义引号。附加内容有界且绝不读取剪贴板；Webview 的附加按钮由 SSR/意图单测覆盖，未在真实宿主中点击。
- **仅限宿主的集成 API**：生产模式（`ExtensionMode.Production` 或 `NODE_ENV=production`）或非集成 runner 运行时，`activate()` 返回 `undefined`。只有设置了 `DSH_INTEGRATION_TEST_MODULE` 的非生产宿主才获得只读测试句柄（`viewCount`、`sessionViewCount`、`terminalCaptureEnabled`、`hasTerminalFailure` 与深拷贝 `snapshot()`），不暴露可变的会话或权限对象。门禁分支由纯函数单测与 mock 激活覆盖；主集成测试验证 runner 专用只读句柄，最终 critic 另行确认已安装扩展生产模式的 `activate()` 与 `extension.exports` 均为 `undefined`。
- **Checkpoint 边界与验收状态：** 未注入 checkpoint driver 的路径保持 P1–P2 行为：不提供文件基线、变更核对或回滚，不显示“正在建立文件基线”“正在核对本轮文件变化”等保护文案。当前生产组合根已注入 P3 `CheckpointService`，因此当前构建不是 P1–P2 无保护模式；P3 **已由主代理验收为内部原型**。当前实现包括发送前脏文档拒绝、无安全存储则失败关闭（工作区 `storageUri` 或 `globalStorageUri`，绝不回退 OS 临时目录）、只读重启发现与显式 `recoverTurn`、严格 Prompt 状态（`UNSENT`/`SENT`、无 marker 时保守合成 `LEGACY_UNKNOWN`、无 reconcile 的 UNSENT 跳过），以及发现结果 `applied`/`superseded`。重启发现的 `pending` 尚无已封存 reconcile，不能直接 accept/clear，必须先经宿主确认的显式恢复并展示 reconcile。独立 focused critic 对代码/测试未发现阻塞，文档准确性阻断已在本轮收口。已派发本地 Checkpoint I/O 在重连后保持失败关闭的 `settling`，直至底层 Promise resolve/reject；零变更 `markAccepted` 的 stale-generation resolve/reject 仅在确无新 owner 时恢复其空轮次 idle。ChangeBar、快照清理与上述修复的证据边界见 [P3 最终验证报告](./docs/archive/p3-validation.md)，包括底层 Promise 永不 settle 时屏障持续关闭、父目录未 fsync 及缺少真实 CLI 实际点击组合 E2E。P4 不改变任何 P3 边界。
- **会话列表、切换与本地历史（P4）：** 头部会话切换器仅在环境 ready 且报告 `list`、`resume`、`close` 时显示。宿主内 `session/list` 要求就绪连接且环境与连接均报告 `list` 能力；`session/switch` 要求环境与连接均报告 `resume` + `close`，并要求当前会话就绪、目标不同，且没有活动/准备/结算/审查轮次、审查队列、Checkpoint/发现操作、未结算的本地 Checkpoint I/O 或 `configPending`（不要求 `list`；该能力只门控 Webview 入口）。新建与恢复共用同一 `canSwitchSession()` 门禁，因此配置更新待完成时创建、恢复与切换三种操作都被拒绝。会话列表页面严格校验；已校验页面的有界标题/时间会被保留，本地历史每页最多可为前 50 项覆盖这些元数据，没有本地记录时不伪造本地元数据。切换在同一连接进行：先成功 resume 目标，再 close 旧会话并观察真实 RPC 结果；目标 resume 成功前的失败保留旧会话，旧会话 close 失败会在新会话上显示错误而不假定成功。切换以 `session_changed` 取消挂起审批，只替换会话投影（连接、草稿、语言、视图、工作区审查队列与操作去重记忆保留）。`HistoryStore` 位于扩展私有存储（`storageUri ?? globalStorageUri` 根）中与检查点同级的 `history/v1/workspaces/<hash>/sources/<hash>/sessions/<hash>/`，键由规范工作区 realpath、`dsh-acp` + 有效 DSH home 与会话 id 组成；原始 session id 只出现在 header 文件。只落盘白名单展示数据（有界正文、交付/结果、允许的附件元数据、工具摘要、宿主时间戳）——绝不保存思考正文、原始工具输入/输出、终端 id、终端输出正文、diff 内容、附件正文/cwd、草稿或凭据。上限：每段文本 65,536 个 UTF-16 码元（助手条目截断时标 `truncated`）；chip 的 path/language/command excerpt 分别限制为 500/100/120 个 UTF-16 码元（被缩短的 chip 元数据标 `truncated: true`）；单会话 8 MiB、单工作区/来源（有效 DSH home）50 个会话且 50 MiB、自最后本地更新起保留 30 天；裁剪删除完整的最旧轮次/会话，并为剩余记录标 `prefix-unavailable`。恢复或切换后，缺失（`none` 且 `historyUnavailable` 为真）、不可读与前缀不可用都会显示明确提示，绝不伪造或重放；记录中的未结束轮次仅作展示（从未确认交付的条目显示为已中断）。历史失败不会阻塞 DSH 轮次、审批或 Checkpoint，日志只记录脱敏固定代码。
- **独立清理入口（P4）：** “清理本地聊天记录”只删除本工作区 + 当前有效 DSH home 的扩展历史；不调用 Checkpoint、不发 DSH RPC，也绝不删除 DSH 会话、`$DSH_HOME`、P3 快照、工作区文件或其他工作区数据。“清理已接受快照”是独立入口，只走既有非 force global-cleanup 处理已接受快照；存在待处理审查时会阻止，且绝不动本地历史。两者各有独立宿主模态说明删除与不删除的范围；Webview 只发送严格意图，不是确认点。活动轮次中会在模态前拒绝清理历史；清理后只有控制器空闲且无审查、排队审查、Checkpoint 或发现操作、已派发的本地 Checkpoint I/O 屏障、未完成配置/会话操作或挂起审批时才清空当前显示，否则保留显示并告知用户。会话菜单仅在就绪宿主报告至少一项清理能力时渲染：本地历史按钮仅在宿主报告 `canClearHistory` 时显示（本地历史禁用或活动轮次中为假），已接受快照按钮仅在宿主报告 `canClearAcceptedSnapshots` 时显示（无 Checkpoint driver、缺少清理方法或检查点存储不可用则不显示）。两项能力皆无时就绪宿主不渲染会话菜单。待处理审查及其他 Checkpoint 忙状态不会隐藏已接受快照入口，而由宿主拒绝。
- **最小会话与异常语义**：`session/new` 新建；断线或重启后由用户显式选择 `session/resume`（按能力）或新建会话；单 Extension Host 内轮次锁（turn lock）与 `operationId` 去重；断线进入 `interrupted` 且绝不自动重发结果未知的请求。P4 增加按能力启用的完整会话列表/切换器与扩展本地持久历史；本地缺失如实提示，绝不由 DSH 重放。
- **单进程与多窗口边界**：一个 Extension Host 内同一工作区最多一个 CLI 进程；同一工作区在多个 VS Code 窗口同时打开时首版**不承诺互斥**，请避免多窗口同时修改同一工作区。
- **鉴权提示边界**：目标 CLI 的 `authenticate` 是 no-op，运行时错误常统一返回 ACP `internalError`，不能凭错误码可靠区分网络、限流与凭据问题。只有明确凭据证据才显示 `auth_missing`，其余给出通用失败提示与脱敏诊断，不虚报“缺少 API Key”。

## P6.2：右侧对话

在命令面板执行 **DSH: 将对话移到右侧并显示资源管理器**。单组时向右分栏，已有第二组时复用，重复执行只显示原标签。需要同时显示侧栏对话时，使用 **DSH: 在右侧打开对话**。不更改全局分栏偏好。

- 「对话」可复制回答与代码；连续的思考和工具调用会合并为一个默认折叠的「执行详情」组，用户消息与最终回复保持在外层。点击已发送的选区或工具详情中的工作区文件可定位到编辑器。「轨迹」仅展示真实计划、思考和工具记录。「变更」展开本轮审查；切换视图不会取消审批或自动接受文件。
- 当前工作区文件会显示在输入框上方，其相对路径会自动作为参考上下文随下一条消息发送，DSH 可用工作区工具读取。只发送路径、语言与未保存标记，不发送文件正文；未命名或工作区外的编辑器不纳入。欢迎页快捷操作只填写草稿。输入框旁的 `＋` 可引用文件、选择可见编辑器中的选区、附加终端错误或手动粘贴。输入独立 `@` 后点击提示可选文件，只插入相对路径，不读取文件内容。
- Enter 发送、Shift+Enter 换行。盾牌仅说明 ACP 单次审批，不切换权限。底栏可调整模型支持的思考深度，查看上下文占比与运行时状态。


## P6.3–P6.6：权限、会话管理与任务轨迹

- 思考深度弹层只列出当前模型在 ACP 中声明的档位；选择失败保留原值。权限面板明确固定为“每次询问”，仅说明 ACP 逐次允许/拒绝，不提供无法强制执行的权限模式。
- 头部会话按钮打开会话抽屉：支持搜索、固定、重命名、按今天/昨天/更早分组、当前会话标识与分页。名称和固定标记保存在扩展私有历史目录的独立元数据文件中，不改写 DSH 会话；清理本地历史会一并清理。
- 轨迹页签展示真实事件时间线：用户任务、思考、工具调用/状态、文件位置、权限审批、轮次起止与宿主记录的耗时。未记录时间的历史条目不伪造时间；不展示工具原始输出。
- 默认行为：`dsh.openInRightByDefault` 默认开启。激活 DSH 侧栏图标会把对话打开到右侧编辑器组并显示资源管理器；关闭该设置可恢复侧栏显示。要在纯 ACP 中使用桌面版订阅模型，可把可信的 ACP 叠加层路径填入 `dsh.acpPatchPath`，在兼容的 DSH 0.4 运行时中挂载 `@deepseek-ai/dsh-host-webserver`（仅回环随机端口）和已安装的订阅插件。扩展不复制或读取模型凭据，模型目录与授权仍由 DSH 提供。`--patch` 叠加层会以当前用户权限执行插件代码：已加载插件能够访问 DSH 凭据、环境变量与网络。第三方订阅插件未随包捆绑，只有你提供可信叠加层时才会启用。
- 验证记录与真实模型路由边界见 [P6 验证记录](./docs/archive/p6-validation.md)。`DSH_P6_LIVE_TEST=1` 可在隔离环境运行一条短真实模型回合；`DSH_LIVE_TEST` 等 live 开关默认关闭。

## P6.0 / P6.1：多提供商模型

点击输入框旁的模型名，按模型或提供商搜索。↑ / ↓ 切换，Enter 选择，Esc 返回。最近使用只记录当前视图中经 ACP 确认的选择。思考档位随模型更新。

若模型与桌面版不同，先打开「模型来源」检查启动路径、CLI 和 Node 版本。扩展只启动 `--profile acp`，自身不读取桌面版登录态；可在 DSH 0.4 中通过可信叠加层加载已安装的桌面订阅插件。可在 VS Code **用户设置**指定以下工作区外的本地绝对路径：

- `dsh.executablePath`：可信的 npm 版 DSH `lib/bin.js` 或独立 `dsh.exe`。
- `dsh.nodePath`：可选的独立 `node.exe`，只用于 npm 版。留空从 PATH 按包的 Node 版本要求选择。
- `dsh.acpPatchPath`：可选的可信 YAML 补丁。CLI 通过 `--patch` 加载，可能执行插件；不要使用项目提供的未知文件。

在 DSH 0.4.0-rc.2 上，可将以下内容另存为工作区外的 YAML 文件，启用已安装的 pi-ai 模型目录。`providers` 会替换该配置项下的提供商字典，已有配置请先合并。不要在补丁或 VS Code 设置里写密钥。

```yaml
- id: llm-pi-ai
  config:
    providers:
      deepseek: {}
      minimax-cn: {}
      kimi-coding: {}
```

选择「刷新模型」并确认重启，手动恢复会话或新建。刷新不重发消息。未打补丁的 ACP 配置不会导入桌面订阅；DSH 0.4 可通过可信的 `dsh.acpPatchPath` 叠加层同时加载已安装的桌面订阅插件与仅回环的 `dsh-host-webserver`。能列出模型不等于能调用；凭据仍由 DSH 解析。`minimax-cn` 和 `kimi-coding` 不是桌面订阅插件的登录通道，不保证共享额度或可用模型。

模型目录由当前窗口 Extension Host 所启动的 DSH 进程读取，不是从“这台开发机”任意位置自动读取。当前版本只支持本地、受信任的 Windows 单文件夹工作区，会拒绝 Remote SSH、WSL 与 Dev Container。换到另一台 Windows 电脑时，需要在目标机器安装兼容的 DSH 运行时、提供商插件并单独登录，再配置该机器的 `dsh.executablePath`、`dsh.nodePath` 和可选的 `dsh.acpPatchPath`。扩展不会在机器之间同步 DSH 账号、凭据或模型。

## 开发条件

- Windows、本地单文件夹、受信任工作区；`engines.vscode` 保持 `^1.93.0`，`@types/vscode` 精确固定为 `1.93.0` 使类型与下限一致。扩展宿主集成已在本机 **1.151.1** 与缓存的 **1.93.0** 上实际运行（历史首轮失败与最新复跑记录见上方状态说明）。真实 Shell Integration 夹具要求可解析的 `pwsh.exe`（PowerShell 7；可用 `DSH_PWSH_EXE` 指定）；缺少集成会显式失败，不会跳过。
- 使用独立 `node.exe`，确保 PATH 可找到。优先遵循 CLI 的 `engines.node`，未声明时要求 Node 24+。已验证基线为 Node 24.21.0、独立 CLI `@deepseek-ai/dsh@0.1.5-rc.3`、SDK 1.4.0。
- 可用用户设置 `dsh.executablePath` 指定工作区外的绝对路径：npm 包优先使用 `@deepseek-ai/dsh/lib/bin.js`（核对 `bin.dsh` 后用独立 `node.exe` 启动）；`dsh.exe` **仅接受独立原生可执行文件**（直接启动，不经 Node）。不使用 `.cmd`/`.ps1` shim 或 Electron 的 `process.execPath`。缺失 CLI 需确认后再安装，不调用桌面版入口。

## 本地开发与检查命令

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run test:integration:download -- 1.93.0
VSCODE_TEST_EXECUTABLE=<Code.exe 完整路径> npm run test:integration
DSH_LIVE_TEST=1 npm run test:live
DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000
```

注意：默认 `npm test` 同时包含 `test/**/*.test.ts` 与 `src/webview/**/*.test.tsx`，并配置 automatic JSX。P3 最终验证（历史记录）通过 **18 个文件 / 308 个用例**（含 153 个直接 P3 用例），包括 `p3Webview.test.tsx` 25、`sessionCheckpoint.test.ts` 56、`checkpointStore.test.ts` 30、`checkpointService.test.ts` 10、`checkpointScanner.test.ts` 14、`checkpointRestore.test.ts` 18、`p2Webview.test.tsx` 17、`terminalEntry.test.tsx` 5、`terminalContext.test.ts` 30；2 个 live 文件（2 个用例）按设计跳过并已于 2026-12-29 单独执行通过。所有 live 测试都使用隔离的临时 `DSH_HOME` 与临时工作区，不复制凭据文件。命令、日志、已关闭项与残余边界见 [P3 最终验证报告](./docs/archive/p3-validation.md)；当前 P4 的命令、结果与未跑项见 [P4 验证记录](./docs/archive/p4-validation.md)。

按 F5 打开扩展开发宿主，在其中打开独立测试文件夹并进入 DSH 视图。默认握手超时为 45 秒，较慢环境可调大 `dsh.initTimeoutMs`。

## 从 GitHub 发行版或本地 VSIX 安装

从 [GitHub Releases](https://github.com/ssda56/vscode-dsh/releases/latest) 下载最新 VSIX。

本地构建适合测试。以下打包命令固定使用 `@vscode/vsce@3.6.2`，并将 `vscode-dsh-0.1.1.vsix` 写到仓库根目录；该目录的 `.gitignore`（`*.vsix`）会将其排除在版本控制之外。`vsce package` 会自动运行 `vscode:prepublish`（`npm run build`）。请在仓库根目录运行。如果你的环境需要代理才能访问 npm registry，只在该命令的进程内设置 `HTTP_PROXY`/`HTTPS_PROXY`。

```powershell
npx --yes @vscode/vsce@3.6.2 package --no-dependencies --out vscode-dsh-0.1.1.vsix
```

通用安装命令为 `code --install-extension <file>.vsix`。对上方生成的产物（在仓库根目录运行）：

```powershell
code --install-extension vscode-dsh-0.1.1.vsix
```

## 设计文档与验证报告

- [需求规格与 MVP 蓝图](./docs/requirements.md)
- [系统架构与协议集成设计](./docs/architecture.md)
- [UI/UX 交互与双语规范](./docs/ui-ux-spec.md)
- [P0 技术验证报告](./docs/archive/p0-validation.md)
- [P1 基础对话验证报告](./docs/archive/p1-validation.md)
- [P2 真实审批硬门槛报告](./docs/archive/p2-permission-validation.md)
- [P2 全量验证报告](./docs/archive/p2-validation.md)
- [P3 最终验证报告（已由主代理验收）](./docs/archive/p3-validation.md)
- [P4 实施计划](./docs/archive/p4-plan.md)
- [P4 验证记录](./docs/archive/p4-validation.md)
- [P5 验证记录](./docs/archive/p5-validation.md)
- [P6 验证、安全检查与发布说明](./docs/archive/p6-validation.md)
- [历史验证归档说明](./docs/archive/README.md)
- [安全策略](./SECURITY.md)
- [变更记录](./CHANGELOG.md)
- [开发者与 Agent 协作指南](./AGENTS.md)

## 许可证与仓库

本项目采用 [MIT](./LICENSE) 许可证。源码、问题反馈与发行版位于 [ssda56/vscode-dsh](https://github.com/ssda56/vscode-dsh)。欢迎按 [CONTRIBUTING.md](./CONTRIBUTING.md) 参与贡献；安全问题请按 [SECURITY.md](./SECURITY.md) 报告。
