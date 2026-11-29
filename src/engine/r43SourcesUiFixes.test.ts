import { describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import { applyPendingOpeningLaunch } from "../ui/App";
import { atlasClockKey, atlasEffectKey } from "../ui/components/People";
import { resolveResumedOpeningState } from "../ui/screens/NewGame";
import { archiveProblems, exportWorld, importWorld } from "./archive";
import { migrate } from "./db/migrate";
import { Repo } from "./db/repo";
import { eraContext } from "./era";
import { Game } from "./game";
import { readBookSection, saveBook } from "./sources/library";
import {
  getNote,
  newNote,
  newStoryNote,
  restorePrevious,
  saveNote,
  startNoteUpdate,
} from "./sources/notes";
import { applyBookResplit } from "./sources/resplit";
import { newBinding, type SourceBook } from "./sources/types";
import { sampleState } from "./testing/fixtures";
import * as tree from "./tree";

const LLM = {
  slot: "main",
  url: "https://test.invalid/v1/chat/completions",
  model: "test-main",
  auxModel: "test-aux",
  includeUsage: true,
};

async function setup() {
  const platform = await createMemoryPlatform();
  await migrate(platform);
  return { platform, repo: new Repo(platform) };
}

describe("R43-T005: canon notes restore roundtrip, resplit race, archive message cap, atlas stability & NewGame launch resume", () => {
  describe("C4: restorePrevious round-trips preserve updateFrom & syncTitle when updated note has gaps", () => {
    it("book note: double restorePrevious (V1_gap -> V0 -> V1_gap) keeps updateFrom so retrying the gap succeeds and passes archiveProblems", async () => {
      const { platform, repo } = await setup();
      const game = await Game.open(platform, LLM);
      const book: SourceBook = {
        id: "c4-book",
        title: "剑气长歌",
        format: "txt",
        createdAt: new Date().toISOString(),
        sections: [
          { title: "第1章", text: "第一章：少年入山拜师。" },
          { title: "第2章", text: "第二章：初习吐纳剑诀。" },
          { title: "第3章", text: `第三章敏感阻断段。${"山雨欲来风满楼。".repeat(2100)}` },
          { title: "第4章", text: `第四章试剑大会夺魁。${"青锋出鞘照寒江。".repeat(2100)}` },
        ],
      };
      await saveBook(repo, book);
      const state = sampleState();
      state.source = newBinding(book.id, true);
      const { world } = await repo.createWorld({
        title: "C4原著札记局",
        eraId: "free",
        opening: { parentId: null, kind: "opening", narrative: "开场。", state },
      });

      const v0 = {
        ...newNote(book.id, "plot", { from: 0, to: 1 }, "主线：第 1～2 章", world.id),
        status: "done" as const,
        content: "V0初版：前两章拜师习剑（第1～2章）。",
        refs: [0, 1],
      };
      await saveNote(repo, v0);

      let blockSec3 = true;
      await saveNote(repo, startNoteUpdate(v0, 3, true), true);

      platform.llm.stream = async (req, onEvent) => {
        const prompt = (req.body as { messages: { content: string }[] }).messages.map((m) => m.content).join("\n");
        const refused = blockSec3 && prompt.includes("第三章敏感阻断段");
        let reply = "第四章试剑夺魁（第4章）。";
        if (prompt.includes("【原札记】")) {
          expect(prompt).toContain("V0初版：前两章拜师习剑");
          reply = blockSec3
            ? "【标题】主线：第 1～4 章 · 试剑初成\nV1含缺口合并正文（第1～4章）。"
            : "【标题】主线：第 1～4 章 · 试剑夺魁\nV2补齐缺口完整正文（第1～4章）。";
        } else if (prompt.includes("第三章敏感阻断段")) {
          reply = "第三章山雨欲来要点（第3章）。";
        } else if (prompt.includes("同一份原著札记分段整理")) {
          reply = "第三四章分段汇总（第3～4章）。";
        }
        onEvent({
          type: "data",
          data: JSON.stringify({
            choices: [{ delta: { content: refused ? "" : reply }, finish_reason: refused ? "content_filter" : "stop" }],
          }),
        });
        onEvent({ type: "done" });
        return "s-c4-book";
      };

      const v1Gap = await game.runCanonNote(v0.id, () => {});
      expect(v1Gap.status).toBe("done");
      expect(v1Gap.progress.gaps).toEqual([{ batch: 0, sections: [2], reason: "blocked" }]);
      expect(v1Gap.scope.previous?.updateFrom).toBe(2);
      expect(v1Gap.scope.previous?.syncTitle).toBe(true);

      // Round-trip 1 -> 2 ("恢复上一版" then "撤销" / "恢复上一版")
      const backToV0 = await restorePrevious(repo, v0.id);
      expect(backToV0?.content).toBe("V0初版：前两章拜师习剑（第1～2章）。");
      expect(backToV0?.title).toBe("主线：第 1～2 章");
      expect(archiveProblems(await exportWorld(repo, world.id))).toEqual([]);

      const backToV1Gap = await restorePrevious(repo, v0.id);
      expect(backToV1Gap?.title).toBe("主线：第 1～4 章 · 试剑初成");
      expect(backToV1Gap?.progress.gaps).toEqual([{ batch: 0, sections: [2], reason: "blocked" }]);
      expect(backToV1Gap?.scope.previous?.updateFrom).toBe(2);
      expect(backToV1Gap?.scope.previous?.syncTitle).toBe(true);
      expect(archiveProblems(await exportWorld(repo, world.id))).toEqual([]);

      // Unblock section 3 and retry gap: must NOT throw "原著资料已变化", must merge into V0 and keep V0 as previousContent!
      blockSec3 = false;
      const v2Done = await game.runCanonNote(v0.id, () => {});
      expect(v2Done.status).toBe("done");
      expect(v2Done.progress.gaps ?? []).toEqual([]);
      expect(v2Done.title).toBe("主线：第 1～4 章 · 试剑夺魁");
      expect(v2Done.content).toBe("V2补齐缺口完整正文（第1～4章）。");
      expect(v2Done.previousContent).toBe("V0初版：前两章拜师习剑（第1～2章）。");
      expect(archiveProblems(await exportWorld(repo, world.id))).toEqual([]);
    });

    it("clean story note (V0 without gaps) & dual-gap story note: double restorePrevious never restarts from turn 0 or drops V0 wording", async () => {
      const { platform, repo } = await setup();
      const game = await Game.open(platform, LLM);
      const { world } = await repo.createWorld({
        title: "C4本局札记局",
        eraId: "free",
        opening: { parentId: null, kind: "opening", narrative: "开场：初入京师。", state: sampleState() },
      });
      let c = await tree.cursor(repo, world.id);
      c = await tree.append(repo, c, { kind: "turn", narrative: "第一回：街头偶遇故人。", state: sampleState() });
      const n1 = c.head;
      c = await tree.append(repo, c, {
        kind: "turn",
        narrative: `第二回敏感阻断回合。${"夜雨孤灯照旧书。".repeat(2100)}`,
        state: sampleState(),
      });
      c = await tree.append(repo, c, {
        kind: "turn",
        narrative: `第三回金殿对策成名。${"长安春色满皇州。".repeat(2100)}`,
        state: sampleState(),
      });

      // 1. Clean V0 story note (NO gaps in V0 — the exact case where nextPrevious previously skipped the gaps block)
      const v0Clean = {
        ...newStoryNote(world.id, "plot", { from: 0, to: 1, toNode: n1.id }, "主线梗概（开场～第 1 回合）"),
        status: "done" as const,
        content: "【玩家亲手批注：不可丢失的前情伏笔】（第1回合）。",
      };
      await saveNote(repo, v0Clean);

      let blockTurn2 = true;
      await saveNote(repo, startNoteUpdate(v0Clean, 3, true), true);

      let sawTurn0OnGapRetry = false;
      platform.llm.stream = async (req, onEvent) => {
        const prompt = (req.body as { messages: { content: string }[] }).messages.map((m) => m.content).join("\n");
        if (!blockTurn2 && prompt.includes("初入京师")) sawTurn0OnGapRetry = true;
        const refused = blockTurn2 && prompt.includes("第二回敏感阻断回合");
        let reply = "第三回金殿对策（第3回合）。";
        if (prompt.includes("【原札记】")) {
          reply = blockTurn2
            ? `【标题】主线梗概（开场～第 3 回合）\n${prompt.includes("玩家亲手批注") ? "保留批注的V1含缺口梗概" : "丢失批注"}（第3回合）。`
            : `【标题】主线梗概（开场～第 3 回合）\n${prompt.includes("玩家亲手批注") ? "保留批注的V2完整梗概" : "丢失批注"}（第3回合）。`;
        } else if (prompt.includes("第二回敏感阻断回合")) {
          reply = "第二回夜雨孤灯（第2回合）。";
        } else if (prompt.includes("同一份本局札记分段整理")) {
          reply = "第二三回合并（第2～3回合）。";
        }
        onEvent({
          type: "data",
          data: JSON.stringify({
            choices: [{ delta: { content: refused ? "" : reply }, finish_reason: refused ? "content_filter" : "stop" }],
          }),
        });
        onEvent({ type: "done" });
        return "s-c4-story";
      };

      await game.runCanonNote(v0Clean.id, () => {});
      const backToCleanV0 = await restorePrevious(repo, v0Clean.id);
      expect(backToCleanV0?.progress.gaps).toBeUndefined();
      expect(archiveProblems(await exportWorld(repo, world.id))).toEqual([]);

      const backToV1 = await restorePrevious(repo, v0Clean.id);
      expect(backToV1?.scope.previous?.updateFrom).toBe(2);
      expect(backToV1?.scope.previous?.syncTitle).toBe(true);
      expect(archiveProblems(await exportWorld(repo, world.id))).toEqual([]);

      blockTurn2 = false;
      const filledClean = await game.runCanonNote(v0Clean.id, () => {});
      expect(sawTurn0OnGapRetry).toBe(false);
      expect(filledClean.content).toContain("保留批注的V2完整梗概");
      expect(filledClean.previousContent).toBe(v0Clean.content);
      expect((await getNote(repo, v0Clean.id))?.progress.gaps ?? []).toEqual([]);

      // 2. Dual-gap story note (both V0 and V1_gap carry their own gaps)
      const v0WithGap = {
        ...newStoryNote(world.id, "timeline", { from: 0, to: 1, toNode: n1.id }, "时间线（开场～第 1 回合）"),
        status: "done" as const,
        content: "V0含缺口时间线（开场）。",
        progress: {
          parts: ["开场大事", ""],
          batchSizes: [1, 1],
          materialKeys: ["0:0", "1000:1"],
          total: 3,
          gaps: [{ batch: 1, sections: [1], reason: "blocked" as const }],
        },
      };
      await saveNote(repo, v0WithGap);
      blockTurn2 = true;
      await saveNote(repo, startNoteUpdate(v0WithGap, 3, false), true);
      await game.runCanonNote(v0WithGap.id, () => {});

      const dualAtV0 = await restorePrevious(repo, v0WithGap.id);
      expect(dualAtV0?.progress.gaps).toEqual([{ batch: 1, sections: [1], reason: "blocked" }]);
      const dualAtV1 = await restorePrevious(repo, v0WithGap.id);
      expect(dualAtV1?.progress.gaps).toEqual([{ batch: 0, sections: [2], reason: "blocked" }]);
      expect(dualAtV1?.scope.previous?.gaps).toEqual([{ batch: 1, sections: [1], reason: "blocked" }]);
      expect(dualAtV1?.scope.previous?.updateFrom).toBe(2);
      expect(archiveProblems(await exportWorld(repo, world.id))).toEqual([]);
    });
  });

  describe("C6: applyBookResplit re-verifies external references after indexing and inside the write transaction", () => {
    it("switches to copy-on-write fork when a companion chat or note references the book during async indexing", async () => {
      const { platform, repo } = await setup();
      const chapters = [
        `【001】塞上风雪\n${"朔风吹雪满刀弓，万里寒云压戍楼。".repeat(5200)}`,
        `【002】孤城夜柝\n${"更鼓声声催晓箭，铁衣冰冷卧沙场。".repeat(5200)}`,
      ].join("\n\n");
      await saveBook(repo, {
        id: "c6-book-async",
        title: "塞上曲",
        format: "txt",
        createdAt: "2026-11-29T00:00:00.000Z",
        sections: [{ title: "正文", text: chapters }],
      });

      const resplitTask = applyBookResplit(repo, "c6-book-async", { preset: "numbered" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await platform.sql.batch([
        { sql: "CREATE TABLE IF NOT EXISTS companion_sessions (id TEXT PRIMARY KEY, bound_book_id TEXT)" },
        { sql: "INSERT INTO companion_sessions (id, bound_book_id) VALUES ('comp-during-index', 'c6-book-async')" },
      ]);

      const result = await resplitTask;
      expect(result.forked).toBe(true);
      expect(result.bookId).not.toBe("c6-book-async");
      expect(result.sectionCount).toBe(2);

      const origSec0 = await readBookSection(repo, "c6-book-async", 0);
      expect(origSec0?.title).toBe("正文");
      expect(await readBookSection(repo, "c6-book-async", 1)).toBeNull();
    });

    it("atomically aborts in-place overwrite and forks if an external reference arrives right before sql.batch", async () => {
      const { platform, repo } = await setup();
      await saveBook(repo, {
        id: "c6-book-batch-race",
        title: "江左盟",
        format: "txt",
        createdAt: "2026-11-29T00:00:00.000Z",
        sections: [{ title: "正文", text: "【001】金陵春\n廊州才子入京华。\n\n【002】梅岭雪\n赤焰忠魂照汗青。" }],
      });

      const realBatch = platform.sql.batch.bind(platform.sql);
      let injected = false;
      platform.sql.batch = async (statements) => {
        const isInPlaceResplit = statements.some((s) => /DELETE FROM source_sections WHERE book_id = \?/.test(s.sql));
        if (isInPlaceResplit && !injected) {
          injected = true;
          await realBatch([
            {
              sql: "INSERT INTO canon_notes(id,book_id,world_id,kind,title,scope_json,content,refs_json,model,status,active,progress_json,created_at,updated_at) VALUES('n-race','c6-book-batch-race',NULL,'plot','主线','{\"from\":0,\"to\":0}','旧单节札记','[0]','m','done',1,'{\"parts\":[],\"total\":0}','t','t')",
            },
          ]);
        }
        return realBatch(statements);
      };

      const result = await applyBookResplit(repo, "c6-book-batch-race", { preset: "numbered" });
      expect(injected).toBe(true);
      expect(result.forked).toBe(true);
      expect(result.bookId).not.toBe("c6-book-batch-race");
      expect((await readBookSection(repo, "c6-book-batch-race", 0))?.title).toBe("正文");
      expect(await readBookSection(repo, "c6-book-batch-race", 1)).toBeNull();
      expect((await readBookSection(repo, result.bookId, 1))?.title).toBe("【002】梅岭雪");
    });
  });

  describe("C7: browser exportWorld keeps the latest 500 assistant messages in chronological order and marks truncation", () => {
    it("retains newest 500 pi_session_messages and pi_tasks messages with native-compatible truncated flags", async () => {
      const { platform, repo } = await setup();
      const { world, line } = await repo.createWorld({
        title: "C7开发台导出局",
        eraId: "tang-748",
        opening: { parentId: null, kind: "opening", narrative: "开场。", state: sampleState() },
      });

      const stmts: { sql: string; params?: unknown[] }[] = [
        {
          sql: "INSERT INTO pi_sessions(id,world_id,line_id,title,created_at,updated_at) VALUES('s-many',?,?,'长对话','2026-11-29T00:00:00Z','2026-11-29T01:00:00Z')",
          params: [world.id, line.id],
        },
      ];
      for (let seq = 1; seq <= 505; seq++) {
        const body = seq === 504 ? "长".repeat(16_050) : `第${seq}条历史消息`;
        const msg = {
          id: `inh-${seq}`,
          role: seq % 2 === 1 ? "user" : "assistant",
          content: body,
          createdAt: "2026-11-29T00:10:00Z",
        };
        stmts.push({
          sql: "INSERT INTO pi_session_messages(session_id,seq,message_id,entry_id,message_json) VALUES('s-many',?,?,?,?)",
          params: [seq, `inh-${seq}`, `ent-${seq}`, JSON.stringify(msg)],
        });
      }
      const taskMessages = Array.from({ length: 503 }, (_, idx) => ({
        id: `tm-${idx + 1}`,
        role: idx % 2 === 0 ? "user" : "assistant",
        content: `任务消息-${idx + 1}`,
      }));
      stmts.push({
        sql: "INSERT INTO pi_tasks(id,session_id,world_id,line_id,text,status,policy,base_json,base_world_version,result_json,created_at,updated_at) VALUES('t-many','s-many',?,?,'长任务','completed','auto','{}','',?,'2026-11-29T00:20:00Z','2026-11-29T00:30:00Z')",
        params: [
          world.id,
          line.id,
          JSON.stringify({
            history: {
              messages: taskMessages,
              steps: [],
              plan: [],
              sources: [],
              result: { status: "completed", summary: "完成" },
              truncated: false,
            },
          }),
        ],
      });
      await platform.sql.batch(stmts as never);

      const exported = await exportWorld(repo, world.id);
      expect(archiveProblems(exported)).toEqual([]);

      const inheritedTask = exported.pi?.tasks.find((t) => t.id === "history:s-many");
      expect(inheritedTask).toBeDefined();
      const inhHistory = inheritedTask!.history as {
        messages: { id: string; content: string; truncated?: boolean }[];
        truncated: boolean;
      };
      expect(inhHistory.truncated).toBe(true);
      expect(inhHistory.messages).toHaveLength(500);
      expect(inhHistory.messages[0]!.id).toBe("inh-6");
      expect(inhHistory.messages[499]!.id).toBe("inh-505");
      expect(inhHistory.messages[499]!.content).toBe("第505条历史消息");
      expect(inhHistory.messages[499]!.truncated).toBe(false);
      expect(inhHistory.messages[498]!.id).toBe("inh-504");
      expect(Array.from(inhHistory.messages[498]!.content)).toHaveLength(16_000);
      expect(inhHistory.messages[498]!.truncated).toBe(true);

      const savedTask = exported.pi?.tasks.find((t) => t.id === "t-many");
      const savedHistory = savedTask!.history as {
        messages: { id: string; content: string }[];
        truncated: boolean;
      };
      expect(savedHistory.truncated).toBe(true);
      expect(savedHistory.messages).toHaveLength(500);
      expect(savedHistory.messages[0]!.id).toBe("tm-4");
      expect(savedHistory.messages[499]!.id).toBe("tm-503");

      const importedId = await importWorld(repo, exported, "new");
      const reexported = await exportWorld(repo, importedId);
      expect(archiveProblems(reexported)).toEqual([]);
      const roundtripInh = reexported.pi?.tasks.find((t) => t.text === "另起对话时保留的记录")?.history as {
        messages: { content: string; truncated?: boolean }[];
        truncated: boolean;
      };
      expect(roundtripInh.truncated).toBe(true);
      expect(roundtripInh.messages[498]!.truncated).toBe(true);
      expect(roundtripInh.messages[499]!.truncated).toBe(false);
    });
  });

  describe("D7: People character atlas effect key stays stable across streaming Play renders", () => {
    it("produces an identical effect key when eraContext recreates clock on every token delta, and updates only on real clock/head/view changes", () => {
      const state = sampleState(360);
      const firstEra = eraContext("tang-748", state);
      const streamingEra = eraContext("tang-748", state);
      // Root cause check: Play calls eraContext(...) on each render, creating a fresh clock object reference
      expect(Object.is(firstEra.clock, streamingEra.clock)).toBe(false);

      const key1 = atlasEffectKey({ view: "atlas", worldId: "w1", headId: "n1", clock: firstEra.clock });
      expect(key1).toBeTruthy();
      for (let i = 0; i < 20; i++) {
        const nextEra = eraContext("tang-748", state);
        expect(atlasClockKey(nextEra.clock)).toBe(atlasClockKey(firstEra.clock));
        expect(atlasEffectKey({ view: "atlas", worldId: "w1", headId: "n1", clock: nextEra.clock })).toBe(key1);
      }

      // List view disables atlas loading
      expect(atlasEffectKey({ view: "list", worldId: "w1", headId: "n1", clock: firstEra.clock })).toBeNull();

      // Advancing headId or calibrating the clock invalidates the key immediately
      expect(atlasEffectKey({ view: "atlas", worldId: "w1", headId: "n2", clock: firstEra.clock })).not.toBe(key1);
      const calibratedState = {
        ...state,
        time: {
          ...state.time,
          anchor: { atElapsedMinutes: 360, minuteOfDay: 720, date: { era: "天宝", year: 8, month: 1, day: 1, ceYear: 749, lunar: true } },
        },
      };
      const calibratedEra = eraContext("tang-748", calibratedState);
      expect(atlasEffectKey({ view: "atlas", worldId: "w1", headId: "n1", clock: calibratedEra.clock })).not.toBe(key1);
    });
  });

  describe("D8: tapping a failed/interrupted opening notification while already on NewGame updates resume state without discarding drafts", () => {
    it("increments resumeSeq on NewGame route transitions and resolves both prose-saved ('接着写完') and running openings at current draft revision", () => {
      const initialStack = [{ name: "home" as const }, { name: "newgame" as const }];
      const step1 = applyPendingOpeningLaunch(initialStack, 0, "run-open-1");
      expect(step1.stack).toEqual([{ name: "home" }, { name: "newgame", resumeRunId: "run-open-1" }]);
      expect(step1.resumeSeq).toBe(1);

      // Re-tapping a notification for the same opening run still increments resumeSeq so NewGame re-displays the notice
      const step2 = applyPendingOpeningLaunch(step1.stack, step1.resumeSeq, "run-open-1");
      expect(step2.stack).toEqual([{ name: "home" }, { name: "newgame", resumeRunId: "run-open-1" }]);
      expect(step2.resumeSeq).toBe(2);

      // Unsaved user edits on NewGame (e.g. revision = 4) stay matched with failedRun.revision so "接着写完" renders immediately
      const settledWithProse = resolveResumedOpeningState(
        {
          id: "run-open-1",
          status: "failed",
          error: "502 Bad Gateway",
          reason: "http",
          failure: { kind: "http", stage: "record", sent: "yes", requests: 1, status: 502, said: "502", at: "2026-11-29T00:00:00Z" },
          proseSaved: true,
          partialText: "长安城的暮鼓声穿过长街。",
        },
        4,
      );
      expect(settledWithProse).toMatchObject({
        mode: "settled",
        failedRun: {
          id: "run-open-1",
          revision: 4,
          proseSaved: true,
          partialText: "长安城的暮鼓声穿过长街。",
        },
      });
      if (settledWithProse.mode === "settled") {
        expect(settledWithProse.error.length).toBeGreaterThan(0);
        expect(settledWithProse.failure?.detail).toBe("502 Bad Gateway");
      }

      // Live committing opening resumes in "organizing" phase with partial text preserved
      const liveCommitting = resolveResumedOpeningState(
        {
          id: "run-open-2",
          status: "committing",
          error: null,
          proseSaved: true,
          partialText: "风起青萍之末。",
        },
        0,
      );
      expect(liveCommitting).toEqual({
        mode: "follow",
        runId: "run-open-2",
        phase: "organizing",
        text: "风起青萍之末。",
        proseSaved: true,
      });
    });
  });
});
