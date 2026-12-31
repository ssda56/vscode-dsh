# DSH for VS Code (`vscode-dsh`) — 需求规格与 MVP 蓝图 · v1.1 技术评审版

> **状态：v0.1.1 开源版本**，覆盖 P1–P6.3–P6.6，采用 MIT 许可证，源码公开于 `ssda56/vscode-dsh`。P2/P3 为内部原型验收；P4 已实现并合并；P5 的原始完整验证门槛未完成。当前范围、验证、安全限制与剩余未跑项见 [P6 验证与发布检查](./archive/p6-validation.md)。下文保留原始需求与历史阶段验收文本作为设计记录。

## 1. 产品定位

做一个原生感的 VS Code 编程助手，而不是嵌入 DSH 网页。DSH 负责模型调用、工具执行和运行时权限策略；扩展负责编辑器上下文、交互、变更审查与受保护的文件恢复。用户不需要在扩展里再保存一份 API Key。

首版面向 **Windows 本地、受信任、单文件夹工作区**。**单个 Extension Host 实例内**一个工作区最多复用一个 CLI 进程，一次只运行一轮任务；侧边栏和编辑器标签页展示同一会话，不是两个 Agent。每个 VS Code 窗口拥有独立的 Extension Host，**同一工作区在多个 VS Code 窗口同时打开时，首版不承诺跨窗口互斥**（各窗口可能各自启动 CLI 进程并并发修改工作区或操作同一会话），使用时应避免多窗口同时操作同一工作区。空窗口、多根、远程或虚拟工作区只展示范围说明，不猜测工作目录。

## 2. 兼容性与证据边界

| 本机评审基线 | 对设计的影响 |
|---|---|
| Node.js 24.21.0 / npm 11.19.0 | 原探查记录，不作为所有未来 CLI 的最低版本；安装前核对目标包的 Node 要求 |
| 独立 CLI `@deepseek-ai/dsh@0.1.5-rc.3` / ACP SDK 1.4.0 | 首个适配目标，启动 `dsh --profile acp`，按能力启用功能 |
| DSH Desktop 0.4.0-rc.1 | 与 CLI 版本不同，不调用桌面内置入口，不修改 `desktop` profile，不承诺不同版本的数据互通 |
| VS Code 1.151.1（本机）/ 1.93.0（`@vscode/test-electron` 缓存）/ `@types/vscode` 精确固定 `1.93.0` | 清单 `engines.vscode` 暂不提高，保持 `^1.93.0`；开发类型精确固定 `1.93.0` 以防类型漂移掩盖低版本 API 越界。1.151.1 与 1.93.0 Extension Host 集成均已实际执行：历史首轮各出现 1 次草稿文本非空断言失败（1.151.1 当时实际值为 `he`），根因未插桩定位；旧断言下各自复跑通过。最终收尾版在 2026-12-28 再次双版本通过，并把“启动草稿为空”与“选区前后正文不变”拆开断言；`residual-host` 迭代中另一次选区夹具失败已定位为活动编辑器切换时序并修复（未放宽断言，区别于 `he` 根因）。详见 [P2 验证报告 §3–§4](./archive/p2-validation.md) |

原早期隔离环境 PoC 记录支持启动、握手、列表、新建、关闭和 EOF 退出；后续 [P0 验证报告](./archive/p0-validation.md) 已在隔离环境补测真实模型对话、首段正文前取消、正常退出后的 `list → resume`（恢复上下文但不重放历史）与意外中断。[P1 验证报告](./archive/p1-validation.md) 进一步记录了真实模型、取消、异常断线、显式恢复及本机 VS Code 1.151.1 的真实 Extension Host 双视图集成结果；VS Code 1.93.0 与 1.151.1 的 P2 扩展宿主集成最新结果、真实 Shell Integration、编辑器/侧栏可见性计数、真实 WebviewPanel 非空草稿夹具以及保留的历史首轮失败见 [P2 验证报告](./archive/p2-validation.md)。

