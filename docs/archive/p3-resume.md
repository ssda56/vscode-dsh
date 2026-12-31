# P3 工作保存与恢复点（最终工作树，已由主代理验收）

> **当前状态：最终工作树的默认测试、双 typecheck、构建、audit、P1/P2 live 与 VS Code 1.151.1/1.93.0 真实 Extension Host 集成均通过；独立 focused critic 对代码与测试无阻塞，唯一文档准确性阻断已在本轮 8 份文档收口，并已由主代理复核、完成 P3 验收；P3 是内部原型，未发布。** 当前分支 `p3-checkpoint-wip` 的 `HEAD` 为 `b3673ee`；工作树中有 16 个未提交的 P3 源码/测试修改，本任务另更新 8 个文档。最终验证结果、命令、日志、历史失败和残余边界以 [P3 最终验证报告](./p3-validation.md) 为准。P4/P5 尚未开始；仓库 `ssda56/vscode-dsh` 仍为私有。

## 保存内容

- P3 Checkpoint 引擎及生产接线：CAS 冻结原生 Diff、ChangeBar 双视图、接受/保留/单文件/整轮恢复与清理。
- 发送前宿主权威脏文档门禁；无 workspace/global storage URI 时失败关闭、绝不回退 `os.tmpdir()`。
- 只读启动发现、显式 `{ applied, superseded }` 结果、重启/崩溃未结算轮次的待审队列与显式 `recoverTurn`。
- 严格 Prompt 状态标记 `UNSENT`/`SENT`、合成 `LEGACY_UNKNOWN`、无 reconcile 的 UNSENT 跳过、`restart_recovery` 来源持久化；marker 缺少时以硬链接 create-if-absent 初始化，不覆盖并发 SENT。
- 对无已封存 reconcile 的 pending review，Webview 与宿主保守拒绝直接 accept/clear/diff/restore；必须先显式 recover 并展示 reconcile。
- 所有非 ready 环境及无旧连接的 ready 新连接释放 busy；旧 generation 迟到回调隔离；严格 revision 与宿主 `sourceAck` 授权。
- 已派发且可能修改工作区或持久状态的本地 Checkpoint I/O 同步登记到 `localCheckpointIo`；底层 Promise 实际 resolve/reject 前，review 保持 `settling`，冲突动作和新工作失败关闭，旧结果不覆盖当前状态。
- 零变更轮次在 `markAccepted` 持久化期间保持 `settling`；stale-generation 的 resolve/reject 只在仍为 `settling` 且无 active turn/turnId、checkpoint、review 队列时把其专属空轮次恢复为 `idle`，绝不覆盖新 turn/checkpoint/队列/reset 状态。
- 相关单元测试、真实 Extension Host 集成和本报告/状态文档；所有产品/测试改动仍属上游波次，尚未提交。

## 本轮已执行并通过的检查

以下结果按最终代码/测试重新执行，覆盖已记录反例与精确交错；不消除“残余边界”中列出的未验证范围。日志位于 `%TEMP%\dsh-p3-overlap-final`。

| 检查 | 本轮结果 |
|---|---|
| `npm test` | 18 文件通过、2 个 live 文件跳过；**308 用例通过、2 跳过**；Duration `6.09s` |
| `npm run typecheck` | 退出码 0；宿主与 Webview 均通过 |
| `npm run build` | 退出码 0；esbuild 扩展与 Vite 288 模块生产包通过 |
| `npm audit --json` | 0 个漏洞 |
| P1 live | `1 passed`；真实回复、取消、崩溃、重启、显式 resume 通过；`5.81s` |
| P2 真实审批 live | `1 passed`；四轮均 attempt=1、`totalObservedToolCalls=4`、`finalPendingDeciders=0`；临时目录/越界目录清理完成；`8.95s` |
| VS Code 1.151.1 | `Extension Host integration test PASSED`；临时目录清理 true |
| VS Code 1.93.0 | `Extension Host integration test PASSED`；临时目录清理 true |
| `git diff --check` | 通过 |

