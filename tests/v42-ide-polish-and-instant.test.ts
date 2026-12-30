import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgyStudioServer } from '../packages/server/index';
import { expandCompressedSingleFileHtml, invokeSidecarTool, renderSidecarHtml } from '../packages/server/sidecar';
import { StateStore } from '../packages/server/state';
import { compressSingleFileHtml } from '../vite.config';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('AGY Studio v4.2 IDE Polish & Instant Pre-Expanded Sidecar HTML', () => {
  it('pre-expands gzipped singlefile CSS & JS cleanly on the Sidecar server without DecompressionStream overhead', () => {
    const bigCss = 'body{color:#fff;}' + '.x{padding:1px;}'.repeat(400);
    const bigJs = 'console.log("agy-v42-ready", window.__AGY_SIDECAR_MODE__);\n' + 'const n=1;\n'.repeat(200);
    const rawViteHtml = `<!doctype html><html><head><style>${bigCss}</style></head><body><div id="root"></div><script type="module">${bigJs}</script></body></html>`;

    const compressed = compressSingleFileHtml(rawViteHtml);
    expect(compressed).toContain('agy-gz-css');
    expect(compressed).toContain('agy-gz-js');
    expect(compressed).toContain("DecompressionStream('gzip')");

    const preExpanded = expandCompressedSingleFileHtml(compressed);
    expect(preExpanded).not.toContain('agy-gz-css');
    expect(preExpanded).not.toContain('agy-gz-js');
    expect(preExpanded).not.toContain("DecompressionStream('gzip')");
    expect(preExpanded).toContain('agy-preexpanded-css');
    expect(preExpanded).toContain('agy-preexpanded-js');
    expect(preExpanded).toContain('agy-v42-ready');

    const finalSidecar = renderSidecarHtml(compressed);
    expect(finalSidecar).toContain('<script src="/preload.js"></script>');
    expect(finalSidecar).toContain('window.__AGY_SIDECAR_MODE__=true');
    expect(finalSidecar).toContain('agy-v42-ready');
  });

  it('persists workbench uiPrefs (sidebarWidth, terminalHeight, pinned files/scripts) server-side', async () => {
    const dataDir = makeTempDir('agy-v42-prefs-');
    const { services, toolHandlers } = createAgyStudioServer({ dataDir });

    const res = await invokeSidecarTool(toolHandlers, 'agy_update_ui_prefs', {
      sidebarWidth: 224,
      terminalHeight: 280,
      pinnedFilesByProject: {
        proj_1: ['/tmp/a.ts', '/tmp/b.ts'],
      },
    });
    expect(res.ok).toBe(true);

    // Reload from a fresh StateStore instance to verify disk persistence
    const reloaded = new StateStore(dataDir).getState();
    expect(reloaded.uiPrefs?.sidebarWidth).toBe(224);
    expect(reloaded.uiPrefs?.terminalHeight).toBe(280);
    expect(reloaded.uiPrefs?.pinnedFilesByProject?.proj_1).toEqual(['/tmp/a.ts', '/tmp/b.ts']);

    services.watcher.disposeAll();
    services.terminal.disposeAll();
    services.lsp.disposeAll();
  });

  it('includes v4.2 Overview Ruler, Pinned Files, Project Search & Modified-Only Search hooks', () => {
    const root = path.resolve(__dirname, '..');
    const codeEd = fs.readFileSync(path.join(root, 'packages/web/src/components/CodeEditor.tsx'), 'utf8');
    const fileTree = fs.readFileSync(path.join(root, 'packages/web/src/components/FileTree.tsx'), 'utf8');
    const projTabs = fs.readFileSync(path.join(root, 'packages/web/src/components/ProjectTabs.tsx'), 'utf8');
    const searchPanel = fs.readFileSync(path.join(root, 'packages/web/src/components/SearchPanel.tsx'), 'utf8');

    expect(codeEd).toContain('editor-overview-ruler');
    expect(fileTree).toContain('pinned-files-section');
    expect(projTabs).toContain('project-picker-search');
    expect(searchPanel).toContain('onlyModifiedFiles');
  });
});
