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

export interface SidecarEventPollOptions {
  projectId?: string;
  sinceRev?: string;
  sinceAiTs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  activityDir?: string;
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

/**
 * Long-poll real-time change detector for Sidecar mode (/api/events/poll).
 * Subscribes to FsWatcher + lightweight stat checks for agent-activity.jsonl and .git/{HEAD,index}.
 */
export async function pollSidecarEvents(
  services: {
    watcher: {
      addChangeListener?: (cb: (projectId: string, rev: number, paths: string[]) => void) => () => void;
    };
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
  let lastGitSig = readGitStatSignature(projectRoots);
  let lastActivityMtime = readLatestActivityMtime(opts.activityDir);

  return new Promise<SidecarEventPollResult>((resolve) => {
    let settled = false;
    let unsubWatcher: (() => void) | null = null;
    let timer: NodeJS.Timeout | null = null;
    let interval: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      if (unsubWatcher) {
        try {
          unsubWatcher();
        } catch {
          // ignore
        }
        unsubWatcher = null;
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

    const triggerChange = (reason: 'fs' | 'git' | 'ai') => {
      if (settled) return;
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

    if (typeof services.watcher?.addChangeListener === 'function') {
      unsubWatcher = services.watcher.addChangeListener((changedProjectId) => {
        if (!projectId || changedProjectId === projectId) {
          triggerChange('fs');
        }
      });
    }

    interval = setInterval(() => {
      if (settled) return;
      const nextActivityMtime = readLatestActivityMtime(opts.activityDir);
      if (nextActivityMtime !== lastActivityMtime) {
        lastActivityMtime = nextActivityMtime;
        triggerChange('ai');
        return;
      }
      if (projectRoots.length > 0) {
        const nextGitSig = readGitStatSignature(projectRoots);
        if (nextGitSig !== lastGitSig) {
          lastGitSig = nextGitSig;
          triggerChange('git');
        }
      }
    }, 250);
    if (typeof interval.unref === 'function') interval.unref();

    timer = setTimeout(() => {
      finish({ changed: false, ...initial });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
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
    if (req.method === 'GET' && urlPath === '/api/events/poll') {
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
