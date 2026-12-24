import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, SymbolItem } from '@shared/types';
import { bridge } from '../api';
import { t } from '../i18n';
import { FileIcon } from './Icons';

interface QuickFileItem {
  absPath: string;
  relPath: string;
  repoPath?: string;
  repoName: string;
  repoColor: string;
  line?: number;
}

export interface QuickCommandItem {
  id: string;
  label: string;
  shortcut?: string;
  run: () => void;
}

interface Props {
  locale: Locale;
  projectId: string;
  activeFilePath?: string | null;
  initialPrefix?: string;
  commands?: QuickCommandItem[];
  onClose: () => void;
  onSelect: (item: QuickFileItem) => void;
  onJumpLine?: (line: number) => void;
}

export function QuickOpen({
  locale,
  projectId,
  activeFilePath,
  initialPrefix = '',
  commands = [],
  onClose,
  onSelect,
  onJumpLine,
}: Props): JSX.Element {
  const [files, setFiles] = useState<QuickFileItem[]>([]);
  const [symbols, setSymbols] = useState<SymbolItem[]>([]);
  const [query, setQuery] = useState(initialPrefix);
  const [selectedIdx, setSelectedIdx] = useState(0);

  const trimmed = query.trimStart();
  const mode: 'file' | 'symbol' | 'line' | 'cmd' = trimmed.startsWith('>')
    ? 'cmd'
    : trimmed.startsWith('@')
      ? 'symbol'
      : trimmed.startsWith(':')
        ? 'line'
        : 'file';

  useEffect(() => {
    bridge
      .callTool<{ files: QuickFileItem[] }>('agy_fs_quick_open', { projectId })
      .then((res) => setFiles(res.files || []))
      .catch(() => setFiles([]));
  }, [projectId]);

  useEffect(() => {
    if (mode !== 'symbol' || !activeFilePath) return;
    bridge
      .callTool<{ symbols: SymbolItem[] }>('agy_fs_list_symbols', { absPath: activeFilePath })
      .then((res) => setSymbols(res.symbols || []))
      .catch(() => setSymbols([]));
  }, [mode, activeFilePath]);

  const rawBody = mode === 'file' ? trimmed : trimmed.slice(1).trim();
  const lineTargetMatch = mode === 'file' ? /^(.+?):(\d+)$/.exec(rawBody) : null;
  const fileFilter = (lineTargetMatch ? lineTargetMatch[1] : rawBody).toLowerCase();
  const explicitLine = lineTargetMatch ? Number(lineTargetMatch[2]) : undefined;
  const terms = fileFilter.split(/\s+/).filter(Boolean);

  const filteredFiles =
    mode === 'file'
      ? files
          .filter((f) => {
            if (terms.length === 0) return true;
            const hay = `${f.repoName}/${f.relPath}`.toLowerCase();
            return terms.every((term) => hay.includes(term));
          })
          .slice(0, 50)
      : [];

  const filteredSymbols =
    mode === 'symbol'
      ? symbols.filter((s) => !rawBody || s.name.toLowerCase().includes(rawBody.toLowerCase())).slice(0, 60)
      : [];

  const filteredCmds =
    mode === 'cmd'
      ? commands.filter((c) => !rawBody || c.label.toLowerCase().includes(rawBody.toLowerCase()))
      : [];

  const listLen =
    mode === 'file'
      ? filteredFiles.length
      : mode === 'symbol'
        ? filteredSymbols.length
        : mode === 'cmd'
          ? filteredCmds.length
          : 1;

  const commitIdx = (idx: number) => {
    if (mode === 'line') {
      const n = Number(rawBody);
      if (Number.isInteger(n) && n >= 1) onJumpLine?.(n);
      onClose();
    } else if (mode === 'symbol' && filteredSymbols[idx]) {
      onJumpLine?.(filteredSymbols[idx].line);
      onClose();
    } else if (mode === 'cmd' && filteredCmds[idx]) {
      filteredCmds[idx].run();
      onClose();
    } else if (mode === 'file' && filteredFiles[idx]) {
      onSelect({ ...filteredFiles[idx], line: explicitLine });
      onClose();
    }
  };

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-box" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border-primary)' }}>
          <input
            class="sc-input"
            autoFocus
            value={query}
            placeholder={`${t(locale, 'quickOpenPlaceholder')}  (@符号 :跳行 >命令)`}
            onInput={(e) => {
              setQuery((e.target as HTMLInputElement).value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(i + 1, Math.max(0, listLen - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                commitIdx(selectedIdx);
              }
            }}
          />
        </div>
        <div style={{ maxHeight: '340px', overflowY: 'auto', padding: '4px 0' }}>
          {mode === 'line' && (
            <div class="tree-row selected" style={{ padding: '0 12px', height: '28px' }} onClick={() => commitIdx(0)}>
              <span class="tree-row-label">跳转到第 {rawBody || '…'} 行</span>
            </div>
          )}
          {mode === 'symbol' &&
            (filteredSymbols.length === 0 ? (
              <div style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>无匹配符号</div>
            ) : (
              filteredSymbols.map((s, idx) => (
                <div
                  key={`${s.name}:${s.line}`}
                  class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                  style={{ padding: '0 12px', height: '28px' }}
                  onClick={() => commitIdx(idx)}
                >
                  <span class="tree-row-sub" style={{ minWidth: '52px' }}>{s.kind}</span>
                  <span class="tree-row-label">{s.name}</span>
                  <span class="tree-row-sub">:{s.line}</span>
                </div>
              ))
            ))}
          {mode === 'cmd' &&
            filteredCmds.map((c, idx) => (
              <div
                key={c.id}
                class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                style={{ padding: '0 12px', height: '28px' }}
                onClick={() => commitIdx(idx)}
              >
                <span class="tree-row-label">{c.label}</span>
                {c.shortcut && <span class="kbd">{c.shortcut}</span>}
              </div>
            ))}
          {mode === 'file' &&
            (filteredFiles.length === 0 ? (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-muted)' }}>
                {t(locale, 'noFilesFound')}
              </div>
            ) : (
              filteredFiles.map((item, idx) => {
                const name = item.relPath.split('/').pop() || item.relPath;
                return (
                  <div
                    key={item.absPath}
                    class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                    style={{ padding: '0 12px', height: '28px' }}
                    onClick={() => commitIdx(idx)}
                  >
                    <span class="repo-dot" style={{ background: item.repoColor }} />
                    <FileIcon name={name} />
                    <span class="tree-row-label">
                      {name}
                      <span class="tree-row-sub">
                        {item.repoName}/{item.relPath}
                      </span>
                    </span>
                  </div>
                );
              })
            ))}
        </div>
      </div>
    </div>
  );
}
