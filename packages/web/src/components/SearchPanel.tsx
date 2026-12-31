import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { GlobalSearchMatchContext, Locale, SearchMatch, SearchResult } from '@shared/types';
import { bridge, isImeComposing } from '../api';
import { t } from '../i18n';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import { computeVirtualWindow } from '../utils/universalFilePreview';
import { CompactActionMenu, type CompactActionItem } from './CompactActionMenu';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import {
  BookOpenIcon,
  ChevronIcon,
  ExternalIcon,
  FileIcon,
  RefreshIcon,
  ReplaceIcon,
  SearchNavIcon,
  SettingsIcon,
  XIcon,
} from './Icons';

interface Props {
  locale: Locale;
  projectId: string | null;
  repos?: Array<{ path: string; name: string; color: string }>;
  openFilePaths: string[];
  modifiedFilePaths?: string[];
  folderScopePreset?: { includePath: string; nonce: number } | null;
  queryPreset?: { query: string; nonce: number } | null;
  onOpenMatch: (ctx: GlobalSearchMatchContext, opts?: { preview?: boolean }) => void;
  onExportResults?: (query: string, matches: SearchMatch[]) => void;
  onClearHighlight?: () => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onReplaced: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function applyPreserveCaseLocal(matched: string, replacement: string): string {
  if (!matched || !replacement) return replacement;
  if (matched === matched.toUpperCase() && matched !== matched.toLowerCase()) {
    return replacement.toUpperCase();
  }
  if (matched === matched.toLowerCase() && matched !== matched.toUpperCase()) {
    return replacement.toLowerCase();
  }
  if (matched[0] === matched[0].toUpperCase() && matched.slice(1) === matched.slice(1).toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function matchKey(m: SearchMatch): string {
  return `${m.absPath}:${m.line}:${m.column}`;
}

function isUnsafeRegexPattern(pattern: string): string | null {
  if (pattern.length > 500) return '正则表达式过长（超过 500 字符上限）';
  const nestedQuantifier = /\((?:[^()\\]|\\.)*?(?:\+|\*|\{\d+,\d*\})(?:[^()\\]|\\.)*\)\s*(?:\+|\*|\{\d+,\d*\})/;
  const stackedWildcards = /(?:\.[*+][^.*+]*){4,}/;
  if (nestedQuantifier.test(pattern) || stackedWildcards.test(pattern)) {
    return '检测到高风险嵌套量词正则（可能导致 ReDoS 卡死），请简化表达式';
  }
  const quantifiedAlt = /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*(?:\+|\*|\{\d+,\d*\})/;
  if (quantifiedAlt.test(pattern)) {
    for (const m of pattern.matchAll(/\(([^()]+)\)\s*(?:\+|\*|\{\d+,\d*\})/g)) {
      const inner = m[1];
      if (!inner || !inner.includes('|')) continue;
      const branches = inner.split('|').map((b) => b.replace(/^\?:?/, ''));
      const hasInnerQuant = /[+*]/.test(inner);
      let hasPrefixOverlap = false;
      for (let i = 0; i < branches.length && !hasPrefixOverlap; i++) {
        for (let j = i + 1; j < branches.length; j++) {
          const a = branches[i];
          const b = branches[j];
          if (a && b && (a.startsWith(b) || b.startsWith(a))) {
            hasPrefixOverlap = true;
            break;
          }
        }
      }
      if (hasInnerQuant || hasPrefixOverlap) {
        return '检测到高风险回溯正则（可能导致 ReDoS 卡死），请简化表达式';
      }
    }
  }
  return null;
}

const SEARCH_HIST_KEY = 'agy_search_query_hist';
const REPLACE_HIST_KEY = 'agy_search_replace_hist';
function loadHist(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 30) : [];
  } catch {
    return [];
  }
}
function pushHist(key: string, prev: string[], val: string): string[] {
  const v = val.trim();
  if (!v) return prev;
  const next = [v, ...prev.filter((x) => x !== v)].slice(0, 30);
  try { localStorage.setItem(key, JSON.stringify(next)); } catch {}
  return next;
}

export function SearchPanel({
  locale,
  projectId,
  repos = [],
  openFilePaths,
  modifiedFilePaths = [],
  folderScopePreset,
  queryPreset,
  onOpenMatch,
  onExportResults,
  onClearHighlight,
  onRequestConfirm,
  onReplaced,
  onToast,
}: Props): JSX.Element {
  const queryRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(500);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setViewportH(el.clientHeight || 500);
    const ro = new ResizeObserver(() => setViewportH(el.clientHeight || 500));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const [query, setQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [showReplace, setShowReplace] = useState(true);
  const [showDetails, setShowDetails] = useState(true);

  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [preserveCase, setPreserveCase] = useState(false);

  const [includePattern, setIncludePattern] = useState('');
  const [excludePattern, setExcludePattern] = useState('');
  const [onlyOpenFiles, setOnlyOpenFiles] = useState(false);
  const [onlyModifiedFiles, setOnlyModifiedFiles] = useState(false);
  const [useIgnoreFiles, setUseIgnoreFiles] = useState(true);

  const [selectedRepo, setSelectedRepo] = useState('');
  const [queryHist, setQueryHist] = useState<string[]>(() => loadHist(SEARCH_HIST_KEY));
  const [replaceHist, setReplaceHist] = useState<string[]>(() => loadHist(REPLACE_HIST_KEY));
  const queryHistIdxRef = useRef(-1);
  const replaceHistIdxRef = useRef(-1);

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [dismissedFiles, setDismissedFiles] = useState<Record<string, boolean>>({});
  const [dismissedMatches, setDismissedMatches] = useState<Record<string, boolean>>({});
  const [selectedKey, setSelectedKey] = useState<string>('');
  const searchSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  const skipNextDebounceRef = useRef(false);
  const lastProjectIdRef = useRef<string | null>(projectId);

  useEffect(() => {
    if (lastProjectIdRef.current !== projectId) {
      lastProjectIdRef.current = projectId;
      searchSeqRef.current++;
      if (debounceTimerRef.current) window.clearTimeout(debounceTimerRef.current);
      setLoading(false);
      setResult(null);
      setCollapsedFiles({});
      setDismissedFiles({});
      setDismissedMatches({});
      setSelectedKey('');
      setIncludePattern('');
      setSelectedRepo('');
      onClearHighlight?.();
    }
  }, [projectId]);

  useEffect(() => {
    if (!folderScopePreset) return;
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setIncludePattern(folderScopePreset.includePath);
    setShowDetails(true);
    setOnlyOpenFiles(false);
    window.setTimeout(() => {
      queryRef.current?.focus();
      queryRef.current?.select();
    }, 30);
  }, [folderScopePreset?.nonce]);

  useEffect(() => {
    if (!queryPreset?.query) return;
    skipNextDebounceRef.current = true;
    setQuery(queryPreset.query);
    window.setTimeout(() => {
      queryRef.current?.focus();
      void runSearch({ queryOverride: queryPreset.query });
    }, 30);
  }, [queryPreset?.nonce]);

  useEffect(() => {
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (skipNextDebounceRef.current) {
      skipNextDebounceRef.current = false;
      return;
    }
    if (!projectId || !query) {
      searchSeqRef.current++;
      setResult(null);
      setLoading(false);
      onClearHighlight?.();
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      void runSearch();
    }, 280);
    return () => {
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [query, includePattern, excludePattern, projectId]);

  const emitOpenMatch = (m: SearchMatch, preview = true) => {
    setSelectedKey(matchKey(m));
    onOpenMatch({
      absPath: m.absPath,
      line: m.line,
      column: m.column,
      matchLength: Math.max(1, m.matchLength || m.matchText.length),
      query,
      caseSensitive,
      wholeWord,
      regex,
      repoPath: m.repoPath,
      repoColor: m.repoColor,
    }, { preview });
  };

  const runSearch = async (overrides?: {
    queryOverride?: string;
    includeOverride?: string;
    excludeOverride?: string;
    caseOverride?: boolean;
    wholeWordOverride?: boolean;
    regexOverride?: boolean;
    onlyOpenOverride?: boolean;
    onlyModifiedOverride?: boolean;
    useIgnoreOverride?: boolean;
    repoOverride?: string;
  }) => {
    const activeQuery = overrides?.queryOverride ?? query;
    if (!projectId || !activeQuery) return;
    const useRe = overrides?.regexOverride ?? regex;
    if (useRe) {
      const unsafeMsg = isUnsafeRegexPattern(activeQuery);
      if (unsafeMsg) {
        onToast(unsafeMsg, 'error');
        return;
      }
      try {
        new RegExp(activeQuery);
      } catch (e) {
        onToast(`正则表达式语法错误: ${e instanceof Error ? e.message : String(e)}`, 'error');
        return;
      }
    }

    setQueryHist((prev) => pushHist(SEARCH_HIST_KEY, prev, activeQuery));
    queryHistIdxRef.current = -1;
    const seq = ++searchSeqRef.current;
    setLoading(true);
    setDismissedFiles({});
    setDismissedMatches({});
    const effectiveInclude = (overrides?.includeOverride ?? includePattern).trim();
    const effectiveRepo = overrides?.repoOverride !== undefined ? overrides.repoOverride : selectedRepo;
    const effOnlyOpen = overrides?.onlyOpenOverride ?? onlyOpenFiles;
    const effOnlyMod = overrides?.onlyModifiedOverride ?? onlyModifiedFiles;
    const restrictedPaths = effOnlyMod
      ? modifiedFilePaths
      : effOnlyOpen
        ? openFilePaths
        : undefined;
    try {
      const res = await bridge.callTool<{ result: SearchResult }>('agy_fs_search', {
        projectId,
        query: activeQuery,
        regex: useRe,
        caseSensitive: overrides?.caseOverride ?? caseSensitive,
        wholeWord: overrides?.wholeWordOverride ?? wholeWord,
        includePattern: effectiveInclude || undefined,
        excludePattern: (overrides?.excludeOverride ?? excludePattern).trim() || undefined,
        useIgnoreFiles: overrides?.useIgnoreOverride ?? useIgnoreFiles,
        onlyOpenFiles: effOnlyOpen || effOnlyMod,
        openFilePaths: restrictedPaths,
        repoPath: effectiveRepo || undefined,
      });
      if (seq !== searchSeqRef.current) return;
      setResult(res.result);
      setCollapsedFiles({});
      if (res.result.matches.length > 0) {
        setSelectedKey(matchKey(res.result.matches[0]));
      }
    } catch (err) {
      if (seq !== searchSeqRef.current) return;
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (seq === searchSeqRef.current) setLoading(false);
    }
  };

  const flatVisibleRef = useRef<SearchMatch[]>([]);

  const handleReplaceSingle = async (m: SearchMatch) => {
    const prevScrollTop = scrollRef.current?.scrollTop ?? 0;
    const visibleSnapshot = flatVisibleRef.current;
    const curKey = matchKey(m);
    const curIdx = visibleSnapshot.findIndex((item) => matchKey(item) === curKey);
    const nextCandidate = curIdx >= 0 ? (visibleSnapshot[curIdx + 1] ?? visibleSnapshot[curIdx - 1] ?? null) : null;
    try {
      const matchLen = Math.max(0, m.matchLength || m.matchText.length);
      const res = await bridge.callTool<{ ok: boolean; replacedLength?: number; lineDelta?: number; error?: string }>('agy_fs_replace_one', {
        absPath: m.absPath,
        line: m.line,
        column: m.column,
        matchLength: matchLen,
        replacement: replaceText,
        preserveCase,
        query: regex ? query : undefined,
        regex,
        caseSensitive,
      });
      if (!res.ok) throw new Error(res.error || '替换失败');
      const actualReplLen = typeof res.replacedLength === 'number' ? res.replacedLength : replaceText.length;
      const lineDelta = typeof res.lineDelta === 'number' ? res.lineDelta : 0;
      const delta = lineDelta === 0 ? actualReplLen - matchLen : 0;
      const prefix = `${m.absPath}:${m.line}:`;
      const filePrefix = `${m.absPath}:`;
      setDismissedMatches((prev) => {
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (delta !== 0 && k.startsWith(prefix)) {
            const col = Number(k.slice(prefix.length));
            if (Number.isFinite(col) && col > m.column) {
              next[`${prefix}${Math.max(1, col + delta)}`] = v;
              continue;
            }
          }
          if (lineDelta !== 0 && k.startsWith(filePrefix)) {
            const rest = k.slice(filePrefix.length);
            const sepIdx = rest.indexOf(':');
            if (sepIdx > 0) {
              const ln = Number(rest.slice(0, sepIdx));
              const colPart = rest.slice(sepIdx + 1);
              if (Number.isFinite(ln) && ln > m.line) {
                next[`${filePrefix}${Math.max(1, ln + lineDelta)}:${colPart}`] = v;
                continue;
              }
            }
          }
          next[k] = v;
        }
        next[curKey] = true;
        return next;
      });
      if (delta !== 0 || lineDelta !== 0) {
        setResult((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            matches: prev.matches.map((item) => {
              if (item.absPath !== m.absPath) return item;
              if (lineDelta !== 0 && item.line > m.line) {
                return { ...item, line: Math.max(1, item.line + lineDelta) };
              }
              if (delta !== 0 && item.line === m.line && item.column > m.column) {
                return { ...item, column: Math.max(1, item.column + delta) };
              }
              return item;
            }),
          };
        });
      }
      if (nextCandidate) {
        let nextLine = nextCandidate.line;
        let nextCol = nextCandidate.column;
        if (nextCandidate.absPath === m.absPath) {
          if (lineDelta !== 0 && nextLine > m.line) nextLine = Math.max(1, nextLine + lineDelta);
          else if (delta !== 0 && nextLine === m.line && nextCol > m.column) nextCol = Math.max(1, nextCol + delta);
        }
        setSelectedKey(`${nextCandidate.absPath}:${nextLine}:${nextCol}`);
      } else {
        setSelectedKey('');
      }
      requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = prevScrollTop;
        }
      });
      onReplaced();
      onToast('已替换 1 处匹配', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const requestReplaceFiles = (targetPaths: string[]) => {
    if (!query || targetPaths.length === 0) return;
    const truncatedWarn = result?.truncated && targetPaths.length > 1
      ? '\n注意：当前搜索结果已达到上限被截断，本次仅替换当前列出的文件，建议缩小搜索范围。'
      : '';
    onRequestConfirm({
      title: '确认批量替换',
      message: `确定将 ${targetPaths.length} 个文件中的匹配内容替换为新文本吗？${truncatedWarn}`,
      detail: `查找: "${query}"\n替换为: "${replaceText}"`,
      confirmLabel: '确认替换',
      danger: true,
      onConfirm: async () => {
        setLoading(true);
        try {
          const res = await bridge.callTool<{ updatedFiles: number; totalReplacements: number; skippedFiles?: number }>('agy_fs_replace', {
            filePaths: targetPaths,
            query,
            replacement: replaceText,
            regex,
            caseSensitive,
            wholeWord,
            preserveCase,
          });
          const skippedCount = typeof res.skippedFiles === 'number' ? res.skippedFiles : 0;
          const skippedHint = skippedCount > 0 ? `（跳过 ${skippedCount} 个受限/过大文件）` : '';
          onToast(`已替换 ${res.totalReplacements} 处（${res.updatedFiles} 个文件）${skippedHint}`, 'success');
          onReplaced();
          await runSearch();
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          setLoading(false);
        }
      },
    });
  };

  const grouped = new Map<string, SearchMatch[]>();
  const flatVisible: SearchMatch[] = [];
  const allActiveMatches: SearchMatch[] = [];
  if (result) {
    for (const m of result.matches) {
      if (selectedRepo && m.repoPath !== selectedRepo) continue;
      if (dismissedFiles[m.absPath]) continue;
      if (dismissedMatches[matchKey(m)]) continue;
      if (!grouped.has(m.absPath)) grouped.set(m.absPath, []);
      grouped.get(m.absPath)!.push(m);
      allActiveMatches.push(m);
      if (!collapsedFiles[m.absPath]) flatVisible.push(m);
    }
  }
  flatVisibleRef.current = flatVisible;

  const navStateRef = useRef({ matches: allActiveMatches, selectedKey, emitOpenMatch });
  navStateRef.current = { matches: allActiveMatches, selectedKey, emitOpenMatch };
  useEffect(() => {
    const onNav = (e: Event) => {
      const detail = (e as CustomEvent<{ dir?: 1 | -1; delta?: 1 | -1 }>).detail;
      const dir = detail?.dir ?? detail?.delta ?? 1;
      const { matches, selectedKey: sk, emitOpenMatch: open } = navStateRef.current;
      if (matches.length === 0) return;
      const idx = matches.findIndex((m) => matchKey(m) === sk);
      const nextIdx = idx < 0 ? 0 : (idx + dir + matches.length) % matches.length;
      open(matches[nextIdx]);
    };
    window.addEventListener('agy:search-nav', onNav);
    return () => window.removeEventListener('agy:search-nav', onNav);
  }, []);

  const allFileKeys = [...grouped.keys()];
  const allCollapsed = allFileKeys.length > 0 && allFileKeys.every((k) => collapsedFiles[k]);
  const visibleMatchCount = [...grouped.values()].reduce((acc, arr) => acc + arr.length, 0);

  const toggleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const k of allFileKeys) next[k] = !allCollapsed;
    setCollapsedFiles(next);
  };

  const handleListKeyDown = (e: KeyboardEvent) => {
    if (isImeComposing(e)) return;
    if (flatVisible.length === 0) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClearHighlight?.();
      return;
    }
    const curIdx = flatVisible.findIndex((m) => matchKey(m) === selectedKey);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = flatVisible[(curIdx + 1) % flatVisible.length];
      emitOpenMatch(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = flatVisible[(curIdx - 1 + flatVisible.length) % flatVisible.length];
      emitOpenMatch(prev);
    } else if (e.key === 'Enter' && curIdx >= 0) {
      e.preventDefault();
      emitOpenMatch(flatVisible[curIdx], false);
    }
  };

  const renderHighlightedLine = (m: SearchMatch): JSX.Element => {
    const raw = m.lineText;
    const trimOffset = raw.length - raw.trimStart().length;
    const trimmed = raw.trimStart();
    const firstLineNeedle = (m.matchText.includes('\n') ? m.matchText.split('\n')[0] : m.matchText) || '';
    const start = Math.max(0, m.column - 1);
    const len = Math.max(1, m.matchLength || firstLineNeedle.length);
    let adjStart = Math.max(0, start - trimOffset);
    let adjEnd = Math.min(trimmed.length, adjStart + len);
    if (raw.startsWith('…') && firstLineNeedle) {
      const approxOffset = Math.max(0, 62 - trimOffset);
      const lowerTrimmed = trimmed.toLowerCase();
      const lowerNeedle = firstLineNeedle.toLowerCase();
      let idx = lowerTrimmed.indexOf(lowerNeedle, approxOffset);
      if (idx < 0) idx = lowerTrimmed.indexOf(lowerNeedle);
      if (idx >= 0) {
        adjStart = idx;
        adjEnd = Math.min(trimmed.length, idx + firstLineNeedle.length);
      }
    } else if (
      firstLineNeedle &&
      trimmed.slice(adjStart, adjEnd).toLowerCase() !== firstLineNeedle.toLowerCase()
    ) {
      const idx = trimmed.toLowerCase().indexOf(firstLineNeedle.toLowerCase());
      if (idx >= 0) {
        adjStart = idx;
        adjEnd = Math.min(trimmed.length, idx + firstLineNeedle.length);
      }
    }
    const hitSlice = trimmed.slice(adjStart, adjEnd);
    const showDiff = showReplace && replaceText.length > 0;
    let previewRepl = replaceText;
    if (showDiff && regex && query && !isUnsafeRegexPattern(query)) {
      try {
        const safeRaw = raw.length > 1000 ? raw.slice(0, 1000) : raw;
        const re = new RegExp(query, caseSensitive ? 'g' : 'gi');
        let computed: string | null = null;
        let mExec: RegExpExecArray | null;
        while ((mExec = re.exec(safeRaw)) !== null) {
          const mStart = mExec.index;
          const mEnd = mStart + mExec[0].length;
          if (mStart === start || (mStart <= start && mEnd >= start + len)) {
            computed = replaceText.replace(/\$(\$|&|`|'|\d{1,2}|<[^>]+>)/g, (tok, g) => {
              if (g === '$') return '$';
              if (g === '&') return mExec![0];
              if (g === '`') return raw.slice(0, mStart);
              if (g === "'") return raw.slice(mEnd);
              if (g.startsWith('<') && g.endsWith('>')) {
                const name = g.slice(1, -1);
                return mExec!.groups?.[name] ?? '';
              }
              const idx = Number(g);
              return idx >= 1 && idx < mExec!.length ? (mExec![idx] ?? '') : tok;
            });
            break;
          }
          if (mExec[0].length === 0) re.lastIndex++;
        }
        previewRepl = computed ?? hitSlice.replace(new RegExp(query, caseSensitive ? '' : 'i'), replaceText);
      } catch {
        previewRepl = replaceText;
      }
    }
    if (showDiff && preserveCase) {
      previewRepl = applyPreserveCaseLocal(hitSlice, previewRepl);
    }
    return (
      <span class="tree-row-label">
        {trimmed.slice(0, adjStart)}
        {showDiff ? (
          <>
            <span class="search-del-old">{hitSlice}</span>
            <span class="search-add-new">{previewRepl}</span>
          </>
        ) : (
          <span class="search-hit">{hitSlice}</span>
        )}
        {trimmed.slice(adjEnd)}
      </span>
    );
  };

  return (
    <>
      <div class="sidebar-header">
        <span>{t(locale, 'search')}</span>
        <div class="sidebar-header-actions" style={{ display: 'flex', gap: '2px', alignItems: 'center' }}>
          <button
            class="icon-btn"
            data-tip={t(locale, 'refresh')}
            disabled={!query || loading}
            onClick={() => void runSearch()}
          >
            <RefreshIcon size={13} />
          </button>
          <span class="header-actions-inline">
            {onExportResults && allActiveMatches.length > 0 && (
              <button
                class="icon-btn"
                data-tip="导出搜索结果到只读标签页"
                onClick={() => onExportResults(query, allActiveMatches)}
              >
                <ExternalIcon size={12} />
              </button>
            )}
            <button
              class="icon-btn"
              data-tip={t(locale, 'clearSearch')}
              disabled={!result && !query}
              onClick={() => {
                setQuery('');
                setResult(null);
                setDismissedFiles({});
                setDismissedMatches({});
                setSelectedKey('');
                onClearHighlight?.();
              }}
            >
              <XIcon size={12} />
            </button>
            <button
              class="icon-btn"
              data-tip={allCollapsed ? t(locale, 'expandAll') : t(locale, 'collapseAll')}
              disabled={allFileKeys.length === 0}
              onClick={toggleCollapseAll}
            >
              <ChevronIcon open={!allCollapsed} size={11} />
            </button>
          </span>
          <span class="header-actions-compact">
            <CompactActionMenu
              title={locale === 'zh-CN' ? '更多搜索操作' : 'More Search Actions'}
              items={[
                ...(onExportResults && allActiveMatches.length > 0
                  ? [
                      {
                        id: 'export',
                        label: locale === 'zh-CN' ? '导出搜索结果到标签页' : 'Export Results to Tab',
                        icon: <ExternalIcon size={12} />,
                        onClick: () => onExportResults(query, allActiveMatches),
                      },
                    ]
                  : []),
                {
                  id: 'toggle-collapse',
                  label: allCollapsed ? t(locale, 'expandAll') : t(locale, 'collapseAll'),
                  icon: <ChevronIcon open={!allCollapsed} size={11} />,
                  disabled: allFileKeys.length === 0,
                  onClick: toggleCollapseAll,
                },
                {
                  id: 'clear',
                  label: t(locale, 'clearSearch'),
                  icon: <XIcon size={12} />,
                  disabled: !result && !query,
                  separatorBefore: true,
                  onClick: () => {
                    setQuery('');
                    setResult(null);
                    setDismissedFiles({});
                    setDismissedMatches({});
                    setSelectedKey('');
                    onClearHighlight?.();
                  },
                },
              ]}
            />
          </span>
        </div>
      </div>

      <div class="search-box-section">
        <div class="search-row-grid">
          <button
            type="button"
            class="search-collapse-btn"
            data-tip={t(locale, 'toggleReplace')}
            onClick={() => setShowReplace((v) => !v)}
          >
            <ChevronIcon open={showReplace} size={11} />
          </button>

          <div class="search-inputs-col">
            <div class={`search-input-wrap search-query-wrap ${loading ? 'border-beam' : ''}`}>
              <textarea
                ref={queryRef}
                class="search-textarea"
                rows={Math.min(4, Math.max(1, query.split('\n').length))}
                value={query}
                onInput={(e) => setQuery((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void runSearch();
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    onClearHighlight?.();
                  } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !query.includes('\n') && queryHist.length > 0) {
                    e.preventDefault();
                    const nextIdx = e.key === 'ArrowUp'
                      ? Math.min(queryHist.length - 1, queryHistIdxRef.current + 1)
                      : Math.max(-1, queryHistIdxRef.current - 1);
                    queryHistIdxRef.current = nextIdx;
                    setQuery(nextIdx >= 0 ? queryHist[nextIdx] : '');
                  }
                }}
                placeholder={t(locale, 'searchPlaceholder')}
              />
              <div class="search-inline-toggles">
                <button
                  type="button"
                  class={`search-opt-btn ${caseSensitive ? 'active' : ''}`}
                  data-tip={t(locale, 'matchCase')}
                  onClick={() => {
                    const next = !caseSensitive;
                    setCaseSensitive(next);
                    if (query) void runSearch({ caseOverride: next });
                  }}
                >
                  Aa
                </button>
                <button
                  type="button"
                  class={`search-opt-btn ${wholeWord ? 'active' : ''}`}
                  data-tip={t(locale, 'wholeWord')}
                  style={{ textDecoration: 'underline' }}
                  onClick={() => {
                    const next = !wholeWord;
                    setWholeWord(next);
                    if (query) void runSearch({ wholeWordOverride: next });
                  }}
                >
                  ab
                </button>
                <button
                  type="button"
                  class={`search-opt-btn ${regex ? 'active' : ''}`}
                  data-tip={t(locale, 'useRegex')}
                  onClick={() => {
                    const next = !regex;
                    setRegex(next);
                    if (query) void runSearch({ regexOverride: next });
                  }}
                >
                  .*
                </button>
                <button
                  type="button"
                  class="search-opt-btn"
                  data-tip="立即执行搜索 (Enter)"
                  disabled={!query || loading}
                  onClick={() => void runSearch()}
                >
                  <SearchNavIcon size={12} />
                </button>
              </div>
            </div>

            {showReplace && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <div class="search-input-wrap" style={{ flex: 1 }}>
                  <input
                    class="search-inline-input"
                    value={replaceText}
                    onInput={(e) => setReplaceText((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter' && replaceText) {
                        setReplaceHist((prev) => pushHist(REPLACE_HIST_KEY, prev, replaceText));
                        replaceHistIdxRef.current = -1;
                      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && replaceHist.length > 0) {
                        e.preventDefault();
                        const nextIdx = e.key === 'ArrowUp'
                          ? Math.min(replaceHist.length - 1, replaceHistIdxRef.current + 1)
                          : Math.max(-1, replaceHistIdxRef.current - 1);
                        replaceHistIdxRef.current = nextIdx;
                        setReplaceText(nextIdx >= 0 ? replaceHist[nextIdx] : '');
                      }
                    }}
                    placeholder={t(locale, 'replacePlaceholder')}
                  />
                  <div class="search-inline-toggles">
                    <button
                      type="button"
                      class={`search-opt-btn ${preserveCase ? 'active' : ''}`}
                      data-tip={t(locale, 'preserveCase')}
                      onClick={() => setPreserveCase((v) => !v)}
                    >
                      AB
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  class="icon-btn"
                  style={{ border: '1px solid var(--border-primary)', height: '28px', width: '28px' }}
                  data-tip={t(locale, 'replaceAllBtn')}
                  disabled={loading || allFileKeys.length === 0}
                  onClick={() => requestReplaceFiles(allFileKeys)}
                >
                  <ReplaceIcon size={13} />
                </button>
              </div>
            )}
          </div>
        </div>

        <div class="search-meta-row">
          <span class="search-meta-text">
            {loading
              ? '正在搜索...'
              : result
                ? `${visibleMatchCount} ${locale === 'zh-CN' ? '个结果，位于' : 'results in'} ${allFileKeys.length} ${locale === 'zh-CN' ? '个文件' : 'files'}${result.truncated ? '+' : ''}`
                : ''}
          </span>
          <button
            type="button"
            class={`icon-btn ${showDetails ? 'active' : ''}`}
            data-tip={t(locale, 'toggleSearchDetails')}
            onClick={() => setShowDetails((v) => !v)}
          >
            ···
          </button>
        </div>

        {(selectedRepo || includePattern.trim() || excludePattern.trim() || onlyOpenFiles || !useIgnoreFiles) && (
          <div class="search-active-filters">
            {selectedRepo && (
              <span class="search-filter-pill">
                <span>仓库: {repos.find((r) => r.path === selectedRepo)?.name || selectedRepo}</span>
                <button type="button" onClick={() => { setSelectedRepo(''); if (query) void runSearch({ repoOverride: '' }); }}>×</button>
              </span>
            )}
            {includePattern.trim() && (
              <span class="search-filter-pill">
                <span>包含: {includePattern.trim()}</span>
                <button type="button" onClick={() => { skipNextDebounceRef.current = true; setIncludePattern(''); if (query) void runSearch({ includeOverride: '' }); }}>×</button>
              </span>
            )}
            {excludePattern.trim() && (
              <span class="search-filter-pill">
                <span>排除: {excludePattern.trim()}</span>
                <button type="button" onClick={() => { skipNextDebounceRef.current = true; setExcludePattern(''); if (query) void runSearch({ excludeOverride: '' }); }}>×</button>
              </span>
            )}
            {onlyOpenFiles && (
              <span class="search-filter-pill">
                <span>仅打开文件</span>
                <button type="button" onClick={() => { setOnlyOpenFiles(false); if (query) void runSearch({ onlyOpenOverride: false }); }}>×</button>
              </span>
            )}
            {!useIgnoreFiles && (
              <span class="search-filter-pill">
                <span>含忽略文件</span>
                <button type="button" onClick={() => { setUseIgnoreFiles(true); if (query) void runSearch({ useIgnoreOverride: true }); }}>×</button>
              </span>
            )}
          </div>
        )}

        {showDetails && (
          <div class="search-details-wrap">
            {repos.length > 1 && (
              <div>
                <div class="search-field-label">限定仓库</div>
                <select
                  class="sc-input"
                  style={{ height: '24px', padding: '0 6px', fontSize: '11px' }}
                  value={selectedRepo}
                  onChange={(e) => {
                    const next = (e.target as HTMLSelectElement).value;
                    setSelectedRepo(next);
                    if (query) void runSearch({ repoOverride: next });
                  }}
                >
                  <option value="">全部仓库 ({repos.length})</option>
                  {repos.map((r) => (
                    <option key={r.path} value={r.path}>{r.name}</option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <div class="search-field-label">{t(locale, 'includeFilesLabel')}</div>
              <div class="search-input-wrap">
                <input
                  class="search-inline-input"
                  value={includePattern}
                  onInput={(e) => setIncludePattern((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void runSearch();
                  }}
                  placeholder={t(locale, 'includeFilesPlaceholder')}
                />
                <button
                  type="button"
                  class={`search-opt-btn ${onlyOpenFiles ? 'solid-active' : ''}`}
                  data-tip={t(locale, 'onlyOpenFiles')}
                  onClick={() => {
                    const next = !onlyOpenFiles;
                    setOnlyOpenFiles(next);
                    if (next) setOnlyModifiedFiles(false);
                    if (query) void runSearch({ onlyOpenOverride: next, onlyModifiedOverride: next ? false : onlyModifiedFiles });
                  }}
                >
                  <BookOpenIcon size={12} />
                </button>
                <button
                  type="button"
                  class={`search-opt-btn ${onlyModifiedFiles ? 'solid-active' : ''}`}
                  disabled={modifiedFilePaths.length === 0}
                  data-tip={locale === 'zh-CN' ? `仅在当前已修改文件 (${modifiedFilePaths.length}) 中搜索` : `Search only modified files (${modifiedFilePaths.length})`}
                  onClick={() => {
                    const next = !onlyModifiedFiles;
                    setOnlyModifiedFiles(next);
                    if (next) setOnlyOpenFiles(false);
                    if (query) void runSearch({ onlyModifiedOverride: next, onlyOpenOverride: next ? false : onlyOpenFiles });
                  }}
                >
                  <span style={{ fontSize: '10px', fontWeight: 700 }}>M</span>
                </button>
              </div>
            </div>

            <div>
              <div class="search-field-label">{t(locale, 'excludeFilesLabel')}</div>
              <div class="search-input-wrap">
                <input
                  class="search-inline-input"
                  value={excludePattern}
                  onInput={(e) => setExcludePattern((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void runSearch();
                  }}
                  placeholder={t(locale, 'excludeFilesPlaceholder')}
                />
                <button
                  type="button"
                  class={`search-opt-btn ${useIgnoreFiles ? 'solid-active' : ''}`}
                  data-tip={t(locale, 'useIgnoreFiles')}
                  onClick={() => {
                    const next = !useIgnoreFiles;
                    setUseIgnoreFiles(next);
                    if (query) void runSearch({ useIgnoreOverride: next });
                  }}
                >
                  <SettingsIcon size={12} />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        class="sidebar-scroll"
        tabIndex={0}
        onKeyDown={handleListKeyDown}
        onScroll={(e) => setScrollTop((e.currentTarget as HTMLDivElement).scrollTop)}
      >
        {result && allFileKeys.length === 0 && (
          <div class="empty-editor" style={{ padding: '20px' }}>
            {t(locale, 'noMatches')}
          </div>
        )}

        {(() => {
          type FlatSearchRow =
            | { kind: 'file'; absPath: string; matches: SearchMatch[] }
            | { kind: 'match'; absPath: string; match: SearchMatch; idx: number };
          const flatRows: FlatSearchRow[] = [];
          for (const [absPath, matches] of grouped.entries()) {
            flatRows.push({ kind: 'file', absPath, matches });
            if (!collapsedFiles[absPath]) {
              matches.forEach((match, idx) => flatRows.push({ kind: 'match', absPath, match, idx }));
            }
          }
          const useVirtual = flatRows.length > 120;
          const win = useVirtual
            ? computeVirtualWindow({
                totalCount: flatRows.length,
                scrollTop,
                viewportHeight: viewportH,
                rowHeight: 24,
                overscan: 15,
                threshold: 120,
              })
            : { virtualized: false, startIndex: 0, endIndex: flatRows.length, topSpacer: 0, bottomSpacer: 0 };
          const slice = flatRows.slice(win.startIndex, win.endIndex);

          const renderRow = (row: FlatSearchRow) => {
            if (row.kind === 'file') {
              const first = row.matches[0];
              const base = first.relPath.split('/').pop() || first.relPath;
              const isCollapsed = !!collapsedFiles[row.absPath];
              const fileCompactItems: CompactActionItem[] = [
                ...(showReplace
                  ? [
                      {
                        id: 'replace-file',
                        label: t(locale, 'replaceFileBtn'),
                        icon: <ReplaceIcon size={12} />,
                        onClick: () => requestReplaceFiles([row.absPath]),
                      },
                    ]
                  : []),
                {
                  id: 'dismiss-file',
                  label: locale === 'zh-CN' ? '从结果中隐藏此文件' : 'Dismiss File',
                  icon: <XIcon size={11} />,
                  onClick: () => setDismissedFiles((prev) => ({ ...prev, [row.absPath]: true })),
                },
              ];
              return (
                <div
                  key={`f:${row.absPath}`}
                  class="tree-row"
                  style={{ paddingLeft: '6px', fontWeight: 600, background: 'var(--bg-tertiary)', height: '24px' }}
                  draggable
                  onDragStart={(e) => {
                    setInternalDragActive(true);
                    if (e.dataTransfer) {
                      e.dataTransfer.effectAllowed = 'copyMove';
                      setCrossWindowFileDrag(
                        e.dataTransfer,
                        [{ absPath: row.absPath, label: base }],
                        {
                          mime: AGY_DRAG_MIME,
                          data: JSON.stringify({ source: 'tree', absPath: row.absPath, repoPath: first.repoPath, repoColor: first.repoColor }),
                        },
                      );
                    }
                  }}
                  onDragEnd={() => setInternalDragActive(false)}
                  onClick={() =>
                    setCollapsedFiles((prev) => ({ ...prev, [row.absPath]: !prev[row.absPath] }))
                  }
                >
                  <ChevronIcon open={!isCollapsed} />
                  <span class="repo-dot" style={{ background: first.repoColor }} />
                  <FileIcon name={base} />
                  <span class="tree-row-label file-label-pair" data-tip={`${first.repoName}/${first.relPath}`}>
                    <span class="file-label-name">{base}</span>
                    <span class="file-label-path">
                      {first.relPath.includes('/')
                        ? `${first.repoName}/${first.relPath.slice(0, first.relPath.lastIndexOf('/'))}`
                        : first.repoName}
                    </span>
                  </span>
                  <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                    <span class="row-actions-inline">
                      {showReplace && (
                        <button
                          class="tab-icon-btn"
                          data-tip={t(locale, 'replaceFileBtn')}
                          onClick={() => requestReplaceFiles([row.absPath])}
                        >
                          <ReplaceIcon size={12} />
                        </button>
                      )}
                      <button
                        class="tab-icon-btn"
                        data-tip="从结果列表中隐藏此文件"
                        onClick={() => setDismissedFiles((prev) => ({ ...prev, [row.absPath]: true }))}
                      >
                        <XIcon size={11} />
                      </button>
                    </span>
                    <span class="row-actions-compact">
                      <CompactActionMenu items={fileCompactItems} />
                    </span>
                  </span>
                  <span class="project-tab-badge">{row.matches.length}</span>
                </div>
              );
            }
            const m = row.match;
            const mk = matchKey(m);
            const isSel = selectedKey === mk;
            const matchCompactItems: CompactActionItem[] = [
              ...(showReplace
                ? [
                    {
                      id: 'replace-one',
                      label: locale === 'zh-CN' ? '替换此匹配项' : 'Replace Match',
                      icon: <ReplaceIcon size={11} />,
                      onClick: () => void handleReplaceSingle(m),
                    },
                  ]
                : []),
              {
                id: 'dismiss-one',
                label: locale === 'zh-CN' ? '排除此匹配项' : 'Dismiss Match',
                icon: <XIcon size={10} />,
                onClick: () => setDismissedMatches((prev) => ({ ...prev, [mk]: true })),
              },
            ];
            return (
              <div
                key={`m:${row.absPath}:${m.line}:${m.column}:${row.idx}`}
                class={`tree-row search-match-row ${isSel ? 'selected' : ''}`}
                style={{ paddingLeft: '24px', fontFamily: 'var(--font-mono)', fontSize: '11.5px', height: '24px' }}
                draggable
                onDragStart={(e) => {
                  setInternalDragActive(true);
                  if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'copyMove';
                    setCrossWindowFileDrag(
                      e.dataTransfer,
                      [{ absPath: m.absPath, line: m.line }],
                      {
                        mime: AGY_DRAG_MIME,
                        data: JSON.stringify({ source: 'tree', absPath: m.absPath, repoPath: m.repoPath, repoColor: m.repoColor }),
                      },
                    );
                  }
                }}
                onDragEnd={() => setInternalDragActive(false)}
                onClick={() => emitOpenMatch(m, true)}
                onDblClick={() => emitOpenMatch(m, false)}
              >
                <span style={{ color: 'var(--text-muted)', minWidth: '30px', flexShrink: 0 }}>
                  {m.line}:
                </span>
                {renderHighlightedLine(m)}
                <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                  <span class="row-actions-inline">
                    {showReplace && (
                      <button
                        class="tab-icon-btn"
                        data-tip="替换此匹配项"
                        onClick={() => void handleReplaceSingle(m)}
                      >
                        <ReplaceIcon size={11} />
                      </button>
                    )}
                    <button
                      class="tab-icon-btn"
                      data-tip="排除此匹配项"
                      onClick={() => setDismissedMatches((prev) => ({ ...prev, [mk]: true }))}
                    >
                      <XIcon size={10} />
                    </button>
                  </span>
                  <span class="row-actions-compact">
                    <CompactActionMenu items={matchCompactItems} />
                  </span>
                </span>
              </div>
            );
          };

          if (!useVirtual) return slice.map(renderRow);
          return (
            <div>
              {win.topSpacer > 0 && <div style={{ height: `${win.topSpacer}px` }} />}
              {slice.map(renderRow)}
              {win.bottomSpacer > 0 && <div style={{ height: `${win.bottomSpacer}px` }} />}
            </div>
          );
        })()}
      </div>
    </>
  );
}
