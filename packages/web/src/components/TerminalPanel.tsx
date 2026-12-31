import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Terminal, ITheme } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { Locale, TerminalPollResult } from '@shared/types';
import { bridge, copyToClipboard, isImeComposing } from '../api';
import { loadXtermRuntime } from '../utils/lazyXterm';
import { extractTerminalDiagnosticBatch, formatTerminalDiagnosticBatchPrompt } from '../utils/errorStackParser';
import { fmtShortcut } from '../utils/platform';
import { AGY_DRAG_MIME } from './FileTree';
import { AlertTriangleIcon, ExternalIcon, PaperclipIcon, PlusIcon, RefreshIcon, SidebarToggleIcon, SparklesIcon, SplitHIcon, TerminalIcon, TrashIcon, XIcon } from './Icons';

const TERM_ERROR_RE = /(?:\b(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|Exception):|Traceback \(most recent call last\)|\bTS\d{4}:|\bFAIL\s+|\bERR!|\bENOENT\b|\bEACCES\b|\bpanic:)/;

export function stripAnsiCodes(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

export interface DetectedTerminalError {
  summary: string;
  absPath?: string;
  displayPath?: string;
  line?: number;
  col?: number;
  tail: string;
}

export function extractTerminalErrorLocation(tailText: string, cwd: string): DetectedTerminalError | null {
  const clean = stripAnsiCodes(tailText).trim();
  if (!clean) return null;
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;

  const resolveRel = (rawPath: string): string => {
    if (rawPath.startsWith('/')) return rawPath;
    const base = cwd.replace(/[\\/]+$/, '');
    const cleaned = rawPath.replace(/^\.\//, '');
    return `${base}/${cleaned}`;
  };

  const patterns: Array<{ re: RegExp; pick: (m: RegExpExecArray) => { p: string; ln: number; col?: number } }> = [
    {
      re: /([A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|py|go|rs|java|c|cpp|h|css|scss|json))\((\d+),(\d+)\)\s*:/,
      pick: (m) => ({ p: m[1], ln: Number(m[2]), col: Number(m[3]) }),
    },
    {
      re: /File "([^"]+\.py)", line (\d+)/,
      pick: (m) => ({ p: m[1], ln: Number(m[2]) }),
    },
    {
      re: /([A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|vue|py|go|rs|java|c|cpp|h|css|scss|json)):(\d+)(?::(\d+))?/,
      pick: (m) => ({ p: m[1], ln: Number(m[2]), col: m[3] ? Number(m[3]) : undefined }),
    },
  ];

  let foundLoc: { absPath: string; displayPath: string; line: number; col?: number; summaryLine: string } | null = null;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 35); i--) {
    const ln = lines[i];
    for (const pat of patterns) {
      const m = pat.re.exec(ln);
      if (m) {
        const picked = pat.pick(m);
        foundLoc = {
          absPath: resolveRel(picked.p),
          displayPath: `${picked.p}:${picked.ln}${picked.col ? `:${picked.col}` : ''}`,
          line: picked.ln,
          col: picked.col,
          summaryLine: ln,
        };
        break;
      }
    }
    if (foundLoc) break;
  }

  const errSummary =
    foundLoc?.summaryLine ||
    [...lines].reverse().find((l) => /error\b|failed|exception|traceback|panic:|ts\d{4}/i.test(l)) ||
    lines[lines.length - 1];

  return {
    summary: errSummary.slice(0, 140),
    absPath: foundLoc?.absPath,
    displayPath: foundLoc?.displayPath,
    line: foundLoc?.line,
    col: foundLoc?.col,
    tail: lines.slice(-35).join('\n'),
  };
}

function shellEscapePath(p: string): string {
  if (!p) return '';
  if (/^[a-zA-Z0-9_./:-]+$/.test(p)) return p;
  return `'${p.replace(/'/g, `'"'"'`)}'`;
}

