import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { z } from 'zod';
import type { OpenToolResult } from '@shared/types';

export interface HostCapabilitiesSummary {
  canCallServer: boolean;
  canUpdateContext: boolean;
  canSendMessage: boolean;
  theme: 'dark' | 'light';
}

type ToolResultHandler = (payload: OpenToolResult) => void;
type ThemeChangeHandler = (theme: 'dark' | 'light') => void;

class AgyBridge {
  private app: App | null = null;
  private connected = false;
  private toolResultListeners = new Set<ToolResultHandler>();
  private themeListeners = new Set<ThemeChangeHandler>();
  private pendingInitialPayload: OpenToolResult | null = null;
  public capabilities: HostCapabilitiesSummary = {
    canCallServer: false,
    canUpdateContext: false,
    canSendMessage: false,
    theme: 'dark',
  };

  async init(): Promise<void> {
    if (this.connected) return;
    const app = new App({ name: 'AGY Git Studio', version: '1.0.0' }, {});
    this.app = app;

    // Register handlers BEFORE connect() per MCP Apps spec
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
      // Standalone browser preview fallback (not inside MCP Apps host)
      this.connected = false;
    }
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

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.app || !this.connected) {
      throw new Error(`MCP App host not connected (tried to call ${name})`);
    }
    const res = await this.app.callServerTool({ name, arguments: args });
    const data = extractStructured<T & { error?: string }>(res);
    if (res.isError || data?.error) {
      throw new Error(data?.error || `Tool ${name} failed`);
    }
    return (data ?? {}) as T;
  }

  /**
   * Attach a native Antigravity Context Pill without auto-sending.
   * Gracefully falls back to clipboard copy on global views (where no conversation exists).
   */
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

  /**
   * Send prompt to owning conversation OR spawn a background conversation in the same project
   * via `_meta["com.google.antigravity/message"].target = "new"` to avoid polluting main cache.
   */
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

  /**
   * Open workspace file in Antigravity's native side-pane fileView tab.
   */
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
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      return !res?.isError;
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
