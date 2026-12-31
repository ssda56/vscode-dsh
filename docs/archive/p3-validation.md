# DSH for VS Code — P3 最终验证报告（最终工作树，已由主代理验收）

> **结论：最终工作树的默认测试、双 typecheck、构建、audit、P1/P2 live 与 VS Code 1.151.1/1.93.0 真实 Extension Host 集成全部通过；独立 focused critic 对代码与测试未发现阻塞，唯一指出的验收阻断是文档仍保留修复前状态，本轮已据最终工作树收口这 8 份文档，已由主代理复核、完成 P3 验收。** P3 已由主代理验收为内部原型，但未发布。旧 restore 完成后覆盖 keep、零变更轮次 `markAccepted` 的 stale-generation 永久 `settling`，以及前次的无旧连接 ready 重连 busy、marker 初始化降级，均已在最终代码关闭并有回归。P3 验收后停止，不进入 P4/P5。
>
> **验证对象：** `p3-checkpoint-wip` 分支 `HEAD` `b3673eef43422e463009bfe8349cfeba13836de8` 加工作树中 16 个未提交源码/测试文件；`git diff --binary -- src test` 的 Git blob 哈希为 `faf484230992328f01e9460094cce799cdb1eab8`。本任务只更新 8 个文档文件，未修改产品或测试代码；不提交、不推送，不进入 P4/P5。仓库 `ssda56/vscode-dsh` 已核实为 GitHub 私有仓库。

## 1. 验证环境与隔离

| 项目 | 实测值 |
|---|---|
| 执行时间 | 2026-12-29 11:11–11:14（UTC+08:00） |
| 工作目录 | `<repo>`（Windows x64） |
| Node / npm | Node `v24.21.0` / npm `11.19.0` |
| DSH CLI / ACP SDK | 全局 `@deepseek-ai/dsh@0.1.5-rc.3` / 项目锁定 `@agentclientprotocol/sdk@1.4.0` |
| 本机 VS Code | `C:\Users\<user>\AppData\Local\Programs\Microsoft VS Code\Code.exe`，ProductVersion `1.151.1` |
| 最低版本 VS Code | `<repo>\.vscode-test\vscode-win32-x64-archive-1.93.0\Code.exe`，ProductVersion `1.93.0`（gitignored 测试缓存） |
| PowerShell | PowerShell 7 |
| Live 隔离 | P1/P2 live 在 `os.tmpdir()` 创建独立临时工作区与临时 `DSH_HOME`；只引用已有凭据路径，不读取、复制或打印凭据内容 |
| 集成隔离 | `test/integration/run.mjs` 每次创建独立的临时工作区、`user-data`、`extensions`、`shared-data`、`DSH_HOME` 与驱动扩展；不传 `--disable-workspace-trust`，只在隔离 profile 中预置临时工作区信任 |

## 2. 本轮全量验证结果

以下均为本轮按最终源码/测试重新执行的结果，不沿用历史 297、305 或其他旧计数。本轮日志位于 `%TEMP%\dsh-p3-overlap-final`。

| 命令 | 退出码 | 本轮结果 | 日志（`%TEMP%\dsh-p3-overlap-final`） |
|---|---:|---|---|
| `npm test` | 0 | Vitest 5.1.2：**18 个文件通过、2 个 opt-in live 文件跳过（20）**；**308 个用例通过、2 个跳过（310）**；Duration `6.09s`，Start at `11:11:33` | `test.log` |
| `npm run typecheck` | 0 | 宿主 `tsc --noEmit` 与 `tsc -p tsconfig.webview.json --noEmit` 均通过，0 错误 | `typecheck.log` |
| `npm run build` | 0 | esbuild 生成 `dist/extension.js`（1.2 MB）与 source map；Vite 经 **288 个模块**生成生产包：JS `372.33 kB`（gzip `115.75 kB`），CSS `10.92 kB`（gzip `2.90 kB`） | `build.log` |
| `npm audit --json` | 0 | 0 个漏洞（info/low/moderate/high/critical 均为 0） | `audit.log` |
| `DSH_LIVE_TEST=1 npm run test:live` | 0 | `test/p1Live.test.ts` **1 passed**；真实回复、取消、崩溃、重启与显式 `session/resume` 用例通过；Duration `5.81s`，Start at `11:11:58` | `p1-live.log` |
| `DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000` | 0 | **1 passed**；真实 `write` 四轮全部 `attempt: 1`、`totalObservedToolCalls: 4`、`finalPendingDeciders: 0`；Duration `8.95s`，Start at `11:12:05` | `p2-live.log` |
| `VSCODE_TEST_EXECUTABLE=<1.151.1 Code.exe> npm run test:integration` | 0 | `Extension Host integration test PASSED`；`Temporary test directory cleaned: true`（隔离目录 `vscode-dsh-host-RSROtK`） | `integration-1.151.1.log` |
| `VSCODE_TEST_EXECUTABLE=<1.93.0 Code.exe> npm run test:integration` | 0 | `Extension Host integration test PASSED`；`Temporary test directory cleaned: true`（隔离目录 `vscode-dsh-host-3Ab6kh`）；仅有 `--cached-data` / `--shared-data-dir` 非已知选项警告 | `integration-1.93.0.log` |
| `git diff --check` | 0 | 无空白错误 | 终端输出 |

