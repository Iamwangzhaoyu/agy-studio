import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import {
  DEFAULT_SETTINGS,
  type ActivityTab,
  type EditorFeatureSettings,
  type FileTreeNode,
  type GitChangedFile,
  type PersistedState,
  type ProjectSnapshot,
  type ProjectTabConfig,
  type SplitDirection,
} from '@shared/types';
import { bridge } from './api';
import { CodeEditor } from './components/CodeEditor';
import { ConfirmDialog, type ConfirmDialogRequest } from './components/ConfirmDialog';
import { DiffEditor } from './components/DiffEditor';
import { EditorTabs, type OpenEditorTab } from './components/EditorTabs';
import { AGY_DRAG_MIME, FileTree, isInternalDragActive, setInternalDragActive } from './components/FileTree';
import { GlobalTooltip } from './components/GlobalTooltip';
import { FilesNavIcon, FolderIcon, GitBranchIcon, SearchNavIcon, XIcon } from './components/Icons';
import { ProjectTabs, type ProjectBadgeInfo } from './components/ProjectTabs';
import { QuickOpen } from './components/QuickOpen';
import { SearchPanel } from './components/SearchPanel';
import { SettingsDrawer } from './components/SettingsDrawer';
import { SourceControl } from './components/SourceControl';
import { StatusBar } from './components/StatusBar';
import { WelcomeView } from './components/WelcomeView';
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

