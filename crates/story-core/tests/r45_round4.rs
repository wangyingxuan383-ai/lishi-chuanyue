//! Integration tests for R45 Round 4 fixes (`P1-2`, `P1-3`, `P1-5`, `P2-1`, `P2-2`, `P2-3`, `P3-1`).
//! Runs entirely offline against isolated in-memory SQLite databases and deterministic mock models.

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};
use story_core::{
    chat::{BoxFuture, Completion, Model, TextSink},
    companion_runtime::CompanionRuntime,
    pi_gateway::StoryToolGateway,
    pi_store::NewSession,
    runtime::Engine,
    runtime_sources, tools, writing_context, ModelConfig, Result, RunPlan, RunSnapshot, Store,
};
use tokio_util::sync::CancellationToken;

struct ScriptedModel {
    steps: Mutex<VecDeque<Completion>>,
    requests: Mutex<Vec<Value>>,
}

impl ScriptedModel {
    fn new(steps: Vec<Completion>) -> Arc<Self> {
        Arc::new(Self {
            steps: Mutex::new(steps.into()),
            requests: Mutex::new(Vec::new()),
        })
    }
}

impl Model for ScriptedModel {
    fn complete(
        &self,
        _config: ModelConfig,
        body: Value,
        _cancel: CancellationToken,
        sink: TextSink,
    ) -> BoxFuture<Result<Completion>> {
        self.requests.lock().unwrap().push(body);
        let reply = self
            .steps
            .lock()
            .unwrap()
            .pop_front()
            .expect("scripted completion missing");
        Box::pin(async move {
            if !reply.text.is_empty() {
                sink(reply.text.clone());
            }
            Ok(reply)
        })
    }
}

fn mock_model_cfg(name: &str) -> ModelConfig {
    ModelConfig {
        slot: "main".into(),
        url: "https://api.example.invalid/v1/chat/completions".into(),
        model: name.into(),
        aux_model: None,
        include_usage: true,
        max_tokens: Some(1024),
        extra: Default::default(),
    }
}

fn base_world_state() -> Value {
    json!({
        "version": 2,
        "time": {"start": "天宝七载 冬月", "elapsedMinutes": 0, "startHour": 8},
        "placeId": "p-west",
        "protagonist": {
            "name": "李安",
            "aliases": [],
            "age": 20,
            "gender": "男",
            "identity": "行商学徒",
            "origin": "现代",
            "cheat": "",
            "stats": {"money": 100, "debt": 0, "health": 90, "energy": 85, "fame": 0},
            "statuses": [],
            "items": []
        },
        "people": [
            {"id": "pe1", "name": "王掌柜", "aliases": [], "role": "邸店掌柜", "attitude": "友善", "alive": true, "notes": "经营西市邸店", "lastSeenMinute": 0}
        ],
        "places": [
            {"id": "p-west", "name": "西市邸店", "description": "胡商往来的热闹客舍", "firstTurn": 0},
            {"id": "p-north", "name": "北衙军营", "description": "禁军驻守重地", "firstTurn": 3}
        ],
        "cards": [
            {"id": "c-era", "kind": "时代", "name": "盛唐天宝", "keys": [], "content": "长安繁华。"}
        ],
        "goals": [],
        "facts": [],
        "era": {"packId": null, "mode": "history", "clockStyle": "elapsed"},
        "deviations": []
    })
}

fn base_context_input(state: Value, history: Value, budget_chars: u64) -> Value {
    json!({
        "budgetChars": budget_chars,
        "depth": "standard",
        "template": {
            "rules": "按旁观叙事写作。",
            "era": "盛唐长安规则。",
            "spec": "正文后输出 <record>",
            "action": "",
            "notes": ""
        },
        "mode": "do",
        "text": "继续探查",
        "directorNote": "",
        "settings": {"pilot": "player", "premise": "长安谋生", "rules": "", "essentials": "", "directive": "", "choiceCount": 0, "depth": "standard"},
        "era": {
            "clock": {"mode": "free", "clockStyle": "elapsed", "timeStyle": "24h", "hour": 8},
            "currency": {"units": [{"name": "文", "value": 1}]}
        },
        "state": state,
        "reference": Value::Null,
        "history": history,
        "historyOffset": 0,
        "chapters": [],
        "canonNotes": [],
        "pins": []
    })
}

async fn wait_settled(engine: &Engine, store: &Store, run_id: &str, world_id: &str) -> RunSnapshot {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snap = engine.snapshot(run_id, 0).unwrap();
            let lease_busy = story_core::execution_lease::current(&store.lock().unwrap(), world_id)
                .unwrap()
                .is_some_and(|l| !l.ticket.owner_id.is_empty());
            if !matches!(snap.status.as_str(), "running" | "queued") && !lease_busy {
                return snap;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("run did not settle in time")
}

fn offered_tool_names(request: &Value) -> Vec<String> {
    request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t["function"]["name"].as_str().map(str::to_owned))
        .collect()
}

fn tool_call_completion(id: &str, name: &str, args: Value) -> Completion {
    Completion {
        text: String::new(),
        continuation: Default::default(),
        tool_calls: vec![json!({
            "id": id,
            "type": "function",
            "function": {"name": name, "arguments": args.to_string()}
        })],
        finish_reason: Some("tool_calls".into()),
        usage: Some(json!({"prompt_tokens": 80, "completion_tokens": 20})),
        first_token_ms: Some(5),
        total_ms: 15,
    }
}

fn prose_completion(narrative: &str) -> Completion {
    Completion {
        text: format!("{narrative}<record>{{\"time\":5,\"choices\":[]}}</record>"),
        continuation: Default::default(),
        tool_calls: vec![],
        finish_reason: Some("stop".into()),
        usage: Some(json!({"prompt_tokens": 100, "completion_tokens": 30})),
        first_token_ms: Some(5),
        total_ms: 15,
    }
}

