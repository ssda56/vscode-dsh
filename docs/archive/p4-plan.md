# P4 产品完善实施计划（R3 + R7）

> 状态：实施计划，尚未完成、尚未验收。分支 `feat/p4-product`，开工基线 `e2803c3`。最终完成情况以代码、测试和后续 `docs/p4-validation.md` 为准；本计划不把拟定入口、测试或结果写成既成事实。

主代理提供的开工基线为默认测试 611 通过 / 2 跳过、typecheck 和 build 通过、`git diff --check` 干净。实施后不得减少既有通过用例，不得删除、跳过或弱化测试，也不得提高超时来掩盖问题。

## 1. 目标与范围

P4 补齐 R3 的完整会话列表、同工作区会话切换和本地持久历史，并完成 R7 的窄屏、主题、双语和本地数据清理可用性。现有行为、安全约束和 P3 持久化格式保持不变；两视图继续由同一个 `SessionController` 和完整快照驱动，切换与清理不另起会话或本地状态。

**范围内：**

- R3：按 ACP 实际声明的能力列出会话；在同一连接上先 resume 目标、再 close 旧会话；按工作区保存并展示本地历史。标题和时间只使用本地可得数据，不解析不透明 session id，不把 DSH resume 当作聊天回放。
- R7：头部会话切换器与会话菜单；独立的本地历史清理、已接受快照清理入口，确认前说明影响；中英文案、主题变量和 320px 布局覆盖；遵守隐私最小化。
- 保持 P3：`checkpoint/*` 格式、存储目录、审查/恢复语义和既有安全门禁不回退；历史存储与清理不重写 Checkpoint。

**范围外：** P5 发布、MIT、VSIX 与 Marketplace 工作；修改或删除 DSH 会话、`$DSH_HOME` 或模型凭证；逐 Token 回放、旧轮次选择性回滚、把本地记录恢复成活动 turn；多会话并行、多根/远程工作区和跨 VS Code 窗口互斥保证。

**交付纪律：** 改动保持渐进；实现任务不提交、不推送、不暂存，由主代理验收后处理。默认测试、typecheck、build 和相关集成检查必须实跑并记录；不预填通过数字。不得改写 P0–P3.5 的历史验收记录。

## 2. 设计决定 H1–H5

### H1 · 独立本地历史模块

