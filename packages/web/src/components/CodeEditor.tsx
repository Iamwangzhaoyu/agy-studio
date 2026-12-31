import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches } from '@codemirror/search';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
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
import type {
  DefinitionLocation,
  DefinitionResult,
  DiffResult,
  EditorDiagnostic,
  EditorFeatureSettings,
  FileReadResult,
  FileWriteResult,
  FormatFileResult,
  GitBlameLineInfo,
  Locale,
  LspApplyActionResult,
  LspCallHierarchyResult,
  LspCodeActionItem,
  LspCodeActionsResult,
  LspHoverResult,
  LspRenameResult,
  LspSignatureHelpResult,
  LspSyncResult,
} from '@shared/types';
import { bridge, copyToClipboard, isImeComposing } from '../api';
import { publishEditorCursor } from './StatusBar';
import {
  buildAiInlineDiffExtension,
  buildBookmarkExtension,
  buildCmdLinkHighlight,
  buildColorSwatchExtension,
  buildCursorExtras,
  buildErrorLensExtension,
  buildGitBlameExtension,
  buildGitGutter,
  buildInlineCommentsExtension,
  buildGlobalSearchHighlight,
  buildInternalDragGuard,
  buildLocalFindHighlight,
  buildWhitespaceExtension,
  compileGlobalSearchRegex,
  dedupSelectedLines,
  formatPickedColor,
  getLanguageExtension,
  getSearchPhrases,
  insertTurboConsoleLog,
  joinSelectedLines,
  jumpBookmark,
  jumpToMatchingBracket,
  removeAllTurboLogs,
  runFoldAll,
  runUnfoldAll,
  selectSelectionMatches,
  setAiHunksEffect,
  setBlameMapEffect,
  setCmdLinkEffect,
  setDiagnosticsEffect,
  setGitGutterEffect,
  setGlobalSearchEffect,
  setInlineCommentLinesEffect,
  sortSelectedLines,
  sortSelectedLinesDesc,
  toggleBookmarkAtLine,
  toggleComment,
  transformSelectionCase,
  type AiInlineHunk,
  type GlobalSearchHighlightSpec,
} from '../extensions/cursorExtras';
import { EditorFindBar } from './EditorFindBar';
import { CallHierarchyModal, InlinePeekDrawer, QuickFixMenu } from './LspWidgets';
import { t } from '../i18n';
import { createEditorTheme } from '../theme';
import { extractMarkdownToc, renderMarkdownSafe, type MarkdownTocItem } from '../utils/markdown';
import { fmtShortcut } from '../utils/platform';
import { parseCsvRfc4180, type CsvParseResult } from '../utils/universalFilePreview';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import { AlertTriangleIcon, BookmarkIcon, CopyIcon, DiffIcon, ExternalIcon, EyeIcon, FileIcon, FolderIcon, FormatIcon, LockIcon, SparklesIcon, TreeViewIcon, XIcon } from './Icons';
import { JsonTreeView } from './JsonTreeView';
import { inlineCommentsStore, type InlineReviewComment } from '../utils/inlineComments';
import {
  CommentBubbleIcon,
  InlineCommentComposerPopover,
  InlineCommentListPopover,
  type InlineCommentDraftState,
} from './InlineCommentPopovers';
import { InlineEditPopover, type InlineEditAnchor } from './InlineEditPopover';

const MAX_EDITOR_VIEW_STATES = 80;
const editorViewStateMap = new Map<string, { scrollTop: number; scrollLeft: number; anchor: number; head: number }>();

function setEditorViewState(
  key: string,
  val: { scrollTop: number; scrollLeft: number; anchor: number; head: number },
): void {
  if (editorViewStateMap.has(key)) editorViewStateMap.delete(key);
  editorViewStateMap.set(key, val);
  while (editorViewStateMap.size > MAX_EDITOR_VIEW_STATES) {
    const oldestKey = editorViewStateMap.keys().next().value;
    if (oldestKey === undefined) break;
    editorViewStateMap.delete(oldestKey);
  }
}
const LSP_SUPPORTED_LANGS = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'python']);

interface Props {
  locale: Locale;
  paneId?: 'primary' | 'secondary';
  absPath: string;
  relPath: string;
  repoPath?: string;
  isAiEdited?: boolean;
  jumpLine?: number;
  jumpCol?: number;
  reloadNonce?: number;
  saveAllNonce?: number;
  editorAction?: { type: string; nonce: number } | null;
  searchHighlight?: GlobalSearchHighlightSpec | null;
  onClearSearchHighlight?: () => void;
  lineEndingToggleNonce?: number;
  isDark: boolean;
  settings: EditorFeatureSettings;
  onUpdateSettings?: (patch: Partial<EditorFeatureSettings>) => void;
  onDirtyChange: (dirty: boolean) => void;
  onCursorChange: (line: number, col: number, lang: string) => void;
  onSelectionStats?: (chars: number, count: number) => void;
  onLineEndingChange?: (eol: 'LF' | 'CRLF') => void;
  onEditorConfigChange?: (info: { indentSize?: number; fromEditorConfig: boolean } | null) => void;
  onSaved: () => void;
  onOpenDiff?: () => void;
  onOpenSiblingFile?: (absPath: string) => void;
  onCloseSelf?: () => void;
  onNavBack?: () => void;
  onNavForward?: () => void;
  onGotoDefinition?: (line: number, col: number, anchor?: { x: number; y: number }) => void;
  onFindReferences?: (line: number, col: number, word: string, anchor?: { x: number; y: number }) => void;
  onGotoImplementation?: (line: number, col: number, anchor?: { x: number; y: number }) => void;
  onGotoTypeDefinition?: (line: number, col: number, anchor?: { x: number; y: number }) => void;
  onOpenLocation?: (absPath: string, line: number, col?: number) => void;
  onLspStatusChange?: (status: { active: boolean; langGroup?: string }) => void;
  onRenameFilesMutated?: () => void;
  onDiagnosticsChange?: (absPath: string, relPath: string, diags: EditorDiagnostic[]) => void;
  onOpenLocalHistory?: (absPath: string, relPath: string) => void;
  onOpenGitFileHistory?: (repoPath: string, relPath: string, absPath: string) => void;
  onOpenCommitDiff?: (repoPath: string, relPath: string, commitHash: string) => void;
  onDocSyncOut?: (absPath: string, content: string, sha256?: string, saved?: boolean) => void;
  docSyncIn?: { absPath: string; content: string; sha256?: string; saved?: boolean; nonce: number } | null;
  onNextSearchMatch?: () => void;
  onPrevSearchMatch?: () => void;
  protectedPaths?: string[];
  onActiveSelectionChange?: (sel: { startLine: number; endLine: number; text: string } | null) => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function CodeEditor({
  locale,
  paneId = 'primary',
  absPath,
  relPath,
  repoPath,
  isAiEdited = false,
  jumpLine,
  jumpCol,
  reloadNonce = 0,
  saveAllNonce = 0,
  editorAction = null,
  searchHighlight = null,
  onClearSearchHighlight,
  lineEndingToggleNonce = 0,
  isDark,
  settings,
  onUpdateSettings,
  onDirtyChange,
  onCursorChange,
  onSelectionStats,
  onLineEndingChange,
  onEditorConfigChange,
  onSaved,
  onOpenDiff,
  onOpenSiblingFile,
  onCloseSelf,
  onNavBack,
  onNavForward,
  onGotoDefinition,
  onFindReferences,
  onGotoImplementation,
  onGotoTypeDefinition,
  onOpenLocation,
  onLspStatusChange,
  onRenameFilesMutated,
  onDiagnosticsChange,
  onOpenLocalHistory,
  onOpenGitFileHistory,
  onOpenCommitDiff,
  onDocSyncOut,
  docSyncIn = null,
  onNextSearchMatch,
  onPrevSearchMatch,
  protectedPaths = [],
  onActiveSelectionChange,
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const shaRef = useRef<string>('');
  const diskContentRef = useRef<string>('');
  const draftTimerRef = useRef<number | null>(null);
  const lintTimerRef = useRef<number | null>(null);
  const lspActiveRef = useRef(false);
  const lspVersionRef = useRef(1);
  const lspSyncSeqRef = useRef(0);
  const hoverSeqRef = useRef(0);
  const lspSyncTimerRef = useRef<number | null>(null);
  const lspDiagPollRef = useRef<number | null>(null);
  const onLspStatusChangeRef = useRef(onLspStatusChange);
  onLspStatusChangeRef.current = onLspStatusChange;
  const onRenameFilesMutatedRef = useRef(onRenameFilesMutated);
  onRenameFilesMutatedRef.current = onRenameFilesMutated;
  const loadSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const lastAbsPathRef = useRef(absPath);
  const lastReloadNonceRef = useRef(reloadNonce);
  const onCloseSelfRef = useRef(onCloseSelf);
  onCloseSelfRef.current = onCloseSelf;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // CodeMirror 6 Compartments for zero-rebuild dynamic reconfiguration (preserves undo history & slashes CPU)
  const themeComp = useRef(new Compartment());
  const wrapComp = useRef(new Compartment());
  const tabSizeComp = useRef(new Compartment());
  const wsComp = useRef(new Compartment());
  const phrasesComp = useRef(new Compartment());
  const extrasComp = useRef(new Compartment());
  const readOnlyComp = useRef(new Compartment());
  const rulerRef = useRef<HTMLDivElement>(null);
  const dirtyCheckTimerRef = useRef<number | null>(null);
  const lastMouseCoordsRef = useRef<{ x: number; y: number } | null>(null);
  const lastCmdLinkRangeRef = useRef<{ from: number; to: number } | null>(null);
  const diagListRef = useRef<EditorDiagnostic[]>([]);
  const gutterDragAnchorLineRef = useRef<number | null>(null);
  const docSyncTimerRef = useRef<number | null>(null);
  const lastDocSyncNonceRef = useRef(0);
  const applyingSyncRef = useRef(false);
  const normalHoverTimerRef = useRef<number | null>(null);
  const onDiagnosticsChangeRef = useRef(onDiagnosticsChange);
  onDiagnosticsChangeRef.current = onDiagnosticsChange;
  const onDocSyncOutRef = useRef(onDocSyncOut);
  onDocSyncOutRef.current = onDocSyncOut;
  const onNextSearchMatchRef = useRef(onNextSearchMatch);
  onNextSearchMatchRef.current = onNextSearchMatch;
  const onPrevSearchMatchRef = useRef(onPrevSearchMatch);
  onPrevSearchMatchRef.current = onPrevSearchMatch;

  // Receive live split-pane edits from another pane viewing the same file (minimal diff, no undo pollution)
  useEffect(() => {
    if (!docSyncIn || docSyncIn.absPath !== absPath || docSyncIn.nonce === lastDocSyncNonceRef.current) return;
    lastDocSyncNonceRef.current = docSyncIn.nonce;
    const v = viewRef.current;
    if (docSyncIn.saved) {
      if (docSyncIn.sha256) shaRef.current = docSyncIn.sha256;
      diskContentRef.current = docSyncIn.content;
      setDirty(false);
      dirtyRef.current = false;
      onDirtyChange(false);
      setDiskConflict(null);
      setRecoveredDraft(false);
    } else {
      const nextDirty = docSyncIn.content !== diskContentRef.current;
      setDirty(nextDirty);
      dirtyRef.current = nextDirty;
      onDirtyChange(nextDirty);
    }
    if (v) {
      const curDoc = v.state.doc.toString();
      if (curDoc !== docSyncIn.content) {
        let start = 0;
        const minLen = Math.min(curDoc.length, docSyncIn.content.length);
        while (start < minLen && curDoc.charCodeAt(start) === docSyncIn.content.charCodeAt(start)) start++;
        let endOld = curDoc.length;
        let endNew = docSyncIn.content.length;
        while (
          endOld > start &&
          endNew > start &&
          curDoc.charCodeAt(endOld - 1) === docSyncIn.content.charCodeAt(endNew - 1)
        ) {
          endOld--;
          endNew--;
        }
        const curPos = Math.min(v.state.selection.main.head, docSyncIn.content.length);
        applyingSyncRef.current = true;
        try {
          v.dispatch({
            changes: { from: start, to: endOld, insert: docSyncIn.content.slice(start, endNew) },
            selection: { anchor: curPos },
            annotations: Transaction.addToHistory.of(false),
          });
        } finally {
          applyingSyncRef.current = false;
        }
      }
    }
  }, [docSyncIn?.nonce]);

  const [fileInfo, setFileInfo] = useState<FileReadResult | null>(null);
  const [encodingUnlocked, setEncodingUnlocked] = useState(false);
  const [readOnlyUnlocked, setReadOnlyUnlocked] = useState(false);
  const isProtectedReadOnly = Boolean(
    (fileInfo?.encodingWarning && !encodingUnlocked) || (fileInfo?.readOnlyDisk && !readOnlyUnlocked),
  );
  const isProtectedReadOnlyRef = useRef(isProtectedReadOnly);
  isProtectedReadOnlyRef.current = isProtectedReadOnly;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  dirtyRef.current = dirty;
  const [saving, setSaving] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [compactToolbar, setCompactToolbar] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [diagCount, setDiagCount] = useState({ errors: 0, warnings: 0 });
  const [mdMode, setMdMode] = useState<'edit' | 'split' | 'preview'>('edit');
  const [imgPreviewMode, setImgPreviewMode] = useState(false);
  const [mdHtml, setMdHtml] = useState('');
  const [mdToc, setMdToc] = useState<MarkdownTocItem[]>([]);
  const [mdTocOpen, setMdTocOpen] = useState(false);
  const [jsonTreeMode, setJsonTreeMode] = useState(false);
  const [jsonTreeContent, setJsonTreeContent] = useState('');
  const syncSourceRef = useRef<'editor' | 'preview' | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const scheduleReleaseMdSyncLock = (source: 'editor' | 'preview') => {
    if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      if (syncSourceRef.current === source) syncSourceRef.current = null;
      syncTimerRef.current = null;
    }, 120);
  };
  const [stickyScopes, setStickyScopes] = useState<Array<{ line: number; text: string }>>([]);
  const mdPreviewRef = useRef<HTMLDivElement>(null);
  const lastSaveAllNonceRef = useRef(saveAllNonce);
  const lastActionNonceRef = useRef(0);
  const onUpdateSettingsRef = useRef(onUpdateSettings);
  onUpdateSettingsRef.current = onUpdateSettings;
  const cmdKeyHeldRef = useRef(false);
  const chordKTimerRef = useRef<number | null>(null);
  const chordKActiveRef = useRef(false);
  const [recoveredDraft, setRecoveredDraft] = useState(false);
  const [diskConflict, setDiskConflict] = useState<{ diskContent: string; diskSha256: string } | null>(null);
  const [externalDeleted, setExternalDeleted] = useState(false);
  const [largeBannerDismissed, setLargeBannerDismissed] = useState(false);
  const lineEndingRef = useRef<'LF' | 'CRLF'>('LF');
  const lastEolToggleRef = useRef(lineEndingToggleNonce);
  const [searchRulerMarks, setSearchRulerMarks] = useState<Array<{ topPct: number; line: number; current: boolean }>>([]);
  const [crumbMenu, setCrumbMenu] = useState<{ x: number; y: number; items: Array<{ name: string; absPath: string; isDir: boolean }> } | null>(null);
  const [symbolMenu, setSymbolMenu] = useState<{ x: number; y: number; items: Array<{ name: string; kind: string; line: number }> } | null>(null);
  const onSelectionStatsRef = useRef(onSelectionStats);
  onSelectionStatsRef.current = onSelectionStats;
  const onLineEndingChangeRef = useRef(onLineEndingChange);
  onLineEndingChangeRef.current = onLineEndingChange;
  const onEditorConfigChangeRef = useRef(onEditorConfigChange);
  onEditorConfigChangeRef.current = onEditorConfigChange;
  const lastReportedLineRef = useRef(1);
  const searchHighlightRef = useRef<GlobalSearchHighlightSpec | null>(searchHighlight);
  searchHighlightRef.current = searchHighlight;
  const onClearSearchHighlightRef = useRef(onClearSearchHighlight);
  onClearSearchHighlightRef.current = onClearSearchHighlight;

  // CSV/TSV preview & LSP signatureHelp state
  const [csvPreviewMode, setCsvPreviewMode] = useState(false);
  const [csvData, setCsvData] = useState<CsvParseResult | null>(null);
  const [sigHelp, setSigHelp] = useState<{
    x: number;
    y: number;
    above: boolean;
    label: string;
    activeParameter: number;
    parameters: Array<{ label: string; documentation?: string }>;
    documentation?: string;
  } | null>(null);
  const sigHelpTimerRef = useRef<number | null>(null);
  const sigHelpSeqRef = useRef(0);
  const sigHelpOpenRef = useRef(false);
  sigHelpOpenRef.current = Boolean(sigHelp);

  // Interactive Image Viewer state (zoom, fit, pan, rotate, background toggle)
  const [imgFit, setImgFit] = useState(true);
  const [imgZoom, setImgZoom] = useState(1);
  const [imgRotate, setImgRotate] = useState(0);
  const [imgPan, setImgPan] = useState({ x: 0, y: 0 });
  const [imgDragging, setImgDragging] = useState(false);
  const [imgNatural, setImgNatural] = useState<{ w: number; h: number } | null>(null);
  const [imgLightBg, setImgLightBg] = useState(false);
  const imgDragStartRef = useRef<{ mx: number; my: number; px: number; py: number } | null>(null);