export interface TerminalPaneState {
  sessionId: string;
  title: string;
  customTitle?: string;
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
  maximized?: boolean;
  groups: TerminalGroup[];
  activeGroupId: string | null;
  height: number;
  onStartResize: (e: MouseEvent) => void;
  onToggleMaximize?: () => void;
  onSelectGroup: (groupId: string) => void;
  onFocusPane: (groupId: string, sessionId: string) => void;
  onNewTerminal: (cwd?: string) => void;
  onSplitTerminal: (groupId: string, cwd?: string) => void;
  onRestartPane?: (groupId: string, sessionId: string) => void;
  onClosePane: (groupId: string, sessionId: string) => void;
  onOpenExternal: (cwd?: string) => void;
  onUpdatePane: (sessionId: string, updater: (prev: TerminalPaneState) => TerminalPaneState) => void;
  onAttachText: (label: string, text: string) => void;
  onAskAi?: (prompt: string) => void;
  onOpenFile?: (absPath: string, line?: number, col?: number, opts?: { preview?: boolean }) => void;
  onLatestErrorChange?: (err: { label: string; text: string } | null) => void;
  onOpenPreviewUrl?: (url: string) => void;
  onCommandFinished: () => void;
  onHidePanel: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  headerTabs?: JSX.Element;
  altContent?: JSX.Element | null;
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
  flexWeight,
  isDark,
  visible,
  focused,
  registerClear,
  registerTailReader,
  onErrorDetected,
  onLocalUrlDetected,
  onFocus,
  onSplitSelf,
  onRestartSelf,
  onUpdatePane,
  onAttachText,
  onAskAi,
  onSelectionChange,
  onOpenFile,
  onCommandFinished,
  onToast,
}: {
  pane: TerminalPaneState;
  flexWeight: number;
  isDark: boolean;
  visible: boolean;
  focused: boolean;
  registerClear: (sessionId: string, fn: (() => void) | null) => void;
  registerTailReader: (sessionId: string, fn: ((maxLines?: number) => string) | null) => void;
  onErrorDetected: (sessionId: string, hasError: boolean) => void;
  onLocalUrlDetected?: (url: string) => void;
  onFocus: () => void;
  onSplitSelf?: () => void;
  onRestartSelf?: () => void;
  onUpdatePane: (updater: (prev: TerminalPaneState) => TerminalPaneState) => void;
  onAttachText: (label: string, text: string) => void;
  onAskAi?: (prompt: string) => void;
  onSelectionChange?: (sessionId: string, text: string) => void;
  onOpenFile?: (absPath: string, line?: number, col?: number, opts?: { preview?: boolean }) => void;
  onCommandFinished: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const seqRef = useRef(0);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const writeBufRef = useRef('');
  const writingRef = useRef(false);
  const pipeLineRef = useRef('');
  const writeFlushTimerRef = useRef<number | null>(null);
  const gitRefreshTimerRef = useRef<number | null>(null);
  const modeRef = useRef<'pty' | 'pipe'>(pane.mode === 'pty' ? 'pty' : 'pipe');
  modeRef.current = pane.mode === 'pty' ? 'pty' : 'pipe';
  const paneTitleRef = useRef(pane.title);
  paneTitleRef.current = pane.title;
  const paneCwdRef = useRef(pane.cwd);
  paneCwdRef.current = pane.cwd;
  const onAttachTextRef = useRef(onAttachText);
  onAttachTextRef.current = onAttachText;
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const onSplitSelfRef = useRef(onSplitSelf);
  onSplitSelfRef.current = onSplitSelf;
  const [dropActive, setDropActive] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const [termCtxMenu, setTermCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<Array<{ row: number; col: number; len: number }>>([]);
  const [searchIdx, setSearchIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [runtimeState, setRuntimeState] = useState<'loading' | 'ready' | 'error'>(() =>
    globalThis.__AGY_XTERM__ ? 'ready' : 'loading',
  );
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const pendingOutputRef = useRef<string[]>([]);
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;

  useEffect(() => {
    if (!termCtxMenu) return;
    const close = () => setTermCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        close();
      }
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [termCtxMenu]);

  const runBufferSearch = (q: string, step?: 1 | -1) => {
    const term = termRef.current;
    if (!term || !q) {
      setSearchMatches([]);
      setSearchIdx(0);
      return;
    }
    const buf = term.buffer.active;
    const needle = q.toLowerCase();
    const hits: Array<{ row: number; col: number; len: number }> = [];
    for (let r = 0; r < buf.length && hits.length < 500; r++) {
      const line = buf.getLine(r)?.translateToString(true) || '';
      const lower = line.toLowerCase();
      let from = 0;
      let idx = lower.indexOf(needle, from);
      while (idx !== -1 && hits.length < 500) {
        hits.push({ row: r, col: idx, len: q.length });
        from = idx + Math.max(1, q.length);
        idx = lower.indexOf(needle, from);
      }
    }
    setSearchMatches(hits);
    if (hits.length === 0) {
      setSearchIdx(0);
      return;
    }
    const nextIdx = step ? (searchIdx + step + hits.length) % hits.length : hits.length - 1;
    setSearchIdx(nextIdx);
    const target = hits[nextIdx];
    term.select(target.col, target.row, target.len);
    term.scrollToLine(Math.max(0, target.row - Math.floor(term.rows / 2)));
  };

  const readAllBufferText = (maxTailLines?: number): string => {
    const term = termRef.current;
    if (!term) return '';
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let r = 0; r < buf.length; r++) {
      lines.push(stripAnsiCodes(buf.getLine(r)?.translateToString(true) || ''));
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    const sliced = typeof maxTailLines === 'number' && lines.length > maxTailLines ? lines.slice(-maxTailLines) : lines;
    return sliced.join('\n');
  };

  // Serialized flush so rapid keystrokes never arrive out-of-order (#18)
  const flushInput = async () => {
    if (writingRef.current) return;
    writingRef.current = true;
    try {
      while (writeBufRef.current) {
        const chunk = writeBufRef.current;
        writeBufRef.current = '';
        await bridge.callTool('agy_term_write', {
          sessionId: pane.sessionId,
          data: chunk,
        });
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      writingRef.current = false;
    }
  };

  // Fallback line-buffered command execution when running in legacy pipe mode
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

  // Lazy-load and mount xterm.js once per sessionId so screen buffer & Powerlevel10k state persist across switches
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let disposed = false;
    let cleanupInner: (() => void) | null = null;

    const mount = async () => {
      try {
        if (!globalThis.__AGY_XTERM__) {
          setRuntimeState('loading');
          setRuntimeError(null);
        }
        const { Terminal, FitAddon } = await loadXtermRuntime();
        if (disposed || !hostRef.current) return;
        setRuntimeState('ready');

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
          theme: isDarkRef.current ? DARK_XTERM_THEME : LIGHT_XTERM_THEME,
          macOptionIsMeta: true,
          drawBoldTextInBrightColors: true,
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(el);
        termRef.current = term;
        fitRef.current = fit;

        if (pendingOutputRef.current.length > 0) {
          for (const queued of pendingOutputRef.current) {
            term.write(queued);
          }
          pendingOutputRef.current = [];
        }

        registerClear(pane.sessionId, () => {
          term.clear();
          onErrorDetected(pane.sessionId, false);
          term.focus();
        });
        registerTailReader(pane.sessionId, (maxLines = 40) => readAllBufferText(maxLines));

        const onDataDisp = term.onData((data) => {
          enqueueInput(data);
        });

        const onSelDisp = term.onSelectionChange(() => {
          const sel = term.getSelection().trim();
          setSelectedText(sel);
          onSelectionChange?.(pane.sessionId, sel);
        });

        const linkDisp = term.registerLinkProvider({
          provideLinks: (bufferLineNumber, callback) => {
            const line = term.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) || '';
            const links: Array<{
              range: { start: { x: number; y: number }; end: { x: number; y: number } };
              text: string;
              activate: (event: MouseEvent, text: string) => void;
            }> = [];
            const urlRe = /https?:\/\/[^\s"'`<>()]+/g;
            let um: RegExpExecArray | null;
            while ((um = urlRe.exec(line)) !== null) {
              const url = um[0].replace(/[.,;:!?]+$/, '');
              links.push({
                range: {
                  start: { x: um.index + 1, y: bufferLineNumber },
                  end: { x: um.index + url.length, y: bufferLineNumber },
                },
                text: url,
                activate: () => {
                  window.open(url, '_blank', 'noopener,noreferrer');
                },
              });
            }
            const pathRe = /(?:^|[\s("'`])((?:\/|\.\.?\/|[A-Za-z0-9._-]+\/)[A-Za-z0-9._\/\-]+\.[A-Za-z0-9]{1,8}):(\d+)(?::(\d+))?/g;
            let pm: RegExpExecArray | null;
            while ((pm = pathRe.exec(line)) !== null) {
              const rawPath = pm[1];
              const lineNum = Number(pm[2]);
              const colNum = pm[3] ? Number(pm[3]) : undefined;
              const matchStart = pm.index + pm[0].indexOf(rawPath);
              const fullText = `${rawPath}:${pm[2]}${pm[3] ? `:${pm[3]}` : ''}`;
              links.push({
                range: {
                  start: { x: matchStart + 1, y: bufferLineNumber },
                  end: { x: matchStart + fullText.length, y: bufferLineNumber },
                },
                text: fullText,
                activate: (event) => {
                  if (!onOpenFileRef.current) return;
                  const resolved = rawPath.startsWith('/')
                    ? rawPath
                    : `${paneCwdRef.current.replace(/[\\/]+$/, '')}/${rawPath.replace(/^\.\//, '')}`;
                  onOpenFileRef.current(resolved, lineNum, colNum, { preview: !(event?.metaKey || event?.ctrlKey) });
                },
              });
            }
            callback(links.length > 0 ? links : undefined);
          },
        });

        term.attachCustomKeyEventHandler((e) => {
          const mod = e.metaKey || e.ctrlKey;
          const key = e.key.toLowerCase();

          if (e.metaKey && (key === 'j' || key === 'b' || key === 'p' || key === 'w')) {
            return false;
          }
          if (mod && (e.code === 'Backquote' || e.key === '`')) {
            return false;
          }

          if (mod && e.key === '\\') {
            if (e.type === 'keydown') onSplitSelfRef.current?.();
            return false;
          }

          if (mod && key === 'f' && !e.shiftKey) {
            if (e.type === 'keydown') {
              setSearchOpen(true);
              window.setTimeout(() => {
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
              }, 20);
            }
            return false;
          }

          if (e.metaKey && key === 'c' && term.hasSelection()) {
            if (e.type === 'keydown') {
              void copyToClipboard(term.getSelection());
            }
            return false;
          }

          if (e.metaKey && key === 'v') {
            return true;
          }

          if (e.metaKey && key === 'k') {
            if (e.type === 'keydown') term.clear();
            return false;
          }

          if (mod && key === 'l' && term.hasSelection()) {
            if (e.type === 'keydown') {
              const sel = term.getSelection().trim();
              if (sel) {
                onAttachTextRef.current(
                  `Terminal: ${paneTitleRef.current}`,
                  `\`\`\`bash\n# ${paneCwdRef.current}\n${sel}\n\`\`\``,
                );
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
          if (focusedRef.current) term.focus();
        }, 60);

        cleanupInner = () => {
          registerClear(pane.sessionId, null);
          registerTailReader(pane.sessionId, null);
          window.clearTimeout(initFitTimer);
          ro.disconnect();
          linkDisp.dispose();
          onDataDisp.dispose();
          onSelDisp.dispose();
          term.dispose();
          termRef.current = null;
          fitRef.current = null;
        };
      } catch (err) {
        if (!disposed) {
          setRuntimeState('error');
          setRuntimeError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void mount();

    return () => {
      disposed = true;
      if (writeFlushTimerRef.current) window.clearTimeout(writeFlushTimerRef.current);
      if (gitRefreshTimerRef.current) window.clearTimeout(gitRefreshTimerRef.current);
      cleanupInner?.();
      cleanupInner = null;
    };
  }, [pane.sessionId]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = isDark ? DARK_XTERM_THEME : LIGHT_XTERM_THEME;
    }
  }, [isDark]);

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => {
      syncResize();
      if (focused) termRef.current?.focus();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [visible, focused]);

  // Low-latency long-poll stream ONLY while this terminal pane is visible (no pane.running dep so pipe mode stays alive!)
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
          if (p.cleared) {
            termRef.current?.clear();
            onErrorDetected(pane.sessionId, false);
          }
          if (p.chunk) {
            idleTicks = 0;
            const out = modeRef.current === 'pty' ? p.chunk : p.chunk.replace(/\r?\n/g, '\r\n');
            if (termRef.current) {
              termRef.current.write(out);
            } else {
              pendingOutputRef.current.push(out);
            }
            const plainChunk = stripAnsiCodes(p.chunk);
            if (TERM_ERROR_RE.test(plainChunk)) {
              onErrorDetected(pane.sessionId, true);
            }
            const urlMatch = plainChunk.match(/https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})(?:\/[^\s"'<>]*)?/i);
            if (urlMatch && onLocalUrlDetected) {
              onLocalUrlDetected(urlMatch[0].replace(/[.,;)]+$/, ''));
            }
          } else {
            idleTicks = Math.min(10, idleTicks + 1);
          }
          onUpdatePane((prev) => {
            const safeCwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : prev.cwd;
            const nextTitle = safeCwd.split(/[\\/]/).pop() || prev.title;
            const nextRunning = typeof p.running === 'boolean' ? p.running : prev.running;
            const nextExit = p.exitCode !== undefined ? p.exitCode : prev.exitCode;
            if (nextExit !== null && nextExit !== 0) {
              onErrorDetected(pane.sessionId, true);
            }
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
  }, [pane.sessionId, visible]);

  return (
    <div
      class={`term-pane ${focused ? 'focused' : ''}`}
      style={{ flex: `${flexWeight} 1 0%` }}
      onMouseDown={() => {
        onFocus();
      }}
    >
      <div
        class={`term-xterm-wrap ${dropActive ? 'drop-active' : ''}`}
        onClick={() => termRef.current?.focus()}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes(AGY_DRAG_MIME)) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!dropActive) setDropActive(true);
          }
        }}
        onDragLeave={() => setDropActive(false)}
        onDrop={(e) => {
          setDropActive(false);
          const raw = e.dataTransfer?.getData(AGY_DRAG_MIME);
          if (!raw) return;
          e.preventDefault();
          e.stopPropagation();
          try {
            const parsed = JSON.parse(raw) as {
              absPath?: string;
              filePath?: string;
              tab?: { absPath?: string };
              roots?: string[];
            };
            const targetPath = parsed.absPath || parsed.filePath || parsed.tab?.absPath || parsed.roots?.[0];
            if (targetPath) {
              enqueueInput(`${shellEscapePath(targetPath)} `);
              termRef.current?.focus();
            }
          } catch {
            // ignore malformed drag payload
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 180));
          const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 160));
          setTermCtxMenu({ x, y });
        }}
      >
        <div ref={hostRef} class="term-xterm-host" />
        {runtimeState === 'loading' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '12px',
              color: 'var(--text-muted)',
              pointerEvents: 'none',
            }}
          >
            正在按需加载终端引擎...
          </div>
        )}
        {runtimeState === 'error' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '12px',
              fontSize: '12px',
              color: 'var(--danger, #f85149)',
            }}
          >
            {runtimeError || '终端引擎加载失败'}
          </div>
        )}
        {searchOpen && (
          <div class="term-search-bar" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
            <input
              ref={searchInputRef}
              class="term-search-input"
              value={searchQuery}
              placeholder="搜索终端输出..."
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setSearchQuery(v);
                runBufferSearch(v);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  runBufferSearch(searchQuery, e.shiftKey ? -1 : 1);
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  setSearchOpen(false);
                  termRef.current?.focus();
                }
              }}
            />
            <span style={{ fontSize: '10px', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
              {searchMatches.length > 0 ? `${searchIdx + 1}/${searchMatches.length}` : '0'}
            </span>
            <button class="tab-icon-btn" onClick={() => runBufferSearch(searchQuery, -1)}>↑</button>
            <button class="tab-icon-btn" onClick={() => runBufferSearch(searchQuery, 1)}>↓</button>
            <button class="tab-icon-btn" onClick={() => { setSearchOpen(false); termRef.current?.focus(); }}>×</button>
          </div>
        )}
        {selectedText && (
          <button
            class="term-add-chat-btn"
            data-tip={`将选中的终端输出引用到当前 Antigravity 对话 (${fmtShortcut('Mod+L')})`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onAttachText(`Terminal: ${pane.title}`, `\`\`\`bash\n# ${pane.cwd}\n${selectedText}\n\`\`\``);
              termRef.current?.clearSelection();
              setSelectedText('');
            }}
          >
            <span>Add to Chat</span>
            <span class="kbd">{fmtShortcut('Mod+L')}</span>
          </button>
        )}
      </div>
      {termCtxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${termCtxMenu.x}px`, top: `${termCtxMenu.y}px`, minWidth: '160px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              class="context-menu-item"
              onClick={() => {
                setTermCtxMenu(null);
                const sel = termRef.current?.getSelection() || '';
                if (sel) {
                  void copyToClipboard(sel);
                  onToast('已复制选中输出', 'success');
                }
              }}
            >
              复制
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setTermCtxMenu(null);
                void navigator.clipboard?.readText?.().then((txt) => {
                  if (txt) enqueueInput(txt);
                }).catch(() => {});
              }}
            >
              粘贴
            </button>
            {onAskAi && selectedText && (
              <button
                class="context-menu-item"
                style={{ color: 'var(--accent)' }}
                onClick={() => {
                  setTermCtxMenu(null);
                  const snippet = stripAnsiCodes(selectedText).slice(0, 3000);
                  const fence = '```';
                  onAskAi(`请帮我排查以下终端输出（目录：${pane.cwd}）：\n${fence}bash\n${snippet}\n${fence}`);
                  termRef.current?.clearSelection();
                  setSelectedText('');
                  onSelectionChange?.(pane.sessionId, '');
                }}
              >
                <SparklesIcon size={12} />
                <span>问 AI 排查选中日志</span>
              </button>
            )}
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                setTermCtxMenu(null);
                termRef.current?.clear();
                termRef.current?.focus();
              }}
            >
              清屏 (⌘K)
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setTermCtxMenu(null);
                const all = readAllBufferText();
                if (all) {
                  void copyToClipboard(all);
                  onToast('已复制全部终端输出', 'success');
                }
              }}
            >
              复制全部输出
            </button>
            {onRestartSelf && (
              <>
                <div class="context-menu-sep" />
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setTermCtxMenu(null);
                    onRestartSelf();
                  }}
                >
                  重启终端
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function TerminalPanel({
  locale,
  isDark,
  visible,
  creating = false,
  maximized = false,
  groups,
  activeGroupId,
  height,
  onStartResize,
  onToggleMaximize,
  onSelectGroup,
  onFocusPane,
  onNewTerminal,
  onSplitTerminal,
  onRestartPane,
  onClosePane,
  onOpenExternal,
  onUpdatePane,
  onAttachText,
  onAskAi,
  onOpenFile,
  onLatestErrorChange,
  onOpenPreviewUrl,
  onCommandFinished,
  onHidePanel,
  onToast,
  headerTabs,
  altContent,
}: Props): JSX.Element {
  const [showSideList, setShowSideList] = useState(true);
  const [sideWidth, setSideWidth] = useState(172);
  const [draggingSide, setDraggingSide] = useState(false);
  const [paneWeights, setPaneWeights] = useState<Record<string, Record<string, number>>>({});
  const [draggingPaneKey, setDraggingPaneKey] = useState<string | null>(null);
  const [errorSessions, setErrorSessions] = useState<Record<string, boolean>>({});
  const [detectedLocalUrl, setDetectedLocalUrl] = useState<string | null>(null);
  const [selectionBySession, setSelectionBySession] = useState<Record<string, string>>({});
  const clearHandlersRef = useRef<Map<string, () => void>>(new Map());
  const tailReadersRef = useRef<Map<string, (maxLines?: number) => string>>(new Map());
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const groupBodyRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const registerClear = (sessionId: string, fn: (() => void) | null) => {
    if (fn) clearHandlersRef.current.set(sessionId, fn);
    else clearHandlersRef.current.delete(sessionId);
  };

  const registerTailReader = (sessionId: string, fn: ((maxLines?: number) => string) | null) => {
    if (fn) tailReadersRef.current.set(sessionId, fn);
    else tailReadersRef.current.delete(sessionId);
  };

  const handleErrorDetected = (sessionId: string, hasError: boolean) => {
    setErrorSessions((prev) => (prev[sessionId] === hasError ? prev : { ...prev, [sessionId]: hasError }));
    if (hasError && onLatestErrorChange) {
      const tail = tailReadersRef.current.get(sessionId)?.(40) || '';
      if (tail.trim()) {
        const pane = groups.flatMap((g) => g.panes).find((p) => p.sessionId === sessionId);
        const fence = '```';
        onLatestErrorChange({
          label: `Terminal Error: ${pane?.title || 'terminal'}`,
          text: `终端 "${pane?.title || 'terminal'}" (目录: ${pane?.cwd || ''}) 最近报错：\n${fence}bash\n${tail}\n${fence}`,
        });
      }
    }
  };

  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameVal, setRenameVal] = useState('');
  const [tabCtxMenu, setTabCtxMenu] = useState<{
    x: number;
    y: number;
    groupId: string;
    sessionId: string;
    currentName: string;
    cwd: string;
  } | null>(null);

  useEffect(() => {
    if (!tabCtxMenu) return;
    const close = () => setTabCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [tabCtxMenu]);

  const startRename = (sessionId: string, currentName: string) => {
    setTabCtxMenu(null);
    setRenamingSessionId(sessionId);
    setRenameVal(currentName);
  };

  const commitRename = (sessionId: string) => {
    const trimmed = renameVal.trim();
    onUpdatePane(sessionId, (prev) => ({ ...prev, customTitle: trimmed || undefined }));
    setRenamingSessionId(null);
  };

  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? groups[0] ?? null;
  const focusedPane =
    activeGroup?.panes.find((p) => p.sessionId === activeGroup.focusedSessionId) ??
    activeGroup?.panes[0] ??
    null;

  const startSideResize = (e: MouseEvent) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    setDraggingSide(true);
    const startX = e.clientX;
    const startW = sideWidth;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(110, Math.min(340, startW - (ev.clientX - startX)));
      setSideWidth(next);
    };
    const cleanup = () => {
      setDraggingSide(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const startPaneSplitResize = (e: MouseEvent, group: TerminalGroup, leftIdx: number) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    const container = groupBodyRefs.current.get(group.id);
    if (!container) return;
    const leftPane = group.panes[leftIdx];
    const rightPane = group.panes[leftIdx + 1];
    if (!leftPane || !rightPane) return;

    const key = `${group.id}:${leftIdx}`;
    setDraggingPaneKey(key);
    const totalW = Math.max(120, container.getBoundingClientRect().width);
    const existing = paneWeights[group.id] || {};
    const weights = group.panes.map((p) => existing[p.sessionId] ?? 1);
    const sumW = weights.reduce((a, b) => a + b, 0) || group.panes.length;
    const initLeft = weights[leftIdx];
    const initRight = weights[leftIdx + 1];
    const pairSum = initLeft + initRight;
    const minWeight = Math.max(0.15 * sumW, pairSum * 0.18);
    const startX = e.clientX;

    const onMove = (ev: MouseEvent) => {
      const deltaWeight = ((ev.clientX - startX) / totalW) * sumW;
      const nextLeft = Math.max(minWeight, Math.min(pairSum - minWeight, initLeft + deltaWeight));
      const nextRight = pairSum - nextLeft;
      setPaneWeights((prev) => ({
        ...prev,
        [group.id]: {
          ...prev[group.id],
          [leftPane.sessionId]: nextLeft,
          [rightPane.sessionId]: nextRight,
        },
      }));
    };
    const cleanup = () => {
      setDraggingPaneKey(null);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  return (
    <section
      class="terminal-dock"
      style={{
        height: maximized ? '100%' : `${height}px`,
        maxHeight: maximized ? '100%' : undefined,
        flex: maximized ? '1 1 100%' : undefined,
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
          {headerTabs}
          {!headerTabs && (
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
                  data-tip="检测到后台 MCP 进程仍为旧版（未重启）。重启后自动启用真 PTY 终端"
                >
                  兼容模式
                </span>
              ) : null}
            </span>
          )}
          {/* Show group pills ONLY when right side-list is collapsed (eliminates duplicate tab row!) */}
          {!altContent && !showSideList &&
            groups.map((g, idx) => {
              const isActive = activeGroup?.id === g.id;
              const first = g.panes[0];
              const baseTitle = first?.customTitle || first?.title || `终端 ${idx + 1}`;
              const label =
                g.panes.length > 1
                  ? `${baseTitle} (${g.panes.length})`
                  : baseTitle;
              const isRenaming = Boolean(first && renamingSessionId === first.sessionId);
              return (
                <div
                  key={g.id}
                  class={`term-group-tab ${isActive ? 'active' : ''}`}
                  data-tip={`切换到终端组 "${label}" (${first?.cwd || ''})`}
                  onClick={() => onSelectGroup(g.id)}
                  onDblClick={(e) => {
                    if (!first) return;
                    e.stopPropagation();
                    startRename(first.sessionId, baseTitle);
                  }}
                  onContextMenu={(e) => {
                    if (!first) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setTabCtxMenu({
                      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 180)),
                      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 130)),
                      groupId: g.id,
                      sessionId: first.sessionId,
                      currentName: baseTitle,
                      cwd: first.cwd,
                    });
                  }}
                >
                  {isRenaming && first ? (
                    <input
                      class="term-rename-input"
                      value={renameVal}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onInput={(e) => setRenameVal((e.target as HTMLInputElement).value)}
                      onBlur={() => commitRename(first.sessionId)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename(first.sessionId);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingSessionId(null);
                        }
                      }}
                    />
                  ) : (
                    <span>{label}</span>
                  )}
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
          {focusedPane && onAskAi && selectionBySession[focusedPane.sessionId] && (
            <button
              class="term-err-mono-btn"
              data-tip="将当前选中的终端日志（最多 3000 字符）发送给 AI 排查"
              onClick={() => {
                const raw = selectionBySession[focusedPane.sessionId] || '';
                const snippet = stripAnsiCodes(raw).slice(0, 3000);
                const fence = '```';
                onAskAi(`请帮我排查以下终端输出（目录：${focusedPane.cwd}）：\n${fence}bash\n${snippet}\n${fence}`);
              }}
            >
              <SparklesIcon size={11} />
              <span>问 AI 排查</span>
            </button>
          )}
          {focusedPane && ((focusedPane.exitCode !== null && focusedPane.exitCode !== 0) || errorSessions[focusedPane.sessionId]) && (
            <button
              class="term-err-mono-btn"
              data-tip="自动截取最近 40 行纯文本报错输出引用给 AI 排错"
              onClick={() => {
                const tail = tailReadersRef.current.get(focusedPane.sessionId)?.(40) || '';
                const exitHint = focusedPane.exitCode !== null && focusedPane.exitCode !== 0 ? `（退出码 ${focusedPane.exitCode}）` : '';
                const fence = '```';
                const payload = tail
                  ? `终端 "${focusedPane.title}" (目录: ${focusedPane.cwd})${exitHint} 最近报错输出：\n${fence}bash\n${tail}\n${fence}`
                  : `终端 "${focusedPane.title}" (目录: ${focusedPane.cwd})${exitHint} 执行异常，请帮我分析原因并给出修复建议。`;
                onAttachText(`Terminal Error: ${focusedPane.title}`, payload);
                handleErrorDetected(focusedPane.sessionId, false);
              }}
            >
              <PaperclipIcon size={11} />
              <span>报错挂入对话</span>
            </button>
          )}
          <button
            class="icon-btn"
            data-tip="新建终端（加载本机 zsh / Powerlevel10k 环境）"
            onClick={() => onNewTerminal(focusedPane?.cwd)}
          >
            <PlusIcon size={13} />
          </button>
          {focusedPane && activeGroup && onRestartPane && (
            <button
              class="icon-btn"
              data-tip="重启当前终端会话"
              onClick={() => onRestartPane(activeGroup.id, focusedPane.sessionId)}
            >
              <RefreshIcon size={12} />
            </button>
          )}
          {focusedPane && (
            <button
              class="icon-btn"
              data-tip={`清空当前终端屏幕 (${fmtShortcut('Mod+K')})`}
              onClick={() => clearHandlersRef.current.get(focusedPane.sessionId)?.()}
            >
              <span style={{ fontSize: '11px', fontWeight: 600 }}>清</span>
            </button>
          )}
          <button
            class="icon-btn"
            data-tip="在 iTerm2 / 系统外部终端中打开当前目录"
            onClick={() => onOpenExternal(focusedPane?.cwd)}
          >
            <ExternalIcon size={13} />
          </button>
          {onToggleMaximize && (
            <button
              class={`icon-btn ${maximized ? 'active' : ''}`}
              data-tip={maximized ? '还原终端面板高度' : '最大化终端面板'}
              onClick={onToggleMaximize}
            >
              <span style={{ fontSize: '11px', lineHeight: 1 }}>{maximized ? '⤡' : '⤢'}</span>
            </button>
          )}
          {detectedLocalUrl && onOpenPreviewUrl && (
            <button
              type="button"
              class="btn-secondary term-preview-pill"
              data-tip={`在 AGY Studio 编辑区打开本地预览 (${detectedLocalUrl}) · Sidecar 就绪时支持 Click-to-Code 定位`}
              onClick={() => onOpenPreviewUrl(detectedLocalUrl)}
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="6" />
                <path d="M2.2 8h11.6M8 2a9.2 9.2 0 0 1 0 12M8 2a9.2 9.2 0 0 0 0 12" />
              </svg>
              <span>预览 {detectedLocalUrl.replace(/^https?:\/\/(?:localhost|127\.0\.0\.1)/i, '')}</span>
            </button>
          )}
          <button
            class={`icon-btn ${showSideList ? 'active' : ''}`}
            data-tip="显示 / 隐藏右侧终端会话树"
            onClick={() => setShowSideList((v) => !v)}
          >
            <SidebarToggleIcon size={13} />
          </button>
          <button
            class="icon-btn"
            data-tip={`隐藏底部终端面板（保留运行进程，${fmtShortcut('Mod+J')} 可随时唤出）`}
            onClick={onHidePanel}
          >
            <XIcon size={12} />
          </button>
        </div>
      </div>

      {altContent && <div class="terminal-alt-body" style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>{altContent}</div>}
      {!altContent && focusedPane && ((focusedPane.exitCode !== null && focusedPane.exitCode !== 0) || errorSessions[focusedPane.sessionId]) && (() => {
        const tail = tailReadersRef.current.get(focusedPane.sessionId)?.(120) || '';
        const diagBatch = extractTerminalDiagnosticBatch(tail, 20);
        const detected = extractTerminalErrorLocation(tail, focusedPane.cwd);
        if (!detected && diagBatch.length === 0) return null;
        const isBatch = diagBatch.length >= 2;
        const resolveDiagAbsPath = (rawFile: string): string => {
          if (rawFile.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawFile)) return rawFile;
          return `${focusedPane.cwd.replace(/[\\/]+$/, '')}/${rawFile.replace(/^\.[\\/]/, '')}`;
        };
        const firstDiag = diagBatch[0];
        const summaryText = isBatch
          ? `${diagBatch.length} 处报错：${diagBatch.slice(0, 2).map((d) => `${d.file.split(/[\\/]/).pop()}:${d.line}`).join('、')}${diagBatch.length > 2 ? ` 等` : ''}`
          : (detected?.summary || (firstDiag ? `${firstDiag.file}:${firstDiag.line} ${firstDiag.message}` : '终端报错'));
        return (
          <div class="term-error-sniffer">
            <span class="term-err-badge">
              <AlertTriangleIcon size={12} />
              <span>{isBatch ? (locale === 'en-US' ? `${diagBatch.length} Errors` : `发现 ${diagBatch.length} 处报错`) : (locale === 'en-US' ? 'Error Detected' : '检测到报错')}</span>
            </span>
            <span class="term-err-summary" title={summaryText}>{summaryText}</span>
            <div class="term-err-actions">
              {detected?.absPath && detected.line && onOpenFile && (
                <button
                  type="button"
                  class="term-err-jump-btn"
                  onClick={() => onOpenFile(detected.absPath!, detected.line, detected.col, { preview: true })}
                  onDblClick={() => onOpenFile(detected.absPath!, detected.line, detected.col, { preview: false })}
                >
                  <span>定位 {detected.displayPath}</span>
                </button>
              )}
              <button
                type="button"
                class="term-err-mono-btn"
                onClick={() => {
                  const fence = '```';
                  if (isBatch) {
                    const payload = formatTerminalDiagnosticBatchPrompt(diagBatch, focusedPane.cwd, focusedPane.title);
                    onAttachText(`Terminal Diagnostics (${diagBatch.length})`, payload);
                  } else if (detected) {
                    const locLine = detected.absPath && detected.line ? `报错位置：${detected.absPath}:${detected.line}${detected.col ? `:${detected.col}` : ''}\n` : '';
                    const payload = `${locLine}终端 "${focusedPane.title}" (目录: ${focusedPane.cwd}) 报错日志：\n${fence}bash\n${detected.tail}\n${fence}`;
                    onAttachText(`Terminal Error: ${detected.displayPath || focusedPane.title}`, payload);
                  }
                  handleErrorDetected(focusedPane.sessionId, false);
                }}
              >
                <PaperclipIcon size={11} />
                <span>挂入对话</span>
              </button>
              {onAskAi && (
                <button
                  type="button"
                  class="term-err-mono-btn primary"
                  onClick={() => {
                    void (async () => {
                      const fence = '```';
                      if (isBatch) {
                        const sourceSnippets: Array<{ file: string; line: number; code: string }> = [];
                        const uniqueFiles = Array.from(new Set(diagBatch.map((d) => d.file))).slice(0, 4);
                        for (const relOrAbs of uniqueFiles) {
                          const targetDiag = diagBatch.find((d) => d.file === relOrAbs);
                          if (!targetDiag) continue;
                          const absPath = resolveDiagAbsPath(relOrAbs);
                          try {
                            const fileRes = await bridge.callTool<{ file?: { content?: string } }>('agy_fs_read_file', {
                              absPath,
                            });
                            const content = fileRes.file?.content;
                            if (typeof content === 'string' && content.length > 0) {
                              const allLines = content.split(/\r?\n/);
                              const start = Math.max(1, targetDiag.line - 12);
                              const end = Math.min(allLines.length, targetDiag.line + 12);
                              const code = allLines
                                .slice(start - 1, end)
                                .map((l, idx) => `${start + idx === targetDiag.line ? '>' : ' '} ${start + idx} | ${l}`)
                                .join('\n');
                              sourceSnippets.push({ file: relOrAbs, line: targetDiag.line, code });
                            }
                          } catch {
                            // skip unreadable file
                          }
                        }
                        const payload = formatTerminalDiagnosticBatchPrompt(diagBatch, focusedPane.cwd, focusedPane.title, sourceSnippets);
                        onLatestErrorChange?.({ label: `Terminal Diagnostics (${diagBatch.length})`, text: payload });
                        onAskAi(payload);
                        handleErrorDetected(focusedPane.sessionId, false);
                        return;
                      }
                      let sourceBlock = '';
                      if (detected?.absPath && detected.line) {
                        try {
                          const fileRes = await bridge.callTool<{ file?: { content?: string } }>('agy_fs_read_file', {
                            absPath: detected.absPath,
                          });
                          const content = fileRes.file?.content;
                          if (typeof content === 'string' && content.length > 0) {
                            const allLines = content.split(/\r?\n/);
                            const start = Math.max(1, detected.line - 25);
                            const end = Math.min(allLines.length, detected.line + 25);
                            const numbered = allLines
                              .slice(start - 1, end)
                              .map((l, idx) => `${start + idx === detected.line ? '>' : ' '} ${start + idx} | ${l}`)
                              .join('\n');
                            sourceBlock = `\n\n报错源码上下文 (${detected.absPath} L${start}-${end})：\n${fence}\n${numbered}\n${fence}`;
                          }
                        } catch {
                          // fallback without source context
                        }
                      }
                      const payload = `终端 "${focusedPane.title}" (目录: ${focusedPane.cwd}) 捕获到报错，请帮我定位根因并修复：\n${fence}bash\n${detected?.tail || tail}\n${fence}${sourceBlock}`;
                      onLatestErrorChange?.({ label: `Terminal Error: ${focusedPane.title}`, text: payload });
                      onAskAi(payload);
                      handleErrorDetected(focusedPane.sessionId, false);
                    })();
                  }}
                >
                  <SparklesIcon size={11} />
                  <span>{isBatch ? (locale === 'en-US' ? `${diagBatch.length} errors · Batch Fix` : `发现 ${diagBatch.length} 处报错 · 打包修复`) : (locale === 'en-US' ? 'Fix with AI' : '让 AI 修复')}</span>
                </button>
              )}
              <button
                type="button"
                class="term-err-mono-btn"
                data-tip="发送 ↑ + 回车 重跑上一条命令"
                onClick={() => {
                  handleErrorDetected(focusedPane.sessionId, false);
                  void bridge.callTool('agy_term_write', { sessionId: focusedPane.sessionId, data: '\x1b[A\r' });
                }}
              >
                <RefreshIcon size={11} />
                <span>重跑</span>
              </button>
              <button
                type="button"
                class="tab-icon-btn"
                data-tip="忽略本次报错提示"
                onClick={() => handleErrorDetected(focusedPane.sessionId, false)}
              >
                <XIcon size={11} />
              </button>
            </div>
          </div>
        );
      })()}
      <div class="terminal-main-row" style={altContent ? { display: 'none' } : undefined}>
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
              const groupWeights = paneWeights[group.id] || {};
              return (
                <div
                  key={group.id}
                  ref={(el) => {
                    if (el) groupBodyRefs.current.set(group.id, el);
                    else groupBodyRefs.current.delete(group.id);
                  }}
                  class="terminal-body"
                  style={{ display: isGroupActive ? 'flex' : 'none' }}
                >
                  {group.panes.map((pane, idx) => (
                    <>
                      {idx > 0 && (
                        <div
                          key={`resizer:${group.id}:${idx}`}
                          class={`term-split-resizer ${draggingPaneKey === `${group.id}:${idx - 1}` ? 'dragging' : ''}`}
                          data-tip="左右拖拽调整拆分终端宽度比例"
                          onMouseDown={(e) => startPaneSplitResize(e, group, idx - 1)}
                        />
                      )}
                      <XtermPane
                        key={pane.sessionId}
                        pane={pane}
                        flexWeight={groupWeights[pane.sessionId] ?? 1}
                        isDark={isDark}
                        visible={visible && isGroupActive}
                        focused={isGroupActive && group.focusedSessionId === pane.sessionId}
                        registerClear={registerClear}
                        registerTailReader={registerTailReader}
                        onErrorDetected={handleErrorDetected}
                        onLocalUrlDetected={(u) => setDetectedLocalUrl(u)}
                        onFocus={() => onFocusPane(group.id, pane.sessionId)}
                        onSplitSelf={() => onSplitTerminal(group.id, pane.cwd)}
                        onRestartSelf={onRestartPane ? () => onRestartPane(group.id, pane.sessionId) : undefined}
                        onUpdatePane={(updater) => onUpdatePane(pane.sessionId, updater)}
                        onAttachText={onAttachText}
                        onAskAi={onAskAi}
                        onSelectionChange={(sid, text) =>
                          setSelectionBySession((prev) => (prev[sid] === text ? prev : { ...prev, [sid]: text }))
                        }
                        onOpenFile={onOpenFile}
                        onCommandFinished={onCommandFinished}
                        onToast={onToast}
                      />
                    </>
                  ))}
                </div>
              );
            })
          )}
        </div>

        {/* Resizable Cursor-style Right Terminal Session Tree */}
        {showSideList && groups.length > 0 && (
          <>
            <div
              class={`term-side-resizer ${draggingSide ? 'dragging' : ''}`}
              data-tip="左右拖拽调整右侧终端会话树宽度"
              onMouseDown={startSideResize}
            />
            <aside class="terminal-side-list" style={{ width: `${sideWidth}px` }}>
              {groups.map((g) =>
                g.panes.map((p, idx) => {
                  const isSelected = activeGroup?.id === g.id && g.focusedSessionId === p.sessionId;
                  const isSplit = g.panes.length > 1;
                  const safeShell = p.shellName || 'zsh';
                  const safeCwd = p.cwd || '';
                  const safeTitle = p.customTitle || p.title || safeCwd.split(/[\\/]/).pop() || 'Terminal';
                  const procHint = p.processTitle
                    ? p.processTitle.split(/\s+/)[0]?.replace(/^.*\//, '') || safeShell
                    : safeShell;
                  const shortProc = procHint.length > 10 ? safeShell : procHint;
                  const isRenaming = renamingSessionId === p.sessionId;
                  return (
                    <div
                      key={p.sessionId}
                      class={`term-side-item ${isSelected ? 'active' : ''}`}
                      data-tip={`${safeCwd} (${safeShell})`}
                      onClick={() => {
                        onSelectGroup(g.id);
                        onFocusPane(g.id, p.sessionId);
                      }}
                      onDblClick={(e) => {
                        e.stopPropagation();
                        startRename(p.sessionId, safeTitle);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setTabCtxMenu({
                          x: Math.max(8, Math.min(e.clientX, window.innerWidth - 180)),
                          y: Math.max(8, Math.min(e.clientY, window.innerHeight - 130)),
                          groupId: g.id,
                          sessionId: p.sessionId,
                          currentName: safeTitle,
                          cwd: p.cwd,
                        });
                      }}
                    >
                      {isSplit && (
                        <span class="term-side-branch">
                          {idx === 0 ? '┌' : idx === g.panes.length - 1 ? '└' : '├'}
                        </span>
                      )}
                      {p.running ? <span class="term-run-dot" /> : <TerminalIcon size={11} />}
                      <span class="term-side-proc">{shortProc}</span>
                      {isRenaming ? (
                        <input
                          class="term-rename-input"
                          value={renameVal}
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                          onInput={(e) => setRenameVal((e.target as HTMLInputElement).value)}
                          onBlur={() => commitRename(p.sessionId)}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitRename(p.sessionId);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setRenamingSessionId(null);
                            }
                          }}
                        />
                      ) : (
                        <span class="term-side-dir">{safeTitle}</span>
                      )}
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
          </>
        )}
      </div>
      {tabCtxMenu &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${tabCtxMenu.x}px`, top: `${tabCtxMenu.y}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              class="ctx-item"
              onClick={() => startRename(tabCtxMenu.sessionId, tabCtxMenu.currentName)}
            >
              <span>重命名终端</span>
            </button>
            <button
              class="ctx-item"
              onClick={() => {
                const { groupId, cwd } = tabCtxMenu;
                setTabCtxMenu(null);
                onSplitTerminal(groupId, cwd);
              }}
            >
              <span>拆分终端</span>
            </button>
            <div class="ctx-sep" />
            <button
              class="ctx-item danger"
              onClick={() => {
                const { groupId, sessionId } = tabCtxMenu;
                setTabCtxMenu(null);
                onClosePane(groupId, sessionId);
              }}
            >
              <span>关闭终端</span>
            </button>
          </div>,
          document.body,
        )}
    </section>
  );
}
