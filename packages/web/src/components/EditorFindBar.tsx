import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { isImeComposing } from '../api';
import { setLocalFindRangesEffect } from '../extensions/cursorExtras';
import { XIcon } from './Icons';

interface Props {
  locale: Locale;
  view: EditorView | null;
  open: boolean;
  showReplace: boolean;
  initialQuery?: string;
  docVersion: number;
  readOnly?: boolean;
  onToggleReplace: () => void;
  onClose: () => void;
}

export interface FindMatchSpan {
  from: number;
  to: number;
}

function isSafeClientRegex(pattern: string): string | null {
  if (pattern.length > 300) return '正则长度超过 300 字符';
  const nested = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/;
  if (nested.test(pattern)) return '检测到高危嵌套量词正则，已拦截';
  const alt = /\([^()]*\|[^()]*\)[+*{]/;
  if (alt.test(pattern)) return '检测到高危重复分支正则，已拦截';
  return null;
}

export function applyPreserveCase(matched: string, replacement: string): string {
  if (!matched || !replacement) return replacement;
  if (matched === matched.toUpperCase() && matched !== matched.toLowerCase()) {
    return replacement.toUpperCase();
  }
  if (matched === matched.toLowerCase()) {
    return replacement.toLowerCase();
  }
  if (matched[0] === matched[0].toUpperCase() && matched.slice(1) === matched.slice(1).toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1).toLowerCase();
  }
  return replacement;
}

