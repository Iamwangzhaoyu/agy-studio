import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CONTEXT_WINDOW_TOKENS,
  computeTokenBudget,
  extractCompactSignaturesFromSource,
  formatBudgetLabel,
} from '../packages/web/src/utils/tokenEstimate';
import {
  formatBatchReviewPrompt,
  inlineCommentsStore,
  type InlineReviewComment,
} from '../packages/web/src/utils/inlineComments';
import {
  extractTerminalDiagnosticBatch,
  formatTerminalDiagnosticBatchPrompt,
} from '../packages/web/src/utils/errorStackParser';
import { detectCartItemFilePath } from '../packages/web/src/components/ContextCartDrawer';

const ROOT = resolve(__dirname, '..');

describe('v5.0 Batch 2 — Context Cart 2.0 (Token Budget & Signature Compaction)', () => {
  it('computes 128k token budget ratio and warning threshold (>70%) accurately', () => {
    expect(CONTEXT_WINDOW_TOKENS).toBe(128_000);
    const low = computeTokenBudget(10_000);
    expect(low.warning).toBe(false);
    expect(low.pct).toBeCloseTo(7.8, 1);
    expect(formatBudgetLabel(low.tokens)).toContain('/ 128k tokens');

    const high = computeTokenBudget(95_000);
    expect(high.warning).toBe(true);
    expect(high.pct).toBeGreaterThan(70);
  });

  it('extracts compact signatures from TypeScript/Python/Rust source as fallback', () => {
    const tsCode = [
      'import { foo } from "./foo";',
      'export interface UserProfile {',
      '  id: string;',
      '  name: string;',
      '}',
      'export async function loadProfile(id: string): Promise<UserProfile> {',
      '  const x = 1;',
      '  const y = 2;',
      '  return { id, name: String(x + y) };',
      '}',
    ].join('\n');
    const compact = extractCompactSignaturesFromSource(tsCode);
    expect(compact).toContain('export interface UserProfile');
    expect(compact).toContain('export async function loadProfile');
    expect(compact.length).toBeLessThan(tsCode.length);
  });

  it('detects file paths from Context Cart items for signature extraction toggle', () => {
    expect(detectCartItemFilePath({ label: 'File: src/app.ts', text: 'const a = 1;' })).toBe('src/app.ts');
    expect(detectCartItemFilePath({ label: 'Snippet', text: 'const a = 1;', absPath: '/repo/src/index.tsx' })).toBe(
      '/repo/src/index.tsx',
    );
    expect(detectCartItemFilePath({ label: 'Problems (3)', text: 'TS2322: error' })).toBeNull();
  });
});

describe('v5.0 Batch 2 — PR-Style Batch Review Submit + Scope Lock Notice', () => {
  beforeEach(() => {
    inlineCommentsStore.clear();
  });

  it('tracks pending vs submitted status on inline comments', () => {
    inlineCommentsStore.add({
      id: 't1',
      absPath: '/repo/src/a.ts',
      relPath: 'src/a.ts',
      startLine: 10,
      endLine: 12,
      codeSnippet: 'const a = 1;',
      text: 'rename variable',
      createdAt: 1000,
    });
    inlineCommentsStore.add({
      id: 't2',
      absPath: '/repo/src/b.ts',
      relPath: 'src/b.ts',
      startLine: 25,
      endLine: 25,
      codeSnippet: 'return null;',
      text: 'handle empty case',
      createdAt: 2000,
    });
    const initial = inlineCommentsStore.getPending();
    expect(initial).toHaveLength(2);
    expect(initial[0].status).toBe('pending');

    inlineCommentsStore.markSubmitted(['t1']);
    const remaining = inlineCommentsStore.getPending();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('t2');
  });

  it('formats multi-file batch review prompt grouped by file with Scope Lock notice', () => {
    const comments: InlineReviewComment[] = [
      {
        id: 'c2',
        absPath: '/repo/src/a.ts',
        relPath: 'src/a.ts',
        startLine: 40,
        endLine: 42,
        codeSnippet: 'foo()',
        text: 'check error',
        createdAt: 2,
        status: 'pending',
      },
      {
        id: 'c1',
        absPath: '/repo/src/a.ts',
        relPath: 'src/a.ts',
        startLine: 10,
        endLine: 10,
        codeSnippet: 'bar()',
        text: 'add guard',
        createdAt: 1,
        status: 'pending',
      },
      {
        id: 'c3',
        absPath: '/repo/src/b.ts',
        relPath: 'src/b.ts',
        startLine: 5,
        endLine: 8,
        codeSnippet: 'baz()',
        text: 'simplify branch',
        createdAt: 3,
        status: 'pending',
      },
    ];
    const prompt = formatBatchReviewPrompt(comments, ['/repo/package.json', '/repo/src/locked.ts']);
    expect(prompt).toContain('### src/a.ts');
    expect(prompt).toContain('### src/b.ts');
    expect(prompt.indexOf('L10')).toBeLessThan(prompt.indexOf('L40'));
    expect(prompt).toContain('受保护路径');
    expect(prompt).toContain('/repo/package.json');
    expect(prompt).toContain('/repo/src/locked.ts');
    expect(formatBatchReviewPrompt([])).toBe('');
  });
});

