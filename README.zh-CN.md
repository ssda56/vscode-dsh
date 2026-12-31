# DSH for VS Code (`vscode-dsh`)

[English](./README.md) | 简体中文

通过 **Agent Client Protocol (ACP v1)** 将 **DeepSeek Harness (DSH)** 原生接入 VS Code，提供对话、模型选择、思考档位、会话记录、当前文件上下文和工具审批。

**[下载最新版本](https://github.com/ssda56/vscode-dsh/releases/latest)**

## 环境要求

- Windows 10/11，VS Code **1.93 或更新版本**（已在 VS Code 1.151.1 实测）。
- 本地、受信任的单文件夹工作区；不支持 Remote SSH、WSL 和 Dev Container。
- 需要另行安装兼容的 DeepSeek Harness 运行时（`@deepseek-ai/dsh`）。扩展不附带 DSH、模型、账号或登录凭据。

## 从 VSIX 安装

1. 打开 [Releases](https://github.com/ssda56/vscode-dsh/releases/latest)，下载最新的 `vscode-dsh-<版本>.vsix`。
2. 在 VS Code 中打开扩展视图（`Ctrl+Shift+X`）。
3. 点击扩展视图标题栏的 `...`，选择 **从 VSIX 安装…**。
4. 选择下载的 `.vsix` 文件；如提示，请重新加载 VS Code。

也可以用 PowerShell 安装（把 `0.1.1` 换成你下载的版本）：

```powershell
code --install-extension .\vscode-dsh-0.1.1.vsix
```

如果 `code` 不在 PATH 中，请使用上面的 **从 VSIX 安装…**。

**可选校验**：Release 同时提供 `.sha256` 文件，可运行以下命令核对：

```powershell
(Get-FileHash .\vscode-dsh-0.1.1.vsix -Algorithm SHA256).Hash
Get-Content .\vscode-dsh-0.1.1.vsix.sha256
```

## 首次使用

1. 在 VS Code 中打开一个受信任的本地文件夹。
2. 点击活动栏的 **DSH** 图标。对话默认在右侧编辑器组打开。
3. 如果扩展未检测到 DSH，请将 `dsh.executablePath` 设为 `dsh.exe` 或已安装的 `@deepseek-ai/dsh/lib/bin.js`；可选设置 `dsh.nodePath` 指向工作区外可信的 `node.exe`，然后重新加载 VS Code。
4. 从本机 DSH 模型目录选择模型后即可对话。可用模型取决于本机 DSH 运行时、模型线路和登录状态。

## 设置项

| 设置 | 作用 |
|---|---|
| `dsh.executablePath` | `dsh.exe` 或已安装的 `@deepseek-ai/dsh/lib/bin.js` 路径；留空自动探测。 |
| `dsh.nodePath` | 可选：工作区外可信的 `node.exe`，供 npm 版 CLI 使用。 |
| `dsh.acpPatchPath` | 可选：可信的 ACP 叠加层。可加载可执行插件，仅使用可信文件。 |
| `dsh.openInRightByDefault` | 默认在右侧编辑器组打开对话；设为 `false` 使用侧边栏。 |
| `dsh.language` | 面板语言：`auto`、`en` 或 `zh-CN`。 |

## 安全与限制

- 扩展不读取 DSH 凭据文件；账号登录和模型请求由你配置的本机 DSH 运行时处理。
- 提示词、当前文件路径和你显式附加的内容会通过 DSH 发送给所选模型提供商。**不要在聊天中粘贴密钥、API Key 或密码。**
- `dsh.acpPatchPath` 会以当前用户权限执行第三方插件代码，扩展不提供沙箱。已加载插件可能访问 DSH 凭据、环境变量和网络；订阅插件未随扩展捆绑。
- 安全策略与漏洞报告见 [SECURITY.md](./SECURITY.md)。

## 链接

[下载](https://github.com/ssda56/vscode-dsh/releases) · [更新记录](./CHANGELOG.md) · [参与贡献](./CONTRIBUTING.md) · [安全策略](./SECURITY.md) · [历史验证文档](./docs/archive/README.md) · [MIT 许可证](./LICENSE)
