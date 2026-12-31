# P5 验证记录（本地发布验收部分）

> 记录日期：2026-12-30（本机 +0800）。仓库 `<repo>`，分支 `main`。本地发布验收部分随 `ee80ba5` 合并；真实界面检查的补记（第 7、8、9、11、12 节）在 `ee80ba5` 之后写入，随本次合并提交。
>
> 状态：**本文件只记录 P5 的本地发布验收部分，不是主代理验收结论，也不代表 P5 完整通过。** 已实跑并留档：本地 VSIX 打包；同一台机器上的隔离 profile 安装与生产模式激活/会话冒烟；最终默认矩阵；VS Code 1.151.1 与 1.93.0 宿主套件；P1/P2 真实模型 live。**未跑或未完成：干净 Windows 环境复测 R1–R7、屏幕阅读器实际朗读、不可读历史提示（g2）、跨窗口、真实模型审批与产品 Webview 点击+磁盘副作用的组合 E2E；真实界面检查 a–k 已在隔离实例上执行并留证，但 h 的浅色主题缺截图（第 7 节）。** 仓库保持私有；本轮未发布、未上架；Marketplace 不在本轮范围。
>
> **主代理补记（2026-12-30 13:43–13:48 +0800）：** 主代理复核后完成三件事——(1) 把两份 README 与 `CONTRIBUTING.md` 的本地 VSIX 命令改为仓库根目录输出、去掉本机路径与代理地址，并把 `.vscodeignore` 行尾统一为 CRLF；(2) 从最终工作树重打 VSIX（402,991 字节，SHA-256 `fb06deb6b72ebdaa578242bf4d69862135350efd9e78f8c30730cca6052c1683`，12 个条目），在隔离 profile 中重新安装并复跑生产激活与会话冒烟（均通过）；(3) 在最终树上复跑矩阵与两版宿主套件（均通过）。第 3、4、6、9、10 节已改为最终数字。子代理首轮结果保留在 `<validation-run>/p5-vsix/`、`<validation-run>/p5-matrix/`、`<validation-run>/p5-isolated/results-first-run/` 与 `logs-first-run/` 作为过程证据。真实界面检查当时仍未跑（桌面自动化需要用户同意），结果见下一条补记。

> **主代理补记二（2026-12-30 14:55–18:05 +0800）：** 用户批准桌面自动化后，真实界面检查 a–k 在隔离 VS Code 1.151.1 上执行完毕（`DSH_HOME=<validation-run>/p5-ui/run2/home`，没有模型凭据，未发真实 Prompt）。主代理逐张核对了关键截图，并把首批 5 张实为 WebP 内容的 `.png` 转为真正的 PNG。结论：a–g、i–k 有截图证据且与结果文件一致；h 只有深色与高对比度两张，浅色主题截图缺失（`h1-light.png` 与 `f2-cancelled.png` 是同一张深色图），因此 h 不能记为通过。确认的三个产品问题与未跑项见第 7、9 节。README 的状态行未改：改 README 会使已验证的 VSIX 与工作树不一致，需要重打 VSIX 并重新核验包内负载。

## 1. 范围、仓库状态与交付

- 范围：P5 的本地发布验收部分——MIT 许可证、贡献说明、两份 README 的本地 VSIX 安装说明、本地 VSIX 打包、在本机隔离 profile 中安装并做生产模式冒烟与部分 R1–R7 覆盖、最终矩阵与回归记录。范围外：Marketplace 上架、npm 发布、仓库公开以及任何外部上传或分发。**原 P5 门槛“在干净的 Windows 环境复测 R1–R7”本轮没有完成**；本轮是同一台机器上的隔离 profile，不是全新系统。原门槛见 [requirements.md](../requirements.md) 第 62 行。
- 交付批次：

| 批次 | 结果 | 主要交付与证据 |
|---|---|---|
| 开源文档 `oss-docs` | 完成（主代理已复核并微调） | 新增 [CONTRIBUTING.md](../../CONTRIBUTING.md)（英文/中文各 10 个 H3 小节，覆盖开发环境、安装/构建/默认测试、live 测试、Extension Host 套件、目录结构、提交规范、验证记录、隐私/安全与本地 VSIX 入口）；[README.md](../../README.md) 新增中英对称的本地 VSIX 小节（`## Install from a local VSIX` / `## 从本地 VSIX 安装`），打包命令固定 `@vscode/vsce@3.6.2`、产物写到仓库根目录，安装命令为 `code --install-extension vscode-dsh-0.1.0.vsix`；没有虚构命令。主代理复核后去掉了命令里的本机路径与代理地址，并同步了 `CONTRIBUTING.md` 的对应句。来源：上游 `oss-docs` 摘要与 [CONTRIBUTING.md](../../CONTRIBUTING.md)。 |
| 打包 `vsix-package` | 完成（主代理已用最终树重打） | 最终产物 [vscode-dsh-0.1.0.vsix](../../vscode-dsh-0.1.0.vsix)（402,991 字节，SHA-256 `fb06deb6…c1683`）与 vsix-verify.txt；首轮产物与 vsix-report.txt 作为过程证据保留，详见第 3 节。 |
| 最终矩阵 `final-matrix` | 所有必需命令退出码 0；两版宿主 PASSED；主代理在最终树上复跑结果一致 | 首轮 p5-matrix/report.md；最终树复跑 p5-matrix-final/report.md，详见第 4 节。 |
| live `live-tests` | PASS（两项各 1/1） | p5-live，详见第 5 节。 |
| 隔离 profile `isolated-smoke` | 安装/生产激活/会话冒烟通过；主代理对最终 VSIX 复跑通过 | 首轮 p5-isolated/report.md；最终 VSIX 复跑 lead-rerun.md，详见第 6 节。 |
| 真实界面 `ui-checks` | 完成（a–g、i–k 通过并留证；h 的浅色主题缺截图） | result.md、`screenshots/`、k1-tab-order.md；首轮授权阻塞记录保留在 p5-ui/report.md。详见第 7 节。 |
| R1–R7 审计 `audit-gaps` | 只读清单（不是验证结果） | 上游只读审计 `audit-gaps` 摘要；逐条对照见第 8 节。 |

