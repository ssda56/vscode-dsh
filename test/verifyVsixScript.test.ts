import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(process.cwd(), 'scripts', 'verify-vsix.ps1');

function makeManifest(version: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="vscode-dsh" Version="${version}" Publisher="vscode-dsh" />
  </Metadata>
</PackageManifest>`;
}

function buildValidEntries(version = '0.1.1'): Record<string, string> {
  return {
    'extension.vsixmanifest': makeManifest(version),
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types" />',
    'extension/package.json': JSON.stringify({ name: 'vscode-dsh', version, main: './dist/extension.js' }),
    'extension/package.nls.json': '{}',
    'extension/package.nls.zh-cn.json': '{}',
    'extension/dist/extension.js': 'module.exports = {};',
    'extension/dist/webview/assets/index.js': 'console.log("ok");',
    'extension/dist/webview/assets/index.css': ':root{}',
    'extension/media/dsh-icon.svg': '<svg></svg>',
    'extension/media/icon.png': 'PNG',
    'extension/readme.md': '# README',
    'extension/README.zh-CN.md': '# README',
    'extension/CHANGELOG.md': '# Changelog',
    'extension/SECURITY.md': '# Security',
    'extension/LICENSE.txt': 'MIT',
  };
}

interface VerifyCase {
  name: string;
  vsixPath: string;
  version: string;
  entries: Record<string, string>;
  shaPath?: string;
}

interface VerifyCaseResult {
  name: string;
  ok: boolean;
  output: string;
  error: string;
}

/** Runs multiple create-and-verify cases inside one pwsh process to keep tests fast and deterministic. */
function runVerifyBatch(cases: VerifyCase[]): VerifyCaseResult[] {
  const ps = `
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$cases = Get-Content -LiteralPath $env:VSIX_TEST_SPEC -Raw | ConvertFrom-Json -AsHashtable
$results = @()
foreach ($case in $cases) {
  $zipPath = [string]$case.vsixPath
  $zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($kv in $case.entries.GetEnumerator()) {
      $entry = $zip.CreateEntry([string]$kv.Key)
      $writer = [System.IO.StreamWriter]::new($entry.Open(), [System.Text.UTF8Encoding]::new($false))
      try { $writer.Write([string]$kv.Value) } finally { $writer.Dispose() }
    }
  } finally {
    $zip.Dispose()
  }
  try {
    $verifyArgs = @{ VsixPath = $zipPath; ExpectedVersion = [string]$case.version }
    if ($case.ContainsKey('shaPath') -and $case.shaPath) { $verifyArgs.Sha256Path = [string]$case.shaPath }
    $out = (& $env:VSIX_VERIFY_SCRIPT @verifyArgs 6>&1 | Out-String)
    $results += [pscustomobject]@{ name = [string]$case.name; ok = $true; output = $out; error = '' }
  } catch {
    $results += [pscustomobject]@{ name = [string]$case.name; ok = $false; output = ''; error = $_.Exception.Message }
  }
}
$results | ConvertTo-Json -Compress -Depth 4
`;
  const specPath = path.join(path.dirname(cases[0]!.vsixPath), 'cases.json');
  return execFileSync(
    'pwsh',
    ['-NoProfile', '-Command', `Set-Content -LiteralPath $env:VSIX_TEST_SPEC -Value $env:VSIX_TEST_PAYLOAD -Encoding utf8; ${ps}`],
    {
      env: {
        ...process.env,
        VSIX_VERIFY_SCRIPT: SCRIPT,
        VSIX_TEST_SPEC: specPath,
        VSIX_TEST_PAYLOAD: JSON.stringify(cases),
      },
      encoding: 'utf8',
      stdio: 'pipe',
    },
  )
    .trim()
    .split(/\r?\n/)
    .slice(-1)
    .flatMap(line => {
      const parsed = JSON.parse(line) as VerifyCaseResult | VerifyCaseResult[];
      return Array.isArray(parsed) ? parsed : [parsed];
    });
}

describe('scripts/verify-vsix.ps1', () => {
  const temps: string[] = [];

  afterEach(async () => {
    while (temps.length) {
      await fs.rm(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => {});
    }
  });

  it('accepts a valid VSIX with all required extension/webview assets and writes sha256', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-vsix-ok-'));
    temps.push(dir);
    const vsixPath = path.join(dir, 'vscode-dsh-0.1.1.vsix');
    const shaPath = `${vsixPath}.sha256`;

    const [res] = runVerifyBatch([
      { name: 'valid', vsixPath, version: '0.1.1', entries: buildValidEntries('0.1.1'), shaPath },
    ]);
    expect(res!.ok, res!.error).toBe(true);
    expect(res!.output).toContain('Verified VSIX: 15 entries, version 0.1.1');
    const sha = await fs.readFile(shaPath, 'utf8');
    expect(sha).toMatch(/^[a-f0-9]{64}  vscode-dsh-0\.1\.1\.vsix$/);
  }, 15_000);

  it('rejects missing or empty webview assets (index.js, index.css, icon.png)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-vsix-assets-'));
    temps.push(dir);

    const cases: VerifyCase[] = [];
    for (const key of ['extension/dist/webview/assets/index.js', 'extension/dist/webview/assets/index.css', 'extension/media/icon.png']) {
      const missing = buildValidEntries();
      delete missing[key];
      cases.push({ name: `missing:${key}`, vsixPath: path.join(dir, `missing-${path.basename(key)}.vsix`), version: '0.1.1', entries: missing });

      const empty = buildValidEntries();
      empty[key] = '';
      cases.push({ name: `empty:${key}`, vsixPath: path.join(dir, `empty-${path.basename(key)}.vsix`), version: '0.1.1', entries: empty });
    }

    const results = runVerifyBatch(cases);
    for (const res of results) {
      expect(res.ok, res.name).toBe(false);
      expect(res.error, res.name).toContain('Required VSIX entries missing or empty');
    }
  }, 15_000);

  it('rejects forbidden files and version mismatches', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-vsix-bad-'));
    temps.push(dir);

    const cases: VerifyCase[] = [];
    for (const forbidden of [
      'extension/node_modules/pkg/index.js',
      'extension/src/extension/extension.ts',
      'extension/scripts/verify-vsix.ps1',
      'extension/dist/extension.js.map',
      'extension/.env',
      'extension/.credentials.yaml',
    ]) {
      const entries = buildValidEntries();
      entries[forbidden] = 'bad';
      cases.push({
        name: `forbidden:${forbidden}`,
        vsixPath: path.join(dir, `bad-${forbidden.replace(/[^a-z0-9]/gi, '_')}.vsix`),
        version: '0.1.1',
        entries,
      });
    }

    const wrongManifest = buildValidEntries('0.1.1');
    wrongManifest['extension.vsixmanifest'] = makeManifest('0.9.9');
    cases.push({
      name: 'wrong-manifest',
      vsixPath: path.join(dir, 'wrong-manifest.vsix'),
      version: '0.1.1',
      entries: wrongManifest,
    });

    const wrongPkg = buildValidEntries('0.1.1');
    wrongPkg['extension/package.json'] = JSON.stringify({ name: 'vscode-dsh', version: '0.2.0', main: './dist/extension.js' });
    cases.push({
      name: 'wrong-package-version',
      vsixPath: path.join(dir, 'wrong-pkg.vsix'),
      version: '0.1.1',
      entries: wrongPkg,
    });

    const results = runVerifyBatch(cases);
    for (const res of results) {
      expect(res.ok, res.name).toBe(false);
    }
  }, 15_000);
});