**鉴权与错误分类边界**：目标 CLI（`0.1.5-rc.3`）的 ACP `authenticate` 为 no-op（返回成功但不执行登录），且模型/工具运行时失败统一映射为 ACP `internalError`，仅凭错误码无法可靠区分凭据缺失、网络故障、限流或模型错误。扩展只在有明确凭据证据时标记 `auth_missing`；其余失败给出不夸大的通用失败提示与脱敏诊断，不承诺按错误码精确分类网络或限流。

## 3. 首版需求与验收标准

| 编号 | 用户需求 | 验收标准 |
|---|---|---|
| R1 | 安全启动与引导 | 未信任时不启动子进程、不安装、不采集上下文；缺少 CLI 时提供用户主动安装、指定路径和重检；运行时可用与模型鉴权分开显示，`auth_missing` 仅在明确凭据证据时置位 |
| R2 | 对话与配置 | 可发送、停止、重试（重试须用户显式发起且确认上一轮非未知在途）；按 ACP 事件更新消息、思考和工具状态，不保证逐 Token 输出；模型和思考档位按实际配置展示，缺失则隐藏 |
| R3 | 会话与双视图 | **P1 最小契约**：`session/new` 新建、重连/重启后用户显式选择 `session/resume`（按能力）或显式新建、单 Extension Host 内轮次锁（turn lock）、`operationId` 去重、断线进入 `interrupted` 且不自动重发；拆出标签页不中断任务。恢复上下文不等于恢复聊天记录，缺失历史要明确提示。**P4 已补齐**：按声明的能力列出会话并分页、同连接切换（先 resume 目标，再 close 旧会话并观察真实结果）、本地持久历史与切换器（环境就绪且 list/resume/close 能力均具备时显示）；新建、恢复与切换在配置更新待完成（`configPending`）时均由宿主拒绝 |
| R4 | 编辑器与终端上下文 | 代码引用带相对路径、行号、语言和选区内容。支持最近失败命令摘要；无集成或无输出时支持手动粘贴。所有附件可预览、移除，确认发送前不交给模型 |
| R5 | 工具与审批 | 工具按调用 ID 显示状态及可用参数、结果；仅对实际审批请求显示一次允许或拒绝。不可把工具时间线当成所有写入的审批记录 |
| R6 | 审查与恢复 | 发出请求前建立限定范围基线；结束后展示本轮期间新增、修改、删除及可得行数，支持原生 Diff、接受、单文件和本轮受保护回滚。不得将同时发生的外部变更一概归因于 AI |
| R7 | 界面与隐私 | 侧边栏适配 320px、深浅及高对比度主题；提供中英界面。可清理本地历史与已接受快照，Webview 入口仅在宿主报告对应 `canClearHistory` / `canClearAcceptedSnapshots` 时显示（两者皆无则无会话菜单），清理前说明影响；运行日志不记录密钥、完整提示词或终端正文 |

### 3.1 文件恢复的承诺范围（仅 P3 起实施）

