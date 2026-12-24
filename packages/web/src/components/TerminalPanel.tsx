import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { Locale, TerminalPollResult } from '@shared/types';
import { bridge, copyToClipboard } from '../api';
import { ExternalIcon, PlusIcon, SplitHIcon, StopIcon, TerminalIcon, TrashIcon, XIcon } from './Icons';

export interface TerminalPaneState {
  sessionId: string;
  title: string;
  cwd: string;
  mode: 'pty' | 'pipe';
  shellName: string;
  processTitle?: string;
  fontFamily?: string;
  running: boolean;
  exitCode: number | null;
  seq: number;
}

export interface TerminalGroup {
  id: string;
  panes: TerminalPaneState[];
  focusedSessionId: string;
}

interface Props {
  locale: Locale;
  isDark: boolean;
  visible: boolean;
  creating?: boolean;
  groups: TerminalGroup[];
  activeGroupId: string | null;
  height: number;
  onStartResize: (e: MouseEvent) => void;
  onSelectGroup: (groupId: string) => void;
  onFocusPane: (groupId: string, sessionId: string) => void;
  onNewTerminal: (cwd?: string) => void;
  onSplitTerminal: (groupId: string, cwd?: string) => void;
  onClosePane: (groupId: string, sessionId: string) => void;
  onOpenExternal: (cwd?: string) => void;
  onUpdatePane: (sessionId: string, updater: (prev: TerminalPaneState) => TerminalPaneState) => void;
  onAttachText: (label: string, text: string) => void;
  onCommandFinished: () => void;
  onHidePanel: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const DARK_XTERM_THEME: ITheme = {
  background: '#0b0e14',
  foreground: '#e6edf3',
  cursor: '#58a6ff',
  cursorAccent: '#0b0e14',
  selectionBackground: 'rgba(10, 132, 255, 0.34)',
  selectionInactiveBackground: 'rgba(10, 132, 255, 0.18)',
  black: '#1c2128',
  red: '#ff6e67',
  green: '#4cc38a',
  yellow: '#f0c674',
  blue: '#4da3ff',
  magenta: '#c586ff',
  cyan: '#56d4dd',
  white: '#d8dee9',
  brightBlack: '#768390',
  brightRed: '#ff938a',
  brightGreen: '#6ee7b7',
  brightYellow: '#fde047',
  brightBlue: '#79c0ff',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f8fafc',
};

const LIGHT_XTERM_THEME: ITheme = {
  background: '#fbfcfe',
  foreground: '#1d1d1f',
  cursor: '#007aff',
  cursorAccent: '#fbfcfe',
  selectionBackground: 'rgba(0, 122, 255, 0.2)',
  black: '#1d1d1f',
  red: '#d70015',
  green: '#1e8e3e',
  yellow: '#b25000',
  blue: '#007aff',
  magenta: '#8944ab',
  cyan: '#0071a4',
  white: '#6e6e73',
  brightBlack: '#86868b',
  brightRed: '#ff3b30',
  brightGreen: '#34c759',
  brightYellow: '#ff9500',
  brightBlue: '#0a84ff',
  brightMagenta: '#af52de',
  brightCyan: '#32ade6',
  brightWhite: '#aeaeb2',
};

function XtermPane({
  pane,
  isDark,
  visible,
  focused,
  onFocus,
  onSplit,
  onClose,
  onOpenExternal,
  onUpdatePane,
  onAttachText,
  onCommandFinished,
  onToast,
}: {
  pane: TerminalPaneState;
  isDark: boolean;
  visible: boolean;
  focused: boolean;
  onFocus: () => void;
  onSplit: () => void;
  onClose: () => void;
  onOpenExternal: () => void;
  onUpdatePane: (updater: (prev: TerminalPaneState) => TerminalPaneState) => void;
  onAttachText: (label: string, text: string) => void;
  onCommandFinished: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const seqRef = useRef(0);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const writeBufRef = useRef('');
  const pipeLineRef = useRef('');
  const writeFlushTimerRef = useRef<number | null>(null);
  const gitRefreshTimerRef = useRef<number | null>(null);
  const modeRef = useRef<'pty' | 'pipe'>(pane.mode === 'pty' ? 'pty' : 'pipe');
  modeRef.current = pane.mode === 'pty' ? 'pty' : 'pipe';
  const [selectedText, setSelectedText] = useState('');

  // Flush queued keystrokes to PTY session
  const flushInput = async () => {
    const chunk = writeBufRef.current;
    writeBufRef.current = '';
    if (!chunk) return;
    try {
      await bridge.callTool('agy_term_write', {
        sessionId: pane.sessionId,
        data: chunk,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  // Fallback line-buffered command execution when running in legacy pipe mode (e.g. old server before restart)
  const handlePipeData = (data: string) => {
    const term = termRef.current;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === '\x03') {
        pipeLineRef.current = '';
        term?.write('^C\r\n$ ');
        void bridge.callTool('agy_term_interrupt', { sessionId: pane.sessionId }).catch(() => {});
      } else if (ch === '\r' || ch === '\n') {
        const cmd = pipeLineRef.current;
        pipeLineRef.current = '';
        term?.write('\r\n');
        if (cmd.trim()) {
          void bridge
            .callTool('agy_term_exec', { sessionId: pane.sessionId, command: cmd })
            .catch((err) => onToast(err instanceof Error ? err.message : String(err), 'error'));
          if (gitRefreshTimerRef.current) window.clearTimeout(gitRefreshTimerRef.current);
          gitRefreshTimerRef.current = window.setTimeout(() => onCommandFinished(), 900);
        } else {
          term?.write('$ ');
        }
      } else if (ch === '\x7f' || ch === '\b') {
        if (pipeLineRef.current.length > 0) {
          pipeLineRef.current = pipeLineRef.current.slice(0, -1);
          term?.write('\b \b');
        }
      } else if (ch >= ' ') {
        pipeLineRef.current += ch;
        term?.write(ch);
      }
    }
  };

  const enqueueInput = (data: string) => {
    if (modeRef.current !== 'pty') {
      handlePipeData(data);
      return;
    }
    writeBufRef.current += data;
    const isImmediate =
      data.includes('\r') ||
      data.includes('\n') ||
      data.includes('\t') ||
      data.includes('\x03') ||
      data.includes('\x1b') ||
      data.length > 8;

    if (data.includes('\r') || data.includes('\n')) {
      if (gitRefreshTimerRef.current) window.clearTimeout(gitRefreshTimerRef.current);
      gitRefreshTimerRef.current = window.setTimeout(() => {
        onCommandFinished();
      }, 900);
    }

    if (writeFlushTimerRef.current) {
      window.clearTimeout(writeFlushTimerRef.current);
      writeFlushTimerRef.current = null;
    }
    if (isImmediate) {
      void flushInput();
    } else {
      writeFlushTimerRef.current = window.setTimeout(() => {
        writeFlushTimerRef.current = null;
        void flushInput();
      }, 12);
    }
  };

  const syncResize = () => {
    const term = termRef.current;
    const fit = fitRef.current;
    const el = hostRef.current;
    if (!term || !fit || !el || el.clientWidth < 40 || el.clientHeight < 30) return;
    try {
      fit.fit();
      const { cols, rows } = term;
      if (
        modeRef.current === 'pty' &&
        cols >= 20 &&
        rows >= 4 &&
        (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows)
      ) {
        lastSizeRef.current = { cols, rows };
        void bridge
          .callTool('agy_term_resize', {
            sessionId: pane.sessionId,
            cols,
            rows,
          })
          .catch(() => {});
      }
    } catch {
      // ignore fit race while hidden
    }
  };

  // Mount xterm.js once per sessionId so screen buffer & Powerlevel10k state persist across tab/panel switches
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily:
        pane.fontFamily ||
        "'MesloLGS NF', 'JetBrains Mono', 'SF Mono', Menlo, Monaco, Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 1.24,
      cursorBlink: true,
      cursorStyle: 'block',
      scrollback: 5000,
      allowProposedApi: false,
      theme: isDark ? DARK_XTERM_THEME : LIGHT_XTERM_THEME,
      macOptionIsMeta: true,
      drawBoldTextInBrightColors: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    termRef.current = term;
    fitRef.current = fit;

    const onDataDisp = term.onData((data) => {
      enqueueInput(data);
    });

    const onSelDisp = term.onSelectionChange(() => {
      const sel = term.getSelection().trim();
      setSelectedText(sel);
    });

    term.attachCustomKeyEventHandler((e) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      // Let IDE global shortcuts pass through to App.tsx
      if (e.metaKey && (key === 'j' || key === 'b' || key === 'p' || key === 'w')) {
        return false;
      }

      // Cmd+C copies selection when text is selected; otherwise allow normal signal
      if (e.metaKey && key === 'c' && term.hasSelection()) {
        if (e.type === 'keydown') {
          void copyToClipboard(term.getSelection());
        }
        return false;
      }

      // Cmd+V: let native browser paste event flow straight into xterm.js (works reliably in sandboxed iframes)
      if (e.metaKey && key === 'v') {
        return true;
      }

      // Cmd+K clears xterm scrollback immediately
      if (e.metaKey && key === 'k') {
        if (e.type === 'keydown') term.clear();
        return false;
      }

      // Cmd+L attaches selected terminal snippet to Antigravity chat!
      if (mod && key === 'l' && term.hasSelection()) {
        if (e.type === 'keydown') {
          const sel = term.getSelection().trim();
          if (sel) {
            onAttachText(`Terminal: ${pane.title}`, `\`\`\`bash\n# ${pane.cwd}\n${sel}\n\`\`\``);
          }
        }
        return false;
      }

      return true;
    });

    const ro = new ResizeObserver(() => {
      syncResize();
    });
    ro.observe(el);

    const initFitTimer = window.setTimeout(() => {
      syncResize();
      if (focused) term.focus();
    }, 60);

    return () => {
      window.clearTimeout(initFitTimer);
      if (writeFlushTimerRef.current) window.clearTimeout(writeFlushTimerRef.current);
      if (gitRefreshTimerRef.current) window.clearTimeout(gitRefreshTimerRef.current);
      ro.disconnect();
      onDataDisp.dispose();
      onSelDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [pane.sessionId]);

  // Live theme sync
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = isDark ? DARK_XTERM_THEME : LIGHT_XTERM_THEME;
    }
  }, [isDark]);

