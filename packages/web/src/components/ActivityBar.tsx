import type { JSX } from 'preact';
import type { ActivityTab, Locale } from '@shared/types';
import { t } from '../i18n';
import { FilesNavIcon, GitBranchIcon, SearchNavIcon } from './Icons';

interface Props {
  locale: Locale;
  activeTab: ActivityTab;
  totalChanges: number;
  totalConflicts: number;
  onSelect: (tab: ActivityTab) => void;
}

export function ActivityBar({
  locale,
  activeTab,
  totalChanges,
  totalConflicts,
  onSelect,
}: Props): JSX.Element {
  return (
    <nav class="activity-bar" aria-label="Activity Bar">
      <button
        class={`activity-btn ${activeTab === 'files' ? 'active' : ''}`}
        title={t(locale, 'files')}
        onClick={() => onSelect('files')}
      >
        <FilesNavIcon size={16} />
        <span class="activity-label">{t(locale, 'files')}</span>
      </button>

      <button
        class={`activity-btn ${activeTab === 'search' ? 'active' : ''}`}
        title={t(locale, 'search')}
        onClick={() => onSelect('search')}
      >
        <SearchNavIcon size={16} />
        <span class="activity-label">{t(locale, 'search')}</span>
      </button>

      <button
        class={`activity-btn ${activeTab === 'changes' ? 'active' : ''}`}
        title={t(locale, 'changes')}
        onClick={() => onSelect('changes')}
      >
        <GitBranchIcon size={16} />
        <span class="activity-label">{t(locale, 'changes')}</span>
        {totalConflicts > 0 ? (
          <span class="activity-badge conflict">!{totalConflicts}</span>
        ) : totalChanges > 0 ? (
          <span class="activity-badge">{totalChanges > 99 ? '99+' : totalChanges}</span>
        ) : null}
      </button>
    </nav>
  );
}
