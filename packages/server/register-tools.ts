import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ActivityTab, FileTreeNode, GitFileStatusCode, OpenToolResult, ProjectSnapshot } from '@shared/types';
import {
  computeProjectRev,
  discoverReposInProject,
  invalidateDiscoveryCache,
  openTerminalInDir,
  pickFolderNative,
  resolveSmartProjectRoot,
} from './discovery';
import { FsEngine, isBinaryBuffer } from './fs-engine';
import { FsWatcher } from './fs-watcher';
import { GitEngine } from './git-engine';
import type { HistoryEngine } from './history-engine';
import type { LspEngine } from './lsp-engine';
import { RepoWriteQueue } from './queue';
import { assertWithinAllowedRoots, execGit } from './security';
import { buildHybridMcpShellHtml, extractInlineAssetsFromHtml } from './sidecar';
import { StateStore } from './state';
import { TerminalEngine } from './terminal-engine';

export const APP_RESOURCE_URI = 'ui://agy-studio/app.html';
export const APP_RESOURCE_MIME = 'text/html;profile=mcp-app';

const APP_ONLY_META = {
  ui: {
    visibility: ['app'],
  },
};

const OPEN_TOOL_META = {
  ui: {
    resourceUri: APP_RESOURCE_URI,
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'AGY Studio (MCP @联动)', hideFloatingComposer: true },
    ],
  },
};

export type RegisteredToolHandler = (
  args: Record<string, unknown>,
  extra?: unknown,
) => Promise<unknown>;

export interface ServerServices {
  state: StateStore;
  queue: RepoWriteQueue;
  git: GitEngine;
  fs: FsEngine;
  terminal: TerminalEngine;
  lsp: LspEngine;
  watcher: FsWatcher;
  history: HistoryEngine;
}

function okResult<T extends Record<string, unknown>>(data: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
    structuredContent: { error: message },
  };
}

