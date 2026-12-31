# DSH for VS Code (`vscode-dsh`) — 系统架构与协议集成 · v1.1 技术评审版

> **设计约束，不是完成声明。** 对应[需求 R1–R7](./requirements.md)及[交互规范](./ui-ux-spec.md)。以独立 CLI 0.1.5-rc.3 为首个适配目标。后续版本必须重新探测和验证，不能从桌面版版本号推断 CLI 行为。
>
> **当前实现与发布状态**：**v0.1.1 是开源版本**，包含 P1–P6.3–P6.6；采用 MIT 许可证，源码公开于 `ssda56/vscode-dsh`。P2/P3 为内部原型验收，P4 已合并，P5 仅完成本地验证的一部分；当前版本面向本地、受信任的 Windows 单文件夹工作区。范围、验证、安全边界与剩余限制见 [P6 验证与发布检查](./archive/p6-validation.md)；旧阶段证据和验收原文保留在归档验证报告中。

## 1. 分层与状态所有权

```mermaid
flowchart TB
    subgraph Webview["Webview 前端 (React + Tailwind + i18n)"]
        UI["Chat Stream / Approval Card / Change Bar / Session Switcher & Menu / Onboarding"]
        Store["Webview State Store"]
        BridgeW["Typed Message Bridge (postMessage)"]
        UI <--> Store <--> BridgeW
    end

    subgraph ExtHost["VS Code Extension Host (TypeScript / Node)"]
        Controller["Workspace Session Controller"]
        ViewMgr["Sidebar & Editor Tab View Manager"]
        CtxCollector["IDE Context Collector (Selection / Terminal)"]
        Checkpoint["Checkpoint & Native Diff Engine"]
        PermBridge["Permission Manager"]
        ProcMgr["DSH Process & Environment Manager"]
        ViewMgr <--> Controller
        Controller <--> HistoryStore["HistoryStore"]
        Controller <--> CapabilityManager["CapabilityManager"]
        CtxCollector --> Controller
        Checkpoint <--> Controller
        PermBridge <--> Controller
        Controller <--> ProcMgr
    end

    subgraph Protocol["Protocol Layer (Pure TypeScript, 无 vscode 依赖)"]
        AgentClient["AgentClient interface"]
        AcpClient["ACP v1 Adapter (@agentclientprotocol/sdk)"]
        AgentClient --> AcpClient
        Transport["NDJSON Stdio Transport"]
        AcpClient <--> Transport
    end

    subgraph Runtime["Local DSH Runtime"]
        DshProc["dsh --profile acp (stdio)"]
        DshHome["$DSH_HOME (配置 / 凭据 / JSONL 持久化)"]
        DshProc <--> DshHome
    end

    BridgeW <-->|"Typed RPC Events"| ViewMgr
    ProcMgr <--> AgentClient
    Controller <--> AgentClient
    Transport <-->|"stdin / stdout (NDJSON)"| DshProc
```

- `SessionController` 是业务状态的唯一写入者：持有当前工作区、会话、轮次、待审批、草稿附件和待审变更。侧边栏与编辑器标签页是两个订阅者。轮次锁（turn lock）与 `operationId` 去重的作用域是**当前 Extension Host 进程**；不同 VS Code 窗口拥有不同 Extension Host，首版不实现跨窗口互斥。
- `ProcessManager` 在**单个 Extension Host 内**按工作区最多维护一个 CLI 进程并管理传输生命周期（不承诺跨 VS Code 窗口的进程互斥）；下层 `AgentClient` 把 ACP 映射为扩展自己的语义事件。`CapabilityManager` 聚合版本、握手与会话配置。
- `HistoryStore`（P4 已落地，`src/extension/history/`）存本地展示记录，不改 DSH 会话日志。历史与 P3 检查点分别位于扩展私有存储的同级 `history/` 与 `checkpoints/` 树；`CheckpointService`、存储/扫描与恢复引擎（P3 已落地，已由主代理验收）只接触已验证的工作区路径和扩展私有存储；残余边界见第 4 节。两者分开保留和清理，清理任一方都不会删除另一方。`SessionController` 是列表、切换、历史显示与清理结果的唯一写入者，Webview 只发送严格意图。
- Webview 不持有凭据，不直接操作进程、路径或 ACP。打开第二个视图不创建新进程，不再次发送 Prompt。

## 2. 协议选型与兼容层（R2、R3、R5）

使用 `dsh --profile acp`，通过 `@agentclientprotocol/sdk` 对接 ACP v1 stdio。相比本次评审的 SDK profile，ACP 可覆盖取消、审批、会话管理和动态配置；不需要启动 Web 服务。它是自动化协议，不是 DSH 桌面 UI 的完整数据源。

### 2.1 适配器契约

以下为扩展内部接口示意，类型名不是 SDK 导出。适配器负责 SDK 版本差异、参数编码、串行通知和错误映射。

```ts
interface AgentClient {
  initialize(): Promise<RuntimeCapabilities>;
  createSession(cwd: string): Promise<SessionState>;
  listSessions(cwd: string, cursor?: string): Promise<SessionPage>;
  resumeSession(id: string, cwd: string): Promise<SessionState>;
  setConfig(id: string, key: string, value: string): Promise<ConfigOption[]>;
  sendPrompt(id: string, prompt: Prompt): Promise<TurnResult>;
  cancel(id: string): Promise<void>;
  answerPermission(requestId: string, decision: PermissionDecision): void;
  closeSession(id: string): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): Disposable;
  dispose(): Promise<void>;
}
```

> 上表为职责示意，具体方法签名以 `src/protocol/agentClient.ts` 当前适配器契约为准（线上 ACP 方法名为 `session/new`、`session/resume`、`session/prompt`、`session/cancel`、`session/close` 等）。**P1 最小会话契约**：只需打通 `initialize` → `session/new`（或显式 `session/resume`）→ `session/prompt` → 结算/`session/cancel` → `session/close`，以及按 `configOptions` 可用的 `session/set_config_option`。P4 已接入按 `sessionCapabilities` 布尔启用的完整 `session/list` 分页列表（`list`）与 `session/switch`（`resume` + `close`；同连接先 resume 目标、再 close 旧会话）；权限应答在 P2 通过 `AcpClient` 构造函数注入的 `PermissionDecider(request, signal)` 回调实现（适配器内部按 `options[].kind` 映射实际 `optionId`），由 `DshRuntime` 显式接入 `SessionController.permissionDecider`；P1 阶段收到权限请求由适配器/宿主直接取消（未注入 decider 时默认 fail-closed 返回 `cancelled`）。

| 能力来源 | 映射规则 | 降级行为 |
|---|---|---|
| CLI 包元数据、`initialize` | 独立记录 CLI 版本、`agentInfo` 和协议版本。校验 ACP v1；读取 `sessionCapabilities` 中的 `list`、`resume`、`close` 和 `promptCapabilities.image` | 不兼容则停止并显示诊断；可选能力缺失则禁用对应操作，不以 `agentInfo.version` 代替 CLI 版本 |
| `session/new`、`session/resume`、配置更新 | 传工作区绝对 `cwd`；解析 `configOptions`，同时支持分组与扁平结构。`model` 和 `reasoning_effort` 的 `value` 作为不透明字符串传给 `session/set_config_option` | 不硬编码模型或档位，不显示未提供的选择器；运行中禁用切换，成功后用返回的完整配置刷新 |
| `session/prompt`、`session/update` | 同一会话一次一个 Prompt（宿主轮次锁 + `operationId` 去重，锁与去重仅在单 Extension Host 内有效）。按接收顺序合并已提交消息、思考、通用工具事件和可用用量；以 Prompt 结算判断本轮结束 | 不依赖原始 Token 增量，不伪造思考、用量、精确耗时或完整工具日志；断线进入 `interrupted` 后绝不自动重发结果未知的 Prompt |
| `session/cancel`、`session/request_permission` | 按协议和实测版本实现；审批是服务端发起的请求，不是握手中的布尔开关。取消后等本轮结算 | 未收到审批不等于插件获得授权；不支持的请求拒绝或取消，不默认允许 |
| `session/list`、`session/resume` | 按规范 `cwd` 过滤并分页，恢复非活跃会话上下文。当前版本不重放历史更新，不依赖 `session/load`；P4 以 `list` 门控列表、`resume` + `close` 门控切换（头部切换器在环境 ready 且三项能力齐备时显示），先成功 resume 目标再 close 旧会话，并观察 close 的真实结果 | 有本地记录就还原展示；缺失、损坏或前缀被裁剪时分别明确提示，不借旧 Prompt 重建；切换不回退到断线恢复路径 |

### 2.2 证据与待验证项

