import { useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale, RecentProjectEntry } from '@shared/types';
import { t } from '../i18n';
import { FolderIcon } from './Icons';

interface Props {
  locale: Locale;
  busy: boolean;
  recentProjects?: RecentProjectEntry[];
  onPickFolder: () => Promise<void>;
  onAddPath: (dirPath: string) => Promise<void>;
}

export function WelcomeView({ locale, busy, recentProjects = [], onPickFolder, onAddPath }: Props): JSX.Element {
  const [pathInput, setPathInput] = useState('');

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (!pathInput.trim()) return;
    await onAddPath(pathInput.trim());
    setPathInput('');
  };

  return (
    <div class="welcome-wrap">
      <div class="welcome-card">
        <div>
          <h2>{t(locale, 'welcomeTitle')}</h2>
          <p style={{ color: 'var(--text-secondary)', marginTop: '6px', lineHeight: 1.5 }}>
            {t(locale, 'welcomeDesc')}
          </p>
        </div>

        <button class="btn-primary" style={{ height: '34px' }} disabled={busy} onClick={onPickFolder}>
          <FolderIcon open size={15} />
          <span>{t(locale, 'pickFolder')}</span>
        </button>

        <form onSubmit={handleSubmit} style={{ display: 'flex', gap: '6px' }}>
          <input
            class="sc-input"
            value={pathInput}
            onInput={(e) => setPathInput((e.target as HTMLInputElement).value)}
            placeholder={t(locale, 'pastePathPlaceholder')}
          />
          <button type="submit" class="btn-secondary" style={{ height: '28px' }} disabled={busy || !pathInput.trim()}>
            {t(locale, 'add')}
          </button>
        </form>

        {recentProjects.length > 0 && (
          <div style={{ marginTop: '4px' }}>
            <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '5px' }}>
              {locale === 'zh-CN' ? '最近打开的项目' : 'Recent Workspaces'}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '140px', overflowY: 'auto' }}>
              {recentProjects.slice(0, 8).map((rp) => {
                const primaryPath = rp.roots[0] || '';
                if (!primaryPath) return null;
                return (
                  <button
                    key={primaryPath}
                    class="tree-row"
                    style={{ width: '100%', padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)', textAlign: 'left' }}
                    disabled={busy}
                    data-tip={primaryPath}
                    onClick={() => void onAddPath(primaryPath)}
                  >
                    <FolderIcon open={false} size={13} />
                    <span style={{ fontWeight: 600, fontSize: '12px' }}>{rp.name}</span>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginLeft: '6px' }}>
                      {primaryPath}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <ul class="welcome-hints">
          <li>{t(locale, 'welcomeHint1')}</li>
          <li>{t(locale, 'welcomeHint2')}</li>
          <li>{t(locale, 'welcomeHint3')}</li>
        </ul>
      </div>
    </div>
  );
}
