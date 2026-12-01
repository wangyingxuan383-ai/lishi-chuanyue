import { normalizeContinuity, remapContinuity } from "./continuity";
// One world as a single JSON file (R08-T001): every node with its state, the
// lines and bookmarks, the pins and the chapters. Import checks the whole file
// before touching the database and writes it in one transaction; a world that
// is already there is either replaced or kept, with the import saved as a new
// world under fresh ids.
import { cleanReadablePi, cleanSource } from "./pi-readable";
import type { Json, Platform, Row, SqlStatement } from "../platform";
import { newId, type Repo } from "./db/repo";
import { checkChallenge, checkScript } from "./modes";
import { bookStatements, chunksOf, getBook } from "./sources/library";
import { validBinding, type SourceBook, type AnalysisJob, type BookSection } from "./sources/types";
import { sourceAnalysisResult, structuredSourceAnalysis } from "./sources/facts";
import { listNotes, listStoryNotes, type CanonNote, type NoteOutline } from "./sources/notes";

export const ARCHIVE_FORMAT = "lishi-world";
// v7 preserves formal provenance and readable Pi history. Imported
// task summaries are read-only; credentials, unfinished runs and undo images
// stay on the device that owns the execution.
// v8 adds 本局札记 (storyNotes).
// Old readers reject newer versions rather than silently losing their meaning.
export const ARCHIVE_VERSION = 8;

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;

function truncateCodePointsSafe(input: string, maxCodePoints: number): string {
  let count = 0;
  let out = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (count >= maxCodePoints) break;
    out += ch;
    count++;
  }
  return out;
}

/** Strips path separators, Windows/Android illegal characters, control characters, lone surrogates and reserved device stems. */
export function sanitizeArchiveFileTitle(title: string): string {
  const cleaned = truncateCodePointsSafe(
    String(title ?? "")
      .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, "·")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, ""),
    120,
  ).replace(/^[.\s]+|[.\s]+$/g, "");
  const base = cleaned || "世界存档";
  const firstStem = base.split(".")[0]?.trim() ?? "";
  if (WINDOWS_RESERVED_DEVICE_RE.test(firstStem)) {
    return truncateCodePointsSafe(`_${base}`, 120).replace(/[.\s]+$/g, "") || "_世界存档";
  }
  return base;
}

/** Export cancellation stays distinct from preparation/selection/write errors. */
export async function exportWorldFile(repo: Repo, worldId: string, title: string): Promise<boolean> {
  const name = `${sanitizeArchiveFileTitle(title)}.lishi.json`;
  if (repo.platform.files.exportWorld) return repo.platform.files.exportWorld(worldId, name);
  const archive = await exportWorld(repo, worldId);
  return repo.platform.files.exportText(name, JSON.stringify(archive));
}

/**
 * Validates the archive and creates a mandatory `before-import` database backup
 * before replacing an existing world. If backup creation fails, replacement is
 * aborted and the existing world in SQLite remains untouched.
 */
export async function replaceWorldWithBackup(platform: Platform, repo: Repo, raw: unknown): Promise<string> {
  const problems = archiveProblems(raw);
  if (problems.length) throw new Error(problems.join("；"));
  try {
    await platform.sql.backup("before-import");
  } catch (error) {
    const detail = error instanceof Error && error.message.trim() ? `（${error.message.trim()}）` : "";
    throw new Error(`自动备份失败${detail}，为保护现有进度未覆盖原世界`);
  }
  return importWorld(repo, raw, "replace");
}
export interface AgentHistory {
  plan?: { id?: string; title: string; status: string }[];
  context?: { summary?: string; compactions?: number; inputTokens?: number; estimatedChars?: number; modelRequests?: number; toolCalls?: number };
  answers?: { questionId: string; answers: Record<string, string>; cancelled: boolean }[];
  skills?: { id: string; name?: string; version?: string; hash?: string }[];
}
export interface AgentArchivedTask { id: string; sessionId: string; text: string; policy: string; summary: string; createdAt: string; updatedAt: string; history?: AgentHistory }
export interface AgentArchivedSubtask { id: string; taskId: string; name: string; prompt: string; status: string; summary: string; sources?: { title: string; quote?: string; url?: string; section?: number; page?: number }[]; createdAt: string; updatedAt: string }
export interface AgentArchive {
  sessions: Row[];
  messages: Row[];
  tasks: AgentArchivedTask[];
  links?: { sessionId: string; parentSessionId: string; parentMessageId: string }[];
  subtasks?: AgentArchivedSubtask[];
}
export interface BookBundle { book: SourceBook; jobs: AnalysisJob[]; analysis: { jobId: string; ordinal: number; section: number; text: string }[]; notes?: CanonNote[] }

function validArchivedNote(note: any, book: SourceBook, worldId: Json): note is CanonNote {
  const section=(n: unknown)=>Number.isInteger(n)&&Number(n)>=0&&Number(n)<book.sections.length;
  return !!note && note.bookId===book.id && (note.worldId===null || note.worldId===worldId) && validNoteBody(note, section);
}
/** 本局札记 (format 8, D174): turns instead of chapters; carried ones name their earlier story. */
function validStoryNote(note: any, worldId: Json): note is CanonNote {
  const turn=(n: unknown)=>Number.isSafeInteger(n)&&Number(n)>=0;
  return !!note && note.worldId===worldId && validNoteBody(note, turn)
    && (note.progress.routeNode===undefined || typeof note.progress.routeNode==="string")
    && (note.originWorldId==null || typeof note.originWorldId==="string") && (note.originTitle==null || typeof note.originTitle==="string");
}
function validNoteBody(note: any, section: (n: unknown) => boolean): boolean {
  if (typeof note.id!=="string"
    || !["plot","person","setting","timeline","question"].includes(note.kind) || !["paused","running","done","failed"].includes(note.status)
    || typeof note.title!=="string" || typeof note.content!=="string" || typeof note.model!=="string" || typeof note.active!=="boolean"
    || (note.previousContent != null && typeof note.previousContent !== "string")
    || typeof note.createdAt!=="string" || typeof note.updatedAt!=="string" || !Array.isArray(note.refs) || !note.refs.every(section)) return false;
  const scope=note.scope, progress=note.progress;
  const validOutlines = (value: unknown): boolean => value === undefined || Array.isArray(value)
    && value.every((o) => !!o && typeof o === "object"
      && Number.isSafeInteger(o.batch) && o.batch >= 0
      && section(o.from) && section(o.to) && o.from <= o.to
      && typeof o.text === "string" && (o.toNode === undefined || typeof o.toNode === "string"));
  if (!progress || !Array.isArray(progress.parts)) return false;
  const gaps: unknown = progress.gaps ?? [];
  if (!Array.isArray(gaps) || gaps.some(gap => !gap || !Number.isSafeInteger(gap.batch) || gap.batch < 0
    || progress.parts[gap.batch] !== "" || !Array.isArray(gap.sections) || !gap.sections.length || !gap.sections.every(section))
    || new Set(gaps.map(gap => gap.batch)).size !== gaps.length
    || progress.parts.some((part: unknown, batch: number) => part === "" && !gaps.some(gap => gap.batch === batch))) return false;
  return !!scope && typeof scope==="object" && !Array.isArray(scope)
    && ["from","to"].every(k=>scope[k]===undefined || section(scope[k])) && !(scope.from!==undefined && scope.to!==undefined && scope.from>scope.to)
    && ["subject","question"].every(k=>scope[k]===undefined || typeof scope[k]==="string")
    && (scope.aliases===undefined || Array.isArray(scope.aliases)&&scope.aliases.every((s:unknown)=>typeof s==="string"))
    && !!progress && Array.isArray(progress.parts) && progress.parts.every((s:unknown)=>typeof s==="string")
    && Number.isSafeInteger(progress.total) && progress.total>=0 && (progress.error===undefined || typeof progress.error==="string")
    && (progress.batchSizes === undefined || Array.isArray(progress.batchSizes)
      && progress.batchSizes.every((size: number) => Number.isSafeInteger(size) && size > 0))
    && (progress.materialKeys === undefined || Array.isArray(progress.materialKeys)
      && progress.materialKeys.every((key: unknown) => typeof key === "string" && /^\d+:\d+$/.test(key)))
    && (progress.merges === undefined || Array.isArray(progress.merges)
      && progress.merges.every((level: unknown) => Array.isArray(level) && level.every((part: unknown) => typeof part === "string")))
    && validOutlines(progress.outlines)
    && validOutlines(scope.previous?.outlines)
    && validOutlines(progress.update?.baseOutlines);
}

export interface PiReadableArchive {
  engine: "pi"; version: 1; readOnly: true;
  sessions: { id: string; worldId: string; lineId: string; title: string; createdAt: string; updatedAt: string }[];
  tasks: { id: string; sessionId: string; lineId?: string; text: string; status: string; policy: string; createdAt: string; updatedAt: string; history: Json }[];
}
export interface WorldArchive {
  format: typeof ARCHIVE_FORMAT;
  version: number;
  exportedAt: string;
  world: Row;
  nodes: Row[];
  states: Row[];
  lines: Row[];
  pins: Row[];
  chapters: Row[];
  books?: BookBundle[];
  agent?: AgentArchive;
  pi?: PiReadableArchive;
  factSources?: Row[];
  factCorrections?: Row[];
  /** 本局札记 (v8). */
  storyNotes?: CanonNote[];
}

