import { useEffect, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import type {
  DefinitionLocation,
  Locale,
  LspCallHierarchyResult,
  LspCodeActionItem,
} from '@shared/types';
import { bridge, isImeComposing } from '../api';
import { EyeIcon, SparklesIcon, TreeViewIcon, XIcon } from './Icons';

// =========================================================================
// 1. Quick Fix / Code Actions Popover (⌘.)
// =========================================================================

interface QuickFixMenuProps {
  locale: Locale;
  x: number;
  y: number;
  loading: boolean;
  actions: LspCodeActionItem[];
  onApply: (action: LspCodeActionItem) => void;
  onClose: () => void;
}

export function QuickFixMenu({
  locale,
  x,
  y,
  loading,
  actions,
  onApply,
  onClose,
}: QuickFixMenuProps): JSX.Element {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const zh = locale === 'zh-CN';

  useEffect(() => {
    setSelectedIdx(0);
  }, [actions]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowDown' && actions.length > 0) {
        e.preventDefault();
        setSelectedIdx((i) => (i + 1) % actions.length);
      } else if (e.key === 'ArrowUp' && actions.length > 0) {
        e.preventDefault();
        setSelectedIdx((i) => (i - 1 + actions.length) % actions.length);
      } else if (e.key === 'Enter' && actions.length > 0) {
        e.preventDefault();
        const target = actions[selectedIdx] ?? actions[0];
        if (target) onApply(target);
      }
    };
    const onClick = () => onClose();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('click', onClick);
    };
  }, [actions, selectedIdx, onApply, onClose]);

  const vw = typeof window !== 'undefined' ? window.innerWidth : 960;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  const left = Math.max(8, Math.min(x, vw - 340));
  const top = Math.max(36, Math.min(y, vh - 260));

  const kindTag = (kind?: string): string => {
    if (!kind) return 'FIX';
    if (kind.startsWith('quickfix')) return 'FIX';
    if (kind.includes('organizeImports')) return 'IMP';
    if (kind.startsWith('refactor')) return 'REF';
    if (kind.startsWith('source')) return 'SRC';
    return 'ACT';
  };

  return createPortal(
    <div
      class="lsp-quickfix-menu"
      style={{ left: `${left}px`, top: `${top}px` }}
      onClick={(e) => e.stopPropagation()}
    >
      <div class="lsp-qf-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><SparklesIcon size={12} /> {zh ? '快速修复与代码操作 (⌘.)' : 'Quick Fix & Code Actions'}</span>
        <button type="button" class="tab-icon-btn" onClick={onClose}>
          <XIcon size={11} />
        </button>
      </div>
      {loading ? (
        <div class="lsp-qf-empty">{zh ? '正在查询语言服务器建议...' : 'Fetching code actions...'}</div>
      ) : actions.length === 0 ? (
        <div class="lsp-qf-empty">{zh ? '当前位置暂无可用的快速修复或自动导入' : 'No code actions available here'}</div>
      ) : (
        <div class="lsp-qf-list">
          {actions.map((act, idx) => (
            <button
              key={act.id}
              type="button"
              class={`lsp-qf-item ${idx === selectedIdx ? 'selected' : ''}`}
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={() => onApply(act)}
            >
              <span class={`lsp-qf-badge ${act.isPreferred ? 'preferred' : ''}`}>{kindTag(act.kind)}</span>
              <span class="lsp-qf-title">{act.title}</span>
              {act.isPreferred && <span class="lsp-qf-star" title="首选推荐">★</span>}
            </button>
          ))}
        </div>
      )}
    </div>,
    document.body,
  );
}

// =========================================================================
// 2. Inline Peek Definition / References Drawer (⌥F12)
// =========================================================================

interface InlinePeekDrawerProps {
  locale: Locale;
  title: string;
  locations: DefinitionLocation[];
  onJumpToFile: (loc: DefinitionLocation) => void;
  onClose: () => void;
}

