import { describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import { eraContext, eraPack } from "./era";
import { packCards } from "./era/card";
import { Game } from "./game";
import { applyRecord } from "./state/apply";
import { sampleState } from "./testing/fixtures";
import { fakeLlm } from "./testing/fakeLlm";
import { packTimeline } from "./timeline";
import { newId } from "./db/repo";
import { appendContinuity } from "./continuity";
import { saveBook } from "./sources/library";
import { getNote } from "./sources/notes";
import {
  CompanionClient,
  compareCompanionSessions,
  escalateCompanionToAgent,
  extractPersonaBoundLineId,
  followCompanionRun,
  personaFromStoryPerson,
  resolveSessionDraftSource,
  sanitizeCompanionNetwork,
  saveCompanionMessageAsNote,
  stopCompanionRun,
} from "./companion";
import {
  resolvePersonaSwitchSessionPatch,
  resolveSessionPersona,
  resolveSessionPersonaName,
} from "../ui/screens/CompanionScreen";

const LLM = {
  slot: "main",
  url: "https://api.example.invalid/v1/chat/completions",
  model: "main-model",
  auxModel: "aux-model",
  includeUsage: true,
};

async function createWorldFixture(scripts: Parameters<typeof fakeLlm>[0] = []) {
  const llm = fakeLlm(scripts);
  const platform = await createMemoryPlatform(llm);
  const game = await Game.open(platform, LLM);
  const pack = eraPack("tang-748")!;
  const seed = sampleState();
  seed.version = 2;
  seed.time = { start: "天宝七载 冬月十七", date: structuredClone(pack.start.date), startHour: 7, elapsedMinutes: 0 };
  seed.protagonist.name = "李安";
  seed.protagonist.identity = "落第举子，暂居西市邸店。";
  Object.assign(seed, packCards(pack));
  const applied = applyRecord(
    seed,
    {
      place: "西市邸店",
      people: [
        { name: "王掌柜", role: "邸店掌柜", attitude: "友善", note: "正在算账" },
        { name: "沈捕头", role: "万年县捕头", attitude: "冷淡", note: "暗查失窃案" },
      ],
      goals: [{ op: "add", name: "凑齐九十文房钱" }],
    },
    { mode: "do", difficulty: "标准", currency: pack.currency },
    { advanceTime: false },
  ).state;
  applied.timeline = packTimeline(pack.timeline, eraContext(pack.id, applied).clock).map((e) => ({
    id: newId(),
    ...e,
  }));
  const { world, node, line } = await game.repo.createWorld({
    title: "天宝长安",
    eraId: pack.id,
    settings: { premise: "天宝七载冬，长安风雪。" },
    opening: {
      parentId: null,
      kind: "opening",
      narrative: "风雪夜，王掌柜在柜台算账，沈捕头推门而入。",
      state: applied,
      meta: { setup: { arrival: "魂穿", hint: "", organize: false } },
    },
  });
  return { platform, llm, game, world, openingNode: node, line };
}

describe("R44 Companion & Pi Agent Minor Sweep (E13-E24)", () => {
  it("E18: re-inviting a story character preserves player-customized persona fields", async () => {
    const { game, world, openingNode, line } = await createWorldFixture();
    const client = new CompanionClient(game);
    const st0 = (await game.repo.getState(openingNode.id))!;
    const wang = st0.people.find((p) => p.name === "王掌柜")!;
    const shen = st0.people.find((p) => p.name === "沈捕头")!;

    const initialWang = await personaFromStoryPerson(game, world.id, wang.id, line.id);
    expect(initialWang.name).toBe("王掌柜");

    // Player edits name, systemPrompt, greeting, styleNotes, memoryScope, sortOrder in PersonaSheet:
    await client.savePersona({
      ...initialWang,
      name: "老王东家",
      systemPrompt: "你是老王东家，表面算账，实为安西退役斥候。",
      greeting: "雪大风急，后堂温了酒，进来说话。",
      styleNotes: "老练低沉，惜字如金",
      memoryScope: "off",
      sortOrder: 7,
      metadata: { ...(initialWang.metadata ?? {}), userEdited: true },
    });

    // Also invite Shen and customize ONLY greeting, leaving systemPrompt on auto-generated default:
    const initialShen = await personaFromStoryPerson(game, world.id, shen.id, line.id);
    await client.savePersona({
      ...initialShen,
      greeting: "公事在身，有话直说。",
      metadata: { ...(initialShen.metadata ?? {}), userEdited: true },
    });

    // Advance story state with new attitude for Wang and new witnessed continuity for Shen:
    const st1 = structuredClone(st0);
    const wang1 = st1.people.find((p) => p.id === wang.id)!;
    wang1.role = "长安商会会长";
    const turn1 = await game.repo.appendNode(world.id, line.id, {
      parentId: openingNode.id,
      kind: "turn",
      narrative: "沈捕头瞥见李安腰间铜牌，神色微动。",
      state: st1,
    });
    await appendContinuity(game, world.id, turn1.id, {
      knowledge: [
        {
          id: "k-shen-clue",
          person: shen.id,
          claim: "李安腰间挂着太医署铜牌",
          awareness: "witnessed",
          source: { nodeId: turn1.id, from: "narrative", quote: "沈捕头瞥见李安腰间铜牌" },
        },
      ],
    });

    const reinvitedWang = await personaFromStoryPerson(game, world.id, wang.id, line.id);
    expect(reinvitedWang.name).toBe("老王东家");
    expect(reinvitedWang.systemPrompt).toBe("你是老王东家，表面算账，实为安西退役斥候。");
    expect(reinvitedWang.greeting).toBe("雪大风急，后堂温了酒，进来说话。");
    expect(reinvitedWang.styleNotes).toBe("老练低沉，惜字如金");
    expect(reinvitedWang.memoryScope).toBe("off");
    expect(reinvitedWang.sortOrder).toBe(7);
    // Unedited tagline still refreshes to reflect latest story state:
    expect(reinvitedWang.tagline).toContain("长安商会会长");

    const reinvitedShen = await personaFromStoryPerson(game, world.id, shen.id, line.id);
    expect(reinvitedShen.greeting).toBe("公事在身，有话直说。");
    expect(reinvitedShen.systemPrompt).toContain("李安腰间挂着太医署铜牌");
  });

  it("E21: broken MCP configs are isolated so plain chat and research sends succeed cleanly", async () => {
    const { game } = await createWorldFixture([
      { text: "闲聊正常回复" },
      { text: "查证降级后正常回复" },
    ]);
    const client = new CompanionClient(game);

    const brokenNet = {
      mode: "configured",
      mcps: [
        { id: "bad-url", name: "损坏扩展", url: "not-a-valid-url", allowedTools: ["*"] },
        { id: "", name: "缺标识", url: "https://example.org/mcp" },
      ],
    };
    const chatSanitized = sanitizeCompanionNetwork(brokenNet, "chat");
    expect(chatSanitized).toEqual({ mode: "off", mcps: [] });

    const researchSanitized = sanitizeCompanionNetwork(brokenNet, "research");
    expect(researchSanitized).toEqual({ mode: "off", mcps: [] });

    const mixedSanitized = sanitizeCompanionNetwork(
      {
        mode: "configured",
        mcps: [
          ...brokenNet.mcps,
          { id: "good-mcp", name: "正常扩展", url: "https://mcp.example.org/sse", allowedTools: ["*", "search_docs"] },
        ],
      },
      "research",
    );
    expect(mixedSanitized?.mode).toBe("configured");
    expect((mixedSanitized?.mcps as Array<Record<string, unknown>>)?.length).toBe(1);
    expect((mixedSanitized?.mcps as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "good-mcp",
      url: "https://mcp.example.org/sse",
      allowedTools: ["search_docs"],
    });

    await game.repo.setSetting("agent:preferences", {
      policy: "preview",
      network: brokenNet,
    });

    const created = await client.createSession({ title: "容错对话" });
    const s1 = await client.send({
      sessionId: created.session.id,
      gear: "chat",
      text: "你好，灵犀",
    });
    const snap1 = await followCompanionRun(game, created.session.id, s1.runId).done;
    expect(snap1.status).toBe("done");
    expect(snap1.content).toBe("闲聊正常回复");

    const s2 = await client.send({
      sessionId: created.session.id,
      gear: "research",
      text: "帮我梳理一下思路",
    });
    const snap2 = await followCompanionRun(game, created.session.id, s2.runId).done;
    expect(snap2.status).toBe("done");
    expect(snap2.content).toBe("查证降级后正常回复");
  });

  it("E13: rejects cross-session parentId and activeLeafId in append, update, send, and agent escalation", async () => {
    const { game, world } = await createWorldFixture();
    const client = new CompanionClient(game);

    const sessA = (await client.createSession({ title: "会话甲", boundWorldId: world.id })).session;
    const sessB = (await client.createSession({ title: "会话乙", boundWorldId: world.id })).session;
    const { message: foreignMsg } = await client.appendMessage(sessB.id, {
      role: "user",
      content: "乙会话里的消息",
    });

    await expect(
      client.appendMessage(sessA.id, {
        role: "user",
        content: "试图跨会话挂接",
        parentId: foreignMsg.id,
      }),
    ).rejects.toThrow(/不属于当前会话/);

    await expect(
      client.updateSession(sessA.id, {
        activeLeafId: foreignMsg.id,
      }),
    ).rejects.toThrow(/不属于当前会话/);

    await expect(
      client.send({
        sessionId: sessA.id,
        text: "试图以他处节点为父消息发送",
        parentId: foreignMsg.id,
      }),
    ).rejects.toThrow(/不属于当前会话/);

    await expect(
      escalateCompanionToAgent(game, {
        sessionId: sessA.id,
        text: "请帮我改设定",
        parentId: foreignMsg.id,
      }),
    ).rejects.toThrow(/不属于当前会话/);
  });

  it("E14: recycled or deleted worlds do not expose broken story context or story tools", async () => {
    const { game, llm, world, openingNode } = await createWorldFixture([
      { text: "不带已删世界设定的回复" },
    ]);
    const client = new CompanionClient(game);
    const st0 = (await game.repo.getState(openingNode.id))!;
    const wang = st0.people.find((p) => p.name === "王掌柜")!;

    const created = await client.createSession({
      title: "旧世界伴聊",
      boundWorldId: world.id,
      activeGear: "research",
    });

    // Soft-delete world into recycle bin (`archived = 2`):
    await game.platform.sql.batch([
      { sql: "UPDATE worlds SET archived=2 WHERE id=?", params: [world.id] },
    ]);

    const started = await client.send({
      sessionId: created.session.id,
      gear: "research",
      text: "随便聊聊",
    });
    const done = await followCompanionRun(game, created.session.id, started.runId).done;
    expect(done.status).toBe("done");
    expect(done.content).toBe("不带已删世界设定的回复");

    const sysMsg = String(llm.calls[0]?.body?.messages?.[0]?.content ?? "");
    expect(sysMsg.length).toBeGreaterThan(10);
    expect(sysMsg).not.toContain("天宝长安");
    expect(sysMsg).not.toContain("read_world_brief");

    await expect(personaFromStoryPerson(game, world.id, wang.id)).rejects.toThrow(
      /没有找到|已被删除|找不到/,
    );
    await expect(
      escalateCompanionToAgent(game, {
        sessionId: created.session.id,
        text: "改一下设定",
      }),
    ).rejects.toThrow(/没有找到|已被删除|不存在|未挂载/);
  });

  it("E15: stopping with a settled runId never cancels a newly started run on the same session", async () => {
    let releaseRun2!: () => void;
    const run2Gate = new Promise<void>((resolve) => {
      releaseRun2 = resolve;
    });
    const { game, platform } = await createWorldFixture([
      { text: "第一轮已完成回复" },
      { text: "第二轮完整回复" },
    ]);
    let streamCount = 0;
    const origStream = platform.llm.stream.bind(platform.llm);
    platform.llm.stream = async (request, onEvent) => {
      streamCount += 1;
      if (streamCount === 2) {
        onEvent({ type: "open", status: 200 });
        onEvent({
          type: "data",
          data: JSON.stringify({ choices: [{ delta: { content: "第二轮" } }] }),
        });
        await run2Gate;
        onEvent({
          type: "data",
          data: JSON.stringify({ choices: [{ delta: { content: "完整回复" }, finish_reason: "stop" }] }),
        });
        onEvent({ type: "done" });
        return "s-gated-2";
      }
      return origStream(request, onEvent);
    };
    const client = new CompanionClient(game);
    const created = await client.createSession({ title: "并发停止保护" });
    const sid = created.session.id;

    const r1 = await client.send({ sessionId: sid, text: "第一问" });
    const done1 = await followCompanionRun(game, sid, r1.runId).done;
    expect(done1.status).toBe("done");

    const r2 = await client.send({ sessionId: sid, text: "第二问" });
    // Stale stop carrying r1.runId must NOT cancel r2!
    const staleStop = await stopCompanionRun(game, { sessionId: sid, runId: r1.runId });
    expect(staleStop.accepted).toBe(false);

    releaseRun2();
    const done2 = await followCompanionRun(game, sid, r2.runId).done;
    expect(done2.status).toBe("done");
    expect(done2.content).toBe("第二轮完整回复");
  });

  it("E17: selecting the already-active persona returns noop instead of spawning a redundant session", async () => {
    const { game } = await createWorldFixture();
    const client = new CompanionClient(game);
    const detail = await client.createSession({ personaId: "builtin:editor", withGreeting: true });

    const patchEmpty = resolvePersonaSwitchSessionPatch({
      persona: detail.persona,
      session: detail.session,
      isEmptySession: true,
      npcWorldBookId: null,
      npcFallbackLineId: null,
    });
    expect(patchEmpty).toEqual({ mode: "noop", personaId: detail.persona.id });

    const patchWithTurns = resolvePersonaSwitchSessionPatch({
      persona: detail.persona,
      session: detail.session,
      isEmptySession: false,
      npcWorldBookId: null,
      npcFallbackLineId: null,
    });
    expect(patchWithTurns).toEqual({ mode: "noop", personaId: detail.persona.id });
  });

  it("E19: deleting a custom persona preserves snapshot / historical name instead of mislabeling as 灵犀", async () => {
    const { game } = await createWorldFixture();
    const client = new CompanionClient(game);

    const saved = await client.savePersona({
      id: "custom:liurushi",
      name: "柳如是",
      avatar: "柳",
      roleKind: "roleplay",
      systemPrompt: "你是柳如是。",
    });
    const created = await client.createSession({ personaId: saved.id });
    await client.appendMessage(created.session.id, { role: "user", content: "今日西湖风色如何？" });
    await client.appendMessage(created.session.id, { role: "assistant", content: "烟柳画桥，正宜泛舟。" });

    // Rename persona before deleting it: deletePersona backfills the latest snapshot onto sessions.
    await client.savePersona({
      ...saved,
      name: "河东君",
      avatar: "河",
    });
    await client.deletePersona(saved.id);

    const afterDelete = await client.getSessionDetail(created.session.id);
    expect(afterDelete.persona.name).toBe("河东君");
    expect(afterDelete.persona.name).not.toBe("灵犀");

    const personas = await client.listPersonas();
    expect(resolveSessionPersonaName(afterDelete.session, personas)).toBe("河东君");
    expect(resolveSessionPersona(afterDelete.session, personas).name).toBe("河东君");

    // Legacy session with missing snapshot still derives historical role name from title rather than 灵犀:
    const legacyNoSnap = {
      ...afterDelete.session,
      personaId: "custom:peimin",
      title: "与裴旻的对话",
      metadata: {},
    };
    expect(resolveSessionPersonaName(legacyNoSnap, personas)).toBe("裴旻");
    expect(resolveSessionPersona(legacyNoSnap, personas).name).toBe("裴旻");
  });

  it("E20 & E23: Unicode case-insensitive session search and deterministic updated_at DESC ordering", async () => {
    const { game } = await createWorldFixture();
    const client = new CompanionClient(game);

    const sCyrillic = (await client.createSession({ title: "Московские записки" })).session;
    await client.appendMessage(sCyrillic.id, {
      role: "assistant",
      content: "ДОБРЫЙ ВЕЧЕР, ПУТНИК!",
    });

    const sGreek = (await client.createSession({ title: "ΑΘΗΝΑΪΚΗ ΝΥΧΤΑ" })).session;
    const sLatin = (await client.createSession({ title: "Émile et Übermensch" })).session;

    // Force distinct RFC3339 timestamps with different timezone offsets to verify chronological sort:
    // sLatin = 03:00Z (newest), sGreek = 10:30+08:00 = 02:30Z (middle), sCyrillic = 02:00Z (oldest)
    await game.platform.sql.batch([
      { sql: "UPDATE companion_sessions SET updated_at=? WHERE id=?", params: ["2026-11-30T02:00:00Z", sCyrillic.id] },
      { sql: "UPDATE companion_sessions SET updated_at=? WHERE id=?", params: ["2026-11-30T10:30:00+08:00", sGreek.id] },
      { sql: "UPDATE companion_sessions SET updated_at=? WHERE id=?", params: ["2026-11-30T03:00:00Z", sLatin.id] },
    ]);

    const all = await client.listSessions();
    expect(all.sessions.map((s) => s.id)).toEqual([sLatin.id, sGreek.id, sCyrillic.id]);
    expect([...all.sessions].reverse().sort(compareCompanionSessions).map((s) => s.id)).toEqual([
      sLatin.id,
      sGreek.id,
      sCyrillic.id,
    ]);

    const hitCyrillicMsg = await client.listSessions({ query: "добрый вечер" });
    expect(hitCyrillicMsg.sessions.map((s) => s.id)).toEqual([sCyrillic.id]);

    const hitGreekTitle = await client.listSessions({ query: "αθηναϊκη" });
    expect(hitGreekTitle.sessions.map((s) => s.id)).toEqual([sGreek.id]);

    const hitAccented = await client.listSessions({ query: "émile et übermensch" });
    expect(hitAccented.sessions.map((s) => s.id)).toEqual([sLatin.id]);
  });

  it("E24: session and story-reading helpers honor boundLineId even when world.currentLineId switches away", async () => {
    const { game, llm, world, openingNode, line: lineA } = await createWorldFixture([
      { text: "支线世界状态回复" },
    ]);
    const client = new CompanionClient(game);

    await saveBook(game.repo, {
      id: "book-east-b",
      title: "东市秘录",
      format: "txt",
      createdAt: "2026-11-30T00:00:00Z",
      sections: [{ title: "卷一 暗桩", text: "东市绸缎庄后院藏有密档。" }],
    });
    const stB = structuredClone((await game.repo.getState(openingNode.id))!);
    stB.protagonist.identity = "东市潜伏密探";
    stB.source = {
      bookId: "book-east-b",
      through: 0,
      position: 3,
      fanfic: true,
      plot: "canon",
      method: "search",
      instructions: "东市支线专属原著",
    };
    const wang = stB.people.find((p) => p.name === "王掌柜")!;
    wang.role = "东市暗桩掌柜";

    const lineB = { id: "line-east-market-b" };
    await game.platform.sql.batch([
      {
        sql: "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES(?,?,?,?,'line',?)",
        params: [lineB.id, world.id, "东市支线", openingNode.id, "2026-11-30T00:00:00Z"],
      },
    ]);
    await game.repo.appendNode(world.id, lineB.id, {
      parentId: openingNode.id,
      kind: "turn",
      actionMode: "do",
      actionText: "潜入东市",
      narrative: "李安转入东市支线查探暗桩。",
      state: stB,
    });
    // Switch world's currentLineId back to lineA (`西市邸店` / `落第举子`):
    await game.platform.sql.batch([
      { sql: "UPDATE worlds SET current_line_id=? WHERE id=?", params: [lineA.id, world.id] },
    ]);

    const npcOnB = await personaFromStoryPerson(game, world.id, wang.id, lineB.id);
    expect(extractPersonaBoundLineId(npcOnB, world.id)).toBe(lineB.id);

    // Creating a session for npcOnB without explicit boundLineId inherits lineB.id:
    const npcSess = (
      await client.createSession({
        personaId: npcOnB.id,
        boundWorldId: world.id,
      })
    ).session;
    expect(npcSess.boundLineId).toBe(lineB.id);

    // Advisor session bound to lineB reads lineB's protagonist identity ("东市潜伏密探") instead of lineA:
    const advisorSess = (
      await client.createSession({
        personaId: "builtin:lingxi",
        boundWorldId: world.id,
        boundLineId: lineB.id,
      })
    ).session;
    const sent = await client.send({
      sessionId: advisorSess.id,
      gear: "chat",
      text: "我现在是什么身份？",
    });
    await followCompanionRun(game, advisorSess.id, sent.runId).done;
    const sysPrompt = String(llm.calls[0]?.body?.messages?.[0]?.content ?? "");
    expect(sysPrompt).toContain("东市潜伏密探");
    expect(sysPrompt).not.toContain("落第举子");

    // Draft source & note saving on advisorSess also read lineB's bound book ("book-east-b") even though lineA has no book:
    const draftSource = await resolveSessionDraftSource(game, advisorSess);
    expect(draftSource).toMatchObject({
      bookId: "book-east-b",
      position: 3,
      instructions: "东市支线专属原著",
    });

    const { message: assistantMsg } = await client.appendMessage(advisorSess.id, {
      role: "assistant",
      content: "# 东市支线线索\n绸缎庄后院藏有密档。",
      citations: [{ kind: "book", bookId: "book-east-b", title: "卷一 暗桩", section: 0, chunk: 0, quote: "密档" }],
    });
    const savedNote = await saveCompanionMessageAsNote(game, advisorSess, assistantMsg);
    expect(savedNote.bookId).toBe("book-east-b");
    expect(savedNote.worldId).toBe(world.id);
    const storedNote = await getNote(game.repo, savedNote.id);
    expect(storedNote?.bookId).toBe("book-east-b");
  });
});
