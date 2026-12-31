# DSH for VS Code — P2（R4 IDE 联动 / R5 工具审批）全量验证报告

> **状态：P2 已由主代理验收通过。** 本报告由 `residual-validation` 复跑并更新后，主代理又独立执行全套类型检查、152 项测试、构建、P1/P2 live、双版本 Extension Host 与审计，全部退出 0，并逐项登记验收证据。P3 可在保留本报告剩余边界的前提下推进。
>
> **验证对象：** Git `HEAD` `e45f8d2a500e934fadd6ba0bd6566039a48cfbf9` 加当前未提交的 P2 收尾工作树（含本轮定向修复及最后的 `curl -u` 多行引号补丁，不是发布提交）。
>
> **P1–P2 共同边界：** 无 Checkpoint、无文件基线、无变更审查、无受保护回滚；不显示 `preparing` / `settling` / `review` 保护文案。仓库保持 **GitHub 私有**（`ssda56/vscode-dsh`，`isPrivate: true`），未执行发布、推送或可见性修改。

## 1. 本次验证环境与隔离

| 项目 | 实测值 |
|---|---|
| 执行时间 | 2026-12-28 20:52:08–20:53:48（UTC+08:00） |
| 工作目录 | `<repo>`（Windows x64） |
| Node / npm | Node `v24.21.0` / npm `11.19.0` |
| DSH CLI / ACP SDK | 全局 `@deepseek-ai/dsh@0.1.5-rc.3` / `@agentclientprotocol/sdk@1.4.0` |
| 本机 VS Code | `C:\Users\<user>\AppData\Local\Programs\Microsoft VS Code\Code.exe`，ProductVersion `1.151.1`，commit `5333c1dd678257d8b3d71cbd683e0923ad2d3d0d` |
| 最低版本 VS Code | `<repo>\.vscode-test\vscode-win32-x64-archive-1.93.0\Code.exe`，ProductVersion `1.93.0`（gitignored 测试缓存，未替换本机安装） |
| PowerShell | PowerShell 7.6.8；集成测试通过该真实 Shell 启动终端 |
| Live 隔离 | 测试在 `os.tmpdir()` 创建带中文与空格的临时工作区及独立临时 `DSH_HOME`；仅以路径引用已有凭据，不读取或复制凭据内容 |
| 集成隔离 | `run.mjs` 为每次运行创建独立临时工作区、`user-data`、`extensions`、`shared-data`、`DSH_HOME` 与引导扩展；不传 `--disable-workspace-trust`，而是在隔离 profile 的存储中为临时文件夹预置信任 |

## 2. 本次全量复跑结果

| 命令 | 退出码 | 本次结果 |
|---|---:|---|
| `npm run typecheck` | 0 | 20:52:08–20:52:10；宿主 `tsc --noEmit` 与 `tsc -p tsconfig.webview.json --noEmit` 均通过 |
| `npm test` | 0 | 20:52:10–20:52:12；Vitest 5.1.2：**Test Files 12 passed / 2 skipped（14）**，**Tests 152 passed / 2 skipped（154）**，Duration `1.00s`（Start at 20:52:11） |
| `npm run build` | 0 | 20:52:27–20:52:29；esbuild 生成 `dist/extension.js`（1,056,627 字节，约 1.0 MB）；Vite 6.4.6 经 286 个模块生成 `dist/webview/index.html`（0.38 kB）、`assets/index.css`（10.30 kB）、`assets/index.js`（340.48 kB，gzip 106.60 kB） |
| `npm audit --json` | 0 | 20:52:29–20:52:31；`info/low/moderate/high/critical/total` 均为 **0** |
| P1 live：`DSH_LIVE_TEST=1 npm run test:live` | 0 | 20:52:37–20:52:46；`test/p1Live.test.ts` **1 passed**，Duration `8.16s` |
| P2 权限门禁：`DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000` | 0 | 20:52:50–20:53:04；**1 passed**，Duration `12.12s`；真实 `write` 四轮均通过 |
| `VSCODE_TEST_EXECUTABLE=<本机 Code.exe> npm run test:integration` | 0 | 20:53:08–20:53:27；打印 `Extension Host integration test PASSED` 与 `Temporary test directory cleaned: true` |
| `VSCODE_TEST_EXECUTABLE=<1.93.0 Code.exe> npm run test:integration` | 0 | 20:53:31–20:53:48；同样打印 `PASSED` 与临时目录已清理 |

