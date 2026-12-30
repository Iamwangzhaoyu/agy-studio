import type { JSX } from 'preact';
import type { GitChangedFile, Locale, ProjectSnapshot, ProjectTabConfig } from '@shared/types';
import { fmtShortcut } from '../utils/platform';
import { CheckIcon, DiffIcon, FileIcon, SearchNavIcon } from './Icons';

interface Props {
  locale: Locale;
  project: ProjectTabConfig;
  snapshot: ProjectSnapshot | null;
  mruPaths: string[];
  onOpenFile: (absPath: string) => void;
  onOpenDiff: (file: GitChangedFile, mode: 'working' | 'staged') => void;
  onOpenQuickOpen: () => void;
  onOpenSearch: () => void;
  onOpenMultiBuffer: () => void;
  onToggleTerminal: () => void;
}

export function EmptyWorkspaceDashboard({
  locale,
  project,
  snapshot,
  mruPaths,
  onOpenFile,
  onOpenDiff,
  onOpenQuickOpen,
  onOpenSearch,
  onOpenMultiBuffer,
  onToggleTerminal,
}: Props): JSX.Element {
  const zh = locale === 'zh-CN';
  const repos = snapshot?.repos || [];

  const changedItems: Array<{
    file: GitChangedFile;
    repoPath: string;
    repoName: string;
    repoColor: string;
    relPath: string;
    status: string;
    mode: 'working' | 'staged';
  }> = [];

  for (const r of repos) {
    for (const f of r.changes) {
      changedItems.push({
        file: f,
        repoPath: r.repo.path,
        repoName: r.repo.name,
        repoColor: r.repo.color,
        relPath: f.relPath,
        status: f.worktreeStatus === '?' ? 'U' : f.worktreeStatus || 'M',
        mode: 'working',
      });
    }
    for (const f of r.staged) {
      if (!changedItems.some((c) => c.repoPath === r.repo.path && c.relPath === f.relPath)) {
        changedItems.push({
          file: f,
          repoPath: r.repo.path,
          repoName: r.repo.name,
          repoColor: r.repo.color,
          relPath: f.relPath,
          status: f.indexStatus || 'A',
          mode: 'staged',
        });
      }
    }
  }

  const recentFiles = mruPaths.slice(0, 8);
  const rootPrefix = (project.roots[0] || '').replace(/[\\/]+$/, '');
  const toRel = (abs: string) =>
    rootPrefix && abs.startsWith(rootPrefix + '/') ? abs.slice(rootPrefix.length + 1) : abs.split('/').slice(-2).join('/');

  return (
    <div class="empty-dashboard">
      <div class="empty-dash-inner">
        <div class="empty-dash-head">
          <div>
            <div class="empty-dash-title">{project.name}</div>
            <div class="empty-dash-sub">
              {repos.length > 0
                ? `${repos.length} ${zh ? '个 Git 仓库' : 'Git repos'} · ${changedItems.length} ${zh ? '处未提交变更' : 'changes'}`
                : project.roots[0]}
            </div>
          </div>
          {repos.length > 0 && (
            <div class="empty-dash-branches">
              {repos.slice(0, 3).map((r) => (
                <span key={r.repo.path} class="empty-dash-branch-chip">
                  <span class="repo-dot" style={{ background: r.repo.color }} />
                  <span>{r.repo.name}</span>
                  <span class="empty-dash-branch-name">{r.repo.branch}</span>
                </span>
              ))}
            </div>
          )}
        </div>

        <div class="empty-dash-actions">
          <button type="button" class="dash-action-card" onClick={onOpenQuickOpen}>
            <span class="dash-action-icon">⌘P</span>
            <div class="dash-action-text">
              <strong>{zh ? '快速找文件 / 符号' : 'Quick Open'}</strong>
              <span>{fmtShortcut('⌘P')} / {fmtShortcut('⌘T')}</span>
            </div>
          </button>
          <button type="button" class="dash-action-card" onClick={onOpenSearch}>
            <span class="dash-action-icon"><SearchNavIcon size={15} /></span>
            <div class="dash-action-text">
              <strong>{zh ? '跨仓全局搜索' : 'Global Search'}</strong>
              <span>{fmtShortcut('⌘⇧F')}</span>
            </div>
          </button>
          <button type="button" class="dash-action-card" onClick={onOpenMultiBuffer}>
            <span class="dash-action-icon"><DiffIcon size={15} /></span>
            <div class="dash-action-text">
              <strong>{zh ? '瀑布流审查变更' : 'MultiBuffer Diff'}</strong>
              <span>{changedItems.length} {zh ? '个文件' : 'files'}</span>
            </div>
          </button>
          <button type="button" class="dash-action-card" onClick={onToggleTerminal}>
            <span class="dash-action-icon">❯_</span>
            <div class="dash-action-text">
              <strong>{zh ? '集成终端' : 'Terminal'}</strong>
              <span>{fmtShortcut('⌘J')} / ⌃`</span>
            </div>
          </button>
        </div>

        <div class="empty-dash-grid">
          <section class="dash-panel">
            <div class="dash-panel-head">
              <span>{zh ? '最近访问的文件' : 'Recent Files'}</span>
              <span class="dash-panel-count">{recentFiles.length}</span>
            </div>
            {recentFiles.length === 0 ? (
              <div class="dash-panel-empty">
                {zh ? '按 ⌘P 或从左侧文件树打开任意文件' : 'Press ⌘P or pick a file from Explorer'}
              </div>
            ) : (
              <div class="dash-list">
                {recentFiles.map((abs) => {
                  const name = abs.split(/[\\/]/).pop() || abs;
                  return (
                    <button key={abs} type="button" class="dash-list-row" onClick={() => onOpenFile(abs)}>
                      <FileIcon name={name} size={13} />
                      <span class="dash-row-name">{name}</span>
                      <span class="dash-row-sub">{toRel(abs)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section class="dash-panel">
            <div class="dash-panel-head">
              <span>{zh ? '未提交变更速览' : 'Uncommitted Changes'}</span>
              <span class="dash-panel-count">{changedItems.length}</span>
            </div>
            {changedItems.length === 0 ? (
              <div class="dash-panel-empty" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                <CheckIcon size={13} />
                <span>{zh ? '工作区干净，暂无未提交修改' : 'Working tree is clean'}</span>
              </div>
            ) : (
              <div class="dash-list">
                {changedItems.slice(0, 8).map((item) => {
                  const name = item.relPath.split('/').pop() || item.relPath;
                  return (
                    <button
                      key={`${item.repoPath}:${item.relPath}:${item.mode}`}
                      type="button"
                      class="dash-list-row"
                      onClick={() => onOpenDiff(item.file, item.mode)}
                    >
                      <span class="repo-dot" style={{ background: item.repoColor }} />
                      <span class="dash-row-name">{name}</span>
                      <span class="dash-row-sub">{item.relPath}</span>
                      <span class={`git-status-badge status-${item.status}`}>{item.status}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <div class="empty-dash-foot">
          {zh
            ? '提示：支持拖拽文件到边缘分屏，或直接从 Finder 拖入 PDF / 图片 / 音频 / 视频 / Office / ZIP 等任意格式文件预览'
            : 'Tip: Drag files to edges to split panes, or drop any external file (PDF, image, media, Office, ZIP) to preview'}
        </div>
      </div>
    </div>
  );
}
