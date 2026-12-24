import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgyStudioServer } from '../packages/server/index';
import { StateStore } from '../packages/server/state';
import {
  absPathToUri,
  encodeLspMessage,
  LspEngine,
  parseLspFrames,
  uriToAbsPath,
} from '../packages/server/lsp-engine';

const MOCK_LSP_SCRIPT = `
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

const openedDocs = new Map();

function handle(msg) {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          completionProvider: { triggerCharacters: ['.'] },
          renameProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === 'textDocument/didOpen') {
    const td = msg.params.textDocument;
    openedDocs.set(td.uri, td.text);
    // Publish a diagnostic with multi-byte Chinese text
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: td.uri,
        diagnostics: [
          {
            range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
            severity: 1,
            source: 'mock-lsp',
            message: '类型错误：示例诊断',
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.contentChanges?.[0]?.text ?? '';
    openedDocs.set(uri, text);
    return;
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        uri,
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } },
      },
    });
    return;
  }
  if (msg.method === 'textDocument/references') {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } } },
        { uri, range: { start: { line: 1, character: 12 }, end: { line: 1, character: 20 } } },
      ],
    });
    return;
  }
  if (msg.method === 'textDocument/hover') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: { kind: 'markdown', value: '\`\`\`ts\\nconst greetMsg: string\\n\`\`\`\\n中文文档说明' },
      },
    });
    return;
  }
  if (msg.method === 'textDocument/completion') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        isIncomplete: false,
        items: [
          { label: 'greetMsg', kind: 6, detail: 'const greetMsg: string', documentation: '问候语' },
          { label: 'toUpperCase', kind: 2, detail: '() => string' },
        ],
      },
    });
    return;
  }
  if (msg.method === 'textDocument/rename') {
    const uri = msg.params.textDocument.uri;
    const newName = msg.params.newName;
    if (newName === '__OUT_OF_ROOT__') {
      const evilUri = 'file:///etc/hosts';
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          changes: {
            [evilUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }],
          },
        },
      });
      return;
    }
    if (newName === '__NODE_MODULES__') {
      const nmUri = uri.replace(/[^/]+$/, 'node_modules/pkg/index.ts');
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          changes: {
            [nmUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }],
          },
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        changes: {
          [uri]: [
            { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } }, newText: newName },
            { range: { start: { line: 1, character: 12 }, end: { line: 1, character: 20 } }, newText: newName },
          ],
        },
      },
    });
    return;
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep === -1) break;
    const header = buf.subarray(0, sep).toString('ascii');
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    const end = sep + 4 + len;
    if (buf.length < end) break;
    const body = buf.subarray(sep + 4, end).toString('utf8');
    buf = buf.subarray(end);
    try { handle(JSON.parse(body)); } catch {}
  }
});
`;

