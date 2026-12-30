import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-studio');

fs.mkdirSync(path.join(targetDir, 'dist'), { recursive: true });
fs.mkdirSync(path.join(targetDir, 'assets'), { recursive: true });
fs.mkdirSync(path.join(targetDir, 'rules'), { recursive: true });
fs.mkdirSync(path.join(targetDir, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(targetDir, 'skills', 'studio'), { recursive: true });

const filesToCopy = [
  'plugin.json',
  'mcp_config.json',
  'LICENSE',
  'README.md',
  'assets/logo.svg',
  'rules/AGENTS.md',
  'hooks.json',
  'scripts/post-tool-hook.mjs',
  'skills/studio/SKILL.md',
  'dist/server.mjs',
  'dist/app.html',
  'dist/xterm-addon.json',
];

const requiredFiles = new Set([
  'plugin.json',
  'mcp_config.json',
  'dist/server.mjs',
  'dist/app.html',
  'dist/xterm-addon.json',
]);

for (const rel of filesToCopy) {
  const src = path.join(rootDir, rel);
  const dst = path.join(targetDir, rel);
  if (!fs.existsSync(src)) {
    if (requiredFiles.has(rel)) {
      console.error(`[agy-studio] ERROR: Missing required build/config file: ${rel}. Run "npm run build" first.`);
      process.exit(1);
    }
    console.warn(`[agy-studio] WARN: Skipping optional file (not found): ${rel}`);
    continue;
  }
  fs.copyFileSync(src, dst);
}

console.log(`[agy-studio] Deployed plugin bundle to ${targetDir}`);
