import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { FileTreeNode, GitFileStatusCode, Locale, ProjectSnapshot } from '@shared/types';
import { bridge, copyToClipboard } from '../api';
import { t } from '../i18n';
import { ChevronIcon, FileIcon, FolderIcon, RefreshIcon } from './Icons';

interface Props {
  locale: Locale;
  snapshot: ProjectSnapshot | null;
  activeFilePath: string | null;
  autoReveal: boolean;
  onOpenFile: (absPath: string, repoPath?: string, repoColor?: string) => void;
  onOpenFileToSide: (absPath: string, repoPath?: string, repoColor?: string) => void;
  onOpenDiff: (absPath: string, relPath: string, repoPath: string, repoName: string, repoColor: string) => void;
  onFindInFolder: (includePath: string) => void;
  onAttachPath: (absPath: string, isDir: boolean, label: string) => void;
  onAddFolderToProject: () => void;
  onRefresh: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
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

export function FileTree({
  locale,
  snapshot,
  activeFilePath,
  autoReveal,
  onOpenFile,
  onOpenFileToSide,
  onOpenDiff,
  onFindInFolder,
  onAttachPath,
  onAddFolderToProject,
  onRefresh,
  onToast,
}: Props): JSX.Element {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [childrenMap, setChildrenMap] = useState<Record<string, FileTreeNode[]>>({});
  const [showIgnored, setShowIgnored] = useState(false);
  const [creatingIn, setCreatingIn] = useState<{ dir: string; isDir: boolean; repoPath?: string; repoColor?: string } | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  // Build JSON Schema 2020-12 compliant array of { path, status } objects
  const statusEntries: Array<{ path: string; status: GitFileStatusCode }> = [];
  if (snapshot) {
    for (const r of snapshot.repos) {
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

  const roots = snapshot
    ? [
        ...snapshot.repos.map((r) => ({
          path: r.repo.path,
          name: r.repo.name,
          repoPath: r.repo.path,
          repoName: r.repo.name,
          color: r.repo.color,
        })),
        ...snapshot.nonGitRoots.map((d) => ({
          path: d,
          name: d.split(/[\\/]/).pop() || d,
          repoPath: undefined,
          repoName: d.split(/[\\/]/).pop() || d,
          color: '#94a3b8',
        })),
      ]
    : [];

  const loadDir = async (dirPath: string, repoPath?: string, repoColor?: string, ignoredFlag = showIgnored) => {
    try {
      const res = await bridge.callTool<{ nodes: FileTreeNode[] }>('agy_fs_list_dir', {
        dirPath,
        repoPath,
        repoColor,
        showIgnored: ignoredFlag,
        statusEntries,
      });
      setChildrenMap((prev) => ({ ...prev, [dirPath]: res.nodes || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  // Close context menu on any outside click / Esc
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  // Auto-expand top-level roots on snapshot load/change & reload expanded folders
  useEffect(() => {
    if (!snapshot) return;
    const nextExpanded: Record<string, boolean> = { ...expanded };
    for (const r of roots) {
      if (nextExpanded[r.path] === undefined) {
        nextExpanded[r.path] = true;
      }
    }
    setExpanded(nextExpanded);

    // Reload all currently expanded directories so child entries stay fresh
    for (const r of roots) {
      if (nextExpanded[r.path]) {
        void loadDir(r.path, r.repoPath, r.color, showIgnored);
      }
      for (const [dir, isOpen] of Object.entries(nextExpanded)) {
        if (isOpen && dir !== r.path && dir.startsWith(r.path + '/')) {
          void loadDir(dir, r.repoPath, r.color, showIgnored);
        }
      }
    }
  }, [snapshot?.project.id, snapshot?.rev, showIgnored]);

  // Auto-reveal active file ancestors
  useEffect(() => {
    if (!autoReveal || !activeFilePath || !snapshot) return;
    const matchedRoot = roots.find((r) => activeFilePath.startsWith(r.path));
    if (!matchedRoot) return;
    const rel = activeFilePath.slice(matchedRoot.path.length).replace(/^[\\/]/, '');
    const parts = rel.split(/[\\/]/);
    if (parts.length <= 1) return;
    let cur = matchedRoot.path;
    const toExpand: string[] = [cur];
    for (let i = 0; i < parts.length - 1; i++) {
      cur = `${cur}/${parts[i]}`;
      toExpand.push(cur);
    }
    setExpanded((prev) => {
      const next = { ...prev };
      for (const p of toExpand) next[p] = true;
      return next;
    });
    for (const p of toExpand) {
      if (!childrenMap[p]) void loadDir(p, matchedRoot.repoPath, matchedRoot.color, showIgnored);
    }
  }, [activeFilePath, autoReveal]);

  const toggleDir = (dirPath: string, repoPath?: string, repoColor?: string) => {
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen) {
      void loadDir(dirPath, repoPath, repoColor, showIgnored);
    }
  };

  const computeIncludePath = (absPath: string, rootName: string, rootPath: string): string => {
    if (absPath === rootPath) return `./${rootName}`;
    const sub = absPath.slice(rootPath.length).replace(/^[\\/]/, '').replace(/\\/g, '/');
    return `./${rootName}/${sub}`;
  };

  const openMenu = (e: MouseEvent, info: Omit<ContextMenuState, 'x' | 'y'>) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(e.clientX, window.innerWidth - 210);
    const y = Math.min(e.clientY, window.innerHeight - 260);
    setCtxMenu({ ...info, x: Math.max(4, x), y: Math.max(4, y) });
  };

  const handleCreateSubmit = async (e: Event, repoPath?: string, repoColor?: string) => {
    e.preventDefault();
    if (!creatingIn || !newName.trim()) return;
    try {
      const res = await bridge.callTool<{ absPath: string }>('agy_fs_create', {
        parentDir: creatingIn.dir,
        name: newName.trim(),
        isDir: creatingIn.isDir,
      });
      const parent = creatingIn.dir;
      const isDir = creatingIn.isDir;
      setCreatingIn(null);
      setNewName('');
      await loadDir(parent, repoPath, repoColor, showIgnored);
      if (!isDir && res.absPath) {
        onOpenFile(res.absPath, repoPath, repoColor);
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
    repoPath?: string,
    repoColor?: string,
  ) => {
    e.preventDefault();
    if (!renameValue.trim()) {
      setRenamingPath(null);
      return;
    }
    try {
      await bridge.callTool('agy_fs_rename', { absPath, newName: renameValue.trim() });
      setRenamingPath(null);
      await loadDir(parentDir, repoPath, repoColor, showIgnored);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleDelete = async (
    absPath: string,
    parentDir: string,
    name: string,
    repoPath?: string,
    repoColor?: string,
  ) => {
    if (!confirm(`${t(locale, 'delete')} "${name}"?`)) return;
    try {
      await bridge.callTool('agy_fs_delete', { absPath });
      await loadDir(parentDir, repoPath, repoColor, showIgnored);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const renderNodes = (
    nodes: FileTreeNode[],
    depth: number,
    parentDir: string,
    rootPath: string,
    rootName: string,
    repoPath?: string,
    repoColor?: string,
  ): JSX.Element[] => {
    const rows: JSX.Element[] = [];

    if (creatingIn && creatingIn.dir === parentDir) {
      rows.push(
        <form
          key="__create__"
          style={{ padding: `2px 8px 2px ${depth * 14 + 12}px` }}
          onSubmit={(e) => handleCreateSubmit(e, repoPath, repoColor)}
        >
          <input
            class="sc-input"
            autoFocus
            value={newName}
            placeholder={creatingIn.isDir ? t(locale, 'newFolder') : t(locale, 'newFile')}
            onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setCreatingIn(null);
            }}
            onBlur={() => setCreatingIn(null)}
          />
        </form>,
      );
    }

    for (const node of nodes) {
      const isOpen = !!expanded[node.absPath];
      const isSelected = activeFilePath === node.absPath;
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
          class={`tree-row ${isSelected ? 'selected' : ''}`}
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
          draggable
          onDragStart={(e) => {
            e.dataTransfer?.setData('text/plain', node.absPath);
          }}
          onClick={() => {
            if (node.isDir) toggleDir(node.absPath, repoPath, repoColor);
            else onOpenFile(node.absPath, repoPath, repoColor);
          }}
          onContextMenu={(e) =>
            openMenu(e, {
              absPath: node.absPath,
              relFromProject,
              relFromRepo: node.relPath,
              name: node.name,
              isDir: node.isDir,
              isRoot: false,
              parentDir,
              repoPath,
              repoName: rootName,
              repoColor,
            })
          }
        >
          {node.isDir ? (
            <>
              <ChevronIcon open={isOpen} />
              <FolderIcon open={isOpen} />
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
              onSubmit={(e) => handleRenameSubmit(e, node.absPath, parentDir, repoPath, repoColor)}
            >
              <input
                class="sc-input"
                style={{ height: '20px', padding: '1px 4px' }}
                autoFocus
                value={renameValue}
                onInput={(e) => setRenameValue((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setRenamingPath(null);
                }}
                onBlur={() => setRenamingPath(null)}
              />
            </form>
          ) : (
            <span class="tree-row-label" style={{ color: statusColor }} title={node.absPath}>
              {node.name}
            </span>
          )}

          {node.gitStatus && !node.isDir && <span class={`git-badge ${node.gitStatus}`}>{node.gitStatus}</span>}

          <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
            {node.isDir ? (
              <button
                class="tab-icon-btn"
                data-tip={t(locale, 'findInFolder')}
                onClick={() => onFindInFolder(relFromProject)}
              >
                🔍
              </button>
            ) : (
              <button
                class="tab-icon-btn"
                data-tip={t(locale, 'openToSide')}
                onClick={() => onOpenFileToSide(node.absPath, repoPath, repoColor)}
              >
                ◫
              </button>
            )}
            <button
              class="tab-icon-btn at-btn"
              data-tip={t(locale, 'attachFileContext')}
              onClick={() => onAttachPath(node.absPath, node.isDir, node.name)}
            >
              @
            </button>
          </span>
        </div>,
      );

      if (node.isDir && isOpen) {
        const kids = childrenMap[node.absPath] || [];
        rows.push(...renderNodes(kids, depth + 1, node.absPath, rootPath, rootName, repoPath, repoColor));
      }
    }

    return rows;
  };

  return (
    <>
      <div class="sidebar-header">
        <span>{snapshot?.project.name || t(locale, 'files')}</span>
        <div style={{ display: 'flex', gap: '2px' }}>
          <button
            class={`icon-btn ${showIgnored ? 'active' : ''}`}
            title={t(locale, 'showIgnoredDirs')}
            onClick={() => setShowIgnored((v) => !v)}
          >
            👁
          </button>
          <button class="icon-btn" title={t(locale, 'addFolderToProject')} onClick={onAddFolderToProject}>
            +📁
          </button>
          <button class="icon-btn" title={t(locale, 'refresh')} onClick={onRefresh}>
            <RefreshIcon />
          </button>
        </div>
      </div>

      <div class="sidebar-scroll">
        {roots.map((root) => {
          const isOpen = !!expanded[root.path];
          const kids = childrenMap[root.path] || [];
          const rootInclude = `./${root.name}`;
          return (
            <div key={root.path}>
              <div
                class="tree-row"
                style={{ paddingLeft: '6px', fontWeight: 600, background: 'var(--bg-tertiary)' }}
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
                <span class="tree-row-label" title={root.path}>
                  {root.name}
                </span>
                <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    class="tab-icon-btn"
                    title={t(locale, 'findInFolder')}
                    onClick={() => onFindInFolder(rootInclude)}
                  >
                    🔍
                  </button>
                  <button
                    class="tab-icon-btn at-btn"
                    title={t(locale, 'attachFileContext')}
                    onClick={() => onAttachPath(root.path, true, root.name)}
                  >
                    @
                  </button>
                  <button
                    class="tab-icon-btn"
                    title={t(locale, 'newFile')}
                    onClick={() => {
                      setExpanded((prev) => ({ ...prev, [root.path]: true }));
                      setCreatingIn({ dir: root.path, isDir: false, repoPath: root.repoPath, repoColor: root.color });
                      setNewName('');
                    }}
                  >
                    +
                  </button>
                </span>
              </div>
              {isOpen && renderNodes(kids, 1, root.path, root.path, root.name, root.repoPath, root.color)}
            </div>
          );
        })}
      </div>

      {/* Right-click Context Menu */}
      {ctxMenu && (
        <div
          class="context-menu"
          style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          {ctxMenu.isDir ? (
            <>
              <button
                class="context-menu-item"
                onClick={() => {
                  onFindInFolder(ctxMenu.relFromProject);
                  setCtxMenu(null);
                }}
              >
                🔍 {t(locale, 'findInFolder')}
              </button>
              <div class="context-menu-sep" />
              <button
                class="context-menu-item"
                onClick={() => {
                  setExpanded((prev) => ({ ...prev, [ctxMenu.absPath]: true }));
                  setCreatingIn({
                    dir: ctxMenu.absPath,
                    isDir: false,
                    repoPath: ctxMenu.repoPath,
                    repoColor: ctxMenu.repoColor,
                  });
                  setNewName('');
                  setCtxMenu(null);
                }}
              >
                📄 {t(locale, 'newFile')}
              </button>
              <button
                class="context-menu-item"
                onClick={() => {
                  setExpanded((prev) => ({ ...prev, [ctxMenu.absPath]: true }));
                  setCreatingIn({
                    dir: ctxMenu.absPath,
                    isDir: true,
                    repoPath: ctxMenu.repoPath,
                    repoColor: ctxMenu.repoColor,
                  });
                  setNewName('');
                  setCtxMenu(null);
                }}
              >
                📁 {t(locale, 'newFolder')}
              </button>
            </>
          ) : (
            <>
              <button
                class="context-menu-item"
                onClick={() => {
                  onOpenFile(ctxMenu.absPath, ctxMenu.repoPath, ctxMenu.repoColor);
                  setCtxMenu(null);
                }}
              >
                📄 {t(locale, 'viewSource')}
              </button>
              <button
                class="context-menu-item"
                onClick={() => {
                  onOpenFileToSide(ctxMenu.absPath, ctxMenu.repoPath, ctxMenu.repoColor);
                  setCtxMenu(null);
                }}
              >
                ◫ {t(locale, 'openToSide')}
              </button>
              {ctxMenu.repoPath && (
                <button
                  class="context-menu-item"
                  onClick={() => {
                    onOpenDiff(
                      ctxMenu.absPath,
                      ctxMenu.relFromRepo,
                      ctxMenu.repoPath!,
                      ctxMenu.repoName || '',
                      ctxMenu.repoColor || '#38BDF8',
                    );
                    setCtxMenu(null);
                  }}
                >
                  🔀 {t(locale, 'viewDiff')}
                </button>
              )}
              <button
                class="context-menu-item"
                onClick={async () => {
                  setCtxMenu(null);
                  const ok = await bridge.openInNativeFileView(ctxMenu.absPath);
                  if (!ok) onToast('Native fileView unavailable in current surface', 'info');
                }}
              >
                ↗ {t(locale, 'openInNativeView')}
              </button>
            </>
          )}

          <div class="context-menu-sep" />
          <button
            class="context-menu-item"
            onClick={() => {
              onAttachPath(ctxMenu.absPath, ctxMenu.isDir, ctxMenu.name);
              setCtxMenu(null);
            }}
          >
            @ {t(locale, 'attachFileContext')}
          </button>
          <button
            class="context-menu-item"
            onClick={async () => {
              await copyToClipboard(ctxMenu.absPath);
              onToast(t(locale, 'copiedPath'), 'success');
              setCtxMenu(null);
            }}
          >
            📋 {t(locale, 'copyPath')}
          </button>
          <button
            class="context-menu-item"
            onClick={async () => {
              await copyToClipboard(ctxMenu.relFromProject);
              onToast(t(locale, 'copiedPath'), 'success');
              setCtxMenu(null);
            }}
          >
            📋 {t(locale, 'copyRelPath')}
          </button>

          {!ctxMenu.isRoot && (
            <>
              <div class="context-menu-sep" />
              <button
                class="context-menu-item"
                onClick={() => {
                  setRenamingPath(ctxMenu.absPath);
                  setRenameValue(ctxMenu.name);
                  setCtxMenu(null);
                }}
              >
                ✎ {t(locale, 'rename')}
              </button>
              <button
                class="context-menu-item danger"
                onClick={() => {
                  const target = ctxMenu;
                  setCtxMenu(null);
                  void handleDelete(
                    target.absPath,
                    target.parentDir,
                    target.name,
                    target.repoPath,
                    target.repoColor,
                  );
                }}
              >
                🗑 {t(locale, 'delete')}
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}
