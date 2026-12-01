// Character & world panel (PLAN_V3 §4.5); the 设定 tab is the 设定集 (§4.14).
import type { SourceScope } from "../../engine/sources/scope";
import { KnowledgeRecords } from "./Continuity";
import { useEffect, useRef, useState } from "react";
import type { EraContext } from "../../engine/era";
import { nowOf } from "../../engine/calendar/clock";
import { formatMoney } from "../../engine/money";
import type { TurnRecord } from "../../engine/state/apply";
import { matchName } from "../../engine/state/names";
import { headFollowsUpkeep } from "../../engine/writing/assist";
import type { Item, StoryNode, WorldSettings, WorldState } from "../../engine/types";
import { useApp, useBack } from "../app/context";
import { EXIT_MS, motionOn } from "../app/motion";
import { Codex } from "./Codex";
import { Goals } from "./Goals";
import { Journal } from "./Journal";
import { People } from "./People";
import { EmptyVignette } from "./ChineseArt";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

const TABS = ["我", "行囊", "人物", "目标", "记事", "设定"] as const;
/** Tabs with their own editors instead of the panel-wide 修改. */
const OWN_EDITOR: readonly string[] = ["行囊", "人物", "目标", "记事", "设定"];
export type Tab = (typeof TABS)[number];
type Save = (patch: TurnRecord, summary: string, expectedHeadId?: string) => Promise<void>;

/** The words the panel shows for each stat, best first (AUDIT_V4 8.3). */
const LEVELS = {
  health: ["康健", "微恙", "带伤", "重伤", "垂危"],
  energy: ["充沛", "尚可", "疲惫", "力竭"],
  fame: ["显赫", "知名", "略有耳闻", "无名小卒"],
} as const;
type Level = keyof typeof LEVELS;
const STAT_LABEL: Record<Level, string> = { health: "健康", energy: "精力", fame: "名望" };

function levelIndex(n: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.floor((100 - n) / (100 / count))));
}
function level(n: number, words: readonly string[]): string {
  return words[levelIndex(n, words.length)];
}
/** The middle of a level's band, so the number shows the same word again: 康健 90, 微恙 70… */
function levelValue(index: number, count: number): number {
  return Math.round(100 - (100 / count) * (index + 0.5));
}

export const NAME_MAX = 12;
const quantityText = (i: Item) => `${i.quantity}${i.unit ? ` ${i.unit}` : ""}`;
const saveError = (e: unknown) => (e instanceof Error ? e.message : "没能保存，请稍后再试");

interface StatusDraft {
  _key: string;
  name: string;
  detail: string;
  sinceMinute: number;
  isNew: boolean;
}

