import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { ActivityTab, AgentActivityItem, Locale, ProjectTabConfig } from '@shared/types';
import { t } from '../i18n';
import { fmtShortcut } from '../utils/platform';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import {
  ChevronIcon,
  ExternalIcon,
  FilesNavIcon,
  GitBranchIcon,
  PlusIcon,
  SearchNavIcon,
  SettingsIcon,
  SparklesIcon,
  TerminalIcon,
  XIcon,
} from './Icons';

export interface ProjectBadgeInfo {
  changes: number;
  conflicts: number;
  unsaved: boolean;
}

interface Props {
  locale: Locale;
  isDark: boolean;
  activity: ActivityTab;
  sidebarCollapsed: boolean;
  terminalOpen: boolean;
  projects: ProjectTabConfig[];
  activeProjectId: string | null;
  badges: Record<string, ProjectBadgeInfo>;
  aiItems?: AgentActivityItem[];
  followAi?: boolean;
  onToggleFollowAi?: () => void;
  onOpenAiFile?: (absPath: string) => void;
  onStartAiReview?: () => void;
  onOpenMultiBuffer?: (mode: 'last-turn' | 'all-ai' | 'working') => void;
  onSelectActivity: (tab: ActivityTab) => void;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onToggleThemeReveal?: (e: MouseEvent) => void;
  onSelectProject: (id: string) => void;
  onCloseProject: (id: string) => void;
  onReorderProjects?: (projectIds: string[]) => void;
  onAttachProject: (project: ProjectTabConfig) => void;
  onRevealProjectInOs?: (rootPath: string) => void;
  onOpenAddModal: () => void;
  onOpenQuickOpen: () => void;
  onToggleLocale: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts?: () => void;
}

