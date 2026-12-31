import {
  App,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import type { OpenToolResult } from '@shared/types';
import {
  createInlineCommentId,
  inlineCommentsStore,
  type InlineReviewComment,
} from './utils/inlineComments';

export interface SidecarRealtimeEvent {
  changed: boolean;
  rev: string;
  recentChanges: string[];
  agentActivityLatestTs: number;
  reason?: 'fs' | 'git' | 'ai' | 'initial';
}

export interface SidecarHostApi {
  conversationId?: string | null;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  getWorkspaceUris?: () => Promise<string[]>;
  onWorkspaceChange?: (cb: (uris: string[]) => void) => (() => void) | void;
  agent?: {
    sendMessage?: (text: string) => Promise<unknown>;
    startConversation?: (text: string) => Promise<unknown>;
  };
  ui?: {
    toggleAuxPane?: (opts: { tabType: string; uri: string }) => Promise<unknown>;
    addArtifactComment?: (opts: {
      id: string;
      uri?: string;
      comment: string;
      selection?: string;
      pageTitle?: string;
      sidecarViewLink?: string;
      fallbackConversationId?: string;
    }) => Promise<unknown>;
    replaceArtifactComment?: (opts: {
      id: string;
      uri?: string;
      comment: string;
      selection?: string;
      pageTitle?: string;
      sidecarViewLink?: string;
    }) => Promise<unknown>;
    removeArtifactComment?: (id: string) => Promise<unknown>;
    onArtifactCommentRemoved?: (cb: (id: string) => void) => (() => void) | void;
    setTabTitle?: (title: string | null) => Promise<unknown> | void;
  };
}

export interface HybridHttpConfig {
  baseUrl: string;
  token: string;
}

declare global {
  interface Window {
    sidecar?: SidecarHostApi;
    __AGY_SIDECAR_MODE__?: boolean;
    __AGY_SIDECAR_TOKEN__?: string;
    __AGY_HYBRID_HTTP__?: HybridHttpConfig;
  }
}

export function getSidecarToken(): string | null {
  if (typeof window === 'undefined') return null;
  const tok = window.__AGY_SIDECAR_TOKEN__;
  return typeof tok === 'string' && tok.length > 0 ? tok : null;
}

export function getHybridHttpConfig(): HybridHttpConfig | null {
  if (typeof window === 'undefined') return null;
  const cfg = window.__AGY_HYBRID_HTTP__;
  if (!cfg || typeof cfg.baseUrl !== 'string' || typeof cfg.token !== 'string') return null;
  const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, '');
  const token = cfg.token.trim();
  if (!baseUrl || !token) return null;
  return { baseUrl, token };
}

export function buildSidecarFileRawUrl(absPath: string): string | null {
  if (!absPath) return null;
  const hybrid = getHybridHttpConfig();
  if (hybrid && bridge.getMode() === 'mcp') {
    return `${hybrid.baseUrl}/api/file-raw?path=${encodeURIComponent(absPath)}&token=${encodeURIComponent(hybrid.token)}`;
  }
  if (bridge.getMode() !== 'sidecar') return null;
  if (typeof window !== 'undefined') {
    const proto = window.location?.protocol || '';
    // SafeContentFrame runs on blob: where relative /api/... URLs cannot resolve for <iframe>/<audio>/<video>
    if (proto !== 'http:' && proto !== 'https:') return null;
  }
  const token = getSidecarToken();
  if (!token) return null;
  return `/api/file-raw?path=${encodeURIComponent(absPath)}&token=${encodeURIComponent(token)}`;
}

export interface HostCapabilitiesSummary {
  canCallServer: boolean;
  canUpdateContext: boolean;
  canSendMessage: boolean;
  theme: 'dark' | 'light';
}

export interface BootStageInfo {
  label: string;
  percent: number;
  step: number; // 0: engine, 1: host, 2: workspace, 3: project/git
}

export interface OutputLogEntry {
  id: number;
  time: string;
  level: 'info' | 'warn' | 'error';
  source: string;
  message: string;
}

const MAX_OUTPUT_LOGS = 120;
const KEY_OP_TOOLS = new Set([
  'agy_fs_write_file',
  'agy_fs_delete',
  'agy_history_restore',
  'agy_git_commit',
  'agy_git_create_tag',
  'agy_git_checkout',
  'agy_lsp_install',
]);

type ToolResultHandler = (payload: OpenToolResult) => void;
type ThemeChangeHandler = (theme: 'dark' | 'light') => void;
type StageHandler = (stage: BootStageInfo) => void;
type OutputLogHandler = (logs: OutputLogEntry[]) => void;

// Zero-zod StandardSchema passthrough to avoid bundling zod v4 (~300KB) into the webview HTML
const PASSTHROUGH_SCHEMA = {
  '~standard': {
    version: 1 as const,
    vendor: 'agy-studio',
    validate: (value: unknown) => ({ value: (value ?? {}) as { isError?: boolean } }),
  },
};

