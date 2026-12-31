import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LruMap } from './lru-map';
import type {
  BinaryFileReadResult,
  DefinitionLocation,
  DefinitionResult,
  DiffResult,
  EditorConfigSettings,
  EditorDiagnostic,
  FileReadResult,
  FileTreeNode,
  FileWriteResult,
  FormatFileResult,
  GitFileStatusCode,
  GitGutterChange,
  NpmDepItem,
  PathCompletionItem,
  ProjectTabConfig,
  SearchMatch,
  SearchResult,
  SymbolItem,
  WorkspaceSymbolItem,
} from '@shared/types';
import { discoverReposInProject, pickRepoColor } from './discovery';
import type { HistoryEngine } from './history-engine';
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
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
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
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
  if (base === '.env' || base.startsWith('.env.')) return 'shell';
  if (base.endsWith('.conf') && base.includes('nginx')) return 'nginx';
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
      return 'html';
    case '.xml':
    case '.svg':
    case '.plist':
    case '.xhtml':
      return 'xml';
    case '.json':
    case '.jsonc':
    case '.json5':
      return 'json';
    case '.md':
    case '.mdx':
      return 'markdown';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.sql':
      return 'sql';
    case '.go':
      return 'go';
    case '.rs':
      return 'rust';
    case '.java':
      return 'java';
    case '.c':
    case '.h':
      return 'c';
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.hpp':
    case '.hh':
      return 'cpp';
    case '.cs':
      return 'csharp';
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.swift':
      return 'swift';
    case '.php':
      return 'php';
    case '.rb':
      return 'ruby';
    case '.lua':
      return 'lua';
    case '.toml':
      return 'toml';
    case '.ini':
    case '.cfg':
    case '.properties':
    case '.editorconfig':
      return 'ini';
    case '.graphql':
    case '.gql':
      return 'graphql';
    case '.proto':
      return 'protobuf';
    case '.diff':
    case '.patch':
      return 'diff';
    case '.conf':
      return 'nginx';
    case '.sh':
    case '.bash':
    case '.zsh':
    case '.fish':
    case '.env':
      return 'shell';
    default:
      return 'text';
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Guard against catastrophic backtracking (ReDoS) in user-supplied regular expressions.
 */
export function assertSafeRegex(pattern: string): void {
  if (typeof pattern !== 'string') throw new Error('Invalid regex pattern');
  if (pattern.length > 500) {
    throw new Error('正则表达式过长（超过 500 字符上限），请精简后重试 / Regex pattern too long (max 500 chars).');
  }
  const nestedQuantifier = /\((?:[^()\\]|\\.)*?(?:\+|\*|\{\d+,\d*\})(?:[^()\\]|\\.)*\)\s*(?:\+|\*|\{\d+,\d*\})/;
  const stackedWildcards = /(?:\.[*+][^.*+]*){4,}/;
  const quantifiedAlt = /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*(?:\+|\*|\{\d+,\d*\})/;
  if (nestedQuantifier.test(pattern) || stackedWildcards.test(pattern)) {
    throw new Error('检测到高风险嵌套量词正则（可能导致 ReDoS 卡死），请简化表达式 / Unsafe nested-quantifier regex rejected to prevent ReDoS.');
  }
  if (quantifiedAlt.test(pattern)) {
    for (const m of pattern.matchAll(/\(([^()]+)\)\s*(?:\+|\*|\{\d+,\d*\})/g)) {
      const inner = m[1];
      if (!inner || !inner.includes('|')) continue;
      const branches = inner.split('|').map((b) => b.replace(/^\?:?/, ''));
      const hasInnerQuant = /[+*]/.test(inner);
      let hasPrefixOverlap = false;
      for (let i = 0; i < branches.length && !hasPrefixOverlap; i++) {
        for (let j = i + 1; j < branches.length; j++) {
          const a = branches[i];
          const b = branches[j];
          if (a && b && (a.startsWith(b) || b.startsWith(a))) {
            hasPrefixOverlap = true;
            break;
          }
        }
      }
      if (hasInnerQuant || hasPrefixOverlap) {
        throw new Error('检测到高风险回溯正则，请简化表达式 / Unsafe backtracking regex rejected.');
      }
    }
  }
}

/**
 * Atomic file write preserving existing file permissions (mode).
 */
