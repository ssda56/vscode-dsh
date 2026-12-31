# P6.3–P6.6 验证记录

日期：2026-12-31。分支：`wip/p6.3-p6.6`（基于已推送的 `main@de4350b`）。

## 已实现

- **P6.3**：思考深度使用 ACP 返回的动态档位，支持键盘选择与不透明值；权限面板固定说明 ACP 只提供逐次允许/拒绝，不提供伪造的会话权限模式、不自动批准。审批卡片与时间线展示真实状态。
- **P6.4**：会话抽屉支持搜索、固定、重命名、按今天/昨天/更早分组、当前会话标识、加载更多与宿主确认的新建会话。固定/重命名写入扩展私有的 `metadata.json`（与 v1 历史轮次分离），由宿主校验当前或列表内会话、字符边界和操作去重；清理本地历史同时移除元数据。
- **P6.5**：轨迹页签改为真实事件时间线：宿主为轮次、消息、工具调用/更新和审批记录 ISO 时间；工具耗时仅在首末时间均存在时显示；展示真实状态、命令/路径摘要和计划，不展示原始工具输出。
- **P6.6**：真实模型、目录、双版本 VS Code 宿主与 VSIX 资源校验见下。
- **当前文件上下文与活动折叠（本轮补充）**：宿主监听活动编辑器、标签/标签组及未保存状态，向每条 Prompt 注入当前工作区文件的相对路径、语言与未保存标记（不附带正文）；输入框上方显示当前文件。对话中连续的思考/工具调用合并为一个默认折叠的“执行详情”组，用户消息、最终回复和审批卡片保留在外层。非文件标签、未命名文件和工作区外路径不纳入。

## 自动化验证

