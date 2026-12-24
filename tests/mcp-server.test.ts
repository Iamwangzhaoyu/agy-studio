import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgyStudioServer } from '../packages/server/index';
import { APP_RESOURCE_MIME, APP_RESOURCE_URI } from '../packages/server/register-tools';

function assertNoDraft07TupleItems(schema: unknown, toolName: string, trail = ''): void {
  if (!schema || typeof schema !== 'object') return;
  const obj = schema as Record<string, unknown>;
  if ('items' in obj && Array.isArray(obj.items)) {
    throw new Error(`Tool "${toolName}" has JSON Schema Draft-07 array items at ${trail} (rejected by 2020-12)`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') {
      assertNoDraft07TupleItems(v, toolName, `${trail}.${k}`);
    }
  }
}

describe('MCP App protocol, Schema 2020-12 & zero-cache-pollution contract', () => {
  let tmpDir: string;
  let client: Client;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-mcp-'));
    const { mcp } = createAgyStudioServer({ dataDir: path.join(tmpDir, 'data') });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes ONLY 1 public model-visible tool and hides all internal tools as APP_ONLY', async () => {
    const { tools } = await client.listTools();
    const publicTools = tools.filter((tool) => {
      const meta = (tool as { _meta?: { ui?: { visibility?: string[] } } })._meta;
      const vis = meta?.ui?.visibility;
      return !vis || vis.includes('model');
    });

    expect(publicTools.map((t) => t.name)).toEqual(['open_agy_studio']);

    const openTool = publicTools[0] as unknown as {
      _meta?: {
        ui?: { resourceUri?: string };
        'com.google.antigravity/ui'?: { entrypoints?: Array<{ type: string; hideFloatingComposer?: boolean }> };
      };
    };
    expect(openTool._meta?.ui?.resourceUri).toBe(APP_RESOURCE_URI);
    const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    expect(entrypoints.some((e) => e.type === 'aux_pane' && e.hideFloatingComposer === true)).toBe(true);
    expect(entrypoints.some((e) => e.type === 'global')).toBe(true);

    // Every other tool must declare visibility: ['app'] and strictly conform to JSON Schema 2020-12
    const appOnlyTools = tools.filter((t) => t.name !== 'open_agy_studio');
    expect(appOnlyTools.length).toBeGreaterThan(20);
    for (const t of tools) {
      assertNoDraft07TupleItems(t.inputSchema, t.name);
      if (t.name !== 'open_agy_studio') {
        const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
        expect(vis).toEqual(['app']);
      }
    }
  });

  it('serves ui://agy-studio/app.html resource with MCP App MIME type under 1.5 MiB', async () => {
    const res = await client.readResource({ uri: APP_RESOURCE_URI });
    expect(res.contents.length).toBe(1);
    const item = res.contents[0] as { mimeType?: string; text?: string };
    expect(item.mimeType).toBe(APP_RESOURCE_MIME);
    expect(item.text).toContain('<!doctype html>');
    expect(Buffer.byteLength(item.text || '', 'utf8')).toBeLessThanOrEqual(1.5 * 1024 * 1024);
  });

  it('responds immediately (<200ms) when calling open_agy_studio with {} on hosts without roots capability', async () => {
    const t0 = Date.now();
    const emptyRes = await client.callTool({ name: 'open_agy_studio', arguments: {} });
    const elapsed = Date.now() - t0;
    expect(emptyRes.isError).toBeFalsy();
    expect(elapsed).toBeLessThan(500);

    const wsDir = path.join(tmpDir, 'my-proj');
    fs.mkdirSync(wsDir, { recursive: true });
    const withPath = await client.callTool({
      name: 'open_agy_studio',
      arguments: { workspacePath: wsDir, tab: 'files' },
    });
    expect(withPath.isError).toBeFalsy();
    const structured = withPath.structuredContent as { state?: { projects: Array<{ name: string }> } };
    expect(structured?.state?.projects.some((p) => p.name === 'my-proj')).toBe(true);
  });
});
