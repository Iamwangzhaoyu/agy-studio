import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type {
  AgentActivityItem,
  DiffHunk,
  DiffResult,
  FileReadResult,
  GitActionResult,
  Locale,
  ProjectSnapshot,
} from '@shared/types';
import { bridge, isImeComposing } from '../api';
import { ChevronIcon, RefreshIcon, SparklesIcon } from './Icons';

export type MultiBufferMode = 'last-turn' | 'all-ai' | 'working';

/** Format a raw unified diff hunk header into a concise human-readable title */
export function formatReadableHunkTitle(hunk: Pick<DiffHunk, 'header' | 'newStart' | 'lines'>): string {
  let added = 0;
  let deleted = 0;
  for (const ln of hunk.lines || []) {
    if (ln.startsWith('+') && !ln.startsWith('+++')) added++;
    else if (ln.startsWith('-') && !ln.startsWith('---')) deleted++;
  }
  const lineNo = Math.max(1, hunk.newStart || 1);
  const ctxMatch = (hunk.header || '').match(/@@[^@]+@@\s*(.+)$/);
  const ctx = ctxMatch?.[1]?.trim();
  const base = `第 ${lineNo} 行 · +${added} / -${deleted}`;
  return ctx ? `${base} · ${ctx.slice(0, 48)}` : base;
}

export function filterLastTurnAiItems(aiItems: AgentActivityItem[]): AgentActivityItem[] {
  const edits = aiItems.filter((it) => it.action !== 'read');
  if (edits.length === 0) return [];
  const sorted = [...edits].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const latest = sorted[0];
  if (latest.turnId) {
    return sorted.filter((it) => it.turnId === latest.turnId);
  }
  const latestTs = latest.ts || 0;
  return sorted.filter((it) => latestTs - (it.ts || 0) <= 30_000);
}

interface TargetFileItem {
  absPath: string;
  relPath: string;
  fileName: string;
  repoPath?: string;
  repoName?: string;
  repoColor?: string;
  action?: 'edit' | 'create' | 'read';
  ts?: number;
  untracked?: boolean;
  stagedOnly?: boolean;
}

interface LoadedCardData {
  loading: boolean;
  error?: string;
  diff?: DiffResult;
  previewLines?: string[];
  previewTruncated?: boolean;
  addedCount: number;
  removedCount: number;
}

interface Props {
  locale: Locale;
  projectId: string | null;
  snapshot: ProjectSnapshot | null;
  aiItems: AgentActivityItem[];
  initialMode: MultiBufferMode;
  viewedPaths: Set<string>;
  onToggleViewed: (absPath: string) => void;
  onOpenDiff: (repoPath: string, relPath: string, mode: 'working' | 'staged', commitHash?: string) => void;
  onOpenFile: (absPath: string, repoPath?: string) => void;
  zenReview?: boolean;
  onToggleZenReview?: () => void;
  onAskAi: (text: string) => void;
  onMutated: () => void;
  onToast: (
    msg: string,
    type?: 'info' | 'success' | 'error',
    action?: { label: string; onClick: () => void },
  ) => void;
  onRequestConfirm: (opts: {
    title: string;
    message: string;
    detail?: string;
    confirmLabel?: string;
    danger?: boolean;
    onConfirm: () => Promise<void> | void;
  }) => void;
}

function baseName(p: string): string {
  const segs = p.split(/[\\/]/);
  return segs[segs.length - 1] || p;
}

function countHunkStats(hunks: DiffHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const line of h.lines) {
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
  }
  return { added, removed };
}

function renderHunkRows(hunk: DiffHunk): JSX.Element[] {
  let oldLn = hunk.oldStart;
  let newLn = hunk.newStart;
  const rows: JSX.Element[] = [];
  hunk.lines.forEach((raw, idx) => {
    if (raw.startsWith('\\')) {
      rows.push(
        <div key={idx} class="mb-line mb-line-meta">
          <span class="mb-ln" />
          <span class="mb-ln" />
          <span class="mb-sign"> </span>
          <span class="mb-code">{raw}</span>
        </div>,
      );
      return;
    }
    const prefix = raw[0] || ' ';
    const code = raw.slice(1);
    let oldText = '';
    let newText = '';
    let cls = 'mb-line-ctx';
    if (prefix === '+') {
      newText = String(newLn++);
      cls = 'mb-line-add';
    } else if (prefix === '-') {
      oldText = String(oldLn++);
      cls = 'mb-line-del';
    } else {
      oldText = String(oldLn++);
      newText = String(newLn++);
    }
    rows.push(
      <div key={idx} class={`mb-line ${cls}`}>
        <span class="mb-ln">{oldText}</span>
        <span class="mb-ln">{newText}</span>
        <span class="mb-sign">{prefix}</span>
        <span class="mb-code">{code}</span>
      </div>,
    );
  });
  return rows;
}