const NODE_FIELDS = ["id", "world_id", "parent_id", "last_child_id", "seq", "kind", "action_mode", "action_text", "director_note", "narrative", "record_json", "choices_json", "status", "rewritten", "fate", "meta_json", "created_at"];
const WORLD_FIELDS = ["id", "title", "era_id", "current_line_id", "settings_json", "created_at", "updated_at", "played_at", "archived"];
const LINE_FIELDS = ["id", "world_id", "name", "node_id", "kind", "auto_named", "archived", "created_at", "deleted_at"];
const PIN_FIELDS = ["id", "world_id", "origin_node_id", "text", "created_at"];
const CHAPTER_FIELDS = ["id", "world_id", "first_node_id", "last_node_id", "summary", "model", "prompt_version", "edited", "created_at", "title", "gist", "stale"];
const NODE_JSON_FIELDS = ["meta_json", "record_json", "choices_json"] as const;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const validRows = (rows: unknown[], key = "id") =>
  rows.every((row) => isObject(row) && validId(row[key])) &&
  new Set(rows.map((row) => (row as Row)[key])).size === rows.length;
const isJsonObject = (value: unknown) => {
  try { return typeof value === "string" && isObject(JSON.parse(value)); } catch { return false; }
};

const parseJson = (value: unknown): Record<string, any> => {
  try { const parsed = typeof value === "string" ? JSON.parse(value) : value; return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
};
const archivedPlan = (value: unknown): NonNullable<AgentHistory["plan"]> => !Array.isArray(value) ? [] : value.flatMap((item) => {
  if (!item || typeof item !== "object") return [];
  const title = item.title ?? item.step ?? item.text;
  return typeof title === "string" && typeof item.status === "string" ? [{ ...(typeof item.id === "string" ? { id: item.id } : {}), title, status: item.status }] : [];
});
/** Deliberately a whitelist: connection snapshots and executable context never enter a world file. */
function archivedHistory(value: unknown): AgentHistory {
  const raw = parseJson(value), history: AgentHistory = {};
  if (Array.isArray(raw.plan)) history.plan = archivedPlan(raw.plan);
  const context = parseJson(raw.context);
  if (Object.keys(context).length) {
    history.context = {};
    if (typeof context.summary === "string") history.context.summary = context.summary;
    for (const key of ["compactions", "inputTokens", "estimatedChars", "modelRequests", "toolCalls"] as const) if (typeof context[key] === "number" && Number.isFinite(context[key]) && context[key] >= 0) history.context[key] = context[key];
  }
  if (Array.isArray(raw.answers)) history.answers = raw.answers.flatMap((answer: any) => typeof answer?.questionId === "string" ? [{ questionId: answer.questionId, answers: Object.fromEntries(Object.entries(parseJson(answer.answers)).filter((entry) => typeof entry[1] === "string")) as Record<string, string>, cancelled: answer.cancelled === true }] : []);
  if (Array.isArray(raw.skills)) history.skills = raw.skills.flatMap((skill: any) => typeof skill?.id === "string" ? [{ id: skill.id, ...Object.fromEntries(["name", "version", "hash"].flatMap((key) => typeof skill[key] === "string" ? [[key, skill[key]]] : [])) }] : []);
  return history;
}
const archivedSources = (value: unknown): NonNullable<AgentArchivedSubtask["sources"]> => !Array.isArray(value) ? [] : value.slice(0, 100).flatMap((source) => {
  if (!source || typeof source !== "object" || typeof source.title !== "string") return [];
  return [{ title: source.title, ...(typeof source.quote === "string" ? { quote: source.quote } : typeof source.text === "string" ? { quote: source.text } : {}), ...(typeof source.url === "string" && /^https?:\/\//i.test(source.url) ? { url: source.url } : {}), ...(Number.isInteger(source.section) && source.section >= 0 ? { section: source.section } : {}), ...(Number.isInteger(source.page) && source.page > 0 ? { page: source.page } : {}) }];
});

const PI_MAX_MESSAGES = 500;
const PI_MAX_STEPS = 1000;
const PI_MAX_PLAN = 1000;
const PI_MAX_SOURCES = 100;
const PI_MAX_FIELD_CHARS = 16_000;
const PI_MAX_JSON_BYTES = 512 * 1024;
const utf8Encoder = new TextEncoder();

function normalizeExportedTaskHistory(rawHistory: Record<string, any>, fallbackPrefix: string): Record<string, any> {
  let truncated = rawHistory.truncated === true;
  let messages: Record<string, any>[] = [];
  if (Array.isArray(rawHistory.messages)) {
    const valid: Record<string, any>[] = [];
    for (let idx = 0; idx < rawHistory.messages.length; idx++) {
      const m = rawHistory.messages[idx];
      if (!isObject(m) || !["user", "assistant"].includes(String(m.role)) || typeof m.content !== "string" || !m.content.trim()) {
        truncated = true;
        continue;
      }
      const rawId = typeof m.id === "string" && m.id.trim()
        ? Array.from(m.id).slice(0, 1024).join("")
        : `${fallbackPrefix}:msg:${idx}`;
      const chars = Array.from(m.content);
      const cut = chars.length > PI_MAX_FIELD_CHARS || m.truncated === true;
      if (cut) truncated = true;
      const content = cut ? chars.slice(0, PI_MAX_FIELD_CHARS).join("") : m.content;
      const rawAt = typeof m.createdAt === "string" ? m.createdAt : typeof m.at === "string" ? m.at : undefined;
      const createdAt = rawAt !== undefined ? Array.from(rawAt).slice(0, PI_MAX_FIELD_CHARS).join("") : undefined;
      valid.push({
        id: rawId,
        role: String(m.role),
        content,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(typeof m.seq === "number" && Number.isSafeInteger(m.seq) && m.seq >= 0 ? { seq: m.seq } : {}),
        ...(typeof m.truncated === "boolean" || cut ? { truncated: cut } : {}),
      });
    }
    if (valid.length > PI_MAX_MESSAGES) truncated = true;
    const latest = valid.length > PI_MAX_MESSAGES ? valid.slice(-PI_MAX_MESSAGES) : valid;
    const seenIds = new Set<string>();
    for (const item of latest) {
      if (seenIds.has(item.id)) {
        truncated = true;
        continue;
      }
      seenIds.add(item.id);
      messages.push(item);
    }
  }
  let steps = Array.isArray(rawHistory.steps) ? rawHistory.steps : [];
  if (steps.length > PI_MAX_STEPS) {
    truncated = true;
    steps = steps.slice(-PI_MAX_STEPS);
  }
  if (Array.isArray(rawHistory.plan) && rawHistory.plan.length > PI_MAX_PLAN) truncated = true;
  if (Array.isArray(rawHistory.sources) && rawHistory.sources.length > PI_MAX_SOURCES) truncated = true;
  return {
    ...rawHistory,
    messages,
    steps,
    truncated,
  };
}

function preservePiMessageScalars(raw: PiReadableArchive, cleaned: PiReadableArchive): PiReadableArchive {
  const rawTaskMap = new Map(raw.tasks.map((t) => [t.id, t]));
  return {
    ...cleaned,
    tasks: cleaned.tasks.map((task) => {
      const rawTask = rawTaskMap.get(task.id);
      const rawHistory = rawTask && isObject(rawTask.history) ? (rawTask.history as Record<string, any>) : null;
      const cleanHistory = isObject(task.history) ? (task.history as Record<string, any>) : null;
      if (!rawHistory || !cleanHistory || !Array.isArray(rawHistory.messages) || !Array.isArray(cleanHistory.messages)) {
        return task;
      }
      const rawMsgById = new Map<string, Record<string, any>>();
      for (const rm of rawHistory.messages) {
        if (isObject(rm) && typeof rm.id === "string") rawMsgById.set(rm.id, rm);
      }
      return {
        ...task,
        history: {
          ...cleanHistory,
          messages: cleanHistory.messages.map((cm: any) => {
            if (!isObject(cm) || typeof cm.id !== "string") return cm;
            const rm = rawMsgById.get(cm.id);
            if (!rm) return cm;
            return {
              ...cm,
              ...(typeof rm.seq === "number" && Number.isSafeInteger(rm.seq) && rm.seq >= 0 ? { seq: rm.seq } : {}),
              ...(typeof rm.truncated === "boolean" ? { truncated: rm.truncated } : {}),
            };
          }),
        },
      };
    }),
  };
}

export async function exportWorld(repo: Repo, worldId: string): Promise<WorldArchive> {
  if(repo.platform.execution?.agent) return await repo.platform.execution.agent({op:"archive_export",worldId}) as unknown as WorldArchive;

  const q = (sql: string) => repo.platform.sql.query(sql, [worldId]);
  const [world] = await q("SELECT * FROM worlds WHERE id = ?");
  if (!world) throw new Error("world not found");
  const states = await q("SELECT s.node_id, s.state_json FROM states s JOIN nodes n ON n.id = s.node_id WHERE n.world_id = ?");
  const nodes = await q("SELECT * FROM nodes WHERE world_id = ? ORDER BY seq");
  const bookIds = new Set<string>();
  const findBooks = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value) && typeof (value as any).bookId === "string") bookIds.add((value as any).bookId);
    for (const part of Object.values(value)) findBooks(part);
  };
  // A correction or opening seed can cite an earlier book after the current binding changes.
  for (const row of states) findBooks(JSON.parse(String(row.state_json)));
  for (const row of nodes) for (const field of NODE_JSON_FIELDS) findBooks(JSON.parse(String(row[field])));
  const factSources=await q("SELECT * FROM story_fact_sources WHERE world_id=?");
  const factCorrections=await q("SELECT * FROM fact_corrections WHERE world_id=?");
  const lines = await q("SELECT * FROM lines WHERE world_id=?");
  const validLineIds = new Set(lines.map(l => String(l.id)));
  const fallbackLineId = validLineIds.has(String(world.current_line_id))
    ? String(world.current_line_id)
    : (lines[0]?.id ? String(lines[0].id) : "");
  const pi:PiReadableArchive={engine:"pi",version:1,readOnly:true,sessions:[],tasks:[]};
  for(const row of await q("SELECT * FROM pi_sessions WHERE world_id=? ORDER BY created_at,id")) {
    // Match native `pi_archive.rs`: fetch DESC LIMIT 501, mark truncated if > 500, and reverse the newest 500 into chronological ASC order.
    const inheritedRows = await repo.platform.sql
      .query(
        `SELECT seq, substr(message_json, 1, ${PI_MAX_JSON_BYTES + 1}) AS message_json, length(CAST(message_json AS BLOB)) AS byte_len FROM pi_session_messages WHERE session_id=? ORDER BY seq DESC LIMIT ${PI_MAX_MESSAGES + 1}`,
        [row.id],
      )
      .catch(() => []);
    const tasks=await repo.platform.sql.query(
      "SELECT * FROM pi_tasks WHERE session_id=? AND status IN ('completed','committed','undone','archived') AND CASE WHEN json_valid(metadata_json) THEN COALESCE(json_extract(metadata_json,'$._nativeHostActive'),0)=0 ELSE 1 END ORDER BY created_at,id",
      [row.id],
    );
    if(!tasks.length && !inheritedRows.length)continue;
    const rawSessionLine = String(row.line_id ?? "");
    const sessionLineId = validLineIds.has(rawSessionLine) ? rawSessionLine : fallbackLineId;
    pi.sessions.push({id:String(row.id),worldId,lineId:sessionLineId,title:String(row.title || "助手对话"),createdAt:String(row.created_at),updatedAt:String(row.updated_at)});
    if (inheritedRows.length) {
      let truncated = inheritedRows.length > PI_MAX_MESSAGES;
      const latestInherited = inheritedRows.slice(0, PI_MAX_MESSAGES).reverse();
      const seenMsgIds = new Set<string>();
      const messages: Record<string, any>[] = [];
      for (const mRow of latestInherited) {
        const rawText = typeof mRow.message_json === "string" ? mRow.message_json : JSON.stringify(mRow.message_json ?? "");
        const byteLen = typeof mRow.byte_len === "number" ? mRow.byte_len : utf8Encoder.encode(rawText).length;
        if (byteLen > PI_MAX_JSON_BYTES) {
          truncated = true;
          continue;
        }
        let item: unknown = null;
        try {
          item = JSON.parse(rawText);
        } catch {
          item = null;
        }
        if (!isObject(item) || !["user", "assistant"].includes(String(item.role)) || typeof item.content !== "string" || !item.content.trim()) {
          truncated = true;
          continue;
        }
        const msgId = typeof item.id === "string" && item.id.trim()
          ? Array.from(item.id).slice(0, 1024).join("")
          : `msg:${String(row.id)}:${String(mRow.seq)}`;
        if (seenMsgIds.has(msgId)) {
          truncated = true;
          continue;
        }
        seenMsgIds.add(msgId);
        const chars = Array.from(item.content);
        const cut = chars.length > PI_MAX_FIELD_CHARS || item.truncated === true;
        if (cut) truncated = true;
        const content = cut ? chars.slice(0, PI_MAX_FIELD_CHARS).join("") : item.content;
        const rawCreatedAt = typeof item.createdAt === "string" ? item.createdAt : typeof item.at === "string" ? item.at : undefined;
        const createdAt = rawCreatedAt !== undefined ? Array.from(rawCreatedAt).slice(0, PI_MAX_FIELD_CHARS).join("") : undefined;
        messages.push({
          id: msgId,
          role: String(item.role),
          content,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(typeof item.seq === "number" && Number.isSafeInteger(item.seq) && item.seq >= 0 ? { seq: item.seq } : {}),
          truncated: cut,
        });
      }
      pi.tasks.push({
        id: `history:${String(row.id)}`,
        sessionId: String(row.id),
        text: "另起对话时保留的记录",
        status: "archived",
        policy: "auto",
        createdAt: String(row.created_at),
        updatedAt: String(row.created_at),
        history: { messages, steps: [], plan: [], sources: [], result: { status: "inherited", summary: "另起对话时保留的记录；故事修改并未撤回。" }, truncated },
      });
    }
    for(const task of tasks) {
      const result=parseJson(task.result_json);
      const rawTaskLine = task.line_id == null ? "" : String(task.line_id);
      const normalizedHistory = isObject(result.history)
        ? normalizeExportedTaskHistory(result.history, String(task.id))
        : {messages:[],steps:[],plan:[],sources:[],result:{status:task.status,summary:result.summary??""},truncated:true};
      pi.tasks.push({
        id:String(task.id),
        sessionId:String(row.id),
        ...(validLineIds.has(rawTaskLine) ? { lineId: rawTaskLine } : {}),
        text:String(task.text),
        status:"archived",
        policy:["auto-reversible","preview","auto"].includes(String(task.policy)) ? String(task.policy) : "auto",
        createdAt:String(task.created_at),
        updatedAt:String(task.updated_at),
        history:normalizedHistory,
      });
    }
  }
  const readable=preservePiMessageScalars(pi, cleanReadablePi(pi));
  findBooks(readable);
  for(const source of factSources){source.source_json=JSON.stringify(cleanSource(JSON.parse(String(source.source_json))));findBooks(JSON.parse(String(source.source_json)));}
  for(const correction of factCorrections)findBooks(JSON.parse(String(correction.json)));
  const books: BookBundle[] = [];
  for (const id of bookIds) {
    const book = await getBook(repo, id);
    if (!book) throw new Error("参考书籍缺失，无法导出完整世界");
    books.push({ book, jobs: (await repo.platform.sql.query("SELECT json FROM source_jobs WHERE book_id=?", [id])).map((r) => JSON.parse(String(r.json))),
      analysis: (await repo.platform.sql.query("SELECT job_id AS jobId,ordinal,section,text FROM source_analysis WHERE book_id=?", [id])) as any,
      notes: (await listNotes(repo,id,worldId)).map((n)=>({...n,status:n.status==="running"?"paused":n.status})) });
  }
  return {
    format:ARCHIVE_FORMAT, version:ARCHIVE_VERSION, exportedAt:new Date().toISOString(), world,nodes,states,
    lines,pins:await q("SELECT * FROM pins WHERE world_id=?"),chapters:await q("SELECT * FROM chapters WHERE world_id=?"),books,
    pi:readable,factSources,factCorrections,
    storyNotes:(await listStoryNotes(repo,worldId)).map((n)=>({...n,status:n.status==="running"?"paused":n.status})),
  };
}

/** A world can have sibling opening revisions. Each later root must name
 * an earlier opening, and every ordinary parent/redo edge must point in the
 * corresponding direction. Sequence order also makes cyclic parents invalid.
 */
function routeProblems(a: Pick<WorldArchive, "nodes" | "chapters">, nodeRows: Map<string, Row>, problems: string[]) {
  const roots: string[] = [], children = new Map<string, string[]>();
  for (const node of a.nodes) {
    const id = node.id as string;
    if (!Number.isSafeInteger(node.seq) || Number(node.seq) < 1) problems.push("有的回合顺序无效");
    if (node.parent_id == null) {
      roots.push(id);
      if (node.kind !== "opening") problems.push("回合路线的起点不是开场");
    } else {
      const parent = nodeRows.get(node.parent_id as string);
      if (!parent) problems.push("有的回合找不到上一回合");
      else if (Number(parent.seq) >= Number(node.seq) || node.kind === "opening") problems.push("回合顺序有环或前后颠倒");
      const siblings = children.get(node.parent_id as string) ?? [];
      siblings.push(id);
      children.set(node.parent_id as string, siblings);
    }
    if (node.last_child_id != null && nodeRows.get(node.last_child_id as string)?.parent_id !== id) {
      problems.push("重做的下一回合不属于这条分支");
    }
  }
  const originals = roots.filter(id => {
    const node = nodeRows.get(id)!;
    const meta = parseJson(node.meta_json);
    const revision = meta.revision;
    if (revision) {
      const prior = nodeRows.get(revision.nodeId);
      return !prior || prior.parent_id != null || prior.kind !== "opening" || Number(prior.seq) >= Number(node.seq);
    }
    if (typeof meta.agentOriginalNodeId === "string") {
      const prior = nodeRows.get(meta.agentOriginalNodeId);
      if (prior && prior.id !== id && prior.parent_id == null && prior.kind === "opening" && Number(prior.seq) <= Number(node.seq)) {
        return false;
      }
    }
    return true;
  });
  if (originals.length !== 1) problems.push("找不到唯一的原始开场");
  if (problems.length) return null;

  // Index ancestor checks once for chapters and knowledge citations.
  const bounds = new Map<string, { first: number; last: number }>();
  let next = 0;
  for (const root of roots) {
    const stack = [{ id: root, leaving: false }];
    while (stack.length) {
      const { id, leaving } = stack.pop()!;
      if (leaving) { bounds.get(id)!.last = next; continue; }
      bounds.set(id, { first: next++, last: 0 });
      stack.push({ id, leaving: true });
      for (const child of children.get(id) ?? []) stack.push({ id: child, leaving: false });
    }
  }
  const ancestor = (first: unknown, last: unknown) => {
    const start = bounds.get(first as string), end = bounds.get(last as string);
    return !!start && !!end && start.first <= end.first && end.first < start.last;
  };
  if (a.chapters.some(c => !ancestor(c.first_node_id, c.last_node_id))) problems.push("有的章节首尾不在同一条路线");
  return ancestor;
}

/** Checks core `WorldState` fields required by gameplay & novel rendering across v1–v8 saves. */
function validCoreState(raw: unknown): boolean {
  if (!isObject(raw)) return false;
  const p = raw.protagonist;
  if (!isObject(p)) return false;
  if (typeof p.name !== "string" || typeof p.gender !== "string" || typeof p.identity !== "string") return false;
  if (p.age !== null && p.age !== undefined && (typeof p.age !== "number" || !Number.isFinite(p.age))) return false;
  if (p.aliases !== undefined && (!Array.isArray(p.aliases) || p.aliases.some((a) => typeof a !== "string"))) return false;
  if (p.origin !== undefined && typeof p.origin !== "string") return false;
  if (p.cheat !== undefined && typeof p.cheat !== "string") return false;
  const stats = p.stats;
  if (!isObject(stats) || !["money", "debt", "health", "energy", "fame"].every((k) => typeof stats[k] === "number" && Number.isFinite(stats[k]))) return false;
  if (!Array.isArray(p.statuses) || p.statuses.some((st) => !isObject(st) || typeof st.name !== "string")) return false;
  if (!Array.isArray(p.items) || p.items.some((it) => !isObject(it) || typeof it.name !== "string" || typeof it.quantity !== "number" || !Number.isFinite(it.quantity))) return false;

  const time = raw.time;
  if (!isObject(time) || typeof time.start !== "string" || typeof time.elapsedMinutes !== "number" || !Number.isFinite(time.elapsedMinutes) || time.elapsedMinutes < 0) return false;

  const era = raw.era;
  if (!isObject(era) || (era.packId !== null && era.packId !== undefined && typeof era.packId !== "string")) return false;

  if (raw.placeId !== null && raw.placeId !== undefined && typeof raw.placeId !== "string") return false;
  if (!Array.isArray(raw.people) || raw.people.some((person) => !isObject(person) || typeof person.id !== "string" || typeof person.name !== "string" || typeof person.alive !== "boolean")) return false;
  if (!Array.isArray(raw.goals) || raw.goals.some((g) => !isObject(g) || typeof g.id !== "string" || typeof g.name !== "string")) return false;
  if (raw.places !== undefined && (!Array.isArray(raw.places) || raw.places.some((pl) => !isObject(pl) || typeof pl.id !== "string" || typeof pl.name !== "string"))) return false;
  if (raw.cards !== undefined && (!Array.isArray(raw.cards) || raw.cards.some((c) => !isObject(c) || typeof c.id !== "string" || typeof c.name !== "string"))) return false;
  if (raw.timeline !== undefined && (!Array.isArray(raw.timeline) || raw.timeline.some((ev) => !isObject(ev) || typeof ev.id !== "string" || typeof ev.title !== "string"))) return false;
  if (raw.deviations !== undefined && (!Array.isArray(raw.deviations) || raw.deviations.some((d) => typeof d !== "string"))) return false;
  if (raw.dismissed !== undefined && (!Array.isArray(raw.dismissed) || raw.dismissed.some((d) => typeof d !== "string"))) return false;
  return true;
}

function validReadablePiHistory(h: unknown): boolean {
  if (!isObject(h)) return false;
  if (h.messages !== undefined) {
    if (!Array.isArray(h.messages) || h.messages.length > 500) return false;
    const msgIds = new Set<string>();
    for (const m of h.messages) {
      if (!isObject(m) || !validId(m.id) || msgIds.has(m.id) || !["user", "assistant"].includes(String(m.role)) || typeof m.content !== "string" || !m.content.trim()) return false;
      msgIds.add(m.id);
    }
  }
  if (h.steps !== undefined) {
    if (!Array.isArray(h.steps) || h.steps.length > 1000) return false;
    for (const st of h.steps) {
      if (!isObject(st) || !validId(st.id) || !["running", "completed", "failed", "cancelled", "unknown"].includes(String(st.status))) return false;
    }
  }
  if (h.plan !== undefined) {
    if (!Array.isArray(h.plan) || h.plan.length > 1000) return false;
    for (const pl of h.plan) {
      if (!isObject(pl)) return false;
      const title = pl.title ?? pl.step ?? pl.text;
      if (typeof title !== "string" || !title.trim() || !["pending", "in_progress", "completed", "cancelled", "blocked", "done"].includes(String(pl.status))) return false;
    }
  }
  return true;
}

/** What is wrong with a file, in the player's words; empty when it can be imported. */
export function archiveProblems(raw: unknown): string[] {
  const a = raw as Partial<WorldArchive> | null;
  if (!a || typeof a !== "object" || a.format !== ARCHIVE_FORMAT) return ["这不是本游戏导出的世界文件"];
  if (typeof a.version !== "number" || a.version > ARCHIVE_VERSION) return ["这个文件来自更新的版本，请先更新游戏"];
  if (!Number.isInteger(a.version) || a.version < 1) return ["存档格式版本无效"];
  if (!a.world || !Array.isArray(a.nodes) || !Array.isArray(a.states) || !Array.isArray(a.lines) || !Array.isArray(a.pins) || !Array.isArray(a.chapters)) return ["文件不完整"];
  if (!isObject(a.world) || !validId(a.world.id)
    || !validRows(a.nodes) || !validRows(a.states, "node_id") || !validRows(a.lines)
    || !validRows(a.pins) || !validRows(a.chapters)) return ["故事、回合或路线记录无效或重复"];
  const problems: string[] = [];
  const nodeRows = new Map(a.nodes.map(node => [node.id as string, node]));
  const nodes = new Set(nodeRows.keys());
  if (!a.nodes.length) problems.push("文件里没有任何回合");
  if (a.nodes.some((n) => n.world_id !== a.world!.id)) problems.push("回合属于别的世界");
  const states = new Set(a.states.map((s) => s.node_id as string));
  if (a.nodes.some((n) => !states.has(n.id as string))) problems.push("有的回合缺少状态");
  if (a.states.some(s => !nodes.has(s.node_id as string) || !isJsonObject(s.state_json) || !validCoreState(JSON.parse(String(s.state_json))))) problems.push("有的状态损坏了或不属于这个故事");
  if ([...a.lines, ...a.pins, ...a.chapters].some(row => row.world_id !== a.world!.id)) problems.push("有的路线、要点或章节属于别的世界");
  if (a.nodes.some(n => !isJsonObject(n.meta_json) || (n.record_json != null && n.record_json !== "null" && !isJsonObject(n.record_json)))) problems.push("有的回合附加信息损坏");
  if (a.lines.some((l) => !nodes.has(l.node_id as string))) problems.push("有的世界线指向不存在的回合");
  if (!a.lines.some((l) => l.id === a.world!.current_line_id && l.deleted_at == null)) problems.push("找不到当前世界线");
  if (a.pins.some((p) => p.origin_node_id != null && !nodes.has(p.origin_node_id as string))) problems.push("有的要点指向不存在的回合");
  const ancestor = routeProblems({ nodes: a.nodes, chapters: a.chapters }, nodeRows, problems);
  if (!ancestor || problems.length) return [...new Set(problems)];
  const chunksByBook = new Map<string, ReturnType<typeof chunksOf>>();
  for (const row of a.nodes) {
    const record = parseJson(row.record_json);
    if (record.continuity === undefined) continue;
    const issues: string[] = [], clean = normalizeContinuity(record.continuity, issues);
    if (issues.length) { problems.push("有的知情或线索记录损坏"); continue; }
    for (const item of [...clean.knowledge ?? [], ...clean.threads ?? []]) {
      const sourceNode = item.source.nodeId ? nodeRows.get(item.source.nodeId) : row;
      const body = item.source.from === "narrative" ? sourceNode?.narrative : `${sourceNode?.action_text ?? ""}\n${sourceNode?.director_note ?? ""}`;
      // An existing passage can be hand-rewritten after annotation. Preserve
      // its old quote for review; projection will exclude it until rechecked.
      if (!sourceNode || !ancestor(sourceNode.id, row.id) || typeof body !== "string") problems.push("有的知情或线索出处不属于当时路线");
    }
  }
  if (a.version >= 3) {
    if (!Array.isArray(a.books)) problems.push("文件缺少参考书籍清单");
    else {
      const ids = new Set<string>();
      for (const bundle of a.books) {
        const b = bundle?.book;
        if (!b || typeof b.id !== "string" || ids.has(b.id) || typeof b.title !== "string" || !["txt", "epub", "pdf", "docx"].includes(b.format) || !Array.isArray(b.sections) || !b.sections.length || b.sections.some((s) => !s || typeof s.title !== "string" || typeof s.text !== "string" || (s.page !== undefined && s.page !== null && (!Number.isInteger(s.page) || s.page < 1)))) { problems.push("参考书籍损坏"); continue; }
        ids.add(b.id);
        if (bundle.notes !== undefined) {
          if (!Array.isArray(bundle.notes)) problems.push("原著札记清单损坏");
          else {
            const noteIds=new Set<string>();
            for (const note of bundle.notes) {
              if (!validArchivedNote(note,b,a.world.id) || noteIds.has(note.id)) problems.push("原著札记损坏或不属于这个故事");
              noteIds.add(note?.id);
            }
          }
        }
        if (b.sections.reduce((n, s) => n + s.text.length, 0) > 64 * 1024 * 1024 || typeof b.createdAt !== "string") problems.push("参考书籍过大或信息不完整");
        if (!Array.isArray(bundle.jobs) || !Array.isArray(bundle.analysis)) { problems.push("书籍整理记录损坏"); continue; }
        if (bundle.jobs.some((j) => !j || typeof j.id !== "string")) { problems.push("书籍整理任务损坏"); continue; }
        const jobs = new Set(bundle.jobs.map((j) => j.id));
        if (jobs.size !== bundle.jobs.length || bundle.jobs.some((j) => j.bookId !== b.id || typeof j.instructions !== "string" || typeof j.model !== "string" || typeof j.promptVersion !== "string" || !["running", "paused", "done", "failed"].includes(j.status) || !Number.isInteger(j.completed) || !Number.isInteger(j.total) || j.completed < 0 || j.total < j.completed || !(j.through === null || Number.isInteger(j.through) && j.through >= 0 && j.through < b.sections.length))) problems.push("书籍整理任务损坏");
        const chunks = chunksOf(b), completed = new Set<string>();
        chunksByBook.set(b.id, chunks);
        for (const part of bundle.analysis) {
          if (!part) { problems.push("书籍整理片段损坏"); continue; }
          const key = `${part.jobId}:${part.ordinal}`;
          const job = bundle.jobs.find((j) => j.id === part.jobId);
          if (!jobs.has(part.jobId) || completed.has(key) || !Number.isInteger(part.ordinal) || chunks[part.ordinal]?.section !== part.section || typeof part.text !== "string" || part.text.length > 20000 || job && job.through !== null && part.section > job.through) problems.push("书籍整理片段损坏");
          else if (job && structuredSourceAnalysis(part.text)) {
            // Rebuild the same validated facts on import, using its newly assigned job/book.
            try {
              const parsed = sourceAnalysisResult(part.text, b, chunks[part.ordinal], job);
              if (structuredSourceAnalysis(parsed.text)!.facts.length !== structuredSourceAnalysis(part.text)!.facts.length) problems.push("书籍整理事实缺少有效原文出处或生效范围");
            } catch { problems.push("书籍整理事实缺少有效原文出处或生效范围"); }
          }
          completed.add(key);
        }
      }
      if (problems.length) return problems;
      for (const row of a.states) try {
        const source = JSON.parse(String(row.state_json)).source;
        if (source != null) {
          if (!validBinding(source) || !ids.has(source.bookId)) problems.push("有的路线缺少有效参考书籍");
          else {
            const bundle = a.books.find((b) => b.book.id === source.bookId)!;
            if (source.position >= bundle.book.sections.length || source.through !== null && (source.through >= bundle.book.sections.length || source.position > source.through) || source.analysisId && !bundle.jobs.some((j) => j.id === source.analysisId)) problems.push("有的路线的书籍范围或整理引用无效");
          }
        }
      } catch { /* handled above */ }
    }
  }
  if (a.version >= 4 && !problems.length) {
    const bundles = new Map((a.books ?? []).map((b) => [b.book.id, b]));
    const lines = new Set(a.lines.map((l) => l.id));
    const citationValid = (c: any) => {
      const chunk = chunksByBook.get(c?.bookId)?.[c?.chunk];
      return !!chunk && Number.isInteger(c.section) && c.section === chunk.section && typeof c.title === "string"
        && typeof c.quote === "string" && !!c.quote.trim() && chunk.text.includes(c.quote)
        && (c.start === undefined && c.end === undefined || Number.isInteger(c.start) && Number.isInteger(c.end) && c.start >= 0 && c.end > c.start && chunk.text.slice(c.start, c.end) === c.quote);
    };
    const checkState = (state: any) => {
      if (state.source != null) {
        const b = bundles.get(state.source.bookId)?.book;
        if (!validBinding(state.source) || !b || state.source.position >= b.sections.length || state.source.through !== null && (state.source.through >= b.sections.length || state.source.position > state.source.through)) problems.push("初始信息或路线中的参考书籍无效");
      }
      if (state.facts !== undefined && (!Array.isArray(state.facts) || state.facts.some((f: any) => !f || typeof f.id !== "string" || typeof f.detail !== "string"
        || !["source", "player", "branch", "ai", "correction", "legacyUnknown"].includes(f.origin) || !Array.isArray(f.citations) || f.citations.some((c: any) => !citationValid(c))
        || f.nodeId !== undefined && !nodes.has(f.nodeId) || f.supersedes !== undefined && (!Array.isArray(f.supersedes) || f.supersedes.some((id: unknown) => typeof id !== "string"))))) problems.push("有的事实出处损坏或找不到原文");
    };
    for (const row of a.states) checkState(JSON.parse(String(row.state_json)));
    for (const row of a.nodes) {
      let meta: any;
      try { meta = JSON.parse(String(row.meta_json)); } catch { problems.push("有的回合附加信息损坏"); continue; }
      if (meta.openingSeed !== undefined) {
        const seed = meta.openingSeed;
        if (!seed || seed.time?.elapsedMinutes !== 0 || typeof seed.protagonist?.name !== "string" || !Array.isArray(seed.people)) problems.push("有的开场初始信息损坏");
        else checkState(seed);
      }
      const revision = meta.revision;
      if (revision !== undefined && (!revision || !["canonCorrection", "manualDuration", "playerRevision", "factSync"].includes(revision.kind) || !nodes.has(revision.nodeId) || !lines.has(revision.lineId)
        || revision.kind === "canonCorrection" && (!Array.isArray(revision.corrections) || revision.corrections.some((c: any) => typeof c?.detail !== "string" || !Array.isArray(c.citations) || !c.citations.length || c.citations.some((v: any) => !citationValid(v))))
        || revision.kind === "manualDuration" && (![revision.before, revision.after].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)))) problems.push("有的修订路线引用无效");
    }
  }
  if (a.version >= 7) {
    const pi=a.pi, lines=new Set(a.lines.map(l=>l.id));
    if(pi!==undefined) {
      if(!pi || pi.engine!=="pi" || pi.version!==1 || pi.readOnly!==true || !Array.isArray(pi.sessions) || !Array.isArray(pi.tasks)) problems.push("助手只读历史格式无效");
      else {
        const sessions = new Map(pi.sessions.map(item => [item?.id, item]));
        const sequelSessions = new Set<string>();
        const invalidSession = pi.sessions.some((item: any) => {
          if (!item || !validId(item.id) || !validId(item.title)) return true;
          const originWorld = typeof item.originWorldId === "string" ? item.originWorldId.trim() : "";
          const isSequel = originWorld.length > 0 && (item.worldId === a.world!.id || item.worldId === originWorld);
          const lineOk = lines.has(item.lineId) || (isSequel && lines.size > 0);
          if ((!isSequel && item.worldId !== a.world!.id) || !lineOk) return true;
          if (isSequel) sequelSessions.add(item.id);
          return false;
        });
        if (sessions.size !== pi.sessions.length || invalidSession) problems.push("助手会话不属于本故事或路线");
        const invalidTask = pi.tasks.some((item: any) => {
          if (!item || !validId(item.id) || !sessions.has(item.sessionId)) return true;
          const taskOrigin = typeof item.originWorldId === "string" ? item.originWorldId.trim() : "";
          const isSequel = sequelSessions.has(item.sessionId) || taskOrigin.length > 0;
          if (typeof item.worldId === "string" && item.worldId.trim() && item.worldId !== a.world!.id && (!isSequel || (taskOrigin.length > 0 && item.worldId !== taskOrigin))) return true;
          if (item.lineId !== undefined && !isSequel && !lines.has(item.lineId)) return true;
          if (!["completed", "committed", "undone", "archived"].includes(item.status)) return true;
          if (!["auto-reversible", "preview", "auto"].includes(item.policy)) return true;
          if (!validReadablePiHistory(item.history)) return true;
          return false;
        });
        if (new Set(pi.tasks.map(item => item?.id)).size !== pi.tasks.length || invalidTask) problems.push("助手历史含有无效或未完成任务");
      }
    }
    if(a.factSources!==undefined && (!Array.isArray(a.factSources) || a.factSources.some(item=>!item || item.world_id!==a.world!.id || !lines.has(item.line_id) || item.node_id!=null&&!nodes.has(item.node_id as string) || !["original","player_setting","player_choice","local_custom","local_consistency","external","insufficient","legacyUnknown"].includes(String(item.basis)) || typeof item.claim!=="string" || typeof item.source_json!=="string")))problems.push("正式事实来源损坏或属于其他故事");
    if(a.version>=8 && a.storyNotes!==undefined) {
      if(!Array.isArray(a.storyNotes)) problems.push("本局札记清单损坏");
      else if(new Set(a.storyNotes.map(n=>n?.id)).size!==a.storyNotes.length || a.storyNotes.some(n=>!validStoryNote(n,a.world!.id))) problems.push("本局札记损坏或不属于这个故事");
    }
    if(a.factCorrections!==undefined && (!Array.isArray(a.factCorrections) || a.factCorrections.some(item=>!item || item.world_id!==a.world!.id || !nodes.has(item.node_id as string) || !nodes.has(item.original_node_id as string))))problems.push("事实更正引用无效");
  }
  return problems;
}

