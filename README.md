# DSH for VS Code (`vscode-dsh`)

English | [简体中文](./README.zh-CN.md)

An original, open-source Visual Studio Code extension (MIT license) that brings **DeepSeek Harness (`@deepseek-ai/dsh`)** natively into VS Code via the **Agent Client Protocol (ACP v1)** — not a Web UI wrapper.

## Open-source release: v0.1.1

- **v0.1.1** is the first public source release of `ssda56/vscode-dsh`, licensed under [MIT](./LICENSE). It includes the P1–P6.6 capabilities: native ACP model catalog, right-side chat, dynamic reasoning levels, session drawer, task timeline, current-file context, and folded execution details.
- This is a local-first Windows extension for local, trusted, single-folder workspaces. It requires a separately installed, compatible DeepSeek Harness runtime and does not bundle DSH, model credentials, or the third-party subscription plugin.
- Shared-source validation: default suite **768 passed / 4 opt-in live tests skipped**, typecheck/build passed, and VS Code 1.151.1 real Extension Host integration passed. VS Code 1.93.0 was not rerun after the final P6 changes. P2–P5 records remain historical internal-prototype evidence and list remaining unrun checks.
- Security boundary: the extension has no telemetry or upload code and does not read DSH credential files. User prompts, the active-file **path** and explicit attachments go to the selected model provider. Local history is stored in extension-private storage and excludes thought text, raw tool input/output and attachment bodies. A user-supplied `dsh.acpPatchPath` can execute plugins with the user's privileges; plugins can access DSH credentials and the environment. Only trusted overlays should be used.
- Validation evidence: [P6 validation and release checks](./docs/archive/p6-validation.md) · [archive notes](./docs/archive/README.md). Historical reports: [P1](./docs/archive/p1-validation.md), [P2](./docs/archive/p2-validation.md), [P3](./docs/archive/p3-validation.md), [P4](./docs/archive/p4-validation.md), [P5](./docs/archive/p5-validation.md).

## Preview contract and boundaries (P1–P4)

