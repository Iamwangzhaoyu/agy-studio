import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { AgentActivityItem, Locale, ProjectSnapshot } from '@shared/types';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import {
  buildAiFileTree,
  collectAiTreeDirIds,
  groupAiFilesByProject,
  type AggregatedAiFile,
  type AiGitSyncState,
  type AiProjectGroup,
  type AiTreeNode,
  type GroupedAiFileItem,
} from '../utils/aiActivityTree';
import { CompactActionMenu, type CompactActionItem } from './CompactActionMenu';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { filterLastTurnAiItems } from './MultiBufferDiff';
import {
  CheckIcon,
  ChevronIcon,
  CollapseFoldersIcon,
  DiffIcon,
  ExternalIcon,
  FileIcon,
  FolderIcon,
  ListIcon,
  PaperclipIcon,
  SparklesIcon,
  TreeViewIcon,
  UndoIcon,
} from './Icons';

export type { AiGitSyncState };
export { buildAiFileTree, groupAiFilesByProject };

const AI_VIEW_MODE_KEY = 'agy-studio:ai-view-mode';

function loadAiViewMode(): 'list' | 'tree' {
  try {
    return localStorage.getItem(AI_VIEW_MODE_KEY) === 'tree' ? 'tree' : 'list';
  } catch {
    return 'list';
  }
}

interface Props {
  locale: Locale;
  aiItems: AgentActivityItem[];
  snapshot?: ProjectSnapshot | null;
  activeAbsPath?: string;
  followAi: boolean;
  reviewedPaths: string[];
  projectRoots: string[];
  onToggleFollowAi: () => void;
  onToggleReviewed?: (absPath: string) => void;
  onOpenMultiBuffer: (mode: 'last-turn' | 'all-ai' | 'working') => void;
  onRollbackTurn: (items: AgentActivityItem[]) => void;
  onRollbackSingleFile: (item: AgentActivityItem) => void;
  onOpenAiItem: (item: AgentActivityItem, openSourceOnly?: boolean, preview?: boolean) => void;
  onStartNextUnreviewed: (unreviewedItems: AgentActivityItem[]) => void;
  onAttachPath?: (absPath: string, isDir: boolean, label: string) => void;
  onAskAiFile?: (item: AgentActivityItem) => void;
  onStartSessionHandoff?: () => void;
}

function isPathInsideRoot(target: string, root: string): boolean {
  const t = target.replace(/[\\/]+$/, '');
  const r = root.replace(/[\\/]+$/, '');
  if (!r) return false;
  return t === r || t.startsWith(`${r}/`) || t.startsWith(`${r}\\`);
}

function formatShortRelativeTime(ts: number, zh: boolean): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 45) return zh ? '刚刚' : 'now';
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function computeShortDir(absPath: string, roots: string[]): string {
  let rel = absPath;
  for (const root of roots) {
    const norm = root.replace(/[\\/]+$/, '');
    if (absPath.startsWith(`${norm}/`) || absPath.startsWith(`${norm}\\`)) {
      rel = absPath.slice(norm.length + 1);
      break;
    }
  }
  const normalized = rel.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '';
  return normalized.slice(0, idx);
}

export function resolveAiFileGitState(
  absPath: string,
  snapshot?: ProjectSnapshot | null,
): AiGitSyncState {
  if (!snapshot || !snapshot.repos || snapshot.repos.length === 0) return 'non-git';
  let inRepo = false;
  for (const r of snapshot.repos) {
    if (!isPathInsideRoot(absPath, r.repo.path)) continue;
    inRepo = true;
    if (r.conflicts.some((f) => f.absPath === absPath) || r.changes.some((f) => f.absPath === absPath)) {
      return 'uncommitted';
    }
    if (r.staged.some((f) => f.absPath === absPath)) {
      return 'staged';
    }
  }
  return inRepo ? 'committed' : 'non-git';
}

