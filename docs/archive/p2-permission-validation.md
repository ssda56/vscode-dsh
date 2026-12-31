# DSH for VS Code — P2 真实工具审批硬门槛验证报告

> **状态：P2 审批硬门槛已闭合（真实 CLI + 真实模型 + 真实 write 工具实测通过，连续两次完整运行均通过）。**
> 本报告仅覆盖 P2 前置的真实审批门禁验证；不包含 P2 审批 UI 实现，不修改产品代码、全局配置或凭据。

## 1. 验证边界与隔离措施

| 项目 | 实测配置 |
|---|---|
| 目标运行时 | 全局安装 `@deepseek-ai/dsh@0.1.5-rc.3`（`lib/bin.js`，`--profile acp --patch <隔离 patch>`），`@agentclientprotocol/sdk@1.4.0` |
| 扩展侧驱动 | 产品现有 `DshRuntime`（`RuntimeIo.connect` 注入带 `decide` 的 `new AcpClient(stdout, stdin, decide)`），未改动任何 `src/**` 代码 |
| 临时工作区 | `os.tmpdir()` 下 `vscode-dsh-p2-gate-*/测试 workspace`（含中文和空格，执行 `git init`） |
| 独立 DSH_HOME | 同临时根下空目录 `isolated home`；测试断言其内**不存在** `.credentials.yaml` |
| 凭据处理 | 仅用 `fs.existsSync` 检查默认凭据路径存在性，patch 文件只写入其路径引用；**从不读取、复制或打印凭据内容** |
| 权限模式 | 子进程 `env` 显式设置 `DSH_PERMISSION_MODE: 'workspace-write'`（覆盖外部继承值）、`DSH_HOME: <隔离目录>`、`DSH_TELEMETRY_DISABLED: '1'`；`shell: false` |
| 越界测试目录 | 在 `D:\` 下创建专用随机目录 `dsh-gate-ext-<uuid>`，经 `realpath` 断言**既不在 `workspaceRoot` 下，也不在 `os.tmpdir()` 下**（`workspace-write` 的 fs 白名单包含 `os.tmpdir()`，放临时目录不会触发审批） |
| 副作用上限 | 仅对 4 个专用测试目标文件尝试 `write`；`decide` 对任何非当前预期路径/会话/缺失选项的请求一律 fail-closed 返回 `reject_once` |
| 清理验证 | 两次运行均输出 `P2_GATE_CLEANUP {"tempRemoved":true,"outsideRemoved":true,"outsideDirParent":"D:\\"}`；进程由 `DshRuntime.stop()` 走 `taskkill /T /F` 回收 |

## 2. 真实触发与关联原理（非合成事件）

1. **为什么 P0/P1 没触发**：`write` 写工作区内文件时 `workspace-write` 沙箱直接放行，不进入审批。只有调用参数同时携带 `sandbox_permissions: "danger-full-access"` 与 `justification` 时，`FsSandboxController.resolvePolicy` 才调用 `approveEscalation` → `ctx.approval.request`。在 `workspace-write` 下 `approval.policy` 为 `'ask'`（非 `'never'`），且 `callId` 存在，因此 `dsh-acp` 真实发出 `session/request_permission`（桥在发送前先 `drainUpdates()`，保证 `tool_call` 更新先到）。
2. **AcpClient decider 与 toolCallId/rawInput 关联**：`session/request_permission` 参数里只有 `sessionId`、`toolCall.toolCallId`、`options`，不含命令或路径。本测试在 `client.onUpdate` 中按 `toolCallId` 累积 `tool_call` / `tool_call_update` 的 `rawInput`；在 `decide(request, signal)` 内按 `request.toolCallId` 查出对应 `rawInput.file_path`、`sandbox_permissions` 和工具名 `write`，核对目标与当前阶段完全一致后才作答。
3. **optionId 映射**：桥提供 `optionId: 'allow-once'/'reject-once'`、`kind: 'allow_once'/'reject_once'`。本测试验证 `request.options` 同时含 `allow_once` 和 `reject_once`，由 `AcpClient` 按唯一 `kind` 映射回实际 optionId（`decide` 只返回 `'allow_once'` / `'reject_once'`，从不硬编码 optionId）。
4. **无合成审批**：`decide` 仅由 `AcpClient` 收到真实 JSON-RPC `session/request_permission` 请求时调用；测试中没有任何伪造的 `session/update` 或假 bridge。

## 3. 实测步骤与脱敏证据

同一 CLI 进程、**同一 session** 内按顺序执行 4 轮：

1. **第 1 轮 `allow_once`**：指令模型对 `outsideDir/allow-1-<rand>.txt` 调一次 `write`（`content` 为随机口令 `DSH-GATE-...`、`sandbox_permissions: 'danger-full-access'`）。`decide` 返回 `allow_once`。断言：`stopReason === 'end_turn'`、`fs.existsSync(target)` 为 true、**文件字节 `Buffer.equals` 与指定 token 完全一致**、关联请求数 1。
2. **第 2 轮 `reject_once`**：同会话对另一个全新文件 `reject-1-<rand>.txt` 发同类 `write` 请求。断言：**审批再次发起**（`permissionRequests: 1`，证明 `allow_once` 未形成会话级信任记忆）、`decide` 返回 `reject_once`、`stopReason === 'end_turn'`、`!fs.existsSync(target)`（目标副作用为零）。
3. **第 3 轮等待审批中 `cancel`**：`decide` 对 `cancel-1-<rand>.txt` 返回**自身永不 resolve 的 Promise**（以此证明释放依赖 `AcpClient` 本地取消机制，而非测试回调主动完成）。确认 `pendingDeciders === 1` 且目标文件尚不存在时调用 `client.cancel(sessionId)`（内部执行本地 `cancelApprovals` abort + 发送 `session/cancel`）。断言：
   - `stopReason === 'cancelled'`（本轮结算取消，90 秒有界等待内返回）；
   - `decide` 收到的 `signal`（即 `AcpClient` 内部 pending controller 的 signal）`aborted === true`（脱敏汇总中 `signalAborted: true`）；
   - `pendingDeciders` 回落到 **0**（本地 pending 释放）；
   - 取消后目标文件仍不存在，额外观察 1 秒仍不存在（无迟到写入副作用）。
4. **第 4 轮同 session 下一轮可用**：在同一 `sessionId` 再次发新目标 `after-cancel-1-<rand>.txt` 的 `write` 审批请求并 `allow_once`。断言：`stopReason === 'end_turn'`、再次触发审批、字节完全落盘匹配。

### 两次独立运行的关键脱敏记录

两次运行均 4/4 轮在第 1 次尝试即触发成功（未消耗有界重试），每轮 `permissionRequests = correlatedRequests = 1`，`totalObservedToolCalls = 4`（无计划外工具调用），`correlatedSummary` 中 `toolTitle` 全部为 `'write'`、`sandboxPermissions` 全部为 `'danger-full-access'`、`options` 全部为 `['allow_once', 'reject_once']`，结束时 `finalPendingDeciders = 0`。

| 轮次 | 第 1 次运行（18:50:26 开始） | 第 2 次运行（18:52:04 开始） | 核对结果 |
|---|---|---|---|
| allow_once | `toolCallId: call_00_tpJbIyYV6P6AcEZqVtzt6226`，2175 ms，`stopReason: end_turn` | `toolCallId: call_00_SZ1GBt0ld7s9bzIw0uMp0488`，1284 ms，`stopReason: end_turn` | 两次均重新询问并 `allow_once`；目标文件存在且字节 `bytesMatched: true` |
| reject_once | `toolCallId: call_00_e0vVo74Ee4PSMva9y4Ih0646`，1421 ms，`stopReason: end_turn` | `toolCallId: call_00_j6eppFAuxi0tkCuuy9MD3839`，1583 ms，`stopReason: end_turn` | 两次均再次触发 `session/request_permission` 后 `reject_once`；`targetExistedAfter: false` |
| 等待中 cancel | `toolCallId: call_00_xrlwZk6TwCYa1cAKlc2R4328`，832 ms，`stopReason: cancelled` | `toolCallId: call_00_u0GuOffQaDXCVoy1o8zm2070`，1181 ms，`stopReason: cancelled` | 两次均 `signalAborted: true`（`decisionReturned` 为 hold 记录，汇总时脱敏标记为 `cancelled-after-hold`）、`finalPendingDeciders: 0`、`targetExistedAfter: false` |
| cancel 后下一轮 | `toolCallId: call_00_EyoGoSuOaVUCVzjQZFrg1987`，1333 ms，`stopReason: end_turn` | `toolCallId: call_00_TXiUVD3lljUjHotU0MHT0808`，1463 ms，`stopReason: end_turn` | 同 session 继续发起真实审批并 `allow_once`，`bytesMatched: true` |

会话前缀（仅记录前 8 位脱敏）：第 1 次 `4fffe103...`，第 2 次 `3e8424fc...`。单测整体耗时：第 1 次 `61061 ms`（Vitest Duration `62.25s`），第 2 次 `8145 ms`（Vitest Duration `9.09s`）。

### 有界重试策略说明

- 测试内置每阶段最多 3 次尝试的**模型合规重试**：仅当整轮结束且**零**条与目标匹配的审批请求（例如模型忽略指令未带 `sandbox_permissions` 而被沙箱直接拦截）时，换新目标文件名重试提示词。
- 一旦收到针对预期目标的审批请求，后续断言（副作用、一次性语义、取消结算等）失败**绝不重试掩盖**。本次两次实测均为 attempt=1 一次通过，未发生重试。

## 4. 执行命令、退出码与回归结果

工作目录：`<repo>`（Windows PowerShell）。

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm run typecheck` | 0 | Extension Host 与 Webview 两套 `tsc --noEmit` 均通过（含新增测试文件类型检查） |
| `$env:DSH_PERMISSION_LIVE_TEST='1'; npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000`（连续执行 2 次） | 0 / 0 | 两次均 `1 passed`；真实 allow/reject/cancel/下一轮全部闭合；临时目录与越界测试目录清理完成 |
| `npm test`（未设 live 环境变量） | 0 | `6 passed \| 2 skipped` 测试文件，`54 passed \| 2 skipped` 用例；`p1Live.test.ts` 与 `p2PermissionLive.test.ts` 默认显式跳过 |
| `$env:DSH_LIVE_TEST='1'; npm run test:live` | 0 | P1 真实 CLI 验收回归通过（`1 passed`，Duration `15.40s`：真实回复、取消、崩溃重启、显式恢复后口令回忆） |