function resolveDefaultHtmlPath(): string {
  const envPath = process.env.AGY_STUDIO_HTML_PATH || process.env.AGY_GIT_HTML_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, 'app.html'),
    path.resolve(__dirname, '../../dist/app.html'),
    path.resolve(process.cwd(), 'dist/app.html'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function resolveDefaultXtermBundlePath(htmlPathOverride?: string): string {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const htmlDir = path.dirname(htmlPathOverride || resolveDefaultHtmlPath());
  const candidates = [
    path.join(htmlDir, 'xterm-addon.json'),
    path.resolve(__dirname, '../../dist/xterm-addon.json'),
    path.resolve(process.cwd(), 'dist/xterm-addon.json'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export function sanitizeWorkspaceCandidate(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let candidate = raw.trim();
  if (!candidate) return undefined;
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return undefined;
    }
  }
  const resolved = path.resolve(candidate);
  const home = os.homedir();
  // Exclude generic/system folders that are never a user project
  if (
    resolved === '/' ||
    resolved === home ||
    resolved.startsWith(path.join(home, '.gemini')) ||
    resolved.includes('/brain/')
  ) {
    return undefined;
  }
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {
    // ignore
  }
  return undefined;
}

function extractWorkspaceFromMeta(extra?: unknown): string | undefined {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
  if (!meta || typeof meta !== 'object') return undefined;
  for (const key of ['workspacePath', 'workspaceUri', 'workspaceRoot', 'cwd', 'rootUri', 'projectPath']) {
    const val = meta[key];
    if (typeof val === 'string') {
      const ok = sanitizeWorkspaceCandidate(val);
      if (ok) return ok;
    }
  }
  const nested = meta.workspace;
  if (nested && typeof nested === 'object') {
    const obj = nested as Record<string, unknown>;
    for (const k of ['path', 'uri', 'rootPath']) {
      const val = obj[k];
      if (typeof val === 'string') {
        const ok = sanitizeWorkspaceCandidate(val);
        if (ok) return ok;
      }
    }
  }
  for (const arrKey of ['workspaceUris', 'workspaceFolders', 'roots']) {
    const arr = meta[arrKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === 'string') {
        const ok = sanitizeWorkspaceCandidate(item);
        if (ok) return ok;
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        for (const k of ['uri', 'path', 'rootPath']) {
          const val = rec[k];
          if (typeof val === 'string') {
            const ok = sanitizeWorkspaceCandidate(val);
            if (ok) return ok;
          }
        }
      }
    }
  }
  return undefined;
}

async function tryListClientRootsFast(mcp: McpServer, timeoutMs = 180): Promise<string | undefined> {
  // Only invoke listRoots() if the client advertised `roots` capability to avoid hanging hosts.
  const caps = mcp.server.getClientCapabilities();
  if (!caps?.roots) return undefined;

  try {
    const rootsResult = await Promise.race([
      mcp.server.listRoots(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    for (const root of rootsResult?.roots ?? []) {
      const ok = sanitizeWorkspaceCandidate(root?.uri);
      if (ok) return ok;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function detectEnvWorkspace(): string | undefined {
  const envKeys = [
    'ANTIGRAVITY_WORKSPACE_PATH',
    'ANTIGRAVITY_WORKSPACE_URI',
    'WORKSPACE_FOLDER',
    'WORKSPACE_PATH',
  ];
  for (const k of envKeys) {
    const ok = sanitizeWorkspaceCandidate(process.env[k]);
    if (ok) return ok;
  }
  return undefined;
}

async function resolveCurrentWorkspace(
  explicitCandidate: string | undefined,
  extra: unknown,
  mcp: McpServer,
  timeoutMs = 180,
): Promise<string | undefined> {
  return (
    sanitizeWorkspaceCandidate(explicitCandidate) ||
    extractWorkspaceFromMeta(extra) ||
    (await tryListClientRootsFast(mcp, timeoutMs)) ||
    detectEnvWorkspace()
  );
}

export interface HybridHttpBinding {
  getOrigin: () => string | null;
  getToken: () => string | null;
}

export function registerAgyStudioCapabilities(
  mcp: McpServer,
  services: ServerServices,
  htmlPathOverride?: string,
  hybridHttp?: HybridHttpBinding,
): Map<string, RegisteredToolHandler> {
  const { state, git, fs: fsEngine, terminal, lsp, watcher, history } = services;
  const toolHandlers = new Map<string, RegisteredToolHandler>();
  const origRegisterTool = mcp.registerTool.bind(mcp);
  // Proxy registerTool so Sidecar and MCP Server share the exact same tool handler map
  (mcp as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (
    ...args: unknown[]
  ) => {
    const name = args[0];
    const cb = args[2];
    if (typeof name === 'string' && typeof cb === 'function') {
      toolHandlers.set(name, cb as RegisteredToolHandler);
    }
    return (origRegisterTool as (...a: unknown[]) => unknown)(...args);
  };

  const extractWordAt = (absPath: string, line1: number, col1: number): string | undefined => {
    try {
      const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
      const lineText = lines[line1 - 1] ?? '';
      let idx = Math.max(0, Math.min(lineText.length - 1, col1 - 1));
      if (!/[A-Za-z0-9_$]/.test(lineText[idx] ?? '') && idx > 0 && /[A-Za-z0-9_$]/.test(lineText[idx - 1] ?? '')) {
        idx--;
      }
      if (!/[A-Za-z0-9_$]/.test(lineText[idx] ?? '')) return undefined;
      let start = idx;
      let end = idx;
      while (start > 0 && /[A-Za-z0-9_$]/.test(lineText[start - 1])) start--;
      while (end < lineText.length && /[A-Za-z0-9_$]/.test(lineText[end])) end++;
      return lineText.slice(start, end) || undefined;
    } catch {
      return undefined;
    }
  };

  let htmlCache: { path: string; mtimeMs: number; html: string } | null = null;
  let xtermBundleCache: { path: string; mtimeMs: number; payload: { js: string; css: string } } | null = null;
  const warmCache = new Map<
    string,
    { ts: number; snapshot: ProjectSnapshot; rootDirs: Record<string, FileTreeNode[]> }
  >();

  const invalidateWarmCache = (projectId?: string) => {
    if (projectId) warmCache.delete(projectId);
    else warmCache.clear();
  };

  /**
   * Return cached pre-warmed snapshot ONLY if it is fresh (<= 20s) AND its revision fingerprint
   * still matches disk (catches external terminal branch switches & file edits immediately).
   */
  const getFreshWarmForProject = (projectId: string | null) => {
    if (!projectId) return undefined;
    const warm = warmCache.get(projectId);
    if (!warm || Date.now() - warm.ts >= 20_000) {
      if (warm) warmCache.delete(projectId);
      return undefined;
    }
    const project = state.getProject(projectId);
    if (!project) {
      warmCache.delete(projectId);
      return undefined;
    }
    try {
      const currentRev = computeProjectRev(project);
      if (currentRev !== warm.snapshot.rev) {
        warmCache.delete(projectId);
        return undefined;
      }
    } catch {
      warmCache.delete(projectId);
      return undefined;
    }
    return warm;
  };

  const buildRootDirsForSnapshot = (snap: ProjectSnapshot): Record<string, FileTreeNode[]> => {
    const statusMap = new Map<string, GitFileStatusCode>();
    for (const r of snap.repos) {
      for (const f of r.conflicts) statusMap.set(f.absPath, 'U');
      for (const f of r.staged) statusMap.set(f.absPath, f.indexStatus === ' ' ? 'M' : f.indexStatus);
      for (const f of r.changes) {
        statusMap.set(f.absPath, f.untracked ? '?' : (f.worktreeStatus === ' ' ? 'M' : f.worktreeStatus));
      }
    }
    const rootDirs: Record<string, FileTreeNode[]> = {};
    const repoByPath = new Map(snap.repos.map((r) => [r.repo.path, r.repo]));
    for (const rootDir of snap.project.roots) {
      try {
        const matchedRepo = repoByPath.get(rootDir);
        rootDirs[rootDir] = fsEngine.listDirectory(
          rootDir,
          statusMap,
          matchedRepo?.path,
          matchedRepo?.color ?? '#94a3b8',
          false,
        );
      } catch {
        // ignore
      }
    }
    for (const r of snap.repos) {
      if (rootDirs[r.repo.path]) continue;
      try {
        rootDirs[r.repo.path] = fsEngine.listDirectory(r.repo.path, statusMap, r.repo.path, r.repo.color, false);
      } catch {
        // ignore
      }
    }
    for (const dir of snap.nonGitRoots) {
      if (rootDirs[dir]) continue;
      try {
        rootDirs[dir] = fsEngine.listDirectory(dir, statusMap, undefined, '#94a3b8', false);
      } catch {
        // ignore
      }
    }
    return rootDirs;
  };

  const warmActiveProjectAsync = (projectId: string | null) => {
    if (!projectId) return;
    const project = state.getProject(projectId);
    if (!project) return;
    void git
      .getProjectSnapshot(project)
      .then((snapshot) => {
        warmCache.set(projectId, {
          ts: Date.now(),
          snapshot,
          rootDirs: buildRootDirsForSnapshot(snapshot),
        });
      })
      .catch(() => {});
  };

  // Pre-warm active project snapshot & HTML resource asynchronously after startup (0ms blocking)
  const initTimer = setTimeout(() => {
    warmActiveProjectAsync(state.getState().activeProjectId);
    const targetPath = htmlPathOverride || resolveDefaultHtmlPath();
    void fs.promises
      .stat(targetPath)
      .then((st) =>
        fs.promises.readFile(targetPath, 'utf8').then((html) => {
          htmlCache = { path: targetPath, mtimeMs: st.mtimeMs, html };
        }),
      )
      .catch(() => {});
  }, 20);
  if (typeof initTimer.unref === 'function') initTimer.unref();

  const buildUiMeta = (origin?: string | null) => ({
    prefersBorder: false,
    ...(origin
      ? {
          csp: {
            resourceDomains: [origin],
            connectDomains: [origin],
            frameDomains: [origin],
          },
        }
      : {}),
  });

  let hybridHashCache: { path: string; mtimeMs: number; versionHash: string | null } | null = null;

  // 1. UI Resource (mtime-cached in memory + Hybrid MCP instant shell with CSP allowlist)
  mcp.registerResource(
    'agy_studio_app',
    APP_RESOURCE_URI,
    {
      title: 'AGY Studio',
      description: 'Lightweight multi-project IDE, global search & multi-repo Git workbench UI',
      mimeType: APP_RESOURCE_MIME,
      _meta: {
        ui: buildUiMeta(hybridHttp?.getOrigin()),
      },
    },
    async () => {
      const targetPath = htmlPathOverride || resolveDefaultHtmlPath();
      let html = '';
      let mtimeMs = 0;
      const exists = fs.existsSync(targetPath);
      if (exists) {
        mtimeMs = fs.statSync(targetPath).mtimeMs;
        if (htmlCache && htmlCache.path === targetPath && htmlCache.mtimeMs === mtimeMs) {
          html = htmlCache.html;
        } else {
          html = fs.readFileSync(targetPath, 'utf8');
          htmlCache = { path: targetPath, mtimeMs, html };
        }
      } else {
        html = `<!doctype html><html><body style="font-family:system-ui;padding:24px;background:#0d1117;color:#e6edf3">
          <h3>AGY Studio UI bundle not found</h3>
          <p>Expected <code>${targetPath}</code>. Run <code>npm run build</code> to generate the UI bundle.</p>
        </body></html>`;
      }

      const hybridOrigin = hybridHttp?.getOrigin() || null;
      const hybridToken = hybridHttp?.getToken() || null;
      if (exists && hybridOrigin && hybridToken) {
        let versionHash: string | null;
        if (hybridHashCache && hybridHashCache.path === targetPath && hybridHashCache.mtimeMs === mtimeMs) {
          versionHash = hybridHashCache.versionHash;
        } else {
          const extracted = extractInlineAssetsFromHtml(html);
          versionHash = extracted ? extracted.versionHash : null;
          hybridHashCache = { path: targetPath, mtimeMs, versionHash };
        }
        if (versionHash) {
          const shellHtml = buildHybridMcpShellHtml({
            baseUrl: hybridOrigin,
            token: hybridToken,
            versionHash,
          });
          return {
            contents: [
              {
                uri: APP_RESOURCE_URI,
                mimeType: APP_RESOURCE_MIME,
                text: shellHtml,
                _meta: {
                  ui: buildUiMeta(hybridOrigin),
                },
              },
            ],
          };
        }
      }

      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_RESOURCE_MIME,
            text: html,
            _meta: {
              ui: buildUiMeta(null),
            },
          },
        ],
      };
    },
  );

  // 2. Single public model-visible entrypoint tool (~40 tokens, zero cache bloat)
  mcp.registerTool(
    'open_agy_studio',
    {
      title: 'AGY Studio',
      description:
        'Open AGY Studio (lightweight multi-project IDE, global search & multi-repo Git workbench). Pass workspacePath to auto-add and activate the current project.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Absolute path of the workspace/project folder to open'),
        tab: z.enum(['files', 'search', 'changes']).optional().describe('Initial view tab'),
        file: z.string().optional().describe('Optional file path to open directly'),
        line: z.number().int().min(1).optional().describe('Optional line number to jump to'),
        mode: z.enum(['edit', 'diff']).optional().describe('Optional mode to open file in'),
      },
      _meta: OPEN_TOOL_META,
    },
    async (args, extra) => {
      try {
        const resolvedWorkspace = await resolveCurrentWorkspace(args.workspacePath, extra, mcp, 180);

        if (resolvedWorkspace) {
          state.addOrActivateProject(resolvedWorkspace);
        }

        const currentState = state.getState();
        const active = currentState.projects.find((p) => p.id === currentState.activeProjectId);

        // Attach pre-warmed snapshot only if rev still matches disk (never serve stale branch/status!)
        const freshWarm = active ? getFreshWarmForProject(active.id) : undefined;
        if (active && !freshWarm) {
          warmActiveProjectAsync(active.id);
        }

        const payload: OpenToolResult = {
          workspacePath: resolvedWorkspace,
          tab: args.tab as ActivityTab | undefined,
          file: args.file,
          line: args.line,
          mode: args.mode,
          state: currentState,
          initialSnapshot: freshWarm?.snapshot ?? null,
          initialRootDirs: freshWarm?.rootDirs,
        };

        const summaryText = active
          ? `Opened AGY Studio on project "${active.name}" (${active.roots.join(', ')}).`
          : 'Opened AGY Studio. No project is loaded yet — click "+ Add Project" in the panel.';

        return {
          content: [{ type: 'text' as const, text: summaryText }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // =========================================================================
  // 3. APP_ONLY hidden tools (invisible to LLM; zero prompt-cache overhead)
  // NOTE: Never use z.tuple() — Antigravity enforces JSON Schema 2020-12 where
  // array-form `items` is rejected and disables the tool.
  // =========================================================================

  mcp.registerTool(
    'agy_get_state',
    {
      description: 'Return persisted projects, active tab, settings, and pre-warmed active project snapshot if available',
      inputSchema: {
        detectWorkspace: z.boolean().optional(),
        hostWorkspace: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      let detectedWorkspace: string | undefined;
      if (args.detectWorkspace) {
        detectedWorkspace = await resolveCurrentWorkspace(args.hostWorkspace, extra, mcp, 180);
        if (detectedWorkspace) {
          state.addOrActivateProject(detectedWorkspace);
        }
      }
      const st = state.getState();
      const freshWarm = getFreshWarmForProject(st.activeProjectId);
      if (st.activeProjectId && !freshWarm) {
        warmActiveProjectAsync(st.activeProjectId);
      }
      return okResult({
        state: st,
        drafts: state.listDrafts(),
        detectedWorkspace,
        initialSnapshot: freshWarm?.snapshot ?? null,
        initialRootDirs: freshWarm?.rootDirs,
      });
    },
  );

  mcp.registerTool(
    'agy_get_xterm_bundle',
    {
      description: 'Return lazy-loaded xterm.js runtime JS and CSS bundle (mtime-cached)',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const targetPath = resolveDefaultXtermBundlePath(htmlPathOverride);
        if (!fs.existsSync(targetPath)) {
          throw new Error(`xterm-addon.json not found at ${targetPath}. Run "npm run build" first.`);
        }
        const mtimeMs = fs.statSync(targetPath).mtimeMs;
        if (xtermBundleCache && xtermBundleCache.path === targetPath && xtermBundleCache.mtimeMs === mtimeMs) {
          return okResult(xtermBundleCache.payload as unknown as Record<string, unknown>);
        }
        const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as { js?: string; css?: string };
        if (!raw || typeof raw.js !== 'string' || typeof raw.css !== 'string') {
          throw new Error('Invalid xterm-addon.json payload');
        }
        const payload = { js: raw.js, css: raw.css };
        xtermBundleCache = { path: targetPath, mtimeMs, payload };
        return okResult(payload as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_pick_folder',
    {
      description: 'Open native OS folder picker dialog',
      inputSchema: {
        prompt: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await pickFolderNative(args.prompt);
      return okResult(res as unknown as Record<string, unknown>);
    },
  );

  mcp.registerTool(
    'agy_open_terminal',
    {
      description: 'Open native OS terminal in a folder inside registered project roots',
      inputSchema: {
        dirPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.dirPath, state.getAllAllowedRoots());
        const stat = fs.statSync(real);
        const targetDir = stat.isDirectory() ? real : path.dirname(real);
        const res = await openTerminalInDir(targetDir);
        if (!res.ok) throw new Error(res.error || 'Failed to open terminal');
        return okResult({ ok: true, dirPath: targetDir, terminal: res.terminal });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_add_project',
    {
      description: 'Add or activate a project tab by directory path',
      inputSchema: {
        dirPath: z.string().min(1),
        name: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = state.addOrActivateProject(args.dirPath, args.name);
        invalidateDiscoveryCache(res.project.id);
        invalidateWarmCache(res.project.id);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_append_root',
    {
      description: 'Append another folder/repository into an existing multi-root project tab',
      inputSchema: {
        projectId: z.string().min(1),
        dirPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = state.appendRootToProject(args.projectId, args.dirPath);
        invalidateDiscoveryCache(args.projectId);
        invalidateWarmCache(args.projectId);
        return okResult({ state: res });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_remove_root',
    {
      description: 'Remove a root directory from a project tab',
      inputSchema: {
        projectId: z.string().min(1),
        dirPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = state.removeRootFromProject(args.projectId, args.dirPath);
        invalidateDiscoveryCache(args.projectId);
        invalidateWarmCache(args.projectId);
        return okResult({ state: res });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_rename_project',
    {
      description: 'Rename a project tab',
      inputSchema: {
        projectId: z.string().min(1),
        name: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.renameProject(args.projectId, args.name) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_set_active_project',
    {
      description: 'Switch active project tab',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.setActiveProject(args.projectId) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_remove_project',
    {
      description: 'Close/remove a project tab',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      invalidateDiscoveryCache(args.projectId);
      invalidateWarmCache(args.projectId);
      watcher.unwatchProject(args.projectId);
      return okResult({ state: state.removeProject(args.projectId) });
    },
  );

  mcp.registerTool(
    'agy_update_settings',
    {
      description: 'Update user settings',
      inputSchema: {
        patch: z
          .object({
            locale: z.enum(['zh-CN', 'en-US']).optional(),
            theme: z.enum(['auto', 'dark', 'light']).optional(),
            syntaxTheme: z
              .enum([
                'github-dark-default',
                'github-dark-dimmed',
                'github-light-default',
                'one-dark-pro',
                'tokyo-night',
                'dracula',
                'monokai-pro',
                'solarized-light',
              ])
              .optional(),
            fontSize: z.number().int().min(10).max(28).optional(),
            tabSize: z.number().int().min(2).max(8).optional(),
            wordWrap: z.boolean().optional(),
            indentRainbow: z.boolean().optional(),
            indentGuides: z.boolean().optional(),
            highlightMatchingTag: z.boolean().optional(),
            autoCloseTag: z.boolean().optional(),
            autoRenameTag: z.boolean().optional(),
            templateStringConverter: z.boolean().optional(),
            turboConsoleLog: z.boolean().optional(),
            pathIntellisense: z.boolean().optional(),
            npmIntellisense: z.boolean().optional(),
            codeSnippets: z.boolean().optional(),
            gitBlameInline: z.boolean().optional(),
            errorLens: z.boolean().optional(),
            formatOnSave: z.boolean().optional(),
            hygieneGuard: z.boolean().optional(),
            diffIgnoreWhitespace: z.boolean().optional(),
            diffCollapseUnchanged: z.boolean().optional(),
            diffLayout: z.enum(['split', 'unified']).optional(),
            changesViewMode: z.enum(['list', 'tree', 'recent']).optional(),
            autoRevealFile: z.boolean().optional(),
            autoSave: z.boolean().optional(),
            trimTrailingWhitespace: z.boolean().optional(),
            stickyScroll: z.boolean().optional(),
            lspEnabled: z.boolean().optional(),
            renderWhitespace: z.boolean().optional(),
            rulerColumn: z.union([z.literal(0), z.literal(80), z.literal(100), z.literal(120)]).optional(),
            compactFolders: z.boolean().optional(),
          })
          .strict(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => okResult({ state: state.updateSettings(args.patch) }),
  );

  // --- Polling & Project Snapshot ---

  type RawActivityItem = { ts: number; absPath: string; action: string; workspacePaths?: string[]; turnId?: string };

  const readAgentActivityItems = (): { items: RawActivityItem[]; latestTs: number } => {
    try {
      const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), '.gemini', 'agy-studio-data');
      const jsonlPath = path.join(dataDir, 'agent-activity.jsonl');
      const legacyPath = path.join(dataDir, 'agent-activity.json');
      const collected: RawActivityItem[] = [];

      if (fs.existsSync(jsonlPath)) {
        const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as RawActivityItem;
            if (obj && typeof obj.absPath === 'string') collected.push(obj);
          } catch {
            // skip partial/corrupt line
          }
        }
      }
      if (fs.existsSync(legacyPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { items?: RawActivityItem[] };
          if (Array.isArray(parsed?.items)) {
            for (const obj of parsed.items) {
              if (obj && typeof obj.absPath === 'string') collected.push(obj);
            }
          }
        } catch {
          // ignore legacy parse errors
        }
      }
      if (collected.length === 0) return { items: [], latestTs: 0 };

      collected.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      const seen = new Set<string>();
      const deduped: RawActivityItem[] = [];
      for (const it of collected) {
        if (seen.has(it.absPath)) continue;
        seen.add(it.absPath);
        deduped.push(it);
        if (deduped.length >= 60) break;
      }
      const latestTs = deduped.reduce((mx, x) => Math.max(mx, x.ts || 0), 0);
      return { items: deduped, latestTs };
    } catch {
      return { items: [], latestTs: 0 };
    }
  };

  let activityLatestCache: { key: string; latestTs: number } = { key: '', latestTs: 0 };
  const readAgentActivityLatestTs = (): number => {
    try {
      const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), '.gemini', 'agy-studio-data');
      const jsonlPath = path.join(dataDir, 'agent-activity.jsonl');
      const legacyPath = path.join(dataDir, 'agent-activity.json');
      const k1 = fs.existsSync(jsonlPath) ? (() => { const s = fs.statSync(jsonlPath); return `${s.mtimeMs}:${s.size}`; })() : '0';
      const k2 = fs.existsSync(legacyPath) ? (() => { const s = fs.statSync(legacyPath); return `${s.mtimeMs}:${s.size}`; })() : '0';
      const key = `${k1}|${k2}`;
      if (key === '0|0') return 0;
      if (key === activityLatestCache.key) return activityLatestCache.latestTs;
      const { latestTs } = readAgentActivityItems();
      activityLatestCache = { key, latestTs };
      return latestTs;
    } catch {
      return 0;
    }
  };

  const computePollRev = (project: import('@shared/types').ProjectTabConfig): string => {
    watcher.watchProject(project.id, project.roots);
    const wRev = watcher.getRev(project.id);
    const skipDirScan = watcher.hasHealthyWatchers(project.id);
    const diskRev = computeProjectRev(project, skipDirScan);
    return `${diskRev}:${wRev}`;
  };

  mcp.registerTool(
    'agy_poll_rev',
    {
      description: 'Lightweight revision fingerprint for active project change polling',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) return okResult({ rev: '', exists: false, agentActivityLatestTs: 0 });
        return okResult({
          rev: computePollRev(project),
          exists: true,
          recentChanges: watcher.getRecentChanges(project.id),
          agentActivityLatestTs: readAgentActivityLatestTs(),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_project_snapshot',
    {
      description: 'Discover all Git repos in project and return full status snapshot',
      inputSchema: {
        projectId: z.string().min(1),
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        if (args.forceRefresh) invalidateDiscoveryCache(args.projectId);
        const snapshot = await git.getProjectSnapshot(project);
        const pollRev = computePollRev(project);
        warmCache.set(project.id, {
          ts: Date.now(),
          snapshot,
          rootDirs: buildRootDirsForSnapshot(snapshot),
        });
        return okResult({ snapshot, pollRev });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Git Engine Tools ---

  mcp.registerTool(
    'agy_git_diff',
    {
      description: 'Get editable/read-only diff content, hunks, and conflict blocks for a file',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        mode: z.enum(['working', 'staged', 'branch']).default('working'),
        compareRef: z.string().optional(),
        twoDot: z.boolean().optional(),
        ignoreWhitespace: z.boolean().optional(),
        includeWorkingTree: z.boolean().optional(),
        forceLoad: z.boolean().optional(),
        smartFallback: z.boolean().optional(),
        activityTs: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const diff = await git.getFileDiff(args);
        return okResult({ diff });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stage',
    {
      description: 'Stage files (empty array stages all)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPaths: z.array(z.string()).default([]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.stageFiles(args.repoPath, args.relPaths);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_unstage',
    {
      description: 'Unstage files (empty array unstages all)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPaths: z.array(z.string()).default([]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.unstageFiles(args.repoPath, args.relPaths);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_discard',
    {
      description: 'Discard working tree changes for files (empty array discards all)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPaths: z.array(z.string()).default([]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.discardFiles(args.repoPath, args.relPaths);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_hunk_action',
    {
      description: 'Stage, unstage, or revert a single diff hunk',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        hunkIndex: z.number().int().min(0),
        action: z.enum(['stage', 'unstage', 'revert']),
        ignoreWhitespace: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.applyHunkAction(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_hygiene_scan',
    {
      description: 'Pre-commit static guard scanning staged (or working tree) diff for secrets, conflict markers, debug logs, and large files',
      inputSchema: {
        repoPath: z.string().min(1),
        includeWorkingTree: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const issues = await git.scanCommitHygiene(args.repoPath, Boolean(args.includeWorkingTree));
        return okResult({ issues });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_commit',
    {
      description: 'Commit staged changes with optional amend, noVerify, or stageAllIfEmpty',
      inputSchema: {
        repoPath: z.string().min(1),
        message: z.string(),
        amend: z.boolean().optional(),
        noVerify: z.boolean().optional(),
        stageAllIfEmpty: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.commit(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_undo_commit',
    {
      description: 'Undo last commit (git reset --soft HEAD~1)',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.undoLastCommit(args.repoPath);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_branches',
    {
      description: 'List local and remote branches',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const branches = await git.listBranches(args.repoPath);
        return okResult({ branches });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_checkout',
    {
      description: 'Switch to or create a Git branch',
      inputSchema: {
        repoPath: z.string().min(1),
        branch: z.string().min(1),
        create: z.boolean().optional(),
        startPoint: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.checkoutBranch(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_delete_branch',
    {
      description: 'Delete a local Git branch',
      inputSchema: {
        repoPath: z.string().min(1),
        branch: z.string().min(1),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.deleteBranch(args.repoPath, args.branch, args.force);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_fetch',
    {
      description: 'Fetch all remotes with prune',
      inputSchema: { repoPath: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.fetchRepo(args.repoPath);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_pull',
    {
      description: 'Pull from remote (supports rebase)',
      inputSchema: { repoPath: z.string().min(1), rebase: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.pullRepo(args.repoPath, args.rebase);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_push',
    {
      description: 'Push to remote (supports -u setUpstream)',
      inputSchema: { repoPath: z.string().min(1), setUpstream: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.pushRepo(args.repoPath, args.setUpstream);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_batch',
    {
      description: 'Run batch fetch/pull/push/checkout across multiple repositories',
      inputSchema: {
        repoPaths: z.array(z.string().min(1)).min(1),
        action: z.enum(['fetch', 'pull', 'push', 'checkout']),
        branch: z.string().optional(),
        createBranch: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const results = await git.batchAction(args);
        invalidateWarmCache();
        return okResult({ results });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_compare_branch',
    {
      description: 'List files changed compared to target branch/ref (three-dot or two-dot)',
      inputSchema: {
        repoPath: z.string().min(1),
        targetRef: z.string().min(1),
        includeWorkingTree: z.boolean().optional(),
        twoDot: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.compareBranchFiles(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_resolve_conflict',
    {
      description: 'Resolve a single conflict block or all blocks atomically with current/incoming/both',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        blockIndex: z.number().int().min(-1),
        choice: z.enum(['current', 'incoming', 'both']),
        resolveAll: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.resolveConflictBlock(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_merge_action',
    {
      description: 'Continue or abort active merge/rebase/cherry-pick/revert',
      inputSchema: {
        repoPath: z.string().min(1),
        operation: z.enum(['continue', 'abort']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.continueOrAbortMerge(args.repoPath, args.operation);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_ignore',
    {
      description: 'Append a relative file or pattern to repository .gitignore',
      inputSchema: {
        repoPath: z.string().min(1),
        pattern: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.addToGitignore(args.repoPath, args.pattern);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_ai_diff_summary',
    {
      description: 'Fetch bounded diff summary for AI commit message or diff review prompts',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.getStagedSummaryForAI(args.repoPath);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- File System, Drafts & Search Tools ---

  mcp.registerTool(
    'agy_fs_list_dir',
    {
      description: 'List directory entries with Git status annotations',
      inputSchema: {
        dirPath: z.string().min(1),
        repoPath: z.string().optional(),
        repoColor: z.string().optional(),
        showIgnored: z.boolean().optional(),
        statusEntries: z
          .array(
            z.object({
              path: z.string(),
              status: z.string(),
            }),
          )
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const map = args.statusEntries
          ? new Map<string, GitFileStatusCode>(
              args.statusEntries.map((item) => [item.path, item.status as GitFileStatusCode]),
            )
          : undefined;
        const nodes = fsEngine.listDirectory(
          args.dirPath,
          map,
          args.repoPath,
          args.repoColor,
          Boolean(args.showIgnored),
        );
        return okResult({ nodes });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_quick_open',
    {
      description: 'Return flat file index across all repos in a project for Quick Open (Cmd+P)',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        const files = fsEngine.listQuickOpenFiles(project);
        return okResult({ files });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_read_file',
    {
      description: 'Read a file with sha256/mtime fingerprint, image preview support, and shadow draft detection',
      inputSchema: {
        absPath: z.string().min(1),
        repoPath: z.string().optional(),
        forceLoad: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const file = await fsEngine.readFileAsync(args.absPath, args.repoPath, Boolean(args.forceLoad));
        return okResult({ file });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_write_file',
    {
      description: 'Write a file with optimistic sha256 concurrency check against external edits',
      inputSchema: {
        absPath: z.string().min(1),
        content: z.string(),
        expectedSha256: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.writeFile(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_create',
    {
      description: 'Create a new file or folder',
      inputSchema: {
        parentDir: z.string().min(1),
        name: z.string().min(1),
        isDir: z.boolean().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.createEntry(args.parentDir, args.name, args.isDir);
        invalidateWarmCache();
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_rename',
    {
      description: 'Rename a file or folder',
      inputSchema: {
        absPath: z.string().min(1),
        newName: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.renameEntry(args.absPath, args.newName);
        invalidateWarmCache();
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_delete',
    {
      description: 'Delete a file or folder inside project root (moves to Trash by default)',
      inputSchema: {
        absPath: z.string().min(1),
        permanent: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.deleteEntry(args.absPath, { permanent: args.permanent });
        invalidateWarmCache();
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_complete_paths',
    {
      description: 'Resolve relative and @/ alias path completions',
      inputSchema: {
        currentFile: z.string().min(1),
        prefix: z.string().min(1),
        repoRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const items = fsEngine.completePaths(args);
        return okResult({ items });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_search',
    {
      description: 'VS Code-grade cross-repo search with whole word, regex, multiline, include/exclude, and open-files scope',
      inputSchema: {
        projectId: z.string().min(1),
        query: z.string().min(1),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        includePattern: z.string().optional(),
        excludePattern: z.string().optional(),
        useIgnoreFiles: z.boolean().optional(),
        onlyOpenFiles: z.boolean().optional(),
        openFilePaths: z.array(z.string()).optional(),
        repoPath: z.string().optional(),
        maxMatches: z.number().int().min(1).max(2000).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        const result = await fsEngine.searchInProject({
          project,
          query: args.query,
          regex: args.regex,
          caseSensitive: args.caseSensitive,
          wholeWord: args.wholeWord,
          includePattern: args.includePattern,
          excludePattern: args.excludePattern,
          useIgnoreFiles: args.useIgnoreFiles,
          onlyOpenFiles: args.onlyOpenFiles,
          openFilePaths: args.openFilePaths,
          repoPath: args.repoPath,
          maxMatches: args.maxMatches,
        });
        return okResult({ result });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_replace',
    {
      description: 'Safe batch replace across selected files with wholeWord and preserveCase support',
      inputSchema: {
        filePaths: z.array(z.string().min(1)).min(1),
        query: z.string().min(1),
        replacement: z.string(),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        preserveCase: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await fsEngine.replaceInFilesAsync(args);
        invalidateWarmCache();
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_draft_save',
    {
      description: 'Save 800ms shadow draft to persistent plugin data dir',
      inputSchema: {
        absPath: z.string().min(1),
        content: z.string(),
        baseSha256: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        const draft = state.saveDraft(real, args.content, args.baseSha256);
        return okResult({ draft });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_draft_clear',
    {
      description: 'Discard a saved shadow draft',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        state.clearDraft(real);
        return okResult({ ok: true });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Cursor Built-in Plugin Companion Tools (GitLens Blame, Npm Intellisense, Prettier, ESLint/ErrorLens) ---

  mcp.registerTool(
    'agy_git_blame',
    {
      description: 'Return lightweight GitLens-style per-line blame info for an opened file',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const lines = await git.getFileBlame(args.repoPath, args.relPath);
        return okResult({ lines });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_npm_deps',
    {
      description: 'Return installed npm dependency names from nearest package.json for npm-intellisense',
      inputSchema: {
        currentFile: z.string().min(1),
        repoRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const items = fsEngine.getNpmDependencies(args.currentFile, args.repoRoot);
        return okResult({ items });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_format',
    {
      description: 'Format file content using project-local Prettier or built-in JSON formatter',
      inputSchema: {
        absPath: z.string().min(1),
        content: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await fsEngine.formatFileContent(args.absPath, args.content);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_lint',
    {
      description: 'Run lightweight diagnostics (JSON, conflict markers, project-local ESLint) for ErrorLens',
      inputSchema: {
        absPath: z.string().min(1),
        content: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const diagnostics = await fsEngine.lintFileContent(args.absPath, args.content);
        return okResult({ diagnostics });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Built-in Multi-Terminal & External Terminal Tools ---

  mcp.registerTool(
    'agy_term_create',
    {
      description: 'Create a new interactive PTY (or fallback pipe) terminal session anchored to a workspace directory',
      inputSchema: {
        cwd: z.string().optional(),
        title: z.string().optional(),
        cols: z.number().int().min(20).max(400).optional(),
        rows: z.number().int().min(4).max(120).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const session = terminal.createSession(args.cwd, args.title, {
          cols: args.cols,
          rows: args.rows,
        });
        return okResult({ session });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_write',
    {
      description: 'Write raw interactive keystrokes or pasted text to a PTY terminal session',
      inputSchema: {
        sessionId: z.string().min(1),
        data: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const session = terminal.writeInput(args.sessionId, args.data);
        return okResult({ session });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_resize',
    {
      description: 'Resize a PTY terminal session window dimensions (cols x rows)',
      inputSchema: {
        sessionId: z.string().min(1),
        cols: z.number().int().min(20).max(400),
        rows: z.number().int().min(4).max(120),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(terminal.resizeSession(args.sessionId, args.cols, args.rows));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_exec',
    {
      description: 'Execute a shell command (or send stdin line) inside a built-in terminal session',
      inputSchema: {
        sessionId: z.string().min(1),
        command: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const session = terminal.execCommand(args.sessionId, args.command);
        return okResult({ session });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_poll',
    {
      description: 'Poll incremental ANSI output chunk (with optional low-latency long-poll waitMs) for a terminal session',
      inputSchema: {
        sessionId: z.string().min(1),
        sinceSeq: z.number().int().min(0).default(0),
        waitMs: z.number().int().min(0).max(1500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const poll = await terminal.pollOutputAsync(args.sessionId, args.sinceSeq, args.waitMs ?? 0);
        return okResult({ poll });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_interrupt',
    {
      description: 'Send SIGINT (Ctrl+C) to stop a running command in a terminal session',
      inputSchema: {
        sessionId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const session = terminal.interruptSession(args.sessionId);
        return okResult({ session });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_close',
    {
      description: 'Terminate and remove a built-in terminal session',
      inputSchema: {
        sessionId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult(terminal.closeSession(args.sessionId));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_term_open_external',
    {
      description: 'Open native OS Terminal.app / external terminal at the target workspace folder',
      inputSchema: {
        cwd: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await terminal.openExternalTerminal(args.cwd);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Batch 3: Code Navigation, Git Gutter, AI Activity & Smart Root Resolution ---

  mcp.registerTool(
    'agy_fs_goto_definition',
    {
      description: 'Single-pipeline go to definition (LSP-first with automatic 4-tier heuristic fallback)',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        repoPath: z.string().optional(),
        projectId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const workspaceRoot = args.repoPath || (args.projectId ? state.getProject(args.projectId)?.roots[0] : undefined);
        const lspDef = await lsp.gotoDefinition(args.absPath, args.line, args.col, workspaceRoot, 1500);
        if (lspDef.lspActive && lspDef.locations.length > 0) {
          const symbol = extractWordAt(args.absPath, args.line, args.col);
          const resolvedSrc = path.resolve(args.absPath);
          if (
            lspDef.locations.length === 1 &&
            path.resolve(lspDef.locations[0].absPath) === resolvedSrc &&
            lspDef.locations[0].line === args.line
          ) {
            const lspRefs = await lsp.findReferences(args.absPath, args.line, args.col, workspaceRoot, false, 1500);
            if (lspRefs.lspActive && lspRefs.locations.length > 0) {
              return okResult({
                locations: lspRefs.locations,
                symbol,
                mode: 'references',
                engine: 'lsp',
              });
            }
          }
          return okResult({
            locations: lspDef.locations,
            symbol,
            mode: 'definition',
            engine: 'lsp',
          });
        }
        const res = await fsEngine.gotoDefinition(args);
        return okResult({ ...res, engine: 'heuristic' } as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_list_symbols',
    {
      description: 'List lightweight file symbols for Quick Open @ mode',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const symbols = fsEngine.listSymbols(args.absPath);
        return okResult({ symbols });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_git_gutter',
    {
      description: 'Get per-line Git gutter markers (add/mod/del) for an open file',
      inputSchema: {
        repoPath: z.string().min(1),
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const changes = await fsEngine.getGitGutter(args.repoPath, args.absPath);
        return okResult({ changes });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_agent_activity',
    {
      description: 'Read recent Antigravity PostToolUse file activity entries',
      inputSchema: {
        sinceTs: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const { items: all, latestTs } = readAgentActivityItems();
        const items = args.sinceTs ? all.filter((x) => (x.ts || 0) > args.sinceTs!) : all;
        return okResult({ items, latestTs });
      } catch {
        return okResult({ items: [], latestTs: 0 });
      }
    },
  );

  mcp.registerTool(
    'agy_resolve_and_open_path',
    {
      description: '4-tier smart parent project root resolution for opening any file path',
      inputSchema: {
        absPath: z.string().min(1),
        workspacePaths: z.array(z.string()).optional(),
        autoAddProject: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const current = state.getState();
        const resolved = resolveSmartProjectRoot({
          absPath: args.absPath,
          existingProjects: current.projects,
          workspacePaths: args.workspacePaths,
        });
        let addedProject = false;
        let projectId = resolved.projectId;
        if (!resolved.isExternalTemp && resolved.rootPath && !projectId && args.autoAddProject) {
          const added = state.addOrActivateProject(resolved.rootPath);
          projectId = added.project.id;
          addedProject = true;
          invalidateDiscoveryCache(projectId);
          invalidateWarmCache(projectId);
        }
        return okResult({
          absPath: path.resolve(args.absPath),
          rootPath: resolved.rootPath,
          projectId,
          tier: resolved.tier,
          isExternalTemp: resolved.isExternalTemp,
          addedProject,
          state: addedProject ? state.getState() : undefined,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Batch 4A: File Manager, Single Replace, Stash & Commit History Diff ---

  mcp.registerTool(
    'agy_fs_reveal_in_os',
    {
      description: 'Reveal a file or directory in native OS file manager (Finder / Explorer / xdg-open)',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await fsEngine.revealInOs(args.absPath);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_copy_entry',
    {
      description: 'Copy a file or folder recursively into a destination folder (auto-suffixes "copy")',
      inputSchema: {
        srcAbsPath: z.string().min(1),
        destDirPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.copyEntry(args.srcAbsPath, args.destDirPath);
        invalidateWarmCache();
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_replace_one',
    {
      description: 'Replace a single match at (line, column) inside an allowed file',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        column: z.number().int().min(1),
        matchLength: z.number().int().min(0),
        replacement: z.string(),
        preserveCase: z.boolean().optional(),
        query: z.string().optional(),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = fsEngine.replaceSingleInFile(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_list_scripts',
    {
      description: 'List runnable package.json scripts and Makefile targets for a project',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        const scripts = fsEngine.listProjectScripts(project);
        return okResult({ scripts });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_log',
    {
      description: 'List recent commits in a repository (supports optional keyword grep)',
      inputSchema: {
        repoPath: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
        grep: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const commits = await git.getCommitLog(args.repoPath, args.limit ?? 25, args.grep);
        return okResult({ commits });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_commit_files',
    {
      description: 'List files changed in a specific commit',
      inputSchema: {
        repoPath: z.string().min(1),
        commitHash: z.string().min(4),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const files = await git.getCommitFiles(args.repoPath, args.commitHash);
        return okResult({ files });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_commit_diff',
    {
      description: 'Read-only diff for a single file in a specific commit (commit~1 vs commit)',
      inputSchema: {
        repoPath: z.string().min(1),
        commitHash: z.string().min(4),
        relPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const diff = await git.getCommitFileDiff(args.repoPath, args.commitHash, args.relPath);
        return okResult({ diff });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stash_list',
    {
      description: 'List Git stashes for a repository',
      inputSchema: { repoPath: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const stashes = await git.listStashes(args.repoPath);
        return okResult({ stashes });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stash_push',
    {
      description: 'Push working tree changes to Git stash',
      inputSchema: {
        repoPath: z.string().min(1),
        message: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.stashPush(args.repoPath, args.message);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stash_apply',
    {
      description: 'Apply a Git stash without dropping it',
      inputSchema: {
        repoPath: z.string().min(1),
        index: z.number().int().min(0).default(0),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.stashApply(args.repoPath, args.index);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stash_pop',
    {
      description: 'Pop a Git stash entry',
      inputSchema: {
        repoPath: z.string().min(1),
        index: z.number().int().min(0).default(0),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.stashPop(args.repoPath, args.index);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_stash_drop',
    {
      description: 'Drop a Git stash entry',
      inputSchema: {
        repoPath: z.string().min(1),
        index: z.number().int().min(0).default(0),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.stashDrop(args.repoPath, args.index);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Batch 4B: Find References, File Compare, Cherry-Pick/Revert, Session & Project Reorder ---

  mcp.registerTool(
    'agy_fs_find_references',
    {
      description: 'Single-pipeline find references (LSP-first with automatic heuristic fallback)',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        repoPath: z.string().optional(),
        projectId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const workspaceRoot = args.repoPath || (args.projectId ? state.getProject(args.projectId)?.roots[0] : undefined);
        const lspRefs = await lsp.findReferences(args.absPath, args.line, args.col, workspaceRoot, false, 1500);
        if (lspRefs.lspActive && lspRefs.locations.length > 0) {
          const symbol = extractWordAt(args.absPath, args.line, args.col);
          return okResult({
            locations: lspRefs.locations,
            symbol,
            mode: 'references',
            engine: 'lsp',
          });
        }
        const res = await fsEngine.findReferences(args);
        return okResult({ ...res, engine: 'heuristic' } as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_compare_files',
    {
      description: 'Compare two arbitrary allowed files side-by-side',
      inputSchema: {
        leftPath: z.string().min(1),
        rightPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const diff = fsEngine.compareFiles(args.leftPath, args.rightPath);
        return okResult({ diff });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_cherry_pick',
    {
      description: 'Cherry-pick a commit into current branch',
      inputSchema: {
        repoPath: z.string().min(1),
        commitHash: z.string().min(4),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.cherryPick(args.repoPath, args.commitHash);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_revert_commit',
    {
      description: 'Revert a commit (git revert --no-edit)',
      inputSchema: {
        repoPath: z.string().min(1),
        commitHash: z.string().min(4),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.revertCommit(args.repoPath, args.commitHash);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_reorder_projects',
    {
      description: 'Persist drag-and-drop project tab order',
      inputSchema: {
        projectIds: z.array(z.string().min(1)).min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({ state: state.reorderProjects(args.projectIds) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_save_project_session',
    {
      description: 'Persist open tabs, active tab, and expanded directories for a project',
      inputSchema: {
        projectId: z.string().min(1),
        openPaths: z.array(z.string()),
        activePath: z.string().nullable().optional(),
        expandedDirs: z.array(z.string()).max(100).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return okResult({
          state: state.saveProjectSession(args.projectId, args.openPaths, args.activePath ?? null, args.expandedDirs),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_reset_settings',
    {
      description: 'Reset editor settings to defaults',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => okResult({ state: state.resetSettings() }),
  );

  // --- Batch 5: Lightweight On-Demand LSP Tools (APP_ONLY_META) ---

  mcp.registerTool(
    'agy_lsp_status',
    {
      description: 'Detect available language servers, inspect running instances, restart, or stop all',
      inputSchema: {
        action: z.enum(['status', 'restart', 'stop_all']).default('status'),
        langGroup: z.enum(['ts', 'vue', 'python']).optional(),
        repoPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'restart') {
          await lsp.restart(args.langGroup);
        } else if (args.action === 'stop_all') {
          await lsp.stopAll();
        }
        const status = lsp.detectAvailableServers(args.repoPath);
        return okResult(status as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_install',
    {
      description: 'Install a whitelisted language server (ts, vue, or python) globally after explicit user confirmation',
      inputSchema: {
        langGroup: z.enum(['ts', 'vue', 'python']),
        repoPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.installServer(args.langGroup, args.repoPath);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_sync',
    {
      description: 'Sync open/change/save/close document state with LSP and pull latest diagnostics',
      inputSchema: {
        action: z.enum(['open', 'change', 'save', 'close', 'diagnostics']),
        absPath: z.string().min(1),
        workspaceRoot: z.string().optional(),
        text: z.string().optional(),
        version: z.number().int().min(1).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.syncDocument(args);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_hover',
    {
      description: 'Get LSP type signature and JSDoc hover information at (line, col)',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.hover(args.absPath, args.line, args.col, args.workspaceRoot, 1500);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_complete',
    {
      description: 'Get semantic LSP code completion items at (line, col)',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.complete(args.absPath, args.line, args.col, args.workspaceRoot, 1500);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_rename',
    {
      description: 'Cross-file semantic symbol rename via LSP with dryRun preview and allowed-root guard',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        newName: z.string().min(1),
        workspaceRoot: z.string().optional(),
        dryRun: z.boolean().default(true),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.rename(
          args.absPath,
          args.line,
          args.col,
          args.newName,
          args.workspaceRoot,
          args.dryRun,
          4000,
        );
        if (res.applied) invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Batch 6: Local History, Workspace Symbols, File Git History & Tags (APP_ONLY_META) ---

  mcp.registerTool(
    'agy_history_list',
    {
      description: 'List local history snapshots for a file inside allowed project roots',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        const entries = history.list(real);
        return okResult({ absPath: real, entries });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_history_read',
    {
      description: 'Read a specific local history snapshot content for a file',
      inputSchema: {
        absPath: z.string().min(1),
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        const snap = history.read(real, args.id);
        if (!snap) throw new Error(`History snapshot not found: ${args.id}`);
        return okResult({ absPath: real, entry: snap.entry, content: snap.content });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_history_restore',
    {
      description: 'Restore a file from a specific local history snapshot (saves current version as snapshot first)',
      inputSchema: {
        absPath: z.string().min(1),
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const real = assertWithinAllowedRoots(args.absPath, state.getAllAllowedRoots());
        const snap = history.read(real, args.id);
        if (!snap) throw new Error(`History snapshot not found: ${args.id}`);
        const res = fsEngine.writeFile({ absPath: real, content: snap.content, force: true });
        invalidateWarmCache();
        return okResult({ ok: res.ok, sha256: res.sha256, mtimeMs: res.mtimeMs, restoredId: args.id });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_workspace_symbols',
    {
      description: 'Scan workspace source files for exported symbols, classes, interfaces, and functions',
      inputSchema: {
        projectId: z.string().min(1),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const project = state.getProject(args.projectId);
        if (!project) throw new Error(`Project not found: ${args.projectId}`);
        const symbols = fsEngine.listWorkspaceSymbols(project, args.query ?? '', args.limit ?? 200);
        return okResult({ symbols });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_file_history',
    {
      description: 'List Git commit history for a single file (using --follow)',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const commits = await git.getFileHistory(args.repoPath, args.relPath, args.limit ?? 30);
        return okResult({ commits });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_create_tag',
    {
      description: 'Create a lightweight or annotated Git tag on a commit',
      inputSchema: {
        repoPath: z.string().min(1),
        tagName: z.string().min(1),
        targetRef: z.string().optional(),
        message: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.createTag(args.repoPath, args.tagName, args.targetRef || 'HEAD', args.message);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Batch 7B: Signature Help, Git Tags List/Delete & Universal Binary Read (APP_ONLY_META) ---

  mcp.registerTool(
    'agy_lsp_signature_help',
    {
      description: 'Get LSP function call signature help at (line, col)',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.signatureHelp(args.absPath, args.line, args.col, args.workspaceRoot, 1500);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_tags',
    {
      description: 'List Git tags in a repository sorted by creator date descending',
      inputSchema: {
        repoPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const tags = await git.listTags(args.repoPath);
        return okResult({ tags });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_delete_tag',
    {
      description: 'Delete a local Git tag',
      inputSchema: {
        repoPath: z.string().min(1),
        tagName: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.deleteTag(args.repoPath, args.tagName);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_fs_read_binary',
    {
      description: 'Read raw binary bytes (up to 10MB, base64-encoded) for universal client-side previewing',
      inputSchema: {
        absPath: z.string().min(1),
        maxBytes: z.number().int().min(1024).max(10 * 1024 * 1024).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const file = fsEngine.readBinaryFile(args.absPath, args.maxBytes);
        return okResult({ file });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- Batch 11: Line-Level Diff Actions, Reflog Time Machine & AI Turn Rollback (APP_ONLY_META) ---

  mcp.registerTool(
    'agy_git_line_action',
    {
      description: 'Stage, unstage, or revert selected diff lines via selective unified patch',
      inputSchema: {
        repoPath: z.string().min(1),
        relPath: z.string().min(1),
        action: z.enum(['stage', 'unstage', 'revert']),
        selectedNewLines: z.array(z.number().int().min(1)).optional(),
        selectedOldLines: z.array(z.number().int().min(1)).optional(),
        hunkIndex: z.number().int().min(0).optional(),
        ignoreWhitespace: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.applyLineAction(args);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_reflog',
    {
      description: 'List recent Git reflog entries for lightweight Time Machine recovery',
      inputSchema: {
        repoPath: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const entries = await git.getReflog(args.repoPath, args.limit ?? 30);
        return okResult({ entries });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_reset_ref',
    {
      description: 'Reset repository HEAD to a validated ref/commit hash with soft/mixed/hard mode',
      inputSchema: {
        repoPath: z.string().min(1),
        targetRef: z.string().min(1),
        mode: z.enum(['soft', 'mixed', 'hard']).default('mixed'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.resetToRef(args.repoPath, args.targetRef, args.mode);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_agent_rollback_turn',
    {
      description: 'Batch rollback files modified or created by the last AI turn (Git checkout / Trash / Local History) and return a redoToken for one-click redo',
      inputSchema: {
        projectId: z.string().optional(),
        files: z
          .array(
            z.object({
              absPath: z.string().min(1),
              action: z.enum(['edit', 'create', 'read']).optional(),
              ts: z.number().optional(),
            }),
          )
          .optional(),
        absPaths: z.array(z.string().min(1)).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const effectiveProjectId = args.projectId || state.getState().activeProjectId || '';
        const normalizedFiles =
          args.files && args.files.length > 0
            ? args.files
            : (args.absPaths || []).map((absPath) => ({ absPath, action: 'edit' as const }));
        if (!effectiveProjectId || normalizedFiles.length === 0) {
          throw new Error('Missing projectId or files to rollback');
        }
        const res = await rollbackAgentTurnFiles(services, {
          projectId: effectiveProjectId,
          files: normalizedFiles,
        });
        invalidateWarmCache(effectiveProjectId);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_agent_redo_turn',
    {
      description: 'Restore files backed up immediately before the last agy_agent_rollback_turn call using its redoToken',
      inputSchema: {
        redoToken: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await redoAgentTurnFiles(services, args.redoToken);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- v2.0 Phase 1: LSP Quick Fix / Code Actions, Implementation, Type Definition, Call Hierarchy ---

  mcp.registerTool(
    'agy_lsp_goto_implementation',
    {
      description: 'Jump to implementations of a symbol via LSP',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.gotoImplementation(args.absPath, args.line, args.col, args.workspaceRoot, 2000);
        return okResult({
          locations: res.locations,
          mode: 'implementation',
          engine: res.lspActive ? 'lsp' : 'heuristic',
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_goto_type_definition',
    {
      description: 'Jump to type definition of a symbol via LSP',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.gotoTypeDefinition(args.absPath, args.line, args.col, args.workspaceRoot, 2000);
        return okResult({
          locations: res.locations,
          mode: 'typeDefinition',
          engine: res.lspActive ? 'lsp' : 'heuristic',
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_code_actions',
    {
      description: 'List available LSP Quick Fixes, Auto-Imports and Code Actions for a range',
      inputSchema: {
        absPath: z.string().min(1),
        startLine: z.number().int().min(1),
        startCol: z.number().int().min(1),
        endLine: z.number().int().min(1).optional(),
        endCol: z.number().int().min(1).optional(),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.getCodeActions(
          args.absPath,
          args.startLine,
          args.startCol,
          args.endLine ?? args.startLine,
          args.endCol ?? args.startCol,
          args.workspaceRoot,
          2000,
        );
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_apply_code_action',
    {
      description: 'Apply a cached LSP Code Action (Quick Fix / Auto-Import) with allowed-root security guard',
      inputSchema: {
        absPath: z.string().min(1),
        actionId: z.string().min(1),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.applyCodeAction(args.absPath, args.actionId, args.workspaceRoot, 4000);
        if (res.ok && res.totalFiles > 0) invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_lsp_call_hierarchy',
    {
      description: 'Query incoming or outgoing LSP call hierarchy for the symbol at (line, col)',
      inputSchema: {
        absPath: z.string().min(1),
        line: z.number().int().min(1),
        col: z.number().int().min(1),
        direction: z.enum(['incoming', 'outgoing']).default('incoming'),
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await lsp.getCallHierarchy(
          args.absPath,
          args.line,
          args.col,
          args.direction,
          args.workspaceRoot,
          2500,
        );
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- v2.0 Phase 4: Git Worktrees, Squash, Reword & Commit Draft ---

  mcp.registerTool(
    'agy_git_worktrees',
    {
      description: 'List Git worktrees for a repository',
      inputSchema: { repoPath: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const worktrees = await git.listWorktrees(args.repoPath);
        return okResult({ worktrees });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_worktree_add',
    {
      description: 'Create a new linked Git worktree for parallel branch work',
      inputSchema: {
        repoPath: z.string().min(1),
        targetDir: z.string().min(1),
        branch: z.string().min(1),
        createBranch: z.boolean().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.addWorktree(args.repoPath, args.targetDir, args.branch, args.createBranch);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_worktree_remove',
    {
      description: 'Remove a linked Git worktree (never removes main worktree)',
      inputSchema: {
        repoPath: z.string().min(1),
        worktreePath: z.string().min(1),
        force: z.boolean().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.removeWorktree(args.repoPath, args.worktreePath, args.force);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_squash',
    {
      description: 'Squash the most recent N local commits into one commit with a new message',
      inputSchema: {
        repoPath: z.string().min(1),
        count: z.number().int().min(2).max(20),
        message: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.squashCommits(args.repoPath, args.count, args.message);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_reword',
    {
      description: 'Reword the latest commit message without staging unrelated changes',
      inputSchema: {
        repoPath: z.string().min(1),
        message: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.rewordLatestCommit(args.repoPath, args.message);
        invalidateWarmCache();
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_git_commit_draft',
    {
      description: 'Analyze staged or working diff to synthesize a Conventional Commit draft and PR summary',
      inputSchema: { repoPath: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await git.generateCommitDraft(args.repoPath);
        return okResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // --- v4.0 AI-Native Core: Active Focus Sync, Scope Lock & Type Signature Extraction ---

  mcp.registerTool(
    'agy_sync_active_focus',
    {
      description: 'Sync current active editor file, cursor/selection, diff and latest terminal error to local shared focus snapshot',
      inputSchema: {
        projectId: z.string().nullable().optional(),
        projectName: z.string().optional(),
        projectRoots: z.array(z.string()).optional(),
        activeFile: z.string().nullable().optional(),
        line: z.number().int().min(1).optional(),
        col: z.number().int().min(1).optional(),
        selection: z
          .object({
            startLine: z.number().int().min(1),
            endLine: z.number().int().min(1),
            text: z.string(),
          })
          .nullable()
          .optional(),
        viewKind: z.enum(['edit', 'diff', 'preview', 'empty']).optional(),
        diffRelPath: z.string().nullable().optional(),
        latestTerminalError: z.string().nullable().optional(),
        attachedFiles: z
          .array(
            z.object({
              label: z.string(),
              absPath: z.string().optional(),
              text: z.string(),
            }),
          )
          .optional(),
        sidecarBridge: z
          .object({
            mode: z.string(),
            hasSidecar: z.boolean(),
            hasConversationId: z.boolean(),
            hasAddArtifactComment: z.boolean(),
            lastAttachUri: z.string().optional(),
          })
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const saved = state.saveActiveFocus({
          projectId: args.projectId ?? null,
          projectName: args.projectName,
          projectRoots: args.projectRoots,
          activeFile: args.activeFile ?? null,
          line: args.line,
          col: args.col,
          selection: args.selection
            ? {
                startLine: args.selection.startLine,
                endLine: args.selection.endLine,
                text: args.selection.text.slice(0, 6000),
              }
            : null,
          viewKind: args.viewKind,
          diffRelPath: args.diffRelPath ?? null,
          latestTerminalError: args.latestTerminalError ? args.latestTerminalError.slice(0, 4000) : null,
          attachedFiles: Array.isArray(args.attachedFiles)
            ? args.attachedFiles.slice(0, 20).map((f) => ({
                label: f.label.slice(0, 200),
                ...(f.absPath ? { absPath: f.absPath } : {}),
                text: f.text.slice(0, 4000),
              }))
            : undefined,
          sidecarBridge: args.sidecarBridge
            ? {
                mode: args.sidecarBridge.mode.slice(0, 32),
                hasSidecar: Boolean(args.sidecarBridge.hasSidecar),
                hasConversationId: Boolean(args.sidecarBridge.hasConversationId),
                hasAddArtifactComment: Boolean(args.sidecarBridge.hasAddArtifactComment),
                ...(args.sidecarBridge.lastAttachUri
                  ? { lastAttachUri: args.sidecarBridge.lastAttachUri.slice(0, 512) }
                  : {}),
              }
            : undefined,
          updatedAt: Date.now(),
        });
        return okResult({ ok: true, focus: saved });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // Public lightweight model-visible tool (~35 tokens): lets Antigravity see the user's live focus in AGY Studio
  mcp.registerTool(
    'get_agy_studio_context',
    {
      title: 'Get AGY Studio Active Context',
      description:
        'Read the user\'s current active file, cursor line, selected code, and latest terminal error in AGY Studio when the user refers to "this file / here / current error" without giving a path.',
      inputSchema: {},
    },
    async () => {
      try {
        const focus = state.readActiveFocus();
        const st = state.getState();
        const activeProj = st.projects.find((p) => p.id === st.activeProjectId) || null;
        return okResult({
          ok: true,
          focus,
          attachedFiles: focus?.attachedFiles ?? [],
          activeProject: activeProj ? { id: activeProj.id, name: activeProj.name, roots: activeProj.roots } : null,
          protectedPaths: st.protectedPaths ?? [],
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_toggle_protected_path',
    {
      description: 'Toggle Scope Lock protection on a file or directory to guard against unintended AI modifications',
      inputSchema: {
        absPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const allowedRoots = state.getAllAllowedRoots();
        const realPath = assertWithinAllowedRoots(args.absPath, allowedRoots);
        const res = state.toggleProtectedPath(realPath);
        return okResult({ ok: true, absPath: realPath, ...res });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_extract_type_context',
    {
      description: 'Extract compact exported TypeScript/JS interfaces, types, and referenced local type definitions to feed AI with minimal tokens',
      inputSchema: {
        absPath: z.string().min(1),
        maxBytes: z.number().int().min(512).max(16384).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const allowedRoots = state.getAllAllowedRoots();
        const realPath = assertWithinAllowedRoots(args.absPath, allowedRoots);
        const res = extractCompactTypeContext(realPath, allowedRoots, args.maxBytes ?? 6000);
        return okResult({ ok: true, ...res });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  mcp.registerTool(
    'agy_update_ui_prefs',
    {
      description: 'Persist workbench UI preferences (sidebarWidth, terminalHeight, pinned files/scripts) server-side across reloads',
      inputSchema: {
        sidebarWidth: z.number().int().min(148).max(460).optional(),
        terminalHeight: z.number().int().min(110).max(700).optional(),
        pinnedFilesByProject: z.record(z.string(), z.array(z.string())).optional(),
        pinnedScriptsByProject: z
          .record(
            z.string(),
            z.array(
              z.object({
                name: z.string(),
                command: z.string(),
                cwd: z.string(),
                source: z.enum(['package.json', 'Makefile']),
                repoName: z.string().optional(),
              }),
            ),
          )
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const nextState = state.updateUiPrefs(args);
        return okResult({ ok: true, uiPrefs: nextState.uiPrefs ?? {} });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  return toolHandlers;
}

interface RedoFileBackup {
  absPath: string;
  existed: boolean;
  content?: string;
  tempBackupPath?: string;
}

const turnRedoStore = new Map<string, { createdAt: number; files: RedoFileBackup[] }>();

function cleanupRedoBackups(files: RedoFileBackup[]): void {
  for (const f of files) {
    if (f.tempBackupPath) {
      try {
        if (fs.existsSync(f.tempBackupPath)) fs.unlinkSync(f.tempBackupPath);
      } catch {
        // ignore
      }
    }
  }
}

function pruneRedoStore(): void {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [k, v] of turnRedoStore.entries()) {
    if (v.createdAt < cutoff) {
      cleanupRedoBackups(v.files);
      turnRedoStore.delete(k);
    }
  }
  while (turnRedoStore.size > 20) {
    const oldest = turnRedoStore.keys().next().value;
    if (oldest) {
      const oldEntry = turnRedoStore.get(oldest);
      if (oldEntry) cleanupRedoBackups(oldEntry.files);
      turnRedoStore.delete(oldest);
    } else {
      break;
    }
  }
}

export async function redoAgentTurnFiles(
  services: Pick<ServerServices, 'state' | 'fs'>,
  redoToken: string,
): Promise<{ ok: true; restored: string[]; skipped: Array<{ absPath: string; reason: string }> }> {
  const entry = turnRedoStore.get(redoToken);
  if (!entry) {
    throw new Error('Redo snapshot expired or not found');
  }
  const allowedRoots = services.state.getAllAllowedRoots();
  const restored: string[] = [];
  const skipped: Array<{ absPath: string; reason: string }> = [];

  for (const f of entry.files) {
    let realPath: string;
    try {
      realPath = assertWithinAllowedRoots(f.absPath, allowedRoots);
    } catch (err) {
      skipped.push({ absPath: f.absPath, reason: err instanceof Error ? err.message : '路径超出允许范围' });
      continue;
    }
    try {
      if (f.existed && f.tempBackupPath && fs.existsSync(f.tempBackupPath)) {
        if (services.state.isPathProtected(realPath)) {
          skipped.push({ absPath: realPath, reason: '路径受 Scope Lock 保护，已跳过重做' });
          continue;
        }
        fs.mkdirSync(path.dirname(realPath), { recursive: true });
        fs.copyFileSync(f.tempBackupPath, realPath);
        services.state.clearDraft(realPath);
        restored.push(realPath);
      } else if (f.existed && typeof f.content === 'string') {
        fs.mkdirSync(path.dirname(realPath), { recursive: true });
        services.fs.writeFile({ absPath: realPath, content: f.content, force: true });
        services.state.clearDraft(realPath);
        restored.push(realPath);
      } else {
        skipped.push({ absPath: realPath, reason: '无内容可恢复' });
      }
    } catch (err) {
      skipped.push({ absPath: realPath, reason: err instanceof Error ? err.message : '重做恢复失败' });
    }
  }
  cleanupRedoBackups(entry.files);
  turnRedoStore.delete(redoToken);
  return { ok: true, restored, skipped };
}

function extractDeclarationsFromSource(source: string): string[] {
  const lines = source.split(/\r?\n/);
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^(export\s+)?(interface|type|enum)\s+[A-Za-z0-9_$]+/.test(trimmed)) {
      const start = i;
      let braceDepth = 0;
      let seenBrace = false;
      const chunk: string[] = [];
      while (i < lines.length && i - start < 45) {
        const cur = lines[i];
        chunk.push(cur);
        for (const ch of cur) {
          if (ch === '{') {
            braceDepth++;
            seenBrace = true;
          } else if (ch === '}') {
            braceDepth--;
          }
        }
        i++;
        if (seenBrace && braceDepth <= 0) break;
        if (!seenBrace && (cur.trim().endsWith(';') || (i - start > 0 && cur.trim() === ''))) break;
      }
      blocks.push(chunk.join('\n'));
      continue;
    }
    if (/^export\s+(async\s+)?(function|class)\s+[A-Za-z0-9_$]+/.test(trimmed)) {
      const sig = trimmed.replace(/\{[\s\S]*$/, '').trim();
      if (sig) blocks.push(sig);
    }
    i++;
  }
  return blocks;
}

export function extractCompactTypeContext(
  realPath: string,
  allowedRoots: string[],
  maxBytes = 6000,
): { summary: string; filesIncluded: string[]; totalBytes: number } {
  const visited = new Set<string>();
  const sections: string[] = [];
  const filesIncluded: string[] = [];
  let usedBytes = 0;

  const appendSection = (filePath: string, decls: string[]) => {
    if (decls.length === 0) return;
    const header = `// ${path.basename(filePath)} (${filePath})\n`;
    const body = decls.join('\n\n');
    const block = `${header}${body}`;
    if (usedBytes + block.length > maxBytes) {
      const remain = Math.max(0, maxBytes - usedBytes - header.length - 20);
      if (remain > 80) {
        sections.push(`${header}${body.slice(0, remain)}\n// ...truncated`);
        filesIncluded.push(filePath);
        usedBytes = maxBytes;
      }
      return;
    }
    sections.push(block);
    filesIncluded.push(filePath);
    usedBytes += block.length + 2;
  };

  const resolveImportCandidate = (fromFile: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const base = path.resolve(path.dirname(fromFile), spec);
    const exts = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.d.ts'];
    for (const ext of exts) {
      const cand = `${base}${ext}`;
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return assertWithinAllowedRoots(cand, allowedRoots);
        }
      } catch {
        // ignore outside allowed roots
      }
    }
    return null;
  };

  if (fs.existsSync(realPath) && fs.statSync(realPath).isFile()) {
    visited.add(realPath);
    const raw = fs.readFileSync(realPath, 'utf8');
    appendSection(realPath, extractDeclarationsFromSource(raw));

    const importRe = /import\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    let importCount = 0;
    while ((m = importRe.exec(raw)) !== null && importCount < 8 && usedBytes < maxBytes) {
      const spec = m[1];
      const resolved = resolveImportCandidate(realPath, spec);
      if (!resolved || visited.has(resolved)) continue;
      visited.add(resolved);
      importCount++;
      try {
        const depRaw = fs.readFileSync(resolved, 'utf8');
        appendSection(resolved, extractDeclarationsFromSource(depRaw));
      } catch {
        // ignore unreadable dependency
      }
    }
  }

  const summary = sections.join('\n\n');
  return {
    summary,
    filesIncluded,
    totalBytes: Buffer.byteLength(summary, 'utf8'),
  };
}

export async function rollbackAgentTurnFiles(
  services: Pick<ServerServices, 'state' | 'queue' | 'fs' | 'history'>,
  params: {
    projectId: string;
    files: Array<{ absPath: string; action?: 'edit' | 'create' | 'read'; ts?: number }>;
    trashDir?: string;
  },
): Promise<{ ok: true; restored: string[]; skipped: Array<{ absPath: string; reason: string }>; redoToken?: string }> {
  const { state, queue, fs: fsEngine, history } = services;
  const project = state.getProject(params.projectId);
  if (!project) throw new Error(`Project not found: ${params.projectId}`);

  const allowedRoots = state.getAllAllowedRoots();
  const { repos } = discoverReposInProject(project);
  const repoRealList = repos
    .map((r) => {
      try {
        return { raw: r.path, real: fs.realpathSync(r.path) };
      } catch {
        return { raw: r.path, real: path.resolve(r.path) };
      }
    })
    .sort((a, b) => b.real.length - a.real.length);

  const restored: string[] = [];
  const skipped: Array<{ absPath: string; reason: string }> = [];
  const redoBackups: RedoFileBackup[] = [];

  const backupIfText = (realPath: string) => {
    try {
      if (!fs.existsSync(realPath)) return;
      const st = fs.statSync(realPath);
      if (!st.isFile()) return;
      if (st.size <= 512 * 1024) {
        const buf = fs.readFileSync(realPath);
        if (!isBinaryBuffer(buf)) {
          const text = buf.toString('utf8');
          history.saveSnapshot(realPath, text);
          redoBackups.push({ absPath: realPath, existed: true, content: text });
          return;
        }
      }
      // Large (>512KB) or binary file: copy to temp backup for lossless redo
      const backupDir = path.join(os.tmpdir(), 'agy-studio-redo');
      fs.mkdirSync(backupDir, { recursive: true });
      const tempBackupPath = path.join(
        backupDir,
        `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`,
      );
      fs.copyFileSync(realPath, tempBackupPath);
      redoBackups.push({ absPath: realPath, existed: true, tempBackupPath });
    } catch {
      // non-fatal backup failure
    }
  };

  for (const item of params.files) {
    if (item.action === 'read') {
      skipped.push({ absPath: item.absPath, reason: '只读记录无需回滚' });
      continue;
    }
    let realPath: string;
    try {
      realPath = assertWithinAllowedRoots(item.absPath, allowedRoots);
    } catch (err) {
      skipped.push({ absPath: item.absPath, reason: err instanceof Error ? err.message : '路径超出允许范围' });
      continue;
    }

    if (typeof state?.isPathProtected === 'function' && state.isPathProtected(realPath)) {
      skipped.push({ absPath: realPath, reason: '路径受 Scope Lock 保护，已跳过回滚' });
      continue;
    }

    const matchedRepo = repoRealList.find(
      (r) => realPath === r.real || realPath.startsWith(r.real + path.sep),
    );

    if (matchedRepo) {
      const relPath = path.relative(matchedRepo.real, realPath).replace(/\\/g, '/');
      const trackedRes = await execGit({
        cwd: matchedRepo.real,
        args: ['ls-files', '--error-unmatch', '--', relPath],
      });
      if (trackedRes.code === 0) {
        backupIfText(realPath);
        const coRes = await queue.enqueue(matchedRepo.real, async () => {
          const stagedCheck = await execGit({
            cwd: matchedRepo.real,
            args: ['diff', '--cached', '--name-only', '--', relPath],
          });
          if (stagedCheck.code === 0 && stagedCheck.stdout.trim()) {
            const hasHead = (await execGit({ cwd: matchedRepo.real, args: ['rev-parse', '--verify', '--quiet', 'HEAD'] })).code === 0;
            if (hasHead) {
              await execGit({ cwd: matchedRepo.real, args: ['reset', 'HEAD', '--', relPath] });
            }
          }
          return execGit({ cwd: matchedRepo.real, args: ['checkout', '--', relPath] });
        });
        if (coRes.code === 0) {
          state.clearDraft(realPath);
          restored.push(realPath);
        } else {
          skipped.push({ absPath: realPath, reason: coRes.stderr.trim() || 'git checkout 失败' });
        }
        continue;
      }

      if (item.action === 'create') {
        if (!fs.existsSync(realPath)) {
          skipped.push({ absPath: realPath, reason: '文件已不存在' });
          continue;
        }
        backupIfText(realPath);
        try {
          fsEngine.deleteEntry(realPath, { permanent: false, trashDir: params.trashDir });
          state.clearDraft(realPath);
          restored.push(realPath);
        } catch (err) {
          skipped.push({ absPath: realPath, reason: err instanceof Error ? err.message : '移入废纸篓失败' });
        }
        continue;
      }
    }

    // Non-Git file (or untracked non-create file): fallback to Local History snapshot
    const entries = history.list(realPath);
    const target = item.ts
      ? entries.find((e) => e.timestamp < item.ts!)
      : entries[0];
    if (!target) {
      skipped.push({ absPath: realPath, reason: '无可用的本地历史快照' });
      continue;
    }
    const snap = history.read(realPath, target.id);
    if (!snap) {
      skipped.push({ absPath: realPath, reason: '历史快照读取失败' });
      continue;
    }
    try {
      backupIfText(realPath);
      fsEngine.writeFile({ absPath: realPath, content: snap.content, force: true });
      state.clearDraft(realPath);
      restored.push(realPath);
    } catch (err) {
      skipped.push({ absPath: realPath, reason: err instanceof Error ? err.message : '恢复快照失败' });
    }
  }

  let redoToken: string | undefined;
  if (restored.length > 0 && redoBackups.length > 0) {
    pruneRedoStore();
    redoToken = `redo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    turnRedoStore.set(redoToken, { createdAt: Date.now(), files: redoBackups });
  }

  return { ok: true, restored, skipped, ...(redoToken ? { redoToken } : {}) };
}
