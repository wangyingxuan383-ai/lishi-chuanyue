import { describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import { Game } from "./game";
import { sampleState } from "./testing/fixtures";
import * as tree from "./tree";

const LLM = {
  slot: "main",
  url: "https://test.invalid/v1/chat/completions",
  model: "test-main",
  auxModel: "test-aux",
  contextTokens: 8000,
  includeUsage: true,
};

describe("R43-T003 narrative & companion TS fixes (A2, E3)", () => {
  it("A2: Game.ask with follow-ups preserves story state in the first user message and reserves budget for native tools", async () => {
    const platform = await createMemoryPlatform();
    const game = await Game.open(platform, LLM as never);
    const state = sampleState();
    state.people.push({
      id: "p-lin",
      name: "林晚照",
      aliases: ["林掌柜"],
      role: "翠微楼掌柜",
      attitude: "友善",
      status: "在场",
      notes: "执掌城南酒楼。",
      metTurn: 1,
      lastTurn: 2,
    } as never);
    const { world } = await game.repo.createWorld({
      title: "长安问事",
      eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "天宝七载春，你初入长安城南。", state },
    });
    let cur = await tree.cursor(game.repo, world.id);
    for (let i = 1; i <= 6; i++) {
      cur = await tree.append(game.repo, cur, {
        kind: "turn",
        narrative: `第${i}段剧情：${"长街烟雨与酒肆灯火。".repeat(80)}`,
        state,
      });
    }

    let capturedPlan: any = null;
    platform.execution = {
      start: async (plan: any) => {
        capturedPlan = plan;
        return String(plan.id);
      },
      snapshot: async (id: string) => ({
        id,
        worldId: world.id,
        kind: "ask",
        status: "previewed",
        seq: 1,
        events: [],
        draft: {},
        budget: { modelRequests: 1, toolCalls: 0, activeMs: 10 },
        result: { text: "【本局】林晚照是翠微楼掌柜。" },
      }),
      resume: async () => {},
      cancel: async () => {},
    } as never;

    const ans = await game.ask(
      world.id,
      "她和主角见过几面？",
      () => {},
      undefined,
      undefined,
      [
        { q: "翠微楼是谁管事？", a: "林晚照是翠微楼掌柜。" },
        { q: "她在哪一片？", a: "城南酒肆一带。" },
      ],
    );
    expect(ans).toContain("林晚照");
    expect(capturedPlan).toBeTruthy();
    const msgs = capturedPlan.messages as { role: string; content: string }[];
    const firstUser = msgs.find((m) => m.role === "user")!;
    const lastUser = [...msgs].reverse().find((m) => m.role === "user")!;
    expect(firstUser.content).toContain("林晚照");
    expect(firstUser.content).toContain("翠微楼掌柜");
    expect(lastUser.content).toContain("【追问】她和主角见过几面？");
    const totalChars = msgs.reduce((n, m) => n + m.content.length, 0);
    expect(totalChars).toBeLessThanOrEqual(8000 - 2000);
  });

  it("D2 & D11: Game.editState succeeds when only background upkeep appended after expectedHeadId, and still rejects real concurrent turns", async () => {
    const platform = await createMemoryPlatform();
    const game = await Game.open(platform, LLM as never);
    const state = sampleState();
    state.cards.push({ id: "c-keep", kind: "era", name: "西市市制", summary: "午时开市，日入击钲。", detail: "", tags: [] } as never);
    state.cards.push({ id: "c-del", kind: "custom", name: "过期草稿卡", summary: "待删。", detail: "", tags: [] } as never);
    const { world } = await game.repo.createWorld({
      title: "后台整理并发保存",
      eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "开场。", state },
    });
    const openingCur = await tree.cursor(game.repo, world.id);
    const staleHeadId = openingCur.head.id;

    // Simulate deferred background upkeep committing a `meta.upkeep === true` edit node while panel/codex dialog is open
    const upkeepState = structuredClone(state);
    upkeepState.cards.push({ id: "c-ai", kind: "plot", name: "AI 新增词条", summary: "后台自动整理。", detail: "", tags: [] } as never);
    await tree.append(game.repo, openingCur, {
      kind: "edit",
      narrative: "",
      actionText: "AI 整理了设定集",
      record: {},
      choices: [],
      state: upkeepState,
      meta: { by: "AI", upkeep: true, chips: [] },
    });

    // Player saves a Codex card deletion / Panel money tweak referencing pre-upkeep `staleHeadId` -> must succeed on top of upkeepState!
    await game.editState(
      world.id,
      { setStats: { money: 250 }, cards: [{ op: "remove", name: "过期草稿卡" }] } as never,
      "修改面板与删除词条",
      undefined,
      staleHeadId,
    );
    const afterSave = await game.repo.getState((await tree.cursor(game.repo, world.id)).head.id);
    expect(afterSave.protagonist.stats.money).toBe(250);
    expect(afterSave.cards.some((c) => c.name === "AI 新增词条")).toBe(true);
    expect(afterSave.cards.some((c) => c.name === "过期草稿卡")).toBe(false);

    // Real concurrent turn advancing the story must STILL reject stale expectedHeadId
    const cur2 = await tree.cursor(game.repo, world.id);
    await tree.append(game.repo, cur2, {
      kind: "turn",
      narrative: "新推进的一段正式剧情。",
      state: afterSave,
    });
    await expect(
      game.editState(world.id, { setStats: { money: 999 } } as never, "过期保存", undefined, staleHeadId),
    ).rejects.toThrow("故事已变化");
  });
});
