# DSH for VS Code (`vscode-dsh`)

English | [简体中文](./README.zh-CN.md)

Native **DeepSeek Harness (DSH)** integration for VS Code over the **Agent Client Protocol (ACP v1)**: chat, model selection, reasoning levels, sessions, current-file context and tool approvals.

**[Download the latest release](https://github.com/ssda56/vscode-dsh/releases/latest)**

## Requirements

- Windows 10/11 and VS Code **1.93 or newer** (tested with VS Code 1.151.1).
- A local, trusted, single-folder workspace. Remote SSH, WSL and Dev Containers are not supported.
- A separately installed, compatible DeepSeek Harness runtime (`@deepseek-ai/dsh`). DSH, models, accounts and credentials are not bundled.

## Install from VSIX

1. Open [Releases](https://github.com/ssda56/vscode-dsh/releases/latest) and download the latest `vscode-dsh-<version>.vsix`.
2. In VS Code, open the Extensions view (`Ctrl+Shift+X`).
3. Click `...` in the Extensions view title bar and choose **Install from VSIX...**.
4. Select the downloaded `.vsix` file, then reload VS Code if prompted.

Or install from PowerShell (replace `0.1.1` with the version you downloaded):

```powershell
code --install-extension .\vscode-dsh-0.1.1.vsix
```

If `code` is not on your PATH, use **Install from VSIX...** instead.

**Optional checksum** — the release also provides a `.sha256` file. Compare it with:

```powershell
(Get-FileHash .\vscode-dsh-0.1.1.vsix -Algorithm SHA256).Hash
Get-Content .\vscode-dsh-0.1.1.vsix.sha256
```

## First run

1. Open a trusted local folder in VS Code.
2. Click the **DSH** icon in the activity bar. Chat opens in the right editor group by default.
3. If DSH is not detected, set `dsh.executablePath` to `dsh.exe` or the installed `@deepseek-ai/dsh/lib/bin.js`, optionally set `dsh.nodePath` to a trusted `node.exe` outside the workspace, and reload VS Code.
4. Choose a model from your local DSH model catalog and start chatting. Available models depend on your DSH runtime, providers and login state.

## Settings

| Setting | Purpose |
|---|---|
| `dsh.executablePath` | Path to `dsh.exe` or the installed `@deepseek-ai/dsh/lib/bin.js`. Leave empty to auto-detect. |
| `dsh.nodePath` | Optional trusted `node.exe` outside the workspace, for the npm CLI. |
| `dsh.acpPatchPath` | Optional trusted ACP overlay. It can load executable plugins; use trusted files only. |
| `dsh.openInRightByDefault` | Open chat in the right editor group by default. Set `false` to use the sidebar. |
| `dsh.language` | Panel language: `auto`, `en` or `zh-CN`. |

## Security and limits

- The extension does not read DSH credential files. Accounts and model requests are handled by the local DSH runtime you configure.
- Prompts, the current file path and content you explicitly attach are sent to the selected model provider through DSH. Never paste secrets, API keys or passwords into chat.
- `dsh.acpPatchPath` executes third-party plugin code with your user privileges, without sandboxing. Plugins may access DSH credentials, environment variables and the network; the subscription plugin is not bundled.
- See [SECURITY.md](./SECURITY.md) for the security policy and vulnerability reporting.

## Links

[Releases](https://github.com/ssda56/vscode-dsh/releases) · [Changelog](./CHANGELOG.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Historical validation archive](./docs/archive/README.md) · [MIT License](./LICENSE)
