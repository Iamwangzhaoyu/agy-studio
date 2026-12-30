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
fs.mkdirSync(path.join(targetDir, 'sidecars', 'studio'), { recursive: true });

const copyPlan = [
  { src: 'plugin.json', dst: 'plugin.json', required: true },
  { src: 'mcp_config.json', dst: 'mcp_config.json', required: true },
  { src: 'LICENSE', dst: 'LICENSE', required: false },
  { src: 'README.md', dst: 'README.md', required: false },
  { src: 'assets/logo.svg', dst: 'assets/logo.svg', required: false },
  { src: 'rules/AGENTS.md', dst: 'rules/AGENTS.md', required: false },
  { src: 'hooks.json', dst: 'hooks.json', required: false },
  { src: 'scripts/post-tool-hook.mjs', dst: 'scripts/post-tool-hook.mjs', required: false },
  { src: 'skills/studio/SKILL.md', dst: 'skills/studio/SKILL.md', required: false },
  { src: 'dist/server.mjs', dst: 'dist/server.mjs', required: true },
  { src: 'dist/app.html', dst: 'dist/app.html', required: true },
  { src: 'dist/xterm-addon.json', dst: 'dist/xterm-addon.json', required: true },
  { src: 'sidecars/studio/sidecar.json', dst: 'sidecars/studio/sidecar.json', required: true },
  { src: 'dist/sidecar.mjs', dst: 'sidecars/studio/server.mjs', required: true },
];

for (const item of copyPlan) {
  const srcPath = path.join(rootDir, item.src);
  const dstPath = path.join(targetDir, item.dst);
  if (!fs.existsSync(srcPath)) {
    if (item.required) {
      console.error(`[agy-studio] ERROR: Missing required build/config file: ${item.src}. Run "npm run build" first.`);
      process.exit(1);
    }
    console.warn(`[agy-studio] WARN: Skipping optional file (not found): ${item.src}`);
    continue;
  }
  fs.copyFileSync(srcPath, dstPath);
}

console.log(`[agy-studio] Deployed plugin bundle to ${targetDir}`);
