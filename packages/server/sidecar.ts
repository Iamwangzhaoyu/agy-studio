import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAgyStudioServer } from './index';
import type { RegisteredToolHandler } from './register-tools';
import { assertWithinAllowedRoots } from './security';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface SidecarToolInvocationResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/**
 * Generate a 32-byte random hex session token for Sidecar HTTP request authentication.
 */
export function createSidecarSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Constant-time token comparison to prevent timing side-channels.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Validate Host header strictly points to local loopback (anti DNS-rebinding).
 */
export function isLoopbackHostHeader(hostHeader?: string): boolean {
  if (!hostHeader) return false;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return false;
  let hostname = raw;
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return false;
    hostname = raw.slice(0, closeIdx + 1);
  } else {
    const colonIdx = raw.indexOf(':');
    if (colonIdx !== -1) hostname = raw.slice(0, colonIdx);
  }
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

/**
 * Validate Origin header strictly points to a local loopback origin.
 */
export function isLoopbackOriginHeader(originHeader?: string): boolean {
  if (!originHeader) return false;
  try {
    const parsed = new URL(originHeader.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface SidecarRequestValidationInput {
  method: string;
  urlPath: string;
  host?: string;
  origin?: string;
  tokenHeader?: string;
  tokenQuery?: string;
  contentType?: string;
  requireJson?: boolean;
}

/**
 * Pure security validator for Standalone Sidecar endpoints (/api/tool, /api/events/poll, /api/file-raw).
 */
export function validateSidecarRequest(
  input: SidecarRequestValidationInput,
  expectedToken: string,
): { ok: true } | { ok: false; status: number; error: string } {
  if (input.host !== undefined && !isLoopbackHostHeader(input.host)) {
    return { ok: false, status: 403, error: 'Forbidden: non-loopback Host header' };
  }
  if (input.origin && !isLoopbackOriginHeader(input.origin)) {
    return { ok: false, status: 403, error: 'Forbidden: cross-origin request rejected' };
  }
  const providedToken = (input.tokenHeader || input.tokenQuery || '').trim();
  if (!timingSafeTokenEqual(providedToken, expectedToken)) {
    return { ok: false, status: 403, error: 'Forbidden: missing or invalid sidecar session token' };
  }
  if (input.requireJson) {
    const ct = (input.contentType || '').toLowerCase();
    if (!ct.includes('application/json')) {
      return { ok: false, status: 415, error: 'Unsupported Media Type: Content-Type application/json required' };
    }
  }
  return { ok: true };
}

const RAW_FILE_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.ogv': 'video/ogg',
};

export function resolveRawFileMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return RAW_FILE_MIME[ext] || 'application/octet-stream';
}

export interface RawFileServeResult {
  status: number;
  headers: Record<string, string>;
  filePath?: string;
  start?: number;
  end?: number;
  errorBody?: string;
}

const MAX_RANGE_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * Validate and prepare metadata for same-origin GET /api/file-raw with HTTP Range 206 support.
 */
export async function serveRawFileRequest(params: {
  rawPath: string;
  token: string;
  expectedToken: string;
  allowedRoots: string[];
  rangeHeader?: string;
}): Promise<RawFileServeResult> {
  if (!timingSafeTokenEqual(params.token, params.expectedToken)) {
    return {
      status: 403,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
      errorBody: JSON.stringify({ ok: false, error: 'Forbidden: invalid sidecar token' }),
    };
  }
  const trimmedPath = String(params.rawPath || '').trim();
  if (!trimmedPath) {
    return {
      status: 400,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
      errorBody: JSON.stringify({ ok: false, error: 'Missing path parameter' }),
    };
  }
  let realPath: string;
  try {
    realPath = assertWithinAllowedRoots(trimmedPath, params.allowedRoots);
  } catch (err) {
    return {
      status: 403,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
      errorBody: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Access denied' }),
    };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(realPath);
  } catch {
    return {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
      errorBody: JSON.stringify({ ok: false, error: 'File not found' }),
    };
  }
  if (!stat.isFile()) {
    return {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
      errorBody: JSON.stringify({ ok: false, error: 'Not a regular file' }),
    };
  }

  const totalSize = stat.size;
  const contentType = resolveRawFileMime(realPath);
  const baseHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };

  const rawRange = (params.rangeHeader || '').trim();
  if (rawRange && totalSize > 0) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rawRange);
    if (!m) {
      return {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
        errorBody: 'Range Not Satisfiable',
      };
    }
    let start: number;
    let end: number;
    if (m[1] === '' && m[2] !== '') {
      const suffix = Number(m[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        return {
          status: 416,
          headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
          errorBody: 'Range Not Satisfiable',
        };
      }
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? totalSize - 1 : Number(m[2]);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
        errorBody: 'Range Not Satisfiable',
      };
    }
    end = Math.min(end, totalSize - 1, start + MAX_RANGE_CHUNK_BYTES - 1);
    const chunkLen = end - start + 1;
    return {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkLen),
      },
      filePath: realPath,
      start,
      end,
    };
  }

  return {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Length': String(totalSize),
    },
    filePath: realPath,
    start: 0,
    end: totalSize > 0 ? totalSize - 1 : -1,
  };
}

/**
 * Validate that a preview proxy target URL strictly points to local loopback (SSRF-safe).
 */
export function validateLoopbackPreviewUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Inject <base href="..."> and a lightweight Click-to-Code element picker bridge into proxied local HTML.
 */
