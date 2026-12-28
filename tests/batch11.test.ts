import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentActivityItem, ProjectTabConfig } from '../packages/shared/types.js';
import { FsEngine } from '../packages/server/fs-engine.js';
import { GitEngine, buildLineSelectionPatch } from '../packages/server/git-engine.js';
import { HistoryEngine } from '../packages/server/history-engine.js';
import { RepoWriteQueue } from '../packages/server/queue.js';
import { rollbackAgentTurnFiles } from '../packages/server/register-tools.js';
import type { StateStore } from '../packages/server/state.js';
import { filterLastTurnAiItems } from '../packages/web/src/components/MultiBufferDiff.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createMockStateStore(roots: string[]): { store: StateStore; project: ProjectTabConfig } {
  const realRoots = roots.map((r) => fs.realpathSync(r));
  const project: ProjectTabConfig = {
    id: 'proj_batch11',
    name: 'Batch11Test',
    roots: realRoots,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  const store = {
    getState: () => ({
      projects: [project],
      activeProjectId: project.id,
      settings: {},
    }),
    getAllowedRoots: () => realRoots,
    getAllAllowedRoots: () => realRoots,
    getProject: (id: string) => (id === project.id ? project : undefined),
    getProjectById: (id: string) => (id === project.id ? project : undefined),
    getDraft: () => undefined,
    clearDraft: () => {},
    clearDraftsUnder: () => {},
    saveDraft: () => {},
  } as unknown as StateStore;
  return { store, project };
}

function initTempGitRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-b11-repo-')));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@agy.local']);
  git(dir, ['config', 'user.name', 'AGY Test']);
  return dir;
}

describe('Batch 11: buildLineSelectionPatch (pure unit tests)', () => {
  const sampleDiff = [
    'diff --git a/demo.txt b/demo.txt',
    'index 1111111..2222222 100644',
    '--- a/demo.txt',
    '+++ b/demo.txt',
    '@@ -1,5 +1,6 @@',
    ' line1',
    '-old2',
    '+new2a',
    '+new2b',
    ' line3',
    '-old4',
    ' line5',
    '',
  ].join('\n');

  it('returns null when no lines are selected', () => {
    expect(buildLineSelectionPatch(sampleDiff, { action: 'stage', selectedNewLines: [], selectedOldLines: [] })).toBeNull();
  });

  it('stages only selected + line while dropping unselected + lines and converting unselected - lines to context', () => {
    const patch = buildLineSelectionPatch(sampleDiff, {
      action: 'stage',
      selectedNewLines: [2], // +new2a only
      selectedOldLines: [],
    });
    expect(patch).not.toBeNull();
    expect(patch).toContain('+new2a');
    expect(patch).not.toContain('+new2b');
    // Unselected deletions must become context lines in forward stage patch
    expect(patch).toContain(' old2');
    expect(patch).toContain(' old4');
    expect(patch).not.toContain('\n-old2');
    expect(patch).not.toContain('\n-old4');
  });

  it('stages only selected - line while preserving other - lines as context', () => {
    const patch = buildLineSelectionPatch(sampleDiff, {
      action: 'stage',
      selectedOldLines: [4], // -old4 only
      selectedNewLines: [],
    });
    expect(patch).not.toBeNull();
    expect(patch).toContain('\n-old4');
    expect(patch).toContain('\n old2');
    expect(patch).not.toContain('+new2a');
    expect(patch).not.toContain('+new2b');
  });

  it('builds reverse patch for revert/unstage (unselected + becomes context, unselected - dropped)', () => {
    const patch = buildLineSelectionPatch(sampleDiff, {
      action: 'revert',
      selectedNewLines: [3], // revert +new2b only
      selectedOldLines: [],
    });
    expect(patch).not.toBeNull();
    expect(patch).toContain('+new2b');
    expect(patch).toContain(' new2a');
    expect(patch).not.toContain('-old2');
    expect(patch).not.toContain('-old4');
  });

  it('targets a specific hunkIndex when multiple hunks exist', () => {
    const multiHunk = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,3 @@',
      ' a1',
      '+add1',
      ' a2',
      '@@ -10,2 +11,3 @@',
      ' b1',
      '+add2',
      ' b2',
      '',
    ].join('\n');
    const patch = buildLineSelectionPatch(multiHunk, {
      action: 'stage',
      hunkIndex: 1,
      selectedNewLines: [2, 12],
    });
    expect(patch).not.toBeNull();
    expect(patch).toContain('+add2');
    expect(patch).not.toContain('+add1');
  });

  it('preserves no-newline-at-end-of-file marker when adjacent to included line', () => {
    const noEolDiff = [
      'diff --git a/x.txt b/x.txt',
      '--- a/x.txt',
      '+++ b/x.txt',
      '@@ -1,2 +1,3 @@',
      ' a',
      '+b',
      ' c',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    const patch = buildLineSelectionPatch(noEolDiff, {
      action: 'stage',
      selectedNewLines: [2],
    });
    expect(patch).not.toBeNull();
    expect(patch).toContain('\\ No newline at end of file');
  });
});