  // Refit & focus when becoming visible or focused
  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => {
      syncResize();
      if (focused) termRef.current?.focus();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [visible, focused]);

  // Low-latency long-poll stream ONLY while this terminal pane is visible & session is alive (0 CPU when hidden!)
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let idleTicks = 0;

    const loop = async () => {
      while (!cancelled) {
        if (document.hidden) {
          await new Promise((r) => setTimeout(r, 600));
          continue;
        }
        try {
          const waitMs = idleTicks >= 4 ? 1200 : 700;
          const res = await bridge.callTool<{ poll: TerminalPollResult }>('agy_term_poll', {
            sessionId: pane.sessionId,
            sinceSeq: seqRef.current,
            waitMs,
          });
          if (cancelled || !res.poll) break;
          const p = res.poll;
          seqRef.current = typeof p.seq === 'number' ? p.seq : seqRef.current;
          if (p.chunk) {
            idleTicks = 0;
            const out = modeRef.current === 'pty' ? p.chunk : p.chunk.replace(/\r?\n/g, '\r\n');
            termRef.current?.write(out);
          } else {
            idleTicks = Math.min(10, idleTicks + 1);
          }
          onUpdatePane((prev) => {
            const safeCwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : prev.cwd;
            const nextTitle = safeCwd.split(/[\\/]/).pop() || prev.title;
            const nextRunning = typeof p.running === 'boolean' ? p.running : prev.running;
            const nextExit = p.exitCode !== undefined ? p.exitCode : prev.exitCode;
            if (
              prev.cwd === safeCwd &&
              prev.running === nextRunning &&
              prev.exitCode === nextExit &&
              prev.processTitle === p.processTitle &&
              prev.seq === seqRef.current
            ) {
              return prev;
            }
            return {
              ...prev,
              cwd: safeCwd,
              title: nextTitle,
              running: nextRunning,
              exitCode: nextExit,
              processTitle: p.processTitle,
              seq: seqRef.current,
            };
          });
          if (modeRef.current === 'pty' && p.running === false) {
            break;
          }
          if (!p.chunk && idleTicks >= 4) {
            await new Promise((r) => setTimeout(r, 250));
          }
        } catch {
          if (cancelled) break;
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    };

    void loop();
    return () => {
      cancelled = true;
    };
  }, [pane.sessionId, visible, pane.running]);

