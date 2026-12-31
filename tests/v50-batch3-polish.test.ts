import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { injectPreviewInspectorScript } from '../packages/server/sidecar';
import { t } from '../packages/web/src/i18n';

const ROOT = resolve(__dirname, '..');

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (name.endsWith('.tsx') || name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('v5.0 Batch 3 [P2-1] — Global Zero-Emoji UI Gate', () => {
  it('contains zero UI-rendering Emoji glyphs across components, App.tsx, and i18n.ts', () => {
    const forbiddenEmojiRe = /[👁⚠⚡📎📁📄✨🔥🚀✅❌]|[\u{1F300}-\u{1FAFF}]/u;
    const files = [
      ...walkTsFiles(resolve(ROOT, 'packages/web/src/components')),
      resolve(ROOT, 'packages/web/src/App.tsx'),
      resolve(ROOT, 'packages/web/src/i18n.ts'),
    ];
    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (forbiddenEmojiRe.test(line)) {
          violations.push(`${file.replace(ROOT + '/', '')}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations, `Found residual UI emojis:\n${violations.join('\n')}`).toEqual([]);
  });
});

describe('v5.0 Batch 3 [P2-2] — WebPreviewTab Proxy <base> & SPA Hash Route Guard', () => {
  const origin = 'http' + '://localhost:5173';

  it('injects <base href> when absent and preserves existing <base> without duplicating', () => {
    const plainHtml = '<!doctype html><html><head><title>App</title></head><body><a href="#section">Go</a></body></html>';
    const injected = injectPreviewInspectorScript(plainHtml, origin);
    expect(injected).toContain(`<base href="${origin}/">`);

    const withBase = '<!doctype html><html><head><base href="/sub/"><title>App</title></head><body></body></html>';
    const injectedWithBase = injectPreviewInspectorScript(withBase, origin);
    const baseMatches = injectedWithBase.match(/<base\b/gi) || [];
    expect(baseMatches).toHaveLength(1);
    expect(injectedWithBase).toContain('<base href="/sub/">');
  });

  it('intercepts same-origin links through /api/preview-proxy while excluding #hash anchors', () => {
    const html = '<html><head></head><body><a href="/about">About</a><a href="#top">Top</a></body></html>';
    const injected = injectPreviewInspectorScript(html, origin);
    expect(injected).toContain("raw.charAt(0)==='#'");
    expect(injected).toContain('/api/preview-proxy?target=');
    expect(injected).toContain('u.origin!==origin');
  });
});

describe('v5.0 Batch 3 — Command Palette 30+ Actions & MRU Sorting', () => {
  it('registers 30+ grouped commands covering AI, Git, View, and File in App.tsx and supports MRU in QuickOpen', () => {
    const appSrc = readFileSync(resolve(ROOT, 'packages/web/src/App.tsx'), 'utf8');
    const idMatches = appSrc.match(/\{\s*id:\s*'[^']+',\s*group:\s*'(?:AI|Git|View|File)'/g) || [];
    expect(idMatches.length).toBeGreaterThanOrEqual(30);
    expect(appSrc).toContain("id: 'ai-review-last-turn'");
    expect(appSrc).toContain("id: 'ai-submit-batch-review'");
    expect(appSrc).toContain("id: 'git-fetch-all'");
    expect(appSrc).toContain("id: 'git-pull-all'");
    expect(appSrc).toContain("id: 'zen-review'");
    expect(appSrc).toContain("id: 'open-local-preview'");

    const qoSrc = readFileSync(resolve(ROOT, 'packages/web/src/components/QuickOpen.tsx'), 'utf8');
    expect(qoSrc).toContain('CMD_MRU_KEY');
    expect(qoSrc).toContain('.slice(0, 8)');
    expect(qoSrc).toContain('qo-section-header');
    expect(qoSrc).toContain('qo-cmd-group');
    expect(qoSrc).toContain('<EyeIcon');
  });
});

describe('v5.0 Batch 3 — Multi-Repo Summary Bar & en-US Bilingual Polish', () => {
  it('renders cross-repo summary bar and conflict jump pill in SourceControl.tsx', () => {
    const scSrc = readFileSync(resolve(ROOT, 'packages/web/src/components/SourceControl.tsx'), 'utf8');
    expect(scSrc).toContain('sc-multi-summary-bar');
    expect(scSrc).toContain('sc-multi-conflict-pill');
    expect(scSrc).toContain('focusRepoCard');
    expect(scSrc).toContain('sc-repo-highlight');
  });

  it('provides clean en-US translations for core Batch 2/3 interactions without emojis', () => {
    expect(t('en-US', 'aiWriteCommit')).toBe('AI Commit Msg');
    expect(t('en-US', 'zenReviewEnter')).toContain('Zen Review');
    expect(t('en-US', 'submitBatchReview')).toBe('Submit Review to AI');
    expect(t('en-US', 'cartSigMode')).toBe('Signatures');
    expect(t('en-US', 'scMultiSummaryClean')).toBe('All repositories clean');
    expect(t('zh-CN', 'aiWriteCommit')).toBe('AI 写 Commit');
  });
});