  // Floating selection action bar (Cursor-style "Add to Chat ⌘L") & editor menus
  const [selectionBubble, setSelectionBubble] = useState<{
    x: number;
    y: number;
    startLine: number;
    endLine: number;
    text: string;
  } | null>(null);
  const [inlineEditAnchor, setInlineEditAnchor] = useState<InlineEditAnchor | null>(null);
  const onActiveSelectionChangeRef = useRef(onActiveSelectionChange);
  onActiveSelectionChangeRef.current = onActiveSelectionChange;
  const openInlineEditRef = useRef<(v: EditorView | null, overridePos?: { x: number; y: number }) => void>(() => {});
  const [editorCtxMenu, setEditorCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [moreMenuPos, setMoreMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [blamePopover, setBlamePopover] = useState<{ info: GitBlameLineInfo; x: number; y: number } | null>(null);
  const keptAiHunksRef = useRef<Set<number>>(new Set());
  const aiHunksRef = useRef<AiInlineHunk[]>([]);
  const aiHunkActionRef = useRef<{
    onKeep: (idx: number) => void;
    onReject: (idx: number) => void;
    onOpenDiff: () => void;
  }>({ onKeep: () => {}, onReject: () => {}, onOpenDiff: () => {} });
  const [hoverDef, setHoverDef] = useState<{
    x: number;
    y: number;
    srcLine: number;
    srcCol: number;
    symbol?: string;
    loc?: import('@shared/types').DefinitionLocation;
    lspContents?: string;
    isLsp?: boolean;
    xrayLines?: string[];
    xrayStartLine?: number;
  } | null>(null);
  const [renameBox, setRenameBox] = useState<{
    x: number;
    y: number;
    line: number;
    col: number;
    oldName: string;
    value: string;
    busy?: boolean;
  } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const onGotoDefRef = useRef(onGotoDefinition);
  onGotoDefRef.current = onGotoDefinition;
  const onFindRefsRef = useRef(onFindReferences);
  onFindRefsRef.current = onFindReferences;
  const onGotoImplRef = useRef(onGotoImplementation);
  onGotoImplRef.current = onGotoImplementation;
  const onGotoTypeDefRef = useRef(onGotoTypeDefinition);
  onGotoTypeDefRef.current = onGotoTypeDefinition;
  const onOpenLocationRef = useRef(onOpenLocation);
  onOpenLocationRef.current = onOpenLocation;

  // v2.0 Phase 1: Custom Floating Find Bar, Bookmarks, Color Picker, Quick Fix, Peek & Call Hierarchy
  const [findBarOpen, setFindBarOpen] = useState(false);
  const [findBarReplace, setFindBarReplace] = useState(false);
  const [findBarInitQuery, setFindBarInitQuery] = useState<string | undefined>(undefined);
  const [findDocVersion, setFindDocVersion] = useState(0);
  const [bookmarkedLines, setBookmarkedLines] = useState<number[]>([]);
  const [fileComments, setFileComments] = useState<InlineReviewComment[]>(() =>
    inlineCommentsStore.listForFile(absPath),
  );
  const [commentDraft, setCommentDraft] = useState<InlineCommentDraftState | null>(null);
  const [commentText, setCommentText] = useState('');
  const [commentSubmitting, setCommentSubmitting] = useState(false);
  const [commentListPos, setCommentListPos] = useState<{ x: number; y: number } | null>(null);

  const openInlineCommentAtSelection = (
    v?: EditorView | null,
    anchor?: { x: number; y: number },
  ) => {
    const view = v ?? viewRef.current;
    if (!view) return;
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
    setSelectionBubble(null);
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

  openInlineEditRef.current = (view: EditorView | null, overridePos?: { x: number; y: number }) => {
    if (!view) return;
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endPos = sel.to > sel.from ? sel.to - 1 : sel.to;
    const endLine = view.state.doc.lineAt(endPos).number;
    const code = sel.empty
      ? view.state.doc.line(startLine).text
      : view.state.sliceDoc(sel.from, sel.to);
    const coords = overridePos ?? view.coordsAtPos(sel.to);
    const x = coords ? ('x' in coords ? coords.x : coords.left) : 240;
    const y = coords ? ('y' in coords ? coords.y : coords.bottom + 8) : 120;
    setSelectionBubble(null);
    setInlineEditAnchor({
      x,
      y,
      absPath,
      fileName,
      startLine,
      endLine: Math.max(startLine, endLine),
      language: fileInfo?.language || '',
      code,
    });
  };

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
      const view = viewRef.current;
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
  }, [absPath, loading, fileInfo?.sha256]);
  const [bookmarkMenuPos, setBookmarkMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [colorPicker, setColorPicker] = useState<{ from: number; to: number; raw: string; hex: string; x: number; y: number } | null>(null);
  const [quickFixState, setQuickFixState] = useState<{ x: number; y: number; loading: boolean; actions: LspCodeActionItem[] } | null>(null);
  const [cursorHasDiag, setCursorHasDiag] = useState(false);
  const [inlinePeek, setInlinePeek] = useState<{ title: string; locations: DefinitionLocation[] } | null>(null);
  const [callHierarchy, setCallHierarchy] = useState<{
    open: boolean;
    loading: boolean;
    line: number;
    col: number;
    data: LspCallHierarchyResult | null;
  }>({ open: false, loading: false, line: 1, col: 1, data: null });
  const quoteSelectionRef = useRef<() => Promise<void>>(async () => {});
  const sendSelectionRef = useRef<() => Promise<void>>(async () => {});
  const handleSaveRef = useRef<(force?: boolean) => Promise<void>>(async () => {});
  const handleFormatRef = useRef<(silent?: boolean) => Promise<string | null>>(async () => null);
  const imgDragCleanupRef = useRef<(() => void) | null>(null);

  const fileName = relPath.split('/').pop() || absPath.split('/').pop() || '';
  const isMarkdown = fileInfo?.language === 'markdown';
  const isCsv = /\.(csv|tsv)$/i.test(fileName);
  const csvDelimiter = /\.tsv$/i.test(fileName) ? '\t' : ',';
  const isJson = fileInfo?.language === 'json' || /\.json$/i.test(fileName);

  const toggleCsvPreview = () => {
    if (!csvPreviewMode) {
      const text = viewRef.current ? viewRef.current.state.doc.toString() : (fileInfo?.content ?? '');
      setCsvData(parseCsvRfc4180(text, { delimiter: csvDelimiter, maxRows: 1000 }));
      setCsvPreviewMode(true);
    } else {
      setCsvPreviewMode(false);
    }
  };

  const handleJsonTransform = (mode: 'minify' | 'beautify') => {
    const view = viewRef.current;
    if (!view) return;
    const raw = view.state.doc.toString();
    try {
      const parsed = JSON.parse(raw);
      const next = mode === 'minify'
        ? JSON.stringify(parsed)
        : JSON.stringify(parsed, null, settingsRef.current.tabSize || 2) + '\n';
      if (next !== raw) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          selection: { anchor: 0 },
        });
      }
      onToast(mode === 'minify' ? '已压缩 JSON 为单行' : '已美化 JSON 排版', 'success');
    } catch (err) {
      onToast(`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const flushPendingDraft = () => {
    if (draftTimerRef.current) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
      const view = viewRef.current;
      if (view) {
        const text = view.state.doc.toString();
        if (text !== diskContentRef.current) {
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

  const loadFile = async (preserveDirtyOnReload = false, forceLoad = false) => {
    const seq = ++loadSeqRef.current;

    // If an external reload (e.g. branch switch / another file save) fires while the user has unsaved edits,
    // never wipe in-memory edits silently: check disk sha first and surface conflict banner if disk changed.
    if (preserveDirtyOnReload && dirtyRef.current && viewRef.current) {
      try {
        const res = await bridge.callTool<{ file: FileReadResult }>('agy_fs_read_file', { absPath, repoPath });
        if (seq !== loadSeqRef.current) return;
        setExternalDeleted(false);
        const info = res.file;
        if (info.sha256 && info.sha256 !== shaRef.current) {
          setDiskConflict({ diskContent: info.content, diskSha256: info.sha256 });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/ENOENT|not found|不存在|no such file/i.test(msg)) {
          setExternalDeleted(true);
        }
      }
      return;
    }

    setLoading(true);
    setLoadError(null);
    setDiskConflict(null);
    setExternalDeleted(false);
    setRecoveredDraft(false);
    if (!preserveDirtyOnReload) {
      setLargeBannerDismissed(false);
      setEncodingUnlocked(false);
      setReadOnlyUnlocked(false);
    }
    setDiagCount({ errors: 0, warnings: 0 });
    try {
      const res = await bridge.callTool<{ file: FileReadResult }>('agy_fs_read_file', {
        absPath,
        repoPath,
        ...(forceLoad ? { forceLoad: true } : {}),
      });
      if (seq !== loadSeqRef.current) return;
      const info = res.file;
      if (!info) {
        throw new Error('后端未返回文件内容');
      }
      setFileInfo(info);
      shaRef.current = info.sha256;
      diskContentRef.current = info.content;
      const detectedEol: 'LF' | 'CRLF' = info.content.includes('\r\n') ? 'CRLF' : 'LF';
      lineEndingRef.current = detectedEol;
      onLineEndingChangeRef.current?.(detectedEol);
      onEditorConfigChangeRef.current?.(
        info.editorConfig?.indentSize
          ? { indentSize: info.editorConfig.indentSize, fromEditorConfig: true }
          : null,
      );
      const hasDraft = Boolean(info.draft && info.draft.content !== info.content);
      setRecoveredDraft(hasDraft);
      setDirty(hasDraft);
      dirtyRef.current = hasDraft;
      onDirtyChange(hasDraft);
      lastReportedLineRef.current = 1;
      onCursorChange(1, 1, info.language);
      publishEditorCursor({ line: 1, col: 1, selectionChars: 0, selectionCount: 1 });
      if (info.language === 'markdown') {
        const mdSrc = hasDraft && info.draft ? info.draft.content : info.content;
        setMdHtml(renderMarkdownSafe(mdSrc));
        setMdToc(extractMarkdownToc(mdSrc));
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setFileInfo(null);
      setLoadError(msg);
      onToast(msg, 'error');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    const isSameFileReload =
      lastAbsPathRef.current === absPath && lastReloadNonceRef.current !== reloadNonce;
    lastAbsPathRef.current = absPath;
    lastReloadNonceRef.current = reloadNonce;
    if (!isSameFileReload) {
      setMdMode('edit');
      setCsvPreviewMode(false);
      setCsvData(null);
      setImgPreviewMode(false);
      setImgFit(true);
      setImgZoom(1);
      setImgRotate(0);
      setImgPan({ x: 0, y: 0 });
      setImgNatural(null);
    }
    if (lintTimerRef.current) {
      window.clearTimeout(lintTimerRef.current);
      lintTimerRef.current = null;
    }
    void loadFile(isSameFileReload);
    return () => {
      flushPendingDraft();
      if (lintTimerRef.current) {
        window.clearTimeout(lintTimerRef.current);
        lintTimerRef.current = null;
      }
    };
  }, [absPath, reloadNonce]);

  const applyDiagnostics = (list: EditorDiagnostic[]) => {
    diagListRef.current = list || [];
    onDiagnosticsChangeRef.current?.(absPath, relPath, diagListRef.current);
    const view = viewRef.current;
    if (!settingsRef.current.errorLens) {
      if (view) view.dispatch({ effects: setDiagnosticsEffect.of([]) });
      setDiagCount({ errors: 0, warnings: 0 });
      return;
    }
    if (view) view.dispatch({ effects: setDiagnosticsEffect.of(list) });
    let errors = 0;
    let warnings = 0;
    for (const d of list) {
      if (d.severity === 'error') errors++;
      else warnings++;
    }
    setDiagCount({ errors, warnings });
  };

  const runDiagnostics = async (content: string) => {
    if (lspActiveRef.current) return;
    const view = viewRef.current;
    if (!view || !settingsRef.current.errorLens) {
      if (view) view.dispatch({ effects: setDiagnosticsEffect.of([]) });
      setDiagCount({ errors: 0, warnings: 0 });
      return;
    }
    try {
      const res = await bridge.callTool<{ diagnostics: EditorDiagnostic[] }>('agy_fs_lint', {
        absPath,
        content,
      });
      if (!lspActiveRef.current) {
        applyDiagnostics(res.diagnostics || []);
      }
    } catch {
      // ignore non-fatal lint errors
    }
  };

  const openRenameAtCursor = (v: EditorView) => {
    if (settingsRef.current.lspEnabled === false || !fileInfo || !LSP_SUPPORTED_LANGS.has(fileInfo.language)) {
      onToast('符号重命名需要启用 LSP（支持 TS/JS/Vue/Python）', 'info');
      return;
    }
    if (dirtyRef.current) {
      onToast(`当前文件存在未保存修改，请先按 ${fmtShortcut('⌘S')} 保存后再执行跨文件符号重命名`, 'info');
      return;
    }
    const head = v.state.selection.main.head;
    const ln = v.state.doc.lineAt(head);
    const word = v.state.wordAt(head);
    const oldName = word ? v.state.sliceDoc(word.from, word.to).trim() : '';
    if (!oldName) {
      onToast('请将光标放在需要重命名的符号上', 'info');
      return;
    }
    const coords = v.coordsAtPos(head);
    const vw = window.innerWidth || 960;
    const x = Math.max(10, Math.min(coords ? coords.left : 120, vw - 290));
    const y = Math.max(40, (coords ? coords.bottom : 120) + 6);
    setRenameBox({ x, y, line: ln.number, col: head - ln.from + 1, oldName, value: oldName });
  };

  const submitRename = async () => {
    if (!renameBox || renameBox.busy) return;
    const newName = renameBox.value.trim();
    if (!newName || newName === renameBox.oldName) {
      setRenameBox(null);
      return;
    }
    const target = renameBox;
    setRenameBox((prev) => (prev ? { ...prev, busy: true } : null));
    try {
      const preview = await bridge.callTool<LspRenameResult>('agy_lsp_rename', {
        absPath,
        line: target.line,
        col: target.col,
        newName,
        workspaceRoot: repoPath,
        dryRun: true,
      });
      setRenameBox(null);
      if (!preview.ok || preview.totalEdits === 0) {
        onToast(preview.error || '当前位置无法执行符号重命名（请确认对应 LSP 已安装）', 'info');
        return;
      }
      const filesSummary = preview.files.slice(0, 8).map((c) => `${c.relPath} (${c.editCount} 处)`).join('\n');
      onRequestConfirm({
        title: `确认重命名符号：${target.oldName} → ${newName}`,
        message: `即将修改 ${preview.totalFiles} 个文件，共 ${preview.totalEdits} 处引用。是否继续？`,
        detail: preview.files.length > 8 ? `${filesSummary}\n...等共 ${preview.files.length} 个文件` : filesSummary,
        confirmLabel: '应用重命名',
        danger: false,
        onConfirm: async () => {
          const applied = await bridge.callTool<LspRenameResult>('agy_lsp_rename', {
            absPath,
            line: target.line,
            col: target.col,
            newName,
            workspaceRoot: repoPath,
            dryRun: false,
          });
          if (!applied.ok) {
            onToast(applied.error || '重命名失败', 'error');
            return;
          }
          await loadFile(false);
          onSaved();
          onRenameFilesMutatedRef.current?.();
          onToast(`已重命名 ${applied.totalFiles} 个文件共 ${applied.totalEdits} 处`, 'success');
        },
      });
    } catch (err) {
      setRenameBox(null);
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleFormat = async (silent = false): Promise<string | null> => {
    const view = viewRef.current;
    if (!view || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return null;
    const current = view.state.doc.toString();
    setFormatting(true);
    try {
      const res = await bridge.callTool<FormatFileResult>('agy_fs_format', {
        absPath,
        content: current,
      });
      if (!res.ok || typeof res.formatted !== 'string') {
        if (!silent) onToast(res.error || '格式化失败', 'error');
        return null;
      }
      if (res.formatted !== current) {
        const curPos = Math.min(view.state.selection.main.head, res.formatted.length);
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: res.formatted },
          selection: { anchor: curPos },
        });
        if (!silent) onToast(`${t(locale, 'formattedOk')} (${res.formatter || 'Prettier'})`, 'success');
      } else if (!silent) {
        onToast(`${fileName} 无需格式化`, 'info');
      }
      return res.formatted;
    } catch (err) {
      if (!silent) onToast(err instanceof Error ? err.message : String(err), 'error');
      return null;
    } finally {
      setFormatting(false);
    }
  };

  const handleFormatSelection = async () => {
    const view = viewRef.current;
    if (!view || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return;
    const sel = view.state.selection.main;
    if (sel.empty) {
      await handleFormat(false);
      return;
    }
    const selected = view.state.sliceDoc(sel.from, sel.to);
    setFormatting(true);
    try {
      const res = await bridge.callTool<FormatFileResult>('agy_fs_format', {
        absPath,
        content: selected,
      });
      if (!res.ok || typeof res.formatted !== 'string') {
        onToast(res.error || '选区格式化失败', 'error');
        return;
      }
      const next = res.formatted.replace(/\n$/, '');
      if (next !== selected) {
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: next },
          selection: { anchor: sel.from, head: sel.from + next.length },
        });
        onToast('已格式化选中区域', 'success');
      } else {
        onToast('选中区域无需格式化', 'info');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setFormatting(false);
    }
  };

  const handleSave = async (force = false) => {
    const view = viewRef.current;
    if (!view || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return;
    if (isProtectedReadOnlyRef.current && !force) {
      onToast(
        fileInfo.encodingWarning
          ? '非 UTF-8 编码保护中，请先点击上方横幅确认解锁后再保存'
          : '文件为只读状态，请先解锁后再保存',
        'info',
      );
      return;
    }
    let content = view.state.doc.toString();
    const shouldTrim = fileInfo.editorConfig?.trimTrailingWhitespace ?? settingsRef.current.trimTrailingWhitespace;
    if (shouldTrim && !force) {
      const trimmed = content.replace(/[ \t]+$/gm, '');
      if (trimmed !== content) {
        const curPos = Math.min(view.state.selection.main.head, trimmed.length);
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: trimmed },
          selection: { anchor: curPos },
        });
        content = trimmed;
      }
    }
    if (fileInfo.editorConfig?.insertFinalNewline && !force && content.length > 0 && !content.endsWith('\n')) {
      const withNl = `${content}\n`;
      const curPos = view.state.selection.main.head;
      view.dispatch({
        changes: { from: view.state.doc.length, to: view.state.doc.length, insert: '\n' },
        selection: { anchor: curPos },
      });
      content = withNl;
    }
    if (settingsRef.current.formatOnSave && !force) {
      const formatted = await handleFormat(true);
      if (formatted !== null) content = formatted;
    }
    if (lineEndingRef.current === 'CRLF') {
      content = content.replace(/\r?\n/g, '\r\n');
    }
    setSaving(true);
    try {
      const res = await bridge.callTool<FileWriteResult>('agy_fs_write_file', {
        absPath,
        content,
        expectedSha256: force ? undefined : shaRef.current,
        force,
      });
      if (res.conflict) {
        setDiskConflict({
          diskContent: res.diskContent ?? '',
          diskSha256: res.diskSha256 ?? '',
        });
        return;
      }
      if (!res.ok) throw new Error(res.error || 'Save failed');
      shaRef.current = res.sha256 || shaRef.current;
      diskContentRef.current = view.state.doc.toString();
      setDiskConflict(null);
      setExternalDeleted(false);
      setRecoveredDraft(false);
      setDirty(false);
      onDirtyChange(false);
      onDocSyncOutRef.current?.(absPath, diskContentRef.current, shaRef.current, true);
      onSaved();
      if (lspActiveRef.current) {
        void bridge
          .callTool<LspSyncResult>('agy_lsp_sync', {
            action: 'save',
            absPath,
            workspaceRoot: repoPath,
            text: view.state.doc.toString(),
          })
          .then((syncRes) => {
            if (syncRes.lspActive) applyDiagnostics(syncRes.diagnostics || []);
          })
          .catch(() => {});
      }
      onToast(`${t(locale, 'saved')}: ${fileName}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const getSelectionPayload = () => {
    const view = viewRef.current;
    if (!view) return null;
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endLine = view.state.doc.lineAt(sel.to).number;
    const hasSel = sel.from !== sel.to;
    const selectedText = hasSel
      ? view.state.sliceDoc(sel.from, sel.to)
      : view.state.doc.lineAt(sel.head).text;
    const lineRange = endLine > startLine ? `${startLine}-${endLine}` : `${startLine}`;
    const label = `${fileName}:${lineRange}`;
    const lang = fileInfo?.language || '';
    const payload = `File: ${absPath} (lines ${lineRange})\n\`\`\`${lang}\n${selectedText}\n\`\`\``;
    return { startLine, endLine, lineRange, label, selectedText, payload, hasSel };
  };

  const handleQuoteSelection = async () => {
    const info = getSelectionPayload();
    if (!info) return;
    // Always mirror into clipboard as well so user can also Cmd+V anywhere
    void copyToClipboard(info.payload);
    const status = await bridge.attachContextPill(info.label, info.payload);
    if (status === 'attached') {
      onToast(
        locale === 'zh-CN'
          ? `已引用到 Antigravity 对话上下文：${info.label}（已同步剪贴板）`
          : `Attached to Antigravity context: ${info.label}`,
        'success',
      );
    } else {
      onToast(
        locale === 'zh-CN'
          ? `已复制代码引用 ${info.label}，请直接 ${fmtShortcut('⌘V')} 粘贴到对话输入框`
          : `Copied ${info.label} to clipboard (paste into chat)`,
        'info',
      );
    }
    setSelectionBubble(null);
  };

  const handleSendSelectionToAI = async (intent: 'analyze' | 'explain' | 'optimize' | 'test' = 'analyze') => {
    const info = getSelectionPayload();
    if (!info) return;
    const prefixMap: Record<'analyze' | 'explain' | 'optimize' | 'test', [string, string]> = {
      analyze: ['请查看并分析以下代码片段：', 'Please inspect and analyze this code snippet:'],
      explain: ['请简明清晰地解释以下代码的逻辑、边界条件与执行流程：', 'Please explain this code clearly including edge cases:'],
      optimize: ['请审查以下代码并给出性能、可读性与健壮性优化方案：', 'Please review and optimize this code for clarity, performance, and safety:'],
      test: ['请为以下代码编写覆盖核心路径与边界条件的单元测试：', 'Please write unit tests covering core and edge cases for this code:'],
    };
    const [zhPrefix, enPrefix] = prefixMap[intent];
    const prompt = `${locale === 'zh-CN' ? zhPrefix : enPrefix}\n\n${info.payload}`;
    const status = await bridge.sendMessageToAI(prompt, false);
    if (status === 'sent') {
      onToast(
        locale === 'zh-CN' ? `已发送 ${info.label} 到当前对话` : `Sent ${info.label} to chat`,
        'success',
      );
    } else {
      onToast(
        locale === 'zh-CN'
          ? `当前为全局视图，已复制代码片段 ${info.label}，可直接粘贴提问`
          : `Copied ${info.label} to clipboard`,
        'info',
      );
    }
    setSelectionBubble(null);
  };

  const openQuickFixAtCursor = async (v?: EditorView | null) => {
    const view = v || viewRef.current;
    if (!view || !fileInfo) return;
    const sel = view.state.selection.main;
    const sLn = view.state.doc.lineAt(sel.from);
    const eLn = view.state.doc.lineAt(sel.to);
    const coords = view.coordsAtPos(sel.head);
    const x = coords ? coords.left : 240;
    const y = coords ? coords.bottom + 6 : 160;
    setQuickFixState({ x, y, loading: true, actions: [] });
    try {
      const res = await bridge.callTool<LspCodeActionsResult>('agy_lsp_code_actions', {
        absPath,
        startLine: sLn.number,
        startCol: sel.from - sLn.from + 1,
        endLine: eLn.number,
        endCol: sel.to - eLn.from + 1,
        workspaceRoot: repoPath,
      });
      setQuickFixState({ x, y, loading: false, actions: res.actions || [] });
    } catch {
      setQuickFixState({ x, y, loading: false, actions: [] });
    }
  };

  const handleApplyCodeAction = async (act: LspCodeActionItem) => {
    setQuickFixState(null);
    try {
      const res = await bridge.callTool<LspApplyActionResult>('agy_lsp_apply_code_action', {
        absPath,
        actionId: act.id,
        workspaceRoot: repoPath,
      });
      if (!res.ok) {
        onToast(res.error || '执行代码操作失败', 'error');
        return;
      }
      if (typeof res.updatedContent === 'string' && viewRef.current) {
        const v = viewRef.current;
        const curDoc = v.state.doc.toString();
        if (curDoc !== res.updatedContent) {
          v.dispatch({
            changes: { from: 0, to: curDoc.length, insert: res.updatedContent },
          });
        }
      }
      onToast(
        res.totalFiles > 0
          ? `已应用「${act.title}」（更新 ${res.totalFiles} 个文件 / ${res.totalEdits} 处）`
          : `已执行「${act.title}」`,
        'success',
      );
      if (res.totalFiles > 0) {
        onRenameFilesMutatedRef.current?.();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const openInlinePeekAtCursor = async (v?: EditorView | null) => {
    const view = v || viewRef.current;
    if (!view) return;
    const head = view.state.selection.main.head;
    const ln = view.state.doc.lineAt(head);
    const col = head - ln.from + 1;
    try {
      const res = await bridge.callTool<DefinitionResult>('agy_fs_goto_definition', {
        absPath,
        line: ln.number,
        col,
        repoPath,
      });
      const locs = res.locations || [];
      if (locs.length === 0) {
        onToast(res.symbol ? `未找到 "${res.symbol}" 的定义/引用` : '当前位置未解析到可预览定义', 'info');
        return;
      }
      setInlinePeek({
        title: `${res.mode === 'references' ? '引用' : '定义'}${res.symbol ? ` · ${res.symbol}` : ''}`,
        locations: locs,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const openCallHierarchyAtCursor = async (direction: 'incoming' | 'outgoing' = 'incoming', customPos?: { line: number; col: number }) => {
    const view = viewRef.current;
    let line = customPos?.line ?? 1;
    let col = customPos?.col ?? 1;
    if (!customPos && view) {
      const head = view.state.selection.main.head;
      const ln = view.state.doc.lineAt(head);
      line = ln.number;
      col = head - ln.from + 1;
    }
    setCallHierarchy({ open: true, loading: true, line, col, data: null });
    try {
      const res = await bridge.callTool<LspCallHierarchyResult>('agy_lsp_call_hierarchy', {
        absPath,
        line,
        col,
        direction,
        workspaceRoot: repoPath,
      });
      setCallHierarchy({ open: true, loading: false, line, col, data: res });
    } catch {
      setCallHierarchy({ open: true, loading: false, line, col, data: null });
    }
  };

  const openFindBar = (withReplace: boolean) => {
    const v = viewRef.current;
    let selQuery: string | undefined;
    if (v) {
      const sel = v.state.selection.main;
      if (!sel.empty) {
        const text = v.state.doc.sliceString(sel.from, sel.to);
        if (!text.includes('\n') && text.length <= 120) selQuery = text;
      }
    }
    setFindBarInitQuery(selQuery);
    setFindBarReplace(withReplace);
    setFindBarOpen(true);
  };

  const openQuickFixRef = useRef(openQuickFixAtCursor);
  openQuickFixRef.current = openQuickFixAtCursor;
  const openInlinePeekRef = useRef(openInlinePeekAtCursor);
  openInlinePeekRef.current = openInlinePeekAtCursor;
  const openCallHierarchyRef = useRef(openCallHierarchyAtCursor);
  openCallHierarchyRef.current = openCallHierarchyAtCursor;
  const openFindBarRef = useRef(openFindBar);
  openFindBarRef.current = openFindBar;

  quoteSelectionRef.current = handleQuoteSelection;
  sendSelectionRef.current = handleSendSelectionToAI;
  handleSaveRef.current = handleSave;
  handleFormatRef.current = handleFormat;

  // Close editor context menu, more menu, breadcrumb, symbol & rename popovers on outside click / Escape
  useEffect(() => {
    if (!editorCtxMenu && !moreMenuPos && !crumbMenu && !symbolMenu && !renameBox && !bookmarkMenuPos && !colorPicker) return;
    const close = () => {
      setEditorCtxMenu(null);
      setMoreMenuPos(null);
      setCrumbMenu(null);
      setSymbolMenu(null);
      setRenameBox(null);
      setBookmarkMenuPos(null);
      setColorPicker(null);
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
  }, [editorCtxMenu, moreMenuPos, crumbMenu, symbolMenu, renameBox]);

  useEffect(() => {
    if (lineEndingToggleNonce === lastEolToggleRef.current) return;
    lastEolToggleRef.current = lineEndingToggleNonce;
    const next: 'LF' | 'CRLF' = lineEndingRef.current === 'LF' ? 'CRLF' : 'LF';
    lineEndingRef.current = next;
    onLineEndingChangeRef.current?.(next);
    setDirty(true);
    dirtyRef.current = true;
    onDirtyChange(true);
    onToast(`换行符已切换为 ${next}（保存后生效）`, 'info');
  }, [lineEndingToggleNonce]);

  // Responsive toolbar ResizeObserver (< 640px collapses secondary controls into More menu)
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? el.clientWidth;
      setCompactToolbar(w > 0 && w < 640);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, fileInfo?.absPath]);

  // Cleanup any in-flight image drag window listeners on unmount
  useEffect(() => {
    return () => {
      imgDragCleanupRef.current?.();
      imgDragCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (saveAllNonce === lastSaveAllNonceRef.current) return;
    lastSaveAllNonceRef.current = saveAllNonce;
    if (dirtyRef.current) {
      void handleSaveRef.current(false);
    }
  }, [saveAllNonce]);

  useEffect(() => {
    if (!editorAction || editorAction.nonce === lastActionNonceRef.current) return;
    lastActionNonceRef.current = editorAction.nonce;
    const v = viewRef.current;
    if (editorAction.type === 'save') {
      void handleSaveRef.current(false);
      return;
    }
    if (editorAction.type === 'saveAndClose') {
      void handleSaveRef.current(false).then(() => {
        if (!dirtyRef.current) onCloseSelfRef.current?.();
      });
      return;
    }
    if (editorAction.type === 'format') {
      void handleFormatRef.current(false);
      return;
    }
    if (!v) return;
    switch (editorAction.type) {
      case 'foldAll': runFoldAll(v); break;
      case 'unfoldAll': runUnfoldAll(v); break;
      case 'upper': transformSelectionCase(v, 'upper'); break;
      case 'lower': transformSelectionCase(v, 'lower'); break;
      case 'camelSnake': transformSelectionCase(v, 'camelSnake'); break;
      case 'sortLines': sortSelectedLines(v); break;
      case 'sortLinesDesc': sortSelectedLinesDesc(v); break;
      case 'formatSelection': void handleFormatSelection(); return;
      case 'dedupLines': dedupSelectedLines(v); break;
      case 'joinLines': joinSelectedLines(v); break;
      case 'rename': openRenameAtCursor(v); break;
      case 'quickFix': void openQuickFixRef.current(v); return;
      case 'peekDef': void openInlinePeekRef.current(v); return;
      case 'callHierarchy': void openCallHierarchyRef.current('incoming'); return;
      case 'find': openFindBarRef.current(false); return;
      case 'replace': openFindBarRef.current(true); return;
      case 'toggleBookmark': {
        const next = toggleBookmarkAtLine(v);
        setBookmarkedLines(next);
        break;
      }
      case 'nextBookmark': {
        const ln = jumpBookmark(v, 1);
        if (ln === null) onToast('当前文件暂无书签（⌥⌘K 添加）', 'info');
        break;
      }
      case 'prevBookmark': {
        const ln = jumpBookmark(v, -1);
        if (ln === null) onToast('当前文件暂无书签（⌥⌘K 添加）', 'info');
        break;
      }
      default: break;
    }
    v.focus();
  }, [editorAction?.nonce]);

  // Reset floating overlays when switching file
  useEffect(() => {
    setSelectionBubble(null);
    setEditorCtxMenu(null);
    setMoreMenuPos(null);
    setCrumbMenu(null);
    setSymbolMenu(null);
    setRenameBox(null);
    setSigHelp(null);
    setHoverDef(null);
    setFindBarOpen(false);
    setQuickFixState(null);
    setInlinePeek(null);
    setColorPicker(null);
    setBookmarkMenuPos(null);
    setBookmarkedLines([]);
    setCommentDraft(null);
    setCommentListPos(null);
    setJsonTreeMode(false);
    setJsonTreeContent('');
    setMdTocOpen(false);
    setCallHierarchy({ open: false, loading: false, line: 1, col: 1, data: null });
    hoverSeqRef.current++;
    setSearchRulerMarks([]);
    setStickyScopes([]);
  }, [absPath]);

  const recomputeSearchRuler = (view: EditorView | null, spec: GlobalSearchHighlightSpec | null) => {
    if (!view || !spec || !spec.query) {
      setSearchRulerMarks([]);
      return;
    }
    const re = compileGlobalSearchRegex(spec);
    if (!re) {
      setSearchRulerMarks([]);
      return;
    }
    const text = view.state.doc.toString();
    const totalH = Math.max(1, view.contentHeight);
    const marks: Array<{ topPct: number; line: number; current: boolean }> = [];
    const seenLines = new Set<number>();
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = re.exec(text)) !== null && count < 400) {
      if (m[0].length === 0) {
        re.lastIndex = m.index + 1;
        continue;
      }
      const lineObj = view.state.doc.lineAt(m.index);
      if (!seenLines.has(lineObj.number)) {
        seenLines.add(lineObj.number);
        const block = view.lineBlockAt(lineObj.from);
        marks.push({
          topPct: Math.max(0, Math.min(99, (block.top / totalH) * 100)),
          line: lineObj.number,
          current: lineObj.number === spec.activeLine,
        });
      }
      count++;
    }
    setSearchRulerMarks(marks);
  };

  // Mount CodeMirror instance ONCE per file load (settings updates reconfigure compartments without rebuilding!)
  useEffect(() => {
    if (loading || !fileInfo || !hostRef.current) return;
    if (fileInfo.tooLarge || fileInfo.isBinary) return;

    const initialDoc =
      fileInfo.draft && fileInfo.draft.content !== fileInfo.content
        ? fileInfo.draft.content
        : fileInfo.content;

    const curSettings = settingsRef.current;

    const customKeys = Prec.highest(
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
            void handleSaveRef.current(false);
            return true;
          },
        },
        {
          key: 'Mod-l',
          run: () => {
            void quoteSelectionRef.current();
            return true;
          },
        },
        {
          key: 'Mod-Shift-m',
          run: (v) => {
            openInlineCommentAtSelectionRef.current(v);
            return true;
          },
        },
        {
          key: 'Mod-i',
          run: (v) => {
            openInlineEditRef.current(v);
            return true;
          },
        },
        {
          key: 'Mod-Shift-y',
          run: () => {
            const firstHunk = aiHunksRef.current[0];
            if (!firstHunk) return false;
            aiHunkActionRef.current.onKeep(firstHunk.index);
            return true;
          },
        },
        {
          key: 'Mod-Shift-n',
          run: () => {
            const firstHunk = aiHunksRef.current[0];
            if (!firstHunk) return false;
            aiHunkActionRef.current.onReject(firstHunk.index);
            return true;
          },
        },
        {
          key: 'Shift-Alt-f',
          run: () => {
            void handleFormatRef.current(false);
            return true;
          },
        },
        {
          key: 'Ctrl-Alt-l',
          run: (v) => {
            if (settingsRef.current.turboConsoleLog) {
              insertTurboConsoleLog(v, fileInfo.language, fileName);
              return true;
            }
            return false;
          },
        },
        {
          key: 'F2',
          run: (v) => {
            openRenameAtCursor(v);
            return true;
          },
        },
        {
          key: 'F8',
          run: (v) => {
            const list = diagListRef.current;
            if (!list.length) return false;
            const curLine = v.state.doc.lineAt(v.state.selection.main.head).number;
            const next = list.find((d) => d.line > curLine) || list[0];
            if (!next || next.line < 1 || next.line > v.state.doc.lines) return false;
            const ln = v.state.doc.line(next.line);
            const pos = ln.from + Math.max(0, Math.min(ln.length, (next.col || 1) - 1));
            v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
            return true;
          },
        },
        {
          key: 'Shift-F8',
          run: (v) => {
            const list = diagListRef.current;
            if (!list.length) return false;
            const curLine = v.state.doc.lineAt(v.state.selection.main.head).number;
            const prev = [...list].reverse().find((d) => d.line < curLine) || list[list.length - 1];
            if (!prev || prev.line < 1 || prev.line > v.state.doc.lines) return false;
            const ln = v.state.doc.line(prev.line);
            const pos = ln.from + Math.max(0, Math.min(ln.length, (prev.col || 1) - 1));
            v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
            return true;
          },
        },
        {
          key: 'F4',
          run: () => {
            if (!onNextSearchMatchRef.current) return false;
            onNextSearchMatchRef.current();
            return true;
          },
        },
        {
          key: 'Shift-F4',
          run: () => {
            if (!onPrevSearchMatchRef.current) return false;
            onPrevSearchMatchRef.current();
            return true;
          },
        },
        {
          key: 'F12',
          run: (v) => {
            if (!onGotoDefRef.current) return false;
            const head = v.state.selection.main.head;
            const ln = v.state.doc.lineAt(head);
            const coords = v.coordsAtPos(head);
            onGotoDefRef.current(
              ln.number,
              head - ln.from + 1,
              coords ? { x: coords.left, y: coords.bottom } : undefined,
            );
            return true;
          },
        },
        {
          key: 'Shift-F12',
          run: (v) => {
            if (!onFindRefsRef.current) return false;
            const sel = v.state.selection.main;
            const head = sel.head;
            const ln = v.state.doc.lineAt(head);
            let word = sel.from !== sel.to ? v.state.sliceDoc(sel.from, sel.to).trim() : '';
            if (!word) {
              const wr = v.state.wordAt(head);
              if (wr) word = v.state.sliceDoc(wr.from, wr.to);
            }
            const coords = v.coordsAtPos(head);
            if (word) {
              onFindRefsRef.current(
                ln.number,
                head - ln.from + 1,
                word,
                coords ? { x: coords.left, y: coords.bottom } : undefined,
              );
            }
            return true;
          },
        },
        {
          key: 'Mod-f',
          run: () => {
            openFindBarRef.current(false);
            return true;
          },
        },
        {
          key: 'Mod-Alt-f',
          run: () => {
            openFindBarRef.current(true);
            return true;
          },
        },
        {
          key: 'Mod-h',
          run: () => {
            openFindBarRef.current(true);
            return true;
          },
        },
        {
          key: 'Mod-.',
          run: (v) => {
            void openQuickFixRef.current(v);
            return true;
          },
        },
        {
          key: 'Alt-F12',
          run: (v) => {
            void openInlinePeekRef.current(v);
            return true;
          },
        },
        {
          key: 'Mod-F12',
          run: (v) => {
            if (!onGotoImplRef.current) return false;
            const head = v.state.selection.main.head;
            const ln = v.state.doc.lineAt(head);
            const coords = v.coordsAtPos(head);
            onGotoImplRef.current(ln.number, head - ln.from + 1, coords ? { x: coords.left, y: coords.bottom } : undefined);
            return true;
          },
        },
        {
          key: 'Alt-Mod-k',
          run: (v) => {
            setBookmarkedLines(toggleBookmarkAtLine(v));
            return true;
          },
        },
        {
          key: 'Alt-Mod-n',
          run: (v) => {
            jumpBookmark(v, 1);
            return true;
          },
        },
        {
          key: 'Alt-Mod-p',
          run: (v) => {
            jumpBookmark(v, -1);
            return true;
          },
        },
        {
          key: 'Mod-=',
          run: () => {
            const cur = settingsRef.current.fontSize || 13;
            onUpdateSettingsRef.current?.({ fontSize: Math.min(28, cur + 1) });
            return true;
          },
        },
        {
          key: 'Mod--',
          run: () => {
            const cur = settingsRef.current.fontSize || 13;
            onUpdateSettingsRef.current?.({ fontSize: Math.max(10, cur - 1) });
            return true;
          },
        },
        {
          key: 'Mod-0',
          run: (v) => {
            if (chordKActiveRef.current) {
              chordKActiveRef.current = false;
              if (chordKTimerRef.current) window.clearTimeout(chordKTimerRef.current);
              runFoldAll(v);
              return true;
            }
            onUpdateSettingsRef.current?.({ fontSize: 13 });
            return true;
          },
        },
        {
          key: 'Mod-k',
          run: () => {
            chordKActiveRef.current = true;
            if (chordKTimerRef.current) window.clearTimeout(chordKTimerRef.current);
            chordKTimerRef.current = window.setTimeout(() => {
              chordKActiveRef.current = false;
            }, 1200);
            return true;
          },
        },
        {
          key: 'Mod-j',
          run: (v) => {
            if (chordKActiveRef.current) {
              chordKActiveRef.current = false;
              if (chordKTimerRef.current) window.clearTimeout(chordKTimerRef.current);
              runUnfoldAll(v);
              return true;
            }
            return false;
          },
        },
      ]),
    );

    const resolveCmdLinkRange = (v: EditorView, pos: number): { from: number; to: number } | null => {
      const ln = v.state.doc.lineAt(pos);
      const col = pos - ln.from;
      const text = ln.text;
      if (/(?:from|require|import)\s*\(?/.test(text)) {
        const strRe = /['"]([^'"]+)['"]/g;
        let sm: RegExpExecArray | null;
        while ((sm = strRe.exec(text)) !== null) {
          if (col >= sm.index && col <= sm.index + sm[0].length) {
            return { from: ln.from + sm.index + 1, to: ln.from + sm.index + sm[0].length - 1 };
          }
        }
      }
      const isId = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
      let pivot = -1;
      if (col < text.length && isId(text[col])) pivot = col;
      else if (col > 0 && isId(text[col - 1])) pivot = col - 1;
      if (pivot >= 0) {
        let s = pivot;
        let e = pivot;
        while (s > 0 && isId(text[s - 1])) s--;
        while (e < text.length && isId(text[e])) e++;
        if (e - s >= 2) return { from: ln.from + s, to: ln.from + e };
      }
      return null;
    };

    const applyCmdLink = (v: EditorView, linkRange: { from: number; to: number }) => {
      const prev = lastCmdLinkRangeRef.current;
      v.dom.classList.add('cm-cmd-pointer');
      v.contentDOM.style.cursor = 'pointer';
      if (!prev || prev.from !== linkRange.from || prev.to !== linkRange.to) {
        lastCmdLinkRangeRef.current = linkRange;
        v.dispatch({ effects: setCmdLinkEffect.of(linkRange) });
      }
    };

    const clearCmdHover = (v?: EditorView | null) => {
      const target = v || viewRef.current;
      const had = lastCmdLinkRangeRef.current !== null;
      lastCmdLinkRangeRef.current = null;
      if (target) {
        target.dom.classList.remove('cm-cmd-pointer');
        target.contentDOM.style.cursor = '';
        if (had) target.dispatch({ effects: setCmdLinkEffect.of(null) });
      }
    };

    const navHandlers = EditorView.domEventHandlers({
      mousedown: (e, v) => {
        if ((e.metaKey || e.ctrlKey) && e.button === 0 && !e.shiftKey && !e.altKey && onGotoDefRef.current) {
          const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos !== null) {
            e.preventDefault();
            setHoverDef(null);
            clearCmdHover(v);
            const ln = v.state.doc.lineAt(pos);
            onGotoDefRef.current(ln.number, pos - ln.from + 1, { x: e.clientX, y: e.clientY });
            return true;
          }
        }
        return false;
      },
      mousemove: (e, v) => {
        lastMouseCoordsRef.current = { x: e.clientX, y: e.clientY };
        if (hoverTimerRef.current) {
          window.clearTimeout(hoverTimerRef.current);
          hoverTimerRef.current = null;
        }
        if (normalHoverTimerRef.current) {
          window.clearTimeout(normalHoverTimerRef.current);
          normalHoverTimerRef.current = null;
        }
        const cx = e.clientX;
        const cy = e.clientY;
        if (!(e.metaKey || e.ctrlKey) || fileInfo.largeFileMode) {
          if (cmdKeyHeldRef.current) {
            cmdKeyHeldRef.current = false;
            clearCmdHover(v);
          }
          setHoverDef(null);
          // Ordinary hover (without Cmd): after 550ms show lightweight LSP type/JSDoc hover card if LSP is active
          if (
            !fileInfo.largeFileMode &&
            settingsRef.current.lspEnabled !== false &&
            lspActiveRef.current &&
            LSP_SUPPORTED_LANGS.has(fileInfo.language)
          ) {
            normalHoverTimerRef.current = window.setTimeout(() => {
              const pos = v.posAtCoords({ x: cx, y: cy });
              if (pos === null) return;
              const range = resolveCmdLinkRange(v, pos);
              if (!range) return;
              const ln = v.state.doc.lineAt(pos);
              const col = pos - ln.from + 1;
              const hoverSeq = ++hoverSeqRef.current;
              const vw = window.innerWidth || 960;
              const cardX = Math.max(10, Math.min(cx, vw - 340));
              const cardY = Math.max(40, cy + 16);
              void bridge
                .callTool<LspHoverResult>('agy_lsp_hover', {
                  absPath,
                  line: ln.number,
                  col,
                  workspaceRoot: repoPath,
                })
                .then((hRes) => {
                  if (hoverSeq !== hoverSeqRef.current) return;
                  if (hRes?.found && hRes.contents) {
                    setHoverDef({
                      x: cardX,
                      y: cardY,
                      srcLine: ln.number,
                      srcCol: col,
                      lspContents: hRes.contents,
                      isLsp: true,
                    });
                  }
                })
                .catch(() => {});
            }, 550);
          }
          return false;
        }
        cmdKeyHeldRef.current = true;
        const posNow = v.posAtCoords({ x: cx, y: cy });
        const linkRange = posNow !== null ? resolveCmdLinkRange(v, posNow) : null;
        if (linkRange) {
          applyCmdLink(v, linkRange);
        } else {
          clearCmdHover(v);
        }
        hoverTimerRef.current = window.setTimeout(() => {
          const pos = v.posAtCoords({ x: cx, y: cy });
          if (pos === null) return;
          const ln = v.state.doc.lineAt(pos);
          const col = pos - ln.from + 1;
          const hoverSeq = ++hoverSeqRef.current;
          const vw = window.innerWidth || 960;
          const cardX = Math.max(10, Math.min(cx, vw - 340));
          const cardY = Math.max(40, cy + 16);
          const fallbackDefHover = () => {
            void bridge
              .callTool<import('@shared/types').DefinitionResult>('agy_fs_goto_definition', {
                absPath,
                line: ln.number,
                col,
                repoPath,
              })
              .then((res) => {
                if (hoverSeq !== hoverSeqRef.current) return;
                const first = res.locations?.[0];
                if (first) {
                  setHoverDef({
                    x: cardX,
                    y: cardY,
                    srcLine: ln.number,
                    srcCol: col,
                    symbol: res.symbol,
                    loc: first,
                  });
                  // X-Ray Peek: fetch real 12 lines of implementation source around definition
                  void bridge
                    .callTool<{ content?: string }>('agy_fs_read_file', { absPath: first.absPath })
                    .then((fRes) => {
                      if (hoverSeq !== hoverSeqRef.current || !fRes?.content) return;
                      const allLines = fRes.content.split(/\r?\n/);
                      const startIdx = Math.max(0, first.line - 1);
                      const slice = allLines.slice(startIdx, startIdx + 12);
                      if (slice.length > 0) {
                        setHoverDef((prev) =>
                          prev && prev.loc?.absPath === first.absPath
                            ? { ...prev, xrayLines: slice, xrayStartLine: first.line }
                            : prev,
                        );
                      }
                    })
                    .catch(() => {});
                } else {
                  setHoverDef(null);
                }
              })
              .catch(() => {});
          };
          if (settingsRef.current.lspEnabled !== false && LSP_SUPPORTED_LANGS.has(fileInfo.language)) {
            void bridge
              .callTool<LspHoverResult>('agy_lsp_hover', {
                absPath,
                line: ln.number,
                col,
                workspaceRoot: repoPath,
              })
              .then((hRes) => {
                if (hoverSeq !== hoverSeqRef.current) return;
                if (hRes?.found && hRes.contents) {
                  setHoverDef({
                    x: cardX,
                    y: cardY,
                    srcLine: ln.number,
                    srcCol: col,
                    lspContents: hRes.contents,
                    isLsp: true,
                  });
                  // Also attach X-Ray source preview for Cmd-hover
                  void bridge
                    .callTool<import('@shared/types').DefinitionResult>('agy_fs_goto_definition', {
                      absPath,
                      line: ln.number,
                      col,
                      repoPath,
                    })
                    .then((defRes) => {
                      const first = defRes.locations?.[0];
                      if (!first || hoverSeq !== hoverSeqRef.current) return;
                      return bridge.callTool<{ content?: string }>('agy_fs_read_file', { absPath: first.absPath }).then((fRes) => {
                        if (hoverSeq !== hoverSeqRef.current || !fRes?.content) return;
                        const slice = fRes.content.split(/\r?\n/).slice(Math.max(0, first.line - 1), Math.max(0, first.line - 1) + 12);
                        if (slice.length > 0) {
                          setHoverDef((prev) => (prev ? { ...prev, loc: first, xrayLines: slice, xrayStartLine: first.line } : prev));
                        }
                      });
                    })
                    .catch(() => {});
                } else {
                  fallbackDefHover();
                }
              })
              .catch(() => {
                if (hoverSeq === hoverSeqRef.current) fallbackDefHover();
              });
          } else {
            fallbackDefHover();
          }
        }, 420);
        return false;
      },
      mouseleave: (_e, v) => {
        lastMouseCoordsRef.current = null;
        if (hoverTimerRef.current) {
          window.clearTimeout(hoverTimerRef.current);
          hoverTimerRef.current = null;
        }
        if (normalHoverTimerRef.current) {
          window.clearTimeout(normalHoverTimerRef.current);
          normalHoverTimerRef.current = null;
        }
        cmdKeyHeldRef.current = false;
        clearCmdHover(v);
        setHoverDef(null);
        return false;
      },
    });

    let state: EditorState;
    try {
      state = EditorState.create({
        doc: initialDoc,
        extensions: [
          lineNumbers(),
          buildBookmarkExtension((lines) => setBookmarkedLines(lines)),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          foldGutter(),
          indentOnInput(),
          bracketMatching(),
          highlightSelectionMatches(),
          buildLocalFindHighlight(),
          ...(!fileInfo.largeFileMode
            ? [buildColorSwatchExtension((info) => setColorPicker(info))]
            : []),
          buildInternalDragGuard(),
          buildGitBlameExtension((info, rect) => {
            setBlamePopover({
              info,
              x: Math.max(12, Math.min(rect.left, (window.innerWidth || 960) - 340)),
              y: Math.max(12, Math.min(rect.bottom + 6, (window.innerHeight || 720) - 180)),
            });
          }),
          buildAiInlineDiffExtension({
            onKeep: (idx) => aiHunkActionRef.current.onKeep(idx),
            onReject: (idx) => aiHunkActionRef.current.onReject(idx),
            onOpenDiff: () => aiHunkActionRef.current.onOpenDiff(),
          }),
          buildErrorLensExtension(),
          buildInlineCommentsExtension(),
          tabSizeComp.current.of(
            EditorState.tabSize.of(fileInfo.editorConfig?.indentSize || curSettings.tabSize),
          ),
          wsComp.current.of(buildWhitespaceExtension(Boolean(curSettings.renderWhitespace))),
          wrapComp.current.of(curSettings.wordWrap ? EditorView.lineWrapping : []),
          themeComp.current.of(
            createEditorTheme(curSettings.syntaxTheme || 'github-dark-default', isDark, curSettings.fontSize),
          ),
          phrasesComp.current.of(getSearchPhrases(locale)),
          readOnlyComp.current.of(EditorState.readOnly.of(isProtectedReadOnlyRef.current)),
          ...getLanguageExtension(fileInfo.language),
          extrasComp.current.of(
            buildCursorExtras({
              settings: {
                ...curSettings,
                tabSize: fileInfo.editorConfig?.indentSize || curSettings.tabSize,
              },
              language: fileInfo.language,
              absPath,
              repoRoot: repoPath,
              largeFileMode: Boolean(fileInfo.largeFileMode),
            }),
          ),
          customKeys,
          keymap.of([
            {
              key: 'Escape',
              run: () => {
                if (sigHelpOpenRef.current) {
                  setSigHelp(null);
                  return true;
                }
                if (searchHighlightRef.current && onClearSearchHighlightRef.current) {
                  onClearSearchHighlightRef.current();
                  return true;
                }
                return false;
              },
            },
          ]),
          navHandlers,
          buildCmdLinkHighlight(),
          buildGitGutter(),
          buildGlobalSearchHighlight(),
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              setFindDocVersion((n) => n + 1);
            }
            if (update.selectionSet || update.docChanged) {
              const sel = update.state.selection.main;
              const head = sel.head;
              const line = update.state.doc.lineAt(head);
              setCursorHasDiag(diagListRef.current.some((d) => d.line === line.number));
              const ranges = update.state.selection.ranges;
              let chars = 0;
              for (const r of ranges) chars += Math.abs(r.to - r.from);
              publishEditorCursor({
                line: line.number,
                col: head - line.from + 1,
                selectionChars: chars,
                selectionCount: ranges.length,
              });
              if (line.number !== lastReportedLineRef.current) {
                lastReportedLineRef.current = line.number;
                onCursorChange(line.number, head - line.from + 1, fileInfo.language);
              }

              // LSP signatureHelp trigger when cursor is inside unclosed `(`
              if (sigHelpTimerRef.current) {
                window.clearTimeout(sigHelpTimerRef.current);
                sigHelpTimerRef.current = null;
              }
              if (
                lspActiveRef.current &&
                !fileInfo.largeFileMode &&
                settingsRef.current.lspEnabled !== false &&
                LSP_SUPPORTED_LANGS.has(fileInfo.language) &&
                sel.from === sel.to
              ) {
                const prefix = line.text.slice(0, head - line.from);
                let depth = 0;
                let insideCall = false;
                for (let ci = prefix.length - 1; ci >= 0; ci--) {
                  const ch = prefix[ci];
                  if (ch === ')') depth++;
                  else if (ch === '(') {
                    if (depth === 0) {
                      insideCall = true;
                      break;
                    }
                    depth--;
                  }
                }
                if (insideCall) {
                  const sigLine = line.number;
                  const sigCol = head - line.from + 1;
                  const sigHead = head;
                  const sigSeq = ++sigHelpSeqRef.current;
                  sigHelpTimerRef.current = window.setTimeout(() => {
                    sigHelpTimerRef.current = null;
                    void bridge
                      .callTool<LspSignatureHelpResult>('agy_lsp_signature_help', {
                        absPath,
                        line: sigLine,
                        col: sigCol,
                        workspaceRoot: repoPath,
                      })
                      .then((res) => {
                        if (sigSeq !== sigHelpSeqRef.current || !viewRef.current) return;
                        if (!res?.found || !res.signatures?.length) {
                          setSigHelp(null);
                          return;
                        }
                        const sigIdx = Math.min(res.activeSignature ?? 0, res.signatures.length - 1);
                        const activeSig = res.signatures[Math.max(0, sigIdx)];
                        const coords = viewRef.current.coordsAtPos(sigHead);
                        if (!coords || !activeSig) {
                          setSigHelp(null);
                          return;
                        }
                        const vw = window.innerWidth || 960;
                        const x = Math.max(10, Math.min(coords.left, vw - 420));
                        const above = coords.top > 110;
                        const y = above ? coords.top - 8 : coords.bottom + 8;
                        setSigHelp({
                          x,
                          y,
                          above,
                          label: activeSig.label,
                          activeParameter: res.activeParameter ?? 0,
                          parameters: activeSig.parameters || [],
                          documentation: activeSig.documentation,
                        });
                      })
                      .catch(() => {});
                  }, 180);
                } else if (sigHelpOpenRef.current) {
                  sigHelpSeqRef.current++;
                  setSigHelp(null);
                }
              } else if (sigHelpOpenRef.current) {
                sigHelpSeqRef.current++;
                setSigHelp(null);
              }

              if (sel.from !== sel.to) {
                const selectedText = update.state.sliceDoc(sel.from, sel.to);
                if (selectedText.trim().length > 0) {
                  const startLine = update.state.doc.lineAt(sel.from).number;
                  const endLine = update.state.doc.lineAt(sel.to).number;
                  onActiveSelectionChangeRef.current?.({ startLine, endLine, text: selectedText.slice(0, 4000) });
                  const coords = update.view.coordsAtPos(sel.from) || update.view.coordsAtPos(sel.to);
                  if (coords) {
                    const vw = window.innerWidth || 960;
                    const bubbleW = 310;
                    const x = Math.max(10, Math.min(coords.left, vw - bubbleW - 10));
                    const y = coords.top > 56 ? coords.top - 38 : coords.bottom + 8;
                    setSelectionBubble({ x, y, startLine, endLine, text: selectedText });
                  }
                } else {
                  setSelectionBubble(null);
                  onActiveSelectionChangeRef.current?.(null);
                }
              } else {
                setSelectionBubble(null);
                onActiveSelectionChangeRef.current?.(null);
              }
            }
            if (update.docChanged) {
              if (applyingSyncRef.current) {
                return;
              }
              if (!dirtyRef.current) {
                dirtyRef.current = true;
                setDirty(true);
                onDirtyChange(true);
              }
              if (dirtyCheckTimerRef.current) window.clearTimeout(dirtyCheckTimerRef.current);
              dirtyCheckTimerRef.current = window.setTimeout(() => {
                dirtyCheckTimerRef.current = null;
                const vNow = viewRef.current;
                if (!vNow) return;
                const text = vNow.state.doc.toString();
                const isDirty = text !== diskContentRef.current;
                if (dirtyRef.current !== isDirty) {
                  dirtyRef.current = isDirty;
                  setDirty(isDirty);
                  onDirtyChange(isDirty);
                }
                if (isMarkdown) {
                  setMdHtml(renderMarkdownSafe(text));
                  setMdToc(extractMarkdownToc(text));
                }
                if (onDocSyncOutRef.current) {
                  onDocSyncOutRef.current(absPath, text);
                }

                // 800ms debounced Auto Save & shadow draft persistence (disabled for encodingWarning / readOnly)
                if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
                draftTimerRef.current = window.setTimeout(() => {
                  if (text !== diskContentRef.current) {
                    void bridge.callTool('agy_draft_save', {
                      absPath,
                      content: text,
                      baseSha256: shaRef.current,
                    }).catch(() => {});
                    if (settingsRef.current.autoSave && !isProtectedReadOnlyRef.current && !fileInfo.encodingWarning) {
                      void handleSaveRef.current(false);
                    }
                  } else {
                    void bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
                  }
                }, settingsRef.current.autoSave ? 800 : 620);

                // 300ms debounced LSP didChange sync (replaces agy_fs_lint when LSP is active)
                const useLspSync =
                  settingsRef.current.lspEnabled !== false &&
                  LSP_SUPPORTED_LANGS.has(fileInfo.language) &&
                  !fileInfo.largeFileMode &&
                  text.length <= 1024 * 1024;
                if (useLspSync) {
                  if (lspSyncTimerRef.current) window.clearTimeout(lspSyncTimerRef.current);
                  lspSyncTimerRef.current = window.setTimeout(() => {
                    const nextVer = ++lspVersionRef.current;
                    const syncSeq = ++lspSyncSeqRef.current;
                    void bridge
                      .callTool<LspSyncResult>('agy_lsp_sync', {
                        action: 'change',
                        absPath,
                        workspaceRoot: repoPath,
                        text,
                        version: nextVer,
                      })
                      .then((syncRes) => {
                        if (syncSeq !== lspSyncSeqRef.current || !viewRef.current) return;
                        if (syncRes.lspActive) {
                          lspActiveRef.current = true;
                          onLspStatusChangeRef.current?.({ active: true, langGroup: syncRes.langGroup });
                          applyDiagnostics(syncRes.diagnostics || []);
                          if (lspDiagPollRef.current) window.clearTimeout(lspDiagPollRef.current);
                          lspDiagPollRef.current = window.setTimeout(() => {
                            void bridge
                              .callTool<LspSyncResult>('agy_lsp_sync', {
                                action: 'diagnostics',
                                absPath,
                                workspaceRoot: repoPath,
                              })
                              .then((dRes) => {
                                if (syncSeq === lspSyncSeqRef.current && viewRef.current && dRes.lspActive) {
                                  applyDiagnostics(dRes.diagnostics || []);
                                }
                              })
                              .catch(() => {});
                          }, 400);
                        } else {
                          lspActiveRef.current = false;
                          onLspStatusChangeRef.current?.({ active: false });
                          if (settingsRef.current.errorLens) void runDiagnostics(text);
                        }
                      })
                      .catch(() => {});
                  }, 150);
                } else if (settingsRef.current.errorLens && !lspActiveRef.current) {
                  if (lintTimerRef.current) window.clearTimeout(lintTimerRef.current);
                  lintTimerRef.current = window.setTimeout(() => {
                    void runDiagnostics(text);
                  }, 720);
                }
              }, 180);
            }
          }),
        ],
      });
    } catch {
      // Safe fallback to plain editable mode if any language/extra extension fails
      state = EditorState.create({
        doc: initialDoc,
        extensions: [
          lineNumbers(),
          history(),
          themeComp.current.of(
            createEditorTheme(curSettings.syntaxTheme || 'github-dark-default', isDark, curSettings.fontSize),
          ),
          customKeys,
          buildLocalFindHighlight(),
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
        ],
      });
    }

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    setFindDocVersion((n) => n + 1);

    const computeSticky = () => {
      if (!settingsRef.current.stickyScroll || fileInfo.largeFileMode || view.scrollDOM.scrollTop < 18) {
        setStickyScopes((prev) => (prev.length > 0 ? [] : prev));
        return;
      }
      const topBlock = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 4);
      const topLn = view.state.doc.lineAt(topBlock.from).number;
      if (topLn <= 2) {
        setStickyScopes((prev) => (prev.length > 0 ? [] : prev));
        return;
      }
      const scopeRe = /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|def\s+\w+|(?:public|private|protected|static|async)\s+\w+\s*\(|const\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>)/;
      const found: Array<{ line: number; text: string; indent: number }> = [];
      let minIndent = Infinity;
      const scanStart = Math.max(1, topLn - 260);
      for (let ln = topLn - 1; ln >= scanStart; ln--) {
        const text = view.state.doc.line(ln).text;
        const trimmed = text.trim();
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue;
        const indent = text.length - text.trimStart().length;
        if (indent < minIndent && scopeRe.test(text)) {
          minIndent = indent;
          found.unshift({ line: ln, text: trimmed.slice(0, 110), indent });
          if (indent === 0 || found.length >= 2) break;
        }
      }
      const next = found.slice(0, 2).map(({ line, text }) => ({ line, text }));
      setStickyScopes((prev) => {
        if (prev.length === next.length && prev.every((p, idx) => p.line === next[idx].line)) return prev;
        return next;
      });
    };

    const updateRulerOffset = () => {
      const el = rulerRef.current;
      if (!el) return;
      const gutter = view.dom.querySelector('.cm-gutters') as HTMLElement | null;
      const gutterW = gutter ? gutter.getBoundingClientRect().width : 54;
      const scrollL = view.scrollDOM.scrollLeft || 0;
      el.style.left = `calc(${Math.round(gutterW - scrollL)}px + ${settingsRef.current.rulerColumn}ch)`;
    };
    requestAnimationFrame(updateRulerOffset);

    const onEditorScroll = () => {
      setSelectionBubble(null);
      setHoverDef(null);
      setSigHelp(null);
      computeSticky();
      updateRulerOffset();
    };
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if ((e.key === 'Meta' || e.key === 'Control') && !fileInfo.largeFileMode) {
        cmdKeyHeldRef.current = true;
        const coords = lastMouseCoordsRef.current;
        if (coords) {
          const rect = view.contentDOM.getBoundingClientRect();
          if (coords.x >= rect.left && coords.x <= rect.right && coords.y >= rect.top && coords.y <= rect.bottom) {
            const posNow = view.posAtCoords(coords);
            const linkRange = posNow !== null ? resolveCmdLinkRange(view, posNow) : null;
            if (linkRange) {
              applyCmdLink(view, linkRange);
            } else {
              clearCmdHover(view);
            }
          }
        }
      }
    };
    const onGlobalKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Meta' || e.key === 'Control') {
        cmdKeyHeldRef.current = false;
        clearCmdHover(view);
      }
    };
    const flushAutoSave = () => {
      if (settingsRef.current.autoSave && dirtyRef.current && !isProtectedReadOnlyRef.current && !fileInfo.encodingWarning) {
        void handleSaveRef.current(false);
      }
    };
    const onWindowBlur = () => {
      cmdKeyHeldRef.current = false;
      lastMouseCoordsRef.current = null;
      clearCmdHover(view);
      setHoverDef(null);
      setSigHelp(null);
      setBlamePopover(null);
      flushAutoSave();
    };
    const onEditorFocusOut = () => {
      flushAutoSave();
    };
    view.contentDOM.addEventListener('focusout', onEditorFocusOut);
    const onGutterMouseMove = (e: MouseEvent) => {
      const anchorLn = gutterDragAnchorLineRef.current;
      if (anchorLn === null) return;
      const pos = view.posAtCoords({ x: view.contentDOM.getBoundingClientRect().left + 12, y: e.clientY });
      if (pos === null) return;
      const curLn = view.state.doc.lineAt(pos).number;
      const startLn = Math.min(anchorLn, curLn);
      const endLn = Math.max(anchorLn, curLn);
      const from = view.state.doc.line(startLn).from;
      const to = Math.min(view.state.doc.length, view.state.doc.line(endLn).to + (endLn < view.state.doc.lines ? 1 : 0));
      view.dispatch({ selection: { anchor: from, head: to } });
    };
    const onGutterMouseUp = () => {
      gutterDragAnchorLineRef.current = null;
    };
    const onGutterMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.cm-lineNumbers .cm-gutterElement')) return;
      const pos = view.posAtCoords({ x: view.contentDOM.getBoundingClientRect().left + 12, y: e.clientY });
      if (pos === null) return;
      const ln = view.state.doc.lineAt(pos);
      e.preventDefault();
      gutterDragAnchorLineRef.current = ln.number;
      const to = Math.min(view.state.doc.length, ln.to + (ln.number < view.state.doc.lines ? 1 : 0));
      view.dispatch({ selection: { anchor: ln.from, head: to } });
      view.focus();
    };
    view.dom.addEventListener('mousedown', onGutterMouseDown);
    view.scrollDOM.addEventListener('scroll', onEditorScroll, { passive: true });
    window.addEventListener('keydown', onGlobalKeyDown);
    window.addEventListener('keyup', onGlobalKeyUp);
    window.addEventListener('mousemove', onGutterMouseMove);
    window.addEventListener('mouseup', onGutterMouseUp);
    window.addEventListener('blur', onWindowBlur);

    if (jumpLine && jumpLine > 0 && jumpLine <= view.state.doc.lines) {
      const lineObj = view.state.doc.line(jumpLine);
      const colOff =
        typeof jumpCol === 'number' && jumpCol > 1
          ? Math.max(0, Math.min(lineObj.length, jumpCol - 1))
          : searchHighlightRef.current && searchHighlightRef.current.activeLine === jumpLine
            ? Math.max(0, Math.min(lineObj.length, searchHighlightRef.current.activeColumn - 1))
            : 0;
      const targetPos = lineObj.from + colOff;
      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'center' }),
      });
    } else {
      const viewStateKey = `${paneId}:${absPath}`;
      const savedState = editorViewStateMap.get(viewStateKey);
      if (savedState) {
        const maxPos = view.state.doc.length;
        view.dispatch({
          selection: {
            anchor: Math.min(savedState.anchor, maxPos),
            head: Math.min(savedState.head, maxPos),
          },
        });
        requestAnimationFrame(() => {
          if (viewRef.current) {
            viewRef.current.scrollDOM.scrollTop = savedState.scrollTop;
            viewRef.current.scrollDOM.scrollLeft = savedState.scrollLeft || 0;
          }
        });
      }
    }
    if (searchHighlightRef.current) {
      view.dispatch({ effects: setGlobalSearchEffect.of(searchHighlightRef.current) });
      requestAnimationFrame(() => recomputeSearchRuler(viewRef.current, searchHighlightRef.current));
    }

    // On-demand LSP didOpen sync (with automatic fallback to agy_fs_lint when LSP is unavailable)
    const canInitLsp =
      curSettings.lspEnabled !== false &&
      LSP_SUPPORTED_LANGS.has(fileInfo.language) &&
      !fileInfo.largeFileMode &&
      fileInfo.size <= 1024 * 1024;
    lspActiveRef.current = false;
    lspVersionRef.current = 1;
    const openSyncSeq = ++lspSyncSeqRef.current;
    if (canInitLsp) {
      void bridge
        .callTool<LspSyncResult>('agy_lsp_sync', {
          action: 'open',
          absPath,
          workspaceRoot: repoPath,
          text: initialDoc,
          version: 1,
        })
        .then((syncRes) => {
          if (openSyncSeq !== lspSyncSeqRef.current || !viewRef.current) return;
          if (syncRes.lspActive) {
            lspActiveRef.current = true;
            onLspStatusChangeRef.current?.({ active: true, langGroup: syncRes.langGroup });
            applyDiagnostics(syncRes.diagnostics || []);
            lspDiagPollRef.current = window.setTimeout(() => {
              void bridge
                .callTool<LspSyncResult>('agy_lsp_sync', {
                  action: 'diagnostics',
                  absPath,
                  workspaceRoot: repoPath,
                })
                .then((dRes) => {
                  if (openSyncSeq === lspSyncSeqRef.current && viewRef.current && dRes.lspActive) {
                    applyDiagnostics(dRes.diagnostics || []);
                  }
                })
                .catch(() => {});
            }, 500);
          } else {
            lspActiveRef.current = false;
            onLspStatusChangeRef.current?.({ active: false });
            if (settingsRef.current.errorLens) {
              lintTimerRef.current = window.setTimeout(() => void runDiagnostics(initialDoc), 250);
            }
          }
        })
        .catch(() => {
          if (openSyncSeq !== lspSyncSeqRef.current) return;
          lspActiveRef.current = false;
          onLspStatusChangeRef.current?.({ active: false });
          if (settingsRef.current.errorLens) {
            lintTimerRef.current = window.setTimeout(() => void runDiagnostics(initialDoc), 250);
          }
        });
    } else {
      onLspStatusChangeRef.current?.({ active: false });
      if (curSettings.errorLens && !fileInfo.largeFileMode) {
        lintTimerRef.current = window.setTimeout(() => {
          void runDiagnostics(initialDoc);
        }, 350);
      }
    }
    if (repoPath && !fileInfo.largeFileMode) {
      void bridge
        .callTool<{ changes: import('@shared/types').GitGutterChange[] }>('agy_fs_git_gutter', {
          repoPath,
          absPath,
        })
        .then((res) => {
          if (viewRef.current) {
            viewRef.current.dispatch({ effects: setGitGutterEffect.of(res.changes || []) });
          }
        })
        .catch(() => {});
    }

    return () => {
      flushAutoSave();
      setEditorViewState(`${paneId}:${absPath}`, {
        scrollTop: view.scrollDOM.scrollTop,
        scrollLeft: view.scrollDOM.scrollLeft,
        anchor: view.state.selection.main.anchor,
        head: view.state.selection.main.head,
      });
      view.contentDOM.removeEventListener('focusout', onEditorFocusOut);
      view.dom.removeEventListener('mousedown', onGutterMouseDown);
      view.scrollDOM.removeEventListener('scroll', onEditorScroll);
      window.removeEventListener('keydown', onGlobalKeyDown);
      window.removeEventListener('keyup', onGlobalKeyUp);
      window.removeEventListener('mousemove', onGutterMouseMove);
      window.removeEventListener('mouseup', onGutterMouseUp);
      window.removeEventListener('blur', onWindowBlur);
      if (dirtyCheckTimerRef.current) {
        window.clearTimeout(dirtyCheckTimerRef.current);
        dirtyCheckTimerRef.current = null;
      }
      if (normalHoverTimerRef.current) {
        window.clearTimeout(normalHoverTimerRef.current);
        normalHoverTimerRef.current = null;
      }
      if (docSyncTimerRef.current) {
        window.clearTimeout(docSyncTimerRef.current);
        docSyncTimerRef.current = null;
      }
      if (chordKTimerRef.current) {
        window.clearTimeout(chordKTimerRef.current);
        chordKTimerRef.current = null;
      }
      if (hoverTimerRef.current) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (sigHelpTimerRef.current) {
        window.clearTimeout(sigHelpTimerRef.current);
        sigHelpTimerRef.current = null;
      }
      sigHelpSeqRef.current++;
      if (lintTimerRef.current) {
        window.clearTimeout(lintTimerRef.current);
        lintTimerRef.current = null;
      }
      lspSyncSeqRef.current++;
      hoverSeqRef.current++;
      if (lspSyncTimerRef.current) {
        window.clearTimeout(lspSyncTimerRef.current);
        lspSyncTimerRef.current = null;
      }
      if (lspDiagPollRef.current) {
        window.clearTimeout(lspDiagPollRef.current);
        lspDiagPollRef.current = null;
      }
      if (lspActiveRef.current) {
        lspActiveRef.current = false;
        onLspStatusChangeRef.current?.({ active: false });
        void bridge
          .callTool('agy_lsp_sync', { action: 'close', absPath, workspaceRoot: repoPath })
          .catch(() => {});
      }
      view.destroy();
      viewRef.current = null;
    };
  }, [loading, fileInfo?.absPath, fileInfo?.sha256, fileInfo?.mtimeMs]);

  // [A-06] Markdown split-view bidirectional proportional sync scroll with 120ms anti-loop lock
  useEffect(() => {
    if (!isMarkdown || mdMode !== 'split') return;
    const scroller = viewRef.current?.scrollDOM;
    if (!scroller) return;
    const onEditorSplitScroll = () => {
      if (syncSourceRef.current === 'preview') return;
      const pv = mdPreviewRef.current;
      if (!pv) return;
      syncSourceRef.current = 'editor';
      const maxEd = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
      const ratio = scroller.scrollTop / maxEd;
      pv.scrollTop = ratio * Math.max(0, pv.scrollHeight - pv.clientHeight);
      scheduleReleaseMdSyncLock('editor');
    };
    scroller.addEventListener('scroll', onEditorSplitScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onEditorSplitScroll);
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, [isMarkdown, mdMode, loading, fileInfo?.absPath]);

  // Zero-rebuild Compartment updates for theme / fontSize / wrap / tabSize / locale / cursor features
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !fileInfo) return;
    view.dispatch({
      effects: [
        themeComp.current.reconfigure(
          createEditorTheme(settings.syntaxTheme || 'github-dark-default', isDark, settings.fontSize),
        ),
        wrapComp.current.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
        tabSizeComp.current.reconfigure(
          EditorState.tabSize.of(fileInfo.editorConfig?.indentSize || settings.tabSize),
        ),
        wsComp.current.reconfigure(buildWhitespaceExtension(Boolean(settings.renderWhitespace))),
        phrasesComp.current.reconfigure(getSearchPhrases(locale)),
        readOnlyComp.current.reconfigure(EditorState.readOnly.of(isProtectedReadOnly)),
        extrasComp.current.reconfigure(
          buildCursorExtras({
            settings: {
              ...settings,
              tabSize: fileInfo.editorConfig?.indentSize || settings.tabSize,
            },
            language: fileInfo.language,
            absPath,
            repoRoot: repoPath,
            largeFileMode: Boolean(fileInfo.largeFileMode),
          }),
        ),
      ],
    });
    const el = rulerRef.current;
    if (el && settings.rulerColumn > 0) {
      const gutter = view.dom.querySelector('.cm-gutters') as HTMLElement | null;
      const gutterW = gutter ? gutter.getBoundingClientRect().width : 54;
      const scrollL = view.scrollDOM.scrollLeft || 0;
      el.style.left = `calc(${Math.round(gutterW - scrollL)}px + ${settings.rulerColumn}ch)`;
    }
  }, [
    isDark,
    locale,
    isProtectedReadOnly,
    settings.syntaxTheme,
    settings.fontSize,
    settings.wordWrap,
    settings.tabSize,
    fileInfo?.editorConfig?.indentSize,
    settings.renderWhitespace,
    settings.rulerColumn,
    settings.indentRainbow,
    settings.indentGuides,
    settings.highlightMatchingTag,
    settings.autoCloseTag,
    settings.autoRenameTag,
    settings.templateStringConverter,
    settings.pathIntellisense,
    settings.npmIntellisense,
    settings.codeSnippets,
    settings.lspEnabled,
  ]);

  // Async GitLens Blame loader (only when enabled, file belongs to a Git repo, and not largeFileMode)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || loading || !fileInfo || fileInfo.isBinary || fileInfo.tooLarge) return;
    if (!settings.gitBlameInline || !repoPath || fileInfo.largeFileMode) {
      view.dispatch({ effects: setBlameMapEffect.of(new Map()) });
      return;
    }
    let cancelled = false;
    const normRepo = repoPath.replace(/[\\/]+$/, '');
    const rel =
      absPath.startsWith(`${normRepo}/`) || absPath.startsWith(`${normRepo}\\`)
        ? absPath.slice(normRepo.length).replace(/^[\\/]/, '')
        : relPath;
    void bridge
      .callTool<{ lines: GitBlameLineInfo[] }>('agy_git_blame', { repoPath, relPath: rel })
      .then((res) => {
        if (cancelled || !viewRef.current) return;
        const map = new Map<number, GitBlameLineInfo>();
        for (const item of res.lines || []) {
          map.set(item.line, item);
        }
        viewRef.current.dispatch({ effects: setBlameMapEffect.of(map) });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [loading, fileInfo?.absPath, fileInfo?.sha256, fileInfo?.mtimeMs, settings.gitBlameInline, repoPath]);

  // Reset per-file kept AI hunks whenever switching files or file content changes
  useEffect(() => {
    keptAiHunksRef.current.clear();
  }, [absPath, fileInfo?.sha256]);

  // Dismiss Inline Git Blame Commit popover on outside mousedown or Escape
  useEffect(() => {
    if (!blamePopover) return;
    const onOutside = () => setBlamePopover(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setBlamePopover(null);
      }
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [blamePopover]);

  // In-editor Inline AI Diff Review (zero overhead for non-AI files or non-Git repos)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!isAiEdited || !repoPath || loading || !fileInfo || fileInfo.largeFileMode) {
      aiHunksRef.current = [];
      view.dispatch({ effects: setAiHunksEffect.of([]) });
      return;
    }
    let cancelled = false;
    const normRepo = repoPath.replace(/[\\/]+$/, '');
    const rel = absPath.startsWith(`${normRepo}/`) || absPath.startsWith(`${normRepo}\\`) ? absPath.slice(normRepo.length).replace(/^[\\/]/, '') : relPath;

    const syncAiHunks = async () => {
      try {
        const diffRes = await bridge.callTool<DiffResult>('agy_git_diff', {
          repoPath,
          relPath: rel,
          mode: 'working',
        });
        if (cancelled || !viewRef.current) return;
        const parsed: AiInlineHunk[] = (diffRes.hunks || [])
          .filter((h) => !keptAiHunksRef.current.has(h.index))
          .map((h) => {
            let addedCount = 0;
            let deletedCount = 0;
            for (const ln of h.lines || []) {
              if (ln.startsWith('+') && !ln.startsWith('+++')) addedCount++;
              else if (ln.startsWith('-') && !ln.startsWith('---')) deletedCount++;
            }
            return {
              index: h.index,
              newStart: h.newStart,
              newLines: h.newLines,
              addedCount,
              deletedCount,
            };
          });
        aiHunksRef.current = parsed;
        viewRef.current.dispatch({ effects: setAiHunksEffect.of(parsed) });
      } catch {
        if (!cancelled && viewRef.current) {
          aiHunksRef.current = [];
          viewRef.current.dispatch({ effects: setAiHunksEffect.of([]) });
        }
      }
    };

    aiHunkActionRef.current = {
      onKeep: (hunkIndex: number) => {
        keptAiHunksRef.current.add(hunkIndex);
        const next = aiHunksRef.current.filter((h) => h.index !== hunkIndex);
        aiHunksRef.current = next;
        viewRef.current?.dispatch({ effects: setAiHunksEffect.of(next) });
        onToast('已保留该处 AI 修改', 'success');
      },
      onReject: (hunkIndex: number) => {
        void bridge
          .callTool('agy_git_hunk_action', {
            repoPath,
            relPath: rel,
            hunkIndex,
            action: 'revert',
          })
          .then(async () => {
            onToast('已撤销该处 AI 修改', 'info');
            await loadFile(false);
            onSaved();
          })
          .catch((err) => {
            onToast(err instanceof Error ? err.message : '撤销 AI 修改失败', 'error');
          });
      },
      onOpenDiff: () => {
        onOpenDiff?.();
      },
    };

    void syncAiHunks();
    return () => {
      cancelled = true;
    };
  }, [isAiEdited, repoPath, absPath, relPath, loading, fileInfo?.sha256, fileInfo?.mtimeMs]);

  // Toggle ErrorLens on/off dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!settings.errorLens) {
      view.dispatch({ effects: setDiagnosticsEffect.of([]) });
      setDiagCount({ errors: 0, warnings: 0 });
    } else {
      void runDiagnostics(view.state.doc.toString());
    }
  }, [settings.errorLens]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setGlobalSearchEffect.of(searchHighlight ?? null) });
    if (searchHighlight && searchHighlight.activeLine >= 1 && searchHighlight.activeLine <= view.state.doc.lines) {
      const lineObj = view.state.doc.line(searchHighlight.activeLine);
      const colOff = Math.max(0, Math.min(lineObj.length, searchHighlight.activeColumn - 1));
      const targetPos = lineObj.from + colOff;
      view.dispatch({
        selection: { anchor: targetPos },
        effects: EditorView.scrollIntoView(targetPos, { y: 'center' }),
      });
    }
    requestAnimationFrame(() => recomputeSearchRuler(viewRef.current, searchHighlight ?? null));
  }, [
    searchHighlight?.query,
    searchHighlight?.caseSensitive,
    searchHighlight?.wholeWord,
    searchHighlight?.regex,
    searchHighlight?.activeLine,
    searchHighlight?.activeColumn,
    searchHighlight?.activeLength,
  ]);

  // Jump to line/col when already mounted
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpLine || jumpLine <= 0 || jumpLine > view.state.doc.lines) return;
    const lineObj = view.state.doc.line(jumpLine);
    const colOff = typeof jumpCol === 'number' && jumpCol > 1 ? Math.min(lineObj.length, jumpCol - 1) : 0;
    const targetPos = lineObj.from + colOff;
    view.dispatch({
      selection: { anchor: targetPos },
      effects: EditorView.scrollIntoView(targetPos, { y: 'center' }),
    });
    view.focus();
  }, [jumpLine, jumpCol]);

  if (loading) {
    return (
      <div class="empty-editor">
        <span class="agy-mini-spinner" />
        <span>正在加载 {fileName}...</span>
      </div>
    );
  }

  if (loadError || !fileInfo) {
    return (
      <div class="empty-editor">
        <div class="agy-error-card">
          <div class="agy-error-title">无法加载文件：{fileName}</div>
          <div class="agy-error-msg">{loadError || '未获取到文件内容，请重试'}</div>
          <button class="btn-primary" onClick={() => void loadFile(false)}>
            重新加载
          </button>
        </div>
      </div>
    );
  }

  const clampZoom = (z: number) => Math.max(0.1, Math.min(8, Math.round(z * 100) / 100));
  const stepImageZoom = (factor: number) => {
    setImgFit(false);
    setImgZoom((z) => clampZoom(z * factor));
  };
  const resetImageFit = () => {
    setImgFit(true);
    setImgZoom(1);
    setImgPan({ x: 0, y: 0 });
  };
  const setImageActualSize = () => {
    setImgFit(false);
    setImgZoom(1);
    setImgPan({ x: 0, y: 0 });
  };
  const handleImageWheel = (e: WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setImgFit(false);
    setImgZoom((z) => clampZoom(z * factor));
  };
  const handleImageMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || imgFit) return;
    e.preventDefault();
    imgDragCleanupRef.current?.();
    setImgDragging(true);
    imgDragStartRef.current = { mx: e.clientX, my: e.clientY, px: imgPan.x, py: imgPan.y };
    const onMove = (ev: MouseEvent) => {
      const s = imgDragStartRef.current;
      if (!s) return;
      setImgPan({ x: s.px + (ev.clientX - s.mx), y: s.py + (ev.clientY - s.my) });
    };
    const cleanup = () => {
      setImgDragging(false);
      imgDragStartRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      imgDragCleanupRef.current = null;
    };
    imgDragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const openMoreMenu = (e: MouseEvent) => {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const menuW = 220;
    const x = Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8));
    const y = Math.min(rect.bottom + 4, window.innerHeight - 210);
    setMoreMenuPos((prev) => (prev ? null : { x, y }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {/* Minimal 24-26px Cursor-style Breadcrumb Bar */}
      <div ref={toolbarRef} class={`editor-toolbar ${compactToolbar ? 'toolbar-compact' : ''}`}>
        <div class="breadcrumb" data-tip={absPath}>
          {onNavBack && (
            <button class="icon-btn" style={{ width: '18px', height: '18px', fontSize: '11px' }} data-tip={`后退 (${fmtShortcut('⌃-')})`} onClick={onNavBack}>←</button>
          )}
          {onNavForward && (
            <button class="icon-btn" style={{ width: '18px', height: '18px', fontSize: '11px' }} data-tip={`前进 (${fmtShortcut('⌃⇧-')})`} onClick={onNavForward}>→</button>
          )}
          {relPath.split('/').map((seg, i, arr) => {
            const isLast = i === arr.length - 1;
            const normAbs = absPath.replace(/\\/g, '/');
            const normRel = relPath.replace(/\\/g, '/');
            const hasExactSuffix = normAbs === normRel || normAbs.endsWith(`/${normRel}`);
            const baseDir = hasExactSuffix ? normAbs.slice(0, normAbs.length - normRel.length) : '';
            const targetDir = isLast
              ? absPath
              : hasExactSuffix
                ? `${baseDir}${arr.slice(0, i + 1).join('/')}`
                : normAbs.split('/').slice(0, -(arr.length - 1 - i)).join('/') || '/';
            return (
              <span key={`${i}:${seg}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '2px' }}>
                {i > 0 && <span style={{ opacity: 0.45 }}>/</span>}
                <span
                  class="breadcrumb-seg"
                  onClick={async (e) => {
                    e.stopPropagation();
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    const x = Math.max(8, Math.min(rect.left, window.innerWidth - 220));
                    const y = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 280));
                    if (isLast) {
                      try {
                        const res = await bridge.callTool<{ symbols: Array<{ name: string; kind: string; line: number }> }>('agy_fs_list_symbols', { absPath });
                        setSymbolMenu({ x, y, items: res.symbols || [] });
                        setCrumbMenu(null);
                      } catch {
                        setSymbolMenu(null);
                      }
                    } else {
                      try {
                        const res = await bridge.callTool<{ nodes?: Array<{ name: string; absPath: string; isDir: boolean }>; entries?: Array<{ name: string; absPath: string; isDir: boolean }> }>('agy_fs_list_dir', { dirPath: targetDir });
                        const list = res.nodes || res.entries || [];
                        setCrumbMenu({ x, y, items: list.map((n) => ({ name: n.name, absPath: n.absPath, isDir: Boolean(n.isDir) })) });
                        setSymbolMenu(null);
                      } catch {
                        setCrumbMenu(null);
                      }
                    }
                  }}
                >
                  {seg}
                </span>
              </span>
            );
          })}
          {dirty && <span style={{ color: 'var(--warning)' }}>●</span>}
          {isProtectedReadOnly && (
            <span class="kbd" style={{ marginLeft: '4px', color: 'var(--warning)', borderColor: 'var(--warning)' }}>
              只读
            </span>
          )}
          {settings.errorLens && (diagCount.errors > 0 || diagCount.warnings > 0) && (
            <span
              style={{
                display: 'inline-flex',
                gap: '5px',
                fontSize: '11px',
                marginLeft: '4px',
                cursor: diagCount.errors > 0 ? 'pointer' : 'default',
              }}
              data-tip={`ErrorLens 诊断：${diagCount.errors} 个错误，${diagCount.warnings} 个警告（点击错误发送 AI 修复）`}
              onClick={() => {
                if (diagCount.errors > 0) {
                  void bridge.attachContextPill(
                    `Errors: ${relPath}`,
                    `请修复文件 \`${absPath}\` 中的 ${diagCount.errors} 个报错（${diagCount.warnings} 个警告）。`,
                  );
                  onToast('已将文件报错上下文附加给 AI', 'success');
                }
              }}
            >
              {diagCount.errors > 0 && <span style={{ color: 'var(--danger)' }}>✖ {diagCount.errors}</span>}
              {diagCount.warnings > 0 && <span style={{ color: 'var(--warning)', display: 'inline-flex', alignItems: 'center', gap: '2px' }}><AlertTriangleIcon size={11} /> {diagCount.warnings}</span>}
            </span>
          )}
        </div>
        <div class="editor-toolbar-actions">
          {cursorHasDiag && settings.lspEnabled !== false && fileInfo && LSP_SUPPORTED_LANGS.has(fileInfo.language) && (
            <button
              type="button"
              class="ed-quickfix-pill"
              data-tip={`当前行有诊断建议，点击或按 ${fmtShortcut('⌘.')} 快速修复 / 自动导入`}
              onClick={() => void openQuickFixAtCursor(viewRef.current)}
            >
              <SparklesIcon size={11} /> 修复
            </button>
          )}
          {bookmarkedLines.length > 0 && (
            <button
              type="button"
              class="ed-bookmark-pill"
              data-tip={`当前文件有 ${bookmarkedLines.length} 个行书签（⌥⌘K 切换，⌥⌘N/P 跳转）`}
              onClick={(e) => {
                e.stopPropagation();
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setBookmarkMenuPos({ x: Math.max(8, rect.left), y: Math.max(36, rect.bottom + 4) });
              }}
            >
              <BookmarkIcon size={11} /> {bookmarkedLines.length}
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
          {!fileInfo?.isBinary && !fileInfo?.tooLarge && dirty && (
            <button
              class="btn-primary editor-save-pill"
              data-tip={t(locale, 'saveTip')}
              disabled={saving}
              onClick={() => void handleSave(false)}
            >
              {saving ? t(locale, 'saving') : t(locale, 'save')}
            </button>
          )}
          {!compactToolbar && isMarkdown && !fileInfo?.isBinary && (
            <button
              class={`icon-btn ${mdMode !== 'edit' ? 'active' : ''}`}
              data-tip={mdMode === 'edit' ? '切换到 Markdown 分栏实时预览' : mdMode === 'split' ? '切换到 Markdown 纯预览' : '返回纯源码编辑'}
              onClick={() => setMdMode((m) => (m === 'edit' ? 'split' : m === 'split' ? 'preview' : 'edit'))}
            >
              <span style={{ fontSize: '10.5px', fontWeight: 600 }}>
                {mdMode === 'edit' ? '分栏' : mdMode === 'split' ? '纯预' : '</>'}
              </span>
            </button>
          )}
          {!compactToolbar && isCsv && !fileInfo?.isBinary && !fileInfo?.tooLarge && (
            <button
              class={`icon-btn ${csvPreviewMode ? 'active' : ''}`}
              data-tip={csvPreviewMode ? '返回纯文本编辑' : '切换为 CSV/TSV 表格预览'}
              onClick={toggleCsvPreview}
            >
              <span style={{ fontSize: '10.5px', fontWeight: 600 }}>
                {csvPreviewMode ? '</>' : '表格'}
              </span>
            </button>
          )}
          {!compactToolbar && isJson && !fileInfo?.isBinary && !fileInfo?.tooLarge && (
            <>
              <button
                class={`icon-btn ${jsonTreeMode ? 'active' : ''}`}
                data-tip={jsonTreeMode ? '返回 JSON 源码编辑' : '切换为交互式 JSON 树状浏览'}
                onClick={() => {
                  if (!jsonTreeMode) {
                    const txt = viewRef.current?.state.doc.toString() ?? fileInfo.content;
                    setJsonTreeContent(txt);
                  }
                  setJsonTreeMode((v) => !v);
                }}
              >
                <span style={{ fontSize: '10px', fontWeight: 600 }}>{jsonTreeMode ? '</>' : '树状'}</span>
              </button>
              <button
                class="icon-btn"
                data-tip="压缩 JSON 为单行 (Minify)"
                onClick={() => handleJsonTransform('minify')}
              >
                <span style={{ fontSize: '10px', fontWeight: 600 }}>压缩</span>
              </button>
            </>
          )}
          {!compactToolbar && fileInfo?.isImage && !fileInfo?.isBinary && (
            <button
              class={`icon-btn ${imgPreviewMode ? 'active' : ''}`}
              data-tip={imgPreviewMode ? t(locale, 'viewSource') : t(locale, 'viewPreviewTip')}
              onClick={() => setImgPreviewMode(!imgPreviewMode)}
            >
              <span style={{ fontSize: '11px', fontWeight: 600 }}>{imgPreviewMode ? '</>' : '预'}</span>
            </button>
          )}
          {onOpenDiff && repoPath && (
            <button
              class="icon-btn"
              data-tip={`${t(locale, 'viewDiffTip')}（源码 ↔ Diff 原地切换）`}
              onClick={onOpenDiff}
            >
              <DiffIcon size={13} />
            </button>
          )}
          <button
            class={`icon-btn ${moreMenuPos ? 'active' : ''}`}
            data-tip="更多操作（格式化 / @引用 / Turbo Log / 原生视图）"
            onClick={openMoreMenu}
          >
            ···
          </button>
        </div>
      </div>

      {/* Shadow Draft Recovery Banner */}
      {recoveredDraft && (
        <div class="inline-banner info">
          <span>{t(locale, 'draftRecovered')}</span>
          <button
            class="btn-secondary"
            onClick={() =>
              onRequestConfirm({
                title: '确认丢弃影子草稿',
                message: `确定丢弃 "${fileName}" 未保存的草稿并恢复磁盘内容吗？`,
                confirmLabel: '确认丢弃',
                danger: true,
                onConfirm: async () => {
                  await bridge.callTool('agy_draft_clear', { absPath });
                  await loadFile();
                },
              })
            }
          >
            {t(locale, 'discardDraft')}
          </button>
        </div>
      )}

      {/* External Agent Concurrent Modification Guard */}
      {diskConflict && (
        <div class="inline-banner danger">
          <span>{t(locale, 'diskConflictTitle')}</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              class="btn-primary"
              onClick={async () => {
                await bridge.callTool('agy_draft_clear', { absPath }).catch(() => {});
                await loadFile(false);
              }}
            >
              {t(locale, 'reloadDisk')}
            </button>
            <button
              class="btn-danger"
              onClick={() =>
                onRequestConfirm({
                  title: '确认强制覆盖磁盘文件',
                  message: `磁盘上的 "${fileName}" 已被外部修改。强制覆盖将丢失磁盘最新改动，确认继续吗？`,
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

      {/* External Deleted File Banner */}
      {externalDeleted && (
        <div class="inline-banner danger">
          <span>文件已在磁盘上被外部删除</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button class="btn-primary" onClick={() => void handleSave(true)}>另存保留</button>
            <button class="btn-secondary" onClick={() => onCloseSelf?.()}>关闭标签</button>
          </div>
        </div>
      )}

      {/* Non-UTF-8 Encoding Protection Banner */}
      {fileInfo.encodingWarning && !encodingUnlocked && (
        <div class="inline-banner warning">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <AlertTriangleIcon size={13} />
            <span>检测到 {fileInfo.detectedEncoding === 'utf-16le' ? 'UTF-16 LE' : fileInfo.detectedEncoding === 'utf-16be' ? 'UTF-16 BE' : '非 UTF-8'} 编码，已锁定只读以防覆盖乱码</span>
          </span>
          <button
            class="btn-secondary"
            onClick={() =>
              onRequestConfirm({
                title: '确认解除非 UTF-8 编码保护',
                message: `文件 "${fileName}" 检测到 ${fileInfo.detectedEncoding || '非 UTF-8'} 编码。解锁并保存将以 UTF-8 覆盖磁盘文件，可能导致原始字符损毁。确定继续吗？`,
                confirmLabel: '确认解锁编辑',
                danger: true,
                onConfirm: () => setEncodingUnlocked(true),
              })
            }
          >
            解锁编辑
          </button>
        </div>
      )}

      {/* Disk Read-Only Permission Banner */}
      {fileInfo.readOnlyDisk && !readOnlyUnlocked && (
        <div class="inline-banner warning">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><LockIcon size={12} /> 只读文件（磁盘无写权限）：已锁定防误改</span>
          <button class="btn-secondary" onClick={() => setReadOnlyUnlocked(true)}>
            尝试解锁
          </button>
        </div>
      )}

      {/* Large File Performance Mode Banner */}
      {fileInfo.largeFileMode && !fileInfo.tooLarge && !largeBannerDismissed && (
        <div class="large-file-banner">
          <span>
            大文件性能模式（{(fileInfo.size / (1024 * 1024)).toFixed(1)} MB
            {fileInfo.superLongLine ? ' · 含超长单行' : ''}）：已自动关闭装饰扩展以保持流畅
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

      {/* Content Stage */}
      {fileInfo.tooLarge ? (
        <div class="empty-editor">
          <div class="agy-error-card">
            <div class="agy-error-title">
              {fileInfo.superLongLine
                ? `检测到超长压缩单行：${fileName}`
                : `超大文件：${fileName}（${(fileInfo.size / (1024 * 1024)).toFixed(1)} MB）`}
            </div>
            <div class="agy-error-msg">
              {fileInfo.size > 25 * 1024 * 1024
                ? '文件超过 25 MB 轻量纯文本加载上限，建议在原生视图或外部编辑器中打开。'
                : '为保证编辑流畅，超过 10 MB 或含超长单行的文件默认不自动加载；你仍可选择以纯文本性能模式强制打开。'}
            </div>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
              {fileInfo.size <= 25 * 1024 * 1024 && (
                <button class="btn-primary" onClick={() => void loadFile(false, true)}>
                  仍然加载
                </button>
              )}
              <button
                class="btn-secondary"
                onClick={async () => {
                  const ok = await bridge.openInNativeFileView(absPath);
                  if (!ok) onToast('Native fileView unavailable in current surface', 'info');
                }}
              >
                {t(locale, 'openInNativeView')}
              </button>
            </div>
          </div>
        </div>
      ) : fileInfo.isImage && (fileInfo.isBinary || imgPreviewMode) ? (
        <div
          class={`image-viewer-root ${imgLightBg ? 'checker-light' : 'checker-dark'}`}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === '0') { e.preventDefault(); resetImageFit(); }
            else if (e.key === '+' || e.key === '=') { e.preventDefault(); stepImageZoom(1.25); }
            else if (e.key === '-') { e.preventDefault(); stepImageZoom(1 / 1.25); }
            else if (e.key === 'r' || e.key === 'R') { e.preventDefault(); setImgRotate((r) => (r + 90) % 360); }
          }}
        >
          <div class="image-viewer-controls">
            <button
              class="img-ctrl-btn"
              data-tip="缩小 (滚轮向下)"
              onClick={() => stepImageZoom(1 / 1.25)}
            >
              −
            </button>
            <span class="img-zoom-label" data-tip="当前缩放比例（点击重置为适应窗口）" onClick={resetImageFit}>
              {imgFit ? '适应' : `${Math.round(imgZoom * 100)}%`}
            </span>
            <button
              class="img-ctrl-btn"
              data-tip="放大 (滚轮向上)"
              onClick={() => stepImageZoom(1.25)}
            >
              +
            </button>
            <span class="img-ctrl-sep" />
            <button
              class={`img-ctrl-btn ${imgFit ? 'active' : ''}`}
              data-tip="自适应窗口尺寸"
              onClick={resetImageFit}
            >
              适应
            </button>
            <button
              class={`img-ctrl-btn ${!imgFit && Math.abs(imgZoom - 1) < 0.01 ? 'active' : ''}`}
              data-tip="按 1:1 原始像素查看"
              onClick={setImageActualSize}
            >
              1:1
            </button>
            <button
              class="img-ctrl-btn"
              data-tip="顺时针旋转 90°"
              onClick={() => setImgRotate((r) => (r + 90) % 360)}
            >
              ↻
            </button>
            <button
              class="img-ctrl-btn"
              data-tip="切换深/浅预览背景（便于检查透明 PNG）"
              onClick={() => setImgLightBg((v) => !v)}
            >
              {imgLightBg ? '暗底' : '亮底'}
            </button>
            {imgNatural && (
              <>
                <span class="img-ctrl-sep" />
                <span class="img-zoom-label" style={{ cursor: 'default' }}>
                  {imgNatural.w} × {imgNatural.h}
                </span>
              </>
            )}
          </div>

          <div
            class={`image-viewer-canvas ${imgFit ? 'fit' : 'free'} ${imgDragging ? 'dragging' : ''}`}
            onWheel={handleImageWheel}
            onMouseDown={handleImageMouseDown}
            onDblClick={() => (imgFit ? setImageActualSize() : resetImageFit())}
          >
            {fileInfo.imageDataUrl && (
              <img
                src={fileInfo.imageDataUrl}
                alt={fileName}
                draggable={false}
                onLoad={(e) => {
                  const el = e.currentTarget as HTMLImageElement;
                  if (el.naturalWidth && el.naturalHeight) {
                    setImgNatural({ w: el.naturalWidth, h: el.naturalHeight });
                  }
                }}
                style={
                  imgFit
                    ? {
                        transform: imgRotate ? `rotate(${imgRotate}deg)` : undefined,
                      }
                    : {
                        transform: `translate(${imgPan.x}px, ${imgPan.y}px) scale(${imgZoom}) rotate(${imgRotate}deg)`,
                      }
                }
              />
            )}
          </div>

          <div class="image-viewer-meta">
            <span>{fileName}</span>
            {imgNatural && <span>{imgNatural.w} × {imgNatural.h} px</span>}
            <span>{(fileInfo.size / 1024).toFixed(1)} KB</span>
            <span style={{ opacity: 0.7 }}>滚轮缩放 · 双击切换 1:1 · 放大后拖拽平移</span>
          </div>
        </div>
      ) : fileInfo.isBinary ? (
        <div class="empty-editor">{t(locale, 'readOnlyBinary')}</div>
      ) : (
        <div
          class="editor-stage"
          onContextMenu={(e) => {
            if (isMarkdown && mdMode === 'preview') return;
            e.preventDefault();
            const menuW = 225;
            const menuH = 190;
            const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuW - 8));
            const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuH - 8));
            setEditorCtxMenu({ x, y });
          }}
        >
          <div class={isMarkdown && mdMode === 'split' ? 'md-split-wrap' : 'cm-host-wrap'} style={{ flex: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>
            <EditorFindBar
              locale={locale}
              view={viewRef.current}
              open={findBarOpen}
              showReplace={findBarReplace}
              initialQuery={findBarInitQuery}
              docVersion={findDocVersion}
              readOnly={isProtectedReadOnly}
              onToggleReplace={() => setFindBarReplace((v) => !v)}
              onClose={() => setFindBarOpen(false)}
            />
            {inlinePeek && (
              <InlinePeekDrawer
                locale={locale}
                title={inlinePeek.title}
                locations={inlinePeek.locations}
                onJumpToFile={(loc) => {
                  onOpenLocationRef.current?.(loc.absPath, loc.line, loc.col);
                }}
                onClose={() => {
                  setInlinePeek(null);
                  viewRef.current?.focus();
                }}
              />
            )}
            <div
              class={isMarkdown && mdMode === 'split' ? 'md-split-pane' : 'cm-host-wrap'}
              style={{
                display: (isMarkdown && mdMode === 'preview') || (isCsv && csvPreviewMode) || (isJson && jsonTreeMode) ? 'none' : 'flex',
                position: 'relative',
              }}
            >
              {settings.stickyScroll && stickyScopes.length > 0 && !fileInfo.largeFileMode && (
                <div class="cm-sticky-scroll">
                  {stickyScopes.map((sc) => (
                    <div
                      key={sc.line}
                      class="cm-sticky-line"
                      onClick={() => {
                        const v = viewRef.current;
                        if (!v || sc.line < 1 || sc.line > v.state.doc.lines) return;
                        const ln = v.state.doc.line(sc.line);
                        v.dispatch({
                          selection: { anchor: ln.from },
                          effects: EditorView.scrollIntoView(ln.from, { y: 'start' }),
                        });
                        v.focus();
                      }}
                    >
                      <span class="cm-sticky-ln">{sc.line}</span>
                      <span>{sc.text}</span>
                    </div>
                  ))}
                </div>
              )}
              {settings.rulerColumn > 0 && !fileInfo.largeFileMode && (
                <div
                  ref={rulerRef}
                  class="cm-ruler-line"
                  style={{ left: `calc(54px + ${settings.rulerColumn}ch)` }}
                  aria-hidden="true"
                />
              )}
              <div ref={hostRef} class="cm-host-wrap" />
            </div>
            {isCsv && csvPreviewMode && csvData && (
              <div class="csv-table-wrap">
                {csvData.truncated && (
                  <div class="csv-trunc-banner">
                    当前表格仅渲染前 {csvData.rows.length} 行（共 {csvData.totalRows} 行）以保持流畅
                  </div>
                )}
                <table class="csv-table">
                  <thead>
                    <tr>
                      <th class="csv-rownum">#</th>
                      {csvData.headers.map((h, i) => (
                        <th key={i}>{h || `Col ${i + 1}`}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {csvData.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        <td class="csv-rownum">{rIdx + 1}</td>
                        {csvData.headers.map((_, cIdx) => (
                          <td key={cIdx}>{row[cIdx] ?? ''}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {isJson && jsonTreeMode && (
              <JsonTreeView
                locale={locale}
                content={jsonTreeContent}
                onToast={onToast}
              />
            )}
            {isMarkdown && (mdMode === 'split' || mdMode === 'preview') && (
              <div class={`md-preview-shell ${mdMode === 'split' ? 'md-split-pane' : ''}`}>
                {mdToc.length > 0 && (
                  <div class="md-toc-bar">
                    <button
                      type="button"
                      class={`md-toc-toggle ${mdTocOpen ? 'active' : ''}`}
                      onClick={() => setMdTocOpen((v) => !v)}
                    >
                      ☰ 目录 ({mdToc.length})
                    </button>
                    {mdTocOpen && (
                      <div class="md-toc-dropdown">
                        {mdToc.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            class="md-toc-item"
                            style={{ paddingLeft: `${(item.level - 1) * 10 + 8}px` }}
                            onClick={() => {
                              const el = mdPreviewRef.current?.querySelector(`#${CSS.escape(item.id)}`);
                              if (el && typeof el.scrollIntoView === 'function') {
                                el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                              }
                              setMdTocOpen(false);
                            }}
                          >
                            {item.text}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <div
                  ref={mdPreviewRef}
                  class="md-preview"
                  onScroll={() => {
                    if (mdMode !== 'split' || syncSourceRef.current === 'editor') return;
                    const scroller = viewRef.current?.scrollDOM;
                    const preview = mdPreviewRef.current;
                    if (!scroller || !preview) return;
                    const maxPr = Math.max(1, preview.scrollHeight - preview.clientHeight);
                    const maxEd = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                    syncSourceRef.current = 'preview';
                    scroller.scrollTop = (preview.scrollTop / maxPr) * maxEd;
                    scheduleReleaseMdSyncLock('preview');
                  }}
                  onClick={(e) => {
                    const btn = (e.target as HTMLElement | null)?.closest?.('[data-md-copy]') as HTMLElement | null;
                    if (!btn) return;
                    const codeEl = btn.closest('.md-code-block')?.querySelector('pre code');
                    if (codeEl) {
                      void copyToClipboard(codeEl.textContent || '').then(() => {
                        onToast('已复制代码块内容', 'success');
                      });
                    }
                  }}
                  dangerouslySetInnerHTML={{ __html: mdHtml }}
                />
              </div>
            )}
          </div>
          {!(isMarkdown && mdMode === 'preview') && (() => {
            const totalLines = Math.max(1, viewRef.current?.state.doc.lines ?? (fileInfo?.content ? fileInfo.content.split('\n').length : 1));
            const diagMarks = diagListRef.current.slice(0, 60).map((d) => ({
              line: d.line,
              topPct: Math.min(98, Math.max(1, ((d.line - 1) / totalLines) * 100)),
              kind: d.severity === 'error' ? ('error' as const) : ('warn' as const),
              tip: `${d.severity === 'error' ? '错误' : '警告'} L${d.line}: ${d.message}`,
            }));
            const bmMarks = bookmarkedLines.map((ln) => ({
              line: ln,
              topPct: Math.min(98, Math.max(1, ((ln - 1) / totalLines) * 100)),
              kind: 'bookmark' as const,
              tip: `书签 L${ln}`,
            }));
            const hasAny = searchRulerMarks.length > 0 || diagMarks.length > 0 || bmMarks.length > 0;
            if (!hasAny) return null;
            const jumpToMarkLine = (lineNum: number) => {
              const v = viewRef.current;
              if (!v || lineNum < 1 || lineNum > v.state.doc.lines) return;
              const ln = v.state.doc.line(lineNum);
              v.dispatch({
                selection: { anchor: ln.from },
                effects: EditorView.scrollIntoView(ln.from, { y: 'center' }),
              });
              v.focus();
            };
            return (
              <div class="editor-search-ruler editor-overview-ruler" aria-label="智能概览标尺">
                {searchRulerMarks.map((m, i) => (
                  <div
                    key={`s:${m.line}:${i}`}
                    class={`editor-search-ruler-mark ${m.current ? 'current' : ''}`}
                    style={{ top: `${m.topPct}%` }}
                    data-tip={`匹配行 L${m.line}`}
                    onClick={() => jumpToMarkLine(m.line)}
                  />
                ))}
                {bmMarks.map((m, i) => (
                  <div
                    key={`b:${m.line}:${i}`}
                    class="editor-overview-mark bookmark"
                    style={{ top: `${m.topPct}%` }}
                    data-tip={m.tip}
                    onClick={() => jumpToMarkLine(m.line)}
                  />
                ))}
                {diagMarks.map((m, i) => (
                  <div
                    key={`d:${m.line}:${i}`}
                    class={`editor-overview-mark ${m.kind}`}
                    style={{ top: `${m.topPct}%` }}
                    data-tip={m.tip}
                    onClick={() => jumpToMarkLine(m.line)}
                  />
                ))}
              </div>
            );
          })()}
        </div>
      )}

      {/* Floating Cursor-style Selection Quote Bubble (Portaled to body so never clipped) */}
      {selectionBubble &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="ed-selection-pill"
            style={{ left: `${selectionBubble.x}px`, top: `${selectionBubble.y}px` }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <span class="ed-sel-lines">
              L{selectionBubble.startLine}
              {selectionBubble.endLine > selectionBubble.startLine ? `-${selectionBubble.endLine}` : ''}
            </span>
            <button
              type="button"
              class="ed-sel-btn primary"
              data-tip={`原地输入修改指令直发 Antigravity 精确改写此选区 (${fmtShortcut('⌘I')})`}
              onClick={() => {
                setInlineEditAnchor({
                  x: selectionBubble.x,
                  y: selectionBubble.y + 34,
                  absPath,
                  fileName,
                  startLine: selectionBubble.startLine,
                  endLine: selectionBubble.endLine,
                  language: fileInfo?.language || '',
                  code: selectionBubble.text,
                });
                setSelectionBubble(null);
              }}
            >
              <SparklesIcon size={11} />
              <span>AI 改写</span>
              <span class="kbd">{fmtShortcut('⌘I')}</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn"
              data-tip={`将选中代码作为上下文引用附着到 Antigravity 对话 (${fmtShortcut('⌘L')})`}
              onClick={() => void handleQuoteSelection()}
            >
              <span>@ 引用</span>
              <span class="kbd">{fmtShortcut('⌘L')}</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn"
              data-tip={`为选中代码添加行内评审批注并挂入 Antigravity 对话 (${fmtShortcut('⌘⇧M')})`}
              onClick={() =>
                openInlineCommentAtSelection(viewRef.current, {
                  x: selectionBubble.x,
                  y: selectionBubble.y + 36,
                })
              }
            >
              <CommentBubbleIcon size={11} />
              <span>批注</span>
              <span class="kbd">{fmtShortcut('⌘⇧M')}</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn"
              data-tip="将选中代码直接发送到 Antigravity 对话提问"
              onClick={() => void handleSendSelectionToAI('analyze')}
            >
              <SparklesIcon size={11} />
              <span>提问</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn"
              data-tip="让 AI 解释这段代码逻辑与边界"
              onClick={() => void handleSendSelectionToAI('explain')}
            >
              <span>解释</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn"
              data-tip="让 AI 优化这段代码"
              onClick={() => void handleSendSelectionToAI('optimize')}
            >
              <span>优化</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn"
              data-tip="让 AI 为选中代码生成单元测试"
              onClick={() => void handleSendSelectionToAI('test')}
            >
              <span>单测</span>
            </button>
            <button
              type="button"
              class="ed-sel-btn icon-only"
              data-tip="复制选中代码"
              onClick={async () => {
                await copyToClipboard(selectionBubble.text);
                onToast('已复制选中代码', 'success');
                setSelectionBubble(null);
              }}
            >
              <CopyIcon size={11} />
            </button>
          </div>,
          document.body,
        )}

      {/* Editor Context Menu (Portaled to body so never clipped) */}
      {editorCtxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${editorCtxMenu.x}px`, top: `${editorCtxMenu.y}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            {onGotoDefinition && (
              <button
                class="context-menu-item"
                onClick={() => {
                  setEditorCtxMenu(null);
                  const v = viewRef.current;
                  if (v) {
                    const head = v.state.selection.main.head;
                    const ln = v.state.doc.lineAt(head);
                    const coords = v.coordsAtPos(head);
                    onGotoDefinition(
                      ln.number,
                      head - ln.from + 1,
                      coords ? { x: coords.left, y: coords.bottom } : { x: editorCtxMenu.x, y: editorCtxMenu.y },
                    );
                  }
                }}
              >
                <span style={{ width: '13px', textAlign: 'center' }}>↗</span>
                <span>转到定义 (F12 / {fmtShortcut('⌘+点击')})</span>
              </button>
            )}
            {onFindReferences && (
              <button
                class="context-menu-item"
                onClick={() => {
                  setEditorCtxMenu(null);
                  const v = viewRef.current;
                  if (v) {
                    const sel = v.state.selection.main;
                    const head = sel.head;
                    const ln = v.state.doc.lineAt(head);
                    let word = sel.from !== sel.to ? v.state.sliceDoc(sel.from, sel.to).trim() : '';
                    if (!word) {
                      const wr = v.state.wordAt(head);
                      if (wr) word = v.state.sliceDoc(wr.from, wr.to);
                    }
                    const coords = v.coordsAtPos(head);
                    if (word) {
                      onFindReferences(
                        ln.number,
                        head - ln.from + 1,
                        word,
                        coords ? { x: coords.left, y: coords.bottom } : { x: editorCtxMenu.x, y: editorCtxMenu.y },
                      );
                    }
                  }
                }}
              >
                <span style={{ width: '13px', textAlign: 'center' }}>⌕</span>
                <span>查找所有引用 (⇧F12)</span>
              </button>
            )}
            {settings.lspEnabled !== false && fileInfo && LSP_SUPPORTED_LANGS.has(fileInfo.language) && (
              <>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setEditorCtxMenu(null);
                    void openQuickFixAtCursor(viewRef.current);
                  }}
                >
                  <SparklesIcon size={13} />
                  <span>快速修复 / 自动导入 ({fmtShortcut('⌘.')})</span>
                </button>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setEditorCtxMenu(null);
                    void openInlinePeekAtCursor(viewRef.current);
                  }}
                >
                  <EyeIcon size={13} />
                  <span>原地预览定义 (⌥F12)</span>
                </button>
                {onGotoImplementation && (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      setEditorCtxMenu(null);
                      const v = viewRef.current;
                      if (v) {
                        const head = v.state.selection.main.head;
                        const ln = v.state.doc.lineAt(head);
                        onGotoImplementation(ln.number, head - ln.from + 1, { x: editorCtxMenu.x, y: editorCtxMenu.y });
                      }
                    }}
                  >
                    <span style={{ width: '13px', textAlign: 'center' }}>↳</span>
                    <span>转到实现 ({fmtShortcut('⌘F12')})</span>
                  </button>
                )}
                {onGotoTypeDefinition && (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      setEditorCtxMenu(null);
                      const v = viewRef.current;
                      if (v) {
                        const head = v.state.selection.main.head;
                        const ln = v.state.doc.lineAt(head);
                        onGotoTypeDefinition(ln.number, head - ln.from + 1, { x: editorCtxMenu.x, y: editorCtxMenu.y });
                      }
                    }}
                  >
                    <span style={{ width: '13px', textAlign: 'center' }}>◇</span>
                    <span>转到类型定义</span>
                  </button>
                )}
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setEditorCtxMenu(null);
                    void openCallHierarchyAtCursor('incoming');
                  }}
                >
                  <TreeViewIcon size={13} />
                  <span>查看调用层级 (Call Hierarchy)</span>
                </button>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setEditorCtxMenu(null);
                    if (viewRef.current) openRenameAtCursor(viewRef.current);
                  }}
                >
                  <span style={{ width: '13px', textAlign: 'center' }}>✎</span>
                  <span>重命名符号 (F2)</span>
                </button>
              </>
            )}
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) setBookmarkedLines(toggleBookmarkAtLine(viewRef.current));
              }}
            >
              <BookmarkIcon size={13} />
              <span>切换当前行书签 (⌥⌘K)</span>
            </button>
            {(onGotoDefinition || onFindReferences) && <div class="context-menu-sep" />}
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                void handleQuoteSelection();
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontWeight: 700 }}>@</span>
              <span>引用选中代码到对话 ({fmtShortcut('⌘L')})</span>
            </button>
            <button
              type="button"
              class="context-menu-item"
              onClick={() => {
                const pos = { x: editorCtxMenu.x, y: editorCtxMenu.y };
                setEditorCtxMenu(null);
                openInlineCommentAtSelection(viewRef.current, pos);
              }}
            >
              <CommentBubbleIcon size={12} />
              <span>添加行内评审批注 ({fmtShortcut('⌘⇧M')})</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                void handleSendSelectionToAI();
              }}
            >
              <SparklesIcon size={13} />
              <span>发送选中代码给 AI 分析</span>
            </button>
            <button
              class="context-menu-item"
              onClick={async () => {
                const info = getSelectionPayload();
                setEditorCtxMenu(null);
                if (info) {
                  const refStr = `@${relPath}#L${info.lineRange}`;
                  await copyToClipboard(refStr);
                  onToast(`已复制引用坐标：${refStr}`, 'success');
                }
              }}
            >
              <CopyIcon size={13} />
              <span>复制路径与行号引用</span>
            </button>
            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={async () => {
                const info = getSelectionPayload();
                setEditorCtxMenu(null);
                if (info) {
                  await copyToClipboard(info.selectedText);
                  onToast('已复制代码', 'success');
                }
              }}
            >
              <CopyIcon size={13} />
              <span>复制代码</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                void handleFormat(false);
              }}
            >
              <FormatIcon size={13} />
              <span>格式化文档 ({fmtShortcut('⇧⌥F')})</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                void handleFormatSelection();
              }}
            >
              <FormatIcon size={13} />
              <span>仅格式化选中区域</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  toggleComment(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>//</span>
              <span>切换行注释 ({fmtShortcut('⌘/')})</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  selectSelectionMatches(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>∀</span>
              <span>选中所有匹配项 ({fmtShortcut('⌘⇧L')})</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  jumpToMatchingBracket(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>{'{}'}</span>
              <span>跳转到匹配括号 ({fmtShortcut('⌘⇧\\')})</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  joinSelectedLines(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>↵</span>
              <span>合并行 ({fmtShortcut('⌃J')})</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  sortSelectedLines(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>↑</span>
              <span>行排序 (升序)</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  sortSelectedLinesDesc(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>↓</span>
              <span>行排序 (降序)</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  dedupSelectedLines(viewRef.current);
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>≡</span>
              <span>删除重复行</span>
            </button>
            <button
              class="context-menu-item"
              onClick={() => {
                setEditorCtxMenu(null);
                if (viewRef.current) {
                  transformSelectionCase(viewRef.current, 'camelSnake');
                  viewRef.current.focus();
                }
              }}
            >
              <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>aA</span>
              <span>camelCase / snake_case 互转</span>
            </button>
            {settings.turboConsoleLog && (
              <>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setEditorCtxMenu(null);
                    if (viewRef.current && fileInfo) {
                      insertTurboConsoleLog(viewRef.current, fileInfo.language, fileName);
                    }
                  }}
                >
                  <span style={{ width: '13px', textAlign: 'center', fontWeight: 700, fontSize: '10px' }}>L</span>
                  <span>插入 Turbo Log ({fmtShortcut('⌃⌥L')})</span>
                </button>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setEditorCtxMenu(null);
                    if (viewRef.current) {
                      const n = removeAllTurboLogs(viewRef.current);
                      onToast(n > 0 ? `已清理 ${n} 条 Turbo Log` : '当前文件未发现 Turbo Log', 'info');
                    }
                  }}
                >
                  <span style={{ width: '13px', textAlign: 'center', fontSize: '11px' }}>×</span>
                  <span>清理全部 Turbo Log</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {hoverDef &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="def-hover-card"
            style={
              hoverDef.y > (window.innerHeight || 720) - 180
                ? { left: `${hoverDef.x}px`, bottom: `${Math.max(12, (window.innerHeight || 720) - hoverDef.y + 24)}px` }
                : { left: `${hoverDef.x}px`, top: `${hoverDef.y}px` }
            }
            onMouseLeave={() => setHoverDef(null)}
            onClick={() => {
              const target = hoverDef;
              setHoverDef(null);
              if (target && onGotoDefRef.current) {
                onGotoDefRef.current(target.srcLine, target.srcCol, { x: target.x, y: target.y });
              }
            }}
          >
            {hoverDef.isLsp && hoverDef.lspContents ? (
              <>
                <div class="def-hover-path" style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <span class="lsp-badge">LSP</span>
                  <span>类型与文档（点击跳转定义）</span>
                </div>
                <div
                  class="def-hover-md"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(hoverDef.lspContents.slice(0, 1200)) }}
                />
                {hoverDef.xrayLines && hoverDef.xrayLines.length > 0 && (
                  <div class="def-hover-xray-wrap">
                    <div class="def-hover-xray-head">
                      X-Ray 源码 · {hoverDef.loc?.relPath}:{hoverDef.xrayStartLine}
                    </div>
                    <pre class="def-hover-xray">{hoverDef.xrayLines.join('\n')}</pre>
                  </div>
                )}
              </>
            ) : hoverDef.loc ? (
              <>
                <div class="def-hover-path">{hoverDef.loc.relPath}:{hoverDef.loc.line}</div>
                {hoverDef.xrayLines && hoverDef.xrayLines.length > 0 ? (
                  <pre class="def-hover-xray">{hoverDef.xrayLines.join('\n')}</pre>
                ) : (
                  <div class="def-hover-code">{hoverDef.loc.preview}</div>
                )}
                {hoverDef.loc.docComment && <div class="def-hover-doc">{hoverDef.loc.docComment}</div>}
              </>
            ) : null}
          </div>,
          document.body,
        )}

      {blamePopover &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="blame-commit-popover"
            style={{ left: `${blamePopover.x}px`, top: `${blamePopover.y}px` }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="blame-popover-header">
              <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--accent)' }}>
                {blamePopover.info.commit.slice(0, 7)}
              </span>
              <button
                class="tab-icon-btn"
                onClick={() => setBlamePopover(null)}
                aria-label="关闭"
              >
                <XIcon size={11} />
              </button>
            </div>
            <div class="blame-popover-msg">{blamePopover.info.summary || '(无提交说明)'}</div>
            <div class="blame-popover-meta">
              {blamePopover.info.author}
              {blamePopover.info.authorTime
                ? ` · ${new Date(blamePopover.info.authorTime * 1000).toLocaleString()}`
                : ''}
            </div>
            <div class="blame-popover-actions">
              <button
                class="btn-secondary"
                onClick={() => {
                  const sha = blamePopover.info.commit.slice(0, 7);
                  void copyToClipboard(sha);
                  onToast(`已复制 SHA: ${sha}`, 'success');
                }}
              >
                复制 SHA
              </button>
              {repoPath && (
                <button
                  class="btn-primary"
                  onClick={() => {
                    const sha = blamePopover.info.commit;
                    setBlamePopover(null);
                    if (onOpenCommitDiff) {
                      onOpenCommitDiff(repoPath, relPath, sha);
                    } else if (onOpenGitFileHistory) {
                      onOpenGitFileHistory(repoPath, relPath, absPath);
                    }
                  }}
                >
                  查看 Commit Diff
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}

      {sigHelp &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="lsp-sig-help"
            style={
              sigHelp.above
                ? { left: `${sigHelp.x}px`, top: `${sigHelp.y}px`, transform: 'translateY(-100%)' }
                : { left: `${sigHelp.x}px`, top: `${sigHelp.y}px` }
            }
          >
            <div class="lsp-sig-label">
              {(() => {
                const activeParam = sigHelp.parameters[sigHelp.activeParameter];
                if (!activeParam || !activeParam.label) return sigHelp.label;
                const idx = sigHelp.label.indexOf(activeParam.label);
                if (idx < 0) return sigHelp.label;
                return (
                  <>
                    <span>{sigHelp.label.slice(0, idx)}</span>
                    <span class="lsp-sig-active-param">{activeParam.label}</span>
                    <span>{sigHelp.label.slice(idx + activeParam.label.length)}</span>
                  </>
                );
              })()}
            </div>
            {(sigHelp.parameters[sigHelp.activeParameter]?.documentation || sigHelp.documentation) && (
              <div class="lsp-sig-doc">
                {(sigHelp.parameters[sigHelp.activeParameter]?.documentation || sigHelp.documentation || '').slice(0, 260)}
              </div>
            )}
          </div>,
          document.body,
        )}

      {renameBox &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="lsp-rename-box"
            style={{ left: `${renameBox.x}px`, top: `${renameBox.y}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              autoFocus
              disabled={renameBox.busy}
              value={renameBox.value}
              onInput={(e) => setRenameBox((prev) => (prev ? { ...prev, value: (e.target as HTMLInputElement).value } : null))}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenameBox(null);
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitRename();
                }
              }}
              placeholder="输入新符号名..."
            />
            <button class="btn-primary" style={{ height: '24px', fontSize: '11px', padding: '0 8px' }} disabled={renameBox.busy} onClick={() => void submitRename()}>
              {renameBox.busy ? '...' : '确认'}
            </button>
            <button class="icon-btn" style={{ width: '22px', height: '22px' }} onClick={() => setRenameBox(null)}>
              ×
            </button>
          </div>,
          document.body,
        )}

      {/* Toolbar More Menu (Portaled to body) */}
      {moreMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${moreMenuPos.x}px`, top: `${moreMenuPos.y}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            {compactToolbar && (
              <>
                {isMarkdown && !fileInfo?.isBinary && (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      setMoreMenuPos(null);
                      setMdMode((m) => (m === 'edit' ? 'split' : m === 'split' ? 'preview' : 'edit'));
                    }}
                  >
                    <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>M↓</span>
                    <span>Markdown: {mdMode === 'edit' ? '分栏预览' : mdMode === 'split' ? '纯预览' : '源码编辑'}</span>
                  </button>
                )}
                {isCsv && !fileInfo?.isBinary && !fileInfo?.tooLarge && (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      setMoreMenuPos(null);
                      toggleCsvPreview();
                    }}
                  >
                    <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>⊞</span>
                    <span>{csvPreviewMode ? '返回纯文本编辑' : 'CSV/TSV 表格预览'}</span>
                  </button>
                )}
                {isJson && !fileInfo?.isBinary && !fileInfo?.tooLarge && (
                  <>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setMoreMenuPos(null);
                        if (!jsonTreeMode) {
                          const txt = viewRef.current?.state.doc.toString() ?? fileInfo.content;
                          setJsonTreeContent(txt);
                        }
                        setJsonTreeMode((v) => !v);
                      }}
                    >
                      <TreeViewIcon size={13} />
                      <span>{jsonTreeMode ? '返回 JSON 源码编辑' : '交互式 JSON 树状视图'}</span>
                    </button>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setMoreMenuPos(null);
                        handleJsonTransform('minify');
                      }}
                    >
                      <span style={{ width: '13px', textAlign: 'center', fontSize: '10px' }}>{'{}'}</span>
                      <span>压缩 JSON 为单行 (Minify)</span>
                    </button>
                  </>
                )}
                {fileInfo?.isImage && !fileInfo?.isBinary && (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      setMoreMenuPos(null);
                      setImgPreviewMode(!imgPreviewMode);
                    }}
                  >
                    <EyeIcon size={13} />
                    <span>{imgPreviewMode ? t(locale, 'viewSource') : t(locale, 'viewPreviewTip')}</span>
                  </button>
                )}
                {onOpenDiff && repoPath && (
                  <button
                    class="context-menu-item"
                    onClick={() => {
                      setMoreMenuPos(null);
                      onOpenDiff();
                    }}
                  >
                    <DiffIcon size={13} />
                    <span>{t(locale, 'viewDiffTip')}</span>
                  </button>
                )}
                <div class="context-menu-sep" />
              </>
            )}
            {!fileInfo?.isBinary && !fileInfo?.tooLarge && (
              <>
                <button
                  class="context-menu-item"
                  disabled={formatting}
                  onClick={() => {
                    setMoreMenuPos(null);
                    void handleFormat(false);
                  }}
                >
                  <FormatIcon size={13} />
                  <span>格式化文档 ({fmtShortcut('⇧⌥F')})</span>
                </button>
                {isJson && (
                  <>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setMoreMenuPos(null);
                        handleJsonTransform('minify');
                      }}
                    >
                      <span style={{ width: '13px', textAlign: 'center', fontSize: '10px', fontWeight: 700 }}>{'{}'}</span>
                      <span>JSON 压缩 (Minify)</span>
                    </button>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setMoreMenuPos(null);
                        handleJsonTransform('beautify');
                      }}
                    >
                      <span style={{ width: '13px', textAlign: 'center', fontSize: '10px', fontWeight: 700 }}>{'{}'}</span>
                      <span>JSON 美化 (Beautify)</span>
                    </button>
                  </>
                )}
                <button
                  class="context-menu-item"
                  onClick={() => {
                    setMoreMenuPos(null);
                    void handleQuoteSelection();
                  }}
                >
                  <span style={{ width: '13px', textAlign: 'center', fontWeight: 700 }}>@</span>
                  <span>@ 引用到对话 ({fmtShortcut('⌘L')})</span>
                </button>
                {settings.turboConsoleLog && (
                  <>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setMoreMenuPos(null);
                        if (viewRef.current && fileInfo) {
                          insertTurboConsoleLog(viewRef.current, fileInfo.language, fileName);
                        }
                      }}
                    >
                      <span style={{ width: '13px', textAlign: 'center', fontWeight: 700, fontSize: '10px' }}>L</span>
                      <span>插入 Turbo Log ({fmtShortcut('⌃⌥L')})</span>
                    </button>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setMoreMenuPos(null);
                        if (viewRef.current) {
                          const n = removeAllTurboLogs(viewRef.current);
                          onToast(n > 0 ? `已清理 ${n} 条 Turbo Log` : '当前文件未发现 Turbo Log', 'info');
                        }
                      }}
                    >
                      <span style={{ width: '13px', textAlign: 'center', fontSize: '11px' }}>×</span>
                      <span>清理全部 Log</span>
                    </button>
                  </>
                )}
                <div class="context-menu-sep" />
              </>
            )}
            {onOpenLocalHistory && (
              <button
                class="context-menu-item"
                onClick={() => {
                  setMoreMenuPos(null);
                  onOpenLocalHistory(absPath, relPath);
                }}
              >
                <span style={{ width: '13px', textAlign: 'center' }}>◷</span>
                <span>本地时间线 (Local History)</span>
              </button>
            )}
            {onOpenGitFileHistory && repoPath && (
              <button
                class="context-menu-item"
                onClick={() => {
                  setMoreMenuPos(null);
                  onOpenGitFileHistory(repoPath, relPath, absPath);
                }}
              >
                <span style={{ width: '13px', textAlign: 'center' }}>⎇</span>
                <span>Git 文件历史 (--follow)</span>
              </button>
            )}
            {(onOpenLocalHistory || (onOpenGitFileHistory && repoPath)) && (
              <div class="context-menu-sep" />
            )}
            <button
              class="context-menu-item"
              onClick={async () => {
                setMoreMenuPos(null);
                const ok = await bridge.openInNativeFileView(absPath);
                if (!ok) onToast('Native fileView unavailable in current surface', 'info');
              }}
            >
              <ExternalIcon size={13} />
              <span>{t(locale, 'openInNativeView')}</span>
            </button>
          </div>,
          document.body,
        )}

      {crumbMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="context-menu" style={{ left: `${crumbMenu.x}px`, top: `${crumbMenu.y}px`, maxHeight: '280px', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
            {crumbMenu.items.length === 0 ? (
              <div class="tree-empty-hint">(空目录)</div>
            ) : (
              crumbMenu.items.map((item) => (
                <button
                  key={item.absPath}
                  class="context-menu-item"
                  onClick={() => {
                    setCrumbMenu(null);
                    if (!item.isDir) onOpenSiblingFile?.(item.absPath);
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center' }}>{item.isDir ? <FolderIcon size={13} /> : <FileIcon name={item.name} size={13} />}</span>
                  <span>{item.name}</span>
                </button>
              ))
            )}
          </div>,
          document.body,
        )}

      {quickFixState && (
        <QuickFixMenu
          locale={locale}
          x={quickFixState.x}
          y={quickFixState.y}
          loading={quickFixState.loading}
          actions={quickFixState.actions}
          onApply={(act) => void handleApplyCodeAction(act)}
          onClose={() => {
            setQuickFixState(null);
            viewRef.current?.focus();
          }}
        />
      )}

      {callHierarchy.open && (
        <CallHierarchyModal
          locale={locale}
          loading={callHierarchy.loading}
          data={callHierarchy.data}
          onSwitchDirection={(dir) => void openCallHierarchyAtCursor(dir, { line: callHierarchy.line, col: callHierarchy.col })}
          onJump={(targetAbs, line, col) => onOpenLocationRef.current?.(targetAbs, line, col)}
          onClose={() => setCallHierarchy((prev) => ({ ...prev, open: false }))}
        />
      )}

      {bookmarkMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="context-menu"
            style={{ left: `${bookmarkMenuPos.x}px`, top: `${bookmarkMenuPos.y}px`, minWidth: '220px', maxHeight: '260px', overflowY: 'auto' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ padding: '4px 10px', fontSize: '11px', color: 'var(--text-muted)' }}>
              当前文件书签 ({bookmarkedLines.length})
            </div>
            <div class="context-menu-sep" />
            {bookmarkedLines.map((ln) => {
              const preview = viewRef.current && ln <= viewRef.current.state.doc.lines
                ? viewRef.current.state.doc.line(ln).text.trim().slice(0, 60)
                : '';
              return (
                <button
                  key={ln}
                  class="context-menu-item"
                  onClick={() => {
                    setBookmarkMenuPos(null);
                    const v = viewRef.current;
                    if (!v || ln < 1 || ln > v.state.doc.lines) return;
                    const lineObj = v.state.doc.line(ln);
                    v.dispatch({
                      selection: { anchor: lineObj.from },
                      effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
                    });
                    v.focus();
                  }}
                >
                  <span class="kbd" style={{ fontSize: '9.5px' }}>L{ln}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview || '(空行)'}</span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}

      {colorPicker &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="color-picker-popover"
            style={{
              left: `${Math.max(8, Math.min(colorPicker.x, (window.innerWidth || 960) - 210))}px`,
              top: `${Math.max(36, Math.min(colorPicker.y, (window.innerHeight || 720) - 90))}px`,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              type="color"
              class="color-picker-native"
              value={colorPicker.hex}
              disabled={isProtectedReadOnly}
              onInput={(e) => {
                const nextHex = (e.target as HTMLInputElement).value;
                const v = viewRef.current;
                if (!v || isProtectedReadOnly) return;
                const formatted = formatPickedColor(colorPicker.raw, nextHex);
                v.dispatch({ changes: { from: colorPicker.from, to: colorPicker.to, insert: formatted } });
                setColorPicker((prev) =>
                  prev ? { ...prev, hex: nextHex, raw: formatted, to: prev.from + formatted.length } : null,
                );
              }}
            />
            <span class="color-picker-val">{colorPicker.raw}</span>
            <button type="button" class="tab-icon-btn" onClick={() => setColorPicker(null)}>
              ×
            </button>
          </div>,
          document.body,
        )}

      {symbolMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="context-menu" style={{ left: `${symbolMenu.x}px`, top: `${symbolMenu.y}px`, maxHeight: '280px', overflowY: 'auto', minWidth: '220px' }} onClick={(e) => e.stopPropagation()}>
            {symbolMenu.items.length === 0 ? (
              <div class="tree-empty-hint">未检测到符号</div>
            ) : (
              symbolMenu.items.map((s, i) => (
                <button
                  key={`${s.name}:${s.line}:${i}`}
                  class="context-menu-item"
                  onClick={() => {
                    setSymbolMenu(null);
                    const v = viewRef.current;
                    if (!v || s.line < 1 || s.line > v.state.doc.lines) return;
                    const ln = v.state.doc.line(s.line);
                    v.dispatch({
                      selection: { anchor: ln.from },
                      effects: EditorView.scrollIntoView(ln.from, { y: 'center' }),
                    });
                    v.focus();
                  }}
                >
                  <span class="kbd" style={{ fontSize: '9px' }}>{s.kind}</span>
                  <span>{s.name}</span>
                  <span style={{ marginLeft: 'auto', opacity: 0.5, fontSize: '10px' }}>L{s.line}</span>
                </button>
              ))
            )}
          </div>,
          document.body,
        )}
      {inlineEditAnchor && (
        <InlineEditPopover
          locale={locale}
          anchor={inlineEditAnchor}
          protectedPaths={protectedPaths}
          onSubmit={async (prompt) => {
            const status = await bridge.sendMessageToAI(prompt, false);
            onToast(
              status === 'sent' ? '已发送局部改写指令给 Antigravity' : '已复制到剪贴板，请粘贴发送给 Antigravity',
              'success',
            );
          }}
          onClose={() => setInlineEditAnchor(null)}
        />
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
            const v = viewRef.current;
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