### 2.1 默认 `npm test` 已真实收集 TSX

- `vitest.config.mts:4–9` 显式设置 `esbuild.jsx = "automatic"`，并把 `include` 设为 `test/**/*.test.ts` 与 `src/webview/**/*.test.tsx`。默认命令实际列出 `src/webview/p2Webview.test.tsx (17 tests)` 与 `src/webview/terminalEntry.test.tsx (5 tests)` 并通过。
- 本次 12 个通过文件：`sessionController.test.ts` 6、`sessionTurns.test.ts` 16、`dshLocator.test.ts` 5、`terminalEntry.test.tsx` 5、`p2Webview.test.tsx` 17、`ideContext.test.ts` 9、`dshRuntimeLifecycle.test.ts` 6、`extensionTestApi.test.ts` 13、`dshRuntime.test.ts` 4、`acpClient.test.ts` 23、`sessionApprovals.test.ts` 18、`terminalContext.test.ts` 30；另有 2 个 live 文件按设计跳过（各 1 个用例）。
- 与 `curl -u` 补丁前的上一版报告（12 个文件 / 149 用例）相比，本轮 `residual-security` 在 `terminalContext.test.ts` 新增 3 项多行 `curl -u` 引号回归（27→30），合计 **152**。更早的 11 个文件 / 131 用例是 TSX 收集缺口闭合前的数据，不代表当前状态；收尾新增的 `extensionTestApi.test.ts` 13 项与 5 项既有回归仍全部通过。
- **历史缺口已闭合：** 旧报告记录默认套件只执行 `test/**/*.test.ts`（9 个文件、100 个用例通过），`p2Webview.test.tsx` 只能靠外部临时配置运行且首次因 classic JSX 转换 6/14 通过、加 automatic JSX 后 14/14 通过。该历史不代表当前状态；当前由仓库自身配置和默认命令覆盖，且用例已增长到 17 + 5。

### 2.2 Live 证据边界

- **P1：** 本次真实模型短答、`reasoning_effort=off` 配置、长输出取消、强杀 CLI 后 `interrupted`、重启后显式 `session/resume` 与口令回忆回归通过；清理无残留。
- **P2 真实工具审批：** 脱敏会话前缀 `7a2d7bcc...`，`permissionModeEnv: "workspace-write"`，越界目录在非临时盘。四轮均在第 **1 次**尝试命中 `write`，每轮 `permissionRequests = correlatedRequests = 1`，`totalObservedToolCalls = 4`，`finalPendingDeciders = 0`：

| 轮次 | 尝试 | 回传决定 | `stopReason` | 目标结果 | 耗时 |
|---|---:|---|---|---|---:|
| `allow-once` | 1 | `allow_once` | `end_turn` | 文件存在且 `bytesMatched: true` | 3139 ms |
| `reject-once` | 1 | `reject_once` | `end_turn` | 文件不存在（无信任记忆，目标零副作用） | 2131 ms |
| `cancel-pending` | 1 | hold，等待取消（signal aborted） | `cancelled` | 目标不存在；本地 pending 释放 | 1754 ms |
| `after-cancel` | 1 | `allow_once` | `end_turn` | 同会话下一轮落盘且字节匹配 | 1980 ms |

- 清理输出：`P2_GATE_CLEANUP {"tempRemoved":true,"outsideRemoved":true,"outsideDirParent":"D:\\"}`。外部复核 `$env:TEMP` 下 `vscode-dsh-*` 与 `D:\dsh-gate-ext-*` 的残留均为 **0**。
- **层级限制：** P1/P2 live 驱动的是真实 CLI 经 `DshRuntime + AcpClient(decide)`；本次仍没有在真实 VS Code 内把真实 CLI 工具审批、实际产品 Webview 审批按钮点击和磁盘副作用合成一条端到端用例（见 §5）。

