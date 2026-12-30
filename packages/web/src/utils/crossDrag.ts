/**
 * Cross-Window Drag & Drop helper for AGY Studio × Antigravity.
 *
 * Writes standard OS / VS Code / Antigravity drag MIME formats so files,
 * folders, tabs, search hits, and changed files can be dragged directly from
 * AGY Studio into the Antigravity chat input box or external editors, while
 * preserving internal AGY drag payloads (e.g. for terminal path drop).
 */

export interface CrossDragEntry {
  absPath: string;
  label?: string;
  line?: number;
  isDir?: boolean;
}

type CrossDragListener = (entries: CrossDragEntry[]) => void;

let activeCrossDragEntries: CrossDragEntry[] = [];
const crossDragListeners = new Set<CrossDragListener>();

function emitCrossDragState(): void {
  const snapshot = activeCrossDragEntries.slice();
  for (const fn of crossDragListeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeCrossDrag(listener: CrossDragListener): () => void {
  crossDragListeners.add(listener);
  return () => {
    crossDragListeners.delete(listener);
  };
}

export function getActiveCrossDragEntries(): CrossDragEntry[] {
  return activeCrossDragEntries.slice();
}

export function clearCrossDragSession(): void {
  if (activeCrossDragEntries.length === 0) return;
  activeCrossDragEntries = [];
  emitCrossDragState();
}

/**
 * Detect whether a drag gesture ended by crossing out past the left edge of the
 * Sidecar pane toward the Antigravity chat composer without being consumed by an
 * internal drop zone.
 */
export function isLeftEdgeDropOut(e: {
  clientX: number;
  dataTransfer?: { dropEffect?: string } | null;
}): boolean {
  const dropEffect = e.dataTransfer?.dropEffect;
  const unconsumed = !dropEffect || dropEffect === 'none';
  return unconsumed && Number.isFinite(e.clientX) && e.clientX <= 24;
}

/**
 * Convert an absolute POSIX or Windows filesystem path into a properly
 * percent-encoded `file://` URI.
 */
export function toFileUri(absPath: string): string {
  const raw = String(absPath || '').trim();
  if (!raw) return 'file:///';
  if (/^file:\/\//i.test(raw)) return raw;

  // Normalize Windows backslashes to forward slashes
  let normalized = raw.replace(/\\/g, '/');

  // Windows drive path e.g. C:/Users/foo -> /C:/Users/foo
  if (/^[a-zA-Z]:\//.test(normalized)) {
    normalized = '/' + normalized;
  } else if (!normalized.startsWith('/')) {
    normalized = '/' + normalized;
  }

  // Encode each path segment safely while keeping `/` and Windows drive colon intact
  const encoded = normalized
    .split('/')
    .map((seg, idx) => {
      // Preserve Windows drive letter segment like "C:" at index 1
      if (idx === 1 && /^[a-zA-Z]:$/.test(seg)) return seg;
      return encodeURIComponent(seg);
    })
    .join('/');

  return `file://${encoded}`;
}

function getBasename(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Populate a `DataTransfer` object with Antigravity / VS Code / OS-compatible
 * file URI and plain-text drag payloads, plus an optional internal AGY payload.
 */
export function setCrossWindowFileDrag(
  dt: DataTransfer | null | undefined,
  entries: CrossDragEntry[],
  internalPayload?: { mime: string; data: string },
): void {
  if (!dt) return;
  const valid = entries.filter((e) => e && typeof e.absPath === 'string' && e.absPath.trim().length > 0);
  if (valid.length === 0) return;

  activeCrossDragEntries = valid.map((e) => ({
    absPath: e.absPath.trim(),
    label: e.label?.trim() || getBasename(e.absPath),
    line: e.line,
    isDir: e.isDir,
  }));
  emitCrossDragState();

  const uris = valid.map((e) => toFileUri(e.absPath));
  const uriList = uris.join('\r\n');
  const plainLines = valid.map((e) =>
    typeof e.line === 'number' && Number.isFinite(e.line) && e.line > 0
      ? `${e.absPath}#L${Math.floor(e.line)}`
      : e.absPath,
  );
  const first = valid[0];
  const firstLabel = first.label?.trim() || getBasename(first.absPath);
  const mozUrl = `${uris[0]}\n${firstLabel}`;

  try {
    dt.setData('text/uri-list', uriList);
  } catch {
    // ignore unsupported MIME in restricted environments
  }
  try {
    dt.setData('application/vnd.code.uri-list', uriList);
  } catch {
    // ignore
  }
  try {
    dt.setData('text/x-moz-url', mozUrl);
  } catch {
    // ignore
  }
  try {
    dt.setData('text/plain', plainLines.join('\n'));
  } catch {
    // ignore
  }

  if (internalPayload && internalPayload.mime) {
    try {
      dt.setData(internalPayload.mime, internalPayload.data);
    } catch {
      // ignore
    }
  }
}