export function ProjectTabs({
  locale,
  activity,
  sidebarCollapsed,
  terminalOpen,
  projects,
  activeProjectId,
  badges,
  aiItems = [],
  followAi = false,
  onSelectActivity,
  onToggleTerminal,
  onSelectProject,
  onCloseProject,
  onReorderProjects,
  onAttachProject,
  onRevealProjectInOs,
  onOpenAddModal,
  onOpenQuickOpen,
  onOpenSettings,
}: Props): JSX.Element {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState('');
  const [alignRight, setAlignRight] = useState(false);
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement>(null);

  const zh = locale === 'zh-CN';
  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0] || null;
  const activeBadge = activeProject ? badges[activeProject.id] : undefined;
  const aiEditCount = new Set(aiItems.filter((it) => it.action !== 'read').map((it) => it.absPath)).size;
  const aiBadgeCount = aiEditCount > 0 ? aiEditCount : new Set(aiItems.map((it) => it.absPath)).size;

  useEffect(() => {
    if (!pickerOpen) return;
    const close = () => setPickerOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  const togglePicker = (e: MouseEvent) => {
    e.stopPropagation();
    setPickerOpen((prev) => {
      const next = !prev;
      if (next && pickerTriggerRef.current) {
        const rect = pickerTriggerRef.current.getBoundingClientRect();
        const vw = window.innerWidth || 960;
        setAlignRight(rect.left + 280 > vw - 12);
      }
      return next;
    });
  };

  const handleHorizontalWheel = (e: WheelEvent) => {
    const el = e.currentTarget as HTMLElement | null;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY;
    }
  };

  return (
    <header class="project-bar" onWheel={handleHorizontalWheel}>
      {/* Left: 4 unified sidebar view tabs + hairline divider + Project Picker */}
      <div class="top-bar-left">
        <nav class="top-nav-tabs" aria-label={zh ? '主视图切换' : 'Primary Views'} onWheel={handleHorizontalWheel}>
          <button
            type="button"
            class={`top-nav-tab ${!sidebarCollapsed && activity === 'files' ? 'active' : ''}`}
            data-tip={`${t(locale, 'files')} (${fmtShortcut('⌘⇧E')})`}
            onClick={() => onSelectActivity('files')}
          >
            <FilesNavIcon size={13} />
            <span class="top-nav-label">{t(locale, 'files')}</span>
          </button>

          <button
            type="button"
            class={`top-nav-tab ${!sidebarCollapsed && activity === 'search' ? 'active' : ''}`}
            data-tip={`${t(locale, 'search')} (${fmtShortcut('⌘⇧F')})`}
            onClick={() => onSelectActivity('search')}
          >
            <SearchNavIcon size={13} />
            <span class="top-nav-label">{t(locale, 'search')}</span>
          </button>

          <button
            type="button"
            class={`top-nav-tab ${!sidebarCollapsed && activity === 'changes' ? 'active' : ''}`}
            data-tip={`${t(locale, 'changes')} (${fmtShortcut('⌘⇧G')})`}
            onClick={() => onSelectActivity('changes')}
          >
            <GitBranchIcon size={13} />
            <span class="top-nav-label">{t(locale, 'changes')}</span>
            {activeBadge && activeBadge.conflicts > 0 ? (
              <span class="top-nav-badge conflict">!{activeBadge.conflicts}</span>
            ) : activeBadge && activeBadge.changes > 0 ? (
              <span class="top-nav-badge">{activeBadge.changes > 99 ? '99+' : activeBadge.changes}</span>
            ) : null}
          </button>

          <button
            type="button"
            class={`top-nav-tab ai-tab ${!sidebarCollapsed && activity === 'ai' ? 'active' : ''} ${followAi ? 'following' : ''}`}
            data-tip={zh ? 'AI 改动侧栏视图（审阅、跟随与回滚）' : 'AI Changes View'}
            onClick={() => onSelectActivity('ai')}
          >
            <SparklesIcon size={13} />
            <span class="top-nav-label">AI</span>
            {aiBadgeCount > 0 && <span class="top-nav-badge ai">{aiBadgeCount}</span>}
          </button>
        </nav>

        <span class="top-bar-divider" aria-hidden="true" />

        <div class="project-picker-wrap">
          <button
            ref={pickerTriggerRef}
            type="button"
            class={`project-picker-trigger ${pickerOpen ? 'open' : ''}`}
            onClick={togglePicker}
            data-tip={
              activeProject
                ? `${zh ? '切换项目' : 'Switch Project'}: ${activeProject.name}\n${activeProject.roots.join('\n')}`
                : t(locale, 'addProjectTip')
            }
          >
            <span class="project-picker-name">
              {activeProject ? activeProject.name : zh ? '选择项目' : 'Select Project'}
            </span>
            {activeBadge?.unsaved && <span class="project-tab-dot" data-tip={t(locale, 'unsaved')} />}
            {activeBadge && activeBadge.conflicts > 0 ? (
              <span class="project-tab-badge conflict">!{activeBadge.conflicts}</span>
            ) : activeBadge && activeBadge.changes > 0 ? (
              <span class="project-tab-badge">{activeBadge.changes}</span>
            ) : null}
            {projects.length > 1 && <span class="project-picker-count">{projects.length}</span>}
            <span class="project-picker-chevron">
              <ChevronIcon open={pickerOpen} size={10} />
            </span>
          </button>

          {pickerOpen && (
            <div
              class={`context-menu top-popover-menu project-picker-menu ${alignRight ? 'align-right' : ''}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div class="project-picker-header">
                <span>
                  {zh ? `工作区项目 (${projects.length})` : `Workspace Projects (${projects.length})`}
                </span>
              </div>
              {projects.length >= 4 && (
                <div class="project-picker-search-wrap">
                  <input
                    class="project-picker-search"
                    value={pickerFilter}
                    placeholder={zh ? '快速筛选项目...' : 'Filter projects...'}
                    onInput={(e) => setPickerFilter((e.target as HTMLInputElement).value)}
                    onClick={(e) => e.stopPropagation()}
                  />
                </div>
              )}
              <div class="project-picker-list">
                {projects.length === 0 ? (
                  <div style={{ padding: '8px 10px', fontSize: '11.5px', color: 'var(--text-muted)' }}>
                    {zh ? '暂无已添加项目' : 'No projects yet'}
                  </div>
                ) : (
                  projects
                    .filter((p) => {
                      const q = pickerFilter.trim().toLowerCase();
                      return !q || p.name.toLowerCase().includes(q) || p.roots.some((r) => r.toLowerCase().includes(q));
                    })
                    .map((p) => {
                    const active = p.id === activeProjectId;
                    const badge = badges[p.id];
                    return (
                      <div
                        key={p.id}
                        class={`project-picker-item ${active ? 'active' : ''} ${dropTargetId === p.id ? 'drop-target' : ''}`}
                        draggable
                        onDragStart={(e) => {
                          setInternalDragActive(true);
                          setDragProjectId(p.id);
                          setCrossWindowFileDrag(
                            e.dataTransfer,
                            p.roots.map((root) => ({ absPath: root, label: p.name })),
                            {
                              mime: AGY_DRAG_MIME,
                              data: JSON.stringify({ source: 'project', projectId: p.id, roots: p.roots }),
                            },
                          );
                        }}
                        onDragOver={(e) => {
                          if (!dragProjectId || dragProjectId === p.id) return;
                          e.preventDefault();
                          setDropTargetId(p.id);
                        }}
                        onDragLeave={() => {
                          if (dropTargetId === p.id) setDropTargetId(null);
                        }}
                        onDrop={(e) => {
                          setDropTargetId(null);
                          if (!dragProjectId || dragProjectId === p.id || !onReorderProjects) return;
                          e.preventDefault();
                          const ids = projects.map((x) => x.id).filter((id) => id !== dragProjectId);
                          const targetIdx = ids.indexOf(p.id);
                          if (targetIdx >= 0) {
                            ids.splice(targetIdx, 0, dragProjectId);
                            onReorderProjects(ids);
                          }
                          setDragProjectId(null);
                        }}
                        onDragEnd={() => {
                          setInternalDragActive(false);
                          setDragProjectId(null);
                          setDropTargetId(null);
                        }}
                        onClick={() => {
                          onSelectProject(p.id);
                          setPickerOpen(false);
                        }}
                        data-tip={p.roots.join('\n')}
                      >
                        <span class="project-picker-item-name">{p.name}</span>
                        {badge?.unsaved && <span class="project-tab-dot" data-tip={t(locale, 'unsaved')} />}
                        {badge && badge.conflicts > 0 ? (
                          <span class="project-tab-badge conflict">!{badge.conflicts}</span>
                        ) : badge && badge.changes > 0 ? (
                          <span class="project-tab-badge">{badge.changes}</span>
                        ) : null}
                        <span class="project-picker-item-actions">
                          {onRevealProjectInOs && p.roots[0] && (
                            <button
                              type="button"
                              class="tab-icon-btn"
                              data-tip={zh ? '在 Finder 中打开项目目录' : 'Reveal in Finder'}
                              onClick={(e) => {
                                e.stopPropagation();
                                onRevealProjectInOs(p.roots[0]);
                                setPickerOpen(false);
                              }}
                            >
                              <ExternalIcon size={11} />
                            </button>
                          )}
                          <button
                            type="button"
                            class="tab-icon-btn at-btn"
                            data-tip={t(locale, 'attachProjectContext')}
                            onClick={(e) => {
                              e.stopPropagation();
                              onAttachProject(p);
                              setPickerOpen(false);
                            }}
                          >
                            @
                          </button>
                          <button
                            type="button"
                            class="tab-icon-btn"
                            data-tip={`${t(locale, 'close')} "${p.name}"`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onCloseProject(p.id);
                            }}
                          >
                            <XIcon size={11} />
                          </button>
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
              <div class="project-picker-footer">
                <button
                  type="button"
                  class="project-picker-add-btn"
                  onClick={() => {
                    setPickerOpen(false);
                    onOpenAddModal();
                  }}
                >
                  <PlusIcon size={12} />
                  <span>{zh ? '添加项目文件夹...' : 'Add Project Folder...'}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Center: Truly centered Quick Open search bar */}
      <div class="top-bar-center">
        <button
          type="button"
          class="top-quickopen-btn"
          onClick={onOpenQuickOpen}
          data-tip={t(locale, 'quickOpen')}
        >
          <span class="top-quickopen-left">
            <SearchNavIcon size={12} />
            <span class="top-quickopen-placeholder">
              {zh ? '搜索' : 'Search'}
              <span class="top-quickopen-sub">{zh ? '文件、符号...' : ' files, symbols...'}</span>
            </span>
          </span>
          <span class="kbd">{fmtShortcut('⌘P')}</span>
        </button>
      </div>

      {/* Right: Terminal + Settings only */}
      <div class="project-bar-actions">
        <button
          type="button"
          class={`icon-btn ${terminalOpen ? 'active' : ''}`}
          onClick={onToggleTerminal}
          data-tip={
            zh
              ? `打开 / 收起底部终端面板 (${fmtShortcut('⌘`')} / ${fmtShortcut('⌘J')})`
              : `Toggle Terminal (${fmtShortcut('⌘`')})`
          }
        >
          <TerminalIcon size={14} />
        </button>
        <button
          type="button"
          class="icon-btn"
          onClick={onOpenSettings}
          data-tip={t(locale, 'openSettingsTip')}
        >
          <SettingsIcon size={14} />
        </button>
      </div>
    </header>
  );
}
