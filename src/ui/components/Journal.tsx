// The 记事 tab of the character panel (PLAN §4.5): chapter summaries on the
// current path, the turns not yet in a chapter, what happened in each turn,
// the world's great events and how this world's history has changed (R05-T004).
import { useEffect, useRef, useState } from "react";
import type { TurnRecord } from "../../engine/state/apply";
import { headFollowsUpkeep } from "../../engine/writing/assist";
import type { Chapter, StoryNode, TimelineEvent, WorldState } from "../../engine/types";
import { useApp } from "../app/context";
import { Sheet } from "./Sheet";
import { ThreadsSection } from "./Continuity";
import { EmptyVignette } from "./ChineseArt";
import { Icon } from "./Icon";
import { NovelExportSheet } from "./NovelExportSheet";
import type { EraContext } from "../../engine/era";
import type { GameClock } from "../../engine/calendar/clock";
import { monthLabel, readDate } from "../../engine/calendar/date";
import { rejectedReason } from "../../engine/game";
import { placeEvent } from "../../engine/timeline";

interface Row { chapter: Chapter; n: number; from: number; to: number; turns: StoryNode[] }

/** "第 3 回合：……" from the turn's own record. */
function logLine(node: StoryNode, n: number): string {
  const log = (node.record as { log?: unknown } | null)?.log;
  return `第 ${n} 回合：${typeof log === "string" && log.trim() ? log.trim() : node.actionText || "（继续）"}`;
}

