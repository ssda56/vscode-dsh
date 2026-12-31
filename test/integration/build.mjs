import { build } from 'esbuild';

await build({
  entryPoints: ['test/integration/extensionHost.suite.ts'],
  bundle: true,
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'out/integration/extensionHost.suite.js',
  sourcemap: false,
  logLevel: 'info',
});
