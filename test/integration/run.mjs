import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL, fileURLToPath } from 'node:url';

// DSH itself runs in Electron; do not accidentally launch VS Code as a Node script.
delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.ELECTRON_NO_ATTACH_CONSOLE;

function fileUriJson(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const withLeadingSlash = normalized.startsWith('/') ? normalized : '/' + normalized;
  return {
    $mid: 1,
    scheme: 'file',
    path: withLeadingSlash,
    external: pathToFileURL(filePath).href,
  };
}

// Seed the official persisted workspace-trust store for the isolated test profile only.
// Workspace Trust itself stays enabled; no --disable-workspace-trust flag is ever passed.
// VS Code 1.93.x keeps APPLICATION-scope storage in User/globalStorage/state.vscdb;
// current builds read the shared storage database under --shared-data-dir.
function seedTrustedFolder(dbPath, folderPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    const trustInfo = { uriTrustInfo: [{ uri: fileUriJson(folderPath), trusted: true }] };
    db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)')
      .run('content.trust.model.key', JSON.stringify(trustInfo));
  } finally {
    db.close();
  }
}

function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
  }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const testModulePath = path.join(root, 'out', 'integration', 'extensionHost.suite.js');
const executable = process.env.VSCODE_TEST_EXECUTABLE;
if (!executable) throw new Error('Set VSCODE_TEST_EXECUTABLE to the VS Code executable under test.');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-dsh-host-'));
const workspace = path.join(temp, 'trusted workspace');
const home = path.join(temp, 'isolated home');
const userData = path.join(temp, 'user data');
const extensionsDir = path.join(temp, 'extensions');
const sharedData = path.join(temp, 'shared data');
const driverDir = path.join(temp, 'test driver');
const resultPath = path.join(temp, 'result.json');
for (const dir of [workspace, home, userData, extensionsDir, sharedData, driverDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Pre-trust only the disposable workspace folder in the isolated application stores.
const trustedWorkspace = fs.realpathSync.native(workspace);
seedTrustedFolder(path.join(sharedData, 'sharedStorage', 'state.vscdb'), trustedWorkspace);
seedTrustedFolder(path.join(userData, 'User', 'globalStorage', 'state.vscdb'), trustedWorkspace);

// Session JSONL backend defaults to zstd; keep plaintext .jsonl only inside this isolated DSH_HOME.
const yamlRoot = path.join(home, 'sessions').replace(/'/g, "''");
fs.writeFileSync(
  path.join(home, 'cordis.patch.yml'),
  `- id: session-persistence-jsonl\n  config:\n    root: '${yamlRoot}'\n    compression: none\n`,
);

fs.writeFileSync(path.join(driverDir, 'package.json'), JSON.stringify({
  name: 'vscode-dsh-integration-driver',
  displayName: 'DSH Integration Test Driver',
  version: '0.0.0',
  publisher: 'vscode-dsh-integration',
  engines: { vscode: '^1.93.0' },
  main: './driver.cjs',
  activationEvents: ['*'],
}, null, 2));
fs.writeFileSync(path.join(driverDir, 'driver.cjs'), [
  "const fs = require('node:fs');",
  "const vscode = require('vscode');",
  "exports.activate = function () {",
  "  void (async () => {",
  "    try {",
  "      await require(process.env.DSH_INTEGRATION_TEST_MODULE).run();",
  "      fs.writeFileSync(process.env.DSH_INTEGRATION_RESULT_PATH, JSON.stringify({ ok: true }));",
  "    } catch (error) {",
  "      fs.writeFileSync(process.env.DSH_INTEGRATION_RESULT_PATH, JSON.stringify({ ok: false, error: error && error.stack ? error.stack : String(error) }));",
  "    } finally {",
  "      await vscode.commands.executeCommand('workbench.action.quit');",
  "    }",
  "  })();",
  "};",
  "exports.deactivate = function () {};",
  '',
].join('\n'));

const cliBin = process.env.DSH_CLI_BIN ?? path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!fs.existsSync(cliBin)) throw new Error(`DSH CLI bin.js not found: ${cliBin}`);

const args = [
  workspace,
  '--new-window',
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--disable-updates',
  '--skip-welcome',
  '--skip-release-notes',
  '--no-cached-data',
  '--disable-extensions',
  '--disable-telemetry',
  `--extensionDevelopmentPath=${root}`,
  `--extensionDevelopmentPath=${driverDir}`,
  `--user-data-dir=${userData}`,
  `--extensions-dir=${extensionsDir}`,
  `--shared-data-dir=${sharedData}`,
];

let child;
try {
  const outcome = await new Promise((resolve, reject) => {
    child = spawn(executable, args, {
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_CLI_BIN: cliBin,
        DSH_INTEGRATION_TEST_MODULE: testModulePath,
        DSH_INTEGRATION_RESULT_PATH: resultPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => process.stdout.write(chunk));
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    const timer = setTimeout(() => {
      killTree(child.pid);
      reject(new Error('Extension Host integration test timed out after 240s'));
    }, 240_000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve(code); });
  });
  const result = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : undefined;
  if (!result || result.ok !== true || outcome !== 0) {
    throw new Error(`Integration test failed (exit=${outcome}): ${result?.error ?? 'no passing result file'}`);
  }
  console.log('Extension Host integration test PASSED');
} catch (error) {
  if (child?.pid) killTree(child.pid);
  console.error('Extension Host integration test failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  console.log(`Temporary test directory cleaned: ${!fs.existsSync(temp)} (${temp})`);
}
