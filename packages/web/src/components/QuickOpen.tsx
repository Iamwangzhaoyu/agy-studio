import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { bridge } from '../api';
import { t } from '../i18n';
import { FileIcon } from './Icons';

interface QuickFileItem {
  absPath: string;
  relPath: string;
  repoPath?: string;
  repoName: string;
  repoColor: string;
}

interface Props {
  locale: Locale;
  projectId: string;
  onClose: () => void;
  onSelect: (item: QuickFileItem) => void;
}

export function QuickOpen({ locale, projectId, onClose, onSelect }: Props): JSX.Element {
  const [files, setFiles] = useState<QuickFileItem[]>([]);
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    bridge
      .callTool<{ files: QuickFileItem[] }>('agy_fs_quick_open', { projectId })
      .then((res) => setFiles(res.files || []))
      .catch(() => setFiles([]));
  }, [projectId]);

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = files
    .filter((f) => {
      if (terms.length === 0) return true;
      const hay = `${f.repoName}/${f.relPath}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    })
    .slice(0, 60);

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-box" onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border-primary)' }}>
          <input
            class="sc-input"
            autoFocus
            value={query}
            placeholder={t(locale, 'quickOpenPlaceholder')}
            onInput={(e) => {
              setQuery((e.target as HTMLInputElement).value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && filtered[selectedIdx]) {
                e.preventDefault();
                onSelect(filtered[selectedIdx]);
                onClose();
              }
            }}
          />
        </div>
        <div style={{ maxHeight: '340px', overflowY: 'auto', padding: '4px 0' }}>
          {filtered.length === 0 ? (
            <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-muted)' }}>
              {t(locale, 'noFilesFound')}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const name = item.relPath.split('/').pop() || item.relPath;
              return (
                <div
                  key={item.absPath}
                  class={`tree-row ${idx === selectedIdx ? 'selected' : ''}`}
                  style={{ padding: '0 12px', height: '28px' }}
                  onClick={() => {
                    onSelect(item);
                    onClose();
                  }}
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
          )}
        </div>
      </div>
    </div>
  );
}
