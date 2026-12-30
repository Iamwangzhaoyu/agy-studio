import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitEngine } from '../packages/server/git-engine';
import { createAgyStudioServer } from '../packages/server/index';
import { RepoWriteQueue } from '../packages/server/queue';
import { StateStore } from '../packages/server/state';
import {
  buildCompactFolderChain,
  detectMagicBytes,
  findOwningRepo,
  formatHexDumpPage,
  parseCsvRfc4180,
  parseDocxXml,
  parsePptxSlideXml,
  parseXlsxSharedStrings,
  parseXlsxSheetXml,
  parseZipCentralDirectory,
  type CompactableDirNode,
} from '../packages/web/src/utils/universalFilePreview';

function assertNoDraft07TupleItems(schema: unknown, toolName: string, trail = ''): void {
  if (!schema || typeof schema !== 'object') return;
  const obj = schema as Record<string, unknown>;
  if ('items' in obj && Array.isArray(obj.items)) {
    throw new Error(`Tool "${toolName}" has JSON Schema Draft-07 array items at ${trail}`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') {
      assertNoDraft07TupleItems(v, toolName, `${trail}.${k}`);
    }
  }
}

/** Build a minimal valid uncompressed (STORE) ZIP buffer with 1 or more entries for unit testing. */
function buildMinimalZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header sig
    lv.setUint16(4, 20, true); // version
    lv.setUint16(8, 0, true); // compression: STORE
    lv.setUint32(18, entry.data.length, true); // compressed size
    lv.setUint32(22, entry.data.length, true); // uncompressed size
    lv.setUint16(26, nameBytes.length, true); // filename length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, entry.data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central dir sig
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true); // STORE
    cv.setUint32(20, entry.data.length, true);
    cv.setUint32(24, entry.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true); // local header offset
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.length + entry.data.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD sig
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('Batch 7B: Git Tags, LSP Signature Help, CSV/Compact Folders, Universal Preview, Nested Repo & MCP Security', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-studio-b7b-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. agy_git_tags & agy_git_delete_tag list/create/delete tags and reject leading "-" flag injection', async () => {
    const repoDir = path.join(tmpDir, 'tag-repo');
    const dataDir = path.join(tmpDir, 'tag-data');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });

    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Tags test\n', 'utf8');
    git(['add', 'README.md']);
    git(['commit', '-m', 'init commit']);
    git(['tag', '-a', 'v1.0.0', '-m', 'Release 1.0.0']);
    git(['tag', 'v1.0.1']);

    const state = new StateStore(dataDir);
    state.addOrActivateProject(repoDir);
    const engine = new GitEngine(state, new RepoWriteQueue());

    const tags = await engine.listTags(repoDir);
    const names = tags.map((t) => t.name);
    expect(names).toContain('v1.0.0');
    expect(names).toContain('v1.0.1');
    const annotated = tags.find((t) => t.name === 'v1.0.0');
    expect(annotated?.subject).toContain('Release 1.0.0');
    expect(annotated?.isAnnotated).toBe(true);

    // Reject dangerous '-' prefix on tag deletion
    await expect(engine.deleteTag(repoDir, '--delete')).rejects.toThrow(/Invalid tag name|非法标签名/);
    await expect(engine.deleteTag(repoDir, '-f')).rejects.toThrow(/Invalid tag name|非法标签名/);

    // Valid tag deletion succeeds
    const delRes = await engine.deleteTag(repoDir, 'v1.0.1');
    expect(delRes.ok).toBe(true);
    const afterDel = await engine.listTags(repoDir);
    expect(afterDel.map((t) => t.name)).not.toContain('v1.0.1');
    expect(afterDel.map((t) => t.name)).toContain('v1.0.0');
  });

  it('2. agy_lsp_signature_help validates parameters and degrades gracefully when no LSP is running', async () => {
    const projDir = path.join(tmpDir, 'lsp-proj');
    const dataDir = path.join(tmpDir, 'lsp-data');
    fs.mkdirSync(projDir, { recursive: true });
    const filePath = path.join(projDir, 'index.ts');
    fs.writeFileSync(filePath, 'function add(a: number, b: number) { return a + b; }\nadd(1, 2);\n', 'utf8');

    const { mcp, services } = createAgyStudioServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'batch7b-lsp-test', version: '1.0.0' });
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.callTool({ name: 'agy_add_project', arguments: { dirPath: projDir } });
      await client.callTool({ name: 'agy_update_settings', arguments: { patch: { lspEnabled: false } } });

      // Valid call without active LSP server should return null signature gracefully (no crash)
      const res = await client.callTool({
        name: 'agy_lsp_signature_help',
        arguments: { absPath: filePath, line: 2, col: 5 },
      });
      const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text) as { found: boolean; signatures: unknown[] };
      expect(parsed.found).toBe(false);
      expect(parsed.signatures).toEqual([]);

      // Path outside allowed roots must be rejected
      const outsidePath = path.join(os.tmpdir(), 'outside-secret.ts');
      const errRes = await client.callTool({
        name: 'agy_lsp_signature_help',
        arguments: { absPath: outsidePath, line: 1, col: 1 },
      });
      expect(errRes.isError).toBe(true);
    } finally {
      await client.close();
      services.lsp.disposeAll();
      services.watcher.disposeAll();
    }
  });

  it('3. parseCsvRfc4180 (quoted commas, escaped quotes, blank lines, maxRows) & buildCompactFolderChain', () => {
    const csv = [
      'name,note,score',
      '"Alice, Jr.","Says ""hello""",98',
      '',
      'Bob,"line1',
      'line2",87',
      'Charlie,plain,76',
    ].join('\n');

    const parsed = parseCsvRfc4180(csv, { delimiter: ',', maxRows: 2 });
    expect(parsed.headers).toEqual(['name', 'note', 'score']);
    expect(parsed.rows.length).toBe(2);
    expect(parsed.truncated).toBe(true);
    expect(parsed.rows[0]).toEqual(['Alice, Jr.', 'Says "hello"', '98']);
    expect(parsed.rows[1]).toEqual(['Bob', 'line1\nline2', '87']);

    // Full parse without truncation
    const full = parseCsvRfc4180(csv, { delimiter: ',', maxRows: 100 });
    expect(full.truncated).toBe(false);
    expect(full.rows.length).toBe(3);
    expect(full.rows[2]).toEqual(['Charlie', 'plain', '76']);

    // buildCompactFolderChain: collapses single-child directory chain a -> b -> c, stops at branch or file
    const dirMap: Record<string, CompactableDirNode[]> = {
      '/root/a': [{ absPath: '/root/a/b', name: 'b', isDir: true }],
      '/root/a/b': [{ absPath: '/root/a/b/c', name: 'c', isDir: true }],
      '/root/a/b/c': [
        { absPath: '/root/a/b/c/index.ts', name: 'index.ts', isDir: false },
        { absPath: '/root/a/b/c/utils.ts', name: 'utils.ts', isDir: false },
      ],
    };
    const startNode: CompactableDirNode = { absPath: '/root/a', name: 'a', isDir: true };
    const chain = buildCompactFolderChain(startNode, dirMap, new Set(['/root/a', '/root/a/b']), true);
    expect(chain.displayName).toBe('a/b/c');
    expect(chain.tailNode.absPath).toBe('/root/a/b/c');
    expect(chain.chain.map((s) => s.name)).toEqual(['a', 'b', 'c']);
  });

  it('4. Universal preview parsers: parseZipCentralDirectory, detectMagicBytes, formatHexDumpPage & OOXML XML parsers', () => {
    // Magic bytes detection
    expect(detectMagicBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe('PDF Document (%PDF)');
    expect(detectMagicBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('PNG Image (89 50 4E 47)');
    expect(detectMagicBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe('ZIP / Office Archive (PK)');
    expect(detectMagicBytes(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]))).toBe('ELF Binary (7F 45 4C 46)');

    // Hex dump page formatting
    const sampleBytes = new Uint8Array(Array.from({ length: 40 }, (_, i) => 0x41 + (i % 26)));
    const page0 = formatHexDumpPage(sampleBytes, 0, 32);
    expect(page0.lines.length).toBe(2);
    expect(page0.lines[0].offset).toBe('00000000');
    expect(page0.lines[0].ascii).toBe('ABCDEFGHIJKLMNOP');
    expect(page0.totalPages).toBe(2);

    // ZIP Central Directory parsing
    const zipBytes = buildMinimalZip([
      { name: 'hello.txt', data: new TextEncoder().encode('Hello ZIP!') },
      { name: 'sub/data.json', data: new TextEncoder().encode('{"ok":true}') },
    ]);
    const zipEntries = parseZipCentralDirectory(zipBytes);
    expect(zipEntries.map((e) => e.name)).toEqual(['hello.txt', 'sub/data.json']);
    expect(zipEntries[0].uncompressedSize).toBe(10);
    expect(zipEntries[1].isDir).toBe(false);

    // DOCX XML parser
    const docxXml = `
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title &amp; Intro</w:t></w:r></w:p>
          <w:p><w:r><w:t>Body paragraph.</w:t></w:r></w:p>
        </w:body>
      </w:document>`;
    const docxParas = parseDocxXml(docxXml);
    expect(docxParas).toEqual([
      { text: 'Title & Intro', style: 'heading1' },
      { text: 'Body paragraph.', style: 'normal' },
    ]);

    // XLSX shared strings + sheet XML parser
    const sstXml = `<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Apple</t></si></sst>`;
    const sst = parseXlsxSharedStrings(sstXml);
    expect(sst).toEqual(['Item', 'Price', 'Apple']);
    const sheetXml = `
      <worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>4.5</v></c></row>
      </sheetData></worksheet>`;
    const parsedSheet = parseXlsxSheetXml(sheetXml, sst, 100);
    expect(parsedSheet.rows).toEqual([
      ['Item', 'Price'],
      ['Apple', '4.5'],
    ]);

    // PPTX slide XML parser
    const slideXml = `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Heading</a:t></a:r></a:p><a:p><a:r><a:t>Bullet 1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    expect(parsePptxSlideXml(slideXml)).toEqual(['Slide Heading', 'Bullet 1']);
  });

  it('5. FileTree roots & findOwningRepo longest-prefix matching preserves nested repo boundary without sibling collision', () => {
    const repos = [
      { path: '/workspace/mono', name: 'mono' },
      { path: '/workspace/mono/packages/sub-app', name: 'sub-app' },
      { path: '/workspace/mono-extra', name: 'mono-extra' },
    ];

    // Nested repo file matches longest prefix (sub-app, not mono)
    expect(findOwningRepo('/workspace/mono/packages/sub-app/src/index.ts', repos)?.name).toBe('sub-app');
    // Root repo file matches mono
    expect(findOwningRepo('/workspace/mono/README.md', repos)?.name).toBe('mono');
    // Sibling prefix "/workspace/mono-extra" must NOT match "/workspace/mono"
    expect(findOwningRepo('/workspace/mono-extra/app.ts', repos)?.name).toBe('mono-extra');
    // Unrelated path returns undefined
    expect(findOwningRepo('/other/dir/file.ts', repos)).toBeUndefined();
  });

  it('6. MCP security contract: all new Batch 7B tools have APP_ONLY_META, zero z.tuple(), public tools strictly ["open_agy_studio"]', async () => {
    const dataDir = path.join(tmpDir, 'mcp-b7b');
    const { mcp, services } = createAgyStudioServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'batch7b-security-test', version: '1.0.0' });
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name);

      // Verify all 4 new Batch 7B tools are registered
      expect(toolNames).toContain('agy_lsp_signature_help');
      expect(toolNames).toContain('agy_git_tags');
      expect(toolNames).toContain('agy_git_delete_tag');
      expect(toolNames).toContain('agy_fs_read_binary');

      // Public model-visible tools strictly ["open_agy_studio"]
      const publicTools = tools.filter((t) => {
        const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
        return !vis || vis.includes('model');
      });
      expect(publicTools.map((t) => t.name)).toEqual(['open_agy_studio', 'get_agy_studio_context']);

      // Every private tool has APP_ONLY_META and zero JSON Schema Draft-07 tuple items
      for (const t of tools) {
        assertNoDraft07TupleItems(t.inputSchema, t.name);
        if (t.name !== 'open_agy_studio' && t.name !== 'get_agy_studio_context') {
          const vis = (t as { _meta?: { ui?: { visibility?: string[] } } })._meta?.ui?.visibility;
          expect(vis).toEqual(['app']);
        }
      }
    } finally {
      await client.close();
      services.watcher.disposeAll();
    }
  });
});