- **P1–P2 边界**：P1–P2 不实现 Checkpoint、不建立文件基线、不做轮末核对或回滚，也不显示“正在建立基线”“正在核对文件变化”等保护文案；只可如实提示“内部原型不提供文件修改保护与恢复”。
- 保护工作区内符合规则的普通文本文件，以本轮开始时的**磁盘内容**为准，包含已有未提交改动。扩展的快照及恢复不操作 Git 暂存区、分支或提交。
- 未保存文档、敏感路径、链接、超限文件等不承诺自动恢复。开始前告知覆盖范围，基线失败默认不发送；快照排除规则不是阻止 Agent 写入的沙箱。
- 恢复前展示待处理清单。当前状态与轮末不同、存在脏编辑器或来源有疑问时，不自动覆盖或删除。整轮预检不通过则不执行整轮恢复，可单独审查安全项。
- “接受”只结束审查。“回滚”只恢复选定文件，不撤销命令副作用、网络请求、数据库变化或模型上下文。取消任务不等于回滚。
- **P3 当前状态与复核结论（2026-12-29 最终验证）：** 已实现发送前脏文档预检、无安全存储时失败关闭（不回退 OS 临时目录）、崩溃/重启未结算轮次的只读发现与显式恢复、严格 Prompt 状态（UNSENT/SENT、无 marker 保守合成 `LEGACY_UNKNOWN`、无 reconcile 的 UNSENT 跳过）、发现结果 `applied`/`superseded`、尚无已封存 reconcile 的恢复 pending 不可直接 accept/clear、所有非 ready 环境与无旧连接的 ready 新连接释放 busy，marker 初始化 create-if-absent，以及已派发本地 Checkpoint I/O 在重连后保持 `settling`、底层 Promise resolve/reject 后才解除的屏障。零变更轮次等待 `markAccepted` 持久化，stale-generation 的 resolve/reject 只在确无新 owner 时恢复其专属空轮次为 idle，不覆盖新状态。**focused critic 对代码与测试未发现阻塞；** 前次两项精确问题（无旧连接 ready 重连遗留 busy、marker 初始化覆盖并发 SENT）与本轮两项（旧 restore 覆盖 keep、零变更 marker 永久 settling）均已关闭并有精确回归。唯一文档准确性阻断已在本轮文档收口，P3 已由主代理复核并验收；证据、已关闭项和残余边界（含底层 Promise 永不 settle）见 [P3 最终验证报告](./archive/p3-validation.md)。

### 3.2 P4 本地历史与清理（R3、R7 的实现边界）

- **存储位置与隔离：** 本地聊天记录只保存在扩展私有存储（`context.storageUri ?? context.globalStorageUri`）中与 `checkpoints/` 同级的 `history/` 树（`<storage>/history/v1/workspaces/<workspaceKey>/sources/<sourceKey>/sessions/<sessionKey>/header.json` 与 `turns/<turnId>.json`）；键目录名（`workspaceKey`/`sourceKey`/`sessionKey`）均由 SHA-256 哈希生成，原始 session id 只出现在 `header.json`。来源键固定使用 `dsh-acp` 与有效 DSH home（`DSH_HOME`，否则 `~/.dsh`），不使用 CLI 版本、安装路径或连接随机 id。本地历史不是 DSH 会话日志，也不改写或删除 DSH 数据。
- **只落盘白名单展示字段：** 用户正文及交付状态、受限的附件元数据（不含附件正文与 cwd）、助手正文、脱敏工具摘要（标题/名称/种类/状态/位置）、宿主采纳时间、轮次结果与覆盖范围。绝不保存思考正文、`ToolCall` 的 content/rawInput/rawOutput、终端 id、diff 内容、草稿、凭据。文本上限 65,536 个 UTF-16 码元（助手条目截断时标 `truncated`）；chip 的 path/language/command excerpt 上限为 500/100/120 个 UTF-16 码元（缩短时标 `truncated: true`）；工具摘要 4 KiB，单会话 8 MiB，单工作区/来源（有效 DSH home）50 个会话且 50 MiB，自最后本地更新起保留 30 天；当其他轮次使单会话写入超过 8 MiB 时，`recordTurn` 会在写入前先标 `prefix-unavailable` 再删除最旧轮次；其余裁剪由调用方在激活、加载前和轮次结算后驱动（无后台定时器），只删除完整的最旧轮次、再删除整会话，并为受影响的剩余记录标 `prefix-unavailable`。
- **只作展示：** `session/resume` 与切换不会重放 DSH 历史；没有本地记录、记录损坏或前缀被裁剪时分别显示明确提示，不伪造旧消息；记录中的未结束轮次只作为历史条目展示（未确认交付的用户条目按已中断显示），不恢复活动 turn、spinner 或审批按钮。严格解码拒绝未知字段，更新版本的记录原样只读保留；历史读写失败只降级本地历史能力，绝不阻塞 DSH 会话、轮次、流式更新、审批或 Checkpoint。日志只记录脱敏的固定 `HISTORY_*` 代码，不记录密钥、完整提示词或终端正文。
- **两个独立清理入口（宿主唯一确认点）：** “清理本地聊天记录”只删除本工作区、当前有效 DSH home 的扩展本地历史，不调用 Checkpoint、不发 DSH RPC，也不删除 DSH 会话、`$DSH_HOME`、P3 快照、工作区文件或其他工作区数据；“清理已接受快照”走既有 review coordinator 的非 force global-cleanup，只删除本工作区已接受快照，待处理审查、其他 Checkpoint 操作、进行中的检查点发现或不可用的检查点存储会阻止它，且绝不动本地历史。两者各有独立宿主模态，先说明删除与不删除的范围。活动轮次中拒绝清理历史；确认后若当前处于空闲且没有审查、排队审查、Checkpoint/发现操作、已派发的本地 Checkpoint I/O 屏障、未完成配置/会话操作或挂起审批，才清空当前显示并显示缺失历史提示，否则仍完成删除但保留显示并告知用户。Webview 仅在宿主报告 `canClearHistory` 时显示本地历史入口，仅在报告 `canClearAcceptedSnapshots` 时显示已接受快照入口（无 Checkpoint driver、缺少清理方法或检查点存储不可用则不显示）；环境就绪但两项能力皆无时不渲染会话菜单。待处理审查与其他 Checkpoint 忙状态不会隐藏已接受快照入口，而由宿主在模态前拒绝。Webview 只发送严格意图，不做确认，也不自行更改会话或历史状态。