### 2.1 默认测试收集与 P3 覆盖

本轮 P3 直接相关测试文件与用例数：`checkpointScanner.test.ts` 14、`checkpointRestore.test.ts` 18、`checkpointStore.test.ts` 30、`checkpointService.test.ts` 10、`sessionCheckpoint.test.ts` 56、`src/webview/p3Webview.test.tsx` 25，合计 **153 个直接 P3 用例**；`sessionTurns.test.ts` 18 个用例中另有 **2 个**使用真实 `CheckpointService` 的 P3 用例。默认 `npm test` 同时收集 `test/**/*.test.ts` 和 `src/webview/**/*.test.tsx`。两个 live 文件（各 1 个用例）在默认运行中按设计跳过，随后单独执行通过。

本轮 P3 用例覆盖的新增重点包括：

- Prompt 前脏文档预检（adapter 抛错/畸形列表也失败关闭、零 store 调用、零 Prompt、保留草稿）、无安全存储时全操作 `STORAGE_UNAVAILABLE`、`storageUri`/`globalStorageUri` 根选择且绝不回退 `os.tmpdir()`。
- Prompt 标记 `UNSENT`/`SENT`/合成 `LEGACY_UNKNOWN` 的严格读取；坏 marker 不被覆盖；写入失败时零 Prompt 且不产生幽灵审查；无 reconcile 的 `UNSENT` 不进入恢复队列；旧清单无 marker 保守保留。
- **marker 精确并发回归：** 初始化改为读取后以硬链接 create-if-absent 发布 UNSENT，`EEXIST` 重读收敛，不会覆盖并发发布的 SENT；`UNSENT→SENT` 只经严格校验后的替换路径。覆盖初始化与 `markPromptSent` 交错、两个初始化器、legacy mark 与初始化、两次 mark 的替换间交错，以及初始化/替换前出现坏 marker 的失败关闭；均检查持久状态和零临时文件残留。
- 启动发现返回 `{ applied, superseded }`；同 root reset、root 变更、broadcast 重入、dispose 等使扫描作废时不得启动运行时、不得缓存 root；下一轮串行 boot 必须重新只读发现。
- 重启恢复：只读队列、`recovery: pending` 对 accept/clear/diff/restore/恢复的拒绝、显式 `recoverTurn` 宿主确认后生成并持久化 `restart_recovery`、跨进程已封存 reconcile 的重读、队列顺序与受限环境重投影。
- **无旧连接的重连回归：** 离线（`process_error`、无已绑定连接）发起 accept/recover/restore/clear 后，直接以新连接进入 ready；旧调用迟到 resolve/reject，当前 review 必须立即 `busy:false`、只广播一次、队列全部项 busy 清零、投影与队列头为同一对象，并可用当前 revision 重试成功。
- **本轮新增：本地 Checkpoint I/O 的 `settling` 屏障。** 已发出的 baseline/reconcile/markAccepted/delete-prune/restore 同步登记到 `localCheckpointIo`，仅在实际 Promise resolve/reject 后释放；重连只清 `busy`，仍保留 `settling`。挂起期间 keep/review/accept/clear/restore/prompt/new/resume 均失败关闭，discovery 等待屏障；旧结果不覆盖当前状态，排空后当前 revision 可继续。
- **本轮修复并新增回归：零变更轮次陈旧终态标记。** 既有的 `persistEmptySettlement` 在 `markAccepted` 完成前保持 `settling`；本轮修复 generation 失效后 resolve/reject 只释放旧 prompt、使该 `settling` 永久遗留的问题。最终实现仅在仍为 `settling` 且无 active turn/turnId、checkpoint、review 队列（以及未 dispose）时恢复其专属空轮次为 `idle`，否则不覆盖新状态。覆盖 discovery、resume、Prompt、new、auto-new、reset 与真实引擎/存储的 resolve/reject 两条路径。
- Webview 的 25 个 SSR/模型用例覆盖 pending 恢复面板、按钮禁用、严格 revision/ID 消息、确认绑定、全部四桶/五状态文案，以及重连/失效后 `busy:false + settling:true` 时所有冲突操作禁用并显示双语 settling 文案。

