import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { AlertTriangleIcon, CheckIcon, SparklesIcon, UndoIcon } from './Icons';

export interface AiLspCheckError {
  absPath: string;
  fileName: string;
  line: number;
  col: number;
  message: string;
  source?: string;
}

interface Props {
  locale: Locale;
  remainingFiles: number;
  totalFiles: number;
  lspErrors: AiLspCheckError[];
  redoToken: string | null;
  onAcceptAll: () => void;
  onUndoAll: () => void;
  onRedoLastUndo: () => void;
  onNextUnreviewed: () => void;
  onFixLspErrors: () => void;
}

/**
 * Floating bottom-center Cursor-style AI Review Capsule.
 * Only renders when there are unreviewed AI-modified files, silent LSP errors, or a pending Redo token.
 */
export function AiReviewCapsule({
  locale,
  remainingFiles,
  totalFiles,
  lspErrors,
  redoToken,
  onAcceptAll,
  onUndoAll,
  onRedoLastUndo,
  onNextUnreviewed,
  onFixLspErrors,
}: Props): JSX.Element | null {
  const zh = locale === 'zh-CN';
  const hasReviewWork = remainingFiles > 0;
  const hasErrors = lspErrors.length > 0;

  if (!hasReviewWork && !hasErrors && !redoToken) {
    return null;
  }

  return (
    <div class="ai-review-capsule" role="region" aria-label={zh ? 'AI 改动审阅胶囊' : 'AI Review Capsule'}>
      {hasReviewWork && (
        <>
          <span class="ai-capsule-status">
            <SparklesIcon size={12} />
            <span>
              {zh
                ? `AI 改动 · 剩 ${remainingFiles}/${totalFiles}`
                : `AI Changes · ${remainingFiles}/${totalFiles} left`}
            </span>
          </span>
          <button
            type="button"
            class="ai-capsule-btn accept"
            data-tip={zh ? '标记本轮全部 AI 改动已审阅并收起胶囊' : 'Accept all AI changes in this turn'}
            onClick={onAcceptAll}
          >
            <CheckIcon size={11} />
            <span>{zh ? '全部接受' : 'Accept All'}</span>
          </button>
          <button
            type="button"
            class="ai-capsule-btn danger"
            data-tip={zh ? '撤销本轮全部 AI 文件改动（支持撤销后一键重做恢复）' : 'Undo all AI changes in this turn'}
            onClick={onUndoAll}
          >
            <UndoIcon size={11} />
            <span>{zh ? '全部撤销' : 'Undo All'}</span>
          </button>
          <button
            type="button"
            class="ai-capsule-btn primary"
            data-tip={zh ? '打开下一个未审阅的 AI 改动文件 (支持 ⌘⇧Y / ⌘⇧N 键盘过审)' : 'Open next unreviewed AI file'}
            onClick={onNextUnreviewed}
          >
            <span>{zh ? '下一处 →' : 'Next →'}</span>
          </button>
        </>
      )}

      {hasErrors && (
        <span class="ai-capsule-error-group">
          <span class="ai-capsule-error-pill" data-tip={lspErrors.slice(0, 4).map((e) => `${e.fileName}:${e.line} ${e.message}`).join('\n')}>
            <AlertTriangleIcon size={11} />
            <span>{zh ? `${lspErrors.length} 个报错` : `${lspErrors.length} errors`}</span>
          </span>
          <button
            type="button"
            class="ai-capsule-btn fix"
            data-tip={zh ? '一键汇总本轮 AI 改动产生的全部类型报错发给 Antigravity 修复' : 'Send all diagnostics to Antigravity to fix'}
            onClick={onFixLspErrors}
          >
            <SparklesIcon size={11} />
            <span>{zh ? '让 AI 修' : 'Ask AI Fix'}</span>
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