- 新增纯 Node 的 `src/extension/history/`：`historyTypes.ts`（模式类型）、`historyKeys.ts`（sha256 键）、`historyProjection.ts`（只做投影，不接触文件、VS Code 或 controller）、`ports.ts`（仅类型的窄端口）、`historyStore.ts`（文件系统）。
- 键与布局：`workspaceKey = sha256(规范化 realpath 的工作区根)`；`sourceKey = sha256('dsh-acp\0' + 规范化的有效 DSH home)`；`sessionKey = sha256('vscode-dsh.history.v1\0' + workspaceKey + '\0' + sourceKey + '\0' + sessionId)`。有效 DSH home 为 `process.env.DSH_HOME ?? ~/.dsh`，`sourceKind` 固定为 `dsh-acp`；不得用 CLI 版本、安装路径或随机 `connectionId` 充当来源。
- 根目录使用与 P3 检查点相同的存储来源 `(context.storageUri ?? context.globalStorageUri)` 下的同级 `history` 目录，布局为 `history/v1/workspaces/<workspaceKey>/sources/<sourceKey>/sessions/<sessionKey>/header.json` 与 `turns/<turnId>.json`。无可用存储根时失败关闭，不回退临时目录，也不阻塞 DSH。目录名均为哈希，原始 `sessionId` 只写入 `header.json`。
- 每个文件都带 `schemaVersion: 1`。`header.json` 保存 `workspaceKey`、`sourceKey`、`sessionId`、`sourceKind: 'dsh-acp'`、`createdAt`、`localCoverage: 'locally-contiguous' | 'prefix-unavailable'`；turn 文件保存 `turnId`、`startedAt`、`updatedAt`、`outcome: 'open' | 'completed' | 'cancelled' | 'failed' | 'interrupted'`、`thoughtOmitted: true` 和白名单 `items`。新于当前实现或未知的版本只读保留，绝不解释；损坏、未知字段和 I/O 错误均严格拒绝。
- 条目只允许既定三类：user 的 `id/turnId/type/at/text/delivery('unknown'|'sent'|'failed'|'interrupted')/chips`，chip 仅含 `kind/path?/line?/language?/commandExcerpt?/exitCode?/truncated?`；assistant 的 `id/turnId/type/at/text/truncated?`；tool 的 `id/turnId/type/at/toolCallId/summary`，summary 仅含 `title?/name?/kind?/status?/locations?/incomplete?`，location 仅含 `path/line?`。
- 永不落盘：思考正文、`ToolCall.content/rawInput/rawOutput`、终端 id、diff 内容、`ContextChip.content` 或 cwd、草稿文本、凭证。日志不记录密钥、完整提示词或终端正文；历史失败只记录脱敏的固定代码，不记录原始异常、路径或正文。
- 边界：文本不超过 65,536 个 UTF-16 代码单元，超出截断并置 `truncated: true`；tool summary 不超过 4 KiB，title 不超过 200 字符、name 不超过 100 字符，最多 8 个 location、每个 path 不超过 500 字符，每条 user 消息最多 32 个 chip。单会话不超过 8 MiB；单工作区最多 50 个会话且不超过 50 MiB；保留期为最后一次本地更新起 30 天。
- turn 文件按临时文件 + fsync + rename 原子替换，不使用全局索引、generation 或每写入者索引。裁剪只删除整轮最旧 turn，再删除整会话，并为仍有记录的受影响会话把 header 标成 `prefix-unavailable`；不制造空洞，不保留不完整 turn。无后台定时器，只在激活、加载前和 turn 结算后检查，时钟可注入。
- CLI 拒绝恢复活动会话，因此同一会话最多一个活动写入者；单 turn 文件与原子替换避免共享索引，不引入跨进程锁，也不承诺跨 VS Code 窗口互斥。
- 会话列表的本地标题/时间只从本地记录读取或由已保存的白名单字段派生；没有本地记录时留空，不根据 session id、CLI 版本或连接信息猜测。
- 读取结果只分：`none`（无记录、已过期或已清除）、`local`（turn 与覆盖范围）、`unreadable`（模式、损坏或 I/O；文件原样保留）。历史错误只降级本地历史能力，不得阻塞 DSH 会话、turn、流式更新、审批或 Checkpoint 操作。

**选择理由：** DSH 记录与扩展本地展示职责分离，切换不能依赖 DSH 回放；每 turn 一个原子文件避免全局索引双写，并按 turn 安全裁剪；严格读取、保留未知版本和失败隔离能把本地损坏限制在历史能力内，同时不改变 P3 存储。

### H2 · 严格消息与状态扩展

- 新增四个严格 Webview 意图：`session/list {operationId, cursor?}`、`session/switch {operationId, sessionId}`、`history/clear {operationId}`、`checkpoint/clearAccepted {operationId}`。键集合封闭，除列出的键外不接受任何字段；路径、命令、内容、时间、能力标志均不得由视图提供。
- `SessionState` 新增 `sessionList`（`status: 'idle'|'loading'|'ready'|'error'`、`items: [{sessionId, cwd, title?, updatedAt?, coverage?}]`、可选 `nextCursor`/`message`）、`history`（`coverage: 'none'|'local'|'prefix-unavailable'|'unreadable'`）、`canSwitch: boolean`、`canClearHistory: boolean`。保留既有 `historyUnavailable`，旧调用方仍可读取；新字段只表示宿主确认的状态。
- 每个操作使用既有 `createSessionOperationId()` 生成 operation id，并经 `OperationGate.register` 注册去重、校验和过期拒绝。迟到的列表、切换或清理结果不得覆盖较新的 token；能力、目标、忙碌状态和清理影响均由宿主重新判断。