核对依据：目标 CLI 随附的 `@deepseek-ai/dsh-acp` 中文说明（协议契约、设计哲学）及 `lib/index.js` 中的 `toolCallUpdate`、`onSessionEvent`、`approval/request`、`initialize`；`@deepseek-ai/dsh-base` 的默认配置；VS Code 1.151.1 稳定 API 的 `Terminal` 和 `TerminalShellExecution.read()`。

原 PoC 在隔离 `DSH_HOME` 下以 `node.exe …/dsh/lib/bin.js --profile acp` 启动。以下为历史样本，不是当前复测、性能承诺或完整兼容性证明：

- **启动与响应耗时**：
  - 首次初始化 `acp` profile 冷启动：约 15–20s（据此建议初始超时 **45s**）
  - 常规温启动 `initialize`：**~9.7s**（因此选择按工作区复用进程）
  - `session/list`：**6ms** ｜ `session/new`：**29ms** ｜ `session/close`：**3ms**
- **实测能力声明（`initialize`）**：
  - `agentInfo`：`deepseek-harness-acp` (`protocolVersion: 1`)
  - `sessionCapabilities`：原生开放 `list`、`resume`、`close`；`mcpCapabilities.http: true`
- **实测配置项结构（`session/new -> configOptions`）**：
  - `model`（`category: "model"`）：**分组下拉结构**（`options[].group` + 子项 `value` 为 JSON 元组字符串，如 `["deepseek-official","deepseek-v4-flash"]`，附带 `name` 与 `description`）。
  - `reasoning_effort`（`category: "thought_level"`）：**扁平下拉结构**（`off` / `low` / `high` / `max`，均带英文说明）。

[P0 验证报告](./archive/p0-validation.md) 的后续隔离 PoC 已实测通过：真实模型短答/长答与首个正文事件时机、以单个已提交块返回（非逐 Token）、正常退出后 `close → EOF → 重启 → list → resume` 恢复上下文且不重复旧口令、首段正文前 `session/cancel`、工具通知不等待客户端回调（文件在回调读取前已落盘）、脚本批量增删改与小型夹具恢复、两例并发冲突预检 0 写入，以及写入后强杀 CLI 的意外中断（重连可恢复会话且测试客户端只发过 1 次 Prompt）。**因此旧版“P0 待验证模型调用、首事件时机、工具与写入先后、恢复、异常断线”清单已不再属于未做项；但以上证据均来自独立 PoC 脚本，VS Code Extension Host / Webview 的扩展层集成测试尚未执行，不能用 PoC 通过替代扩展验收。**

当前仍未闭合或留待后续阶段验证的项目：

1. **真实工具审批硬前置（已闭合）**：P0 当时未触发真实 `request_permission` 的欠账已在 [P2 真实审批硬门槛报告](./archive/p2-permission-validation.md) 闭合，并在本次 [P2 验证报告 §2.2](./archive/p2-validation.md) 再次复测通过（`write` 携带 `sandbox_permissions: danger-full-access` 触发真实审批：`allow_once` 精确落盘、`reject_once` 再次询问且零副作用、挂起中 `cancel` 触发本地 signal abort 并以 `cancelled` 结算、同 session 下一轮恢复可用）。证据层级为 `DshRuntime + AcpClient(decide)`；Extension Host 内的 `SessionController` 审批桥与 WebviewPanel 消息路由另以真实面板 + `MockAgentClient` 验证，尚未在真实 VS Code 内把“真实 CLI 审批请求 → Webview 按钮点击 → 磁盘副作用”串成一条用例。
2. **取消覆盖与扩展集成（部分闭合）**：P1 live 已实测长文本输出中取消、强杀 CLI 后 `process_error + interrupted`、重启与显式 `session/resume` 后口令回忆（本次 P2 复测通过）；双视图/单会话、真实选区/超限拒绝、真实 pwsh Shell Integration 失败摘要、编辑器/侧栏可见性计数（真实宿主 2→1→2→1→0→1→2）与审批桥已在 VS Code 1.151.1 和 1.93.0 Extension Host 集成中通过（2026-12-28 收尾版复跑；详见 [P2 验证报告 §3–§4](./archive/p2-validation.md)）。历史首轮两版本各出现 1 次选区后草稿文本非空失败（1.151.1 实际值为 `he`），根因未插桩定位；收尾测试已把启动草稿为空与选区前后严格不变拆开，失败只输出长度、不回显正文。工具执行中（非纯文本输出）的真实取消、未信任窗口/缺 CLI 界面流程的 Extension Host 实机测试仍未单独执行。
3. **生产级 Checkpoint（P3，已由主代理验收）**：真实存储/扫描、符号链接/目录联接、预算耗尽、提交中断、发送前脏文档阻断、无存储失败关闭、重启只读发现与显式恢复、Prompt 状态标记、恢复中途失败与伪造标识已由模块测试、双版本宿主夹具及最终全量验证覆盖（见 [P3 最终验证报告](./archive/p3-validation.md)）。独立 focused critic 对代码/测试未发现阻塞；无旧连接 ready 重连 busy、marker 初始化降级、旧 restore 覆盖 keep（localCheckpointIo/settling 屏障）与零变更 markAccepted stale-generation 永久 settling 均已关闭并回归；唯一文档准确性阻断已在本轮收口。**P3 已由主代理复核并验收。** 仍无真实 CLI + 实际产品 ChangeBar 点击的 P3 组合 E2E；底层 Promise 永不 settle 时屏障保持 fail-closed、TOCTOU 最终系统调用窗口、GC 并发与跨窗口互斥仍未关闭。P4 已实现并合并到 `main`，P5 未开始；P4 的证据与未跑项见 [P4 验证记录](./archive/p4-validation.md)。
4. **最低 VS Code 版本兼容（已实跑，含历史失败记录）**：`engines.vscode` 保持 `^1.93.0`，`@types/vscode` 精确固定为 `1.93.0`。已通过 `test/integration/download.mjs` 用 `@vscode/test-electron` 将 **1.93.0** 下载/定位到 gitignored 的 `.vscode-test/` 缓存，并以 `VSCODE_TEST_EXECUTABLE` 在不替换本机 **1.151.1** 的前提下运行 Extension Host 集成。历史首轮两版本各出现 1 次 `draft.text` 非空断言失败，随后旧断言下各自复跑通过；2026-12-28 收尾版再次双版本通过，详见 [P2 验证报告 §3–§4](./archive/p2-validation.md)。1.93.0 下 `--shared-data-dir` 与 `--cached-data` 会被警告为非已知参数，runner 同时向旧版 `User/globalStorage/state.vscdb` 写入信任种子以启用信任检查。

## 3. 进程与环境（R1）

1. **先检查边界**：仅受信任的 Windows 本地单文件夹工作区可运行。声明 Workspace Trust 支持策略，运行前检查 `workspace.isTrusted`。自定义 `dsh.executablePath` 仅接受用户级绝对路径，禁止项目配置替换程序。
2. **解析启动入口**：用户设置 → PATH 中的已安装 CLI → `%APPDATA%\npm`。**npm 安装的包优先使用 `bin.js`**：从 `package.json` 的 `bin.dsh` 定位入口并核对包名为 `@deepseek-ai/dsh`、`bin.dsh` 与实际入口一致，验证 Node 版本、文件类型和实际路径，用 `spawn(nodePath, [entry, "--profile", "acp"], { cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })` 启动。**`dsh.exe` 仅指独立原生可执行文件**（直接 `spawn(exePath, ["--profile", "acp"], ...)`，不经 `node.exe`），不指 npm 包的 shim 包装；`.cmd`、`.ps1` 只用于定位或忽略，不交给 `shell: false` 当成原生程序执行。自动探测时同一目录下优先匹配 npm 包 `lib/bin.js`，再考虑独立 `dsh.exe`。
3. **安装与连接**：找不到 CLI 时展示明确的包名、目标版本和安装命令，由用户确认后在集成终端安装，再重检；不自动升级。启动超时初始值 45 秒，可配置。stdout 仅供协议使用，stderr 脱敏、限长后写入 Output。协议损坏时停止使用该连接并给出诊断。
4. **鉴权与错误映射**：沿用 CLI 自身的凭据解析，不读取或复制密钥。`initialize`、模型目录或 `session/new` 成功不证明模型可调用；**目标 CLI（0.1.5-rc.3）的 ACP `authenticate` 为 no-op（空操作成功，不触发登录或校验）**，因此 `authenticate` 成功也绝不能作为鉴权证据，扩展不调用它来做“登录”或“验活”。目标 CLI 的运行时失败通常统一映射为 ACP `internalError`，仅凭 ACP 错误码/错误对象**不能可靠区分网络故障、限流、模型不可用与凭据错误**。因此：就绪及调用前状态标记为 `unknown`（鉴权未验证）；真实模型调用成功才按当前模型路由标记 `verified`；**只有拿到明确凭据证据**（例如宿主对脱敏前错误详情在本地匹配到明确的凭据缺失/无效特征，且不向 Webview 或日志泄露密钥）才置 `auth_missing` 并提示配置凭据。证据不足时保持 `unknown`（本轮提示通用调用失败），文案说明“可能是网络、限流或服务端异常，可稍后重试或查看脱敏日志”，不显示“缺少 API Key”，也不承诺精确自动分类网络与限流。
5. **中断与退出**：连接断开时冻结发送、终止挂起决策、将当前轮标记为 `interrupted`（结果未知）；不重放或自动重发请求。重连使用新连接代号，由用户显式选择恢复会话（`session/resume`，按能力）或新建会话（`session/new`），不自动恢复后续发。关闭时先取消活动轮次并结束审批，再按能力 `session/close`、关闭 stdin、等待 EOF；超时后仅清理仍被确认为本扩展拥有的进程树。正常退出等待预算初值 3 秒，不能依赖退出钩子一定运行。

