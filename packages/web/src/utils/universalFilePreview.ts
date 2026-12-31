/**
 * Pure TypeScript universal file preview, ZIP/Office (DOCX/XLSX/PPTX) parser,
 * RFC4180 CSV/TSV parser, Magic Bytes detector, Hex viewer formatter,
 * virtual scroll window calculator, and owning-repo / compact-folder helpers.
 * Zero third-party dependencies.
 */

export type FilePreviewCategory =
  | 'text'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'image'
  | 'svg'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'font'
  | 'zip'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'binary';

const TEXT_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte',
  '.py', '.pyi', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php',
  '.html', '.htm', '.xml', '.css', '.scss', '.sass', '.less', '.styl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env', '.properties', '.editorconfig',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.sql', '.graphql', '.gql', '.prisma', '.proto', '.dockerfile', '.makefile',
  '.txt', '.log', '.diff', '.patch', '.gitignore', '.npmrc', '.lock',
]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const FONT_EXTS = new Set(['.woff', '.woff2', '.ttf', '.otf']);
const ZIP_EXTS = new Set(['.zip', '.jar', '.epub', '.vsix', '.apk', '.ipa']);

export function getExt(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop()?.toLowerCase() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot);
}

export function detectFilePreviewCategory(fileName: string, mime?: string): FilePreviewCategory {
  const ext = getExt(fileName);
  const lowerMime = (mime || '').toLowerCase();
  if (ext === '.md' || ext === '.mdx') return 'markdown';
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (ext === '.json' || ext === '.jsonc' || ext === '.jsonl') return 'json';
  if (ext === '.svg' || lowerMime === 'image/svg+xml') return 'svg';
  if (IMAGE_EXTS.has(ext) || lowerMime.startsWith('image/')) return 'image';
  if (ext === '.pdf' || lowerMime === 'application/pdf') return 'pdf';
  if (AUDIO_EXTS.has(ext) || lowerMime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXTS.has(ext) || lowerMime.startsWith('video/')) return 'video';
  if (FONT_EXTS.has(ext) || lowerMime.startsWith('font/')) return 'font';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.pptx') return 'pptx';
  if (ZIP_EXTS.has(ext) || lowerMime.includes('zip')) return 'zip';
  if (TEXT_EXTS.has(ext) || lowerMime.startsWith('text/')) return 'text';
  const base = fileName.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (['dockerfile', 'makefile', 'license', 'readme', 'changelog', 'procfile'].includes(base)) {
    return 'text';
  }
  return 'binary';
}

export function isUniversalBinaryExt(fileName: string): boolean {
  const cat = detectFilePreviewCategory(fileName);
  // Images are handled by CodeEditor's CSP-safe data: URL image viewer (zoom/rotate/pan/checkerboard)
  return (
    cat === 'pdf' ||
    cat === 'audio' ||
    cat === 'video' ||
    cat === 'font' ||
    cat === 'zip' ||
    cat === 'docx' ||
    cat === 'xlsx' ||
    cat === 'pptx' ||
    cat === 'binary'
  );
}

export function uint8ArrayToDataUrl(bytes: Uint8Array, mime: string): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  const safeMime = mime && mime.includes('/') ? mime : 'application/octet-stream';
  return `data:${safeMime};base64,${btoa(binary)}`;
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// =========================================================================
// 1. RFC 4180 CSV / TSV Parser (supports quotes, escaped "", embedded newlines)
// =========================================================================

export interface CsvParseResult {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
  delimiter: ',' | '\t';
}

