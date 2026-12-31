# P4 验证记录（R3 + R7）

> 记录日期：2026-12-30（本机 +0800；最终宿主运行始于 2026-12-29 23:58）。分支 `feat/p4-product`，HEAD `e2803c3`；全部改动未提交、未暂存、未推送。
>
> 状态：**最终默认矩阵（`npm test` 60 个文件通过 / 2 个跳过，723 个用例通过 / 2 个跳过）与代码级验证已实跑；最终树上的真实 VS Code 1.151.1 与 1.93.0 宿主套件各运行一次并通过，结果见第 3、4 节。本文件是部分验证记录，不是主代理验收结论，也不代表 P4 已完整通过；P4 仍未发布，P5 未开始。** 套件不打印 320px 探针的具体测量值，日志只支持"全部断言通过"这一结论；探针也不打开会话菜单，菜单展开布局与两个清理按钮未被测量。第 8 节的未跑项不因宿主通过而视为已验证。
>
> **验收与合并补记（2026-12-30，主代理）：** 七条判据 p4-history、p4-sessions、p4-clear、p4-ui、p4-docs、p4-matrix、p4-review 已逐条验收通过。验收后本记录的改动提交为 `feat/p4-product` `00fe164`，并以合并提交 `a4e1498` 合并到 `main` 并推送。上文描述的是验收前（未提交、未暂存、未推送）状态的验证过程，数字、宿主结果与未跑项不变；P4 未发布，P5 未开始。

## 1. 范围与工作树状态

- 范围：P4（R3 + R7）——按能力启用的完整会话列表与切换、扩展本地持久历史、独立的本地历史/已接受快照清理入口、双语与窄屏探针及相应文档。范围外：P5、发布、MIT/VSIX/Marketplace，以及修改或删除 DSH 会话、`$DSH_HOME`。设计约束见 [`p4-plan.md`](./p4-plan.md)（128 行，本次未改写，计划本身声明尚待验证）。
- 工作树：`git status --porcelain=v1` 显示 17 个已跟踪文件修改、18 个未跟踪条目（其中 `src/extension/history/` 是含 5 个文件的目录）；`git diff --cached --name-only` 为空。`git status --porcelain -- docs` 为 3 个已跟踪文档修改加 2 个未跟踪 P4 文档。最终状态由收口时的 `git status` 核对；旧快照 `<validation-run>/p4-validation-working-tree.log` 仅反映更早的工作树。
- 未改写历史验收：`git status --porcelain -- docs` 只列出 `docs/architecture.md`、`docs/requirements.md`、`docs/ui-ux-spec.md` 三个修改，`docs/p4-plan.md` 与本文两个未跟踪；没有修改任何 `docs/p0`–`docs/p3.5` 验证记录。
- 开工基线为 611 通过 / 2 跳过（交接数据，记录于 [`p4-plan.md`](./p4-plan.md) 第 5 行）。本轮独立实跑的最终默认矩阵为 **723 通过 / 2 跳过**，详见第 3 节。是否删除、跳过、弱化测试或放宽超时，需由主代理对照测试 diff 复核；文档收口任务只修改六份 P4 文档与本记录，未修改任何代码或测试。

## 2. 各批交付

