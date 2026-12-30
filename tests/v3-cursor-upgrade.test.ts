import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../packages/shared/types.js';
import {
  NARROW_DIFF_THRESHOLD_PX,
  resolveEffectiveDiffLayout,
} from '../packages/web/src/components/DiffEditor.js';
import {
  computeActiveIndentBlock,
  computeAutoSurround,
  computeVerticalCursors,
  findMatchingBracketPos,
} from '../packages/web/src/extensions/cursorExtras.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

describe('v3 Module 1: First-Screen Instant Load & CSP Compliance', () => {
  it('defaults wordWrap to true for narrow sidebar readability', () => {
    expect(DEFAULT_SETTINGS.wordWrap).toBe(true);
  });

  it('produces dist/xterm-addon.json with valid js and css payload', () => {
    const addonPath = path.join(DIST_DIR, 'xterm-addon.json');
    expect(fs.existsSync(addonPath)).toBe(true);
    const raw = fs.readFileSync(addonPath, 'utf8');
    const parsed = JSON.parse(raw) as { js?: string; css?: string };
    expect(typeof parsed.js).toBe('string');
    expect(typeof parsed.css).toBe('string');
    expect((parsed.js ?? '').length).toBeGreaterThan(10_000);
    expect((parsed.css ?? '').length).toBeGreaterThan(100);
  });

  it('registers agy_get_xterm_bundle MCP tool on the server', () => {
    const src = fs.readFileSync(path.join(ROOT_DIR, 'packages/server/register-tools.ts'), 'utf8');
    expect(src).toContain("'agy_get_xterm_bundle'");
    expect(src).toContain('xterm-addon.json');
  });

  it('keeps dist/app.html under 1100 KB with DecompressionStream and zero CSP violations', () => {
    const htmlPath = path.join(DIST_DIR, 'app.html');
    expect(fs.existsSync(htmlPath)).toBe(true);
    const stat = fs.statSync(htmlPath);
    expect(stat.size).toBeLessThan(1100 * 1024);

    const html = fs.readFileSync(htmlPath, 'utf8');
    expect(html).toContain('DecompressionStream');
    expect(html).not.toMatch(/\beval\s*\(/);
    expect(html).not.toMatch(/\bnew\s+Function\s*\(/);
    expect(html).not.toMatch(/script[^>]+src\s*=\s*["']blob:/i);
  });
});

describe('v3 Module 2: Narrow Diff Responsive Layout', () => {
  it('auto-switches split diff to unified when container width is below 780px', () => {
    expect(NARROW_DIFF_THRESHOLD_PX).toBe(780);
    expect(resolveEffectiveDiffLayout('split', 680, false)).toBe('unified');
    expect(resolveEffectiveDiffLayout('split', 779, false)).toBe('unified');
    expect(resolveEffectiveDiffLayout('split', 780, false)).toBe('split');
    expect(resolveEffectiveDiffLayout('split', 1024, false)).toBe('split');
  });

  it('respects manual split override and explicit unified preference', () => {
    expect(resolveEffectiveDiffLayout('split', 640, true)).toBe('split');
    expect(resolveEffectiveDiffLayout('unified', 1200, false)).toBe('unified');
    expect(resolveEffectiveDiffLayout('unified', 1200, true)).toBe('unified');
  });
});

describe('v3 Module 3: Cursor Core Editing Helpers', () => {
  it('auto-surrounds single and multi-cursor non-empty selections safely', () => {
    const single = computeAutoSurround('hello world', [{ from: 0, to: 5 }], '"');
    expect(single).toEqual({
      text: '"hello" world',
      ranges: [{ from: 1, to: 6 }],
    });

    const multi = computeAutoSurround(
      'foo and bar',
      [
        { from: 0, to: 3 },
        { from: 8, to: 11 },
      ],
      '(',
    );
    expect(multi).toEqual({
      text: '(foo) and (bar)',
      ranges: [
        { from: 1, to: 4 },
        { from: 11, to: 14 },
      ],
    });

    // Empty selections or non-surround chars should return null
    expect(computeAutoSurround('abc', [{ from: 1, to: 1 }], '"')).toBeNull();
    expect(computeAutoSurround('abc', [{ from: 0, to: 2 }], 'x')).toBeNull();
  });

  it('computes vertical multi-cursors with column clamping and bounds check', () => {
    const lines = [
      { from: 0, to: 10 }, // len 10
      { from: 11, to: 14 }, // len 3
      { from: 15, to: 25 }, // len 10
    ];
    const down = computeVerticalCursors(lines, [{ line: 1, col: 8 }], 1);
    expect(down).toEqual([
      { line: 1, col: 8 },
      { line: 2, col: 3 },
    ]);

    const up = computeVerticalCursors(lines, [{ line: 1, col: 2 }], -1);
    expect(up).toEqual([{ line: 1, col: 2 }]);
  });

  it('finds matching bracket positions forward and backward across nesting', () => {
    const code = 'fn(a, [1, (2 + 3)], {k: 1})';
    expect(findMatchingBracketPos(code, 2)).toBe(code.length); // '(' -> after ')'
    expect(findMatchingBracketPos(code, code.length - 1)).toBe(2); // ')' -> '('
    expect(findMatchingBracketPos(code, 6)).toBe(18); // '[' -> after ']'
    expect(findMatchingBracketPos('no brackets here', 3)).toBeNull();
  });

  it('computes active indent block across blank lines and ignores top-level lines', () => {
    const lines = [
      'function demo() {', // 1
      '  if (ok) {', // 2
      '    const a = 1;', // 3
      '', // 4
      '    return a;', // 5
      '  }', // 6
      '}', // 7
    ];
    const getLine = (ln: number) => lines[ln - 1];

    const inner = computeActiveIndentBlock(getLine, lines.length, 3, 2);
    expect(inner).toEqual({
      activeIndentLevel: 1,
      activeBlockStart: 3,
      activeBlockEnd: 5,
    });

    const top = computeActiveIndentBlock(getLine, lines.length, 1, 2);
    expect(top).toEqual({
      activeIndentLevel: -1,
      activeBlockStart: -1,
      activeBlockEnd: -1,
    });
  });
});
