import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, afterEach } from 'vitest';
import { resolveSmartProjectRoot } from '../packages/server/discovery';
import { FsEngine } from '../packages/server/fs-engine';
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

describe('Batch 3: resolveSmartProjectRoot', () => {
  it('detects existing project (L1), workspacePaths (L2), .git root (L3), and rejects forbidden roots (L4)', () => {
    const ws = mkTmp('agy-ws-');
    const projDir = path.join(ws, 'my-app');
    const subDir = path.join(projDir, 'src');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(path.join(projDir, '.git'));
    const targetFile = path.join(subDir, 'index.ts');
    fs.writeFileSync(targetFile, 'export const a = 1;\n');

    // L1: existing project
    const l1 = resolveSmartProjectRoot({
      absPath: targetFile,
      existingProjects: [{ id: 'p1', name: 'my-app', roots: [projDir], createdAt: Date.now(), lastActiveAt: Date.now() }],
    });
    expect(l1.tier).toBe('existing');
    expect(l1.projectId).toBe('p1');
    expect(l1.isExternalTemp).toBe(false);

    // L2: workspacePaths
    const l2 = resolveSmartProjectRoot({
      absPath: targetFile,
      existingProjects: [],
      workspacePaths: [projDir],
    });
    expect(l2.tier).toBe('workspace');
    expect(l2.rootPath).toBe(fs.realpathSync(projDir));

    // L3: .git detection
    const l3 = resolveSmartProjectRoot({
      absPath: targetFile,
      existingProjects: [],
    });
    expect(l3.tier).toBe('detected');
    expect(l3.rootPath).toBe(fs.realpathSync(projDir));

    // L4: forbidden root guard (/tmp/isolated.txt)
    const l4 = resolveSmartProjectRoot({
      absPath: '/tmp/isolated-non-project-file.txt',
      existingProjects: [],
    });
    expect(l4.tier).toBe('external');
    expect(l4.isExternalTemp).toBe(true);
    expect(l4.rootPath).toBeNull();
  });
});

describe('Batch 3: FsEngine gotoDefinition, listSymbols, getGitGutter', () => {
  it('resolves cross-file imports, same-file defs, lists symbols, and computes git gutter', async () => {
    const repo = mkTmp('agy-nav-');
    const dataDir = mkTmp('agy-data-');
    const state = new StateStore(dataDir);
    const { project } = state.addOrActivateProject(repo);
    const fsEngine = new FsEngine(state);

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const helperPath = path.join(repo, 'src', 'helper.ts');
    const mainPath = path.join(repo, 'src', 'main.ts');
    const mdPath = path.join(repo, 'README.md');

    fs.writeFileSync(helperPath, '// Helper greeting\nexport function greet(name: string) {\n  return `hi ${name}`;\n}\n');
    fs.writeFileSync(mainPath, "import { greet } from './helper';\nconst localVal = 1;\nconsole.log(greet(String(localVal)));\n");
    fs.writeFileSync(mdPath, '# Title\n## Subtitle\n');

    // Tier 2: cross-file import
    const cross = await fsEngine.gotoDefinition({ absPath: mainPath, line: 3, col: 14, repoPath: repo, projectId: project.id });
    expect(cross.locations.length).toBeGreaterThan(0);
    expect(cross.locations[0].absPath).toBe(fs.realpathSync(helperPath));
    expect(cross.locations[0].line).toBe(2);

    // Tier 3: same-file
    const same = await fsEngine.gotoDefinition({ absPath: mainPath, line: 3, col: 28, repoPath: repo, projectId: project.id });
    expect(same.locations.length).toBeGreaterThan(0);
    expect(same.locations[0].absPath).toBe(fs.realpathSync(mainPath));
    expect(same.locations[0].line).toBe(2);

    // listSymbols
    const tsSyms = fsEngine.listSymbols(helperPath);
    expect(tsSyms.some((s) => s.name === 'greet' && s.kind === 'function')).toBe(true);
    const mdSyms = fsEngine.listSymbols(mdPath);
    expect(mdSyms.some((s) => s.name === 'Title' && s.kind === 'section')).toBe(true);

    // getGitGutter
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    fs.writeFileSync(helperPath, '// Helper greeting\nexport function greet(name: string) {\n  return `hello ${name}`;\n}\nexport const extra = 1;\n');
    const gutter = await fsEngine.getGitGutter(repo, helperPath);
    expect(gutter.some((g) => g.kind === 'mod')).toBe(true);
    expect(gutter.some((g) => g.kind === 'add')).toBe(true);
  });
});
