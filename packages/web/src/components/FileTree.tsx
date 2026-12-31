import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { AgentActivityItem, FileTreeNode, GitFileStatusCode, Locale, ProjectScriptItem, ProjectSnapshot, SymbolItem } from '@shared/types';
import { bridge, copyToClipboard, isImeComposing } from '../api';
import { t } from '../i18n';
import { setCrossWindowFileDrag } from '../utils/crossDrag';
import { fmtShortcut } from '../utils/platform';
import { computeVirtualWindow, findOwningRepo } from '../utils/universalFilePreview';
import { CompactActionMenu, type CompactActionItem } from './CompactActionMenu';
import type { ConfirmDialogRequest } from './ConfirmDialog';
import {
  ChevronIcon,
  CollapseFoldersIcon,
  CopyIcon,
  DiffIcon,
  ExternalIcon,
  EyeIcon,
  FileIcon,
  FilePlusIcon,
  FolderIcon,
  FolderPlusIcon,
  LockIcon,
  PencilIcon,
  RefreshIcon,
  SearchNavIcon,
  SplitHIcon,
  SplitVIcon,
  TerminalIcon,
  TrashIcon,
  XIcon,
} from './Icons';

export const AGY_DRAG_MIME = 'application/x-agy-studio-item';

let internalDragActive = false;
export function setInternalDragActive(active: boolean): void {
  internalDragActive = active;
}
export function isInternalDragActive(): boolean {
  return internalDragActive;
}

const TREE_ROW_HEIGHT = 22;
const VIRTUAL_THRESHOLD = 120;

interface Props {
  locale: Locale;
  snapshot: ProjectSnapshot | null;
  initialRootDirs?: Record<string, FileTreeNode[]>;
  activeFilePath: string | null;
  revealSignal?: number;
  autoReveal: boolean;
  compactFolders?: boolean;
  initialExpandedDirs?: string[];
  onExpandedDirsChange?: (dirs: string[]) => void;
  onOpenFile: (absPath: string, repoPath?: string, repoColor?: string, opts?: { preview?: boolean }) => void;
  onOpenFileSplit: (
    absPath: string,
    direction: 'horizontal' | 'vertical',
    repoPath?: string,
    repoColor?: string,
  ) => void;
  onOpenDiff: (absPath: string, relPath: string, repoPath: string, repoName: string, repoColor: string) => void;
  onCompareFiles?: (leftAbsPath: string, rightAbsPath: string) => void;
  onOpenLocalHistory?: (absPath: string, relPath: string) => void;
  onOpenGitFileHistory?: (repoPath: string, relPath: string, absPath: string) => void;
  onJumpToLine?: (line: number) => void;
  onFindInFolder: (includePath: string) => void;
  onOpenTerminal: (dirPath: string) => void;
  onOpenExternalTerminal: (dirPath: string) => void;
  onAttachPath: (absPath: string, isDir: boolean, label: string) => void;
  onAddFolderToProject: () => void;
  onRefresh: () => void;
  aiItems?: AgentActivityItem[];
  protectedPaths?: string[];
  onToggleProtectedPath?: (absPath: string) => void;
  pinnedFiles?: string[];
  onTogglePinFile?: (absPath: string) => void;
  onRunScript?: (script: ProjectScriptItem) => void;
  pinnedScriptKeys?: string[];
  onTogglePinScript?: (script: ProjectScriptItem) => void;
  onEntryDeleted: (absPath: string, isDir: boolean) => void;
  onEntryRenamed: (oldPath: string, newPath: string, isDir: boolean) => void;
  onRequestConfirm: (req: ConfirmDialogRequest) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function isPathInside(targetPath: string, rootPath: string): boolean {
  if (!targetPath || !rootPath) return false;
  const normRoot = rootPath.replace(/[\\/]+$/, '');
  return (
    targetPath === normRoot ||
    targetPath.startsWith(`${normRoot}/`) ||
    targetPath.startsWith(`${normRoot}\\`)
  );
}

interface ContextMenuState {
  x: number;
  y: number;
  absPath: string;
  relFromProject: string;
  relFromRepo: string;
  name: string;
  isDir: boolean;
  isRoot: boolean;
  parentDir: string;
  repoPath?: string;
  repoName?: string;
  repoColor?: string;
}

interface FlatTreeItem {
  absPath: string;
  name: string;
  isDir: boolean;
  isRoot: boolean;
  parentDir: string;
  repoPath?: string;
  repoColor?: string;
}

interface ClipboardState {
  absPath: string;
  isDir: boolean;
  mode: 'copy' | 'cut';
}

export function FileTree({
  locale,
  snapshot,
  initialRootDirs,
  activeFilePath,
  revealSignal = 0,
  autoReveal,
  compactFolders = true,
  initialExpandedDirs,
  onExpandedDirsChange,
  onOpenFile,
  onOpenFileSplit,
  onOpenDiff,
  onCompareFiles,
  onOpenLocalHistory,
  onOpenGitFileHistory,
  onJumpToLine,
  onFindInFolder,
  onOpenTerminal,
  onOpenExternalTerminal,
  onAttachPath,
  onAddFolderToProject,
  onRefresh,
  aiItems = [],
  protectedPaths = [],
  onToggleProtectedPath,
  pinnedFiles = [],
  onTogglePinFile,
  onRunScript,
  pinnedScriptKeys = [],
  onTogglePinScript,
  onEntryDeleted,
  onEntryRenamed,
  onRequestConfirm,
  onToast,
}: Props): JSX.Element {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const expandedRef = useRef<Record<string, boolean>>({});
  expandedRef.current = expanded;
  const lastProjectIdRef = useRef<string | undefined>(undefined);
  const lastSavedExpandedRef = useRef<string>('');
  const [childrenMap, setChildrenMap] = useState<Record<string, FileTreeNode[]>>(
    () => initialRootDirs ?? {},
  );
  const childrenMapRef = useRef<Record<string, FileTreeNode[]>>(childrenMap);
  childrenMapRef.current = childrenMap;
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(520);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const [showIgnored, setShowIgnored] = useState(false);
  const [creatingIn, setCreatingIn] = useState<{
    dir: string;
    isDir: boolean;
    repoPath?: string;
    repoColor?: string;
  } | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<'name' | 'mtime' | 'ext'>('name');
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const [showFilter, setShowFilter] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [filterHighlightOnly, setFilterHighlightOnly] = useState(false);
  const [compareSource, setCompareSource] = useState<string | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineSymbols, setOutlineSymbols] = useState<SymbolItem[]>([]);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [scripts, setScripts] = useState<ProjectScriptItem[]>([]);

