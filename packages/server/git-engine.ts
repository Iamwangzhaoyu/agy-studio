import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BranchInfo,
  ConflictBlock,
  DiffHunk,
  DiffResult,
  GitActionResult,
  GitBlameLineInfo,
  GitChangedFile,
  GitCommitDraftResult,
  GitFileStatusCode,
  GitReflogEntry,
  GitTagInfo,
  GitWorktreeItem,
  HygieneIssue,
  ProjectSnapshot,
  ProjectTabConfig,
  RepoInfo,
  RepoStatusResult,
} from '@shared/types';
import {
  computeProjectRev,
  detectMergeState,
  discoverReposInProject,
  type DiscoveredRepo,
} from './discovery';
import {
  detectLanguage,
  FORCE_LOAD_MAX_BYTES,
  HARD_LARGE_BYTES,
  hasSuperLongLine,
  isBinaryBuffer,
  SOFT_LARGE_BYTES,
} from './fs-engine';
import { RepoWriteQueue } from './queue';
import { assertWithinAllowedRoots, execGit } from './security';

/**
 * Validate user-supplied Git ref / branch / tag names to prevent Git option/argument injection.
 * Rejects empty strings, leading '-', whitespace, NUL/control chars, and '..' traversal.
 */
export function assertSafeGitRef(ref: string, label = 'ref'): string {
  const clean = typeof ref === 'string' ? ref.trim() : '';
  if (
    !clean ||
    clean.startsWith('-') ||
    clean.includes('..') ||
    clean.includes('@{') ||
    /[\s\x00-\x1f\x7f:?*\[\\]/.test(clean) ||
    clean.endsWith('/') ||
    clean.endsWith('.lock')
  ) {
    throw new Error(`Invalid Git ${label}: ${ref}`);
  }
  return clean;
}
import type { StateStore } from './state';

export class GitEngine {
  constructor(
    private readonly state: StateStore,
    private readonly queue: RepoWriteQueue,
  ) {}

  private ensureRepoAllowed(repoPath: string): string {
    return assertWithinAllowedRoots(repoPath, this.state.getAllAllowedRoots());
  }

  private ensureFileInRepo(repoPath: string, relPath: string): { realRepo: string; absPath: string } {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const absPath = assertWithinAllowedRoots(path.resolve(realRepo, relPath), [realRepo]);
    return { realRepo, absPath };
  }

  async getProjectSnapshot(project: ProjectTabConfig): Promise<ProjectSnapshot> {
    const { repos, nonGitRoots } = discoverReposInProject(project);
    const results = await Promise.all(repos.map((r) => this.getRepoStatus(r)));
    return {
      project,
      repos: results,
      nonGitRoots,
      rev: computeProjectRev(project),
      timestamp: Date.now(),
    };
  }

  async getRepoStatus(discovered: DiscoveredRepo): Promise<RepoStatusResult> {
    const [statusRes, mergeState] = await Promise.all([
      execGit({
        cwd: discovered.path,
        args: ['status', '--porcelain=v2', '-b', '-z', '-uall'],
      }),
      detectMergeState(discovered.path),
    ]);

    let branch = 'HEAD';
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    let detached = false;

    const staged: GitChangedFile[] = [];
    const changes: GitChangedFile[] = [];
    const conflicts: GitChangedFile[] = [];

    if (statusRes.code === 0) {
      const tokens = statusRes.stdout.split('\0');
      for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry) continue;

        if (entry.startsWith('# branch.head ')) {
          const head = entry.slice('# branch.head '.length).trim();
          if (head === '(detached)') {
            detached = true;
            branch = 'HEAD (detached)';
          } else {
            branch = head;
          }
          continue;
        }
        if (entry.startsWith('# branch.upstream ')) {
          upstream = entry.slice('# branch.upstream '.length).trim() || null;
          continue;
        }
        if (entry.startsWith('# branch.ab ')) {
          const m = entry.match(/\+(\d+)\s+-(\d+)/);
          if (m) {
            ahead = Number(m[1]);
            behind = Number(m[2]);
          }
          continue;
        }
        if (entry.startsWith('# ')) continue;

        if (entry.startsWith('1 ') || entry.startsWith('2 ') || entry.startsWith('u ')) {
          const type = entry[0];
          const xy = entry.slice(2, 4);
          const x = (xy[0] === '.' ? ' ' : xy[0]) as GitFileStatusCode | ' ';
          const y = (xy[1] === '.' ? ' ' : xy[1]) as GitFileStatusCode | ' ';

          let relPath = '';
          let origPath: string | undefined;

          if (type === '1') {
            // 1 XY sub mH mI mW hH hI path
            const parts = entry.split(' ');
            relPath = parts.slice(8).join(' ');
          } else if (type === '2') {
            // 2 XY sub mH mI mW hH hI Xscore path\0origPath
            const parts = entry.split(' ');
            relPath = parts.slice(9).join(' ');
            origPath = tokens[i + 1];
            i++;
          } else if (type === 'u') {
            // u XY sub m1 m2 m3 mW h1 h2 h3 path
            const parts = entry.split(' ');
            relPath = parts.slice(10).join(' ');
          }

          if (!relPath) continue;
          const absPath = path.join(discovered.path, relPath);
          const mtimeMs = safeMtime(absPath);

          const isConflicted = type === 'u' || x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
          const fileItem: GitChangedFile = {
            repoPath: discovered.path,
            repoName: discovered.name,
            repoColor: discovered.color,
            relPath,
            absPath,
            origPath,
            indexStatus: x,
            worktreeStatus: y,
            staged: x !== ' ' && !isConflicted,
            unstaged: y !== ' ' && !isConflicted,
            untracked: false,
            conflicted: isConflicted,
            mtimeMs,
          };

          if (isConflicted) {
            conflicts.push(fileItem);
          } else {
            if (fileItem.staged) staged.push(fileItem);
            if (fileItem.unstaged) changes.push(fileItem);
          }
          continue;
        }

        if (entry.startsWith('? ')) {
          const relPath = entry.slice(2);
          if (!relPath) continue;
          const absPath = path.join(discovered.path, relPath);
          changes.push({
            repoPath: discovered.path,
            repoName: discovered.name,
            repoColor: discovered.color,
            relPath,
            absPath,
            indexStatus: ' ',
            worktreeStatus: '?',
            staged: false,
            unstaged: true,
            untracked: true,
            conflicted: false,
            mtimeMs: safeMtime(absPath),
          });
        }
      }
    }

    const repo: RepoInfo = {
      id: discovered.path,
      name: discovered.name,
      path: discovered.path,
      rootPath: discovered.rootPath,
      relFromRoot: discovered.relFromRoot,
      color: discovered.color,
      branch,
      upstream,
      ahead,
      behind,
      detached,
      isWorktree: discovered.isWorktree,
      isSubmodule: discovered.isSubmodule,
      mergeState,
      stagedCount: staged.length,
      unstagedCount: changes.filter((c) => !c.untracked).length,
      untrackedCount: changes.filter((c) => c.untracked).length,
      conflictCount: conflicts.length,
    };

    return { repo, staged, changes, conflicts };
  }

  private async readGitObjectSafe(
    cwd: string,
    spec: string,
    forceLoad = false,
  ): Promise<{ exists: boolean; content: string; isBinary: boolean; tooLarge: boolean; largeFileMode: boolean; superLongLine: boolean }> {
    const sizeRes = await execGit({ cwd, args: ['cat-file', '-s', spec] });
    if (sizeRes.code !== 0) {
      return { exists: false, content: '', isBinary: false, tooLarge: false, largeFileMode: false, superLongLine: false };
    }
    const byteSize = Number(sizeRes.stdout.trim());
    const maxAllowed = forceLoad ? FORCE_LOAD_MAX_BYTES : HARD_LARGE_BYTES;
    if (Number.isFinite(byteSize) && byteSize > maxAllowed) {
      return { exists: true, content: '', isBinary: false, tooLarge: true, largeFileMode: true, superLongLine: false };
    }
    const showRes = await execGit({ cwd, args: ['show', spec] });
    if (showRes.code !== 0) {
      return { exists: false, content: '', isBinary: false, tooLarge: false, largeFileMode: false, superLongLine: false };
    }
    const buf = Buffer.from(showRes.stdout, 'utf8');
    if (showRes.stdout.includes('\0') || isBinaryBuffer(buf)) {
      return { exists: true, content: '', isBinary: true, tooLarge: false, largeFileMode: false, superLongLine: false };
    }
    const superLongLine = hasSuperLongLine(showRes.stdout);
    const largeFileMode = (Number.isFinite(byteSize) && byteSize > SOFT_LARGE_BYTES) || superLongLine;
    if (superLongLine && !forceLoad) {
      return { exists: true, content: '', isBinary: false, tooLarge: true, largeFileMode: true, superLongLine: true };
    }
    return { exists: true, content: showRes.stdout, isBinary: false, tooLarge: false, largeFileMode, superLongLine };
  }

  async getFileDiff(params: {
    repoPath: string;
    relPath: string;
    mode: 'working' | 'staged' | 'branch';
    compareRef?: string;
    twoDot?: boolean;
    ignoreWhitespace?: boolean;
    includeWorkingTree?: boolean;
    forceLoad?: boolean;
    smartFallback?: boolean;
    activityTs?: number;
  }): Promise<DiffResult> {
    const { realRepo, absPath } = this.ensureFileInRepo(params.repoPath, params.relPath);
    const gitRel = params.relPath.replace(/\\/g, '/');
    const forceLoad = Boolean(params.forceLoad);
    const maxAllowed = forceLoad ? FORCE_LOAD_MAX_BYTES : HARD_LARGE_BYTES;

    let isUntracked = false;
    let isDeleted = false;
    let conflicted = false;

    const statusCheck = await execGit({
      cwd: realRepo,
      args: ['status', '--porcelain=v1', '--', gitRel],
    });
    const statusLine = statusCheck.stdout.split('\n')[0] || '';
    if (statusLine.startsWith('??')) isUntracked = true;
    if (statusLine.length >= 2) {
      const xy = statusLine.slice(0, 2);
      if (xy.includes('U') || xy === 'AA' || xy === 'DD') conflicted = true;
    }

    let baseRef = 'HEAD';
    let baseContent = '';
    let modifiedContent = '';
    let sha256 = '';
    let mtimeMs = 0;
    let isBinary = false;
    let tooLarge = false;
    let largeFileMode = false;
    let superLongLine = false;
    let editable = params.mode === 'working';

    if (params.mode === 'working') {
      baseRef = isUntracked ? '(New File)' : ':0 (Index)';
      if (fs.existsSync(absPath)) {
        const st = fs.statSync(absPath);
        mtimeMs = st.mtimeMs;
        if (st.size > maxAllowed) {
          tooLarge = true;
          largeFileMode = true;
          editable = false;
        } else {
          if (st.size > SOFT_LARGE_BYTES) largeFileMode = true;
          const buf = fs.readFileSync(absPath);
          if (isBinaryBuffer(buf)) {
            isBinary = true;
            editable = false;
          } else {
            const text = buf.toString('utf8');
            if (hasSuperLongLine(text)) {
              superLongLine = true;
              largeFileMode = true;
              if (!forceLoad) {
                tooLarge = true;
                editable = false;
              } else {
                modifiedContent = text;
                sha256 = crypto.createHash('sha256').update(buf).digest('hex');
              }
            } else {
              modifiedContent = text;
              sha256 = crypto.createHash('sha256').update(buf).digest('hex');
            }
          }
        }
      } else {
        isDeleted = true;
        editable = false;
      }

      if (!isUntracked && !isBinary && !tooLarge) {
        const idxObj = await this.readGitObjectSafe(realRepo, `:${gitRel}`, forceLoad);
        if (idxObj.exists) {
          if (idxObj.largeFileMode) largeFileMode = true;
          if (idxObj.superLongLine) superLongLine = true;
          if (idxObj.tooLarge) { tooLarge = true; editable = false; modifiedContent = ''; }
          else if (idxObj.isBinary) { isBinary = true; editable = false; modifiedContent = ''; }
          else baseContent = idxObj.content;
        } else {
          const headObj = await this.readGitObjectSafe(realRepo, `HEAD:${gitRel}`, forceLoad);
          baseRef = 'HEAD';
          if (headObj.largeFileMode) largeFileMode = true;
          if (headObj.superLongLine) superLongLine = true;
          if (headObj.tooLarge) { tooLarge = true; editable = false; modifiedContent = ''; }
          else if (headObj.isBinary) { isBinary = true; editable = false; modifiedContent = ''; }
          else baseContent = headObj.content;
        }
      }
    } else if (params.mode === 'staged') {
      baseRef = 'HEAD';
      editable = false;
      const [headObj, idxObj] = await Promise.all([
        this.readGitObjectSafe(realRepo, `HEAD:${gitRel}`, forceLoad),
        this.readGitObjectSafe(realRepo, `:${gitRel}`, forceLoad),
      ]);
      if (headObj.largeFileMode || idxObj.largeFileMode) largeFileMode = true;
      if (headObj.superLongLine || idxObj.superLongLine) superLongLine = true;
      if (headObj.tooLarge || idxObj.tooLarge) {
        tooLarge = true;
      } else if (headObj.isBinary || idxObj.isBinary) {
        isBinary = true;
      } else {
        baseContent = headObj.content;
        modifiedContent = idxObj.content;
        isDeleted = !idxObj.exists;
        sha256 = crypto.createHash('sha256').update(modifiedContent).digest('hex');
      }
    } else {
      const ref = assertSafeGitRef(params.compareRef || 'main', 'compareRef');
      if (params.twoDot) {
        baseRef = ref;
      } else {
        const mb = await execGit({ cwd: realRepo, args: ['merge-base', ref, 'HEAD'] });
        baseRef = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : ref;
      }
      const useWorktree = params.includeWorkingTree !== false;
      if (useWorktree) {
        if (fs.existsSync(absPath)) {
          const st = fs.statSync(absPath);
          mtimeMs = st.mtimeMs;
          if (st.size > maxAllowed) {
            tooLarge = true;
            largeFileMode = true;
          } else {
            if (st.size > SOFT_LARGE_BYTES) largeFileMode = true;
            const buf = fs.readFileSync(absPath);
            if (isBinaryBuffer(buf)) {
              isBinary = true;
            } else {
              const text = buf.toString('utf8');
              if (hasSuperLongLine(text)) {
                superLongLine = true;
                largeFileMode = true;
                if (!forceLoad) {
                  tooLarge = true;
                } else {
                  modifiedContent = text;
                  sha256 = crypto.createHash('sha256').update(buf).digest('hex');
                  editable = true;
                }
              } else {
                modifiedContent = text;
                sha256 = crypto.createHash('sha256').update(buf).digest('hex');
                editable = true;
              }
            }
          }
        } else {
          isDeleted = true;
        }
      } else {
        editable = false;
        const headObj = await this.readGitObjectSafe(realRepo, `HEAD:${gitRel}`, forceLoad);
        if (headObj.largeFileMode) largeFileMode = true;
        if (headObj.superLongLine) superLongLine = true;
        if (headObj.tooLarge) tooLarge = true;
        else if (headObj.isBinary) isBinary = true;
        else if (headObj.exists) {
          modifiedContent = headObj.content;
          sha256 = crypto.createHash('sha256').update(modifiedContent).digest('hex');
        } else {
          isDeleted = true;
        }
      }
      if (!isBinary && !tooLarge) {
        const baseObj = await this.readGitObjectSafe(realRepo, `${baseRef}:${gitRel}`, forceLoad);
        if (baseObj.largeFileMode) largeFileMode = true;
        if (baseObj.superLongLine) superLongLine = true;
        if (baseObj.tooLarge) { tooLarge = true; editable = false; modifiedContent = ''; }
        else if (baseObj.isBinary) { isBinary = true; editable = false; modifiedContent = ''; }
        else baseContent = baseObj.content;
      }
    }

    // Parse hunks for hunk-level stage/unstage/revert
    let hunks: DiffHunk[] = [];
    if (!isBinary && !tooLarge && !isUntracked) {
      const diffArgs = ['diff', '--unified=3', '--no-color'];
      if (params.ignoreWhitespace) diffArgs.push('-w');
      if (params.mode === 'staged') {
        diffArgs.push('--cached');
      } else if (params.mode === 'branch') {
        diffArgs.push(baseRef);
      }
      diffArgs.push('--', gitRel);
      const diffOut = await execGit({ cwd: realRepo, args: diffArgs });
      if (diffOut.code === 0 && diffOut.stdout) {
        hunks = parseUnifiedDiffHunks(diffOut.stdout);
      }
    }

    const conflicts = conflicted ? parseConflictBlocks(modifiedContent) : [];
    const draft = editable ? this.state.getDraft(absPath) : null;

    if (
      params.smartFallback &&
      params.mode === 'working' &&
      !isUntracked &&
      !isBinary &&
      !tooLarge &&
      !conflicted &&
      hunks.length === 0
    ) {
      // 1) Fall back to staged diff (HEAD -> Index) if changes were already staged
      try {
        const stagedDiff = await this.getFileDiff({
          ...params,
          mode: 'staged',
          smartFallback: false,
        });
        if (stagedDiff.hunks.length > 0 || stagedDiff.isDeleted) {
          return {
            ...stagedDiff,
            diffSource: 'staged',
            baseRef: 'HEAD → 已暂存',
          };
        }
      } catch {
        // non-fatal; continue to commit fallback
      }

      // 2) Fall back to latest relevant commit diff (commit~1 -> commit) if already committed
      try {
        const logRes = await execGit({
          cwd: realRepo,
          args: ['log', '--follow', '-n', '8', '--format=%H%x1f%ct%x1f%s', '--', gitRel],
        });
        if (logRes.code === 0 && logRes.stdout.trim()) {
          const commits = logRes.stdout
            .trim()
            .split('\n')
            .map((line) => {
              const [hash, secRaw, ...rest] = line.split('\x1f');
              return {
                hash: (hash || '').trim(),
                tsMs: Number(secRaw || 0) * 1000,
                subject: rest.join('\x1f').trim(),
              };
            })
            .filter((c) => /^[0-9a-fA-F]{4,64}$/.test(c.hash));

          if (commits.length > 0) {
            let chosen = commits[0];
            if (typeof params.activityTs === 'number' && Number.isFinite(params.activityTs) && params.activityTs > 0) {
              const afterOrNear = commits.filter((c) => c.tsMs >= params.activityTs! - 2000);
              if (afterOrNear.length > 0) {
                chosen = afterOrNear.reduce((best, cur) => {
                  const bestDelta = Math.abs(best.tsMs - params.activityTs!);
                  const curDelta = Math.abs(cur.tsMs - params.activityTs!);
                  // Prefer closest timestamp; on exact tie (same second), keep newer commit (earlier in git log)
                  return curDelta < bestDelta ? cur : best;
                }, afterOrNear[0]);
              }
            }
            const commitDiff = await this.getCommitFileDiff(realRepo, chosen.hash, gitRel);
            if (commitDiff.hunks.length > 0 || commitDiff.isUntracked || commitDiff.isDeleted) {
              return {
                ...commitDiff,
                diffSource: 'commit',
                resolvedCommitHash: chosen.hash,
                resolvedCommitMessage: chosen.subject,
              };
            }
          }
        }
      } catch {
        // non-fatal; return original working diff below
      }
    }

    return {
      repoPath: realRepo,
      relPath: gitRel,
      absPath,
      mode: params.mode,
      diffSource: params.mode,
      baseRef,
      baseContent,
      modifiedContent,
      sha256,
      mtimeMs,
      language: detectLanguage(gitRel),
      isBinary,
      tooLarge,
      largeFileMode: largeFileMode || undefined,
      superLongLine: superLongLine || undefined,
      isUntracked,
      isDeleted,
      conflicted,
      conflicts,
      hunks,
      editable,
      draft,
    };
  }

  async compareBranchFiles(params: {
    repoPath: string;
    targetRef: string;
    includeWorkingTree?: boolean;
    twoDot?: boolean;
  }): Promise<{ files: GitChangedFile[]; baseRef: string }> {
    const realRepo = this.ensureRepoAllowed(params.repoPath);
    const repoName = path.basename(realRepo);
    const safeTargetRef = assertSafeGitRef(params.targetRef, 'targetRef');
    let baseRef = safeTargetRef;

    if (!params.twoDot) {
      const mb = await execGit({ cwd: realRepo, args: ['merge-base', safeTargetRef, 'HEAD'] });
      if (mb.code === 0 && mb.stdout.trim()) {
        baseRef = mb.stdout.trim();
      }
    }

    const args = params.includeWorkingTree
      ? ['diff', '--name-status', '-z', baseRef, '--']
      : ['diff', '--name-status', '-z', baseRef, 'HEAD', '--'];

    const res = await execGit({ cwd: realRepo, args });
    const files: GitChangedFile[] = [];
    if (res.code === 0 && res.stdout) {
      const tokens = res.stdout.split('\0').filter(Boolean);
      for (let i = 0; i < tokens.length; i++) {
        const statusTok = tokens[i];
        const code = (statusTok[0] || 'M') as GitFileStatusCode;
        if (code === 'R' || code === 'C') {
          const origPath = tokens[i + 1];
          const relPath = tokens[i + 2];
          i += 2;
          if (!relPath) continue;
          const absPath = path.join(realRepo, relPath);
          files.push({
            repoPath: realRepo,
            repoName,
            repoColor: '#38BDF8',
            relPath,
            absPath,
            origPath,
            indexStatus: code,
            worktreeStatus: ' ',
            staged: false,
            unstaged: false,
            untracked: false,
            conflicted: false,
            mtimeMs: safeMtime(absPath),
          });
        } else {
          const relPath = tokens[i + 1];
          i += 1;
          if (!relPath) continue;
          const absPath = path.join(realRepo, relPath);
          files.push({
            repoPath: realRepo,
            repoName,
            repoColor: '#38BDF8',
            relPath,
            absPath,
            indexStatus: code,
            worktreeStatus: ' ',
            staged: false,
            unstaged: false,
            untracked: false,
            conflicted: false,
            mtimeMs: safeMtime(absPath),
          });
        }
      }
    }

    return { files, baseRef };
  }

  async stageFiles(repoPath: string, relPaths: string[]): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const args = relPaths.length === 0 ? ['add', '-A'] : ['add', '-A', '--', ...relPaths];
      const res = await execGit({ cwd: realRepo, args });
      return toActionResult(res);
    });
  }

  async unstageFiles(repoPath: string, relPaths: string[]): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      // Handle repositories with no commits yet gracefully
      const hasHead = (await execGit({ cwd: realRepo, args: ['rev-parse', '--verify', '--quiet', 'HEAD'] })).code === 0;
      const args = hasHead
        ? (relPaths.length === 0 ? ['reset', 'HEAD', '--'] : ['reset', 'HEAD', '--', ...relPaths])
        : (relPaths.length === 0 ? ['rm', '--cached', '-r', '.'] : ['rm', '--cached', '--', ...relPaths]);
      const res = await execGit({ cwd: realRepo, args });
      return toActionResult(res);
    });
  }

  async discardFiles(repoPath: string, relPaths: string[]): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const untracked: string[] = [];
      const tracked: string[] = [];

      // CRITICAL: pass -uall so untracked files inside newly created directories are listed individually
      // (matching getRepoStatus), preventing false "pathspec did not match" errors on discard!
      const status = await execGit({ cwd: realRepo, args: ['status', '--porcelain=v1', '-z', '-uall'] });
      const untrackedSet = new Set<string>();
      for (const tok of status.stdout.split('\0')) {
        if (tok.startsWith('?? ')) untrackedSet.add(tok.slice(3));
      }

      if (relPaths.length === 0) {
        const hasIndexEntries =
          (await execGit({ cwd: realRepo, args: ['ls-files', '--'] })).stdout.trim().length > 0;
        let res1: { code: number; stdout: string; stderr: string } = { code: 0, stdout: '', stderr: '' };
        if (hasIndexEntries) {
          res1 = await execGit({ cwd: realRepo, args: ['checkout', '--', '.'] });
        }
        const res2 = await execGit({ cwd: realRepo, args: ['clean', '-fd'] });
        if (res1.code === 0 && res2.code === 0) {
          this.state.clearDraftsUnder(realRepo);
        }
        return res1.code === 0 ? toActionResult(res2) : toActionResult(res1);
      }

      for (const rel of relPaths) {
        const norm = rel.replace(/\\/g, '/');
        if (untrackedSet.has(norm)) untracked.push(norm);
        else tracked.push(norm);
      }

      if (tracked.length > 0) {
        const res = await execGit({ cwd: realRepo, args: ['checkout', '--', ...tracked] });
        if (res.code !== 0) return toActionResult(res);
        for (const rel of tracked) {
          const { absPath } = this.ensureFileInRepo(realRepo, rel);
          this.state.clearDraft(absPath);
        }
      }
      for (const rel of untracked) {
        const { absPath } = this.ensureFileInRepo(realRepo, rel);
        fs.rmSync(absPath, { recursive: true, force: true });
        this.state.clearDraftsUnder(absPath);
      }
      return { ok: true };
    });
  }

  /**
   * Hunk-level stage, unstage, or revert via `git apply`.
   */
  async applyHunkAction(params: {
    repoPath: string;
    relPath: string;
    hunkIndex: number;
    action: 'stage' | 'unstage' | 'revert';
    ignoreWhitespace?: boolean;
  }): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(params.repoPath);
    const gitRel = params.relPath.replace(/\\/g, '/');

    return this.queue.enqueue(realRepo, async () => {
      const diffArgs = ['diff', '--unified=3', '--no-color'];
      if (params.ignoreWhitespace) diffArgs.push('-w');
      if (params.action === 'unstage') diffArgs.push('--cached');
      diffArgs.push('--', gitRel);

      const diffRes = await execGit({ cwd: realRepo, args: diffArgs });
      if (diffRes.code !== 0 || !diffRes.stdout) {
        return { ok: false, message: 'No diff hunks available for this file.' };
      }

      const patch = buildSingleHunkPatch(diffRes.stdout, params.hunkIndex);
      if (!patch) {
        return { ok: false, message: `Hunk #${params.hunkIndex} not found.` };
      }

      const applyArgs = ['apply', '--unidiff-zero', '--recount'];
      if (params.action === 'stage') {
        applyArgs.push('--cached');
      } else if (params.action === 'unstage') {
        applyArgs.push('--cached', '--reverse');
      } else {
        applyArgs.push('--reverse');
      }

      const applyRes = await execGit({ cwd: realRepo, args: applyArgs, input: patch });
      if (applyRes.code === 0 && params.action === 'revert') {
        const { absPath } = this.ensureFileInRepo(realRepo, gitRel);
        this.state.clearDraft(absPath);
      }
      return toActionResult(applyRes);
    });
  }

  async resolveConflictBlock(params: {
    repoPath: string;
    relPath: string;
    blockIndex: number;
    choice: 'current' | 'incoming' | 'both';
    resolveAll?: boolean;
  }): Promise<{ ok: boolean; content?: string; remainingConflicts?: number; error?: string }> {
    const { realRepo, absPath } = this.ensureFileInRepo(params.repoPath, params.relPath);
    return this.queue.enqueue(realRepo, async () => {
      const rawContent = fs.readFileSync(absPath, 'utf8');
      const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
      const normalized = rawContent.replace(/\r\n/g, '\n');
      const blocks = parseConflictBlocks(normalized);
      const lines = normalized.split('\n');

      const buildReplacementLines = (block: ConflictBlock): string[] => {
        let replacement = '';
        if (params.choice === 'current') replacement = block.currentContent;
        else if (params.choice === 'incoming') replacement = block.incomingContent;
        else {
          replacement = [block.currentContent, block.incomingContent].filter((s) => s.length > 0).join('\n');
        }
        return replacement === '' ? [] : replacement.split('\n');
      };

      if (params.resolveAll || params.blockIndex === -1) {
        if (blocks.length === 0) {
          return { ok: false, error: 'No conflict blocks found.' };
        }
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i];
          lines.splice(b.startLine - 1, b.endLine - b.startLine + 1, ...buildReplacementLines(b));
        }
      } else {
        const target = blocks[params.blockIndex];
        if (!target) {
          return { ok: false, error: `Conflict block #${params.blockIndex} not found.` };
        }
        lines.splice(target.startLine - 1, target.endLine - target.startLine + 1, ...buildReplacementLines(target));
      }

      const nextContent = lines.join(eol);
      fs.writeFileSync(absPath, nextContent, 'utf8');
      this.state.clearDraft(absPath);

      const remaining = parseConflictBlocks(nextContent).length;
      return { ok: true, content: nextContent, remainingConflicts: remaining };
    });
  }

  async continueOrAbortMerge(
    repoPath: string,
    operation: 'continue' | 'abort',
  ): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const state = await detectMergeState(realRepo);
      if (state === 'none') return { ok: false, message: 'No active merge/rebase/cherry-pick in progress.' };

      const cmdMap: Record<Exclude<RepoInfo['mergeState'], 'none'>, string[]> = {
        merge: operation === 'continue' ? ['commit', '--no-edit'] : ['merge', '--abort'],
        rebase: ['rebase', `--${operation}`],
        'cherry-pick': ['cherry-pick', `--${operation}`],
        revert: ['revert', `--${operation}`],
      };

      const res = await execGit({ cwd: realRepo, args: cmdMap[state] });
      return toActionResult(res);
    });
  }

  async scanCommitHygiene(repoPath: string, includeWorkingTreeIfNoStaged = false): Promise<HygieneIssue[]> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const issues: HygieneIssue[] = [];

    // Check staged files list first
    const stagedList = await execGit({ cwd: realRepo, args: ['diff', '--cached', '--name-only', '-z'] });
    const stagedFiles = stagedList.stdout.split('\0').filter(Boolean);
    const scanWorktree = stagedFiles.length === 0 && includeWorkingTreeIfNoStaged;

    let filesToSizeCheck = stagedFiles;
    const untrackedFiles: string[] = [];
    if (scanWorktree) {
      const wtList = await execGit({ cwd: realRepo, args: ['status', '--porcelain=v1', '-z', '-uall'] });
      const tokens = wtList.stdout.split('\0');
      filesToSizeCheck = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.length <= 3) continue;
        const xy = tok.slice(0, 2);
        const rel = tok.slice(3);
        if (rel) {
          filesToSizeCheck.push(rel);
          if (xy === '??') untrackedFiles.push(rel);
        }
        // In `git status --porcelain=v1 -z`, renames/copies emit a second NUL-terminated origPath token
        if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
          i++;
        }
      }
    }

    // 1. Large file check (> 5MB)
    for (const rel of filesToSizeCheck) {
      const abs = path.join(realRepo, rel);
      try {
        const st = fs.statSync(abs);
        if (st.size > 5 * 1024 * 1024) {
          issues.push({
            severity: 'warning',
            kind: 'large-file',
            file: rel,
            message: `Large file to be committed (${(st.size / (1024 * 1024)).toFixed(1)} MB > 5 MB)`,
          });
        }
      } catch {
        // file may be deleted
      }
    }

    const secretPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'Private Key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
      { label: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
      { label: 'GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9_]{24,}\b/ },
      { label: 'OpenAI/Anthropic Key', regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
      { label: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
      { label: 'Generic Secret Assignment', regex: /(?:api[_-]?key|secret[_-]?key|access[_-]?token|password)\s*[:=]\s*['"][A-Za-z0-9_/+=-]{16,}['"]/i },
    ];
    const debugPattern = /\b(debugger;|console\.log\(|pdb\.set_trace\(|breakpoint\(\))/;
    const conflictPattern = /^(<{7}\s|={7}$|>{7}\s)/;

    const inspectLine = (file: string, lineNum: number, rawText: string) => {
      if (issues.length >= 50) return;
      const text = rawText.replace(/\r$/, '');
      if (conflictPattern.test(text)) {
        issues.push({
          severity: 'error',
          kind: 'conflict-marker',
          file,
          line: lineNum,
          message: 'Unresolved Git conflict marker detected',
          snippet: text.trim().slice(0, 80),
        });
        return;
      }
      for (const pat of secretPatterns) {
        if (pat.regex.test(text)) {
          issues.push({
            severity: 'error',
            kind: 'secret',
            file,
            line: lineNum,
            message: `Possible ${pat.label} in staged changes`,
            snippet: text.trim().slice(0, 60) + '…',
          });
          break;
        }
      }
      if (debugPattern.test(text) && !file.includes('.test.') && !file.includes('.spec.')) {
        issues.push({
          severity: 'warning',
          kind: 'debug-statement',
          file,
          line: lineNum,
          message: 'Debug statement detected (console.log / debugger / breakpoint)',
          snippet: text.trim().slice(0, 80),
        });
      }
    };

    // 2. Scan added lines in staged diff (or working tree diff when auto-staging on commit)
    const diffRes = await execGit({
      cwd: realRepo,
      args: scanWorktree
        ? ['-c', 'core.quotepath=false', 'diff', '--unified=0', '--no-color']
        : ['-c', 'core.quotepath=false', 'diff', '--cached', '--unified=0', '--no-color'],
    });
    if (diffRes.code === 0 && diffRes.stdout) {
      let currentFile = '';
      let currentLine = 0;

      for (const rawLine of diffRes.stdout.split('\n')) {
        if (rawLine.startsWith('+++ b/')) {
          currentFile = rawLine.slice(6).replace(/\r$/, '');
          continue;
        }
        const hunkMatch = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
        if (hunkMatch) {
          currentLine = Number(hunkMatch[1]) - 1;
          continue;
        }
        if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
          currentLine++;
          inspectLine(currentFile, currentLine, rawLine.slice(1));
        }
      }
    }

    // 3. When auto-staging working tree, also scan untracked text files (not covered by `git diff`)
    if (scanWorktree && untrackedFiles.length > 0 && issues.length < 50) {
      const MAX_UNTRACKED_SCAN_BYTES = 512 * 1024;
      for (const rel of untrackedFiles) {
        if (issues.length >= 50) break;
        const abs = path.join(realRepo, rel);
        try {
          const st = fs.statSync(abs);
          if (!st.isFile() || st.size > MAX_UNTRACKED_SCAN_BYTES) continue;
          const buf = fs.readFileSync(abs);
          if (isBinaryBuffer(buf)) continue;
          const lines = buf.toString('utf8').split('\n');
          for (let idx = 0; idx < lines.length && issues.length < 50; idx++) {
            inspectLine(rel, idx + 1, lines[idx]);
          }
        } catch {
          // ignore unreadable files
        }
      }
    }

    return issues.slice(0, 50);
  }

  async commit(params: {
    repoPath: string;
    message: string;
    amend?: boolean;
    noVerify?: boolean;
    stageAllIfEmpty?: boolean;
  }): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(params.repoPath);
    return this.queue.enqueue(realRepo, async () => {
      if (!params.message.trim() && !params.amend) {
        return { ok: false, message: 'Commit message cannot be empty.' };
      }

      if (params.stageAllIfEmpty) {
        const cached = await execGit({ cwd: realRepo, args: ['diff', '--cached', '--quiet'] });
        if (cached.code === 0) {
          await execGit({ cwd: realRepo, args: ['add', '-A'] });
        }
      }

      const args = ['commit'];
      if (params.amend) args.push('--amend');
      if (params.noVerify) args.push('--no-verify');
      if (params.message.trim()) {
        args.push('-m', params.message);
      } else if (params.amend) {
        args.push('--no-edit');
      }

      const res = await execGit({ cwd: realRepo, args });
      if (res.code === 0) {
        const hash = await execGit({ cwd: realRepo, args: ['rev-parse', '--short', 'HEAD'] });
        return { ok: true, stdout: res.stdout, commitHash: hash.stdout.trim() };
      }
      return classifyGitError(res);
    });
  }

  async undoLastCommit(repoPath: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const parentCheck = await execGit({ cwd: realRepo, args: ['rev-parse', '--verify', '--quiet', 'HEAD~1'] });
      if (parentCheck.code !== 0) {
        return { ok: false, message: 'Cannot undo the initial commit.' };
      }
      const res = await execGit({ cwd: realRepo, args: ['reset', '--soft', 'HEAD~1'] });
      return toActionResult(res);
    });
  }

  async listBranches(repoPath: string): Promise<BranchInfo[]> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const fmt = '%(HEAD)%09%(refname:short)%09%(refname)%09%(upstream:short)%09%(objectname:short)%09%(contents:subject)';
    const res = await execGit({
      cwd: realRepo,
      args: ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes'],
    });
    if (res.code !== 0) return [];

    const branches: BranchInfo[] = [];
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue;
      const [head, shortName, fullRef, upstream, hash, subject] = line.split('\t');
      if (shortName.endsWith('/HEAD')) continue;
      branches.push({
        name: shortName,
        current: head === '*',
        isRemote: fullRef.startsWith('refs/remotes/'),
        upstream: upstream || undefined,
        commitHash: hash || undefined,
        subject: subject || undefined,
      });
    }
    return branches;
  }

  async checkoutBranch(params: {
    repoPath: string;
    branch: string;
    create?: boolean;
    startPoint?: string;
  }): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(params.repoPath);
    const safeBranch = assertSafeGitRef(params.branch, 'branch');
    const safeStartPoint = params.startPoint ? assertSafeGitRef(params.startPoint, 'startPoint') : undefined;
    return this.queue.enqueue(realRepo, async () => {
      if (params.create) {
        const args = safeStartPoint
          ? ['checkout', '-b', safeBranch, safeStartPoint, '--']
          : ['checkout', '-b', safeBranch, '--'];
        const res = await execGit({ cwd: realRepo, args });
        return res.code === 0 ? { ok: true, stdout: res.stdout, branch: safeBranch } : classifyGitError(res);
      }

      const target = safeBranch;
      // 1. If local branch exists, switch to it directly
      const isLocal = (await execGit({ cwd: realRepo, args: ['show-ref', '--verify', '--quiet', `refs/heads/${target}`] })).code === 0;
      if (isLocal) {
        const res = await execGit({ cwd: realRepo, args: ['checkout', target, '--'] });
        return res.code === 0 ? { ok: true, stdout: res.stdout, branch: target } : classifyGitError(res);
      }

      // 2. If target is a remote-tracking ref (e.g. "origin/master" or "origin/feat/foo"),
      // NEVER run plain `git checkout origin/master` (which causes Detached HEAD!).
      // Instead, switch to the matching local branch or create a local tracking branch (`checkout -b <local> --track <remote>`).
      const isRemoteRef = (await execGit({ cwd: realRepo, args: ['show-ref', '--verify', '--quiet', `refs/remotes/${target}`] })).code === 0;
      if (isRemoteRef) {
        const remotesRes = await execGit({ cwd: realRepo, args: ['remote'] });
        const remotes = remotesRes.stdout
          .split('\n')
          .map((r) => r.trim())
          .filter(Boolean)
          .sort((a, b) => b.length - a.length);
        let localName = target;
        for (const r of remotes) {
          if (target.startsWith(`${r}/`)) {
            localName = target.slice(r.length + 1);
            break;
          }
        }
        if (localName === target && target.includes('/')) {
          localName = target.slice(target.indexOf('/') + 1);
        }
        const safeLocalName = assertSafeGitRef(localName, 'branch');

        const localExists = (await execGit({ cwd: realRepo, args: ['show-ref', '--verify', '--quiet', `refs/heads/${safeLocalName}`] })).code === 0;
        const args = localExists
          ? ['checkout', safeLocalName, '--']
          : ['checkout', '-b', safeLocalName, '--track', target, '--'];
        const res = await execGit({ cwd: realRepo, args });
        return res.code === 0 ? { ok: true, stdout: res.stdout, branch: safeLocalName } : classifyGitError(res);
      }

      // 3. Fallback (e.g. DWIM branch name that exists on a single remote, or tag/commit)
      const res = await execGit({ cwd: realRepo, args: ['checkout', target, '--'] });
      return res.code === 0 ? { ok: true, stdout: res.stdout, branch: target } : classifyGitError(res);
    });
  }

  async deleteBranch(repoPath: string, branch: string, force = false): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const safeBranch = assertSafeGitRef(branch, 'branch');
    return this.queue.enqueue(realRepo, async () => {
      const res = await execGit({ cwd: realRepo, args: ['branch', force ? '-D' : '-d', '--', safeBranch] });
      return toActionResult(res);
    });
  }

  async fetchRepo(repoPath: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const res = await execGit({ cwd: realRepo, args: ['fetch', '--all', '--prune'], timeoutMs: 45000 });
      return res.code === 0 ? { ok: true, stdout: res.stdout } : classifyGitError(res);
    });
  }

  async pullRepo(repoPath: string, rebase = false): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const args = rebase ? ['pull', '--rebase'] : ['pull'];
      const res = await execGit({ cwd: realRepo, args, timeoutMs: 60000 });
      return res.code === 0 ? { ok: true, stdout: res.stdout } : classifyGitError(res);
    });
  }

  async pushRepo(repoPath: string, setUpstream = false): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const curBranchRes = await execGit({ cwd: realRepo, args: ['rev-parse', '--abbrev-ref', 'HEAD'] });
      const curBranch = curBranchRes.stdout.trim();
      let remoteName = 'origin';
      if (setUpstream && curBranch && curBranch !== 'HEAD') {
        const remotesRes = await execGit({ cwd: realRepo, args: ['remote'] });
        const remotes = remotesRes.stdout.split('\n').map((r) => r.trim()).filter(Boolean);
        if (remotes.length > 0 && !remotes.includes('origin')) {
          remoteName = remotes[0];
        }
      }
      const args = setUpstream && curBranch && curBranch !== 'HEAD'
        ? ['push', '-u', remoteName, curBranch]
        : ['push'];
      const res = await execGit({ cwd: realRepo, args, timeoutMs: 60000 });
      if (res.code === 0) return { ok: true, stdout: res.stdout, branch: curBranch };
      const classified = classifyGitError(res);
      classified.branch = curBranch;
      return classified;
    });
  }

  async batchAction(params: {
    repoPaths: string[];
    action: 'fetch' | 'pull' | 'push' | 'checkout';
    branch?: string;
    createBranch?: boolean;
  }): Promise<Array<{ repoPath: string; repoName: string; result: GitActionResult }>> {
    const out: Array<{ repoPath: string; repoName: string; result: GitActionResult }> = [];
    await Promise.all(
      params.repoPaths.map(async (rp) => {
        const name = path.basename(rp);
        try {
          let result: GitActionResult;
          if (params.action === 'fetch') result = await this.fetchRepo(rp);
          else if (params.action === 'pull') result = await this.pullRepo(rp);
          else if (params.action === 'push') result = await this.pushRepo(rp);
          else if (params.action === 'checkout' && params.branch) {
            result = await this.checkoutBranch({ repoPath: rp, branch: params.branch, create: params.createBranch });
          } else {
            result = { ok: false, message: 'Invalid batch action' };
          }
          out.push({ repoPath: rp, repoName: name, result });
        } catch (err) {
          out.push({
            repoPath: rp,
            repoName: name,
            result: { ok: false, message: err instanceof Error ? err.message : String(err) },
          });
        }
      }),
    );
    return out;
  }

  async addToGitignore(repoPath: string, pattern: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const gitignorePath = path.join(realRepo, '.gitignore');
      const clean = pattern.replace(/\\/g, '/').trim();
      if (!clean) return { ok: false, message: 'Empty pattern' };

      let existing = '';
      if (fs.existsSync(gitignorePath)) {
        existing = fs.readFileSync(gitignorePath, 'utf8');
      }
      const lines = existing.split(/\r?\n/);
      if (lines.includes(clean)) {
        return { ok: true, message: 'Pattern already exists in .gitignore' };
      }
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(gitignorePath, `${existing}${prefix}${clean}\n`, 'utf8');
      return { ok: true };
    });
  }

  async getStagedSummaryForAI(repoPath: string): Promise<{ diff: string; files: string[]; truncated: boolean }> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    let diffRes = await execGit({ cwd: realRepo, args: ['-c', 'core.quotepath=false', 'diff', '--cached', '--no-color'] });
    if (!diffRes.stdout.trim()) {
      diffRes = await execGit({ cwd: realRepo, args: ['-c', 'core.quotepath=false', 'diff', '--no-color'] });
    }
    const statRes = await execGit({ cwd: realRepo, args: ['-c', 'core.quotepath=false', 'status', '--short'] });
    const files = statRes.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const MAX = 16000;
    const raw = diffRes.stdout || '';
    const truncated = raw.length > MAX;
    return {
      diff: truncated ? `${raw.slice(0, MAX)}\n\n... [diff truncated for prompt budget]` : raw,
      files,
      truncated,
    };
  }

  /**
   * Lightweight GitLens-style per-line blame for the currently opened file.
   */
  async getFileBlame(repoPath: string, relPath: string): Promise<GitBlameLineInfo[]> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    this.ensureFileInRepo(realRepo, relPath);
    const gitRel = relPath.replace(/\\/g, '/');

    const res = await execGit({
      cwd: realRepo,
      args: ['blame', '--line-porcelain', '--', gitRel],
      timeoutMs: 8000,
    });
    if (res.code !== 0 || !res.stdout) return [];

    const out: GitBlameLineInfo[] = [];
    const lines = res.stdout.split('\n');
    const commitMeta = new Map<string, { author: string; authorTime: number; summary: string }>();
    let curCommit = '';
    let curFinalLine = 0;
    let curAuthor = '';
    let curTime = 0;
    let curSummary = '';

    for (const line of lines) {
      const hdr = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/);
      if (hdr) {
        curCommit = hdr[1];
        curFinalLine = Number(hdr[2]);
        const cached = commitMeta.get(curCommit);
        if (cached) {
          curAuthor = cached.author;
          curTime = cached.authorTime;
          curSummary = cached.summary;
        } else {
          curAuthor = '';
          curTime = 0;
          curSummary = '';
        }
        continue;
      }
      if (line.startsWith('author ')) {
        curAuthor = line.slice(7).trim();
      } else if (line.startsWith('author-time ')) {
        curTime = Number(line.slice(12).trim()) || 0;
      } else if (line.startsWith('summary ')) {
        curSummary = line.slice(8).trim();
      } else if (line.startsWith('\t')) {
        if (curCommit && curFinalLine > 0) {
          if (!commitMeta.has(curCommit)) {
            commitMeta.set(curCommit, { author: curAuthor, authorTime: curTime, summary: curSummary });
          }
          const isUncommitted = /^0+$/.test(curCommit);
          out.push({
            line: curFinalLine,
            commit: isUncommitted ? '0000000' : curCommit.slice(0, 7),
            author: isUncommitted ? 'You (Uncommitted)' : curAuthor || 'Unknown',
            authorTime: curTime,
            summary: isUncommitted ? 'Uncommitted changes' : curSummary,
          });
          if (out.length >= 4000) break;
        }
      }
    }
    return out;
  }

  /**
   * List recent commits in a repository (newest first).
   */
  async getCommitLog(repoPath: string, limit = 25, grep?: string): Promise<Array<{
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    date: string;
    timestamp: number;
    parents: string[];
  }>> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const SEP = '\x1f';
    const args = ['log', '-n', String(safeLimit)];
    const cleanGrep = grep?.trim();
    if (cleanGrep) {
      args.push('--fixed-strings', '-i', `--grep=${cleanGrep}`);
    }
    args.push(`--format=%H${SEP}%h${SEP}%s${SEP}%an${SEP}%cr${SEP}%at${SEP}%P`);
    const res = await execGit({
      cwd: realRepo,
      args,
    });
    if (res.code !== 0 || !res.stdout.trim()) return [];
    return res.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [hash, shortHash, subject, author, date, ts, parentsRaw] = line.split(SEP);
        return {
          hash: hash || '',
          shortHash: shortHash || (hash || '').slice(0, 7),
          subject: subject || '',
          author: author || '',
          date: date || '',
          timestamp: Number(ts) || 0,
          parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
        };
      })
      .filter((c) => Boolean(c.hash));
  }

  async getFileHistory(repoPath: string, relPath: string, limit = 30): Promise<Array<{
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    date: string;
    timestamp: number;
    parents: string[];
    filePath: string;
  }>> {
    const { realRepo } = this.ensureFileInRepo(repoPath, relPath);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const SEP = '\x1f';
    const MARKER = '__AGY_COMMIT__';
    const gitRel = relPath.replace(/\\/g, '/');
    const res = await execGit({
      cwd: realRepo,
      args: [
        '-c',
        'core.quotepath=false',
        'log',
        '--follow',
        '--name-status',
        '-n',
        String(safeLimit),
        `--format=${MARKER}${SEP}%H${SEP}%h${SEP}%s${SEP}%an${SEP}%cr${SEP}%at${SEP}%P`,
        '--',
        gitRel,
      ],
    });
    if (res.code !== 0 || !res.stdout.trim()) return [];

    const out: Array<{
      hash: string;
      shortHash: string;
      subject: string;
      author: string;
      date: string;
      timestamp: number;
      parents: string[];
      filePath: string;
    }> = [];
    let current: (typeof out)[number] | null = null;
    for (const rawLine of res.stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith(`${MARKER}${SEP}`)) {
        const [, hash, shortHash, subject, author, date, ts, parentsRaw] = line.split(SEP);
        if (hash) {
          current = {
            hash,
            shortHash: shortHash || hash.slice(0, 7),
            subject: subject || '',
            author: author || '',
            date: date || '',
            timestamp: Number(ts) || 0,
            parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
            filePath: gitRel,
          };
          out.push(current);
        }
        continue;
      }
      if (current && line.includes('\t')) {
        const parts = line.split('\t');
        const status = parts[0]?.trim() || '';
        if ((status.startsWith('R') || status.startsWith('C')) && parts[2]) {
          current.filePath = parts[2].trim();
        } else if (parts[1]) {
          current.filePath = parts[1].trim();
        }
      }
    }
    return out;
  }

  /**
   * List files changed in a specific commit.
   */
  async getCommitFiles(repoPath: string, commitHash: string): Promise<Array<{
    status: string;
    relPath: string;
    origPath?: string;
  }>> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    if (!/^[0-9a-fA-F]{4,64}$/.test(commitHash)) {
      throw new Error('Invalid commit hash');
    }
    const res = await execGit({
      cwd: realRepo,
      args: ['-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '--name-status', '-r', '-m', '--first-parent', '--root', commitHash],
    });
    if (res.code !== 0 || !res.stdout.trim()) return [];
    const out: Array<{ status: string; relPath: string; origPath?: string }> = [];
    for (const line of res.stdout.trim().split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const status = parts[0].trim().slice(0, 1) || 'M';
      if (status === 'R' || status === 'C') {
        out.push({ status, origPath: parts[1], relPath: parts[2] || parts[1] });
      } else {
        out.push({ status, relPath: parts[1] });
      }
    }
    return out;
  }

  /**
   * Read-only diff for a single file in a specific commit (commit~1 vs commit).
   */
  async getCommitFileDiff(repoPath: string, commitHash: string, relPath: string): Promise<DiffResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    if (!/^[0-9a-fA-F]{4,64}$/.test(commitHash)) {
      throw new Error('Invalid commit hash');
    }
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.split('/').some((seg) => seg === '..')) {
      throw new Error('Invalid relative path');
    }
    const absPath = path.resolve(realRepo, cleanRel);
    if (!absPath.startsWith(realRepo + path.sep) && absPath !== realRepo) {
      throw new Error('Path escapes repository root');
    }
    const parentCheck = await execGit({ cwd: realRepo, args: ['rev-parse', '--verify', '--quiet', `${commitHash}~1`] });
    const hasParent = parentCheck.code === 0;
    let isMergeCommit = false;
    if (hasParent) {
      const parentsRes = await execGit({ cwd: realRepo, args: ['rev-list', '--parents', '-n', '1', commitHash] });
      if (parentsRes.code === 0) {
        const parts = parentsRes.stdout.trim().split(/\s+/).filter(Boolean);
        isMergeCommit = parts.length > 2;
      }
    }
    let oldRel = cleanRel;
    if (hasParent) {
      const renameRes = await execGit({
        cwd: realRepo,
        args: ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '-m', '--first-parent', '-z', commitHash],
      });
      if (renameRes.code === 0 && renameRes.stdout) {
        const tokens = renameRes.stdout.split('\0');
        for (let i = 0; i < tokens.length; ) {
          const status = tokens[i++];
          if (!status) continue;
          if (status.startsWith('R') || status.startsWith('C')) {
            const fromPath = tokens[i++] || '';
            const toPath = tokens[i++] || '';
            if (toPath === cleanRel && fromPath) {
              oldRel = fromPath;
              break;
            }
          } else {
            i++;
          }
        }
      }
    }
    const baseRef = hasParent
      ? `${commitHash.slice(0, 7)}~1${isMergeCommit ? ' (merge)' : ''}${oldRel !== cleanRel ? ` (${oldRel})` : ''}`
      : 'empty';
    const baseObj = hasParent
      ? await this.readGitObjectSafe(realRepo, `${commitHash}~1:${oldRel}`)
      : { content: '', isBinary: false, exists: false, tooLarge: false, largeFileMode: false, superLongLine: false };
    const modObj = await this.readGitObjectSafe(realRepo, `${commitHash}:${cleanRel}`);
    const diffArgs = hasParent
      ? oldRel !== cleanRel
        ? ['diff', '-M', '--unified=3', '--no-color', `${commitHash}~1`, commitHash, '--', oldRel, cleanRel]
        : isMergeCommit
          ? ['show', '-m', '--first-parent', '--format=', '--unified=3', '--no-color', commitHash, '--', cleanRel]
          : ['diff', '--unified=3', '--no-color', `${commitHash}~1`, commitHash, '--', cleanRel]
      : ['show', '--format=', '--unified=3', '--no-color', commitHash, '--', cleanRel];
    const diffRes = await execGit({ cwd: realRepo, args: diffArgs });
    const hunks = parseUnifiedDiffHunks(diffRes.stdout || '');
    const sha256 = crypto.createHash('sha256').update(modObj.content).digest('hex');
    return {
      repoPath: realRepo,
      relPath: cleanRel,
      absPath,
      mode: 'branch',
      baseRef: `${baseRef} → ${commitHash.slice(0, 7)}`,
      baseContent: baseObj.content,
      modifiedContent: modObj.content,
      sha256,
      mtimeMs: safeMtime(absPath),
      language: detectLanguage(cleanRel),
      isBinary: baseObj.isBinary || modObj.isBinary,
      tooLarge: baseObj.tooLarge || modObj.tooLarge || modObj.content.length > HARD_LARGE_BYTES || baseObj.content.length > HARD_LARGE_BYTES,
      isUntracked: !baseObj.exists && modObj.exists,
      isDeleted: baseObj.exists && !modObj.exists,
      conflicted: false,
      conflicts: [],
      hunks,
      editable: false,
      draft: null,
    };
  }

  /**
   * List Git stashes in a repository.
   */
  async listStashes(repoPath: string): Promise<Array<{ index: number; ref: string; message: string }>> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const res = await execGit({ cwd: realRepo, args: ['stash', 'list', '--format=%gd\x1f%gs'] });
    if (res.code !== 0 || !res.stdout.trim()) return [];
    return res.stdout
      .trim()
      .split('\n')
      .map((line, i) => {
        const [ref, message] = line.split('\x1f');
        return { index: i, ref: ref || `stash@{${i}}`, message: message || '' };
      });
  }

  async stashPush(repoPath: string, message?: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const args = ['stash', 'push', '-u'];
      if (message && message.trim()) args.push('-m', message.trim());
      return toActionResult(await execGit({ cwd: realRepo, args }));
    });
  }

  async stashApply(repoPath: string, index = 0): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const safeIdx = Math.max(0, Math.floor(index));
      return toActionResult(await execGit({ cwd: realRepo, args: ['stash', 'apply', `stash@{${safeIdx}}`] }));
    });
  }

  async stashPop(repoPath: string, index = 0): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const safeIdx = Math.max(0, Math.floor(index));
      return toActionResult(await execGit({ cwd: realRepo, args: ['stash', 'pop', `stash@{${safeIdx}}`] }));
    });
  }

  async stashDrop(repoPath: string, index = 0): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    return this.queue.enqueue(realRepo, async () => {
      const safeIdx = Math.max(0, Math.floor(index));
      return toActionResult(await execGit({ cwd: realRepo, args: ['stash', 'drop', `stash@{${safeIdx}}`] }));
    });
  }

  async cherryPick(repoPath: string, commitHash: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    if (!/^[0-9a-fA-F]{4,64}$/.test(commitHash)) {
      throw new Error('Invalid commit hash');
    }
    return this.queue.enqueue(realRepo, async () => {
      const res = await execGit({ cwd: realRepo, args: ['cherry-pick', commitHash] });
      return toActionResult(res);
    });
  }

  async revertCommit(repoPath: string, commitHash: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    if (!/^[0-9a-fA-F]{4,64}$/.test(commitHash)) {
      throw new Error('Invalid commit hash');
    }
    return this.queue.enqueue(realRepo, async () => {
      const res = await execGit({ cwd: realRepo, args: ['revert', '--no-edit', commitHash] });
      return toActionResult(res);
    });
  }

  async createTag(repoPath: string, tagName: string, targetRef = 'HEAD', message?: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const clean = tagName.trim();
    if (!clean || clean.startsWith('-') || clean.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(clean)) {
      throw new Error('Invalid tag name');
    }
    const cleanTarget = (targetRef || 'HEAD').trim();
    if (!cleanTarget || cleanTarget.startsWith('-') || !/^[A-Za-z0-9._/^~@-]+$/.test(cleanTarget)) {
      throw new Error('Invalid target reference');
    }
    return this.queue.enqueue(realRepo, async () => {
      const args = message?.trim()
        ? ['tag', '-a', '-m', message.trim(), '--', clean, cleanTarget]
        : ['tag', '--', clean, cleanTarget];
      const res = await execGit({ cwd: realRepo, args });
      return toActionResult(res);
    });
  }

  async listTags(repoPath: string): Promise<GitTagInfo[]> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const SEP = '\x1f';
    const res = await execGit({
      cwd: realRepo,
      args: [
        'for-each-ref',
        '--sort=-creatordate',
        `--format=%(refname:short)${SEP}%(objectname)${SEP}%(objectname:short)${SEP}%(objecttype)${SEP}%(contents:subject)${SEP}%(creatordate:relative)`,
        'refs/tags',
      ],
    });
    if (res.code !== 0 || !res.stdout.trim()) return [];
    return res.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [name, commitHash, shortHash, objType, subject, date] = line.split(SEP);
        return {
          name: name || '',
          commitHash: commitHash || '',
          shortHash: shortHash || (commitHash || '').slice(0, 7),
          subject: subject || '',
          date: date || '',
          isAnnotated: objType === 'tag',
        };
      })
      .filter((t) => Boolean(t.name));
  }

  async deleteTag(repoPath: string, tagName: string): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const clean = tagName.trim();
    if (!clean || clean.startsWith('-') || clean.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(clean)) {
      throw new Error('Invalid tag name');
    }
    return this.queue.enqueue(realRepo, async () => {
      const res = await execGit({ cwd: realRepo, args: ['tag', '-d', '--', clean] });
      return toActionResult(res);
    });
  }

  /**
   * Line-level stage, unstage, or revert via `git apply` with selective patch reconstruction.
   */
  async applyLineAction(params: {
    repoPath: string;
    relPath: string;
    action: 'stage' | 'unstage' | 'revert';
    selectedNewLines?: number[];
    selectedOldLines?: number[];
    hunkIndex?: number;
    ignoreWhitespace?: boolean;
  }): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(params.repoPath);
    const gitRel = params.relPath.replace(/\\/g, '/');

    return this.queue.enqueue(realRepo, async () => {
      const diffArgs = ['diff', '--unified=3', '--no-color'];
      if (params.ignoreWhitespace) diffArgs.push('-w');
      if (params.action === 'unstage') diffArgs.push('--cached');
      diffArgs.push('--', gitRel);

      const diffRes = await execGit({ cwd: realRepo, args: diffArgs });
      if (diffRes.code !== 0 || !diffRes.stdout) {
        return { ok: false, message: 'No diff hunks available for this file.' };
      }

      const patch = buildLineSelectionPatch(diffRes.stdout, {
        action: params.action,
        selectedNewLines: params.selectedNewLines,
        selectedOldLines: params.selectedOldLines,
        hunkIndex: params.hunkIndex,
      });
      if (!patch) {
        return { ok: false, message: '所选范围内无可操作的变更行 / No changed lines selected.' };
      }

      const applyArgs = ['apply', '--unidiff-zero', '--recount'];
      if (params.action === 'stage') {
        applyArgs.push('--cached');
      } else if (params.action === 'unstage') {
        applyArgs.push('--cached', '--reverse');
      } else {
        applyArgs.push('--reverse');
      }

      const applyRes = await execGit({ cwd: realRepo, args: applyArgs, input: patch });
      if (applyRes.code === 0 && params.action === 'revert') {
        const { absPath } = this.ensureFileInRepo(realRepo, gitRel);
        this.state.clearDraft(absPath);
      }
      return toActionResult(applyRes);
    });
  }

  /**
   * Lightweight Reflog Time Machine: list recent HEAD reflog entries.
   */
  async getReflog(repoPath: string, limit = 30): Promise<GitReflogEntry[]> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const SEP = '\x1f';
    const res = await execGit({
      cwd: realRepo,
      args: ['reflog', '-n', String(safeLimit), `--format=%H${SEP}%h${SEP}%gd${SEP}%gs${SEP}%cr${SEP}%ct`],
    });
    if (res.code !== 0 || !res.stdout.trim()) return [];
    return res.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [hash, shortHash, selector, rawGs, relativeTime, ts] = line.split(SEP);
        const gs = (rawGs || '').trim();
        const colonIdx = gs.indexOf(':');
        const action = colonIdx > 0 ? gs.slice(0, colonIdx).trim() : 'other';
        const subject = colonIdx > 0 ? gs.slice(colonIdx + 1).trim() : gs;
        return {
          hash: hash || '',
          shortHash: shortHash || (hash || '').slice(0, 7),
          selector: selector || '',
          action,
          subject,
          relativeTime: relativeTime || '',
          timestamp: Number(ts) || 0,
        };
      })
      .filter((e) => Boolean(e.hash));
  }

  /**
   * Reset repository HEAD to a validated ref/commit hash with soft/mixed/hard mode.
   */
  async resetToRef(
    repoPath: string,
    targetRef: string,
    mode: 'soft' | 'mixed' | 'hard' = 'mixed',
  ): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const safeRef = assertSafeGitRef(targetRef, 'targetRef');
    return this.queue.enqueue(realRepo, async () => {
      const res = await execGit({ cwd: realRepo, args: ['reset', `--${mode}`, safeRef] });
      if (res.code === 0 && mode === 'hard') {
        this.state.clearDraftsUnder(realRepo);
      }
      return toActionResult(res);
    });
  }

  /**
   * List all Git worktrees belonging to a repository.
   */
  async listWorktrees(repoPath: string): Promise<GitWorktreeItem[]> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const res = await execGit({ cwd: realRepo, args: ['worktree', 'list', '--porcelain'] });
    if (res.code !== 0 || !res.stdout.trim()) return [];

    const blocks = res.stdout.trim().split(/\r?\n\r?\n/);
    const out: GitWorktreeItem[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split(/\r?\n/);
      let wtPath = '';
      let head = '';
      let branch = '';
      let bare = false;
      let detached = false;
      for (const ln of lines) {
        if (ln.startsWith('worktree ')) wtPath = ln.slice(9).trim();
        else if (ln.startsWith('HEAD ')) head = ln.slice(5).trim();
        else if (ln.startsWith('branch ')) branch = ln.slice(7).trim().replace(/^refs\/heads\//, '');
        else if (ln === 'bare') bare = true;
        else if (ln === 'detached') detached = true;
      }
      if (!wtPath) continue;
      out.push({
        path: wtPath,
        head: head.slice(0, 7),
        branch: branch || (detached ? 'DETACHED' : bare ? 'BARE' : 'HEAD'),
        bare,
        detached,
        isMain: i === 0,
      });
    }
    return out;
  }

  /**
   * Create a new linked Git worktree for parallel branch development.
   */
  async addWorktree(
    repoPath: string,
    targetDir: string,
    branch: string,
    createBranch = false,
  ): Promise<GitActionResult & { worktreePath?: string }> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const safeBranch = assertSafeGitRef(branch, 'branch');
    const resolvedDir = path.resolve(targetDir.trim());
    if (!resolvedDir || resolvedDir === realRepo || resolvedDir === '/' || resolvedDir === path.dirname(realRepo)) {
      throw new Error('无效的 Worktree 目录路径');
    }
    const repoParent = path.dirname(realRepo);
    const allowed = [...this.state.getAllAllowedRoots(), repoParent];
    const isInside = allowed.some((root) => {
      const r = path.resolve(root);
      return resolvedDir === r || resolvedDir.startsWith(r + path.sep);
    });
    if (!isInside) {
      throw new Error('安全拦截：Worktree 目标目录必须位于已授权工作区或仓库同级父目录下');
    }

    return this.queue.enqueue(realRepo, async () => {
      const args = createBranch
        ? ['worktree', 'add', '-b', safeBranch, resolvedDir]
        : ['worktree', 'add', resolvedDir, safeBranch];
      const res = await execGit({ cwd: realRepo, args });
      return { ...toActionResult(res), worktreePath: res.code === 0 ? resolvedDir : undefined };
    });
  }

  /**
   * Remove a linked Git worktree (never removes the primary main worktree).
   */
  async removeWorktree(repoPath: string, worktreePath: string, force = false): Promise<GitActionResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const list = await this.listWorktrees(realRepo);
    const normalizedTarget = path.resolve(worktreePath);
    const matched = list.find((w) => path.resolve(w.path) === normalizedTarget);
    if (!matched) {
      throw new Error('未找到对应的 Git Worktree');
    }
    if (matched.isMain) {
      throw new Error('安全拦截：禁止删除主工作树 (Main Worktree)');
    }
    return this.queue.enqueue(realRepo, async () => {
      const args = force ? ['worktree', 'remove', '--force', matched.path] : ['worktree', 'remove', matched.path];
      const res = await execGit({ cwd: realRepo, args });
      return toActionResult(res);
    });
  }

  /**
   * Squash the most recent `count` local commits into a single commit with a new message.
   * Restores previous HEAD via `reset --soft` if the new commit fails.
   */
  async squashCommits(
    repoPath: string,
    count: number,
    message: string,
  ): Promise<GitActionResult & { previousHead?: string }> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const n = Math.floor(count);
    if (!Number.isInteger(n) || n < 2 || n > 20) {
      throw new Error('合并提交数量必须介于 2 与 20 之间');
    }
    const cleanMsg = message.trim();
    if (!cleanMsg) {
      throw new Error('请填写合并后的提交说明');
    }

    return this.queue.enqueue(realRepo, async () => {
      const prevRes = await execGit({ cwd: realRepo, args: ['rev-parse', 'HEAD'] });
      if (prevRes.code !== 0 || !prevRes.stdout.trim()) {
        return { ok: false, code: 1, stdout: '', stderr: '无法解析当前 HEAD', message: '无法解析当前 HEAD' };
      }
      const previousHead = prevRes.stdout.trim();
      const baseRes = await execGit({ cwd: realRepo, args: ['rev-parse', '--verify', `HEAD~${n}`] });
      if (baseRes.code !== 0) {
        return {
          ok: false,
          code: 1,
          stdout: '',
          stderr: `仓库历史不足 ${n + 1} 次提交，无法执行 HEAD~${n} 合并`,
          message: `仓库历史不足 ${n + 1} 次提交`,
        };
      }

      const resetRes = await execGit({ cwd: realRepo, args: ['reset', '--soft', `HEAD~${n}`] });
      if (resetRes.code !== 0) return toActionResult(resetRes);

      const commitRes = await execGit({ cwd: realRepo, args: ['commit', '-m', cleanMsg] });
      if (commitRes.code !== 0) {
        await execGit({ cwd: realRepo, args: ['reset', '--soft', previousHead] });
        return toActionResult(commitRes);
      }

      const hashRes = await execGit({ cwd: realRepo, args: ['rev-parse', '--short', 'HEAD'] });
      return {
        ...toActionResult(commitRes),
        commitHash: hashRes.stdout.trim() || undefined,
        previousHead,
      };
    });
  }

  /**
   * Reword the latest commit message ONLY (without pulling in currently staged files).
   */
  async rewordLatestCommit(
    repoPath: string,
    message: string,
  ): Promise<GitActionResult & { previousHead?: string }> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    const cleanMsg = message.trim();
    if (!cleanMsg) throw new Error('提交说明不能为空');

    return this.queue.enqueue(realRepo, async () => {
      const prevRes = await execGit({ cwd: realRepo, args: ['rev-parse', 'HEAD'] });
      const previousHead = prevRes.stdout.trim() || undefined;
      const res = await execGit({ cwd: realRepo, args: ['commit', '--amend', '--only', '-m', cleanMsg] });
      const hashRes = res.code === 0 ? await execGit({ cwd: realRepo, args: ['rev-parse', '--short', 'HEAD'] }) : null;
      return {
        ...toActionResult(res),
        commitHash: hashRes?.stdout.trim() || undefined,
        previousHead,
      };
    });
  }

  /**
   * Analyze staged (or working) changes to synthesize a structured Conventional Commit draft and Markdown PR summary.
   */
  async generateCommitDraft(repoPath: string): Promise<GitCommitDraftResult> {
    const realRepo = this.ensureRepoAllowed(repoPath);
    let numstatRes = await execGit({ cwd: realRepo, args: ['diff', '--cached', '--numstat'] });
    let nameStatusRes = await execGit({ cwd: realRepo, args: ['diff', '--cached', '--name-status'] });
    let usedWorkingFallback = false;

    if (!nameStatusRes.stdout.trim()) {
      numstatRes = await execGit({ cwd: realRepo, args: ['diff', '--numstat'] });
      nameStatusRes = await execGit({ cwd: realRepo, args: ['diff', '--name-status'] });
      usedWorkingFallback = true;
    }

    const fileEntries = nameStatusRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((ln) => {
        const parts = ln.split('\t');
        return { status: (parts[0] || 'M').trim(), path: (parts[parts.length - 1] || '').trim() };
      })
      .filter((x) => Boolean(x.path));

    if (fileEntries.length === 0) {
      return {
        ok: false,
        subject: '',
        body: '',
        prSummary: '',
        fileCount: 0,
        usedWorkingFallback,
      };
    }

    const stats = numstatRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((ln) => {
        const [a, d, p] = ln.split('\t');
        return { added: Number(a) || 0, deleted: Number(d) || 0, path: (p || '').trim() };
      });

    const draft = synthesizeCommitDraft(fileEntries, stats);
    return {
      ok: true,
      ...draft,
      fileCount: fileEntries.length,
      usedWorkingFallback,
    };
  }
}