export function injectPreviewInspectorScript(html: string, baseOrigin: string): string {
  const safeOrigin = baseOrigin.replace(/"/g, '').replace(/\/+$/, '');
  const hasBaseTag = /<base\b/i.test(html);
  const baseTag = hasBaseTag ? '' : `<base href="${safeOrigin}/">`;
  const script =
    `<script>(function(){` +
    `var on=false,ov=null,origin=${JSON.stringify(safeOrigin)};` +
    `function isTrustedOrigin(o){if(!o)return false;if(o===window.location.origin)return true;return /^https?:\\/\\/(localhost|127\\.0\\.0\\.1|\\[::1\\])(:\\d+)?$/i.test(o);}` +
    `function mk(){if(ov)return ov;ov=document.createElement('div');` +
    `ov.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #0a84ff;background:rgba(10,132,255,0.12);border-radius:4px;display:none;box-sizing:border-box;';` +
    `document.documentElement.appendChild(ov);return ov;}` +
    `function sel(el){if(!el||!el.tagName)return'';var s=el.tagName.toLowerCase();` +
    `if(el.id)s+='#'+el.id;else if(el.className&&typeof el.className==='string'){` +
    `var cs=el.className.trim().split(/\\s+/).slice(0,2).filter(Boolean);if(cs.length)s+='.'+cs.join('.');}return s;}` +
    `window.addEventListener('message',function(e){if(!isTrustedOrigin(e.origin))return;if(e.data&&e.data.type==='agy-inspect-toggle'){on=!!e.data.enabled;if(!on&&ov)ov.style.display='none';}});` +
    `document.addEventListener('mousemove',function(e){if(!on)return;var t=document.elementFromPoint(e.clientX,e.clientY);if(!t||t===ov)return;` +
    `var r=t.getBoundingClientRect(),b=mk();b.style.display='block';b.style.left=r.left+'px';b.style.top=r.top+'px';b.style.width=r.width+'px';b.style.height=r.height+'px';},true);` +
    `document.addEventListener('click',function(e){` +
    `if(!on)return;e.preventDefault();e.stopPropagation();var t=e.target;` +
    `if(!t||!t.getBoundingClientRect)return;var r=t.getBoundingClientRect(),cs=getComputedStyle(t);` +
    `window.parent.postMessage({type:'agy-element-picked',payload:{tag:t.tagName.toLowerCase(),id:t.id||'',className:typeof t.className==='string'?t.className:'',` +
    `text:(t.innerText||t.textContent||'').trim().slice(0,120),selector:sel(t),rect:{x:r.x,y:r.y,width:r.width,height:r.height},` +
    `styles:{display:cs.display,color:cs.color,backgroundColor:cs.backgroundColor,fontSize:cs.fontSize,padding:cs.padding,margin:cs.margin,borderRadius:cs.borderRadius}}},'*');` +
    `on=false;if(ov)ov.style.display='none';},true);` +
    `document.addEventListener('click',function(e){` +
    `if(on||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;` +
    `var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;` +
    `var raw=a.getAttribute('href')||'';` +
    `if(!raw||raw.charAt(0)==='#'||a.target==='_blank'||a.hasAttribute('download')||/^(?:javascript|mailto|tel):/i.test(raw))return;` +
    `try{var u=new URL(raw,origin+'/');if(u.origin!==origin)return;` +
    `e.preventDefault();window.location.href='/api/preview-proxy?target='+encodeURIComponent(u.href);` +
    `}catch(_){}},false);` +
    `})();</script>`;

  const injection = `${baseTag}${script}`;
  const headMatch = html.match(/<head[^>]*>/i);
  if (headMatch && typeof headMatch.index === 'number') {
    const idx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, idx)}${injection}${html.slice(idx)}`;
  }
  return `${injection}${html}`;
}

export function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const MAX_PREVIEW_REDIRECTS = 3;
const PREVIEW_FETCH_TIMEOUT_MS = 8_000;
const MAX_PREVIEW_BODY_BYTES = 8 * 1024 * 1024;

async function readResponseTextBounded(resp: Response, maxBytes: number): Promise<{ text: string; exceeded: boolean }> {
  const contentLenRaw = resp.headers.get('content-length');
  if (contentLenRaw) {
    const declared = Number(contentLenRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore
      }
      return { text: '', exceeded: true };
    }
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            return { text: '', exceeded: true };
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return { text: merged.toString('utf8'), exceeded: false };
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { text: '', exceeded: true };
  }
  return { text, exceeded: false };
}

export async function fetchLoopbackPreviewHtml(
  rawTarget: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; contentType: string; body: string }> {
  let currentUrl = validateLoopbackPreviewUrl(rawTarget);
  if (!currentUrl) {
    return {
      status: 400,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>仅支持本机 localhost / 127.0.0.1 实时预览</h3></body></html>',
    };
  }
  try {
    let resp: Response | null = null;
    for (let hop = 0; hop <= MAX_PREVIEW_REDIRECTS; hop++) {
      const timeoutSignal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(PREVIEW_FETCH_TIMEOUT_MS)
          : undefined;
      resp = await fetchImpl(currentUrl.toString(), {
        headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
        redirect: 'manual',
        ...(timeoutSignal ? { signal: timeoutSignal } : {}),
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        if (hop === MAX_PREVIEW_REDIRECTS) {
          return {
            status: 403,
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>预览重定向次数超过上限（最多 3 次）</h3></body></html>',
          };
        }
        let resolvedLoc: string;
        try {
          resolvedLoc = new URL(loc, currentUrl).toString();
        } catch {
          return {
            status: 403,
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>已拦截非法预览重定向目标</h3></body></html>',
          };
        }
        const nextUrl = validateLoopbackPreviewUrl(resolvedLoc);
        if (!nextUrl) {
          return {
            status: 403,
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>已拦截非本机（non-loopback）重定向目标</h3></body></html>',
          };
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    if (!resp) {
      return {
        status: 502,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>无法获取本地预览响应</h3></body></html>',
      };
    }
    const ct = resp.headers.get('content-type') || 'text/html; charset=utf-8';
    const { text, exceeded } = await readResponseTextBounded(resp, MAX_PREVIEW_BODY_BYTES);
    if (exceeded) {
      return {
        status: 413,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>预览响应体积超过 8MB 上限，已中止加载</h3></body></html>',
      };
    }
    if (ct.toLowerCase().includes('text/html')) {
      return {
        status: resp.status,
        contentType: 'text/html; charset=utf-8',
        body: injectPreviewInspectorScript(text, currentUrl.origin),
      };
    }
    return { status: resp.status, contentType: ct, body: text };
  } catch (err) {
    const msg = escapeHtml(err instanceof Error ? err.message : String(err));
    const safeOrigin = escapeHtml(currentUrl.origin);
    return {
      status: 502,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>无法连接本地开发服务器 (${safeOrigin})</h3><p style="color:#888">${msg}</p></body></html>`,
    };
  }
}