| 批次 | 交付 | 主要文件、测试与证据 |
|---|---|---|
| 历史核心 | 模式与边界、严格编解码；SHA-256 稳定键；白名单只读投影；仅类型的 `SessionHistoryPort` | [`historyTypes.ts`](../../src/extension/history/historyTypes.ts)、[`historyKeys.ts`](../../src/extension/history/historyKeys.ts)、[`historyProjection.ts`](../../src/extension/history/historyProjection.ts)、[`ports.ts`](../../src/extension/history/ports.ts)；单测 [`historyKeys.test.ts`](../../test/historyKeys.test.ts)、[`historyProjection.test.ts`](../../test/historyProjection.test.ts) |
| 历史存储与消息 | `HistoryStore`（严格读取、按轮原子替换、保留未知版本、清理与裁剪）；四个严格意图与 `SessionState` 新字段 | [`historyStore.ts`](../../src/extension/history/historyStore.ts)（类 `:157`，布局 `history/v1` 见 `:525-530`，临时文件 + fsync + rename 见 `:712-742`，独占发布见 `:744-774`）、[`messages.ts`](../../src/shared/messages.ts)（字段 `:254-263`，意图 `:307-310`）；单测 [`historyStore.test.ts`](../../test/historyStore.test.ts)、[`p4Messages.test.ts`](../../test/p4Messages.test.ts) |
| Controller 会话 | 会话列表、同连接先 resume 目标再 close 旧会话、历史在认证投影点记录、resume/切换成功后加载 | [`sessionController.ts`](../../src/extension/session/sessionController.ts)（`listSessions` `:1542`、`switchSession` `:1624`、历史加载 `:1395-1438`、记录入口 `:1267-1272`/`:1317-1339`/`:1342-1352`）；派发/结算钩子 [`turnCoordinator.ts`](../../src/extension/session/turnCoordinator.ts) `:249`、`:336`、`:465`、`:511`、`:540`、`:656-663` 与 [`turnHost.ts`](../../src/extension/session/turnHost.ts)；close 真实结果 [`acpClient.ts`](../../src/protocol/acpClient.ts) `:352-357`；单测 [`sessionList.test.ts`](../../test/sessionList.test.ts)、[`sessionSwitch.test.ts`](../../test/sessionSwitch.test.ts)、[`sessionHistoryRecord.test.ts`](../../test/sessionHistoryRecord.test.ts) |
| Controller 清理与宿主确认 | 本地历史清理、已接受快照清理；独立确认与结果反馈、中英文案 | [`sessionController.ts`](../../src/extension/session/sessionController.ts) `clearHistory` `:1911-1991`、`clearAcceptedSnapshots` `:2039-2106`、能力位 `:1234-1248`；路由与模态 [`extension.ts`](../../src/extension/extension.ts) `:51-52`、`:60-61`、`:258-274`、`:422-457`；文案 [`locale.ts`](../../src/extension/locale.ts) `:18-33`、`:62-77`；单测 [`sessionHistoryClear.test.ts`](../../test/sessionHistoryClear.test.ts)、[`sessionSnapshotClear.test.ts`](../../test/sessionSnapshotClear.test.ts) |
| Webview 与双语 | 会话切换器、会话菜单、严格意图构造、历史提示映射；修复过时的“无文件保护/回滚”提示 | [`SessionSwitcher.tsx`](../../src/webview/components/SessionSwitcher.tsx)（能力门 `:22`、加载更多 `:100-109`）、[`SessionMenu.tsx`](../../src/webview/components/SessionMenu.tsx)（可见性 `:16-20`、两个按钮 `:37-42`）、[`sessionIntents.ts`](../../src/webview/sessionIntents.ts)、[`clientId.ts`](../../src/webview/clientId.ts)、[`historyNotice.ts`](../../src/webview/historyNotice.ts)、[`App.tsx`](../../src/webview/App.tsx) `:135`、`:171-182`；双语键 [`i18n/index.ts`](../../src/webview/i18n/index.ts) 英文 `:34-46`、中文 `:218-230`，过时提示在 `:26`、`:210` 修正；组件测试 [`p4SessionControls.test.tsx`](../../src/webview/p4SessionControls.test.tsx) |
| Extension Host 套件 | P4 真实 CLI 会话/列表/切换/本地历史夹具，以及真实 WebviewPanel 内的 320px 探针；接入 `run()` | [`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts) `p4SessionHostFixture` `:2918-3117`、`p4LayoutProbeFixture` `:3530-3575`、调用 `:3787-3789`；运行结果见第 4 节 |
| 文档 | 实施计划、本验证记录、P4 表述同步 | [`p4-plan.md`](./p4-plan.md)、本文件；[`AGENTS.md`](../../AGENTS.md) `:16`、`:24`、`:39-41`；[`README.md`](../../README.md) `:11-16`、`:25-26`、`:64-65`；[`README.zh-CN.md`](../../README.zh-CN.md) `:11`、`:15`、`:25-26`；[`requirements.md`](../requirements.md) `:30`、`:34`、`:45-50`、`:61`；[`architecture.md`](../architecture.md) `:26`、`:56`、`:91`、`:194`；[`ui-ux-spec.md`](../ui-ux-spec.md) `:31`、`:66-72`、`:106`、`:120` |

P4 在默认测试中新增 10 个单元/组件测试文件（上表），并扩展 [`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts)。生产组合根在 [`extension.ts`](../../src/extension/extension.ts) `:176-201` 构造历史端口并在 `:218-224` 注入真实 `HistoryStore` 作为 `SessionHistoryPort`（整合任务已核对，本轮 typecheck/build 覆盖该接线）。

