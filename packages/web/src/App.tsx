import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import {
  DEFAULT_SETTINGS,
  type ActivityTab,
  type EditorFeatureSettings,
  type GitChangedFile,
  type PersistedState,
  type ProjectSnapshot,
  type ProjectTabConfig,
} from '@shared/types';
import { bridge } from './api';
import { ActivityBar } from './components/ActivityBar';
import { CodeEditor } from './components/CodeEditor';
import { DiffEditor } from './components/DiffEditor';
import { EditorTabs, type OpenEditorTab } from './components/EditorTabs';
import { FileTree } from './components/FileTree';
import { ProjectTabs, type ProjectBadgeInfo } from './components/ProjectTabs';
import { QuickOpen } from './components/QuickOpen';
import { SearchPanel } from './components/SearchPanel';
import { SettingsDrawer } from './components/SettingsDrawer';
import { SourceControl } from './components/SourceControl';
import { StatusBar } from './components/StatusBar';
import { WelcomeView } from './components/WelcomeView';
import { t } from './i18n';

interface ProjectRuntimeCache {
  tabs: OpenEditorTab[];
  activeTabKey: string | null;
  activity: ActivityTab;
  snapshot: ProjectSnapshot | null;
  folderScopePreset?: { includePath: string; nonce: number } | null;
}

