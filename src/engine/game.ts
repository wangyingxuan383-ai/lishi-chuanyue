// Game session facade: native opening, turns, variants and recovery, plus
// local edits, context previews and auxiliary writing jobs.
import { depthBudget, depthOf, referenceReview } from "./depth";
import { DEFAULT_CONTEXT_TOKENS, effectiveContextTokens, modelWindowTokensOf } from "./contextBudget";
import { EPILOGUE_PROMPT_VERSION, epilogueMessages, parseEpilogueReply } from "./prompt/epilogue";
import { isChosen, scopeNote, scopedMaterial, type SourceScope } from "./sources/scope";
import { carryNotes, commitCarrySeeds, getNote, listStoryNotes, markNotesStale, newLocalNote, newNote, newStoryNote, noteOffRoute, noteReplyProblem, notesForTurn, prepareCarrySnapshot, restartOnRoute, runNote, saveNote, startNoteUpdate, type CanonNote, type CarriedNoteSeed, type NoteBrief } from "./sources/notes";
import { parseReviseEntry, parseReviseRules, reviseEntryMessages, reviseRulesMessages, type ReviseContext, type ReviseEntry, type ReviseEntryResult, type ReviseRules } from "./prompt/revise";
import { validateContinuity, readContinuity } from "./continuity";
import { formatDate } from "./calendar/date";
import { eraContext, eraPack } from "./era";
import { packCards } from "./era/card";
import { PlatformError, type ExecutionSnapshot, type Failure, type Platform, type SqlStatement } from "../platform";
import { migrate } from "./db/migrate";
import { Repo } from "./db/repo";
import { ChatError, compactChatMessages, DEFAULT_TIMEOUTS, isMaxTokensError, outputWasTruncated, retryDecision, streamChat, type ChatMessage, type ChatResult } from "./llm/chat";
import { hasChinese, isRefusal, refusedFinish } from "./llm/refusal";
import {
  assistMessages, buildTurnContext, writingContextTemplate, renderState, continueMessages, extractMessages, openingExtractMessages, openingMessages, PROMPT_VERSION,
  type Arrival, type ContextLayer, type OpeningInput, type SetupDraft, type TurnPromptInput,
  canonNotesBlock,
  fitNotes,
  notesRoom,
} from "./prompt/turn";
import { CODEX_FREE_PROMPT_VERSION, CODEX_PROMPT_VERSION, codexMessages, codexPatch, codexSummary, type CodexInput } from "./prompt/codex";
import { UPKEEP_EVERY, UPKEEP_FREE_PROMPT_VERSION, UPKEEP_PROMPT_VERSION, parseStatusTidy, statusTidyMessages, upkeepMessages } from "./prompt/upkeep";
import { CHAPTER_FREE_PROMPT_VERSION, CHAPTER_PROMPT_VERSION, chapterMessages, parseChapter } from "./prompt/chapter";
import { askMessages } from "./prompt/ask";
import { tabooLine, type TabooHit } from "./era/taboo";
import { completeJson, lenientJson } from "./record/parse";
import { applyRecord, type Chip, type TurnRecord } from "./state/apply";
import { skipSpanMinutes } from "./calendar/duration";
import { fortuneMode, isFortune, rollFortune, type Fortune } from "./fortune";
import { packTimeline } from "./timeline";
import { newId } from "./db/repo";
import { challengeInputOf, newChallenge, newScript, scriptInputOf, type ChallengeInput, type ScriptInput } from "./modes";
import { draftChallengeMessages, draftScriptMessages, parseChallengeDraft, parseScriptDraft, type DraftInput } from "./prompt/draft";
import * as tree from "./tree";
import { DEFAULT_SETTINGS, type ActionMode, type Chapter, type StoryNode, type WorldEpilogue, type WorldSettings, type WorldState } from "./types";
import { analysisJobs, ensureSourceChunkIndex, fitReference, getBookHeader, getBookOutline, readBookSection, referenceBlock, referenceContext, referenceEvidenceBlock, referenceInstructionsBlock, saveJob, SOURCE_PROMPT_VERSION } from "./sources/library";
import { sourceAnalysisMessages, sourceAnalysisResult } from "./sources/analysis";
import { validBinding, type SourceBinding, type AnalysisJob, type SourceBook } from "./sources/types";
import { asJson, startRun, type RunPlan } from "./execution";
import { abilityCardName, assertWritingAnchor, headFollowsUpkeep, isLatestPassage, resolveRevisionSource, CANON_WRITING_PROMPT_VERSION, canonCorrectionRules, canonStop, CanonStop, factSyncRules, parseFactSync, type FactSyncRequest, correctionRecordChanges, isOpeningSeed, recoverOpeningSeed, MISSING_OPENING_SEED, MISSING_OPENING_SEED_REVISE, MISSING_OPENING_SEED_SYNC, parsePlayerRevision, playerRevisionRules, WritingError, type CanonCorrectionRequest, type CanonCorrectionHandle, type CanonCorrectionPreview, type PlayerRevisionPreview, type PlayerRevisionRequest } from "./writing/assist";

export type { ChallengeInput, ScriptInput } from "./modes";

export interface LlmConfig {
  protocol?: "chat-completions" | "openai-responses" | "anthropic" | "gemini";
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  slot: string;
  url: string;
  model: string;
  auxModel?: string;
  includeUsage: boolean;
  maxTokens?: number;
  extra?: Record<string, unknown>;
  /** Target input tokens per turn (PLAN §5.3: 12k, hard cap 7/6 of it). */
  contextTokens?: number;
}

/** The next turn's request as the context viewer shows it (R04-T004). */
export interface ContextPreview {
  messages: ChatMessage[];
  layers: ContextLayer[];
  chars: number;
  budgetChars: number;
  /** Tokens per character, learned from what the service reported. */
  ratio: number;
  calibrated: boolean;
}

/**
 * Why a generation stopped (R30, D166). The native engine records the kind with
 * the run; it is never guessed from the error's words for new runs.
 * `limit`: the run used its own allowance and paused; it can be continued (D159).
 * `busy`: another task holds the story. `interrupted`: the app closed or lost the
 * story before the passage finished. `setup`: no key, or the key is bound elsewhere.
 */
export type FailReason =
  | "network" | "timeout" | "stream" | "http" | "auth" | "quota" | "context"
  | "refused" | "empty" | "format" | "review" | "settle" | "stale" | "busy"
  | "system_stop" | "interrupted" | "cancelled" | "limit" | "setup" | "storage" | "unsupported" | "other";

const FAIL_REASONS = new Set<string>(["network", "timeout", "stream", "http", "auth", "quota", "context", "refused", "empty", "format", "review", "settle", "stale", "busy", "system_stop", "interrupted", "cancelled", "limit", "setup", "storage", "unsupported", "other"]);

/** Reads the typed record first; older runs only stored a kind, or only the words. */
export function nativeFailReason(status: string, message: string | null, errorKind?: string | null, failure?: Failure | null): FailReason {
  const kind = failure?.kind ?? errorKind;
  if (kind != null) {
    if (FAIL_REASONS.has(kind)) return kind as FailReason;
    // Kinds written before 0.16.0.
    if (kind === "no_record") return "format";
    return "other";
  }
  if (status === "cancelled") return "cancelled";
  if (status === "paused") return "limit";
  if (status === "interrupted") return "interrupted";
  const text = message ?? "";
  if (/拒绝|refus|safety|blocked/i.test(text)) return "refused";
  if (/timeout|timed out|超时|流空闲/i.test(text)) return "timeout";
  if (/\b40[13]\b|密钥|凭据|认证/i.test(text)) return "auth";
  if (/\b(?:402|429)\b|余额不足|限流/i.test(text)) return "quota";
  if (/上限|预算|装配|超出|超过/.test(text)) return "context";
  if (/记录.*不完整|没有记录|记录块/.test(text)) return "format";
  if (/还有任务正在运行|还在生成|尚未停止/.test(text)) return "busy";
  if (/network|connection|connect error|网络|连接中断/i.test(text)) return "network";
  if (/\bHTTP\b|status.?[45]\d\d/i.test(text)) return "http";
  return "other";
}

/**
 * The passages the native assembly reads (D169): the last 200, enough for the
 * window and for 相关旧事, numbered from the opening by `historyOffset`.
 */
function nativeHistory(input: { history: StoryNode[]; allTurns?: StoryNode[]; state: WorldState }) {
  const path = input.allTurns ?? input.history;
  const recent = path.slice(-200);
  const older = path.slice(0, path.length - recent.length);
  const historyOffset = older.filter((n) => n.kind !== "edit").length;
  const factNodes = new Set(input.state.facts?.filter((fact) => fact.origin === "ai").map((fact) => fact.nodeId));
  const editedFactNodeIds = older.filter((n) => n.rewritten && factNodes.has(n.id)).map((n) => n.id);
  // `rewritten`: the text was edited since it was written, so what the AI noted about it then may be stale (D183).
  return { history: recent.map(({ id, kind, actionMode, actionText, narrative, rewritten }) => ({ id, kind, actionMode, actionText, narrative, ...(rewritten ? { rewritten: true } : {}) })), historyOffset, editedFactNodeIds };
}

/**
 * A fingerprint of the route's text (ids and words of every passage): a stored
 * run whose fingerprint differs read text that has since been edited (D183).
 */
export function textGuard(path: Pick<StoryNode, "id" | "kind" | "narrative">[]): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n, mask = 0xffffffffffffffffn;
  for (const node of path) {
    if (node.kind === "edit") continue;
    for (const ch of `${node.id}\u001f${node.narrative}\u001e`) {
      hash ^= BigInt(ch.codePointAt(0)!);
      hash = (hash * prime) & mask;
    }
  }
  return hash.toString(16);
}

const maintenanceText = (turns: StoryNode[]) => ({ ids: turns.map((turn) => turn.id), hash: textGuard(turns) });

/** A saved passage run of the current head, as the play screen shows it after reopening. */
export interface SavedExecution {
  id: string; status: string; error: string | null; kind: string; steps: number; total: number; hasText: boolean;
  partialText?: string;
  proseSaved?: boolean;
  action?: { mode: ActionMode; text: string; directorNote?: string };
  failure: Failure | null;
  /** Why it stopped, when it did. */
  reason: FailReason | null;
}

/**
 * What decides whether a saved run was planned for the service set now. Only what
 * the native core keeps in its saved plan: `contextTokens` is not stored there (the
 * plan carries its own budget), so comparing it made every retry start over.
 */
function modelIdentity(model: Partial<LlmConfig>) {
  return { slot: model.slot ?? "", url: model.url ?? "", model: model.model ?? "", auxModel: model.auxModel || null,
    protocol: model.protocol ?? "chat-completions", extra: model.extra ?? {}, includeUsage: model.includeUsage ?? false,
    contextWindowTokens: model.contextWindowTokens ?? null, maxOutputTokens: model.maxOutputTokens ?? model.maxTokens ?? null };
}

/** A run that has just stopped may still be closing for a moment: 接着 waits that out instead of reporting it busy. */
async function resumeWhenClosed(execution: NonNullable<Platform["execution"]>, id: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await execution.resume(id); }
    catch (error) {
      if (attempt >= 9 || !(error instanceof PlatformError && error.code === "busy")) throw error;
      await new Promise((done) => setTimeout(done, 150));
    }
  }
}

function helperReplyAvailable(result: ChatResult): boolean {
  return !outputWasTruncated(result.finishReason) && !refusedFinish(result.finishReason) && !!result.text.trim();
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

function sameService(a: LlmConfig, b: LlmConfig): boolean {
  return a.slot === b.slot && a.url === b.url && a.model === b.model;
}

/** Failures the backup service may take over (D179): passing ones, not a refusal, a key or credit. */
export function fallbackEligible(error: unknown): boolean {
  if (!(error instanceof ChatError)) return false;
  // The same passing failures as native passages, including a reply cut off midway.
  if (error.kind === "network" || error.kind === "stream" || error.kind.startsWith("timeout")) return true;
  return error.kind === "http" && (error.status === 429 || (error.status ?? 0) >= 500);
}

/** A start-up refusal (a busy story, a missing key) as the same failed event a stopped run gives. */
export function thrownFailure(error: unknown, stopped: boolean, fallback: string): Extract<TurnEvent, { type: "failed" }> {
  if (stopped) return { type: "failed", reason: "cancelled", partialSaved: false };
  const failure = error instanceof PlatformError ? error.failure : undefined;
  const detail = error instanceof Error ? error.message : fallback;
  const reason = failure ? nativeFailReason("failed", detail, null, failure)
    : error instanceof ChatError ? (error.kind === "no_secret" || error.kind === "url_not_bound" ? "setup" : nativeFailReason("failed", detail, error.kind.startsWith("timeout") ? "timeout" : error.kind))
    : "other";
  return { type: "failed", reason, detail, partialSaved: false, ...(failure ? { failure } : {}) };
}

export type TurnEvent =
  | { type: "step"; index: number; total: number; runId?: string; directorNote?: string }
  | { type: "finished"; steps: number; reason: AutoplayStop }
  | { type: "thinking"; deep?: boolean }
  | { type: "tool"; tool: string }
  | { type: "execution-status"; state: "reconnecting" | "connected" | "stop-requested" | "stop-unconfirmed" }
  | { type: "text"; delta: string; full: string }
  | { type: "organizing"; phase?: string }
  /** 备用服务 (D179) took over from the main service for the rest of this passage. */
  | { type: "fallback"; from: string; to: string }
  | { type: "done"; cursor: tree.Cursor; node: StoryNode; chips: Chip[] }
  | { type: "failed"; reason: FailReason; status?: number; detail?: string; partialSaved: boolean; runId?: string; cursor?: tree.Cursor; node?: StoryNode; failure?: Failure; failures?: Failure[] };

export interface NewWorld {
  /** The book this story reads (参考原著); checked against the library before the opening is written. */
  source?: SourceBinding | null;
  title: string;
  titlePolicy?: "auto" | "manual";
  eraId: string | null;
  /** premise, essentials, rules, perspective and the usual play settings. */
  settings: Partial<WorldSettings>;
  protagonist: { name: string; gender: string; age: number | null; identity: string };
  arrival: Arrival;
  origin: string;
  opening: { mode: "ai"; hint: string } | { mode: "player"; text: string };
  /** Without a built-in pack: let the AI organize the 设定集 from the premise (R03-T008). */
  organize?: boolean;
  /** 资料范围 (D184) for this opening only; absent is 自动. */
  sourceScope?: SourceScope;
  /** 剧本 and 挑战 (R14); 旁观 is settings.pilot. */
  script?: ScriptInput | null;
  challenge?: ChallengeInput | null;
  /** 带到新的一局 (D177): notes of an earlier story to bring along. */
  carry?: { fromWorldId: string; fromTitle: string; ids: string[] } | null;
}

/** Why a 连播 ended (R14). */
export type AutoplayStop =
  | "count"     // every step was played
  | "stopped"   // the player pressed stop
  | "failed"    // a step failed (never retried)
  | "died"      // the protagonist died
  | "challenge" // the challenge ended
  | "script"    // the last beat was played
  | "player";   // the player plays the protagonist (not 旁观); nothing started

export type AutoplayEvent =
  | TurnEvent
  | { type: "step"; index: number; total: number; runId?: string; directorNote?: string }
  | { type: "finished"; steps: number; reason: AutoplayStop };

export interface AutoplayHandle {
  /** Stops the step being written (keeping what was written, as a normal stop does) and starts no other. */
  stop(): void;
  /** Call when the page returns to the foreground. */
  catchUp(): Promise<void>;
  done: Promise<{ steps: number; reason: AutoplayStop }>;
  detach?(): void;
}

export interface PlayerAction {
  mode: ActionMode;
  text: string;
  directorNote?: string | null;
}

export interface TurnHandle {
  /** Stop generating; whatever was written is kept as an interrupted turn. */
  stop(): void;
  /** Call when the page returns to the foreground. */
  catchUp(): Promise<void>;
  done: Promise<void>;
  /** Leaving the page does not stop its native run. */
  detach?(): void;
}

interface UsageScope { worldId: string | null; nodeId: string | null; purpose: string }
type CarriedEdit = Pick<StoryNode, "record" | "actionText"> & Partial<Pick<StoryNode, "id" | "directorNote">>;

/** Helper tasks wait like passages do (D167): thinking models are slow to start. */
const CODEX_TIMEOUT = DEFAULT_TIMEOUTS;
/** A note reads up to 16 000 characters and writes up to 3 000. */
const NOTE_TIMEOUT = DEFAULT_TIMEOUTS;
const NOTE_OUTPUT_TOKENS = 8192;
const noteOutputBudget = (contextWindowTokens?: number) =>
  contextWindowTokens && contextWindowTokens > 0
    ? Math.min(NOTE_OUTPUT_TOKENS, Math.max(1200, Math.floor(contextWindowTokens / 4)))
    : NOTE_OUTPUT_TOKENS;

/** Lines of an apply log that say what happened, not what was refused. */
const INFO_LOG = /^新人物：|只记录不提醒|按不限时处理/;

/**
 * What the player writes (写) or directs (幕后) happens as written: no luck in it (G5: a 大不顺 roll had the narrator jail
 * the protagonist in a scene the player wrote). Nor in 过些日子, which is no risky act (eval H: a roll jailed him for a month).
 * A world with luck off (R11-T008) rolls nothing at all, so no 签 chip either.
 */
const luckApplies = (mode: ActionMode, settings: WorldSettings) =>
  mode !== "write" && mode !== "direct" && mode !== "skip" && fortuneMode(settings.fortune) !== "off";

/**
 * A panel edit the engine did not carry out (AUDIT_V4_FUNCTION H1): nothing
 * would change, or part of it was refused. `reason` is for the player.
 */
export class EditRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "EditRejected";
  }
}

/** The player-facing reason when `e` is an EditRejected; other errors are rethrown. */
export function rejectedReason(e: unknown): string {
  if (e instanceof EditRejected) return e.reason;
  throw e;
}

