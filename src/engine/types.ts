// Core game types. See docs/PLAN_V3.md §6.
import type { CalendarRules, GameDate } from "./calendar/date";
import type { ClockAnchor, ElapsedClockAnchor } from "./calendar/clock";
import type { FortuneMode } from "./fortune";

/**
 * do/say: the protagonist acts; write: the player writes narrative directly; direct: instruction to the narrator;
 * skip: "过些日子", time passes until the span ends or something needs the player (R05-T001).
 */
export type ActionMode = "do" | "say" | "write" | "direct" | "continue" | "skip";
export type NodeKind = "opening" | "turn" | "fastforward" | "edit";
export type NodeStatus = "ok" | "interrupted" | "no_record";
export type Attitude = "仇视" | "敌意" | "冷淡" | "一般" | "友善" | "亲近" | "生死之交";
export type GoalStatus = "进行中" | "完成" | "失败" | "放弃";
export type Difficulty = "宽松" | "标准" | "残酷";
export type Intensity = "含蓄" | "写实" | "浓烈";
/** @deprecated Legacy opening drafts only; ignored by the execution core. */
export type ExecutionMode = "classic" | "agent";

export interface FactCitation {
  bookId: string; section: number; chunk: number; quote: string; title: string;
  start?: number; end?: number; page?: number;
}
export interface FactProvenance {
  id: string;
  detail: string;
  origin: "source" | "player" | "branch" | "ai" | "correction" | "legacyUnknown";
  citations: FactCitation[];
  nodeId?: string;
  supersedes?: string[];
}

export interface Item {
  name: string;
  quantity: number;
  unit: string;
  place: string | null; // null = carried
  note: string;
}

export interface Status {
  name: string;
  detail: string;
  sinceMinute: number;
}

export interface Person {
  id: string;
  name: string;
  aliases: string[];
  role: string;
  attitude: Attitude;
  alive: boolean;
  /** The latest news of this person (近况); each turn's record replaces it. */
  notes: string;
  /**
   * 来历: who they are to the protagonist, kept when later notes replace the
   * first one (eval H: a backstory like “早年受主角相救” was overwritten by
   * “暗中送药送粮” and forgotten). Absent until the notes first change.
   */
  origin?: string;
  lastSeenMinute: number | null;
}

/** A place card of the 设定集 (D121); the ledger creates one whenever the protagonist arrives somewhere new. */
export interface Place {
  id: string;
  name: string;
  /** Other names that bring the card into context. */
  aliases?: string[];
  description: string;
  /** Who wrote the description, as for cards; absent for places the ledger created. */
  source?: Card["source"];
}

export interface Goal {
  id: string;
  name: string;
  /** 心愿 are the player's own; the narrator may open chances but never fulfils them alone. */
  kind: "主线" | "支线" | "心愿";
  /** The latest progress, as the prompt shows it. */
  progress: string;
  status: GoalStatus;
  /** Game minutes when it began and ended, and how it went in between (R05-T003). */
  startedMinute?: number;
  endedMinute?: number;
  steps?: { minute: number; text: string }[];
}

export type CardKind = "时代" | "势力" | "物品" | "设定";

/**
 * A card of the 设定集 (PLAN §4.14, D121). People and places are cards too but
 * keep their own lists. A world has at most one 时代 card, always in context;
 * the others come in when their name or a key appears in recent text.
 */
export interface Card {
  id: string;
  kind: CardKind;
  name: string;
  /** Other names that bring the card into context. */
  keys: string[];
  content: string;
  /** 卡组: copied from a built-in pack; AI: drafted by the model; 玩家: written by the player. */
  source?: "卡组" | "AI" | "玩家";
  /** 常驻 (R44 G5): player-pinned world rule cards stay in the stable system prefix even when not named in recent prose. */
  pinned?: boolean;
}

/** One great event of the world's timeline (R05-T004). */
export interface TimelineEvent {
  id: string;
  /** As written, month precision: "天宝九载 十月". */
  date: string;
  /** Game minutes after the start when it happens; negative for history before the start, null when it could not be placed. */
  atMinute: number | null;
  title: string;
  /** 固定 happens whatever the player does; 可变 is what the books say, and the story may change it. */
  kind: "固定" | "可变";
  source?: "卡组" | "AI" | "玩家";
  /** The CE year the organizer gave, so a date in another reign can still be counted from the start. */
  ceYear?: number;
}

