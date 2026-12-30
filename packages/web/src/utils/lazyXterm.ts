import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { bridge } from '../api';

export interface XtermRuntime {
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
}

declare global {
  // eslint-disable-next-line no-var
  var __AGY_XTERM__: XtermRuntime | undefined;
}

let pendingPromise: Promise<XtermRuntime> | null = null;

export function __resetXtermRuntimeForTest(): void {
  pendingPromise = null;
}

export async function loadXtermRuntime(): Promise<XtermRuntime> {
  if (globalThis.__AGY_XTERM__) {
    return globalThis.__AGY_XTERM__;
  }
  if (pendingPromise) {
    return pendingPromise;
  }

  pendingPromise = (async () => {
    if (!bridge.capabilities.canCallServer) {
      throw new Error(
        '当前处于独立预览模式，无法从 MCP 服务端按需加载终端引擎。请在 Antigravity 宿主中打开 AGY Studio。',
      );
    }

    const res = await bridge.callTool<{ js?: string; css?: string }>('agy_get_xterm_bundle', {});
    if (!res?.js) {
      throw new Error('终端引擎包为空，请重新运行 npm run build 生成 dist/xterm-addon.json。');
    }

    if (res.css && typeof document !== 'undefined' && !document.getElementById('agy-xterm-css')) {
      const style = document.createElement('style');
      style.id = 'agy-xterm-css';
      style.textContent = res.css;
      document.head.appendChild(style);
    }

    if (!globalThis.__AGY_XTERM__ && typeof document !== 'undefined') {
      const script = document.createElement('script');
      script.setAttribute('data-agy-xterm', '1');
      script.textContent = res.js;
      (document.head || document.body).appendChild(script);
    }

    if (!globalThis.__AGY_XTERM__) {
      throw new Error('终端引擎注入后未初始化 __AGY_XTERM__，请检查宿主 CSP 设置。');
    }
    return globalThis.__AGY_XTERM__;
  })().catch((err) => {
    pendingPromise = null;
    throw err;
  });

  return pendingPromise;
}
