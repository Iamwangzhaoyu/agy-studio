import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { AlertTriangleIcon, CheckIcon, SparklesIcon, UndoIcon, XIcon } from './Icons';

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
  onSubmitBatchReview,
  onAcceptAll,
  onUndoAll,
  onRedoLastUndo,
  onNextUnreviewed,
  onFixLspErrors,
}: Props): JSX.Element | null {
  const zh = locale === 'zh-CN';
  const hasQueue = Boolean(activeQueue && activeQueue.total > 0);
  const hasReviewWork = remainingFiles > 0;
  const hasErrors = lspErrors.length > 0;
  const hasPendingComments = pendingReviewCount > 0;

  if (!hasQueue && !hasReviewWork && !hasErrors && !redoToken && !hasPendingComments) {
    return null;
  }

  return (
    <div class="ai-review-capsule" role="region" aria-label={zh ? 'AI 改动审阅胶囊' : 'AI Review Capsule'}>
      {hasQueue && activeQueue ? (
        <>
          <span class="ai-capsule-status">
            <SparklesIcon size={12} />
            <span class="ai-capsule-fname" title={activeQueue.fileName}>{activeQueue.fileName}</span>
            <span class="ai-capsule-counter">
              {activeQueue.currentIndex + 1}/{activeQueue.total}
            </span>
          </span>
          {activeQueue.total > 1 && (
            <span class="ai-capsule-nav">
              <button
                type="button"
                class="ai-capsule-icon-btn"
                data-tip={zh ? '上一个待审文件' : 'Previous file'}
                onClick={activeQueue.onPrev}
              >
                ‹
              </button>
              <button
                type="button"
                class="ai-capsule-icon-btn"
                data-tip={zh ? '下一个待审文件' : 'Next file'}
                onClick={activeQueue.onNext}
              >
                ›
              </button>
            </span>
          )}
          <button
            type="button"
            class="ai-capsule-btn primary"
            data-tip={zh ? '标记当前文件已审阅并自动跳到下一处 (⌘⇧Y)' : 'Mark current reviewed and advance'}
            onClick={activeQueue.onMarkCurrentReviewed}
          >
            <CheckIcon size={11} />
            <span>{activeQueue.isCurrentReviewed ? (zh ? '已阅 · 下一个' : 'Next') : (zh ? '通过并继续' : 'Approve')}</span>
          </button>
          <button
            type="button"
            class="ai-capsule-btn"
            data-tip={zh ? '标记全部已审阅并收起' : 'Accept all and close'}
            onClick={onAcceptAll}
          >
            <span>{zh ? '全过' : 'All'}</span>
          </button>
          <button
            type="button"
            class="ai-capsule-icon-btn"
            data-tip={zh ? '退出审阅模式' : 'Exit review'}
            onClick={activeQueue.onExit}
          >
            <XIcon size={10} />
          </button>
        </>
      ) : (
        hasReviewWork && (
          <>
            <span class="ai-capsule-status">
              <SparklesIcon size={12} />
              <span>
                {zh
                  ? `AI 改动 · 剩 ${remainingFiles}/${totalFiles}`
                  : `AI · ${remainingFiles}/${totalFiles} left`}
              </span>
            </span>
            <button
              type="button"
              class="ai-capsule-btn primary"
              data-tip={zh ? '打开下一个未审阅的 AI 改动 Diff (支持 ⌘⇧Y / ⌘⇧N)' : 'Open next unreviewed AI file'}
              onClick={onNextUnreviewed}
            >
              <span>{zh ? '审阅 →' : 'Review →'}</span>
            </button>
            <button
              type="button"
              class="ai-capsule-btn accept"
              data-tip={zh ? '标记本轮全部 AI 改动已审阅并收起胶囊' : 'Accept all AI changes'}
              onClick={onAcceptAll}
            >
              <CheckIcon size={11} />
              <span>{zh ? '全部接受' : 'Accept'}</span>
            </button>
            {canUndoAll && (
              <button
                type="button"
                class="ai-capsule-btn danger"
                data-tip={zh ? '撤销本轮未提交的 AI 改动（支持一键重做恢复）' : 'Undo uncommitted AI changes'}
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
        <span class="ai-capsule-review-group">
          <span class="ai-capsule-review-badge">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
              <path
                d="M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6.5L3 14.5v-2H2.5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linejoin="round"
              />
            </svg>
            <span>{zh ? `待返工批注 (${pendingReviewCount})` : `Pending (${pendingReviewCount})`}</span>
          </span>
          <button
            type="button"
            class="ai-capsule-btn primary"
            data-tip={zh ? '按文件聚合所有待返工批注及受保护路径约束，一键发给当前对话返工' : 'Submit all pending review comments to AI'}
            onClick={onSubmitBatchReview}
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