function writeFileAtomic(realPath: string, data: Buffer | string): void {
  const dir = path.dirname(realPath);
  fs.mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    mode = fs.statSync(realPath).mode;
  } catch {
    mode = undefined;
  }
  const tmpPath = path.join(
    dir,
    `.agy-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    if (typeof data === 'string') {
      fs.writeFileSync(tmpPath, data, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    } else {
      fs.writeFileSync(tmpPath, data, mode !== undefined ? { mode } : undefined);
    }
    if (mode !== undefined) {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {
        // ignore chmod failure on unsupported filesystems
      }
    }
    fs.renameSync(tmpPath, realPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function buildSearchRegExp(params: {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
}): RegExp {
  if (params.regex) {
    assertSafeRegex(params.query);
  }
  const normalized = params.regex ? params.query : params.query.replace(/\r\n?/g, '\n');
  const source = params.regex
    ? normalized
    : escapeRegExp(normalized).replace(/\n/g, '\\r?\\n');
  const baseFlags = params.caseSensitive ? 'gm' : 'gim';
  if (!params.wholeWord) {
    return new RegExp(source, baseFlags);
  }
  const leftWord = params.regex
    ? !/^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(normalized)
    : /^[A-Za-z0-9_]/.test(normalized);
  const rightWord = params.regex
    ? !/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]$/.test(normalized)
    : /[A-Za-z0-9_]$/.test(normalized);
  const wrapped = `${leftWord ? '(?<![A-Za-z0-9_])' : ''}(?:${source})${rightWord ? '(?![A-Za-z0-9_])' : ''}`;
  try {
    return new RegExp(wrapped, `${baseFlags}u`);
  } catch {
    return new RegExp(wrapped, baseFlags);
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
  constructor(
    private readonly state: StateStore,
    private readonly history?: HistoryEngine,
  ) {}

  private parseEditorConfig(filePath: string): EditorConfigSettings | null {
    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath);
    const allowedRoots = this.getAllowedRoots();
    const resolvedRoots = allowedRoots
      .map((r) => {
        try {
          return fs.realpathSync(path.resolve(r));
        } catch {
          return path.resolve(r);
        }
      });

    let cur = path.dirname(filePath);
    const result: EditorConfigSettings = {};
    let foundAny = false;

    for (let depth = 0; depth < 4; depth++) {
      const cfgPath = path.join(cur, '.editorconfig');
      if (fs.existsSync(cfgPath)) {
        try {
          const text = fs.readFileSync(cfgPath, 'utf8');
          const lines = text.split(/\r?\n/);
          let activeSection = false;
          let isRoot = false;
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#') || line.startsWith(';')) continue;
            if (line.startsWith('[') && line.endsWith(']')) {
              const pat = line.slice(1, -1).trim();
              if (pat === '*' || pat === '**') {
                activeSection = true;
              } else if (pat.startsWith('*.')) {
                const exts = pat
                  .slice(1)
                  .replace(/[{}]/g, '')
                  .split(',')
                  .map((s) => (s.startsWith('.') ? s.toLowerCase() : `.${s.toLowerCase()}`));
                activeSection = exts.includes(ext);
              } else {
                activeSection = pat === baseName;
              }
              continue;
            }
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const k = line.slice(0, eq).trim().toLowerCase();
            const v = line.slice(eq + 1).trim().toLowerCase();
            if (k === 'root' && v === 'true') {
              isRoot = true;
              continue;
            }
            if (!activeSection) continue;
            if (k === 'indent_style' && (v === 'space' || v === 'tab') && !result.indentStyle) {
              result.indentStyle = v;
              foundAny = true;
            } else if (k === 'indent_size' && result.indentSize === undefined) {
              const n = Number(v);
              if (Number.isInteger(n) && n >= 1 && n <= 8) {
                result.indentSize = n;
                foundAny = true;
              }
            } else if (k === 'trim_trailing_whitespace' && (v === 'true' || v === 'false') && result.trimTrailingWhitespace === undefined) {
              result.trimTrailingWhitespace = v === 'true';
              foundAny = true;
            } else if (k === 'insert_final_newline' && (v === 'true' || v === 'false') && result.insertFinalNewline === undefined) {
              result.insertFinalNewline = v === 'true';
              foundAny = true;
            }
          }
          if (isRoot) break;
        } catch {
          // ignore unreadable .editorconfig
        }
      }
      if (resolvedRoots.includes(cur)) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    return foundAny ? result : null;
  }

  public getAllowedRoots(): string[] {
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
      let mtimeMs: number | undefined;
      try {
        const st = fs.statSync(absPath);
        mtimeMs = st.mtimeMs;
        if (!isDir) size = st.size;
      } catch {
        // ignore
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
        mtimeMs,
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

    const visited = new Set<string>();
    const allowedRoots = this.getAllowedRoots();

    const walk = (baseDir: string, curDir: string, repoPath: string | undefined, repoName: string, repoColor: string) => {
      if (out.length >= limit) return;
      let realCur: string;
      try {
        realCur = fs.realpathSync(curDir);
        if (visited.has(realCur)) return;
        visited.add(realCur);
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
        if (out.length >= limit) break;
        const absPath = path.join(curDir, entry.name);
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            const targetReal = assertWithinAllowedRoots(absPath, allowedRoots);
            isDir = fs.statSync(targetReal).isDirectory();
          } catch {
            continue;
          }
        }
        if (isDir) {
          if (HEAVY_IGNORE_DIRS.has(entry.name)) continue;
          walk(baseDir, absPath, repoPath, repoName, repoColor);
        } else {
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

    // Detect BOM / encoding before binary null-byte check (so UTF-16 text files are not misclassified as binary)
    let detectedEncoding: FileReadResult['detectedEncoding'] = 'utf-8';
    let encodingWarning = false;
    let content: string;

    const isUtf16LeBom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
    const isUtf16BeBom = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
    const isUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;

    if (isUtf16LeBom) {
      detectedEncoding = 'utf-16le';
      encodingWarning = true;
      content = buf.subarray(2).toString('utf16le');
    } else if (isUtf16BeBom) {
      detectedEncoding = 'utf-16be';
      encodingWarning = true;
      const body = Buffer.from(buf.subarray(2));
      for (let i = 0; i + 1 < body.length; i += 2) {
        const tmp = body[i];
        body[i] = body[i + 1];
        body[i + 1] = tmp;
      }
      content = body.toString('utf16le');
    } else {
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
      if (isUtf8Bom) {
        detectedEncoding = 'utf-8-bom';
        content = buf.subarray(3).toString('utf8');
      } else {
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch {
          detectedEncoding = 'non-utf8';
          encodingWarning = true;
          content = buf.toString('utf8');
        }
      }
    }

    let readOnlyDisk = false;
    try {
      fs.accessSync(realPath, fs.constants.W_OK);
    } catch {
      readOnlyDisk = true;
    }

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
        detectedEncoding,
        encodingWarning: encodingWarning || undefined,
        readOnlyDisk: readOnlyDisk || undefined,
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
      editorConfig: this.parseEditorConfig(realPath),
      detectedEncoding,
      encodingWarning: encodingWarning || undefined,
      readOnlyDisk: readOnlyDisk || undefined,
    };
  }

  /**
   * Async version of readFile for non-blocking large file reads (>1MB) in server tool handlers.
   * Keeps event loop responsive for terminal PTY and LSP while preserving exact FileReadResult semantics.
   */
  async readFileAsync(absPath: string, repoPath?: string, forceLoad = false): Promise<FileReadResult> {
    const realPath = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const stat = await fs.promises.stat(realPath);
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
      const buf = await fs.promises.readFile(realPath);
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

    const buf = await fs.promises.readFile(realPath);

    let detectedEncoding: FileReadResult['detectedEncoding'] = 'utf-8';
    let encodingWarning = false;
    let content: string;

    const isUtf16LeBom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
    const isUtf16BeBom = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
    const isUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;

    if (isUtf16LeBom) {
      detectedEncoding = 'utf-16le';
      encodingWarning = true;
      content = buf.subarray(2).toString('utf16le');
    } else if (isUtf16BeBom) {
      detectedEncoding = 'utf-16be';
      encodingWarning = true;
      const body = Buffer.from(buf.subarray(2));
      for (let i = 0; i + 1 < body.length; i += 2) {
        const tmp = body[i];
        body[i] = body[i + 1];
        body[i + 1] = tmp;
      }
      content = body.toString('utf16le');
    } else {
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
      if (isUtf8Bom) {
        detectedEncoding = 'utf-8-bom';
        content = buf.subarray(3).toString('utf8');
      } else {
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch {
          detectedEncoding = 'non-utf8';
          encodingWarning = true;
          content = buf.toString('utf8');
        }
      }
    }

    let readOnlyDisk = false;
    try {
      await fs.promises.access(realPath, fs.constants.W_OK);
    } catch {
      readOnlyDisk = true;
    }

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
        detectedEncoding,
        encodingWarning: encodingWarning || undefined,
        readOnlyDisk: readOnlyDisk || undefined,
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
      editorConfig: this.parseEditorConfig(realPath),
      detectedEncoding,
      encodingWarning: encodingWarning || undefined,
      readOnlyDisk: readOnlyDisk || undefined,
    };
  }

  private assertNotProtected(realPath: string): void {
    if (typeof this.state?.isPathProtected === 'function' && this.state.isPathProtected(realPath)) {
      throw new Error(`路径已启用 Scope Lock 受保护，禁止修改: ${realPath}`);
    }
  }

  writeFile(params: {
    absPath: string;
    content: string;
    expectedSha256?: string;
    force?: boolean;
  }): FileWriteResult {
    const realPath = assertWithinAllowedRoots(params.absPath, this.getAllowedRoots());
    this.assertNotProtected(realPath);
    let prevDiskText: string | null = null;

    if (fs.existsSync(realPath)) {
      const diskBuf = fs.readFileSync(realPath);
      const diskSha = crypto.createHash('sha256').update(diskBuf).digest('hex');
      if (!params.force && params.expectedSha256 && diskSha !== params.expectedSha256) {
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
      if (!isBinaryBuffer(diskBuf) && diskBuf.length <= 512 * 1024) {
        prevDiskText = diskBuf.toString('utf8');
      }
    }

    if (prevDiskText !== null && prevDiskText !== params.content && this.history) {
      try {
        this.history.saveSnapshot(realPath, prevDiskText);
      } catch {
        // non-fatal snapshot failure
      }
    }

    const nextBuf = Buffer.from(params.content, 'utf8');
    writeFileAtomic(realPath, nextBuf);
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
    this.assertNotProtected(realOld);
    const cleanName = newName.trim();
    if (!cleanName || cleanName === '.' || cleanName === '..') {
      throw new Error('Invalid target name');
    }
    let newPath: string;
    if (path.isAbsolute(cleanName)) {
      newPath = assertWithinAllowedRoots(cleanName, this.getAllowedRoots());
      const parentDir = path.dirname(newPath);
      if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) {
        throw new Error('Target parent directory does not exist');
      }
      if (newPath === realOld || newPath.startsWith(realOld + path.sep)) {
        throw new Error('Cannot move a directory into itself or its descendant');
      }
    } else {
      if (cleanName.includes('/') || cleanName.includes('\\')) {
        throw new Error('Invalid target name');
      }
      newPath = assertWithinAllowedRoots(
        path.join(path.dirname(realOld), cleanName),
        this.getAllowedRoots(),
      );
    }
    if (fs.existsSync(newPath)) {
      throw new Error(`Target already exists: ${path.basename(newPath)}`);
    }
    fs.renameSync(realOld, newPath);
    this.state.moveDrafts(realOld, newPath);
    return { absPath: newPath };
  }

  deleteEntry(absPath: string, options?: { permanent?: boolean; trashDir?: string }): { ok: boolean; trashedTo?: string } {
    const realTarget = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    this.assertNotProtected(realTarget);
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

    const permanent = Boolean(options?.permanent);
    let targetLstat: fs.Stats | null = null;
    try {
      targetLstat = fs.lstatSync(realTarget);
    } catch {
      targetLstat = null;
    }
    if (!permanent && targetLstat) {
      const trashRoot =
        options?.trashDir ||
        (process.platform === 'darwin'
          ? path.join(os.homedir(), '.Trash')
          : path.join(os.homedir(), '.local', 'share', 'Trash', 'files'));
      fs.mkdirSync(trashRoot, { recursive: true });
      const baseName = path.basename(realTarget);
      const isDotFile = baseName.startsWith('.') && baseName.indexOf('.', 1) === -1;
      const isDir = targetLstat.isDirectory();
      const ext = isDir || isDotFile ? '' : path.extname(baseName);
      const stem = ext ? baseName.slice(0, -ext.length) : baseName;
      let dest = path.join(trashRoot, baseName);
      let attempt = 0;
      const existsInTrash = (p: string) => {
        try {
          fs.lstatSync(p);
          return true;
        } catch {
          return false;
        }
      };
      while (existsInTrash(dest)) {
        attempt += 1;
        dest = path.join(trashRoot, `${stem}-${Date.now()}-${attempt}${ext}`);
      }
      try {
        fs.renameSync(realTarget, dest);
        this.state.clearDraftsUnder(realTarget);
        return { ok: true, trashedTo: dest };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EXDEV' && process.platform === 'darwin') {
          try {
            execFileSync(
              'osascript',
              [
                '-e',
                'on run argv',
                '-e',
                'tell application "Finder" to delete POSIX file (item 1 of argv)',
                '-e',
                'end run',
                realTarget,
              ],
              { stdio: 'pipe', timeout: 8000 },
            );
            if (!fs.existsSync(realTarget)) {
              this.state.clearDraftsUnder(realTarget);
              return { ok: true, trashedTo: path.join(trashRoot, baseName) };
            }
          } catch {
            // fall through to clear EXDEV error
          }
          throw new Error('Move to Trash failed (EXDEV: cross-device link). Pass permanent: true to delete permanently.');
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Move to Trash failed (${msg}). Pass permanent: true to delete permanently.`);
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

  private npmDepsCache = new LruMap<string, { mtimeMs: number; items: NpmDepItem[] }>(64);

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
    repoPath?: string;
    maxMatches?: number;
  }): Promise<SearchResult> {
    const query = params.query;
    const maxMatches = Math.min(params.maxMatches ?? 500, 2000);
    if (!query) return { matches: [], truncated: false, totalFiles: 0, engine: 'node' };

    const normReal = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };

    const re = buildSearchRegExp({
      query,
      regex: params.regex,
      caseSensitive: params.caseSensitive,
      wholeWord: params.wholeWord,
    });

    const includeMatchers = parseFilterList(params.includePattern);
    const excludeMatchers = parseFilterList(params.excludePattern);
    const useIgnoreFiles = params.useIgnoreFiles !== false;
    const filterRepoReal = params.repoPath ? normReal(params.repoPath) : null;

    const { repos, nonGitRoots } = discoverReposInProject(params.project);
    const allTargets: Array<{
      dir: string;
      realDir: string;
      rootPath: string;
      realRootPath: string;
      repoPath?: string;
      name: string;
      color: string;
      isGit: boolean;
    }> = [
      ...repos.map((r) => ({
        dir: r.path,
        realDir: normReal(r.path),
        rootPath: r.rootPath,
        realRootPath: normReal(r.rootPath),
        repoPath: r.path,
        name: r.name,
        color: r.color,
        isGit: true,
      })),
      ...nonGitRoots.map((d) => ({
        dir: d,
        realDir: normReal(d),
        rootPath: d,
        realRootPath: normReal(d),
        name: path.basename(d),
        color: pickRepoColor(d),
        isGit: false,
      })),
    ];
    const targets = filterRepoReal
      ? allTargets.filter((t) => t.realDir === filterRepoReal)
      : allTargets;

    const matches: SearchMatch[] = [];
    const fileSet = new Set<string>();
    let truncated = false;
    let engine: SearchResult['engine'] = 'node';

    const openSet = params.onlyOpenFiles && params.openFilePaths
      ? new Set(params.openFilePaths.map((p) => normReal(p)))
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
          if (!fp.startsWith(target.realDir + path.sep) && fp !== target.realDir) continue;
          const relFromTarget = path.relative(target.realDir, fp).replace(/\\/g, '/');
          const relFromProject =
            target.realRootPath !== target.realDir
              ? path.relative(target.realRootPath, fp).replace(/\\/g, '/')
              : `${target.name}/${relFromTarget}`;
          scanFile(fp, relFromTarget, relFromProject, target.repoPath, target.name, target.color);
        }
        continue;
      }

      if (target.isGit && useIgnoreFiles) {
        engine = 'git-grep';
        const ls = await execGit({
          cwd: target.dir,
          args: ['-c', 'core.quotepath=false', 'ls-files', '-co', '--exclude-standard', '-z'],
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

    // Also scan open files sitting directly under project.roots (outside discovered sub-repos)
    if (openSet && !filterRepoReal && matches.length < maxMatches) {
      for (const rootDir of params.project.roots) {
        const realRoot = normReal(rootDir);
        const rootName = path.basename(rootDir);
        const rootColor = pickRepoColor(rootDir);
        for (const fp of openSet) {
          if (scannedPaths.has(fp)) continue;
          if (!fp.startsWith(realRoot + path.sep) && fp !== realRoot) continue;
          const rel = path.relative(realRoot, fp).replace(/\\/g, '/');
          scanFile(fp, rel, rel, undefined, rootName, rootColor);
        }
      }
    }

    // Also scan top-level/non-repo files sitting directly under project.roots (outside discovered sub-repos)
    if (!openSet && !filterRepoReal && matches.length < maxMatches) {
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
      if (typeof this.state?.isPathProtected === 'function' && this.state.isPathProtected(real)) {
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

  /**
   * Async batch replace with bounded 8-way concurrency and atomic .tmp + rename writes preserving file mode.
   */
  async replaceInFilesAsync(params: {
    filePaths: string[];
    query: string;
    replacement: string;
    regex?: boolean;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    preserveCase?: boolean;
  }): Promise<{ updatedFiles: number; totalReplacements: number; skippedFiles: number }> {
    if (!params.query || params.filePaths.length === 0) {
      return { updatedFiles: 0, totalReplacements: 0, skippedFiles: 0 };
    }
    const baseRe = buildSearchRegExp({
      query: params.query,
      regex: params.regex,
      caseSensitive: params.caseSensitive,
      wholeWord: params.wholeWord,
    });

    const MAX_REPLACE_FILE_BYTES = 10 * 1024 * 1024;
    const CONCURRENCY = 8;
    const allowedRoots = this.getAllowedRoots();
    let updatedFiles = 0;
    let totalReplacements = 0;
    let skippedFiles = 0;
    let cursor = 0;

    const processOne = async (fp: string): Promise<void> => {
      let real: string;
      try {
        real = assertWithinAllowedRoots(fp, allowedRoots);
      } catch {
        skippedFiles++;
        return;
      }
      if (typeof this.state?.isPathProtected === 'function' && this.state.isPathProtected(real)) {
        skippedFiles++;
        return;
      }
      let tmpPath: string | null = null;
      try {
        const st = await fs.promises.stat(real);
        if (!st.isFile() || st.size > MAX_REPLACE_FILE_BYTES) {
          skippedFiles++;
          return;
        }
        const buf = await fs.promises.readFile(real);
        if (isBinaryBuffer(buf) || buf.length > MAX_REPLACE_FILE_BYTES) {
          skippedFiles++;
          return;
        }
        const src = buf.toString('utf8');
        let count = 0;
        const re = new RegExp(baseRe.source, baseRe.flags);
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
          tmpPath = `${real}.agy-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const mode = st.mode & 0o777;
          await fs.promises.writeFile(tmpPath, next, { encoding: 'utf8', mode });
          await fs.promises.rename(tmpPath, real);
          tmpPath = null;
          this.state.clearDraft(real);
          updatedFiles++;
          totalReplacements += count;
        }
      } catch {
        if (tmpPath) {
          await fs.promises.unlink(tmpPath).catch(() => {});
        }
        skippedFiles++;
      }
    };

    const workerCount = Math.min(CONCURRENCY, params.filePaths.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < params.filePaths.length) {
          const idx = cursor++;
          await processOne(params.filePaths[idx]);
        }
      }),
    );

    return { updatedFiles, totalReplacements, skippedFiles };
  }

  private isSourceCodeFile(absPath: string): boolean {
    const ext = path.extname(absPath).toLowerCase();
    if (['.md', '.mdx', '.txt', '.json', '.lock', '.yaml', '.yml', '.svg', '.map'].includes(ext)) {
      return false;
    }
    const norm = absPath.replace(/\\/g, '/');
    if (/\/(?:dist|build|\.next|coverage|node_modules|\.git)\//.test(norm)) {
      return false;
    }
    return true;
  }

  private isCommentLine(line: string): boolean {
    const trimmed = line.trim();
    return (
      trimmed.startsWith('//') ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('/*')
    );
  }

  private extractContextLines(lines: string[], lineIdx: number): Array<{ line: number; text: string }> {
    const start = Math.max(0, lineIdx - 2);
    const end = Math.min(lines.length - 1, lineIdx + 2);
    const out: Array<{ line: number; text: string }> = [];
    for (let i = start; i <= end && out.length < 5; i++) {
      out.push({ line: i + 1, text: (lines[i] ?? '').replace(/\r$/, '').slice(0, 160) });
    }
    return out;
  }

  private readContextLinesFromFile(absPath: string, line1Based: number): Array<{ line: number; text: string }> | undefined {
    try {
      const raw = fs.readFileSync(absPath, 'utf8');
      return this.extractContextLines(raw.split('\n'), Math.max(0, line1Based - 1));
    } catch {
      return undefined;
    }
  }

  private tryResolveModuleFile(specifier: string, fromFile: string, repoPath?: string): string | null {
    const fromDir = path.dirname(fromFile);
    const allowed = this.getAllowedRoots();
    const exts = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.py'];

    const tryCandidates = (base: string): string | null => {
      const attempts = [base];
      for (const e of exts) attempts.push(base + e);
      for (const e of exts) attempts.push(path.join(base, `index${e}`));
      attempts.push(path.join(base, '__init__.py'));
      for (const c of attempts) {
        try {
          if (fs.existsSync(c) && fs.statSync(c).isFile()) {
            return assertWithinAllowedRoots(c, allowed);
          }
        } catch {
          // outside allowed roots or unreadable
        }
      }
      return null;
    };

    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      return tryCandidates(path.resolve(fromDir, specifier));
    }
    if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
      const aliasRoot = this.resolveAliasRoot(repoPath || fromDir);
      const directHit = tryCandidates(path.resolve(aliasRoot, specifier.slice(2)));
      if (directHit) return directHit;
    }
    if (path.extname(fromFile) === '.py' && /^[A-Za-z0-9_.]+$/.test(specifier)) {
      const rel = specifier.replace(/\./g, path.sep);
      if (repoPath) {
        const hit = tryCandidates(path.resolve(repoPath, rel));
        if (hit) return hit;
      }
      return tryCandidates(path.resolve(fromDir, rel));
    }

    // vite.config.{ts,js,mjs} resolve.alias resolution
    const rootBase = repoPath || fromDir;
    {
      let cur = fromDir;
      for (let i = 0; i < 6; i++) {
        let foundVite = false;
        for (const vcfg of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
          const vp = path.join(cur, vcfg);
          if (!fs.existsSync(vp)) continue;
          foundVite = true;
          try {
            const text = fs.readFileSync(vp, 'utf8');
            const aliases: Array<{ find: string; target: string }> = [];
            // Object form: '@': path.resolve(__dirname, 'src') or '@': '/src'
            const objRe = /['"]([^'"]+)['"]\s*:\s*(?:(?:path\.)?resolve\s*\([^,]+,\s*['"]([^'"]+)['"]\s*\)|fileURLToPath\s*\(\s*new\s+URL\s*\(\s*['"]([^'"]+)['"]|['"]([^'"]+)['"])/g;
            let om: RegExpExecArray | null;
            while ((om = objRe.exec(text)) !== null) {
              const key = om[1];
              const rawTarget = om[2] || om[3] || om[4];
              if (key && rawTarget && (key.startsWith('@') || key.startsWith('~') || key.startsWith('#'))) {
                aliases.push({ find: key, target: rawTarget.replace(/^\//, '') });
              }
            }
            // Array form: { find: '@', replacement: path.resolve(__dirname, 'src') }
            const arrRe = /find\s*:\s*['"]([^'"]+)['"][\s\S]{0,120}?replacement\s*:\s*(?:(?:path\.)?resolve\s*\([^,]+,\s*['"]([^'"]+)['"]\s*\)|['"]([^'"]+)['"])/g;
            let am: RegExpExecArray | null;
            while ((am = arrRe.exec(text)) !== null) {
              const key = am[1];
              const rawTarget = am[2] || am[3];
              if (key && rawTarget) {
                aliases.push({ find: key, target: rawTarget.replace(/^\//, '') });
              }
            }
            for (const al of aliases) {
              const normFind = al.find.endsWith('/') ? al.find : `${al.find}/`;
              if (specifier.startsWith(normFind)) {
                const rest = specifier.slice(normFind.length);
                const hit = tryCandidates(path.resolve(cur, al.target, rest));
                if (hit) return hit;
              } else if (specifier === al.find) {
                const hit = tryCandidates(path.resolve(cur, al.target));
                if (hit) return hit;
              }
            }
          } catch {
            // ignore
          }
        }
        if (foundVite || cur === rootBase) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }

    // tsconfig.json / jsconfig.json paths fallback
    for (const cfg of ['tsconfig.json', 'jsconfig.json']) {
      let cur = fromDir;
      for (let i = 0; i < 6; i++) {
        const p = path.join(cur, cfg);
        if (fs.existsSync(p)) {
          try {
            const text = fs.readFileSync(p, 'utf8');
            const pathsMatch = text.match(/"paths"\s*:\s*(\{[\s\S]*?\})/);
            if (pathsMatch) {
              const entryRe = /"([^"]+)"\s*:\s*\[\s*"([^"]+)"/g;
              let em: RegExpExecArray | null;
              while ((em = entryRe.exec(pathsMatch[1])) !== null) {
                const pat = em[1];
                const target = em[2];
                if (pat.endsWith('/*') && specifier.startsWith(pat.slice(0, -1))) {
                  const rest = specifier.slice(pat.length - 1);
                  const mapped = path.resolve(cur, target.replace(/\/\*$/, ''), rest);
                  const hit = tryCandidates(mapped);
                  if (hit) return hit;
                } else if (pat === specifier) {
                  const hit = tryCandidates(path.resolve(cur, target));
                  if (hit) return hit;
                }
              }
            }
          } catch {
            // ignore
          }
          break;
        }
        if (cur === rootBase) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }

    // node_modules/<pkg>/package.json types/typings/main
    let curNm = fromDir;
    for (let i = 0; i < 6; i++) {
      const pkgDir = path.join(curNm, 'node_modules', specifier);
      const pkgJson = path.join(pkgDir, 'package.json');
      if (fs.existsSync(pkgJson)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as {
            types?: string;
            typings?: string;
            main?: string;
            module?: string;
          };
          for (const key of [parsed.types, parsed.typings, parsed.module, parsed.main]) {
            if (key) {
              const hit = tryCandidates(path.resolve(pkgDir, key));
              if (hit) return hit;
            }
          }
        } catch {
          // ignore
        }
      }
      const parent = path.dirname(curNm);
      if (parent === curNm) break;
      curNm = parent;
    }
    return null;
  }

  private extractDocComment(lines: string[], lineIdx: number): string | undefined {
    const out: string[] = [];
    for (let i = lineIdx - 1; i >= Math.max(0, lineIdx - 6); i--) {
      const t = lines[i].trim();
      if (!t) {
        if (out.length === 0) continue;
        break;
      }
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('#')) {
        out.unshift(t.replace(/^(\/\/|\/\*+|\*+\/|\*|#)\s?/, ''));
      } else {
        break;
      }
    }
    return out.length ? out.join(' ').trim().slice(0, 180) : undefined;
  }

  private findDefinitionInFile(
    absPath: string,
    symbol: string,
    repoPath?: string,
    exportedOnly = false,
    depth = 0,
    visited = new Set<string>(),
  ): DefinitionLocation[] {
    if (visited.has(absPath)) return [];
    visited.add(absPath);
    let content: string;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch {
      return [];
    }
    const lines = content.split('\n');
    const escaped = escapeRegExp(symbol);
    const controlWords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'try', 'do', 'new', 'typeof', 'await', 'function', 'class']);
    const patterns = exportedOnly
      ? [
          new RegExp(`^\\s*export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|class|interface|type|enum|const|let|var)\\s+(${escaped})\\b`),
          new RegExp(`^\\s*export\\s+(?:const|let|var)\\s*\\{[^}]*\\b(${escaped})\\b[^}]*\\}\\s*=`),
          new RegExp(`^\\s*export\\s+(?:const|let|var)\\s*\\[[^\\]]*\\b(${escaped})\\b[^\\]]*\\]\\s*=`),
          new RegExp(`^\\s*(?:def|class)\\s+(${escaped})\\b`),
        ]
      : [
          new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function|class|interface|type|enum|const|let|var)\\s+(${escaped})\\b`),
          new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s*\\{[^}]*\\b(${escaped})\\b[^}]*\\}\\s*=`),
          new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s*\\[[^\\]]*\\b(${escaped})\\b[^\\]]*\\]\\s*=`),
          new RegExp(`^\\s*(?:def|class)\\s+(${escaped})\\b`),
          new RegExp(`^\\s*(?:public|private|protected|static|async|readonly|get|set)\\s+(${escaped})\\s*[(:=<]`),
          new RegExp(`^\\s*(?:async\\s+)?(${escaped})\\s*(?:<[^>]+>)?\\s*\\([^)]*\\)\\s*(?::[^{;]+)?\\{`),
          new RegExp(`^\\s*(${escaped})\\s*:\s*(?:async\\s+)?(?:function\\b|(?:<[^>]+>)?\\s*\\([^)]*\\)\\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\\s*=>)`),
        ];
    const relPath = repoPath ? path.relative(repoPath, absPath).replace(/\\/g, '/') : path.basename(absPath);
    const out: DefinitionLocation[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (this.isCommentLine(line)) continue;
      if (controlWords.has(symbol)) break;
      for (const re of patterns) {
        const m = re.exec(line);
        if (m) {
          out.push({
            absPath,
            relPath,
            line: i + 1,
            col: Math.max(1, line.indexOf(symbol) + 1),
            preview: line.trim().slice(0, 140),
            docComment: this.extractDocComment(lines, i),
            contextLines: this.extractContextLines(lines, i),
          });
          break;
        }
      }
      if (out.length >= 4) break;
    }
    if (out.length > 0 || depth >= 2) return out;

    // Barrel re-export chase (up to 2 hops): export { foo } from './x' & export * from './x'
    const namedReExport = /^\s*export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/gm;
    let rm: RegExpExecArray | null;
    while ((rm = namedReExport.exec(content)) !== null) {
      const clause = rm[1];
      const spec = rm[2];
      if (new RegExp(`\\b${escaped}\\b`).test(clause)) {
        const target = this.tryResolveModuleFile(spec, absPath, repoPath);
        if (target) {
          const aliasMatch = new RegExp(`\\b([A-Za-z0-9_$]+)\\s+as\\s+${escaped}\\b`).exec(clause);
          const origName = aliasMatch ? aliasMatch[1] : symbol;
          const hits = this.findDefinitionInFile(target, origName, repoPath, true, depth + 1, visited);
          if (hits.length > 0) return hits;
          const allHits = this.findDefinitionInFile(target, origName, repoPath, false, depth + 1, new Set(visited));
          if (allHits.length > 0) return allHits;
        }
      }
    }
    const starReExport = /^\s*export\s+\*\s+from\s+['"]([^'"]+)['"]/gm;
    let sm2: RegExpExecArray | null;
    while ((sm2 = starReExport.exec(content)) !== null) {
      const target = this.tryResolveModuleFile(sm2[1], absPath, repoPath);
      if (target) {
        const hits = this.findDefinitionInFile(target, symbol, repoPath, true, depth + 1, visited);
        if (hits.length > 0) return hits;
      }
    }
    return out;
  }

  /**
   * 4-tier Go to Definition (with bidirectional definition -> references switch):
   * 1) import/require path string -> resolved file
   * 2) cross-file imported symbol (JS/TS/Vue/Python, namespace ns.method, barrel re-exports, vite alias)
   * 3) same-file definition (if cursor is already on definition, switches to findReferences)
   * 4) bounded repo fallback (source files only, current repo prioritized)
   */
  async gotoDefinition(params: {
    absPath: string;
    line: number;
    col: number;
    repoPath?: string;
    projectId?: string;
  }): Promise<DefinitionResult> {
    const realPath = assertWithinAllowedRoots(params.absPath, this.getAllowedRoots());
    const content = fs.readFileSync(realPath, 'utf8');
    const lines = content.split('\n');
    const lineIdx = Math.max(0, Math.min(lines.length - 1, params.line - 1));
    const lineText = lines[lineIdx] || '';
    const colIdx = Math.max(0, Math.min(lineText.length, params.col - 1));

    // Tier 1: Cursor inside import/require/from path string
    const strRe = /['"]([^'"]+)['"]/g;
    let sm: RegExpExecArray | null;
    while ((sm = strRe.exec(lineText)) !== null) {
      if (colIdx >= sm.index && colIdx <= sm.index + sm[0].length) {
        if (/(from|require|import)\s*\(?/.test(lineText)) {
          const resolved = this.tryResolveModuleFile(sm[1], realPath, params.repoPath);
          if (resolved) {
            const relPath = params.repoPath
              ? path.relative(params.repoPath, resolved).replace(/\\/g, '/')
              : path.basename(resolved);
            return {
              symbol: sm[1],
              mode: 'definition',
              locations: [
                {
                  absPath: resolved,
                  relPath,
                  line: 1,
                  col: 1,
                  preview: path.basename(resolved),
                  contextLines: this.readContextLinesFromFile(resolved, 1),
                },
              ],
            };
          }
        }
      }
    }

    // Extract identifier under cursor
    const isId = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
    let start = colIdx;
    let end = colIdx;
    while (start > 0 && isId(lineText[start - 1])) start--;
    while (end < lineText.length && isId(lineText[end])) end++;
    const symbol = lineText.slice(start, end);
    if (!symbol || symbol.length < 2) return { mode: 'definition', locations: [] };

    // Check namespace member access: `ns.symbol` where `import * as ns from './x'`
    const prefixBefore = lineText.slice(0, start);
    const nsCallMatch = /([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*$/.exec(prefixBefore);
    if (nsCallMatch) {
      const nsName = nsCallMatch[1];
      const nsImportRe = new RegExp(`^\\s*import\\s+\\*\\s+as\\s+${escapeRegExp(nsName)}\\s+from\\s+['"]([^'"]+)['"]`, 'm');
      const nsm = nsImportRe.exec(content);
      if (nsm) {
        const target = this.tryResolveModuleFile(nsm[1], realPath, params.repoPath);
        if (target) {
          const hits = this.findDefinitionInFile(target, symbol, params.repoPath, true);
          if (hits.length > 0) return { symbol: `${nsName}.${symbol}`, mode: 'definition', locations: hits };
          const allHits = this.findDefinitionInFile(target, symbol, params.repoPath, false);
          if (allHits.length > 0) return { symbol: `${nsName}.${symbol}`, mode: 'definition', locations: allHits };
        }
      }
    }

    // Tier 2: Cross-file imported symbol (JS/TS/Vue/Python)
    const importLineRe = /^\s*import\s+(?:type\s+)?([^'";]+?)\s+from\s+['"]([^'"]+)['"]/gm;
    let im: RegExpExecArray | null;
    while ((im = importLineRe.exec(content)) !== null) {
      const clause = im[1];
      const spec = im[2];
      const esc = escapeRegExp(symbol);
      if (new RegExp(`\\b${esc}\\b`).test(clause)) {
        const target = this.tryResolveModuleFile(spec, realPath, params.repoPath);
        if (target) {
          const aliasRe = new RegExp(`\\b([A-Za-z0-9_$]+)\\s+as\\s+${esc}\\b`);
          const aliasMatch = aliasRe.exec(clause);
          const origName = aliasMatch ? aliasMatch[1] : symbol;
          const hits = this.findDefinitionInFile(target, origName, params.repoPath, true);
          if (hits.length > 0) return { symbol, mode: 'definition', locations: hits };
          const allHits = this.findDefinitionInFile(target, origName, params.repoPath, false);
          if (allHits.length > 0) return { symbol, mode: 'definition', locations: allHits };
          const relPath = params.repoPath ? path.relative(params.repoPath, target).replace(/\\/g, '/') : path.basename(target);
          return {
            symbol,
            mode: 'definition',
            locations: [
              {
                absPath: target,
                relPath,
                line: 1,
                col: 1,
                preview: `export ${origName}`,
                contextLines: this.readContextLinesFromFile(target, 1),
              },
            ],
          };
        }
      }
    }

    const pyImportRe = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+([^\n#]+)/gm;
    let pm: RegExpExecArray | null;
    while ((pm = pyImportRe.exec(content)) !== null) {
      if (new RegExp(`\\b${escapeRegExp(symbol)}\\b`).test(pm[2])) {
        const target = this.tryResolveModuleFile(pm[1], realPath, params.repoPath);
        if (target) {
          const hits = this.findDefinitionInFile(target, symbol, params.repoPath, false);
          if (hits.length > 0) return { symbol, mode: 'definition', locations: hits };
        }
      }
    }

    // Tier 3: Same-file definition
    const sameFileHits = this.findDefinitionInFile(realPath, symbol, params.repoPath, false);
    if (sameFileHits.length > 0) {
      const isOnDefinitionLine = sameFileHits.some((h) => h.absPath === realPath && h.line === params.line);
      if (isOnDefinitionLine) {
        return this.findReferences({
          absPath: realPath,
          line: params.line,
          col: params.col,
          symbol,
          repoPath: params.repoPath,
          projectId: params.projectId,
        });
      }
      return { symbol, mode: 'definition', locations: sameFileHits };
    }

    // Tier 4: Bounded repo fallback (source files only, current repo prioritized, up to 8 candidates)
    const project = params.projectId ? this.state.getProject(params.projectId) : undefined;
    if (project) {
      const esc = escapeRegExp(symbol);
      const res = await this.searchInProject({
        project,
        query: `(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function|class|interface|type|enum|const|let|var|def)\\s+${esc}\\b`,
        regex: true,
        caseSensitive: true,
        maxMatches: 40,
      });
      const filtered = res.matches.filter(
        (m) => this.isSourceCodeFile(m.absPath) && !this.isCommentLine(m.lineText),
      );
      const normRepo = params.repoPath ? params.repoPath.replace(/[\\/]+$/, '') : '';
      filtered.sort((a, b) => {
        const aInRepo = normRepo && (a.absPath === normRepo || a.absPath.startsWith(normRepo + path.sep)) ? 0 : 1;
        const bInRepo = normRepo && (b.absPath === normRepo || b.absPath.startsWith(normRepo + path.sep)) ? 0 : 1;
        return aInRepo - bInRepo;
      });
      const locs: DefinitionLocation[] = [];
      const seen = new Set<string>();
      for (const m of filtered) {
        const key = `${m.absPath}:${m.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        locs.push({
          absPath: m.absPath,
          relPath: m.relPath,
          line: m.line,
          col: m.column,
          preview: m.lineText.trim().slice(0, 140),
          contextLines: this.readContextLinesFromFile(m.absPath, m.line),
        });
        if (locs.length >= 8) break;
      }
      if (locs.length === 1 && locs[0].absPath === realPath && locs[0].line === params.line) {
        return this.findReferences({
          absPath: realPath,
          line: params.line,
          col: params.col,
          symbol,
          repoPath: params.repoPath,
          projectId: params.projectId,
        });
      }
      return { symbol, mode: 'definition', locations: locs };
    }

    return { symbol, mode: 'definition', locations: [] };
  }

  /**
   * Find References across current file -> current repo -> other project source files (capped at 60).
   */
  async findReferences(params: {
    absPath: string;
    line: number;
    col: number;
    symbol?: string;
    repoPath?: string;
    projectId?: string;
  }): Promise<DefinitionResult> {
    const realPath = assertWithinAllowedRoots(params.absPath, this.getAllowedRoots());
    const content = fs.readFileSync(realPath, 'utf8');
    const lines = content.split('\n');
    const lineIdx = Math.max(0, Math.min(lines.length - 1, params.line - 1));
    const lineText = lines[lineIdx] || '';
    const colIdx = Math.max(0, Math.min(lineText.length, params.col - 1));

    let symbol = params.symbol?.trim() || '';
    if (!symbol) {
      const isId = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
      let start = colIdx;
      let end = colIdx;
      while (start > 0 && isId(lineText[start - 1])) start--;
      while (end < lineText.length && isId(lineText[end])) end++;
      symbol = lineText.slice(start, end);
    }
    if (!symbol || symbol.length < 2) return { symbol, mode: 'references', locations: [] };

    const locations: DefinitionLocation[] = [];
    const seen = new Set<string>();
    const defKey = `${realPath}:${params.line}`;
    const wordRe = buildSearchRegExp({ query: symbol, wholeWord: true, caseSensitive: true, regex: false });
    const relSelf = params.repoPath ? path.relative(params.repoPath, realPath).replace(/\\/g, '/') : path.basename(realPath);

    // 1. Scan current file first
    for (let i = 0; i < lines.length && locations.length < 60; i++) {
      const ln = lines[i];
      const lnNum = i + 1;
      if (lnNum === params.line || this.isCommentLine(ln)) continue;
      wordRe.lastIndex = 0;
      const m = wordRe.exec(ln);
      if (m) {
        const key = `${realPath}:${lnNum}`;
        if (!seen.has(key)) {
          seen.add(key);
          locations.push({
            absPath: realPath,
            relPath: relSelf,
            line: lnNum,
            col: m.index + 1,
            preview: ln.trim().slice(0, 140),
            contextLines: this.extractContextLines(lines, i),
          });
        }
      }
    }

    // 2. Scan project source files (current repo prioritized)
    const project = params.projectId ? this.state.getProject(params.projectId) : undefined;
    if (project && locations.length < 60) {
      const res = await this.searchInProject({
        project,
        query: symbol,
        wholeWord: true,
        caseSensitive: true,
        regex: false,
        maxMatches: 140,
      });
      const normRepo = params.repoPath ? params.repoPath.replace(/[\\/]+$/, '') : '';
      const filtered = res.matches.filter(
        (m) =>
          this.isSourceCodeFile(m.absPath) &&
          !this.isCommentLine(m.lineText) &&
          `${m.absPath}:${m.line}` !== defKey,
      );
      filtered.sort((a, b) => {
        const aSelf = a.absPath === realPath ? 0 : 1;
        const bSelf = b.absPath === realPath ? 0 : 1;
        if (aSelf !== bSelf) return aSelf - bSelf;
        const aInRepo = normRepo && (a.absPath === normRepo || a.absPath.startsWith(normRepo + path.sep)) ? 0 : 1;
        const bInRepo = normRepo && (b.absPath === normRepo || b.absPath.startsWith(normRepo + path.sep)) ? 0 : 1;
        return aInRepo - bInRepo;
      });
      for (const m of filtered) {
        const key = `${m.absPath}:${m.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        locations.push({
          absPath: m.absPath,
          relPath: m.relPath,
          line: m.line,
          col: m.column,
          preview: m.lineText.trim().slice(0, 140),
          contextLines: this.readContextLinesFromFile(m.absPath, m.line),
        });
        if (locations.length >= 60) break;
      }
    }

    return { symbol, mode: 'references', locations };
  }

  /**
   * Compare two arbitrary allowed files side-by-side in a read-only DiffResult.
   */
  compareFiles(leftAbsPath: string, rightAbsPath: string): DiffResult {
    const allowed = this.getAllowedRoots();
    const realLeft = assertWithinAllowedRoots(leftAbsPath, allowed);
    const realRight = assertWithinAllowedRoots(rightAbsPath, allowed);
    const stLeft = fs.statSync(realLeft);
    const stRight = fs.statSync(realRight);
    if (!stLeft.isFile() || !stRight.isFile()) {
      throw new Error('Both compare targets must be regular files');
    }
    const tooLarge = stLeft.size > HARD_LARGE_BYTES || stRight.size > HARD_LARGE_BYTES;
    let isBinary = false;
    let baseContent = '';
    let modifiedContent = '';
    if (!tooLarge) {
      const bufL = fs.readFileSync(realLeft);
      const bufR = fs.readFileSync(realRight);
      if (isBinaryBuffer(bufL) || isBinaryBuffer(bufR)) {
        isBinary = true;
      } else {
        baseContent = bufL.toString('utf8');
        modifiedContent = bufR.toString('utf8');
      }
    }
    const sha256 = crypto.createHash('sha256').update(modifiedContent).digest('hex');
    return {
      repoPath: path.dirname(realRight),
      relPath: `${path.basename(realLeft)} ↔ ${path.basename(realRight)}`,
      absPath: realRight,
      mode: 'branch',
      baseRef: path.basename(realLeft),
      baseContent,
      modifiedContent,
      sha256,
      mtimeMs: stRight.mtimeMs,
      language: detectLanguage(realRight),
      isBinary,
      tooLarge,
      isUntracked: false,
      isDeleted: false,
      conflicted: false,
      conflicts: [],
      hunks: [],
      editable: false,
      draft: null,
    };
  }

  /**
   * Extract lightweight symbol outline for QuickOpen @ mode (Vue, TS/JS, Python, Markdown).
   */
  listSymbols(absPath: string): SymbolItem[] {
    const realPath = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const content = fs.readFileSync(realPath, 'utf8');
    const ext = path.extname(realPath).toLowerCase();
    const lines = content.split('\n');
    const out: SymbolItem[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (ext === '.md' || ext === '.mdx') {
        const hm = /^(#{1,4})\s+(.+)$/.exec(line);
        if (hm) out.push({ name: hm[2].trim(), kind: 'section', line: i + 1, detail: `H${hm[1].length}` });
        continue;
      }
      if (ext === '.py') {
        const pm = /^\s*(async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
        if (pm) out.push({ name: pm[3], kind: pm[2] === 'class' ? 'class' : 'function', line: i + 1 });
        continue;
      }
      const m1 = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
      if (m1) {
        out.push({ name: m1[2], kind: m1[1] as SymbolItem['kind'], line: i + 1 });
        continue;
      }
      const m2 = /^\s*(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/.exec(line);
      if (m2) {
        out.push({ name: m2[1], kind: 'function', line: i + 1, detail: 'arrow' });
        continue;
      }
      const m3 = /^\s*export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line);
      if (m3) {
        out.push({ name: m3[1], kind: 'const', line: i + 1 });
        continue;
      }
      if (ext === '.vue') {
        const vm = /^\s*<script\b([^>]*)>/.exec(line);
        if (vm) out.push({ name: `<script ${vm[1].trim()}>`.trim(), kind: 'section', line: i + 1 });
      }
      if (out.length >= 200) break;
    }
    return out;
  }

  /**
   * Lightweight cross-file workspace symbol scan (exports, functions, classes, interfaces, components).
   * Capped at 200 items, skips ignored directories and large files.
   */
  listWorkspaceSymbols(project: ProjectTabConfig, query = '', limit = 200): WorkspaceSymbolItem[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const q = query.trim().toLowerCase();
    const { repos, nonGitRoots } = discoverReposInProject(project);
    const rootsToScan: Array<{ base: string; dir: string; repoName?: string; repoColor?: string }> = [
      ...repos.map((r) => ({ base: r.path, dir: r.path, repoName: r.name, repoColor: r.color })),
      ...nonGitRoots.map((d) => ({ base: d, dir: d, repoName: path.basename(d) })),
    ];
    const codeExts = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.py', '.md']);
    const results: WorkspaceSymbolItem[] = [];
    const visited = new Set<string>();
    const MAX_FILES = 600;
    const MAX_FILE_BYTES = 512 * 1024;
    let scannedFiles = 0;

    const walk = (base: string, curDir: string, repoName?: string, repoColor?: string) => {
      if (results.length >= safeLimit || scannedFiles >= MAX_FILES) return;
      let realCur: string;
      try {
        realCur = fs.realpathSync(curDir);
        if (visited.has(realCur)) return;
        visited.add(realCur);
      } catch {
        return;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(realCur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= safeLimit || scannedFiles >= MAX_FILES) break;
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        const full = path.join(realCur, entry.name);
        if (entry.isDirectory()) {
          if (HEAVY_IGNORE_DIRS.has(entry.name)) continue;
          walk(base, full, repoName, repoColor);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!codeExts.has(ext)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size > MAX_FILE_BYTES) continue;
          } catch {
            continue;
          }
          scannedFiles++;
          const relPath = path.relative(base, full).replace(/\\/g, '/');
          let syms: SymbolItem[] = [];
          try {
            syms = this.listSymbols(full);
          } catch {
            continue;
          }
          for (const s of syms) {
            if (q && !s.name.toLowerCase().includes(q) && !relPath.toLowerCase().includes(q)) {
              continue;
            }
            results.push({
              ...s,
              absPath: full,
              relPath,
              repoName,
              repoColor,
            });
            if (results.length >= safeLimit) break;
          }
        }
      }
    };

    for (const r of rootsToScan) {
      if (results.length >= safeLimit || scannedFiles >= MAX_FILES) break;
      walk(r.base, r.dir, r.repoName, r.repoColor);
    }

    return results;
  }

  /**
   * Compute per-line Git gutter markers (add/mod/del) via git diff --unified=0.
   */
  async getGitGutter(repoPath: string, absPath: string): Promise<GitGutterChange[]> {
    const realRepo = assertWithinAllowedRoots(repoPath, this.getAllowedRoots());
    const realFile = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const relPath = path.relative(realRepo, realFile).replace(/\\/g, '/');
    const res = await execGit({
      cwd: realRepo,
      args: ['diff', '--unified=0', '--no-color', '--', relPath],
    });
    if (res.code !== 0 || !res.stdout) return [];
    const changes: GitGutterChange[] = [];
    const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(res.stdout)) !== null) {
      const oldCount = m[2] !== undefined ? Number(m[2]) : 1;
      const newStart = Number(m[3]);
      const newCount = m[4] !== undefined ? Number(m[4]) : 1;
      if (newCount === 0 && oldCount > 0) {
        changes.push({ kind: 'del', startLine: Math.max(1, newStart), endLine: Math.max(1, newStart) });
      } else if (oldCount === 0 && newCount > 0) {
        changes.push({ kind: 'add', startLine: newStart, endLine: newStart + newCount - 1 });
      } else if (newCount > 0) {
        changes.push({ kind: 'mod', startLine: newStart, endLine: newStart + newCount - 1 });
      }
      if (changes.length >= 500) break;
    }
    return changes;
  }

  /**
   * Copy a file or directory recursively.
   * When target already exists (or destDir === parentDir), automatically picks "<stem> copy.<ext>" (or "copy 2", ...).
   * Prevents copying a directory into itself or its own descendant.
   */
  copyEntry(srcAbsPath: string, destDirPath: string): { absPath: string } {
    const allowed = this.getAllowedRoots();
    const realSrc = assertWithinAllowedRoots(srcAbsPath, allowed);
    const realDestDir = assertWithinAllowedRoots(destDirPath, allowed);
    const stat = fs.statSync(realSrc);
    if (!fs.statSync(realDestDir).isDirectory()) {
      throw new Error(`Destination is not a directory: ${destDirPath}`);
    }
    if (stat.isDirectory()) {
      if (realDestDir === realSrc || realDestDir.startsWith(realSrc + path.sep)) {
        throw new Error('Cannot copy a folder into itself or its subdirectory.');
      }
    }

    const baseName = path.basename(realSrc);
    const isDotFile = baseName.startsWith('.') && baseName.indexOf('.', 1) === -1;
    const ext = stat.isDirectory() || isDotFile ? '' : path.extname(baseName);
    const stem = ext ? baseName.slice(0, -ext.length) : baseName;

    let candidate = path.join(realDestDir, baseName);
    let idx = 1;
    while (fs.existsSync(candidate)) {
      const suffix = idx === 1 ? ' copy' : ` copy ${idx}`;
      candidate = path.join(realDestDir, `${stem}${suffix}${ext}`);
      idx++;
      if (idx > 999) throw new Error('Too many duplicate copies');
    }

    const safeDest = assertWithinAllowedRoots(candidate, allowed);
    fs.cpSync(realSrc, safeDest, { recursive: true, errorOnExist: true });
    return { absPath: safeDest };
  }

  /**
   * Reveal a file or folder in the native OS file manager (Finder / Explorer / xdg-open).
   * Strictly validated against allowed project roots and invoked via argv array (zero shell interpolation).
   */
  async revealInOs(absPath: string): Promise<{ ok: boolean; error?: string }> {
    const realTarget = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const platform = process.platform;
    if (platform === 'darwin') {
      const res = await execSafeBinary('open', ['-R', realTarget], path.dirname(realTarget), 10_000);
      return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || 'open -R failed' };
    }
    if (platform === 'win32') {
      const res = await execSafeBinary('explorer.exe', [`/select,${realTarget}`], path.dirname(realTarget), 10_000);
      return { ok: res.code === 0 || res.code === 1 };
    }
    const parent = fs.statSync(realTarget).isDirectory() ? realTarget : path.dirname(realTarget);
    const res = await execSafeBinary('xdg-open', [parent], parent, 10_000);
    return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || 'xdg-open failed' };
  }

  /**
   * Replace a single match at (line, column) inside a file within allowed project roots.
   */
  replaceSingleInFile(params: {
    absPath: string;
    line: number;
    column: number;
    matchLength: number;
    replacement: string;
    preserveCase?: boolean;
    query?: string;
    regex?: boolean;
    caseSensitive?: boolean;
  }): { ok: boolean; updated: boolean; replacedLength?: number; lineDelta?: number; error?: string } {
    const real = assertWithinAllowedRoots(params.absPath, this.getAllowedRoots());
    this.assertNotProtected(real);
    const src = fs.readFileSync(real, 'utf8');
    const lines = src.split('\n');
    const idx = params.line - 1;
    if (idx < 0 || idx >= lines.length) {
      return { ok: false, updated: false, error: 'Target line out of range' };
    }
    const rawLine = lines[idx];
    const hasCr = rawLine.endsWith('\r');
    const lineText = hasCr ? rawLine.slice(0, -1) : rawLine;
    const start = Math.max(0, params.column - 1);
    const end = Math.min(lineText.length, start + Math.max(0, params.matchLength));
    const matched = lineText.slice(start, end);
    let rawRep = params.replacement;
    if (params.regex && params.query) {
      assertSafeRegex(params.query);
      const re = new RegExp(params.query, params.caseSensitive ? '' : 'i');
      rawRep = matched.replace(re, params.replacement);
    }
    const rep = params.preserveCase ? applyPreserveCase(matched, rawRep) : rawRep;
    const lineDelta = rep.split('\n').length - 1;
    lines[idx] = lineText.slice(0, start) + rep + lineText.slice(end) + (hasCr ? '\r' : '');
    const next = lines.join('\n');
    if (next === src) return { ok: true, updated: false, replacedLength: rep.length, lineDelta: 0 };
    writeFileAtomic(real, next);
    this.state.clearDraft(real);
    return { ok: true, updated: true, replacedLength: rep.length, lineDelta };
  }

  /**
   * Scan project roots and 1-level subdirectories for runnable package.json scripts and Makefile targets.
   */
  listProjectScripts(project: ProjectTabConfig): Array<{
    name: string;
    command: string;
    cwd: string;
    source: 'package.json' | 'Makefile';
    repoName?: string;
  }> {
    const results: Array<{
      name: string;
      command: string;
      cwd: string;
      source: 'package.json' | 'Makefile';
      repoName?: string;
    }> = [];
    const visitedDirs = new Set<string>();

    const scanDir = (dir: string, repoName?: string) => {
      let realDir: string;
      try {
        realDir = fs.realpathSync(dir);
      } catch {
        return;
      }
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      const pkgPath = path.join(realDir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
          if (pkg?.scripts && typeof pkg.scripts === 'object') {
            const runner = fs.existsSync(path.join(realDir, 'pnpm-lock.yaml'))
              ? 'pnpm run'
              : fs.existsSync(path.join(realDir, 'yarn.lock'))
                ? 'yarn'
                : fs.existsSync(path.join(realDir, 'bun.lockb')) || fs.existsSync(path.join(realDir, 'bun.lock'))
                  ? 'bun run'
                  : 'npm run';
            for (const [name, cmdVal] of Object.entries(pkg.scripts)) {
              if (!name || typeof cmdVal !== 'string') continue;
              results.push({
                name,
                command: `${runner} ${name}`,
                cwd: realDir,
                source: 'package.json',
                repoName,
              });
            }
          }
        } catch {
          // ignore malformed package.json
        }
      }

      for (const mkName of ['Makefile', 'makefile']) {
        const mkPath = path.join(realDir, mkName);
        if (!fs.existsSync(mkPath)) continue;
        try {
          const text = fs.readFileSync(mkPath, 'utf8');
          const seenTargets = new Set<string>();
          for (const line of text.split(/\r?\n/)) {
            const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)/.exec(line);
            if (!m) continue;
            const target = m[1];
            if (target.startsWith('.') || seenTargets.has(target)) continue;
            seenTargets.add(target);
            results.push({
              name: target,
              command: `make ${target}`,
              cwd: realDir,
              source: 'Makefile',
              repoName,
            });
            if (seenTargets.size >= 40) break;
          }
        } catch {
          // ignore
        }
        break;
      }
    };

    const multiRoot = project.roots.length > 1;
    for (const root of project.roots) {
      if (!root || !fs.existsSync(root)) continue;
      const rootLabel = multiRoot ? path.basename(root) : undefined;
      scanDir(root, rootLabel);
      try {
        const entries = fs.readdirSync(root, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') {
            continue;
          }
          const sub = path.join(root, entry.name);
          if (fs.existsSync(path.join(sub, 'package.json')) || fs.existsSync(path.join(sub, 'Makefile'))) {
            scanDir(sub, entry.name);
          }
        }
      } catch {
        // ignore
      }
    }
    return results.slice(0, 120);
  }

  /**
   * Read raw binary file bytes (capped at 10 MB) as base64 for universal client-side previewing
   * (PDF, audio, video, fonts, ZIP/DOCX/XLSX/PPTX, hex viewer).
   */
  readBinaryFile(absPath: string, maxBytes = 10 * 1024 * 1024): BinaryFileReadResult {
    const realPath = assertWithinAllowedRoots(absPath, this.getAllowedRoots());
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error(`Not a file: ${absPath}`);
    const cap = Math.max(1024, Math.min(10 * 1024 * 1024, Math.floor(maxBytes)));
    const readLen = Math.min(stat.size, cap);
    const buf = Buffer.alloc(readLen);
    if (readLen > 0) {
      const fd = fs.openSync(realPath, 'r');
      try {
        fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
    const ext = path.extname(realPath).toLowerCase();
    const MIME_MAP: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.flac': 'audio/flac',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.ttf': 'font/ttf',
      '.otf': 'font/otf',
      '.zip': 'application/zip',
      '.jar': 'application/java-archive',
      '.epub': 'application/epub+zip',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };
    return {
      absPath: realPath,
      name: path.basename(realPath),
      size: readLen,
      totalSize: stat.size,
      mime: MIME_MAP[ext] || 'application/octet-stream',
      base64: buf.toString('base64'),
      truncated: stat.size > cap,
    };
  }
}