### 2.2 P1/P2 live 的层级与本轮实测

- **P1 live：** 驱动真实 CLI 与 `DshRuntime + AcpClient + SessionController` 的 P1 流程（真实模型短答/取消/崩溃/重启/显式恢复），未注入 Checkpoint driver。它证明 P1 契约没有回归，**不是 P3 与真实模型的组合验证**。
- **P2 真实审批：** 驱动 `DshRuntime + AcpClient(decide)`，真实 `write` 工具四轮均在第 1 次尝试命中：

| 轮次 | 回传决定 | `stopReason` | 目标结果 | 耗时 |
|---|---|---|---|---:|
| allow-once | `allow_once` | `end_turn` | 文件存在且 `bytesMatched: true` | 1643 ms |
| reject-once | `reject_once` | `end_turn` | 目标文件不存在 | 1409 ms |
| cancel-pending | hold，等待取消（signal aborted） | `cancelled` | 目标文件不存在 | 827 ms |
| after-cancel | `allow_once` | `end_turn` | 同会话下一轮落盘且字节匹配 | 1370 ms |

P2 live 清理输出为 `{"tempRemoved":true,"outsideRemoved":true,"outsideDirParent":"D:\\"}`。两套 live 均未经过 P3 Checkpoint / ChangeBar，也未执行“真实 CLI 审批 → 实际点击产品 Webview 按钮 → 磁盘副作用”的组合 E2E。

### 2.3 真实 VS Code Extension Host 集成（双版本通过，evidence boundary 未变）

本轮 1.151.1 与 1.93.0 均由 `npm run test:integration` 重新构建并运行真实 Extension Host，输出 `Extension Host integration test PASSED`，随后清理隔离临时目录。当前 P3 夹具在真实 Extension Host 中覆盖：

- 真实 `CheckpointService`/CAS、真实 `TextDocumentContentProvider` 与 `vscode.diff`、真实脏 `TextDocument` 和真实磁盘：Prompt 前 sealed baseline、A/M/D review、冻结 Diff、脏文档恢复零写入、保存后恢复、accept/clear/prune。
- **P3-B1/B3 回归：** 真实脏编辑器使 Prompt 零 RPC、零 manifest 写入、保留草稿，错误包含 `DIRTY_DOCUMENTS` 与保存提示；保存后允许发送。无存储 URI 时 `checkpointStorageRoot()` 返回 `undefined`，服务 `listRecoveryCandidates`/`createBaseline` 均以 `STORAGE_UNAVAILABLE` 拒绝，启动门禁停止旧运行时并保持 `process_error`，已建立连接下请求 Prompt 仍为零 RPC。
- **启动发现：** 发现同步门禁期间不启动；取消/root 变更使结果作废后不缓存、不出现 `process_error`；失败停止旧运行时且阻止 Prompt，显式重试成功；同 root reset 强制重新发现，同 root 重连使用已成功缓存。
- **重启恢复与跨进程：** 真实 store 中 UNSENT 幽灵 baseline 保持落盘但不生成 review；pending 的伪造 accept/clear 零确认、零终态标记、零删除/GC、零队列推进；真实 `WebviewPanel` 消息路由经 `dispatchSessionMessage` 到达控制器，显式 `recoverTurn` 在宿主确认后生成；独立 OS 进程写入同 root 的 reconcile 后，控制器重读并显示该真实 manifest，不重复 reconcile、不覆盖；`restart_recovery` 来源在再次重启后仍可见。
- **会话安全与无旧连接回归：** 标记写入失败时零 Prompt/cancel、保留草稿、留下 UNSENT baseline 且不生成 review；`process_error` 释放旧连接存在时的 busy，迟到 resolve/reject 不覆盖重连 review，当前 revision 重试成功。另覆盖“离线且无旧连接时发起 accept → 直接 ready 重连”：resolve/reject 两种迟到结果下均立即 `busy:false`、不自动新建会话，并用当前 revision 重试成功。
- **本轮新增真实引擎反例与回归（resolve/reject 各跑一遍）：** 将已发出的整轮 restore 挂在真实 `CheckpointService.restoreTurn` 的本地 Promise；`process_error` 后以无旧连接 ready 重连，断言 `busy:false` 且 `settling:true`，keep/review/accept/clear/restore/prompt/new/resume 零写入、零 RPC、零确认框。旧 Promise 排空后 revision 不变、旧结果不投影，随后 keep、重新核对、恢复重试、当前 accept 与新轮次均可完成（`extensionHost.suite.ts:2147–2421`，由 `run()` 第 3103 行调用）。
- **本轮新增零变更 marker 真实宿主夹具：** 真实 baseline/reconcile 产生零变更后，将真实 `markAccepted` 写入挂起；断线重连仍保持 `settling`，无 review/队列泄漏，Prompt/new/resume/discovery 均被阻断且零 RPC；resolve/reject 后按条件恢复 idle，无幽灵 review，随后 discovery/resume/新零变更轮次继续。另覆盖 auto-new 延迟至 marker 排空、reset 后旧 marker 不覆盖新状态（`extensionHost.suite.ts:2423–2887`，由 `run()` 第 3105–3110 行调用）。