/**
 * Pre-expand gzip-inlined CSS/JS payloads in dist/app.html on the Sidecar server once (cached by mtime),
 * eliminating client-side atob + DecompressionStream startup overhead over loopback HTTP (<80ms first paint).
 */
export function expandCompressedSingleFileHtml(rawHtml: string): string {
  const cssRe = /<script\s+id="agy-gz-css"\s+type="text\/plain">([\s\S]*?)<\/script>/i;
  const jsRe = /<script\s+id="agy-gz-js"\s+type="text\/plain">([\s\S]*?)<\/script>/i;
  const bootRe = /<script>\(async\(\)=>\{const u=async i=>[\s\S]*?DecompressionStream\('gzip'\)[\s\S]*?\}\)\(\);<\/script>/i;

  const cssMatch = rawHtml.match(cssRe);
  const jsMatch = rawHtml.match(jsRe);
  if (!cssMatch && !jsMatch) return rawHtml;

  try {
    let out = rawHtml;
    let expandedStyle = '';
    let expandedScript = '';
    if (cssMatch) {
      const css = gunzipSync(Buffer.from(cssMatch[1].trim(), 'base64')).toString('utf8');
      expandedStyle = `<style id="agy-preexpanded-css">${css}</style>`;
      out = out.replace(cssRe, () => '');
    }
    if (jsMatch) {
      const js = gunzipSync(Buffer.from(jsMatch[1].trim(), 'base64')).toString('utf8');
      expandedScript = `<script type="module" id="agy-preexpanded-js">${js}</script>`;
      out = out.replace(jsRe, () => '');
    }
    out = out.replace(bootRe, () => '');

    if (expandedStyle) {
      const headClose = out.indexOf('</head>');
      if (headClose !== -1) {
        out = out.slice(0, headClose) + expandedStyle + '\n' + out.slice(headClose);
      } else {
        out = expandedStyle + out;
      }
    }
    if (expandedScript) {
      const bodyClose = out.lastIndexOf('</body>');
      if (bodyClose !== -1) {
        out = out.slice(0, bodyClose) + expandedScript + '\n' + out.slice(bodyClose);
      } else {
        out += expandedScript;
      }
    }
    return out;
  } catch {
    return rawHtml;
  }
}

/**
 * Extract merged inline CSS and module JS from dist/app.html (expanding gzip-inlined payloads first)
 * so Hybrid MCP mode can serve them over local loopback HTTP with immutable caching.
 */
export function extractInlineAssetsFromHtml(
  rawHtml: string,
): { css: string; js: string; versionHash: string } | null {
  if (!rawHtml || typeof rawHtml !== 'string') return null;
  const expanded = expandCompressedSingleFileHtml(rawHtml);

  const cssParts: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = styleRe.exec(expanded)) !== null) {
    if (m[1]) cssParts.push(m[1]);
  }

  const jsParts: string[] = [];
  const moduleScriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  while ((m = moduleScriptRe.exec(expanded)) !== null) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    if (!body.trim()) continue;
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (/\btype\s*=\s*["']text\/plain["']/i.test(attrs)) continue;
    if (/\btype\s*=\s*["']module["']/i.test(attrs) || /\bid\s*=\s*["']agy-preexpanded-js["']/i.test(attrs)) {
      jsParts.push(body);
    }
  }

  const js = jsParts.join('\n').trim();
  if (!js) return null;
  const css = cssParts.join('\n');
  const versionHash = crypto
    .createHash('sha256')
    .update(css)
    .update('\0')
    .update(js)
    .digest('hex')
    .slice(0, 12);

  return { css, js, versionHash };
}

/**
 * Build a tiny (<2KB) MCP App HTML shell that loads app.css & app.js from the local Hybrid HTTP server
 * and injects window.__AGY_HYBRID_HTTP__ = { baseUrl, token }.
 */
export function buildHybridMcpShellHtml(opts: {
  baseUrl: string;
  token: string;
  versionHash: string;
}): string {
  const safeBase = opts.baseUrl.replace(/\/+$/, '');
  const safeHash = encodeURIComponent(opts.versionHash);
  const configJson = JSON.stringify({ baseUrl: safeBase, token: opts.token }).replace(/</g, '\\u003c');
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>AGY Studio</title>` +
    `<style>html,body,#root{margin:0;padding:0;width:100%;height:100%;background:#111318;color:#d4d8e0;font-family:system-ui,-apple-system,sans-serif;overflow:hidden}</style>` +
    `<link rel="stylesheet" href="${safeBase}/assets/app.css?v=${safeHash}" crossorigin>` +
    `<script>window.__AGY_HYBRID_HTTP__=${configJson};</script>` +
    `</head><body><div id="root"></div>` +
    `<script type="module" crossorigin src="${safeBase}/assets/app.js?v=${safeHash}" ` +
    `onerror="var r=document.getElementById('root');if(r)r.innerHTML='<div style=&quot;padding:24px;font-family:system-ui;color:#cbd5e1;font-size:13px&quot;>AGY Studio 本地极速服务暂不可达，请重新打开面板。</div>';"></script>` +
    `</body></html>`
  );
}

export interface HybridMcpHttpServerOptions {
  services:
    | {
        watcher: SidecarEventWatcherLike;
        state?: { getProject?: (id: string) => { roots?: string[] } | null | undefined };
        fs: { getAllowedRoots: () => string[] };
      }
    | (() => {
        watcher: SidecarEventWatcherLike;
        state?: { getProject?: (id: string) => { roots?: string[] } | null | undefined };
        fs: { getAllowedRoots: () => string[] };
      });
  toolHandlers: Map<string, RegisteredToolHandler> | (() => Map<string, RegisteredToolHandler>);
  htmlPath?: string;
  dataDir?: string;
}

export interface HybridMcpHttpServerHandle {
  baseUrl: string;
  token: string;
  close: () => Promise<void>;
}

