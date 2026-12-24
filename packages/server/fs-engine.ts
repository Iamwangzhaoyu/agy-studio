import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  EditorDiagnostic,
  FileReadResult,
  FileTreeNode,
  FileWriteResult,
  FormatFileResult,
  GitFileStatusCode,
  NpmDepItem,
  PathCompletionItem,
  ProjectTabConfig,
  SearchMatch,
  SearchResult,
} from '@shared/types';
import { discoverReposInProject, pickRepoColor } from './discovery';
import { assertWithinAllowedRoots, execGit, execSafeBinary } from './security';
import type { StateStore } from './state';

export const SOFT_LARGE_BYTES = 2 * 1024 * 1024; // 2 MB: auto performance mode
export const HARD_LARGE_BYTES = 10 * 1024 * 1024; // 10 MB: confirm before loading
export const FORCE_LOAD_MAX_BYTES = 25 * 1024 * 1024; // 25 MB: hard ceiling when forceLoad=true
export const SUPER_LONG_LINE_CHARS = 50_000; // minified single-line guard
export const MAX_EDITABLE_BYTES = HARD_LARGE_BYTES;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB image preview guard

export function hasSuperLongLine(content: string, threshold = SUPER_LONG_LINE_CHARS): boolean {
  let lineStart = 0;
  while (lineStart < content.length) {
    const nl = content.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? content.length : nl;
    if (lineEnd - lineStart > threshold) return true;
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return false;
}

const HEAVY_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  '.output',
  '.cache',
  '.turbo',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  'dist',
  'build',
  'coverage',
]);

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function detectLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'dockerfile') return 'shell';
  const ext = path.extname(base);
  switch (ext) {
    case '.vue':
      return 'vue';
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.tsx':
      return 'tsx';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.jsx':
      return 'jsx';
    case '.py':
    case '.pyi':
      return 'python';
    case '.css':
    case '.scss':
    case '.sass':
    case '.less':
      return 'css';
    case '.html':
    case '.htm':
    case '.xml':
    case '.svg':
      return 'html';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.md':
    case '.mdx':
      return 'markdown';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.sql':
      return 'sql';
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.env':
      return 'shell';
    default:
      return 'text';
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSearchRegExp(params: {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
}): RegExp {
  const source = params.regex ? params.query : escapeRegExp(params.query);
  const baseFlags = params.caseSensitive ? 'gm' : 'gim';
  if (!params.wholeWord) {
    return new RegExp(source, baseFlags);
  }
  const unicodeWrapped = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  try {
    return new RegExp(unicodeWrapped, `${baseFlags}u`);
  } catch {
    return new RegExp(`(?<![A-Za-z0-9_])(?:${source})(?![A-Za-z0-9_])`, baseFlags);
  }
}

function applyPreserveCase(matched: string, replacement: string): string {
  if (!matched || !replacement) return replacement;
  if (matched === matched.toUpperCase() && matched !== matched.toLowerCase()) {
    return replacement.toUpperCase();
  }
  if (matched === matched.toLowerCase()) {
    return replacement.toLowerCase();
  }
  if (
    matched[0] === matched[0].toUpperCase() &&
    matched.slice(1) === matched.slice(1).toLowerCase()
  ) {
    return replacement[0].toUpperCase() + replacement.slice(1).toLowerCase();
  }
  return replacement;
}

interface PathMatcher {
  raw: string;
  normalized: string;
  isGlob: boolean;
  regex?: RegExp;
}

function parseFilterList(pattern?: string): PathMatcher[] {
  if (!pattern || !pattern.trim()) return [];
  return pattern
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((raw) => {
      const normalized = raw
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
      const isGlob = /[*?[\]{}]/.test(normalized);
      let regex: RegExp | undefined;
      if (isGlob) {
        const reSrc = normalized
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\\\{([^}]+)\\\}/g, (_m, inner: string) => `(?:${inner.split(',').join('|')})`)
          .replace(/\*\*\//g, '(?:.*/)?')
          .replace(/\*\*/g, '.*')
          .replace(/\*/g, '[^/]*')
          .replace(/\?/g, '[^/]');
        const anchored = normalized.includes('/') ? `^${reSrc}(?:/.*)?$` : `(?:^|/)${reSrc}$`;
        regex = new RegExp(anchored, 'i');
      }
      return { raw, normalized: normalized.toLowerCase(), isGlob, regex };
    });
}