**选择理由：** 扩展现有版本化快照和严格消息通道，可复用已证明的去重与迟到回调防护；只加必要字段、不开放通用主机命令，Webview 就不能伪造会话状态或请求删除任意数据。

### H3 · 会话列表、切换与历史记录

- `listSessions(cursor?)` 需要就绪连接和 `capabilities.list`。严格校验一页最多 200 项、session id 长度为 1–128；向 `HistoryStore.describe` 取本地标题/时间，最多充实 50 项；提交 `sessionList`，迟到的结果按 token 拒绝。失败只把列表状态置为 `error` 并给通用消息，不改变其他会话状态。历史不可用不得让 DSH 列表失败。
- `switchSession(sessionId)` 要求 `canSwitchSession()`、`!configPending`、`capabilities.resume`、`capabilities.close` 且目标不是当前会话。它必须显式检查 `configPending`：不能与未完成配置操作交错，也不能留下可被旧配置回调应用的投影。
- 切换顺序：在同一连接上先成功 resume 目标，再 close 旧会话；close 的真实 RPC 结果必须被观察，失败要脱敏记录并呈现给用户，不能假设旧会话已经关闭。目标 resume 成功前发生任何失败，旧的会话投影和当前 `sessionId` 都保持不变，不出现半切换；resume 成功后旧 close 失败也不能伪装成关闭成功。
- 目标 resume 成功后设置 `hadReadySession`，并把 `state.sessionId` 指向目标，再按 H3 的状态规则完成目标投影与本地历史加载；旧 close 失败只作为目标切换后的可见降级，不回滚或伪装成成功。
- 保留连接及其 `onUpdate` 订阅、草稿与 chips、`draftEpoch`、语言、视图数量、工作区级审查队列、发现缓存、本地 I/O 屏障和 `OperationGate` 已见集合。替换或拆除会话投影：sessionId、config、items、approvals、plan、usage、检查点投影、activeTurnId、error；以 `session_changed` 取消待处理审批，递增 session operation token 与 session token 以拒绝迟到回调。不得调用 `invalidateInFlightOps()`；不得复用断线恢复那条保留旧 session id 并降级为 `resume_available` 的路径。
- 通过 resume 或切换恢复上下文成功后，才加载本地历史并据结果显示。存在本地记录时显示记录；`none`/`unreadable` 显示明确文案，不伪造也不回放；`prefix-unavailable` 保留“更早消息不可用”的提示。记录中的 open turn 只显示为未完成，不恢复活动 turn、spinner 或审批按钮。
- 只在已认证的投影点记录历史：`session/new` 成功时创建/打开 header；prompt 实际派发时写入 delivery 为 `unknown` 的 user 项；当前会话采纳的 agent 更新经防抖写入，并在工具状态变化、turn 结算、断线和 dispose 时强制刷新；turn 结算写入最终 outcome，并把实际交付状态记录为 `sent`、`failed` 或 `interrupted`。切换后的旧会话迟到更新不得写入新会话或旧记录。
- 本地历史写入与加载失败不阻塞会话主流程。断线仍按既有规则中断活动 turn 且不自动重发；历史记录不能改变审批、文件审查或 turn 锁的权威状态。

**选择理由：** 同连接先 resume 后 close 同时满足目标上下文和 CLI 不恢复活动会话的限制；先成功再提交可避免半切换。显式保留经审查的宿主状态、只替换会话投影，并让新操作避开旧配置操作，可避免跨会话串状态和迟到写入。

### H4 · 两个独立清理入口

