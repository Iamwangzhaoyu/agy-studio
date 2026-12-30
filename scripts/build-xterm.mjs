import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const outPath = path.join(distDir, 'xterm-addon.json');

const entryCode = `
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
globalThis.__AGY_XTERM__ = { Terminal, FitAddon };
`;

const result = await esbuild.build({
  stdin: {
    contents: entryCode,
    resolveDir: rootDir,
    sourcefile: 'xterm-runtime-entry.js',
    loader: 'js',
  },
  bundle: true,
  format: 'iife',
  minify: true,
  target: 'es2022',
  write: false,
  legalComments: 'none',
});

const js = result.outputFiles[0]?.text ?? '';
if (!js) {
  console.error('[agy-studio] Failed to build xterm runtime JS');
  process.exit(1);
}

const cssPath = path.join(rootDir, 'node_modules/@xterm/xterm/css/xterm.css');
if (!fs.existsSync(cssPath)) {
  console.error(`[agy-studio] Missing xterm.css at ${cssPath}`);
  process.exit(1);
}

const rawCss = fs.readFileSync(cssPath, 'utf8');
const css = rawCss
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .replace(/\s*([{}:;,])\s*/g, '$1')
  .replace(/;}/g, '}')
  .trim();

fs.mkdirSync(distDir, { recursive: true });
const payload = JSON.stringify({ js, css });
fs.writeFileSync(outPath, payload, 'utf8');

console.log(
  `[agy-studio] Built dist/xterm-addon.json (${(Buffer.byteLength(payload, 'utf8') / 1024).toFixed(1)} KB; js=${(Buffer.byteLength(js, 'utf8') / 1024).toFixed(1)} KB, css=${(Buffer.byteLength(css, 'utf8') / 1024).toFixed(1)} KB)`,
);
