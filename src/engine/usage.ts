// What a passage or a story cost (R29-T004): requests, tokens and time from the
// usage table, by purpose. Calls the service reported no usage for are counted
// as unknown, never guessed; the price comes from 用量与花费.
import type { Platform } from "../platform";

/** Native runs suffix a purpose with its round ("writing:1"); group by the base. */
export const purposeBase = (purpose: string) => purpose.split(":")[0];
const LABELS: Record<string, string> = {
  writing: "写作", turn: "写作", opening: "开场", continue: "续写", extract: "补记", "reference-review": "原著核对", "reference-review-lite": "原著快速校对",
  codex: "整理设定", upkeep: "整理设定（游玩中）", chapter: "章节摘要", capability: "检测工具支持", ask: "查一查", assist: "补全",
  test: "测试", outline: "拟大纲", challenge: "出题", source: "通读书籍", "canon-notes": "札记", tool: "写作", autoplay: "连播",
  revise: "改稿", "revise-passage": "按要求改写", "sync-facts": "改后同步", correction: "按原著纠错",
  companion: "伴聊", "companion-compact": "伴聊", agent: "助手", "agent-context": "助手记忆整理", "agent-task": "助手", "status-tidy": "状况整理",
  "段落改写": "段落改写", "行动润色": "行动润色",
};
export const purposeLabel = (purpose: string) => LABELS[purposeBase(purpose)] ?? LABELS[purpose] ?? purpose;
/** SQL for the base purpose, for GROUP BY. */
export const PURPOSE_SQL = "CASE WHEN instr(u.purpose, ':') > 0 THEN substr(u.purpose, 1, instr(u.purpose, ':') - 1) ELSE u.purpose END";

const STEP_CACHED_SQL = `COALESCE(
  json_extract(s.output_json, '$.usage.cached_tokens'),
  json_extract(s.output_json, '$.usage.prompt_tokens_details.cached_tokens'),
  json_extract(s.output_json, '$.usage.input_tokens_details.cached_tokens'),
  json_extract(s.output_json, '$.usage.cache_read_input_tokens'),
  json_extract(s.output_json, '$.usage.cache_read_tokens'),
  json_extract(s.output_json, '$.usage.prompt_cache_hit_tokens'),
  json_extract(s.output_json, '$.usage.cachedContentTokenCount')
)`;

export interface UsagePart {
  purpose: string;
  label: string;
  calls: number;
  input: number;
  output: number;
  unknown: number;
  ms: number;
  cachedInputTokens: number;
  cacheHitRate: number | null;
}

export interface UsageTotal {
  calls: number;
  input: number;
  output: number;
  unknown: number;
  ms: number;
  cachedInputTokens: number;
  cacheHitRate: number | null;
  parts: UsagePart[];
}

function hitRateOf(cached: number, input: number): number | null {
  return input > 0 ? Math.min(1, Math.max(0, cached) / input) : null;
}

/** Extracts normalized cached input tokens from any provider usage JSON shape (R44 G3). */
export function extractCachedTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const u = usage as Record<string, unknown>;
  const promptDetails = u.prompt_tokens_details && typeof u.prompt_tokens_details === "object" && !Array.isArray(u.prompt_tokens_details)
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : null;
  const inputDetails = u.input_tokens_details && typeof u.input_tokens_details === "object" && !Array.isArray(u.input_tokens_details)
    ? (u.input_tokens_details as Record<string, unknown>)
    : null;
  for (const candidate of [
    u.cached_tokens,
    promptDetails?.cached_tokens,
    inputDetails?.cached_tokens,
    u.cache_read_input_tokens,
    u.cache_read_tokens,
    u.prompt_cache_hit_tokens,
    u.cachedContentTokenCount,
  ]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
      return Math.floor(candidate);
    }
  }
  return null;
}

const STEP_RUN_ID_SQL = `CASE
  WHEN instr(u.id, ':model:') > 0 THEN substr(u.id, 1, instr(u.id, ':model:') - 1)
  WHEN instr(u.id, ':') > 0 THEN substr(u.id, 1, instr(u.id, ':') - 1)
  ELSE u.id
END`;

const STEP_KEY_SQL = `CASE
  WHEN instr(u.id, ':model:') > 0 THEN substr(u.id, instr(u.id, ':model:') + 1)
  WHEN instr(u.id, ':') > 0 THEN substr(u.id, instr(u.id, ':') + 1)
  ELSE ''
END`;

async function summed(platform: Platform, where: string, params: (string | number)[]): Promise<UsageTotal | null> {
  const rows = await platform.sql
    .query(
      `SELECT ${PURPOSE_SQL} AS purpose, COUNT(*) AS calls,
        COALESCE(SUM(CASE WHEN u.prompt_tokens >= 0 THEN u.prompt_tokens ELSE 0 END), 0) AS input,
        COALESCE(SUM(CASE WHEN u.completion_tokens >= 0 THEN u.completion_tokens ELSE 0 END), 0) AS output,
        SUM(CASE WHEN u.prompt_tokens IS NULL OR u.completion_tokens IS NULL THEN 1 ELSE 0 END) AS unknown,
        COALESCE(SUM(u.total_ms), 0) AS ms,
        COALESCE(SUM(CASE
          WHEN u.prompt_tokens IS NOT NULL THEN MIN(MAX(0, u.prompt_tokens), MAX(0, COALESCE(u.cached_tokens, ${STEP_CACHED_SQL}, 0)))
          ELSE MAX(0, COALESCE(u.cached_tokens, ${STEP_CACHED_SQL}, 0))
        END), 0) AS cached_input
      FROM usage u
      LEFT JOIN execution_steps s ON s.run_id = (${STEP_RUN_ID_SQL}) AND s.step_key = (${STEP_KEY_SQL})
      WHERE ${where} GROUP BY purpose ORDER BY input DESC`,
      params,
    )
    .catch(() =>
      platform.sql.query(
        `SELECT ${PURPOSE_SQL} AS purpose, COUNT(*) AS calls,
          COALESCE(SUM(CASE WHEN u.prompt_tokens >= 0 THEN u.prompt_tokens ELSE 0 END), 0) AS input,
          COALESCE(SUM(CASE WHEN u.completion_tokens >= 0 THEN u.completion_tokens ELSE 0 END), 0) AS output,
          SUM(CASE WHEN u.prompt_tokens IS NULL OR u.completion_tokens IS NULL THEN 1 ELSE 0 END) AS unknown,
          COALESCE(SUM(u.total_ms), 0) AS ms,
          COALESCE(SUM(CASE
            WHEN u.prompt_tokens IS NOT NULL THEN MIN(MAX(0, u.prompt_tokens), MAX(0, COALESCE(u.cached_tokens, 0)))
            ELSE MAX(0, COALESCE(u.cached_tokens, 0))
          END), 0) AS cached_input
        FROM usage u WHERE ${where} GROUP BY purpose ORDER BY input DESC`,
        params,
      ).catch(() =>
        platform.sql.query(
          `SELECT ${PURPOSE_SQL} AS purpose, COUNT(*) AS calls,
            COALESCE(SUM(CASE WHEN u.prompt_tokens >= 0 THEN u.prompt_tokens ELSE 0 END), 0) AS input,
            COALESCE(SUM(CASE WHEN u.completion_tokens >= 0 THEN u.completion_tokens ELSE 0 END), 0) AS output,
            SUM(CASE WHEN u.prompt_tokens IS NULL OR u.completion_tokens IS NULL THEN 1 ELSE 0 END) AS unknown,
            COALESCE(SUM(u.total_ms), 0) AS ms,
            0 AS cached_input
          FROM usage u WHERE ${where} GROUP BY purpose ORDER BY input DESC`,
          params,
        ),
      ),
    );
  if (!rows.length) return null;
  const parts: UsagePart[] = rows.map((r) => {
    const input = Number(r.input);
    const rawCached = Number(r.cached_input ?? 0);
    const cachedInputTokens = input > 0 ? Math.min(input, Math.max(0, rawCached)) : 0;
    return {
      purpose: String(r.purpose),
      label: purposeLabel(String(r.purpose)),
      calls: Number(r.calls),
      input,
      output: Number(r.output),
      unknown: Number(r.unknown),
      ms: Number(r.ms),
      cachedInputTokens,
      cacheHitRate: hitRateOf(cachedInputTokens, input),
    };
  });
  // Two base purposes may share a label ("turn" and "writing"): merge them for the player.
  const merged = new Map<string, UsagePart>();
  for (const p of parts) {
    const seen = merged.get(p.label);
    if (seen) {
      const nextInput = seen.input + p.input;
      const nextCached = seen.cachedInputTokens + p.cachedInputTokens;
      merged.set(p.label, {
        ...seen,
        calls: seen.calls + p.calls,
        input: nextInput,
        output: seen.output + p.output,
        unknown: seen.unknown + p.unknown,
        ms: seen.ms + p.ms,
        cachedInputTokens: nextCached,
        cacheHitRate: hitRateOf(nextCached, nextInput),
      });
    } else {
      merged.set(p.label, p);
    }
  }
  const list = [...merged.values()];
  return totalFromParts(list);
}
const sum = (parts: UsagePart[], key: "calls" | "input" | "output" | "unknown" | "ms" | "cachedInputTokens") =>
  parts.reduce((n, p) => n + p[key], 0);