- **Real-tool approval gate (closed for P2):** real `write` tool approvals in an isolated workspace verified `allow_once` (side-effect bytes match), `reject_once` (re-asked, zero target side effect), cancelling a pending hold (local decider signal aborted, turn settles `cancelled`, zero side effect) and a subsequent same-session approved turn. P1 itself had no approval UI and cancelled permission requests; that historical P1 boundary remains unchanged.
- **Approval safety:** the host fails closed (`cancelled`, no card offered) when there is no live view, no active running turn, a mismatched session, an unreliable/missing summary or no usable decision options. A summary is unreliable when it is empty after stripping C0/C1 control characters and whitespace; the host also re-checks the current card by call ID before executing `allow_once`, and the Webview hides Allow for unreliable summaries while keeping Reject available. Only a strict 4-key `approval/decide` message is accepted; duplicate or late decisions are ignored. Stop, disconnect, session reset and shutdown cancel pending approvals; closing the last live view cancels pending approvals with `view_closed` without auto-allowing or settling the turn. Sidebar and editor panel each count only while visible, so hiding both gives zero presentable views; showing either restores its count. Hiding a view does not dispose it. Approval cards never focus Allow by default.
- **Terminal context and redaction:** capture stays opt-in and host-authoritative; attaching is explicit and never sends a prompt. Redaction is best-effort: unclosed single/double-quoted sensitive values (sensitive keys, CLI flags and `curl -u`) stay hidden across chunks and newlines until the first matching quote, and quoted backslash escapes are not interpreted. Additions are bounded and never read the clipboard; the Webview attach button is covered by SSR/intent tests, not a real host click.
- **Host-only integration API:** `activate()` returns `undefined` in a production mode (`ExtensionMode.Production` or `NODE_ENV=production`) or outside the integration runner. Only a non-production host launched with `DSH_INTEGRATION_TEST_MODULE` receives a read-only test handle (`viewCount`, `sessionViewCount`, `terminalCaptureEnabled`, `hasTerminalFailure`, and a deep-copy `snapshot()`); no mutable session or permission object is exposed. The guard branches are covered by pure gate unit tests and a mocked activation; the main integration test exercises the runner-only handle; the final critic separately confirmed undefined exports in an installed production-mode host.
- **Checkpoint boundary and acceptance status:** paths without a checkpoint driver retain P1–P2 behavior: no file baseline, change review or rollback, and no baseline/settling/review protection copy. The current production composition root injects the P3 `CheckpointService`, so the current build is not a P1–P2 no-protection mode; however P3 has been accepted by the main agent as an internal prototype. Current capabilities include pre-Prompt dirty-document refusal, fail-closed storage (workspace `storageUri` or `globalStorageUri`, never an OS temp directory), read-only restart discovery with explicit `recoverTurn`, strict Prompt markers (`UNSENT`/`SENT`, conservative synthetic `LEGACY_UNKNOWN`, no-reconcile UNSENT skipped), and discovery results reported as `applied` or `superseded`. A restart-discovered `pending` review without a sealed reconcile cannot be accepted or cleared directly; it must first go through host-confirmed explicit recovery and display a reconcile. Independent focused-critic review found no blockers, but P3 has been accepted by the main agent as an internal prototype. Dispatched local checkpoint I/O now has a fail-closed `settling` barrier across review mutations and new work; zero-change `markAccepted` stale-generation resolve/reject has guarded idle recovery. Snapshot cleanup/ChangeBar and these closures still carry the evidence limits in the [P3 final validation report](./docs/archive/p3-validation.md), including a never-settling local Promise (the barrier stays closed), no parent-directory fsync and no composed real-CLI click E2E. P4 does not change any P3 boundary.
- **Session list, switching and local history (P4):** the header session switcher is rendered only when the environment is ready and reports `list`, `resume` and `close`. In the host, `session/list` requires a ready connection and the `list` capability reported by both the environment and the connection; `session/switch` requires `resume` + `close` from both, a ready current session, a different target, and no active/preparing/settling/review turn, queued review, checkpoint/discovery operation, unsettled local checkpoint I/O or `configPending` (it does not require `list`; that capability only gates the Webview entry). Create and resume share the same `canSwitchSession()` gate, so all three operations are refused while a configuration update is pending. Session-list pages are strictly validated; bounded page title/time is copied and local history may override them for at most the first 50 entries of each page, never fabricating local metadata. Switching happens on the same connection: resume the target first, then close the old session with an observed RPC result; a failure before the target resume leaves the old session intact, and a failed old-session close is surfaced on the new session rather than assumed. Switching cancels pending approvals with `session_changed` and replaces only the session projection (connection, draft, locale, views, workspace review queue and operation dedup memory stay). `HistoryStore` uses extension-private storage (the `storageUri ?? globalStorageUri` base) as a sibling of checkpoints (`history/v1/workspaces/<hash>/sources/<hash>/sessions/<hash>/`), keyed by normalized workspace realpath, `dsh-acp` plus the effective DSH home, and session id; the raw session id appears only in the header file. Only whitelisted display data is persisted (bounded text, delivery/outcome, allowed chip metadata, tool summary, host-stamped times) — never thought text, raw tool input/output, terminal ids, terminal output bodies, diff content, attachment content/cwd, drafts or credentials. Limits: 65,536 UTF-16 code units per text (assistant items carry `truncated` when shortened); chip path/language/command excerpt are capped at 500/100/120 UTF-16 code units (shortened chip metadata carries `truncated: true`); 8 MiB per session, 50 sessions and 50 MiB per workspace/source (effective DSH home), 30-day retention; pruning removes whole oldest turns/sessions and marks any remaining prefix `prefix-unavailable`. After resume/switch, a missing (`none` with `historyUnavailable`), unreadable or prefix-unavailable record shows its explicit notice and is never fabricated or replayed; a recorded open turn is display-only (an item whose delivery was never confirmed is shown as interrupted). Local-history failures never block a DSH turn, approval or checkpoint operation, and only fixed redacted codes are logged.
- **Independent cleanup entries (P4):** **Clear local chat history** removes only this workspace's + effective-DSH-home extension history; it makes no checkpoint call or DSH RPC and never deletes DSH sessions, `$DSH_HOME`, P3 snapshots, workspace files or other workspaces' data. **Clear accepted snapshots** is a separate entry using only the existing non-force global-cleanup path for accepted snapshots; a pending review blocks it and local history is untouched. Each has its own host modal stating what is and is not deleted; the Webview only sends strict intents and is not a confirmation point. A live turn refuses history clear before the modal; after clearing, the displayed conversation is emptied only when the controller is idle with no review, queued review, checkpoint/discovery operation or settling local checkpoint I/O, pending config/session operation or pending approval — otherwise the display is kept and the user is told. The session menu exists only when the ready host reports at least one cleanup capability: its local-history button is shown only while the host reports `canClearHistory` (false when local history is disabled or a live turn is active), and its accepted-snapshot button only while the host reports `canClearAcceptedSnapshots` (a missing checkpoint driver, missing clear methods or unavailable checkpoint storage means no entry). A host reporting neither capability renders no session menu. Pending-review and other checkpoint-busy blockers leave the accepted-snapshot entry visible and are refused by the host.
- **Minimal session & failure semantics:** `session/new`, explicit `session/resume` (by capability) or explicit new session after reconnect/restart, per-Extension-Host turn lock, `operationId` deduplication, `interrupted` on disconnect and **never automatically resending** unknown-outcome prompts. P4 adds the capability-gated session list/switcher and extension-local persisted history; missing history is shown honestly and never replayed from DSH.
- **Single-process & window scope:** one DSH CLI process per workspace **per Extension Host**. Opening the same workspace in multiple VS Code windows is **not mutually excluded** in v1; avoid editing the same workspace from multiple windows concurrently.
- **Authentication honesty:** the target CLI’s `authenticate` is a no-op, and runtime failures often return a uniform ACP `internalError` that cannot reliably distinguish network, rate-limit and credential errors. `auth_missing` is shown only on explicit credential evidence; otherwise the UI reports a generic failure with redacted diagnostics rather than claiming a missing API key.