function Stat({ label, value, n, tone }: { label: string; value: string; n?: number; tone?: "good" | "warn" | "bad" }) {
  return (
    <div className={`stat${tone ? ` stat-${tone}` : ""}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {n !== undefined && <div className="bar"><i style={{ width: `${Math.max(0, Math.min(100, n))}%` }} /></div>}
    </div>
  );
}

/**
 * 主角面板 (R13-T102): the player's own notes, shown as written. A line like
 * “境界：化形初期” reads as a label and its value, like the 小传 above it.
 */
function HeroPanel({ text }: { text: string }) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return (
    <section className="hero-panel" aria-label="主角面板">
      <h3 className="section-title">主角面板</h3>
      {lines.length ? lines.map((line, i) => {
        const pair = line.match(/^([^：:]{1,8})[：:]\s*(.+)$/);
        return pair ? <p key={i} className="bio-line"><span>{pair[1]}</span>{pair[2]}</p> : <p key={i} className="bio-line">{line}</p>;
      }) : <p className="muted m-0">在“本局设置”里写下想随时看到的境界、本事或约定。</p>}
    </section>
  );
}

/** 人物小传: name, age, identity, who they were and their 金手指 (AUDIT_V4_FUNCTION F7). */
function BioSheet({ state, headId, onClose, onSave }: { state: WorldState; headId: string; onClose: () => void; onSave: Save }) {
  const me = state.protagonist;
  const [name, setName] = useState(me.name);
  const [age, setAge] = useState(me.age != null ? String(me.age) : "");
  const [identity, setIdentity] = useState(me.identity);
  const [origin, setOrigin] = useState(me.origin);
  const [cheat, setCheat] = useState(me.cheat);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const clean = name.trim();
  const ageNumber = age === "" ? null : Number(age);
  const ageLimit = state.era.mode === "free" ? 999999 : 120;
  const ageBad = ageNumber !== null && (!Number.isSafeInteger(ageNumber) || ageNumber < 1 || ageNumber > ageLimit);
  const nameBad = !clean ? "名字不能空着" : [...clean].length > NAME_MAX ? `名字最多 ${NAME_MAX} 个字` : null;

  const save = async () => {
    const profile: NonNullable<TurnRecord["profile"]> = {};
    const summary: string[] = [];
    if (clean !== me.name) { profile.name = clean; summary.push(`名字 ${me.name} → ${clean}`); }
    if (ageNumber !== me.age) { profile.age = ageNumber; summary.push(ageNumber === null ? "年龄改为不详" : `年龄 ${ageNumber} 岁`); }
    if (identity.trim() !== me.identity) { profile.identity = identity; summary.push("身份"); }
    if (origin.trim() !== me.origin) { profile.origin = origin; summary.push("穿越前"); }
    if (cheat.trim() !== me.cheat) { profile.cheat = cheat; summary.push("金手指"); }
    if (!summary.length) { onClose(); return; }
    setSaving(true);
    try {
      await onSave({ profile }, `人物小传：${summary.join("、")}`, headId);
      onClose();
    } catch (e) { setProblem(saveError(e)); } finally { setSaving(false); }
  };

  return (
    <Sheet title="人物小传" onClose={onClose}>
      <div className="stack gap-10">
        <div className="row bio-fields">
          <label className="grow">名字
            <span className="field-line">
              <input aria-label="名字" value={name} onChange={(e) => setName(e.target.value)} className={nameBad ? "wanted" : ""} />
              <span className="field-suffix">{[...clean].length}/{NAME_MAX}</span>
            </span>
          </label>
          <label className="stat-label">年龄
            <input aria-label="年龄" inputMode="numeric" value={age} placeholder="不详" className={ageBad ? "wanted" : ""} onChange={(e) => setAge(e.target.value.replace(/\D/g, "").slice(0, state.era.mode === "free" ? 6 : 3))} />
          </label>
        </div>
        {(nameBad || ageBad) && <p className="field-hint warn">{nameBad ?? (state.era.mode === "free" ? "年龄填正整数，也可以留空" : "年龄要在 1～120 岁之间")}</p>}
        <label>身份与处境<textarea rows={3} value={identity} onChange={(e) => setIdentity(e.target.value)} placeholder="你是谁、身处什么境地" /></label>
        <label>穿越前<input value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder="穿越前你是谁；本来就是这个时代的人可不填" /></label>
        <label>金手指<input value={cheat} onChange={(e) => setCheat(e.target.value)} placeholder="带过来的本事或知识，如：熟读唐史、会做外科手术" /></label>
        <p className="muted m-0">AI 每回合都会看到这些。保存后可以撤销。</p>
        {problem && <p className="notice m-0">{problem}</p>}
        <button className="primary" disabled={saving || !!nameBad || ageBad} onClick={() => void save()}>保存</button>
      </div>
    </Sheet>
  );
}

/** One item of the 行囊, or a new one (AUDIT_V4_FUNCTION F8). */
function ItemSheet({ item, state, headId, onClose, onSave }: { item: Item | null; state: WorldState; headId: string; onClose: () => void; onSave: Save }) {
  const { ask } = useApp();
  const [name, setName] = useState(item?.name ?? "");
  const [quantity, setQuantity] = useState(String(item?.quantity ?? 1));
  const [unit, setUnit] = useState(item?.unit ?? "");
  const [place, setPlace] = useState(item?.place ?? "");
  const [note, setNote] = useState(item?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const clean = name.trim();
  const count = Number(quantity || 0);
  const items = state.protagonist.items;
  const same = clean && clean !== item?.name ? matchName(items.filter((i) => i !== item && i.name !== item?.name), clean) : undefined;

  const run = async (patch: TurnRecord, summary: string) => {
    setSaving(true);
    try { await onSave(patch, summary, headId); onClose(); } catch (e) { setProblem(saveError(e)); } finally { setSaving(false); }
  };
  const save = async () => {
    if (!clean) return;
    if (same) {
      const merge = await ask({ title: `行囊里已经有“${same.name}”`, message: `合并成一件，数量加到 ${same.quantity + count}？`, confirm: "合并" });
      if (!merge) { setProblem(`换个名字，或者合并到“${same.name}”。`); return; }
      const patch: TurnRecord = { items: [{ name: same.name, set: { quantity: same.quantity + count } }, ...(item ? [{ name: item.name, set: { quantity: 0 } }] : [])] };
      void run(patch, item ? `${item.name}并入${same.name}` : `${same.name} ${same.quantity} → ${same.quantity + count}`);
      return;
    }
    const set = { name: clean, quantity: count, unit, place: place.trim() || null, note };
    if (!item) { void run({ items: [{ name: clean, set }] }, `添加物品 ${clean}${count > 1 ? ` ×${count}` : ""}`); return; }
    void run({ items: [{ name: item.name, set }] }, count === 0 ? `去掉物品 ${item.name}` : `修改物品 ${item.name === clean ? clean : `${item.name} → ${clean}`}`);
  };
  const remove = async () => {
    if (!item || !await ask({ title: `从行囊里去掉“${item.name}”？`, message: "之后可以撤销。", confirm: "去掉", danger: true })) return;
    void run({ items: [{ name: item.name, set: { quantity: 0 } }] }, `去掉物品 ${item.name}`);
  };

  return (
    <Sheet title={item ? item.name : "添加物品"} onClose={onClose}>
      <div className="stack gap-10">
        <label>名称<input value={name} onChange={(e) => setName(e.target.value)} placeholder="如：紫毫笔" /></label>
        <div className="row">
          <label className="grow">数量<input aria-label="数量" inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value.replace(/\D/g, "").slice(0, 6))} /></label>
          <label className="grow">单位<input aria-label="单位" value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="支、两、卷" /></label>
        </div>
        <label>放在哪<input value={place} onChange={(e) => setPlace(e.target.value)} placeholder="不填就是带在身上" /></label>
        <label>备注<input value={note} onChange={(e) => setNote(e.target.value)} placeholder="来历、用处" /></label>
        {same && <p className="field-hint warn">行囊里已经有“{same.name}”，保存时会问你要不要合并。</p>}
        {problem && <p className="notice m-0">{problem}</p>}
        <div className="row">
          {item && <button className="danger-text" disabled={saving} onClick={() => void remove()}>去掉</button>}
          <button className="primary grow" disabled={saving || !clean || (!item && count === 0)} onClick={() => void save()}>保存</button>
        </div>
      </div>
    </Sheet>
  );
}

/** 整理状况 (R30 step 2): AI suggests which statuses are over; the player keeps what to remove checked. */
function StatusTidySheet({ worldId, headId, onClose, onSave }: { worldId: string; headId: string; onClose: () => void; onSave: Save }) {
  const { game, toast } = useApp();
  const [found, setFound] = useState<{ name: string; why: string }[] | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { void game.tidyStatuses(worldId).then(setFound).catch((e) => setProblem(e instanceof Error ? e.message : "没能整理")); }, [worldId]);
  const chosen = found?.filter((x) => !off.has(x.name)) ?? [];
  const apply = async () => {
    setSaving(true);
    try {
      await onSave({ status: chosen.map((x) => ({ op: "remove" as const, name: x.name })) }, `整理状况：去掉${chosen.map((x) => x.name).join("、")}`, headId);
      toast(`去掉了 ${chosen.length} 项状况，可撤销`);
      onClose();
    } catch (e) { setProblem(saveError(e)); } finally { setSaving(false); }
  };
  return (
    <Sheet title="整理身上的状况" onClose={onClose}>
      <div className="stack">
        {!found && !problem && <p className="muted m-0">AI 正在对照最近的剧情看哪些已经好了…</p>}
        {found?.length === 0 && <p className="m-0">看下来都还在，没有要去掉的。</p>}
        {!!found?.length && <>
          <p className="muted m-0">AI 认为这些可以去掉。取消勾选的会留下。</p>
          {found.map((x) => (
            <label key={x.name} className="row status-tidy-row">
              <input type="checkbox" className="check-20" checked={!off.has(x.name)} onChange={(e) => setOff((set) => { const next = new Set(set); if (e.target.checked) next.delete(x.name); else next.add(x.name); return next; })} />
              <span className="grow"><b>{x.name}</b>{x.why && <small className="muted"> · {x.why}</small>}</span>
            </label>
          ))}
          <button className="primary" disabled={saving || !chosen.length} onClick={() => void apply()}>{saving ? "正在保存…" : `去掉 ${chosen.length} 项`}</button>
        </>}
        {problem && <p role="alert" className="notice m-0">{problem}</p>}
      </div>
    </Sheet>
  );
}

/** The head moved further along the same route (a passage was written), not to another route. */
function movedOn(path: { id: string }[], from: string, to: string): boolean {
  const a = path.findIndex((n) => n.id === from);
  const b = path.findIndex((n) => n.id === to);
  return a >= 0 && b > a;
}

export function Panel({ worldId, headId, lineId, path, chapterEvery, state, settings, era, onClose, onSave, onOpenStory, onOrganize, onContinuitySaved, onJumpNode, captureReading, busy, docked = false, active = true, initialTab, initialTabNonce }: {
  worldId: string; headId: string; lineId?: string; path?: Pick<StoryNode, "id" | "kind" | "meta">[]; chapterEvery: number;
  onContinuitySaved?: () => void | Promise<void>;
  onJumpNode?: (nodeId: string) => void;
  captureReading?: () => void;
  settings?: WorldSettings;
  /** Shown beside the story on wide windows instead of over it (R10-T001). */
  docked?: boolean;
  active?: boolean;
  initialTab?: Tab;
  initialTabNonce?: number;
  state: WorldState; era: EraContext; onClose: () => void; onSave: Save;
  onOpenStory: () => void; onOrganize: (replaceOwnEra: boolean, useSource?: boolean, scope?: SourceScope) => Promise<boolean>; busy: boolean;
}) {
  const { game } = useApp();
  const [tab, setTab] = useState<Tab>(initialTab ?? "我");
  const [draft, setDraft] = useState<WorldState | null>(null);
  const [statusDrafts, setStatusDrafts] = useState<StatusDraft[]>([]);
  const nextStatusKey = useRef(0);
  // What the draft started from: beside a docked panel a turn can be played while editing, and saving keeps what it did.
  const [base, setBase] = useState<WorldState | null>(null);
  const [draftHeadId, setDraftHeadId] = useState(headId);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [bio, setBio] = useState(false);
  const [item, setItem] = useState<{ item: Item | null } | null>(null);
  const [tidy, setTidy] = useState(false);
  const editing = draft !== null;
  const editingRef = useRef(false);
  editingRef.current = editing;
  useEffect(() => { if (initialTab && !editingRef.current) setTab(initialTab); }, [initialTab, initialTabNonce]);
  // Reset open drafts/sub-editors if the world or head changes externally (line switch, undo/redo, turn commit),
  // while preserving open edits across background AI upkeep on the same path.
  const prevAnchor = useRef({ worldId, headId });
  useEffect(() => {
    const prev = prevAnchor.current;
    if (prev.worldId === worldId && prev.headId === headId) return;
    prevAnchor.current = { worldId, headId };
    const resetAll = () => {
      setDraft(null);
      setBase(null);
      setStatusDrafts([]);
      setProblem(null);
      setBio(false);
      setItem(null);
      setTidy(false);
    };
    if (prev.worldId !== worldId) {
      resetAll();
      return;
    }
    // Beside a docked panel a passage can be written while editing: the draft is kept and saves on
    // top of it (the patch is only what the player changed since the draft began; R43 D2).
    const follows = (p: typeof path & object) => headFollowsUpkeep(p, prev.headId, headId) || (editingRef.current && movedOn(p, prev.headId, headId));
    if (path) {
      if (follows(path)) {
        setDraftHeadId(headId);
      } else {
        resetAll();
      }
      return;
    }
    let live = true;
    void game.repo.path(headId).then((loadedPath) => {
      if (!live) return;
      if (follows(loadedPath)) {
        setDraftHeadId(headId);
      } else {
        resetAll();
      }
    }).catch(() => {
      if (live) resetAll();
    });
    return () => { live = false; };
  }, [game.repo, worldId, headId, path]);
  const startEdit = () => {
    setProblem(null);
    setBase(state);
    setDraftHeadId(headId);
    setDraft(structuredClone(state));
    setStatusDrafts(state.protagonist.statuses.map((s) => ({
      _key: `existing-${++nextStatusKey.current}`,
      name: s.name,
      detail: s.detail,
      sinceMinute: s.sinceMinute,
      isNew: false,
    })));
  };
  const cancelEdit = () => { setDraft(null); setBase(null); setStatusDrafts([]); setProblem(null); };
  const change = (fn: (s: WorldState) => void) => setDraft((s) => { const next = structuredClone(s!); fn(next); return next; });
  // Closing slides the panel back out to the right before it is removed (R28).
  const [leaving, setLeaving] = useState(false);
  const panelBackdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  const close = () => {
    if (leaving) return;
    if (!motionOn()) { onClose(); return; }
    if (panelBackdropRef.current) {
      panelBackdropRef.current.classList.add("closing");
      panelBackdropRef.current.style.pointerEvents = "none";
    }
    if (panelRef.current) {
      panelRef.current.classList.add("leaving");
      panelRef.current.style.pointerEvents = "none";
    }
    setLeaving(true);
    leaveTimer.current = setTimeout(onClose, EXIT_MS);
  };
  useBack(() => {
    if (saving) return true;
    if (editing) { cancelEdit(); return true; }
    if (docked) return false;
    close();
    return true;
  }, (!docked || editing) && active && !leaving);
  const shown = draft ?? state;
  const me = shown.protagonist;
  const now = nowOf(era.clock, state.time.elapsedMinutes);
  const place = state.places.find((p) => p.id === state.placeId)?.name;
  const activeGoals = state.goals.filter((g) => g.status === "进行中");

  const save = async () => {
    if (!draft) return;
    if (statusDrafts.some((s) => s.isNew && !s.name.trim())) {
      setProblem("新添加的状况还没有填名称；不用添加的话点旁边的“去掉”。");
      return;
    }
    const patch: TurnRecord = {};
    const summary: string[] = [];
    // Only what the player changed since the draft began; the values shown are today's.
    const before = (base ?? state).protagonist;
    const current = state.protagonist;
    const money = Math.max(0, Math.round(me.stats.money || 0));
    if (money !== before.stats.money) {
      (patch.setStats ??= {}).money = money;
      summary.push(`钱 ${formatMoney(current.stats.money, era.currency)} → ${formatMoney(money, era.currency)}`);
    }
    for (const key of Object.keys(LEVELS) as Level[]) {
      const value = me.stats[key];
      if (value === before.stats[key]) continue;
      (patch.setStats ??= {})[key] = value;
      summary.push(`${STAT_LABEL[key]} ${level(current.stats[key], LEVELS[key])} → ${level(value, LEVELS[key])}`);
    }
    const keptExisting = new Set(statusDrafts.filter((s) => !s.isNew).map((s) => s.name));
    const newByName = new Map<string, { name: string; detail: string }>();
    for (const s of statusDrafts.filter((x) => x.isNew)) {
      const clean = s.name.trim();
      if (!clean) continue;
      const prev = newByName.get(clean);
      newByName.set(clean, { name: clean, detail: s.detail.trim() || prev?.detail || "" });
    }
    for (const s of before.statuses) {
      if (keptExisting.has(s.name) || newByName.has(s.name) || !current.statuses.some((x) => x.name === s.name)) continue;
      (patch.status ??= []).push({ op: "remove", name: s.name });
      summary.push(`去掉状况 ${s.name}`);
    }
    let duplicateUnchanged: string | null = null;
    for (const [clean, added] of newByName) {
      const existing = matchName(before.statuses, clean, { partial: false });
      if (existing) {
        if (added.detail && added.detail !== existing.detail) {
          (patch.status ??= []).push({ op: "add", name: existing.name, detail: added.detail });
          summary.push(`更新状况 ${existing.name}`);
        } else if (!keptExisting.has(existing.name) && !added.detail && existing.detail) {
          (patch.status ??= []).push({ op: "remove", name: existing.name }, { op: "add", name: existing.name, detail: "" });
          summary.push(`更新状况 ${existing.name}`);
        } else if (keptExisting.has(existing.name)) {
          duplicateUnchanged = existing.name;
        }
        continue;
      }
      (patch.status ??= []).push({ op: "add", name: clean, detail: added.detail });
      summary.push(`添加状况 ${clean}`);
    }
    if (!summary.length) {
      if (duplicateUnchanged) {
        setProblem(`身上已经有“${duplicateUnchanged}”了；想更新说明可填好说明再保存。`);
        return;
      }
      cancelEdit();
      return;
    }
    setSaving(true);
    setProblem(null);
    try {
      await onSave(patch, summary.slice(0, 3).join("、") + (summary.length > 3 ? "等" : ""), draftHeadId);
      cancelEdit();
    } catch (e) { setProblem(saveError(e)); } finally { setSaving(false); }
  };

  return (
    <>
    {!docked && <div ref={panelBackdropRef} className={`backdrop${leaving ? " closing" : ""}`} style={leaving ? { pointerEvents: "none" } : undefined} aria-hidden="true" onClick={() => {
      if (leaving || saving) return;
      // A tap beside the panel does not throw away an edit in progress (R43 D17).
      if (editing) { setProblem("正在修改：先保存或取消，再关闭。"); return; }
      close();
    }} />}
    <div ref={panelRef} className={`panel${docked ? " docked" : ""}${leaving ? " leaving" : ""}`} style={leaving ? { pointerEvents: "none" } : undefined} role={docked ? "complementary" : "dialog"} aria-label="角色">
      <div className="topbar">
        {!docked && <button className="icon-btn" aria-label="关闭" disabled={saving} onClick={close}><Icon name="back" /></button>}
        <div className="title"><h1>{tab === "我" ? "我" : me.name}</h1>{tab !== "我" && <div className="subtitle">{[me.gender, me.age ? `${me.age} 岁` : ""].filter(Boolean).join(" · ")}</div>}</div>
        {!editing && !OWN_EDITOR.includes(tab) && <button className="ghost" disabled={busy} onClick={startEdit}>修改</button>}
      </div>
      <div className="tabs" role="tablist">
        {TABS.map((t) => <button key={t} role="tab" aria-selected={tab === t} disabled={editing && t !== "我"} onClick={() => setTab(t)}>{t}{t === "目标" && activeGoals.length ? ` ${activeGoals.length}` : ""}</button>)}
      </div>
      <div className="panel-body" style={saving ? { pointerEvents: "none" } : undefined}>
        {tab === "我" && (
          <div className="stack">
            <section className="bio-card">
              <div className="bio-head">
                <h2 className="bio-name">{me.name}</h2>
                <span className="muted">{[me.gender, me.age ? `${me.age} 岁` : ""].filter(Boolean).join(" · ")}</span>
                <button className="ghost bio-edit" disabled={busy || editing} onClick={() => setBio(true)}>改小传</button>
              </div>
              {me.identity && <p className="bio-identity">{me.identity}</p>}
              {me.origin && <p className="bio-line"><span>穿越前</span>{me.origin}</p>}
              {me.cheat && <p className="bio-line"><span>金手指</span>{me.cheat}</p>}
              <p className="bio-line"><span>此时此地</span>{now.text}{place ? ` · ${place}` : ""}</p>
            </section>
            {settings?.heroPanelEnabled && <HeroPanel text={me.panel ?? ""} />}
            {editing ? <div className="stack gap-3">
              <label>钱
                <span className="field-line">
                  <input aria-label="钱" inputMode="numeric" value={String(me.stats.money)} onChange={(e) => change((s) => { s.protagonist.stats.money = Number(e.target.value.replace(/\D/g, "").slice(0, 12) || 0); })} />
                  {formatMoney(me.stats.money, era.currency) !== String(me.stats.money) && <span className="field-suffix">{formatMoney(me.stats.money, era.currency)}</span>}
                </span>
              </label>
              {(Object.keys(LEVELS) as Level[]).map((key) => {
                const words = LEVELS[key];
                const at = levelIndex(me.stats[key], words.length);
                return (
                  <div key={key} className="stack gap-2">
                    <span className="field-label">{STAT_LABEL[key]}</span>
                    <div className="segmented level-buttons" role="group" aria-label={STAT_LABEL[key]}>
                      {words.map((w, i) => <button key={w} aria-pressed={at === i} onClick={() => change((s) => {
                        // A word already shown keeps its exact number.
                        if (levelIndex(s.protagonist.stats[key], words.length) !== i) s.protagonist.stats[key] = levelValue(i, words.length);
                      })}>{w}</button>)}
                    </div>
                  </div>
                );
              })}
            </div> : <div className="stat-grid">
              <Stat label="钱" value={formatMoney(me.stats.money, era.currency)} />
              <Stat label="健康" value={level(me.stats.health, LEVELS.health)} n={me.stats.health} tone={me.stats.health >= 70 ? "good" : me.stats.health >= 35 ? "warn" : "bad"} />
              <Stat label="精力" value={level(me.stats.energy, LEVELS.energy)} n={me.stats.energy} tone={me.stats.energy >= 60 ? "good" : me.stats.energy >= 30 ? "warn" : "bad"} />
              <Stat label="名望" value={level(me.stats.fame, LEVELS.fame)} n={me.stats.fame} />
            </div>}
            {me.stats.debt > 0 && <div className="notice">欠债 {formatMoney(me.stats.debt, era.currency)}</div>}
            <div>
              <div className="row between">
                <p className="muted m-0">身上的状况</p>
                {!editing && me.statuses.some((x) => x.name !== "垂危") && <button className="ghost small" disabled={busy} onClick={() => setTidy(true)}>看看哪些已经好了</button>}
              </div>
              {editing ? (
                statusDrafts.length ? statusDrafts.map((s) => (
                  <div className="item-row" key={s._key}>
                    {s.isNew ? <div className="stack grow">
                      <input aria-label="状况名称" placeholder="名称" value={s.name} onChange={(e) => { const v = e.target.value; setStatusDrafts((list) => list.map((x) => (x._key === s._key ? { ...x, name: v } : x))); }} />
                      <input aria-label="状况说明" placeholder="说明" value={s.detail} onChange={(e) => { const v = e.target.value; setStatusDrafts((list) => list.map((x) => (x._key === s._key ? { ...x, detail: v } : x))); }} />
                    </div> : <div className="grow"><b className={s.name === "垂危" ? "status-danger" : undefined}>{s.name}</b><small>{s.detail}</small></div>}
                    <button onClick={() => setStatusDrafts((list) => list.filter((x) => x._key !== s._key))}>去掉</button>
                  </div>
                )) : <p className="muted mt-2 mb-0">无</p>
              ) : (
                me.statuses.length ? me.statuses.map((s, i) => (
                  <div className="item-row" key={`${s.name}-${i}`}>
                    <div className="grow"><b className={s.name === "垂危" ? "status-danger" : undefined}>{s.name}</b><small>{s.detail}</small></div>
                    {s.name === "垂危" && <span className="tag tag-loss">危重</span>}
                  </div>
                )) : <p className="muted mt-2 mb-0">无</p>
              )}
              {editing && <button className="mt-2" onClick={() => { setProblem(null); setStatusDrafts((list) => [...list, { _key: `new-${++nextStatusKey.current}`, name: "", detail: "", sinceMinute: state.time.elapsedMinutes, isNew: true }]); }}><Icon name="plus" size={18} />添加状况</button>}
            </div>
            {problem && <p className="notice m-0">{problem}</p>}
          </div>
        )}
        {tab === "行囊" && <div className="stack">
          {me.items.length ? me.items.map((i, index) => (
            <button key={`${i.name}-${index}`} className="item-row codex-item" disabled={busy} onClick={() => setItem({ item: i })}>
              <div className="grow"><b>{i.name}</b>{i.note && <small>{i.note}</small>}{i.place && <small>放在{i.place}</small>}</div>
              <span className="item-count">{quantityText(i)}</span>
            </button>
          )) : <EmptyVignette kind="empty-satchel" title="行囊空空" hint="旅途中得来的器物、书信与凭据都会收在这里。" compact />}
          <button disabled={busy} onClick={() => setItem({ item: null })}><Icon name="plus" size={18} />添加物品</button>
        </div>}
        {tab === "我" && <KnowledgeRecords worldId={worldId} headId={headId} person={{ id: "protagonist", name: me.name, aliases: me.aliases }} busy={busy} onSaved={onContinuitySaved} />}
        {tab === "人物" && <People worldId={worldId} headId={headId} lineId={lineId} path={path} captureReading={captureReading} onJumpNode={onJumpNode} onContinuitySaved={onContinuitySaved} onClosePanel={!docked ? onClose : undefined} state={state} era={era} busy={busy} onSave={onSave} />}
        {tab === "记事" && <Journal onContinuitySaved={onContinuitySaved} worldId={worldId} headId={headId} lineId={lineId} path={path} captureReading={captureReading} chapterEvery={chapterEvery} busy={busy} state={state} era={era} onSave={onSave} />}
        {tab === "设定" && <Codex worldId={worldId} state={state} era={era} headId={headId} path={path} busy={busy} onSave={onSave} onOpenStory={onOpenStory} onOrganize={onOrganize} />}
        {tab === "目标" && <Goals state={state} era={era} headId={headId} path={path} busy={busy} onSave={onSave} />}
      </div>
      {editing && <div className="dock row between">
        <button disabled={saving} onClick={cancelEdit}>取消</button>
        <button className="primary" disabled={saving || busy} onClick={() => void save()}>{busy ? "等这段写完" : "保存修改"}</button>
      </div>}
      {bio && <BioSheet state={state} headId={headId} onClose={() => setBio(false)} onSave={onSave} />}
      {tidy && <StatusTidySheet worldId={worldId} headId={headId} onClose={() => setTidy(false)} onSave={onSave} />}
      {item && <ItemSheet item={item.item} state={state} headId={headId} onClose={() => setItem(null)} onSave={onSave} />}
    </div>
    </>
  );
}
