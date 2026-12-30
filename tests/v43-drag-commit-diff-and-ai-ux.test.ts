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
import { resolveAiFileGitState } from '../packages/web/src/components/AiActivityPanel.js';
import { filterLastTurnAiItems } from '../packages/web/src/components/MultiBufferDiff.js';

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
    expect(hookSrc).toContain('TURN_WINDOW_MS = 90_000');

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
