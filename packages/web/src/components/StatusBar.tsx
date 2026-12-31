import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { AgentActivityItem, ProjectScriptItem, RepoInfo } from '@shared/types';
import { fmtShortcut } from '../utils/platform';
import { CONTEXT_WINDOW_TOKENS, computeTokenBudget, estimateTokens, formatBudgetLabel, formatTokenCount } from '../utils/tokenEstimate';
import { ChevronIcon, GitBranchIcon, ListIcon, SparklesIcon, XIcon } from './Icons';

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
  autoSave?: boolean;
  contextPills?: Array<{ label: string; text: string }>;
  pinnedScripts?: ProjectScriptItem[];
  focusSyncEnabled?: boolean;
  focusFileLabel?: string | null;
  aiTrailItems?: AgentActivityItem[];
  onToggleFocusSync?: () => void;
  onOpenAiTrailItem?: (item: AgentActivityItem) => void;
  onRunPinnedScript?: (sc: ProjectScriptItem) => void;
  onUnpinScript?: (sc: ProjectScriptItem) => void;
  onOpenContextCart?: () => void;
  onOpenBranchPanel?: () => void;
  onToggleProblems?: () => void;
  onJumpLine?: () => void;
  onToggleTabSize?: () => void;
  onToggleWrap?: () => void;
  onToggleLineEnding?: () => void;
  onToggleAutoSave?: () => void;
  onOpenSettings?: () => void;
  onRemovePill?: (label: string) => void;
  onClearPills?: () => void;
}

