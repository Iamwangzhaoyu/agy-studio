import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, TerminalPollResult, TerminalSessionInfo } from '@shared/types';
import { bridge } from '../api';
import { ExternalIcon, PlusIcon, SplitHIcon, StopIcon, TerminalIcon, TrashIcon, XIcon } from './Icons';

export interface TerminalPaneState {
  sessionId: string;
  title: string;
  cwd: string;
  running: boolean;
  exitCode: number | null;
  output: string;
  seq: number;
  history: string[];
}

export interface TerminalGroup {
  id: string;
  panes: TerminalPaneState[];
  focusedSessionId: string;
}

interface Props {
  locale: Locale;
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
  onCommandFinished: () => void;
  onHidePanel: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function SingleTerminalPane({
  pane,
  focused,
  canClose,
  onFocus,
  onSplit,
  onClose,
  onOpenExternal,
  onUpdatePane,
  onCommandFinished,
  onToast,
}: {
  pane: TerminalPaneState;
  focused: boolean;
  canClose: boolean;
  onFocus: () => void;
  onSplit: () => void;
  onClose: () => void;
  onOpenExternal: () => void;
  onUpdatePane: (updater: (prev: TerminalPaneState) => TerminalPaneState) => void;
  onCommandFinished: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}): JSX.Element {
  const [input, setInput] = useState('');
  const [histIdx, setHistIdx] = useState(-1);
  const outRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(pane.seq);
  seqRef.current = pane.seq;
  const wasRunningRef = useRef(pane.running);

  // Auto-scroll to bottom when output grows
  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [pane.output]);

  // Poll incremental output ONLY while a command is running (0 CPU/IPC when idle!)
  useEffect(() => {
    if (!pane.running) {
      if (wasRunningRef.current) {
        wasRunningRef.current = false;
        onCommandFinished();
      }
      return;
    }
    wasRunningRef.current = true;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await bridge.callTool<{ poll: TerminalPollResult }>('agy_term_poll', {
          sessionId: pane.sessionId,
          sinceSeq: seqRef.current,
        });
        if (cancelled || !res.poll) return;
        const p = res.poll;
        seqRef.current = p.seq;
        onUpdatePane((prev) => ({
          ...prev,
          cwd: p.cwd,
          running: p.running,
          exitCode: p.exitCode,
          seq: p.seq,
          output: p.cleared ? p.chunk : prev.output + p.chunk,
        }));
      } catch {
        // session closed or transient error
      }
    };