export function AiActivityPanel({
  locale,
  aiItems,
  snapshot,
  activeAbsPath,
  followAi,
  reviewedPaths,
  projectRoots,
  onToggleFollowAi,
  onToggleReviewed,
  onOpenMultiBuffer,
  onRollbackTurn,
  onRollbackSingleFile,
  onOpenAiItem,
  onStartNextUnreviewed,
  onAttachPath,
  onAskAiFile,
  onStartSessionHandoff,
}: Props): JSX.Element {
  const zh = locale === 'zh-CN';
  const [filterMode, setFilterMode] = useState<'edited' | 'uncommitted' | 'all'>('edited');
  const [showOtherProjects, setShowOtherProjects] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'tree'>(() => loadAiViewMode());
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  const switchViewMode = (next: 'list' | 'tree') => {
    setViewMode(next);
    try {
      localStorage.setItem(AI_VIEW_MODE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const dedupeAggregate = (list: AgentActivityItem[]): AggregatedAiFile[] => {
    const map = new Map<string, AgentActivityItem>();
    for (const it of list) {
      const prev = map.get(it.absPath);
      if (!prev) {
        map.set(it.absPath, it);
      } else {
        const prevScore = prev.action === 'read' ? 0 : 1;
        const curScore = it.action === 'read' ? 0 : 1;
        if (curScore > prevScore || (curScore === prevScore && it.ts > prev.ts)) {
          map.set(it.absPath, it);
        }
      }
    }
    const reviewedSet = new Set(reviewedPaths);
    return [...map.values()]
      .sort((a, b) => b.ts - a.ts)
      .map((item) => {
        const fileName = item.absPath.split(/[\\/]/).pop() || item.absPath;
        const relDir = computeShortDir(item.absPath, projectRoots);
        const badgeType = item.action;
        const badgeLabel =
          badgeType === 'create'
            ? zh ? '新' : 'N'
            : badgeType === 'edit'
              ? zh ? '改' : 'M'
              : zh ? '读' : 'R';
        const gitState = resolveAiFileGitState(item.absPath, snapshot);
        const inCurrentProject =
          projectRoots.length === 0 || projectRoots.some((r) => isPathInsideRoot(item.absPath, r));
        return {
          item,
          fileName,
          relDir,
          badgeType,
          badgeLabel,
          gitState,
          reviewed: reviewedSet.has(item.absPath),
          inCurrentProject,
        };
      });
  };

  const allAgg = useMemo(() => dedupeAggregate(aiItems), [aiItems, snapshot, reviewedPaths, projectRoots, zh]);
  const projectAgg = useMemo(() => allAgg.filter((x) => x.inCurrentProject), [allAgg]);
  const otherProjectCount = allAgg.length - projectAgg.length;

  const baseAgg = showOtherProjects ? allAgg : projectAgg;
  const editedList = useMemo(() => baseAgg.filter((x) => x.badgeType !== 'read'), [baseAgg]);
  const uncommittedList = useMemo(
    () => editedList.filter((x) => x.gitState === 'uncommitted' || x.gitState === 'staged'),
    [editedList],
  );
  const visibleList = filterMode === 'edited' ? editedList : filterMode === 'uncommitted' ? uncommittedList : baseAgg;

  const projectGroups = useMemo(
    () => groupAiFilesByProject(visibleList, snapshot, projectRoots),
    [visibleList, snapshot, projectRoots],
  );

  const treesByGroupId = useMemo(() => {
    if (viewMode !== 'tree') return new Map<string, AiTreeNode[]>();
    const map = new Map<string, AiTreeNode[]>();
    for (const g of projectGroups) {
      map.set(g.id, buildAiFileTree(g.files, g.id));
    }
    return map;
  }, [viewMode, projectGroups]);

  const showGroupHeaders = projectGroups.length > 1 || showOtherProjects || projectGroups.some((g) => g.isExternal);
  const canToggleCollapseAll = viewMode === 'tree' || projectGroups.length > 1;

  const allDirIds = useMemo(() => {
    const ids: string[] = [];
    for (const nodes of treesByGroupId.values()) {
      ids.push(...collectAiTreeDirIds(nodes));
    }
    return ids;
  }, [treesByGroupId]);

  const anyCollapsed = useMemo(() => {
    if (projectGroups.some((g) => collapsedGroups[g.id])) return true;
    if (viewMode === 'tree' && allDirIds.some((id) => collapsedDirs[id])) return true;
    return false;
  }, [projectGroups, collapsedGroups, viewMode, allDirIds, collapsedDirs]);

  const handleToggleCollapseAll = () => {
    if (anyCollapsed) {
      setCollapsedGroups({});
      setCollapsedDirs({});
    } else {
      if (viewMode === 'tree' && allDirIds.length > 0) {
        const nextDirs: Record<string, boolean> = {};
        for (const id of allDirIds) nextDirs[id] = true;
        setCollapsedDirs(nextDirs);
      } else {
        const nextGroups: Record<string, boolean> = {};
        for (const g of projectGroups) nextGroups[g.id] = true;
        setCollapsedGroups(nextGroups);
      }
    }
  };

  const reviewedCount = editedList.filter((x) => x.reviewed).length;
  const unreviewedItems = editedList.filter((x) => !x.reviewed).map((x) => x.item);
  const lastTurnEdited = useMemo(
    () => filterLastTurnAiItems(projectAgg.map((x) => x.item)),
    [projectAgg],
  );
  const rollbackableItems = useMemo(
    () =>
      editedList
        .filter((x) => x.gitState === 'uncommitted' || x.gitState === 'non-git')
        .map((x) => x.item),
    [editedList],
  );

  const headerMoreItems: CompactActionItem[] = [
    {
      id: 'multibuffer',
      label: zh ? '瀑布流总览 AI 改动' : 'MultiBuffer Overview',
      icon: <DiffIcon size={12} />,
      onClick: () => onOpenMultiBuffer(lastTurnEdited.length > 0 ? 'last-turn' : 'all-ai'),
    },
    ...(onStartSessionHandoff
      ? [
          {
            id: 'handoff',
            label: zh ? '无损交接至新对话' : 'Session Handoff',
            icon: <ExternalIcon size={12} />,
            onClick: onStartSessionHandoff,
          },
        ]
      : []),
    ...(rollbackableItems.length > 0
      ? [
          {
            id: 'rollback-turn',
            label: zh ? `回滚未提交改动 (${rollbackableItems.length})` : `Rollback Uncommitted (${rollbackableItems.length})`,
            icon: <UndoIcon size={12} />,
            danger: true,
            separatorBefore: true,
            onClick: () => onRollbackTurn(rollbackableItems),
          },
        ]
      : []),
  ];

  const listRef = useRef<HTMLDivElement>(null);
  const [focusedAbsPath, setFocusedAbsPath] = useState<string | null>(null);
  const flatVisibleFiles = useMemo(() => projectGroups.flatMap((g) => g.files), [projectGroups]);

  useEffect(() => {
    if (!activeAbsPath) return;
    const grp = projectGroups.find((g) => g.files.some((f) => f.item.absPath === activeAbsPath));
    if (grp) {
      setCollapsedGroups((prev) => (prev[grp.id] ? { ...prev, [grp.id]: false } : prev));
      setCollapsedDirs((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          if (k.startsWith(`${grp.id}:`) && next[k]) {
            next[k] = false;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    const raf = requestAnimationFrame(() => {
      const container = listRef.current;
      if (!container) return;
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(activeAbsPath)
        : activeAbsPath.replace(/"/g, '\\"');
      const el = container.querySelector(`[data-ai-abs-path="${escaped}"]`) as HTMLElement | null;
      el?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [viewMode, activeAbsPath]);

  const handleListKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
      return;
    }
    if (flatVisibleFiles.length === 0) return;
    const currentPath = focusedAbsPath || activeAbsPath || flatVisibleFiles[0]?.item.absPath;
    const curIdx = Math.max(0, flatVisibleFiles.findIndex((f) => f.item.absPath === currentPath));
    const scrollToPath = (p: string) => {
      requestAnimationFrame(() => {
        const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(p)
          : p.replace(/"/g, '\\"');
        const el = listRef.current?.querySelector(`[data-ai-abs-path="${escaped}"]`) as HTMLElement | null;
        el?.scrollIntoView({ block: 'nearest' });
      });
    };
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const next = flatVisibleFiles[(curIdx + delta + flatVisibleFiles.length) % flatVisibleFiles.length];
      if (next) {
        setFocusedAbsPath(next.item.absPath);
        onOpenAiItem(next.item, next.badgeType === 'read', true);
        scrollToPath(next.item.absPath);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const cur = flatVisibleFiles[curIdx];
      if (cur) onOpenAiItem(cur.item, cur.badgeType === 'read', false);
    } else if (e.key === 'v' || e.key === 'V') {
      e.preventDefault();
      const cur = flatVisibleFiles[curIdx];
      if (cur && cur.badgeType !== 'read' && onToggleReviewed) {
        const wasReviewed = cur.reviewed;
        onToggleReviewed(cur.item.absPath);
        if (!wasReviewed) {
          const remaining = flatVisibleFiles.filter((f) => !f.reviewed && f.item.absPath !== cur.item.absPath);
          const nextUnrev = remaining.find((_, i) => flatVisibleFiles.indexOf(remaining[i]) > curIdx) ?? remaining[0];
          if (nextUnrev) {
            setFocusedAbsPath(nextUnrev.item.absPath);
            onOpenAiItem(nextUnrev.item, nextUnrev.badgeType === 'read', true);
            scrollToPath(nextUnrev.item.absPath);
          }
        }
      }
    } else if (e.key === 'j' || e.key === 'k') {
      e.preventDefault();
      const unrev = flatVisibleFiles.filter((f) => !f.reviewed);
      if (unrev.length === 0) return;
      const uIdx = unrev.findIndex((f) => f.item.absPath === currentPath);
      const delta = e.key === 'j' ? 1 : -1;
      const next = uIdx === -1
        ? (delta > 0 ? unrev[0] : unrev[unrev.length - 1])
        : unrev[(uIdx + delta + unrev.length) % unrev.length];
      if (next) {
        setFocusedAbsPath(next.item.absPath);
        onOpenAiItem(next.item, next.badgeType === 'read', true);
        scrollToPath(next.item.absPath);
      }
    }
  };

  const renderGitStatePill = (state: AiGitSyncState, badgeType: 'edit' | 'create' | 'read') => {
    if (badgeType === 'read') return null;
    if (state === 'uncommitted') {
      return <span class="ai-git-pill uncommitted">{zh ? '未提交' : 'Dirty'}</span>;
    }
    if (state === 'staged') {
      return <span class="ai-git-pill staged">{zh ? '已暂存' : 'Staged'}</span>;
    }
    if (state === 'committed') {
      return (
        <span
          class="ai-git-pill committed"
          data-tip={zh ? '代码已提交，点击将自动展示该次提交的真实前后对比' : 'Committed — click to view commit diff'}
        >
          {zh ? '已提交' : 'Committed'}
        </span>
      );
    }
    return null;
  };

  const renderFileRow = (entry: GroupedAiFileItem, depth: number, inTreeMode: boolean): JSX.Element => {
    const canRollback =
      entry.badgeType !== 'read' &&
      (entry.gitState === 'uncommitted' || entry.gitState === 'non-git');
    const compactItems: CompactActionItem[] = [
      {
        id: 'open-diff',
        label:
          entry.badgeType === 'read'
            ? zh ? '打开文件' : 'Open File'
            : entry.gitState === 'committed'
              ? zh ? '查看提交 Diff' : 'View Commit Diff'
              : zh ? '查看 Diff' : 'View Diff',
        icon: <DiffIcon size={12} />,
        onClick: () => onOpenAiItem(entry.item, entry.badgeType === 'read', true),
      },
      {
        id: 'open-source',
        label: zh ? '打开源码' : 'Open Source',
        icon: <ExternalIcon size={12} />,
        onClick: () => onOpenAiItem(entry.item, true, false),
      },
      ...(onAttachPath
        ? [
            {
              id: 'attach',
              label: zh ? '挂入 Antigravity 对话' : 'Attach to Chat',
              icon: <PaperclipIcon size={12} />,
              onClick: () => onAttachPath(entry.item.absPath, false, entry.fileName),
            },
          ]
        : []),
      ...(onAskAiFile && entry.badgeType !== 'read'
        ? [
            {
              id: 'ask-ai',
              label: zh ? '让 AI 解释/复核改动' : 'Ask AI about Change',
              icon: <SparklesIcon size={12} />,
              onClick: () => onAskAiFile(entry.item),
            },
          ]
        : []),
      ...(canRollback
        ? [
            {
              id: 'rollback',
              label: zh ? '回退此文件' : 'Revert This File',
              icon: <UndoIcon size={12} />,
              danger: true,
              separatorBefore: true,
              onClick: () => onRollbackSingleFile(entry.item),
            },
          ]
        : []),
    ];

    const padLeft = inTreeMode ? Math.min(depth * 10, 72) + 8 : showGroupHeaders ? 14 : 8;
    const displayDir = inTreeMode ? '' : entry.relDirInGroup;

    const isActiveRow = entry.item.absPath === activeAbsPath || entry.item.absPath === focusedAbsPath;

    return (
      <div
        key={entry.item.absPath}
        data-ai-abs-path={entry.item.absPath}
        class={`tree-row ai-file-row ${entry.reviewed ? 'reviewed' : ''} ${isActiveRow ? 'active-review-row' : ''}`}
        style={{ paddingLeft: `${padLeft}px` }}
        data-tip={`${entry.item.absPath}${entry.gitState === 'committed' ? (zh ? '\n已提交：点击自动对比该次提交前后差异' : '\nCommitted: opens commit diff') : ''}${zh ? '\n单击临时预览 · 双击常驻打开' : '\nClick to preview · Double-click to keep open'}`}
        draggable
        onDragStart={(e) => {
          setInternalDragActive(true);
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'copyMove';
            setCrossWindowFileDrag(
              e.dataTransfer,
              [{ absPath: entry.item.absPath, label: entry.fileName }],
              {
                mime: AGY_DRAG_MIME,
                data: JSON.stringify({ source: 'tree', absPath: entry.item.absPath }),
              },
            );
          }
        }}
        onDragEnd={() => setInternalDragActive(false)}
        onClick={() => onOpenAiItem(entry.item, entry.badgeType === 'read', true)}
        onDblClick={() => onOpenAiItem(entry.item, entry.badgeType === 'read', false)}
      >
        {entry.badgeType !== 'read' && onToggleReviewed ? (
          <button
            type="button"
            class={`ai-review-check-btn ${entry.reviewed ? 'checked' : ''}`}
            data-tip={entry.reviewed ? (zh ? '取消已阅标记' : 'Mark unreviewed') : (zh ? '标记已阅' : 'Mark reviewed')}
            onClick={(e) => {
              e.stopPropagation();
              onToggleReviewed(entry.item.absPath);
            }}
          >
            {entry.reviewed ? <CheckIcon size={10} /> : <span class="ai-review-dot" />}
          </button>
        ) : (
          <span class={`ai-action-badge ${entry.badgeType}`}>{entry.badgeLabel}</span>
        )}
        {inTreeMode && <FileIcon name={entry.fileName} />}
        <span class="file-label-pair ai-file-meta">
          <span class="file-label-name ai-file-name">{entry.fileName}</span>
          {displayDir && <span class="file-label-path ai-file-dir">{displayDir}</span>}
        </span>
        <span class="ai-file-right">
          {renderGitStatePill(entry.gitState, entry.badgeType)}
          <span class="ai-file-time">{formatShortRelativeTime(entry.item.ts, zh)}</span>
        </span>
        <span class="tree-row-actions ai-file-hover-actions" onClick={(e) => e.stopPropagation()}>
          <span class="row-actions-inline">
            {onAttachPath && (
              <button
                type="button"
                class="tab-icon-btn at-btn"
                data-tip={zh ? '挂入 Antigravity 对话' : 'Attach to Chat'}
                onClick={(e) => {
                  e.stopPropagation();
                  onAttachPath(entry.item.absPath, false, entry.fileName);
                }}
              >
                <PaperclipIcon size={11} />
              </button>
            )}
            <button
              type="button"
              class="tab-icon-btn"
              data-tip={zh ? '打开源码' : 'Open Source'}
              onClick={(e) => {
                e.stopPropagation();
                onOpenAiItem(entry.item, true, false);
              }}
            >
              <ExternalIcon size={11} />
            </button>
            {canRollback && (
              <button
                type="button"
                class="tab-icon-btn danger"
                data-tip={zh ? '回退此文件' : 'Revert This File'}
                onClick={(e) => {
                  e.stopPropagation();
                  onRollbackSingleFile(entry.item);
                }}
              >
                <UndoIcon size={11} />
              </button>
            )}
          </span>
          <span class="row-actions-compact">
            <CompactActionMenu items={compactItems} title={zh ? '更多操作' : 'More Actions'} />
          </span>
        </span>
      </div>
    );
  };

  const renderTreeNodes = (nodes: AiTreeNode[], depth: number): JSX.Element[] => {
    const out: JSX.Element[] = [];
    for (const node of nodes) {
      if (node.isDir) {
        const isCollapsed = !!collapsedDirs[node.id];
        const padLeft = Math.min(depth * 10, 72) + 8;
        out.push(
          <div
            key={node.id}
            class="tree-row ai-tree-dir-row"
            style={{ paddingLeft: `${padLeft}px` }}
            data-tip={node.fullRelPath}
            onClick={() => setCollapsedDirs((prev) => ({ ...prev, [node.id]: !prev[node.id] }))}
          >
            <ChevronIcon open={!isCollapsed} />
            <FolderIcon open={!isCollapsed} />
            <span class="file-label-pair">
              <span class="file-label-name ai-tree-dir-name">{node.name}</span>
            </span>
          </div>,
        );
        if (!isCollapsed && node.children) {
          out.push(...renderTreeNodes(node.children, depth + 1));
        }
      } else if (node.file) {
        out.push(renderFileRow(node.file, depth, true));
      }
    }
    return out;
  };

  const renderGroupSection = (group: AiProjectGroup): JSX.Element => {
    const isCollapsed = !!collapsedGroups[group.id];
    const countLabel =
      filterMode === 'edited'
        ? `${group.reviewedCount}/${group.files.length}`
        : String(group.files.length);

    return (
      <div key={group.id} class={`ai-project-group ${group.isExternal ? 'external' : ''}`}>
        {showGroupHeaders && (
          <div
            class="ai-project-group-header"
            data-tip={group.rootPath || group.name}
            onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.id]: !prev[group.id] }))}
          >
            <ChevronIcon open={!isCollapsed} />
            {group.color && <span class="repo-dot" style={{ background: group.color }} />}
            <span class="file-label-pair">
              <span class="file-label-name ai-project-group-name">{group.name}</span>
              {group.branch && <span class="file-label-path ai-project-group-branch">{group.branch}</span>}
              {group.isExternal && (
                <span class="file-label-path ai-project-group-ext">{zh ? '外部' : 'External'}</span>
              )}
            </span>
            <span class="ai-project-group-count">{countLabel}</span>
          </div>
        )}
        {!isCollapsed &&
          (viewMode === 'tree'
            ? renderTreeNodes(treesByGroupId.get(group.id) || [], showGroupHeaders ? 1 : 0)
            : group.files.map((entry) => renderFileRow(entry, 0, false)))}
      </div>
    );
  };

  return (
    <div class="ai-panel">
      {/* Compact single-row header */}
      <div class="sidebar-header ai-panel-header">
        <span class="sidebar-title">{zh ? 'AI 改动' : 'AI Changes'}</span>
        <div class="ai-panel-actions">
          <button
            type="button"
            class={`ai-follow-pill ${followAi ? 'active' : ''}`}
            data-tip={zh ? '开启后 AI 编辑文件时自动弹出 Diff 视图' : 'Auto-open Diff on AI edits'}
            onClick={onToggleFollowAi}
          >
            <SparklesIcon size={11} />
            <span>{zh ? '跟随' : 'Follow'}</span>
          </button>
          <span class="header-actions-inline">
            <button
              type="button"
              class="icon-btn"
              data-tip={zh ? '瀑布流总览 AI 改动' : 'MultiBuffer Overview'}
              onClick={() => onOpenMultiBuffer(lastTurnEdited.length > 0 ? 'last-turn' : 'all-ai')}
            >
              <DiffIcon size={13} />
            </button>
            {onStartSessionHandoff && (
              <button
                type="button"
                class="icon-btn"
                data-tip={zh ? '生成无损交接包并在新对话无缝续跑' : 'Session Handoff to New Chat'}
                onClick={onStartSessionHandoff}
              >
                <ExternalIcon size={13} />
              </button>
            )}
            {rollbackableItems.length > 0 && (
              <button
                type="button"
                class="icon-btn"
                data-tip={zh ? `回滚 ${rollbackableItems.length} 个未提交的 AI 改动文件` : 'Rollback Uncommitted AI Changes'}
                onClick={() => onRollbackTurn(rollbackableItems)}
              >
                <UndoIcon size={13} />
              </button>
            )}
          </span>
          <span class="header-actions-compact">
            <CompactActionMenu items={headerMoreItems} title={zh ? 'AI 改动操作' : 'AI Actions'} />
          </span>
        </div>
      </div>

      {/* 3-segment clean filter bar + view mode toggle */}
      <div class="ai-panel-filter-row">
        <div class="ai-panel-filter-bar tri">
          <button
            type="button"
            class={`ai-filter-btn ${filterMode === 'edited' ? 'active' : ''}`}
            onClick={() => setFilterMode('edited')}
          >
            {zh ? '已改动' : 'Edited'} ({editedList.length})
          </button>
          <button
            type="button"
            class={`ai-filter-btn ${filterMode === 'uncommitted' ? 'active' : ''}`}
            onClick={() => setFilterMode('uncommitted')}
          >
            {zh ? '未提交' : 'Dirty'} ({uncommittedList.length})
          </button>
          <button
            type="button"
            class={`ai-filter-btn ${filterMode === 'all' ? 'active' : ''}`}
            onClick={() => setFilterMode('all')}
          >
            {zh ? '足迹' : 'All'} ({projectAgg.length})
          </button>
        </div>
        <div class="ai-view-controls">
          <button
            type="button"
            class={`icon-btn ai-view-btn ${viewMode === 'list' ? 'active' : ''}`}
            data-tip={zh ? '列表视图（按项目分组）' : 'List View (Grouped by Project)'}
            onClick={() => switchViewMode('list')}
          >
            <ListIcon size={12} />
          </button>
          <button
            type="button"
            class={`icon-btn ai-view-btn ${viewMode === 'tree' ? 'active' : ''}`}
            data-tip={zh ? '文件树视图（按项目分组 + 目录树）' : 'Tree View (Grouped by Project)'}
            onClick={() => switchViewMode('tree')}
          >
            <TreeViewIcon size={12} />
          </button>
          {canToggleCollapseAll && (
            <button
              type="button"
              class="icon-btn ai-view-btn"
              data-tip={anyCollapsed ? (zh ? '展开全部分组/目录' : 'Expand All') : (zh ? '折叠全部分组/目录' : 'Collapse All')}
              onClick={handleToggleCollapseAll}
            >
              <CollapseFoldersIcon size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Clean review bar */}
      {editedList.length > 0 && (
        <div class="ai-review-progress">
          <span class="ai-review-progress-text">
            {zh
              ? `已阅 ${reviewedCount}/${editedList.length}`
              : `${reviewedCount}/${editedList.length} done`}
          </span>
          <div class="ai-review-progress-actions">
            <button
              type="button"
              class="ai-next-review-btn subtle"
              data-tip={zh ? '以瀑布流一次审阅所有改动（已提交文件也自动显示真实对比）' : 'Open MultiBuffer Diff'}
              onClick={() => onOpenMultiBuffer(lastTurnEdited.length > 0 ? 'last-turn' : 'all-ai')}
            >
              {zh ? '瀑布流' : 'All Diff'}
            </button>
            <button
              type="button"
              class="ai-next-review-btn"
              disabled={unreviewedItems.length === 0}
              onClick={() => onStartNextUnreviewed(unreviewedItems)}
            >
              {unreviewedItems.length > 0
                ? zh ? '逐个审阅' : 'Review'
                : zh ? '全部已阅' : 'Done'}
            </button>
          </div>
        </div>
      )}

      {/* Grouped File list / tree */}
      <div
        ref={listRef}
        class="sidebar-scroll ai-panel-list"
        tabIndex={0}
        onKeyDown={handleListKeyDown}
      >
        {visibleList.length === 0 ? (
          <div class="ai-panel-empty">
            <SparklesIcon size={18} />
            <div class="ai-panel-empty-title">
              {filterMode === 'uncommitted'
                ? zh ? '当前项目 AI 改动均已提交' : 'All AI edits are committed'
                : zh ? '暂无近期 AI 文件改动' : 'No recent AI file changes'}
            </div>
            <div class="ai-panel-empty-sub">
              {filterMode === 'uncommitted' && editedList.length > 0
                ? zh
                  ? '切回「已改动」即可直接回看已提交文件的真实前后 Diff'
                  : 'Switch to Edited to inspect committed diffs'
                : zh
                  ? '当 Agent 编辑或创建当前项目文件时，将自动聚合在此处'
                  : 'Files modified by the Agent will appear here automatically'}
            </div>
          </div>
        ) : (
          projectGroups.map(renderGroupSection)
        )}

        {otherProjectCount > 0 && (
          <button
            type="button"
            class="ai-other-projects-toggle"
            onClick={() => setShowOtherProjects((v) => !v)}
          >
            {showOtherProjects
              ? zh ? '隐藏其他项目的 AI 足迹' : 'Hide other projects'
              : zh ? `显示其他项目的 ${otherProjectCount} 条 AI 足迹` : `Show ${otherProjectCount} from other projects`}
          </button>
        )}
      </div>
    </div>
  );
}