- 仓库为私有：2026-12-30 13:24:03 +0800 执行 `gh repo view ssda56/vscode-dsh --json nameWithOwner,isPrivate,visibility`，返回 `isPrivate: true`、`visibility: PRIVATE`；`origin` 为 `https://github.com/ssda56/vscode-dsh.git`。证据：env-and-vsix.txt。
- 工作树：本记录撰写前 `git status --porcelain=v1` 只有 `M .vscodeignore`、`M README.md`、`M README.zh-CN.md`、`?? CONTRIBUTING.md`，暂存区为空；本任务随后只修改 `AGENTS.md`、`docs/requirements.md`、两份 README 并新增本文件。主代理随后修改了两份 README 与 `CONTRIBUTING.md` 的 VSIX 命令措辞、把 `.vscodeignore` 行尾统一为 CRLF，并更新本文件与 `docs/requirements.md` 的 P5 行。P5 全程没有改动 `src/`、`test/`、`package.json` 或 `package-lock.json`；子代理未执行 `git add`、提交、推送或任何发布命令。P5 的改动还包括 `.vscodeignore` 与新增的 `CONTRIBUTING.md`（见第 3 节）。
- 未改写历史：没有修改任何 `docs/p0`–`docs/p4` 验证记录；P0–P4 的历史验收结果与历史数字未改写，只更新了 requirements 中与 P5 是否开始有关的当前状态子句、P5 行与状态段，以及 AGENTS 和两份 README 的 P5 表述。本文件与状态同步已由主代理复核。

## 2. 实际验证的版本

| 项 | 实际值 | 出处 |
|---|---|---|
| VS Code（宿主套件） | 1.151.1、1.93.0（gitignored `.vscode-test` 归档；实际宿主 `resources/app/package.json` 的 version 分别确认） | p5-matrix/report.md 第 3 节；`post-state.txt:18-19` |
| VS Code（隔离 profile 安装/冒烟） | 1.151.1，commit `5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`，x64 | p5-isolated/report.md 第 1 节；version.log |
| DSH CLI | `@deepseek-ai/dsh` 0.1.5-rc.3（`C:\Users\<user>\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js`） | p5-isolated/report.md 第 1 节；p2PermissionLive.log 的 `runtime` |
| Node | v24.21.0（矩阵、live、打包）；隔离 profile 的 VS Code 扩展宿主另有 Node v24.22.3 | p5-matrix report 第 1 节；p5-isolated report 第 1 节 |
| npm / npx | npm 11.19.0；npx 11.19.0 | p5-matrix report 第 1 节；上游 live 摘要 |
| vsce | 3.6.2（`npx --yes @vscode/vsce@3.6.2 --version`） | vsix-report.txt；env-and-vsix.txt |
| 操作系统 | Windows 11 家庭版 中文版，版本 10.0.26200，Build 26200，64 位 | env-and-vsix.txt 中 2026-12-30 13:24:03 的本机 `Get-CimInstance Win32_OperatingSystem`；上游 P5 日志未单独记录 OS build |
| 矩阵 shell 工具 | PowerShell 7.6.8、Git 2.55.0.windows.5 | p5-matrix report 第 1 节 |

所有 P5 运行都发生在同一台 Windows 机器上。VS Code 1.93.0 只跑了宿主套件，没有做隔离 profile 的 VSIX 安装或生产模式激活；隔离 profile 安装与冒烟只覆盖 VS Code 1.151.1。主代理 13:43–13:48 的复跑使用同一台机器与同一工具链（Node v24.21.0、npm 11.19.0、vsce 3.6.2）；两版宿主 `resources/app/package.json` 的 version 在复跑中再次确认为 1.151.1 与 1.93.0（p5-matrix-final/report.md）。

## 3. 本地 VSIX

- 产物（最终）：`<repo>/vscode-dsh-0.1.0.vsix`。**402,991 字节**；SHA-256 `fb06deb6b72ebdaa578242bf4d69862135350efd9e78f8c30730cca6052c1683`；**12 个条目**（10 个扩展文件 + 2 个 vsce 生成的元数据）。由主代理于 2026-12-30 13:43:09 +0800 从最终工作树打包；10 个负载文件与最终工作树逐字节一致（0 处不符），核对在矩阵复跑之后再次执行。`.gitignore` 第 5 行的 `*.vsix` 规则确认该文件被忽略、未被 Git 跟踪（fingerprint.txt）。证据：vsix-verify.txt、p5-matrix-final/report.md。
- 打包命令（工作目录 `<repo>`；与两份 README 的示例逐字一致；需要代理时只在本次进程内设置 `HTTP_PROXY`/`HTTPS_PROXY`，未写入配置）：

```powershell
npx --yes @vscode/vsce@3.6.2 package --no-dependencies --allow-missing-repository --no-rewrite-relative-links --out vscode-dsh-0.1.0.vsix
```

  退出码 **0**；vsce 自动执行 `vscode:prepublish`（即 `npm run build`）并完成扩展与 Webview 构建；vsce 版本 3.6.2，输出 `DONE  Packaged: vscode-dsh-0.1.0.vsix (12 files, 393.55 KB)`。首轮日志：vsce-package.log（1450 bytes，无警告）。
- 复现核对：主代理按上述 README 命令（仅把 `--out` 改为仓库外的路径）重新打包到 `<validation-run>/p5-matrix-final/rebuild-check.vsix`（退出码 0），其 12 个条目与最终 VSIX 逐条 SHA-256 一致（0 处差异），最终 VSIX 的哈希未变；记录见 rebuild-check.txt。
- 条目（解包核对，共 12 个）：`extension.vsixmanifest`、`[Content_Types].xml`、`extension/package.json`、`extension/package.nls.json`、`extension/package.nls.zh-cn.json`、`extension/LICENSE.txt`、`extension/readme.md`、`extension/README.zh-CN.md`、`extension/media/dsh-icon.svg`、`extension/dist/extension.js`、`extension/dist/webview/assets/index.js`、`extension/dist/webview/assets/index.css`。10 个扩展文件的 SHA-256 与最终工作树的源文件或构建产物一致（vsix-verify.txt 逐条列出）；包内 `package.json` 为 `vscode-dsh@0.1.0`、license `MIT`、`main: ./dist/extension.js`，manifest Identity 的 Version 同为 `0.1.0`。没有 `node_modules`、`test/`、`src/`、`.vscode-test/`、`docs/`、`AGENTS.md`、`CONTRIBUTING.md`、`package-lock.json`、`*.ts`、`*.map`、`.env*` 或嵌套 VSIX；常见凭据模式扫描 0 命中。
- `.vscodeignore`：打包前移除了 `!docs/*.md` 与 `!AGENTS.md`，内部文档不进入 VSIX；主代理复核后**保留这一移除**，并把文件行尾统一为 CRLF。当前 [.vscodeignore](../../.vscodeignore) 放行的是运行时文件与标准发行元数据（`package.json`、`package.nls*.json`、`README*.md`、`LICENSE`），不再表述为“只放行运行时必需项”。
- 本地边界：只做本地打包、安装和解包核对；未执行 `vsce publish`、npm 发布或任何上传。README 的示例与实际一致：产物写到仓库根目录，由 `.gitignore` 的 `*.vsix` 排除；命令里不再出现本机路径或代理地址，`CONTRIBUTING.md` 的对应句已同步。
- 包内 README 与最终工作树逐字节一致，不含本机路径或代理地址。
- 首轮产物（已被取代）：402,671 字节，SHA-256 `5835ddbc9dc59a49f3b9b40ddfe8e9532ad02ffb7fdc34e06d86916feb0158ab`，2026-12-30 12:48:12 +0800 打包，早于文档定稿；其记录保留在 vsix-report.txt 与 vsix-manifest.txt 作为过程证据，隔离 profile 首轮证据备份在 `<validation-run>/p5-isolated/results-first-run/` 与 `logs-first-run/`。