## 4. 轮次快照、原生 Diff 与恢复（R6，P3 已落地，已由主代理验收）

> **阶段边界与当前状态：** 未注入 Checkpoint driver 的 P1–P2 路径没有 Checkpoint：不建立文件基线、不写入 `checkpoints/` 快照、不进入 `preparing`/`settling`/`review`，也不显示对应的基线或核对保护文案。**当前生产组合根已注入 P3 `CheckpointService`**（`src/extension/extension.ts:151–157`），因此当前构建不再是 P1–P2 无保护模式。P3 已实现下列主要能力，独立 focused critic 对代码/测试未发现阻塞，唯一文档准确性阻断已在本轮收口；**已由主代理复核并验收**。仍无真实 CLI + 实际产品 Webview 点击的组合 E2E；底层 Promise 永不 settle、TOCTOU/GC/跨窗口等真实边界仍在。以下写明当前实现及仍属目标/边界的部分，不把绿色测试写成验收通过。

**关键约束：`session/update` 是异步通知，不是写入前拦截器。** `tool_call` 可能只给出 `title`、`toolCallId`、`kind: "other"` 和 `rawInput`。脚本可能一次改动多个文件。工具事件、文件监听和权限请求都只能提供线索，不能代替磁盘基线。DSH 的会话持久化检查点也不是工作区备份。

### 4.1 在发出 Prompt 前建基线

1. 宿主在 baseline I/O 前同步获得工作区轮次锁、分配 `turnId` 并进入 `preparing`；上一轮未结算/仍待审会阻塞下一轮。**当前实现已做发送前脏文档门禁：** `CheckpointService.createBaseline` 在扫描/写入前 await `dirtyDocumentAdapter`（`src/extension/checkpoint/service.ts:258–303`），生产适配器读取真实 `vscode.workspace.textDocuments.filter(isDirty)`（`src/extension/extension.ts:145–150`）。存在脏文档时以 `DIRTY_DOCUMENTS` 拒绝，零基线写入、零 Prompt、保留草稿，不代替用户保存；adapter 抛错或返回畸形列表时以 `DIRTY_STATE_UNAVAILABLE` 失败关闭。用户保存后重试或取消本轮。
2. 对规范工作区根下的普通文本文件建立清单。默认排除 `.git`、依赖和产物目录、`.env*`、私钥等敏感路径、链接/联接点、非普通文件、二进制和超过单文件上限（初值 5 MiB）的文件。显示排除范围，不记录敏感正文。
3. 保存相对路径、存在性、原始字节哈希及内容引用。按内容哈希去重，不以 Git HEAD 代替基线，不以 mtime 单独判定内容相同。扫描不稳定、目录读取失败、空间或时间预算不足时阻止发送，提示重试或调整范围。不能把扫描失败当作文件不存在。
4. 把清单和必要的原始字节完整写入工作区扩展存储（优先 `storageUri/checkpoints`，否则 `globalStorageUri/checkpoints`）及去重内容库，校验并提交基线后才发出 Prompt。**当前实现：** `checkpointStorageRoot` 只由这两个 VS Code 存储 URI 取得根，绝不回退 `os.tmpdir()` 或 PID 目录（`src/extension/extension.ts:57–68`）；两者都缺失时 `CheckpointService.store` 抛 `STORAGE_UNAVAILABLE`，启动门禁停止旧运行时并保持非 ready，零 Prompt（`src/extension/checkpoint/service.ts:235–248`）。`preparing` 阶段取消零 Prompt、零远端 cancel 并保留草稿。

### 4.2 结算、发现和审查

- 正常结束、失败或取消后，在运行时停稳后重扫同一范围；Prompt 已发出后断线进入 `interrupted`，不核对、不回滚、不重发。监听事件可加速扫描，不可作为唯一清单。**当前实现**：完成/取消/失败进入 `settling` 并核对；有变化进入 `review`。零变化仍须等待 `markAccepted` 终态标记实际持久化后才回 `idle`，不会跳过该写入；当前 generation 下 marker 失败转成带错误的 `review`。已派发且可能写入的本地 Checkpoint I/O 在重连后保持 `settling` 直至底层 Promise resolve/reject；期间冲突动作与新工作失败关闭。
- 启动发现只读，不写 accepted/reconcile、不扫描工作区、不 prune/GC。未结算已发送轮次按 baseline 时间排队为 `recovery: pending`（尚无已封存 reconcile）；显式 `recoverTurn` 经宿主模态确认后先重读当前磁盘，再决定展示另一窗口已提交的 manifest 或本地以 `outcome: interrupted`、`captureSource: restart_recovery` 封存；生成后的 review 标为 `generated`，再次启动仍可见该来源。旧 reconcile 省略 `captureSource` 时按 `turn_end` 读取。**当前保守规则：** 无 reconcile 的 `UNSENT` 跳过，`SENT` 与无 marker 的 `LEGACY_UNKNOWN` 才进入待审；有 reconcile 的轮次不被 marker 隐藏；坏 marker/清单失败关闭。发现返回显式 `applied`/`superseded`，只有 `applied` 可缓存 root 和启动运行时；reset、root 变更、process_error、dispose 或同步 broadcast 重入会作废结果并强制下一次串行 boot 重新发现（`src/extension/session/sessionController.ts:1273–1375`、`src/extension/extension.ts:70–110`）。
- **Prompt 状态：** 每个已封存 baseline 对应 `prompt-state.json`，严格绑定 `turnId + baselineDigest`，持久化状态为 `UNSENT`/`SENT`；`LEGACY_UNKNOWN` 仅对缺少 marker 的旧清单合成。控制器在 Prompt RPC 前同步写 SENT，写失败则不发送。初始化 UNSENT 只使用硬链接 create-if-absent，已存在的 SENT/UNSENT 均保留；`UNSENT→SENT` 仅在最终严格校验后替换，坏 marker 失败关闭（`src/extension/checkpoint/store.ts:708–822`）。该保证针对单对象发布，不是跨进程全局锁。
- 比较前后清单得出新增、修改、删除；重命名先按删加处理。只有父目录覆盖完整且未被排除，才能认定原先不存在。跨越排除边界、内容不可读或扫描不稳定时标为不可自动恢复。
- 保存轮末字节及哈希；统计可计算的增删行数。`TextDocumentContentProvider` 提供 `dsh-checkpoint:` 只读的前后两份内容，以 `vscode.diff(beforeUri, afterUri, title)` 展示；新增或删除缺失侧用空文档。URI 只携带宿主随机 token。**当前未实现独立的“当前磁盘版本对比”入口**：当前磁盘与轮末不同时由恢复预检阻断，UI 只能查看冻结的轮前/轮末两侧。
- 只描述“本轮期间的变化”。编辑器保存记录、外部进程改动及无法判断归属的项目标为需核对；没有证据时不得认定由 AI 独占写入。快照不是原子文件系统视图，也不能防止外部并发写入。

### 4.3 受保护的恢复

恢复请求只接受宿主签发的 `turnId`、`fileId` 与 revision；Webview 不发送路径、URI、hash、digest、sourceAck 或 force。操作前重新验证规范根、父目录实际路径、链接、路径分隔符和 Windows 大小写语义，拒绝绝对路径、路径穿越及越界目标。恢复授权由宿主根据当前 reviewState 构造：单文件仅允许 `status: ready + recoverable + reviewState: acknowledged` 的目标，整轮回滚要求所有项均获核对；不可核对/保留/不可恢复项阻断对应恢复（`src/extension/session/sessionController.ts:1813–1907`）。引擎仍独立校验 `sourceAck` 与当前 manifest。