const totalFromParts = (list: UsagePart[]): UsageTotal => {
  const input = sum(list, "input");
  const cachedInputTokens = sum(list, "cachedInputTokens");
  return {
    calls: sum(list, "calls"),
    input,
    output: sum(list, "output"),
    unknown: sum(list, "unknown"),
    ms: sum(list, "ms"),
    cachedInputTokens,
    cacheHitRate: hitRateOf(cachedInputTokens, input),
    parts: list,
  };
};

/** Background tidy-up jobs recorded under a passage's `node_id` after the passage is already shown. */
export const BACKGROUND_TURN_PURPOSES = ["upkeep", "chapter"] as const;
const BACKGROUND_TURN_LABELS = new Set(BACKGROUND_TURN_PURPOSES.map((p) => purposeLabel(p)));

/** Splits a passage's total usage into foreground turn work vs post-turn background maintenance (`upkeep` / `chapter`). */
export function splitTurnUsage(total: UsageTotal): { foreground: UsageTotal | null; background: UsageTotal | null } {
  const fg = total.parts.filter((p) => !(BACKGROUND_TURN_PURPOSES as readonly string[]).includes(p.purpose) && !BACKGROUND_TURN_LABELS.has(p.label));
  const bg = total.parts.filter((p) => (BACKGROUND_TURN_PURPOSES as readonly string[]).includes(p.purpose) || BACKGROUND_TURN_LABELS.has(p.label));
  return {
    foreground: fg.length ? totalFromParts(fg) : null,
    background: bg.length ? totalFromParts(bg) : null,
  };
}

/** One passage: every request its run made, including background 补记 and 核对. */
export const turnUsage = (platform: Platform, nodeId: string) => summed(platform, "u.node_id = ?", [nodeId]);
/** Foreground requests that produced/checked the passage itself, excluding post-commit background `upkeep` and `chapter` summaries. */
export const turnForegroundUsage = (platform: Platform, nodeId: string) =>
  summed(platform, `u.node_id = ? AND ${PURPOSE_SQL} NOT IN ('upkeep', 'chapter')`, [nodeId]);
/** One native execution run (including cancelled, paused or failed runs that never committed a node). */
export const runUsage = (platform: Platform, runId: string) => summed(platform, "(u.id = ? OR u.id LIKE ?)", [runId, `${runId}:%`]);
/** Recent calls for a helper popup (改写, 改后同步, 查一查, 札记) since an ISO timestamp. */
export function recentUsage(platform: Platform, worldId: string | null, purposes: string[], sinceIso: string): Promise<UsageTotal | null> {
  if (!purposes.length || !sinceIso) return Promise.resolve(null);
  const clause = `${PURPOSE_SQL} IN (${IN_LIST(purposes)}) AND julianday(u.at) >= julianday(?)`;
  return worldId
    ? summed(platform, `u.world_id = ? AND ${clause}`, [worldId, ...purposes, sinceIso])
    : summed(platform, clause, [...purposes, sinceIso]);
}
/** A whole story, including notes and tidying done for it. */
export const worldUsage = (platform: Platform, worldId: string) => summed(platform, "u.world_id = ?", [worldId]);