- `history/clear` 只清理当前工作区、当前有效 DSH home 对应的扩展本地历史，完全独立于 Checkpoint 驱动和 DSH：不调用 checkpoint 操作、不发 DSH RPC，不删除 DSH 会话、`$DSH_HOME` 或 P3 快照。宿主在确认前说明删除的是扩展保存的本地聊天历史，以及不会删除 DSH 会话、P3 快照或其他工作区数据；中英文文案与实际范围一致。
- 清理后重新检查状态：仅当 controller 空闲且没有 review、队列或 Checkpoint 操作时，才清空当前显示条目并显示缺失历史提示；否则保留当前显示，并明确告知本次未清空显示。清理确认与执行之间如果状态变忙，也走保留路径，不打断 turn 或审查。
- `checkpoint/clearAccepted` 是独立入口，使用自己的确认文案，只通过既有 review coordinator 的 global-cleanup 路径删除本工作区已接受快照，非 force；仍有待处理审查时由既有路径阻止。它绝不触碰本地聊天历史。两个入口分别展示各自结果和禁止/失败原因，不把任一操作的成功当作另一项完成。

**选择理由：** 聊天历史与文件审查快照的归属、风险和执行路径不同，分开后“清理历史”不会误删恢复数据，“清理已接受快照”也不会让聊天记录消失；执行前再判忙碌状态，可避免清理界面覆盖正在运行或待审查的会话。

### H5 · 会话切换器、双语与窄屏

- 头部加入会话切换器，沿用 `ConfigSelect` 的原生 select 模式；仅当 `env.capabilities` 的 list、resume、close 全为 `true` 时显示。列出其他会话，有本地标题/时间时才展示；`nextCursor` 存在时提供加载更多；`!canSwitch` 时禁用切换。cwd 等字段由宿主快照提供，不解析 session id。
- 会话菜单提供“清理本地聊天历史”和“清理已接受快照”，按钮只发送 H2 的严格意图，不在 Webview 内二次确认；以宿主模态确认作为唯一确认点，并按 `canClearHistory` 及宿主返回状态决定可用性。Webview 不自行切换会话、清空消息或更改历史状态。
- 所有新文案同时加入中英文 label 表，保持键集合对称；修正仍声称不提供文件保护或回滚的过时提示，使界面与已实施的 P3 一致，但不改写历史验收文本。颜色继续只用 VS Code 主题变量，不硬编码；新增区域不设固定宽度，使用换行和 `min-w-0` 适配窄屏，保留键盘顺序、焦点可见性和语义名称。
- 增加并执行 320px 真实布局探针，检查包含切换器和会话菜单的头部在 320px 下可操作、必要控件不被裁切且页面不产生水平溢出。探针必须来自真实渲染环境；jsdom 或模拟宽度只算逻辑单测，不能冒充真实布局测量。

**选择理由：** 原生 select 和单一宿主确认延续现有可访问性与安全边界；静态文案对称测试和主题变量约束可防止仅一种语言或主题可用；真实渲染测量才能发现固定宽度、最小内容宽度和弹出层裁切。

## 3. 批次顺序与验收

