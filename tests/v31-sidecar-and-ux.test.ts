import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgyStudioServer } from '../packages/server/index.js';
import { invokeSidecarTool, renderSidecarHtml } from '../packages/server/sidecar.js';
import { StateStore } from '../packages/server/state.js';
import { formatReadableHunkTitle } from '../packages/web/src/components/MultiBufferDiff.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const tmpDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('v3.1 Sidecar Architecture & Multi-Process StateStore', () => {
  it('renderSidecarHtml injects /preload.js and __AGY_SIDECAR_MODE__ idempotently', () => {
    const raw = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
    const injected = renderSidecarHtml(raw);
    expect(injected).toContain('<script src="/preload.js"></script>');
    expect(injected).toContain('window.__AGY_SIDECAR_MODE__=true;');
    expect(injected.indexOf('/preload.js')).toBeGreaterThan(injected.indexOf('<head>'));
    expect(injected.indexOf('/preload.js')).toBeLessThan(injected.indexOf('<meta'));
    // Idempotent on second call
    expect(renderSidecarHtml(injected)).toBe(injected);
  });

  it('invokeSidecarTool routes agy_get_state and rejects unknown tools', async () => {
    const dataDir = mkTmpDir('agy-v31-sidecar-');
    const { services, toolHandlers } = createAgyStudioServer({ dataDir });
    try {
      const okRes = await invokeSidecarTool(toolHandlers, 'agy_get_state', {});
      expect(okRes.ok).toBe(true);
      expect(okRes.result).toBeDefined();
      const resObj = okRes.result as { state?: { projects?: unknown[] } };
      expect(Array.isArray(resObj.state?.projects)).toBe(true);

      const unknownRes = await invokeSidecarTool(toolHandlers, 'agy_nonexistent_tool_xyz', {});
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.error).toContain('Unknown tool');
    } finally {
      services.watcher.disposeAll();
      services.terminal.disposeAll();
      services.lsp.disposeAll();
    }
  });

  it('StateStore hot-reloads activeProjectId when state.json is updated externally', () => {
    const dataDir = mkTmpDir('agy-v31-state-');
    const projA = mkTmpDir('agy-v31-projA-');
    const projB = mkTmpDir('agy-v31-projB-');

    const store1 = new StateStore(dataDir);
    const { project: pA } = store1.addOrActivateProject(projA, 'ProjectA');
    expect(store1.getState().activeProjectId).toBe(pA.id);

    // Simulate second process writing state.json with a newer mtime
    const store2 = new StateStore(dataDir);
    const { project: pB } = store2.addOrActivateProject(projB, 'ProjectB');
    const stateFile = path.join(dataDir, 'state.json');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(stateFile, future, future);

    // store1 should detect mtime change and reload pB as activeProjectId
    const reloaded = store1.getState();
    expect(reloaded.activeProjectId).toBe(pB.id);
    expect(reloaded.projects.some((p) => p.id === pB.id)).toBe(true);
  });

  it('sidecars/studio/sidecar.json has valid Antigravity Sidecar web UI manifest', () => {
    const manifestPath = path.join(ROOT_DIR, 'sidecars/studio/sidecar.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      command?: string;
      args?: string[];
      has_web_ui?: boolean;
      ui_config?: { views?: Array<{ entrypoint?: string; path?: string }> };
    };
    expect(manifest.command).toBe('node');
    expect(manifest.args).toEqual(['server.mjs']);
    expect(manifest.has_web_ui).toBe(true);
    expect(manifest.ui_config?.views?.[0]?.entrypoint).toBe('SIDECAR_UI_ENTRYPOINT_AUX_PANE');
    expect(manifest.ui_config?.views?.[0]?.path).toBe('/');
  });
});

describe('v3.1 Diff & MultiBuffer UX', () => {
  it('formatReadableHunkTitle formats unified hunk headers with context and counts', () => {
    const titleWithCtx = formatReadableHunkTitle({
      header: '@@ -98,7 +99,10 @@ function demo(x: number)',
      newStart: 99,
      lines: [' context', '+const a = 1;', '+const b = 2;', '-const old = 0;'],
    });
    expect(titleWithCtx).toBe('第 99 行 · +2 / -1 · function demo(x: number)');

    const titlePlain = formatReadableHunkTitle({
      header: '@@ -1,3 +1,4 @@',
      newStart: 1,
      lines: ['+line1', ' line2'],
    });
    expect(titlePlain).toBe('第 1 行 · +1 / -0');
  });

  it('enforces static UX invariants (no hunk pill wall, no standalone + btn, no picker translateX(-50%), zero residual emojis)', () => {
    const diffSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'packages/web/src/components/DiffEditor.tsx'),
      'utf8',
    );
    expect(diffSrc).not.toContain('Hunks ({diff.hunks.length}):');
    expect(diffSrc).toContain('diff-focused-hunk-actions');

    const tabsSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'packages/web/src/components/ProjectTabs.tsx'),
      'utf8',
    );
    expect(tabsSrc).toContain('project-picker-add-btn');
    expect(tabsSrc).toContain("onSelectActivity('ai')");
    expect(tabsSrc).not.toContain('setAiOpen');

    const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/styles.css'), 'utf8');
    const pickerBlockMatch = cssSrc.match(/\.project-picker-menu\s*\{[^}]*\}/);
    expect(pickerBlockMatch).toBeTruthy();
    expect(pickerBlockMatch![0]).not.toContain('translateX(-50%)');
    expect(pickerBlockMatch![0]).toContain('transform: none');

    const emojiPattern = /[📎🤖⚠️⚖🎉💡🔖🔒👁🌳🌲🖼📁📄🔍🌊✨🔧👀♻🧪📦]/u;
    const auditedFiles = [
      'packages/web/src/components/ProjectTabs.tsx',
      'packages/web/src/components/AiActivityPanel.tsx',
      'packages/web/src/components/DiffEditor.tsx',
      'packages/web/src/components/MultiBufferDiff.tsx',
      'packages/web/src/components/BottomPanelTabs.tsx',
      'packages/web/src/components/CodeEditor.tsx',
      'packages/web/src/components/EmptyWorkspaceDashboard.tsx',
      'packages/web/src/components/ContextCartDrawer.tsx',
      'packages/web/src/components/LspWidgets.tsx',
      'packages/web/src/components/MergeWorkbench.tsx',
      'packages/web/src/App.tsx',
    ];
    for (const rel of auditedFiles) {
      const content = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
      expect(content, `Unexpected residual emoji in ${rel}`).not.toMatch(emojiPattern);
    }
  });
});