export function parseCsvRfc4180(
  text: string,
  options?: { delimiter?: ',' | '\t'; maxRows?: number },
): CsvParseResult {
  const delimiter: ',' | '\t' = options?.delimiter ?? ',';
  const maxRows = options?.maxRows ?? 500;
  const parsed: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let totalRows = 0;
  let truncated = false;

  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = clean.length;

  for (let i = 0; i < len; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < len && clean[i + 1] === '\n') {
        i++;
      }
      row.push(field);
      field = '';
      if (!(row.length === 1 && row[0] === '')) {
        totalRows++;
        if (parsed.length < maxRows + 1) {
          parsed.push(row);
        } else {
          truncated = true;
        }
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    totalRows++;
    if (parsed.length < maxRows + 1) {
      parsed.push(row);
    } else {
      truncated = true;
    }
  }

  if (parsed.length === 0) {
    return { headers: [], rows: [], totalRows: 0, truncated: false, delimiter };
  }
  const headers = parsed[0];
  const rows = parsed.slice(1);
  return {
    headers,
    rows,
    totalRows: Math.max(0, totalRows - 1),
    truncated,
    delimiter,
  };
}

// =========================================================================
// 2. Magic Bytes Detection & Hex Viewer Formatter
// =========================================================================

export function detectMagicBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return 'Empty file (0 bytes)';
  const hex = (n: number) =>
    Array.from(bytes.subarray(0, Math.min(n, bytes.length)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');
  const h4 = hex(4);
  const h8 = hex(8);
  if (h8.startsWith('89 50 4e 47 0d 0a 1a 0a')) return 'PNG Image (89 50 4E 47)';
  if (h4.startsWith('ff d8 ff')) return 'JPEG Image (FF D8 FF)';
  if (h4.startsWith('47 49 46 38')) return 'GIF Image (GIF8)';
  if (h4.startsWith('25 50 44 46')) return 'PDF Document (%PDF)';
  if (h4.startsWith('50 4b 03 04') || h4.startsWith('50 4b 05 06')) return 'ZIP / Office Archive (PK)';
  if (h4.startsWith('1f 8b 08')) return 'GZIP Archive (1F 8B)';
  if (h4.startsWith('7f 45 4c 46')) return 'ELF Binary (7F 45 4C 46)';
  if (h4.startsWith('cf fa ed fe') || h4.startsWith('fe ed fa cf') || h4.startsWith('ca fe ba be')) {
    return 'Mach-O / Java Class Binary';
  }
  if (h4.startsWith('4d 5a')) return 'PE/DOS Executable (MZ)';
  if (h4.startsWith('53 51 4c 69')) return 'SQLite Database (SQLite format 3)';
  if (h4.startsWith('00 61 73 6d')) return 'WebAssembly Module (\\0asm)';
  if (h4.startsWith('49 44 33') || h4.startsWith('ff fb')) return 'MP3 Audio';
  if (h4.startsWith('52 49 46 46')) return 'RIFF Container (WAV / WebP / AVI)';
  if (h4.startsWith('77 4f 46 46') || h4.startsWith('77 4f 46 32')) return 'WOFF / WOFF2 Font';
  return `Binary (${h8.toUpperCase()})`;
}

export interface HexLine {
  offset: string;
  hex: string;
  ascii: string;
}

export function formatHexDumpPage(
  bytes: Uint8Array,
  page = 0,
  pageSize = 4096,
): { lines: HexLine[]; totalPages: number; startOffset: number; endOffset: number } {
  const totalPages = Math.max(1, Math.ceil(bytes.length / pageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));
  const startOffset = safePage * pageSize;
  const endOffset = Math.min(bytes.length, startOffset + pageSize);
  const lines: HexLine[] = [];

  for (let off = startOffset; off < endOffset; off += 16) {
    const chunk = bytes.subarray(off, Math.min(off + 16, endOffset));
    const hexParts: string[] = [];
    let ascii = '';
    for (let i = 0; i < 16; i++) {
      if (i < chunk.length) {
        const b = chunk[i];
        hexParts.push(b.toString(16).padStart(2, '0'));
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
      } else {
        hexParts.push('  ');
        ascii += ' ';
      }
    }
    const left = hexParts.slice(0, 8).join(' ');
    const right = hexParts.slice(8, 16).join(' ');
    lines.push({
      offset: off.toString(16).padStart(8, '0'),
      hex: `${left}  ${right}`,
      ascii,
    });
  }
  return { lines, totalPages, startOffset, endOffset };
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string | null> {
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

// =========================================================================
// 3. Pure TS ZIP Parser (EOCD + Central Directory + DecompressionStream)
// =========================================================================

export interface ZipEntryInfo {
  name: string;
  compressionMethod: number; // 0 = stored, 8 = deflate
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDir: boolean;
}

export function parseZipCentralDirectory(bytes: Uint8Array): ZipEntryInfo[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory (EOCD) signature 0x06054b50 searching backward up to 65KB
  const minPos = Math.max(0, bytes.length - 65557);
  let eocdPos = -1;
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error('Invalid ZIP archive: EOCD signature not found');
  }

  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const MAX_ZIP_ENTRIES = 5000;
  const cappedEntries = Math.min(totalEntries, MAX_ZIP_ENTRIES);
  const entries: ZipEntryInfo[] = [];
  const decoder = new TextDecoder('utf-8');

  let pos = cdOffset;
  const cdEnd = Math.min(bytes.length, cdOffset + cdSize);

  for (let i = 0; i < cappedEntries && pos + 46 <= cdEnd; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) break;
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDir: name.endsWith('/'),
    });
    pos = nameEnd + extraLen + commentLen;
  }
  return entries;
}

