import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { isImeComposing } from '../api';
import { fmtShortcut } from '../utils/platform';
import { SearchNavIcon, XIcon } from './Icons';

export interface ShortcutEntry {
  id: string;
  group: 'nav' | 'editor' | 'diff' | 'workbench';
  labelZh: string;
  labelEn: string;
  keys: string;
  onTrigger?: () => void;
}

interface Props {
  open: boolean;
  locale: Locale;
  entries: ShortcutEntry[];
  onClose: () => void;
}

const GROUP_LABELS: Record<ShortcutEntry['group'], { zh: string; en: string }> = {
  nav: { zh: '导航与搜索', en: 'Navigation & Search' },
  editor: { zh: '编辑器', en: 'Editor' },
  diff: { zh: 'Diff 审查', en: 'Diff Review' },
  workbench: { zh: '终端与工作台', en: 'Terminal & Workbench' },
};

const GROUP_ORDER: ShortcutEntry['group'][] = ['nav', 'editor', 'diff', 'workbench'];

export function ShortcutsModal({ open, locale, entries, onClose }: Props): JSX.Element | null {
  const [filter, setFilter] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setFilter('');
    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, onClose]);

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? entries.filter(
          (e) =>
            e.labelZh.toLowerCase().includes(q) ||
            e.labelEn.toLowerCase().includes(q) ||
            e.keys.toLowerCase().includes(q) ||
            fmtShortcut(e.keys).toLowerCase().includes(q),
        )
      : entries;
    return GROUP_ORDER.map((g) => ({
      group: g,
      title: locale === 'zh-CN' ? GROUP_LABELS[g].zh : GROUP_LABELS[g].en,
      items: filtered.filter((it) => it.group === g),
    })).filter((g) => g.items.length > 0);
  }, [entries, filter, locale]);

  if (!open) return null;

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div
        class="modal-card"
        style={{ width: '560px', maxWidth: '94vw', maxHeight: '80vh', display: 'flex', flexDirection: 'column', padding: '14px 16px' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' }}>
          <div style={{ fontWeight: 600, fontSize: '13.5px' }}>
            {locale === 'zh-CN' ? '快捷键速查卡' : 'Keyboard Shortcuts'}
          </div>
          <button type="button" class="icon-btn" onClick={onClose} data-tip="Esc">
            <XIcon size={14} />
          </button>
        </div>

        <div class="search-input-wrap" style={{ marginBottom: '10px', padding: '0 8px', height: '30px' }}>
          <SearchNavIcon size={13} />
          <input
            ref={inputRef}
            class="search-inline-input"
            value={filter}
            onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
            placeholder={locale === 'zh-CN' ? '搜索命令或快捷键...' : 'Filter commands or shortcuts...'}
          />
        </div>

        <div style={{ overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '12px', paddingRight: '2px' }}>
          {grouped.length === 0 ? (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '24px 0', fontSize: '12px' }}>
              {locale === 'zh-CN' ? '未找到匹配的快捷键' : 'No matching shortcuts'}
            </div>
          ) : (
            grouped.map((sec) => (
              <div key={sec.group}>
                <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '5px', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                  {sec.title}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                  {sec.items.map((item) => (
                    <div
                      key={item.id}
                      class={`shortcut-row ${item.onTrigger ? 'clickable' : ''}`}
                      onClick={() => {
                        if (item.onTrigger) {
                          onClose();
                          item.onTrigger();
                        }
                      }}
                    >
                      <span>{locale === 'zh-CN' ? item.labelZh : item.labelEn}</span>
                      <kbd class="shortcut-kbd">{fmtShortcut(item.keys)}</kbd>
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
