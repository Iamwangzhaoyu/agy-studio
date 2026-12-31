import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectTabConfig, RepoInfo } from '@shared/types';
import { LruMap } from './lru-map';
import { execGit, execSafeBinary } from './security';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.output',
  '.vite',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'target',
  'vendor',
  'coverage',
  '.idea',
  '.vscode',
]);

export const REPO_PALETTE = [
  '#38BDF8', // sky
  '#34D399', // emerald
  '#A78BFA', // violet
  '#FB923C', // orange
  '#F472B6', // pink
  '#FACC15', // amber
  '#2DD4BF', // teal
  '#818CF8', // indigo
];

export function pickRepoColor(repoPath: string): string {
  const hash = crypto.createHash('sha1').update(repoPath).digest();
  return REPO_PALETTE[hash[0] % REPO_PALETTE.length];
}

export interface DiscoveredRepo {
  path: string;
  rootPath: string;
  relFromRoot: string;
  name: string;
  color: string;
  isWorktree: boolean;
  isSubmodule: boolean;
}

interface DiscoveryCacheEntry {
  key: string;
  ts: number;
  value: { repos: DiscoveredRepo[]; nonGitRoots: string[] };
}

const discoveryCache = new LruMap<string, DiscoveryCacheEntry>(64);
const DISCOVERY_TTL_MS = 30_000;

export function invalidateDiscoveryCache(projectId?: string): void {
  if (projectId) discoveryCache.delete(projectId);
  else discoveryCache.clear();
}

/**
 * Discover Git repositories inside a project's configured root directories.
 * Cached for 30s per project to keep 2s poll_rev under 1ms without repeated recursive scans.
 */
export function discoverReposInProject(
  project: ProjectTabConfig,
  maxDepth = 4,
  forceRefresh = false,
): {
  repos: DiscoveredRepo[];
  nonGitRoots: string[];
} {
  const key = `${project.roots.join('|')}#${maxDepth}`;
  const cached = discoveryCache.get(project.id);
  if (!forceRefresh && cached && cached.key === key && Date.now() - cached.ts < DISCOVERY_TTL_MS) {
    return cached.value;
  }

  const seen = new Set<string>();
  const repos: DiscoveredRepo[] = [];
  const nonGitRoots: string[] = [];

  for (const rootDir of project.roots) {
    if (!fs.existsSync(rootDir)) continue;
    const foundForRoot: DiscoveredRepo[] = [];
    scanDirForGit(rootDir, rootDir, 0, maxDepth, seen, foundForRoot);
    if (foundForRoot.length === 0) {
      nonGitRoots.push(rootDir);
    } else {
      repos.push(...foundForRoot);
    }
  }

  repos.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  const value = { repos, nonGitRoots };
  discoveryCache.set(project.id, { key, ts: Date.now(), value });
  return value;
}

function scanDirForGit(
  dir: string,
  rootDir: string,
  depth: number,
  maxDepth: number,
  seen: Set<string>,
  out: DiscoveredRepo[],
): void {
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return;
  }

  const gitMarker = path.join(realDir, '.git');
  if (fs.existsSync(gitMarker) && !seen.has(realDir)) {
    seen.add(realDir);
    let isWorktree = false;
    let isSubmodule = false;
    try {
      const stat = fs.lstatSync(gitMarker);
      if (stat.isFile()) {
        const content = fs.readFileSync(gitMarker, 'utf8').trim();
        if (content.includes('/worktrees/') || content.includes('\\worktrees\\')) {
          isWorktree = true;
        } else if (content.includes('/modules/') || content.includes('\\modules\\')) {
          isSubmodule = true;
        }
      }
    } catch {
      // ignore
    }

    const rel = path.relative(rootDir, realDir) || '.';
    out.push({
      path: realDir,
      rootPath: rootDir,
      relFromRoot: rel,
      name: rel === '.' ? path.basename(realDir) : rel.replace(/\\/g, '/'),
      color: pickRepoColor(realDir),
      isWorktree,
      isSubmodule,
    });
  }

  if (depth >= maxDepth) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    scanDirForGit(path.join(realDir, entry.name), rootDir, depth + 1, maxDepth, seen, out);
  }
}

/**
 * Resolve the actual .git directory (handling worktrees/submodules where .git is a gitdir pointer file).
 */
