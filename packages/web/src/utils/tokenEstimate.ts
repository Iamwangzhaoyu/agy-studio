/**
 * Lightweight zero-dependency token estimator for AI Context Composer.
 * Distinguishes CJK characters (~1.5 chars/token) from ASCII/code (~3.8 chars/token).
 */
export const CONTEXT_WINDOW_TOKENS = 128_000;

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

export interface TokenBudgetInfo {
  tokens: number;
  limit: number;
  pct: number;
  warning: boolean;
}

export function computeTokenBudget(
  tokens: number,
  limit: number = CONTEXT_WINDOW_TOKENS,
): TokenBudgetInfo {
  const safeTokens = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.round(limit) : CONTEXT_WINDOW_TOKENS;
  const pct = Math.min(100, Math.round((safeTokens / safeLimit) * 1000) / 10);
  return {
    tokens: safeTokens,
    limit: safeLimit,
    pct,
    warning: safeTokens / safeLimit > 0.7,
  };
}

export function formatBudgetLabel(
  tokens: number,
  limit: number = CONTEXT_WINDOW_TOKENS,
  zh = true,
): string {
  const limitK = `${Math.round(limit / 1000)}k`;
  const val = tokens < 1000 ? `${Math.round(Math.max(0, tokens))}` : `${(tokens / 1000).toFixed(1)}k`;
  return zh ? `约 ${val} / ${limitK} tokens` : `~${val} / ${limitK} tokens`;
}

/**
 * Fallback client-side declaration extractor when compressing a code file
 * to compact interface/function/class signatures (zero dependencies).
 */
export function extractCompactSignaturesFromSource(source: string, maxLines = 80): string {
  if (!source) return '';
  const lines = source.split(/\r?\n/);
  const picked: string[] = [];
  const DECL_RE =
    /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:interface|type|class|enum|function|def|func|struct|trait|impl|pub\s+(?:fn|struct|enum|trait)|const\s+\w+\s*[:=]\s*(?:\([^)]*\)|async\s*\([^)]*\))\s*=>)/;
  for (let i = 0; i < lines.length && picked.length < maxLines; i++) {
    const line = lines[i];
    if (DECL_RE.test(line)) {
      picked.push(`L${i + 1}: ${line.trimEnd()}`);
    }
  }
  return picked.join('\n');
}
