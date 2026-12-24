import type { JSX } from 'preact';
import type { RepoInfo } from '@shared/types';
import { GitBranchIcon } from './Icons';

interface Props {
  activeRepo?: RepoInfo;
  totalRepos: number;
  cursorLine: number;
  cursorCol: number;
  language: string;
  connected: boolean;
}

export function StatusBar({
  activeRepo,
  totalRepos,
  cursorLine,
  cursorCol,
  language,
  connected,
}: Props): JSX.Element {
  return (
    <footer class="status-bar">
      <div class="status-group">
        {activeRepo ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <span class="repo-dot" style={{ background: activeRepo.color }} />
            <GitBranchIcon size={11} />
            <strong>{activeRepo.name}</strong>
            <span>({activeRepo.branch})</span>
            {(activeRepo.ahead > 0 || activeRepo.behind > 0) && (
              <span style={{ color: 'var(--accent)' }}>
                {activeRepo.ahead > 0 ? `↑${activeRepo.ahead}` : ''}
                {activeRepo.behind > 0 ? `↓${activeRepo.behind}` : ''}
              </span>
            )}
          </span>
        ) : (
          <span>{totalRepos > 0 ? `${totalRepos} repos` : 'AGY Git Studio'}</span>
        )}
      </div>

      <div class="status-group">
        {language && <span style={{ textTransform: 'uppercase' }}>{language}</span>}
        <span>
          Ln {cursorLine}, Col {cursorCol}
        </span>
        <span>UTF-8</span>
        <span style={{ color: connected ? 'var(--success)' : 'var(--warning)' }}>
          ● {connected ? 'MCP' : 'Preview'}
        </span>
      </div>
    </footer>
  );
}
