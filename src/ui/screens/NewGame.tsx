// Starting a story like an author (D117): write your own premise and
// protagonist, let the AI or yourself write the first scene. Templates are
// inspiration that fill the fields; everything stays editable.
import { useEffect, useMemo, useRef, useState } from "react";
import { TEMPLATES, pickRandom, type Arrival, type OpeningTemplate } from "../../content/templates";
import { FREE_TEMPLATES } from "../../content/freeTemplates";
import { GENRE_PACKS, type GenrePack } from "../../content/genrePacks";
import { GenreOpeningPreview } from "../components/BuiltinContent";
import { fillGenreOpening, type GenreOpeningFields } from "./genreOpening";
import { NarrativePresets } from "../components/NarrativePresets";
import type { ChallengeCard } from "../../content/challenges";
import { ERAS } from "../../content/eras";
import type { SavedExecution, TurnEvent } from "../../engine/game";
import { FORTUNE_MODES } from "../../engine/fortune";
import { explainFailure } from "../../engine/llm/providers";
import type { Failure } from "../../platform";
import { FailureSheet } from "../components/FailureSheet";
import { CarryNotes } from "./CarryNotes";
import { SourceScopeRow } from "../components/SourceScope";
import { AUTO_SCOPE, isChosen, type SourceScope } from "../../engine/sources/scope";
import type { Intensity, Perspective, WorldSettings } from "../../engine/types";
import { newId } from "../../engine/db/repo";
import { useApp, useBack } from "../app/context";
import { MenuSheet, Sheet } from "../components/Sheet";
import { StoryText } from "../components/StoryText";
import { useLongPress } from "../components/useLongPress";
import { loadPlayDefaults, type PlayDefaults } from "../app/playDefaults";
import {
  ARRIVALS, EMPTY, MAX_BEATS, ORIGINS, OPENING_TEXT_LIMIT, draftFortune, filledBeats, fromChallenge, fromTemplate, normalizeOpeningDraft, parseShare, shareText, toNewWorld,
  type Draft, type PlayStyle,
} from "./openingDraft";
import { Icon } from "../components/Icon";
import { EmptyVignette } from "../components/ChineseArt";
import { useNotificationGate } from "./play/useNotificationGate";
import { ChallengeSetup, PlayStyles, ScriptOutline } from "../components/ModeSetup";
import { SourceLibrary, SourceSetup, SourceSummary } from "../components/Sources";
import { newBinding, type SourceBinding } from "../../engine/sources/types";
import { bookExists } from "../../engine/sources/library";

/** Scrubs illegal file-name characters, control codes, trailing dots/spaces and Windows device names before constructing `开局-<title>.txt`. */
export function sanitizeOpeningExportTitle(raw: string, fallback = "未命名"): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/[\\/:*?"<>|]+/g, "·")
    .replace(/\s*·\s*/g, "·")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.·\s]+|[.·\s]+$/g, "")
    .slice(0, 80)
    .replace(/[.·\s]+$/g, "");
  if (!cleaned) return fallback;
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(cleaned)) {
    return `_${cleaned}`;
  }
  return cleaned;
}

/** "唐 · 天宝七载" → "唐" */
const dynastyOf = (t: OpeningTemplate) => t.era.split(" · ")[0];
/** Filter chips: dynasties with at least three templates, the rest under 其他. */
const GROUPS = (() => {
  const counts = new Map<string, number>();
  for (const t of TEMPLATES) counts.set(dynastyOf(t), (counts.get(dynastyOf(t)) ?? 0) + 1);
  return [...counts].filter(([, n]) => n >= 3).map(([d]) => d);
})();

const TIPS = [
  "故事设定会一直交给 AI，它写每一段都会参考。",
  "游戏中可以用“写”模式亲手写一段剧情，AI 会顺着往下写。",
  "长按任意一段可以改写，或回到那里另走一条路。",
  "⋯ 里的“故事设定与要点”随时能改，从下一段起生效。",
  "想歇一歇，可以在本局设置里把主角交给 AI，坐看故事发展。",
];
/** “写一个作品里的世界” starts the premise with the three things worth saying. */
const WORK_PREMISE = "作品：\n故事从哪里开始：\n我想改变的：";

interface UserTemplate { id: string; name: string; draft: Draft }
/** The saved draft keeps the one-line idea too (AUDIT_V4_FUNCTION D6). */
type SavedDraft = Draft & { idea?: string };
const NAME_MAX = 12;
const ageProblem = (age: string, free = false) => age && (!Number.isSafeInteger(Number(age)) || Number(age) < 1 || Number(age) > (free ? 999999 : 120)) ? (free ? "年龄填正整数，也可以留空" : "年龄要在 1～120 岁之间") : null;

/** One of 我的开局: tap to use it, long press or ⋯ to rename or delete it (AUDIT_V4_FUNCTION D5). */
function MyTemplateCard({ t, onUse, onMenu }: { t: UserTemplate; onUse: () => void; onMenu: () => void }) {
  const press = useLongPress(onMenu, onUse);
  return (
    <div className="my-template">
      <button className="template-card" {...press} aria-label={`我的开局：${t.name}`}>
        <b>{t.name}</b><small>我的开局</small>{t.draft.premise && <span className="hook">{t.draft.premise}</span>}
      </button>
      <button className="icon-btn my-template-menu" aria-label={`“${t.name}”的更多操作`} onClick={onMenu}><Icon name="more" size={20} /></button>
    </div>
  );
}

export type ResumedOpeningView =
  | {
      mode: "follow";
      runId: string;
      phase: "writing" | "organizing";
      text: string;
      proseSaved: boolean;
    }
  | {
      mode: "settled";
      error: string;
      failedRun: { id: string; revision: number; proseSaved?: boolean; partialText?: string };
      failure: { failure?: Failure; detail?: string } | null;
    };

export function resolveResumedOpeningState(
  saved: Pick<SavedExecution, "id" | "status" | "error"> &
    Partial<Pick<SavedExecution, "reason" | "failure" | "proseSaved" | "partialText">>,
  currentRevision: number,
): ResumedOpeningView {
  if (["running", "committing"].includes(saved.status)) {
    const proseSaved = !!saved.proseSaved || saved.status === "committing";
    return {
      mode: "follow",
      runId: saved.id,
      phase: proseSaved ? "organizing" : "writing",
      text: saved.partialText ?? "",
      proseSaved,
    };
  }
  return {
    mode: "settled",
    error: explainFailure(saved.reason ?? "interrupted", saved.failure?.status),
    failedRun: {
      id: saved.id,
      revision: currentRevision,
      proseSaved: saved.proseSaved,
      partialText: saved.partialText,
    },
    failure:
      saved.reason === "cancelled"
        ? null
        : { failure: saved.failure ?? undefined, detail: saved.error ?? undefined },
  };
}