### 2.3 本轮定向修复与回归覆盖

本轮修复由 `residual-security`（含最后交付的 `curl -u` 补丁）与 `residual-host` 交付；本任务在合并后的工作树上重新执行了全部命令，以下证据均来自该最终工作树。

- **多行引号秘密闭合（敏感键与 CLI flag）**：`src/extension/context/terminalContext.ts:96–105` 的敏感键/CLI flag 开启引号匹配改为可跨换行的字符类（值内允许换行）；`findOpenQuotedSecret`（`:116–142`）识别未闭合引号并进入对应的 quote continuation；`consumeContinuation`（`:264–296`）在 `quote-double`/`quote-single` 下只等待对应闭引号，不再遇换行清状态，闭合后返回闭引号后的普通文本，未闭合则继续隐藏。完整值判定由 `isCompleteQuotedValue`（`:90–94`）承担，敏感键/CLI flag/`-u` 在 `:211`、`:219`、`:227` 使用捕获组判断是否完整，避免闭引号恰在块尾时误入 token 延续态。测试：`test/terminalContext.test.ts:658–674`（单次调用、单/双引号跨行未闭合及闭合后保留普通文本）、`:676–711`（跨 chunk/换行流式隐藏、闭合后 rest 保留）、`:713–745`（容量截断下未闭合/闭合多行秘密均不泄漏）。残余语义不变：引号按首个对应引号闭合，未实现反斜杠转义引号解析。
- **`curl -u` 多行引号秘密补丁（最后阻塞项）**：`src/extension/context/terminalContext.ts:106–107` 新增单/双引号未闭合 `-u` 形态 `OPEN_QUOTED_USER_DOUBLE` / `OPEN_QUOTED_USER_SINGLE`，并注册到 `findOpenQuotedSecret` 的候选（`:127–128`，复用既有 `quote-double` / `quote-single` continuation）。未闭合的 `-u` 值因此跨换行、跨块持续隐藏，第二行有无前导空格都不落入按空白结束的 token 状态；对应闭引号到达后仅保留闭引号后的普通文本。闭合 `-u` 匹配在 `:224` 同步支持行首 `-u`。回归：`test/terminalContext.test.ts:747–767`（单次调用下未闭合/闭合单双引号、换行第二行不泄漏且保留尾部）、`:769–818`（跨 chunk、第二行有无空格、后续行闭合、闭引号与安全后缀同块到达时 rest 保留）、`:820–852`（小容量截断下未闭合/闭合 `-u` 均不泄漏且尾部标记保留）；既有 kv / flag / Bearer / JWT / PEM 测试全部通过。残余语义同前：按首个对应引号闭合，不解析反斜杠转义引号。
- **控制字符审批摘要三重闸门**：共享 `hasReliableApprovalSummary` 先剥离 C0/C1 控制字符（`\u0000`–`\u001f`、`\u007f`–`\u009f`）再判非空白（`src/shared/messages.ts:41–54`），纯控制字符的命令/路径不再算可靠摘要。宿主建卡前（`src/extension/session/sessionController.ts:701`）、复制摘要后再复核（`:708–712`）以及执行 `allow_once` 前按 `entry.toolCallId` 复核当前卡片（`:758–764`）均 fail-closed 为 `cancelled`；`reject_once` 不受影响。Webview `offeredApprovalDecisions` 同步隐藏 Allow（`src/webview/approvals.ts:18–26`）。测试：`test/sessionApprovals.test.ts:239–297`、`src/webview/p2Webview.test.tsx:100–117`。
- **编辑器 Webview 可见性与曝光门禁**：`src/extension/views/webviewHost.ts:78–80` 用 `panel.visible` 把编辑器面板计入 `viewCount`；创建编辑器时读取 `panel.visible`（`:156`），订阅 `onDidChangeViewState`（`:162–170`）并以当前 `editorPanel` 身份拦截过期事件（`:164`），在面板销毁及 `host.dispose()` 时清理监听器（`:174–177`、`:190–193`）。API 曝光判定抽到 `src/extension/testApi.ts:14–22`，`src/extension/extension.ts:238–242` 实际调用；`test/extensionTestApi.test.ts:95–125` 覆盖全部分支，`:212–261` 以 mock `vscode` 调用 `activate()` 验证生产/非 runner 返回 `undefined`、runner 下只暴露只读成员（该文件共 13 个用例）；`:164–209` 用假视图覆盖可见性计数、过期事件与销毁清理。真实宿主的组合证据见 §3.3。
- **真实 WebviewPanel 非空草稿夹具**：`test/integration/extensionHost.suite.ts:230–293` 在真实 Extension Host 创建真实 WebviewPanel，由夹具 Webview HTML 发送通过共享 `isWebviewMessage` 的合法 `draft/update`，使 fixture `SessionController` 的草稿变为非空；随后 `addChip` 断言正文严格不变、chip 与版本递增、无 user 项、无 Prompt。它补的是“非空草稿 + addChip”缺口，**不是**产品 Webview 的真实键入/点击，也不是真实 CLI 审批。主路径另保留启动空草稿断言（`:515–516`）与选区前后严格比较（`:554–558`、`:585–587`），失败 helper 仅打印长度（`:31–36`）。