详细命令、退出码、测试文件计数、日志名和层级边界见 [P3 最终验证报告 §2](./p3-validation.md)。旧保存点的 239、266、285、297 用例计数不再作为当前结果。

## 已关闭项与回归

原五项对抗反例、更早 P3-B1/B2/B3，以及前次间隔复核提出的无旧连接 busy、marker 初始化降级均已关闭；本轮又关闭旧 restore 覆盖 keep 与零变更 marker 的永久 settling：

1. **发现作废：** 返回 `applied` / `superseded`；只有 `applied` 才缓存 root 和启动运行时；同步广播后的最终复核覆盖 reset 重入。见 `src/extension/session/sessionController.ts:1428–1545` 与 `test/sessionCheckpoint.test.ts:1602–1685`。
2. **pending accept：** 无已封存 reconcile 时 Webview 隐藏、宿主在确认/marker 之前拒绝，返回保持原 revision；必须先 recover 展示 reconcile。见 `src/extension/session/sessionController.ts:1708–1724` 与 `test/sessionCheckpoint.test.ts:1239–1269`。
3. **pending clear TOCTOU：** 同样在确认、删除、GC、队列移动前直接拒绝；不采用无锁隔离目录/强制删除来“修复”。见 `src/extension/session/sessionController.ts:2155–2192`。
4. **零 Prompt 幽灵 baseline：** `prompt-state.json` 绑定 `turnId + baselineDigest`；marker 写失败阻止 RPC；无 reconcile 的 UNSENT 不产生 review；缺失 marker 为保守 `LEGACY_UNKNOWN`；坏 marker 失败关闭。见 `src/extension/checkpoint/store.ts:606–655,788–823`、`test/checkpointStore.test.ts:168–630`、`test/sessionCheckpoint.test.ts:1413–1455`。
5. **非 ready 环境与旧连接存在时的 busy：** 投影与队列统一清除 busy，迟到回调不得覆盖新 review，可重试。见 `src/extension/session/sessionController.ts:510–531,581–632` 与 `test/sessionCheckpoint.test.ts:1688–2005`。
6. **无旧连接的 ready 重连 busy（前次复核问题，已关闭）：** 共享 `releaseReviewBusy` 清理投影和全部队列项；ready 新连接路径在 invalidate 后把释放结果并入同一 commit，detach 路径统一释放。见 `src/extension/session/sessionController.ts:591–632`；`test/sessionCheckpoint.test.ts:2006–2294` 覆盖 accept/recover/restore/clear 与队列一致性，真实宿主 `extensionHost.suite.ts:2030–2144` 覆盖离线 accept 的 resolve/reject。
7. **marker 初始化覆盖并发 SENT（前次复核问题，已关闭）：** 初始化改为严格重读 + 硬链接 create-if-absent，`EEXIST` 收敛并保留已有 SENT/UNSENT；`UNSENT→SENT` 只经最终校验后的替换，坏 marker 失败关闭。见 `src/extension/checkpoint/store.ts:708–822`；`test/checkpointStore.test.ts:440–630`。
8. **旧 restore 覆盖 keep（本轮真实引擎反例，已关闭）：** 旧实现只清 busy，重连后 keep 会被接受，而已经发出的 restore 随后写回轮前字节。最终实现同步登记本地 Checkpoint I/O，重连仍 `busy:false` 但保留 `settling`；keep/review/accept/clear/restore/prompt/new/resume、auto-new 与 discovery 在底层 Promise settle 前全部被屏障约束，旧结果不投影，排空后当前 revision 可继续。见 `src/extension/session/sessionController.ts:423–500,510–545,822–828,961–964,1445–1468,1613–1619,2171–2175`；控制器回归 `test/sessionCheckpoint.test.ts:2296–2439`，真实 `CheckpointService`/store 宿主回归 `extensionHost.suite.ts:2147–2421`。
9. **零变更 `markAccepted` stale-generation 永久 settling（本轮真实引擎反例，已关闭）：** 既有的 `persistEmptySettlement` 流程在 marker 持久化前保持 settling；本轮修复 generation 失效后 stale resolve/reject 只释放旧 prompt、遗留该 settling 的问题。最终实现中，stale resolve/reject 仅在无新 active turn、checkpoint 或队列且状态仍为 settling 时把该空轮次恢复 idle，否则只释放旧 prompt。见 `src/extension/session/sessionController.ts:1240–1301`；`test/sessionCheckpoint.test.ts:2739–2941` 覆盖 resolve/reject、discovery/resume/Prompt/new/auto-new/reset，真实宿主 `extensionHost.suite.ts:2423–2887`。
10. **更早的 P3-B1/B2/B3：** 发送前脏文档预检、orphan baseline 显式恢复路径、无存储回退 OS 临时目录均已在当前代码修复并有回归，分别见 `src/extension/checkpoint/service.ts:258–303,399–420`、`src/extension/extension.ts:59–68,153–157`。

