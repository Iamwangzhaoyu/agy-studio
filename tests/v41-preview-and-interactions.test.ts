import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { injectPreviewInspectorScript, validateLoopbackPreviewUrl } from '../packages/server/sidecar';
import { extractClipboardErrorMatch } from '../packages/web/src/utils/errorStackParser';

describe('AGY Studio v4.1 Visual Preview & Signature Interactions', () => {
  it('strictly allows only loopback URLs in preview proxy (SSRF protection)', () => {
    expect(validateLoopbackPreviewUrl('http://localhost:5173/dashboard')?.hostname).toBe('localhost');
    expect(validateLoopbackPreviewUrl('http://127.0.0.1:3000/')?.hostname).toBe('127.0.0.1');
    expect(validateLoopbackPreviewUrl('https://evil.example.com/')).toBeNull();
    expect(validateLoopbackPreviewUrl('http://192.168.1.10:8080/')).toBeNull();
    expect(validateLoopbackPreviewUrl('file:///etc/passwd')).toBeNull();
    expect(validateLoopbackPreviewUrl('javascript:alert(1)')).toBeNull();
  });

  it('injects <base> tag and Click-to-Code inspector script cleanly into HTML head', () => {
    const raw = '<!doctype html><html><head><title>App</title></head><body><button class="cta">Go</button></body></html>';
    const out = injectPreviewInspectorScript(raw, 'http://localhost:5173');
    expect(out).toContain('<base href="http://localhost:5173/">');
    expect(out).toContain('agy-inspect-toggle');
    expect(out).toContain('agy-element-picked');
    expect(out.indexOf('<base')).toBeLessThan(out.indexOf('<title>App</title>'));
  });

  it('detects workspace error stack traces from clipboard and rejects unrelated or plain text', () => {
    const roots = ['/Users/dev/my-app'];
    const hitAbs = extractClipboardErrorMatch(
      'TypeError: Cannot read properties of undefined\n    at render (/Users/dev/my-app/src/views/Home.vue:282:14)',
      roots,
    );
    expect(hitAbs).not.toBeNull();
    expect(hitAbs?.rawPath).toBe('/Users/dev/my-app/src/views/Home.vue');
    expect(hitAbs?.line).toBe(282);
    expect(hitAbs?.col).toBe(14);

    const hitRel = extractClipboardErrorMatch(
      'error TS2322: src/components/Button.tsx:48:5 - Type string is not assignable to number',
      roots,
    );
    expect(hitRel?.rawPath).toBe('src/components/Button.tsx');
    expect(hitRel?.line).toBe(48);

    // Outside project root should be ignored
    const outside = extractClipboardErrorMatch(
      'Error: boom\n    at run (/Users/other/repo/index.ts:10:2)',
      roots,
    );
    expect(outside).toBeNull();

    // Regular text should be ignored
    expect(extractClipboardErrorMatch('今天下午三点开会讨论需求', roots)).toBeNull();
  });

  it('keeps WebPreviewTab and v4.1 components emoji-free', () => {
    const root = path.resolve(__dirname, '..');
    const src = fs.readFileSync(path.join(root, 'packages/web/src/components/WebPreviewTab.tsx'), 'utf8');
    expect(src).not.toMatch(/[📎🤖🎉⚖️⚠️📁🔍🔀✨🎯🚀💡🌊]/u);
    expect(src).toContain('agy-element-picked');
  });
});
