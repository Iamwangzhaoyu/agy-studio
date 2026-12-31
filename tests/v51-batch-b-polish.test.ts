import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');

describe('v5.1 Batch B workbench polish & regression suite', () => {
  it('S-07: Terminal stack error links & error sniffer jump open in Preview Tab by default and support pinned override', () => {
    const term = readSrc('packages/web/src/components/TerminalPanel.tsx');
    const app = readSrc('packages/web/src/App.tsx');
    expect(term).toContain('opts?: { preview?: boolean }');
    expect(term).toContain('{ preview: !(event?.metaKey || event?.ctrlKey) }');
    expect(term).toContain('onClick={() => onOpenFile(detected.absPath!, detected.line, detected.col, { preview: true })}');
    expect(term).toContain('onDblClick={() => onOpenFile(detected.absPath!, detected.line, detected.col, { preview: false })}');
    expect(app).toContain('opts?.preview ?? true');
  });

  it('S-08: Multi-terminal tab supports double-click inline rename, right-click menu, and preserves customTitle on restart', () => {
    const term = readSrc('packages/web/src/components/TerminalPanel.tsx');
    const app = readSrc('packages/web/src/App.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(term).toContain('customTitle?: string');
    expect(term).toContain('renamingSessionId');
    expect(term).toContain('tabCtxMenu');
    expect(term).toContain('重命名终端');
    expect(term).toContain('term-rename-input');
    expect(term).toContain('startRename(');
    expect(term).toContain('commitRename(');
    expect(app).toContain('oldPane.customTitle');
    expect(css).toContain('.term-rename-input');
  });

  it('A-01: FileTree provides full keyboard navigation (ArrowDown/Up/Right/Left, Enter, Space, F2, Delete/Meta+Backspace)', () => {
    const ft = readSrc('packages/web/src/components/FileTree.tsx');
    expect(ft).toContain('handleTreeKeyDown');
    expect(ft).toContain("e.key === 'ArrowRight'");
    expect(ft).toContain("e.key === 'ArrowLeft'");
    expect(ft).toContain("e.key === 'Enter'");
    expect(ft).toContain("e.key === ' '");
    expect(ft).toContain("e.key === 'F2'");
    expect(ft).toContain("e.key === 'Delete'");
    expect(ft).toContain('{ preview: false }');
    expect(ft).toContain('{ preview: true }');
  });

  it('A-02: SourceControl supports keyboard navigation (ArrowDown/Up, Enter, Space stage/unstage) with scrollIntoView', () => {
    const sc = readSrc('packages/web/src/components/SourceControl.tsx');
    expect(sc).toContain('focusedScKey');
    expect(sc).toContain('scRowRefs');
    expect(sc).toContain('flatScRows');
    expect(sc).toContain("e.key === 'ArrowDown' || e.key === 'ArrowUp'");
    expect(sc).toContain("e.key === 'Enter'");
    expect(sc).toContain("e.key === ' '");
    expect(sc).toContain('handleStage(targetRow.file.repoPath');
    expect(sc).toContain('handleUnstage(targetRow.file.repoPath');
  });

  it('A-03: ProblemsPanel includes current-file filter toggle and hover copy button per problem row', () => {
    const bp = readSrc('packages/web/src/components/BottomPanelTabs.tsx');
    const app = readSrc('packages/web/src/App.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(bp).toContain('activeAbsPath?: string');
    expect(bp).toContain('onlyCurrentFile');
    expect(bp).toContain('仅当前文件');
    expect(bp).toContain('bottom-filter-btn');
    expect(bp).toContain('problem-copy-btn');
    expect(app).toContain('activeAbsPath={focusedTab?.absPath}');
    expect(css).toContain('.bottom-filter-btn');
    expect(css).toContain('.problem-row .problem-copy-btn');
  });

  it('A-04: WebPreviewTab supports Back/Forward history stack (max 30) and Copy URL button', () => {
    const wp = readSrc('packages/web/src/components/WebPreviewTab.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(wp).toContain('historyStack');
    expect(wp).toContain('historyIdx');
    expect(wp).toContain('handleBack');
    expect(wp).toContain('handleForward');
    expect(wp).toContain('30');
    expect(wp).toContain('CopyIcon');
    expect(wp).toContain('web-preview-nav-btn');
    expect(css).toContain('.web-preview-nav-btn:disabled');
  });

  it('A-05: Image previewers display natural resolution W × H and support +/-/0/r/R keyboard controls', () => {
    const up = readSrc('packages/web/src/components/UniversalPreview.tsx');
    const ce = readSrc('packages/web/src/components/CodeEditor.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(up).toContain('imgNatural');
    expect(up).toContain('uprev-img-dim');
    expect(up).toContain('{imgNatural.w} × {imgNatural.h}');
    expect(up).toContain("e.key === 'r' || e.key === 'R'");
    expect(ce).toContain("e.key === 'r' || e.key === 'R'");
    expect(ce).toContain('{imgNatural.w} × {imgNatural.h}');
    expect(css).toContain('.uprev-img-dim');
  });

  it('A-06: Markdown split preview uses bidirectional proportional sync scroll with 120ms anti-loop syncSourceRef lock', () => {
    const ce = readSrc('packages/web/src/components/CodeEditor.tsx');
    expect(ce).toContain('syncSourceRef');
    expect(ce).toContain('scheduleReleaseMdSyncLock');
    expect(ce).toContain('120');
    expect(ce).toContain("syncSourceRef.current === 'preview'");
    expect(ce).toContain("syncSourceRef.current === 'editor'");
    expect(ce).not.toContain('mdSyncLockRef');
  });

  it('B-01: EditorTabs empty bar double-click triggers QuickOpen in App.tsx', () => {
    const et = readSrc('packages/web/src/components/EditorTabs.tsx');
    const app = readSrc('packages/web/src/App.tsx');
    expect(et).toContain('onEmptyBarDoubleClick?: () => void');
    expect(et).toContain('e.target === e.currentTarget');
    expect(app).toContain('onEmptyBarDoubleClick=');
  });

  it('B-02: ProjectTabs supports horizontal mouse wheel scrolling on project bar and top nav tabs', () => {
    const pt = readSrc('packages/web/src/components/ProjectTabs.tsx');
    expect(pt).toContain('handleHorizontalWheel');
    expect(pt).toContain('el.scrollLeft += e.deltaY');
  });

  it('B-05: SearchPanel preserves scrollTop and advances selectedKey after single replace', () => {
    const sp = readSrc('packages/web/src/components/SearchPanel.tsx');
    expect(sp).toContain('flatVisibleRef');
    expect(sp).toContain('prevScrollTop');
    expect(sp).toContain('scrollRef.current.scrollTop = prevScrollTop');
    expect(sp).toContain('requestAnimationFrame');
  });

  it('Zero UI Emoji regression check across all modified Batch B components', () => {
    const files = [
      'packages/web/src/components/EditorTabs.tsx',
      'packages/web/src/components/ProjectTabs.tsx',
      'packages/web/src/components/WebPreviewTab.tsx',
      'packages/web/src/components/BottomPanelTabs.tsx',
      'packages/web/src/components/SearchPanel.tsx',
      'packages/web/src/components/UniversalPreview.tsx',
      'packages/web/src/components/FileTree.tsx',
      'packages/web/src/components/SourceControl.tsx',
      'packages/web/src/components/TerminalPanel.tsx',
      'packages/web/src/components/CodeEditor.tsx',
    ];
    const emojiRe = /\p{Emoji_Presentation}/u;
    for (const f of files) {
      const content = readSrc(f);
      expect(emojiRe.test(content), `Unexpected emoji in ${f}`).toBe(false);
    }
  });
});
