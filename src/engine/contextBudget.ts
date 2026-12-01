// Dynamic context budget & human-readable turn-retention estimate (R44 G1).
export const DEFAULT_CONTEXT_TOKENS = 12_000;
export const MAX_AUTO_CONTEXT_TOKENS = 60_000;

export interface ContextBudgetSource {
  contextTokens?: number | null;
  contextWindowTokens?: number | null;
  params?: Record<string, unknown> | null;
  extra?: Record<string, unknown> | null;
}

/** Resolves reported model context window if known from profile capabilities/params. */
export function modelWindowTokensOf(source?: ContextBudgetSource | null): number | null {
  if (!source) return null;
  for (const raw of [
    source.contextWindowTokens,
    source.params?.contextWindowTokens,
    source.extra?.contextWindowTokens,
  ]) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 8_000) {
      return Math.floor(raw);
    }
  }
  return null;
}

/**
 * Recommended automatic budget for a model window (1/8 of window, clamped to 12k..60k,
 * rounded to nearest 1,000 tokens), or 12,000 when the model window is unknown.
 */
export function autoContextTokensForWindow(windowTokens: number | null): number {
  if (!windowTokens || windowTokens < 32_000) return DEFAULT_CONTEXT_TOKENS;
  const eighth = Math.round(windowTokens / 8 / 1000) * 1000;
  return Math.min(MAX_AUTO_CONTEXT_TOKENS, Math.max(DEFAULT_CONTEXT_TOKENS, eighth));
}

/**
 * Effective token budget for turn context assembly:
 * - explicit positive `contextTokens` wins ("省一些" 8k, custom, etc.);
 * - `0` or `null`/`undefined` follows the model's context window (`autoContextTokensForWindow`).
 */
export function effectiveContextTokens(source?: ContextBudgetSource | null): number {
  if (source && typeof source.contextTokens === "number" && Number.isFinite(source.contextTokens) && source.contextTokens > 0) {
    return Math.floor(source.contextTokens);
  }
  return autoContextTokensForWindow(modelWindowTokensOf(source));
}

/**
 * Estimates how many recent full passages fit into context after fixed rules,
 * state, tools, notes, and reference slices (calibrated against R44 Batch 1.5 measurements).
 */
export function estimatedRecentTurnsForBudget(tokens: number, hasReferenceBook = false): number {
  const safeTokens = Math.max(4_000, tokens);
  // Average token-to-char ratio ~0.72; fixed system + state + tools ~5,200 tokens,
  // notes + reference shares take ~45% when a book is bound (~22% without a book).
  const shareAfterNotesAndRef = hasReferenceBook ? 0.55 : 0.78;
  const fixedTokens = 4_600;
  const remainingTokens = Math.max(900, Math.floor(safeTokens * shareAfterNotesAndRef) - fixedTokens);
  const charsPerTurn = 520;
  const tokensPerTurn = Math.round(charsPerTurn * 0.72);
  return Math.max(2, Math.round(remainingTokens / tokensPerTurn));
}