/** Why an edit had no effect, in the player's words; the log's raw data is left out. */
function rejection(before: WorldState, after: WorldState, log: string[]): string | null {
  const refused = log.filter((l) => !INFO_LOG.test(l)).map((l) => l.replace(/：[{[].*$/, ""));
  if (refused.length) return refused[0];
  return JSON.stringify(before) === JSON.stringify(after) ? "和现在的内容一样，没有需要保存的改动" : null;
}

export class Game {
  readonly repo: Repo;
  /** Dice for fortune rolls; tests replace it. */
  random: () => number = Math.random;
  /** The pause between two steps of a 连播; tests shorten it. */
  autoplayPauseMs = 1000;
  /** Per world: the tail of the queue that turns and edits wait on, so nodes are never appended concurrently. */
  private queues = new Map<string, Promise<unknown>>();
  private chaptering = new Set<string>();
  private concluding = new Map<string, Promise<WorldEpilogue>>();
  private background = new Set<Promise<void>>();
  private listeners = new Set<(worldId: string) => void>();
  private agentListeners = new Set<(worldId: string) => void>();
  private queuedAutoplayNotes = new Map<string, string>();

  /** 备用服务 (D179): answers what the main service could not for a passing reason; set from 设置 → AI 服务. */
  public fallbackLlm: LlmConfig | null = null;
  private constructor(readonly platform: Platform, public llm: LlmConfig | null) {
    this.repo = new Repo(platform);
  }

  static async open(platform: Platform, llm: LlmConfig | null = null): Promise<Game> {
    await migrate(platform);
    const game = new Game(platform, llm);
    // Routes in the trash for 30 days go at start, not only when 世界线 is opened (AUDIT_V4_FUNCTION G2).
    await game.repo.purgeAllTrash().catch(() => 0);
    return game;
  }

  /** Runs `fn` after everything already queued for the world. */
  private serial<T>(worldId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(worldId) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.queues.set(worldId, next);
    void next.catch(() => {}).then(() => { if (this.queues.get(worldId) === next) this.queues.delete(worldId); });
    return next;
  }

  /**
   * Opt-in startup backup, when the newest automatic backup is older than a day.
   */
  async autoBackup(now = Date.now()): Promise<string | null> {
    try {
      if (await this.repo.getSetting<boolean>("dailyBackup", false) !== true) return null;
      const backups = await this.platform.sql.listBackups();
      const last = backups.filter((b) => /-auto\.sqlite(?:\.zip)?$/.test(b.name)).map((b) => Date.parse(b.at)).sort((a, b) => b - a)[0];
      if (last && now - last < 86_400_000) return null;
      return await this.platform.sql.backup("auto");
    } catch {
      return null;
    }
  }

  /** Resolves once tracked background work has finished; before a restore, and for tests and evals. */
  async settled(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
  }

  /** Cancels in-flight note/source jobs and waits for background work to drain before backup restore (W01). */
  async prepareForRestore(): Promise<void> {
    for (const c of this.noteRuns.values()) c.abort();
    for (const c of this.sourceRuns.values()) c.abort();
    await this.settled();
    const deadline = Date.now() + 3000;
    while ((this.noteRuns.size > 0 || this.sourceRuns.size > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  /**
   * 设定集整理 and 章节摘要 run after the passage is shown (D168), in a run of
   * their own that never holds the story; the screen refreshes when they land.
   */
  private followMaintenance(runId: string, worldId: string): void {
    if (!this.platform.execution) return;
    const id = `${runId}~maintain`;
    this.inBackground((async () => {
      const [row] = await this.platform.sql.query("SELECT 1 AS found FROM execution_runs WHERE id=?", [id]);
      if (!row) return;
      const handle = startRun(this.platform, null, () => {}, id);
      handle.detach();
      await handle.done.catch(() => null);
      for (const fn of this.listeners) fn(worldId);
      await this.autoStoryPlot(worldId, { background: true }).catch(() => {});
    })());
  }

  /**
   * 主线梗概 (D174): once the story has chapter summaries, its own plot note is
   * made from them and extended with each new one — one helper request, in the
   * background, never blocking a passage. 设置 → 记忆与整理 can turn it off.
   */
  /**
   * After a passage's text changed (an edit, a polish, 恢复原文): 本局札记 that read
   * it are marked (D183). Its chapters were marked in the same write as the text.
   */
  async afterTextEdit(worldId: string, nodeId: string): Promise<void> {
    const turn = (await this.repo.path(nodeId)).filter((n) => n.kind !== "edit").length - 1;
    if (turn >= 0 && await markNotesStale(this.repo, worldId, turn)) for (const fn of this.listeners) fn(worldId);
  }

  async autoStoryPlot(worldId: string, opts?: { background?: boolean }): Promise<void> {
    if (!this.llm || !(await this.repo.getSetting("autoStoryPlot", true))) return;
    const world = await this.repo.getWorld(worldId);
    if (!world || world.archived) return;
    const head = (await tree.cursor(this.repo, worldId)).head;
    const chapters = await this.repo.chaptersOnPath(worldId, head.id);
    const last = chapters.at(-1);
    if (!last) return;
    const path = (await this.repo.path(head.id)).filter((n) => n.kind !== "edit");
    const end = path.findIndex((n) => n.id === last.lastNodeId);
    if (end < 0) return;
    const own = (await listStoryNotes(this.repo, worldId)).filter((n) => n.kind === "plot" && !n.originWorldId);
    // A 主线梗概 the player made from the start is kept up instead of adding a second one.
    let note = own.find((n) => n.scope.auto) ?? own.find((n) => (n.scope.from ?? 0) === 0 && n.status === "done");
    if (note && this.noteRuns.has(note.id)) return;
    if (note?.status === "paused" && note.progress.held) return;
    const routeSet = new Set(path.map((n) => n.id));
    const offRoute = !!note && noteOffRoute(note, routeSet);
    // A turn it read was edited: once the chapters there are summarized again, the
    // automatic summary is made again from them (D183); one the player wrote is only marked.
    // A chapter the player wrote is never summarized again, so it does not hold this back.
    const edited = !!note && note.scope.auto === true && note.scope.staleFrom !== undefined && !chapters.some((c) => c.stale && !c.edited);
    if (note && edited && !offRoute) {
      note = restartOnRoute(note, end);
      note.scope.auto = true;
      await saveNote(this.repo, note, true);
    } else if (note && offRoute) {
      // The player went back or switched route: the automatic summary follows the route being
      // played; one the player wrote is only marked in 札记, never redone without asking.
      if (!note.scope.auto) return;
      note = restartOnRoute(note, end);
      note.scope.auto = true;
      await saveNote(this.repo, note, true);
    } else if (!note) {
      // A long story from before 0.17.0 is offered the summary in 札记 instead, with its cost shown.
      if (chapters.length > 3) return;
      note = newStoryNote(worldId, "plot", { from: 0, to: end, auto: true }, "主线梗概");
      await saveNote(this.repo, note);
    } else if (note.scope.auto === true && (note.status === "failed" || note.status === "paused")) {
      // A pause is the player's choice (often to save money, handled above); a failure is tried
      // again once per new chapter, not on every passage (R43 A8).
      if (note.status === "failed" && note.scope.autoTriedTo === end) return;
      if (note.status === "failed") {
        note = { ...note, scope: { ...note.scope, autoTriedTo: end } };
        await saveNote(this.repo, note, true);
      }
      if (!note.progress.parts?.some(Boolean)) {
        if (note.progress.update && end > note.progress.update.to) {
          note = { ...note, progress: { ...note.progress, update: { ...note.progress.update, to: end } }, updatedAt: new Date().toISOString() };
          await saveNote(this.repo, note, true);
        } else if (!note.progress.update && (note.scope.to ?? -1) < end) {
          note = { ...note, scope: { ...note.scope, to: end }, updatedAt: new Date().toISOString() };
          await saveNote(this.repo, note, true);
        }
      }
    } else if (note.status === "done" && (note.scope.to ?? -1) < end) {
      // R44 H5: on background chapter completion, keep per-chapter detailed outlines up to date
      // immediately (0 LLM requests) and run a full LLM plot-note merge every 2 new chapters
      // (`-50%` background `autoStoryPlot` calls while keeping full plot coverage in recap + outlines).
      if (opts?.background && note.content.trim() && note.scope.staleFrom === undefined && !offRoute) {
        const prevTo = note.scope.to ?? -1;
        const newChapters = chapters
          .map((ch, idx) => ({
            ch,
            idx,
            startTurn: Math.max(0, path.findIndex((n) => n.id === ch.firstNodeId)),
            endTurn: path.findIndex((n) => n.id === ch.lastNodeId),
          }))
          .filter((x) => x.endTurn > prevTo);
        if (newChapters.length === 1) {
          const item = newChapters[0]!;
          const existingOutlines = note.progress.outlines ?? [];
          const outlineText = `第${item.idx + 1}回《${item.ch.title}》：${(item.ch.summary || item.ch.gist || "").trim()}`;
          const filtered = existingOutlines.filter((o) => !(o.from === item.startTurn && o.to === item.endTurn));
          const nextOutlines = [
            ...filtered,
            { batch: filtered.length, from: item.startTurn, to: item.endTurn, text: outlineText, toNode: item.ch.lastNodeId },
          ];
          note = {
            ...note,
            progress: { ...note.progress, outlines: nextOutlines },
            updatedAt: new Date().toISOString(),
          };
          await saveNote(this.repo, note, true);
          for (const fn of this.listeners) fn(worldId);
          return;
        }
      }
      note = startNoteUpdate(note, end);
      await saveNote(this.repo, note, true);
    } else return;
    for (const fn of this.listeners) fn(worldId);
    const finished = await this.runCanonNote(note.id, () => {});
    if (finished.status === "done" && (finished.scope.to ?? -1) < end && finished.scope.staleFrom === undefined) {
      const latestWorld = await this.repo.getWorld(worldId);
      if (latestWorld && !latestWorld.archived) {
        const catchUp = startNoteUpdate(finished, end);
        await saveNote(this.repo, catchUp, true);
        await this.runCanonNote(catchUp.id, () => {});
      }
    }
    for (const fn of this.listeners) fn(worldId);
  }

  private inBackground(work: Promise<void>): void {
    this.background.add(work);
    void work.catch(() => {}).then(() => this.background.delete(work));
  }

  /** Told when a world changed in the background (设定集 upkeep, a new chapter). Returns an unsubscribe. */
  subscribe(fn: (worldId: string) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Told when the independent assistant / companion committed canonical story data. */
  onAgentChange(fn: (worldId: string) => void): () => void {
    this.agentListeners.add(fn);
    return () => { this.agentListeners.delete(fn); };
  }

  /** The independent assistant committed canonical story data. */
  notifyAgentChange(worldId: string): void {
    for (const fn of this.agentListeners) fn(worldId);
    for (const fn of this.listeners) fn(worldId);
  }

  /** The model used for side jobs (records, 设定集, chapters, 查一查), for usage rows; empty when no service. */
  private auxModelName(): string {
    return this.llm ? this.llm.auxModel || this.llm.model : "";
  }

  private requireExecution(): void {
    if (!this.platform.execution) throw new Error("当前环境未连接原生执行核心");
  }

  private requireLlm(): LlmConfig {
    if (!this.llm) throw new ChatError("no_secret");
    return this.llm;
  }

  /**
   * Resolves effective context token budget (`R44 G1`):
   * - Explicit positive `contextTokens` wins (`8000` "省一些", custom, etc.);
   * - `0` or `undefined` ("跟着模型走") scales up to 1/8 of the model's context window
   *   (capped at `60,000`), reading `contextWindowTokens` from `this.llm`, saved `profiles`,
   *   or `agent:preferences` when available.
   */
  private async contextBudgetTokens(): Promise<number> {
    if (!this.llm) return DEFAULT_CONTEXT_TOKENS;
    if (typeof this.llm.contextTokens === "number" && Number.isFinite(this.llm.contextTokens) && this.llm.contextTokens > 0) {
      return effectiveContextTokens(this.llm);
    }
    let windowTokens = modelWindowTokensOf(this.llm);
    if (!windowTokens && this.llm.slot) {
      const [profileRows, agentPrefs] = await Promise.all([
        this.platform.sql.query("SELECT id, params_json, capabilities_json FROM profiles WHERE key_slot = ? LIMIT 1", [this.llm.slot]).catch(() => []),
        this.repo.getSetting<Record<string, unknown> | null>("agent:preferences", null).catch(() => null),
      ]);
      const row = profileRows[0];
      if (row) {
        try {
          const params = JSON.parse(String(row.params_json || "{}")) as Record<string, unknown>;
          const caps = JSON.parse(String(row.capabilities_json || "{}")) as Record<string, unknown>;
          windowTokens = modelWindowTokensOf({ params, extra: caps });
        } catch { /* ignore malformed profile json */ }
        if (!windowTokens && agentPrefs && agentPrefs.profileId === row.id && typeof agentPrefs.contextWindowTokens === "number") {
          windowTokens = modelWindowTokensOf({ contextWindowTokens: agentPrefs.contextWindowTokens });
        }
      } else if (agentPrefs && typeof agentPrefs.contextWindowTokens === "number") {
        windowTokens = modelWindowTokensOf({ contextWindowTokens: agentPrefs.contextWindowTokens });
      }
    }
    return effectiveContextTokens({ ...this.llm, ...(windowTokens ? { contextWindowTokens: windowTokens } : {}) });
  }

  private async clearEpilogueIfOnLineInSerial(worldId: string, lineId?: string | null): Promise<void> {
    if (!lineId) return;
    const world = await this.repo.getWorld(worldId).catch(() => null);
    const ep = world?.settings.epilogue;
    if (!world || !ep) return;
    if (!ep.lineId || ep.lineId === lineId) {
      await this.repo.updateSettings(worldId, { epilogue: null });
    }
  }

  /** Automatically lifts the `完` epilogue seal when play continues on that route (`R44 D4`). */
  private async clearEpilogueIfOnLine(worldId: string, lineId?: string | null): Promise<void> {
    if (!lineId) return;
    await this.serial(worldId, () => this.clearEpilogueIfOnLineInSerial(worldId, lineId));
  }

  private nativeFailure(snapshot: ExecutionSnapshot, fallback: string): Extract<TurnEvent, { type: "failed" }> {
    return { type: "failed", reason: nativeFailReason(snapshot.status, snapshot.error, snapshot.errorKind, snapshot.failure),
      runId: snapshot.id, detail: snapshot.error ?? fallback, partialSaved: false,
      ...(snapshot.failure ? { failure: snapshot.failure } : {}), ...(snapshot.failures?.length ? { failures: snapshot.failures } : {}) };
  }

  // ---------- model calls ----------

  /** Streamed call with bounded retry and an optional backup service. */
  private async call(
    messages: ChatMessage[],
    opts: { signal?: AbortSignal; aux?: boolean; timeouts?: typeof CODEX_TIMEOUT; outputTokens?: number; usage: UsageScope; configuration?: LlmConfig; noFallback?: boolean; onText?: (full: string) => void },
  ): Promise<ChatResult> {
    const llm = opts.configuration ?? this.requireLlm();
    try { return await this.callOnce(messages, { ...opts, configuration: llm }); }
    catch (error) {
      // 备用服务 (D179): the same rule as native passages.
      const backup = this.fallbackLlm;
      if (opts.noFallback || !backup || sameService(backup, llm) || opts.signal?.aborted || !fallbackEligible(error)) throw error;
      return await this.callOnce(messages, { ...opts, configuration: backup });
    }
  }

  /** A plan's backup service, when one is set and differs from the main one. */
  private fallbackFor(aux = false): { fallbackModel?: LlmConfig } {
    const backup = this.fallbackLlm, main = this.llm;
    if (!backup || !main || sameService(backup, main)) return {};
    return { fallbackModel: aux ? { ...backup, model: backup.auxModel || backup.model } : backup };
  }

  private async callOnce(
    messages: ChatMessage[],
    opts: { signal?: AbortSignal; aux?: boolean; timeouts?: typeof CODEX_TIMEOUT; outputTokens?: number; usage: UsageScope; configuration?: LlmConfig; onText?: (full: string) => void },
  ): Promise<ChatResult> {
    const llm = opts.configuration ?? this.requireLlm();
    const model = opts.aux ? llm.auxModel || llm.model : llm.model;
    let maxTokens = opts.outputTokens === undefined
      ? llm.maxOutputTokens ?? llm.maxTokens ?? 8192
      : Math.min(opts.outputTokens, llm.maxOutputTokens ?? llm.maxTokens ?? opts.outputTokens);
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (opts.signal?.aborted) throw new ChatError("cancelled");
      let partial = "";
      let received: ChatResult | null = null;
      const handle = streamChat(this.platform, {
        slot: llm.slot, url: llm.url, model, messages,
        maxTokens,
        includeUsage: llm.includeUsage, timeouts: opts.timeouts,
        extra: llm.extra as never,
      }, {
        onText: (_delta, full) => { if (!opts.signal?.aborted) { partial = full; opts.onText?.(full); } },
      });
      let cancel!: () => void;
      const cancellation = new Promise<never>((_, reject) => {
        cancel = () => {
          void handle.streamId.then((id) => this.platform.llm.cancel(id)).catch(() => {});
          reject(new ChatError("cancelled", undefined, partial));
        };
      });
      opts.signal?.addEventListener("abort", cancel, { once: true });
      if (opts.signal?.aborted) cancel();
      try {
        received = await Promise.race([handle.result, cancellation]);
        if (opts.signal?.aborted) throw new ChatError("cancelled", undefined, partial);
        // Learn per-model tokens/char ratio from real prompt_tokens (EMA 0.45..1.5).
        const reportedPrompt = received.usage?.promptTokens;
        if (typeof reportedPrompt === "number" && reportedPrompt > 200) {
          const reqChars = messages.reduce((n, m) => n + m.content.length, 0);
          if (reqChars >= 200) void this.calibrateTokenRatio(model, reportedPrompt, reqChars).catch(() => {});
        }
        // Which model answered: the backup's when it took over, so usage is logged under it.
        return { ...received, servedBy: model };
      } catch (error) {
        const decision = attempt < 4 ? retryDecision(error, attempt, messages, maxTokens) : { retry: false, messages };
        // Callers retain their successful business usage rows. Every failed request
        // has its own unknown usage; local credential/binding refusals sent nothing.
        const unsent = error instanceof ChatError && (error.kind === "no_secret" || error.kind === "url_not_bound");
        if (!unsent) {
          const scope = opts.usage;
          await this.platform.sql.batch([this.usage(scope.worldId, scope.nodeId, scope.purpose, received,
            error instanceof ChatError && error.kind === "cancelled" ? "cancelled" : "failed", model)]);
        }
        if ((opts.usage.purpose !== "source" || isMaxTokensError(error)) && !opts.signal?.aborted && decision.retry) {
          messages = decision.messages;
          if (decision.maxTokens !== undefined) maxTokens = decision.maxTokens;
          continue;
        }
        throw error;
      } finally {
        opts.signal?.removeEventListener("abort", cancel);
        void handle.streamId.then((id) => this.platform.llm.ack(id)).catch(() => {});
      }
    }
    throw new ChatError("empty");
  }

  private usage(worldId: string | null, nodeId: string | null, purpose: string, result: ChatResult | null, outcome: string, model: string): SqlStatement {
    return this.repo.usageStatement({
      worldId, nodeId, purpose, model: result?.servedBy ?? model,
      promptTokens: result?.usage?.promptTokens ?? null, completionTokens: result?.usage?.completionTokens ?? null,
      cachedTokens: result?.usage?.cachedTokens ?? null,
      estimated: result?.usage?.promptTokens == null || result.usage.completionTokens == null,
      firstTokenMs: result?.firstTokenMs ?? null, totalMs: result?.totalMs ?? null, outcome,
    });
  }

  // ---------- opening ----------

  /** Expands a rough idea into a full setup; fields the player filled are kept. */
  async assist(idea: string, current: Partial<SetupDraft>): Promise<Partial<SetupDraft> | null> {
    try {
      const result = await this.call(await this.withOpeningSources(assistMessages(idea, current), current, idea), { usage: { worldId: null, nodeId: null, purpose: "assist" }, aux: true, timeouts: DEFAULT_TIMEOUTS });
      const value = helperReplyAvailable(result) ? completeJson(result.text) as Partial<SetupDraft> | null : null;
      await this.platform.sql.batch([this.usage(null, null, "assist", result, value ? "ok" : "no_record", this.auxModelName())]);
      return value;
    } catch {
      return null;
    }
  }

  /** “AI 帮我拟大纲” (R14): an outline from the opening filled in so far; null when it fails or gives no beat. */
  draftScript(current: DraftInput): Promise<ScriptInput | null> {
    return this.withOpeningSources(draftScriptMessages(current), current, current.script?.line ?? "").then((messages) => this.draft(messages, "outline", parseScriptDraft));
  }

  /** “AI 帮我出题” (R14): a challenge that suits the opening; null when it fails or gives no goal. */
  draftChallenge(current: DraftInput): Promise<ChallengeInput | null> {
    return this.withOpeningSources(draftChallengeMessages(current), current, current.challenge?.goal ?? "").then((messages) => this.draft(messages, "challenge", parseChallengeDraft));
  }

  /** The same scoped local reference retrieval as ordinary writing. No extra AI probe. */
  private async withOpeningSources(messages: ChatMessage[], current: Partial<SetupDraft>, idea: string): Promise<ChatMessage[]> {
    if (!current.source) return messages;
    const openSource: SourceBinding = { ...current.source, through: null };
    const budget = Math.round((await this.contextBudgetTokens()) / (await this.tokenRatio()).value);
    const context = await referenceContext(this.repo, openSource, [idea, current.premise, current.identity, current.hint].filter(Boolean).join("\n"), Math.min(2400, Math.floor(budget / 4)));
    const instructions = referenceInstructionsBlock(context);
    const evidence = referenceEvidenceBlock(context);
    return [...messages, { role: "user", content: `【本次开局参考】保留选定作品和开局起点。以下原文只用于核对世界设定；不得将模型印象冒充原著。资料不足写在设定中待确认，不杜撰原著细节。${instructions}${evidence}` }];
  }

  private async draft<T>(messages: ChatMessage[], purpose: string, parse: (value: unknown) => T | null): Promise<T | null> {
    try {
      const result = await this.call(messages, { usage: { worldId: null, nodeId: null, purpose }, aux: true, timeouts: DEFAULT_TIMEOUTS });
      const value = helperReplyAvailable(result) ? parse(completeJson(result.text)) : null;
      await this.platform.sql.batch([this.usage(null, null, purpose, result, value ? "ok" : "no_record", this.auxModelName())]);
      return value;
    } catch {
      return null;
    }
  }

  /** One organizing call (R03-T008); null when it fails, which never blocks play. */
  private async codex(input: CodexInput, usage: UsageScope = { worldId: null, nodeId: null, purpose: "codex" }): Promise<ChatResult | null> {
    try {
      return await this.call(codexMessages(input), { usage, aux: true, timeouts: CODEX_TIMEOUT });
    } catch {
      return null;
    }
  }

  /** The room one request gives a chosen 资料范围 (D184): a quarter of the input budget (larger for 按原著纠错). */
  async scopeRoom(purpose?: string): Promise<number> {
    const budget = Math.round((await this.contextBudgetTokens()) / (await this.tokenRatio()).value);
    return Math.floor(purpose === "correction" ? (budget * 3) / 5 : budget / 4);
  }

  /**
   * The canon notes and a few original passages about `query`, for 参考原著 (R29-T005).
   * A chosen 资料范围 (D184) gives only those notes or those chapters, with up to a
   * quarter of the input budget so that a few whole chapters can go in.
   */
  private async sourceBrief(worldId: string, binding: SourceBinding | null | undefined, query: string | import("./sources/types").ReferenceQuery, max = 3000, scope?: SourceScope, opts: { allChapters?: boolean } = {}): Promise<string> {
    const openBinding = binding ? { ...binding, through: null } : binding;
    if (isChosen(scope)) {
      const room = Math.max(max, await this.scopeRoom());
      const material = await scopedMaterial(this.repo, openBinding, scope, query, room, { worldId });
      return `${canonNotesBlock(material.notes, room)}${referenceEvidenceBlock(material.reference)}`.trim().slice(0, room);
    }
    if (!openBinding) return "";
    const queryText = typeof query === "string" ? query : `${query.text}\n${query.rewriteHint ?? ""}`;
    const allNotes = await notesForTurn(this.repo, openBinding, worldId, queryText, { allChapters: opts.allChapters }).catch(() => []);
    const bookNotes = allNotes.filter((n) => n.source !== "story");
    const storyNotes = allNotes.filter((n) => n.source === "story");
    // Give book notes and story notes independent shares so a long story plot note cannot starve book canon notes.
    const noteBudget = Math.floor(max / 2);
    const bookBlock = canonNotesBlock(bookNotes, Math.floor(noteBudget * 0.65));
    const storyBlock = canonNotesBlock(storyNotes, Math.max(0, noteBudget - bookBlock.length));
    const notes = `${bookBlock}${storyBlock}`;
    const passages = referenceEvidenceBlock(await referenceContext(this.repo, openBinding, query, max - notes.length, undefined, { ignorePosition: opts.allChapters }).catch(() => undefined));
    return `${notes}${passages}`.trim().slice(0, max);
  }

  /**
   * 整理状况 (R30 step 2): which statuses the recent story says are over, with a
   * reason each; one auxiliary request. The panel shows them and removes only
   * what the player keeps checked, as an ordinary undoable edit.
   */
  async tidyStatuses(worldId: string): Promise<{ name: string; why: string }[]> {
    const cursor = await tree.cursor(this.repo, worldId);
    const state = await this.repo.getState(cursor.head.id);
    if (!state.protagonist.statuses.some((x) => x.name !== "垂危")) return [];
    const turns = (await this.repo.path(cursor.head.id)).filter((n) => n.kind === "turn" || n.kind === "opening").slice(-8);
    const result = await this.call(statusTidyMessages(state, turns), { aux: true, usage: { worldId, nodeId: null, purpose: "upkeep" }, timeouts: CODEX_TIMEOUT });
    const ok = helperReplyAvailable(result);
    const found = ok ? parseStatusTidy(completeJson(result.text), state.protagonist.statuses) : [];
    await this.platform.sql.batch([this.usage(worldId, null, "upkeep", result, ok ? "ok" : "no_record", this.auxModelName())]);
    if (!ok) throw new Error("AI 这次没有给出结果，过一会儿再试");
    return found;
  }

  /** 让 AI 改设定 (R29-T005): one entry of the 设定集, changed as asked; the editor shows it before saving. */
  async reviseEntry(worldId: string, entry: ReviseEntry, instruction: string, opts: { useSource?: boolean; scope?: SourceScope } = {}): Promise<ReviseEntryResult> {
    const { messages } = await this.reviseContext(worldId, `${entry.name}\n${entry.aliases.join("\n")}\n${instruction}`, opts, (c) => reviseEntryMessages(entry, instruction, c));
    const result = await this.call(messages, { aux: true, usage: { worldId, nodeId: null, purpose: "revise" }, timeouts: CODEX_TIMEOUT });
    const parsed = helperReplyAvailable(result) ? parseReviseEntry(completeJson(result.text), entry) : null;
    await this.platform.sql.batch([this.usage(worldId, null, "revise", result, parsed ? "ok" : "no_record", this.auxModelName())]);
    if (!parsed) throw new Error("AI 没有给出能用的修改，换个说法再试");
    return parsed;
  }
  /** The same for the time display and currency; only the fields it changed come back. */
  async reviseRules(worldId: string, current: ReviseRules, instruction: string, opts: { useSource?: boolean; scope?: SourceScope } = {}): Promise<Partial<ReviseRules> & { note?: string }> {
    const { messages } = await this.reviseContext(worldId, `${instruction}\n纪年 历法 货币 ${current.eraName}`, opts, (c) => reviseRulesMessages(current, instruction, c));
    const result = await this.call(messages, { aux: true, usage: { worldId, nodeId: null, purpose: "revise" }, timeouts: CODEX_TIMEOUT });
    const parsed = helperReplyAvailable(result) ? parseReviseRules(completeJson(result.text)) : null;
    await this.platform.sql.batch([this.usage(worldId, null, "revise", result, parsed ? "ok" : "no_record", this.auxModelName())]);
    if (!parsed) throw new Error("AI 没有给出能用的修改，换个说法再试");
    return parsed;
  }
  private async reviseContext(worldId: string, query: string, opts: { useSource?: boolean; scope?: SourceScope }, build: (c: ReviseContext) => ChatMessage[]): Promise<{ messages: ChatMessage[] }> {
    this.requireLlm();
    const world = await this.repo.getWorld(worldId);
    if (!world) throw new Error("故事不存在");
    const state = await this.repo.getState((await tree.cursor(this.repo, worldId)).head.id);
    const me = state.protagonist;
    const source = opts.useSource ? await this.sourceBrief(worldId, state.source, query, 3000, opts.scope) : "";
    return { messages: build({ premise: world.settings.premise, protagonist: `${me.name}，${me.gender}${me.age ? `，${me.age}岁` : ""}。${me.identity}`, source: source || undefined }) };
  }

  /** Organizes the 设定集 again from the current premise; an undoable edit node, or null if nothing came back. */
  async organize(worldId: string, opts: { replaceOwnEra?: boolean; useSource?: boolean; scope?: SourceScope } = {}): Promise<tree.Cursor | null> {
    const [storedSettings] = await this.platform.sql.query("SELECT settings_json FROM worlds WHERE id=?", [worldId]);
    const world = await this.repo.getWorld(worldId);
    if (!world || !storedSettings) return null;
    const start = await tree.cursor(this.repo, worldId);
    const state = await this.repo.getState(start.head.id);
    const me = state.protagonist;
    const result = await this.codex({
      mode: state.era.mode,
      premise: world.settings.premise, protagonist: { name: me.name, gender: me.gender, age: me.age, identity: me.identity },
      arrival: (await this.setupOf(worldId))?.arrival ?? "魂穿",
      known: [...state.cards.filter((c) => c.kind !== "时代").map((c) => c.name), ...state.places.map((p) => p.name)],
      ...(opts.useSource && (state.source || isChosen(opts.scope)) ? { reference: await this.sourceBrief(worldId, state.source, [world.settings.premise, me.name, me.identity].join("\n"), 4000, opts.scope) } : {}),
    }, { worldId, nodeId: null, purpose: "codex" });
    let patch = result && helperReplyAvailable(result) && completeJson(result.text) ? codexPatch(result.text, state, opts) : null;
    // Great events only fill a timeline that has none from a pack or an earlier pass, on a CE-dated start.
    const seeded = state.timeline?.some((e) => e.source === "卡组" || e.source === "AI");
    if (patch?.timeline && (seeded || eraContext(world.eraId, state).clock.date?.ceYear == null)) {
      const { timeline: _t, ...rest } = patch;
      patch = rest.cards || rest.places ? rest : null;
    }
    if (result) await this.platform.sql.batch([this.usage(worldId, null, "codex", result, patch ? "ok" : "no_record", this.auxModelName())]);
    if (!patch) return null;
    const edited = await this.serial(worldId, () => this.appendEdit(worldId, patch, codexSummary(patch, state),
      { by: "AI", promptVersion: state.era.mode === "free" ? CODEX_FREE_PROMPT_VERSION : CODEX_PROMPT_VERSION },
      start.head.id, { lineId: start.line.id, settingsJson: String(storedSettings.settings_json) }));
    return "rejected" in edited ? null : edited;
  }

  async createWorld(input: NewWorld, onEvent: (e: TurnEvent) => void): Promise<string | null> {
    this.requireExecution();
    if (input.source) {
      const header = validBinding(input.source) ? await getBookHeader(this.repo, input.source.bookId) : null;
      if (!header || input.source.position >= header.sectionCount) { onEvent({ type: "failed", reason: "other", detail: "参考的原著位置无效，请重新选择", partialSaved: false }); return null; }
    }
    const settings: WorldSettings = { ...DEFAULT_SETTINGS, ...input.settings };
    const free = settings.mode === "free";
    const pack = free ? null : eraPack(input.eraId);
    const p = input.protagonist;
    // A built-in pack is only a preset: its era card, places, calendar and currency are copied in (D121).
    const preset = pack ? packCards(pack) : { cards: [], places: [] };
    const initial: WorldState = {
      ...(input.source && validBinding(input.source) ? { source: { ...structuredClone(input.source), through: null } } : {}),
      version: 2,
      time: { start: pack ? formatDate(pack.start.date, pack.calendar) : "", date: pack?.start.date ?? null, startHour: pack?.start.hour, elapsedMinutes: 0 },
      placeId: null,
      protagonist: {
        name: p.name, aliases: [], age: p.age, gender: p.gender, identity: p.identity,
        origin: input.arrival === "不穿越" ? "" : input.origin, cheat: "",
        ...(settings.heroPanel !== undefined ? { panel: settings.heroPanel } : {}),
        stats: { money: pack?.startMoney ?? 0, debt: 0, health: 80, energy: 70, fame: 10 }, statuses: [], items: [],
      },
      people: [], places: preset.places, cards: preset.cards, goals: [], deviations: [],
      era: {
        packId: pack?.id ?? null,
        ...(settings.mode ? { mode: settings.mode } : {}),
        ...(settings.clockStyle ? { clockStyle: settings.clockStyle } : free ? { clockStyle: "elapsed" as const } : {}),
        ...(pack ? { calendar: structuredClone(pack.calendar), currency: structuredClone(pack.currency) } : {}),
      },
    };
    // Play modes (R14): the challenge's limit counts from the start.
    const script = input.script ? newScript(input.script) : null;
    const challenge = input.challenge ? newChallenge(input.challenge, 0) : null;
    if (script) initial.script = script;
    if (challenge) initial.challenge = challenge;
    const setupLog = challenge?.limit && challenge.deadlineMinute === null ? [`期限“${challenge.limit}”无法换算，按不限时处理`] : [];
    const era = eraContext(pack?.id ?? null, initial);
    const depth = depthOf(settings);
    const inputBudget = depthBudget(Math.round((await this.contextBudgetTokens()) / (await this.tokenRatio()).value), depth);
    const openingQuery = [settings.premise, p.name, p.identity, input.opening.mode === "ai" ? input.opening.hint : ""].join("\n");
    // 资料范围 (D184): the opening may use only chosen notes or chapters.
    const quarter = Math.floor(inputBudget / 4);
    const scoped = isChosen(input.sourceScope) && initial.source ? await scopedMaterial(this.repo, initial.source, input.sourceScope, openingQuery, quarter) : null;
    const referenceCap = scoped?.whole ? quarter : Math.min(3000, quarter);
    const openingReference = fitReference(scoped ? scoped.reference : await referenceContext(this.repo, initial.source, openingQuery, quarter), referenceCap);
    const preparedCarry = input.carry?.ids.length
      ? await prepareCarrySnapshot(this.repo, input.carry, initial.source?.bookId ?? null)
      : null;
    const carryPlanMeta: (NonNullable<NewWorld["carry"]> & { snapshot?: CarriedNoteSeed[] }) | undefined = input.carry?.ids.length
      ? {
          ...input.carry,
          snapshot: preparedCarry ? preparedCarry.map((e) => e.seed) : [],
        }
      : undefined;
    const openingNotes = [
      ...(preparedCarry ? preparedCarry.map((e) => e.brief) : []),
      ...(scoped ? scoped.notes : initial.source ? (await notesForTurn(this.repo, initial.source, "", [settings.premise, p.name, p.identity].join("\n")).catch(() => [])) : []),
    ];
    const notesBudget = scoped?.meta.mode === "notes" ? Math.max(3000, quarter) : 3000;
    const opening: OpeningInput = {
      reference: openingReference, canonNotes: openingNotes, notesBudget,
      era, settings, protagonistName: p.name, protagonist: p, arrival: input.arrival, origin: input.origin, hint: input.opening.mode === "ai" ? input.opening.hint : "",
      script: initial.script, challenge: initial.challenge,
    };
    const openingBaseChars = openingMessages({ ...opening, reference: undefined }).reduce((n, m) => n + m.content.length, 0) + referenceInstructionsBlock(opening.reference).length;
    const referenceBudget = Math.max(0, Math.min(referenceCap, inputBudget - openingBaseChars));
    opening.referenceBudget = referenceBudget;
    opening.reference = fitReference(opening.reference, referenceBudget);
    const titlePolicy = input.titlePolicy ?? (input.title.trim() ? "manual" : "auto");
    const nameOpening = (messages: ChatMessage[]): ChatMessage[] => titlePolicy === "auto" ? [...messages, { role: "system", content: "本次是新故事开场。请结合本段实际开场拟一个小说书名（2～12字为宜，最多24字）：像书架上的网文或小说名，点出核心处境、悬念或人物志向，可用意象或反差；不用“某某的故事/某某传/穿越之XX/重生之XX/我在XX当XX”等套式，不堆砌“天下、风云、传奇、录”，不照抄主角姓名或朝代名。将书名写在本次记录对象额外字段 storyTitle 中；书名不属于剧情、人物状态或 log，不写进正文。" }] : messages;

    const worldId = newId(), lineId = newId();
    const plan: RunPlan = {
      id: newId(), worldId, lineId, headId: "", baseId: null, kind: "opening",
      model: this.requireLlm(), ...this.fallbackFor(),
      messages: nameOpening(input.opening.mode === "player" ? openingExtractMessages({ ...opening, text: input.opening.text.trim() }) : openingMessages(opening)),
      extractMessages: nameOpening(openingExtractMessages({ ...opening, text: "{{NARRATIVE}}" })),
      state: initial, settings,
      options: { mode: "do", difficulty: settings.difficulty, currency: era.currency, clock: era.clock },
      action: { mode: "continue", text: "" }, reference: opening.reference,
      newWorld: { title: titlePolicy === "manual" ? input.title.trim() || "未命名故事" : "未命名故事", eraId: pack?.id ?? "free" },
      meta: {
        promptVersion: PROMPT_VERSION, titlePolicy, depth, referenceReviewVersion: scoped?.meta.mode === "notes" ? undefined : referenceReview(depth, initial.source), budgetChars: inputBudget, startMoney: pack?.startMoney ?? 0,
        ...(scoped ? { sourceScope: scoped.meta } : {}),
        playerWritten: input.opening.mode === "player", ...(input.opening.mode === "player" ? { playerNarrative: input.opening.text.trim() } : {}),
        ...(carryPlanMeta ? { carry: carryPlanMeta } : {}),
        setup: { arrival: input.arrival, hint: input.opening.mode === "ai" ? input.opening.hint : "", organize: !pack && input.organize === true && !initial.source },
        ...(pack ? { openingTimeline: packTimeline(pack.timeline, era.clock).map((e) => ({ id: newId(), ...e })) } : {}),
        ...(!pack && input.organize === true && !initial.source ? { codexMessages: codexMessages({ mode: initial.era.mode, premise: settings.premise, protagonist: p, arrival: input.arrival }) } : {}),
      },
    };
    const handle = startRun(this.platform, plan, (event) => this.nativeEvent(event, onEvent));
    try {
      const snapshot = await handle.done;
      if (snapshot.status !== "committed") { onEvent(this.nativeFailure(snapshot, "开场尚未完成，进度已保存")); return null; }
      const result = snapshot.result as { nodeId?: string };
      const node = result.nodeId ? await this.repo.getNode(result.nodeId) : null;
      if (!node) throw new Error("开场提交结果不完整");
      await this.finalizeOpeningCommit(worldId, carryPlanMeta);
      onEvent({ type: "done", cursor: await tree.cursor(this.repo, worldId), node, chips: (node.meta.chips as Chip[]) ?? [] });
      return worldId;
    } catch (error) { onEvent(thrownFailure(error, false, "开场未能完成")); return null; }
  }

  /** Idempotently attaches carried notes, clears newgameDraft, and notifies shelf listeners when an opening commits (B04). */
  private async finalizeOpeningCommit(
    worldId: string,
    carry?: (NonNullable<NewWorld["carry"]> & { snapshot?: CarriedNoteSeed[] }) | null,
  ): Promise<void> {
    if (carry?.ids.length) {
      const doneKey = `carriedDone:${worldId}`;
      if (!(await this.repo.getSetting<boolean>(doneKey, false))) {
        if (Array.isArray(carry.snapshot)) {
          await commitCarrySeeds(this.repo, carry.snapshot, worldId).catch(() => 0);
        } else {
          const cursor = await tree.cursor(this.repo, worldId).catch(() => null);
          const targetBookId = cursor ? (await this.repo.getState(cursor.head.id).catch(() => null))?.source?.bookId ?? null : null;
          await carryNotes(this.repo, carry.ids, worldId, { worldId: carry.fromWorldId, title: carry.fromTitle }, targetBookId).catch(() => 0);
        }
        await this.repo.setSetting(doneKey, true);
      }
    }
    await this.repo.setSetting("newgameDraft", null).catch(() => {});
    for (const fn of this.listeners) fn(worldId);
  }

  /** Inspects a running or stopped opening run whose world row has not committed yet (B04). */
  async unfinishedOpening(expectedRunId?: string): Promise<(SavedExecution & { worldId: string }) | null> {
    if (!this.platform.execution) return null;
    const [row] = await this.platform.sql.query(
      `SELECT id,world_id,status,error,error_kind,failure_json,
        (EXISTS(SELECT 1 FROM execution_progress e WHERE e.run_id=execution_runs.id)
          OR COALESCE(json_extract(draft_json,'$.completedStages.prose.text'), json_extract(draft_json,'$.prose'), '') <> '') AS has_text,
        COALESCE(
          (SELECT json_extract(e.event_json,'$.full') FROM execution_progress e WHERE e.run_id=execution_runs.id AND json_extract(e.event_json,'$.type')='text' ORDER BY e.seq DESC LIMIT 1),
          json_extract(draft_json,'$.completedStages.prose.text'),
          json_extract(draft_json,'$.prose'),
          ''
        ) AS partial_text,
        EXISTS(SELECT 1 FROM execution_steps s WHERE s.run_id=execution_runs.id AND s.kind LIKE 'writing:%' AND s.status='done') AS prose_done
        FROM execution_runs WHERE json_extract(plan_json,'$.kind')='opening'
          AND status NOT IN ('committed','previewed','stale')
          AND NOT EXISTS(SELECT 1 FROM worlds w WHERE w.id=execution_runs.world_id)
          AND (? IS NULL OR id=?)
        ORDER BY created_at DESC LIMIT 1`,
      [expectedRunId ?? null, expectedRunId ?? null],
    );
    if (!row) return null;
    const failure = typeof row.failure_json === "string" ? JSON.parse(row.failure_json) as Failure : null;
    const status = String(row.status), error = row.error === null ? null : String(row.error);
    const partial = typeof row.partial_text === "string" && row.partial_text.trim() ? row.partial_text : undefined;
    return {
      id: String(row.id), worldId: String(row.world_id), status, error, kind: "opening", steps: 0, total: 0,
      hasText: !!row.has_text, ...(partial ? { partialText: partial } : {}), proseSaved: !!row.prose_done,
      failure, reason: ["failed", "cancelled", "paused", "interrupted"].includes(status) ? nativeFailReason(status, error, row.error_kind === null ? null : String(row.error_kind), failure) : null,
    };
  }

  /** The notes a new story brings along, as the opening reads them (前作 background). */
  private async carriedBriefs(carry: NonNullable<NewWorld["carry"]>, targetBookId: string | null = null): Promise<NoteBrief[]> {
    const entries = await prepareCarrySnapshot(this.repo, carry, targetBookId);
    return entries.map((e) => e.brief);
  }

  /** Notes of a story that can go with a new one (D177): its finished 本局札记 (whose base route matches) and its own book notes. */
  async carryableNotes(worldId: string): Promise<CanonNote[]> {
    const rawOwn = (await listStoryNotes(this.repo, worldId)).filter((n) => n.status === "done" && n.content.trim());
    const route = rawOwn.some((n) => !n.originWorldId && (n.progress.routeNode || n.scope.toNode))
      ? await tree.cursor(this.repo, worldId).then((c) => this.repo.path(c.head.id)).then((p) => new Set(p.map((n) => n.id))).catch(() => null)
      : null;
    const own = rawOwn.filter((n) => {
      if (n.originWorldId || !route) return true;
      const baseAnchor = n.progress.routeNode ?? n.scope.toNode;
      return !baseAnchor || route.has(baseAnchor);
    });
    const rows = await this.platform.sql.query("SELECT id FROM canon_notes WHERE world_id=? AND status='done' AND content<>''", [worldId]);
    const book = (await Promise.all(rows.map((r) => getNote(this.repo, String(r.id))))).filter((n): n is CanonNote => !!n);
    return [...own, ...book];
  }

  /** How a world began, for "再来一局同样设定": the opening's protagonist and arrival with the world's current settings. */
  async setupOf(worldId: string): Promise<NewWorld | null> {
    const world = await this.repo.getWorld(worldId);
    const opening = world ? (await this.repo.path((await tree.cursor(this.repo, worldId)).head.id)).find((n) => n.kind === "opening") ?? null : null;
    if (!world || !opening) return null;
    const state = await this.repo.getState(opening.id);
    const me = state.protagonist;
    const setup = (opening.meta.setup ?? {}) as { arrival?: Arrival; hint?: string; organize?: boolean };
    const { epilogue: _epilogue, ...cleanSettings } = world.settings;
    return {
      title: world.title, eraId: state.era.mode === "free" ? null : eraPack(world.eraId)?.id ?? null,
      source: state.source,
      settings: { ...cleanSettings, mode: state.era.mode, clockStyle: state.era.clockStyle, heroPanel: me.panel },
      protagonist: { name: me.name, gender: me.gender, age: me.age, identity: me.identity },
      arrival: setup.arrival ?? (me.origin ? "魂穿" : "不穿越"), origin: me.origin,
      opening: opening.meta.playerWritten ? { mode: "player", text: opening.narrative } : { mode: "ai", hint: setup.hint ?? "" },
      organize: setup.organize ?? (state.era.mode === "free" || !eraPack(world.eraId)),
      // The script and challenge as the story began, for “再挑战一次”.
      ...(state.script ? { script: scriptInputOf(state.script) } : {}),
      ...(state.challenge ? { challenge: challengeInputOf(state.challenge) } : {}),
      // 再来一局 brings this story's notes along by default (D177).
      ...await this.carryableNotes(worldId).then((notes) => notes.length ? { carry: { fromWorldId: worldId, fromTitle: world.title, ids: notes.map((n) => n.id) } } : {}).catch(() => ({})),
    };
  }

  // ---------- turns ----------

  /**
   * A hidden edit node after the head; `by` marks edits the AI made for the player (organizing).
   * Rejects with EditRejected, and adds no node, when the edit would change nothing or was refused (H1).
   */
  async editState(worldId: string, patch: TurnRecord, summary: string, by?: "AI", expectedHeadId?: string): Promise<tree.Cursor> {
    const result = await this.serial(worldId, () => this.appendEdit(worldId, patch, summary, by ? { by } : {}, expectedHeadId));
    if ("rejected" in result) throw new EditRejected(result.rejected);
    return result;
  }

  /** Direct deterministic time correction; no model, no Agent session, original route retained. */
  async correctDuration(preview: import("./calendar/manualTime").DurationCorrectionPreview): Promise<tree.Cursor> {
    const { adoptDurationCorrection } = await import("./calendar/manualTime");
    return this.serial(preview.guard.worldId, () => adoptDurationCorrection(this, preview));
  }

  /** Player configuration only: external material can never set current facts through a model record. */
  async bindSource(worldId: string, source: SourceBinding | null): Promise<void> {
    let normalized: SourceBinding | null = source;
    if (source) {
      const header = validBinding(source) ? await getBookHeader(this.repo, source.bookId) : null;
      if (!header || source.position >= header.sectionCount) throw new Error("参考书籍或用法无效，请重新选择");
      normalized = { ...source, through: null };
    }
    await this.editState(worldId, { sourceSet: normalized }, normalized ? "你修改了参考书籍用法" : "你解除了参考书籍绑定");
  }

  private nativeEvent(event: Record<string, unknown>, onEvent: (event: TurnEvent) => void): void {
    if (event.type === "thinking") onEvent({ type: "thinking", ...(event.deep === true ? { deep: true } : {}) });
    else if (event.type === "organizing") onEvent({ type: "organizing", ...(typeof event.phase === "string" ? { phase: event.phase } : {}) });
    else if (event.type === "tool" && typeof event.tool === "string") onEvent({ type: "tool", tool: event.tool });
    else if (event.type === "fallback") onEvent({ type: "fallback", from: String(event.from ?? ""), to: String(event.to ?? "") });
    else if (event.type === "text" && typeof event.full === "string") onEvent({ type: "text", delta: typeof event.delta === "string" ? event.delta : "", full: event.full });
    else if (event.type === "execution-status") {
      const state = event.state;
      if (state === "reconnecting" || state === "connected" || state === "stop-requested" || state === "stop-unconfirmed") onEvent({ type: "execution-status", state });
    }
    // Completion is reconstructed from durable nodes after the terminal snapshot.
  }

  /** Queues a director note for the next step of a running 连播 without interrupting it (R31-P4). */
  async queueAutoplayNote(runId: string, note: string): Promise<void> {
    const clean = note.trim();
    const key = `autoplayNote:${runId}`;
    if (clean) {
      this.queuedAutoplayNotes.set(runId, clean);
      await this.repo.setSetting(key, clean);
    } else {
      this.queuedAutoplayNotes.delete(runId);
      await this.platform.sql.batch([{ sql: "DELETE FROM settings WHERE key = ?", params: [key] }]);
    }
  }

  private async resolveAutoplayStepNote(runId: string, rawEvent: Record<string, unknown>): Promise<string | undefined> {
    if (typeof rawEvent.directorNote === "string" && rawEvent.directorNote.trim()) {
      const direct = rawEvent.directorNote.trim();
      if (this.queuedAutoplayNotes.get(runId) === direct) this.queuedAutoplayNotes.delete(runId);
      return direct;
    }
    const [childRow] = await this.platform.sql
      .query(
        "SELECT json_extract(c.plan_json,'$.action.directorNote') AS note FROM execution_runs p JOIN execution_runs c ON c.id=json_extract(p.draft_json,'$.childId') WHERE p.id=?",
        [runId],
      )
      .catch(() => []);
    if (typeof childRow?.note === "string" && childRow.note.trim()) {
      const childNote = childRow.note.trim();
      if (this.queuedAutoplayNotes.get(runId) === childNote) this.queuedAutoplayNotes.delete(runId);
      return childNote;
    }
    const tracked = this.queuedAutoplayNotes.get(runId);
    if (tracked) {
      const stillPending = await this.repo.getSetting<string | null>(`autoplayNote:${runId}`, null).catch(() => tracked);
      if (!stillPending) {
        this.queuedAutoplayNotes.delete(runId);
        return tracked;
      }
    }
    return undefined;
  }

  async currentExecution(worldId: string, expectedRunId?: string): Promise<SavedExecution | null> {
    if (!this.platform.execution) return null;
    const cursor = await tree.cursor(this.repo, worldId);
    const [row] = await this.platform.sql.query(`SELECT id,status,error,error_kind,failure_json,json_extract(plan_json,'$.kind') AS kind,json_extract(plan_json,'$.action') AS action_json,COALESCE(json_extract(draft_json,'$.steps'),0) AS steps,COALESCE(json_extract(plan_json,'$.meta.autoplayCount'),0) AS total,
      EXISTS(SELECT 1 FROM execution_progress e WHERE e.run_id=CASE WHEN json_extract(plan_json,'$.kind')='autoplay' THEN json_extract(draft_json,'$.childId') ELSE execution_runs.id END) AS has_text,
      COALESCE((SELECT json_extract(e.event_json,'$.full') FROM execution_progress e WHERE e.run_id=CASE WHEN json_extract(plan_json,'$.kind')='autoplay' THEN json_extract(draft_json,'$.childId') ELSE execution_runs.id END AND json_extract(e.event_json,'$.type')='text' ORDER BY e.seq DESC LIMIT 1), '') AS partial_text,
      EXISTS(SELECT 1 FROM execution_steps s WHERE s.run_id=CASE WHEN json_extract(plan_json,'$.kind')='autoplay' THEN json_extract(draft_json,'$.childId') ELSE execution_runs.id END AND s.kind LIKE 'writing:%' AND s.status='done') AS prose_done
      FROM execution_runs WHERE world_id=? AND line_id=? AND base_head_id=?
      AND parent_run IS NULL AND status NOT IN ('committed','previewed','stale') AND json_extract(plan_json,'$.kind') IN ('turn','variant','continue','autoplay')
      AND (? IS NULL OR id=?) ORDER BY created_at DESC LIMIT 1`, [worldId, cursor.line.id, cursor.head.id, expectedRunId ?? null, expectedRunId ?? null]);
    if (!row) return null;
    const failure = typeof row.failure_json === "string" ? JSON.parse(row.failure_json) as Failure : null;
    const status = String(row.status), error = row.error === null ? null : String(row.error);
    const partial = typeof row.partial_text === "string" && row.partial_text.trim() ? row.partial_text : undefined;
    let action: SavedExecution["action"];
    if (typeof row.action_json === "string" && row.action_json.trim()) {
      try {
        const parsed = JSON.parse(row.action_json) as { mode?: unknown; text?: unknown; directorNote?: unknown };
        if (typeof parsed.mode === "string" && parsed.mode) {
          const text = typeof parsed.text === "string" ? parsed.text : "";
          const directorNote = typeof parsed.directorNote === "string" && parsed.directorNote.trim() ? parsed.directorNote.trim() : undefined;
          action = { mode: parsed.mode as ActionMode, text, ...(directorNote ? { directorNote } : {}) };
        }
      } catch { /* ignore malformed legacy action */ }
    }
    return { id: String(row.id), status, error, kind: String(row.kind), steps: Number(row.steps), total: Number(row.total), hasText: !!row.has_text,
      ...(partial ? { partialText: partial } : {}), ...(action ? { action } : {}), proseSaved: !!row.prose_done,
      failure, reason: ["failed", "cancelled", "paused", "interrupted"].includes(status) ? nativeFailReason(status, error, row.error_kind === null ? null : String(row.error_kind), failure) : null };
  }

  /**
   * Tries a stopped passage again (R30, D166). The saved run continues when it
   * still fits the story; the engine itself asks the model again from the stage
   * that failed. When the story moved on, or story settings changed since, the
   * same action is written anew. If only the service, model/auxModel or depth
   * tier changed while an earlier stage (e.g. writing) already succeeded, the
   * plan is updated in place to reuse completed stages without re-burning prose (R31-P5).
   */
  retryRun(id: string, onEvent: (event: TurnEvent) => void): TurnHandle {
    let inner: TurnHandle | null = null, stopped = false, detached = false;
    const done = (async () => {
      const [row] = await this.platform.sql.query(
        "SELECT status,world_id,plan_json,error_kind,failure_json,json_extract(draft_json,'$.steps') AS steps,EXISTS(SELECT 1 FROM execution_steps s WHERE s.run_id=execution_runs.id AND s.status='done') AS has_done_steps,EXISTS(SELECT 1 FROM execution_steps s WHERE s.run_id=execution_runs.id AND s.step_key LIKE 'tool:%') AS has_tool_steps FROM execution_runs WHERE id=?",
        [id],
      );
      if (!row) throw new Error("找不到这次生成");
      const plan = JSON.parse(String(row.plan_json)) as Partial<RunPlan> & { meta?: Record<string, unknown> };
      const worldId = String(row.world_id), world = await this.repo.getWorld(worldId);
      const runKind = plan.kind;
      const failure = typeof row.failure_json === "string" ? JSON.parse(row.failure_json) as Failure : null;
      const kind = failure?.kind ?? (row.error_kind === null ? null : String(row.error_kind));
      const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
      const llm = this.llm;
      if (runKind === "opening") {
        if (world) {
          const c = await tree.cursor(this.repo, worldId);
          onEvent({ type: "done", cursor: c, node: c.head, chips: (c.head.meta.chips as Chip[]) ?? [] });
          return;
        }
        const modelChanged = !llm || !plan.model || !same(modelIdentity(plan.model), modelIdentity(llm));
        if (stopped) return;
        if (modelChanged && llm && !!row.has_done_steps) {
          plan.model = llm;
          plan.fallbackModel = this.fallbackLlm ?? undefined;
          plan.meta = { ...(plan.meta ?? {}), allowModelSwitchReuse: true };
          await this.platform.sql.batch([{
            sql: "UPDATE execution_runs SET plan_json=? WHERE id=? AND status NOT IN ('running','committing','committed','previewed')",
            params: [JSON.stringify(plan), id],
          }]);
        } else if (modelChanged && llm && !row.has_done_steps) {
          plan.model = llm;
          plan.fallbackModel = this.fallbackLlm ?? undefined;
          await this.platform.sql.batch([{
            sql: "UPDATE execution_runs SET plan_json=? WHERE id=? AND status NOT IN ('running','committing','committed','previewed')",
            params: [JSON.stringify(plan), id],
          }]);
        }
        inner = this.followExecution(id, onEvent, true);
        if (detached) inner.detach?.();
        await inner.done;
        return;
      }
      const cursor = await tree.cursor(this.repo, worldId);
      const coreSettings = (s?: Partial<WorldSettings>) => s ? {
        premise: s.premise ?? "",
        essentials: s.essentials ?? "",
        rules: s.rules ?? "",
        difficulty: s.difficulty ?? "标准",
        mode: s.mode ?? "history",
      } : s;
      const withoutDepth = (s?: Partial<WorldSettings>) => (s ? { ...s, depth: undefined } : s);
      const head = await this.repo.getState(cursor.head.id);
      const settingsMismatch = !!world && (row.has_done_steps ? !same(coreSettings(plan.settings), coreSettings(world.settings)) : !same(withoutDepth(plan.settings), withoutDepth(world.settings)));
      const hardExpired = row.status === "stale" || kind === "stale" || plan.headId !== cursor.head.id
        || plan.lineId !== cursor.line.id
        || !llm || !plan.model
        || settingsMismatch
        || plan.meta?.sourceGuard !== undefined && !same(plan.meta.sourceGuard, head.source ?? null)
        // A passage it read was edited since: the stored request still has the old text (D183).
        // Checked at the node it was taken: a 连播's saved plan moves its base on with every passage.
        || typeof plan.meta?.textGuard === "string" && plan.meta.textGuard !== textGuard(await this.repo.path(String(plan.meta.textGuardAt ?? plan.baseId ?? cursor.head.id)));
      const modelOrDepthChanged = !llm || !plan.model
        || !same(modelIdentity(plan.model), modelIdentity(llm))
        || !!world && !same(plan.settings, world.settings);
      const depthSwitchedToFastAfterTools = !!world && depthOf(world.settings) === "fast"
        && depthOf(plan.settings ?? {}) !== "fast" && !!row.has_tool_steps;
      if (stopped) return;
      if (!hardExpired && modelOrDepthChanged && !!row.has_done_steps && !depthSwitchedToFastAfterTools && (runKind === "turn" || runKind === "variant" || runKind === "continue")) {
        // Preserve already-completed stages (e.g. prose done, only extract/review failed) when switching model/auxModel/depth (R31-P5).
        plan.model = llm;
        plan.fallbackModel = this.fallbackLlm ?? undefined;
        const nextMeta: Record<string, unknown> = { ...(plan.meta ?? {}), allowModelSwitchReuse: true };
        if (world) {
          // The story's settings as they are now win (建议数, 谁演主角…); the core ones were checked equal above (R43 A9).
          plan.settings = { ...(plan.settings ?? {}), ...world.settings, depth: world.settings.depth };
          const nextDepth = depthOf(world.settings);
          nextMeta.depth = nextDepth;
          nextMeta.referenceReviewVersion = referenceReview(nextDepth, head.source ?? undefined);
          // Match exact live worlds.settings_json so pre-depth saves without a `depth` key do not trigger Error::Stale.
          const [liveRow] = await this.platform.sql.query("SELECT settings_json FROM worlds WHERE id=?", [worldId]);
          if (liveRow?.settings_json) nextMeta.settingsGuard = JSON.parse(String(liveRow.settings_json));
        }
        plan.meta = nextMeta;
        await this.platform.sql.batch([{
          sql: "UPDATE execution_runs SET plan_json=? WHERE id=? AND status NOT IN ('running','committing','committed','previewed')",
          params: [JSON.stringify(plan), id],
        }]);
        inner = this.followExecution(id, onEvent, true);
      } else {
        const expired = hardExpired || modelOrDepthChanged;
        if (expired && (runKind === "turn" || runKind === "variant" || runKind === "continue")) {
          inner = runKind === "turn" ? this.nativeTurn(worldId, plan.action as PlayerAction, "turn", null, onEvent)
            : this.nativeTurn(worldId, null, runKind, (plan.meta?.rewriteHint as string | undefined) ?? null, onEvent);
        } else if (expired && runKind === "autoplay") {
          // The player went to another route since: that 连播 simply ends here; nothing to fix or go back for.
          if (plan.lineId !== cursor.line.id) { onEvent({ type: "finished", steps: Math.max(0, Number(row.steps) || 0), reason: "stopped" }); return; }
          const completed = Math.max(0, Number(row.steps) || 0);
          const total = Math.max(0, Number(plan.meta?.autoplayCount) || 0);
          const turns = total - completed;
          if (turns <= 0) { onEvent({ type: "finished", steps: completed, reason: "count" }); return; }
          const handle = this.autoplay(worldId, { turns }, (event) => {
            if (event.type === "step") onEvent({ ...event, index: event.index + completed, total });
            else if (event.type === "finished") onEvent({ ...event, steps: event.steps + completed });
            else onEvent(event);
          });
          inner = { done: handle.done.then(() => {}), stop: handle.stop, catchUp: handle.catchUp, detach: handle.detach };
        } else inner = this.followExecution(id, onEvent, true);
      }
      if (detached) inner.detach?.();
      await inner.done;
    })().catch((error) => { if (!detached) onEvent(thrownFailure(error, stopped, "暂时不能重试这次生成")); });
    return { done, stop() { stopped = true; inner?.stop(); }, async catchUp() { detached = false; await inner?.catchUp(); }, detach() { detached = true; inner?.detach?.(); } };
  }

  followExecution(id: string, onEvent: (event: TurnEvent) => void, resume = false): TurnHandle {
    let active: ReturnType<typeof startRun> | null = null, stopped = false, detached = false;
    let deliveries = Promise.resolve();
    const done = (async () => {
      try {
        const execution = this.platform.execution;
        if (!execution) throw new Error("当前环境未连接原生执行核心");
        const [run] = await this.platform.sql.query(
          "SELECT line_id, json_extract(plan_json,'$.lineId') AS plan_line_id, json_extract(plan_json,'$.kind') AS kind, json_extract(plan_json,'$.meta.carry') AS carry_json FROM execution_runs WHERE id=?",
          [id],
        );
        const runLineId =
          typeof run?.line_id === "string" && run.line_id
            ? run.line_id
            : typeof run?.plan_line_id === "string" && run.plan_line_id
              ? run.plan_line_id
              : undefined;
        const autoplay = run?.kind === "autoplay";
        const isOpening = run?.kind === "opening";
        const openingCarry = isOpening && typeof run?.carry_json === "string"
          ? (JSON.parse(run.carry_json) as NonNullable<NewWorld["carry"]> & { snapshot?: CarriedNoteSeed[] })
          : undefined;
        let after = 0;
        if (resume) {
          // Skip stale events from the previous failed/stopped attempt when resuming into a new attempt (including autoplay).
          const snapshot = await execution.snapshot(id);
          for (const event of snapshot.events) if (event.seq > after) after = event.seq;
        } else if (autoplay) {
          const snapshot = await execution.snapshot(id);
          let lastDoneSeq = 0;
          let latestStepSeq = 0;
          for (const event of snapshot.events) {
            if (!event.event || typeof event.event !== "object" || Array.isArray(event.event)) continue;
            if (event.event.type === "done" && event.seq > lastDoneSeq) lastDoneSeq = event.seq;
            else if (event.event.type === "step" && event.seq > latestStepSeq) latestStepSeq = event.seq;
          }
          after = Math.max(lastDoneSeq, latestStepSeq > 0 ? latestStepSeq - 1 : 0);
        }
        if (resume) await resumeWhenClosed(execution, id);
        active = startRun(this.platform, null, (event) => {
          deliveries = deliveries.then(async () => {
            if (detached) return;
            if (autoplay && event.type === "step") {
              const directorNote = await this.resolveAutoplayStepNote(id, event);
              onEvent({
                type: "step",
                index: Number(event.index),
                total: Number(event.total),
                runId: id,
                ...(directorNote ? { directorNote } : {}),
              });
            } else if (autoplay && event.type === "done" && typeof event.nodeId === "string") {
              const node = await this.repo.getNode(event.nodeId);
              if (node) onEvent({ type: "done", cursor: await tree.cursor(this.repo, node.worldId), node, chips: (node.meta.chips as Chip[]) ?? [] });
            } else this.nativeEvent(event, onEvent);
          });
        }, id, after);
        if (stopped) active.cancel();
        if (detached) active.detach();
        const snapshot = await active.done;
        await deliveries;
        if (snapshot.status !== "committed") {
          const draftSteps = Number((snapshot.draft as { steps?: unknown } | null)?.steps ?? 0);
          const partialResult = snapshot.result as { lineId?: unknown } | null;
          const partialLineId = (typeof partialResult?.lineId === "string" && partialResult.lineId) ? partialResult.lineId : runLineId;
          if (draftSteps > 0 && partialLineId) {
            await this.clearEpilogueIfOnLine(snapshot.worldId, partialLineId);
            for (const fn of this.listeners) fn(snapshot.worldId);
          }
          if (!detached) onEvent(this.nativeFailure(snapshot, "进度已保存"));
          return;
        }
        const result = snapshot.result as { nodeId?: string; lineId?: string }, node = result.nodeId ? await this.repo.getNode(result.nodeId) : null;
        const resolvedLineId = (typeof result.lineId === "string" && result.lineId) ? result.lineId : runLineId;
        if (autoplay) {
          const apResult = snapshot.result as { steps: number; reason: AutoplayStop; lineId?: string };
          if (apResult.steps > 0) await this.clearEpilogueIfOnLine(snapshot.worldId, resolvedLineId);
          if (!detached) onEvent({ type: "finished", steps: apResult.steps, reason: apResult.reason });
        } else {
          if (!node) throw new Error("生成提交结果不完整");
          if (isOpening) await this.finalizeOpeningCommit(snapshot.worldId, openingCarry);
          else if (node.kind === "turn") await this.clearEpilogueIfOnLine(snapshot.worldId, resolvedLineId);
          if (!detached) onEvent({ type: "done", cursor: await tree.cursor(this.repo, snapshot.worldId), node, chips: (node.meta.chips as Chip[]) ?? [] });
        }
        if (!isOpening) for (const fn of this.listeners) fn(snapshot.worldId);
      } catch (error) { if (!detached) onEvent(thrownFailure(error, stopped, "暂时不能恢复这次生成")); }
    })();
    return { done, stop() { stopped = true; active?.cancel(); }, async catchUp() { detached = false; await active?.catchUp(); }, detach() { detached = true; active?.detach(); } };
  }

  private async nativeGuard(worldId: string, headId: string): Promise<Record<string, unknown>> {
    const [row] = await this.platform.sql.query("SELECT settings_json FROM worlds WHERE id=?", [worldId]);
    const state = await this.repo.getState(headId);
    return { settingsGuard: JSON.parse(String(row.settings_json)), sourceGuard: state.source ?? null };
  }

  /** UI edits and revisions settle through the same rules as both native runners. */
  async settleRecord(state: WorldState, record: TurnRecord, context: Parameters<typeof applyRecord>[2], options?: Parameters<typeof applyRecord>[3]): Promise<ReturnType<typeof applyRecord>> {
    if (this.platform.execution) return await this.platform.execution.settle(asJson(state), asJson(record), asJson({ ...context, ...options })) as unknown as ReturnType<typeof applyRecord>;
    return applyRecord(state, record, context, options);
  }

  private nativeTurn(worldId: string, actionIn: PlayerAction | null, kind: "turn" | "variant" | "continue", hint: string | null, onEvent: (e: TurnEvent) => void, batch?: { turns: number; onStep(index: number, total: number, runId?: string, directorNote?: string): void; onFinished(steps: number, reason: AutoplayStop): void }): TurnHandle {
    this.requireExecution();
    let active: ReturnType<typeof startRun> | null = null, stopped = false, detached = false;
    let deliveries = Promise.resolve();
    const done = this.serial(worldId, async () => {
      try {
        const world = await this.repo.generationStart(worldId);
        let target = world.head;
        const trailing: StoryNode[] = [];
        if (kind !== "turn") while (target.kind === "edit" && target.parentId) { trailing.unshift(target); target = (await this.repo.getNode(target.parentId))!; }
        if (kind !== "turn" && !target.parentId) throw new Error("开场请使用按原著纠错或重新开局");
        if (kind === "continue" && target.status !== "interrupted") throw new Error("这段正文没有待续写的中断");
        const base = kind === "turn" ? world.head : (await this.repo.getNode(target.parentId!))!;
        const action = actionIn ?? { mode: target.actionMode ?? "continue", text: target.actionText ?? "", directorNote: target.directorNote };
        const state = base.id === world.head.id ? world.state : await this.repo.getState(base.id), era = eraContext(world.eraId, state);
        const fortune = luckApplies(action.mode, world.settings) ? await this.fortuneFor(base, world.settings.difficulty, kind === "variant" && hint === "换个结果") : undefined;
        const turnSource = kind === "turn" || trailing.some((n) => (n.record as TurnRecord | null)?.sourceSet !== undefined) ? world.guard.sourceGuard : (state.source ?? null);
        const input = await this.turnInput(worldId, base, { ...action, rewriteHint: kind === "continue" ? target.meta.rewriteHint as string | undefined : hint, fortune }, turnSource, { settings: world.settings, eraId: world.eraId, state });
        if (batch) input.settings = { ...input.settings, pilot: "ai" };
        const template = writingContextTemplate(input);
        const context = this.platform.execution?.context ? await this.platform.execution.context(asJson({ ...input, allTurns: undefined, ...nativeHistory(input), template })) as unknown as ReturnType<typeof buildTurnContext> & { notesUsed?: string[] } : buildTurnContext(input);
        const path = input.allTurns ?? input.history;
        const upkeepTurns: StoryNode[] = [];
        for (const node of [...path].reverse()) { if (node.kind === "opening" || node.meta.upkeep) break; if (node.kind === "turn") upkeepTurns.unshift(node); }
        const pending = this.pendingChapter(path, input.chapters ?? []);
        const chapterVersion = state.era.mode === "free" ? CHAPTER_FREE_PROMPT_VERSION : CHAPTER_PROMPT_VERSION;
        const futureTurn = { actionText: action.text, narrative: "{{NARRATIVE}}" };
        const nativeNotesUsed = (context as unknown as { notesUsed?: unknown }).notesUsed;
        const nativePinnedCards = (context as unknown as { pinnedCards?: unknown }).pinnedCards;
        const nativeCardsUsed = (context as unknown as { cardsUsed?: unknown }).cardsUsed;
        const nativeContextReport = (context as unknown as { contextReport?: Record<string, unknown> }).contextReport;
        const notesUsed = Array.isArray(nativeNotesUsed)
          ? (nativeNotesUsed as string[])
          : input.canonNotes?.length ? fitNotes(input.canonNotes, notesRoom(input.budgetChars)).titles : [];
        const pinnedCards = Array.isArray(nativePinnedCards) ? (nativePinnedCards as string[]) : [];
        const cardsUsed = Array.isArray(nativeCardsUsed) ? (nativeCardsUsed as string[]) : [];
        const plan: RunPlan = {
          id: newId(), worldId, lineId: world.lineId, headId: world.head.id, baseId: base.id, kind: batch ? "autoplay" : kind,
          model: this.requireLlm(), ...this.fallbackFor(),
          messages: kind === "continue" ? continueMessages(context.messages, target.narrative) : context.messages,
          extractMessages: extractMessages({ era, state, action: action.text || "（继续）", narrative: "{{NARRATIVE}}", settings: world.settings }),
          state, settings: world.settings,
          options: { mode: action.mode, difficulty: world.settings.difficulty, currency: era.currency, clock: era.clock, fortune, asked: action.mode === "skip" ? skipSpanMinutes(action.text) ?? undefined : undefined },
          action, reference: context.reference, original: kind === "continue" ? target.narrative : "",
          trailingIds: kind === "continue" ? trailing.map((n) => n.id) : [],
          carriedEdits: kind === "variant" ? [...((target.meta.carriedEdits as CarriedEdit[] | undefined) ?? []), ...trailing.filter((n) => n.meta.by !== "AI").map(({ id, record, actionText, directorNote }) => ({ id, record, actionText, directorNote }))] : (target.meta.carriedEdits as CarriedEdit[] | undefined) ?? [],
          meta: {
            ...world.guard,
            ...(turnSource ? { readingSource: { ...turnSource, through: null } } : {}),
            promptVersion: PROMPT_VERSION, depth: input.depth, referenceReviewVersion: referenceReview(input.depth ?? "standard", turnSource ?? undefined), budgetChars: input.budgetChars, writingContext: { template, era: input.era, pins: input.pins ?? [], settings: world.settings, ...(batch ? { canonNotes: input.canonNotes ?? [] } : {}) }, ...(kind !== "turn" ? { targetId: target.id } : {}),
            ...(hint ? { rewriteHint: hint } : {}),
            textGuard: textGuard(path), textGuardAt: base.id,
            // 参考了哪些札记 / 常驻与相关设定卡 under the passage (R30 step 2, R44 F3/G5).
            ...(notesUsed.length ? { notesUsed } : {}),
            ...(pinnedCards.length ? { pinnedCards } : {}),
            ...(cardsUsed.length ? { cardsUsed } : {}),
            ...(nativeContextReport ? { contextReport: nativeContextReport } : {}),
            ...(batch ? {
              autoplayCount: batch.turns, autoplayPilot: "temporary-ai", autoplayBudgetVersion: "per-passage-1", autoplayPauseMs: this.autoplayPauseMs, upkeepEvery: UPKEEP_EVERY,
              upkeepVersion: state.era.mode === "free" ? UPKEEP_FREE_PROMPT_VERSION : UPKEEP_PROMPT_VERSION,
              chapterVersion,
              autoplayTurnSystem: context.messages.find((m) => m.role === "system")?.content ?? "",
              autoplayExtractSystem: extractMessages({ era, state, action: "（继续）", narrative: "{{NARRATIVE}}", settings: world.settings })[0].content,
              autoplayUpkeepSystem: upkeepMessages({ premise: world.settings.premise, state, turns: [], taboos: state.era.mode === "free" ? undefined : tabooLine(state.cards.find((c) => c.kind === "时代")?.content) ?? undefined })[0].content,
              autoplayChapterSystem: chapterMessages({ mode: state.era.mode, premise: world.settings.premise, protagonist: state.protagonist.name, previous: [], turns: [], firstTurn: 1 })[0].content,
            } : {}),
            ...(kind === "turn" && world.settings.autoUpkeep && upkeepTurns.length + 1 >= UPKEEP_EVERY ? { upkeepMessages: upkeepMessages({ premise: world.settings.premise, state, turns: [...upkeepTurns, futureTurn], taboos: state.era.mode === "free" ? undefined : tabooLine(state.cards.find((c) => c.kind === "时代")?.content) ?? undefined }), upkeepTextGuard: maintenanceText(upkeepTurns), upkeepVersion: state.era.mode === "free" ? UPKEEP_FREE_PROMPT_VERSION : UPKEEP_PROMPT_VERSION } : {}),
            // Chapters an edit made out of date, summarized again by the tidy-up after this passage (D183).
            ...(!batch && world.settings.chapterEvery ? (() => { const refresh = this.chapterRefresh(path, input.chapters ?? [], world.settings.premise, state.protagonist.name, state.era.mode); return refresh.length ? { chapterRefresh: refresh, chapterVersion } : {}; })() : {}),
            ...(kind === "turn" && world.settings.chapterEvery && pending.turns.length + 1 >= world.settings.chapterEvery ? {
              chapterMessages: chapterMessages({ mode: state.era.mode, premise: world.settings.premise, protagonist: state.protagonist.name, previous: pending.chapters, turns: [...pending.turns, futureTurn], firstTurn: pending.firstTurn }),
              chapterFirstId: pending.turns[0]?.id ?? "{{NODE_ID}}", chapterVersion, chapterTextGuard: maintenanceText(pending.turns),
            } : {}),
          },
        };
        if (stopped) { onEvent({ type: "failed", reason: "cancelled", partialSaved: false }); return; }
        active = startRun(this.platform, plan, (event) => {
          if (!batch) { if (!detached) this.nativeEvent(event, onEvent); return; }
          deliveries = deliveries.then(async () => {
            if (detached) return;
            if (event.type === "step") {
              const directorNote = await this.resolveAutoplayStepNote(plan.id, event);
              batch.onStep(Number(event.index), Number(event.total), plan.id, directorNote);
            } else if (event.type === "done" && typeof event.nodeId === "string") {
              const node = await this.repo.getNode(event.nodeId);
              if (node) onEvent({ type: "done", cursor: await tree.cursor(this.repo, worldId), node, chips: (node.meta.chips as Chip[]) ?? [] });
            } else this.nativeEvent(event, onEvent);
          });
        });
        const snapshot = await active.done;
        await deliveries;
        if (batch) {
          const result = snapshot.result as { steps?: number; reason?: AutoplayStop } | null;
          const draft = snapshot.draft as { steps?: number } | null;
          const stepsDone = result?.steps ?? draft?.steps ?? 0;
          if (stepsDone > 0) await this.clearEpilogueIfOnLineInSerial(worldId, world.lineId);
          if (snapshot.status !== "committed" && !detached) onEvent(this.nativeFailure(snapshot, "连播进度已保存"));
          batch.onFinished(stepsDone, result?.reason ?? (stopped ? "stopped" : "failed"));
          for (const fn of this.listeners) fn(worldId);
          this.inBackground(this.autoStoryPlot(worldId, { background: true }).catch(() => {}));
          return;
        }
        if (snapshot.status !== "committed") { onEvent(this.nativeFailure(snapshot, "进度已保存，可以稍后恢复")); return; }
        const result = snapshot.result as { nodeId?: string };
        const node = result.nodeId ? await this.repo.getNode(result.nodeId) : null;
        if (!node) throw new Error("生成提交结果不完整");
        if (kind === "turn" || kind === "continue" || kind === "variant") await this.clearEpilogueIfOnLineInSerial(worldId, world.lineId);
        if (!detached) onEvent({ type: "done", cursor: await tree.cursor(this.repo, worldId), node, chips: (node.meta.chips as Chip[]) ?? [] });
        for (const fn of this.listeners) fn(worldId);
        this.followMaintenance(snapshot.id, worldId);
      } catch (error) { if (!detached) onEvent(thrownFailure(error, stopped, "这次生成没有完成")); batch?.onFinished(0, stopped ? "stopped" : "failed"); }
    });
    return { done, stop() { stopped = true; active?.cancel(); }, catchUp: async () => { detached = false; await active?.catchUp(); }, detach() { detached = true; active?.detach(); } };
  }

  /** Format 设定集 cards for revision / fact-sync without silently truncating relevant cards to 120 chars. */
  private formatRevisionCards(state: WorldState, relevant: string, maxChars = 6000): string {
    const ability = abilityCardName(state.protagonist.name);
    const nonEra = state.cards.filter((c) => c.kind !== "时代");
    const isHit = (c: WorldState["cards"][number]) =>
      c.name === ability || c.name === "主角的本事" || [c.name, ...c.keys].some((k) => k && relevant.includes(k));
    const ordered = [...nonEra.filter(isHit), ...nonEra.filter((c) => !isHit(c))];
    const lines: string[] = [];
    let used = 0;
    for (const c of ordered) {
      const hit = isHit(c);
      const cap = hit ? 2000 : 180;
      const body = c.content.length <= cap ? c.content : `${c.content.slice(0, cap)}…（已截短，若无需修改此卡请勿放进 correctionPatch）`;
      const line = `- ${c.kind} · ${c.name}${c.source === "AI" ? "" : "（玩家写的）"}：${body}`;
      if (used + line.length + 1 > maxChars && lines.length > 0) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join("\n");
  }

  /**
   * 按我的要求改 (R30 step 2): rewrites the chosen part of a passage as the player
   * asks, with the turn's record and any earlier fact it corrects; one request on
   * the writing model. Nothing is saved until adoptPlayerRevision.
   */
  runPlayerRevision(request: PlayerRevisionRequest, onText: (text: string) => void): { done: Promise<PlayerRevisionPreview>; cancel(): void } {
    const controller = new AbortController();
    const done = (async (): Promise<PlayerRevisionPreview> => {
      const anchor = await assertWritingAnchor(this, request.anchor);
      const world = (await this.repo.getWorld(anchor.worldId))!, target = (await this.repo.getNode(anchor.nodeId))!;
      const targetState = await this.repo.getState(anchor.nodeId);
      const recoveredSeed = !target.parentId ? recoverOpeningSeed(target, targetState, world.eraId) : null;
      if (!target.parentId && !isOpeningSeed(recoveredSeed)) throw new WritingError(MISSING_OPENING_SEED_REVISE);
      const before = target.parentId ? await this.repo.getState(target.parentId) : recoveredSeed!;
      const era = eraContext(world.eraId, before);
      const focus = anchor.original.slice(request.range.start, request.range.end);
      const surrounding = anchor.original.slice(Math.max(0, request.range.start - 700), request.range.start) + "\n【选中范围之后】" + anchor.original.slice(request.range.end, request.range.end + 700);
      const relevant = focus + surrounding + request.hint;
      const focused = { ...before, people: before.people.filter((p) => [p.name, ...p.aliases].some((name) => name && relevant.includes(name))) };
      const cards = this.formatRevisionCards(before, relevant);
      const selectedScope = isChosen(request.scope);
      const headSource = (await this.repo.getState(anchor.headId)).source;
      const baseSource = headSource && targetState.source?.bookId === headSource.bookId
        ? { ...headSource, through: null, position: targetState.source.position }
        : (targetState.source ?? before.source ?? headSource);
      const revisionQuery = {
        text: focus,
        rewriteHint: request.hint,
        recent: surrounding,
        entities: [before.protagonist, ...focused.people].map(({ name, aliases }) => ({ name, aliases })),
      };
      const autoRoom = Math.max(2400, await this.scopeRoom());
      const source = selectedScope
        ? await this.sourceBrief(anchor.worldId, baseSource, revisionQuery, autoRoom, request.scope)
        : await this.sourceBrief(anchor.worldId, baseSource, revisionQuery, autoRoom, undefined, { allChapters: true }).catch(() => "");
      const stateBlock = renderState(focused, era, new Set(focused.people.map((p) => p.id)), world.settings);
      const coreUser = `【选中范围】\n${focus}\n【玩家要求】\n${request.hint.trim() || "让这段更通顺，事实不变"}\n【本回合玩家行动】${target.actionText ?? "开场"}\n【这一段之前的本局资料】${stateBlock}\n【原回合记录，只改受影响的字段】${JSON.stringify(target.record ?? {})}`;
      const fullUser = `【选中范围】\n${focus}\n【必要前后文】\n${surrounding}\n【玩家要求】\n${request.hint.trim() || "让这段更通顺，事实不变"}\n【本回合玩家行动】${target.actionText ?? "开场"}\n【这一段之前的本局资料】${stateBlock}${cards ? `\n【设定集】\n${cards}` : ""}${source ? `\n【参考资料，仅供参考，以玩家要求为准】\n${source}` : ""}\n【原回合记录，只改受影响的字段】${JSON.stringify(target.record ?? {})}`;
      const messages: ChatMessage[] = [
        { role: "system", content: playerRevisionRules(world.settings, before, !target.parentId) },
        { role: "user", content: fullUser, compactContent: coreUser },
      ];
      let result: ChatResult;
      try {
        result = await this.call(messages, { signal: controller.signal, usage: { worldId: anchor.worldId, nodeId: anchor.nodeId, purpose: "revise-passage" }, timeouts: DEFAULT_TIMEOUTS, outputTokens: 8192,
          onText: (full) => { const value = lenientJson(full) as { replacement?: string } | null; if (typeof value?.replacement === "string") onText(value.replacement); } });
      } catch (error) {
        if (error instanceof ChatError && error.kind === "cancelled") throw new WritingError("已取消，原文没有改动。");
        throw error;
      }
      const preview = helperReplyAvailable(result) ? parsePlayerRevision(result.text, request, target.record as TurnRecord | null) : null;
      await this.platform.sql.batch([this.usage(anchor.worldId, anchor.nodeId, "revise-passage", result, preview ? "ok" : "no_record", this.llm?.model ?? "")]);
      if (!preview) throw new WritingError(isRefusal({ narrative: result.text, finishReason: result.finishReason, hasRecord: false }) ? "AI 服务没有接受这次改写，可以换个说法再试。" : "这次没有给出完整的改稿，再试一次。");
      const liveAnchor = await assertWritingAnchor(this, anchor);
      onText(preview.replacement);
      return { ...preview, anchor: liveAnchor };
    })();
    return { done, cancel() { controller.abort(); } };
  }

  /**
   * 改后同步 (D183): the player's edited text is final; one request on the writing
   * model brings the turn's record and earlier facts in line with it.
   */
  runFactSync(request: FactSyncRequest): { done: Promise<PlayerRevisionPreview & { unchanged: boolean }>; cancel(): void } {
    const controller = new AbortController();
    const done = (async () => {
      const anchor = await assertWritingAnchor(this, request.anchor);
      const world = (await this.repo.getWorld(anchor.worldId))!, target = (await this.repo.getNode(anchor.nodeId))!;
      const targetState = !target.parentId ? await this.repo.getState(anchor.nodeId).catch(() => null) : null;
      const recoveredSeed = !target.parentId ? recoverOpeningSeed(target, targetState, world.eraId) : null;
      if (!target.parentId && !isOpeningSeed(recoveredSeed)) throw new WritingError(MISSING_OPENING_SEED_SYNC);
      const before = target.parentId ? await this.repo.getState(target.parentId) : recoveredSeed!;
      const era = eraContext(world.eraId, before);
      const both = `${anchor.original}\n${request.text}`;
      const focused = { ...before, people: before.people.filter((p) => [p.name, ...p.aliases].some((name) => name && both.includes(name))) };
      const cards = this.formatRevisionCards(before, both);
      const latestHead = await isLatestPassage(this, anchor) ? "【这是最新一段】\n" : "";
      const stateBlock = renderState(focused, era, new Set(focused.people.map((p) => p.id)), world.settings);
      const coreUser = `${latestHead}【改前正文】\n${anchor.original}\n【改后正文（玩家定稿，不要改写）】\n${request.text}\n【本回合玩家行动】${target.actionText ?? "开场"}\n【这一段之前的本局资料】${stateBlock}\n【原回合记录，只改受影响的字段】${JSON.stringify(target.record ?? {})}`;
      const fullUser = `${latestHead}【改前正文】\n${anchor.original}\n【改后正文（玩家定稿，不要改写）】\n${request.text}\n【本回合玩家行动】${target.actionText ?? "开场"}\n【这一段之前的本局资料】${stateBlock}${cards ? `\n【设定集】\n${cards}` : ""}\n【原回合记录，只改受影响的字段】${JSON.stringify(target.record ?? {})}`;
      const messages: ChatMessage[] = [
        { role: "system", content: factSyncRules(world.settings, before, !target.parentId) },
        { role: "user", content: fullUser, compactContent: coreUser },
      ];
      let result: ChatResult;
      try {
        result = await this.call(messages, { signal: controller.signal, aux: true, usage: { worldId: anchor.worldId, nodeId: anchor.nodeId, purpose: "sync-facts" }, timeouts: DEFAULT_TIMEOUTS, outputTokens: 8192 });
      } catch (error) {
        if (error instanceof ChatError && error.kind === "cancelled") throw new WritingError("已取消，正文没有改动。");
        throw error;
      }
      const preview = helperReplyAvailable(result) ? parseFactSync(result.text, request, target.record as TurnRecord | null) : null;
      await this.platform.sql.batch([this.usage(anchor.worldId, anchor.nodeId, "sync-facts", result, preview ? "ok" : "no_record", this.auxModelName())]);
      if (!preview) throw new WritingError("这次没有整理出记录的变化，可以再试，或者只改文字。");
      const liveAnchor = await assertWritingAnchor(this, anchor);
      return { ...preview, anchor: liveAnchor };
    })();
    return { done, cancel() { controller.abort(); } };
  }

  runCanonCorrection(request: CanonCorrectionRequest, onText: (text: string) => void, resumeRunId?: string): CanonCorrectionHandle {
    let active: ReturnType<typeof startRun> | null = null, cancelled = false, detached = false;
    const handle: CanonCorrectionHandle = {} as CanonCorrectionHandle;
    const done = (async (): Promise<CanonCorrectionPreview> => {
      const anchor = await assertWritingAnchor(this, request.anchor);
      const world = (await this.repo.getWorld(anchor.worldId))!, target = (await this.repo.getNode(anchor.nodeId))!;
      const onEvent = (event: Record<string, unknown>) => {
        if (detached || event.type !== "text" || typeof event.full !== "string") return;
        const value = lenientJson(event.full) as { replacement?: string } | null;
        if (typeof value?.replacement === "string" && value.replacement) onText(value.replacement);
      };
      if (resumeRunId) {
        // 接着查 (D182, B10): the paused run goes on with what it has read, subscribing only to new events after max(seq).
        const execution = this.platform.execution;
        if (!execution) throw new Error("当前环境未连接原生执行核心");
        const [seqRow] = await this.platform.sql.query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM execution_events WHERE run_id=?", [resumeRunId]);
        const afterSeq = Number(seqRow?.max_seq ?? 0);
        await resumeWhenClosed(execution, resumeRunId);
        active = startRun(this.platform, null, onEvent, resumeRunId, afterSeq);
      } else {
        const current = await this.repo.getState(anchor.headId), targetState = await this.repo.getState(anchor.nodeId);
        if (!validBinding(current.source)) throw new WritingError("先在本局设置绑定参考书籍");
        const baseline = target.parentId ? await this.repo.getState(target.parentId) : recoverOpeningSeed(target, targetState, world.eraId) ?? request.baseline;
        if (!target.parentId && !isOpeningSeed(baseline)) throw new WritingError(MISSING_OPENING_SEED);
        if (!baseline || typeof baseline !== "object") throw new WritingError("找不到修订前的状态");
        const latest = await isLatestPassage(this, anchor);
        const source = resolveRevisionSource(targetState, current, latest)!;
        const openSource: SourceBinding = { ...source, through: null };
        const state = { ...(structuredClone(baseline) as WorldState), source }, era = eraContext(world.eraId, state);
        const budget = Math.round((await this.contextBudgetTokens()) / (await this.tokenRatio()).value);
        const focus = anchor.original.slice(request.range.start, request.range.end);
        const surrounding = anchor.original.slice(Math.max(0, request.range.start - 700), request.range.start) + "\n【选中范围之后】" + anchor.original.slice(request.range.end, request.range.end + 700);
        const relevant = `${focus}\n${surrounding}\n${request.hint}`;
        // Include both baseline and newly introduced turn characters so entities in this passage/hint are found up front.
        const peoplePool = [...new Map([...state.people, ...(targetState.people ?? [])].map((p) => [p.id, p])).values()];
        const named = peoplePool.filter((p) => [p.name, ...p.aliases].some((name) => name && relevant.includes(name))).slice(0, 8);
        const query = { text: focus, rewriteHint: request.hint, recent: surrounding, entities: [state.protagonist, ...named].map(({ name, aliases }) => ({ name, aliases })) };
        // 资料范围 (D184): correction's primary job is reading original text, so allow up to 3/5 of input budget.
        const sourceRoom = Math.floor((budget * 3) / 5);
        const scoped = isChosen(request.scope) ? await scopedMaterial(this.repo, openSource, request.scope, query, sourceRoom, { worldId: anchor.worldId, lookups: true }) : null;
        const found = scoped
          ? scoped.reference ?? { bookId: openSource.bookId, title: "", binding: { ...openSource }, passages: [], status: "insufficient" as const, reason: "no_match" as const }
          : await referenceContext(this.repo, openSource, query, sourceRoom, undefined, { ignorePosition: true });
        if (!found) throw new WritingError("参考书籍不存在，请重新绑定");
        const reference = fitReference(found, sourceRoom, { ignorePosition: true })!;
        const notes = canonNotesBlock(scoped
          ? scoped.notes
          : await notesForTurn(this.repo, openSource, anchor.worldId, `${focus}\n${request.hint}`, { allChapters: true, people: peoplePool }).catch(() => []), scoped ? Math.floor(sourceRoom / 2) : notesRoom(budget));
        const focusedState = { ...state, people: state.people.filter((p) => [p.name, ...p.aliases].some((name) => name && relevant.includes(name))) };
        const question = (/[？?]|是什么|为什么|是谁|哪里|哪儿|哪个|多少|怎么回事|有没有/.test(request.hint) ? "\n【这是一个问题】玩家想知道答案；照原文回答，正文与原著一致就不用改。" : "")
          + (scoped ? scopeNote(scoped.meta) : "");
        const messages: ChatMessage[] = [
          { role: "system", content: canonCorrectionRules(world.settings, state, !target.parentId) },
          // The same passages as plan.reference: shown here, they count as read and can be quoted.
          { role: "user", content: `${referenceInstructionsBlock(reference, { ignorePosition: true })}${notes}${referenceEvidenceBlock(reference)}\n【选中范围】\n${focus}\n【必要前后文】\n${surrounding}\n【玩家要求】\n${request.hint.trim() || "核对这段与原著是否一致"}${question}\n【本回合玩家行动】${target.actionText ?? "开场"}\n【修订前的本局事实】${renderState(focusedState, era, new Set(focusedState.people.map((p) => p.id)), world.settings)}\n【原回合记录，仅修改受影响字段】${JSON.stringify(target.record)}\n旧资料来源不明的事实待核实。只预览选中范围，不清洗整局历史。` },
        ];
        const plan: RunPlan = {
          id: newId(), worldId: anchor.worldId, lineId: anchor.lineId, headId: anchor.headId, baseId: target.parentId, kind: "correction",
          model: this.requireLlm(), ...this.fallbackFor(), messages, extractMessages: [], state, settings: world.settings,
          options: { mode: target.actionMode ?? "continue", difficulty: world.settings.difficulty, currency: era.currency, clock: era.clock },
          action: { mode: target.actionMode ?? "continue", text: target.actionText ?? "" }, reference,
          meta: { ...(await this.nativeGuard(anchor.worldId, anchor.headId)), readingSource: openSource, anchor, correctionRange: request.range, originalRecord: target.record, writingVersion: CANON_WRITING_PROMPT_VERSION, rewriteHint: request.hint, budgetChars: budget, baseline: target.parentId ? undefined : baseline, ...(scoped ? { sourceScope: scoped.meta } : {}) },
        };
        if (cancelled) throw new ChatError("cancelled");
        handle.runId = plan.id;
        active = startRun(this.platform, plan, onEvent);
      }
      if (detached) active.detach();
      const snapshot = await active.done;
      if (snapshot.status !== "previewed") {
        const stop = canonStop(snapshot);
        throw new CanonStop(stop.text, stop.resumable ? snapshot.id : undefined);
      }
      const preview = snapshot.result as unknown as CanonCorrectionPreview;
      preview.recordChanges = preview.outcome && preview.outcome !== "changed" ? [] : correctionRecordChanges(target.record as TurnRecord | null, preview.record);
      const liveAnchor = await assertWritingAnchor(this, anchor);
      preview.anchor = liveAnchor;
      if (!detached) onText(preview.outcome === "answer" ? preview.answer ?? "" : preview.outcome && preview.outcome !== "changed" ? "" : preview.replacement ?? preview.narrative);
      return preview;
    })();
    return Object.assign(handle, { done, cancel() { cancelled = true; active?.cancel(); }, async catchUp() { detached = false; await active?.catchUp(); }, detach() { detached = true; active?.detach(); } });
  }

  private noteRuns = new Map<string, AbortController>();
  /** 原著札记 (R29-T003, D162): write or resume one note on the helper model; a pause keeps finished parts. */
  async runCanonNote(id: string, onProgress: (note: CanonNote) => void, resume?: import("./sources/notes").NoteResume): Promise<CanonNote> {
    if (this.noteRuns.has(id)) throw new Error("这份札记正在整理");
    const controller = new AbortController();
    this.noteRuns.set(id, controller);
    try {
      let note = await getNote(this.repo, id); if (!note) throw new Error("札记不存在");
      // Running it again lifts the player's pause; the automatic summary never runs a held note.
      if (note.progress.held) {
        note = { ...note, progress: { ...note.progress, held: undefined } };
        await saveNote(this.repo, note, true);
      }
      controller.signal.throwIfAborted();
      // 本局札记 (D174) read the story itself; 原著札记 the bound book.
      const [book] = note.source === "story"
        ? [{ title: (await this.repo.getWorld(note.worldId ?? ""))?.title ?? "本局" }]
        : await this.platform.sql.query("SELECT title FROM source_books WHERE id=?", [note.bookId]);
      controller.signal.throwIfAborted();
      if (!book) throw new Error("书籍不存在");
      if (note.originWorldId) throw new Error("这份札记来自前作，只能手改，不会随这个故事更新。");
      const config = this.llm ? structuredClone(this.llm) : null;
      if (!config && !resume) {
        if (note.progress.update && !(note.progress.parts?.some(Boolean))) {
          const reverted: CanonNote = {
            ...note,
            content: note.content || note.progress.update.base,
            status: "done",
            progress: { parts: [], total: 0 },
            updatedAt: new Date().toISOString(),
          };
          await saveNote(this.repo, reverted, true);
          onProgress({ ...reverted });
        }
        this.requireLlm();
      }
      const model = config?.auxModel || config?.model || note.model;
      const configuration = config && crypto.subtle
        ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableJson(config)))),
          (byte) => byte.toString(16).padStart(2, "0")).join("")
        : undefined;
      const backup = this.fallbackLlm && config && !sameService(this.fallbackLlm, config) ? structuredClone(this.fallbackLlm) : null;
      return await runNote(this.repo, note, String(book.title), {
        model, configuration,
        // 备用服务 (D179): a batch the main service will not take is tried there before it becomes a gap.
        ...(backup ? { fallback: async (messages: ChatMessage[], signal: AbortSignal) => {
          const result = await this.callOnce(messages, { configuration: backup, aux: true, signal, usage: { worldId: note.worldId, nodeId: null, purpose: "canon-notes" }, timeouts: NOTE_TIMEOUT, outputTokens: noteOutputBudget(backup.contextWindowTokens) });
          const problem = noteReplyProblem(result);
          await this.platform.sql.batch([this.usage(note.worldId, null, "canon-notes", result,
            signal.aborted ? "cancelled" : problem?.kind === "refused" || problem?.kind === "suspected_refusal" ? "refused" : problem ? "failed" : "ok", backup.auxModel || backup.model)]);
          if (problem) throw problem;
          return result.text;
        } } : {}),
        call: async (messages, signal) => {
          if (!config) throw new ChatError("no_secret");
          const result = await this.call(messages, { configuration: config, aux: true, signal, usage: { worldId: note.worldId, nodeId: null, purpose: "canon-notes" }, timeouts: NOTE_TIMEOUT, outputTokens: noteOutputBudget(config.contextWindowTokens) });
          const problem = noteReplyProblem(result);
          await this.platform.sql.batch([this.usage(note.worldId, null, "canon-notes", result,
            signal.aborted ? "cancelled" : problem?.kind === "refused" || problem?.kind === "suspected_refusal" ? "refused" : problem ? "failed" : "ok", model)]);
          if (problem) throw problem;
          return result.text;
        },
      }, controller.signal, onProgress, resume);
    } finally {
      this.noteRuns.delete(id);
      if (this.playerPausedNotes.delete(id)) {
        const paused = await getNote(this.repo, id).catch(() => null);
        if (paused?.status === "paused") await saveNote(this.repo, { ...paused, progress: { ...paused.progress, held: true } }, true).catch(() => {});
      }
    }
  }
  private playerPausedNotes = new Set<string>();
  pauseCanonNote(id: string) {
    const run = this.noteRuns.get(id);
    if (!run) return;
    this.playerPausedNotes.add(id);
    run.abort();
  }
  canonNoteRunning(id: string) { return this.noteRuns.has(id); }
  /** 查一查 → 存为札记: the answer becomes a note of this story only, preserving reading ceiling `through` and chapter refs (B08). */
  async saveAnswerAsNote(worldId: string, bookId: string, question: string, answer: string, through: number | null = null): Promise<CanonNote> {
    const countRows = await this.platform.sql.query("SELECT COUNT(*) AS n FROM source_sections WHERE book_id=?", [bookId]);
    const totalSections = Number(countRows[0]?.n ?? 0);
    const base = newNote(bookId, "question", { question, ...(through !== null ? { through } : {}) }, question.slice(0, 24), worldId);
    const local = newLocalNote(base, answer.trim().slice(0, 3000), totalSections);
    const note = { ...local, model: this.auxModelName() };
    await saveNote(this.repo, note);
    return note;
  }

  private sourceRuns = new Map<string, AbortController>();
  pauseSourceAnalysis(jobId: string) { this.sourceRuns.get(jobId)?.abort(); }
  async analyzeSource(binding: SourceBinding, onProgress: (job: AnalysisJob) => void): Promise<AnalysisJob> {
    const outline = await getBookOutline(this.repo, binding.bookId);
    if (!outline) throw new Error("书籍不存在");
    await ensureSourceChunkIndex(this.platform);
    const allChunkMeta = await this.platform.sql.query(
      "SELECT ordinal, section FROM source_chunks WHERE book_id = ? ORDER BY ordinal ASC",
      [outline.id],
    );
    const sectionChunkCounts = new Array<number>(outline.sections.length).fill(0);
    const sectionFirstOrdinal = new Map<number, number>();
    for (const row of allChunkMeta) {
      const sec = Number(row.section);
      const ord = Number(row.ordinal);
      if (sec >= 0 && sec < sectionChunkCounts.length) sectionChunkCounts[sec]++;
      if (!sectionFirstOrdinal.has(sec)) sectionFirstOrdinal.set(sec, ord);
    }
    const inScopeChunks = allChunkMeta
      .map((r) => ({ ordinal: Number(r.ordinal), section: Number(r.section) }))
      .filter((c) => binding.through === null || c.section <= binding.through);
    const configuration = structuredClone(this.requireLlm());
    const model = configuration.auxModel || configuration.model;
    let job = (await analysisJobs(this.repo, outline.id)).find((j) => j.id === binding.analysisId);
    if (!job) {
      job = {
        id: newId(),
        bookId: outline.id,
        instructions: binding.instructions,
        through: binding.through,
        status: "paused",
        completed: 0,
        total: inScopeChunks.length,
        model,
        promptVersion: SOURCE_PROMPT_VERSION,
      };
    }
    if (job.model !== model || job.instructions !== binding.instructions || job.through !== binding.through || job.promptVersion !== SOURCE_PROMPT_VERSION) throw new Error("用法、范围或整理模型已变化，请新建一次整理；旧结果仍保留");
    if (this.sourceRuns.has(job.id)) throw new Error("这份书籍正在整理");
    const controller = new AbortController(); this.sourceRuns.set(job.id, controller);
    let failure = "这一节没能整理，已完成的部分保留，可继续重试";
    try {
      const saved = await this.platform.sql.query("SELECT ordinal FROM source_analysis WHERE job_id=?", [job.id]);
      const completed = new Set(saved.map(({ ordinal }) => Number(ordinal)));
      job = { ...job, completed: completed.size, status: "running", error: undefined }; await saveJob(this.repo, job); onProgress({ ...job });
      let loadedSectionIdx = -1;
      let loadedSectionText = "";
      for (const meta of inScopeChunks) {
        if (controller.signal.aborted) break;
        if (completed.has(meta.ordinal)) continue;
        if (loadedSectionIdx !== meta.section) {
          const secContent = await readBookSection(this.repo, outline.id, meta.section);
          if (!secContent) throw new Error("书籍章节读取失败");
          loadedSectionIdx = meta.section;
          loadedSectionText = secContent.text;
        }
        const firstOrd = sectionFirstOrdinal.get(meta.section) ?? meta.ordinal;
        const start = (meta.ordinal - firstOrd) * 2400;
        const chunkText = loadedSectionText.slice(start, start + 2400);
        const chunk = { section: meta.section, ordinal: meta.ordinal, text: chunkText };
        // Lightweight per-chapter shell: earlier chapters carry only synthetic chunk-count length so O(1) memory is used.
        const bookShell: SourceBook = {
          id: outline.id,
          title: outline.title,
          format: outline.format,
          createdAt: outline.createdAt,
          sections: outline.sections.map((s, idx) => ({
            title: s.title,
            ...(s.page !== undefined ? { page: s.page } : {}),
            text: idx === meta.section ? loadedSectionText : ({ length: sectionChunkCounts[idx] * 2400 } as unknown as string),
          })),
        };
        const result = await this.call(sourceAnalysisMessages(bookShell, chunk, job.instructions), { configuration, aux: true,
          signal: controller.signal, usage: { worldId: null, nodeId: null, purpose: "source" }, timeouts: CODEX_TIMEOUT, outputTokens: NOTE_OUTPUT_TOKENS });
        if (controller.signal.aborted) { await this.platform.sql.batch([this.usage(null, null, "source", result, "cancelled", model)]); break; }
        const rejected = refusedFinish(result.finishReason);
        if (!helperReplyAvailable(result)) {
          failure = rejected ? "AI 服务拒绝了这一节，已整理的部分保留"
            : outputWasTruncated(result.finishReason) ? "这一节的回复写到一半就结束了，已整理的部分保留"
              : "模型没有写出这一节的整理结果，已整理的部分保留";
          await this.platform.sql.batch([this.usage(null, null, "source", result, rejected ? "refused" : "failed", model)]);
          throw new Error(failure);
        }
        let parsed: ReturnType<typeof sourceAnalysisResult>;
        try { parsed = sourceAnalysisResult(result.text, bookShell, chunk, job, true); }
        catch {
          failure = "模型没有返回完整的整理格式，已整理的部分保留，可继续重试";
          await this.platform.sql.batch([this.usage(null, null, "source", result, "no_record", model)]);
          throw new Error(failure);
        }
        await this.platform.sql.batch([
          { sql: "INSERT INTO source_analysis(job_id,book_id,ordinal,section,text) VALUES(?,?,?,?,?)", params: [job.id, outline.id, chunk.ordinal, chunk.section, parsed.text] },
          ...parsed.statements,
          this.usage(null, null, "source", result, "ok", model),
        ]);
        job = { ...job, completed: job.completed + 1 }; await saveJob(this.repo, job); onProgress({ ...job });
      }
      job = { ...job, status: controller.signal.aborted ? "paused" : "done" };
    } catch {
      job = { ...job, status: controller.signal.aborted ? "paused" : "failed", error: controller.signal.aborted ? undefined : failure };
    }
    try { await saveJob(this.repo, job); onProgress({ ...job }); return job; }
    finally { this.sourceRuns.delete(job.id); }
  }

  /**
   * The player's edits are all or nothing: one refused part rejects the whole
   * edit, so the summary never claims what did not happen. The AI's own edits
   * keep what applied and are dropped only when nothing changed.
   */
  private async appendEdit(worldId: string, patch: TurnRecord, summary: string, meta: Record<string, unknown> = {}, expectedHeadId?: string, expected?: { lineId: string; settingsJson: string }): Promise<tree.Cursor | { rejected: string }> {
    const c = await tree.cursor(this.repo, worldId);
    if (expected && c.line.id !== expected.lineId) return { rejected: "故事已变化，请重新整理设定集。" };
    let guardHeadId = expectedHeadId;
    if (expectedHeadId && c.head.id !== expectedHeadId) {
      const path = await this.repo.path(c.head.id);
      if (!headFollowsUpkeep(path, expectedHeadId, c.head.id)) {
        if (expected) return { rejected: "故事已变化，请重新整理设定集。" };
        throw new Error("故事已变化，请重新打开后再保存。");
      }
      guardHeadId = c.head.id;
    }
    const state = await this.repo.getState(c.head.id);
    const world = (await this.repo.getWorld(worldId))!;
    const era = eraContext(world.eraId, state);
    const applied = await this.settleRecord(state, patch, { mode: "do", difficulty: world.settings.difficulty, currency: era.currency, clock: era.clock }, { advanceTime: false });
    const id = newId();
    let hasContinuity = false;
    if (patch.continuity) {
      const checked = await validateContinuity(this.repo, worldId, c.head.id, id, "", summary, applied.state, patch.continuity, meta.by !== "AI");
      hasContinuity = Object.keys(checked.changes).length > 0;
      patch = { ...patch, ...(hasContinuity ? { continuity: checked.changes } : {}) };
      if (!hasContinuity) delete patch.continuity;
      applied.log.push(...checked.issues);
    }
    const rejected = rejection(state, applied.state, meta.by === "AI" ? [] : applied.log);
    if (rejected && !(hasContinuity && JSON.stringify(state) === JSON.stringify(applied.state) && !applied.log.length)) return { rejected };
    return tree.append(this.repo, c, {
      id, kind: "edit", narrative: "", actionText: hasContinuity && JSON.stringify(state) === JSON.stringify(applied.state) ? (meta.by === "AI" ? "AI补记了人物知情与线索" : "你更新了人物知情与线索") : summary,
      ...(hasContinuity ? { directorNote: summary } : {}), record: patch, choices: [],
      state: applied.state, meta: { chips: applied.chips, ...meta },
    }, guardHeadId || hasContinuity ? { headId: guardHeadId ?? c.head.id, requireIdle: true, settingsJson: expected?.settingsJson } : undefined);
  }

  /** A new turn after the current head. */
  play(worldId: string, action: PlayerAction, onEvent: (e: TurnEvent) => void): TurnHandle {
    return this.nativeTurn(worldId, action, "turn", null, onEvent);
  }

  /** 过些日子 (`mode: "skip"`): advances time until the span ends or something requires the player's decision. */
  timeskip(worldId: string, text: string, onEvent: (e: TurnEvent) => void, directorNote?: string | null): TurnHandle {
    return this.play(worldId, { mode: "skip", text, directorNote }, onEvent);
  }

  /**
   * Undoes the head passage or player edit (`R44 F5`), automatically stepping over any
   * trailing AI background upkeep edit nodes (`kind === "edit" && meta.upkeep === true`)
   * so one undo always undoes the actual turn/edit beneath them.
   */
  async undo(worldId: string): Promise<{ cursor: tree.Cursor; undone: StoryNode | null; skippedUpkeep: number }> {
    return this.serial(worldId, async () => {
      let c = await tree.cursor(this.repo, worldId);
      let skippedUpkeep = 0;
      while (c.head.kind === "edit" && c.head.meta.upkeep === true && c.head.parentId) {
        c = await tree.undo(this.repo, c);
        skippedUpkeep++;
      }
      if (!c.head.parentId) return { cursor: c, undone: null, skippedUpkeep };
      const undone = c.head;
      c = await tree.undo(this.repo, c);
      for (const fn of this.listeners) fn(worldId);
      return { cursor: c, undone, skippedUpkeep };
    });
  }

  /**
   * Redoes the next step on the current line (`R44 F5`), automatically advancing through
   * any AI background upkeep edit nodes attached to that turn so upkeep cards are not stranded.
   */
  async redo(worldId: string): Promise<tree.Cursor> {
    return this.serial(worldId, async () => {
      let c = await tree.cursor(this.repo, worldId);
      const before = c.head.id;
      c = await tree.redo(this.repo, c);
      if (c.head.id !== before) {
        while (c.head.lastChildId) {
          const next = await this.repo.getNode(c.head.lastChildId);
          if (!next || next.parentId !== c.head.id || next.worldId !== worldId) break;
          if (next.kind !== "edit" || next.meta.upkeep !== true) break;
          c = await tree.redo(this.repo, c);
        }
        for (const fn of this.listeners) fn(worldId);
      }
      return c;
    });
  }

  /** Switches the active world line cleanly inside the world's serial queue (`R44 F5`). */
  async switchLine(worldId: string, lineId: string): Promise<tree.Cursor> {
    return this.serial(worldId, async () => {
      const c = await tree.switchLine(this.repo, worldId, lineId);
      for (const fn of this.listeners) fn(worldId);
      return c;
    });
  }

  /**
   * 写完这一局 (`R44 D4`): generates a 300–600 char 史书列传 / 卷末结语 epilogue from existing
   * chapter summaries and `lifeSummary`, logs usage under `purpose: "epilogue"`, and saves
   * `WorldEpilogue` on `world.settings.epilogue` without locking further play.
   */
  async concludeWorld(worldId: string): Promise<WorldEpilogue> {
    const inflight = this.concluding.get(worldId);
    if (inflight) return inflight;
    const job = this.concludeWorldOnce(worldId).finally(() => {
      if (this.concluding.get(worldId) === job) this.concluding.delete(worldId);
    });
    this.concluding.set(worldId, job);
    return job;
  }

  private async concludeWorldOnce(worldId: string): Promise<WorldEpilogue> {
    this.requireLlm();
    const world = await this.repo.getWorld(worldId);
    if (!world || world.archived) throw new Error("故事不存在或已归档，请重新打开故事后再写结语。");
    const cursor = await tree.cursor(this.repo, worldId);
    const [state, path, chapters] = await Promise.all([
      this.repo.getState(cursor.head.id),
      this.repo.path(cursor.head.id),
      this.repo.chaptersOnPath(worldId, cursor.head.id),
    ]);
    const messages = epilogueMessages({ world, state, chapters, recentNodes: path });
    const result = await this.call(messages, {
      usage: { worldId, nodeId: cursor.head.id, purpose: "epilogue" },
      timeouts: DEFAULT_TIMEOUTS,
      outputTokens: 4096,
    });
    const ok = helperReplyAvailable(result);
    let parsed: { text: string; seal: string } | null = null;
    if (ok) {
      try {
        parsed = parseEpilogueReply(result.text, "完");
      } catch {
        parsed = null;
      }
    }
    const modelName = result.servedBy ?? this.llm?.model ?? "";
    await this.platform.sql.batch([
      this.usage(worldId, cursor.head.id, "epilogue", result, parsed ? "ok" : "no_record", modelName),
    ]);
    if (!parsed) {
      throw new Error("这次没能写出完整的结语，请稍后再试。");
    }
    const createdAt = new Date().toISOString();
    // The player can leave the sheet, keep playing, switch routes, or withdraw a
    // seal while the helper replies; background `~maintain` appending an `upkeep`
    // edit node on the same route is tolerated and advances `headId` to that edit.
    return await this.serial(worldId, async () => {
      const currentLine = await this.repo.getLine(cursor.line.id);
      let headStillMatches = false;
      if (currentLine && currentLine.worldId === worldId && !currentLine.deletedAt && !currentLine.archived) {
        if (currentLine.nodeId === cursor.head.id) {
          headStillMatches = true;
        } else {
          const livePath = await this.repo.path(currentLine.nodeId);
          const anchorIdx = livePath.findIndex((n) => n.id === cursor.head.id);
          headStillMatches =
            anchorIdx >= 0 &&
            livePath.slice(anchorIdx + 1).every((n) => n.kind === "edit" && Boolean(n.meta?.upkeep));
        }
      }
      if (!headStillMatches || !currentLine) {
        throw new Error("故事或结语已有变化，请按现在的进度重新写结语。");
      }
      const targetHeadId = currentLine.nodeId;
      const epilogue: WorldEpilogue = {
        text: parsed.text,
        seal: parsed.seal || "完",
        headId: targetHeadId,
        lineId: cursor.line.id,
        createdAt,
        model: modelName || null,
        promptVersion: EPILOGUE_PROMPT_VERSION,
      };
      const serialized = JSON.stringify(epilogue);
      await this.platform.sql.batch([{
        sql: `UPDATE worlds SET settings_json=json_set(COALESCE(settings_json,'{}'),'$.epilogue',json(?)), updated_at=?
          WHERE id=? AND archived=0 AND current_line_id=?
            AND json_extract(settings_json,'$.epilogue') IS ?
            AND EXISTS(SELECT 1 FROM lines WHERE id=? AND world_id=? AND node_id=? AND deleted_at IS NULL AND archived=0)`,
        params: [serialized, epilogue.createdAt, worldId, cursor.line.id,
          world.settings.epilogue ? JSON.stringify(world.settings.epilogue) : null,
          cursor.line.id, worldId, targetHeadId],
      }]);
      const saved = (await this.repo.getWorld(worldId))?.settings.epilogue;
      if (JSON.stringify(saved) !== serialized) throw new Error("故事或结语已有变化，请按现在的进度重新写结语。");
      for (const fn of this.listeners) fn(worldId);
      return epilogue;
    });
  }

  /** Withdraws the `完` epilogue seal on `worldId` (`R44 D4`). */
  async clearWorldEpilogue(worldId: string): Promise<void> {
    await this.serial(worldId, async () => {
      const world = await this.repo.getWorld(worldId);
      if (!world) return;
      await this.repo.updateSettings(worldId, { epilogue: null });
      for (const fn of this.listeners) fn(worldId);
    });
  }

  /** Another version of the head turn, optionally with a direction ("写短一点"). */
  regenerate(worldId: string, hint: string | null, onEvent: (e: TurnEvent) => void): TurnHandle {
    return this.nativeTurn(worldId, null, "variant", hint, onEvent);
  }

  /**
   * 连播 (R14): up to `turns` ordinary “继续” turns in a row while the AI plays
   * the protagonist (settings.pilot "ai"), with a short pause between them. It
   * ends early when a step fails, the protagonist dies, the challenge ends or the
   * script's last beat is played. Every step is billed and saved like any turn.
   */
  autoplay(worldId: string, opts: { turns: number }, onEvent: (e: AutoplayEvent) => void): AutoplayHandle {
    let result: { steps: number; reason: AutoplayStop } = { steps: 0, reason: "failed" }, detached = false;
    const handle = this.nativeTurn(worldId, { mode: "continue", text: "" }, "turn", null, (event) => { if (!detached) onEvent(event); }, {
      turns: Math.max(0, Math.floor(opts.turns)),
      onStep(index, total, runId, directorNote) {
        if (!detached) onEvent({ type: "step", index, total, runId, ...(directorNote ? { directorNote } : {}) });
      },
      onFinished(steps, reason) { result = { steps, reason }; if (!detached) onEvent({ type: "finished", ...result }); },
    });
    return { done: handle.done.then(() => result), stop: () => handle.stop(), catchUp: async () => { detached = false; await handle.catchUp(); }, detach: () => { detached = true; handle.detach?.(); } };
  }

  /** Continues an interrupted head turn in place. */
  resumeInterrupted(worldId: string, onEvent: (e: TurnEvent) => void): TurnHandle {
    return this.nativeTurn(worldId, null, "continue", null, onEvent);
  }

  /**
   * The hidden fortune of the turn after `base` (R05-T002): rolled once per parent
   * node and kept there, so regenerating does not reroll it; "换个结果" does.
   */
  private async fortuneFor(base: StoryNode, difficulty: WorldSettings["difficulty"], reroll: boolean): Promise<Fortune> {
    const kept = (await this.repo.getNode(base.id))?.meta.fortune;
    if (isFortune(kept) && !reroll) return kept;
    const fortune = rollFortune(difficulty, this.random);
    await this.repo.mergeMeta(base.id, { fortune });
    return fortune;
  }

  /** Everything a turn prompt needs, read for the turn that follows `base`. */
  private async turnInput(worldId: string, base: StoryNode, action: Pick<TurnPromptInput, "mode" | "text" | "directorNote" | "rewriteHint" | "fortune">, sourceOverride?: SourceBinding | null, prepared?: { settings: WorldSettings; eraId: string; state: WorldState }): Promise<TurnPromptInput> {
    const world = prepared ?? (await this.repo.getWorld(worldId))!;
    const state = prepared?.state ?? await this.repo.getState(base.id);
    const ratio = await this.tokenRatio();
    const { path, pins, chapters } = await this.repo.promptHistory(worldId, base.id);
    const depth = depthOf(world.settings);
    const budgetChars = depthBudget(Math.round((await this.contextBudgetTokens()) / ratio.value), depth);
    const binding = sourceOverride === undefined ? state.source : sourceOverride;
    const openBinding = binding ? { ...binding, through: null } : binding;
    const reference = await referenceContext(this.repo, openBinding, {
      text: action.text, rewriteHint: action.rewriteHint, directorNote: action.directorNote,
      recent: path.slice(-3).map((n) => n.narrative).join("\n"),
      entities: [state.protagonist, ...state.people.slice(-6)].map(({ name, aliases }) => ({ name, aliases })),
      place: state.places.find((p) => p.id === state.placeId)?.name,
    }, Math.floor(budgetChars / 4));
    const lastStoryNode = [...path].reverse().find((n) => n.kind !== "edit");
    const lastRecordPeople = (lastStoryNode?.record as { people?: { name?: string }[] } | null)?.people;
    const activePeople = Array.isArray(lastRecordPeople)
      ? lastRecordPeople.map((p) => (typeof p?.name === "string" ? p.name.trim() : "")).filter(Boolean)
      : [];
    const canonNotes = await notesForTurn(
      this.repo,
      openBinding,
      worldId,
      [path.slice(-3).map((n) => n.narrative).join("\n"), action.text, action.directorNote ?? ""].join("\n"),
      { people: state.people, activePeople },
    ).catch(() => []);
    return {
      reference, canonNotes, continuity: await readContinuity(this.repo, worldId, base.id).catch(() => undefined),
      era: eraContext(world.eraId, state), settings: world.settings, protagonistName: state.protagonist.name,
      state: binding === state.source ? state : { ...state, source: binding },
      history: path.slice(-40), allTurns: path, notes: (base.meta.notes as string[] | undefined) ?? [],
      taboos: state.era.mode === "free" ? [] : (base.meta.taboos as TabooHit[] | undefined) ?? [],
      pins: pins.map((p) => p.text), chapters,
      budgetChars, depth,
      ...action,
    };
  }

  /** Tokens per character for the main model: 1 until the service has reported real usage. */
  private async tokenRatio(): Promise<{ value: number; calibrated: boolean }> {
    const learned = this.llm ? await this.repo.getSetting<number | null>(`tokenRatio:${this.llm.model}`, null) : null;
    return learned ? { value: learned, calibrated: true } : { value: 1, calibrated: false };
  }

  private async calibrateTokenRatio(model: string, promptTokens: number, requestChars: number): Promise<void> {
    if (!model || promptTokens <= 200 || requestChars < 200) return;
    const observed = Math.max(0.45, Math.min(1.5, promptTokens / requestChars));
    const key = `tokenRatio:${model}`;
    const prev = await this.repo.getSetting<number | null>(key, null);
    const next = typeof prev === "number" && Number.isFinite(prev) && prev >= 0.2 && prev <= 3.0
      ? Math.max(0.45, Math.min(1.5, prev * 0.75 + observed * 0.25))
      : observed;
    await this.repo.setSetting(key, Math.round(next * 10_000) / 10_000);
  }

  /**
   * 查一查 (R07-T001): answers a question from this world's records, marking
   * general knowledge as 【仅供参考】. Nothing advances or changes; one auxiliary call.
   */
  /** 查一查: reads the story without holding it (D170); `signal` stops it; `history` carries prior turns in the same sheet (R31-P4). */
  async ask(worldId: string, question: string, onText: (full: string) => void, signal?: AbortSignal, scope?: SourceScope, history?: { q: string; a: string }[]): Promise<string> {
    this.requireExecution();
    const world = await this.repo.generationStart(worldId);
    const { head, state } = world;
    const { path, pins, chapters } = await this.repo.promptHistory(worldId, head.id);
    const prior = (history ?? []).filter((turn) => turn.q.trim() && turn.a.trim()).slice(-6);
    const baseQuestion = prior.length ? prior[0].q : question;
    const queryText = prior.length && question.trim().length < 16 ? `${prior[prior.length - 1].q}\n${question}` : question;
    const askInput = {
      question: baseQuestion, recallQuery: queryText, state, era: eraContext(world.eraId, state), settings: world.settings,
      chapters, history: path, pins: pins.map((p) => p.text),
    };
    const followUps: ChatMessage[] = [];
    if (prior.length) {
      for (let i = 0; i < prior.length; i++) {
        followUps.push({ role: "assistant", content: prior[i].a.slice(0, 2000) });
        followUps.push({ role: "user", content: i + 1 < prior.length ? prior[i + 1].q : `【追问】${question.trim()}` });
      }
    }
    const followUpChars = followUps.reduce((n, m) => n + m.content.length, 0);
    const askBudget = Math.round((await this.contextBudgetTokens()) / (await this.tokenRatio()).value);
    const askQuery = { text: queryText, entities: [state.protagonist, ...state.people].map(({ name, aliases }) => ({ name, aliases })) };
    const openSource = state.source ? { ...state.source, through: null } : state.source;
    // 资料范围 (D184): only the chosen notes (no lookups in the book) or chapters; auto searches full book + relevant notes.
    const scoped = isChosen(scope) ? await scopedMaterial(this.repo, openSource, scope, askQuery, Math.floor(askBudget / 4), { worldId }) : null;
    let reference = scoped ? scoped.reference : await referenceContext(this.repo, openSource, askQuery, Math.floor(askBudget / 4), undefined, { ignorePosition: true });
    const autoNotes = scoped ? [] : await notesForTurn(this.repo, openSource, worldId, queryText, { allChapters: true, people: state.people }).catch(() => []);
    // The chosen (or auto-matched) notes go in after history fitting, counted in the budget.
    const chosenNotes = scoped?.notes.length
      ? canonNotesBlock(scoped.notes, Math.floor(askBudget / 4))
      : autoNotes.length ? canonNotesBlock(autoNotes, Math.min(2400, Math.floor(askBudget / 5))) : "";
    let messages = askMessages(askInput);
    const messageChars = () => messages.reduce((n, m) => n + m.content.length, 0) + followUpChars + chosenNotes.length;
    const askRefOpts = { ignorePosition: true } as const;
    // Reserve room for native read-tool schemas and wire JSON framing so follow-up asks fit cleanly (R43 A2).
    const nativeToolOverhead = scoped?.meta.mode === "notes" ? 800 : 5600;
    const fitBudget = Math.max(
      Math.min(askBudget, 2400),
      askBudget - Math.min(nativeToolOverhead, Math.floor(askBudget * 0.35)),
    );
    while (askInput.history.length > 1 && messageChars() + referenceBlock(reference, Infinity, askRefOpts).length + 60 > fitBudget) {
      // Keep the opening (`history[0]`) intact when trimming middle turns so initial debts/identities survive.
      if (askInput.history[0]?.kind === "opening") {
        const rest = askInput.history.slice(1);
        askInput.history = rest.length <= 1 ? [askInput.history[0]] : [askInput.history[0], ...rest.slice(Math.max(1, Math.floor(rest.length / 2)))];
      } else {
        askInput.history = askInput.history.slice(Math.max(1, Math.floor(askInput.history.length / 2)));
      }
      messages = askMessages(askInput);
    }
    if (messageChars() + referenceBlock(reference, Infinity, askRefOpts).length + 60 > fitBudget) messages = compactChatMessages(messages) ?? messages;
    reference = fitReference(reference, Math.max(0, Math.min(Math.floor(askBudget / 4), fitBudget - messageChars() - referenceInstructionsBlock(reference, askRefOpts).length - 60)));
    if (followUps.length) messages = [...messages, ...followUps];
    const appendReference = (suffix: string) => {
      const last = messages[messages.length - 1];
      last.content += suffix;
      if (last.compactContent !== undefined) last.compactContent += suffix;
    };
    const lookupHint = scoped?.meta.mode === "notes"
      ? "\n这次只依据上面你选的札记回答，札记里没有的写明资料不足，不得用记忆冒充。"
      : state.source
        ? "\n可以调用只读工具查阅本局旧事或绑定原著的原文再回答，不得用记忆冒充查证。"
        : "\n可以调用只读工具查阅本局旧事、人物、设定和知情线索再回答，资料不足就直说。";
    appendReference(chosenNotes + referenceBlock(reference, Infinity, askRefOpts) + (scoped?.meta.mode === "chapters" ? scopeNote(scoped.meta) : "") + lookupHint);
    const plan: RunPlan = {
      id: newId(), worldId, lineId: world.lineId, headId: head.id, baseId: head.id, kind: "ask",
      model: { ...this.requireLlm(), model: this.auxModelName() }, ...this.fallbackFor(true), messages, extractMessages: [], state, settings: world.settings,
      options: {}, action: { mode: "continue", text: question }, reference,
      meta: { ...world.guard, ...(openSource ? { readingSource: openSource } : {}), budgetChars: askBudget, ...(scoped ? { sourceScope: scoped.meta } : {}) },
    };
    if (signal?.aborted) throw new DOMException("已停止", "AbortError");
    const handle = startRun(this.platform, plan, (event) => { if (event.type === "text" && typeof event.full === "string" && event.full.trim()) onText(event.full); });
    const stop = () => handle.cancel();
    signal?.addEventListener("abort", stop, { once: true });
    const snapshot = await handle.done.finally(() => signal?.removeEventListener("abort", stop));
    if (snapshot.status === "cancelled") throw new DOMException("已停止", "AbortError");
    if (snapshot.status !== "previewed") throw new Error(snapshot.error ?? "这次查阅未完成");
    const result = snapshot.result as { text?: string };
    return result.text ?? "资料不足，暂时无法确定。";
  }

  /** The next turn's request, layer by layer, for the developer context viewer (R04-T004). */
  async previewContext(worldId: string, action: { mode: ActionMode; text: string } = { mode: "do", text: "（下一回合的行动）" }): Promise<ContextPreview> {
    const head = (await tree.cursor(this.repo, worldId)).head;
    const ratio = await this.tokenRatio();
    const input = await this.turnInput(worldId, head, action);
    const { messages, layers, chars, budgetChars } = this.platform.execution?.context ? await this.platform.execution.context(asJson({ ...input, allTurns: undefined, ...nativeHistory(input), template: writingContextTemplate(input) })) as unknown as ReturnType<typeof buildTurnContext> : buildTurnContext(input);
    return { messages, layers, chars, budgetChars, ratio: ratio.value, calibrated: ratio.calibrated };
  }

  /** The turns on the path to `head` after the last chapter, with the chapters and the number of the first turn. */
  private async unsummarized(worldId: string, head: StoryNode): Promise<{ chapters: Chapter[]; turns: StoryNode[]; firstTurn: number }> {
    const chapters = await this.repo.chaptersOnPath(worldId, head.id);
    const path = await this.repo.path(head.id);
    return this.pendingChapter(path, chapters);
  }

  private pendingChapter(path: StoryNode[], chapters: Chapter[]): { chapters: Chapter[]; turns: StoryNode[]; firstTurn: number } {
    const last = chapters.at(-1);
    const from = last ? path.findIndex((n) => n.id === last.lastNodeId) + 1 : 0;
    return {
      chapters,
      turns: path.slice(from).filter((n) => n.kind === "turn" && n.status !== "interrupted"),
      firstTurn: path.slice(0, from).filter((n) => n.kind === "turn").length + 1,
    };
  }

  /** Up to two newest out-of-date chapters on the path the AI may summarize again (D183); one the player wrote stays theirs. */
  private chapterRefresh(path: StoryNode[], chapters: Chapter[], premise: string, protagonist: string, mode?: "history" | "free") {
    const out: { id: string; firstNodeId: string; lastNodeId: string; messages: ChatMessage[]; textGuard: ReturnType<typeof maintenanceText> }[] = [];
    for (let i = chapters.length - 1; i >= 0 && out.length < 2; i--) {
      const c = chapters[i];
      if (!c.stale || c.edited) continue;
      const from = path.findIndex((n) => n.id === c.firstNodeId), to = path.findIndex((n) => n.id === c.lastNodeId);
      if (from < 0 || to < from) continue;
      const turns = path.slice(from, to + 1).filter((n) => n.kind === "turn" && n.status !== "interrupted");
      if (!turns.length) continue;
      const firstTurn = path.slice(0, from).filter((n) => n.kind === "turn").length + 1;
      out.push({ id: c.id, firstNodeId: c.firstNodeId, lastNodeId: c.lastNodeId, textGuard: maintenanceText(turns), messages: chapterMessages({ mode, premise, protagonist, previous: chapters.slice(0, i), turns, firstTurn }) });
    }
    return out;
  }

  /** One summary call; null when it failed or came back without a summary. */
  private async summarize(worldId: string, nodeId: string, input: Parameters<typeof chapterMessages>[0]): Promise<Pick<Chapter, "title" | "gist" | "summary"> | null> {
    let result: ChatResult | null = null;
    try {
      const mode = input.mode ?? (await this.repo.getState(nodeId)).era.mode;
      const messages = chapterMessages({ ...input, mode });
      result = await this.call(messages, { usage: { worldId, nodeId, purpose: "chapter" }, aux: true, timeouts: CODEX_TIMEOUT });
    } catch { /* play goes on without it */ }
    const parsed = result && helperReplyAvailable(result) && completeJson(result.text) ? parseChapter(result.text) : null;
    if (result) await this.platform.sql.batch([this.usage(worldId, nodeId, "chapter", result, parsed ? "ok" : "no_record", this.auxModelName())]);
    return parsed;
  }

  /**
   * Summarizes the turns since the last chapter on the current path (or up to
   * `head`) as a new chapter. Null when there is nothing to summarize, another
   * summary of this world is running, or the call failed.
   */
  async writeChapter(worldId: string, head?: StoryNode): Promise<Chapter | null> {
    if (this.chaptering.has(worldId) || !this.llm) return null;
    this.chaptering.add(worldId);
    try {
      const world = await this.repo.getWorld(worldId);
      if (!world || world.archived) return null;
      const at = head ?? (await tree.cursor(this.repo, worldId)).head;
      const { chapters, turns, firstTurn } = await this.unsummarized(worldId, at);
      if (!turns.length) return null;
      const sourceNodes = turns.map((n) => ({ id: n.id, narrative: n.narrative }));
      const state = await this.repo.getState(at.id);
      const protagonist = state.protagonist.name;
      const parsed = await this.summarize(worldId, at.id, { mode: state.era.mode, premise: world.settings.premise, protagonist, previous: chapters, turns, firstTurn });
      if (!parsed) return null;
      const liveWorld = await this.repo.getWorld(worldId);
      if (!liveWorld || liveWorld.archived) return null;
      const liveCursor = await tree.cursor(this.repo, worldId).catch(() => null);
      const checkHeadId = head ? head.id : liveCursor?.head.id;
      if (!checkHeadId) return null;
      const chapter = await this.repo.addChapterGuarded(
        {
          worldId,
          firstNodeId: sourceNodes[0].id,
          lastNodeId: sourceNodes[sourceNodes.length - 1].id,
          ...parsed,
          model: this.llm.auxModel || this.llm.model,
          promptVersion: state.era.mode === "free" ? CHAPTER_FREE_PROMPT_VERSION : CHAPTER_PROMPT_VERSION,
        },
        { headId: checkHeadId, sourceNodes },
      );
      if (!chapter) return null;
      for (const fn of this.listeners) fn(worldId);
      return chapter;
    } finally {
      this.chaptering.delete(worldId);
    }
  }

  /** Summarizes an existing chapter again from its turns; the player's edits are replaced unless edited/rewritten concurrently. */
  async rewriteChapter(worldId: string, chapterId: string): Promise<Chapter | null> {
    if (!this.llm) return null;
    const world = await this.repo.getWorld(worldId);
    if (!world || world.archived) return null;
    const chapters = await this.repo.chaptersOnPath(worldId, (await tree.cursor(this.repo, worldId)).head.id);
    const index = chapters.findIndex((c) => c.id === chapterId);
    if (index < 0) return null;
    const chapter = chapters[index];
    const path = await this.repo.path(chapter.lastNodeId);
    const from = path.findIndex((n) => n.id === chapter.firstNodeId);
    if (from < 0) return null;
    const turns = path.slice(from).filter((n) => n.kind === "turn" && n.status !== "interrupted");
    if (!turns.length) return null;
    const sourceNodes = turns.map((n) => ({ id: n.id, narrative: n.narrative }));
    const state = await this.repo.getState(chapter.lastNodeId);
    const protagonist = state.protagonist.name;
    const parsed = await this.summarize(worldId, chapter.lastNodeId, {
      mode: state.era.mode, premise: world.settings.premise, protagonist, previous: chapters.slice(0, index), turns,
      firstTurn: path.slice(0, from).filter((n) => n.kind === "turn").length + 1,
    });
    if (!parsed) return null;
    const fields = { ...parsed, model: this.llm.auxModel || this.llm.model, promptVersion: state.era.mode === "free" ? CHAPTER_FREE_PROMPT_VERSION : CHAPTER_PROMPT_VERSION, edited: false };
    if (!await this.repo.updateChapter(chapter.id, fields, chapter, sourceNodes)) return null;
    const { stale: _stale, ...cleanChapter } = chapter;
    return { ...cleanChapter, ...fields };
  }

  /** Reattaches native runs after a restart and discards legacy TS pending data. */
  async recoverPending(): Promise<void> {
    if (this.platform.execution) {
      for (const run of await this.platform.execution.list()) {
        // Only a run still being written is followed. One whose process ended is
        // marked interrupted by the engine and waits for the player: continuing
        // costs requests, and a silent resume held the story so the player's own
        // 继续 was refused (R30).
        if (run.status !== "running") continue;
        const [stored] = await this.platform.sql.query("SELECT plan_json FROM execution_runs WHERE id=?", [run.id]);
        const plan = stored ? JSON.parse(String(stored.plan_json)) as { kind?: string } : null;
        // Only ordinary runs belong to this executor.
        if (!plan?.kind || !["turn", "variant", "continue", "opening", "correction", "ask", "autoplay"].includes(plan.kind)) continue;
        const handle = this.followExecution(run.id, () => {}, false);
        this.inBackground(handle.done);
      }
    }
    const pending = await this.repo.getSetting<unknown>("pending", null);
    await this.platform.sql.batch([{ sql: "DELETE FROM settings WHERE key=?", params: ["pending"] }]);
    if (pending !== null) {
      console.warn("已清除旧版 TS 回合待恢复数据，不再尝试恢复");
    }
  }
}