## 4. 最终矩阵与两版宿主套件

- 被测树：`main@10c986d`。首轮矩阵执行于 2026-12-30 12:51:53–12:55:10 +0800；工具链为 Windows、PowerShell 7.6.8、Git 2.55.0.windows.5、Node v24.21.0、npm 11.19.0。矩阵前工作树与两轮宿主运行后 `.vscodeignore`、`CONTRIBUTING.md`、`README.md`、`README.zh-CN.md` 的 SHA-256 相同；矩阵运行时 `docs/p5-validation.md` 尚未创建。完整记录：p5-matrix/report.md。
- **主代理最终树复跑（2026-12-30 13:45–13:48 +0800）：** 在 README、`CONTRIBUTING.md`、`.vscodeignore` 定稿并打出最终 VSIX 之后重跑全部命令，结果与首轮一致。完整记录：p5-matrix-final/report.md，文件指纹 fingerprint.txt。
- 首轮默认矩阵（依次执行）：

| 命令 | 退出码 | 实际结果 | 耗时 | 证据 |
|---|---:|---|---:|---|
| `npm run typecheck` | 0 | 无 TypeScript 诊断 | 12.67 s | typecheck.log |
| `npm test` | 0 | 60 个测试文件通过 / 2 个跳过（共 62）；723 个用例通过 / 2 个跳过（共 725）；Vitest 报告 5.06 s，整条命令 5.93 s | 5.93 s | npm-test.log；p5-matrix/report.md 第 2 节 |
| `npm run build` | 0 | 扩展与 Webview 构建成功；Vite 299 modules transformed，built in 1.23 s | 2.68 s | build.log |
| `git diff --check` | 0 | stdout 为空；stderr 只有 `.vscodeignore` 的 LF→CRLF 提示，无空白错误 | 0.06 s | diff-check.log |
| `npm audit --json`（可选） | 0 | 0 个漏洞；365 个依赖 | 2.26 s | audit.log；p5-matrix/report.md 第 2 节 |

- 默认测试跳过项只有既有的 `test/p1Live.test.ts` 与 `test/p2PermissionLive.test.ts`（各 1 个用例），无新增跳过或减少通过数。`npm audit` 为网络、时点相关的可选检查；采集时为控制等待设置了 `npm_config_fetch_timeout=20000`、`npm_config_fetch_retries=0`，其余为默认 registry/配置。`git diff --check` 只检查已跟踪文件的 diff，不覆盖未跟踪的 `CONTRIBUTING.md` 与本文件。
- 主代理最终树复跑的静态矩阵：

| 命令 | 退出码 | 实际结果 | 证据 |
|---|---:|---|---|
| `npm run typecheck` | 0 | 无 TypeScript 诊断 | typecheck.log |
| `npm test` | 0 | 60 个测试文件通过 / 2 个跳过（共 62）；723 个用例通过 / 2 个跳过（共 725）；Vitest 报告 4.26 s | npm-test.log |
| `npm run build` | 0 | 扩展与 Webview 构建成功（Vite built in 1.29 s） | build.log |
| `git diff --check` | 0 | stdout 与 stderr 均为空（`.vscodeignore` 行尾已统一为 CRLF） | p5-matrix-final/report.md |
| `npm audit --json`（可选） | 0 | 0 个漏洞；365 个依赖 | audit.log |
- 两版宿主：各运行一次，顺序执行、无重叠；运行前后无 `Code.exe`。设置 `VSCODE_TEST_EXECUTABLE` 指向各自 `Code.exe` 后执行 `npm run test:integration`（构建扩展、构建宿主测试包、运行 `test/integration/run.mjs`）；未加 `--disable-workspace-trust` 或其他开关。主代理复跑使用同一方式（脚本 run-host.ps1）。

| VS Code | 执行时间（+0800） | 退出码 | 结果 | 总耗时 | 运行后 `Code.exe` | 证据 |
|---|---|---:|---|---:|---:|---|
| 1.151.1 | 12:52:51–12:53:25 | 0 | PASSED | 34.41 s | 0 | host-1.151.1.log：`:44` PASSED、`:45` 临时目录清理 true、`:63` 退出码 0、`:68` VERDICT PASSED |
| 1.93.0 | 12:53:29–12:53:59 | 0 | PASSED | 30.52 s | 0 | host-1.93.0.log：`:38` PASSED、`:39` 临时目录清理 true、`:56` 退出码 0、`:61` VERDICT PASSED |

主代理最终树复跑（各一次，顺序执行）：

| VS Code | 开始（+0800） | 退出码 | 结果 | 总耗时 | 运行前/后 `Code.exe` | 证据 |
|---|---|---:|---|---:|---:|---|
| 1.151.1 | 13:47:23 | 0 | PASSED（`Extension Host integration test PASSED`，临时目录清理 true） | 33.49 s | 0 / 0 | host-1.151.1.log |
| 1.93.0 | 13:47:54 | 0 | PASSED（同上） | 29.43 s | 0 / 0 | host-1.93.0.log |

