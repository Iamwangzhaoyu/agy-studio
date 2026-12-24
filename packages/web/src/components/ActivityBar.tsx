import type { JSX } from 'preact';
import type { ActivityTab, Locale } from '@shared/types';
import { t } from '../i18n';
import { FilesNavIcon, GitBranchIcon, SearchNavIcon } from './Icons';

interface Props {
  locale: Locale;
  activeTab: ActivityTab;
  sidebarCollapsed: boolean;
  totalChanges: number;
  totalConflicts: number;
  onSelect: (tab: ActivityTab) => void;
  onToggleSidebar: () => void;
}

export function ActivityBar({
  locale,
  activeTab,
  sidebarCollapsed,
  totalChanges,
  totalConflicts,
  onSelect,
  onToggleSidebar,
}: Props): JSX.Element {
  return (
    <nav class="activity-bar" aria-label="Activity Bar">
      <button
        class={`activity-btn ${!sidebarCollapsed && activeTab === 'files' ? 'active' : ''}`}
        data-tip={`${t(locale, 'files')}（浏览多仓库文件树与代码编辑）`}
        onClick={() => onSelect('files')}
      >
        <FilesNavIcon size={16} />
      </button>

      <button
        class={`activity-btn ${!sidebarCollapsed && activeTab === 'search' ? 'active' : ''}`}
        data-tip={`${t(locale, 'search')}（跨仓库全局搜索与批量替换 ⌘⇧F）`}
        onClick={() => onSelect('search')}
      >
        <SearchNavIcon size={16} />
      </button>

      <button
        class={`activity-btn ${!sidebarCollapsed && activeTab === 'changes' ? 'active' : ''}`}
        data-tip={`${t(locale, 'changes')}（多仓库 Git 变更、暂存、提交与可编辑 Diff）`}
        onClick={() => onSelect('changes')}
      >
        <GitBranchIcon size={16} />
        {totalConflicts > 0 ? (
          <span class="activity-badge conflict">!{totalConflicts}</span>
        ) : totalChanges > 0 ? (
          <span class="activity-badge">{totalChanges > 99 ? '99+' : totalChanges}</span>
        ) : null}
      </button>

      <div style={{ flex: 1 }} />

      <button
        class={`activity-btn ${sidebarCollapsed ? 'active' : ''}`}
        data-tip={t(locale, 'toggleSidebar')}
        onClick={onToggleSidebar}
      >
        <span style={{ fontSize: '14px' }}>◧</span>
      </button>
    </nav>
  );
}