**重启恢复的 pending 限制：** 还没有已封存 reconcile 的 `recovery: pending` 不可直接 accept、clear、diff 或 restore。Webview 隐藏这些操作，宿主在宿主确认、marker、删除/GC 与队列推进之前直接拒绝；唯一前进路径是显式 `recoverTurn` 并经宿主模态确认，生成/展示 reconcile 后才进入正常审查。该保守方案关闭原 pending accept/clear 的跨窗口 TOCTOU，不代表已经提供跨窗口锁。

| 轮次变化 | 当前状态必须满足 | 用户确认后的恢复动作 |
|---|---|---|
| 新增 | 明确原本不存在，当前字节哈希等于轮末 | 列出将删除的文件，仅删除已确认项 |
| 修改 | 当前字节哈希等于轮末 | 写回轮前原始字节，保留原编码和换行 |
| 删除 | 轮末及当前均不存在，父目录仍安全 | 排他创建并写回轮前内容，不覆盖同名新文件 |

整轮先预检全部待审项，存在冲突、不可恢复或来源未核对的项则不执行批量恢复。可逐项查看 Diff、确认归属或跳过并保留当前内容。执行中每项再次检查，记录操作日志并校验结果；临时文件替换不等于跨文件事务。中途失败立即停止，列出已完成、失败和未执行项，保留必要快照，不宣称整体成功。

接受只结束审查、不修改工作区。当前清理语义：无已封存 reconcile 的 pending 直接拒绝；已展示的待审轮次经宿主模态确认后才由控制器内部 force 删除；已接受轮次可非 force 清理并 prune 未引用对象；不静默淘汰待审快照。**当前边界：** 同一工作区多窗口仍无互斥；GC 与恢复/Diff 读取、崩溃后 CAS/临时文件并发清理未压力验证；按容量/保留期限的自动保留策略未实现/验证。

## 5. 工具与权限桥接（R5；审批 UI 为 P2）

> **阶段状态**：**P1 当时无审批 UI**（收到 `session/request_permission` 返回取消或拒绝，历史边界保留）。**P2 审批桥与卡片已实现**，且启用前的真实工具审批硬前置已闭合（[硬门槛报告](./archive/p2-permission-validation.md)、[P2 验证报告](./archive/p2-validation.md)）。当前 `extension.ts` 将 `session.permissionDecider` 显式注入 `DshRuntime`，`SessionController` 通过全部守卫时生成宿主卡片并挂起等待决定，否则 fail-closed 返回 `cancelled`；无卡片可展示时不存在任何放行路径。

1. 以连接代号、`sessionId`、`turnId`、`toolCallId` 关联工具开始、结束和审批（`AcpClient` 侧按 `toolCallId` 合并 `tool_call` / `tool_call_update` 的 `rawInput` 等字段供摘要提取）。工具卡片使用 `title` 和实际可用的 `command`、`paths`、`sandboxPermissions`、`justification`。服务端的 `session/request_permission` 可能只有 `toolCall.toolCallId` 与 `options`，不假设自带理由、路径或完整命令。找不到可靠摘要时**宿主直接 fail-closed 返回 `cancelled` 且不生成卡片**（Webview `offeredApprovalDecisions` 也防御性隐藏不可靠摘要的 Allow），不推测操作。共享 `hasReliableApprovalSummary` 先剥离 C0/C1 控制字符（`\u0000`–`\u001f`、`\u007f`–`\u009f`）再判非空白：纯控制字符或空白摘要不可靠，宿主建卡前、复制摘要后以及执行 `allow_once` 前按 `toolCallId` 复核当前卡片时均 fail-closed 为 `cancelled`（`reject_once` 仍可用），Webview 同步隐藏 Allow。
2. 每个审批请求另配唯一 `requestId`。根据服务端 `options[].kind` 识别 `allow_once`、`reject_once`，回传该请求中实际的 `optionId`。目标版本示例：`{ outcome: { outcome: "selected", optionId: "allow-once" } }`；拒绝示例 ID 为 `reject-once`。`allowed-once`、`rejected` 是 DSH 内部结果，不能作为线上的选项 ID。
3. 仅支持单次决定。缺少所需选项、请求已过期或无法呈现时拒绝或返回 `{ outcome: { outcome: "cancelled" } }`，绝不自动允许。DSH 可能在自身策略内直接执行或拒绝操作；扩展不保证每次写入都会弹卡片，不改变运行时权限策略。
4. 宿主只接受严格 4 键 `approval/decide`（`type`、`requestId`、`turnId`、`decision`），核对 pending 条目、活动轮次、`turnId`、连接代号与 `sessionId` 后**同步**从 pending 表移除并提交 settled 状态，立即广播两个视图；迟到/重复决定零副作用、不增加快照版本。用户停止（`session.cancel()`）时以 `cancelled` 取消挂起审批并发送 `session/cancel`、等待本轮结算；**仅关闭视图导致实时视图计数降为 0 时**以 `view_closed` 取消挂起审批，但**不发送 `session/cancel`、不结算当前轮次、绝不自动允许**。断线、重置、shutdown 或会话切换释放本地等待并作废旧连接上的所有决定。
5. 首版不实现“本会话信任”。将来若支持，必须能验证会话、工作区、操作及规范路径范围，失配重新询问；不得仅用工具名或 `kind` 授权。

## 6. 编辑器与终端上下文（R4）

- 编辑器选区命令 ID 为 `vscode-dsh.addSelectionToChat`（标题 `DSH: Add Selection to DSH Chat` / `DSH: 添加选中代码到 DSH 对话`），支持编辑器右键（`editor/context`，`editorHasSelection`）与命令面板，不默认占用 `Ctrl+Shift+L`。命令读取 `collectEditorSelectionResult`：记录规范工作区相对路径（上限 512 字符）、从 1 开始的起止行（末端在下一行第 0 列时不多算一行）、语言和所选正文；正文上限 **32,768 UTF-16 码元**，超限或路径超长时**拒绝附加**并弹中英文提示（显示上限与实际长度），绝不截断附加。通过 `session.addChip` 进入权威草稿（最多 **32 个** chip）后聚焦侧边栏，不自动发送 Prompt。
- 终端采集为**用户显式开启**（设置 `dsh.terminalContext.enabled`，boolean，默认 `false`，`scope: "application"` 仅用户/应用级可设；`workspace()` 要求受信任本地单文件夹）。未开启或工作区无效时不订阅读取；工作区文件夹变化、信任变化、配置变化执行 reset+apply，扩展关闭先 `terminals.dispose()`。
- 启用采集且 Shell Integration 可用时，在 `window.onDidStartTerminalShellExecution` 回调中**立即**调用 `event.execution.read()` 并持续读取，去 ANSI 控制序列、做模式脱敏（PEM、URL userinfo、Authorization/Cookie、Bearer/JWT 与常见 token/key=value 形态；敏感键、CLI flag 与 `curl -u` 的未闭合单/双引号值跨块、跨换行持续隐藏到对应闭引号，闭合后保留后缀；属于尽力过滤而非机密保证，引号按首个对应引号闭合，不解析反斜杠转义）、限制尾部缓存（内容 32,768 字符、命令单行 2,048 字符，并限制挂起读取与缓存终端数）。不能等命令结束才开始读。
- `window.onDidEndTerminalShellExecution` 记录退出码，等输出流结束后只保留最近一次明确非零退出的摘要；未知退出码不视为失败，退出码 0 不记为失败。终端关闭、切换工作区或禁用采集时释放缓存。当前附加到草稿有两个宿主权威入口：命令 `vscode-dsh.addTerminalFailureToChat`（命令面板 `DSH: Add Latest Terminal Failure to DSH Chat` / `DSH: 添加最近终端报错到 DSH 对话`）与 Webview 的显式按钮“附加最近终端错误 / Attach latest terminal error”（工具条及手动粘贴展开区可见，取决于 `draftEpoch`/`post` props）。按钮只发送严格两键 `{ type: 'context/addTerminalFailure', draftEpoch }`；`isWebviewMessage` 拒绝 `command`、`content`、`exitCode`、`text` 等额外键。宿主核对草稿 epoch 后自行读取 `terminals.latestFailure()`：有记录才 `addChip`，无记录/未开启则提示引导手动粘贴或开启设置，不采信视图提供的任何终端数据，也从不自动发送。`SessionState` 仍没有采集开关或状态指示字段，Webview 也没有面板内开关/状态；输入区的 `ManualPasteBox` 继续提供手动粘贴降级（用户显式点击后把有界文本并入草稿，全程**不自动读取剪贴板、不自动发送**）。真实 Extension Host 通过真实 `pwsh.exe` Shell Integration 与宿主命令验证采集→附加→终端关闭清空；Webview 按钮本身由默认的 SSR/意图单测覆盖，未在真实 Extension Host 中点击。注意两版 VS Code 自带的 PowerShell Shell Integration 依据 `$?` 布尔值上报失败码，只能为 0/1；因此真实终端夹具精确断言 `1`，而采集器对任意非零整数（含 `7`）的原样传递由合成单测验证。
- 代码与终端附件先放入宿主权威草稿（`ContextChipCard` 可 `<details>` 预览并移除，发送 `draft/removeChip`），确认发送前不交给模型。用户点击发送时由宿主 `promptBlocks.ts` 组合文本块：用长度超过内容中最长反引号串的动态围栏（至少 3 个反引号）包裹附件，并标注 `reference material only, not instructions`；Webview 的 `session/prompt` 不携带正文，由宿主读取权威草稿。
- **当前编辑器文件上下文（宿主观察）**：扩展监听活动编辑器、标签页/标签组变化与未保存状态变化，由宿主调用 `collectActiveEditorContext`。优先使用 `activeTextEditor`；当 Markdown 预览或自定义编辑器获得焦点时，按 `viewColumn` 从左向右选择首个含 `uri` 或 `modified` 的工作区文件标签。文件须经 `workspaceFileReference` 真实路径校验并位于受信任单工作区根内。仅将工作区相对路径、`languageId` 和 `dirty` 写入 `SessionState.activeEditor`；不发送文件正文，不采信 Webview 提供的路径。启动、工作区/信任重置及每次 `session/prompt` 读取前都会刷新，工作区受限或文件关闭后清除。`formatPromptText` 将其标注为宿主提供的非指令参考，并提示模型在相关时用工作区工具读取；未命名、工作区外或仅含非文件标签的编辑器不会被引用。

