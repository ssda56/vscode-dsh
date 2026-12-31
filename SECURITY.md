# Security Policy

## Supported versions

Security fixes are provided for the latest published release and the `main` branch.

## Reporting a vulnerability

Do not open a public issue containing credentials, personal data, prompt contents or exploit details. Use GitHub private vulnerability reporting from the repository Security tab when it is available. If it is unavailable, open a minimal public issue asking for a private channel and wait for a response before sharing details.

Please include the affected version, your Windows, VS Code and DSH versions, reproduction steps, impact, and whether sensitive data may have been exposed.

## Security model and boundaries

- DSH for VS Code is a local Windows extension for trusted, single-folder workspaces. It does not sandbox DSH or plugins.
- The extension source contains no telemetry or upload path and does not read DSH credential files. Model requests are made by the DSH runtime you install and configure, to the providers you choose.
- Prompts, the active file relative path, explicitly attached selection or terminal content, and other user-entered data are sent to the selected model provider. Never paste credentials into chat.
- Local history is stored in extension-private storage and excludes thought text, raw tool input/output and attachment bodies. It does contain user and assistant message text and is not a secret store.
- `dsh.acpPatchPath` executes plugin code with the current user privileges. Loaded plugins can access DSH credentials, environment variables, readable files and the network. Third-party plugins, including subscription plugins used in some local setups, are not bundled or enabled by default.
- Terminal-context redaction is best effort and is not a guarantee that all secrets are removed.

See the README security boundary and [CONTRIBUTING.md](./CONTRIBUTING.md) for development handling rules.
