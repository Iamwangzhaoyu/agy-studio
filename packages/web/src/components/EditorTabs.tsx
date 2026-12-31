import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import type { Locale, SplitDirection } from '@shared/types';
import { copyToClipboard } from '../api';
import { t } from '../i18n';
import { fmtShortcut } from '../utils/platform';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { DiffIcon, ExternalIcon, FileIcon, SearchNavIcon, SplitHIcon, SplitVIcon, XIcon } from './Icons';

export interface OpenEditorTab {
  key: string;
  kind: 'edit' | 'diff' | 'search-result' | 'external-file' | 'multibuffer' | 'web-preview';
  previewUrl?: string;
  absPath: string;
  relPath: string;
  fileName: string;
  repoPath?: string;
  repoName?: string;
  repoColor?: string;
  diffMode?: 'working' | 'staged' | 'branch';
  compareRef?: string;
  compareLeftPath?: string;
  commitHash?: string;
  smartFallback?: boolean;
  activityTs?: number;
  dirty?: boolean;
  pinned?: boolean;
  preview?: boolean;
  jumpLine?: number;
  jumpCol?: number;
  searchResultData?: { query: string; matches: import('@shared/types').SearchMatch[] };
  externalFile?: import('./UniversalPreview').ExternalFileData;
  multiBufferMode?: 'last-turn' | 'all-ai' | 'working';
}

interface Props {
  locale: Locale;
  pane: 'primary' | 'secondary';
  tabs: OpenEditorTab[];
  activeKey: string | null;
  activeCursorLine?: number;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onPromoteTab?: (key: string) => void;
  onReorderTabs?: (fromKey: string, toKey: string) => void;
  onCompareTabs?: (leftAbsPath: string, rightAbsPath: string) => void;
  onBatchClose?: (mode: 'others' | 'right' | 'saved' | 'all', key: string) => void;
  onTogglePin?: (key: string) => void;
  onReveal?: (absPath: string) => void;
  onSplitActive?: (direction: SplitDirection) => void;
  onClosePane?: () => void;
  onEmptyBarDoubleClick?: () => void;
  onToast?: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function buildDisambigMap(tabs: OpenEditorTab[]): Map<string, string> {
  const byName = new Map<string, OpenEditorTab[]>();
  for (const tab of tabs) {
    const arr = byName.get(tab.fileName) || [];
    arr.push(tab);
    byName.set(tab.fileName, arr);
  }
  const result = new Map<string, string>();
  for (const [, group] of byName.entries()) {
    if (group.length <= 1) continue;
    const maxParts = Math.max(...group.map((t) => t.relPath.split(/[\\/]/).length - 1));
    for (let depth = 1; depth <= Math.max(1, maxParts); depth++) {
      const labels = group.map((t) => {
        const segs = t.relPath.split(/[\\/]/).slice(0, -1);
        const tail = segs.slice(-depth).join('/');
        return `${t.repoName ? `${t.repoName}/` : ''}${tail}`;
      });
      if (new Set(labels).size === group.length || depth === maxParts) {
        group.forEach((t, i) => result.set(t.key, labels[i]));
        break;
      }
    }
  }
  return result;
}

export function EditorTabs({
  locale,
  pane,
  tabs,
  activeKey,
  activeCursorLine = 1,
  onSelect,
  onClose,
  onPromoteTab,
  onReorderTabs,
  onCompareTabs,
  onBatchClose,
  onTogglePin,
  onReveal,
  onSplitActive,
  onClosePane,
  onEmptyBarDoubleClick,
}: Props): JSX.Element {
  const barRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; tab: OpenEditorTab } | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [compareHoverKey, setCompareHoverKey] = useState<string | null>(null);
  const compareTimerRef = useRef<number | null>(null);
  const clearCompareHover = () => {
    if (compareTimerRef.current !== null) {
      window.clearTimeout(compareTimerRef.current);
      compareTimerRef.current = null;
    }
    setCompareHoverKey(null);
  };
  const disambigMap = buildDisambigMap(tabs);

