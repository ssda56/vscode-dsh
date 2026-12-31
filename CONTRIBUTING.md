# Contributing to DSH for VS Code

[English](#english) | [简体中文](#简体中文)

## English

Contributions are welcome under the terms below. Use a local, trusted Windows workspace. The repository is public and open source under the MIT License.

### Development environment

- Windows, with one local, trusted folder opened as the workspace.
- VS Code `^1.93.0` (`engines.vscode`). `@types/vscode` is pinned to exact `1.93.0`; Extension Host integration has been run against VS Code 1.151.1 and 1.93.0.
- A standalone `node.exe` on `PATH`. Follow the CLI package's `engines.node`, or use Node 24+ when it is unspecified. Validated baseline: Node 24.21.0, `@deepseek-ai/dsh@0.1.5-rc.3`, SDK 1.4.0.
- A DSH CLI installation and, for live tests, an existing configured credential store. If needed, set `dsh.executablePath` in user settings to an absolute path outside the workspace. For npm installs, prefer `@deepseek-ai/dsh/lib/bin.js` launched by a standalone `node.exe` after verifying `bin.dsh`; `dsh.exe` is accepted only as a standalone native executable. Do not use `.cmd`/`.ps1` shims or Electron's `process.execPath`, and do not use the Desktop app.
- A resolvable `pwsh.exe` (PowerShell 7) for the real Shell Integration fixture. Override it with `DSH_PWSH_EXE`; missing Shell Integration is an explicit test failure, not a skip.

### Install, build and test

```sh
npm ci
npm run build
npm run typecheck
npm test
```

- `npm ci` installs the locked dependencies; all current packages are `devDependencies`.
- `npm run build` runs `build:extension` (esbuild) and then `build:webview` (Vite), writing gitignored `dist/`. `vscode:prepublish` runs the same build automatically when a VSIX is packaged.
- `npm run typecheck` runs both TypeScript configs with `--noEmit`.
- `npm test` runs `vitest run` over `test/**/*.test.ts` and `src/webview/**/*.test.tsx` (automatic JSX); `npm run test:watch` is the watch-mode script. The two opt-in live files are skipped by default.

### Live tests (opt-in)

```sh
DSH_LIVE_TEST=1 npm run test:live
DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000
```

- `DSH_LIVE_TEST=1 npm run test:live` runs only `test/p1Live.test.ts` (the script fixes its own timeout). The P2 permission-live file accepts either `DSH_PERMISSION_LIVE_TEST=1` or `DSH_LIVE_TEST=1`; use the dedicated `DSH_PERMISSION_LIVE_TEST` switch to avoid enabling it unintentionally. Set live switches only for the invocation you intend; both files make real CLI/model calls and can consume quota.
- Both live files create temporary isolated `DSH_HOME` directories and workspaces. They reference the existing credential store from the user's effective `DSH_HOME` (default `~/.dsh`) and never copy or read the credential contents. Do not point them at a real workspace or copy credential files into the repository or a test directory.
- The commands use the POSIX environment syntax from the README. In PowerShell, set the variable first, for example `$env:DSH_LIVE_TEST = '1'; npm run test:live`.

### Extension Host suite

```sh
npm run test:integration:download -- 1.93.0
VSCODE_TEST_EXECUTABLE=<path-to-Code.exe> npm run test:integration
```

- The download script caches VS Code under the gitignored `.vscode-test/` directory and prints the executable path.
- `test:integration` runs `npm run build && node test/integration/build.mjs && node test/integration/run.mjs`. `VSCODE_TEST_EXECUTABLE` must point to the `Code.exe` under test. The runner uses the DSH CLI at `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js` unless `DSH_CLI_BIN` points to another `lib/bin.js`.
- The runner creates temporary user-data, extensions, shared-data, workspace and `DSH_HOME` directories, grants Workspace Trust only to the disposable test workspace, and launches the target VS Code with an isolated profile. It clears `ELECTRON_RUN_AS_NODE` and `ELECTRON_NO_ATTACH_CONSOLE` before spawning the target VS Code.
- In PowerShell set the executable first: `$env:VSCODE_TEST_EXECUTABLE = 'C:\path\to\Code.exe'; npm run test:integration`.

### Repository layout

- `src/protocol/`: ACP v1 client and SDK adapter; Node/TypeScript only, with no VS Code, DOM or React dependency.
- `src/shared/`: typed host-to-Webview bridge and runtime validation.
- `src/extension/`: extension host code — runtime discovery and lifecycle, session controller, approvals, checkpoints, local history, views and commands.
- `src/webview/`: React and Tailwind Webview UI, with English and Simplified Chinese dictionaries.
- `test/`: Vitest unit and component tests; `test/integration/` contains the build, download and runner scripts for the Extension Host suite.
- `docs/`: requirements, architecture, UI/UX specification and validation records.
- `dist/` and `out/`: generated build outputs; do not edit or commit them.

### Commit messages

Use Conventional Commits: `<type>(<scope>): <summary>`, with the scope optional. Existing history includes `feat(p4): ...`, `refactor(p3.5): ...`, `docs(p4): ...`, `test(p3.5): ...`, `chore: ...` and unscoped `fix: ...`; merge commits use `merge: ...`. Keep each summary imperative and each commit focused. Do not include generated output, credentials, `.env*` files or VSIX builds.

### Validation records

- Put new validation evidence under `docs/` as `docs/<phase>-validation.md`. Existing files are `docs/pN-validation.md` and related phase records. Prefer a new record or a dated addendum over editing earlier text.
- Never rewrite historical acceptance results, counts, dates, evidence paths or stated boundaries. If a later run supersedes or narrows an earlier claim, record that as new dated evidence and explain the difference.
- Record the date, branch and HEAD, working-tree state, exact commands and outcomes, tool/Node/VS Code/DSH CLI versions, evidence location, checks not run and remaining limits. Separate unit tests, live model tests, Extension Host runs and local isolated-profile checks; state clearly that a local profile re-test is not a clean-machine or clean-system test.
- A validation record is evidence for review, not acceptance or release approval. Do not describe planned or unrun checks as passed.

### Privacy and security

- Never commit credentials, tokens, `.credentials.yaml`, `.env`/`.env.local`, generated test homes or VSIX builds. The repository ignores `.env`, `.env.local`, `*.vsix`, `node_modules/`, `dist/`, `out/`, `coverage/` and `.vscode-test/`, but check `git status` and the staged diff before sharing changes. Write VSIX artifacts outside the repository.
- Use temporary isolated `DSH_HOME` directories and disposable workspaces for live tests. Do not run them against your real DSH home or working workspace, and do not copy credential files into test inputs or the repository.
- Never log or commit raw payloads, environment dumps, stderr, clipboard contents or credentials. Validation logs and evidence must be sanitized. Terminal-context redaction is best effort: sensitive values in unclosed single or double quotes stay hidden across chunks and newlines until the matching quote, and quoted backslash escapes are not interpreted. It is not a secrecy guarantee.
- Do not rely on `.gitignore` alone; review every staged file for private paths, repository identifiers, credentials and logs before committing.
- `dsh.acpPatchPath` is an executable trust boundary. Overlays and loaded plugins run with the current user's privileges and can access DSH credentials, environment variables and the network. Never commit private overlays or bundle the third-party subscription plugin; never enable an untrusted overlay.

### Local VSIX builds

Local VSIX builds are for testing. The audited fixed-version `vsce` packaging command and install command live in the README: [Install from a GitHub release or local VSIX](./README.md#install-from-a-github-release-or-local-vsix) (English) and [从 GitHub 发行版或本地 VSIX 安装](./README.zh-CN.md#从-github-发行版或本地-vsix-安装) (Chinese). This guide intentionally does not duplicate the packaging command. `vsce package` runs `vscode:prepublish` (`npm run build`). The VSIX is written to the repository root, where `.gitignore` (`*.vsix`) keeps it out of version control; never attach it to commits. Marketplace publishing is restricted to maintainers and uses a short-lived PAT provided through `vsce login` or `VSCE_PAT`; never commit or print tokens.

### License and contributions

This project is licensed under the [MIT License](./LICENSE). By submitting a contribution, you agree that it is provided under the MIT License. Only submit work you have the right to license on those terms. The repository is public; do not post credentials, personal paths or unpublished security details in issues or pull requests. Follow [SECURITY.md](./SECURITY.md) for vulnerability reports.

## 简体中文

欢迎按以下约定参与贡献。请在 Windows 的本机受信任工作区中开发。仓库以 MIT 许可证公开开源，欢迎通过 issue 和 pull request 参与。

### 开发环境

- Windows；工作区为本地单个受信任文件夹。
- VS Code `^1.93.0`（`engines.vscode`）。`@types/vscode` 精确固定为 `1.93.0`；Extension Host 集成已针对 VS Code 1.151.1 与 1.93.0 实际运行。
- `PATH` 上有独立的 `node.exe`。遵循 CLI 包的 `engines.node`；未声明时使用 Node 24+。已验证基线：Node 24.21.0、`@deepseek-ai/dsh@0.1.5-rc.3`、SDK 1.4.0。
- 已安装 DSH CLI；运行 live 测试时还需已有配置好的凭据存储。必要时在用户设置中将 `dsh.executablePath` 设为工作区外的绝对路径。npm 安装优先使用 `@deepseek-ai/dsh/lib/bin.js`，核对 `bin.dsh` 后由独立 `node.exe` 启动；`dsh.exe` 仅接受为独立原生可执行文件。不要使用 `.cmd`/`.ps1` shim 或 Electron 的 `process.execPath`，也不要使用桌面版应用。
- 真实 Shell Integration 夹具需要可解析的 `pwsh.exe`（PowerShell 7）。可用 `DSH_PWSH_EXE` 覆盖；缺少 Shell Integration 会显式导致测试失败，不会跳过。

### 安装、构建与测试

```sh
npm ci
npm run build
npm run typecheck
npm test
```

- `npm ci` 按锁文件安装依赖；当前所有包都在 `devDependencies` 中。
- `npm run build` 依次运行 `build:extension`（esbuild）与 `build:webview`（Vite），输出到被 Git 忽略的 `dist/`。打包 VSIX 时，`vscode:prepublish` 会自动运行同一构建。
- `npm run typecheck` 使用 `--noEmit` 检查两份 TypeScript 配置。
- `npm test` 通过 `vitest run` 运行 `test/**/*.test.ts` 与 `src/webview/**/*.test.tsx`（自动 JSX）；`npm run test:watch` 是监听模式脚本。两个需显式开启的 live 文件默认跳过。

### live 测试（需显式开启）

```sh
DSH_LIVE_TEST=1 npm run test:live
DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000
```

- `DSH_LIVE_TEST=1 npm run test:live` 仅运行 `test/p1Live.test.ts`（脚本已固定其超时）。P2 权限 live 文件将 `DSH_PERMISSION_LIVE_TEST=1` 或 `DSH_LIVE_TEST=1` 任一视为已开启；请使用专用的 `DSH_PERMISSION_LIVE_TEST` 开关，避免意外启用它。只在确实需要的这次调用中设置 live 开关；两个文件都会发起真实 CLI/模型调用，可能消耗额度。
- 两个 live 文件都会创建临时隔离的 `DSH_HOME` 目录与工作区。它们从用户有效 `DSH_HOME`（默认 `~/.dsh`）引用现有凭据存储，绝不复制或读取凭据内容。不要将它们指向真实工作区，也不要把凭据文件复制进仓库或测试目录。
- 上述命令沿用 README 的 POSIX 环境变量语法。PowerShell 请先设置变量，例如 `$env:DSH_LIVE_TEST = '1'; npm run test:live`。

### Extension Host 套件

```sh
npm run test:integration:download -- 1.93.0
VSCODE_TEST_EXECUTABLE=<Code.exe 的完整路径> npm run test:integration
```

- 下载脚本把 VS Code 缓存到被 Git 忽略的 `.vscode-test/` 目录，并打印可执行文件路径。
- `test:integration` 依次运行 `npm run build && node test/integration/build.mjs && node test/integration/run.mjs`。`VSCODE_TEST_EXECUTABLE` 必须指向被测的 `Code.exe`。除非 `DSH_CLI_BIN` 指向另一个 `lib/bin.js`，runner 使用 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js` 处的 DSH CLI。
- runner 会创建临时 user-data、extensions、shared-data、工作区与 `DSH_HOME` 目录，只对一次性测试工作区授予 Workspace Trust，并以隔离配置启动目标 VS Code。它在启动目标 VS Code 前清除 `ELECTRON_RUN_AS_NODE` 与 `ELECTRON_NO_ATTACH_CONSOLE`。
- PowerShell 请先设置可执行文件：`$env:VSCODE_TEST_EXECUTABLE = 'C:\path\to\Code.exe'; npm run test:integration`。

### 仓库结构

- `src/protocol/`：ACP v1 客户端与 SDK 适配层；仅 Node/TypeScript，不依赖 VS Code、DOM 或 React。
- `src/shared/`：带类型的宿主到 Webview 桥接与运行时校验。
- `src/extension/`：扩展宿主代码——运行时定位与生命周期、会话控制器、审批、检查点、本地历史、视图与命令。
- `src/webview/`：React 与 Tailwind 实现的 Webview UI，以及英文与简体中文词典。
- `test/`：Vitest 单元与组件测试；`test/integration/` 包含 Extension Host 套件的构建、下载与 runner 脚本。
- `docs/`：需求、架构、UI/UX 规范与验证记录。
- `dist/` 与 `out/`：生成的构建产物；不要手动编辑或提交。

### 提交信息规范

使用 Conventional Commits：`<type>(<scope>): <summary>`，scope 可省略。现有历史包含 `feat(p4): ...`、`refactor(p3.5): ...`、`docs(p4): ...`、`test(p3.5): ...`、`chore: ...` 与无 scope 的 `fix: ...`；合并提交使用 `merge: ...`。摘要使用祈使语气，每次提交保持聚焦。不要包含生成产物、凭据、`.env*` 文件或 VSIX 构建包。

### 验证记录

- 新的验证证据放在 `docs/` 下的 `docs/<phase>-validation.md`。现有文件为 `docs/pN-validation.md` 及相关阶段记录。优先新增记录或带日期的补记，而不是改写旧文本。
- 绝不改写历史验收结果、计数、日期、证据路径或已声明边界。若后续运行取代或收窄了先前结论，将其作为新的带日期证据记录并解释差异。
- 记录日期、分支与 HEAD、工作树状态、实际命令与结果、工具/Node/VS Code/DSH CLI 版本、证据位置、未运行项与剩余限制。区分单元测试、live 模型测试、Extension Host 运行与本地隔离配置检查；明确说明本地配置复测不是全新机器或全新系统测试。
- 验证记录是供复核的证据，不等同于验收或发布批准。不得把计划中或未运行的检查写成已通过。

### 隐私与安全

- 绝不提交凭据、令牌、`.credentials.yaml`、`.env`/`.env.local`、生成的测试 home 或 VSIX 构建包。仓库忽略 `.env`、`.env.local`、`*.vsix`、`node_modules/`、`dist/`、`out/`、`coverage/` 与 `.vscode-test/`，但在分享改动前仍要检查 `git status` 与已暂存差异。请把 VSIX 产物写到仓库之外。
- live 测试只使用临时隔离的 `DSH_HOME` 目录与一次性工作区。不要对真实 DSH home 或日常使用的工作区运行它们，也不要把凭据文件复制到测试输入或仓库中。
- 绝不记录或提交原始 payload、环境变量转储、stderr、剪贴板内容或凭据。验证日志与证据必须脱敏。终端上下文脱敏是尽力而为：敏感键、CLI flag 与 `curl -u` 的未闭合单/双引号值会跨块、跨换行持续隐藏到对应闭引号，且不解析引号内的反斜杠转义。它不构成保密保证。
- 不要只依赖 `.gitignore`；提交前逐一检查已暂存文件，确认不含私有路径、仓库标识、凭据与日志。
- `dsh.acpPatchPath` 是执行代码的信任边界。叠加层与已加载插件以当前用户权限运行，可以访问 DSH 凭据、环境变量与网络。不得提交私有叠加层或捆绑第三方订阅插件，也不得启用不受信任的叠加层。

### 本地 VSIX 构建

本地 VSIX 仅用于测试。经审计的固定版本 `vsce` 打包命令与安装命令位于 README：[从 GitHub 发行版或本地 VSIX 安装](./README.zh-CN.md#从-github-发行版或本地-vsix-安装)（中文）与 [Install from a GitHub release or local VSIX](./README.md#install-from-a-github-release-or-local-vsix)（英文）。本指南刻意不重复打包命令。`vsce package` 会运行 `vscode:prepublish`（`npm run build`）。VSIX 会写到仓库根目录，由 `.gitignore`（`*.vsix`）排除在版本控制之外；绝不要把它附加到提交中。Marketplace 发布仅限维护者，通过 `vsce login` 或 `VSCE_PAT` 提供短期 PAT；绝不要提交或打印令牌。

### 许可证与贡献

本项目采用 [MIT 许可证](./LICENSE)。提交贡献即表示你同意该贡献按 MIT 许可证提供。只提交你有权按这些条款授权的作品。仓库已公开；请勿在 issue 或 pull request 中发布凭据、个人路径或未公开的安全细节。漏洞报告请遵循 [SECURITY.md](./SECURITY.md)。
