import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type {
  BranchInfo,
  ChangesViewMode,
  CommitFileChange,
  CommitLogItem,
  GitActionResult,
  GitChangedFile,
  GitCommitDraftResult,
  GitReflogEntry,
  GitTagInfo,
  GitWorktreeItem,
  HygieneIssue,
  Locale,
  ProjectSnapshot,
  RepoStatusResult,
  StashEntry,
} from '@shared/types';
import { bridge, copyToClipboard, isImeComposing } from '../api';
import { t } from '../i18n';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import { CompactActionMenu, type CompactActionItem } from './CompactActionMenu';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { AGY_DRAG_MIME, setInternalDragActive } from './FileTree';
import { AlertTriangleIcon, ArrowDownIcon,
  ArrowUpIcon,
  BanIcon,
  CheckIcon,
  ChevronIcon,
  ClockIcon,
  DiffIcon,
  ExternalIcon,
  FileIcon,
  FolderIcon,
  GitBranchIcon,
  ListIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SparklesIcon,
  TrashIcon,
  TreeViewIcon,
  UndoIcon,
  XIcon, } from './Icons';

interface Props {
  locale: Locale;
  snapshot: ProjectSnapshot | null;
  viewMode: ChangesViewMode;
  hygieneGuardEnabled: boolean;
  activeDiffAbsPath?: string;
  viewedPaths?: Set<string>;
  onChangeViewMode: (mode: ChangesViewMode) => void;
  onOpenDiff: (
    file: GitChangedFile,
    diffMode: 'working' | 'staged' | 'branch',
    compareRef?: string,
    opts?: { preview?: boolean },
  ) => void;
  onOpenSource?: (absPath: string, repoPath?: string, repoColor?: string) => void;
  onRevealInTree?: (absPath: string) => void;
  onOpenCommitDiff?: (
    repoPath: string,
    commitHash: string,
    relPath: string,
    repoColor?: string,
    opts?: { preview?: boolean },
  ) => void;
  onOpenMultiBuffer?: (mode: 'last-turn' | 'all-ai' | 'working') => void;
  onOpenWorktreeAsProject?: (dirPath: string) => void;
  onAttachPath: (absPath: string, isDir: boolean, label: string) => void;
  onRefresh: () => Promise<void>;
  onFilesMutated: () => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error', action?: { label: string; onClick: () => void }, durationMs?: number) => void;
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

interface ScContextMenu {
  x: number;
  y: number;
  file: GitChangedFile;
  section: 'staged' | 'changes' | 'conflicts' | 'branch';
}

export function SourceControl({
  locale,
  snapshot,
  viewMode,
  hygieneGuardEnabled,
  activeDiffAbsPath,
  viewedPaths,
  onChangeViewMode,
  onOpenDiff,
  onOpenSource,
  onRevealInTree,
  onOpenCommitDiff,
  onOpenMultiBuffer,
  onOpenWorktreeAsProject,
  onAttachPath,
  onRefresh,
  onFilesMutated,
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const [filterText, setFilterText] = useState('');
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const toggleSection = (key: string) =>
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  const [commitMsgs, setCommitMsgs] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem('agy-studio:commit-drafts-v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string' && v.trim()) out[k] = v;
        }
        return out;
      }
    } catch {
      // ignore storage errors
    }
    return {};
  });
  const commitDraftTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (commitDraftTimerRef.current) window.clearTimeout(commitDraftTimerRef.current);
    commitDraftTimerRef.current = window.setTimeout(() => {
      try {
        const entries = Object.entries(commitMsgs)
          .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
          .slice(-20);
        localStorage.setItem('agy-studio:commit-drafts-v1', JSON.stringify(Object.fromEntries(entries)));
      } catch {
        // ignore storage quota errors
      }
    }, 300);
    return () => {
      if (commitDraftTimerRef.current) window.clearTimeout(commitDraftTimerRef.current);
    };
  }, [commitMsgs]);
  const [busyRepo, setBusyRepo] = useState<string | null>(null);
  const [highlightedRepoPath, setHighlightedRepoPath] = useState<string | null>(null);
  const [focusedScKey, setFocusedScKey] = useState<string | null>(null);
  const scRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const flatScRows: Array<{ key: string; file: GitChangedFile; section: 'staged' | 'changes' | 'conflicts' | 'branch' }> = [];
  const focusRepoCard = (repoPath: string) => {
    setCollapsedRepos((prev) => ({ ...prev, [repoPath]: false }));
    setHighlightedRepoPath(repoPath);
    window.setTimeout(() => {
      const el = document.querySelector(`[data-repo-card="${CSS.escape(repoPath)}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
    window.setTimeout(() => {
      setHighlightedRepoPath((cur) => (cur === repoPath ? null : cur));
    }, 2600);
  };
  const [aiBusyRepo, setAiBusyRepo] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<'working' | 'branch'>('working');
  const [compareRef, setCompareRef] = useState('main');
  const [compareResults, setCompareResults] = useState<Record<string, GitChangedFile[]>>({});

  const [branchModalRepo, setBranchModalRepo] = useState<string | null>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [branchFilter, setBranchFilter] = useState('');
  const [newBranchName, setNewBranchName] = useState('');

  const [batchCheckoutOpen, setBatchCheckoutOpen] = useState(false);
  const [batchBranchName, setBatchBranchName] = useState('');
  const [batchCreateBranch, setBatchCreateBranch] = useState(false);

  const [pendingHygiene, setPendingHygiene] = useState<PendingHygieneCommit | null>(null);
  const [repoError, setRepoError] = useState<RepoErrorBanner | null>(null);
  const [ctxMenu, setCtxMenu] = useState<ScContextMenu | null>(null);
  const [commitCtxMenu, setCommitCtxMenu] = useState<{ x: number; y: number; repoPath: string; commit: CommitLogItem } | null>(null);
  const [createBranchCommit, setCreateBranchCommit] = useState<{ repoPath: string; hash: string; shortHash: string } | null>(null);
  const [commitBranchName, setCommitBranchName] = useState('');
  const [createTagCommit, setCreateTagCommit] = useState<{ repoPath: string; hash: string; shortHash: string } | null>(null);
  const [tagName, setTagName] = useState('');
  const [tagMessage, setTagMessage] = useState('');
  const commitHistIdxRef = useRef<Record<string, number>>({});
  const commitHistDraftRef = useRef<Record<string, string>>({});

  // Batch 4A: Stash & Commit History per repo
  const [openStashRepos, setOpenStashRepos] = useState<Record<string, boolean>>({});
  const [stashesByRepo, setStashesByRepo] = useState<Record<string, StashEntry[]>>({});
  const [stashMsgs, setStashMsgs] = useState<Record<string, string>>({});

  const [openHistoryRepos, setOpenHistoryRepos] = useState<Record<string, boolean>>({});
  const [commitsByRepo, setCommitsByRepo] = useState<Record<string, CommitLogItem[]>>({});
  const [commitFilterByRepo, setCommitFilterByRepo] = useState<Record<string, string>>({});
  const [expandedCommitFiles, setExpandedCommitFiles] = useState<Record<string, CommitFileChange[]>>({});
  const [openTagsRepos, setOpenTagsRepos] = useState<Record<string, boolean>>({});
  const [tagsByRepo, setTagsByRepo] = useState<Record<string, GitTagInfo[]>>({});
  const [openReflogRepos, setOpenReflogRepos] = useState<Record<string, boolean>>({});
  const [reflogByRepo, setReflogByRepo] = useState<Record<string, GitReflogEntry[]>>({});
  const [openWorktreeRepos, setOpenWorktreeRepos] = useState<Record<string, boolean>>({});
  const [worktreesByRepo, setWorktreesByRepo] = useState<Record<string, GitWorktreeItem[]>>({});
  const [addWorktreeModal, setAddWorktreeModal] = useState<{ repoPath: string; repoName: string; targetDir: string; branch: string; createBranch: boolean; openProject: boolean } | null>(null);
  const [squashModal, setSquashModal] = useState<{ repoPath: string; repoName: string; count: number; message: string } | null>(null);
  const [rewordModal, setRewordModal] = useState<{ repoPath: string; message: string } | null>(null);
  const [draftBusyRepo, setDraftBusyRepo] = useState<string | null>(null);

  const branchReqSeqRef = useRef(0);
  const compareSeqRef = useRef(0);

  const repos = snapshot?.repos || [];

  useEffect(() => {
    if (!ctxMenu && !commitCtxMenu) return;
    const close = () => {
      setCtxMenu(null);
      setCommitCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        close();
      }
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu, commitCtxMenu]);

  useEffect(() => {
    if (!branchModalRepo && !batchCheckoutOpen && !pendingHygiene && !createBranchCommit && !createTagCommit) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setBranchModalRepo(null);
        setBatchCheckoutOpen(false);
        setPendingHygiene(null);
        setCreateBranchCommit(null);
        setCreateTagCommit(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [branchModalRepo, batchCheckoutOpen, pendingHygiene, createBranchCommit, createTagCommit]);

  useEffect(() => {
    setBranchModalRepo(null);
    setBranches([]);
    setCompareResults({});
    setRepoError(null);
    setPendingHygiene(null);
    setStashesByRepo({});
    setCommitsByRepo({});
    setCommitFilterByRepo({});
    setExpandedCommitFiles({});
    setTagsByRepo({});
    setReflogByRepo({});
  }, [snapshot?.project.id]);

  useEffect(() => {
    if (compareMode === 'branch' && repos.length > 0) {
      void runBranchCompare(compareRef);
    }
  }, [snapshot?.rev, compareMode]);

  const modalRepoBranch = branchModalRepo
    ? repos.find((r) => r.repo.path === branchModalRepo)?.repo.branch
    : undefined;

  useEffect(() => {
    if (!branchModalRepo || !modalRepoBranch) return;
    const seq = ++branchReqSeqRef.current;
    void bridge
      .callTool<{ branches: BranchInfo[] }>('agy_git_branches', { repoPath: branchModalRepo })
      .then((res) => {
        if (seq === branchReqSeqRef.current) setBranches(res.branches || []);
      })
      .catch(() => {});
  }, [branchModalRepo, modalRepoBranch]);

  const loadStashes = async (repoPath: string) => {
    try {
      const res = await bridge.callTool<{ stashes: StashEntry[] }>('agy_git_stash_list', { repoPath });
      setStashesByRepo((prev) => ({ ...prev, [repoPath]: res.stashes || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const loadCommitHistory = async (repoPath: string, grep?: string) => {
    try {
      const q = (grep ?? commitFilterByRepo[repoPath] ?? '').trim();
      const res = await bridge.callTool<{ commits: CommitLogItem[] }>('agy_git_log', {
        repoPath,
        limit: q ? 50 : 25,
        ...(q ? { grep: q } : {}),
      });
      setCommitsByRepo((prev) => ({ ...prev, [repoPath]: res.commits || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const loadTags = async (repoPath: string) => {
    try {
      const res = await bridge.callTool<{ tags: GitTagInfo[] }>('agy_git_tags', { repoPath });
      setTagsByRepo((prev) => ({ ...prev, [repoPath]: res.tags || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const loadReflog = async (repoPath: string) => {
    try {
      const res = await bridge.callTool<{ entries: GitReflogEntry[] }>('agy_git_reflog', { repoPath, limit: 25 });
      setReflogByRepo((prev) => ({ ...prev, [repoPath]: res.entries || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const loadWorktrees = async (repoPath: string) => {
    try {
      const res = await bridge.callTool<{ worktrees: GitWorktreeItem[] }>('agy_git_worktrees', { repoPath });
      setWorktreesByRepo((prev) => ({ ...prev, [repoPath]: res.worktrees || [] }));
    } catch {
      // ignore
    }
  };

  const handleGenerateCommitDraft = async (repoPath: string, copyPrOnly = false) => {
    setDraftBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitCommitDraftResult>('agy_git_commit_draft', { repoPath });
      if (!res.ok || !res.subject) {
        onToast(locale === 'zh-CN' ? '当前仓库暂无可分析的文件变更' : 'No changes to analyze', 'info');
        return;
      }
      if (copyPrOnly) {
        await copyToClipboard(res.prSummary);
        onToast(locale === 'zh-CN' ? `已复制 Markdown PR 变更摘要（${res.fileCount} 个文件）` : 'Copied PR summary', 'success');
      } else {
        setCommitMsgs((prev) => ({ ...prev, [repoPath]: res.subject }));
        onToast(
          locale === 'zh-CN'
            ? `已生成规范 Commit 草案（基于${res.usedWorkingFallback ? '工作区' : '暂存区'} ${res.fileCount} 个文件）`
            : `Generated commit draft (${res.fileCount} files)`,
          'success',
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setDraftBusyRepo(null);
    }
  };

  const openReflogPanel = (repoPath: string) => {
    setOpenReflogRepos((prev) => ({ ...prev, [repoPath]: true }));
    void loadReflog(repoPath);
  };

  const executeReflogReset = async (repoPath: string, entry: GitReflogEntry, mode: 'soft' | 'mixed' | 'hard') => {
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_reset_ref', {
        repoPath,
        targetRef: entry.hash,
        mode,
      });
      if (!res.ok) throw new Error(res.message || res.stderr || 'Reset 失败');
      await onRefresh();
      onFilesMutated();
      if (openHistoryRepos[repoPath]) void loadCommitHistory(repoPath);
      if (openReflogRepos[repoPath]) void loadReflog(repoPath);
      onToast(`已执行 git reset --${mode} ${entry.shortHash}`, 'success', {
        label: '打开时间机器',
        onClick: () => openReflogPanel(repoPath),
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const toggleCommitFiles = async (repoPath: string, hash: string) => {
    const key = `${repoPath}:${hash}`;
    if (expandedCommitFiles[key]) {
      setExpandedCommitFiles((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    try {
      const res = await bridge.callTool<{ files: CommitFileChange[] }>('agy_git_commit_files', {
        repoPath,
        commitHash: hash,
      });
      setExpandedCommitFiles((prev) => ({ ...prev, [key]: res.files || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const runBranchCompare = async (targetRef: string) => {
    const seq = ++compareSeqRef.current;
    setCompareRef(targetRef);
    const next: Record<string, GitChangedFile[]> = {};
    for (const r of repos) {
      try {
        const res = await bridge.callTool<{ files: GitChangedFile[] }>('agy_git_compare_branch', {
          repoPath: r.repo.path,
          targetRef,
          includeWorkingTree: true,
        });
        if (seq !== compareSeqRef.current) return;
        next[r.repo.path] = (res.files || []).map((f) => ({
          ...f,
          repoName: r.repo.name,
          repoColor: r.repo.color,
        }));
      } catch {
        if (seq !== compareSeqRef.current) return;
        next[r.repo.path] = [];
      }
    }
    if (seq === compareSeqRef.current) setCompareResults(next);
  };

  const openBranchModal = async (repoPath: string) => {
    setBranchModalRepo(repoPath);
    setBranchFilter('');
    setNewBranchName('');
    const seq = ++branchReqSeqRef.current;
    try {
      const res = await bridge.callTool<{ branches: BranchInfo[] }>('agy_git_branches', { repoPath });
      if (seq === branchReqSeqRef.current) setBranches(res.branches || []);
    } catch (err) {
      if (seq === branchReqSeqRef.current) onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleCheckout = async (repoPath: string, branch: string, create = false) => {
    const prevBranch = repos.find((r) => r.repo.path === repoPath)?.repo.branch;
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_checkout', { repoPath, branch, create });
      if (!res.ok) throw new Error(res.message || res.stderr || 'Checkout failed');
      setBranchModalRepo(null);
      setNewBranchName('');
      await onRefresh();
      onFilesMutated();
      if (openReflogRepos[repoPath]) void loadReflog(repoPath);
      const nextBranch = res.branch || branch;
      onToast(
        `已切换到分支 ${nextBranch}`,
        'success',
        prevBranch && prevBranch !== nextBranch
          ? { label: `切回 ${prevBranch}`, onClick: () => void handleCheckout(repoPath, prevBranch, false) }
          : undefined,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const requestDeleteBranch = (repoPath: string, branch: string) => {
    onRequestConfirm({
      title: '确认删除本地分支',
      message: `确定删除本地分支 "${branch}" 吗？`,
      detail: branch,
      confirmLabel: '确认删除',
      danger: true,
      onConfirm: async () => {
        try {
          const res = await bridge.callTool<GitActionResult>('agy_git_delete_branch', { repoPath, branch });
          if (!res.ok) throw new Error(res.message || res.stderr);
          await openBranchModal(repoPath);
          onToast(`已删除分支 ${branch}`, 'success');
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err), 'error');
        }
      },
    });
  };

  const handleStage = async (repoPath: string, relPaths: string[]) => {
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_stage', { repoPath, relPaths });
      if (res && res.ok === false) throw new Error(res.message || res.stderr || '暂存失败');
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
      const res = await bridge.callTool<GitActionResult>('agy_git_unstage', { repoPath, relPaths });
      if (res && res.ok === false) throw new Error(res.message || res.stderr || '取消暂存失败');
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyRepo(null);
    }
  };

  const requestDiscard = (repoPath: string, repoName: string, relPaths: string[]) => {
    const isAll = relPaths.length === 0;
    onRequestConfirm({
      title: isAll ? '确认放弃全部未暂存更改' : '确认放弃文件修改',
      message: isAll
        ? `确定放弃仓库 "${repoName}" 中的全部未暂存更改吗？未跟踪的新文件将被永久删除且无法恢复。`
        : `确定放弃以下 ${relPaths.length} 个文件的未暂存修改吗？若为未跟踪的新文件将被永久删除且无法恢复。`,
      detail: isAll ? `${repoName} (全部未暂存/未跟踪文件)` : relPaths.join('\n'),
      confirmLabel: '确认放弃',
      danger: true,
      onConfirm: async () => {
        setBusyRepo(repoPath);
        try {
          const res = await bridge.callTool<GitActionResult>('agy_git_discard', { repoPath, relPaths });
          if (res && res.ok === false) throw new Error(res.message || res.stderr || '放弃修改失败');
          await onRefresh();
          onFilesMutated();
          onToast(isAll ? `已放弃 ${repoName} 全部更改` : `已放弃 ${relPaths.length} 个文件修改`, 'success');
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          setBusyRepo(null);
        }
      },
    });
  };

  const handleGitignore = async (repoPath: string, pattern: string) => {
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_ignore', { repoPath, pattern });
      if (res && res.ok === false) throw new Error(res.message || res.stderr || '写入 .gitignore 失败');
      await onRefresh();
      onToast(`已加入 .gitignore: ${pattern}`, 'success');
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
      const repoState = repos.find((r) => r.repo.path === repoPath);
      const willAutoStage = Boolean(repoState && repoState.staged.length === 0 && repoState.changes.length > 0);
      if (hygieneGuardEnabled && !opts.skipHygiene) {
        const scan = await bridge.callTool<{ issues: HygieneIssue[] }>('agy_git_hygiene_scan', {
          repoPath,
          includeWorkingTree: willAutoStage,
        });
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
        stageAllIfEmpty: willAutoStage,
      });

      if (!res.ok) {
        if (res.errorCode === 'HOOK_FAILED') {
          setRepoError({ repoPath, action: 'commit', result: res, commitMessage: message });
        } else {
          onToast(res.message || res.stderr || '提交失败', 'error');
        }
        return;
      }

      const trimmedMsg = message.trim();
      if (trimmedMsg) {
        try {
          const raw = localStorage.getItem('agy_commit_history_v1');
          const prevHist: string[] = raw ? JSON.parse(raw) : [];
          const nextHist = [trimmedMsg, ...prevHist.filter((m) => m !== trimmedMsg)].slice(0, 20);
          localStorage.setItem('agy_commit_history_v1', JSON.stringify(nextHist));
        } catch {
          // ignore storage quota errors
        }
      }
      commitHistIdxRef.current[repoPath] = -1;
      setCommitMsgs((prev) => {
        const next = { ...prev };
        delete next[repoPath];
        try {
          const entries = Object.entries(next)
            .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
            .slice(-20);
          localStorage.setItem('agy-studio:commit-drafts-v1', JSON.stringify(Object.fromEntries(entries)));
        } catch {
          // ignore
        }
        return next;
      });
      onToast(`提交成功 ${res.commitHash || ''}`, 'success', {
        label: '撤销提交',
        onClick: () => {
          setBusyRepo(repoPath);
          void bridge
            .callTool<GitActionResult>('agy_git_undo_commit', { repoPath })
            .then(async (undoRes) => {
              if (!undoRes.ok) throw new Error(undoRes.message || undoRes.stderr || '撤销提交失败');
              await onRefresh();
              if (openHistoryRepos[repoPath]) void loadCommitHistory(repoPath);
              if (openReflogRepos[repoPath]) void loadReflog(repoPath);
              onToast('已撤销上次提交（改动已保留在暂存区）', 'success');
            })
            .catch((e) => onToast(e instanceof Error ? e.message : String(e), 'error'))
            .finally(() => setBusyRepo(null));
        },
      });
      if (openHistoryRepos[repoPath]) void loadCommitHistory(repoPath);
      if (openReflogRepos[repoPath]) void loadReflog(repoPath);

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

  const requestUndoCommit = (repoPath: string, repoName: string) => {
    onRequestConfirm({
      title: '确认撤销上次提交',
      message: `确定对 "${repoName}" 执行 git reset --soft HEAD~1 吗？上次提交的改动会保留在暂存区。`,
      confirmLabel: '确认撤销',
      danger: false,
      onConfirm: async () => {
        setBusyRepo(repoPath);
        try {
          const res = await bridge.callTool<GitActionResult>('agy_git_undo_commit', { repoPath });
          if (!res.ok) throw new Error(res.message || res.stderr);
          await onRefresh();
          if (openHistoryRepos[repoPath]) void loadCommitHistory(repoPath);
          onToast('已撤销上次提交（改动已保留在暂存区）', 'success');
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          setBusyRepo(null);
        }
      },
    });
  };

  const handleFetch = async (repoPath: string) => {
    setBusyRepo(repoPath);
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_fetch', { repoPath });
      if (!res.ok) throw new Error(res.message || res.stderr);
      await onRefresh();
      onToast('Fetch 完成', 'success');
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
      onFilesMutated();
      onToast(rebase ? 'Pull --rebase 完成' : 'Pull 完成', 'success');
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
          onToast(res.message || res.stderr || 'Push 失败', 'error');
        }
        return;
      }
      await onRefresh();
      onToast('Push 成功', 'success');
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
      if (action === 'pull' || action === 'checkout') onFilesMutated();
      if (failed.length === 0) {
        onToast(
          locale === 'en-US'
            ? `Batch ${action} succeeded (${repos.length} repos)`
            : `全仓 ${action} 成功（${repos.length} 个仓库）`,
          'success',
        );
      } else {
        focusRepoCard(failed[0].repoPath);
        onToast(
          locale === 'en-US'
            ? `Batch ${action}: ${failed.length} failed (${failed.map((f) => f.repoName).join(', ')})`
            : `全仓 ${action}：${failed.length} 个失败（${failed.map((f) => f.repoName).join(', ')}）`,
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
    setAiBusyRepo(repo.repo.path);
    try {
      const summary = await bridge.callTool<{ diff: string; files: string[] }>('agy_git_ai_diff_summary', {
        repoPath: repo.repo.path,
      });
      const prompt = [
        `请根据仓库 "${repo.repo.name}" (分支 ${repo.repo.branch}) 的以下变更，用 Conventional Commits 规范生成一条简洁准确的 Commit Message：`,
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
    } finally {
      setAiBusyRepo(null);
    }
  };

  const handleAIReviewRepo = async (repo: RepoStatusResult, targetNew: boolean) => {
    setAiBusyRepo(repo.repo.path);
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
    } finally {
      setAiBusyRepo(null);
    }
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => onToast(`已复制${label}`, 'success'),
      () => onToast('复制失败', 'error'),
    );
  };

  const filterAndSort = (list: GitChangedFile[]): GitChangedFile[] => {
    const q = filterText.trim().toLowerCase();
    const filtered = q ? list.filter((f) => f.relPath.toLowerCase().includes(q)) : list;
    if (viewMode === 'recent') return [...filtered].sort((a, b) => b.mtimeMs - a.mtimeMs);
    return [...filtered].sort((a, b) => a.relPath.localeCompare(b.relPath));
  };

  const renderFileRows = (
    files: GitChangedFile[],
    section: 'staged' | 'changes' | 'conflicts' | 'branch',
  ): JSX.Element[] => {
    const list = filterAndSort(files);

    if (viewMode === 'tree') {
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
          const dirRepo = items[0].repoPath;
          const dirRepoName = items[0].repoName;
          const relPaths = items.map((x) => x.relPath);
          out.push(
            <div
              key={`dir:${section}:${dir}`}
              class="tree-row"
              style={{ paddingLeft: '12px', color: 'var(--text-muted)', fontSize: '11px', cursor: 'default' }}
            >
              <FolderIcon open name={dir.split('/').pop() || ''} size={13} />
              <span class="tree-row-label">{dir}</span>
              <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                <span class="row-actions-inline">
                  {section === 'changes' && (
                    <>
                      <button class="tab-icon-btn" data-tip="暂存此目录" onClick={() => void handleStage(dirRepo, relPaths)}>
                        <PlusIcon size={11} />
                      </button>
                      <button class="tab-icon-btn danger" data-tip="放弃此目录修改" onClick={() => requestDiscard(dirRepo, dirRepoName, relPaths)}>
                        <UndoIcon size={11} />
                      </button>
                    </>
                  )}
                  {section === 'staged' && (
                    <button class="tab-icon-btn" data-tip="取消暂存此目录" onClick={() => void handleUnstage(dirRepo, relPaths)}>
                      <MinusIcon size={11} />
                    </button>
                  )}
                </span>
                <span class="row-actions-compact">
                  <CompactActionMenu
                    items={[
                      ...(section === 'changes'
                        ? [
                            { id: 'stage-dir', label: '暂存此目录', icon: <PlusIcon size={12} />, onClick: () => void handleStage(dirRepo, relPaths) },
                            { id: 'discard-dir', label: '放弃此目录修改', icon: <UndoIcon size={12} />, danger: true, onClick: () => requestDiscard(dirRepo, dirRepoName, relPaths) },
                          ]
                        : []),
                      ...(section === 'staged'
                        ? [{ id: 'unstage-dir', label: '取消暂存此目录', icon: <MinusIcon size={12} />, onClick: () => void handleUnstage(dirRepo, relPaths) }]
                        : []),
                    ]}
                  />
                </span>
              </span>
            </div>,
          );
        }
        for (const f of items) out.push(renderSingleFileRow(f, section, dir === '.' ? 12 : 24));
      }
      return out;
    }

    return list.map((f) => renderSingleFileRow(f, section, 12));
  };

  const renderSingleFileRow = (
    f: GitChangedFile,
    section: 'staged' | 'changes' | 'conflicts' | 'branch',
    padLeft: number,
  ): JSX.Element => {
    const base = f.relPath.split('/').pop() || f.relPath;
    const dir = f.relPath.includes('/') ? f.relPath.slice(0, f.relPath.lastIndexOf('/')) : '';
    const rowKey = `${section}:${f.repoPath}:${f.relPath}`;
    flatScRows.push({ key: rowKey, file: f, section });
    const isSelected = activeDiffAbsPath === f.absPath || focusedScKey === rowKey;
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
        key={rowKey}
        ref={(el) => {
          if (el) scRowRefs.current.set(rowKey, el);
          else scRowRefs.current.delete(rowKey);
        }}
        class={`tree-row ${isSelected ? 'selected' : ''}`}
        style={{ paddingLeft: `${padLeft}px` }}
        draggable
        onDragStart={(e) => {
          setInternalDragActive(true);
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'copyMove';
            setCrossWindowFileDrag(
              e.dataTransfer,
              [{ absPath: f.absPath, label: base }],
              {
                mime: AGY_DRAG_MIME,
                data: JSON.stringify({
                  source: 'tree',
                  absPath: f.absPath,
                  repoPath: f.repoPath,
                  repoColor: f.repoColor,
                }),
              },
            );
          }
        }}
        onDragEnd={() => setInternalDragActive(false)}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const menuW = 210;
          const menuH = 290;
          const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
          const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
          setCtxMenu({ x, y, file: f, section });
        }}
        onClick={() => {
          setFocusedScKey(rowKey);
          onOpenDiff(
            f,
            section === 'staged' ? 'staged' : section === 'branch' ? 'branch' : 'working',
            section === 'branch' ? compareRef : undefined,
            { preview: true },
          );
        }}
        onDblClick={() => {
          setFocusedScKey(rowKey);
          onOpenDiff(
            f,
            section === 'staged' ? 'staged' : section === 'branch' ? 'branch' : 'working',
            section === 'branch' ? compareRef : undefined,
            { preview: false },
          );
        }}
      >
        <FileIcon name={base} />
        <span class="tree-row-label file-label-pair" data-tip={f.relPath}>
          <span class="file-label-name">{base}</span>
          {viewMode !== 'tree' && dir && <span class="file-label-path">{dir}</span>}
        </span>

        <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
          <span class="row-actions-inline">
            {onOpenSource && (
              <button
                class="tab-icon-btn"
                data-tip="打开源文件"
                onClick={() => onOpenSource(f.absPath, f.repoPath, f.repoColor)}
              >
                <ExternalIcon size={11} />
              </button>
            )}
            <button
              class="tab-icon-btn at-btn"
              data-tip={t(locale, 'attachFileContext')}
              onClick={() => onAttachPath(f.absPath, false, base)}
            >
              @
            </button>
            {section === 'changes' && (
              <>
                <button class="tab-icon-btn" data-tip={t(locale, 'stage')} onClick={() => void handleStage(f.repoPath, [f.relPath])}>
                  <PlusIcon size={12} />
                </button>
                <button class="tab-icon-btn danger" data-tip={t(locale, 'discard')} onClick={() => requestDiscard(f.repoPath, f.repoName, [f.relPath])}>
                  <UndoIcon size={12} />
                </button>
                <button class="tab-icon-btn" data-tip={t(locale, 'addToGitignore')} onClick={() => void handleGitignore(f.repoPath, f.relPath)}>
                  <BanIcon size={11} />
                </button>
              </>
            )}
            {section === 'staged' && (
              <button class="tab-icon-btn" data-tip={t(locale, 'unstage')} onClick={() => void handleUnstage(f.repoPath, [f.relPath])}>
                <MinusIcon size={12} />
              </button>
            )}
            {section === 'conflicts' && (
              <button class="tab-icon-btn" data-tip={t(locale, 'markResolved')} onClick={() => void handleStage(f.repoPath, [f.relPath])}>
                <CheckIcon size={12} />
              </button>
            )}
          </span>
          <span class="row-actions-compact">
            <CompactActionMenu
              items={[
                {
                  id: 'attach',
                  label: locale === 'zh-CN' ? '添加到 Antigravity 对话 (@)' : 'Add to Antigravity Chat (@)',
                  icon: <span style={{ fontWeight: 700, fontSize: '11px' }}>@</span>,
                  onClick: () => onAttachPath(f.absPath, false, base),
                },
                ...(onOpenSource
                  ? [
                      {
                        id: 'open-source',
                        label: locale === 'zh-CN' ? '打开源文件' : 'Open Source',
                        icon: <ExternalIcon size={12} />,
                        onClick: () => onOpenSource(f.absPath, f.repoPath, f.repoColor),
                      },
                    ]
                  : []),
                ...(section === 'changes'
                  ? [
                      {
                        id: 'stage',
                        label: t(locale, 'stage'),
                        icon: <PlusIcon size={12} />,
                        separatorBefore: true,
                        onClick: () => void handleStage(f.repoPath, [f.relPath]),
                      },
                      {
                        id: 'discard',
                        label: t(locale, 'discard'),
                        icon: <UndoIcon size={12} />,
                        danger: true,
                        onClick: () => requestDiscard(f.repoPath, f.repoName, [f.relPath]),
                      },
                      {
                        id: 'gitignore',
                        label: t(locale, 'addToGitignore'),
                        icon: <BanIcon size={11} />,
                        onClick: () => void handleGitignore(f.repoPath, f.relPath),
                      },
                    ]
                  : []),
                ...(section === 'staged'
                  ? [
                      {
                        id: 'unstage',
                        label: t(locale, 'unstage'),
                        icon: <MinusIcon size={12} />,
                        separatorBefore: true,
                        onClick: () => void handleUnstage(f.repoPath, [f.relPath]),
                      },
                    ]
                  : []),
                ...(section === 'conflicts'
                  ? [
                      {
                        id: 'resolve',
                        label: t(locale, 'markResolved'),
                        icon: <CheckIcon size={12} />,
                        separatorBefore: true,
                        onClick: () => void handleStage(f.repoPath, [f.relPath]),
                      },
                    ]
                  : []),
              ] as CompactActionItem[]}
            />
          </span>
        </span>

        {viewedPaths?.has(f.absPath) && (
          <span class="diff-viewed-check" data-tip="已审阅">✓</span>
        )}
        <span class={`git-badge ${badge}`}>{badge}</span>
      </div>
    );
  };

  return (
    <>
      <div class="sidebar-header">
        <span>{t(locale, 'changes')}</span>
        <div class="sidebar-header-actions" style={{ display: 'flex', gap: '2px', alignItems: 'center' }}>
          {onOpenMultiBuffer && (
            <button class="icon-btn" data-tip="打开瀑布流聚合 Diff (MultiBuffer)" onClick={() => onOpenMultiBuffer('working')}>
              <DiffIcon size={13} />
            </button>
          )}
          <span class="header-actions-inline">
            <button class={`icon-btn ${viewMode === 'list' ? 'active' : ''}`} data-tip={t(locale, 'viewList')} onClick={() => onChangeViewMode('list')}>
              <ListIcon size={13} />
            </button>
            <button class={`icon-btn ${viewMode === 'tree' ? 'active' : ''}`} data-tip={t(locale, 'viewTree')} onClick={() => onChangeViewMode('tree')}>
              <TreeViewIcon size={13} />
            </button>
            <button class={`icon-btn ${viewMode === 'recent' ? 'active' : ''}`} data-tip={t(locale, 'viewRecent')} onClick={() => onChangeViewMode('recent')}>
              <ClockIcon size={13} />
            </button>
          </span>
          <button class="icon-btn" data-tip={t(locale, 'refresh')} onClick={() => void onRefresh()}>
            <RefreshIcon size={13} />
          </button>
          <span class="header-actions-compact">
            <CompactActionMenu
              title={locale === 'zh-CN' ? '视图切换与更多操作' : 'View Mode & More'}
              items={[
                {
                  id: 'view-list',
                  label: t(locale, 'viewList'),
                  icon: <ListIcon size={12} />,
                  active: viewMode === 'list',
                  onClick: () => onChangeViewMode('list'),
                },
                {
                  id: 'view-tree',
                  label: t(locale, 'viewTree'),
                  icon: <TreeViewIcon size={12} />,
                  active: viewMode === 'tree',
                  onClick: () => onChangeViewMode('tree'),
                },
                {
                  id: 'view-recent',
                  label: t(locale, 'viewRecent'),
                  icon: <ClockIcon size={12} />,
                  active: viewMode === 'recent',
                  onClick: () => onChangeViewMode('recent'),
                },
              ]}
            />
          </span>
        </div>
      </div>

      <div class="sc-toolbar">
        <input
          class="sc-input"
          value={filterText}
          onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
          placeholder={t(locale, 'filterFiles')}
        />

        <div class="sc-toolbar-row sc-mode-row">
          <button
            class={`btn-secondary sc-mode-btn ${compareMode === 'working' ? 'active' : ''}`}
            data-tip="查看当前工作区与暂存区的未提交更改"
            onClick={() => setCompareMode('working')}
          >
            <ListIcon size={12} />
            <span class="sc-btn-label">{t(locale, 'compareWorking')}</span>
          </button>
          <button
            class={`btn-secondary sc-mode-btn ${compareMode === 'branch' ? 'active' : ''}`}
            data-tip="将当前分支与 main 或任意目标分支做差异对比"
            onClick={() => {
              setCompareMode('branch');
              void runBranchCompare(compareRef);
            }}
          >
            <GitBranchIcon size={12} />
            <span class="sc-btn-label">{t(locale, 'compareBranch')}</span>
          </button>
        </div>

        {compareMode === 'branch' && (
          <div class="sc-toolbar-row">
            <input
              class="sc-input"
              value={compareRef}
              onInput={(e) => setCompareRef((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') void runBranchCompare(compareRef);
              }}
              placeholder="main / origin/main"
            />
            <button class="btn-secondary" data-tip="立即执行分支差异对比" onClick={() => void runBranchCompare(compareRef)}>
              Go
            </button>
          </div>
        )}

        {repos.length > 1 && (() => {
          const changedRepos = repos.filter((r) => r.staged.length + r.changes.length + r.conflicts.length > 0);
          const totalFiles = repos.reduce((sum, r) => sum + r.staged.length + r.changes.length + r.conflicts.length, 0);
          const behindRepos = repos.filter((r) => (r.repo.behind || 0) > 0);
          const conflictRepos = repos.filter((r) => r.conflicts.length > 0);
          const totalConflicts = conflictRepos.reduce((sum, r) => sum + r.conflicts.length, 0);
          const parts: string[] = [];
          if (changedRepos.length > 0) {
            parts.push(
              locale === 'en-US'
                ? `${changedRepos.length} repos changed · ${totalFiles} files`
                : `${changedRepos.length} 仓有改动 · ${totalFiles} 文件`,
            );
          } else {
            parts.push(t(locale, 'scMultiSummaryClean'));
          }
          if (behindRepos.length > 0) {
            parts.push(locale === 'en-US' ? `${behindRepos.length} behind` : `${behindRepos.length} 仓落后`);
          }
          return (
            <div class="sc-multi-summary-bar" data-testid="sc-multi-summary">
              <span class="sc-multi-summary-text">{parts.join(' · ')}</span>
              {totalConflicts > 0 && (
                <button
                  type="button"
                  class="sc-multi-conflict-pill"
                  data-tip={locale === 'en-US' ? 'Jump to conflicted repository' : '点击展开并定位到冲突仓库'}
                  onClick={() => focusRepoCard(conflictRepos[0].repo.path)}
                >
                  <AlertTriangleIcon size={11} />
                  <span>{locale === 'en-US' ? `${totalConflicts} ${t(locale, 'scConflictsBadge')}` : `${totalConflicts} ${t(locale, 'scConflictsBadge')}`}</span>
                </button>
              )}
            </div>
          );
        })()}
        {repos.length > 1 && (
          <div class="sc-toolbar-row sc-batch-row">
            <button class="btn-secondary sc-batch-btn" data-tip="全仓 Fetch" disabled={busyRepo !== null} onClick={() => void handleBatch('fetch')}>
              <RefreshIcon size={12} />
              <span class="sc-batch-label">{t(locale, 'batchFetch')}</span>
            </button>
            <button class="btn-secondary sc-batch-btn" data-tip="全仓 Pull" disabled={busyRepo !== null} onClick={() => void handleBatch('pull')}>
              <ArrowDownIcon size={12} />
              <span class="sc-batch-label">{t(locale, 'batchPull')}</span>
            </button>
            <button class="btn-secondary sc-batch-btn" data-tip="全仓切分支" disabled={busyRepo !== null} onClick={() => setBatchCheckoutOpen(true)}>
              <GitBranchIcon size={12} />
              <span class="sc-batch-label">{t(locale, 'batchCheckout')}</span>
            </button>
          </div>
        )}
      </div>

      <div
        class="sidebar-scroll"
        tabIndex={0}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          const target = e.target as HTMLElement | null;
          if (
            target?.tagName === 'INPUT' ||
            target?.tagName === 'TEXTAREA' ||
            target?.tagName === 'SELECT' ||
            target?.isContentEditable
          ) {
            return;
          }
          if (flatScRows.length === 0) return;
          const curIdx = flatScRows.findIndex(
            (r) => (focusedScKey ? r.key === focusedScKey : r.file.absPath === activeDiffAbsPath),
          );
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const nextIdx =
              curIdx < 0
                ? (e.key === 'ArrowDown' ? 0 : flatScRows.length - 1)
                : Math.max(0, Math.min(flatScRows.length - 1, curIdx + (e.key === 'ArrowDown' ? 1 : -1)));
            const targetRow = flatScRows[nextIdx];
            if (!targetRow) return;
            setFocusedScKey(targetRow.key);
            const mode = targetRow.section === 'staged' ? 'staged' : targetRow.section === 'branch' ? 'branch' : 'working';
            onOpenDiff(targetRow.file, mode, targetRow.section === 'branch' ? compareRef : undefined, { preview: true });
            scRowRefs.current.get(targetRow.key)?.scrollIntoView({ block: 'nearest' });
          } else if (e.key === 'Enter' && curIdx >= 0) {
            e.preventDefault();
            const targetRow = flatScRows[curIdx];
            const mode = targetRow.section === 'staged' ? 'staged' : targetRow.section === 'branch' ? 'branch' : 'working';
            onOpenDiff(targetRow.file, mode, targetRow.section === 'branch' ? compareRef : undefined, { preview: false });
          } else if (e.key === ' ' && curIdx >= 0) {
            e.preventDefault();
            const targetRow = flatScRows[curIdx];
            if (targetRow.section === 'changes') {
              void handleStage(targetRow.file.repoPath, [targetRow.file.relPath]);
            } else if (targetRow.section === 'staged') {
              void handleUnstage(targetRow.file.repoPath, [targetRow.file.relPath]);
            }
          }
        }}
      >
        {!snapshot ? (
          <div class="empty-editor" style={{ padding: '24px 12px', fontSize: '12px' }}>
            正在检查多仓库 Git 状态...
          </div>
        ) : repos.length === 0 ? (
          <div class="empty-editor" style={{ padding: '24px 12px', fontSize: '12px' }}>
            {t(locale, 'noRepos')}
          </div>
        ) : (
          repos.map((r) => {
            const collapsed = !!collapsedRepos[r.repo.path];
            const totalCount = r.staged.length + r.changes.length + r.conflicts.length;
            const msg = commitMsgs[r.repo.path] || '';
            const firstLineLen = (msg.split('\n')[0] || '').length;
            const isBusy = busyRepo === r.repo.path || busyRepo === '__batch__';
            const isAiBusy = aiBusyRepo === r.repo.path;
            const errBanner = repoError && repoError.repoPath === r.repo.path ? repoError : null;
            const branchDiffFiles = compareResults[r.repo.path] || [];
            const stashOpen = !!openStashRepos[r.repo.path];
            const stashList = stashesByRepo[r.repo.path] || [];
            const historyOpen = !!openHistoryRepos[r.repo.path];
            const commitList = commitsByRepo[r.repo.path] || [];

            return (
              <section key={r.repo.path} data-repo-card={r.repo.path} class={`repo-card ${highlightedRepoPath === r.repo.path ? 'sc-repo-highlight' : ''}`}>
                <div
                  class="repo-card-header"
                  onClick={() => setCollapsedRepos((prev) => ({ ...prev, [r.repo.path]: !prev[r.repo.path] }))}
                >
                  <div class="repo-card-main">
                    <ChevronIcon open={!collapsed} />
                    <span class="repo-dot" style={{ background: r.repo.color }} />
                    <span class="repo-name" data-tip={r.repo.path}>{r.repo.name}</span>
                  </div>
                  <div class="repo-card-meta" onClick={(e) => e.stopPropagation()}>
                    <button
                      class="repo-branch-pill"
                      data-tip={`${t(locale, 'branchSwitch')} (${r.repo.branch})`}
                      onClick={() => void openBranchModal(r.repo.path)}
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
                    <div class="repo-card-sync-btns">
                      <span class="row-actions-inline">
                        <button class="tab-icon-btn" data-tip={t(locale, 'fetch')} disabled={isBusy} onClick={() => void handleFetch(r.repo.path)}>
                          <RefreshIcon size={12} />
                        </button>
                        <button class="tab-icon-btn" data-tip={t(locale, 'pull')} disabled={isBusy} onClick={() => void handlePull(r.repo.path)}>
                          <ArrowDownIcon size={12} />
                        </button>
                        <button class="tab-icon-btn" data-tip={t(locale, 'push')} disabled={isBusy} onClick={() => void handlePush(r.repo.path)}>
                          <ArrowUpIcon size={12} />
                        </button>
                      </span>
                      <span class="row-actions-compact">
                        <CompactActionMenu
                          title={locale === 'zh-CN' ? '仓库同步操作' : 'Repo Sync Actions'}
                          items={[
                            { id: 'fetch', label: t(locale, 'fetch'), icon: <RefreshIcon size={12} />, disabled: isBusy, onClick: () => void handleFetch(r.repo.path) },
                            { id: 'pull', label: t(locale, 'pull'), icon: <ArrowDownIcon size={12} />, disabled: isBusy, onClick: () => void handlePull(r.repo.path) },
                            { id: 'push', label: t(locale, 'push'), icon: <ArrowUpIcon size={12} />, disabled: isBusy, onClick: () => void handlePush(r.repo.path) },
                            { id: 'branch', label: t(locale, 'branchSwitch'), icon: <GitBranchIcon size={12} />, separatorBefore: true, onClick: () => void openBranchModal(r.repo.path) },
                          ]}
                        />
                      </span>
                    </div>
                  </div>
                </div>

                {!collapsed && (
                  <>
                    {r.repo.detached && (
                      <div class="inline-banner warning">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><AlertTriangleIcon size={12} /><span>{t(locale, 'scDetachedHead')}</span></span>
                        <button class="btn-primary" style={{ height: '22px', fontSize: '11px' }} onClick={() => void openBranchModal(r.repo.path)}>
                          切回分支
                        </button>
                      </div>
                    )}

                    {r.repo.mergeState !== 'none' && (
                      <div class="inline-banner danger">
                        <span>{r.repo.mergeState.toUpperCase()} 进行中</span>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            class="btn-primary"
                            style={{ height: '22px', fontSize: '11px' }}
                            onClick={async () => {
                              const res = await bridge.callTool<GitActionResult>('agy_git_merge_action', {
                                repoPath: r.repo.path,
                                operation: 'continue',
                              });
                              if (!res.ok) onToast(res.message || res.stderr || '操作失败', 'error');
                              await onRefresh();
                              onFilesMutated();
                            }}
                          >
                            {t(locale, 'continueMerge')}
                          </button>
                          <button
                            class="btn-danger"
                            style={{ height: '22px', fontSize: '11px' }}
                            onClick={() =>
                              onRequestConfirm({
                                title: `确认中止 ${r.repo.mergeState}`,
                                message: `确定中止仓库 "${r.repo.name}" 当前的 ${r.repo.mergeState} 操作并恢复现场吗？`,
                                confirmLabel: '确认中止',
                                danger: true,
                                onConfirm: async () => {
                                  const res = await bridge.callTool<GitActionResult>('agy_git_merge_action', {
                                    repoPath: r.repo.path,
                                    operation: 'abort',
                                  });
                                  if (!res.ok) onToast(res.message || res.stderr || '中止失败', 'error');
                                  await onRefresh();
                                  onFilesMutated();
                                },
                              })
                            }
                          >
                            {t(locale, 'abortMerge')}
                          </button>
                        </div>
                      </div>
                    )}

                    {errBanner && (
                      <div class="inline-banner warning" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                        <div style={{ fontWeight: 600 }}>
                          {errBanner.result.errorCode === 'NO_UPSTREAM' && t(locale, 'noUpstreamHint')}
                          {errBanner.result.errorCode === 'NON_FAST_FORWARD' && t(locale, 'nonFastForwardHint')}
                          {errBanner.result.errorCode === 'HOOK_FAILED' && t(locale, 'hookFailedHint')}
                        </div>
                        {errBanner.result.stderr && (
                          <pre style={{ fontSize: '11px', maxHeight: '80px', overflow: 'auto', background: 'var(--bg-primary)', padding: '5px', borderRadius: '5px' }}>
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
                                  void executeCommit(r.repo.path, errBanner.commitMessage || msg, { noVerify: true, skipHygiene: true })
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
                        {(() => {
                          const secKey = `${r.repo.path}:branch`;
                          const secCollapsed = !!collapsedSections[secKey];
                          return (
                            <>
                              <div
                                class="section-label"
                                style={{ cursor: 'pointer' }}
                                onClick={() => toggleSection(secKey)}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <ChevronIcon open={!secCollapsed} size={10} />
                                  vs {compareRef} ({branchDiffFiles.length})
                                </span>
                              </div>
                              {!secCollapsed && (
                                branchDiffFiles.length === 0 ? (
                                  <div style={{ padding: '8px 14px', color: 'var(--text-muted)', fontSize: '11.5px' }}>{t(locale, 'cleanRepo')}</div>
                                ) : (
                                  renderFileRows(branchDiffFiles, 'branch')
                                )
                              )}
                            </>
                          );
                        })()}
                      </div>
                    ) : (
                      <>
                        {(totalCount > 0 || r.repo.mergeState !== 'none') && (
                          <div class="commit-box">
                            <div class="commit-textarea-wrap">
                              <textarea
                                class="commit-textarea"
                                value={msg}
                                onInput={(e) => {
                                  commitHistIdxRef.current[r.repo.path] = -1;
                                  setCommitMsgs((prev) => ({
                                    ...prev,
                                    [r.repo.path]: (e.target as HTMLTextAreaElement).value,
                                  }));
                                }}
                                onKeyDown={(e) => {
                                  if (isImeComposing(e)) return;
                                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                    e.preventDefault();
                                    void executeCommit(r.repo.path, msg);
                                    return;
                                  }
                                  const ta = e.currentTarget as HTMLTextAreaElement;
                                  if (e.key === 'ArrowUp' && ta.selectionStart === 0 && ta.selectionEnd === 0) {
                                    let hist: string[] = [];
                                    try {
                                      hist = JSON.parse(localStorage.getItem('agy_commit_history_v1') || '[]');
                                    } catch {
                                      hist = [];
                                    }
                                    if (hist.length === 0) return;
                                    e.preventDefault();
                                    const curIdx = commitHistIdxRef.current[r.repo.path] ?? -1;
                                    if (curIdx === -1) commitHistDraftRef.current[r.repo.path] = msg;
                                    const nextIdx = Math.min(hist.length - 1, curIdx + 1);
                                    commitHistIdxRef.current[r.repo.path] = nextIdx;
                                    setCommitMsgs((prev) => ({ ...prev, [r.repo.path]: hist[nextIdx] }));
                                  } else if (e.key === 'ArrowDown' && ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length) {
                                    const curIdx = commitHistIdxRef.current[r.repo.path] ?? -1;
                                    if (curIdx < 0) return;
                                    let hist: string[] = [];
                                    try {
                                      hist = JSON.parse(localStorage.getItem('agy_commit_history_v1') || '[]');
                                    } catch {
                                      hist = [];
                                    }
                                    e.preventDefault();
                                    const nextIdx = curIdx - 1;
                                    commitHistIdxRef.current[r.repo.path] = nextIdx;
                                    const nextVal = nextIdx < 0 ? (commitHistDraftRef.current[r.repo.path] || '') : (hist[nextIdx] || '');
                                    setCommitMsgs((prev) => ({ ...prev, [r.repo.path]: nextVal }));
                                  }
                                }}
                                placeholder={t(locale, 'commitPlaceholder')}
                              />
                              <button
                                class={`commit-ai-inline-btn ${isAiBusy ? 'border-beam' : ''}`}
                                data-tip="AI 写 Commit"
                                disabled={totalCount === 0 || isAiBusy}
                                onClick={() => void handleAIWriteCommit(r)}
                              >
                                <SparklesIcon size={12} />
                              </button>
                            </div>
                            {msg.length > 0 && (
                              <div class={`commit-char-counter ${firstLineLen > 72 ? 'over' : firstLineLen > 50 ? 'warn' : ''}`}>
                                {firstLineLen}/50{firstLineLen > 72 ? ' (过长)' : firstLineLen > 50 ? ' (偏长)' : ''}
                              </div>
                            )}

                            <div class="sc-commit-actions">
                              <button
                                class="btn-success sc-commit-btn"
                                data-tip="提交更改 (⌘+Enter)"
                                disabled={isBusy || !msg.trim()}
                                onClick={() => void executeCommit(r.repo.path, msg)}
                              >
                                <CheckIcon size={13} />
                                <span class="sc-commit-label">{t(locale, 'commit')}</span>
                              </button>
                              <button class="btn-secondary sc-icon-action" data-tip={t(locale, 'commitAndPush')} disabled={isBusy || !msg.trim()} onClick={() => void executeCommit(r.repo.path, msg, { pushAfter: true })}>
                                <ArrowUpIcon size={12} />
                              </button>
                              <button
                                class="btn-secondary sc-icon-action"
                                data-tip={t(locale, 'amend')}
                                disabled={isBusy}
                                onClick={() =>
                                  onRequestConfirm({
                                    title: '确认修订上次提交 (Amend)',
                                    message: `确定将当前更改合并进 "${r.repo.name}" 最近一次提交中吗？`,
                                    confirmLabel: '确认 Amend',
                                    danger: true,
                                    onConfirm: () => executeCommit(r.repo.path, msg, { amend: true }),
                                  })
                                }
                              >
                                <PencilIcon size={12} />
                              </button>
                              <button class="btn-secondary sc-icon-action" data-tip={t(locale, 'undoCommit')} disabled={isBusy} onClick={() => requestUndoCommit(r.repo.path, r.repo.name)}>
                                <UndoIcon size={12} />
                              </button>
                              <button class={`btn-secondary sc-icon-action ${isAiBusy ? 'border-beam' : ''}`} data-tip={t(locale, 'aiReviewNewChat')} disabled={totalCount === 0 || isAiBusy} onClick={() => void handleAIReviewRepo(r, true)}>
                                <SparklesIcon size={12} />
                              </button>
                              <button
                                class="btn-secondary sc-icon-action"
                                data-tip={locale === 'zh-CN' ? '快速本地静态生成规范 Conventional Commit 草案' : 'Generate Conventional Commit Draft'}
                                disabled={totalCount === 0 || draftBusyRepo === r.repo.path}
                                onClick={() => void handleGenerateCommitDraft(r.repo.path, false)}
                              >
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.2 1.8 3.6 9h4.2l-1 5.2L12.4 7H8.2l1-5.2Z" /></svg>
                              </button>
                              <button
                                class="btn-secondary sc-icon-action"
                                data-tip={locale === 'zh-CN' ? '一键复制 Markdown 格式 PR/MR 变更摘要' : 'Copy Markdown PR Summary'}
                                disabled={totalCount === 0 || draftBusyRepo === r.repo.path}
                                onClick={() => void handleGenerateCommitDraft(r.repo.path, true)}
                              >
                                <span style={{ fontSize: '10.5px', fontWeight: 700 }}>PR</span>
                              </button>
                            </div>
                          </div>
                        )}

                        {r.conflicts.length > 0 && (() => {
                          const secKey = `${r.repo.path}:conflicts`;
                          const secCollapsed = !!collapsedSections[secKey];
                          return (
                            <div>
                              <div
                                class="section-label"
                                style={{ color: 'var(--danger)', cursor: 'pointer' }}
                                onClick={() => toggleSection(secKey)}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <ChevronIcon open={!secCollapsed} size={10} />
                                  {t(locale, 'mergeConflicts')} ({r.conflicts.length})
                                </span>
                              </div>
                              {!secCollapsed && renderFileRows(r.conflicts, 'conflicts')}
                            </div>
                          );
                        })()}

                        {r.staged.length > 0 && (() => {
                          const secKey = `${r.repo.path}:staged`;
                          const secCollapsed = !!collapsedSections[secKey];
                          return (
                            <div>
                              <div
                                class="section-label"
                                style={{ cursor: 'pointer' }}
                                onClick={() => toggleSection(secKey)}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <ChevronIcon open={!secCollapsed} size={10} />
                                  {t(locale, 'stagedChanges')} ({r.staged.length})
                                </span>
                                <button
                                  class="tab-icon-btn"
                                  data-tip={t(locale, 'unstageAll')}
                                  onClick={(e) => { e.stopPropagation(); void handleUnstage(r.repo.path, []); }}
                                >
                                  <MinusIcon size={12} />
                                </button>
                              </div>
                              {!secCollapsed && renderFileRows(r.staged, 'staged')}
                            </div>
                          );
                        })()}

                        {r.changes.length > 0 && (() => {
                          const secKey = `${r.repo.path}:changes`;
                          const secCollapsed = !!collapsedSections[secKey];
                          return (
                            <div>
                              <div
                                class="section-label"
                                style={{ cursor: 'pointer' }}
                                onClick={() => toggleSection(secKey)}
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <ChevronIcon open={!secCollapsed} size={10} />
                                  {t(locale, 'workingChanges')} ({r.changes.length})
                                </span>
                                <div style={{ display: 'flex', gap: '2px' }} onClick={(e) => e.stopPropagation()}>
                                  <button
                                    class="tab-icon-btn"
                                    data-tip={t(locale, 'stageAll')}
                                    onClick={(e) => { e.stopPropagation(); void handleStage(r.repo.path, []); }}
                                  >
                                    <PlusIcon size={12} />
                                  </button>
                                  <button
                                    class="tab-icon-btn danger"
                                    data-tip={t(locale, 'discardAll')}
                                    onClick={(e) => { e.stopPropagation(); requestDiscard(r.repo.path, r.repo.name, []); }}
                                  >
                                    <UndoIcon size={12} />
                                  </button>
                                </div>
                              </div>
                              {!secCollapsed && renderFileRows(r.changes, 'changes')}
                            </div>
                          );
                        })()}

                        {totalCount === 0 && (
                          <div style={{ padding: '4px 12px 6px', color: 'var(--text-muted)', fontSize: '11.5px' }}>{t(locale, 'cleanRepo')}</div>
                        )}

                        {/* Stash Section */}
                        <div style={{ borderTop: '1px solid var(--border-subtle)', marginTop: '4px' }}>
                          <div
                            class="section-label"
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              const next = !stashOpen;
                              setOpenStashRepos((prev) => ({ ...prev, [r.repo.path]: next }));
                              if (next) void loadStashes(r.repo.path);
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <ChevronIcon open={stashOpen} size={10} />
                              Stash {stashList.length > 0 ? `(${stashList.length})` : ''}
                            </span>
                            {stashOpen && (
                              <button class="tab-icon-btn" data-tip="刷新 Stash" onClick={(e) => { e.stopPropagation(); void loadStashes(r.repo.path); }}>
                                <RefreshIcon size={10} />
                              </button>
                            )}
                          </div>
                          {stashOpen && (
                            <div style={{ padding: '0 8px 6px' }}>
                              <div style={{ display: 'flex', gap: '4px', marginBottom: '4px' }}>
                                <input
                                  class="sc-input"
                                  style={{ height: '24px', fontSize: '11px' }}
                                  value={stashMsgs[r.repo.path] || ''}
                                  onInput={(e) => setStashMsgs((prev) => ({ ...prev, [r.repo.path]: (e.target as HTMLInputElement).value }))}
                                  placeholder="储藏说明 (可选)"
                                />
                                <button
                                  class="btn-secondary"
                                  style={{ height: '24px', fontSize: '11px' }}
                                  disabled={isBusy}
                                  onClick={async () => {
                                    const res = await bridge.callTool<GitActionResult>('agy_git_stash_push', {
                                      repoPath: r.repo.path,
                                      message: stashMsgs[r.repo.path] || undefined,
                                    });
                                    if (!res.ok) onToast(res.message || res.stderr || 'Stash 失败', 'error');
                                    else {
                                      setStashMsgs((prev) => ({ ...prev, [r.repo.path]: '' }));
                                      await onRefresh();
                                      await loadStashes(r.repo.path);
                                      onFilesMutated();
                                      onToast('已储藏当前改动', 'success');
                                    }
                                  }}
                                >
                                  储藏
                                </button>
                              </div>
                              {stashList.length === 0 ? (
                                <div class="tree-empty-hint">暂无 Stash 记录</div>
                              ) : (
                                stashList.map((st) => (
                                  <div key={st.index} class="tree-row" style={{ paddingLeft: '6px', fontSize: '11px' }}>
                                    <span class="tree-row-label" data-tip={st.message}>
                                      <span class="kbd" style={{ marginRight: '4px' }}>@{st.index}</span>
                                      {st.message}
                                    </span>
                                    <span class="tree-row-actions">
                                      <button
                                        class="tab-icon-btn"
                                        data-tip="Apply"
                                        onClick={async () => {
                                          const res = await bridge.callTool<GitActionResult>('agy_git_stash_apply', { repoPath: r.repo.path, index: st.index });
                                          if (!res.ok) onToast(res.message || res.stderr || 'Stash 操作失败', 'error');
                                          else { await onRefresh(); onFilesMutated(); onToast('已应用 Stash', 'success'); }
                                        }}
                                      >
                                        <CheckIcon size={11} />
                                      </button>
                                      <button
                                        class="tab-icon-btn"
                                        data-tip="Pop"
                                        onClick={async () => {
                                          const res = await bridge.callTool<GitActionResult>('agy_git_stash_pop', { repoPath: r.repo.path, index: st.index });
                                          if (!res.ok) onToast(res.message || res.stderr || 'Stash 操作失败', 'error');
                                          else {
                                            await onRefresh();
                                            await loadStashes(r.repo.path);
                                            onFilesMutated();
                                            onToast('已弹出 Stash', 'success', {
                                              label: '打开时间机器',
                                              onClick: () => openReflogPanel(r.repo.path),
                                            });
                                          }
                                        }}
                                      >
                                        <ArrowUpIcon size={11} />
                                      </button>
                                      <button
                                        class="tab-icon-btn danger"
                                        data-tip="Drop"
                                        onClick={() =>
                                          onRequestConfirm({
                                            title: '确认丢弃 Stash',
                                            message: `确定永久删除 stash@{${st.index}} (${st.message}) 吗？`,
                                            confirmLabel: '确认删除',
                                            danger: true,
                                            onConfirm: async () => {
                                              const res = await bridge.callTool<GitActionResult>('agy_git_stash_drop', { repoPath: r.repo.path, index: st.index });
                                              if (!res.ok) onToast(res.message || res.stderr || 'Stash 操作失败', 'error');
                                              else { await loadStashes(r.repo.path); onToast('已删除 Stash', 'success'); }
                                            },
                                          })
                                        }
                                      >
                                        <TrashIcon size={11} />
                                      </button>
                                    </span>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>

                        {/* Commit History Section */}
                        <div style={{ borderTop: '1px solid var(--border-subtle)' }}>
                          <div
                            class="section-label"
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              const next = !historyOpen;
                              setOpenHistoryRepos((prev) => ({ ...prev, [r.repo.path]: next }));
                              if (next) void loadCommitHistory(r.repo.path);
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <ChevronIcon open={historyOpen} size={10} />
                              提交历史
                            </span>
                            {historyOpen && (
                              <button class="tab-icon-btn" data-tip="刷新历史" onClick={(e) => { e.stopPropagation(); void loadCommitHistory(r.repo.path); }}>
                                <RefreshIcon size={10} />
                              </button>
                            )}
                          </div>
                          {historyOpen && (
                            <div style={{ paddingBottom: '4px' }}>
                              <div style={{ padding: '2px 8px 4px', display: 'flex', gap: '4px' }}>
                                <input
                                  class="sc-input"
                                  style={{ height: '22px', fontSize: '11px' }}
                                  value={commitFilterByRepo[r.repo.path] || ''}
                                  onInput={(e) => {
                                    const val = (e.target as HTMLInputElement).value;
                                    setCommitFilterByRepo((prev) => ({ ...prev, [r.repo.path]: val }));
                                    if (!val.trim()) void loadCommitHistory(r.repo.path, '');
                                  }}
                                  onKeyDown={(e) => {
                                    if (isImeComposing(e)) return;
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void loadCommitHistory(r.repo.path, commitFilterByRepo[r.repo.path] || '');
                                    }
                                  }}
                                  placeholder="过滤提交 (Enter 全量搜索)..."
                                />
                                {commitList.length >= 2 && (
                                  <button
                                    type="button"
                                    class="btn-secondary"
                                    style={{ height: '22px', fontSize: '10.5px', padding: '0 6px', whiteSpace: 'nowrap' }}
                                    data-tip="将最近连续 N 条本地提交合并为 1 条 (Squash)"
                                    onClick={() =>
                                      setSquashModal({
                                        repoPath: r.repo.path,
                                        repoName: r.repo.name,
                                        count: Math.min(2, commitList.length),
                                        message: commitList[0]?.subject || '',
                                      })
                                    }
                                  >
                                    合并提交
                                  </button>
                                )}
                              </div>
                              {(() => {
                                const q = (commitFilterByRepo[r.repo.path] || '').trim().toLowerCase();
                                const visibleCommits = q
                                  ? commitList.filter((c) =>
                                      c.subject.toLowerCase().includes(q) ||
                                      c.author.toLowerCase().includes(q) ||
                                      c.shortHash.toLowerCase().includes(q))
                                  : commitList;
                                if (visibleCommits.length === 0) {
                                  return <div class="tree-empty-hint" style={{ paddingLeft: '12px' }}>无匹配提交记录</div>;
                                }
                                const graphColors = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];
                                const lanes: Array<string | null> = [];
                                return visibleCommits.map((c) => {
                                  const cKey = `${r.repo.path}:${c.hash}`;
                                  const cFiles = expandedCommitFiles[cKey];
                                  let lane = lanes.indexOf(c.hash);
                                  if (lane === -1) {
                                    lane = lanes.indexOf(null);
                                    if (lane === -1) { lane = lanes.length; lanes.push(c.hash); }
                                    else lanes[lane] = c.hash;
                                  }
                                  const parents = c.parents || [];
                                  const activeCountBefore = Math.max(lane + 1, lanes.length);
                                  const color = graphColors[lane % graphColors.length];
                                  lanes[lane] = parents[0] || null;
                                  for (let pi = 1; pi < parents.length; pi++) {
                                    if (!lanes.includes(parents[pi])) {
                                      const free = lanes.indexOf(null);
                                      if (free !== -1) lanes[free] = parents[pi];
                                      else if (lanes.length < 4) lanes.push(parents[pi]);
                                    }
                                  }
                                  const svgW = Math.min(48, Math.max(18, Math.max(activeCountBefore, lane + 1) * 10 + 8));
                                  const cx = 6 + lane * 10;
                                  return (
                                    <div key={c.hash}>
                                      <div
                                        class="tree-row"
                                        style={{ paddingLeft: '4px', fontSize: '11px' }}
                                        onClick={() => void toggleCommitFiles(r.repo.path, c.hash)}
                                        onContextMenu={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 210));
                                          const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 210));
                                          setCommitCtxMenu({ x, y, repoPath: r.repo.path, commit: c });
                                        }}
                                      >
                                        <svg class="git-graph-svg" width={svgW} height={24} viewBox={`0 0 ${svgW} 24`} aria-hidden="true">
                                          <line x1={cx} y1={0} x2={cx} y2={24} stroke={color} stroke-width="1.4" opacity="0.65" />
                                          {parents.length > 1 && (
                                            <line x1={cx} y1={12} x2={Math.min(svgW - 4, cx + 10)} y2={24} stroke={graphColors[(lane + 1) % graphColors.length]} stroke-width="1.2" opacity="0.75" />
                                          )}
                                          <circle cx={cx} cy={12} r="3" fill={color} />
                                        </svg>
                                        <ChevronIcon open={Boolean(cFiles)} size={10} />
                                        <span class="kbd" style={{ fontSize: '9.5px', padding: '0 4px' }}>{c.shortHash}</span>
                                        <span class="tree-row-label" data-tip={`${c.subject}\n${c.author} · ${c.date}`}>
                                          {c.subject}
                                        </span>
                                      </div>
                                      {cFiles &&
                                        cFiles.map((cf) => {
                                          const cfBase = cf.relPath.split('/').pop() || cf.relPath;
                                          const cfDir = cf.relPath.includes('/')
                                            ? cf.relPath.slice(0, cf.relPath.lastIndexOf('/'))
                                            : '';
                                          return (
                                            <div
                                              key={`${c.hash}:${cf.relPath}`}
                                              class="tree-row"
                                              style={{ paddingLeft: '24px', fontSize: '11px' }}
                                              onClick={() =>
                                                onOpenCommitDiff?.(r.repo.path, c.hash, cf.relPath, r.repo.color, {
                                                  preview: true,
                                                })
                                              }
                                              onDblClick={() =>
                                                onOpenCommitDiff?.(r.repo.path, c.hash, cf.relPath, r.repo.color, {
                                                  preview: false,
                                                })
                                              }
                                            >
                                              <FileIcon name={cfBase} />
                                              <span class="tree-row-label file-label-pair" data-tip={cf.relPath}>
                                                <span class="file-label-name">{cfBase}</span>
                                                {cfDir && <span class="file-label-path">{cfDir}</span>}
                                              </span>
                                              <span class={`git-badge ${cf.status}`}>{cf.status}</span>
                                            </div>
                                          );
                                        })}
                                    </div>
                                  );
                                });
                              })()}
                            </div>
                          )}
                        </div>

                        {/* Tags Section (Batch 7B F-08) */}
                        <div style={{ borderTop: '1px solid var(--border-subtle)' }}>
                          <div
                            class="section-label"
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              const next = !openTagsRepos[r.repo.path];
                              setOpenTagsRepos((prev) => ({ ...prev, [r.repo.path]: next }));
                              if (next) void loadTags(r.repo.path);
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <ChevronIcon open={!!openTagsRepos[r.repo.path]} size={10} />
                              标签 (Tags) {(tagsByRepo[r.repo.path]?.length || 0) > 0 ? `(${tagsByRepo[r.repo.path].length})` : ''}
                            </span>
                            {openTagsRepos[r.repo.path] && (
                              <button class="tab-icon-btn" data-tip="刷新标签" onClick={(e) => { e.stopPropagation(); void loadTags(r.repo.path); }}>
                                <RefreshIcon size={10} />
                              </button>
                            )}
                          </div>
                          {openTagsRepos[r.repo.path] && (
                            <div style={{ paddingBottom: '4px' }}>
                              {(tagsByRepo[r.repo.path] || []).length === 0 ? (
                                <div class="tree-empty-hint" style={{ paddingLeft: '12px' }}>暂无标签</div>
                              ) : (
                                (tagsByRepo[r.repo.path] || []).map((tg) => (
                                  <div key={tg.name} class="tree-row" style={{ paddingLeft: '12px', fontSize: '11px' }}>
                                    <span class="kbd" style={{ fontSize: '9.5px', padding: '0 4px' }}>{tg.shortHash}</span>
                                    <span class="tree-row-label" data-tip={`${tg.name}${tg.subject ? ` — ${tg.subject}` : ''}${tg.date ? `\n${tg.date}` : ''}`}>
                                      {tg.name}
                                    </span>
                                    <span class="tree-row-actions">
                                      <button
                                        class="tab-icon-btn"
                                        data-tip={`检出标签 ${tg.name}`}
                                        onClick={() => void handleCheckout(r.repo.path, tg.name, false)}
                                      >
                                        <GitBranchIcon size={11} />
                                      </button>
                                      <button
                                        class="tab-icon-btn danger"
                                        data-tip={`删除标签 ${tg.name}`}
                                        onClick={() =>
                                          onRequestConfirm({
                                            title: '确认删除本地标签',
                                            message: `确定删除本地标签 "${tg.name}" 吗？`,
                                            confirmLabel: '确认删除',
                                            danger: true,
                                            onConfirm: async () => {
                                              const res = await bridge.callTool<GitActionResult>('agy_git_delete_tag', {
                                                repoPath: r.repo.path,
                                                tagName: tg.name,
                                              });
                                              if (!res.ok) onToast(res.message || res.stderr || '删除标签失败', 'error');
                                              else {
                                                await loadTags(r.repo.path);
                                                onToast(`已删除标签 ${tg.name}`, 'success');
                                              }
                                            },
                                          })
                                        }
                                      >
                                        <TrashIcon size={11} />
                                      </button>
                                    </span>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>

                        {/* Lightweight Reflog Time Machine (Batch 11) */}
                        <div style={{ borderTop: '1px solid var(--border-subtle)' }}>
                          <div
                            class="section-label"
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              const next = !openWorktreeRepos[r.repo.path];
                              setOpenWorktreeRepos((prev) => ({ ...prev, [r.repo.path]: next }));
                              if (next) void loadWorktrees(r.repo.path);
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <ChevronIcon open={!!openWorktreeRepos[r.repo.path]} size={10} />
                              {locale === 'zh-CN' ? '工作树 (WORKTREES)' : 'WORKTREES'} {(worktreesByRepo[r.repo.path]?.length || 0) > 0 ? `(${worktreesByRepo[r.repo.path].length})` : ''}
                            </span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                              <button
                                class="tab-icon-btn"
                                data-tip={locale === 'zh-CN' ? '新建并行 Worktree' : 'Add Worktree'}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const cleanRepo = r.repo.path.replace(/[\\/]+$/, '');
                                  setAddWorktreeModal({
                                    repoPath: r.repo.path,
                                    repoName: r.repo.name,
                                    targetDir: `${cleanRepo}-wt`,
                                    branch: `${r.repo.branch}-wt`,
                                    createBranch: true,
                                    openProject: true,
                                  });
                                }}
                              >
                                <PlusIcon size={10} />
                              </button>
                              {openWorktreeRepos[r.repo.path] && (
                                <button class="tab-icon-btn" data-tip="刷新 Worktrees" onClick={(e) => { e.stopPropagation(); void loadWorktrees(r.repo.path); }}>
                                  <RefreshIcon size={10} />
                                </button>
                              )}
                            </div>
                          </div>
                          {openWorktreeRepos[r.repo.path] && (
                            <div class="reflog-list">
                              {(worktreesByRepo[r.repo.path] || []).length === 0 ? (
                                <div class="tree-empty-hint" style={{ paddingLeft: '12px' }}>暂无 Worktree 信息</div>
                              ) : (
                                (worktreesByRepo[r.repo.path] || []).map((wt) => (
                                  <div key={wt.path} class="wt-row">
                                    <div class="wt-row-top">
                                      <span class="kbd" style={{ fontSize: '9.5px' }}>{wt.branch}</span>
                                      {wt.isMain && <span class="wt-main-tag">MAIN</span>}
                                      <span class="reflog-hash kbd">{wt.head}</span>
                                      <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: '3px' }}>
                                        {!wt.isMain && onOpenWorktreeAsProject && (
                                          <button
                                            class="reflog-btn"
                                            data-tip="将该 Worktree 作为项目标签打开"
                                            onClick={() => onOpenWorktreeAsProject(wt.path)}
                                          >
                                            打开
                                          </button>
                                        )}
                                        {!wt.isMain && (
                                          <button
                                            class="reflog-btn danger"
                                            data-tip="移除此附加 Worktree"
                                            onClick={() =>
                                              onRequestConfirm({
                                                title: '确认移除 Worktree',
                                                message: `确定移除 Worktree "${wt.path}" (分支: ${wt.branch}) 吗？`,
                                                confirmLabel: '移除',
                                                danger: true,
                                                onConfirm: async () => {
                                                  try {
                                                    const res = await bridge.callTool<GitActionResult>('agy_git_worktree_remove', {
                                                      repoPath: r.repo.path,
                                                      worktreePath: wt.path,
                                                      force: false,
                                                    });
                                                    if (!res.ok) throw new Error(res.message || res.stderr || '移除失败');
                                                    onToast(`已移除 Worktree ${wt.branch}`, 'success');
                                                    void loadWorktrees(r.repo.path);
                                                  } catch (err) {
                                                    onToast(err instanceof Error ? err.message : String(err), 'error');
                                                  }
                                                },
                                              })
                                            }
                                          >
                                            移除
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                    <div class="wt-row-path" title={wt.path}>{wt.path}</div>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>

                        <div style={{ borderTop: '1px solid var(--border-subtle)' }}>
                          <div
                            class="section-label"
                            style={{ cursor: 'pointer' }}
                            onClick={() => {
                              const next = !openReflogRepos[r.repo.path];
                              setOpenReflogRepos((prev) => ({ ...prev, [r.repo.path]: next }));
                              if (next) void loadReflog(r.repo.path);
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <ChevronIcon open={!!openReflogRepos[r.repo.path]} size={10} />
                              时间机器 (REFLOG) {(reflogByRepo[r.repo.path]?.length || 0) > 0 ? `(${reflogByRepo[r.repo.path].length})` : ''}
                            </span>
                            {openReflogRepos[r.repo.path] && (
                              <button class="tab-icon-btn" data-tip="刷新 Reflog" onClick={(e) => { e.stopPropagation(); void loadReflog(r.repo.path); }}>
                                <RefreshIcon size={10} />
                              </button>
                            )}
                          </div>
                          {openReflogRepos[r.repo.path] && (
                            <div class="reflog-list">
                              {(reflogByRepo[r.repo.path] || []).length === 0 ? (
                                <div class="tree-empty-hint" style={{ paddingLeft: '12px' }}>暂无 Reflog 记录</div>
                              ) : (
                                (reflogByRepo[r.repo.path] || []).map((entry) => (
                                  <div key={`${entry.selector}:${entry.hash}`} class="reflog-row">
                                    <div class="reflog-row-top">
                                      <span class="kbd reflog-selector">{entry.selector}</span>
                                      <span class="kbd reflog-hash">{entry.shortHash}</span>
                                      <span class="reflog-action-tag">{entry.action}</span>
                                      <span class="reflog-time">{entry.relativeTime}</span>
                                    </div>
                                    <div class="reflog-row-subject" data-tip={entry.subject}>{entry.subject}</div>
                                    <div class="reflog-row-actions">
                                      <button
                                        class="reflog-btn"
                                        disabled={isBusy}
                                        data-tip={`git reset --soft ${entry.shortHash}（保留更改在暂存区）`}
                                        onClick={() => void executeReflogReset(r.repo.path, entry, 'soft')}
                                      >
                                        Soft
                                      </button>
                                      <button
                                        class="reflog-btn"
                                        disabled={isBusy}
                                        data-tip={`git reset --mixed ${entry.shortHash}（保留更改在工作区）`}
                                        onClick={() =>
                                          onRequestConfirm({
                                            title: `确认 Mixed Reset 到 ${entry.shortHash}`,
                                            message: `确定将仓库 "${r.repo.name}" 重置到 ${entry.shortHash} (${entry.selector}) 吗？暂存区会被重置，但工作区文件改动会保留。`,
                                            confirmLabel: '确认 Mixed Reset',
                                            onConfirm: () => executeReflogReset(r.repo.path, entry, 'mixed'),
                                          })
                                        }
                                      >
                                        Mixed
                                      </button>
                                      <button
                                        class="reflog-btn danger"
                                        disabled={isBusy}
                                        data-tip={`git reset --hard ${entry.shortHash}（丢弃工作区与暂存区全部未提交改动）`}
                                        onClick={() =>
                                          onRequestConfirm({
                                            title: `确认 Hard Reset 到 ${entry.shortHash}`,
                                            message: `危险操作：确定将仓库 "${r.repo.name}" 强制回滚到 ${entry.shortHash} (${entry.selector}) 吗？所有未提交的工作区和暂存区改动都将丢失！`,
                                            confirmLabel: '确认 Hard Reset',
                                            danger: true,
                                            onConfirm: () => executeReflogReset(r.repo.path, entry, 'hard'),
                                          })
                                        }
                                      >
                                        Hard
                                      </button>
                                      <button
                                        class="reflog-btn"
                                        data-tip={`复制完整 Hash (${entry.hash})`}
                                        onClick={() => copyText(entry.hash, '完整 Hash')}
                                      >
                                        复制 Hash
                                      </button>
                                    </div>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </>
                )}
              </section>
            );
          })
        )}
      </div>

      {/* Portaled Source Control Context Menu */}
      {ctxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="context-menu" style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }} onClick={(e) => e.stopPropagation()}>
            <button
              class="context-menu-item"
              onClick={() => {
                const { file, section } = ctxMenu;
                setCtxMenu(null);
                onOpenDiff(file, section === 'staged' ? 'staged' : section === 'branch' ? 'branch' : 'working', section === 'branch' ? compareRef : undefined, { preview: false });
              }}
            >
              打开 Diff 对比
            </button>
            {onOpenSource && (
              <button
                class="context-menu-item"
                onClick={() => {
                  const { file } = ctxMenu;
                  setCtxMenu(null);
                  onOpenSource(file.absPath, file.repoPath, file.repoColor);
                }}
              >
                打开源文件
              </button>
            )}
            <div class="context-menu-sep" />
            {ctxMenu.section === 'changes' && (
              <>
                <button class="context-menu-item" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); void handleStage(f.repoPath, [f.relPath]); }}>暂存更改 (Stage)</button>
                <button class="context-menu-item danger" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); requestDiscard(f.repoPath, f.repoName, [f.relPath]); }}>放弃更改 (Discard)</button>
                <button class="context-menu-item" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); void handleGitignore(f.repoPath, f.relPath); }}>添加到 .gitignore</button>
              </>
            )}
            {ctxMenu.section === 'staged' && (
              <button class="context-menu-item" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); void handleUnstage(f.repoPath, [f.relPath]); }}>取消暂存 (Unstage)</button>
            )}
            <div class="context-menu-sep" />
            {onRevealInTree && (
              <button class="context-menu-item" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); onRevealInTree(f.absPath); }}>在文件树中定位</button>
            )}
            <button
              class="context-menu-item"
              onClick={() => {
                const f = ctxMenu.file;
                setCtxMenu(null);
                void bridge.callTool('agy_fs_reveal_in_os', { absPath: f.absPath }).catch((e) => onToast(String(e), 'error'));
              }}
            >
              在 Finder 中显示
            </button>
            <button class="context-menu-item" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); copyText(f.absPath, '绝对路径'); }}>复制绝对路径</button>
            <button class="context-menu-item" onClick={() => { const f = ctxMenu.file; setCtxMenu(null); copyText(f.relPath, '相对路径'); }}>复制相对路径</button>
          </div>,
          document.body,
        )}

      {/* Branch Switcher Modal */}
      {branchModalRepo &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setBranchModalRepo(null)}>
            <div class="modal-box" onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>{t(locale, 'branchSwitch')}</span>
                <button class="icon-btn" data-tip={t(locale, 'close')} onClick={() => setBranchModalRepo(null)}><XIcon size={13} /></button>
              </div>
              <div class="modal-body">
                <form
                  style={{ display: 'flex', gap: '6px' }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (newBranchName.trim()) void handleCheckout(branchModalRepo, newBranchName.trim(), true);
                  }}
                >
                  <input class="sc-input" value={newBranchName} onInput={(e) => setNewBranchName((e.target as HTMLInputElement).value)} placeholder={t(locale, 'newBranchPlaceholder')} />
                  <button class="btn-primary" type="submit" disabled={!newBranchName.trim()}><PlusIcon size={12} /><span>创建</span></button>
                </form>
                <input
                  class="sc-input"
                  autoFocus
                  value={branchFilter}
                  onInput={(e) => setBranchFilter((e.target as HTMLInputElement).value)}
                  placeholder="搜索分支..."
                />
                <div style={{ maxHeight: '300px', overflowY: 'auto' }}>
                  {branches
                    .filter((b) => !branchFilter.trim() || b.name.toLowerCase().includes(branchFilter.trim().toLowerCase()))
                    .map((b) => (
                    <div
                      key={b.name}
                      class={`tree-row ${b.current ? 'selected' : ''}`}
                      style={{ padding: '0 8px', height: '28px' }}
                      onClick={() => void handleCheckout(branchModalRepo, b.name, false)}
                    >
                      <GitBranchIcon size={12} />
                      <span class="tree-row-label">
                        {b.name} {b.current ? '✓' : ''}
                        {b.isRemote && <span class="kbd" style={{ marginLeft: '6px' }}>远程</span>}
                        {b.subject && <span class="tree-row-sub">{b.subject}</span>}
                      </span>
                      {!b.current && !b.isRemote && (
                        <button
                          class="tab-icon-btn danger"
                          data-tip={`${t(locale, 'delete')}分支 ${b.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            requestDeleteBranch(branchModalRepo, b.name);
                          }}
                        >
                          <TrashIcon size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Batch Checkout Modal */}
      {batchCheckoutOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setBatchCheckoutOpen(false)}>
            <div class="modal-box" onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>{t(locale, 'batchCheckout')}</span>
                <button class="icon-btn" data-tip={t(locale, 'close')} onClick={() => setBatchCheckoutOpen(false)}><XIcon size={13} /></button>
              </div>
              <div class="modal-body">
                <input class="sc-input" autoFocus value={batchBranchName} onInput={(e) => setBatchBranchName((e.target as HTMLInputElement).value)} placeholder="feat/my-branch" />
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <input type="checkbox" checked={batchCreateBranch} onChange={(e) => setBatchCreateBranch((e.target as HTMLInputElement).checked)} />
                  <span>分支不存在时自动创建 (git checkout -b)</span>
                </label>
              </div>
              <div class="modal-footer">
                <button class="btn-secondary" onClick={() => setBatchCheckoutOpen(false)}>{t(locale, 'cancel')}</button>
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
          </div>,
          document.body,
        )}

      {/* Pre-Commit Hygiene Guard Modal */}
      {pendingHygiene &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setPendingHygiene(null)}>
            <div class="modal-box" onClick={(e) => e.stopPropagation()}>
              <div class="modal-header" style={{ color: 'var(--warning)' }}>
                <span>{t(locale, 'hygieneTitle')}</span>
                <button class="icon-btn" data-tip={t(locale, 'close')} onClick={() => setPendingHygiene(null)}><XIcon size={13} /></button>
              </div>
              <div class="modal-body">
                <p style={{ color: 'var(--text-secondary)' }}>{t(locale, 'hygieneDesc')}</p>
                {pendingHygiene.issues.map((issue, idx) => (
                  <div key={idx} style={{ padding: '7px 9px', borderRadius: '7px', background: issue.severity === 'error' ? 'var(--danger-bg)' : 'var(--warning-bg)', fontSize: '12px' }}>
                    <div style={{ fontWeight: 600 }}>
                      {issue.severity === 'error' ? '[高危]' : '[提示]'} {issue.file}{issue.line ? `:${issue.line}` : ''} — {issue.message}
                    </div>
                    {issue.snippet && <code style={{ fontSize: '11px', opacity: 0.85, fontFamily: 'var(--font-mono)' }}>{issue.snippet}</code>}
                  </div>
                ))}
              </div>
              <div class="modal-footer">
                <button class="btn-secondary" onClick={() => setPendingHygiene(null)}>{t(locale, 'cancel')}</button>
                <button
                  class="btn-danger-solid"
                  onClick={() => {
                    const p = pendingHygiene;
                    setPendingHygiene(null);
                    void executeCommit(p.repoPath, p.message, { amend: p.amend, pushAfter: p.pushAfter, skipHygiene: true });
                  }}
                >
                  {t(locale, 'hygieneCommitAnyway')}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Commit History Right-Click Menu */}
      {commitCtxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${commitCtxMenu.x}px`, top: `${commitCtxMenu.y}px`, minWidth: '195px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              class="context-menu-item"
              onClick={() => {
                const sha = commitCtxMenu.commit.hash;
                setCommitCtxMenu(null);
                copyText(sha, '完整 SHA');
              }}
            >
              复制完整 SHA ({commitCtxMenu.commit.shortHash})
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                const { repoPath: rp, commit } = commitCtxMenu;
                setCommitCtxMenu(null);
                setCommitBranchName(`branch-${commit.shortHash}`);
                setCreateBranchCommit({ repoPath: rp, hash: commit.hash, shortHash: commit.shortHash });
              }}
            >
              从此提交创建分支...
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                const { repoPath: rp, commit } = commitCtxMenu;
                setCommitCtxMenu(null);
                setTagName('');
                setTagMessage('');
                setCreateTagCommit({ repoPath: rp, hash: commit.hash, shortHash: commit.shortHash });
              }}
            >
              创建标签 (Tag)...
            </button>
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                const { repoPath: rp, commit } = commitCtxMenu;
                setCommitCtxMenu(null);
                onRequestConfirm({
                  title: `确认 Cherry-pick ${commit.shortHash}`,
                  message: `确定将提交 "${commit.subject}" (${commit.shortHash}) Cherry-pick 到当前分支吗？`,
                  confirmLabel: '确认 Cherry-pick',
                  onConfirm: async () => {
                    setBusyRepo(rp);
                    try {
                      const res = await bridge.callTool<GitActionResult>('agy_git_cherry_pick', {
                        repoPath: rp,
                        commitHash: commit.hash,
                      });
                      if (!res.ok) throw new Error(res.message || res.stderr || 'Cherry-pick 失败');
                      await onRefresh();
                      onFilesMutated();
                      if (openHistoryRepos[rp]) void loadCommitHistory(rp);
                      onToast(`已 Cherry-pick ${commit.shortHash}`, 'success');
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : String(err), 'error');
                    } finally {
                      setBusyRepo(null);
                    }
                  },
                });
              }}
            >
              Cherry-pick 到当前分支
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                const { repoPath: rp, commit } = commitCtxMenu;
                setCommitCtxMenu(null);
                setRewordModal({ repoPath: rp, message: commit.subject });
              }}
            >
              ✎ 修改最新提交说明 (Reword HEAD)
            </button>
            <button
              class="context-menu-item danger"
              onClick={() => {
                const { repoPath: rp, commit } = commitCtxMenu;
                setCommitCtxMenu(null);
                onRequestConfirm({
                  title: `确认 Revert ${commit.shortHash}`,
                  message: `确定创建一条反向提交以撤销 "${commit.subject}" (${commit.shortHash}) 吗？`,
                  confirmLabel: '确认 Revert',
                  danger: true,
                  onConfirm: async () => {
                    setBusyRepo(rp);
                    try {
                      const res = await bridge.callTool<GitActionResult>('agy_git_revert_commit', {
                        repoPath: rp,
                        commitHash: commit.hash,
                      });
                      if (!res.ok) throw new Error(res.message || res.stderr || 'Revert 失败');
                      await onRefresh();
                      onFilesMutated();
                      if (openHistoryRepos[rp]) void loadCommitHistory(rp);
                      onToast(`已 Revert ${commit.shortHash}`, 'success');
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : String(err), 'error');
                    } finally {
                      setBusyRepo(null);
                    }
                  },
                });
              }}
            >
              Revert 此提交
            </button>
          </div>,
          document.body,
        )}

      {/* Add Worktree Modal */}
      {addWorktreeModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setAddWorktreeModal(null)}>
            <div class="modal-box" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>新建 Git Worktree · {addWorktreeModal.repoName}</span>
                <button class="icon-btn" onClick={() => setAddWorktreeModal(null)}><XIcon size={12} /></button>
              </div>
              <div class="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <label style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>目标目录路径</label>
                <input
                  class="sc-input"
                  value={addWorktreeModal.targetDir}
                  onInput={(e) => setAddWorktreeModal((m) => (m ? { ...m, targetDir: (e.target as HTMLInputElement).value } : null))}
                />
                <label style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>分支名</label>
                <input
                  class="sc-input"
                  value={addWorktreeModal.branch}
                  onInput={(e) => setAddWorktreeModal((m) => (m ? { ...m, branch: (e.target as HTMLInputElement).value } : null))}
                />
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                  <input
                    type="checkbox"
                    checked={addWorktreeModal.createBranch}
                    onChange={(e) => setAddWorktreeModal((m) => (m ? { ...m, createBranch: (e.target as HTMLInputElement).checked } : null))}
                  />
                  <span>同时创建新分支 (-b)</span>
                </label>
                {onOpenWorktreeAsProject && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                    <input
                      type="checkbox"
                      checked={addWorktreeModal.openProject}
                      onChange={(e) => setAddWorktreeModal((m) => (m ? { ...m, openProject: (e.target as HTMLInputElement).checked } : null))}
                    />
                    <span>创建后直接作为新项目标签打开</span>
                  </label>
                )}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '4px' }}>
                  <button class="btn-secondary" onClick={() => setAddWorktreeModal(null)}>取消</button>
                  <button
                    class="btn-primary"
                    disabled={!addWorktreeModal.targetDir.trim() || !addWorktreeModal.branch.trim()}
                    onClick={async () => {
                      const req = addWorktreeModal;
                      setAddWorktreeModal(null);
                      try {
                        const res = await bridge.callTool<GitActionResult & { worktreePath?: string }>('agy_git_worktree_add', {
                          repoPath: req.repoPath,
                          targetDir: req.targetDir.trim(),
                          branch: req.branch.trim(),
                          createBranch: req.createBranch,
                        });
                        if (!res.ok) throw new Error(res.message || res.stderr || '创建 Worktree 失败');
                        onToast(`已创建 Worktree (${req.branch})`, 'success');
                        setOpenWorktreeRepos((p) => ({ ...p, [req.repoPath]: true }));
                        void loadWorktrees(req.repoPath);
                        if (req.openProject && res.worktreePath && onOpenWorktreeAsProject) {
                          onOpenWorktreeAsProject(res.worktreePath);
                        }
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : String(err), 'error');
                      }
                    }}
                  >
                    创建 Worktree
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Squash Recent Local Commits Modal */}
      {squashModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setSquashModal(null)}>
            <div class="modal-box" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>合并最近提交 (Squash) · {squashModal.repoName}</span>
                <button class="icon-btn" onClick={() => setSquashModal(null)}><XIcon size={12} /></button>
              </div>
              <div class="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <label style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>合并最近提交数量（2–20）</label>
                <input
                  type="number"
                  class="sc-input"
                  min={2}
                  max={20}
                  value={squashModal.count}
                  onInput={(e) => setSquashModal((m) => (m ? { ...m, count: Math.max(2, Math.min(20, Number((e.target as HTMLInputElement).value) || 2)) } : null))}
                />
                <label style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>合并后的新提交说明</label>
                <textarea
                  class="commit-textarea"
                  rows={3}
                  value={squashModal.message}
                  onInput={(e) => setSquashModal((m) => (m ? { ...m, message: (e.target as HTMLTextAreaElement).value } : null))}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
                  <button class="btn-secondary" onClick={() => setSquashModal(null)}>取消</button>
                  <button
                    class="btn-primary"
                    disabled={!squashModal.message.trim()}
                    onClick={async () => {
                      const req = squashModal;
                      setSquashModal(null);
                      try {
                        const res = await bridge.callTool<GitActionResult & { previousHead?: string }>('agy_git_squash', {
                          repoPath: req.repoPath,
                          count: req.count,
                          message: req.message.trim(),
                        });
                        if (!res.ok) throw new Error(res.message || res.stderr || 'Squash 失败');
                        await onRefresh();
                        if (openHistoryRepos[req.repoPath]) void loadCommitHistory(req.repoPath);
                        onToast(`已将最近 ${req.count} 条提交合并为 ${res.commitHash || '新提交'}`, 'success', res.previousHead ? {
                          label: '撤销合并',
                          onClick: () => {
                            void bridge.callTool('agy_git_reset_ref', { repoPath: req.repoPath, targetRef: res.previousHead, mode: 'soft' }).then(() => {
                              void onRefresh();
                              if (openHistoryRepos[req.repoPath]) void loadCommitHistory(req.repoPath);
                              onToast('已恢复合并前的提交历史', 'info');
                            });
                          },
                        } : undefined);
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : String(err), 'error');
                      }
                    }}
                  >
                    确认合并
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Reword HEAD Commit Modal */}
      {rewordModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setRewordModal(null)}>
            <div class="modal-box" style={{ maxWidth: '400px' }} onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>修改最近一次提交说明 (Reword)</span>
                <button class="icon-btn" onClick={() => setRewordModal(null)}><XIcon size={12} /></button>
              </div>
              <div class="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <textarea
                  class="commit-textarea"
                  rows={3}
                  autoFocus
                  value={rewordModal.message}
                  onInput={(e) => setRewordModal((m) => (m ? { ...m, message: (e.target as HTMLTextAreaElement).value } : null))}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
                  <button class="btn-secondary" onClick={() => setRewordModal(null)}>取消</button>
                  <button
                    class="btn-primary"
                    disabled={!rewordModal.message.trim()}
                    onClick={async () => {
                      const req = rewordModal;
                      setRewordModal(null);
                      try {
                        const res = await bridge.callTool<GitActionResult>('agy_git_reword', {
                          repoPath: req.repoPath,
                          message: req.message.trim(),
                        });
                        if (!res.ok) throw new Error(res.message || res.stderr || 'Reword 失败');
                        await onRefresh();
                        if (openHistoryRepos[req.repoPath]) void loadCommitHistory(req.repoPath);
                        onToast(`已修改最近提交说明 (${res.commitHash || ''})`, 'success');
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : String(err), 'error');
                      }
                    }}
                  >
                    保存新说明
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Create Branch From Commit Modal */}
      {createBranchCommit &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setCreateBranchCommit(null)}>
            <div class="modal-box" style={{ maxWidth: '380px' }} onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>从提交 {createBranchCommit.shortHash} 创建分支</span>
                <button class="icon-btn" onClick={() => setCreateBranchCommit(null)}><XIcon size={13} /></button>
              </div>
              <form
                class="modal-body"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const bName = commitBranchName.trim();
                  if (!bName) return;
                  const target = createBranchCommit;
                  setCreateBranchCommit(null);
                  setBusyRepo(target.repoPath);
                  try {
                    const res = await bridge.callTool<GitActionResult>('agy_git_checkout', {
                      repoPath: target.repoPath,
                      branch: bName,
                      create: true,
                      startPoint: target.hash,
                    });
                    if (!res.ok) throw new Error(res.message || res.stderr || '创建分支失败');
                    await onRefresh();
                    onFilesMutated();
                    onToast(`已从 ${target.shortHash} 创建并切换到 ${bName}`, 'success');
                  } catch (err) {
                    onToast(err instanceof Error ? err.message : String(err), 'error');
                  } finally {
                    setBusyRepo(null);
                  }
                }}
              >
                <input
                  class="sc-input"
                  autoFocus
                  value={commitBranchName}
                  onInput={(e) => setCommitBranchName((e.target as HTMLInputElement).value)}
                  placeholder="feat/new-branch"
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
                  <button type="button" class="btn-secondary" onClick={() => setCreateBranchCommit(null)}>{t(locale, 'cancel')}</button>
                  <button type="submit" class="btn-primary" disabled={!commitBranchName.trim()}>创建并切换</button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {/* Create Tag From Commit Modal */}
      {createTagCommit &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="modal-backdrop" onClick={() => setCreateTagCommit(null)}>
            <div class="modal-box" style={{ maxWidth: '380px' }} onClick={(e) => e.stopPropagation()}>
              <div class="modal-header">
                <span>为提交 {createTagCommit.shortHash} 创建标签</span>
                <button class="icon-btn" onClick={() => setCreateTagCommit(null)}><XIcon size={13} /></button>
              </div>
              <form
                class="modal-body"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const name = tagName.trim();
                  if (!name) return;
                  const target = createTagCommit;
                  const msg = tagMessage.trim() || undefined;
                  setCreateTagCommit(null);
                  setBusyRepo(target.repoPath);
                  try {
                    const res = await bridge.callTool<GitActionResult>('agy_git_create_tag', {
                      repoPath: target.repoPath,
                      tagName: name,
                      targetRef: target.hash,
                      message: msg,
                    });
                    if (!res.ok) throw new Error(res.message || res.stderr || '创建标签失败');
                    if (openTagsRepos[target.repoPath]) void loadTags(target.repoPath);
                    onToast(`已创建标签 ${name}`, 'success');
                  } catch (err) {
                    onToast(err instanceof Error ? err.message : String(err), 'error');
                  } finally {
                    setBusyRepo(null);
                  }
                }}
              >
                <input
                  class="sc-input"
                  autoFocus
                  value={tagName}
                  onInput={(e) => setTagName((e.target as HTMLInputElement).value)}
                  placeholder="v1.0.0"
                />
                <input
                  class="sc-input"
                  style={{ marginTop: '6px' }}
                  value={tagMessage}
                  onInput={(e) => setTagMessage((e.target as HTMLInputElement).value)}
                  placeholder="标签说明（可选，留空创建轻量标签）"
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
                  <button type="button" class="btn-secondary" onClick={() => setCreateTagCommit(null)}>{t(locale, 'cancel')}</button>
                  <button type="submit" class="btn-primary" disabled={!tagName.trim()}>创建标签</button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
