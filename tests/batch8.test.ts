import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { StateStore } from '../packages/server/state';
import { compileGlobalSearchRegex } from '../packages/web/src/extensions/cursorExtras';

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
}

describe('Batch 8: Search P0 fixes, CJK/CRLF/repoPath/onlyOpenFiles & replaceSingleInFile', () => {
  let tmpDir: string;
  let dataDir: string;
  let workspaceDir: string;
  let repoA: string;
  let repoB: string;
  let state: StateStore;
  let fsEngine: FsEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-batch8-'));
    dataDir = path.join(tmpDir, 'data');
    workspaceDir = path.join(tmpDir, 'workspace');
    repoA = path.join(workspaceDir, 'repo-a');
    repoB = path.join(workspaceDir, 'repo-b');
    initGitRepo(repoA);
    initGitRepo(repoB);

    // Repo A: 25 matches to easily exceed small maxMatches
    const linesA = Array.from({ length: 25 }, (_, i) => `const item_${i} = 'TARGET_TOKEN';`).join('\n');
    fs.writeFileSync(path.join(repoA, 'many.ts'), `${linesA}\n`);
    execFileSync('git', ['add', '.'], { cwd: repoA });

    // Repo B: CRLF multiline, CJK filename & CJK/ASCII mixed wholeWord content
    fs.writeFileSync(
      path.join(repoB, 'crlf.ts'),
      'const firstLine = 1;\r\nconst secondLine = 2;\r\nconst tail = TARGET_TOKEN;\r\n',
    );
    fs.writeFileSync(
      path.join(repoB, '中文文件.ts'),
      '这是测试文本\n中文foo中文\nfoobar barfoo foo_1 (foo) foo()\nbarfoo()\nTARGET_TOKEN\n',
    );
    execFileSync('git', ['add', '.'], { cwd: repoB });

    // Non-repo file directly under workspace root
    fs.writeFileSync(path.join(workspaceDir, 'root-note.md'), 'root level TARGET_TOKEN\n');

    state = new StateStore(dataDir);
    state.addOrActivateProject(workspaceDir);
    fsEngine = new FsEngine(state);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('filters by repoPath server-side BEFORE maxMatches truncation', async () => {
    const project = state.getState().projects[0];
    // Without repoPath and maxMatches=10, repo-a saturates the cap
    const allRes = await fsEngine.searchInProject({
      project,
      query: 'TARGET_TOKEN',
      maxMatches: 10,
    });
    expect(allRes.truncated).toBe(true);
    expect(allRes.matches.length).toBe(10);

    // With repoPath=repoB, repo-b matches are returned cleanly without truncation
    const repoBRes = await fsEngine.searchInProject({
      project,
      query: 'TARGET_TOKEN',
      repoPath: repoB,
      maxMatches: 10,
    });
    expect(repoBRes.truncated).toBe(false);
    expect(repoBRes.matches.length).toBe(2);
    expect(repoBRes.matches.every((m) => fs.realpathSync(m.repoPath!) === fs.realpathSync(repoB))).toBe(true);
  });

  it('matches multiline \\n query against CRLF (\\r\\n) files', async () => {
    const project = state.getState().projects[0];
    const res = await fsEngine.searchInProject({
      project,
      query: 'const firstLine = 1;\nconst secondLine = 2;',
      repoPath: repoB,
    });
    expect(res.matches.length).toBe(1);
    expect(res.matches[0].relPath).toBe('crlf.ts');
    expect(res.matches[0].line).toBe(1);
  });

  it('handles CJK + ASCII wholeWord correctly without blocking Chinese substrings', async () => {
    const project = state.getState().projects[0];

    const cjkRes = await fsEngine.searchInProject({
      project,
      query: '测试',
      wholeWord: true,
      repoPath: repoB,
    });
    expect(cjkRes.matches.length).toBe(1);
    expect(cjkRes.matches[0].relPath).toBe('中文文件.ts');

    const asciiRes = await fsEngine.searchInProject({
      project,
      query: 'foo',
      wholeWord: true,
      repoPath: repoB,
    });
    // Should match: 中文foo中文, (foo), foo() — NOT foobar, barfoo, foo_1, barfoo()
    expect(asciiRes.matches.length).toBe(3);

    const punctRes = await fsEngine.searchInProject({
      project,
      query: 'foo()',
      wholeWord: true,
      repoPath: repoB,
    });
    // Should match foo() on line 3, NOT barfoo() on line 4
    expect(punctRes.matches.length).toBe(1);
    expect(punctRes.matches[0].line).toBe(3);
  });

  it('supports onlyOpenFiles across realpath/symlink paths and non-repo root files + includePattern', async () => {
    const project = state.getState().projects[0];
    const rootNote = path.join(workspaceDir, 'root-note.md');
    const repoBFile = path.join(repoB, 'crlf.ts');

    const res = await fsEngine.searchInProject({
      project,
      query: 'TARGET_TOKEN',
      onlyOpenFiles: true,
      openFilePaths: [rootNote, repoBFile],
    });
    expect(res.matches.length).toBe(2);
    const matchedRels = res.matches.map((m) => m.relPath).sort();
    expect(matchedRels).toEqual(['crlf.ts', 'root-note.md']);

    const filteredRes = await fsEngine.searchInProject({
      project,
      query: 'TARGET_TOKEN',
      onlyOpenFiles: true,
      openFilePaths: [rootNote, repoBFile],
      includePattern: '*.md',
    });
    expect(filteredRes.matches.length).toBe(1);
    expect(filteredRes.matches[0].relPath).toBe('root-note.md');
  });

  it('preserves CRLF line endings in replaceSingleInFile when replacing at line end', () => {
    const crlfPath = path.join(repoB, 'crlf.ts');
    const res = fsEngine.replaceSingleInFile({
      absPath: crlfPath,
      line: 3,
      column: 14,
      matchLength: 'TARGET_TOKEN;'.length + 5, // intentionally exceeds line length to test \r guard
      replacement: 'REPLACED;',
    });
    expect(res.ok).toBe(true);
    expect(res.updated).toBe(true);
    const updated = fs.readFileSync(crlfPath, 'utf8');
    expect(updated).toBe('const firstLine = 1;\r\nconst secondLine = 2;\r\nconst tail = REPLACED;\r\n');
  });

  it('keeps frontend compileGlobalSearchRegex consistent with backend CRLF + CJK wholeWord rules', () => {
    const reMulti = compileGlobalSearchRegex({
      query: 'line1\nline2',
      caseSensitive: false,
      wholeWord: false,
      regex: false,
    });
    expect(reMulti).not.toBeNull();
    expect(reMulti!.test('line1\r\nline2')).toBe(true);

    const reCjk = compileGlobalSearchRegex({
      query: '测试',
      caseSensitive: false,
      wholeWord: true,
      regex: false,
    });
    expect(reCjk).not.toBeNull();
    expect(reCjk!.test('这是测试文本')).toBe(true);

    const reAscii = compileGlobalSearchRegex({
      query: 'foo',
      caseSensitive: false,
      wholeWord: true,
      regex: false,
    });
    expect(reAscii).not.toBeNull();
    expect('中文foo中文'.match(reAscii!)).toHaveLength(1);
    expect('foobar barfoo foo_1'.match(reAscii!)).toBeNull();
  });
});
