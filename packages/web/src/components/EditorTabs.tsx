import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import type { Locale, SplitDirection } from '@shared/types';
import { copyToClipboard } from '../api';
import { t } from '../i18n';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { FileIcon, SplitHIcon, SplitVIcon, XIcon } from './Icons';

export interface OpenEditorTab {
  key: string;
  kind: 'edit' | 'diff';
  absPath: string;
  relPath: string;
  fileName: string;
  repoPath?: string;
  repoName?: string;
  repoColor?: string;
  diffMode?: 'working' | 'staged' | 'branch';
  compareRef?: string;
  dirty?: boolean;
  pinned?: boolean;
  jumpLine?: number;
}

interface Props {
  locale: Locale;
  pane: 'primary' | 'secondary';
  tabs: OpenEditorTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onBatchClose?: (mode: 'others' | 'right' | 'saved' | 'all', key: string) => void;
  onTogglePin?: (key: string) => void;
  onReveal?: (absPath: string) => void;
  onSplitActive?: (direction: SplitDirection) => void;
  onClosePane?: () => void;
}

export function EditorTabs({
  locale,
  pane,
  tabs,
  activeKey,
  onSelect,
  onClose,
  onBatchClose,
  onTogglePin,
  onReveal,
  onSplitActive,
  onClosePane,
}: Props): JSX.Element {
  const barRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; tab: OpenEditorTab } | null>(null);
  const nameCounts = new Map<string, number>();
  for (const tab of tabs) {
    nameCounts.set(tab.fileName, (nameCounts.get(tab.fileName) || 0) + 1);
  }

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
      <div class="editor-tabs-bar" ref={barRef}>
        {tabs.map((tab) => {
          const active = tab.key === activeKey;
          const dup = (nameCounts.get(tab.fileName) || 0) > 1;
          const parentHint = dup
            ? `${tab.repoName ? `${tab.repoName}/` : ''}${tab.relPath.split('/').slice(-2, -1)[0] || ''}`
            : '';

          return (
            <div
              key={tab.key}
              class={`editor-tab ${active ? 'active' : ''}`}
              draggable
              onDragStart={(e) => {
                setInternalDragActive(true);
                if (e.dataTransfer) {
                  e.dataTransfer.effectAllowed = 'copyMove';
                  e.dataTransfer.setData(AGY_DRAG_MIME, JSON.stringify({ source: 'tab', fromPane: pane, tab }));
                }
              }}
              onDragEnd={() => setInternalDragActive(false)}
              data-tip={`${tab.absPath}${tab.kind === 'diff' ? ` (${tab.diffMode} Diff)` : ''}`}
              onClick={() => onSelect(tab.key)}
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
              {tab.pinned && <span style={{ fontSize: '10px', opacity: 0.7 }}>📌</span>}
              {tab.repoColor && <span class="repo-dot" style={{ background: tab.repoColor }} />}
              <FileIcon name={tab.fileName} size={14} />
              <span>{tab.fileName}</span>
              {tab.kind === 'diff' && (
                <span class="editor-tab-disambig">
                  ({tab.diffMode === 'branch' ? tab.compareRef || 'Diff' : 'Diff'})
                </span>
              )}
              {parentHint && <span class="editor-tab-disambig">{parentHint}</span>}
              {tab.dirty && <span class="project-tab-dot" data-tip={t(locale, 'unsaved')} />}
              <button
                class="tab-icon-btn"
                data-tip={`${t(locale, 'close')}标签 (⌘W)`}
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
              left: `${Math.min(menu.x, (window.innerWidth || 960) - 180)}px`,
              top: `${Math.min(menu.y, (window.innerHeight || 720) - 240)}px`,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button class="context-menu-item" onClick={() => { onClose(menu.tab.key); setMenu(null); }}>关闭</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('others', menu.tab.key); setMenu(null); }}>关闭其他</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('right', menu.tab.key); setMenu(null); }}>关闭右侧</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('saved', menu.tab.key); setMenu(null); }}>关闭已保存</button>
            <button class="context-menu-item" onClick={() => { onBatchClose?.('all', menu.tab.key); setMenu(null); }}>关闭全部</button>
            <div class="context-menu-sep" />
            <button class="context-menu-item" onClick={() => { onTogglePin?.(menu.tab.key); setMenu(null); }}>{menu.tab.pinned ? '取消固定' : '固定标签'}</button>
            <button class="context-menu-item" onClick={() => { void copyToClipboard(menu.tab.relPath); setMenu(null); }}>复制相对路径</button>
            <button class="context-menu-item" onClick={() => { void copyToClipboard(menu.tab.absPath); setMenu(null); }}>复制绝对路径</button>
            <button class="context-menu-item" onClick={() => { onReveal?.(menu.tab.absPath); setMenu(null); }}>在文件树中定位</button>
          </div>,
          document.body,
        )}
    </div>
  );
}