describe('Batch 11: GitEngine applyLineAction, getReflog, resetToRef', () => {
  let repoDir: string;
  let gitEngine: GitEngine;

  beforeEach(() => {
    repoDir = initTempGitRepo();
    const { store } = createMockStateStore([repoDir]);
    gitEngine = new GitEngine(store, new RepoWriteQueue());
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('partially stages, partially unstages, and partially reverts selected lines in a real Git repo', async () => {
    const file = path.join(repoDir, 'app.ts');
    fs.writeFileSync(file, 'line1\nline2\nline3\nline4\n', 'utf8');
    git(repoDir, ['add', 'app.ts']);
    git(repoDir, ['commit', '-m', 'init']);

    // Add two lines in working tree
    fs.writeFileSync(file, 'line1\naddedA\naddedB\nline2\nline3\nline4\n', 'utf8');

    // 1) Partial stage: stage only line 2 (addedA)
    const stageRes = await gitEngine.applyLineAction({
      repoPath: repoDir,
      relPath: 'app.ts',
      action: 'stage',
      selectedNewLines: [2],
    });
    expect(stageRes.ok).toBe(true);

    const stagedDiff = git(repoDir, ['diff', '--cached']);
    expect(stagedDiff).toContain('+addedA');
    expect(stagedDiff).not.toContain('+addedB');

    const workingDiff = git(repoDir, ['diff']);
    expect(workingDiff).toContain('+addedB');
    expect(workingDiff).not.toContain('+addedA');

    // 2) Partial unstage: unstage line 2 (addedA)
    const unstageRes = await gitEngine.applyLineAction({
      repoPath: repoDir,
      relPath: 'app.ts',
      action: 'unstage',
      selectedNewLines: [2],
    });
    expect(unstageRes.ok).toBe(true);
    expect(git(repoDir, ['diff', '--cached'])).toBe('');

    // 3) Partial revert: revert only line 3 (addedB) in working tree, keeping addedA
    const revertRes = await gitEngine.applyLineAction({
      repoPath: repoDir,
      relPath: 'app.ts',
      action: 'revert',
      selectedNewLines: [3],
    });
    expect(revertRes.ok).toBe(true);
    const contentAfterRevert = fs.readFileSync(file, 'utf8');
    expect(contentAfterRevert).toContain('addedA');
    expect(contentAfterRevert).not.toContain('addedB');
  });

  it('lists reflog entries and resets safely with soft/mixed/hard while rejecting unsafe refs', async () => {
    const file = path.join(repoDir, 'notes.txt');
    fs.writeFileSync(file, 'v1\n', 'utf8');
    git(repoDir, ['add', 'notes.txt']);
    git(repoDir, ['commit', '-m', 'first commit']);
    const firstHash = git(repoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(file, 'v2\n', 'utf8');
    git(repoDir, ['add', 'notes.txt']);
    git(repoDir, ['commit', '-m', 'second commit']);
    const secondHash = git(repoDir, ['rev-parse', 'HEAD']);

    const entries = await gitEngine.getReflog(repoDir, 10);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0].hash).toBe(secondHash);
    expect(entries[0].selector).toBe('HEAD@{0}');
    expect(entries[0].action).toBe('commit');
    expect(entries[1].hash).toBe(firstHash);

    // Security: reject flag injection and @{ selector
    await expect(gitEngine.resetToRef(repoDir, '--hard', 'soft')).rejects.toThrow();
    await expect(gitEngine.resetToRef(repoDir, 'HEAD@{1}', 'soft')).rejects.toThrow();

    // Soft reset to firstHash keeps v2 staged
    const softRes = await gitEngine.resetToRef(repoDir, firstHash, 'soft');
    expect(softRes.ok).toBe(true);
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(firstHash);
    expect(fs.readFileSync(file, 'utf8')).toBe('v2\n');
    expect(git(repoDir, ['diff', '--cached'])).toContain('+v2');

    // Hard reset back to secondHash restores HEAD and clean working tree
    const hardRes = await gitEngine.resetToRef(repoDir, secondHash, 'hard');
    expect(hardRes.ok).toBe(true);
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(secondHash);
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
  });
});

describe('Batch 11: rollbackAgentTurnFiles & filterLastTurnAiItems', () => {
  let repoDir: string;
  let nonGitDir: string;
  let dataDir: string;
  let trashDir: string;

  beforeEach(() => {
    repoDir = initTempGitRepo();
    nonGitDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-b11-nongit-')));
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-b11-data-')));
    trashDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-b11-trash-')));
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(trashDir, { recursive: true, force: true });
  });

  it('rolls back Git tracked edits, moves untracked created files to trashDir, and restores non-Git files from local history', async () => {
    const { store, project } = createMockStateStore([repoDir, nonGitDir]);
    const queue = new RepoWriteQueue();
    const history = new HistoryEngine(dataDir);
    const fsEngine = new FsEngine(store, history);

    // 1) Tracked Git file modified by AI
    const trackedFile = path.join(repoDir, 'tracked.ts');
    fs.writeFileSync(trackedFile, 'export const v = 1;\n', 'utf8');
    git(repoDir, ['add', 'tracked.ts']);
    git(repoDir, ['commit', '-m', 'add tracked']);
    fs.writeFileSync(trackedFile, 'export const v = 2;\n', 'utf8');

    // 2) Untracked new file created by AI
    const createdFile = path.join(repoDir, 'created.ts');
    fs.writeFileSync(createdFile, 'export const fresh = true;\n', 'utf8');

    // 3) Non-Git file with prior history snapshot
    const nonGitFile = path.join(nonGitDir, 'memo.txt');
    fs.writeFileSync(nonGitFile, 'before ai\n', 'utf8');
    history.saveSnapshot(nonGitFile, 'before ai\n');
    const aiEditTs = Date.now() + 50;
    fs.writeFileSync(nonGitFile, 'after ai\n', 'utf8');

    const res = await rollbackAgentTurnFiles(
      { state: store, queue, fs: fsEngine, history },
      {
        projectId: project.id,
        files: [
          { absPath: trackedFile, action: 'edit', ts: aiEditTs },
          { absPath: createdFile, action: 'create', ts: aiEditTs },
          { absPath: nonGitFile, action: 'edit', ts: aiEditTs },
        ],
        trashDir,
      },
    );

    expect(res.ok).toBe(true);
    expect(res.skipped).toHaveLength(0);
    expect(res.restored).toEqual(expect.arrayContaining([trackedFile, createdFile, nonGitFile]));

    // Tracked file restored to HEAD & pre-rollback backup recorded
    expect(fs.readFileSync(trackedFile, 'utf8')).toBe('export const v = 1;\n');
    expect(history.list(trackedFile).length).toBeGreaterThanOrEqual(1);

    // Created untracked file moved to trashDir (not unlinked silently)
    expect(fs.existsSync(createdFile)).toBe(false);
    expect(fs.readdirSync(trashDir).some((n) => n.startsWith('created.ts'))).toBe(true);

    // Non-Git file restored from history snapshot
    expect(fs.readFileSync(nonGitFile, 'utf8')).toBe('before ai\n');
  });

  it('filterLastTurnAiItems groups by turnId or 30s fallback window and ignores read actions', () => {
    const withTurnId: AgentActivityItem[] = [
      { absPath: '/a.ts', action: 'edit', ts: 1000, turnId: 'turn-1' },
      { absPath: '/b.ts', action: 'edit', ts: 2000, turnId: 'turn-2' },
      { absPath: '/c.ts', action: 'create', ts: 2100, turnId: 'turn-2' },
      { absPath: '/d.ts', action: 'read', ts: 2200, turnId: 'turn-2' },
    ];
    const filtered1 = filterLastTurnAiItems(withTurnId);
    expect(filtered1.map((x) => x.absPath).sort()).toEqual(['/b.ts', '/c.ts']);

    const withoutTurnId: AgentActivityItem[] = [
      { absPath: '/old.ts', action: 'edit', ts: 10_000 },
      { absPath: '/recent1.ts', action: 'edit', ts: 50_000 },
      { absPath: '/recent2.ts', action: 'create', ts: 65_000 },
    ];
    const filtered2 = filterLastTurnAiItems(withoutTurnId);
    expect(filtered2.map((x) => x.absPath).sort()).toEqual(['/recent1.ts', '/recent2.ts']);
  });
});
