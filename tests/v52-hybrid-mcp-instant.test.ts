import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgyStudioServer } from '../packages/server/index';
import { APP_RESOURCE_URI } from '../packages/server/register-tools';
import {
  buildHybridMcpShellHtml,
  createHybridMcpRequestHandler,
  extractInlineAssetsFromHtml,
  startHybridMcpHttpServer,
} from '../packages/server/sidecar';
import { AgyBridge, getHybridHttpConfig } from '../packages/web/src/api';

const mkOrigin = (proto: string, host: string) => `${proto}://${host}`;

const SAMPLE_CSS = 'body{background:#111;color:#eee;}';
const SAMPLE_JS = 'console.log("agy-studio-hybrid-boot");';

function makePlainAppHtml(): string {
  return `<!doctype html><html><head><style>${SAMPLE_CSS}</style></head><body><div id="root"></div><script type="module">${SAMPLE_JS}</script></body></html>`;
}

function makeGzipAppHtml(): string {
  const gzCss = gzipSync(Buffer.from(SAMPLE_CSS, 'utf8')).toString('base64');
  const gzJs = gzipSync(Buffer.from(SAMPLE_JS, 'utf8')).toString('base64');
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<script id="agy-gz-css" type="text/plain">${gzCss}</script>`,
    '</head><body><div id="root"></div>',
    `<script id="agy-gz-js" type="text/plain">${gzJs}</script>`,
    `<script>(async()=>{const u=async i=>{new DecompressionStream('gzip')};})();</script>`,
    '</body></html>',
  ].join('\n');
}

interface MockHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function invokeHandler(
  handler: http.RequestListener,
  opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<MockHttpResponse> {
  return new Promise((resolve) => {
    const req = new EventEmitter() as unknown as http.IncomingMessage & EventEmitter;
    req.method = opts.method;
    req.url = opts.url;
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    if (!normalizedHeaders.host) normalizedHeaders.host = '127.0.0.1:45678';
    req.headers = normalizedHeaders;
    (req as unknown as { destroy: () => void }).destroy = () => {};

    let statusCode = 200;
    const resHeaders: Record<string, string> = {};
    const chunks: Buffer[] = [];
    let resolved = false;

    const finish = () => {
      if (resolved) return;
      resolved = true;
      resolve({
        status: statusCode,
        headers: resHeaders,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    };

    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        cb();
      },
      final(cb) {
        cb();
        finish();
      },
    }) as unknown as http.ServerResponse;

    (res as unknown as { writeHead: (code: number, hdrs?: Record<string, string>) => http.ServerResponse }).writeHead = (
      code: number,
      hdrs?: Record<string, string>,
    ) => {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          resHeaders[k.toLowerCase()] = String(v);
        }
      }
      return res;
    };

    handler(req, res);

    if (opts.body !== undefined) {
      queueMicrotask(() => {
        req.emit('data', Buffer.from(opts.body!, 'utf8'));
        req.emit('end');
      });
    }
  });
}

describe('v5.2 Hybrid MCP Instant Architecture', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    delete (globalThis as { window?: unknown }).window;
  });

  it('extractInlineAssetsFromHtml handles plain and gzip-inlined app.html and returns null without JS', () => {
    const plain = extractInlineAssetsFromHtml(makePlainAppHtml());
    expect(plain).not.toBeNull();
    expect(plain!.css).toContain('background:#111');
    expect(plain!.js).toContain('agy-studio-hybrid-boot');
    expect(plain!.versionHash).toMatch(/^[0-9a-f]{12}$/);

    const gz = extractInlineAssetsFromHtml(makeGzipAppHtml());
    expect(gz).not.toBeNull();
    expect(gz!.css).toBe(plain!.css);
    expect(gz!.js).toBe(plain!.js);
    expect(gz!.versionHash).toBe(plain!.versionHash);

    expect(extractInlineAssetsFromHtml('<html><body>No script here</body></html>')).toBeNull();
  });

  it('buildHybridMcpShellHtml outputs a <2KB shell with config, asset links, onerror fallback, and zero Emoji', () => {
    const baseUrl = mkOrigin('http', '127.0.0.1:45678');
    const shell = buildHybridMcpShellHtml({
      baseUrl,
      token: 'abcdef0123456789',
      versionHash: '1234567890ab',
    });

    expect(Buffer.byteLength(shell, 'utf8')).toBeLessThan(2048);
    expect(shell).toContain('window.__AGY_HYBRID_HTTP__=');
    expect(shell).toContain(`${baseUrl}/assets/app.css?v=1234567890ab`);
    expect(shell).toContain(`${baseUrl}/assets/app.js?v=1234567890ab`);
    expect(shell).toContain('onerror=');
    expect(/\p{Extended_Pictographic}/u.test(shell)).toBe(false);
  });

  it('Hybrid HTTP handler serves immutable assets, CORS preflight, token-protected /api/tool, /api/file-raw, and /api/events/poll', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v52-http-'));
    tempDirs.push(tmpDir);
    const dataDir = path.join(tmpDir, 'data');
    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const sampleFile = path.join(projectDir, 'hello.txt');
    fs.writeFileSync(sampleFile, 'HelloHybridMCP!', 'utf8');
    const htmlPath = path.join(tmpDir, 'app.html');
    fs.writeFileSync(htmlPath, makeGzipAppHtml(), 'utf8');

    const { services, toolHandlers } = createAgyStudioServer({ dataDir, htmlPath });
    services.state.addOrActivateProject(projectDir);

    expect(typeof startHybridMcpHttpServer).toBe('function');
    const { token, handler } = createHybridMcpRequestHandler({
      services,
      toolHandlers,
      htmlPath,
      dataDir,
    });

    try {
      expect(token.length).toBe(64);

      // 1. Static CSS & JS with immutable caching and CORS *
      const cssResp = await invokeHandler(handler, { method: 'GET', url: '/assets/app.css' });
      expect(cssResp.status).toBe(200);
      expect(cssResp.headers['content-type']).toContain('text/css');
      expect(cssResp.headers['access-control-allow-origin']).toBe('*');
      expect(cssResp.headers['cache-control']).toContain('immutable');
      expect(cssResp.headers['x-content-type-options']).toBe('nosniff');
      expect(cssResp.body).toContain('background:#111');

      const jsResp = await invokeHandler(handler, { method: 'GET', url: '/assets/app.js' });
      expect(jsResp.status).toBe(200);
      expect(jsResp.headers['content-type']).toContain('application/javascript');
      expect(jsResp.body).toContain('agy-studio-hybrid-boot');

      // 2. OPTIONS CORS preflight with opaque Origin: null
      const optResp = await invokeHandler(handler, {
        method: 'OPTIONS',
        url: '/api/tool',
        headers: { Origin: 'null' },
      });
      expect(optResp.status).toBe(204);
      expect(optResp.headers['access-control-allow-origin']).toBe('null');
      expect(optResp.headers['access-control-allow-headers']).toContain('X-Agy-Token');

      // 3. POST /api/tool security checks (non-loopback Host -> 403, missing token -> 403, wrong CT -> 415, valid -> 200)
      const badHostResp = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/tool',
        headers: { Host: 'evil.invalid:80', 'Content-Type': 'application/json', 'X-Agy-Token': token },
        body: JSON.stringify({ name: 'agy_get_state', args: {} }),
      });
      expect(badHostResp.status).toBe(403);

      const unauthResp = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/tool',
        headers: { 'Content-Type': 'application/json', Origin: 'null' },
        body: JSON.stringify({ name: 'agy_get_state', args: {} }),
      });
      expect(unauthResp.status).toBe(403);

      const badCtResp = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/tool',
        headers: { 'Content-Type': 'text/plain', 'X-Agy-Token': token, Origin: 'null' },
        body: '{}',
      });
      expect(badCtResp.status).toBe(415);

      const okToolResp = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/tool',
        headers: {
          'Content-Type': 'application/json',
          'X-Agy-Token': token,
          Origin: 'null',
        },
        body: JSON.stringify({ name: 'agy_get_state', args: {} }),
      });
      expect(okToolResp.status).toBe(200);
      const toolJson = JSON.parse(okToolResp.body) as {
        ok: boolean;
        result?: { state?: { projects?: unknown[] } };
      };
      expect(toolJson.ok).toBe(true);
      expect(toolJson.result?.state?.projects?.length).toBe(1);

      // 4. GET /api/file-raw with token query + HTTP Range 206
      const unauthFile = await invokeHandler(handler, {
        method: 'GET',
        url: `/api/file-raw?path=${encodeURIComponent(sampleFile)}`,
      });
      expect(unauthFile.status).toBe(403);

      const rawResp = await invokeHandler(handler, {
        method: 'GET',
        url: `/api/file-raw?path=${encodeURIComponent(sampleFile)}&token=${encodeURIComponent(token)}`,
        headers: { Range: 'bytes=0-4', Origin: 'null' },
      });
      expect(rawResp.status).toBe(206);
      expect(rawResp.body).toBe('Hello');

      // 5. GET /api/events/poll with token
      const pollResp = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/events/poll?timeoutMs=120',
        headers: { 'X-Agy-Token': token, Origin: 'null' },
      });
      expect(pollResp.status).toBe(200);
      const pollJson = JSON.parse(pollResp.body) as { changed: boolean };
      expect(typeof pollJson.changed).toBe('boolean');
    } finally {
      services.watcher.disposeAll();
      services.terminal.disposeAll();
      services.lsp.disposeAll();
    }
  });

  it('registerResource returns <2KB shell + _meta.ui.csp in Hybrid mode and full inline HTML when omitted', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v52-res-'));
    tempDirs.push(tmpDir);
    const dataDir = path.join(tmpDir, 'data');
    const htmlPath = path.join(tmpDir, 'app.html');
    fs.writeFileSync(htmlPath, makePlainAppHtml(), 'utf8');

    const hybridOrigin = mkOrigin('http', '127.0.0.1:49123');
    const hybridServer = createAgyStudioServer({
      dataDir,
      htmlPath,
      hybridHttp: {
        getOrigin: () => hybridOrigin,
        getToken: () => 'tok_hybrid_test_123',
      },
    });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: 'test-hybrid', version: '1.0.0' });
    await hybridServer.mcp.connect(st1);
    await client1.connect(ct1);

    try {
      const readRes = await client1.readResource({ uri: APP_RESOURCE_URI });
      const first = readRes.contents[0] as { text?: string; _meta?: { ui?: { csp?: Record<string, string[]> } } };
      expect(first.text).toBeTruthy();
      expect(Buffer.byteLength(first.text!, 'utf8')).toBeLessThan(2048);
      expect(first.text).toContain('window.__AGY_HYBRID_HTTP__=');
      expect(first._meta?.ui?.csp?.resourceDomains).toEqual([hybridOrigin]);
      expect(first._meta?.ui?.csp?.connectDomains).toEqual([hybridOrigin]);
      expect(first._meta?.ui?.csp?.frameDomains).toEqual([hybridOrigin]);
    } finally {
      await client1.close();
      await hybridServer.mcp.close();
      hybridServer.services.watcher.disposeAll();
      hybridServer.services.terminal.disposeAll();
      hybridServer.services.lsp.disposeAll();
    }

    // Fallback when hybridHttp is omitted
    const classicServer = createAgyStudioServer({ dataDir, htmlPath });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: 'test-classic', version: '1.0.0' });
    await classicServer.mcp.connect(st2);
    await client2.connect(ct2);

    try {
      const readRes = await client2.readResource({ uri: APP_RESOURCE_URI });
      const first = readRes.contents[0] as { text?: string; _meta?: { ui?: { csp?: unknown } } };
      expect(first.text).toContain(SAMPLE_JS);
      expect(first._meta?.ui?.csp).toBeUndefined();
    } finally {
      await client2.close();
      await classicServer.mcp.close();
      classicServer.services.watcher.disposeAll();
      classicServer.services.terminal.disposeAll();
      classicServer.services.lsp.disposeAll();
    }
  });

  it('Frontend AgyBridge routes callTool & file-raw over Hybrid HTTP without blocking on MCP handshake', async () => {
    const baseUrl = mkOrigin('http', '127.0.0.1:49222');
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = async (input: string, init?: RequestInit) => {
      calls.push({ url: input, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { pong: 42 } }),
      } as unknown as Response;
    };

    (globalThis as { window?: unknown }).window = {
      __AGY_HYBRID_HTTP__: { baseUrl: `${baseUrl}/`, token: 'hybrid_tok_999' },
      fetch: mockFetch,
      location: { protocol: 'about:' },
    };

    expect(getHybridHttpConfig()).toEqual({ baseUrl, token: 'hybrid_tok_999' });

    const b = new AgyBridge();
    await b.init();
    expect(b.getMode()).toBe('mcp');
    expect(b.getSidecarBridgeDiagnostics().mode).toBe('mcp-hybrid');

    const res = await b.callTool<{ pong: number }>('agy_get_state', { detectWorkspace: false });
    expect(res.pong).toBe(42);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(`${baseUrl}/api/tool`);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers['X-Agy-Token']).toBe('hybrid_tok_999');

    // Verify WebPreviewTab wires Hybrid proxy URL
    const previewSrc = fs.readFileSync(
      path.resolve(__dirname, '../packages/web/src/components/WebPreviewTab.tsx'),
      'utf8',
    );
    expect(previewSrc).toContain('getHybridHttpConfig');
    expect(previewSrc).toContain('/api/preview-proxy?');
  });
});
