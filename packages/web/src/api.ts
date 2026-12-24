import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import type { OpenToolResult } from '@shared/types';

export interface HostCapabilitiesSummary {
  canCallServer: boolean;
  canUpdateContext: boolean;
  canSendMessage: boolean;
  theme: 'dark' | 'light';
}

type ToolResultHandler = (payload: OpenToolResult) => void;
type ThemeChangeHandler = (theme: 'dark' | 'light') => void;
type StageHandler = (stage: string) => void;

// Zero-zod StandardSchema passthrough to avoid bundling zod v4 (~300KB) into the webview HTML
const PASSTHROUGH_SCHEMA = {
  '~standard': {
    version: 1 as const,
    vendor: 'agy-studio',
    validate: (value: unknown) => ({ value: (value ?? {}) as { isError?: boolean } }),
  },
};

const MAX_CONCURRENT_TOOL_CALLS = 8; // Host hard cap is 24; keep wide safety margin!
const DEDUPE_READ_TOOLS = new Set([
  'agy_poll_rev',
  'agy_project_snapshot',
  'agy_fs_list_dir',
  'agy_git_branches',
  'agy_git_blame',
  'agy_fs_npm_deps',
  'agy_term_poll',
]);

class AgyBridge {
  private app: App | null = null;
  private connected = false;
  private toolResultListeners = new Set<ToolResultHandler>();
  private themeListeners = new Set<ThemeChangeHandler>();
  private stageListeners = new Set<StageHandler>();
  private pendingInitialPayload: OpenToolResult | null = null;
  private bootStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  private inFlight = 0;
  private waitQueue: Array<() => void> = [];
  private dedupeMap = new Map<string, Promise<unknown>>();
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

  getDetectedHostWorkspace(): string | undefined {
    const ctx = this.app?.getHostContext() as Record<string, unknown> | undefined;
    if (!ctx) return undefined;
    for (const key of ['workspacePath', 'workspaceUri', 'workspaceRoot', 'cwd', 'rootUri']) {
      const v = ctx[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  }

  private emitStage(stage: string) {
    for (const fn of this.stageListeners) fn(stage);
  }

  onStage(cb: StageHandler): () => void {
    this.stageListeners.add(cb);
    return () => this.stageListeners.delete(cb);
  }

  async init(): Promise<void> {
    if (this.connected) return;
    this.emitStage('正在连接 Antigravity 宿主...');
    // Disable autoResize & webMcpBridge to avoid layout thrashing and extra startup probing
    const app = new App(
      { name: 'AGY Studio', version: '1.2.0' },
      {},
      { autoResize: false, webMcpBridge: false },
    );
    this.app = app;

    // Register handlers BEFORE connect() per MCP Apps spec
    app.ontoolinput = () => {
      this.emitStage('正在接收工作区上下文...');
    };

    app.ontoolresult = (result) => {
      const parsed = extractStructured<OpenToolResult>(result);
      if (parsed) {
        this.pendingInitialPayload = parsed;
        for (const fn of this.toolResultListeners) fn(parsed);
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        this.capabilities.theme = ctx.theme === 'light' ? 'light' : 'dark';
        for (const fn of this.themeListeners) fn(this.capabilities.theme);
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };

    try {
      await app.connect();
      this.connected = true;
      this.emitStage('正在加载项目与文件树...');
      const ctx = app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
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

  private acquireSlot(): Promise<void> {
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

  private releaseSlot(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.waitQueue.shift();
    if (next) next();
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

    const task = (async (): Promise<T> => {
      await this.acquireSlot();
      try {
        const res = await this.app!.callServerTool({ name, arguments: args });
        const data = extractStructured<T & { error?: string }>(res);
        if (res.isError || data?.error) {
          throw new Error(data?.error || `Tool ${name} failed`);
        }
        return (data ?? {}) as T;
      } finally {
        this.releaseSlot();
        if (dedupeKey) this.dedupeMap.delete(dedupeKey);
      }
    })();

    if (dedupeKey) {
      this.dedupeMap.set(dedupeKey, task);
    }
    return task;
  }

  async attachContextPill(label: string, text: string): Promise<'attached' | 'copied'> {
    if (this.app && this.connected && this.capabilities.canUpdateContext) {
      try {
        await this.app.updateModelContext({
          content: [
            {
              type: 'text',
              text,
              _meta: {
                'com.google.antigravity/ui': { label },
              },
            } as unknown as { type: 'text'; text: string },
          ],
        });
        return 'attached';
      } catch {
        // Fallback below
      }
    }
    await copyToClipboard(text);
    return 'copied';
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