  useEffect(() => {
    const projectId = snapshot?.project.id;
    if (!projectId) {
      setScripts([]);
      return;
    }
    let cancelled = false;
    void bridge
      .callTool<{ scripts: ProjectScriptItem[] }>('agy_fs_list_scripts', { projectId })
      .then((res) => {
        if (!cancelled) setScripts(res.scripts || []);
      })
      .catch(() => {
        if (!cancelled) setScripts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [snapshot?.project.id, snapshot?.rev]);

  const aiModifiedMap = useMemo(() => {
    const map = new Map<string, { label: string; action: 'edit' | 'create' | 'read'; heat: 'hot' | 'warm' | 'cool' }>();
    const now = Date.now();
    for (const item of aiItems) {
      if (!item.absPath || !item.ts) continue;
      const ageMs = now - item.ts;
      if (ageMs < 0 || ageMs > 30 * 60 * 1000) continue;
      const key = item.absPath.replace(/\\/g, '/');
      if (map.has(key)) continue;
      const mins = Math.floor(ageMs / 60000);
      const heat: 'hot' | 'warm' | 'cool' = ageMs <= 2 * 60 * 1000 ? 'hot' : ageMs <= 10 * 60 * 1000 ? 'warm' : 'cool';
      const prefix = item.action === 'read' ? '刚读' : '刚改';
      map.set(key, {
        label: mins < 1 ? prefix : `${prefix} · ${mins}m`,
        action: item.action,
        heat,
      });
    }
    return map;
  }, [aiItems]);

  const isPathProtected = (absPath: string): boolean => {
    if (protectedPaths.length === 0) return false;
    return protectedPaths.some((p) => isPathInside(absPath, p));
  };

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setViewportHeight(el.clientHeight || 520);
    const ro = new ResizeObserver(() => {
      setViewportHeight(el.clientHeight || 520);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!outlineOpen || !activeFilePath) {
      if (!activeFilePath) setOutlineSymbols([]);
      return;
    }
    let cancelled = false;
    setOutlineLoading(true);
    void bridge
      .callTool<{ symbols: SymbolItem[] }>('agy_fs_list_symbols', { absPath: activeFilePath })
      .then((res) => {
        if (!cancelled) setOutlineSymbols(res.symbols || []);
      })
      .catch(() => {
        if (!cancelled) setOutlineSymbols([]);
      })
      .finally(() => {
        if (!cancelled) setOutlineLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [outlineOpen, activeFilePath, snapshot?.rev]);

  const statusEntries: Array<{ path: string; status: GitFileStatusCode }> = [];
  const repoList: Array<{ path: string; name: string; color: string; branch: string }> = [];
  const repoByExactPath = new Map<string, { path: string; name: string; color: string; branch: string }>();

  if (snapshot) {
    for (const r of snapshot.repos) {
      const entry = { path: r.repo.path, name: r.repo.name, color: r.repo.color, branch: r.repo.branch };
      repoList.push(entry);
      repoByExactPath.set(r.repo.path.replace(/[\\/]+$/, ''), entry);
      for (const f of r.conflicts) statusEntries.push({ path: f.absPath, status: 'U' });
      for (const f of r.staged) {
        statusEntries.push({ path: f.absPath, status: f.indexStatus === ' ' ? 'M' : f.indexStatus });
      }
      for (const f of r.changes) {
        statusEntries.push({
          path: f.absPath,
          status: f.untracked ? '?' : (f.worktreeStatus === ' ' ? 'M' : f.worktreeStatus),
        });
      }
    }
  }

  // Strictly use snapshot.project.roots so parent folders containing sub-repos remain visible
  const rawRootPaths = snapshot
    ? (snapshot.project.roots && snapshot.project.roots.length > 0
        ? snapshot.project.roots
        : [...snapshot.repos.map((r) => r.repo.path), ...snapshot.nonGitRoots])
    : [];

  const roots = rawRootPaths.map((rootPath) => {
    const norm = rootPath.replace(/[\\/]+$/, '');
    const exactRepo = repoByExactPath.get(norm);
    const owning = exactRepo ?? findOwningRepo(rootPath, repoList);
    const name = exactRepo?.name || rootPath.split(/[\\/]/).pop() || rootPath;
    return {
      path: rootPath,
      name,
      repoPath: owning?.path,
      repoName: owning?.name || name,
      color: owning?.color || '#94a3b8',
      branch: exactRepo?.branch,
      isExactRepo: !!exactRepo,
    };
  });

  const loadDir = async (
    dirPath: string,
    repoPath?: string,
    repoColor?: string,
    ignoredFlag = showIgnored,
  ) => {
    try {
      const owning = repoPath ? undefined : findOwningRepo(dirPath, repoList);
      const effRepoPath = repoPath ?? owning?.path;
      const effRepoColor = repoColor ?? owning?.color;
      const res = await bridge.callTool<{ nodes: FileTreeNode[] }>('agy_fs_list_dir', {
        dirPath,
        repoPath: effRepoPath,
        repoColor: effRepoColor,
        showIgnored: ignoredFlag,
        statusEntries,
      });
      setChildrenMap((prev) => ({ ...prev, [dirPath]: res.nodes || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  // Stem-only selection when rename input opens (dotfiles select full name)
  useEffect(() => {
    if (!renamingPath) return;
    requestAnimationFrame(() => {
      const el = renameInputRef.current;
      if (!el) return;
      el.focus();
      const val = el.value;
      const lastDot = val.lastIndexOf('.');
      if (lastDot > 0) {
        el.setSelectionRange(0, lastDot);
      } else {
        el.select();
      }
    });
  }, [renamingPath]);

  useEffect(() => {
    if (!initialRootDirs) return;
    setChildrenMap((prev) => ({ ...initialRootDirs, ...prev }));
  }, [initialRootDirs]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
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
  }, [ctxMenu]);

  // Persist expanded directory paths (debounced, capped at 50)
  useEffect(() => {
    if (!snapshot || !onExpandedDirsChange) return;
    const openDirs = Object.entries(expanded)
      .filter(([, isOpen]) => isOpen)
      .map(([dir]) => dir)
      .slice(0, 50);
    const key = `${snapshot.project.id}:${openDirs.join('|')}`;
    if (key === lastSavedExpandedRef.current) return;
    const timer = window.setTimeout(() => {
      lastSavedExpandedRef.current = key;
      onExpandedDirsChange(openDirs);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [expanded, snapshot?.project.id]);

  useEffect(() => {
    if (!snapshot) return;
    const switchedProject = lastProjectIdRef.current !== snapshot.project.id;
    lastProjectIdRef.current = snapshot.project.id;

    let baseExpanded: Record<string, boolean>;
    if (switchedProject) {
      baseExpanded = {};
      if (initialExpandedDirs && initialExpandedDirs.length > 0) {
        for (const d of initialExpandedDirs.slice(0, 50)) {
          baseExpanded[d] = true;
        }
      }
      setChildrenMap(initialRootDirs ? { ...initialRootDirs } : {});
      setCreatingIn(null);
      setRenamingPath(null);
      setFocusedPath(null);
      setFilterText('');
      setScrollTop(0);
    } else {
      baseExpanded = { ...expandedRef.current };
    }

    for (const r of roots) {
      if (baseExpanded[r.path] === undefined) baseExpanded[r.path] = true;
    }
    setExpanded(baseExpanded);

    const queue: Array<{ dir: string; repoPath?: string; color?: string }> = [];
    for (const r of roots) {
      if (baseExpanded[r.path]) {
        if (switchedProject && !showIgnored && initialRootDirs && initialRootDirs[r.path]) {
          setChildrenMap((prev) => ({ ...prev, [r.path]: initialRootDirs[r.path] }));
        } else {
          queue.push({ dir: r.path, repoPath: r.repoPath, color: r.color });
        }
      }
      for (const [dir, isOpen] of Object.entries(baseExpanded)) {
        if (isOpen && dir !== r.path && (dir.startsWith(r.path + '/') || dir.startsWith(r.path + '\\'))) {
          const owning = findOwningRepo(dir, repoList);
          queue.push({ dir, repoPath: owning?.path ?? r.repoPath, color: owning?.color ?? r.color });
        }
      }
    }
    let cancelled = false;
    void (async () => {
      const BATCH = 3;
      for (let i = 0; i < queue.length; i += BATCH) {
        if (cancelled) break;
        const slice = queue.slice(i, i + BATCH);
        await Promise.all(slice.map((item) => loadDir(item.dir, item.repoPath, item.color, showIgnored)));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [snapshot?.project.id, snapshot?.rev, showIgnored]);

  const expandAncestorsFor = async (targetAbsPath: string) => {
    const sortedRoots = [...roots].sort((a, b) => b.path.length - a.path.length);
    const matchedRoot = sortedRoots.find((r) => isPathInside(targetAbsPath, r.path));
    if (!matchedRoot) return;
    const normRoot = matchedRoot.path.replace(/[\\/]+$/, '');
    const sep = matchedRoot.path.includes('\\') && !matchedRoot.path.includes('/') ? '\\' : '/';
    const rel = targetAbsPath.slice(normRoot.length).replace(/^[\\/]/, '');
    const parts = rel ? rel.split(/[\\/]/).filter(Boolean) : [];
    const toExpand: string[] = [matchedRoot.path];
    let cur = normRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = `${cur}${sep}${parts[i]}`;
      toExpand.push(cur);
    }
    setExpanded((prev) => {
      const next = { ...prev };
      for (const p of toExpand) next[p] = true;
      return next;
    });
    for (const p of toExpand) {
      if (!childrenMapRef.current[p]) {
        const owning = findOwningRepo(p, repoList);
        await loadDir(p, owning?.path ?? matchedRoot.repoPath, owning?.color ?? matchedRoot.color, showIgnored);
      }
    }
    requestAnimationFrame(() => {
      rowRefs.current.get(targetAbsPath)?.scrollIntoView({ block: 'nearest' });
    });
  };

  useEffect(() => {
    if (!autoReveal || !activeFilePath || !snapshot) return;
    setFocusedPath(activeFilePath);
    void expandAncestorsFor(activeFilePath);
  }, [activeFilePath, autoReveal, revealSignal, snapshot?.project.id]);

  const toggleDir = (dirPath: string, repoPath?: string, repoColor?: string) => {
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen) void loadDir(dirPath, repoPath, repoColor, showIgnored);
  };

  const collapseAllFolders = () => {
    const rootSet = new Set(roots.map((r) => r.path));
    const hasOpenSubDir = Object.entries(expandedRef.current).some(
      ([dir, open]) => open && !rootSet.has(dir),
    );
    const next: Record<string, boolean> = {};
    if (roots.length === 1 && hasOpenSubDir) next[roots[0].path] = true;
    else for (const r of roots) next[r.path] = false;
    setExpanded(next);
  };

  const startCreateIn = (dir: string, isDir: boolean, repoPath?: string, repoColor?: string) => {
    setExpanded((prev) => ({ ...prev, [dir]: true }));
    if (!childrenMap[dir]) void loadDir(dir, repoPath, repoColor, showIgnored);
    setCreatingIn({ dir, isDir, repoPath, repoColor });
    setNewName('');
  };

  const computeIncludePath = (absPath: string, rootName: string, rootPath: string): string => {
    if (absPath === rootPath) return `./${rootName}`;
    const sub = absPath.slice(rootPath.length).replace(/^[\\/]/, '').replace(/\\/g, '/');
    return `./${rootName}/${sub}`;
  };

  const openMenu = (e: MouseEvent, info: Omit<ContextMenuState, 'x' | 'y'>) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 230;
    const menuH = info.isDir ? 380 : 350;
    let x = e.clientX;
    let y = e.clientY;
    if (x + menuW > window.innerWidth - 8) x = Math.max(8, x - menuW);
    if (y + menuH > window.innerHeight - 8) y = Math.max(8, window.innerHeight - menuH - 8);
    setCtxMenu({ ...info, x: Math.max(8, x), y: Math.max(8, y) });
  };

  const handleCreateSubmit = async (e: Event, repoPath?: string, repoColor?: string) => {
    e.preventDefault();
    if (!creatingIn || !newName.trim()) return;
    try {
      const rawName = newName.trim();
      const res = await bridge.callTool<{ absPath: string }>('agy_fs_create', {
        parentDir: creatingIn.dir,
        name: rawName,
        isDir: creatingIn.isDir,
      });
      const parent = creatingIn.dir;
      const isDir = creatingIn.isDir;
      setCreatingIn(null);
      setNewName('');
      await loadDir(parent, repoPath, repoColor, showIgnored);
      if (res.absPath) {
        if (rawName.includes('/')) await expandAncestorsFor(res.absPath);
        if (!isDir) onOpenFile(res.absPath, repoPath, repoColor);
      }
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleRenameSubmit = async (
    e: Event,
    absPath: string,
    parentDir: string,
    isDir: boolean,
    repoPath?: string,
    repoColor?: string,
  ) => {
    e.preventDefault();
    if (!renameValue.trim()) {
      setRenamingPath(null);
      return;
    }
    try {
      const res = await bridge.callTool<{ absPath: string }>('agy_fs_rename', {
        absPath,
        newName: renameValue.trim(),
      });
      setRenamingPath(null);
      if (res.absPath && res.absPath !== absPath) {
        onEntryRenamed(absPath, res.absPath, isDir);
      }
      await loadDir(parentDir, repoPath, repoColor, showIgnored);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleMoveIntoDir = async (srcAbsPath: string, destDir: string, isDir = false) => {
    if (!srcAbsPath || !destDir || srcAbsPath === destDir || isPathInside(destDir, srcAbsPath)) return;
    const baseName = srcAbsPath.split(/[\\/]/).pop() || '';
    const srcParent = srcAbsPath.slice(0, srcAbsPath.lastIndexOf('/'));
    if (srcParent === destDir) return;
    const newPath = `${destDir.replace(/\/$/, '')}/${baseName}`;
    try {
      const res = await bridge.callTool<{ absPath: string }>('agy_fs_rename', {
        absPath: srcAbsPath,
        newName: newPath,
      });
      if (res.absPath) onEntryRenamed(srcAbsPath, res.absPath, isDir);
      await Promise.all([loadDir(srcParent), loadDir(destDir)]);
      onRefresh();
      onToast(`已移动到 ${destDir.split('/').pop()}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handlePasteInto = async (destDir: string, repoPath?: string, repoColor?: string) => {
    if (!clipboard) return;
    try {
      if (clipboard.mode === 'copy') {
        const res = await bridge.callTool<{ absPath: string }>('agy_fs_copy_entry', {
          srcAbsPath: clipboard.absPath,
          destDirPath: destDir,
        });
        await loadDir(destDir, repoPath, repoColor, showIgnored);
        if (res.absPath) onToast('已复制粘贴', 'success');
      } else {
        await handleMoveIntoDir(clipboard.absPath, destDir, clipboard.isDir);
        setClipboard(null);
      }
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleDuplicate = async (absPath: string, parentDir: string, repoPath?: string, repoColor?: string) => {
    try {
      const res = await bridge.callTool<{ absPath: string }>('agy_fs_copy_entry', {
        srcAbsPath: absPath,
        destDirPath: parentDir,
      });
      await loadDir(parentDir, repoPath, repoColor, showIgnored);
      if (res.absPath) onToast(`已创建副本: ${res.absPath.split('/').pop()}`, 'success');
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const requestDelete = (
    absPath: string,
    parentDir: string,
    name: string,
    isDir: boolean,
    repoPath?: string,
    repoColor?: string,
  ) => {
    onRequestConfirm({
      title: '确认移至废纸篓',
      message: isDir
        ? `确定将文件夹 "${name}" 移至废纸篓吗？`
        : `确定将文件 "${name}" 移至废纸篓吗？`,
      detail: absPath,
      confirmLabel: '移至废纸篓',
      danger: true,
      onConfirm: async () => {
        try {
          const res = await bridge.callTool<{ ok?: boolean; trashedTo?: string; trashed?: boolean }>('agy_fs_delete', { absPath, permanent: false });
          onEntryDeleted(absPath, isDir);
          setSelectedPaths((prev) => prev.filter((p) => p !== absPath));
          await loadDir(parentDir, repoPath, repoColor, showIgnored);
          onRefresh();
          onToast(res?.trashedTo || res?.trashed ? `已移至废纸篓: ${name}` : `已删除 ${name}`, 'info');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('EXDEV') || msg.includes('跨分区')) {
            onRequestConfirm({
              title: '跨分区无法移至废纸篓',
              message: `"${name}" 位于跨分区卷，无法直接移入废纸篓。是否改为永久删除？此操作不可撤销。`,
              detail: absPath,
              confirmLabel: '永久删除',
              danger: true,
              onConfirm: async () => {
                try {
                  await bridge.callTool('agy_fs_delete', { absPath, permanent: true });
                  onEntryDeleted(absPath, isDir);
                  setSelectedPaths((prev) => prev.filter((p) => p !== absPath));
                  await loadDir(parentDir, repoPath, repoColor, showIgnored);
                  onRefresh();
                  onToast(`已永久删除: ${name}`, 'info');
                } catch (e2) {
                  onToast(e2 instanceof Error ? e2.message : String(e2), 'error');
                }
              },
            });
          } else {
            onToast(msg, 'error');
          }
        }
      },
    });
  };

  const requestBatchDelete = (paths: string[]) => {
    if (paths.length === 0) return;
    onRequestConfirm({
      title: `批量移至废纸篓 (${paths.length} 项)`,
      message: `确定将选中的 ${paths.length} 个文件/文件夹移至废纸篓吗？`,
      detail: paths.slice(0, 6).join('\n') + (paths.length > 6 ? `\n…等 ${paths.length} 项` : ''),
      confirmLabel: '全部移至废纸篓',
      danger: true,
      onConfirm: async () => {
        const parents = new Set<string>();
        let okCount = 0;
        for (const p of paths) {
          try {
            await bridge.callTool('agy_fs_delete', { absPath: p, permanent: false });
            const isDir = flatItems.find((i) => i.absPath === p)?.isDir ?? false;
            onEntryDeleted(p, isDir);
            const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
            if (idx > 0) parents.add(p.slice(0, idx));
            okCount++;
          } catch (err) {
            onToast(err instanceof Error ? err.message : String(err), 'error');
          }
        }
        setSelectedPaths([]);
        for (const dir of parents) await loadDir(dir, undefined, undefined, showIgnored);
        onRefresh();
        if (okCount > 0) onToast(`已移至废纸篓 ${okCount} 项`, 'info');
      },
    });
  };

  const sortNodes = (nodes: FileTreeNode[]): FileTreeNode[] => {
    const copy = [...nodes];
    copy.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (sortMode === 'mtime') {
        const diff = (b.mtimeMs || 0) - (a.mtimeMs || 0);
        if (diff !== 0) return diff;
      } else if (sortMode === 'ext' && !a.isDir && !b.isDir) {
        const ea = a.name.includes('.') ? a.name.slice(a.name.lastIndexOf('.') + 1).toLowerCase() : '';
        const eb = b.name.includes('.') ? b.name.slice(b.name.lastIndexOf('.') + 1).toLowerCase() : '';
        if (ea !== eb) return ea.localeCompare(eb);
      }
      return a.name.localeCompare(b.name);
    });
    return copy;
  };

  const normFilter = filterText.trim().toLowerCase();

  const renderHighlightedName = (name: string): JSX.Element | string => {
    if (!normFilter) return name;
    const idx = name.toLowerCase().indexOf(normFilter);
    if (idx < 0) return name;
    return (
      <>
        {name.slice(0, idx)}
        <mark class="tree-filter-hl">{name.slice(idx, idx + normFilter.length)}</mark>
        {name.slice(idx + normFilter.length)}
      </>
    );
  };

  const flatItems: FlatTreeItem[] = [];

  const renderNodes = (
    nodes: FileTreeNode[],
    depth: number,
    parentDir: string,
    rootPath: string,
    rootName: string,
  ): JSX.Element[] => {
    const rows: JSX.Element[] = [];

    if (creatingIn && creatingIn.dir === parentDir) {
      const parentOwning = findOwningRepo(parentDir, repoList);
      rows.push(
        <form
          key={`__create__:${parentDir}`}
          style={{ padding: `2px 6px 2px ${depth * 10 + 10}px` }}
          onSubmit={(e) => handleCreateSubmit(e, parentOwning?.path, parentOwning?.color)}
        >
          <input
            class="sc-input"
            autoFocus
            value={newName}
            placeholder={creatingIn.isDir ? '支持 nested/dir...' : '支持 src/utils/a.ts...'}
            onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setCreatingIn(null);
            }}
            onBlur={() => setCreatingIn(null)}
          />
        </form>,
      );
    }

    if (nodes.length === 0 && !creatingIn) {
      rows.push(
        <div key={`__empty__:${parentDir}`} class="tree-empty-hint" style={{ paddingLeft: `${Math.min(depth * 10, 80) + 16}px` }}>
          (空目录)
        </div>,
      );
      return rows;
    }

    const formatNodeTip = (n: FileTreeNode): string => {
      if (n.isDir) return n.absPath;
      const parts = [n.absPath];
      if (typeof n.size === 'number') {
        parts.push(n.size >= 1024 ? `${(n.size / 1024).toFixed(1)} KB` : `${n.size} B`);
      }
      if (typeof n.mtimeMs === 'number' && n.mtimeMs > 0) {
        parts.push(new Date(n.mtimeMs).toLocaleString());
      }
      return parts.join(' · ');
    };

    for (const rawNode of sortNodes(nodes)) {
      const chain: FileTreeNode[] = [rawNode];
      if (compactFolders && rawNode.isDir && !normFilter) {
        let cur = rawNode;
        while (
          expanded[cur.absPath] &&
          renamingPath !== cur.absPath &&
          (!creatingIn || creatingIn.dir !== cur.absPath) &&
          !repoByExactPath.has(cur.absPath.replace(/[\\/]+$/, ''))
        ) {
          const kids = childrenMap[cur.absPath];
          if (
            kids &&
            kids.length === 1 &&
            kids[0].isDir &&
            renamingPath !== kids[0].absPath &&
            !repoByExactPath.has(kids[0].absPath.replace(/[\\/]+$/, ''))
          ) {
            chain.push(kids[0]);
            cur = kids[0];
          } else {
            break;
          }
        }
      }
      const node = chain[chain.length - 1];
      const isCompact = chain.length > 1;
      const effectiveParent = isCompact ? chain[chain.length - 2].absPath : parentDir;
      const isOpen = !!expanded[node.absPath];
      const nameMatches = !normFilter || node.name.toLowerCase().includes(normFilter);
      const matchesFilter = !normFilter || filterHighlightOnly || nameMatches || node.isDir;
      if (!matchesFilter) continue;

      const owningRepo = findOwningRepo(node.absPath, repoList);
      const exactRepo = node.isDir ? repoByExactPath.get(node.absPath.replace(/[\\/]+$/, '')) : undefined;
      const effRepoPath = owningRepo?.path;
      const effRepoColor = owningRepo?.color;
      const effRepoName = owningRepo?.name || rootName;
      const effRelFromRepo = effRepoPath
        ? node.absPath.slice(effRepoPath.replace(/[\\/]+$/, '').length).replace(/^[\\/]/, '').replace(/\\/g, '/') || '.'
        : node.relPath;

      flatItems.push({
        absPath: node.absPath,
        name: node.name,
        isDir: node.isDir,
        isRoot: false,
        parentDir: effectiveParent,
        repoPath: effRepoPath,
        repoColor: effRepoColor,
      });

      const isMultiSelected = selectedPaths.includes(node.absPath);
      const isSelected = isMultiSelected || activeFilePath === node.absPath || focusedPath === node.absPath;
      const isDrop = dropTargetDir === node.absPath;
      const statusColor =
        node.gitStatus === 'U'
          ? 'var(--danger)'
          : node.gitStatus === 'M'
            ? 'var(--git-m)'
            : node.gitStatus === 'A' || node.gitStatus === '?'
              ? 'var(--git-a)'
              : node.gitStatus === 'D'
                ? 'var(--git-d)'
                : undefined;

      const relFromProject = computeIncludePath(node.absPath, rootName, rootPath);

      rows.push(
        <div
          key={node.absPath}
          ref={(el) => {
            if (el) rowRefs.current.set(node.absPath, el);
            else rowRefs.current.delete(node.absPath);
          }}
          class={`tree-row ${isSelected ? 'selected' : ''} ${isDrop ? 'drop-target' : ''}`}
          style={{ paddingLeft: `${Math.min(depth * 10, 80) + 6}px` }}
          draggable
          onDragStart={(e) => {
            setInternalDragActive(true);
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'copyMove';
              const dragEntries =
                selectedPaths.length > 1 && selectedPaths.includes(node.absPath)
                  ? selectedPaths.map((p) => ({ absPath: p }))
                  : [{ absPath: node.absPath, label: node.name, isDir: node.isDir }];
              setCrossWindowFileDrag(e.dataTransfer, dragEntries, {
                mime: AGY_DRAG_MIME,
                data: JSON.stringify(
                  node.isDir
                    ? { source: 'tree-dir', absPath: node.absPath }
                    : { source: 'tree', absPath: node.absPath, repoPath: effRepoPath, repoColor: effRepoColor },
                ),
              });
            }
          }}
          onDragEnd={() => {
            setInternalDragActive(false);
            setDropTargetDir(null);
          }}
          onDragOver={(e) => {
            if (!node.isDir || !e.dataTransfer?.types.includes(AGY_DRAG_MIME)) return;
            e.preventDefault();
            setDropTargetDir(node.absPath);
          }}
          onDragLeave={() => {
            if (dropTargetDir === node.absPath) setDropTargetDir(null);
          }}
          onDrop={(e) => {
            if (!node.isDir) return;
            setDropTargetDir(null);
            const raw = e.dataTransfer?.getData(AGY_DRAG_MIME);
            if (!raw) return;
            e.preventDefault();
            try {
              const payload = JSON.parse(raw) as { absPath?: string; source?: string };
              if (payload.absPath && (payload.source === 'tree' || payload.source === 'tree-dir')) {
                void handleMoveIntoDir(payload.absPath, node.absPath, payload.source === 'tree-dir');
              }
            } catch {
              // ignore
            }
          }}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey) {
              e.stopPropagation();
              setSelectedPaths((prev) =>
                prev.includes(node.absPath)
                  ? prev.filter((p) => p !== node.absPath)
                  : [...prev, node.absPath],
              );
              setSelectionAnchor(node.absPath);
              setFocusedPath(node.absPath);
              return;
            }
            if (e.shiftKey && selectionAnchor) {
              e.stopPropagation();
              const anchorIdx = flatItems.findIndex((i) => i.absPath === selectionAnchor);
              const curIdx = flatItems.findIndex((i) => i.absPath === node.absPath);
              if (anchorIdx >= 0 && curIdx >= 0) {
                const start = Math.min(anchorIdx, curIdx);
                const end = Math.max(anchorIdx, curIdx);
                setSelectedPaths(flatItems.slice(start, end + 1).filter((i) => !i.isRoot).map((i) => i.absPath));
              }
              setFocusedPath(node.absPath);
              return;
            }
            if (selectedPaths.length > 0) setSelectedPaths([]);
            setSelectionAnchor(node.absPath);
            setFocusedPath(node.absPath);
            if (node.isDir) toggleDir(node.absPath, effRepoPath, effRepoColor);
            else onOpenFile(node.absPath, effRepoPath, effRepoColor, { preview: true });
          }}
          onDblClick={() => {
            if (!node.isDir) onOpenFile(node.absPath, effRepoPath, effRepoColor, { preview: false });
          }}
          onContextMenu={(e) => {
            setFocusedPath(node.absPath);
            openMenu(e, {
              absPath: node.absPath,
              relFromProject,
              relFromRepo: effRelFromRepo,
              name: node.name,
              isDir: node.isDir,
              isRoot: false,
              parentDir: effectiveParent,
              repoPath: effRepoPath,
              repoName: effRepoName,
              repoColor: effRepoColor,
            });
          }}
        >
          {node.isDir ? (
            <>
              <ChevronIcon open={isOpen} />
              <FolderIcon open={isOpen} name={node.name} />
            </>
          ) : (
            <>
              <span style={{ width: '12px', flexShrink: 0 }} />
              <FileIcon name={node.name} />
            </>
          )}

          {renamingPath === node.absPath ? (
            <form
              style={{ flex: 1 }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => handleRenameSubmit(e, node.absPath, effectiveParent, node.isDir, effRepoPath, effRepoColor)}
            >
              <input
                ref={renameInputRef}
                class="sc-input"
                style={{ height: '20px', padding: '1px 5px' }}
                value={renameValue}
                onInput={(e) => setRenameValue((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRenamingPath(null);
                }}
                onBlur={() => setRenamingPath(null)}
              />
            </form>
          ) : isCompact ? (
            <span class="tree-row-label" style={{ color: statusColor }} data-tip={formatNodeTip(node)}>
              {chain.map((seg, idx) => (
                <span key={seg.absPath}>
                  {idx > 0 && <span style={{ opacity: 0.5, margin: '0 1px' }}>/</span>}
                  <span
                    class="compact-folder-seg"
                    onClick={(e) => {
                      if (idx < chain.length - 1) {
                        e.stopPropagation();
                        toggleDir(seg.absPath, effRepoPath, effRepoColor);
                      }
                    }}
                  >
                    {seg.name}
                  </span>
                </span>
              ))}
            </span>
          ) : (
            <span class="tree-row-label" style={{ color: statusColor }} data-tip={formatNodeTip(node)}>
              {renderHighlightedName(node.name)}
            </span>
          )}

          {exactRepo && (
            <span class="tree-repo-branch" data-tip={`Git 仓库: ${exactRepo.name} (${exactRepo.branch})`}>
              <span class="repo-dot" style={{ background: exactRepo.color }} />
              <span>{exactRepo.branch}</span>
            </span>
          )}

          {isPathProtected(node.absPath) && (
            <span class="tree-lock-badge" data-tip="已锁定保护（AI 修改此路径将触发警报与秒还原）">
              <LockIcon size={10} />
            </span>
          )}
          {!node.isDir && (() => {
            const info = aiModifiedMap.get(node.absPath.replace(/\\/g, '/'));
            if (!info) return null;
            return (
              <span
                class={`tree-ai-badge heat-${info.heat} act-${info.action}`}
                data-tip={`AI 最近触碰过此文件 (${info.label})`}
              >
                {info.label}
              </span>
            );
          })()}
          {node.gitStatus && !node.isDir && <span class={`git-badge ${node.gitStatus}`}>{node.gitStatus}</span>}
          {node.gitStatus && node.isDir && <span class={`git-dir-dot ${node.gitStatus}`} />}

          <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
            <span class="row-actions-inline">
              {node.isDir ? (
                <>
                  <button class="tab-icon-btn" data-tip={t(locale, 'newFile')} onClick={() => startCreateIn(node.absPath, false, effRepoPath, effRepoColor)}>
                    <FilePlusIcon size={12} />
                  </button>
                  <button class="tab-icon-btn" data-tip={t(locale, 'newFolder')} onClick={() => startCreateIn(node.absPath, true, effRepoPath, effRepoColor)}>
                    <FolderPlusIcon size={12} />
                  </button>
                  <button class="tab-icon-btn" data-tip={t(locale, 'findInFolder')} onClick={() => onFindInFolder(relFromProject)}>
                    <SearchNavIcon size={12} />
                  </button>
                </>
              ) : (
                <button
                  class="tab-icon-btn"
                  data-tip={`${t(locale, 'openToSide')}（可拖拽到编辑区自定义横/竖分屏）`}
                  onClick={() => onOpenFileSplit(node.absPath, 'horizontal', effRepoPath, effRepoColor)}
                >
                  <SplitHIcon size={12} />
                </button>
              )}
              <button class="tab-icon-btn at-btn" data-tip={t(locale, 'attachFileContext')} onClick={() => onAttachPath(node.absPath, node.isDir, node.name)}>
                @
              </button>
            </span>
            <span class="row-actions-compact">
              <CompactActionMenu
                items={[
                  {
                    id: 'attach',
                    label: locale === 'zh-CN' ? '添加到 Antigravity 对话 (@)' : 'Add to Antigravity Chat (@)',
                    icon: <span style={{ fontWeight: 700, fontSize: '11px' }}>@</span>,
                    onClick: () => onAttachPath(node.absPath, node.isDir, node.name),
                  },
                  ...(node.isDir
                    ? [
                        {
                          id: 'new-file',
                          label: t(locale, 'newFile'),
                          icon: <FilePlusIcon size={12} />,
                          separatorBefore: true,
                          onClick: () => startCreateIn(node.absPath, false, effRepoPath, effRepoColor),
                        },
                        {
                          id: 'new-folder',
                          label: t(locale, 'newFolder'),
                          icon: <FolderPlusIcon size={12} />,
                          onClick: () => startCreateIn(node.absPath, true, effRepoPath, effRepoColor),
                        },
                        {
                          id: 'find-in-folder',
                          label: t(locale, 'findInFolder'),
                          icon: <SearchNavIcon size={12} />,
                          onClick: () => onFindInFolder(relFromProject),
                        },
                      ]
                    : [
                        {
                          id: 'split',
                          label: t(locale, 'openToSide'),
                          icon: <SplitHIcon size={12} />,
                          separatorBefore: true,
                          onClick: () => onOpenFileSplit(node.absPath, 'horizontal', effRepoPath, effRepoColor),
                        },
                      ]),
                  ...(!node.isDir && onTogglePinFile
                    ? [
                        {
                          id: 'toggle-pin-file',
                          label: pinnedFiles.includes(node.absPath)
                            ? (locale === 'zh-CN' ? '取消星标收藏' : 'Unpin File')
                            : (locale === 'zh-CN' ? '星标收藏置顶' : 'Pin to Top'),
                          icon: <span style={{ fontSize: '11px' }}>★</span>,
                          separatorBefore: true,
                          onClick: () => onTogglePinFile(node.absPath),
                        },
                      ]
                    : []),
                  ...(onToggleProtectedPath
                    ? [
                        {
                          id: 'toggle-protect',
                          label: isPathProtected(node.absPath)
                            ? (locale === 'zh-CN' ? '解除 AI 修改保护' : 'Unlock Protection')
                            : (locale === 'zh-CN' ? '锁定保护（防 AI 误改）' : 'Protect from AI Edits'),
                          icon: <LockIcon size={12} />,
                          separatorBefore: true,
                          onClick: () => onToggleProtectedPath(node.absPath),
                        },
                      ]
                    : []),
                  {
                    id: 'copy-path',
                    label: t(locale, 'copyPath'),
                    icon: <CopyIcon size={12} />,
                    separatorBefore: true,
                    onClick: () => {
                      void copyToClipboard(node.absPath).then(() => onToast(t(locale, 'copiedPath'), 'success'));
                    },
                  },
                  {
                    id: 'rename',
                    label: t(locale, 'rename'),
                    icon: <PencilIcon size={12} />,
                    onClick: () => {
                      setRenamingPath(node.absPath);
                      setRenameValue(node.name);
                    },
                  },
                  {
                    id: 'delete',
                    label: t(locale, 'delete'),
                    icon: <TrashIcon size={12} />,
                    danger: true,
                    onClick: () => requestDelete(node.absPath, effectiveParent, node.name, node.isDir, effRepoPath, effRepoColor),
                  },
                ] as CompactActionItem[]}
              />
            </span>
          </span>
        </div>,
      );

      if (node.isDir && isOpen) {
        const kids = childrenMap[node.absPath] || [];
        rows.push(...renderNodes(kids, depth + 1, node.absPath, rootPath, rootName));
      }
    }

    return rows;
  };

  // Build flattened list of all visible rows across all roots for optional virtual scrolling
  const allTreeRows: JSX.Element[] = [];
  if (snapshot) {
    for (const root of roots) {
      const isOpen = !!expanded[root.path];
      const kids = childrenMap[root.path] || [];
      const rootInclude = `./${root.name}`;
      flatItems.push({
        absPath: root.path,
        name: root.name,
        isDir: true,
        isRoot: true,
        parentDir: root.path,
        repoPath: root.repoPath,
        repoColor: root.color,
      });
      allTreeRows.push(
        <div
          key={`root:${root.path}`}
          class={`tree-row ${dropTargetDir === root.path ? 'drop-target' : ''}`}
          style={{ paddingLeft: '6px', fontWeight: 600, background: 'var(--bg-tertiary)', marginBottom: '2px' }}
          draggable
          onDragStart={(e) => {
            setInternalDragActive(true);
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'copyMove';
              setCrossWindowFileDrag(e.dataTransfer, [{ absPath: root.path, label: root.name, isDir: true }], {
                mime: AGY_DRAG_MIME,
                data: JSON.stringify({ source: 'tree-dir', absPath: root.path }),
              });
            }
          }}
          onDragEnd={() => setInternalDragActive(false)}
          onDragOver={(e) => {
            if (!e.dataTransfer?.types.includes(AGY_DRAG_MIME)) return;
            e.preventDefault();
            setDropTargetDir(root.path);
          }}
          onDragLeave={() => {
            if (dropTargetDir === root.path) setDropTargetDir(null);
          }}
          onDrop={(e) => {
            setDropTargetDir(null);
            const raw = e.dataTransfer?.getData(AGY_DRAG_MIME);
            if (!raw) return;
            e.preventDefault();
            try {
              const payload = JSON.parse(raw) as { absPath?: string; source?: string };
              if (payload.absPath && (payload.source === 'tree' || payload.source === 'tree-dir')) {
                void handleMoveIntoDir(payload.absPath, root.path, payload.source === 'tree-dir');
              }
            } catch {
              // ignore
            }
          }}
          onClick={() => toggleDir(root.path, root.repoPath, root.color)}
          onContextMenu={(e) =>
            openMenu(e, {
              absPath: root.path,
              relFromProject: rootInclude,
              relFromRepo: '.',
              name: root.name,
              isDir: true,
              isRoot: true,
              parentDir: root.path,
              repoPath: root.repoPath,
              repoName: root.repoName,
              repoColor: root.color,
            })
          }
        >
          <ChevronIcon open={isOpen} />
          <span class="repo-dot" style={{ background: root.color }} />
          <span class="tree-row-label" data-tip={root.path}>{root.name}</span>
          {root.isExactRepo && root.branch && (
            <span class="tree-repo-branch" data-tip={`Git 分支: ${root.branch}`}>
              {root.branch}
            </span>
          )}
          <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
            <span class="row-actions-inline">
              <button class="tab-icon-btn" data-tip={t(locale, 'newFile')} onClick={() => startCreateIn(root.path, false, root.repoPath, root.color)}>
                <FilePlusIcon size={12} />
              </button>
              <button class="tab-icon-btn" data-tip={t(locale, 'newFolder')} onClick={() => startCreateIn(root.path, true, root.repoPath, root.color)}>
                <FolderPlusIcon size={12} />
              </button>
              <button class="tab-icon-btn" data-tip={t(locale, 'findInFolder')} onClick={() => onFindInFolder(rootInclude)}>
                <SearchNavIcon size={12} />
              </button>
              <button class="tab-icon-btn at-btn" data-tip={t(locale, 'attachFileContext')} onClick={() => onAttachPath(root.path, true, root.name)}>
                @
              </button>
            </span>
            <span class="row-actions-compact">
              <CompactActionMenu
                items={[
                  {
                    id: 'attach-root',
                    label: locale === 'zh-CN' ? '添加到 Antigravity 对话 (@)' : 'Add to Antigravity Chat (@)',
                    icon: <span style={{ fontWeight: 700, fontSize: '11px' }}>@</span>,
                    onClick: () => onAttachPath(root.path, true, root.name),
                  },
                  {
                    id: 'new-file-root',
                    label: t(locale, 'newFile'),
                    icon: <FilePlusIcon size={12} />,
                    separatorBefore: true,
                    onClick: () => startCreateIn(root.path, false, root.repoPath, root.color),
                  },
                  {
                    id: 'new-folder-root',
                    label: t(locale, 'newFolder'),
                    icon: <FolderPlusIcon size={12} />,
                    onClick: () => startCreateIn(root.path, true, root.repoPath, root.color),
                  },
                  {
                    id: 'find-root',
                    label: t(locale, 'findInFolder'),
                    icon: <SearchNavIcon size={12} />,
                    onClick: () => onFindInFolder(rootInclude),
                  },
                ]}
              />
            </span>
          </span>
        </div>,
      );
      if (isOpen) {
        allTreeRows.push(...renderNodes(kids, 1, root.path, root.path, root.name));
      }
    }
  }

  const useVirtual = allTreeRows.length > VIRTUAL_THRESHOLD;
  const virt = useVirtual
    ? computeVirtualWindow({
        totalCount: allTreeRows.length,
        scrollTop,
        viewportHeight,
        rowHeight: TREE_ROW_HEIGHT,
        overscan: 15,
        threshold: VIRTUAL_THRESHOLD,
      })
    : null;

  const handleTreeKeyDown = (e: KeyboardEvent) => {
    if (isImeComposing(e)) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.tagName === 'INPUT' ||
      target?.tagName === 'TEXTAREA' ||
      target?.isContentEditable ||
      renamingPath ||
      creatingIn
    ) {
      return;
    }
    if (e.key === '/') {
      e.preventDefault();
      setShowFilter(true);
      requestAnimationFrame(() => filterInputRef.current?.focus());
      return;
    }
    const curIdx = flatItems.findIndex((i) => i.absPath === (focusedPath || activeFilePath));
    const cur = curIdx >= 0 ? flatItems[curIdx] : flatItems[0];
    if (!cur) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = flatItems[Math.min(flatItems.length - 1, curIdx + 1)];
      setFocusedPath(next.absPath);
      rowRefs.current.get(next.absPath)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = flatItems[Math.max(0, curIdx - 1)];
      setFocusedPath(prev.absPath);
      rowRefs.current.get(prev.absPath)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowRight') {
      if (cur.isDir) {
        e.preventDefault();
        if (!expanded[cur.absPath]) {
          toggleDir(cur.absPath, cur.repoPath, cur.repoColor);
        } else {
          const next = flatItems[curIdx + 1];
          const prefix = cur.absPath.endsWith('/') || cur.absPath.endsWith('\\') ? cur.absPath : `${cur.absPath}/`;
          if (next && (next.absPath.startsWith(prefix) || next.absPath.startsWith(`${cur.absPath}\\`))) {
            setFocusedPath(next.absPath);
            rowRefs.current.get(next.absPath)?.scrollIntoView({ block: 'nearest' });
          }
        }
      }
    } else if (e.key === 'ArrowLeft') {
      if (cur.isDir && expanded[cur.absPath]) {
        e.preventDefault();
        toggleDir(cur.absPath, cur.repoPath, cur.repoColor);
      } else if (!cur.isRoot) {
        e.preventDefault();
        const parent = flatItems.find((i) => i.absPath === cur.parentDir);
        if (parent) {
          setFocusedPath(parent.absPath);
          rowRefs.current.get(parent.absPath)?.scrollIntoView({ block: 'nearest' });
        }
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (cur.isDir) toggleDir(cur.absPath, cur.repoPath, cur.repoColor);
      else onOpenFile(cur.absPath, cur.repoPath, cur.repoColor, { preview: false });
    } else if (e.key === ' ') {
      e.preventDefault();
      if (cur.isDir) toggleDir(cur.absPath, cur.repoPath, cur.repoColor);
      else onOpenFile(cur.absPath, cur.repoPath, cur.repoColor, { preview: true });
    } else if (e.key === 'F2' && !cur.isRoot) {
      e.preventDefault();
      setRenamingPath(cur.absPath);
      setRenameValue(cur.name);
    } else if ((((e.metaKey || e.ctrlKey) && e.key === 'Backspace') || e.key === 'Delete') && !cur.isRoot) {
      e.preventDefault();
      requestDelete(cur.absPath, cur.parentDir, cur.name, cur.isDir, cur.repoPath, cur.repoColor);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && !cur.isRoot) {
      e.preventDefault();
      setClipboard({ absPath: cur.absPath, isDir: cur.isDir, mode: 'copy' });
      onToast(`已复制: ${cur.name}`, 'info');
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x' && !cur.isRoot) {
      e.preventDefault();
      setClipboard({ absPath: cur.absPath, isDir: cur.isDir, mode: 'cut' });
      onToast(`已剪切: ${cur.name}`, 'info');
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && clipboard) {
      e.preventDefault();
      const targetDir = cur.isDir ? cur.absPath : cur.parentDir;
      void handlePasteInto(targetDir, cur.repoPath, cur.repoColor);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && !cur.isRoot) {
      e.preventDefault();
      void handleDuplicate(cur.absPath, cur.parentDir, cur.repoPath, cur.repoColor);
    }
  };

  return (
    <>
      <div class="sidebar-header">
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {snapshot?.project.name || t(locale, 'files')}
        </span>
        <div class="sidebar-header-actions" style={{ display: 'flex', gap: '2px', flexShrink: 0, alignItems: 'center' }}>
          <span class="header-actions-inline">
            <button
              class="icon-btn"
              data-tip={`排序方式: ${sortMode === 'name' ? '名称' : sortMode === 'mtime' ? '修改时间' : '扩展名'} (点击切换)`}
              onClick={() => setSortMode((m) => (m === 'name' ? 'mtime' : m === 'mtime' ? 'ext' : 'name'))}
            >
              <span style={{ fontSize: '10px', fontWeight: 700, lineHeight: 1 }}>
                {sortMode === 'name' ? 'A-Z' : sortMode === 'mtime' ? '时' : '类'}
              </span>
            </button>
          </span>
          <button
            class={`icon-btn ${showFilter ? 'active' : ''}`}
            data-tip="过滤文件 (/)"
            onClick={() => {
              setShowFilter((v) => !v);
              if (!showFilter) requestAnimationFrame(() => filterInputRef.current?.focus());
              else setFilterText('');
            }}
          >
            <SearchNavIcon size={12} />
          </button>
          <span class="header-actions-inline">
            <button
              class="icon-btn"
              disabled={!activeFilePath}
              data-tip="在文件树中定位当前文件"
              onClick={() => {
                if (activeFilePath) {
                  setFocusedPath(activeFilePath);
                  void expandAncestorsFor(activeFilePath);
                }
              }}
            >
              <span style={{ fontSize: '12px', lineHeight: 1 }}>◎</span>
            </button>
            <button class={`icon-btn ${showIgnored ? 'active' : ''}`} data-tip={t(locale, 'showIgnoredDirs')} onClick={() => setShowIgnored((v) => !v)}>
              <EyeIcon off={!showIgnored} size={13} />
            </button>
            <button class="icon-btn" data-tip={t(locale, 'addFolderToProject')} onClick={onAddFolderToProject}>
              <FolderPlusIcon size={13} />
            </button>
            <button class="icon-btn" data-tip={t(locale, 'collapseAllFolders')} onClick={collapseAllFolders}>
              <CollapseFoldersIcon size={13} />
            </button>
          </span>
          <button class="icon-btn" data-tip={t(locale, 'refresh')} onClick={onRefresh}>
            <RefreshIcon size={13} />
          </button>
          <span class="header-actions-compact">
            <CompactActionMenu
              title={locale === 'zh-CN' ? '更多文件树操作' : 'More Explorer Actions'}
              items={[
                {
                  id: 'sort',
                  label: `${locale === 'zh-CN' ? '切换排序' : 'Sort'}: ${sortMode === 'name' ? '名称' : sortMode === 'mtime' ? '修改时间' : '扩展名'}`,
                  onClick: () => setSortMode((m) => (m === 'name' ? 'mtime' : m === 'mtime' ? 'ext' : 'name')),
                },
                {
                  id: 'reveal-active',
                  label: locale === 'zh-CN' ? '定位当前文件' : 'Reveal Active File',
                  disabled: !activeFilePath,
                  onClick: () => {
                    if (activeFilePath) {
                      setFocusedPath(activeFilePath);
                      void expandAncestorsFor(activeFilePath);
                    }
                  },
                },
                {
                  id: 'toggle-ignored',
                  label: t(locale, 'showIgnoredDirs'),
                  icon: <EyeIcon off={!showIgnored} size={12} />,
                  active: showIgnored,
                  onClick: () => setShowIgnored((v) => !v),
                },
                {
                  id: 'add-folder',
                  label: t(locale, 'addFolderToProject'),
                  icon: <FolderPlusIcon size={12} />,
                  separatorBefore: true,
                  onClick: onAddFolderToProject,
                },
                {
                  id: 'collapse-all',
                  label: t(locale, 'collapseAllFolders'),
                  icon: <CollapseFoldersIcon size={12} />,
                  onClick: collapseAllFolders,
                },
              ]}
            />
          </span>
        </div>
      </div>

      {showFilter && (
        <div class="tree-filter-bar">
          <input
            ref={filterInputRef}
            class="tree-filter-input"
            value={filterText}
            placeholder="过滤文件名..."
            onInput={(e) => setFilterText((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setFilterText('');
                setShowFilter(false);
              }
            }}
          />
          <button
            class={`tab-icon-btn ${filterHighlightOnly ? 'active' : ''}`}
            data-tip={filterHighlightOnly ? '当前仅高亮匹配项（点击切换为隐藏不匹配项）' : '当前隐藏不匹配项（点击切换为仅高亮）'}
            onClick={() => setFilterHighlightOnly((v) => !v)}
            style={{ fontSize: '10px', width: 'auto', padding: '0 4px', whiteSpace: 'nowrap' }}
          >
            高亮
          </button>
          <button class="tab-icon-btn" onClick={() => { setFilterText(''); setShowFilter(false); }}>
            <XIcon size={11} />
          </button>
        </div>
      )}

      {(() => {
        const ENTRY_NAMES = ['agents.md', 'claude.md', 'readme.md', 'package.json'];
        const quickEntries: Array<{ name: string; absPath: string; repoPath?: string; repoColor?: string }> = [];
        const seen = new Set<string>();
        for (const target of ENTRY_NAMES) {
          if (quickEntries.length >= 4) break;
          for (const r of roots) {
            const kids = childrenMap[r.path] || [];
            const hit = kids.find((k) => !k.isDir && k.name.toLowerCase() === target);
            if (hit && !seen.has(hit.absPath)) {
              seen.add(hit.absPath);
              quickEntries.push({ name: hit.name, absPath: hit.absPath, repoPath: r.repoPath, repoColor: r.color });
              break;
            }
          }
        }
        if (quickEntries.length === 0) return null;
        return (
          <div class="tree-quick-chips">
            {quickEntries.map((item) => (
              <button
                key={item.absPath}
                class={`tree-quick-chip ${activeFilePath === item.absPath ? 'active' : ''}`}
                data-tip={`快速打开 ${item.absPath}`}
                onClick={() => onOpenFile(item.absPath, item.repoPath, item.repoColor, { preview: false })}
              >
                {item.name}
              </button>
            ))}
          </div>
        );
      })()}

      {pinnedFiles.length > 0 && (
        <div class="pinned-files-section">
          <div class="pinned-files-header">
            <span>{locale === 'zh-CN' ? `收藏文件 (${pinnedFiles.length})` : `Pinned (${pinnedFiles.length})`}</span>
          </div>
          {pinnedFiles.map((abs) => {
            const name = abs.split(/[\\/]/).pop() || abs;
            const matchedRepo = snapshot?.repos.find((r) => isPathInside(abs, r.repo.path))?.repo;
            return (
              <div
                key={abs}
                class={`tree-row pinned-file-row ${activeFilePath === abs ? 'selected' : ''}`}
                data-tip={abs}
                onClick={() => onOpenFile(abs, matchedRepo?.path, matchedRepo?.color)}
              >
                <FileIcon name={name} size={13} />
                <span class="tree-name">{name}</span>
                {onTogglePinFile && (
                  <button
                    type="button"
                    class="tab-icon-btn pinned-unpin-btn"
                    data-tip={locale === 'zh-CN' ? '取消收藏' : 'Unpin'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onTogglePinFile(abs);
                    }}
                  >
                    <XIcon size={10} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        class="sidebar-scroll"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
        onScroll={(e) => {
          if (useVirtual) setScrollTop((e.currentTarget as HTMLDivElement).scrollTop);
        }}
      >
        {!snapshot ? (
          <div class="tree-skeleton">
            <div class="tree-skel-row" style={{ width: '68%' }} />
            <div class="tree-skel-row" style={{ width: '54%', marginLeft: '14px' }} />
            <div class="tree-skel-row" style={{ width: '76%', marginLeft: '14px' }} />
            <div class="tree-skel-row" style={{ width: '62%', marginLeft: '28px' }} />
            <div class="tree-skel-row" style={{ width: '70%' }} />
            <div class="tree-skel-row" style={{ width: '58%', marginLeft: '14px' }} />
            <div class="tree-skel-hint">正在扫描目录与 Git 仓库状态...</div>
          </div>
        ) : virt ? (
          <div>
            {virt.topSpacer > 0 && <div style={{ height: `${virt.topSpacer}px` }} />}
            {allTreeRows.slice(virt.startIndex, virt.endIndex)}
            {virt.bottomSpacer > 0 && <div style={{ height: `${virt.bottomSpacer}px` }} />}
          </div>
        ) : (
          allTreeRows
        )}
      </div>

      {/* Collapsible File Outline Section */}
      <div class={`outline-section ${outlineOpen ? 'open' : ''}`}>
        <button
          class="outline-header"
          onClick={() => setOutlineOpen((v) => !v)}
          data-tip={outlineOpen ? '折叠当前文件符号大纲' : '展开当前文件符号大纲'}
        >
          <ChevronIcon open={outlineOpen} />
          <span class="outline-title">大纲 (OUTLINE)</span>
          {activeFilePath && outlineSymbols.length > 0 && (
            <span class="outline-count">{outlineSymbols.length}</span>
          )}
        </button>
        {outlineOpen && (
          <div class="outline-body">
            {!activeFilePath ? (
              <div class="outline-empty">未打开文件</div>
            ) : outlineLoading ? (
              <div class="outline-empty">解析符号中...</div>
            ) : outlineSymbols.length === 0 ? (
              <div class="outline-empty">未检测到符号</div>
            ) : (
              outlineSymbols.map((sym, i) => (
                <button
                  key={`${sym.name}:${sym.line}:${i}`}
                  class="outline-item"
                  data-tip={`${sym.kind} · 第 ${sym.line} 行`}
                  onClick={() => onJumpToLine?.(sym.line)}
                >
                  <span class={`outline-kind outline-kind-${sym.kind}`}>
                    {sym.kind === 'function' ? 'ƒ' : sym.kind === 'class' ? 'C' : sym.kind === 'interface' ? 'I' : sym.kind === 'type' ? 'T' : '•'}
                  </span>
                  <span class="outline-name">{sym.name}</span>
                  <span class="outline-line">:{sym.line}</span>
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {/* Collapsible Project Scripts Quick Launcher */}
      {scripts.length > 0 && (
        <div class={`outline-section ${scriptsOpen ? 'open' : ''}`}>
          <button
            class="outline-header"
            onClick={() => setScriptsOpen((v) => !v)}
            data-tip={scriptsOpen ? '折叠项目脚本启动器' : '展开项目脚本启动器（package.json / Makefile）'}
          >
            <ChevronIcon open={scriptsOpen} />
            <span class="outline-title">脚本 (SCRIPTS)</span>
            <span class="outline-count">{scripts.length}</span>
          </button>
          {scriptsOpen && (
            <div class="outline-body">
              {scripts.map((sc) => {
                const scKey = `${sc.cwd}:${sc.source}:${sc.name}`;
                const isPinned = pinnedScriptKeys.includes(scKey);
                return (
                <div
                  key={scKey}
                  class="script-item"
                  data-tip={`${sc.command} (${sc.cwd})`}
                  onClick={() => onRunScript?.(sc)}
                >
                  <span class={`script-src-tag ${sc.source === 'Makefile' ? 'makefile' : 'npm'}`}>{sc.source === 'Makefile' ? 'make' : 'npm'}</span>
                  <span class="script-name">
                    {sc.name}
                    {sc.repoName ? <span style={{ opacity: 0.55, marginLeft: '5px', fontSize: '10px' }}>({sc.repoName})</span> : null}
                  </span>
                  {onTogglePinScript && (
                    <button
                      class={`tab-icon-btn script-pin-btn ${isPinned ? 'pinned' : ''}`}
                      data-tip={isPinned ? '从状态栏取消置顶' : '置顶到状态栏一键运行'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePinScript(sc);
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 16 16" fill="none">
                        <path d="M9.5 2.5L13.5 6.5L10.5 9.5L11.5 13L8 9.5L3.5 14L2 12.5L6.5 8L3 4.5L6.5 5.5L9.5 2.5Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill={isPinned ? 'currentColor' : 'none'} />
                      </svg>
                    </button>
                  )}
                  <button
                    class="tab-icon-btn script-run-btn"
                    data-tip={`在内置终端执行：${sc.command}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRunScript?.(sc);
                    }}
                  >
                    <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor">
                      <path d="M3 2.2L10 6 3 9.8V2.2Z" />
                    </svg>
                  </button>
                </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Portaled Right-click Context Menu */}
      {ctxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div class="context-menu" style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }} onClick={(e) => e.stopPropagation()}>
            {selectedPaths.length > 1 && selectedPaths.includes(ctxMenu.absPath) && (
              <>
                <button
                  class="context-menu-item"
                  onClick={() => {
                    const targets = [...selectedPaths];
                    setCtxMenu(null);
                    for (const p of targets) {
                      const item = flatItems.find((i) => i.absPath === p);
                      onAttachPath(p, item?.isDir ?? false, item?.name || p.split(/[\\/]/).pop() || p);
                    }
                  }}
                >
                  <span style={{ width: '13px', textAlign: 'center', fontWeight: 700 }}>@</span>
                  <span>批量引用到对话 ({selectedPaths.length})</span>
                </button>
                <button
                  class="context-menu-item danger"
                  onClick={() => {
                    const targets = [...selectedPaths];
                    setCtxMenu(null);
                    requestBatchDelete(targets);
                  }}
                >
                  <TrashIcon size={13} />
                  <span>批量移至废纸篓 ({selectedPaths.length})</span>
                </button>
                <div class="context-menu-sep" />
              </>
            )}
            {ctxMenu.isDir ? (
              <>
                <button class="context-menu-item" onClick={() => { onFindInFolder(ctxMenu.relFromProject); setCtxMenu(null); }}>
                  <SearchNavIcon size={13} /><span>{t(locale, 'findInFolder')}</span>
                </button>
                <button class="context-menu-item" onClick={() => { onOpenTerminal(ctxMenu.absPath); setCtxMenu(null); }}>
                  <TerminalIcon size={13} /><span>{locale === 'zh-CN' ? '在内置终端中打开' : 'Open in Integrated Terminal'}</span>
                </button>
                <button class="context-menu-item" onClick={() => { onOpenExternalTerminal(ctxMenu.absPath); setCtxMenu(null); }}>
                  <ExternalIcon size={13} /><span>{locale === 'zh-CN' ? '在 iTerm2 / 系统终端中打开' : 'Open in External Terminal'}</span>
                </button>
                <div class="context-menu-sep" />
                <button class="context-menu-item" onClick={() => { startCreateIn(ctxMenu.absPath, false, ctxMenu.repoPath, ctxMenu.repoColor); setCtxMenu(null); }}>
                  <FilePlusIcon size={13} /><span>{t(locale, 'newFile')}</span>
                </button>
                <button class="context-menu-item" onClick={() => { startCreateIn(ctxMenu.absPath, true, ctxMenu.repoPath, ctxMenu.repoColor); setCtxMenu(null); }}>
                  <FolderPlusIcon size={13} /><span>{t(locale, 'newFolder')}</span>
                </button>
              </>
            ) : (
              <>
                <button class="context-menu-item" onClick={() => { onOpenFile(ctxMenu.absPath, ctxMenu.repoPath, ctxMenu.repoColor); setCtxMenu(null); }}>
                  <FileIcon name={ctxMenu.name} size={13} /><span>{t(locale, 'viewSource')}</span>
                </button>
                <button class="context-menu-item" onClick={() => { onOpenFileSplit(ctxMenu.absPath, 'horizontal', ctxMenu.repoPath, ctxMenu.repoColor); setCtxMenu(null); }}>
                  <SplitHIcon size={13} /><span>左右分屏打开</span>
                </button>
                <button class="context-menu-item" onClick={() => { onOpenFileSplit(ctxMenu.absPath, 'vertical', ctxMenu.repoPath, ctxMenu.repoColor); setCtxMenu(null); }}>
                  <SplitVIcon size={13} /><span>上下分屏打开</span>
                </button>
                {ctxMenu.repoPath && (
                  <button class="context-menu-item" onClick={() => { onOpenDiff(ctxMenu.absPath, ctxMenu.relFromRepo, ctxMenu.repoPath!, ctxMenu.repoName || '', ctxMenu.repoColor || '#38BDF8'); setCtxMenu(null); }}>
                    <DiffIcon size={13} /><span>{t(locale, 'viewDiff')}</span>
                  </button>
                )}
                {onOpenLocalHistory && (
                  <button class="context-menu-item" onClick={() => { const t = ctxMenu; setCtxMenu(null); onOpenLocalHistory(t.absPath, t.relFromRepo); }}>
                    <span style={{ width: '13px', textAlign: 'center' }}>⏱</span><span>本地时间线 (Local History)</span>
                  </button>
                )}
                {onOpenGitFileHistory && ctxMenu.repoPath && (
                  <button class="context-menu-item" onClick={() => { const t = ctxMenu; setCtxMenu(null); onOpenGitFileHistory(t.repoPath!, t.relFromRepo, t.absPath); }}>
                    <span style={{ width: '13px', textAlign: 'center' }}>⎇</span><span>Git 文件历史 (--follow)</span>
                  </button>
                )}
                {onCompareFiles && (
                  <>
                    <button
                      class="context-menu-item"
                      onClick={() => {
                        setCompareSource(ctxMenu.absPath);
                        setCtxMenu(null);
                        onToast(`已选择比较基准: ${ctxMenu.name}`, 'info');
                      }}
                    >
                      <DiffIcon size={13} /><span>选择以进行比较</span>
                    </button>
                    {compareSource && compareSource !== ctxMenu.absPath && (
                      <button
                        class="context-menu-item"
                        onClick={() => {
                          const left = compareSource;
                          const right = ctxMenu.absPath;
                          setCtxMenu(null);
                          onCompareFiles(left, right);
                        }}
                      >
                        <DiffIcon size={13} /><span>与已选文件比较 ({compareSource.split('/').pop()})</span>
                      </button>
                    )}
                  </>
                )}
                <button
                  class="context-menu-item"
                  onClick={async () => {
                    setCtxMenu(null);
                    const ok = await bridge.openInNativeFileView(ctxMenu.absPath);
                    if (!ok) onToast('Native fileView unavailable in current surface', 'info');
                  }}
                >
                  <ExternalIcon size={13} /><span>{t(locale, 'openInNativeView')}</span>
                </button>
              </>
            )}

            <div class="context-menu-sep" />
            <button
              class="context-menu-item"
              onClick={() => {
                const p = ctxMenu.absPath;
                setCtxMenu(null);
                void bridge.callTool('agy_fs_reveal_in_os', { absPath: p }).catch((e) => onToast(String(e), 'error'));
              }}
            >
              <ExternalIcon size={13} /><span>在 Finder 中显示</span>
            </button>
            <button class="context-menu-item" onClick={() => { onAttachPath(ctxMenu.absPath, ctxMenu.isDir, ctxMenu.name); setCtxMenu(null); }}>
              <span style={{ width: '13px', textAlign: 'center', fontWeight: 700 }}>@</span><span>{t(locale, 'attachFileContext')}</span>
            </button>
            {!ctxMenu.isDir && onTogglePinFile && (
              <button
                class="context-menu-item"
                onClick={() => {
                  const p = ctxMenu.absPath;
                  setCtxMenu(null);
                  onTogglePinFile(p);
                }}
              >
                <span style={{ width: '13px', textAlign: 'center', fontSize: '11px' }}>★</span>
                <span>
                  {pinnedFiles.includes(ctxMenu.absPath)
                    ? (locale === 'zh-CN' ? '取消星标收藏' : 'Unpin from Favorites')
                    : (locale === 'zh-CN' ? '星标收藏置顶' : 'Pin to Top')}
                </span>
              </button>
            )}
            {onToggleProtectedPath && (
              <button
                class="context-menu-item"
                onClick={() => {
                  const p = ctxMenu.absPath;
                  setCtxMenu(null);
                  onToggleProtectedPath(p);
                }}
              >
                <LockIcon size={13} />
                <span>
                  {isPathProtected(ctxMenu.absPath)
                    ? (locale === 'zh-CN' ? '解除 AI 修改保护' : 'Unlock AI Protection')
                    : (locale === 'zh-CN' ? '锁定保护（防 AI 误改）' : 'Protect from AI Edits')}
                </span>
              </button>
            )}
            <button class="context-menu-item" onClick={async () => { await copyToClipboard(ctxMenu.absPath); onToast(t(locale, 'copiedPath'), 'success'); setCtxMenu(null); }}>
              <CopyIcon size={13} /><span>{t(locale, 'copyPath')}</span>
            </button>
            <button class="context-menu-item" onClick={async () => { await copyToClipboard(ctxMenu.relFromProject); onToast(t(locale, 'copiedPath'), 'success'); setCtxMenu(null); }}>
              <CopyIcon size={13} /><span>{t(locale, 'copyRelPath')}</span>
            </button>

            {!ctxMenu.isRoot && (
              <>
                <div class="context-menu-sep" />
                <button class="context-menu-item" onClick={() => { setClipboard({ absPath: ctxMenu.absPath, isDir: ctxMenu.isDir, mode: 'copy' }); setCtxMenu(null); onToast(`已复制: ${ctxMenu.name}`, 'info'); }}>
                  <span>复制 ({fmtShortcut('Mod+C')})</span>
                </button>
                <button class="context-menu-item" onClick={() => { setClipboard({ absPath: ctxMenu.absPath, isDir: ctxMenu.isDir, mode: 'cut' }); setCtxMenu(null); onToast(`已剪切: ${ctxMenu.name}`, 'info'); }}>
                  <span>剪切 ({fmtShortcut('Mod+X')})</span>
                </button>
                {clipboard && (
                  <button class="context-menu-item" onClick={() => { const dest = ctxMenu.isDir ? ctxMenu.absPath : ctxMenu.parentDir; const rp = ctxMenu.repoPath; const rc = ctxMenu.repoColor; setCtxMenu(null); void handlePasteInto(dest, rp, rc); }}>
                    <span>粘贴 ({fmtShortcut('Mod+V')})</span>
                  </button>
                )}
                <button class="context-menu-item" onClick={() => { const t = ctxMenu; setCtxMenu(null); void handleDuplicate(t.absPath, t.parentDir, t.repoPath, t.repoColor); }}>
                  <span>创建副本 ({fmtShortcut('Mod+D')})</span>
                </button>
                <button class="context-menu-item" onClick={() => { setRenamingPath(ctxMenu.absPath); setRenameValue(ctxMenu.name); setCtxMenu(null); }}>
                  <PencilIcon size={13} /><span>{t(locale, 'rename')} (F2)</span>
                </button>
                <button class="context-menu-item danger" onClick={() => { const target = ctxMenu; setCtxMenu(null); requestDelete(target.absPath, target.parentDir, target.name, target.isDir, target.repoPath, target.repoColor); }}>
                  <TrashIcon size={13} /><span>{t(locale, 'delete')} ({fmtShortcut('Mod+Backspace')})</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