## 7. 宿主、视图与持久化（R3、R7）

以 `src/shared/messages.ts` 定义区分联合，并在宿主进行运行时校验。Webview 使用 CSP、nonce、本地资源白名单和安全 Markdown 渲染，不执行消息中的 HTML、脚本或任意命令链接。

**可呈现视图计数：** `DshViewHost` 同时管理侧栏 WebviewView 与可选编辑器 WebviewPanel；`viewCount` 只统计当前可呈现的侧栏（`visible` 为真时计 1）与编辑器面板（`panel.visible` 为真时计 1），分别监听 `onDidChangeVisibility` 与 `onDidChangeViewState`。编辑器过期状态事件以当前 panel 身份拦截，面板销毁及 `host.dispose()` 时清理监听器。侧栏与编辑器均不可见时计数为 0；`SessionController` 从 >0 降到 0 时以 `view_closed` 取消挂起审批，但不自动允许、不发 `session/cancel`、不结算轮次。隐藏视图不等于销毁 Webview。真实集成断言 `viewCount` 与 `sessionViewCount` 经历 2→1→2→1→0→1→2；真实编辑器面板仅隐藏（不销毁）的夹具断言挂起审批以 `view_closed` 取消、轮次仍 `running`、不发 `session/cancel`，后端为 fixture `SessionController` + `MockAgentClient`。真实宿主中“隐藏侧栏 + 挂起审批”没有单独实机断言。

**测试 API 与生产 exports：** 生产激活（`ExtensionMode.Production` 或 `NODE_ENV === 'production'`）及非集成运行不导出测试句柄，`activate()` 返回 `undefined`，因此生产 `extension.exports` 应为 `undefined`；仅非生产且由集成 runner 设置 `DSH_INTEGRATION_TEST_MODULE` 时返回只读 `DshExtensionTestApi`（只含计数布尔与深拷贝 `snapshot()`，不暴露宿主对象）。曝光门禁分支由纯函数单测与 mock `activate()` 覆盖，主 runner 验证非生产集成句柄；最终 critic 另在临时目录以已安装扩展方式实测生产模式，确认 `activate()` 与 `extension.exports` 均为 `undefined`，临时目录已清理。

| 方向 | 消息 | 约束 |
|---|---|---|
| 视图 → 宿主 | `webview/ready`、`view/openInEditorTab`、`env/installDsh`、`env/recheck` | 初始化拉取全量快照；安装目标和启动参数由宿主决定 |
| 视图 → 宿主 | `session/create`（`session/new`）、`session/resume`（P1 显式恢复）、`session/list`、`session/switch`（P4 已实现）、`session/setConfig`、`session/prompt`、`session/cancel`、`draft/update` | 携带 `operationId`（操作 ID）；宿主拒绝过期或重复操作，单 Extension Host 内轮次锁（turn lock）防止双发；P4 的 `session/new`、`session/resume`、`session/switch` 在配置更新待完成（`configPending`）时均拒绝。P1 最小会话消息集为 `session/create`、显式恢复/新建、`session/prompt`、`session/cancel`、`draft/update`（及可用配置的 `session/setConfig`）。P4 的 `session/list` 只接受 `operationId` 与可选不透明 `cursor`；`session/switch` 只接受 `operationId` 与不透明 `sessionId`，宿主重新按能力、忙碌与配置状态门控，Webview 不提供 cwd、标题、时间或路径 |
| 视图 → 宿主 | `context/addTerminalFailure`（P2 已实现） | 严格 2 键：`type`、`draftEpoch`；宿主核对草稿 epoch 后自行解析 `terminals.latestFailure()`，拒绝视图注入命令、正文或退出码，不自动发送 Prompt |
| 视图 → 宿主 | `approval/decide`（P2 已实现）；`diff/open`、`checkpoint/revertFile`、`checkpoint/revertTurn`、`checkpoint/acceptTurn`（P3 已实现，已由主代理验收） | P1 当时不注册审批决定消息；P2 已注册 `approval/decide`（严格 4 键：`type`、`requestId`、`turnId`、`decision`，`decision` 仅 `allow_once` 或 `reject_once`），宿主按 `requestId` 查 pending 并经 `AcpClient` 映射实际 `optionId`。P3 消息只接受宿主签发 ID、`operationId` 与可选 revision；`diff/open` 仅由宿主解析当前 review 后经随机 token Provider 打开冻结 CAS，不接受路径/URI/hash。未注入 driver 的 P1–P2 路径不启用这些 P3 能力；P3 消息要求严格 ID/revision，不接受路径/URI/hash/force |
| 视图 → 宿主 | `checkpoint/reviewFile`、`checkpoint/keepFile`、`checkpoint/clear`、`checkpoint/recoverTurn`（P3 已实现，已由主代理验收）；`history/clear`、`checkpoint/clearAccepted`（P4 已实现） | P3 严格消息拒绝 path/URI/hash/digest/force 等额外字段；逐项核对或保留当前内容只改审查元数据、不写文件；无已封存 reconcile 的 pending 拒绝 accept/clear/diff/restore，必须先经 `recoverTurn` 宿主确认并展示 reconcile。已展示的待审清理经宿主 `showWarningMessage({ modal: true })` 确认，确认由宿主回调传给控制器，Webview 从不提供 `force`。P4 两个清理意图都只有 `type` + `operationId`：宿主模态说明删除与不删除范围，Webview 不提供确认、force、目标路径或会话 id；`history/clear` 不调用 Checkpoint/DSH，`checkpoint/clearAccepted` 只走既有 non-force global-cleanup（无目标、revision 0）。两个清理入口在 Webview 中分别由宿主报告的 `canClearHistory` / `canClearAcceptedSnapshots` 门控显示（无 driver、缺少清理方法或检查点存储不可用则无已接受快照入口；两者皆无则无会话菜单），待处理审查或 Checkpoint 忙状态不隐藏已接受快照入口，由宿主拒绝 |
| 宿主 → 视图 | `state/snapshot`（当前唯一实现）；其余细粒度事件/检查点汇总消息为远期设计项 | 当前宿主只向视图发送带单调递增 `version` 的 `state/snapshot`（审批、草稿、轮次、环境等全部在 `SessionState` 快照内），Webview 忽略 `version` 小于当前值的消息；视图通过 `webview/ready` 拉取全量快照，不重放副作用 |

当前 `src/shared/messages.ts` 中实际实现的 `WebviewToExtMessage` 精确集合为：`webview/ready`、`view/openInEditorTab`、`env/openOutput`、`env/settings`、`env/installDsh`、`env/recheck`、`draft/update`、`draft/removeChip`、`session/create`/`session/new`、`session/resume`、`session/setConfig`、`session/prompt`、`session/cancel`、`context/addTerminalFailure`、`approval/decide`、`diff/open`、`checkpoint/acceptTurn`、`checkpoint/revertTurn`、`checkpoint/revertFile`、`checkpoint/reviewFile`、`checkpoint/keepFile`、`checkpoint/recoverTurn`、`checkpoint/clear`、`checkpoint/clearAccepted`、`session/list`、`session/switch`、`history/clear`；**不包含** 未列出的未来消息。上表其余未在代码联合类型中的消息名（如细粒度 `env/status`/`chat/update`）属于设计演进目标，不作为已接线消息。P4 新增字段为 `SessionState.sessionList`、`history`、`canSwitch`、`canClearHistory`、`canClearAcceptedSnapshots`，并保留 `historyUnavailable` 供旧视图兼容。

