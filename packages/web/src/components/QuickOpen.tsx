import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, SymbolItem, WorkspaceSymbolItem } from '@shared/types';
import { bridge, isImeComposing } from '../api';
import { t } from '../i18n';
import { fmtShortcut } from '../utils/platform';
import { EyeIcon, FileIcon } from './Icons';

const quickOpenFilesCache = new Map<string, QuickFileItem[]>();
const quickPreviewCache = new Map<string, { lines: string[]; language: string; totalLines: number; isBinary?: boolean }>();
const CMD_MRU_KEY = 'agy_cmd_palette_mru';

function loadCmdMru(): string[] {
  try {
    const raw = localStorage.getItem(CMD_MRU_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
}

function recordCmdMru(id: string): string[] {
  const prev = loadCmdMru();
  const next = [id, ...prev.filter((x) => x !== id)].slice(0, 8);
  try {
    localStorage.setItem(CMD_MRU_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export interface QuickFileItem {
  absPath: string;
  relPath: string;
  repoPath?: string;
  repoName: string;
  repoColor: string;
  line?: number;
}

export type QuickCommandGroup = 'AI' | 'Git' | 'View' | 'File';

export interface QuickCommandItem {
  id: string;
  label: string;
  group?: QuickCommandGroup;
  keywords?: string;
  icon?: JSX.Element;
  shortcut?: string;
  run: () => void;
}

interface Props {
  locale: Locale;
  projectId: string;
  projectRev?: string | number;
  activeFilePath?: string | null;
  mruPaths?: string[];
  initialPrefix?: string;
  commands?: QuickCommandItem[];
  onClose: () => void;
  onSelect: (item: QuickFileItem) => void;
  onSelectSplit?: (item: QuickFileItem, direction: 'horizontal' | 'vertical') => void;
  onSelectWorkspaceSymbol?: (item: WorkspaceSymbolItem) => void;
  onJumpLine?: (line: number) => void;
}

interface FuzzyResult {
  score: number;
  indices: number[];
}

export function fuzzyMatch(pattern: string, target: string): FuzzyResult | null {
  const p = pattern.toLowerCase();
  const s = target.toLowerCase();
  if (!p) return { score: 0, indices: [] };
  let pi = 0;
  let score = 0;
  let prevIdx = -1;
  const indices: number[] = [];
  const lastSlash = target.lastIndexOf('/');

  for (let si = 0; si < s.length && pi < p.length; si++) {
    if (s[si] === p[pi]) {
      indices.push(si);
      score += 10;
      if (prevIdx === si - 1) score += 12; // consecutive bonus
      if (si === 0 || '/_- .'.includes(target[si - 1]) || (target[si] >= 'A' && target[si] <= 'Z')) {
        score += 15; // word boundary / camelCase bonus
      }
      if (si > lastSlash) score += 8; // filename match bonus
      prevIdx = si;
      pi++;
    }
  }
  if (pi < p.length) return null;
  score -= Math.min(30, target.length - p.length);
  return { score, indices };
}

function renderHighlighted(text: string, indices?: number[]): JSX.Element {
  if (!indices || indices.length === 0) return <>{text}</>;
  const set = new Set(indices);
  const parts: JSX.Element[] = [];
  let buf = '';
  let inHl = false;
  for (let i = 0; i < text.length; i++) {
    const hl = set.has(i);
    if (hl !== inHl && buf) {
      parts.push(inHl ? <strong key={i} class="qo-hl">{buf}</strong> : <span key={i}>{buf}</span>);
      buf = '';
    }
    inHl = hl;
    buf += text[i];
  }
  if (buf) {
    parts.push(inHl ? <strong key="end" class="qo-hl">{buf}</strong> : <span key="end">{buf}</span>);
  }
  return <>{parts}</>;
}

export function QuickOpen({
  locale,
  projectId,
  projectRev = 0,
  activeFilePath,
  mruPaths = [],
  initialPrefix = '',
  commands = [],
  onClose,
  onSelect,
  onSelectSplit,
  onSelectWorkspaceSymbol,
  onJumpLine,
}: Props): JSX.Element {
  const cacheKey = `${projectId}:${projectRev}`;
  const [files, setFiles] = useState<QuickFileItem[]>(() => quickOpenFilesCache.get(cacheKey) || []);
  const [symbols, setSymbols] = useState<SymbolItem[]>([]);
  const [wsSymbols, setWsSymbols] = useState<WorkspaceSymbolItem[]>([]);
  const [wsLoading, setWsLoading] = useState(false);
  const [query, setQuery] = useState(initialPrefix);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [cmdMru, setCmdMru] = useState<string[]>(() => loadCmdMru());
  const [previewEnabled, setPreviewEnabled] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 640 : true));
  const [previewData, setPreviewData] = useState<{
    absPath: string;
    relPath: string;
    language: string;
    totalLines: number;
    focusLine?: number;
    lines: Array<{ num: number; text: string }>;
    isBinary?: boolean;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const trimmed = query.trimStart();
  const mode: 'file' | 'symbol' | 'workspaceSymbol' | 'line' | 'cmd' = trimmed.startsWith('>')
    ? 'cmd'
    : trimmed.startsWith('@')
      ? 'symbol'
      : trimmed.startsWith('#')
        ? 'workspaceSymbol'
        : trimmed.startsWith(':')
          ? 'line'
          : 'file';

  useEffect(() => {
    const cached = quickOpenFilesCache.get(cacheKey);
    if (cached) {
      setFiles(cached);
      return;
    }
    let cancelled = false;
    bridge
      .callTool<{ files: QuickFileItem[] }>('agy_fs_quick_open', { projectId })
      .then((res) => {
        const list = res.files || [];
        for (const k of quickOpenFilesCache.keys()) {
          if (k.startsWith(`${projectId}:`)) quickOpenFilesCache.delete(k);
        }
        if (quickOpenFilesCache.size > 20) {
          const firstKey = quickOpenFilesCache.keys().next().value;
          if (firstKey) quickOpenFilesCache.delete(firstKey);
        }
        quickOpenFilesCache.set(cacheKey, list);
        if (!cancelled) setFiles(list);
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, cacheKey]);

  useEffect(() => {
    if (mode !== 'symbol') return;
    if (!activeFilePath) {
      setSymbols([]);
      return;
    }
    bridge
      .callTool<{ symbols: SymbolItem[] }>('agy_fs_list_symbols', { absPath: activeFilePath })
      .then((res) => setSymbols(res.symbols || []))
      .catch(() => setSymbols([]));
  }, [mode, activeFilePath]);

  const rawBody = mode === 'file' ? trimmed : trimmed.slice(1).trim();

  useEffect(() => {
    if (mode !== 'workspaceSymbol') return;
    let cancelled = false;
    setWsLoading(true);
    const timer = window.setTimeout(() => {
      bridge
        .callTool<{ symbols: WorkspaceSymbolItem[] }>('agy_fs_workspace_symbols', {
          projectId,
          query: rawBody || undefined,
        })
        .then((res) => {
          if (!cancelled) setWsSymbols(res.symbols || []);
        })
        .catch(() => {
          if (!cancelled) setWsSymbols([]);
        })
        .finally(() => {
          if (!cancelled) setWsLoading(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, projectId, rawBody]);

  const lineTargetMatch = mode === 'file' ? /^(.+?):(\d+)$/.exec(rawBody) : null;
  const fileFilter = (lineTargetMatch ? lineTargetMatch[1] : rawBody).trim();
  const explicitLine = lineTargetMatch ? Number(lineTargetMatch[2]) : undefined;

  const mruRank = useMemo(() => {
    const map = new Map<string, number>();
    mruPaths.forEach((p, idx) => map.set(p, idx));
    return map;
  }, [mruPaths]);

  const filteredFiles = useMemo(() => {
    if (mode !== 'file') return [];
    if (!fileFilter) {
      return [...files]
        .sort((a, b) => {
          const ra = mruRank.has(a.absPath) ? mruRank.get(a.absPath)! : 99999;
          const rb = mruRank.has(b.absPath) ? mruRank.get(b.absPath)! : 99999;
          if (ra !== rb) return ra - rb;
          return a.relPath.localeCompare(b.relPath);
        })
        .slice(0, 60)
        .map((item) => ({ item, nameIndices: [] as number[], pathIndices: [] as number[] }));
    }
    const compactPattern = fileFilter.replace(/\s+/g, '');
    const scored: Array<{ item: QuickFileItem; score: number; nameIndices: number[]; pathIndices: number[] }> = [];
    for (const item of files) {
      const name = item.relPath.split('/').pop() || item.relPath;
      const fullPath = `${item.repoName}/${item.relPath}`;
      const mName = fuzzyMatch(compactPattern, name);
      const mPath = fuzzyMatch(compactPattern, fullPath);
      if (!mName && !mPath) continue;
      const mruBoost = mruRank.has(item.absPath) ? Math.max(0, 20 - mruRank.get(item.absPath)!) : 0;
      const bestScore = Math.max(mName ? mName.score + 30 : -9999, mPath ? mPath.score : -9999) + mruBoost;
      scored.push({
        item,
        score: bestScore,
        nameIndices: mName ? mName.indices : [],
        pathIndices: mPath ? mPath.indices : [],
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 60);
  }, [mode, files, fileFilter, mruRank]);

  const filteredSymbols = useMemo(() => {
    if (mode !== 'symbol') return [];
    if (!rawBody) return symbols.slice(0, 80).map((s) => ({ item: s, indices: [] as number[] }));
    const scored: Array<{ item: SymbolItem; score: number; indices: number[] }> = [];
    for (const s of symbols) {
      const m = fuzzyMatch(rawBody, s.name);
      if (m) scored.push({ item: s, score: m.score, indices: m.indices });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 80);
  }, [mode, symbols, rawBody]);

  const filteredWsSymbols = useMemo(() => {
    if (mode !== 'workspaceSymbol') return [];
    if (!rawBody) return wsSymbols.slice(0, 80).map((s) => ({ item: s, indices: [] as number[] }));
    const scored: Array<{ item: WorkspaceSymbolItem; score: number; indices: number[] }> = [];
    for (const s of wsSymbols) {
      const m = fuzzyMatch(rawBody, s.name);
      if (m) scored.push({ item: s, score: m.score, indices: m.indices });
      else if (s.relPath.toLowerCase().includes(rawBody.toLowerCase())) {
        scored.push({ item: s, score: 1, indices: [] });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 80);
  }, [mode, wsSymbols, rawBody]);

  const cmdMruRank = useMemo(() => {
    const map = new Map<string, number>();
    cmdMru.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [cmdMru]);

  const filteredCmds = useMemo(() => {
    if (mode !== 'cmd') return [];
    if (!rawBody) {
      return [...commands]
        .sort((a, b) => {
          const ra = cmdMruRank.has(a.id) ? cmdMruRank.get(a.id)! : 99999;
          const rb = cmdMruRank.has(b.id) ? cmdMruRank.get(b.id)! : 99999;
          if (ra !== rb) return ra - rb;
          return 0;
        })
        .map((c) => ({ item: c, indices: [] as number[], isRecent: cmdMruRank.has(c.id) }));
    }
    const scored: Array<{ item: QuickCommandItem; score: number; indices: number[]; isRecent: boolean }> = [];
    const qLower = rawBody.trim().toLowerCase();
    for (const c of commands) {
      const mLabel = fuzzyMatch(rawBody, c.label);
      const searchCorpus = `${c.group || ''} ${c.keywords || ''}`.trim();
      const mKw = searchCorpus ? fuzzyMatch(rawBody, searchCorpus) : null;
      const directHit = searchCorpus.toLowerCase().includes(qLower);
      if (mLabel || mKw || directHit) {
        const mruBoost = cmdMruRank.has(c.id) ? Math.max(0, 15 - cmdMruRank.get(c.id)!) : 0;
        const baseScore = Math.max(mLabel ? mLabel.score + 20 : -9999, mKw ? mKw.score : -9999, directHit ? 25 : -9999);
        scored.push({
          item: c,
          score: baseScore + mruBoost,
          indices: mLabel ? mLabel.indices : [],
          isRecent: cmdMruRank.has(c.id),
        });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }, [mode, commands, rawBody, cmdMruRank]);

  const listLen =
    mode === 'file'
      ? filteredFiles.length
      : mode === 'symbol'
        ? filteredSymbols.length
        : mode === 'workspaceSymbol'
          ? filteredWsSymbols.length
          : mode === 'cmd'
            ? filteredCmds.length
            : 1;

  useEffect(() => {
    setSelectedIdx((i) => Math.min(i, Math.max(0, listLen - 1)));
  }, [listLen]);

  useEffect(() => {
    const el = listRef.current?.querySelector('.tree-row.selected') as HTMLElement | null;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIdx, mode, query]);

  // Live right-pane code preview for selected file or workspace symbol (Zed / Telescope style)
  const previewTarget = useMemo<{ absPath: string; relPath: string; line?: number } | null>(() => {
    if (!previewEnabled) return null;
    if (mode === 'file' && filteredFiles[selectedIdx]) {
      const f = filteredFiles[selectedIdx].item;
      return { absPath: f.absPath, relPath: f.relPath, line: explicitLine };
    }
    if (mode === 'workspaceSymbol' && filteredWsSymbols[selectedIdx]) {
      const s = filteredWsSymbols[selectedIdx].item;
      return { absPath: s.absPath, relPath: s.relPath, line: s.line };
    }
    return null;
  }, [previewEnabled, mode, filteredFiles, filteredWsSymbols, selectedIdx, explicitLine]);

  useEffect(() => {
    if (!previewTarget) {
      setPreviewData(null);
      setPreviewLoading(false);
      return;
    }
    const buildWindow = (cached: { lines: string[]; language: string; totalLines: number; isBinary?: boolean }) => {
      const focus = previewTarget.line;
      const start = focus ? Math.max(1, focus - 10) : 1;
      const end = Math.min(cached.lines.length, start + 38);
      const slice: Array<{ num: number; text: string }> = [];
      for (let ln = start; ln <= end; ln++) {
        slice.push({ num: ln, text: cached.lines[ln - 1] ?? '' });
      }
      setPreviewData({
        absPath: previewTarget.absPath,
        relPath: previewTarget.relPath,
        language: cached.language,
        totalLines: cached.totalLines,
        focusLine: focus,
        lines: slice,
        isBinary: cached.isBinary,
      });
    };

    const previewCacheKey = `${projectRev}:${previewTarget.absPath}`;
    const existing = quickPreviewCache.get(previewCacheKey);
    if (existing) {
      buildWindow(existing);
      setPreviewLoading(false);
      return;
    }

    let cancelled = false;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      bridge
        .callTool<{ file?: { content?: string; language?: string; isBinary?: boolean } }>('agy_fs_read_file', {
          absPath: previewTarget.absPath,
        })
        .then((res) => {
          if (cancelled) return;
          const isBin = Boolean(res.file?.isBinary);
          const raw = typeof res.file?.content === 'string' ? res.file.content : '';
          const allLines = isBin ? [] : raw.split(/\r?\n/);
          const entry = {
            lines: allLines.slice(0, 600),
            language: res.file?.language || 'text',
            totalLines: allLines.length,
            isBinary: isBin,
          };
          if (quickPreviewCache.size > 40) {
            const first = quickPreviewCache.keys().next().value;
            if (first) quickPreviewCache.delete(first);
          }
          quickPreviewCache.set(previewCacheKey, entry);
          buildWindow(entry);
        })
        .catch(() => {
          if (!cancelled) setPreviewData(null);
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [previewTarget?.absPath, previewTarget?.line, projectRev]);

  const commitIdx = (idx: number, split = false) => {
    if (mode === 'line') {
      const n = Number(rawBody);
      if (Number.isInteger(n) && n >= 1) onJumpLine?.(n);
      onClose();
    } else if (mode === 'symbol' && filteredSymbols[idx]) {
      onJumpLine?.(filteredSymbols[idx].item.line);
      onClose();
    } else if (mode === 'workspaceSymbol' && filteredWsSymbols[idx]) {
      const sym = filteredWsSymbols[idx].item;
      if (onSelectWorkspaceSymbol) {
        onSelectWorkspaceSymbol(sym);
      } else {
        onSelect({
          absPath: sym.absPath,
          relPath: sym.relPath,
          repoName: sym.repoName || '',
          repoColor: sym.repoColor || '#6b7280',
          line: sym.line,
        });
      }
      onClose();
    } else if (mode === 'cmd' && filteredCmds[idx]) {
      const cmd = filteredCmds[idx].item;
      setCmdMru(recordCmdMru(cmd.id));
      cmd.run();
      onClose();
    } else if (mode === 'file' && filteredFiles[idx]) {
      const target = { ...filteredFiles[idx].item, line: explicitLine };
      if (split && onSelectSplit) onSelectSplit(target, 'horizontal');
      else onSelect(target);
      onClose();
    }
  };

  const showPreviewPane = previewEnabled && (mode === 'file' || mode === 'workspaceSymbol');

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class={`modal-box quick-open-box ${showPreviewPane ? 'with-preview' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div class="qo-input-row">
          <input
            class="sc-input"
            autoFocus
            value={query}
            placeholder={`${t(locale, 'quickOpenPlaceholder')}  (@符号 #全仓符号 :跳行 >命令 · ${fmtShortcut('Mod+↵')}分屏)`}
            onInput={(e) => {
              setQuery((e.target as HTMLInputElement).value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Escape') {
                e.stopPropagation();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(i + 1, Math.max(0, listLen - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                commitIdx(selectedIdx, e.metaKey || e.altKey);
              }
            }}
          />
          {(mode === 'file' || mode === 'workspaceSymbol') && (
            <button
              type="button"
              class={`icon-btn ${previewEnabled ? 'active' : ''}`}
              style={{ flexShrink: 0 }}
              data-tip={locale === 'zh-CN' ? '开启 / 关闭右侧实时代码预览' : 'Toggle Live Preview'}
              onClick={() => setPreviewEnabled((v) => !v)}
            >
              <EyeIcon size={12} />
            </button>
          )}
        </div>
        <div class="qo-body">
          <div ref={listRef} class="qo-list-col">
          {mode === 'line' && (
            <div class="tree-row selected" style={{ padding: '0 12px', height: '28px' }} onClick={() => commitIdx(0)}>
              <span class="tree-row-label">跳转到第 {rawBody || '…'} 行</span>
            </div>
          )}
          {mode === 'symbol' &&
            (filteredSymbols.length === 0 ? (
              <div style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>无匹配符号</div>
            ) : (
              filteredSymbols.map(({ item: s, indices }, idx) => (
                <div
                  key={`${s.name}:${s.line}:${idx}`}
                  class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                  style={{ padding: '0 12px', height: '28px' }}
                  onClick={() => commitIdx(idx)}
                >
                  <span class="tree-row-sub" style={{ minWidth: '56px' }}>{s.kind}</span>
                  <span class="tree-row-label">{renderHighlighted(s.name, indices)}</span>
                  <span class="tree-row-sub">:{s.line}</span>
                </div>
              ))
            ))}
          {mode === 'workspaceSymbol' &&
            (wsLoading ? (
              <div style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>正在扫描工作区符号...</div>
            ) : filteredWsSymbols.length === 0 ? (
              <div style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>无匹配工作区符号</div>
            ) : (
              filteredWsSymbols.map(({ item: s, indices }, idx) => (
                <div
                  key={`${s.absPath}:${s.name}:${s.line}:${idx}`}
                  class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                  style={{ padding: '0 12px', height: '28px' }}
                  onClick={() => commitIdx(idx)}
                >
                  <span class="repo-dot" style={{ background: s.repoColor || '#6b7280' }} />
                  <span class="kbd" style={{ fontSize: '9px', minWidth: '48px', textAlign: 'center' }}>{s.kind}</span>
                  <span class="tree-row-label file-label-pair">
                    <span class="file-label-name">{renderHighlighted(s.name, indices)}</span>
                    <span class="file-label-path">{s.relPath}:{s.line}</span>
                  </span>
                </div>
              ))
            ))}
          {mode === 'cmd' &&
            (filteredCmds.length === 0 ? (
              <div style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>
                {locale === 'en-US' ? 'No matching commands' : '无匹配命令'}
              </div>
            ) : (
              filteredCmds.map(({ item: c, indices, isRecent }, idx) => {
                const groupLabel =
                  c.group === 'AI'
                    ? t(locale, 'cmdGroupAI')
                    : c.group === 'Git'
                      ? t(locale, 'cmdGroupGit')
                      : c.group === 'View'
                        ? t(locale, 'cmdGroupView')
                        : c.group === 'File'
                          ? t(locale, 'cmdGroupFile')
                          : '';
                const showRecentHeader = !rawBody && idx === 0 && isRecent;
                return (
                  <div key={c.id}>
                    {showRecentHeader && (
                      <div class="qo-section-header">{t(locale, 'cmdRecent')}</div>
                    )}
                    <div
                      class={`tree-row qo-cmd-row ${idx === selectedIdx ? 'selected' : ''}`}
                      style={{ padding: '0 12px', height: '28px' }}
                      onClick={() => commitIdx(idx)}
                    >
                      {c.icon && <span class="qo-cmd-icon">{c.icon}</span>}
                      {groupLabel && <span class="qo-cmd-group">{groupLabel}</span>}
                      <span class="tree-row-label">{renderHighlighted(c.label, indices)}</span>
                      {!rawBody && isRecent && <span class="kbd" style={{ fontSize: '9px' }}>{t(locale, 'cmdRecent')}</span>}
                      {c.shortcut && <span class="kbd">{fmtShortcut(c.shortcut)}</span>}
                    </div>
                  </div>
                );
              })
            ))}
          {mode === 'file' &&
            (filteredFiles.length === 0 ? (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-muted)' }}>
                {t(locale, 'noFilesFound')}
              </div>
            ) : (
              filteredFiles.map(({ item, nameIndices, pathIndices }, idx) => {
                const name = item.relPath.split('/').pop() || item.relPath;
                const dir = item.relPath.includes('/') ? item.relPath.slice(0, item.relPath.lastIndexOf('/')) : '';
                const dirLabel = dir ? `${item.repoName}/${dir}` : item.repoName;
                const dirIndices = pathIndices?.filter((i) => i < dirLabel.length);
                const isRecent = !fileFilter && mruRank.has(item.absPath);
                return (
                  <div
                    key={item.absPath}
                    class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                    style={{ padding: '0 12px', height: '28px' }}
                    onClick={(e) => commitIdx(idx, e.metaKey || e.altKey)}
                  >
                    <span class="repo-dot" style={{ background: item.repoColor }} />
                    <FileIcon name={name} />
                    <span class="tree-row-label file-label-pair">
                      <span class="file-label-name">{renderHighlighted(name, nameIndices)}</span>
                      <span class="file-label-path">{renderHighlighted(dirLabel, dirIndices)}</span>
                    </span>
                    {isRecent && <span class="kbd" style={{ fontSize: '9px' }}>最近</span>}
                  </div>
                );
              })
            ))}
          </div>
          {showPreviewPane && (
            <div class="qo-preview-col">
              {previewLoading && !previewData ? (
                <div class="qo-preview-empty">{locale === 'zh-CN' ? '加载预览...' : 'Loading preview...'}</div>
              ) : !previewData ? (
                <div class="qo-preview-empty">{locale === 'zh-CN' ? '选择文件或符号即可实时预览源码' : 'Select an item to preview'}</div>
              ) : (
                <>
                  <div class="qo-preview-head">
                    <span class="qo-preview-path" title={previewData.absPath}>{previewData.relPath}</span>
                    <span class="kbd" style={{ fontSize: '9.5px' }}>{previewData.language}</span>
                    {!previewData.isBinary && <span class="qo-preview-lines">{previewData.totalLines}L</span>}
                  </div>
                  {previewData.isBinary ? (
                    <div class="qo-preview-empty">{locale === 'zh-CN' ? '二进制文件（按 Enter 打开预览器）' : 'Binary file (press Enter to preview)'}</div>
                  ) : (
                    <div class="qo-preview-code">
                      {previewData.lines.map((ln) => (
                        <div key={ln.num} class={`qo-preview-line ${previewData.focusLine === ln.num ? 'focus' : ''}`}>
                          <span class="qo-preview-ln">{ln.num}</span>
                          <span class="qo-preview-text">{ln.text || ' '}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
