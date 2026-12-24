import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { GitEngine } from '../packages/server/git-engine';
import { RepoWriteQueue } from '../packages/server/queue';
import { StateStore } from '../packages/server/state';

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Batch 4A: FsEngine nested create, copyEntry, revealInOs guard', () => {
  it('supports nested file creation, copyEntry with auto copy suffix and anti-cycle, and blocks revealInOs outside roots', async () => {
    const ws = mkTmp('agy-b4a-fs-');
    const dataDir = mkTmp('agy-b4a-data-');
    const state = new StateStore(dataDir);
    state.addOrActivateProject(ws);
    const fsEngine = new FsEngine(state);

    // 1. Nested createEntry
    const nested = fsEngine.createEntry(ws, 'a/b/c.ts', false);
    expect(fs.existsSync(nested.absPath)).toBe(true);
    fs.writeFileSync(nested.absPath, 'export const v = 42;\n', 'utf8');

    // 2. copyEntry auto suffix in same dir
    const copied = fsEngine.copyEntry(nested.absPath, path.dirname(nested.absPath));
    expect(fs.existsSync(copied.absPath)).toBe(true);
    expect(path.basename(copied.absPath)).toMatch(/copy/i);
    expect(fs.readFileSync(copied.absPath, 'utf8')).toBe('export const v = 42;\n');

    // 3. copyEntry anti-cycle (directory into its own descendant)
    const dirA = path.join(ws, 'a');
    const dirAB = path.join(ws, 'a', 'b');
    expect(() => fsEngine.copyEntry(dirA, dirAB)).toThrow();

    // 4. revealInOs root boundary guard
    await expect(fsEngine.revealInOs('/etc/hosts')).rejects.toThrow();
  });
});

describe('Batch 4A: GitEngine commit history, stash, and undoLastCommit', () => {
  it('reads commit log, commit files, read-only commit diff, stash lifecycle, and undoLastCommit', async () => {
    const repo = mkTmp('agy-b4a-git-');
    const dataDir = mkTmp('agy-b4a-gdata-');
    const state = new StateStore(dataDir);
    state.addOrActivateProject(repo);
    const queue = new RepoWriteQueue();
    const git = new GitEngine(state, queue);

    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });

    const fileA = path.join(repo, 'app.ts');
    fs.writeFileSync(fileA, 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'feat: initial commit'], { cwd: repo });

    fs.writeFileSync(fileA, 'export const x = 2;\nexport const y = 3;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'feat: bump x and add y'], { cwd: repo });

    // Commit log
    const log = await git.getCommitLog(repo, 10);
    expect(log.length).toBe(2);
    expect(log[0].subject).toBe('feat: bump x and add y');

    // Commit files
    const files = await git.getCommitFiles(repo, log[0].hash);
    expect(files.some((f) => f.relPath === 'app.ts' && f.status === 'M')).toBe(true);

    // Commit file diff (read-only)
    const diff = await git.getCommitFileDiff(repo, log[0].hash, 'app.ts');
    expect(diff.editable).toBe(false);
    expect(diff.baseContent).toContain('x = 1');
    expect(diff.modifiedContent).toContain('x = 2');

    // Stash lifecycle: push -> list -> apply -> pop -> drop
    fs.writeFileSync(fileA, 'export const x = 99;\n', 'utf8');
    const pushRes = await git.stashPush(repo, 'wip change');
    expect(pushRes.ok).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toContain('x = 2');

    const stashesAfterPush = await git.listStashes(repo);
    expect(stashesAfterPush.length).toBe(1);
    expect(stashesAfterPush[0].message).toContain('wip change');

    const applyRes = await git.stashApply(repo, 0);
    expect(applyRes.ok).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toContain('x = 99');

    // Drop the applied stash
    const dropRes = await git.stashDrop(repo, 0);
    expect(dropRes.ok).toBe(true);
    expect((await git.listStashes(repo)).length).toBe(0);

    // Reset worktree, push another stash and pop it
    fs.writeFileSync(fileA, 'export const x = 100;\n', 'utf8');
    expect((await git.stashPush(repo, 'pop test')).ok).toBe(true);
    const popRes = await git.stashPop(repo, 0);
    expect(popRes.ok).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toContain('x = 100');
    expect((await git.listStashes(repo)).length).toBe(0);

    // Undo last commit (keeps changes staged)
    const undoRes = await git.undoLastCommit(repo);
    expect(undoRes.ok).toBe(true);
    const logAfterUndo = await git.getCommitLog(repo, 10);
    expect(logAfterUndo.length).toBe(1);
  });
});
