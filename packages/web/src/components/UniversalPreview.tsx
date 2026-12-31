import { FileIcon, FolderIcon, PaperclipIcon } from './Icons';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { BinaryFileReadResult } from '@shared/types';
import {
  base64ToUint8Array,
  computeSha256Hex,
  detectFilePreviewCategory,
  detectMagicBytes,
  extractZipEntryText,
  formatByteSize,
  formatHexDumpPage,
  parseDocxFromBytes,
  parsePptxFromBytes,
  parseXlsxFromBytes,
  parseZipCentralDirectory,
  uint8ArrayToDataUrl,
  type DocxParagraph,
  type FilePreviewCategory,
  type PptxSlideData,
  type XlsxSheetData,
  type ZipEntryInfo,
} from '../utils/universalFilePreview';
import { bridge, buildSidecarFileRawUrl } from '../api';

export interface ExternalFileData {
  id: string;
  name: string;
  size: number;
  mime: string;
  category: FilePreviewCategory;
  text?: string;
  bytes?: Uint8Array;
  objectUrl?: string;
}

interface UniversalPreviewProps {
  /** Either a project file absPath (loaded via agy_fs_read_binary) or an external dropped file */
  absPath?: string;
  externalFile?: ExternalFileData;
  onCopyToProject?: (name: string, bytes?: Uint8Array, text?: string) => void;
  onDownload?: (name: string, bytes?: Uint8Array, text?: string, mime?: string) => void;
}