export function MultiBufferDiff({
  locale,
  projectId,
  snapshot,
  aiItems,
  initialMode,
  viewedPaths,
  onToggleViewed,
  onOpenDiff,
  onOpenFile,
  zenReview = false,
  onToggleZenReview,
  onAskAi,
  onMutated,
  onToast,
  onRequestConfirm,
}: Props): JSX.Element {
  const [mode, setMode] = useState<MultiBufferMode>(initialMode);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [cards, setCards] = useState<Record<string, LoadedCardData>>({});
  const [acceptedHunks, setAcceptedHunks] = useState<Set<string>>(() => new Set());
  const [refreshTick, setRefreshTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [commentingHunkId, setCommentingHunkId] = useState<string | null>(null);
  const [hunkCommentText, setHunkCommentText] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  const repoList = useMemo(() => {
    return (snapshot?.repos || [])
      .map((r) => r.repo)
      .sort((a, b) => b.path.length - a.path.length);
  }, [snapshot]);

  const matchRepo = useCallback(
    (absPath: string) => {
      for (const r of repoList) {
        if (absPath === r.path || absPath.startsWith(`${r.path}/`) || absPath.startsWith(`${r.path}\\`)) {
          return {
            repoPath: r.path,
            repoName: r.name,
            repoColor: r.color,
            relPath: absPath.slice(r.path.length + 1).replace(/\\/g, '/'),
          };
        }
      }
      return null;
    },
    [repoList],
  );

  const files = useMemo<TargetFileItem[]>(() => {
    if (mode === 'working') {
      const seen = new Set<string>();
      const out: TargetFileItem[] = [];
      for (const r of snapshot?.repos || []) {
        for (const f of [...r.conflicts, ...r.changes, ...r.staged]) {
          if (seen.has(f.absPath)) continue;
          seen.add(f.absPath);
          out.push({
            absPath: f.absPath,
            relPath: f.relPath,
            fileName: baseName(f.relPath),
            repoPath: f.repoPath,
            repoName: f.repoName,
            repoColor: f.repoColor,
            untracked: f.untracked,
            stagedOnly: !f.unstaged && !f.conflicted && f.staged,
          });
        }
      }
      return out;
    }

    const src = mode === 'last-turn' ? filterLastTurnAiItems(aiItems) : aiItems.filter((it) => it.action !== 'read');
    const seen = new Set<string>();
    const out: TargetFileItem[] = [];
    for (const it of src) {
      if (seen.has(it.absPath)) continue;
      seen.add(it.absPath);
      const repo = matchRepo(it.absPath);
      out.push({
        absPath: it.absPath,
        relPath: repo ? repo.relPath : baseName(it.absPath),
        fileName: baseName(it.absPath),
        repoPath: repo?.repoPath,
        repoName: repo?.repoName,
        repoColor: repo?.repoColor,
        action: it.action,
        ts: it.ts,
      });
    }
    return out;
  }, [mode, snapshot, aiItems, matchRepo]);

  const filesKey = useMemo(() => files.map((f) => `${f.absPath}:${f.repoPath || ''}`).join('|'), [files]);

  useEffect(() => {
    let cancelled = false;
    const loadAll = async () => {
      const initial: Record<string, LoadedCardData> = {};
      for (const f of files) {
        initial[f.absPath] = { loading: true, addedCount: 0, removedCount: 0 };
      }
      setCards(initial);

      await Promise.all(
        files.map(async (f) => {
          try {
            if (f.repoPath) {
              const res = await bridge.callTool<{ diff: DiffResult }>('agy_git_diff', {
                repoPath: f.repoPath,
                relPath: f.relPath,
                mode: f.stagedOnly ? 'staged' : 'working',
                ...(mode !== 'working' ? { smartFallback: true, activityTs: f.ts } : {}),
              });
              if (cancelled) return;
              const d = res.diff;
              if (d && d.hunks.length > 0) {
                const { added, removed } = countHunkStats(d.hunks);
                setCards((prev) => ({
                  ...prev,
                  [f.absPath]: { loading: false, diff: d, addedCount: added, removedCount: removed },
                }));
                return;
              }
              if (d && d.isUntracked && !d.isBinary && !d.tooLarge) {
                const allLines = d.modifiedContent.split('\n');
                setCards((prev) => ({
                  ...prev,
                  [f.absPath]: {
                    loading: false,
                    diff: d,
                    previewLines: allLines.slice(0, 120),
                    previewTruncated: allLines.length > 120,
                    addedCount: allLines.length,
                    removedCount: 0,
                  },
                }));
                return;
              }
              if (d && (d.isBinary || d.tooLarge)) {
                setCards((prev) => ({
                  ...prev,
                  [f.absPath]: { loading: false, diff: d, addedCount: 0, removedCount: 0 },
                }));
                return;
              }
            }
            // Fallback: read file preview for non-Git or clean files
            const readRes = await bridge.callTool<{ file: FileReadResult }>('agy_fs_read_file', {
              absPath: f.absPath,
              repoPath: f.repoPath,
            });
            if (cancelled) return;
            const fileObj = readRes.file;
            if (fileObj && !fileObj.isBinary && !fileObj.tooLarge) {
              const allLines = fileObj.content.split('\n');
              setCards((prev) => ({
                ...prev,
                [f.absPath]: {
                  loading: false,
                  previewLines: allLines.slice(0, 120),
                  previewTruncated: allLines.length > 120,
                  addedCount: f.action === 'create' ? allLines.length : 0,
                  removedCount: 0,
                },
              }));
            } else {
              setCards((prev) => ({
                ...prev,
                [f.absPath]: { loading: false, addedCount: 0, removedCount: 0 },
              }));
            }
          } catch (err) {
            if (cancelled) return;
            setCards((prev) => ({
              ...prev,
              [f.absPath]: {
                loading: false,
                error: err instanceof Error ? err.message : String(err),
                addedCount: 0,
                removedCount: 0,
              },
            }));
          }
        }),
      );
    };
    void loadAll();
    return () => {
      cancelled = true;
    };
  }, [filesKey, refreshTick]);

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    let viewed = 0;
    for (const f of files) {
      if (viewedPaths.has(f.absPath)) viewed++;
      const c = cards[f.absPath];
      if (c) {
        added += c.addedCount;
        removed += c.removedCount;
      }
    }
    return { total: files.length, added, removed, viewed };
  }, [files, cards, viewedPaths]);

  const allCollapsed = files.length > 0 && files.every((f) => collapsed[f.absPath]);

  const toggleCollapseAll = () => {
    if (allCollapsed) {
      setCollapsed({});
    } else {
      const next: Record<string, boolean> = {};
      for (const f of files) next[f.absPath] = true;
      setCollapsed(next);
    }
  };

  const handleStageAll = async () => {
    const byRepo = new Map<string, string[]>();
    for (const f of files) {
      if (!f.repoPath) continue;
      const arr = byRepo.get(f.repoPath) || [];
      arr.push(f.relPath);
      byRepo.set(f.repoPath, arr);
    }
    if (byRepo.size === 0) {
      onToast('当前列表中无可暂存的 Git 文件', 'info');
      return;
    }
    setBusy(true);
    try {
      for (const [repoPath, relPaths] of byRepo.entries()) {
        await bridge.callTool<GitActionResult>('agy_git_stage', { repoPath, relPaths });
      }
      onToast(`已暂存 ${Array.from(byRepo.values()).reduce((s, a) => s + a.length, 0)} 个文件`, 'success');
      onMutated();
      setRefreshTick((t) => t + 1);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleHunkAction = async (
    f: TargetFileItem,
    hunkIndex: number,
    action: 'stage' | 'unstage' | 'revert',
  ) => {
    if (!f.repoPath) return;
    const run = async () => {
      try {
        const res = await bridge.callTool<GitActionResult>('agy_git_hunk_action', {
          repoPath: f.repoPath,
          relPath: f.relPath,
          hunkIndex,
          action,
        });
        if (!res.ok) throw new Error(res.message || res.stderr || '块操作失败');
        const msg =
          action === 'stage'
            ? `已暂存 ${f.fileName} 块 #${hunkIndex + 1}`
            : action === 'unstage'
              ? `已取消暂存 ${f.fileName} 块 #${hunkIndex + 1}`
              : `已还原 ${f.fileName} 块 #${hunkIndex + 1}`;
        onToast(msg, 'success');
        onMutated();
        setRefreshTick((t) => t + 1);
      } catch (err) {
        onToast(err instanceof Error ? err.message : String(err), 'error');
      }
    };
    if (action === 'revert') {
      onRequestConfirm({
        title: `还原变更块 #${hunkIndex + 1}`,
        message: `确定丢弃 ${f.relPath} 中块 #${hunkIndex + 1} 的工作区改动吗？`,
        confirmLabel: '确认还原',
        danger: true,
        onConfirm: run,
      });
    } else {
      await run();
    }
  };

  const handleRollbackBatch = () => {
    if (!projectId || files.length === 0) return;
    const previewNames = files
      .slice(0, 12)
      .map((f) => `${f.action === 'create' ? '[新建→移至废纸篓] ' : '[回滚] '}${f.relPath}`)
      .join('\n');
    const extra = files.length > 12 ? `\n… 共 ${files.length} 个文件` : '';
    onRequestConfirm({
      title: mode === 'last-turn' ? '回滚本轮 AI 改动' : '回滚近期全部 AI 改动',
      message: `即将回滚 ${files.length} 个文件（回滚前会自动保存本地历史快照以便二次恢复）：`,
      detail: `${previewNames}${extra}`,
      confirmLabel: '确认一键回滚',
      danger: true,
      onConfirm: async () => {
        setBusy(true);
        try {
          const res = await bridge.callTool<{
            ok: boolean;
            restored: string[];
            skipped: Array<{ absPath: string; reason: string }>;
          }>('agy_agent_rollback_turn', {
            projectId,
            files: files.map((f) => ({ absPath: f.absPath, action: f.action, ts: f.ts })),
          });
          const okCount = res.restored?.length ?? 0;
          const skipCount = res.skipped?.length ?? 0;
          onToast(
            skipCount > 0
              ? `已回滚 ${okCount} 个文件，跳过 ${skipCount} 个文件`
              : `已成功回滚 ${okCount} 个文件`,
            okCount > 0 ? 'success' : 'info',
          );
          onMutated();
          setRefreshTick((t) => t + 1);
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const handleRollbackSingle = (f: TargetFileItem) => {
    onRequestConfirm({
      title: `回退单文件: ${f.fileName}`,
      message: `确定回退 ${f.relPath} 的改动吗？`,
      detail: f.absPath,
      confirmLabel: '确认回退',
      danger: true,
      onConfirm: async () => {
        try {
          if (mode !== 'working' && projectId) {
            const res = await bridge.callTool<{
              ok: boolean;
              restored: string[];
              skipped: Array<{ absPath: string; reason: string }>;
            }>('agy_agent_rollback_turn', {
              projectId,
              files: [{ absPath: f.absPath, action: f.action, ts: f.ts }],
            });
            if (res.restored.length > 0) {
              onToast(`已回退 ${f.fileName}`, 'success');
            } else {
              onToast(res.skipped[0]?.reason || '无法回退该文件', 'info');
            }
          } else if (f.repoPath) {
            if (f.stagedOnly) {
              const res = await bridge.callTool<GitActionResult>('agy_git_unstage', {
                repoPath: f.repoPath,
                relPaths: [f.relPath],
              });
              if (!res.ok) throw new Error(res.message || res.stderr || '取消暂存失败');
              onToast(`已取消暂存 ${f.fileName}`, 'success');
            } else {
              const res = await bridge.callTool<GitActionResult>('agy_git_discard', {
                repoPath: f.repoPath,
                relPaths: [f.relPath],
              });
              if (!res.ok) throw new Error(res.message || res.stderr || '回退失败');
              onToast(`已丢弃 ${f.fileName} 的工作区改动`, 'success');
            }
          }
          onMutated();
          setRefreshTick((t) => t + 1);
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err), 'error');
        }
      },
    });
  };

  const hunkReviewSummary = useMemo(() => {
    const allIds: string[] = [];
    for (const f of files) {
      const hunks = cards[f.absPath]?.diff?.hunks || [];
      for (const h of hunks) {
        allIds.push(`${f.absPath}#${h.index}`);
      }
    }
    const done = allIds.filter((id) => acceptedHunks.has(id)).length;
    return { total: allIds.length, done, allIds };
  }, [files, cards, acceptedHunks]);

  const scrollToNextUnreviewedHunk = (overrideAccepted?: Set<string>) => {
    const setToUse = overrideAccepted ?? acceptedHunks;
    const nextId = hunkReviewSummary.allIds.find((id) => !setToUse.has(id));
    if (!nextId) {
      if (hunkReviewSummary.total > 0) {
        onToast(`全部 ${hunkReviewSummary.total} 个变更块已审阅完成`, 'success');
      }
      return;
    }
    const el = document.querySelector(`[data-mb-hunk-id="${CSS.escape(nextId)}"]`) as HTMLElement | null;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const handleAcceptHunk = (f: TargetFileItem, hunkIdx: number) => {
    const id = `${f.absPath}#${hunkIdx}`;
    const next = new Set(acceptedHunks);
    next.add(id);
    setAcceptedHunks(next);
    const fileHunks = cards[f.absPath]?.diff?.hunks || [];
    if (fileHunks.length > 0 && fileHunks.every((h) => next.has(`${f.absPath}#${h.index}`))) {
      if (!viewedPaths.has(f.absPath)) onToggleViewed(f.absPath);
    }
    scrollToNextUnreviewedHunk(next);
  };

  return (
    <div class="mb-root">
      <div class="mb-toolbar">
        <div class="mb-seg-group">
          <button
            class={`mb-seg-btn ${mode === 'last-turn' ? 'active' : ''}`}
            onClick={() => setMode('last-turn')}
          >
            本轮 AI 改动
          </button>
          <button
            class={`mb-seg-btn ${mode === 'all-ai' ? 'active' : ''}`}
            onClick={() => setMode('all-ai')}
          >
            近期全部 AI 改动
          </button>
          <button
            class={`mb-seg-btn ${mode === 'working' ? 'active' : ''}`}
            onClick={() => setMode('working')}
          >
            当前工作区全部改动
          </button>
        </div>

        <div class="mb-stats">
          <span>{stats.total} 个文件</span>
          <span class="mb-stat-add">+{stats.added}</span>
          <span class="mb-stat-del">-{stats.removed}</span>
          <span>已阅 {stats.viewed}/{stats.total}</span>
          {hunkReviewSummary.total > 0 && (
            <span class="mb-review-progress">
              <span class="mb-review-bar">
                <span
                  class="mb-review-fill"
                  style={{ width: `${Math.round((hunkReviewSummary.done / hunkReviewSummary.total) * 100)}%` }}
                />
              </span>
              <span>已审块 {hunkReviewSummary.done}/{hunkReviewSummary.total}</span>
            </span>
          )}
        </div>

        <div class="mb-actions">
          {hunkReviewSummary.total > 0 && (
            <button
              class="btn-primary"
              style={{ height: '23px', fontSize: '11px' }}
              onClick={() => scrollToNextUnreviewedHunk()}
            >
              ↓ 下一未审块
            </button>
          )}
          <button
            class="btn-secondary"
            style={{ height: '23px', fontSize: '11px' }}
            onClick={toggleCollapseAll}
            disabled={files.length === 0}
          >
            {allCollapsed ? '全部展开' : '全部折叠'}
          </button>
          <button
            class="btn-secondary"
            style={{ height: '23px', fontSize: '11px' }}
            onClick={() => void handleStageAll()}
            disabled={busy || files.length === 0}
          >
            一键全部暂存
          </button>
          {(mode === 'last-turn' || mode === 'all-ai') && files.length > 0 && (
            <button
              class="btn-danger"
              style={{ height: '23px', fontSize: '11px' }}
              onClick={handleRollbackBatch}
              disabled={busy}
            >
              回滚{mode === 'last-turn' ? '本轮' : '全部'} AI 改动
            </button>
          )}
          {onToggleZenReview && (
            <button
              type="button"
              class={`btn-secondary mb-zen-btn ${zenReview ? 'active' : ''}`}
              style={{ height: '23px', fontSize: '11px' }}
              data-tip={zenReview ? '退出专注审阅模式并恢复侧边栏与终端 (⌘⇧Z)' : '专注审阅模式：临时收起侧边栏与终端最大化 Diff (⌘⇧Z)'}
              onClick={onToggleZenReview}
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
                <path d="M2.5 6V3.5A1 1 0 0 1 3.5 2.5H6M10 2.5h2.5a1 1 0 0 1 1 1V6M13.5 10v2.5a1 1 0 0 1-1 1H10M6 13.5H3.5a1 1 0 0 1-1-1V10" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
              </svg>
              <span>{zenReview ? (locale === 'en-US' ? 'Exit Zen' : '退出专注') : (locale === 'en-US' ? 'Zen Review' : '专注审阅')}</span>
            </button>
          )}
          <button
            class="icon-btn"
            data-tip="刷新瀑布流 Diff"
            onClick={() => setRefreshTick((t) => t + 1)}
          >
            <RefreshIcon size={13} />
          </button>
        </div>
      </div>

      <div class="mb-scroll">
        {files.length === 0 ? (
          <div class="empty-editor">
            <div style={{ fontSize: '13px', fontWeight: 500 }}>
              {mode === 'working' ? '当前工作区无未提交改动' : '暂无 AI 文件改动记录'}
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {mode === 'working'
                ? '你可以切换到其他视图，或在修改代码后刷新。'
                : '当 Antigravity Agent 编辑或创建文件后，改动会自动聚合到此处。'}
            </div>
          </div>
        ) : (
          files.map((f) => {
            const card = cards[f.absPath];
            const isCollapsed = Boolean(collapsed[f.absPath]);
            const isViewed = viewedPaths.has(f.absPath);
            const hunks = card?.diff?.hunks || [];
            return (
              <div key={f.absPath} class={`mb-card ${isViewed ? 'viewed' : ''}`}>
                <div
                  class="mb-card-header"
                  onClick={() => setCollapsed((prev) => ({ ...prev, [f.absPath]: !prev[f.absPath] }))}
                >
                  <div class="mb-card-title">
                    <ChevronIcon open={!isCollapsed} size={13} />
                    {f.repoColor && <span class="repo-dot" style={{ background: f.repoColor }} />}
                    <span class="file-label-pair" style={{ flex: 1 }}>
                      <span class="mb-card-fname file-label-name">{f.fileName}</span>
                      {f.relPath.includes('/') && (
                        <span class="mb-card-rel file-label-path">
                          {f.relPath.slice(0, f.relPath.lastIndexOf('/'))}
                        </span>
                      )}
                    </span>
                    {f.action === 'create' && <span class="mb-tag-new">NEW</span>}
                    {f.stagedOnly && <span class="mb-tag-staged">STAGED</span>}
                    {card?.diff?.diffSource === 'commit' && card.diff.resolvedCommitHash && (
                      <span
                        class="mb-tag-committed"
                        data-tip={card.diff.resolvedCommitMessage || undefined}
                      >
                        已提交 · {card.diff.resolvedCommitHash.slice(0, 7)}
                      </span>
                    )}
                    {card && (card.addedCount > 0 || card.removedCount > 0) && (
                      <span class="mb-card-counts">
                        <span class="mb-stat-add">+{card.addedCount}</span>
                        <span class="mb-stat-del">-{card.removedCount}</span>
                      </span>
                    )}
                  </div>
                  <div class="mb-card-btns" onClick={(e) => e.stopPropagation()}>
                    <button
                      class={`diff-viewed-btn ${isViewed ? 'viewed' : ''}`}
                      onClick={() => onToggleViewed(f.absPath)}
                    >
                      {isViewed ? '✓ 已阅' : '标记已阅'}
                    </button>
                    {f.repoPath ? (
                      <button
                        class="btn-secondary"
                        style={{ height: '21px', fontSize: '11px', padding: '0 7px' }}
                        onClick={() =>
                          onOpenDiff(
                            f.repoPath!,
                            f.relPath,
                            card?.diff?.diffSource === 'staged' || f.stagedOnly ? 'staged' : 'working',
                            card?.diff?.diffSource === 'commit' ? card.diff.resolvedCommitHash : undefined,
                          )
                        }
                      >
                        单独打开 Diff
                      </button>
                    ) : (
                      <button
                        class="btn-secondary"
                        style={{ height: '21px', fontSize: '11px', padding: '0 7px' }}
                        onClick={() => onOpenFile(f.absPath, f.repoPath)}
                      >
                        打开文件
                      </button>
                    )}
                    {card?.diff?.diffSource !== 'commit' && (
                      <button
                        class={f.stagedOnly ? 'btn-secondary' : 'btn-danger'}
                        style={{ height: '21px', fontSize: '11px', padding: '0 7px' }}
                        onClick={() => handleRollbackSingle(f)}
                      >
                        {f.stagedOnly ? '取消暂存' : '单文件回退'}
                      </button>
                    )}
                  </div>
                </div>

                {!isCollapsed && (
                  <div class="mb-card-body">
                    {!card || card.loading ? (
                      <div class="mb-card-placeholder">正在加载 Diff…</div>
                    ) : card.error ? (
                      <div class="mb-card-placeholder" style={{ color: 'var(--danger)' }}>
                        加载失败: {card.error}
                      </div>
                    ) : card.diff?.isBinary ? (
                      <div class="mb-card-placeholder">二进制文件，不支持文本 Diff 预览</div>
                    ) : card.diff?.tooLarge ? (
                      <div class="mb-card-placeholder">
                        文件过大，已跳过聚合预览。
                        {f.repoPath && (
                          <button
                            class="btn-secondary"
                            style={{ marginLeft: '8px', height: '21px', fontSize: '11px' }}
                            onClick={() => onOpenDiff(f.repoPath!, f.relPath, 'working')}
                          >
                            单独打开 Diff
                          </button>
                        )}
                      </div>
                    ) : hunks.length > 0 ? (
                      hunks.map((h) => {
                        const hunkId = `${f.absPath}#${h.index}`;
                        const isAccepted = acceptedHunks.has(hunkId);
                        return (
                        <div key={h.index} data-mb-hunk-id={hunkId} class={`mb-hunk ${isAccepted ? 'accepted' : ''}`}>
                          <div class="mb-hunk-header">
                            <span class="mb-hunk-range" title={h.header}>
                              {isAccepted && <span style={{ color: 'var(--success)', marginRight: '5px' }}>✓</span>}
                              {formatReadableHunkTitle(h)}
                            </span>
                            <div class="mb-hunk-actions">
                              <button
                                class={`mb-accept-btn ${isAccepted ? 'done' : ''}`}
                                onClick={() => handleAcceptHunk(f, h.index)}
                              >
                                {isAccepted ? '已保留 ✓' : '保留 ✓'}
                              </button>
                              {f.repoPath && (
                                f.stagedOnly ? (
                                  <button
                                    class="btn-secondary"
                                    style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                                    onClick={() => void handleHunkAction(f, h.index, 'unstage')}
                                  >
                                    取消暂存块
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      class="btn-secondary"
                                      style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                                      onClick={() => void handleHunkAction(f, h.index, 'stage')}
                                    >
                                      暂存块
                                    </button>
                                    <button
                                      class="btn-danger"
                                      style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                                      onClick={() => void handleHunkAction(f, h.index, 'revert')}
                                    >
                                      还原此块
                                    </button>
                                  </>
                                )
                              )}
                              <button
                                class="btn-secondary"
                                style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                                onClick={() => onOpenFile(f.absPath, f.repoPath)}
                              >
                                打开源码
                              </button>
                              <button
                                type="button"
                                class={`btn-secondary mb-hunk-comment-btn ${commentingHunkId === hunkId ? 'active' : ''}`}
                                style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                                data-tip="对此变更块添加行内批注（汇总至待返工批注）"
                                onClick={() => {
                                  if (commentingHunkId === hunkId) {
                                    setCommentingHunkId(null);
                                    setHunkCommentText('');
                                  } else {
                                    setCommentingHunkId(hunkId);
                                    setHunkCommentText('');
                                  }
                                }}
                              >
                                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
                                  <path d="M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6.5L3 14.5v-2H2.5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                                </svg>
                                <span>{locale === 'en-US' ? 'Comment' : '批注'}</span>
                              </button>
                              <button
                                class="btn-secondary"
                                style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                                onClick={() =>
                                  onAskAi(
                                    `请帮我审查 ${f.relPath} 中的这段改动 (${h.header})：\n\`\`\`diff\n${h.header}\n${h.lines.join('\n')}\n\`\`\``,
                                  )
                                }
                              >
                                <SparklesIcon size={11} /> 问 AI 审查
                              </button>
                            </div>
                          </div>
                          {commentingHunkId === hunkId && (
                            <div class="mb-hunk-composer">
                              <textarea
                                class="mb-hunk-composer-input"
                                rows={2}
                                autoFocus
                                value={hunkCommentText}
                                placeholder="写下对此变更块的返工意见（⌘Enter 提交）..."
                                onInput={(e) => setHunkCommentText((e.target as HTMLTextAreaElement).value)}
                                onKeyDown={(e) => {
                                  if (isImeComposing(e)) return;
                                  if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setCommentingHunkId(null);
                                    setHunkCommentText('');
                                    return;
                                  }
                                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                    e.preventDefault();
                                    const trimmed = hunkCommentText.trim();
                                    if (!trimmed || submittingComment) return;
                                    setSubmittingComment(true);
                                    const startLine = Math.max(1, h.newStart || 1);
                                    const endLine = Math.max(startLine, startLine + Math.max(0, (h.newLines || 1) - 1));
                                    void bridge
                                      .addInlineReviewComment({
                                        absPath: f.absPath,
                                        relPath: f.relPath,
                                        startLine,
                                        endLine,
                                        selectionText: h.lines.slice(0, 14).join('\n'),
                                        comment: trimmed,
                                      })
                                      .then(() => {
                                        setCommentingHunkId(null);
                                        setHunkCommentText('');
                                        onToast(`已添加批注到待返工列表 (${f.fileName}#L${startLine})`, 'success');
                                      })
                                      .finally(() => setSubmittingComment(false));
                                  }
                                }}
                              />
                              <div class="mb-hunk-composer-actions">
                                <button
                                  type="button"
                                  class="btn-secondary"
                                  style={{ height: '22px', fontSize: '11px' }}
                                  onClick={() => {
                                    setCommentingHunkId(null);
                                    setHunkCommentText('');
                                  }}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  class="btn-primary"
                                  style={{ height: '22px', fontSize: '11px' }}
                                  disabled={submittingComment || !hunkCommentText.trim()}
                                  onClick={() => {
                                    const trimmed = hunkCommentText.trim();
                                    if (!trimmed || submittingComment) return;
                                    setSubmittingComment(true);
                                    const startLine = Math.max(1, h.newStart || 1);
                                    const endLine = Math.max(startLine, startLine + Math.max(0, (h.newLines || 1) - 1));
                                    void bridge
                                      .addInlineReviewComment({
                                        absPath: f.absPath,
                                        relPath: f.relPath,
                                        startLine,
                                        endLine,
                                        selectionText: h.lines.slice(0, 14).join('\n'),
                                        comment: trimmed,
                                      })
                                      .then(() => {
                                        setCommentingHunkId(null);
                                        setHunkCommentText('');
                                        onToast(`已添加批注到待返工列表 (${f.fileName}#L${startLine})`, 'success');
                                      })
                                      .finally(() => setSubmittingComment(false));
                                  }}
                                >
                                  {submittingComment ? '提交中...' : '添加批注'}
                                </button>
                              </div>
                            </div>
                          )}
                          <div class="mb-hunk-lines">{renderHunkRows(h)}</div>
                        </div>
                        );
                      })
                    ) : card.previewLines ? (
                      <div class="mb-hunk">
                        <div class="mb-hunk-header">
                          <span class="mb-hunk-range">
                            {card.diff?.isUntracked ? '未跟踪新文件预览' : '文件内容预览'}
                            {card.previewTruncated ? '（前 120 行）' : ''}
                          </span>
                          <button
                            class="btn-secondary"
                            style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                            onClick={() => onOpenFile(f.absPath, f.repoPath)}
                          >
                            打开完整文件
                          </button>
                        </div>
                        <div class="mb-hunk-lines">
                          {card.previewLines.map((line, i) => (
                            <div
                              key={i}
                              class={`mb-line ${card.diff?.isUntracked || f.action === 'create' ? 'mb-line-add' : 'mb-line-ctx'}`}
                            >
                              <span class="mb-ln" />
                              <span class="mb-ln">{i + 1}</span>
                              <span class="mb-sign">
                                {card.diff?.isUntracked || f.action === 'create' ? '+' : ' '}
                              </span>
                              <span class="mb-code">{line}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div class="mb-card-placeholder">
                        无工作区文本差异（可能已提交或已暂存）。
                        <button
                          class="btn-secondary"
                          style={{ marginLeft: '8px', height: '21px', fontSize: '11px' }}
                          onClick={() => onOpenFile(f.absPath, f.repoPath)}
                        >
                          打开文件
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