/** Fresh ids for everything, keeping every reference between them. */
function remap(a: WorldArchive): WorldArchive {
  const ids = new Map<string, string>();
  const id = (old: Json) => {
    if (old == null) return null;
    if (!ids.has(old as string)) ids.set(old as string, newId());
    return ids.get(old as string)!;
  };
  const worldId = id(a.world.id);
  const mapOutlines = (outlines: NoteOutline[] | undefined) => outlines?.map((o) => ({
    ...o, ...(o.toNode ? { toNode: id(o.toNode)! } : {}),
  }));
  const mapState = (state: any) => ({ ...state, ...(Array.isArray(state.facts) ? { facts: state.facts.map((f: any) => ({ ...f, id: id(f.id), ...(f.nodeId ? { nodeId: id(f.nodeId) } : {}), ...(f.supersedes ? { supersedes: f.supersedes.map(id) } : {}) })) } : {}) });
  const mapMeta = (text: Json) => {
    const meta = JSON.parse(String(text));
    if (meta.openingSeed) meta.openingSeed = mapState(meta.openingSeed);
    if (meta.revision) meta.revision = { ...meta.revision, nodeId: id(meta.revision.nodeId), lineId: id(meta.revision.lineId) };
    if (typeof meta.agentOriginalNodeId === "string") meta.agentOriginalNodeId = id(meta.agentOriginalNodeId);
    if (Array.isArray(meta.carriedEdits)) for (const edit of meta.carriedEdits) if (edit.record?.continuity) edit.record.continuity = remapContinuity(edit.record.continuity, old => id(old)!);
    return JSON.stringify(meta);
  };
  const sourceIds=(value:any):any=>Array.isArray(value)?value.map(sourceIds):value&&typeof value==="object"?Object.fromEntries(Object.entries(value).map(([key,v])=>[key,["nodeId","lineId","taskId","sessionId"].includes(key)&&typeof v==="string"?id(v):key==="playerReferenceId"&&typeof v==="string"&&v.includes(":")?`${id(v.slice(0,v.lastIndexOf(":")))}${v.slice(v.lastIndexOf(":"))}`:sourceIds(v)])):value;
  const remapWorldSettings = (text: Json) => {
    if (typeof text !== "string") return text;
    const settings = parseJson(text);
    if (isObject(settings.epilogue)) {
      settings.epilogue = {
        ...settings.epilogue,
        ...(typeof settings.epilogue.headId === "string" ? { headId: id(settings.epilogue.headId) } : {}),
        ...(typeof settings.epilogue.lineId === "string" ? { lineId: id(settings.epilogue.lineId) } : {}),
      };
      return JSON.stringify(settings);
    }
    return text;
  };
  return {
    ...a,
    world: {
      ...a.world,
      id: worldId,
      current_line_id: id(a.world.current_line_id),
      title: `${a.world.title as string}（导入）`,
      ...(a.world.settings_json != null ? { settings_json: remapWorldSettings(a.world.settings_json) } : {}),
    },
    nodes: a.nodes.map((n) => {
      const record = parseJson(n.record_json);
      if (record.continuity) record.continuity = remapContinuity(record.continuity, old => id(old)!);
      return { ...n, id: id(n.id), world_id: worldId, parent_id: id(n.parent_id), last_child_id: n.last_child_id == null ? null : id(n.last_child_id), meta_json: mapMeta(n.meta_json), ...(n.record_json != null ? { record_json: JSON.stringify(record) } : {}) };
    }),
    states: a.states.map((s) => ({ ...s, node_id: id(s.node_id), state_json: JSON.stringify(mapState(JSON.parse(String(s.state_json)))) })),
    lines: a.lines.map((l) => ({ ...l, id: id(l.id), world_id: worldId, node_id: id(l.node_id) })),
    pins: a.pins.map((p) => ({ ...p, id: id(p.id), world_id: worldId, origin_node_id: id(p.origin_node_id) })),
    chapters: a.chapters.map((c) => ({ ...c, id: id(c.id), world_id: worldId, first_node_id: id(c.first_node_id), last_node_id: id(c.last_node_id) })),
    ...(a.storyNotes ? { storyNotes: a.storyNotes.map((note) => ({
      ...note,
      scope: { ...note.scope, ...(note.scope.toNode ? { toNode: id(note.scope.toNode)! } : {}),
        ...(note.scope.previous ? { previous: { ...note.scope.previous,
          ...(note.scope.previous.toNode ? { toNode: id(note.scope.previous.toNode)! } : {}),
          ...(note.scope.previous.outlines ? { outlines: mapOutlines(note.scope.previous.outlines) } : {}),
        } } : {}) },
      progress: {
        ...note.progress,
        ...(note.progress.outlines ? { outlines: mapOutlines(note.progress.outlines) } : {}),
        ...(note.progress.routeNode ? { routeNode: id(note.progress.routeNode)! } : {}),
        ...(note.progress.update ? { update: { ...note.progress.update,
          ...(note.progress.update.baseToNode ? { baseToNode: id(note.progress.update.baseToNode)! } : {}),
          ...(note.progress.update.baseOutlines ? { baseOutlines: mapOutlines(note.progress.update.baseOutlines) } : {}),
        } } : {}),
      },
    })) } : {}),
    ...(a.pi ? {pi:{...a.pi,sessions:a.pi.sessions.map(item=>({...item,id:id(item.id)!,worldId:worldId!,lineId:id(item.lineId)!})),tasks:a.pi.tasks.map(item=>({...item,id:id(item.id)!,sessionId:id(item.sessionId)!,...(item.lineId ? {lineId:id(item.lineId)!} : {}),history:sourceIds(item.history)}))}} : {}),
    ...(a.factSources ? {factSources:a.factSources.map(item=>({...item,id:id(item.id),world_id:worldId,line_id:id(item.line_id),node_id:id(item.node_id),task_id:id(item.task_id),batch_id:id(item.batch_id),source_json:JSON.stringify(sourceIds(JSON.parse(String(item.source_json)))),resource_id:["node","state","people","protagonist","places","cards","goals","facts"].includes(String(item.resource_kind))&&item.resource_id ? id(item.resource_id):item.resource_id}))} : {}),
    ...(a.factCorrections ? {factCorrections:a.factCorrections.map(item=>({...item,id:id(item.id),world_id:worldId,node_id:id(item.node_id),original_node_id:id(item.original_node_id)}))} : {}),
    ...(a.version >= 5 && a.agent ? { agent: {
      sessions: a.agent.sessions.map((session) => ({ ...session, id: id(session.id), world_id: worldId, line_id: id(session.line_id) })),
      tasks: a.agent.tasks.map((task) => ({ ...task, id: id(task.id)!, sessionId: id(task.sessionId)! })),
      messages: a.agent.messages.map((message) => ({ ...message, id: id(message.id), session_id: id(message.session_id), task_id: id(message.task_id) })),
      ...(a.agent.links ? { links: a.agent.links.map((link) => ({ sessionId: id(link.sessionId)!, parentSessionId: id(link.parentSessionId)!, parentMessageId: id(link.parentMessageId)! })) } : {}),
      ...(a.agent.subtasks ? { subtasks: a.agent.subtasks.map((task) => ({ ...task, id: id(task.id)!, taskId: id(task.taskId)! })) } : {}),
    } } : {}),
  };
}

