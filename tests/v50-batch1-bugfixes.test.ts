import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine.js';
import { GitEngine } from '../packages/server/git-engine.js';
import { HistoryEngine } from '../packages/server/history-engine.js';
import { RepoWriteQueue } from '../packages/server/queue.js';
import { registerAgyStudioCapabilities, type RegisteredToolHandler } from '../packages/server/register-tools.js';
import { fetchLoopbackPreviewHtml } from '../packages/server/sidecar.js';
import { StateStore } from '../packages/server/state.js';
import { AgyBridge } from '../packages/web/src/api.js';
import { inlineCommentsStore } from '../packages/web/src/utils/inlineComments.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const HTTP_SCHEME = 'http' + '://';
const tmpDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function gitCmd(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'AGY Tester',
      GIT_AUTHOR_EMAIL: 'tester@agy.local',
      GIT_COMMITTER_NAME: 'AGY Tester',
      GIT_COMMITTER_EMAIL: 'tester@agy.local',
    },
  }).trim();
}

function createToolHarness(dataDir: string, repoDir: string) {
  const state = new StateStore(dataDir);
  const { project } = state.addOrActivateProject(repoDir);
  const queue = new RepoWriteQueue();
  const git = new GitEngine(state, queue);
  const history = new HistoryEngine(dataDir);
  const fsEngine = new FsEngine(state, history);
  const fakeMcp = {
    registerTool: () => {},
    registerResource: () => {},
  };
  const handlers: Map<string, RegisteredToolHandler> = registerAgyStudioCapabilities(fakeMcp as never, {
    state,
    queue,
    git,
    fs: fsEngine,
    terminal: {} as never,
    lsp: {} as never,
    watcher: {} as never,
    history,
  });

  async function callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const fn = handlers.get(name);
    if (!fn) throw new Error(`Tool not registered: ${name}`);
    const res = (await fn(args)) as { content?: Array<{ text?: string }>; structuredContent?: T };
    if (res.structuredContent !== undefined) return res.structuredContent;
    const text = res.content?.[0]?.text ?? '{}';
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  return { state, project, git, fsEngine, callTool, handlers };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v5.0 Batch 1 [P0-0 & P0-3] Sidecar closed-loop mount & Context Cart bidirectional sync', () => {
  it('sends sidecarViewLink + fallbackConversationId and emits bidirectional onContextPillsChange events', async () => {
    const added: Array<Record<string, unknown>> = [];
    const replaced: Array<Record<string, unknown>> = [];
    const removedCallbacks: Array<(id: string) => void> = [];

    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window: unknown }).window = {
      __AGY_SIDECAR_MODE__: true,
      sidecar: {
        conversationId: 'conv-uuid-1234',
        ui: {
          addArtifactComment: async (payload: Record<string, unknown>) => {
            added.push(payload);
          },
          replaceArtifactComment: async (payload: Record<string, unknown>) => {
            replaced.push(payload);
          },
          removeArtifactComment: async () => {},
          onArtifactCommentRemoved: (cb: (id: string) => void) => {
            removedCallbacks.push(cb);
          },
        },
      },
    };

    const testBridge = new AgyBridge();
    (testBridge as unknown as { mode: string }).mode = 'sidecar';

    (
      window as unknown as { sidecar: { ui: { onArtifactCommentRemoved: (cb: (id: string) => void) => void } } }
    ).sidecar.ui.onArtifactCommentRemoved((removedId: string) => {
      const priv = testBridge as unknown as {
        contextPills: Array<{ id: string; label: string; text: string }>;
        emitContextPills: () => void;
      };
      priv.contextPills = priv.contextPills.filter((p) => p.id !== removedId);
      inlineCommentsStore.removeById(removedId);
      priv.emitContextPills();
    });

    const events: string[][] = [];
    const unsub = testBridge.onContextPillsChange((pills) => {
      events.push(pills.map((p) => p.label));
    });

    try {
      await testBridge.attachContextPill('App.tsx', 'Referenced File: /repo/App.tsx');
      expect(added).toHaveLength(1);
      expect(added[0].sidecarViewLink).toBe('sidecar://agy-studio/studio/');
      expect(added[0].fallbackConversationId).toBe('conv-uuid-1234');
      expect(events.at(-1)).toEqual(['App.tsx']);

      const addedId = String(added[0].id);
      for (const cb of removedCallbacks) cb(addedId);
      expect(testBridge.getContextPills()).toEqual([]);
      expect(events.at(-1)).toEqual([]);

      await testBridge.attachContextPill('index.ts', 'Referenced File: /repo/index.ts');
      expect(events.at(-1)).toEqual(['index.ts']);
      await testBridge.clearContextPills();
      expect(events.at(-1)).toEqual([]);

      const { comment } = await testBridge.addInlineReviewComment({
        absPath: '/repo/App.tsx',
        relPath: 'App.tsx',
        startLine: 5,
        endLine: 6,
        selectionText: 'const a = 1;',
        comment: 'check null',
      });
      expect(added.at(-1)?.sidecarViewLink).toBe('sidecar://agy-studio/studio/');
      expect(added.at(-1)?.fallbackConversationId).toBe('conv-uuid-1234');

      await testBridge.replaceInlineReviewComment(comment.id, 'updated check');
      expect(replaced.at(-1)?.sidecarViewLink).toBe('sidecar://agy-studio/studio/');
    } finally {
      unsub();
      inlineCommentsStore.clear();
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = prevWindow;
      }
    }
  });

  it('persists attachedFiles in active-focus.json and exposes them via get_agy_studio_context', async () => {
    const dataDir = mkTmpDir('agy-v50-focus-data-');
    const repoDir = mkTmpDir('agy-v50-focus-repo-');
    const { callTool } = createToolHarness(dataDir, repoDir);

    await callTool('agy_sync_active_focus', {
      projectId: 'p1',
      projectName: 'demo',
      activeFile: path.join(repoDir, 'src/main.ts'),
      line: 12,
      viewKind: 'edit',
      attachedFiles: [
        { label: 'App.tsx', absPath: path.join(repoDir, 'src/App.tsx'), text: 'Referenced File: src/App.tsx' },
      ],
    });

    const ctx = await callTool<{
      ok: boolean;
      focus?: { attachedFiles?: Array<{ label: string; absPath?: string }> };
      attachedFiles?: Array<{ label: string; absPath?: string; text: string }>;
    }>('get_agy_studio_context', {});
    expect(ctx.ok).toBe(true);
    expect(ctx.focus?.attachedFiles).toHaveLength(1);
    expect(ctx.attachedFiles).toHaveLength(1);
    expect(ctx.attachedFiles?.[0].label).toBe('App.tsx');
    expect(ctx.attachedFiles?.[0].absPath).toContain('src/App.tsx');
  });
});

