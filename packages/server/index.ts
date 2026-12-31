import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import os from 'node:os';
import path from 'node:path';
import { FsEngine } from './fs-engine';
import { FsWatcher } from './fs-watcher';
import { GitEngine } from './git-engine';
import { HistoryEngine } from './history-engine';
import { LspEngine, type LspEngineOptions } from './lsp-engine';
import { RepoWriteQueue } from './queue';
import {
  registerAgyStudioCapabilities,
  type HybridHttpBinding,
  type RegisteredToolHandler,
  type ServerServices,
} from './register-tools';
import { startHybridMcpHttpServer, type HybridMcpHttpServerHandle } from './sidecar';
import { StateStore } from './state';
import { TerminalEngine } from './terminal-engine';

export interface CreateServerOptions {
  dataDir?: string;
  htmlPath?: string;
  lspOptions?: LspEngineOptions;
  hybridHttp?: HybridHttpBinding;
}

export function createAgyStudioServer(options: CreateServerOptions = {}): {
  mcp: McpServer;
  services: ServerServices;
  toolHandlers: Map<string, RegisteredToolHandler>;
} {
  const effectiveDataDir =
    options.dataDir || path.join(os.homedir(), '.gemini', 'agy-studio-data');
  const state = new StateStore(effectiveDataDir);
  const queue = new RepoWriteQueue();
  const git = new GitEngine(state, queue);
  const history = new HistoryEngine(effectiveDataDir);
  const fs = new FsEngine(state, history);
  const watcher = new FsWatcher();
  const terminal = new TerminalEngine(state);
  const lsp = new LspEngine(state, options.lspOptions);

  const mcp = new McpServer(
    {
      name: 'agy-studio',
      version: '1.2.0',
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  );

  const services: ServerServices = { state, queue, git, fs, terminal, lsp, watcher, history };
  const toolHandlers = registerAgyStudioCapabilities(
    mcp,
    services,
    options.htmlPath,
    options.hybridHttp,
  );
  return { mcp, services, toolHandlers };
}

function parseDataDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
    if (arg.startsWith('--data_dir=')) return arg.slice('--data_dir='.length);
    if ((arg === '--data-dir' || arg === '--data_dir') && argv[i + 1]) return argv[i + 1];
  }
  return process.env.AGY_STUDIO_DATA_DIR || process.env.AGY_GIT_DATA_DIR || undefined;
}

declare const __AGY_ENTRY_ROLE__: string | undefined;

const isDirectRun =
  (typeof __AGY_ENTRY_ROLE__ !== 'string' || __AGY_ENTRY_ROLE__ === 'mcp') &&
  process.argv[1] &&
  (process.argv[1].endsWith('server.mjs') || process.argv[1].endsWith('index.ts'));

if (isDirectRun) {
  void (async () => {
    const dataDir = parseDataDirArg(process.argv.slice(2));
    let serverBundle: ReturnType<typeof createAgyStudioServer> | null = null;
    let hybridHandle: HybridMcpHttpServerHandle | null = null;
    try {
      hybridHandle = await startHybridMcpHttpServer({
        services: () => serverBundle!.services,
        toolHandlers: () => serverBundle!.toolHandlers,
        dataDir,
      });
    } catch {
      // Fallback gracefully to classic inline MCP App resource if local loopback bind fails
      hybridHandle = null;
    }
    serverBundle = createAgyStudioServer({
      dataDir,
      ...(hybridHandle
        ? {
            hybridHttp: {
              getOrigin: () => hybridHandle!.baseUrl,
              getToken: () => hybridHandle!.token,
            },
          }
        : {}),
    });
    const { mcp, services } = serverBundle;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (hybridHandle) {
        void hybridHandle.close();
      }
      services.watcher.disposeAll();
      services.terminal.disposeAll();
      services.lsp.disposeAll();
    };
    process.on('beforeExit', cleanup);
    process.on('exit', cleanup);
    process.on('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });
    const transport = new StdioServerTransport();
    transport.onclose = cleanup;
    await mcp.connect(transport);
  })().catch((err) => {
    process.stderr.write(`[agy-studio] Fatal startup error: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}