describe('v5.0 Batch 2 — Terminal Batch Diagnostic Aggregator', () => {
  it('parses and deduplicates multi-language diagnostics across tsc, vitest, eslint, python, go, rust', () => {
    const raw = [
      '\x1b[31msrc/auth.ts(42,10): error TS2322: Type "string" is not assignable to type "number".\x1b[0m',
      'src/auth.ts(42,10): error TS2322: Type "string" is not assignable to type "number".',
      'src/api.ts:18:5 - error TS2304: Cannot find name "fetchUser".',
      'FAIL tests/login.test.ts > should sign in',
      '  ❯ tests/login.test.ts:27:11',
      '  File "app/main.py", line 88, in handle_request',
      'ValueError: invalid payload',
      'cmd/server/main.go:54:12: undefined: StartServer',
      'error[E0308]: mismatched types',
      '  --> src/lib.rs:19:9',
      'src/utils.ts:12:3 error Unexpected any @typescript-eslint/no-explicit-any',
    ].join('\n');

    const batch = extractTerminalDiagnosticBatch(raw, 20);
    expect(batch.length).toBeGreaterThanOrEqual(5);
    const authHits = batch.filter((d) => d.file === 'src/auth.ts' && d.line === 42);
    expect(authHits).toHaveLength(1);
    expect(batch.some((d) => d.tool === 'tsc' && d.file === 'src/api.ts')).toBe(true);
    expect(batch.some((d) => d.tool === 'python' && d.file === 'app/main.py' && d.line === 88)).toBe(true);
    expect(batch.some((d) => d.tool === 'go' && d.file === 'cmd/server/main.go' && d.line === 54)).toBe(true);
    expect(batch.some((d) => d.tool === 'rust' && d.file === 'src/lib.rs' && d.line === 19)).toBe(true);

    const prompt = formatTerminalDiagnosticBatchPrompt(batch, '/repo', 'bash', [
      { file: 'src/auth.ts', line: 42, code: '> 42 | const n: number = "x";' },
    ]);
    expect(prompt).toContain('检测到');
    expect(prompt).toContain('src/auth.ts:42');
    expect(prompt).toContain('#### src/auth.ts:42');
  });

  it('caps output at maxItems (20)', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts(${i + 1},1): error TS2304: Cannot find name 'x${i}'.`);
    const batch = extractTerminalDiagnosticBatch(lines.join('\n'), 20);
    expect(batch).toHaveLength(20);
  });
});

describe('v5.0 Batch 2 — UI Wiring & Zero-Emoji Contract', () => {
  const uiFiles = [
    'packages/web/src/components/ContextCartDrawer.tsx',
    'packages/web/src/components/StatusBar.tsx',
    'packages/web/src/components/AiReviewCapsule.tsx',
    'packages/web/src/components/MultiBufferDiff.tsx',
    'packages/web/src/components/DiffEditor.tsx',
    'packages/web/src/components/TerminalPanel.tsx',
  ];

  it('keeps zero Emoji glyphs in all Batch 2 modified UI components', () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}]/u;
    for (const rel of uiFiles) {
      const src = readFileSync(resolve(ROOT, rel), 'utf8');
      expect(emojiRe.test(src), `Unexpected emoji found in ${rel}`).toBe(false);
    }
  });

  it('wires Zen Review (⌘⇧Z), MultiBuffer Hunk comment, and Batch Review Submit', () => {
    const appSrc = readFileSync(resolve(ROOT, 'packages/web/src/App.tsx'), 'utf8');
    expect(appSrc).toContain('toggleZenReview');
    expect(appSrc).toContain('onSubmitBatchReview');
    expect(appSrc).toContain('formatBatchReviewPrompt');
    expect(appSrc).toContain('onToggleItemMode');

    const mbSrc = readFileSync(resolve(ROOT, 'packages/web/src/components/MultiBufferDiff.tsx'), 'utf8');
    expect(mbSrc).toContain('mb-hunk-comment-btn');
    expect(mbSrc).toContain('addInlineReviewComment');
    expect(mbSrc).toContain('mb-zen-btn');

    const capsuleSrc = readFileSync(resolve(ROOT, 'packages/web/src/components/AiReviewCapsule.tsx'), 'utf8');
    expect(capsuleSrc).toContain('待返工批注');
    expect(capsuleSrc).toContain('打包发给 AI');

    const termSrc = readFileSync(resolve(ROOT, 'packages/web/src/components/TerminalPanel.tsx'), 'utf8');
    expect(termSrc).toContain('extractTerminalDiagnosticBatch');
    expect(termSrc).toContain('Click-to-Code');
  });
});
