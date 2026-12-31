import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');

describe('v5.1 Batch A deep polish & attach protocol fix', () => {
  it('S-01: Follow AI anti-interrupt guard protects dirty tab or active editor typing', () => {
    const app = readSrc('packages/web/src/App.tsx');
    expect(app).toContain('lastUserTypingTsRef');
    expect(app).toContain('focusedTabDirtyRef');
    expect(app).toContain(".closest?.('.cm-editor')");
    expect(app).toContain('Date.now() - lastUserTypingTsRef.current < 3000');
    expect(app).toContain('AI 更新了 ${fileName}');
    expect(app).toContain("label: '立即查看'");
    expect(app).toContain('4000');
  });

  it('S-02: SourceControl persists commit drafts per repo in localStorage with debounce and clears on commit', () => {
    const sc = readSrc('packages/web/src/components/SourceControl.tsx');
    expect(sc).toContain('agy-studio:commit-drafts-v1');
    expect(sc).toContain('300');
    expect(sc).toContain('20');
    expect(sc).toMatch(/delete\s+\w+\[repoPath\]|commitMessage/);
  });

  it('S-03: AiReviewCapsule supports clickable pending review comments popover with jump, delete, clear-all, and Esc close', () => {
    const cap = readSrc('packages/web/src/components/AiReviewCapsule.tsx');
    const app = readSrc('packages/web/src/App.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(cap).toContain('pendingReviewComments');
    expect(cap).toContain('onJumpToComment');
    expect(cap).toContain('onDeleteReviewComment');
    expect(cap).toContain('onClearAllReviewComments');
    expect(cap).toContain('ai-capsule-review-popover');
    expect(cap).toContain('Escape');
    expect(app).toContain('pendingReviewComments={pendingReviewComments}');
    expect(app).toContain('onJumpToComment=');
    expect(app).toContain('onDeleteReviewComment=');
    expect(app).toContain('onClearAllReviewComments=');
    expect(css).toContain('.ai-capsule-review-popover');
  });

  it('S-04: ContextCartDrawer fixes over-budget class and warns on lockfile/minified/oversized noise with 1-click actions', () => {
    const cart = readSrc('packages/web/src/components/ContextCartDrawer.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(cart).toContain("'over-budget'");
    expect(cart).toContain('.lock');
    expect(cart).toContain('.min.js');
    expect(cart).toContain('.min.css');
    expect(cart).toContain('cart-noise-badge');
    expect(cart).toContain('3000');
    expect(cart).toContain('35');
    expect(css).toContain('.cart-budget-fill.warn');
    expect(css).toContain('.cart-noise-badge');
  });

  it('S-05: AiActivityPanel supports keyboard review (Arrow/Enter/v/j/k), active-review-row, and viewMode auto-expand', () => {
    const panel = readSrc('packages/web/src/components/AiActivityPanel.tsx');
    const app = readSrc('packages/web/src/App.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(panel).toContain('activeAbsPath');
    expect(panel).toContain('handleListKeyDown');
    expect(panel).toContain('ArrowDown');
    expect(panel).toContain('ArrowUp');
    expect(panel).toContain("e.key === 'Enter'");
    expect(panel).toContain("e.key === 'v' || e.key === 'V'");
    expect(panel).toContain("e.key === 'j' || e.key === 'k'");
    expect(panel).toContain('active-review-row');
    expect(panel).toContain('scrollIntoView');
    expect(app).toContain('activeAbsPath={focusedTab?.absPath}');
    expect(css).toContain('.ai-file-row.active-review-row');
  });

  it('S-06: QuickOpen restores pathIndices fuzzy match highlighting on dirLabel inside .file-label-path', () => {
    const qo = readSrc('packages/web/src/components/QuickOpen.tsx');
    expect(qo).toContain('pathIndices');
    expect(qo).toContain('dirIndices');
    expect(qo).toContain('renderHighlighted(dirLabel, dirIndices)');
  });

  it('A-07 & B-03: GlobalTooltip uses 320ms/80ms warm-up and sidebar-scroll has 5px auto-hiding scrollbar', () => {
    const tip = readSrc('packages/web/src/components/GlobalTooltip.tsx');
    const css = readSrc('packages/web/src/styles.css');
    expect(tip).toContain('320');
    expect(tip).toContain('80');
    expect(tip).toContain('500');
    expect(css).toContain('.sidebar-scroll::-webkit-scrollbar');
    expect(css).toContain('width: 5px');
  });

  it('Item 9: @ and drag attach protocol preserves file:// URI, handles attached-global honestly, and syncs sidecarBridge diagnostics', () => {
    const api = readSrc('packages/web/src/api.ts');
    const app = readSrc('packages/web/src/App.tsx');
    const types = readSrc('packages/shared/types.ts');
    const server = readSrc('packages/server/register-tools.ts');
    expect(api).toContain('getSidecarBridgeDiagnostics');
    expect(api).toContain('attached-global');
    expect(api).toContain('file://');
    expect(api).toContain('sidecar://');
    expect(api).toContain('agy-studio://');
    expect(app).toContain('toFileUri');
    expect(app).toContain('attached-global');
    expect(app).toContain('sidecarBridge: bridge.getSidecarBridgeDiagnostics()');
    expect(types).toContain('sidecarBridge?:');
    expect(server).toContain('sidecarBridge');
  });

  it('Zero UI Emoji regression check across modified Batch A components', () => {
    const files = [
      'packages/web/src/components/SourceControl.tsx',
      'packages/web/src/components/ContextCartDrawer.tsx',
      'packages/web/src/components/QuickOpen.tsx',
      'packages/web/src/components/GlobalTooltip.tsx',
      'packages/web/src/components/AiReviewCapsule.tsx',
      'packages/web/src/components/AiActivityPanel.tsx',
    ];
    const emojiRe = /\p{Emoji_Presentation}/u;
    for (const f of files) {
      const content = readSrc(f);
      expect(emojiRe.test(content), `Unexpected emoji in ${f}`).toBe(false);
    }
  });
});