| 项目 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm test` | 最终复跑：61 个测试文件 / 768 个用例通过；4 个 live 文件 / 4 个用例按开关跳过（共 65 文件、772 用例）。一次全量运行曾出现历史存储超时和受保护回合初始化等待失败，单独复跑与全量复跑均通过，保留为已知并发时序波动 |
| VS Code 1.151.1 真实 Extension Host | 最终构建通过（包含模型目录检查、320px Webview 探针、会话抽屉检查、默认右侧激活，以及当前文件上下文断言）；本轮一次 320px 探针首次超时，无代码改动复跑通过，保留为已知启动波动 |
| VS Code 1.93.0 真实 Extension Host | 历史构建通过；本轮当前文件/折叠改动后未重跑 |
| 当前文件上下文（真实 VS Code 1.151.1） | 通过：打开工作区 Markdown 文件后宿主记录其相对路径；将焦点移到右侧 DSH Webview 后仍保留该文件 |
| 真实 ACP 目录 `DSH_CATALOG_TEST=1` | 通过：deepseek / minimax-cn / kimi-coding 共 16 条路由，逐一切换并验证动态思考档位及恢复会话后的模型选择 |
| 真实模型回合 `DSH_P6_LIVE_TEST=1` | 通过：`minimax-cn` 的 **MiniMax-M4** 与 **DeepSeek V4.1 Flash 1214**；每轮回合验证 assistant 正文、`auth=verified`、宿主时间戳、本地历史落盘、重命名和固定元数据 |
| 桌面订阅提供商叠加层（真实 DSH_HOME） | 通过：挂载 `dsh-host-webserver`（仅 `127.0.0.1:0`）和 `@eddyskywalker/dsh-chatgpt-subscription` 后，ACP 返回 9 个提供商分组、18 个模型；真实短调用通过 `kimi-code` **K3.2 Flash** 与 `minimax-code` **MiniMax M3.1 Flash** |
| VSIX | `vscode-dsh-0.1.0-p6.6.vsix`、`vscode-dsh-0.1.0-p6.6-right-models.vsix` 与 `vscode-dsh-0.1.0-p6.6-current-file-fold.vsix` 已打包；后者的扩展/Webview 构建文件哈希已与工作区核对一致 |

真实模型测试使用隔离临时 `DSH_HOME` 与工作区，仅引用本机已有凭据存储，不读取或输出凭据值。使用 DSH `0.4.0-rc.2` 隔离运行时与 Node `24.22.3`。

## 明确边界

- 本轮真实调用验证了 `minimax-cn` 的两条路由。默认 DeepSeek 路由因本机已有凭据被服务端判定无效而失败；该失败未被当作通过。
- 桌面订阅插件在 ACP 中的加载已验证：`@eddyskywalker/dsh-chatgpt-subscription` 依赖 `webServer`，因此可信叠加层同时挂载仅监听 `127.0.0.1:0` 的 `@deepseek-ai/dsh-host-webserver`。9 个分组、18 个模型均为目录结果；仅实际调用了 Kimi Code `K3.2 Flash` 与 MiniMax Code `MiniMax M3.1 Flash`，其余路由不宣称鉴权可用。
- 当前文件上下文只传递路径、语言与未保存标记，不发送未保存的正文；DSH 是否读取仍取决于其工作区工具与权限。`dsh.openInRightByDefault`、桌面订阅叠加层与非本机限制见 README。
- 未进行人工主题/缩放/屏幕阅读器视觉验收；自动化为 SSR、React 组件、模拟宿主与真实 VS Code Webview 探针证据。探针覆盖 320px 下对话/轨迹/变更切换、会话抽屉打开/关闭、模型搜索键盘选择和输入框交互。
- 本验证记录在 v0.1.0 私有预发行阶段完成；实际标签、提交与构件见 GitHub Release。

## v0.1.0 私有预发行版发布与安全检查（历史）

> **历史状态：** 本节记录 v0.1.0 私有预发行版当时的发布与检查。项目随后以 v0.1.1 开源；当前仓库可见性、安装与 Marketplace 状态以根 README 和 GitHub Release 为准。

- **发布目标（当时）：** 仓库 `ssda56/vscode-dsh` 保持私有；v0.1.0 作为 GitHub 预发行版提供，发布源为 `main`。未发布到 Visual Studio Marketplace、Open VSX 或任何公开渠道，未改变仓库可见性。
- **发布构件：** `vscode-dsh-0.1.0.vsix` 与 SHA-256 校验文件作为 GitHub Release 附件；VSIX 不进入 Git。发布包从最终提交重新构建，并核对扩展与 Webview 构建文件哈希。
- **依赖审计：** `npm audit --omit=dev --json` 与 `npm audit --json` 均报告 0 个漏洞（0 low/moderate/high/critical）。
- **敏感信息扫描：** 对待提交/发布文件扫描 GitHub/OpenAI/AWS/Google/Slack 令牌、私钥、JWT、本机用户路径、本机代理地址和凭证文件。新增/修改内容未发现密钥或私人路径；扫描命中仅为历史归档中已存在的本机验证路径，以及测试中专门用于验证脱敏的伪造样本。历史验证记录未改写。
- **扩展代码核对：** 源码没有 telemetry、`fetch`、XHR、WebSocket 或外部上传路径；Webview CSP 禁止直接联网；运行日志只记录 stderr 字节数，错误摘要脱敏；历史白名单不保存思考正文、工具原始输入输出、附件正文或凭据。模型调用和插件网络访问发生在 DSH 进程内。
- **信任边界：** 用户提供的 `dsh.acpPatchPath` 是可执行代码边界；已加载插件以当前 Windows 用户权限运行，可以访问 DSH 凭据、环境变量与网络。扩展未捆绑第三方订阅插件，也不会自动启用叠加层。本次本地配置中的 `@eddyskywalker/dsh-chatgpt-subscription` 仅用于验证；该插件不属于发布包。
- **复核口径：** 以上是发布前本地检查与自动验证，不构成对 DSH 或第三方插件的安全认证，也不替代干净机器、最小权限账户或独立安全审计。
- **最终验证：** 默认 `npm test` 为 768 通过 / 4 个需显式开启的 live 用例跳过；`npm run typecheck` 与 `npm run build` 通过；真实 VS Code 1.151.1 Extension Host 集成通过。VS Code 1.93.0 未在最终 P6 改动后重跑。