function ChapterSheet({ row, worldId, onClose, onChanged }: { row: Row; worldId: string; onClose: () => void; onChanged: () => void }) {
  const { game, toast, ask } = useApp();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(row.chapter.title);
  const [gist, setGist] = useState(row.chapter.gist);
  const [summary, setSummary] = useState(row.chapter.summary);
  const [busy, setBusy] = useState(false);
  const c = row.chapter;

  const save = async () => {
    setBusy(true);
    try {
      await game.repo.updateChapter(c.id, { title: title.trim(), gist: gist.trim() || c.gist, summary: summary.trim() || c.summary, edited: true });
      onChanged();
      onClose();
    } finally { setBusy(false); }
  };
  const rewrite = async () => {
    if (c.edited && !await ask({ title: "重写这一章的摘要？", message: "会换掉你改过的摘要。", confirm: "重写" })) return;
    setBusy(true);
    try {
      const next = await game.rewriteChapter(worldId, c.id);
      if (!next) { toast("这次没写出来，稍后再试"); return; }
      onChanged();
      onClose();
    } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!await ask({ title: "删除这一章的摘要？", message: "这几回合以后会重新写成一章。", confirm: "删除", danger: true })) return;
    setBusy(true);
    try {
      await game.repo.deleteChapter(c.id);
      onChanged();
      onClose();
    } catch (e) {
      toast(rejectedReason(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={`第 ${row.n} 章 · ${c.title}`} onClose={onClose}>
      {editing ? <div className="stack gap-10">
        <label>标题<input value={title} onChange={(e) => setTitle(e.target.value)} className={title.trim() ? "" : "wanted"} /></label>
        {!title.trim() && <p className="field-hint warn m-0">标题不能空着，写几个字概括这一章。</p>}
        <label>一句话梗概（更早的章节只交给 AI 这一句）<input value={gist} onChange={(e) => setGist(e.target.value)} /></label>
        <label>摘要<textarea rows={8} value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
        <div className="row">
          <button disabled={busy} onClick={() => setEditing(false)}>取消</button>
          <button className="primary grow" disabled={busy || !title.trim()} onClick={() => void save()}>保存</button>
        </div>
      </div> : <div className="stack gap-10">
        <p className="muted m-0">第 {row.from}～{row.to} 回合 · {c.edited ? "你改过" : "AI 写的"}{c.stale ? (c.edited ? " · 正文后来改过，可以点“重写”按现在的正文更新" : " · 正文改过，摘要会在下一段写好后自动更新") : ""}</p>
        <p className="codex-text m-0">{c.summary}</p>
        {row.turns.length > 0 && <details>
          <summary className="muted">这一章每回合发生了什么</summary>
          <div className="stack gap-1 mt-2">{row.turns.map((t, i) => <small key={t.id} className="muted">{logLine(t, row.from + i)}</small>)}</div>
        </details>}
        <div className="row">
          <button className="danger-text" disabled={busy} onClick={() => void remove()}>删除</button>
          <button disabled={busy} onClick={() => void rewrite()}>{busy ? "正在写…" : "重写"}</button>
          <button className="primary grow" disabled={busy} onClick={() => setEditing(true)}>修改</button>
        </div>
      </div>}
    </Sheet>
  );
}

type Save = (patch: TurnRecord, summary: string, expectedHeadId?: string) => Promise<void>;

/**
 * The CE year an edited event keeps. The AI organizer gives one for a date in
 * another reign (至德元载 in a 天宝 world), which the written date alone cannot
 * be counted from; it stays while the reign stays and moves with the year.
 */
export function keptCeYear(event: TimelineEvent | null, text: string, clock: GameClock): number | undefined {
  if (event?.ceYear == null) return undefined;
  const before = readDate(event.date, clock.rules);
  const after = readDate(text.trim(), clock.rules);
  if (!before || !after || after.ceYear != null || before.era !== after.era) return undefined;
  return event.ceYear + (after.year - before.year);
}

export type TimelineUpkeepSync =
  | { kind: "safe"; targetEvent: TimelineEvent | null }
  | { kind: "modified"; latestEvent: TimelineEvent }
  | { kind: "removed" };

export function sameTimelineEvent(a: TimelineEvent, b: TimelineEvent | undefined): boolean {
  return (
    !!b &&
    a.id === b.id &&
    a.title === b.title &&
    a.date === b.date &&
    a.kind === b.kind &&
    a.atMinute === b.atMinute &&
    (a.ceYear ?? null) === (b.ceYear ?? null)
  );
}

/**
 * Checks whether advancing `expectedHeadId` across a background AI `upkeep` edit is safe for an
 * open `EventSheet`, or whether `upkeep` modified/removed the exact same timeline event (R43 D12).
 */
export function resolveTimelineUpkeepSync(
  openEvent: TimelineEvent | null,
  liveTimeline: TimelineEvent[],
): TimelineUpkeepSync {
  if (!openEvent) return { kind: "safe", targetEvent: null };
  const byId = liveTimeline.find((e) => e.id === openEvent.id);
  if (sameTimelineEvent(openEvent, byId)) {
    return { kind: "safe", targetEvent: byId! };
  }
  const latest = byId ?? liveTimeline.find((e) => e.title === openEvent.title) ?? null;
  return latest ? { kind: "modified", latestEvent: latest } : { kind: "removed" };
}

function EventSheet({
  event,
  others,
  era,
  headId,
  liveHeadId,
  conflict,
  onAcceptLatest,
  onClose,
  onSave,
}: {
  event: TimelineEvent | null;
  others: TimelineEvent[];
  era: EraContext;
  headId: string;
  liveHeadId: string;
  conflict: Exclude<TimelineUpkeepSync, { kind: "safe" }> | null;
  onAcceptLatest: (latest: TimelineEvent) => void;
  onClose: () => void;
  onSave: Save;
}) {
  const { toast, ask } = useApp();
  const [editing, setEditing] = useState(!event);
  const [date, setDate] = useState(event?.date ?? "");
  const [title, setTitle] = useState(event?.title ?? "");
  const [kind, setKind] = useState<TimelineEvent["kind"]>(event?.kind ?? "可变");
  const [saving, setSaving] = useState(false);
  const run = async (patch: TurnRecord, summary: string, targetHeadId = headId) => {
    setSaving(true);
    try { await onSave(patch, summary, targetHeadId); onClose(); } catch (e) { toast(rejectedReason(e)); } finally { setSaving(false); }
  };
  // The date is checked while typing, so a date the game cannot count is never saved silently (AUDIT_V4_FUNCTION F9).
  const clean = title.trim();
  const ceYear = keptCeYear(event, date, era.clock);
  const placement = date.trim() ? placeEvent(era.clock, { date, title: clean, kind, ceYear }) : null;
  const placed = placement && placement.atMinute !== null ? { label: placement.date, atMinute: placement.atMinute } : null;
  const conflictTargetId = conflict?.kind === "modified" ? conflict.latestEvent.id : undefined;
  const taken = !!clean && others.some((e) => e.title === clean && e.id !== event?.id && e.id !== conflictTargetId);
  const unchanged = !conflict && !!event && placed?.label === event.date && clean === event.title && kind === event.kind;
  const save = async () => {
    if (!placed || !clean) return;
    const add = { op: "add" as const, date: date.trim(), title: clean, kind, ...(event?.source ? { source: event.source } : {}), ...(ceYear != null ? { ceYear } : {}) };
    if (!event) {
      await run({ timeline: [add] }, `添加大事：${clean}`);
      return;
    }
    if (conflict) {
      const msg =
        conflict.kind === "modified"
          ? `后台整理刚刚把这条大事更新为“${conflict.latestEvent.date} · ${conflict.latestEvent.title}（${conflict.latestEvent.kind}）”。确定按你现在的修改覆盖吗？`
          : "后台整理刚刚移除了这条大事。确定仍按你现在的修改重新保存吗？";
      if (!(await ask({ title: "覆盖后台整理的更新？", message: msg, confirm: "按我改的保存" }))) return;
      const removeOps = [
        { op: "remove" as const, id: event.id },
        ...(conflict.kind === "modified" && conflict.latestEvent.id !== event.id
          ? [{ op: "remove" as const, id: conflict.latestEvent.id }]
          : []),
      ];
      await run({ timeline: [...removeOps, add] }, `修改大事：${clean}`, liveHeadId);
      return;
    }
    await run({ timeline: [{ op: "remove", id: event.id }, add] }, `修改大事：${clean}`);
  };
  const conflictBanner = conflict && (
    <div className="stack gap-1">
      <p className="field-hint warn m-0">
        {conflict.kind === "modified"
          ? `后台整理刚刚更新了这条大事（现为：${conflict.latestEvent.date} · ${conflict.latestEvent.title} · ${conflict.latestEvent.kind}）。`
          : "后台整理刚刚移除了这条大事。"}
      </p>
      {conflict.kind === "modified" && (
        <button
          type="button"
          className="ghost small start"
          disabled={saving}
          onClick={() => {
            const latest = conflict.latestEvent;
            setDate(latest.date);
            setTitle(latest.title);
            setKind(latest.kind);
            onAcceptLatest(latest);
          }}
        >
          用最新整理的内容
        </button>
      )}
    </div>
  );
  if (event && !editing) return (
    <Sheet title={event.title} onClose={onClose}>
      <div className="stack gap-10">
        {conflictBanner}
        <p className="muted m-0">{event.date} · {event.kind === "固定" ? "固定：不管你做什么都会发生" : "可变：你的行动可能改变它"}{event.source === "卡组" ? " · 来自内置卡组" : event.source === "AI" ? " · AI 整理" : ""}</p>
        {event.atMinute === null && <p className="field-hint warn">这个日期换算不了，时间到了不会提醒。点“修改”换个写法。</p>}
        <div className="row">
          <button className="danger-text" disabled={saving} onClick={() => void (async () => {
            if (conflict?.kind === "modified") {
              if (!(await ask({ title: "删除这条刚更新的大事？", message: `后台整理刚刚把它更新为“${conflict.latestEvent.date} · ${conflict.latestEvent.title}”。仍要删除吗？`, confirm: "删除", danger: true }))) return;
              const ids = new Set([event.id, conflict.latestEvent.id]);
              await run({ timeline: [...ids].map((id) => ({ op: "remove" as const, id })) }, `删除大事：${event.title}`, liveHeadId);
              return;
            }
            if (conflict?.kind === "removed") {
              onClose();
              return;
            }
            await run({ timeline: [{ op: "remove", id: event.id }] }, `删除大事：${event.title}`);
          })()}>从年表删除</button>
          <button className="primary grow" disabled={saving} onClick={() => setEditing(true)}>修改</button>
        </div>
      </div>
    </Sheet>
  );
  const example = era.clock.date ? monthLabel(era.clock.date, era.clock.rules).replace(/\s+/g, "") : "天宝九载十月";
  return (
    <Sheet title={event ? "修改大事" : "添加大事"} onClose={onClose}>
      <div className="stack gap-10">
        {conflictBanner}
        {!event && <p className="muted m-0">史书上记载、或你想让它发生的大事。游戏时间到了，回合下会提醒，AI 也会知道。</p>}
        <label>日期（年号、年份和月份）<input value={date} onChange={(e) => setDate(e.target.value)} placeholder={`如：${example}`} className={date.trim() && !placed ? "wanted" : ""} /></label>
        {!era.clock.date ? <p className="field-hint warn m-0">这个世界还没有开局日期，大事没法按时提醒。先在“此时此地 → 修改纪年与货币”里填开局日期。</p>
          : date.trim() && <p className={`field-hint m-0${placed ? "" : " warn"}`}>{placed
          ? `${placed.label}${placed.atMinute < 0 ? "，在开局之前" : placed.atMinute <= 0 ? "" : `，从开局算起约 ${Math.max(1, Math.round(placed.atMinute / 1440))} 天后`}`
          : `换算不了。写成“${example}”这样：年号、第几年、几月。`}</p>}
        <label>发生什么<input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：杨钊请改名，玄宗赐名国忠" /></label>
        {taken && <p className="field-hint warn m-0">年表里已经有这件事了。</p>}
        <div className="segmented">
          {(["固定", "可变"] as const).map((k) => <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{k === "固定" ? "固定（一定发生）" : "可变（能被改变）"}</button>)}
        </div>
        <div className="row">
          {event && <button disabled={saving} onClick={() => setEditing(false)}>取消</button>}
          <button className="primary grow" disabled={saving || !placed || !clean || taken || unchanged} onClick={() => void save()}>{event ? "保存" : "添加"}</button>
        </div>
      </div>
    </Sheet>
  );
}

export function Journal({ worldId, headId, lineId, path, captureReading, chapterEvery, busy, state, era, onSave, onContinuitySaved }: {
  worldId: string; headId: string; lineId?: string; path?: Pick<StoryNode, "id" | "kind" | "meta">[]; captureReading?: () => void; chapterEvery: number; busy: boolean; state: WorldState; era: EraContext; onSave: Save; onContinuitySaved?: () => void | Promise<void>;
}) {
  const { game, push, toast } = useApp();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [pending, setPending] = useState<{ from: number; turns: StoryNode[] }>({ from: 1, turns: [] });
  const [open, setOpen] = useState<Row | null>(null);
  const [writing, setWriting] = useState(false);
  const [event, setEvent] = useState<{ event: TimelineEvent | null } | null>(null);
  const [expectedHeadId, setExpectedHeadId] = useState(headId);
  const [upkeepConflict, setUpkeepConflict] = useState<Exclude<TimelineUpkeepSync, { kind: "safe" }> | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const now = state.time.elapsedMinutes;
  const timeline = state.timeline ?? [];
  const openEventRef = useRef(event);
  openEventRef.current = event;
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const prevAnchor = useRef({ worldId, headId });
  useEffect(() => {
    const prev = prevAnchor.current;
    if (prev.worldId === worldId && prev.headId === headId) return;
    prevAnchor.current = { worldId, headId };
    if (prev.worldId !== worldId) {
      setExpectedHeadId(headId);
      setUpkeepConflict(null);
      setEvent(null);
      return;
    }
    const applyUpkeepAdvance = () => {
      const currentOpen = openEventRef.current;
      if (!currentOpen) {
        setExpectedHeadId(headId);
        setUpkeepConflict(null);
        return;
      }
      const sync = resolveTimelineUpkeepSync(currentOpen.event, timelineRef.current);
      if (sync.kind === "safe") {
        setExpectedHeadId(headId);
        setUpkeepConflict(null);
      } else {
        setUpkeepConflict(sync);
      }
    };
    const resetEventSheet = () => {
      setExpectedHeadId(headId);
      setUpkeepConflict(null);
      setEvent(null);
    };
    if (path) {
      if (headFollowsUpkeep(path, prev.headId, headId)) {
        applyUpkeepAdvance();
      } else {
        resetEventSheet();
      }
      return;
    }
    let live = true;
    void game.repo.path(headId).then((loadedPath) => {
      if (!live) return;
      if (headFollowsUpkeep(loadedPath, prev.headId, headId)) {
        applyUpkeepAdvance();
      } else {
        resetEventSheet();
      }
    }).catch(() => {
      if (live) resetEventSheet();
    });
    return () => { live = false; };
  }, [game.repo, worldId, headId, path]);

  const load = async () => {
    const [chapters, path] = await Promise.all([game.repo.chaptersOnPath(worldId, headId), game.repo.path(headId)]);
    const turns = path.filter((n) => n.kind === "turn" && n.status !== "interrupted");
    const number = new Map(path.filter((n) => n.kind === "turn").map((n, i) => [n.id, i + 1]));
    const next: Row[] = chapters.map((chapter, i) => {
      const from = number.get(chapter.firstNodeId) ?? 1;
      const to = number.get(chapter.lastNodeId) ?? from;
      return { chapter, n: i + 1, from, to, turns: turns.filter((t) => (number.get(t.id) ?? 0) >= from && (number.get(t.id) ?? 0) <= to) };
    });
    const done = next.at(-1)?.to ?? 0;
    setRows(next);
    setPending({ from: done + 1, turns: turns.filter((t) => (number.get(t.id) ?? 0) > done) });
  };
  useEffect(() => { void load(); }, [worldId, headId]);
  // A chapter written in the background shows up here too.
  useEffect(() => game.subscribe((id) => { if (id === worldId) void load(); }), [worldId, headId]);

  const writeNow = async () => {
    setWriting(true);
    try {
      const chapter = await game.writeChapter(worldId);
      if (!chapter) toast("这次没写出来，稍后再试");
      await load();
    } finally { setWriting(false); }
  };

  if (!rows) return null;
  const to = pending.from + pending.turns.length - 1;
  return (
    <div className="stack">
      <div className="row wrap gap-1">
        <button type="button" className="ghost small grow" onClick={() => { captureReading?.(); push({ name: "reader", worldId, lineId }); }}>
          <Icon name="book-open" size={16} />小说模式精读
        </button>
        <button type="button" className="ghost small grow" onClick={() => setExportOpen(true)}>
          <Icon name="download" size={16} />导出成小说
        </button>
      </div>
      <ThreadsSection worldId={worldId} headId={headId} busy={busy} onSaved={onContinuitySaved} />
      {rows.length ? rows.map((row) => (
        <button key={row.chapter.id} className="item-row codex-item" disabled={busy} onClick={() => setOpen(row)}>
          <div className="grow">
            <b>第 {row.n} 章 · {row.chapter.title}</b>
            <small>{row.chapter.gist}</small>
          </div>
          <span className="person-side"><small>第 {row.from}～{row.to} 回合</small></span>
        </button>
      )) : <EmptyVignette kind="blank-bamboo" title="还没有写下章回摘要" hint={chapterEvery ? `每过 ${chapterEvery} 回合，AI 会把这段剧情整理成一章摘要，帮它记住更早的事。` : "自动写章节摘要已关闭，可以手动把最近的回合写成一章。"} compact />}
      {pending.turns.length > 0 && <section className="stack gap-2">
        <b>本章进行中 · 第 {pending.from}～{to} 回合</b>
        {pending.turns.map((t, i) => <small key={t.id} className="muted">{logLine(t, pending.from + i)}</small>)}
        <button className="ghost start" disabled={busy || writing} onClick={() => void writeNow()}>{writing ? "正在写…" : `把第 ${pending.from}～${to} 回合写成一章`}</button>
      </section>}
      {state.era.mode !== "free" && <section className="stack gap-1">
        <div className="row between">
          <b>天下大事</b>
          <button className="ghost" aria-label="添加大事" disabled={busy} onClick={() => { setExpectedHeadId(headId); setUpkeepConflict(null); setEvent({ event: null }); }}><Icon name="plus" size={18} />添加</button>
        </div>
        {timeline.length ? timeline.map((e) => (
          <button key={e.id} className="item-row codex-item" disabled={busy} style={e.atMinute !== null && e.atMinute <= now ? { opacity: 0.7 } : undefined} onClick={() => { setExpectedHeadId(headId); setUpkeepConflict(null); setEvent({ event: e }); }}>
            <div className="grow"><b>{e.title}</b><small>{e.date}{e.atMinute === null ? "（日期换算不了，不会提醒）" : e.atMinute < 0 ? " · 开局之前" : e.atMinute <= now ? " · 已到" : ""}</small></div>
            <span className="tag">{e.kind}</span>
          </button>
        )) : <p className="muted m-0">这个世界还没有年表。可以把史书上的大事加进来，时间到了会提醒。</p>}
      </section>}
      {state.era.mode !== "free" && state.deviations.length > 0 && <section className="stack gap-1">
        <b>历史偏离</b>
        {state.deviations.map((d, i) => <small key={i} className="muted">{d}</small>)}
      </section>}
      {open && <ChapterSheet row={open} worldId={worldId} onClose={() => setOpen(null)} onChanged={() => void load()} />}
      {event && (
        <EventSheet
          event={event.event}
          others={timeline}
          era={era}
          headId={expectedHeadId}
          liveHeadId={headId}
          conflict={upkeepConflict}
          onAcceptLatest={(latest) => {
            setEvent({ event: latest });
            setExpectedHeadId(headId);
            setUpkeepConflict(null);
          }}
          onClose={() => {
            setUpkeepConflict(null);
            setEvent(null);
          }}
          onSave={onSave}
        />
      )}
      {exportOpen && <NovelExportSheet worldId={worldId} lineId={lineId} onClose={() => setExportOpen(false)} />}
    </div>
  );
}