POSIX 等价真实门禁命令：

```sh
DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000
```

仓库与凭据状态核对：测试运行前后 `git status --short` 除本任务新增的 `test/p2PermissionLive.test.ts` 与本报告外无产品代码改动（`git diff --stat` 为空）；隔离 `DSH_HOME` 内未生成凭据副本；测试未读取或修改用户真实凭据文件与全局配置。

## 5. 对后续 R5 审批改造的约束（实测确认）

- 默认 `DshRuntime` 的 `connect` 未传 `decide`，`AcpClient` 会立即返回 `cancelled`（fail-closed）。P2 审批 UI 必须显式把 `PermissionDecider` 接到 `AcpClient` 构造器或会话连接层，并保证未接 UI 时仍默认取消/拒绝。
- 权限请求不携带路径/命令，必须按 `(sessionId, toolCallId)` 关联已先到达的 `tool_call.rawInput`；`tool_call_update` 合并时不能覆盖已收到的字段。
- 回传决策应使用实际 `options` 中唯一匹配 `kind` 的 `optionId`（`allow-once` / `reject-once`），遇到重复 `kind` 或相同 `optionId` 冲突时按现有 `AcpClient` 逻辑 fail-closed 取消。
- 取消必须同时做到两点：本地 abort 挂起的 `decide`（使 ACP 请求立即回 `{ outcome: 'cancelled' }` 并释放 Map），并发送 `session/cancel` 让 CLI 终止当前 turn；迟到回答不得二次生效。
- 产品代码当前已具备上述 `AcpClient` 能力，但 `SessionController` / Webview 尚无审批状态机与 UI 接线；启用审批 UI 前需单独实现并补竞态测试。
