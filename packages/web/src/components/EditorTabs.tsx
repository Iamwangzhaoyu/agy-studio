import { useEffect, useRef } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, SplitDirection } from '@shared/types';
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
  jumpLine?: number;
}

interface Props {
  locale: Locale;
  pane: 'primary' | 'secondary';
  tabs: OpenEditorTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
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
  onSplitActive,
  onClosePane,
}: Props): JSX.Element {
  const barRef = useRef<HTMLDivElement>(null);
  const nameCounts = new Map<string, number>();
  for (const tab of tabs) {
    nameCounts.set(tab.fileName, (nameCounts.get(tab.fileName) || 0) + 1);
  }

  // Keep newly opened / selected tab scrolled into view
  useEffect(() => {
    if (!activeKey || !barRef.current) return;
    const activeEl = barRef.current.querySelector('.editor-tab.active');
    if (activeEl && typeof (activeEl as HTMLElement).scrollIntoView === 'function') {
      (activeEl as HTMLElement).scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
  }, [activeKey, tabs.length]);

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
                  e.dataTransfer.setData(
                    AGY_DRAG_MIME,
                    JSON.stringify({
                      source: 'tab',
                      fromPane: pane,
                      tab,
                    }),
                  );
                }
              }}
              onDragEnd={() => setInternalDragActive(false)}
              data-tip={`${tab.absPath}${tab.kind === 'diff' ? ` (${tab.diffMode} Diff)` : ''}\n提示：可拖拽标签到编辑区边缘自定义横/竖分屏；⌘W / 中键关闭`}
              onClick={() => onSelect(tab.key)}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.key);
                }
              }}
            >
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
                data-tip={`${t(locale, 'close')}标签 (⌘W / ⌥W / 中键)`}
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
            <button
              class="icon-btn"
              data-tip="横向分屏预览（左右并排对比）"
              onClick={() => onSplitActive('horizontal')}
            >
              <SplitHIcon size={13} />
            </button>
            <button
              class="icon-btn"
              data-tip="竖向分屏预览（上下并排对比）"
              onClick={() => onSplitActive('vertical')}
            >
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
    </div>
  );
}
