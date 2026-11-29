// R43 audit fixes: each case reproduces one problem from the 0.22.4 audit.
import { describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import { exportWorld, importWorld } from "./archive";
import { migrate } from "./db/migrate";
import { Repo } from "./db/repo";
import { addReaderHighlight, listReaderHighlights } from "./reader/store";
import { hasBookExternalReferences, saveBook } from "./sources/library";
import { newBinding } from "./sources/types";
import { sampleState } from "./testing/fixtures";

async function setup() {
  const platform = await createMemoryPlatform();
  await migrate(platform);
  return { platform, repo: new Repo(platform) };
}

async function worldWithBook(repo: Repo) {
  const book = { id: "r43-book", title: "测试书", format: "txt" as const, createdAt: new Date().toISOString(), sections: [{ title: "第一章", text: "原著正文内容。" }] };
  await saveBook(repo, book);
  const state = sampleState();
  state.source = { ...newBinding(book.id, true), position: 0 };
  const made = await repo.createWorld({ title: "同人", eraId: "tang-748", opening: { parentId: null, kind: "opening", narrative: "开场。", state } });
  const mark = (targetType: "book" | "world_novel", targetId: string) => addReaderHighlight(repo, {
    targetType, targetId, worldId: made.world.id, sectionIndex: 0, sectionTitle: "第一章", paragraphIndex: 0,
    charStart: 0, charEnd: 2, selectedText: "原著", note: "", color: "cinnabar", nodeId: null,
  });
  await mark("book", book.id);
  await mark("world_novel", made.world.id);
  return { book, made };
}

describe("C1 marks on the original book survive replacing or deleting the world", () => {
  it("replace import keeps book marks made from inside the world", async () => {
    const { repo } = await setup();
    const { book, made } = await worldWithBook(repo);
    const backup = await exportWorld(repo, made.world.id);
    await importWorld(repo, backup, "replace");
    expect(await listReaderHighlights(repo, { targetType: "book", targetId: book.id })).toHaveLength(1);
    expect(await listReaderHighlights(repo, { targetType: "world_novel", targetId: made.world.id })).toHaveLength(0);
  });

  it("deleting the world keeps the book marks and drops their pointer to it", async () => {
    const { repo } = await setup();
    const { book, made } = await worldWithBook(repo);
    await repo.deleteWorld(made.world.id);
    const left = await listReaderHighlights(repo, { targetType: "book", targetId: book.id });
    expect(left).toHaveLength(1);
    expect(left[0]!.worldId).toBeNull();
    expect(await listReaderHighlights(repo, { targetType: "world_novel" })).toHaveLength(0);
  });
});

describe("C3/C9 the book reference check fails closed and counts companion chats", () => {
  it("a companion chat bound to the book counts as a reference", async () => {
    const { platform, repo } = await setup();
    const book = { id: "r43-c9", title: "书", format: "txt" as const, createdAt: new Date().toISOString(), sections: [{ title: "一", text: "正文。" }] };
    await saveBook(repo, book);
    expect(await hasBookExternalReferences(repo, book.id)).toBe(false);
    await platform.sql.batch([
      { sql: "CREATE TABLE IF NOT EXISTS companion_sessions (id TEXT PRIMARY KEY, bound_book_id TEXT)" },
      { sql: "INSERT INTO companion_sessions(id, bound_book_id) VALUES('c1', ?)", params: [book.id] },
    ]);
    expect(await hasBookExternalReferences(repo, book.id)).toBe(true);
  });

  it("a failing query is an error, not 'no references'", async () => {
    const { platform, repo } = await setup();
    const real = platform.sql.query.bind(platform.sql);
    platform.sql.query = async (sql: string, params?: any) => {
      if (/canon_notes/.test(sql) && !/sqlite_master/.test(sql)) throw new Error("database is locked");
      return real(sql, params);
    };
    await expect(hasBookExternalReferences(repo, "any-book")).rejects.toThrow("locked");
  });
});

import { mergeRecordPatch } from "./writing/assist";
describe("A7 op:remove in a record patch is a story change, not deleting the record entry", () => {
  it("someone leaving and an event struck stay in the record", () => {
    const merged = mergeRecordPatch(
      { people: [{ name: "张三", role: "同窗" }], timeline: [{ op: "add", date: "天宝七载", title: "入京" }], items: [{ name: "旧符", delta: 1 }] } as never,
      { people: [{ name: "张三", op: "remove" }], timeline: [{ op: "remove", id: "ev-1" }], items: [{ name: "旧符", op: "remove" }] },
    );
    expect(merged.people).toEqual([{ name: "张三", role: "同窗", op: "remove" }]);
    expect(merged.timeline).toEqual([{ op: "add", date: "天宝七载", title: "入京" }, { op: "remove", id: "ev-1" }]);
    // items have no op of their own, so op:remove still drops the mistaken entry.
    expect(merged.items).toEqual([]);
  });
});

import { Game } from "./game";
import * as tree from "./tree";
import { getNote, newStoryNote, saveNote } from "./sources/notes";
const LLM = { slot: "main", url: "https://test.invalid/v1/chat/completions", model: "test-main", auxModel: "test-aux", includeUsage: true };

describe("A8 the automatic 主线梗概 respects a pause and does not retry a failure every passage", () => {
  async function storyWithChapter() {
    const platform = await createMemoryPlatform();
    const game = await Game.open(platform, LLM as never);
    const { world } = await game.repo.createWorld({ title: "梗概", eraId: "free", opening: { parentId: null, kind: "opening", narrative: "开场", state: sampleState() } });
    const c = await tree.append(game.repo, await tree.cursor(game.repo, world.id), { kind: "turn", narrative: "第一回", state: sampleState() });
    await game.repo.addChapter({ worldId: world.id, firstNodeId: c.head.id, lastNodeId: c.head.id, title: "第一章", gist: "g", summary: "s", model: "m", promptVersion: "v1" });
    let calls = 0;
    platform.llm.stream = async (_req, onEvent) => { calls++; onEvent({ type: "error", message: "boom" } as never); throw new Error("服务出错"); };
    return { platform, game, world, calls: () => calls, setStream: (fn: typeof platform.llm.stream) => { platform.llm.stream = fn; } };
  }

  it("a note the player paused is left alone", async () => {
    const { game, world, calls } = await storyWithChapter();
    const note = { ...newStoryNote(world.id, "plot", { from: 0, to: 1, auto: true }, "主线梗概"), status: "paused" as const, progress: { parts: [], total: 1, held: true } };
    await saveNote(game.repo, note);
    await game.autoStoryPlot(world.id);
    expect(calls()).toBe(0);
  });

  it("a failed note is retried once for the same story end, not on every passage", async () => {
    const { game, world, calls } = await storyWithChapter();
    const note = { ...newStoryNote(world.id, "plot", { from: 0, to: 1, auto: true }, "主线梗概"), status: "failed" as const, progress: { parts: [], total: 1, error: "断网" } };
    await saveNote(game.repo, note);
    await game.autoStoryPlot(world.id);
    const afterFirst = calls();
    expect(afterFirst).toBeGreaterThan(0);
    expect((await getNote(game.repo, note.id))?.status).toBe("failed");
    await game.autoStoryPlot(world.id);
    await game.autoStoryPlot(world.id);
    expect(calls()).toBe(afterFirst);
  });
});

import { formatHighlightDate } from "./reader/store";
describe("G12 excerpt dates follow the device's clock", () => {
  it("shows the local day of a UTC timestamp", () => {
    const at = new Date(2026, 10, 24, 1, 30); // 01:30 local time
    expect(formatHighlightDate(at.toISOString())).toBe("2026-11-24");
    expect(formatHighlightDate("not a date")).toBe("未知日期");
  });
});

import { resplitBudgetMs } from "./sources/resplit";
describe("C2 re-splitting gets time in proportion to the book", () => {
  it("a 15 MB TXT with a built-in rule gets well over the old 800 ms", () => {
    expect(resplitBudgetMs({ preset: "chapter" } as never, 15_000_000)).toBeGreaterThanOrEqual(15_000);
    expect(resplitBudgetMs({ preset: "custom", customPattern: "^第" } as never, 10_000)).toBe(804);
  });
});