export default function NewGame({ resumeRunId, resumeSeq = 0 }: { resumeRunId?: string; resumeSeq?: number } = {}) {
  const { game, push, replace, pop, toast, ask, askName } = useApp();
  const notifications = useNotificationGate(game, toast);
  const [draft, setDraftState] = useState<Draft>(EMPTY);
  const free = draft.settings.mode === "free";
  const templates = free ? FREE_TEMPLATES : TEMPLATES;
  const [mine, setMine] = useState<UserTemplate[]>([]);
  const [idea, setIdeaState] = useState("");
  const ideaRef = useRef("");
  const draftRef = useRef<Draft>(EMPTY);
  const [templateMenu, setTemplateMenu] = useState<UserTemplate | null>(null);
  const [allTemplates, setAllTemplates] = useState(false);
  const [group, setGroup] = useState("全部");
  const [genre, setGenre] = useState<{ pack: GenrePack; revision: number } | null>(null);
  const [sheet, setSheet] = useState<"menu" | "import" | "ideas" | "mine" | null>(null);
  const [mineFilter, setMineFilter] = useState("全部");
  const [sourceLibrary, setSourceLibrary] = useState(false);
  const revision = useRef(0);
  const [pasted, setPasted] = useState("");
  const [assisting, setAssisting] = useState(false);
  const assistTicket = useRef(0);
  /** “AI 帮我拟大纲 / 出题” in flight. */
  const [drafting, setDrafting] = useState<"script" | "challenge" | null>(null);
  /** 资料范围 (D184) for this opening only; not kept in the draft or 我的开局. */
  const [openingScope, setOpeningScope] = useState<SourceScope>(AUTO_SCOPE);
  const openingSourceKey = draft.source ? `${draft.source.bookId}:${draft.source.through ?? ""}` : "";
  useEffect(() => { setOpeningScope(AUTO_SCOPE); }, [openingSourceKey]);
  const draftTicket = useRef(0);
  const beatBox = useRef<HTMLTextAreaElement>(null);
  /** The part 开始 last pointed at: a mode's empty field is marked only after that, not as soon as the card is picked. */
  const [pointed, setPointed] = useState<string | null>(null);
  const goalBox = useRef<HTMLTextAreaElement>(null);
  const [phase, setPhase] = useState<"form" | "loading" | "thinking" | "writing" | "organizing">("form");
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  /** Folded parts of the setup; a part opens when tapped or when something is missing there. */
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [sourceOpen, setSourceOpen] = useState(false);
  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const lastPlay = useRef(draft.play);
  useEffect(() => {
    if (draft.play !== lastPlay.current && draft.play !== "plain") setOpen((o) => ({ ...o, play: true }));
    lastPlay.current = draft.play;
  }, [draft.play]);
  useEffect(() => {
    if (draft.fanfic) setSourceOpen(true);
  }, [draft.fanfic]);
  const nameBox = useRef<HTMLInputElement>(null);
  const ageBox = useRef<HTMLInputElement>(null);
  const identityBox = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** The opening's failure record, behind 查看原因 (R30). */
  const [failure, setFailure] = useState<{ failure?: Failure; failures?: Failure[]; detail?: string } | null>(null);
  const [failedRun, setFailedRun] = useState<{ id: string; revision: number; proseSaved?: boolean; partialText?: string } | null>(null);
  const [why, setWhy] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirtyDraftSaveRef = useRef(false);
  useEffect(() => () => {
    if (saveTimer.current !== undefined) {
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
      if (phaseRef.current === "form" && dirtyDraftSaveRef.current) {
        dirtyDraftSaveRef.current = false;
        void game.repo.setSetting("newgameDraft", { ...draftRef.current, idea: ideaRef.current } satisfies SavedDraft);
      }
    }
  }, [game.repo]);
  const tip = useMemo(() => pickRandom(TIPS), []);
  /** 设置 → 游玩默认: what a fresh draft (and 清空重填) starts from. */
  const [defaults, setDefaults] = useState<PlayDefaults | null>(null);
  const fresh = (d: PlayDefaults | null = defaults): Draft => d
    ? { ...EMPTY, settings: { ...EMPTY.settings, perspective: d.perspective, style: d.style, length: d.length, choiceCount: d.choiceCount, intensity: d.intensity, rules: d.rules } }
    : EMPTY;

  const resumeRunIdRef = useRef(resumeRunId);
  resumeRunIdRef.current = resumeRunId;
  const followingRunIdRef = useRef<string | null>(null);

  // The draft survives leaving the screen.
  useEffect(() => {
    // A mount that is already gone (React's development double mount) leaves the work to the next one,
    // so 再挑战一次 starts one world, not two.
    let live = true;
    void (async () => {
      const stored = await game.repo.getSetting<SavedDraft | null>("newgameDraft", null);
      if (!live) return;
      const { idea: savedIdea, ...saved } = stored ?? ({} as SavedDraft);
      if (savedIdea && !ideaRef.current) { ideaRef.current = savedIdea; setIdeaState(savedIdea); }
      const d = await loadPlayDefaults(game.repo);
      setDefaults(d);
      const base = fresh(d);
      const restored = stored ? normalizeOpeningDraft({ ...base, ...saved, settings: { ...base.settings, ...saved.settings } }) : base;
      const pendingSource = await game.repo.getSetting<SourceBinding | null>("source:pending", null);
      if (pendingSource) { restored.source = pendingSource; restored.fanfic = pendingSource.fanfic; if (pendingSource.fanfic) { restored.settings.mode = "free"; restored.settings.clockStyle = "elapsed"; } await game.repo.setSetting("source:pending", null); setSheet(null); }
      if (revision.current === 0) {
        draftRef.current = restored;
        setDraftState(restored);
      }
      if (stored && (saved.name || saved.premise || saved.identity || saved.source || saved.fanfic)) setSheet(null);
      // 再挑战一次: the same opening starts at once, as a game's retry does.
      const autostart = await game.repo.getSetting<boolean>("newgameAutostart", false);
      if (!live) return;
      if (autostart) await game.repo.setSetting("newgameAutostart", false);
      const rows = await game.platform.sql.query("SELECT id, name, json FROM templates WHERE kind = 'opening' ORDER BY created_at DESC");
      setMine(rows.map((r) => {
        const saved = JSON.parse(r.json as string) as Draft;
        return { id: r.id as string, name: r.name as string, draft: normalizeOpeningDraft(saved as unknown as Record<string, unknown>) };
      }));
      if (!resumeRunIdRef.current && autostart && stored && saved.name && saved.identity) void start(restored, d);
    })();
    return () => { live = false; };
  }, []);

  // Responds both on initial mount and when a launch notification arrives while already on NewGame,
  // without remounting or discarding unsaved form edits (R43 D8).
  useEffect(() => {
    if (!resumeRunId) return;
    if (phaseRef.current !== "form") return;
    let live = true;
    void (async () => {
      const saved = await game.unfinishedOpening(resumeRunId).catch(() => null);
      if (!live || !saved || phaseRef.current !== "form") return;
      setSheet(null);
      setTemplateMenu(null);
      setGenre(null);
      setSourceLibrary(false);
      setWhy(false);
      window.scrollTo?.(0, 0);
      const resolved = resolveResumedOpeningState(saved, revision.current);
      if (resolved.mode === "follow") {
        let streamed = resolved.text;
        let reachedOrg = resolved.proseSaved;
        followingRunIdRef.current = resolved.runId;
        setError(null);
        setFailure(null);
        setFailedRun(null);
        setPhase(resolved.phase);
        setText(streamed);
        const h = game.followExecution(resolved.runId, (e) => {
          if (!alive.current || followingRunIdRef.current !== resolved.runId) return;
          if (e.type === "thinking") setPhase("thinking");
          else if (e.type === "text") { streamed = e.full; setPhase("writing"); setText(e.full); }
          else if (e.type === "organizing") { reachedOrg = true; setPhase("organizing"); }
          else if (e.type === "done") {
            followingRunIdRef.current = null;
            replace({ name: "play", worldId: e.cursor.worldId });
          } else if (e.type === "failed") {
            followingRunIdRef.current = null;
            setPhase("form");
            setError(explainFailure(e.reason, e.status));
            setFailedRun(
              e.runId
                ? {
                    id: e.runId,
                    revision: revision.current,
                    proseSaved: reachedOrg,
                    partialText: streamed.trim() || saved.partialText,
                  }
                : null,
            );
            setFailure(e.reason === "cancelled" ? null : { failure: e.failure, failures: e.failures, detail: e.detail });
          }
        });
        void h.done;
        return;
      }
      setError(resolved.error);
      setFailedRun(resolved.failedRun);
      setFailure(resolved.failure);
    })();
    return () => { live = false; };
  }, [game, replace, resumeRunId, resumeSeq]);
  const persist = () => {
    dirtyDraftSaveRef.current = true;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = undefined;
      dirtyDraftSaveRef.current = false;
      void game.repo.setSetting("newgameDraft", { ...draftRef.current, idea: ideaRef.current } satisfies SavedDraft);
    }, 500);
  };
  const setDraft = (next: Draft | ((d: Draft) => Draft)) => {
    setDraftState((current) => {
      const value = typeof next === "function" ? next(current) : next;
      revision.current++;
      draftRef.current = value;
      persist();
      return value;
    });
  };
  const setIdea = (value: string) => {
    ideaRef.current = value;
    setIdeaState(value);
    persist();
  };
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => {
    const next = { ...d, [key]: value };
    // A Tang template's calendar must not survive a premise rewritten to Song (AUDIT_V4_FUNCTION D2).
    if (key === "premise" && d.eraId) {
      const pack = ERAS.find((e) => e.id === d.eraId);
      const words = pack ? [pack.title.split(" · ")[0], ...pack.title.split(/[ ·]+/)].filter((w) => w.length >= 1) : [];
      if (pack && String(value).trim().length >= 6 && !words.some((w) => String(value).includes(w))) { next.eraId = null; next.organize = true; }
    }
    return next;
  });
  const setS = <K extends keyof Draft["settings"]>(key: K, value: Draft["settings"][K]) => setDraft((d) => ({ ...d, settings: { ...d.settings, [key]: value } }));
  const switchMode = (choice: "history" | "free" | "fanfic") => {
    const mode = choice === "fanfic" ? "free" : choice;
    setOpeningScope(AUTO_SCOPE);
    setDraft((d) => ({ ...d, fanfic: choice === "fanfic", source: d.source ? { ...d.source, fanfic: choice === "fanfic" } : null, templateId: null, eraId: null, settings: { ...d.settings, mode, clockStyle: mode === "free" ? "elapsed" : "era" } }));
    if (choice === "fanfic") {
      setSourceOpen(true);
      setSheet(null);
    }
    setGroup("全部");
    setAllTemplates(false);
  };
  /** 清空重填: the words go, how the story is played and written stays; 撤销 brings them back. */
  const clearForm = () => {
    const before = draft;
    const beforeIdea = idea;
    setOpeningScope(AUTO_SCOPE);
    setDraft({ ...fresh(), fanfic: draft.fanfic, source: draft.source, settings: draft.settings, play: draft.play, aiPilot: draft.aiPilot, fortune: draft.fortune });
    setIdea("");
    setError(null); setFailure(null);
    toast("已清空", { label: "撤销", run: () => { setDraft(before); setIdea(beforeIdea); } });
  };
  const filled = !!(idea.trim() || draft.premise.trim() || draft.name.trim() || draft.identity.trim() || draft.hint.trim() || draft.openingText.trim());
  const blank = () => ({ ...fresh(), fanfic: draft.fanfic, source: draft.source, settings: { ...fresh().settings, mode: draft.settings.mode, clockStyle: free ? "elapsed" as const : "era" as const }, ...(free ? { origin: "", arrival: "不穿越" as const } : {}) });

  // While the opening is written, back leaves the page; the opening keeps writing and shows up on the shelf (D160).
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; followingRunIdRef.current = null; }; }, []);
  const leaveWhileWriting = () => { toast("开场在后台继续写，写好后会出现在书架上"); pop(); };
  useBack(() => { leaveWhileWriting(); return true; }, phase !== "form");
  useEffect(() => () => { assistTicket.current++; draftTicket.current++; }, []);

  const useTemplate = (t: OpeningTemplate) => {
    setDraft((d) => fromTemplate(t, d));
    setError(null); setFailure(null);
    setSheet(null);
    window.scrollTo?.(0, 0);
  };

  const useGenre = (value: GenreOpeningFields) => {
    if (!genre || genre.revision !== revision.current) { toast("开局已变化，请重新打开灵感"); return; }
    const before = draftRef.current;
    let after: Draft;
    try { after = fillGenreOpening(before, value); }
    catch (error) { toast(error instanceof Error ? error.message : String(error)); return; }
    setDraft(after); setGenre(null); setSheet(null);
    toast("已填入所选内容，可以继续修改", { label: "撤回", run: () => {
      if (draftRef.current !== after) { toast("开局已继续修改，未覆盖后来的内容"); return; }
      setDraft(before);
    } });
  };

  /** What the AI helpers are told the player has filled in so far. */
  const setupSoFar = (d: Draft) => ({
    mode: d.settings.mode === "free" ? "free" as const : "history" as const,
    title: d.titlePolicy === "auto" ? "" : d.title, premise: d.premise, name: d.name, gender: d.lockedGender ?? (d.name ? d.gender : ""),
    age: d.age ? Number(d.age) : null, identity: d.identity, arrival: d.arrival, origin: d.origin,
    hint: d.hint, essentials: d.settings.essentials, source: d.source, fanfic: !!d.fanfic, rules: d.settings.rules,
  });

  const toastConnectAi = () => toast("先连接 AI 服务", { label: "去连接", run: () => push({ name: "setup" }) });

  const assist = async () => {
    if (!game.llm) { toastConnectAi(); return; }
    if (assisting) return;
    const ticket = ++assistTicket.current;
    const sourceMode = JSON.stringify([draftRef.current.settings.mode, draftRef.current.fanfic, draftRef.current.source]);
    const sourceIdea = ideaRef.current;
    const before = draftRef.current;
    if (draftRef.current.fanfic && !draftRef.current.source) { setSourceLibrary(true); return; }
    setAssisting(true);
    const result = await game.assist(free ? `自由世界，按玩家的设定创作，不套用真实历史。${idea}` : idea, setupSoFar(draftRef.current));
    if (ticket !== assistTicket.current) return;
    setAssisting(false);
    // Only a changed idea or world kind makes the result stale; fields typed meanwhile are kept below.
    if (sourceIdea !== ideaRef.current || sourceMode !== JSON.stringify([draftRef.current.settings.mode, draftRef.current.fanfic, draftRef.current.source])) {
      toast("想法改过了，这次的补全没有用上，可以再点一次。");
      return;
    }
    if (!result) { toast("没能生成，再试一次？"); return; }
    setSheet(null);
    const fill = (mineValue: string, theirs: unknown) => (mineValue.trim() ? mineValue : typeof theirs === "string" ? theirs : mineValue);
    setDraft((d) => {
      const gender = d.lockedGender ?? (d.gender !== before.gender ? d.gender : result.gender === "女" ? "女" : result.gender === "男" ? "男" : d.gender);
      return {
        ...d,
        title: d.title,
        premise: fill(d.premise, result.premise),
        name: fill(d.name, result.name),
        gender,
        lockedGender: d.lockedGender ?? (result.gender === "女" || result.gender === "男" ? gender : null),
        age: d.age || (result.age ? String(result.age) : ""),
        identity: fill(d.identity, result.identity),
        arrival: ARRIVALS.includes(result.arrival as Arrival) && !d.templateId && d.arrival === before.arrival ? (result.arrival as Arrival) : d.arrival,
        origin: fill(d.origin, result.origin),
        hint: fill(d.hint, result.hint),
        settings: { ...d.settings, essentials: fill(d.settings.essentials, result.essentials) },
      };
    });
    toast("已补全空着的部分，都可以改");
  };

  /** 玩法 cards: switching keeps what was written under every card. */
  const pickPlay = (play: PlayStyle) => setDraft((d) => ({ ...d, play }));
  /** A ready-made challenge fills the story too; the player's own words can come back with 撤销. */
  const useChallenge = (c: ChallengeCard) => {
    const before = draftRef.current;
    setDraft((d) => fromChallenge(c, d));
    setError(null); setFailure(null);
    toast(`已填入“${c.title}”`, { label: "撤销", run: () => setDraft(before) });
  };
  /** AI 帮我拟大纲 / 出题: fills only what is still empty when the answer comes, never the player's words. */
  const draftMode = async (kind: "script" | "challenge") => {
    if (!game.llm) { toastConnectAi(); return; }
    if (drafting) return;
    const d = draftRef.current;
    const full = kind === "script"
      ? d.script.line.trim() && filledBeats(d.script).length && d.script.ending.trim()
      : d.challenge.goal.trim() && d.challenge.limit.trim() && d.challenge.failIf.trim();
    if (full) { toast(kind === "script" ? "大纲都写好了，没有空着的地方" : "挑战都写好了，没有空着的地方"); return; }
    const ticket = ++draftTicket.current;
    const sourceRevision = revision.current;
    setDrafting(kind);
    try {
      const keep = (mine: string, theirs: unknown) => (mine.trim() ? mine : typeof theirs === "string" ? theirs.trim() : mine);
      if (kind === "script") {
        const result = await game.draftScript({ ...setupSoFar(d), script: { line: d.script.line, beats: filledBeats(d.script), ending: d.script.ending } });
        if (ticket !== draftTicket.current || sourceRevision !== revision.current) return;
        const beats = (result?.beats ?? []).map((b) => String(b).trim()).filter(Boolean).slice(0, MAX_BEATS);
        if (!result || !beats.length) { toast("没能拟出大纲，再试一次？"); return; }
        setDraft((x) => {
          // The model keeps the beats already written first; only the ones after them are new.
          const mine = filledBeats(x.script);
          return { ...x, script: {
            ...x.script, line: keep(x.script.line, result.line), ending: keep(x.script.ending, result.ending),
            beats: mine.length ? [...mine, ...beats.slice(mine.length)].slice(0, MAX_BEATS) : beats,
          } };
        });
        toast("已拟好大纲，都可以改");
      } else {
        const result = await game.draftChallenge({ ...setupSoFar(d), challenge: d.challenge });
        if (ticket !== draftTicket.current || sourceRevision !== revision.current) return;
        if (!result || !String(result.goal ?? "").trim()) { toast("没能出好题，再试一次？"); return; }
        setDraft((x) => ({ ...x, challenge: { goal: keep(x.challenge.goal, result.goal), limit: keep(x.challenge.limit, result.limit), failIf: keep(x.challenge.failIf, result.failIf) } }));
        toast("已出好题，都可以改");
      }
    } catch {
      if (ticket === draftTicket.current) toast("没能生成，再试一次？");
    } finally {
      if (ticket === draftTicket.current) setDrafting(null);
    }
  };

  const start = async (d: Draft, defs: PlayDefaults | null = defaults) => {
    if (!game.llm) { toastConnectAi(); return; }
    if (d.source && !await bookExists(game.repo, d.source.bookId)) { setError("这台设备上没有选中的参考书籍，请重新选择或导入。"); return; }
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    dirtyDraftSaveRef.current = false;
    followingRunIdRef.current = null;
    setError(null); setFailure(null); setFailedRun(null);
    let streamed = d.openingMode === "player" ? d.openingText : "";
    let reachedOrg = d.openingMode === "player";
    setText(streamed);
    setPhase(d.openingMode === "player" ? "organizing" : "loading");
    const startRev = revision.current;
    const input = toNewWorld(d, defs ? { difficulty: defs.difficulty, autoUpkeep: defs.autoUpkeep, chapterEvery: defs.chapterEvery, fortune: defs.fortune, tabooHints: defs.tabooHints, depth: defs.depth } : undefined);
    window.scrollTo?.(0, 0);
    const onEvent = (e: TurnEvent) => {
      if (e.type === "thinking") setPhase("thinking");
      else if (e.type === "text") { streamed = e.full; setPhase("writing"); setText(e.full); }
      else if (e.type === "organizing") { reachedOrg = true; setPhase("organizing"); }
      else if (e.type === "failed") {
        setPhase("form");
        setError(explainFailure(e.reason, e.status));
        if (e.runId) setFailedRun({ id: e.runId, revision: startRev, proseSaved: reachedOrg, partialText: streamed.trim() || undefined });
        setFailure(e.reason === "cancelled" ? null : { failure: e.failure, failures: e.failures, detail: e.detail });
      }
    };
    const worldId = await game.createWorld(d.source && isChosen(openingScope) ? { ...input, sourceScope: openingScope } : input, onEvent);
    // Left while it was written: stay where the player went.
    if (!alive.current) return;
    if (worldId) {
      clearTimeout(saveTimer.current);
      await game.repo.setSetting("newgameDraft", null);
      replace({ name: "play", worldId });
    }
  };

  const retryOpening = (runId: string, initialText = "") => {
    if (!game.llm) { toastConnectAi(); return; }
    followingRunIdRef.current = null;
    setError(null); setFailure(null);
    let streamed = initialText;
    let reachedOrg = !!failedRun?.proseSaved;
    setText(streamed);
    setPhase(reachedOrg ? "organizing" : streamed ? "writing" : "loading");
    const startRev = revision.current;
    setFailedRun(null);
    window.scrollTo?.(0, 0);
    const h = game.retryRun(runId, (e) => {
      if (!alive.current) return;
      if (e.type === "thinking") setPhase("thinking");
      else if (e.type === "text") { streamed = e.full; setPhase("writing"); setText(e.full); }
      else if (e.type === "organizing") { reachedOrg = true; setPhase("organizing"); }
      else if (e.type === "done") {
        clearTimeout(saveTimer.current);
        replace({ name: "play", worldId: e.cursor.worldId });
      } else if (e.type === "failed") {
        setPhase("form");
        setError(explainFailure(e.reason, e.status));
        setFailedRun({ id: e.runId ?? runId, revision: startRev, proseSaved: reachedOrg, partialText: streamed.trim() || undefined });
        setFailure(e.reason === "cancelled" ? null : { failure: e.failure, failures: e.failures, detail: e.detail });
      }
    });
    void h.done;
  };

  const randomStart = async () => {
    if (assisting) return;
    const before = draftRef.current;
    if (before.fanfic) {
      if (!before.source) { setSourceLibrary(true); return; }
      if (!game.llm) { toastConnectAi(); return; }
      const version = revision.current; const ticket = ++assistTicket.current;
      setAssisting(true);
      try {
        const result = await game.assist("在选定原著起点附近随机构思一个可游玩的开局，遵守参考范围与用法；不可擅自更换作品。", setupSoFar({ ...blank(), source: before.source, fanfic: true }));
        if (ticket !== assistTicket.current || version !== revision.current) return;
        if (!result) { toast("没能构思，再试一次？"); return; }
        setDraft({ ...before, templateId: null, title: "", titlePolicy: "auto", premise: result.premise ?? "", name: result.name ?? "", gender: result.gender === "女" ? "女" : "男", lockedGender: null, age: result.age ? String(result.age) : "", identity: result.identity ?? "", hint: result.hint ?? "", openingMode: "ai", openingText: "" });
      } finally { if (ticket === assistTicket.current) setAssisting(false); }
    } else {
      const t = pickRandom(templates);
      const next = fromTemplate(t, before, pickRandom(["男", "女"] as const));
      next.origin = pickRandom(ORIGINS); setDraft(next);
    }
    toast("已填入随机开局，可以改后再开始", { label: "撤销", run: () => setDraft(before) });
  };

  const saveTemplate = async () => {
    const name = await askName({ title: "存为我的开局", initial: draft.title || (draft.name ? `${draft.name}的开局` : "我的开局"), placeholder: "开局名称，方便下次选择" });
    if (!name) return;
    const id = newId();
    await game.platform.sql.query("INSERT INTO templates (id, kind, name, json, created_at) VALUES (?, 'opening', ?, ?, ?)", [id, name.trim(), JSON.stringify(draft), new Date().toISOString()]);
    setMine((m) => [{ id, name: name.trim(), draft }, ...m]);
    toast("已保存到“我的开局”");
  };
  const renameTemplate = async (t: UserTemplate) => {
    const name = await askName({ title: "给这个开局改名", initial: t.name, placeholder: "开局的名字" });
    if (!name || name === t.name) return;
    await game.platform.sql.query("UPDATE templates SET name = ? WHERE id = ?", [name, t.id]);
    setMine((m) => m.map((x) => (x.id === t.id ? { ...x, name } : x)));
    toast("已改名");
  };
  const deleteTemplate = async (t: UserTemplate) => {
    if (!await ask({ title: `删除“${t.name}”？`, message: "只删掉这份存下的开局设定，已经开始的故事不受影响。", confirm: "删除", danger: true })) return;
    await game.platform.sql.query("DELETE FROM templates WHERE id = ?", [t.id]);
    setMine((m) => m.filter((x) => x.id !== t.id));
    toast(`已删除“${t.name}”`, { label: "撤销", run: () => {
      void game.platform.sql.query("INSERT INTO templates (id, kind, name, json, created_at) VALUES (?, 'opening', ?, ?, ?)", [t.id, t.name, JSON.stringify(t.draft), new Date().toISOString()]);
      setMine((m) => [t, ...m]);
    } });
  };

  const share = async () => {
    await navigator.clipboard?.writeText(shareText(draft));
    toast("已复制开局设定，可以发给朋友");
  };
  const exportFile = async () => {
    try {
      const safeTitle = sanitizeOpeningExportTitle(draft.title, "未命名");
      if (await game.platform.files.exportText(`开局-${safeTitle}.txt`, shareText(draft))) toast("已保存");
    } catch {
      toast("导出失败，请稍后再试");
    }
  };
  const importFrom = (text: string | null) => {
    if (text && text.length > OPENING_TEXT_LIMIT) { toast("这份开局设定太大，无法导入；原设定没有变化。"); return false; }
    const next = text ? parseShare(text) : null;
    if (!next) { toast("没有找到开局设定，请粘贴完整的分享文字"); return false; }
    setOpeningScope(AUTO_SCOPE);
    setDraft(next);
    setError(null); setFailure(null);
    toast(`已导入「${next.title || "开局设定"}」`);
    return true;
  };


  if (phase !== "form") {
    return (
      <div className="screen">
        <div className="topbar">
          <button className="icon-btn" aria-label="返回" title="返回（开场在后台继续写）" onClick={leaveWhileWriting}><Icon name="back" /></button>
          <div className="title"><h1>{draft.title || "新的故事"}</h1></div>
        </div>
        <div className="screen-body">
          {!text ? (
            <div className="hero opening-wait">
              {/* A brush draws a ring, then the seal is stamped inside it. */}
              <svg className="opening-ring" viewBox="0 0 200 200" aria-hidden="true">
                <circle className="ring-trace" cx="100" cy="100" r="78" />
                <circle className="ring-brush" cx="100" cy="100" r="78" />
              </svg>
              <span className="opening-seal" aria-hidden="true">{phase === "organizing" ? "整理" : "落笔"}</span>
              <p className="hero-title">{phase === "organizing" ? "整理中…" : "落笔中…"}</p>
              <p className="muted">{tip}</p>
            </div>
          ) : <StoryText text={text} streaming={phase === "writing"} />}
          {text && phase === "organizing" && <p className="status-line">整理人物与设定…</p>}
        </div>
      </div>
    );
  }
  const filters = ["全部", ...(free ? [] : [...GROUPS, "其他"]), ...(mine.length ? ["我的"] : [])];
  const shownTemplates = group === "全部" ? (allTemplates ? templates : templates.slice(0, 6))
    : group === "我的" ? []
    : group === "其他" ? templates.filter((t) => !GROUPS.includes(dynastyOf(t)))
    : templates.filter((t) => dynastyOf(t) === group);

  const intensity = (key: keyof WorldSettings["intensity"], label: string) => (
    <div className="row wrap">
      <span className="muted label-col">{label}</span>
      <div className="segmented">
        {(["含蓄", "写实", "浓烈"] as Intensity[]).map((l) => <button key={l} aria-pressed={draft.settings.intensity[key] === l} onClick={() => setS("intensity", { ...draft.settings.intensity, [key]: l })}>{l}</button>)}
      </div>
    </div>
  );

  const menuSheets = (<>
      {sheet === "menu" && (
        <MenuSheet
          onClose={() => setSheet(null)}
          items={[
            { icon: "copy", label: "复制开局设定（发给朋友）", onSelect: () => void share() },
            { icon: "download", label: "保存为文件", onSelect: () => void exportFile() },
            { icon: "paste", label: "导入开局设定", onSelect: () => { setPasted(""); setSheet("import"); } },
            { icon: "import", label: "从文件导入", onSelect: async () => { importFrom(await game.platform.files.importText().catch(() => null)); } },
            { icon: "trash", label: "清空重填", danger: true, onSelect: clearForm },
          ]}
        />
      )}
      {templateMenu && (
        <MenuSheet
          title={templateMenu.name}
          onClose={() => setTemplateMenu(null)}
          items={[
            { icon: "play", label: "用这个开局", onSelect: () => { setOpeningScope(AUTO_SCOPE); setDraft(normalizeOpeningDraft(templateMenu.draft as unknown as Record<string, unknown>)); setSheet(null); } },
            { icon: "pen", label: "改名", onSelect: () => void renameTemplate(templateMenu) },
            { icon: "trash", label: "删除", danger: true, onSelect: () => void deleteTemplate(templateMenu) },
          ]}
        />
      )}
      {sheet === "import" && (
        <Sheet title="导入开局设定" onClose={() => setSheet(null)}>
          <textarea rows={6} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="粘贴朋友分享的整段开局设定" aria-label="分享文字" />
          <div className="row mt-3">
            <button className="primary grow" disabled={!pasted.trim()} onClick={() => { if (importFrom(pasted)) setSheet(null); }}>导入</button>
          </div>
        </Sheet>
      )}
  </>);

  const nameLength = [...draft.name.trim()].length;
  /** 运势 the new world gets: a challenge defaults to 有影响 until the player picks one. */
  const fortune = draftFortune(draft, defaults?.fortune);
  const missing = draft.fanfic && !draft.source ? "原著书籍" : !draft.name.trim() || nameLength > NAME_MAX ? "名字" : ageProblem(draft.age, free) ? "年龄" : !draft.identity.trim() ? "身份"
    : draft.play === "script" && !filledBeats(draft.script).length ? "剧本"
    : draft.play === "challenge" && !draft.challenge.goal.trim() ? "挑战目标"
    : draft.openingMode === "player" && !draft.openingText.trim() ? "开场" : null;
  const startOrPoint = () => {
    if (!missing) { void notifications.gate(() => void start(draft)); return; }
    setPointed(missing);
    // A grey button that does nothing is a dead end: take the player to what is missing (AUDIT_V4 3.7).
    if (missing === "原著书籍") setSourceLibrary(true);
    else if (missing === "名字") nameBox.current?.focus();
    else if (missing === "年龄") ageBox.current?.focus();
    else if (missing === "身份") identityBox.current?.focus();
    else if (missing === "剧本" || missing === "挑战目标") { setOpen((o) => ({ ...o, play: true })); requestAnimationFrame(() => (missing === "剧本" ? beatBox : goalBox).current?.focus()); }
    else setOpen((o) => ({ ...o, opening: true }));
    toast(missing === "名字" && nameLength > NAME_MAX ? `名字最多 ${NAME_MAX} 个字` : missing === "年龄" ? ageProblem(draft.age, free)! : `还差${missing}`);
  };

  const mineShown = mine.filter((m) => mineFilter === "全部" || (mineFilter === "同人" ? m.draft.fanfic || m.draft.source?.fanfic : mineFilter === "自由" ? m.draft.settings.mode === "free" && !m.draft.fanfic && !m.draft.source?.fanfic : m.draft.settings.mode !== "free" && !m.draft.fanfic));
  const librarySheet = (sheet === "mine" || sheet === "ideas") && <Sheet title={sheet === "mine" ? "我的开局" : "开局灵感"} onClose={() => setSheet(null)}>
    <div className="stack">
      {sheet === "mine" ? <>
        <div className="segmented" role="group" aria-label="我的开局分类">{["全部", "历史", "自由", "同人"].map((name) => <button key={name} aria-pressed={mineFilter === name} onClick={() => setMineFilter(name)}>{name}</button>)}</div>
        {!mineShown.length && <EmptyVignette kind="book-stack" title="这里还没有保存的开局" hint="填好设定后点下方“存为我的开局”，以后可以直接选用。" compact />}
        {mineShown.map((m) => <MyTemplateCard key={m.id} t={m} onUse={() => { setOpeningScope(AUTO_SCOPE); setDraft(normalizeOpeningDraft(m.draft as unknown as Record<string, unknown>)); setSheet(null); setError(null); void (async () => { if (m.draft.source && !await bookExists(game.repo, m.draft.source.bookId)) toast("这个开局的参考书籍不在本机，其他设定已保留，请重新绑定书籍。"); })(); }} onMenu={() => setTemplateMenu(m)} />)}
      </> : <>
        {free && !draft.fanfic && !draft.source?.fanfic && <details><summary>原创题材包</summary><div className="stack mt-2">
          <p className="muted">通用设定与身份灵感，先预览、编辑，再填入勾选的部分。</p>
          {GENRE_PACKS.map(pack => <button key={pack.id} className="item-row" onClick={() => setGenre({ pack, revision: revision.current })}><span><b>{pack.title}</b><small>{pack.description}</small></span></button>)}
        </div></details>}
        {filters.length > 1 && <div className="segmented" role="group" aria-label="灵感分类">{filters.filter((g) => g !== "我的").map((g) => <button key={g} aria-pressed={group === g} onClick={() => setGroup(g)}>{g}</button>)}</div>}
        {shownTemplates.map((t) => <button key={t.id} className="template-card" onClick={() => { useTemplate(t); setSheet(null); }}><b>{t.title}</b><small>{t.era}</small><span className="hook">{t.openingHint}</span></button>)}
        {group === "全部" && !allTemplates && <button className="ghost" onClick={() => setAllTemplates(true)}>查看全部 {templates.length} 个灵感</button>}
      </>}
    </div>
  </Sheet>;

  return (
    <div className="screen newgame">
      <div className="topbar">
        <button className="icon-btn" aria-label="返回" onClick={pop}><Icon name="back" /></button>
        <div className="title"><h1>新的故事</h1></div>
        <button className="icon-btn" aria-label="开局菜单" onClick={() => setSheet("menu")}><Icon name="more" /></button>
      </div>
      <div className="screen-body stack setup-form">
        {failedRun?.partialText && (
          <div className="partial-prose" aria-label="已收到的开场正文">
            <div className="partial-prose-head">
              <span>{failedRun.proseSaved ? "已收到的开场正文（待补记）" : "已收到的部分开场正文（仅供参考）"}</span>
              <button type="button" className="ghost small" onClick={() => void navigator.clipboard?.writeText(failedRun.partialText!).then(() => toast("已复制"), () => toast("没能复制"))}>复制</button>
            </div>
            <StoryText text={failedRun.partialText} />
          </div>
        )}
        {error && <div className="notice"><div className="notice-body"><p>{error}{failedRun?.proseSaved ? " 正文已保留，点“接着写完”可直接补记入库。" : ""}</p><div className="notice-actions">{failedRun && failedRun.revision === revision.current && <button className="primary" onClick={() => retryOpening(failedRun.id, failedRun.proseSaved ? failedRun.partialText ?? "" : "")}>{failedRun.proseSaved ? "接着写完" : "再试一次"}</button>}{failure && (failure.failure || failure.detail) && <button className="ghost" onClick={() => setWhy(true)}>查看原因</button>}</div></div></div>}
        {why && error && failure && <FailureSheet text={error} failure={failure.failure} failures={failure.failures} detail={failure.detail} runId={failedRun?.id} onClose={() => setWhy(false)} />}
        <div className="segmented mode-tabs" role="group" aria-label="故事模式">
          <button aria-pressed={!free && !draft.fanfic} onClick={() => switchMode("history")}>历史穿越</button>
          <button aria-pressed={free && !draft.fanfic} onClick={() => switchMode("free")}>自由世界</button>
          <button aria-pressed={!!draft.fanfic} onClick={() => switchMode("fanfic")}>同人</button>
        </div>
        {/* Three ways to start, as cards (R28 第二批); the names stay the buttons' accessible names. */}
        <div className={`starter-row${draft.fanfic ? " two" : ""}`}>
          <button className="starter" aria-label="随便穿" disabled={assisting} onClick={() => void randomStart()}><span className="starter-icon"><Icon name="dice" size={22} /></span><b>随便穿</b><small>{draft.fanfic ? "AI 随机生成开局" : "随机抽一组设定"}</small></button>
          <button className="starter" aria-label="我的开局" onClick={() => setSheet("mine")}><span className="starter-icon"><Icon name="bookmark" size={22} /></span><b>我的开局</b><small>调取存好的设定</small></button>
          {!draft.fanfic && <button className="starter" aria-label="开局灵感" onClick={() => setSheet("ideas")}><span className="starter-icon"><Icon name="sparkle" size={22} /></span><b>开局灵感</b><small>{free ? "从世界题材挑选" : "从朝代题材挑选"}</small></button>}
        </div>
        <section className="stack gap-2">
          <textarea rows={2} value={idea} onChange={(e) => setIdea(e.target.value)} aria-label="一句话想法" placeholder={draft.fanfic ? "想在原著中怎样开始？也可以先选书，让 AI 帮你构思。" : "写一句想法，或直接填写下面的设定"} />
          <button className="assist-btn" aria-label={assisting ? "构思中…" : "AI 补全空着的设定"} disabled={assisting} onClick={() => void assist()}><Icon name="sparkle" size={18} />{assisting ? "构思中…" : "AI 补全空着的设定"}</button>
        </section>
        <details open={!!draft.carry}><summary>{draft.carry ? `带上《${draft.carry.fromTitle}》的 ${draft.carry.ids.length} 份札记` : "带上以前故事的札记（可选）"}</summary>
          <CarryNotes value={draft.carry ?? null} onChange={(carry) => setDraft((d) => ({ ...d, carry }))} /></details>
        <details open={sourceOpen} onToggle={(e) => setSourceOpen((e.currentTarget as HTMLDetailsElement).open)}><summary><SourceSummary value={draft.source} label={draft.fanfic ? "原著与用法" : "参考书籍（可选）"} /></summary><SourceSetup value={draft.source} fanfic={draft.fanfic} onChange={(source) => { setOpeningScope(AUTO_SCOPE); setDraft((d) => ({ ...d, source, ...(source ? { fanfic: source.fanfic } : {}), ...(source?.fanfic ? { fanfic: true, settings: { ...d.settings, mode: "free", clockStyle: "elapsed" } } : {}) })); }} /></details>
        {draft.source && <SourceScopeRow worldId={null} binding={draft.source} value={openingScope} purpose="opening" onChange={setOpeningScope} />}

        {filled && <div className="row form-tools"><button className="link" onClick={clearForm}>清空重填</button></div>}
        <label className="field">故事设定
          <textarea aria-label="故事设定" rows={4} value={draft.premise} onChange={(e) => set("premise", e.target.value)} placeholder={free ? "世界、作品或题材，故事从哪里开始，你想保留或改变什么。都可以自己写。" : "时代、地点、时局，你想讲的故事。比如：北宋宣和年间，汴京……"} />
        </label>

        <section className="stack gap-2">
          <span className="field-label">主角</span>
          <div className="row">
            <span className="field-line grow">
              <input ref={nameBox} className={missing === "名字" ? "wanted" : ""} value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder="名字" aria-label="名字" />
              <span className={`field-suffix${nameLength > NAME_MAX ? " over" : ""}`}>{nameLength}/{NAME_MAX}</span>
            </span>
            <input ref={ageBox} className={`age-box${ageProblem(draft.age, free) ? " wanted" : ""}`} value={draft.age} onChange={(e) => set("age", e.target.value.replace(/\D/g, "").slice(0, free ? 6 : 3))} placeholder="年龄" inputMode="numeric" aria-label="年龄" />
          </div>
          {(nameLength > NAME_MAX || ageProblem(draft.age, free)) && <p className="field-hint warn m-0">{nameLength > NAME_MAX ? `名字最多 ${NAME_MAX} 个字，现在 ${nameLength} 个` : ageProblem(draft.age, free)}</p>}
          {draft.lockedGender ? (
            <button className="picker" onClick={() => set("lockedGender", null)} aria-label={`性别：${draft.lockedGender}（由身份决定），点一下可以改`}>
              <span><b>{draft.lockedGender}</b><small>由身份决定，点一下可以改</small></span><span aria-hidden="true">›</span>
            </button>
          ) : (
            <div className="segmented">
              {(["男", "女"] as const).map((g) => <button key={g} aria-pressed={draft.gender === g} onClick={() => set("gender", g)}>{g}</button>)}
            </div>
          )}
          <textarea ref={identityBox} className={missing === "身份" && draft.name.trim() ? "wanted" : ""} rows={4} value={draft.identity} onChange={(e) => set("identity", e.target.value)} aria-label="身份与处境" placeholder="身份与处境：你是谁、身处什么境地、眼下有什么麻烦" />
        </section>

        {/* 玩法 folds like 穿越/开场/写法: 自由 is the usual choice, so the first screen stays the essentials. */}
        <Fold open={open} onToggle={toggle} id="play" title="玩法" summary={playSummary(draft)}>
          <PlayStyles value={draft.play} onChange={pickPlay} />
          {draft.play === "script" && (
            <ScriptOutline value={draft.script} onChange={(script) => set("script", script)} aiPilot={draft.aiPilot} onAiPilot={(v) => set("aiPilot", v)}
              drafting={drafting === "script"} onDraft={() => void draftMode("script")} wanted={missing === "剧本" && pointed === "剧本"} firstBeat={beatBox} />
          )}
          {draft.play === "challenge" && (
            <ChallengeSetup value={draft.challenge} onChange={(challenge) => set("challenge", challenge)} selected={draft.challengeId} onCard={useChallenge}
              aiPilot={draft.aiPilot} onAiPilot={(v) => set("aiPilot", v)} drafting={drafting === "challenge"} onDraft={() => void draftMode("challenge")}
              free={free} wanted={missing === "挑战目标" && pointed === "挑战目标"} goalBox={goalBox} />
          )}
          {draft.play === "watch" && <p className="mode-hint">随时可以在本局设置里接过主角。</p>}
        </Fold>

        <Fold open={open} onToggle={toggle} id="arrival" title="穿越" summary={draft.arrival === "不穿越" ? `不穿越，本来就是这个${free ? "世界" : "时代"}的人` : `${draft.arrival} · 穿越前是${draft.origin || "……"}`}>
          <div className="segmented">
            {ARRIVALS.map((a) => <button key={a} aria-pressed={draft.arrival === a} onClick={() => set("arrival", a)}>{a}</button>)}
          </div>
          {draft.arrival !== "不穿越" && (
            <>
              <input value={draft.origin} onChange={(e) => set("origin", e.target.value)} placeholder="穿越前，你是…" aria-label="穿越前的身份" />
              <div className="segmented">
                {ORIGINS.map((o) => <button key={o} aria-pressed={draft.origin === o} onClick={() => set("origin", o)}>{o}</button>)}
              </div>
            </>
          )}
        </Fold>

        <Fold open={open} onToggle={toggle} id="opening" title="开场" summary={draft.openingMode === "player" ? (draft.openingText.trim() ? "我自己写的开场" : "我自己写（还没写）") : draft.hint.trim() ? `AI 来写：${draft.hint.trim().slice(0, 18)}` : "AI 来写"}>
          <div className="segmented">
            <button aria-pressed={draft.openingMode === "ai"} onClick={() => set("openingMode", "ai")}>AI 来写</button>
            <button aria-pressed={draft.openingMode === "player"} onClick={() => set("openingMode", "player")}>我自己写</button>
          </div>
          {draft.openingMode === "ai" ? (
            <input value={draft.hint} onChange={(e) => set("hint", e.target.value)} placeholder="第一幕想看到什么（可不填）" aria-label="开场提示" />
          ) : (
            <textarea rows={8} value={draft.openingText} onChange={(e) => set("openingText", e.target.value)} placeholder="写下故事的第一段，AI 会从这里接着写。" aria-label="开场正文" />
          )}
        </Fold>

        <Fold open={open} onToggle={toggle} id="writing" title="写法" summary={`${draft.settings.style} · 每段${draft.settings.length} · ${draft.settings.perspective === "你" ? "第二人称" : draft.settings.perspective === "我" ? "第一人称" : "小说式"} · 建议选项 ${draft.settings.choiceCount || "不要"}`}>
          <span className="muted">叙述视角</span>
          <div className="segmented">
            {([["你", "你（第二人称）"], ["我", "我（第一人称）"], ["他", "他 / 她（小说式）"]] as [Perspective, string][]).map(([v, l]) => <button key={v} aria-pressed={draft.settings.perspective === v} onClick={() => setS("perspective", v)}>{l}</button>)}
          </div>
          <span className="muted">文风</span>
          <div className="segmented">
            {(["白话", "半文半白"] as const).map((v) => <button key={v} aria-pressed={draft.settings.style === v} onClick={() => setS("style", v)}>{v}</button>)}
          </div>
          <span className="muted">每段长短</span>
          <div className="segmented">
            {(["短", "中", "长"] as const).map((v) => <button key={v} aria-pressed={draft.settings.length === v} onClick={() => setS("length", v)}>{v}</button>)}
          </div>
          <span className="muted">建议选项</span>
          <div className="segmented">
            {[0, 2, 3, 4].map((n) => <button key={n} aria-pressed={draft.settings.choiceCount === n} onClick={() => setS("choiceCount", n)}>{n === 0 ? "不要" : `${n} 个`}</button>)}
          </div>
          {intensity("violence", "暴力与伤亡")}
          {intensity("romance", "感情与亲密")}
          {intensity("darkness", "黑暗与压抑")}
          <p className="muted m-0">默认值在 设置 → 写作与叙事 / 游玩默认 里改。</p>
        </Fold>

        <Fold open={open} onToggle={toggle} id="more" title="更多" summary={`${draft.title ? `故事名“${draft.title}” · ` : ""}${draft.eraId ? "内置时代资料" : draft.organize ? `AI 整理${free ? "世界设定" : "时代资料"}` : `不准备${free ? "世界设定" : "时代资料"}`}${fortune !== (defaults?.fortune ?? fortune) ? ` · 运势${FORTUNE_MODES.find(([v]) => v === fortune)?.[1]}` : ""}${draft.settings.essentials.trim() ? " · 有要点" : ""}`}>
          <label className="field">故事名<input value={draft.title} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value, titlePolicy: e.target.value.trim() ? "manual" : "auto" }))} placeholder="留空，由 AI 根据开场取名" /></label>
          <span className="muted">运势</span>
          <div className="segmented" role="group" aria-label="运势">
            {FORTUNE_MODES.map(([v, l]) => <button key={v} aria-pressed={fortune === v} onClick={() => set("fortune", v)}>{l}</button>)}
          </div>
          <span className="muted">{free ? "世界设定" : "时代资料"}（放进设定集，开局后在“我 → 设定”里改）</span>
          <div className="segmented" role="group" aria-label="时代设定">
            <button aria-pressed={!draft.eraId && draft.organize} onClick={() => setDraft((d) => ({ ...d, eraId: null, organize: true }))}>AI 按故事设定整理</button>
            {!free && ERAS.map((e) => <button key={e.id} aria-pressed={draft.eraId === e.id} onClick={() => set("eraId", e.id)}>{e.title.split(" · ")[0]}（内置）</button>)}
            <button aria-pressed={!draft.eraId && !draft.organize} onClick={() => setDraft((d) => ({ ...d, eraId: null, organize: false }))}>不要</button>
          </div>
          <label className="field">要点（AI 必须一直记住的事，每行一条）
            <textarea rows={3} value={draft.settings.essentials} onChange={(e) => setS("essentials", e.target.value)} placeholder="比如：主角知道三年后会有大乱" />
          </label>
          <NarrativePresets directive={draft.settings.directive} rules={draft.settings.rules} onApply={value => setDraft(d => ({ ...d, settings: { ...d.settings, directive: value.directive, rules: value.rules } }))} />
          <label className="field">叙事方针<textarea rows={2} value={draft.settings.directive} onChange={e => setS("directive", e.target.value)} placeholder="文风和节奏，比如：克制叙述，多写人物对话" /></label>
          <label className="field">给 AI 的额外规则
            <textarea rows={3} value={draft.settings.rules} onChange={(e) => setS("rules", e.target.value)} placeholder="比如：多写人物对话；不要让主角轻易获得权力" />
          </label>
        </Fold>

        <div className="row sticky-bar">
          <button onClick={saveTemplate}>存为我的开局</button>
          <button className={`primary grow${missing ? " soft" : ""}`} onClick={startOrPoint}>{missing ? `还差${missing}` : "开始"}</button>
        </div>
      </div>
      {librarySheet}
      {genre && <GenreOpeningPreview pack={genre.pack} has={{ premise: !!draft.premise.trim(), identity: !!draft.identity.trim(), hint: !!draft.hint.trim() }} stale={genre.revision !== revision.current} onApply={useGenre} onClose={() => setGenre(null)} />}
      {sourceLibrary && <SourceLibrary defaultUsage={draft.fanfic ? "fanfic" : "reference"} onClose={() => setSourceLibrary(false)} onSelect={(book) => { setOpeningScope(AUTO_SCOPE); setDraft((d) => ({ ...d, source: newBinding(book.id, true), fanfic: true, settings: { ...d.settings, mode: "free", clockStyle: "elapsed" } })); setSourceLibrary(false); toast(`已选入《${book.title}》`); }} />}
      {menuSheets}
      {notifications.sheet}
    </div>
  );
}

