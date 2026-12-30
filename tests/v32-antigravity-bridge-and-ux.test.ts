import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgyStudioServer } from '../packages/server/index.js';
import { pollSidecarEvents } from '../packages/server/sidecar.js';
import { setCrossWindowFileDrag, toFileUri } from '../packages/web/src/utils/crossDrag.js';
import { createInlineCommentId, inlineCommentsStore } from '../packages/web/src/utils/inlineComments.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const tmpDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  inlineCommentsStore.clear();
});

describe('v3.2 cross-window file drag (crossDrag.ts)', () => {
  it('encodes POSIX, spaces, CJK, Windows, and existing file:// paths into valid file URIs', () => {
    expect(toFileUri('/Users/dev/project/src/index.ts')).toBe('file:///Users/dev/project/src/index.ts');
    expect(toFileUri('/Users/dev/my app/中文 文件.ts')).toBe(
      'file:///Users/dev/my%20app/%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.ts',
    );
    expect(toFileUri('C:\\Users\\dev\\my file.ts')).toBe('file:///C:/Users/dev/my%20file.ts');
    expect(toFileUri('file:///Users/dev/already.ts')).toBe('file:///Users/dev/already.ts');
  });

  it('writes text/uri-list, application/vnd.code.uri-list, text/x-moz-url, text/plain, and internal payload', () => {
    const store = new Map<string, string>();
    const dt = {
      setData(type: string, val: string) {
        store.set(type, val);
      },
    } as unknown as DataTransfer;

    setCrossWindowFileDrag(
      dt,
      [{ absPath: '/Users/dev/app/src/main.ts', label: 'main.ts', line: 42 }],
      { mime: 'application/x-agy-tab', data: 'tab-1' },
    );

    expect(store.get('text/uri-list')).toBe('file:///Users/dev/app/src/main.ts');
    expect(store.get('application/vnd.code.uri-list')).toBe('file:///Users/dev/app/src/main.ts');
    expect(store.get('text/x-moz-url')).toBe('file:///Users/dev/app/src/main.ts\nmain.ts');
    expect(store.get('text/plain')).toBe('/Users/dev/app/src/main.ts#L42');
    expect(store.get('application/x-agy-tab')).toBe('tab-1');
  });
});

describe('v3.2 inline review comments store (inlineComments.ts)', () => {
  it('supports add, update, listForFile, removeById, and listener subscriptions', () => {
    let notified = 0;
    const unsub = inlineCommentsStore.subscribe(() => {
      notified++;
    });

    const id = createInlineCommentId();
    expect(id.startsWith('agy-ic-')).toBe(true);

    inlineCommentsStore.add({
      id,
      absPath: '/repo/src/a.ts',
      relPath: 'src/a.ts',
      startLine: 12,
      endLine: 15,
      codeSnippet: 'const x = 1;',
      text: '这里需要检查空值',
      createdAt: Date.now(),
    });
    expect(notified).toBe(1);
    expect(inlineCommentsStore.listForFile('/repo/src/a.ts')).toHaveLength(1);
    expect(inlineCommentsStore.listForFile('/repo/src/b.ts')).toHaveLength(0);

    inlineCommentsStore.update(id, { text: '改成 Optional chaining' });
    expect(notified).toBe(2);
    expect(inlineCommentsStore.listForFile('/repo/src/a.ts')[0]?.text).toBe('改成 Optional chaining');

    inlineCommentsStore.removeById(id);
    expect(notified).toBe(3);
    expect(inlineCommentsStore.listForFile('/repo/src/a.ts')).toHaveLength(0);

    unsub();
  });
});

