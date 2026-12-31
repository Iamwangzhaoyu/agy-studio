import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import type { InlineReviewComment } from '../utils/inlineComments';
import { AlertTriangleIcon, CheckIcon, SparklesIcon, TrashIcon, UndoIcon, XIcon } from './Icons';

export interface AiLspCheckError {
  absPath: string;
  fileName: string;
  line: number;
  col: number;
  message: string;
  source?: string;
}

export interface ActiveReviewQueueInfo {
  currentIndex: number;
  total: number;
  fileName: string;
  isCurrentReviewed: boolean;
  onPrev: () => void;
  onNext: () => void;
  onMarkCurrentReviewed: () => void;
  onExit: () => void;
}

interface Props {
  locale: Locale;
  remainingFiles: number;
  totalFiles: number;
  canUndoAll?: boolean;
  activeQueue?: ActiveReviewQueueInfo | null;
  lspErrors: AiLspCheckError[];
  redoToken: string | null;
  pendingReviewCount?: number;
  pendingReviewComments?: InlineReviewComment[];
  onJumpToComment?: (comment: InlineReviewComment) => void;
  onDeleteReviewComment?: (id: string) => void;
  onClearAllReviewComments?: () => void;
  onSubmitBatchReview?: () => void;
  onAcceptAll: () => void;
  onUndoAll: () => void;
  onRedoLastUndo: () => void;
  onNextUnreviewed: () => void;
  onFixLspErrors: () => void;
}

/**
 * Unified, restrained bottom-center AI Review Capsule.
 * Merges the old top review bar and bottom capsule into one refined Liquid Glass surface.
 */
