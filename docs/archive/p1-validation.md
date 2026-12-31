# DSH for VS Code — P1 基础对话验证报告

> **状态：P1 验收通过。** 真实 CLI 与真实 VS Code Extension Host 均已在记录环境中通过验证。P1 仅用于受控、可丢弃工作区，不提供审批 UI、Checkpoint 或文件恢复承诺；按用户要求，P1 后暂停，不进入 P2。

## 1. 验证边界

| 项目 | 条件 |
|---|---|
| 运行时 | 独立 `@deepseek-ai/dsh@0.1.5-rc.3`，`@agentclientprotocol/sdk@1.4.0` |
| 开发工具链 | Node.js 24.21.0，Vitest 5.1.2，Vite 6.4.6，esbuild 0.28.2 |
| VS Code | 本机 1.151.1；最低声明 1.93.0 仍需单独验证 |
| 隔离 | 带中文和空格的临时工作区、独立临时 `DSH_HOME`；模型测试通过进程级 patch 仅引用现有凭据文件路径，不读取或复制凭据内容 |
| 副作用 | 仅合成文本对话；取消与异常断线任务不要求写入文件；测试结束清理临时目录和进程 |

## 2. 自动化与真实模型结果

| 验证项 | 结果 | 证据 |
|---|---|---|
| Extension Host 与 Webview TypeScript | 通过 | `npm run typecheck` 两套 `tsc --noEmit` 均 exit 0 |
| 单元与竞态回归 | 通过 | 6 个测试文件，54/54；真实测试文件在默认套件中显式跳过 |
| 真实模型回复 | 通过 | 新会话返回随机测试口令，`auth=verified`，轮次回到 `idle` |
| 实际配置更新 | 通过 | 提供 `reasoning_effort=off` 时设置成功并以完整返回刷新；无该选项时不伪造测试 |
| 中途停止 | 通过 | 长文本请求进入 `cancelling`，等待 Prompt 结算后回到 `idle`，无通用错误 |
| 异常断线 | 通过 | 终止专用 CLI 后进入 `process_error + interrupted`，保留原会话 ID 与草稿，不自动重发 |
| 重连与显式恢复 | 通过 | 新进程提供 `canResume`；用户显式 `session/resume` 后恢复上下文，展示历史标记为不可用且旧展示消息不伪造 |
| 恢复后模型上下文 | 通过 | 再次询问随机口令，模型仅返回原口令 |
| 真实 CLI 测试耗时 | 通过 | `test/p1Live.test.ts` 单用例约 42.4 秒 |
| 依赖审计 | 通过 | 升级开发工具链后 `npm audit` 为 0 漏洞 |

真实测试命令：

```sh
npm run typecheck
npm test
DSH_LIVE_TEST=1 npm run test:live
npm run build
```

`test/p1Live.test.ts` 默认跳过，只有显式设置 `DSH_LIVE_TEST=1` 才运行。它只检查凭据文件是否存在，不读取文件内容；没有现成凭据时会明确失败，不会改为记录或收集密钥。

## 3. Extension Host 与界面验证

**真实 VS Code 1.151.1 集成测试通过。** `npm run test:integration` 在本机安装版 Code.exe 上实际启动正常 Extension Host，扩展激活、受信任单文件夹检查、侧边栏与 `openInEditorTab` 均成功；`TabInputWebview` 存在，双视图在 5 秒观察窗内始终只有 1 个非空会话 JSONL，Extension Host 以退出码 0 关闭，临时目录和进程均清理。

测试 harness 不使用 `--disable-workspace-trust`，而是在隔离测试 profile 的共享存储中仅为该临时文件夹预置信任。当前 VS Code 在 `--extensionTestsPath` 模式强制使用内存共享存储，因此 runner 改用正常扩展宿主模式，并通过临时引导扩展调用测试模块的 `run()`。同时显式清理继承的 `ELECTRON_RUN_AS_NODE`，使用隔离的用户目录、扩展目录和 `DSH_HOME`。

桌面 Computer Use 访问请求曾超时，未获授权，未重试或绕过；上述结果来自 `@vscode/test-electron`/正常扩展宿主自动化，不冒充人工视觉验收。320px、深浅/高对比度主题和双视图人工交互仍需后续专项复测。

## 4. 本阶段不包含

- 不提供真实工具审批 UI、自动允许、终端采集、Diff、Checkpoint 或回滚。
- 不承诺逐 Token 输出、同工作区跨 VS Code 窗口互斥、VS Code 1.93.0 已验证或生产级文件保护。
- P1 验证完成后暂停，真实工具审批硬门禁与 P2 工作不在本阶段继续。
