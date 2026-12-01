import { afterEach, describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import type { Platform } from "../platform/types";
import { archiveProblems, exportWorld, importWorld } from "./archive";
import { newId } from "./db/repo";
import { eraContext, eraPack } from "./era";
import { packCards } from "./era/card";
import { Game } from "./game";
import { saveProfile } from "./llm/providers";
import { TANG_CURRENCY } from "./money";
import { buildNovelBook, formatNovelMarkdown, formatNovelTxt } from "./novel";
import { EPILOGUE_PROMPT_VERSION, parseEpilogueReply } from "./prompt/epilogue";
import { deleteBook, invalidateBookPostingsCache, referenceBlock, referenceContext, saveBook } from "./sources/library";
import {
  carryNotes,
  getNote,
  listStoryNotes,
  newNote,
  noteMaterials,
  notesForTurn,
  restorePrevious,
  runNote,
  saveNote,
  startNoteUpdate,
} from "./sources/notes";
import { newBinding, type SourceBook } from "./sources/types";
import { applyRecord, type TurnRecord } from "./state/apply";
import { fakeLlm, RECORD, type Script } from "./testing/fakeLlm";
import { sampleState } from "./testing/fixtures";
import * as tree from "./tree";
import { adoptPlayerRevision } from "./writing/assist";

interface DevHostHandle extends Platform {
  close(): Promise<void>;
}

const DEV_HOST_MODULE = "../../scripts/eval/devHostPlatform";
const activeHosts: DevHostHandle[] = [];
afterEach(async () => {
  while (activeHosts.length) {
    const h = activeHosts.pop()!;
    await h.close().catch(() => {});
  }
});

async function openNativeGame(
  scripts: Script[],
  llmOverrides: Partial<NonNullable<Parameters<typeof Game.open>[1]>> = {},
) {
  const llmMock = fakeLlm(scripts);
  const { createDevHostPlatform } = (await import(/* @vite-ignore */ DEV_HOST_MODULE)) as {
    createDevHostPlatform(llm: Platform["llm"]): Promise<DevHostHandle>;
  };
  const platform = await createDevHostPlatform(llmMock);
  activeHosts.push(platform);
  const game = await Game.open(platform, {
    slot: "main",
    url: "https://test.invalid/v1/chat/completions",
    model: "test-main",
    auxModel: "test-aux",
    includeUsage: true,
    ...llmOverrides,
  });
  return { platform, game, llmMock };
}

function makeHundredChapterBook(): SourceBook {
  return {
    id: crypto.randomUUID(),
    title: "九霄剑尊传",
    format: "txt",
    createdAt: new Date().toISOString(),
    sections: Array.from({ length: 100 }, (_, i) => {
      const ch = i + 1;
      const stageText =
        i >= 84
          ? `林舟已证道元婴大圆满，执掌九霄仙盟，与苏清寒并立云巅俯瞰众生。${i === 88 ? "他催动太虚寂灭神雷震碎魔渊封印。" : ""}`
          : i >= 17 && i <= 23
            ? `外门弟子林舟尚在引气三层苦修，与师姐苏清寒在藏经阁抄录基础剑诀，连御剑术都尚未习得。`
            : `第${ch}章山门日常，林舟与苏清寒在坊市行走。`;
      return {
        title: `第${ch}章`,
        text: `${stageText}${"山风拂过青石台阶。".repeat(80)}`,
      };
    }),
  };
}

describe("R44 Track 5: Memory Budget, Retrieval, Pinned Cards, Recall, Note Outlines, Epilogue & Upkeep Matrix", () => {
  it("G1: scales context budget dynamically with model contextWindowTokens and doubles+ retained recent turns", async () => {
    const { game } = await openNativeGame([], {
      contextTokens: 0,
      contextWindowTokens: undefined,
    });
    const seed = sampleState();
    const { world, node: opening } = await game.repo.createWorld({
      title: "长局预算对比",
      eraId: "free",
      settings: { mode: "free", depth: "standard", premise: "修真长卷。" },
      opening: { parentId: null, kind: "opening", narrative: "开场：初入山门。", state: seed },
    });
    let parentId = opening.id;
    const lineId = world.currentLineId!;
    for (let t = 1; t <= 22; t++) {
      const node = await game.repo.appendNode(world.id, lineId, {
        id: newId(),
        parentId,
        kind: "turn",
        actionMode: "do",
        actionText: `第${t}步行动`,
        narrative: `第${t}回合详细剧情正文，记录主角在山门内外的历练与对话细节。`.repeat(22),
        record: { time: "一刻", log: `第${t}回`, choices: ["继续"] },
        choices: ["继续"],
        state: seed,
        meta: {},
      });
      parentId = node.id;
    }

    // 1. Unknown model window defaults to 12,000 tokens
    const baselinePreview = await game.previewContext(world.id, { mode: "do", text: "继续历练" });
    expect(baselinePreview.budgetChars).toBe(12_000);
    const baselineTurnMsgs = baselinePreview.messages.filter((m) => m.role === "assistant").length;

    // 2. 200,000-token window with `contextTokens: 0` ("自动（随模型）") scales to 25,000 tokens
    game.llm = { ...game.llm!, contextTokens: 0, contextWindowTokens: 200_000 };
    const scaledPreview = await game.previewContext(world.id, { mode: "do", text: "继续历练" });
    expect(scaledPreview.budgetChars).toBe(25_000);
    const scaledTurnMsgs = scaledPreview.messages.filter((m) => m.role === "assistant").length;
    expect(scaledTurnMsgs).toBeGreaterThanOrEqual(baselineTurnMsgs * 2);

    // 3. Explicit positive `contextTokens` ("省一些" 8,000) overrides the model window
    game.llm = { ...game.llm!, contextTokens: 8_000, contextWindowTokens: 200_000 };
    expect((await game.previewContext(world.id)).budgetChars).toBe(8_000);

    // 4. Fallback lookup from saved `profiles` + `agent:preferences` when `game.llm` has no `contextWindowTokens`
    const savedProfile = await saveProfile(
      game.repo,
      {
        name: "测试模型",
        provider: "custom",
        baseUrl: "https://test.invalid/v1",
        mainModel: "test-main",
        auxModel: "test-aux",
        includeUsage: true,
        allowHttp: false,
        contextTokens: 0,
      },
      null,
    );
    await game.repo.setSetting("agent:preferences", {
      profileId: savedProfile.id,
      contextWindowTokens: 160_000,
    });
    game.llm = {
      slot: savedProfile.keySlot,
      url: "https://test.invalid/v1/chat/completions",
      model: "test-main",
      includeUsage: true,
      contextTokens: 0,
    };
    expect((await game.previewContext(world.id)).budgetChars).toBe(20_000);
  });

  it("G4: prioritizes chapters near binding.position on a 100-chapter book, labels future passages, and leaves ignorePosition lookups untouched", async () => {
    const platform = await createMemoryPlatform();
    const game = await Game.open(platform);
    const book = makeHundredChapterBook();
    await saveBook(game.repo, book);
    const binding = { ...newBinding(book.id, true), position: 20 };

    // 1. Common character query on ordinary turn ranks nearby chapters (18..24) ahead of 85+
    const ordinary = await referenceContext(game.repo, binding, "林舟与苏清寒切磋剑诀", 6000);
    expect(ordinary).toBeDefined();
    expect(ordinary!.passages.length).toBeGreaterThan(0);
    const topSections = ordinary!.passages.slice(0, 5).map((p) => p.section);
    expect(topSections.every((sec) => sec <= 35)).toBe(true);
    expect(topSections.some((sec) => sec >= 17 && sec <= 23)).toBe(true);
    expect(referenceBlock(ordinary)).not.toContain("原著后文：此时尚未发生");

    // 2. Explicit unique term in Chapter 89 is still unlocked & retrieved, and labeled as future!
    const futureHit = await referenceContext(game.repo, binding, "太虚寂灭神雷震碎魔渊封印", 4000);
    expect(futureHit!.passages.some((p) => p.section === 88)).toBe(true);
    const ordinaryBlock = referenceBlock(futureHit);
    expect(ordinaryBlock).toContain("第89章");
    expect(ordinaryBlock).toContain("（原著后文：此时尚未发生）]");

    // 3. `ignorePosition: true` (`查一查` / `按原著纠错`) does NOT down-weight or append the future warning
    const lookupHit = await referenceContext(game.repo, binding, "太虚寂灭神雷震碎魔渊封印", 4000, undefined, {
      ignorePosition: true,
    });
    const lookupBlock = referenceBlock(lookupHit, Infinity, { ignorePosition: true });
    expect(lookupBlock).toContain("太虚寂灭神雷");
    expect(lookupBlock).not.toContain("原著后文：此时尚未发生");
  });

  it("G5 & G6: enforces TS/Rust Card.pinned parity, keeps pinned cards in stable system prefix, excerpts 1200-char cards, and recalls Chapter 3 summary clues at Chapter 40", async () => {
    const { platform, game } = await openNativeGame([]);
    const base = sampleState();
    base.cards = [
      { id: "c_rule", kind: "设定", name: "九霄灵石物价", keys: [], content: "一枚上品灵石可兑百枚中品灵石，引气弟子月俸仅三枚下品灵石。", source: "AI" },
    ];

    // Parity check between TS `applyRecord` and native Rust `execution.settle`
    const patches: TurnRecord[] = [
      { cards: [{ op: "update", id: "c_rule", by: "AI", pinned: true, content: "一枚上品灵石可兑百枚中品灵石。" }] },
      { cards: [{ op: "update", id: "c_rule", pinned: true }] },
      { cards: [{ op: "update", id: "c_rule", by: "AI", pinned: false, keys: ["物价"], content: "一枚上品灵石兑百枚中品灵石；坊市茶水一壶两文铜钱。" }] },
      { cards: [{ op: "update", id: "c_rule", pinned: false }] },
    ];
    let tsState = structuredClone(base);
    let rustState = structuredClone(base);
    for (const patch of patches) {
      tsState = applyRecord(
        tsState,
        patch,
        { mode: "do", difficulty: "标准", currency: TANG_CURRENCY },
        { advanceTime: false },
      ).state;
      const settled = (await platform.execution!.settle(rustState as any, patch as any, {
        mode: "do",
        difficulty: "标准",
        advanceTime: false,
      } as any)) as unknown as { state: typeof base };
      rustState = settled.state;
      expect(rustState.cards).toEqual(tsState.cards);
    }
    expect(tsState.cards[0].pinned).toBeUndefined();

    // Verify `game.editState` accepts a pin-only change without rejecting as unchanged
    const longGateRules =
      "玄天宗立派三千年，山规森严。" +
      "外门弟子每日卯时晨课，按月领取辟谷丹。".repeat(48) +
      "凡弟子携赤焰令入药王谷禁地者，须先至执法堂登记魂灯，违者罚入寒冰洞面壁三年。" +
      "内门各峰每五载大比一次。".repeat(28);
    expect(longGateRules.length).toBeGreaterThan(1200);

    const { world, node: opening } = await game.repo.createWorld({
      title: "常驻与伏笔测试",
      eraId: "free",
      settings: { mode: "free", depth: "standard", premise: "仙侠世界。" },
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "你在山门醒来。",
        state: {
          ...base,
          cards: [
            ...base.cards,
            { id: "c_long", kind: "设定", name: "玄天宗门规", keys: ["药王谷禁地"], content: longGateRules, source: "玩家" },
          ],
        },
      },
    });

    const afterPin = await game.editState(
      world.id,
      { cards: [{ op: "update", id: "c_rule", pinned: true }] },
      "设为常驻设定卡：九霄灵石物价",
    );
    expect((await game.repo.getState(afterPin.head.id)).cards.find((c) => c.id === "c_rule")?.pinned).toBe(true);

    // Plant 39 chapters so we are at Chapter 40; Chapter 3 has foreshadowing ONLY in `summary`
    let prevNodeId = afterPin.head.id;
    const lineId = world.currentLineId!;
    for (let ch = 1; ch <= 39; ch++) {
      const n1 = await game.repo.appendNode(world.id, lineId, {
        id: newId(),
        parentId: prevNodeId,
        kind: "turn",
        actionMode: "do",
        actionText: "赶路",
        narrative: `第${ch}章前段赶路叙事。`,
        record: { time: "半天", log: "赶路", choices: ["继续"] },
        choices: ["继续"],
        state: await game.repo.getState(prevNodeId),
        meta: {},
      });
      const n2 = await game.repo.appendNode(world.id, lineId, {
        id: newId(),
        parentId: n1.id,
        kind: "turn",
        actionMode: "do",
        actionText: "歇息",
        narrative:
          ch === 39
            ? "你拿着赤焰令站在药王谷禁地石碑前，又想起早年听闻的水月庵枯井机括。"
            : `第${ch}章后段客栈歇息。`,
        record: { time: "半天", log: "歇息", choices: ["继续"] },
        choices: ["继续"],
        state: await game.repo.getState(n1.id),
        meta: {},
      });
      prevNodeId = n2.id;
      await game.repo.addChapterGuarded(
        {
          worldId: world.id,
          firstNodeId: ch === 1 ? opening.id : n1.id,
          lastNodeId: n2.id,
          title: `第${ch}回`,
          gist: ch === 3 ? "主角在荒村古庙避雨歇脚。" : `第${ch}回沿途见闻。`,
          summary:
            ch === 3
              ? "暴雨倾盆，主角夜宿荒村古庙。半夜隔墙听见两名游方道人密语：前朝秘宝青鸾铜镜藏在水月庵枯井第三块青砖之后，须用竹叶青烈酒浇淋方能开启暗格。次日天晴主角启程。"
              : `主角在第${ch}回拜访坊市，平淡无奇。`,
          model: "test-aux",
          promptVersion: "chapter-4-free",
        },
        { headId: prevNodeId, sourceNodes: [{ id: n1.id, narrative: n1.narrative }, { id: n2.id, narrative: n2.narrative }] },
      );
    }

    const preview = await game.previewContext(world.id, {
      mode: "do",
      text: "前往水月庵枯井摸索青砖寻找青鸾铜镜，顺便查看药王谷禁地规矩",
    });
    const sysMsg = preview.messages[0]?.content ?? "";
    const userMsg = preview.messages.at(-1)?.content ?? "";

    // Pinned card in stable system prefix even though "九霄灵石物价" was never mentioned!
    expect(sysMsg).toContain("九霄灵石物价");
    expect(sysMsg).toContain("一枚上品灵石可兑百枚中品灵石");

    // 1,200-char card excerpted by relevant sentence instead of dropped!
    expect(userMsg).toContain("玄天宗门规：");
    expect(userMsg).toContain("须先至执法堂登记魂灯");

    // Chapter 3 detailed summary sentence recalled at Chapter 40!
    expect(userMsg).toContain("较早相关章节：第3回：");
    expect(userMsg).toContain("竹叶青烈酒");
  });

  it("H2 & H4: keeps per-batch outlines across updates/restore/archive, injects current outline, reuses outlines safely, and matches person notes via role/aliases", async () => {
    const { game } = await openNativeGame([]);
    const book: SourceBook = {
      id: crypto.randomUUID(),
      title: "雾隐江湖录",
      format: "txt",
      createdAt: new Date().toISOString(),
      sections: Array.from({ length: 8 }, (_, i) => ({
        title: `第${i + 1}章`,
        text:
          `第${i + 1}章正文：玄清道人在后山传授太清剑意，佟湘玉在同福客栈算账。` +
          (i === 2 ? "角落里杂役陈小狗偷偷藏起一枚铁骰子。" : "") +
          "江湖夜雨绵绵不绝。".repeat(1150),
      })),
    };
    await saveBook(game.repo, book);

    const { world } = await game.repo.createWorld({
      title: "札记细纲与称呼测试",
      eraId: "free",
      settings: { mode: "free", premise: "武侠同人。" },
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "你在客栈醒来。",
        state: {
          ...sampleState(),
          source: { ...newBinding(book.id, true), position: 3 },
          people: [
            {
              id: "p_master",
              name: "玄清道人",
              aliases: ["玄清"],
              role: "主角的师父",
              attitude: "亲近",
              alive: true,
              notes: "",
              lastSeenMinute: 0,
            },
            {
              id: "p_inn",
              name: "佟湘玉",
              aliases: [],
              role: "同福客栈掌柜",
              attitude: "友善",
              alive: true,
              notes: "",
              lastSeenMinute: 0,
            },
            {
              id: "p_ally",
              name: "林晚照",
              aliases: [],
              role: "同伴",
              attitude: "亲近",
              alive: true,
              notes: "",
              lastSeenMinute: 0,
            },
          ],
        },
      },
    });

    // 1. Run a 2+ batch `plot` note covering chapters 1..6 (0..5)
    const plotNote = newNote(book.id, "plot", { from: 0, to: 5 }, "主线：第 1～6 章", world.id);
    await saveNote(game.repo, plotNote);
    let callIdx = 0;
    const donePlot = await runNote(
      game.repo,
      plotNote,
      book.title,
      {
        model: "test-aux",
        call: async (messages) => {
          callIdx++;
          const user = messages.at(-1)?.content ?? "";
          if (user.includes("合并")) {
            return "第1～6章总纲：玄清道人传剑，佟湘玉经营客栈。（第1～6章）";
          }
          return `批次细纲#${callIdx}：玄清道人指点内功心法，佟湘玉核对银钱账册，暗藏玄机。（第1～6章）`;
        },
      },
      new AbortController().signal,
      () => {},
    );
    expect(donePlot.status).toBe("done");
    expect(donePlot.progress.outlines?.length).toBeGreaterThanOrEqual(2);
    expect(donePlot.progress.outlines![0]).toMatchObject({ batch: 0, from: 0 });

    // 2. `startNoteUpdate` (`续整理` to chapter 8) merges new outlines with `baseOutlines`, and `restorePrevious` preserves them
    const updating = startNoteUpdate(donePlot, 7, true);
    await saveNote(game.repo, updating, true);
    const updatedPlot = await runNote(
      game.repo,
      updating,
      book.title,
      {
        model: "test-aux",
        call: async (messages) => {
          const sys = messages[0]?.content ?? "";
          if (sys.includes("【标题】")) {
            return "【标题】主线：第 1～8 章\n第1～8章合并总纲：玄清道人与佟湘玉共议江湖大事。（第1～8章）";
          }
          return "新增批次细纲：第7～8章玄清道人闭关，佟湘玉盘点库房。（第7～8章）";
        },
      },
      new AbortController().signal,
      () => {},
    );
    expect(updatedPlot.progress.outlines!.length).toBeGreaterThan(donePlot.progress.outlines!.length);
    expect(updatedPlot.progress.outlines!.at(-1)?.to).toBe(7);

    const swappedBack = await restorePrevious(game.repo, updatedPlot.id);
    expect(swappedBack?.progress.outlines?.length).toBe(donePlot.progress.outlines?.length);
    const swappedForward = await restorePrevious(game.repo, updatedPlot.id);
    expect(swappedForward?.progress.outlines?.length).toBe(updatedPlot.progress.outlines!.length);

    // 3. Archive round-trip & `carryNotes` preserve `outlines`
    const exported = await exportWorld(game.repo, world.id);
    expect(archiveProblems(exported)).toEqual([]);
    const importedWorldId = await importWorld(game.repo, exported, "new");
    const importedWorldExport = await exportWorld(game.repo, importedWorldId);
    expect(importedWorldExport.books![0].notes![0].progress.outlines).toEqual(updatedPlot.progress.outlines);

    const sequel = await game.repo.createWorld({
      title: "续作",
      eraId: "free",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "续作开场",
        state: { ...sampleState(), source: newBinding(book.id, true) },
      },
    });
    await carryNotes(game.repo, [updatedPlot.id], sequel.world.id, { worldId: world.id, title: "前作" }, book.id);
    const sequelExport = await exportWorld(game.repo, sequel.world.id);
    expect(sequelExport.books![0].notes!.some((n) => (n.progress.outlines?.length ?? 0) > 0)).toBe(true);

    // 4. `noteMaterials` reuses outlines for 2nd ranged `timeline` note & major `person` note, while keeping raw chunks for rare `陈小狗`!
    const rawPlotChars = (
      await noteMaterials(game.repo, { ...updatedPlot, kind: "plot", scope: { from: 0, to: 7 } })
    ).reduce((s, m) => s + m.text.length, 0);
    const timelineNote = newNote(book.id, "timeline", { from: 0, to: 7 }, "时间线", world.id);
    const reusedTimelineMats = await noteMaterials(game.repo, timelineNote);
    const reusedTimelineChars = reusedTimelineMats.reduce((s, m) => s + m.text.length, 0);
    expect(reusedTimelineMats.every((m) => m.digest)).toBe(true);
    expect(reusedTimelineChars).toBeLessThan(rawPlotChars / 5);

    const majorPersonMats = await noteMaterials(
      game.repo,
      newNote(book.id, "person", { subject: "玄清道人" }, "人物：玄清道人", world.id),
    );
    expect(majorPersonMats.some((m) => m.digest)).toBe(true);

    const rarePersonMats = await noteMaterials(
      game.repo,
      newNote(book.id, "person", { subject: "陈小狗" }, "人物：陈小狗", world.id),
    );
    expect(rarePersonMats.length).toBeGreaterThan(0);
    expect(rarePersonMats.every((m) => !m.digest && m.text.includes("陈小狗"))).toBe(true);

    // 5. `notesForTurn`: injects `当前章节细纲` AND matches `person` notes via `"师父"` / `"掌柜"` / `activePeople` (`H4`)
    for (const [subj, body] of [
      ["玄清道人", "玄清道人擅长太清剑意。（第1章）"],
      ["佟湘玉", "佟湘玉精于算盘账目。（第1章）"],
      ["林晚照", "林晚照佩青霜短剑。（第1章）"],
    ] as const) {
      const pNote = {
        ...newNote(book.id, "person", { subject: subj }, `人物：${subj}`, world.id),
        status: "done" as const,
        content: body,
        refs: [0],
      };
      await saveNote(game.repo, pNote);
    }

    const state = await game.repo.getState((await tree.cursor(game.repo, world.id)).head.id);
    const turnBriefs = await notesForTurn(
      game.repo,
      state.source,
      world.id,
      "我去后堂向师父请教剑法，顺便找掌柜借算盘，再把剑递给她。",
      { people: state.people, activePeople: ["林晚照"] },
    );
    const titles = turnBriefs.map((b) => b.title);
    expect(titles).toContain("主线：第 1～8 章");
    expect(titles).toContain("主线：第 1～8 章 · 当前章节细纲");
    expect(titles).toContain("人物：玄清道人");
    expect(titles).toContain("人物：佟湘玉");
    expect(titles).toContain("人物：林晚照");
  });

  it("D4: generates 列传 epilogue, exports 终章 · 结语 in novel formats, keeps seal across undo/switchLine, and auto-clears on continued play", async () => {
    const epilogueReplyText =
      "李安本近世书生，天宝七载冬入长安，寄身西市邸店。初时囊中羞涩，赖代写书信与清查货栈旧账立身，后与王掌柜化干戈为玉帛。\n\n" +
      "数年间奔走坊市，守信重诺，终偿夙债，于风雪长安留下一段清名。今人观其行迹，虽未封侯拜相，亦不失读书人本色。\n" +
      "【印】守心";

    const { game } = await openNativeGame([
      { text: epilogueReplyText },
      { text: "春风吹过西市，你推门走出邸店。" + RECORD({ log: "推门迎春" }) },
    ]);

    const pack = eraPack("tang-748")!;
    const seed = { ...sampleState(), ...packCards(pack) };
    seed.protagonist.name = "李安";
    const { world, node: opening } = await game.repo.createWorld({
      title: "西市书生录",
      eraId: pack.id,
      settings: { premise: "天宝七载，长安谋生。", depth: "fast", autoUpkeep: false, chapterEvery: 0 },
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "你在邸店醒来。",
        state: seed,
        meta: { openingSeed: seed },
      },
    });
    const t1 = await game.repo.appendNode(world.id, world.currentLineId!, {
      id: newId(),
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "代写书信",
      narrative: "你在西市摆摊替客商代写家书，赚得五十文铜钱。",
      record: { time: "两个时辰", money: 50, log: "代写家书赚五十文", choices: ["继续摆摊", "回邸店", "买热饼"] },
      choices: ["继续摆摊", "回邸店", "买热饼"],
      state: seed,
      meta: {},
    });
    const altLine = await game.repo.createLine(world.id, opening.id, "分支路线", false);

    // 1. Parse helper handles plain text + JSON wrapper + fallback seal
    expect(parseEpilogueReply("一段简短结语。\n【印】逍遥")).toEqual({ text: "一段简短结语。", seal: "逍遥" });
    expect(parseEpilogueReply("没有印文的一段结语。")).toEqual({ text: "没有印文的一段结语。", seal: "完" });

    // 2. `concludeWorld` writes `WorldEpilogue` and records usage under `purpose: "epilogue"`
    const ep = await game.concludeWorld(world.id);
    expect(ep.seal).toBe("守心");
    expect(ep.headId).toBe(t1.id);
    expect(ep.lineId).toBe(world.currentLineId);
    expect(ep.promptVersion).toBe(EPILOGUE_PROMPT_VERSION);
    expect((await game.repo.getWorld(world.id))?.settings.epilogue).toEqual(ep);
    const usageRows = await game.platform.sql.query("SELECT purpose, outcome FROM usage WHERE world_id=?", [world.id]);
    expect(usageRows).toEqual([{ purpose: "epilogue", outcome: "ok" }]);

    // 3. `buildNovelBook` includes `终章 · 结语` before Appendix on concluded line, and omits it on `altLine`
    const novel = (await buildNovelBook(game.repo, world.id))!;
    expect(novel.statusLine).toBe("—— 本卷完 ——");
    const epIdx = novel.sections.findIndex((s) => s.kind === "epilogue");
    const appIdx = novel.sections.findIndex((s) => s.kind === "appendix");
    expect(epIdx).toBeGreaterThan(0);
    expect(appIdx).toBe(epIdx + 1);
    expect(novel.sections[epIdx].title).toBe("终章 · 结语");
    expect(formatNovelTxt(novel)).toContain("终章 · 结语");
    expect(formatNovelMarkdown(novel)).toContain("## 终章 · 结语");

    const altNovel = (await buildNovelBook(game.repo, world.id, { lineId: altLine.id }))!;
    expect(altNovel.sections.some((s) => s.kind === "epilogue")).toBe(false);

    // 4. `undo`, `redo`, and `switchLine` do NOT wipe `epilogue`
    await game.undo(world.id);
    expect((await game.repo.getWorld(world.id))?.settings.epilogue?.seal).toBe("守心");
    await game.redo(world.id);
    await game.switchLine(world.id, altLine.id);
    expect((await game.repo.getWorld(world.id))?.settings.epilogue?.seal).toBe("守心");
    await game.switchLine(world.id, world.currentLineId!);

    // 5. Continuing play on the concluded line automatically lifts `epilogue`!
    await game.play(world.id, { mode: "do", text: "推门迎春" }, () => {}).done;
    expect((await game.repo.getWorld(world.id))?.settings.epilogue).toBeNull();
  });

  it("F5: handles all 9 foreground operations cleanly right after background upkeep appended an edit node", async () => {
    const scripts: Script[] = [
      // (3) regenerate (`variant`)
      { text: "你换了一种温和口吻与王掌柜商议，掌柜脸色稍霁。" + RECORD({ log: "温和商议房钱" }) },
      // (4) runPlayerRevision
      {
        text: JSON.stringify({
          replacement: "你拱手笑道，明日午时必定奉上房钱。",
          recordPatch: { log: "拱手约定明日午时付房钱" },
          note: "改为约定明日午时",
        }),
      },
      // (5) runFactSync
      {
        text: JSON.stringify({
          unchanged: false,
          recordPatch: { money: -30, log: "先付三十文定钱", choices: ["上楼歇息", "出门寻友", "清点行囊"] },
          note: "同步先付三十文定钱",
        }),
      },
      // (6) autoplay (2 steps)
      { text: "午后你在茶肆听见商队招护卫的消息。" + RECORD({ log: "茶肆听闻招护卫", choices: ["前去应募", "再打听一番"] }) },
      { text: "傍晚你到货栈见到了刘管事，谈妥护送差事。" + RECORD({ log: "谈妥护送差事", choices: ["回店准备", "买干粮"] }) },
      // (7) timeskip ("三天")
      { text: "转眼过了三天，商队启程的日子到了，你背上行囊来到西门。" + RECORD({ time: "三天", log: "三天后西门集合" }) },
    ];

    const { game } = await openNativeGame(scripts);
    game.autoplayPauseMs = 5;

    // Helper creating an isolated world at `opening -> turn1 -> upkeepEdit` (plus an alternate branch line)
    const seedUpkeepWorld = async (label: string) => {
      const pack = eraPack("tang-748")!;
      const seed = { ...sampleState(), ...packCards(pack) };
      seed.time = { start: "天宝七载 冬月十七", date: structuredClone(pack.start.date), startHour: 8, elapsedMinutes: 0 };
      const { world, node: opening } = await game.repo.createWorld({
        title: `F5-${label}`,
        eraId: pack.id,
        settings: { premise: "天宝七载长安。", depth: "fast", autoUpkeep: false, chapterEvery: 0 },
        opening: {
          parentId: null,
          kind: "opening",
          narrative: "你在长安西市邸店醒来，手头有三百文钱。",
          state: seed,
          meta: { openingSeed: seed },
        },
      });
      const mainLineId = world.currentLineId!;
      const turn1Applied = applyRecord(
        seed,
        { time: "一刻", log: "与掌柜交谈", people: [{ name: "王掌柜", role: "邸店掌柜", attitude: "冷淡" }] },
        { mode: "do", difficulty: "标准", currency: pack.currency, clock: eraContext(pack.id, seed).clock },
      );
      const turn1 = await game.repo.appendNode(world.id, mainLineId, {
        id: newId(),
        parentId: opening.id,
        kind: "turn",
        actionMode: "do",
        actionText: "与王掌柜商量宽限房钱",
        narrative: "你推门见到王掌柜。你请他宽限两日。",
        record: { time: "一刻", log: "与掌柜交谈", people: [{ name: "王掌柜", role: "邸店掌柜", attitude: "冷淡" }], choices: ["出门找活", "典当旧书", "继续说情"] },
        choices: ["出门找活", "典当旧书", "继续说情"],
        state: turn1Applied.state,
        meta: {},
      });
      const upkeepPatch: TurnRecord = {
        cards: [{ op: "add", kind: "势力", name: "西市商帮", keys: ["商帮"], content: "西市各货栈联合的行会。", source: "AI", by: "AI" }],
      };
      const upkeepApplied = applyRecord(
        turn1Applied.state,
        upkeepPatch,
        { mode: "do", difficulty: "标准", currency: pack.currency, clock: eraContext(pack.id, turn1Applied.state).clock },
        { advanceTime: false },
      );
      const upkeepNode = await game.repo.appendNode(world.id, mainLineId, {
        id: newId(),
        parentId: turn1.id,
        kind: "edit",
        actionText: "AI 整理了设定集",
        narrative: "",
        record: upkeepPatch,
        choices: [],
        state: upkeepApplied.state,
        meta: { by: "AI", upkeep: true, chips: upkeepApplied.chips },
      });
      const sideLine = await game.repo.createLine(world.id, opening.id, "旧支线", false);
      return { worldId: world.id, mainLineId, sideLineId: sideLine.id, opening, turn1, upkeepNode };
    };

    // (1) Undo & (2) Redo
    {
      const { worldId, opening, turn1, upkeepNode } = await seedUpkeepWorld("undo-redo");
      const undone = await game.undo(worldId);
      expect(undone.skippedUpkeep).toBe(1);
      expect(undone.undone?.id).toBe(turn1.id);
      expect(undone.cursor.head.id).toBe(opening.id);

      const redone = await game.redo(worldId);
      expect(redone.head.id).toBe(upkeepNode.id);
      expect((await game.repo.getState(redone.head.id)).cards.some((c) => c.name === "西市商帮")).toBe(true);
    }

    // (3) Regenerate (`variant`)
    {
      const { worldId, opening, turn1 } = await seedUpkeepWorld("regenerate");
      let doneNodeId = "";
      await game.regenerate(worldId, "换个温和说法", (ev) => {
        if (ev.type === "done") doneNodeId = ev.node.id;
      }).done;
      expect(doneNodeId).toBeTruthy();
      expect(doneNodeId).not.toBe(turn1.id);
      const variantNode = (await game.repo.getNode(doneNodeId))!;
      expect(variantNode.parentId).toBe(opening.id);
      expect(variantNode.narrative).toContain("温和口吻");
      const sibs = await tree.variants(game.repo, variantNode);
      expect(sibs.count).toBe(2);
    }

    // (4) Player Revision (`adoptPlayerRevision`) — anchor captured BEFORE upkeep landed!
    {
      const { worldId, mainLineId, opening, turn1, upkeepNode } = await seedUpkeepWorld("player-revision");
      const staleHeadAnchor = {
        worldId,
        lineId: mainLineId,
        headId: turn1.id, // simulates opening revision sheet right before upkeepNode landed!
        nodeId: turn1.id,
        original: turn1.narrative,
      };
      const start = turn1.narrative.indexOf("你请他宽限两日。");
      const preview = await game.runPlayerRevision(
        { anchor: staleHeadAnchor, range: { start, end: turn1.narrative.length }, hint: "改成约定明日午时付钱" },
        () => {},
      ).done;
      expect(preview.anchor.headId).toBe(upkeepNode.id);
      const adopted = await adoptPlayerRevision(game, preview);
      expect(adopted.line.id).toBe(mainLineId);
      expect(adopted.head.parentId).toBe(opening.id);
      expect(adopted.head.narrative).toContain("明日午时必定奉上房钱");
    }

    // (5) Fact Sync (`runFactSync` + `adoptPlayerRevision`) — anchor captured BEFORE upkeep landed!
    {
      const { worldId, mainLineId, opening, turn1, upkeepNode } = await seedUpkeepWorld("fact-sync");
      const staleHeadAnchor = {
        worldId,
        lineId: mainLineId,
        headId: turn1.id,
        nodeId: turn1.id,
        original: turn1.narrative,
      };
      const syncPreview = await game.runFactSync({
        anchor: staleHeadAnchor,
        text: "你推门见到王掌柜，先掏出三十文铜钱作定钱。",
      }).done;
      expect(syncPreview.unchanged).toBe(false);
      expect(syncPreview.anchor.headId).toBe(upkeepNode.id);
      expect(syncPreview.record.choices).toEqual(["上楼歇息", "出门寻友", "清点行囊"]);
      const adopted = await adoptPlayerRevision(game, syncPreview);
      expect(adopted.head.parentId).toBe(opening.id);
      expect((await game.repo.getState(adopted.head.id)).protagonist.stats.money).toBe(270);
    }

    // (6) Autoplay (2 steps on top of upkeepEdit)
    {
      const { worldId, upkeepNode } = await seedUpkeepWorld("autoplay");
      const res = await game.autoplay(worldId, { turns: 2 }, () => {}).done;
      expect(res).toEqual({ steps: 2, reason: "count" });
      const path = await game.repo.path((await tree.cursor(game.repo, worldId)).head.id);
      expect(path.some((n) => n.id === upkeepNode.id)).toBe(true);
      expect(path.filter((n) => n.kind === "turn").length).toBe(3);
    }

    // (7) Timeskip ("三天" on top of upkeepEdit)
    {
      const { worldId, upkeepNode } = await seedUpkeepWorld("timeskip");
      const beforeMin = (await game.repo.getState(upkeepNode.id)).time.elapsedMinutes;
      await game.timeskip(worldId, "三天", () => {}).done;
      const head = (await tree.cursor(game.repo, worldId)).head;
      expect(head.actionMode).toBe("skip");
      const afterMin = (await game.repo.getState(head.id)).time.elapsedMinutes;
      expect(afterMin - beforeMin).toBeGreaterThanOrEqual(3 * 1440);
    }

    // (8) SwitchLine & (9) ExportWorld + ImportWorld ("new" & "replace")
    {
      const { worldId, mainLineId, sideLineId, opening, upkeepNode } = await seedUpkeepWorld("switch-and-archive");
      const onSide = await game.switchLine(worldId, sideLineId);
      expect(onSide.head.id).toBe(opening.id);
      const backMain = await game.switchLine(worldId, mainLineId);
      expect(backMain.head.id).toBe(upkeepNode.id);

      const archive = await exportWorld(game.repo, worldId);
      expect(archiveProblems(archive)).toEqual([]);

      const importedNewId = await importWorld(game.repo, archive, "new");
      const importedNewHead = (await tree.cursor(game.repo, importedNewId)).head;
      expect(importedNewHead.kind).toBe("edit");
      expect(importedNewHead.meta.upkeep).toBe(true);
      expect((await game.repo.getState(importedNewHead.id)).cards.some((c) => c.name === "西市商帮")).toBe(true);

      await importWorld(game.repo, archive, "replace");
      const replacedHead = (await tree.cursor(game.repo, worldId)).head;
      expect(replacedHead.id).toBe(upkeepNode.id);
    }
  }, 60_000);

  it("G9: caches parsed source_terms.postings across turns and invalidates cleanly on book updates", async () => {
    const platform = await createMemoryPlatform();
    const game = await Game.open(platform, null);
    invalidateBookPostingsCache();

    const sections = Array.from({ length: 120 }, (_, i) => ({
      title: `第${i + 1}章 风云卷${i + 1}`,
      text: `沈砚与林晚照在江南水寨议事，第${i + 1}章提及玄铁令与归云庄盟约，众人各自领命。`.repeat(12),
    }));
    const book: SourceBook = {
      id: "g9-book",
      title: "江南水寨志",
      format: "txt",
      createdAt: "2026-11-30T00:00:00Z",
      sections,
    };
    await saveBook(game.repo, book);

    let termSqlQueries = 0;
    const origQuery = platform.sql.query.bind(platform.sql);
    platform.sql.query = async (sql, params) => {
      if (sql.includes("FROM source_terms")) termSqlQueries++;
      return origQuery(sql, params);
    };

    const binding = newBinding(book.id);
    binding.position = 20;
    const q = {
      text: "沈砚向林晚照询问玄铁令下落",
      entities: [{ name: "沈砚" }, { name: "林晚照" }],
      place: "江南水寨",
    };

    const first = await referenceContext(game.repo, binding, q, 2400);
    expect(first?.passages.length).toBeGreaterThan(0);
    const queriesOnCold = termSqlQueries;
    expect(queriesOnCold).toBeGreaterThan(0);

    // Warm call with identical terms hits the LRU postings cache (`0` source_terms SQL round-trips!)
    const second = await referenceContext(game.repo, binding, q, 2400);
    expect(second?.passages.map((p) => p.chunk)).toEqual(first?.passages.map((p) => p.chunk));
    expect(termSqlQueries).toBe(queriesOnCold);

    // Explicit invalidation or deleting book clears cached postings
    invalidateBookPostingsCache(book.id);
    await referenceContext(game.repo, binding, q, 2400);
    expect(termSqlQueries).toBeGreaterThan(queriesOnCold);

    await deleteBook(game.repo, book.id);
  });

  it("H5: halves background autoStoryPlot LLM calls while keeping new chapter summaries in progress.outlines", async () => {
    const scripts: Script[] = [
      { text: "第一阶段总纲：主角初抵长安西市，在邸店落脚。" },
      { text: "合并至第三回总纲：主角自西市落脚后，历经胡商风波与曲江夜宴，站稳脚跟。" },
    ];
    const llmMock = fakeLlm(scripts);
    const platform = await createMemoryPlatform(llmMock);
    const game = await Game.open(platform, {
      slot: "test",
      url: "https://example.invalid/v1/chat/completions",
      model: "main-m",
      auxModel: "aux-m",
      includeUsage: true,
    });

    const seed = sampleState();
    const { world, node: opening } = await game.repo.createWorld({
      title: "H5节流测试",
      eraId: "tang-748",
      settings: { premise: "长安谋生", depth: "fast", autoUpkeep: false, chapterEvery: 2 },
      opening: { parentId: null, kind: "opening", narrative: "初到长安。", state: seed },
    });
    const lineId = world.currentLineId!;
    let prevId = opening.id;
    const appendTwoTurnsAndChapter = async (idx: number, title: string, summary: string) => {
      const n1 = await game.repo.appendNode(world.id, lineId, {
        parentId: prevId,
        kind: "turn",
        actionMode: "do",
        actionText: `行动${idx}A`,
        narrative: `第${idx}章上段剧情。`,
        choices: [],
        state: seed,
      });
      const n2 = await game.repo.appendNode(world.id, lineId, {
        parentId: n1.id,
        kind: "turn",
        actionMode: "do",
        actionText: `行动${idx}B`,
        narrative: `第${idx}章下段剧情。`,
        choices: [],
        state: seed,
      });
      prevId = n2.id;
      await game.repo.addChapter({
        worldId: world.id,
        firstNodeId: n1.id,
        lastNodeId: n2.id,
        title,
        gist: `${title}要点`,
        summary,
        model: "aux-m",
        promptVersion: "chapter-1",
      });
    };

    // Chapter 1: creates initial 主线梗概 (`1` LLM call)
    await appendTwoTurnsAndChapter(1, "西市投宿", "主角在西市邸店住下，结识王掌柜。");
    await game.autoStoryPlot(world.id, { background: true });
    expect(llmMock.calls.length).toBe(1);

    // Chapter 2 (background): syncs detailed summary into `progress.outlines` with `0` LLM calls!
    await appendTwoTurnsAndChapter(2, "胡商风波", "主角替波斯胡商辨识假珠，获赠五十文赏钱。");
    await game.autoStoryPlot(world.id, { background: true });
    expect(llmMock.calls.length).toBe(1);
    const afterCh2 = (await listStoryNotes(game.repo, world.id))[0]!;
    expect(afterCh2.progress.outlines?.some((o) => o.text.includes("胡商风波") && o.text.includes("辨识假珠"))).toBe(true);

    // Chapter 3 (background): 2 unsynced chapters accumulated -> runs 1 full LLM merge covering Chapters 2 & 3!
    await appendTwoTurnsAndChapter(3, "曲江夜宴", "主角受邀赴曲江夜宴，探知漕运暗流。");
    await game.autoStoryPlot(world.id, { background: true });
    expect(llmMock.calls.length).toBe(2);
    const afterCh3 = (await listStoryNotes(game.repo, world.id))[0]!;
    expect(afterCh3.content).toContain("曲江夜宴");
    expect(afterCh3.scope.to).toBe(6);
  });
});
