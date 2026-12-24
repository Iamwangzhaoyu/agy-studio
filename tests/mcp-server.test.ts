import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgyGitServer } from '../packages/server/index';
import { APP_RESOURCE_MIME, APP_RESOURCE_URI } from '../packages/server/register-tools';

describe('MCP App protocol & zero-cache-pollution contract', () => {
  let tmpDir: string;
  let client: Client;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-mcp-'));
    const { mcp } = createAgyGitServer({ dataDir: path.join(tmpDir, 'data') });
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

    expect(publicTools.map((t) => t.name)).toEqual(['open_agy_git']);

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

    // Every other tool must declare visibility: ['app']
    const appOnlyTools = tools.filter((t) => t.name !== 'open_agy_git');
    expect(appOnlyTools.length).toBeGreaterThan(20);
    for (const t of appOnlyTools) {
      const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
      expect(vis).toEqual(['app']);
    }
  });

  it('serves ui://agy-git/app.html resource with MCP App MIME type under 1.5 MiB', async () => {
    const res = await client.readResource({ uri: APP_RESOURCE_URI });
    expect(res.contents.length).toBe(1);
    const item = res.contents[0] as { mimeType?: string; text?: string };
    expect(item.mimeType).toBe(APP_RESOURCE_MIME);
    expect(item.text).toContain('<!doctype html>');
    expect(Buffer.byteLength(item.text || '', 'utf8')).toBeLessThanOrEqual(1.5 * 1024 * 1024);
  });

  it('supports calling open_agy_git with empty args {} and with workspacePath', async () => {
    const emptyRes = await client.callTool({ name: 'open_agy_git', arguments: {} });
    expect(emptyRes.isError).toBeFalsy();

    const wsDir = path.join(tmpDir, 'my-proj');
    fs.mkdirSync(wsDir, { recursive: true });
    const withPath = await client.callTool({
      name: 'open_agy_git',
      arguments: { workspacePath: wsDir, tab: 'files' },
    });
    expect(withPath.isError).toBeFalsy();
    const structured = withPath.structuredContent as { state?: { projects: Array<{ name: string }> } };
    expect(structured?.state?.projects.some((p) => p.name === 'my-proj')).toBe(true);
  });
});
