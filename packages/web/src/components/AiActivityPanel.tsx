import { useMemo, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { AgentActivityItem, Locale } from '@shared/types';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import { CompactActionMenu, type CompactActionItem } from './CompactActionMenu';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { filterLastTurnAiItems } from './MultiBufferDiff';
import {
  CheckIcon,
  DiffIcon,
  ExternalIcon,
  SparklesIcon,
  UndoIcon,
} from './Icons';

interface Props {
  locale: Locale;
  aiItems: AgentActivityItem[];
  followAi: boolean;
  reviewedPaths: string[];
  projectRoots: string[];
  onToggleFollowAi: () => void;
  onOpenMultiBuffer: (mode: 'last-turn' | 'all-ai' | 'working') => void;
  onRollbackTurn: (items: AgentActivityItem[]) => void;
  onRollbackSingleFile: (item: AgentActivityItem) => void;
  onOpenAiItem: (item: AgentActivityItem, openSourceOnly?: boolean) => void;
  onStartNextUnreviewed: (unreviewedItems: AgentActivityItem[]) => void;
  onStartSessionHandoff?: () => void;
}

interface AggregatedAiFile {
  item: AgentActivityItem;
  fileName: string;
  relDir: string;
  badgeType: 'edit' | 'create' | 'read';
  badgeLabel: string;
  reviewed: boolean;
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

export function AiActivityPanel({
  locale,
  aiItems,
  followAi,
  reviewedPaths,
  projectRoots,
  onToggleFollowAi,
  onOpenMultiBuffer,
  onRollbackTurn,
  onRollbackSingleFile,
  onOpenAiItem,
  onStartNextUnreviewed,
  onStartSessionHandoff,
}: Props): JSX.Element {
  const zh = locale === 'zh-CN';
  const lastTurnItems = useMemo(() => filterLastTurnAiItems(aiItems), [aiItems]);
  const [filterMode, setFilterMode] = useState<'last-turn' | 'all'>('last-turn');

  const effectiveMode: 'last-turn' | 'all' =
    filterMode === 'last-turn' && lastTurnItems.length === 0 && aiItems.length > 0
      ? 'all'
      : filterMode;

  const dedupeAggregate = (list: AgentActivityItem[]): AggregatedAiFile[] => {
    const map = new Map<string, AgentActivityItem>();
    for (const it of list) {
      const prev = map.get(it.absPath);
      if (!prev) {
        map.set(it.absPath, it);
      } else {
        // Prefer edit/create over read, and latest ts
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
        const badgeType: 'edit' | 'create' | 'read' =
          item.action === 'create' ? 'create' : item.action === 'read' ? 'read' : 'edit';
        const badgeLabel =
          badgeType === 'create'
            ? zh
              ? '新'
              : 'A'
            : badgeType === 'read'
              ? zh
                ? '读'
                : 'R'
              : zh
                ? '改'
                : 'M';
        return {
          item,
          fileName,
          relDir,
          badgeType,
          badgeLabel,
          reviewed: reviewedSet.has(item.absPath),
        };
      });
  };

  const lastTurnAgg = useMemo(() => dedupeAggregate(lastTurnItems), [lastTurnItems, reviewedPaths, projectRoots, zh]);
  const allAgg = useMemo(() => dedupeAggregate(aiItems), [aiItems, reviewedPaths, projectRoots, zh]);
  const visibleList = effectiveMode === 'last-turn' ? lastTurnAgg : allAgg;

  const editableItems = useMemo(
    () => visibleList.filter((x) => x.badgeType !== 'read'),
    [visibleList],
  );
  const reviewedCount = useMemo(
    () => editableItems.filter((x) => x.reviewed).length,
    [editableItems],
  );
  const unreviewedItems = useMemo(
    () => editableItems.filter((x) => !x.reviewed).map((x) => x.item),
    [editableItems],
  );
  const rollbackableTurnItems = useMemo(
    () => (lastTurnAgg.length > 0 ? lastTurnAgg : allAgg).filter((x) => x.badgeType !== 'read').map((x) => x.item),
    [lastTurnAgg, allAgg],
  );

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
          <button
            type="button"
            class="icon-btn"
            data-tip={zh ? '瀑布流总览本轮 AI 改动' : 'MultiBuffer Overview'}
            onClick={() => onOpenMultiBuffer(lastTurnItems.length > 0 ? 'last-turn' : 'all-ai')}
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
          <button
            type="button"
            class="icon-btn"
            disabled={rollbackableTurnItems.length === 0}
            data-tip={zh ? '一键回滚本轮 AI 改动' : 'Rollback Last AI Turn'}
            onClick={() => {
              if (rollbackableTurnItems.length > 0) {
                onRollbackTurn(rollbackableTurnItems);
              }
            }}
          >
            <UndoIcon size={13} />
          </button>
        </div>
      </div>

      {/* Segmented filter bar */}
      <div class="ai-panel-filter-bar">
        <button
          type="button"
          class={`ai-filter-btn ${effectiveMode === 'last-turn' ? 'active' : ''}`}
          onClick={() => setFilterMode('last-turn')}
        >
          {zh ? '本轮' : 'Turn'} ({lastTurnAgg.length})
        </button>
        <button
          type="button"
          class={`ai-filter-btn ${effectiveMode === 'all' ? 'active' : ''}`}
          onClick={() => setFilterMode('all')}
        >
          {zh ? '全部' : 'All'} ({allAgg.length})
        </button>
      </div>

      {/* Review progress bar */}
      {editableItems.length > 0 && (
        <div class="ai-review-progress">
          <span class="ai-review-progress-text">
            {zh
              ? `已审阅 ${reviewedCount} / ${editableItems.length}`
              : `Reviewed ${reviewedCount} / ${editableItems.length}`}
          </span>
          <button
            type="button"
            class="ai-next-review-btn"
            disabled={unreviewedItems.length === 0}
            onClick={() => onStartNextUnreviewed(unreviewedItems)}
          >
            {unreviewedItems.length > 0
              ? zh
                ? '下一未审 →'
                : 'Next →'
              : zh
                ? '全部已审'
                : 'All Done'}
          </button>
        </div>
      )}

      {/* File list */}
      <div class="sidebar-scroll ai-panel-list">
        {visibleList.length === 0 ? (
          <div class="ai-panel-empty">
            <SparklesIcon size={18} />
            <div class="ai-panel-empty-title">
              {zh ? '暂无近期 AI 文件改动' : 'No recent AI file changes'}
            </div>
            <div class="ai-panel-empty-sub">
              {zh
                ? '当 Agent 读取或修改当前工作区文件时，改动将自动聚合在此处'
                : 'Files read or modified by the Agent will appear here automatically'}
            </div>
          </div>
        ) : (
          visibleList.map((entry) => {
            const compactItems: CompactActionItem[] = [
              {
                id: 'open-diff',
                label: entry.badgeType === 'read' ? (zh ? '打开文件' : 'Open File') : (zh ? '查看 Diff' : 'View Diff'),
                icon: <DiffIcon size={12} />,
                onClick: () => onOpenAiItem(entry.item, entry.badgeType === 'read'),
              },
              {
                id: 'open-source',
                label: zh ? '打开源码' : 'Open Source',
                icon: <ExternalIcon size={12} />,
                onClick: () => onOpenAiItem(entry.item, true),
              },
              ...(entry.badgeType !== 'read'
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
            return (
              <div
                key={entry.item.absPath}
                class={`tree-row ai-file-row ${entry.reviewed ? 'reviewed' : ''}`}
                data-tip={entry.item.absPath}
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
                onClick={() => onOpenAiItem(entry.item, entry.badgeType === 'read')}
              >
                <span class={`ai-action-badge ${entry.badgeType}`}>{entry.badgeLabel}</span>
                <span class="ai-file-meta">
                  <span class="ai-file-name">{entry.fileName}</span>
                  {entry.relDir && <span class="ai-file-dir">{entry.relDir}</span>}
                </span>
                <span class="ai-file-right">
                  {entry.reviewed && (
                    <span class="ai-reviewed-check" data-tip={zh ? '已审阅' : 'Reviewed'}>
                      <CheckIcon size={11} />
                    </span>
                  )}
                  <span class="ai-file-time">{formatShortRelativeTime(entry.item.ts, zh)}</span>
                </span>
                <span class="tree-row-actions ai-file-hover-actions" onClick={(e) => e.stopPropagation()}>
                  <span class="row-actions-inline">
                    <button
                      type="button"
                      class="tab-icon-btn"
                      data-tip={zh ? '打开源码' : 'Open Source'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAiItem(entry.item, true);
                      }}
                    >
                      <ExternalIcon size={11} />
                    </button>
                    {entry.badgeType !== 'read' && (
                      <button
                        type="button"
                        class="tab-icon-btn"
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
          })
        )}
      </div>
    </div>
  );
}