/**
 * Play modes (R14) are optional: a script, challenge or pilot that is not in a
 * shape this version understands is dropped, and the rest of the world kept.
 */
function cleanModes(a: WorldArchive): WorldArchive {
  let settings: { pilot?: unknown } = {};
  try { settings = JSON.parse(String(a.world.settings_json)); } catch { /* unreadable settings fall back to defaults, as before */ }
  const world = settings?.pilot === undefined || settings.pilot === "player" || settings.pilot === "ai" ? a.world
    : { ...a.world, settings_json: JSON.stringify({ ...settings, pilot: undefined }) };
  const states = a.states.map((row) => {
    const json = row.state_json as string;
    if (!json.includes('"script"') && !json.includes('"challenge"')) return row;
    const state = JSON.parse(json) as { script?: unknown; challenge?: unknown };
    let changed = false;
    for (const [key, check] of [["script", checkScript], ["challenge", checkChallenge]] as const) {
      if (state[key] == null) continue;
      const checked = check(state[key]);
      state[key] = typeof checked === "string" ? undefined : checked;
      changed = true;
    }
    return changed ? { ...row, state_json: JSON.stringify(state) } : row;
  });
  return { ...a, world, states };
}

const insert = (table: string, fields: string[], row: Row): SqlStatement => ({
  sql: `INSERT INTO ${table} (${fields.join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`,
  params: fields.map((f) => (row[f] === undefined ? null : row[f]) as Json),
});

