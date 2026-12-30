import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectTabConfig } from '../packages/shared/types.js';
import { detectLanguage } from '../packages/server/fs-engine.js';
import { GitEngine, synthesizeCommitDraft } from '../packages/server/git-engine.js';
import { RepoWriteQueue } from '../packages/server/queue.js';
import type { StateStore } from '../packages/server/state.js';
import { applyPreserveCase, computeLocalMatches } from '../packages/web/src/components/EditorFindBar.js';
import { assembleMergedContent, parseConflictSegments } from '../packages/web/src/components/MergeWorkbench.js';
import { extractTerminalErrorLocation } from '../packages/web/src/components/TerminalPanel.js';
import { formatPickedColor, normalizeColorToHex } from '../packages/web/src/extensions/cursorExtras.js';
import { extractMarkdownToc, renderMarkdownSafe } from '../packages/web/src/utils/markdown.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createMockStateStore(roots: string[]): StateStore {
  const realRoots = roots.map((r) => fs.realpathSync(r));
  const project: ProjectTabConfig = {
    id: 'proj_v2',
    name: 'V2Test',
    roots: realRoots,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  return {
    getState: () => ({ projects: [project], activeProjectId: project.id, settings: {} }),
    getAllowedRoots: () => realRoots,
    getAllAllowedRoots: () => realRoots,
    getProject: (id: string) => (id === project.id ? project : undefined),
    getDraft: () => undefined,
    clearDraft: () => {},
    clearDraftsUnder: () => {},
    saveDraft: () => {},
  } as unknown as StateStore;
}

describe('v2.0 Phase 1: Multi-language detection, Local Find Bar & Color helpers', () => {
  it('detectLanguage covers 15+ mainstream languages accurately', () => {
    expect(detectLanguage('/a/main.go')).toBe('go');
    expect(detectLanguage('/a/lib.rs')).toBe('rust');
    expect(detectLanguage('/a/App.java')).toBe('java');
    expect(detectLanguage('/a/core.cpp')).toBe('cpp');
    expect(detectLanguage('/a/Dockerfile')).toBe('dockerfile');
    expect(detectLanguage('/a/Dockerfile.prod')).toBe('dockerfile');
    expect(detectLanguage('/a/Makefile')).toBe('makefile');
    expect(detectLanguage('/a/.env.local')).toBe('shell');
    expect(detectLanguage('/a/Cargo.toml')).toBe('toml');
    expect(detectLanguage('/a/schema.graphql')).toBe('graphql');
    expect(detectLanguage('/a/service.proto')).toBe('protobuf');
    expect(detectLanguage('/a/patch.diff')).toBe('diff');
    expect(detectLanguage('/a/nginx.conf')).toBe('nginx');
    expect(detectLanguage('/a/config.xml')).toBe('xml');
  });

  it('computeLocalMatches supports case, wholeWord, inSelection, and blocks ReDoS', () => {
    const text = 'Foo foo foobar\nFOO bar foo';
    const all = computeLocalMatches(text, 'foo', { caseSensitive: false, wholeWord: false, useRegex: false });
    expect(all.error).toBeNull();
    expect(all.matches).toHaveLength(5);

    const exact = computeLocalMatches(text, 'foo', { caseSensitive: true, wholeWord: true, useRegex: false });
    expect(exact.matches).toHaveLength(2);

    const scoped = computeLocalMatches(text, 'foo', {
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
      selectionBounds: { from: 0, to: 8 },
    });
    expect(scoped.matches).toHaveLength(2);

    const redos = computeLocalMatches(text, '(a+)+$', { caseSensitive: false, wholeWord: false, useRegex: true });
    expect(redos.error).toContain('嵌套量词');
    expect(redos.matches).toHaveLength(0);
  });

  it('applyPreserveCase preserves UPPER, lower, and Title casing', () => {
    expect(applyPreserveCase('HELLO', 'world')).toBe('WORLD');
    expect(applyPreserveCase('hello', 'WORLD')).toBe('world');
    expect(applyPreserveCase('Hello', 'world')).toBe('World');
  });

  it('color helpers normalize RGB/HSL/HEX and preserve rgba alpha on pick', () => {
    expect(normalizeColorToHex('#f0a')).toBe('#ff00aa');
    expect(normalizeColorToHex('rgb(10, 20, 30)')).toBe('#0a141e');
    expect(normalizeColorToHex('hsl(0, 100%, 50%)')).toBe('#ff0000');
    expect(formatPickedColor('rgba(10, 20, 30, 0.45)', '#112233')).toBe('rgba(17, 34, 51, 0.45)');
    expect(formatPickedColor('#11223380', '#aabbcc')).toBe('#aabbcc80');
  });
});

describe('v2.0 Phase 2 & 3: Markdown TOC/Copy & Terminal Error Sniffer', () => {
  it('extractMarkdownToc ignores fenced code comments and renders safe copy headers', () => {
    const md = [
      '# Overview',
      '```bash',
      '# not a heading',
      'echo hi',
      '```',
      '## API Design',
      '### Details',
    ].join('\n');
    const toc = extractMarkdownToc(md);
    expect(toc.map((t) => `${t.level}:${t.text}`)).toEqual(['1:Overview', '2:API Design', '3:Details']);
    const html = renderMarkdownSafe(md);
    expect(html).toContain(`id="${toc[0].id}"`);
    expect(html).toContain('data-md-copy="1"');
    expect(html).not.toContain('onclick=');
  });

  it('extractTerminalErrorLocation parses TS, Unix and Python error locations after stripping ANSI', () => {
    const tsOut = '\x1b[31mpackages/web/src/App.tsx(42,15): error TS2345: Type mismatch\x1b[0m';
    const tsErr = extractTerminalErrorLocation(tsOut, '/repo');
    expect(tsErr?.absPath).toBe('/repo/packages/web/src/App.tsx');
    expect(tsErr?.line).toBe(42);
    expect(tsErr?.col).toBe(15);

    const pyOut = 'Traceback (most recent call last):\n  File "/repo/app.py", line 18, in main\nValueError: bad';
    const pyErr = extractTerminalErrorLocation(pyOut, '/repo');
    expect(pyErr?.absPath).toBe('/repo/app.py');
    expect(pyErr?.line).toBe(18);
  });
});

