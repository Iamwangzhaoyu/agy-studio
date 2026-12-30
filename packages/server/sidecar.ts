import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAgyStudioServer } from './index';
import type { RegisteredToolHandler } from './register-tools';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface SidecarToolInvocationResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/**
 * Inject Antigravity Sidecar preload script and mode flag right after <head>.
 */
export function renderSidecarHtml(rawHtml: string): string {
  const injection = '<script src="/preload.js"></script><script>window.__AGY_SIDECAR_MODE__=true;</script>';
  if (rawHtml.includes('window.__AGY_SIDECAR_MODE__')) return rawHtml;
  const headMatch = rawHtml.match(/<head[^>]*>/i);
  if (headMatch && typeof headMatch.index === 'number') {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}${injection}${rawHtml.slice(insertAt)}`;
  }
  return `${injection}${rawHtml}`;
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

async function startSidecarEntry(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const htmlPath = resolveAppHtmlPath();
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
      const html = renderSidecarHtml(raw);
      cachedHtml = { path: resolvedPath, mtimeMs: st.mtimeMs, html };
      return html;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return renderSidecarHtml(
        `<!doctype html><html><head><meta charset="utf-8"><title>AGY Studio</title></head><body style="background:#181818;color:#ccc;font-family:sans-serif;padding:24px;"><h3>AGY Studio HTML 未找到</h3><pre>${msg}</pre></body></html>`,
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
      app.api('/api/health', () => ({ ok: true, mode: 'sidecar', version: '1.2.0' }), 'GET');
      await app.run();
      return;
    }
  }

  // Standalone local HTTP server fallback (for local debugging & testing without Antigravity LS)
  const port = Number(process.env.PORT || 8769);
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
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
    if (req.method === 'POST' && urlPath === '/api/tool') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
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
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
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

function isExecutedDirectly(): boolean {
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
