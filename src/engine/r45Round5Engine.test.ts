import { describe, expect, it } from "vitest";
import type { ExecutionSnapshot, Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { newId } from "./db/repo";
import { Game } from "./game";
import {
  carryNotes,
  deleteNote,
  listStoryNotes,
  markNotesStale,
  newStoryNote,
  restorePrevious,
  saveNote,
  startNoteUpdate,
} from "./sources/notes";
import { sampleState } from "./testing/fixtures";

const TEST_LLM = {
  slot: "test",
  url: "https://example.invalid/v1/chat/completions",
  model: "test-main",
  auxModel: "test-aux",
  includeUsage: true,
};

async function createStory(game: Game, title: string) {
  return game.repo.createWorld({
    title,
    eraId: "tang-748",
    settings: { autoUpkeep: false },
    opening: { kind: "opening", parentId: null, narrative: "抵达长安。", state: sampleState() },
  });
}

describe("R45 Round 5 (R45-T006): F2 carried note snapshot consistency & F3 restore staleFrom range", () => {
  describe("F2: Sequel opening prompt and saved carried notes share one route-verified snapshot", () => {
    it("excludes rewound off-route deferred outlines identically in opening briefs and saved sequel notes", async () => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world, node } = await createStory(game, "前作");
      const later = await game.repo.appendNode(world.id, world.currentLineId!, {
        parentId: node.id,
        kind: "turn",
        narrative: "第二章密谋夺位。",
        state: sampleState(),
      });
      const note = newStoryNote(world.id, "plot", { from: 0, to: 0, toNode: node.id, auto: true }, "本局主线");
      note.status = "done";
      note.content = "主角抵达长安。";
      note.progress.outlines = [{ batch: 0, from: 1, to: 1, text: "第二章密谋夺位。", toNode: later.id }];
      await saveNote(game.repo, note);

      await game.undo(world.id);

      const setup = await game.setupOf(world.id);
      expect(setup!.carry!.ids).toContain(note.id);
      const briefs = await (game as unknown as { carriedBriefs: (c: NonNullable<typeof setup>["carry"]) => Promise<{ content: string; title: string }[]> }).carriedBriefs(setup!.carry);
      const target = await createStory(game, "续作");
      await carryNotes(game.repo, setup!.carry!.ids, target.world.id, { worldId: world.id, title: world.title });
      const saved = (await listStoryNotes(game.repo, target.world.id))[0]!;

      expect(saved.content).toBe("主角抵达长安。");
      expect(saved.content).not.toContain("密谋夺位");
      expect(briefs).toHaveLength(1);
      expect(briefs[0]!.content).toBe(saved.content);
    });

    it("includes on-route deferred outlines and preserves third-generation prequel origin identically", async () => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world: w0 } = await createStory(game, "初代前传");
      const { world: w1, node: open1 } = await createStory(game, "二代正传");
      const turn1 = await game.repo.appendNode(w1.id, w1.currentLineId!, {
        parentId: open1.id,
        kind: "turn",
        narrative: "曲江赴宴。",
        state: sampleState(),
      });

      const plot = newStoryNote(w1.id, "plot", { from: 0, to: 0, toNode: open1.id, auto: true }, "本局主线");
      plot.status = "done";
      plot.content = "第一章：初到西市。";
      plot.progress.outlines = [{ batch: 0, from: 1, to: 1, text: "第二章：曲江赴宴破局。", toNode: turn1.id }];
      await saveNote(game.repo, plot);

      const inherited = newStoryNote(w1.id, "person", { subject: "苏老丈" }, "人物：苏老丈");
      inherited.status = "done";
      inherited.originWorldId = w0.id;
      inherited.originTitle = w0.title;
      inherited.content = "苏老丈早年曾守玉门关。";
      await saveNote(game.repo, inherited);

      const setup = await game.setupOf(w1.id);
      expect(setup!.carry!.ids).toEqual([plot.id, inherited.id]);

      const briefs = await (game as unknown as { carriedBriefs: (c: NonNullable<typeof setup>["carry"]) => Promise<{ title: string; content: string }[]> }).carriedBriefs(setup!.carry);
      const { world: w2 } = await createStory(game, "三代续章");
      await carryNotes(game.repo, setup!.carry!.ids, w2.id, { worldId: w1.id, title: w1.title });
      const savedList = await listStoryNotes(game.repo, w2.id);

      const savedPlot = savedList.find((n) => n.kind === "plot")!;
      const savedInherited = savedList.find((n) => n.kind === "person")!;

      expect(savedPlot.content).toContain("第二章：曲江赴宴破局。");
      expect(briefs.find((b) => b.title.includes("本局主线"))?.content).toBe(savedPlot.content);

      expect(savedInherited.originWorldId).toBe(w0.id);
      expect(savedInherited.originTitle).toBe("初代前传");
      expect(briefs.find((b) => b.title.includes("苏老丈"))?.title).toBe("人物：苏老丈（前作《初代前传》）");
      expect(briefs.find((b) => b.title.includes("苏老丈"))?.content).toBe(savedInherited.content);
    });

    it("freezes the carried snapshot at createWorld start so concurrent source edits or deletes do not diverge opening and saved sequel", async () => {
      const basePlatform = await createMemoryPlatform();
      let capturedPlanMessages = "";
      let startedPlan: Record<string, unknown> | null = null;

      let currentSnapshot: ExecutionSnapshot = {
        id: "run-seq-1",
        worldId: "",
        status: "running",
        draft: null,
        result: null,
        error: null,
        events: [],
        budget: { modelRequests: 0, toolCalls: 0, corrections: 0, activeMs: 0 },
      };

      const platform: Platform = {
        ...basePlatform,
        execution: {
          async agent() {
            return {};
          },
          async start(rawPlan) {
            startedPlan = rawPlan as Record<string, unknown>;
            const msgs = (startedPlan.messages as Array<{ content: string }>) ?? [];
            capturedPlanMessages = msgs.map((m) => m.content).join("\n");
            currentSnapshot = { ...currentSnapshot, id: String(startedPlan.id), worldId: String(startedPlan.worldId) };
            return String(startedPlan.id);
          },
          async snapshot() {
            return currentSnapshot;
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
      const { world: w1, node: open1 } = await createStory(game, "长安旧卷");
      const plot = newStoryNote(w1.id, "plot", { from: 0, to: 0, toNode: open1.id }, "主线梗概");
      plot.status = "done";
      plot.content = "冻结前的前作剧情：西市结识义士。";
      await saveNote(game.repo, plot);

      const setup = (await game.setupOf(w1.id))!;
      const createPromise = game.createWorld(setup, () => {});

      // Wait until `execution.start` has received the opening plan
      for (let i = 0; i < 20 && !startedPlan; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(startedPlan).toBeTruthy();
      expect(capturedPlanMessages).toContain("冻结前的前作剧情：西市结识义士。");

      // Mutate and then delete the source world's note BEFORE the opening commits!
      plot.content = "并发篡改后的内容：不应写入已开跑续作。";
      await saveNote(game.repo, plot, true);
      await deleteNote(game.repo, plot.id);

      // Materialize the committed opening world row as native runtime would, then flip snapshot to committed
      const planWorldId = String(startedPlan!.worldId);
      const planLineId = String(startedPlan!.lineId);
      const openNodeId = newId();
      const now = new Date().toISOString();
      await game.platform.sql.batch([
        {
          sql: "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at,archived) VALUES(?,?,?,?,?,?,?,?,0)",
          params: [planWorldId, "续作新卷", "tang-748", planLineId, "{}", now, now, now],
        },
        {
          sql: "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,meta_json,created_at) VALUES(?,?,NULL,0,'opening','续作开篇。','{}',?)",
          params: [openNodeId, planWorldId, now],
        },
        {
          sql: "INSERT INTO states(node_id,state_json) VALUES(?,?)",
          params: [openNodeId, JSON.stringify(sampleState())],
        },
        {
          sql: "INSERT INTO lines(id,world_id,name,node_id,created_at) VALUES(?,?,?,?,?)",
          params: [planLineId, planWorldId, "主线", openNodeId, now],
        },
      ]);

      currentSnapshot = {
        id: String(startedPlan!.id),
        worldId: planWorldId,
        status: "committed",
        draft: null,
        result: { nodeId: openNodeId },
        error: null,
        events: [],
        budget: { modelRequests: 1, toolCalls: 0, corrections: 0, activeMs: 10 },
      };

      const committedWorldId = await createPromise;
      expect(committedWorldId).toBe(planWorldId);

      const sequelNotes = await listStoryNotes(game.repo, planWorldId);
      expect(sequelNotes).toHaveLength(1);
      expect(sequelNotes[0]!.content).toBe("冻结前的前作剧情：西市结识义士。");
      expect(sequelNotes[0]!.originWorldId).toBe(w1.id);
    });
  });

  describe("F3: restorePrevious covers summary + outline ceiling across both restore paths", () => {
    it.each([
      { label: "inside restored summary", editedTurn: 1, expectedStale: 1 },
      { label: "inside restored deferred outline only", editedTurn: 2, expectedStale: 2 },
      { label: "beyond restored summary and outlines", editedTurn: 3, expectedStale: undefined },
    ])("swapping back to previous version when edit is $label (turn $editedTurn)", async ({ editedTurn, expectedStale }) => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world } = await createStory(game, "普通恢复矩阵");
      const note = newStoryNote(world.id, "plot", { from: 0, to: 3 }, "本局主线");
      note.status = "done";
      note.content = "第0～3回总纲。";
      note.previousContent = "第0～1回总纲。";
      note.scope.previous = {
        to: 1,
        outlines: [{ batch: 0, from: 2, to: 2, text: "第2回尚未合并的细纲。" }],
      };
      await saveNote(game.repo, note);

      await markNotesStale(game.repo, world.id, editedTurn);
      const restored = await restorePrevious(game.repo, note.id);
      expect(restored!.progress.outlines).toHaveLength(1);
      expect(restored!.scope.staleFrom).toBe(expectedStale);
    });

    it.each([
      { label: "inside base summary", editedTurn: 1, expectedStale: 1 },
      { label: "inside base deferred outline only", editedTurn: 2, expectedStale: 2 },
      { label: "beyond base summary and outlines", editedTurn: 3, expectedStale: undefined },
    ])("cancelling an incomplete update when edit is $label (turn $editedTurn)", async ({ editedTurn, expectedStale }) => {
      const game = await Game.open(await createMemoryPlatform(), null);
      const { world } = await createStory(game, "取消续整理矩阵");
      const note = newStoryNote(world.id, "plot", { from: 0, to: 1 }, "本局主线");
      note.status = "done";
      note.content = "第0～1回总纲。";
      note.progress.outlines = [{ batch: 0, from: 2, to: 2, text: "第2回细纲。" }];
      await saveNote(game.repo, startNoteUpdate(note, 3));

      await markNotesStale(game.repo, world.id, editedTurn);
      const restored = await restorePrevious(game.repo, note.id);
      expect(restored!.progress.outlines).toHaveLength(1);
      expect(restored!.scope.staleFrom).toBe(expectedStale);
    });
  });
});
