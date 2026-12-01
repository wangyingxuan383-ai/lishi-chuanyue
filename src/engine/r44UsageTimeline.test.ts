import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createMemoryPlatform } from "../platform/memory";
import { UsageBreakdownContent } from "../ui/components/TurnUsage";
import { Game } from "./game";
import {
  cacheHitText,
  extractCachedTokens,
  percentile,
  runUsage,
  splitTurnUsage,
  storyHealthReport,
  turnTimeline,
  turnUsage,
  worldUsage,
} from "./usage";

describe("R44 G3 / F1 / I1 / I2 — Cache Hit, Turn Timeline & Story Health Check", () => {
  it("G3: normalizes cached tokens across provider shapes and enriches turn/run/world usage without schema changes", async () => {
    expect(extractCachedTokens({ prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 1500 } })).toBe(1500);
    expect(extractCachedTokens({ input_tokens_details: { cached_tokens: 900 } })).toBe(900);
    expect(extractCachedTokens({ prompt_tokens: 3000, cache_read_input_tokens: 2400 })).toBe(2400);
    expect(extractCachedTokens({ prompt_tokens: 4000, prompt_cache_hit_tokens: 3200 })).toBe(3200);
    expect(extractCachedTokens({ cachedContentTokenCount: 1100 })).toBe(1100);
    expect(extractCachedTokens({ cached_tokens: 800 })).toBe(800);
    expect(extractCachedTokens({ prompt_tokens: 1000 })).toBeNull();
    expect(cacheHitText(7200, 10_000)).toBe("缓存命中 72%（7200 tokens）");
    expect(cacheHitText(15_000, 20_000)).toBe("缓存命中 75%（1.5 万 tokens）");

    const platform = await createMemoryPlatform();
    await Game.open(platform, null);

    const now = "2026-11-30T01:00:00.000Z";
    await platform.sql.batch([
      {
        sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-turn-1", "w-g3", "l-1", "h-0", "committed", "{}", "{}", "{}", "{}", now, now],
      },
      {
        sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        params: ["auto-1:step:1", "w-g3", "l-1", "h-0", "committed", "{}", "{}", "{}", "{}", now, now],
      },
      {
        sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-turn-1~maintain", "w-g3", "l-1", "h-0", "committed", "{}", "{}", "{}", "{}", now, now],
      },
      // Normal turn run: OpenAI + Anthropic shapes
      {
        sql: "INSERT INTO execution_steps(run_id, step_key, kind, status, input_json, output_json) VALUES (?, ?, ?, ?, ?, ?)",
        params: [
          "run-turn-1",
          "model:1",
          "writing:0",
          "done",
          JSON.stringify({ purpose: "writing:0", model: "gpt-4o" }),
          JSON.stringify({
            usage: { prompt_tokens: 5000, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 4000 } },
          }),
        ],
      },
      {
        sql: "INSERT INTO execution_steps(run_id, step_key, kind, status, input_json, output_json) VALUES (?, ?, ?, ?, ?, ?)",
        params: [
          "run-turn-1",
          "model:2",
          "extract",
          "done",
          JSON.stringify({ purpose: "extract", model: "claude-haiku" }),
          JSON.stringify({
            usage: { prompt_tokens: 2000, completion_tokens: 200, cache_read_input_tokens: 1000 },
          }),
        ],
      },
      // Autoplay child run with colons in run_id: DeepSeek shape
      {
        sql: "INSERT INTO execution_steps(run_id, step_key, kind, status, input_json, output_json) VALUES (?, ?, ?, ?, ?, ?)",
        params: [
          "auto-1:step:1",
          "model:1",
          "writing:0",
          "done",
          JSON.stringify({ purpose: "writing:0", model: "deepseek-chat" }),
          JSON.stringify({
            usage: { prompt_tokens: 3000, completion_tokens: 500, prompt_cache_hit_tokens: 2100 },
          }),
        ],
      },
      // Background maintain run
      {
        sql: "INSERT INTO execution_steps(run_id, step_key, kind, status, input_json, output_json) VALUES (?, ?, ?, ?, ?, ?)",
        params: [
          "run-turn-1~maintain",
          "model:1",
          "upkeep",
          "done",
          JSON.stringify({ purpose: "upkeep", model: "deepseek-chat" }),
          JSON.stringify({
            usage: { prompt_tokens: 1000, completion_tokens: 150, cached_tokens: 500 },
          }),
        ],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-turn-1:model:1", "w-g3", "n-1", "writing:0", "gpt-4o", 5000, 400, 0, 500, 3200, "ok", now],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-turn-1:model:2", "w-g3", "n-1", "extract", "claude-haiku", 2000, 200, 0, 300, 1100, "ok", now],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-turn-1~maintain:model:1", "w-g3", "n-1", "upkeep", "deepseek-chat", 1000, 150, 0, 400, 1500, "ok", now],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["auto-1:step:1:model:1", "w-g3", "n-2", "writing:0", "deepseek-chat", 3000, 500, 0, 450, 2800, "ok", now],
      },
    ]);

    const turn1 = (await turnUsage(platform, "n-1"))!;
    expect(turn1.input).toBe(8000);
    expect(turn1.cachedInputTokens).toBe(5500);
    expect(turn1.cacheHitRate).toBeCloseTo(5500 / 8000, 4);

    const { foreground, background } = splitTurnUsage(turn1);
    expect(foreground).not.toBeNull();
    expect(foreground!.input).toBe(7000);
    expect(foreground!.cachedInputTokens).toBe(5000);
    expect(foreground!.cacheHitRate).toBeCloseTo(5000 / 7000, 4);
    expect(background!.cachedInputTokens).toBe(500);

    const autoRun = (await runUsage(platform, "auto-1:step:1"))!;
    expect(autoRun.cachedInputTokens).toBe(2100);
    expect(autoRun.cacheHitRate).toBeCloseTo(0.7, 4);

    const world = (await worldUsage(platform, "w-g3"))!;
    expect(world.input).toBe(11_000);
    expect(world.cachedInputTokens).toBe(7600);

    // Graceful fallback if execution_steps is absent/unavailable
    const brokenJoinPlatform = {
      ...platform,
      sql: {
        ...platform.sql,
        async query(sql: string, params?: Parameters<typeof platform.sql.query>[1]) {
          if (sql.includes("execution_steps")) throw new Error("no such table: execution_steps");
          return platform.sql.query(sql, params);
        },
      },
    };
    const degraded = (await turnUsage(brokenJoinPlatform, "n-1"))!;
    expect(degraded.input).toBe(8000);
    expect(degraded.cachedInputTokens).toBe(0);
    expect(degraded.cacheHitRate).toBe(0);
  });

  it("F1 / I1: turnTimeline reconstructs context assembly, tool rounds, model steps, settle & background maintenance", async () => {
    const platform = await createMemoryPlatform();
    await Game.open(platform, null);

    await platform.sql.batch([
      {
        sql: "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES (?,?,?,?,?,?,?,?)",
        params: ["w-tl", "长安夜雨", "tang", "line-1", "{}", "2026-11-30T02:00:00.000Z", "2026-11-30T02:00:10.000Z", "2026-11-30T02:00:10.000Z"],
      },
      {
        sql: "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,status,meta_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        params: [
          "node-tl-1",
          "w-tl",
          null,
          1,
          "turn",
          "雨夜里李淳风推门而入。",
          "ok",
          JSON.stringify({
            nativeRun: "run-tl-1",
            depth: "standard",
            contextReports: {
              "writing:0": {
                stage: "writing",
                system: 4200,
                user: 3100,
                assistant: 1800,
                tools: 900,
                chars: 10_000,
                budgetChars: 12_000,
                assemblyMs: 120,
              },
            },
          }),
          "2026-11-30T02:00:07.800Z",
        ],
      },
      {
        sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        params: [
          "run-tl-1",
          "w-tl",
          "line-1",
          "head-0",
          "committed",
          JSON.stringify({ kind: "turn", meta: { budgetChars: 12_000 } }),
          "{}",
          "{}",
          JSON.stringify({ nodeId: "node-tl-1" }),
          "2026-11-30T02:00:00.000Z",
          "2026-11-30T02:00:08.000Z",
        ],
      },
      {
        sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        params: [
          "run-tl-1~maintain",
          "w-tl",
          "line-1",
          "node-tl-1",
          "committed",
          JSON.stringify({ kind: "maintain", meta: { maintainNode: "node-tl-1" } }),
          "{}",
          "{}",
          "{}",
          "2026-11-30T02:00:08.050Z",
          "2026-11-30T02:00:11.500Z",
        ],
      },
      {
        sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
        params: [
          "run-tl-1",
          "model:1",
          "writing:0",
          "done",
          JSON.stringify({ purpose: "writing:0", model: "deepseek-chat" }),
          JSON.stringify({
            firstTokenMs: 420,
            totalMs: 1400,
            toolCalls: [
              { id: "tc-1", function: { name: "search_reference", arguments: "{\"query\":\"李淳风\"}" } },
              { id: "tc-2", function: { name: "read_characters", arguments: "{\"query\":\"李淳风\"}" } },
            ],
            usage: { prompt_tokens: 6000, completion_tokens: 90, cached_tokens: 4800 },
          }),
        ],
      },
      {
        sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
        params: [
          "run-tl-1",
          "model:2",
          "writing:1",
          "done",
          JSON.stringify({ purpose: "writing:1", model: "deepseek-chat" }),
          JSON.stringify({
            firstTokenMs: 650,
            totalMs: 4200,
            toolCalls: [],
            usage: { prompt_tokens: 6800, completion_tokens: 920, cached_tokens: 5800 },
          }),
        ],
      },
      {
        sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
        params: [
          "run-tl-1",
          "model:3",
          "reference-review-lite",
          "done",
          JSON.stringify({ purpose: "reference-review-lite", model: "deepseek-chat" }),
          JSON.stringify({
            firstTokenMs: 310,
            totalMs: 1900,
            toolCalls: [],
            usage: { prompt_tokens: 2400, completion_tokens: 180, cached_tokens: 1800 },
          }),
        ],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-tl-1:model:1", "w-tl", "node-tl-1", "writing:0", "deepseek-chat", 6000, 90, 0, 420, 1400, "ok", "2026-11-30T02:00:01.500Z"],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-tl-1:model:2", "w-tl", "node-tl-1", "writing:1", "deepseek-chat", 6800, 920, 0, 650, 4200, "ok", "2026-11-30T02:00:05.800Z"],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-tl-1:model:3", "w-tl", "node-tl-1", "reference-review-lite", "deepseek-chat", 2400, 180, 0, 310, 1900, "ok", "2026-11-30T02:00:07.750Z"],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-tl-1~maintain:model:1", "w-tl", "node-tl-1", "upkeep", "deepseek-chat", 3000, 350, 0, 520, 2600, "ok", "2026-11-30T02:00:10.700Z"],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["run-tl-1~maintain:model:2", "w-tl", "node-tl-1", "chapter", "deepseek-chat", 2800, 410, 0, 480, 3100, "ok", "2026-11-30T02:00:11.450Z"],
      },
    ]);

    const byNode = (await turnTimeline(platform, "node-tl-1"))!;
    const byRun = (await turnTimeline(platform, "run-tl-1"))!;
    expect(byRun.nodeId).toBe("node-tl-1");
    expect(byNode).toMatchObject({
      runId: "run-tl-1",
      nodeId: "node-tl-1",
      status: "committed",
      hasContextReport: true,
      contextAssemblyMs: 120,
      contextChars: 10_000,
      budgetChars: 12_000,
      toolRounds: 1,
      totalToolCalls: 2,
      // Tool round totalMs (1400) + prose step firstTokenMs (650) = 2050 ms until visible prose!
      firstTokenMs: 2050,
      totalModelMs: 7500,
      settleMs: 200,
      wallMs: 8000,
    });
    expect(byNode.steps.map((s) => [s.purpose, s.toolCallCount, s.cachedTokens])).toEqual([
      ["writing:0", 2, 4800],
      ["writing:1", 0, 5800],
      ["reference-review-lite", 0, 1800],
    ]);
    expect(byNode.steps[0].toolNames).toEqual(["search_reference", "read_characters"]);
    expect(byNode.background.map((b) => [b.purpose, b.totalMs, b.outcome])).toEqual([
      ["upkeep", 2600, "ok"],
      ["chapter", 3100, "ok"],
    ]);
    expect(byNode.background[0].startedAt).toBe("2026-11-30T02:00:08.050Z");
    expect(byNode.background[1].finishedAt).toBe("2026-11-30T02:00:11.500Z");
  });

  it("I2: storyHealthReport computes p50/p90, writing rounds, no_record rate, referenceReview rate, cache hit & context layer shares", async () => {
    expect(percentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 50)).toBe(500);
    expect(percentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 90)).toBe(900);

    const platform = await createMemoryPlatform();
    await Game.open(platform, null);

    await platform.sql.batch([
      {
        sql: "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES (?,?,?,?,?,?,?,?)",
        params: ["w-health", "贞观风云", "tang", "line-h", "{}", "2026-11-30T03:00:00.000Z", "2026-11-30T03:10:00.000Z", "2026-11-30T03:10:00.000Z"],
      },
    ]);

    // Insert 4 committed turns with rich realistic telemetry:
    // Turn 1: standard, 1 writing round, reference-review-lite triggered (no issues)
    // Turn 2: standard, 2 writing rounds (tool lookup), reference-review-lite triggered & modified!
    // Turn 3: fast, 1 writing round + extract fallback (`no_record`)
    // Turn 4: fast, 1 writing round, clean
    const turns = [
      {
        seq: 1,
        nodeId: "nh-1",
        runId: "rh-1",
        status: "ok",
        depth: "standard",
        model: "deepseek-chat",
        firstMs: 800,
        totalMs: 4000,
        rounds: 1,
        extract: false,
        review: { triggered: true, modified: false, ms: 1200 },
        promptTokens: 5000,
        cachedTokens: 3500,
        layers: [
          { key: "canonNotes", label: "主线札记", chars: 2000 },
          { key: "history", label: "近期原文", chars: 4000 },
          { key: "cards", label: "相关设定与已更正事实", chars: 1000 },
          { key: "rules", label: "叙事规则", chars: 1000 },
        ],
      },
      {
        seq: 2,
        nodeId: "nh-2",
        runId: "rh-2",
        status: "ok",
        depth: "standard",
        model: "deepseek-chat",
        firstMs: 900, // writing:1 firstTokenMs after 1100ms writing:0 -> turn firstMs = 2000ms
        round0Ms: 1100,
        totalMs: 5000,
        rounds: 2,
        extract: false,
        review: { triggered: true, modified: true, ms: 1800 },
        promptTokens: 6000,
        cachedTokens: 4800,
        layers: [
          { key: "canonNotes", label: "主线札记", chars: 2400 },
          { key: "history", label: "近期原文", chars: 4400 },
          { key: "cards", label: "相关设定与已更正事实", chars: 1200 },
          { key: "rules", label: "叙事规则", chars: 1000 },
        ],
      },
      {
        seq: 3,
        nodeId: "nh-3",
        runId: "rh-3",
        status: "no_record",
        depth: "fast",
        model: "gemini-flash",
        firstMs: 400,
        totalMs: 2200,
        rounds: 1,
        extract: true,
        review: { triggered: false, modified: false, ms: 0 },
        promptTokens: 4000,
        cachedTokens: 2000,
        layers: [
          { key: "canonNotes", label: "主线札记", chars: 1600 },
          { key: "history", label: "近期原文", chars: 3600 },
          { key: "cards", label: "相关设定与已更正事实", chars: 800 },
          { key: "rules", label: "叙事规则", chars: 1000 },
        ],
      },
      {
        seq: 4,
        nodeId: "nh-4",
        runId: "rh-4",
        status: "ok",
        depth: "fast",
        model: "gemini-flash",
        firstMs: 500,
        totalMs: 2600,
        rounds: 1,
        extract: false,
        review: { triggered: false, modified: false, ms: 0 },
        promptTokens: 5000,
        cachedTokens: 3700,
        layers: [
          { key: "canonNotes", label: "主线札记", chars: 2000 },
          { key: "history", label: "近期原文", chars: 4000 },
          { key: "cards", label: "相关设定与已更正事实", chars: 1000 },
          { key: "rules", label: "叙事规则", chars: 1000 },
        ],
      },
    ];

    for (const t of turns) {
      const meta: Record<string, unknown> = {
        nativeRun: t.runId,
        depth: t.depth,
        model: t.model,
        ...(t.review.triggered
          ? {
              referenceReview: {
                status: "reviewed",
                issues: t.review.modified ? [{ detail: "官职不符" }] : [],
                ...(t.review.modified ? { replacement: "修正后正文" } : {}),
              },
            }
          : {}),
      };
      await platform.sql.batch([
        {
          sql: "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,status,meta_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
          params: [t.nodeId, "w-health", null, t.seq, "turn", `第${t.seq}段正文`, t.status, JSON.stringify(meta), `2026-11-30T03:0${t.seq}:00.000Z`],
        },
        {
          sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          params: [t.runId, "w-health", "line-h", "h0", "committed", JSON.stringify({ kind: "turn" }), "{}", "{}", JSON.stringify({ nodeId: t.nodeId }), `2026-11-30T03:0${t.seq}:00.000Z`, `2026-11-30T03:0${t.seq}:05.000Z`],
        },
        // Context report step (alternating step_key='context_report' and output_json.contextReport)
        t.seq % 2 === 1
          ? {
              sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
              params: [t.runId, "context_report", "context_report", "done", "{}", JSON.stringify({ layers: t.layers, chars: 8000, budgetChars: 12_000 })],
            }
          : {
              sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
              params: [
                t.runId,
                "model:1",
                "writing:0",
                "done",
                JSON.stringify({ purpose: "writing:0", model: t.model }),
                JSON.stringify({
                  firstTokenMs: 350,
                  totalMs: t.round0Ms ?? t.totalMs,
                  usage: { prompt_tokens: t.promptTokens, completion_tokens: 400, cached_tokens: t.cachedTokens },
                  contextReport: { layers: t.layers, chars: 9000, budgetChars: 12_000 },
                }),
              ],
            },
      ]);

      if (t.seq % 2 === 1) {
        await platform.sql.batch([
          {
            sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
            params: [
              t.runId,
              "model:1",
              "writing:0",
              "done",
              JSON.stringify({ purpose: "writing:0", model: t.model }),
              JSON.stringify({
                firstTokenMs: t.firstMs,
                totalMs: t.totalMs,
                usage: { prompt_tokens: t.promptTokens, completion_tokens: 400, cached_tokens: t.cachedTokens },
              }),
            ],
          },
        ]);
      }

      if (t.rounds === 2) {
        await platform.sql.batch([
          {
            sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params: [`${t.runId}:model:1`, "w-health", t.nodeId, "writing:0", t.model, 2800, 80, 0, 350, t.round0Ms!, "ok", `2026-11-30T03:0${t.seq}:01.000Z`],
          },
          {
            sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params: [`${t.runId}:model:2`, "w-health", t.nodeId, "writing:1", t.model, 3200, 500, 0, t.firstMs, t.totalMs - t.round0Ms!, "ok", `2026-11-30T03:0${t.seq}:03.000Z`],
          },
        ]);
      } else {
        await platform.sql.batch([
          {
            sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params: [`${t.runId}:model:1`, "w-health", t.nodeId, "writing:0", t.model, t.promptTokens, 400, 0, t.firstMs, t.totalMs, "ok", `2026-11-30T03:0${t.seq}:02.000Z`],
          },
        ]);
      }

      if (t.extract) {
        await platform.sql.batch([
          {
            sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params: [`${t.runId}:model:extract`, "w-health", t.nodeId, "extract", t.model, 1200, 180, 0, 250, 800, "ok", `2026-11-30T03:0${t.seq}:03.500Z`],
          },
        ]);
      }

      if (t.review.triggered) {
        await platform.sql.batch([
          {
            sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params: [`${t.runId}:model:rr`, "w-health", t.nodeId, "reference-review-lite", t.model, 1800, 150, 0, 300, t.review.ms, "ok", `2026-11-30T03:0${t.seq}:04.500Z`],
          },
        ]);
      }
    }

    const report = (await storyHealthReport(platform, "w-health", 20))!;
    expect(report.turns).toBe(4);
    // Turn firstTokenMs samples: [400, 500, 800, 2000] -> p50 = 500, p90 = 2000
    expect(report.firstTokenMs.p50).toBe(500);
    expect(report.firstTokenMs.p90).toBe(2000);
    // Foreground totalMs samples:
    // T1: 4000 + 1200 = 5200; T2: 5000 + 1800 = 6800; T3: 2200 + 800 = 3000; T4: 2600 -> sorted [2600, 3000, 5200, 6800]
    expect(report.totalMs.p50).toBe(3000);
    expect(report.totalMs.p90).toBe(6800);
    // Writing rounds: (1 + 2 + 1 + 1) / 4 = 1.25
    expect(report.avgWritingRounds).toBe(1.25);
    expect(report.multiRoundTurns).toBe(1);
    // Fallback extract / no_record: 1 / 4 = 0.25
    expect(report.noRecordTurns).toBe(1);
    expect(report.noRecordRate).toBeCloseTo(0.25, 4);
    // Reference review: triggered 2/4 = 0.5, modified 1/2 = 0.5, avgMs = (1200 + 1800)/2 = 1500
    expect(report.referenceReview).toMatchObject({
      triggeredTurns: 2,
      triggeredRate: 0.5,
      modifiedTurns: 1,
      modifiedRate: 0.5,
      modifiedPerTurnRate: 0.25,
      avgMs: 1500,
    });
    // Cache hit: (3500 + 4800 + 2000 + 3700) / (5000 + 6000 + 4000 + 5000) = 14000 / 20000 = 0.70
    expect(report.cache.promptTokens).toBe(20_000);
    expect(report.cache.cachedTokens).toBe(14_000);
    expect(report.cache.hitRate).toBeCloseTo(0.7, 4);

    // Context layers: history avg 4000 (50%), canonNotes avg 2000 (25%), cards avg 1000 (12.5%), rules avg 1000 (12.5%)
    expect(report.contextLayers.map((l) => [l.key, l.avgChars])).toEqual([
      ["history", 4000],
      ["canonNotes", 2000],
      ["cards", 1000],
      ["rules", 1000],
    ]);
    const shareSum = report.contextLayers.reduce((acc, l) => acc + l.share, 0);
    expect(shareSum).toBeCloseTo(1, 5);
    expect(report.byGroup).toHaveLength(2);
  });

  it("UI: UsageBreakdownContent keeps player mode jargon-free and renders G3/F1/I2 sections in devMode", async () => {
    const platform = await createMemoryPlatform();
    await Game.open(platform, null);

    await platform.sql.batch([
      {
        sql: "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES (?,?,?,?,?,?,?,?)",
        params: ["w-ui", "测试局", "tang", "l-ui", "{}", "2026-11-30T04:00:00.000Z", "2026-11-30T04:01:00.000Z", "2026-11-30T04:01:00.000Z"],
      },
      {
        sql: "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,status,meta_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        params: [
          "n-ui",
          "w-ui",
          null,
          1,
          "turn",
          "正文",
          "ok",
          JSON.stringify({
            nativeRun: "r-ui",
            depth: "standard",
            contextReports: { "writing:0": { system: 3000, user: 2000, chars: 5000, budgetChars: 12_000 } },
          }),
          "2026-11-30T04:00:05.000Z",
        ],
      },
      {
        sql: "INSERT INTO execution_runs(id,world_id,line_id,base_head_id,status,plan_json,budget_json,draft_json,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        params: ["r-ui", "w-ui", "l-ui", "h0", "committed", JSON.stringify({ kind: "turn" }), "{}", "{}", JSON.stringify({ nodeId: "n-ui" }), "2026-11-30T04:00:00.000Z", "2026-11-30T04:00:05.200Z"],
      },
      {
        sql: "INSERT INTO execution_steps(run_id,step_key,kind,status,input_json,output_json) VALUES (?,?,?,?,?,?)",
        params: [
          "r-ui",
          "model:1",
          "writing:0",
          "done",
          JSON.stringify({ purpose: "writing:0", model: "deepseek-chat" }),
          JSON.stringify({
            firstTokenMs: 480,
            totalMs: 3200,
            toolCalls: [],
            usage: { prompt_tokens: 4000, completion_tokens: 600, cached_tokens: 3000 },
          }),
        ],
      },
      {
        sql: "INSERT INTO usage(id,world_id,node_id,purpose,model,prompt_tokens,completion_tokens,estimated,first_token_ms,total_ms,outcome,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        params: ["r-ui:model:1", "w-ui", "n-ui", "writing:0", "deepseek-chat", 4000, 600, 0, 480, 3200, "ok", "2026-11-30T04:00:04.900Z"],
      },
    ]);

    const totalWithCache = (await turnUsage(platform, "n-ui"))!;
    const timeline = (await turnTimeline(platform, "n-ui"))!;
    const health = (await storyHealthReport(platform, "w-ui", 20))!;
    const totalZeroCache = {
      ...totalWithCache,
      cachedInputTokens: 0,
      cacheHitRate: 0,
      parts: totalWithCache.parts.map((p) => ({ ...p, cachedInputTokens: 0, cacheHitRate: 0 })),
    };

    // 1. Player mode without cache hit: clean, no cache row, no dev panels
    const cleanPlayerHtml = renderToStaticMarkup(
      createElement(UsageBreakdownContent, {
        total: totalZeroCache,
        prices: { input: 2, output: 8 },
        devMode: false,
        timeline,
        health,
      }),
    );
    expect(cleanPlayerHtml).not.toContain("缓存命中");
    expect(cleanPlayerHtml).not.toContain("执行时间线（开发者）");
    expect(cleanPlayerHtml).not.toContain("写段效率与准确度体检");

    // 2. Player mode WITH cache hit: shows cache hit %, still hides dev panels
    const cachedPlayerHtml = renderToStaticMarkup(
      createElement(UsageBreakdownContent, {
        total: totalWithCache,
        prices: { input: 2, output: 8 },
        devMode: false,
        timeline,
        health,
      }),
    );
    expect(cachedPlayerHtml).toContain("缓存命中 75%（3000 tokens）");
    expect(cachedPlayerHtml).not.toContain("执行时间线（开发者）");
    expect(cachedPlayerHtml).not.toContain("写段效率与准确度体检");

    // 3. DevMode turn sheet: renders cache hit + 执行时间线（开发者）
    const devTurnHtml = renderToStaticMarkup(
      createElement(UsageBreakdownContent, {
        total: totalZeroCache,
        prices: { input: 2, output: 8 },
        devMode: true,
        timeline,
      }),
    );
    expect(devTurnHtml).toContain("缓存命中 0%（0 tokens）");
    expect(devTurnHtml).toContain("执行时间线（开发者）");
    expect(devTurnHtml).toContain("model:1 · 写作（writing:0）");
    expect(devTurnHtml).toContain("480 ms");

    // 4. DevMode world sheet: renders 写段效率与准确度体检（最近 20 段 · 开发者）
    const devWorldHtml = renderToStaticMarkup(
      createElement(UsageBreakdownContent, {
        total: totalWithCache,
        prices: { input: 2, output: 8 },
        devMode: true,
        health,
      }),
    );
    expect(devWorldHtml).toContain("写段效率与准确度体检（最近 20 段 · 开发者）");
    expect(devWorldHtml).toContain("平均请求轮数");
    expect(devWorldHtml).toContain("补记率");
    expect(devWorldHtml).toContain("轻核对改正率");
    expect(devWorldHtml).toContain("上下文各层平均占比");
    expect(devWorldHtml).toContain("系统与固定设定");
  });
});