- 宿主套件通过 `--extensionDevelopmentPath` 加载工作树中的扩展，**不是安装后的 VSIX**；每次只运行一次；P4 的 320px 探针包含在套件中，但套件不打印 320px 探针的具体测量值，日志只支持“全部断言通过”。整体 PASSED 不等于人工 R1–R7 操作复测。

## 5. live 测试（真实 CLI 与真实模型）

工作目录 `<repo>`，被测树 `main@10c986d`。Windows PowerShell 不支持 POSIX 行内环境变量，因此等价地先设置进程级开关，再调用 `npx.cmd`：

| 测试 | 进程级开关与实际命令 | 退出码 | 用例 | 耗时 | 证据 |
|---|---|---:|---|---:|---|
| [p1Live.test.ts](../../test/p1Live.test.ts) | `$env:DSH_LIVE_TEST='1'; npx.cmd vitest run test/p1Live.test.ts --testTimeout=300000` | 0 | 1/1 通过，无跳过 | 用例 30.522 s；文件 30.654 s；Vitest 33.56 s；外层运行 59.328 s | p1Live.log；p1Live.meta.json |
| [p2PermissionLive.test.ts](../../test/p2PermissionLive.test.ts) | `$env:DSH_PERMISSION_LIVE_TEST='1'; npx.cmd vitest run test/p2PermissionLive.test.ts --testTimeout=300000` | 0 | 1/1 通过，无跳过 | 用例 8.030 s；文件 8.430 s；Vitest 8.67 s；外层运行 9.993 s | p2PermissionLive.log；p2PermissionLive.meta.json |

- 环境：DSH CLI `0.1.5-rc.3`、Node `v24.21.0`、npx `11.19.0`、`DSH_HOME=C:\Users\<user>\.dsh`。测试只检查凭据存储存在，未读取或复制凭据内容；测试自身在系统临时目录使用隔离 `DSH_HOME`。来源：上游 `live-tests` 摘要、两个 meta 文件。
- P1：真实回复、取消、崩溃、重启、显式恢复 1/1 通过（测试名与 `p1Live.log:6`）。
- P2：真实模型记录显示四次 `write` 审批均关联成功——`allow_once` 目标写入且 `bytesMatched=true`；`reject_once` 目标未生成；等待中的 `cancel` 以 `cancelled` 结束、目标未生成；取消后同会话下一轮 `allow_once` 写入且 `bytesMatched=true`。`finalPendingDeciders=0`、`totalObservedToolCalls=4`；清理结果 `tempRemoved=true`、`outsideRemoved=true`（`p2PermissionLive.log:5,8`）。
- 两项测试均退出码 0、无失败、无跳过、无重试、无异常；测试后当时 `git status --porcelain` 仍为空。上游 live 运行时间为 12:30:22 与 12:31:28（+08:00，meta 的 `startedAt`）。
- 边界：这组 live 证据只覆盖当前机器、当前 CLI 与当前模型配置；P2 的日志明确走 `DshRuntime + AcpClient(decide)`，不是“真实 CLI 审批请求 → 产品 Webview 审批按钮实际点击 → 磁盘副作用”的组合 E2E。

## 6. 隔离 profile：安装、生产模式激活与会话冒烟

- 环境：同一台 Windows 机器上的隔离 profile，**不是全新系统**；VS Code 1.151.1（`.vscode-test` 归档，不调用系统已安装的 VS Code）；Node/npm v24.21.0 / 11.19.0；DSH CLI 0.1.5-rc.3（本机既有全局安装）；`DSH_HOME=<validation-run>/p5-isolated/home`；user-data、extensions、shared-data、workspace 全在 `<validation-run>/p5-isolated/`。安装、列举、启动都显式传入隔离目录，未读写用户现有 profile。来源：p5-isolated/report.md。
- 首轮命令（工作目录 `<validation-run>/p5-isolated`；完整命令见报告第 2–3 节；证据在 `logs-first-run/` 与 `results-first-run/`）：

| 步骤 | 命令（摘要） | 退出码 | 结果与证据 |
|---|---|---:|---|
| 灌入信任/DSH 配置 | `node scripts/seed-profile.mjs` | 0 | 仅用官方持久化存储标记一次性工作区信任；未用 `--disable-workspace-trust` |
| 读取 VS Code 版本 | `<repo>/.vscode-test/vscode-win32-x64-archive-1.151.1/bin/code.cmd --version …` | 0 | 1.151.1，commit `5333c1dd…`；version.log |
| 安装目标 VSIX | `bin/code.cmd --install-extension <repo>/vscode-dsh-0.1.0.vsix --force --user-data-dir=… --extensions-dir=… --shared-data-dir=…` | 0 | `successfully installed`，0.64 s；install-vsix.log |
| 列举目标扩展 | `bin/code.cmd --list-extensions --show-versions …` | 0 | 仅 `vscode-dsh.vscode-dsh@0.1.0`；list-extensions.log |
| 安装一次性驱动 | `code.cmd --install-extension <validation-run>/p5-isolated/p5-smoke-driver-0.0.1.vsix --force …` | 0 | `p5-isolated-smoke.p5-smoke-driver@0.0.1` 只在隔离 profile；install-driver-vsix.log |
| 最终扩展列表 | `code.cmd --list-extensions --show-versions …` | 0 | 目标 `@0.1.0` 与驱动 `@0.0.1`；list-extensions-final.log |
| 生产激活专项 | `node scripts/run-activation.mjs` | 0 | Code exit 0、未超时；activation-result.json |
| 安装后真实会话冒烟 | `node scripts/run-session-smoke.mjs` | 0 | Code exit 0、未超时、`passed=true`；session-smoke.json |

主代理对最终 VSIX 的复跑（2026-12-30 13:43:43–13:44:01 +0800；首轮证据已备份到 `results-first-run/` 与 `logs-first-run/`，当前 `results/` 与 `logs/` 是最终 VSIX 的结果；说明见 lead-rerun.md）：

| 步骤 | 命令（摘要） | 退出码 | 结果与证据 |
|---|---|---:|---|
| 灌入信任/DSH 配置 | `node scripts/seed-profile.mjs` | 0 | — |
| 重新安装最终 VSIX | `bin/code.cmd --install-extension <repo>/vscode-dsh-0.1.0.vsix --force --user-data-dir=… --extensions-dir=… --shared-data-dir=…` | 0 | 隔离 `extensions/` 中为 `vscode-dsh.vscode-dsh@0.1.0` 与驱动 `p5-isolated-smoke.p5-smoke-driver@0.0.1` |
| 生产激活专项 | `node scripts/run-activation.mjs` | 0 | `isActiveBefore=false` → `isActiveAfter=true`；`activate()` 返回 `undefined`；`activation.error=null`；耗时 86 ms；activation-result.json |
| 安装后真实会话冒烟 | `node scripts/run-session-smoke.mjs` | 0 | `passed=true`、`timedOut=false`、`failure=null`、Code exit 0；冒烟内 `activate()` 耗时 83 ms；session-smoke.json |