## 3. 最终矩阵

以下由本任务在 2026-12-30 00:02–00:03（本机 +0800）于 `<repo>` 的 Git Bash 中，对最终树独立依次实跑；数字为本次实际输出，未沿用他处或更早结果。解释器为 Node v24.21.0、npm 11.19.0。

| 命令 | 实跑结果 | 证据 |
|---|---|---|
| `npm run typecheck` | **exit 0**（`tsc --noEmit && tsc -p tsconfig.webview.json --noEmit`，无 TypeScript 诊断；日志含 Git Bash 的 `/tmp` 警告与 npm 回显） | `<validation-run>/p4-final-doc-typecheck.log` 末行 `TYPECHECK_EXIT:0` |
| `npm test` | **exit 0，无失败**；`Test Files  60 passed`、`2 skipped (62)`；`Tests  723 passed`、`2 skipped (725)`；日志记录 Start at 00:02:59、Duration 6.41s | `<validation-run>/p4-final-doc-test.log` 末行 `TEST_EXIT:0` |
| `npm run build` | **exit 0**；`dist/extension.js 1.4mb`（map 2.5mb）；Vite 299 modules transformed，`index.css 10.95 kB`、`index.js 378.17 kB`，built in 1.26s | `<validation-run>/p4-final-doc-build.log` 末行 `BUILD_EXIT:0` |
| `git diff --check` | **exit 0**，无输出 | `<validation-run>/p4-final-doc-diffcheck.log` 末行 `DIFFCHECK_EXIT:0` |

- 跳过的 2 个测试文件/2 个用例是既有 live 设计：`test/p1Live.test.ts:12` 与 `test/p2PermissionLive.test.ts:13` 的 `liveIt = enabled ? it : it.skip`；P4 未新增跳过。
- 默认测试的通过数由交接基线 611 增至 723，文件级为 60 个文件通过、2 个跳过；该比较不替代对测试 diff 的弱化审查（见第 1 节）。主代理在能力门控修复前观察到 721 通过 / 2 跳过；本次最终树实测为 723 通过 / 2 跳过，多出的 2 个用例来自能力门控修复后的回归测试集（第 7 节 c），不是跳过或弱化原有测试。
- 本轮矩阵运行前，`src/`、`test/` 最新修改时间为 2026-12-29 23:57:02；本次矩阵未修改源码或测试。矩阵重启了已忽略的 `dist/` 与 `test/integration/out/` 构建产物，不改变已跟踪源码或测试。
- `git diff --check` 只检查已跟踪文件的 diff，不覆盖未跟踪新文件；其 exit 0 不能单独证明新文件无空白问题。

## 4. 宿主运行

最终树由 host-suite-p4 任务在 2026-12-29 23:58:40 与 23:59:31 分别启动两个宿主，各运行一次，顺序执行、未同时运行，均通过。运行前 `src/`、`test/` 最新修改时间为 2026-12-29 23:57:02；两次运行无重叠（1.151.1 日志完成于 23:59:23，1.93.0 开始于 23:59:31），每次结束后均确认无 `Code.exe` 残留。环境变量 `VSCODE_TEST_EXECUTABLE` 指向下表的 Code.exe，命令依次为 `npm run build`、`node test/integration/build.mjs`、`node test/integration/run.mjs`；未添加 `--disable-workspace-trust` 或任何其他开关，未修改套件。

两个宿主及日志路径：

| VS Code 版本（ProductVersion/FileVersion） | 可执行文件 | 最终日志 |
|---|---|---|
| 1.151.1（gitignored 测试缓存；ProductVersion/FileVersion 均为 1.151.1） | `<repo>\.vscode-test\vscode-win32-x64-archive-1.151.1\Code.exe` | `<validation-run>/p4-final-host-1.151.1.log` |
| 1.93.0（gitignored 测试缓存；ProductVersion/FileVersion 均为 1.93.0） | `<repo>\.vscode-test\vscode-win32-x64-archive-1.93.0\Code.exe` | `<validation-run>/p4-final-host-1.93.0.log` |

结果（据日志原文）：

