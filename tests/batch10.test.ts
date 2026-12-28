import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectTabConfig } from '../packages/shared/types.js';
import { FsEngine, assertSafeRegex } from '../packages/server/fs-engine.js';
import { assertSafeGitRef } from '../packages/server/git-engine.js';
import type { StateStore } from '../packages/server/state.js';
import { MAX_SESSIONS, TerminalEngine } from '../packages/server/terminal-engine.js';
import { renderMarkdownSafe } from '../packages/web/src/utils/markdown.js';

function createMockStateStore(rootDir: string): { store: StateStore; project: ProjectTabConfig } {
  const project: ProjectTabConfig = {
    id: 'proj_test',
    name: 'TestProject',
    roots: [rootDir],
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  const store = {
    getState: () => ({
      projects: [project],
      activeProjectId: project.id,
      settings: {},
    }),
    getAllowedRoots: () => [rootDir],
    getAllAllowedRoots: () => [rootDir],
    getProjectById: (id: string) => (id === project.id ? project : undefined),
    clearDraft: () => {},
  } as unknown as StateStore;
  return { store, project };
}

describe('Batch 10 — Security, Data Integrity & UX Tests', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-batch10-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. assertSafeGitRef
  describe('1. assertSafeGitRef (Git Option/Argument Injection Guard)', () => {
    it('accepts valid branch, tag, and commit refs', () => {
      expect(assertSafeGitRef('main')).toBe('main');
      expect(assertSafeGitRef('feature/batch-10_fix')).toBe('feature/batch-10_fix');
      expect(assertSafeGitRef('v1.2.3-rc.1')).toBe('v1.2.3-rc.1');
      expect(assertSafeGitRef('HEAD~1')).toBe('HEAD~1');
      expect(assertSafeGitRef('5e2c5b9')).toBe('5e2c5b9');
    });

    it('rejects option flags, range traversal, whitespace, and control characters', () => {
      expect(() => assertSafeGitRef('-n')).toThrow();
      expect(() => assertSafeGitRef('--upload-pack=evil')).toThrow();
      expect(() => assertSafeGitRef('main..origin/main')).toThrow();
      expect(() => assertSafeGitRef('feature branch')).toThrow();
      expect(() => assertSafeGitRef('main\n--exec=id')).toThrow();
      expect(() => assertSafeGitRef('ref\x00null')).toThrow();
      expect(() => assertSafeGitRef('')).toThrow();
    });
  });

  // 2. assertSafeRegex
  describe('2. assertSafeRegex (ReDoS Guard)', () => {
    it('accepts normal regex patterns', () => {
      expect(() => assertSafeRegex('foo\\d+')).not.toThrow();
      expect(() => assertSafeRegex('const\\s+(\\w+)\\s*=')).not.toThrow();
      expect(() => assertSafeRegex('^(import|export)\\s+')).not.toThrow();
    });

    it('rejects nested quantifiers, ambiguous alternation repetition, and overly long patterns', () => {
      expect(() => assertSafeRegex('(a+)+')).toThrow();
      expect(() => assertSafeRegex('(a*)*b')).toThrow();
      expect(() => assertSafeRegex('(a|aa)+')).toThrow();
      expect(() => assertSafeRegex('(foo)+(a|aa)+')).toThrow();
      expect(() => assertSafeRegex('a'.repeat(501))).toThrow();
    });
  });

  // 3. replaceSingleInFile ($1/$& + replacedLength) & writeFile atomic mode preservation
  describe('3. FsEngine replaceSingleInFile & atomic writeFile', () => {
    it('expands regex capture groups ($1, $&) and returns accurate replacedLength', () => {
      const { store } = createMockStateStore(tmpDir);
      const engine = new FsEngine(store);
      const target = path.join(tmpDir, 'sample.ts');
      fs.writeFileSync(target, 'const foo = bar_123 + bar_456;\n', 'utf8');

      // First match: bar_123 at line 1, col 13 (1-based)
      const res1 = engine.replaceSingleInFile({
        absPath: target,
        line: 1,
        column: 13,
        matchLength: 7,
        replacement: '[$&:$1]',
        regex: true,
        query: 'bar_(\\d+)',
      });
      expect(res1.replacedLength).toBe('[bar_123:123]'.length);
      expect(fs.readFileSync(target, 'utf8')).toBe('const foo = [bar_123:123] + bar_456;\n');

      // Second match on same line shifted by delta = replacedLength - matchLength
      const delta = (res1.replacedLength ?? 0) - 7;
      const res2 = engine.replaceSingleInFile({
        absPath: target,
        line: 1,
        column: 23 + delta,
        matchLength: 7,
        replacement: 'num_$1',
        regex: true,
        query: 'bar_(\\d+)',
      });
      expect(res2.replacedLength).toBe('num_456'.length);
      expect(fs.readFileSync(target, 'utf8')).toBe('const foo = [bar_123:123] + num_456;\n');
    });

    it('writes atomically and preserves executable file mode (0o755)', () => {
      const { store } = createMockStateStore(tmpDir);
      const engine = new FsEngine(store);
      const scriptPath = path.join(tmpDir, 'run.sh');
      fs.writeFileSync(scriptPath, '#!/bin/sh\necho old\n', { mode: 0o755 });
      fs.chmodSync(scriptPath, 0o755);

      engine.writeFile({ absPath: scriptPath, content: '#!/bin/sh\necho new\n' });
      expect(fs.readFileSync(scriptPath, 'utf8')).toBe('#!/bin/sh\necho new\n');
      const mode = fs.statSync(scriptPath).mode & 0o777;
      expect(mode).toBe(0o755);
    });
  });

  // 4. TerminalEngine MAX_SESSIONS cap & pruning
  describe('4. TerminalEngine MAX_SESSIONS cap & exited session pruning', () => {
    it('enforces MAX_SESSIONS, prunes exited sessions, and rejects when all active at cap', () => {
      expect(MAX_SESSIONS).toBe(12);
      const { store } = createMockStateStore(tmpDir);
      const engine = new TerminalEngine(store, { maxSessions: 3 });
      const createdIds: string[] = [];
      try {
        for (let i = 0; i < 3; i++) {
          const info = engine.createSession(tmpDir, `t-${i}`, { preferPty: false });
          createdIds.push(info.id);
        }

        // All 3 sessions are active -> creating one more must throw
        expect(() => engine.createSession(tmpDir, 'overflow', { preferPty: false })).toThrow();

        // Simulate one session having exited -> pruneExitedSessions should reclaim it and allow creation
        const sessionsMap = (engine as unknown as { sessions: Map<string, { running: boolean; exitedAt?: number }> }).sessions;
        const first = sessionsMap.get(createdIds[0]);
        if (first) {
          first.running = false;
          first.exitedAt = Date.now() - 10_000;
        }
        const extra = engine.createSession(tmpDir, 'after-prune', { preferPty: false });
        expect(extra.id).toBeTruthy();
        expect(sessionsMap.has(createdIds[0])).toBe(false);
        createdIds.push(extra.id);
      } finally {
        engine.disposeAll();
      }
    });
  });

  // 5. renderMarkdownSafe GFM + XSS sanitization
  describe('5. renderMarkdownSafe (GFM features & XSS protection)', () => {
    it('renders GFM tables with alignment, ordered lists, task lists, strikethrough, h5/h6, and hr', () => {
      const md = [
        '##### Heading Five',
        '###### Heading Six',
        '',
        '---',
        '',
        '| Name | Count | Notes |',
        '| :--- | :---: | ---: |',
        '| Alpha | 10 | ~~old~~ |',
        '',
        '1. First item',
        '2. Second item',
        '',
        '- [x] Done task',
        '- [ ] Open task',
      ].join('\n');

      const html = renderMarkdownSafe(md);
      expect(html).toContain('<h5>Heading Five</h5>');
      expect(html).toContain('<h6>Heading Six</h6>');
      expect(html).toContain('<hr />');
      expect(html).toContain('<table class="md-table">');
      expect(html).toContain('<th>Name</th>');
      expect(html).toContain('text-align:center');
      expect(html).toContain('text-align:right');
      expect(html).toContain('<del>old</del>');
      expect(html).toContain('<ol>');
      expect(html).toContain('<li>First item</li>');
      expect(html).toContain('class="md-task-list"');
      expect(html).toContain('checked');
    });

    it('sanitizes XSS payloads (<script> and javascript: URLs)', () => {
      const xss = '<script>alert(1)</script> [click](javascript:alert(2)) <img src=x onerror=alert(3)>';
      const html = renderMarkdownSafe(xss);
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<a ');
      expect(html).not.toContain('href="javascript:');
      expect(html).not.toContain('<img');
    });
  });

  // 6. listProjectScripts (package.json + lockfile PM detection + Makefile)
  describe('6. FsEngine listProjectScripts', () => {
    it('parses package.json scripts with lockfile package manager and Makefile targets', () => {
      const { store, project } = createMockStateStore(tmpDir);
      const engine = new FsEngine(store);
      fs.writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'demo',
          scripts: {
            dev: 'vite',
            test: 'vitest run',
          },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'Makefile'),
        ['.PHONY: build clean', 'build:', '\techo build', 'clean:', '\trm -rf dist', '.hidden:', '\techo nope'].join('\n'),
        'utf8',
      );

      const scripts = engine.listProjectScripts(project);
      const dev = scripts.find((s) => s.source === 'package.json' && s.name === 'dev');
      const test = scripts.find((s) => s.source === 'package.json' && s.name === 'test');
      const build = scripts.find((s) => s.source === 'Makefile' && s.name === 'build');
      const hidden = scripts.find((s) => s.name === '.hidden' || s.name === '.PHONY');

      expect(dev?.command).toBe('pnpm run dev');
      expect(test?.command).toBe('pnpm run test');
      expect(build?.command).toBe('make build');
      expect(hidden).toBeUndefined();
    });
  });

  // 7. scripts/post-tool-hook.mjs concurrent JSONL append
  describe('7. post-tool-hook.mjs concurrent JSONL append', () => {
    it('records all concurrent hook invocations without losing lines', async () => {
      const hookPath = path.resolve(process.cwd(), 'scripts/post-tool-hook.mjs');
      const dataDir = path.join(tmpDir, 'hook-data');
      const N = 12;

      const runOne = (idx: number) =>
        new Promise<number>((resolve, reject) => {
          const child = spawn(process.execPath, [hookPath], {
            env: { ...process.env, PLUGIN_DATA: dataDir },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          child.on('error', reject);
          child.on('close', (code) => resolve(code ?? 1));
          const payload = JSON.stringify({
            toolName: 'write_to_file',
            turnId: `sess-${idx}`,
            toolCall: {
              name: 'write_to_file',
              args: { TargetFile: path.join(tmpDir, `file-${idx}.ts`) },
            },
          });
          child.stdin.write(payload);
          child.stdin.end();
        });

      const codes = await Promise.all(Array.from({ length: N }, (_, i) => runOne(i)));
      expect(codes.every((c) => c === 0)).toBe(true);

      const jsonlPath = path.join(dataDir, 'agent-activity.jsonl');
      expect(fs.existsSync(jsonlPath)).toBe(true);
      const lines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').filter(Boolean);
      expect(lines.length).toBe(N);

      const parsed = lines.map((l) => JSON.parse(l) as { absPath: string; turnId?: string; action: string });
      const paths = new Set(parsed.map((p) => path.basename(p.absPath)));
      expect(paths.size).toBe(N);
      expect(parsed.every((p) => typeof p.turnId === 'string' && p.turnId.length > 0)).toBe(true);
    });
  });
});