修复前反例与当前回归的精确说明见 [P3 最终验证报告 §3.1](./p3-validation.md)。屏障不取消旧本地 I/O；旧 restore 的已授权写入仍可能在重连后、屏障解除前完成一次，新 keep 等冲突动作在它期间不会被接受。

## 残余边界（不因本轮关闭项而消失）

- **底层 Promise 永不 settle：** `localCheckpointIo`/`settling` 是 fail-closed 屏障，不取消或回滚已发出的 I/O。若本地写入 Promise 永不 resolve/reject，相关 review 或零变更轮次会持续 `settling` 并阻止新动作；没有自动超时解锁。旧 restore 的已授权写入仍可能在重连后完成。
- marker/manifest 临时文件 fsync 后仅 rename/link 发布、不 fsync 父目录，掉电时发布可能丢失（非本轮新增，建议记录为持久性残余风险）。
- 真实 CLI → 产品 Webview 实际点击 → 宿主模态 → 磁盘副作用组合 E2E 未执行；P3 集成仍用自建服务/控制器与 `MockAgentClient`，绕过生产 `activate()`；真实 WebviewPanel 消息路由不等于真实 UI 点击。
- 人工 320px、高对比度、屏幕阅读器、完整键盘顺序未实测。
- TOCTOU 最终系统调用窗口、GC 与恢复/Diff 并发、跨窗口多 store 同时写入未关闭/未压力验证；首版不承诺多窗口互斥；marker/baseline/reconcile 的发布保证不是跨进程全局锁。
- 恢复不承诺跨文件事务，不撤销命令/网络/数据库副作用或 Git 操作。
- P2 保留边界（真实审批按钮组合 E2E、历史 `he` 草稿失败根因等）仍见 [P2 验证报告](./p2-validation.md)。

## 验收顺序与文档状态

1. focused critic 已复核最终代码；代码/测试未发现阻塞，唯一文档准确性阻断已在本轮更新，已由主代理复核确认。
2. 本保存点已按最终代码重跑默认测试、双 typecheck、构建、audit、P1/P2 live、VS Code 1.151.1/1.93.0 集成与 `git diff --check`，结果见 [P3 最终验证报告 §2](./p3-validation.md)。
3. 主代理已逐条核对验收判据和实际证据并完成 P3 验收；文档已更新为“已由主代理验收”。
4. 验收通过后按用户要求停止，不进入 P4/P5；不提交、不推送，除非主代理后续明确要求。若验收提出修正，则限定修改范围并重新验证相关矩阵。

- [P3 最终验证报告](./p3-validation.md) 已按最终代码、全量结果、独立复核边界、新关闭项与残余边界更新；主代理已验收。
- 仓库 `ssda56/vscode-dsh` 已核实私有；当前没有后台任务在运行；未提交、未推送。