## P6.2: right-hand chat

Run **DSH: Move Chat Right and Show Explorer**. A single editor group is split to the right; an existing second column or chat tab is reused. **DSH: Open Chat to the Right** keeps the sidebar unchanged. Neither command changes your global split preference.

- **Chat** shows messages and copyable code; contiguous reasoning and tool-call entries fold into one collapsed execution-details group, while user messages and final replies stay visible. Selection references and tool locations open eligible workspace files in the editor. **Activity** shows reported plans, reasoning and tools. **Changes** expands the same pending review without dismissing approvals or accepting changes.
- The current workspace file is shown above the composer and its relative path is included automatically as reference context with the next prompt; DSH can read it with workspace tools. Only the path, language and unsaved marker are sent, not the file text. Untitled or outside-workspace editors are ignored. Starters populate the draft only. Use `+` for workspace paths, visible editor selections and terminal context. A standalone `@` offers a file picker; only the relative path is inserted. Press Enter to send or Shift+Enter for a new line.
- The shield explains one-shot approvals, not a permission switch. Reasoning and context usage follow the current ACP session.


## P6.3–P6.6: permissions, sessions and activity

- The reasoning popover lists only levels advertised by the current ACP session; a failed change keeps the previous value. The permission panel states the fixed ask-every-time policy and the per-request allow/reject limit rather than offering permission modes the runtime cannot enforce.
- The header sessions button opens a drawer with search, pin, rename, today/yesterday/earlier groups, a current-session marker and pagination. Names and pins live in a separate local metadata file under extension-private history storage, not in DSH sessions; clearing local history removes them too.
- **Activity** is a real event timeline: user task, reasoning, tool calls/status, file locations, permission requests, turn start/end and host-stamped durations. Undated historical entries never get fabricated times, and raw tool output stays hidden.
- Default behavior: `dsh.openInRightByDefault` is on. Activating the DSH sidebar icon opens chat in the right editor group and reveals Explorer; disable the setting to keep the sidebar. To use Desktop subscription routes under native ACP, point `dsh.acpPatchPath` at a trusted overlay that loads `@deepseek-ai/dsh-host-webserver` (loopback, ephemeral port only) and the installed subscription plugin in a compatible DSH 0.4 runtime. The extension never copies or reads model credentials; DSH supplies the catalog and authorization. A `--patch` overlay executes plugin code with your user privileges: loaded plugins can access DSH credentials, environment variables and the network. The third-party subscription plugin is neither bundled nor enabled unless you supply a trusted overlay.
- Verification and route boundaries are in the [P6 validation record](./docs/archive/p6-validation.md). `DSH_P6_LIVE_TEST=1` runs one short real model turn in an isolated environment; live tests stay off by default.

