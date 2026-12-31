import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { bridge, copyToClipboard, getHybridHttpConfig, isImeComposing } from '../api';
import { CopyIcon, ExternalIcon, PencilIcon, RefreshIcon, SparklesIcon, XIcon } from './Icons';

export interface PickedDomElement {
  tag: string;
  id: string;
  className: string;
  text: string;
  selector: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
}

interface AnnotationBox {
  x: number;
  y: number;
  w: number;
  h: number;
  note: string;
}

interface Props {
  locale: Locale;
  url: string;
  projectId: string | null;
  onChangeUrl: (nextUrl: string) => void;
  onOpenFileAtLine: (absPath: string, line: number) => void;
  onSendPrompt: (prompt: string) => Promise<void>;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function buildProxySrc(rawUrl: string): string {
  const isSidecar = bridge.getMode() === 'sidecar';
  const hybrid = !isSidecar && bridge.getMode() === 'mcp' ? getHybridHttpConfig() : null;
  if (!isSidecar && !hybrid) return rawUrl;
  const qs = new URLSearchParams({ target: rawUrl });
  if (hybrid) return `${hybrid.baseUrl}/api/preview-proxy?${qs.toString()}`;
  return `/api/preview-proxy?${qs.toString()}`;
}

export function WebPreviewTab({
  locale,
  url,
  projectId,
  onChangeUrl,
  onOpenFileAtLine,
  onSendPrompt,
  onToast,
}: Props): JSX.Element {
  const zh = locale === 'zh-CN';
  const [urlInput, setUrlInput] = useState(url);
  const [historyStack, setHistoryStack] = useState<string[]>(() => (url ? [url] : []));
  const [historyIdx, setHistoryIdx] = useState(0);
  const navigatingHistoryRef = useRef(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'mobile'>('desktop');
  const [inspectMode, setInspectMode] = useState(false);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [picked, setPicked] = useState<PickedDomElement | null>(null);
  const [matchedSource, setMatchedSource] = useState<{ absPath: string; relPath: string; line: number; preview: string } | null>(null);
  const [pickPrompt, setPickPrompt] = useState('');
  const [sending, setSending] = useState(false);

  // Annotation drawing state
  const [boxes, setBoxes] = useState<AnnotationBox[]>([]);
  const [draftBox, setDraftBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [annotateNote, setAnnotateNote] = useState('');
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const pushHistory = (nextUrl: string) => {
    setHistoryStack((prev) => {
      const sliced = prev.slice(0, historyIdx + 1);
      if (sliced[sliced.length - 1] === nextUrl) {
        setHistoryIdx(sliced.length - 1);
        return sliced;
      }
      const appended = [...sliced, nextUrl];
      const capped = appended.length > 30 ? appended.slice(appended.length - 30) : appended;
      setHistoryIdx(capped.length - 1);
      return capped;
    });
  };

  useEffect(() => {
    setUrlInput(url);
    if (navigatingHistoryRef.current) {
      navigatingHistoryRef.current = false;
      return;
    }
    if (url) {
      setHistoryStack((prev) => {
        if (prev[historyIdx] === url) return prev;
        const sliced = prev.slice(0, historyIdx + 1);
        const appended = [...sliced, url];
        const capped = appended.length > 30 ? appended.slice(appended.length - 30) : appended;
        setHistoryIdx(capped.length - 1);
        return capped;
      });
    }
  }, [url]);

  // Sync inspect mode toggle to proxied iframe
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ type: 'agy-inspect-toggle', enabled: inspectMode }, '*');
    } catch {
      // ignore cross-origin
    }
  }, [inspectMode, reloadTick]);

  // Listen for Click-to-Code picked element from proxied iframe
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow) return;
      const data = ev.data as { type?: string; payload?: PickedDomElement } | null;
      if (!data || data.type !== 'agy-element-picked' || !data.payload) return;
      const el = data.payload;
      setPicked(el);
      setPickPrompt('');
      setMatchedSource(null);
      setInspectMode(false);

      // Try reverse-locating source code via existing global search
      if (projectId) {
        const queryCandidate =
          el.className
            .split(/\s+/)
            .find((c) => c.length >= 4 && !/^(flex|grid|block|inline|text-|bg-|p-|m-|w-|h-)/.test(c)) ||
          (el.text.trim().length >= 2 && el.text.trim().length <= 32 ? el.text.trim() : '');
        if (queryCandidate) {
          void bridge
            .callTool<{
              files?: Array<{
                absPath: string;
                relPath: string;
                matches: Array<{ line: number; lineText: string }>;
              }>;
            }>('agy_fs_search', {
              projectId,
              query: queryCandidate,
              maxResults: 8,
            })
            .then((res) => {
              const firstFile = res.files?.[0];
              const firstMatch = firstFile?.matches?.[0];
              if (firstFile && firstMatch) {
                setMatchedSource({
                  absPath: firstFile.absPath,
                  relPath: firstFile.relPath,
                  line: firstMatch.line,
                  preview: firstMatch.lineText.trim(),
                });
              }
            })
            .catch(() => {});
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [projectId]);

  const handleNavigate = () => {
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    pushHistory(normalized);
    navigatingHistoryRef.current = true;
    onChangeUrl(normalized);
    setReloadTick((n) => n + 1);
  };

  const canGoBack = historyIdx > 0;
  const canGoForward = historyIdx < historyStack.length - 1;

  const handleBack = () => {
    if (!canGoBack) return;
    const nextIdx = historyIdx - 1;
    const target = historyStack[nextIdx];
    if (!target) return;
    navigatingHistoryRef.current = true;
    setHistoryIdx(nextIdx);
    setUrlInput(target);
    onChangeUrl(target);
    setReloadTick((n) => n + 1);
  };

  const handleForward = () => {
    if (!canGoForward) return;
    const nextIdx = historyIdx + 1;
    const target = historyStack[nextIdx];
    if (!target) return;
    navigatingHistoryRef.current = true;
    setHistoryIdx(nextIdx);
    setUrlInput(target);
    onChangeUrl(target);
    setReloadTick((n) => n + 1);
  };

  const handleSendPickedEdit = async () => {
    if (!picked || !pickPrompt.trim() || sending) return;
    setSending(true);
    try {
      const styleLines = Object.entries(picked.styles || {})
        .filter(([, v]) => Boolean(v))
        .map(([k, v]) => `  ${k}: ${v}`)
        .join('\n');
      const sourceHint = matchedSource
        ? `\n定位到的源码位置：\`${matchedSource.absPath}:${matchedSource.line}\`\n匹配行：\`${matchedSource.preview}\``
        : '';
      const prompt = [
        `我在实时预览页面 (${url}) 中用 Click-to-Code 拾取了目标元素，请按要求精确修改前端样式/代码：`,
        `- 目标元素：\`${picked.selector}\`（文本：「${picked.text.slice(0, 80)}」）`,
        `- 元素尺寸与位置：${Math.round(picked.rect.width)}×${Math.round(picked.rect.height)} @ (${Math.round(picked.rect.x)}, ${Math.round(picked.rect.y)})${sourceHint}`,
        styleLines ? `- 当前计算样式：\n\`\`\`css\n${styleLines}\n\`\`\`` : '',
        `- 修改要求：${pickPrompt.trim()}`,
      ]
        .filter(Boolean)
        .join('\n');
      await onSendPrompt(prompt);
      setPicked(null);
      setPickPrompt('');
    } finally {
      setSending(false);
    }
  };

  const handleSendAnnotations = async () => {
    if ((boxes.length === 0 && !annotateNote.trim()) || sending) return;
    setSending(true);
    try {
      const boxSummary = boxes
        .map(
          (b, idx) =>
            `  #${idx + 1} 框选区域 (${Math.round(b.x)}, ${Math.round(b.y)}) 大小 ${Math.round(b.w)}×${Math.round(b.h)}${b.note ? ` — ${b.note}` : ''}`,
        )
        .join('\n');
      const prompt = [
        `我在实时预览页面 (${url} · ${viewportMode === 'mobile' ? '窄屏 390px' : '桌面端'}) 中圈选了需要调整的 UI 区域：`,
        boxSummary || '  (整体页面)',
        annotateNote.trim() ? `修改说明：${annotateNote.trim()}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      await onSendPrompt(prompt);
      setBoxes([]);
      setAnnotateNote('');
      setAnnotateMode(false);
    } finally {
      setSending(false);
    }
  };

  const isSidecar = bridge.getMode() === 'sidecar' || (bridge.getMode() === 'mcp' && Boolean(getHybridHttpConfig()));
  const iframeSrc = `${buildProxySrc(url)}${buildProxySrc(url).includes('?') ? '&' : '?'}_r=${reloadTick}`;

  return (
    <div class="web-preview-root">
      <div class="web-preview-bar">
        <button
          type="button"
          class="icon-btn web-preview-nav-btn"
          disabled={!canGoBack}
          data-tip={zh ? '后退' : 'Back'}
          onClick={handleBack}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5L5.5 8 10 12.5"/></svg>
        </button>
        <button
          type="button"
          class="icon-btn web-preview-nav-btn"
          disabled={!canGoForward}
          data-tip={zh ? '前进' : 'Forward'}
          onClick={handleForward}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>
        </button>
        <input
          class="web-preview-url"
          value={urlInput}
          onInput={(e) => setUrlInput((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Enter') handleNavigate();
          }}
          placeholder="http://localhost:5173"
        />
        <button
          type="button"
          class="icon-btn"
          data-tip={zh ? '刷新预览' : 'Reload Preview'}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          <RefreshIcon size={13} />
        </button>
        <button
          type="button"
          class={`btn-secondary web-preview-chip ${viewportMode === 'mobile' ? 'active' : ''}`}
          data-tip={zh ? '切换桌面 / 手机 (390px) 视口' : 'Toggle Desktop / Mobile viewport'}
          onClick={() => setViewportMode((m) => (m === 'desktop' ? 'mobile' : 'desktop'))}
        >
          {viewportMode === 'mobile' ? '390px' : zh ? '桌面' : 'Desktop'}
        </button>
        <button
          type="button"
          class={`btn-secondary web-preview-chip ${inspectMode ? 'active' : ''}`}
          disabled={!isSidecar}
          data-tip={
            !isSidecar
              ? zh
                ? '需在 Sidecar 模式下使用元素反查源码（当前 MCP 模式不支持代理注入）'
                : 'Click-to-Code requires Sidecar mode'
              : zh
                ? '点哪里改哪里：开启准星拾取页面元素并反查源码喂给 AI'
                : 'Click-to-Code element picker'
          }
          onClick={() => {
            if (!isSidecar) return;
            setAnnotateMode(false);
            setInspectMode((v) => {
              const next = !v;
              if (next) onToast('准星已开启：请在下方页面直接点击要修改的按钮或区域', 'info');
              return next;
            });
          }}
        >
          <SparklesIcon size={11} />
          <span>{zh ? '准星拾取' : 'Inspect'}</span>
        </button>
        <button
          type="button"
          class={`btn-secondary web-preview-chip ${annotateMode ? 'active' : ''}`}
          data-tip={zh ? '红笔圈选标注：直接在页面拖框标出问题区域发给 AI' : 'Draw annotation boxes for AI'}
          onClick={() => {
            setInspectMode(false);
            setAnnotateMode((v) => !v);
          }}
        >
          <PencilIcon size={11} />
          <span>{zh ? '圈选标注' : 'Annotate'}</span>
        </button>
        <button
          type="button"
          class="icon-btn"
          data-tip={zh ? '复制预览地址' : 'Copy URL'}
          onClick={() => {
            void copyToClipboard(url);
            onToast(zh ? '已复制预览地址' : 'Preview URL copied', 'success');
          }}
        >
          <CopyIcon size={12} />
        </button>
        <button
          type="button"
          class="icon-btn"
          data-tip={zh ? '在外部浏览器打开' : 'Open externally'}
          onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
        >
          <ExternalIcon size={12} />
        </button>
      </div>

      {annotateMode && (
        <div class="web-preview-annotate-bar">
          <span>
            {zh
              ? `红笔标注模式（已在页面拖框 ${boxes.length} 处）`
              : `Annotate mode (${boxes.length} box(es))`}
          </span>
          <input
            class="web-preview-note-input"
            value={annotateNote}
            placeholder={zh ? '写一句要 AI 调整的说明，回车发送...' : 'Describe the UI adjustment...'}
            onInput={(e) => setAnnotateNote((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter') void handleSendAnnotations();
            }}
          />
          {boxes.length > 0 && (
            <button type="button" class="btn-secondary" style={{ height: '22px', fontSize: '11px' }} onClick={() => setBoxes([])}>
              {zh ? '清除红框' : 'Clear'}
            </button>
          )}
          <button
            type="button"
            class="btn-primary"
            style={{ height: '22px', fontSize: '11px' }}
            disabled={sending || (boxes.length === 0 && !annotateNote.trim())}
            onClick={() => void handleSendAnnotations()}
          >
            {zh ? '发给 AI 修改' : 'Send to AI'}
          </button>
        </div>
      )}

      <div ref={stageRef} class={`web-preview-stage ${viewportMode}`}>
        <div class="web-preview-frame-wrap">
          <iframe
            ref={iframeRef}
            class="web-preview-iframe"
            src={iframeSrc}
            title={`Preview ${url}`}
            onLoad={() => {
              if (inspectMode) {
                try {
                  iframeRef.current?.contentWindow?.postMessage({ type: 'agy-inspect-toggle', enabled: true }, '*');
                } catch {}
              }
            }}
          />
          {annotateMode && (
            <div
              class="web-preview-draw-layer"
              onMouseDown={(e) => {
                const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
                const x = e.clientX - rect.left;
                const y = e.clientY - rect.top;
                setDraftBox({ x0: x, y0: y, x1: x, y1: y });
              }}
              onMouseMove={(e) => {
                if (!draftBox) return;
                const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
                setDraftBox({ ...draftBox, x1: e.clientX - rect.left, y1: e.clientY - rect.top });
              }}
              onMouseUp={() => {
                if (!draftBox) return;
                const x = Math.min(draftBox.x0, draftBox.x1);
                const y = Math.min(draftBox.y0, draftBox.y1);
                const w = Math.abs(draftBox.x1 - draftBox.x0);
                const h = Math.abs(draftBox.y1 - draftBox.y0);
                setDraftBox(null);
                if (w >= 12 && h >= 12) {
                  setBoxes((prev) => [...prev, { x, y, w, h, note: '' }]);
                }
              }}
            >
              {boxes.map((b, idx) => (
                <div
                  key={idx}
                  class="web-preview-red-box"
                  style={{ left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` }}
                >
                  <span class="web-preview-red-tag">#{idx + 1}</span>
                </div>
              ))}
              {draftBox && (
                <div
                  class="web-preview-red-box draft"
                  style={{
                    left: `${Math.min(draftBox.x0, draftBox.x1)}px`,
                    top: `${Math.min(draftBox.y0, draftBox.y1)}px`,
                    width: `${Math.abs(draftBox.x1 - draftBox.x0)}px`,
                    height: `${Math.abs(draftBox.y1 - draftBox.y0)}px`,
                  }}
                />
              )}
            </div>
          )}
        </div>

        {picked && (
          <div class="web-preview-pick-card">
            <div class="web-preview-pick-header">
              <span class="web-preview-pick-sel">
                <SparklesIcon size={12} />
                <code>{picked.selector}</code>
              </span>
              {matchedSource && (
                <button
                  type="button"
                  class="btn-secondary"
                  style={{ height: '20px', fontSize: '10.5px', padding: '0 6px' }}
                  onClick={() => onOpenFileAtLine(matchedSource.absPath, matchedSource.line)}
                >
                  {matchedSource.relPath}:{matchedSource.line}
                </button>
              )}
              <button type="button" class="icon-btn" style={{ width: '20px', height: '20px' }} onClick={() => setPicked(null)}>
                <XIcon size={11} />
              </button>
            </div>
            <div class="web-preview-pick-row">
              <input
                class="web-preview-note-input"
                value={pickPrompt}
                autoFocus
                placeholder={zh ? '说一句想怎么改这个元素（如：改成圆角 8px、右对齐），Enter 发送...' : 'Describe how to change this element...'}
                onInput={(e) => setPickPrompt((e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') void handleSendPickedEdit();
                  if (e.key === 'Escape') setPicked(null);
                }}
              />
              <button
                type="button"
                class="btn-primary"
                style={{ height: '26px', fontSize: '11.5px', padding: '0 10px' }}
                disabled={sending || !pickPrompt.trim()}
                onClick={() => void handleSendPickedEdit()}
              >
                {zh ? '发给 AI 改' : 'Apply'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