- 安装与生产模式：对目标扩展**没有**传 `--extensionDevelopmentPath`，它只来自隔离 `extensions/` 中已安装的 VSIX。一次性驱动的 `context.extensionMode=1` / **Production**；`vscode.Extension` 不暴露目标扩展自己的 `extensionMode`，因此目标的 Production 证据是“目标同样来自隔离 `extensions/` 中已安装的 VSIX 目录、未使用开发路径”，不是 API 直接读到目标枚举值。
- 激活结果（首轮）：目标 `vscode-dsh.vscode-dsh@0.1.0` 的 `activationEvents=["onView:vscode-dsh.chatView"]`；本次由驱动显式调用激活（`activationEvent:'api'`，root cause 为驱动），`isActiveBefore=false` → `isActiveAfter=true`，`activate()` 返回 `undefined`、`exports` 为 `undefined`、`activation.error=null`；会话冒烟当次 `activate()` 耗时 71 ms，生产激活专项运行 75 ms。四个贡献命令全部注册：`openInEditorTab`、`addSelectionToChat`、`restartRuntime`、`addTerminalFailureToChat`；`missingContributedCommands=[]`，含视图生成命令共查到 9 个 `vscode-dsh.*`。宿主日志无 `vscode-dsh` 激活错误。**这不是手工点击 `onView` 触发的激活。** 最终 VSIX 复跑的对应数字见上表（专项 86 ms、冒烟 83 ms）。
- 会话冒烟（首轮）：运行期间捕获的真实 CLI 进程为 `D:\NODE\node.exe C:\Users\<user>\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js --profile acp`。打开 Webview 后扩展自动完成首个 `session/new`（首会话 JSONL，443 B / 4 行，SHA-256 `4382b8af…74020e`）；随后在 Webview React 执行上下文点击真实 `New session` 按钮，又生成一个会话（点击后新会话 JSONL，443 B / 4 行，SHA-256 `4ed992a1…b59cfcfc3`）。
- 两份 `session.v3.jsonl` 都只有 `session`、`permission/preset`、`sandbox/mode`、`approval/policy` 四条初始化记录，**没有 user/assistant/prompt 记录**。UI 显示 `Connected · deepseek-harness-acp`、CLI 路径/版本与 `Start a conversation with DSH.`，`alerts=[]`，末态 `Send ↑` 按钮 `disabled=true`。
- 最终 VSIX 复跑的会话：自动 `session/new` 为 `bf925705-5703-49fb-b0f0-39e6caa2ddeb`（443 B / 4 行，SHA-256 `9e9e41fd…1dd49b`），点击 `New session` 后为 `23f7ddc5-ad24-41bf-8a88-1edf649e5109`（443 B / 4 行，SHA-256 `35f1ebd6…703abc`）；两份同样只有四条初始化记录、没有 prompt，UI 末态与首轮一致，退出后 `Code.exe` 与 DSH CLI 进程均为 0。UI 快照中的切换器列出的是首轮两个会话（`433bee47…`、`665ee3fd…`），未列出本次新建的两个会话；切换器没有做真实点击验收，此现象仅作记录。
- 冒烟退出后 `Code.exe` 计数为 0、DSH CLI 进程为 0；仓库状态与上游一致（final-state.txt）。最终会话自动化额外使用了本机回环的 `--remote-debugging-port`；stderr 只有 DevTools 与参数透传提示，无产品错误。早期探测数据已归档到 `results/preliminary-session-evidence/`，不属于最终证据。
- 边界：该冒烟未发送模型 Prompt、未验证凭据；仅覆盖已信任的单文件夹工作区；不能替代人工 R1–R7 复测。

## 7. 真实界面操作、主题/缩放、清理与可访问性

**结论：a–g、i–k 通过并有截图证据；h 只有深色与高对比度两张截图，浅色主题缺证据，不能记为通过。** 执行与核对时间 2026-12-30 14:55–18:05（+08:00）。环境：隔离 VS Code 1.151.1（profile 在 `<validation-run>/p5-isolated/`），扩展为最终 VSIX，`DSH_HOME=<validation-run>/p5-ui/run2/home`（没有模型凭据，界面检查不发真实 Prompt）；面板语言为英文（隔离 profile 未设置 `dsh.language`）。

首轮（13:19–13:20）因桌面自动化授权被拒而阻塞，记录保留在 p5-ui/report.md。用户批准授权后，主代理先完成 a、b 与命令面板取证，其余项由用户与另一个 harness 完成；主代理逐张核对了关键截图，并把首批 5 张实为 WebP 内容的 `.png`（a1、b0、b1、c0、c1）转为真正的 PNG。

