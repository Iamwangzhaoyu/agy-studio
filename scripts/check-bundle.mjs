import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const htmlPath = path.join(rootDir, 'dist/app.html');
const serverPath = path.join(rootDir, 'dist/server.mjs');

const MAX_HTML_BYTES = 2.2 * 1024 * 1024; // 2.2 MiB self-imposed perf budget (Antigravity host hard limit is 10 MiB)

if (!fs.existsSync(htmlPath)) {
  console.error('[agy-studio] Missing dist/app.html');
  process.exit(1);
}
if (!fs.existsSync(serverPath)) {
  console.error('[agy-studio] Missing dist/server.mjs');
  process.exit(1);
}

const htmlStat = fs.statSync(htmlPath);
const serverStat = fs.statSync(serverPath);
const htmlKb = (htmlStat.size / 1024).toFixed(1);
const serverKb = (serverStat.size / 1024).toFixed(1);

console.log(`[agy-studio] Bundle sizes: dist/app.html = ${htmlKb} KB, dist/server.mjs = ${serverKb} KB`);

if (htmlStat.size > MAX_HTML_BYTES) {
  console.error(`[agy-studio] ERROR: dist/app.html (${htmlKb} KB) exceeds ${(MAX_HTML_BYTES / 1024).toFixed(0)} KB budget!`);
  process.exit(1);
}