export function resolveGitDir(repoPath: string): string | null {
  const marker = path.join(repoPath, '.git');
  try {
    const stat = fs.lstatSync(marker);
    if (stat.isDirectory()) return marker;
    if (stat.isFile()) {
      const content = fs.readFileSync(marker, 'utf8').trim();
      const match = content.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        return path.resolve(repoPath, match[1].trim());
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolve the common .git directory for worktrees (where refs/ and packed-refs live).
 */
export function resolveGitCommonDir(gitDir: string): string {
  const commonFile = path.join(gitDir, 'commondir');
  try {
    if (fs.existsSync(commonFile) && fs.statSync(commonFile).isFile()) {
      const rel = fs.readFileSync(commonFile, 'utf8').trim();
      if (rel) return path.resolve(gitDir, rel);
    }
  } catch {
    // ignore
  }
  return gitDir;
}

/**
 * Lightweight change revision fingerprint for active project polling.
 * Avoids running expensive `git status` when neither `.git` metadata nor top-level mtimes changed.
 */
export function computeProjectRev(project: ProjectTabConfig, skipDirScan = false): string {
  const { repos, nonGitRoots } = discoverReposInProject(project);
  const parts: string[] = [];

  for (const repo of repos) {
    const gitDir = resolveGitDir(repo.path);
    const commonDir = gitDir ? resolveGitCommonDir(gitDir) : null;
    const probes = [
      repo.path,
      gitDir ? path.join(gitDir, 'index') : '',
      gitDir ? path.join(gitDir, 'HEAD') : '',
      gitDir ? path.join(gitDir, 'MERGE_HEAD') : '',
      gitDir ? path.join(gitDir, 'REBASE_HEAD') : '',
      gitDir ? path.join(gitDir, 'CHERRY_PICK_HEAD') : '',
      gitDir ? path.join(gitDir, 'REVERT_HEAD') : '',
      commonDir ? path.join(commonDir, 'packed-refs') : '',
      commonDir ? path.join(commonDir, 'refs', 'heads') : '',
      commonDir ? path.join(commonDir, 'refs', 'remotes') : '',
    ];

    for (const p of probes) {
      if (!p) continue;
      try {
        const st = fs.statSync(p);
        parts.push(`${p}:${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push(`${p}:0`);
      }
    }

    // Include HEAD content and resolved ref commit hash (handles branch switches, resets & worktrees)
    if (gitDir) {
      try {
        const headText = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        parts.push(`head:${headText}`);
        if (headText.startsWith('ref:')) {
          const refRel = headText.slice(4).trim();
          const candidates = [path.join(gitDir, refRel)];
          if (commonDir && commonDir !== gitDir) {
            candidates.push(path.join(commonDir, refRel));
          }
          for (const refPath of candidates) {
            if (fs.existsSync(refPath)) {
              const st = fs.statSync(refPath);
              const refHash = fs.readFileSync(refPath, 'utf8').trim().slice(0, 40);
              parts.push(`ref:${refPath}:${st.mtimeMs}:${refHash}`);
              break;
            }
          }
        }
      } catch {
        // ignore
      }
    }

    // Bounded BFS scan (depth <= 3, strict stat budget) to detect subdirectory file edits when FsWatcher is inactive
    if (!skipDirScan) {
      collectDirMtimesBounded(repo.path, 3, parts, 160);
    }
  }

  if (!skipDirScan) {
    for (const r of nonGitRoots) {
      collectDirMtimesBounded(r, 3, parts, 80);
    }
  }

  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

function collectDirMtimesBounded(
  rootDir: string,
  maxDepth: number,
  parts: string[],
  maxStats: number,
): void {
  let count = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0 && count < maxStats) {
    const current = queue.shift()!;
    try {
      const st = fs.statSync(current.dir);
      parts.push(`d:${current.dir}:${st.mtimeMs}`);
      count++;
    } catch {
      continue;
    }
    if (current.depth >= maxDepth || count >= maxStats) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (count >= maxStats) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        queue.push({ dir: full, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          parts.push(`f:${current.depth}:${entry.name}:${st.mtimeMs}:${st.size}`);
          count++;
        } catch {
          // ignore
        }
      }
    }
  }
}

/**
 * Open native OS folder picker dialog (macOS Finder, Windows Explorer, Linux zenity/kdialog).
 * Returns null if the user cancelled or no GUI dialog is available.
 */
export async function pickFolderNative(promptTitle = 'Select Project Folder'): Promise<{
  path: string | null;
  cancelled?: boolean;
  error?: string;
}> {
  const platform = process.platform;
  if (platform === 'darwin') {
    const safePrompt = promptTitle.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').trim() || 'Select Project Folder';
    const res = await execSafeBinary(
      'osascript',
      [
        '-e',
        'on run argv',
        '-e',
        'return POSIX path of (choose folder with prompt (item 1 of argv))',
        '-e',
        'end run',
        '--',
        safePrompt,
      ],
      process.cwd(),
      120000,
    );
    if (res.code === 0 && res.stdout.trim()) {
      return { path: res.stdout.trim().replace(/\/+$/, '') || '/' };
    }
    if (res.stderr.includes('-128') || res.stderr.toLowerCase().includes('canceled')) {
      return { path: null, cancelled: true };
    }
    return { path: null, error: res.stderr.trim() || 'Could not open macOS folder picker' };
  }

  if (platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      `$d.Description = '${promptTitle.replace(/'/g, "''")}';`,
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join(' ');
    const res = await execSafeBinary('powershell', ['-NoProfile', '-STA', '-Command', ps], process.cwd(), 120000);
    if (res.code === 0 && res.stdout.trim()) {
      return { path: res.stdout.trim() };
    }
    return { path: null, cancelled: true };
  }

  // Linux: try zenity then kdialog
  const zenity = await execSafeBinary(
    'zenity',
    ['--file-selection', '--directory', `--title=${promptTitle}`],
    process.cwd(),
    120000,
  );
  if (zenity.code === 0 && zenity.stdout.trim()) {
    return { path: zenity.stdout.trim() };
  }
  const kdialog = await execSafeBinary(
    'kdialog',
    ['--getexistingdirectory', process.env.HOME || '/', '--title', promptTitle],
    process.cwd(),
    120000,
  );
  if (kdialog.code === 0 && kdialog.stdout.trim()) {
    return { path: kdialog.stdout.trim() };
  }
  return { path: null, error: 'No native folder dialog found. Please paste the folder path.' };
}

/**
 * Open a native OS terminal window rooted at the given directory.
 * Strictly passes dirPath via argv (zero shell interpolation) to prevent command injection.
 */
export async function openTerminalInDir(dirPath: string): Promise<{
  ok: boolean;
  terminal?: string;
  error?: string;
}> {
  const platform = process.platform;

  if (platform === 'darwin') {
    const itermCandidates = ['/Applications/iTerm.app', path.join(process.env.HOME || '', 'Applications/iTerm.app')];
    if (itermCandidates.some((p) => fs.existsSync(p))) {
      const itermRes = await execSafeBinary('open', ['-a', 'iTerm', dirPath], dirPath, 10_000);
      if (itermRes.code === 0) {
        return { ok: true, terminal: 'iTerm2' };
      }
    }
    const termRes = await execSafeBinary('open', ['-a', 'Terminal', dirPath], dirPath, 10_000);
    if (termRes.code === 0) {
      return { ok: true, terminal: 'Terminal.app' };
    }
    return {
      ok: false,
      error: termRes.stderr.trim() || 'Could not launch macOS Terminal',
    };
  }

  if (platform === 'win32') {
    const wtRes = await execSafeBinary('wt.exe', ['-d', dirPath], dirPath, 10_000);
    if (wtRes.code === 0) {
      return { ok: true, terminal: 'Windows Terminal' };
    }
    const cmdRes = await execSafeBinary(
      'cmd.exe',
      ['/c', 'start', '', '/D', dirPath, 'cmd.exe'],
      dirPath,
      10_000,
    );
    if (cmdRes.code === 0) {
      return { ok: true, terminal: 'Command Prompt' };
    }
    return { ok: false, error: cmdRes.stderr.trim() || 'Could not launch Windows terminal' };
  }

  // Linux: spawn detached terminal emulator with safe argv
  const { spawn } = await import('node:child_process');
  const candidates: Array<{ bin: string; args: string[]; label: string }> = [
    { bin: 'x-terminal-emulator', args: [], label: 'Terminal' },
    { bin: 'gnome-terminal', args: [`--working-directory=${dirPath}`], label: 'GNOME Terminal' },
    { bin: 'konsole', args: ['--workdir', dirPath], label: 'Konsole' },
    { bin: 'xfce4-terminal', args: [`--working-directory=${dirPath}`], label: 'XFCE Terminal' },
    { bin: 'alacritty', args: ['--working-directory', dirPath], label: 'Alacritty' },
    { bin: 'kitty', args: ['--directory', dirPath], label: 'Kitty' },
  ];

  for (const c of candidates) {
    const launched = await new Promise<boolean>((resolve) => {
      try {
        const child = spawn(c.bin, c.args, { cwd: dirPath, detached: true, stdio: 'ignore' });
        let settled = false;
        child.once('error', () => {
          if (!settled) {
            settled = true;
            resolve(false);
          }
        });
        child.once('spawn', () => {
          child.unref();
          if (!settled) {
            settled = true;
            resolve(true);
          }
        });
      } catch {
        resolve(false);
      }
    });
    if (launched) return { ok: true, terminal: c.label };
  }

  return { ok: false, error: 'No supported terminal emulator found on this system.' };
}

export async function detectMergeState(repoPath: string): Promise<RepoInfo['mergeState']> {
  const gitDir = resolveGitDir(repoPath);
  if (!gitDir) return 'none';
  if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return 'merge';
  if (
    fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
    fs.existsSync(path.join(gitDir, 'rebase-apply'))
  ) {
    return 'rebase';
  }
  if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  if (fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))) return 'revert';
  return 'none';
}

export async function getDefaultCompareBranch(repoPath: string): Promise<string> {
  const sym = await execGit({ cwd: repoPath, args: ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'] });
  if (sym.code === 0 && sym.stdout.trim()) {
    return sym.stdout.trim().replace(/^origin\//, '');
  }
  for (const candidate of ['main', 'master', 'develop']) {
    const check = await execGit({ cwd: repoPath, args: ['rev-parse', '--verify', '--quiet', candidate] });
    if (check.code === 0) return candidate;
  }
  return 'HEAD';
}

const PROJECT_MARKERS = [
  'package.json',
  'pnpm-workspace.yaml',
  'lerna.json',
  'turbo.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'Makefile',
  'README.md',
];

const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'lerna.json', 'turbo.json'];

function isForbiddenProjectRoot(dir: string): boolean {
  const resolved = path.resolve(dir);
  const home = process.env.HOME ? path.resolve(process.env.HOME) : '';
  if (resolved === '/' || resolved === '/tmp' || resolved === '/private/tmp' || resolved === '/var') {
    return true;
  }
  if (home && (resolved === home || resolved === path.join(home, 'Documents') || resolved === path.join(home, 'Desktop') || resolved === path.join(home, 'Downloads'))) {
    return true;
  }
  if (home && resolved.startsWith(path.join(home, '.gemini'))) return true;
  return false;
}

function normalizeExistingPath(raw: string): string {
  const resolved = path.resolve(raw);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideRoot(target: string, root: string): boolean {
  const t = normalizeExistingPath(target);
  const r = normalizeExistingPath(root);
  return t === r || t.startsWith(r + path.sep);
}

/**
 * 4-tier smart project root resolution for opening any file path from the host / AI:
 * L1: Already inside an existing project tab root.
 * L2: Inside one of host-provided workspacePaths.
 * L3: Walk upward up to 5 levels looking for .git / monorepo workspace marker / project marker.
 * L4: External temporary file (never mounts /, $HOME, /tmp, ~/Documents as project root).
 */
export function resolveSmartProjectRoot(params: {
  absPath: string;
  existingProjects: ProjectTabConfig[];
  workspacePaths?: string[];
}): {
  rootPath: string | null;
  projectId?: string;
  tier: 'existing' | 'workspace' | 'detected' | 'external';
  isExternalTemp: boolean;
} {
  const absTarget = normalizeExistingPath(params.absPath);
  const targetDir = (() => {
    try {
      return fs.statSync(absTarget).isDirectory() ? absTarget : path.dirname(absTarget);
    } catch {
      return path.dirname(absTarget);
    }
  })();

  // L1: existing project roots
  for (const proj of params.existingProjects) {
    for (const root of proj.roots) {
      if (isInsideRoot(absTarget, root)) {
        return { rootPath: normalizeExistingPath(root), projectId: proj.id, tier: 'existing', isExternalTemp: false };
      }
    }
  }

  // L2: host workspacePaths
  if (params.workspacePaths?.length) {
    for (const ws of params.workspacePaths) {
      if (!ws || isForbiddenProjectRoot(ws)) continue;
      if (isInsideRoot(absTarget, ws)) {
        return { rootPath: normalizeExistingPath(ws), tier: 'workspace', isExternalTemp: false };
      }
    }
  }

  // L3: walk up to 5 levels for .git, workspace marker, or project marker
  let cur = targetDir;
  let gitRoot: string | null = null;
  let workspaceRoot: string | null = null;
  let markerRoot: string | null = null;

  for (let level = 0; level <= 5; level++) {
    if (isForbiddenProjectRoot(cur)) break;
    if (!gitRoot && fs.existsSync(path.join(cur, '.git'))) {
      gitRoot = cur;
    }
    if (!workspaceRoot && WORKSPACE_MARKERS.some((m) => fs.existsSync(path.join(cur, m)))) {
      workspaceRoot = cur;
    }
    if (!markerRoot && PROJECT_MARKERS.some((m) => fs.existsSync(path.join(cur, m)))) {
      markerRoot = cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const picked = workspaceRoot || gitRoot || markerRoot;
  if (picked && !isForbiddenProjectRoot(picked)) {
    return { rootPath: picked, tier: 'detected', isExternalTemp: false };
  }

  // L4: external temp (do NOT mount forbidden roots)
  return { rootPath: null, tier: 'external', isExternalTemp: true };
}