/** A chapter summary (R04-T003); used only while its last node is on the current path. */
export interface Chapter {
  id: string;
  worldId: string;
  firstNodeId: string;
  lastNodeId: string;
  title: string;
  /** One line, for older chapters in the recap. */
  gist: string;
  summary: string;
  model: string | null;
  promptVersion: string | null;
  /** The player changed it; it is not rewritten automatically. */
  edited: boolean;
  /** A passage in it was edited after it was summarized (D183): waits to be summarized again. */
  stale?: boolean;
  createdAt: string;
}

export interface Protagonist {
  /** Player-written facts, snapshot-scoped so branch/undo never leaks later abilities. */
  panel?: string;
  name: string;
  aliases: string[];
  age: number | null;
  gender: string;
  identity: string;
  origin: string; // who the player was before the transmigration
  cheat: string;
  stats: { money: number; debt: number; health: number; energy: number; fame: number };
  statuses: Status[];
  items: Item[];
}

export interface WorldState {
  source?: import("./sources/types").SourceBinding | null;
  facts?: FactProvenance[];
  /** 2 from D121: the era card lives in `cards`; version 1 saves get it from their pack. */
  version: 1 | 2;
  /**
   * date: the date at minute 0 (D119), null when the opening gave none, absent in old saves;
   * start: how that date reads ("天宝七载 冬月十七", or the opening's own words such as "中平元年秋");
   * startHour: hour of day at minute 0.
   */
  time: { start: string; date?: GameDate | null; startHour?: number; elapsedMinutes: number; anchor?: ClockAnchor | null; elapsedAnchor?: ElapsedClockAnchor | null };
  placeId: string | null;
  protagonist: Protagonist;
  people: Person[];
  places: Place[];
  cards: Card[];
  goals: Goal[];
  /** packId is null for free-form worlds; currency may be set by the opening. */
  era: {
    /** Display/context projection of the world's mode; absent in legacy history saves. */
    mode?: "history" | "free";
    clockStyle?: "era" | "elapsed";
    /** Display only; missing keeps the original default for clockStyle. */
    timeStyle?: "24h" | "shichen";
    /** The built-in pack the world started from; a record only, the world's own copy rules. */
    packId: string | null;
    currency?: { units: { name: string; value: number }[]; aliases?: Record<string, string> };
    /** Era names and calendar style; absent in old saves, which fall back to the pack. */
    calendar?: CalendarRules;
  };
  deviations: string[];
  /** Names of cards and places the player deleted; the AI does not propose them again (D122). */
  dismissed?: string[];
  /** The world's great events (R05-T004); absent in old saves. */
  timeline?: TimelineEvent[];
  /** 剧本 and 挑战 (R14); absent in ordinary worlds and old saves. */
  script?: Script | null;
  challenge?: Challenge | null;
}

/** Who plays the protagonist (R14): the player, or the AI while the player directs (旁观). */
export type Pilot = "player" | "ai";

export interface ScriptBeat {
  id: string;
  /** What happens in this beat, as the player wrote it. */
  text: string;
  status: "todo" | "done" | "skipped";
  /** Game minute when it was played or skipped. */
  endedMinute?: number;
}

/** 剧本 (R14): kept in each node's snapshot, so branches have their own. The current beat is the first one still todo. */
export interface Script {
  /** 主线, one sentence; may be empty. */
  line: string;
  beats: ScriptBeat[];
  /** The ending the player wants; may be empty. */
  ending: string;
  /** gentle 顺其自然; firm 紧扣大纲 (a story that strays is brought back by plausible people and events). */
  steer: "gentle" | "firm";
}

