import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitEngine } from '../packages/server/git-engine.js';
import { RepoWriteQueue } from '../packages/server/queue.js';
import { StateStore } from '../packages/server/state.js';
import {
  clearCrossDragSession,
  getActiveCrossDragEntries,
  isLeftEdgeDropOut,
  setCrossWindowFileDrag,
  subscribeCrossDrag,
} from '../packages/web/src/utils/crossDrag.js';
import { AgyBridge } from '../packages/web/src/api.js';
import { resolveAiFileGitState } from '../packages/web/src/components/AiActivityPanel.js';
import { filterLastTurnAiItems } from '../packages/web/src/components/MultiBufferDiff.js';
import { inlineCommentsStore } from '../packages/web/src/utils/inlineComments.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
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

afterEach(() => {
  clearCrossDragSession();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v4.3 smartFallback Git Diff for staged and committed AI edits', () => {
  it('falls back to staged diff and then committed diff instead of showing identical sides', async () => {
    const dataDir = mkTmpDir('agy-v43-data-');
    const repoDir = mkTmpDir('agy-v43-repo-');
    gitCmd(repoDir, ['init', '-b', 'main']);

    const targetFile = path.join(repoDir, 'demo.ts');
    fs.writeFileSync(targetFile, 'export const version = 1;\n', 'utf8');
    gitCmd(repoDir, ['add', 'demo.ts']);
    gitCmd(repoDir, ['commit', '-m', 'chore: initial version']);

    const state = new StateStore(dataDir);
    state.addOrActivateProject(repoDir);
    const git = new GitEngine(state, new RepoWriteQueue());

    // 1) Staged only (worktree == index, HEAD != index)
    fs.writeFileSync(targetFile, 'export const version = 2;\nexport const staged = true;\n', 'utf8');
    gitCmd(repoDir, ['add', 'demo.ts']);

    const stagedFallback = await git.getFileDiff({
      repoPath: repoDir,
      relPath: 'demo.ts',
      mode: 'working',
      smartFallback: true,
    });
    expect(stagedFallback.diffSource).toBe('staged');
    expect(stagedFallback.hunks.length).toBeGreaterThan(0);
    expect(stagedFallback.baseContent).toContain('version = 1');
    expect(stagedFallback.modifiedContent).toContain('version = 2');

    // 2) Committed (worktree == index == HEAD)
    const activityTs = Date.now();
    gitCmd(repoDir, ['commit', '-m', 'feat: bump version to 2']);

    // Without smartFallback -> working diff is empty (identical sides)
    const plainWorking = await git.getFileDiff({
      repoPath: repoDir,
      relPath: 'demo.ts',
      mode: 'working',
    });
    expect(plainWorking.hunks.length).toBe(0);
    expect(plainWorking.baseContent).toBe(plainWorking.modifiedContent);

    // With smartFallback -> automatically shows commit~1 -> commit real diff!
    const commitFallback = await git.getFileDiff({
      repoPath: repoDir,
      relPath: 'demo.ts',
      mode: 'working',
      smartFallback: true,
      activityTs,
    });
    expect(commitFallback.diffSource).toBe('commit');
    expect(commitFallback.resolvedCommitHash).toMatch(/^[0-9a-f]{7,40}$/);
    expect(commitFallback.resolvedCommitMessage).toBe('feat: bump version to 2');
    expect(commitFallback.hunks.length).toBeGreaterThan(0);
    expect(commitFallback.baseContent).toContain('version = 1');
    expect(commitFallback.modifiedContent).toContain('version = 2');
    expect(commitFallback.editable).toBe(false);
  });
});

describe('v4.3 magnetic left-edge drag-to-chat session (crossDrag.ts)', () => {
  it('tracks active drag entries for magnetic dock and detects left-edge drop-out cleanly', () => {
    const snapshots: number[] = [];
    const unsub = subscribeCrossDrag((entries) => snapshots.push(entries.length));
    const dt = { setData() {} } as unknown as DataTransfer;

    setCrossWindowFileDrag(dt, [
      { absPath: '/Users/dev/app/src/App.tsx', label: 'App.tsx' },
      { absPath: '/Users/dev/app/src/utils', label: 'utils', isDir: true },
    ]);
    expect(getActiveCrossDragEntries()).toHaveLength(2);
    expect(getActiveCrossDragEntries()[1].isDir).toBe(true);
    expect(snapshots).toEqual([2]);

    // Left-edge unconsumed drop -> triggers native sidecar attachment
    expect(isLeftEdgeDropOut({ clientX: -12, dataTransfer: { dropEffect: 'none' } })).toBe(true);
    expect(isLeftEdgeDropOut({ clientX: 8, dataTransfer: { dropEffect: 'none' } })).toBe(true);
    // Consumed by internal target or far from left edge -> does NOT trigger
    expect(isLeftEdgeDropOut({ clientX: 4, dataTransfer: { dropEffect: 'move' } })).toBe(false);
    expect(isLeftEdgeDropOut({ clientX: 240, dataTransfer: { dropEffect: 'none' } })).toBe(false);

    clearCrossDragSession();
    expect(getActiveCrossDragEntries()).toHaveLength(0);
    expect(snapshots).toEqual([2, 0]);
    unsub();
  });
});