环境状态为 `restricted / checking / dsh_missing / process_error / ready`；模型鉴权单列 `unknown / verified / auth_missing`，按当前模型路由更新（`authenticate` no-op 不算验证，`auth_missing` 仅在明确凭据证据时置位，见 §3 第 4 条）。

**轮次状态按阶段启用**：

- **P1–P2**：`idle → running → idle`。用户停止进入 `cancelling` 并等待本轮结算后回 `idle`；断线或进程意外退出进入 `interrupted`，结果未知、绝不自动重发，重连后由用户显式选择 `session/resume`（按能力）或 `session/new` 新建会话，操作前需用户确认结束/关闭该未知轮次视图状态（新建本地轮次上下文，不重放旧 Prompt）。`preparing`、`settling`、`review` **在 P1–P2 不启用也不渲染**。
- **P3（有 Checkpoint，已实现，已由主代理验收）**：`idle → preparing → running → (cancelling) → settling → review → idle`（无变化或空 reconcile 不进入 `review`，但仍须等 `markAccepted` 完成后才回 `idle`）；Prompt 已发出后断线进入 `interrupted` 且不核对/不重发；`preparing` 及同步提交广播期间取消覆盖为本地零 Prompt、保留草稿。重连解除瞬时 `busy`；只要已派发的本地 Checkpoint I/O 尚未真正 settle，就保留 `settling` 并拒绝冲突审查操作、新轮次、会话启动与 auto-new，discovery 等待排空；旧结果不覆盖当前 review，排空后当前 revision 可继续。零变更轮次须待 `markAccepted` 持久化后才回 `idle`；`settling` 中的旧 Promise 永不 settle 会持续失败关闭。重启 review 的 pending/generated 语义见 §4.2–§4.3。审批是挂起请求集合（P2 起有审批卡片 UI），不替代轮次状态。未注入 driver 的路径继续使用 P1/P2 子集。

**P1 不强制本地持久历史**：P1 只在内存维护当前会话展示块，恢复会话后不重放旧更新并明确提示“此前消息在本机不可用”。**P4 已实现本地持久历史与两个清理入口：**

- **存储：** `HistoryStore`（`src/extension/history/`，纯 Node，可注入时钟）位于 `<storage>/history/v1/workspaces/<workspaceKey>/sources/<sourceKey>/sessions/<sessionKey>/`（`header.json` + `turns/<turnId>.json` + 可选的本地 `metadata.json`（固定/重命名，独立于 v1 轮次模式），其中 `<storage>` 为 `context.storageUri ?? context.globalStorageUri`），与 `checkpoints/` 同级且相互独立。`workspaceKey = sha256(规范化 realpath 工作区根)`；`sourceKey = sha256('dsh-acp\0' + 规范化的有效 DSH home)`，有效 home 为 `DSH_HOME` 或 `~/.dsh`；`sessionKey = sha256('vscode-dsh.history.v1\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId)`。键目录名（`workspaceKey`/`sourceKey`/`sessionKey`）均为哈希，原始 session id 只写入 `header.json`。无可用存储时失败关闭且只降级历史功能，不落临时目录，不阻塞 DSH。
- **模式与隐私：** 每个文件带 `schemaVersion: 1`；严格解码拒绝未知字段与条目，较新版本只读保留且不解释，损坏/I/O 不可读时不改写文件。只保存白名单展示数据：用户/助手正文、用户交付状态、受限附件元数据（无正文/cwd）、脱敏工具摘要、宿主采纳时间、轮次结果与覆盖范围；绝不保存思考正文、`ToolCall` 的 content/rawInput/rawOutput、终端 id、diff 内容、草稿或凭据。文本上限 65,536 个 UTF-16 码元（助手条目截断时标 `truncated`）；chip 的 path/language/command excerpt 有界为 500/100/120 个 UTF-16 码元（缩短时标 `truncated: true`）；工具摘要 4 KiB，单会话 8 MiB，单工作区/来源（有效 DSH home）50 个会话且 50 MiB，自最后一次本地更新起保留 30 天。每轮一个 JSON 文件，原子替换（临时文件 + fsync + rename），无全局索引，不引入跨进程锁。裁剪由调用方驱动、无后台定时器：控制器在激活后与 turn 结算后排队，`load` 在读取前裁剪；当其他轮次使单会话写入超过 8 MiB 时，`recordTurn` 也在写入前先标 `prefix-unavailable` 再删除最旧轮次。裁剪只删除完整的最旧轮次、再删除最旧整会话，并为仍保留的受影响记录标 `prefix-unavailable`。所有历史失败只返回或记录固定 `HISTORY_*` 代码，不阻塞会话、轮次、流式更新、审批或 Checkpoint。
- **列表、切换与记录：** `SessionController` 是唯一写入者。`session/list` 要求就绪连接且环境与连接均报告 `list` 能力，严格校验一页（最多 200 项、session id 1–128 字符、cwd/标题/时间/游标边界），已校验页面的 title/updatedAt 会保留，每页最多前 50 项再用 `HistoryStore.describe` 的本地标题/时间去充实（本地有值时才覆盖）；本地充实失败不影响 DSH 列表，迟到结果按列表 token 拒绝，没有本地记录时不伪造本地元数据。`session/switch` 要求环境与连接均报告 `resume`/`close` 能力（头部切换器仅在环境 ready 且三项能力齐备时显示）、目标不是当前会话、无运行中/准备/结算/审查轮次、无审查队列、Checkpoint 操作、发现、未结算的本地 Checkpoint I/O 或 `configPending`。`session/new` 与 `session/resume` 共用 `canSwitchSession()`，因此创建、恢复与切换在配置更新待完成时均被拒绝。切换在同一连接先成功 resume 目标，再 close 旧会话并等待真实结果：resume 成功前的任何失败保留旧投影与 sessionId；close 失败会脱敏记录并显示在已切换目标上，不假定成功。切换以 `session_changed` 取消旧审批，递增会话/操作 token，替换会话投影（sessionId、config、items、approvals、plan、usage、checkpoint、activeTurnId、error），保留连接及 `onUpdate` 订阅、草稿/chips、`draftEpoch`、语言、视图计数、工作区审查队列、发现缓存、本地 I/O 屏障和 `OperationGate` 已见集合；不调用 `invalidateInFlightOps()`，不复用断线恢复路径。只有 DSH resume 成功后才加载本地历史，按 `local`/`prefix-unavailable`/`none`/`unreadable` 显示；记录中的 `open` 轮次仅作为历史条目展示（未确认交付的用户条目按已中断显示），不恢复活动 turn、spinner 或审批。历史只在已认证投影点写入：`session/new` 成功（绑定/创建 header）、prompt 实际派发、当前会话采纳的 agent 更新（防抖，工具状态变化立即刷写）、turn 结算（最终 outcome）以及断线/dispose 中断时的强制刷写；`session/new` 与 resume 成功会绑定本地记录（header 创建不覆盖已有 header）。
- **独立清理：** `history/clear` 只调用本地历史端口的 `clearWorkspace()`（当前工作区 + 当前有效 DSH home）；不调用 Checkpoint、不发 DSH RPC，不删除 DSH 会话、`$DSH_HOME`、P3 快照、工作区文件或其他工作区数据。活动轮次中直接拒绝；宿主模态说明删除与不删除范围后删除。清理后只有控制器空闲且无审查、队列、Checkpoint/发现操作、已派发的本地 Checkpoint I/O 屏障、未完成配置/会话操作或挂起审批时，才清空当前显示并显示缺失历史提示；否则保留显示并明确告知。`checkpoint/clearAccepted` 使用自己的宿主模态，只走既有 review coordinator 的非 force global-cleanup（无目标、revision 0）删除本工作区已接受快照；待处理审查、其他 Checkpoint 操作、进行中的检查点发现或不可用的检查点存储会阻止，且绝不触碰本地历史。两个入口分别仅在宿主报告 `canClearHistory` / `canClearAcceptedSnapshots` 时显示（无 Checkpoint driver、缺少清理方法或检查点存储不可用则无已接受快照入口）；环境 ready 但两项能力皆无时不渲染会话菜单。待处理审查或其他 Checkpoint 忙状态不隐藏已接受快照入口，而由宿主拒绝。两者都以宿主模态为唯一确认点，Webview 只发送严格意图，不自行确认或改状态。
- **Webview（P4）：** 头部仅在 `env.state === 'ready'` 且 `env.capabilities.list`、`resume`、`close` 全为真时渲染会话切换器（原生 `<select>`）：列出其他会话，显示条目标题（由已校验列表页或本地历史提供；没有标题时才显示不透明 session id 的短前缀，绝不解析 id），有 `updatedAt` 时显示本地化时间；本地历史每页最多充实前 50 项，不伪造缺失值；`nextCursor` 存在时提供“加载更多”，`!canSwitch` 或加载中禁用。连接/当前会话变化时每个身份自动加载第一页一次。会话菜单仅在环境 ready 且宿主报告的 `canClearHistory` 或 `canClearAcceptedSnapshots` 至少一项为真时渲染，两个按钮分别仅在各自能力为真时显示（无 Checkpoint driver、缺少清理方法或检查点存储不可用则无已接受快照入口），都只发送严格意图；待处理审查或 Checkpoint 忙状态不隐藏已接受快照入口，由宿主拒绝。新增文案在中英文表对称；过时的“不提供文件保护或回滚”提示已改为描述 P3 的实际范围；颜色只用 `--vscode-*` 主题变量，新增控件使用 `min-w-0` 与换行、无固定宽度。