| 顺序 | 批次 | 交付与验收 |
|---|---|---|
| 1 | 历史核心 | 交付 H1 的类型、键、纯投影和类型端口及单测。验收：模块不依赖文件、VS Code 或 controller；键仅由契约中的稳定输入决定；投影往返保留允许的展示字段与截断信息；边界、禁用字段过滤和 schema 严格性有精确测试。 |
| 2 | 历史存储与消息 | 交付 `HistoryStore`、严格解码、原子写入/裁剪、受控时钟和 H2 严格消息与状态字段及单测。验收：失败写入不替换旧文件；损坏、未知字段和新版本不被改写或解释；裁剪只删除整轮/整会话并正确标覆盖范围；无后台定时器；意图键集合封闭、旧 `historyUnavailable` 兼容且其他既有意图不变。 |
| 3 | Controller 会话 | 交付列表、切换、历史记录与恢复展示。验收：只按能力布尔放行；严格校验列表并防止迟到结果，有本地记录才充实标题/时间；切换的 `configPending`、先 resume、旧 close 失败可见、状态保留/替换、`session_changed` 和 token 失效均有竞争测试；不存在半切换或断线回退路径复用；历史只在认证投影点写入，读取各状态不伪造、不恢复活动 turn，历史失败不阻塞主流程。 |
| 4 | Controller 清理 | 交付两个清理意图、宿主确认和完成反馈。验收：历史清理不调用 Checkpoint/DSH、不删除 DSH、`$DSH_HOME` 或快照；空闲/忙碌/确认后变忙时分别保留或清空显示并有说明；已接受快照清理走既有 non-force global-cleanup，待审查时被阻止且不动本地历史；中英文影响说明与实现一致。 |
| 5 | Webview、宿主测试套件与文档 | 交付切换器、菜单、双语、布局修正、宿主确认流程、真实 320px 探针，以及最终文档更新和验证记录。验收：重跑相关组件/宿主测试；能力门禁、加载更多、禁用态、键盘可用、两种语言键对称；确认只由宿主完成；主题只用变量；探针结果如实记录。同步 AGENTS.md、两份 README、requirements.md、architecture.md、ui-ux-spec.md 的 P4 表述，并在已有证据后产出 `docs/p4-validation.md`；不改写历史验收结论。 |
| 6 | 集成 | 运行默认测试、typecheck、build、相关真实 Extension Host/CLI 与布局检查，并做 `git diff --check`。验收：既有用例全部保持通过且没有新增跳过、删除或超时放宽；两个视图对列表、切换、历史、清理结果一致；切换期间和之后的轮次/审查不串会话；P3 存储及关键门禁回归通过；每项数字有命令和时间可复现，未跑项不冒充通过。 |
| 7 | 复核 | 由只读 critic 复核代码、测试、安全边界、文档准确性和证据。验收：阻塞项修复并重跑受影响检查；没有未解决的代码、隐私或文档阻塞；验证记录中的数字可复现且所有未跑项写明原因和替代证据边界；主代理复核后才可接受。 |

### 3.1 验证层次

- 纯单元：投影、键、边界、截断、模式拒绝、过滤禁用字段；不把文件、VS Code 或 controller 依赖带入纯核心。
- 文件存储：用临时存储根与注入时钟验证原子替换、失败保留、只读未知版本、裁剪和覆盖范围；损坏输入必须原样，不写回“修复”。
- Controller 竞争：用延迟 Promise 覆盖配置、resume、close、列表、历史读取、turn 结算/断线/清理的交错；证明 token 与忙碌门禁防住旧回调。
- Host/Webview：严格意图键集合、能力门禁、宿主确认与中英文案、键对称、禁用/加载更多/键盘行为和完整快照同步；Webview 测试不替代宿主权限验证。
- 真实环境：实际 Extension Host/渲染中的 320px 探针与可用的 CLI 路径；只有实际执行后才报告布局、会话操作或组合流程结果。
- 静态与回归：默认测试、typecheck、build、相关集成测试及 `git diff --check`；记录命令、实际结果和未跑原因，不用测试数量预估代替实跑。

### 3.2 完成判据

- R3：会话列表、同工作区会话切换和本地历史只按实际能力可用；切换不出现半状态，旧 close 失败可见；本地缺失、部分缺失和损坏不被伪造或解释成 DSH 回放。
- 两视图：列表、切换、历史加载、清理结果和忙碌状态保持一致；Webview 不持写权威会话状态，旧会话迟到更新不落入当前视图。
- R7：两个清理入口影响说明先于确认且互不误伤；中英文案与主题变量可用；320px 真实探针实跑并有记录，无法实跑则明确未测。
- 安全与兼容：P3 存储格式、密钥、完整提示词/终端日志禁令、审批/审查门禁及既有测试不回退；默认测试没有新增跳过或弱化。
- 证据：代码、测试、真实环境结果与文档表述一致，未跑项和剩余风险可追踪，且不把 P5 或未实际执行的检查写成已完成。