export function computeLocalMatches(
  text: string,
  query: string,
  opts: {
    caseSensitive: boolean;
    wholeWord: boolean;
    useRegex: boolean;
    selectionBounds?: { from: number; to: number } | null;
  },
): { matches: FindMatchSpan[]; regex: RegExp | null; error: string | null } {
  if (!query) return { matches: [], regex: null, error: null };

  let pattern = query;
  if (opts.useRegex) {
    const danger = isSafeClientRegex(pattern);
    if (danger) return { matches: [], regex: null, error: danger };
  } else {
    pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  if (opts.wholeWord) {
    pattern = `\\b(?:${pattern})\\b`;
  }

  let rx: RegExp;
  try {
    rx = new RegExp(pattern, opts.caseSensitive ? 'g' : 'gi');
  } catch (err) {
    return {
      matches: [],
      regex: null,
      error: err instanceof Error ? err.message : '无效正则',
    };
  }

  const startOffset = opts.selectionBounds ? Math.max(0, opts.selectionBounds.from) : 0;
  const endOffset = opts.selectionBounds ? Math.min(text.length, opts.selectionBounds.to) : text.length;
  const slice = text.slice(startOffset, endOffset);

  const matches: FindMatchSpan[] = [];
  let m: RegExpExecArray | null;
  while ((m = rx.exec(slice)) !== null) {
    if (m[0].length === 0) {
      rx.lastIndex += 1;
      if (rx.lastIndex > slice.length) break;
      continue;
    }
    matches.push({ from: startOffset + m.index, to: startOffset + m.index + m[0].length });
    if (matches.length >= 2000) break;
  }
  return { matches, regex: rx, error: null };
}

export function EditorFindBar({
  locale,
  view,
  open,
  showReplace,
  initialQuery,
  docVersion,
  readOnly = false,
  onToggleReplace,
  onClose,
}: Props): JSX.Element | null {
  const [query, setQuery] = useState(initialQuery ?? '');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [preserveCase, setPreserveCase] = useState(false);
  const [inSelection, setInSelection] = useState(false);
  const [selBounds, setSelBounds] = useState<{ from: number; to: number } | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      if (view && view.dom.isConnected) view.dispatch({ effects: setLocalFindRangesEffect.of(null) });
      return;
    }
    if (typeof initialQuery === 'string' && initialQuery.length > 0) {
      setQuery(initialQuery);
    }
    // Capture multi-line selection as default Find-in-Selection scope if selected > 1 line
    if (view) {
      const sel = view.state.selection.main;
      if (!sel.empty) {
        const selected = view.state.doc.sliceString(sel.from, sel.to);
        if (selected.includes('\n')) {
          setSelBounds({ from: sel.from, to: sel.to });
          setInSelection(true);
        } else {
          setSelBounds(null);
          setInSelection(false);
        }
      }
    }
    window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 10);
  }, [open, initialQuery]);

  const docText = open && view ? view.state.doc.toString() : '';

  const { matches, regex, error } = useMemo(() => {
    if (!open || !view) return { matches: [] as FindMatchSpan[], regex: null, error: null };
    return computeLocalMatches(docText, query, {
      caseSensitive,
      wholeWord,
      useRegex,
      selectionBounds: inSelection ? selBounds : null,
    });
  }, [open, view, docText, docVersion, query, caseSensitive, wholeWord, useRegex, inSelection, selBounds]);

  // Keep activeIdx synced with nearest match from cursor
  useEffect(() => {
    if (!open || !view || !view.dom.isConnected) return;
    if (matches.length === 0) {
      setActiveIdx(0);
      view.dispatch({ effects: setLocalFindRangesEffect.of(null) });
      return;
    }
    const clamped = Math.min(activeIdx, matches.length - 1);
    if (clamped !== activeIdx) setActiveIdx(clamped);
    view.dispatch({
      effects: setLocalFindRangesEffect.of({ ranges: matches, activeIndex: clamped }),
    });
  }, [open, view, matches, activeIdx]);

  const jumpToIndex = (idx: number, focusEditor = false) => {
    if (!view || !view.dom.isConnected || matches.length === 0) return;
    const wrapped = ((idx % matches.length) + matches.length) % matches.length;
    setActiveIdx(wrapped);
    const span = matches[wrapped];
    view.dispatch({
      selection: EditorSelection.range(span.from, span.to),
      effects: [
        setLocalFindRangesEffect.of({ ranges: matches, activeIndex: wrapped }),
        EditorView.scrollIntoView(span.from, { y: 'center' }),
      ],
    });
    if (focusEditor) view.focus();
  };

  const computeReplacementString = (matchedText: string): string => {
    let out = replaceText;
    if (useRegex && regex) {
      const singleRx = new RegExp(regex.source, caseSensitive ? '' : 'i');
      out = matchedText.replace(singleRx, replaceText);
    }
    if (preserveCase) {
      out = applyPreserveCase(matchedText, out);
    }
    return out;
  };

  const handleReplaceOne = () => {
    if (!view || !view.dom.isConnected || readOnly || matches.length === 0) return;
    const span = matches[Math.min(activeIdx, matches.length - 1)];
    if (!span) return;
    const matchedText = view.state.doc.sliceString(span.from, span.to);
    const insert = computeReplacementString(matchedText);
    const delta = insert.length - (span.to - span.from);
    if (inSelection && selBounds) {
      setSelBounds({ from: selBounds.from, to: Math.max(selBounds.from, selBounds.to + delta) });
    }
    view.dispatch({
      changes: { from: span.from, to: span.to, insert },
      selection: EditorSelection.cursor(span.from + insert.length),
      effects: EditorView.scrollIntoView(span.from + insert.length, { y: 'center' }),
    });
  };

  const handleReplaceAll = () => {
    if (!view || !view.dom.isConnected || readOnly || matches.length === 0) return;
    let totalDelta = 0;
    const changes = matches.map((span) => {
      const matchedText = view.state.doc.sliceString(span.from, span.to);
      const insert = computeReplacementString(matchedText);
      totalDelta += insert.length - (span.to - span.from);
      return { from: span.from, to: span.to, insert };
    });
    if (inSelection && selBounds) {
      setSelBounds({ from: selBounds.from, to: Math.max(selBounds.from, selBounds.to + totalDelta) });
    }
    view.dispatch({ changes });
  };

  const handleSelectAllMatches = () => {
    if (!view || matches.length === 0) return;
    const ranges = matches.slice(0, 200).map((m) => EditorSelection.range(m.from, m.to));
    view.dispatch({
      selection: EditorSelection.create(ranges, Math.min(activeIdx, ranges.length - 1)),
    });
    onClose();
    view.focus();
  };

  if (!open) return null;

  const zh = locale === 'zh-CN';
  const countLabel = !query
    ? ''
    : error
      ? zh ? '正则错误' : 'Invalid'
      : matches.length === 0
        ? zh ? '无结果' : 'No results'
        : `${Math.min(activeIdx + 1, matches.length)} / ${matches.length}${matches.length >= 2000 ? '+' : ''}`;

  return (
    <div
      class="editor-find-bar"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
          view?.focus();
        }
      }}
    >
      <button
        type="button"
        class={`find-chevron-btn ${showReplace ? 'expanded' : ''}`}
        data-tip={zh ? '展开 / 收起替换 (⌥⌘F)' : 'Toggle Replace'}
        onClick={onToggleReplace}
      >
        ▸
      </button>

      <div class="find-rows">
        <div class="find-row">
          <div class={`find-input-wrap ${error ? 'has-error' : ''}`}>
            <input
              ref={inputRef}
              class="find-input"
              value={query}
              placeholder={zh ? '查找内容...' : 'Find...'}
              onInput={(e) => {
                setQuery((e.target as HTMLInputElement).value);
                setActiveIdx(0);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter' && e.altKey) {
                  e.preventDefault();
                  handleSelectAllMatches();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpToIndex(activeIdx + (e.shiftKey ? -1 : 1));
                }
              }}
            />
            <div class="find-flags">
              <button
                type="button"
                class={`find-flag-btn ${caseSensitive ? 'active' : ''}`}
                data-tip={zh ? '区分大小写 (Aa)' : 'Match Case'}
                onClick={() => setCaseSensitive((v) => !v)}
              >
                Aa
              </button>
              <button
                type="button"
                class={`find-flag-btn ${wholeWord ? 'active' : ''}`}
                data-tip={zh ? '全字匹配' : 'Match Whole Word'}
                onClick={() => setWholeWord((v) => !v)}
              >
                ab
              </button>
              <button
                type="button"
                class={`find-flag-btn ${useRegex ? 'active' : ''}`}
                data-tip={zh ? '使用正则表达式' : 'Use Regular Expression'}
                onClick={() => setUseRegex((v) => !v)}
              >
                .*
              </button>
              <button
                type="button"
                class={`find-flag-btn ${inSelection ? 'active' : ''}`}
                data-tip={zh ? '仅在当前选区内查找' : 'Find in Selection'}
                onClick={() => {
                  if (!inSelection && view) {
                    const sel = view.state.selection.main;
                    if (!sel.empty) {
                      setSelBounds({ from: sel.from, to: sel.to });
                      setInSelection(true);
                    }
                  } else {
                    setInSelection(false);
                    setSelBounds(null);
                  }
                }}
              >
                ≡
              </button>
            </div>
          </div>

          <span class={`find-count ${query && matches.length === 0 ? 'empty' : ''}`}>{countLabel}</span>

          <button
            type="button"
            class="find-act-btn"
            disabled={matches.length === 0}
            data-tip={zh ? '上一个匹配 (⇧Enter)' : 'Previous Match'}
            onClick={() => jumpToIndex(activeIdx - 1)}
          >
            ↑
          </button>
          <button
            type="button"
            class="find-act-btn"
            disabled={matches.length === 0}
            data-tip={zh ? '下一个匹配 (Enter)' : 'Next Match'}
            onClick={() => jumpToIndex(activeIdx + 1)}
          >
            ↓
          </button>
          <button
            type="button"
            class="find-act-btn"
            disabled={matches.length === 0}
            data-tip={zh ? '多光标选中全部匹配 (⌥Enter)' : 'Select All Matches'}
            onClick={handleSelectAllMatches}
          >
            ∀
          </button>
          <button
            type="button"
            class="find-act-btn"
            data-tip={zh ? '关闭 (Esc)' : 'Close'}
            onClick={() => {
              onClose();
              view?.focus();
            }}
          >
            <XIcon size={11} />
          </button>
        </div>

        {error && <div class="find-error-hint">{error}</div>}

        {showReplace && (
          <div class="find-row">
            <div class="find-input-wrap">
              <input
                class="find-input"
                value={replaceText}
                disabled={readOnly}
                placeholder={zh ? '替换为...' : 'Replace...'}
                onInput={(e) => setReplaceText((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    handleReplaceAll();
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    handleReplaceOne();
                  }
                }}
              />
              <div class="find-flags">
                <button
                  type="button"
                  class={`find-flag-btn ${preserveCase ? 'active' : ''}`}
                  data-tip={zh ? '保留大小写 (Preserve Case)' : 'Preserve Case'}
                  onClick={() => setPreserveCase((v) => !v)}
                >
                  AB
                </button>
              </div>
            </div>
            <button
              type="button"
              class="find-replace-btn"
              disabled={readOnly || matches.length === 0}
              data-tip={zh ? '替换当前匹配 (Enter)' : 'Replace'}
              onClick={handleReplaceOne}
            >
              {zh ? '替换' : 'Replace'}
            </button>
            <button
              type="button"
              class="find-replace-btn"
              disabled={readOnly || matches.length === 0}
              data-tip={zh ? '全部替换 (⌘Enter)' : 'Replace All'}
              onClick={handleReplaceAll}
            >
              {zh ? '全替' : 'All'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
