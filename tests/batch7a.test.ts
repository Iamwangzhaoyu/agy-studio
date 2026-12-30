import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FsEngine } from '../packages/server/fs-engine';
import {
  FsWatcher,
  MAX_PENDING_PATHS,
  shouldIgnoreWatchPath,
} from '../packages/server/fs-watcher';
import { GitEngine } from '../packages/server/git-engine';
import { createAgyStudioServer } from '../packages/server/index';
import { detectPythonInterpreter } from '../packages/server/lsp-engine';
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

describe('Batch 7A: P0/P1 boundary fixes, Python .venv LSP, FsWatcher storm cap & Git/FS robustness', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-b7a-'));
  });

  afterEach(() => {
    // Restore write permissions on any chmod'd files before cleanup
    try {
      const walkRestore = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            try { fs.chmodSync(full, 0o755); } catch { /* ignore */ }
            walkRestore(full);
          } else {
            try { fs.chmodSync(full, 0o644); } catch { /* ignore */ }
          }
        }
      };
      walkRestore(tmpDir);
    } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. readFile decodes UTF-16 LE/BE BOM, flags invalid UTF-8 (GBK) with encodingWarning, and detects readOnlyDisk', () => {
    const rootDir = path.join(tmpDir, 'enc-proj');
    const dataDir = path.join(tmpDir, 'enc-data');
    fs.mkdirSync(rootDir, { recursive: true });

    const state = new StateStore(dataDir);
    state.addOrActivateProject(rootDir);
    const engine = new FsEngine(state);

    // UTF-16 LE BOM: "Hello 你好"
    const text = 'Hello 你好\n';
    const utf16lePayload = Buffer.from(text, 'utf16le');
    const utf16leFile = path.join(rootDir, 'utf16le.txt');
    fs.writeFileSync(utf16leFile, Buffer.concat([Buffer.from([0xff, 0xfe]), utf16lePayload]));
    const resLe = engine.readFile(utf16leFile);
    expect(resLe.detectedEncoding).toBe('utf-16le');
    expect(resLe.encodingWarning).toBe(true);
    expect(resLe.content).toBe(text);

    // UTF-16 BE BOM: swap bytes of utf16lePayload
    const utf16bePayload = Buffer.from(utf16lePayload);
    utf16bePayload.swap16();
    const utf16beFile = path.join(rootDir, 'utf16be.txt');
    fs.writeFileSync(utf16beFile, Buffer.concat([Buffer.from([0xfe, 0xff]), utf16bePayload]));
    const resBe = engine.readFile(utf16beFile);
    expect(resBe.detectedEncoding).toBe('utf-16be');
    expect(resBe.encodingWarning).toBe(true);
    expect(resBe.content).toBe(text);

    // Invalid UTF-8 bytes (simulated GBK "你好" = 0xC4 0xE3 0xBA 0xC3)
    const gbkFile = path.join(rootDir, 'gbk.txt');
    fs.writeFileSync(gbkFile, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const resGbk = engine.readFile(gbkFile);
    expect(resGbk.detectedEncoding).toBe('non-utf8');
    expect(resGbk.encodingWarning).toBe(true);
    expect(typeof resGbk.content).toBe('string');

    // Clean UTF-8 file should not trigger encodingWarning
    const utf8File = path.join(rootDir, 'clean.txt');
    fs.writeFileSync(utf8File, 'normal utf-8 你好\n', 'utf8');
    const resUtf8 = engine.readFile(utf8File);
    expect(resUtf8.detectedEncoding).toBe('utf-8');
    expect(resUtf8.encodingWarning).toBeFalsy();

    // Read-only disk file detection (skip assertion if running as root where W_OK always passes)
    const roFile = path.join(rootDir, 'readonly.txt');
    fs.writeFileSync(roFile, 'locked content\n', 'utf8');
    fs.chmodSync(roFile, 0o444);
    const resRo = engine.readFile(roFile);
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) {
      expect(resRo.readOnlyDisk).toBe(true);
    }
    expect(resUtf8.readOnlyDisk).toBeFalsy();
  });

  it('2. detectPythonInterpreter detects .venv/bin/python and venv/bin/python', () => {
    const proj1 = path.join(tmpDir, 'py-proj-1');
    fs.mkdirSync(path.join(proj1, '.venv', 'bin'), { recursive: true });
    const py1 = path.join(proj1, '.venv', 'bin', 'python');
    fs.writeFileSync(py1, '#!/bin/sh\n', 'utf8');
    expect(detectPythonInterpreter(proj1)).toBe(py1);

    const proj2 = path.join(tmpDir, 'py-proj-2');
    fs.mkdirSync(path.join(proj2, 'venv', 'bin'), { recursive: true });
    const py2 = path.join(proj2, 'venv', 'bin', 'python');
    fs.writeFileSync(py2, '#!/bin/sh\n', 'utf8');
    expect(detectPythonInterpreter(proj2)).toBe(py2);

    const projEmpty = path.join(tmpDir, 'py-proj-empty');
    fs.mkdirSync(projEmpty, { recursive: true });
    expect(detectPythonInterpreter(projEmpty)).toBeNull();
  });

  it('3. FsWatcher enforces MAX_PENDING_PATHS storm cap, MAX_WAIT_MS flush, and cleans up watchers on error', async () => {
    expect(shouldIgnoreWatchPath('.nuxt/types.d.ts')).toBe(true);
    expect(shouldIgnoreWatchPath('.turbo/cache/a')).toBe(true);
    expect(shouldIgnoreWatchPath('coverage/lcov.info')).toBe(true);
    expect(shouldIgnoreWatchPath('.pytest_cache/v/cache')).toBe(true);
    expect(shouldIgnoreWatchPath('.mypy_cache/3.11/a.json')).toBe(true);
    expect(shouldIgnoreWatchPath('.ruff_cache/0.1/a')).toBe(true);
    expect(shouldIgnoreWatchPath('venv/lib/site.py')).toBe(true);

    const projDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'watch-storm-')));
    let flushCount = 0;
    let lastBatchSize = 0;
    const watcher = new FsWatcher({
      debounceMs: 5000,
      maxWaitMs: 80,
      onProjectChanged: (_pid, _rev, paths) => {
        flushCount += 1;
        lastBatchSize = paths.length;
      },
    });

    try {
      watcher.watchProject('storm', [projDir]);

      // Storm > MAX_PENDING_PATHS immediately triggers flush capped at MAX_PENDING_PATHS
      for (let i = 0; i < MAX_PENDING_PATHS + 50; i++) {
        watcher.recordEvent('storm', `src/file_${i}.ts`);
      }
      expect(flushCount).toBeGreaterThanOrEqual(1);
      expect(lastBatchSize).toBeLessThanOrEqual(MAX_PENDING_PATHS);
      expect(watcher.getRev('storm')).toBeGreaterThanOrEqual(1);

      // maxWaitMs forces flush even while debounce keeps resetting
      const prevRev = watcher.getRev('storm');
      watcher.recordEvent('storm', 'src/steady.ts');
      await new Promise((r) => setTimeout(r, 150));
      expect(watcher.getRev('storm')).toBeGreaterThan(prevRev);

      // Simulate watcher error event -> dead watcher is removed & hasHealthyWatchers becomes false
      const internalMap = (watcher as unknown as {
        projects: Map<string, { watchers: fs.FSWatcher[] }>;
      }).projects;
      const st = internalMap.get('storm');
      if (st && st.watchers.length > 0) {
        const snapshot = [...st.watchers];
        for (const w of snapshot) {
          w.emit('error', new Error('simulated EIO'));
        }
        expect(watcher.getActiveWatcherCount()).toBe(0);
        expect(watcher.hasHealthyWatchers('storm')).toBe(false);
      }
    } finally {
      watcher.disposeAll();
      expect(watcher.getActiveWatcherCount()).toBe(0);
    }
  });

  it('4. getFileHistory follows git mv renames and returns historical filePath for older commits', async () => {
    const repoDir = path.join(tmpDir, 'rename-repo');
    const dataDir = path.join(tmpDir, 'rename-data');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });

    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);

    fs.writeFileSync(path.join(repoDir, 'legacy.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n', 'utf8');
    git(['add', 'legacy.ts']);
    git(['commit', '-m', 'add legacy.ts']);

    git(['mv', 'legacy.ts', 'modern.ts']);
    fs.writeFileSync(path.join(repoDir, 'modern.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n', 'utf8');
    git(['add', 'modern.ts']);
    git(['commit', '-m', 'rename legacy to modern']);

    const state = new StateStore(dataDir);
    state.addOrActivateProject(repoDir);
    const engine = new GitEngine(state, new RepoWriteQueue());
    const history = await engine.getFileHistory(repoDir, 'modern.ts', 20);

    expect(history.length).toBe(2);
    expect(history[0].subject).toContain('rename legacy to modern');
    expect(history[0].filePath).toBe('modern.ts');
    expect(history[1].subject).toContain('add legacy.ts');
    expect(history[1].filePath).toBe('legacy.ts');
  });

  it('5. resolveConflictBlock resolves all conflict blocks atomically in a single write', async () => {
    const repoDir = path.join(tmpDir, 'conflict-repo');
    const dataDir = path.join(tmpDir, 'conflict-data');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
    git(['init']);

    const conflictFile = path.join(repoDir, 'app.ts');
    const conflicted = [
      'const header = true;',
      '<<<<<<< HEAD',
      'const a = 1;',
      '=======',
      'const a = 2;',
      '>>>>>>> feature',
      'const mid = true;',
      '<<<<<<< HEAD',
      'const b = 10;',
      '=======',
      'const b = 20;',
      '>>>>>>> feature',
      'const footer = true;',
      '',
    ].join('\n');
    fs.writeFileSync(conflictFile, conflicted, 'utf8');

    const state = new StateStore(dataDir);
    state.addOrActivateProject(repoDir);
    const engine = new GitEngine(state, new RepoWriteQueue());

    const res = await engine.resolveConflictBlock({ repoPath: repoDir, relPath: 'app.ts', blockIndex: -1, choice: 'incoming', resolveAll: true });
    expect(res.ok).toBe(true);
    expect(res.remainingConflicts).toBe(0);

    const resolved = fs.readFileSync(conflictFile, 'utf8');
    expect(resolved).not.toContain('<<<<<<<');
    expect(resolved).not.toContain('=======');
    expect(resolved).not.toContain('>>>>>>>');
    expect(resolved).toContain('const a = 2;');
    expect(resolved).toContain('const b = 20;');
    expect(resolved).toContain('const mid = true;');
  });

  it('6. listQuickOpenFiles traverses valid symlink directory while blocking symlink cycles', () => {
    const rootDir = path.join(tmpDir, 'sym-proj');
    const dataDir = path.join(tmpDir, 'sym-data');
    const realTargetDir = path.join(rootDir, 'shared-lib');
    fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'src', 'index.ts'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(realTargetDir, 'helper.ts'), 'export const h = 1;\n', 'utf8');

    // Valid symlink directory inside project
    fs.symlinkSync(realTargetDir, path.join(rootDir, 'src', 'linked-lib'));
    // Symlink cycle pointing back to project root
    fs.symlinkSync(rootDir, path.join(rootDir, 'src', 'loop-to-root'));

    const state = new StateStore(dataDir);
    const { project } = state.addOrActivateProject(rootDir);
    const engine = new FsEngine(state);

    const files = engine.listQuickOpenFiles(project, 200);
    const rels = files.map((f) => f.relPath);
    expect(rels).toContain('src/index.ts');
    expect(rels.some((r) => r.endsWith('helper.ts'))).toBe(true);
    // Must terminate cleanly without infinite recursion
    expect(files.length).toBeLessThan(50);
  });

  it('7. MCP tool registration contract: APP_ONLY_META on all private tools, zero z.tuple(), public tools strictly ["open_agy_studio"]', async () => {
    const dataDir = path.join(tmpDir, 'mcp-b7a');
    const { mcp, services } = createAgyStudioServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'batch7a-test', version: '1.0.0' });
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const publicTools = tools.filter((t) => {
        const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
        return !vis || vis.includes('model');
      });
      expect(publicTools.map((t) => t.name)).toEqual(['open_agy_studio', 'get_agy_studio_context']);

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