function matchesPathRule(
  relFromProject: string,
  relFromTarget: string,
  matchers: PathMatcher[],
): boolean {
  const normProj = relFromProject.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const normTarget = relFromTarget.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const fileName = path.basename(normTarget);

  for (const m of matchers) {
    if (m.isGlob && m.regex) {
      if (m.regex.test(normProj) || m.regex.test(normTarget) || m.regex.test(fileName)) {
        return true;
      }
    } else {
      const p = m.normalized;
      if (
        normProj === p ||
        normProj.startsWith(`${p}/`) ||
        normTarget === p ||
        normTarget.startsWith(`${p}/`) ||
        normProj.includes(`/${p}/`) ||
        fileName === p
      ) {
        return true;
      }
    }
  }
  return false;
}

export class FsEngine {
  constructor(private readonly state: StateStore) {}

  private getAllowedRoots(): string[] {
    return this.state.getAllAllowedRoots();
  }

  /**
   * List directory entries (lazy tree loading) with Git status annotations.
   * Keeps dotfiles like .env / .gitignore / .github visible; skips only heavy generated dirs unless showIgnored=true.
   */
  listDirectory(
    dirPath: string,
    statusMap?: Map<string, GitFileStatusCode>,
    repoPath?: string,
    repoColor?: string,
    showIgnored = false,
  ): FileTreeNode[] {
    const realDir = assertWithinAllowedRoots(dirPath, this.getAllowedRoots());
    const entries = fs.readdirSync(realDir, { withFileTypes: true });
    const nodes: FileTreeNode[] = [];

    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const absPath = path.join(realDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(absPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!showIgnored && isDir && HEAVY_IGNORE_DIRS.has(entry.name)) continue;
      const relPath = repoPath ? path.relative(repoPath, absPath).replace(/\\/g, '/') : entry.name;

      let gitStatus: GitFileStatusCode | undefined;
      if (statusMap) {
        if (!isDir) {
          gitStatus = statusMap.get(absPath);
        } else {
          const prefix = absPath + path.sep;
          for (const [k, v] of statusMap.entries()) {
            if (k.startsWith(prefix)) {
              gitStatus = v === 'U' ? 'U' : (gitStatus ?? v);
              if (gitStatus === 'U') break;
            }
          }
        }
      }

      let size: number | undefined;
      if (!isDir) {
        try {
          size = fs.statSync(absPath).size;
        } catch {
          // ignore
        }
      }

      nodes.push({
        name: entry.name,
        relPath,
        absPath,
        isDir,
        repoPath,
        repoColor,
        gitStatus,
        size,
      });
    }

    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return nodes;
  }

