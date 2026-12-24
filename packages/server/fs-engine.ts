import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FileReadResult,
  FileTreeNode,
  FileWriteResult,
  GitFileStatusCode,
  PathCompletionItem,
  ProjectTabConfig,
  SearchMatch,
  SearchResult,
} from '@shared/types';
import { discoverReposInProject, pickRepoColor } from './discovery';
import { assertWithinAllowedRoots, execGit, execSafeBinary } from './security';
import type { StateStore } from './state';

export const MAX_EDITABLE_BYTES = 512 * 1024; // 512 KB editor guard
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB image preview guard

const TREE_SKIP_DIRS = new Set([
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

export class FsEngine {
  constructor(private readonly state: StateStore) {}

  private getAllowedRoots(): string[] {
    return this.state.getAllAllowedRoots();
  }

  /**
   * List directory entries (lazy tree loading or shallow subtree) with Git status annotations.
   */
  listDirectory(
    dirPath: string,
    statusMap?: Map<string, GitFileStatusCode>,
    repoPath?: string,
    repoColor?: string,
  ): FileTreeNode[] {
    const realDir = assertWithinAllowedRoots(dirPath, this.getAllowedRoots());
    const entries = fs.readdirSync(realDir, { withFileTypes: true });
    const nodes: FileTreeNode[] = [];

    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (entry.isDirectory() && TREE_SKIP_DIRS.has(entry.name)) continue;

      const absPath = path.join(realDir, entry.name);
      const isDir = entry.isDirectory();
      const relPath = repoPath ? path.relative(repoPath, absPath).replace(/\\/g, '/') : entry.name;

      let gitStatus: GitFileStatusCode | undefined;
      if (statusMap) {
        if (!isDir) {
          gitStatus = statusMap.get(absPath);
        } else {
          // Mark dir if any changed file lives under it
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
          if (TREE_SKIP_DIRS.has(entry.name)) continue;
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

  readFile(absPath: string, repoPath?: string): FileReadResult {
    const realPath = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error(`Not a file: ${absPath}`);

    const ext = path.extname(realPath).toLowerCase();
    const relPath = repoPath ? path.relative(repoPath, realPath).replace(/\\/g, '/') : path.basename(realPath);
    const language = detectLanguage(realPath);

    // Image preview support (SVG can be edited AND previewed; raster images are preview-only)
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

    if (stat.size > MAX_EDITABLE_BYTES) {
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
      draft,
    };
  }

  /**
   * Write file with optimistic concurrency protection against Antigravity Agent edits.
   */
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
    if (!cleanName || cleanName.includes('..')) {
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
    if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '..') {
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
    return { absPath: newPath };
  }

  deleteEntry(absPath: string): { ok: boolean } {
    const realTarget = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    // Prevent deleting a registered project root itself
    for (const r of this.getAllowedRoots()) {
      try {
        if (fs.realpathSync(r) === realTarget) {
          throw new Error('Cannot delete a project root directory.');
        }
      } catch {
        // ignore
      }
    }
    fs.rmSync(realTarget, { recursive: true, force: true });
    this.state.clearDraft(realTarget);
    return { ok: true };
  }

  /**
   * Resolve relative & `@/` / `~/` alias path completions (Path Intellisense).
   */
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
      const aliasBase = this.resolveAliasRoot(params.repoRoot || currentDir);
      baseDir = aliasBase;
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
      if (TREE_SKIP_DIRS.has(entry.name)) continue;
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

  private resolveAliasRoot(startDir: string): string {
    // Walk up looking for tsconfig.json / jsconfig.json or `src` directory
    let cur = path.resolve(startDir);
    for (let i = 0; i < 6; i++) {
      for (const cfg of ['tsconfig.json', 'jsconfig.json']) {
        const cfgPath = path.join(cur, cfg);
        if (fs.existsSync(cfgPath)) {
          try {
            const text = fs.readFileSync(cfgPath, 'utf8');
            const m = text.match(/"@\/\*"\s*:\s*\[\s*"([^"]+)"/);
            if (m) {
              const mapped = m[1].replace(/\/\*$/, '');
              const candidate = path.resolve(cur, mapped);
              if (fs.existsSync(candidate)) return candidate;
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
   * Cross-repo global search with 3-tier fallback: ripgrep (`rg`) -> `git grep` -> Node streaming scan.
   */
  async searchInProject(params: {
    project: ProjectTabConfig;
    query: string;
    regex?: boolean;
    caseSensitive?: boolean;
    fileGlob?: string;
    maxMatches?: number;
  }): Promise<SearchResult> {
    const query = params.query;
    const maxMatches = Math.min(params.maxMatches ?? 300, 1000);
    if (!query) return { matches: [], truncated: false, totalFiles: 0, engine: 'node' };

    const { repos, nonGitRoots } = discoverReposInProject(params.project);
    const targets: Array<{ dir: string; repoPath?: string; name: string; color: string; isGit: boolean }> = [
      ...repos.map((r) => ({ dir: r.path, repoPath: r.path, name: r.name, color: r.color, isGit: true })),
      ...nonGitRoots.map((d) => ({ dir: d, name: path.basename(d), color: pickRepoColor(d), isGit: false })),
    ];

    const hasRg = await this.checkHasRg();
    const matches: SearchMatch[] = [];
    const fileSet = new Set<string>();
    let truncated = false;
    let engine: SearchResult['engine'] = hasRg ? 'rg' : 'node';

    for (const target of targets) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }

      if (hasRg) {
        const rgArgs = ['--vimgrep', '--no-heading', '--max-filesize', '512K', '--max-count', '50'];
        if (!params.regex) rgArgs.push('--fixed-strings');
        if (!params.caseSensitive) rgArgs.push('--ignore-case');
        if (params.fileGlob?.trim()) {
          for (const g of params.fileGlob.split(',').map((s) => s.trim()).filter(Boolean)) {
            rgArgs.push('--glob', g);
          }
        }
        rgArgs.push('--', query, '.');

        const res = await execSafeBinary('rg', rgArgs, target.dir, 15000);
        if (res.stdout) {
          for (const line of res.stdout.split('\n')) {
            if (!line) continue;
            const m = line.match(/^(.+?):(\d+):(\d+):(.*)$/);
            if (!m) continue;
            const relPath = m[1].replace(/^\.\//, '');
            const absPath = path.join(target.dir, relPath);
            fileSet.add(absPath);
            matches.push({
              absPath,
              relPath,
              repoPath: target.repoPath,
              repoName: target.name,
              repoColor: target.color,
              line: Number(m[2]),
              column: Number(m[3]),
              lineText: m[4].slice(0, 300),
              matchText: query,
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
          }
        }
      } else if (target.isGit) {
        engine = 'git-grep';
        const args = ['grep', '-n', '--column', '-I'];
        if (!params.regex) args.push('-F');
        else args.push('-E');
        if (!params.caseSensitive) args.push('-i');
        args.push('-e', query);
        if (params.fileGlob?.trim()) {
          args.push('--', ...params.fileGlob.split(',').map((s) => s.trim()).filter(Boolean));
        }

        const res = await execGit({ cwd: target.dir, args, timeoutMs: 15000 });
        if (res.stdout) {
          for (const line of res.stdout.split('\n')) {
            if (!line) continue;
            const m = line.match(/^(.+?):(\d+):(\d+):(.*)$/);
            if (!m) continue;
            const relPath = m[1];
            const absPath = path.join(target.dir, relPath);
            fileSet.add(absPath);
            matches.push({
              absPath,
              relPath,
              repoPath: target.repoPath,
              repoName: target.name,
              repoColor: target.color,
              line: Number(m[2]),
              column: Number(m[3]),
              lineText: m[4].slice(0, 300),
              matchText: query,
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              break;
            }
          }
        }
      } else {
        this.searchDirInNode(target, query, params, matches, fileSet, maxMatches);
        if (matches.length >= maxMatches) truncated = true;
      }
    }

    return { matches, truncated, totalFiles: fileSet.size, engine };
  }

  private rgChecked: boolean | null = null;
  private async checkHasRg(): Promise<boolean> {
    if (this.rgChecked !== null) return this.rgChecked;
    const res = await execSafeBinary('rg', ['--version'], process.cwd(), 3000);
    this.rgChecked = res.code === 0;
    return this.rgChecked;
  }

  private searchDirInNode(
    target: { dir: string; repoPath?: string; name: string; color: string },
    query: string,
    params: { regex?: boolean; caseSensitive?: boolean; fileGlob?: string },
    out: SearchMatch[],
    fileSet: Set<string>,
    maxMatches: number,
  ): void {
    const flags = params.caseSensitive ? 'g' : 'gi';
    const re = params.regex
      ? new RegExp(query, flags)
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);

    const globExts = params.fileGlob
      ? params.fileGlob
          .split(',')
          .map((s) => s.trim().replace(/^\*/, ''))
          .filter(Boolean)
      : [];

    const walk = (dir: string) => {
      if (out.length >= maxMatches) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= maxMatches) break;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (TREE_SKIP_DIRS.has(entry.name)) continue;
          walk(full);
        } else {
          if (globExts.length > 0 && !globExts.some((ext) => entry.name.endsWith(ext))) continue;
          try {
            const st = fs.statSync(full);
            if (st.size > MAX_EDITABLE_BYTES) continue;
            const buf = fs.readFileSync(full);
            if (isBinaryBuffer(buf)) continue;
            const lines = buf.toString('utf8').split('\n');
            for (let i = 0; i < lines.length; i++) {
              re.lastIndex = 0;
              const m = re.exec(lines[i]);
              if (m) {
                fileSet.add(full);
                out.push({
                  absPath: full,
                  relPath: path.relative(target.dir, full).replace(/\\/g, '/'),
                  repoPath: target.repoPath,
                  repoName: target.name,
                  repoColor: target.color,
                  line: i + 1,
                  column: m.index + 1,
                  lineText: lines[i].slice(0, 300),
                  matchText: m[0],
                });
                if (out.length >= maxMatches) break;
              }
            }
          } catch {
            // ignore unreadable file
          }
        }
      }
    };
    walk(target.dir);
  }

  /**
   * Safe batch search-and-replace across specified files within allowed project roots.
   */
  replaceInFiles(params: {
    filePaths: string[];
    query: string;
    replacement: string;
    regex?: boolean;
    caseSensitive?: boolean;
  }): { updatedFiles: number; totalReplacements: number } {
    if (!params.query) return { updatedFiles: 0, totalReplacements: 0 };
    const flags = params.caseSensitive ? 'g' : 'gi';
    const re = params.regex
      ? new RegExp(params.query, flags)
      : new RegExp(params.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);

    let updatedFiles = 0;
    let totalReplacements = 0;

    for (const fp of params.filePaths) {
      const real = assertWithinAllowedRoots(fp, this.getAllowedRoots());
      const buf = fs.readFileSync(real);
      if (isBinaryBuffer(buf) || buf.length > MAX_EDITABLE_BYTES) continue;
      const src = buf.toString('utf8');
      let count = 0;
      const next = src.replace(re, () => {
        count++;
        return params.replacement;
      });
      if (count > 0 && next !== src) {
        fs.writeFileSync(real, next, 'utf8');
        this.state.clearDraft(real);
        updatedFiles++;
        totalReplacements += count;
      }
    }

    return { updatedFiles, totalReplacements };
  }
}