## 3. 真实 Extension Host 集成覆盖（本次双版本均通过）

### 3.1 版本与运行方式

```powershell
$env:VSCODE_TEST_EXECUTABLE = "<对应版本的 Code.exe 完整路径>"
npm run test:integration
```

- 该脚本依次执行生产构建、`node test/integration/build.mjs` 与 `node test/integration/run.mjs`，在隔离 profile 中启动真实 Extension Host。两个版本各 **1 次通过**，Extension Host 进程退出码 0、测试打印 `PASSED`、临时目录已清理（本机版 `20:53:27` 结束，1.93.0 版 `20:53:48` 结束）。
- 1.93.0 仍会警告 `--cached-data` / `--shared-data-dir` 不是其已知选项，并出现 VS Code 自身的 `Error mutex already exists` 等启动噪声；不把噪声当作通过依据。
- 本次没有复现历史 `he` 失败或选区夹具失败；据 `residual-host` 交付记录，其迭代中出现过活动编辑器切换时序问题，见 §4.3。

### 3.2 生产 exports 与只读集成句柄

- **曝光门禁：** `src/extension/testApi.ts:18–22` 的 `shouldExposeDshTestApi` 在 `productionMode`、`NODE_ENV === "production"`、缺失或空白 `DSH_INTEGRATION_TEST_MODULE` 时返回 `false`；只有非生产且有非空 runner 模块路径才返回 `true`。`src/extension/extension.ts:238–242` 将当前 `ExtensionMode`、`NODE_ENV` 与 runner 变量传入该门禁，不通过则 `activate()` 返回 `undefined`。
- **单测：** `test/extensionTestApi.test.ts:95–125` 覆盖 gate 全部分支；`:212–261` 用 mock `vscode` 实际调用 `activate()`，验证 `ExtensionMode.Production`、`NODE_ENV=production`、无/空白 runner 均返回 `undefined`，非生产 + runner 才返回且只含 `viewCount`、`sessionViewCount`、`terminalCaptureEnabled`、`hasTerminalFailure`、`snapshot`，不含 `session`、`permissionDecider`、`decideApproval`、`addChip`、`setViewCount`。
- **真实集成：** `test/integration/extensionHost.suite.ts:512–522` 断言真实 Extension Host 下 runner 句柄存在且不暴露上述可变成员；`:589–596` 通过篡改 `snapshot()` 返回值验证深拷贝。
- **证据边界与补充实测：** 本次主 runner 验证非生产集成句柄与门禁单测；最终 critic 另在临时目录把构建产物作为已安装扩展装入真实 VS Code 1.151.1，在设置 runner 环境变量的情况下测得 `activate()` 与 `extension.exports` 均为 `undefined`，临时目录已清理。两者是不同验证批次，不把主 runner 写成生产实测。

### 3.3 侧栏/编辑器可见性与视图计数