function cleanArchivedBook(b: SourceBook): SourceBook {
  return {
    ...b,
    sections: b.sections.map((sec) => {
      const { page, ...rest } = sec as BookSection & { page?: number | null };
      return page == null ? rest : { ...rest, page };
    }),
  };
}

function booksIdentical(a: SourceBook, b: SourceBook): boolean {
  if (a.title !== b.title || a.format !== b.format || a.sections.length !== b.sections.length) return false;
  for (let i = 0; i < a.sections.length; i++) {
    const sa = a.sections[i]!, sb = b.sections[i]!;
    if (sa.title !== sb.title || (sa.page ?? null) !== (sb.page ?? null) || sa.text !== sb.text) return false;
  }
  return true;
}

async function findIdenticalExistingBook(repo: Repo, target: SourceBook): Promise<SourceBook | null> {
  const byId = await getBook(repo, target.id);
  if (byId && booksIdentical(cleanArchivedBook(byId), target)) return byId;
  const candidates = await repo.platform.sql.query(
    "SELECT id FROM source_books WHERE title = ? AND format = ? LIMIT 8",
    [target.title, target.format],
  );
  for (const row of candidates) {
    const cid = String(row.id);
    if (cid === target.id) continue;
    const found = await getBook(repo, cid);
    if (found && booksIdentical(cleanArchivedBook(found), target)) return found;
  }
  return null;
}