**关键层级限制：** 这些夹具仍自行构造 `CheckpointService`/Provider/`SessionController`，Agent RPC 对端仍是 `MockAgentClient`；它们绕过生产 `activate()` 组合根，也没有点击产品 `ChangeBar` 实际渲染的按钮。真实 `WebviewPanel` 夹具只验证消息从面板到 `dispatchSessionMessage` 的宿主路由，不等同于“真实 CLI → 实际 Webview 点击 → 宿主模态确认 → 磁盘副作用”的单条组合 E2E。marker 初始化精确交错与无旧连接 recover/clear 仅由模块/控制器回归覆盖；无旧连接 accept、旧 restore 挂起与零变更 marker 已上探到真实 Extension Host。

## 3. 已关闭项与回归证据

| 项 | 当前行为与代码证据 | 回归证据 |
|---|---|---|
| 早期 P3-B1：发送前脏文档门禁 | `CheckpointService.createBaseline` 在扫描/写入前 await `assertCleanBaselineDocuments`；脏文档报 `DIRTY_DOCUMENTS`，adapter 抛错/畸形列表报 `DIRTY_STATE_UNAVAILABLE`，零 store 调用、零 Prompt，不自动保存。见 `src/extension/checkpoint/service.ts:258–303`。 | `test/checkpointService.test.ts:68–153`；`test/integration/extensionHost.suite.ts:1011–1054`。 |
| 早期 P3-B2：崩溃/重启 orphan baseline 无产品路径 | `listRecoveryCandidates` 只读发现，控制器排队为 `recovery: pending`（无 reconcile），仅显式 `recoverTurn` 经宿主模态后重读/生成 reconcile，持久化 `captureSource: restart_recovery`，再次启动显示为 `generated`。见 `src/extension/checkpoint/service.ts:399–420`、`src/extension/session/sessionController.ts:1790–1916`。 | `test/sessionCheckpoint.test.ts:1273–1411`；真实宿主 `test/integration/extensionHost.suite.ts:1264–1631`。 |
| 早期 P3-B3：无安全存储回退 OS 临时目录 | 生产根仅来自 `context.storageUri ?? context.globalStorageUri`；两者皆缺时 `CheckpointService.store` 抛 `STORAGE_UNAVAILABLE`，不创建 temp/PID 目录，启动门禁停止运行时且不 Prompt。见 `src/extension/extension.ts:59–68,153–157`、`src/extension/checkpoint/service.ts:235–248`。 | `test/checkpointService.test.ts:155–201`；`test/integration/extensionHost.suite.ts:1056–1096`。 |
| 原 1：discovery 被 reset 作废后仍启动 | 发现返回显式 `{ applied: true, superseded: false }` 或 `{ applied: false, superseded: true }`；只有 `applied: true` 且 `superseded: false` 才能缓存 root / 启动运行时。提交广播后的再次 token 复核覆盖广播重入 reset。见 `src/extension/session/sessionController.ts:66–77,1428–1545`、`src/extension/extension.ts:79–112`。 | `test/sessionCheckpoint.test.ts:1602–1685`；`test/integration/extensionHost.suite.ts:1108–1262`。 |
| 原 2/3：pending accept/clear 跨窗口竞态 | 采用保守 fail-closed：`recovery === pending`（无已封存 reconcile）在 Webview 不提供 accept/clear/diff/restore；宿主在确认、marker、delete、GC、队列推进之前直接拒绝 accept 与 clear；必须先显式 recover 并展示 reconcile。正常已封存 review 的 accept/clear 才走原流程。见 `src/extension/session/sessionController.ts:1708–1724,2155–2192`、`src/webview/checkpoint.ts:33–41`。 | `test/sessionCheckpoint.test.ts:1239–1269,1328–1368`；`src/webview/p3Webview.test.tsx:262–290`；真实宿主 `extensionHost.suite.ts:1380–1406`。 |
| 原 4：零 Prompt 幽灵 baseline | 严格 `prompt-state.json` 绑定 `turnId + baselineDigest`；发送前同步 `markPromptSent` 写 `SENT`，写失败阻止 RPC；发现时无 reconcile 的 `UNSENT` 跳过；无 marker 旧清单合成 `LEGACY_UNKNOWN` 并保守显示；坏 marker 失败关闭。见 `src/extension/checkpoint/types.ts:130–134`、`store.ts:606–655,788–823,1192–1193`、`service.ts:399–420`。 | `test/checkpointStore.test.ts:168–630`；`test/checkpointService.test.ts:398–459`；`test/sessionCheckpoint.test.ts:1413–1455`；真实宿主 `extensionHost.suite.ts:1867–1924`。 |
| 原 5：非 ready 环境遗留 busy | 所有非 ready 进入 `setEnvironment` 时先 detach/invalidate，随后投影及 `reviewQueue` 所有 view 清除 busy；迟到 callback 因 generation/opToken 过期不覆盖当前 review。见 `src/extension/session/sessionController.ts:510–531,581–632,683–725,760–771`。 | `test/sessionCheckpoint.test.ts:1688–2005`；真实宿主 `extensionHost.suite.ts:1926–2028`。 |
| 复核新增：无旧连接 ready 重连 busy | 共享 `releaseReviewBusy` 同时清理投影与全部队列项，并在仍有旧本地 I/O 时标记 `settling`；ready 新连接路径每次 invalidate 后把释放结果并入同一 commit，detach 路径也统一释放。见 `src/extension/session/sessionController.ts:510–531,591–632`。 | `test/sessionCheckpoint.test.ts:2006–2294`（accept/recover/restore/clear 与队列一致性）；真实宿主 `extensionHost.suite.ts:2030–2144`（离线 accept 的 resolve/reject）。 |
| 复核新增：marker 初始化降级竞态 | 初始化只用硬链接 create-if-absent 创建 UNSENT：`EEXIST` 严格重读收敛，绝不对已有 marker 盲 rename；`UNSENT→SENT` 仅走严格校验后的替换，替换前重读并保留已发布 SENT，坏 marker 失败关闭。见 `src/extension/checkpoint/store.ts:708–822`。 | `test/checkpointStore.test.ts:440–630`（初始化×mark、初始化×初始化、legacy mark×初始化、mark×mark、坏 marker 两处插入）。 |
| **本轮关闭：旧 restore 覆盖 keep** | 已发出的本地 Checkpoint I/O 同步登记到 `localCheckpointIo`，实际 Promise settle 后才释放；重连释放 `busy` 时若 I/O 未排空则保留/设置 `settling`。keep/review/accept/clear/restore/prompt/new/resume 与 auto-new、discovery 均受该屏障约束；旧结果不覆盖当前 review，排空后当前 revision 可继续。见 `src/extension/session/sessionController.ts:423–500,510–545,822–828,961–964,1445–1468,1613–1619,2171–2175`。 | 控制器回归 `test/sessionCheckpoint.test.ts:2296–2439`（resolve/reject 两种结果、全部入口阻断、排空后重试）；真实 `CheckpointService`/store 宿主回归 `test/integration/extensionHost.suite.ts:2147–2421`。 |
| **本轮关闭：零变更 marker 永久 settling** | 既有流程在 `markAccepted` 完成前保持 `settling`；本轮修复的是 generation 失效后，旧实现 stale resolve/reject 只释放旧 prompt、遗留该 `settling`。最终实现中，stale generation 的 resolve/reject 仅释放旧 prompt，并在 `turnState === settling`、无 active turn/turnId、无 checkpoint、无 review 队列且未 dispose 时恢复 idle；上述任一条件不满足时只释放 prompt、不提交状态。见 `src/extension/session/sessionController.ts:1240–1301`。 | `test/sessionCheckpoint.test.ts:2739–2941`（discovery/resume/Prompt/new/auto-new/reset）；真实 store 宿主回归 `test/integration/extensionHost.suite.ts:2423–2887`。 |

