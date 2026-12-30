import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { ProjectScriptItem, RepoInfo } from '@shared/types';
import { fmtShortcut } from '../utils/platform';
import { GitBranchIcon, XIcon } from './Icons';

export interface EditorCursorState {
  line: number;
  col: number;
  selectionChars: number;
  selectionCount: number;
}

let currentCursorState: EditorCursorState = { line: 1, col: 1, selectionChars: 0, selectionCount: 1 };
const cursorListeners = new Set<(s: EditorCursorState) => void>();

export function publishEditorCursor(next: Partial<EditorCursorState>): void {
  const merged: EditorCursorState = {
    line: next.line ?? currentCursorState.line,
    col: next.col ?? currentCursorState.col,
    selectionChars: next.selectionChars ?? currentCursorState.selectionChars,
    selectionCount: next.selectionCount ?? currentCursorState.selectionCount,
  };
  if (
    merged.line === currentCursorState.line &&
    merged.col === currentCursorState.col &&
    merged.selectionChars === currentCursorState.selectionChars &&
    merged.selectionCount === currentCursorState.selectionCount
  ) {
    return;
  }
  currentCursorState = merged;
  for (const fn of cursorListeners) fn(merged);
}

interface Props {
  activeRepo?: RepoInfo;
  totalRepos: number;
  cursorLine?: number;
  cursorCol?: number;
  selectionChars?: number;
  selectionCount?: number;
  errorCount?: number;
  warningCount?: number;
  lineEnding?: 'LF' | 'CRLF';
  language: string;
  connected: boolean;
  lspStatus?: { active: boolean; langGroup?: string };
  tabSize?: number;
  editorConfigIndent?: boolean;
  wordWrap?: boolean;
  contextPills?: Array<{ label: string; text: string }>;
  pinnedScripts?: ProjectScriptItem[];
  onRunPinnedScript?: (sc: ProjectScriptItem) => void;
  onUnpinScript?: (sc: ProjectScriptItem) => void;
  onOpenContextCart?: () => void;
  onOpenBranchPanel?: () => void;
  onToggleProblems?: () => void;
  onJumpLine?: () => void;
  onToggleTabSize?: () => void;
  onToggleWrap?: () => void;
  onToggleLineEnding?: () => void;
  onOpenSettings?: () => void;
  onRemovePill?: (label: string) => void;
  onClearPills?: () => void;
}