describe('v4.3 AI panel Git sync state, turn clustering & visual restraint checks', () => {
  it('classifies uncommitted, staged, committed, and non-git AI files accurately', () => {
    const snapshot = {
      projectId: 'p1',
      rev: 'r1',
      repos: [
        {
          repo: { path: '/repo', name: 'repo', color: '#4aa8ff', branch: 'main', ahead: 0, behind: 0 },
          changes: [{ absPath: '/repo/a.ts' }],
          staged: [{ absPath: '/repo/b.ts' }],
          conflicts: [],
        },
      ],
    } as unknown as Parameters<typeof resolveAiFileGitState>[1];

    expect(resolveAiFileGitState('/repo/a.ts', snapshot)).toBe('uncommitted');
    expect(resolveAiFileGitState('/repo/b.ts', snapshot)).toBe('staged');
    expect(resolveAiFileGitState('/repo/c.ts', snapshot)).toBe('committed');
    expect(resolveAiFileGitState('/other/d.ts', snapshot)).toBe('non-git');
  });

  it('uses a widened 90s turn window in post-tool-hook and respects explicit turnId grouping', () => {
    const hookSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts/post-tool-hook.mjs'), 'utf8');
    expect(hookSrc).toContain('TURN_INACTIVITY_GAP_MS = 45_000');

    const now = Date.now();
    const items = [
      { absPath: '/repo/a.ts', action: 'edit' as const, ts: now, turnId: 't2' },
      { absPath: '/repo/b.ts', action: 'edit' as const, ts: now - 45_000, turnId: 't2' },
      { absPath: '/repo/c.ts', action: 'edit' as const, ts: now - 400_000, turnId: 't1' },
    ];
    const clustered = filterLastTurnAiItems(items);
    expect(clustered.map((x) => x.absPath)).toEqual(['/repo/a.ts', '/repo/b.ts']);
  });

  it('removes duplicate top ai-review-bar and wires magnetic drag-to-chat dock cleanly', () => {
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/App.tsx'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/styles.css'), 'utf8');
    expect(appSrc).not.toContain('class="ai-review-bar"');
    expect(appSrc).toContain('drag-to-chat-dock');
    expect(cssSrc).toContain('.drag-to-chat-dock');
    expect(cssSrc).not.toContain('linear-gradient(180deg, #1b90ff 0%, #007aff 100%)');
    expect(cssSrc).not.toContain('linear-gradient(180deg, #30c858 0%, #248a3d 100%)');
  });
});