const MAX_CONCURRENT_TOOL_CALLS = 8; // Regular tool calls cap
const MAX_CONCURRENT_TERM_POLLS = 4; // Separate cap for terminal long-polls so typing/UI NEVER queues behind polls (8+4=12 << host cap 24)
const DEFAULT_TOOL_TIMEOUT_MS = 25_000;
const LONG_TOOL_TIMEOUT_MS = 90_000;
const LONG_OP_TOOLS = new Set([
  'agy_lsp_install',
  'agy_git_push',
  'agy_git_pull',
  'agy_git_fetch',
  'agy_fs_search',
  'agy_fs_replace',
]);
const DEDUPE_READ_TOOLS = new Set([
  'agy_poll_rev',
  'agy_project_snapshot',
  'agy_fs_list_dir',
  'agy_git_branches',
  'agy_git_blame',
  'agy_fs_npm_deps',
]);

export function fileUriToLocalPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('file://')) return trimmed;
  let rest = trimmed.slice('file://'.length);
  if (rest.startsWith('localhost/')) {
    rest = rest.slice('localhost'.length);
  }
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep raw if malformed percent-encoding
  }
  // Windows drive letter URI: /C:/Users/... -> C:/Users/...
  if (/^\/[A-Za-z]:\//.test(rest)) {
    return rest.slice(1);
  }
  return rest;
}

export function detectThemeFromCssColor(color: string | undefined): 'dark' | 'light' | null {
  if (!color) return null;
  const c = color.trim().toLowerCase();
  let r = 0;
  let g = 0;
  let b = 0;
  const hexMatch = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3) {
      r = parseInt(h[0] + h[0], 16);
      g = parseInt(h[1] + h[1], 16);
      b = parseInt(h[2] + h[2], 16);
    } else {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    }
  } else {
    const rgbMatch = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (!rgbMatch) return null;
    r = Number(rgbMatch[1]);
    g = Number(rgbMatch[2]);
    b = Number(rgbMatch[3]);
  }
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.52 ? 'light' : 'dark';
}

export function isImeComposing(
  e: { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } },
): boolean {
  return Boolean(
    e.isComposing ||
    e.keyCode === 229 ||
    e.nativeEvent?.isComposing ||
    e.nativeEvent?.keyCode === 229,
  );
}

export class AgyBridge {
  private app: App | null = null;
  private mode: 'sidecar' | 'mcp' | 'none' = 'none';
  private connected = false;
  private mcpConnected = false;
  private initPromise: Promise<void> | null = null;
  private toolResultListeners = new Set<ToolResultHandler>();
  private themeListeners = new Set<ThemeChangeHandler>();
  private stageListeners = new Set<StageHandler>();
  private pendingInitialPayload: OpenToolResult | null = null;
  private bootStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  private inFlight = 0;
  private waitQueue: Array<() => void> = [];
  private pollInFlight = 0;
  private pollWaitQueue: Array<() => void> = [];
  private dedupeMap = new Map<string, Promise<unknown>>();
  private workspaceListeners = new Set<(ws: string) => void>();
  private lastDetectedWorkspace: string | undefined;
  private sidecarThemeBound = false;
  public capabilities: HostCapabilitiesSummary = {
    canCallServer: false,
    canUpdateContext: false,
    canSendMessage: false,
    theme: 'dark',
  };

  getMode(): 'sidecar' | 'mcp' | 'none' {
    return this.mode;
  }

  getBootElapsedMs(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return Math.round(now - this.bootStartedAt);
  }

