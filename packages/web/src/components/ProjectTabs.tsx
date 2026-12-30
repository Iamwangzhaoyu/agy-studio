import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { ActivityTab, AgentActivityItem, Locale, ProjectTabConfig } from '@shared/types';
import { t } from '../i18n';
import { fmtShortcut } from '../utils/platform';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import {
  ChevronIcon,
  DiffIcon,
  EyeIcon,
  FilesNavIcon,
  GitBranchIcon,
  ListIcon,
  PencilIcon,
  PlusIcon,
  SearchNavIcon,
  SettingsIcon,
  SparklesIcon,
  TerminalIcon,
  XIcon,
} from './Icons';
import { filterLastTurnAiItems } from './MultiBufferDiff';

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
  onToggleFollowAi,
  onOpenAiFile,
  onStartAiReview,
  onOpenMultiBuffer,
  onSelectActivity,
  onToggleTerminal,
  onSelectProject,
  onCloseProject,
  onReorderProjects,
  onAttachProject,
  onOpenAddModal,
  onOpenQuickOpen,
  onOpenSettings,
}: Props): JSX.Element {
  const [aiOpen, setAiOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const zh = locale === 'zh-CN';
  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0] || null;
  const activeBadge = activeProject ? badges[activeProject.id] : undefined;
  const aiEditCount = aiItems.filter((it) => it.action !== 'read').length;

  useEffect(() => {
    if (!aiOpen && !pickerOpen) return;
    const close = () => {
      setAiOpen(false);
      setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [aiOpen, pickerOpen]);

  return (
    <header class="project-bar">
      {/* Left: 4 main view tabs (Files, Search, Changes, AI) */}
      <nav class="top-nav-tabs" aria-label={zh ? '主视图切换' : 'Primary Views'}>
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
            <span class="top-nav-badge">{activeBadge.changes}</span>
          ) : null}
        </button>

        <div class="top-nav-ai-wrap">
          <button
            type="button"
            class={`top-nav-tab ai-tab ${aiOpen || followAi ? 'active' : ''}`}
            data-tip={zh ? 'AI 改动动态、瀑布流 Diff 与跟随' : 'AI Activity & Follow'}
            onClick={(e) => {
              e.stopPropagation();
              setPickerOpen(false);
              setAiOpen((v) => !v);
            }}
          >
            <SparklesIcon size={13} />
            <span class="top-nav-label">AI</span>
            {aiItems.length > 0 && <span class="top-nav-badge ai">{aiItems.length}</span>}
          </button>

          {aiOpen && (
            <div
              class="context-menu top-popover-menu"
              style={{ left: 0, top: '30px', minWidth: '252px' }}
              onClick={(e) => e.stopPropagation()}
            >
              <label class="context-menu-item" style={{ justifyContent: 'space-between' }}>
                <span>{zh ? '跟随 AI 自动弹 Diff' : 'Follow AI Auto-Diff'}</span>
                <input type="checkbox" checked={followAi} onChange={() => onToggleFollowAi?.()} />
              </label>
              {onOpenMultiBuffer && (
                <button
                  type="button"
                  class="context-menu-item"
                  style={{ color: 'var(--accent)', fontWeight: 600 }}
                  onClick={() => {
                    const lt = filterLastTurnAiItems(aiItems);
                    onOpenMultiBuffer(lt.length > 0 ? 'last-turn' : 'all-ai');
                    setAiOpen(false);
                  }}
                >
                  <DiffIcon size={13} />
                  <span>
                    {zh ? '瀑布流审查本轮 AI 改动' : 'MultiBuffer Last-Turn AI Diff'} (
                    {filterLastTurnAiItems(aiItems).length})
                  </span>
                </button>
              )}
              {onStartAiReview && aiEditCount > 0 && (
                <button
                  type="button"
                  class="context-menu-item"
                  style={{ color: 'var(--accent)', fontWeight: 600 }}
                  onClick={() => {
                    onStartAiReview();
                    setAiOpen(false);
                  }}
                >
                  <ListIcon size={13} />
                  <span>
                    {zh ? '逐文件审阅 AI 改动' : 'Review AI Changes'} ({aiEditCount})
                  </span>
                </button>
              )}
              <div class="context-menu-sep" />
              {aiItems.length === 0 ? (
                <div style={{ padding: '6px 10px', fontSize: '11px', color: 'var(--text-muted)' }}>
                  {zh ? '暂无近期 AI 文件改动' : 'No recent AI file changes'}
                </div>
              ) : (
                aiItems.slice(0, 10).map((it) => (
                  <button
                    type="button"
                    key={`${it.absPath}:${it.ts}`}
                    class="context-menu-item"
                    data-tip={it.absPath}
                    onClick={() => {
                      onOpenAiFile?.(it.absPath);
                      setAiOpen(false);
                    }}
                  >
                    {it.action === 'read' ? <EyeIcon size={12} /> : <PencilIcon size={12} />}
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {it.absPath.split('/').pop()}
                    </span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </nav>

      {/* Center: Compact Project Selector Dropdown + Add Project + Quick Open */}
      <div class="top-bar-center">
        <div class="project-picker-wrap">
          <button
            type="button"
            class={`project-picker-trigger ${pickerOpen ? 'open' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setAiOpen(false);
              setPickerOpen((v) => !v);
            }}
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
            {projects.length > 1 && (
              <span class="project-picker-count">{projects.length}</span>
            )}
            <span class="project-picker-chevron">
              <ChevronIcon open={pickerOpen} size={10} />
            </span>
          </button>

          {pickerOpen && (
            <div
              class="context-menu top-popover-menu project-picker-menu"
              onClick={(e) => e.stopPropagation()}
            >
              <div class="project-picker-header">
                <span>{zh ? `工作区项目 (${projects.length})` : `Workspace Projects (${projects.length})`}</span>
                <button
                  type="button"
                  class="icon-btn"
                  style={{ width: '20px', height: '20px' }}
                  data-tip={t(locale, 'addProjectTip')}
                  onClick={() => {
                    setPickerOpen(false);
                    onOpenAddModal();
                  }}
                >
                  <PlusIcon size={12} />
                </button>
              </div>
              <div class="project-picker-list">
                {projects.length === 0 ? (
                  <div style={{ padding: '8px 10px', fontSize: '11.5px', color: 'var(--text-muted)' }}>
                    {zh ? '暂无已添加项目' : 'No projects yet'}
                  </div>
                ) : (
                  projects.map((p) => {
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
                          e.dataTransfer?.setData('text/plain', p.roots.join('\n'));
                          e.dataTransfer?.setData(
                            AGY_DRAG_MIME,
                            JSON.stringify({ source: 'project', projectId: p.id, roots: p.roots }),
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
            </div>
          )}
        </div>

        <button
          type="button"
          class="icon-btn"
          data-tip={t(locale, 'addProjectTip')}
          onClick={onOpenAddModal}
        >
          <PlusIcon size={13} />
        </button>

        <button
          type="button"
          class="top-quickopen-btn"
          onClick={onOpenQuickOpen}
          data-tip={t(locale, 'quickOpen')}
        >
          <SearchNavIcon size={12} />
          <span class="kbd">{fmtShortcut('⌘P')}</span>
        </button>
      </div>

      {/* Right: Terminal + Settings only (Theme & Shortcuts moved into SettingsDrawer) */}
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