## 4. 交付阶段与放行条件

| 阶段 | 交付内容 | 进入下一阶段的条件 |
|---|---|---|
| P0 技术验证 | 隔离工作区验证 ACP 与文件基线 | 对话、首段前取消、恢复、工具通知竞态与小型恢复已在隔离 PoC 实测（见 [P0 报告](./archive/p0-validation.md)）；**真实工具审批（`allow_once` / `reject_once` / 等待中 `cancel`）未触发，作为已知例外挂账**，不因桥接或合成测试通过而标记闭合 |
| P0.5 骨架加固 | 对齐协议、启动边界及双视图状态 | 验证单 Extension Host 单进程、断线、默认取消审批与草稿跨重置同步；无可用聊天或回滚时不暴露操作。P0 真实工具审批欠账移交 P1 在隔离环境补验，并作为 P2 审批 UI 的硬前置 |
| P1 基础对话 | R1、R2（含最小会话闭环），侧边栏与进程管理 | **仅允许在隔离/一次性测试工作区试用，且不提供审批 UI**（收到权限请求一律取消或拒绝，绝不自动放行）。验收最小集：`session/new`、显式 `resume` 或显式新建、turn lock（单 Extension Host 内）、`operationId` 去重、断线 `interrupted`、不重发；冷启动、缺 CLI、明确鉴权错误和崩溃可恢复。完整会话列表与持久历史当时留待 P4，现已由 P4 实现；无 Checkpoint 与基线/核对保护文案 |
| P2 IDE 联动 | R4、R5 | 当前实现已接入选区/终端上下文与审批卡片：Webview 提供显式“附加最近终端错误”按钮并只发送严格两键的 `context/addTerminalFailure`，真实 Shell Integration、编辑器/侧栏可见性计数（含全部隐藏为 0）与真实 WebviewPanel 非空草稿夹具已由双版本 Extension Host 实跑，默认 `npm test` 已收集全部 TSX（P2 收尾时为 12 文件 / 152 用例；当前 P3 最终验证为 18 个文件通过 / 308 个用例通过，另 2 个 live 文件与 2 个用例按设计跳过），生产激活路径不导出测试句柄且门禁分支有单测覆盖。多行引号秘密（含 `curl -u` 跨行单/双引号值）、纯控制字符审批摘要与隐藏编辑器取消挂起审批已补回归。**P2 审批硬前置已闭合**（[硬门槛报告](./archive/p2-permission-validation.md)：真实 `write` 的 `allow_once`、`reject_once`、等待中 `cancel` 与取消后下一轮实测通过；[P2 验证报告 §2.2](./archive/p2-validation.md) 复测通过）。P2 已由主代理核实 [P2 验证报告](./archive/p2-validation.md) 并验收通过；仍在 P3–P5 保留边界：真实 CLI 审批 → 实际 Webview 审批按钮点击 → 磁盘副作用的组合 E2E 未执行，人工 320px/主题/屏幕阅读器/键盘顺序未实测，生产模式 `extension.exports` 有门禁单测、mock 激活、集成 runner 证据及最终 critic 的已安装扩展生产模式实测，历史草稿非空失败（实际 `he`）根因未定位。P3 已在此后落地并完成最终全量验证，独立 focused critic 对代码/测试未发现阻塞；文档准确性阻断已在本轮收口，已由主代理复核并验收；证据与残余边界见 [P3 最终验证报告](./archive/p3-validation.md) |
| P3 文件审查 | R6 | 代码已落地（真实 CheckpointStore/CAS 与恢复引擎、冻结 Diff Provider、生产组合根接线、ChangeBar 双视图、严格 `checkpoint/*`/`diff/open` 消息、接受/保留/单文件/整轮恢复与清理、Prompt 前脏文档门禁、无存储失败关闭、只读重启恢复与 Prompt 状态标记）。2026-12-29 重跑全量矩阵并记录：默认测试 **18 个文件通过 / 2 个 live 跳过，308 个用例通过 / 2 跳过**；双 typecheck、构建、audit、P1/P2 live、VS Code 1.151.1/1.93.0 真实 Extension Host 集成均通过（[P3 最终验证报告](./archive/p3-validation.md)）。**独立 focused critic 对代码/测试未发现阻塞；** 前次两项精确问题（无旧连接 ready 重连 busy、marker 初始化覆盖并发 SENT）及本轮两项（旧 restore 覆盖 keep、零变更 marker 永久 settling）已关闭并回归；文档准确性阻断已在本轮收口。P3 已由主代理复核并验收；P4 已实现并合并到 `main`；P5 仅完成本地发布验证的一部分（历史记录）（见 [P5 验证记录](./archive/p5-validation.md)） |
| P4 产品完善 | R3、R7 | **已实现并合并到 `main`**：能力门控的完整会话列表/分页与切换器、同连接先 resume 目标再 close 旧会话、基于扩展私有存储的 `HistoryStore` 本地持久历史、独立的本地历史清理与已接受快照清理入口（按宿主能力显示、宿主模态确认并说明影响）、中英双语文案与主题变量，以及 Extension Host 集成套件中的真实渲染 320px 布局探针（真实 WebviewPanel 内 320px iframe 加载构建产物，分别测量 `en`/`zh-CN` 的代表性长内容状态，检查视口、水平溢出、可见元素越界与可见交互控件）。两视图继续共享一个控制器与全量快照；缺失/损坏历史不伪造、不恢复活动 turn。该真实 CLI 夹具不发送模型 Prompt；P4 未新增或重跑 live 模型/审批测试，P1/P2 的 live 记录仅作历史证据；人工浅色/深色/高对比度主题、缩放、屏幕阅读器与完整键盘顺序检查未执行，320px 探针与 SSR/逻辑测试不替代这些检查；实际未跑项以验证记录为准。验证记录见 [P4 验证记录](./archive/p4-validation.md)；验收与发布状态以主代理为准；P5 仅完成本地发布验证的一部分（历史记录）（见 [P5 验证记录](./archive/p5-validation.md)） |
| P5 发布验收 | MIT 开源、本地 VSIX、安装和贡献说明 | **原门槛**：在干净的 Windows 环境复测 R1–R7，公布实际验证的版本、限制及回归结果，再考虑 Marketplace。**本轮仅完成本地发布验收的一部分**：真实界面检查 a–k 已在隔离实例上执行并留证（a–g、i–k 通过；h 的浅色主题缺截图；屏幕阅读器实际朗读与不可读历史提示未跑，见 [P5 验证记录](./archive/p5-validation.md) 第 7 节）；MIT 许可证、[CONTRIBUTING.md](../CONTRIBUTING.md)、两份 README 的本地 VSIX 说明与本地 VSIX（402,991 字节，SHA-256 `fb06deb6b72ebdaa578242bf4d69862135350efd9e78f8c30730cca6052c1683`，12 个条目，包内负载文件与最终工作树逐字节一致）已落地；同机隔离 profile 安装、生产模式激活/会话冒烟与真实 CLI 的 P1/P2 live 各通过；最终默认矩阵 60 个文件通过 / 2 个跳过、723 个用例通过 / 2 个跳过，两版宿主套件（1.151.1/1.93.0）通过；相对 P4 自动回归未见回退（见 [P5 验证记录](./archive/p5-validation.md)）。**这是同一台机器上的隔离 profile，不是全新系统；干净 Windows 环境复测 R1–R7、真实界面操作/主题/缩放/截图/Tab 顺序/屏幕阅读器、跨窗口以及真实模型审批与产品 Webview 点击+磁盘副作用的组合 E2E 未跑，P5 原门槛未完整通过。** 该阶段未公开发布或上架；当前开源与发行状态见仓库 README。主代理已验收本地部分；真实界面检查未跑，P5 未完整通过。 |

