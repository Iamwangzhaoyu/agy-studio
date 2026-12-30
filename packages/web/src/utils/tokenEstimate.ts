/**
 * Lightweight zero-dependency token estimator for AI Context Composer.
 * Distinguishes CJK characters (~1.5 chars/token) from ASCII/code (~3.8 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    }
  }
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.max(1, Math.round(cjkCount / 1.5 + otherCount / 3.8));
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '~0 tok';
  if (tokens < 1000) return `~${Math.round(tokens)} tok`;
  return `~${(tokens / 1000).toFixed(1)}k tok`;
}