/**
 * Start an ephemeral 127.0.0.1:0 loopback HTTP server for Hybrid MCP mode.
 * Serves mtime-cached static /assets/app.css & /assets/app.js plus token-authenticated
 * /api/tool, /api/events/poll, /api/file-raw, and /api/preview-proxy with CORS support
 * for sandboxed MCP App iframes (including opaque Origin: null).
 */
export interface HybridMcpRequestHandlerHandle {
  token: string;
  handler: http.RequestListener;
}

/**
 * Create the pure HTTP request listener for Hybrid MCP mode (used by startHybridMcpHttpServer
 * and directly testable without opening OS sockets).
 */
export function createHybridMcpRequestHandler(
  opts: HybridMcpHttpServerOptions,
): HybridMcpRequestHandlerHandle {
  const token = createSidecarSessionToken();
  const getServices = () => (typeof opts.services === 'function' ? opts.services() : opts.services);
  const getToolHandlers = () =>
    typeof opts.toolHandlers === 'function' ? opts.toolHandlers() : opts.toolHandlers;

  let assetCache: {
    path: string;
    mtimeMs: number;
    css: string;
    js: string;
    versionHash: string;
  } | null = null;

  const getAssets = (): { css: string; js: string; versionHash: string } | null => {
    const targetPath = opts.htmlPath || resolveAppHtmlPath();
    try {
      const st = fs.statSync(targetPath);
      if (assetCache && assetCache.path === targetPath && assetCache.mtimeMs === st.mtimeMs) {
        return { css: assetCache.css, js: assetCache.js, versionHash: assetCache.versionHash };
      }
      const raw = fs.readFileSync(targetPath, 'utf8');
      const extracted = extractInlineAssetsFromHtml(raw);
      if (!extracted) return null;
      assetCache = { path: targetPath, mtimeMs: st.mtimeMs, ...extracted };
      return extracted;
    } catch {
      return null;
    }
  };

  const buildCorsHeaders = (req: http.IncomingMessage): Record<string, string> => {
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    return {
      'Access-Control-Allow-Origin': rawOrigin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Agy-Token',
      Vary: 'Origin',
    };
  };

  const validateHybridAuth = (
    req: http.IncomingMessage,
    parsedUrl: URL,
    requireJson: boolean,
  ): { ok: true } | { ok: false; status: number; error: string } => {
    if (req.headers.host !== undefined && !isLoopbackHostHeader(req.headers.host)) {
      return { ok: false, status: 403, error: 'Forbidden: non-loopback Host header' };
    }
    const tokenHeader = typeof req.headers['x-agy-token'] === 'string' ? req.headers['x-agy-token'] : '';
    const tokenQuery = parsedUrl.searchParams.get('token') || '';
    const provided = (tokenHeader || tokenQuery).trim();
    if (!timingSafeTokenEqual(provided, token)) {
      return { ok: false, status: 403, error: 'Forbidden: missing or invalid hybrid session token' };
    }
    if (requireJson) {
      const ct = (typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '').toLowerCase();
      if (!ct.includes('application/json')) {
        return { ok: false, status: 415, error: 'Unsupported Media Type: Content-Type application/json required' };
      }
    }
    return { ok: true };
  };

  const handler: http.RequestListener = (req, res) => {
    const cors = buildCorsHeaders(req);
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const urlPath = parsedUrl.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/health') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, mode: 'mcp-hybrid', version: '1.2.0' }));
      return;
    }

    if (req.method === 'GET' && (urlPath === '/assets/app.css' || urlPath === '/assets/app.js')) {
      const assets = getAssets();
      if (!assets) {
        res.writeHead(404, {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end('Assets not available');
        return;
      }
      const isCss = urlPath === '/assets/app.css';
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': isCss ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(isCss ? assets.css : assets.js);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/preview-proxy') {
      if (req.headers.host !== undefined && !isLoopbackHostHeader(req.headers.host)) {
        res.writeHead(403, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: non-loopback Host header' }));
        return;
      }
      void fetchLoopbackPreviewHtml(parsedUrl.searchParams.get('target') || '').then((out) => {
        if (res.writableEnded) return;
        res.writeHead(out.status, { ...cors, 'Content-Type': out.contentType });
        res.end(out.body);
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/file-raw') {
      const auth = validateHybridAuth(req, parsedUrl, false);
      if (!auth.ok) {
        res.writeHead(auth.status, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: auth.error }));
        return;
      }
      const providedToken = String(req.headers['x-agy-token'] || parsedUrl.searchParams.get('token') || '');
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      void serveRawFileRequest({
        rawPath: parsedUrl.searchParams.get('path') || '',
        token: providedToken,
        expectedToken: token,
        allowedRoots: getServices().fs.getAllowedRoots(),
        rangeHeader,
      }).then((served) => {
        if (res.writableEnded) return;
        res.writeHead(served.status, { ...cors, ...served.headers });
        if (served.errorBody !== undefined || !served.filePath) {
          res.end(served.errorBody ?? '');
          return;
        }
        const start = served.start ?? 0;
        const end = served.end ?? -1;
        if (end < start) {
          res.end();
          return;
        }
        const stream = fs.createReadStream(served.filePath, { start, end });
        stream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        stream.pipe(res);
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/events/poll') {
      const auth = validateHybridAuth(req, parsedUrl, false);
      if (!auth.ok) {
        res.writeHead(auth.status, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: auth.error }));
        return;
      }
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const sinceAiRaw = parsedUrl.searchParams.get('sinceAiTs');
      const timeoutRaw = parsedUrl.searchParams.get('timeoutMs');
      void pollSidecarEvents(getServices(), getToolHandlers(), {
        projectId: parsedUrl.searchParams.get('projectId') || undefined,
        sinceRev: parsedUrl.searchParams.get('sinceRev') || undefined,
        sinceAiTs: sinceAiRaw ? Number(sinceAiRaw) : undefined,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
        signal: ac.signal,
        activityDir: opts.dataDir,
      })
        .then((out) => {
          if (res.writableEnded) return;
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out));
        })
        .catch((err) => {
          if (res.writableEnded) return;
          res.writeHead(500, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/tool') {
      const auth = validateHybridAuth(req, parsedUrl, true);
      if (!auth.ok) {
        res.writeHead(auth.status, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: auth.error }));
        return;
      }
      const MAX_BODY_BYTES = 16 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('error', () => {
        aborted = true;
        if (!res.writableEnded) {
          res.writeHead(400, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Request stream error' }));
        }
      });
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          aborted = true;
          if (!res.writableEnded) {
            res.writeHead(413, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Payload Too Large (limit 16MB)' }));
          }
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        void (async () => {
          try {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
            const out = await invokeSidecarTool(
              getToolHandlers(),
              String(parsed.name || ''),
              parsed.args && typeof parsed.args === 'object'
                ? (parsed.args as Record<string, unknown>)
                : {},
            );
            if (!res.writableEnded) {
              res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            }
          } catch (err) {
            if (!res.writableEnded) {
              res.writeHead(400, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
            }
          }
        })();
      });
      return;
    }

    res.writeHead(404, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  };

  return { token, handler };
}

/**
 * Start an ephemeral 127.0.0.1:0 loopback HTTP server for Hybrid MCP mode.
 */
export async function startHybridMcpHttpServer(
  opts: HybridMcpHttpServerOptions,
): Promise<HybridMcpHttpServerHandle> {
  const { token, handler } = createHybridMcpRequestHandler(opts);
  const server = http.createServer(handler);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  server.unref();
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind Hybrid MCP HTTP server port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Inject Antigravity Sidecar preload script, mode flag, and optional session token right after <head>.
 */
export function renderSidecarHtml(rawHtml: string, sessionToken?: string): string {
  const expanded = expandCompressedSingleFileHtml(rawHtml);
  const tokenSnippet = sessionToken ? `window.__AGY_SIDECAR_TOKEN__=${JSON.stringify(sessionToken)};` : '';
  const injection = `<script src="/preload.js"></script><script>window.__AGY_SIDECAR_MODE__=true;${tokenSnippet}</script>`;
  if (expanded.includes('<script src="/preload.js"></script>')) {
    if (sessionToken && !expanded.includes('__AGY_SIDECAR_TOKEN__')) {
      return expanded.replace(
        'window.__AGY_SIDECAR_MODE__=true;',
        `window.__AGY_SIDECAR_MODE__=true;${tokenSnippet}`,
      );
    }
    return expanded;
  }
  const headMatch = expanded.match(/<head[^>]*>/i);
  if (headMatch && typeof headMatch.index === 'number') {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${expanded.slice(0, insertAt)}${injection}${expanded.slice(insertAt)}`;
  }
  return `${injection}${expanded}`;
}

/**
 * Unified tool dispatcher for Sidecar /api/tool endpoint.
 */
export async function invokeSidecarTool(
  toolHandlers: Map<string, RegisteredToolHandler>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<SidecarToolInvocationResponse> {
  const toolName = String(name || '').trim();
  const handler = toolHandlers.get(toolName);
  if (!handler) {
    return { ok: false, error: `Unknown tool: ${toolName || '(empty)'}` };
  }
  try {
    const raw = (await handler(args ?? {}, {})) as {
      isError?: boolean;
      structuredContent?: unknown;
      content?: Array<{ type?: string; text?: string }>;
    } | null;

    let data: unknown = raw?.structuredContent;
    if (data === undefined && Array.isArray(raw?.content)) {
      const textItem = raw.content.find((c) => c && typeof c.text === 'string');
      if (textItem?.text) {
        try {
          data = JSON.parse(textItem.text);
        } catch {
          data = { text: textItem.text };
        }
      }
    }

    if (raw?.isError) {
      const errObj = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
      const msg =
        (errObj && typeof errObj.error === 'string' && errObj.error) ||
        (errObj && typeof errObj.message === 'string' && errObj.message) ||
        'Tool execution failed';
      return { ok: false, error: msg };
    }

    return { ok: true, result: data ?? {} };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface SidecarAppLike {
  page(routePath: string, handler: () => string | Promise<string>): void;
  api(
    routePath: string,
    handler: (data: Record<string, unknown>) => unknown | Promise<unknown>,
    method?: string,
  ): void;
  run(): Promise<void>;
}

interface SidecarSdkModule {
  SidecarApp?: new () => SidecarAppLike;
  Response?: new (body: string | Buffer, opts?: { contentType?: string; status?: number; headers?: Record<string, string> }) => unknown;
}

async function loadSidecarSdk(): Promise<SidecarSdkModule | null> {
  try {
    const pkgName = 'sidecar_sdk';
    const mod = (await import(/* @vite-ignore */ pkgName)) as SidecarSdkModule;
    if (mod?.SidecarApp) return mod;
  } catch {
    // Fallback to file paths below
  }

  const candidatePaths = [
    process.env.ANTIGRAVITY_SIDECAR_SDK_PATH,
    path.resolve(__dirname, '../../../../node_modules/sidecar_sdk/index.mjs'),
    path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidatePaths) {
    try {
      if (fs.existsSync(candidate)) {
        const fileHref = pathToFileURL(candidate).href;
        const mod = (await import(/* @vite-ignore */ fileHref)) as SidecarSdkModule;
        if (mod?.SidecarApp) return mod;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
    if (arg.startsWith('--data_dir=')) return arg.slice('--data_dir='.length);
    if ((arg === '--data-dir' || arg === '--data_dir') && argv[i + 1]) return argv[i + 1];
  }
  return (
    process.env.AGY_STUDIO_DATA_DIR ||
    process.env.AGY_GIT_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-studio')
  );
}

function resolveAppHtmlPath(): string {
  const candidates = [
    process.env.AGY_STUDIO_HTML_PATH,
    path.resolve(__dirname, '../../dist/app.html'),
    path.resolve(__dirname, 'app.html'),
    path.resolve(process.cwd(), 'dist/app.html'),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0] || path.resolve(process.cwd(), 'dist/app.html');
}

export interface SidecarEventPollOptions {
  projectId?: string;
  sinceRev?: string;
  sinceAiTs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  activityDir?: string;
  hub?: SidecarEventHub;
}

export interface SidecarEventPollResult {
  changed: boolean;
  rev: string;
  recentChanges: string[];
  agentActivityLatestTs: number;
  reason?: 'fs' | 'git' | 'ai' | 'initial';
}

function readLatestActivityMtime(activityDir?: string): number {
  const dir =
    activityDir ||
    process.env.AGY_STUDIO_DATA_DIR ||
    process.env.AGY_GIT_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-studio');
  try {
    const file = path.join(dir, 'agent-activity.jsonl');
    const st = fs.statSync(file);
    return Math.floor(st.mtimeMs);
  } catch {
    return 0;
  }
}

function readGitStatSignature(roots: string[]): string {
  const parts: string[] = [];
  for (const root of roots) {
    for (const rel of ['.git/HEAD', '.git/index']) {
      try {
        const st = fs.statSync(path.join(root, rel));
        parts.push(`${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push('0');
      }
    }
  }
  return parts.join('|');
}

interface SidecarEventWatcherLike {
  addChangeListener?: (cb: (projectId: string, rev: number, paths: string[]) => void) => () => void;
}

interface SidecarHubSubscriber {
  projectId: string;
  projectRoots: string[];
  activityDir?: string;
  lastActivityMtime: number;
  lastGitSig: string;
  watcher?: SidecarEventWatcherLike;
  onChange: (reason: 'fs' | 'git' | 'ai') => void;
}

/**
 * [A-08] Process-level singleton event hub for /api/events/poll.
 * Maintains at most ONE shared 250ms stat detector & watcher listener while subscribers > 0,
 * and stops the timer immediately when subscribers drop to 0 (zero idle CPU).
 */
export class SidecarEventHub {
  private readonly subscribers = new Set<SidecarHubSubscriber>();
  private interval: NodeJS.Timeout | null = null;
  private readonly watcherUnsubs = new Map<SidecarEventWatcherLike, { count: number; unsub: () => void }>();

  get activeSubscriberCount(): number {
    return this.subscribers.size;
  }

  get hasActiveTimer(): boolean {
    return this.interval !== null;
  }

  subscribe(
    watcher: SidecarEventWatcherLike | undefined,
    params: {
      projectId: string;
      projectRoots: string[];
      activityDir?: string;
      onChange: (reason: 'fs' | 'git' | 'ai') => void;
    },
  ): () => void {
    const sub: SidecarHubSubscriber = {
      projectId: params.projectId,
      projectRoots: params.projectRoots,
      activityDir: params.activityDir,
      lastActivityMtime: readLatestActivityMtime(params.activityDir),
      lastGitSig: readGitStatSignature(params.projectRoots),
      watcher,
      onChange: params.onChange,
    };

    this.subscribers.add(sub);

    if (watcher && typeof watcher.addChangeListener === 'function') {
      const existing = this.watcherUnsubs.get(watcher);
      if (existing) {
        existing.count++;
      } else {
        const unsub = watcher.addChangeListener((changedProjectId) => {
          this.notifyFsChange(watcher, changedProjectId);
        });
        this.watcherUnsubs.set(watcher, { count: 1, unsub });
      }
    }

    this.ensureTimer();

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.subscribers.delete(sub);
      if (watcher) {
        const rec = this.watcherUnsubs.get(watcher);
        if (rec) {
          rec.count--;
          if (rec.count <= 0) {
            this.watcherUnsubs.delete(watcher);
            try {
              rec.unsub();
            } catch {
              // ignore
            }
          }
        }
      }
      if (this.subscribers.size === 0) {
        this.stopTimer();
      }
    };
  }

  private notifyFsChange(watcher: SidecarEventWatcherLike, changedProjectId: string): void {
    const snapshot = [...this.subscribers];
    for (const sub of snapshot) {
      if (sub.watcher !== watcher) continue;
      if (!sub.projectId || changedProjectId === sub.projectId) {
        sub.onChange('fs');
      }
    }
  }

  private ensureTimer(): void {
    if (this.interval || this.subscribers.size === 0) return;
    this.interval = setInterval(() => {
      this.tick();
    }, 250);
    if (typeof this.interval.unref === 'function') this.interval.unref();
  }

  private stopTimer(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private tick(): void {
    if (this.subscribers.size === 0) {
      this.stopTimer();
      return;
    }
    const activityCache = new Map<string, number>();
    const gitCache = new Map<string, string>();
    const snapshot = [...this.subscribers];

    for (const sub of snapshot) {
      const actKey = sub.activityDir || '__default__';
      let nextAct = activityCache.get(actKey);
      if (nextAct === undefined) {
        nextAct = readLatestActivityMtime(sub.activityDir);
        activityCache.set(actKey, nextAct);
      }
      if (nextAct !== sub.lastActivityMtime) {
        sub.lastActivityMtime = nextAct;
        sub.onChange('ai');
        continue;
      }
      if (sub.projectRoots.length > 0) {
        const gitKey = sub.projectRoots.join('\0');
        let nextGit = gitCache.get(gitKey);
        if (nextGit === undefined) {
          nextGit = readGitStatSignature(sub.projectRoots);
          gitCache.set(gitKey, nextGit);
        }
        if (nextGit !== sub.lastGitSig) {
          sub.lastGitSig = nextGit;
          sub.onChange('git');
        }
      }
    }
  }
}

export const defaultSidecarEventHub = new SidecarEventHub();

/**
 * Long-poll real-time change detector for Sidecar mode (/api/events/poll).
 * Delegates to shared SidecarEventHub so concurrent windows share a single 250ms detector.
 */
export async function pollSidecarEvents(
  services: {
    watcher: SidecarEventWatcherLike;
    state?: {
      getProject?: (id: string) => { roots?: string[] } | null | undefined;
    };
    projects?: {
      getProject?: (id: string) => { roots?: string[] } | null | undefined;
    };
  },
  toolHandlers: Map<string, RegisteredToolHandler>,
  opts: SidecarEventPollOptions = {},
): Promise<SidecarEventPollResult> {
  const projectId = String(opts.projectId || '').trim();
  const sinceRev = typeof opts.sinceRev === 'string' ? opts.sinceRev : '';
  const sinceAiTs = typeof opts.sinceAiTs === 'number' && Number.isFinite(opts.sinceAiTs) ? opts.sinceAiTs : 0;
  const timeoutMs = Math.max(100, Math.min(25_000, Number(opts.timeoutMs) || 25_000));
  const hub = opts.hub ?? defaultSidecarEventHub;

  const fetchSnapshot = async (): Promise<{
    rev: string;
    recentChanges: string[];
    agentActivityLatestTs: number;
  }> => {
    const res = await invokeSidecarTool(
      toolHandlers,
      'agy_poll_rev',
      projectId ? { projectId } : {},
    );
    const data = (res.ok && res.result && typeof res.result === 'object'
      ? (res.result as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const rev = typeof data.rev === 'string' ? data.rev : '';
    const recentChanges = Array.isArray(data.recentChanges)
      ? data.recentChanges.filter((x): x is string => typeof x === 'string')
      : [];
    const toolAiTs = typeof data.agentActivityLatestTs === 'number' ? data.agentActivityLatestTs : 0;
    const fileAiTs = opts.activityDir ? readLatestActivityMtime(opts.activityDir) : 0;
    return {
      rev,
      recentChanges,
      agentActivityLatestTs: Math.max(toolAiTs, fileAiTs),
    };
  };

  const initial = await fetchSnapshot();
  if ((sinceRev && initial.rev && initial.rev !== sinceRev) || (sinceAiTs > 0 && initial.agentActivityLatestTs > sinceAiTs)) {
    return {
      changed: true,
      ...initial,
      reason: sinceAiTs > 0 && initial.agentActivityLatestTs > sinceAiTs ? 'ai' : 'initial',
    };
  }

  if (opts.signal?.aborted) {
    return { changed: false, ...initial };
  }

  const projectRoots = projectId
    ? ((services.state?.getProject?.(projectId) ?? services.projects?.getProject?.(projectId))?.roots ?? [])
    : [];

  return new Promise<SidecarEventPollResult>((resolve) => {
    let settled = false;
    let unsubHub: (() => void) | null = null;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubHub) {
        try {
          unsubHub();
        } catch {
          // ignore
        }
        unsubHub = null;
      }
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (payload: SidecarEventPollResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    let triggering = false;

    const triggerChange = (reason: 'fs' | 'git' | 'ai') => {
      if (settled || triggering) return;
      triggering = true;
      void fetchSnapshot()
        .then((snap) => {
          finish({ changed: true, ...snap, reason });
        })
        .catch(() => {
          finish({ changed: true, ...initial, reason });
        });
    };

    const onAbort = () => {
      finish({ changed: false, ...initial });
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    unsubHub = hub.subscribe(services.watcher, {
      projectId,
      projectRoots,
      activityDir: opts.activityDir,
      onChange: triggerChange,
    });

    timer = setTimeout(() => {
      finish({ changed: false, ...initial });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

async function startSidecarEntry(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const htmlPath = resolveAppHtmlPath();
  const sessionToken = createSidecarSessionToken();
  const { services, toolHandlers } = createAgyStudioServer({ dataDir, htmlPath });

  const cleanup = () => {
    services.watcher.disposeAll();
    services.terminal.disposeAll();
    services.lsp.disposeAll();
  };
  process.on('beforeExit', cleanup);
  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  let cachedHtml: { path: string; mtimeMs: number; html: string } | null = null;
  const getSidecarHtml = (): string => {
    const resolvedPath = resolveAppHtmlPath();
    try {
      const st = fs.statSync(resolvedPath);
      if (cachedHtml && cachedHtml.path === resolvedPath && cachedHtml.mtimeMs === st.mtimeMs) {
        return cachedHtml.html;
      }
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      const html = renderSidecarHtml(raw, sessionToken);
      cachedHtml = { path: resolvedPath, mtimeMs: st.mtimeMs, html };
      return html;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return renderSidecarHtml(
        `<!doctype html><html><head><meta charset="utf-8"><title>AGY Studio</title></head><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>AGY Studio HTML 未找到</h3><pre>${msg}</pre></body></html>`,
        sessionToken,
      );
    }
  };

  const hasSidecarEnv = Boolean(
    process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN &&
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,
  );

  if (hasSidecarEnv) {
    const sdk = await loadSidecarSdk();
    if (sdk?.SidecarApp) {
      const app = new sdk.SidecarApp();
      app.page('/', () => {
        const html = getSidecarHtml();
        return sdk.Response
          ? (new sdk.Response(html, { contentType: 'text/html; charset=utf-8' }) as unknown as string)
          : html;
      });
      app.api(
        '/api/tool',
        async (data) =>
          invokeSidecarTool(
            toolHandlers,
            String(data?.name || ''),
            data?.args && typeof data.args === 'object' ? (data.args as Record<string, unknown>) : {},
          ),
        'POST',
      );
      app.api(
        '/api/events/poll',
        async (data) =>
          pollSidecarEvents(services, toolHandlers, {
            projectId: typeof data?.projectId === 'string' ? data.projectId : undefined,
            sinceRev: typeof data?.sinceRev === 'string' ? data.sinceRev : undefined,
            sinceAiTs: data?.sinceAiTs !== undefined ? Number(data.sinceAiTs) : undefined,
            timeoutMs: data?.timeoutMs !== undefined ? Number(data.timeoutMs) : undefined,
            activityDir: dataDir,
          }),
        'GET',
      );
      app.api(
        '/api/file-raw',
        async (data) => {
          const served = await serveRawFileRequest({
            rawPath: String(data?.path || ''),
            token: String(data?.token || ''),
            expectedToken: sessionToken,
            allowedRoots: services.fs.getAllowedRoots(),
            rangeHeader: typeof data?.range === 'string' ? data.range : undefined,
          });
          if (served.errorBody !== undefined || !served.filePath) {
            return sdk.Response
              ? new sdk.Response(served.errorBody ?? '', {
                  status: served.status,
                  contentType: served.headers['Content-Type'],
                  headers: served.headers,
                })
              : { ok: false, error: served.errorBody || 'Error' };
          }
          const start = served.start ?? 0;
          const end = served.end ?? -1;
          const len = end >= start ? end - start + 1 : 0;
          const MAX_SIDECAR_SDK_RAW_BYTES = 32 * 1024 * 1024;
          if (len > MAX_SIDECAR_SDK_RAW_BYTES) {
            return sdk.Response
              ? new sdk.Response('Payload Too Large', { status: 413, contentType: 'text/plain; charset=utf-8' })
              : { ok: false, error: 'Payload Too Large' };
          }
          const buf = Buffer.alloc(len);
          if (len > 0) {
            const fh = await fs.promises.open(served.filePath, 'r');
            try {
              await fh.read(buf, 0, len, start);
            } finally {
              await fh.close();
            }
          }
          return sdk.Response
            ? new sdk.Response(buf, {
                status: served.status,
                contentType: served.headers['Content-Type'],
                headers: served.headers,
              })
            : buf;
        },
        'GET',
      );
      app.api(
        '/api/preview-proxy',
        async (data) => {
          const out = await fetchLoopbackPreviewHtml(String(data?.target || ''));
          return sdk.Response
            ? new sdk.Response(out.body, { contentType: out.contentType, status: out.status })
            : out.body;
        },
        'GET',
      );
      app.api('/api/health', () => ({ ok: true, mode: 'sidecar', version: '1.2.0' }), 'GET');
      await app.run();
      return;
    }
  }

  // Standalone local HTTP server fallback (for local debugging & testing without Antigravity LS)
  const port = Number(process.env.PORT || 8769);
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const urlPath = parsedUrl.pathname;
    if (req.method === 'GET' && urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(getSidecarHtml());
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, mode: 'standalone', version: '1.2.0' }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/preview-proxy') {
      void fetchLoopbackPreviewHtml(parsedUrl.searchParams.get('target') || '').then((out) => {
        res.writeHead(out.status, { 'Content-Type': out.contentType });
        res.end(out.body);
      });
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/file-raw') {
      const hostCheck = req.headers.host;
      if (hostCheck && !isLoopbackHostHeader(hostCheck)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: non-loopback Host header' }));
        return;
      }
      const token = String(req.headers['x-agy-token'] || parsedUrl.searchParams.get('token') || '');
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      void serveRawFileRequest({
        rawPath: parsedUrl.searchParams.get('path') || '',
        token,
        expectedToken: sessionToken,
        allowedRoots: services.fs.getAllowedRoots(),
        rangeHeader,
      }).then((served) => {
        if (res.writableEnded) return;
        res.writeHead(served.status, served.headers);
        if (served.errorBody !== undefined || !served.filePath) {
          res.end(served.errorBody ?? '');
          return;
        }
        const start = served.start ?? 0;
        const end = served.end ?? -1;
        if (end < start) {
          res.end();
          return;
        }
        const stream = fs.createReadStream(served.filePath, { start, end });
        stream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        stream.pipe(res);
      });
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/events/poll') {
      const auth = validateSidecarRequest(
        {
          method: 'GET',
          urlPath,
          host: req.headers.host,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          tokenHeader: typeof req.headers['x-agy-token'] === 'string' ? req.headers['x-agy-token'] : undefined,
          tokenQuery: parsedUrl.searchParams.get('token') || undefined,
          requireJson: false,
        },
        sessionToken,
      );
      if (!auth.ok) {
        res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: auth.error }));
        return;
      }
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const sinceAiRaw = parsedUrl.searchParams.get('sinceAiTs');
      const timeoutRaw = parsedUrl.searchParams.get('timeoutMs');
      void pollSidecarEvents(services, toolHandlers, {
        projectId: parsedUrl.searchParams.get('projectId') || undefined,
        sinceRev: parsedUrl.searchParams.get('sinceRev') || undefined,
        sinceAiTs: sinceAiRaw ? Number(sinceAiRaw) : undefined,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
        signal: ac.signal,
        activityDir: dataDir,
      })
        .then((out) => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out));
        })
        .catch((err) => {
          if (res.writableEnded) return;
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        });
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/tool') {
      const auth = validateSidecarRequest(
        {
          method: 'POST',
          urlPath,
          host: req.headers.host,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          tokenHeader: typeof req.headers['x-agy-token'] === 'string' ? req.headers['x-agy-token'] : undefined,
          contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
          requireJson: true,
        },
        sessionToken,
      );
      if (!auth.ok) {
        res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: auth.error }));
        return;
      }
      const MAX_BODY_BYTES = 16 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('error', () => {
        aborted = true;
        if (!res.writableEnded) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Request stream error' }));
        }
      });
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          aborted = true;
          if (!res.writableEnded) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Payload Too Large (limit 16MB)' }));
          }
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        void (async () => {
          try {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
            const out = await invokeSidecarTool(
              toolHandlers,
              String(parsed.name || ''),
              parsed.args && typeof parsed.args === 'object'
                ? (parsed.args as Record<string, unknown>)
                : {},
            );
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            }
          } catch (err) {
            if (!res.writableEnded) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
            }
          }
        })();
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  server.listen(port, '127.0.0.1', () => {
    process.stderr.write(`[agy-studio] Sidecar standalone server listening on 127.0.0.1:${port}\n`);
  });
}

declare const __AGY_ENTRY_ROLE__: string | undefined;

function isExecutedDirectly(): boolean {
  if (typeof __AGY_ENTRY_ROLE__ === 'string' && __AGY_ENTRY_ROLE__ !== 'sidecar') {
    return false;
  }
  const entry = process.argv[1];
  if (!entry) return false;
  const resolveReal = (p: string): string => {
    const abs = path.resolve(p);
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  };
  return resolveReal(entry) === resolveReal(__filename);
}

if (isExecutedDirectly()) {
  startSidecarEntry().catch((err) => {
    process.stderr.write(`[agy-studio] Sidecar fatal error: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}
