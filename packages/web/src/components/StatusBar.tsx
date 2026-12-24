import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { RepoInfo } from '@shared/types';
import { GitBranchIcon, XIcon } from './Icons';

interface Props {
  activeRepo?: RepoInfo;
  totalRepos: number;
  cursorLine: number;
  cursorCol: number;
  selectionChars?: number;
  selectionCount?: number;
  lineEnding?: 'LF' | 'CRLF';
  language: string;
  connected: boolean;
  lspStatus?: { active: boolean; langGroup?: string };
  tabSize?: number;
  wordWrap?: boolean;
  contextPills?: Array<{ label: string; text: string }>;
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
  selectionChars = 0,
  selectionCount = 1,
  lineEnding = 'LF',
  language,
  connected,
  lspStatus,
  tabSize = 2,
  wordWrap = false,
  contextPills = [],
  onJumpLine,
  onToggleTabSize,
  onToggleWrap,
  onToggleLineEnding,
  onOpenSettings,
  onRemovePill,
  onClearPills,
}: Props): JSX.Element {
  const [pillsOpen, setPillsOpen] = useState(false);

  useEffect(() => {
    if (!pillsOpen) return;
    const close = () => setPillsOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPillsOpen(false);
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
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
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
        {contextPills.length > 0 && (
          <span
            class="status-btn"
            onClick={(e) => {
              e.stopPropagation();
              setPillsOpen((v) => !v);
            }}
            data-tip="查看或管理已附加的 AI 引用上下文"
          >
            📎 {contextPills.length} 引用
          </span>
        )}
        {pillsOpen && contextPills.length > 0 && (
          <div
            class="context-menu"
            style={{ position: 'absolute', left: '12px', bottom: '24px', minWidth: '230px', zIndex: 999 }}
            onClick={(e) => e.stopPropagation()}
          >
            {contextPills.map((p) => (
              <div key={p.label} class="context-menu-item" style={{ justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.label}</span>
                <button class="tab-icon-btn" onClick={() => onRemovePill?.(p.label)}><XIcon size={10} /></button>
              </div>
            ))}
            <div class="context-menu-sep" />
            <button class="context-menu-item danger" onClick={() => { onClearPills?.(); setPillsOpen(false); }}>清空全部引用</button>
          </div>
        )}
      </div>

      <div class="status-group">
        {language && <span class="status-secondary" style={{ textTransform: 'uppercase' }}>{language}</span>}
        <span class="status-btn" onClick={onJumpLine} data-tip="点击跳行 (⌃G)">
          Ln {cursorLine}, Col {cursorCol}
          {selectionChars > 0 ? ` (${selectionChars} 选中)` : ''}
          {selectionCount > 1 ? ` · ${selectionCount} 光标` : ''}
        </span>
        {onToggleLineEnding && (
          <span class="status-btn status-secondary" onClick={onToggleLineEnding} data-tip="切换换行符 LF / CRLF">
            {lineEnding}
          </span>
        )}
        <span class="status-btn status-secondary" onClick={onToggleTabSize} data-tip="切换缩进 2 / 4 空格">
          Spaces: {tabSize}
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
