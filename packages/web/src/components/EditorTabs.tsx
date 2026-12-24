import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { t } from '../i18n';
import { FileIcon } from './Icons';

export interface OpenEditorTab {
  key: string; // unique tab key: "edit:<absPath>" or "diff:<mode>:<absPath>"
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
  onSplitActive?: () => void;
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
  const nameCounts = new Map<string, number>();
  for (const tab of tabs) {
    nameCounts.set(tab.fileName, (nameCounts.get(tab.fileName) || 0) + 1);
  }

  return (
    <div class="editor-tabs-bar-wrap">
      <div class="editor-tabs-bar">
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
              data-tip={`${tab.absPath}${tab.kind === 'diff' ? ` (${tab.diffMode} Diff)` : ''}\n提示：鼠标中键可快速关闭标签`}
              onClick={() => onSelect(tab.key)}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.key);
                }
              }}
            >
              {tab.repoColor && <span class="repo-dot" style={{ background: tab.repoColor }} />}
              <FileIcon name={tab.fileName} size={13} />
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
                data-tip={`${t(locale, 'close')}标签 (⌥W / 中键)`}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.key);
                }}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>

      <div class="editor-tabs-actions">
        {onSplitActive && activeKey && (
          <button
            class="icon-btn"
            data-tip={pane === 'primary' ? t(locale, 'openToSide') : t(locale, 'moveToOtherPane')}
            onClick={onSplitActive}
          >
            ◫
          </button>
        )}
        {pane === 'secondary' && onClosePane && (
          <button class="icon-btn" data-tip={t(locale, 'closeSplitPane')} onClick={onClosePane}>
            ×
          </button>
        )}
      </div>
    </div>
  );
}