### 3.1 本轮关闭的两个真实引擎反例

1. **旧 restore 覆盖 keep（修复前 PoC，已关闭）。** 真实引擎反例先让一个已授权、已发出的整轮 restore 停在 `CheckpointService.restoreTurn` 的本地 Promise；随后触发 `process_error`，再以无旧连接 ready 重连。旧实现只清除 `busy`，没有 `settling` 屏障，因此 keep 可被接受并记为保留；旧 restore 随后 resolve 并完成它先前已获授权的写回，磁盘字节被改回轮前值，和用户刚选择的 keep 矛盾。generation 只阻止迟到回调投影到新 review，不能撤销已经开始的文件写入。最终实现把这类操作同步登记到 `localCheckpointIo`：重连后 `busy:false`，但在底层 Promise resolve/reject 之前保持 `settling`，所有冲突审查动作、新轮次、会话创建/恢复与 auto-new 均失败关闭，discovery 等待排空；旧结果不投影。
2. **零变更 `markAccepted` 的 stale-generation 永久 `settling`（修复前反例，已关闭）。** 真实引擎反例让零变更轮次停在 `persistEmptySettlement → markAccepted`；generation 失效后，旧实现在 resolve/reject 分支只解开 prompt，未恢复其自身遗留的 `settling`，也没有 active turn 可再推进，导致 discovery/resume/new/prompt 永久被阻断。最终实现仅在该空轮次确无新 owner 时恢复 idle；若已有新 turn、checkpoint、队列或 reset 后状态，只释放旧 prompt，绝不覆盖新状态。该修复同时针对 resolve 与 reject，而不是只修成功路径。

