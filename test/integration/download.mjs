import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';

// Usage (prints the executable path for VSCODE_TEST_EXECUTABLE):
//   npm run test:integration:download -- 1.93.0
//   VSCODE_TEST_EXECUTABLE=<printed path> npm run test:integration
// The download is cached under the gitignored .vscode-test directory.
const version = process.argv[2] ?? process.env.VSCODE_TEST_VERSION ?? '1.93.0';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const executable = await downloadAndUnzipVSCode({
  version,
  cachePath: path.join(root, '.vscode-test'),
});
console.log(executable);