- `DshViewHost.viewCount` 把可见侧栏与可见编辑器面板分别计 1（`src/extension/views/webviewHost.ts:78–80`）；编辑器面板读取 `panel.visible`（`:156`），并监听 `onDidChangeViewState` 后重新通知计数（`:162–170`）。两者都不可见时为 0；过期编辑器事件由当前面板身份校验拦截（`:164`），销毁时清理监听器（`:174–177`、`:190–193`）。隐藏视图不等于销毁 Webview。
- **真实集成主路径**（`test/integration/extensionHost.suite.ts:609–627`）断言 `api.viewCount` 与 `api.sessionViewCount` 同步经历 **2→1→2→1→0→1→2**：切到代码标签时后台编辑器面板不计入；重新打开 DSH 编辑器标签恢复 2；隐藏侧栏时余编辑器面板计 1；再隐藏编辑器面板时两侧计数为 0；只显示编辑器计 1；聚焦侧栏恢复 2。
- **隐藏编辑器面板取消挂起审批**（`:440–487`）：真实 `DshViewHost` 编辑器 WebviewPanel 仅隐藏、不销毁；被隐藏后 `host.viewCount` 与 `fixture.controller.activeViewCount` 归零，挂起的 decider 以 `cancelled` 释放，卡片状态 `cancelled`、原因 `view_closed`，轮次仍 `running`，`fixture.client.cancelCalls` 为空（不自动允许、不发 `session/cancel`），重新显示后计数恢复 1。该夹具的会话与审批后端是 fixture `SessionController` + `MockAgentClient`，不是真实 CLI 审批。
- 侧栏与编辑器同时隐藏的零计数已由真实宿主和 `test/extensionTestApi.test.ts:164–209`（假视图）覆盖；真实宿主中“隐藏侧栏 + 挂起审批”没有单独的实机断言。

### 3.4 终端入口、严格意图与手动降级

- 入口仍有用户级设置 `dsh.terminalContext.enabled`（默认 `false`、`scope: "application"`）和命令 `vscode-dsh.addTerminalFailureToChat`，以及 Webview 输入区工具条/手动粘贴展开区中的显式按钮 **“附加最近终端错误 / Attach latest terminal error”**。
- 按钮只发送严格两键 `{ type: "context/addTerminalFailure", draftEpoch }`；`src/shared/messages.ts:203–209` 拒绝 `command`、`content`、`exitCode`、`text` 等额外键。宿主在 `src/extension/extension.ts:132–144`、`:158–164` 核对草稿 epoch 后自行读取采集器：有记录才 `addChip`，无记录/未开启时提示引导手动粘贴或开启设置，从不使用视图提供的文本、命令或退出码，也不提交 Prompt。
- `terminalEntry.test.tsx` 的 5 个默认测试与 `p2Webview.test.tsx` 覆盖严格两键、注入拒绝、中英文按钮、显式点击前不发送、不自动发送；**仍没有**真实 Extension Host 中对产品 Webview 按钮的实际点击，也没有面板内采集开关或采集状态字段/指示；真实宿主中附加由宿主命令触发。
- 手动粘贴框继续作为降级入口：空输入按钮禁用，只在显式点击后把有界文本并入草稿，不读取剪贴板、不自动发送。

### 3.5 真实 Shell Integration 终端失败链路

