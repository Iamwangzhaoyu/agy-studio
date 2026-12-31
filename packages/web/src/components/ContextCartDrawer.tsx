import { useEffect, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { isImeComposing } from '../api';
import {
  CONTEXT_WINDOW_TOKENS,
  computeTokenBudget,
  estimateTokens,
  formatBudgetLabel,
  formatTokenCount,
} from '../utils/tokenEstimate';
import { SparklesIcon, XIcon } from './Icons';

export interface ContextCartItem {
  label: string;
  text: string;
  mode?: 'full' | 'signatures';
  absPath?: string;
}

const CODE_FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php)$/i;

export function detectCartItemFilePath(item: ContextCartItem): string | null {
  if (item.absPath && CODE_FILE_EXT_RE.test(item.absPath)) return item.absPath;
  const refMatch = item.text.match(/Referenced File:\s*([^\r\n]+)/);
  if (refMatch && CODE_FILE_EXT_RE.test(refMatch[1].trim())) return refMatch[1].trim();
  const parenMatch = item.text.match(/\((\/[^\s()]+)\)/);
  if (parenMatch && CODE_FILE_EXT_RE.test(parenMatch[1].trim())) return parenMatch[1].trim();
  const labelMatch = item.label.match(/^(?:File:\s*)?([^\s()]+)$/);
  if (labelMatch && CODE_FILE_EXT_RE.test(labelMatch[1].trim())) return labelMatch[1].trim();
  return null;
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
  onToggleItemMode?: (item: ContextCartItem, targetMode: 'full' | 'signatures') => Promise<void>;
  onRemoveItem: (label: string) => void;
  onClearAll: () => void;
  onSendCombined: (prompt: string, clearAfterSend: boolean) => Promise<void>;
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
  onToggleItemMode,
  onRemoveItem,
  onClearAll,
  onSendCombined,
  onClose,
}: Props): JSX.Element | null {
  const zh = locale === 'zh-CN';
  const [disabledSet, setDisabledSet] = useState<Set<string>>(new Set());
  const [intentId, setIntentId] = useState<string>('fix');
  const [customNote, setCustomNote] = useState('');
  const [clearAfterSend, setClearAfterSend] = useState(true);
  const [switchingLabel, setSwitchingLabel] = useState<string | null>(null);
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
  const budget = computeTokenBudget(estTokens, CONTEXT_WINDOW_TOKENS);

  const toggleItem = (label: string) => {
    setDisabledSet((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const handleSwitchMode = async (item: ContextCartItem, targetMode: 'full' | 'signatures') => {
    if (!onToggleItemMode || switchingLabel === item.label) return;
    if ((item.mode ?? 'full') === targetMode) return;
    setSwitchingLabel(item.label);
    try {
      await onToggleItemMode(item, targetMode);
    } finally {
      setSwitchingLabel(null);
    }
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
      const body = activeItems
        .map((it) => `### ${it.label}${it.mode === 'signatures' ? ' [仅类型签名]' : ''}\n${it.text}`)
        .join('\n\n---\n\n');
      const combined = [head, body].filter(Boolean).join('\n\n');
      await onSendCombined(combined, clearAfterSend);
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

        <div class="cart-budget-bar">
          <div class="cart-budget-meta">
            <span>{formatBudgetLabel(estTokens, CONTEXT_WINDOW_TOKENS, zh)}</span>
            <span class={budget.warning ? 'cart-budget-pct warn' : 'cart-budget-pct'}>
              {budget.pct.toFixed(1)}%
            </span>
          </div>
          <div class="cart-budget-track">
            <div
              class={`cart-budget-fill ${budget.warning ? 'over-budget' : ''}`}
              style={{ width: `${Math.min(100, estTokens > 0 ? Math.max(budget.pct, 1.5) : 0)}%` }}
            />
          </div>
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
              const itemPct = estTokens > 0 && checked ? Math.round((tok / estTokens) * 100) : 0;
              const filePath = detectCartItemFilePath(it);
              const mode = it.mode ?? 'full';
              const busySwitch = switchingLabel === it.label;
              const baseName = (filePath || it.label).split(/[\\/]/).pop()?.toLowerCase() || '';
              const isLockOrBundle =
                baseName === 'package-lock.json' ||
                baseName === 'pnpm-lock.yaml' ||
                baseName === 'yarn.lock' ||
                baseName === 'cargo.lock' ||
                baseName.endsWith('.min.js') ||
                baseName.endsWith('.min.css') ||
                baseName.endsWith('.map');
              const isHeavyItem = checked && tok > 3000 && itemPct > 35;
              return (
                <div key={it.label} class={`cart-item ${checked ? '' : 'muted'}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleItem(it.label)}
                  />
                  <div class="cart-item-info">
                    {it.label.includes('/') ? (
                      <div class="cart-item-label file-label-pair" title={it.label}>
                        <span class="file-label-name">{it.label.slice(it.label.lastIndexOf('/') + 1)}</span>
                        <span class="file-label-path">{it.label.slice(0, it.label.lastIndexOf('/'))}</span>
                      </div>
                    ) : (
                      <div class="cart-item-label" title={it.label}>{it.label}</div>
                    )}
                    <div class="cart-item-meta">
                      <span>
                        {lines} {zh ? '行' : 'lines'} · {formatTokenCount(tok)}
                        {checked && estTokens > 0 ? ` · ${itemPct}%` : ''}
                      </span>
                      {isLockOrBundle && (
                        <span class="cart-noise-badge">
                          <span>{zh ? '锁/产物' : 'Lock/Min'}</span>
                          <button
                            type="button"
                            class="cart-noise-action"
                            onClick={() => onRemoveItem(it.label)}
                          >
                            {zh ? '移除' : 'Remove'}
                          </button>
                        </span>
                      )}
                      {!isLockOrBundle && isHeavyItem && mode === 'full' && filePath && onToggleItemMode && (
                        <span class="cart-noise-badge">
                          <span>{zh ? '体积偏大' : 'Heavy'}</span>
                          <button
                            type="button"
                            class="cart-noise-action"
                            disabled={busySwitch}
                            onClick={() => void handleSwitchMode(it, 'signatures')}
                          >
                            {zh ? '切仅签名' : 'Use Sigs'}
                          </button>
                        </span>
                      )}
                    </div>
                  </div>
                  {filePath && onToggleItemMode && (
                    <div class="cart-mode-toggle" role="group" aria-label={zh ? '上下文压缩模式' : 'Context mode'}>
                      <button
                        type="button"
                        class={`cart-mode-btn ${mode === 'full' ? 'active' : ''}`}
                        disabled={busySwitch}
                        onClick={() => void handleSwitchMode(it, 'full')}
                      >
                        {zh ? '全文' : 'Full'}
                      </button>
                      <button
                        type="button"
                        class={`cart-mode-btn ${mode === 'signatures' ? 'active' : ''}`}
                        disabled={busySwitch}
                        onClick={() => void handleSwitchMode(it, 'signatures')}
                      >
                        {busySwitch ? '...' : zh ? '仅签名' : 'Sigs'}
                      </button>
                    </div>
                  )}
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
            placeholder={zh ? '选填指令（留空自动使用上方模板），直发当前 Antigravity 对话...' : 'Optional instruction (defaults to selected template)...'}
            onInput={(e) => setCustomNote((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          <div class="cart-footer">
            <label class="cart-clear-opt">
              <input
                type="checkbox"
                checked={clearAfterSend}
                onChange={(e) => setClearAfterSend((e.target as HTMLInputElement).checked)}
              />
              <span>{zh ? '发后清空篮子' : 'Clear after send'}</span>
            </label>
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
                <span>
                  {sending
                    ? zh
                      ? '发送中...'
                      : 'Sending...'
                    : activeItems.length > 0
                      ? zh
                        ? `带以上 ${activeItems.length} 项发给当前对话`
                        : `Send ${activeItems.length} item(s) to Chat`
                      : zh
                        ? '发给当前对话'
                        : 'Send to Chat'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