export function App(): JSX.Element {
  const [persisted, setPersisted] = useState<PersistedState>({
    version: 1,
    projects: [],
    activeProjectId: null,
    settings: { ...DEFAULT_SETTINGS },
  });
  const [booting, setBooting] = useState(true);
  const [hostTheme, setHostTheme] = useState<'dark' | 'light'>('dark');
  const [connected, setConnected] = useState(false);

  // Per-project live workspace state (preserved when switching top project tabs)
  const [runtimeByProject, setRuntimeByProject] = useState<Record<string, ProjectRuntimeCache>>({});
  const [sidebarWidth, setSidebarWidth] = useState(280);
  const [cursorInfo, setCursorInfo] = useState({ line: 1, col: 1, lang: '' });

  // Modals & drawers
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addModalMode, setAddModalMode] = useState<'new-project' | 'append-root'>('new-project');
  const [pathInput, setPathInput] = useState('');
  const [busyAdd, setBusyAdd] = useState(false);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: 'info' | 'success' | 'error' } | null>(null);

  const toastTimer = useRef<number | null>(null);
  const revRef = useRef<string>('');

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
    ? (runtimeByProject[activeProject.id] ?? {
        tabs: [],
        activeTabKey: null,
        activity: 'files',
        snapshot: null,
      })
    : { tabs: [], activeTabKey: null, activity: 'files', snapshot: null };

  const updateProjectRuntime = (
    projectId: string,
    updater: (prev: ProjectRuntimeCache) => ProjectRuntimeCache,
  ) => {
    setRuntimeByProject((prev) => {
      const cur = prev[projectId] ?? {
        tabs: [],
        activeTabKey: null,
        activity: 'files' as ActivityTab,
        snapshot: null,
      };
      return { ...prev, [projectId]: updater(cur) };
    });
  };

  const refreshProjectSnapshot = async (projectId: string) => {
    try {
      const res = await bridge.callTool<{ snapshot: ProjectSnapshot }>('agy_project_snapshot', {
        projectId,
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
    const offTheme = bridge.onThemeChange((th) => setHostTheme(th));
    const offTool = bridge.onToolResult((payload) => {
      setBooting(false);
      if (payload.state) {
        setPersisted(payload.state);
        const activeId = payload.state.activeProjectId;
        if (activeId) {
          if (payload.tab) {
            updateProjectRuntime(activeId, (cur) => ({ ...cur, activity: payload.tab! }));
          }
          void refreshProjectSnapshot(activeId);
          if (payload.file) {
            const abs = payload.file;
            const fileName = abs.split(/[\\/]/).pop() || abs;
            openEditorTab(activeId, {
              key: `edit:${abs}`,
              kind: 'edit',
              absPath: abs,
              relPath: fileName,
              fileName,
            });
          }
        }
      }
    });

    bridge
      .init()
      .then(async () => {
        setHostTheme(bridge.capabilities.theme);
        setConnected(bridge.capabilities.canCallServer);
        if (bridge.capabilities.canCallServer) {
          try {
            const res = await bridge.callTool<{ state: PersistedState }>('agy_get_state');
            if (res.state) {
              setPersisted(res.state);
              if (res.state.activeProjectId) {
                void refreshProjectSnapshot(res.state.activeProjectId);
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
      offTheme();
      offTool();
    };
  }, []);

  // Load snapshot immediately on switching active project
  useEffect(() => {
    if (!activeProject || !connected) return;
    void refreshProjectSnapshot(activeProject.id);
  }, [activeProject?.id, connected]);

  // Lightweight 2s polling ONLY for the active project while visible
  useEffect(() => {
    if (!activeProject || !connected) return;
    const projectId = activeProject.id;

    const poll = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await bridge.callTool<{ rev: string; exists: boolean }>('agy_poll_rev', {
          projectId,
        });
        if (res.exists && res.rev && res.rev !== revRef.current) {
          revRef.current = res.rev;
          await refreshProjectSnapshot(projectId);
        }
      } catch {
        // ignore
      }
    };

    const timer = window.setInterval(poll, 2000);
    const onFocus = () => void poll();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [activeProject?.id, connected]);

  // Global keyboard shortcuts (with iframe Cmd+W fallback: Alt+W)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        if (activeProject) setQuickOpenVisible(true);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (activeProject) {
          updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: 'search' }));
        }
      } else if (e.altKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (activeProject && currentRuntime.activeTabKey) {
          closeEditorTab(activeProject.id, currentRuntime.activeTabKey);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeProject?.id, currentRuntime.activeTabKey]);

  const openEditorTab = (projectId: string, tab: OpenEditorTab) => {
    updateProjectRuntime(projectId, (cur) => {
      const exists = cur.tabs.find((x) => x.key === tab.key);
      if (exists) {
        return {
          ...cur,
          tabs: cur.tabs.map((x) => (x.key === tab.key ? { ...x, jumpLine: tab.jumpLine } : x)),
          activeTabKey: tab.key,
        };
      }
      return {
        ...cur,
        tabs: [...cur.tabs, tab],
        activeTabKey: tab.key,
      };
    });
  };

  const closeEditorTab = (projectId: string, key: string) => {
    updateProjectRuntime(projectId, (cur) => {
      const idx = cur.tabs.findIndex((x) => x.key === key);
      if (idx === -1) return cur;
      const nextTabs = cur.tabs.filter((x) => x.key !== key);
      let nextActive = cur.activeTabKey;
      if (cur.activeTabKey === key) {
        nextActive = nextTabs[Math.max(0, idx - 1)]?.key ?? null;
      }
      return { ...cur, tabs: nextTabs, activeTabKey: nextActive };
    });
  };

  const setTabDirty = (projectId: string, key: string, dirty: boolean) => {
    updateProjectRuntime(projectId, (cur) => ({
      ...cur,
      tabs: cur.tabs.map((x) => (x.key === key ? { ...x, dirty } : x)),
    }));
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
          await refreshProjectSnapshot(activeProject.id);
        }
      } else {
        const res = await bridge.callTool<{ project: ProjectTabConfig; state: PersistedState }>(
          'agy_add_project',
          { dirPath },
        );
        if (res.state) {
          setPersisted(res.state);
          if (res.project) await refreshProjectSnapshot(res.project.id);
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
        status === 'attached' ? `${t(locale, 'attachedPill')}: 📦 ${project.name}` : t(locale, 'copiedFallback'),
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
      unsaved: Boolean(rt?.tabs.some((tab) => tab.dirty)),
    };
  }

  const activeBadge = activeProject ? projectBadges[activeProject.id] : undefined;
  const activeEditorTab = currentRuntime.tabs.find((x) => x.key === currentRuntime.activeTabKey) ?? null;

  const activeRepoInfo = (() => {
    const snap = currentRuntime.snapshot;
    if (!snap || snap.repos.length === 0) return undefined;
    if (activeEditorTab?.repoPath) {
      return snap.repos.find((r) => r.repo.path === activeEditorTab.repoPath)?.repo ?? snap.repos[0].repo;
    }
    return snap.repos[0].repo;
  })();

  const handleOpenFile = (absPath: string, repoPath?: string, repoColor?: string, jumpLine?: number) => {
    if (!activeProject) return;
    const repo = currentRuntime.snapshot?.repos.find((r) => r.repo.path === repoPath)?.repo;
    const relPath =
      repoPath && absPath.startsWith(repoPath)
        ? absPath.slice(repoPath.length).replace(/^[\\/]/, '')
        : absPath.split(/[\\/]/).slice(-2).join('/');
    const fileName = absPath.split(/[\\/]/).pop() || absPath;
    openEditorTab(activeProject.id, {
      key: `edit:${absPath}`,
      kind: 'edit',
      absPath,
      relPath,
      fileName,
      repoPath,
      repoName: repo?.name,
      repoColor: repoColor || repo?.color,
      jumpLine,
    });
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
    updateProjectRuntime(activeProject.id, (cur) => ({
      ...cur,
      activity: 'search',
      folderScopePreset: { includePath, nonce: Date.now() },
    }));
  };

  const startResize = (e: MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(Math.max(190, Math.min(520, startW + (ev.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const openFilePaths = [...new Set(currentRuntime.tabs.map((tab) => tab.absPath))];

  return (
    <div class="agy-shell">
      {/* Top 34px Multi-Project Tab Bar */}
      <ProjectTabs
        locale={locale}
        projects={persisted.projects}
        activeProjectId={persisted.activeProjectId}
        badges={projectBadges}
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

      {/* Main Body */}
      {booting ? (
        <div class="empty-editor">Loading AGY Studio...</div>
      ) : !activeProject ? (
        <WelcomeView
          locale={locale}
          busy={busyAdd}
          onPickFolder={() => handlePickNativeFolder('new-project')}
          onAddPath={(p) => submitFolderPath(p, 'new-project')}
        />
      ) : (
        <div class="workspace-body">
          <ActivityBar
            locale={locale}
            activeTab={currentRuntime.activity}
            totalChanges={activeBadge?.changes ?? 0}
            totalConflicts={activeBadge?.conflicts ?? 0}
            onSelect={(tab) =>
              updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activity: tab }))
            }
          />

          <aside class="sidebar" style={{ width: `${sidebarWidth}px` }}>
            {currentRuntime.activity === 'files' && (
              <FileTree
                locale={locale}
                snapshot={currentRuntime.snapshot}
                activeFilePath={activeEditorTab?.absPath ?? null}
                autoReveal={settings.autoRevealFile}
                onOpenFile={(abs, rp, color) => handleOpenFile(abs, rp, color)}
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
                onRefresh={() => void refreshProjectSnapshot(activeProject.id)}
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
                onRefresh={() => refreshProjectSnapshot(activeProject.id)}
                onToast={showToast}
              />
            )}
          </aside>

          <div class="sidebar-resizer" onMouseDown={startResize} />

          <main class="editor-pane">
            {currentRuntime.tabs.length > 0 && (
              <EditorTabs
                locale={locale}
                tabs={currentRuntime.tabs}
                activeKey={currentRuntime.activeTabKey}
                onSelect={(key) =>
                  updateProjectRuntime(activeProject.id, (cur) => ({ ...cur, activeTabKey: key }))
                }
                onClose={(key) => closeEditorTab(activeProject.id, key)}
              />
            )}

            {!activeEditorTab ? (
              <div class="empty-editor">
                <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--text-primary)' }}>
                  {activeProject.name}
                </div>
                <div>
                  <span class="kbd">⌘P</span> {t(locale, 'quickOpen')} · <span class="kbd">⌘⇧F</span>{' '}
                  {t(locale, 'search')} · <span class="kbd">⌘L</span> {t(locale, 'quoteSelection')}
                </div>
              </div>
            ) : activeEditorTab.kind === 'edit' ? (
              <CodeEditor
                key={activeEditorTab.key}
                locale={locale}
                absPath={activeEditorTab.absPath}
                relPath={activeEditorTab.relPath}
                repoPath={activeEditorTab.repoPath}
                jumpLine={activeEditorTab.jumpLine}
                isDark={isDark}
                settings={settings}
                onDirtyChange={(dirty) => setTabDirty(activeProject.id, activeEditorTab.key, dirty)}
                onCursorChange={(line, col, lang) => setCursorInfo({ line, col, lang })}
                onSaved={() => void refreshProjectSnapshot(activeProject.id)}
                onOpenDiff={
                  activeEditorTab.repoPath
                    ? () =>
                        openEditorTab(activeProject.id, {
                          key: `diff:working::${activeEditorTab.absPath}`,
                          kind: 'diff',
                          absPath: activeEditorTab.absPath,
                          relPath: activeEditorTab.relPath,
                          fileName: activeEditorTab.fileName,
                          repoPath: activeEditorTab.repoPath,
                          repoName: activeEditorTab.repoName,
                          repoColor: activeEditorTab.repoColor,
                          diffMode: 'working',
                        })
                    : undefined
                }
                onToast={showToast}
              />
            ) : (
              <DiffEditor
                key={activeEditorTab.key}
                locale={locale}
                repoPath={activeEditorTab.repoPath || ''}
                relPath={activeEditorTab.relPath}
                absPath={activeEditorTab.absPath}
                mode={activeEditorTab.diffMode || 'working'}
                compareRef={activeEditorTab.compareRef}
                isDark={isDark}
                settings={settings}
                onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
                onDirtyChange={(dirty) => setTabDirty(activeProject.id, activeEditorTab.key, dirty)}
                onMutated={() => void refreshProjectSnapshot(activeProject.id)}
                onOpenSource={() =>
                  handleOpenFile(
                    activeEditorTab.absPath,
                    activeEditorTab.repoPath,
                    activeEditorTab.repoColor,
                  )
                }
                onToast={showToast}
              />
            )}
          </main>
        </div>
      )}

      {/* Bottom 24px Status Bar */}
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
              <button class="icon-btn" onClick={() => setAddModalOpen(false)}>
                ×
              </button>
            </div>
            <div class="modal-body">
              <button
                class="btn-primary"
                style={{ height: '34px' }}
                disabled={busyAdd}
                onClick={() => void handlePickNativeFolder(addModalMode)}
              >
                📁 {t(locale, 'pickFolder')}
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

      {/* Cmd+P Quick Open Modal */}
      {quickOpenVisible && activeProject && (
        <QuickOpen
          locale={locale}
          projectId={activeProject.id}
          onClose={() => setQuickOpenVisible(false)}
          onSelect={(item) => handleOpenFile(item.absPath, item.repoPath, item.repoColor)}
        />
      )}

      {/* Settings Drawer */}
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
          onRemoveRoot={async (dirPath) => {
            if (!activeProject) return;
            try {
              const res = await bridge.callTool<{ state: PersistedState }>('agy_remove_root', {
                projectId: activeProject.id,
                dirPath,
              });
              if (res.state) {
                setPersisted(res.state);
                await refreshProjectSnapshot(activeProject.id);
              }
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), 'error');
            }
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {/* Toast Notification */}
      {toast && <div class={`toast ${toast.type}`}>{toast.msg}</div>}
    </div>
  );
}