export function StatusBar({
  activeRepo,
  totalRepos,
  cursorLine,
  cursorCol,
  selectionChars,
  selectionCount,
  errorCount = 0,
  warningCount = 0,
  lineEnding = 'LF',
  language,
  connected,
  lspStatus,
  tabSize = 2,
  editorConfigIndent = false,
  wordWrap = false,
  contextPills = [],
  pinnedScripts = [],
  onRunPinnedScript,
  onUnpinScript,
  onOpenContextCart,
  onOpenBranchPanel,
  onToggleProblems,
  onJumpLine,
  onToggleTabSize,
  onToggleWrap,
  onToggleLineEnding,
  onOpenSettings,
  onRemovePill,
  onClearPills,
}: Props): JSX.Element {
  const [pillsOpen, setPillsOpen] = useState(false);
  const [liveCursor, setLiveCursor] = useState<EditorCursorState>(currentCursorState);

  useEffect(() => {
    const handler = (s: EditorCursorState) => setLiveCursor(s);
    cursorListeners.add(handler);
    return () => {
      cursorListeners.delete(handler);
    };
  }, []);

  const displayLine = cursorLine ?? liveCursor.line;
  const displayCol = cursorCol ?? liveCursor.col;
  const displaySelChars = selectionChars ?? liveCursor.selectionChars;
  const displaySelCount = selectionCount ?? liveCursor.selectionCount;

  useEffect(() => {
    if (!pillsOpen) return;
    const close = () => setPillsOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setPillsOpen(false);
      }
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [pillsOpen]);

  return (
    <footer class="status-bar" style={{ position: 'relative' }}>
      <div class="status-group">
        {activeRepo ? (
          <span
            class="status-btn"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            data-tip="点击打开 Git 更改与分支/Worktree 管理面板 (⌘⇧G)"
            onClick={() => onOpenBranchPanel?.()}
          >
            <span class="repo-dot" style={{ background: activeRepo.color }} />
            <GitBranchIcon size={11} />
            <strong>{activeRepo.name}</strong>
            <span>({activeRepo.branch})</span>
            {(activeRepo.ahead > 0 || activeRepo.behind > 0) && (
              <span style={{ color: 'var(--accent)' }}>
                {activeRepo.ahead > 0 ? `↑${activeRepo.ahead}` : ''}
                {activeRepo.behind > 0 ? `↓${activeRepo.behind}` : ''}
              </span>
            )}
          </span>
        ) : (
          <span>{totalRepos > 0 ? `${totalRepos} repos` : 'AGY Studio'}</span>
        )}
        {onToggleProblems && (
          <span
            class="status-btn"
            onClick={onToggleProblems}
            data-tip={`打开/切换问题面板 (${fmtShortcut('Mod+Shift+M')})`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              color: errorCount > 0 ? 'var(--danger)' : warningCount > 0 ? 'var(--warning)' : 'var(--text-secondary)',
            }}
          >
            <span>⊗ {errorCount}</span>
            <span>⚠ {warningCount}</span>
          </span>
        )}
        <span
          class={`status-btn ${contextPills.length > 0 ? 'active-pill' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            if (onOpenContextCart) onOpenContextCart();
            else setPillsOpen((v) => !v);
          }}
          data-tip="打开智能上下文装配篮（打包代码片段 + Diff + Problems + 终端报错发给 Antigravity）"
        >
          📎 {contextPills.length > 0 ? `${contextPills.length} 上下文` : '上下文篮'}
        </span>
        {pinnedScripts.slice(0, 4).map((sc) => (
          <span key={`${sc.cwd}:${sc.source}:${sc.name}`} class="status-pinned-script">
            <button
              type="button"
              class="status-pinned-run"
              data-tip={`一键运行置顶任务：${sc.command}`}
              onClick={() => onRunPinnedScript?.(sc)}
            >
              ▶ {sc.name}
            </button>
            {onUnpinScript && (
              <button
                type="button"
                class="status-pinned-unpin"
                data-tip="取消置顶"
                onClick={(e) => {
                  e.stopPropagation();
                  onUnpinScript(sc);
                }}
              >
                ×
              </button>
            )}
          </span>
        ))}
        {pillsOpen && contextPills.length > 0 && (() => {
          const totalChars = contextPills.reduce((s, p) => s + p.text.length, 0);
          const totalTok = Math.max(1, Math.round(totalChars / 3.5));
          return (
            <div
              class="context-menu"
              style={{ position: 'absolute', left: '12px', bottom: '24px', minWidth: '280px', maxWidth: '380px', zIndex: 999 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ padding: '4px 10px', fontSize: '11px', color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                <span>已附加 {contextPills.length} 项上下文</span>
                <span>约 {totalChars} 字符 · ~{totalTok} tok</span>
              </div>
              <div class="context-menu-sep" />
              {contextPills.map((p) => {
                const lineCnt = p.text ? p.text.split('\n').length : 0;
                const estTok = Math.max(1, Math.round(p.text.length / 3.5));
                return (
                  <div key={p.label} class="context-menu-item" style={{ justifyContent: 'space-between', gap: '8px' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }} title={p.label}>
                      {p.label}
                    </span>
                    <span style={{ fontSize: '10px', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                      {lineCnt}行 · ~{estTok}t
                    </span>
                    <button class="tab-icon-btn" onClick={() => onRemovePill?.(p.label)}><XIcon size={10} /></button>
                  </div>
                );
              })}
              <div class="context-menu-sep" />
              <button class="context-menu-item danger" onClick={() => { onClearPills?.(); setPillsOpen(false); }}>清空全部引用</button>
            </div>
          );
        })()}
      </div>

      <div class="status-group">
        {language && <span class="status-secondary" style={{ textTransform: 'uppercase' }}>{language}</span>}
        <span class="status-btn" onClick={onJumpLine} data-tip={`点击跳行 (${fmtShortcut('Ctrl+G')})`}>
          Ln {displayLine}, Col {displayCol}
          {displaySelChars > 0 ? ` (${displaySelChars} 选中)` : ''}
          {displaySelCount > 1 ? ` · ${displaySelCount} 光标` : ''}
        </span>
        {onToggleLineEnding && (
          <span class="status-btn status-secondary" onClick={onToggleLineEnding} data-tip="切换换行符 LF / CRLF">
            {lineEnding}
          </span>
        )}
        <span
          class="status-btn status-secondary"
          onClick={onToggleTabSize}
          data-tip={editorConfigIndent ? '当前缩进由 .editorconfig 指定（点击可切换 2 / 4 空格）' : '切换缩进 2 / 4 空格'}
        >
          Spaces: {tabSize}{editorConfigIndent ? ' · .ec' : ''}
        </span>
        <span class="status-btn status-secondary" onClick={onToggleWrap} data-tip="切换自动换行">
          {wordWrap ? 'Wrap: On' : 'Wrap: Off'}
        </span>
        {lspStatus?.active && (
          <span
            class="status-btn lsp-badge"
            onClick={onOpenSettings}
            data-tip={`LSP 语言服务已激活 (${lspStatus.langGroup || 'active'})，点击打开设置`}
          >
            LSP
          </span>
        )}
        <span
          style={{ color: connected ? 'var(--success)' : 'var(--warning)' }}
          data-tip={connected ? 'MCP App 原生连接' : '独立预览模式'}
        >
          ● {connected ? 'MCP' : 'Preview'}
        </span>
      </div>
    </footer>
  );
}