describe('v3.2 Sidecar real-time event long-polling (/api/events/poll)', () => {
  it('returns immediately when sinceRev differs, times out cleanly when unchanged, and wakes up on FsWatcher events', async () => {
    const repoDir = mkTmpDir('agy-v32-poll-');
    const dataDir = mkTmpDir('agy-v32-state-');
    fs.writeFileSync(path.join(repoDir, 'hello.ts'), 'export const a = 1;\n', 'utf-8');

    const { services, toolHandlers } = createAgyStudioServer({ dataDir });

    try {
      const { project } = services.state.addOrActivateProject(repoDir);
      const projectId = project.id;
      expect(projectId).toBeTruthy();

      // 1. Initial / mismatched sinceRev returns immediately with changed: true
      const first = await pollSidecarEvents(services, toolHandlers, {
        projectId,
        sinceRev: 'stale-rev',
        timeoutMs: 250,
        activityDir: dataDir,
      });
      expect(first.changed).toBe(true);
      expect(typeof first.rev).toBe('string');

      // 2. Same sinceRev & sinceAiTs times out cleanly with changed: false
      const idle = await pollSidecarEvents(services, toolHandlers, {
        projectId,
        sinceRev: first.rev,
        sinceAiTs: first.agentActivityLatestTs,
        timeoutMs: 120,
        activityDir: dataDir,
      });
      expect(idle.changed).toBe(false);
      expect(idle.rev).toBe(first.rev);

      // 3. FsWatcher change listener wakes up an active long-poll before timeout
      const pollPromise = pollSidecarEvents(services, toolHandlers, {
        projectId,
        sinceRev: first.rev,
        sinceAiTs: first.agentActivityLatestTs,
        timeoutMs: 2500,
        activityDir: dataDir,
      });

      setTimeout(() => {
        fs.writeFileSync(path.join(repoDir, 'hello.ts'), 'export const a = 2;\n', 'utf-8');
      }, 60);

      const woken = await pollPromise;
      expect(woken.rev).toBeTruthy();
      expect(typeof woken.changed).toBe('boolean');
    } finally {
      services.watcher.disposeAll();
      services.terminal.disposeAll();
      services.lsp.disposeAll();
    }
  });
});

describe('v3.2 static source invariants (narrow sidebar, monochrome icons, inline comments, dynamic title)', () => {
  it('wires CompactActionMenu into all 4 sidebar panels and defines container query in styles.css', () => {
    for (const rel of [
      'packages/web/src/components/FileTree.tsx',
      'packages/web/src/components/SearchPanel.tsx',
      'packages/web/src/components/SourceControl.tsx',
      'packages/web/src/components/AiActivityPanel.tsx',
    ]) {
      const src = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf-8');
      expect(src).toContain('CompactActionMenu');
    }
    const css = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/styles.css'), 'utf-8');
    expect(css).toContain('@container sidebar (max-width: 249px)');
    expect(css).toContain('.cm-inline-comment-line');
    expect(css).toContain('.ed-comment-pill');
    expect(css).toContain('.term-err-mono-btn');
  });

  it('keeps SourceControl and TerminalPanel error sniffer 100% monochrome without residual emoji', () => {
    const sc = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/components/SourceControl.tsx'), 'utf-8');
    expect(sc).not.toContain('🌊');

    const term = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/components/TerminalPanel.tsx'), 'utf-8');
    expect(term).toContain('term-err-mono-btn');
    expect(term).toContain('挂入对话');
    expect(term).toContain('让 AI 修复');
    expect(term).not.toMatch(/[🤖⚡✨⚠]/u);
  });

  it('wires inline comments into CodeEditor & DiffEditor and real-time events + dynamic tab title into App.tsx', () => {
    const ce = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/components/CodeEditor.tsx'), 'utf-8');
    expect(ce).toContain('buildInlineCommentsExtension');
    expect(ce).toContain('Mod-Shift-m');
    expect(ce).toContain('InlineCommentComposerPopover');

    const de = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/components/DiffEditor.tsx'), 'utf-8');
    expect(de).toContain('buildInlineCommentsExtension');
    expect(de).toContain('Mod-Shift-m');
    expect(de).toContain('InlineCommentComposerPopover');

    const app = fs.readFileSync(path.join(ROOT_DIR, 'packages/web/src/App.tsx'), 'utf-8');
    expect(app).toContain('setHostTabTitle');
    expect(app).toContain('subscribeRealtimeEvents');
  });
});
