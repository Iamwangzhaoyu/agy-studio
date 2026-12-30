import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  DefinitionLocation,
  EditorDiagnostic,
  LspApplyActionResult,
  LspCallHierarchyEntry,
  LspCallHierarchyResult,
  LspCodeActionItem,
  LspCodeActionsResult,
  LspCompleteResult,
  LspCompletionItem,
  LspHoverResult,
  LspInstallResult,
  LspLangGroup,
  LspRenameFileChange,
  LspRenameResult,
  LspServerStatusInfo,
  LspSignatureHelpResult,
  LspSignatureInfo,
  LspStatusResult,
  LspSyncResult,
} from '@shared/types';
import { assertWithinAllowedRoots } from './security';
import type { StateStore } from './state';

const MAX_FILE_SIZE_BYTES = 1024 * 1024; // 1 MB hard guard
const DEFAULT_MAX_PROCESSES = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000; // 60 seconds
const CRASH_WINDOW_MS = 60 * 1000;
const CRASH_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_DIAGS_PER_FILE = 50;
const MAX_REFERENCES = 200;
const MAX_COMPLETIONS = 50;

export interface LspServerCandidate {
  bin: string;
  args: string[];
  name: string;
  initOptions?: Record<string, unknown>;
}

export interface LspInstallerSpec {
  bin: string;
  args: string[];
  commandDisplay: string;
}

export interface LspEngineOptions {
  maxProcesses?: number;
  idleTimeoutMs?: number;
  customServerResolvers?: Partial<Record<LspLangGroup, (workspaceRoot: string) => LspServerCandidate | null>>;
  customInstaller?: (
    langGroup: LspLangGroup,
    spec: LspInstallerSpec,
  ) => Promise<{ ok: boolean; output?: string; error?: string }>;
}

interface LspPosition {
  line: number;
  character: number;
}

interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

interface LspLocation {
  uri: string;
  range: LspRange;
}

interface LspLocationLink {
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange?: LspRange;
}

interface LspTextEdit {
  range: LspRange;
  newText: string;
}

interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<{
    textDocument?: { uri: string };
    edits?: LspTextEdit[];
  }>;
}

interface LspRawDiagnostic {
  range?: LspRange;
  severity?: number;
  message?: string;
  source?: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const LANG_META: Record<
  LspLangGroup,
  { label: string; bins: Array<{ name: string; args: string[] }>; installHint: string }
> = {
  ts: {
    label: 'TypeScript / JS',
    bins: [
      { name: 'vtsls', args: ['--stdio'] },
      { name: 'typescript-language-server', args: ['--stdio'] },
    ],
    installHint: 'npm i -g @vtsls/language-server typescript',
  },
  vue: {
    label: 'Vue SFC',
    bins: [{ name: 'vue-language-server', args: ['--stdio'] }],
    installHint: 'npm i -g @vue/language-server typescript',
  },
  python: {
    label: 'Python',
    bins: [
      { name: 'basedpyright-langserver', args: ['--stdio'] },
      { name: 'pyright-langserver', args: ['--stdio'] },
    ],
    installHint: 'pip install basedpyright',
  },
};

const EXT_TO_GROUP: Record<string, LspLangGroup> = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.js': 'ts',
  '.jsx': 'ts',
  '.mjs': 'ts',
  '.cjs': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.vue': 'vue',
  '.py': 'python',
  '.pyi': 'python',
};

const EXT_TO_LANG_ID: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.vue': 'vue',
  '.py': 'python',
  '.pyi': 'python',
};

export function getLangGroupForPath(absPath: string): LspLangGroup | null {
  const ext = path.extname(absPath).toLowerCase();
  return EXT_TO_GROUP[ext] ?? null;
}

export function getLanguageIdForPath(absPath: string): string {
  const ext = path.extname(absPath).toLowerCase();
  return EXT_TO_LANG_ID[ext] ?? 'plaintext';
}

export function toLspPos(line1: number, col1: number): LspPosition {
  return {
    line: Math.max(0, Math.floor(line1) - 1),
    character: Math.max(0, Math.floor(col1) - 1),
  };
}

export function fromLspPos(pos?: LspPosition): { line: number; col: number } {
  return {
    line: Math.max(1, (pos?.line ?? 0) + 1),
    col: Math.max(1, (pos?.character ?? 0) + 1),
  };
}

export function absPathToUri(absPath: string): string {
  return pathToFileURL(path.resolve(absPath)).toString();
}

export function uriToAbsPath(uri: string): string | null {
  if (!uri) return null;
  if (uri.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(uri));
    } catch {
      return null;
    }
  }
  return path.resolve(uri);
}

/**
 * Encode a JSON-RPC 2.0 message with strict UTF-8 byte-length Content-Length header.
 */
export function encodeLspMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

/**
 * Parse zero or more complete LSP JSON-RPC frames from a raw Buffer.
 * Strictly slices by byte length (Content-Length) to safely handle partial packets,
 * coalesced frames, and multi-byte UTF-8 characters (e.g. CJK).
 */