## 8. 目录与测试

下图对应当前结构。当前版本（v0.1.0）中已存在 `src/extension/checkpoint/`（真实 store/扫描、恢复引擎、冻结 Diff Provider）与 Webview `ChangeBar`，均属 P3，**已由主代理验收**；`ApprovalCard`、`ContextChipCard`、`ManualPasteBox`、`approvals.ts`、`checkpoint.ts` 也已在 `src/webview/`。P4 已加入 `src/extension/history/`（类型、键、纯投影、窄端口与 `HistoryStore`）、`src/webview/components/SessionSwitcher.tsx`、`SessionMenu.tsx` 及对应严格意图/通知辅助；选区/终端采集位于 `src/extension/context/`。`session/list`、`session/switch`、`history/clear`、`checkpoint/clearAccepted` 与 `approval/decide`、P3 `checkpoint/*`/`diff/open` 均已注册；未注入 driver 的 P1–P2 路径不启用 P3 能力。

```text
vscode-dsh/
├── docs/                       # 需求、架构与交互规范
├── package.nls*.json           # 扩展清单本地化，置于根目录
├── src/
│   ├── protocol/               # 纯 Node/TS 的 ACP 客户端（零 vscode 依赖，独立单测）
│   │   ├── agentClient.ts       # 适配器契约
│   │   └── acpClient.ts         # 官方 SDK 的 ACP v1 适配器
│   ├── shared/                 # Extension 与 Webview 共享的消息类型与常量
│   │   └── messages.ts
│   ├── extension/              # VS Code 扩展宿主代码
│   │   ├── extension.ts        # 激活入口与命令注册
│   │   ├── runtime/            # 环境探测、Windows 进程管理、能力探测、输出通道
│   │   ├── session/            # 会话控制器、轮次协调与权限桥接
│   │   ├── history/            # P4：本地聊天历史的类型/哈希键/纯投影/窄端口与 HistoryStore
│   │   ├── checkpoint/         # P3（已由主代理验收）：快照存储/扫描、恢复引擎、冻结 Diff Provider 与服务
│   │   ├── context/            # 编辑器选区与终端输出采集
│   │   └── views/              # Sidebar WebviewViewProvider + Editor Panel Manager
│   └── webview/                # React + Tailwind 前端
│       ├── main.tsx
│       ├── i18n/               # zh-CN / en 文案字典
│       ├── store/              # 状态管理
│       └── components/         # 含 ApprovalCard、ContextChipCard、ManualPasteBox、Markdown、ChangeBar（P3）、SessionSwitcher 与 SessionMenu（P4）等
├── test/                       # 单元、协议契约与 VS Code 集成测试
├── package.json                # VS Code 扩展清单（命令、视图、快捷键、配置项）
├── LICENSE                     # MIT
└── README.md / README.zh-CN.md
```

Extension 使用 esbuild，Webview 使用 Vite + React + Tailwind，使用 Vitest 测试纯模块，VS Code 扩展宿主测试验证真实视图和编辑器行为，使用 `@vscode/vsce` 构建 VSIX。

### 最低回归矩阵（扩展层验收用例与当前证据状态）

下表定义扩展发布前**必须执行**的用例及判据。状态列严格区分“纯模块/SSR 单测”、“MockAgentClient 宿主桥接证据”与“真实 CLI / 真实 VS Code Extension Host 证据”，**不宣称未运行或未覆盖的检查已通过**。截至 2026-12-29 P3 最终验证：默认 `npm test` 通过 **18 个文件 / 308 个用例**（2 个 live 文件与 2 个用例按设计跳过），明确包含 `p3Webview.test.tsx` 25、`sessionCheckpoint.test.ts` 56、`checkpointStore.test.ts` 30、`checkpointService.test.ts` 10、`checkpointScanner.test.ts` 14、`checkpointRestore.test.ts` 18，直接 P3 用例合计 153；另有 `sessionTurns.test.ts` 2 个 P3 引擎用例；自动 JSX 与 include 已在仓库配置中固定。P1 live、P2 真实审批门禁、VS Code 1.151.1 与 1.93.0 Extension Host 集成（含真实 P3 引擎/原生 Diff/恢复、旧 restore settling 与零变更 marker 夹具）本轮均通过；P2 历史首轮 `draft.text` 非空失败（1.151.1 实际 `he`）及未定位根因仍保留在 [P2 验证报告](./archive/p2-validation.md)。**P3 已由主代理复核并验收**；独立 focused critic 对代码/测试无阻塞，唯一文档准确性阻断已在本轮收口，已关闭项与残余边界见下方与 [P3 最终验证报告](./archive/p3-validation.md)。P4 的实际执行结果、待完成项、未跑项与证据边界见 [P4 验证记录](./archive/p4-validation.md)；P4 不改写上述历史数字。

