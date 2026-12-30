import { useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { isImeComposing } from '../api';
import { SparklesIcon, XIcon } from './Icons';

export interface InlineEditAnchor {
  x: number;
  y: number;
  absPath: string;
  fileName: string;
  startLine: number;
  endLine: number;
  language: string;
  code: string;
}

interface Props {
  locale: Locale;
  anchor: InlineEditAnchor | null;
  protectedPaths?: string[];
  onSubmit: (prompt: string) => Promise<void>;
  onClose: () => void;
}

/**
 * Cursor-style inline edit floating bar (Cmd+I / Cmd+K on selection).
 * Sends a tightly scoped edit request directly to Antigravity without leaving the editor.
 */
export function InlineEditPopover({
  locale,
  anchor,
  protectedPaths = [],
  onSubmit,
  onClose,
}: Props): JSX.Element | null {
  const zh = locale === 'zh-CN';
  const [instruction, setInstruction] = useState('');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!anchor) return;
    setInstruction('');
    setSending(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [anchor?.absPath, anchor?.startLine, anchor?.endLine]);

  useEffect(() => {
    if (!anchor) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [anchor, onClose]);

  if (!anchor || typeof document === 'undefined') return null;

  const vw = window.innerWidth || 960;
  const vh = window.innerHeight || 720;
  const popW = Math.min(440, vw - 24);
  const left = Math.max(12, Math.min(anchor.x, vw - popW - 12));
  const top = Math.max(42, Math.min(anchor.y, vh - 170));

  const lineLabel =
    anchor.startLine === anchor.endLine
      ? `L${anchor.startLine}`
      : `L${anchor.startLine}-L${anchor.endLine}`;

  const handleSubmit = async () => {
    const trimmed = instruction.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      const guard =
        protectedPaths.length > 0
          ? `\n\n[受保护路径，严禁修改]：\n${protectedPaths.map((p) => `- ${p}`).join('\n')}`
          : '';
      const fence = '```';
      const prompt = [
        `请精确修改文件 \`${anchor.absPath}\` 的 ${lineLabel} 代码片段（仅修改相关最小范围，不要改动无关代码）：`,
        `修改要求：${trimmed}`,
        `${fence}${anchor.language || ''}\n${anchor.code.slice(0, 8000)}\n${fence}${guard}`,
      ].join('\n\n');
      await onSubmit(prompt);
      onClose();
    } finally {
      setSending(false);
    }
  };

  return createPortal(
    <div
      class="inline-edit-popover"
      style={{ left: `${left}px`, top: `${top}px`, width: `${popW}px` }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div class="inline-edit-header">
        <span class="inline-edit-title">
          <SparklesIcon size={12} />
          <span>{zh ? 'AI 局部改写' : 'AI Inline Edit'}</span>
          <span class="inline-edit-anchor-pill">
            {anchor.fileName} · {lineLabel}
          </span>
        </span>
        <button type="button" class="icon-btn" style={{ width: '20px', height: '20px' }} onClick={onClose}>
          <XIcon size={11} />
        </button>
      </div>
      <textarea
        ref={inputRef}
        class="inline-edit-input"
        rows={2}
        value={instruction}
        placeholder={
          zh
            ? '描述要对这段代码做的修改，Enter 发送给 Antigravity（Shift+Enter 换行）...'
            : 'Describe the edit for this selection, Enter to send...'
        }
        onInput={(e) => setInstruction((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      />
      <div class="inline-edit-footer">
        <span class="inline-edit-hint">
          {protectedPaths.length > 0
            ? zh
              ? `已附加 ${protectedPaths.length} 条保护区边界`
              : `${protectedPaths.length} protected path guard(s)`
            : zh
              ? '直发当前 Antigravity 对话 · Esc 取消'
              : 'Sends directly to Antigravity · Esc to close'}
        </span>
        <button
          type="button"
          class="btn-primary"
          style={{ height: '24px', fontSize: '11.5px', padding: '0 10px' }}
          disabled={sending || !instruction.trim()}
          onClick={() => void handleSubmit()}
        >
          <SparklesIcon size={11} />
          <span>{sending ? (zh ? '发送中...' : 'Sending...') : zh ? '发送修改' : 'Apply'}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}