export function parseLspFrames(buffer: Buffer): { messages: JsonRpcMessage[]; rest: Buffer } {
  const messages: JsonRpcMessage[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf('\r\n\r\n', offset, 'ascii');
    if (headerEnd === -1) break;

    const headerStr = buffer.subarray(offset, headerEnd).toString('ascii');
    const match = headerStr.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      // Malformed frame header; advance past delimiter to recover
      offset = headerEnd + 4;
      continue;
    }

    const contentLength = Number.parseInt(match[1], 10);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      offset = headerEnd + 4;
      continue;
    }

    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + contentLength;
    if (bodyEnd > buffer.length) {
      // Incomplete body: wait for next chunk
      break;
    }

    const bodyText = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
    offset = bodyEnd;
    try {
      const parsed = JSON.parse(bodyText) as JsonRpcMessage;
      if (parsed && typeof parsed === 'object') {
        messages.push(parsed);
      }
    } catch {
      // ignore malformed JSON body
    }
  }

  return {
    messages,
    rest: offset === 0 ? buffer : Buffer.from(buffer.subarray(offset)),
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getNpmGlobalPrefix(): string | null {
  try {
    const npmrc = path.join(os.homedir(), '.npmrc');
    if (!fs.existsSync(npmrc)) return null;
    const raw = fs.readFileSync(npmrc, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      const m = /^prefix\s*=\s*(.+)$/i.exec(trimmed);
      if (m) {
        let p = m[1].trim().replace(/^["']|["']$/g, '');
        if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
        if (p) return path.resolve(p);
      }
    }
  } catch {
    // ignore malformed .npmrc
  }
  return null;
}

function getMacPythonUserBins(home: string): string[] {
  if (process.platform !== 'darwin') return [];
  const base = path.join(home, 'Library', 'Python');
  try {
    if (!fs.existsSync(base)) return [];
    return fs
      .readdirSync(base)
      .sort()
      .reverse()
      .map((ver) => path.join(base, ver, 'bin'));
  } catch {
    return [];
  }
}

function getSearchPathDirs(): string[] {
  const home = os.homedir();
  const envDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const npmPrefix = getNpmGlobalPrefix();
  const extraDirs = [
    ...(npmPrefix ? [path.join(npmPrefix, 'bin')] : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    ...getMacPythonUserBins(home),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of [...envDirs, ...extraDirs]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out;
}

function resolveBinary(binName: string, repoRoot?: string): string | null {
  const names = process.platform === 'win32' ? [`${binName}.cmd`, `${binName}.exe`, binName] : [binName];

  // 1. Check <repoRoot>/node_modules/.bin walking up at most 2 parent dirs (monorepo root)
  if (repoRoot) {
    let cur = path.resolve(repoRoot);
    for (let depth = 0; depth <= 2; depth++) {
      for (const n of names) {
        const candidate = path.join(cur, 'node_modules', '.bin', n);
        if (isExecutableFile(candidate)) return candidate;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  // 2. Check PATH + common macOS/Linux user bin dirs
  for (const dir of getSearchPathDirs()) {
    for (const n of names) {
      const candidate = path.join(dir, n);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function resolveTypeScriptSdk(repoRoot?: string): string | undefined {
  if (repoRoot) {
    let cur = path.resolve(repoRoot);
    for (let depth = 0; depth <= 2; depth++) {
      const candidate = path.join(cur, 'node_modules', 'typescript', 'lib');
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const home = os.homedir();
  const npmPrefix = getNpmGlobalPrefix();
  const globalCandidates = [
    ...(npmPrefix ? [path.join(npmPrefix, 'lib', 'node_modules', 'typescript', 'lib')] : []),
    '/opt/homebrew/lib/node_modules/typescript/lib',
    '/usr/local/lib/node_modules/typescript/lib',
    path.join(home, '.npm-global', 'lib', 'node_modules', 'typescript', 'lib'),
  ];
  for (const c of globalCandidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

/**
 * Detect project-local Python virtual environment interpreter (.venv / venv / VIRTUAL_ENV / CONDA_PREFIX)
 * so pyright / basedpyright resolves virtualenv packages without false reportMissingImports errors.
 */
export function detectPythonInterpreter(workspaceRoot?: string): string | null {
  const candidates: string[] = [];
  if (workspaceRoot) {
    const root = path.resolve(workspaceRoot);
    candidates.push(
      path.join(root, '.venv', 'bin', 'python'),
      path.join(root, '.venv', 'bin', 'python3'),
      path.join(root, 'venv', 'bin', 'python'),
      path.join(root, 'venv', 'bin', 'python3'),
      path.join(root, '.venv', 'Scripts', 'python.exe'),
      path.join(root, 'venv', 'Scripts', 'python.exe'),
    );
  }
  const virtualEnv = process.env.VIRTUAL_ENV?.trim();
  if (virtualEnv) {
    candidates.push(
      path.join(virtualEnv, 'bin', 'python'),
      path.join(virtualEnv, 'Scripts', 'python.exe'),
    );
  }
  const condaPrefix = process.env.CONDA_PREFIX?.trim();
  if (condaPrefix) {
    candidates.push(
      path.join(condaPrefix, 'bin', 'python'),
      path.join(condaPrefix, 'python.exe'),
    );
  }
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function readContextLines(absPath: string, line1: number): {
  preview: string;
  contextLines: Array<{ line: number; text: string }>;
} {
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const idx = Math.max(0, Math.min(lines.length - 1, line1 - 1));
    const start = Math.max(0, idx - 2);
    const end = Math.min(lines.length - 1, idx + 2);
    const contextLines: Array<{ line: number; text: string }> = [];
    for (let i = start; i <= end; i++) {
      contextLines.push({ line: i + 1, text: (lines[i] ?? '').slice(0, 180) });
    }
    return {
      preview: (lines[idx] ?? '').trim().slice(0, 140),
      contextLines,
    };
  } catch {
    return { preview: '', contextLines: [] };
  }
}

function lspCompletionKindToString(kind?: number): string {
  switch (kind) {
    case 2:
    case 3:
      return 'function';
    case 4:
      return 'constructor';
    case 5:
    case 10:
      return 'property';
    case 6:
      return 'variable';
    case 7:
      return 'class';
    case 8:
      return 'interface';
    case 9:
      return 'namespace';
    case 12:
    case 13:
    case 20:
    case 21:
      return 'constant';
    case 14:
      return 'keyword';
    case 15:
      return 'snippet';
    case 22:
    case 25:
      return 'type';
    default:
      return 'text';
  }
}

function formatHoverContents(contents: unknown): string {
  if (!contents) return '';
  if (typeof contents === 'string') return contents.trim();
  if (Array.isArray(contents)) {
    return contents
      .map((item) => formatHoverContents(item))
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }
  if (typeof contents === 'object') {
    const obj = contents as { kind?: string; value?: string; language?: string };
    if (typeof obj.value === 'string') {
      if (obj.language && !obj.value.startsWith('```')) {
        return `\`\`\`${obj.language}\n${obj.value}\n\`\`\``;
      }
      return obj.value.trim();
    }
  }
  return '';
}

function hasNodeModulesSegment(absPath: string): boolean {
  const parts = path.resolve(absPath).split(path.sep);
  return parts.includes('node_modules');
}

class LspProcessClient {
  readonly key: string;
  readonly langGroup: LspLangGroup;
  readonly workspaceRoot: string;
  readonly binaryPath: string;
  readonly binaryName: string;
  lastUsedAt: number = Date.now();
  initialized = false;
  disposed = false;
  private shuttingDown = false;

  private proc: ChildProcessWithoutNullStreams;
  private readBuf: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private openDocs = new Map<string, { version: number; text: string }>();
  private diagnosticsByUri = new Map<string, EditorDiagnostic[]>();
  private initPromise: Promise<void> | null = null;
  private onUnexpectedExit: () => void;

  constructor(params: {
    key: string;
    langGroup: LspLangGroup;
    workspaceRoot: string;
    candidate: LspServerCandidate;
    onUnexpectedExit: () => void;
  }) {
    this.key = params.key;
    this.langGroup = params.langGroup;
    this.workspaceRoot = params.workspaceRoot;
    this.binaryPath = params.candidate.bin;
    this.binaryName = params.candidate.name;
    this.onUnexpectedExit = params.onUnexpectedExit;

    // Strictly spawn without shell: true to prevent command injection
    this.proc = spawn(params.candidate.bin, params.candidate.args, {
      cwd: params.workspaceRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.handleStdout(chunk);
    });
    this.proc.stderr.on('data', () => {
      // Drain stderr silently so child process never blocks on full pipe buffer
    });
    this.proc.on('error', () => {
      this.rejectAllPending(new Error(`LSP process error (${this.binaryName})`));
      if (!this.disposed) {
        this.disposed = true;
        this.onUnexpectedExit();
      }
    });
    this.proc.on('exit', () => {
      this.rejectAllPending(new Error(`LSP process exited (${this.binaryName})`));
      if (!this.disposed) {
        this.disposed = true;
        this.onUnexpectedExit();
      }
    });
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private writeMessage(payload: unknown): void {
    if (this.disposed || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(encodeLspMessage(payload));
    } catch {
      // ignore broken pipe
    }
  }

  private handleStdout(chunk: Buffer): void {
    this.readBuf = this.readBuf.length === 0 ? chunk : Buffer.concat([this.readBuf, chunk]);
    const { messages, rest } = parseLspFrames(this.readBuf);
    this.readBuf = rest;
    for (const msg of messages) {
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Response to our outgoing request
    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const idNum = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const entry = this.pending.get(idNum);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(idNum);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `LSP error ${msg.error.code}`));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // Server-initiated notification
    if (msg.method && (msg.id === undefined || msg.id === null)) {
      if (msg.method === 'textDocument/publishDiagnostics' && msg.params && typeof msg.params === 'object') {
        const p = msg.params as { uri?: string; diagnostics?: LspRawDiagnostic[] };
        if (typeof p.uri === 'string' && Array.isArray(p.diagnostics)) {
          const list: EditorDiagnostic[] = [];
          for (const d of p.diagnostics.slice(0, MAX_DIAGS_PER_FILE)) {
            if (!d || typeof d.message !== 'string') continue;
            // LSP severity: 1=Error, 2=Warning, 3=Info, 4=Hint (skip hints to keep ErrorLens clean)
            if (d.severity === 4) continue;
            const start = fromLspPos(d.range?.start);
            const end = fromLspPos(d.range?.end ?? d.range?.start);
            list.push({
              line: start.line,
              col: start.col,
              endLine: end.line,
              endCol: end.col,
              severity: d.severity === 1 ? 'error' : 'warning',
              message: d.message.split(/\r?\n/)[0].slice(0, 180),
              source: d.source || `lsp:${this.langGroup}`,
            });
          }
          this.diagnosticsByUri.set(p.uri, list);
        }
      }
      return;
    }

    // Server-initiated request -> return compliant configuration/null response so server never stalls
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      if (msg.method === 'workspace/configuration') {
        const items = (msg.params as { items?: Array<{ section?: string }> } | undefined)?.items;
        const pyPath = this.langGroup === 'python' ? detectPythonInterpreter(this.workspaceRoot) : null;
        const result = Array.isArray(items)
          ? items.map((item) => {
              if (this.langGroup === 'python') {
                const sec = item?.section || '';
                if (sec === 'python.analysis') {
                  return { autoSearchPaths: true, useLibraryCodeForTypes: true };
                }
                if (!sec || sec === 'python') {
                  return {
                    ...(pyPath ? { pythonPath: pyPath } : {}),
                    analysis: { autoSearchPaths: true, useLibraryCodeForTypes: true },
                  };
                }
              }
              return {};
            })
          : [];
        this.writeMessage({ jsonrpc: '2.0', id: msg.id, result });
      } else {
        this.writeMessage({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    }
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 2500): Promise<T> {
    this.touch();
    if (this.disposed) {
      return Promise.reject(new Error('LSP client disposed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request timeout (${method}, ${timeoutMs}ms)`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.writeMessage({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.touch();
    if (this.disposed) return;
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  ensureInitialized(initOptions?: Record<string, unknown>): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initPromise) return this.initPromise;
    const rootUri = absPathToUri(this.workspaceRoot);
    this.initPromise = this.request(
      'initialize',
      {
        processId: process.pid,
        rootUri,
        rootPath: this.workspaceRoot,
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.workspaceRoot) }],
        initializationOptions: initOptions ?? {},
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true },
            definition: { linkSupport: true },
            implementation: { linkSupport: true },
            typeDefinition: { linkSupport: true },
            references: {},
            callHierarchy: {},
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: {
                  valueSet: [
                    'quickfix',
                    'refactor',
                    'refactor.extract',
                    'refactor.inline',
                    'refactor.rewrite',
                    'source',
                    'source.organizeImports',
                    'source.fixAll',
                  ],
                },
              },
              isPreferredSupport: true,
              resolveSupport: { properties: ['edit'] },
            },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            signatureHelp: {
              signatureInformation: {
                documentationFormat: ['markdown', 'plaintext'],
                parameterInformation: { labelOffsetSupport: true },
              },
            },
            completion: { completionItem: { snippetSupport: false } },
            rename: { prepareSupport: false },
            publishDiagnostics: {},
          },
          workspace: {
            workspaceFolders: true,
            configuration: true,
          },
        },
      },
      4000,
    )
      .then(() => {
        this.initialized = true;
        this.notify('initialized', {});
      })
      .catch((err) => {
        this.initPromise = null;
        throw err;
      });
    return this.initPromise;
  }

  ensureDocOpen(absPath: string, text?: string): string {
    const uri = absPathToUri(absPath);
    if (!this.openDocs.has(uri)) {
      const content = typeof text === 'string' ? text : fs.readFileSync(absPath, 'utf8');
      this.openDocs.set(uri, { version: 1, text: content });
      this.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: getLanguageIdForPath(absPath),
          version: 1,
          text: content,
        },
      });
    }
    return uri;
  }

  syncDoc(action: 'open' | 'change' | 'save' | 'close' | 'diagnostics', absPath: string, text?: string, version?: number): EditorDiagnostic[] {
    const uri = absPathToUri(absPath);
    if (action === 'close') {
      if (this.openDocs.has(uri)) {
        this.openDocs.delete(uri);
        this.notify('textDocument/didClose', { textDocument: { uri } });
      }
      this.diagnosticsByUri.delete(uri);
      return [];
    }

    if (action === 'diagnostics') {
      return this.diagnosticsByUri.get(uri) ?? [];
    }

    if (action === 'open') {
      const content = typeof text === 'string' ? text : fs.readFileSync(absPath, 'utf8');
      const prev = this.openDocs.get(uri);
      if (!prev) {
        const ver = version ?? 1;
        this.openDocs.set(uri, { version: ver, text: content });
        this.notify('textDocument/didOpen', {
          textDocument: { uri, languageId: getLanguageIdForPath(absPath), version: ver, text: content },
        });
      } else if (prev.text !== content) {
        const ver = version ?? prev.version + 1;
        this.openDocs.set(uri, { version: ver, text: content });
        this.notify('textDocument/didChange', {
          textDocument: { uri, version: ver },
          contentChanges: [{ text: content }],
        });
      }
      return this.diagnosticsByUri.get(uri) ?? [];
    }

    if (action === 'change') {
      const content = typeof text === 'string' ? text : fs.readFileSync(absPath, 'utf8');
      const prev = this.openDocs.get(uri);
      if (!prev) {
        const ver = version ?? 1;
        this.openDocs.set(uri, { version: ver, text: content });
        this.notify('textDocument/didOpen', {
          textDocument: { uri, languageId: getLanguageIdForPath(absPath), version: ver, text: content },
        });
      } else {
        const ver = version ?? prev.version + 1;
        this.openDocs.set(uri, { version: ver, text: content });
        this.notify('textDocument/didChange', {
          textDocument: { uri, version: ver },
          contentChanges: [{ text: content }],
        });
      }
      return this.diagnosticsByUri.get(uri) ?? [];
    }

    // save
    if (!this.openDocs.has(uri)) {
      this.ensureDocOpen(absPath, text);
    } else if (typeof text === 'string') {
      const prev = this.openDocs.get(uri)!;
      if (prev.text !== text) {
        const ver = version ?? prev.version + 1;
        this.openDocs.set(uri, { version: ver, text });
        this.notify('textDocument/didChange', {
          textDocument: { uri, version: ver },
          contentChanges: [{ text }],
        });
      }
    }
    this.notify('textDocument/didSave', {
      textDocument: { uri },
      ...(typeof text === 'string' ? { text } : {}),
    });
    return this.diagnosticsByUri.get(uri) ?? [];
  }

  getDiagnostics(absPath: string): EditorDiagnostic[] {
    return this.diagnosticsByUri.get(absPathToUri(absPath)) ?? [];
  }

  async shutdown(): Promise<void> {
    if (this.disposed || this.shuttingDown) return;
    this.shuttingDown = true;
    try {
      await Promise.race([
        this.request('shutdown', null, 800).catch(() => {}),
        new Promise((r) => setTimeout(r, 850)),
      ]);
      this.writeMessage({ jsonrpc: '2.0', method: 'exit', params: null });
    } catch {
      // ignore
    }
    this.disposed = true;
    this.rejectAllPending(new Error('LSP client shut down'));
    const child = this.proc;
    if (child.killed || child.exitCode !== null) return;
    const killTimer = setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }, 1000);
    child.once('exit', () => clearTimeout(killTimer));
    if (typeof killTimer.unref === 'function') killTimer.unref();
  }

  forceKillSync(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAllPending(new Error('LSP client disposed'));
    try {
      this.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

export class LspEngine {
  private clients = new Map<string, LspProcessClient>();
  private crashTimestamps = new Map<string, number[]>();
  private cooldownUntil = new Map<string, number>();
  private maxProcesses: number;
  private idleTimeoutMs: number;
  private customResolvers: Partial<Record<LspLangGroup, (workspaceRoot: string) => LspServerCandidate | null>>;
  private customInstaller?: LspEngineOptions['customInstaller'];
  private installingGroups = new Set<LspLangGroup>();
  private cachedCodeActions = new Map<string, { raw: Record<string, unknown>; absPath: string; root: string; createdAt: number }>();
  private sweepTimer: ReturnType<typeof setInterval>;

  constructor(
    private state: StateStore,
    options: LspEngineOptions = {},
  ) {
    this.maxProcesses = options.maxProcesses ?? DEFAULT_MAX_PROCESSES;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.customResolvers = options.customServerResolvers ?? {};
    this.customInstaller = options.customInstaller;

    this.sweepTimer = setInterval(() => {
      this.sweepIdleClients();
    }, IDLE_SWEEP_INTERVAL_MS);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  isEnabled(): boolean {
    return this.state.getState().settings.lspEnabled !== false;
  }

  getActiveCount(): number {
    return this.clients.size;
  }

  private sweepIdleClients(): void {
    const now = Date.now();
    for (const [key, client] of this.clients.entries()) {
      if (now - client.lastUsedAt > this.idleTimeoutMs) {
        this.clients.delete(key);
        void client.shutdown();
      }
    }
  }

  private resolveServerCandidate(langGroup: LspLangGroup, workspaceRoot?: string): LspServerCandidate | null {
    const custom = this.customResolvers[langGroup];
    if (custom) {
      return custom(workspaceRoot || process.cwd());
    }
    const meta = LANG_META[langGroup];
    for (const b of meta.bins) {
      const bin = resolveBinary(b.name, workspaceRoot);
      if (bin) {
        const initOptions =
          langGroup === 'vue'
            ? (() => {
                const tsdk = resolveTypeScriptSdk(workspaceRoot);
                return tsdk ? { typescript: { tsdk } } : undefined;
              })()
            : undefined;
        return { bin, args: b.args, name: b.name, initOptions };
      }
    }
    return null;
  }

  detectAvailableServers(repoRoot?: string): LspStatusResult {
    const groups: LspLangGroup[] = ['ts', 'vue', 'python'];
    const now = Date.now();
    const servers: LspServerStatusInfo[] = groups.map((langGroup) => {
      const meta = LANG_META[langGroup];
      const candidate = this.resolveServerCandidate(langGroup, repoRoot);
      let runningClient: LspProcessClient | undefined;
      for (const c of this.clients.values()) {
        if (c.langGroup === langGroup && !c.disposed) {
          runningClient = c;
          break;
        }
      }
      let cooldown: number | undefined;
      for (const [k, until] of this.cooldownUntil.entries()) {
        if (k.startsWith(`${langGroup}::`) && until > now) {
          cooldown = until;
          break;
        }
      }
      return {
        langGroup,
        label: meta.label,
        available: Boolean(candidate),
        binaryName: candidate?.name,
        binaryPath: candidate?.bin,
        installHint: meta.installHint,
        running: Boolean(runningClient),
        workspaceRoot: runningClient?.workspaceRoot,
        lastUsedAt: runningClient?.lastUsedAt,
        cooldownUntil: cooldown,
      };
    });
    return {
      enabled: this.isEnabled(),
      activeCount: this.clients.size,
      maxProcesses: this.maxProcesses,
      servers,
    };
  }

  private resolveInstallerSpec(langGroup: LspLangGroup, repoRoot?: string): LspInstallerSpec | null {
    if (langGroup === 'ts') {
      const npmBin = resolveBinary('npm', repoRoot);
      if (!npmBin) return null;
      return {
        bin: npmBin,
        args: ['install', '-g', '@vtsls/language-server', 'typescript'],
        commandDisplay: 'npm install -g @vtsls/language-server typescript',
      };
    }
    if (langGroup === 'vue') {
      const npmBin = resolveBinary('npm', repoRoot);
      if (!npmBin) return null;
      return {
        bin: npmBin,
        args: ['install', '-g', '@vue/language-server', 'typescript'],
        commandDisplay: 'npm install -g @vue/language-server typescript',
      };
    }
    // python: prefer isolated tool managers (uv / pipx) to avoid PEP 668 externally-managed errors
    const uvBin = resolveBinary('uv', repoRoot);
    if (uvBin) {
      return {
        bin: uvBin,
        args: ['tool', 'install', 'basedpyright'],
        commandDisplay: 'uv tool install basedpyright',
      };
    }
    const pipxBin = resolveBinary('pipx', repoRoot);
    if (pipxBin) {
      return {
        bin: pipxBin,
        args: ['install', 'basedpyright'],
        commandDisplay: 'pipx install basedpyright',
      };
    }
    const pip3Bin = resolveBinary('pip3', repoRoot) || resolveBinary('pip', repoRoot);
    if (pip3Bin) {
      return {
        bin: pip3Bin,
        args: ['install', '--user', 'basedpyright'],
        commandDisplay: `${path.basename(pip3Bin)} install --user basedpyright`,
      };
    }
    const py3Bin = resolveBinary('python3', repoRoot);
    if (py3Bin) {
      return {
        bin: py3Bin,
        args: ['-m', 'pip', 'install', '--user', 'basedpyright'],
        commandDisplay: 'python3 -m pip install --user basedpyright',
      };
    }
    return null;
  }

  async installServer(langGroup: LspLangGroup, repoRoot?: string): Promise<LspInstallResult> {
    const meta = LANG_META[langGroup];
    if (this.installingGroups.has(langGroup)) {
      return {
        ok: false,
        langGroup,
        command: meta.installHint,
        error: `${meta.label} 正在安装中，请稍候...`,
        status: this.detectAvailableServers(repoRoot),
      };
    }

    const spec =
      this.resolveInstallerSpec(langGroup, repoRoot) ??
      (this.customInstaller
        ? { bin: 'mock-installer', args: [langGroup], commandDisplay: meta.installHint }
        : null);
    if (!spec) {
      const missingTool = langGroup === 'python' ? 'uv / pipx / pip3 / python3' : 'npm (Node.js)';
      return {
        ok: false,
        langGroup,
        command: meta.installHint,
        error: `未检测到 ${missingTool}，请先安装对应运行环境后再试`,
        status: this.detectAvailableServers(repoRoot),
      };
    }

    this.installingGroups.add(langGroup);
    try {
      let execRes: { ok: boolean; output?: string; error?: string };
      if (this.customInstaller) {
        execRes = await this.customInstaller(langGroup, spec);
      } else {
        execRes = await new Promise<{ ok: boolean; output?: string; error?: string }>((resolve) => {
          const mergedPath = getSearchPathDirs().join(path.delimiter);
          const child = spawn(spec.bin, spec.args, {
            env: { ...process.env, PATH: mergedPath },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let stdout = '';
          let stderr = '';
          let settled = false;
          const appendLimited = (cur: string, chunk: Buffer) => {
            const next = cur + chunk.toString('utf8');
            return next.length > 4000 ? next.slice(-4000) : next;
          };
          child.stdout?.on('data', (c: Buffer) => {
            stdout = appendLimited(stdout, c);
          });
          child.stderr?.on('data', (c: Buffer) => {
            stderr = appendLimited(stderr, c);
          });
          const timeoutTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
            setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
            }, 2000).unref();
            resolve({
              ok: false,
              output: stdout.trim().slice(-1200),
              error: `安装超时（>55s），建议复制命令在终端手动执行：${spec.commandDisplay}`,
            });
          }, 55_000);
          timeoutTimer.unref();

          child.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutTimer);
            resolve({ ok: false, error: err.message });
          });
          child.on('close', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutTimer);
            const tailErr = stderr.trim().split(/\r?\n/).slice(-6).join('\n').trim();
            const tailOut = stdout.trim().split(/\r?\n/).slice(-6).join('\n').trim();
            if (code === 0) {
              resolve({ ok: true, output: tailOut || tailErr || 'Installed successfully' });
            } else {
              resolve({
                ok: false,
                output: tailOut,
                error: tailErr || tailOut || `安装命令退出码 ${code ?? 'unknown'}`,
              });
            }
          });
        });
      }

      if (execRes.ok) {
        // Clear any prior crash cooldown so newly installed binary activates immediately
        for (const k of [...this.cooldownUntil.keys()]) {
          if (k.startsWith(`${langGroup}::`)) this.cooldownUntil.delete(k);
        }
      }

      const status = this.detectAvailableServers(repoRoot);
      const serverInfo = status.servers.find((s) => s.langGroup === langGroup);
      if (execRes.ok && !serverInfo?.available) {
        return {
          ok: false,
          langGroup,
          command: spec.commandDisplay,
          output: execRes.output,
          error: `命令已执行完成，但未在 PATH 中探测到 ${meta.bins.map((b) => b.name).join(' / ')}，请检查全局 bin 路径配置`,
          status,
        };
      }

      return {
        ok: execRes.ok,
        langGroup,
        command: spec.commandDisplay,
        output: execRes.output,
        error: execRes.error,
        status,
      };
    } finally {
      this.installingGroups.delete(langGroup);
    }
  }

  private isFileEligible(absPath: string, text?: string): boolean {
    if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > MAX_FILE_SIZE_BYTES) {
      return false;
    }
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size > MAX_FILE_SIZE_BYTES) return false;
    } catch {
      return false;
    }
    return true;
  }

  private recordCrash(key: string): void {
    const now = Date.now();
    const list = (this.crashTimestamps.get(key) ?? []).filter((ts) => now - ts <= CRASH_WINDOW_MS);
    list.push(now);
    this.crashTimestamps.set(key, list);
    if (list.length >= 2) {
      this.cooldownUntil.set(key, now + CRASH_COOLDOWN_MS);
      this.crashTimestamps.delete(key);
    }
  }

  private async getOrStartClient(absPath: string, workspaceRoot?: string): Promise<LspProcessClient | null> {
    if (!this.isEnabled()) return null;
    const langGroup = getLangGroupForPath(absPath);
    if (!langGroup) return null;

    const root = path.resolve(workspaceRoot || path.dirname(absPath));
    const key = `${langGroup}::${root}`;

    const cooldown = this.cooldownUntil.get(key);
    if (cooldown && Date.now() < cooldown) {
      return null;
    }

    const existing = this.clients.get(key);
    if (existing && !existing.disposed) {
      existing.touch();
      try {
        await existing.ensureInitialized();
        return existing;
      } catch {
        this.clients.delete(key);
        void existing.shutdown();
        return null;
      }
    }

    const candidate = this.resolveServerCandidate(langGroup, root);
    if (!candidate) return null;

    // Enforce hard process cap via LRU eviction before spawning
    while (this.clients.size >= this.maxProcesses) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, c] of this.clients.entries()) {
        if (c.lastUsedAt < oldestTs) {
          oldestTs = c.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const evicted = this.clients.get(oldestKey);
      this.clients.delete(oldestKey);
      if (evicted) {
        await evicted.shutdown();
      }
    }

    const client = new LspProcessClient({
      key,
      langGroup,
      workspaceRoot: root,
      candidate,
      onUnexpectedExit: () => {
        if (this.clients.get(key) === client) {
          this.clients.delete(key);
        }
        this.recordCrash(key);
      },
    });
    this.clients.set(key, client);

    try {
      await client.ensureInitialized(candidate.initOptions);
      return client;
    } catch {
      this.clients.delete(key);
      void client.shutdown();
      this.recordCrash(key);
      return null;
    }
  }

  async restart(langGroup?: LspLangGroup): Promise<void> {
    const targets: LspProcessClient[] = [];
    for (const [key, client] of this.clients.entries()) {
      if (!langGroup || client.langGroup === langGroup) {
        this.clients.delete(key);
        targets.push(client);
      }
    }
    for (const k of [...this.cooldownUntil.keys()]) {
      if (!langGroup || k.startsWith(`${langGroup}::`)) {
        this.cooldownUntil.delete(k);
      }
    }
    await Promise.all(targets.map((c) => c.shutdown()));
  }

  async stopAll(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map((c) => c.shutdown()));
  }

  disposeAll(): void {
    clearInterval(this.sweepTimer);
    for (const client of this.clients.values()) {
      client.forceKillSync();
    }
    this.clients.clear();
  }

  async syncDocument(params: {
    action: 'open' | 'change' | 'save' | 'close' | 'diagnostics';
    absPath: string;
    workspaceRoot?: string;
    text?: string;
    version?: number;
  }): Promise<LspSyncResult> {
    const real = assertWithinAllowedRoots(params.absPath, this.state.getAllAllowedRoots());
    const langGroup = getLangGroupForPath(real);
    if (!langGroup || !this.isEnabled()) {
      return { ok: true, lspActive: false, diagnostics: [] };
    }

    if (params.action === 'close') {
      const root = path.resolve(params.workspaceRoot || path.dirname(real));
      const existing = this.clients.get(`${langGroup}::${root}`);
      if (existing && !existing.disposed) {
        existing.syncDoc('close', real);
      }
      return { ok: true, lspActive: false, langGroup, diagnostics: [] };
    }

    if (!this.isFileEligible(real, params.text)) {
      return { ok: true, lspActive: false, langGroup, diagnostics: [] };
    }

    const client = await this.getOrStartClient(real, params.workspaceRoot);
    if (!client) {
      return { ok: true, lspActive: false, langGroup, diagnostics: [] };
    }

    const diagnostics = client.syncDoc(params.action, real, params.text, params.version);
    return { ok: true, lspActive: true, langGroup, diagnostics };
  }

  private normalizeLocations(raw: unknown, workspaceRoot: string): DefinitionLocation[] {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : [raw];
    const allowedRoots = this.state.getAllAllowedRoots();
    const out: DefinitionLocation[] = [];
    const seen = new Set<string>();

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      let uri: string | undefined;
      let range: LspRange | undefined;
      if ('targetUri' in item) {
        const link = item as LspLocationLink;
        uri = link.targetUri;
        range = link.targetSelectionRange ?? link.targetRange;
      } else if ('uri' in item) {
        const loc = item as LspLocation;
        uri = loc.uri;
        range = loc.range;
      }
      if (!uri || !range) continue;
      const targetAbs = uriToAbsPath(uri);
      if (!targetAbs || !fs.existsSync(targetAbs)) continue;

      // Only expose files within allowed roots or readable declaration files inside workspace
      let relPath: string;
      try {
        assertWithinAllowedRoots(targetAbs, allowedRoots);
        relPath = path.relative(workspaceRoot, targetAbs).replace(/\\/g, '/');
        if (relPath.startsWith('..')) {
          relPath = path.basename(targetAbs);
        }
      } catch {
        continue;
      }

      const pos = fromLspPos(range.start);
      const dedupKey = `${targetAbs}:${pos.line}:${pos.col}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const { preview, contextLines } = readContextLines(targetAbs, pos.line);
      out.push({
        absPath: targetAbs,
        relPath,
        line: pos.line,
        col: pos.col,
        preview,
        contextLines,
      });
    }
    return out;
  }

  async gotoDefinition(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    timeoutMs = 1500,
  ): Promise<{ lspActive: boolean; locations: DefinitionLocation[] }> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, locations: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, locations: [] };

    try {
      const uri = client.ensureDocOpen(real);
      const raw = await client.request(
        'textDocument/definition',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      );
      return {
        lspActive: true,
        locations: this.normalizeLocations(raw, root),
      };
    } catch {
      return { lspActive: false, locations: [] };
    }
  }

  async findReferences(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    includeDeclaration = false,
    timeoutMs = 1500,
  ): Promise<{ lspActive: boolean; locations: DefinitionLocation[] }> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, locations: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, locations: [] };

    try {
      const uri = client.ensureDocOpen(real);
      const raw = await client.request(
        'textDocument/references',
        {
          textDocument: { uri },
          position: toLspPos(line1, col1),
          context: { includeDeclaration },
        },
        timeoutMs,
      );
      const locs = this.normalizeLocations(raw, root);
      const normRoot = root.replace(/[\\/]+$/, '');
      locs.sort((a, b) => {
        const rank = (loc: DefinitionLocation) => {
          if (loc.absPath === real) return 0;
          if (loc.absPath.startsWith(normRoot + path.sep)) return 1;
          return 2;
        };
        const d = rank(a) - rank(b);
        if (d !== 0) return d;
        return a.relPath.localeCompare(b.relPath) || a.line - b.line;
      });
      return {
        lspActive: true,
        locations: locs.slice(0, MAX_REFERENCES),
      };
    } catch {
      return { lspActive: false, locations: [] };
    }
  }

  async hover(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    timeoutMs = 1500,
  ): Promise<LspHoverResult> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { found: false, engine: 'none', contents: '' };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { found: false, engine: 'none', contents: '' };

    try {
      const uri = client.ensureDocOpen(real);
      const raw = (await client.request(
        'textDocument/hover',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      )) as { contents?: unknown; range?: LspRange } | null;
      const contents = formatHoverContents(raw?.contents);
      if (!contents) return { found: false, engine: 'none', contents: '' };
      const range = raw?.range
        ? {
            startLine: fromLspPos(raw.range.start).line,
            startCol: fromLspPos(raw.range.start).col,
            endLine: fromLspPos(raw.range.end).line,
            endCol: fromLspPos(raw.range.end).col,
          }
        : undefined;
      return { found: true, engine: 'lsp', contents: contents.slice(0, 2000), range };
    } catch {
      return { found: false, engine: 'none', contents: '' };
    }
  }

  async signatureHelp(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    timeoutMs = 1500,
  ): Promise<LspSignatureHelpResult> {
    const empty: LspSignatureHelpResult = {
      found: false,
      engine: 'none',
      signatures: [],
      activeSignature: 0,
      activeParameter: 0,
    };
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return empty;
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return empty;

    try {
      const uri = client.ensureDocOpen(real);
      const raw = (await client.request(
        'textDocument/signatureHelp',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      )) as {
        signatures?: Array<{
          label?: string;
          documentation?: unknown;
          parameters?: Array<{ label?: string | [number, number]; documentation?: unknown }>;
          activeParameter?: number;
        }>;
        activeSignature?: number;
        activeParameter?: number;
      } | null;
      if (!raw || !Array.isArray(raw.signatures) || raw.signatures.length === 0) {
        return empty;
      }
      const signatures: LspSignatureInfo[] = raw.signatures
        .filter((s) => typeof s?.label === 'string' && s.label.trim().length > 0)
        .slice(0, 6)
        .map((s) => {
          const sigLabel = String(s.label);
          const params = Array.isArray(s.parameters)
            ? s.parameters.map((p) => {
                let pLabel = '';
                if (typeof p?.label === 'string') {
                  pLabel = p.label;
                } else if (
                  Array.isArray(p?.label) &&
                  p.label.length === 2 &&
                  typeof p.label[0] === 'number' &&
                  typeof p.label[1] === 'number'
                ) {
                  pLabel = sigLabel.slice(p.label[0], p.label[1]);
                }
                const pDoc = formatHoverContents(p?.documentation);
                return {
                  label: pLabel,
                  documentation: pDoc ? pDoc.slice(0, 240) : undefined,
                };
              })
            : [];
          const sDoc = formatHoverContents(s.documentation);
          return {
            label: sigLabel.slice(0, 320),
            documentation: sDoc ? sDoc.slice(0, 360) : undefined,
            parameters: params,
            activeParameter: typeof s.activeParameter === 'number' ? s.activeParameter : undefined,
          };
        });
      if (signatures.length === 0) return empty;
      const activeSignature = Math.max(
        0,
        Math.min(signatures.length - 1, typeof raw.activeSignature === 'number' ? raw.activeSignature : 0),
      );
      const activeSig = signatures[activeSignature];
      const rawParam = typeof activeSig?.activeParameter === 'number'
        ? activeSig.activeParameter
        : typeof raw.activeParameter === 'number'
          ? raw.activeParameter
          : 0;
      const activeParameter = Math.max(0, rawParam);
      return {
        found: true,
        engine: 'lsp',
        signatures,
        activeSignature,
        activeParameter,
      };
    } catch {
      return empty;
    }
  }

  async complete(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    timeoutMs = 1500,
  ): Promise<LspCompleteResult> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, items: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, items: [] };

    try {
      const uri = client.ensureDocOpen(real);
      const raw = (await client.request(
        'textDocument/completion',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      )) as Array<Record<string, unknown>> | { items?: Array<Record<string, unknown>> } | null;
      const rawItems = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
      const items: LspCompletionItem[] = [];
      const seen = new Set<string>();
      for (const it of rawItems) {
        const label = typeof it.label === 'string' ? it.label : '';
        if (!label || seen.has(label)) continue;
        seen.add(label);
        const doc = formatHoverContents(it.documentation);
        items.push({
          label,
          kind: lspCompletionKindToString(typeof it.kind === 'number' ? it.kind : undefined),
          detail: typeof it.detail === 'string' ? it.detail.slice(0, 120) : undefined,
          documentation: doc ? doc.slice(0, 300) : undefined,
          insertText: typeof it.insertText === 'string' ? it.insertText : undefined,
          sortText: typeof it.sortText === 'string' ? it.sortText : undefined,
        });
        if (items.length >= MAX_COMPLETIONS) break;
      }
      return { lspActive: true, items };
    } catch {
      return { lspActive: false, items: [] };
    }
  }

  async rename(
    absPath: string,
    line1: number,
    col1: number,
    newName: string,
    workspaceRoot?: string,
    dryRun = true,
    timeoutMs = 4000,
  ): Promise<LspRenameResult> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    const trimmed = newName.trim();
    if (!trimmed) {
      return { ok: false, dryRun, applied: false, totalFiles: 0, totalEdits: 0, files: [], error: '新名称不能为空' };
    }
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return {
        ok: false,
        dryRun,
        applied: false,
        totalFiles: 0,
        totalEdits: 0,
        files: [],
        error: '当前文件未启用或不支持 LSP 重命名',
      };
    }

    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) {
      return {
        ok: false,
        dryRun,
        applied: false,
        totalFiles: 0,
        totalEdits: 0,
        files: [],
        error: '语言服务器未安装或未就绪，无法执行跨文件重命名',
      };
    }

    let edit: LspWorkspaceEdit | null;
    try {
      const uri = client.ensureDocOpen(real);
      edit = (await client.request(
        'textDocument/rename',
        { textDocument: { uri }, position: toLspPos(line1, col1), newName: trimmed },
        timeoutMs,
      )) as LspWorkspaceEdit | null;
    } catch (err) {
      return {
        ok: false,
        dryRun,
        applied: false,
        totalFiles: 0,
        totalEdits: 0,
        files: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const editsByUri = new Map<string, LspTextEdit[]>();
    if (edit?.changes) {
      for (const [uri, list] of Object.entries(edit.changes)) {
        if (Array.isArray(list) && list.length > 0) {
          editsByUri.set(uri, [...(editsByUri.get(uri) ?? []), ...list]);
        }
      }
    }
    if (Array.isArray(edit?.documentChanges)) {
      for (const dc of edit.documentChanges) {
        if (dc?.textDocument?.uri && Array.isArray(dc.edits) && dc.edits.length > 0) {
          const uri = dc.textDocument.uri;
          editsByUri.set(uri, [...(editsByUri.get(uri) ?? []), ...dc.edits]);
        }
      }
    }

    if (editsByUri.size === 0) {
      return {
        ok: false,
        dryRun,
        applied: false,
        totalFiles: 0,
        totalEdits: 0,
        files: [],
        error: '未找到可重命名的符号引用',
      };
    }

    const allowedRoots = this.state.getAllAllowedRoots();
    const planned: Array<{
      absPath: string;
      relPath: string;
      nextContent: string;
      editCount: number;
      previewLines: Array<{ line: number; before: string; after: string }>;
    }> = [];

    for (const [uri, textEdits] of editsByUri.entries()) {
      const rawTarget = uriToAbsPath(uri);
      if (!rawTarget) {
        return {
          ok: false,
          dryRun,
          applied: false,
          totalFiles: 0,
          totalEdits: 0,
          files: [],
          error: `非法重命名目标 URI: ${uri}`,
        };
      }
      // Strictly enforce allowed roots and block node_modules modifications
      let validatedTarget: string;
      try {
        validatedTarget = assertWithinAllowedRoots(rawTarget, allowedRoots);
      } catch (err) {
        return {
          ok: false,
          dryRun,
          applied: false,
          totalFiles: 0,
          totalEdits: 0,
          files: [],
          error: `安全拦截：拒绝修改项目根目录外文件 (${rawTarget}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (hasNodeModulesSegment(validatedTarget)) {
        return {
          ok: false,
          dryRun,
          applied: false,
          totalFiles: 0,
          totalEdits: 0,
          files: [],
          error: `安全拦截：禁止重命名 node_modules 内文件 (${validatedTarget})`,
        };
      }

      const original = fs.readFileSync(validatedTarget, 'utf8');
      // Exact line start offsets preserving mixed LF / CRLF line endings
      const lines: string[] = [];
      const lineStarts: number[] = [];
      let scanIdx = 0;
      while (scanIdx <= original.length) {
        lineStarts.push(scanIdx);
        const nl = original.indexOf('\n', scanIdx);
        if (nl === -1) {
          lines.push(original.slice(scanIdx).replace(/\r$/, ''));
          break;
        }
        const rawLine = original.slice(scanIdx, nl);
        lines.push(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
        scanIdx = nl + 1;
      }

      const posToOffset = (pos: LspPosition) => {
        const ln = Math.max(0, Math.min(lines.length - 1, pos.line));
        const ch = Math.max(0, Math.min(lines[ln].length, pos.character));
        return lineStarts[ln] + ch;
      };

      const sortedEdits = [...textEdits].sort((a, b) => {
        const diffLine = b.range.start.line - a.range.start.line;
        if (diffLine !== 0) return diffLine;
        return b.range.start.character - a.range.start.character;
      });

      let nextContent = original;
      const touchedLines = new Set<number>();
      for (const te of sortedEdits) {
        const startOff = posToOffset(te.range.start);
        const endOff = Math.max(startOff, posToOffset(te.range.end));
        nextContent = nextContent.slice(0, startOff) + te.newText + nextContent.slice(endOff);
        touchedLines.add(Math.max(1, te.range.start.line + 1));
      }

      const nextLines = nextContent.split(/\r?\n/);
      const previewLines = [...touchedLines]
        .sort((a, b) => a - b)
        .slice(0, 5)
        .map((ln) => ({
          line: ln,
          before: (lines[ln - 1] ?? '').trim().slice(0, 120),
          after: (nextLines[ln - 1] ?? '').trim().slice(0, 120),
        }));

      const relPath = path.relative(root, validatedTarget).replace(/\\/g, '/');
      planned.push({
        absPath: validatedTarget,
        relPath: relPath.startsWith('..') ? path.basename(validatedTarget) : relPath,
        nextContent,
        editCount: textEdits.length,
        previewLines,
      });
    }

    if (!dryRun) {
      for (const item of planned) {
        fs.writeFileSync(item.absPath, item.nextContent, 'utf8');
        this.state.clearDraft(item.absPath);
        client.syncDoc('change', item.absPath, item.nextContent);
        client.syncDoc('save', item.absPath, item.nextContent);
      }
    }

    const files: LspRenameFileChange[] = planned.map((p) => ({
      absPath: p.absPath,
      relPath: p.relPath,
      editCount: p.editCount,
      previewLines: p.previewLines,
    }));
    const totalEdits = files.reduce((sum, f) => sum + f.editCount, 0);
    return {
      ok: true,
      dryRun,
      applied: !dryRun,
      totalFiles: files.length,
      totalEdits,
      files,
    };
  }

  async gotoImplementation(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    timeoutMs = 1500,
  ): Promise<{ lspActive: boolean; locations: DefinitionLocation[] }> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, locations: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, locations: [] };
    try {
      const uri = client.ensureDocOpen(real);
      const raw = await client.request(
        'textDocument/implementation',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      );
      return { lspActive: true, locations: this.normalizeLocations(raw, root) };
    } catch {
      return { lspActive: false, locations: [] };
    }
  }

  async gotoTypeDefinition(
    absPath: string,
    line1: number,
    col1: number,
    workspaceRoot?: string,
    timeoutMs = 1500,
  ): Promise<{ lspActive: boolean; locations: DefinitionLocation[] }> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, locations: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, locations: [] };
    try {
      const uri = client.ensureDocOpen(real);
      const raw = await client.request(
        'textDocument/typeDefinition',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      );
      return { lspActive: true, locations: this.normalizeLocations(raw, root) };
    } catch {
      return { lspActive: false, locations: [] };
    }
  }

  async getCodeActions(
    absPath: string,
    startLine1: number,
    startCol1: number,
    endLine1: number,
    endCol1: number,
    workspaceRoot?: string,
    timeoutMs = 2000,
  ): Promise<LspCodeActionsResult> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, actions: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, actions: [] };

    try {
      const uri = client.ensureDocOpen(real);
      const sPos = toLspPos(startLine1, startCol1);
      const ePos = toLspPos(endLine1, endCol1);
      const diags = client.getDiagnostics(real).filter((d) => {
        const dStart = d.line;
        const dEnd = d.endLine ?? d.line;
        return dEnd >= startLine1 && dStart <= endLine1;
      });
      const lspDiags = diags.map((d) => ({
        range: {
          start: toLspPos(d.line, d.col),
          end: toLspPos(d.endLine ?? d.line, d.endCol ?? d.col + 1),
        },
        severity: d.severity === 'error' ? 1 : d.severity === 'warning' ? 2 : 3,
        source: d.source,
        message: d.message,
      }));
      const raw = (await client.request(
        'textDocument/codeAction',
        {
          textDocument: { uri },
          range: { start: sPos, end: ePos },
          context: { diagnostics: lspDiags, triggerKind: 1 },
        },
        timeoutMs,
      )) as Array<Record<string, unknown>> | null;

      if (!Array.isArray(raw) || raw.length === 0) {
        return { lspActive: true, actions: [] };
      }

      // Evict stale cache entries
      const now = Date.now();
      for (const [k, v] of this.cachedCodeActions.entries()) {
        if (now - v.createdAt > 5 * 60 * 1000) this.cachedCodeActions.delete(k);
      }

      const actions: LspCodeActionItem[] = [];
      for (let i = 0; i < Math.min(raw.length, 24); i++) {
        const item = raw[i];
        if (!item || typeof item !== 'object') continue;
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (!title) continue;
        const hasEdit = Boolean(item.edit);
        const hasCommand = Boolean(item.command);
        // Plain Command object has `command: string` (instead of CodeAction object)
        const isDirectCommand = typeof item.command === 'string';
        const id = `ca_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`;
        this.cachedCodeActions.set(id, { raw: item, absPath: real, root, createdAt: now });
        actions.push({
          id,
          title: title.slice(0, 140),
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          isPreferred: Boolean(item.isPreferred),
          hasEdit,
          hasCommand: hasCommand || isDirectCommand,
        });
      }
      while (this.cachedCodeActions.size > 80) {
        const oldest = this.cachedCodeActions.keys().next().value;
        if (!oldest) break;
        this.cachedCodeActions.delete(oldest);
      }
      return { lspActive: true, actions };
    } catch {
      return { lspActive: false, actions: [] };
    }
  }

  async applyCodeAction(
    absPath: string,
    actionId: string,
    workspaceRoot?: string,
    timeoutMs = 4000,
  ): Promise<LspApplyActionResult> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    const cached = this.cachedCodeActions.get(actionId);
    if (!cached) {
      return { ok: false, totalFiles: 0, totalEdits: 0, files: [], error: '该代码操作已过期，请重新触发 ⌘.' };
    }
    const root = path.resolve(workspaceRoot || cached.root || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) {
      return { ok: false, totalFiles: 0, totalEdits: 0, files: [], error: '语言服务器未就绪' };
    }

    let actionObj = cached.raw;
    const title = typeof actionObj.title === 'string' ? actionObj.title : 'Code Action';

    // Resolve lazy CodeAction edit if needed
    if (!actionObj.edit && typeof actionObj.command !== 'string') {
      try {
        const resolved = (await client.request('codeAction/resolve', actionObj, timeoutMs)) as Record<string, unknown> | null;
        if (resolved && typeof resolved === 'object') {
          actionObj = resolved;
        }
      } catch {
        // Server may not support codeAction/resolve
      }
    }

    const edit = actionObj.edit as LspWorkspaceEdit | undefined;
    let appliedFiles: LspRenameFileChange[] = [];
    let updatedContent: string | undefined;

    if (edit) {
      const editsByUri = new Map<string, LspTextEdit[]>();
      if (edit.changes) {
        for (const [uri, list] of Object.entries(edit.changes)) {
          if (Array.isArray(list) && list.length > 0) {
            editsByUri.set(uri, [...(editsByUri.get(uri) ?? []), ...list]);
          }
        }
      }
      if (Array.isArray(edit.documentChanges)) {
        for (const dc of edit.documentChanges) {
          if (dc?.textDocument?.uri && Array.isArray(dc.edits) && dc.edits.length > 0) {
            editsByUri.set(dc.textDocument.uri, [...(editsByUri.get(dc.textDocument.uri) ?? []), ...dc.edits]);
          }
        }
      }

      const allowedRoots = this.state.getAllAllowedRoots();
      const planned: Array<{ absPath: string; relPath: string; nextContent: string; editCount: number }> = [];
      for (const [uri, textEdits] of editsByUri.entries()) {
        const rawTarget = uriToAbsPath(uri);
        if (!rawTarget) {
          return { ok: false, title, totalFiles: 0, totalEdits: 0, files: [], error: `非法目标 URI: ${uri}` };
        }
        let validatedTarget: string;
        try {
          validatedTarget = assertWithinAllowedRoots(rawTarget, allowedRoots);
        } catch (err) {
          return {
            ok: false,
            title,
            totalFiles: 0,
            totalEdits: 0,
            files: [],
            error: `安全拦截：拒绝修改工作区外文件 (${rawTarget}): ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (hasNodeModulesSegment(validatedTarget)) {
          return {
            ok: false,
            title,
            totalFiles: 0,
            totalEdits: 0,
            files: [],
            error: `安全拦截：禁止修改 node_modules 内文件 (${validatedTarget})`,
          };
        }

        const original = fs.readFileSync(validatedTarget, 'utf8');
        const lines: string[] = [];
        const lineStarts: number[] = [];
        let scanIdx = 0;
        while (scanIdx <= original.length) {
          lineStarts.push(scanIdx);
          const nl = original.indexOf('\n', scanIdx);
          if (nl === -1) {
            lines.push(original.slice(scanIdx).replace(/\r$/, ''));
            break;
          }
          const rawLine = original.slice(scanIdx, nl);
          lines.push(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
          scanIdx = nl + 1;
        }
        const posToOffset = (pos: LspPosition) => {
          const ln = Math.max(0, Math.min(lines.length - 1, pos.line));
          const ch = Math.max(0, Math.min(lines[ln].length, pos.character));
          return lineStarts[ln] + ch;
        };
        const sortedEdits = [...textEdits].sort((a, b) => {
          const dl = b.range.start.line - a.range.start.line;
          return dl !== 0 ? dl : b.range.start.character - a.range.start.character;
        });
        let nextContent = original;
        for (const te of sortedEdits) {
          const sOff = posToOffset(te.range.start);
          const eOff = Math.max(sOff, posToOffset(te.range.end));
          nextContent = nextContent.slice(0, sOff) + te.newText + nextContent.slice(eOff);
        }
        const relPath = path.relative(root, validatedTarget).replace(/\\/g, '/');
        planned.push({
          absPath: validatedTarget,
          relPath: relPath.startsWith('..') ? path.basename(validatedTarget) : relPath,
          nextContent,
          editCount: textEdits.length,
        });
      }

      for (const p of planned) {
        fs.writeFileSync(p.absPath, p.nextContent, 'utf8');
        this.state.clearDraft(p.absPath);
        client.syncDoc('change', p.absPath, p.nextContent);
        client.syncDoc('save', p.absPath, p.nextContent);
        if (p.absPath === real) updatedContent = p.nextContent;
      }
      appliedFiles = planned.map((p) => ({ absPath: p.absPath, relPath: p.relPath, editCount: p.editCount }));
    }

    // Execute accompanying LSP command if present
    const cmdObj =
      typeof actionObj.command === 'string'
        ? { command: actionObj.command, arguments: actionObj.arguments }
        : (actionObj.command as { command?: string; arguments?: unknown[] } | undefined);
    if (cmdObj && typeof cmdObj.command === 'string') {
      try {
        await client.request(
          'workspace/executeCommand',
          { command: cmdObj.command, arguments: Array.isArray(cmdObj.arguments) ? cmdObj.arguments : [] },
          timeoutMs,
        );
      } catch {
        if (appliedFiles.length === 0) {
          return {
            ok: false,
            title,
            totalFiles: 0,
            totalEdits: 0,
            files: [],
            error: `语言服务器未支持直接执行该命令 (${cmdObj.command})`,
          };
        }
      }
    }

    const totalEdits = appliedFiles.reduce((s, f) => s + f.editCount, 0);
    return {
      ok: true,
      title,
      totalFiles: appliedFiles.length,
      totalEdits,
      files: appliedFiles,
      updatedContent,
    };
  }

  async getCallHierarchy(
    absPath: string,
    line1: number,
    col1: number,
    direction: 'incoming' | 'outgoing' = 'incoming',
    workspaceRoot?: string,
    timeoutMs = 2500,
  ): Promise<LspCallHierarchyResult> {
    const real = assertWithinAllowedRoots(absPath, this.state.getAllAllowedRoots());
    if (!this.isEnabled() || !getLangGroupForPath(real) || !this.isFileEligible(real)) {
      return { lspActive: false, direction, items: [] };
    }
    const root = path.resolve(workspaceRoot || path.dirname(real));
    const client = await this.getOrStartClient(real, root);
    if (!client) return { lspActive: false, direction, items: [] };

    const symKindName = (k: unknown): string => {
      const map: Record<number, string> = {
        5: 'class',
        6: 'method',
        7: 'property',
        9: 'constructor',
        11: 'interface',
        12: 'function',
        13: 'variable',
        14: 'constant',
      };
      return typeof k === 'number' ? (map[k] || 'symbol') : 'symbol';
    };

    const readLinePreview = (file: string, ln1: number): string => {
      try {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
        return (lines[ln1 - 1] ?? '').trim().slice(0, 160);
      } catch {
        return '';
      }
    };

    try {
      const uri = client.ensureDocOpen(real);
      const prepared = (await client.request(
        'textDocument/prepareCallHierarchy',
        { textDocument: { uri }, position: toLspPos(line1, col1) },
        timeoutMs,
      )) as Array<Record<string, unknown>> | null;

      if (!Array.isArray(prepared) || prepared.length === 0) {
        return { lspActive: true, direction, items: [] };
      }

      const rootItem = prepared[0];
      const rootUri = typeof rootItem.uri === 'string' ? rootItem.uri : uri;
      const rootAbs = uriToAbsPath(rootUri) || real;
      const rootRange = (rootItem.selectionRange || rootItem.range) as LspRange | undefined;
      const rootPos = rootRange ? fromLspPos(rootRange.start) : { line: line1, col: col1 };
      const rootRel = path.relative(root, rootAbs).replace(/\\/g, '/');

      const method = direction === 'incoming' ? 'callHierarchy/incomingCalls' : 'callHierarchy/outgoingCalls';
      const rawCalls = (await client.request(method, { item: rootItem }, timeoutMs)) as Array<Record<string, unknown>> | null;

      const items: LspCallHierarchyEntry[] = [];
      if (Array.isArray(rawCalls)) {
        for (const call of rawCalls.slice(0, 60)) {
          const target = (direction === 'incoming' ? call.from : call.to) as Record<string, unknown> | undefined;
          if (!target || typeof target.uri !== 'string') continue;
          const targetAbs = uriToAbsPath(target.uri);
          if (!targetAbs) continue;
          const selRange = (target.selectionRange || target.range) as LspRange | undefined;
          const pos = selRange ? fromLspPos(selRange.start) : { line: 1, col: 1 };
          const rel = path.relative(root, targetAbs).replace(/\\/g, '/');
          const fromRanges = Array.isArray(call.fromRanges) ? (call.fromRanges as LspRange[]) : [];
          const siteFile = direction === 'incoming' ? targetAbs : rootAbs;
          const callSites = fromRanges.slice(0, 5).map((r) => {
            const p = fromLspPos(r.start);
            return { line: p.line, col: p.col, preview: readLinePreview(siteFile, p.line) };
          });
          items.push({
            name: typeof target.name === 'string' ? target.name : path.basename(targetAbs),
            kind: symKindName(target.kind),
            detail: typeof target.detail === 'string' ? target.detail : undefined,
            absPath: targetAbs,
            relPath: rel.startsWith('..') ? path.basename(targetAbs) : rel,
            line: pos.line,
            col: pos.col,
            preview: readLinePreview(targetAbs, pos.line),
            callSites,
          });
        }
      }

      return {
        lspActive: true,
        direction,
        root: {
          name: typeof rootItem.name === 'string' ? rootItem.name : '',
          kind: symKindName(rootItem.kind),
          detail: typeof rootItem.detail === 'string' ? rootItem.detail : undefined,
          absPath: rootAbs,
          relPath: rootRel.startsWith('..') ? path.basename(rootAbs) : rootRel,
          line: rootPos.line,
          col: rootPos.col,
        },
        items,
      };
    } catch {
      return { lspActive: false, direction, items: [] };
    }
  }
}