未注入 Checkpoint driver 的 P1–P2 模式仍是内部原型，**没有 Checkpoint、变更审查或回滚能力**，不显示文件基线或轮末核对保护文案。当前工作树的生产组合根已经注入 P3 `CheckpointService`，因此**不能把当前构建称为 P1–P2 无文件保护模式**；P3 全量验证通过，独立 critic 对代码/测试无阻塞，文档准确性阻断已在本轮收口，但已由主代理复核并验收；主代理验收仅覆盖内部原型，不对外承诺受保护恢复。该阶段未公开仓库或包；当前开源与发行状态见仓库 README。同一工作区在多个 VS Code 窗口同时打开时，首版也不提供跨窗口互斥。P4 已实现并合并到 `main`；P5 仅完成本地发布验证的一部分（本机隔离 profile、非全新系统），见 [P5 验证记录](./archive/p5-validation.md)：干净 Windows 环境复测 R1–R7、真实界面/主题/缩放/键盘/屏幕阅读器、跨窗口及真实模型审批与产品 Webview 点击组合 E2E 未跑，因此 P5 未完整通过；该阶段未上架，Marketplace 不在该轮范围。

## 5. 首版不做

- 按工具类别自动信任。后续仅评估可验证的窄范围规则；命令执行、删除、越界写入和提权不套用通用规则。
- 逐块先审后写、全盘快照、任意历史轮次一键恢复、对外部副作用的撤销。
- `@file` / `@folder` / `@symbol` / `@problems` 补全、诊断 Quick Fix、多会话并行与搜索归档。
- Remote SSH、WSL、Dev Container、多根工作区专项适配及 Open VSX 发布。
- 同一工作区同时打开多个 VS Code 窗口时的跨进程互斥锁与一致性保证（首版只保证单 Extension Host 内串行）。

## 6. 工程原则

使用 TypeScript。协议适配器不依赖 `vscode`；Extension Host 持有会话、权限和文件状态；React + Tailwind Webview 只负责展示和提交意图。扩展不直接调用模型、不复制桌面端内部协议。目录和测试分层见[系统架构](./architecture.md)。