import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const sharedBanner = {
  js: [
    '#!/usr/bin/env node',
    'import { createRequire as __createRequire } from "node:module";',
    'const require = __createRequire(import.meta.url);',
  ].join('\n'),
};

await build({
  entryPoints: [path.join(rootDir, 'packages/server/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: path.join(rootDir, 'dist/server.mjs'),
  sourcemap: false,
  minify: false,
  external: ['sidecar_sdk'],
  define: {
    __AGY_ENTRY_ROLE__: '"mcp"',
  },
  alias: {
    '@shared': path.join(rootDir, 'packages/shared'),
  },
  banner: sharedBanner,
});

console.log('[agy-studio] Built dist/server.mjs');

await build({
  entryPoints: [path.join(rootDir, 'packages/server/sidecar.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: path.join(rootDir, 'dist/sidecar.mjs'),
  sourcemap: false,
  minify: false,
  external: ['sidecar_sdk'],
  define: {
    __AGY_ENTRY_ROLE__: '"sidecar"',
  },
  alias: {
    '@shared': path.join(rootDir, 'packages/shared'),
  },
  banner: sharedBanner,
});

console.log('[agy-studio] Built dist/sidecar.mjs');