export function App(): JSX.Element {
  const [persisted, setPersisted] = useState<PersistedState>({
    version: 1,
    projects: [],
    activeProjectId: null,
    settings: { ...DEFAULT_SETTINGS },
  });
  const [booting, setBooting] = useState(true);
  const [bootStage, setBootStage] = useState('正在启动 AGY Studio...');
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
  const [cursorInfo, setCursorInfo] = useState({ line: 1, col: 1, lang: '' });

  // Modals, confirm dialog & drawers
  const [confirmRequest, setConfirmRequest] = useState<ConfirmDialogRequest | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addModalMode, setAddModalMode] = useState<'new-project' | 'append-root'>('new-project');
  const [pathInput, setPathInput] = useState('');
  const [busyAdd, setBusyAdd] = useState(false);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: 'info' | 'success' | 'error' } | null>(null);

  const splitContainerRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<number | null>(null);
  const revRef = useRef<string>('');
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
  }, [effectiveTheme]);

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

  const refreshProjectSnapshot = async (projectId: string, forceRefresh = false) => {
    try {
      const res = await bridge.callTool<{ snapshot: ProjectSnapshot }>('agy_project_snapshot', {
        projectId,
        forceRefresh,
      });
      if (res.snapshot) {
        revRef.current = res.snapshot.rev;
        updateProjectRuntime(projectId, (cur) => ({ ...cur, snapshot: res.snapshot }));
      }
    } catch {
      // ignore transient errors
    }
  };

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
            revRef.current = payload.initialSnapshot.rev;
          }
          updateProjectRuntime(activeId, (cur) => ({
            ...cur,
            activity: payload.tab ?? cur.activity,
            snapshot: payload.initialSnapshot ?? cur.snapshot,
            initialRootDirs: payload.initialRootDirs ?? cur.initialRootDirs,
          }));
          if (!payload.initialSnapshot) {
            void refreshProjectSnapshot(activeId);
          }
          if (payload.file) {
            const abs = payload.file;
            const fileName = abs.split(/[\\/]/).pop() || abs;
            openEditorTab(
              activeId,
              {
                key: `edit:${abs}`,
                kind: 'edit',
                absPath: abs,
                relPath: fileName,
                fileName,
              },
              'primary',
            );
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
            const res = await bridge.callTool<{
              state: PersistedState;
              initialSnapshot?: ProjectSnapshot | null;
              initialRootDirs?: Record<string, FileTreeNode[]>;
            }>('agy_get_state');
            if (res.state && !hydratedFromToolRef.current) {
              setPersisted(res.state);
              if (res.state.activeProjectId) {
                if (res.initialSnapshot) {
                  revRef.current = res.initialSnapshot.rev;
                  updateProjectRuntime(res.state.activeProjectId, (cur) => ({
                    ...cur,
                    snapshot: res.initialSnapshot ?? cur.snapshot,
                    initialRootDirs: res.initialRootDirs ?? cur.initialRootDirs,
                  }));
                } else {
                  void refreshProjectSnapshot(res.state.activeProjectId);
                }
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

  // Load snapshot when switching to a project without cached snapshot
  useEffect(() => {
    if (!activeProject || !connected) return;
    if (!runtimeByProject[activeProject.id]?.snapshot) {
      void refreshProjectSnapshot(activeProject.id);
    }
  }, [activeProject?.id, connected]);

  // Adaptive low-CPU polling ONLY for active project while visible & focused (4s -> 8s backoff)
  useEffect(() => {
    if (!activeProject || !connected) return;
    const projectId = activeProject.id;
    let cancelled = false;
    let unchangedStreak = 0;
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
        if (res.exists && res.rev && res.rev !== revRef.current) {
          revRef.current = res.rev;
          unchangedStreak = 0;
          await refreshProjectSnapshot(projectId);
        } else {
          unchangedStreak = Math.min(unchangedStreak + 1, 10);
        }
      } catch {
        unchangedStreak = Math.min(unchangedStreak + 1, 10);
      } finally {
        scheduleNext();
      }
    };

    const onFocus = () => {
      unchangedStreak = 0;
      if (timer) window.clearTimeout(timer);
      void poll();
    };

    scheduleNext();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [activeProject?.id, connected]);

  // Global keyboard shortcuts in CAPTURE phase (intercepts Cmd+W so it closes current tab instead of closing Antigravity!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const keyLower = e.key.toLowerCase();
      const isW = keyLower === 'w' || e.code === 'KeyW';

      if ((mod && !e.shiftKey && !e.altKey && isW) || (e.altKey && !mod && isW)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!activeProject) return;
        const pane = currentRuntime.focusedPane;
        const key = pane === 'secondary' ? currentRuntime.splitActiveTabKey : currentRuntime.activeTabKey;
        if (key) {
          closeEditorTab(activeProject.id, pane, key);
        }
        return;
      }

      if (mod && (keyLower === 'p' || e.code === 'KeyP')) {
        e.preventDefault();
        if (activeProject) setQuickOpenVisible(true);
      } else if (mod && e.shiftKey && (keyLower === 'f' || e.code === 'KeyF')) {
        e.preventDefault();
        if (activeProject) {
          setSidebarCollapsed(false);
          updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'search' }));
        }
      } else if (mod && (keyLower === 'b' || e.code === 'KeyB')) {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeProject?.id, currentRuntime.focusedPane, currentRuntime.activeTabKey, currentRuntime.splitActiveTabKey]);

  const openEditorTab = (
    projectId: string,
    tab: OpenEditorTab,
    targetPane?: PaneId,
    direction?: SplitDirection,
  ) => {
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
    setPersisted((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } }));
    try {
      const res = await bridge.callTool<{ state: PersistedState }>('agy_update_settings', { patch });
      if (res.state) setPersisted(res.state);
    } catch {
      // keep optimistic UI
    }
  };

  // Circular Reveal Theme Switch (Note #8)
  const handleToggleThemeReveal = (e: MouseEvent) => {
    const nextTheme = isDark ? 'light' : 'dark';
    const nextSyntax =
      nextTheme === 'light' && settings.syntaxTheme.includes('dark')
        ? 'github-light-default'
        : nextTheme === 'dark' && settings.syntaxTheme.includes('light')
          ? 'github-dark-default'
          : settings.syntaxTheme;

    const apply = () => {
      void handleUpdateSettings({ theme: nextTheme, syntaxTheme: nextSyntax });
    };

    const doc = document as Document & { startViewTransition?: (cb: () => void) => void };
    if (typeof doc.startViewTransition === 'function') {
      const x = e.clientX;
      const y = e.clientY;
      const r = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
      );
      document.documentElement.style.setProperty('--reveal-x', `${x}px`);
      document.documentElement.style.setProperty('--reveal-y', `${y}px`);
      document.documentElement.style.setProperty('--reveal-r', `${Math.ceil(r)}px`);
      doc.startViewTransition(apply);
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
      repoPath && absPath.startsWith(repoPath)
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
      } else if (zone === 'left') {
        updateProjectRuntime(activeProject.id, (cur) => {
          const existingPrimary = cur.tabs;
          const nextSecondary =
            cur.splitTabs.length > 0 ? cur.splitTabs : existingPrimary;
          const nextSecActive =
            cur.splitTabs.length > 0 ? cur.splitActiveTabKey : cur.activeTabKey;
          return {
            ...cur,
            splitDirection: 'horizontal',
            tabs: [tab],
            activeTabKey: tab.key,
            splitTabs: nextSecondary.filter((x) => x.key !== tab.key),
            splitActiveTabKey: nextSecActive,
            focusedPane: 'primary',
          };
        });
      } else if (zone === 'top') {
        updateProjectRuntime(activeProject.id, (cur) => {
          const existingPrimary = cur.tabs;
          const nextSecondary =
            cur.splitTabs.length > 0 ? cur.splitTabs : existingPrimary;
          const nextSecActive =
            cur.splitTabs.length > 0 ? cur.splitActiveTabKey : cur.activeTabKey;
          return {
            ...cur,
            splitDirection: 'vertical',
            tabs: [tab],
            activeTabKey: tab.key,
            splitTabs: nextSecondary.filter((x) => x.key !== tab.key),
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
    setDraggingSidebar(true);
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      const maxW = Math.max(260, Math.floor(window.innerWidth * 0.65));
      setSidebarWidth(Math.max(170, Math.min(maxW, startW + (ev.clientX - startX))));
    };
    const onUp = () => {
      setDraggingSidebar(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Drag split-editor pane divider (supports both horizontal & vertical!)
  const startSplitResize = (e: MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    setDraggingSplit(true);
    const rect = container.getBoundingClientRect();
    const isVertical = currentRuntime.splitDirection === 'vertical';
    const onMove = (ev: MouseEvent) => {
      const ratio = isVertical
        ? (ev.clientY - rect.top) / Math.max(1, rect.height)
        : (ev.clientX - rect.left) / Math.max(1, rect.width);
      setSplitRatio(Math.max(0.2, Math.min(0.8, ratio)));
    };
    const onUp = () => {
      setDraggingSplit(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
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
            onSelect={(key) =>
              updateProjectRuntime(activeProject.id, (cur) =>
                pane === 'secondary'
                  ? { ...cur, splitActiveTabKey: key, focusedPane: 'secondary' }
                  : { ...cur, activeTabKey: key, focusedPane: 'primary' },
              )
            }
            onClose={(key) => closeEditorTab(activeProject.id, pane, key)}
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
          <CodeEditor
            key={`${pane}:${activeTab.key}`}
            locale={locale}
            absPath={activeTab.absPath}
            relPath={activeTab.relPath}
            repoPath={activeTab.repoPath}
            jumpLine={activeTab.jumpLine}
            reloadNonce={reloadNonce}
            isDark={isDark}
            settings={settings}
            onDirtyChange={(dirty) => setTabDirty(activeProject.id, pane, activeTab.key, dirty)}
            onCursorChange={(line, col, lang) => setCursorInfo({ line, col, lang })}
            onSaved={() => void refreshProjectSnapshot(activeProject.id)}
            onCloseSelf={() => closeEditorTab(activeProject.id, pane, activeTab.key)}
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
        ) : (
          <DiffEditor
            key={`${pane}:${activeTab.key}`}
            locale={locale}
            repoPath={activeTab.repoPath || ''}
            relPath={activeTab.relPath}
            absPath={activeTab.absPath}
            mode={activeTab.diffMode || 'working'}
            compareRef={activeTab.compareRef}
            reloadNonce={reloadNonce}
            isDark={isDark}
            settings={settings}
            onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
            onDirtyChange={(dirty) => setTabDirty(activeProject.id, pane, activeTab.key, dirty)}
            onMutated={() => {
              void refreshProjectSnapshot(activeProject.id);
              triggerReloadOpenEditors();
            }}
            onOpenSource={() =>
              handleOpenFile(activeTab.absPath, activeTab.repoPath, activeTab.repoColor, undefined, pane)
            }
            onCloseSelf={() => closeEditorTab(activeProject.id, pane, activeTab.key)}
            onRequestConfirm={setConfirmRequest}
            onToast={showToast}
          />
        )}
      </div>
    );
  };

  return (
    <div class="agy-shell">
      <ProjectTabs
        locale={locale}
        isDark={isDark}
        sidebarCollapsed={sidebarCollapsed}
        projects={persisted.projects}
        activeProjectId={persisted.activeProjectId}
        badges={projectBadges}
        onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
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
        onCloseProject={async (id) => {
          try {
            const res = await bridge.callTool<{ state: PersistedState }>('agy_remove_project', {
              projectId: id,
            });
            if (res.state) setPersisted(res.state);
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err), 'error');
          }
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
          <div class="agy-boot-spinner" />
          <div>{bootStage}</div>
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
                    onClick={() =>
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'files' }))
                    }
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
                    data-tip="多仓库 Git 更改、暂存、提交与可编辑双栏 Diff"
                    onClick={() =>
                      updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'changes' }))
                    }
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

                {currentRuntime.activity === 'files' && (
                  <FileTree
                    locale={locale}
                    snapshot={currentRuntime.snapshot}
                    initialRootDirs={currentRuntime.initialRootDirs}
                    activeFilePath={focusedTab?.absPath ?? null}
                    autoReveal={settings.autoRevealFile}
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
                    onAttachPath={(abs, isDir, label) => void handleAttachPath(abs, isDir, label)}
                    onAddFolderToProject={() => {
                      setAddModalMode('append-root');
                      setPathInput('');
                      setAddModalOpen(true);
                    }}
                    onRefresh={() => void refreshProjectSnapshot(activeProject.id, true)}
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
                    onOpenMatch={(abs, line, rp, color) => handleOpenFile(abs, rp, color, line)}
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
                    onChangeViewMode={(m) => void handleUpdateSettings({ changesViewMode: m })}
                    onOpenDiff={handleOpenDiff}
                    onAttachPath={(abs, isDir, label) => void handleAttachPath(abs, isDir, label)}
                    onRefresh={() => refreshProjectSnapshot(activeProject.id, true)}
                    onFilesMutated={triggerReloadOpenEditors}
                    onRequestConfirm={setConfirmRequest}
                    onToast={showToast}
                  />
                )}
              </aside>

              <div
                class={`sidebar-resizer ${draggingSidebar ? 'dragging' : ''}`}
                data-tip="左右拖拽调整侧边栏宽度"
                onMouseDown={startSidebarResize}
              />
            </>
          )}

          {/* Multi-file Drag-to-Split Editor Stage (Horizontal & Vertical! Capture phase prevents CodeMirror drop insertion!) */}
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
        </div>
      )}

      <StatusBar
        activeRepo={activeRepoInfo}
        totalRepos={currentRuntime.snapshot?.repos.length ?? 0}
        cursorLine={cursorInfo.line}
        cursorCol={cursorInfo.col}
        language={cursorInfo.lang}
        connected={connected}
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
          onClose={() => setQuickOpenVisible(false)}
          onSelect={(item) => handleOpenFile(item.absPath, item.repoPath, item.repoColor)}
        />
      )}

      {settingsOpen && (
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
      )}

      {/* Custom In-App Confirmation Dialog (replaces blocked window.confirm) */}
      <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />

      {toast && <div class={`toast ${toast.type}`}>{toast.msg}</div>}
      <GlobalTooltip />
    </div>
  );
}
