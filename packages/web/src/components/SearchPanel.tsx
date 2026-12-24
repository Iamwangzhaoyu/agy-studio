import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, SearchMatch, SearchResult } from '@shared/types';
import { bridge } from '../api';
import { t } from '../i18n';
import { ChevronIcon, FileIcon, RefreshIcon } from './Icons';

interface Props {
  locale: Locale;
  projectId: string | null;
  openFilePaths: string[];
  folderScopePreset?: { includePath: string; nonce: number } | null;
  onOpenMatch: (absPath: string, line: number, repoPath?: string, repoColor?: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function SearchPanel({
  locale,
  projectId,
  openFilePaths,
  folderScopePreset,
  onOpenMatch,
  onToast,
}: Props): JSX.Element {
  const queryRef = useRef<HTMLTextAreaElement>(null);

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
  const [useIgnoreFiles, setUseIgnoreFiles] = useState(true);

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [dismissedFiles, setDismissedFiles] = useState<Record<string, boolean>>({});

  // Respond to "Find in Folder" from FileTree right-click menu
  useEffect(() => {
    if (!folderScopePreset) return;
    setIncludePattern(folderScopePreset.includePath);
    setShowDetails(true);
    setOnlyOpenFiles(false);
    window.setTimeout(() => {
      queryRef.current?.focus();
      queryRef.current?.select();
    }, 30);
  }, [folderScopePreset?.nonce]);

  const runSearch = async (overrides?: {
    includeOverride?: string;
    excludeOverride?: string;
    caseOverride?: boolean;
    wholeWordOverride?: boolean;
    regexOverride?: boolean;
    onlyOpenOverride?: boolean;
    useIgnoreOverride?: boolean;
  }) => {
    if (!projectId || !query) return;
    setLoading(true);
    setDismissedFiles({});
    try {
      const res = await bridge.callTool<{ result: SearchResult }>('agy_fs_search', {
        projectId,
        query,
        regex: overrides?.regexOverride ?? regex,
        caseSensitive: overrides?.caseOverride ?? caseSensitive,
        wholeWord: overrides?.wholeWordOverride ?? wholeWord,
        includePattern: (overrides?.includeOverride ?? includePattern).trim() || undefined,
        excludePattern: (overrides?.excludeOverride ?? excludePattern).trim() || undefined,
        useIgnoreFiles: overrides?.useIgnoreOverride ?? useIgnoreFiles,
        onlyOpenFiles: overrides?.onlyOpenOverride ?? onlyOpenFiles,
        openFilePaths: (overrides?.onlyOpenOverride ?? onlyOpenFiles) ? openFilePaths : undefined,
      });
      setResult(res.result);
      setCollapsedFiles({});
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleReplaceFiles = async (targetPaths: string[]) => {
    if (!query || targetPaths.length === 0) return;
    if (!confirm(`${t(locale, 'replaceAllBtn')} "${query}" -> "${replaceText}" (${targetPaths.length} files)?`)) {
      return;
    }
    setLoading(true);
    try {
      const res = await bridge.callTool<{ updatedFiles: number; totalReplacements: number }>('agy_fs_replace', {
        filePaths: targetPaths,
        query,
        replacement: replaceText,
        regex,
        caseSensitive,
        wholeWord,
        preserveCase,
      });
      onToast(`已替换 ${res.totalReplacements} 处（${res.updatedFiles} 个文件）`, 'success');
      await runSearch();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  const grouped = new Map<string, SearchMatch[]>();
  if (result) {
    for (const m of result.matches) {
      if (dismissedFiles[m.absPath]) continue;
      if (!grouped.has(m.absPath)) grouped.set(m.absPath, []);
      grouped.get(m.absPath)!.push(m);
    }
  }

  const allFileKeys = [...grouped.keys()];
  const allCollapsed = allFileKeys.length > 0 && allFileKeys.every((k) => collapsedFiles[k]);
  const visibleMatchCount = [...grouped.values()].reduce((acc, arr) => acc + arr.length, 0);

  const toggleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const k of allFileKeys) next[k] = !allCollapsed;
    setCollapsedFiles(next);
  };

  const renderHighlightedLine = (m: SearchMatch): JSX.Element => {
    const raw = m.lineText;
    const start = Math.max(0, m.column - 1);
    const len = Math.max(1, m.matchLength || m.matchText.length);
    const trimOffset = raw.length - raw.trimStart().length;
    const trimmed = raw.trimStart();
    const adjStart = Math.max(0, start - trimOffset);
    const adjEnd = Math.min(trimmed.length, adjStart + len);
    return (
      <span class="tree-row-label">
        {trimmed.slice(0, adjStart)}
        <span class="search-hit">{trimmed.slice(adjStart, adjEnd)}</span>
        {trimmed.slice(adjEnd)}
      </span>
    );
  };

  return (
    <>
      {/* Header matching VS Code / Cursor Search toolbar */}
      <div class="sidebar-header">
        <span>{t(locale, 'search')}</span>
        <div style={{ display: 'flex', gap: '2px' }}>
          <button
            class="icon-btn"
            title={t(locale, 'refresh')}
            disabled={!query || loading}
            onClick={() => void runSearch()}
          >
            <RefreshIcon />
          </button>
          <button
            class="icon-btn"
            title={t(locale, 'clearSearch')}
            disabled={!result && !query}
            onClick={() => {
              setQuery('');
              setResult(null);
              setDismissedFiles({});
            }}
          >
            ✕
          </button>
          <button
            class="icon-btn"
            title={allCollapsed ? t(locale, 'expandAll') : t(locale, 'collapseAll')}
            disabled={allFileKeys.length === 0}
            onClick={toggleCollapseAll}
          >
            {allCollapsed ? '⊞' : '⊟'}
          </button>
        </div>
      </div>

      {/* Search + Replace + Include/Exclude Controls */}
      <div class="search-box-section">
        <div class="search-row-grid">
          <button
            type="button"
            class="search-collapse-btn"
            title={t(locale, 'toggleReplace')}
            onClick={() => setShowReplace((v) => !v)}
          >
            <ChevronIcon open={showReplace} size={11} />
          </button>

          <div class="search-inputs-col">
            {/* Multiline Search Box with Aa / ab / .* */}
            <div class="search-input-wrap">
              <textarea
                ref={queryRef}
                class="search-textarea"
                rows={Math.min(4, Math.max(1, query.split('\n').length))}
                value={query}
                onInput={(e) => setQuery((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void runSearch();
                  }
                }}
                placeholder={t(locale, 'searchPlaceholder')}
              />
              <div class="search-inline-toggles">
                <button
                  type="button"
                  class={`search-opt-btn ${caseSensitive ? 'active' : ''}`}
                  title={t(locale, 'matchCase')}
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
                  title={t(locale, 'wholeWord')}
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
                  title={t(locale, 'useRegex')}
                  onClick={() => {
                    const next = !regex;
                    setRegex(next);
                    if (query) void runSearch({ regexOverride: next });
                  }}
                >
                  .*
                </button>
              </div>
            </div>

            {/* Replace Box with AB (Preserve Case) & Replace All */}
            {showReplace && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <div class="search-input-wrap" style={{ flex: 1 }}>
                  <input
                    class="search-inline-input"
                    value={replaceText}
                    onInput={(e) => setReplaceText((e.target as HTMLInputElement).value)}
                    placeholder={t(locale, 'replacePlaceholder')}
                  />
                  <div class="search-inline-toggles">
                    <button
                      type="button"
                      class={`search-opt-btn ${preserveCase ? 'active' : ''}`}
                      title={t(locale, 'preserveCase')}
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
                  title={t(locale, 'replaceAllBtn')}
                  disabled={loading || allFileKeys.length === 0}
                  onClick={() => void handleReplaceFiles(allFileKeys)}
                >
                  ⇄
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Toggle Files to Include / Exclude */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingLeft: '22px' }}>
          <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
            {loading
              ? '...'
              : result
                ? `${visibleMatchCount} ${locale === 'zh-CN' ? '个结果，位于' : 'results in'} ${allFileKeys.length} ${locale === 'zh-CN' ? '个文件' : 'files'}${result.truncated ? '+' : ''}`
                : ''}
          </span>
          <button
            type="button"
            class={`icon-btn ${showDetails ? 'active' : ''}`}
            title={t(locale, 'toggleSearchDetails')}
            onClick={() => setShowDetails((v) => !v)}
          >
            ···
          </button>
        </div>

        {showDetails && (
          <div style={{ paddingLeft: '22px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {/* Files to include + Only Open Editors toggle */}
            <div>
              <div class="search-field-label">
                <span>{t(locale, 'includeFilesLabel')}</span>
              </div>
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
                  title={t(locale, 'onlyOpenFiles')}
                  onClick={() => {
                    const next = !onlyOpenFiles;
                    setOnlyOpenFiles(next);
                    if (query) void runSearch({ onlyOpenOverride: next });
                  }}
                >
                  📖
                </button>
              </div>
            </div>

            {/* Files to exclude + Use Ignore Files toggle */}
            <div>
              <div class="search-field-label">
                <span>{t(locale, 'excludeFilesLabel')}</span>
              </div>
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
                  title={t(locale, 'useIgnoreFiles')}
                  onClick={() => {
                    const next = !useIgnoreFiles;
                    setUseIgnoreFiles(next);
                    if (query) void runSearch({ useIgnoreOverride: next });
                  }}
                >
                  ⚙
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Grouped Search Results */}
      <div class="sidebar-scroll">
        {result && allFileKeys.length === 0 && (
          <div class="empty-editor" style={{ padding: '20px' }}>
            {t(locale, 'noMatches')}
          </div>
        )}

        {[...grouped.entries()].map(([absPath, matches]) => {
          const first = matches[0];
          const base = first.relPath.split('/').pop() || first.relPath;
          const isCollapsed = !!collapsedFiles[absPath];

          return (
            <div key={absPath} style={{ marginBottom: '2px' }}>
              <div
                class="tree-row"
                style={{ paddingLeft: '6px', fontWeight: 600, background: 'var(--bg-tertiary)' }}
                onClick={() =>
                  setCollapsedFiles((prev) => ({ ...prev, [absPath]: !prev[absPath] }))
                }
              >
                <ChevronIcon open={!isCollapsed} />
                <span class="repo-dot" style={{ background: first.repoColor }} />
                <FileIcon name={base} />
                <span class="tree-row-label" title={`${first.repoName}/${first.relPath}`}>
                  {base} <span class="tree-row-sub">{first.repoName}/{first.relPath}</span>
                </span>
                <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                  {showReplace && (
                    <button
                      class="tab-icon-btn"
                      title={t(locale, 'replaceFileBtn')}
                      onClick={() => void handleReplaceFiles([absPath])}
                    >
                      ⇄
                    </button>
                  )}
                  <button
                    class="tab-icon-btn"
                    title={t(locale, 'close')}
                    onClick={() => setDismissedFiles((prev) => ({ ...prev, [absPath]: true }))}
                  >
                    ×
                  </button>
                </span>
                <span class="project-tab-badge">{matches.length}</span>
              </div>

              {!isCollapsed &&
                matches.map((m, idx) => (
                  <div
                    key={`${m.line}:${m.column}:${idx}`}
                    class="tree-row"
                    style={{ paddingLeft: '24px', fontFamily: 'var(--font-mono)', fontSize: '11.5px' }}
                    onClick={() => onOpenMatch(absPath, m.line, m.repoPath, m.repoColor)}
                  >
                    <span style={{ color: 'var(--text-muted)', minWidth: '30px', flexShrink: 0 }}>
                      {m.line}:
                    </span>
                    {renderHighlightedLine(m)}
                  </div>
                ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
