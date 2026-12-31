import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { MergeView, unifiedMergeView } from '@codemirror/merge';
import { search, searchKeymap } from '@codemirror/search';
import { EditorState, Prec } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { DiffResult, EditorFeatureSettings, FileWriteResult, GitActionResult, Locale } from '@shared/types';
import { bridge } from '../api';
import {
  buildCursorExtras,
  buildInlineCommentsExtension,
  buildInternalDragGuard,
  getLanguageExtension,
  getSearchPhrases,
  setInlineCommentLinesEffect,
} from '../extensions/cursorExtras';
import { inlineCommentsStore, type InlineReviewComment } from '../utils/inlineComments';
import {
  CommentBubbleIcon,
  InlineCommentComposerPopover,
  InlineCommentListPopover,
  type InlineCommentDraftState,
} from './InlineCommentPopovers';
import { t } from '../i18n';
import { createEditorTheme } from '../theme';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { AlertTriangleIcon, CheckIcon, MinusIcon, PlusIcon, ScaleIcon, SparklesIcon, SplitHIcon, UndoIcon } from './Icons';
import { MergeWorkbench } from './MergeWorkbench';

interface Props {
  locale: Locale;
  repoPath: string;
  relPath: string;
  absPath: string;
  mode: 'working' | 'staged' | 'branch';
  compareRef?: string;
  compareLeftPath?: string;
  commitHash?: string;
  smartFallback?: boolean;
  activityTs?: number;
  reloadNonce?: number;
  saveAllNonce?: number;
  diffFileCounter?: { current: number; total: number };
  onNavigateDiffFile?: (delta: -1 | 1) => void;
  isViewed?: boolean;
  viewedCount?: number;
  onToggleViewed?: () => void;
  zenReview?: boolean;
  onToggleZenReview?: () => void;
  onAskAi?: (prompt: string) => void;
  isDark: boolean;
  settings: EditorFeatureSettings;
  onUpdateSettings: (patch: Partial<EditorFeatureSettings>) => void;
  onDirtyChange: (dirty: boolean) => void;
  onMutated: () => void;
  onOpenSource: (line?: number) => void;
  onCloseSelf?: () => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

interface RulerMark {
  id: number;
  kind: 'add' | 'del' | 'mod';
  topPct: number;
  heightPct: number;
  targetLine: number;
  addCount: number;
  delCount: number;
}

interface LineSelectionTarget {
  hunkIndex?: number;
  side: 'left' | 'right';
  startLine: number;
  endLine: number;
  selectedOldLines: number[];
  selectedNewLines: number[];
}

function computeSelectedHunkLines(
  diff: DiffResult,
  side: 'left' | 'right',
  startLine: number,
  endLine: number,
): LineSelectionTarget | null {
  const s = Math.min(startLine, endLine);
  const e = Math.max(startLine, endLine);
  const allSelectedOld: number[] = [];
  const allSelectedNew: number[] = [];
  const hitHunkIndices: number[] = [];

  for (const h of diff.hunks) {
    let oldLn = h.oldStart;
    let newLn = h.newStart;
    const selectedOld: number[] = [];
    const selectedNew: number[] = [];

    let groupOlds: number[] = [];
    let groupNews: number[] = [];
    let groupNewAnchor = newLn;

    const flushGroup = () => {
      if (groupOlds.length === 0 && groupNews.length === 0) return;
      if (side === 'right') {
        const hitIndices: number[] = [];
        groupNews.forEach((ln, idx) => {
          if (ln >= s && ln <= e) {
            selectedNew.push(ln);
            hitIndices.push(idx);
          }
        });
        if (hitIndices.length > 0 && groupOlds.length > 0) {
          if (hitIndices.length === groupNews.length) {
            selectedOld.push(...groupOlds);
          } else {
            for (const idx of hitIndices) {
              if (idx < groupOlds.length) selectedOld.push(groupOlds[idx]);
            }
          }
        } else if (hitIndices.length === 0 && groupNews.length === 0 && groupOlds.length > 0) {
          if ((s < e && groupNewAnchor > s && groupNewAnchor <= e) || (s === e && (groupNewAnchor === s || groupNewAnchor - 1 === s))) {
            selectedOld.push(...groupOlds);
          }
        }
      } else {
        const hitOld = groupOlds.filter((ln) => ln >= s && ln <= e);
        if (hitOld.length > 0) selectedOld.push(...hitOld);
      }
      groupOlds = [];
      groupNews = [];
    };

    for (const raw of h.lines) {
      if (raw.startsWith('\\')) continue;
      if (raw.startsWith(' ')) {
        flushGroup();
        oldLn++;
        newLn++;
        groupNewAnchor = newLn;
      } else if (raw.startsWith('-')) {
        if (groupOlds.length === 0 && groupNews.length === 0) groupNewAnchor = newLn;
        groupOlds.push(oldLn);
        oldLn++;
      } else if (raw.startsWith('+')) {
        if (groupOlds.length === 0 && groupNews.length === 0) groupNewAnchor = newLn;
        groupNews.push(newLn);
        newLn++;
      }
    }
    flushGroup();

    if (selectedOld.length > 0 || selectedNew.length > 0) {
      hitHunkIndices.push(h.index);
      allSelectedOld.push(...selectedOld);
      allSelectedNew.push(...selectedNew);
    }
  }

  if (allSelectedOld.length === 0 && allSelectedNew.length === 0) return null;
  return {
    hunkIndex: hitHunkIndices.length === 1 ? hitHunkIndices[0] : undefined,
    side,
    startLine: s,
    endLine: e,
    selectedOldLines: allSelectedOld,
    selectedNewLines: allSelectedNew,
  };
}

function formatLineRangeLabel(sel: LineSelectionTarget): string {
  return sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}-L${sel.endLine}`;
}

function lineRangeToPct(
  view: EditorView,
  startLine: number,
  endLine: number,
  totalHeightOverride?: number,
): { topPct: number; heightPct: number } {
  const doc = view.state.doc;
  const totalH = Math.max(1, totalHeightOverride ?? view.contentHeight);
  const sLine = Math.max(1, Math.min(doc.lines, startLine));
  const eLine = Math.max(sLine, Math.min(doc.lines, endLine));
  const topBlock = view.lineBlockAt(doc.line(sLine).from);
  const botBlock = view.lineBlockAt(doc.line(eLine).from);
  const topPx = Math.max(0, topBlock.top);
  const bottomPx = Math.max(topPx + Math.max(1, botBlock.height), botBlock.bottom);
  const topPct = Math.max(0, Math.min(99.5, (topPx / totalH) * 100));
  const heightPct = Math.max(0.2, Math.min(100 - topPct, ((bottomPx - topPx) / totalH) * 100));
  return { topPct, heightPct };
}

function computeMarksFromMergeView(mv: MergeView, totalHeightOverride?: number): RulerMark[] {
  const docA = mv.a.state.doc;
  const docB = mv.b.state.doc;
  const totalH = Math.max(1, totalHeightOverride ?? Math.max(mv.dom.scrollHeight, mv.b.contentHeight));
  return mv.chunks.map((c, idx) => {
    const startA = docA.lineAt(Math.min(c.fromA, docA.length)).number;
    const endA =
      c.toA > c.fromA
        ? docA.lineAt(Math.min(Math.max(c.fromA, c.toA - 1), docA.length)).number
        : startA - 1;
    const delCount = Math.max(0, endA - startA + 1);
    const startB = docB.lineAt(Math.min(c.fromB, docB.length)).number;
    const endB =
      c.toB > c.fromB
        ? docB.lineAt(Math.min(Math.max(c.fromB, c.toB - 1), docB.length)).number
        : startB - 1;
    const addCount = Math.max(0, endB - startB + 1);
    const kind: RulerMark['kind'] = addCount > 0 && delCount > 0 ? 'mod' : addCount > 0 ? 'add' : 'del';
    const targetLine = Math.max(1, Math.min(docB.lines, startB));
    const endLineB = Math.max(targetLine, Math.min(docB.lines, endB >= startB ? endB : startB));
    const { topPct, heightPct } = lineRangeToPct(mv.b, targetLine, endLineB, totalH);
    return { id: idx, kind, topPct, heightPct, targetLine, addCount, delCount };
  });
}

function computeMarksFromHunks(diff: DiffResult, view: EditorView, totalHeightOverride?: number): RulerMark[] {
  const totalH = Math.max(1, totalHeightOverride ?? Math.max(view.scrollDOM.scrollHeight, view.contentHeight));
  return diff.hunks.map((h, idx) => {
    let addCount = 0;
    let delCount = 0;
    for (const l of h.lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) addCount++;
      else if (l.startsWith('-') && !l.startsWith('---')) delCount++;
    }
    const kind: RulerMark['kind'] = addCount > 0 && delCount > 0 ? 'mod' : addCount > 0 ? 'add' : 'del';
    const targetLine = Math.max(1, h.newStart || h.oldStart || 1);
    const endLine = targetLine + Math.max(0, (h.newLines || addCount || 1) - 1);
    const { topPct, heightPct } = lineRangeToPct(view, targetLine, endLine, totalH);
    return { id: idx, kind, topPct, heightPct, targetLine, addCount, delCount };
  });
}

export const NARROW_DIFF_THRESHOLD_PX = 780;

/**
 * Resolve effective Diff layout based on user preference, container width, and manual override.
 * When container width < 780px, automatically falls back to 'unified' unless user manually overrode to 'split'.
 */
export function resolveEffectiveDiffLayout(
  preferredLayout: 'split' | 'unified',
  containerWidth: number,
  manualSplitOverride = false,
): 'split' | 'unified' {
  if (containerWidth > 0 && containerWidth < NARROW_DIFF_THRESHOLD_PX && !manualSplitOverride) {
    return 'unified';
  }
  return preferredLayout;
}

export function DiffEditor({
  locale,
  repoPath,
  relPath,
  absPath,
  mode,
  compareRef,
  compareLeftPath,
  commitHash,
  smartFallback = false,
  activityTs,
  reloadNonce = 0,
  saveAllNonce = 0,
  diffFileCounter,
  onNavigateDiffFile,
  isViewed = false,
  viewedCount,
  onToggleViewed,
  zenReview = false,
  onToggleZenReview,
  onAskAi,
  isDark,
  settings,
  onUpdateSettings,
  onDirtyChange,
  onMutated,
  onOpenSource,
  onCloseSelf,
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [compactToolbar, setCompactToolbar] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [manualSplitOverride, setManualSplitOverride] = useState(false);
  const effectiveDiffLayout = resolveEffectiveDiffLayout(
    settings.diffLayout,
    containerWidth,
    manualSplitOverride,
  );
  const toggleDiffLayout = () => {
    const next = effectiveDiffLayout === 'split' ? 'unified' : 'split';
    if (containerWidth > 0 && containerWidth < NARROW_DIFF_THRESHOLD_PX) {
      setManualSplitOverride(next === 'split');
    } else {
      setManualSplitOverride(false);
    }
    onUpdateSettings({ diffLayout: next });
  };
  const onCloseSelfRef = useRef(onCloseSelf);
  onCloseSelfRef.current = onCloseSelf;
  const onNavigateDiffFileRef = useRef(onNavigateDiffFile);
  onNavigateDiffFileRef.current = onNavigateDiffFile;
  const mergeRef = useRef<MergeView | null>(null);
  const unifiedRef = useRef<EditorView | null>(null);
  const shaRef = useRef<string>('');
  const origModifiedRef = useRef<string>('');
  const draftTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const lastTargetKeyRef = useRef(`${repoPath}:${relPath}:${mode}:${compareRef || ''}:${compareLeftPath || ''}:${commitHash || ''}`);
  const lastReloadNonceRef = useRef(reloadNonce);
  const lastSaveAllNonceRef = useRef(saveAllNonce);
  const scrolledKeyRef = useRef('');
  const rulerDragCleanupRef = useRef<(() => void) | null>(null);
  const measureRafRef = useRef<number>(0);

  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [mergeWorkbenchOpen, setMergeWorkbenchOpen] = useState(false);
  const [swapped, setSwapped] = useState(false);
  const [lineSelection, setLineSelection] = useState<LineSelectionTarget | null>(null);
  const [diffCtxMenu, setDiffCtxMenu] = useState<{ x: number; y: number; hunkIndex: number; lineSel?: LineSelectionTarget | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  dirtyRef.current = dirty;
  const [saving, setSaving] = useState(false);
  const [diskConflict, setDiskConflict] = useState<{ diskContent: string } | null>(null);
  const [moreMenuPos, setMoreMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [fileComments, setFileComments] = useState<InlineReviewComment[]>(() =>
    inlineCommentsStore.listForFile(absPath),
  );
  const [commentDraft, setCommentDraft] = useState<InlineCommentDraftState | null>(null);
  const [commentText, setCommentText] = useState('');
  const [commentSubmitting, setCommentSubmitting] = useState(false);
  const [commentListPos, setCommentListPos] = useState<{ x: number; y: number } | null>(null);

  const openInlineCommentAtSelection = (anchor?: { x: number; y: number }) => {
    const view = getRightView();
    if (!view) {
      onToast('当前 Diff 视图无法定位代码行', 'info');
      return;
    }
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endPos = sel.to > sel.from ? sel.to - 1 : sel.to;
    const endLine = view.state.doc.lineAt(endPos).number;
    const selectionText = sel.empty
      ? view.state.doc.line(startLine).text.trim()
      : view.state.sliceDoc(sel.from, sel.to);
    const coords = anchor ?? view.coordsAtPos(sel.to);
    const x = coords ? ('x' in coords ? coords.x : coords.left) : 260;
    const y = coords ? ('y' in coords ? coords.y : coords.bottom + 6) : 140;
    setCommentListPos(null);
    setCommentText('');
    setCommentDraft({
      editingId: null,
      absPath,
      relPath,
      startLine,
      endLine: Math.max(startLine, endLine),
      selectionText,
      initialText: '',
      x,
      y,
    });
  };
  const openInlineCommentAtSelectionRef = useRef(openInlineCommentAtSelection);
  openInlineCommentAtSelectionRef.current = openInlineCommentAtSelection;

  const submitInlineComment = async () => {
    if (!commentDraft || !commentText.trim() || commentSubmitting) return;
    setCommentSubmitting(true);
    try {
      const trimmed = commentText.trim();
      if (commentDraft.editingId) {
        await bridge.replaceInlineReviewComment(commentDraft.editingId, trimmed);
        onToast('已更新行内评审批注', 'success');
      } else {
        await bridge.addInlineReviewComment({
          absPath: commentDraft.absPath,
          relPath: commentDraft.relPath,
          startLine: commentDraft.startLine,
          endLine: commentDraft.endLine,
          selectionText: commentDraft.selectionText,
          comment: trimmed,
        });
        onToast(
          `已添加批注 ${commentDraft.relPath}:${commentDraft.startLine}${commentDraft.endLine > commentDraft.startLine ? `-${commentDraft.endLine}` : ''} 并挂入 Antigravity 对话`,
          'success',
        );
      }
      setCommentDraft(null);
      setCommentText('');
    } catch (e) {
      onToast(`保存批注失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setCommentSubmitting(false);
    }
  };

  useEffect(() => {
    const syncComments = () => {
      const list = inlineCommentsStore.listForFile(absPath);
      setFileComments(list);
      const view = getRightView();
      if (view) {
        view.dispatch({
          effects: setInlineCommentLinesEffect.of(
            list.map((c) => ({ id: c.id, startLine: c.startLine, endLine: c.endLine })),
          ),
        });
      }
    };
    syncComments();
    return inlineCommentsStore.subscribe(syncComments);
  }, [absPath, loading, diff, effectiveDiffLayout]);
  const [largeBannerDismissed, setLargeBannerDismissed] = useState(false);
  const [rulerMarks, setRulerMarks] = useState<RulerMark[]>([]);
  const rulerMarksRef = useRef<RulerMark[]>([]);
  rulerMarksRef.current = rulerMarks;
  const [activeChunkIdx, setActiveChunkIdx] = useState<number>(0);
  const activeChunkIdxRef = useRef<number>(0);
  activeChunkIdxRef.current = activeChunkIdx;
  const [cursorPct, setCursorPct] = useState<number>(0);
  const [viewport, setViewport] = useState<{ top: number; height: number }>({ top: 0, height: 100 });
  const liveEditedDocRef = useRef<string | null>(null);
  const handleSaveRef = useRef<(force?: boolean) => Promise<void>>(async () => {});
  const handleQuoteRightRef = useRef<() => Promise<void>>(async () => {});
  const jumpChunkRef = useRef<(delta: 1 | -1) => void>(() => {});
  const handleKeyboardHunkRef = useRef<(action: 'stage' | 'revert') => void>(() => {});

  const fileName = relPath.split('/').pop() || relPath;

  const getRightView = (): EditorView | null => {
    if (mergeRef.current) return mergeRef.current.b;
    return unifiedRef.current;
  };

  const getScrollContainer = (): HTMLElement | null => {
    if (mergeRef.current) return mergeRef.current.dom;
    if (unifiedRef.current) return unifiedRef.current.scrollDOM;
    return null;
  };

  const syncViewportFromScroll = () => {
    const sc = getScrollContainer();
    if (!sc) return;
    const total = Math.max(1, sc.scrollHeight);
    const vis = sc.clientHeight;
    if (total <= vis + 1) {
      setViewport({ top: 0, height: 100 });
      return;
    }
    // Undistorted proportional mapping (CSS min-height: 12px guards visibility)
    const top = Math.max(0, Math.min(100, (sc.scrollTop / total) * 100));
    const height = Math.max(0, Math.min(100 - top, (vis / total) * 100));
    setViewport({ top, height });
  };

  const recomputeRuler = (curDiff?: DiffResult | null) => {
    const view = getRightView();
    if (!view) return;
    const sc = getScrollContainer();
    const totalH = Math.max(1, sc?.scrollHeight ?? 0, view.contentHeight);
    if (mergeRef.current) {
      setRulerMarks(computeMarksFromMergeView(mergeRef.current, totalH));
    } else if (curDiff || diff) {
      setRulerMarks(computeMarksFromHunks((curDiff || diff)!, view, totalH));
    }
    const head = view.state.selection.main.head;
    const block = view.lineBlockAt(head);
    setCursorPct(Math.max(0, Math.min(99.5, (block.top / totalH) * 100)));
    syncViewportFromScroll();
  };

  const scheduleRecomputeRuler = (curDiff?: DiffResult | null) => {
    if (measureRafRef.current) return;
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = 0;
      recomputeRuler(curDiff);
    });
  };

  const scrollToLineBuffered = (lineNum: number, bufferRatio = 0.25) => {
    const view = getRightView();
    const sc = getScrollContainer();
    if (!view || !sc) return;
    const safeLine = Math.max(1, Math.min(view.state.doc.lines, lineNum));
    const lineObj = view.state.doc.line(safeLine);

    // Step 1: initial jump so CodeMirror mounts and measures target viewport
    const block1 = view.lineBlockAt(lineObj.from);
    sc.scrollTop = Math.max(0, block1.top - sc.clientHeight * bufferRatio);
    syncViewportFromScroll();

    // Step 2: calibrated second pass after CM6 finishes wrapping/layout measurement
    view.requestMeasure({
      read: () => {
        const freshLine = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, safeLine)));
        return {
          top: view.lineBlockAt(freshLine.from).top,
          clientH: sc.clientHeight,
        };
      },
      write: ({ top, clientH }) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const v2 = getRightView();
            const sc2 = getScrollContainer();
            if (!v2 || !sc2) return;
            const ln2 = v2.state.doc.line(Math.max(1, Math.min(v2.state.doc.lines, safeLine)));
            const realTop = v2.lineBlockAt(ln2.from).top;
            const target = Math.max(0, realTop - (clientH || sc2.clientHeight) * bufferRatio);
            if (Math.abs(target - top) > 1 || Math.abs(sc2.scrollTop - target) > 2) {
              sc2.scrollTop = target;
            }
            scheduleRecomputeRuler();
          });
        });
      },
    });
  };

  const jumpToChunk = (delta: 1 | -1) => {
    const marks = rulerMarksRef.current;
    if (marks.length === 0) return;
    const nextIdx = (activeChunkIdxRef.current + delta + marks.length) % marks.length;
    setActiveChunkIdx(nextIdx);
    scrollToLineBuffered(marks[nextIdx].targetLine, 0.25);
  };
  jumpChunkRef.current = jumpToChunk;

  const getCurrentSourceLine = (): number | undefined => {
    const view = getRightView();
    const sc = getScrollContainer();
    if (!view) return undefined;
    const head = view.state.selection.main.head;
    if (sc) {
      const headBlock = view.lineBlockAt(head);
      const visTop = sc.scrollTop;
      const visBot = visTop + sc.clientHeight;
      if (headBlock.top < visTop || headBlock.top > visBot) {
        const probeY = Math.max(0, visTop + sc.clientHeight * 0.25);
        const midBlock = view.lineBlockAtHeight(probeY);
        return view.state.doc.lineAt(midBlock.from).number;
      }
    }
    return view.state.doc.lineAt(head).number;
  };

  const flushPendingDraft = () => {
    if (draftTimerRef.current) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
      const view = getRightView();
      if (view) {
        const text = view.state.doc.toString();
        if (text !== origModifiedRef.current) {
          void bridge
            .callTool('agy_draft_save', {
              absPath,
              content: text,
              baseSha256: shaRef.current,
            })
            .catch(() => {});
        }
      }
    }
  };

  const loadDiff = async (preserveDirtyOnReload = false, silent = false, forceLoad = false) => {
    const seq = ++loadSeqRef.current;

    if (compareLeftPath) {
      if (!silent) setLoading(true);
      setDiskConflict(null);
      try {
        const res = await bridge.callTool<{ diff: DiffResult }>('agy_fs_compare_files', {
          leftPath: compareLeftPath,
          rightPath: absPath,
        });
        if (seq !== loadSeqRef.current) return;
        setDiff(res.diff);
        shaRef.current = res.diff.sha256;
        origModifiedRef.current = res.diff.modifiedContent;
        liveEditedDocRef.current = null;
        setDirty(false);
        dirtyRef.current = false;
        onDirtyChange(false);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        onToast(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        if (!silent && seq === loadSeqRef.current) setLoading(false);
      }
      return;
    }

    if (commitHash) {
      if (!silent) setLoading(true);
      setDiskConflict(null);
      try {
        const res = await bridge.callTool<{ diff: DiffResult }>('agy_git_commit_diff', {
          repoPath,
          commitHash,
          relPath,
        });
        if (seq !== loadSeqRef.current) return;
        setDiff(res.diff);
        shaRef.current = res.diff.sha256;
        origModifiedRef.current = res.diff.modifiedContent;
        liveEditedDocRef.current = null;
        setDirty(false);
        dirtyRef.current = false;
        onDirtyChange(false);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        onToast(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        if (!silent && seq === loadSeqRef.current) setLoading(false);
      }
      return;
    }

    if (preserveDirtyOnReload && dirtyRef.current && getRightView()) {
      try {
        const res = await bridge.callTool<{ diff: DiffResult }>('agy_git_diff', {
          repoPath,
          relPath,
          mode,
          compareRef,
          ignoreWhitespace: settings.diffIgnoreWhitespace,
          ...(smartFallback ? { smartFallback: true, activityTs } : {}),
        });
        if (seq !== loadSeqRef.current) return;
        if (res.diff.sha256 && res.diff.sha256 !== shaRef.current) {
          setDiskConflict({ diskContent: res.diff.modifiedContent });
        }
      } catch {
        // ignore transient error
      }
      return;
    }

    if (!silent) setLoading(true);
    if (!preserveDirtyOnReload && !silent) setLargeBannerDismissed(false);
    setDiskConflict(null);
    try {
      const res = await bridge.callTool<{ diff: DiffResult }>('agy_git_diff', {
        repoPath,
        relPath,
        mode,
        compareRef,
        ignoreWhitespace: settings.diffIgnoreWhitespace,
        ...(smartFallback ? { smartFallback: true, activityTs } : {}),
        ...(forceLoad ? { forceLoad: true } : {}),
      });
      if (seq !== loadSeqRef.current) return;
      setDiff(res.diff);
      shaRef.current = res.diff.sha256;
      origModifiedRef.current = res.diff.modifiedContent;
      const hasDraft = Boolean(res.diff.draft && res.diff.draft.content !== res.diff.modifiedContent);
      liveEditedDocRef.current = hasDraft && res.diff.draft ? res.diff.draft.content : null;
      setDirty(hasDraft);
      dirtyRef.current = hasDraft;
      onDirtyChange(hasDraft);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (!silent && seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    const targetKey = `${repoPath}:${relPath}:${mode}:${compareRef || ''}:${compareLeftPath || ''}:${commitHash || ''}`;
    const isSameTargetReload =
      lastTargetKeyRef.current === targetKey && lastReloadNonceRef.current !== reloadNonce;
    if (!isSameTargetReload) setSwapped(false);
    lastTargetKeyRef.current = targetKey;
    lastReloadNonceRef.current = reloadNonce;
    void loadDiff(isSameTargetReload);
    return () => {
      flushPendingDraft();
      rulerDragCleanupRef.current?.();
      rulerDragCleanupRef.current = null;
      if (measureRafRef.current) {
        cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = 0;
      }
    };
  }, [repoPath, relPath, mode, compareRef, compareLeftPath, commitHash, settings.diffIgnoreWhitespace, reloadNonce]);

  useEffect(() => {
    if (saveAllNonce === lastSaveAllNonceRef.current) return;
    lastSaveAllNonceRef.current = saveAllNonce;
    if (dirtyRef.current && diff?.editable && !swapped) {
      void handleSaveRef.current(false);
    }
  }, [saveAllNonce, diff?.editable, swapped]);

  const handleSave = async (force = false) => {
    const view = getRightView();
    if (!view || !diff || !diff.editable) return;
    const content = view.state.doc.toString();
    setSaving(true);
    try {
      const res = await bridge.callTool<FileWriteResult>('agy_fs_write_file', {
        absPath,
        content,
        expectedSha256: force ? undefined : shaRef.current,
        force,
      });
      if (res.conflict) {
        setDiskConflict({ diskContent: res.diskContent ?? '' });
        return;
      }
      if (!res.ok) throw new Error(res.error || 'Save failed');
      shaRef.current = res.sha256 || shaRef.current;
      origModifiedRef.current = content;
      liveEditedDocRef.current = null;
      setDiskConflict(null);
      setDirty(false);
      dirtyRef.current = false;
      onDirtyChange(false);
      onMutated();
      onToast(`${t(locale, 'saved')}: ${fileName}`, 'success');
      await loadDiff(false, true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleHunkAction = async (hunkIndex: number, action: 'stage' | 'unstage' | 'revert') => {
    if (dirty && diff?.editable) {
      onToast('右侧存在未保存编辑，请先按 ⌘S 保存后再操作修改块（避免覆盖未保存代码）', 'info');
      return;
    }
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_hunk_action', {
        repoPath,
        relPath,
        hunkIndex,
        action,
        ignoreWhitespace: settings.diffIgnoreWhitespace,
      });
      if (!res.ok) throw new Error(res.message || res.stderr || 'Hunk action failed');
      onMutated();
      await loadDiff(false, true);
      onToast(`Hunk #${hunkIndex + 1} ${action}d`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleLineAction = async (action: 'stage' | 'unstage' | 'revert', sel: LineSelectionTarget) => {
    if (dirty && diff?.editable) {
      onToast('右侧存在未保存编辑，请先按 ⌘S 保存后再操作选中行（避免覆盖未保存代码）', 'info');
      return;
    }
    try {
      const res = await bridge.callTool<GitActionResult>('agy_git_line_action', {
        repoPath,
        relPath,
        hunkIndex: sel.hunkIndex,
        action,
        selectedOldLines: sel.selectedOldLines,
        selectedNewLines: sel.selectedNewLines,
        ignoreWhitespace: settings.diffIgnoreWhitespace,
      });
      if (!res.ok) throw new Error(res.message || res.stderr || 'Line action failed');
      setLineSelection(null);
      onMutated();
      await loadDiff(false, true);
      const actionLabel = action === 'stage' ? '已暂存选中行' : action === 'unstage' ? '已取消暂存选中行' : '已还原选中行';
      onToast(`${actionLabel} (${formatLineRangeLabel(sel)})`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleResolveConflict = async (blockIndex: number, choice: 'current' | 'incoming' | 'both') => {
    try {
      const res = await bridge.callTool<{ ok: boolean; remainingConflicts?: number; error?: string }>(
        'agy_git_resolve_conflict',
        { repoPath, relPath, blockIndex, choice },
      );
      if (!res.ok) throw new Error(res.error || 'Failed to resolve conflict');
      onMutated();
      await loadDiff();
      onToast(`Resolved conflict block #${blockIndex + 1} (${res.remainingConflicts ?? 0} remaining)`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleAIReview = async (targetNew: boolean) => {
    if (!diff) return;
    const view = getRightView();
    const curText = view ? view.state.doc.toString() : diff.modifiedContent;
    const hunkSummary =
      diff.hunks.length > 0
        ? diff.hunks.map((h) => `${h.header}\n${h.lines.join('\n')}`).join('\n\n')
        : curText.slice(0, 8000);

    const prompt = diff.conflicted
      ? `文件 ${absPath} 存在 Git 合并冲突，请分析冲突原因并给出推荐的最终合并代码：\n\`\`\`${diff.language}\n${curText.slice(0, 12000)}\n\`\`\``
      : `请审查文件 ${absPath}（基准 ${diff.baseRef}）的改动，指出潜在 Bug、边界条件与可改进之处：\n\`\`\`diff\n${hunkSummary.slice(0, 14000)}\n\`\`\``;

    const status = await bridge.sendMessageToAI(prompt, targetNew);
    onToast(
      status === 'sent'
        ? (targetNew ? '已在新对话发起 Diff 审查（不污染主线缓存）' : '已发送 Diff 到当前对话')
        : t(locale, 'copiedFallback'),
      'success',
    );
  };

  const handleQuoteRightSelection = async () => {
    const view = getRightView();
    if (!view || !diff) return;
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endLine = view.state.doc.lineAt(sel.to).number;
    const snippet =
      sel.from !== sel.to ? view.state.sliceDoc(sel.from, sel.to) : view.state.doc.lineAt(sel.head).text;
    const label = `${fileName}:${startLine}${endLine > startLine ? `-${endLine}` : ''}`;
    const payload = `File: ${absPath} (lines ${startLine}-${endLine})\n\`\`\`${diff.language}\n${snippet}\n\`\`\``;
    const status = await bridge.attachContextPill(label, payload);
    onToast(status === 'attached' ? `${t(locale, 'attachedPill')}: ${label}` : t(locale, 'copiedFallback'), 'success');
  };

  const handleQuoteHunk = async (h: DiffResult['hunks'][number]) => {
    const fence = '```';
    const label = `${fileName} Hunk #${h.index + 1} (L${h.newStart})`;
    const payload = `File: ${absPath}\n${fence}diff\n${h.header}\n${h.lines.join('\n')}\n${fence}`;
    const status = await bridge.attachContextPill(label, payload);
    onToast(status === 'attached' ? `${t(locale, 'attachedPill')}: ${label}` : t(locale, 'copiedFallback'), 'success');
  };

  const handleAskAiReviewHunk = async (h: DiffResult['hunks'][number]) => {
    const fence = '```';
    const endLine = h.newStart + Math.max(0, (h.newLines || 1) - 1);
    const prompt = `请审查以下 Diff 修改块（文件: ${absPath}，行 L${h.newStart}-L${endLine}），指出潜在问题或优化建议：\n${fence}diff\n${h.header}\n${h.lines.join('\n')}\n${fence}`;
    if (onAskAi) {
      onAskAi(prompt);
      return;
    }
    const status = await bridge.sendMessageToAI(prompt, false);
    onToast(status === 'sent' ? `已发送 Hunk #${h.index + 1} 给 AI 审查` : t(locale, 'copiedFallback'), 'success');
  };

  const handleKeyboardHunk = (action: 'stage' | 'revert') => {
    if (!diff || diff.conflicted || commitHash || diff.diffSource === 'commit' || compareLeftPath || mode !== 'working' || diff.hunks.length === 0) return;
    const curLine = getCurrentSourceLine() || 1;
    const hit = diff.hunks.find((h) => {
      const start = Math.max(1, h.newStart || h.oldStart || 1);
      const end = start + Math.max(1, h.newLines || 1);
      return curLine >= start - 2 && curLine <= end + 2;
    }) || diff.hunks[Math.min(activeChunkIdxRef.current, diff.hunks.length - 1)];
    if (!hit) return;
    if (action === 'stage') {
      void handleHunkAction(hit.index, 'stage');
    } else {
      onRequestConfirm({
        title: `确认还原修改块 #${hit.index + 1}`,
        message: `确定还原 ${fileName} 第 ${hit.newStart} 行附近的修改块吗？此块改动将无法恢复。`,
        confirmLabel: '确认还原',
        danger: true,
        onConfirm: () => handleHunkAction(hit.index, 'revert'),
      });
    }
  };

  handleSaveRef.current = handleSave;
  handleQuoteRightRef.current = handleQuoteRightSelection;
  handleKeyboardHunkRef.current = handleKeyboardHunk;

  useEffect(() => {
    const el = rootRef.current || toolbarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const syncWidth = (w: number) => {
      if (w <= 0) return;
      setCompactToolbar(w < 640);
      setContainerWidth(w);
      if (w >= NARROW_DIFF_THRESHOLD_PX) {
        setManualSplitOverride(false);
      }
    };
    syncWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? el.clientWidth;
      syncWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, diff?.absPath]);

  // Close more menu & diff context menu on outside click / Escape
  useEffect(() => {
    if (!moreMenuPos && !diffCtxMenu) return;
    const close = () => {
      setMoreMenuPos(null);
      setDiffCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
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
  }, [moreMenuPos, diffCtxMenu]);

  // Mount Split MergeView or Unified MergeView
  useEffect(() => {
    if (loading || !diff || !hostRef.current) return;
    if (diff.isBinary || diff.tooLarge) {
      setRulerMarks([]);
      return;
    }

    const initialModified =
      diff.editable && liveEditedDocRef.current !== null
        ? liveEditedDocRef.current
        : diff.editable && diff.draft && diff.draft.content !== diff.modifiedContent
          ? diff.draft.content
          : diff.modifiedContent;

    const sharedExtensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      bracketMatching(),
      search({ top: true }),
      getSearchPhrases(locale),
      buildInternalDragGuard(),
      EditorState.tabSize.of(settings.tabSize),
      ...(settings.wordWrap ? [EditorView.lineWrapping] : []),
      ...createEditorTheme(settings.syntaxTheme || 'github-dark-default', isDark, settings.fontSize),
      ...getLanguageExtension(diff.language),
    ];

    const effectiveEditable = Boolean(diff.editable && !swapped);
    const leftDoc = swapped ? initialModified : diff.baseContent;
    const rightDoc = swapped ? diff.baseContent : initialModified;

    const editableRightExtensions = [
      ...sharedExtensions,
      history(),
      indentOnInput(),
      buildInlineCommentsExtension(),
      ...buildCursorExtras({
        settings,
        language: diff.language,
        absPath,
        repoRoot: repoPath,
        largeFileMode: Boolean(diff.largeFileMode),
        disableScrollPastEnd: true,
      }),
      Prec.highest(
        keymap.of([
          {
            key: 'Mod-w',
            run: () => {
              onCloseSelfRef.current?.();
              return true;
            },
          },
          {
            key: 'Mod-s',
            run: () => {
              if (effectiveEditable) void handleSaveRef.current(false);
              return true;
            },
          },
          {
            key: 'Mod-l',
            run: () => {
              void handleQuoteRightRef.current();
              return true;
            },
          },
          {
            key: 'Mod-Shift-m',
            run: () => {
              openInlineCommentAtSelectionRef.current();
              return true;
            },
          },
          {
            key: 'Alt-F5',
            run: () => {
              jumpChunkRef.current(1);
              return true;
            },
          },
          {
            key: 'Shift-Alt-F5',
            run: () => {
              jumpChunkRef.current(-1);
              return true;
            },
          },
          {
            key: 'Alt-ArrowDown',
            run: () => {
              if (!onNavigateDiffFileRef.current) return false;
              onNavigateDiffFileRef.current(1);
              return true;
            },
          },
          {
            key: 'Alt-ArrowUp',
            run: () => {
              if (!onNavigateDiffFileRef.current) return false;
              onNavigateDiffFileRef.current(-1);
              return true;
            },
          },
          {
            key: 'Mod-Alt-s',
            run: () => {
              handleKeyboardHunkRef.current('stage');
              return true;
            },
          },
          {
            key: 'Mod-Alt-z',
            run: () => {
              handleKeyboardHunkRef.current('revert');
              return true;
            },
          },
        ]),
      ),
      keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      EditorView.editable.of(effectiveEditable),
      EditorState.readOnly.of(!effectiveEditable),
      EditorView.updateListener.of((update) => {
        if (update.geometryChanged || update.docChanged) {
          scheduleRecomputeRuler(diff);
        } else if (update.selectionSet) {
          const sel = update.state.selection.main;
          const head = sel.head;
          const sc = getScrollContainer();
          const totalH = Math.max(1, sc?.scrollHeight ?? 0, update.view.contentHeight);
          const block = update.view.lineBlockAt(head);
          setCursorPct(Math.max(0, Math.min(99.5, (block.top / totalH) * 100)));
          if (!swapped && !commitHash && diff.diffSource !== 'commit' && !compareLeftPath && !diff.conflicted && (mode === 'working' || mode === 'staged')) {
            const doc = update.state.doc;
            const s = doc.lineAt(sel.from).number;
            const endPos = sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
            const e = doc.lineAt(endPos).number;
            setLineSelection(computeSelectedHunkLines(diff, 'right', s, e));
          } else {
            setLineSelection(null);
          }
        }
        if (!update.docChanged || !effectiveEditable) return;
        const text = update.state.doc.toString();
        const isDirty = text !== origModifiedRef.current;
        liveEditedDocRef.current = isDirty ? text : null;
        setDirty(isDirty);
        dirtyRef.current = isDirty;
        onDirtyChange(isDirty);

        if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = window.setTimeout(() => {
          if (text !== origModifiedRef.current) {
            void bridge
              .callTool('agy_draft_save', {
                absPath,
                content: text,
                baseSha256: shaRef.current,
              })
              .catch(() => {});
          } else {
            void bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
          }
        }, 800);
      }),
    ];

    setLineSelection(null);
    const collapseConfig = settings.diffCollapseUnchanged ? { margin: 3, minSize: 4 } : undefined;
    const scrollKey = `${diff.absPath}:${diff.baseRef}:${diff.mode}:${commitHash || ''}:${effectiveDiffLayout}`;

    if (effectiveDiffLayout === 'split') {
      const hostEl = hostRef.current;
      const mv = new MergeView({
        parent: hostEl,
        orientation: 'a-b',
        gutter: true,
        collapseUnchanged: collapseConfig,
        a: {
          doc: leftDoc,
          extensions: [
            ...sharedExtensions,
            EditorView.editable.of(false),
            EditorState.readOnly.of(true),
            EditorView.updateListener.of((update) => {
              if (!update.selectionSet) return;
              if (!swapped && !commitHash && diff.diffSource !== 'commit' && !compareLeftPath && !diff.conflicted && (mode === 'working' || mode === 'staged')) {
                const sel = update.state.selection.main;
                const doc = update.state.doc;
                const s = doc.lineAt(sel.from).number;
                const endPos = sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
                const e = doc.lineAt(endPos).number;
                setLineSelection(computeSelectedHunkLines(diff, 'left', s, e));
              } else {
                setLineSelection(null);
              }
            }),
          ],
        },
        b: {
          doc: rightDoc,
          extensions: editableRightExtensions,
        },
      });
      mergeRef.current = mv;
      unifiedRef.current = null;
      const sc = mv.dom;
      const onScroll = () => syncViewportFromScroll();
      sc.addEventListener('scroll', onScroll, { passive: true });
      hostEl.addEventListener('scroll', onScroll, { passive: true, capture: true });
      const ro = new ResizeObserver(() => scheduleRecomputeRuler(diff));
      ro.observe(sc);
      ro.observe(mv.b.contentDOM);

      let raf2 = 0;
      const raf = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          const totalH = Math.max(1, mv.dom.scrollHeight, mv.b.contentHeight);
          const marks = computeMarksFromMergeView(mv, totalH);
          setRulerMarks(marks);
          setActiveChunkIdx(0);
          if (scrolledKeyRef.current !== scrollKey) {
            scrolledKeyRef.current = scrollKey;
            const firstLine = marks[0]?.targetLine || diff.hunks[0]?.newStart || diff.hunks[0]?.oldStart || 0;
            if (firstLine > 1) {
              scrollToLineBuffered(firstLine, 0.25);
            } else {
              recomputeRuler(diff);
            }
          } else {
            recomputeRuler(diff);
          }
        });
      });

      return () => {
        cancelAnimationFrame(raf);
        if (raf2) cancelAnimationFrame(raf2);
        sc.removeEventListener('scroll', onScroll);
        hostEl.removeEventListener('scroll', onScroll, true);
        ro.disconnect();
        if (dirtyRef.current && effectiveEditable) {
          liveEditedDocRef.current = mv.b.state.doc.toString();
        }
        mv.destroy();
        mergeRef.current = null;
      };
    } else {
      const hostEl = hostRef.current;
      const view = new EditorView({
        parent: hostEl,
        state: EditorState.create({
          doc: rightDoc,
          extensions: [
            ...editableRightExtensions,
            unifiedMergeView({
              original: leftDoc,
              mergeControls: false,
              highlightChanges: true,
              gutter: true,
              collapseUnchanged: collapseConfig,
            }),
          ],
        }),
      });
      unifiedRef.current = view;
      mergeRef.current = null;
      const sc = view.scrollDOM;
      const onScroll = () => syncViewportFromScroll();
      sc.addEventListener('scroll', onScroll, { passive: true });
      hostEl.addEventListener('scroll', onScroll, { passive: true, capture: true });
      const ro = new ResizeObserver(() => scheduleRecomputeRuler(diff));
      ro.observe(sc);
      ro.observe(view.contentDOM);

      let raf2 = 0;
      const raf = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          const totalH = Math.max(1, view.scrollDOM.scrollHeight, view.contentHeight);
          const marks = computeMarksFromHunks(diff, view, totalH);
          setRulerMarks(marks);
          setActiveChunkIdx(0);
          if (scrolledKeyRef.current !== scrollKey) {
            scrolledKeyRef.current = scrollKey;
            const firstLine = marks[0]?.targetLine || diff.hunks[0]?.newStart || diff.hunks[0]?.oldStart || 0;
            if (firstLine > 1) {
              scrollToLineBuffered(firstLine, 0.25);
            } else {
              recomputeRuler(diff);
            }
          } else {
            recomputeRuler(diff);
          }
        });
      });

      return () => {
        cancelAnimationFrame(raf);
        if (raf2) cancelAnimationFrame(raf2);
        sc.removeEventListener('scroll', onScroll);
        hostEl.removeEventListener('scroll', onScroll, true);
        ro.disconnect();
        if (dirtyRef.current && effectiveEditable) {
          liveEditedDocRef.current = view.state.doc.toString();
        }
        view.destroy();
        unifiedRef.current = null;
      };
    }
  }, [
    loading,
    diff?.absPath,
    diff?.sha256,
    diff?.baseRef,
    diff?.mode,
    compareLeftPath,
    commitHash,
    swapped,
    isDark,
    locale,
    effectiveDiffLayout,
    settings.diffCollapseUnchanged,
    settings.fontSize,
    settings.wordWrap,
    settings.indentRainbow,
    settings.indentGuides,
    settings.syntaxTheme,
  ]);

  const scrubRulerAtClientY = (clientY: number) => {
    const ruler = rulerRef.current;
    const sc = getScrollContainer();
    if (!ruler || !sc) return;
    const rect = ruler.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    sc.scrollTop = ratio * maxScroll;
    syncViewportFromScroll();
  };

  const handleRulerMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    rulerDragCleanupRef.current?.();
    scrubRulerAtClientY(e.clientY);
    const onMove = (ev: MouseEvent) => scrubRulerAtClientY(ev.clientY);
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      rulerDragCleanupRef.current = null;
    };
    rulerDragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  if (loading) {
    return <div class="empty-editor">Loading diff for {fileName}...</div>;
  }

  if (!diff) {
    return <div class="empty-editor">Failed to load diff</div>;
  }

  const openMoreMenu = (e: MouseEvent) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const menuW = 210;
    const x = Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8));
    const y = Math.min(rect.bottom + 4, window.innerHeight - 190);
    setMoreMenuPos((prev) => (prev ? null : { x, y }));
  };

  const approxBytes = Math.max(diff.baseContent.length, diff.modifiedContent.length);

  return (
    <div ref={rootRef} class="diff-editor-root" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {/* Minimal Cursor-style Diff Breadcrumb Bar */}
      <div ref={toolbarRef} class={`editor-toolbar ${compactToolbar ? 'toolbar-compact' : ''}`}>
        <div class="breadcrumb" data-tip={absPath}>
          <span>{relPath}</span>
          <span
            class={`kbd ${diff.diffSource === 'commit' ? 'diff-source-commit-badge' : ''}`}
            data-tip={
              diff.diffSource === 'commit' && diff.resolvedCommitMessage
                ? `该文件已提交 (${diff.resolvedCommitHash?.slice(0, 7)})：${diff.resolvedCommitMessage}`
                : undefined
            }
          >
            {commitHash
              ? `${commitHash.slice(0, 7)}~1 ↔ ${commitHash.slice(0, 7)}`
              : diff.diffSource === 'commit' && diff.resolvedCommitHash
                ? `已提交 · ${diff.resolvedCommitHash.slice(0, 7)}`
                : diff.diffSource === 'staged'
                  ? 'HEAD ↔ 已暂存'
                  : `${diff.baseRef} ↔ ${diff.editable ? '工作区' : diff.mode}`}
          </span>
          {dirty && <span style={{ color: 'var(--warning)' }}>●</span>}
        </div>

        <div class="editor-toolbar-actions">
          {onNavigateDiffFile && diffFileCounter && diffFileCounter.total > 1 && (
            <span class="diff-nav-pill" data-tip="切换上一个/下一个修改文件 (Alt+↑ / Alt+↓)">
              <button class="icon-btn" style={{ width: '18px', minWidth: '18px', height: '18px', padding: 0 }} onClick={() => onNavigateDiffFile(-1)} data-tip="上一个修改文件 (Alt+↑)">‹</button>
              <span class="diff-nav-count">{diffFileCounter.current}/{diffFileCounter.total}</span>
              <button class="icon-btn" style={{ width: '18px', minWidth: '18px', height: '18px', padding: 0 }} onClick={() => onNavigateDiffFile(1)} data-tip="下一个修改文件 (Alt+↓)">›</button>
            </span>
          )}
          {rulerMarks.length > 0 && (
            <span class="diff-nav-pill" data-tip="变更导航 (Alt+F5 / Shift+Alt+F5)">
              <button class="icon-btn" style={{ width: '18px', minWidth: '18px', height: '18px', padding: 0 }} onClick={() => jumpToChunk(-1)} data-tip="上一处修改 (Shift+Alt+F5)">↑</button>
              <span class="diff-nav-count">{Math.min(activeChunkIdx + 1, rulerMarks.length)}/{rulerMarks.length}</span>
              <button class="icon-btn" style={{ width: '18px', minWidth: '18px', height: '18px', padding: 0 }} onClick={() => jumpToChunk(1)} data-tip="下一处修改 (Alt+F5)">↓</button>
            </span>
          )}
          {compareLeftPath && diff && (
            <button
              type="button"
              class="btn-secondary diff-hunk-quick-btn"
              data-tip="让 Antigravity 参照左侧文件的代码风格与结构重构对齐右侧文件"
              onClick={async () => {
                const leftName = compareLeftPath.split(/[\\/]/).pop() || compareLeftPath;
                const prompt = `请参照左侧基准文件 \`${compareLeftPath}\`（${leftName}）的编码风格、架构模式与规范，重构并对齐右侧文件 \`${absPath}\`（${fileName}），同时保留右侧文件自身的业务语义。`;
                const status = await bridge.sendMessageToAI(prompt, false);
                onToast(status === 'sent' ? '已发送「按左风格对齐右」指令给 Antigravity' : t(locale, 'copiedFallback'), 'success');
              }}
            >
              <SparklesIcon size={11} />
              <span>按左风格对齐右</span>
            </button>
          )}
          {!diff.conflicted && diff.hunks.length > 0 && !commitHash && diff.diffSource !== 'commit' && !compareLeftPath && !swapped && (() => {
            const focusedHunk = diff.hunks[Math.min(activeChunkIdx, diff.hunks.length - 1)] || diff.hunks[0];
            if (!focusedHunk) return null;
            const effectiveMode = diff.diffSource === 'staged' ? 'staged' : mode;
            return (
              <span class="diff-focused-hunk-actions">
                {effectiveMode === 'working' && (
                  <>
                    <button
                      class="btn-secondary diff-hunk-quick-btn"
                      data-tip={`暂存当前聚焦修改块 (#${focusedHunk.index + 1}, 第 ${focusedHunk.newStart} 行)`}
                      onClick={() => void handleHunkAction(focusedHunk.index, 'stage')}
                    >
                      <PlusIcon size={11} />
                      <span>暂存此块</span>
                    </button>
                    <button
                      class="btn-secondary diff-hunk-quick-btn danger"
                      data-tip={`还原当前聚焦修改块 (#${focusedHunk.index + 1}, 第 ${focusedHunk.newStart} 行)`}
                      onClick={() =>
                        onRequestConfirm({
                          title: `确认还原修改块 #${focusedHunk.index + 1}`,
                          message: `确定还原 ${fileName} 第 ${focusedHunk.newStart} 行附近的修改块吗？此块改动将无法恢复。`,
                          confirmLabel: '确认还原',
                          danger: true,
                          onConfirm: () => handleHunkAction(focusedHunk.index, 'revert'),
                        })
                      }
                    >
                      <UndoIcon size={11} />
                      <span>还原此块</span>
                    </button>
                    {!compactToolbar && (
                      <button
                        class="btn-secondary diff-hunk-quick-btn"
                        data-tip={`问 AI 审查当前修改块 (#${focusedHunk.index + 1})`}
                        onClick={() => void handleAskAiReviewHunk(focusedHunk)}
                      >
                        <SparklesIcon size={11} />
                        <span>问 AI</span>
                      </button>
                    )}
                  </>
                )}
                {effectiveMode === 'staged' && (
                  <button
                    class="btn-secondary diff-hunk-quick-btn"
                    data-tip={`取消暂存当前聚焦修改块 (#${focusedHunk.index + 1})`}
                    onClick={() => void handleHunkAction(focusedHunk.index, 'unstage')}
                  >
                    <MinusIcon size={11} />
                    <span>取消暂存此块</span>
                  </button>
                )}
              </span>
            );
          })()}
          {diff.editable && !swapped && dirty && (
            <button
              class="btn-primary editor-save-pill"
              data-tip={t(locale, 'saveTip')}
              disabled={saving}
              onClick={() => void handleSave(false)}
            >
              {saving ? t(locale, 'saving') : t(locale, 'save')}
            </button>
          )}
          {onToggleViewed && (
            <button
              class={`btn-secondary ${isViewed ? 'diff-viewed-active' : ''}`}
              style={{ height: '20px', fontSize: '10.5px', padding: '0 7px' }}
              data-tip="标记当前文件是否已审阅"
              onClick={onToggleViewed}
            >
              {isViewed ? '✓ ' : ''}已审阅{typeof viewedCount === 'number' && diffFileCounter && diffFileCounter.total > 0 ? ` ${viewedCount}/${diffFileCounter.total}` : ''}
            </button>
          )}
          {fileComments.length > 0 && (
            <button
              type="button"
              class={`ed-comment-pill${commentListPos ? ' is-open' : ''}`}
              data-tip={`查看此文件的 ${fileComments.length} 条行内评审批注`}
              onClick={(e) => {
                if (commentListPos) {
                  setCommentListPos(null);
                  return;
                }
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setCommentDraft(null);
                setCommentListPos({ x: rect.left, y: rect.bottom + 6 });
              }}
            >
              <CommentBubbleIcon size={11} />
              <span>{fileComments.length}</span>
            </button>
          )}
          {!compactToolbar && (
            <>
              <button
                class={`icon-btn ${swapped ? 'active' : ''}`}
                data-tip={swapped ? '还原左右对比顺序' : '左右互换 (Swap Left/Right，只读预览)'}
                onClick={() => setSwapped((v) => !v)}
              >
                ⇄
              </button>
              <button
                class={`icon-btn ${effectiveDiffLayout === 'split' ? 'active' : ''}`}
                data-tip={t(locale, 'diffLayoutTip')}
                onClick={toggleDiffLayout}
              >
                <SplitHIcon size={13} />
              </button>
              <button
                class="icon-btn"
                data-tip={t(locale, 'aiReviewDiff')}
                onClick={() => void handleAIReview(false)}
              >
                <SparklesIcon size={13} />
              </button>
            </>
          )}
          {onToggleZenReview && (
            <button
              type="button"
              class={`icon-btn zen-review-toggle-btn ${zenReview ? 'active' : ''}`}
              data-tip={zenReview ? t(locale, 'zenReviewExit') : t(locale, 'zenReviewEnter')}
              onClick={onToggleZenReview}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                {zenReview ? (
                  <>
                    <path d="M6 2.5v3.5H2.5" />
                    <path d="M10 2.5v3.5h3.5" />
                    <path d="M6 13.5V10H2.5" />
                    <path d="M10 13.5V10h3.5" />
                  </>
                ) : (
                  <>
                    <path d="M2.5 6V2.5H6" />
                    <path d="M13.5 6V2.5H10" />
                    <path d="M2.5 10v3.5H6" />
                    <path d="M13.5 10v3.5H10" />
                  </>
                )}
              </svg>
            </button>
          )}
          <button
            class={`icon-btn ${moreMenuPos ? 'active' : ''}`}
            data-tip="更多 Diff 选项（折叠未改行 / 忽略空白 / 新对话 Review / 打开源文件）"
            onClick={openMoreMenu}
          >
            ···
          </button>
        </div>
      </div>

      {/* Large File Performance Mode Banner */}
      {diff.largeFileMode && !diff.tooLarge && !largeBannerDismissed && (
        <div class="large-file-banner">
          <span>
            大文件 Diff 性能模式（{(approxBytes / (1024 * 1024)).toFixed(1)} MB
            {diff.superLongLine ? ' · 含超长单行' : ''}）：已自动关闭装饰扩展以保持流畅
          </span>
          <button
            type="button"
            class="icon-btn"
            style={{ width: '18px', height: '18px', fontSize: '12px' }}
            data-tip="关闭提示"
            onClick={() => setLargeBannerDismissed(true)}
          >
            ×
          </button>
        </div>
      )}

      {/* Disk Conflict Banner */}
      {diskConflict && (
        <div class="inline-banner danger">
          <span>{t(locale, 'diskConflictTitle')}</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              class="btn-primary"
              onClick={async () => {
                await bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
                liveEditedDocRef.current = null;
                await loadDiff(false);
              }}
            >
              {t(locale, 'reloadDisk')}
            </button>
            <button
              class="btn-danger"
              onClick={() =>
                onRequestConfirm({
                  title: '确认强制覆盖磁盘文件',
                  message: `磁盘上的 "${fileName}" 已被外部修改，确认强制用当前 Diff 编辑内容覆盖吗？`,
                  confirmLabel: '强制覆盖',
                  danger: true,
                  onConfirm: () => handleSave(true),
                })
              }
            >
              {t(locale, 'overwriteDisk')}
            </button>
          </div>
        </div>
      )}

      {/* Visual Conflict Resolver Bar */}
      {diff.conflicted && (
        <div class="conflict-bar">
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <AlertTriangleIcon size={13} />
            <span>{t(locale, 'mergeConflicts')} ({diff.conflicts.length})</span>
          </strong>
          <button
            type="button"
            class={mergeWorkbenchOpen ? 'btn-primary' : 'btn-secondary'}
            style={{ height: '21px', fontSize: '11px', padding: '0 8px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            onClick={() => setMergeWorkbenchOpen((v) => !v)}
          >
            {!mergeWorkbenchOpen && <ScaleIcon size={12} />}
            <span>{mergeWorkbenchOpen ? (locale === 'zh-CN' ? '返回普通 Diff' : 'Back to Diff') : (locale === 'zh-CN' ? '三栏合并工作台' : '3-Way Merge')}</span>
          </button>
          {diff.conflicts.length > 0 && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px', padding: '0 6px' }}
                data-tip="跳转到上一个冲突块"
                onClick={() => {
                  const cur = getCurrentSourceLine() || 1;
                  const prev = [...diff.conflicts].reverse().find((b) => b.startLine < cur) || diff.conflicts[diff.conflicts.length - 1];
                  if (prev) scrollToLineBuffered(prev.startLine, 0.25);
                }}
              >
                ↑
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px', padding: '0 6px' }}
                data-tip="跳转到下一个冲突块"
                onClick={() => {
                  const cur = getCurrentSourceLine() || 1;
                  const next = diff.conflicts.find((b) => b.startLine > cur) || diff.conflicts[0];
                  if (next) scrollToLineBuffered(next.startLine, 0.25);
                }}
              >
                ↓
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() =>
                  onRequestConfirm({
                    title: '全部保留本地版本',
                    message: `确定将 "${fileName}" 中的全部 ${diff.conflicts.length} 个冲突块统一保留为本地 (Current) 版本吗？`,
                    confirmLabel: '全部保留本地',
                    danger: true,
                    onConfirm: async () => {
                      try {
                        const res = await bridge.callTool<{ ok: boolean; error?: string }>('agy_git_resolve_conflict', {
                          repoPath,
                          relPath,
                          blockIndex: -1,
                          choice: 'current',
                          resolveAll: true,
                        });
                        if (res && res.ok === false) throw new Error(res.error || '解决冲突失败');
                        onToast('已全部保留本地版本', 'success');
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : String(err), 'error');
                      } finally {
                        onMutated();
                        await loadDiff();
                      }
                    },
                  })
                }
              >
                全部保留本地
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() =>
                  onRequestConfirm({
                    title: '全部采纳传入版本',
                    message: `确定将 "${fileName}" 中的全部 ${diff.conflicts.length} 个冲突块统一采纳为传入 (Incoming) 版本吗？`,
                    confirmLabel: '全部采纳传入',
                    danger: true,
                    onConfirm: async () => {
                      try {
                        const res = await bridge.callTool<{ ok: boolean; error?: string }>('agy_git_resolve_conflict', {
                          repoPath,
                          relPath,
                          blockIndex: -1,
                          choice: 'incoming',
                          resolveAll: true,
                        });
                        if (res && res.ok === false) throw new Error(res.error || '解决冲突失败');
                        onToast('已全部采纳传入版本', 'success');
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : String(err), 'error');
                      } finally {
                        onMutated();
                        await loadDiff();
                      }
                    },
                  })
                }
              >
                全部采纳传入
              </button>
            </div>
          )}
          {diff.conflicts.map((blk) => (
            <div key={blk.index} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <span class="kbd" style={{ cursor: 'pointer' }} onClick={() => scrollToLineBuffered(blk.startLine, 0.25)}>
                #{blk.index + 1} L{blk.startLine}
              </span>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() => void handleResolveConflict(blk.index, 'current')}
              >
                {t(locale, 'acceptCurrent')}
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() => void handleResolveConflict(blk.index, 'incoming')}
              >
                {t(locale, 'acceptIncoming')}
              </button>
              <button
                class="btn-secondary"
                style={{ height: '21px', fontSize: '11px' }}
                onClick={() => void handleResolveConflict(blk.index, 'both')}
              >
                {t(locale, 'acceptBoth')}
              </button>
            </div>
          ))}
          <button
            class="btn-success"
            style={{ height: '22px', fontSize: '11px', marginLeft: 'auto' }}
            onClick={async () => {
              try {
                const res = await bridge.callTool<GitActionResult>('agy_git_stage', { repoPath, relPaths: [relPath] });
                if (res && res.ok === false) throw new Error(res.message || res.stderr || '暂存失败');
                onMutated();
                await loadDiff(false, true);
                onToast('已标记冲突解决并暂存', 'success');
              } catch (err) {
                onToast(err instanceof Error ? err.message : String(err), 'error');
              }
            }}
          >
            <CheckIcon size={12} />
            <span>{t(locale, 'markResolved')}</span>
          </button>
          <button
            class="btn-primary"
            style={{ height: '22px', fontSize: '11px' }}
            onClick={() => void handleAIReview(false)}
          >
            <SparklesIcon size={12} />
            <span>AI 解冲突</span>
          </button>
        </div>
      )}

      {/* Dynamic Line-Selection Action Bar (zero height when no lines selected) */}
      {!diff.conflicted && lineSelection && !commitHash && diff.diffSource !== 'commit' && !compareLeftPath && !swapped && (mode === 'working' || mode === 'staged') && (
        <div class="hunk-bar diff-line-only-bar">
          <span class="diff-line-action-bar">
            <span class="diff-line-range-label">已选 {formatLineRangeLabel(lineSelection)}</span>
            {mode === 'working' ? (
              <>
                <button
                  class="btn-secondary diff-line-action-btn"
                  data-tip={`暂存选中行 (${formatLineRangeLabel(lineSelection)})`}
                  onClick={() => void handleLineAction('stage', lineSelection)}
                >
                  <PlusIcon size={11} />
                  <span>暂存选中行</span>
                </button>
                <button
                  class="btn-secondary diff-line-action-btn danger"
                  data-tip={`还原选中行 (${formatLineRangeLabel(lineSelection)})`}
                  onClick={() =>
                    onRequestConfirm({
                      title: `确认还原选中行 (${formatLineRangeLabel(lineSelection)})`,
                      message: `确定还原 ${fileName} 中选中的改动行（${formatLineRangeLabel(lineSelection)}）吗？此部分未提交改动将无法恢复。`,
                      confirmLabel: '确认还原',
                      danger: true,
                      onConfirm: () => handleLineAction('revert', lineSelection),
                    })
                  }
                >
                  <UndoIcon size={11} />
                  <span>还原选中行</span>
                </button>
              </>
            ) : (
              <button
                class="btn-secondary diff-line-action-btn"
                data-tip={`取消暂存选中行 (${formatLineRangeLabel(lineSelection)})`}
                onClick={() => void handleLineAction('unstage', lineSelection)}
              >
                <MinusIcon size={11} />
                <span>取消暂存选中行</span>
              </button>
            )}
          </span>
        </div>
      )}

      {/* Diff Editor Stage + Right-Edge Overview Ruler */}
      {diff.conflicted && mergeWorkbenchOpen ? (
        <MergeWorkbench
          locale={locale}
          fileName={fileName}
          content={diff.modifiedContent}
          saving={saving}
          onSaveResolved={async (mergedContent, alsoStage) => {
            setSaving(true);
            try {
              const wRes = await bridge.callTool<{ ok: boolean; error?: string }>('agy_fs_write_file', {
                absPath,
                content: mergedContent,
                force: true,
              });
              if (!wRes?.ok) throw new Error(wRes?.error || '写入合并结果失败');
              if (alsoStage) {
                await bridge.callTool('agy_git_stage', { repoPath, relPaths: [relPath] });
              }
              setMergeWorkbenchOpen(false);
              onToast(
                locale === 'zh-CN' ? `已保存合并结果并暂存 ${fileName}` : `Saved & staged resolved ${fileName}`,
                'success',
              );
              onMutated();
              await loadDiff();
            } catch (err) {
              onToast(err instanceof Error ? err.message : String(err), 'error');
            } finally {
              setSaving(false);
            }
          }}
          onExit={() => setMergeWorkbenchOpen(false)}
        />
      ) : diff.isBinary ? (
        <div class="empty-editor">{t(locale, 'readOnlyBinary')}</div>
      ) : diff.tooLarge ? (
        <div class="empty-editor">
          <div class="agy-error-card">
            <div class="agy-error-title">
              {diff.superLongLine ? `检测到超长压缩单行：${fileName}` : `超大文件 Diff：${fileName}`}
            </div>
            <div class="agy-error-msg">
              文件超过 10 MB 或含超长单行（&gt; 50,000 字符），默认不自动渲染 Diff；仍可强制以纯文本轻量模式加载（上限 25 MB）。
            </div>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
              <button class="btn-primary" onClick={() => void loadDiff(false, false, true)}>
                仍然加载
              </button>
              <button class="btn-secondary" onClick={() => onOpenSource(getCurrentSourceLine())}>
                打开源文件
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div class="diff-stage-wrap">
          <div
            ref={hostRef}
            class="editor-stage cm-host-wrap diff-editor-stage"
            onContextMenu={(e) => {
              if (commitHash || diff.diffSource === 'commit' || compareLeftPath || diff.conflicted || swapped || (mode !== 'working' && mode !== 'staged') || diff.hunks.length === 0) return;
              const isLeftPane = Boolean(mergeRef.current?.a.dom.contains(e.target as Node));
              const view = isLeftPane ? mergeRef.current!.a : getRightView();
              if (!view) return;
              const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
              if (pos === null) return;
              const doc = view.state.doc;
              const clickedLn = doc.lineAt(pos).number;
              const sel = view.state.selection.main;
              const selStart = doc.lineAt(sel.from).number;
              const selEndPos = sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
              const selEnd = doc.lineAt(selEndPos).number;
              const useSel = sel.to > sel.from && clickedLn >= selStart && clickedLn <= selEnd;
              const side: 'left' | 'right' = isLeftPane ? 'left' : 'right';
              const lineSel = computeSelectedHunkLines(diff, side, useSel ? selStart : clickedLn, useSel ? selEnd : clickedLn);
              const hit =
                lineSel && lineSel.hunkIndex !== undefined
                  ? diff.hunks.find((h) => h.index === lineSel.hunkIndex)
                  : diff.hunks.find((h) => {
                      const start = Math.max(1, (isLeftPane ? h.oldStart : h.newStart) || h.oldStart || 1);
                      const len = Math.max(1, (isLeftPane ? h.oldLines : h.newLines) || 1);
                      return clickedLn >= start - 2 && clickedLn <= start + len + 2;
                    });
              if (!hit) return;
              e.preventDefault();
              setDiffCtxMenu({
                x: Math.min(e.clientX, Math.max(8, window.innerWidth - 230)),
                y: Math.min(e.clientY, Math.max(8, window.innerHeight - 210)),
                hunkIndex: hit.index,
                lineSel,
              });
            }}
          />
          <div
            ref={rulerRef}
            class="diff-overview-ruler"
            onMouseDown={handleRulerMouseDown}
          >
            <div
              class="diff-ruler-viewport"
              style={{ top: `${viewport.top}%`, height: `${viewport.height}%` }}
            />
            {rulerMarks.map((m, idx) => (
              <div
                key={m.id}
                class={`diff-ruler-mark ${m.kind}`}
                style={{ top: `${m.topPct}%`, height: `${m.heightPct}%` }}
                data-tip={`L${m.targetLine} · +${m.addCount} / -${m.delCount}`}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  setActiveChunkIdx(idx);
                  scrollToLineBuffered(m.targetLine, 0.25);
                }}
              />
            ))}
            <div class="diff-ruler-cursor" style={{ top: `${cursorPct}%` }} />
          </div>
        </div>
      )}

      {/* Right-click Line & Hunk Action Menu */}
      {diffCtxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${diffCtxMenu.x}px`, top: `${diffCtxMenu.y}px`, minWidth: '210px' }}
            onClick={(e) => e.stopPropagation()}
          >
            {diffCtxMenu.lineSel && (
              <>
                {mode === 'working' ? (
                  <>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        const sel = diffCtxMenu.lineSel!;
                        setDiffCtxMenu(null);
                        void handleLineAction('stage', sel);
                      }}
                    >
                      <PlusIcon size={12} />
                      <span>暂存选中行 ({formatLineRangeLabel(diffCtxMenu.lineSel)})</span>
                    </button>
                    <button
                      class="context-menu-item danger"
                      onClick={() => {
                        const sel = diffCtxMenu.lineSel!;
                        setDiffCtxMenu(null);
                        onRequestConfirm({
                          title: `确认还原选中行 (${formatLineRangeLabel(sel)})`,
                          message: `确定还原 ${fileName} 中选中的改动行（${formatLineRangeLabel(sel)}）吗？此部分未提交改动将无法恢复。`,
                          confirmLabel: '确认还原',
                          danger: true,
                          onConfirm: () => handleLineAction('revert', sel),
                        });
                      }}
                    >
                      <UndoIcon size={12} />
                      <span>还原选中行 ({formatLineRangeLabel(diffCtxMenu.lineSel)})</span>
                    </button>
                  </>
                ) : (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      const sel = diffCtxMenu.lineSel!;
                      setDiffCtxMenu(null);
                      void handleLineAction('unstage', sel);
                    }}
                  >
                    <MinusIcon size={12} />
                    <span>取消暂存选中行 ({formatLineRangeLabel(diffCtxMenu.lineSel)})</span>
                  </button>
                )}
                <div class="context-menu-sep" />
              </>
            )}
            <button
              class="context-menu-item"
              onClick={() => {
                const h = diff.hunks.find((item) => item.index === diffCtxMenu.hunkIndex);
                setDiffCtxMenu(null);
                if (h) void handleAskAiReviewHunk(h);
              }}
            >
              <SparklesIcon size={12} />
              <span>问 AI 审查此块 (#{diffCtxMenu.hunkIndex + 1})</span>
            </button>
            <button
              type="button"
              class="context-menu-item"
              onClick={() => {
                const pos = { x: diffCtxMenu.x, y: diffCtxMenu.y };
                setDiffCtxMenu(null);
                openInlineCommentAtSelection(pos);
              }}
            >
              <CommentBubbleIcon size={12} />
              <span>添加行内评审批注 (⌘⇧M)</span>
            </button>
            {onToggleZenReview && (
              <button
                class="context-menu-item"
                onClick={() => {
                  setMoreMenuPos(null);
                  onToggleZenReview();
                }}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M2.5 6V2.5H6M13.5 6V2.5H10M2.5 10v3.5H6M13.5 10v3.5H10" />
                </svg>
                <span>{zenReview ? t(locale, 'zenReviewExit') : t(locale, 'zenReviewEnter')}</span>
              </button>
            )}
            <div class="context-menu-sep" />
            {mode === 'working' ? (
              <>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    const idx = diffCtxMenu.hunkIndex;
                    setDiffCtxMenu(null);
                    void handleHunkAction(idx, 'stage');
                  }}
                >
                  <PlusIcon size={12} />
                  <span>暂存当前修改块 (#{diffCtxMenu.hunkIndex + 1})</span>
                </button>
                <button
                  class="context-menu-item danger"
                  onClick={() => {
                    const idx = diffCtxMenu.hunkIndex;
                    setDiffCtxMenu(null);
                    onRequestConfirm({
                      title: `确认还原修改块 #${idx + 1}`,
                      message: `确定还原 ${fileName} 修改块 #${idx + 1} 吗？此块改动将无法恢复。`,
                      confirmLabel: '确认还原',
                      danger: true,
                      onConfirm: () => handleHunkAction(idx, 'revert'),
                    });
                  }}
                >
                  <UndoIcon size={12} />
                  <span>还原当前修改块 (#{diffCtxMenu.hunkIndex + 1})</span>
                </button>
              </>
            ) : (
              <button
                class="context-menu-item"
                onClick={() => {
                  const idx = diffCtxMenu.hunkIndex;
                  setDiffCtxMenu(null);
                  void handleHunkAction(idx, 'unstage');
                }}
              >
                <MinusIcon size={12} />
                <span>取消暂存修改块 (#{diffCtxMenu.hunkIndex + 1})</span>
              </button>
            )}
          </div>,
          document.body,
        )}

      {/* Portaled Diff More Menu */}
      {moreMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${moreMenuPos.x}px`, top: `${moreMenuPos.y}px`, minWidth: '200px' }}
            onClick={(e) => e.stopPropagation()}
          >
            {compactToolbar && (
              <>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setMoreMenuPos(null);
                    setSwapped((v) => !v);
                  }}
                >
                  <span>⇄ {swapped ? '还原左右对比' : '左右互换 (只读)'}</span>
                </button>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setMoreMenuPos(null);
                    toggleDiffLayout();
                  }}
                >
                  <SplitHIcon size={12} />
                  <span>{effectiveDiffLayout === 'split' ? '切换为单栏 Diff' : '切换为分栏 Diff'}</span>
                </button>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setMoreMenuPos(null);
                    void handleAIReview(false);
                  }}
                >
                  <SparklesIcon size={12} />
                  <span>{t(locale, 'aiReviewDiff')}</span>
                </button>
                <div class="context-menu-sep" />
              </>
            )}
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                onUpdateSettings({ diffCollapseUnchanged: !settings.diffCollapseUnchanged });
              }}
            >
              <span>{settings.diffCollapseUnchanged ? '✓ ' : ''}{t(locale, 'collapseUnchanged')}</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                onUpdateSettings({ diffIgnoreWhitespace: !settings.diffIgnoreWhitespace });
              }}
            >
              <span>{settings.diffIgnoreWhitespace ? '✓ ' : ''}{t(locale, 'ignoreWhitespace')}</span>
            </button>
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                void handleAIReview(true);
              }}
            >
              <SparklesIcon size={12} />
              <span>{t(locale, 'aiReviewNewChat')}</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                void handleQuoteRightSelection();
              }}
            >
              <span>@ 引用右侧选区 (⌘L)</span>
            </button>
            <button
              type="button"
              class="context-menu-item"
              onClick={() => {
                const pos = { x: moreMenuPos.x, y: moreMenuPos.y };
                setMoreMenuPos(null);
                openInlineCommentAtSelection(pos);
              }}
            >
              <CommentBubbleIcon size={12} />
              <span>添加行内评审批注 (⌘⇧M)</span>
            </button>
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                setMoreMenuPos(null);
                onOpenSource(getCurrentSourceLine());
              }}
            >
              <span>打开源文件</span>
            </button>
          </div>,
          document.body,
        )}
      {commentDraft && (
        <InlineCommentComposerPopover
          draft={commentDraft}
          value={commentText}
          submitting={commentSubmitting}
          onChange={setCommentText}
          onSubmit={() => void submitInlineComment()}
          onCancel={() => {
            setCommentDraft(null);
            setCommentText('');
          }}
        />
      )}
      {commentListPos && fileComments.length > 0 && (
        <InlineCommentListPopover
          comments={fileComments}
          anchorRect={commentListPos}
          onJump={(c) => {
            setCommentListPos(null);
            const v = getRightView();
            if (!v) return;
            const ln = Math.max(1, Math.min(c.startLine, v.state.doc.lines));
            const pos = v.state.doc.line(ln).from;
            v.dispatch({
              selection: { anchor: pos },
              effects: EditorView.scrollIntoView(pos, { y: 'center' }),
            });
            v.focus();
          }}
          onEdit={(c) => {
            const pos = commentListPos;
            setCommentListPos(null);
            setCommentText(c.text);
            setCommentDraft({
              editingId: c.id,
              absPath: c.absPath,
              relPath: c.relPath || relPath,
              startLine: c.startLine,
              endLine: c.endLine,
              selectionText: c.codeSnippet,
              initialText: c.text,
              x: pos.x,
              y: pos.y,
            });
          }}
          onRemove={(c) => {
            void bridge.removeInlineReviewComment(c.id).then(() => {
              onToast('已删除行内评审批注', 'info');
            });
          }}
          onClose={() => setCommentListPos(null)}
        />
      )}
    </div>
  );
}