export function UniversalPreview({
  absPath,
  externalFile,
  onCopyToProject,
  onDownload,
}: UniversalPreviewProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(externalFile?.bytes ?? null);
  const [meta, setMeta] = useState<{
    name: string;
    size: number;
    totalSize: number;
    mime: string;
    truncated: boolean;
  }>({
    name: externalFile?.name ?? (absPath?.split(/[\\/]/).pop() || 'file'),
    size: externalFile?.size ?? 0,
    totalSize: externalFile?.size ?? 0,
    mime: externalFile?.mime ?? 'application/octet-stream',
    truncated: false,
  });
  const [localObjectUrl, setLocalObjectUrl] = useState<string | null>(null);
  const [sha256, setSha256] = useState<string | null>(null);
  const [hexPage, setHexPage] = useState(0);
  const [forceHex, setForceHex] = useState(false);

  // Format-specific parsed state
  const [zipEntries, setZipEntries] = useState<ZipEntryInfo[] | null>(null);
  const [zipPreviewEntry, setZipPreviewEntry] = useState<{ name: string; content: string } | null>(null);
  const [docxParas, setDocxParas] = useState<DocxParagraph[] | null>(null);
  const [xlsxSheets, setXlsxSheets] = useState<XlsxSheetData[] | null>(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [pptxSlides, setPptxSlides] = useState<PptxSlideData[] | null>(null);
  const [fontFamilyName, setFontFamilyName] = useState<string | null>(null);
  const [fontSample, setFontSample] = useState('The quick brown fox jumps over the lazy dog. 0123456789 敏捷开发代码字体预览');
  const [imgZoom, setImgZoom] = useState(1);
  const [imgRotate, setImgRotate] = useState(0);
  const [imgChecker, setImgChecker] = useState(true);
  const [imgLoadError, setImgLoadError] = useState<string | null>(null);
  const [imgNatural, setImgNatural] = useState<{ w: number; h: number } | null>(null);

  const category = useMemo(
    () => externalFile?.category ?? detectFilePreviewCategory(meta.name, meta.mime),
    [externalFile?.category, meta.name, meta.mime],
  );

  // Load project binary file if absPath is provided and no externalFile
  useEffect(() => {
    if (externalFile) {
      setBytes(externalFile.bytes ?? null);
      setMeta({
        name: externalFile.name,
        size: externalFile.size,
        totalSize: externalFile.size,
        mime: externalFile.mime || 'application/octet-stream',
        truncated: false,
      });
      setError(null);
      setLoading(false);
      setHexPage(0);
      setForceHex(false);
      setZipPreviewEntry(null);
      setActiveSheetIdx(0);
      return;
    }
    if (!absPath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setHexPage(0);
    setForceHex(false);
    setZipPreviewEntry(null);
    setActiveSheetIdx(0);

    bridge
      .callTool<{ file: BinaryFileReadResult }>('agy_fs_read_binary', { absPath })
      .then((res) => {
        if (cancelled) return;
        const f = res.file;
        const arr = base64ToUint8Array(f.base64);
        setBytes(arr);
        setMeta({
          name: f.name,
          size: f.size,
          totalSize: f.totalSize,
          mime: f.mime,
          truncated: f.truncated,
        });
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [absPath, externalFile]);

  // [S-10] In Sidecar mode with a project absPath, prefer same-origin token-protected /api/file-raw
  // for PDF/audio/video to avoid blob: CSP blocks and enable HTTP Range 206 streaming.
  const sameOriginRawUrl = useMemo(() => {
    if (externalFile || !absPath) return null;
    if (!['pdf', 'audio', 'video'].includes(category)) return null;
    return buildSidecarFileRawUrl(absPath);
  }, [absPath, externalFile, category]);

  // Create & revoke Blob objectURL when needed for PDF / Image / Audio / Video (fallback when sameOriginRawUrl unavailable)
  useEffect(() => {
    if (externalFile?.objectUrl || sameOriginRawUrl) {
      setLocalObjectUrl(null);
      return;
    }
    if (!bytes || !['pdf', 'image', 'svg', 'audio', 'video'].includes(category)) {
      setLocalObjectUrl(null);
      return;
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: meta.mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    setLocalObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [bytes, category, meta.mime, externalFile?.objectUrl, sameOriginRawUrl]);

  // For images/SVG, prefer CSP-safe data: URL so strict Sidecar iframes that block blob: never break
  const safeImageDataUrl = useMemo(() => {
    if (!bytes || bytes.length === 0 || (category !== 'image' && category !== 'svg')) return null;
    try {
      const mime = meta.mime || (category === 'svg' ? 'image/svg+xml' : 'image/png');
      return uint8ArrayToDataUrl(bytes, mime);
    } catch {
      return null;
    }
  }, [bytes, category, meta.mime]);

  useEffect(() => {
    setImgLoadError(null);
    setImgRotate(0);
    setImgZoom(1);
    setImgNatural(null);
  }, [absPath, externalFile]);

  const effectiveUrl =
    category === 'image' || category === 'svg'
      ? safeImageDataUrl || externalFile?.objectUrl || localObjectUrl
      : sameOriginRawUrl || externalFile?.objectUrl || localObjectUrl;

  // Compute SHA-256 asynchronously for binary/hex info
  useEffect(() => {
    if (!bytes) {
      setSha256(null);
      return;
    }
    let cancelled = false;
    void computeSha256Hex(bytes).then((h) => {
      if (!cancelled) setSha256(h);
    });
    return () => {
      cancelled = true;
    };
  }, [bytes]);

  // Parse ZIP / DOCX / XLSX / PPTX / Font
  useEffect(() => {
    setZipEntries(null);
    setDocxParas(null);
    setXlsxSheets(null);
    setPptxSlides(null);
    setFontFamilyName(null);
    if (!bytes || bytes.length === 0) return;

    let cancelled = false;
    let loadedFontFace: FontFace | null = null;

    if (category === 'zip') {
      try {
        setZipEntries(parseZipCentralDirectory(bytes));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'ZIP 解析失败');
      }
    } else if (category === 'docx') {
      void parseDocxFromBytes(bytes)
        .then((p) => { if (!cancelled) setDocxParas(p); })
        .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'DOCX 解析失败'); });
    } else if (category === 'xlsx') {
      void parseXlsxFromBytes(bytes, 500)
        .then((s) => { if (!cancelled) setXlsxSheets(s); })
        .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'XLSX 解析失败'); });
    } else if (category === 'pptx') {
      void parsePptxFromBytes(bytes)
        .then((s) => { if (!cancelled) setPptxSlides(s); })
        .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'PPTX 解析失败'); });
    } else if (category === 'font' && typeof FontFace !== 'undefined') {
      const fam = `agy-preview-font-${Date.now()}`;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const face = new FontFace(fam, copy.buffer);
      face
        .load()
        .then((loaded) => {
          if (cancelled) return;
          loadedFontFace = loaded;
          document.fonts.add(loaded);
          setFontFamilyName(fam);
        })
        .catch((e) => {
          if (!cancelled) setError(e instanceof Error ? e.message : '字体加载失败');
        });
    }

    return () => {
      cancelled = true;
      if (loadedFontFace) {
        try {
          document.fonts.delete(loadedFontFace);
        } catch {
          // ignore
        }
      }
    };
  }, [bytes, category]);

  const magicLabel = useMemo(() => (bytes ? detectMagicBytes(bytes) : ''), [bytes]);
  const hexDump = useMemo(
    () => (bytes ? formatHexDumpPage(bytes, hexPage, 4096) : null),
    [bytes, hexPage],
  );

  const openZipSubEntry = async (entry: ZipEntryInfo) => {
    if (!bytes || entry.isDir) return;
    if (entry.uncompressedSize > 512 * 1024) {
      setZipPreviewEntry({ name: entry.name, content: `(文件过大：${formatByteSize(entry.uncompressedSize)}，跳过文本预览)` });
      return;
    }
    try {
      const text = await extractZipEntryText(bytes, entry);
      setZipPreviewEntry({ name: entry.name, content: text.slice(0, 60000) });
    } catch (e) {
      setZipPreviewEntry({ name: entry.name, content: `解压预览失败: ${e instanceof Error ? e.message : String(e)}` });
    }
  };

  if (loading) {
    return (
      <div class="uprev-empty">
        <span class="muted">正在加载文件预览 ({meta.name})…</span>
      </div>
    );
  }

  return (
    <div class="uprev-root">
      <div class="uprev-toolbar">
        <div class="uprev-meta">
          {externalFile && <span class="badge accent" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}><PaperclipIcon size={11} /><span>外部文件</span></span>}
          <strong class="uprev-name" title={meta.name}>{meta.name}</strong>
          <span class="badge">{category.toUpperCase()}</span>
          <span class="muted small">{formatByteSize(meta.totalSize)}</span>
          {meta.truncated && <span class="badge warn">已截断前 {formatByteSize(meta.size)}</span>}
        </div>
        <div class="uprev-actions">
          {bytes && category !== 'binary' && (
            <button
              class={`btn btn-xs ${forceHex ? 'primary' : ''}`}
              onClick={() => setForceHex((v) => !v)}
              title="切换十六进制 Hex 视图"
            >
              {forceHex ? '返回渲染视图' : 'Hex 视图'}
            </button>
          )}
          {externalFile && onCopyToProject && (
            <button
              class="btn btn-xs"
              onClick={() => onCopyToProject(meta.name, bytes ?? undefined, externalFile.text)}
            >
              复制到当前项目
            </button>
          )}
          {onDownload && bytes && (
            <button
              class="btn btn-xs"
              onClick={() => onDownload(meta.name, bytes, undefined, meta.mime)}
            >
              下载副本
            </button>
          )}
        </div>
      </div>

      {error && (
        <div class="uprev-banner error">
          <span>解析提示：{error}</span>
          <button class="btn btn-xs" onClick={() => setForceHex(true)}>切换 Hex 视图</button>
        </div>
      )}

      <div class="uprev-body">
        {forceHex || category === 'binary' ? (
          <div class="uprev-hex-wrap">
            <div class="uprev-info-grid">
              <div><span class="muted">Magic Bytes:</span> <code>{magicLabel}</code></div>
              <div><span class="muted">MIME:</span> <code>{meta.mime}</code></div>
              {sha256 && <div class="uprev-sha"><span class="muted">SHA-256:</span> <code>{sha256}</code></div>}
            </div>
            {hexDump && (
              <>
                <div class="uprev-hex-pager">
                  <button class="btn btn-xs" disabled={hexPage <= 0} onClick={() => setHexPage((p) => Math.max(0, p - 1))}>
                    上一页 (4KB)
                  </button>
                  <span class="muted small">
                    第 {hexPage + 1} / {hexDump.totalPages} 页 (0x{hexDump.startOffset.toString(16)} - 0x{hexDump.endOffset.toString(16)})
                  </span>
                  <button
                    class="btn btn-xs"
                    disabled={hexPage >= hexDump.totalPages - 1}
                    onClick={() => setHexPage((p) => Math.min(hexDump.totalPages - 1, p + 1))}
                  >
                    下一页 (4KB)
                  </button>
                </div>
                <pre class="uprev-hex-pre">
                  {hexDump.lines.map((l) => (
                    <div key={l.offset} class="uprev-hex-line">
                      <span class="uprev-hex-off">{l.offset}</span>
                      <span class="uprev-hex-bytes">{l.hex}</span>
                      <span class="uprev-hex-ascii">{l.ascii}</span>
                    </div>
                  ))}
                </pre>
              </>
            )}
          </div>
        ) : category === 'pdf' && effectiveUrl ? (
          <iframe class="uprev-pdf" src={effectiveUrl} title={meta.name} />
        ) : (category === 'image' || category === 'svg') && effectiveUrl ? (
          <div class="uprev-media-wrap">
            <div class="uprev-zoom-bar">
              <button class="btn btn-xs" onClick={() => setImgZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}>−</button>
              <span class="muted small">{Math.round(imgZoom * 100)}%</span>
              <button class="btn btn-xs" onClick={() => setImgZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}>+</button>
              <button class="btn btn-xs" onClick={() => { setImgZoom(1); setImgRotate(0); }}>100%</button>
              <button class="btn btn-xs" onClick={() => setImgRotate((r) => (r + 90) % 360)}>90°</button>
              <button class={`btn btn-xs ${imgChecker ? 'active' : ''}`} onClick={() => setImgChecker((v) => !v)}>背景网格</button>
              {imgNatural && <span class="muted small uprev-img-dim">{imgNatural.w} × {imgNatural.h}</span>}
            </div>
            <div
              class={`uprev-img-stage ${imgChecker ? 'uprev-checker' : ''}`}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === '+' || e.key === '=') {
                  e.preventDefault();
                  setImgZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)));
                } else if (e.key === '-') {
                  e.preventDefault();
                  setImgZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)));
                } else if (e.key === '0') {
                  e.preventDefault();
                  setImgZoom(1);
                  setImgRotate(0);
                } else if (e.key === 'r' || e.key === 'R') {
                  e.preventDefault();
                  setImgRotate((r) => (r + 90) % 360);
                }
              }}
            >
              {imgLoadError ? (
                <div class="uprev-error">{imgLoadError}</div>
              ) : (
                <img
                  src={effectiveUrl}
                  alt={meta.name}
                  onLoad={(e) => {
                    const el = e.currentTarget as HTMLImageElement;
                    if (el.naturalWidth && el.naturalHeight) {
                      setImgNatural({ w: el.naturalWidth, h: el.naturalHeight });
                    }
                  }}
                  onError={() => setImgLoadError(`无法解码图片：${meta.name} (${meta.mime || 'unknown'})`)}
                  style={{
                    maxWidth: '100%',
                    maxHeight: '100%',
                    objectFit: 'contain',
                    transform: `scale(${imgZoom}) rotate(${imgRotate}deg)`,
                    transformOrigin: 'center center',
                  }}
                />
              )}
            </div>
          </div>
        ) : category === 'audio' && effectiveUrl ? (
          <div class="uprev-media-wrap">
            <audio controls src={effectiveUrl} style={{ width: 'min(520px, 90%)' }} />
            <div class="muted small">{meta.name} · {meta.mime} · {formatByteSize(meta.totalSize)}</div>
          </div>
        ) : category === 'video' && effectiveUrl ? (
          <div class="uprev-media-wrap">
            <video controls src={effectiveUrl} style={{ maxWidth: '95%', maxHeight: '72vh', borderRadius: '6px' }} />
          </div>
        ) : category === 'font' ? (
          <div class="uprev-font-wrap">
            <input
              class="input"
              value={fontSample}
              onInput={(e) => setFontSample((e.target as HTMLInputElement).value)}
              placeholder="输入自定义预览文本…"
            />
            {[14, 20, 28, 40].map((sz) => (
              <div key={sz} class="uprev-font-row">
                <span class="muted small">{sz}px</span>
                <div style={{ fontFamily: fontFamilyName ? `"${fontFamilyName}", sans-serif` : 'inherit', fontSize: `${sz}px`, lineHeight: 1.35 }}>
                  {fontSample}
                </div>
              </div>
            ))}
          </div>
        ) : category === 'zip' && zipEntries ? (
          <div class="uprev-zip-wrap">
            <div class="uprev-zip-list">
              <div class="uprev-zip-hdr">
                <span>压缩包条目 ({zipEntries.length})</span>
                <span class="muted small">点击文本条目可解压预览</span>
              </div>
              {zipEntries.slice(0, 500).map((e) => (
                <div
                  key={e.name}
                  class={`uprev-zip-row ${e.isDir ? 'dir' : 'file'} ${zipPreviewEntry?.name === e.name ? 'active' : ''}`}
                  onClick={() => void openZipSubEntry(e)}
                >
                  <span class="uprev-zip-name" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>{e.isDir ? <FolderIcon open={false} /> : <FileIcon name={e.name} />}<span>{e.name}</span></span>
                  <span class="muted small">{e.isDir ? '' : formatByteSize(e.uncompressedSize)}</span>
                </div>
              ))}
            </div>
            {zipPreviewEntry && (
              <div class="uprev-zip-preview">
                <div class="uprev-zip-hdr">
                  <strong>{zipPreviewEntry.name}</strong>
                  <button class="btn btn-xs" onClick={() => setZipPreviewEntry(null)}>✕</button>
                </div>
                <pre class="uprev-zip-code">{zipPreviewEntry.content}</pre>
              </div>
            )}
          </div>
        ) : category === 'docx' && docxParas ? (
          <div class="uprev-docx-wrap">
            {docxParas.length === 0 ? (
              <div class="muted">文档中没有可提取的段落文本。</div>
            ) : (
              docxParas.map((p, idx) =>
                p.style === 'heading1' ? (
                  <h1 key={idx}>{p.text}</h1>
                ) : p.style === 'heading2' ? (
                  <h2 key={idx}>{p.text}</h2>
                ) : p.style === 'heading3' ? (
                  <h3 key={idx}>{p.text}</h3>
                ) : (
                  <p key={idx}>{p.text}</p>
                ),
              )
            )}
          </div>
        ) : category === 'xlsx' && xlsxSheets ? (
          <div class="uprev-xlsx-wrap">
            <div class="uprev-sheet-tabs">
              {xlsxSheets.map((sh, i) => (
                <button
                  key={sh.name}
                  class={`btn btn-xs ${i === activeSheetIdx ? 'primary' : ''}`}
                  onClick={() => setActiveSheetIdx(i)}
                >
                  {sh.name} ({sh.totalRows})
                </button>
              ))}
            </div>
            {xlsxSheets[activeSheetIdx] && (
              <div class="csv-table-wrap">
                {xlsxSheets[activeSheetIdx].truncated && (
                  <div class="csv-trunc-banner">
                    表格共 {xlsxSheets[activeSheetIdx].totalRows} 行，已轻量渲染前 500 行。
                  </div>
                )}
                <table class="csv-table">
                  <thead>
                    <tr>
                      <th class="csv-rownum">#</th>
                      {(xlsxSheets[activeSheetIdx].rows[0] || []).map((h, ci) => (
                        <th key={ci}>{h || `Col ${ci + 1}`}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {xlsxSheets[activeSheetIdx].rows.slice(1).map((r, ri) => (
                      <tr key={ri}>
                        <td class="csv-rownum">{ri + 2}</td>
                        {r.map((cell, ci) => (
                          <td key={ci}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : category === 'pptx' && pptxSlides ? (
          <div class="uprev-pptx-wrap">
            {pptxSlides.map((s) => (
              <div key={s.index} class="uprev-slide-card">
                <div class="uprev-slide-num">Slide {s.index}</div>
                {s.lines.length === 0 ? (
                  <div class="muted small">(无文本内容)</div>
                ) : (
                  s.lines.map((line, li) => (
                    <div key={li} class={li === 0 ? 'uprev-slide-title' : 'uprev-slide-line'}>
                      {line}
                    </div>
                  ))
                )}
              </div>
            ))}
          </div>
        ) : (
          <div class="uprev-empty">
            <span class="muted">无法直接渲染此格式，点击右上角「Hex 视图」查看原始字节。</span>
          </div>
        )}
      </div>
    </div>
  );
}
