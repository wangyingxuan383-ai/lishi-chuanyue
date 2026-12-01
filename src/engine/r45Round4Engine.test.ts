import { describe, expect, it } from "vitest";
import type { ExecutionSnapshot, Platform, StreamEvent } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { CompanionClient, sendCompanionMessage } from "./companion";
import { newId } from "./db/repo";
import { Game } from "./game";
import { parseChunk, streamChat } from "./llm/chat";
import { buildNovelBook, determineNovelStatusLine, epilogueMatchesPath } from "./novel";
import {
  carryNotes,
  getNote,
  listStoryNotes,
  newStoryNote,
  noteBriefTitle,
  noteOffRoute,
  notesForTurn,
  restorePrevious,
  saveNote,
} from "./sources/notes";
import { fakeLlm } from "./testing/fakeLlm";
import { sampleState } from "./testing/fixtures";
import * as tree from "./tree";
import {
  extractCachedTokens,
  storyHealthReport,
  turnTimeline,
  turnUsage,
  worldUsage,
} from "./usage";
import { startWriting } from "./writing/assist";

const TEST_LLM = {
  slot: "test",
  url: "https://example.invalid/v1/chat/completions",
  model: "test-main",
  auxModel: "test-aux",
  includeUsage: true,
};

const EPILOGUE_BODY =
  "书生初入长安，寄寓西市邸店，以抄书算账自给。历经风雪而不改其志，与邻里守望相助，终偿旧债，于市井烟火间留下一段温厚佳话。\n【印】守心";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ZERO_BUDGET = { modelRequests: 0, toolCalls: 0, corrections: 0, activeMs: 0 };

function streamEventsLlm(events: StreamEvent[]): Platform["llm"] {
  return {
    async stream(_req, onEvent) {
      queueMicrotask(() => events.forEach(onEvent));
      return newId();
    },
    cancel: async () => {},
    resume: async () => ({ active: false, events: [] }),
    list: async () => [],
    ack: async () => {},
    get: async () => ({ status: 200, body: "" }),
    getPublic: async () => ({ status: 200, body: "" }),
    setNetwork: async () => {},
  };
}

function streamWithUsage(text: string, usage: Record<string, unknown>): Platform["llm"] {
  return streamEventsLlm([
    {
      type: "data",
      data: JSON.stringify({
        choices: [{ delta: { content: text }, finish_reason: "stop" }],
        usage,
      }),
    },
    { type: "done" },
  ]);
}

