import { useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type {
  BranchInfo,
  ChangesViewMode,
  GitActionResult,
  GitChangedFile,
  HygieneIssue,
  Locale,
  ProjectSnapshot,
  RepoStatusResult,
} from '@shared/types';
import { bridge } from '../api';
import { t } from '../i18n';
import { ChevronIcon, FileIcon, GitBranchIcon, RefreshIcon } from './Icons';

interface Props {
  locale: Locale;
  snapshot: ProjectSnapshot | null;
  viewMode: ChangesViewMode;
  hygieneGuardEnabled: boolean;
  onChangeViewMode: (mode: ChangesViewMode) => void;
  onOpenDiff: (file: GitChangedFile, diffMode: 'working' | 'staged' | 'branch', compareRef?: string) => void;
  onAttachPath: (absPath: string, isDir: boolean, label: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

interface PendingHygieneCommit {
  repoPath: string;
  message: string;
  amend: boolean;
  pushAfter: boolean;
  issues: HygieneIssue[];
}

interface RepoErrorBanner {
  repoPath: string;
  action: 'commit' | 'push';
  result: GitActionResult;
  commitMessage?: string;
}

export function SourceControl({
  locale,
  snapshot,
  viewMode,
  hygieneGuardEnabled,
  onChangeViewMode,
  onOpenDiff,
  onAttachPath,
  onRefresh,
  onToast,
}: Props): JSX.Element {
  const [filterText, setFilterText] = useState('');
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({});
  const [commitMsgs, setCommitMsgs] = useState<Record<string, string>>({});
  const [busyRepo, setBusyRepo] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<'working' | 'branch'>('working');
  const [compareRef, setCompareRef] = useState('main');
  const [compareResults, setCompareResults] = useState<Record<string, GitChangedFile[]>>({});

  // Branch picker modal
  const [branchModalRepo, setBranchModalRepo] = useState<string | null>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [newBranchName, setNewBranchName] = useState('');

  // Batch checkout modal
  const [batchCheckoutOpen, setBatchCheckoutOpen] = useState(false);
  const [batchBranchName, setBatchBranchName] = useState('');
  const [batchCreateBranch, setBatchCreateBranch] = useState(false);

  // Hygiene modal & smart Git error recovery banner
  const [pendingHygiene, setPendingHygiene] = useState<PendingHygieneCommit | null>(null);
  const [repoError, setRepoError] = useState<RepoErrorBanner | null>(null);

  const repos = snapshot?.repos || [];

  const runBranchCompare = async (targetRef: string) => {
    setCompareRef(targetRef);
    const next: Record<string, GitChangedFile[]> = {};
    for (const r of repos) {
      try {
        const res = await bridge.callTool<{ files: GitChangedFile[] }>('agy_git_compare_branch', {
          repoPath: r.repo.path,
          targetRef,
          includeWorkingTree: true,
        });
        next[r.repo.path] = (res.files || []).map((f) => ({
          ...f,
          repoName: r.repo.name,
          repoColor: r.repo.color,
        }));
      } catch {
        next[r.repo.path] = [];
      }
    }
    setCompareResults(next);
  };

  const openBranchModal = async (repoPath: string) => {
    setBranchModalRepo(repoPath);
    setNewBranchName('');
    try {
      const res = await bridge.callTool<{ branches: BranchInfo[] }>('agy_git_branches', { repoPath });
      setBranches(res.branches || []);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleCheckout = async (repoPath: string, branch: string, create = false) => {
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_checkout', { repoPath, branch, create });
      if (!res.ok) throw new Error(res.message || res.stderr || 'Checkout failed');
      setBranchModalRepo(null);
      await onRefresh();
      onToast(`Switched to ${branch}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleDeleteBranch = async (repoPath: string, branch: string) => {
    if (!confirm(`${t(locale, 'delete')} branch "${branch}"?`)) return;
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_delete_branch', { repoPath, branch });
      if (!res.ok) throw new Error(res.message || res.stderr);
      await openBranchModal(repoPath);
      onToast(`Deleted ${branch}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleStage = async (repoPath: string, relPaths: string[]) => {
    setBusyRepo(repoPath);
    try {
      await bridge.callTool('agy_git_stage', { repoPath, relPaths });
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleUnstage = async (repoPath: string, relPaths: string[]) => {
    setBusyRepo(repoPath);
    try {
      await bridge.callTool('agy_git_unstage', { repoPath, relPaths });
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleDiscard = async (repoPath: string, relPaths: string[]) => {
    if (!confirm(t(locale, 'discardConfirm'))) return;
    setBusyRepo(repoPath);
    try {
      await bridge.callTool('agy_git_discard', { repoPath, relPaths });
      await onRefresh();
      onToast('Discarded changes', 'info');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleGitignore = async (repoPath: string, pattern: string) => {
    try {
      await bridge.callTool('agy_git_ignore', { repoPath, pattern });
      await onRefresh();
      onToast(`Added ${pattern} to .gitignore`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const executeCommit = async (
    repoPath: string,
    message: string,
    opts: { amend?: boolean; noVerify?: boolean; pushAfter?: boolean; skipHygiene?: boolean } = {},
  ) => {
    if (!message.trim() && !opts.amend) return;
    setBusyRepo(repoPath);
    setRepoError(null);
    try {
      // Ensure something is staged (auto-stage all if nothing staged, matching Cursor UX)
      const repoState = repos.find((r) => r.repo.path === repoPath);
      const willAutoStage = Boolean(repoState && repoState.staged.length === 0 && repoState.changes.length > 0);
      if (willAutoStage) {
        await bridge.callTool('agy_git_stage', { repoPath, relPaths: [] });
      }

      if (hygieneGuardEnabled && !opts.skipHygiene) {
        const scan = await bridge.callTool<{ issues: HygieneIssue[] }>('agy_git_hygiene_scan', { repoPath });
        if (scan.issues && scan.issues.length > 0) {
          setPendingHygiene({
            repoPath,
            message,
            amend: !!opts.amend,
            pushAfter: !!opts.pushAfter,
            issues: scan.issues,
          });
          setBusyRepo(null);
          return;
        }
      }

      const res = await bridge.callTool<GitActionResult>('agy_git_commit', {
        repoPath,
        message,
        amend: opts.amend,
        noVerify: opts.noVerify,
        stageAllIfEmpty: false,
      });

      if (!res.ok) {
        if (res.errorCode === 'HOOK_FAILED') {
          setRepoError({ repoPath, action: 'commit', result: res, commitMessage: message });
        } else {
          onToast(res.message || res.stderr || 'Commit failed', 'error');
        }
        return;
      }

      setCommitMsgs((prev) => ({ ...prev, [repoPath]: '' }));
      onToast(`Committed ${res.commitHash || ''}`, 'success');

      if (opts.pushAfter) {
        await handlePush(repoPath, false);
      } else {
        await onRefresh();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleUndoCommit = async (repoPath: string) => {
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_undo_commit', { repoPath });
      if (!res.ok) throw new Error(res.message || res.stderr);
      await onRefresh();
      onToast('Undid last commit (changes kept staged)', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleFetch = async (repoPath: string) => {
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_fetch', { repoPath });
      if (!res.ok) throw new Error(res.message || res.stderr);
      await onRefresh();
      onToast('Fetch completed', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handlePull = async (repoPath: string, rebase = false) => {
    setBusyRepo(repoPath);
    setRepoError(null);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_pull', { repoPath, rebase });
      if (!res.ok) throw new Error(res.message || res.stderr);
      await onRefresh();
      onToast(rebase ? 'Pull --rebase completed' : 'Pull completed', 'success');
      return true;
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
      return false;
    } finally {
      setBusyRepo(null);
    }
  };

  const handlePush = async (repoPath: string, setUpstream = false) => {
    setBusyRepo(repoPath);
    setRepoError(null);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_push', { repoPath, setUpstream });
      if (!res.ok) {
        if (res.errorCode === 'NO_UPSTREAM' || res.errorCode === 'NON_FAST_FORWARD') {
          setRepoError({ repoPath, action: 'push', result: res });
        } else {
          onToast(res.message || res.stderr || 'Push failed', 'error');
        }
        return;
      }
      await onRefresh();
      onToast('Push succeeded', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleBatch = async (action: 'fetch' | 'pull' | 'checkout', branch?: string, createBranch?: boolean) => {
    if (repos.length === 0) return;
    setBusyRepo('__batch__');
    try {
      const res = await bridge.callTool<{
        results: Array<{ repoPath: string; repoName: string; result: GitActionResult }>;
      }>('agy_git_batch', {
        repoPaths: repos.map((r) => r.repo.path),
        action,
        branch,
        createBranch,
      });
      const failed = (res.results || []).filter((x) => !x.result.ok);
      await onRefresh();
      if (failed.length === 0) {
        onToast(`Batch ${action} succeeded (${repos.length} repos)`, 'success');
      } else {
        onToast(
          `Batch ${action}: ${failed.length} failed (${failed.map((f) => f.repoName).join(', ')})`,
          'error',
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const handleAIWriteCommit = async (repo: RepoStatusResult) => {
    try {
      const summary = await bridge.callTool<{ diff: string; files: string[] }>('agy_git_ai_diff_summary', {
        repoPath: repo.repo.path,
      });
      const prompt = [
        `请根据仓库 "${repo.repo.name}" (分支 ${repo.repo.branch}) 的以下变更，用 Conventional Commits 规范生成一条简洁准确的中文/英文 Commit Message：`,
        '',
        '变更文件：',
        summary.files.join('\n'),
        '',
        'Diff：',
        '```diff',
        summary.diff || '(仅未跟踪新文件)',
        '```',
      ].join('\n');
      const status = await bridge.sendMessageToAI(prompt, false);
      onToast(status === 'sent' ? '已发送给 Antigravity 生成 Commit 消息' : t(locale, 'copiedFallback'), 'info');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleAIReviewRepo = async (repo: RepoStatusResult, targetNew: boolean) => {
    try {
      const summary = await bridge.callTool<{ diff: string; files: string[] }>('agy_git_ai_diff_summary', {
        repoPath: repo.repo.path,
      });
      const prompt = [
        `请对仓库 "${repo.repo.name}" (${repo.repo.path}, 分支 ${repo.repo.branch}) 的当前改动做一次严格的代码审查，重点关注 Bug、并发/边界条件、安全隐患与性能问题：`,
        '',
        '文件清单：',
        summary.files.join('\n'),
        '',
        'Diff：',
        '```diff',
        summary.diff,
        '```',
      ].join('\n');
      const status = await bridge.sendMessageToAI(prompt, targetNew);
      onToast(
        status === 'sent'
          ? (targetNew ? '已在后台新对话发起审查（不污染当前缓存）' : '已发送 Diff 给当前对话审查')
          : t(locale, 'copiedFallback'),
        'success',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const filterAndSort = (list: GitChangedFile[]): GitChangedFile[] => {
    const q = filterText.trim().toLowerCase();
    const filtered = q ? list.filter((f) => f.relPath.toLowerCase().includes(q)) : list;
    if (viewMode === 'recent') {
      return [...filtered].sort((a, b) => b.mtimeMs - a.mtimeMs);
    }
    return [...filtered].sort((a, b) => a.relPath.localeCompare(b.relPath));
  };

  const renderFileRows = (
    files: GitChangedFile[],
    section: 'staged' | 'changes' | 'conflicts' | 'branch',
  ): JSX.Element[] => {
    const list = filterAndSort(files);

    if (viewMode === 'tree') {
      // Group by parent directory for clean tree-like indentation
      const grouped = new Map<string, GitChangedFile[]>();
      for (const f of list) {
        const idx = f.relPath.lastIndexOf('/');
        const dir = idx >= 0 ? f.relPath.slice(0, idx) : '.';
        if (!grouped.has(dir)) grouped.set(dir, []);
        grouped.get(dir)!.push(f);
      }
      const out: JSX.Element[] = [];
      for (const [dir, items] of grouped.entries()) {
        if (dir !== '.') {
          out.push(
            <div
              key={`dir:${section}:${dir}`}
              class="tree-row"
              style={{ paddingLeft: '14px', color: 'var(--text-muted)', fontSize: '11px', cursor: 'default' }}
            >
              📁 {dir}
            </div>,
          );
        }
        for (const f of items) {
          out.push(renderSingleFileRow(f, section, dir === '.' ? 14 : 26));
        }
      }
      return out;
    }

    return list.map((f) => renderSingleFileRow(f, section, 14));
  };

  const renderSingleFileRow = (
    f: GitChangedFile,
    section: 'staged' | 'changes' | 'conflicts' | 'branch',
    padLeft: number,
  ): JSX.Element => {
    const base = f.relPath.split('/').pop() || f.relPath;
    const dir = f.relPath.includes('/') ? f.relPath.slice(0, f.relPath.lastIndexOf('/')) : '';
    const badge =
      section === 'conflicts'
        ? 'U'
        : section === 'staged'
          ? (f.indexStatus === ' ' ? 'M' : f.indexStatus)
          : f.untracked
            ? '?'
            : (f.worktreeStatus === ' ' ? (f.indexStatus === ' ' ? 'M' : f.indexStatus) : f.worktreeStatus);

    return (
      <div
        key={`${section}:${f.repoPath}:${f.relPath}`}
        class="tree-row"
        style={{ paddingLeft: `${padLeft}px` }}
        draggable
        onDragStart={(e) => e.dataTransfer?.setData('text/plain', f.absPath)}
        onClick={() =>
          onOpenDiff(
            f,
            section === 'staged' ? 'staged' : section === 'branch' ? 'branch' : 'working',
            section === 'branch' ? compareRef : undefined,
          )
        }
      >
        <FileIcon name={base} />
        <span class="tree-row-label" title={f.relPath}>
          {base}
          {viewMode !== 'tree' && dir && <span class="tree-row-sub">{dir}</span>}
        </span>

        <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
          <button
            class="tab-icon-btn at-btn"
            title={t(locale, 'attachFileContext')}
            onClick={() => onAttachPath(f.absPath, false, base)}
          >
            @
          </button>
          {section === 'changes' && (
            <>
              <button
                class="tab-icon-btn"
                title={t(locale, 'stage')}
                onClick={() => handleStage(f.repoPath, [f.relPath])}
              >
                +
              </button>
              <button
                class="tab-icon-btn"
                title={t(locale, 'discard')}
                onClick={() => handleDiscard(f.repoPath, [f.relPath])}
              >
                ↺
              </button>
              <button
                class="tab-icon-btn"
                title={t(locale, 'addToGitignore')}
                onClick={() => handleGitignore(f.repoPath, f.relPath)}
              >
                ⊗
              </button>
            </>
          )}
          {section === 'staged' && (
            <button
              class="tab-icon-btn"
              title={t(locale, 'unstage')}
              onClick={() => handleUnstage(f.repoPath, [f.relPath])}
            >
              −
            </button>
          )}
          {section === 'conflicts' && (
            <button
              class="tab-icon-btn"
              title={t(locale, 'markResolved')}
              onClick={() => handleStage(f.repoPath, [f.relPath])}
            >
              ✓
            </button>
          )}
        </span>

        <span class={`git-badge ${badge}`}>{badge}</span>
      </div>
    );
  };

  return (
    <>
      <div class="sidebar-header">
        <span>{t(locale, 'changes')}</span>
        <div style={{ display: 'flex', gap: '2px' }}>
          <button
            class={`icon-btn ${viewMode === 'list' ? 'active' : ''}`}
            title={t(locale, 'viewList')}
            onClick={() => onChangeViewMode('list')}
          >
            ☰
          </button>
          <button
            class={`icon-btn ${viewMode === 'tree' ? 'active' : ''}`}
            title={t(locale, 'viewTree')}
            onClick={() => onChangeViewMode('tree')}
          >
            🌲
          </button>
          <button
            class={`icon-btn ${viewMode === 'recent' ? 'active' : ''}`}
            title={t(locale, 'viewRecent')}
            onClick={() => onChangeViewMode('recent')}
          >
            ⏱
          </button>
          <button class="icon-btn" title={t(locale, 'refresh')} onClick={() => void onRefresh()}>
            <RefreshIcon />
          </button>
        </div>
      </div>

      {/* Top filter, compare mode & multi-repo batch controls */}
      <div class="sc-toolbar">
        <input
          class="sc-input"
          value={filterText}
          onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
          placeholder={t(locale, 'filterFiles')}
        />

        <div class="sc-toolbar-row">
          <button
            class={`btn-secondary ${compareMode === 'working' ? 'active' : ''}`}
            style={{ flex: 1, borderColor: compareMode === 'working' ? 'var(--accent)' : undefined }}
            data-tip="查看当前工作区与暂存区的未提交更改"
            onClick={() => setCompareMode('working')}
          >
            {t(locale, 'compareWorking')}
          </button>
          <button
            class={`btn-secondary ${compareMode === 'branch' ? 'active' : ''}`}
            style={{ flex: 1, borderColor: compareMode === 'branch' ? 'var(--accent)' : undefined }}
            data-tip="将当前分支与 main 或任意目标分支做差异对比"
            onClick={() => {
              setCompareMode('branch');
              void runBranchCompare(compareRef);
            }}
          >
            {t(locale, 'compareBranch')}
          </button>
        </div>

        {compareMode === 'branch' && (
          <div class="sc-toolbar-row">
            <input
              class="sc-input"
              value={compareRef}
              onInput={(e) => setCompareRef((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void runBranchCompare(compareRef);
              }}
              placeholder="main / origin/main"
            />
            <button class="btn-secondary" onClick={() => void runBranchCompare(compareRef)}>
              Go
            </button>
          </div>
        )}

        {repos.length > 1 && (
          <div class="sc-toolbar-row">
            <button
              class="btn-secondary"
              style={{ flex: 1 }}
              data-tip="对当前项目下所有 Git 子仓库一键执行 git fetch --all --prune"
              disabled={busyRepo !== null}
              onClick={() => void handleBatch('fetch')}
            >
              {t(locale, 'batchFetch')}
            </button>
            <button
              class="btn-secondary"
              style={{ flex: 1 }}
              data-tip="对当前项目下所有 Git 子仓库一键执行 git pull"
              disabled={busyRepo !== null}
              onClick={() => void handleBatch('pull')}
            >
              {t(locale, 'batchPull')}
            </button>
            <button
              class="btn-secondary"
              style={{ flex: 1 }}
              data-tip="将当前项目下所有 Git 子仓库批量切换或新建同名分支"
              disabled={busyRepo !== null}
              onClick={() => setBatchCheckoutOpen(true)}
            >
              {t(locale, 'batchCheckout')}
            </button>
          </div>
        )}
      </div>

      {/* Multi-repo cards list */}
      <div class="sidebar-scroll">
        {repos.length === 0 ? (
          <div class="empty-editor" style={{ padding: '24px 12px', fontSize: '12px' }}>
            {t(locale, 'noRepos')}
          </div>
        ) : (
          repos.map((r) => {
            const collapsed = !!collapsedRepos[r.repo.path];
            const totalCount = r.staged.length + r.changes.length + r.conflicts.length;
            const msg = commitMsgs[r.repo.path] || '';
            const isBusy = busyRepo === r.repo.path || busyRepo === '__batch__';
            const errBanner = repoError && repoError.repoPath === r.repo.path ? repoError : null;
            const branchDiffFiles = compareResults[r.repo.path] || [];

            return (
              <section key={r.repo.path} class="repo-card">
                <div
                  class="repo-card-header"
                  onClick={() =>
                    setCollapsedRepos((prev) => ({ ...prev, [r.repo.path]: !prev[r.repo.path] }))
                  }
                >
                  <ChevronIcon open={!collapsed} />
                  <span class="repo-dot" style={{ background: r.repo.color }} />
                  <span class="repo-name" title={r.repo.path}>
                    {r.repo.name}
                  </span>
                  <button
                    class="repo-branch-pill"
                    title={t(locale, 'branchSwitch')}
                    onClick={(e) => {
                      e.stopPropagation();
                      void openBranchModal(r.repo.path);
                    }}
                  >
                    <GitBranchIcon size={11} />
                    <span>{r.repo.branch}</span>
                  </button>
                  {(r.repo.ahead > 0 || r.repo.behind > 0) && (
                    <span class="repo-sync-counts">
                      {r.repo.ahead > 0 ? `↑${r.repo.ahead}` : ''}
                      {r.repo.behind > 0 ? `↓${r.repo.behind}` : ''}
                    </span>
                  )}
                  <div style={{ marginLeft: 'auto', display: 'flex', gap: '2px' }} onClick={(e) => e.stopPropagation()}>
                    <button class="tab-icon-btn" title={t(locale, 'fetch')} disabled={isBusy} onClick={() => void handleFetch(r.repo.path)}>
                      ⟳
                    </button>
                    <button class="tab-icon-btn" title={t(locale, 'pull')} disabled={isBusy} onClick={() => void handlePull(r.repo.path)}>
                      ↓
                    </button>
                    <button class="tab-icon-btn" title={t(locale, 'push')} disabled={isBusy} onClick={() => void handlePush(r.repo.path)}>
                      ↑
                    </button>
                  </div>
                </div>

                {!collapsed && (
                  <>
                    {/* Merge/Rebase Active Banner */}
                    {r.repo.mergeState !== 'none' && (
                      <div class="inline-banner danger">
                        <span>⚠️ {r.repo.mergeState.toUpperCase()}</span>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            class="btn-primary"
                            style={{ height: '22px', fontSize: '11px' }}
                            onClick={async () => {
                              const res = await bridge.callTool<GitActionResult>('agy_git_merge_action', {
                                repoPath: r.repo.path,
                                operation: 'continue',
                              });
                              if (!res.ok) onToast(res.message || res.stderr || 'Failed', 'error');
                              await onRefresh();
                            }}
                          >
                            {t(locale, 'continueMerge')}
                          </button>
                          <button
                            class="btn-danger"
                            style={{ height: '22px', fontSize: '11px' }}
                            onClick={async () => {
                              await bridge.callTool('agy_git_merge_action', {
                                repoPath: r.repo.path,
                                operation: 'abort',
                              });
                              await onRefresh();
                            }}
                          >
                            {t(locale, 'abortMerge')}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Smart Git Error Recovery Banner */}
                    {errBanner && (
                      <div class="inline-banner warning" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                        <div style={{ fontWeight: 600 }}>
                          {errBanner.result.errorCode === 'NO_UPSTREAM' && t(locale, 'noUpstreamHint')}
                          {errBanner.result.errorCode === 'NON_FAST_FORWARD' && t(locale, 'nonFastForwardHint')}
                          {errBanner.result.errorCode === 'HOOK_FAILED' && t(locale, 'hookFailedHint')}
                        </div>
                        {errBanner.result.stderr && (
                          <pre
                            style={{
                              fontSize: '11px',
                              maxHeight: '80px',
                              overflow: 'auto',
                              background: 'var(--bg-primary)',
                              padding: '5px',
                              borderRadius: '4px',
                            }}
                          >
                            {errBanner.result.stderr.slice(0, 600)}
                          </pre>
                        )}
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          {errBanner.result.errorCode === 'NO_UPSTREAM' && (
                            <button class="btn-primary" onClick={() => void handlePush(r.repo.path, true)}>
                              {t(locale, 'publishBranch')}
                            </button>
                          )}
                          {errBanner.result.errorCode === 'NON_FAST_FORWARD' && (
                            <button
                              class="btn-primary"
                              onClick={async () => {
                                const ok = await handlePull(r.repo.path, true);
                                if (ok) await handlePush(r.repo.path, false);
                              }}
                            >
                              {t(locale, 'pullRebaseNow')}
                            </button>
                          )}
                          {errBanner.result.errorCode === 'HOOK_FAILED' && (
                            <>
                              <button
                                class="btn-primary"
                                onClick={async () => {
                                  const status = await bridge.sendMessageToAI(
                                    `仓库 "${r.repo.name}" 提交时触发 Git Hook 失败，请帮我修复：\n\`\`\`\n${errBanner.result.stderr || errBanner.result.stdout}\n\`\`\``,
                                    false,
                                  );
                                  onToast(status === 'sent' ? '已发给 AI 修复' : t(locale, 'copiedFallback'), 'info');
                                }}
                              >
                                {t(locale, 'sendHookToAI')}
                              </button>
                              <button
                                class="btn-secondary"
                                onClick={() =>
                                  void executeCommit(r.repo.path, errBanner.commitMessage || msg, {
                                    noVerify: true,
                                    skipHygiene: true,
                                  })
                                }
                              >
                                {t(locale, 'commitNoVerify')}
                              </button>
                            </>
                          )}
                          <button class="btn-secondary" onClick={() => setRepoError(null)}>
                            {t(locale, 'close')}
                          </button>
                        </div>
                      </div>
                    )}

                    {compareMode === 'branch' ? (
                      <div style={{ paddingTop: '4px' }}>
                        <div class="section-label">
                          <span>
                            vs {compareRef} ({branchDiffFiles.length})
                          </span>
                        </div>
                        {branchDiffFiles.length === 0 ? (
                          <div style={{ padding: '8px 14px', color: 'var(--text-muted)', fontSize: '11.5px' }}>
                            {t(locale, 'cleanRepo')}
                          </div>
                        ) : (
                          renderFileRows(branchDiffFiles, 'branch')
                        )}
                      </div>
                    ) : (
                      <>
                        {/* Commit Box */}
                        <div class="commit-box">
                          <textarea
                            class="commit-textarea"
                            value={msg}
                            onInput={(e) =>
                              setCommitMsgs((prev) => ({
                                ...prev,
                                [r.repo.path]: (e.target as HTMLTextAreaElement).value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                e.preventDefault();
                                void executeCommit(r.repo.path, msg);
                              }
                            }}
                            placeholder={t(locale, 'commitPlaceholder')}
                          />

                          <div style={{ display: 'flex', gap: '4px' }}>
                            <button
                              class="btn-success"
                              style={{ flex: 1 }}
                              data-tip="提交已暂存更改（若未暂存则自动暂存全部，⌘+Enter）"
                              disabled={isBusy || !msg.trim()}
                              onClick={() => void executeCommit(r.repo.path, msg)}
                            >
                              ✓ {t(locale, 'commit')}
                            </button>
                            <button
                              class="btn-secondary"
                              data-tip={t(locale, 'commitAndPush')}
                              disabled={isBusy || !msg.trim()}
                              onClick={() => void executeCommit(r.repo.path, msg, { pushAfter: true })}
                            >
                              ↑
                            </button>
                            <button
                              class="btn-secondary"
                              data-tip={t(locale, 'amend')}
                              disabled={isBusy}
                              onClick={() => void executeCommit(r.repo.path, msg, { amend: true })}
                            >
                              ✎
                            </button>
                            <button
                              class="btn-secondary"
                              data-tip={t(locale, 'undoCommit')}
                              disabled={isBusy}
                              onClick={() => void handleUndoCommit(r.repo.path)}
                            >
                              ↶
                            </button>
                          </div>

                          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                            <button
                              class="btn-secondary"
                              style={{ flex: 1, fontSize: '11px' }}
                              data-tip="将当前仓库 Diff 发送给 Antigravity 自动生成规范 Commit 消息"
                              disabled={totalCount === 0}
                              onClick={() => void handleAIWriteCommit(r)}
                            >
                              {t(locale, 'aiWriteCommit')}
                            </button>
                            <button
                              class="btn-secondary"
                              style={{ fontSize: '11px' }}
                              data-tip={t(locale, 'aiReviewNewChat')}
                              disabled={totalCount === 0}
                              onClick={() => void handleAIReviewRepo(r, true)}
                            >
                              ✨ Review
                            </button>
                          </div>
                        </div>

                        {/* Conflicts Section */}
                        {r.conflicts.length > 0 && (
                          <div>
                            <div class="section-label" style={{ color: 'var(--danger)' }}>
                              <span>
                                {t(locale, 'mergeConflicts')} ({r.conflicts.length})
                              </span>
                            </div>
                            {renderFileRows(r.conflicts, 'conflicts')}
                          </div>
                        )}

                        {/* Staged Section */}
                        {r.staged.length > 0 && (
                          <div>
                            <div class="section-label">
                              <span>
                                {t(locale, 'stagedChanges')} ({r.staged.length})
                              </span>
                              <button
                                class="tab-icon-btn"
                                title={t(locale, 'unstageAll')}
                                onClick={() => void handleUnstage(r.repo.path, [])}
                              >
                                −
                              </button>
                            </div>
                            {renderFileRows(r.staged, 'staged')}
                          </div>
                        )}

                        {/* Working Changes Section */}
                        {r.changes.length > 0 && (
                          <div>
                            <div class="section-label">
                              <span>
                                {t(locale, 'workingChanges')} ({r.changes.length})
                              </span>
                              <div style={{ display: 'flex', gap: '2px' }}>
                                <button
                                  class="tab-icon-btn"
                                  title={t(locale, 'stageAll')}
                                  onClick={() => void handleStage(r.repo.path, [])}
                                >
                                  +
                                </button>
                                <button
                                  class="tab-icon-btn"
                                  title={t(locale, 'discardAll')}
                                  onClick={() => void handleDiscard(r.repo.path, [])}
                                >
                                  ↺
                                </button>
                              </div>
                            </div>
                            {renderFileRows(r.changes, 'changes')}
                          </div>
                        )}

                        {totalCount === 0 && (
                          <div style={{ padding: '4px 12px 6px', color: 'var(--text-muted)', fontSize: '11.5px' }}>
                            {t(locale, 'cleanRepo')}
                          </div>
                        )}
                      </>
                    )}
                  </>
                )}
              </section>
            );
          })
        )}
      </div>

      {/* Branch Switcher Modal */}
      {branchModalRepo && (
        <div class="modal-backdrop" onClick={() => setBranchModalRepo(null)}>
          <div class="modal-box" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <span>{t(locale, 'branchSwitch')}</span>
              <button class="icon-btn" onClick={() => setBranchModalRepo(null)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <form
                style={{ display: 'flex', gap: '6px' }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (newBranchName.trim()) void handleCheckout(branchModalRepo, newBranchName.trim(), true);
                }}
              >
                <input
                  class="sc-input"
                  autoFocus
                  value={newBranchName}
                  onInput={(e) => setNewBranchName((e.target as HTMLInputElement).value)}
                  placeholder={t(locale, 'newBranchPlaceholder')}
                />
                <button class="btn-primary" type="submit" disabled={!newBranchName.trim()}>
                  + Create
                </button>
              </form>
              <div style={{ maxHeight: '300px', overflowY: 'auto' }}>
                {branches.map((b) => (
                  <div
                    key={b.name}
                    class={`tree-row ${b.current ? 'selected' : ''}`}
                    style={{ padding: '0 8px', height: '28px' }}
                    onClick={() => void handleCheckout(branchModalRepo, b.name, false)}
                  >
                    <GitBranchIcon size={12} />
                    <span class="tree-row-label">
                      {b.name} {b.current ? '✓' : ''}
                      {b.subject && <span class="tree-row-sub">{b.subject}</span>}
                    </span>
                    {!b.current && !b.isRemote && (
                      <button
                        class="tab-icon-btn"
                        title={t(locale, 'delete')}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteBranch(branchModalRepo, b.name);
                        }}
                      >
                        🗑
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Batch Checkout Modal */}
      {batchCheckoutOpen && (
        <div class="modal-backdrop" onClick={() => setBatchCheckoutOpen(false)}>
          <div class="modal-box" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <span>{t(locale, 'batchCheckout')}</span>
              <button class="icon-btn" onClick={() => setBatchCheckoutOpen(false)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <input
                class="sc-input"
                autoFocus
                value={batchBranchName}
                onInput={(e) => setBatchBranchName((e.target as HTMLInputElement).value)}
                placeholder="feat/my-branch"
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <input
                  type="checkbox"
                  checked={batchCreateBranch}
                  onChange={(e) => setBatchCreateBranch((e.target as HTMLInputElement).checked)}
                />
                <span>git checkout -b (Create branch if not exists)</span>
              </label>
            </div>
            <div class="modal-footer">
              <button class="btn-secondary" onClick={() => setBatchCheckoutOpen(false)}>
                {t(locale, 'cancel')}
              </button>
              <button
                class="btn-primary"
                disabled={!batchBranchName.trim()}
                onClick={async () => {
                  setBatchCheckoutOpen(false);
                  await handleBatch('checkout', batchBranchName.trim(), batchCreateBranch);
                  setBatchBranchName('');
                }}
              >
                {t(locale, 'confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pre-Commit Hygiene Guard Modal */}
      {pendingHygiene && (
        <div class="modal-backdrop" onClick={() => setPendingHygiene(null)}>
          <div class="modal-box" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header" style={{ color: 'var(--warning)' }}>
              <span>🛡️ {t(locale, 'hygieneTitle')}</span>
              <button class="icon-btn" onClick={() => setPendingHygiene(null)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <p style={{ color: 'var(--text-secondary)' }}>{t(locale, 'hygieneDesc')}</p>
              {pendingHygiene.issues.map((issue, idx) => (
                <div
                  key={idx}
                  style={{
                    padding: '6px 8px',
                    borderRadius: '6px',
                    background: issue.severity === 'error' ? 'var(--danger-bg)' : 'var(--warning-bg)',
                    fontSize: '12px',
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    {issue.severity === 'error' ? '❌' : '⚠️'} {issue.file}
                    {issue.line ? `:${issue.line}` : ''} — {issue.message}
                  </div>
                  {issue.snippet && (
                    <code style={{ fontSize: '11px', opacity: 0.85, fontFamily: 'var(--font-mono)' }}>
                      {issue.snippet}
                    </code>
                  )}
                </div>
              ))}
            </div>
            <div class="modal-footer">
              <button class="btn-secondary" onClick={() => setPendingHygiene(null)}>
                {t(locale, 'cancel')}
              </button>
              <button
                class="btn-danger"
                onClick={() => {
                  const p = pendingHygiene;
                  setPendingHygiene(null);
                  void executeCommit(p.repoPath, p.message, {
                    amend: p.amend,
                    pushAfter: p.pushAfter,
                    skipHygiene: true,
                  });
                }}
              >
                {t(locale, 'hygieneCommitAnyway')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
