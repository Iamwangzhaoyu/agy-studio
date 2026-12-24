import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import {
  DEFAULT_SETTINGS,
  type ActivityTab,
  type EditorFeatureSettings,
  type FileTreeNode,
  type GitChangedFile,
  type GlobalSearchMatchContext,
  type PersistedState,
  type ProjectSnapshot,
  type ProjectTabConfig,
  type SplitDirection,
  type TerminalSessionInfo,
} from '@shared/types';
import { bridge, type BootStageInfo } from './api';
import { CodeEditor } from './components/CodeEditor';
import { ConfirmDialog, type ConfirmDialogRequest } from './components/ConfirmDialog';
import { DiffEditor } from './components/DiffEditor';
import { EditorTabs, type OpenEditorTab } from './components/EditorTabs';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AGY_DRAG_MIME, FileTree, isInternalDragActive, setInternalDragActive } from './components/FileTree';
import { GlobalTooltip } from './components/GlobalTooltip';
import { FilesNavIcon, FolderIcon, GitBranchIcon, SearchNavIcon, XIcon } from './components/Icons';
import { ProjectTabs, type ProjectBadgeInfo } from './components/ProjectTabs';
import { QuickOpen } from './components/QuickOpen';
import { SearchPanel } from './components/SearchPanel';
import { SettingsDrawer } from './components/SettingsDrawer';
import { SourceControl } from './components/SourceControl';
import { StatusBar } from './components/StatusBar';
import { TerminalPanel, type TerminalGroup, type TerminalPaneState } from './components/TerminalPanel';
import { WelcomeView } from './components/WelcomeView';
import type { GlobalSearchHighlightSpec } from './extensions/cursorExtras';
import { t } from './i18n';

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
  const [sidebarWidth, setSidebarWidth] = useState(255);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [draggingSidebar, setDraggingSidebar] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [dropZone, setDropZone] = useState<DropZone>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [revealSignal, setRevealSignal] = useState(0);
  const [cursorInfo, setCursorInfo] = useState({ line: 1, col: 1, lang: '' });
  const [selectionStats, setSelectionStats] = useState({ chars: 0, count: 1 });
  const [lineEnding, setLineEnding] = useState<'LF' | 'CRLF'>('LF');
  const [lineEndingToggleNonce, setLineEndingToggleNonce] = useState(0);
  const [searchHighlight, setSearchHighlight] = useState<{ absPath: string; spec: GlobalSearchHighlightSpec } | null>(null);

  // Bottom Integrated Multi-Terminal Dock (supports create / split / close / resize)
  const [terminalOpen, setTerminalOpen] = useState(false);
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
  const [contextPills, setContextPills] = useState<Array<{ label: string; text: string }>>([]);
  const [defPicker, setDefPicker] = useState<{
    symbol?: string;
    locations: import('@shared/types').DefinitionLocation[];
  } | null>(null);
  const lastAiTsRef = useRef(0);
  const navHistoryRef = useRef<
    Array<{ projectId: string; absPath: string; line: number; repoPath?: string; repoColor?: string }>
  >([]);
  const navIdxRef = useRef(-1);
  const closedTabsRef = useRef<Record<string, OpenEditorTab[]>>({});
  const openAiFileRef = useRef<(absPath: string, workspacePaths?: string[], preferDiff?: boolean) => Promise<void>>(
    async () => {},
  );

  useEffect(() => {
    if (!connected) return;
    const poll = () => {
      if (document.hidden) return;
      void bridge
        .callTool<{ items: import('@shared/types').AgentActivityItem[]; latestTs: number }>('agy_agent_activity', {
          sinceTs: lastAiTsRef.current || undefined,
        })
        .then((res) => {
          if (res.latestTs && res.latestTs > lastAiTsRef.current) {
            const firstRun = lastAiTsRef.current === 0;
            lastAiTsRef.current = res.latestTs;
            if (res.items?.length) {
              setAiItems((prev) => {
                const seen = new Set<string>();
                const merged: import('@shared/types').AgentActivityItem[] = [];
                for (const it of [...res.items, ...prev]) {
                  if (!it?.absPath || seen.has(it.absPath)) continue;
                  seen.add(it.absPath);
                  merged.push(it);
                  if (merged.length >= 25) break;
                }
                return merged;
              });
              if (!firstRun && followAi) {
                const latestEdit = res.items.find((x) => x.action !== 'read');
                if (latestEdit) {
                  void openAiFileRef.current(latestEdit.absPath, latestEdit.workspacePaths, true);
                }
              }
            }
          }
          setContextPills(bridge.getContextPills());
        })
        .catch(() => {});
    };
    const timer = window.setInterval(poll, 2500);
    return () => window.clearInterval(timer);
  }, [connected, followAi]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: 'info' | 'success' | 'error' } | null>(null);

  useEffect(() => {
    if (!addModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAddModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [addModalOpen]);

  const splitContainerRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<number | null>(null);
  const revByProjectRef = useRef<Record<string, string>>({});
  const repoBranchesByProjectRef = useRef<Record<string, Record<string, string>>>({});
  const snapshotInFlightRef = useRef<Set<string>>(new Set());
  const lastFocusCheckRef = useRef<number>(0);
  const hydratedFromToolRef = useRef(false);

  const showToast = (msg: string, type: 'info' | 'success' | 'error' = 'info') => {
    setToast({ msg, type });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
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
    if (!forceRefresh && snapshotInFlightRef.current.has(projectId)) return;
    snapshotInFlightRef.current.add(projectId);
    try {
      const res = await bridge.callTool<{ snapshot: ProjectSnapshot }>('agy_project_snapshot', {
        projectId,
        forceRefresh,
      });
      if (res.snapshot) {
        revByProjectRef.current[projectId] = res.snapshot.rev;
        const changedBranches = recordProjectBranches(projectId, res.snapshot);
        updateProjectRuntime(projectId, (cur) => ({ ...cur, snapshot: res.snapshot }));
        if (changedBranches.length > 0) {
          setReloadNonce((n) => n + 1);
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

    bridge
      .init()
      .then(async () => {
        setHostTheme(bridge.capabilities.theme);
        setConnected(bridge.capabilities.canCallServer);
        if (bridge.capabilities.canCallServer && !hydratedFromToolRef.current && !bridge.hasInitialPayload()) {
          try {
            const hostWorkspace = bridge.getDetectedHostWorkspace();
            if (hostWorkspace) {
              setBootStage({ label: '已检测到当前项目，正在自动关联...', percent: 82, step: 2 });
              const added = await bridge.callTool<{ project: ProjectTabConfig; state: PersistedState }>(
                'agy_add_project',
                { dirPath: hostWorkspace },
              );
              if (added.state && !hydratedFromToolRef.current) {
                setPersisted(added.state);
                if (added.state.activeProjectId) {
                  void refreshProjectSnapshot(added.state.activeProjectId);
                }
                return;
              }
            }
            setBootStage({ label: '正在加载项目目录与 Git 仓库状态...', percent: 86, step: 3 });
            const res = await bridge.callTool<{
              state: PersistedState;
              initialSnapshot?: ProjectSnapshot | null;
              initialRootDirs?: Record<string, FileTreeNode[]>;
            }>('agy_get_state');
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
    };
  }, []);

  // Always refresh live branch & git status when switching active project tab
  useEffect(() => {
    if (!activeProject || !connected) return;
    void refreshProjectSnapshot(activeProject.id, false, {
      notifyBranchChange: Boolean(runtimeByProject[activeProject.id]?.snapshot),
    });
  }, [activeProject?.id, connected]);

  // Adaptive low-CPU polling + ALWAYS live-check current branch on every focus/wake-up
  useEffect(() => {
    if (!activeProject || !connected) return;
    const projectId = activeProject.id;
    let cancelled = false;
    let unchangedStreak = 0;
    let wasBlurred = false;
    let timer: number | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const delay = unchangedStreak >= 4 ? 8000 : 4000;
      timer = window.setTimeout(() => void poll(), delay);
    };

    const poll = async () => {
      if (cancelled) return;
      if (document.visibilityState !== 'visible') {
        scheduleNext();
        return;
      }
      try {
        const res = await bridge.callTool<{ rev: string; exists: boolean }>('agy_poll_rev', {
          projectId,
        });
        if (res.exists && res.rev && res.rev !== revByProjectRef.current[projectId]) {
          revByProjectRef.current[projectId] = res.rev;
          unchangedStreak = 0;
          await refreshProjectSnapshot(projectId, false, { notifyBranchChange: true });
        } else {
          unchangedStreak = Math.min(unchangedStreak + 1, 10);
        }
      } catch {
        unchangedStreak = Math.min(unchangedStreak + 1, 10);
      } finally {
        scheduleNext();
      }
    };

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
      } else if (e.key === 'Escape' && defPicker) {
        e.preventDefault();
        setDefPicker(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeProject?.id, currentRuntime.focusedPane, currentRuntime.activeTabKey, currentRuntime.splitActiveTabKey, terminalOpen, terminalGroups.length, defPicker]);

  const openEditorTab = (
    projectId: string,
    tab: OpenEditorTab,
    targetPane?: PaneId,
    direction?: SplitDirection,
  ) => {
    setRevealSignal((n) => n + 1);
    updateProjectRuntime(projectId, (cur) => {
      const pane: PaneId =
        targetPane ?? (cur.splitTabs.length > 0 ? cur.focusedPane : 'primary');
      const nextDirection = direction ?? cur.splitDirection;

      if (pane === 'secondary') {
        const exists = cur.splitTabs.find((x) => x.key === tab.key);
        return {
          ...cur,
          splitDirection: nextDirection,
          focusedPane: 'secondary',
          splitTabs: exists
            ? cur.splitTabs.map((x) => (x.key === tab.key ? { ...x, jumpLine: tab.jumpLine } : x))
            : [...cur.splitTabs, tab],
          splitActiveTabKey: tab.key,
        };
      }

      const exists = cur.tabs.find((x) => x.key === tab.key);
      return {
        ...cur,
        splitDirection: nextDirection,
        focusedPane: 'primary',
        tabs: exists
          ? cur.tabs.map((x) => (x.key === tab.key ? { ...x, jumpLine: tab.jumpLine } : x))
          : [...cur.tabs, tab],
        activeTabKey: tab.key,
      };
    });
  };

  const closeEditorTab = (projectId: string, pane: PaneId, key: string) => {
    updateProjectRuntime(projectId, (cur) => {
      if (pane === 'secondary') {
        const idx = cur.splitTabs.findIndex((x) => x.key === key);
        if (idx === -1) return cur;
        const removed = cur.splitTabs[idx];
        const stack = (closedTabsRef.current[projectId] ||= []);
        stack.push(removed);
        if (stack.length > 20) stack.shift();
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
      const stack = (closedTabsRef.current[projectId] ||= []);
      stack.push(removed);
      if (stack.length > 20) stack.shift();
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
      for (const r of removed) stack.push(r);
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
        const updated = list.map((x) => (x.key === key ? { ...x, pinned: !x.pinned } : x));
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

  const handleGotoDefinition = async (
    absPath: string,
    line: number,
    col: number,
    repoPath?: string,
    repoColor?: string,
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
      if (locs.length === 0) {
        showToast(res.symbol ? `未找到 "${res.symbol}" 的定义` : '当前光标处未解析到可跳转定义', 'info');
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
        handleOpenFile(target.absPath, matchedRepo?.path ?? repoPath, matchedRepo?.color ?? repoColor, target.line);
        return;
      }
      setDefPicker({ symbol: res.symbol, locations: locs });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleFindReferences = (word: string) => {
    if (!activeProject || !word.trim()) return;
    setSidebarCollapsed(false);
    updateProjectRuntime(activeProject.id, (cur) => ({
      ...cur,
      activity: 'search',
      queryPreset: { query: word.trim(), nonce: Date.now() },
    }));
  };

  openAiFileRef.current = async (absPath: string, workspacePaths?: string[], preferDiff = false) => {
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
        openEditorTab(targetProjectId, {
          key: `diff:working::${absPath}`,
          kind: 'diff',
          absPath,
          relPath,
          fileName,
          repoPath: matchedRepo.path,
          repoName: matchedRepo.name,
          repoColor: matchedRepo.color,
          diffMode: 'working',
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
        });
      }
      if (res.addedProject) {
        void refreshProjectSnapshot(targetProjectId, true);
      }
    } catch {
      handleOpenFile(absPath);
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
          splitDirection: direction,
          focusedPane: 'secondary',
          splitTabs: exists ? cur.splitTabs : [...cur.splitTabs, { ...tab }],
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
        ? { ...cur, splitTabs: cur.splitTabs.map((x) => (x.key === key ? { ...x, dirty } : x)) }
        : { ...cur, tabs: cur.tabs.map((x) => (x.key === key ? { ...x, dirty } : x)) },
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
      const status = await bridge.attachContextPill(`📦 ${project.name}`, lines.join('\n'));
      showToast(
        status === 'attached' ? `${t(locale, 'attachedPill')}: ${project.name}` : t(locale, 'copiedFallback'),
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleAttachPath = async (absPath: string, isDir: boolean, label: string) => {
    const text = isDir
      ? `Referenced Directory: ${absPath}\nPlease inspect files inside this directory as needed.`
      : `Referenced File: ${absPath}`;
    const status = await bridge.attachContextPill(`${isDir ? '📁' : '📄'} ${label}`, text);
    showToast(status === 'attached' ? `${t(locale, 'attachedPill')}: ${label}` : t(locale, 'copiedFallback'), 'success');
  };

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

  const activeRepoInfo = (() => {
    const snap = currentRuntime.snapshot;
    if (!snap || snap.repos.length === 0) return undefined;
    if (focusedTab?.repoPath) {
      return snap.repos.find((r) => r.repo.path === focusedTab.repoPath)?.repo ?? snap.repos[0].repo;
    }
    return snap.repos[0].repo;
  })();

  const makeFileTab = (absPath: string, repoPath?: string, repoColor?: string, jumpLine?: number): OpenEditorTab => {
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
      jumpLine,
    };
  };

  const handleOpenFile = (
    absPath: string,
    repoPath?: string,
    repoColor?: string,
    jumpLine?: number,
    targetPane?: PaneId,
    direction?: SplitDirection,
  ) => {
    if (!activeProject) return;
    openEditorTab(
      activeProject.id,
      makeFileTab(absPath, repoPath, repoColor, jumpLine),
      targetPane,
      direction,
    );
  };

  const handleOpenDiff = (
    file: GitChangedFile,
    diffMode: 'working' | 'staged' | 'branch',
    compareRef?: string,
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

  const handleToggleTerminalPanel = async () => {
    if (terminalOpen) {
      setTerminalOpen(false);
      return;
    }
    setTerminalOpen(true);
    if (terminalGroupsRef.current.length === 0 && !creatingTerminal) {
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
          ? data.tab
          : makeFileTab(data.absPath, data.repoPath, data.repoColor);

      if (zone === 'right') {
        openEditorTab(activeProject.id, tab, 'secondary', 'horizontal');
      } else if (zone === 'bottom') {
        openEditorTab(activeProject.id, tab, 'secondary', 'vertical');
      } else if (zone === 'left' || zone === 'top') {
        const nextDir: SplitDirection = zone === 'left' ? 'horizontal' : 'vertical';
        setRevealSignal((n) => n + 1);
        updateProjectRuntime(activeProject.id, (cur) => {
          // Preserve all existing primary & secondary tabs without dropping any (#5)
          const mergedSecondary: OpenEditorTab[] = [];
          const seen = new Set<string>([tab.key]);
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
        openEditorTab(activeProject.id, tab);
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
      const maxW = Math.max(260, Math.floor(window.innerWidth * 0.65));
      setSidebarWidth(Math.max(170, Math.min(maxW, startW + (ev.clientX - startX))));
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
            onBatchClose={(mode, key) => batchCloseEditorTabs(activeProject.id, pane, mode, key)}
            onTogglePin={(key) => togglePinEditorTab(activeProject.id, pane, key)}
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
          <div class="empty-editor">
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--text-primary)' }}>
              {activeProject.name}
            </div>
            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <span><span class="kbd">⌘P</span> 快速打开</span>
              <span><span class="kbd">⌘⇧F</span> 全局搜索</span>
              <span><span class="kbd">⌘L</span> 引用选区</span>
              <span><span class="kbd">⌘B</span> 折叠侧栏</span>
            </div>
            <div style={{ fontSize: '11.5px', opacity: 0.7 }}>
              提示：可将左侧文件直接拖拽到此处左/右/上/下边缘实现自定义横/竖分屏
            </div>
          </div>
        ) : activeTab.kind === 'edit' ? (
          <ErrorBoundary name="代码编辑器">
            <CodeEditor
              key={`${pane}:${activeTab.key}`}
              locale={locale}
              absPath={activeTab.absPath}
              relPath={activeTab.relPath}
              repoPath={activeTab.repoPath}
              jumpLine={activeTab.jumpLine}
              reloadNonce={reloadNonce}
              searchHighlight={searchHighlight && searchHighlight.absPath === activeTab.absPath ? searchHighlight.spec : null}
              onClearSearchHighlight={() => setSearchHighlight(null)}
              lineEndingToggleNonce={lineEndingToggleNonce}
              isDark={isDark}
              settings={settings}
              onDirtyChange={(dirty) => setTabDirty(activeProject.id, pane, activeTab.key, dirty)}
              onCursorChange={(line, col, lang) => setCursorInfo({ line, col, lang })}
              onSelectionStats={(chars, count) => setSelectionStats({ chars, count })}
              onLineEndingChange={(eol) => setLineEnding(eol)}
              onOpenSiblingFile={(siblingAbs) =>
                handleOpenFile(siblingAbs, activeTab.repoPath, activeTab.repoColor, undefined, pane)
              }
              onSaved={() => void refreshProjectSnapshot(activeProject.id)}
              onCloseSelf={() => closeEditorTab(activeProject.id, pane, activeTab.key)}
              onNavBack={() => navigateHistory(-1)}
              onNavForward={() => navigateHistory(1)}
              onGotoDefinition={(line, col) =>
                void handleGotoDefinition(activeTab.absPath, line, col, activeTab.repoPath, activeTab.repoColor)
              }
              onFindReferences={handleFindReferences}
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
              onRequestConfirm={setConfirmRequest}
              onToast={showToast}
            />
          </ErrorBoundary>
        ) : (
          <ErrorBoundary name="Diff 对比视图">
            <DiffEditor
              key={`${pane}:${activeTab.key}`}
              locale={locale}
              repoPath={activeTab.repoPath || ''}
              relPath={activeTab.relPath}
              absPath={activeTab.absPath}
              mode={activeTab.diffMode || 'working'}
              compareRef={activeTab.compareRef}
              commitHash={activeTab.commitHash}
              reloadNonce={reloadNonce}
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
              onRequestConfirm={setConfirmRequest}
              onToast={showToast}
            />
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
        const next = { ...prev };
        delete next[id];
        return next;
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  return (
    <div class="agy-shell">
      <ProjectTabs
        locale={locale}
        isDark={isDark}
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
        onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
        onToggleTerminal={() => void handleToggleTerminalPanel()}
        onToggleThemeReveal={handleToggleThemeReveal}
        onSelectProject={async (id) => {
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
        onAttachProject={(p) => void handleAttachProjectContext(p)}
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
      />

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
          onPickFolder={() => handlePickNativeFolder('new-project')}
          onAddPath={(p) => submitFolderPath(p, 'new-project')}
        />
      ) : (
        <div class="workspace-body">
          {!sidebarCollapsed && (
            <>
              <aside class="sidebar" style={{ width: `${sidebarWidth}px` }}>
                {/* Top Segmented 3-Tab Switcher ABOVE Tab Content (Zero wasted horizontal bar!) */}
                <div class="sidebar-tabs-bar" role="tablist">
                  <button
                    class={`sidebar-tab-btn ${currentRuntime.activity === 'files' ? 'active' : ''}`}
                    data-tip="文件资源管理器（浏览多仓文件树、新建与编辑）"
                    onClick={() => {
                      setRevealSignal((n) => n + 1);
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'files' }));
                    }}
                  >
                    <FilesNavIcon size={13} />
                    <span>{t(locale, 'files')}</span>
                  </button>

                  <button
                    class={`sidebar-tab-btn ${currentRuntime.activity === 'search' ? 'active' : ''}`}
                    data-tip="跨仓库全局搜索与批量替换 (⌘⇧F)"
                    onClick={() =>
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'search' }))
                    }
                  >
                    <SearchNavIcon size={13} />
                    <span>{t(locale, 'search')}</span>
                  </button>

                  <button
                    class={`sidebar-tab-btn ${currentRuntime.activity === 'changes' ? 'active' : ''}`}
                    data-tip="多仓库 Git 更改、暂存、提交与可编辑双栏 Diff（点击立即检查最新分支）"
                    onClick={() => {
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'changes' }));
                      void refreshProjectSnapshot(activeProject.id, false, { notifyBranchChange: true });
                    }}
                  >
                    <GitBranchIcon size={13} />
                    <span>{t(locale, 'changes')}</span>
                    {activeBadge && activeBadge.conflicts > 0 ? (
                      <span class="sidebar-tab-badge conflict">!{activeBadge.conflicts}</span>
                    ) : activeBadge && activeBadge.changes > 0 ? (
                      <span class="sidebar-tab-badge">
                        {activeBadge.changes > 99 ? '99+' : activeBadge.changes}
                      </span>
                    ) : null}
                  </button>
                </div>

                <ErrorBoundary name="侧边栏" compact>
                {currentRuntime.activity === 'files' && (
                  <FileTree
                    locale={locale}
                    snapshot={currentRuntime.snapshot}
                    initialRootDirs={currentRuntime.initialRootDirs}
                    activeFilePath={focusedTab?.absPath ?? null}
                    autoReveal={settings.autoRevealFile}
                    revealSignal={revealSignal}
                    onOpenFile={(abs, rp, color) => handleOpenFile(abs, rp, color)}
                    onOpenFileSplit={(abs, dir, rp, color) =>
                      handleOpenFile(abs, rp, color, undefined, 'secondary', dir)
                    }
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
                    onRequestConfirm={setConfirmRequest}
                    onToast={showToast}
                  />
                )}

                {currentRuntime.activity === 'search' && (
                  <SearchPanel
                    locale={locale}
                    projectId={activeProject.id}
                    openFilePaths={openFilePaths}
                    folderScopePreset={currentRuntime.folderScopePreset}
                    queryPreset={currentRuntime.queryPreset}
                    onOpenMatch={(ctx: GlobalSearchMatchContext) => {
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
                      handleOpenFile(ctx.absPath, ctx.repoPath, ctx.repoColor, ctx.line);
                    }}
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
                    onChangeViewMode={(m) => void handleUpdateSettings({ changesViewMode: m })}
                    onOpenDiff={handleOpenDiff}
                    onOpenSource={(abs, rp, color) => handleOpenFile(abs, rp, color)}
                    onRevealInTree={(abs) => {
                      setSidebarCollapsed(false);
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'files' }));
                      const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
                      handleOpenFile(abs, matchedRepo?.path, matchedRepo?.color);
                    }}
                    onOpenCommitDiff={(repoPath, commitHash, relPath, repoColor) => {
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
                      });
                    }}
                    onAttachPath={(abs, isDir, label) => void handleAttachPath(abs, isDir, label)}
                    onRefresh={() => refreshProjectSnapshot(activeProject.id, true)}
                    onFilesMutated={triggerReloadOpenEditors}
                    onRequestConfirm={setConfirmRequest}
                    onToast={showToast}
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
              {renderDropPreview()}
            </main>

            {(terminalOpen || terminalGroups.length > 0) && (
              <ErrorBoundary name="内置终端" compact>
                <TerminalPanel
                  locale={locale}
                  isDark={isDark}
                  visible={terminalOpen}
                  creating={creatingTerminal}
                  groups={terminalGroups}
                  activeGroupId={activeTermGroupId}
                  height={terminalHeight}
                  onStartResize={startTerminalResize}
                  onSelectGroup={(gid) => setActiveTermGroupId(gid)}
                  onFocusPane={(gid, sid) =>
                    setTerminalGroups((prev) =>
                      prev.map((g) => (g.id === gid ? { ...g, focusedSessionId: sid } : g)),
                    )
                  }
                  onNewTerminal={(cwd) => void handleOpenTerminal(cwd)}
                  onSplitTerminal={(gid, cwd) => void handleSplitTerminal(gid, cwd)}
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
                  onOpenFile={(absPath, line) => {
                    const matchedRepo = currentRuntime.snapshot?.repos.find((r) => isPathInside(absPath, r.repo.path))?.repo;
                    handleOpenFile(absPath, matchedRepo?.path, matchedRepo?.color, line);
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
        cursorLine={cursorInfo.line}
        cursorCol={cursorInfo.col}
        selectionChars={selectionStats.chars}
        selectionCount={selectionStats.count}
        lineEnding={lineEnding}
        language={cursorInfo.lang}
        connected={connected}
        tabSize={settings.tabSize}
        wordWrap={settings.wordWrap}
        contextPills={contextPills}
        onJumpLine={() => {
          if (activeProject) {
            setQuickOpenPrefix(':');
            setQuickOpenVisible(true);
          }
        }}
        onToggleLineEnding={() => setLineEndingToggleNonce((n) => n + 1)}
        onToggleTabSize={() => void handleUpdateSettings({ tabSize: settings.tabSize === 4 ? 2 : 4 })}
        onToggleWrap={() => void handleUpdateSettings({ wordWrap: !settings.wordWrap })}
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
          activeFilePath={currentRuntime.focusedPane === 'secondary'
            ? currentRuntime.splitTabs.find((x) => x.key === currentRuntime.splitActiveTabKey)?.absPath
            : currentRuntime.tabs.find((x) => x.key === currentRuntime.activeTabKey)?.absPath}
          initialPrefix={quickOpenPrefix}
          commands={[
            { id: 'search', label: '全局搜索', shortcut: '⌘⇧F', run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'search' })); } },
            { id: 'changes', label: '源代码管理 (Git)', shortcut: '⌘⇧G', run: () => { setSidebarCollapsed(false); updateProjectRuntime(activeProject.id, (c) => ({ ...c, activity: 'changes' })); } },
            { id: 'term', label: '切换底部终端', shortcut: '⌘`', run: () => void handleToggleTerminalPanel() },
            { id: 'wrap', label: '切换自动换行', run: () => void handleUpdateSettings({ wordWrap: !settings.wordWrap }) },
            { id: 'autosave', label: settings.autoSave ? '关闭自动保存' : '开启自动保存', run: () => void handleUpdateSettings({ autoSave: !settings.autoSave }) },
            { id: 'settings', label: '打开设置', run: () => setSettingsOpen(true) },
          ]}
          onClose={() => setQuickOpenVisible(false)}
          onSelect={(item) => handleOpenFile(item.absPath, item.repoPath, item.repoColor, item.line)}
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
            activeProject={activeProject}
            onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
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

      {/* Multi-definition Picker Modal */}
      {defPicker && (
        <div class="modal-backdrop" onClick={() => setDefPicker(null)}>
          <div class="modal-card" style={{ maxWidth: '520px' }} onClick={(e) => e.stopPropagation()}>
            <div class="modal-title">
              选择定义位置{defPicker.symbol ? ` · ${defPicker.symbol}` : ''} ({defPicker.locations.length})
            </div>
            <div style={{ maxHeight: '300px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {defPicker.locations.map((loc, i) => (
                <button
                  key={`${loc.absPath}:${loc.line}:${i}`}
                  class="def-picker-item"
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
                      handleOpenFile(loc.absPath, matchedRepo?.path, matchedRepo?.color, loc.line);
                    }
                  }}
                >
                  <span class="def-hover-path">{loc.relPath}:{loc.line}</span>
                  <span class="def-hover-code">{loc.preview}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Custom In-App Confirmation Dialog (replaces blocked window.confirm) */}
      <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />

      {toast && <div class={`toast ${toast.type}`}>{toast.msg}</div>}
      <GlobalTooltip />
    </div>
  );
}