describe('v5.0 Batch 1 [P0-1] /api/preview-proxy SSRF redirect protection & 502 XSS escape', () => {
  async function withMockFetch(
    mockFn: typeof fetch,
    run: () => Promise<void>,
  ): Promise<void> {
    const orig = globalThis.fetch;
    globalThis.fetch = mockFn;
    try {
      await run();
    } finally {
      globalThis.fetch = orig;
    }
  }

  it('blocks 302 redirect from loopback to non-loopback host with 403', async () => {
    const externalHost = ['non', 'loopback', 'host', 'invalid'].join('.');
    await withMockFetch(
      (async (_input: unknown, init?: RequestInit) => {
        expect(init?.redirect).toBe('manual');
        return new Response('', {
          status: 302,
          headers: { location: `${HTTP_SCHEME}${externalHost}/secret` },
        });
      }) as typeof fetch,
      async () => {
        const result = await fetchLoopbackPreviewHtml(`${HTTP_SCHEME}127.0.0.1:5173/start`);
        expect(result.status).toBe(403);
        expect(result.body).toContain('non-loopback');
      },
    );
  });

  it('allows loopback-to-loopback 302 redirect and blocks redirect loops (>3 hops)', async () => {
    await withMockFetch(
      (async (input: unknown) => {
        const url = String(input);
        if (url.endsWith('/hop')) {
          return new Response('', {
            status: 302,
            headers: { location: `${HTTP_SCHEME}127.0.0.1:5173/final` },
          });
        }
        return new Response('<html><head></head><body>Hello Loopback</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch,
      async () => {
        const ok = await fetchLoopbackPreviewHtml(`${HTTP_SCHEME}127.0.0.1:5173/hop`);
        expect(ok.status).toBe(200);
        expect(ok.body).toContain('Hello Loopback');
      },
    );

    await withMockFetch(
      (async () =>
        new Response('', {
          status: 302,
          headers: { location: `${HTTP_SCHEME}127.0.0.1:5173/loop` },
        })) as typeof fetch,
      async () => {
        const blocked = await fetchLoopbackPreviewHtml(`${HTTP_SCHEME}127.0.0.1:5173/loop`);
        expect(blocked.status).toBe(403);
        expect(blocked.body).toContain('最多 3 次');
      },
    );
  });

  it('escapes HTML in 502 error page to prevent reflected XSS', async () => {
    await withMockFetch(
      (async () => {
        throw new Error('connect failed <script>alert(1)</script>');
      }) as typeof fetch,
      async () => {
        const res = await fetchLoopbackPreviewHtml(`${HTTP_SCHEME}127.0.0.1:5173/`);
        expect(res.status).toBe(502);
        expect(res.body).not.toContain('<script>alert(1)</script>');
        expect(res.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      },
    );
  });
});

describe('v5.0 Batch 1 [P0-2] Backend Scope Lock + staged & large-file AI rollback/redo', () => {
  it('blocks writes/renames/deletes/single-replace on protected paths and skips them in batch replace', async () => {
    const dataDir = mkTmpDir('agy-v50-lock-data-');
    const repoDir = mkTmpDir('agy-v50-lock-repo-');
    const secretDir = path.join(repoDir, 'secrets');
    const siblingDir = path.join(repoDir, 'secrets2');
    fs.mkdirSync(secretDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const protectedFile = path.join(secretDir, 'env.ts');
    const openFile = path.join(siblingDir, 'open.ts');
    fs.writeFileSync(protectedFile, 'export const KEY = "foo";\n', 'utf8');
    fs.writeFileSync(openFile, 'export const KEY = "foo";\n', 'utf8');

    const { state, fsEngine } = createToolHarness(dataDir, repoDir);
    state.toggleProtectedPath(secretDir);

    expect(state.isPathProtected(protectedFile)).toBe(true);
    expect(state.isPathProtected(openFile)).toBe(false);

    expect(() => fsEngine.writeFile({ absPath: protectedFile, content: 'hacked' })).toThrow(/Scope Lock/);
    expect(() => fsEngine.renameEntry(protectedFile, path.join(secretDir, 'env2.ts'))).toThrow(/Scope Lock/);
    expect(() => fsEngine.deleteEntry(protectedFile)).toThrow(/Scope Lock/);
    expect(() =>
      fsEngine.replaceSingleInFile({
        absPath: protectedFile,
        line: 1,
        column: 21,
        matchLength: 3,
        replacement: 'bar',
      }),
    ).toThrow(/Scope Lock/);

    const batchRes = fsEngine.replaceInFiles({
      filePaths: [protectedFile, openFile],
      query: 'foo',
      replacement: 'bar',
    });
    expect(batchRes.updatedFiles).toBe(1);
    expect(batchRes.skippedFiles).toBe(1);
    expect(fs.readFileSync(protectedFile, 'utf8')).toContain('foo');
    expect(fs.readFileSync(openFile, 'utf8')).toContain('bar');
  });

  it('skips protected paths, resets staged git edits, and restores >512KB files via temp backup on rollback/redo', async () => {
    const dataDir = mkTmpDir('agy-v50-rb-data-');
    const repoDir = mkTmpDir('agy-v50-rb-repo-');
    gitCmd(repoDir, ['init', '-b', 'main']);

    const lockedFile = path.join(repoDir, 'locked.ts');
    const stagedFile = path.join(repoDir, 'staged.ts');
    const bigFile = path.join(repoDir, 'big.txt');
    fs.writeFileSync(lockedFile, 'export const locked = 1;\n', 'utf8');
    fs.writeFileSync(stagedFile, 'export const staged = 1;\n', 'utf8');
    fs.writeFileSync(bigFile, 'BASE_BIG\n', 'utf8');
    gitCmd(repoDir, ['add', '.']);
    gitCmd(repoDir, ['commit', '-m', 'init']);

    fs.writeFileSync(lockedFile, 'export const locked = 2;\n', 'utf8');
    fs.writeFileSync(stagedFile, 'export const staged = 2;\n', 'utf8');
    gitCmd(repoDir, ['add', 'staged.ts']);
    const bigContent = 'A'.repeat(600 * 1024);
    fs.writeFileSync(bigFile, bigContent, 'utf8');

    const { state, callTool } = createToolHarness(dataDir, repoDir);
    state.toggleProtectedPath(lockedFile);

    const rb = await callTool<{
      restored: string[];
      skipped?: Array<{ absPath: string; reason: string }>;
      redoToken?: string;
    }>('agy_agent_rollback_turn', {
      absPaths: [lockedFile, stagedFile, bigFile],
    });

    expect(rb.skipped?.some((s) => s.absPath.endsWith('/locked.ts') && s.reason.includes('Scope Lock'))).toBe(true);
    expect(fs.readFileSync(lockedFile, 'utf8')).toContain('locked = 2');
    expect(rb.restored.some((p) => p.endsWith('/staged.ts'))).toBe(true);
    expect(rb.restored.some((p) => p.endsWith('/big.txt'))).toBe(true);
    expect(fs.readFileSync(stagedFile, 'utf8')).toContain('staged = 1');
    expect(gitCmd(repoDir, ['status', '--porcelain', 'staged.ts'])).toBe('');
    expect(fs.readFileSync(bigFile, 'utf8')).toBe('BASE_BIG\n');
    expect(rb.redoToken).toBeTruthy();

    const redo = await callTool<{ restored: string[] }>('agy_agent_redo_turn', {
      redoToken: rb.redoToken,
    });
    expect(redo.restored.some((p) => p.endsWith('/big.txt'))).toBe(true);
    expect(fs.readFileSync(bigFile, 'utf8').length).toBe(bigContent.length);
  });
});

describe('v5.0 Batch 1 [P1-1] post-tool-hook sliding 45s inactivity gap', () => {
  it('groups edits within 45s into the same turnId and splits after >45s inactivity', () => {
    const dataDir = mkTmpDir('agy-v50-hook-');
    const hookScript = path.join(ROOT_DIR, 'scripts/post-tool-hook.mjs');
    const logPath = path.join(dataDir, 'agent-activity.jsonl');

    const recentTs = Date.now() - 20_000;
    fs.writeFileSync(
      logPath,
      `${JSON.stringify({ ts: recentTs, turnId: 'turn_recent_1', action: 'edit', absPath: '/tmp/a.ts' })}\n`,
      'utf8',
    );
    execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolName: 'write_to_file', toolInput: { TargetFile: '/tmp/b.ts' } }),
      env: { ...process.env, PLUGIN_DATA: dataDir },
    });
    const lines1 = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { turnId: string });
    expect(lines1).toHaveLength(2);
    expect(lines1[1].turnId).toBe('turn_recent_1');

    const staleTs = Date.now() - 60_000;
    fs.writeFileSync(
      logPath,
      `${JSON.stringify({ ts: staleTs, turnId: 'turn_old_1', action: 'edit', absPath: '/tmp/a.ts' })}\n`,
      'utf8',
    );
    execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolName: 'write_to_file', toolInput: { TargetFile: '/tmp/c.ts' } }),
      env: { ...process.env, PLUGIN_DATA: dataDir },
    });
    const lines2 = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { turnId: string });
    expect(lines2).toHaveLength(2);
    expect(lines2[1].turnId).not.toBe('turn_old_1');
  });
});

