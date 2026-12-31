import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';

interface TooltipTarget {
  text: string;
  rect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
}

interface PositionedTip {
  left: number;
  top: number;
  ready: boolean;
}

const VIEWPORT_MARGIN = 8;
const GAP = 7;

/**
 * Global instant custom tooltip for sandboxed WebView/Electron iframes where native `title`
 * tooltips are slow or suppressed. Measures its own rendered box and clamps strictly within
 * the visible plugin viewport so tooltips NEVER overflow or get clipped near panel edges.
 */
export function GlobalTooltip(): JSX.Element | null {
  const [target, setTarget] = useState<TooltipTarget | null>(null);
  const [pos, setPos] = useState<PositionedTip>({ left: 0, top: 0, ready: false });
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const activeElRef = useRef<Element | null>(null);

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
      setTarget(null);
      setPos({ left: 0, top: 0, ready: false });
    };

    // CRITICAL: Must check `instanceof Element` (NOT `HTMLElement`), because <svg>/<path>/<circle>
    // inside icon buttons are SVGElement instances.
    const findTipTarget = (start: EventTarget | null): { el: Element; text: string } | null => {
      let cur: Element | null =
        start instanceof Element
          ? start
          : start instanceof Node
            ? start.parentElement
            : null;
      while (cur && cur !== document.body && cur !== document.documentElement) {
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

    let lastTooltipActiveTs = 0;

    const onPointerOver = (e: PointerEvent) => {
      const found = findTipTarget(e.target);
      if (!found) {
        hide();
        return;
      }
      if (activeElRef.current === found.el) return;
      activeElRef.current = found.el;
      clearTimer();

      const delayMs = Date.now() - lastTooltipActiveTs < 500 ? 80 : 320;
      timerRef.current = window.setTimeout(() => {
        if (!activeElRef.current || !document.contains(activeElRef.current)) return;
        lastTooltipActiveTs = Date.now();
        const r = activeElRef.current.getBoundingClientRect();
        setPos({ left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN, ready: false });
        setTarget({
          text: found.text,
          rect: {
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          },
        });
      }, delayMs);
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!activeElRef.current) return;
      const related = e.relatedTarget as Node | null;
      if (related && activeElRef.current.contains(related)) return;
      if (lastTooltipActiveTs > 0) lastTooltipActiveTs = Date.now();
      hide();
    };

    window.addEventListener('pointerover', onPointerOver, true);
    window.addEventListener('pointerout', onPointerOut, true);
    window.addEventListener('pointerdown', hide, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('keydown', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('blur', hide);

    return () => {
      clearTimer();
      window.removeEventListener('pointerover', onPointerOver, true);
      window.removeEventListener('pointerout', onPointerOut, true);
      window.removeEventListener('pointerdown', hide, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('keydown', hide, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('blur', hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!target || !tipRef.current) return;
    const tipBox = tipRef.current.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const tipW = tipBox.width;
    const tipH = tipBox.height;

    const { rect } = target;
    // Center horizontally over the trigger, then strictly clamp inside [MARGIN, vw - tipW - MARGIN]
    const idealLeft = rect.left + rect.width / 2 - tipW / 2;
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - tipW - VIEWPORT_MARGIN);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(maxLeft, idealLeft));

    // Prefer above trigger; flip below if insufficient space above; clamp vertically to viewport
    const topAbove = rect.top - tipH - GAP;
    const topBelow = rect.bottom + GAP;
    let top: number;
    if (topAbove >= VIEWPORT_MARGIN) {
      top = topAbove;
    } else if (topBelow + tipH <= vh - VIEWPORT_MARGIN) {
      top = topBelow;
    } else {
      const spaceAbove = rect.top - VIEWPORT_MARGIN;
      const spaceBelow = vh - VIEWPORT_MARGIN - rect.bottom;
      const preferred = spaceBelow >= spaceAbove ? topBelow : topAbove;
      const maxTop = Math.max(VIEWPORT_MARGIN, vh - tipH - VIEWPORT_MARGIN);
      top = Math.max(VIEWPORT_MARGIN, Math.min(maxTop, preferred));
    }

    setPos({ left: Math.round(left), top: Math.round(top), ready: true });
  }, [target]);

  if (!target) return null;

  return (
    <div
      ref={tipRef}
      class="agy-tooltip"
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        visibility: pos.ready ? 'visible' : 'hidden',
      }}
      role="tooltip"
    >
      {target.text}
    </div>
  );
}