  useEffect(() => {
    if (!activeKey || !barRef.current) return;
    const activeEl = barRef.current.querySelector('.editor-tab.active');
    if (activeEl && typeof (activeEl as HTMLElement).scrollIntoView === 'function') {
      (activeEl as HTMLElement).scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
  }, [activeKey, tabs.length]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  return (
    <div class="editor-tabs-bar-wrap">
      <div
        class="editor-tabs-bar"
        ref={barRef}
        onWheel={(e) => {
          const el = barRef.current;
          if (!el) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            el.scrollLeft += e.deltaY;
          }
        }}
        onDblClick={(e) => {
          if (e.target === e.currentTarget) {
            onEmptyBarDoubleClick?.();
          }
        }}
      >
        {tabs.map((tab) => {
          const active = tab.key === activeKey;
          const parentHint = disambigMap.get(tab.key) || '';
          const isDragOver = dragOverKey === tab.key;
          const isCompareHover = compareHoverKey === tab.key;

          return (
            <div
              key={tab.key}
              class={`editor-tab ${active ? 'active' : ''} ${tab.preview ? 'preview' : ''} ${tab.pinned ? 'pinned' : ''} ${isDragOver ? 'drag-over' : ''} ${isCompareHover ? 'compare-hover' : ''}`}
              draggable
              onDragStart={(e) => {
                setInternalDragActive(true);
                if (e.dataTransfer) {
                  e.dataTransfer.effectAllowed = 'copyMove';
                  const internal = { mime: AGY_DRAG_MIME, data: JSON.stringify({ source: 'tab', fromPane: pane, tab }) };
                  if (tab.absPath && tab.kind !== 'search-result' && tab.kind !== 'multibuffer' && tab.kind !== 'web-preview') {
                    setCrossWindowFileDrag(e.dataTransfer, [{ absPath: tab.absPath, label: tab.fileName }], internal);
                  } else {
                    e.dataTransfer.setData(internal.mime, internal.data);
                  }
                }
              }}
              onDragEnd={() => {
                setInternalDragActive(false);
                setDragOverKey(null);
                clearCompareHover();
              }}
              onDragOver={(e) => {
                if (!onReorderTabs || !e.dataTransfer?.types.includes(AGY_DRAG_MIME)) return;
                e.preventDefault();
                if (dragOverKey !== tab.key) {
                  setDragOverKey(tab.key);
                  clearCompareHover();
                  if (onCompareTabs && tab.kind === 'edit' && tab.absPath) {
                    const targetKey = tab.key;
                    compareTimerRef.current = window.setTimeout(() => {
                      setCompareHoverKey(targetKey);
                    }, 400);
                  }
                }
              }}
              onDragLeave={() => {
                if (dragOverKey === tab.key) {
                  setDragOverKey(null);
                  clearCompareHover();
                }
              }}
              onDrop={(e) => {
                const shouldCompare = compareHoverKey === tab.key;
                setDragOverKey(null);
                clearCompareHover();
                if (!onReorderTabs) return;
                const raw = e.dataTransfer?.getData(AGY_DRAG_MIME);
                if (!raw) return;
                try {
                  const data = JSON.parse(raw) as { source?: string; fromPane?: string; tab?: OpenEditorTab };
                  if (data.source === 'tab' && data.tab && data.tab.key !== tab.key) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (shouldCompare && onCompareTabs && data.tab.kind === 'edit' && tab.kind === 'edit' && data.tab.absPath && tab.absPath) {
                      onCompareTabs(data.tab.absPath, tab.absPath);
                      return;
                    }
                    if (data.fromPane === pane) {
                      onReorderTabs(data.tab.key, tab.key);
                    }
                  }
                } catch {
                  // ignore
                }
              }}
              data-tip={`${tab.absPath}${tab.kind === 'diff' ? ` (${tab.commitHash ? tab.commitHash.slice(0, 7) : tab.diffMode} Diff)` : ''}`}
              onClick={() => onSelect(tab.key)}
              onDblClick={() => {
                if (tab.preview) onPromoteTab?.(tab.key);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, tab });
              }}
              onMouseDown={(e) => {
                if (e.button === 1 && !tab.pinned) {
                  e.preventDefault();
                  onClose(tab.key);
                }
              }}
            >
              {tab.pinned && (
                <span class="tab-pin-icon" style={{ display: 'inline-flex', opacity: 0.85 }} data-tip="已固定">
                  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 2.5h5l-1 4.2 2.2 2.3H4.3l2.2-2.3-1-4.2Z"/><path d="M8 9v4.5"/></svg>
                </span>
              )}
              {tab.kind === 'external-file' && <span class="tab-ext-badge" data-tip="外部拖入文件"><ExternalIcon size={11} /></span>}
              {tab.kind === 'search-result' && <span class="tab-ext-badge" data-tip="搜索结果页"><SearchNavIcon size={11} /></span>}
              {tab.kind === 'multibuffer' && <span class="tab-ext-badge" data-tip="瀑布流聚合 Diff"><DiffIcon size={11} /></span>}
              {tab.repoColor && <span class="repo-dot" style={{ background: tab.repoColor }} />}
              {tab.kind !== 'search-result' && tab.kind !== 'multibuffer' && <FileIcon name={tab.fileName} size={14} />}
              <span class="editor-tab-label">{tab.fileName}</span>
              {tab.kind === 'diff' && (
                <span class="editor-tab-disambig">
                  ({tab.commitHash ? tab.commitHash.slice(0, 7) : tab.diffMode === 'branch' ? tab.compareRef || 'Diff' : 'Diff'})
                </span>
              )}
              {parentHint && !tab.pinned && <span class="editor-tab-disambig">{parentHint}</span>}
              {tab.dirty && <span class="project-tab-dot" data-tip={t(locale, 'unsaved')} />}
              <button
                class="tab-icon-btn"
                data-tip={`${t(locale, 'close')}标签 (${fmtShortcut('Mod+W')})`}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.key);
                }}
              >
                <XIcon size={11} />
              </button>
            </div>
          );
        })}
      </div>

      <div class="editor-tabs-actions">
        {onSplitActive && activeKey && (
          <>
            <button class="icon-btn" data-tip="横向分屏" onClick={() => onSplitActive('horizontal')}>
              <SplitHIcon size={13} />
            </button>
            <button class="icon-btn" data-tip="竖向分屏" onClick={() => onSplitActive('vertical')}>
              <SplitVIcon size={13} />
            </button>
          </>
        )}
        {pane === 'secondary' && onClosePane && (
          <button class="icon-btn" data-tip={t(locale, 'closeSplitPane')} onClick={onClosePane}>
            <XIcon size={12} />
          </button>
        )}
      </div>

      {menu &&
        createPortal(
          <div
            class="context-menu"
            style={{
              left: `${Math.max(8, Math.min(menu.x, (window.innerWidth || 960) - 220))}px`,
              top: `${Math.max(8, Math.min(menu.y, (window.innerHeight || 720) - 315))}px`,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button class="context-menu-item" onClick={() => { onClose(menu.tab.key); setMenu(null); }}>{locale === 'zh-CN' ? '关闭' : 'Close'}</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('others', menu.tab.key); setMenu(null); }}>{locale === 'zh-CN' ? '关闭其他' : 'Close Others'}</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('right', menu.tab.key); setMenu(null); }}>{locale === 'zh-CN' ? '关闭右侧' : 'Close to the Right'}</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('saved', menu.tab.key); setMenu(null); }}>{locale === 'zh-CN' ? '关闭未修改标签' : 'Close Saved Tabs'}</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('all', menu.tab.key); setMenu(null); }}>{locale === 'zh-CN' ? '关闭全部' : 'Close All'}</button>
            <div class="context-menu-sep" />
            <button class="context-menu-item" onClick={() => { onTogglePin?.(menu.tab.key); setMenu(null); }}>{menu.tab.pinned ? (locale === 'zh-CN' ? '取消固定' : 'Unpin Tab') : (locale === 'zh-CN' ? '固定标签' : 'Pin Tab')}</button>
            {menu.tab.preview && onPromoteTab && (
              <button class="context-menu-item" onClick={() => { onPromoteTab(menu.tab.key); setMenu(null); }}>{locale === 'zh-CN' ? '保持打开（退出预览）' : 'Keep Open'}</button>
            )}
            {onSplitActive && (
              <>
                <button class="context-menu-item" onClick={() => { onSelect(menu.tab.key); onSplitActive('horizontal'); setMenu(null); }}>{locale === 'zh-CN' ? '向右分屏' : 'Split Right'}</button>
                <button class="context-menu-item" onClick={() => { onSelect(menu.tab.key); onSplitActive('vertical'); setMenu(null); }}>{locale === 'zh-CN' ? '向下分屏' : 'Split Down'}</button>
              </>
            )}
            <div class="context-menu-sep" />
            <button class="context-menu-item" onClick={() => { void copyToClipboard(menu.tab.relPath); setMenu(null); }}>{locale === 'zh-CN' ? '复制相对路径' : 'Copy Relative Path'}</button>
            <button class="context-menu-item" onClick={() => { const ln = menu.tab.key === activeKey ? activeCursorLine : (menu.tab.jumpLine || 1); void copyToClipboard(`${menu.tab.relPath}:${ln}`); setMenu(null); }}>{locale === 'zh-CN' ? '复制带行号路径' : 'Copy Path with Line'} ({menu.tab.key === activeKey ? activeCursorLine : (menu.tab.jumpLine || 1)})</button>
            <button class="context-menu-item" onClick={() => { void copyToClipboard(menu.tab.absPath); setMenu(null); }}>{locale === 'zh-CN' ? '复制绝对路径' : 'Copy Full Path'}</button>
            {menu.tab.kind !== 'external-file' && menu.tab.kind !== 'search-result' && menu.tab.kind !== 'multibuffer' && (
              <button class="context-menu-item" onClick={() => { onReveal?.(menu.tab.absPath); setMenu(null); }}>{locale === 'zh-CN' ? '在文件树中定位' : 'Reveal in Explorer'}</button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