- `test/integration/extensionHost.suite.ts:356–437` 解析真实 `pwsh.exe`（优先 `DSH_PWSH_EXE`，否则 `where.exe pwsh.exe`）；缺失或超时均抛错，**不 skip**。
- 夹具先确认默认关闭、开启采集但仍无失败记录时宿主命令不附加；随后用该 `pwsh.exe` 创建真实 Terminal、等待 `terminal.shellIntegration`，执行 `Write-Output '<标记>'` 加 `cmd.exe /d /c 'exit 7'`（`:370–382`）。等待宿主 `hasTerminalFailure === true` 后调用宿主附加命令（`:383–389`），断言恰好新增一个终端 chip、内容含唯一标记、`exitCode` 精确为 **1**、ID 由宿主生成、总 chip 数 +1、轮次仍 `idle`、user 消息数不变、草稿正文严格不变（`:390–407`）。
- 关闭真实终端后等待失败记录清空，再次调用命令不重复附加（`:409–423`）；`finally` 总是关闭终端、关闭采集并等待 `terminalCaptureEnabled === false`（`:424–436`）。
- **PowerShell 平台事实：** 真实 Shell Integration 的退出码当前精确断言 `1`。测试首次接上该夹具时，1.151.1 曾因原期望 `7` 得到 `1` 而失败；核对两版 VS Code 自带脚本均以 `$FakeCode = [int]!$global:?` 映射失败状态并经 `633;D;$FakeCode` 上报，只能为 0/1（本机 1.151.1 的 `shellIntegration.ps1:107,124`；1.93.0 的对应脚本 `:67,82`）。采集器对任意非零整数（含 7）原样传递由 `test/terminalContext.test.ts:383–402` 的合成输入覆盖并精确断言 `exitCode === 7`（`:400`）。因此真实链路证据只声称“真实 pwsh 失败、精确非零 1、有界摘要入草稿”，不声称真实 pwsh 保留了退出码 7；这不改变“必须观察明确非零失败”的验收判据。

### 3.6 审批消息桥、视图丢失与 Mock 证据边界

- 真实 Extension Host 内仍运行 `approvalMessageFixture` 与 `viewLossFixture`（后端为 `MockAgentClient`）：带 `optionId` 等额外键的伪造 `approval/decide` 被拒绝且卡片保持 `pending`；严格 4 键的合法消息使 decider 结算 `allow_once`；迟到的重复 `reject_once` 不改变决定、不增加快照版本。关闭真实 WebviewPanel 后视图计数归零，挂起审批以 `view_closed` 取消、decider 收到 `cancelled`、不自动允许、不发 `session/cancel`、不结算轮次（主路径 `:669–676`）。
- 这些是**真实 WebviewPanel 消息/生命周期**证据，但审批后端是 mock；它们不等于真实模型/CLI 的工具审批端到端点击验证。多行秘密、控制字符摘要、`curl -u` 参与脱敏和 Webview 隐藏 Allow 等由模块/SSR/单测验证，不是真实点击。

## 4. 历史失败与未定位根因（不得抹去）

### 4.1 首轮 `draft.text` 非空：实际 `he`

- 19:45 时段，VS Code **1.151.1** 与 **1.93.0** 的首次集成各发生 1 次 `AssertionError: Adding a selection must not alter draft text`；1.151.1 的上报明确显示 actual 为两字符 `he`、expected 为空串，1.93.0 命中同一声明但当时未展开实际值。之后在旧断言下各有连续 2 次通过。
- **根因尚未通过插桩定位。** 当时代码路径只能由 Webview `draft/update` 修改正文，且“窗口抢占桌面焦点、外部键盘/输入法进入 Webview”只是未验证假设；不能写成已确定是外部输入，也不能排除其他未插桩输入事件。
- 收尾后的断言不再把“启动为空”和“选区不改变草稿”混为一个假设：`test/integration/extensionHost.suite.ts:515–516` 在激活后、任何 Webview 输入/聚焦前，单独严格断言启动草稿为空；`:554–558` 等待 `activeTextEditor` 真正切到示例文档并含选区；`:565` 记录选区命令前的正文，`:585–587` 再与该记录值严格相等比较并断言无 user 项、不提交 Prompt。失败 helper（`:31–36`）只输出前后长度，不回显用户输入内容。
- 这些修改区分了两种失效：启动时已有文字会被第一段单独检出；选区操作期间发生变化会被前后相等断言检出。它们没有修复或解释历史 `he` 的来源；测试窗口仍可能受非受控桌面输入影响；本次双版本通过也不能替历史失败定性。

### 4.2 真实 Shell 退出码的 1 与 7

- 首轮接入真实 Shell Integration 时，1.151.1 只在退出码精确值上失败（平台值 1，原 brief 期望 7）；其前的启动空草稿、选区前后正文、真实终端标记与输出流结算都已通过。该失败已按 §3.5 的平台事实修正断言，而非屏蔽失败；随后两版本均通过，本次再复跑通过。
- 不能把合成的 `exitCode: 7` 单测和真实 pwsh 的 `exitCode: 1` 集成混写成“真实链路保留 7”；两者分别覆盖任意退出码传递与真实 Shell Integration 的布尔失败上报。