export interface Prices { input: number | null; output: number | null; cachedInput?: number | null }
/** Estimated yuan (discounting cached prompt tokens when reported; defaults to 25% of input price if cachedInput price is unset), or null without both prices or when no call reported usage. */
export function usageCost(total: Pick<UsageTotal, "calls" | "input" | "output" | "unknown"> & { cachedInputTokens?: number }, prices: Prices): number | null {
  if (prices.input === null || prices.output === null || total.unknown === total.calls) return null;
  const cached = Math.min(Math.max(0, total.input), Math.max(0, total.cachedInputTokens ?? 0));
  const cachedRate = prices.cachedInput !== undefined && prices.cachedInput !== null ? prices.cachedInput : prices.input * 0.25;
  const uncachedInput = Math.max(0, total.input - cached);
  return (uncachedInput * prices.input + cached * cachedRate + total.output * prices.output) / 1_000_000;
}
/** “1.4 万” / “860”. */
export function tokenText(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(n >= 100_000 ? 0 : 1)} 万` : `${n}`;
}
export function costText(yuan: number): string {
  return yuan < 0.01 ? "不到 1 分钱" : `约 ¥${yuan < 1 ? yuan.toFixed(2) : yuan.toFixed(1)}`;
}
/** “3 次 · 1.4 万 tokens · 约 ¥0.02 · 21 秒”. */
export function usageLine(total: UsageTotal, prices: Prices): string {
  const cost = usageCost(total, prices);
  const tokens = total.unknown === total.calls ? "用量未知" : `${tokenText(total.input + total.output)} tokens${total.unknown ? "（部分未知）" : ""}`;
  return [`${total.calls} 次`, tokens, cost === null ? "" : costText(cost), total.ms ? `${Math.max(1, Math.round(total.ms / 1000))} 秒` : ""].filter(Boolean).join(" · ");
}

/** Formats cache hit line for UsageBreakdownSheet: “缓存命中 X%（Y tokens）” (R44 G3). */
export function cacheHitText(cachedInputTokens: number, inputTokens: number): string {
  const pct = inputTokens > 0 ? Math.round((Math.min(inputTokens, Math.max(0, cachedInputTokens)) / inputTokens) * 100) : 0;
  return `缓存命中 ${pct}%（${tokenText(Math.max(0, cachedInputTokens))} tokens）`;
}

// 速度体检 (D179 同批): where the waiting goes over the last passages, from the
// usage table only, so it costs no request.
const WRITING = ["writing", "turn", "opening", "continue", "tool"];
/** Background work that runs on the 整理用 (auxiliary) model. */
export const AUX_PURPOSES = ["extract", "reference-review", "reference-review-lite", "codex", "upkeep", "chapter", "canon-notes", "revise"];
/** Above this average wait for the first words, 辅助任务 are worth a faster model. */
export const SLOW_FIRST_MS = 15_000;

export interface SpeedPart { label: string; aux: boolean; calls: number; firstMs: number | null; totalMs: number; tokens: number }
export interface SpeedReport { passages: number; since: string; parts: SpeedPart[]; auxFirstMs: number | null; auxCalls: number; writingShare: number | null }

const IN_LIST = (list: string[]) => list.map(() => "?").join(",");

/** The last `passages` passages and everything that ran meanwhile, by purpose; null before any passage. */
export async function speedReport(platform: Platform, passages = 20, since?: string): Promise<SpeedReport | null> {
  let from = since;
  let count = 0;
  if (!from) {
    const recent = await platform.sql.query(`SELECT u.node_id, MIN(u.at) AS at, MIN(julianday(u.at)) AS ts FROM usage u WHERE u.node_id IS NOT NULL AND ${PURPOSE_SQL} IN (${IN_LIST(WRITING)})
      GROUP BY u.node_id ORDER BY ts DESC LIMIT ?`, [...WRITING, passages]);
    if (!recent.length) return null;
    count = recent.length;
    from = String(recent[recent.length - 1].at);
  }
  const rows = await platform.sql.query(`SELECT ${PURPOSE_SQL} AS purpose, COUNT(*) AS calls,
      AVG(CASE WHEN u.first_token_ms > 0 THEN u.first_token_ms END) AS first,
      COALESCE(SUM(u.total_ms), 0) AS ms,
      COALESCE(SUM(CASE WHEN u.prompt_tokens >= 0 THEN u.prompt_tokens ELSE 0 END), 0) + COALESCE(SUM(CASE WHEN u.completion_tokens >= 0 THEN u.completion_tokens ELSE 0 END), 0) AS tokens,
      SUM(CASE WHEN u.first_token_ms > 0 THEN 1 ELSE 0 END) AS timed
    FROM usage u WHERE julianday(u.at) >= julianday(?) GROUP BY purpose`, [from]);
  if (!rows.length) return null;
  const merged = new Map<string, SpeedPart & { timed: number; firstSum: number }>();
  for (const r of rows) {
    const purpose = String(r.purpose);
    const label = purposeLabel(purpose);
    const timed = Number(r.timed);
    const firstSum = r.first === null ? 0 : Number(r.first) * timed;
    const seen = merged.get(label);
    const next = seen
      ? { ...seen, calls: seen.calls + Number(r.calls), totalMs: seen.totalMs + Number(r.ms), tokens: seen.tokens + Number(r.tokens), timed: seen.timed + timed, firstSum: seen.firstSum + firstSum }
      : { label, aux: AUX_PURPOSES.includes(purpose), calls: Number(r.calls), totalMs: Number(r.ms), tokens: Number(r.tokens), timed, firstSum, firstMs: null };
    merged.set(label, next);
  }
  const parts = [...merged.values()].map(({ timed, firstSum, ...p }) => ({ ...p, firstMs: timed ? Math.round(firstSum / timed) : null }))
    .sort((a, b) => b.totalMs - a.totalMs);
  const aux = [...merged.values()].filter((p) => p.aux);
  const auxTimed = aux.reduce((n, p) => n + p.timed, 0);
  const total = parts.reduce((n, p) => n + p.totalMs, 0);
  const writing = parts.filter((p) => p.label === "写作" || p.label === "开场" || p.label === "续写").reduce((n, p) => n + p.totalMs, 0);
  return {
    passages: count, since: from, parts,
    auxFirstMs: auxTimed ? Math.round(aux.reduce((n, p) => n + p.firstSum, 0) / auxTimed) : null,
    auxCalls: aux.reduce((n, p) => n + p.calls, 0),
    writingShare: total ? writing / total : null,
  };
}

/** Names that usually answer without thinking first; “mini” only as its own word, since every “gemini” contains it. */
export const FAST_MODEL = /flash|lite|turbo|haiku|instant|nano|(^|[^a-z])(mini|small|air)([^a-z]|$)/i;

/** Faster-looking models first: names that usually answer without thinking first. */
export function fastModelsFirst(models: string[], current: string | null): string[] {
  const fast = (m: string) => (FAST_MODEL.test(m) ? 0 : /think|reason|(^|[^a-z])(r1|o1|o3|pro)([^a-z]|$)/i.test(m) ? 2 : 1);
  return models.filter((m) => m !== current && !/embed|image|tts|audio|whisper|vision|rerank|moderation|dall|speech|ocr/i.test(m)).sort((a, b) => fast(a) - fast(b) || a.localeCompare(b));
}

/** “8 秒” / “不到 1 秒”. */
export function secondsText(ms: number): string {
  return ms < 1000 ? "不到 1 秒" : `${Math.round(ms / 1000)} 秒`;
}

// ============================================================================
// R44 F1 / I1 / I2: DevMode Turn Timeline & Story Health Check (read-only SQL)
// ============================================================================

export interface TurnTimelineStep {
  stepKey: string;
  purpose: string;
  label: string;
  model: string;
  status: string;
  toolCallCount: number;
  toolNames: string[];
  firstTokenMs: number | null;
  totalMs: number;
  promptTokens: number | null;
  cachedTokens: number | null;
  completionTokens: number | null;
}

export interface TurnTimelineBackground {
  purpose: string;
  label: string;
  at: string;
  startedAt: string | null;
  finishedAt: string | null;
  firstTokenMs: number | null;
  totalMs: number;
  outcome: string;
}

export interface TurnTimeline {
  runId: string | null;
  nodeId: string | null;
  status: string | null;
  startedAt: string | null;
  committedAt: string | null;
  contextAssemblyMs: number | null;
  hasContextReport: boolean;
  contextChars: number | null;
  budgetChars: number | null;
  toolRounds: number;
  totalToolCalls: number;
  firstTokenMs: number | null;
  totalModelMs: number;
  settleMs: number | null;
  wallMs: number | null;
  steps: TurnTimelineStep[];
  background: TurnTimelineBackground[];
}

export interface LatencyStats {
  count: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
}

export interface ContextLayerShare {
  key: string;
  label: string;
  avgChars: number;
  share: number;
}

export interface StoryHealthGroup {
  depth: string;
  model: string;
  turns: number;
  avgWritingRounds: number;
  firstTokenMs: LatencyStats;
  totalMs: LatencyStats;
}

export interface StoryHealthReport {
  worldId: string;
  turns: number;
  firstTokenMs: LatencyStats;
  totalMs: LatencyStats;
  avgWritingRounds: number;
  multiRoundTurns: number;
  noRecordTurns: number;
  noRecordRate: number;
  referenceReview: {
    triggeredTurns: number;
    triggeredRate: number;
    modifiedTurns: number;
    modifiedRate: number;
    modifiedPerTurnRate: number;
    avgMs: number | null;
  };
  cache: {
    promptTokens: number;
    cachedTokens: number;
    hitRate: number | null;
  };
  contextLayers: ContextLayerShare[];
  byGroup: StoryHealthGroup[];
}

function safeParseJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const val = JSON.parse(raw);
    return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function finiteNonNeg(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null;
}

function finitePos(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

function parseIsoMs(iso: unknown): number | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Nearest-rank percentile (`p` in 0..=100) over positive numeric samples. */
export function percentile(values: number[], p: number): number | null {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!valid.length) return null;
  const idx = Math.min(valid.length - 1, Math.max(0, Math.ceil((p / 100) * valid.length) - 1));
  return Math.round(valid[idx]);
}

export function computeLatencyStats(values: number[]): LatencyStats {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0);
  if (!valid.length) return { count: 0, avg: null, p50: null, p90: null };
  const total = valid.reduce((a, b) => a + b, 0);
  return {
    count: valid.length,
    avg: Math.round(total / valid.length),
    p50: percentile(valid, 50),
    p90: percentile(valid, 90),
  };
}

function runIdFromUsageId(usageId: string): string | null {
  const modelMarker = usageId.indexOf(":model:");
  if (modelMarker > 0) return usageId.slice(0, modelMarker);
  const colon = usageId.indexOf(":");
  return colon > 0 ? usageId.slice(0, colon) : null;
}

function usageRowRunId(u: Record<string, unknown>): string | null {
  if (typeof u.run_id === "string" && u.run_id.trim()) return u.run_id.trim();
  return runIdFromUsageId(String(u.id ?? ""));
}

/** Reads structured per-turn / per-run execution timeline without schema changes or AI requests (R44 F1 / I1). */
export async function turnTimeline(platform: Platform, nodeIdOrRunId: string): Promise<TurnTimeline | null> {
  if (!nodeIdOrRunId) return null;

  let nodeId: string | null = null;
  let runId: string | null = null;
  let nodeMeta: Record<string, unknown> | null = null;
  let nodeCreatedAt: string | null = null;

  const nodeRows = await platform.sql
    .query("SELECT id, meta_json, created_at FROM nodes WHERE id = ? LIMIT 1", [nodeIdOrRunId])
    .catch(() => []);
  if (nodeRows.length) {
    nodeId = String(nodeRows[0].id);
    nodeMeta = safeParseJson(nodeRows[0].meta_json);
    nodeCreatedAt = typeof nodeRows[0].created_at === "string" ? nodeRows[0].created_at : null;
    if (typeof nodeMeta?.nativeRun === "string" && nodeMeta.nativeRun.trim()) {
      runId = nodeMeta.nativeRun.trim();
    }
  }

  let runRow: Record<string, unknown> | null = null;
  if (!runId) {
    const directRuns = await platform.sql
      .query(
        "SELECT id, status, plan_json, draft_json, result_json, created_at, updated_at FROM execution_runs WHERE id = ? LIMIT 1",
        [nodeIdOrRunId],
      )
      .catch(() => []);
    if (directRuns.length) {
      runRow = directRuns[0];
      runId = String(runRow.id);
    } else if (nodeId) {
      const byNodeRuns = await platform.sql
        .query(
          "SELECT id, status, plan_json, draft_json, result_json, created_at, updated_at FROM execution_runs WHERE json_extract(result_json, '$.nodeId') = ? AND COALESCE(json_extract(plan_json, '$.kind'), '') <> 'maintain' ORDER BY created_at DESC LIMIT 1",
          [nodeId],
        )
        .catch(() => []);
      if (byNodeRuns.length) {
        runRow = byNodeRuns[0];
        runId = String(runRow.id);
      }
    }
  } else {
    const fetchedRuns = await platform.sql
      .query(
        "SELECT id, status, plan_json, draft_json, result_json, created_at, updated_at FROM execution_runs WHERE id = ? LIMIT 1",
        [runId],
      )
      .catch(() => []);
    if (fetchedRuns.length) runRow = fetchedRuns[0];
  }

  if (runRow && !nodeId) {
    const resObj = safeParseJson(runRow.result_json);
    if (typeof resObj?.nodeId === "string" && resObj.nodeId.trim()) {
      nodeId = resObj.nodeId.trim();
      const linkedNodes = await platform.sql
        .query("SELECT meta_json, created_at FROM nodes WHERE id = ? LIMIT 1", [nodeId])
        .catch(() => []);
      if (linkedNodes.length) {
        nodeMeta = safeParseJson(linkedNodes[0].meta_json);
        nodeCreatedAt = typeof linkedNodes[0].created_at === "string" ? linkedNodes[0].created_at : null;
      }
    }
  }

  // If autoplay parent run was passed, inspect its active/latest child run steps when parent itself has no model steps.
  let planObj = runRow ? safeParseJson(runRow.plan_json) : null;
  let draftObj = runRow ? safeParseJson(runRow.draft_json) : null;
  let stepTargetRunId = runId;
  if (runId && planObj?.kind === "autoplay") {
    const childFromDraft = typeof draftObj?.childId === "string" && draftObj.childId.trim() ? draftObj.childId.trim() : null;
    if (childFromDraft) {
      stepTargetRunId = childFromDraft;
    } else {
      const childRows = await platform.sql
        .query("SELECT id FROM execution_runs WHERE parent_run = ? ORDER BY rowid DESC LIMIT 1", [runId])
        .catch(() => []);
      if (childRows.length) stepTargetRunId = String(childRows[0].id);
    }
  }

  const usageRows = nodeId
    ? await platform.sql
        .query(
          "SELECT * FROM usage WHERE node_id = ? ORDER BY rowid ASC",
          [nodeId],
        )
        .catch(() => [])
    : runId
      ? await platform.sql
          .query(
            "SELECT * FROM usage WHERE id = ? OR id LIKE ? ORDER BY rowid ASC",
            [runId, `${runId}:%`],
          )
          .catch(() => [])
      : [];

  if (!stepTargetRunId && usageRows.length) {
    for (const u of usageRows) {
      const base = purposeBase(String(u.purpose ?? ""));
      if (!(BACKGROUND_TURN_PURPOSES as readonly string[]).includes(base)) {
        const inferred = runIdFromUsageId(String(u.id ?? ""));
        if (inferred) {
          stepTargetRunId = inferred;
          runId = inferred;
          break;
        }
      }
    }
    if (!runRow && runId) {
      const inferredRuns = await platform.sql
        .query(
          "SELECT id, status, plan_json, draft_json, result_json, created_at, updated_at FROM execution_runs WHERE id = ? LIMIT 1",
          [runId],
        )
        .catch(() => []);
      if (inferredRuns.length) {
        runRow = inferredRuns[0];
        planObj = safeParseJson(runRow.plan_json);
        draftObj = safeParseJson(runRow.draft_json);
      }
    }
  }

  const rawStepRows = stepTargetRunId
    ? await platform.sql
        .query(
          "SELECT step_key, kind, status, input_json, output_json FROM execution_steps WHERE run_id = ? ORDER BY rowid ASC",
          [stepTargetRunId],
        )
        .catch(() => [])
    : [];

  if (!nodeId && !runRow && !usageRows.length && !rawStepRows.length) {
    return null;
  }

  let hasContextReport = false;
  let contextAssemblyMs: number | null = null;
  let contextChars: number | null = null;
  let budgetChars: number | null = null;

  const inspectContextReport = (rep: Record<string, unknown> | null) => {
    if (!rep) return;
    hasContextReport = true;
    if (contextChars === null) contextChars = finiteNonNeg(rep.chars);
    if (budgetChars === null) budgetChars = finiteNonNeg(rep.budgetChars);
    if (contextAssemblyMs === null) {
      contextAssemblyMs = finiteNonNeg(rep.assemblyMs) ?? finiteNonNeg(rep.ms);
    }
  };

  for (const s of rawStepRows) {
    const stepRep = extractStepContextReport(s);
    if (stepRep) inspectContextReport(stepRep);
  }
  const metaPlan = planObj?.meta && typeof planObj.meta === "object" ? (planObj.meta as Record<string, unknown>) : null;
  if (budgetChars === null && metaPlan) budgetChars = finiteNonNeg(metaPlan.budgetChars);
  if (metaPlan?.contextUsage && typeof metaPlan.contextUsage === "object") {
    inspectContextReport(metaPlan.contextUsage as Record<string, unknown>);
  }
  for (const holder of [draftObj, nodeMeta]) {
    if (holder?.contextReports && typeof holder.contextReports === "object") {
      const reports = holder.contextReports as Record<string, unknown>;
      const firstReport = (reports["writing:0"] ?? Object.values(reports)[0]) as Record<string, unknown> | undefined;
      if (firstReport && typeof firstReport === "object") inspectContextReport(firstReport);
    }
    if (holder?.contextUsage && typeof holder.contextUsage === "object") {
      inspectContextReport(holder.contextUsage as Record<string, unknown>);
    }
  }

  const steps: TurnTimelineStep[] = [];
  for (const s of rawStepRows) {
    const stepKey = String(s.step_key ?? "");
    if (!stepKey.startsWith("model:")) continue;
    const inputObj = safeParseJson(s.input_json);
    const outputObj = safeParseJson(s.output_json);
    const purpose = typeof inputObj?.purpose === "string" ? inputObj.purpose : String(s.kind ?? "turn");
    const model = typeof inputObj?.model === "string" ? inputObj.model : "";
    const toolCalls = Array.isArray(outputObj?.toolCalls) ? outputObj.toolCalls : [];
    const toolNames = toolCalls
      .map((tc) => {
        if (!tc || typeof tc !== "object") return "";
        const fn = (tc as Record<string, unknown>).function;
        return fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string"
          ? String((fn as Record<string, unknown>).name)
          : "";
      })
      .filter(Boolean);
    const usageVal = outputObj?.usage && typeof outputObj.usage === "object"
      ? (outputObj.usage as Record<string, unknown>)
      : null;
    const promptTokens = finiteNonNeg(usageVal?.prompt_tokens);
    const completionTokens = finiteNonNeg(usageVal?.completion_tokens);
    const rawStepCached = extractCachedTokens(usageVal);
    const cachedTokens = rawStepCached !== null
      ? (promptTokens !== null ? Math.min(promptTokens, rawStepCached) : rawStepCached)
      : null;
    steps.push({
      stepKey,
      purpose,
      label: purposeLabel(purpose),
      model,
      status: String(s.status ?? "done"),
      toolCallCount: toolCalls.length,
      toolNames,
      firstTokenMs: finitePos(outputObj?.firstTokenMs),
      totalMs: finiteNonNeg(outputObj?.totalMs) ?? 0,
      promptTokens,
      cachedTokens,
      completionTokens,
    });
  }

  // Fallback to foreground usage rows when execution_steps were pruned (>14 days) or absent.
  if (!steps.length && usageRows.length) {
    const fgRows = usageRows.filter(
      (u) => !(BACKGROUND_TURN_PURPOSES as readonly string[]).includes(purposeBase(String(u.purpose ?? "turn"))),
    );
    const scopedFgRows = stepTargetRunId
      ? (() => {
          const matched = fgRows.filter((u) => usageRowRunId(u) === stepTargetRunId);
          return matched.length ? matched : fgRows;
        })()
      : fgRows;
    let idx = 0;
    for (const u of scopedFgRows) {
      const purpose = String(u.purpose ?? "turn");
      idx += 1;
      const promptTokens = finiteNonNeg(u.prompt_tokens);
      const rawCached = finiteNonNeg(u.cached_tokens);
      const cachedTokens = rawCached !== null
        ? (promptTokens !== null ? Math.min(promptTokens, rawCached) : rawCached)
        : null;
      steps.push({
        stepKey: `usage:${idx}`,
        purpose,
        label: purposeLabel(purpose),
        model: String(u.model ?? ""),
        status: String(u.outcome ?? "ok"),
        toolCallCount: 0,
        toolNames: [],
        firstTokenMs: finitePos(u.first_token_ms),
        totalMs: finiteNonNeg(u.total_ms) ?? 0,
        promptTokens,
        cachedTokens,
        completionTokens: finiteNonNeg(u.completion_tokens),
      });
    }
  }

  let maintStartedAt: string | null = null;
  let maintFinishedAt: string | null = null;
  if (runId || nodeId) {
    const maintRuns = await platform.sql
      .query(
        runId
          ? "SELECT created_at, updated_at FROM execution_runs WHERE id = ? OR (COALESCE(json_extract(plan_json, '$.kind'), '') = 'maintain' AND json_extract(plan_json, '$.meta.maintainNode') = ?) ORDER BY created_at DESC LIMIT 1"
          : "SELECT created_at, updated_at FROM execution_runs WHERE COALESCE(json_extract(plan_json, '$.kind'), '') = 'maintain' AND json_extract(plan_json, '$.meta.maintainNode') = ? ORDER BY created_at DESC LIMIT 1",
        runId ? [`${runId}~maintain`, nodeId ?? ""] : [nodeId!],
      )
      .catch(() => []);
    if (maintRuns.length) {
      maintStartedAt = typeof maintRuns[0].created_at === "string" ? maintRuns[0].created_at : null;
      maintFinishedAt = typeof maintRuns[0].updated_at === "string" ? maintRuns[0].updated_at : null;
    }
  }

  const background: TurnTimelineBackground[] = usageRows
    .filter((u) => (BACKGROUND_TURN_PURPOSES as readonly string[]).includes(purposeBase(String(u.purpose ?? ""))))
    .map((u) => {
      const purpose = String(u.purpose ?? "");
      return {
        purpose,
        label: purposeLabel(purpose),
        at: String(u.at ?? ""),
        startedAt: maintStartedAt,
        finishedAt: maintFinishedAt ?? (typeof u.at === "string" ? u.at : null),
        firstTokenMs: finitePos(u.first_token_ms),
        totalMs: finiteNonNeg(u.total_ms) ?? 0,
        outcome: String(u.outcome ?? "ok"),
      };
    });

  const startedAt = typeof runRow?.created_at === "string" ? runRow.created_at : null;
  const runUpdatedAt = typeof runRow?.updated_at === "string" ? runRow.updated_at : null;
  const committedAt = nodeCreatedAt ?? runUpdatedAt;

  const totalModelMs = steps.reduce((acc, s) => acc + s.totalMs, 0);
  const startMs = parseIsoMs(startedAt);
  const endMs = parseIsoMs(runUpdatedAt ?? committedAt);
  const nodeMs = parseIsoMs(nodeCreatedAt);
  const wallMs = startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;

  let settleMs: number | null = null;
  if (nodeMs !== null && parseIsoMs(runUpdatedAt) !== null) {
    settleMs = Math.max(0, parseIsoMs(runUpdatedAt)! - nodeMs);
  } else if (wallMs !== null && steps.length > 0) {
    const nonModelMs = Math.max(0, wallMs - totalModelMs - (contextAssemblyMs ?? 0));
    settleMs = nonModelMs;
  }
  if (contextAssemblyMs === null && wallMs !== null && settleMs !== null) {
    contextAssemblyMs = Math.max(0, wallMs - totalModelMs - settleMs);
  }

  // Visible first-word latency: sum of prior tool-lookup writing steps + final prose writing step's firstTokenMs.
  const writingSteps = steps.filter((s) => WRITING.includes(purposeBase(s.purpose)));
  let firstTokenMs: number | null = null;
  if (writingSteps.length > 0) {
    const proseIdx = writingSteps.findIndex((s, i) => s.toolCallCount === 0 || i === writingSteps.length - 1);
    const chosenIdx = proseIdx >= 0 ? proseIdx : writingSteps.length - 1;
    const prefixMs = writingSteps.slice(0, chosenIdx).reduce((acc, s) => acc + s.totalMs, 0);
    const stepFirst = writingSteps[chosenIdx].firstTokenMs;
    if (stepFirst !== null) firstTokenMs = prefixMs + stepFirst;
  }
  if (firstTokenMs === null) {
    firstTokenMs = finitePos(nodeMeta?.firstTokenMs) ?? steps.find((s) => s.firstTokenMs !== null)?.firstTokenMs ?? null;
  }

  const toolRounds = steps.filter((s) => s.toolCallCount > 0).length;
  const totalToolCalls = steps.reduce((acc, s) => acc + s.toolCallCount, 0);

  return {
    runId,
    nodeId,
    status: typeof runRow?.status === "string" ? runRow.status : (nodeId ? "committed" : null),
    startedAt,
    committedAt,
    contextAssemblyMs,
    hasContextReport,
    contextChars,
    budgetChars,
    toolRounds,
    totalToolCalls,
    firstTokenMs,
    totalModelMs,
    settleMs,
    wallMs,
    steps,
    background,
  };
}

const ROLE_LAYER_LABELS: [string, string][] = [
  ["system", "系统与固定设定"],
  ["user", "本段资料与输入"],
  ["assistant", "前文与历史回复"],
  ["toolResults", "查阅工具返回"],
  ["tools", "工具说明"],
];

function extractStepContextReport(s: Record<string, unknown>): Record<string, unknown> | null {
  const out = safeParseJson(s.output_json);
  const inp = safeParseJson(s.input_json);
  if (s.step_key === "context_report" || s.kind === "context_report") {
    const base = out ?? inp;
    if (!base) return null;
    for (const nested of [base.contextReport, base.context_report, base.report]) {
      if (nested && typeof nested === "object" && !Array.isArray(nested)) return nested as Record<string, unknown>;
    }
    return base;
  }
  for (const nested of [out?.contextReport, out?.context_report, inp?.contextReport, inp?.context_report]) {
    if (nested && typeof nested === "object" && !Array.isArray(nested)) return nested as Record<string, unknown>;
  }
  return null;
}

function extractLayersFromReport(rep: Record<string, unknown> | null): { key: string; label: string; chars: number }[] | null {
  if (!rep) return null;
  if (Array.isArray(rep.layers) && rep.layers.length > 0) {
    const parsed = rep.layers
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const l = item as Record<string, unknown>;
        const chars = finiteNonNeg(l.chars);
        if (chars === null) return null;
        const key = typeof l.key === "string" && l.key ? l.key : "layer";
        const label = typeof l.label === "string" && l.label ? l.label : key;
        return { key, label, chars };
      })
      .filter((x): x is { key: string; label: string; chars: number } => x !== null && x.chars > 0);
    if (parsed.length > 0) return parsed;
  }
  const roleItems: { key: string; label: string; chars: number }[] = [];
  for (const [key, label] of ROLE_LAYER_LABELS) {
    const chars = finiteNonNeg(rep[key]);
    if (chars !== null && chars > 0) roleItems.push({ key, label, chars });
  }
  return roleItems.length > 0 ? roleItems : null;
}

/** Computes 20-turn efficiency & accuracy health report for `worldId` without extra AI calls (R44 I2 / G2 / G8 / I1). */
export async function storyHealthReport(platform: Platform, worldId: string, limit = 20): Promise<StoryHealthReport | null> {
  if (!worldId || limit <= 0) return null;
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));

  const nodeRows = await platform.sql
    .query(
      "SELECT id, kind, status, meta_json FROM nodes WHERE world_id = ? AND kind IN ('opening', 'turn') AND COALESCE(status, 'ok') <> 'interrupted' ORDER BY seq DESC, rowid DESC LIMIT ?",
      [worldId, safeLimit],
    )
    .catch(() => []);

  interface TurnSlot {
    nodeId: string;
    status: string;
    meta: Record<string, unknown> | null;
    runId: string | null;
  }

  let turnSlots: TurnSlot[] = nodeRows.map((r) => {
    const meta = safeParseJson(r.meta_json);
    return {
      nodeId: String(r.id),
      status: typeof r.status === "string" ? r.status : "ok",
      meta,
      runId: typeof meta?.nativeRun === "string" && meta.nativeRun.trim() ? meta.nativeRun.trim() : null,
    };
  });

  if (!turnSlots.length) {
    const fallbackUsage = await platform.sql
      .query(
        `SELECT u.node_id, MIN(julianday(u.at)) AS ts FROM usage u
         WHERE u.world_id = ? AND u.node_id IS NOT NULL AND ${PURPOSE_SQL} IN (${IN_LIST(WRITING)})
         GROUP BY u.node_id ORDER BY ts DESC LIMIT ?`,
        [worldId, ...WRITING, safeLimit],
      )
      .catch(() => []);
    if (!fallbackUsage.length) return null;
    turnSlots = fallbackUsage.map((r) => ({ nodeId: String(r.node_id), status: "ok", meta: null, runId: null }));
  }

  const nodeIds = turnSlots.map((t) => t.nodeId);
  const usageRows = await platform.sql
    .query(
      `SELECT * FROM usage WHERE world_id = ? AND node_id IN (${IN_LIST(nodeIds)}) ORDER BY rowid ASC`,
      [worldId, ...nodeIds],
    )
    .catch(() => []);

  const usageByNode = new Map<string, Record<string, unknown>[]>();
  for (const row of usageRows) {
    const nid = String(row.node_id ?? "");
    const list = usageByNode.get(nid) ?? [];
    list.push(row);
    usageByNode.set(nid, list);
  }

  for (const slot of turnSlots) {
    if (!slot.runId) {
      const uList = usageByNode.get(slot.nodeId) ?? [];
      for (const u of uList) {
        const base = purposeBase(String(u.purpose ?? ""));
        if (!(BACKGROUND_TURN_PURPOSES as readonly string[]).includes(base)) {
          const inferred = runIdFromUsageId(String(u.id ?? ""));
          if (inferred) {
            slot.runId = inferred;
            break;
          }
        }
      }
    }
  }

  // Also check execution_runs by result_json.nodeId for any turn still missing runId
  const missingNodeIds = turnSlots.filter((s) => !s.runId).map((s) => s.nodeId);
  if (missingNodeIds.length > 0) {
    const runRowsByNode = await platform.sql
      .query(
        `SELECT id, json_extract(result_json, '$.nodeId') AS node_id FROM execution_runs
         WHERE world_id = ? AND json_extract(result_json, '$.nodeId') IN (${IN_LIST(missingNodeIds)})
         AND COALESCE(json_extract(plan_json, '$.kind'), '') <> 'maintain'`,
        [worldId, ...missingNodeIds],
      )
      .catch(() => []);
    const mapByNode = new Map<string, string>();
    for (const r of runRowsByNode) {
      if (typeof r.node_id === "string" && typeof r.id === "string") mapByNode.set(r.node_id, r.id);
    }
    for (const slot of turnSlots) {
      if (!slot.runId && mapByNode.has(slot.nodeId)) slot.runId = mapByNode.get(slot.nodeId)!;
    }
  }

  const runIds = [...new Set(turnSlots.map((s) => s.runId).filter((id): id is string => !!id))];
  const stepRows = runIds.length
    ? await platform.sql
        .query(
          `SELECT run_id, step_key, kind, status, input_json, output_json FROM execution_steps
           WHERE run_id IN (${IN_LIST(runIds)}) ORDER BY rowid ASC`,
          runIds,
        )
        .catch(() => [])
    : [];
  const runMetaRows = runIds.length
    ? await platform.sql
        .query(
          `SELECT id, plan_json, draft_json FROM execution_runs WHERE id IN (${IN_LIST(runIds)})`,
          runIds,
        )
        .catch(() => [])
    : [];

  const stepsByRun = new Map<string, Record<string, unknown>[]>();
  for (const s of stepRows) {
    const rid = String(s.run_id ?? "");
    const list = stepsByRun.get(rid) ?? [];
    list.push(s);
    stepsByRun.set(rid, list);
  }
  const runRowById = new Map<string, Record<string, unknown>>();
  for (const r of runMetaRows) runRowById.set(String(r.id), r);

  const firstTokens: number[] = [];
  const totalTimes: number[] = [];
  let totalWritingRounds = 0;
  let multiRoundTurns = 0;
  let noRecordTurns = 0;
  let reviewTriggeredTurns = 0;
  let reviewModifiedTurns = 0;
  const reviewMsSamples: number[] = [];
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;

  const layerTotals = new Map<string, { key: string; label: string; sumChars: number }>();
  let layerSampleCount = 0;

  const groupBuckets = new Map<string, { depth: string; model: string; turns: number; writingRounds: number; firstMs: number[]; totalMs: number[] }>();

  for (const slot of turnSlots) {
    const uList = usageByNode.get(slot.nodeId) ?? [];
    const fgUsage = uList.filter((u) => !(BACKGROUND_TURN_PURPOSES as readonly string[]).includes(purposeBase(String(u.purpose ?? ""))));
    const writingUsage = fgUsage.filter((u) => WRITING.includes(purposeBase(String(u.purpose ?? ""))));
    const rSteps = slot.runId ? stepsByRun.get(slot.runId) ?? [] : [];
    const modelSteps = rSteps.filter((s) => String(s.step_key ?? "").startsWith("model:"));

    // Writing rounds count (`writing:0`, `writing:1`, `writing:2` per node_id)
    const writingStepsFromExec = modelSteps.filter((s) => {
      const inp = safeParseJson(s.input_json);
      const p = typeof inp?.purpose === "string" ? inp.purpose : String(s.kind ?? "");
      return WRITING.includes(purposeBase(p));
    });
    const rounds = writingUsage.length > 0
      ? writingUsage.length
      : writingStepsFromExec.length > 0
        ? writingStepsFromExec.length
        : 1;
    totalWritingRounds += rounds;
    if (rounds > 1) multiRoundTurns += 1;

    // First-token ms & total foreground ms
    let turnFirstMs: number | null = null;
    if (writingUsage.length > 0) {
      const lastIdx = writingUsage.length - 1;
      const prefixMs = writingUsage.slice(0, lastIdx).reduce((acc, u) => acc + (finiteNonNeg(u.total_ms) ?? 0), 0);
      const lastFirst = finitePos(writingUsage[lastIdx].first_token_ms);
      if (lastFirst !== null) turnFirstMs = prefixMs + lastFirst;
      else turnFirstMs = finitePos(writingUsage[0].first_token_ms);
    }
    if (turnFirstMs === null) {
      turnFirstMs = finitePos(slot.meta?.firstTokenMs);
    }
    if (turnFirstMs !== null) firstTokens.push(turnFirstMs);

    const fgSumMs = fgUsage.reduce((acc, u) => acc + (finiteNonNeg(u.total_ms) ?? 0), 0);
    const turnTotalMs = fgSumMs > 0 ? fgSumMs : finitePos(slot.meta?.totalMs);
    if (turnTotalMs !== null) totalTimes.push(turnTotalMs);

    // Fallback `extract` / `no_record`
    const hadNoRecord = slot.status === "no_record" || fgUsage.some(
      (u) => purposeBase(String(u.purpose ?? "")) === "extract" || String(u.outcome ?? "") === "no_record",
    );
    if (hadNoRecord) noRecordTurns += 1;

    // Reference review (`nodes.meta_json.referenceReview` + `reference-review*` usage)
    const reviewCalls = fgUsage.filter((u) => {
      const b = purposeBase(String(u.purpose ?? ""));
      return b === "reference-review" || b === "reference-review-lite";
    });
    for (const rc of reviewCalls) {
      const ms = finitePos(rc.total_ms);
      if (ms !== null) reviewMsSamples.push(ms);
    }
    const rr = slot.meta?.referenceReview && typeof slot.meta.referenceReview === "object"
      ? (slot.meta.referenceReview as Record<string, unknown>)
      : null;
    const rrTriggered = reviewCalls.length > 0
      || (rr !== null && rr.reason !== "no_passages" && (rr.status === "reviewed" || rr.status === "partial" || (Array.isArray(rr.issues) && rr.issues.length > 0)));
    if (rrTriggered) {
      reviewTriggeredTurns += 1;
      const modified = rr !== null && (
        (Array.isArray(rr.issues) && rr.issues.length > 0)
        || (typeof rr.replacement === "string" && rr.status === "reviewed")
      );
      if (modified) reviewModifiedTurns += 1;
    }

    // Cache hit tokens from `execution_steps` (fallback to `node.meta.usage`, then `usage.cached_tokens`)
    if (modelSteps.length > 0) {
      for (const s of modelSteps) {
        const out = safeParseJson(s.output_json);
        const uObj = out?.usage && typeof out.usage === "object" ? (out.usage as Record<string, unknown>) : null;
        const pTok = finiteNonNeg(uObj?.prompt_tokens);
        const cTok = extractCachedTokens(uObj);
        if (pTok !== null) {
          totalPromptTokens += pTok;
          if (cTok !== null) totalCachedTokens += Math.min(pTok, cTok);
        }
      }
    } else if (slot.meta?.usage && typeof slot.meta.usage === "object") {
      const uObj = slot.meta.usage as Record<string, unknown>;
      const pTok = finiteNonNeg(uObj.prompt_tokens);
      const cTok = extractCachedTokens(uObj);
      if (pTok !== null) {
        totalPromptTokens += pTok;
        if (cTok !== null) totalCachedTokens += Math.min(pTok, cTok);
      }
    } else if (fgUsage.length > 0) {
      const scopedFg = slot.runId
        ? (() => {
            const matched = fgUsage.filter((u) => usageRowRunId(u) === slot.runId);
            return matched.length ? matched : fgUsage;
          })()
        : fgUsage;
      for (const u of scopedFg) {
        const pTok = finiteNonNeg(u.prompt_tokens);
        const cTok = finiteNonNeg(u.cached_tokens);
        if (pTok !== null) {
          totalPromptTokens += pTok;
          if (cTok !== null) totalCachedTokens += Math.min(pTok, cTok);
        }
      }
    }

    // Context layer character shares
    let extractedLayers: { key: string; label: string; chars: number }[] | null = null;
    for (const s of rSteps) {
      const rep = extractStepContextReport(s);
      if (rep) {
        extractedLayers = extractLayersFromReport(rep);
        if (extractedLayers) break;
      }
    }
    if (!extractedLayers && slot.runId && runRowById.has(slot.runId)) {
      const rrRow = runRowById.get(slot.runId)!;
      const pJson = safeParseJson(rrRow.plan_json);
      const pMeta = pJson?.meta && typeof pJson.meta === "object" ? (pJson.meta as Record<string, unknown>) : null;
      if (pMeta?.contextUsage && typeof pMeta.contextUsage === "object") {
        extractedLayers = extractLayersFromReport(pMeta.contextUsage as Record<string, unknown>);
      }
      if (!extractedLayers) {
        const dJson = safeParseJson(rrRow.draft_json);
        if (dJson?.contextReports && typeof dJson.contextReports === "object") {
          const reps = dJson.contextReports as Record<string, unknown>;
          const rep0 = (reps["writing:0"] ?? Object.values(reps)[0]) as Record<string, unknown> | undefined;
          if (rep0 && typeof rep0 === "object") extractedLayers = extractLayersFromReport(rep0);
        }
      }
    }
    if (!extractedLayers && slot.meta) {
      if (slot.meta.contextUsage && typeof slot.meta.contextUsage === "object") {
        extractedLayers = extractLayersFromReport(slot.meta.contextUsage as Record<string, unknown>);
      }
      if (!extractedLayers && slot.meta.contextReports && typeof slot.meta.contextReports === "object") {
        const reps = slot.meta.contextReports as Record<string, unknown>;
        const rep0 = (reps["writing:0"] ?? Object.values(reps)[0]) as Record<string, unknown> | undefined;
        if (rep0 && typeof rep0 === "object") extractedLayers = extractLayersFromReport(rep0);
      }
    }
    if (extractedLayers && extractedLayers.length > 0) {
      layerSampleCount += 1;
      for (const l of extractedLayers) {
        const prev = layerTotals.get(l.key);
        if (prev) prev.sumChars += l.chars;
        else layerTotals.set(l.key, { key: l.key, label: l.label, sumChars: l.chars });
      }
    }

    // Group by tier (depth) & model
    const depth = typeof slot.meta?.depth === "string" && slot.meta.depth ? slot.meta.depth : "standard";
    const model = (typeof slot.meta?.model === "string" && slot.meta.model)
      || (writingUsage[0]?.model ? String(writingUsage[0].model) : "")
      || "unknown";
    const gKey = `${depth}\0${model}`;
    const bucket = groupBuckets.get(gKey) ?? { depth, model, turns: 0, writingRounds: 0, firstMs: [], totalMs: [] };
    bucket.turns += 1;
    bucket.writingRounds += rounds;
    if (turnFirstMs !== null) bucket.firstMs.push(turnFirstMs);
    if (turnTotalMs !== null) bucket.totalMs.push(turnTotalMs);
    groupBuckets.set(gKey, bucket);
  }

  const turns = turnSlots.length;
  const contextLayers: ContextLayerShare[] = [];
  if (layerSampleCount > 0) {
    const entries = [...layerTotals.values()].sort((a, b) => b.sumChars - a.sumChars);
    const totalSumChars = entries.reduce((acc, item) => acc + item.sumChars, 0);
    for (const item of entries) {
      contextLayers.push({
        key: item.key,
        label: item.label,
        avgChars: Math.round(item.sumChars / layerSampleCount),
        share: totalSumChars > 0 ? item.sumChars / totalSumChars : 0,
      });
    }
  }

  const byGroup: StoryHealthGroup[] = [...groupBuckets.values()]
    .sort((a, b) => b.turns - a.turns)
    .map((g) => ({
      depth: g.depth,
      model: g.model,
      turns: g.turns,
      avgWritingRounds: Number((g.writingRounds / g.turns).toFixed(2)),
      firstTokenMs: computeLatencyStats(g.firstMs),
      totalMs: computeLatencyStats(g.totalMs),
    }));

  const avgReviewMs = reviewMsSamples.length
    ? Math.round(reviewMsSamples.reduce((a, b) => a + b, 0) / reviewMsSamples.length)
    : null;

  return {
    worldId,
    turns,
    firstTokenMs: computeLatencyStats(firstTokens),
    totalMs: computeLatencyStats(totalTimes),
    avgWritingRounds: Number((totalWritingRounds / turns).toFixed(2)),
    multiRoundTurns,
    noRecordTurns,
    noRecordRate: noRecordTurns / turns,
    referenceReview: {
      triggeredTurns: reviewTriggeredTurns,
      triggeredRate: reviewTriggeredTurns / turns,
      modifiedTurns: reviewModifiedTurns,
      modifiedRate: reviewTriggeredTurns > 0 ? reviewModifiedTurns / reviewTriggeredTurns : 0,
      modifiedPerTurnRate: reviewModifiedTurns / turns,
      avgMs: avgReviewMs,
    },
    cache: {
      promptTokens: totalPromptTokens,
      cachedTokens: totalCachedTokens,
      hitRate: hitRateOf(totalCachedTokens, totalPromptTokens),
    },
    contextLayers,
    byGroup,
  };
}
