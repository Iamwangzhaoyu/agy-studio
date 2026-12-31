import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertWithinAllowedRoots } from '../packages/server/security';

describe('security path boundary', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-sec-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'inside.txt'), 'ok');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('allows paths inside registered workspace roots', () => {
    const allowed = assertWithinAllowedRoots(path.join(workspaceDir, 'inside.txt'), [workspaceDir]);
    expect(allowed).toBe(fs.realpathSync(path.join(workspaceDir, 'inside.txt')));
  });

  it('allows non-existent new file path inside workspace root', () => {
    const target = path.join(workspaceDir, 'nested', 'new-file.ts');
    const resolved = assertWithinAllowedRoots(target, [workspaceDir]);
    expect(resolved.endsWith(path.join('nested', 'new-file.ts'))).toBe(true);
  });

  it('blocks parent traversal (..)', () => {
    const escaped = path.join(workspaceDir, '..', 'outside', 'secret.txt');
    expect(() => assertWithinAllowedRoots(escaped, [workspaceDir])).toThrow(/Access denied/);
  });

  it('blocks symlink escape outside workspace root', () => {
    const linkPath = path.join(workspaceDir, 'evil-link.txt');
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), linkPath);
    expect(() => assertWithinAllowedRoots(linkPath, [workspaceDir])).toThrow(/Access denied/);
  });

  it('rejects empty allowed roots list', () => {
    expect(() => assertWithinAllowedRoots(path.join(workspaceDir, 'inside.txt'), [])).toThrow(
      /No registered workspace roots/,
    );
  });
});

import { renderMarkdownSafe } from '../packages/web/src/utils/markdown';

describe('B-06: renderMarkdownSafe XSS regression suite', () => {
  const maliciousPayloads: Array<{ name: string; input: string }> = [
    { name: 'mixed-case javascript: link', input: '[click](JaVaScRiPt:alert(1))' },
    { name: 'lowercase javascript: link', input: '[click](javascript:alert(document.cookie))' },
    { name: 'vbscript: link', input: '[run](vbscript:msgbox(1))' },
    { name: 'data:text/html link', input: '[open](data:text/html,<script>alert(1)</script>)' },
    { name: 'HTML entity encoded javascript: link', input: '[ent](&#106;avascript:alert(1))' },
    { name: 'img tag with onerror handler', input: '<img src=x onerror=alert(1)>' },
    { name: 'svg tag with onload handler', input: '<svg onload=alert(1)></svg>' },
    { name: 'iframe injection', input: '<iframe src="https://evil.example/phish"></iframe>' },
    { name: 'raw script tag', input: '<script>alert("xss")</script>' },
    { name: 'closing tag breakout', input: '</p><script>alert(1)</script><p>' },
    { name: 'attribute quote breakout in https link', input: '[x](https://example.com/" onclick="alert(1))' },
    { name: 'single-quote breakout in https link', input: "[x](https://example.com/' onmouseover='alert(1))" },
    { name: 'LSP hover markdown with inline event inside heading', input: '# fn `<img src=x onerror=alert(1)>` <svg/onload=alert(1)>' },
    { name: 'table cell script injection', input: '| col |\n| --- |\n| <script>alert(1)</script> |' },
  ];

  for (const { name, input } of maliciousPayloads) {
    it(`neutralizes ${name}`, () => {
      const html = renderMarkdownSafe(input);
      expect(html).not.toMatch(/<script\b/i);
      expect(html).not.toMatch(/<iframe\b/i);
      expect(html).not.toMatch(/<svg\b/i);
      expect(html).not.toMatch(/<img\b/i);
      expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
      expect(html).not.toMatch(/<a\b[^>]*href\s*=\s*["']\s*(?:javascript|vbscript|data):/i);
    });
  }

  it('still renders safe https links properly', () => {
    const html = renderMarkdownSafe('[AGY](https://example.com/docs)');
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noreferrer">AGY</a>');
  });
});