/** 挑战 (R14): kept in each node's snapshot. */
export interface Challenge {
  goal: string;
  /** The limit as the player wrote it ("三个月"); empty for none. */
  limit: string;
  /** Game minute when the limit runs out, counted from minute 0; null without a limit (or one that gives no span). */
  deadlineMinute: number | null;
  /** What makes it fail; may be empty. */
  failIf: string;
  /** The latest progress, one sentence. */
  progress: string;
  status: "active" | "won" | "lost" | "abandoned";
  startedMinute: number;
  endedMinute?: number;
  /** How it ended, one sentence: the narrator's reason, or “期限已到”. */
  outcome?: string;
  /** Turns played while it lasted, for the end card. */
  turns?: number;
}

export type Perspective = "你" | "我" | "他";

export interface WorldEpilogue {
  text: string;
  seal: string;
  headId: string;
  lineId: string;
  createdAt: string;
  model?: string | null;
  promptVersion: string;
}

export interface WorldSettings {
  /** Existing saves remain historical; new free worlds use their own premise. */
  mode?: "history" | "free";
  clockStyle?: "era" | "elapsed";
  timeStyle?: "24h" | "shichen";
  /** Player-written reference, never a calculated cultivation/level system. */
  heroPanelEnabled?: boolean;
  heroPanel?: string;
  /** The story premise the player wrote (or a template filled in); in every prompt. */
  premise: string;
  /** Facts the narrator must always keep in mind (Plot Essentials), one per line. */
  essentials: string;
  /** Extra instructions to the narrator, written by the player. */
  rules: string;
  perspective: Perspective;
  length: "短" | "中" | "长";
  choiceCount: number;
  style: "白话" | "半文半白";
  difficulty: Difficulty;
  intensity: { violence: Intensity; romance: Intensity; darkness: Intensity };
  directive: string;
  /** Let the auxiliary model keep the 设定集 up to date every few turns (R04-T001, D122). */
  autoUpkeep: boolean;
  /** Turns per chapter summary; 0 turns automatic summaries off (R04-T003). */
  chapterEvery: number;
  /** How much the hidden roll counts: 有影响 / 只作参考 / 关 (R11-T008); old worlds without it behave as "hint". */
  fortune: FortuneMode;
  /** Remind the narrator of era words it should not have used (R07-T002); switchable since R11-T008. */
  tabooHints: boolean;
  /** 旁观 (R14); absent means "player". A world setting that can change at any time. */
  pilot?: Pilot;
  /** Generation tier (R29, D161); absent plays at 标准. */
  depth?: "fast" | "standard" | "deep";
  /** 写完这一局 (R44 D4): player-triggered 列传 epilogue & 完 seal; cleared automatically if play continues on that route. */
  epilogue?: WorldEpilogue | null;
}

export const DEFAULT_SETTINGS: WorldSettings = {
  premise: "",
  essentials: "",
  rules: "",
  perspective: "你",
  length: "中",
  choiceCount: 3,
  style: "白话",
  difficulty: "标准",
  intensity: { violence: "写实", romance: "写实", darkness: "写实" },
  directive: "",
  autoUpkeep: true,
  chapterEvery: 12,
  fortune: "hint",
  tabooHints: true,
  depth: "standard",
};

export interface World {
  id: string;
  title: string;
  eraId: string;
  currentLineId: string | null;
  settings: WorldSettings;
  createdAt: string;
  updatedAt: string;
  playedAt: string;
  archived: boolean;
}

/** A node as shown in the story stream (no state snapshot). */
export interface StoryNode {
  id: string;
  worldId: string;
  parentId: string | null;
  lastChildId: string | null;
  seq: number;
  kind: NodeKind;
  actionMode: ActionMode | null;
  actionText: string | null;
  directorNote: string | null;
  narrative: string;
  record: unknown;
  choices: string[];
  status: NodeStatus;
  rewritten: boolean;
  fate: string | null;
  meta: Record<string, unknown>;
  createdAt: string;
}

/** A 要点 remembered from a passage; it applies while its origin is on the current path (D106). */
export interface Pin {
  id: string;
  worldId: string;
  originNodeId: string;
  text: string;
  createdAt: string;
}

export interface Line {
  id: string;
  worldId: string;
  name: string;
  nodeId: string;
  kind: "line" | "bookmark";
  autoNamed: boolean;
  archived: boolean;
  createdAt: string;
  /** In the trash since then (R06-T001); purged after 30 days. */
  deletedAt: string | null;
}
