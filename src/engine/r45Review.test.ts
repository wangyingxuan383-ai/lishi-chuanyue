import { describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import { archiveProblems, exportWorld, importWorld } from "./archive";
import { Game } from "./game";
import { invalidateBookPostingsCache, referenceContext, saveBook } from "./sources/library";
import { getNote, listStoryNotes, markNotesStale, newStoryNote, noteOffRoute, restorePrevious, saveNote, startNoteUpdate } from "./sources/notes";
import { newBinding, type SourceBook } from "./sources/types";
import { fakeLlm } from "./testing/fakeLlm";
import { sampleState } from "./testing/fixtures";

const llmConfig = { slot: "test", url: "https://example.invalid/v1/chat/completions", model: "test", includeUsage: true };
const epilogueText = "书生初抵长安，暂居西市。他替人抄书谋生，与店家相交，历经风雨而未失本心。数年后回望来路，虽无显赫功名，也留下一段守信重诺的往事。";

async function story(game: Game) {
  return game.repo.createWorld({ title: "审核用故事", eraId: "tang-748", settings: { autoUpkeep: false },
    opening: { kind: "opening", parentId: null, narrative: "初入长安。", state: sampleState() } });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("R45 round 1: asynchronous state and cache boundaries", () => {
  it.each(["advance", "trash", "clear"] as const)("does not apply an outdated epilogue after %s while the model is replying", async (action) => {
    const llm = fakeLlm([{ text: epilogueText }]);
    const entered = gate(), release = gate();
    const stream = llm.stream.bind(llm);
    llm.stream = async (...args) => { entered.resolve(); await release.promise; return stream(...args); };
    const game = await Game.open(await createMemoryPlatform(llm), llmConfig);
    const { world, node } = await story(game);
    if (action === "clear") await game.repo.updateSettings(world.id, { epilogue: {
      text: "旧结语", seal: "完", headId: node.id, lineId: world.currentLineId!, createdAt: "2026-11-30T00:00:00Z", model: "test", promptVersion: "epilogue-1",
    } });
    const pending = game.concludeWorld(world.id);
    await entered.promise;
    if (action === "advance") await game.repo.appendNode(world.id, world.currentLineId!, {
      parentId: node.id, kind: "turn", narrative: "次日另赴东市。", state: sampleState(),
    });
    else if (action === "trash") await game.repo.trashWorld(world.id);
    else await game.clearWorldEpilogue(world.id);
    release.resolve();
    await expect(pending).rejects.toThrow(/变化|结语|重新/);
    expect((await game.repo.getWorld(world.id))?.settings.epilogue ?? null).toBeNull();
    expect(await game.platform.sql.query("SELECT * FROM usage WHERE purpose='epilogue'")).toHaveLength(1);
  });

  it("keeps retrieval caches separate for databases with the same book id and revision", async () => {
    const a = await Game.open(await createMemoryPlatform(), null);
    const b = await Game.open(await createMemoryPlatform(), null);
    const book = (reversed: boolean): SourceBook => ({
      id: "shared-book-id", title: "同一份导入标识", format: "txt", createdAt: "2026-11-30T00:00:00Z",
      sections: ["钥匙藏在古塔密室。", "旅人在客栈歇脚。"].map((text, index, all) => ({ title: `第${index + 1}章`, text: reversed ? all[1 - index] : text })),
    });
    await saveBook(a.repo, book(false));
    await saveBook(b.repo, book(true));
    invalidateBookPostingsCache();
    const binding = newBinding("shared-book-id");
    const first = await referenceContext(a.repo, binding, "古塔密室钥匙", 800);
    const second = await referenceContext(b.repo, binding, "古塔密室钥匙", 800);
    expect(first?.passages[0]?.section).toBe(0);
    expect(second?.passages[0]?.section).toBe(1);
    expect(second?.passages[0]?.text).toContain("古塔密室");
  });

  it("marks notes stale when an edited turn is only covered by a deferred chapter outline", async () => {
    const game = await Game.open(await createMemoryPlatform(), null);
    const { world } = await story(game);
    const note = newStoryNote(world.id, "plot", { from: 0, to: 2, auto: true }, "主线梗概");
    note.status = "done";
    note.content = "第一回总纲";
    note.progress.outlines = [{ batch: 0, from: 3, to: 4, text: "第二回尚未合并的摘要" }];
    await saveNote(game.repo, note);
    expect(await markNotesStale(game.repo, world.id, 3)).toBe(1);
    expect((await getNote(game.repo, note.id))?.scope.staleFrom).toBe(3);
  });

  it("anchors deferred chapter outlines to their route and remaps them when importing as a new world", async () => {
    const game = await Game.open(await createMemoryPlatform(fakeLlm([{ text: "第一回总纲" }])), llmConfig);
    const { world, node } = await story(game);
    let prev = node;
    const chapterEnds = [node.id];
    for (let chapter = 0; chapter < 2; chapter++) {
      const next = await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: prev.id, kind: "turn", narrative: `经历第${chapter + 1}章。`, state: sampleState(),
      });
      await game.repo.addChapter({ worldId: world.id, firstNodeId: next.id, lastNodeId: next.id,
        title: `第${chapter + 1}章`, gist: "章末概述", summary: `第${chapter + 1}章的详细经历`, model: "test", promptVersion: "test" });
      await game.autoStoryPlot(world.id, { background: true });
      prev = next;
      chapterEnds.push(next.id);
    }
    const note = (await listStoryNotes(game.repo, world.id))[0];
    expect(noteOffRoute(note, new Set(chapterEnds.slice(0, 2)))).toBe(true);
    note.previousContent = "可恢复的旧版";
    note.scope.previous = { to: note.scope.to, toNode: note.scope.toNode, outlines: note.progress.outlines };
    await saveNote(game.repo, note, true);
    const archive = await exportWorld(game.repo, world.id);
    expect(archiveProblems(archive)).toEqual([]);
    const importedId = await importWorld(game.repo, archive, "new");
    const imported = (await listStoryNotes(game.repo, importedId))[0];
    const nodes = await game.platform.sql.query("SELECT id FROM nodes WHERE world_id=?", [importedId]);
    expect(noteOffRoute(imported, new Set(nodes.map((n) => String(n.id))))).toBe(false);
    const outline = imported.progress.outlines!.at(-1)!;
    expect(outline.toNode).toBeTruthy();
    expect(nodes.some((n) => n.id === outline.toNode)).toBe(true);
    const restored = await restorePrevious(game.repo, imported.id);
    expect(restored?.progress.outlines?.at(-1)?.toNode).toBe(outline.toNode);
    // Unfinished updates have a separate snapshot, which must follow the same remapping rule.
    await saveNote(game.repo, startNoteUpdate(note, 2), true);
    const pendingArchive = await exportWorld(game.repo, world.id);
    const pendingId = await importWorld(game.repo, pendingArchive, "new");
    const pending = (await listStoryNotes(game.repo, pendingId))[0];
    const pendingNodes = await game.platform.sql.query("SELECT id FROM nodes WHERE world_id=?", [pendingId]);
    expect(pendingNodes.some((n) => n.id === pending.progress.update?.baseOutlines?.at(-1)?.toNode)).toBe(true);
    const malformed = structuredClone(pendingArchive);
    (malformed.storyNotes![0].progress.update as any).baseOutlines = {};
    expect(archiveProblems(malformed)).not.toEqual([]);
  });
});