## 4. 隐私与日志边界

- 本地历史只保存 H1 白名单中的展示字段，并按既定上限截断；不保存原始工具参数/结果、思考正文、diff、终端 id、ContextChip 内容或 cwd、草稿、凭证。
- 日志只记录脱敏的固定历史错误代码；任何路径都不记录密钥、完整提示词或终端正文。宿主错误提示给用户可见的通用/固定文案，诊断不复制原始载荷或原始异常。
- 历史存储不是 DSH 数据，也不是 P3 快照；清理只删除对应入口声明的数据。session id 不参与路径解析，不因历史键、列表刷新或清理而删除 DSH 或文件恢复数据。

## 5. 主要风险与控制

| 风险 | 控制与验收证据 |
|---|---|
| `canSwitchSession()` 未检查未完成配置，切换后旧配置结果可能落到新会话。 | 在任何切换前显式要求 `!configPending`；对在途/迟到配置操作与切换交错写单测，并断言切换失败时旧状态完整。 |
| `AcpClient.closeSession` 在 RPC 结束前移除本地跟踪，close 失败可能被当成已关闭。 | 等待并检查真实 close 结果；失败脱敏记录并提示用户，不报告关闭成功。测试覆盖 reject/迟到响应及 resume 成功但 close 失败的状态。 |
| 旧列表、resume、close、历史读取或更新迟到，覆盖新会话。 | 递增两类 session token；保留 OperationGate 已见集合，不调用 `invalidateInFlightOps()`；历史读取只在 resume 成功后开始；用延迟 Promise 交错的单测证明旧回调无效。 |
| 本地历史损坏、I/O/空间不足或来自更新版本，被误当成空历史而重写，或阻塞 DSH。 | 严格读取；未知字段/新版本/损坏原样保留；`none`、`unreadable`、`local` 分离；写入/加载异常只降级历史并记录固定代码，用故障注入测试证明会话、turn、审批和 Checkpoint 不受阻。 |
| 裁剪误删未完整 turn，或时钟/并发导致结果不确定。 | 仅按完整 turn/会话删除，保留更新后重新评估覆盖范围；无定时器、时钟注入；裁剪与加载/写入/结算的交错有确定性测试，不把过期或裁剪结果当作 DSH 状态。 |
| 320px、主题或双语只在逻辑测试中“看起来可用”。 | 使用真实布局探针和实际宿主环境；主题仅用变量，中英 label 键对称有门禁；人工主题/辅助技术检查单列为待跑事实，不用单测代替。 |
| 清理确认后会话变忙或仍有审查，导致显示被错误清空。 | 确认与执行都重新检查空闲、review、队列和 Checkpoint 操作；不空闲保留显示并告知。已接受快照清理继续受 non-force 和待审查阻止约束。 |

## 6. 未跑项与交付口径

以下不是自动通过项，只有实际执行才能记为通过：若真实 320px 探针的宿主/渲染环境不可用，写明原因及已完成的逻辑/宿主替代覆盖，不报告已测量；人工浅色、深色、高对比度主题视觉、缩放、键盘顺序与屏幕阅读器检查如未执行，各自记录未跑；真实 CLI 与产品 Webview 点击组合的列表→切换→关闭→本地历史流程若缺少可用 CLI/凭证/宿主条件，记录未跑，不拿 mock 宿主夹具或模块测试替代。

最终报告必须列出实际运行的命令、结果、改动路径、可复现的验证记录和剩余风险。计划中的 H1–H5 只有在对应实现、测试和必要的手工/真实环境证据完成后才算完成；任何未实现或未跑项都必须在 `docs/p4-validation.md` 如实保留。