const MAX_INFLATE_BYTES = 8 * 1024 * 1024;

async function inflateRawBytes(compressed: Uint8Array, maxOutputBytes = MAX_INFLATE_BYTES): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    void writer
      .write(copy)
      .then(() => writer.close())
      .catch(() => {
        // ignore abort/close errors when reader cancels early
      });
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxOutputBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`解压体积超过安全上限 (${formatByteSize(maxOutputBytes)})，已中止以防内存溢出`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  throw new Error('DecompressionStream is unavailable in this environment');
}

export async function extractZipEntryBytes(
  bytes: Uint8Array,
  entry: ZipEntryInfo,
  maxOutputBytes = MAX_INFLATE_BYTES,
): Promise<Uint8Array> {
  if (entry.uncompressedSize > maxOutputBytes) {
    throw new Error(`压缩包条目过大 (${formatByteSize(entry.uncompressedSize)})，超过预览安全上限`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lh = entry.localHeaderOffset;
  if (lh + 30 > bytes.length || view.getUint32(lh, true) !== 0x04034b50) {
    throw new Error(`Invalid local file header for ${entry.name}`);
  }
  const nameLen = view.getUint16(lh + 26, true);
  const extraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new Error(`Truncated ZIP entry: ${entry.name}`);
  }
  const slice = bytes.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return new Uint8Array(slice);
  }
  if (entry.compressionMethod === 8) {
    return inflateRawBytes(slice, maxOutputBytes);
  }
  throw new Error(`Unsupported ZIP compression method: ${entry.compressionMethod}`);
}

export async function extractZipEntryText(bytes: Uint8Array, entry: ZipEntryInfo): Promise<string> {
  const raw = await extractZipEntryBytes(bytes, entry);
  return new TextDecoder('utf-8').decode(raw);
}

// =========================================================================
// 4. Pure TS Office (DOCX / XLSX / PPTX) XML Extractors
// =========================================================================

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

export interface DocxParagraph {
  text: string;
  style?: 'heading1' | 'heading2' | 'heading3' | 'normal';
}

export function parseDocxXml(xml: string): DocxParagraph[] {
  const paragraphs: DocxParagraph[] = [];
  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const inner = pm[1];
    let style: DocxParagraph['style'] = 'normal';
    const stMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(inner);
    if (stMatch) {
      const v = stMatch[1].toLowerCase();
      if (v.includes('heading1') || v === 'title' || v === '1') style = 'heading1';
      else if (v.includes('heading2') || v === 'subtitle' || v === '2') style = 'heading2';
      else if (v.includes('heading3') || v === '3') style = 'heading3';
    }
    const texts: string[] = [];
    const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(inner)) !== null) {
      texts.push(decodeXmlEntities(tm[1]));
    }
    const combined = texts.join('').trim();
    if (combined) {
      paragraphs.push({ text: combined, style });
    }
  }
  return paragraphs;
}