## P6.0 / P6.1: ACP model catalog

Search the model picker by provider or model. Use ↑/↓, Enter and Esc. Recents are local to the view and require ACP confirmation. Reasoning levels follow the selected model. **Model source** shows the CLI path, available versions and whether an overlay was passed.

Use trusted absolute paths outside the workspace in VS Code user settings. `dsh.executablePath` selects an installed CLI. `dsh.nodePath` optionally selects a compatible standalone node.exe for npm installs. `dsh.acpPatchPath` optionally passes a trusted YAML file via `--patch` (can load executable plugins). Leave blank for defaults.

Example for DSH 0.4.0-rc.2: save this YAML outside your workspace. Merge any existing entries before use: `providers` replaces the dictionary. Do not put secrets here or in VS Code settings.

```yaml
- id: llm-pi-ai
  config:
    providers:
      deepseek: {}
      minimax-cn: {}
      kimi-coding: {}
```

Confirm **Refresh models**, then manually resume or create a session. Refresh never resends a message. An unpatched ACP profile does not import Desktop subscriptions. On DSH 0.4, a trusted `dsh.acpPatchPath` overlay may load the installed Desktop subscription plugin together with the loopback-only `dsh-host-webserver`; provider credentials are still resolved by DSH. Catalog visibility does not establish authorization or subscription equivalence.

Model discovery runs inside the DSH process started by this window's Extension Host, not on this developer machine in general. The current build supports only a local, trusted Windows single-folder workspace and rejects Remote SSH, WSL and Dev Containers. On another Windows computer, install a compatible DSH runtime, provider plugins and sign-in there, then set that machine's `dsh.executablePath`, `dsh.nodePath` and optional `dsh.acpPatchPath`. The extension does not synchronize DSH accounts, credentials or models between machines.

## Development prerequisites

- One local, trusted folder on Windows. `engines.vscode` stays `^1.93.0` and `@types/vscode` is pinned to exact `1.93.0` so types match the declared floor. Extension Host integration has been run on local **1.151.1** and cached **1.93.0** (see status caveat above). The real Shell Integration fixture requires a resolvable `pwsh.exe` (PowerShell 7; override with `DSH_PWSH_EXE`); missing integration is an explicit failure, not a skip.
- Put a standalone `node.exe` on PATH. Follow the CLI package’s `engines.node`, or use Node 24+ when unspecified. Validated baseline: Node 24.21.0, standalone CLI `@deepseek-ai/dsh@0.1.5-rc.3`, SDK 1.4.0.
- Set `dsh.executablePath` in user settings to an absolute path outside the workspace if needed. For npm installs, `@deepseek-ai/dsh/lib/bin.js` is preferred (launched via standalone `node.exe` after verifying `bin.dsh`); `dsh.exe` is accepted **only as a standalone native binary** (launched directly, not via Node). `.cmd`/`.ps1` shims and Electron’s `process.execPath` are not used. Missing CLI installation requires confirmation. The Desktop application is not launched; an optional trusted ACP overlay can load the Desktop subscription plugin inside the CLI.