describe("R45 Round 4 — TS Engine, Notes, Epilogue & Cached Usage Fixes", () => {
  describe("P1-4 + P2-2 + P3-2: story notes carry, trailing outlines in turn context, and restorePrevious staleFrom", () => {
    it("P1-4: carryNotes folds unmerged trailing progress.outlines into content, deduplicates & strips toNode, and resets old-world scope fields", async () => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world: w1, node: open1 } = await game.repo.createWorld({
        title: "长安前传",
        eraId: "tang-748",
        opening: { kind: "opening", parentId: null, narrative: "初抵长安。", state: sampleState() },
      });
      const t1 = await game.repo.appendNode(w1.id, w1.currentLineId!, {
        parentId: open1.id,
        kind: "turn",
        narrative: "第一回剧情。",
        state: sampleState(),
      });
      const t2 = await game.repo.appendNode(w1.id, w1.currentLineId!, {
        parentId: t1.id,
        kind: "turn",
        narrative: "第二回剧情。",
        state: sampleState(),
      });

      // Simulate an even-numbered chapter deferred in `progress.outlines` (`from > scope.to`) plus old-world `staleFrom`/`toNode`/`auto`/`previous`
      const plot = newStoryNote(
        w1.id,
        "plot",
        {
          from: 0,
          to: 1,
          toNode: t1.id,
          staleFrom: 1,
          auto: true,
          autoTriedTo: 1,
          previous: { to: 0, toNode: open1.id, staleFrom: 0 },
        },
        "主线梗概",
      );
      plot.status = "done";
      plot.content = "第1回《初入西市》：主角在邸店安顿下来。";
      plot.previousContent = "旧版总纲";
      plot.progress = {
        parts: [],
        total: 0,
        outlines: [
          { batch: 0, from: 0, to: 1, text: "第1回细纲", toNode: t1.id },
          { batch: 1, from: 2, to: 2, text: "第2回《胡商风波》：识破波斯假珠获赏五十文。", toNode: t2.id },
          { batch: 2, from: 2, to: 2, text: "第2回《胡商风波》：重复条目不应重复拼接。", toNode: t2.id },
        ],
      };
      await saveNote(game.repo, plot);

      const person = newStoryNote(
        w1.id,
        "person",
        { subject: "王掌柜", aliases: ["老王"], from: 0, to: 2, toNode: t2.id, staleFrom: 1 },
        "人物：王掌柜",
      );
      person.status = "done";
      person.content = "王掌柜为人精明却守信。";
      await saveNote(game.repo, person);

      const { world: w2 } = await game.repo.createWorld({
        title: "洛阳新篇",
        eraId: "tang-748",
        opening: { kind: "opening", parentId: null, narrative: "转赴洛阳。", state: sampleState() },
      });

      expect(await carryNotes(game.repo, [plot.id, person.id], w2.id, { worldId: w1.id, title: w1.title })).toBe(2);
      const carriedList = await listStoryNotes(game.repo, w2.id);
      const carriedPlot = carriedList.find((n) => n.kind === "plot")!;
      const carriedPerson = carriedList.find((n) => n.kind === "person")!;

      // Even-numbered unmerged chapter is preserved in carried content!
      expect(carriedPlot.content).toContain("第1回《初入西市》");
      expect(carriedPlot.content).toContain("第2回《胡商风波》：识破波斯假珠获赏五十文。");
      expect(carriedPlot.content).not.toContain("重复条目不应重复拼接");

      // Scope is stripped to `{}` on plot note and keeps only `subject`/`aliases` on person note
      expect(carriedPlot.scope).toEqual({});
      expect(carriedPerson.scope).toEqual({ subject: "王掌柜", aliases: ["老王"] });
      expect(carriedPlot.previousContent ?? null).toBeNull();
      expect(noteBriefTitle(carriedPlot)).toBe("主线梗概（前作《长安前传》）");
      expect(noteOffRoute(carriedPlot, new Set())).toBe(false);

      // `preservedOutlines` are deduplicated by `from`/`to` and stripped of `toNode`
      expect(carriedPlot.progress.outlines).toEqual([
        { batch: 0, from: 0, to: 1, text: "第1回细纲" },
        { batch: 1, from: 2, to: 2, text: "第2回《胡商风波》：识破波斯假珠获赏五十文。" },
      ]);
      expect(carriedPlot.progress.outlines?.some((o) => "toNode" in o)).toBe(false);

      // Carried notes recall cleanly in sequel turns without double-appending preservedOutlines
      const sequelBriefs = await notesForTurn(game.repo, null, w2.id, "老王托人捎信来洛阳");
      expect(sequelBriefs.map((b) => b.title)).toEqual([
        "人物：王掌柜（前作《长安前传》）",
        "主线梗概（前作《长安前传》）",
      ]);
      const plotBrief = sequelBriefs.find((b) => b.kind === "plot")!;
      expect(plotBrief.content.match(/胡商风波/g)?.length).toBe(1);
    });

    it("P2-2: notesForTurn enriches active story notes with route-valid unmerged progress.outlines and highest priorityOrder without mutating DB", async () => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world, node: opening } = await game.repo.createWorld({
        title: "曲江探案",
        eraId: "tang-748",
        opening: { kind: "opening", parentId: null, narrative: "上元夜。", state: sampleState() },
      });
      const t1 = await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: opening.id,
        kind: "turn",
        narrative: "西市查访。",
        state: sampleState(),
      });
      const t2 = await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: t1.id,
        kind: "turn",
        narrative: "曲江夜宴。",
        state: sampleState(),
      });

      const plot = newStoryNote(world.id, "plot", { from: 0, to: 1, toNode: t1.id, auto: true }, "主线梗概");
      plot.status = "done";
      plot.content = "开篇总纲：上元夜入城。\n\n第1回总纲：西市查访旧案。";
      plot.progress = {
        parts: [],
        total: 0,
        outlines: [
          { batch: 0, from: 0, to: 1, text: "第1回细纲", toNode: t1.id },
          { batch: 1, from: 2, to: 2, text: "第2回《曲江夜宴》：截获漕运密信。", toNode: t2.id },
        ],
      };
      await saveNote(game.repo, plot);

      const briefs = await notesForTurn(game.repo, null, world.id, "继续追查密信");
      expect(briefs).toHaveLength(1);
      const brief = briefs[0]!;
      expect(brief.content).toContain("第1回总纲：西市查访旧案。");
      expect(brief.content).toContain("第2回《曲江夜宴》：截获漕运密信。");

      // Newest trailing chapter line gets highest priority (`priorityOrder[0]` === last line index `2`)
      const nonEmptyLines = brief.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      expect(nonEmptyLines).toHaveLength(3);
      expect(nonEmptyLines[2]).toContain("第2回《曲江夜宴》");
      expect(brief.priorityOrder).toEqual([2, 1, 0]);
      expect(brief.outlines?.map((o) => [o.from, o.to])).toEqual([
        [0, 1],
        [2, 2],
      ]);

      // Stored DB row was NOT mutated
      const stored = (await getNote(game.repo, plot.id))!;
      expect(stored.content).toBe("开篇总纲：上元夜入城。\n\n第1回总纲：西市查访旧案。");
      expect(stored.progress.outlines).toHaveLength(2);

      // Rewinding before `t2.id` marks the note off-route per D195 (matching CanonNotes UI and Rust read_notes)
      await game.undo(world.id);
      expect(await notesForTurn(game.repo, null, world.id, "继续追查密信")).toEqual([]);
    });

    it("P3-2: restorePrevious preserves staleFrom when a turn within the restored version's range was edited", async () => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world } = await game.repo.createWorld({
        title: "札记回退过期标记",
        eraId: "tang-748",
        opening: { kind: "opening", parentId: null, narrative: "开场。", state: sampleState() },
      });

      // Case A: V1 (`0..3`, clean) updated to V2 (`0..6`), then turn 2 edited (`staleFrom = 2 <= 3`)
      const note = newStoryNote(
        world.id,
        "plot",
        {
          from: 0,
          to: 6,
          staleFrom: 2,
          previous: {
            to: 3,
            refs: [],
            title: "主线梗概（至第 3 回合）",
          },
        },
        "主线梗概（至第 6 回合）",
      );
      note.status = "done";
      note.content = "V2正文（0..6）";
      note.previousContent = "V1正文（0..3）";
      await saveNote(game.repo, note);

      const restoredV1 = (await restorePrevious(game.repo, note.id))!;
      expect(restoredV1.content).toBe("V1正文（0..3）");
      expect(restoredV1.scope.to).toBe(3);
      expect(restoredV1.scope.staleFrom).toBe(2);

      // Case B: If `back.staleFrom = 3` and current `staleFrom = 1`, `Math.min(3, 1)` = `1` wins
      await saveNote(
        game.repo,
        {
          ...restoredV1,
          scope: {
            ...restoredV1.scope,
            staleFrom: 1,
            previous: { ...restoredV1.scope.previous, to: 6, staleFrom: 3 },
          },
        },
        true,
      );
      const swappedV2 = (await restorePrevious(game.repo, note.id))!;
      expect(swappedV2.scope.to).toBe(6);
      expect(swappedV2.scope.staleFrom).toBe(1);

      // Case C: Turn 5 edited (`5 > back.to = 3`) -> V1 is NOT marked stale, while V2 keeps `staleFrom = 5` in `previous`
      const cleanInV1 = newStoryNote(
        world.id,
        "plot",
        {
          from: 0,
          to: 6,
          staleFrom: 5,
          previous: { to: 3, refs: [], title: "V1" },
        },
        "V2",
      );
      cleanInV1.status = "done";
      cleanInV1.content = "V2";
      cleanInV1.previousContent = "V1";
      await saveNote(game.repo, cleanInV1);
      const backClean = (await restorePrevious(game.repo, cleanInV1.id))!;
      expect(backClean.scope.staleFrom).toBeUndefined();
      expect(backClean.scope.previous?.staleFrom).toBe(5);
    });
  });

  describe("P1-5 + P2-6: epilogue dedup, ~maintain upkeep tolerance, branch/partial-autoplay/variant clearing & novel matching", () => {
    it("P2-6 + P1-5: concludeWorld deduplicates concurrent calls and tolerates background upkeep edit nodes mid-flight while rejecting real edits", async () => {
      const entered1 = gate();
      const release1 = gate();
      const entered2 = gate();
      const release2 = gate();
      let callCount = 0;
      const baseLlm = fakeLlm([{ text: EPILOGUE_BODY }, { text: EPILOGUE_BODY }]);
      const origStream = baseLlm.stream.bind(baseLlm);
      baseLlm.stream = async (...args) => {
        callCount += 1;
        if (callCount === 1) {
          entered1.resolve();
          await release1.promise;
        } else if (callCount === 2) {
          entered2.resolve();
          await release2.promise;
        }
        return origStream(...args);
      };

      const game = await Game.open(await createMemoryPlatform(baseLlm), TEST_LLM);
      const { world, node: opening } = await game.repo.createWorld({
        title: "并发结语与后台整理",
        eraId: "tang-748",
        settings: { autoUpkeep: false },
        opening: { kind: "opening", parentId: null, narrative: "初入长安。", state: sampleState() },
      });
      const t1 = await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: opening.id,
        kind: "turn",
        narrative: "西市安身。",
        state: sampleState(),
      });

      // Fire two concurrent concludeWorld calls (e.g. EpilogueSheet closed & reopened)
      const p1 = game.concludeWorld(world.id);
      const p2 = game.concludeWorld(world.id);
      await entered1.promise;

      // Append a background `~maintain` upkeep edit node while the LLM call is in flight!
      const upkeepNode = await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: t1.id,
        kind: "edit",
        actionText: "AI 整理了设定集",
        narrative: "",
        state: sampleState(),
        meta: { by: "AI", upkeep: true },
      });

      release1.resolve();
      const [ep1, ep2] = await Promise.all([p1, p2]);
      expect(callCount).toBe(1);
      expect(ep1).toEqual(ep2);
      expect(ep1.seal).toBe("守心");
      // `headId` advanced cleanly to `upkeepNode.id`!
      expect(ep1.headId).toBe(upkeepNode.id);
      expect((await game.repo.getWorld(world.id))?.settings.epilogue?.headId).toBe(upkeepNode.id);
      expect(await game.platform.sql.query("SELECT id FROM usage WHERE purpose='epilogue'")).toHaveLength(1);

      // `setupOf` strips `epilogue` so "再来一局同样设定" never inherits the seal
      const derived = await game.setupOf(world.id);
      expect(derived?.settings.epilogue).toBeUndefined();

      // Now withdraw seal, start a second concludeWorld, and append a NON-upkeep player edit mid-flight -> must reject!
      await game.clearWorldEpilogue(world.id);
      const p3 = game.concludeWorld(world.id);
      await entered2.promise;
      await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: upkeepNode.id,
        kind: "edit",
        actionText: "你修改了设定",
        narrative: "",
        state: sampleState(),
        meta: {},
      });
      release2.resolve();
      await expect(p3).rejects.toThrow(/变化|重新/);
      expect((await game.repo.getWorld(world.id))?.settings.epilogue ?? null).toBeNull();
    });

    it("P1-5: branch isolation on missing result.lineId, partial autoplay (draft.steps > 0), and variant regeneration", async () => {
      const snapshots = new Map<string, ExecutionSnapshot>();
      const basePlatform = await createMemoryPlatform();
      const platform: Platform = {
        ...basePlatform,
        execution: {
          async agent() {
            return null;
          },
          async start(planJson) {
            const plan = planJson as { id: string; worldId: string; lineId: string; baseId: string | null; kind: string };
            const node = await game.repo.appendNode(plan.worldId, plan.lineId, {
              parentId: plan.baseId,
              kind: "turn",
              narrative: `新生成的${plan.kind}段落。`,
              state: sampleState(),
            });
            snapshots.set(plan.id, {
              id: plan.id,
              worldId: plan.worldId,
              status: "committed",
              budget: ZERO_BUDGET,
              draft: null,
              result: { nodeId: node.id, lineId: plan.lineId },
              error: null,
              events: [],
            });
            return plan.id;
          },
          async snapshot(id) {
            const snap = snapshots.get(id);
            if (!snap) throw new Error(`missing snapshot ${id}`);
            return snap;
          },
          async stop() {
            return { executionId: null, status: "cancelled", accepted: true, settled: true };
          },
          async resume() {},
          async list() {
            return [];
          },
          async settle(s) {
            return { state: s, chips: [], log: [] };
          },
        },
      };
      const game = await Game.open(platform, TEST_LLM);
      const { world, node: opening } = await game.repo.createWorld({
        title: "分支结语隔离测试",
        eraId: "tang-748",
        settings: { autoUpkeep: false },
        opening: { kind: "opening", parentId: null, narrative: "开场。", state: sampleState() },
      });
      const mainLineId = world.currentLineId!;
      const t1 = await game.repo.appendNode(world.id, mainLineId, {
        parentId: opening.id,
        kind: "turn",
        actionMode: "do",
        actionText: "前往西市",
        narrative: "第一回正文。",
        state: sampleState(),
      });
      const altLine = await game.repo.createLine(world.id, opening.id, "支线", false);

      const seedEpilogue = async () => {
        const cur = await tree.cursor(game.repo, world.id);
        await game.repo.updateSettings(world.id, {
          epilogue: {
            text: "主线列传结语。",
            seal: "完",
            headId: cur.head.id,
            lineId: mainLineId,
            createdAt: "2026-12-01T00:00:00.000Z",
            model: "test-main",
            promptVersion: "epilogue-1",
          },
        });
      };

      await seedEpilogue();

      // 1. `followExecution` on `altLine` where `result.lineId` is omitted: reads `line_id` from `execution_runs` and does NOT wipe `mainLine`'s epilogue!
      const altTurnNode = await game.repo.appendNode(world.id, altLine.id, {
        parentId: opening.id,
        kind: "turn",
        narrative: "支线第一回。",
        state: sampleState(),
      });
      await platform.sql.batch([
        {
          sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          params: [
            "run-alt-turn",
            world.id,
            altLine.id,
            opening.id,
            "committed",
            JSON.stringify({ kind: "turn", lineId: altLine.id }),
            "{}",
            "{}",
            JSON.stringify({ nodeId: altTurnNode.id }),
            "2026-12-01T00:01:00Z",
            "2026-12-01T00:01:02Z",
          ],
        },
      ]);
      snapshots.set("run-alt-turn", {
        id: "run-alt-turn",
        worldId: world.id,
        status: "committed",
        budget: ZERO_BUDGET,
        draft: null,
        // Deliberately omit `lineId` in `result`!
        result: { nodeId: altTurnNode.id },
        error: null,
        events: [],
      });
      await game.followExecution("run-alt-turn", () => {}).done;
      expect((await game.repo.getWorld(world.id))?.settings.epilogue?.seal).toBe("完");

      // 2. Partial `autoplay` (`status: "failed"`, `draft.steps: 1`) on `altLine` still preserves `mainLine`'s epilogue
      await platform.sql.batch([
        {
          sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          params: [
            "run-alt-auto",
            world.id,
            altLine.id,
            altTurnNode.id,
            "failed",
            JSON.stringify({ kind: "autoplay", lineId: altLine.id }),
            "{}",
            JSON.stringify({ steps: 1 }),
            "{}",
            "2026-12-01T00:02:00Z",
            "2026-12-01T00:02:05Z",
          ],
        },
      ]);
      snapshots.set("run-alt-auto", {
        id: "run-alt-auto",
        worldId: world.id,
        status: "failed",
        budget: ZERO_BUDGET,
        error: "中途断线",
        draft: { steps: 1 },
        result: null,
        events: [],
      });
      await game.followExecution("run-alt-auto", () => {}).done;
      expect((await game.repo.getWorld(world.id))?.settings.epilogue?.seal).toBe("完");

      // 3. Partial `autoplay` (`status: "failed"`, `draft.steps: 1`) on `mainLine` DOES clear `mainLine`'s epilogue!
      await platform.sql.batch([
        {
          sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          params: [
            "run-main-auto-partial",
            world.id,
            mainLineId,
            t1.id,
            "failed",
            JSON.stringify({ kind: "autoplay", lineId: mainLineId }),
            "{}",
            JSON.stringify({ steps: 1 }),
            "{}",
            "2026-12-01T00:03:00Z",
            "2026-12-01T00:03:05Z",
          ],
        },
      ]);
      snapshots.set("run-main-auto-partial", {
        id: "run-main-auto-partial",
        worldId: world.id,
        status: "failed",
        budget: ZERO_BUDGET,
        error: "第2步失败",
        draft: { steps: 1 },
        result: null,
        events: [],
      });
      await game.followExecution("run-main-auto-partial", () => {}).done;
      expect((await game.repo.getWorld(world.id))?.settings.epilogue).toBeNull();

      // 4. `regenerate` (`kind === "variant"`) on `mainLine` clears `mainLine`'s epilogue!
      await seedEpilogue();
      await game.regenerate(world.id, "换一种写法", () => {}).done;
      expect((await game.repo.getWorld(world.id))?.settings.epilogue).toBeNull();
    });

    it("P1-5: novel.ts epilogueMatchesPath omits stale 终章 · 结语 and —— 本卷完 —— on rewound or advanced paths while allowing trailing upkeep edits", async () => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world, node: opening } = await game.repo.createWorld({
        title: "长安卷宗",
        eraId: "tang-748",
        opening: { kind: "opening", parentId: null, narrative: "初入长安。", state: sampleState() },
      });
      const lineId = world.currentLineId!;
      const t1 = await game.repo.appendNode(world.id, lineId, {
        parentId: opening.id,
        kind: "turn",
        narrative: "第一回正文。",
        state: sampleState(),
      });
      const t2 = await game.repo.appendNode(world.id, lineId, {
        parentId: t1.id,
        kind: "turn",
        narrative: "第二回正文。",
        state: sampleState(),
      });
      const upkeepAfterT2 = await game.repo.appendNode(world.id, lineId, {
        parentId: t2.id,
        kind: "edit",
        actionText: "AI 整理了设定集",
        narrative: "",
        state: sampleState(),
        meta: { by: "AI", upkeep: true },
      });

      const ep = {
        text: "列传终章正文。",
        seal: "守心",
        headId: t2.id,
        lineId,
        createdAt: "2026-12-01T00:00:00Z",
        model: "test-main",
        promptVersion: "epilogue-1",
      };
      await game.repo.updateSettings(world.id, { epilogue: ep });

      // Path `[opening, t1, t2, upkeepAfterT2]` only has an upkeep edit after `t2` -> matches!
      const line = (await game.repo.getLine(lineId))!;
      const pathWithUpkeep = await game.repo.path(upkeepAfterT2.id);
      expect(epilogueMatchesPath(ep, line, pathWithUpkeep)).toBe(true);
      const novelAtHead = (await buildNovelBook(game.repo, world.id))!;
      expect(novelAtHead.statusLine).toBe("—— 本卷完 ——");
      expect(novelAtHead.sections.some((s) => s.kind === "epilogue" && s.title === "终章 · 结语")).toBe(true);

      // Rewound via `undo` (moves line back past `upkeepAfterT2` + `t2` to `t1`): `epilogue` stays saved for `redo`,
      // but `buildNovelBook` & `determineNovelStatusLine` must NOT export the future `t2` epilogue!
      await game.undo(world.id);
      expect((await game.repo.getWorld(world.id))?.settings.epilogue?.seal).toBe("守心");
      const novelRewound = (await buildNovelBook(game.repo, world.id))!;
      expect(novelRewound.statusLine).toBe("—— 未完待续 ——");
      expect(novelRewound.sections.some((s) => s.kind === "epilogue")).toBe(false);

      // `redo` returns to `upkeepAfterT2`: `终章 · 结语` reappears!
      await game.redo(world.id);
      const novelRedone = (await buildNovelBook(game.repo, world.id))!;
      expect(novelRedone.statusLine).toBe("—— 本卷完 ——");
      expect(novelRedone.sections.some((s) => s.kind === "epilogue")).toBe(true);

      // If a real turn or non-upkeep edit exists after `ep.headId` without clearing `ep` (e.g. legacy archive), `epilogueMatchesPath` rejects it!
      const t3 = await game.repo.appendNode(world.id, lineId, {
        parentId: upkeepAfterT2.id,
        kind: "turn",
        narrative: "第三回新进展。",
        state: sampleState(),
      });
      const advancedPath = await game.repo.path(t3.id);
      expect(epilogueMatchesPath(ep, line, advancedPath)).toBe(false);
      expect(
        determineNovelStatusLine((await game.repo.getWorld(world.id))!, sampleState(), line.id, advancedPath).statusLine,
      ).toBe("—— 未完待续 ——");
      const novelAdvanced = (await buildNovelBook(game.repo, world.id))!;
      expect(novelAdvanced.statusLine).toBe("—— 未完待续 ——");
      expect(novelAdvanced.sections.some((s) => s.kind === "epilogue")).toBe(false);
    });
  });

  describe("P2-3: cached_tokens parsing, persistence, SQL clamping & pruned-steps fallback", () => {
    it("parses all 6 provider cached-token fields in parseChunk/streamChat and clamps <= promptTokens", async () => {
      const cases: [Record<string, unknown>, number][] = [
        [{ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 } }, 600],
        [{ prompt_tokens: 1000, completion_tokens: 50, input_tokens_details: { cached_tokens: 750 } }, 750],
        [{ prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 820 }, 820],
        [{ prompt_tokens: 1000, completion_tokens: 50, cache_read_input_tokens: 910 }, 910],
        [{ prompt_tokens: 1000, completion_tokens: 50, cache_read_tokens: 440 }, 440],
        [{ prompt_tokens: 1000, completion_tokens: 50, cachedContentTokenCount: 530 }, 530],
        // Clamp bogus relay values > prompt_tokens
        [{ prompt_tokens: 500, completion_tokens: 50, cache_read_tokens: 9999 }, 500],
      ];

      for (const [usagePayload, expectedCached] of cases) {
        expect(extractCachedTokens(usagePayload)).toBeGreaterThanOrEqual(expectedCached);
        const chunk = parseChunk(
          JSON.stringify({ choices: [{ delta: { content: "好" }, finish_reason: "stop" }], usage: usagePayload }),
        );
        expect(chunk?.usage?.cachedTokens).toBe(expectedCached);
      }

      // Multi-chunk streamChat clamping when cachedTokens arrives before/with promptTokens
      const events: StreamEvent[] = [
        { type: "data", data: JSON.stringify({ choices: [{ delta: { content: "正文" } }], usage: { cache_read_tokens: 900 } }) },
        { type: "data", data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 400, completion_tokens: 20 } }) },
        { type: "done" },
      ];
      const platform = await createMemoryPlatform(streamEventsLlm(events));
      const res = await streamChat(platform, { ...TEST_LLM, messages: [{ role: "user", content: "测试" }] }).result;
      expect(res.usage).toEqual({ promptTokens: 400, completionTokens: 20, cachedTokens: 400 });
    });

    it("persists clamped cached_tokens via repo.usageStatement, Game.usage, startWriting, and CompanionService", async () => {
      const llm = streamWithUsage("润色后的自然段落。", {
        prompt_tokens: 1200,
        completion_tokens: 80,
        cache_read_tokens: 1500, // bogus > 1200 -> clamped to 1200
      });
      const platform = await createMemoryPlatform(llm);
      const game = await Game.open(platform, TEST_LLM);
      const { world, node: opening } = await game.repo.createWorld({
        title: "缓存写入测试",
        eraId: "tang-748",
        opening: { kind: "opening", parentId: null, narrative: "你在长安西市醒来。", state: sampleState() },
      });

      // 1. Direct `repo.usageStatement` clamping (`promptTokens != null` & `promptTokens == null`)
      await platform.sql.batch([
        game.repo.usageStatement({
          worldId: world.id,
          nodeId: opening.id,
          purpose: "assist",
          model: "test-aux",
          promptTokens: 300,
          completionTokens: 40,
          cachedTokens: 999,
          estimated: false,
          firstTokenMs: 100,
          totalMs: 400,
          outcome: "ok",
        }),
        game.repo.usageStatement({
          worldId: world.id,
          nodeId: null,
          purpose: "assist",
          model: "test-aux",
          promptTokens: null,
          completionTokens: null,
          cachedTokens: -50,
          estimated: true,
          firstTokenMs: null,
          totalMs: 200,
          outcome: "failed",
        }),
      ]);

      // 2. `startWriting` (`assist.ts`) persists `cached_tokens`
      const polished = await startWriting(
        game,
        {
          anchor: {
            worldId: world.id,
            lineId: world.currentLineId!,
            headId: opening.id,
            nodeId: opening.id,
            original: opening.narrative,
          },
          kind: "rewrite",
          text: opening.narrative,
          hint: "更流畅",
          mode: "do",
        },
        () => {},
      ).done;
      expect(polished).toContain("润色后的自然段落");

      // 3. `CompanionClient` fallback stream persists `cached_tokens`
      const companion = new CompanionClient(game);
      const created = await companion.createSession({ boundWorldId: world.id, activeGear: "chat" });
      await sendCompanionMessage(game, { sessionId: created.session.id, text: "你好", gear: "chat" }).done;

      const rows = await platform.sql.query(
        "SELECT purpose, prompt_tokens, cached_tokens FROM usage WHERE world_id = ? ORDER BY rowid ASC",
        [world.id],
      );
      expect(rows).toEqual([
        { purpose: "assist", prompt_tokens: 300, cached_tokens: 300 },
        { purpose: "assist", prompt_tokens: null, cached_tokens: 0 },
        { purpose: "段落改写", prompt_tokens: 1200, cached_tokens: 1200 },
        { purpose: "companion:chat", prompt_tokens: 1200, cached_tokens: 1200 },
      ]);
    });

    it("clamps per-row cached_tokens in summed(), handles input <= 0, and recovers cached_tokens in turnTimeline & storyHealthReport after execution_steps pruning", async () => {
      const platform = await createMemoryPlatform();
      await Game.open(platform, null);

      const now = "2026-12-01T05:00:00.000Z";
      await platform.sql.batch([
        {
          sql: "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES (?,?,?,?,?,?,?,?)",
          params: ["w-prune", "裁剪后恢复缓存统计", "tang-748", "l-1", "{}", now, now, now],
        },
        {
          sql: "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,status,meta_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
          params: [
            "n-prune-1",
            "w-prune",
            null,
            1,
            "turn",
            "正文一",
            "ok",
            JSON.stringify({ nativeRun: "run-ok", depth: "standard" }),
            now,
          ],
        },
        {
          sql: "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,status,meta_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
          params: ["n-unknown", "w-prune", "n-prune-1", 2, "turn", "未知用量段", "ok", "{}", now],
        },
        // Earlier failed run on the same node (`run-failed`) + final committed run (`run-ok`), WITH `execution_steps` already pruned!
        {
          sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,cached_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          params: ["run-failed:model:1", "w-prune", "n-prune-1", "writing:0", "m1", 3000, 0, 2500, 0, null, 900, "failed", now],
        },
        {
          // Bogus `cached_tokens = 9000 > prompt_tokens = 4000` -> must clamp per row to 4000 (not bleed into row 3's 2000 uncached tokens!)
          sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,cached_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          params: ["run-ok:model:1", "w-prune", "n-prune-1", "writing:0", "m1", 4000, 500, 9000, 0, 320, 2100, "ok", now],
        },
        {
          sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,cached_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          params: ["run-ok:model:2", "w-prune", "n-prune-1", "reference-review-lite", "m1", 2000, 120, 500, 0, 180, 800, "ok", now],
        },
        {
          // Unknown `prompt_tokens = NULL` with stray `cached_tokens = 400` -> `input === 0`, `cachedInputTokens` must be `0`!
          sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,cached_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          params: ["legacy-no-colon", "w-prune", "n-unknown", "writing:0", "m1", null, null, 400, 1, 250, 1000, "ok", now],
        },
      ]);

      // 1. `summed()` clamps per row: for `n-prune-1`, `writing` has `3000 + 4000 = 7000` input and `2500 + min(4000, 9000) = 6500` cached (NOT `min(7000, 11500) = 7000`!)
      const turn1 = (await turnUsage(platform, "n-prune-1"))!;
      const writingPart = turn1.parts.find((p) => p.label === "写作")!;
      expect(writingPart.input).toBe(7000);
      expect(writingPart.cachedInputTokens).toBe(6500);
      expect(turn1.cachedInputTokens).toBe(7000); // 6500 + 500

      // When `input === 0`, `cachedInputTokens` is `0` and `cacheHitRate` is `null`
      const unknownTurn = (await turnUsage(platform, "n-unknown"))!;
      expect(unknownTurn.input).toBe(0);
      expect(unknownTurn.cachedInputTokens).toBe(0);
      expect(unknownTurn.cacheHitRate).toBeNull();

      // Also verify fallback query when `execution_steps` is unavailable
      const noStepsPlatform: Platform = {
        ...platform,
        sql: {
          ...platform.sql,
          async query(sql, params) {
            if (sql.includes("execution_steps")) throw new Error("no execution_steps");
            return platform.sql.query(sql, params);
          },
        },
      };
      const noStepsTurn = (await turnUsage(noStepsPlatform, "n-prune-1"))!;
      expect(noStepsTurn.parts.find((p) => p.label === "写作")!.cachedInputTokens).toBe(6500);
      const noStepsWorld = (await worldUsage(noStepsPlatform, "w-prune"))!;
      expect(noStepsWorld.parts.find((p) => p.label === "写作")!.cachedInputTokens).toBe(6900);

      // 2. `turnTimeline` with pruned `execution_steps` scopes fallback rows to `stepTargetRunId = "run-ok"` (excluding `run-failed`!) and clamps `cachedTokens`!
      const tl = (await turnTimeline(platform, "n-prune-1"))!;
      expect(tl.runId).toBe("run-ok");
      expect(tl.steps.map((s) => [s.purpose, s.promptTokens, s.cachedTokens])).toEqual([
        ["writing:0", 4000, 4000],
        ["reference-review-lite", 2000, 500],
      ]);

      // And for `n-unknown` (no runId / no colon in usage id), falls back to all foreground usage rows for `node_id`
      const tlUnknown = (await turnTimeline(platform, "n-unknown"))!;
      expect(tlUnknown.steps).toHaveLength(1);
      expect(tlUnknown.steps[0]!.cachedTokens).toBe(400);

      // 3. `storyHealthReport` with pruned `execution_steps` falls back to `usage.cached_tokens` (scoped to `run-ok`: `4000 + 2000 = 6000` prompt, `4000 + 500 = 4500` cached = 75%)
      const health = (await storyHealthReport(platform, "w-prune", 20))!;
      expect(health.cache).toEqual({
        promptTokens: 6000,
        cachedTokens: 4500,
        hitRate: 0.75,
      });
    });
  });
});