export function synthesizeCommitDraft(
  files: Array<{ status: string; path: string }>,
  stats: Array<{ added: number; deleted: number; path: string }>,
): { subject: string; body: string; prSummary: string } {
  const totalAdded = stats.reduce((s, x) => s + x.added, 0);
  const totalDeleted = stats.reduce((s, x) => s + x.deleted, 0);

  const paths = files.map((f) => f.path);
  const allDocs = paths.every((p) => /\.(md|mdx|txt)$/i.test(p) || p.toLowerCase().startsWith('docs/'));
  const allTests = paths.every((p) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[jt]sx?$/i.test(p));
  const allStyles = paths.every((p) => /\.(css|scss|sass|less)$/i.test(p));
  const hasNewFiles = files.some((f) => f.status.startsWith('A'));

  let kind = 'chore';
  if (allDocs) kind = 'docs';
  else if (allTests) kind = 'test';
  else if (allStyles) kind = 'style';
  else if (hasNewFiles || totalAdded > totalDeleted * 1.6) kind = 'feat';
  else if (totalDeleted > totalAdded * 1.4) kind = 'refactor';
  else kind = 'fix';

  const segCounts = new Map<string, number>();
  for (const p of paths) {
    const segs = p.split('/').filter(Boolean);
    const candidate = segs.length >= 3 && (segs[0] === 'packages' || segs[0] === 'src') ? segs[1] : segs[0];
    if (candidate && !candidate.includes('.')) {
      segCounts.set(candidate, (segCounts.get(candidate) || 0) + 1);
    }
  }
  const topScope = [...segCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const scopePart = topScope ? `(${topScope})` : '';

  const topNames = paths.slice(0, 3).map((p) => p.split('/').pop() || p);
  const moreHint = paths.length > 3 ? ` 等 ${paths.length} 个文件` : '';
  const verb = kind === 'feat' ? '新增并完善' : kind === 'docs' ? '更新文档' : kind === 'test' ? '补充测试' : kind === 'style' ? '优化样式' : kind === 'refactor' ? '重构整理' : '修复并优化';
  const subject = `${kind}${scopePart}: ${verb} ${topNames.join('、')}${moreHint}`;

  const bodyLines = files.slice(0, 12).map((f) => `- [${f.status}] ${f.path}`);
  if (files.length > 12) bodyLines.push(`- ... 另有 ${files.length - 12} 个文件`);
  const body = bodyLines.join('\n');

  const prSummary = [
    `## 变更摘要`,
    `- **提交建议**：\`${subject}\``,
    `- **改动规模**：${files.length} 个文件（+${totalAdded} / -${totalDeleted} 行）`,
    ``,
    `### 涉及文件`,
    ...files.slice(0, 20).map((f) => {
      const st = stats.find((s) => s.path === f.path);
      const statStr = st ? ` (+${st.added}/-${st.deleted})` : '';
      return `- \`${f.status}\` \`${f.path}\`${statStr}`;
    }),
  ].join('\n');

  return { subject, body, prSummary };
}

export function parseUnifiedDiffHunks(diffText: string): DiffHunk[] {
  const lines = diffText.split('\n');
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;

  for (const line of lines) {
    const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (match) {
      if (current) hunks.push(current);
      current = {
        index: hunks.length,
        header: line,
        oldStart: Number(match[1]),
        oldLines: match[2] !== undefined ? Number(match[2]) : 1,
        newStart: Number(match[3]),
        newLines: match[4] !== undefined ? Number(match[4]) : 1,
        lines: [],
      };
      continue;
    }
    if (current) {
      if (line.startsWith('diff --git ')) {
        hunks.push(current);
        current = null;
      } else if (
        line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ') ||
        line.startsWith('\\')
      ) {
        current.lines.push(line);
      }
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

export function buildSingleHunkPatch(fullDiff: string, hunkIndex: number): string | null {
  const lines = fullDiff.split('\n');
  const headerLines: string[] = [];
  const hunkStarts: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('@@ ')) {
      hunkStarts.push(i);
    } else if (hunkStarts.length === 0) {
      headerLines.push(lines[i]);
    }
  }

  if (hunkIndex < 0 || hunkIndex >= hunkStarts.length) return null;
  const start = hunkStarts[hunkIndex];
  const end = hunkIndex + 1 < hunkStarts.length ? hunkStarts[hunkIndex + 1] : lines.length;
  const hunkLines = lines.slice(start, end);
  while (hunkLines.length > 0 && hunkLines[hunkLines.length - 1] === '') {
    hunkLines.pop();
  }
  return `${headerLines.join('\n')}\n${hunkLines.join('\n')}\n`;
}

/**
 * Pure function to construct a valid unified diff patch containing only the selected
 * added/deleted lines for line-level stage (forward apply), unstage (reverse --cached),
 * or revert (reverse working tree).
 */
export function buildLineSelectionPatch(
  fullDiff: string,
  params: {
    action: 'stage' | 'unstage' | 'revert';
    selectedNewLines?: number[];
    selectedOldLines?: number[];
    hunkIndex?: number;
  },
): string | null {
  const selectedNew = new Set(params.selectedNewLines ?? []);
  const selectedOld = new Set(params.selectedOldLines ?? []);
  if (selectedNew.size === 0 && selectedOld.size === 0) return null;

  const rawLines = fullDiff.split('\n');
  const headerLines: string[] = [];
  const hunkStarts: number[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i].startsWith('@@ ')) {
      hunkStarts.push(i);
    } else if (hunkStarts.length === 0) {
      headerLines.push(rawLines[i]);
    }
  }
  if (hunkStarts.length === 0) return null;

  const isReverse = params.action === 'unstage' || params.action === 'revert';
  const outHunks: string[] = [];
  let runningDelta = 0;

  for (let hIdx = 0; hIdx < hunkStarts.length; hIdx++) {
    if (params.hunkIndex !== undefined && hIdx !== params.hunkIndex) continue;
    const start = hunkStarts[hIdx];
    const end = hIdx + 1 < hunkStarts.length ? hunkStarts[hIdx + 1] : rawLines.length;
    const header = rawLines[start];
    const hm = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (!hm) continue;

    const origOldStart = Number(hm[1]);
    const origNewStart = Number(hm[3]);
    const tail = hm[5] || '';

    const body = rawLines.slice(start + 1, end);
    while (body.length > 0 && body[body.length - 1] === '') {
      body.pop();
    }

    let oldLine = origOldStart;
    let newLine = origNewStart;
    const outLines: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    let hasSelectedChange = false;
    let prevDropped = false;

    for (const line of body) {
      if (line.startsWith('\\')) {
        // "\\ No newline at end of file" applies to the immediately preceding line
        if (!prevDropped) {
          outLines.push(line);
        }
        continue;
      }
      if (line.startsWith(' ')) {
        outLines.push(line);
        oldCount++;
        newCount++;
        oldLine++;
        newLine++;
        prevDropped = false;
      } else if (line.startsWith('-')) {
        if (selectedOld.has(oldLine)) {
          outLines.push(line);
          oldCount++;
          hasSelectedChange = true;
          prevDropped = false;
        } else if (!isReverse) {
          // Forward stage: unselected deletion remains unchanged in index (context)
          outLines.push(' ' + line.slice(1));
          oldCount++;
          newCount++;
          prevDropped = false;
        } else {
          // Reverse unstage/revert: unselected deletion does not exist in target (drop)
          prevDropped = true;
        }
        oldLine++;
      } else if (line.startsWith('+')) {
        if (selectedNew.has(newLine)) {
          outLines.push(line);
          newCount++;
          hasSelectedChange = true;
          prevDropped = false;
        } else if (isReverse) {
          // Reverse unstage/revert: unselected addition exists in target and should stay (context)
          outLines.push(' ' + line.slice(1));
          oldCount++;
          newCount++;
          prevDropped = false;
        } else {
          // Forward stage: unselected addition is not in index and should not be added (drop)
          prevDropped = true;
        }
        newLine++;
      }
    }

    if (!hasSelectedChange) continue;

    const nextOldStart = isReverse ? origNewStart + runningDelta : origOldStart;
    const nextNewStart = isReverse ? origNewStart : origOldStart + runningDelta;
    if (isReverse) {
      runningDelta += oldCount - newCount;
    } else {
      runningDelta += newCount - oldCount;
    }

    const finalOldStart = oldCount === 0 ? Math.max(0, nextOldStart - 1) : nextOldStart;
    const finalNewStart = newCount === 0 ? Math.max(0, nextNewStart - 1) : nextNewStart;
    outHunks.push(`@@ -${finalOldStart},${oldCount} +${finalNewStart},${newCount} @@${tail}`);
    outHunks.push(...outLines);
  }

  if (outHunks.length === 0) return null;
  return `${headerLines.join('\n')}\n${outHunks.join('\n')}\n`;
}

