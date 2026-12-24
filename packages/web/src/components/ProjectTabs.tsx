import type { JSX } from 'preact';
import type { Locale, ProjectTabConfig } from '@shared/types';
import { t } from '../i18n';
import { SettingsIcon } from './Icons';

export interface ProjectBadgeInfo {
  changes: number;
  conflicts: number;
  unsaved: boolean;
}

interface Props {
  locale: Locale;
  projects: ProjectTabConfig[];
  activeProjectId: string | null;
  badges: Record<string, ProjectBadgeInfo>;
  onSelectProject: (id: string) => void;
  onCloseProject: (id: string) => void;
  onAttachProject: (project: ProjectTabConfig) => void;
  onOpenAddModal: () => void;
  onOpenQuickOpen: () => void;
  onToggleLocale: () => void;
  onOpenSettings: () => void;
}

export function ProjectTabs({
  locale,
  projects,
  activeProjectId,
  badges,
  onSelectProject,
  onCloseProject,
  onAttachProject,
  onOpenAddModal,
  onOpenQuickOpen,
  onToggleLocale,
  onOpenSettings,
}: Props): JSX.Element {
  return (
    <header class="project-bar">
      <div class="project-tabs-scroll">
        {projects.map((p) => {
          const active = p.id === activeProjectId;
          const badge = badges[p.id];
          return (
            <div
              key={p.id}
              class={`project-tab ${active ? 'active' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer?.setData('text/plain', p.roots.join('\n'));
              }}
              onClick={() => onSelectProject(p.id)}
              title={p.roots.join('\n')}
            >
              <span>{p.name}</span>
              {badge?.unsaved && <span class="project-tab-dot" title={t(locale, 'unsaved')} />}
              {badge && badge.conflicts > 0 ? (
                <span class="project-tab-badge conflict">!{badge.conflicts}</span>
              ) : badge && badge.changes > 0 ? (
                <span class="project-tab-badge">{badge.changes}</span>
              ) : null}
              <button
                class="tab-icon-btn at-btn"
                title={t(locale, 'attachProjectContext')}
                onClick={(e) => {
                  e.stopPropagation();
                  onAttachProject(p);
                }}
              >
                @
              </button>
              <button
                class="tab-icon-btn"
                title={t(locale, 'close')}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseProject(p.id);
                }}
              >
                ×
              </button>
            </div>
          );
        })}

        <button class="add-project-btn" onClick={onOpenAddModal}>
          + {t(locale, 'addProject')}
        </button>
      </div>

      <div class="project-bar-actions">
        <button class="icon-btn" onClick={onOpenQuickOpen} title={t(locale, 'quickOpen')}>
          <span class="kbd">⌘P</span>
        </button>
        <button
          class="icon-btn"
          onClick={onToggleLocale}
          title={t(locale, 'language')}
          style={{ fontSize: '11px', fontWeight: 600 }}
        >
          {locale === 'zh-CN' ? '中' : 'EN'}
        </button>
        <button class="icon-btn" onClick={onOpenSettings} title={t(locale, 'settings')}>
          <SettingsIcon size={14} />
        </button>
      </div>
    </header>
  );
}