| 版本 | `npm run build` | `node test/integration/build.mjs` | `node test/integration/run.mjs` | 总耗时 | 结论与日志行 |
|---|---|---|---|---|---|
| 1.151.1 | exit 0，3.76s | exit 0，0.23s | exit 0，38.40s | 42.60s | 第 48 行 Extension Host pid 43112 退出码 0；第 49 行 `Extension Host integration test PASSED`；第 50 行 `Temporary test directory cleaned: true`；第 51 行 run.mjs exit=0；第 52 行 verdict=PASSED |
| 1.93.0 | exit 0，2.79s | exit 0，0.22s | exit 0，28.35s | 31.47s | 第 41 行 Extension Host pid 13016 退出码 0；第 42 行 `Extension Host integration test PASSED`；第 43 行 `Temporary test directory cleaned: true`；第 44 行 run.mjs exit=0；第 45 行 verdict=PASSED |

最终日志分别为 p4-final-host-1.151.1.log（53 行，3281 bytes）与 p4-final-host-1.93.0.log（46 行，2037 bytes）。更早的 `<validation-run>/p4-host-1.151.1.log` 与 `<validation-run>/p4-host-1.93.0.log`（旧结果 38.00s/34.00s、旧行号与 pid）运行在复核修复前的树上，不能作为最终树证据；它们只保留为历史记录。

宿主差异：1.151.1 输出 node compile cache、shared storage 与 AgentHost 进程日志及一条 Node `url.parse()` 弃用警告；1.93.0 输出 `cached-data` 与 `shared-data-dir` 不是已知 Electron/Chromium 选项的警告。两者断言结果一致。

套件不打印 320px 探针的具体测量值，两份最终日志对 `320`、`probe`、`scrollWidth`、`innerWidth`、`offender` 的扫描均无命中；`PASSED` 只表示第 5 节的全部探针断言通过，不能引用具体宽高数值。每台宿主只运行了一次，探针的具体数值未留档；单次耗时差异不构成性能结论。

## 5. 320px 探针