export function parseConflictBlocks(content: string): ConflictBlock[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ConflictBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    if (lines[i].startsWith('<<<<<<<')) {
      const startLine = i + 1;
      const currentLabel = lines[i].slice(7).trim() || 'HEAD';
      let midIdx = -1;
      let endIdx = -1;

      for (let j = i + 1; j < lines.length; j++) {
        if (midIdx === -1 && lines[j].startsWith('=======')) {
          midIdx = j;
        } else if (midIdx !== -1 && lines[j].startsWith('>>>>>>>')) {
          endIdx = j;
          break;
        }
      }

      if (midIdx !== -1 && endIdx !== -1) {
        blocks.push({
          index: blocks.length,
          startLine,
          midLine: midIdx + 1,
          endLine: endIdx + 1,
          currentLabel,
          incomingLabel: lines[endIdx].slice(7).trim() || 'Incoming',
          currentContent: lines.slice(i + 1, midIdx).join('\n'),
          incomingContent: lines.slice(midIdx + 1, endIdx).join('\n'),
        });
        i = endIdx + 1;
        continue;
      }
    }
    i++;
  }

  return blocks;
}

function classifyGitError(res: { code: number; stdout: string; stderr: string }): GitActionResult {
  const combined = `${res.stderr}\n${res.stdout}`;
  const lower = combined.toLowerCase();

  if (lower.includes('no upstream branch') || lower.includes('has no upstream')) {
    return {
      ok: false,
      errorCode: 'NO_UPSTREAM',
      stdout: res.stdout,
      stderr: res.stderr,
      message: 'Current branch has no upstream branch yet.',
    };
  }
  if (
    lower.includes('non-fast-forward') ||
    lower.includes('fetch first') ||
    lower.includes('updates were rejected')
  ) {
    return {
      ok: false,
      errorCode: 'NON_FAST_FORWARD',
      stdout: res.stdout,
      stderr: res.stderr,
      message: 'Remote contains commits you do not have locally.',
    };
  }
  if (
    lower.includes('husky') ||
    lower.includes('pre-commit') ||
    lower.includes('commit-msg') ||
    lower.includes('lint-staged') ||
    lower.includes('hook')
  ) {
    return {
      ok: false,
      errorCode: 'HOOK_FAILED',
      stdout: res.stdout,
      stderr: res.stderr,
      message: 'Git hook rejected the commit.',
    };
  }
  if (lower.includes('nothing to commit')) {
    return {
      ok: false,
      errorCode: 'NOTHING_TO_COMMIT',
      stdout: res.stdout,
      stderr: res.stderr,
      message: 'Nothing to commit.',
    };
  }
  if (lower.includes('conflict') || lower.includes('unmerged')) {
    return {
      ok: false,
      errorCode: 'CONFLICT',
      stdout: res.stdout,
      stderr: res.stderr,
      message: 'Merge/Rebase conflict occurred.',
    };
  }
  if (lower.includes('index.lock')) {
    return {
      ok: false,
      errorCode: 'LOCK_FAILED',
      stdout: res.stdout,
      stderr: res.stderr,
      message: 'Repository is currently locked (.git/index.lock).',
    };
  }

  return {
    ok: false,
    errorCode: 'UNKNOWN',
    stdout: res.stdout,
    stderr: res.stderr,
    message: res.stderr.trim() || res.stdout.trim() || 'Git command failed.',
  };
}

function toActionResult(res: { code: number; stdout: string; stderr: string }): GitActionResult {
  if (res.code === 0) return { ok: true, stdout: res.stdout, stderr: res.stderr };
  return classifyGitError(res);
}

function safeMtime(absPath: string): number {
  try {
    return fs.statSync(absPath).mtimeMs;
  } catch {
    return 0;
  }
}
