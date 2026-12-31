import { createPortal } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import {
  DEFAULT_SETTINGS,
  type ActivityTab,
  type CommitLogItem,
  type EditorDiagnostic,
  type EditorFeatureSettings,
  type FileTreeNode,
  type GitChangedFile,
  type GlobalSearchMatchContext,
  type HistoryEntry,
  type PersistedState,
  type ProjectScriptItem,
  type ProjectSnapshot,
  type ProjectTabConfig,
  type SearchMatch,
  type SplitDirection,
  type TerminalSessionInfo,
} from '@shared/types';
import { bridge, copyToClipboard, isImeComposing, type BootStageInfo } from './api';
import {
  BottomPanelTabs,
  OutputPanel,
  ProblemsPanel,
  type BottomTab,
  type FileDiagnosticsGroup,
} from './components/BottomPanelTabs';
import { CodeEditor } from './components/CodeEditor';
import { ConfirmDialog, type ConfirmDialogRequest } from './components/ConfirmDialog';
import { ContextCartDrawer, detectCartItemFilePath } from './components/ContextCartDrawer';
import { formatBatchReviewPrompt, inlineCommentsStore, type InlineReviewComment } from './utils/inlineComments';
import { extractCompactSignaturesFromSource } from './utils/tokenEstimate';
import { DiffEditor } from './components/DiffEditor';
import { EditorTabs, type OpenEditorTab } from './components/EditorTabs';
import { EmptyWorkspaceDashboard } from './components/EmptyWorkspaceDashboard';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AGY_DRAG_MIME, FileTree, isInternalDragActive, setInternalDragActive } from './components/FileTree';
import { GlobalTooltip } from './components/GlobalTooltip';
import { DiffIcon, FolderIcon, GitBranchIcon, PaperclipIcon, RefreshIcon, SettingsIcon, SparklesIcon, TerminalIcon, XIcon } from './components/Icons';
import { MultiBufferDiff, type MultiBufferMode } from './components/MultiBufferDiff';
import { ProjectTabs, type ProjectBadgeInfo } from './components/ProjectTabs';
import { QuickOpen } from './components/QuickOpen';
import { SearchPanel } from './components/SearchPanel';
import { SettingsDrawer } from './components/SettingsDrawer';
import { ShortcutsModal, type ShortcutEntry } from './components/ShortcutsModal';
import { AiActivityPanel, resolveAiFileGitState } from './components/AiActivityPanel';
import { AiReviewCapsule, type AiLspCheckError } from './components/AiReviewCapsule';
import { filterLastTurnAiItems } from './components/MultiBufferDiff';
import { SourceControl } from './components/SourceControl';
import { StatusBar } from './components/StatusBar';
import { TerminalPanel, type TerminalGroup, type TerminalPaneState } from './components/TerminalPanel';
import { UniversalPreview, type ExternalFileData } from './components/UniversalPreview';
import { WebPreviewTab } from './components/WebPreviewTab';
import { WelcomeView } from './components/WelcomeView';
import type { GlobalSearchHighlightSpec } from './extensions/cursorExtras';
import { t } from './i18n';
import { extractClipboardErrorMatch, type ClipboardErrorMatch } from './utils/errorStackParser';
import {
  clearCrossDragSession,
  getActiveCrossDragEntries,
  isLeftEdgeDropOut,
  subscribeCrossDrag,
  type CrossDragEntry,
} from './utils/crossDrag';
import { fmtShortcut, isMac } from './utils/platform';
import { detectFilePreviewCategory, findOwningRepo, isUniversalBinaryExt, uint8ArrayToDataUrl } from './utils/universalFilePreview';

type PaneId = 'primary' | 'secondary';
type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center' | null;

interface ProjectRuntimeCache {
  tabs: OpenEditorTab[];
  activeTabKey: string | null;
  splitTabs: OpenEditorTab[];
  splitActiveTabKey: string | null;
  splitDirection: SplitDirection;
  focusedPane: PaneId;
  activity: ActivityTab;
  snapshot: ProjectSnapshot | null;
  initialRootDirs?: Record<string, FileTreeNode[]>;
  folderScopePreset?: { includePath: string; nonce: number } | null;
  queryPreset?: { query: string; nonce: number } | null;
}

function emptyRuntime(): ProjectRuntimeCache {
  return {
    tabs: [],
    activeTabKey: null,
    splitTabs: [],
    splitActiveTabKey: null,
    splitDirection: 'horizontal',
    focusedPane: 'primary',
    activity: 'files',
    snapshot: null,
  };
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const normParent = parentPath.replace(/[\\/]+$/, '');
  if (!normParent) return false;
  return (
    childPath === normParent ||
    childPath.startsWith(`${normParent}/`) ||
    childPath.startsWith(`${normParent}\\`)
  );
}

function toFileUri(absPath: string): string {
  const norm = absPath.replace(/\\/g, '/');
  return norm.startsWith('/') ? `file://${encodeURI(norm)}` : `file:///${encodeURI(norm)}`;
}

