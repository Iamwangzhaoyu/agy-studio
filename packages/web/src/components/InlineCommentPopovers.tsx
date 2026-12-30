import { createPortal } from 'preact/compat';
import { useEffect, useRef } from 'preact/hooks';
import type { JSX } from 'preact';
import type { InlineReviewComment } from '../utils/inlineComments';
import { PencilIcon, TrashIcon, XIcon } from './Icons';

export interface InlineCommentDraftState {
  editingId: string | null;
  absPath: string;
  relPath: string;
  startLine: number;
  endLine: number;
  selectionText: string;
  initialText: string;
  x: number;
  y: number;
}

export function CommentBubbleIcon({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.6L3.4 14v-2.3H2.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
      <path d="M5 7h6M5 9.2h4" />
    </svg>
  );
}

interface InlineCommentComposerProps {
  draft: InlineCommentDraftState;
  value: string;
  submitting: boolean;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function InlineCommentComposerPopover({
  draft,
  value,
  submitting,
  onChange,
  onSubmit,
  onCancel,
}: InlineCommentComposerProps): JSX.Element | null {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [draft.editingId, draft.startLine, draft.endLine]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onDown);
    };
  }, [onCancel]);

  if (typeof document === 'undefined') return null;

  const width = 320;
  const estHeight = 160;
  const left = Math.max(12, Math.min(draft.x, window.innerWidth - width - 12));
  const top = Math.max(12, Math.min(draft.y, window.innerHeight - estHeight - 12));
  const lineBadge =
    draft.endLine > draft.startLine ? `L${draft.startLine}-${draft.endLine}` : `L${draft.startLine}`;

  return createPortal(
    <div
      ref={rootRef}
      class="inline-comment-popover"
      style={{ left: `${left}px`, top: `${top}px`, width: `${width}px` }}
      role="dialog"
      aria-label={draft.editingId ? '编辑行内评审批注' : '添加行内评审批注'}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div class="inline-comment-popover-head">
        <span class="inline-comment-popover-title">
          <CommentBubbleIcon size={12} />
          <span>{draft.editingId ? '编辑评审批注' : '添加评审批注'}</span>
          <span class="inline-comment-line-tag">{lineBadge}</span>
        </span>
        <button
          type="button"
          class="icon-btn"
          onClick={onCancel}
          title="关闭 (Esc)"
          aria-label="关闭"
        >
          <XIcon size={12} />
        </button>
      </div>
      <textarea
        ref={textareaRef}
        class="inline-comment-textarea"
        rows={3}
        placeholder="输入评审意见，回车提交（Shift+Enter 换行）..."
        value={value}
        onInput={(e) => onChange((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      <div class="inline-comment-popover-foot">
        <span class="inline-comment-hint">Enter 提交 · Esc 取消</span>
        <div class="inline-comment-popover-btns">
          <button type="button" class="btn-secondary" style={{ height: '24px', fontSize: '11px', padding: '0 8px' }} onClick={onCancel} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            class="btn-primary"
            style={{ height: '24px', fontSize: '11px', padding: '0 10px' }}
            onClick={onSubmit}
            disabled={submitting || !value.trim()}
          >
            {submitting ? '提交中...' : draft.editingId ? '更新批注' : '挂入对话'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  ) as JSX.Element;
}

interface InlineCommentListProps {
  comments: InlineReviewComment[];
  anchorRect: { x: number; y: number };
  onJump: (comment: InlineReviewComment) => void;
  onEdit: (comment: InlineReviewComment) => void;
  onRemove: (comment: InlineReviewComment) => void;
  onClose: () => void;
}

export function InlineCommentListPopover({
  comments,
  anchorRect,
  onJump,
  onEdit,
  onRemove,
  onClose,
}: InlineCommentListProps): JSX.Element | null {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [onClose]);

  if (typeof document === 'undefined') return null;

  const width = 320;
  const estHeight = Math.min(340, 64 + comments.length * 68);
  const left = Math.max(12, Math.min(anchorRect.x - width + 24, window.innerWidth - width - 12));
  const top = Math.max(12, Math.min(anchorRect.y, window.innerHeight - estHeight - 12));

  return createPortal(
    <div
      ref={rootRef}
      class="inline-comment-list-popover"
      style={{ left: `${left}px`, top: `${top}px`, width: `${width}px` }}
      role="dialog"
      aria-label="当前文件评审批注列表"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div class="inline-comment-popover-head">
        <span class="inline-comment-popover-title">
          <CommentBubbleIcon size={12} />
          <span>行内评审批注 ({comments.length})</span>
        </span>
        <button
          type="button"
          class="icon-btn"
          onClick={onClose}
          title="关闭"
          aria-label="关闭"
        >
          <XIcon size={12} />
        </button>
      </div>
      <div class="inline-comment-list-body">
        {comments.map((c) => {
          const lineBadge =
            c.endLine > c.startLine ? `L${c.startLine}-${c.endLine}` : `L${c.startLine}`;
          return (
            <div key={c.id} class="inline-comment-list-item">
              <button
                type="button"
                class="inline-comment-item-main"
                onClick={() => onJump(c)}
                title={`跳转到 ${lineBadge}`}
              >
                <span class="inline-comment-line-tag">{lineBadge}</span>
                <span class="inline-comment-item-text">{c.text}</span>
              </button>
              <div class="inline-comment-item-actions">
                <button
                  type="button"
                  class="icon-btn"
                  onClick={() => onEdit(c)}
                  title="编辑批注"
                  aria-label="编辑批注"
                >
                  <PencilIcon size={12} />
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  onClick={() => onRemove(c)}
                  title="移除批注"
                  aria-label="移除批注"
                >
                  <TrashIcon size={12} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  ) as JSX.Element;
}