describe('v4.3.1 Sidecar addArtifactComment URI contract & repeat-attach regression', () => {
  type ArtifactCommentPayload = {
    id: string;
    uri: string;
    comment: string;
    selection?: string;
    pageTitle?: string;
  };

  async function withMockSidecarWindow(
    fn: (ctx: {
      bridge: AgyBridge;
      added: ArtifactCommentPayload[];
      replaced: ArtifactCommentPayload[];
      removed: string[];
      callOrder: string[];
    }) => Promise<void>,
  ): Promise<void> {
    const added: ArtifactCommentPayload[] = [];
    const replaced: ArtifactCommentPayload[] = [];
    const removed: string[] = [];
    const callOrder: string[] = [];

    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window: unknown }).window = {
      __AGY_SIDECAR_MODE__: true,
      sidecar: {
        ui: {
          addArtifactComment: async (payload: ArtifactCommentPayload) => {
            added.push(payload);
            callOrder.push(`add:${payload.id}`);
          },
          replaceArtifactComment: async (payload: ArtifactCommentPayload) => {
            replaced.push(payload);
            callOrder.push(`replace:${payload.id}`);
          },
          removeArtifactComment: async (id: string) => {
            removed.push(id);
            callOrder.push(`remove:${id}`);
          },
        },
      },
    };

    const testBridge = new AgyBridge();
    (testBridge as unknown as { mode: string }).mode = 'sidecar';

    try {
      await fn({ bridge: testBridge, added, replaced, removed, callOrder });
    } finally {
      inlineCommentsStore.clear();
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = prevWindow;
      }
    }
  }

  it('forces agy-studio://context/ URI, AGY Studio pageTitle, and rejects file:// URI in attachContextPill', async () => {
    await withMockSidecarWindow(async ({ bridge, added }) => {
      const st1 = await bridge.attachContextPill('a.ts', 'Referenced File: /Users/dev/a.ts');
      expect(st1).toBe('attached');
      expect(added).toHaveLength(1);
      expect(added[0].uri.startsWith('agy-studio://context/')).toBe(true);
      expect(added[0].uri.startsWith('file://')).toBe(false);
      expect(added[0].pageTitle).toBe('AGY Studio');
      expect(added[0].selection).toBe('a.ts');
      expect(added[0].comment).toContain('/Users/dev/a.ts');

      const st2 = await bridge.attachContextPill('b.ts', 'Referenced File: /Users/dev/b.ts', {
        uri: 'file:///Users/dev/b.ts',
      });
      expect(st2).toBe('attached');
      expect(added).toHaveLength(2);
      expect(added[1].uri.startsWith('agy-studio://context/')).toBe(true);
      expect(added[1].uri.startsWith('file://')).toBe(false);
      expect(added[1].pageTitle).toBe('AGY Studio');
      expect(added[1].selection).toBe('b.ts');
      expect(added[1].comment).toContain('/Users/dev/b.ts');
    });
  });

  it('generates a fresh id and removes the previous id when attaching the same label twice', async () => {
    await withMockSidecarWindow(async ({ bridge, added, removed, callOrder }) => {
      await bridge.attachContextPill('App.tsx', 'Referenced File: /repo/App.tsx');
      await bridge.attachContextPill('App.tsx', 'Referenced File: /repo/App.tsx');

      expect(added).toHaveLength(2);
      expect(added[1].id).not.toBe(added[0].id);
      expect(removed).toEqual([added[0].id]);
      expect(callOrder).toEqual([
        `add:${added[0].id}`,
        `remove:${added[0].id}`,
        `add:${added[1].id}`,
      ]);
    });
  });

  it('uses agy-studio://comment/ URI and AGY Studio pageTitle for addInlineReviewComment and replaceInlineReviewComment', async () => {
    await withMockSidecarWindow(async ({ bridge, added, replaced }) => {
      const { comment, status } = await bridge.addInlineReviewComment({
        absPath: '/repo/src/App.tsx',
        relPath: 'src/App.tsx',
        startLine: 10,
        endLine: 20,
        selectionText: 'const x = 1;',
        comment: '请补充空值保护',
      });
      expect(status).toBe('attached');
      expect(added).toHaveLength(1);
      expect(added[0].uri.startsWith('agy-studio://comment/')).toBe(true);
      expect(added[0].uri.startsWith('file://')).toBe(false);
      expect(added[0].pageTitle).toBe('AGY Studio');
      expect(added[0].selection).toBe('src/App.tsx#L10-20');
      expect(added[0].comment).toContain('src/App.tsx#L10-20');
      expect(added[0].comment).toContain('/repo/src/App.tsx');
      expect(added[0].comment).toContain('请补充空值保护');

      const repStatus = await bridge.replaceInlineReviewComment(comment.id, '改用 optional chaining');
      expect(repStatus).toBe('attached');
      expect(replaced).toHaveLength(1);
      expect(replaced[0].uri.startsWith('agy-studio://comment/')).toBe(true);
      expect(replaced[0].uri.startsWith('file://')).toBe(false);
      expect(replaced[0].pageTitle).toBe('AGY Studio');
      expect(replaced[0].selection).toBe('src/App.tsx#L10-20');
      expect(replaced[0].comment).toContain('改用 optional chaining');
    });
  });

  it('ensures App.tsx handleAttachPath and handleAttachEntriesToChat no longer pass toFileUri to attachContextPill', () => {
    const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/App.tsx'), 'utf8');
    const startIdx = appSrc.indexOf('const handleAttachPath =');
    const endIdx = appSrc.indexOf('attachEntriesRef.current = handleAttachEntriesToChat;');
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const block = appSrc.slice(startIdx, endIdx);
    expect(block).toContain('bridge.attachContextPill(pillLabel, text)');
    expect(block).not.toContain('toFileUri');
  });
});