export function AiReviewCapsule({
  locale,
  remainingFiles,
  totalFiles,
  canUndoAll = true,
  activeQueue,
  lspErrors,
  redoToken,
  pendingReviewCount = 0,
  pendingReviewComments = [],
  onJumpToComment,
  onDeleteReviewComment,
  onClearAllReviewComments,
  onSubmitBatchReview,
  onAcceptAll,
  onUndoAll,
  onRedoLastUndo,
  onNextUnreviewed,
  onFixLspErrors,
}: Props): JSX.Element | null {
  const zh = locale === 'zh-CN';
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const popoverWrapRef = useRef<HTMLSpanElement>(null);

  const effectiveCount = pendingReviewComments.length > 0 ? pendingReviewComments.length : pendingReviewCount;
  const hasQueue = Boolean(activeQueue && activeQueue.total > 0);
  const hasReviewWork = remainingFiles > 0;
  const hasErrors = lspErrors.length > 0;
  const hasPendingComments = effectiveCount > 0;

  useEffect(() => {
    if (!hasPendingComments && popoverOpen) {
      setPopoverOpen(false);
      setConfirmClearAll(false);
    }
  }, [hasPendingComments, popoverOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (popoverWrapRef.current && !popoverWrapRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
        setConfirmClearAll(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPopoverOpen(false);
        setConfirmClearAll(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [popoverOpen]);

  const groupedComments = useMemo(() => {
    const map = new Map<string, { absPath: string; relPath: string; items: InlineReviewComment[] }>();
    for (const c of pendingReviewComments) {
      const existing = map.get(c.absPath);
      if (existing) existing.items.push(c);
      else map.set(c.absPath, { absPath: c.absPath, relPath: c.relPath || c.absPath, items: [c] });
    }
    return Array.from(map.values());
  }, [pendingReviewComments]);

  if (!hasQueue && !hasReviewWork && !hasErrors && !redoToken && !hasPendingComments) {
    return null;
  }

  return (
    <div class="ai-review-capsule" role="region" aria-label={zh ? 'AI 改动审阅操作栏' : 'AI Review Controls'}>
      {hasQueue && activeQueue ? (
        <>
          <span class="ai-capsule-counter">
            {activeQueue.currentIndex + 1}/{activeQueue.total}
          </span>
          <span class="ai-capsule-filename" title={activeQueue.fileName}>
            {activeQueue.fileName}
          </span>
          <button
            type="button"
            class="ai-capsule-btn"
            data-tip={zh ? '上一个 AI 改动文件' : 'Previous file'}
            onClick={activeQueue.onPrev}
          >
            {zh ? '上一个' : 'Prev'}
          </button>
          <button
            type="button"
            class="ai-capsule-btn"
            data-tip={zh ? '下一个 AI 改动文件' : 'Next file'}
            onClick={activeQueue.onNext}
          >
            {zh ? '下一个' : 'Next'}
          </button>
          <button
            type="button"
            class="ai-capsule-btn accept"
            data-tip={zh ? '标记当前文件已阅并自动跳转下一个' : 'Mark reviewed & next'}
            onClick={activeQueue.onMarkCurrentReviewed}
          >
            <CheckIcon size={11} />
            <span>
              {activeQueue.isCurrentReviewed
                ? zh ? '已阅 · 下一个' : 'Next'
                : zh ? '已阅' : 'Reviewed'}
            </span>
          </button>
          <button
            type="button"
            class="ai-capsule-icon-btn"
            data-tip={zh ? '退出审阅队列' : 'Exit review queue'}
            onClick={activeQueue.onExit}
          >
            <XIcon size={11} />
          </button>
        </>
      ) : (
        hasReviewWork && (
          <>
            <span class="ai-capsule-counter">
              {zh ? `${remainingFiles}/${totalFiles} 待审阅` : `${remainingFiles}/${totalFiles} to review`}
            </span>
            <button
              type="button"
              class="ai-capsule-btn primary"
              data-tip={zh ? '逐个打开未审阅的 AI 改动 Diff' : 'Review next unreviewed file'}
              onClick={onNextUnreviewed}
            >
              <span>{zh ? '下一处' : 'Next'}</span>
            </button>
            <button
              type="button"
              class="ai-capsule-btn accept"
              data-tip={zh ? '将本轮所有 AI 修改标记为已审阅并接受' : 'Accept all AI changes'}
              onClick={onAcceptAll}
            >
              <CheckIcon size={11} />
              <span>{zh ? '全部接受' : 'Accept'}</span>
            </button>
            {canUndoAll && (
              <button
                type="button"
                class="ai-capsule-btn danger"
                data-tip={zh ? '一键安全回滚本轮未提交的 AI 文件修改（支持重做恢复）' : 'Undo AI changes'}
                onClick={onUndoAll}
              >
                <UndoIcon size={11} />
                <span>{zh ? '撤销' : 'Undo'}</span>
              </button>
            )}
          </>
        )
      )}

      {hasPendingComments && onSubmitBatchReview && (
        <span class="ai-capsule-review-group" ref={popoverWrapRef}>
          {popoverOpen && groupedComments.length > 0 && (
            <div class="ai-capsule-review-popover" role="dialog" aria-label={zh ? '待返工批注清单' : 'Pending Review Comments'}>
              <div class="ai-capsule-popover-head">
                <span>{zh ? `待返工批注 (${effectiveCount})` : `Pending Comments (${effectiveCount})`}</span>
                {onClearAllReviewComments && (
                  <button
                    type="button"
                    class={`ai-capsule-popover-clear ${confirmClearAll ? 'danger' : ''}`}
                    onClick={() => {
                      if (!confirmClearAll) {
                        setConfirmClearAll(true);
                        return;
                      }
                      setConfirmClearAll(false);
                      setPopoverOpen(false);
                      onClearAllReviewComments();
                    }}
                  >
                    <TrashIcon size={10} />
                    <span>{confirmClearAll ? (zh ? '确认清空' : 'Confirm') : (zh ? '清空全部' : 'Clear All')}</span>
                  </button>
                )}
              </div>
              <div class="ai-capsule-popover-body">
                {groupedComments.map((grp) => {
                  const base = grp.relPath.split(/[\\/]/).pop() || grp.relPath;
                  const dir = grp.relPath.includes('/') ? grp.relPath.slice(0, grp.relPath.lastIndexOf('/')) : '';
                  return (
                    <div key={grp.absPath} class="ai-capsule-popover-group">
                      <div class="ai-capsule-popover-file file-label-pair" title={grp.relPath}>
                        <span class="file-label-name">{base}</span>
                        {dir && <span class="file-label-path">{dir}</span>}
                      </div>
                      {grp.items.map((c) => {
                        const range = c.endLine > c.startLine ? `L${c.startLine}-L${c.endLine}` : `L${c.startLine}`;
                        return (
                          <div
                            key={c.id}
                            class="ai-capsule-popover-item"
                            onClick={() => {
                              onJumpToComment?.(c);
                              setPopoverOpen(false);
                            }}
                          >
                            <span class="ai-capsule-popover-line">{range}</span>
                            <span class="ai-capsule-popover-text" title={c.text}>{c.text}</span>
                            {onDeleteReviewComment && (
                              <button
                                type="button"
                                class="tab-icon-btn"
                                data-tip={zh ? '删除该批注' : 'Delete comment'}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDeleteReviewComment(c.id);
                                }}
                              >
                                <XIcon size={10} />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <button
            type="button"
            class={`ai-capsule-review-badge ${popoverOpen ? 'active' : ''}`}
            data-tip={zh ? '点击展开或收起待返工批注清单' : 'Toggle pending comments list'}
            onClick={() => {
              setPopoverOpen((v) => !v);
              setConfirmClearAll(false);
            }}
          >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
              <path
                d="M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6.5L3 14.5v-2H2.5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linejoin="round"
              />
            </svg>
            <span>{zh ? `待返工批注 (${effectiveCount})` : `Pending (${effectiveCount})`}</span>
          </button>
          <button
            type="button"
            class="ai-capsule-btn primary"
            data-tip={zh ? '按文件聚合所有待返工批注及受保护路径约束，一键发给当前对话返工' : 'Submit all pending review comments to AI'}
            onClick={() => {
              setPopoverOpen(false);
              onSubmitBatchReview();
            }}
          >
            <SparklesIcon size={11} />
            <span>{zh ? '打包发给 AI' : 'Submit Review'}</span>
          </button>
        </span>
      )}

      {hasErrors && (
        <span class="ai-capsule-error-group">
          <span
            class="ai-capsule-error-pill"
            data-tip={lspErrors.slice(0, 4).map((e) => `${e.fileName}:${e.line} ${e.message}`).join('\n')}
          >
            <AlertTriangleIcon size={11} />
            <span>{zh ? `${lspErrors.length} 报错` : `${lspErrors.length} err`}</span>
          </span>
          <button
            type="button"
            class="ai-capsule-btn fix"
            data-tip={zh ? '一键汇总本轮 AI 改动产生的全部类型报错发给 Antigravity 修复' : 'Send diagnostics to Antigravity'}
            onClick={onFixLspErrors}
          >
            <SparklesIcon size={11} />
            <span>{zh ? '让 AI 修' : 'Fix'}</span>
          </button>
        </span>
      )}

      {redoToken && (
        <button
          type="button"
          class="ai-capsule-btn accept"
          data-tip={zh ? '恢复刚刚撤销的本轮 AI 文件改动' : 'Redo last undone AI turn'}
          onClick={onRedoLastUndo}
        >
          <span>{zh ? '重做恢复' : 'Redo'}</span>
        </button>
      )}
    </div>
  );
}
