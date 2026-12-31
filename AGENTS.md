# AGENTS.md — DSH for VS Code (`vscode-dsh`)

## 项目定位与文档索引

本项目是面向 **DeepSeek Harness (`@deepseek-ai/dsh`)** 的原创 VS Code 扩展，通过 **ACP v1** 原生通信，**绝不套壳 `dsh web`**。当前以 **v0.1.1 开源版本**交付，包含 P1–P6.3–P6.6；采用 MIT 许可证，源码公开于 `ssda56/vscode-dsh`。Checkpoint 属于内部原型，不作为文件安全产品承诺。

修改架构、协议或交互前，先查阅对应文档：

- [需求与阶段门禁](./docs/requirements.md) — R1–R7 范围与明确排除项
- [系统架构](./docs/architecture.md) & [P3.5 解耦说明](./docs/archive/p3.5-decoupling.md) — 分层设计、不变量与回归矩阵
- [UI/UX 交互规范](./docs/ui-ux-spec.md) — 状态机、审批、无障碍与双语规范
- 历史阶段验收记录与已知边界：`docs/archive/p0-validation.md` ~ `docs/archive/p5-validation.md`、`docs/archive/p2-permission-validation.md`、`docs/archive/p4-plan.md`

---

## 架构边界（严格执行）

1. **`src/protocol/`**：纯 Node/TS，经 `AgentClient` 与扩展解耦。统一使用 `@agentclientprotocol/sdk` ACP v1 与字节流；禁止手写 NDJSON、禁止调用 `stdout.setEncoding`，零 VS Code / DOM / React 依赖。
2. **`src/shared/`**：仅放强类型消息契约与运行时校验。不信任任何 Webview 入参，禁止预埋休眠变更命令；标识使用宿主签发 ID 而非文件路径；状态快照带版本号，操作做去重并拒绝过期决策。
3. **`src/extension/`**：拥有工作区、运行时、会话、草稿、Checkpoint 与本地历史。`SessionController` 是唯一权威 UI 状态源；`HistoryStore`（`src/extension/history/`）是唯一本地历史写入器，仅经 `SessionHistoryPort` 暴露；`extension.ts` 仅负责装配与命令注册。新开视图只能订阅状态，严禁自行建会话、重发消息、改状态或清数据。单工作区单 CLI 进程仅保证在**单个 Extension Host 内**（v1 不做多窗口互斥）。
4. **`src/webview/`**：React + Tailwind，颜色全部映射 `--vscode-*` 主题变量；支持键盘导航、严格 CSP 与本地资源，禁止碰进程/文件系统/凭据。中英双语覆盖 `package.nls*.json`、宿主文案与前端字典。清理操作的确认弹窗仅允许在宿主模态框执行。
5. **`extension.exports`**：生产环境（`ExtensionMode.Production` / `NODE_ENV=production`）或非集成测试启动时，`activate()` 必须返回 `undefined`。仅非生产且设置了 `DSH_INTEGRATION_TEST_MODULE` 时可返回只读 `DshExtensionTestApi`（深拷贝快照），严禁暴露可变对象、会话控制或回调。

---

## 不可妥协的安全与运行时红线

### 工作区与进程生命周期（Windows 优先）
- 仅在**已信任、单文件夹的本地 Windows 工作区**运行；严禁从 `process.cwd()` 推断根目录；自定义 CLI 路径仅限工作区外的用户级绝对路径；全局安装前必须征求用户同意，禁止静默升级。
- **npm 包优先启动 `lib/bin.js`**（经 `package.json` 校验包名与 `bin.dsh` 后由独立 `node.exe` 拉起）；`dsh.exe` 仅限独立原生二进制直接启动。严禁使用 Electron 的 `process.execPath`、`.cmd`/`.ps1` 包装脚本或 `shell: true`。
- 单 Extension Host 每工作区最多允许一个启动中的进程；`initialize` 超时可配置且不低于 **45 秒**。严禁在日志中输出原始 payload、环境变量、stderr 或剪贴板内容。
- 不得把 DSH 凭据、账号文件或第三方订阅插件打包进扩展。`dsh.acpPatchPath` 是用户提供的可执行代码边界：文档/界面必须保留信任警告，不得暗示已加载插件被沙箱隔离。
- 断连时立即作废旧回调、将活跃轮次标记为 `interrupted`，**绝不自动重发**结果未知的 prompt。退出时取消挂起审批与活跃任务、关闭支持的会话、关闭 `stdin` 并等待最多 3 秒 EOF，仅终止自身拉起的存活子进程树；`deactivate` 必须 `await` 清理完成。

### ACP 协议与错误诚实性
- 一切能力与配置均从实时连接探测，禁止依赖桌面版状态或 `agentInfo.version`。
- `authenticate` 在目标 CLI 中为 no-op，握手成功或拉到模型列表均不代表已登录；运行期失败统一表现为 `internalError`，无法可靠区分网络/限流/鉴权——**仅在有明确凭据证据时**置为 `auth_missing`，否则保持 `unknown` 并展示诚实的通用失败与重试提示。
- 配置项 `value` 视为不透明字符串原样回传；回复按已提交块处理（不假设必有 token delta）；`session/resume` 不重放历史消息。