/**
 * Writes an archive. `mode`: "new" always saves under fresh ids; "replace"
 * removes a world with the same id first. Returns the world's id. Throws with
 * the problems when the file cannot be used; the database is then untouched.
 */
export async function importWorld(repo: Repo, raw: unknown, mode: "new" | "replace"): Promise<string> {
  const problems = archiveProblems(raw);
  if (problems.length) throw new Error(problems.join("；"));
  const formal={...(raw as WorldArchive),agent:undefined};
  const archive = cleanModes(mode === "new" ? remap(formal) : formal);
  const worldId = archive.world.id as string;
  // Parents before children, so every foreign key holds as rows go in.
  const nodes = [...archive.nodes].sort((a, b) => (a.seq as number) - (b.seq as number));
  const statements: SqlStatement[] = [];
  // Never overwrite an existing book row in place. In "new" mode always allocate
  // fresh book/job ids; in "replace" mode reuse an already stored book only when
  // its chapters and text are byte-for-byte identical, avoiding multi-MB clones
  // and keeping reader highlights/progress attached.
  const bookIds = new Map<string, string>(), jobIds = new Map<string, string>();
  const reusedBookIds = new Set<string>(), reusedJobIds = new Set<string>();
  const existingSharedNotesByBook = new Map<string, Set<string>>();
  for (const bundle of archive.books ?? []) {
    const normalized = cleanArchivedBook(bundle.book);
    bundle.book = normalized;
    const identical = mode === "replace" ? await findIdenticalExistingBook(repo, normalized) : null;
    if (identical) {
      bookIds.set(normalized.id, identical.id);
      reusedBookIds.add(identical.id);
      const existingJobs = await repo.platform.sql.query("SELECT id, json FROM source_jobs WHERE book_id = ?", [identical.id]);
      const jobMap = new Map(existingJobs.map((r) => [String(r.id), String(r.json)]));
      for (const job of bundle.jobs) {
        const expectedStatus = job.status === "running" ? "paused" : job.status;
        const candidateJson = jobMap.get(job.id);
        if (candidateJson) {
          try {
            const parsed = JSON.parse(candidateJson);
            if (parsed.bookId === identical.id && parsed.completed === job.completed && parsed.total === job.total && parsed.status === expectedStatus) {
              jobIds.set(job.id, job.id);
              reusedJobIds.add(job.id);
              continue;
            }
          } catch { /* allocate fresh job id below */ }
        }
        jobIds.set(job.id, newId());
      }
      const sharedRows = await repo.platform.sql.query(
        "SELECT kind, title, scope_json, content FROM canon_notes WHERE book_id = ? AND world_id IS NULL",
        [identical.id],
      );
      existingSharedNotesByBook.set(
        identical.id,
        new Set(sharedRows.map((r) => `${String(r.kind)}\0${String(r.title)}\0${String(r.scope_json)}\0${String(r.content)}`)),
      );
    } else {
      bookIds.set(normalized.id, newId());
      for (const job of bundle.jobs) jobIds.set(job.id, newId());
    }
  }
  const mapSource = (value: any) => {
    if (value?.bookId && bookIds.has(value.bookId)) return { ...value, bookId: bookIds.get(value.bookId), ...(value.analysisId ? { analysisId: jobIds.get(value.analysisId) } : {}) };
    return value;
  };
  const mapJson = (text: Json, field: string) => {
    if (typeof text !== "string") return text;
    const value = JSON.parse(text);
    if (value?.[field]) value[field] = mapSource(value[field]);
    if (Array.isArray(value?.facts)) value.facts = value.facts.map((f: any) => ({ ...f, citations: f.citations.map((c: any) => ({ ...c, bookId: bookIds.get(c.bookId) ?? c.bookId })) }));
    return JSON.stringify(value);
  };
  const mapMeta = (text: Json) => {
    if (typeof text !== "string") return text;
    const meta = JSON.parse(text);
    if (meta?.reference) {
      meta.reference = { ...meta.reference, bookId: bookIds.get(meta.reference.bookId) ?? meta.reference.bookId, binding: mapSource(meta.reference.binding) };
    }
    if (meta?.openingSeed) meta.openingSeed = JSON.parse(mapJson(JSON.stringify(meta.openingSeed), "source") as string);
    if (meta?.revision?.corrections) meta.revision.corrections = meta.revision.corrections.map((c: any) => ({ ...c, citations: c.citations.map((v: any) => ({ ...v, bookId: bookIds.get(v.bookId) ?? v.bookId })) }));
    if (Array.isArray(meta?.carriedEdits)) meta.carriedEdits = meta.carriedEdits.map((edit: any) => ({ ...edit, record: edit.record ? { ...edit.record, ...(edit.record.sourceSet ? { sourceSet: mapSource(edit.record.sourceSet) } : {}) } : edit.record }));
    return JSON.stringify(meta);
  };
  for (const bundle of archive.books ?? []) {
    const bookId = bookIds.get(bundle.book.id)!;
    // A long novel can produce hundreds of thousands of index rows. Keep the
    // single import transaction without passing each row as a JS argument.
    if (!reusedBookIds.has(bookId)) {
      for (const statement of bookStatements({ ...bundle.book, id: bookId })) statements.push(statement);
    }
    for (const job of bundle.jobs) {
      if (reusedJobIds.has(job.id)) continue;
      const mapped = { ...job, id: jobIds.get(job.id)!, bookId, status: job.status === "running" ? "paused" : job.status };
      statements.push({ sql: "INSERT INTO source_jobs(id,book_id,json,created_at) VALUES(?,?,?,?)", params: [mapped.id, bookId, JSON.stringify(mapped), new Date().toISOString()] });
    }
    const book = { ...bundle.book, id: bookId }, chunks = chunksOf(book);
    for (const part of bundle.analysis) {
      if (reusedJobIds.has(part.jobId)) continue;
      const job = bundle.jobs.find((j) => j.id === part.jobId)!;
      const mappedJob = { ...job, id: jobIds.get(job.id)!, bookId };
      const result = sourceAnalysisResult(part.text, book, chunks[part.ordinal], mappedJob);
      statements.push({ sql: "INSERT INTO source_analysis(job_id,book_id,ordinal,section,text) VALUES(?,?,?,?,?)", params: [mappedJob.id, bookId, part.ordinal, part.section, result.text] });
      for (const statement of result.statements) statements.push(statement);
    }
  }
  let optionalTables = new Set<string>();
  let previousWorldBookId: string | null = null;
  if (mode === "replace") {
    const tableRows = await repo.platform.sql.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('execution_runs','pi_external_effects','world_execution_leases','settings','reader_progress','reader_bookmarks','reader_highlights','companion_sessions')",
    );
    optionalTables = new Set(tableRows.map((r) => String(r.name)));
    const [prevHeadState] = await repo.platform.sql
      .query(
        "SELECT s.state_json FROM worlds w JOIN lines l ON l.id = w.current_line_id JOIN states s ON s.node_id = l.node_id WHERE w.id = ?",
        [worldId],
      )
      .catch(() => []);
    if (prevHeadState?.state_json) {
      const prevParsed = parseJson(prevHeadState.state_json);
      if (typeof prevParsed.source?.bookId === "string") previousWorldBookId = prevParsed.source.bookId;
    }
    // Acquire SQLite write transaction first, then reject a concurrent owner.
    if (optionalTables.has("world_execution_leases")) {
      statements.push({sql:"INSERT INTO worlds(id,title,era_id,settings_json,created_at,updated_at,played_at) SELECT 'archive-guard',NULL,'','{}','','','' WHERE EXISTS(SELECT 1 FROM world_execution_leases WHERE world_id=? AND owner_id<>'' AND expires_at_ms>?)",params:[worldId,Date.now()]});
    }
    if (optionalTables.has("execution_runs")) statements.push({ sql: "DELETE FROM execution_runs WHERE world_id = ?", params: [worldId] });
    if (optionalTables.has("pi_external_effects")) statements.push({ sql: "DELETE FROM pi_external_effects WHERE world_id = ?", params: [worldId] });
    if (optionalTables.has("world_execution_leases")) statements.push({ sql: "DELETE FROM world_execution_leases WHERE world_id = ? OR (world_id LIKE ? || '#read:%' AND instr(world_id, ? || '#read:') = 1)", params: [worldId, worldId, worldId] });
    if (optionalTables.has("settings")) statements.push({ sql: "DELETE FROM settings WHERE key IN (?, ?)", params: [`autoplayUnusedNote:${worldId}`, `carriedDone:${worldId}`] });
    if (optionalTables.has("reader_progress")) statements.push({ sql: "DELETE FROM reader_progress WHERE target_type = 'world_novel' AND (target_id = ? OR (target_id LIKE ? || ':%' AND instr(target_id, ? || ':') = 1))", params: [worldId, worldId, worldId] });
    if (optionalTables.has("reader_bookmarks")) statements.push({ sql: "DELETE FROM reader_bookmarks WHERE target_type = 'world_novel' AND target_id = ?", params: [worldId] });
    if (optionalTables.has("reader_highlights")) statements.push({ sql: "DELETE FROM reader_highlights WHERE target_type = 'world_novel' AND (target_id = ? OR world_id = ?)", params: [worldId, worldId] });
    statements.push(
      { sql: "DELETE FROM pins WHERE world_id = ?", params: [worldId] },
      { sql: "DELETE FROM chapters WHERE world_id = ?", params: [worldId] },
      { sql: "DELETE FROM lines WHERE world_id = ?", params: [worldId] },
      { sql: "DELETE FROM nodes WHERE world_id = ?", params: [worldId] },
      { sql: "DELETE FROM worlds WHERE id = ?", params: [worldId] },
    );
  }
  statements.push(insert("worlds", WORLD_FIELDS, { ...archive.world, current_line_id: null }));
  for (const n of nodes) statements.push(insert("nodes", NODE_FIELDS, { ...n, last_child_id: null, record_json: mapJson(n.record_json, "sourceSet"), meta_json: mapMeta(n.meta_json) }));
  // Redo pointers, only where the node they point to came along.
  const nodeIds = new Set(nodes.map((n) => n.id));
  for (const n of nodes) if (n.last_child_id != null && nodeIds.has(n.last_child_id)) statements.push({ sql: "UPDATE nodes SET last_child_id = ? WHERE id = ?", params: [n.last_child_id as Json, n.id as Json] });
  for (const s of archive.states) statements.push(insert("states", ["node_id", "state_json"], { ...s, state_json: mapJson(s.state_json, "source") }));
  for (const l of archive.lines) statements.push(insert("lines", LINE_FIELDS, l));
  for (const p of archive.pins) statements.push(insert("pins", PIN_FIELDS, p));
  for (const c of archive.chapters) statements.push(insert("chapters", CHAPTER_FIELDS, c));
  for (const bundle of archive.books ?? []) {
    const mappedBookId = bookIds.get(bundle.book.id)!;
    const seenShared = existingSharedNotesByBook.get(mappedBookId);
    for (const note of bundle.notes ?? []) {
      const scopeStr = JSON.stringify(note.scope);
      if (note.worldId === null && seenShared) {
        const sig = `${note.kind}\0${note.title}\0${scopeStr}\0${note.content}`;
        if (seenShared.has(sig)) continue;
        seenShared.add(sig);
      }
      // Content/progress are data only: importing never starts a note worker.
      statements.push({sql:"INSERT INTO canon_notes(id,book_id,world_id,kind,title,scope_json,content,previous_content,refs_json,model,status,active,progress_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params:[newId(),mappedBookId,note.worldId===null?null:worldId,note.kind,note.title,scopeStr,note.content,note.previousContent??null,JSON.stringify(note.refs),note.model,note.status==="running"?"paused":note.status,note.active?1:0,JSON.stringify(note.progress),note.createdAt,note.updatedAt]});
    }
  }
  if (archive.version >= 8) for (const note of archive.storyNotes ?? []) {
    statements.push({ sql: "INSERT INTO story_notes(id,world_id,kind,title,scope_json,content,previous_content,refs_json,model,status,active,progress_json,origin_world_id,origin_title,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      params: [newId(), worldId, note.kind, note.title, JSON.stringify(note.scope), note.content, note.previousContent ?? null, JSON.stringify(note.refs), note.model, note.status === "running" ? "paused" : note.status, note.active ? 1 : 0, JSON.stringify(note.progress), note.originWorldId ?? null, note.originTitle ?? null, note.createdAt, note.updatedAt] });
  }
  statements.push({ sql: "UPDATE worlds SET current_line_id = ? WHERE id = ?", params: [archive.world.current_line_id as Json, worldId] });
  if (mode === "replace" && optionalTables.has("companion_sessions")) {
    const activeLines = archive.lines.filter((l) => l.deleted_at == null).map((l) => String(l.id));
    const currentLineId = String(archive.world.current_line_id ?? activeLines[0] ?? "");
    statements.push({ sql: "UPDATE companion_sessions SET pi_session_id = NULL WHERE bound_world_id = ?", params: [worldId] });
    if (activeLines.length && currentLineId) {
      statements.push({
        sql: `UPDATE companion_sessions SET bound_line_id = ? WHERE bound_world_id = ? AND (bound_line_id IS NULL OR bound_line_id NOT IN (${activeLines.map(() => "?").join(",")}))`,
        params: [currentLineId, worldId, ...activeLines],
      });
    }
    const currentLineRow = archive.lines.find((l) => l.id === archive.world.current_line_id);
    const restoredHeadState = currentLineRow ? archive.states.find((s) => s.node_id === currentLineRow.node_id) : undefined;
    const rawRestoredBookId = restoredHeadState ? parseJson(restoredHeadState.state_json).source?.bookId : undefined;
    const restoredBookId = typeof rawRestoredBookId === "string" ? (bookIds.get(rawRestoredBookId) ?? rawRestoredBookId) : null;
    for (const [oldId, newBookId] of bookIds) {
      if (oldId !== newBookId) {
        statements.push({ sql: "UPDATE companion_sessions SET bound_book_id = ? WHERE bound_world_id = ? AND bound_book_id = ?", params: [newBookId, worldId, oldId] });
      }
    }
    if (previousWorldBookId && restoredBookId && previousWorldBookId !== restoredBookId) {
      statements.push({ sql: "UPDATE companion_sessions SET bound_book_id = ? WHERE bound_world_id = ? AND bound_book_id = ?", params: [restoredBookId, worldId, previousWorldBookId] });
    }
  }
  const mapBooksDeep=(value:any):any=>Array.isArray(value)?value.map(mapBooksDeep):value&&typeof value==="object"?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,k==="bookId"&&typeof v==="string"?bookIds.get(v)??v:mapBooksDeep(v)])):value;
  if(archive.version>=7 && archive.pi) {
    let pi=repo.platform.execution?.agent ? archive.pi : preservePiMessageScalars(archive.pi, cleanReadablePi(archive.pi));
    if(repo.platform.execution?.agent) pi=await repo.platform.execution.agent({op:"archive_validate",worldId:String(worldId),lineIds:archive.lines.map(line=>line.id),pi:JSON.parse(JSON.stringify(pi))}) as unknown as PiReadableArchive;
    for(const session of pi.sessions) statements.push({sql:"INSERT INTO pi_sessions(id,world_id,line_id,title,created_at,updated_at) VALUES(?,?,?,?,?,?)",params:[session.id,worldId,session.lineId,session.title,session.createdAt,session.updatedAt]});
    for(const task of pi.tasks) {
      const session=pi.sessions.find(item=>item.id===task.sessionId)!;
      statements.push({sql:"INSERT INTO pi_tasks(id,session_id,world_id,line_id,text,status,policy,base_json,base_world_version,result_json,created_at,updated_at) VALUES(?,?,?,?,?,'archived',?,'{}','',?,?,?)",params:[task.id,task.sessionId,worldId,task.lineId ?? session.lineId,task.text,task.policy,JSON.stringify({history:mapBooksDeep(task.history),summary:"导入的只读助手历史"}),task.createdAt,task.updatedAt]});
    }
  }
  for(const source of archive.factSources??[]) statements.push(insert("story_fact_sources",["id","world_id","line_id","node_id","resource_kind","resource_id","batch_id","task_id","basis","claim","source_json","created_at"],{...source,source_json:JSON.stringify(mapBooksDeep(cleanSource(JSON.parse(String(source.source_json)))))}));
  for(const correction of archive.factCorrections??[])statements.push(insert("fact_corrections",["id","world_id","node_id","original_node_id","json","created_at"],{...correction,json:JSON.stringify(mapBooksDeep(JSON.parse(String(correction.json))))}));
  await repo.platform.sql.batch(statements);
  return worldId;
}
