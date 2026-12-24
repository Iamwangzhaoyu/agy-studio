import { useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, SearchMatch, SearchResult } from '@shared/types';
import { bridge } from '../api';
import { t } from '../i18n';
import { FileIcon } from './Icons';

interface Props {
  locale: Locale;
  projectId: string | null;
  onOpenMatch: (absPath: string, line: number, repoPath?: string, repoColor?: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function SearchPanel({ locale, projectId, onOpenMatch, onToast }: Props): JSX.Element {
  const [query, setQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [fileGlob, setFileGlob] = useState('');
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);

  const runSearch = async (e?: Event) => {
    e?.preventDefault();
    if (!projectId || !query.trim()) return;
    setLoading(true);
    try {
      const res = await bridge.callTool<{ result: SearchResult }>('agy_fs_search', {
        projectId,
        query: query.trim(),
        regex,
        caseSensitive,
        fileGlob: fileGlob.trim() || undefined,
      });
      setResult(res.result);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleReplaceAll = async () => {
    if (!result || result.matches.length === 0 || !query.trim()) return;
    const uniqueFiles = [...new Set(result.matches.map((m) => m.absPath))];
    if (!confirm(`Replace "${query}" with "${replaceText}" across ${uniqueFiles.length} files?`)) return;
    setLoading(true);
    try {
      const res = await bridge.callTool<{ updatedFiles: number; totalReplacements: number }>('agy_fs_replace', {
        filePaths: uniqueFiles,
        query: query.trim(),
        replacement: replaceText,
        regex,
        caseSensitive,
      });
      onToast(`Replaced ${res.totalReplacements} occurrences in ${res.updatedFiles} files`, 'success');
      await runSearch();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  // Group matches by file
  const grouped = new Map<string, SearchMatch[]>();
  if (result) {
    for (const m of result.matches) {
      if (!grouped.has(m.absPath)) grouped.set(m.absPath, []);
      grouped.get(m.absPath)!.push(m);
    }
  }

  return (
    <>
      <div class="sidebar-header">
        <span>{t(locale, 'search')}</span>
        {result && (
          <span style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
            {result.matches.length} / {result.totalFiles} files ({result.engine})
          </span>
        )}
      </div>

      <form class="sc-toolbar" onSubmit={runSearch}>
        <div class="sc-toolbar-row">
          <input
            class="sc-input"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            placeholder={t(locale, 'searchPlaceholder')}
          />
          <button
            type="button"
            class={`icon-btn ${caseSensitive ? 'active' : ''}`}
            title="Case Sensitive"
            onClick={() => setCaseSensitive(!caseSensitive)}
          >
            Aa
          </button>
          <button
            type="button"
            class={`icon-btn ${regex ? 'active' : ''}`}
            title="Regular Expression"
            onClick={() => setRegex(!regex)}
          >
            .*
          </button>
        </div>

        <div class="sc-toolbar-row">
          <input
            class="sc-input"
            value={replaceText}
            onInput={(e) => setReplaceText((e.target as HTMLInputElement).value)}
            placeholder={t(locale, 'replacePlaceholder')}
          />
          <button
            type="button"
            class="btn-secondary"
            disabled={loading || !result || result.matches.length === 0}
            onClick={() => void handleReplaceAll()}
          >
            {t(locale, 'replaceAllBtn')}
          </button>
        </div>

        <div class="sc-toolbar-row">
          <input
            class="sc-input"
            value={fileGlob}
            onInput={(e) => setFileGlob((e.target as HTMLInputElement).value)}
            placeholder={t(locale, 'fileGlobPlaceholder')}
          />
          <button type="submit" class="btn-primary" disabled={loading || !query.trim()}>
            {t(locale, 'searchBtn')}
          </button>
        </div>
      </form>

      <div class="sidebar-scroll">
        {result && result.matches.length === 0 && (
          <div class="empty-editor" style={{ padding: '20px' }}>
            {t(locale, 'noMatches')}
          </div>
        )}

        {[...grouped.entries()].map(([absPath, matches]) => {
          const first = matches[0];
          const base = first.relPath.split('/').pop() || first.relPath;
          return (
            <div key={absPath} style={{ marginBottom: '4px' }}>
              <div
                class="tree-row"
                style={{ paddingLeft: '8px', fontWeight: 600, background: 'var(--bg-tertiary)' }}
                onClick={() => onOpenMatch(absPath, first.line, first.repoPath, first.repoColor)}
              >
                <span class="repo-dot" style={{ background: first.repoColor }} />
                <FileIcon name={base} />
                <span class="tree-row-label" title={first.relPath}>
                  {base} <span class="tree-row-sub">{first.repoName}/{first.relPath}</span>
                </span>
                <span class="project-tab-badge">{matches.length}</span>
              </div>
              {matches.map((m, idx) => (
                <div
                  key={`${m.line}:${m.column}:${idx}`}
                  class="tree-row"
                  style={{ paddingLeft: '22px', fontFamily: 'var(--font-mono)', fontSize: '11.5px' }}
                  onClick={() => onOpenMatch(absPath, m.line, m.repoPath, m.repoColor)}
                >
                  <span style={{ color: 'var(--text-muted)', minWidth: '28px' }}>{m.line}:</span>
                  <span class="tree-row-label">{m.lineText.trim()}</span>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