describe('v5.0 Batch 1 [P1-2] Git rename --follow & Merge Commit diff', () => {
  it('resolves renamed file old path in smartFallback/getCommitFileDiff and handles merge commits', async () => {
    const dataDir = mkTmpDir('agy-v50-git-data-');
    const repoDir = mkTmpDir('agy-v50-git-repo-');
    gitCmd(repoDir, ['init', '-b', 'main']);

    fs.writeFileSync(path.join(repoDir, 'old.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n', 'utf8');
    gitCmd(repoDir, ['add', 'old.ts']);
    gitCmd(repoDir, ['commit', '-m', 'init old.ts']);

    gitCmd(repoDir, ['mv', 'old.ts', 'renamed.ts']);
    fs.writeFileSync(path.join(repoDir, 'renamed.ts'), 'export const a = 1;\nexport const b = 20;\nexport const c = 3;\n', 'utf8');
    gitCmd(repoDir, ['add', 'renamed.ts']);
    gitCmd(repoDir, ['commit', '-m', 'rename old to renamed']);

    const state = new StateStore(dataDir);
    state.addOrActivateProject(repoDir);
    const git = new GitEngine(state, new RepoWriteQueue());

    const renameDiff = await git.getFileDiff({
      repoPath: repoDir,
      relPath: 'renamed.ts',
      mode: 'working',
      smartFallback: true,
    });
    expect(renameDiff.diffSource).toBe('commit');
    expect(renameDiff.baseContent).toContain('b = 2;');
    expect(renameDiff.modifiedContent).toContain('b = 20;');
    expect(renameDiff.hunks.length).toBeGreaterThan(0);

    gitCmd(repoDir, ['checkout', '-b', 'feat']);
    fs.writeFileSync(path.join(repoDir, 'renamed.ts'), 'export const a = 1;\nexport const b = 20;\nexport const c = 30;\n', 'utf8');
    gitCmd(repoDir, ['add', 'renamed.ts']);
    gitCmd(repoDir, ['commit', '-m', 'feat: update c']);
    gitCmd(repoDir, ['checkout', 'main']);
    gitCmd(repoDir, ['merge', '--no-ff', 'feat', '-m', 'merge feat']);
    const mergeHash = gitCmd(repoDir, ['rev-parse', 'HEAD']);

    const mergeDiff = await git.getCommitFileDiff(repoDir, mergeHash, 'renamed.ts');
    expect(mergeDiff.baseContent).toContain('c = 3;');
    expect(mergeDiff.modifiedContent).toContain('c = 30;');
    expect(mergeDiff.hunks.length).toBeGreaterThan(0);
  });
});

describe('v5.0 Batch 1 [P1-3] replaceSingleInFile returns lineDelta for multi-line replacements', () => {
  it('returns positive and zero lineDelta accurately', () => {
    const dataDir = mkTmpDir('agy-v50-delta-data-');
    const repoDir = mkTmpDir('agy-v50-delta-repo-');
    const target = path.join(repoDir, 'lines.txt');
    fs.writeFileSync(target, 'alpha\nbeta\ngamma\n', 'utf8');

    const { fsEngine } = createToolHarness(dataDir, repoDir);

    const r1 = fsEngine.replaceSingleInFile({
      absPath: target,
      line: 1,
      column: 1,
      matchLength: 5,
      replacement: 'a1\na2\na3',
    });
    expect(r1.updated).toBe(true);
    expect(r1.lineDelta).toBe(2);

    const r2 = fsEngine.replaceSingleInFile({
      absPath: target,
      line: 4,
      column: 1,
      matchLength: 4,
      replacement: 'BETA',
    });
    expect(r2.updated).toBe(true);
    expect(r2.lineDelta).toBe(0);
  });
});

describe('v5.0 Batch 1 [P0-4, P1-4, P1-5, P1-6] structural & security contract regressions', () => {
  it('enforces WebPreviewTab ev.source validation and disables Click-to-Code outside Sidecar mode', () => {
    const src = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/components/WebPreviewTab.tsx'), 'utf8');
    expect(src).toContain('ev.source !== iframeRef.current?.contentWindow');
    expect(src).toContain('disabled={!isSidecar}');
    expect(src).toContain('if (!isSidecar) return;');
  });

  it('keys CodeEditor view state by paneId:absPath with 80-entry LRU cap and passes paneId from App.tsx', () => {
    const ceSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/components/CodeEditor.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/App.tsx'), 'utf8');
    expect(ceSrc).toContain('MAX_EDITOR_VIEW_STATES = 80');
    expect(ceSrc).toContain("paneId?: 'primary' | 'secondary'");
    expect(ceSrc).toContain('`${paneId}:${absPath}`');
    expect(appSrc).toContain('paneId={pane}');
  });

  it('enforces 16MB body limit + error handler on standalone /api/tool and pollSidecarEvents triggering lock', () => {
    const scSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/server/sidecar.ts'), 'utf8');
    expect(scSrc).toContain('16 * 1024 * 1024');
    expect(scSrc).toContain('res.writeHead(413');
    expect(scSrc).toContain("req.on('error'");
    expect(scSrc).toContain('let triggering = false;');
  });
});