**边界说明：** `localCheckpointIo` 屏障不会取消或回滚已发出的本地 I/O；它阻断新的冲突操作，等待旧 Promise 真 settlement。因此旧 restore 的已授权写入仍可能在重连后、屏障解除前完成一次；用户不能在它未结束时先完成 keep 再被旧写入覆盖。屏障解除后当前 revision 的审查结果可继续操作。底层 Promise 永不 settle 时，相关操作将保持 fail-closed；这属于明确的活性边界，见 §6。

以上关闭项针对已记录反例与精确交错，不构成对全部跨窗口/并发场景的保证。

## 4. 独立复核结论与边界

- focused critic 最近一次复核的结论是：**代码与测试未发现新的阻塞，唯一验收阻断是文档仍描述修复前状态。** 该文档阻断已由本轮 8 份文档按最终工作树更新，已由主代理复核确认并完成 P3 验收；本报告记录主代理验收结论。
- critic 已独立检查零变更 `markAccepted` 的 resolve/reject 条件恢复、真实 store/引擎夹具，以及 `localCheckpointIo`/`settling` 对审查动作、Prompt、会话切换、auto-new 与 discovery 的门禁；未发现永久 busy、死锁或把新合法 settling 误改回 idle。
- critic 的复核命令结果为：`npm run typecheck` 通过；`npm test` **18 文件通过 / 2 live 跳过，308 passed / 2 skipped**；VS Code 1.151.1/1.93.0 `npm run test:integration` 均通过并清理临时目录；P1 live 与 P2 真实审批 live 各 1 passed；`npm audit` 0 漏洞；`git diff --check` 通过。本轮另行重跑了包含 `npm run build` 在内的完整矩阵（§2），结果一致。
- **非阻塞残余（本轮确认）：** 真实宿主夹具仍自建 service/controller、使用 `MockAgentClient`、绕过生产 `activate()`，且未点击产品 Webview 的实际按钮；详见 §2.3 与 §6。未发现应继续阻止代码验收的开放问题。

## 5. Prompt-state、pending 与 discovery 的准确语义

### 5.1 Prompt-state 来源与 legacy 兼容

- `prompt-state.json` 位于每个已提交 turn 的存储目录，schema 严格绑定当前 `turnId` 与该 baseline 的 digest；状态只持久化 `UNSENT`/`SENT`。`LEGACY_UNKNOWN` 从不落盘，只由“已封存 baseline 但缺少 marker（旧清单）”合成。见 `src/extension/checkpoint/store.ts:606–655`、`types.ts:130–134`。
- `SENT` 的语义是“可能已发送”：控制器必须在 Prompt RPC 之前、同一同步段内写入 marker；写入失败则不调用 RPC。baseline 后、marker/RPC 前取消留下 `UNSENT`；它在 discovery 中不产生无 reconcile review。
- 有 reconcile 的轮次无论 marker 如何都保留既有审查/接受逻辑；无 reconcile 时 `UNSENT` 跳过，`SENT` 与 `LEGACY_UNKNOWN` 返回为恢复候选。坏 marker、坏 baseline、越界 marker 均失败关闭且不被覆盖。旧 reconcile 若省略 `captureSource` 按 `turn_end` 读取；显式重启恢复写 `restart_recovery`。
- 初始化只在缺少 marker 时以硬链接 create-if-absent 创建 `UNSENT`，不覆盖已存在的 `SENT`/`UNSENT`；`markPromptSent` 对 `UNSENT` 经最终严格校验后替换为 `SENT`，对缺失 marker 使用 create-if-absent 直接创建 `SENT`。因此并发发布不会被初始化降级；这仍是单对象发布保证，不是跨进程全局锁。

