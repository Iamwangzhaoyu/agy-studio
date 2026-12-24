import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitEngine, parseConflictBlocks } from '../packages/server/git-engine';
import { RepoWriteQueue } from '../packages/server/queue';
import { StateStore } from '../packages/server/state';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test Bot']);
  git(dir, ['config', 'user.email', 'test@example.com']);
}

describe('GitEngine multi-repo integration', () => {
  let tmpDir: string;
  let dataDir: string;
  let workspaceDir: string;
  let frontendDir: string;
  let backendDir: string;
  let state: StateStore;
  let engine: GitEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-int-'));
    dataDir = path.join(tmpDir, 'data');
    workspaceDir = path.join(tmpDir, 'qa-platform');
    frontendDir = path.join(workspaceDir, 'qa-platform-frontend');
    backendDir = path.join(workspaceDir, 'qa-platform-backend');

    initRepo(frontendDir);
    fs.writeFileSync(
      path.join(frontendDir, 'App.vue'),
      ['<template>', '  <div>line1</div>', '  <div>line2</div>', '  <div>line3</div>', '  <div>line4</div>', '  <div>line5</div>', '  <div>line6</div>', '  <div>line7</div>', '  <div>line8</div>', '  <div>line9</div>', '  <div>line10</div>', '</template>', ''].join('\n'),
    );
    git(frontendDir, ['add', '.']);
    git(frontendDir, ['commit', '-m', 'init frontend']);

    initRepo(backendDir);
    fs.writeFileSync(path.join(backendDir, 'main.py'), 'def hello():\n    return "hi"\n');
    git(backendDir, ['add', '.']);
    git(backendDir, ['commit', '-m', 'init backend']);

    state = new StateStore(dataDir);
    state.addOrActivateProject(workspaceDir);
    engine = new GitEngine(state, new RepoWriteQueue());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('discovers flat multi-repo parent folder and computes statuses', async () => {
    fs.writeFileSync(path.join(frontendDir, 'new.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(backendDir, 'main.py'), 'def hello():\n    return "updated"\n');

    const proj = state.getState().projects[0];
    const snap = await engine.getProjectSnapshot(proj);

    expect(snap.repos.length).toBe(2);
    const fe = snap.repos.find((r) => r.repo.name === 'qa-platform-frontend')!;
    const be = snap.repos.find((r) => r.repo.name === 'qa-platform-backend')!;

    expect(fe.repo.branch).toBe('main');
    expect(fe.changes.some((c) => c.relPath === 'new.ts' && c.untracked)).toBe(true);
    expect(be.changes.some((c) => c.relPath === 'main.py' && c.worktreeStatus === 'M')).toBe(true);
  });

  it('supports hunk-level staging and unstaging', async () => {
    const file = path.join(frontendDir, 'App.vue');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines[1] = '  <div>line1-edited</div>';
    lines[10] = '  <div>line10-edited</div>';
    fs.writeFileSync(file, lines.join('\n'));

    const diff = await engine.getFileDiff({
      repoPath: frontendDir,
      relPath: 'App.vue',
      mode: 'working',
    });
    expect(diff.hunks.length).toBe(2);

    // Stage only hunk #0
    const res = await engine.applyHunkAction({
      repoPath: frontendDir,
      relPath: 'App.vue',
      hunkIndex: 0,
      action: 'stage',
    });
    expect(res.ok).toBe(true);

    const stagedDiff = await engine.getFileDiff({
      repoPath: frontendDir,
      relPath: 'App.vue',
      mode: 'staged',
    });
    expect(stagedDiff.hunks.length).toBe(1);
    expect(stagedDiff.modifiedContent).toContain('line1-edited');
    expect(stagedDiff.modifiedContent).not.toContain('line10-edited');
  });

  it('supports commit, amend, undo last commit, and branch compare', async () => {
    await engine.checkoutBranch({ repoPath: backendDir, branch: 'feat/test', create: true });
    fs.writeFileSync(path.join(backendDir, 'main.py'), 'def hello():\n    return "v2"\n');
    await engine.stageFiles(backendDir, ['main.py']);

    const c1 = await engine.commit({ repoPath: backendDir, message: 'feat: v2' });
    expect(c1.ok).toBe(true);
    expect(c1.commitHash).toBeTruthy();

    const compare = await engine.compareBranchFiles({
      repoPath: backendDir,
      targetRef: 'main',
      includeWorkingTree: true,
    });
    expect(compare.files.some((f) => f.relPath === 'main.py')).toBe(true);

    const undo = await engine.undoLastCommit(backendDir);
    expect(undo.ok).toBe(true);
    const proj = state.getState().projects[0];
    const snap = await engine.getProjectSnapshot(proj);
    const be = snap.repos.find((r) => r.repo.name === 'qa-platform-backend')!;
    expect(be.staged.some((f) => f.relPath === 'main.py')).toBe(true);
  });

  it('detects secrets and debug statements in pre-commit hygiene guard', async () => {
    fs.writeFileSync(
      path.join(frontendDir, 'leak.ts'),
      'const token = "ghp_1234567890abcdefghijklmnopqrstuv";\nconsole.log(token);\n',
    );
    await engine.stageFiles(frontendDir, ['leak.ts']);

    const issues = await engine.scanCommitHygiene(frontendDir);
    expect(issues.some((i) => i.kind === 'secret' && i.severity === 'error')).toBe(true);
    expect(issues.some((i) => i.kind === 'debug-statement')).toBe(true);
  });

  it('parses and resolves Git conflict blocks cleanly', async () => {
    const conflictFile = path.join(backendDir, 'conflict.py');
    const raw = [
      'header = True',
      '<<<<<<< HEAD',
      'val = "ours"',
      '=======',
      'val = "theirs"',
      '>>>>>>> feat/incoming',
      'footer = True',
    ].join('\n');
    fs.writeFileSync(conflictFile, raw);

    const blocks = parseConflictBlocks(raw);
    expect(blocks.length).toBe(1);
    expect(blocks[0].currentContent).toBe('val = "ours"');
    expect(blocks[0].incomingContent).toBe('val = "theirs"');

    const resolved = await engine.resolveConflictBlock({
      repoPath: backendDir,
      relPath: 'conflict.py',
      blockIndex: 0,
      choice: 'both',
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.remainingConflicts).toBe(0);
    expect(fs.readFileSync(conflictFile, 'utf8')).toBe(
      ['header = True', 'val = "ours"', 'val = "theirs"', 'footer = True'].join('\n'),
    );
  });

  it('appends patterns to .gitignore without duplicating', async () => {
    await engine.addToGitignore(frontendDir, 'local.env');
    await engine.addToGitignore(frontendDir, 'local.env');
    const content = fs.readFileSync(path.join(frontendDir, '.gitignore'), 'utf8');
    expect(content.trim().split('\n')).toEqual(['local.env']);
  });

  it('discards both modified tracked files and untracked files cleanly', async () => {
    const trackedFile = path.join(backendDir, 'main.py');
    const orig = fs.readFileSync(trackedFile, 'utf8');
    fs.writeFileSync(trackedFile, '# dirty edit\n');
    const untrackedFile = path.join(backendDir, 'temp-scratch.py');
    fs.writeFileSync(untrackedFile, 'print(1)\n');

    const res = await engine.discardFiles(backendDir, ['main.py', 'temp-scratch.py']);
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(trackedFile, 'utf8')).toBe(orig);
    expect(fs.existsSync(untrackedFile)).toBe(false);
  });

  it('returns per-line GitLens blame metadata for tracked files', async () => {
    const blame = await engine.getFileBlame(backendDir, 'main.py');
    expect(blame.length).toBeGreaterThan(0);
    expect(blame[0].line).toBe(1);
    expect(blame[0].author).toBeTruthy();
    expect(blame[0].summary).toContain('init');
  });

  it('checks out remote branch (origin/...) as a local tracking branch instead of detached HEAD', async () => {
    const bareDir = path.join(tmpDir, 'remote.git');
    fs.mkdirSync(bareDir, { recursive: true });
    execFileSync('git', ['init', '--bare', bareDir]);
    execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: backendDir });
    execFileSync('git', ['push', 'origin', 'HEAD:master'], { cwd: backendDir });
    execFileSync('git', ['checkout', '-b', 'feature/work'], { cwd: backendDir });
    execFileSync('git', ['fetch', 'origin'], { cwd: backendDir });

    // Case 1: local "master" does not exist yet -> creates local tracking branch "master"
    const res = await engine.checkoutBranch({ repoPath: backendDir, branch: 'origin/master', create: false });
    expect(res.ok).toBe(true);
    expect(res.branch).toBe('master');

    const headRef = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: backendDir, encoding: 'utf8' }).trim();
    expect(headRef).toBe('master');

    const pullRes = await engine.pullRepo(backendDir);
    expect(pullRes.ok).toBe(true);

    // Case 2: local "master" already exists -> clicking "origin/master" switches to local "master" (never detached HEAD!)
    execFileSync('git', ['checkout', 'feature/work'], { cwd: backendDir });
    const res2 = await engine.checkoutBranch({ repoPath: backendDir, branch: 'origin/master', create: false });
    expect(res2.ok).toBe(true);
    expect(res2.branch).toBe('master');
    const headRef2 = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: backendDir, encoding: 'utf8' }).trim();
    expect(headRef2).toBe('master');
  });

  it('discards untracked file inside a newly created nested directory cleanly', async () => {
    const nestedDir = path.join(backendDir, 'new-subdir');
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedFile = path.join(nestedDir, 'draft.py');
    fs.writeFileSync(nestedFile, 'x = 1\n');

    const res = await engine.discardFiles(backendDir, ['new-subdir/draft.py']);
    expect(res.ok).toBe(true);
    expect(fs.existsSync(nestedFile)).toBe(false);
  });

  it('hygiene scan detects secrets in untracked files, renamed files, and CRLF conflict markers (#8)', async () => {
    // 1. Untracked new file with secret (when includeWorkingTree=true)
    fs.writeFileSync(
      path.join(frontendDir, 'untracked-secret.ts'),
      'const key = "ghp_9999999999abcdefghijklmnopqrstuv";\n',
    );
    const untrackedIssues = await engine.scanCommitHygiene(frontendDir, true);
    expect(
      untrackedIssues.some((i) => i.file === 'untracked-secret.ts' && i.kind === 'secret'),
    ).toBe(true);
    fs.unlinkSync(path.join(frontendDir, 'untracked-secret.ts'));

    // 2. Renamed file with CRLF conflict marker
    const oldFile = path.join(frontendDir, 'App.vue');
    const renamedFile = path.join(frontendDir, 'AppRenamed.vue');
    fs.renameSync(oldFile, renamedFile);
    fs.writeFileSync(
      renamedFile,
      '<<<<<<< HEAD\r\n<div>a</div>\r\n=======\r\n<div>b</div>\r\n>>>>>>> feat\r\n',
    );
    await engine.stageFiles(frontendDir, []);

    const stagedIssues = await engine.scanCommitHygiene(frontendDir);
    expect(
      stagedIssues.some((i) => i.file === 'AppRenamed.vue' && i.kind === 'conflict-marker'),
    ).toBe(true);
  });

  it('preserves CRLF line endings when resolving conflict blocks (#15)', async () => {
    const conflictFile = path.join(backendDir, 'crlf-conflict.py');
    const raw = [
      'header = True',
      '<<<<<<< HEAD',
      'val = "ours"',
      '=======',
      'val = "theirs"',
      '>>>>>>> feat/incoming',
      'footer = True',
      '',
    ].join('\r\n');
    fs.writeFileSync(conflictFile, raw);

    const blocks = parseConflictBlocks(raw);
    expect(blocks.length).toBe(1);

    const resolved = await engine.resolveConflictBlock({
      repoPath: backendDir,
      relPath: 'crlf-conflict.py',
      blockIndex: 0,
      choice: 'both',
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.remainingConflicts).toBe(0);
    expect(fs.readFileSync(conflictFile, 'utf8')).toBe(
      ['header = True', 'val = "ours"', 'val = "theirs"', 'footer = True', ''].join('\r\n'),
    );
  });
});