## Local development and checks

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run test:integration:download -- 1.93.0
VSCODE_TEST_EXECUTABLE=<path-to-Code.exe> npm run test:integration
DSH_LIVE_TEST=1 npm run test:live
DSH_PERMISSION_LIVE_TEST=1 npx vitest run test/p2PermissionLive.test.ts --testTimeout=600000 --hookTimeout=120000
```

Note: default `npm test` includes both `test/**/*.test.ts` and `src/webview/**/*.test.tsx`, with automatic JSX configured. The P3 final validation run (historical) passed **18 files / 308 tests**, including `p3Webview.test.tsx` 25, `sessionCheckpoint.test.ts` 56, `checkpointStore.test.ts` 30, `checkpointService.test.ts` 10, `checkpointScanner.test.ts` 14, `checkpointRestore.test.ts` 18, `p2Webview.test.tsx` 17, `terminalEntry.test.tsx` 5 and `terminalContext.test.ts` 30; the 2 opt-in live files (2 tests) are skipped by design and were run separately and passed on 2026-12-29. All live tests create isolated temporary `DSH_HOME` directories and workspaces without copying credential files. See the [P3 final validation report](./docs/archive/p3-validation.md) for commands, logs, closed findings and remaining boundaries, and the [P4 validation record](./docs/archive/p4-validation.md) for the current P4 commands, results and unrun items.

Press F5, open a disposable folder in the Extension Development Host and open the DSH view. The handshake timeout defaults to 45 seconds; increase `dsh.initTimeoutMs` for slow starts.

## Install from a GitHub release or local VSIX

Download the latest VSIX from [GitHub Releases](https://github.com/ssda56/vscode-dsh/releases/latest).

Local builds are useful for testing. The packaging command below is pinned to `@vscode/vsce@3.6.2` and writes `vscode-dsh-0.1.1.vsix` to the repository root, where `.gitignore` (`*.vsix`) keeps it out of version control; `vsce package` runs `vscode:prepublish` (`npm run build`) automatically. Run it from the repository root. If your environment needs a proxy to reach the npm registry, set `HTTP_PROXY`/`HTTPS_PROXY` for that command only.

```powershell
npx --yes @vscode/vsce@3.6.2 package --no-dependencies --out vscode-dsh-0.1.1.vsix
```

The generic installation command is `code --install-extension <file>.vsix`. For the artifact built above (run from the repository root):

```powershell
code --install-extension vscode-dsh-0.1.1.vsix
```

## Documentation

- [Requirements & MVP Blueprint](./docs/requirements.md)
- [Architecture & Protocol Design](./docs/architecture.md)
- [UI/UX & i18n Specification](./docs/ui-ux-spec.md)
- [P0 validation report](./docs/archive/p0-validation.md)
- [P1 validation report](./docs/archive/p1-validation.md)
- [P2 real permission-gate report](./docs/archive/p2-permission-validation.md)
- [P2 validation report](./docs/archive/p2-validation.md)
- [P3 final validation report (accepted by the main agent)](./docs/archive/p3-validation.md)
- [P4 implementation plan](./docs/archive/p4-plan.md)
- [P4 validation record](./docs/archive/p4-validation.md)
- [P5 validation record](./docs/archive/p5-validation.md)
- [P6 validation, security checks and release notes](./docs/archive/p6-validation.md)
- [Historical validation archive notes](./docs/archive/README.md)
- [Security policy](./SECURITY.md)
- [Changelog](./CHANGELOG.md)
- [Agent & Contributor Guide](./AGENTS.md)

## License and repository

Licensed under [MIT](./LICENSE). Source, issues and releases live at [ssda56/vscode-dsh](https://github.com/ssda56/vscode-dsh). Contributions are welcome under [CONTRIBUTING.md](./CONTRIBUTING.md); security reports should follow [SECURITY.md](./SECURITY.md).
