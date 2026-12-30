import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import { FsWatcher, shouldIgnoreWatchPath } from '../packages/server/fs-watcher';
import { GitEngine } from '../packages/server/git-engine';
import {
  HISTORY_MAX_ENTRIES,
  HISTORY_MAX_FILE_BYTES,
  HistoryEngine,
} from '../packages/server/history-engine';
import { createAgyStudioServer } from '../packages/server/index';
import { RepoWriteQueue } from '../packages/server/queue';
import { StateStore } from '../packages/server/state';

function assertNoDraft07TupleItems(schema: unknown, toolName: string, trail = ''): void {
  if (!schema || typeof schema !== 'object') return;
  const obj = schema as Record<string, unknown>;
  if ('items' in obj && Array.isArray(obj.items)) {
    throw new Error(`Tool "${toolName}" has JSON Schema Draft-07 array items at ${trail}`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') {
      assertNoDraft07TupleItems(v, toolName, `${trail}.${k}`);
    }
  }
}

describe('Batch 6: FsWatcher, HistoryEngine, Trash delete, .editorconfig, workspace symbols & Git file history', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-b6-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('FsWatcher filters ignored directories, increments rev, tracks recent changes, and disposes cleanly', async () => {
    expect(shouldIgnoreWatchPath('node_modules/pkg/index.js')).toBe(true);
    expect(shouldIgnoreWatchPath('.git/objects/ab/1234')).toBe(true);
    expect(shouldIgnoreWatchPath('.git/logs/HEAD')).toBe(true);
    expect(shouldIgnoreWatchPath('dist/app.html')).toBe(true);
    expect(shouldIgnoreWatchPath('build/out.js')).toBe(true);
    expect(shouldIgnoreWatchPath('.next/cache/a')).toBe(true);
    expect(shouldIgnoreWatchPath('__pycache__/x.pyc')).toBe(true);
    expect(shouldIgnoreWatchPath('.venv/bin/python')).toBe(true);
    expect(shouldIgnoreWatchPath('.cache/data')).toBe(true);
    expect(shouldIgnoreWatchPath('src/index.ts')).toBe(false);

    const rawProjectDir = path.join(tmpDir, 'watch-proj');
    fs.mkdirSync(path.join(rawProjectDir, 'src'), { recursive: true });
    const projectDir = fs.realpathSync(rawProjectDir);

    const watcher = new FsWatcher();
    try {
      watcher.watchProject('p1', [projectDir]);
      expect(watcher.getRev('p1')).toBe(0);
      expect(watcher.getActiveWatcherCount()).toBeGreaterThan(0);

      // Probe whether the current OS/sandbox permits FSEvents/inotify callbacks without EMFILE
      const watchSupported = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (!settled) {
            settled = true;
            resolve(ok);
          }
        };
        try {
          const probe = fs.watch(projectDir, { persistent: false }, () => {
            probe.close();
            done(true);
          });
          probe.on('error', () => {
            try { probe.close(); } catch { /* ignore */ }
            done(false);
          });
          setTimeout(() => {
            try {
              fs.writeFileSync(path.join(projectDir, 'probe.ts'), 'export const p = 1;\n', 'utf8');
            } catch { /* ignore */ }
          }, 80);
          setTimeout(() => {
            try { probe.close(); } catch { /* ignore */ }
            done(false);
          }, 600);
        } catch {
          done(false);
        }
      });

      if (watchSupported) {
        fs.writeFileSync(path.join(projectDir, 'src', 'hello.ts'), 'export const a = 1;\n', 'utf8');
        const deadline = Date.now() + 2000;
        while (watcher.getRev('p1') === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(watcher.getRev('p1')).toBeGreaterThan(0);
        expect(watcher.getRecentChanges('p1').length).toBeGreaterThan(0);
        expect(watcher.getRecentChanges('p1').length).toBeLessThanOrEqual(30);
      } else {
        // Under EMFILE-restricted sandbox, watcher must not throw or leak handles
        expect(watcher.getRev('p1')).toBeGreaterThanOrEqual(0);
      }
    } finally {
      watcher.disposeAll();
      expect(watcher.getActiveWatcherCount()).toBe(0);
    }
  });

  it('HistoryEngine saves snapshots, skips duplicates and >512KB files, and caps at 20 entries', () => {
    const dataDir = path.join(tmpDir, 'data');
    const engine = new HistoryEngine(dataDir);
    const target = path.join(tmpDir, 'demo.ts');

    // Oversized file is skipped
    const big = 'x'.repeat(HISTORY_MAX_FILE_BYTES + 16);
    expect(engine.saveSnapshot(target, big)).toBeNull();
    expect(engine.list(target)).toEqual([]);

    // First snapshot saved, duplicate deduplicates to the same entry
    const e1 = engine.saveSnapshot(target, 'const v = 1;\n');
    expect(e1).not.toBeNull();
    expect(engine.saveSnapshot(target, 'const v = 1;\n')?.id).toBe(e1!.id);
    expect(engine.list(target).length).toBe(1);
    expect(engine.read(target, e1!.id)?.content).toBe('const v = 1;\n');

    // Exceeding HISTORY_MAX_ENTRIES prunes oldest
    for (let i = 2; i <= HISTORY_MAX_ENTRIES + 5; i++) {
      engine.saveSnapshot(target, `const v = ${i};\n`);
    }
    const list = engine.list(target);
    expect(list.length).toBe(HISTORY_MAX_ENTRIES);
    expect(engine.read(target, e1!.id)).toBeNull();
    expect(engine.read(target, list[0].id)?.content).toBe(`const v = ${HISTORY_MAX_ENTRIES + 5};\n`);
  });

  it('deleteEntry moves to trash by default, supports permanent delete, and blocks escaping root', () => {
    const rootDir = path.join(tmpDir, 'proj');
    const trashDir = path.join(tmpDir, 'trash');
    const dataDir = path.join(tmpDir, 'data-del');
    const outsideFile = path.join(tmpDir, 'outside.txt');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(trashDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'secret', 'utf8');

    const state = new StateStore(dataDir);
    state.addOrActivateProject(rootDir);
    const engine = new FsEngine(state);

    // Root escape blocked
    expect(() => engine.deleteEntry(outsideFile, { trashDir })).toThrow();
    expect(fs.existsSync(outsideFile)).toBe(true);

    // Trash default
    const f1 = path.join(rootDir, 'a.txt');
    fs.writeFileSync(f1, 'hello trash', 'utf8');
    const res1 = engine.deleteEntry(f1, { trashDir });
    expect(res1.ok).toBe(true);
    expect(res1.trashedTo).toBeDefined();
    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.existsSync(res1.trashedTo!)).toBe(true);

    // Collision appends timestamp
    const f1b = path.join(rootDir, 'a.txt');
    fs.writeFileSync(f1b, 'hello trash 2', 'utf8');
    const res1b = engine.deleteEntry(f1b, { trashDir });
    expect(res1b.ok).toBe(true);
    expect(res1b.trashedTo).not.toBe(res1.trashedTo);
    expect(fs.existsSync(res1b.trashedTo!)).toBe(true);

    // Permanent delete bypasses trash
    const f2 = path.join(rootDir, 'perm.txt');
    fs.writeFileSync(f2, 'gone forever', 'utf8');
    const res2 = engine.deleteEntry(f2, { permanent: true, trashDir });
    expect(res2.ok).toBe(true);
    expect(res2.trashedTo).toBeUndefined();
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(path.join(trashDir, 'perm.txt'))).toBe(false);
  });

  it('readFile detects upward .editorconfig and listWorkspaceSymbols finds exported symbols', () => {
    const rootDir = path.join(tmpDir, 'ec-proj');
    const dataDir = path.join(tmpDir, 'data-ec');
    const nested = path.join(rootDir, 'src', 'utils');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, '.editorconfig'),
      [
        'root = true',
        '',
        '[*.ts]',
        'indent_style = space',
        'indent_size = 4',
        'trim_trailing_whitespace = true',
        'insert_final_newline = true',
      ].join('\n'),
      'utf8',
    );
    const tsFile = path.join(nested, 'math.ts');
    fs.writeFileSync(
      tsFile,
      'export function computeTotal(a: number, b: number) { return a + b; }\nexport interface PriceTag { value: number; }\n',
      'utf8',
    );

    const state = new StateStore(dataDir);
    const { project } = state.addOrActivateProject(rootDir);
    const engine = new FsEngine(state);
    const readRes = engine.readFile(tsFile) as unknown as {
      editorConfig?: {
        indentStyle?: string;
        indentSize?: number;
        trimTrailingWhitespace?: boolean;
        insertFinalNewline?: boolean;
      };
    };
    expect(readRes.editorConfig?.indentStyle).toBe('space');
    expect(readRes.editorConfig?.indentSize).toBe(4);
    expect(readRes.editorConfig?.trimTrailingWhitespace).toBe(true);
    expect(readRes.editorConfig?.insertFinalNewline).toBe(true);

    const syms = engine.listWorkspaceSymbols(project, 'compute', 50);
    expect(syms.some((s) => s.name === 'computeTotal')).toBe(true);
  });

  it('GitEngine getFileHistory follows renames and createTag creates a tag', async () => {
    const repoDir = path.join(tmpDir, 'repo');
    const dataDir = path.join(tmpDir, 'data-git');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });

    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);

    fs.writeFileSync(path.join(repoDir, 'old.txt'), 'line 1\n', 'utf8');
    git(['add', 'old.txt']);
    git(['commit', '-m', 'init old.txt']);

    git(['mv', 'old.txt', 'new.txt']);
    fs.writeFileSync(path.join(repoDir, 'new.txt'), 'line 1\nline 2\n', 'utf8');
    git(['add', 'new.txt']);
    git(['commit', '-m', 'rename to new.txt']);

    const state = new StateStore(dataDir);
    state.addOrActivateProject(repoDir);
    const engine = new GitEngine(state, new RepoWriteQueue());
    const history = await engine.getFileHistory(repoDir, 'new.txt', 30);
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(history.some((c) => c.subject.includes('init old.txt'))).toBe(true);

    const tagRes = await engine.createTag(repoDir, 'v0.1.0-test', 'HEAD', 'Batch 6 test tag');
    expect(tagRes.ok).toBe(true);
    const tags = execFileSync('git', ['tag'], { cwd: repoDir, encoding: 'utf8' });
    expect(tags).toContain('v0.1.0-test');
  });

  it('registers all 6 new Batch 6 tools with APP_ONLY_META and valid JSON Schema 2020-12', async () => {
    const dataDir = path.join(tmpDir, 'mcp-data');
    const { mcp, services } = createAgyStudioServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'batch6-test', version: '1.0.0' });
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const publicTools = tools.filter((t) => {
        const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
        return !vis || vis.includes('model');
      });
      expect(publicTools.map((t) => t.name)).toEqual(['open_agy_studio', 'get_agy_studio_context']);

      const names = new Set(tools.map((t) => t.name));
      const requiredBatch6 = [
        'agy_history_list',
        'agy_history_read',
        'agy_history_restore',
        'agy_fs_workspace_symbols',
        'agy_git_file_history',
        'agy_git_create_tag',
      ];
      for (const name of requiredBatch6) {
        expect(names.has(name)).toBe(true);
      }

      for (const t of tools) {
        assertNoDraft07TupleItems(t.inputSchema, t.name);
        if (t.name !== 'open_agy_studio' && t.name !== 'get_agy_studio_context') {
          const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
          expect(vis).toEqual(['app']);
        }
      }
    } finally {
      await client.close();
      services.watcher.disposeAll();
    }
  });
});
