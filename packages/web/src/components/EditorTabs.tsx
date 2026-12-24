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
  tabs: OpenEditorTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
}

export function EditorTabs({ locale, tabs, activeKey, onSelect, onClose }: Props): JSX.Element {
  // Detect duplicate file names to show disambiguation prefix
  const nameCounts = new Map<string, number>();
  for (const tab of tabs) {
    nameCounts.set(tab.fileName, (nameCounts.get(tab.fileName) || 0) + 1);
  }

  return (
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
            title={`${tab.absPath}${tab.kind === 'diff' ? ` (${tab.diffMode} diff)` : ''}`}
            onClick={() => onSelect(tab.key)}
            onMouseDown={(e) => {
              // Middle-click closes tab (iframe Cmd+W fallback)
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
            {tab.dirty && <span class="project-tab-dot" title={t(locale, 'unsaved')} />}
            <button
              class="tab-icon-btn"
              title={`${t(locale, 'close')} (⌥W)`}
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
  );
}