**测量内容。** 夹具在真实 VS Code Extension Host 中创建一个真实 WebviewPanel（[`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts) `:3538-3543`），把生产构建的 `dist/webview/assets/index.js` 与 `index.css` 内联到 320×900 的 iframe 中运行（`:3346-3354`、`:3427-3429`）；先用桩 `acquireVsCodeApi` 加载同一构建的 Webview（`:3358-3364`），确认 `webview/ready` 送达（`:3554-3557`），再把基于实时快照形状构造的两个代表性渲染状态（`en` 与 `zh-CN`，`:3146-3337`）依次注入并测量。状态包含长会话标题/路径、带 `nextCursor` 的会话列表、`canSwitch`/`canClearHistory`/`canClearAcceptedSnapshots` 为真、长草稿与工具输出、用户/助手/工具消息、待审批卡片和检查点审查等内容。

iframe 上报 `window.innerWidth`、`documentElement.scrollWidth`、`body.scrollWidth`、可见控件数及越界元素列表（`:3375-3406`）。套件断言：两个语言状态都被测量；`viewportWidth` 必须为 320；`documentElement.scrollWidth` 与 `body.scrollWidth` 均不大于 320；没有任何可见元素的包围盒越过 320px 视口（左右容差 0.5px）；可见交互控件数大于 0（`:3558-3571`）。

**运行方式。** 需要先有构建产物（缺少时探针直接失败，`:3532-3533`），再设置对应版本的 `VSCODE_TEST_EXECUTABLE` 运行 `npm run test:integration`。真实运行结果记于第 4 节；本节仅描述探针行为，不代替运行结果。

**它不证明什么。** 探针只证明上述两个注入状态下、默认渲染布局在 320px 宽度内不产生水平溢出且存在可见控件；它不打开会话菜单的 `<details>`，因此菜单展开后的布局与“清理本地聊天记录”“清理已接受快照”两个按钮均未被测量。探针也不点击切换器或“加载更多”、不执行两种清理的界面流程，也不验证焦点/键盘可达顺序、悬停/焦点可见性、屏幕阅读器语义、缩放/DPI/字体放大、浅色/深色/高对比度主题的人工视觉检查或 320px 之外的宽度。状态通过测试桩注入，不等同真实扩展消息往返；测量对象是面板内 iframe，不包含 VS Code 外围界面。

## 6. 隐私边界

**持久化的白名单。** 目录名均为 SHA-256 哈希，原始工作区根、DSH home 与 session id 不出现在路径中；原始 `sessionId` 只写入 `header.json`（[`historyKeys.ts`](../../src/extension/history/historyKeys.ts) `:4-14`、[`historyStore.ts`](../../src/extension/history/historyStore.ts) `:525-530`、[`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:125-134`）。存储布局为 `<扩展私有存储根>/history/v1/workspaces/<workspaceKey>/sources/<sourceKey>/sessions/<sessionKey>/header.json` 与 `turns/<turnId>.json`。

- `header.json` 只含 `schemaVersion`、`workspaceKey`、`sourceKey`、`sessionId`、`sourceKind: 'dsh-acp'`、`createdAt`、`localCoverage`（[`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:125-134`）。
- 轮文件只含 `schemaVersion`、`turnId`、`startedAt`、`updatedAt`、`outcome`、`thoughtOmitted: true` 与白名单条目（`:114-123`）：用户条目（id、turnId、type、at、text、delivery、chips）、助手条目（id、turnId、type、at、text、truncated?）、工具条目（id、turnId、type、at、toolCallId、summary）。chip 仅含 kind/path/line/language/commandExcerpt/exitCode/truncated；工具 summary 仅含 title/name/kind/status/locations/incomplete（`:57-110`）。
- 边界：文本 ≤ 65,536 UTF-16 代码单元；工具 summary 序列化后 ≤ 4 KiB；title ≤ 200 字符、name ≤ 100 字符、最多 8 个 location、path ≤ 500 字符；chip 的 path/language/commandExcerpt 各 ≤ 500/100/120 UTF-16 代码单元，被缩短的 chip 标 `truncated: true`；每条用户消息最多 32 个 chip；单会话 ≤ 8 MiB、单工作区 ≤ 50 个会话且 ≤ 50 MiB；保留期 30 天（[`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:22-40`）。

**永不落盘。** 思考正文（`type === 'thought'` 被跳过）、工具 `content/rawInput/rawOutput`、终端 id、diff 内容、chip 的 `id/content/endLine/cwd/source`、草稿文本与凭证均不在 schema 内，投影代码明确不读取（[`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:10-14`、[`historyProjection.ts`](../../src/extension/history/historyProjection.ts) `:114`、`:203`、`:232`、`:301`）。从本地记录恢复的 chip 以空字符串占位内容，不伪造原文（[`historyProjection.ts`](../../src/extension/history/historyProjection.ts) `:261-274`）；未结束轮次只带展示标记，不恢复活动 turn、spinner 或审批（`:10-14`、`:306-318`）。

**日志与错误。** 历史错误只使用固定的脱敏代码 `HISTORY_DISABLED/HISTORY_IO/HISTORY_CORRUPT/HISTORY_SCHEMA/HISTORY_CLEAR_FAILED`（[`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:49-55`）；控制器的历史队列捕获异常后只记录固定代码（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1266-1272`）。宿主夹具断言种子用户/助手文本不出现在日志中（[`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts) `:3106-3108`）。

**清理隔离。** `history/clear` 只经历史端口调用 `clearWorkspace()`，不调用 Checkpoint、不发 DSH RPC；历史读结果只在 token 仍有效时提交，清理后递增读 token 以防在途读取回填（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1377-1381`、`:1968-1969`）。`checkpoint/clearAccepted` 只经既有 review coordinator 的 `revision: 0` 全局清理路径删除本工作区已接受快照，不触碰本地聊天历史（`:2088-2091`）；两入口各自确认、各自反馈（[`extension.ts`](../../src/extension/extension.ts) `:258-274`、`:422-457`）。

## 7. 规则差异与遗留

- **本地历史不是 DSH 回放。** 本地记录只用于展示；`none`、`unreadable`、`prefix-unavailable` 与 `local` 分开，缺失或损坏时如实提示、绝不伪造（[`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:136-142`、[`historyNotice.ts`](../../src/webview/historyNotice.ts) `:9-17`）。旧字段 `historyUnavailable` 仍保留并由 `coverage !== 'local'` 驱动，兼容旧视图（[`messages.ts`](../../src/shared/messages.ts) `:253`、[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1440-1449`）。
- **两个清理入口不走工作区 boot 门，也不会启动或重启 DSH。** [`extension.ts`](../../src/extension/extension.ts) `:498-505` 将 `history/clear` 与 `checkpoint/clearAccepted` 直接交给 controller；`session/list`、`session/switch` 仍经 boot 门（`:482`）。
- **宿主夹具的边界。** P4 真实 CLI 夹具用真实 CLI 建两个会话、向真实 `HistoryStore` 写入种子记录并走严格列表/切换流程，但**不向模型发 prompt**（[`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts) `:2911-2916`、`:3106`）。真实 CLI 只列出非活动会话，因此夹具先显式关闭第一个会话再列表（`:3036-3041`）；产品切换仍先 resume 目标再 close 当时活动的第二个会话，并断言真实 close 调用（`:3083-3084`）。
- **生产接线与夹具的差别（e，残余测试缺口）。** 该夹具自行构造 `DshRuntime`、`SessionController` 与临时目录中的 `HistoryStore`（[`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts) `:2918-2986`），不经过生产 `activate()`；它证明控制器/存储/真实 CLI 路径，不证明生产组合根注入了历史端口。生产注入在 [`extension.ts`](../../src/extension/extension.ts) `:176-201`、`:218-224`，由 typecheck、build 与既有装配测试覆盖；截至本记录，未见针对历史端口装配的新增宿主断言。
- **清理/裁剪由调用方驱动。** `HistoryStore` 无后台定时器（本轮在 [`historyStore.ts`](../../src/extension/history/historyStore.ts) 搜索 `setInterval`/`setTimeout` 无命中）；30 天保留期与大小/数量裁剪在调用 `prune()` 时生效（`:403`），控制器在结算后入队调用（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1317-1339`）。实时记录有控制器侧的可取消防抖定时器（`:1301-1311`，取消见 `:1283-1287`），在工具状态变化、结算、断线和 dispose 时强制刷新。
- **历史失败不阻塞主流程。** 端口实现必须成功解析普通失败（[`ports.ts`](../../src/extension/history/ports.ts) `:14-20`）；控制器写入只记录固定代码、读取失败降级为 `unreadable`，不改变会话、审批或 Checkpoint 的权威状态（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1266-1272`、`:1395-1438`）。
- **配置门禁差异（a）：** `canSwitchSession()` 现在也要求 `!configPending`（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1196-1203`）；`session/new`、`session/resume` 与 `session/switch` 都经此检查（`:1452-1457`、`:1492-1500`、`:1624-1638`），因此配置操作待完成时创建、恢复与切换都被拒绝。P4 之前创建与恢复可在该状态启动并可能留下陈旧的 `configPending` 标志；回归见 [`sessionSwitch.test.ts`](../../test/sessionSwitch.test.ts) `:427-456`。
- **持久化 chip 上限（b）：** chip 的 `path`、`language` 与 `commandExcerpt` 在持久化前分别截到 500/100/120 个 UTF-16 代码单元，任一字段被截断时写 `truncated: true`（常量见 [`historyTypes.ts`](../../src/extension/history/historyTypes.ts) `:31-34`，投影见 [`historyProjection.ts`](../../src/extension/history/historyProjection.ts) `:93-113`）；回归见 [`historyProjection.test.ts`](../../test/historyProjection.test.ts) `:308-347`。
- **已接受快照清理入口按能力门控（c）：** `canClearAcceptedSnapshots` 仅由可用 driver（同时具备 `deleteTurn`/`clearAcceptedTurns`）与可用检查点存储推导（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1230-1248`，写入快照 `:787-788`）；Webview 仅在环境就绪且 `canClearHistory || canClearAcceptedSnapshots` 为真时渲染会话菜单，两个按钮各按自己的宿主能力显示（[`SessionMenu.tsx`](../../src/webview/components/SessionMenu.tsx) `:16-20`、`:37-42`）。无 driver、缺少清理方法或存储不可用时不显示已接受快照入口；待处理审查或忙状态不隐藏该入口，由宿主拒绝（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:2108-2119`）。回归见 [`sessionSnapshotClear.test.ts`](../../test/sessionSnapshotClear.test.ts) `:74-91`、`:163-180` 与 [`p4SessionControls.test.tsx`](../../src/webview/p4SessionControls.test.tsx) `:288-331`。
- **切换失败的 token 影响（d）：** `switchSession` 在目标 resume 前就递增 `sessionToken`（[`sessionController.ts`](../../src/extension/session/sessionController.ts) `:1641-1644`）；resume 失败时只恢复 `previousSessionState` 并显示错误（`:1652-1661`），不会回退 token。因此旧会话在途的本地历史加载会因 `localHistoryCurrent` 的 token 检查变为 stale，不提交也不自动重试（`:1371-1381`、`:1395-1438`）。这只影响旧会话本地历史的显示完整性，不改变 DSH 会话状态，也不会覆盖新会话；需后续重新进入该会话才可能再次加载。
- **范围边界仍在。** 不承诺同一工作区跨 VS Code 窗口互斥、多会话并行、多根/远程工作区或逐 Token 回放；P3 存储/检查点实现文件不在本轮修改清单中，历史使用独立的 `history/v1` 树，默认矩阵中既有 P3 用例继续通过。
- **检查命令的范围。** `git diff --check` 只覆盖已跟踪文件的 diff；未跟踪新文件（包括本记录）没有被该命令检查。

## 8. 未跑项与原因

- **宿主运行的边界：** 两个版本各只运行了一次；套件不打印 320px 探针的具体测量值，日志中没有数值；宿主 P4 夹具自建 controller/runtime 与临时 `HistoryStore`，不经过生产 `activate()`，也不发送真实模型 prompt（见第 4、5 节）。
- **人工主题与缩放检查：** 浅色、深色、高对比度主题的视觉检查，以及缩放/DPI/字体放大检查未运行；本任务没有人工视觉环节，探针只覆盖运行时复制进 iframe 的主题变量与默认字号。
- **屏幕阅读器与键盘顺序：** 没有真实辅助技术会话；无障碍树、Tab 顺序与焦点可见性的人工检查未运行，组件测试不能替代这些检查。
- **真实界面点击流程：** 未通过真实 Webview 点击执行切换、加载更多、展开会话菜单或两种清理的确认流程；宿主夹具直接派发严格意图并预置状态，探针只注入快照测量布局。
- **会话菜单布局与交互：** 320px 探针不打开会话菜单，因此菜单展开后的布局与“清理本地聊天记录”“清理已接受快照”两个按钮都未被测量；也未在真实产品 Webview 中点击会话菜单、两个清理按钮或宿主模态。折叠的 `<summary>` 仅在代表性状态中随可见元素参与 320px 检查，不能据此推断展开内容。
- **真实模型与工具审批：** 本记录未新增或重跑 P4 的 live 模型/审批测试；P4 宿主夹具明确不发送 prompt（[`extensionHost.suite.ts`](../../test/integration/extensionHost.suite.ts) `:3106`），默认 `npm test` 按设计跳过两个 live 文件（分别以 `DSH_LIVE_TEST=1` 与 `DSH_PERMISSION_LIVE_TEST=1` 或 `DSH_LIVE_TEST=1` 启用）。P1/P2 的 live/审批证据仍是各自历史记录，不由本记录重新声明。
- **跨窗口/多窗口并发、远程与多根工作区：** 不在 P4 验证范围，未测试；产品也不承诺跨 VS Code 窗口互斥。
- **P5 发布验证：** VSIX、Marketplace、MIT 与干净环境复测未开始，属 P5。
- **未跑项不等于通过。** 上述未跑项没有替代性通过结论；本记录是部分验证，不构成 P4 完成、验收或发布的全部证据。

## 9. 结论

- **已实跑并核实：** `npm run typecheck` exit 0；`npm test` 60 个测试文件通过、2 个跳过，**723 个用例通过、2 个跳过**，无失败；`npm run build` exit 0；`git diff --check` exit 0 且无输出。P4 的历史核心、存储、严格消息、控制器会话/清理、Webview 控件、宿主夹具与探针代码均在工作树中，并有对应测试文件；生产组合根已注入真实 `HistoryStore`。
- **宿主运行：** 最终树上的两个 VS Code 版本（1.151.1/1.93.0）宿主套件各运行一次并通过（第 4 节）；探针的具体测量值未打印，只能引用"全部断言通过"。
- **未覆盖：** 第 8 节列出的主题、无障碍、真实点击、会话菜单展开布局与两个清理按钮测量、真实模型/审批、跨窗口与发布检查。任何一项都不得由单元测试或本矩阵代替。
- **停止点：** 工作停在 P4；不开始 P5。分支 `feat/p4-product` 的 HEAD 仍为 `e2803c3`，没有提交、推送或暂存；本记录与全部 P4 改动等待主代理复核和验收。**本记录是部分验证，不是完整通过或发布结论。**
