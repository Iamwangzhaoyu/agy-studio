import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { GitEngine } from '../packages/server/git-engine';
import { RepoWriteQueue } from '../packages/server/queue';
import { StateStore } from '../packages/server/state';
import { fuzzyMatch } from '../packages/web/src/components/QuickOpen';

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

describe('Batch 4B: Goto Definition (source-only, re-export, ns, alias, bidirectional references)', () => {
  it('excludes markdown/docs, resolves barrel re-exports, ns.method, vite alias, class methods, and switches to references on definition line', async () => {
    const ws = mkTmp('agy-b4b-def-');
    const dataDir = mkTmp('agy-b4b-data-');
    const state = new StateStore(dataDir);
    const { project } = state.addOrActivateProject(ws);
    const fsEngine = new FsEngine(state);

    fs.mkdirSync(path.join(ws, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'vite.config.ts'),
      `export default { resolve: { alias: { '@core': path.resolve(__dirname, 'src/core') } } };\n`,
      'utf8',
    );

    const implPath = path.join(ws, 'src', 'core', 'service.ts');
    fs.writeFileSync(
      implPath,
      [
        'export class ApiError extends Error {',
        '  formatError(code: number) {',
        '    return `E_${code}`;',
        '  }',
        '}',
        'export const { helperFn } = { helperFn: () => 1 };',
      ].join('\n'),
      'utf8',
    );

    // Barrel re-export
    fs.writeFileSync(
      path.join(ws, 'src', 'core', 'index.ts'),
      `export { ApiError, helperFn } from './service';\n`,
      'utf8',
    );

    // Docs copy that MUST be excluded from definition candidates
    fs.writeFileSync(
      path.join(ws, 'docs', 'architecture.md'),
      '```ts\nexport class ApiError extends Error {}\n```\n',
      'utf8',
    );

    // Caller using vite alias, barrel re-export, and namespace import
    const callerPath = path.join(ws, 'src', 'app.ts');
    fs.writeFileSync(
      callerPath,
      [
        `import { ApiError, helperFn } from '@core/index';`,
        `import * as svc from './core/service';`,
        'const err = new ApiError();',
        'const v = svc.helperFn();',
        'err.formatError(500);',
      ].join('\n'),
      'utf8',
    );

    // 1. Barrel re-export + vite alias jump: ApiError on line 3 -> resolves to implPath line 1, no .md docs
    const defRes = await fsEngine.gotoDefinition({
      absPath: callerPath,
      line: 3,
      col: 18,
      repoPath: ws,
      projectId: project.id,
    });
    expect(defRes.mode).toBe('definition');
    expect(defRes.locations.length).toBe(1);
    expect(defRes.locations[0].absPath).toBe(fs.realpathSync(implPath));
    expect(defRes.locations[0].line).toBe(1);
    expect(defRes.locations[0].contextLines?.length).toBeGreaterThanOrEqual(2);
    expect(defRes.locations.some((l) => l.absPath.endsWith('.md'))).toBe(false);

    // 2. Namespace member access: svc.helperFn on line 4 -> implPath line 6
    const nsRes = await fsEngine.gotoDefinition({
      absPath: callerPath,
      line: 4,
      col: 17,
      repoPath: ws,
      projectId: project.id,
    });
    expect(nsRes.locations.length).toBe(1);
    expect(nsRes.locations[0].absPath).toBe(fs.realpathSync(implPath));
    expect(nsRes.locations[0].line).toBe(6);

    // 3. Bidirectional: clicking on ApiError definition itself (implPath line 1) switches to references
    const refRes = await fsEngine.gotoDefinition({
      absPath: implPath,
      line: 1,
      col: 16,
      repoPath: ws,
      projectId: project.id,
    });
    expect(refRes.mode).toBe('references');
    expect(refRes.locations.some((l) => l.absPath === fs.realpathSync(callerPath))).toBe(true);
    expect(refRes.locations.some((l) => l.absPath.endsWith('.md'))).toBe(false);
    // Should exclude definition line itself
    expect(refRes.locations.some((l) => l.absPath === fs.realpathSync(implPath) && l.line === 1)).toBe(false);

    // 4. compareFiles side-by-side + allowed roots guard
    const cmp = fsEngine.compareFiles(implPath, callerPath);
    expect(cmp.editable).toBe(false);
    expect(cmp.baseContent).toContain('class ApiError');
    expect(cmp.modifiedContent).toContain('new ApiError');
    expect(() => fsEngine.compareFiles('/etc/hosts', callerPath)).toThrow();
  });
});

describe('Batch 4B: Git cherry-pick / revert, StateStore persistence, and QuickOpen fuzzyMatch', () => {
  it('supports cherry-pick and revert with hash validation, and persists project order/sessions/recent', async () => {
    const repo = mkTmp('agy-b4b-git-');
    const repo2 = mkTmp('agy-b4b-p2-');
    const dataDir = mkTmp('agy-b4b-gdata-');
    const state = new StateStore(dataDir);
    const { project: p1 } = state.addOrActivateProject(repo);
    const { project: p2 } = state.addOrActivateProject(repo2);

    // Reorder + session + recent projects + reset settings
    const reordered = state.reorderProjects([p2.id, p1.id]);
    expect(reordered.projects.map((p) => p.id)).toEqual([p2.id, p1.id]);

    const withSess = state.saveProjectSession(p1.id, [path.join(repo, 'a.ts')], path.join(repo, 'a.ts'));
    expect(withSess.projectSessions?.[p1.id]?.openTabs).toEqual([path.join(repo, 'a.ts')]);

    const afterRemove = state.removeProject(p2.id);
    expect(afterRemove.recentProjects?.some((r) => r.roots[0] === fs.realpathSync(repo2))).toBe(true);

    state.updateSettings({ fontSize: 20, stickyScroll: false });
    const reset = state.resetSettings();
    expect(reset.settings.fontSize).toBe(13);
    expect(reset.settings.stickyScroll).toBe(true);

    // Git cherry-pick & revert
    const queue = new RepoWriteQueue();
    const git = new GitEngine(state, queue);
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });

    const f1 = path.join(repo, 'base.txt');
    fs.writeFileSync(f1, 'v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    execFileSync('git', ['checkout', '-b', 'feat'], { cwd: repo });
    const f2 = path.join(repo, 'feat.txt');
    fs.writeFileSync(f2, 'hello\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'feat: add feat.txt'], { cwd: repo });
    const featHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    execFileSync('git', ['checkout', '-'], { cwd: repo });
    expect(fs.existsSync(f2)).toBe(false);

    await expect(git.cherryPick(repo, 'not-a-hash;rm')).rejects.toThrow(/Invalid commit hash/);
    const cp = await git.cherryPick(repo, featHash);
    expect(cp.ok).toBe(true);
    expect(fs.existsSync(f2)).toBe(true);

    const headAfterCp = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const rv = await git.revertCommit(repo, headAfterCp);
    expect(rv.ok).toBe(true);
    expect(fs.existsSync(f2)).toBe(false);

    // QuickOpen subsequence fuzzy matching
    const hit = fuzzyMatch('FT', 'FileTree.tsx');
    expect(hit).not.toBeNull();
    expect(hit!.indices).toEqual([0, 4]);
    expect(fuzzyMatch('xyz', 'FileTree.tsx')).toBeNull();
  });
});