export function App(): JSX.Element {
  const [persisted, setPersisted] = useState<PersistedState>({
    version: 1,
    projects: [],
    activeProjectId: null,
    settings: { ...DEFAULT_SETTINGS },
  });
  const [booting, setBooting] = useState(true);
  const [bootStage, setBootStage] = useState<BootStageInfo>({
    label: '引擎已就绪，正在连接 Antigravity 宿主...',
    percent: 36,
    step: 1,
  });
  const [bootElapsedSec, setBootElapsedSec] = useState('0.0');
  const [hostTheme, setHostTheme] = useState<'dark' | 'light'>('dark');
  const [connected, setConnected] = useState(false);

  const [runtimeByProject, setRuntimeByProject] = useState<Record<string, ProjectRuntimeCache>>({});
  const [sidebarWidth, setSidebarWidth] = useState(190);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [draggingSidebar, setDraggingSidebar] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [dropZone, setDropZone] = useState<DropZone>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [saveAllNonce, setSaveAllNonce] = useState(0);
  const [editorAction, setEditorAction] = useState<{ type: string; nonce: number } | null>(null);
  const [revealSignal, setRevealSignal] = useState(0);
  const [activeLang, setActiveLang] = useState('');
  const [lspStatus, setLspStatus] = useState<{ active: boolean; langGroup?: string }>({ active: false });
  const [lineEnding, setLineEnding] = useState<'LF' | 'CRLF'>('LF');
  const [lineEndingToggleNonce, setLineEndingToggleNonce] = useState(0);
  const [searchHighlight, setSearchHighlight] = useState<{ absPath: string; spec: GlobalSearchHighlightSpec } | null>(null);

  // Batch 6 states: Bottom panel tabs, Problems diagnostics, Viewed paths, Same-file split sync, Zen mode, History & Search Export modals
  const [bottomTab, setBottomTab] = useState<BottomTab>('terminal');
  const [diagnosticsByFile, setDiagnosticsByFile] = useState<Record<string, FileDiagnosticsGroup>>({});
  const [viewedPaths, setViewedPaths] = useState<Set<string>>(() => new Set());
  const [docSyncPacket, setDocSyncPacket] = useState<{
    absPath: string;
    content: string;
    sha256?: string;
    saved?: boolean;
    sourcePane: PaneId;
    nonce: number;
  } | null>(null);
  const docSyncNonceRef = useRef(0);
  const [zenMode, setZenMode] = useState(false);
  const zenChordRef = useRef(0);
  const escPressRef = useRef(0);
  const [historyModal, setHistoryModal] = useState<{
    kind: 'local' | 'git';
    absPath: string;
    relPath: string;
    repoPath?: string;
    loading: boolean;
    localEntries: HistoryEntry[];
    gitCommits: CommitLogItem[];
    compareDiff: { title: string; leftText: string; rightText: string } | null;
  } | null>(null);
  const [editorConfigIndent, setEditorConfigIndent] = useState<{ indentSize?: number; fromEditorConfig: boolean } | null>(null);
  const [activeCursorLine, setActiveCursorLine] = useState<number>(1);
  const [externalDropOver, setExternalDropOver] = useState(false);
  const [aiReviewQueue, setAiReviewQueue] = useState<{
    items: import('@shared/types').AgentActivityItem[];
    index: number;
    reviewed: Set<string>;
  } | null>(null);
  const expandedDirsByProjectRef = useRef<Record<string, string[]>>({});

  // Bottom Integrated Multi-Terminal Dock (supports create / split / close / resize)
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMaximized, setTerminalMaximized] = useState(false);
  const [creatingTerminal, setCreatingTerminal] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(225);
  const [terminalGroups, setTerminalGroups] = useState<TerminalGroup[]>([]);
  const [activeTermGroupId, setActiveTermGroupId] = useState<string | null>(null);
  const terminalGroupsRef = useRef<TerminalGroup[]>([]);
  terminalGroupsRef.current = terminalGroups;
  const settingsSeqRef = useRef(0);
  const cleanupResizeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupResizeRef.current?.();
      cleanupResizeRef.current = null;
    };
  }, []);

  // Modals, confirm dialog & drawers
  const [confirmRequest, setConfirmRequest] = useState<ConfirmDialogRequest | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addModalMode, setAddModalMode] = useState<'new-project' | 'append-root'>('new-project');
  const [pathInput, setPathInput] = useState('');
  const [busyAdd, setBusyAdd] = useState(false);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [quickOpenPrefix, setQuickOpenPrefix] = useState('');
  const [aiItems, setAiItems] = useState<import('@shared/types').AgentActivityItem[]>([]);
  const [followAi, setFollowAi] = useState(false);
  const [contextPills, setContextPills] = useState<Array<{ label: string; text: string; mode?: 'full' | 'signatures'; absPath?: string }>>([]);
  const [pendingReviewComments, setPendingReviewComments] = useState<InlineReviewComment[]>(() => inlineCommentsStore.getPending());
  const [zenReview, setZenReview] = useState(false);
  const zenPrevLayoutRef = useRef<{ sidebarCollapsed: boolean; terminalOpen: boolean } | null>(null);
  const [contextCartOpen, setContextCartOpen] = useState(false);
  const [terminalLatestError, setTerminalLatestError] = useState<{ label: string; text: string } | null>(null);
  const [focusSyncEnabled, setFocusSyncEnabled] = useState(true);
  const [activeSelection, setActiveSelection] = useState<{ startLine: number; endLine: number; text: string } | null>(null);
  const [aiLspErrors, setAiLspErrors] = useState<AiLspCheckError[]>([]);
  const [lastTurnRedoToken, setLastTurnRedoToken] = useState<string | null>(null);
  const [protectedAlert, setProtectedAlert] = useState<{ absPath: string; fileName: string; ts: number } | null>(null);
  const [clipboardErrorHint, setClipboardErrorHint] = useState<ClipboardErrorMatch | null>(null);
  const lastClipboardHintTextRef = useRef<string>('');
  const lastProtectedAlertTsRef = useRef<number>(Date.now());
  const lastSilentCheckKeyRef = useRef<string>('');
  const [pinnedFilesByProject, setPinnedFilesByProject] = useState<Record<string, string[]>>({});
  const uiPrefsHydratedRef = useRef(false);
  const [pinnedScriptsByProject, setPinnedScriptsByProject] = useState<Record<string, import('@shared/types').ProjectScriptItem[]>>(() => {
    try {
      const raw = localStorage.getItem('agy_pinned_scripts_v1');
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  });
  const [defPicker, setDefPicker] = useState<{
    symbol?: string;
    mode: 'definition' | 'references' | 'implementation' | 'typeDefinition';
    x: number;
    y: number;
    selectedIdx: number;
    locations: import('@shared/types').DefinitionLocation[];
  } | null>(null);
  const [mruSwitcher, setMruSwitcher] = useState<{
    open: boolean;
    pane: PaneId;
    items: OpenEditorTab[];
    selectedIdx: number;
  } | null>(null);
  const mruSwitcherRef = useRef(mruSwitcher);
  mruSwitcherRef.current = mruSwitcher;
  const mruPathsByProjectRef = useRef<Record<string, string[]>>({});
  const restoredSessionsRef = useRef<Set<string>>(new Set());
  const sessionSaveTimerRef = useRef<number | null>(null);
  const lastAiTsRef = useRef(0);
  const navHistoryRef = useRef<
    Array<{ projectId: string; absPath: string; line: number; repoPath?: string; repoColor?: string }>
  >([]);
  const navIdxRef = useRef(-1);
  const closedTabsRef = useRef<Record<string, OpenEditorTab[]>>({});
  const openAiFileRef = useRef<
    (absPath: string, workspacePaths?: string[], preferDiff?: boolean, activityTs?: number, preview?: boolean) => Promise<void>
  >(async () => {});
  const lastUserTypingTsRef = useRef(0);
  const focusedTabDirtyRef = useRef(false);
  useEffect(() => {
    const onEditorTyping = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.cm-editor')) {
        lastUserTypingTsRef.current = Date.now();
      }
    };
    window.addEventListener('keydown', onEditorTyping, true);
    window.addEventListener('input', onEditorTyping, true);
    return () => {
      window.removeEventListener('keydown', onEditorTyping, true);
      window.removeEventListener('input', onEditorTyping, true);
    };
  }, []);
  const [activeCrossDrag, setActiveCrossDrag] = useState<CrossDragEntry[]>([]);
  const [chatDockOver, setChatDockOver] = useState(false);
  const internalDropConsumedRef = useRef(false);
  const attachEntriesRef = useRef<(entries: CrossDragEntry[]) => Promise<void>>(async () => {});

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [toast, setToast] = useState<{
    msg: string;
    type: 'info' | 'success' | 'error';
    action?: { label: string; onClick: () => void };
  } | null>(null);

  const uiStateRef = useRef({
    zenMode,
    quickOpenVisible,
    settingsOpen,
    shortcutsOpen,
    confirmRequest,
    historyModal,
    addModalOpen,
    defPicker,
    followAi,
    bottomTab,
    terminalOpen,
  });
  uiStateRef.current = {
    zenMode,
    quickOpenVisible,
    settingsOpen,
    shortcutsOpen,
    confirmRequest,
    historyModal,
    addModalOpen,
    defPicker,
    followAi,
    bottomTab,
    terminalOpen,
  };

  useEffect(() => {
    if (!addModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setAddModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [addModalOpen]);

  const splitContainerRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<number | null>(null);
  const revByProjectRef = useRef<Record<string, string>>({});
  const repoBranchesByProjectRef = useRef<Record<string, Record<string, string>>>({});
  const snapshotInFlightRef = useRef<Set<string>>(new Set());
  const lastAutoRefreshRef = useRef<{ projectId: string; ts: number } | null>(null);
  const lastFocusCheckRef = useRef<number>(0);
  const hydratedFromToolRef = useRef(false);

  const showToast = (
    msg: string,
    type: 'info' | 'success' | 'error' = 'info',
    action?: { label: string; onClick: () => void },
    durationMs?: number,
  ) => {
    setToast({ msg, type, action });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    const timeout = durationMs ?? (action ? 5500 : 3200);
    toastTimer.current = window.setTimeout(() => setToast(null), timeout);
  };

  const settings = persisted.settings;
  const locale = settings.locale;
  const effectiveTheme: 'dark' | 'light' =
    settings.theme === 'auto' ? hostTheme : settings.theme;
  const isDark = effectiveTheme === 'dark';

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', effectiveTheme);
    document.documentElement.setAttribute('data-host-theme', hostTheme);
  }, [effectiveTheme, hostTheme]);

  const activeProject =
    persisted.projects.find((p) => p.id === persisted.activeProjectId) ?? null;

  useEffect(() => {
    if (!connected) return;
    bridge.setHostTabTitle(activeProject ? `AGY Studio · ${activeProject.name}` : null);
  }, [activeProject?.name, connected]);

  const currentRuntime: ProjectRuntimeCache = activeProject
    ? (runtimeByProject[activeProject.id] ?? emptyRuntime())
    : emptyRuntime();

  const updateProjectRuntime = (
    projectId: string,
    updater: (prev: ProjectRuntimeCache) => ProjectRuntimeCache,
  ) => {
    setRuntimeByProject((prev) => {
      const cur = prev[projectId] ?? emptyRuntime();
      return { ...prev, [projectId]: updater(cur) };
    });
  };

  const recordProjectBranches = (projectId: string, snap: ProjectSnapshot): string[] => {
    const prev = repoBranchesByProjectRef.current[projectId];
    const next: Record<string, string> = {};
    const changedLabels: string[] = [];
    for (const r of snap.repos) {
      const sig = `${r.repo.branch}${r.repo.detached ? '#detached' : ''}`;
      next[r.repo.path] = sig;
      if (prev && prev[r.repo.path] && prev[r.repo.path] !== sig) {
        changedLabels.push(`${r.repo.name} → ${r.repo.branch}`);
      }
    }
    repoBranchesByProjectRef.current[projectId] = next;
    return changedLabels;
  };

  const refreshProjectSnapshot = async (
    projectId: string,
    forceRefresh = false,
    opts?: { notifyBranchChange?: boolean },
  ) => {
    const now = Date.now();
    if (
      !forceRefresh &&
      lastAutoRefreshRef.current &&
      lastAutoRefreshRef.current.projectId === projectId &&
      now - lastAutoRefreshRef.current.ts < 600
    ) {
      return;
    }
    if (!forceRefresh && snapshotInFlightRef.current.has(projectId)) return;
    lastAutoRefreshRef.current = { projectId, ts: now };
    snapshotInFlightRef.current.add(projectId);
    try {
      const res = await bridge.callTool<{ snapshot: ProjectSnapshot; pollRev?: string }>('agy_project_snapshot', {
        projectId,
        forceRefresh,
      });
      if (res.snapshot) {
        revByProjectRef.current[projectId] = res.pollRev || res.snapshot.rev;
        const changedBranches = recordProjectBranches(projectId, res.snapshot);
        updateProjectRuntime(projectId, (cur) => ({ ...cur, snapshot: res.snapshot }));
        if (changedBranches.length > 0) {
          setReloadNonce((n) => n + 1);
          setViewedPaths(new Set());
          if (opts?.notifyBranchChange) {
            showToast(`${t(locale, 'branchChanged')}: ${changedBranches.join(', ')}`, 'info');
          }
        }
      }
    } catch {
      // ignore transient errors
    } finally {
      snapshotInFlightRef.current.delete(projectId);
    }
  };

  const handleDiagnosticsChange = (absPath: string, relPath: string, diagnostics: EditorDiagnostic[]) => {
    setDiagnosticsByFile((prev) => {
      if (diagnostics.length === 0) {
        if (!prev[absPath]) return prev;
        const next = { ...prev };
        delete next[absPath];
        return next;
      }
      return { ...prev, [absPath]: { absPath, relPath, diagnostics } };
    });
  };

  const toggleViewedPath = (absPath: string) => {
    setViewedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(absPath)) next.delete(absPath);
      else next.add(absPath);
      return next;
    });
  };

  const openLocalHistoryModal = (absPath: string, relPath: string) => {
    setHistoryModal({
      kind: 'local',
      absPath,
      relPath,
      loading: true,
      localEntries: [],
      gitCommits: [],
      compareDiff: null,
    });
    void bridge
      .callTool<{ entries: HistoryEntry[] }>('agy_history_list', { absPath })
      .then((res) => {
        setHistoryModal((m) =>
          m && m.kind === 'local' && m.absPath === absPath
            ? { ...m, loading: false, localEntries: res.entries ?? [] }
            : m,
        );
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err), 'error');
        setHistoryModal((m) => (m && m.kind === 'local' && m.absPath === absPath ? { ...m, loading: false } : m));
      });
  };

  const openGitFileHistoryModal = (repoPath: string, relPath: string, absPath: string) => {
    setHistoryModal({
      kind: 'git',
      absPath,
      relPath,
      repoPath,
      loading: true,
      localEntries: [],
      gitCommits: [],
      compareDiff: null,
    });
    void bridge
      .callTool<{ commits: CommitLogItem[] }>('agy_git_file_history', { repoPath, relPath, limit: 30 })
      .then((res) => {
        setHistoryModal((m) =>
          m && m.kind === 'git' && m.absPath === absPath
            ? { ...m, loading: false, gitCommits: res.commits ?? [] }
            : m,
        );
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err), 'error');
        setHistoryModal((m) => (m && m.kind === 'git' && m.absPath === absPath ? { ...m, loading: false } : m));
      });
  };

  const handleExportSearchResults = (query: string, matches: SearchMatch[]) => {
    if (!activeProject) return;
    const shortQ = query.length > 18 ? `${query.slice(0, 18)}…` : query;
    openEditorTab(
      activeProject.id,
      {
        key: `search-result:${Date.now()}`,
        kind: 'search-result',
        absPath: `search://${query}`,
        relPath: `搜索: ${shortQ}`,
        fileName: `搜索: ${shortQ}`,
        searchResultData: { query, matches },
      },
      currentRuntime.focusedPane,
    );
  };

  const startAiReview = () => {
    const edited = aiItems.filter((it) => it.action !== 'read');
    if (edited.length === 0) {
      showToast('当前没有待审阅的 AI 修改文件', 'info');
      return;
    }
    setAiReviewQueue({ items: edited, index: 0, reviewed: new Set(viewedPaths) });
    const first = edited[0];
    if (first) void openAiFileRef.current(first.absPath, first.workspacePaths, true, first.ts);
  };

  const stepAiReview = (delta: -1 | 1) => {
    setAiReviewQueue((prev) => {
      if (!prev || prev.items.length === 0) return null;
      const nextIdx = (prev.index + delta + prev.items.length) % prev.items.length;
      const nextItem = prev.items[nextIdx];
      if (nextItem) void openAiFileRef.current(nextItem.absPath, nextItem.workspacePaths, true, nextItem.ts);
      return { ...prev, index: nextIdx };
    });
  };

  const handleDownloadPreviewFile = (name: string, bytes?: Uint8Array, text?: string, mime = 'application/octet-stream') => {
    try {
      const part: BlobPart = bytes ? new Uint8Array(bytes) : (text ?? '');
      const blob = new Blob([part], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleCopyExternalToProject = async (name: string, bytes?: Uint8Array, text?: string) => {
    if (!activeProject || !activeProject.roots[0]) {
      showToast('请先打开或关联一个项目目录', 'info');
      return;
    }
    if (typeof text !== 'string' && bytes) {
      showToast('二进制文件请使用下载按钮保存到目标目录', 'info');
      return;
    }
    const safeName = name.replace(/[\\/]/g, '_').replace(/^\.+$/, 'untitled');
    const targetPath = `${activeProject.roots[0].replace(/[\\/]+$/, '')}/${safeName || 'untitled'}`;
    try {
      await bridge.callTool('agy_fs_write_file', {
        absPath: targetPath,
        content: text ?? '',
        force: true,
      });
      await refreshProjectSnapshot(activeProject.id, true);
      handleOpenFile(targetPath);
      showToast(`已复制到项目根目录：${safeName}`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleExternalFileDrop = async (fileList: FileList) => {
    if (!activeProject) {
      showToast('请先打开一个项目再拖入文件预览', 'info');
      return;
    }
    const files = Array.from(fileList);
    for (const file of files) {
      const nativePath = (file as File & { path?: string }).path;
      if (nativePath && activeProject.roots.some((r) => isPathInside(nativePath, r))) {
        const matchedRepo = findOwningRepo(
          nativePath,
          (currentRuntime.snapshot?.repos ?? []).map((r) => r.repo),
        );
        handleOpenFile(nativePath, matchedRepo?.path, matchedRepo?.color);
        continue;
      }
      const category = detectFilePreviewCategory(file.name, file.type);
      const id = `ext:${Date.now()}:${Math.random().toString(36).slice(2, 7)}:${file.name}`;
      let text: string | undefined;
      let bytes: Uint8Array | undefined;
      let objectUrl: string | undefined;
      try {
        if (
          (category === 'text' || category === 'markdown' || category === 'csv' || category === 'json' || category === 'svg') &&
          file.size <= 10 * 1024 * 1024
        ) {
          text = await file.text();
          if (category === 'svg' && file.size <= 8 * 1024 * 1024) {
            bytes = new TextEncoder().encode(text);
            objectUrl = uint8ArrayToDataUrl(bytes, file.type || 'image/svg+xml');
          }
        } else {
          if (file.size <= 50 * 1024 * 1024) {
            bytes = new Uint8Array(await file.arrayBuffer());
          }
          if (category === 'pdf') {
            // Force application/pdf MIME so a renamed HTML file cannot execute inside iframe
            objectUrl = URL.createObjectURL(new Blob([file], { type: 'application/pdf' }));
          } else if (category === 'image') {
            // [S-10] Prefer CSP-safe data: URL for dropped images (<= 8MB) so strict iframes never blank out
            if (bytes && bytes.byteLength <= 8 * 1024 * 1024) {
              objectUrl = uint8ArrayToDataUrl(bytes, file.type || 'image/png');
            } else {
              objectUrl = URL.createObjectURL(file);
            }
          } else if (category === 'audio' || category === 'video') {
            objectUrl = URL.createObjectURL(file);
          }
        }
        const extData: ExternalFileData = {
          id,
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          category,
          text,
          bytes,
          objectUrl,
        };
        openEditorTab(
          activeProject.id,
          {
            key: id,
            kind: 'external-file',
            absPath: `external://${file.name}`,
            relPath: file.name,
            fileName: file.name,
            externalFile: extData,
          },
          currentRuntime.focusedPane,
        );
      } catch (err) {
        showToast(`无法读取拖入文件 ${file.name}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    }
  };

  // Sync boot stages into persistent frame-0 glass overlay and smoothly dismiss once ready
  useEffect(() => {
    const win = window as unknown as {
      __AGY_BOOT_T0__?: number;
      __AGY_BOOT_UPDATE__?: (label: string, pct: number, step: number) => void;
      __AGY_BOOT_DISMISS__?: () => void;
    };
    if (!booting) {
      win.__AGY_BOOT_DISMISS__?.();
      return;
    }
    win.__AGY_BOOT_UPDATE__?.(bootStage.label, bootStage.percent, bootStage.step);
    const t0 =
      typeof win.__AGY_BOOT_T0__ === 'number'
        ? win.__AGY_BOOT_T0__
        : typeof performance !== 'undefined'
          ? performance.now()
          : Date.now();
    const tick = () => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      setBootElapsedSec(((now - t0) / 1000).toFixed(1));
    };
    tick();
    const timer = window.setInterval(tick, 100);
    return () => window.clearInterval(timer);
  }, [booting, bootStage]);

  // Bootstrap MCP App connection cleanly with instant state hydration
  useEffect(() => {
    const offStage = bridge.onStage((s) => setBootStage(s));
    const offTheme = bridge.onThemeChange((th) => setHostTheme(th));
    const offTool = bridge.onToolResult((payload) => {
      hydratedFromToolRef.current = true;
      setBooting(false);
      if (payload.state) {
        setPersisted(payload.state);
        const activeId = payload.state.activeProjectId;
        if (activeId) {
          if (payload.initialSnapshot) {
            revByProjectRef.current[activeId] = payload.initialSnapshot.rev;
            recordProjectBranches(activeId, payload.initialSnapshot);
          }
          updateProjectRuntime(activeId, (cur) => ({
            ...cur,
            activity: payload.tab ?? cur.activity,
            snapshot: payload.initialSnapshot ?? cur.snapshot,
            initialRootDirs: payload.initialRootDirs ?? cur.initialRootDirs,
          }));
          // Always verify live git branch & working tree status when opening/re-opening the panel
          void refreshProjectSnapshot(activeId, false, { notifyBranchChange: Boolean(payload.initialSnapshot) });
          if (payload.file) {
            const abs = payload.file;
            const fileName = abs.split(/[\\/]/).pop() || abs;
            const matchedRepo = payload.initialSnapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
            const relPath =
              matchedRepo && isPathInside(abs, matchedRepo.path)
                ? abs.slice(matchedRepo.path.length).replace(/^[\\/]/, '')
                : fileName;
            if (payload.mode === 'diff' && matchedRepo) {
              openEditorTab(
                activeId,
                {
                  key: `diff:working::${abs}`,
                  kind: 'diff',
                  absPath: abs,
                  relPath,
                  fileName,
                  repoPath: matchedRepo.path,
                  repoName: matchedRepo.name,
                  repoColor: matchedRepo.color,
                  diffMode: 'working',
                },
                'primary',
              );
            } else {
              openEditorTab(
                activeId,
                {
                  key: `edit:${abs}`,
                  kind: 'edit',
                  absPath: abs,
                  relPath,
                  fileName,
                  repoPath: matchedRepo?.path,
                  repoName: matchedRepo?.name,
                  repoColor: matchedRepo?.color,
                  jumpLine: payload.line,
                },
                'primary',
              );
            }
          }
        }
      }
    });

    const offWorkspace = bridge.onHostWorkspaceChange((ws) => {
      if (!bridge.capabilities.canCallServer) return;
      void bridge
        .callTool<{
          state: PersistedState;
          detectedWorkspace?: string;
          initialSnapshot?: ProjectSnapshot | null;
          initialRootDirs?: Record<string, FileTreeNode[]>;
        }>('agy_get_state', {
          detectWorkspace: true,
          hostWorkspace: ws,
        })
        .then((res) => {
          if (res?.detectedWorkspace && res.state) {
            setPersisted(res.state);
            if (res.state.activeProjectId) {
              void refreshProjectSnapshot(res.state.activeProjectId);
            }
          }
        })
        .catch(() => {});
    });

    bridge
      .init()
      .then(async () => {
        setHostTheme(bridge.capabilities.theme);
        setConnected(bridge.capabilities.canCallServer);
        if (bridge.capabilities.canCallServer && !hydratedFromToolRef.current && !bridge.hasInitialPayload()) {
          try {
            const hostWorkspace = bridge.getDetectedHostWorkspace();
            setBootStage({
              label: hostWorkspace ? '已检测到当前项目，正在自动关联...' : '正在加载项目目录与 Git 仓库状态...',
              percent: 84,
              step: 3,
            });
            const res = await bridge.callTool<{
              state: PersistedState;
              detectedWorkspace?: string;
              initialSnapshot?: ProjectSnapshot | null;
              initialRootDirs?: Record<string, FileTreeNode[]>;
            }>('agy_get_state', {
              detectWorkspace: true,
              ...(hostWorkspace ? { hostWorkspace } : {}),
            });
            if (res.state && !hydratedFromToolRef.current) {
              setPersisted(res.state);
              if (res.state.activeProjectId) {
                if (res.initialSnapshot) {
                  revByProjectRef.current[res.state.activeProjectId] = res.initialSnapshot.rev;
                  recordProjectBranches(res.state.activeProjectId, res.initialSnapshot);
                  updateProjectRuntime(res.state.activeProjectId, (cur) => ({
                    ...cur,
                    snapshot: res.initialSnapshot ?? cur.snapshot,
                    initialRootDirs: res.initialRootDirs ?? cur.initialRootDirs,
                  }));
                }
                // Always verify live git branch on startup even if pre-warmed snapshot was shown immediately
                void refreshProjectSnapshot(res.state.activeProjectId, false, {
                  notifyBranchChange: Boolean(res.initialSnapshot),
                });
              }
            }
          } catch {
            // ignore
          }
        }
      })
      .finally(() => {
        setBooting(false);
      });

    return () => {
      offStage();
      offTheme();
      offTool();
      offWorkspace();
    };
  }, []);

  // Always refresh live branch & git status when switching active project tab
  useEffect(() => {
    if (!activeProject || !connected) return;
    void refreshProjectSnapshot(activeProject.id, false, {
      notifyBranchChange: Boolean(runtimeByProject[activeProject.id]?.snapshot),
    });
  }, [activeProject?.id, connected]);

  // Restore persisted open tabs once per project
  useEffect(() => {
    if (!activeProject || !connected) return;
    const pid = activeProject.id;
    if (restoredSessionsRef.current.has(pid)) return;
    restoredSessionsRef.current.add(pid);
    const saved = persisted.projectSessions?.[pid];
    if (!saved || !Array.isArray(saved.openTabs) || saved.openTabs.length === 0) return;
    setRuntimeByProject((prev) => {
      const cur = prev[pid] ?? emptyRuntime();
      if (cur.tabs.length > 0 || cur.splitTabs.length > 0) return prev;
      const restoredTabs: OpenEditorTab[] = saved.openTabs.slice(0, 15).map((abs) => {
        const matchedRepo = cur.snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
        const relPath =
          matchedRepo && isPathInside(abs, matchedRepo.path)
            ? abs.slice(matchedRepo.path.length).replace(/^[\\/]/, '')
            : abs.split(/[\\/]/).slice(-2).join('/');
        return {
          key: `edit:${abs}`,
          kind: 'edit',
          absPath: abs,
          relPath,
          fileName: abs.split(/[\\/]/).pop() || abs,
          repoPath: matchedRepo?.path,
          repoName: matchedRepo?.name,
          repoColor: matchedRepo?.color,
        };
      });
      const activeKey =
        saved.activeTabPath && restoredTabs.some((tb) => tb.absPath === saved.activeTabPath)
          ? `edit:${saved.activeTabPath}`
          : (restoredTabs[0]?.key ?? null);
      return {
        ...prev,
        [pid]: { ...cur, tabs: restoredTabs, activeTabKey: activeKey },
      };
    });
  }, [activeProject?.id, connected, persisted.projectSessions]);

  const scheduleSaveProjectSession = (pid: string) => {
    const rt = runtimeByProject[pid] ?? emptyRuntime();
    const editPaths = [...new Set([...rt.tabs, ...rt.splitTabs].filter((x) => x.kind === 'edit').map((x) => x.absPath))].slice(0, 20);
    const curActive =
      rt.focusedPane === 'secondary'
        ? rt.splitTabs.find((x) => x.key === rt.splitActiveTabKey)?.absPath ?? null
        : rt.tabs.find((x) => x.key === rt.activeTabKey)?.absPath ?? null;
    if (sessionSaveTimerRef.current) window.clearTimeout(sessionSaveTimerRef.current);
    sessionSaveTimerRef.current = window.setTimeout(() => {
      void bridge
        .callTool('agy_save_project_session', {
          projectId: pid,
          openPaths: editPaths,
          activePath: curActive,
          expandedDirs: expandedDirsByProjectRef.current[pid],
        })
        .catch(() => {});
    }, 900);
  };

  // Debounced persist of open edit tabs for active project
  useEffect(() => {
    if (!activeProject || !connected) return;
    scheduleSaveProjectSession(activeProject.id);
    return () => {
      if (sessionSaveTimerRef.current) window.clearTimeout(sessionSaveTimerRef.current);
    };
  }, [activeProject?.id, connected, currentRuntime.tabs, currentRuntime.splitTabs, currentRuntime.activeTabKey, currentRuntime.splitActiveTabKey]);

  // Close peek popover on outside click
  useEffect(() => {
    if (!defPicker) return;
    const onOutside = () => setDefPicker(null);
    window.addEventListener('click', onOutside);
    return () => window.removeEventListener('click', onOutside);
  }, [Boolean(defPicker)]);

  // Adaptive low-CPU polling + Sidecar real-time long-poll push + live-check on focus/wake-up
  useEffect(() => {
    if (!activeProject || !connected) return;
    const projectId = activeProject.id;
    const isSidecar = bridge.getMode() === 'sidecar';
    let cancelled = false;
    let unchangedStreak = 0;
    let wasBlurred = false;
    let timer: number | null = null;

    const pullAiActivity = (latestTs?: number) => {
      if (!latestTs || latestTs <= lastAiTsRef.current) return;
      const prevTs = lastAiTsRef.current;
      const firstRun = prevTs === 0;
      lastAiTsRef.current = latestTs;
      void bridge
        .callTool<{ items: import('@shared/types').AgentActivityItem[]; latestTs: number }>('agy_agent_activity', {
          sinceTs: prevTs || undefined,
        })
        .then((aiRes) => {
          if (aiRes.latestTs && aiRes.latestTs > lastAiTsRef.current) {
            lastAiTsRef.current = aiRes.latestTs;
          }
          if (aiRes.items?.length) {
            setAiItems((prev) => {
              const seen = new Set<string>();
              const merged: import('@shared/types').AgentActivityItem[] = [];
              for (const it of [...aiRes.items, ...prev]) {
                if (!it?.absPath || seen.has(it.absPath)) continue;
                seen.add(it.absPath);
                merged.push(it);
                if (merged.length >= 50) break;
              }
              return merged;
            });
            if (!firstRun && uiStateRef.current.followAi) {
              const latestEdit = aiRes.items.find((x) => x.action !== 'read');
              if (latestEdit) {
                const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
                const typingInEditor = Boolean(activeEl?.closest?.('.cm-editor')) && Date.now() - lastUserTypingTsRef.current < 3000;
                if (focusedTabDirtyRef.current || typingInEditor) {
                  const fileName = latestEdit.absPath.split(/[\\/]/).pop() || latestEdit.absPath;
                  showToast(
                    `AI 更新了 ${fileName}`,
                    'info',
                    {
                      label: '立即查看',
                      onClick: () => void openAiFileRef.current(latestEdit.absPath, latestEdit.workspacePaths, true, latestEdit.ts),
                    },
                    4000,
                  );
                } else {
                  void openAiFileRef.current(latestEdit.absPath, latestEdit.workspacePaths, true, latestEdit.ts);
                }
              }
            }
          }
        })
        .catch(() => {});
    };

    const scheduleNext = () => {
      if (cancelled) return;
      const delay = isSidecar ? 15000 : (unchangedStreak >= 4 ? 4000 : 1500);
      timer = window.setTimeout(() => void poll(), delay);
    };

    const poll = async () => {
      if (cancelled) return;
      if (document.visibilityState !== 'visible') {
        scheduleNext();
        return;
      }
      try {
        const res = await bridge.callTool<{ rev: string; exists: boolean; agentActivityLatestTs?: number }>('agy_poll_rev', {
          projectId,
        });
        if (res.exists && res.rev && res.rev !== revByProjectRef.current[projectId]) {
          revByProjectRef.current[projectId] = res.rev;
          unchangedStreak = 0;
          await refreshProjectSnapshot(projectId, false, { notifyBranchChange: true });
        } else {
          unchangedStreak = Math.min(unchangedStreak + 1, 10);
        }
        pullAiActivity(res.agentActivityLatestTs);
        setContextPills(bridge.getContextPills());
      } catch {
        unchangedStreak = Math.min(unchangedStreak + 1, 10);
      } finally {
        scheduleNext();
      }
    };

    const unsubscribeRealtime = isSidecar
      ? bridge.subscribeRealtimeEvents({
          projectId,
          getSinceRev: () => revByProjectRef.current[projectId] || '',
          getSinceAiTs: () => lastAiTsRef.current,
          onEvent: (ev) => {
            if (cancelled) return;
            if (ev.rev && ev.rev !== revByProjectRef.current[projectId]) {
              revByProjectRef.current[projectId] = ev.rev;
              void refreshProjectSnapshot(projectId, false, { notifyBranchChange: true });
            }
            pullAiActivity(ev.agentActivityLatestTs);
            setContextPills(bridge.getContextPills());
          },
        })
      : () => {};

    const triggerFocusBranchCheck = () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastFocusCheckRef.current < 600) return;
      lastFocusCheckRef.current = now;
      wasBlurred = false;
      unchangedStreak = 0;
      if (timer) window.clearTimeout(timer);
      void refreshProjectSnapshot(projectId, false, { notifyBranchChange: true }).finally(() => {
        scheduleNext();
      });
    };

    const onBlur = () => {
      wasBlurred = true;
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerFocusBranchCheck();
      } else {
        wasBlurred = true;
      }
    };

    const onPanelInteraction = () => {
      // Only re-check once when returning after an actual blur (#23: avoid firing full snapshot every 2s during normal editing)
      if (wasBlurred) {
        triggerFocusBranchCheck();
      }
    };

    scheduleNext();
    window.addEventListener('focus', triggerFocusBranchCheck);
    window.addEventListener('pageshow', triggerFocusBranchCheck);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pointerdown', onPanelInteraction, true);
    return () => {
      cancelled = true;
      unsubscribeRealtime();
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('focus', triggerFocusBranchCheck);
      window.removeEventListener('pageshow', triggerFocusBranchCheck);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointerdown', onPanelInteraction, true);
    };
  }, [activeProject?.id, connected]);

  // Global keyboard shortcuts in CAPTURE phase (intercepts Cmd+W so it closes current tab instead of closing Antigravity!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      const keyLower = e.key.toLowerCase();
      const isW = keyLower === 'w' || e.code === 'KeyW';
      const isModW = mod && !e.shiftKey && !e.altKey && isW;
      const isAltW = e.altKey && !mod && isW;

      if (isModW || isAltW) {
        const pane = currentRuntime.focusedPane;
        const key = activeProject
          ? (pane === 'secondary' ? currentRuntime.splitActiveTabKey : currentRuntime.activeTabKey)
          : null;
        if (isModW || key) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
        }
        if (activeProject && key) {
          closeEditorTab(activeProject.id, pane, key);
        }
        return;
      }

      if (defPicker) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          setDefPicker(null);
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setDefPicker((prev) =>
            prev ? { ...prev, selectedIdx: (prev.selectedIdx + 1) % Math.max(1, prev.locations.length) } : null,
          );
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setDefPicker((prev) =>
            prev
              ? { ...prev, selectedIdx: (prev.selectedIdx - 1 + prev.locations.length) % Math.max(1, prev.locations.length) }
              : null,
          );
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const loc = defPicker.locations[defPicker.selectedIdx];
          setDefPicker(null);
          if (loc && activeProject) {
            const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(loc.absPath, r.repo.path))?.repo;
            pushNavHistory({
              projectId: activeProject.id,
              absPath: loc.absPath,
              line: loc.line,
              repoPath: matchedRepo?.path,
              repoColor: matchedRepo?.color,
            });
            handleOpenFile(loc.absPath, matchedRepo?.path, matchedRepo?.color, loc.line, undefined, undefined, undefined, loc.col);
          }
          return;
        }
      }

      if (e.key === 'Escape') {
        const ui = uiStateRef.current;
        if (ui.shortcutsOpen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setShortcutsOpen(false);
          return;
        }
        if (ui.historyModal) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setHistoryModal(null);
          return;
        }
        if (
          ui.zenMode &&
          !ui.quickOpenVisible &&
          !ui.settingsOpen &&
          !ui.shortcutsOpen &&
          !ui.confirmRequest &&
          !ui.addModalOpen &&
          !ui.defPicker
        ) {
          const now = Date.now();
          if (now - escPressRef.current < 500) {
            e.preventDefault();
            setZenMode(false);
            escPressRef.current = 0;
            return;
          }
          escPressRef.current = now;
        }
      }

      if (mod && e.altKey && (keyLower === 's' || e.code === 'KeyS')) {
        const targetEl = e.target as HTMLElement | null;
        if (targetEl?.closest?.('.diff-editor-root')) {
          return;
        }
        e.preventDefault();
        setSaveAllNonce((n) => n + 1);
        showToast(`已触发全部保存 (${fmtShortcut('⌥⌘S')})`, 'success');
        return;
      }

      if (
        ((mod && !e.shiftKey && !e.altKey) || (!isMac && e.altKey && !mod && !e.shiftKey)) &&
        e.key >= '1' &&
        e.key <= '9' &&
        activeProject
      ) {
        const idx = Number(e.key) - 1;
        const pane = currentRuntime.focusedPane;
        const list = pane === 'secondary' ? currentRuntime.splitTabs : currentRuntime.tabs;
        if (list[idx]) {
          e.preventDefault();
          updateProjectRuntime(activeProject.id, (cur) =>
            pane === 'secondary'
              ? { ...cur, splitActiveTabKey: list[idx].key }
              : { ...cur, activeTabKey: list[idx].key },
          );
          return;
        }
      }

      if (mod && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && activeProject) {
        const pane = currentRuntime.focusedPane;
        const list = pane === 'secondary' ? currentRuntime.splitTabs : currentRuntime.tabs;
        if (list.length > 1) {
          e.preventDefault();
          const curKey = pane === 'secondary' ? currentRuntime.splitActiveTabKey : currentRuntime.activeTabKey;
          const curIdx = Math.max(0, list.findIndex((x) => x.key === curKey));
          const nextIdx = (curIdx + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
          updateProjectRuntime(activeProject.id, (cur) =>
            pane === 'secondary'
              ? { ...cur, splitActiveTabKey: list[nextIdx].key }
              : { ...cur, activeTabKey: list[nextIdx].key },
          );
          return;
        }
      }

      if (mod && !e.shiftKey && !e.altKey && /^Digit[1-9]$/.test(e.code) && activeProject) {
        const idx = Number(e.code.slice(5)) - 1;
        const pane = currentRuntime.focusedPane;
        const list = pane === 'secondary' ? currentRuntime.splitTabs : currentRuntime.tabs;
        if (list.length > 0) {
          e.preventDefault();
          const targetTab = idx === 8 ? list[list.length - 1] : list[Math.min(idx, list.length - 1)];
          if (targetTab) {
            updateProjectRuntime(activeProject.id, (cur) =>
              pane === 'secondary'
                ? { ...cur, splitActiveTabKey: targetTab.key }
                : { ...cur, activeTabKey: targetTab.key },
            );
          }
          return;
        }
      }

      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab' && activeProject) {
        const pane = currentRuntime.focusedPane;
        const list = pane === 'secondary' ? currentRuntime.splitTabs : currentRuntime.tabs;
        if (list.length > 1) {
          e.preventDefault();
          const curSw = mruSwitcherRef.current;
          if (curSw && curSw.open && curSw.items.length > 0) {
            const step = e.shiftKey ? -1 : 1;
            const nextIdx = (curSw.selectedIdx + step + curSw.items.length) % curSw.items.length;
            setMruSwitcher({ ...curSw, selectedIdx: nextIdx });
          } else {
            const mruList = mruPathsByProjectRef.current[activeProject.id] || [];
            const activeKey = pane === 'secondary' ? currentRuntime.splitActiveTabKey : currentRuntime.activeTabKey;
            const sorted = [...list].sort((a, b) => {
              if (a.key === activeKey) return -1;
              if (b.key === activeKey) return 1;
              const ia = mruList.indexOf(a.absPath);
              const ib = mruList.indexOf(b.absPath);
              return (ia === -1 ? 9999 : ia) - (ib === -1 ? 9999 : ib);
            });
            const startIdx = e.shiftKey ? sorted.length - 1 : 1;
            setMruSwitcher({ open: true, pane, items: sorted, selectedIdx: startIdx % sorted.length });
          }
          return;
        }
      }

      if (mod && (e.key === '\\' || e.code === 'Backslash') && terminalOpen && activeTermGroupId) {
        e.preventDefault();
        const grp = terminalGroupsRef.current.find((g) => g.id === activeTermGroupId);
        const focused = grp?.panes.find((p) => p.sessionId === grp.focusedSessionId) ?? grp?.panes[0];
        void handleSplitTerminal(activeTermGroupId, focused?.cwd);
        return;
      }

      const targetElForChord = e.target as HTMLElement | null;
      const inXterm = Boolean(targetElForChord?.closest?.('.xterm'));
      if (mod && !e.shiftKey && !e.altKey && (keyLower === 'k' || e.code === 'KeyK')) {
        if (!inXterm) zenChordRef.current = Date.now();
      } else if (
        !e.shiftKey &&
        !e.altKey &&
        (keyLower === 's' || e.code === 'KeyS') &&
        Date.now() - zenChordRef.current < 1200 &&
        (mod || (!inXterm && !['INPUT', 'TEXTAREA'].includes(targetElForChord?.tagName || '')))
      ) {
        e.preventDefault();
        zenChordRef.current = 0;
        setShortcutsOpen(true);
        return;
      } else if (!mod && !e.shiftKey && !e.altKey && (keyLower === 'z' || e.code === 'KeyZ') && Date.now() - zenChordRef.current < 1200) {
        e.preventDefault();
        zenChordRef.current = 0;
        setZenMode((v) => !v);
        return;
      }

      if (mod && e.shiftKey && (keyLower === 'm' || e.code === 'KeyM')) {
        if ((e.target as HTMLElement | null)?.closest?.('.cm-editor')) {
          return;
        }
        e.preventDefault();
        openBottomTab('problems');
        return;
      }

      if (mod && e.shiftKey && (keyLower === 'u' || e.code === 'KeyU')) {
        e.preventDefault();
        openBottomTab('output');
        return;
      }

      if (e.key === 'F4') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('agy:search-nav', { detail: { dir: e.shiftKey ? -1 : 1 } }));
        return;
      }

      if (mod && !e.shiftKey && (keyLower === 't' || e.code === 'KeyT')) {
        e.preventDefault();
        if (activeProject) { setQuickOpenPrefix('#'); setQuickOpenVisible(true); }
        return;
      }

      if (mod && !e.shiftKey && (keyLower === 'p' || e.code === 'KeyP')) {
        e.preventDefault();
        if (activeProject) { setQuickOpenPrefix(''); setQuickOpenVisible(true); }
      } else if (mod && e.shiftKey && (keyLower === 'p' || e.code === 'KeyP')) {
        e.preventDefault();
        if (activeProject) { setQuickOpenPrefix('>'); setQuickOpenVisible(true); }
      } else if (mod && e.shiftKey && (keyLower === 'o' || e.code === 'KeyO')) {
        e.preventDefault();
        if (activeProject) { setQuickOpenPrefix('@'); setQuickOpenVisible(true); }
      } else if (e.ctrlKey && !e.metaKey && (keyLower === 'g' || e.code === 'KeyG')) {
        e.preventDefault();
        if (activeProject) { setQuickOpenPrefix(':'); setQuickOpenVisible(true); }
      } else if (mod && e.shiftKey && (keyLower === 'f' || e.code === 'KeyF')) {
        e.preventDefault();
        if (activeProject) {
          const sel = window.getSelection?.()?.toString().trim() || '';
          setSidebarCollapsed(false);
          updateProjectRuntime(activeProject.id, (cur) => ({
            ...cur,
            activity: 'search',
            ...(sel && !sel.includes('\n') ? { queryPreset: { query: sel, nonce: Date.now() } } : {}),
          }));
        }
      } else if (mod && e.shiftKey && (keyLower === 'g' || e.code === 'KeyG')) {
        e.preventDefault();
        if (activeProject) {
          setSidebarCollapsed(false);
          updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'changes' }));
        }
      } else if (mod && (keyLower === 'b' || e.code === 'KeyB')) {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'Backquote' || e.key === '`')) {
        e.preventDefault();
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl?.closest?.('.terminal-panel')) {
          const editorEl = document.querySelector('.editor-pane .cm-content') as HTMLElement | null;
          editorEl?.focus();
        } else {
          setBottomTab('terminal');
          setTerminalOpen(true);
          if (terminalGroupsRef.current.length === 0 && !creatingTerminal) {
            void handleOpenTerminal(activeProject?.roots[0]);
          }
          window.setTimeout(() => {
            const termInput = document.querySelector('.terminal-panel .xterm-helper-textarea') as HTMLElement | null;
            termInput?.focus();
          }, 40);
        }
      } else if ((mod && (keyLower === 'j' || e.code === 'KeyJ')) || (mod && e.code === 'Backquote')) {
        e.preventDefault();
        void handleToggleTerminalPanel();
      } else if (mod && e.shiftKey && (keyLower === 't' || e.code === 'KeyT')) {
        e.preventDefault();
        if (activeProject) {
          const stack = closedTabsRef.current[activeProject.id];
          const last = stack?.pop();
          if (last) {
            openEditorTab(activeProject.id, { ...last, dirty: false });
          } else {
            showToast('没有可恢复的最近关闭标签页', 'info');
          }
        }
      } else if (e.ctrlKey && !e.metaKey && (e.key === '-' || e.code === 'Minus')) {
        e.preventDefault();
        if (e.shiftKey) navigateHistory(1);
        else navigateHistory(-1);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeProject?.id, currentRuntime.focusedPane, currentRuntime.activeTabKey, currentRuntime.splitActiveTabKey, currentRuntime.tabs, currentRuntime.splitTabs, terminalOpen, activeTermGroupId, terminalGroups.length, defPicker]);

  const openEditorTab = (
    projectId: string,
    tab: OpenEditorTab,
    targetPane?: PaneId,
    direction?: SplitDirection,
  ) => {
    setRevealSignal((n) => n + 1);
    if (tab.kind === 'edit') {
      const prevMru = mruPathsByProjectRef.current[projectId] || [];
      mruPathsByProjectRef.current[projectId] = [tab.absPath, ...prevMru.filter((p) => p !== tab.absPath)].slice(0, 40);
    }
    const upsertTabs = (list: OpenEditorTab[], nextTab: OpenEditorTab): OpenEditorTab[] => {
      const exists = list.find((x) => x.key === nextTab.key);
      if (exists) {
        return list.map((x) =>
          x.key === nextTab.key
            ? {
                ...x,
                jumpLine: nextTab.jumpLine ?? x.jumpLine,
                jumpCol: nextTab.jumpCol ?? x.jumpCol,
                preview: nextTab.preview === false ? false : x.preview,
                multiBufferMode: nextTab.multiBufferMode ?? x.multiBufferMode,
              }
            : x,
        );
      }
      if (nextTab.preview) {
        const previewIdx = list.findIndex((x) => x.preview && !x.dirty && !x.pinned);
        if (previewIdx >= 0) {
          const copy = [...list];
          copy[previewIdx] = nextTab;
          return copy;
        }
      }
      return [...list, nextTab];
    };
    updateProjectRuntime(projectId, (cur) => {
      const pane: PaneId =
        targetPane ?? (cur.splitTabs.length > 0 ? cur.focusedPane : 'primary');
      const nextDirection = direction ?? cur.splitDirection;

      if (pane === 'secondary') {
        return {
          ...cur,
          splitDirection: nextDirection,
          focusedPane: 'secondary',
          splitTabs: upsertTabs(cur.splitTabs, tab),
          splitActiveTabKey: tab.key,
        };
      }

      return {
        ...cur,
        splitDirection: nextDirection,
        focusedPane: 'primary',
        tabs: upsertTabs(cur.tabs, tab),
        activeTabKey: tab.key,
      };
    });
  };

  const revokeTabObjectUrl = (tab?: OpenEditorTab) => {
    const url = tab?.externalFile?.objectUrl;
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
  };

  const forceCloseEditorTab = (projectId: string, pane: PaneId, key: string) => {
    updateProjectRuntime(projectId, (cur) => {
      if (pane === 'secondary') {
        const idx = cur.splitTabs.findIndex((x) => x.key === key);
        if (idx === -1) return cur;
        const removed = cur.splitTabs[idx];
        revokeTabObjectUrl(removed);
        if (removed.kind !== 'external-file') {
          const stack = (closedTabsRef.current[projectId] ||= []);
          stack.push(removed);
          if (stack.length > 20) stack.shift();
        }
        const nextTabs = cur.splitTabs.filter((x) => x.key !== key);
        const nextActive =
          cur.splitActiveTabKey === key
            ? (nextTabs[Math.max(0, idx - 1)]?.key ?? null)
            : cur.splitActiveTabKey;
        return {
          ...cur,
          splitTabs: nextTabs,
          splitActiveTabKey: nextActive,
          focusedPane: nextTabs.length === 0 ? 'primary' : cur.focusedPane,
        };
      }

      const idx = cur.tabs.findIndex((x) => x.key === key);
      if (idx === -1) return cur;
      const removed = cur.tabs[idx];
      revokeTabObjectUrl(removed);
      if (removed.kind !== 'external-file') {
        const stack = (closedTabsRef.current[projectId] ||= []);
        stack.push(removed);
        if (stack.length > 20) stack.shift();
      }
      const nextTabs = cur.tabs.filter((x) => x.key !== key);
      const nextActive =
        cur.activeTabKey === key ? (nextTabs[Math.max(0, idx - 1)]?.key ?? null) : cur.activeTabKey;
      if (nextTabs.length === 0 && cur.splitTabs.length > 0) {
        return {
          ...cur,
          tabs: cur.splitTabs,
          activeTabKey: cur.splitActiveTabKey,
          splitTabs: [],
          splitActiveTabKey: null,
          focusedPane: 'primary',
        };
      }
      return { ...cur, tabs: nextTabs, activeTabKey: nextActive };
    });
  };

  const closeEditorTab = (projectId: string, pane: PaneId, key: string) => {
    const rt = runtimeByProject[projectId];
    const list = pane === 'secondary' ? rt?.splitTabs : rt?.tabs;
    const target = list?.find((x) => x.key === key);
    if (target?.dirty) {
      setConfirmRequest({
        title: '存在未保存修改',
        message: `文件 "${target.fileName}" 有未保存的更改，关闭前是否保存？`,
        confirmLabel: '保存并关闭',
        secondaryLabel: '不保存直接关闭',
        secondaryDanger: true,
        cancelLabel: '取消',
        danger: false,
        onConfirm: () => {
          updateProjectRuntime(projectId, (cur) =>
            pane === 'secondary'
              ? { ...cur, splitActiveTabKey: key, focusedPane: 'secondary' }
              : { ...cur, activeTabKey: key, focusedPane: 'primary' },
          );
          setEditorAction({ type: 'saveAndClose', nonce: Date.now() });
        },
        onSecondary: () => {
          void bridge.callTool('agy_draft_clear', { absPath: target.absPath }).catch(() => {});
          forceCloseEditorTab(projectId, pane, key);
        },
      });
      return;
    }
    forceCloseEditorTab(projectId, pane, key);
  };

  const batchCloseEditorTabs = (
    projectId: string,
    pane: PaneId,
    mode: 'others' | 'right' | 'saved' | 'all',
    anchorKey: string,
  ) => {
    updateProjectRuntime(projectId, (cur) => {
      const list = pane === 'secondary' ? cur.splitTabs : cur.tabs;
      const anchorIdx = list.findIndex((x) => x.key === anchorKey);
      const shouldClose = (tab: OpenEditorTab, idx: number) => {
        if (tab.pinned) return false;
        if (mode === 'others') return tab.key !== anchorKey;
        if (mode === 'right') return anchorIdx >= 0 && idx > anchorIdx;
        if (mode === 'saved') return !tab.dirty;
        return true;
      };
      const removed = list.filter((tab, idx) => shouldClose(tab, idx));
      if (removed.length === 0) return cur;
      const stack = (closedTabsRef.current[projectId] ||= []);
      for (const r of removed) {
        revokeTabObjectUrl(r);
        if (r.kind !== 'external-file') stack.push(r);
      }
      if (stack.length > 20) stack.splice(0, stack.length - 20);
      const nextTabs = list.filter((tab, idx) => !shouldClose(tab, idx));
      if (pane === 'secondary') {
        const nextActive = nextTabs.some((x) => x.key === cur.splitActiveTabKey)
          ? cur.splitActiveTabKey
          : (nextTabs[nextTabs.length - 1]?.key ?? null);
        return {
          ...cur,
          splitTabs: nextTabs,
          splitActiveTabKey: nextActive,
          focusedPane: nextTabs.length === 0 ? 'primary' : cur.focusedPane,
        };
      }
      const nextActive = nextTabs.some((x) => x.key === cur.activeTabKey)
        ? cur.activeTabKey
        : (nextTabs[nextTabs.length - 1]?.key ?? null);
      return { ...cur, tabs: nextTabs, activeTabKey: nextActive };
    });
  };

  const promoteEditorTab = (projectId: string, pane: PaneId, key: string) => {
    updateProjectRuntime(projectId, (cur) =>
      pane === 'secondary'
        ? { ...cur, splitTabs: cur.splitTabs.map((x) => (x.key === key ? { ...x, preview: false } : x)) }
        : { ...cur, tabs: cur.tabs.map((x) => (x.key === key ? { ...x, preview: false } : x)) },
    );
  };

  const reorderEditorTabs = (projectId: string, pane: PaneId, fromKey: string, toKey: string) => {
    updateProjectRuntime(projectId, (cur) => {
      const reorder = (list: OpenEditorTab[]) => {
        const fi = list.findIndex((x) => x.key === fromKey);
        const ti = list.findIndex((x) => x.key === toKey);
        if (fi === -1 || ti === -1 || fi === ti) return list;
        const next = [...list];
        const [moved] = next.splice(fi, 1);
        next.splice(ti, 0, moved);
        return next;
      };
      return pane === 'secondary'
        ? { ...cur, splitTabs: reorder(cur.splitTabs) }
        : { ...cur, tabs: reorder(cur.tabs) };
    });
  };

  const togglePinEditorTab = (projectId: string, pane: PaneId, key: string) => {
    updateProjectRuntime(projectId, (cur) => {
      const toggle = (list: OpenEditorTab[]) => {
        const updated = list.map((x) =>
          x.key === key ? { ...x, pinned: !x.pinned, preview: !x.pinned ? false : x.preview } : x,
        );
        return [...updated.filter((x) => x.pinned), ...updated.filter((x) => !x.pinned)];
      };
      return pane === 'secondary'
        ? { ...cur, splitTabs: toggle(cur.splitTabs) }
        : { ...cur, tabs: toggle(cur.tabs) };
    });
  };

  const pushNavHistory = (entry: {
    projectId: string;
    absPath: string;
    line: number;
    repoPath?: string;
    repoColor?: string;
  }) => {
    const arr = navHistoryRef.current;
    const cur = navIdxRef.current >= 0 ? arr[navIdxRef.current] : null;
    if (cur && cur.absPath === entry.absPath && Math.abs(cur.line - entry.line) <= 2) return;
    if (navIdxRef.current < arr.length - 1) arr.splice(navIdxRef.current + 1);
    arr.push(entry);
    if (arr.length > 60) arr.shift();
    navIdxRef.current = arr.length - 1;
  };

  const navigateHistory = (delta: -1 | 1) => {
    const nextIdx = navIdxRef.current + delta;
    if (nextIdx < 0 || nextIdx >= navHistoryRef.current.length) return;
    navIdxRef.current = nextIdx;
    const item = navHistoryRef.current[nextIdx];
    if (!item) return;
    openEditorTab(item.projectId, makeFileTab(item.absPath, item.repoPath, item.repoColor, item.line));
  };

  const computePeekAnchor = (anchor?: { x: number; y: number }): { x: number; y: number } => {
    const vw = window.innerWidth || 960;
    const vh = window.innerHeight || 720;
    const popW = Math.min(440, vw - 20);
    const popH = 390;
    const rawX = anchor ? anchor.x + 8 : Math.round((vw - popW) / 2);
    const rawY = anchor ? anchor.y + 12 : Math.round(vh * 0.22);
    const x = Math.max(10, Math.min(rawX, vw - popW - 10));
    const y = rawY + popH > vh - 12 ? Math.max(36, (anchor ? anchor.y : rawY) - popH - 10) : Math.max(36, rawY);
    return { x, y };
  };

  const handleGotoDefinition = async (
    absPath: string,
    line: number,
    col: number,
    repoPath?: string,
    repoColor?: string,
    anchor?: { x: number; y: number },
  ) => {
    if (!activeProject) return;
    pushNavHistory({ projectId: activeProject.id, absPath, line, repoPath, repoColor });
    try {
      const res = await bridge.callTool<import('@shared/types').DefinitionResult>('agy_fs_goto_definition', {
        absPath,
        line,
        col,
        repoPath,
        projectId: activeProject.id,
      });
      const locs = res.locations || [];
      const mode: 'definition' | 'references' = res.mode === 'references' ? 'references' : 'definition';
      if (locs.length === 0) {
        showToast(
          mode === 'references'
            ? (res.symbol ? `未找到 "${res.symbol}" 的其他引用` : '未找到引用')
            : (res.symbol ? `未找到 "${res.symbol}" 的定义` : '当前光标处未解析到可跳转定义'),
          'info',
        );
        return;
      }
      if (mode === 'definition' && locs.length === 1) {
        const target = locs[0];
        const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(target.absPath, r.repo.path))?.repo;
        pushNavHistory({
          projectId: activeProject.id,
          absPath: target.absPath,
          line: target.line,
          repoPath: matchedRepo?.path ?? repoPath,
          repoColor: matchedRepo?.color ?? repoColor,
        });
        handleOpenFile(target.absPath, matchedRepo?.path ?? repoPath, matchedRepo?.color ?? repoColor, target.line, undefined, undefined, undefined, target.col);
        return;
      }
      const pos = computePeekAnchor(anchor);
      setDefPicker({ symbol: res.symbol, mode, x: pos.x, y: pos.y, selectedIdx: 0, locations: locs });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

    const handleFindReferences = async (
    absPath: string,
    line: number,
    col: number,
    word: string,
    repoPath?: string,
    anchor?: { x: number; y: number },
  ) => {
    if (!activeProject) return;
    try {
      const res = await bridge.callTool<import('@shared/types').DefinitionResult>('agy_fs_find_references', {
        absPath,
        line,
        col,
        repoPath,
        projectId: activeProject.id,
      });
      const locs = res.locations || [];
      if (locs.length === 0) {
        showToast(word ? `未找到 "${word}" 的引用` : '未找到引用', 'info');
        return;
      }
      const pos = computePeekAnchor(anchor);
      setDefPicker({
        symbol: res.symbol || word,
        mode: 'references',
        x: pos.x,
        y: pos.y,
        selectedIdx: 0,
        locations: locs,
      });
    } catch {
      if (word.trim()) {
        setSidebarCollapsed(false);
        updateProjectRuntime(activeProject.id, (cur) => ({
          ...cur,
          activity: 'search',
          queryPreset: { query: word.trim(), nonce: Date.now() },
        }));
      }
    }
  };

  // Commit Ctrl+Tab MRU switcher when Control key is released
  useEffect(() => {
    if (!mruSwitcher?.open) return;
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control') {
        const cur = mruSwitcherRef.current;
        setMruSwitcher(null);
        if (cur && activeProject) {
          const picked = cur.items[cur.selectedIdx];
          if (picked) {
            updateProjectRuntime(activeProject.id, (rt) =>
              cur.pane === 'secondary'
                ? { ...rt, splitActiveTabKey: picked.key }
                : { ...rt, activeTabKey: picked.key },
            );
          }
        }
      }
    };
    const onBlur = () => setMruSwitcher(null);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [mruSwitcher?.open, activeProject?.id]);

  const handleGotoLspTarget = async (
    kind: 'implementation' | 'typeDefinition',
    absPath: string,
    line: number,
    col: number,
    repoPath?: string,
    repoColor?: string,
    anchor?: { x: number; y: number },
  ) => {
    if (!activeProject) return;
    const tool = kind === 'implementation' ? 'agy_lsp_goto_implementation' : 'agy_lsp_goto_type_definition';
    try {
      const res = await bridge.callTool<import('@shared/types').DefinitionResult>(tool, {
        absPath,
        line,
        col,
        workspaceRoot: repoPath,
      });
      const locs = res.locations || [];
      if (locs.length === 0) {
        showToast(kind === 'implementation' ? '未找到该符号的实现位置' : '未找到该符号的类型定义', 'info');
        return;
      }
      if (locs.length === 1) {
        const target = locs[0];
        const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(target.absPath, r.repo.path))?.repo;
        pushNavHistory({
          projectId: activeProject.id,
          absPath: target.absPath,
          line: target.line,
          repoPath: matchedRepo?.path ?? repoPath,
          repoColor: matchedRepo?.color ?? repoColor,
        });
        handleOpenFile(target.absPath, matchedRepo?.path ?? repoPath, matchedRepo?.color ?? repoColor, target.line, undefined, undefined, false, target.col);
        return;
      }
      const pos = computePeekAnchor(anchor);
      setDefPicker({ mode: kind, x: pos.x, y: pos.y, selectedIdx: 0, locations: locs });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  openAiFileRef.current = async (
    absPath: string,
    workspacePaths?: string[],
    preferDiff = false,
    activityTs?: number,
    preview = true,
  ) => {
    try {
      const res = await bridge.callTool<{
        absPath: string;
        rootPath: string | null;
        projectId?: string;
        isExternalTemp: boolean;
        addedProject?: boolean;
        state?: PersistedState;
      }>('agy_resolve_and_open_path', {
        absPath,
        workspacePaths,
        autoAddProject: true,
      });
      if (res.state) {
        setPersisted(res.state);
      }
      const targetProjectId = res.projectId || activeProject?.id;
      if (!targetProjectId) {
        showToast(`外部文件 ${absPath.split('/').pop()} 未关联项目`, 'info');
        return;
      }
      if (res.projectId && res.projectId !== activeProject?.id) {
        void bridge
          .callTool<{ state: PersistedState }>('agy_set_active_project', { projectId: res.projectId })
          .then((r) => {
            if (r.state) setPersisted(r.state);
          })
          .catch(() => {});
      }
      const snap = runtimeByProject[targetProjectId]?.snapshot;
      const matchedRepo = snap?.repos.find((r) => isPathInside(absPath, r.repo.path))?.repo;
      const fileName = absPath.split(/[\\/]/).pop() || absPath;
      const relPath =
        matchedRepo && isPathInside(absPath, matchedRepo.path)
          ? absPath.slice(matchedRepo.path.length).replace(/^[\\/]/, '')
          : absPath.split(/[\\/]/).slice(-2).join('/');
      if (preferDiff && matchedRepo) {
        const gitState = resolveAiFileGitState(absPath, snap);
        const diffMode: 'working' | 'staged' = gitState === 'staged' ? 'staged' : 'working';
        openEditorTab(targetProjectId, {
          key: `diff:${diffMode}:ai:${absPath}`,
          kind: 'diff',
          absPath,
          relPath,
          fileName,
          repoPath: matchedRepo.path,
          repoName: matchedRepo.name,
          repoColor: matchedRepo.color,
          diffMode,
          smartFallback: true,
          activityTs,
          preview,
        });
      } else {
        openEditorTab(targetProjectId, {
          key: `edit:${absPath}`,
          kind: 'edit',
          absPath,
          relPath,
          fileName,
          repoPath: matchedRepo?.path,
          repoName: matchedRepo?.name,
          repoColor: matchedRepo?.color,
          preview,
        });
      }
      if (res.addedProject) {
        void refreshProjectSnapshot(targetProjectId, true);
      }
    } catch {
      handleOpenFile(absPath, undefined, undefined, undefined, undefined, undefined, preview);
    }
  };

  const splitActiveTab = (projectId: string, fromPane: PaneId, direction: SplitDirection) => {
    updateProjectRuntime(projectId, (cur) => {
      if (fromPane === 'primary') {
        const tab = cur.tabs.find((x) => x.key === cur.activeTabKey);
        if (!tab) return cur;
        const exists = cur.splitTabs.some((x) => x.key === tab.key);
        return {
          ...cur,
          tabs: cur.tabs.map((x) => (x.key === tab.key ? { ...x, preview: false } : x)),
          splitDirection: direction,
          focusedPane: 'secondary',
          splitTabs: exists ? cur.splitTabs : [...cur.splitTabs, { ...tab, preview: false }],
          splitActiveTabKey: tab.key,
        };
      } else {
        const tab = cur.splitTabs.find((x) => x.key === cur.splitActiveTabKey);
        if (!tab) return cur;
        return {
          ...cur,
          splitDirection: direction,
          focusedPane: 'secondary',
        };
      }
    });
  };

  const setTabDirty = (projectId: string, pane: PaneId, key: string, dirty: boolean) => {
    updateProjectRuntime(projectId, (cur) =>
      pane === 'secondary'
        ? { ...cur, splitTabs: cur.splitTabs.map((x) => (x.key === key ? { ...x, dirty, preview: dirty ? false : x.preview } : x)) }
        : { ...cur, tabs: cur.tabs.map((x) => (x.key === key ? { ...x, dirty, preview: dirty ? false : x.preview } : x)) },
    );
  };

  const handleUpdateSettings = async (patch: Partial<EditorFeatureSettings>) => {
    const seq = ++settingsSeqRef.current;
    setPersisted((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } }));
    try {
      const res = await bridge.callTool<{ state: PersistedState }>('agy_update_settings', { patch });
      // Ignore stale responses from earlier rapid toggles so theme/locale never snaps back
      if (seq === settingsSeqRef.current && res.state) {
        setPersisted(res.state);
      }
    } catch {
      // keep optimistic UI
    }
  };

  // Safe macOS-style Circular Reveal Theme Switch (synchronous DOM theme sync + try/catch guard)
  const handleToggleThemeReveal = (e: MouseEvent) => {
    const nextTheme: 'dark' | 'light' = isDark ? 'light' : 'dark';
    const isLightSyntax = settings.syntaxTheme.toLowerCase().includes('light');
    const nextSyntax =
      nextTheme === 'light' && !isLightSyntax
        ? 'github-light-default'
        : nextTheme === 'dark' && isLightSyntax
          ? 'github-dark-default'
          : settings.syntaxTheme;

    const apply = () => {
      document.documentElement.setAttribute('data-theme', nextTheme);
      void handleUpdateSettings({ theme: nextTheme, syntaxTheme: nextSyntax });
    };

    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { finished?: Promise<unknown> };
    };
    if (typeof doc.startViewTransition === 'function') {
      try {
        const x = e.clientX || window.innerWidth - 60;
        const y = e.clientY || 18;
        const r = Math.hypot(
          Math.max(x, window.innerWidth - x),
          Math.max(y, window.innerHeight - y),
        );
        document.documentElement.style.setProperty('--reveal-x', `${x}px`);
        document.documentElement.style.setProperty('--reveal-y', `${y}px`);
        document.documentElement.style.setProperty('--reveal-r', `${Math.ceil(r)}px`);
        const vt = doc.startViewTransition(apply);
        vt?.finished?.catch(() => {});
      } catch {
        apply();
      }
    } else {
      apply();
    }
  };

  const handlePickNativeFolder = async (mode: 'new-project' | 'append-root') => {
    setBusyAdd(true);
    try {
      const picked = await bridge.callTool<{ path: string | null; cancelled?: boolean; error?: string }>(
        'agy_pick_folder',
        { prompt: mode === 'append-root' ? t(locale, 'addFolderToProject') : t(locale, 'pickFolder') },
      );
      if (picked.error) {
        showToast(picked.error, 'error');
        return;
      }
      if (!picked.path) return;
      await submitFolderPath(picked.path, mode);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAdd(false);
    }
  };

  const submitFolderPath = async (dirPath: string, mode: 'new-project' | 'append-root') => {
    setBusyAdd(true);
    try {
      if (mode === 'append-root' && activeProject) {
        const res = await bridge.callTool<{ state: PersistedState }>('agy_append_root', {
          projectId: activeProject.id,
          dirPath,
        });
        if (res.state) {
          setPersisted(res.state);
          await refreshProjectSnapshot(activeProject.id, true);
        }
      } else {
        const res = await bridge.callTool<{ project: ProjectTabConfig; state: PersistedState }>(
          'agy_add_project',
          { dirPath },
        );
        if (res.state) {
          setPersisted(res.state);
          if (res.project) await refreshProjectSnapshot(res.project.id, true);
        }
      }
      setAddModalOpen(false);
      setPathInput('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyAdd(false);
    }
  };

  const handleAttachProjectContext = async (project: ProjectTabConfig) => {
    try {
      let snap = runtimeByProject[project.id]?.snapshot;
      if (!snap) {
        const res = await bridge.callTool<{ snapshot: ProjectSnapshot }>('agy_project_snapshot', {
          projectId: project.id,
        });
        snap = res.snapshot;
      }
      const lines = [
        `Referenced Project: ${project.name}`,
        `Roots: ${project.roots.join(', ')}`,
      ];
      if (snap && snap.repos.length > 0) {
        lines.push('Git Repositories:');
        for (const r of snap.repos) {
          const changed = [...r.conflicts, ...r.staged, ...r.changes]
            .slice(0, 20)
            .map((f) => `  - [${f.conflicted ? 'U' : f.staged ? f.indexStatus : f.worktreeStatus}] ${f.relPath}`);
          lines.push(`- ${r.repo.name} (${r.repo.path}) on branch "${r.repo.branch}" (${changed.length} changed)`);
          lines.push(...changed);
        }
      }
      const status = await bridge.attachContextPill(`[项目] ${project.name}`, lines.join('\n'));
      const projectLinks = project.roots.map((r) => `@${r}`).join(' ');
      if (bridge.getMode() === 'sidecar' && projectLinks) {
        await copyToClipboard(projectLinks);
      }
      showToast(
        bridge.getMode() === 'sidecar'
          ? `已复制项目链接，⌘V 粘贴到输入框：${project.name}`
          : status === 'attached'
            ? `${t(locale, 'attachedPill')}: ${project.name}`
            : t(locale, 'copiedFallback'),
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleAttachPath = async (absPath: string, isDir: boolean, label: string) => {
    const cleanLabel = label || absPath.split(/[\\/]/).pop() || absPath;
    const pillLabel = `${isDir ? '[目录] ' : ''}${cleanLabel}`;
    const text = isDir
      ? `Referenced Directory: ${absPath}\nPlease inspect files inside this directory as needed.`
      : `Referenced File: ${absPath}`;
    const status = await bridge.attachContextPill(pillLabel, text, {
      uri: toFileUri(absPath),
      selection: cleanLabel,
      pageTitle: cleanLabel,
    });
    if (status === 'attached') {
      showToast(
        bridge.getMode() === 'sidecar'
          ? `已复制链接，⌘V 粘贴到输入框：${cleanLabel}`
          : `已挂入 Antigravity 输入框：${cleanLabel}`,
        'success',
      );
    } else if (status === 'attached-global') {
      showToast(`已复制链接，⌘V 粘贴到输入框：${cleanLabel}`, 'info');
    } else {
      showToast(t(locale, 'copiedFallback'), 'success');
    }
  };

  const handleAttachEntriesToChat = async (entries: CrossDragEntry[]) => {
    const valid = entries.filter((e) => e && e.absPath);
    if (valid.length === 0) return;
    let attachedCount = 0;
    let globalCount = 0;
    const allLinks: string[] = [];
    for (const entry of valid) {
      const name = entry.label || entry.absPath.split(/[\\/]/).pop() || entry.absPath;
      const lineRef =
        typeof entry.line === 'number' && entry.line > 0 ? `#L${Math.floor(entry.line)}` : '';
      allLinks.push(`@${entry.absPath}${lineRef}`);
      const pillLabel = `${entry.isDir ? '[目录] ' : ''}${name}${lineRef}`;
      const text = entry.isDir
        ? `Referenced Directory: ${entry.absPath}`
        : `Referenced File: ${entry.absPath}${lineRef}`;
      const st = await bridge.attachContextPill(pillLabel, text, {
        uri: toFileUri(entry.absPath),
        selection: `${name}${lineRef}`,
        pageTitle: name,
      });
      if (st === 'attached') attachedCount++;
      else if (st === 'attached-global') globalCount++;
    }
    if (bridge.getMode() === 'sidecar' && allLinks.length > 0) {
      await copyToClipboard(allLinks.join(' '));
    }
    const firstName = valid[0].label || valid[0].absPath.split(/[\\/]/).pop() || valid[0].absPath;
    if (attachedCount > 0) {
      showToast(
        bridge.getMode() === 'sidecar'
          ? valid.length === 1
            ? `已复制链接，⌘V 粘贴到输入框：${firstName}`
            : `已复制 ${valid.length} 个链接，⌘V 粘贴到输入框`
          : valid.length === 1
            ? `已挂入 Antigravity 对话：${firstName}`
            : `已挂入 ${valid.length} 个文件到 Antigravity 对话`,
        'success',
      );
    } else if (globalCount > 0) {
      showToast(
        valid.length === 1
          ? `已复制链接，⌘V 粘贴到输入框：${firstName}`
          : `已复制 ${valid.length} 个链接，⌘V 粘贴到输入框`,
        'info',
      );
    } else {
      showToast(t(locale, 'copiedFallback'), 'info');
    }
  };
  attachEntriesRef.current = handleAttachEntriesToChat;

  useEffect(() => {
    const unsub = subscribeCrossDrag((entries) => {
      setActiveCrossDrag(entries);
      if (entries.length > 0) {
        internalDropConsumedRef.current = false;
      } else {
        setChatDockOver(false);
      }
    });
    const onWindowDrop = () => {
      internalDropConsumedRef.current = true;
    };
    const onWindowDragEnd = (e: DragEvent) => {
      const entries = getActiveCrossDragEntries();
      const shouldAttachByLeftEdge =
        entries.length > 0 && !internalDropConsumedRef.current && isLeftEdgeDropOut(e);
      clearCrossDragSession();
      setChatDockOver(false);
      if (shouldAttachByLeftEdge) {
        void attachEntriesRef.current(entries);
      }
    };
    window.addEventListener('drop', onWindowDrop, true);
    window.addEventListener('dragend', onWindowDragEnd, true);
    return () => {
      unsub();
      window.removeEventListener('drop', onWindowDrop, true);
      window.removeEventListener('dragend', onWindowDragEnd, true);
    };
  }, []);

  const projectBadges: Record<string, ProjectBadgeInfo> = {};
  for (const p of persisted.projects) {
    const rt = runtimeByProject[p.id];
    const snap = rt?.snapshot;
    let changes = 0;
    let conflicts = 0;
    if (snap) {
      for (const r of snap.repos) {
        changes += r.staged.length + r.changes.length;
        conflicts += r.conflicts.length;
      }
    }
    projectBadges[p.id] = {
      changes,
      conflicts,
      unsaved: Boolean(rt?.tabs.some((tab) => tab.dirty) || rt?.splitTabs.some((tab) => tab.dirty)),
    };
  }

  const activeBadge = activeProject ? projectBadges[activeProject.id] : undefined;
  const primaryActiveTab = currentRuntime.tabs.find((x) => x.key === currentRuntime.activeTabKey) ?? null;
  const secondaryActiveTab =
    currentRuntime.splitTabs.find((x) => x.key === currentRuntime.splitActiveTabKey) ?? null;
  const focusedTab =
    currentRuntime.focusedPane === 'secondary' && secondaryActiveTab ? secondaryActiveTab : primaryActiveTab;
  focusedTabDirtyRef.current = Boolean(focusedTab?.dirty);

  const activeRepoInfo = (() => {
    const snap = currentRuntime.snapshot;
    if (!snap || snap.repos.length === 0) return undefined;
    if (focusedTab?.repoPath) {
      return snap.repos.find((r) => r.repo.path === focusedTab.repoPath)?.repo ?? snap.repos[0].repo;
    }
    return snap.repos[0].repo;
  })();

  const makeFileTab = (
    absPath: string,
    repoPath?: string,
    repoColor?: string,
    jumpLine?: number,
    preview?: boolean,
    jumpCol?: number,
  ): OpenEditorTab => {
    const repo = currentRuntime.snapshot?.repos.find((r) => r.repo.path === repoPath)?.repo;
    const relPath =
      repoPath && isPathInside(absPath, repoPath)
        ? absPath.slice(repoPath.length).replace(/^[\\/]/, '')
        : absPath.split(/[\\/]/).slice(-2).join('/');
    const fileName = absPath.split(/[\\/]/).pop() || absPath;
    return {
      key: `edit:${absPath}`,
      kind: 'edit',
      absPath,
      relPath,
      fileName,
      repoPath,
      repoName: repo?.name,
      repoColor: repoColor || repo?.color,
      preview,
      jumpLine,
      jumpCol,
    };
  };

  const handleOpenFile = (
    absPath: string,
    repoPath?: string,
    repoColor?: string,
    jumpLine?: number,
    targetPane?: PaneId,
    direction?: SplitDirection,
    preview?: boolean,
    jumpCol?: number,
    preserveSearchHighlight?: boolean,
  ) => {
    if (!activeProject) return;
    if (!preserveSearchHighlight) setSearchHighlight(null);
    openEditorTab(
      activeProject.id,
      makeFileTab(absPath, repoPath, repoColor, jumpLine, preview, jumpCol),
      targetPane,
      direction,
    );
  };

  const handleCompareTwoFiles = (leftAbsPath: string, rightAbsPath: string) => {
    if (!activeProject) return;
    const leftName = leftAbsPath.split(/[\\/]/).pop() || leftAbsPath;
    const rightName = rightAbsPath.split(/[\\/]/).pop() || rightAbsPath;
    openEditorTab(activeProject.id, {
      key: `diff:files:${leftAbsPath}:${rightAbsPath}`,
      kind: 'diff',
      absPath: rightAbsPath,
      relPath: `${leftName} ↔ ${rightName}`,
      fileName: `${leftName} ↔ ${rightName}`,
      diffMode: 'branch',
      compareLeftPath: leftAbsPath,
    });
  };

  const handleOpenDiff = (
    file: GitChangedFile,
    diffMode: 'working' | 'staged' | 'branch',
    compareRef?: string,
    opts?: { preview?: boolean },
  ) => {
    if (!activeProject) return;
    const fileName = file.relPath.split('/').pop() || file.relPath;
    openEditorTab(activeProject.id, {
      key: `diff:${diffMode}:${compareRef || ''}:${file.absPath}`,
      kind: 'diff',
      absPath: file.absPath,
      relPath: file.relPath,
      fileName,
      repoPath: file.repoPath,
      repoName: file.repoName,
      repoColor: file.repoColor,
      diffMode,
      compareRef,
      preview: opts?.preview,
    });
  };

  const openMultiBufferTab = (mode: MultiBufferMode = 'working') => {
    if (!activeProject) return;
    openEditorTab(activeProject.id, {
      key: 'multibuffer:waterfall',
      kind: 'multibuffer',
      absPath: `multibuffer://${activeProject.id}`,
      relPath: '瀑布流 Diff',
      fileName: '瀑布流 Diff',
      multiBufferMode: mode,
      preview: false,
    });
  };

  const handleFindInFolder = (includePath: string) => {
    if (!activeProject) return;
    setSidebarCollapsed(false);
    updateProjectRuntime(activeProject.id, (cur) => ({
      ...cur,
      activity: 'search',
      folderScopePreset: { includePath, nonce: Date.now() },
    }));
  };

  const createTerminalPane = async (cwd?: string): Promise<TerminalPaneState | null> => {
    try {
      const targetCwd = cwd || activeProject?.roots[0];
      const res = await bridge.callTool<{ session: Partial<TerminalSessionInfo> }>('agy_term_create', {
        cwd: targetCwd,
        cols: 100,
        rows: 22,
      });
      const s = res.session;
      if (!s || !s.id) {
        throw new Error('后端未返回有效的终端会话 ID');
      }
      const resolvedCwd = s.cwd || targetCwd || '';
      return {
        sessionId: s.id,
        title: s.title || resolvedCwd.split(/[\\/]/).pop() || 'Terminal',
        cwd: resolvedCwd,
        mode: s.mode === 'pty' ? 'pty' : 'pipe',
        shellName: s.shellName || 'zsh',
        processTitle: s.processTitle,
        fontFamily: s.fontFamily,
        running: typeof s.running === 'boolean' ? s.running : true,
        exitCode: s.exitCode ?? null,
        seq: typeof s.seq === 'number' ? s.seq : 0,
      };
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
      return null;
    }
  };

  const handleOpenTerminal = async (dirPath?: string) => {
    setTerminalOpen(true);
    setCreatingTerminal(true);
    try {
      const pane = await createTerminalPane(dirPath);
      if (!pane) return;
      const gid = `tgrp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setTerminalGroups((prev) => [...prev, { id: gid, panes: [pane], focusedSessionId: pane.sessionId }]);
      setActiveTermGroupId(gid);
    } finally {
      setCreatingTerminal(false);
    }
  };

  // v4.2 Hydrate persisted workbench UI preferences from server state once
  useEffect(() => {
    if (uiPrefsHydratedRef.current) return;
    const prefs = persisted.uiPrefs;
    if (!prefs || Object.keys(prefs).length === 0) return;
    uiPrefsHydratedRef.current = true;
    if (typeof prefs.sidebarWidth === 'number' && prefs.sidebarWidth >= 148 && prefs.sidebarWidth <= 460) {
      setSidebarWidth(prefs.sidebarWidth);
    }
    if (typeof prefs.terminalHeight === 'number' && prefs.terminalHeight >= 110 && prefs.terminalHeight <= 700) {
      setTerminalHeight(prefs.terminalHeight);
    }
    if (prefs.pinnedFilesByProject && typeof prefs.pinnedFilesByProject === 'object') {
      setPinnedFilesByProject(prefs.pinnedFilesByProject);
    }
    if (prefs.pinnedScriptsByProject && typeof prefs.pinnedScriptsByProject === 'object') {
      setPinnedScriptsByProject(prefs.pinnedScriptsByProject);
    }
  }, [persisted.uiPrefs]);

  // v4.2 Debounced server-side persistence of sidebarWidth / terminalHeight / pinned files & scripts
  useEffect(() => {
    if (!connected) return;
    const timer = window.setTimeout(() => {
      void bridge
        .callTool('agy_update_ui_prefs', {
          sidebarWidth: Math.round(sidebarWidth),
          terminalHeight: Math.round(terminalHeight),
          pinnedFilesByProject,
          pinnedScriptsByProject,
        })
        .catch(() => {});
    }, 800);
    return () => window.clearTimeout(timer);
  }, [connected, sidebarWidth, terminalHeight, pinnedFilesByProject, pinnedScriptsByProject]);

  // v4.2 Mouse side-buttons (Back=3 / Forward=4) for effortless cursor history navigation
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        navigateHistory(-1);
      } else if (e.button === 4) {
        e.preventDefault();
        navigateHistory(1);
      }
    };
    window.addEventListener('mouseup', onMouseUp);
    return () => window.removeEventListener('mouseup', onMouseUp);
  }, []);

  const handleOpenWebPreview = (url: string) => {
    if (!activeProject) return;
    const clean = url.trim();
    const portLabel = clean.replace(/^https?:\/\//i, '').slice(0, 26);
    openEditorTab(activeProject.id, {
      key: `web-preview:${clean}`,
      kind: 'web-preview',
      absPath: clean,
      relPath: clean,
      fileName: `预览 ${portLabel}`,
      previewUrl: clean,
    });
  };

  // v4.1 Clipboard Error Stack Auto-Detector on window focus
  useEffect(() => {
    if (!activeProject || typeof window === 'undefined' || !navigator.clipboard?.readText) return;
    let dismissTimer: number | null = null;
    const checkClipboard = () => {
      void navigator.clipboard
        .readText()
        .then((txt) => {
          if (!txt || txt === lastClipboardHintTextRef.current) return;
          const hit = extractClipboardErrorMatch(txt, activeProject.roots);
          if (!hit) return;
          lastClipboardHintTextRef.current = txt;
          setClipboardErrorHint(hit);
          if (dismissTimer) window.clearTimeout(dismissTimer);
          dismissTimer = window.setTimeout(() => setClipboardErrorHint(null), 7000);
        })
        .catch(() => {
          // Clipboard read permission denied or unsupported — silently ignore
        });
    };
    window.addEventListener('focus', checkClipboard);
    return () => {
      window.removeEventListener('focus', checkClipboard);
      if (dismissTimer) window.clearTimeout(dismissTimer);
    };
  }, [activeProject?.id]);

  const handleAskAiPrompt = async (prompt: string) => {
    const status = await bridge.sendMessageToAI(prompt, false);
    showToast(status === 'sent' ? '已发送给 AI 协助分析' : '已复制上下文到剪贴板', 'success');
  };

  const handleStartSessionHandoff = async () => {
    if (!activeProject) return;
    const repos = currentRuntime.snapshot?.repos || [];
    const branchLines = repos.map(
      (r) => `- ${r.repo.name} (${r.repo.branch}): ${r.staged.length} 暂存 / ${r.changes.length} 更改 / ${r.conflicts.length} 冲突`,
    );
    const changedFiles = repos.flatMap((r) =>
      [...r.staged, ...r.changes].slice(0, 12).map((f) => `- ${r.repo.name}/${f.relPath}`),
    );
    const errLines = Object.values(diagnosticsByFile)
      .flatMap((g) => g.diagnostics.filter((d) => d.severity === 'error').map((d) => `- ${g.relPath}:${d.line} ${d.message}`))
      .slice(0, 12);
    const focusLine =
      focusedTab && (focusedTab.kind === 'edit' || focusedTab.kind === 'diff')
        ? `${focusedTab.absPath}${focusedTab.kind === 'edit' ? `:${activeCursorLine}` : ' (Diff)'}`
        : '无';

    const sections = [
      `请在新对话中无缝接手当前 AGY Studio 工作区开发任务（无损交接摘要）：`,
      `### 项目与分支\n- 项目：${activeProject.name} (${activeProject.roots.join(', ')})\n${branchLines.join('\n') || '- 非 Git 目录'}`,
      `### 当前焦点\n- 活动文件：${focusLine}`,
      changedFiles.length > 0 ? `### 当前未提交改动 (${changedFiles.length})\n${changedFiles.join('\n')}` : '',
      errLines.length > 0 ? `### 当前类型/语法报错\n${errLines.join('\n')}` : '',
      terminalLatestError ? `### 终端最新报错\n${terminalLatestError.text.slice(0, 1200)}` : '',
      (persisted.protectedPaths?.length ?? 0) > 0
        ? `### 受保护路径（严禁修改）\n${persisted.protectedPaths!.map((p) => `- ${p}`).join('\n')}`
        : '',
      '请先基于以上现状确认上下文已就绪，并等待我继续指示下一步。',
    ].filter(Boolean);

    const status = await bridge.sendMessageToAI(sections.join('\n\n'), true);
    showToast(
      status === 'sent' ? '已生成交接摘要并在新对话开启续跑' : '已复制无损交接摘要到剪贴板',
      'success',
    );
  };

  // v5.0 Context Cart bidirectional sync from Sidecar host removals / bridge mutations
  useEffect(() => bridge.onContextPillsChange((pills) => setContextPills(pills)), []);
  useEffect(() => inlineCommentsStore.subscribe(() => setPendingReviewComments(inlineCommentsStore.getPending())), []);

  const toggleZenReview = () => {
    setZenReview((prev) => {
      const next = !prev;
      if (next) {
        zenPrevLayoutRef.current = { sidebarCollapsed, terminalOpen };
        setSidebarCollapsed(true);
        setTerminalOpen(false);
      } else {
        const saved = zenPrevLayoutRef.current;
        if (saved) {
          setSidebarCollapsed(saved.sidebarCollapsed);
          setTerminalOpen(saved.terminalOpen);
        }
        zenPrevLayoutRef.current = null;
      }
      return next;
    });
  };

  useEffect(() => {
    const onZenKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== 'z') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          Boolean(target.closest('.cm-editor, .xterm')))
      ) {
        return;
      }
      e.preventDefault();
      toggleZenReview();
    };
    window.addEventListener('keydown', onZenKey);
    return () => window.removeEventListener('keydown', onZenKey);
  }, [sidebarCollapsed, terminalOpen]);

  // v4.0 Active Focus Sync (400ms debounced sync to shared active-focus.json for get_agy_studio_context)
  useEffect(() => {
    if (!connected || !focusSyncEnabled) return;
    const timer = window.setTimeout(() => {
      const viewKind =
        !focusedTab
          ? 'empty'
          : focusedTab.kind === 'diff'
            ? 'diff'
            : focusedTab.kind === 'edit'
              ? 'edit'
              : 'preview';
      const attachedFiles = contextPills.map((p) => {
        const m = p.text.match(/Referenced (?:File|Directory):\s*(.+)/);
        const absPath = m ? m[1].trim() : undefined;
        return { label: p.label, ...(absPath ? { absPath } : {}), text: p.text };
      });
      void bridge
        .callTool('agy_sync_active_focus', {
          projectId: activeProject?.id ?? null,
          projectName: activeProject?.name,
          projectRoots: activeProject?.roots,
          activeFile:
            focusedTab && (focusedTab.kind === 'edit' || focusedTab.kind === 'diff')
              ? focusedTab.absPath
              : null,
          line: focusedTab?.kind === 'edit' ? activeCursorLine : undefined,
          selection: focusedTab?.kind === 'edit' ? activeSelection : null,
          viewKind,
          diffRelPath: focusedTab?.kind === 'diff' ? focusedTab.relPath : null,
          latestTerminalError: terminalLatestError?.text ?? null,
          attachedFiles,
          sidecarBridge: bridge.getSidecarBridgeDiagnostics(),
        })
        .catch(() => {});
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    connected,
    focusSyncEnabled,
    activeProject?.id,
    activeProject?.name,
    focusedTab?.key,
    activeCursorLine,
    activeSelection?.startLine,
    activeSelection?.endLine,
    activeSelection?.text,
    terminalLatestError?.text,
    contextPills,
  ]);

  // v4.0 Scope Lock watcher: alert immediately when AI modifies a protected file/dir
  useEffect(() => {
    const protectedList = persisted.protectedPaths ?? [];
    if (protectedList.length === 0 || aiItems.length === 0) return;
    const hit = aiItems.find(
      (it) =>
        it.action !== 'read' &&
        it.ts > lastProtectedAlertTsRef.current &&
        protectedList.some((p) => isPathInside(it.absPath, p)),
    );
    if (hit) {
      lastProtectedAlertTsRef.current = hit.ts;
      setProtectedAlert({
        absPath: hit.absPath,
        fileName: hit.absPath.split(/[\\/]/).pop() || hit.absPath,
        ts: hit.ts,
      });
    }
  }, [aiItems, persisted.protectedPaths]);

  // v4.0 Silent LSP health check 2s after AI stops editing
  useEffect(() => {
    if (!connected || !settings.lspEnabled) return;
    const edited = [...new Map(
      filterLastTurnAiItems(aiItems)
        .filter((it) => it.action !== 'read' && /\.(ts|tsx|js|jsx|vue|py)$/i.test(it.absPath))
        .map((it) => [it.absPath, it]),
    ).values()].slice(0, 8);
    if (edited.length === 0) {
      setAiLspErrors([]);
      return;
    }
    const key = edited.map((e) => `${e.absPath}:${e.ts}`).join('|');
    if (key === lastSilentCheckKeyRef.current) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      lastSilentCheckKeyRef.current = key;
      void Promise.all(
        edited.map(async (item) => {
          try {
            const res = await bridge.callTool<{ diagnostics?: EditorDiagnostic[] }>('agy_lsp_diagnostics', {
              absPath: item.absPath,
            });
            const errs = (res.diagnostics || []).filter((d) => d.severity === 'error');
            const fileName = item.absPath.split(/[\\/]/).pop() || item.absPath;
            return errs.map((d) => ({
              absPath: item.absPath,
              fileName,
              line: d.line,
              col: d.col || 1,
              message: d.message,
              source: d.source,
            }));
          } catch {
            return [] as AiLspCheckError[];
          }
        }),
      ).then((groups) => {
        if (!cancelled) {
          setAiLspErrors(groups.flat());
        }
      });
    }, 2000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connected, settings.lspEnabled, aiItems]);

  const handleRunScript = async (script: ProjectScriptItem) => {
    setBottomTab('terminal');
    setTerminalOpen(true);
    let targetPane: TerminalPaneState | null = null;
    for (const grp of terminalGroupsRef.current) {
      const matched = grp.panes.find((p) => p.running && p.cwd === script.cwd);
      if (matched) {
        targetPane = matched;
        setActiveTermGroupId(grp.id);
        setTerminalGroups((prev) =>
          prev.map((g) => (g.id === grp.id ? { ...g, focusedSessionId: matched.sessionId } : g)),
        );
        break;
      }
    }
    if (!targetPane) {
      setCreatingTerminal(true);
      try {
        const pane = await createTerminalPane(script.cwd);
        if (!pane) return;
        const gid = `tgrp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        setTerminalGroups((prev) => [...prev, { id: gid, panes: [pane], focusedSessionId: pane.sessionId }]);
        setActiveTermGroupId(gid);
        targetPane = pane;
      } finally {
        setCreatingTerminal(false);
      }
    }
    try {
      if (targetPane.mode === 'pty') {
        await bridge.callTool('agy_term_write', { sessionId: targetPane.sessionId, data: `${script.command}\r` });
      } else {
        await bridge.callTool('agy_term_exec', { sessionId: targetPane.sessionId, command: script.command });
      }
      showToast(`正在运行: ${script.name}`, 'info');
    } catch (err) {
      showToast(`启动脚本失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleSplitTerminal = async (groupId: string, cwd?: string) => {
    setTerminalOpen(true);
    setCreatingTerminal(true);
    try {
      const pane = await createTerminalPane(cwd);
      if (!pane) return;
      setTerminalGroups((prev) =>
        prev.map((g) =>
          g.id === groupId
            ? { ...g, panes: [...g.panes, pane], focusedSessionId: pane.sessionId }
            : g,
        ),
      );
      setActiveTermGroupId(groupId);
    } finally {
      setCreatingTerminal(false);
    }
  };

  const handleCloseTerminalPane = (groupId: string, sessionId: string) => {
    void bridge.callTool('agy_term_close', { sessionId }).catch(() => {});
    // Compute from functional state & update ref synchronously so multi-pane close loops never drop deletions (#6)
    let nextGroups: TerminalGroup[] = [];
    setTerminalGroups((prev) => {
      const next: TerminalGroup[] = [];
      for (const g of prev) {
        if (g.id !== groupId) {
          next.push(g);
          continue;
        }
        const rem = g.panes.filter((p) => p.sessionId !== sessionId);
        if (rem.length > 0) {
          next.push({
            ...g,
            panes: rem,
            focusedSessionId:
              g.focusedSessionId === sessionId ? rem[rem.length - 1].sessionId : g.focusedSessionId,
          });
        }
      }
      terminalGroupsRef.current = next;
      nextGroups = next;
      return next;
    });
    if (nextGroups.length === 0) {
      setTerminalOpen(false);
      setActiveTermGroupId(null);
    } else if (!nextGroups.some((g) => g.id === activeTermGroupId)) {
      setActiveTermGroupId(nextGroups[nextGroups.length - 1].id);
    }
  };

  const handleRestartTerminalPane = async (groupId: string, sessionId: string) => {
    const grp = terminalGroupsRef.current.find((g) => g.id === groupId);
    const oldPane = grp?.panes.find((p) => p.sessionId === sessionId);
    if (!oldPane) return;
    void bridge.callTool('agy_term_close', { sessionId }).catch(() => {});
    const fresh = await createTerminalPane(oldPane.cwd);
    if (!fresh) return;
    const freshWithTitle = oldPane.customTitle ? { ...fresh, customTitle: oldPane.customTitle } : fresh;
    setTerminalGroups((prev) =>
      prev.map((g) =>
        g.id === groupId
          ? {
              ...g,
              panes: g.panes.map((p) => (p.sessionId === sessionId ? freshWithTitle : p)),
              focusedSessionId: g.focusedSessionId === sessionId ? freshWithTitle.sessionId : g.focusedSessionId,
            }
          : g,
      ),
    );
  };

  const handleUpdateTerminalPane = (
    sessionId: string,
    updater: (prev: TerminalPaneState) => TerminalPaneState,
  ) => {
    setTerminalGroups((prev) =>
      prev.map((g) => ({
        ...g,
        panes: g.panes.map((p) => (p.sessionId === sessionId ? updater(p) : p)),
      })),
    );
  };

  const openBottomTab = (tab: BottomTab) => {
    const ui = uiStateRef.current;
    if (ui.terminalOpen && ui.bottomTab === tab) {
      setTerminalOpen(false);
      return;
    }
    setBottomTab(tab);
    setTerminalOpen(true);
    if (tab === 'terminal' && terminalGroupsRef.current.length === 0 && !creatingTerminal) {
      void handleOpenTerminal(activeProject?.roots[0]);
    }
  };

  const handleToggleTerminalPanel = async () => {
    const ui = uiStateRef.current;
    if (ui.terminalOpen) {
      setTerminalOpen(false);
      return;
    }
    setTerminalOpen(true);
    if (ui.bottomTab === 'terminal' && terminalGroupsRef.current.length === 0 && !creatingTerminal) {
      await handleOpenTerminal(activeProject?.roots[0]);
    }
  };

  const handleOpenExternalTerminal = async (dirPath?: string) => {
    try {
      const targetCwd = dirPath || activeProject?.roots[0];
      const res = await bridge.callTool<{ ok: boolean; appName?: string; error?: string }>('agy_term_open_external', {
        cwd: targetCwd,
      });
      if (!res.ok) throw new Error(res.error || '无法打开外部终端');
      const folderName = (targetCwd || '').split(/[\\/]/).pop() || 'Terminal';
      const appLabel = res.appName || '系统终端';
      showToast(`已在 ${appLabel} 中打开: ${folderName}`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const startTerminalResize = (e: MouseEvent) => {
    e.preventDefault();
    cleanupResizeRef.current?.();
    const startY = e.clientY;
    const startH = terminalHeight;
    const onMove = (ev: MouseEvent) => {
      const maxH = Math.max(220, Math.floor(window.innerHeight * 0.65));
      setTerminalHeight(Math.max(120, Math.min(maxH, startH - (ev.clientY - startY))));
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      if (cleanupResizeRef.current === cleanup) cleanupResizeRef.current = null;
    };
    cleanupResizeRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const handleEntryDeleted = (deletedPath: string, isDir: boolean) => {
    if (!activeProject) return;
    const matchesDeleted = (targetPath: string) =>
      targetPath === deletedPath ||
      (isDir && (targetPath.startsWith(`${deletedPath}/`) || targetPath.startsWith(`${deletedPath}\\`)));

    updateProjectRuntime(activeProject.id, (cur) => {
      const nextPrimary = cur.tabs.filter((tab) => !matchesDeleted(tab.absPath));
      const nextSecondary = cur.splitTabs.filter((tab) => !matchesDeleted(tab.absPath));
      const nextActive =
        cur.activeTabKey && nextPrimary.some((tab) => tab.key === cur.activeTabKey)
          ? cur.activeTabKey
          : (nextPrimary[0]?.key ?? null);
      const nextSplitActive =
        cur.splitActiveTabKey && nextSecondary.some((tab) => tab.key === cur.splitActiveTabKey)
          ? cur.splitActiveTabKey
          : (nextSecondary[0]?.key ?? null);

      if (nextPrimary.length === 0 && nextSecondary.length > 0) {
        return {
          ...cur,
          tabs: nextSecondary,
          activeTabKey: nextSplitActive,
          splitTabs: [],
          splitActiveTabKey: null,
          focusedPane: 'primary',
        };
      }
      return {
        ...cur,
        tabs: nextPrimary,
        activeTabKey: nextActive,
        splitTabs: nextSecondary,
        splitActiveTabKey: nextSplitActive,
        focusedPane: nextSecondary.length === 0 ? 'primary' : cur.focusedPane,
      };
    });
  };

  const handleEntryRenamed = (oldPath: string, newPath: string, isDir: boolean) => {
    if (!activeProject) return;
    if (!isDir) {
      void bridge.callTool('agy_draft_clear', { absPath: oldPath }).catch(() => {});
    }
    const rewriteTab = (tab: OpenEditorTab): OpenEditorTab => {
      let nextAbs: string | null = null;
      if (tab.absPath === oldPath) {
        nextAbs = newPath;
      } else if (isDir && (tab.absPath.startsWith(`${oldPath}/`) || tab.absPath.startsWith(`${oldPath}\\`))) {
        nextAbs = newPath + tab.absPath.slice(oldPath.length);
        void bridge.callTool('agy_draft_clear', { absPath: tab.absPath }).catch(() => {});
      }
      if (!nextAbs) return tab;
      const nextFileName = nextAbs.split(/[\\/]/).pop() || nextAbs;
      const nextRelPath =
        tab.repoPath && isPathInside(nextAbs, tab.repoPath)
          ? nextAbs.slice(tab.repoPath.length).replace(/^[\\/]/, '')
          : nextAbs.split(/[\\/]/).slice(-2).join('/');
      const nextKey =
        tab.kind === 'diff'
          ? `diff:${tab.diffMode || 'working'}:${tab.compareRef || ''}:${nextAbs}`
          : `edit:${nextAbs}`;
      return {
        ...tab,
        key: nextKey,
        absPath: nextAbs,
        relPath: nextRelPath,
        fileName: nextFileName,
      };
    };

    updateProjectRuntime(activeProject.id, (cur) => {
      const keyMap = new Map<string, string>();
      const nextTabs = cur.tabs.map((tab) => {
        const updated = rewriteTab(tab);
        if (updated.key !== tab.key) keyMap.set(tab.key, updated.key);
        return updated;
      });
      const nextSplitTabs = cur.splitTabs.map((tab) => {
        const updated = rewriteTab(tab);
        if (updated.key !== tab.key) keyMap.set(tab.key, updated.key);
        return updated;
      });
      return {
        ...cur,
        tabs: nextTabs,
        activeTabKey: cur.activeTabKey ? (keyMap.get(cur.activeTabKey) ?? cur.activeTabKey) : null,
        splitTabs: nextSplitTabs,
        splitActiveTabKey: cur.splitActiveTabKey
          ? (keyMap.get(cur.splitActiveTabKey) ?? cur.splitActiveTabKey)
          : null,
      };
    });
  };

  // Drag-and-drop custom horizontal/vertical split handler on editor stage (CAPTURE phase to block CodeMirror text insertion!)
  const handleEditorDragOverCapture = (e: DragEvent) => {
    const isInternal = isInternalDragActive() || Boolean(e.dataTransfer?.types.includes(AGY_DRAG_MIME));
    if (!isInternal) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ry = (e.clientY - rect.top) / Math.max(1, rect.height);

    let zone: DropZone = 'center';
    if (rx < 0.22) zone = 'left';
    else if (rx > 0.78) zone = 'right';
    else if (ry < 0.22) zone = 'top';
    else if (ry > 0.78) zone = 'bottom';
    setDropZone(zone);
  };

  const handleEditorDropCapture = (e: DragEvent) => {
    const isInternal = isInternalDragActive() || Boolean(e.dataTransfer?.types.includes(AGY_DRAG_MIME));
    if (!isInternal) return;
    e.preventDefault();
    e.stopPropagation();
    setInternalDragActive(false);
    const zone = dropZone;
    setDropZone(null);
    if (!activeProject) return;
    const raw = e.dataTransfer?.getData(AGY_DRAG_MIME);
    if (!raw) return;

    try {
      const data = JSON.parse(raw) as
        | { source: 'tree'; absPath: string; repoPath?: string; repoColor?: string }
        | { source: 'tab'; fromPane: PaneId; tab: OpenEditorTab }
        | { source: 'tree-dir' | 'project' };

      if (data.source !== 'tree' && data.source !== 'tab') return;

      const tab: OpenEditorTab =
        data.source === 'tab'
          ? { ...data.tab, preview: false }
          : makeFileTab(data.absPath, data.repoPath, data.repoColor);
      const isCopyMode = Boolean(e.altKey);
      const removeTabFromSource = (sourcePane: PaneId, tabKey: string) => {
        if (isCopyMode) return;
        updateProjectRuntime(activeProject.id, (cur) => {
          if (sourcePane === 'secondary') {
            const rem = cur.splitTabs.filter((x) => x.key !== tabKey);
            return {
              ...cur,
              splitTabs: rem,
              splitActiveTabKey: cur.splitActiveTabKey === tabKey ? (rem[rem.length - 1]?.key ?? null) : cur.splitActiveTabKey,
            };
          }
          const rem = cur.tabs.filter((x) => x.key !== tabKey);
          if (rem.length === 0) return cur;
          return {
            ...cur,
            tabs: rem,
            activeTabKey: cur.activeTabKey === tabKey ? (rem[rem.length - 1]?.key ?? null) : cur.activeTabKey,
          };
        });
      };

      if (zone === 'right') {
        openEditorTab(activeProject.id, tab, 'secondary', 'horizontal');
        if (data.source === 'tab' && data.fromPane === 'primary') removeTabFromSource('primary', tab.key);
      } else if (zone === 'bottom') {
        openEditorTab(activeProject.id, tab, 'secondary', 'vertical');
        if (data.source === 'tab' && data.fromPane === 'primary') removeTabFromSource('primary', tab.key);
      } else if (zone === 'left' || zone === 'top') {
        const nextDir: SplitDirection = zone === 'left' ? 'horizontal' : 'vertical';
        setRevealSignal((n) => n + 1);
        updateProjectRuntime(activeProject.id, (cur) => {
          // Preserve all existing primary & secondary tabs without dropping any (#5)
          const mergedSecondary: OpenEditorTab[] = [];
          const seen = new Set<string>(isCopyMode ? [] : [tab.key]);
          for (const item of [...cur.splitTabs, ...cur.tabs]) {
            if (!seen.has(item.key)) {
              seen.add(item.key);
              mergedSecondary.push(item);
            }
          }
          const candidateSecActive =
            cur.splitTabs.length > 0 ? cur.splitActiveTabKey : cur.activeTabKey;
          const nextSecActive =
            candidateSecActive && mergedSecondary.some((x) => x.key === candidateSecActive)
              ? candidateSecActive
              : (mergedSecondary[0]?.key ?? null);
          return {
            ...cur,
            splitDirection: nextDir,
            tabs: [tab],
            activeTabKey: tab.key,
            splitTabs: mergedSecondary,
            splitActiveTabKey: nextSecActive,
            focusedPane: 'primary',
          };
        });
      } else {
        const targetPane = currentRuntime.splitTabs.length > 0 ? currentRuntime.focusedPane : 'primary';
        openEditorTab(activeProject.id, tab, targetPane);
        if (data.source === 'tab' && data.fromPane !== targetPane) removeTabFromSource(data.fromPane, tab.key);
      }
    } catch {
      // ignore invalid drag payload
    }
  };

  // Drag sidebar right border
  const startSidebarResize = (e: MouseEvent) => {
    e.preventDefault();
    cleanupResizeRef.current?.();
    setDraggingSidebar(true);
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(Math.max(148, Math.min(420, startW + (ev.clientX - startX))));
    };
    const cleanup = () => {
      setDraggingSidebar(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      if (cleanupResizeRef.current === cleanup) cleanupResizeRef.current = null;
    };
    cleanupResizeRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  // Drag split-editor pane divider (supports both horizontal & vertical!)
  const startSplitResize = (e: MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    cleanupResizeRef.current?.();
    setDraggingSplit(true);
    const rect = container.getBoundingClientRect();
    const isVertical = currentRuntime.splitDirection === 'vertical';
    const onMove = (ev: MouseEvent) => {
      const ratio = isVertical
        ? (ev.clientY - rect.top) / Math.max(1, rect.height)
        : (ev.clientX - rect.left) / Math.max(1, rect.width);
      setSplitRatio(Math.max(0.2, Math.min(0.8, ratio)));
    };
    const cleanup = () => {
      setDraggingSplit(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      if (cleanupResizeRef.current === cleanup) cleanupResizeRef.current = null;
    };
    cleanupResizeRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const openFilePaths = [
    ...new Set([...currentRuntime.tabs, ...currentRuntime.splitTabs].map((tab) => tab.absPath)),
  ];

  const triggerReloadOpenEditors = () => setReloadNonce((n) => n + 1);

  const renderDropPreview = () => {
    if (!dropZone) return null;
    const map: Record<Exclude<DropZone, null>, { style: Record<string, string>; label: string }> = {
      left: { style: { top: '6px', bottom: '6px', left: '6px', width: '48%' }, label: '左侧横向分屏' },
      right: { style: { top: '6px', bottom: '6px', right: '6px', width: '48%' }, label: '右侧横向分屏' },
      top: { style: { left: '6px', right: '6px', top: '6px', height: '48%' }, label: '上方竖向分屏' },
      bottom: { style: { left: '6px', right: '6px', bottom: '6px', height: '48%' }, label: '下方竖向分屏' },
      center: { style: { inset: '8px' }, label: '在当前窗口打开' },
    };
    const cfg = map[dropZone];
    return (
      <div class="split-drop-overlay">
        <div class="split-drop-preview" style={cfg.style}>
          {cfg.label}
        </div>
      </div>
    );
  };

  const renderEditorPane = (pane: PaneId, tabs: OpenEditorTab[], activeTab: OpenEditorTab | null) => {
    if (!activeProject) return null;
    const isFocused = currentRuntime.focusedPane === pane;
    const hasSplit = currentRuntime.splitTabs.length > 0;
    const flexStyle = hasSplit
      ? { flex: pane === 'primary' ? `${splitRatio} 1 0%` : `${1 - splitRatio} 1 0%` }
      : undefined;

    return (
      <div
        class={`editor-pane-group ${pane} ${hasSplit && isFocused ? 'focused' : ''}`}
        style={flexStyle}
        onMouseDown={() => {
          if (currentRuntime.focusedPane !== pane) {
            setRevealSignal((n) => n + 1);
            updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, focusedPane: pane }));
          }
        }}
      >
        {tabs.length > 0 && (
          <EditorTabs
            locale={locale}
            pane={pane}
            tabs={tabs}
            activeKey={activeTab?.key ?? null}
            onSelect={(key) => {
              setRevealSignal((n) => n + 1);
              updateProjectRuntime(activeProject.id, (cur) =>
                pane === 'secondary'
                  ? { ...cur, splitActiveTabKey: key, focusedPane: 'secondary' }
                  : { ...cur, activeTabKey: key, focusedPane: 'primary' },
              );
            }}
            onClose={(key) => closeEditorTab(activeProject.id, pane, key)}
            onPromoteTab={(key) => promoteEditorTab(activeProject.id, pane, key)}
            onReorderTabs={(fromKey, toKey) => reorderEditorTabs(activeProject.id, pane, fromKey, toKey)}
            onCompareTabs={(leftAbs, rightAbs) => handleCompareTwoFiles(leftAbs, rightAbs)}
            onBatchClose={(mode, key) => batchCloseEditorTabs(activeProject.id, pane, mode, key)}
            onEmptyBarDoubleClick={() => {
              setQuickOpenPrefix('');
              setQuickOpenVisible(true);
            }}
            onTogglePin={(key) => togglePinEditorTab(activeProject.id, pane, key)}
            activeCursorLine={activeCursorLine}
            onToast={showToast}
            onReveal={() => {
              setSidebarCollapsed(false);
              updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'files' }));
              setRevealSignal((n) => n + 1);
            }}
            onSplitActive={(dir) => splitActiveTab(activeProject.id, pane, dir)}
            onClosePane={
              pane === 'secondary'
                ? () =>
                    updateProjectRuntime(activeProject.id, (cur) => ({
                      ...cur,
                      splitTabs: [],
                      splitActiveTabKey: null,
                      focusedPane: 'primary',
                    }))
                : undefined
            }
          />
        )}

        {!activeTab ? (
          <EmptyWorkspaceDashboard
            locale={locale}
            project={activeProject}
            snapshot={currentRuntime.snapshot}
            mruPaths={mruPathsByProjectRef.current[activeProject.id] || []}
            onOpenFile={(abs) => {
              const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
              handleOpenFile(abs, matchedRepo?.path, matchedRepo?.color, undefined, pane, undefined, false);
            }}
            onOpenDiff={(file, mode) => handleOpenDiff(file, mode)}
            onOpenQuickOpen={() => {
              setQuickOpenPrefix('');
              setQuickOpenVisible(true);
            }}
            onOpenSearch={() => {
              setSidebarCollapsed(false);
              updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'search' }));
            }}
            onOpenMultiBuffer={() => openMultiBufferTab('working')}
            onToggleTerminal={() => void handleToggleTerminalPanel()}
          />
        ) : activeTab.kind === 'web-preview' && activeTab.previewUrl ? (
          <ErrorBoundary name="本地实时网页预览">
            <WebPreviewTab
              locale={locale}
              url={activeTab.previewUrl}
              projectId={activeProject.id}
              onChangeUrl={(nextUrl) => {
                updateProjectRuntime(activeProject.id, (cur) => ({
                  ...cur,
                  tabs: cur.tabs.map((tb) =>
                    tb.key === activeTab.key
                      ? { ...tb, previewUrl: nextUrl, absPath: nextUrl, relPath: nextUrl, fileName: `预览 ${nextUrl.replace(/^https?:\/\//i, '').slice(0, 26)}` }
                      : tb,
                  ),
                }));
              }}
              onOpenFileAtLine={(abs, line) => {
                const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
                handleOpenFile(abs, matchedRepo?.path, matchedRepo?.color, line, 'primary', undefined, true);
              }}
              onSendPrompt={handleAskAiPrompt}
              onToast={showToast}
            />
          </ErrorBoundary>
        ) : activeTab.kind === 'external-file' && activeTab.externalFile ? (
          <ErrorBoundary name="文件预览器">
            <UniversalPreview
              key={`${pane}:${activeTab.key}`}
              externalFile={activeTab.externalFile}
              onCopyToProject={(name, bytes, text) => void handleCopyExternalToProject(name, bytes, text)}
              onDownload={handleDownloadPreviewFile}
            />
          </ErrorBoundary>
        ) : activeTab.kind === 'multibuffer' ? (
          <ErrorBoundary name="MultiBufferDiff">
            <MultiBufferDiff
              locale={locale}
              projectId={activeProject?.id ?? null}
              snapshot={currentRuntime.snapshot}
              aiItems={aiItems}
              initialMode={activeTab.multiBufferMode || 'working'}
              viewedPaths={viewedPaths}
              zenReview={zenReview}
              onToggleZenReview={toggleZenReview}
              onToggleViewed={(absPath) =>
                setViewedPaths((prev) => {
                  const next = new Set(prev);
                  if (next.has(absPath)) next.delete(absPath);
                  else next.add(absPath);
                  return next;
                })
              }
              onOpenDiff={(repoPath, relPath, diffMode, commitHash) => {
                const repo = currentRuntime.snapshot?.repos.find((r) => r.repo.path === repoPath)?.repo;
                const absPath = `${repoPath.replace(/[\\/]+$/, '')}/${relPath}`;
                if (commitHash && activeProject) {
                  const fileName = relPath.split('/').pop() || relPath;
                  openEditorTab(activeProject.id, {
                    key: `diff:commit:${commitHash}:${absPath}`,
                    kind: 'diff',
                    absPath,
                    relPath,
                    fileName,
                    repoPath,
                    repoName: repo?.name || repoPath.split('/').pop() || '',
                    repoColor: repo?.color || '#3b82f6',
                    diffMode: 'branch',
                    commitHash,
                  });
                  return;
                }
                handleOpenDiff(
                  {
                    repoPath,
                    repoName: repo?.name || repoPath.split('/').pop() || '',
                    repoColor: repo?.color || '#3b82f6',
                    relPath,
                    absPath,
                    indexStatus: ' ',
                    worktreeStatus: 'M',
                    staged: diffMode === 'staged',
                    unstaged: diffMode !== 'staged',
                    untracked: false,
                    conflicted: false,
                    mtimeMs: Date.now(),
                  },
                  diffMode,
                );
              }}
              onOpenFile={(abs, rp) => {
                const repo = rp
                  ? currentRuntime.snapshot?.repos.find((r) => r.repo.path === rp)?.repo
                  : currentRuntime.snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
                handleOpenFile(abs, repo?.path, repo?.color);
              }}
              onAskAi={(prompt) => {
                void bridge.sendMessageToAI(prompt, false).then((status) => {
                  showToast(status === 'sent' ? '已发送给 AI 审查' : t(locale, 'copiedFallback'), 'success');
                });
              }}
              onMutated={() => {
                if (activeProject) void refreshProjectSnapshot(activeProject.id, true);
                triggerReloadOpenEditors();
              }}
              onToast={showToast}
              onRequestConfirm={setConfirmRequest}
            />
          </ErrorBoundary>
        ) : activeTab.kind === 'search-result' && activeTab.searchResultData ? (
          <div class="search-result-tab">
            <div class="search-result-tab-header">
              <span>
                搜索结果：<strong>"{activeTab.searchResultData.query}"</strong>（{activeTab.searchResultData.matches.length} 条命中）
              </span>
              <button
                type="button"
                class="btn-secondary"
                onClick={async () => {
                  const data = activeTab.searchResultData!;
                  const text =
                    `# 搜索结果: "${data.query}" (${data.matches.length} 条命中)\n\n` +
                    data.matches.map((m) => `${m.relPath}:${m.line}:${m.column}: ${m.lineText}`).join('\n');
                  await copyToClipboard(text);
                  showToast('已复制全部搜索结果', 'success');
                }}
              >
                复制全部
              </button>
            </div>
            <div class="search-result-tab-body">
              {(() => {
                const groups = new Map<string, SearchMatch[]>();
                for (const m of activeTab.searchResultData.matches) {
                  const list = groups.get(m.absPath) ?? [];
                  list.push(m);
                  groups.set(m.absPath, list);
                }
                return Array.from(groups.entries()).map(([abs, list]) => (
                  <div key={abs} class="search-result-group">
                    <div class="search-result-group-header">
                      <span>{list[0].relPath}</span>
                      <span class="kbd">{list.length}</span>
                    </div>
                    {list.map((m, idx) => (
                      <button
                        key={`${m.line}:${m.column}:${idx}`}
                        type="button"
                        class="search-result-line"
                        onClick={() => {
                          const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(m.absPath, r.repo.path))?.repo;
                          handleOpenFile(m.absPath, matchedRepo?.path, matchedRepo?.color, m.line, undefined, undefined, false, m.column);
                        }}
                      >
                        <span class="search-result-ln">{m.line}:{m.column}</span>
                        <span class="search-result-code">{m.lineText}</span>
                      </button>
                    ))}
                  </div>
                ));
              })()}
            </div>
          </div>
        ) : activeTab.kind === 'edit' && isUniversalBinaryExt(activeTab.fileName) ? (
          <ErrorBoundary name="文件预览器">
            <UniversalPreview
              key={`${pane}:${activeTab.key}`}
              absPath={activeTab.absPath}
              onDownload={handleDownloadPreviewFile}
            />
          </ErrorBoundary>
        ) : activeTab.kind === 'edit' ? (
          <ErrorBoundary name="代码编辑器">
            <CodeEditor
              key={`${pane}:${activeTab.key}`}
              paneId={pane}
              locale={locale}
              absPath={activeTab.absPath}
              relPath={activeTab.relPath}
              repoPath={activeTab.repoPath}
              isAiEdited={aiItems.some((it) => it.absPath === activeTab.absPath && it.action !== 'read')}
              protectedPaths={persisted.protectedPaths ?? []}
              onActiveSelectionChange={(sel) => {
                if (isFocused) setActiveSelection(sel);
              }}
              jumpLine={activeTab.jumpLine}
              jumpCol={activeTab.jumpCol}
              reloadNonce={reloadNonce}
              saveAllNonce={saveAllNonce}
              editorAction={isFocused ? editorAction : null}
              searchHighlight={searchHighlight && searchHighlight.absPath === activeTab.absPath ? searchHighlight.spec : null}
              onClearSearchHighlight={() => setSearchHighlight(null)}
              lineEndingToggleNonce={lineEndingToggleNonce}
              isDark={isDark}
              settings={settings}
              onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
              onDirtyChange={(dirty) => setTabDirty(activeProject.id, pane, activeTab.key, dirty)}
              onCursorChange={(line, _col, lang) => {
                setActiveLang(lang);
                setActiveCursorLine(line);
              }}
              onLineEndingChange={(eol) => setLineEnding(eol)}
              onEditorConfigChange={setEditorConfigIndent}
              onOpenSiblingFile={(siblingAbs) =>
                handleOpenFile(siblingAbs, activeTab.repoPath, activeTab.repoColor, undefined, pane)
              }
              onSaved={() => void refreshProjectSnapshot(activeProject.id)}
              onCloseSelf={() => forceCloseEditorTab(activeProject.id, pane, activeTab.key)}
              onNavBack={() => navigateHistory(-1)}
              onNavForward={() => navigateHistory(1)}
              onGotoDefinition={(line, col, anchor) =>
                void handleGotoDefinition(activeTab.absPath, line, col, activeTab.repoPath, activeTab.repoColor, anchor)
              }
              onFindReferences={(line, col, word, anchor) =>
                void handleFindReferences(activeTab.absPath, line, col, word, activeTab.repoPath, anchor)
              }
              onGotoImplementation={(line, col, anchor) =>
                void handleGotoLspTarget('implementation', activeTab.absPath, line, col, activeTab.repoPath, activeTab.repoColor, anchor)
              }
              onGotoTypeDefinition={(line, col, anchor) =>
                void handleGotoLspTarget('typeDefinition', activeTab.absPath, line, col, activeTab.repoPath, activeTab.repoColor, anchor)
              }
              onOpenLocation={(targetAbs, line, col) => {
                const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(targetAbs, r.repo.path))?.repo;
                handleOpenFile(targetAbs, matchedRepo?.path ?? activeTab.repoPath, matchedRepo?.color ?? activeTab.repoColor, line, pane, undefined, false, col);
              }}
              onLspStatusChange={setLspStatus}
              onRenameFilesMutated={() => {
                void refreshProjectSnapshot(activeProject.id);
                triggerReloadOpenEditors();
              }}
              onOpenDiff={
                activeTab.repoPath
                  ? () =>
                      openEditorTab(
                        activeProject.id,
                        {
                          key: `diff:working::${activeTab.absPath}`,
                          kind: 'diff',
                          absPath: activeTab.absPath,
                          relPath: activeTab.relPath,
                          fileName: activeTab.fileName,
                          repoPath: activeTab.repoPath,
                          repoName: activeTab.repoName,
                          repoColor: activeTab.repoColor,
                          diffMode: 'working',
                        },
                        pane,
                      )
                  : undefined
              }
              onDiagnosticsChange={handleDiagnosticsChange}
              onOpenLocalHistory={openLocalHistoryModal}
              onOpenGitFileHistory={openGitFileHistoryModal}
              onOpenCommitDiff={(commitRepoPath, commitRelPath, commitHash) => {
                openEditorTab(
                  activeProject.id,
                  {
                    key: `diff:commit:${commitHash}:${activeTab.absPath}`,
                    kind: 'diff',
                    absPath: activeTab.absPath,
                    relPath: commitRelPath,
                    fileName: activeTab.fileName,
                    repoPath: commitRepoPath,
                    repoName: activeTab.repoName,
                    repoColor: activeTab.repoColor,
                    diffMode: 'branch',
                    commitHash,
                  },
                  pane,
                );
              }}
              onDocSyncOut={(docAbsPath, content, sha256, saved) => {
                setDocSyncPacket({
                  absPath: docAbsPath,
                  content,
                  sha256,
                  saved,
                  sourcePane: pane,
                  nonce: ++docSyncNonceRef.current,
                });
              }}
              onNextSearchMatch={() =>
                window.dispatchEvent(new CustomEvent('agy:search-nav', { detail: { dir: 1 } }))
              }
              onPrevSearchMatch={() =>
                window.dispatchEvent(new CustomEvent('agy:search-nav', { detail: { dir: -1 } }))
              }
              docSyncIn={
                docSyncPacket && docSyncPacket.sourcePane !== pane && docSyncPacket.absPath === activeTab.absPath
                  ? docSyncPacket
                  : null
              }
              onRequestConfirm={setConfirmRequest}
              onToast={showToast}
            />
          </ErrorBoundary>
        ) : (
          <ErrorBoundary name="Diff 对比视图">
            {(() => {
              const allChanged: Array<{ file: GitChangedFile; mode: 'working' | 'staged' }> = [];
              for (const r of currentRuntime.snapshot?.repos || []) {
                for (const f of r.conflicts) allChanged.push({ file: f, mode: 'working' });
                for (const f of r.staged) allChanged.push({ file: f, mode: 'staged' });
                for (const f of r.changes) allChanged.push({ file: f, mode: 'working' });
              }
              const curDiffIdx =
                !activeTab.commitHash && !activeTab.compareLeftPath && activeTab.diffMode !== 'branch'
                  ? allChanged.findIndex((it) => it.file.absPath === activeTab.absPath && it.mode === (activeTab.diffMode || 'working'))
                  : -1;
              return (
                <DiffEditor
                  key={`${pane}:${activeTab.key}`}
                  locale={locale}
                  repoPath={activeTab.repoPath || ''}
                  relPath={activeTab.relPath}
                  absPath={activeTab.absPath}
                  mode={activeTab.diffMode || 'working'}
                  compareRef={activeTab.compareRef}
                  compareLeftPath={activeTab.compareLeftPath}
                  commitHash={activeTab.commitHash}
                  smartFallback={activeTab.smartFallback}
                  activityTs={activeTab.activityTs}
                  reloadNonce={reloadNonce}
                  saveAllNonce={saveAllNonce}
                  diffFileCounter={curDiffIdx >= 0 ? { current: curDiffIdx + 1, total: allChanged.length } : undefined}
                  onNavigateDiffFile={
                    curDiffIdx >= 0 && allChanged.length > 1
                      ? (delta) => {
                          const next = allChanged[(curDiffIdx + delta + allChanged.length) % allChanged.length];
                          if (next) handleOpenDiff(next.file, next.mode, undefined, { preview: true });
                        }
                      : undefined
                  }
                  isDark={isDark}
                  settings={settings}
                  onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
                  onDirtyChange={(dirty) => setTabDirty(activeProject.id, pane, activeTab.key, dirty)}
                  onMutated={() => {
                    void refreshProjectSnapshot(activeProject.id);
                    triggerReloadOpenEditors();
                  }}
                  onOpenSource={(line) =>
                    handleOpenFile(activeTab.absPath, activeTab.repoPath, activeTab.repoColor, line, pane)
                  }
                  onCloseSelf={() => closeEditorTab(activeProject.id, pane, activeTab.key)}
                  isViewed={viewedPaths.has(activeTab.absPath)}
                  viewedCount={viewedPaths.size}
                  onToggleViewed={() => toggleViewedPath(activeTab.absPath)}
                  zenReview={zenReview}
                  onToggleZenReview={toggleZenReview}
                  onAskAi={(prompt) => void handleAskAiPrompt(prompt)}
                  onRequestConfirm={setConfirmRequest}
                  onToast={showToast}
                />
              );
            })()}
          </ErrorBoundary>
        )}
      </div>
    );
  };

  const performCloseProject = async (id: string) => {
    try {
      const res = await bridge.callTool<{ state: PersistedState }>('agy_remove_project', {
        projectId: id,
      });
      if (res.state) setPersisted(res.state);
      delete revByProjectRef.current[id];
      delete repoBranchesByProjectRef.current[id];
      setRuntimeByProject((prev) => {
        if (!(id in prev)) return prev;
        const closing = prev[id];
        for (const t of closing.tabs) revokeTabObjectUrl(t);
        for (const t of closing.splitTabs) revokeTabObjectUrl(t);
        const next = { ...prev };
        delete next[id];
        return next;
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  return (
    <div
      class={`agy-shell ${zenMode ? 'zen-mode' : ''}`}
      onDragOver={(e) => {
        const isInternal = isInternalDragActive() || Boolean(e.dataTransfer?.types.includes(AGY_DRAG_MIME));
        if (isInternal) return;
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          if (!externalDropOver) setExternalDropOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setExternalDropOver(false);
      }}
      onDrop={(e) => {
        const isInternal = isInternalDragActive() || Boolean(e.dataTransfer?.types.includes(AGY_DRAG_MIME));
        if (isInternal) return;
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          setExternalDropOver(false);
          void handleExternalFileDrop(e.dataTransfer.files);
        } else {
          setExternalDropOver(false);
        }
      }}
    >
      <ProjectTabs
        locale={locale}
        isDark={isDark}
        activity={currentRuntime.activity}
        onSelectActivity={(tab) => {
          if (!activeProject) return;
          if (!sidebarCollapsed && currentRuntime.activity === tab) {
            setSidebarCollapsed(true);
          } else {
            setSidebarCollapsed(false);
            updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: tab }));
            if (tab === 'files') setRevealSignal((n) => n + 1);
            if (tab === 'changes') void refreshProjectSnapshot(activeProject.id, false, { notifyBranchChange: true });
          }
        }}
        sidebarCollapsed={sidebarCollapsed}
        terminalOpen={terminalOpen}
        projects={persisted.projects}
        activeProjectId={persisted.activeProjectId}
        badges={projectBadges}
        aiItems={aiItems}
        followAi={followAi}
        onToggleFollowAi={() => setFollowAi((v) => !v)}
        onOpenAiFile={(abs) => {
          const matched = aiItems.find((x) => x.absPath === abs);
          void openAiFileRef.current(abs, matched?.workspacePaths, false);
        }}
        onStartAiReview={startAiReview}
        onOpenMultiBuffer={openMultiBufferTab}
        onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
        onToggleTerminal={() => void handleToggleTerminalPanel()}
        onToggleThemeReveal={handleToggleThemeReveal}
        onSelectProject={async (id) => {
          setSearchHighlight(null);
          setPersisted((prev) => ({ ...prev, activeProjectId: id }));
          try {
            const res = await bridge.callTool<{ state: PersistedState }>('agy_set_active_project', {
              projectId: id,
            });
            if (res.state) setPersisted(res.state);
          } catch {
            // ignore
          }
        }}
        onCloseProject={(id) => {
          if (projectBadges[id]?.unsaved) {
            const proj = persisted.projects.find((p) => p.id === id);
            setConfirmRequest({
              title: '存在未保存的编辑',
              message: `项目 "${proj?.name || id}" 中有未保存的文件标签，确定关闭该项目吗？（草稿已自动暂存）`,
              confirmLabel: '确认关闭',
              danger: true,
              onConfirm: () => performCloseProject(id),
            });
            return;
          }
          void performCloseProject(id);
        }}
        onReorderProjects={async (projectIds) => {
          setPersisted((prev) => {
            const map = new Map(prev.projects.map((p) => [p.id, p]));
            const ordered = projectIds.map((id) => map.get(id)).filter((x): x is ProjectTabConfig => Boolean(x));
            return ordered.length === prev.projects.length ? { ...prev, projects: ordered } : prev;
          });
          try {
            const res = await bridge.callTool<{ state: PersistedState }>('agy_reorder_projects', { projectIds });
            if (res.state) setPersisted(res.state);
          } catch {
            // ignore
          }
        }}
        onAttachProject={(p) => void handleAttachProjectContext(p)}
        onRevealProjectInOs={(rootPath) => {
          void bridge.callTool('agy_fs_reveal_in_os', { absPath: rootPath }).catch((e) => showToast(String(e), 'error'));
        }}
        onOpenAddModal={() => {
          setAddModalMode('new-project');
          setPathInput('');
          setAddModalOpen(true);
        }}
        onOpenQuickOpen={() => {
          if (activeProject) setQuickOpenVisible(true);
        }}
        onToggleLocale={() =>
          void handleUpdateSettings({ locale: locale === 'zh-CN' ? 'en-US' : 'zh-CN' })
        }
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      {activeCrossDrag.length > 0 && (
        <div
          class={`drag-to-chat-dock ${chatDockOver ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
            if (!chatDockOver) setChatDockOver(true);
          }}
          onDragLeave={() => setChatDockOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            internalDropConsumedRef.current = true;
            const entries = activeCrossDrag.slice();
            clearCrossDragSession();
            setChatDockOver(false);
            void handleAttachEntriesToChat(entries);
          }}
        >
          <div class="drag-to-chat-dock-inner">
            <PaperclipIcon size={15} />
            <span class="drag-to-chat-dock-title">
              {locale === 'zh-CN' ? '松手挂入对话' : 'Drop to Chat'}
            </span>
            <span class="drag-to-chat-dock-sub">
              {activeCrossDrag.length === 1
                ? activeCrossDrag[0].label || activeCrossDrag[0].absPath.split(/[\\/]/).pop()
                : locale === 'zh-CN'
                  ? `${activeCrossDrag.length} 个项目`
                  : `${activeCrossDrag.length} items`}
            </span>
          </div>
        </div>
      )}

      {booting ? (
        <div class="agy-boot-splash">
          <div class="agy-boot-card">
            <div class="agy-boot-head">
              <div class="agy-boot-logo">
                <div class="agy-boot-spinner" />
              </div>
              <div>
                <div class="agy-boot-title">AGY Studio</div>
                <div class="agy-boot-sub">轻量多项目 IDE · Git 工作台 · 真终端</div>
              </div>
            </div>
            <div class="agy-boot-bar-wrap">
              <div class="agy-boot-meta">
                <span class="agy-boot-stage-text">{bootStage.label}</span>
                <span class="agy-boot-nums">
                  {bootStage.percent}% · {bootElapsedSec}s
                </span>
              </div>
              <div class="agy-boot-track">
                <div class="agy-boot-fill" style={{ width: `${bootStage.percent}%` }} />
              </div>
            </div>
            <div class="agy-boot-steps">
              {['加载运行引擎', '连接宿主通道', '探测当前项目', '同步目录与 Git'].map((stepLabel, i) => {
                const cls =
                  i < bootStage.step ? 'done' : i === bootStage.step ? 'active' : '';
                return (
                  <div key={stepLabel} class={`agy-boot-step ${cls}`}>
                    <span class="agy-boot-dot" />
                    <span>{stepLabel}</span>
                  </div>
                );
              })}
            </div>
            {Number(bootElapsedSec) >= 3.5 && (
              <div class="agy-boot-tip">
                首次冷启动正在初始化宿主通道与扫描仓库，请稍候片刻，后续打开将瞬间就绪。
              </div>
            )}
          </div>
        </div>
      ) : !activeProject ? (
        <WelcomeView
          locale={locale}
          busy={busyAdd}
          recentProjects={persisted.recentProjects}
          onPickFolder={() => handlePickNativeFolder('new-project')}
          onAddPath={(p) => submitFolderPath(p, 'new-project')}
        />
      ) : (
        <div class="workspace-body">
          {!sidebarCollapsed && (
            <>
              <aside class="sidebar" style={{ width: `${sidebarWidth}px` }}>
                <ErrorBoundary name="侧边栏" compact>
                {currentRuntime.activity === 'files' && (
                  <FileTree
                    locale={locale}
                    snapshot={currentRuntime.snapshot}
                    initialRootDirs={currentRuntime.initialRootDirs}
                    activeFilePath={focusedTab?.absPath ?? null}
                    autoReveal={settings.autoRevealFile}
                    compactFolders={settings.compactFolders !== false}
                    initialExpandedDirs={persisted.projectSessions?.[activeProject.id]?.expandedDirs}
                    onExpandedDirsChange={(dirs) => {
                      expandedDirsByProjectRef.current[activeProject.id] = dirs;
                      scheduleSaveProjectSession(activeProject.id);
                    }}
                    revealSignal={revealSignal}
                    aiItems={aiItems}
                    protectedPaths={persisted.protectedPaths ?? []}
                    pinnedFiles={pinnedFilesByProject[activeProject.id] || []}
                    onTogglePinFile={(abs) => {
                      const base = abs.split(/[\\/]/).pop() || abs;
                      setPinnedFilesByProject((prev) => {
                        const cur = prev[activeProject.id] || [];
                        const exists = cur.includes(abs);
                        const nextList = exists ? cur.filter((x) => x !== abs) : [abs, ...cur].slice(0, 12);
                        showToast(exists ? `已取消收藏 "${base}"` : `已将 "${base}" 星标收藏置顶`, 'info');
                        return { ...prev, [activeProject.id]: nextList };
                      });
                    }}
                    onToggleProtectedPath={(abs) => {
                      void bridge
                        .callTool<{ protectedPaths: string[]; isProtected: boolean }>('agy_toggle_protected_path', { absPath: abs })
                        .then((res) => {
                          setPersisted((prev) => ({ ...prev, protectedPaths: res.protectedPaths }));
                          const base = abs.split(/[\\/]/).pop() || abs;
                          showToast(
                            res.isProtected ? `已锁定保护 "${base}"（AI 误改将立即警报）` : `已解除 "${base}" 的保护锁`,
                            'info',
                          );
                        })
                        .catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
                    }}
                    onRunScript={(sc) => void handleRunScript(sc)}
                    pinnedScriptKeys={(pinnedScriptsByProject[activeProject.id] || []).map((s) => `${s.cwd}:${s.source}:${s.name}`)}
                    onTogglePinScript={(sc) => {
                      const key = `${sc.cwd}:${sc.source}:${sc.name}`;
                      setPinnedScriptsByProject((prev) => {
                        const cur = prev[activeProject.id] || [];
                        const exists = cur.some((s) => `${s.cwd}:${s.source}:${s.name}` === key);
                        const nextList = exists
                          ? cur.filter((s) => `${s.cwd}:${s.source}:${s.name}` !== key)
                          : [...cur, sc].slice(0, 6);
                        const nextAll = { ...prev, [activeProject.id]: nextList };
                        try {
                          localStorage.setItem('agy_pinned_scripts_v1', JSON.stringify(nextAll));
                        } catch {}
                        showToast(exists ? `已取消置顶脚本 "${sc.name}"` : `已将 "${sc.name}" 置顶到状态栏`, 'info');
                        return nextAll;
                      });
                    }}
                    onOpenFile={(abs, rp, color, opts) =>
                      handleOpenFile(abs, rp, color, undefined, undefined, undefined, opts?.preview)
                    }
                    onOpenFileSplit={(abs, dir, rp, color) =>
                      handleOpenFile(abs, rp, color, undefined, 'secondary', dir)
                    }
                    onCompareFiles={handleCompareTwoFiles}
                    onOpenDiff={(abs, rel, rp, rName, rColor) =>
                      openEditorTab(activeProject.id, {
                        key: `diff:working::${abs}`,
                        kind: 'diff',
                        absPath: abs,
                        relPath: rel,
                        fileName: rel.split('/').pop() || rel,
                        repoPath: rp,
                        repoName: rName,
                        repoColor: rColor,
                        diffMode: 'working',
                      })
                    }
                    onFindInFolder={handleFindInFolder}
                    onOpenTerminal={(dir) => void handleOpenTerminal(dir)}
                    onOpenExternalTerminal={(dir) => void handleOpenExternalTerminal(dir)}
                    onAttachPath={(abs, isDir, label) => void handleAttachPath(abs, isDir, label)}
                    onAddFolderToProject={() => {
                      setAddModalMode('append-root');
                      setPathInput('');
                      setAddModalOpen(true);
                    }}
                    onRefresh={() => void refreshProjectSnapshot(activeProject.id, true)}
                    onEntryDeleted={handleEntryDeleted}
                    onEntryRenamed={handleEntryRenamed}
                    onOpenLocalHistory={openLocalHistoryModal}
                    onOpenGitFileHistory={openGitFileHistoryModal}
                    onJumpToLine={(line) => {
                      if (focusedTab && focusedTab.kind === 'edit') {
                        handleOpenFile(
                          focusedTab.absPath,
                          focusedTab.repoPath,
                          focusedTab.repoColor,
                          line,
                          currentRuntime.focusedPane,
                        );
                      }
                    }}
                    onRequestConfirm={setConfirmRequest}
                    onToast={showToast}
                  />
                )}

                {currentRuntime.activity === 'search' && (
                  <SearchPanel
                    locale={locale}
                    projectId={activeProject.id}
                    repos={currentRuntime.snapshot?.repos.map((r) => ({ path: r.repo.path, name: r.repo.name, color: r.repo.color }))}
                    openFilePaths={openFilePaths}
                    modifiedFilePaths={(currentRuntime.snapshot?.repos || []).flatMap((r) => [
                      ...r.changes.map((f) => f.absPath),
                      ...r.staged.map((f) => f.absPath),
                      ...r.conflicts.map((f) => f.absPath),
                    ])}
                    folderScopePreset={currentRuntime.folderScopePreset}
                    queryPreset={currentRuntime.queryPreset}
                    onOpenMatch={(ctx: GlobalSearchMatchContext, opts?: { preview?: boolean }) => {
                      setSearchHighlight({
                        absPath: ctx.absPath,
                        spec: {
                          query: ctx.query,
                          caseSensitive: ctx.caseSensitive,
                          wholeWord: ctx.wholeWord,
                          regex: ctx.regex,
                          activeLine: ctx.line,
                          activeColumn: ctx.column,
                          activeLength: ctx.matchLength,
                        },
                      });
                      handleOpenFile(ctx.absPath, ctx.repoPath, ctx.repoColor, ctx.line, undefined, undefined, opts?.preview ?? true, ctx.column, true);
                    }}
                    onExportResults={handleExportSearchResults}
                    onClearHighlight={() => setSearchHighlight(null)}
                    onRequestConfirm={setConfirmRequest}
                    onReplaced={() => {
                      void refreshProjectSnapshot(activeProject.id);
                      triggerReloadOpenEditors();
                    }}
                    onToast={showToast}
                  />
                )}

                {currentRuntime.activity === 'changes' && (
                  <SourceControl
                    locale={locale}
                    snapshot={currentRuntime.snapshot}
                    viewMode={settings.changesViewMode}
                    hygieneGuardEnabled={settings.hygieneGuard}
                    activeDiffAbsPath={focusedTab?.kind === 'diff' ? focusedTab.absPath : undefined}
                    viewedPaths={viewedPaths}
                    onChangeViewMode={(m) => void handleUpdateSettings({ changesViewMode: m })}
                    onOpenDiff={handleOpenDiff}
                    onOpenSource={(abs, rp, color) => handleOpenFile(abs, rp, color)}
                    onRevealInTree={(abs) => {
                      setSidebarCollapsed(false);
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'files' }));
                      const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
                      handleOpenFile(abs, matchedRepo?.path, matchedRepo?.color);
                    }}
                    onOpenCommitDiff={(repoPath, commitHash, relPath, repoColor, opts) => {
                      const absPath = `${repoPath.replace(/[\\/]+$/, '')}/${relPath}`;
                      const repoName = currentRuntime.snapshot?.repos.find((r) => r.repo.path === repoPath)?.repo.name;
                      openEditorTab(activeProject.id, {
                        key: `diff:commit:${commitHash}:${absPath}`,
                        kind: 'diff',
                        absPath,
                        relPath,
                        fileName: relPath.split('/').pop() || relPath,
                        repoPath,
                        repoName,
                        repoColor,
                        diffMode: 'branch',
                        commitHash,
                        preview: opts?.preview,
                      });
                    }}
                    onOpenMultiBuffer={openMultiBufferTab}
                    onOpenWorktreeAsProject={(dirPath) => void submitFolderPath(dirPath, 'new-project')}
                    onAttachPath={(abs, isDir, label) => void handleAttachPath(abs, isDir, label)}
                    onRefresh={() => refreshProjectSnapshot(activeProject.id, true)}
                    onFilesMutated={triggerReloadOpenEditors}
                    onRequestConfirm={setConfirmRequest}
                    onToast={showToast}
                  />
                )}
                {currentRuntime.activity === 'ai' && (
                  <AiActivityPanel
                    locale={locale}
                    aiItems={aiItems}
                    snapshot={currentRuntime.snapshot}
                    activeAbsPath={focusedTab?.absPath}
                    followAi={followAi}
                    reviewedPaths={[...viewedPaths]}
                    projectRoots={activeProject.roots}
                    onToggleFollowAi={() => setFollowAi((v) => !v)}
                    onToggleReviewed={toggleViewedPath}
                    onOpenMultiBuffer={openMultiBufferTab}
                    onAttachPath={(abs, isDir, label) => void handleAttachPath(abs, isDir, label)}
                    onAskAiFile={(item) => {
                      const fileName = item.absPath.split(/[\\/]/).pop() || item.absPath;
                      void handleAskAiPrompt(
                        `请帮我复核并简述你在 \`${item.absPath}\`（${fileName}）中所做的核心改动、潜在边界风险及验证建议。`,
                      );
                    }}
                    onRollbackTurn={(items) => {
                      const uniqueItems = [...new Map(items.map((x) => [x.absPath, x])).values()];
                      if (uniqueItems.length === 0) return;
                      setConfirmRequest({
                        title: locale === 'zh-CN' ? '回滚本轮 AI 改动' : 'Rollback Last AI Turn',
                        message:
                          locale === 'zh-CN'
                            ? `确认回滚本轮 AI 修改的 ${uniqueItems.length} 个文件？撤销后支持一键重做恢复。`
                            : `Rollback ${uniqueItems.length} files modified by the last AI turn?`,
                        confirmLabel: locale === 'zh-CN' ? '确认回滚' : 'Rollback',
                        danger: true,
                        onConfirm: async () => {
                          try {
                            const res = await bridge.callTool<{
                              restored?: string[];
                              skipped?: Array<{ absPath: string; reason: string }>;
                              redoToken?: string;
                            }>('agy_agent_rollback_turn', {
                              projectId: activeProject.id,
                              files: uniqueItems.map((x) => ({ absPath: x.absPath, action: x.action, ts: x.ts })),
                            });
                            const restoredCount = res.restored?.length ?? 0;
                            if (res.redoToken) setLastTurnRedoToken(res.redoToken);
                            showToast(
                              locale === 'zh-CN'
                                ? `已回滚 ${restoredCount} 个 AI 改动文件（可点击底部「重做恢复」）`
                                : `Rolled back ${restoredCount} files`,
                              'success',
                            );
                            await refreshProjectSnapshot(activeProject.id, true);
                            triggerReloadOpenEditors();
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : String(err), 'error');
                          }
                        },
                      });
                    }}
                    onRollbackSingleFile={(item) => {
                      const name = item.absPath.split('/').pop() || item.absPath;
                      setConfirmRequest({
                        title: locale === 'zh-CN' ? '回退单个 AI 改动文件' : 'Revert AI File',
                        message:
                          locale === 'zh-CN'
                            ? `确认将 "${name}" 恢复到 AI 修改前的版本？`
                            : `Revert "${name}" to before AI modification?`,
                        confirmLabel: locale === 'zh-CN' ? '确认回退' : 'Revert',
                        danger: true,
                        onConfirm: async () => {
                          try {
                            const res = await bridge.callTool<{
                              restored?: string[];
                              skipped?: Array<{ absPath: string; reason: string }>;
                              redoToken?: string;
                            }>('agy_agent_rollback_turn', {
                              projectId: activeProject.id,
                              files: [{ absPath: item.absPath, action: item.action, ts: item.ts }],
                            });
                            if ((res.restored?.length ?? 0) > 0) {
                              if (res.redoToken) setLastTurnRedoToken(res.redoToken);
                              showToast(
                                locale === 'zh-CN' ? `已回退 ${name}` : `Reverted ${name}`,
                                'success',
                              );
                              await refreshProjectSnapshot(activeProject.id, true);
                              triggerReloadOpenEditors();
                            } else {
                              showToast(
                                res.skipped?.[0]?.reason || (locale === 'zh-CN' ? '没有可回退的本地快照' : 'No snapshot available'),
                                'info',
                              );
                            }
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : String(err), 'error');
                          }
                        },
                      });
                    }}
                    onOpenAiItem={(item, openSourceOnly, preview) => {
                      void openAiFileRef.current(
                        item.absPath,
                        item.workspacePaths,
                        !openSourceOnly && item.action !== 'read',
                        item.ts,
                        preview ?? true,
                      );
                    }}
                    onStartNextUnreviewed={(unreviewedItems) => {
                      if (unreviewedItems.length === 0) return;
                      setAiReviewQueue({
                        items: unreviewedItems,
                        index: 0,
                        reviewed: new Set(viewedPaths),
                      });
                      const first = unreviewedItems[0];
                      if (first) void openAiFileRef.current(first.absPath, first.workspacePaths, true, first.ts);
                    }}
                    onStartSessionHandoff={() => void handleStartSessionHandoff()}
                  />
                )}
                </ErrorBoundary>
              </aside>

              <div
                class={`sidebar-resizer ${draggingSidebar ? 'dragging' : ''}`}
                data-tip="左右拖拽调整侧边栏宽度"
                onMouseDown={startSidebarResize}
              />
            </>
          )}

          {/* Right Column: Multi-file Drag-to-Split Editor Stage + Optional Bottom Multi-Terminal Dock */}
          <div class="editor-main-column">
            {protectedAlert && (
              <div class="protected-alert-bar">
                <span>
                  保护区警报：AI 修改了受保护文件 <strong>{protectedAlert.fileName}</strong>
                </span>
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                  <button
                    type="button"
                    class="btn-danger"
                    style={{ height: '21px', fontSize: '11px', padding: '0 8px' }}
                    onClick={async () => {
                      if (!activeProject) return;
                      const target = protectedAlert;
                      setProtectedAlert(null);
                      try {
                        const res = await bridge.callTool<{ restored?: string[]; redoToken?: string }>('agy_agent_rollback_turn', {
                          projectId: activeProject.id,
                          files: [{ absPath: target.absPath, action: 'edit', ts: target.ts }],
                        });
                        if (res.redoToken) setLastTurnRedoToken(res.redoToken);
                        showToast(`已秒还原受保护文件 ${target.fileName}`, 'success');
                        await refreshProjectSnapshot(activeProject.id, true);
                        triggerReloadOpenEditors();
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : String(err), 'error');
                      }
                    }}
                  >
                    一键秒还原
                  </button>
                  <button
                    type="button"
                    class="btn-secondary"
                    style={{ height: '21px', fontSize: '11px', padding: '0 7px' }}
                    onClick={() => setProtectedAlert(null)}
                  >
                    忽略
                  </button>
                </div>
              </div>
            )}
            <main
              ref={splitContainerRef}
              class={`editor-split-container ${currentRuntime.splitDirection}`}
              onDragOverCapture={handleEditorDragOverCapture}
              onDragLeave={(e) => {
                if (e.currentTarget === e.target) setDropZone(null);
              }}
              onDropCapture={handleEditorDropCapture}
            >
              {renderEditorPane('primary', currentRuntime.tabs, primaryActiveTab)}
              {currentRuntime.splitTabs.length > 0 && (
                <>
                  <div
                    class={`${currentRuntime.splitDirection === 'vertical' ? 'pane-resizer-v' : 'pane-resizer-h'} ${draggingSplit ? 'dragging' : ''}`}
                    data-tip={
                      currentRuntime.splitDirection === 'vertical'
                        ? '上下拖拽调整分屏窗口高度比例'
                        : '左右拖拽调整分屏窗口宽度比例'
                    }
                    onMouseDown={startSplitResize}
                  />
                  {renderEditorPane('secondary', currentRuntime.splitTabs, secondaryActiveTab)}
                </>
              )}
              {clipboardErrorHint && (
                <div class="clipboard-error-toast">
                  <span class="clipboard-err-text" title={clipboardErrorHint.summary}>
                    检测到剪贴板报错指向 <strong>{clipboardErrorHint.rawPath.split(/[\\/]/).pop()}:{clipboardErrorHint.line}</strong>
                  </span>
                  <button
                    type="button"
                    class="ai-capsule-btn primary"
                    onClick={() => {
                      const hit = clipboardErrorHint;
                      setClipboardErrorHint(null);
                      const resolved = hit.rawPath.startsWith('/')
                        ? hit.rawPath
                        : activeProject?.roots[0]
                          ? `${activeProject.roots[0].replace(/[\\/]+$/, '')}/${hit.rawPath}`
                          : hit.rawPath;
                      const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(resolved, r.repo.path))?.repo;
                      handleOpenFile(resolved, matchedRepo?.path, matchedRepo?.color, hit.line, 'primary', undefined, false, hit.col);
                    }}
                  >
                    直跳该行
                  </button>
                  <button
                    type="button"
                    class="ai-capsule-btn"
                    onClick={() => {
                      const hit = clipboardErrorHint;
                      setClipboardErrorHint(null);
                      void handleAskAiPrompt(`请帮我排查以下剪贴板报错堆栈（定位到 \`${hit.rawPath}:${hit.line}\`）：\n\`\`\`\n${hit.fullText}\n\`\`\``);
                    }}
                  >
                    让 AI 排查
                  </button>
                  <button
                    type="button"
                    class="icon-btn"
                    style={{ width: '18px', height: '18px' }}
                    onClick={() => setClipboardErrorHint(null)}
                  >
                    <XIcon size={10} />
                  </button>
                </div>
              )}
              {renderDropPreview()}
              {(() => {
                const projectRoots = activeProject?.roots || [];
                const lastTurnEdited = [...new Map(
                  filterLastTurnAiItems(aiItems)
                    .filter((x) => x.action !== 'read')
                    .filter((x) => projectRoots.length === 0 || projectRoots.some((r) => isPathInside(x.absPath, r)))
                    .map((x) => [x.absPath, x]),
                ).values()];
                const unreviewed = lastTurnEdited.filter((x) => !viewedPaths.has(x.absPath));
                const undoableFiles = lastTurnEdited.filter((x) => {
                  const st = resolveAiFileGitState(x.absPath, currentRuntime.snapshot);
                  return st === 'uncommitted' || st === 'non-git';
                });
                const curQueueItem =
                  aiReviewQueue && aiReviewQueue.items.length > 0
                    ? aiReviewQueue.items[aiReviewQueue.index]
                    : null;
                return (
                  <AiReviewCapsule
                    locale={locale}
                    remainingFiles={unreviewed.length}
                    totalFiles={lastTurnEdited.length}
                    canUndoAll={undoableFiles.length > 0}
                    activeQueue={
                      aiReviewQueue && curQueueItem
                        ? {
                            currentIndex: aiReviewQueue.index,
                            total: aiReviewQueue.items.length,
                            fileName: curQueueItem.absPath.split(/[\\/]/).pop() || curQueueItem.absPath,
                            isCurrentReviewed:
                              aiReviewQueue.reviewed.has(curQueueItem.absPath) ||
                              viewedPaths.has(curQueueItem.absPath),
                            onPrev: () => stepAiReview(-1),
                            onNext: () => stepAiReview(1),
                            onMarkCurrentReviewed: () => {
                              const nextReviewed = new Set(aiReviewQueue.reviewed);
                              nextReviewed.add(curQueueItem.absPath);
                              setViewedPaths((prev) => new Set(prev).add(curQueueItem.absPath));
                              if (nextReviewed.size >= aiReviewQueue.items.length) {
                                setAiReviewQueue(null);
                                showToast(`已完成全部 ${aiReviewQueue.items.length} 个 AI 改动文件的审阅`, 'success');
                                return;
                              }
                              const nextIdx = (aiReviewQueue.index + 1) % aiReviewQueue.items.length;
                              setAiReviewQueue({ ...aiReviewQueue, index: nextIdx, reviewed: nextReviewed });
                              const nextItem = aiReviewQueue.items[nextIdx];
                              if (nextItem) {
                                void openAiFileRef.current(nextItem.absPath, nextItem.workspacePaths, true, nextItem.ts);
                              }
                            },
                            onExit: () => setAiReviewQueue(null),
                          }
                        : null
                    }
                    lspErrors={aiLspErrors}
                    redoToken={lastTurnRedoToken}
                    pendingReviewCount={pendingReviewComments.length}
                    pendingReviewComments={pendingReviewComments}
                    onJumpToComment={(c) => {
                      const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(c.absPath, r.repo.path))?.repo;
                      handleOpenFile(c.absPath, matchedRepo?.path, matchedRepo?.color, c.startLine, undefined, undefined, true);
                    }}
                    onDeleteReviewComment={(id) => {
                      inlineCommentsStore.remove(id);
                    }}
                    onClearAllReviewComments={() => {
                      for (const c of inlineCommentsStore.getPending()) {
                        inlineCommentsStore.remove(c.id);
                      }
                    }}
                    onSubmitBatchReview={async () => {
                      const pending = inlineCommentsStore.getPending();
                      if (pending.length === 0) return;
                      const prompt = formatBatchReviewPrompt(pending, persisted.protectedPaths ?? []);
                      if (!prompt) return;
                      try {
                        await bridge.sendMessageToAI(prompt, false);
                        inlineCommentsStore.markSubmitted(pending.map((c) => c.id));
                        showToast(`已打包发送 ${pending.length} 条审阅批注给当前对话`, 'success');
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : String(err), 'error');
                      }
                    }}
                    onAcceptAll={() => {
                      setViewedPaths((prev) => {
                        const next = new Set(prev);
                        for (const f of lastTurnEdited) next.add(f.absPath);
                        if (aiReviewQueue) {
                          for (const f of aiReviewQueue.items) next.add(f.absPath);
                        }
                        return next;
                      });
                      setAiReviewQueue(null);
                      showToast(`已接受全部 ${Math.max(lastTurnEdited.length, aiReviewQueue?.items.length || 0)} 个 AI 改动文件`, 'success');
                    }}
                    onUndoAll={() => {
                      if (!activeProject || undoableFiles.length === 0) return;
                      setConfirmRequest({
                        title: '撤销本轮未提交的 AI 改动',
                        message: `确认撤销本轮未提交的 ${undoableFiles.length} 个 AI 修改文件？撤销后支持一键「重做恢复」。`,
                        confirmLabel: '确认撤销',
                        danger: true,
                        onConfirm: async () => {
                          try {
                            const res = await bridge.callTool<{ restored?: string[]; redoToken?: string }>('agy_agent_rollback_turn', {
                              projectId: activeProject.id,
                              files: undoableFiles.map((x) => ({ absPath: x.absPath, action: x.action, ts: x.ts })),
                            });
                            if (res.redoToken) setLastTurnRedoToken(res.redoToken);
                            showToast(`已撤销 ${res.restored?.length ?? 0} 个 AI 改动文件`, 'success');
                            await refreshProjectSnapshot(activeProject.id, true);
                            triggerReloadOpenEditors();
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : String(err), 'error');
                          }
                        },
                      });
                    }}
                    onRedoLastUndo={() => {
                      if (!lastTurnRedoToken) return;
                      const token = lastTurnRedoToken;
                      setLastTurnRedoToken(null);
                      void bridge
                        .callTool<{ restored?: string[] }>('agy_agent_redo_turn', { redoToken: token })
                        .then(async (res) => {
                          showToast(`已重做恢复 ${res.restored?.length ?? 0} 个文件`, 'success');
                          if (activeProject) await refreshProjectSnapshot(activeProject.id, true);
                          triggerReloadOpenEditors();
                        })
                        .catch((err) => showToast(err instanceof Error ? err.message : String(err), 'error'));
                    }}
                    onNextUnreviewed={() => {
                      if (unreviewed.length === 0) return;
                      setAiReviewQueue({
                        items: unreviewed,
                        index: 0,
                        reviewed: new Set(viewedPaths),
                      });
                      const first = unreviewed[0];
                      if (first) void openAiFileRef.current(first.absPath, first.workspacePaths, true, first.ts);
                    }}
                    onFixLspErrors={() => {
                      if (aiLspErrors.length === 0) return;
                      const lines = aiLspErrors
                        .slice(0, 20)
                        .map((e) => `- \`${e.absPath}:${e.line}:${e.col}\`${e.source ? ` (${e.source})` : ''}: ${e.message}`);
                      const prompt = `本轮 AI 改动经 LSP 自动体检发现 ${aiLspErrors.length} 处类型/语法错误，请直接定位并一次性修复：\n${lines.join('\n')}`;
                      void handleAskAiPrompt(prompt);
                      setAiLspErrors([]);
                    }}
                  />
                );
              })()}
            </main>

            {(terminalOpen || terminalGroups.length > 0) && (
              <ErrorBoundary name="内置终端" compact>
                <TerminalPanel
                  locale={locale}
                  isDark={isDark}
                  visible={terminalOpen}
                  creating={creatingTerminal}
                  maximized={terminalMaximized}
                  groups={terminalGroups}
                  activeGroupId={activeTermGroupId}
                  height={terminalMaximized ? Math.max(360, Math.floor(window.innerHeight * 0.72)) : terminalHeight}
                  headerTabs={
                    <BottomPanelTabs
                      activeTab={bottomTab}
                      onSelectTab={(tab) => {
                        setBottomTab(tab);
                        if (tab === 'terminal' && terminalGroupsRef.current.length === 0 && !creatingTerminal) {
                          void handleOpenTerminal(activeProject?.roots[0]);
                        }
                      }}
                      diagnosticsByFile={diagnosticsByFile}
                      onJumpToProblem={(absPath, line, col, opts) => {
                        const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(absPath, r.repo.path))?.repo;
                        handleOpenFile(absPath, matchedRepo?.path, matchedRepo?.color, line, undefined, undefined, opts?.preview ?? true, col);
                      }}
                      onToast={showToast}
                    />
                  }
                  altContent={
                    bottomTab === 'problems' ? (
                      <ProblemsPanel
                        diagnosticsByFile={diagnosticsByFile}
                        activeAbsPath={focusedTab?.absPath}
                        onJumpToProblem={(absPath, line, col, opts) => {
                          const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(absPath, r.repo.path))?.repo;
                          handleOpenFile(absPath, matchedRepo?.path, matchedRepo?.color, line, undefined, undefined, opts?.preview ?? true, col);
                        }}
                        onSendToAI={async (prompt) => {
                          const status = await bridge.sendMessageToAI(prompt, false);
                          showToast(
                            status === 'sent' ? '已将报错上下文发送给 AI 修复' : '已复制报错上下文到剪贴板',
                            'success',
                          );
                        }}
                        onToast={showToast}
                      />
                    ) : bottomTab === 'output' ? (
                      <OutputPanel onToast={showToast} />
                    ) : null
                  }
                  onStartResize={startTerminalResize}
                  onToggleMaximize={() => setTerminalMaximized((v) => !v)}
                  onSelectGroup={(gid) => setActiveTermGroupId(gid)}
                  onFocusPane={(gid, sid) =>
                    setTerminalGroups((prev) =>
                      prev.map((g) => (g.id === gid ? { ...g, focusedSessionId: sid } : g)),
                    )
                  }
                  onNewTerminal={(cwd) => void handleOpenTerminal(cwd)}
                  onSplitTerminal={(gid, cwd) => void handleSplitTerminal(gid, cwd)}
                  onRestartPane={(gid, sid) => void handleRestartTerminalPane(gid, sid)}
                  onClosePane={handleCloseTerminalPane}
                  onOpenExternal={(cwd) => void handleOpenExternalTerminal(cwd)}
                  onUpdatePane={handleUpdateTerminalPane}
                  onAttachText={async (label, text) => {
                    const res = await bridge.attachContextPill(label, text);
                    showToast(
                      res === 'attached' ? `${t(locale, 'attachedPill')}: ${label}` : t(locale, 'copiedFallback'),
                      'success',
                    );
                  }}
                  onAskAi={(prompt) => void handleAskAiPrompt(prompt)}
                  onLatestErrorChange={setTerminalLatestError}
                  onOpenPreviewUrl={handleOpenWebPreview}
                  onOpenFile={(absPath, line, col, opts) => {
                    const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(absPath, r.repo.path))?.repo;
                    handleOpenFile(absPath, matchedRepo?.path, matchedRepo?.color, line, undefined, undefined, opts?.preview ?? true, col);
                  }}
                  onCommandFinished={() => {
                    if (activeProject) {
                      void refreshProjectSnapshot(activeProject.id, false, { notifyBranchChange: true });
                    }
                  }}
                  onHidePanel={() => setTerminalOpen(false)}
                  onToast={showToast}
                />
              </ErrorBoundary>
            )}
          </div>
        </div>
      )}

      <StatusBar
        activeRepo={activeRepoInfo}
        totalRepos={currentRuntime.snapshot?.repos.length ?? 0}
        errorCount={Object.values(diagnosticsByFile).reduce((sum, g) => sum + g.diagnostics.filter((d) => d.severity === 'error').length, 0)}
        warningCount={Object.values(diagnosticsByFile).reduce((sum, g) => sum + g.diagnostics.filter((d) => d.severity !== 'error').length, 0)}
        lineEnding={lineEnding}
        language={activeLang}
        connected={connected}
        lspStatus={focusedTab?.kind === 'edit' ? lspStatus : undefined}
        tabSize={settings.tabSize}
        editorConfigIndent={Boolean(focusedTab?.kind === 'edit' && editorConfigIndent?.fromEditorConfig)}
        wordWrap={settings.wordWrap}
        autoSave={settings.autoSave}
        onToggleAutoSave={() => void handleUpdateSettings({ autoSave: !settings.autoSave })}
        contextPills={contextPills}
        focusSyncEnabled={focusSyncEnabled}
        focusFileLabel={
          focusedTab?.kind === 'edit' || focusedTab?.kind === 'diff'
            ? `${focusedTab.fileName}${focusedTab.kind === 'edit' && activeCursorLine > 0 ? `:${activeCursorLine}` : ''}`
            : null
        }
        aiTrailItems={aiItems}
        onToggleFocusSync={() => {
          setFocusSyncEnabled((v) => {
            const next = !v;
            showToast(next ? '已开启人机焦点同步（Antigravity 可自动感知当前文件与选区）' : '已暂停人机焦点同步', 'info');
            return next;
          });
        }}
        onOpenAiTrailItem={(it) => {
          void openAiFileRef.current(it.absPath, it.workspacePaths, it.action === 'edit');
        }}
        pinnedScripts={activeProject ? (pinnedScriptsByProject[activeProject.id] || []) : []}
        onRunPinnedScript={(sc) => void handleRunScript(sc)}
        onUnpinScript={(sc) => {
          if (!activeProject) return;
          const key = `${sc.cwd}:${sc.source}:${sc.name}`;
          setPinnedScriptsByProject((prev) => {
            const nextList = (prev[activeProject.id] || []).filter((s) => `${s.cwd}:${s.source}:${s.name}` !== key);
            const nextAll = { ...prev, [activeProject.id]: nextList };
            try {
              localStorage.setItem('agy_pinned_scripts_v1', JSON.stringify(nextAll));
            } catch {}
            return nextAll;
          });
        }}
        onOpenContextCart={() => setContextCartOpen(true)}
        onOpenBranchPanel={() => {
          if (!activeProject) return;
          setSidebarCollapsed(false);
          updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'changes' }));
        }}
        onToggleProblems={() => openBottomTab('problems')}
        onJumpLine={() => {
          if (activeProject) {
            setQuickOpenPrefix(':');
            setQuickOpenVisible(true);
          }
        }}
        onToggleLineEnding={() => setLineEndingToggleNonce((n) => n + 1)}
        onToggleTabSize={() => void handleUpdateSettings({ tabSize: settings.tabSize === 4 ? 2 : 4 })}
        onToggleWrap={() => void handleUpdateSettings({ wordWrap: !settings.wordWrap })}
        onOpenSettings={() => setSettingsOpen(true)}
        onRemovePill={(label) => {
          void bridge.removeContextPill(label);
          setContextPills(bridge.getContextPills());
        }}
        onClearPills={() => {
          void bridge.clearContextPills();
          setContextPills([]);
        }}
      />

      {/* Add Project / Append Root Modal */}
      {addModalOpen && (
        <div class="modal-backdrop" onClick={() => setAddModalOpen(false)}>
          <div class="modal-box" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <span>
                {addModalMode === 'append-root'
                  ? t(locale, 'addFolderToProject')
                  : t(locale, 'addProject')}
              </span>
              <button class="icon-btn" data-tip={t(locale, 'close')} onClick={() => setAddModalOpen(false)}>
                <XIcon size={13} />
              </button>
            </div>
            <div class="modal-body">
              <button
                class="btn-primary"
                style={{ height: '34px' }}
                disabled={busyAdd}
                onClick={() => void handlePickNativeFolder(addModalMode)}
              >
                <FolderIcon open size={15} />
                <span>{t(locale, 'pickFolder')}</span>
              </button>
              <form
                style={{ display: 'flex', gap: '6px' }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (pathInput.trim()) void submitFolderPath(pathInput.trim(), addModalMode);
                }}
              >
                <input
                  class="sc-input"
                  autoFocus
                  value={pathInput}
                  onInput={(e) => setPathInput((e.target as HTMLInputElement).value)}
                  placeholder={t(locale, 'pastePathPlaceholder')}
                />
                <button
                  type="submit"
                  class="btn-secondary"
                  style={{ height: '28px' }}
                  disabled={busyAdd || !pathInput.trim()}
                >
                  {t(locale, 'add')}
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {quickOpenVisible && activeProject && (
        <QuickOpen
          locale={locale}
          projectId={activeProject.id}
          projectRev={currentRuntime.snapshot?.rev ?? ''}
          activeFilePath={currentRuntime.focusedPane === 'secondary'
            ? currentRuntime.splitTabs.find((x) => x.key === currentRuntime.splitActiveTabKey)?.absPath
            : currentRuntime.tabs.find((x) => x.key === currentRuntime.activeTabKey)?.absPath}
          mruPaths={mruPathsByProjectRef.current[activeProject.id] || []}
          initialPrefix={quickOpenPrefix}
          commands={[
            // === AI 协作 ===
            {
              id: 'ai-review-last-turn',
              group: 'AI',
              icon: <SparklesIcon size={12} />,
              label: locale === 'en-US' ? 'Review Latest AI Turn (MultiBuffer)' : '审阅本轮 AI 改动 (Review Last Turn)',
              keywords: 'ai review last turn 审阅 本轮 改动',
              run: () => openMultiBufferTab('last-turn'),
            },
            {
              id: 'multibuffer-diff',
              group: 'AI',
              icon: <DiffIcon size={12} />,
              label: locale === 'en-US' ? 'Open MultiBuffer Aggregated Diff' : '打开瀑布流聚合 Diff (MultiBuffer)',
              keywords: 'multibuffer diff 瀑布流 聚合 审阅',
              run: () => openMultiBufferTab('working'),
            },
            {
              id: 'ai-submit-batch-review',
              group: 'AI',
              icon: <SparklesIcon size={12} />,
              label: locale === 'en-US' ? `Submit Pending Review Comments (${pendingReviewComments.length})` : `打包发送待返工批注 (${pendingReviewComments.length})`,
              keywords: 'batch review comment submit 批注 返工 打包 发给 ai',
              run: () => {
                const pending = inlineCommentsStore.getPending();
                if (pending.length === 0) {
                  showToast(locale === 'en-US' ? 'No pending review comments' : '当前没有待返工批注', 'info');
                  return;
                }
                const prompt = formatBatchReviewPrompt(pending, persisted.protectedPaths ?? []);
                if (!prompt) return;
                void bridge.sendMessageToAI(prompt, false).then(() => {
                  inlineCommentsStore.markSubmitted(pending.map((c) => c.id));
                  showToast(locale === 'en-US' ? `Sent ${pending.length} review comments` : `已打包发送 ${pending.length} 条审阅批注`, 'success');
                });
              },
            },
            {
              id: 'context-cart',
              group: 'AI',
              icon: <PaperclipIcon size={12} />,
              label: locale === 'en-US' ? 'Open Context Cart' : '打开智能上下文装配篮 (Context Cart)',
              keywords: 'context cart 上下文 篮子 装配 token',
              run: () => setContextCartOpen(true),
            },
            {
              id: 'context-cart-clear',
              group: 'AI',
              icon: <PaperclipIcon size={12} />,
              label: locale === 'en-US' ? 'Clear Context Cart' : '清空上下文装配篮 (Clear Cart)',
              keywords: 'clear cart context 清空 篮子 上下文',
              run: () => {
                void bridge.clearContextPills();
                setContextPills([]);
                showToast(locale === 'en-US' ? 'Context Cart cleared' : '已清空上下文篮子', 'info');
              },
            },
            {
              id: 'ai-rollback-last-turn',
              group: 'AI',
              icon: <SparklesIcon size={12} />,
              label: locale === 'en-US' ? 'Open AI Activity & Rollback Panel' : '一键回滚 / 查看 AI 本轮改动历史',
              keywords: 'rollback undo ai turn 回滚 撤销 改动',
              run: () => {
                setSidebarCollapsed(false);
                updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'ai' }));
              },
            },
            {
              id: 'ai-commit-msg',
              group: 'AI',
              icon: <SparklesIcon size={12} />,
              label: locale === 'en-US' ? 'AI Generate Commit Message (Source Control)' : 'AI 生成规范 Commit Message',
              keywords: 'ai commit message 生成 提交 说明',
              run: () => {
                setSidebarCollapsed(false);
                updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' }));
                showToast(locale === 'en-US' ? 'Opened Source Control — click AI Commit Msg on target repo' : '已切到源代码管理，点击目标仓库的 AI 写 Commit 即可生成', 'info');
              },
            },
            // === Git 多仓 ===
            {
              id: 'git-fetch-all',
              group: 'Git',
              icon: <RefreshIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Fetch All Repositories' : 'Git: 全仓 Fetch (Fetch All)',
              keywords: 'git fetch all 拉取 远程 同步',
              run: () => {
                const repos = currentRuntime.snapshot?.repos || [];
                if (repos.length === 0) return;
                void bridge.callTool('agy_git_batch', { repoPaths: repos.map((r) => r.repo.path), action: 'fetch' }).then(() => {
                  void refreshProjectSnapshot(activeProject.id, true);
                  showToast(locale === 'en-US' ? `Fetched ${repos.length} repositories` : `已完成全仓 Fetch（${repos.length} 仓）`, 'success');
                });
              },
            },
            {
              id: 'git-pull-all',
              group: 'Git',
              icon: <GitBranchIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Pull All Repositories' : 'Git: 全仓 Pull (Pull All)',
              keywords: 'git pull all 拉取 更新 同步',
              run: () => {
                const repos = currentRuntime.snapshot?.repos || [];
                if (repos.length === 0) return;
                void bridge.callTool('agy_git_batch', { repoPaths: repos.map((r) => r.repo.path), action: 'pull' }).then(() => {
                  void refreshProjectSnapshot(activeProject.id, true);
                  triggerReloadOpenEditors();
                  showToast(locale === 'en-US' ? `Pulled ${repos.length} repositories` : `已完成全仓 Pull（${repos.length} 仓）`, 'success');
                });
              },
            },
            {
              id: 'changes',
              group: 'Git',
              icon: <GitBranchIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Source Control / Branches / Stash / Reflog' : 'Git: 源代码管理（分支 / Stash / Reflog / 对比）',
              keywords: 'git source control branch checkout stash reflog compare 分支 切换 暂存 时间机器 对比',
              shortcut: fmtShortcut('⌘⇧G'),
              run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' })); },
            },
            {
              id: 'git-branch-new',
              group: 'Git',
              icon: <GitBranchIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Switch or Create Branch' : 'Git: 切换分支 / 新建分支',
              keywords: 'git switch create branch checkout 切换 新建 分支',
              run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' })); },
            },
            {
              id: 'git-stash',
              group: 'Git',
              icon: <GitBranchIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Manage Stashes' : 'Git: 管理暂存区 (Stash)',
              keywords: 'git stash 暂存',
              run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' })); },
            },
            {
              id: 'git-reflog',
              group: 'Git',
              icon: <GitBranchIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Reflog Time Machine' : 'Git: Reflog 时间机器',
              keywords: 'git reflog time machine 时间机器 回退',
              run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' })); },
            },
            {
              id: 'git-compare-branch',
              group: 'Git',
              icon: <DiffIcon size={12} />,
              label: locale === 'en-US' ? 'Git: Compare Branch Diff' : 'Git: 对比分支差异 (Compare Branch)',
              keywords: 'git compare branch diff 对比 分支',
              run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' })); },
            },
            {
              id: 'refresh-git',
              group: 'Git',
              icon: <RefreshIcon size={12} />,
              label: locale === 'en-US' ? 'Refresh Workspace & Git Status' : '刷新项目目录与 Git 状态',
              keywords: 'refresh git status 刷新 状态',
              run: () => void refreshProjectSnapshot(activeProject.id, true, { notifyBranchChange: true }),
            },
            // === 视图与布局 ===
            {
              id: 'zen-review',
              group: 'View',
              icon: <DiffIcon size={12} />,
              label: zenReview ? t(locale, 'zenReviewExit') : t(locale, 'zenReviewEnter'),
              keywords: 'zen review focus 专注 审阅 diff',
              shortcut: fmtShortcut('⌘⇧Z'),
              run: () => toggleZenReview(),
            },
            {
              id: 'sidebar',
              group: 'View',
              icon: <FolderIcon open={false} />,
              label: locale === 'en-US' ? 'Toggle Sidebar' : '折叠/展开侧边栏',
              keywords: 'sidebar 侧栏 折叠 展开',
              shortcut: fmtShortcut('⌘B'),
              run: () => setSidebarCollapsed((v) => !v),
            },
            {
              id: 'term',
              group: 'View',
              icon: <TerminalIcon size={12} />,
              label: locale === 'en-US' ? 'Toggle Bottom Terminal' : '切换底部终端',
              keywords: 'terminal 终端 底部',
              shortcut: fmtShortcut('⌘`'),
              run: () => void handleToggleTerminalPanel(),
            },
            {
              id: 'term-new',
              group: 'View',
              icon: <TerminalIcon size={12} />,
              label: locale === 'en-US' ? 'New Integrated Terminal' : '新建集成终端',
              keywords: 'new terminal 新建 终端',
              run: () => void handleOpenTerminal(activeProject.roots[0]),
            },
            {
              id: 'term-max',
              group: 'View',
              icon: <TerminalIcon size={12} />,
              label: terminalMaximized ? (locale === 'en-US' ? 'Restore Terminal Height' : '还原底部终端高度') : (locale === 'en-US' ? 'Maximize Bottom Terminal' : '最大化底部终端'),
              keywords: 'maximize terminal 终端 最大化',
              run: () => { setTerminalOpen(true); setTerminalMaximized((v) => !v); },
            },
            {
              id: 'term-ext',
              group: 'View',
              icon: <TerminalIcon size={12} />,
              label: locale === 'en-US' ? 'Open in External Terminal (iTerm2)' : '在外部终端 (iTerm2) 打开项目',
              keywords: 'external terminal iterm2 外部 终端',
              run: () => void handleOpenExternalTerminal(activeProject.roots[0]),
            },
            {
              id: 'open-local-preview',
              group: 'View',
              icon: <SparklesIcon size={12} />,
              label: locale === 'en-US' ? 'Open Localhost Web Preview' : '打开本地网页预览 (Localhost Preview)',
              keywords: 'preview localhost web 预览 本地 网页',
              run: () => {
                const defaultUrl = 'http' + '://localhost:5173';
                handleOpenWebPreview(defaultUrl);
              },
            },
            {
              id: 'problems-panel',
              group: 'View',
              label: locale === 'en-US' ? 'Toggle Problems Panel' : '切换问题面板 (Problems)',
              keywords: 'problems diagnostics 问题 诊断',
              shortcut: fmtShortcut('⌘⇧M'),
              run: () => openBottomTab('problems'),
            },
            {
              id: 'output-panel',
              group: 'View',
              label: locale === 'en-US' ? 'Toggle Output Log Panel' : '切换输出日志面板 (Output)',
              keywords: 'output log 输出 日志',
              shortcut: fmtShortcut('⌘⇧U'),
              run: () => openBottomTab('output'),
            },
            {
              id: 'split-h',
              group: 'View',
              label: locale === 'en-US' ? 'Split Editor Right' : '向右分屏当前标签',
              keywords: 'split right horizontal 分屏 向右',
              run: () => splitActiveTab(activeProject.id, currentRuntime.focusedPane, 'horizontal'),
            },
            {
              id: 'split-v',
              group: 'View',
              label: locale === 'en-US' ? 'Split Editor Down' : '向下分屏当前标签',
              keywords: 'split down vertical 分屏 向下',
              run: () => splitActiveTab(activeProject.id, currentRuntime.focusedPane, 'vertical'),
            },
            {
              id: 'reopen-tab',
              group: 'View',
              label: locale === 'en-US' ? 'Reopen Closed Tab' : '恢复最近关闭的标签页',
              keywords: 'reopen tab 恢复 标签',
              shortcut: fmtShortcut('⌘⇧T'),
              run: () => { const last = closedTabsRef.current[activeProject.id]?.pop(); if (last) openEditorTab(activeProject.id, { ...last, dirty: false }); },
            },
            {
              id: 'close-saved',
              group: 'View',
              label: locale === 'en-US' ? 'Close Unmodified Tabs' : '关闭所有已保存标签页',
              keywords: 'close saved unmodified tabs 关闭 未修改 标签',
              run: () => batchCloseEditorTabs(activeProject.id, currentRuntime.focusedPane, 'saved', ''),
            },
            {
              id: 'theme-toggle',
              group: 'View',
              label: isDark ? (locale === 'en-US' ? 'Switch to Light Theme' : '切换浅色主题') : (locale === 'en-US' ? 'Switch to Dark Theme' : '切换深色主题'),
              keywords: 'theme light dark 主题 浅色 深色',
              run: () => void handleUpdateSettings({ theme: isDark ? 'light' : 'dark', syntaxTheme: isDark ? 'github-light-default' : 'github-dark-default' }),
            },
            {
              id: 'zen-mode',
              group: 'View',
              label: zenMode ? (locale === 'en-US' ? 'Exit Zen Mode' : '退出禅模式 (Exit Zen Mode)') : (locale === 'en-US' ? 'Toggle Zen Mode' : '切换禅模式 (Toggle Zen Mode)'),
              keywords: 'zen mode 禅模式',
              shortcut: fmtShortcut('⌘K Z'),
              run: () => setZenMode((v) => !v),
            },
            {
              id: 'shortcuts',
              group: 'View',
              label: locale === 'en-US' ? 'Keyboard Shortcuts Reference' : '快捷键速查卡 (Keyboard Shortcuts)',
              keywords: 'shortcuts keybindings 快捷键',
              shortcut: fmtShortcut('⌘K ⌘S'),
              run: () => setShortcutsOpen(true),
            },
            {
              id: 'settings',
              group: 'View',
              icon: <SettingsIcon size={12} />,
              label: locale === 'en-US' ? 'Open Settings Drawer' : '打开设置抽屉',
              keywords: 'settings preferences 设置',
              run: () => setSettingsOpen(true),
            },
            // === 文件与编辑 ===
            { id: 'save-all', group: 'File', label: locale === 'en-US' ? 'Save All Files' : '全部保存 (Save All)', keywords: 'save all 保存', shortcut: fmtShortcut('⌥⌘S'), run: () => { setSaveAllNonce((n) => n + 1); showToast(locale === 'en-US' ? 'Saved all open files' : '已触发全部保存', 'success'); } },
            { id: 'format', group: 'File', label: locale === 'en-US' ? 'Format Document' : '格式化当前文档 (Format Document)', keywords: 'format prettier 格式化', shortcut: fmtShortcut('⇧⌥F'), run: () => setEditorAction({ type: 'format', nonce: Date.now() }) },
            { id: 'quick-fix', group: 'File', label: locale === 'en-US' ? 'Quick Fix / Auto Import' : '快速修复 / 自动导入 (Quick Fix)', keywords: 'quick fix auto import 修复', shortcut: fmtShortcut('⌘.'), run: () => setEditorAction({ type: 'quickFix', nonce: Date.now() }) },
            { id: 'peek-def', group: 'File', label: locale === 'en-US' ? 'Peek Definition / References' : '原地预览定义 / 引用 (Peek Definition)', keywords: 'peek definition 定义 引用', shortcut: '⌥F12', run: () => setEditorAction({ type: 'peekDef', nonce: Date.now() }) },
            { id: 'call-hierarchy', group: 'File', label: locale === 'en-US' ? 'Show Call Hierarchy' : '查看调用层级 (Call Hierarchy)', keywords: 'call hierarchy 调用 层级', run: () => setEditorAction({ type: 'callHierarchy', nonce: Date.now() }) },
            { id: 'find-local', group: 'File', label: locale === 'en-US' ? 'Find in File' : '在当前文件中查找 (Find)', keywords: 'find 查找', shortcut: fmtShortcut('⌘F'), run: () => setEditorAction({ type: 'find', nonce: Date.now() }) },
            { id: 'replace-local', group: 'File', label: locale === 'en-US' ? 'Replace in File' : '在当前文件中查找替换 (Replace)', keywords: 'replace 替换', shortcut: fmtShortcut('⌥⌘F'), run: () => setEditorAction({ type: 'replace', nonce: Date.now() }) },
            { id: 'bookmark-toggle', group: 'File', label: locale === 'en-US' ? 'Toggle Line Bookmark' : '切换当前行书签 (Toggle Bookmark)', keywords: 'bookmark 书签', shortcut: '⌥⌘K', run: () => setEditorAction({ type: 'toggleBookmark', nonce: Date.now() }) },
            { id: 'bookmark-next', group: 'File', label: locale === 'en-US' ? 'Jump to Next Bookmark' : '跳至下一个书签 (Next Bookmark)', keywords: 'next bookmark 下一个 书签', shortcut: '⌥⌘N', run: () => setEditorAction({ type: 'nextBookmark', nonce: Date.now() }) },
            { id: 'rename', group: 'File', label: locale === 'en-US' ? 'Rename Symbol' : '重命名符号 (Rename Symbol)', keywords: 'rename symbol 重命名', shortcut: 'F2', run: () => setEditorAction({ type: 'rename', nonce: Date.now() }) },
            { id: 'files', group: 'File', label: locale === 'en-US' ? 'Show File Explorer' : '显示文件资源管理器', keywords: 'files explorer 文件 树', run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'files' })); } },
            { id: 'search', group: 'File', label: locale === 'en-US' ? 'Global Search' : '全局搜索 (Search)', keywords: 'global search 全局 搜索', shortcut: fmtShortcut('⌘⇧F'), run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'search' })); } },
            { id: 'ws-symbols', group: 'File', label: locale === 'en-US' ? 'Search Workspace Symbols (#symbol)' : '搜索工作区符号 (#symbol)', keywords: 'workspace symbol 符号', shortcut: fmtShortcut('⌘T'), run: () => { setQuickOpenPrefix('#'); setQuickOpenVisible(true); } },
            { id: 'fold-all', group: 'File', label: locale === 'en-US' ? 'Fold All Code Blocks' : '折叠全部代码块 (Fold All)', keywords: 'fold all 折叠', shortcut: fmtShortcut('⌘K ⌘0'), run: () => setEditorAction({ type: 'foldAll', nonce: Date.now() }) },
            { id: 'unfold-all', group: 'File', label: locale === 'en-US' ? 'Unfold All Code Blocks' : '展开全部代码块 (Unfold All)', keywords: 'unfold all 展开', shortcut: fmtShortcut('⌘K ⌘J'), run: () => setEditorAction({ type: 'unfoldAll', nonce: Date.now() }) },
            { id: 'wrap', group: 'View', label: settings.wordWrap ? (locale === 'en-US' ? 'Disable Word Wrap' : '关闭自动换行') : (locale === 'en-US' ? 'Enable Word Wrap' : '开启自动换行'), keywords: 'word wrap 换行', run: () => void handleUpdateSettings({ wordWrap: !settings.wordWrap }) },
            { id: 'sticky', group: 'View', label: settings.stickyScroll ? (locale === 'en-US' ? 'Disable Sticky Scroll' : '关闭代码吸顶 (Sticky Scroll)') : (locale === 'en-US' ? 'Enable Sticky Scroll' : '开启代码吸顶 (Sticky Scroll)'), keywords: 'sticky scroll 吸顶', run: () => void handleUpdateSettings({ stickyScroll: !settings.stickyScroll }) },
            { id: 'autosave', group: 'File', label: settings.autoSave ? (locale === 'en-US' ? 'Disable Auto Save' : '关闭自动保存') : (locale === 'en-US' ? 'Enable Auto Save' : '开启自动保存'), keywords: 'auto save 自动保存', run: () => void handleUpdateSettings({ autoSave: !settings.autoSave }) },
          ]}
          onClose={() => setQuickOpenVisible(false)}
          onSelect={(item) => handleOpenFile(item.absPath, item.repoPath, item.repoColor, item.line, undefined, undefined, false)}
          onSelectSplit={(item, dir) => handleOpenFile(item.absPath, item.repoPath, item.repoColor, item.line, 'secondary', dir, false)}
          onSelectWorkspaceSymbol={(sym) => {
            const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(sym.absPath, r.repo.path))?.repo;
            handleOpenFile(sym.absPath, matchedRepo?.path, matchedRepo?.color, sym.line, undefined, undefined, false);
          }}
          onJumpLine={(line) => {
            const pane = currentRuntime.focusedPane;
            const list = pane === 'secondary' ? currentRuntime.splitTabs : currentRuntime.tabs;
            const key = pane === 'secondary' ? currentRuntime.splitActiveTabKey : currentRuntime.activeTabKey;
            const tab = list.find((x) => x.key === key);
            if (tab) handleOpenFile(tab.absPath, tab.repoPath, tab.repoColor, line, pane);
          }}
        />
      )}

      {settingsOpen && (
        <ErrorBoundary name="设置抽屉" compact>
          <SettingsDrawer
            locale={locale}
            settings={settings}
            isDark={isDark}
            onToggleThemeReveal={handleToggleThemeReveal}
            onOpenShortcuts={() => {
              setSettingsOpen(false);
              setShortcutsOpen(true);
            }}
            activeProject={activeProject}
            onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
            onResetSettings={async () => {
              try {
                const res = await bridge.callTool<{ state: PersistedState }>('agy_reset_settings', {});
                if (res.state) setPersisted(res.state);
                showToast('已恢复所有设置为默认值', 'success');
              } catch (err) {
                showToast(err instanceof Error ? err.message : String(err), 'error');
              }
            }}
            onRequestConfirm={setConfirmRequest}
            onToast={showToast}
            onAddRoot={() => {
              setSettingsOpen(false);
              setAddModalMode('append-root');
              setPathInput('');
              setAddModalOpen(true);
            }}
            onRemoveRoot={(dirPath) => {
              if (!activeProject) return;
              setConfirmRequest({
                title: '确认移除项目目录',
                message: `确定将目录 "${dirPath}" 从项目 "${activeProject.name}" 中移除吗？（不会删除本地磁盘文件）`,
                confirmLabel: '确认移除',
                danger: false,
                onConfirm: async () => {
                  try {
                    const res = await bridge.callTool<{ state: PersistedState }>('agy_remove_root', {
                      projectId: activeProject.id,
                      dirPath,
                    });
                    if (res.state) {
                      setPersisted(res.state);
                      await refreshProjectSnapshot(activeProject.id, true);
                    }
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : String(err), 'error');
                  }
                },
              });
            }}
            onClose={() => setSettingsOpen(false)}
          />
        </ErrorBoundary>
      )}

      {/* Cursor-style Anchor Peek Popover (no full-screen backdrop) */}
      {defPicker &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            class="peek-popover"
            style={{ left: `${defPicker.x}px`, top: `${defPicker.y}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="peek-header">
              <span>
                {defPicker.mode === 'references'
                  ? '引用'
                  : defPicker.mode === 'implementation'
                    ? '实现'
                    : defPicker.mode === 'typeDefinition'
                      ? '类型定义'
                      : '定义'}
                {defPicker.symbol ? ` · ${defPicker.symbol}` : ''} ({defPicker.locations.length})
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                {defPicker.symbol && activeProject && (
                  <button
                    class="icon-btn"
                    style={{ width: 'auto', padding: '0 6px', fontSize: '10.5px', height: '20px' }}
                    data-tip="在全局搜索面板中展开全部结果"
                    onClick={() => {
                      const sym = defPicker.symbol!;
                      setDefPicker(null);
                      setSidebarCollapsed(false);
                      updateProjectRuntime(activeProject.id, (cur) => ({
                        ...cur,
                        activity: 'search',
                        queryPreset: { query: sym, nonce: Date.now() },
                      }));
                    }}
                  >
                    在搜索中打开
                  </button>
                )}
                <button class="icon-btn" style={{ width: '20px', height: '20px' }} onClick={() => setDefPicker(null)}>
                  <XIcon size={11} />
                </button>
              </div>
            </div>
            <div class="peek-list">
              {defPicker.locations.map((loc, i) => (
                <button
                  key={`${loc.absPath}:${loc.line}:${i}`}
                  class={`peek-item ${i === defPicker.selectedIdx ? 'selected' : ''}`}
                  onMouseEnter={() => setDefPicker((prev) => (prev ? { ...prev, selectedIdx: i } : null))}
                  onClick={() => {
                    setDefPicker(null);
                    if (activeProject) {
                      const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(loc.absPath, r.repo.path))?.repo;
                      pushNavHistory({
                        projectId: activeProject.id,
                        absPath: loc.absPath,
                        line: loc.line,
                        repoPath: matchedRepo?.path,
                        repoColor: matchedRepo?.color,
                      });
                      handleOpenFile(loc.absPath, matchedRepo?.path, matchedRepo?.color, loc.line, undefined, undefined, false, loc.col);
                    }
                  }}
                >
                  <span class="def-hover-path">{loc.relPath}:{loc.line}</span>
                  <span class="def-hover-code" style={{ fontSize: '11px', opacity: 0.9 }}>{loc.preview}</span>
                </button>
              ))}
            </div>
            {(() => {
              const activeLoc = defPicker.locations[defPicker.selectedIdx];
              const ctxLines = activeLoc?.contextLines;
              if (!activeLoc || !ctxLines || ctxLines.length === 0) return null;
              return (
                <div class="peek-code-preview">
                  {ctxLines.map((cl) => (
                    <div key={cl.line} class={`peek-code-line ${cl.line === activeLoc.line ? 'target' : ''}`}>
                      <span class="peek-code-ln">{cl.line}</span>
                      <span>{cl.text}</span>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>,
          document.body,
        )}

      {mruSwitcher?.open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="mru-switcher-backdrop" onClick={() => setMruSwitcher(null)}>
            <div class="mru-switcher-card" onClick={(e) => e.stopPropagation()}>
              <div class="mru-switcher-header">
                <span>切换标签页 (⌃Tab)</span>
                <span class="kbd">松开 ⌃ 确认</span>
              </div>
              <div class="mru-switcher-list">
                {mruSwitcher.items.map((tb, idx) => (
                  <button
                    key={tb.key}
                    type="button"
                    class={`mru-switcher-item ${idx === mruSwitcher.selectedIdx ? 'selected' : ''}`}
                    onMouseEnter={() => setMruSwitcher((prev) => (prev ? { ...prev, selectedIdx: idx } : null))}
                    onClick={() => {
                      setMruSwitcher(null);
                      if (activeProject) {
                        updateProjectRuntime(activeProject.id, (rt) =>
                          mruSwitcher.pane === 'secondary'
                            ? { ...rt, splitActiveTabKey: tb.key }
                            : { ...rt, activeTabKey: tb.key },
                        );
                      }
                    }}
                  >
                    <span class="mru-switcher-name">{tb.fileName}</span>
                    <span class="mru-switcher-path">{tb.relPath}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {zenMode && (
        <button
          type="button"
          class="zen-exit-pill"
          onClick={() => setZenMode(false)}
          title="退出禅模式 (Esc Esc)"
        >
          退出禅模式 (Esc Esc)
        </button>
      )}

      {historyModal && (
        <div class="modal-backdrop" onClick={() => setHistoryModal(null)}>
          <div
            class="modal-card history-modal"
            style={{ width: 'min(760px, 92vw)', maxHeight: '82vh', display: 'flex', flexDirection: 'column' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="modal-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
              <strong style={{ fontSize: '13.5px' }}>
                {historyModal.kind === 'local' ? '本地时间线 (Local History)' : 'Git 文件历史 (--follow)'} · {historyModal.relPath}
              </strong>
              <button type="button" class="btn-ghost" onClick={() => setHistoryModal(null)}>✕</button>
            </div>
            {historyModal.compareDiff ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minHeight: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px' }}>
                  <span>{historyModal.compareDiff.title}</span>
                  <button
                    type="button"
                    class="btn-ghost"
                    onClick={() => setHistoryModal((m) => (m ? { ...m, compareDiff: null } : null))}
                  >
                    ← 返回列表
                  </button>
                </div>
                {(() => {
                  const leftLines = (historyModal.compareDiff.leftText || '').split('\n');
                  const rightLines = (historyModal.compareDiff.rightText || '').split('\n');
                  const maxLen = Math.max(leftLines.length, rightLines.length);
                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, flex: 1, minHeight: 0, overflow: 'auto', fontSize: '11.5px', fontFamily: 'var(--font-mono)' }}>
                      <div style={{ border: '1px solid var(--border)', borderRadius: 6, overflow: 'auto', padding: '4px 0' }}>
                        {Array.from({ length: maxLen }, (_, idx) => {
                          const l = leftLines[idx];
                          const r = rightLines[idx];
                          const changed = l !== r;
                          const bg = changed && l !== undefined ? 'rgba(248, 81, 73, 0.16)' : undefined;
                          return (
                            <div key={idx} style={{ display: 'flex', gap: 8, padding: '0 8px', background: bg, whiteSpace: 'pre-wrap', wordBreak: 'break-all', minHeight: '1.4em' }}>
                              <span style={{ opacity: 0.45, minWidth: 28, textAlign: 'right', userSelect: 'none' }}>{l !== undefined ? idx + 1 : ''}</span>
                              <span>{l ?? ''}</span>
                            </div>
                          );
                        })}
                      </div>
                      <div style={{ border: '1px solid var(--border)', borderRadius: 6, overflow: 'auto', padding: '4px 0' }}>
                        {Array.from({ length: maxLen }, (_, idx) => {
                          const l = leftLines[idx];
                          const r = rightLines[idx];
                          const changed = l !== r;
                          const bg = changed && r !== undefined ? 'rgba(46, 160, 67, 0.18)' : undefined;
                          return (
                            <div key={idx} style={{ display: 'flex', gap: 8, padding: '0 8px', background: bg, whiteSpace: 'pre-wrap', wordBreak: 'break-all', minHeight: '1.4em' }}>
                              <span style={{ opacity: 0.45, minWidth: 28, textAlign: 'right', userSelect: 'none' }}>{r !== undefined ? idx + 1 : ''}</span>
                              <span>{r ?? ''}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
              </div>
            ) : historyModal.loading ? (
              <div style={{ padding: 20, fontSize: '12.5px', opacity: 0.7 }}>正在加载历史记录…</div>
            ) : historyModal.kind === 'local' ? (
              historyModal.localEntries.length === 0 ? (
                <div style={{ padding: 20, fontSize: '12.5px', opacity: 0.7 }}>暂无本地历史快照（每次保存文件且内容变化时自动记录）。</div>
              ) : (
                <div style={{ overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {historyModal.localEntries.map((entry) => (
                    <div
                      key={entry.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '8px 10px',
                        border: '1px solid var(--border)',
                        borderRadius: 6,
                        fontSize: '12px',
                      }}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span>{new Date(entry.timestamp).toLocaleString()}</span>
                        <span style={{ fontSize: '11px', opacity: 0.65 }}>{entry.size} B · {entry.id}</span>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          class="btn-ghost"
                          onClick={async () => {
                            try {
                              const [snapRes, curRes] = await Promise.all([
                                bridge.callTool<{ content: string }>('agy_history_read', {
                                  absPath: historyModal.absPath,
                                  id: entry.id,
                                }),
                                bridge.callTool<{ file?: { content?: string } }>('agy_fs_read_file', {
                                  absPath: historyModal.absPath,
                                }).catch(() => ({ file: { content: '' } })),
                              ]);
                              setHistoryModal((m) =>
                                m
                                  ? {
                                      ...m,
                                      compareDiff: {
                                        title: `左侧：${new Date(entry.timestamp).toLocaleString()}  vs  右侧：当前磁盘版本`,
                                        leftText: snapRes.content ?? '',
                                        rightText: curRes.file?.content ?? '',
                                      },
                                    }
                                  : null,
                              );
                            } catch (err) {
                              showToast(err instanceof Error ? err.message : String(err), 'error');
                            }
                          }}
                        >
                          与当前对比
                        </button>
                        <button
                          type="button"
                          class="btn-primary"
                          onClick={() => {
                            setConfirmRequest({
                              title: '恢复本地历史版本',
                              message: `确定将 ${historyModal.relPath} 恢复到 ${new Date(entry.timestamp).toLocaleString()} 的快照吗？（当前内容会先自动备份到历史时间线）`,
                              confirmLabel: '恢复',
                              onConfirm: async () => {
                                try {
                                  await bridge.callTool('agy_history_restore', {
                                    absPath: historyModal.absPath,
                                    id: entry.id,
                                  });
                                  showToast('已恢复到此版本', 'success');
                                  setHistoryModal(null);
                                  triggerReloadOpenEditors();
                                  if (activeProject) void refreshProjectSnapshot(activeProject.id);
                                } catch (err) {
                                  showToast(err instanceof Error ? err.message : String(err), 'error');
                                }
                              },
                            });
                          }}
                        >
                          恢复到此版本
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : historyModal.gitCommits.length === 0 ? (
              <div style={{ padding: 20, fontSize: '12.5px', opacity: 0.7 }}>暂无 Git 提交历史。</div>
            ) : (
              <div style={{ overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                {historyModal.gitCommits.map((c) => {
                  const histRelPath = c.filePath || historyModal.relPath;
                  return (
                    <div
                      key={c.hash}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '8px 10px',
                        border: '1px solid var(--border)',
                        borderRadius: 6,
                        fontSize: '12px',
                      }}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          <code style={{ marginRight: 6 }}>{c.shortHash}</code>
                          {c.subject}
                        </span>
                        <span style={{ fontSize: '11px', opacity: 0.65 }}>
                          {c.author} · {c.date}
                          {c.filePath && c.filePath !== historyModal.relPath ? ` · ${c.filePath}` : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        class="btn-ghost"
                        onClick={() => {
                          if (!activeProject || !historyModal.repoPath) return;
                          const matchedRepo = currentRuntime.snapshot?.repos.find((r) => r.repo.path === historyModal.repoPath)?.repo;
                          openEditorTab(activeProject.id, {
                            key: `diff:commit:${c.hash}:${historyModal.absPath}`,
                            kind: 'diff',
                            absPath: historyModal.absPath,
                            relPath: histRelPath,
                            fileName: histRelPath.split('/').pop() || histRelPath,
                            repoPath: historyModal.repoPath,
                            repoName: matchedRepo?.name,
                            repoColor: matchedRepo?.color,
                            diffMode: 'branch',
                            commitHash: c.hash,
                          });
                          setHistoryModal(null);
                        }}
                      >
                        Diff 对比
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {externalDropOver && (
        <div class="external-drop-overlay">
          <div class="external-drop-card">
            <div class="external-drop-title">松开以预览 / 编辑拖入的文件</div>
            <div class="external-drop-sub">支持多文件：代码、PDF、图片、音频、视频、字体、ZIP、Office 文档及任意二进制 Hex 检视</div>
          </div>
        </div>
      )}

      <ShortcutsModal
        open={shortcutsOpen}
        locale={locale}
        onClose={() => setShortcutsOpen(false)}
        entries={([
          { id: 'quick-open', group: 'nav', labelZh: '快速打开文件', labelEn: 'Quick Open File', keys: fmtShortcut('⌘P'), onTrigger: () => { if (activeProject) { setQuickOpenPrefix(''); setQuickOpenVisible(true); } } },
          { id: 'cmd-palette', group: 'nav', labelZh: '命令面板', labelEn: 'Command Palette', keys: fmtShortcut('⌘⇧P'), onTrigger: () => { if (activeProject) { setQuickOpenPrefix('>'); setQuickOpenVisible(true); } } },
          { id: 'ws-sym', group: 'nav', labelZh: '工作区符号搜索', labelEn: 'Workspace Symbols', keys: fmtShortcut('⌘T'), onTrigger: () => { if (activeProject) { setQuickOpenPrefix('#'); setQuickOpenVisible(true); } } },
          { id: 'global-search', group: 'nav', labelZh: '跨仓库全局搜索', labelEn: 'Global Search', keys: fmtShortcut('⌘⇧F'), onTrigger: () => { if (activeProject) { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'search' })); } } },
          { id: 'goto-line', group: 'nav', labelZh: '跳转到指定行', labelEn: 'Go to Line', keys: fmtShortcut('⌃G') },
          { id: 'save', group: 'editor', labelZh: '保存当前文件', labelEn: 'Save File', keys: fmtShortcut('⌘S') },
          { id: 'goto-def', group: 'editor', labelZh: '跳转到定义 / 引用', labelEn: 'Go to Definition / References', keys: 'F12 / ⌘Click' },
          { id: 'peek-def', group: 'editor', labelZh: '原地悬浮预览定义', labelEn: 'Peek Definition Inline', keys: '⌥F12' },
          { id: 'goto-impl', group: 'editor', labelZh: '跳转到接口实现', labelEn: 'Go to Implementation', keys: fmtShortcut('⌘F12') },
          { id: 'quick-fix', group: 'editor', labelZh: '快速修复 / 自动导入', labelEn: 'Quick Fix / Auto Import', keys: fmtShortcut('⌘.') },
          { id: 'find-local', group: 'editor', labelZh: '当前文件查找 / 替换', labelEn: 'Find / Replace in File', keys: `${fmtShortcut('⌘F')} / ${fmtShortcut('⌥⌘F')}` },
          { id: 'bookmark', group: 'editor', labelZh: '切换 / 跳转行书签', labelEn: 'Toggle / Jump Bookmarks', keys: '⌥⌘K / ⌥⌘N' },
          { id: 'tab-mru', group: 'nav', labelZh: 'MRU 快捷切换标签', labelEn: 'MRU Tab Switcher', keys: '⌃Tab / ⌘1-9' },
          { id: 'find-refs', group: 'editor', labelZh: '查找全部引用', labelEn: 'Find All References', keys: '⇧F12' },
          { id: 'rename', group: 'editor', labelZh: '重命名符号', labelEn: 'Rename Symbol', keys: 'F2' },
          { id: 'format', group: 'editor', labelZh: '格式化文档', labelEn: 'Format Document', keys: fmtShortcut('⌥⇧F') },
          { id: 'multi-cursor', group: 'editor', labelZh: '选中下一个相同词', labelEn: 'Select Next Occurrence', keys: fmtShortcut('⌘D') },
          { id: 'diff-file-nav', group: 'diff', labelZh: '上 / 下一个修改文件', labelEn: 'Prev / Next Changed File', keys: '⌥↑ / ⌥↓' },
          { id: 'diff-hunk-nav', group: 'diff', labelZh: '上 / 下一个变更块', labelEn: 'Prev / Next Diff Hunk', keys: '⇧⌥F5 / ⌥F5' },
          { id: 'diff-stage', group: 'diff', labelZh: '暂存当前变更块', labelEn: 'Stage Current Hunk', keys: fmtShortcut('⌘⌥S') },
          { id: 'diff-revert', group: 'diff', labelZh: '撤销当前变更块', labelEn: 'Revert Current Hunk', keys: fmtShortcut('⌘⌥Z') },
          { id: 'focus-term', group: 'workbench', labelZh: '编辑器 ↔ 终端焦点切换', labelEn: 'Switch Editor ↔ Terminal Focus', keys: '⌃`' },
          { id: 'toggle-term', group: 'workbench', labelZh: '打开 / 收起底部终端', labelEn: 'Toggle Terminal Panel', keys: fmtShortcut('⌘J'), onTrigger: () => { setBottomTab('terminal'); setTerminalOpen((v) => !v); } },
          { id: 'toggle-sidebar', group: 'workbench', labelZh: '展开 / 收起侧边栏', labelEn: 'Toggle Sidebar', keys: fmtShortcut('⌘B'), onTrigger: () => setSidebarCollapsed((v) => !v) },
          { id: 'problems', group: 'workbench', labelZh: '打开诊断问题面板', labelEn: 'Open Problems Panel', keys: fmtShortcut('⌘⇧M'), onTrigger: () => openBottomTab('problems') },
          { id: 'zen', group: 'workbench', labelZh: '切换禅模式', labelEn: 'Toggle Zen Mode', keys: fmtShortcut('⌘K Z'), onTrigger: () => setZenMode((v) => !v) },
          { id: 'shortcuts', group: 'workbench', labelZh: '打开快捷键速查卡', labelEn: 'Keyboard Shortcuts', keys: fmtShortcut('⌘K ⌘S') },
        ] as ShortcutEntry[])}
      />

      <ContextCartDrawer
        open={contextCartOpen}
        locale={locale}
        items={contextPills}
        problemCount={Object.values(diagnosticsByFile).reduce((sum, g) => sum + g.diagnostics.length, 0)}
        changeCount={(currentRuntime.snapshot?.repos || []).reduce((sum, r) => sum + r.changes.length + r.staged.length + r.conflicts.length, 0)}
        repoCount={currentRuntime.snapshot?.repos.length ?? 0}
        hasTerminalError={Boolean(terminalLatestError)}
        onExtractTypes={async () => {
          const targetPath = focusedTab && (focusedTab.kind === 'edit' || focusedTab.kind === 'diff') ? focusedTab.absPath : null;
          if (!targetPath) {
            showToast('请先打开一个代码文件再抽取引用类型', 'info');
            return;
          }
          try {
            const res = await bridge.callTool<{ summary?: string; filesIncluded?: string[] }>('agy_extract_type_context', {
              absPath: targetPath,
            });
            if (!res.summary) {
              showToast('当前文件未检测到可抽取的 TypeScript/JS 类型签名', 'info');
              return;
            }
            const base = targetPath.split(/[\\/]/).pop() || targetPath;
            await bridge.attachContextPill(`Types (${base}, ${res.filesIncluded?.length || 1} files)`, res.summary);
            setContextPills(bridge.getContextPills());
            showToast(`已抽取 ${res.filesIncluded?.length || 1} 个文件的紧凑类型签名`, 'success');
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), 'error');
          }
        }}
        onBuildCrossRepoLink={async () => {
          if (!activeProject) return;
          const repos = currentRuntime.snapshot?.repos || [];
          const changedRepos = repos.filter((r) => r.changes.length + r.staged.length + r.conflicts.length > 0);
          if (changedRepos.length === 0) {
            showToast('当前多仓库均无未提交改动', 'info');
            return;
          }
          const sections: string[] = [
            `[多仓库联调同步上下文 · 项目 ${activeProject.name}]`,
            '请结合以下改动仓库的接口/契约变化，核对并同步更新关联仓库的调用方与类型定义：',
          ];
          for (const r of changedRepos) {
            try {
              const res = await bridge.callTool<{ markdown?: string }>('agy_git_ai_diff_summary', {
                repoPath: r.repo.path,
              });
              sections.push(`### 仓库 ${r.repo.name} (${r.repo.branch})\n${res.markdown || ''}`);
            } catch {
              const files = [...r.staged, ...r.changes].map((f) => `- ${f.relPath}`).join('\n');
              sections.push(`### 仓库 ${r.repo.name} (${r.repo.branch})\n${files}`);
            }
          }
          await bridge.attachContextPill(`多仓联调 (${changedRepos.map((r) => r.repo.name).join(' + ')})`, sections.join('\n\n'));
          setContextPills(bridge.getContextPills());
          showToast('已生成多仓联调上下文并装入篮子', 'success');
        }}
        onStartSessionHandoff={handleStartSessionHandoff}
        onAddDiffSummary={async () => {
          if (!activeProject) return;
          const repos = currentRuntime.snapshot?.repos || [];
          const lines: string[] = [];
          for (const r of repos) {
            const total = r.changes.length + r.staged.length + r.conflicts.length;
            if (total === 0) continue;
            try {
              const res = await bridge.callTool<{ markdown?: string }>('agy_git_ai_diff_summary', {
                repoPath: r.repo.path,
              });
              if (res.markdown) lines.push(res.markdown);
            } catch {
              const fList = [...r.staged, ...r.changes].map((f) => `- ${f.relPath}`).join('\n');
              lines.push(`Repo ${r.repo.name} (${r.repo.branch}):\n${fList}`);
            }
          }
          if (lines.length === 0) {
            showToast('当前工作区暂无未提交变更', 'info');
            return;
          }
          await bridge.attachContextPill(`Working Diff (${activeProject.name})`, lines.join('\n\n'));
          setContextPills(bridge.getContextPills());
          showToast('已将当前工作区 Diff 摘要装入上下文篮', 'success');
        }}
        onAddProblems={() => {
          const allDiags = Object.values(diagnosticsByFile).flatMap((g) =>
            g.diagnostics.map((d) => `[${d.severity.toUpperCase()}] ${g.relPath}:${d.line}:${d.col} ${d.message}`),
          );
          if (allDiags.length === 0) {
            showToast('当前无诊断问题', 'info');
            return;
          }
          void bridge.attachContextPill(`Problems (${allDiags.length})`, allDiags.slice(0, 60).join('\n')).then(() => {
            setContextPills(bridge.getContextPills());
            showToast(`已装入 ${Math.min(60, allDiags.length)} 条诊断报错`, 'success');
          });
        }}
        onAddTerminalError={() => {
          if (!terminalLatestError) return;
          void bridge.attachContextPill(terminalLatestError.label, terminalLatestError.text).then(() => {
            setContextPills(bridge.getContextPills());
            showToast('已装入终端末段报错日志', 'success');
          });
        }}
        onRemoveItem={(label) => {
          void bridge.removeContextPill(label);
          setContextPills(bridge.getContextPills());
        }}
        onClearAll={() => {
          void bridge.clearContextPills();
          setContextPills([]);
        }}
        onToggleItemMode={async (item, mode) => {
          const raw = bridge.getContextPillRaw(item.label);
          const fullText = raw?.fullText || item.text;
          if (mode === 'full') {
            await bridge.updateContextPillContent(item.label, {
              text: fullText,
              mode: 'full',
            });
            setContextPills(bridge.getContextPills());
            return;
          }
          let sigText = raw?.signatureText;
          if (!sigText) {
            const absPath = raw?.absPath || detectCartItemFilePath(item);
            if (absPath) {
              try {
                const res = await bridge.callTool<{ summary?: string }>('agy_extract_type_context', { absPath });
                if (res?.summary && res.summary.trim().length > 0) {
                  sigText = res.summary.trim();
                }
              } catch {
                // fallback to local compact signature extractor
              }
            }
            if (!sigText) {
              sigText = extractCompactSignaturesFromSource(fullText);
            }
          }
          await bridge.updateContextPillContent(item.label, {
            text: sigText,
            mode: 'signatures',
            signatureText: sigText,
          });
          setContextPills(bridge.getContextPills());
        }}
        onSendCombined={async (prompt, clearAfterSend) => {
          try {
            await bridge.sendMessageToAI(prompt, false);
            if (clearAfterSend) {
              await bridge.clearContextPills();
              setContextPills([]);
            }
            showToast(`已携带 ${contextPills.length} 项上下文发送给当前对话`, 'success');
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), 'error');
          }
        }}
        onClose={() => setContextCartOpen(false)}
      />

      {/* Custom In-App Confirmation Dialog (replaces blocked window.confirm) */}
      <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />

      {toast && (
        <div class={`toast ${toast.type}`}>
          <span>{toast.msg}</span>
          {toast.action && (
            <button
              class="toast-action-btn"
              onClick={() => {
                const fn = toast.action?.onClick;
                setToast(null);
                if (toastTimer.current) {
                  window.clearTimeout(toastTimer.current);
                  toastTimer.current = null;
                }
                fn?.();
              }}
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
      <GlobalTooltip />
    </div>
  );
}