/** A part of the setup folded to a one-line summary, so the whole reads in one screen (AUDIT_V4 3.1). */
/** The folded 玩法 line says what was actually chosen, so a loaded script or challenge is not hidden. */
function playSummary(draft: { play: string; script: Parameters<typeof filledBeats>[0]; challenge: { goal: string }; aiPilot: boolean }): string {
  const pilot = draft.aiPilot ? " · AI 演主角" : "";
  if (draft.play === "script") { const n = filledBeats(draft.script).length; return n ? `剧本：${n} 幕${pilot}` : "剧本：还没写骨架"; }
  if (draft.play === "challenge") return draft.challenge.goal.trim() ? `挑战：${draft.challenge.goal.trim().slice(0, 18)}${pilot}` : "挑战：还没定目标";
  if (draft.play === "watch") return "旁观：AI 演主角，你在幕后";
  return "自由：你来扮演主角";
}

function Fold({ id, title, summary, open, onToggle, children }: {
  id: string; title: string; summary: string; open: Record<string, boolean>; onToggle: (id: string) => void; children: React.ReactNode;
}) {
  return (
    <section className={`fold${open[id] ? " open" : ""}`}>
      <button className="fold-head" aria-expanded={!!open[id]} onClick={() => onToggle(id)}>
        <span><b>{title}</b>{!open[id] && <small>{summary}</small>}</span><span aria-hidden="true">{open[id] ? "收起" : "改"}<i className="fold-chevron">›</i></span>
      </button>
      {open[id] && <div className="stack fold-body">{children}</div>}
    </section>
  );
}
