import { useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { t } from '../i18n';
import { FolderIcon } from './Icons';

interface Props {
  locale: Locale;
  busy: boolean;
  onPickFolder: () => Promise<void>;
  onAddPath: (dirPath: string) => Promise<void>;
}

export function WelcomeView({ locale, busy, onPickFolder, onAddPath }: Props): JSX.Element {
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

        <ul class="welcome-hints">
          <li>{t(locale, 'welcomeHint1')}</li>
          <li>{t(locale, 'welcomeHint2')}</li>
          <li>{t(locale, 'welcomeHint3')}</li>
        </ul>
      </div>
    </div>
  );
}
