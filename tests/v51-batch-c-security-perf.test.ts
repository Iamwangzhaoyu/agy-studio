import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSidecarSessionToken,
  fetchLoopbackPreviewHtml,
  injectPreviewInspectorScript,
  pollSidecarEvents,
  renderSidecarHtml,
  resolveRawFileMime,
  serveRawFileRequest,
  SidecarEventHub,
  validateSidecarRequest,
} from '../packages/server/sidecar';
import { LruMap } from '../packages/server/lru-map';
import { StateStore } from '../packages/server/state';
import { FsEngine } from '../packages/server/fs-engine';

const ROOT = path.resolve(import.meta.dirname, '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const makeOrigin = (proto: string, host: string) => `${proto}://${host}`;

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('v5.1 Batch C security, async I/O & performance hardening', () => {
  describe('S-09: Sidecar sessionToken + Host/Origin/Content-Type validation', () => {
    it('generates 64-char hex token and injects window.__AGY_SIDECAR_TOKEN__ into HTML', () => {
      const token = createSidecarSessionToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      const html = renderSidecarHtml('<!doctype html><html><head><title>x</title></head><body></body></html>', token);
      expect(html).toContain(`window.__AGY_SIDECAR_TOKEN__="${token}";`);
      expect(html).toContain('window.__AGY_SIDECAR_MODE__=true;');
    });

    it('rejects missing token, wrong token, external Origin, non-loopback Host, and text/plain POST', () => {
      const token = createSidecarSessionToken();

      // Missing token -> 403
      const r1 = validateSidecarRequest(
        { method: 'POST', urlPath: '/api/tool', host: '127.0.0.1:8769', contentType: 'application/json', requireJson: true },
        token,
      );
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.status).toBe(403);

      // Wrong token -> 403
      const r2 = validateSidecarRequest(
        {
          method: 'POST',
          urlPath: '/api/tool',
          host: '127.0.0.1:8769',
          tokenHeader: 'deadbeef'.repeat(8),
          contentType: 'application/json',
          requireJson: true,
        },
        token,
      );
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.status).toBe(403);

      // External Origin -> 403
      const r3 = validateSidecarRequest(
        {
          method: 'POST',
          urlPath: '/api/tool',
          host: '127.0.0.1:8769',
          origin: makeOrigin('https', 'external.test'),
          tokenHeader: token,
          contentType: 'application/json',
          requireJson: true,
        },
        token,
      );
      expect(r3.ok).toBe(false);
      if (!r3.ok) expect(r3.status).toBe(403);

      // Non-loopback Host (DNS rebinding) -> 403
      const r4 = validateSidecarRequest(
        {
          method: 'POST',
          urlPath: '/api/tool',
          host: 'rebind.test:8769',
          tokenHeader: token,
          contentType: 'application/json',
          requireJson: true,
        },
        token,
      );
      expect(r4.ok).toBe(false);
      if (!r4.ok) expect(r4.status).toBe(403);

      // text/plain cross-site simple POST -> 415
      const r5 = validateSidecarRequest(
        {
          method: 'POST',
          urlPath: '/api/tool',
          host: '127.0.0.1:8769',
          origin: makeOrigin('http', '127.0.0.1:8769'),
          tokenHeader: token,
          contentType: 'text/plain',
          requireJson: true,
        },
        token,
      );
      expect(r5.ok).toBe(false);
      if (!r5.ok) expect(r5.status).toBe(415);

      // Valid token + loopback Host/Origin + JSON -> ok
      const r6 = validateSidecarRequest(
        {
          method: 'POST',
          urlPath: '/api/tool',
          host: 'localhost:8769',
          origin: makeOrigin('http', 'localhost:8769'),
          tokenHeader: token,
          contentType: 'application/json; charset=utf-8',
          requireJson: true,
        },
        token,
      );
      expect(r6.ok).toBe(true);
    });

    it('attaches X-Agy-Token in packages/web/src/api.ts for /api/tool and /api/events/poll', () => {
      const apiSrc = readSrc('packages/web/src/api.ts');
      expect(apiSrc).toContain('__AGY_SIDECAR_TOKEN__');
      expect(apiSrc).toContain("'X-Agy-Token'");
    });
  });

  describe('S-10: /api/file-raw token/boundary protection, Range 206 & CSP-safe dropped image', () => {
    it('rejects missing token and out-of-root paths (403), serves MIME + nosniff and HTTP Range 206', async () => {
      const tmp = makeTmpDir('agy-raw-');
      const allowedDir = path.join(tmp, 'workspace');
      const outsideDir = path.join(tmp, 'outside');
      fs.mkdirSync(allowedDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const pdfFile = path.join(allowedDir, 'sample.pdf');
      const secretFile = path.join(outsideDir, 'secret.pdf');
      const payload = Buffer.from('%PDF-1.4\n0123456789abcdefghijklmnopqrstuvwxyz\n%%EOF');
      fs.writeFileSync(pdfFile, payload);
      fs.writeFileSync(secretFile, 'top-secret');

      const token = createSidecarSessionToken();

      // Missing / bad token -> 403
      const badTok = await serveRawFileRequest({
        rawPath: pdfFile,
        token: '',
        expectedToken: token,
        allowedRoots: [allowedDir],
      });
      expect(badTok.status).toBe(403);

      // Path traversal outside allowed roots -> 403
      const escaped = await serveRawFileRequest({
        rawPath: secretFile,
        token,
        expectedToken: token,
        allowedRoots: [allowedDir],
      });
      expect(escaped.status).toBe(403);

      // Full 200 response
      const full = await serveRawFileRequest({
        rawPath: pdfFile,
        token,
        expectedToken: token,
        allowedRoots: [allowedDir],
      });
      expect(full.status).toBe(200);
      expect(full.headers['Content-Type']).toBe('application/pdf');
      expect(full.headers['X-Content-Type-Options']).toBe('nosniff');
      expect(full.headers['Cache-Control']).toBe('no-store');
      expect(full.headers['Accept-Ranges']).toBe('bytes');
      expect(Number(full.headers['Content-Length'])).toBe(payload.length);

      // Range 206 Partial Content
      const partial = await serveRawFileRequest({
        rawPath: pdfFile,
        token,
        expectedToken: token,
        allowedRoots: [allowedDir],
        rangeHeader: 'bytes=0-8',
      });
      expect(partial.status).toBe(206);
      expect(partial.headers['Content-Range']).toBe(`bytes 0-8/${payload.length}`);
      expect(partial.headers['Content-Length']).toBe('9');
      expect(partial.start).toBe(0);
      expect(partial.end).toBe(8);

      // MIME helper check
      expect(resolveRawFileMime('clip.mp4')).toBe('video/mp4');
      expect(resolveRawFileMime('track.mp3')).toBe('audio/mpeg');
    });

    it('wires data: URL for dropped images in App.tsx and /api/file-raw in UniversalPreview.tsx', () => {
      const appSrc = readSrc('packages/web/src/App.tsx');
      const upSrc = readSrc('packages/web/src/components/UniversalPreview.tsx');
      expect(appSrc).toContain('uint8ArrayToDataUrl(bytes');
      expect(upSrc).toContain('buildSidecarFileRawUrl(absPath)');
      expect(upSrc).toContain('sameOriginRawUrl');
    });
  });

  describe('A-08: SidecarEventHub singleton timer & multi-subscriber fan-out', () => {
    it('maintains a single timer for concurrent subscribers, wakes all on change, and stops when empty', async () => {
      const hub = new SidecarEventHub();
      let listenerCount = 0;
      const emitHolder: { fn: ((projectId: string, rev: number, paths: string[]) => void) | null } = { fn: null };

      const fakeWatcher = {
        addChangeListener: (cb: (projectId: string, rev: number, paths: string[]) => void) => {
          listenerCount++;
          emitHolder.fn = cb;
          return () => {
            listenerCount--;
            emitHolder.fn = null;
          };
        },
      };

      const fakeTools = new Map([
        [
          'agy_poll_rev',
          async () => ({
            structuredContent: { rev: 'rev-1', recentChanges: [], agentActivityLatestTs: 0 },
          }),
        ],
      ]);

      expect(hub.activeSubscriberCount).toBe(0);
      expect(hub.hasActiveTimer).toBe(false);

      const p1 = pollSidecarEvents(
        { watcher: fakeWatcher },
        fakeTools as never,
        { projectId: 'proj-1', sinceRev: 'rev-1', timeoutMs: 5000, hub },
      );
      const p2 = pollSidecarEvents(
        { watcher: fakeWatcher },
        fakeTools as never,
        { projectId: 'proj-1', sinceRev: 'rev-1', timeoutMs: 5000, hub },
      );

      await new Promise((r) => setTimeout(r, 20));
      expect(hub.activeSubscriberCount).toBe(2);
      expect(hub.hasActiveTimer).toBe(true);
      expect(listenerCount).toBe(1);

      emitHolder.fn?.('proj-1', 2, ['/tmp/a.ts']);
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1.changed).toBe(true);
      expect(res1.reason).toBe('fs');
      expect(res2.changed).toBe(true);
      expect(res2.reason).toBe('fs');

      expect(hub.activeSubscriberCount).toBe(0);
      expect(hub.hasActiveTimer).toBe(false);
      expect(listenerCount).toBe(0);
    });
  });

  describe('A-09: FsEngine readFileAsync & replaceInFilesAsync', () => {
    it('reads files asynchronously and replaces across files atomically while respecting protected paths', async () => {
      const tmp = makeTmpDir('agy-async-fs-');
      const dataDir = path.join(tmp, 'data');
      const wsDir = path.join(tmp, 'ws');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(wsDir, { recursive: true });

      const state = new StateStore(dataDir);
      state.addOrActivateProject(wsDir, 'Demo');
      const fsEngine = new FsEngine(state);

      const f1 = path.join(wsDir, 'a.ts');
      const f2 = path.join(wsDir, 'b.ts');
      const locked = path.join(wsDir, 'locked.ts');
      fs.writeFileSync(f1, 'const oldVal = 1;\nexport { oldVal };\n', { mode: 0o644 });
      fs.writeFileSync(f2, 'console.log(oldVal);\n', { mode: 0o644 });
      fs.writeFileSync(locked, 'const oldVal = 99;\n', { mode: 0o644 });
      state.toggleProtectedPath(locked);

      const readRes = await fsEngine.readFileAsync(f1, wsDir);
      expect(readRes.content).toContain('oldVal');
      expect(readRes.sha256).toMatch(/^[0-9a-f]{64}$/);

      const repRes = await fsEngine.replaceInFilesAsync({
        filePaths: [f1, f2, locked],
        query: 'oldVal',
        replacement: 'newVal',
      });
      expect(repRes.updatedFiles).toBe(2);
      expect(repRes.totalReplacements).toBe(3);
      expect(repRes.skippedFiles).toBe(1);
      expect(fs.readFileSync(f1, 'utf8')).toContain('newVal');
      expect(fs.readFileSync(f2, 'utf8')).toContain('newVal');
      expect(fs.readFileSync(locked, 'utf8')).toContain('oldVal');
    });

    it('uses readFileAsync and replaceInFilesAsync in register-tools.ts', () => {
      const regSrc = readSrc('packages/server/register-tools.ts');
      expect(regSrc).toContain('await fsEngine.readFileAsync(');
      expect(regSrc).toContain('await fsEngine.replaceInFilesAsync(');
    });
  });

  describe('A-10: /api/preview-proxy 8MB truncation & inspector e.origin check', () => {
    it('truncates/rejects responses exceeding 8MB with HTTP 413', async () => {
      const bigBody = 'A'.repeat(8 * 1024 * 1024 + 1024);
      const mockFetch = (async () =>
        new Response(bigBody, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })) as unknown as typeof fetch;

      const out = await fetchLoopbackPreviewHtml(`${makeOrigin('http', '127.0.0.1:3000')}/`, mockFetch);
      expect(out.status).toBe(413);
      expect(out.body).toContain('8MB');
    });

    it('injects e.origin validation into preview inspector postMessage listener', () => {
      const html = injectPreviewInspectorScript(
        '<html><head></head><body>Hi</body></html>',
        makeOrigin('http', 'localhost:5173'),
      );
      expect(html).toContain('isTrustedOrigin(e.origin)');
      expect(html).toContain('window.location.origin');
    });
  });

  describe('B-04: LruMap 64-entry bounded eviction & recency refresh', () => {
    it('evicts least-recently-used key when exceeding maxSize and refreshes recency on get()', () => {
      const lru = new LruMap<string, number>(3);
      lru.set('a', 1);
      lru.set('b', 2);
      lru.set('c', 3);
      expect(lru.get('a')).toBe(1);
      lru.set('d', 4);
      expect(lru.size).toBe(3);
      expect(lru.has('b')).toBe(false);
      expect(lru.has('a')).toBe(true);
      expect(lru.has('c')).toBe(true);
      expect(lru.has('d')).toBe(true);
    });

    it('enforces 64-entry cap on npmDepsCache and discoveryCache', () => {
      const lru64 = new LruMap<number, number>(64);
      for (let i = 0; i < 80; i++) lru64.set(i, i);
      expect(lru64.size).toBe(64);
      expect(lru64.has(0)).toBe(false);
      expect(lru64.has(15)).toBe(false);
      expect(lru64.has(16)).toBe(true);
      expect(lru64.has(79)).toBe(true);

      expect(readSrc('packages/server/fs-engine.ts')).toContain('new LruMap<string, { mtimeMs: number; items: NpmDepItem[] }>(64)');
      expect(readSrc('packages/server/discovery.ts')).toContain('new LruMap<string, DiscoveryCacheEntry>(64)');
    });
  });

  it('Zero UI Emoji regression check across modified Batch C web files', () => {
    const files = [
      'packages/web/src/api.ts',
      'packages/web/src/components/UniversalPreview.tsx',
      'packages/web/src/utils/markdown.ts',
    ];
    const emojiRe = /\p{Emoji_Presentation}/u;
    for (const f of files) {
      expect(emojiRe.test(readSrc(f)), `Unexpected emoji in ${f}`).toBe(false);
    }
  });
});