export function InlinePeekDrawer({
  locale,
  title,
  locations,
  onJumpToFile,
  onClose,
}: InlinePeekDrawerProps): JSX.Element {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [snippetLines, setSnippetLines] = useState<Array<{ line: number; text: string }>>([]);
  const [loadingSnippet, setLoadingSnippet] = useState(false);
  const zh = locale === 'zh-CN';
  const active = locations[selectedIdx] ?? locations[0];

  useEffect(() => {
    setSelectedIdx(0);
  }, [locations]);

  useEffect(() => {
    if (!active) {
      setSnippetLines([]);
      return;
    }
    if (active.contextLines && active.contextLines.length >= 5) {
      setSnippetLines(active.contextLines);
    }
    let cancelled = false;
    setLoadingSnippet(true);
    void bridge
      .callTool<{ file?: { content?: string } }>('agy_fs_read_file', { absPath: active.absPath })
      .then((res) => {
        if (cancelled) return;
        const text = res.file?.content;
        if (typeof text === 'string') {
          const all = text.split(/\r?\n/);
          const start = Math.max(1, active.line - 8);
          const end = Math.min(all.length, active.line + 14);
          const out: Array<{ line: number; text: string }> = [];
          for (let ln = start; ln <= end; ln++) {
            out.push({ line: ln, text: all[ln - 1] ?? '' });
          }
          setSnippetLines(out);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingSnippet(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active?.absPath, active?.line]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowDown' && locations.length > 1) {
        e.preventDefault();
        setSelectedIdx((i) => (i + 1) % locations.length);
      } else if (e.key === 'ArrowUp' && locations.length > 1) {
        e.preventDefault();
        setSelectedIdx((i) => (i - 1 + locations.length) % locations.length);
      } else if (e.key === 'Enter' && active) {
        e.preventDefault();
        onJumpToFile(active);
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [locations, active, onJumpToFile, onClose]);

  return (
    <div class="inline-peek-drawer" onClick={(e) => e.stopPropagation()}>
      <div class="inline-peek-header">
        <span class="inline-peek-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <EyeIcon size={12} /> {title} · {locations.length} {zh ? '处位置' : 'locations'}
        </span>
        {active && (
          <span class="inline-peek-path" title={active.absPath}>
            {active.relPath}:{active.line}
          </span>
        )}
        <div class="inline-peek-actions">
          {active && (
            <button
              type="button"
              class="btn-secondary"
              style={{ height: '20px', fontSize: '10.5px', padding: '0 7px' }}
              onClick={() => {
                onJumpToFile(active);
                onClose();
              }}
            >
              {zh ? '在标签中打开 ↵' : 'Open File ↵'}
            </button>
          )}
          <button type="button" class="tab-icon-btn" data-tip="Esc" onClick={onClose}>
            <XIcon size={12} />
          </button>
        </div>
      </div>

      <div class="inline-peek-body">
        <div class="inline-peek-code">
          {loadingSnippet && snippetLines.length === 0 ? (
            <div class="lsp-qf-empty">{zh ? '加载代码预览...' : 'Loading preview...'}</div>
          ) : (
            snippetLines.map((cl) => (
              <div
                key={cl.line}
                class={`inline-peek-line ${active && cl.line === active.line ? 'target' : ''}`}
                onDblClick={() => {
                  if (active) {
                    onJumpToFile({ ...active, line: cl.line });
                    onClose();
                  }
                }}
              >
                <span class="inline-peek-ln">{cl.line}</span>
                <span class="inline-peek-text">{cl.text || ' '}</span>
              </div>
            ))
          )}
        </div>
        {locations.length > 1 && (
          <div class="inline-peek-sidebar">
            {locations.map((loc, idx) => (
              <button
                key={`${loc.absPath}:${loc.line}:${idx}`}
                type="button"
                class={`inline-peek-loc ${idx === selectedIdx ? 'selected' : ''}`}
                onClick={() => setSelectedIdx(idx)}
                onDblClick={() => {
                  onJumpToFile(loc);
                  onClose();
                }}
              >
                <span class="inline-peek-loc-file">{loc.relPath.split('/').pop()}:{loc.line}</span>
                <span class="inline-peek-loc-prev">{loc.preview}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// =========================================================================
// 3. Call Hierarchy Modal (Incoming / Outgoing Calls)
// =========================================================================

interface CallHierarchyModalProps {
  locale: Locale;
  loading: boolean;
  data: LspCallHierarchyResult | null;
  onSwitchDirection: (dir: 'incoming' | 'outgoing') => void;
  onJump: (absPath: string, line: number, col: number) => void;
  onClose: () => void;
}

export function CallHierarchyModal({
  locale,
  loading,
  data,
  onSwitchDirection,
  onJump,
  onClose,
}: CallHierarchyModalProps): JSX.Element {
  const zh = locale === 'zh-CN';
  const dir = data?.direction ?? 'incoming';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-box call-hierarchy-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><TreeViewIcon size={13} /> {zh ? '调用层级 (Call Hierarchy)' : 'Call Hierarchy'}</span>
            {data?.root?.name && <span class="kbd">{data.root.name}</span>}
          </div>
          <button type="button" class="icon-btn" onClick={onClose}>
            <XIcon size={13} />
          </button>
        </div>

        <div class="ch-tabs">
          <button
            type="button"
            class={`ch-tab-btn ${dir === 'incoming' ? 'active' : ''}`}
            onClick={() => onSwitchDirection('incoming')}
          >
            ← {zh ? '谁调用了我 (Incoming)' : 'Incoming Calls'}
          </button>
          <button
            type="button"
            class={`ch-tab-btn ${dir === 'outgoing' ? 'active' : ''}`}
            onClick={() => onSwitchDirection('outgoing')}
          >
            → {zh ? '我调用了谁 (Outgoing)' : 'Outgoing Calls'}
          </button>
        </div>

        <div class="ch-body">
          {loading ? (
            <div class="lsp-qf-empty">{zh ? '正在分析 LSP 调用链...' : 'Analyzing call hierarchy...'}</div>
          ) : !data || !data.lspActive ? (
            <div class="lsp-qf-empty">
              {zh ? '当前文件语言服务器未就绪，无法解析调用层级。' : 'LSP server unavailable for call hierarchy.'}
            </div>
          ) : data.items.length === 0 ? (
            <div class="lsp-qf-empty">
              {dir === 'incoming'
                ? zh ? '未找到调用当前符号的上游函数' : 'No incoming callers found'
                : zh ? '当前函数内未发现下游符号调用' : 'No outgoing calls found'}
            </div>
          ) : (
            data.items.map((item, idx) => (
              <div key={`${item.absPath}:${item.line}:${idx}`} class="ch-entry">
                <button
                  type="button"
                  class="ch-entry-main"
                  onClick={() => {
                    onJump(item.absPath, item.line, item.col);
                    onClose();
                  }}
                >
                  <span class="kbd" style={{ fontSize: '9px' }}>{item.kind}</span>
                  <strong class="ch-entry-name">{item.name}</strong>
                  <span class="ch-entry-path">{item.relPath}:{item.line}</span>
                </button>
                {item.callSites.length > 0 && (
                  <div class="ch-sites">
                    {item.callSites.map((cs, sIdx) => (
                      <button
                        key={`${cs.line}:${cs.col}:${sIdx}`}
                        type="button"
                        class="ch-site-row"
                        onClick={() => {
                          onJump(dir === 'incoming' ? item.absPath : (data.root?.absPath || item.absPath), cs.line, cs.col);
                          onClose();
                        }}
                      >
                        <span class="ch-site-ln">L{cs.line}</span>
                        <span class="ch-site-code">{cs.preview || item.preview}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