| 项 | 内容 | 结果 | 截图（`<validation-run>/p5-ui/run2/screenshots/`） | 备注 |
|---|---|---|---|---|
| a | 打开会话视图、界面语言与初始状态 | 通过 | `a1-dsh-view-opened.png` | 英文界面；`Connected · deepseek-harness-acp`；CLI 0.1.5-rc.3；`Model credentials not verified`；`Send ↑` 禁用 |
| b | 新建真实 DSH CLI 会话 | 通过 | `b1-new-session-created.png` | 点击 `New session` 后生成真实会话 `d628a305-…`（443 字节初始化记录），草稿保留 |
| c | 会话切换器：禁用态、列表、展开、切换 | 通过 | `c2-switcher-disabled-before-resume.png`、`c2-switcher-lists-others.png`、`c3-switcher-open.png`、`c4-switched.png` | 恢复前下拉禁用并提示 `Switching is unavailable right now.`；重启运行时并恢复会话后列出 `hello · Dec 30, 2026, 2:55 PM`；切换后正确加载 `hello` / `Failed` 历史 |
| d | 会话菜单及两个清理入口 | 通过 | `d1-session-menu.png` | 展开后显示 `Clear local chat history…` 与 `Clear accepted snapshots…` |
| e | 清理本地聊天记录：模态、取消、确认 | 通过 | `e1-modal.png`、`e2-cancelled.png`、`e3-confirmed.png` | 取消后历史仍在；确认后通知 `Local chat history for this workspace was deleted.`，列表清空并保留草稿 |
| f | 清理已接受快照：模态、取消、确认 | 通过 | `f1-modal.png`、`f2-cancelled.png`、`f3-confirmed.png` | 模态可取消；确认后通知 `Accepted checkpoint snapshots for this workspace were deleted.` |
| g | 缺失历史提示 | 通过（g2 未跑） | `g1-missing-history.png` | 清理本地历史后显示 `Session context resumed; earlier messages are unavailable on this device.`；不可读历史（g2）未测 |
| h | 浅色、深色、高对比度截图 | **未完成** | `h2-dark.png`、`h3-high-contrast.png` | `h1-light.png` 与 `f2-cancelled.png` 是同一张深色图，浅色主题没有证据；高对比度下 `Send ↑` 失去底色与边框 |
| i | 至少两档缩放截图 | 通过 | `i1-zoom-default.png`、`i2-zoom-in.png` | 默认与放大一档均无裁切或溢出 |
| j | 约 320px 窄侧栏截图 | 通过 | `j1-narrow-320.png` | 约 315px；切换器、会话菜单、思考深度与 `Send ↑` 正常换行，无横向溢出 |
| k | Tab 可达顺序 | 通过 | `k1-tab-order.md` | 正向顺序与视觉顺序一致；Tab 与 Shift+Tab 焦点环清晰，可在 `Switch session` 与 `New session` 间往返 |

主代理核对时确认的产品问题（未修复）：

- 新建会话后，旧会话在运行时重启前不出现在切换器里；重启运行时并恢复会话后才出现（两个会话文件均完好，`session/list` 本身正常）。
- 高对比度深色主题下 `Send ↑` 只剩文字，没有底色和边框。
- 三种主题下 `Model` 下拉的文字与右侧箭头略有重叠。

屏幕阅读器实际朗读仍是人工未验证项，本轮未做。完整结果见 result.md，过程记录见 notes.md 与 checklist.md。

## 8. R1–R7 复测对照表

下表对照上游只读审计 `audit-gaps` 的 R1–R7 清单，并填入本轮实际证据。**本轮没有完成任何一项在“干净 Windows 系统 + 安装后的 VSIX + 真实产品界面”下的完整 R1–R7 复测。**

| 项 | 审计要求的 P5 复测重点 | 本轮实际覆盖 | 仍未跑 / 结论 |
|---|---|---|---|
| R1 安全启动与引导 | 未信任/单文件夹门禁；缺 CLI 时的主动安装、指定路径、重检；运行可用与鉴权分离；不得隐式安装或采集上下文 | 默认矩阵通过；隔离 profile 在已信任的单文件夹工作区安装 VSIX、生产模式激活并注册命令；未读写现有用户 profile，DSH CLI 是本机既有全局安装（第 4、6 节） | 已安装 VSIX 下的未信任拒绝、缺 CLI 引导、自定义路径/重检、鉴权分离真实界面复测未做；R1 只是部分覆盖，不能标为 P5 复测通过 |
| R2 对话与配置 | 发送、停止、显式重试且不重发未知在途；事件更新；按实际配置显示模型/档位；默认/控制器测试；重跑 P1 live；真实界面 | 默认矩阵通过；P1 live 1/1 通过（真实回复、取消、崩溃、重启、显式恢复，p1Live.log:6） | 已安装 VSIX 的真实 Webview 发送/停止/重试、配置缺失隐藏、断线后的界面行为未复测；真实模型 live 不等同真实 Webview 操作 |
| R3 会话与双视图 | `session/new`、显式 resume/新建、turn lock、去重、断线不重发、拆分；完整列表/分页/切换、本地历史、缺失提示、`configPending`；真实界面切换与草稿保留 | 默认矩阵通过；两版宿主套件 PASSED（含真实 CLI 会话列表/切换/历史夹具，不发模型 Prompt，不经生产 `activate()`）；隔离 profile 中真实 CLI 自动 `session/new` 与 Webview React 上下文点击 `New session` 各生成 1 个会话，均为 443 B / 4 行初始化记录（第 6 节） | 真实界面已覆盖切换器的禁用态、重启后列表、展开与切换并加载历史（c2–c4）；双视图同步、切换保留草稿与不可读历史提示仍未跑；R3 不是完整复测 |
| R4 编辑器与终端上下文 | 代码引用路径/行号/语言/选区；失败命令摘要；手动粘贴；附件预览/移除；确认前不交模型；真实 `pwsh` 失败与产品 Webview 附加按钮点击 | 默认矩阵通过；两版宿主套件 PASSED（延续 P2 的真实 Shell Integration、编辑器/侧栏可见性等夹具；本轮日志只给整体 PASSED） | 产品 Webview“附加最近终端错误”按钮真实点击、真实宿主中的非空草稿/IME、产品界面附件预览与移除未跑；R4 只是自动覆盖 |
| R5 工具与审批 | 工具按调用 ID 展示；仅实际审批请求显示一次允许/拒绝；不可把时间线当审批记录；P2 真实四轮；真实 CLI 审批→产品 Webview 点击→磁盘副作用 | 默认矩阵与两版宿主套件通过；P2 权限 live 1/1 通过：四次真实 `write` 审批，`allow_once` 字节匹配、`reject_once` 无目标文件、等待中 `cancel` 为 `cancelled`、取消后下一轮 `allow_once` 字节匹配；`finalPendingDeciders=0`，临时与外部目录清理 true（p2PermissionLive.log:5-8） | 真实 CLI 审批请求→产品 Webview ApprovalCard 实际点击→真实磁盘副作用的单条 Extension Host E2E 仍未闭环；R5 不是完整产品界面复测 |
| R6 审查与恢复 | 请求前限定范围基线；结束后 A/M/D 与可得行数；原生 Diff、接受、单文件/整轮受保护回滚；不把外部并发变更都归因 AI；真实界面/ChangeBar/模态/磁盘 | 默认矩阵与两版宿主套件 PASSED（包含既有 P3 真实 Checkpoint/CAS 与恢复夹具；这些夹具使用 MockAgentClient、自建服务/控制器，不是产品 ChangeBar 点击） | 安装后真实窗口中的基线、实际写入、Diff、接受/保留、单文件/整轮恢复与外部变更阻断未跑；P3 仍只是内部原型，P5 未将其升级为已发布文件安全产品 |
| R7 界面与隐私 | 320px、浅/深/高对比度、中英双语；两个清理入口按能力显示、清理前说明影响；日志不记录密钥/完整提示词/终端正文；屏幕阅读器仅人工 | 默认矩阵与两版宿主套件 PASSED；既有真实 WebviewPanel 的 320px 探针在注入的 `en`/`zh-CN` 状态上通过（日志不打印具体测量值）；隔离 profile 的会话 UI 显示 `Connected · deepseek-harness-acp`、`Start a conversation with DSH.`，`alerts=[]`，`Send ↑` 禁用 | 真实界面已覆盖深色与高对比度主题、两档缩放、约 315px 窄侧栏、Tab 顺序、会话菜单与两个清理入口及模态的取消/确认（d–f、i–k）；浅色主题缺截图、屏幕阅读器实际朗读未跑；R7 不能据此标为通过 |