  const handleInterrupt = async () => {
    try {
      await bridge.callTool('agy_term_interrupt', { sessionId: pane.sessionId });
      termRef.current?.focus();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const safeCwd = pane.cwd || '';
  const safeShell = pane.shellName || 'zsh';
  const shortCwd = safeCwd.split(/[\\/]/).slice(-2).join('/') || safeCwd || 'Terminal';

  return (
    <div
      class={`term-pane ${focused ? 'focused' : ''}`}
      onMouseDown={() => {
        onFocus();
      }}
    >
      <div class="term-pane-bar">
        <span
          class="term-cwd"
          data-tip={`${safeCwd} (${pane.mode === 'pty' ? '交互式 PTY · 已加载本机 Shell / Powerlevel10k 配置' : '兼容管道模式 · 重启插件后自动升级为真 PTY iTerm 终端'})`}
        >
          {pane.running && <span class="term-run-dot" />}
          <span class="term-shell-pill">{safeShell}</span>
          <span>{shortCwd}</span>
          {!pane.running && pane.exitCode !== null && (
            <span style={{ color: pane.exitCode === 0 ? 'var(--text-muted)' : 'var(--danger)', marginLeft: '4px' }}>
              exit {pane.exitCode}
            </span>
          )}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }} onClick={(e) => e.stopPropagation()}>
          {pane.running && (
            <button
              class="tab-icon-btn danger"
              data-tip="发送中断信号 (Ctrl+C)"
              onClick={() => void handleInterrupt()}
            >
              <StopIcon size={10} />
            </button>
          )}
          <button
            class="tab-icon-btn"
            data-tip="在此目录拆分并排终端"
            onClick={onSplit}
          >
            <SplitHIcon size={12} />
          </button>
          <button
            class="tab-icon-btn"
            data-tip="清空此终端屏幕 (⌘K)"
            onClick={() => termRef.current?.clear()}
          >
            <span style={{ fontSize: '10px', fontWeight: 600 }}>清</span>
          </button>
          <button
            class="tab-icon-btn"
            data-tip="在 iTerm2 / 系统外部终端中打开此目录"
            onClick={onOpenExternal}
          >
            <ExternalIcon size={11} />
          </button>
          <button
            class="tab-icon-btn danger"
            data-tip="删除并关闭此终端"
            onClick={onClose}
          >
            <TrashIcon size={11} />
          </button>
        </div>
      </div>

      <div class="term-xterm-wrap" onClick={() => termRef.current?.focus()}>
        <div ref={hostRef} class="term-xterm-host" />
        {selectedText && (
          <button
            class="term-add-chat-btn"
            data-tip="将选中的终端输出引用到当前 Antigravity 对话 (⌘L)"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onAttachText(`Terminal: ${pane.title}`, `\`\`\`bash\n# ${pane.cwd}\n${selectedText}\n\`\`\``);
              termRef.current?.clearSelection();
              setSelectedText('');
            }}
          >
            <span>Add to Chat</span>
            <span class="kbd">⌘L</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function TerminalPanel({
  locale,
  isDark,
  visible,
  creating = false,
  groups,
  activeGroupId,
  height,
  onStartResize,
  onSelectGroup,
  onFocusPane,
  onNewTerminal,
  onSplitTerminal,
  onClosePane,
  onOpenExternal,
  onUpdatePane,
  onAttachText,
  onCommandFinished,
  onHidePanel,
  onToast,
}: Props): JSX.Element {
  const [showSideList, setShowSideList] = useState(true);
  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? groups[0] ?? null;
  const focusedPane =
    activeGroup?.panes.find((p) => p.sessionId === activeGroup.focusedSessionId) ??
    activeGroup?.panes[0] ??
    null;

  return (
    <section
      class="terminal-dock"
      style={{
        height: `${height}px`,
        display: visible ? 'flex' : 'none',
      }}
    >
      <div
        class="pane-resizer-v"
        data-tip="上下拖拽调整底部终端面板高度"
        onMouseDown={onStartResize}
      />

      <div class="terminal-header">
        <div class="terminal-tabs">
          <span class="terminal-badge-title">
            <TerminalIcon size={13} />
            <span>{locale === 'zh-CN' ? '终端' : 'Terminal'}</span>
            {focusedPane?.mode === 'pty' ? (
              <span class="term-pty-tag" data-tip="真交互式 PTY 终端：已自动加载您的 ~/.zshrc、Powerlevel10k 皮肤与命令补全">
                PTY
              </span>
            ) : focusedPane ? (
              <span
                class="term-pty-tag compat"
                data-tip="检测到后台 MCP 进程仍为旧版（未重启）。请在 Antigravity 插件管理中重新启用 AGY Studio 或重启应用，即可立即启用真 PTY / iTerm2 Powerlevel10k 终端"
              >
                兼容模式 · 重启生效 PTY
              </span>
            ) : null}
          </span>
          {groups.map((g, idx) => {
            const isActive = activeGroup?.id === g.id;
            const first = g.panes[0];
            const label =
              g.panes.length > 1
                ? `${first?.title || `终端 ${idx + 1}`} (${g.panes.length})`
                : (first?.title || `终端 ${idx + 1}`);
            return (
              <div
                key={g.id}
                class={`term-group-tab ${isActive ? 'active' : ''}`}
                data-tip={`切换到终端组 "${label}" (${first?.cwd || ''})`}
                onClick={() => onSelectGroup(g.id)}
              >
                <span>{label}</span>
                {g.panes.some((p) => p.running) && <span class="term-run-dot" />}
                <button
                  class="tab-icon-btn danger"
                  data-tip="关闭并删除此终端组"
                  onClick={(e) => {
                    e.stopPropagation();
                    for (const p of g.panes) onClosePane(g.id, p.sessionId);
                  }}
                >
                  <XIcon size={10} />
                </button>
              </div>
            );
          })}
        </div>

        <div class="terminal-actions">
          <button
            class="icon-btn"
            data-tip="新建终端（加载本机 zsh / Powerlevel10k 环境）"
            onClick={() => onNewTerminal(focusedPane?.cwd)}
          >
            <PlusIcon size={13} />
          </button>
          {activeGroup && (
            <button
              class="icon-btn"
              data-tip="拆分终端（右侧并排新增一个终端）"
              onClick={() => onSplitTerminal(activeGroup.id, focusedPane?.cwd)}
            >
              <SplitHIcon size={13} />
            </button>
          )}
          <button
            class="icon-btn"
            data-tip="在 iTerm2 / 系统外部终端中打开当前目录"
            onClick={() => onOpenExternal(focusedPane?.cwd)}
          >
            <ExternalIcon size={13} />
          </button>
          <button
            class={`icon-btn ${showSideList ? 'active' : ''}`}
            data-tip="显示 / 隐藏右侧终端会话树"
            onClick={() => setShowSideList((v) => !v)}
          >
            <TerminalIcon size={12} />
          </button>
          {activeGroup && focusedPane && (
            <button
              class="icon-btn"
              data-tip="删除当前焦点终端"
              onClick={() => onClosePane(activeGroup.id, focusedPane.sessionId)}
            >
              <TrashIcon size={12} />
            </button>
          )}
          <button
            class="icon-btn"
            data-tip="隐藏底部终端面板（保留运行进程，⌘J 可随时唤出）"
            onClick={onHidePanel}
          >
            <XIcon size={12} />
          </button>
        </div>
      </div>

      <div class="terminal-main-row">
        <div class="terminal-stage">
          {groups.length === 0 ? (
            <div class="empty-editor" style={{ padding: '14px' }}>
              {creating ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', color: 'var(--text-secondary)' }}>
                  <span class="agy-mini-spinner" />
                  <span>正在启动本机交互式终端...</span>
                </div>
              ) : (
                <button class="btn-primary" onClick={() => onNewTerminal()}>
                  <PlusIcon size={12} />
                  <span>新建终端</span>
                </button>
              )}
            </div>
          ) : (
            groups.map((group) => {
              const isGroupActive = activeGroup?.id === group.id;
              return (
                <div
                  key={group.id}
                  class="terminal-body"
                  style={{ display: isGroupActive ? 'flex' : 'none' }}
                >
                  {group.panes.map((pane) => (
                    <XtermPane
                      key={pane.sessionId}
                      pane={pane}
                      isDark={isDark}
                      visible={visible && isGroupActive}
                      focused={isGroupActive && group.focusedSessionId === pane.sessionId}
                      onFocus={() => onFocusPane(group.id, pane.sessionId)}
                      onSplit={() => onSplitTerminal(group.id, pane.cwd)}
                      onClose={() => onClosePane(group.id, pane.sessionId)}
                      onOpenExternal={() => onOpenExternal(pane.cwd)}
                      onUpdatePane={(updater) => onUpdatePane(pane.sessionId, updater)}
                      onAttachText={onAttachText}
                      onCommandFinished={onCommandFinished}
                      onToast={onToast}
                    />
                  ))}
                </div>
              );
            })
          )}
        </div>

        {/* Cursor-style Right Terminal Session Tree */}
        {showSideList && groups.length > 0 && (
          <aside class="terminal-side-list">
            {groups.map((g) =>
              g.panes.map((p, idx) => {
                const isSelected = activeGroup?.id === g.id && g.focusedSessionId === p.sessionId;
                const isSplit = g.panes.length > 1;
                const safeShell = p.shellName || 'zsh';
                const safeCwd = p.cwd || '';
                const safeTitle = p.title || safeCwd.split(/[\\/]/).pop() || 'Terminal';
                const procHint = p.processTitle
                  ? p.processTitle.split(/\s+/)[0]?.replace(/^.*\//, '') || safeShell
                  : safeShell;
                const shortProc = procHint.length > 10 ? safeShell : procHint;
                return (
                  <div
                    key={p.sessionId}
                    class={`term-side-item ${isSelected ? 'active' : ''}`}
                    data-tip={`${safeCwd} (${safeShell})`}
                    onClick={() => {
                      onSelectGroup(g.id);
                      onFocusPane(g.id, p.sessionId);
                    }}
                  >
                    {isSplit && (
                      <span class="term-side-branch">
                        {idx === 0 ? '┌' : idx === g.panes.length - 1 ? '└' : '├'}
                      </span>
                    )}
                    <TerminalIcon size={11} />
                    <span class="term-side-proc">{shortProc}</span>
                    <span class="term-side-dir">{safeTitle}</span>
                    <span class="term-side-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        class="tab-icon-btn"
                        data-tip="拆分终端"
                        onClick={() => onSplitTerminal(g.id, p.cwd)}
                      >
                        <SplitHIcon size={10} />
                      </button>
                      <button
                        class="tab-icon-btn danger"
                        data-tip="删除终端"
                        onClick={() => onClosePane(g.id, p.sessionId)}
                      >
                        <TrashIcon size={10} />
                      </button>
                    </span>
                  </div>
                );
              }),
            )}
          </aside>
        )}
      </div>
    </section>
  );
}
