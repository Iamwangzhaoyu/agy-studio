import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';

interface TooltipState {
  text: string;
  x: number;
  y: number;
  placement: 'top' | 'bottom';
}

/**
 * Global instant custom tooltip for sandboxed WebView/Electron iframes where native `title`
 * tooltips are slow or suppressed. Automatically hijacks both `data-tip` and `title` attributes.
 */
export function GlobalTooltip(): JSX.Element | null {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const timerRef = useRef<number | null>(null);
  const activeElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const hide = () => {
      clearTimer();
      activeElRef.current = null;
      setTip(null);
    };

    const findTipTarget = (start: EventTarget | null): { el: HTMLElement; text: string } | null => {
      let cur = start instanceof HTMLElement ? start : null;
      while (cur && cur !== document.body) {
        const nativeTitle = cur.getAttribute('title');
        if (nativeTitle) {
          cur.setAttribute('data-tip', nativeTitle);
          cur.removeAttribute('title');
        }
        const dt = cur.getAttribute('data-tip');
        if (dt && dt.trim()) {
          return { el: cur, text: dt.trim() };
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const onPointerOver = (e: PointerEvent) => {
      const found = findTipTarget(e.target);
      if (!found) {
        hide();
        return;
      }
      if (activeElRef.current === found.el) return;
      activeElRef.current = found.el;
      clearTimer();

      timerRef.current = window.setTimeout(() => {
        if (!activeElRef.current || !document.contains(activeElRef.current)) return;
        const rect = activeElRef.current.getBoundingClientRect();
        const preferBottom = rect.top < 44;
        const centerX = Math.max(16, Math.min(window.innerWidth - 16, rect.left + rect.width / 2));
        const y = preferBottom ? rect.bottom + 7 : rect.top - 7;
        setTip({
          text: found.text,
          x: centerX,
          y,
          placement: preferBottom ? 'bottom' : 'top',
        });
      }, 150);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!activeElRef.current) return;
      const related = e.relatedTarget as Node | null;
      if (related && activeElRef.current.contains(related)) return;
      hide();
    };

    window.addEventListener('pointerover', onPointerOver, true);
    window.addEventListener('pointerout', onPointerOut, true);
    window.addEventListener('pointerdown', hide, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('keydown', hide, true);
    window.addEventListener('blur', hide);

    return () => {
      clearTimer();
      window.removeEventListener('pointerover', onPointerOver, true);
      window.removeEventListener('pointerout', onPointerOut, true);
      window.removeEventListener('pointerdown', hide, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('keydown', hide, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  if (!tip) return null;

  return (
    <div
      class={`agy-tooltip agy-tooltip-${tip.placement}`}
      style={{ left: `${tip.x}px`, top: `${tip.y}px` }}
      role="tooltip"
    >
      {tip.text}
    </div>
  );
}