### 5.2 pending 与重启恢复

- 这里的 pending 指重启发现、尚无已封存 reconcile 的 `recovery: pending`。它没有可审阅的轮末 manifest，因此 UI/宿主禁止直接 accept、clear、diff、restore；accept/clear 在确认、marker、delete、GC 和队列移动之前即被拒绝。
- 唯一前进路径是显式 `checkpoint/recoverTurn`：宿主先模态确认，再重读当前磁盘；若另一窗口已提交 reconcile，则展示其真实 manifest（`recovery: none` 或 `generated`，取决于来源）而不是重新扫描覆盖；若需本地生成，则以 `outcome: interrupted`、`captureSource: restart_recovery` 封存。生成后的 review 才可使用正常 accept/clear/restore。
- 该保守方案关闭了原 pending accept/clear TOCTOU，但没有实现 turn 级跨进程锁；首版仍不承诺同一工作区多窗口互斥。

### 5.3 发现结果 applied/superseded

- 发现只读，不写 accepted/reconcile、不扫描工作区、不 prune/GC。只有成功完成并仍拥有 token 的尝试返回 `applied: true, superseded: false`；reset、dispose、root 替换、process_error 或同步 broadcast 重入使 token 失效时返回 `superseded`。
- 宿主门禁只接受显式 applied：superseded/cancelled 不缓存 root、不发布 `process_error`、不启动运行时；同一 root 的 reset 后下一次串行 boot 必须重新发现。失败则停止旧运行时并保持非 ready，直至显式重试。

### 5.4 settling 与本地 I/O 屏障

- 已派发且可能修改工作区或持久状态的本地 Checkpoint I/O 通过 `trackCheckpointLocalIo` 同步增加计数，并在底层 Promise resolve/reject 后幂等释放；释放归零后才唤醒 discovery waiter、清除 review 的 `settling` 并尝试 `maybeAutoCreate`。
- 重连/断线释放的是瞬时 `busy`，不取消旧 I/O，也不在 `localCheckpointIo > 0` 时把 review 假报为空闲。`keepFile`、`reviewFile`、accept、clear、restore、Prompt、会话切换/创建/恢复、auto-new、discovery 都检查 `hasSettlingCheckpointIo`；discovery 还需等待屏障，等待可被新的 token/reset 作废。
- 旧回调只能更新仍对应当前 generation/opToken/revision 的 review；迟到结果不写 `lastResult`/`error`。屏障解除后使用当前 revision 重试；旧 I/O 不会自动取消。
- 零变更轮次的 `markAccepted` 也是屏障的一部分：它完成前状态保持 `settling`，失败且 generation 仍有效则转入带错误的 review；旧 generation 的 resolve/reject 只在条件满足时恢复其专属空轮次到 idle。

## 6. 剩余风险与证据边界