export async function parseDocxFromBytes(bytes: Uint8Array): Promise<DocxParagraph[]> {
  const entries = parseZipCentralDirectory(bytes);
  const docEntry = entries.find((e) => e.name === 'word/document.xml');
  if (!docEntry) throw new Error('word/document.xml not found in DOCX');
  const xml = await extractZipEntryText(bytes, docEntry);
  return parseDocxXml(xml);
}

export interface XlsxSheetData {
  name: string;
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Z]/gi, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

export function parseXlsxSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(m[1])) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

export function parseXlsxSheetXml(
  xml: string,
  sharedStrings: string[],
  maxRows = 500,
): { rows: string[][]; totalRows: number; truncated: boolean } {
  const rows: string[][] = [];
  let totalRows = 0;
  let truncated = false;
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml)) !== null) {
    totalRows++;
    if (rows.length >= maxRows) {
      truncated = true;
      continue;
    }
    const rowCells: string[] = [];
    const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm: RegExpExecArray | null;
    while ((cm = cRe.exec(rm[1])) !== null) {
      const attrs = cm[1];
      const inner = cm[2];
      const rAttr = /\br="([A-Z]+\d+)"/i.exec(attrs);
      const tAttr = /\bt="([^"]+)"/i.exec(attrs);
      const colIdx = rAttr ? colRefToIndex(rAttr[1]) : rowCells.length;
      const cellType = tAttr ? tAttr[1] : '';
      let val = '';
      if (cellType === 'inlineStr') {
        const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(inner);
        val = tm ? decodeXmlEntities(tm[1]) : '';
      } else {
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const rawV = vm ? decodeXmlEntities(vm[1]) : '';
        if (cellType === 's') {
          const sIdx = Number(rawV);
          val = Number.isFinite(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : rawV;
        } else if (cellType === 'b') {
          val = rawV === '1' ? 'TRUE' : 'FALSE';
        } else {
          val = rawV;
        }
      }
      while (rowCells.length < colIdx) rowCells.push('');
      rowCells[colIdx] = val;
    }
    rows.push(rowCells);
  }
  return { rows, totalRows, truncated };
}

export async function parseXlsxFromBytes(bytes: Uint8Array, maxRows = 500): Promise<XlsxSheetData[]> {
  const entries = parseZipCentralDirectory(bytes);
  const ssEntry = entries.find((e) => e.name === 'xl/sharedStrings.xml');
  const sharedStrings = ssEntry ? parseXlsxSharedStrings(await extractZipEntryText(bytes, ssEntry)) : [];

  const wbEntry = entries.find((e) => e.name === 'xl/workbook.xml');
  const sheetNames: string[] = [];
  if (wbEntry) {
    const wbXml = await extractZipEntryText(bytes, wbEntry);
    const shRe = /<sheet\b[^>]*name="([^"]+)"/g;
    let sm: RegExpExecArray | null;
    while ((sm = shRe.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(sm[1]));
    }
  }

  const sheetEntries = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
    .sort((a, b) => {
      const na = Number(/sheet(\d+)\.xml/i.exec(a.name)?.[1] ?? 0);
      const nb = Number(/sheet(\d+)\.xml/i.exec(b.name)?.[1] ?? 0);
      return na - nb;
    });

  const sheets: XlsxSheetData[] = [];
  for (let i = 0; i < sheetEntries.length; i++) {
    const xml = await extractZipEntryText(bytes, sheetEntries[i]);
    const parsed = parseXlsxSheetXml(xml, sharedStrings, maxRows);
    sheets.push({
      name: sheetNames[i] || `Sheet ${i + 1}`,
      ...parsed,
    });
  }
  return sheets;
}

export interface PptxSlideData {
  index: number;
  lines: string[];
}

export function parsePptxSlideXml(xml: string): string[] {
  const lines: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(pm[1])) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    const line = parts.join('').trim();
    if (line) lines.push(line);
  }
  return lines;
}

