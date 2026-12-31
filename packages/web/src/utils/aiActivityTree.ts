import type { AgentActivityItem, ProjectSnapshot } from '@shared/types';

export type AiGitSyncState = 'uncommitted' | 'staged' | 'committed' | 'non-git';

export interface AggregatedAiFile {
  item: AgentActivityItem;
  fileName: string;
  relDir: string;
  badgeType: 'edit' | 'create' | 'read';
  badgeLabel: string;
  gitState: AiGitSyncState;
  reviewed: boolean;
  inCurrentProject: boolean;
}

export interface GroupedAiFileItem extends AggregatedAiFile {
  /** Path relative to the owning repo/root group (normalized with `/`). */
  relPathInGroup: string;
  /** Directory part of `relPathInGroup` without filename (normalized with `/`). */
  relDirInGroup: string;
}

export interface AiProjectGroup {
  id: string;
  name: string;
  rootPath: string;
  color?: string;
  branch?: string;
  isGitRepo: boolean;
  isExternal: boolean;
  latestTs: number;
  uncommittedCount: number;
  reviewedCount: number;
  files: GroupedAiFileItem[];
}

export interface AiTreeNode {
  id: string;
  name: string;
  fullRelPath: string;
  isDir: boolean;
  children?: AiTreeNode[];
  file?: GroupedAiFileItem;
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function isPathInside(target: string, root: string): boolean {
  const t = normPath(target);
  const r = normPath(root);
  if (!r) return false;
  return t === r || t.startsWith(`${r}/`);
}

function baseName(p: string): string {
  const clean = normPath(p);
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

function splitDirAndName(relPath: string): { dir: string; name: string } {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const idx = clean.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: clean };
  return { dir: clean.slice(0, idx), name: clean.slice(idx + 1) };
}

function inferExternalGroup(absPath: string): { id: string; name: string; rootPath: string } {
  const clean = normPath(absPath);
  const parts = clean.split('/').filter(Boolean);
  // Common macOS/Linux workspace layouts: /Users/<user>/<dir>/<project>/...
  if (parts.length >= 4 && (parts[0] === 'Users' || parts[0] === 'home')) {
    // e.g. /Users/alice/Documents/project/foo/src/a.ts -> take parent project dir
    const rootParts = parts.length >= 5 && ['Documents', 'Desktop', 'Downloads', 'Projects', 'project', 'workspace', 'code', 'dev'].includes(parts[2])
      ? parts.slice(0, Math.min(parts.length - 1, 5))
      : parts.slice(0, Math.min(parts.length - 1, 4));
    const rootPath = `/${rootParts.join('/')}`;
    return {
      id: `ext:${rootPath}`,
      name: rootParts[rootParts.length - 1] || 'External',
      rootPath,
    };
  }
  const parent = parts.length > 1 ? `/${parts.slice(0, Math.min(parts.length - 1, 3)).join('/')}` : '';
  return {
    id: `ext:${parent || 'other'}`,
    name: parent ? baseName(parent) : 'External',
    rootPath: parent,
  };
}

/**
 * Group aggregated AI files by owning Git repo (longest prefix match first),
 * then by project root folder, and finally by external project directory.
 */
export function groupAiFilesByProject(
  files: AggregatedAiFile[],
  snapshot?: ProjectSnapshot | null,
  projectRoots: string[] = [],
): AiProjectGroup[] {
  if (files.length === 0) return [];

  // Sort repos by path length descending so nested Git repos match before parent repos
  const sortedRepos = [...(snapshot?.repos || [])]
    .map((r) => ({
      path: normPath(r.repo.path),
      name: r.repo.name || baseName(r.repo.path),
      color: r.repo.color,
      branch: r.repo.branch,
    }))
    .sort((a, b) => b.path.length - a.path.length);

  const sortedRoots = [...projectRoots]
    .map((r) => normPath(r))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const groupsMap = new Map<string, AiProjectGroup>();

  const ensureGroup = (spec: {
    id: string;
    name: string;
    rootPath: string;
    color?: string;
    branch?: string;
    isGitRepo: boolean;
    isExternal: boolean;
  }): AiProjectGroup => {
    let g = groupsMap.get(spec.id);
    if (!g) {
      g = {
        ...spec,
        latestTs: 0,
        uncommittedCount: 0,
        reviewedCount: 0,
        files: [],
      };
      groupsMap.set(spec.id, g);
    }
    return g;
  };

  for (const f of files) {
    const absNorm = normPath(f.item.absPath);
    let group: AiProjectGroup;
    let relPathInGroup = f.fileName;

    const matchedRepo = sortedRepos.find((r) => isPathInside(absNorm, r.path));
    if (matchedRepo) {
      group = ensureGroup({
        id: `repo:${matchedRepo.path}`,
        name: matchedRepo.name,
        rootPath: matchedRepo.path,
        color: matchedRepo.color,
        branch: matchedRepo.branch,
        isGitRepo: true,
        isExternal: !f.inCurrentProject,
      });
      relPathInGroup = absNorm.startsWith(`${matchedRepo.path}/`)
        ? absNorm.slice(matchedRepo.path.length + 1)
        : f.fileName;
    } else {
      const matchedRoot = sortedRoots.find((r) => isPathInside(absNorm, r));
      if (matchedRoot) {
        group = ensureGroup({
          id: `root:${matchedRoot}`,
          name: baseName(matchedRoot),
          rootPath: matchedRoot,
          isGitRepo: false,
          isExternal: false,
        });
        relPathInGroup = absNorm.startsWith(`${matchedRoot}/`)
          ? absNorm.slice(matchedRoot.length + 1)
          : f.fileName;
      } else {
        const ext = inferExternalGroup(absNorm);
        group = ensureGroup({
          id: ext.id,
          name: ext.name,
          rootPath: ext.rootPath,
          isGitRepo: false,
          isExternal: true,
        });
        relPathInGroup =
          ext.rootPath && absNorm.startsWith(`${ext.rootPath}/`)
            ? absNorm.slice(ext.rootPath.length + 1)
            : f.fileName;
      }
    }

    const { dir } = splitDirAndName(relPathInGroup);
    const groupedItem: GroupedAiFileItem = {
      ...f,
      relPathInGroup,
      relDirInGroup: dir,
    };
    group.files.push(groupedItem);
    if (f.item.ts > group.latestTs) group.latestTs = f.item.ts;
    if (f.gitState === 'uncommitted' || f.gitState === 'staged') group.uncommittedCount += 1;
    if (f.reviewed) group.reviewedCount += 1;
  }

  const groups = [...groupsMap.values()];
  for (const g of groups) {
    g.files.sort((a, b) => b.item.ts - a.item.ts);
  }
  groups.sort((a, b) => {
    // Current project groups always before external groups
    if (a.isExternal !== b.isExternal) return a.isExternal ? 1 : -1;
    if (b.latestTs !== a.latestTs) return b.latestTs - a.latestTs;
    return a.name.localeCompare(b.name);
  });

  return groups;
}

interface InternalDirNode {
  name: string;
  fullRelPath: string;
  dirs: Map<string, InternalDirNode>;
  files: GroupedAiFileItem[];
}

/**
 * Build a compact folder tree for a single project group's AI files.
 * Compresses single-child directory chains (e.g. `packages/web/src/components`),
 * sorts directories before files, and preserves full `GroupedAiFileItem` metadata.
 */
export function buildAiFileTree(files: GroupedAiFileItem[], groupId: string): AiTreeNode[] {
  if (files.length === 0) return [];

  const root: InternalDirNode = {
    name: '',
    fullRelPath: '',
    dirs: new Map(),
    files: [],
  };

  for (const f of files) {
    const cleanRel = (f.relPathInGroup || f.fileName).replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = cleanRel.split('/').filter(Boolean);
    if (parts.length <= 1) {
      root.files.push(f);
      continue;
    }
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const rel = cur.fullRelPath ? `${cur.fullRelPath}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, fullRelPath: rel, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push(f);
  }

  const convertDir = (dirNode: InternalDirNode): AiTreeNode => {
    // Compact single-child directory chains with no files
    let cur = dirNode;
    let displayName = cur.name;
    let fullRel = cur.fullRelPath;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const [onlyChild] = cur.dirs.values();
      displayName = `${displayName}/${onlyChild.name}`;
      fullRel = onlyChild.fullRelPath;
      cur = onlyChild;
    }

    const childDirs = [...cur.dirs.values()]
      .map(convertDir)
      .sort((a, b) => a.name.localeCompare(b.name));
    const childFiles: AiTreeNode[] = [...cur.files]
      .sort((a, b) => b.item.ts - a.item.ts || a.fileName.localeCompare(b.fileName))
      .map((f) => ({
        id: `${groupId}:file:${f.item.absPath}`,
        name: f.fileName,
        fullRelPath: f.relPathInGroup,
        isDir: false,
        file: f,
      }));

    return {
      id: `${groupId}:dir:${fullRel}`,
      name: displayName,
      fullRelPath: fullRel,
      isDir: true,
      children: [...childDirs, ...childFiles],
    };
  };

  const topDirs = [...root.dirs.values()]
    .map(convertDir)
    .sort((a, b) => a.name.localeCompare(b.name));
  const topFiles: AiTreeNode[] = [...root.files]
    .sort((a, b) => b.item.ts - a.item.ts || a.fileName.localeCompare(b.fileName))
    .map((f) => ({
      id: `${groupId}:file:${f.item.absPath}`,
      name: f.fileName,
      fullRelPath: f.relPathInGroup,
      isDir: false,
      file: f,
    }));

  return [...topDirs, ...topFiles];
}

/** Collect all directory node IDs in a tree (for expand/collapse all). */
export function collectAiTreeDirIds(nodes: AiTreeNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: AiTreeNode[]) => {
    for (const n of list) {
      if (n.isDir) {
        ids.push(n.id);
        if (n.children) walk(n.children);
      }
    }
  };
  walk(nodes);
  return ids;
}