describe('LspEngine protocol framing, mock LSP E2E, LRU eviction, security & heuristic fallback', () => {
  let tmpDir: string;
  let mockScriptPath: string;
  let state: StateStore;
  let engine: LspEngine;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lsp-test-'));
    mockScriptPath = path.join(tmpDir, 'mock-lsp.cjs');
    fs.writeFileSync(mockScriptPath, MOCK_LSP_SCRIPT, 'utf8');
    state = new StateStore(path.join(tmpDir, 'state-data'));
    engine = new LspEngine(state, {
      maxProcesses: 2,
      customServerResolvers: {
        ts: () => ({ bin: process.execPath, args: [mockScriptPath], name: 'mock-ts-lsp' }),
        vue: () => ({ bin: process.execPath, args: [mockScriptPath], name: 'mock-vue-lsp' }),
        python: () => ({ bin: process.execPath, args: [mockScriptPath], name: 'mock-py-lsp' }),
      },
    });
  });

  afterEach(async () => {
    await engine.disposeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses partial, coalesced, and multi-byte UTF-8 LSP frames accurately by byte length', () => {
    const msg1 = { jsonrpc: '2.0', id: 1, result: { text: '你好世界 🚀 中文诊断' } };
    const msg2 = { jsonrpc: '2.0', id: 2, result: { ok: true } };
    const combined = Buffer.concat([encodeLspMessage(msg1), encodeLspMessage(msg2)]);

    // Split right in the middle of multi-byte UTF-8 payload
    const cut = 32;
    const partA = combined.subarray(0, cut);
    const partB = combined.subarray(cut);

    const firstPass = parseLspFrames(partA);
    expect(firstPass.messages).toHaveLength(0);
    expect(firstPass.rest.length).toBe(partA.length);

    const secondPass = parseLspFrames(Buffer.concat([firstPass.rest, partB]));
    expect(secondPass.messages).toHaveLength(2);
    expect(secondPass.rest.length).toBe(0);
    expect(secondPass.messages[0]).toEqual(msg1);
    expect(secondPass.messages[1]).toEqual(msg2);

    // URI roundtrip
    const testPath = path.join(tmpDir, '中文 dir', 'a.ts');
    expect(uriToAbsPath(absPathToUri(testPath))).toBe(path.resolve(testPath));
  });

  it('completes full Mock Stdio LSP lifecycle: sync, diagnostics, definition, references, hover, completion, rename', async () => {
    const ws = path.join(tmpDir, 'ws1');
    fs.mkdirSync(ws, { recursive: true });
    state.addOrActivateProject(ws);
    const file = path.join(ws, 'demo.ts');
    const source = 'const greetMsg = "hi";\nconsole.log(greetMsg);\n';
    fs.writeFileSync(file, source, 'utf8');

    const syncRes = await engine.syncDocument({
      action: 'open',
      absPath: file,
      workspaceRoot: ws,
      text: source,
      version: 1,
    });
    expect(syncRes.lspActive).toBe(true);
    expect(syncRes.langGroup).toBe('ts');

    // Wait briefly for mock publishDiagnostics notification
    await new Promise((r) => setTimeout(r, 80));
    const diagRes = await engine.syncDocument({
      action: 'diagnostics',
      absPath: file,
      workspaceRoot: ws,
    });
    expect(diagRes.lspActive).toBe(true);
    expect(diagRes.diagnostics.length).toBe(1);
    expect(diagRes.diagnostics[0].message).toContain('示例诊断');

    const defRes = await engine.gotoDefinition(file, 2, 14, ws);
    expect(defRes.lspActive).toBe(true);
    expect(defRes.locations[0].line).toBe(1);

    const refRes = await engine.findReferences(file, 1, 8, ws);
    expect(refRes.lspActive).toBe(true);
    expect(refRes.locations.length).toBe(2);

    const hoverRes = await engine.hover(file, 1, 8, ws);
    expect(hoverRes.found).toBe(true);
    expect(hoverRes.contents).toContain('greetMsg: string');

    const compRes = await engine.complete(file, 2, 14, ws);
    expect(compRes.lspActive).toBe(true);
    expect(compRes.items.some((i) => i.label === 'greetMsg')).toBe(true);

    // Dry-run rename must NOT mutate file
    const dry = await engine.rename(file, 1, 8, 'helloMsg', ws, true);
    expect(dry.ok).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.totalFiles).toBe(1);
    expect(dry.totalEdits).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe(source);

    // Apply rename mutates file cleanly
    const applied = await engine.rename(file, 1, 8, 'helloMsg', ws, false);
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('const helloMsg = "hi";\nconsole.log(helloMsg);\n');

    // Security: block out-of-root and node_modules rename targets
    const blockedRoot = await engine.rename(file, 1, 8, '__OUT_OF_ROOT__', ws, true);
    expect(blockedRoot.ok).toBe(false);

    const blockedNm = await engine.rename(file, 1, 8, '__NODE_MODULES__', ws, true);
    expect(blockedNm.ok).toBe(false);
  });

  it('enforces LRU max 2 concurrent LSP processes and releases all on disposeAll', async () => {
    const ws = path.join(tmpDir, 'ws-lru');
    fs.mkdirSync(ws, { recursive: true });
    state.addOrActivateProject(ws);
    const tsFile = path.join(ws, 'a.ts');
    const vueFile = path.join(ws, 'b.vue');
    const pyFile = path.join(ws, 'c.py');
    fs.writeFileSync(tsFile, 'const a = 1;\n');
    fs.writeFileSync(vueFile, '<template><div></div></template>\n');
    fs.writeFileSync(pyFile, 'x = 1\n');

    await engine.syncDocument({ action: 'open', absPath: tsFile, workspaceRoot: ws, text: 'const a = 1;\n', version: 1 });
    await engine.syncDocument({ action: 'open', absPath: vueFile, workspaceRoot: ws, text: '<template/>', version: 1 });
    expect(engine.getActiveCount()).toBe(2);

    // Opening 3rd language group evicts LRU (ts) so activeCount remains capped at 2
    await engine.syncDocument({ action: 'open', absPath: pyFile, workspaceRoot: ws, text: 'x = 1\n', version: 1 });
    expect(engine.getActiveCount()).toBe(2);

    await engine.disposeAll();
    expect(engine.getActiveCount()).toBe(0);
  });

  it('fuses LSP-first with automatic heuristic fallback in agy_fs_goto_definition & agy_fs_find_references', async () => {
    const ws = path.join(tmpDir, 'ws-mcp');
    fs.mkdirSync(ws, { recursive: true });
    const file = path.join(ws, 'calc.ts');
    fs.writeFileSync(file, 'export function calcSum(a: number) { return a + 1; }\nconst r = calcSum(2);\n', 'utf8');

    // Server with no LSP binaries available -> must gracefully fall back to heuristic
    const { mcp, services } = createAgyStudioServer({
      dataDir: path.join(tmpDir, 'data-fallback'),
      lspOptions: {
        customServerResolvers: {
          ts: () => null,
          vue: () => null,
          python: () => null,
        },
      },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'lsp-test', version: '1.0.0' });
    await Promise.all([mcp.connect(st), client.connect(ct)]);
    try {
      await client.callTool({ name: 'open_agy_studio', arguments: { workspacePath: ws } });
      const defRes = await client.callTool({
        name: 'agy_fs_goto_definition',
        arguments: { absPath: file, line: 2, col: 12, repoPath: ws },
      });
      const defData = defRes.structuredContent as { engine?: string; locations: Array<{ line: number }> };
      expect(defData.engine).toBe('heuristic');
      expect(defData.locations.length).toBeGreaterThan(0);
      expect(defData.locations[0].line).toBe(1);

      const refRes = await client.callTool({
        name: 'agy_fs_find_references',
        arguments: { absPath: file, line: 1, col: 18, repoPath: ws },
      });
      const refData = refRes.structuredContent as { engine?: string; locations: Array<{ line: number }> };
      expect(refData.engine).toBe('heuristic');
      expect(refData.locations.length).toBeGreaterThan(0);
    } finally {
      await services.lsp.disposeAll();
      await client.close();
    }
  });

  it('supports whitelisted one-click LSP installation with concurrency guard and post-install detection', async () => {
    let installed = false;
    const gate = { release: () => {} };

    const installEngine = new LspEngine(state, {
      customServerResolvers: {
        ts: () => (installed ? { bin: process.execPath, args: [mockScriptPath], name: 'vtsls' } : null),
        vue: () => null,
        python: () => null,
      },
      customInstaller: async (_langGroup) => {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
        installed = true;
        return { ok: true, output: 'added 42 packages' };
      },
    });

    try {
      expect(installEngine.detectAvailableServers().servers.find((s) => s.langGroup === 'ts')?.available).toBe(false);

      const firstPromise = installEngine.installServer('ts');
      // Concurrent install on same langGroup must be rejected cleanly
      const secondRes = await installEngine.installServer('ts');
      expect(secondRes.ok).toBe(false);
      expect(secondRes.error).toContain('正在安装中');

      gate.release();
      const firstRes = await firstPromise;
      expect(firstRes.ok).toBe(true);
      expect(firstRes.status.servers.find((s) => s.langGroup === 'ts')?.available).toBe(true);
    } finally {
      await installEngine.disposeAll();
    }
  });
});