export async function parsePptxFromBytes(bytes: Uint8Array): Promise<PptxSlideData[]> {
  const entries = parseZipCentralDirectory(bytes);
  const slideEntries = entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml/i.exec(a.name)?.[1] ?? 0);
      const nb = Number(/slide(\d+)\.xml/i.exec(b.name)?.[1] ?? 0);
      return na - nb;
    });
  const slides: PptxSlideData[] = [];
  for (let i = 0; i < slideEntries.length; i++) {
    const xml = await extractZipEntryText(bytes, slideEntries[i]);
    slides.push({ index: i + 1, lines: parsePptxSlideXml(xml) });
  }
  return slides;
}

// =========================================================================
// 5. FileTree Helpers: Owning Repo (Longest Prefix), Compact Folder & Virtual Scroll
// =========================================================================

export function normalizePathBoundary(p: string): string {
  return p.replace(/[\\/]+$/, '');
}

/**
 * Find the owning Git repository for an absolute path using strict path-separator
 * boundary matching + longest-prefix precedence (safe for nested repos & sibling prefixes like /a/foo vs /a/foobar).
 */
export function findOwningRepo<T extends { path: string }>(absPath: string, repos: T[]): T | undefined {
  if (!absPath || !repos.length) return undefined;
  const normFile = normalizePathBoundary(absPath);
  let best: T | undefined;
  let bestLen = -1;
  for (const r of repos) {
    const normRepo = normalizePathBoundary(r.path);
    if (!normRepo) continue;
    const isExact = normFile === normRepo;
    const isChild =
      normFile.length > normRepo.length &&
      normFile.startsWith(normRepo) &&
      (normFile[normRepo.length] === '/' || normFile[normRepo.length] === '\\');
    if ((isExact || isChild) && normRepo.length > bestLen) {
      best = r;
      bestLen = normRepo.length;
    }
  }
  return best;
}

export interface CompactableDirNode {
  name: string;
  absPath: string;
  isDir: boolean;
}

/**
 * Compact single-child directory chains (e.g. src -> components -> ui => "src/components/ui").
 * Stops if compactFolders=false, directory is not expanded, has != 1 child, or child is a file.
 */
export function buildCompactFolderChain<T extends CompactableDirNode>(
  node: T,
  dirCache: Record<string, T[]>,
  expandedDirs: Set<string>,
  compactFolders: boolean,
  stopAt?: (absPath: string) => boolean,
): { chain: T[]; displayName: string; tailNode: T } {
  const chain: T[] = [node];
  if (!compactFolders || !node.isDir) {
    return { chain, displayName: node.name, tailNode: node };
  }
  let cur = node;
  while (cur.isDir && expandedDirs.has(cur.absPath)) {
    const children = dirCache[cur.absPath];
    if (!children || children.length !== 1 || !children[0].isDir) break;
    if (stopAt && stopAt(children[0].absPath)) break;
    cur = children[0];
    chain.push(cur);
  }
  return {
    chain,
    displayName: chain.map((n) => n.name).join('/'),
    tailNode: cur,
  };
}

/**
 * Compute fixed-height virtual scroll window with overscan.
 */
export function computeVirtualWindow(params: {
  totalCount: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
}): {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacer: number;
  bottomSpacer: number;
} {
  const threshold = params.threshold ?? 120;
  const overscan = params.overscan ?? 15;
  if (params.totalCount <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: params.totalCount,
      topSpacer: 0,
      bottomSpacer: 0,
    };
  }
  const rowH = Math.max(1, params.rowHeight);
  const vpH = Math.max(rowH, params.viewportHeight || 500);
  const rawStart = Math.floor(Math.max(0, params.scrollTop) / rowH) - overscan;
  const rawEnd = Math.ceil((Math.max(0, params.scrollTop) + vpH) / rowH) + overscan;
  const startIndex = Math.max(0, Math.min(params.totalCount, rawStart));
  const endIndex = Math.max(startIndex, Math.min(params.totalCount, rawEnd));
  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacer: startIndex * rowH,
    bottomSpacer: Math.max(0, (params.totalCount - endIndex) * rowH),
  };
}