### 权限审批与上下文采集
- **绝不按工具名自动放行**（MVP 无会话级信任）。挂起请求仅在具备可靠摘要（去除 C0/C1 控制字符后非空白）且存在可见视图与活跃轮次时才展示审批卡片，否则直接 fail-closed 返回 `cancelled`。
- 执行 `allow_once` 前须按 `toolCallId` 复核当前卡片摘要；不可靠摘要须在前端隐藏 Allow（保留 Reject）；Allow 按钮绝不默认聚焦。
- Webview 仅发严格 4 键 `approval/decide`（`type`/`requestId`/`turnId`/`decision`），由 `AcpClient` 按 `kind` 映射真实 `optionId`，不信任前端传来的 `optionId`/路径/命令；首次有效决策同步生效，重复/过期决策静默忽略。停止、断连、切会话、关闭或活跃视图归零时取消挂起审批（视图归零用 `view_closed`，不自动允许、不发 `session/cancel`）。
- 禁止隐式读取剪贴板或自动提交；终端采集默认关闭（opt-in）且以宿主为准，仅保留有界脱敏的失败摘要（未知退出码不视为失败），Webview 仅发 2 键 `context/addTerminalFailure` 意图。保留手动粘贴兜底、草稿在显式确认前不丢弃、IME 组字回车不发送。

### Checkpoint、本地历史与会话切换
- **Checkpoint**：发送受保护 prompt **之前**必须在 `storageUri` 落盘作用域内字节级基线（含未提交改动）；工具通知不是写入屏障，读错不得视为文件不存在；拒绝缺基线、脏缓冲区、歧义路径、链接、越界与敏感文件。结算/取消时核对；恢复前校验来源、哈希、路径包含与用户确认，批量写入前全量 preflight；严禁盲删、强覆写或操作 Git 索引/提交/stash。
- **已闭环的 P3 关键竞态（禁止回归）**：无旧连接直连重连须释放 `busy` 但保留 `localCheckpointIo` 的 `settling` 屏障直至底层 Promise 真正落定；marker 初始化须 create-if-absent（硬链接）不得覆盖已发布的 `SENT`；零变更过期结算仅在无新所有者时经 `recoverStaleEmptySettlement` 回到空闲；`sourceAck` 授权由宿主从当前审查态派生并由引擎强制校验。
- **本地历史（P4）**：存于扩展私有存储（按 `workspaceKey`/`sourceKey`/`sessionKey` 哈希隔离，独立于 DSH 日志与 Checkpoint）。`schemaVersion: 1` 严格白名单（仅存展示文本、受限 chip 元数据、工具摘要与时间结果；**严禁持久化思考文本、工具原始入参/输出、diff、草稿或凭据**）。原子替换写盘、严格有界、调用方驱动裁剪；历史故障仅降级本地历史，绝不阻塞主对话、审批或 Checkpoint；记录中的 `open` 轮次仅展示，不恢复运行态或按钮。
- **会话列表与切换（P4）**：严格按连接回报的 `list`/`resume`/`close` 布尔能力门控。切换须满足连接就绪、目标不同且无活跃/审查/Checkpoint/未落定 I/O/`configPending`。同一连接上**先 `resume` 目标会话，成功后再 `close` 旧会话并观察真实结果**（失败不半切）；切换时以 `session_changed` 取消旧审批、递增令牌拒绝过期回调与历史加载，保留连接、草稿及共享队列/屏障；禁止调用 `invalidateInFlightOps()`。
- **独立清理入口（P4）**：`history/clear` 与 `checkpoint/clearAccepted` 为独立严格意图，按宿主能力独立显隐、仅由宿主模态框确认、互不删除对方数据，绝不删 DSH 会话、`$DSH_HOME` 或工作区文件。

---

## 开发与验证工作流

使用严格 TypeScript，收窄所有 `unknown` 输入，每次修 bug 或改动协议/Checkpoint/历史模块都补充对应 Vitest 用例。

```sh
npm ci
npm run typecheck
npm test                  # 覆盖 test/**/*.test.ts 与 src/webview/**/*.test.tsx
npm run build
npm run test:integration:download -- 1.93.0
VSCODE_TEST_EXECUTABLE=<path-to-Code.exe> npm run test:integration  # 真实 VS Code（禁止 --disable-workspace-trust）
DSH_LIVE_TEST=1 npm run test:live                                   # 真实模型联调（仅隔离 DSH_HOME）
DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000
```

- **测试与版本红线**：`vitest.config.mts` 保持 `esbuild.jsx = "automatic"` 且同时包含 `test/**/*.test.ts` 与 `src/webview/**/*.test.tsx`；`package.json` 保持 `engines.vscode: "^1.93.0"` 且 `@types/vscode` 精确锁定 `1.93.0`；真实终端 Shell Integration 夹具要求可解析 `pwsh.exe`（不可用时应失败而非跳过）。
- **汇报口径**：汇报验证结果时必须明确区分单元测试、Mock 宿主集成测试、真实 CLI 联调与手工 UI 检查，不以单测代替真实宿主/UI 结论。