结论：R1–R7 的自动测试、宿主夹具、live 与隔离 profile 冒烟只各自覆盖上表“本轮实际覆盖”列出的部分；**没有一项可以按原 P5 门槛宣布完整复测通过**。

## 9. 限制与未跑项

- **环境偏差（最关键）：** 本轮是同一台 Windows 机器上的隔离 profile，不是全新系统或干净虚拟机；DSH CLI 是本机既有全局安装；安装与生产模式冒烟只覆盖 VS Code 1.151.1；VS Code 1.93.0 只覆盖宿主套件。**P5 原门槛“干净的 Windows 环境复测 R1–R7”未完成，不能据此宣称 P5 完整通过。**
- **真实界面检查（已执行，h 未完成）：** 用户批准桌面自动化后，a–k 在隔离 VS Code 1.151.1 上执行并留证（`<validation-run>/p5-ui/run2/`）。a–g、i–k 通过；h 只有深色与高对比度截图，浅色主题缺证据（`h1-light.png` 与 `f2-cancelled.png` 是同一张深色图），因此 h 不能记为通过。不可读历史提示（g2）与屏幕阅读器实际朗读未跑；[P4 验证记录](./p4-validation.md) 第 8 节点名的无障碍树、焦点可见性、切换器“加载更多”、会话菜单展开后的布局仍未关闭；P4 的 320px 探针没有测量两个清理按钮。
- **已确认但未修复的产品问题：** (1) 新建会话后，旧会话在运行时重启前不出现在切换器里，重启并恢复会话后才出现；(2) 高对比度深色主题下 `Send ↑` 只剩文字，没有底色和边框；(3) 三种主题下 `Model` 下拉的文字与右侧箭头略有重叠。
- **README 状态行未改：** 两份 README 仍写“真实界面检查未跑”。改 README 会使已验证的 VSIX 与工作树不一致，需要重打 VSIX 并重新核验包内负载；本轮保留原状，以本记录为准。
- **缺少的组合 E2E：** 真实 CLI 审批请求 → 产品 Webview 审批按钮实际点击 → 磁盘副作用（R5）；真实 CLI + 产品 ChangeBar/宿主模态/磁盘恢复（R6）；产品 Webview 的附件附加按钮真实点击（R4）；安装后的 VSIX 真实窗口中的会话切换、历史提示、双视图与清理流程（R3/R7）。这些未因默认矩阵、宿主套件或 live 通过而关闭。
- **宿主套件与隔离 profile 的边界：** 两版宿主套件通过 `--extensionDevelopmentPath` 加载工作树，不是安装后的 VSIX；其中真实 CLI 夹具自行构造控制器/运行时，不经过生产 `activate()`，也不发送模型 Prompt。隔离 profile 的生产激活是驱动显式 API 调用，不是手工点击 `onView`；目标扩展自己的 `extensionMode` 不由 `vscode.Extension` 暴露；会话自动化使用回环 `--remote-debugging-port`，未发送提示词、未验证凭据。
- **跨窗口与范围外：** 同一工作区在多个 VS Code 窗口同时打开时不承诺互斥，本轮未测试跨窗口、多根/远程/虚拟工作区、WSL 或 Dev Container；也未做人工多窗口并发。
- **矩阵与日志限制：** 两版宿主各只运行一次；默认 `npm test` 按设计跳过两个 live 文件（本轮另行显式运行）；320px 探针使用注入的 `en`/`zh-CN` 代表性状态，不是真实点击，且日志不打印具体测量数值；`npm audit` 结果依赖网络与时点；`git diff --check` 只覆盖已跟踪 diff、不覆盖未跟踪文件；首轮 stderr 有 `.vscodeignore` 的 LF→CRLF 提示，主代理把行尾统一为 CRLF 后，最终树复跑的 stdout 与 stderr 均为空。
- **VSIX 与最终树一致性（已解决）：** 首轮 VSIX（12:48:12）早于文档定稿，已被 13:43:09 从最终工作树打出的 VSIX 取代；最终 VSIX 的 10 个负载文件与最终工作树逐字节一致（0 处不符），包内 README 不含本机路径或代理地址。`.vscodeignore` 移除 `!docs/*.md` 与 `!AGENTS.md` 经主代理复核保留。
- **打包细节备注：** 构建产物 `dist/extension.js` 与 `dist/webview/assets/index.js` 仍带指向已排除 source map 的 `sourceMappingURL` 注释（`*.map` 不在包内）；这只会让调试时 DevTools 请求缺失的 map，不影响运行。本轮没有改动构建配置。
- **本文件的时点：** 首轮矩阵运行时不包含本文件；最终 VSIX 与最终树矩阵（13:43–13:48）在 README、`CONTRIBUTING.md`、`.vscodeignore` 定稿之后执行；最终矩阵之后只修改了本文件与 `docs/requirements.md`（纯文档；本次补记又修改了本文件、`docs/requirements.md` 与 `AGENTS.md`，仍为纯文档）。若继续修改代码、测试、配置或宿主依赖，应按新指纹重跑矩阵与宿主套件。
- **未执行的外部动作：** Marketplace 上架、npm 发布、仓库公开、任何外部上传或分发均未执行，也不在本轮授权范围内。

## 10. 相对 P1–P4 的回归结果

