import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { ComponentChildren, JSX } from 'preact';

export interface CompactActionItem {
  id: string;
  label: string;
  icon?: ComponentChildren;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  active?: boolean;
  separatorBefore?: boolean;
}

export interface CompactActionMenuProps {
  items: CompactActionItem[];
  title?: string;
  className?: string;
  buttonClassName?: string;
  align?: 'right' | 'left';
  size?: 'sm' | 'md';
  onOpenChange?: (open: boolean) => void;
}

function MoreHorizontalSvg({ size = 13 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.25" cy="8" r="1.25" />
      <circle cx="8" cy="8" r="1.25" />
      <circle cx="12.75" cy="8" r="1.25" />
    </svg>
  );
}

/**
 * Monochrome 20×20 `···` trigger that opens a fixed-position frosted-glass
 * popover menu (`.context-menu`) via a body portal so it is never clipped by
 * narrow sidebar overflow containers.
 */
export function CompactActionMenu({
  items,
  title = '更多操作',
  className = '',
  buttonClassName = '',
  align = 'right',
  size = 'sm',
  onOpenChange,
}: CompactActionMenuProps): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const visibleItems = items.filter(Boolean);

  const setOpenSafe = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const menuEl = menuRef.current;
    const menuW = menuEl ? menuEl.offsetWidth || 184 : 184;
    const menuH = menuEl ? menuEl.offsetHeight || visibleItems.length * 30 + 16 : visibleItems.length * 30 + 16;
    const vw = window.innerWidth || 960;
    const vh = window.innerHeight || 720;
    const pad = 8;

    let left = align === 'right' ? rect.right - menuW : rect.left;
    if (left + menuW > vw - pad) left = vw - menuW - pad;
    if (left < pad) left = pad;

    let top = rect.bottom + 4;
    if (top + menuH > vh - pad) {
      top = Math.max(pad, rect.top - menuH - 4);
    }

    setPos({ left: Math.round(left), top: Math.round(top) });
  }, [open, align, visibleItems.length]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpenSafe(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenSafe(false);
      }
    };
    const handleScrollOrResize = (e: Event) => {
      if (e.type === 'scroll' && menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      setOpenSafe(false);
    };

    window.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [open]);

  if (visibleItems.length === 0) return null;

  return (
    <span class={`compact-action-menu-anchor ${className}`.trim()}>
      <button
        ref={btnRef}
        type="button"
        class={`compact-action-trigger ${size === 'md' ? 'md' : 'sm'} ${open ? 'open' : ''} ${buttonClassName}`.trim()}
        data-tip={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          setOpenSafe(!open);
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
        }}
      >
        <MoreHorizontalSvg size={size === 'md' ? 14 : 13} />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            class="context-menu compact-action-popover"
            role="menu"
            style={{
              position: 'fixed',
              left: `${pos.left}px`,
              top: `${pos.top}px`,
              zIndex: 9999,
            }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {visibleItems.map((item, idx) => (
              <div key={item.id} class="compact-action-entry">
                {item.separatorBefore && idx > 0 && <div class="context-menu-sep" />}
                <button
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  class={`context-menu-item${item.danger ? ' danger' : ''}${item.active ? ' active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (item.disabled) return;
                    setOpenSafe(false);
                    item.onClick();
                  }}
                >
                  {item.icon && <span class="compact-action-item-icon">{item.icon}</span>}
                  <span class="compact-action-item-label">{item.label}</span>
                  {item.active && <span class="compact-action-item-check">✓</span>}
                </button>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}