1. **底层 Promise 永不 settle 与不可取消 I/O：** `localCheckpointIo`/`settling` 只让新操作失败关闭，不取消底层写入。若驱动或存储设备的 Promise 永不 resolve/reject，相关 review 或零变更轮次会持续处于 `settling`，相关入口持续被阻断，直至 disposal/重置或底层完成；未设自动超时或强制解锁。
2. **崩溃持久性残余：** marker/manifest 临时文件 fsync 后只做 rename/link 发布，不 fsync 父目录；掉电场景 rename 可能丢失，marker 可能退回 UNSENT（现有 manifest 写入同样如此）。建议记录为残余风险并在后续持久性设计中处理。
3. **组合 E2E 未执行：** 没有“真实 CLI 建立 P3 基线 → 真实 Agent 写入 → 点击产品 ChangeBar 实际渲染的按钮 → 宿主模态 → 磁盘副作用”的单条真实 Extension Host 用例；P1/P2 live 不经过 P3，P3 集成使用 MockAgentClient 且自行构造服务/控制器、绕过生产 `activate()`。真实 WebviewPanel 消息路由不等同真实 UI 点击。
4. **人工视觉/辅助技术未执行：** 未做人工 320px 物理宽度、深浅/高对比度主题、屏幕阅读器朗读或完整 Tab/Shift+Tab 顺序实测；SSR/模型断言不能写成人工可访问性验收通过。
5. **TOCTOU：** 恢复执行前尽量晚复核哈希/根与父目录身份/链接/脏文档/host state，但 Node 路径操作无原子 compare-exchange；预检到最终 rename/unlink/排他创建之间仍有对抗性替换窗口（`src/extension/checkpoint/restore.ts`）。
6. **GC 与跨窗口并发未压力验证：** 单测覆盖 pending 保护、坏台账时 prune 整体失败、未引用对象清理和并发 store 发布；但未覆盖 prune 与恢复/Diff 读取并发、跨窗口多 store 同时写入、崩溃后 CAS/临时文件并发清理；baseline/reconcile/marker 的排他是单对象发布保证，不是跨进程全局锁。
7. **非原子与副作用：** 恢复不承诺跨文件事务；中途失败停止并列出四桶；清理临时文件失败可保留并报告；不撤销命令、网络、数据库或模型上下文，不操作 Git index/提交/stash。
8. **保留 P2 边界：** 真实审批按钮组合 E2E、人工视觉/辅助技术、历史草稿非空失败根因等仍见 [P2 验证报告](./p2-validation.md)；P3 的通过项不消除这些既有边界。
9. **发现范围只读、无自动恢复：** 未知轮次只呈现待审，不自动扫描、不自动 reconcile、不自动重试 Prompt；用户显式恢复前不能把 pending 当成已审阅结果处理。

## 7. 历史失败与历史阶段记录（保留，不抹去）

- **1.151.1 首次 P3 波次集成：** 既有 P2 选区断言失败，错误 `Adding a selection must not submit a prompt`，`1 !== 0`（`%TEMP%\dsh-p3-integration-1.151.1.log`）。同一代码后来通过；根因未插桩定位、未修改该断言。本轮双版本绿色不证明该历史失败已修复。
- **1.151.1 第二次集成：** 夹具期望 `restored` 实际为 `blocked`（`%TEMP%\dsh-p3-integration-1.151.1-rerun.log`）。交接记录称夹具错误地重建已删除的 `old.ts`，真实引擎正确以 `TARGET_RECREATED` 阻断；修正夹具为真实轮末态后通过。这是夹具构造错误，不是引擎误判。
- **更早的 P3 阶段性报告：** 曾记录 P3-B1（发送前脏文档）、P3-B2（orphan baseline 产品能力）、P3-B3（无存储回退 temp）三项 open blockers；最终代码已修复并在上述测试中回归，不应再列为当前阻塞。
- **中间复核记录：** 曾提出无旧连接的 ready 重连 busy、marker 初始化覆盖并发 SENT；最终代码已按 §3 关闭并回归。本轮又关闭旧 restore 覆盖 keep 与零变更 marker 永久 settling 两项，修复前反例保留在 §3.1，均不是当前阻塞。
- **旧计数：** 历史保存点记录过默认测试 239、266、285 与 297 用例；它们不代表本轮结果，本报告只采用本轮 **308 通过 / 2 跳过**及双版本集成结果。
- **P2 历史失败：** 首轮双版本各出现 1 次草稿文本非空断言失败（1.151.1 实际 `he`），根因仍未定位；本报告不将其重新分类为已解决。
- **本轮：** 1.151.1 与 1.93.0 均首次运行通过，未复现上述历史失败；未为“修绿”修改产品或测试。

## 8. 私有仓库、清理与后续步骤

- `gh repo view --json nameWithOwner,isPrivate` 返回 `{"isPrivate":true,"nameWithOwner":"ssda56/vscode-dsh"}`；未执行推送、发布、提权或可见性修改。
- 两次集成均输出临时目录清理完成；P1/P2 live 自带清理；未读取、复制或打印凭据内容。本轮验证日志保留在 `%TEMP%\dsh-p3-overlap-final`，不是产品数据或测试工作区。
- 本任务仅更新 8 个文档路径（[P3 验证报告](./p3-validation.md)、[P3 恢复点](./p3-resume.md)、[需求规格](../requirements.md)、[系统架构](../architecture.md)、[交互规范](../ui-ux-spec.md)、[AGENTS](../../AGENTS.md)、[README](../../README.md)、[中文 README](../../README.zh-CN.md)）；不改产品、测试、配置，不提交、不推送。
- **下一步：** 由主代理按验收判据核对最终代码、独立复核结论、本轮全量结果与这 8 份文档，确认文档阻断解除后完成 P3 验收。验收后按用户要求停止，不进入 P4/P5；若验收要求进一步修改，仅做限定修正并重新验证，不沿用本轮结果。