| 项 | P4 历史记录 | 本轮 P5 | 结论 |
|---|---|---|---|
| 默认测试文件 | 60 个文件通过 / 2 个跳过（共 62） | 60 个文件通过 / 2 个跳过（共 62） | 完全一致；跳过项仍是既有的两个 live 文件，无新增跳过 |
| 默认测试用例 | 723 个通过 / 2 个跳过（共 725） | 723 个通过 / 2 个跳过（共 725） | 完全一致；P3 的 18 文件/308 用例是历史记录，不用于替代当前计数 |
| 宿主套件 | 1.151.1 与 1.93.0 均 PASSED；分步总耗时 42.60 s / 31.47 s | 1.151.1 与 1.93.0 均 PASSED；整条命令耗时 34.41 s / 30.52 s（主代理最终树复跑 33.49 s / 29.43 s） | 结果一致；本轮是 `npm run test:integration` 整体计时，P4 是分步计时，耗时不作性能比较 |
| Vitest 耗时 | P4 最终文档记录 6.41 s；P4 交接的主代理复跑为 5.94 s | 5.06 s（整条命令 5.93 s）；主代理最终树复跑 4.26 s | 计数一致；耗时口径不同，不作性能结论 |
| P1/P2 live | P4 未新增或重跑 live | 两项各 1/1 通过（真实 CLI 与真实模型） | 新增的本轮复跑证据，与历史通过结论一致；P2 四次审批细节见第 5 节 |
| `git diff --check` | 退出码 0，无输出 | 首轮退出码 0，stdout 为空，stderr 有 `.vscodeignore` 的 LF→CRLF 提示；主代理统一行尾后，最终树复跑退出码 0，stdout 与 stderr 均为空 | 首轮的提示不是空白错误；已由行尾统一消除 |
| 本地 VSIX | P4 无 | 首轮 402,671 字节 / `5835ddbc…`；最终 402,991 字节 / `fb06deb6…`，12 个条目 | 最终 VSIX 与最终工作树逐字节一致（第 3 节） |

- P1–P4 的历史验收结论与数字见各自验证记录，本文件不改写它们。P5 没有改动 `src/` 或 `test/`；默认矩阵、两版宿主套件与 P1/P2 live 均通过，**就本轮实跑范围而言未见自动回归**。
- 但 P4 及更早记录中仍列为未跑或仅有自动覆盖的项（真实界面点击、人工主题/缩放、屏幕阅读器、键盘顺序、真实 CLI+产品 Webview 审批组合 E2E、跨窗口等）没有被本轮自动结果关闭；因此“未见自动回归”不等于 P1–P5 所有人工项或 P5 完整门槛重新通过。

## 11. 证据索引

- VSIX：`<validation-run>/p5-vsix/` — vsix-report.txt、vsix-manifest.txt、vsce-package.log、`extracted/`。
- 矩阵与宿主：`<validation-run>/p5-matrix/` — report.md、`typecheck.log`、`npm-test.log`、`build.log`、`diff-check.log`、`audit.log`、`host-1.151.1.log`、`host-1.93.0.log`、`post-state.txt`、`static-pre-state.txt`、`static-post-state.txt`。
- 主代理最终树复跑：`<validation-run>/p5-matrix-final/` — report.md、fingerprint.txt、vsix-verify.txt、`typecheck.log`、`npm-test.log`、`build.log`、`audit.log`、`host-1.151.1.log`、`host-1.93.0.log`、`run-host.ps1`、`verify-vsix.ps1`。
- live：`<validation-run>/p5-live/` — p1Live.log、p2PermissionLive.log、p1Live.meta.json、p2PermissionLive.meta.json。
- 隔离 profile：`<validation-run>/p5-isolated/` — 首轮 report.md 与 `logs-first-run/`、`results-first-run/`；最终 VSIX 复跑 lead-rerun.md、`logs/`、`results/activation-result.json`、`results/session-smoke.json`、`results/session-snapshots/`、`home/sessions/`。
- 界面：`<validation-run>/p5-ui/` — report.md、result.json、`logs/launch.json`、`logs/launcher-driver.json`、`logs/code-stdout.log`。
- 真实界面检查（run2）：`<validation-run>/p5-ui/run2/` — result.md、`screenshots/`（a1–k1）、k1-tab-order.md、notes.md、checklist.md。
- 本任务补充的本机取证：`<validation-run>/p5-docs-evidence/env-and-vsix.txt`（2026-12-30 13:24:03 +0800，含版本、仓库私有查询结果、VSIX 字节数/哈希/条目数与 git 状态）。
- 上游只读审计 `audit-gaps` 与 `oss-docs` 摘要：上游任务摘要（未生成独立仓库文件）；清单本身不是运行证据。

## 12. 结论

- **P5 本轮只做本地发布验收，不涉及 Marketplace、npm 或任何外部渠道。** 已实跑：本地 VSIX（402,991 字节，SHA-256 `fb06deb6b72ebdaa578242bf4d69862135350efd9e78f8c30730cca6052c1683`，12 个条目，包内负载文件与最终工作树逐字节一致）；同机隔离 profile 对最终 VSIX 的重新安装、生产模式激活与会话冒烟（通过）；最终树矩阵（typecheck/build exit 0，60 个文件通过/2 跳过、723 个用例通过/2 跳过，`git diff --check` 无输出）；VS Code 1.151.1 与 1.93.0 宿主套件（均 PASSED）；P1/P2 live（各 1/1 通过）。
- **未完成：** 干净 Windows 环境复测 R1–R7；浅色主题截图（h）；不可读历史提示（g2）；屏幕阅读器实际朗读；跨窗口；真实模型审批与产品 Webview 点击+磁盘副作用的组合 E2E 等。R1–R7 审计清单没有任何一项按原门槛完整通过。
- **状态：** 仓库保持私有（`gh repo view` 返回 `isPrivate: true`、`visibility: PRIVATE`）；本轮未发布、未上架；Marketplace 不在本轮范围。P5 只完成了本地发布验收的一部分，**P5 未完整通过，不是发布许可**。
- **主代理验收（2026-12-30）：** p5-license、p5-docs、p5-vsix、p5-matrix、p5-isolated、p5-live、p5-report、p5-review 八条判据通过；p5-ui（真实界面操作、主题/缩放截图、键盘顺序）**未满足**：a–g、i–k 有截图证据，h 的浅色主题缺截图。**因此 P5 的本地部分完成，但 P5 未完整验收，不是发布许可。** 本记录随 P5 改动一并提交，真实界面检查的补记随本次合并提交。