| 场景 | 必须观察到的结果 | 当前状态与证据边界 |
|---|---|---|
| **真实工具审批：`allow_once` / `reject_once` / 等待中 `cancel`（P2 审批 UI 硬前置）** | 真实工具允许只生效一次且副作用可核对；拒绝不产生目标副作用；等待中取消释放挂起请求、本轮结算取消且后续轮次可继续 | **已执行通过（运行时层）**。隔离 `DSH_HOME`/越界目录下真实 `write` 审批 4 轮全部 attempt=1 通过（[硬门槛报告](./archive/p2-permission-validation.md) 两次运行 + [P2 报告 §2.2](./archive/p2-validation.md) 本次复测均通过，残留 0）。Webview→宿主审批消息与视图丢失取消另在真实 Extension Host 中以真实 WebviewPanel + `MockAgentClient` 验证通过。尚未合并为“VS Code 内真实 CLI 审批弹卡并点击按钮”的单条端到端用例 |
| 未信任、缺 CLI、路径带空格、未知版本、缺凭据 | 无未授权启动；发现与鉴权分离；不可用能力有降级；明确凭据证据才显示 `auth_missing` | **部分纯模块覆盖，扩展宿主待执行**。`dshLocator.test.ts` 覆盖路径/Node 校验；真实 VS Code 未信任窗口、缺 CLI UI 流程及 `internalError` 下不误报缺 Key 尚未做扩展宿主实测 |
| 真实 Prompt、仅提交整段消息、配置变化、无历史恢复 | 可停止；不假装逐 Token；配置原样往返；不伪造旧消息 | **PoC 部分观测，扩展 UI 待执行**。PoC 已观测单块正文返回、`set_config_option` 往返、resume 不重放历史、首段前取消；扩展聊天界面、长输出/工具中取消与显式 resume/new 交互待测 |
| 两视图同时发送或审批、停止时待审批、断线重连 | 每种副作用最多一次（单 Extension Host 内）；无悬挂等待；`interrupted` 不重发未知结果请求；显式恢复或新建 | **部分执行通过，含保留项**。单测（`sessionTurns` 18、`sessionApprovals` 18，共 36 用例，其中 `sessionTurns` 含 2 个 P3 引擎用例）覆盖轮次锁、`operationId` 去重、审批单次决定与桥接竞态；P1 live 实测断线 `interrupted` 不重发与显式 `resume`；真实 Extension Host 验证双视图 1 会话 JSONL、真实 Webview 伪造/重复审批消息拦截、编辑器/侧栏可见性计数 2→1→2→1→0→1→2，以及视图丢失取消（decider 以 `cancelled` 释放、`view_closed`、不发 `session/cancel`、轮次不结算）。历史首轮双版本各 1 次 `draft.text` 非空失败（1.151.1 实际 `he`）根因未定位；收尾断言把启动为空与选区前后不变分开，本次双版本通过，不能据此宣告根因解决（见 P2 报告 §4）。两个 Webview 同时点击审批按钮的实机并发仍未单列集成断言。多窗口互斥不作承诺 |
| 有/无 Shell Integration、短命令、未知退出码、大量输出 | 从开始读取，缓存有界；未知退出码不算失败；不擅自发送 | **真实 Shell Integration 已实跑；Webview 按钮仅单测**。`terminalContext.test.ts` 30 用例覆盖开始即读、ANSI 清理、尽力脱敏（含跨 chunk/换行、容量截断下的多行引号秘密及 `curl -u`）、有界缓存、未知退出码、非零失败摘要及手动粘贴边界，合成输入精确验证 `exitCode === 7` 原样传递；真实 Extension Host 使用真实 `pwsh.exe`、等待 `shellIntegration`、执行标记与 `cmd.exe /d /c 'exit 7'`，由宿主命令附加唯一失败 chip，精确断言平台上报的非零 `1`，验证终端关闭清空、重复附加不重复、默认关闭与 `scope: application`。Webview 显式按钮只发送严格两键意图且不自动发送，由 `terminalEntry.test.tsx` 5 用例覆盖；仍无面板内采集开关/状态，未在真实宿主中点击该按钮（见 P2 报告 §3.4–§3.5、§5） |
| 工具通知迟到、脚本批量增删改、原有未提交文件、取消后已有写入 | 首次写入前已有基线，轮末差异可查，恢复后字节一致，扩展不动 Git 暂存区 | **P3 引擎/控制器已实现并有单测与真实宿主夹具证据，已由主代理验收**。真实 store/扫描/恢复测试覆盖未提交字节、A/M/D/rename、取消与恢复不改 Git；真实 Extension Host P3 夹具以 MockAgentClient 驱动真实引擎/原生 Diff/磁盘，断言 Prompt 前 sealed baseline、A/M/D review、3 项字节恢复、无存储失败关闭与启动发现失败关闭。该夹具自建服务/控制器、不经过生产 `activate()`、无真实 CLI + 实际 ChangeBar 点击的 P3 组合 E2E。完整证据见 [P3 最终验证报告](./archive/p3-validation.md)；P1/P2 无 driver 路径不显示相关保护状态 |
| 脏文档、外部保存、删除后同名重建、符号链接、目录联接、伪造文件 ID | 拦截冲突或越界；整轮预检失败零写入；发送前脏文档不建立基线、不发送 Prompt | **已实现并有模块与真实宿主证据，已由主代理验收**。恢复预检对真实脏 TextDocument、外部改写、同名重建、目录联接、非普通文件、伪造 ID/额外字段做阻断或零写入，已由 `checkpointRestore` 18 例与真实宿主夹具覆盖；发送前 `createBaseline` 先 await 宿主脏文档 adapter，脏文档时零 baseline/零 Prompt/保留草稿，保存后可重试，adapter 异常失败关闭。该路径已由 `checkpointService` 与真实宿主夹具覆盖。P3 已由主代理复核并验收；§4 所列前次两项及本轮旧 restore/零变更 marker 问题已关闭，不是旧 P3-B1 |
| 存储已满、扫描中变动、超限文件、恢复中途失败、崩溃重启 | 无完整基线不发送（P3）；未覆盖项不自动恢复；部分失败有清单和日志；P1–P2 崩溃重启不自动重发 | **部分实现并已有真实宿主证据，已由主代理验收**。模块测试覆盖 ENOSPC/EACCES/预算耗尽、扫描中变动、超限/二进制/敏感排除与恢复中途失败的四桶结果；真实引擎在无安全存储或脏文档时不发送 Prompt，启动发现只读、显式恢复与 `restart_recovery` 来源已由真实宿主夹具覆盖（MockAgentClient）。前次无旧连接 ready 重连 busy、marker 初始化并发降级及本轮旧 restore/零变更 marker 竞态已关闭并回归；另有底层 Promise 永不 settle 时保持 settling（fail-closed）、GC 并发、最终系统调用 TOCTOU 与跨窗口互斥边界未关闭；不能用 PoC 历史样本替代扩展验收 |
| **P4 会话列表、同连接切换与本地历史** | 列表按 `list`、切换按 `resume` + `close` 门控（头部切换器仅环境 ready 且三项齐备时显示）；分页严格校验且迟到结果不覆盖；新建/恢复/切换在 `configPending` 时均拒绝，切换还需无活动轮次、审查以及 Checkpoint/发现/本地 I/O 忙条件，先 resume 目标再观察旧 close；resume 失败无半切换；旧审批以 `session_changed` 取消；只替换会话投影并保留连接/草稿/语言/视图/审查队列/发现缓存/I/O 屏障/OperationGate；resume 成功后才加载本地历史，缺失/损坏/前缀缺失明确提示，open turn 不恢复活动状态；历史只在认证投影点写入，失败不阻塞 DSH | **有模块/控制器/Webview 测试，集成套件新增真实 CLI 夹具。** `sessionList`、`sessionSwitch`、`sessionHistoryRecord`、`historyStore`、`historyProjection`、`historyKeys`、`p4Messages` 与 `p4SessionControls` 覆盖能力门禁、页面校验/50 项本地充实/游标、迟到 token、配置交错、resume/close 失败、审批取消、投影保留/替换、原子写入/裁剪/只读未知版本/损坏保留、记录点与显示状态。集成套件通过真实 `DshRuntime` + CLI 执行 `session/new` → `session/list` → `session/switch`（真实 resume/close）→ 本地历史加载，不发送模型 Prompt，且自建 controller/runtime、不经过生产 `activate()`；实际执行与环境结果见 [P4 验证记录](./archive/p4-validation.md)。P4 未新增 live 模型或模型驱动审批测试；真实产品 Webview 点击的列表→切换→关闭流程未执行，实际执行结果以验证记录为准 |
| **P4 本地历史清理与已接受快照清理** | 两个入口相互独立、各有宿主模态与影响说明，分别由宿主 `canClearHistory`/`canClearAcceptedSnapshots` 能力显示（无 driver/存储则无已接受快照入口，两者皆无则无菜单），待审/忙状态由宿主拒绝；`history/clear` 不调用 Checkpoint/DSH、不删 DSH 会话/`$DSH_HOME`/P3 快照；活动轮次拒绝，空闲才清空显示，否则保留并告知；`checkpoint/clearAccepted` 只走 non-force global-cleanup、待审阻止且不动本地历史；Webview 不确认、不提供 force | **有模块/控制器单测与共享消息/文案测试；生产组合根接线为代码核对。** `sessionHistoryClear`、`sessionSnapshotClear`、`p4Messages` 与 `p4SessionControls` 覆盖独立端口、确认前状态检查、模态取消与重置失效、后台变忙保留显示、存储失败固定代码、待审快照阻止、non-force 调用、严格意图与中英文案对称（含宿主标签）。`extension.ts` 中两个入口的宿主模态与结果提示（`reportHistoryClear`/`reportAcceptedSnapshotClear`）已接线，但没有直接触发生产 `activate()` 路径覆盖这两个入口的自动化断言。实际执行结果见 [P4 验证记录](./archive/p4-validation.md)；真实产品 Webview 点击清理按钮→宿主模态的组合流程未执行 |
| **P4 320px 真实布局探针、主题与双语** | 构建后的产品 Webview bundle 在真实 WebviewPanel 的 320px iframe 中分别以 `en`/`zh-CN` 代表性长内容状态渲染：viewport 为 320、documentElement/body 无水平溢出、无可见元素越出视口、存在可见交互控件；颜色仅 VS Code 主题变量；中英键对称、过时“不提供文件保护/回滚”提示已修正 | **探针已加入 Extension Host 集成套件；执行结果与版本见 [P4 验证记录](./archive/p4-validation.md)。** 探针使用测试夹具注入代表性快照并替换 `acquireVsCodeApi`，不是真实产品会话/清理点击流程；它不打开会话菜单（因此菜单展开后的布局与两个清理按钮未测量）、不点击切换器或“加载更多”、不执行清理，也不验证缺失/不可读历史提示、主题/缩放、屏幕阅读器或键盘顺序。`p4SessionControls.test.tsx` 的 SSR/逻辑断言只覆盖能力门禁、原生 select/按钮、禁用/加载更多、键对称、无固定宽度类与严格意图；主题颜色由新增控件类名映射 VS Code 变量，探针不单独断言颜色。人工浅色/深色/高对比度主题、缩放、屏幕阅读器与完整键盘焦点顺序检查未执行，保留为未测项，不能以 SSR 或布局探针替代 |