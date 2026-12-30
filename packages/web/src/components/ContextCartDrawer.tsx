import { useEffect, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { isImeComposing } from '../api';
import { estimateTokens, formatTokenCount } from '../utils/tokenEstimate';
import { SparklesIcon, XIcon } from './Icons';

export interface ContextCartItem {
  label: string;
  text: string;
}

interface Props {
  open: boolean;
  locale: Locale;
  items: ContextCartItem[];
  problemCount: number;
  changeCount: number;
  repoCount?: number;
  hasTerminalError: boolean;
  onAddDiffSummary: () => Promise<void>;
  onAddProblems: () => void;
  onAddTerminalError: () => void;
  onExtractTypes?: () => Promise<void>;
  onBuildCrossRepoLink?: () => Promise<void>;
  onStartSessionHandoff?: () => Promise<void>;
  onRemoveItem: (label: string) => void;
  onClearAll: () => void;
  onSendCombined: (prompt: string) => Promise<void>;
  onClose: () => void;
}

const INTENT_TEMPLATES: Array<{ id: string; labelZh: string; labelEn: string; prefixZh: string; prefixEn: string }> = [
  {
    id: 'fix',
    labelZh: '排查修 Bug',
    labelEn: 'Fix Bug',
    prefixZh: '请结合以下上下文定位根因，并给出最小化、零回归的修复方案：',
    prefixEn: 'Please diagnose the root cause from the context below and provide a minimal, safe fix:',
  },
  {
    id: 'review',
    labelZh: 'Code Review',
    labelEn: 'Code Review',
    prefixZh: '请对以下改动与代码上下文进行严格审查，指出潜在 Bug、边界缺陷与并发/安全隐患：',
    prefixEn: 'Please review the following changes and context for bugs, edge cases, and security issues:',
  },
  {
    id: 'refactor',
    labelZh: '重构优化',
    labelEn: 'Refactor',
    prefixZh: '请基于以下上下文提供结构更清晰、性能更优的重构方案：',
    prefixEn: 'Please propose a cleaner, higher-performance refactoring based on the context below:',
  },
  {
    id: 'test',
    labelZh: '补充单测',
    labelEn: 'Write Tests',
    prefixZh: '请基于以下代码上下文编写覆盖主路径与边界情况的单元测试：',
    prefixEn: 'Please write unit tests covering main and edge cases for the context below:',
  },
];

export function ContextCartDrawer({
  open,
  locale,
  items,
  problemCount,
  changeCount,
  repoCount = 1,
  hasTerminalError,
  onAddDiffSummary,
  onAddProblems,
  onAddTerminalError,
  onExtractTypes,
  onBuildCrossRepoLink,
  onStartSessionHandoff,
  onRemoveItem,
  onClearAll,
  onSendCombined,
  onClose,
}: Props): JSX.Element | null {
  const zh = locale === 'zh-CN';
  const [disabledSet, setDisabledSet] = useState<Set<string>>(new Set());
  const [intentId, setIntentId] = useState<string>('fix');
  const [customNote, setCustomNote] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const activeItems = items.filter((it) => !disabledSet.has(it.label));
  const estTokens = activeItems.reduce((sum, it) => sum + estimateTokens(it.text), 0);

  const toggleItem = (label: string) => {
    setDisabledSet((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const handleSend = async () => {
    if (sending || (activeItems.length === 0 && !customNote.trim())) return;
    setSending(true);
    try {
      const tpl = INTENT_TEMPLATES.find((x) => x.id === intentId);
      const head = customNote.trim()
        ? customNote.trim()
        : tpl
          ? (zh ? tpl.prefixZh : tpl.prefixEn)
          : '';
      const body = activeItems.map((it) => `### ${it.label}\n${it.text}`).join('\n\n---\n\n');
      const combined = [head, body].filter(Boolean).join('\n\n');
      await onSendCombined(combined);
      setCustomNote('');
      onClose();
    } finally {
      setSending(false);
    }
  };

  return createPortal(
    <div class="drawer-backdrop" onClick={onClose}>
      <div class="drawer-panel context-cart-drawer" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <SparklesIcon size={14} />
            <span>{zh ? '智能上下文装配篮 (Context Cart)' : 'Smart Context Cart'}</span>
          </span>
          <button type="button" class="icon-btn" onClick={onClose}>
            <XIcon size={13} />
          </button>
        </div>

        <div class="cart-quick-sources">
          <button
            type="button"
            class="cart-source-btn"
            disabled={changeCount === 0}
            onClick={() => void onAddDiffSummary()}
          >
            + {zh ? `当前 Diff (${changeCount})` : `Working Diff (${changeCount})`}
          </button>
          <button
            type="button"
            class="cart-source-btn"
            disabled={problemCount === 0}
            onClick={onAddProblems}
          >
            + {zh ? `Problems 报错 (${problemCount})` : `Problems (${problemCount})`}
          </button>
          <button
            type="button"
            class="cart-source-btn"
            disabled={!hasTerminalError}
            onClick={onAddTerminalError}
          >
            + {zh ? '终端末段报错' : 'Terminal Error'}
          </button>
          {onExtractTypes && (
            <button
              type="button"
              class="cart-source-btn"
              onClick={() => void onExtractTypes()}
              data-tip={zh ? '自动抽取当前活动文件及本地引用依赖的 interface/type 签名（极省 Token）' : 'Extract compact local type signatures'}
            >
              + {zh ? '补齐引用类型' : 'Extract Types'}
            </button>
          )}
          {onBuildCrossRepoLink && repoCount >= 2 && (
            <button
              type="button"
              class="cart-source-btn"
              disabled={changeCount === 0}
              onClick={() => void onBuildCrossRepoLink()}
              data-tip={zh ? '打包多仓库改动 Diff 供前后端接口联调同步' : 'Pack multi-repo diffs for cross-repo sync'}
            >
              + {zh ? '多仓联调打包' : 'Cross-Repo Sync'}
            </button>
          )}
          {onStartSessionHandoff && (
            <button
              type="button"
              class="cart-source-btn"
              onClick={() => {
                void onStartSessionHandoff();
                onClose();
              }}
              data-tip={zh ? '汇总分支、改动摘要、报错与焦点文件，一键在新对话无损续跑' : 'Start a fresh Antigravity conversation with full workspace handoff'}
            >
              {zh ? '新对话无损交接' : 'Session Handoff'}
            </button>
          )}
        </div>

        <div class="cart-list">
          {items.length === 0 ? (
            <div class="cart-empty">
              {zh
                ? '篮子为空。可在编辑器选中代码按 ⌘L 添加，或点击上方按钮一键装配 Diff / Problems / 终端报错。'
                : 'Cart is empty. Select code and press ⌘L, or click quick sources above.'}
            </div>
          ) : (
            items.map((it) => {
              const checked = !disabledSet.has(it.label);
              const lines = it.text ? it.text.split('\n').length : 0;
              const tok = estimateTokens(it.text);
              return (
                <div key={it.label} class={`cart-item ${checked ? '' : 'muted'}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleItem(it.label)}
                  />
                  <div class="cart-item-info">
                    <div class="cart-item-label" title={it.label}>{it.label}</div>
                    <div class="cart-item-meta">
                      {lines} {zh ? '行' : 'lines'} · ~{tok} tok
                    </div>
                  </div>
                  <button
                    type="button"
                    class="tab-icon-btn"
                    data-tip={zh ? '移除' : 'Remove'}
                    onClick={() => onRemoveItem(it.label)}
                  >
                    <XIcon size={11} />
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div class="cart-composer">
          <div class="cart-intent-row">
            {INTENT_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                class={`cart-intent-chip ${intentId === tpl.id ? 'active' : ''}`}
                onClick={() => setIntentId(tpl.id)}
              >
                {zh ? tpl.labelZh : tpl.labelEn}
              </button>
            ))}
          </div>
          <textarea
            class="commit-textarea"
            rows={3}
            value={customNote}
            placeholder={zh ? '可选：补充你的具体要求（留空则自动使用上方模板指令）...' : 'Optional custom prompt (defaults to selected template)...'}
            onInput={(e) => setCustomNote((e.target as HTMLTextAreaElement).value)}
          />
          <div class="cart-footer">
            <span class="cart-token-est">
              {zh
                ? `已选 ${activeItems.length}/${items.length} 项 · ${formatTokenCount(estTokens)}`
                : `${activeItems.length}/${items.length} selected · ${formatTokenCount(estTokens)}`}
            </span>
            <div style={{ display: 'flex', gap: '6px' }}>
              {items.length > 0 && (
                <button type="button" class="btn-secondary" style={{ height: '28px' }} onClick={onClearAll}>
                  {zh ? '清空' : 'Clear'}
                </button>
              )}
              <button
                type="button"
                class="btn-primary"
                style={{ height: '28px' }}
                disabled={sending || (activeItems.length === 0 && !customNote.trim())}
                onClick={() => void handleSend()}
              >
                <SparklesIcon size={12} />
                <span>{sending ? (zh ? '发送中...' : 'Sending...') : (zh ? '打包发送给 Antigravity' : 'Send to Antigravity')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
