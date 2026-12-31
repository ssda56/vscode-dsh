# Changelog

## 0.1.1 - 2026-12-31

First public open-source release of DSH for VS Code.

### Added

- Marketplace-ready package metadata: public repository, homepage, issue tracker, 128×128 icon, gallery banner and expanded discovery keywords.
- Security policy and notes explaining the historical validation archive.

### Changed

- Public installation and contribution documentation.
- Local verification paths and local-only links removed from documentation; the public repository uses a fresh, sanitized history.

### Security

- No extension telemetry or upload path; no DSH credentials or third-party subscription plugin are bundled.
- Documentation keeps the warning that `dsh.acpPatchPath` can execute plugins with the current user privileges.

Functionality is inherited from the v0.1.0 validation baseline: 768 tests passed, 4 opt-in live tests skipped, typecheck/build passed, and VS Code 1.151.1 Extension Host integration passed. See `docs/archive/p6-validation.md` for scope and remaining limits.