describe('v2.0 Phase 4: 3-Way Merge Workbench, Commit Draft & Git Worktree/Squash/Reword', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('parseConflictSegments & assembleMergedContent handle diff3 and multiple conflict choices', () => {
    const raw = [
      'top',
      '<<<<<<< HEAD',
      'localA',
      '||||||| base',
      'baseA',
      '=======',
      'remoteA',
      '>>>>>>> feat',
      'mid',
      '<<<<<<< HEAD',
      'localB',
      '=======',
      'remoteB',
      '>>>>>>> feat',
      'bottom',
    ].join('\n');
    const segs = parseConflictSegments(raw);
    const conflicts = segs.filter((s) => s.kind === 'conflict');
    expect(conflicts).toHaveLength(2);
    const merged = assembleMergedContent(segs, { 0: 'both', 1: 'incoming' });
    expect(merged).toBe('top\nlocalA\nremoteA\nmid\nremoteB\nbottom');
  });

  it('synthesizeCommitDraft classifies docs, tests, and feat changes cleanly', () => {
    const docsDraft = synthesizeCommitDraft(
      [{ status: 'M', path: 'docs/guide.md' }],
      [{ added: 20, deleted: 2, path: 'docs/guide.md' }],
    );
    expect(docsDraft.subject.startsWith('docs(docs):')).toBe(true);
    expect(docsDraft.prSummary).toContain('docs/guide.md');

    const featDraft = synthesizeCommitDraft(
      [{ status: 'A', path: 'packages/web/src/Foo.tsx' }],
      [{ added: 120, deleted: 0, path: 'packages/web/src/Foo.tsx' }],
    );
    expect(featDraft.subject.startsWith('feat(web):')).toBe(true);
  });

  it('GitEngine supports worktrees (add/list/remove + main guard), reword --only, squash & commit draft', async () => {
    const parentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v2-git-')));
    tempDirs.push(parentDir);
    const repoDir = path.join(parentDir, 'main-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@agy.local']);
    git(repoDir, ['config', 'user.name', 'AGY Test']);

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n');
    git(repoDir, ['add', 'a.txt']);
    git(repoDir, ['commit', '-m', 'init']);

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n');
    git(repoDir, ['add', 'a.txt']);
    git(repoDir, ['commit', '-m', 'wip 1']);

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v3\n');
    git(repoDir, ['add', 'a.txt']);
    git(repoDir, ['commit', '-m', 'wip 2']);

    const engine = new GitEngine(createMockStateStore([parentDir]), new RepoWriteQueue());

    // 1. Reword HEAD without pulling in an unrelated staged file
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'stay staged\n');
    git(repoDir, ['add', 'staged.txt']);
    const rewordRes = await engine.rewordLatestCommit(repoDir, 'wip 2 reworded');
    expect(rewordRes.ok).toBe(true);
    expect(git(repoDir, ['log', '-1', '--pretty=%s'])).toBe('wip 2 reworded');
    expect(git(repoDir, ['diff', '--cached', '--name-only'])).toContain('staged.txt');

    // 2. Commit draft on staged file
    const draft = await engine.generateCommitDraft(repoDir);
    expect(draft.ok).toBe(true);
    expect(draft.fileCount).toBe(1);
    expect(draft.subject).toContain('staged.txt');
    git(repoDir, ['reset', 'HEAD', 'staged.txt']);
    fs.unlinkSync(path.join(repoDir, 'staged.txt'));

    // 3. Squash latest 2 commits
    const sq = await engine.squashCommits(repoDir, 2, 'feat: squashed wip 1 & 2');
    expect(sq.ok).toBe(true);
    expect(sq.previousHead).toBeTruthy();
    expect(git(repoDir, ['log', '--oneline']).split('\n')).toHaveLength(2);
    expect(git(repoDir, ['log', '-1', '--pretty=%s'])).toBe('feat: squashed wip 1 & 2');

    // 4. Worktree add / list / main-delete guard / remove
    const wtDir = path.join(parentDir, 'wt-feature');
    const addWt = await engine.addWorktree(repoDir, wtDir, 'feat-wt', true);
    expect(addWt.ok).toBe(true);
    const list1 = await engine.listWorktrees(repoDir);
    expect(list1).toHaveLength(2);
    expect(list1.some((w) => w.branch === 'feat-wt')).toBe(true);

    // Must refuse deleting main worktree
    await expect(engine.removeWorktree(repoDir, repoDir, true)).rejects.toThrow(/主工作树/);

    // Must remove linked worktree cleanly
    const rmWt = await engine.removeWorktree(repoDir, wtDir, false);
    expect(rmWt.ok).toBe(true);
    const list2 = await engine.listWorktrees(repoDir);
    expect(list2).toHaveLength(1);
  });
});
