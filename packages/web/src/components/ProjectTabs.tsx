import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { AgentActivityItem, Locale, ProjectTabConfig } from '@shared/types';
import { t } from '../i18n';
import { fmtShortcut } from '../utils/platform';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { MoonIcon, PlusIcon, SettingsIcon, SidebarToggleIcon, SunIcon, TerminalIcon, XIcon } from './Icons';
import { filterLastTurnAiItems } from './MultiBufferDiff';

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
  aiItems?: AgentActivityItem[];
  followAi?: boolean;
  onToggleFollowAi?: () => void;
  onOpenAiFile?: (absPath: string) => void;
  onStartAiReview?: () => void;
  onOpenMultiBuffer?: (mode: 'last-turn' | 'all-ai' | 'working') => void;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onToggleThemeReveal: (e: MouseEvent) => void;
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
  isDark,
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
  onToggleSidebar,
  onToggleTerminal,
  onToggleThemeReveal,
  onSelectProject,
  onCloseProject,
  onReorderProjects,
  onAttachProject,
  onOpenAddModal,
  onOpenQuickOpen,
  onOpenSettings,
  onOpenShortcuts,
}: Props): JSX.Element {
  const [aiOpen, setAiOpen] = useState(false);
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  useEffect(() => {
    if (!aiOpen) return;
    const close = () => setAiOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAiOpen(false);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [aiOpen]);

  return (
    <header class="project-bar">
      <button
        class={`icon-btn ${sidebarCollapsed ? 'active' : ''}`}
        data-tip={t(locale, 'toggleSidebar')}
        onClick={onToggleSidebar}
      >
        <SidebarToggleIcon size={14} />
      </button>

      <button
        class="icon-btn add-project-fixed"
        data-tip={t(locale, 'addProjectTip')}
        onClick={onOpenAddModal}
      >
        <PlusIcon size={13} />
      </button>

      <div class="project-tabs-scroll">
        {projects.map((p) => {
          const active = p.id === activeProjectId;
          const badge = badges[p.id];
          return (
            <div
              key={p.id}
              class={`project-tab ${active ? 'active' : ''} ${dropTargetId === p.id ? 'drop-target' : ''}`}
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
      </div>

      <div class="project-bar-actions" style={{ position: 'relative' }}>
        <button
          class={`ai-pill-btn ${followAi ? 'active' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            setAiOpen((v) => !v);
          }}
          data-tip={locale === 'zh-CN' ? 'AI 改动动态与跟随' : 'AI Activity'}
        >
          <span>✨ AI{aiItems.length > 0 ? ` ${aiItems.length}` : ''}</span>
        </button>
        {aiOpen && (
          <div
            class="context-menu"
            style={{ position: 'absolute', right: '40px', top: '30px', minWidth: '240px', zIndex: 999 }}
            onClick={(e) => e.stopPropagation()}
          >
            <label class="context-menu-item" style={{ justifyContent: 'space-between' }}>
              <span>{locale === 'zh-CN' ? '跟随 AI 自动弹 Diff' : 'Follow AI Auto-Diff'}</span>
              <input type="checkbox" checked={followAi} onChange={() => onToggleFollowAi?.()} />
            </label>
            {onOpenMultiBuffer && (
              <button
                class="context-menu-item"
                style={{ color: 'var(--accent)', fontWeight: 600 }}
                onClick={() => {
                  const lt = filterLastTurnAiItems(aiItems);
                  onOpenMultiBuffer(lt.length > 0 ? 'last-turn' : 'all-ai');
                  setAiOpen(false);
                }}
              >
                <span>🌊 {locale === 'zh-CN' ? '瀑布流审查本轮 AI 改动' : 'MultiBuffer Last-Turn AI Diff'} ({filterLastTurnAiItems(aiItems).length})</span>
              </button>
            )}
            {onStartAiReview && aiItems.some((it) => it.action !== 'read') && (
              <button
                class="context-menu-item"
                style={{ color: 'var(--accent)', fontWeight: 600 }}
                onClick={() => {
                  onStartAiReview();
                  setAiOpen(false);
                }}
              >
                <span>📋 {locale === 'zh-CN' ? '审阅 AI 改动' : 'Review AI Changes'} ({aiItems.filter((it) => it.action !== 'read').length})</span>
              </button>
            )}
            <div class="context-menu-sep" />
            {aiItems.length === 0 ? (
              <div style={{ padding: '6px 10px', fontSize: '11px', color: 'var(--text-muted)' }}>{locale === 'zh-CN' ? '暂无近期 AI 文件改动' : 'No recent AI file changes'}</div>
            ) : (
              aiItems.slice(0, 10).map((it) => (
                <button
                  key={`${it.absPath}:${it.ts}`}
                  class="context-menu-item"
                  data-tip={it.absPath}
                  onClick={() => {
                    onOpenAiFile?.(it.absPath);
                    setAiOpen(false);
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {it.action === 'read' ? '👁' : '✎'} {it.absPath.split('/').pop()}
                  </span>
                </button>
              ))
            )}
          </div>
        )}
        <button
          class={`icon-btn ${terminalOpen ? 'active' : ''}`}
          onClick={onToggleTerminal}
          data-tip={locale === 'zh-CN' ? `打开 / 收起底部终端面板 (${fmtShortcut('⌘`')} / ${fmtShortcut('⌘J')})` : `Toggle Terminal (${fmtShortcut('⌘`')})`}
        >
          <TerminalIcon size={14} />
        </button>
        <button class="icon-btn" onClick={onOpenQuickOpen} data-tip={t(locale, 'quickOpen')}>
          <span class="kbd">{fmtShortcut('⌘P')}</span>
        </button>
        {onOpenShortcuts && (
          <button
            class="icon-btn"
            onClick={onOpenShortcuts}
            data-tip={locale === 'zh-CN' ? `快捷键速查卡 (${fmtShortcut('⌘K ⌘S')})` : `Keyboard Shortcuts (${fmtShortcut('⌘K ⌘S')})`}
          >
            <span style={{ fontSize: '12px', fontWeight: 700, lineHeight: 1 }}>?</span>
          </button>
        )}
        <button
          class="icon-btn"
          onClick={onToggleThemeReveal}
          data-tip={isDark ? '切换为浅色主题' : '切换为深色主题'}
        >
          {isDark ? <SunIcon size={14} /> : <MoonIcon size={14} />}
        </button>
        <button class="icon-btn" onClick={onOpenSettings} data-tip={t(locale, 'openSettingsTip')}>
          <SettingsIcon size={14} />
        </button>
      </div>
    </header>
  );
}
