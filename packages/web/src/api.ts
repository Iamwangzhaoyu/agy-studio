import {
  App,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import type { OpenToolResult } from '@shared/types';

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

class AgyBridge {
  private app: App | null = null;
  private connected = false;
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
  public capabilities: HostCapabilitiesSummary = {
    canCallServer: false,
    canUpdateContext: false,
    canSendMessage: false,
    theme: 'dark',
  };

  getBootElapsedMs(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return Math.round(now - this.bootStartedAt);
  }

  private extractWorkspaceFromContext(raw: unknown): string | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const ctx = raw as Record<string, unknown>;
    for (const key of ['workspacePath', 'workspaceUri', 'workspaceRoot', 'cwd', 'rootUri', 'projectPath']) {
      const v = ctx[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    const nested = ctx.workspace;
    if (nested && typeof nested === 'object') {
      const obj = nested as Record<string, unknown>;
      for (const k of ['path', 'uri', 'rootPath']) {
        const v = obj[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    }
    for (const arrKey of ['workspaceFolders', 'roots', 'workspaceUris']) {
      const arr = ctx[arrKey];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const first = arr[0];
      if (typeof first === 'string' && first.trim()) return first.trim();
      if (first && typeof first === 'object') {
        const rec = first as Record<string, unknown>;
        for (const k of ['uri', 'path', 'rootPath']) {
          const v = rec[k];
          if (typeof v === 'string' && v.trim()) return v.trim();
        }
      }
    }
    return undefined;
  }

  getDetectedHostWorkspace(): string | undefined {
    return this.extractWorkspaceFromContext(this.app?.getHostContext());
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

  private async doInit(): Promise<void> {
    this.emitStage('引擎已就绪，正在连接 Antigravity 宿主...', 42, 1);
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

    try {
      await app.connect();
      this.connected = true;
      this.emitStage('已连接宿主，正在探测当前项目与文件树...', 72, 2);
      const ctx = app.getHostContext();
      this.lastDetectedWorkspace = this.extractWorkspaceFromContext(ctx);
      if (ctx?.theme) {
        this.capabilities.theme = ctx.theme === 'light' ? 'light' : 'dark';
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      const caps = app.getHostCapabilities();
      this.capabilities.canCallServer = Boolean(caps?.serverTools);
      this.capabilities.canUpdateContext = Boolean(caps?.updateModelContext);
      this.capabilities.canSendMessage = Boolean(caps?.message);
    } catch {
      // Standalone browser preview fallback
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
    if (!this.app || !this.connected) {
      throw new Error(`MCP App host not connected (tried to call ${name})`);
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

  private contextPills: Array<{ label: string; text: string }> = [];

  getContextPills(): Array<{ label: string; text: string }> {
    return this.contextPills.slice();
  }

  private async syncContextPills(): Promise<'attached' | 'copied'> {
    const combined = this.contextPills.map((p) => p.text).join('\n\n');
    if (this.app && this.connected && this.capabilities.canUpdateContext) {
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

  async attachContextPill(label: string, text: string): Promise<'attached' | 'copied'> {
    const idx = this.contextPills.findIndex((p) => p.label === label);
    if (idx >= 0) this.contextPills[idx] = { label, text };
    else this.contextPills.push({ label, text });
    if (this.contextPills.length > 12) this.contextPills.shift();
    return this.syncContextPills();
  }

  async removeContextPill(label: string): Promise<void> {
    this.contextPills = this.contextPills.filter((p) => p.label !== label);
    if (this.app && this.connected && this.capabilities.canUpdateContext) {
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
    this.contextPills = [];
    if (this.app && this.connected && this.capabilities.canUpdateContext) {
      try {
        await this.app.updateModelContext({ content: [] });
      } catch {
        // ignore
      }
    }
  }

  async sendMessageToAI(text: string, targetNew = false): Promise<'sent' | 'copied'> {
    if (this.app && this.connected && this.capabilities.canSendMessage) {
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
    if (!this.app || !this.connected) return false;
    try {
      const normalized = absPath.startsWith('/') ? absPath : `/${absPath.replace(/\\/g, '/')}`;
      const uri = `file://${encodeURI(normalized)}`;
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