function shortLangCode(lang: string): string {
  const l = (lang || '').toLowerCase();
  if (!l || l === 'plaintext' || l === 'text') return 'TXT';
  if (l === 'typescript') return 'TS';
  if (l === 'javascript') return 'JS';
  if (l === 'markdown') return 'MD';
  if (l === 'python') return 'PY';
  if (l === 'json') return 'JSON';
  if (l === 'html') return 'HTML';
  if (l === 'css' || l === 'scss' || l === 'less') return l.toUpperCase();
  if (l === 'vue') return 'VUE';
  if (l === 'yaml' || l === 'yml') return 'YAML';
  if (l === 'shell' || l === 'bash') return 'SH';
  return l.slice(0, 4).toUpperCase();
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
  autoSave = false,
  contextPills = [],
  pinnedScripts = [],
  focusSyncEnabled = true,
  focusFileLabel = null,
  aiTrailItems = [],
  onToggleFocusSync,
  onOpenAiTrailItem,
  onRunPinnedScript,
  onUnpinScript,
  onOpenContextCart,
  onOpenBranchPanel,
  onToggleProblems,
  onJumpLine,
  onToggleTabSize,
  onToggleWrap,
  onToggleLineEnding,
  onToggleAutoSave,
  onOpenSettings,
  onRemovePill,
  onClearPills,
}: Props): JSX.Element {
  const [pillsOpen, setPillsOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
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
    if (!pillsOpen && !metaOpen) return;
    const close = () => {
      setPillsOpen(false);
      setMetaOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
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
  }, [pillsOpen, metaOpen]);

  return (
    <footer class="status-bar" style={{ position: 'relative' }}>
      <div class="status-group status-left">
        {activeRepo ? (
          <span
            class="status-btn status-repo-btn"
            data-tip="点击打开 Git 更改与分支/Worktree 管理面板 (⌘⇧G)"
            onClick={() => onOpenBranchPanel?.()}
          >
            <span class="repo-dot" style={{ background: activeRepo.color }} />
            <GitBranchIcon size={11} />
            <strong class="status-repo-name">{activeRepo.name}</strong>
            <span class="status-repo-branch">({activeRepo.branch})</span>
            {(activeRepo.ahead > 0 || activeRepo.behind > 0) && (
              <span style={{ color: 'var(--accent)' }}>
                {activeRepo.ahead > 0 ? `↑${activeRepo.ahead}` : ''}
                {activeRepo.behind > 0 ? `↓${activeRepo.behind}` : ''}
              </span>
            )}
          </span>
        ) : (
          <span class="status-muted-text">{totalRepos > 0 ? `${totalRepos} repos` : 'AGY Studio'}</span>
        )}
        {onToggleProblems && (
          <span
            class="status-btn status-problems-btn"
            onClick={onToggleProblems}
            data-tip={`打开/切换问题面板 (${fmtShortcut('Mod+Shift+M')})`}
            style={{
              color: errorCount > 0 ? 'var(--danger)' : warningCount > 0 ? 'var(--warning)' : 'var(--text-secondary)',
            }}
          >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
              <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.5" />
              <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
            <span>{errorCount}</span>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0, marginLeft: '2px' }}>
              <path d="M8 2.2L14 13H2L8 2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
              <path d="M8 6.2v3.2M8 11.2v.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
            <span>{warningCount}</span>
          </span>
        )}
        {(() => {
          const cartTokens = contextPills.reduce((s, p) => s + estimateTokens(p.text), 0);
          const budget = computeTokenBudget(cartTokens, CONTEXT_WINDOW_TOKENS);
          const tip = contextPills.length > 0
            ? `上下文篮：${formatBudgetLabel(cartTokens, CONTEXT_WINDOW_TOKENS, true)}（占比 ${budget.pct.toFixed(1)}%）· 点击打开装配篮`
            : '打开智能上下文装配篮（打包代码片段 + Diff + Problems + 终端报错发给 Antigravity）';
          return (
            <span
              class={`status-btn status-cart-btn ${contextPills.length > 0 ? 'active-pill' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                setMetaOpen(false);
                if (onOpenContextCart) onOpenContextCart();
                else setPillsOpen((v) => !v);
              }}
              data-tip={tip}
            >
              <ListIcon size={11} />
              <span>
                {contextPills.length > 0
                  ? `${contextPills.length} 上下文 · ${formatTokenCount(cartTokens)}`
                  : '上下文篮'}
              </span>
              {contextPills.length > 0 && (
                <span class="status-cart-budget-track" aria-hidden="true">
                  <span
                    class={`status-cart-budget-fill ${budget.warning ? 'warn' : ''}`}
                    style={{ width: `${Math.min(100, Math.max(budget.pct, 4))}%` }}
                  />
                </span>
              )}
            </span>
          );
        })()}
        {onToggleFocusSync && (
          <button
            type="button"
            class={`status-btn status-focus-sync ${focusSyncEnabled ? 'active' : ''}`}
            onClick={onToggleFocusSync}
            data-tip={
              focusSyncEnabled
                ? `人机焦点同步已开启（Antigravity 可直接感知你正在看的文件与选区${focusFileLabel ? `: ${focusFileLabel}` : ''}），点击暂停`
                : '人机焦点同步已暂停，点击开启'
            }
          >
            <span class={`status-focus-dot ${focusSyncEnabled ? 'on' : ''}`} />
            <span class="status-focus-label">
              {focusSyncEnabled ? (focusFileLabel ? `同步 · ${focusFileLabel}` : '焦点同步') : '同步暂停'}
            </span>
          </button>
        )}
        {(() => {
          const cutoff = Date.now() - 10 * 60 * 1000;
          const seen = new Set<string>();
          const recent: AgentActivityItem[] = [];
          for (const it of aiTrailItems) {
            if (!it.absPath || !it.ts || it.ts < cutoff) continue;
            if (seen.has(it.absPath)) continue;
            seen.add(it.absPath);
            recent.push(it);
            if (recent.length >= 4) break;
          }
          if (recent.length === 0) return null;
          const ordered = recent.reverse();
          return (
            <span class="status-ai-trail" data-tip="AI 最近 10 分钟阅读与修改轨迹（点击任意节点直跳文件）">
              <SparklesIcon size={10} />
              {ordered.map((it, idx) => {
                const name = it.absPath.split(/[\\/]/).pop() || it.absPath;
                const verb = it.action === 'read' ? '读' : it.action === 'create' ? '新' : '改';
                return (
                  <span key={`${it.absPath}:${it.ts}`} class={`status-trail-step ${idx < ordered.length - 2 ? 'trail-extra' : ''}`}>
                    {idx > 0 && <span class="status-trail-arrow">→</span>}
                    <button
                      type="button"
                      class={`status-trail-link ${it.action !== 'read' ? 'edited' : ''}`}
                      onClick={() => onOpenAiTrailItem?.(it)}
                      data-tip={`${verb}: ${it.absPath}`}
                    >
                      {name}({verb})
                    </button>
                  </span>
                );
              })}
            </span>
          );
        })()}
        {pinnedScripts.slice(0, 4).map((sc) => (
          <span key={`${sc.cwd}:${sc.source}:${sc.name}`} class="status-pinned-script">
            <button
              type="button"
              class="status-pinned-run"
              data-tip={`一键运行置顶任务：${sc.command}`}
              onClick={() => onRunPinnedScript?.(sc)}
            >
              <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor" style={{ flexShrink: 0 }}>
                <path d="M3 2.2L10 6 3 9.8V2.2Z" />
              </svg>
              <span>{sc.name}</span>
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
                <XIcon size={9} />
              </button>
            )}
          </span>
        ))}
      </div>

      <div class="status-group status-right">
        {/* Wide screen metadata (>= 880px) */}
        {language && <span class="status-wide-meta" style={{ textTransform: 'uppercase' }}>{language}</span>}
        <span
          class="status-btn status-wide-meta"
          onClick={onJumpLine}
          data-tip={`点击跳行 (${fmtShortcut('Ctrl+G')})`}
        >
          Ln {displayLine}, Col {displayCol}
          {displaySelChars > 0 ? ` (${displaySelChars})` : ''}
          {displaySelCount > 1 ? ` · ${displaySelCount} 光标` : ''}
        </span>
        {onToggleLineEnding && (
          <span class="status-btn status-wide-meta" onClick={onToggleLineEnding} data-tip="切换换行符 LF / CRLF">
            {lineEnding}
          </span>
        )}
        <span
          class="status-btn status-wide-meta"
          onClick={onToggleTabSize}
          data-tip={editorConfigIndent ? '当前缩进由 .editorconfig 指定（点击可切换 2 / 4 空格）' : '切换缩进 2 / 4 空格'}
        >
          Spaces: {tabSize}{editorConfigIndent ? ' · .ec' : ''}
        </span>
        <span class="status-btn status-wide-meta" onClick={onToggleWrap} data-tip="切换自动换行">
          {wordWrap ? 'Wrap: On' : 'Wrap: Off'}
        </span>

        {/* Narrow screen (< 880px) collapsed cursor & metadata popover trigger */}
        <button
          type="button"
          class={`status-btn status-compact-meta-btn ${metaOpen ? 'active-pill' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            setPillsOpen(false);
            setMetaOpen((v) => !v);
          }}
          data-tip="编辑器状态与快捷切换（跳行 / 缩进 / 换行符 / 自动换行 / 自动保存）"
        >
          <span>
            Ln {displayLine}:{displayCol}
            {language ? ` · ${shortLangCode(language)}` : ''}
          </span>
          <span class="status-compact-caret">
            <ChevronIcon open={metaOpen} size={9} />
          </span>
        </button>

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
          class="status-mcp-indicator"
          style={{ color: connected ? 'var(--success)' : 'var(--warning)' }}
          data-tip={connected ? 'MCP App 原生连接' : '独立预览模式'}
        >
          <span class={connected ? 'status-mcp-dot ok' : 'status-mcp-dot'} style={{ background: connected ? 'var(--success)' : 'var(--warning)' }} />
          <span class="status-mcp-text">{connected ? 'MCP' : 'Preview'}</span>
        </span>
      </div>

      {pillsOpen && contextPills.length > 0 && (() => {
        const totalChars = contextPills.reduce((s, p) => s + p.text.length, 0);
        const totalTok = Math.max(1, Math.round(totalChars / 3.5));
        return (
          <div
            class="context-menu status-popover"
            style={{ position: 'absolute', left: '12px', bottom: '26px', minWidth: '280px', maxWidth: '380px', zIndex: 130 }}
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
                  <button type="button" class="tab-icon-btn" onClick={() => onRemovePill?.(p.label)}><XIcon size={10} /></button>
                </div>
              );
            })}
            <div class="context-menu-sep" />
            <button type="button" class="context-menu-item danger" onClick={() => { onClearPills?.(); setPillsOpen(false); }}>清空全部引用</button>
          </div>
        );
      })()}

      {metaOpen && (
        <div
          class="context-menu status-meta-popover"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            class="context-menu-item"
            style={{ justifyContent: 'space-between' }}
            onClick={() => {
              setMetaOpen(false);
              onJumpLine?.();
            }}
          >
            <span>跳到指定行 (Ln {displayLine}, Col {displayCol})</span>
            <span class="kbd">{fmtShortcut('Ctrl+G')}</span>
          </button>
          <div class="context-menu-sep" />
          <button
            type="button"
            class="context-menu-item"
            style={{ justifyContent: 'space-between' }}
            onClick={() => onToggleTabSize?.()}
          >
            <span>缩进空格</span>
            <span style={{ color: 'var(--text-secondary)' }}>Spaces: {tabSize}{editorConfigIndent ? ' (.ec)' : ''}</span>
          </button>
          {onToggleLineEnding && (
            <button
              type="button"
              class="context-menu-item"
              style={{ justifyContent: 'space-between' }}
              onClick={() => onToggleLineEnding()}
            >
              <span>行尾序列</span>
              <span style={{ color: 'var(--text-secondary)' }}>{lineEnding}</span>
            </button>
          )}
          <button
            type="button"
            class="context-menu-item"
            style={{ justifyContent: 'space-between' }}
            onClick={() => onToggleWrap?.()}
          >
            <span>自动换行 (Word Wrap)</span>
            <span style={{ color: wordWrap ? 'var(--accent)' : 'var(--text-muted)' }}>
              {wordWrap ? 'On' : 'Off'}
            </span>
          </button>
          {onToggleAutoSave && (
            <button
              type="button"
              class="context-menu-item"
              style={{ justifyContent: 'space-between' }}
              onClick={() => onToggleAutoSave()}
            >
              <span>自动保存 (Auto Save)</span>
              <span style={{ color: autoSave ? 'var(--accent)' : 'var(--text-muted)' }}>
                {autoSave ? 'On' : 'Off'}
              </span>
            </button>
          )}
          <div class="context-menu-sep" />
          <div class="status-meta-footer">
            <span>语言: {(language || 'plaintext').toUpperCase()}</span>
            <span style={{ color: connected ? 'var(--success)' : 'var(--warning)' }}>
              ● {connected ? 'MCP 已连接' : 'Preview'}
            </span>
          </div>
        </div>
      )}
    </footer>
  );
}