### 4.3 `residual-host` 迭代中的选区夹具活动编辑器时序（已定位，区别于 `he`）

- 据 `residual-host` 交付记录：在可见性场景切换多个编辑器组后，1.151.1 一度稳定失败于既有选区断言。定位为 `showTextDocument` 返回时 `activeTextEditor` 仍指向 `background-hidden-sample.ts`，导致选区命令读到空选区。
- 处理是将可见性场景移至选区断言之后，并在选区前显式等待活动编辑器（`test/integration/extensionHost.suite.ts:554–558`）；**未放宽任何断言**。最终工作树在本次双版本集成中通过。该问题是已定位的夹具时序问题，不是历史 `he` 根因的结论。

## 5. 剩余边界与验收前必须保留的限制

1. **主代理已验收：** P2 功能验收已完成；后续 P3–P5 仍须保留并关闭各自验证缺口，仓库在 P5 前继续私有。
2. **真实审批组合未闭环：** 已有真实 CLI `allow_once` / `reject_once` / 等待中取消 / 取消后下一轮的磁盘副作用证据（`DshRuntime + AcpClient`），也有真实 WebviewPanel + `MockAgentClient` 的消息与视图生命周期证据；仍缺“真实 CLI 发出 `session/request_permission` → 用户实际点击产品 Webview 审批按钮 → 真实文件副作用”的单条真实 Extension Host 点击 E2E。不能把 mock 桥接、夹具 Webview 消息、实际按钮静态渲染或真实面板隐藏说成该组合已通过。
3. **非空草稿夹具边界：** 本轮新增的是真实 WebviewPanel + fixture Webview HTML 发送合法 `draft/update` 后 `addChip` 保持正文的回归；未覆盖产品 Webview 的真实键入、输入法、人工点击或真实 CLI 回合中的用户输入。
4. **人工视觉/辅助技术未执行：** 未做人工 320px 物理宽度走查、深/浅/高对比度主题目视检查、屏幕阅读器（如 NVDA）朗读或完整 Tab/Shift+Tab 焦点顺序走查。默认测试中的 `p2Webview.test.tsx` 17 个、`terminalEntry.test.tsx` 5 个 TSX 断言及源码检查只支持静态可访问性/脱敏/无 autofocus 等事实，不声称人工视觉或辅助技术通过。
5. **终端 UI 点击与状态边界：** 真实 Shell Integration 通过宿主命令完成附加；Webview 的“附加最近终端错误”按钮由 SSR/意图测试覆盖，未在真实 Extension Host 中点击；仍无面板内采集开关或采集状态提示。终端集成测试依赖可解析的真实 `pwsh.exe`，缺失会显式失败而不是跳过。
6. **生产 exports 证据分层：** 曝光门禁分支已由纯函数单测和 mock `activate()` 覆盖，主 runner 验证非生产集成句柄；最终 critic 已补做已安装扩展生产模式实测并确认 `activate()` 与 `extension.exports` 均为 `undefined`。主 runner 未重复该实测。
7. **历史集成稳定性：** `he` 首轮失败根因未定位；新断言已区分启动为空与选区前后不变，但不能保证桌面焦点/外部输入不再影响实时 Webview。保留这一残余风险，不把本次绿色结果写成 `he` 根因已解决；§4.3 的已定位时序问题与本项不同。
8. **脱敏只是尽力过滤：** 多行未闭合单/双引号值（敏感键、CLI flag 及 `curl -u`）已在单次与跨块、后续行有无空格、容量截断路径下隐藏，但引号按首个对应引号闭合，不解析反斜杠转义引号，也不保证识别所有秘密形态；不得将脱敏结果当作机密保证。
9. **既有产品边界：** 同一工作区跨多个 VS Code 窗口不承诺互斥；扩展不改变 CLI 权限策略，不保证每次文件写入都弹审批；目标 CLI 的 `authenticate` 是 no-op，运行时 `internalError` 不能精确区分网络/限流/凭据，`auth_missing` 只在明确凭据证据时置位。无 Checkpoint、Diff、回滚或 P3 状态。

