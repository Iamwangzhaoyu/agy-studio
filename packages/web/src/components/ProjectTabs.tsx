import type { JSX } from 'preact';
import type { Locale, ProjectTabConfig } from '@shared/types';
import { t } from '../i18n';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { MoonIcon, PlusIcon, SettingsIcon, SidebarToggleIcon, SunIcon, TerminalIcon, XIcon } from './Icons';

export interface ProjectBadgeInfo {
  changes: number;
  conflicts: number;
  unsaved: boolean;
}

interface Props {
  locale: Locale;
  isDark: boolean;
  sidebarCollapsed: boolean;
  terminalOpen: boolean;
  projects: ProjectTabConfig[];
  activeProjectId: string | null;
  badges: Record<string, ProjectBadgeInfo>;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onToggleThemeReveal: (e: MouseEvent) => void;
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
  isDark,
  sidebarCollapsed,
  terminalOpen,
  projects,
  activeProjectId,
  badges,
  onToggleSidebar,
  onToggleTerminal,
  onToggleThemeReveal,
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
      <button
        class={`icon-btn ${sidebarCollapsed ? 'active' : ''}`}
        data-tip={t(locale, 'toggleSidebar')}
        onClick={onToggleSidebar}
      >
        <SidebarToggleIcon size={14} />
      </button>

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
                setInternalDragActive(true);
                e.dataTransfer?.setData('text/plain', p.roots.join('\n'));
                e.dataTransfer?.setData(
                  AGY_DRAG_MIME,
                  JSON.stringify({ source: 'project', projectId: p.id, roots: p.roots }),
                );
              }}
              onDragEnd={() => setInternalDragActive(false)}
              onClick={() => onSelectProject(p.id)}
              data-tip={`项目: ${p.name}\n路径: ${p.roots.join('\n')}`}
            >
              <span>{p.name}</span>
              {badge?.unsaved && <span class="project-tab-dot" data-tip={t(locale, 'unsaved')} />}
              {badge && badge.conflicts > 0 ? (
                <span class="project-tab-badge conflict" data-tip={`${badge.conflicts} 个合并冲突`}>
                  !{badge.conflicts}
                </span>
              ) : badge && badge.changes > 0 ? (
                <span class="project-tab-badge" data-tip={`${badge.changes} 个未提交更改`}>
                  {badge.changes}
                </span>
              ) : null}
              <button
                class="tab-icon-btn at-btn"
                data-tip={t(locale, 'attachProjectContext')}
                onClick={(e) => {
                  e.stopPropagation();
                  onAttachProject(p);
                }}
              >
                @
              </button>
              <button
                class="tab-icon-btn"
                data-tip={`${t(locale, 'close')}项目标签 "${p.name}"`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseProject(p.id);
                }}
              >
                <XIcon size={11} />
              </button>
            </div>
          );
        })}

        <button class="add-project-btn" data-tip={t(locale, 'addProjectTip')} onClick={onOpenAddModal}>
          <PlusIcon size={12} />
          <span>{t(locale, 'addProject')}</span>
        </button>
      </div>

      <div class="project-bar-actions">
        <button
          class={`icon-btn ${terminalOpen ? 'active' : ''}`}
          onClick={onToggleTerminal}
          data-tip={locale === 'zh-CN' ? '打开 / 收起底部终端面板 (⌘J)' : 'Toggle Bottom Terminal (⌘J)'}
        >
          <TerminalIcon size={14} />
        </button>
        <button class="icon-btn" onClick={onOpenQuickOpen} data-tip={t(locale, 'quickOpen')}>
          <span class="kbd">⌘P</span>
        </button>
        <button
          class="icon-btn"
          onClick={onToggleThemeReveal}
          data-tip={isDark ? '切换为浅色主题（径向过渡）' : '切换为深色主题（径向过渡）'}
        >
          {isDark ? <SunIcon size={14} /> : <MoonIcon size={14} />}
        </button>
        <button
          class="icon-btn"
          onClick={onToggleLocale}
          data-tip={t(locale, 'switchLocaleTip')}
          style={{ fontSize: '11px', fontWeight: 600 }}
        >
          {locale === 'zh-CN' ? '中' : 'EN'}
        </button>
        <button class="icon-btn" onClick={onOpenSettings} data-tip={t(locale, 'openSettingsTip')}>
          <SettingsIcon size={14} />
        </button>
      </div>
    </header>
  );
}