  private extractWorkspaceFromContext(raw: unknown): string | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const ctx = raw as Record<string, unknown>;
    for (const key of ['workspacePath', 'workspaceUri', 'workspaceRoot', 'cwd', 'rootUri', 'projectPath']) {
      const v = ctx[key];
      if (typeof v === 'string' && v.trim()) return fileUriToLocalPath(v);
    }
    const nested = ctx.workspace;
    if (nested && typeof nested === 'object') {
      const obj = nested as Record<string, unknown>;
      for (const k of ['path', 'uri', 'rootPath']) {
        const v = obj[k];
        if (typeof v === 'string' && v.trim()) return fileUriToLocalPath(v);
      }
    }
    for (const arrKey of ['workspaceFolders', 'roots', 'workspaceUris']) {
      const arr = ctx[arrKey];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const first = arr[0];
      if (typeof first === 'string' && first.trim()) return fileUriToLocalPath(first);
      if (first && typeof first === 'object') {
        const rec = first as Record<string, unknown>;
        for (const k of ['uri', 'path', 'rootPath']) {
          const v = rec[k];
          if (typeof v === 'string' && v.trim()) return fileUriToLocalPath(v);
        }
      }
    }
    return undefined;
  }

  getDetectedHostWorkspace(): string | undefined {
    if (this.mode === 'sidecar') {
      return this.lastDetectedWorkspace;
    }
    return this.extractWorkspaceFromContext(this.app?.getHostContext()) || this.lastDetectedWorkspace;
  }

  onHostWorkspaceChange(cb: (ws: string) => void): () => void {
    this.workspaceListeners.add(cb);
    return () => this.workspaceListeners.delete(cb);
  }

  private emitStage(label: string, percent: number, step: number) {
    const info: BootStageInfo = { label, percent, step };
    for (const fn of this.stageListeners) fn(info);
  }

  onStage(cb: StageHandler): () => void {
    this.stageListeners.add(cb);
    return () => this.stageListeners.delete(cb);
  }

  async init(): Promise<void> {
    if (this.connected) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInit().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private handleSidecarWorkspaceUris(uris: unknown): void {
    if (!Array.isArray(uris) || uris.length === 0) return;
    const first = uris.find((u): u is string => typeof u === 'string' && u.trim().length > 0);
    if (!first) return;
    const localPath = fileUriToLocalPath(first);
    if (localPath && localPath !== this.lastDetectedWorkspace) {
      this.lastDetectedWorkspace = localPath;
      for (const fn of this.workspaceListeners) fn(localPath);
    }
  }

  private async doInit(): Promise<void> {
    const isSidecar =
      typeof window !== 'undefined' &&
      Boolean(window.sidecar || window.__AGY_SIDECAR_MODE__);

    if (isSidecar) {
      this.mode = 'sidecar';
      this.connected = true;
      const computedBg =
        typeof document !== 'undefined'
          ? getComputedStyle(document.documentElement).getPropertyValue('--background')
          : '';
      const initialTheme =
        detectThemeFromCssColor(computedBg) ||
        (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark');
      this.capabilities = {
        canCallServer: true,
        canUpdateContext: true,
        canSendMessage: true,
        theme: initialTheme,
      };
      this.emitStage('Sidecar 原生通道已就绪，正在加载工作区...', 76, 2);

      if (!this.sidecarThemeBound && typeof window !== 'undefined') {
        this.sidecarThemeBound = true;
        window.addEventListener('message', (ev: MessageEvent) => {
          const data = ev.data as {
            type?: string;
            cssVariables?: Record<string, string>;
            payload?: { cssVariables?: Record<string, string> };
          } | null;
          if (!data || data.type !== 'theme-change') return;
          const vars = data.payload?.cssVariables || data.cssVariables;
          if (vars && typeof vars === 'object') {
            for (const [k, v] of Object.entries(vars)) {
              if (k.startsWith('--') && typeof v === 'string') {
                document.documentElement.style.setProperty(k, v);
              }
            }
            const nextTheme = detectThemeFromCssColor(vars['--background']);
            if (nextTheme && nextTheme !== this.capabilities.theme) {
              this.capabilities.theme = nextTheme;
              for (const fn of this.themeListeners) fn(nextTheme);
            }
          }
        });
      }

      const sc = window.sidecar;
      try {
        sc?.onWorkspaceChange?.((uris) => this.handleSidecarWorkspaceUris(uris));
      } catch {
        // ignore
      }
      try {
        sc?.ui?.onArtifactCommentRemoved?.((removedId) => {
          this.contextPills = this.contextPills.filter((p) => p.id !== removedId);
          inlineCommentsStore.removeById(removedId);
          this.emitContextPills();
        });
      } catch {
        // ignore
      }
      if (sc?.getWorkspaceUris) {
        try {
          const uris = await Promise.race([
            sc.getWorkspaceUris(),
            new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 200)),
          ]);
          this.handleSidecarWorkspaceUris(uris);
        } catch {
          // Non-blocking startup
        }
      }
      return;
    }

    const hybrid = getHybridHttpConfig();
    this.emitStage(
      hybrid ? 'Hybrid HTTP 通道已就绪，正在加载工作区...' : '引擎已就绪，正在连接 Antigravity 宿主...',
      hybrid ? 76 : 42,
      hybrid ? 2 : 1,
    );
    // Disable autoResize & webMcpBridge to avoid layout thrashing and extra startup probing
    const app = new App(
      { name: 'AGY Studio', version: '1.2.0' },
      {},
      { autoResize: false, webMcpBridge: false },
    );
    this.app = app;

    // Register handlers BEFORE connect() per MCP Apps spec
    app.ontoolinput = () => {
      this.emitStage('正在接收当前对话工作区上下文...', 58, 2);
    };

    app.ontoolresult = (result) => {
      const parsed = extractStructured<OpenToolResult>(result);
      if (parsed) {
        this.emitStage('工作区已就绪，正在渲染界面...', 96, 3);
        this.pendingInitialPayload = parsed;
        for (const fn of this.toolResultListeners) fn(parsed);
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        // Never overwrite user's explicit light/dark preference directly on <html>;
        // notify App.tsx so it applies hostTheme ONLY when settings.theme === 'auto'.
        this.capabilities.theme = ctx.theme === 'light' ? 'light' : 'dark';
        for (const fn of this.themeListeners) fn(this.capabilities.theme);
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      const ws = this.extractWorkspaceFromContext(ctx);
      if (ws && ws !== this.lastDetectedWorkspace) {
        this.lastDetectedWorkspace = ws;
        for (const fn of this.workspaceListeners) fn(ws);
      }
    };

    const connectMcpHost = async () => {
      await app.connect();
      this.mcpConnected = true;
      this.mode = 'mcp';
      this.connected = true;
      this.emitStage('已连接宿主，正在探测当前项目与文件树...', 72, 2);
      const ctx = app.getHostContext();
      const detectedWs = this.extractWorkspaceFromContext(ctx);
      if (detectedWs && detectedWs !== this.lastDetectedWorkspace) {
        this.lastDetectedWorkspace = detectedWs;
        for (const fn of this.workspaceListeners) fn(detectedWs);
      }
      if (ctx?.theme) {
        const nextTheme = ctx.theme === 'light' ? 'light' : 'dark';
        if (nextTheme !== this.capabilities.theme) {
          this.capabilities.theme = nextTheme;
          for (const fn of this.themeListeners) fn(nextTheme);
        } else {
          this.capabilities.theme = nextTheme;
        }
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      const caps = app.getHostCapabilities();
      this.capabilities.canCallServer = Boolean(hybrid || caps?.serverTools);
      this.capabilities.canUpdateContext = Boolean(caps?.updateModelContext);
      this.capabilities.canSendMessage = Boolean(caps?.message);
      if (this.contextPills.length > 0 && this.capabilities.canUpdateContext) {
        void this.syncContextPills();
      }
    };

    if (hybrid) {
      // Zero-wait first paint: unlock HTTP direct data plane immediately while MCP handshake completes in background
      this.mode = 'mcp';
      this.connected = true;
      this.capabilities = {
        canCallServer: true,
        canUpdateContext: true,
        canSendMessage: true,
        theme:
          typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches
            ? 'light'
            : 'dark',
      };
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        void connectMcpHost().catch(() => {
          // Keep Hybrid HTTP data plane active even if host postMessage handshake is unavailable
        });
      }
      return;
    }

    try {
      await connectMcpHost();
    } catch {
      // Standalone browser preview fallback
      this.mode = 'none';
      this.connected = false;
    }
  }

  hasInitialPayload(): boolean {
    return this.pendingInitialPayload !== null;
  }

  onToolResult(cb: ToolResultHandler): () => void {
    this.toolResultListeners.add(cb);
    if (this.pendingInitialPayload) {
      cb(this.pendingInitialPayload);
    }
    return () => this.toolResultListeners.delete(cb);
  }

  onThemeChange(cb: ThemeChangeHandler): () => void {
    this.themeListeners.add(cb);
    return () => this.themeListeners.delete(cb);
  }

  private acquireSlot(isTermPoll: boolean): Promise<void> {
    if (isTermPoll) {
      if (this.pollInFlight < MAX_CONCURRENT_TERM_POLLS) {
        this.pollInFlight++;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        this.pollWaitQueue.push(() => {
          this.pollInFlight++;
          resolve();
        });
      });
    }
    if (this.inFlight < MAX_CONCURRENT_TOOL_CALLS) {
      this.inFlight++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.inFlight++;
        resolve();
      });
    });
  }

  private releaseSlot(isTermPoll: boolean): void {
    if (isTermPoll) {
      this.pollInFlight = Math.max(0, this.pollInFlight - 1);
      const next = this.pollWaitQueue.shift();
      if (next) next();
      return;
    }
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  private outputLogs: OutputLogEntry[] = [];
  private outputLogSeq = 0;
  private outputLogListeners = new Set<OutputLogHandler>();

  getOutputLogs(): OutputLogEntry[] {
    return this.outputLogs.slice();
  }

  onOutputLogs(cb: OutputLogHandler): () => void {
    this.outputLogListeners.add(cb);
    cb(this.getOutputLogs());
    return () => this.outputLogListeners.delete(cb);
  }

  addOutputLog(level: 'info' | 'warn' | 'error', source: string, message: string): void {
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    this.outputLogs.push({ id: ++this.outputLogSeq, time, level, source, message });
    if (this.outputLogs.length > MAX_OUTPUT_LOGS) {
      this.outputLogs.splice(0, this.outputLogs.length - MAX_OUTPUT_LOGS);
    }
    const snap = this.getOutputLogs();
    for (const fn of this.outputLogListeners) fn(snap);
  }

  clearOutputLogs(): void {
    this.outputLogs = [];
    for (const fn of this.outputLogListeners) fn([]);
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const hybrid = this.mode === 'mcp' ? getHybridHttpConfig() : null;
    if (!this.connected || (this.mode === 'mcp' && !hybrid && !this.app)) {
      throw new Error(`AGY Studio host not connected (tried to call ${name})`);
    }

    const dedupeKey = DEDUPE_READ_TOOLS.has(name) ? `${name}:${JSON.stringify(args)}` : null;
    if (dedupeKey && this.dedupeMap.has(dedupeKey)) {
      return this.dedupeMap.get(dedupeKey) as Promise<T>;
    }

    const isTermPoll = name === 'agy_term_poll';
    const timeoutMs = LONG_OP_TOOLS.has(name) ? LONG_TOOL_TIMEOUT_MS : DEFAULT_TOOL_TIMEOUT_MS;
    const task = (async (): Promise<T> => {
      await this.acquireSlot(isTermPoll);
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        if (this.mode === 'sidecar' || hybrid) {
          const fetchFn =
            this.mode === 'sidecar' && window.sidecar?.fetch
              ? window.sidecar.fetch.bind(window.sidecar)
              : window.fetch.bind(window);
          const endpoint = hybrid ? `${hybrid.baseUrl}/api/tool` : '/api/tool';
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          const authToken = hybrid ? hybrid.token : getSidecarToken();
          if (authToken) headers['X-Agy-Token'] = authToken;
          let resp: Response;
          try {
            resp = await Promise.race([
              fetchFn(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify({ name, args }),
              }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  reject(new Error(`工具 ${name} 响应超时（${Math.round(timeoutMs / 1000)}s），请重试`));
                }, timeoutMs);
              }),
            ]);
          } catch (httpErr) {
            if (hybrid && this.app && this.mcpConnected) {
              if (timer) {
                clearTimeout(timer);
                timer = null;
              }
              const fallbackRes = await Promise.race([
                this.app.callServerTool({ name, arguments: args }),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    reject(new Error(`工具 ${name} 响应超时（${Math.round(timeoutMs / 1000)}s），请重试`));
                  }, timeoutMs);
                }),
              ]);
              const fallbackData = extractStructured<T & { error?: string }>(fallbackRes);
              if (fallbackRes.isError || fallbackData?.error) {
                throw new Error(fallbackData?.error || `Tool ${name} failed`);
              }
              return (fallbackData ?? {}) as T;
            }
            throw httpErr;
          }
          const payload = (await resp.json()) as { ok?: boolean; result?: T; error?: string };
          if (!resp.ok || !payload?.ok) {
            const msg = payload?.error || `Tool ${name} failed (HTTP ${resp.status})`;
            if (name !== 'agy_poll_rev' && name !== 'agy_term_poll') {
              this.addOutputLog('error', name, msg);
            }
            throw new Error(msg);
          }
          if (KEY_OP_TOOLS.has(name)) {
            this.addOutputLog('info', name, 'ok');
          }
          return (payload.result ?? {}) as T;
        }

        const res = await Promise.race([
          this.app!.callServerTool({ name, arguments: args }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`工具 ${name} 响应超时（${Math.round(timeoutMs / 1000)}s），请重试`));
            }, timeoutMs);
          }),
        ]);
        const data = extractStructured<T & { error?: string }>(res);
        if (res.isError || data?.error) {
          const msg = data?.error || `Tool ${name} failed`;
          if (name !== 'agy_poll_rev' && name !== 'agy_term_poll') {
            this.addOutputLog('error', name, msg);
          }
          throw new Error(msg);
        }
        if (KEY_OP_TOOLS.has(name)) {
          this.addOutputLog('info', name, 'ok');
        }
        return (data ?? {}) as T;
      } catch (err) {
        if (name !== 'agy_poll_rev' && name !== 'agy_term_poll') {
          const msg = err instanceof Error ? err.message : String(err);
          const last = this.outputLogs[this.outputLogs.length - 1];
          if (!last || last.source !== name || last.message !== msg) {
            this.addOutputLog('error', name, msg);
          }
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        this.releaseSlot(isTermPoll);
        if (dedupeKey) this.dedupeMap.delete(dedupeKey);
      }
    })();

    if (dedupeKey) {
      this.dedupeMap.set(dedupeKey, task);
    }
    return task;
  }

  private contextPills: Array<{
    id: string;
    label: string;
    text: string;
    uri?: string;
    pageTitle?: string;
    selection?: string;
    mode?: 'full' | 'signatures';
    absPath?: string;
    fullText?: string;
    signatureText?: string;
  }> = [];
  private pillSeq = 0;
  private contextPillListeners = new Set<
    (pills: Array<{ label: string; text: string; mode?: 'full' | 'signatures'; absPath?: string }>) => void
  >();

  getContextPills(): Array<{ label: string; text: string; mode?: 'full' | 'signatures'; absPath?: string }> {
    return this.contextPills.map(({ label, text, mode, absPath }) => ({
      label,
      text,
      ...(mode ? { mode } : {}),
      ...(absPath ? { absPath } : {}),
    }));
  }

  onContextPillsChange(
    cb: (pills: Array<{ label: string; text: string; mode?: 'full' | 'signatures'; absPath?: string }>) => void,
  ): () => void {
    this.contextPillListeners.add(cb);
    return () => { this.contextPillListeners.delete(cb); };
  }

  async updateContextPillContent(
    label: string,
    patch: {
      text: string;
      mode: 'full' | 'signatures';
      absPath?: string;
      fullText?: string;
      signatureText?: string;
    },
  ): Promise<void> {
    const idx = this.contextPills.findIndex((p) => p.label === label);
    if (idx < 0) return;
    const prev = this.contextPills[idx];
    const updated = {
      ...prev,
      text: patch.text,
      mode: patch.mode,
      absPath: patch.absPath ?? prev.absPath,
      fullText: patch.fullText ?? prev.fullText ?? (prev.mode !== 'signatures' ? prev.text : undefined),
      signatureText: patch.signatureText ?? prev.signatureText,
    };
    this.contextPills[idx] = updated;
    this.emitContextPills();
    if (this.mode === 'sidecar' && window.sidecar?.ui?.replaceArtifactComment) {
      try {
        const safeUri =
          updated.uri && updated.uri.startsWith('agy-studio://')
            ? updated.uri
            : `agy-studio://context/${encodeURIComponent(updated.id)}`;
        await window.sidecar.ui.replaceArtifactComment({
          id: updated.id,
          uri: safeUri,
          comment: updated.text,
          selection: updated.selection || updated.label,
          pageTitle: updated.pageTitle || 'AGY Studio',
          sidecarViewLink: 'sidecar://agy-studio/studio/',
        });
        return;
      } catch {
        // ignore fallback
      }
    }
    if (this.mode === 'mcp' && this.app && this.mcpConnected && this.capabilities.canUpdateContext) {
      try {
        await this.app.updateModelContext({
          content: this.contextPills.map((p) => ({
            type: 'text',
            text: p.text,
            _meta: { 'com.google.antigravity/ui': { label: p.label } },
          })) as unknown as Array<{ type: 'text'; text: string }>,
        });
      } catch {
        // ignore
      }
    }
  }

  getContextPillRaw(label: string): { fullText?: string; signatureText?: string; absPath?: string; mode?: 'full' | 'signatures' } | null {
    const found = this.contextPills.find((p) => p.label === label);
    if (!found) return null;
    return {
      fullText: found.fullText ?? (found.mode !== 'signatures' ? found.text : undefined),
      signatureText: found.signatureText,
      absPath: found.absPath,
      mode: found.mode,
    };
  }

  private emitContextPills(): void {
    const snapshot = this.getContextPills();
    for (const cb of this.contextPillListeners) {
      try {
        cb(snapshot);
      } catch {
        // ignore listener errors
      }
    }
  }

  private lastAttachUri?: string;

  getSidecarBridgeDiagnostics(): {
    mode: string;
    hasSidecar: boolean;
    hasConversationId: boolean;
    hasAddArtifactComment: boolean;
    lastAttachUri?: string;
  } {
    const sc = typeof window !== 'undefined' ? window.sidecar : undefined;
    const effectiveMode = this.mode === 'mcp' && getHybridHttpConfig() ? 'mcp-hybrid' : this.mode;
    return {
      mode: effectiveMode,
      hasSidecar: Boolean(sc),
      hasConversationId: Boolean(sc?.conversationId),
      hasAddArtifactComment: Boolean(sc?.ui?.addArtifactComment),
      ...(this.lastAttachUri ? { lastAttachUri: this.lastAttachUri } : {}),
    };
  }

  private async syncContextPills(latestPill?: {
    id: string;
    label: string;
    text: string;
    uri?: string;
    pageTitle?: string;
    selection?: string;
  }): Promise<'attached' | 'attached-global' | 'copied'> {
    const combined = this.contextPills.map((p) => p.text).join('\n\n');
    if (this.mode === 'sidecar' && window.sidecar?.ui?.addArtifactComment && latestPill) {
      try {
        const rawUri = latestPill.uri?.trim();
        const safeUri =
          rawUri && (rawUri.startsWith('file://') || rawUri.startsWith('sidecar://') || rawUri.startsWith('agy-studio://'))
            ? rawUri
            : `agy-studio://context/${encodeURIComponent(latestPill.id)}`;
        const fallbackConvId = window.sidecar?.conversationId || undefined;
        await window.sidecar.ui.addArtifactComment({
          id: latestPill.id,
          uri: safeUri,
          comment: latestPill.text,
          selection: latestPill.selection || latestPill.label,
          pageTitle: latestPill.pageTitle || 'AGY Studio',
          sidecarViewLink: 'sidecar://agy-studio/studio/',
          ...(fallbackConvId ? { fallbackConversationId: fallbackConvId } : {}),
        });
        this.lastAttachUri = safeUri;
        const refMatch = latestPill.text.match(/Referenced (?:File|Directory):\s*(.+)/);
        const rootsMatch = latestPill.text.match(/^Roots:\s*(.+)$/m);
        const copyText = refMatch
          ? `@${refMatch[1].trim()}`
          : rootsMatch
            ? rootsMatch[1]
                .split(',')
                .map((r) => r.trim())
                .filter(Boolean)
                .map((r) => `@${r}`)
                .join(' ')
            : latestPill.text;
        await copyToClipboard(copyText);
        if (!fallbackConvId) {
          return 'attached-global';
        }
        return 'attached';
      } catch {
        // Fallback to clipboard below
      }
    }
    if (this.mode === 'mcp' && this.app && this.mcpConnected && this.capabilities.canUpdateContext) {
      try {
        await this.app.updateModelContext({
          content: this.contextPills.map((p) => ({
            type: 'text',
            text: p.text,
            _meta: { 'com.google.antigravity/ui': { label: p.label } },
          })) as unknown as Array<{ type: 'text'; text: string }>,
        });
        return 'attached';
      } catch {
        // Fallback below
      }
    }
    if (combined) await copyToClipboard(combined);
    return 'copied';
  }

  async attachContextPill(
    label: string,
    text: string,
    opts?: { uri?: string; pageTitle?: string; selection?: string },
  ): Promise<'attached' | 'attached-global' | 'copied'> {
    const idx = this.contextPills.findIndex((p) => p.label === label);
    const nextId = `agy_pill_${++this.pillSeq}_${Date.now()}`;
    const item: {
      id: string;
      label: string;
      text: string;
      uri?: string;
      pageTitle?: string;
      selection?: string;
    } = { id: nextId, label, text, ...opts };
    if (idx >= 0) {
      const prev = this.contextPills[idx];
      if (this.mode === 'sidecar' && window.sidecar?.ui?.removeArtifactComment) {
        try {
          await window.sidecar.ui.removeArtifactComment(prev.id);
        } catch {
          // ignore
        }
      }
      this.contextPills[idx] = item;
    } else {
      this.contextPills.push(item);
    }
    if (this.contextPills.length > 12) this.contextPills.shift();
    this.emitContextPills();
    return this.syncContextPills(item);
  }

  async removeContextPill(label: string): Promise<void> {
    const removed = this.contextPills.filter((p) => p.label === label);
    this.contextPills = this.contextPills.filter((p) => p.label !== label);
    this.emitContextPills();
    if (this.mode === 'sidecar' && window.sidecar?.ui?.removeArtifactComment) {
      for (const item of removed) {
        try {
          await window.sidecar.ui.removeArtifactComment(item.id);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (this.mode === 'mcp' && this.app && this.mcpConnected && this.capabilities.canUpdateContext) {
      try {
        await this.app.updateModelContext({
          content: this.contextPills.map((p) => ({
            type: 'text',
            text: p.text,
            _meta: { 'com.google.antigravity/ui': { label: p.label } },
          })) as unknown as Array<{ type: 'text'; text: string }>,
        });
      } catch {
        // ignore
      }
    }
  }

  async clearContextPills(): Promise<void> {
    const prev = this.contextPills.slice();
    this.contextPills = [];
    this.emitContextPills();
    if (this.mode === 'sidecar' && window.sidecar?.ui?.removeArtifactComment) {
      for (const item of prev) {
        try {
          await window.sidecar.ui.removeArtifactComment(item.id);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (this.mode === 'mcp' && this.app && this.mcpConnected && this.capabilities.canUpdateContext) {
      try {
        await this.app.updateModelContext({ content: [] });
      } catch {
        // ignore
      }
    }
  }

  async sendMessageToAI(text: string, targetNew = false): Promise<'sent' | 'copied'> {
    if (this.mode === 'sidecar' && window.sidecar?.agent) {
      try {
        const fn = targetNew
          ? window.sidecar.agent.startConversation || window.sidecar.agent.sendMessage
          : window.sidecar.agent.sendMessage;
        if (fn) {
          await fn(text);
          return 'sent';
        }
      } catch {
        // Fallback to clipboard below
      }
    }
    if (this.mode === 'mcp' && this.app && this.mcpConnected && this.capabilities.canSendMessage) {
      try {
        const params: Record<string, unknown> = {
          role: 'user',
          content: [{ type: 'text', text }],
        };
        if (targetNew) {
          params._meta = {
            'com.google.antigravity/message': { target: 'new' },
          };
        }
        await this.app.sendMessage(params as Parameters<App['sendMessage']>[0]);
        return 'sent';
      } catch {
        // Fallback below
      }
    }
    await copyToClipboard(text);
    return 'copied';
  }

  async openInNativeFileView(absPath: string): Promise<boolean> {
    const normalized = absPath.startsWith('/') ? absPath : `/${absPath.replace(/\\/g, '/')}`;
    const uri = `file://${encodeURI(normalized)}`;
    if (this.mode === 'sidecar' && window.sidecar?.ui?.toggleAuxPane) {
      try {
        await window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
        return true;
      } catch {
        return false;
      }
    }
    if (!this.app || !this.connected) return false;
    try {
      const res = await this.app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        },
        PASSTHROUGH_SCHEMA as unknown as Parameters<App['request']>[1],
      );
      return !(res as { isError?: boolean })?.isError;
    } catch {
      return false;
    }
  }

  setHostTabTitle(title: string | null): void {
    if (this.mode === 'sidecar') {
      try {
        void window.sidecar?.ui?.setTabTitle?.(title);
      } catch {
        // ignore
      }
    }
  }

  async addInlineReviewComment(input: {
    absPath: string;
    relPath: string;
    startLine: number;
    endLine: number;
    selectionText: string;
    comment: string;
    id?: string;
  }): Promise<{ comment: InlineReviewComment; status: 'attached' | 'attached-global' | 'copied' }> {
    const id = input.id || createInlineCommentId();
    const uri = `agy-studio://comment/${encodeURIComponent(id)}`;
    const lineRange =
      input.endLine > input.startLine ? `L${input.startLine}-${input.endLine}` : `L${input.startLine}`;
    const selectionLabel = `${input.relPath}#${lineRange}`;
    const trimmedComment = input.comment.trim();
    const record: InlineReviewComment = {
      id,
      absPath: input.absPath,
      relPath: input.relPath,
      startLine: input.startLine,
      endLine: input.endLine,
      codeSnippet: input.selectionText,
      text: trimmedComment,
      createdAt: Date.now(),
    };
    inlineCommentsStore.add(record);

    if (this.mode === 'sidecar' && window.sidecar?.ui?.addArtifactComment) {
      try {
        const fallbackConvId = window.sidecar?.conversationId || undefined;
        await window.sidecar.ui.addArtifactComment({
          id,
          uri,
          comment: `${selectionLabel} (${input.absPath})\n${trimmedComment}`,
          selection: selectionLabel,
          pageTitle: 'AGY Studio',
          sidecarViewLink: 'sidecar://agy-studio/studio/',
          ...(fallbackConvId ? { fallbackConversationId: fallbackConvId } : {}),
        });
        return { comment: record, status: 'attached' };
      } catch {
        // Fallback below
      }
    }

    const fence = '```';
    const snippetBlock = input.selectionText
      ? `\n${fence}\n${input.selectionText.slice(0, 1200)}\n${fence}`
      : '';
    const status = await this.attachContextPill(
      `[批注] ${selectionLabel}`,
      `Code Review Comment on ${selectionLabel} (${input.absPath}):\n${trimmedComment}${snippetBlock}`,
    );
    return { comment: record, status };
  }

  async replaceInlineReviewComment(id: string, newComment: string): Promise<'attached' | 'attached-global' | 'copied'> {
    const trimmed = newComment.trim();
    const updated = inlineCommentsStore.update(id, { text: trimmed });
    if (!updated) return 'copied';
    const uri = `agy-studio://comment/${encodeURIComponent(updated.id)}`;
    const lineRange =
      updated.endLine > updated.startLine
        ? `L${updated.startLine}-${updated.endLine}`
        : `L${updated.startLine}`;
    const selectionLabel = `${updated.relPath || updated.absPath}#${lineRange}`;
    const formattedComment = `${selectionLabel} (${updated.absPath})\n${trimmed}`;

    if (this.mode === 'sidecar' && window.sidecar?.ui) {
      try {
        if (window.sidecar.ui.replaceArtifactComment) {
          await window.sidecar.ui.replaceArtifactComment({
            id: updated.id,
            uri,
            comment: formattedComment,
            selection: selectionLabel,
            pageTitle: 'AGY Studio',
            sidecarViewLink: 'sidecar://agy-studio/studio/',
          });
          return 'attached';
        }
        if (window.sidecar.ui.removeArtifactComment && window.sidecar.ui.addArtifactComment) {
          const fallbackConvId = window.sidecar?.conversationId || undefined;
          await window.sidecar.ui.removeArtifactComment(updated.id);
          await window.sidecar.ui.addArtifactComment({
            id: updated.id,
            uri,
            comment: formattedComment,
            selection: selectionLabel,
            pageTitle: 'AGY Studio',
            sidecarViewLink: 'sidecar://agy-studio/studio/',
            ...(fallbackConvId ? { fallbackConversationId: fallbackConvId } : {}),
          });
          return 'attached';
        }
      } catch {
        // Fallback below
      }
    }

    const fence = '```';
    const snippetBlock = updated.codeSnippet
      ? `\n${fence}\n${updated.codeSnippet.slice(0, 1200)}\n${fence}`
      : '';
    return this.attachContextPill(
      `[批注] ${selectionLabel}`,
      `Code Review Comment on ${selectionLabel} (${updated.absPath}):\n${trimmed}${snippetBlock}`,
    );
  }

  async removeInlineReviewComment(id: string): Promise<void> {
    const existing = inlineCommentsStore.getById(id);
    inlineCommentsStore.removeById(id);
    if (this.mode === 'sidecar' && window.sidecar?.ui?.removeArtifactComment) {
      try {
        await window.sidecar.ui.removeArtifactComment(id);
      } catch {
        // ignore
      }
      return;
    }
    if (existing) {
      const lineRange =
        existing.endLine > existing.startLine
          ? `L${existing.startLine}-${existing.endLine}`
          : `L${existing.startLine}`;
      await this.removeContextPill(`[批注] ${existing.relPath}#${lineRange}`);
    }
  }

  subscribeRealtimeEvents(opts: {
    projectId: string;
    getSinceRev: () => string;
    getSinceAiTs: () => number;
    onEvent: (ev: SidecarRealtimeEvent) => void;
    onFallbackError?: () => void;
  }): () => void {
    const hybrid = this.mode === 'mcp' ? getHybridHttpConfig() : null;
    if ((this.mode !== 'sidecar' && !hybrid) || typeof window === 'undefined') {
      return () => {};
    }
    let stopped = false;
    let ac: AbortController | null = null;
    let backoffMs = 500;

    const loop = async () => {
      while (!stopped) {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        ac = new AbortController();
        try {
          const qs = new URLSearchParams();
          if (opts.projectId) qs.set('projectId', opts.projectId);
          const sinceRev = opts.getSinceRev();
          if (sinceRev) qs.set('sinceRev', sinceRev);
          const sinceAiTs = opts.getSinceAiTs();
          if (sinceAiTs > 0) qs.set('sinceAiTs', String(sinceAiTs));
          qs.set('timeoutMs', '25000');

          const fetchFn =
            this.mode === 'sidecar' && window.sidecar?.fetch
              ? window.sidecar.fetch.bind(window.sidecar)
              : window.fetch.bind(window);
          const pollHeaders: Record<string, string> = {};
          const authToken = hybrid ? hybrid.token : getSidecarToken();
          if (authToken) pollHeaders['X-Agy-Token'] = authToken;
          const pollUrl = hybrid
            ? `${hybrid.baseUrl}/api/events/poll?${qs.toString()}`
            : `/api/events/poll?${qs.toString()}`;
          const resp = await fetchFn(pollUrl, {
            method: 'GET',
            headers: pollHeaders,
            signal: ac.signal,
          });
          if (stopped) break;
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
          const data = (await resp.json()) as SidecarRealtimeEvent;
          backoffMs = 500;
          if (data && data.changed) {
            opts.onEvent(data);
          }
        } catch {
          if (stopped) break;
          opts.onFallbackError?.();
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(5000, backoffMs * 2);
        } finally {
          ac = null;
        }
      }
    };

    void loop();
    return () => {
      stopped = true;
      try {
        ac?.abort();
      } catch {
        // ignore
      }
    };
  }
}

function extractStructured<T>(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): T | null {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as T;
  }
  const textBlock = result?.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (textBlock?.text) {
    try {
      return JSON.parse(textBlock.text) as T;
    } catch {
      return null;
    }
  }
  return null;
}

export async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    if (typeof document === 'undefined') return;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

export const bridge = new AgyBridge();
