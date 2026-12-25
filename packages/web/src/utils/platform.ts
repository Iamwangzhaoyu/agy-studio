/**
 * Cross-platform shortcut display & OS detection helpers (macOS vs Windows/Linux).
 */

export function detectIsMac(nav?: { platform?: string; userAgent?: string }): boolean {
  const target = nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  if (!target) return true;
  const plat = (target.platform || '').toLowerCase();
  const ua = (target.userAgent || '').toLowerCase();
  return plat.includes('mac') || ua.includes('mac os') || ua.includes('macintosh');
}

export const isMac: boolean = detectIsMac();

export const MOD_LABEL = isMac ? '⌘' : 'Ctrl';

/**
 * Format a canonical shortcut string (e.g. "Mod+P", "Mod+Shift+F", "Alt+1", "Mod+Alt+S")
 * into platform-native display text.
 */
export function fmtShortcut(shortcut: string, macOverride?: boolean): string {
  const mac = macOverride ?? isMac;
  if (!shortcut) return '';
  const parts = shortcut.split('+').map((p) => p.trim()).filter(Boolean);
  if (mac) {
    return parts
      .map((p) => {
        const lower = p.toLowerCase();
        if (lower === 'mod' || lower === 'cmd' || lower === 'meta') return '⌘';
        if (lower === 'ctrl' || lower === 'control') return '⌃';
        if (lower === 'alt' || lower === 'option' || lower === 'opt') return '⌥';
        if (lower === 'shift') return '⇧';
        if (lower === 'enter' || lower === 'return') return '↵';
        if (lower === 'esc' || lower === 'escape') return 'Esc';
        if (lower === 'backspace') return '⌫';
        return p;
      })
      .join('');
  }
  return parts
    .map((p) => {
      const lower = p.toLowerCase();
      if (lower === 'mod' || lower === 'cmd' || lower === 'meta' || lower === 'ctrl' || lower === 'control') {
        return 'Ctrl';
      }
      if (lower === 'alt' || lower === 'option' || lower === 'opt') return 'Alt';
      if (lower === 'shift') return 'Shift';
      return p;
    })
    .join('+');
}