  /**
   * Collect a flat file index for `⌘P` Quick Open (capped at 4000 files for speed).
   */
  listQuickOpenFiles(project: ProjectTabConfig, limit = 4000): Array<{
    absPath: string;
    relPath: string;
    repoPath?: string;
    repoName: string;
    repoColor: string;
  }> {
    const { repos, nonGitRoots } = discoverReposInProject(project);
    const out: Array<{
      absPath: string;
      relPath: string;
      repoPath?: string;
      repoName: string;
      repoColor: string;
    }> = [];

    const walk = (baseDir: string, curDir: string, repoPath: string | undefined, repoName: string, repoColor: string) => {
      if (out.length >= limit) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= limit) break;
        if (entry.isDirectory()) {
          if (HEAVY_IGNORE_DIRS.has(entry.name)) continue;
          walk(baseDir, path.join(curDir, entry.name), repoPath, repoName, repoColor);
        } else {
          const absPath = path.join(curDir, entry.name);
          const relPath = path.relative(baseDir, absPath).replace(/\\/g, '/');
          out.push({ absPath, relPath, repoPath, repoName, repoColor });
        }
      }
    };

    for (const r of repos) {
      walk(r.path, r.path, r.path, r.name, r.color);
    }
    for (const root of nonGitRoots) {
      walk(root, root, undefined, path.basename(root), pickRepoColor(root));
    }
    return out;
  }

  readFile(absPath: string, repoPath?: string, forceLoad = false): FileReadResult {
    const realPath = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error(`Not a file: ${absPath}`);

    const ext = path.extname(realPath).toLowerCase();
    const relPath = repoPath ? path.relative(repoPath, realPath).replace(/\\/g, '/') : path.basename(realPath);
    const language = detectLanguage(realPath);

    const imageMime = IMAGE_MIME[ext];
    if (imageMime && ext !== '.svg') {
      if (stat.size > MAX_IMAGE_BYTES) {
        return {
          absPath: realPath,
          relPath,
          repoPath,
          content: '',
          sha256: '',
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          language,
          isBinary: true,
          isImage: true,
          tooLarge: true,
        };
      }
      const buf = fs.readFileSync(realPath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      return {
        absPath: realPath,
        relPath,
        repoPath,
        content: '',
        sha256,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        language,
        isBinary: true,
        isImage: true,
        imageDataUrl: `data:${imageMime};base64,${buf.toString('base64')}`,
        tooLarge: false,
      };
    }

    const maxAllowed = forceLoad ? FORCE_LOAD_MAX_BYTES : HARD_LARGE_BYTES;
    if (stat.size > maxAllowed) {
      return {
        absPath: realPath,
        relPath,
        repoPath,
        content: '',
        sha256: '',
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        language,
        isBinary: false,
        isImage: false,
        tooLarge: true,
        largeFileMode: true,
      };
    }

    const buf = fs.readFileSync(realPath);
    if (isBinaryBuffer(buf)) {
      return {
        absPath: realPath,
        relPath,
        repoPath,
        content: '',
        sha256: '',
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        language,
        isBinary: true,
        isImage: false,
        tooLarge: false,
      };
    }

    const content = buf.toString('utf8');
    const superLongLine = hasSuperLongLine(content);
    const largeFileMode = stat.size > SOFT_LARGE_BYTES || superLongLine;

    if (superLongLine && !forceLoad) {
      return {
        absPath: realPath,
        relPath,
        repoPath,
        content: '',
        sha256: '',
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        language,
        isBinary: false,
        isImage: false,
        tooLarge: true,
        largeFileMode: true,
        superLongLine: true,
      };
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const draft = this.state.getDraft(realPath);

    return {
      absPath: realPath,
      relPath,
      repoPath,
      content,
      sha256,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      language,
      isBinary: false,
      isImage: ext === '.svg',
      imageDataUrl: ext === '.svg' ? `data:image/svg+xml;base64,${buf.toString('base64')}` : undefined,
      tooLarge: false,
      largeFileMode: largeFileMode || undefined,
      superLongLine: superLongLine || undefined,
      draft,
    };
  }

  writeFile(params: {
    absPath: string;
    content: string;
    expectedSha256?: string;
    force?: boolean;
  }): FileWriteResult {
    const realPath = assertWithinAllowedRoots(params.absPath, this.getAllowedRoots());

    if (!params.force && params.expectedSha256 && fs.existsSync(realPath)) {
      const diskBuf = fs.readFileSync(realPath);
      const diskSha = crypto.createHash('sha256').update(diskBuf).digest('hex');
      if (diskSha !== params.expectedSha256) {
        const diskStat = fs.statSync(realPath);
        return {
          ok: false,
          conflict: true,
          diskSha256: diskSha,
          diskMtimeMs: diskStat.mtimeMs,
          diskContent: diskBuf.toString('utf8'),
          error: 'File was modified on disk (e.g. by Antigravity Agent) since you opened it.',
        };
      }
    }

    fs.mkdirSync(path.dirname(realPath), { recursive: true });
    const nextBuf = Buffer.from(params.content, 'utf8');
    fs.writeFileSync(realPath, nextBuf);
    const stat = fs.statSync(realPath);
    const sha256 = crypto.createHash('sha256').update(nextBuf).digest('hex');
    this.state.clearDraft(realPath);

    return {
      ok: true,
      sha256,
      mtimeMs: stat.mtimeMs,
    };
  }

  createEntry(parentDir: string, name: string, isDir: boolean): { absPath: string } {
    const realParent = assertWithinAllowedRoots(parentDir, this.getAllowedRoots());
    const cleanName = name.trim();
    const segments = cleanName.split(/[\\/]/);
    if (
      !cleanName ||
      path.isAbsolute(cleanName) ||
      segments.some((seg) => seg === '' || seg === '.' || seg === '..')
    ) {
      throw new Error('Invalid file or folder name');
    }
    const target = assertWithinAllowedRoots(path.resolve(realParent, cleanName), [realParent]);
    if (fs.existsSync(target)) {
      throw new Error(`Already exists: ${cleanName}`);
    }
    if (isDir) {
      fs.mkdirSync(target, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '', 'utf8');
    }
    return { absPath: target };
  }

  renameEntry(absPath: string, newName: string): { absPath: string } {
    const realOld = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const cleanName = newName.trim();
    if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      throw new Error('Invalid target name');
    }
    const newPath = assertWithinAllowedRoots(
      path.join(path.dirname(realOld), cleanName),
      this.getAllowedRoots(),
    );
    if (fs.existsSync(newPath)) {
      throw new Error(`Target already exists: ${cleanName}`);
    }
    fs.renameSync(realOld, newPath);
    this.state.moveDrafts(realOld, newPath);
    return { absPath: newPath };
  }

  deleteEntry(absPath: string): { ok: boolean } {
    const realTarget = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    for (const r of this.getAllowedRoots()) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(r);
      } catch {
        continue;
      }
      if (realRoot === realTarget) {
        throw new Error('Cannot delete a project root directory.');
      }
    }
    fs.rmSync(realTarget, { recursive: true, force: true });
    this.state.clearDraftsUnder(realTarget);
    return { ok: true };
  }

  completePaths(params: {
    currentFile: string;
    prefix: string;
    repoRoot?: string;
  }): PathCompletionItem[] {
    const realCurrent = assertWithinAllowedRoots(params.currentFile, this.getAllowedRoots());
    const currentDir = path.dirname(realCurrent);
    const rawPrefix = params.prefix.trim();

    let baseDir = currentDir;
    let remainder = rawPrefix;

    if (rawPrefix.startsWith('@/') || rawPrefix.startsWith('~/')) {
      baseDir = this.resolveAliasRoot(params.repoRoot || currentDir);
      remainder = rawPrefix.slice(2);
    } else if (rawPrefix.startsWith('./') || rawPrefix.startsWith('../')) {
      baseDir = currentDir;
      remainder = rawPrefix;
    } else {
      return [];
    }

    const lastSlash = remainder.lastIndexOf('/');
    const subDir = lastSlash >= 0 ? remainder.slice(0, lastSlash) : '';
    const filter = (lastSlash >= 0 ? remainder.slice(lastSlash + 1) : remainder).toLowerCase();

    const searchDir = path.resolve(baseDir, subDir);
    try {
      assertWithinAllowedRoots(searchDir, this.getAllowedRoots());
    } catch {
      return [];
    }

    if (!fs.existsSync(searchDir) || !fs.statSync(searchDir).isDirectory()) return [];

    const items: PathCompletionItem[] = [];
    for (const entry of fs.readdirSync(searchDir, { withFileTypes: true })) {
      if (HEAVY_IGNORE_DIRS.has(entry.name)) continue;
      if (filter && !entry.name.toLowerCase().includes(filter)) continue;
      const isDir = entry.isDirectory();
      const baseInsert = rawPrefix.slice(0, rawPrefix.length - filter.length);
      items.push({
        label: entry.name + (isDir ? '/' : ''),
        insertText: baseInsert + entry.name + (isDir ? '/' : ''),
        isDir,
        detail: isDir ? 'folder' : path.extname(entry.name).slice(1) || 'file',
      });
      if (items.length >= 40) break;
    }

    items.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.label.localeCompare(b.label)));
    return items;
  }

  private npmDepsCache = new Map<string, { mtimeMs: number; items: NpmDepItem[] }>();

  /**
   * Npm Intellisense: locate nearest package.json and return installed package names (mtime-cached).
   */
  getNpmDependencies(currentFile: string, repoRoot?: string): NpmDepItem[] {
    const realCurrent = assertWithinAllowedRoots(currentFile, this.getAllowedRoots());
    let cur = path.dirname(realCurrent);
    const stopDir = repoRoot ? path.resolve(repoRoot) : undefined;

    for (let i = 0; i < 8; i++) {
      const pkgPath = path.join(cur, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const stat = fs.statSync(pkgPath);
          const cached = this.npmDepsCache.get(pkgPath);
          if (cached && cached.mtimeMs === stat.mtimeMs) {
            return cached.items;
          }
          const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
            peerDependencies?: Record<string, string>;
          };
          const map = new Map<string, NpmDepItem>();
          for (const [name, version] of Object.entries(parsed.dependencies ?? {})) {
            map.set(name, { name, version: String(version), kind: 'dep' });
          }
          for (const [name, version] of Object.entries(parsed.devDependencies ?? {})) {
            if (!map.has(name)) map.set(name, { name, version: String(version), kind: 'dev' });
          }
          for (const [name, version] of Object.entries(parsed.peerDependencies ?? {})) {
            if (!map.has(name)) map.set(name, { name, version: String(version), kind: 'peer' });
          }
          const items = [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
          this.npmDepsCache.set(pkgPath, { mtimeMs: stat.mtimeMs, items });
          return items;
        } catch {
          return [];
        }
      }
      if (stopDir && path.resolve(cur) === stopDir) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return [];
  }

  private isInsideAllowedRoots(dirPath: string): boolean {
    try {
      assertWithinAllowedRoots(dirPath, this.getAllowedRoots());
      return true;
    } catch {
      return false;
    }
  }

  private findLocalBin(startDir: string, binName: string): { binPath: string; projectDir: string } | null {
    let cur = path.resolve(startDir);
    const suffix = process.platform === 'win32' ? `${binName}.cmd` : binName;
    for (let i = 0; i < 8; i++) {
      if (!this.isInsideAllowedRoots(cur)) break;
      const candidate = path.join(cur, 'node_modules', '.bin', suffix);
      if (fs.existsSync(candidate)) {
        return { binPath: candidate, projectDir: cur };
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  /**
   * Prettier-compatible code formatting: uses project-local prettier first, then built-in JSON formatter.
   */
  async formatFileContent(absPath: string, content: string): Promise<FormatFileResult> {
    const real = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const dir = path.dirname(real);
    const ext = path.extname(real).toLowerCase();

    const localPrettier = this.findLocalBin(dir, 'prettier');
    if (localPrettier) {
      const res = await execSafeBinary(
        localPrettier.binPath,
        ['--stdin-filepath', real],
        localPrettier.projectDir,
        8000,
        content,
      );
      if (res.code === 0) {
        return {
          ok: true,
          formatted: res.stdout,
          formatter: 'prettier (local)',
          changed: res.stdout !== content,
        };
      }
      return {
        ok: false,
        error: res.stderr.trim() || 'Prettier formatting failed',
      };
    }

    if (ext === '.json') {
      try {
        const formatted = `${JSON.stringify(JSON.parse(content), null, 2)}\n`;
        return {
          ok: true,
          formatted,
          formatter: 'built-in JSON',
          changed: formatted !== content,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid JSON',
        };
      }
    }

    return {
      ok: false,
      error: '当前项目未安装本地 prettier (node_modules/.bin/prettier)，请先在项目中安装或仅对 JSON 使用内置格式化',
    };
  }

  /**
   * Lightweight ErrorLens diagnostics: instant JSON/conflict checks + project-local ESLint when present.
   */
  async lintFileContent(absPath: string, content: string): Promise<EditorDiagnostic[]> {
    const real = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const diagnostics: EditorDiagnostic[] = [];
    const ext = path.extname(real).toLowerCase();

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (/^(<{7}|={7}|>{7})/.test(lines[i])) {
        diagnostics.push({
          line: i + 1,
          col: 1,
          severity: 'error',
          message: 'Unresolved Git merge conflict marker',
          source: 'git',
        });
      }
    }

    if (ext === '.json') {
      try {
        JSON.parse(content);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        let errLine = 1;
        let errCol = 1;
        const posMatch = msg.match(/position\s+(\d+)/i);
        if (posMatch) {
          const offset = Number(posMatch[1]);
          const before = content.slice(0, offset);
          const beforeLines = before.split('\n');
          errLine = beforeLines.length;
          errCol = beforeLines[beforeLines.length - 1].length + 1;
        }
        diagnostics.push({
          line: errLine,
          col: errCol,
          severity: 'error',
          message: msg,
          source: 'json',
        });
      }
      return diagnostics.slice(0, 50);
    }

    if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue'].includes(ext) && content.length <= 200_000) {
      const localEslint = this.findLocalBin(path.dirname(real), 'eslint');
      if (localEslint) {
        try {
          const res = await execSafeBinary(
            localEslint.binPath,
            ['--stdin', '--stdin-filename', real, '--format', 'json', '--no-error-on-unmatched-pattern'],
            localEslint.projectDir,
            4500,
            content,
          );
          const raw = res.stdout.trim();
          if (raw.startsWith('[')) {
            const parsed = JSON.parse(raw) as Array<{
              messages?: Array<{
                line?: number;
                column?: number;
                severity?: number;
                message?: string;
                ruleId?: string | null;
              }>;
            }>;
            for (const fileRes of parsed) {
              for (const m of fileRes.messages ?? []) {
                if (!m.line || !m.message) continue;
                diagnostics.push({
                  line: m.line,
                  col: m.column || 1,
                  severity: m.severity === 2 ? 'error' : 'warning',
                  message: m.ruleId ? `${m.message} (${m.ruleId})` : m.message,
                  source: 'eslint',
                });
                if (diagnostics.length >= 60) break;
              }
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }

    return diagnostics.slice(0, 60);
  }

  private resolveAliasRoot(startDir: string): string {
    let cur = path.resolve(startDir);
    for (let i = 0; i < 6; i++) {
      if (!this.isInsideAllowedRoots(cur)) break;
      for (const cfg of ['tsconfig.json', 'jsconfig.json']) {
        const cfgPath = path.join(cur, cfg);
        if (fs.existsSync(cfgPath)) {
          try {
            const text = fs.readFileSync(cfgPath, 'utf8');
            const m = text.match(/"@\/\*"\s*:\s*\[\s*"([^"]+)"/);
            if (m) {
              const mapped = m[1].replace(/\/\*$/, '');
              const candidate = path.resolve(cur, mapped);
              if (fs.existsSync(candidate) && this.isInsideAllowedRoots(candidate)) return candidate;
            }
          } catch {
            // ignore
          }
        }
      }
      const srcDir = path.join(cur, 'src');
      if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
        return srcDir;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return startDir;
  }

  /**
   * VS Code-grade cross-repo search:
   * - Match Case (Aa), Match Whole Word (ab), Regex (.*)
   * - Multiline search support
   * - Files to include (folder paths like `./qa-platform-frontend` or globs like `*.vue, *.ts`)
   * - Files to exclude + toggleable `.gitignore` / default ignore rules
   * - Only search in open editors
   */
  async searchInProject(params: {
    project: ProjectTabConfig;
    query: string;
    regex?: boolean;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    includePattern?: string;
    excludePattern?: string;
    useIgnoreFiles?: boolean;
    onlyOpenFiles?: boolean;
    openFilePaths?: string[];
    maxMatches?: number;
  }): Promise<SearchResult> {
    const query = params.query;
    const maxMatches = Math.min(params.maxMatches ?? 500, 2000);
    if (!query) return { matches: [], truncated: false, totalFiles: 0, engine: 'node' };

    const re = buildSearchRegExp({
      query,
      regex: params.regex,
      caseSensitive: params.caseSensitive,
      wholeWord: params.wholeWord,
    });

    const includeMatchers = parseFilterList(params.includePattern);
    const excludeMatchers = parseFilterList(params.excludePattern);
    const useIgnoreFiles = params.useIgnoreFiles !== false;

    const { repos, nonGitRoots } = discoverReposInProject(params.project);
    const targets: Array<{
      dir: string;
      rootPath: string;
      repoPath?: string;
      name: string;
      color: string;
      isGit: boolean;
    }> = [
      ...repos.map((r) => ({
        dir: r.path,
        rootPath: r.rootPath,
        repoPath: r.path,
        name: r.name,
        color: r.color,
        isGit: true,
      })),
      ...nonGitRoots.map((d) => ({
        dir: d,
        rootPath: d,
        name: path.basename(d),
        color: pickRepoColor(d),
        isGit: false,
      })),
    ];

    const matches: SearchMatch[] = [];
    const fileSet = new Set<string>();
    let truncated = false;
    let engine: SearchResult['engine'] = 'node';

    const openSet = params.onlyOpenFiles && params.openFilePaths
      ? new Set(
          params.openFilePaths.map((p) => {
            try {
              return fs.realpathSync(p);
            } catch {
              return path.resolve(p);
            }
          }),
        )
      : null;

    const MAX_SEARCH_FILE_BYTES = 10 * 1024 * 1024; // 10 MB (covers large data/JS/JSON files like mcpData.js)
    const scannedPaths = new Set<string>();

    const scanFile = (
      absPath: string,
      relFromTarget: string,
      relFromProject: string,
      repoPath: string | undefined,
      repoName: string,
      repoColor: string,
    ) => {
      if (scannedPaths.has(absPath)) return;
      scannedPaths.add(absPath);
      if (matches.length >= maxMatches) {
        truncated = true;
        return;
      }
      if (openSet && !openSet.has(absPath)) return;
      if (includeMatchers.length > 0 && !matchesPathRule(relFromProject, relFromTarget, includeMatchers)) {
        return;
      }
      if (excludeMatchers.length > 0 && matchesPathRule(relFromProject, relFromTarget, excludeMatchers)) {
        return;
      }

      try {
        const st = fs.statSync(absPath);
        if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return;
        const buf = fs.readFileSync(absPath);
        if (isBinaryBuffer(buf)) return;
        const content = buf.toString('utf8');

        // Build line start index array for fast offset -> (line, col) conversion (supports multiline matches!)
        const lineStarts: number[] = [0];
        for (let i = 0; i < content.length; i++) {
          if (content.charCodeAt(i) === 10) lineStarts.push(i + 1);
        }

        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        let perFileCount = 0;
        while ((m = re.exec(content)) !== null) {
          if (m[0].length === 0) {
            re.lastIndex++;
            continue;
          }
          const offset = m.index;
          // Binary search line number
          let lo = 0;
          let hi = lineStarts.length - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lineStarts[mid] <= offset) lo = mid + 1;
            else hi = mid - 1;
          }
          const lineIdx = Math.max(0, hi);
          const lineStart = lineStarts[lineIdx];
          const lineEnd = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1] - 1 : content.length;
          const rawLineText = content.slice(lineStart, lineEnd).replace(/\r$/, '');
          const column = offset - lineStart + 1;
          const firstLineMatchLen = m[0].includes('\n') ? m[0].split('\n')[0].length : m[0].length;
          // For minified / very long lines, center snippet around the match so UI highlights stay visible
          let previewLine = rawLineText;
          if (rawLineText.length > 320) {
            const matchIdxInLine = Math.max(0, column - 1);
            if (matchIdxInLine > 220) {
              const winStart = Math.max(0, matchIdxInLine - 64);
              const winEnd = Math.min(rawLineText.length, winStart + 318);
              previewLine = `…${rawLineText.slice(winStart, winEnd)}`;
            } else {
              previewLine = rawLineText.slice(0, 320);
            }
          }

          fileSet.add(absPath);
          matches.push({
            absPath,
            relPath: relFromTarget,
            repoPath,
            repoName,
            repoColor,
            line: lineIdx + 1,
            column,
            matchLength: firstLineMatchLen,
            lineText: previewLine,
            matchText: m[0],
          });

          perFileCount++;
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
          if (perFileCount >= 100) break;
        }
      } catch {
        // ignore unreadable file
      }
    };

    for (const target of targets) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }

      if (openSet) {
        for (const fp of openSet) {
          if (!fp.startsWith(target.dir + path.sep) && fp !== target.dir) continue;
          const relFromTarget = path.relative(target.dir, fp).replace(/\\/g, '/');
          const relFromProject =
            target.rootPath !== target.dir
              ? path.relative(target.rootPath, fp).replace(/\\/g, '/')
              : `${target.name}/${relFromTarget}`;
          scanFile(fp, relFromTarget, relFromProject, target.repoPath, target.name, target.color);
        }
        continue;
      }

      if (target.isGit && useIgnoreFiles) {
        engine = 'git-grep';
        const ls = await execGit({
          cwd: target.dir,
          args: ['ls-files', '-co', '--exclude-standard', '-z'],
        });
        if (ls.code === 0 && ls.stdout) {
          const files = ls.stdout.split('\0').filter(Boolean);
          for (const rel of files) {
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
            const absPath = path.join(target.dir, rel);
            const relFromProject =
              target.rootPath !== target.dir
                ? path.relative(target.rootPath, absPath).replace(/\\/g, '/')
                : `${target.name}/${rel}`;
            scanFile(absPath, rel, relFromProject, target.repoPath, target.name, target.color);
          }
          continue;
        }
      }

      // Fallback recursive walk (also used when useIgnoreFiles === false; follows symlinked dirs with cycle guard)
      const visitedRealDirs = new Set<string>();
      const walk = (curDir: string) => {
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
        try {
          const realCur = fs.realpathSync(curDir);
          if (visitedRealDirs.has(realCur)) return;
          visitedRealDirs.add(realCur);
        } catch {
          return;
        }
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(curDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
          if (entry.name === '.git') continue;
          const full = path.join(curDir, entry.name);
          let isDir = entry.isDirectory();
          if (!isDir && entry.isSymbolicLink()) {
            try {
              isDir = fs.statSync(full).isDirectory();
            } catch {
              isDir = false;
            }
          }
          if (isDir) {
            if (useIgnoreFiles && HEAVY_IGNORE_DIRS.has(entry.name)) continue;
            walk(full);
          } else {
            const relFromTarget = path.relative(target.dir, full).replace(/\\/g, '/');
            const relFromProject =
              target.rootPath !== target.dir
                ? path.relative(target.rootPath, full).replace(/\\/g, '/')
                : `${target.name}/${relFromTarget}`;
            scanFile(full, relFromTarget, relFromProject, target.repoPath, target.name, target.color);
          }
        }
      };
      walk(target.dir);
    }

    // Also scan top-level/non-repo files sitting directly under project.roots (outside discovered sub-repos)
    if (!openSet && matches.length < maxMatches) {
      const repoDirSet = new Set(repos.map((r) => r.path));
      for (const rootDir of params.project.roots) {
        if (repoDirSet.has(rootDir) || nonGitRoots.includes(rootDir)) continue;
        const rootName = path.basename(rootDir);
        const rootColor = pickRepoColor(rootDir);
        const visitedExtra = new Set<string>();
        const walkExtra = (curDir: string) => {
          if (matches.length >= maxMatches) {
            truncated = true;
            return;
          }
          if (repoDirSet.has(curDir)) return;
          try {
            const realCur = fs.realpathSync(curDir);
            if (visitedExtra.has(realCur)) return;
            visitedExtra.add(realCur);
          } catch {
            return;
          }
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(curDir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
            if (entry.name === '.git') continue;
            const full = path.join(curDir, entry.name);
            let isDir = entry.isDirectory();
            if (!isDir && entry.isSymbolicLink()) {
              try {
                isDir = fs.statSync(full).isDirectory();
              } catch {
                isDir = false;
              }
            }
            if (isDir) {
              if (repoDirSet.has(full)) continue;
              if (useIgnoreFiles && HEAVY_IGNORE_DIRS.has(entry.name)) continue;
              walkExtra(full);
            } else {
              const rel = path.relative(rootDir, full).replace(/\\/g, '/');
              scanFile(full, rel, rel, undefined, rootName, rootColor);
            }
          }
        };
        walkExtra(rootDir);
      }
    }

    return { matches, truncated, totalFiles: fileSet.size, engine };
  }

  /**
   * Safe batch search-and-replace across specified files within allowed project roots.
   * Supports wholeWord & preserveCase (AB).
   */
  replaceInFiles(params: {
    filePaths: string[];
    query: string;
    replacement: string;
    regex?: boolean;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    preserveCase?: boolean;
  }): { updatedFiles: number; totalReplacements: number; skippedFiles: number } {
    if (!params.query) return { updatedFiles: 0, totalReplacements: 0, skippedFiles: 0 };
    const re = buildSearchRegExp({
      query: params.query,
      regex: params.regex,
      caseSensitive: params.caseSensitive,
      wholeWord: params.wholeWord,
    });

    const MAX_REPLACE_FILE_BYTES = 10 * 1024 * 1024;
    let updatedFiles = 0;
    let totalReplacements = 0;
    let skippedFiles = 0;

    for (const fp of params.filePaths) {
      let real: string;
      try {
        real = assertWithinAllowedRoots(fp, this.getAllowedRoots());
      } catch {
        skippedFiles++;
        continue;
      }
      try {
        const buf = fs.readFileSync(real);
        if (isBinaryBuffer(buf) || buf.length > MAX_REPLACE_FILE_BYTES) {
          skippedFiles++;
          continue;
        }
        const src = buf.toString('utf8');
        let count = 0;
        re.lastIndex = 0;
        const next = src.replace(re, (...args: unknown[]) => {
          count++;
          const matched = String(args[0] ?? '');
          let rep = params.replacement;
          if (params.regex) {
            const lastArg = args[args.length - 1];
            const hasGroupsObj = typeof lastArg === 'object' && lastArg !== null;
            const groupsObj = hasGroupsObj ? (lastArg as Record<string, string>) : undefined;
            const captures = args.slice(1, hasGroupsObj ? -3 : -2);
            rep = rep.replace(/\$(\$|&|\d+|<([^>]+)>)/g, (_m, token: string, groupName?: string) => {
              if (token === '$') return '$';
              if (token === '&') return matched;
              if (groupName && groupsObj) return groupsObj[groupName] ?? '';
              const idx = Number(token);
              if (Number.isInteger(idx) && idx >= 1 && idx <= captures.length) {
                return String(captures[idx - 1] ?? '');
              }
              return _m;
            });
          }
          return params.preserveCase ? applyPreserveCase(matched, rep) : rep;
        });
        if (count > 0 && next !== src) {
          fs.writeFileSync(real, next, 'utf8');
          this.state.clearDraft(real);
          updatedFiles++;
          totalReplacements += count;
        }
      } catch {
        skippedFiles++;
      }
    }

    return { updatedFiles, totalReplacements, skippedFiles };
  }
}