## 6. 仓库私有、凭据与残留核查

- **私有仓库：** 本次再次核查 `gh repo view --json nameWithOwner,isPrivate` 返回 `{"isPrivate":true,"nameWithOwner":"ssda56/vscode-dsh"}`；`origin` 为 `https://github.com/ssda56/vscode-dsh.git`。未执行任何推送、发布、VSIX 外发或仓库可见性变更。
- **凭据：** live 测试仅引用已有凭据文件路径；未读取、复制或打印 `.credentials.yaml`。隔离 `DSH_HOME` 中无凭据副本。`git ls-files` 检查未发现被跟踪的 `.env*`、凭据文件、`checkpoints/`、`.vscode-test/` 或 `.vsix`。
- **清理：** 两次集成运行均打印临时目录已清理；P1/P2 live 与外部复核无 `vscode-dsh-*`、`D:\dsh-gate-ext-*` 残留。测试只使用 gitignored 的 `.vscode-test/` 1.93.0 缓存，本机 VS Code 仍是 1.151.1。
- **文档检查：** `git diff --check` 对本次涉及的 7 个文档路径退出 0（仅有既有 LF/CRLF 提示时也视为通过）。
- **本任务写入范围：** 只更新 `docs/p2-validation.md`、`docs/requirements.md`、`docs/architecture.md`、`docs/ui-ux-spec.md`、`AGENTS.md`、`README.md`、`README.zh-CN.md`；未修改产品、测试、`vitest.config.mts`、`package.json` 或其他 worker 的文件。`docs/p2-permission-validation.md` 不在本任务 writeScope，作为历史硬门槛报告保持原样。

## 7. 对验收判据的当前证据对照（供主代理核实，非自行通过声明）

| 判据 | 本次已核实证据 | 仍须主代理判断或保留的限制 |
|---|---|---|
| `p2-final-verification` | `npm run typecheck`、默认 `npm test`（12 文件 / 152 用例，2 个 live 跳过，TSX 17+5 默认收集）、`npm run build`、`npm audit`（0）、P1 live、P2 真实权限 live、1.151.1 与 1.93.0 集成全部退出 0；真实 Shell Integration、编辑器/侧栏 2→1→2→1→0→1→2 可见性计数、真实 WebviewPanel 非空草稿夹具、隐藏编辑器取消挂起审批、控制字符摘要单测与含 `curl -u` 的多行引号秘密单测均已核查；PowerShell 真实上报精确 1、合成 7 传递分别验证；仓库私有、残留 0 | P2 是否接受由 Lead 决定；真实产品 Webview 审批按钮点击组合、人工视觉/辅助技术及历史 `he` 根因仍未闭合；生产 exports 已由最终 critic 的已安装扩展实测补充；不得据此进入 P3 |
| `residual-security` | 多行未闭合单/双引号秘密（含 `curl -u`，覆盖单次/跨块/容量截断、后续行有无空格）测试；C0/C1 纯控制字符摘要被共享 gate、宿主建卡/复制/`allow_once` 复核及 Webview Allow 隐藏拒绝，`reject_once` 保持可用 | 反斜杠转义引号语义未实现；脱敏仍是尽力过滤，不是机密保证 |
| `residual-host` | 编辑器 `panel.visible`/`onDidChangeViewState` 计数与监听器清理；真实非空草稿 `draft/update` → `addChip` 不变；露出判定全分支与 mock `activate()`；真实宿主可见性序列与隐藏面板 `view_closed` 夹具；双版本集成通过 | 非空草稿是 fixture Webview，不是产品 UI 键入；隐藏面板审批夹具用 MockAgentClient；生产 exports 已由最终 critic 的已安装扩展实测补充，主 runner 未重复 |

**结论：** 收尾版的可自动执行验证全部通过，P2 已由主代理正式验收；本任务未执行发布，P3 尚未开始。