#[tokio::test]
async fn p1_2_read_world_cards_places_query_cap_tier_hint_and_pinned_truncation_gating() {
    // 1. Schema validation: optional `query` (including empty or omitted), still rejects foreign `worldId`.
    tools::validate("read_world", &json!({})).unwrap();
    tools::validate("read_world", &json!({"query": ""})).unwrap();
    tools::validate("read_world", &json!({"query": "Nightwatch"})).unwrap();
    assert!(tools::validate("read_world", &json!({"worldId": "other"})).is_err());

    // 2. `writing_context::build` tracks `omittedCards` & `truncatedCards` without `pinnedCards` double-counting.
    let mut state_pinned_plus_omitted = base_world_state();
    state_pinned_plus_omitted["cards"] = json!([
        {"id": "c-era", "kind": "时代", "name": "盛唐天宝", "keys": [], "content": "长安繁华。"},
        {"id": "c-pin", "kind": "设定", "name": "常驻铁律", "keys": [], "content": "坊门日暮下钥，犯夜者杖二十。", "pinned": true},
        {"id": "c-omit", "kind": "势力", "name": "Nightwatch军令", "keys": ["玄甲卫"], "content": "北衙暗桩持玄铁鱼符通行皇城。"}
    ]);
    let history = json!([
        {"id": "n0", "kind": "opening", "actionText": "", "narrative": "你在西市邸店醒来。"}
    ]);
    let built_omitted = writing_context::build(&base_context_input(
        state_pinned_plus_omitted.clone(),
        history.clone(),
        14000,
    ))
    .unwrap();
    assert_eq!(built_omitted["pinnedCards"], json!(["常驻铁律"]));
    assert_eq!(built_omitted["cardsUsed"], json!(["常驻铁律"]));
    assert_eq!(built_omitted["contextReport"]["omittedCards"], 1);
    assert_eq!(built_omitted["contextReport"]["truncatedCards"], 0);

    // Oversized matched card (> 600 chars) gets sentence-excerpted -> `truncatedCards == 1`, `omittedCards == 0`.
    let long_card_body = (1..=35)
        .map(|i| {
            if i == 18 {
                "关键秘辛：唯有持竹叶青烈酒浇淋石碑，方能开启太液池密道。".to_owned()
            } else {
                format!("第{i}条日常杂务规矩：外院弟子晨起洒扫庭除不得喧哗。")
            }
        })
        .collect::<Vec<_>>()
        .join("");
    let mut state_truncated_only = base_world_state();
    state_truncated_only["cards"] = json!([
        {"id": "c-era", "kind": "时代", "name": "盛唐天宝", "keys": [], "content": "长安繁华。"},
        {"id": "c-trunc", "kind": "设定", "name": "太液池密道考", "keys": ["太液池"], "content": long_card_body}
    ]);
    let mut trunc_input = base_context_input(state_truncated_only.clone(), history.clone(), 14000);
    trunc_input["text"] = "前往太液池寻找竹叶青机关".into();
    let built_truncated = writing_context::build(&trunc_input).unwrap();
    assert_eq!(built_truncated["cardsUsed"], json!(["太液池密道考"]));
    assert_eq!(built_truncated["contextReport"]["omittedCards"], 0);
    assert_eq!(built_truncated["contextReport"]["truncatedCards"], 1);

    // Now verify Engine Standard-tier tool gating + `dispatch("read_world")` payload:
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    story_core::migration::migrate(&mut db, None).unwrap();
    let store = Store(Arc::new(Mutex::new(db)));
    store.initialize().unwrap();
    {
        let lock = store.lock().unwrap();
        lock.execute(
            "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('w','测试','tang','l','{\"choiceCount\":0}','t','t','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO nodes(id,world_id,seq,kind,narrative,created_at) VALUES('n0','w',0,'opening','你在西市邸店醒来。','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO states(node_id,state_json) VALUES('n0',?)",
            [state_pinned_plus_omitted.to_string()],
        ).unwrap();
        lock.execute(
            "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES('l','w','主线','n0','line','t')",
            [],
        ).unwrap();
    }

    let model = ScriptedModel::new(vec![
        // Run 1 (Standard, 1 pinned + 1 omitted card): calls `read_world({})`, then `read_world({"query": "nightwatch"})`, then writes prose
        tool_call_completion("call_w1", "read_world", json!({})),
        tool_call_completion("call_w2", "read_world", json!({"query": "nightwatch"})),
        prose_completion("你向王掌柜打听玄甲卫动向。"),
        // Run 2 (Standard, 1 truncated matched card, 0 omitted): still offers `read_world`!
        prose_completion("你来到太液池畔。"),
        // Run 3 (Deep tier, capped > 6,000 chars): calls `read_world({})` to verify `hasMore: true` and `hint`
        tool_call_completion("call_w3", "read_world", json!({})),
        prose_completion("你翻阅诸坊卷宗。"),
    ]);
    let engine = Arc::new(Engine::new(
        store.clone(),
        model.clone(),
        Arc::new(|_| Box::new(())),
        Arc::new(|_| {}),
    ));

    // Run 1: Standard tier with pinned card + omitted card -> `read_world` MUST be offered (no double-count!).
    let plan1 = RunPlan {
        id: "r-std-1".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: "n0".into(),
        base_id: Some("n0".into()),
        kind: "turn".into(),
        model: mock_model_cfg("std-m"),
        messages: built_omitted["messages"].as_array().unwrap().clone(),
        extract_messages: vec![],
        state: state_pinned_plus_omitted.clone(),
        settings: json!({"choiceCount": 0, "depth": "standard"}),
        options: json!({"mode": "do", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "do", "text": "继续探查"}),
        meta: json!({
            "depth": "standard",
            "pinnedCards": built_omitted["pinnedCards"],
            "cardsUsed": built_omitted["cardsUsed"],
            "contextReport": built_omitted["contextReport"]
        }),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(plan1).unwrap();
    let snap1 = wait_settled(&engine, &store, "r-std-1", "w").await;
    assert_eq!(snap1.status, "committed", "{:?}", snap1.error);
    let head1 = snap1.result.as_ref().unwrap()["nodeId"].as_str().unwrap().to_owned();
    {
        let reqs = model.requests.lock().unwrap();
        assert_eq!(offered_tool_names(&reqs[0]), vec!["read_world"]);
        // Inspect tool result of `call_w1` (`read_world({})` on Standard tier):
        let tool_msg_1: Value = serde_json::from_str(
            reqs[1]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "tool" && m["tool_call_id"] == "call_w1")
                .unwrap()["content"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert!(tool_msg_1["summary"].as_str().unwrap().contains("李安"));
        assert_eq!(tool_msg_1["places"].as_array().unwrap().len(), 2);
        assert_eq!(tool_msg_1["places"][0]["name"], "西市邸店");
        assert_eq!(tool_msg_1["places"][1]["firstTurn"], 3);
        let cards_1 = tool_msg_1["cards"].as_array().unwrap();
        assert_eq!(cards_1.len(), 2, "era card excluded, 2 non-era cards returned");
        // Omitted card ("Nightwatch军令") MUST come before fully-shown pinned card ("常驻铁律")!
        assert_eq!(cards_1[0]["name"], "Nightwatch军令");
        assert_eq!(cards_1[1]["name"], "常驻铁律");
        assert_eq!(tool_msg_1["hasMore"], false);
        assert!(tool_msg_1.get("hint").is_none(), "Standard tier must NOT include read_characters hint");
        assert!(!tool_msg_1.to_string().contains("read_characters"));

        // Inspect tool result of `call_w2` (`read_world({"query": "nightwatch"})`, case-insensitive):
        let tool_msg_2: Value = serde_json::from_str(
            reqs[2]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "tool" && m["tool_call_id"] == "call_w2")
                .unwrap()["content"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        let cards_2 = tool_msg_2["cards"].as_array().unwrap();
        assert_eq!(cards_2.len(), 1);
        assert_eq!(cards_2[0]["name"], "Nightwatch军令");
    }

    // Run 2: Standard tier with 0 omitted cards, 1 truncated card -> `read_world` MUST still be offered!
    store
        .lock()
        .unwrap()
        .execute(
            "UPDATE states SET state_json=? WHERE node_id=?",
            params![state_truncated_only.to_string(), &head1],
        )
        .unwrap();
    let plan2 = RunPlan {
        id: "r-std-trunc".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: head1.clone(),
        base_id: Some(head1.clone()),
        kind: "turn".into(),
        model: mock_model_cfg("std-m"),
        messages: built_truncated["messages"].as_array().unwrap().clone(),
        extract_messages: vec![],
        state: state_truncated_only,
        settings: json!({"choiceCount": 0, "depth": "standard"}),
        options: json!({"mode": "do", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "do", "text": "前往太液池寻找竹叶青机关"}),
        meta: json!({
            "depth": "standard",
            "pinnedCards": built_truncated["pinnedCards"],
            "cardsUsed": built_truncated["cardsUsed"],
            "contextReport": built_truncated["contextReport"]
        }),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(plan2).unwrap();
    let snap2 = wait_settled(&engine, &store, "r-std-trunc", "w").await;
    assert_eq!(snap2.status, "committed", "{:?}", snap2.error);
    let head2 = snap2.result.as_ref().unwrap()["nodeId"].as_str().unwrap().to_owned();
    {
        let reqs = model.requests.lock().unwrap();
        assert_eq!(
            offered_tool_names(&reqs[3]),
            vec!["read_world"],
            "truncated card must keep read_world enabled in Standard tier"
        );
    }

    // Run 3: Deep tier with > 6,000 chars of cards -> `hasMore: true`, capped <= ~6,000 chars, and includes `read_characters` hint!
    let mut state_many_cards = base_world_state();
    let mut big_cards = vec![json!({"id": "c-era", "kind": "时代", "name": "盛唐天宝", "keys": [], "content": "长安繁华。"})];
    for idx in 1..=5 {
        big_cards.push(json!({
            "id": format!("c-big-{idx}"),
            "kind": "设定",
            "name": format!("卷宗第{idx}册"),
            "keys": [],
            "content": "甲乙丙丁戊己庚辛壬癸".repeat(180) // 1,800 chars each; 5 * 1,800 = 9,000 chars
        }));
    }
    state_many_cards["cards"] = Value::Array(big_cards);
    store
        .lock()
        .unwrap()
        .execute(
            "UPDATE states SET state_json=? WHERE node_id=?",
            params![state_many_cards.to_string(), &head2],
        )
        .unwrap();
    let plan3 = RunPlan {
        id: "r-deep-cap".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: head2.clone(),
        base_id: Some(head2),
        kind: "turn".into(),
        model: mock_model_cfg("deep-m"),
        messages: vec![json!({"role": "user", "content": "翻阅卷宗"})],
        extract_messages: vec![],
        state: state_many_cards,
        settings: json!({"choiceCount": 0, "depth": "deep"}),
        options: json!({"mode": "do", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "do", "text": "翻阅卷宗"}),
        meta: json!({"depth": "deep", "cardsUsed": []}),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(plan3).unwrap();
    let snap3 = wait_settled(&engine, &store, "r-deep-cap", "w").await;
    assert_eq!(snap3.status, "committed", "{:?}", snap3.error);
    {
        let reqs = model.requests.lock().unwrap();
        let tool_msg_3: Value = serde_json::from_str(
            reqs[5]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "tool" && m["tool_call_id"] == "call_w3")
                .unwrap()["content"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        let returned_cards = tool_msg_3["cards"].as_array().unwrap();
        assert_eq!(returned_cards.len(), 3, "3 * ~1820 chars fits under 6000; 4th triggers cap");
        let total_card_chars: usize = returned_cards
            .iter()
            .map(|c| c["content"].as_str().unwrap().chars().count())
            .sum();
        assert!(total_card_chars <= 6000, "got {total_card_chars}");
        assert_eq!(tool_msg_3["hasMore"], true);
        assert_eq!(
            tool_msg_3["hint"],
            "人物详情用 read_characters({names}) 按名查。"
        );
    }
}

#[tokio::test]
async fn p1_3_dropped_turns_strips_read_history_at_turn_12_plus_and_retains_under_tight_budget() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    story_core::migration::migrate(&mut db, None).unwrap();
    let store = Store(Arc::new(Mutex::new(db)));
    store.initialize().unwrap();
    let state = base_world_state();

    // Populate 13 story nodes (opening + 12 turns > 8) in SQLite so legacy node-count fallback would have been `true`.
    let mut history_13 = Vec::new();
    {
        let lock = store.lock().unwrap();
        lock.execute(
            "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('w','长局','tang','l','{\"choiceCount\":0}','t','t','t')",
            [],
        ).unwrap();
        let mut prev: Option<String> = None;
        for seq in 0..13 {
            let nid = format!("n{seq}");
            let kind = if seq == 0 { "opening" } else { "turn" };
            let prose = format!("第{seq}段简短剧情：李安在西市巡看货摊。");
            lock.execute(
                "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,created_at) VALUES(?1,'w',?2,?3,?4,?5,'t')",
                params![&nid, prev.as_deref(), seq, kind, &prose],
            ).unwrap();
            lock.execute(
                "INSERT INTO states(node_id,state_json) VALUES(?1,?2)",
                params![&nid, state.to_string()],
            ).unwrap();
            history_13.push(json!({"id": nid, "kind": kind, "actionText": "巡看", "narrative": prose}));
            prev = Some(nid);
        }
        lock.execute(
            "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES('l','w','主线','n12','line','t')",
            [],
        ).unwrap();
    }

    // Case A: Turn 12+ (`offset == 0`, 13 nodes), generous budget (36,000 chars) -> all 13 fit -> `droppedTurns == 0`.
    let built_all_fit = writing_context::build(&base_context_input(
        state.clone(),
        Value::Array(history_13.clone()),
        36_000,
    ))
    .unwrap();
    assert_eq!(built_all_fit["contextReport"]["droppedTurns"], 0);

    // Case B: Within first 8 turns (`offset == 0`, 5 nodes), tight budget -> oldest evicted -> `droppedTurns > 0`.
    let tight_5: Vec<Value> = (0..5)
        .map(|i| {
            json!({
                "id": format!("t{i}"),
                "kind": if i == 0 { "opening" } else { "turn" },
                "actionText": "行动",
                "narrative": "长安西市风雪交加。".repeat(120)
            })
        })
        .collect();
    let built_tight_5 =
        writing_context::build(&base_context_input(state.clone(), Value::Array(tight_5), 3200))
            .unwrap();
    assert!(
        built_tight_5["contextReport"]["droppedTurns"].as_u64().unwrap() > 0,
        "expected droppedTurns > 0 under tight budget within 5 turns, got {}",
        built_tight_5["contextReport"]
    );

    // Case C: Single huge turn (`fit_count == 0`, fallback truncated turn) -> `untruncated_kept == 0` -> `droppedTurns == 1`.
    let single_huge = json!([
        {"id": "h0", "kind": "opening", "actionText": "", "narrative": "长篇开场。".repeat(1200)}
    ]);
    let built_single_trunc =
        writing_context::build(&base_context_input(state.clone(), single_huge, 2400)).unwrap();
    assert_eq!(built_single_trunc["contextReport"]["droppedTurns"], 1);

    // Case D: `historyOffset > 0` even when passed slice fits -> `droppedTurns == offset`.
    let mut offset_input = base_context_input(state.clone(), json!([history_13[0].clone()]), 24_000);
    offset_input["historyOffset"] = 7.into();
    let built_offset = writing_context::build(&offset_input).unwrap();
    assert_eq!(built_offset["contextReport"]["droppedTurns"], 7);

    // Verify Engine Standard-tier `read_history` gating for Case A (stripped at Turn 12+!) vs Case B (retained!).
    let model = ScriptedModel::new(vec![
        prose_completion("第十三段：风平浪静。"),
        prose_completion("第十四段：回想旧事。"),
    ]);
    let engine = Arc::new(Engine::new(
        store.clone(),
        model.clone(),
        Arc::new(|_| Box::new(())),
        Arc::new(|_| {}),
    ));

    let plan_all_fit = RunPlan {
        id: "r-turn13-fit".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: "n12".into(),
        base_id: Some("n12".into()),
        kind: "turn".into(),
        model: mock_model_cfg("std-m"),
        messages: built_all_fit["messages"].as_array().unwrap().clone(),
        extract_messages: vec![],
        state: state.clone(),
        settings: json!({"choiceCount": 0, "depth": "standard"}),
        options: json!({"mode": "do", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "do", "text": "巡看"}),
        meta: json!({
            "depth": "standard",
            "contextReport": built_all_fit["contextReport"]
        }),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(plan_all_fit).unwrap();
    let snap_a = wait_settled(&engine, &store, "r-turn13-fit", "w").await;
    assert_eq!(snap_a.status, "committed", "{:?}", snap_a.error);
    let head_a = snap_a.result.as_ref().unwrap()["nodeId"].as_str().unwrap().to_owned();

    let plan_tight = RunPlan {
        id: "r-tight-hist".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: head_a.clone(),
        base_id: Some(head_a),
        kind: "turn".into(),
        model: mock_model_cfg("std-m"),
        messages: built_tight_5["messages"].as_array().unwrap().clone(),
        extract_messages: vec![],
        state,
        settings: json!({"choiceCount": 0, "depth": "standard"}),
        options: json!({"mode": "do", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "do", "text": "行动"}),
        meta: json!({
            "depth": "standard",
            "contextReport": built_tight_5["contextReport"]
        }),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(plan_tight).unwrap();
    let snap_b = wait_settled(&engine, &store, "r-tight-hist", "w").await;
    assert_eq!(snap_b.status, "committed", "{:?}", snap_b.error);

    let reqs = model.requests.lock().unwrap();
    assert!(
        offered_tool_names(&reqs[0]).is_empty(),
        "Turn 12+ with droppedTurns == 0 must strip read_history: {:?}",
        offered_tool_names(&reqs[0])
    );
    assert_eq!(
        offered_tool_names(&reqs[1]),
        vec!["read_history"],
        "droppedTurns > 0 must retain read_history"
    );
}

#[tokio::test]
async fn p1_5_and_p2_1_autoplay_result_line_id_per_step_meta_sync_and_empty_notes_clear() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    story_core::migration::migrate(&mut db, None).unwrap();
    let store = Store(Arc::new(Mutex::new(db)));
    store.initialize().unwrap();

    let mut state = base_world_state();
    state["cards"] = json!([
        {"id": "c-era", "kind": "时代", "name": "盛唐天宝", "keys": [], "content": "长安繁华。"},
        {"id": "c-pin", "kind": "设定", "name": "长安夜禁", "keys": [], "content": "五更开坊。", "pinned": true},
        {"id": "c-step1", "kind": "势力", "name": "玄甲卫", "keys": [], "content": "驻守玄武门的精锐。"},
        {"id": "c-step2", "kind": "物品", "name": "青鸾玉佩", "keys": [], "content": "刻有青鸾纹的古玉。"}
    ]);
    {
        let lock = store.lock().unwrap();
        lock.execute(
            "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('w','连播局','tang','branch-west','{\"pilot\":\"ai\",\"choiceCount\":0,\"difficulty\":\"标准\",\"depth\":\"fast\"}','t','t','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO nodes(id,world_id,seq,kind,narrative,created_at) VALUES('h','w',0,'opening','开场：玄甲卫在坊门巡查。','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO states(node_id,state_json) VALUES('h',?)",
            [state.to_string()],
        ).unwrap();
        lock.execute(
            "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES('branch-west','w','西市支线','h','line','t')",
            [],
        ).unwrap();
    }

    // Step 1 mentions "青鸾玉佩" so Step 2 matches a different card than Step 1!
    let model = ScriptedModel::new(vec![
        prose_completion("第一段：你在巷口拾到一枚青鸾玉佩，玄甲卫已经远去。"),
        prose_completion("第二段：你收好青鸾玉佩回店歇息。"),
    ]);
    let engine = Arc::new(Engine::new(
        store.clone(),
        model.clone(),
        Arc::new(|_| Box::new(())),
        Arc::new(|_| {}),
    ));

    let plan = RunPlan {
        id: "ap-meta".into(),
        world_id: "w".into(),
        line_id: "branch-west".into(),
        head_id: "h".into(),
        base_id: Some("h".into()),
        kind: "autoplay".into(),
        model: mock_model_cfg("ap-m"),
        messages: vec![json!({"role": "system", "content": "旁观规则"})],
        extract_messages: vec![json!({"role": "system", "content": "提取记录"})],
        state,
        settings: json!({"pilot": "ai", "choiceCount": 0, "difficulty": "标准", "depth": "fast"}),
        options: json!({"mode": "continue", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "continue", "text": ""}),
        meta: json!({
            "autoplayCount": 2,
            "autoplayPauseMs": 0,
            "budgetChars": 24000,
            "depth": "fast",
            "pinnedCards": ["旧常驻卡"],
            "cardsUsed": ["旧匹配卡"],
            "notesUsed": ["已删除的旧札记"],
            "contextReport": {"cardsUsed": ["旧匹配卡"], "notesUsed": ["已删除的旧札记"]},
            "writingContext": {
                "template": {"rules": "旁观规则", "era": "盛唐", "spec": "输出<record>", "notes": "", "action": ""},
                "pins": [],
                "canonNotes": [
                    {"title": "已删除的旧札记", "kind": "plot", "content": "这段旧札记早已被清空不应再出现", "source": "story"}
                ]
            }
        }),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };

    engine.start(plan).unwrap();
    let settled = wait_settled(&engine, &store, "ap-meta", "w").await;
    assert_eq!(settled.status, "committed", "{:?}", settled.error);

    // P1-5: `finish_autoplay` result includes `lineId` alongside `headId`, `nodeId`, and `steps`.
    let result = settled.result.as_ref().unwrap();
    assert_eq!(result["steps"], 2);
    assert_eq!(result["lineId"], "branch-west");
    assert!(result["headId"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(result["headId"], result["nodeId"]);

    // P2-1 (part 1): empty `Ok(notes)` cleared stale `saved["canonNotes"]` in step requests.
    {
        let reqs = model.requests.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        for (idx, req) in reqs.iter().enumerate() {
            assert!(
                !req.to_string().contains("这段旧札记早已被清空不应再出现"),
                "step {idx} leaked stale saved canonNotes despite empty Ok(notes)"
            );
        }
    }

    // P2-1 (part 2): committed turn nodes persist per-step `contextReport`, `pinnedCards`, `cardsUsed`, `notesUsed`.
    let lock = store.lock().unwrap();
    let mut stmt = lock
        .prepare("SELECT seq, meta_json FROM nodes WHERE world_id='w' AND kind='turn' ORDER BY seq ASC")
        .unwrap();
    let turn_metas: Vec<(i64, Value)> = stmt
        .query_map([], |r| {
            let seq: i64 = r.get(0)?;
            let raw: String = r.get(1)?;
            Ok((seq, serde_json::from_str(&raw).unwrap()))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(turn_metas.len(), 2);

    // Step 1 saw "玄甲卫" (from opening), NOT "旧匹配卡" or "青鸾玉佩"; `notesUsed` is `[]`!
    let meta1 = &turn_metas[0].1;
    assert_eq!(meta1["pinnedCards"], json!(["长安夜禁"]));
    assert_eq!(meta1["cardsUsed"], json!(["长安夜禁", "玄甲卫"]));
    assert_eq!(meta1["notesUsed"], json!([]));
    assert_eq!(meta1["contextReport"]["cardsUsed"], json!(["长安夜禁", "玄甲卫"]));

    // Step 2 also saw "青鸾玉佩" (introduced in Step 1's narrative)!
    let meta2 = &turn_metas[1].1;
    assert_eq!(meta2["pinnedCards"], json!(["长安夜禁"]));
    let cards_step2: Vec<&str> = meta2["cardsUsed"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(cards_step2.contains(&"青鸾玉佩"), "step 2 node meta must reflect step 2 cardsUsed: {meta2}");
    assert!(!cards_step2.contains(&"旧匹配卡"));
    assert_eq!(meta2["notesUsed"], json!([]));
}

#[tokio::test]
async fn p2_2_trailing_story_note_outlines_in_read_canon_notes_dynamic_notes_and_writing_context() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    story_core::migration::migrate(&mut db, None).unwrap();
    let store = Store(Arc::new(Mutex::new(db)));
    store.initialize().unwrap();

    let state = base_world_state();
    let merged_ch1 = format!(
        "第一回总纲：主角初抵长安西市，在邸店落脚。\n{}",
        "早年铺垫纪事：西市胡商云集，驼铃声昼夜不绝。".repeat(25)
    );
    let ch2_outline_text = "第2回《胡商风波》：主角替波斯胡商辨识假珠，获赠五十文赏钱与琉璃盏。";
    {
        let lock = store.lock().unwrap();
        lock.execute(
            "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('w','H5札记局','tang','l','{\"pilot\":\"ai\",\"choiceCount\":0,\"depth\":\"fast\"}','t','t','t')",
            [],
        ).unwrap();
        for (id, parent, seq, kind, prose) in [
            ("n0", None, 0, "opening", "初到长安。"),
            ("n1", Some("n0"), 1, "turn", "第一章上段。"),
            ("n2", Some("n1"), 2, "turn", "第一章下段。"),
            ("n3", Some("n2"), 3, "turn", "第二章上段。"),
            ("n4", Some("n3"), 4, "turn", "第二章下段。"),
            ("off4", Some("n2"), 5, "turn", "另一条分支。"),
        ] {
            lock.execute(
                "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,created_at) VALUES(?1,'w',?2,?3,?4,?5,'t')",
                params![id, parent, seq, kind, prose],
            ).unwrap();
            lock.execute(
                "INSERT INTO states(node_id,state_json) VALUES(?1,?2)",
                params![id, state.to_string()],
            ).unwrap();
        }
        lock.execute(
            "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES('l','w','主线','n4','line','t')",
            [],
        ).unwrap();

        // Story plot note merged through `to: 2` (`n2`), with Chapter 2 (`from: 3, to: 4`) sitting in `progress.outlines` (plus a duplicate entry).
        let progress = json!({
            "outlines": [
                {"batch": 0, "from": 0, "to": 2, "text": "第1回《西市投宿》：落脚邸店。", "toNode": "n2"},
                {"batch": 1, "from": 3, "to": 4, "text": ch2_outline_text, "toNode": "n4"},
                {"batch": 2, "from": 3, "to": 4, "text": ch2_outline_text, "toNode": "n4"}
            ]
        });
        lock.execute(
            "INSERT INTO story_notes(id,world_id,kind,title,scope_json,content,progress_json,active,status,created_at,updated_at) VALUES('sn-h5','w','plot','本局主线',?1,?2,?3,1,'done','t','t')",
            params![
                json!({"from": 0, "to": 2, "toNode": "n2"}).to_string(),
                &merged_ch1,
                progress.to_string(),
            ],
        ).unwrap();
    }

    let plan_probe = RunPlan {
        id: "probe".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: "n4".into(),
        base_id: Some("n4".into()),
        kind: "turn".into(),
        model: mock_model_cfg("m"),
        messages: vec![],
        extract_messages: vec![],
        state: state.clone(),
        settings: json!({}),
        options: json!({}),
        action: json!({}),
        meta: json!({"budgetChars": 24000}),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };

    // 1. `read_canon_notes` (both queried by Chapter 2 keyword AND empty query) returns trailing `outlines` + appended `content`!
    {
        let lock = store.lock().unwrap();
        let queried = runtime_sources::read_notes(&lock, &plan_probe, "琉璃盏").unwrap();
        let notes = queried["notes"].as_array().unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0]["outlines"].as_array().unwrap().len(), 1, "duplicate outline deduplicated");
        assert_eq!(notes[0]["outlines"][0]["text"], ch2_outline_text);
        assert!(notes[0]["content"].as_str().unwrap().contains(ch2_outline_text));
        let prio = notes[0]["priorityOrder"].as_array().unwrap();
        let lines: Vec<&str> = notes[0]["content"]
            .as_str()
            .unwrap()
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        assert_eq!(
            lines[prio[0].as_u64().unwrap() as usize],
            ch2_outline_text,
            "trailing unmerged outline must get highest priorityOrder"
        );

        let listed = runtime_sources::read_notes(&lock, &plan_probe, "").unwrap();
        let listed_note = &listed["notes"][0];
        assert_eq!(listed_note["outlines"].as_array().unwrap().len(), 1);
        assert!(listed_note["content"].as_str().unwrap().contains(ch2_outline_text));
    }

    // 2. Direct `writing_context::build` with `kind == "story"` note and tight budget keeps trailing on-route outline and drops off-route outline.
    let mut direct_input = base_context_input(
        state.clone(),
        json!([
            {"id": "n0", "kind": "opening", "actionText": "", "narrative": "初到长安。"},
            {"id": "n2", "kind": "turn", "actionText": "", "narrative": "第一章下段。"},
            {"id": "n4", "kind": "turn", "actionText": "", "narrative": "第二章下段。"}
        ]),
        3400, // Tight budget forces note clipping via `clip_note_block` + `priorityOrder`
    );
    direct_input["canonNotes"] = json!([
        {
            "title": "本局主线",
            "kind": "story",
            "source": "story",
            "scope": {"from": 0, "to": 2, "toNode": "n2"},
            "content": merged_ch1,
            "priorityOrder": [0, 1],
            "progress": {
                "outlines": [
                    {"batch": 1, "from": 3, "to": 4, "text": ch2_outline_text, "toNode": "n4"},
                    {"batch": 2, "from": 3, "to": 4, "text": "支线伪造章节：误入终南山。", "toNode": "off4"}
                ]
            }
        }
    ]);
    let direct_built = writing_context::build(&direct_input).unwrap();
    let sys_prompt = direct_built["messages"][0]["content"].as_str().unwrap();
    assert!(
        sys_prompt.contains("辨识假珠，获赠五十文赏钱与琉璃盏"),
        "tight writing_context::build must keep trailing on-route outline: {sys_prompt}"
    );
    assert!(
        !sys_prompt.contains("误入终南山"),
        "off-route trailing outline must be excluded: {sys_prompt}"
    );

    // 3. Autoplay `dynamic_canon_notes` also injects the unmerged Chapter 2 outline into the system prompt!
    let model = ScriptedModel::new(vec![prose_completion("第三章开篇：把玩琉璃盏。")]);
    let engine = Arc::new(Engine::new(
        store.clone(),
        model.clone(),
        Arc::new(|_| Box::new(())),
        Arc::new(|_| {}),
    ));
    let ap_plan = RunPlan {
        id: "ap-h5".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: "n4".into(),
        base_id: Some("n4".into()),
        kind: "autoplay".into(),
        model: mock_model_cfg("ap-m"),
        messages: vec![json!({"role": "system", "content": "旁观规则"})],
        extract_messages: vec![json!({"role": "system", "content": "提取记录"})],
        state,
        settings: json!({"pilot": "ai", "choiceCount": 0, "difficulty": "标准", "depth": "fast"}),
        options: json!({"mode": "continue", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "continue", "text": ""}),
        meta: json!({"autoplayCount": 1, "autoplayPauseMs": 0, "budgetChars": 24000, "depth": "fast"}),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(ap_plan).unwrap();
    let ap_snap = wait_settled(&engine, &store, "ap-h5", "w").await;
    assert_eq!(ap_snap.status, "committed", "{:?}", ap_snap.error);
    let req0 = &model.requests.lock().unwrap()[0];
    assert!(
        req0["messages"]
            .to_string()
            .contains("辨识假珠，获赠五十文赏钱与琉璃盏"),
        "autoplay system prompt must include trailing H5 outline"
    );
}

#[tokio::test]
async fn p2_3_cached_tokens_persisted_and_clamped_in_companion_and_pi_usage_writers() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    story_core::migration::migrate(&mut db, None).unwrap();
    let store = Store(Arc::new(Mutex::new(db)));
    store.initialize().unwrap();
    {
        let lock = store.lock().unwrap();
        lock.execute(
            "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('w','用量局','tang','l','{}','t','t','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO nodes(id,world_id,seq,kind,narrative,created_at) VALUES('n0','w',0,'opening','开场','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO states(node_id,state_json) VALUES('n0',?)",
            [base_world_state().to_string()],
        ).unwrap();
        lock.execute(
            "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES('l','w','主线','n0','line','t')",
            [],
        ).unwrap();
    }

    // 1. CompanionRuntime (`companion:chat` + `companion:compact`):
    let comp_model = ScriptedModel::new(vec![
        // Chat turn 1: OpenAI-style `prompt_tokens_details.cached_tokens` = 320 (prompt = 500)
        Completion {
            text: "第一轮伴聊回复：我们可以设计西市胡商支线。".into(),
            usage: Some(json!({
                "prompt_tokens": 500,
                "completion_tokens": 60,
                "prompt_tokens_details": {"cached_tokens": 320}
            })),
            first_token_ms: Some(10),
            total_ms: 40,
            finish_reason: Some("stop".into()),
            ..Default::default()
        },
        // Chat turn 2: Anthropic/relay-style `cache_read_input_tokens` = 450 (prompt = 600)
        Completion {
            text: "第二轮伴聊回复：胡商手握波斯琉璃盏。".into(),
            usage: Some(json!({
                "prompt_tokens": 600,
                "completion_tokens": 55,
                "cache_read_input_tokens": 450
            })),
            first_token_ms: Some(12),
            total_ms: 45,
            finish_reason: Some("stop".into()),
            ..Default::default()
        },
        // Compact call: oversized `cachedTokens: 9999` vs `prompt_tokens: 400` -> must clamp to `400`!
        Completion {
            text: "会话摘要：确定了西市波斯胡商与琉璃盏支线。".into(),
            usage: Some(json!({
                "prompt_tokens": 400,
                "completion_tokens": 50,
                "cachedTokens": 9999
            })),
            first_token_ms: Some(8),
            total_ms: 30,
            finish_reason: Some("stop".into()),
            ..Default::default()
        },
    ]);
    let companion = Arc::new(CompanionRuntime::new(store.clone(), comp_model));
    let created = companion
        .dispatch(json!({"op": "session_create", "boundWorldId": "w", "title": "构思伴聊"}))
        .await
        .unwrap();
    let sid = created["session"]["id"]
        .as_str()
        .or_else(|| created["id"].as_str())
        .unwrap()
        .to_owned();
    let cfg = json!({
        "slot": "main",
        "url": "https://api.example.invalid/v1/chat/completions",
        "model": "comp-main",
        "auxModel": "comp-aux",
        "includeUsage": true
    });

    for prompt in ["帮我构思胡商支线", "再细化琉璃盏线索"] {
        let sent = companion
            .dispatch(json!({
                "op": "send",
                "sessionId": sid,
                "text": prompt,
                "gear": "chat",
                "model": cfg
            }))
            .await
            .unwrap();
        let run_id = sent["runId"].as_str().unwrap().to_owned();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let snap = companion
                    .dispatch(json!({"op": "snapshot", "runId": run_id}))
                    .await
                    .unwrap();
                if snap["done"] == true {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    // Compact with `keepRecent: 2` (4 done messages -> summarizes first 2, keeps last 2)
    companion
        .dispatch(json!({
            "op": "compact",
            "sessionId": sid,
            "keepRecent": 2,
            "model": cfg
        }))
        .await
        .unwrap();

    // 2. Pi `StoryToolGateway` (`pi_budget::mirror_usage` -> `purpose = 'agent'`):
    let gateway = StoryToolGateway::new(store.clone());
    gateway
        .create_session(&NewSession {
            id: "pi-sess".into(),
            world_id: "w".into(),
            line_id: "l".into(),
            title: "助手".into(),
            session_file: None,
        })
        .unwrap();
    gateway
        .start_task(
            "pi-sess",
            "pi-task-1",
            "核查资料",
            "preview",
            true,
            json!({"model": "pi-m"}),
            json!({}),
        )
        .unwrap();
    let permit = gateway.permit("pi-task-1").unwrap();
    let pi_model = json!({"id": "pi-m", "protocol": "chat-completions"});

    gateway
        .reserve_model_request(&permit, "req-cache-read", "main", &pi_model)
        .unwrap();
    gateway
        .finish_model_request(
            &permit,
            "req-cache-read",
            &json!({"input": 120, "cacheRead": 30, "cacheWrite": 10, "output": 45}),
            "success",
        )
        .unwrap();

    gateway
        .reserve_model_request(&permit, "req-clamp", "main", &pi_model)
        .unwrap();
    gateway
        .finish_model_request(
            &permit,
            "req-clamp",
            &json!({"input": 100, "output": 20, "cachedTokens": 500}),
            "success",
        )
        .unwrap();

    gateway
        .reserve_model_request(&permit, "req-none", "main", &pi_model)
        .unwrap();
    gateway
        .finish_model_request(
            &permit,
            "req-none",
            &json!({"input": 80, "output": 15}),
            "success",
        )
        .unwrap();

    let lock = store.lock().unwrap();
    let mut stmt = lock
        .prepare("SELECT purpose, prompt_tokens, cached_tokens FROM usage ORDER BY at ASC, id ASC")
        .unwrap();
    let rows: Vec<(String, Option<i64>, Option<i64>)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();

    let chat_rows: Vec<_> = rows.iter().filter(|(p, _, _)| p == "companion:chat").collect();
    assert_eq!(chat_rows.len(), 2);
    assert_eq!(chat_rows[0].1, Some(500));
    assert_eq!(chat_rows[0].2, Some(320));
    assert_eq!(chat_rows[1].1, Some(600));
    assert_eq!(chat_rows[1].2, Some(450));

    let compact_row = rows.iter().find(|(p, _, _)| p == "companion:compact").unwrap();
    assert_eq!(compact_row.1, Some(400));
    assert_eq!(compact_row.2, Some(400), "oversized cachedTokens clamped to prompt_tokens");

    let pi_cr: (Option<i64>, Option<i64>) = lock
        .query_row(
            "SELECT prompt_tokens, cached_tokens FROM usage WHERE id='pi:pi-task-1:req-cache-read'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(pi_cr, (Some(160), Some(30)));

    let pi_clamped: (Option<i64>, Option<i64>) = lock
        .query_row(
            "SELECT prompt_tokens, cached_tokens FROM usage WHERE id='pi:pi-task-1:req-clamp'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(pi_clamped, (Some(100), Some(100)));

    let pi_none: (Option<i64>, Option<i64>) = lock
        .query_row(
            "SELECT prompt_tokens, cached_tokens FROM usage WHERE id='pi:pi-task-1:req-none'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(pi_none, (Some(80), None));
}

#[tokio::test]
async fn p3_1_prefer_reference_binding_and_retire_legacy_through_label() {
    // 1. `writing_context::build`: prefers `reference.binding` over `state.source` and never prints `截至第N节`.
    let mut state = base_world_state();
    state["source"] = json!({
        "bookId": "b1",
        "position": 1,
        "through": 4,
        "instructions": "旧状态里的原著说明",
        "fanfic": false
    });
    let history = json!([
        {"id": "n0", "kind": "opening", "actionText": "", "narrative": "开场剧情。"}
    ]);

    // (a) Even with legacy `state.source.through = 4` and no `reference.binding`, `截至第` is retired:
    let mut legacy_input = base_context_input(state.clone(), history.clone(), 14_000);
    legacy_input["reference"] = json!({"bookId": "b1", "passages": []});
    let legacy_built = writing_context::build(&legacy_input).unwrap();
    let legacy_user = legacy_built["messages"].as_array().unwrap().last().unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(legacy_user.contains("参考范围：全书"), "{legacy_user}");
    assert!(!legacy_user.contains("截至第"), "legacy through label must not be printed: {legacy_user}");

    // (b) When `reference.binding` is provided, its `position`, `instructions`, and `fanfic/plot` win over `state.source`:
    let mut bound_input = base_context_input(state.clone(), history, 14_000);
    bound_input["reference"] = json!({
        "bookId": "b1",
        "positionTitle": "风雪夜归人",
        "binding": {
            "bookId": "b1",
            "position": 7,
            "through": null,
            "instructions": "最新原著绑定说明：尊重主角分支",
            "fanfic": true,
            "plot": "canon"
        },
        "passages": []
    });
    let bound_built = writing_context::build(&bound_input).unwrap();
    let bound_user = bound_built["messages"].as_array().unwrap().last().unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(bound_user.contains("参考范围：全书"), "{bound_user}");
    assert!(!bound_user.contains("截至第"), "{bound_user}");
    assert!(bound_user.contains("第8节（风雪夜归人）"), "{bound_user}");
    assert!(bound_user.contains("最新原著绑定说明：尊重主角分支"), "{bound_user}");
    assert!(bound_user.contains("尽量沿原剧情"), "{bound_user}");
    assert!(!bound_user.contains("旧状态里的原著说明"), "{bound_user}");

    // 2. Native `autoplay` populates `reference.binding` with `plan.reading_source()` (`through: null`):
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    story_core::migration::migrate(&mut db, None).unwrap();
    let store = Store(Arc::new(Mutex::new(db)));
    store.initialize().unwrap();
    {
        let lock = store.lock().unwrap();
        lock.execute(
            "INSERT INTO source_books VALUES('b1','测试原著','txt','t','{}')",
            [],
        ).unwrap();
        for sec in 0..6 {
            lock.execute(
                "INSERT INTO source_sections VALUES('b1',?1,?2,NULL)",
                params![sec, format!("第{}回", sec + 1)],
            ).unwrap();
            let text = if sec == 5 {
                "第六回原文：寒江孤舟之上，白衣剑客递来玄铁令牌。"
            } else {
                "前文寻常叙事。"
            };
            lock.execute(
                "INSERT INTO source_chunks VALUES('b1',?1,?1,?2)",
                params![sec, text],
            ).unwrap();
        }
        lock.execute_batch(
            "INSERT INTO source_terms VALUES('b1','寒江','[5]'),('b1','孤舟','[5]'),('b1','白衣','[5]'),('b1','剑客','[5]');",
        ).unwrap();
        lock.execute(
            "INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('w','原著连播','tang','l','{\"pilot\":\"ai\",\"choiceCount\":0,\"depth\":\"fast\"}','t','t','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO nodes(id,world_id,seq,kind,narrative,created_at) VALUES('h','w',0,'opening','寒江孤舟旁，白衣剑客现身。','t')",
            [],
        ).unwrap();
        lock.execute(
            "INSERT INTO states(node_id,state_json) VALUES('h',?)",
            [state.to_string()],
        ).unwrap();
        lock.execute(
            "INSERT INTO lines(id,world_id,name,node_id,kind,created_at) VALUES('l','w','主线','h','line','t')",
            [],
        ).unwrap();
    }

    let model = ScriptedModel::new(vec![prose_completion("你接过玄铁令牌。")]);
    let engine = Arc::new(Engine::new(
        store.clone(),
        model.clone(),
        Arc::new(|_| Box::new(())),
        Arc::new(|_| {}),
    ));
    let ap_plan = RunPlan {
        id: "ap-ref-bind".into(),
        world_id: "w".into(),
        line_id: "l".into(),
        head_id: "h".into(),
        base_id: Some("h".into()),
        kind: "autoplay".into(),
        model: mock_model_cfg("ap-m"),
        messages: vec![json!({"role": "system", "content": "旁观规则"})],
        extract_messages: vec![json!({"role": "system", "content": "提取记录"})],
        state,
        settings: json!({"pilot": "ai", "choiceCount": 0, "difficulty": "标准", "depth": "fast"}),
        options: json!({"mode": "continue", "difficulty": "标准", "currency": {"units": [{"name": "文", "value": 1}]}, "clock": {"mode": "free", "clockStyle": "elapsed", "hour": 8}}),
        action: json!({"mode": "continue", "text": ""}),
        meta: json!({"autoplayCount": 1, "autoplayPauseMs": 0, "budgetChars": 24000, "depth": "fast"}),
        reference: None,
        original: String::new(),
        carried_edits: vec![],
        trailing_ids: vec![],
        new_world: None,
        fallback_model: None,
    };
    engine.start(ap_plan).unwrap();
    let snap = wait_settled(&engine, &store, "ap-ref-bind", "w").await;
    assert_eq!(snap.status, "committed", "{:?}", snap.error);
    let node_id = snap.result.as_ref().unwrap()["nodeId"].as_str().unwrap();

    let req0_str = model.requests.lock().unwrap()[0].to_string();
    assert!(req0_str.contains("参考范围：全书"), "{req0_str}");
    assert!(!req0_str.contains("截至第"), "{req0_str}");
    assert!(req0_str.contains("白衣剑客递来玄铁令牌"), "unlocked reading_source reached section 5: {req0_str}");

    let saved_meta_raw: String = store
        .lock()
        .unwrap()
        .query_row("SELECT meta_json FROM nodes WHERE id=?1", [node_id], |r| r.get(0))
        .unwrap();
    let saved_meta: Value = serde_json::from_str(&saved_meta_raw).unwrap();
    assert!(
        saved_meta["reference"]["binding"]["through"].is_null(),
        "saved node reference.binding must carry reading_source() with through=null: {saved_meta}"
    );
}
