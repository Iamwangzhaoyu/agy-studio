import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { FileTreeNode, GitFileStatusCode, Locale, ProjectSnapshot } from '@shared/types';
import { bridge } from '../api';
import { t } from '../i18n';
import { ChevronIcon, FileIcon, FolderIcon, RefreshIcon } from './Icons';

interface Props {
  locale: Locale;
  snapshot: ProjectSnapshot | null;
  activeFilePath: string | null;
  autoReveal: boolean;
  onOpenFile: (absPath: string, repoPath?: string, repoColor?: string) => void;
  onAttachPath: (absPath: string, isDir: boolean, label: string) => void;
  onAddFolderToProject: () => void;
  onRefresh: () => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function FileTree({
  locale,
  snapshot,
  activeFilePath,
  autoReveal,
  onOpenFile,
  onAttachPath,
  onAddFolderToProject,
  onRefresh,
  onToast,
}: Props): JSX.Element {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [childrenMap, setChildrenMap] = useState<Record<string, FileTreeNode[]>>({});
  const [creatingIn, setCreatingIn] = useState<{ dir: string; isDir: boolean } | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Build map of absPath -> Git status for coloring
  const statusEntries: Array<[string, GitFileStatusCode]> = [];
  if (snapshot) {
    for (const r of snapshot.repos) {
      for (const f of r.conflicts) statusEntries.push([f.absPath, 'U']);
      for (const f of r.staged) statusEntries.push([f.absPath, f.indexStatus === ' ' ? 'M' : f.indexStatus]);
      for (const f of r.changes) statusEntries.push([f.absPath, f.untracked ? '?' : (f.worktreeStatus === ' ' ? 'M' : f.worktreeStatus)]);
    }
  }

  const roots = snapshot
    ? [
        ...snapshot.repos.map((r) => ({
          path: r.repo.path,
          name: r.repo.name,
          repoPath: r.repo.path,
          color: r.repo.color,
        })),
        ...snapshot.nonGitRoots.map((d) => ({
          path: d,
          name: d.split(/[\\/]/).pop() || d,
          repoPath: undefined,
          color: '#94a3b8',
        })),
      ]
    : [];

  const loadDir = async (dirPath: string, repoPath?: string, repoColor?: string) => {
    try {
      const res = await bridge.callTool<{ nodes: FileTreeNode[] }>('agy_fs_list_dir', {
        dirPath,
        repoPath,
        repoColor,
        statusEntries,
      });
      setChildrenMap((prev) => ({ ...prev, [dirPath]: res.nodes || [] }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  // Auto-expand top-level roots on snapshot load/change
  useEffect(() => {
    if (!snapshot) return;
    const nextExpanded: Record<string, boolean> = { ...expanded };
    for (const r of roots) {
      if (nextExpanded[r.path] === undefined) {
        nextExpanded[r.path] = true;
      }
      if (nextExpanded[r.path]) {
        void loadDir(r.path, r.repoPath, r.color);
      }
    }
    setExpanded(nextExpanded);
  }, [snapshot?.project.id, snapshot?.rev]);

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
      if (!childrenMap[p]) void loadDir(p, matchedRoot.repoPath, matchedRoot.color);
    }
  }, [activeFilePath, autoReveal]);

  const toggleDir = (dirPath: string, repoPath?: string, repoColor?: string) => {
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen) {
      void loadDir(dirPath, repoPath, repoColor);
    }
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
      await loadDir(parent, repoPath, repoColor);
      if (!isDir && res.absPath) {
        onOpenFile(res.absPath, repoPath, repoColor);
      }
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleRenameSubmit = async (e: Event, absPath: string, parentDir: string, repoPath?: string, repoColor?: string) => {
    e.preventDefault();
    if (!renameValue.trim()) {
      setRenamingPath(null);
      return;
    }
    try {
      await bridge.callTool('agy_fs_rename', { absPath, newName: renameValue.trim() });
      setRenamingPath(null);
      await loadDir(parentDir, repoPath, repoColor);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleDelete = async (absPath: string, parentDir: string, name: string, repoPath?: string, repoColor?: string) => {
    if (!confirm(`${t(locale, 'delete')} "${name}"?`)) return;
    try {
      await bridge.callTool('agy_fs_delete', { absPath });
      await loadDir(parentDir, repoPath, repoColor);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const renderNodes = (nodes: FileTreeNode[], depth: number, parentDir: string, repoPath?: string, repoColor?: string): JSX.Element[] => {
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
            <button
              class="tab-icon-btn at-btn"
              title={t(locale, 'attachFileContext')}
              onClick={() => onAttachPath(node.absPath, node.isDir, node.name)}
            >
              @
            </button>
            {node.isDir && (
              <>
                <button
                  class="tab-icon-btn"
                  title={t(locale, 'newFile')}
                  onClick={() => {
                    setExpanded((prev) => ({ ...prev, [node.absPath]: true }));
                    setCreatingIn({ dir: node.absPath, isDir: false });
                    setNewName('');
                  }}
                >
                  +
                </button>
                <button
                  class="tab-icon-btn"
                  title={t(locale, 'newFolder')}
                  onClick={() => {
                    setExpanded((prev) => ({ ...prev, [node.absPath]: true }));
                    setCreatingIn({ dir: node.absPath, isDir: true });
                    setNewName('');
                  }}
                >
                  📁
                </button>
              </>
            )}
            <button
              class="tab-icon-btn"
              title={t(locale, 'rename')}
              onClick={() => {
                setRenamingPath(node.absPath);
                setRenameValue(node.name);
              }}
            >
              ✎
            </button>
            <button
              class="tab-icon-btn"
              title={t(locale, 'delete')}
              onClick={() => handleDelete(node.absPath, parentDir, node.name, repoPath, repoColor)}
            >
              🗑
            </button>
          </span>
        </div>,
      );

      if (node.isDir && isOpen) {
        const kids = childrenMap[node.absPath] || [];
        rows.push(...renderNodes(kids, depth + 1, node.absPath, repoPath, repoColor));
      }
    }

    return rows;
  };

  return (
    <>
      <div class="sidebar-header">
        <span>{snapshot?.project.name || t(locale, 'files')}</span>
        <div style={{ display: 'flex', gap: '2px' }}>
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
          return (
            <div key={root.path}>
              <div
                class="tree-row"
                style={{ paddingLeft: '6px', fontWeight: 600, background: 'var(--bg-tertiary)' }}
                onClick={() => toggleDir(root.path, root.repoPath, root.color)}
              >
                <ChevronIcon open={isOpen} />
                <span class="repo-dot" style={{ background: root.color }} />
                <span class="tree-row-label" title={root.path}>
                  {root.name}
                </span>
                <span class="tree-row-actions" onClick={(e) => e.stopPropagation()}>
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
                      setCreatingIn({ dir: root.path, isDir: false });
                      setNewName('');
                    }}
                  >
                    +
                  </button>
                  <button
                    class="tab-icon-btn"
                    title={t(locale, 'newFolder')}
                    onClick={() => {
                      setExpanded((prev) => ({ ...prev, [root.path]: true }));
                      setCreatingIn({ dir: root.path, isDir: true });
                      setNewName('');
                    }}
                  >
                    📁
                  </button>
                </span>
              </div>
              {isOpen && renderNodes(kids, 1, root.path, root.repoPath, root.color)}
            </div>
          );
        })}
      </div>
    </>
  );
}