    const timer = window.setInterval(() => void tick(), 350);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pane.sessionId, pane.running]);

  const runCmd = async (raw: string) => {
    const cmd = raw.trim();
    if (!cmd) return;
    setInput('');
    setHistIdx(-1);
    try {
      const execRes = await bridge.callTool<{ session: TerminalSessionInfo }>('agy_term_exec', {
        sessionId: pane.sessionId,
        command: cmd,
      });
      // Immediately fetch initial output chunk so instant commands like `pwd`/`ls`/`cd`/`git branch` render right away
      const pollRes = await bridge.callTool<{ poll: TerminalPollResult }>('agy_term_poll', {
        sessionId: pane.sessionId,
        sinceSeq: seqRef.current,
      });
      const p = pollRes.poll;
      seqRef.current = p.seq;
      onUpdatePane((prev) => ({
        ...prev,
        cwd: p.cwd || execRes.session.cwd,
        running: p.running,
        exitCode: p.exitCode,
        seq: p.seq,
        output: p.cleared ? p.chunk : prev.output + p.chunk,
        history: prev.history[prev.history.length - 1] === cmd ? prev.history : [...prev.history.slice(-49), cmd],
      }));
      if (!p.running) {
        onCommandFinished();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleInterrupt = async () => {
    try {
      await bridge.callTool('agy_term_interrupt', { sessionId: pane.sessionId });
      const pollRes = await bridge.callTool<{ poll: TerminalPollResult }>('agy_term_poll', {
        sessionId: pane.sessionId,
        sinceSeq: seqRef.current,
      });
      const p = pollRes.poll;
      seqRef.current = p.seq;
      onUpdatePane((prev) => ({
        ...prev,
        running: p.running,
        exitCode: p.exitCode,
        seq: p.seq,
        output: p.cleared ? p.chunk : prev.output + p.chunk,
      }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const shortCwd = pane.cwd.split(/[\\/]/).slice(-2).join('/') || pane.cwd;

  return (
    <div
      class={`term-pane ${focused ? 'focused' : ''}`}
      onMouseDown={() => {
        onFocus();
      }}
      onClick={() => inputRef.current?.focus()}
    >
      <div class="term-pane-bar">
        <span class="term-cwd" data-tip={pane.cwd}>
          {pane.running && <span class="term-run-dot" />}
          <span>{shortCwd}</span>
          {!pane.running && pane.exitCode !== null && pane.exitCode !== 0 && (
            <span style={{ color: 'var(--danger)', marginLeft: '6px' }}>exit {pane.exitCode}</span>
          )}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }} onClick={(e) => e.stopPropagation()}>
          {pane.running && (
            <button
              class="tab-icon-btn danger"
              data-tip="中断正在运行的命令 (Ctrl+C)"
              onClick={() => void handleInterrupt()}
            >
              <StopIcon size={10} />
            </button>
          )}
          <button
            class="tab-icon-btn"
            data-tip="在此目录拆分一个并排终端"
            onClick={onSplit}
          >
            <SplitHIcon size={12} />
          </button>
          <button
            class="tab-icon-btn"
            data-tip="清空此终端输出"
            onClick={() => onUpdatePane((prev) => ({ ...prev, output: '' }))}
          >
            <span style={{ fontSize: '10px', fontWeight: 600 }}>清</span>
          </button>
          <button
            class="tab-icon-btn"
            data-tip="在系统外部终端 (Terminal.app) 中打开此目录"
            onClick={onOpenExternal}
          >
            <ExternalIcon size={11} />
          </button>
          {canClose && (
            <button
              class="tab-icon-btn danger"
              data-tip="删除此拆分终端"
              onClick={onClose}
            >
              <TrashIcon size={11} />
            </button>
          )}
        </div>
      </div>

      <pre ref={outRef} class="term-output">
        {pane.output}
      </pre>

      <form
        class="term-input-row"
        onSubmit={(e) => {
          e.preventDefault();
          void runCmd(input);
        }}
      >
        <span class="term-prompt">{pane.running ? '>' : '$'}</span>
        <input
          ref={inputRef}
          class="term-input"
          value={input}
          onInput={(e) => setInput((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.ctrlKey && e.key.toLowerCase() === 'c' && pane.running) {
              e.preventDefault();
              void handleInterrupt();
              return;
            }
            if (e.key === 'ArrowUp' && pane.history.length > 0) {
              e.preventDefault();
              const nextIdx = histIdx < 0 ? pane.history.length - 1 : Math.max(0, histIdx - 1);
              setHistIdx(nextIdx);
              setInput(pane.history[nextIdx] || '');
            } else if (e.key === 'ArrowDown' && histIdx >= 0) {
              e.preventDefault();
              const nextIdx = histIdx + 1;
              if (nextIdx >= pane.history.length) {
                setHistIdx(-1);
                setInput('');
              } else {
                setHistIdx(nextIdx);
                setInput(pane.history[nextIdx] || '');
              }
            }
          }}
          placeholder={
            pane.running
              ? '命令运行中（可输入交互内容或 Ctrl+C 中断）...'
              : '输入命令回车执行（支持 git / npm / python / cd 等）...'
          }
        />
      </form>
    </div>
  );
}

export function TerminalPanel({
  locale,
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
  onCommandFinished,
  onHidePanel,
  onToast,
}: Props): JSX.Element {
  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? groups[0] ?? null;
  const focusedPane =
    activeGroup?.panes.find((p) => p.sessionId === activeGroup.focusedSessionId) ??
    activeGroup?.panes[0] ??
    null;

  return (
    <section class="terminal-dock" style={{ height: `${height}px` }}>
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
            data-tip="新建终端 (在当前项目/目录开启独立终端标签)"
            onClick={() => onNewTerminal(focusedPane?.cwd)}
          >
            <PlusIcon size={13} />
          </button>
          {activeGroup && (
            <button
              class="icon-btn"
              data-tip="拆分终端（在当前终端右侧并排新增一个终端）"
              onClick={() => onSplitTerminal(activeGroup.id, focusedPane?.cwd)}
            >
              <SplitHIcon size={13} />
            </button>
          )}
          <button
            class="icon-btn"
            data-tip="在系统外部终端 (Terminal.app) 中打开"
            onClick={() => onOpenExternal(focusedPane?.cwd)}
          >
            <ExternalIcon size={13} />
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
            data-tip="收起底部终端面板 (⌘J)"
            onClick={onHidePanel}
          >
            <XIcon size={12} />
          </button>
        </div>
      </div>

      <div class="terminal-body">
        {!activeGroup || activeGroup.panes.length === 0 ? (
          <div class="empty-editor" style={{ padding: '14px' }}>
            <button class="btn-primary" onClick={() => onNewTerminal()}>
              <PlusIcon size={12} />
              <span>新建终端</span>
            </button>
          </div>
        ) : (
          activeGroup.panes.map((pane) => (
            <SingleTerminalPane
              key={pane.sessionId}
              pane={pane}
              focused={activeGroup.focusedSessionId === pane.sessionId}
              canClose={true}
              onFocus={() => onFocusPane(activeGroup.id, pane.sessionId)}
              onSplit={() => onSplitTerminal(activeGroup.id, pane.cwd)}
              onClose={() => onClosePane(activeGroup.id, pane.sessionId)}
              onOpenExternal={() => onOpenExternal(pane.cwd)}
              onUpdatePane={(updater) => onUpdatePane(pane.sessionId, updater)}
              onCommandFinished={onCommandFinished}
              onToast={onToast}
            />
          ))
        )}
      </div>
    </section>
  );
}
