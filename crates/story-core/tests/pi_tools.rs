//! Pi local capabilities exercised through the real SQLite gateway. No HTTP,
//! model, native service, personal save or legacy Agent loop is involved.
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use story_core::{
    pi_gateway::{StoryToolGateway, TaskPermit},
    pi_store::{NewSession, PiCallRequest},
    Store,
};

struct Task {
    id: String,
    version: String,
    permit: TaskPermit,
}
struct Fixture {
    store: Store,
    gateway: StoryToolGateway,
}
impl Fixture {
    fn new(source: Value) -> Self {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        story_core::migration::migrate(&mut db, None).unwrap();
        db.execute("INSERT INTO worlds(id,title,era_id,current_line_id,settings_json,created_at,updated_at,played_at) VALUES('world','隔离测试','free','line',?,'test','test','test')",[json!({"premise":"原设定","autoUpkeep":false,"chapterEvery":0}).to_string()]).unwrap();
        db.execute_batch("INSERT INTO nodes(id,world_id,seq,kind,narrative,action_text,director_note,created_at) VALUES('opening','world',0,'opening','AI曾经写下的正文，不是玩家主动分支','玩家明确保留原作人物身份','允许改变这场事件的结果','test'); INSERT INTO lines(id,world_id,name,node_id,created_at) VALUES('line','world','主线','opening','test')").unwrap();
        let state = json!({"version":2,"time":{"start":"第一天","elapsedMinutes":0,"startHour":8},"placeId":null,"protagonist":{"name":"旅人","aliases":[],"age":20,"gender":"男","identity":"行旅","origin":"现代","cheat":"","stats":{"money":10,"debt":0,"health":100,"energy":100,"fame":0},"statuses":[],"items":[]},"people":[],"places":[],"cards":[],"goals":[],"facts":[],"era":{"packId":null,"mode":"free","clockStyle":"elapsed"},"deviations":[],"source":source});
        db.execute(
            "INSERT INTO states(node_id,state_json) VALUES('opening',?)",
            [state.to_string()],
        )
        .unwrap();
        let store = Store(Arc::new(Mutex::new(db)));
        let gateway = StoryToolGateway::new(store.clone());
        gateway
            .create_session(&NewSession {
                id: "session".into(),
                world_id: "world".into(),
                line_id: "line".into(),
                title: "本地能力隔离对话".into(),
                session_file: None,
            })
            .unwrap();
        Self { store, gateway }
    }
    fn start(&self, id: &str, metadata: Value, read_only: bool) -> Task {
        let row = self
            .gateway
            .start_task(
                "session",
                id,
                "处理隔离资料，不新增剧情",
                "auto-reversible",
                read_only,
                json!({"model":"no-model-request"}),
                metadata,
            )
            .unwrap();
        Task {
            id: id.into(),
            version: row["base_world_version"].as_str().unwrap().into(),
            permit: self.gateway.permit(id).unwrap(),
        }
    }
    fn invoke(&self, task: &Task, call: &str, tool: &str, args: Value) -> Value {
        self.gateway
            .invoke(
                &task.permit,
                PiCallRequest {
                    task_id: task.id.clone(),
                    call_id: call.into(),
                    tool: tool.into(),
                    args,
                    intent_revision: 0,
                    world_version: task.version.clone(),
                    external_write: false,
                },
            )
            .unwrap()
    }
    fn call(&self, task: &Task, call: &str, tool: &str, args: Value) -> Value {
        let result = self.invoke(task, call, tool, args);
        assert_eq!(result["ok"], true, "{tool}: {result}");
        result["data"].clone()
    }
    fn count(&self, sql: &str) -> i64 {
        self.store
            .lock()
            .unwrap()
            .query_row(sql, [], |r| r.get(0))
            .unwrap()
    }
    fn add_book(&self) {
        let db = self.store.lock().unwrap();
        let allowed = "青铜钥匙归师父保管。";
        let forbidden = "青铜钥匙归掌门保管。FORBIDDEN_LATER_CHAPTER";
        db.execute("INSERT INTO source_books VALUES('book','隔离原著','txt','test',?)",[json!({"sections":[{"title":"初见","text":allowed},{"title":"后来","text":forbidden}],"summary":"FORBIDDEN_WHOLE_BOOK_SUMMARY","analyses":[{"text":forbidden}]}).to_string()]).unwrap();
        db.execute_batch("INSERT INTO source_sections VALUES('book',0,'初见',1),('book',1,'后来',2); INSERT INTO source_jobs VALUES('job','book','{}','test')").unwrap();
        for (section, body) in [(0, allowed), (1, forbidden)] {
            db.execute(
                "INSERT INTO source_chunks VALUES('book',?,?,?)",
                params![section, section, body],
            )
            .unwrap();
            db.execute("INSERT INTO canon_facts(id,book_id,job_id,section,chunk,kind,subject,aliases_json,statement,quote,valid_from,valid_through) VALUES(?,'book','job',?,?,'person','钥匙','[]',?,?,?,NULL)",params![format!("fact-{section}"),section,section,body,body,section]).unwrap();
        }
        for term in ["青铜", "铜钥", "钥匙"] {
            db.execute("INSERT INTO source_terms VALUES('book',?,'[0,1]')", [term])
                .unwrap();
        }
    }
}

#[test]
fn skill_drafts_share_task_authority_but_do_not_install_or_change_the_story() {
    let f=Fixture::new(Value::Null);
    let readonly=f.start("readonly-skill",json!({}),true);
    let args=json!({"name":"隔离核对方法","content":"---\nname: isolated-check\n---\n先读原文再核对。","files":{"scripts/check.js":"export default 1;"},"capabilities":["read_original"]});
    assert_eq!(f.invoke(&readonly,"forbidden-draft","draft_skill",args.clone())["ok"],false);
    f.gateway.interrupt(&readonly.permit,"结束独立只读检查").unwrap();
    let task=f.start("skill-draft",json!({}),false);
    let draft=f.call(&task,"make-skill","draft_skill",args.clone());
    assert!(draft["draft"]["id"].is_string());
    assert_eq!(f.call(&task,"make-skill","draft_skill",args.clone()),draft,"a replay must reuse the same artifact");
    let mut invalid=args;invalid["files"]=json!({"../outside.js":"not allowed"});
    assert_eq!(f.invoke(&task,"bad-path","draft_skill",invalid)["ok"],false);
    let db=f.store.lock().unwrap();
    assert_eq!(db.query_row("SELECT COUNT(*) FROM agent_skill_packages",[],|r|r.get::<_,i64>(0)).unwrap(),1);
    assert_eq!(db.query_row("SELECT COUNT(*) FROM settings WHERE key='agent:preferences'",[],|r|r.get::<_,i64>(0)).unwrap(),0,"a draft cannot enable itself");
    assert_eq!(db.query_row("SELECT COUNT(*) FROM nodes",[],|r|r.get::<_,i64>(0)).unwrap(),1);
    let settings:String=db.query_row("SELECT settings_json FROM worlds WHERE id='world'",[],|r|r.get(0)).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&settings).unwrap()["premise"],"原设定");
}

#[test]
fn found_entity_references_edit_their_container_and_reject_old_or_forged_positions() {
    let f=Fixture::new(Value::Null);
    {
        let db=f.store.lock().unwrap();
        let raw:String=db.query_row("SELECT state_json FROM states WHERE node_id='opening'",[],|r|r.get(0)).unwrap();
        let mut state:Value=serde_json::from_str(&raw).unwrap();
        state["cards"]=json!([{"id":"card-one","kind":"rule","title":"阵法","text":"旧规则"},{"id":"card-two","kind":"rule","title":"别的规则","text":"不能误改"}]);
        db.execute("UPDATE states SET state_json=? WHERE node_id='opening'",[state.to_string()]).unwrap();
    }
    let task=f.start("reference-task",json!({}),false);
    let found=f.call(&task,"find-card","search_resources",json!({"kind":"cards","query":"阵法"}));
    let reference=found["matches"][0]["ref"].clone();
    assert_eq!(reference["entityId"],"card-one");assert_eq!(reference["containerId"],"opening");assert_eq!(reference["path"],"/0");
    let read=f.call(&task,"read-card","read_resource",json!({"ref":reference}));
    assert_eq!(read["value"]["text"],"旧规则");
    let edited=f.call(&task,"edit-card","stage_edit",json!({"ref":reference,"operation":"merge","value":{"text":"修订后的规则"},"summary":"修订阵法"}));
    assert_ne!(reference["revision"],edited["ref"]["revision"]);
    let stale=f.invoke(&task,"old-index","stage_edit",json!({"ref":reference,"path":"/text","operation":"set","value":"不应采用","summary":"使用旧定位"}));
    assert_eq!(stale["error"]["code"],"resource_ref_stale");assert_eq!(stale["error"]["field"],"ref.revision");
    let refreshed=f.call(&task,"refresh-card","read_resource",stale["error"]["next"]["args"].clone());
    assert_eq!(refreshed["value"]["text"],"修订后的规则");
    let mut wrong=refreshed["ref"].clone();wrong["containerId"]="card-one".into();
    assert_eq!(f.invoke(&task,"wrong-container","read_resource",json!({"ref":wrong}))["error"]["code"],"resource_ref_container");
    wrong=refreshed["ref"].clone();wrong["entityId"]="card-two".into();
    assert_eq!(f.invoke(&task,"wrong-entity","read_resource",json!({"ref":wrong}))["error"]["code"],"resource_ref_entity");
    wrong=refreshed["ref"].clone();wrong["worldId"]="another-story".into();
    assert_eq!(f.invoke(&task,"wrong-story","read_resource",json!({"ref":wrong}))["error"]["code"],"resource_ref_scope");
    let edit=f.call(&task,"edit-relative-field","stage_edit",json!({"ref":refreshed["ref"],"path":"/text","operation":"set","value":"最终规则","summary":"继续修订同一条"}));
    let final_value=f.call(&task,"read-final","read_resource",json!({"ref":edit["ref"]}));
    assert_eq!(final_value["text"],"最终规则");
    assert_eq!(edit["ref"]["entityId"],"card-one");assert_eq!(edit["ref"]["entityPath"],"/0");
    f.call(&task,"reorder-cards","stage_edit",json!({"kind":"cards","operation":"set","value":[{"id":"card-two","kind":"rule","title":"别的规则","text":"不能误改"},{"id":"card-one","kind":"rule","title":"阵法","text":"最终规则"}],"summary":"调整目录顺序"}));
    let moved=f.invoke(&task,"old-field-position","read_resource",json!({"ref":edit["ref"]}));
    assert_eq!(moved["error"]["code"],"resource_ref_stale");
    assert_eq!(moved["error"]["next"]["args"]["path"],"/1/text","refresh must find the same entity rather than reuse its old array index");
    assert_eq!(f.call(&task,"read-moved-target","read_resource",moved["error"]["next"]["args"].clone())["text"],"最终规则");
    let db=f.store.lock().unwrap();let raw:String=db.query_row("SELECT workspace_json FROM pi_tasks WHERE id='reference-task'",[],|r|r.get(0)).unwrap();
    let work:Value=serde_json::from_str(&raw).unwrap();
    assert_eq!(work["edits"][0]["after"][0]["text"],"不能误改");
}

#[test]
fn three_requested_skills_load_versions_without_three_artificial_checklists() {
    let f = Fixture::new(Value::Null);
    let task = f.start(
        "three-skills",
        json!({"skills":["canon-reference","story-writing","world-upkeep"]}),
        false,
    );
    let before = f.invoke(
        &task,
        "not-read-finish",
        "finish_task",
        json!({"summary":"未读技能不能冒充已执行","outcome":"no_changes_needed"}),
    );
    assert_eq!(before["ok"], false);
    for id in ["canon-reference", "story-writing", "world-upkeep"] {
        let skill = f.call(&task, &format!("read-{id}"), "read_skill", json!({"id":id}));
        assert_eq!(skill["id"], id);
        assert!(skill["body"].as_str().unwrap().starts_with('#'));
        assert!(skill["version"].is_string());
    }
    let checks = f.call(
        &task,
        "check",
        "check_draft",
        json!({"narrative":"本次仅作隔离设定调整"}),
    );
    assert_eq!(
        checks["verified"], false,
        "skill loading never proves original facts"
    );
    assert!(checks["skillReads"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["status"] == "fetched"
            && r["bodyRead"] == true
            && r["verification"] == "not_verified"));
    f.call(&task,"stage","stage_clock",json!({"operation":"display","timeStyle":"shichen","summary":"只调整时刻显示"}));
    let current=f.call(&task,"check-after-edit","check_draft",json!({}));
    assert_eq!(f.invoke(&task,"read-is-not-proof","finish_task",json!({"summary":"只读技能不能冒充已核对"}))["ok"],false);
    let report=f.call(&task,"record-real-scope","record_findings",json!({"report":{"worldVersion":task.version,"intentRevision":0,"goals":[{"id":"settings","status":"completed","summary":"调整本局演示说明，不作原著事实断言","requiresCanon":false,"scope":"local"},{"id":"canon","status":"blocked","summary":"没有绑定原著，不能声称已完成原著查证","requiresCanon":true,"scope":"canon"}],"findings":[{"id":"local-edit","goalId":"settings","topic":"本局说明","claim":"本次仅修改本局演示说明","basis":"local_consistency","resources":current["resourceGroups"],"references":[]},{"id":"missing-original","goalId":"canon","topic":"原著依据","claim":"当前没有绑定原著，资料不足","basis":"insufficient","resources":[],"references":[]}]}}));
    assert_eq!(report["status"],"partial");
    let finished = f.call(
        &task,
        "finish",
        "finish_task",
        json!({"summary":"已采用玩家自定的本局设定"}),
    );
    assert_eq!(finished["status"], "committed");
    assert_eq!(
        f.count("SELECT COUNT(*) FROM pi_calls WHERE tool='record_skill_check'"),
        0
    );
    assert_eq!(
        f.count("SELECT COUNT(*) FROM nodes WHERE kind='turn'"),
        0,
        "tool chatter is not story text"
    );
    let state: String = f
        .store
        .lock()
        .unwrap()
        .query_row(
            "SELECT state_json FROM states WHERE node_id='opening'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&state).unwrap()["time"]["elapsedMinutes"],
        0
    );
}

#[test]
fn large_result_is_saved_and_reread_by_original_locator_without_cross_task_access() {
    let f = Fixture::new(Value::Null);
    let body = format!(
        "# 大技能\n{}尾部真实内容：青铜钥匙。",
        "原文🙂".repeat(6000)
    );
    let task=f.start("large-task",json!({"customSkills":[{"id":"owned-large-skill","name":"长资料技能","version":"2.1.0","content":body,"hash":"owned-hash","files":{"references/note.md":"只读支持资料"}}]}),true);
    let delivered = f.call(
        &task,
        "large-skill",
        "read_skill",
        json!({"id":"owned-large-skill"}),
    );
    assert_eq!(delivered["storedResult"], true);
    assert!(!delivered.to_string().contains("尾部真实内容"));
    let locator = delivered["paths"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["path"] == "/body")
        .unwrap()["read"]
        .clone();
    assert_eq!(locator["callId"], "large-skill");
    let tail_offset = body.chars().count() - 18;
    let mut read = locator;
    read["offset"] = tail_offset.into();
    read["limit"] = 100.into();
    let page = f.call(&task, "tail", "read_tool_result", read);
    assert_eq!(
        page["text"],
        body.chars().skip(tail_offset).collect::<String>()
    );
    assert_eq!(page["sourceTool"], "read_skill");
    let raw: String = f
        .store
        .lock()
        .unwrap()
        .query_row(
            "SELECT output_json FROM pi_calls WHERE task_id='large-task' AND call_id='large-skill'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&raw).unwrap()["data"]["body"],
        body
    );
    let resource = f.call(
        &task,
        "support",
        "read_skill_resource",
        json!({"id":"owned-large-skill","path":"references/note.md","limit":5}),
    );
    assert_eq!(resource["text"], "只读支持资");
    assert_eq!(
        f.invoke(
            &task,
            "bad-path",
            "read_skill_resource",
            json!({"id":"owned-large-skill","path":"../private"})
        )["ok"],
        false
    );
    f.gateway.interrupt(&task.permit, "结束隔离读取").unwrap();
    let other = f.start("other-task", json!({}), true);
    let denied = f.invoke(
        &other,
        "foreign-result",
        "read_tool_result",
        json!({"callId":"large-skill","path":"/body"}),
    );
    assert_eq!(denied["ok"], false);
    assert!(!denied.to_string().contains("尾部真实内容"));
}

#[test]
fn original_tools_and_generic_book_reads_share_the_fixed_chapter_boundary() {
    let f = Fixture::new(
        json!({"bookId":"book","through":0,"position":0,"method":"search","instructions":"只使用第一章"}),
    );
    f.add_book();
    let task = f.start(
        "scoped-book",
        json!({"referenceScope":{"bookId":"book","from":0,"through":0,"explicitRange":true}}),
        true,
    );
    let directory=f.call(&task,"book-directory","list_resources",json!({"kind":"book"}));
    let book_ref=directory["resources"][0]["ref"].clone();
    assert_eq!(book_ref["containerId"],"book");
    let allowed=f.call(&task,"book-via-ref","read_resource",json!({"ref":book_ref,"path":"/data/sections/0/text"}));
    assert!(allowed.to_string().contains("青铜钥匙"));
    let denied=f.invoke(&task,"late-via-ref","read_resource",json!({"ref":book_ref,"path":"/data/sections/1/text"}));
    assert_eq!(denied["ok"],false);assert!(!denied.to_string().contains("FORBIDDEN"));
    for (id, tool, args) in [
        ("search", "search_original", json!({"query":"青铜钥匙"})),
        (
            "read",
            "read_original",
            json!({"section":0,"chunk":0,"neighbors":2}),
        ),
        ("facts", "read_canon_facts", json!({"query":"钥匙"})),
        (
            "generic",
            "read_resource",
            json!({"kind":"book","id":"book"}),
        ),
        ("generic-bound", "read_resource", json!({"kind":"book"})),
    ] {
        let page = f.call(&task, id, tool, args);
        assert!(
            !page.to_string().contains("FORBIDDEN"),
            "{tool} leaked excluded chapter: {page}"
        );
        assert!(
            page.to_string().contains("青铜钥匙"),
            "{tool} must still provide allowed evidence"
        );
    }
    for (id, tool, args) in [
        ("late-section", "read_original", json!({"section":1})),
        (
            "wrong-chunk",
            "read_original",
            json!({"section":0,"chunk":1}),
        ),
        (
            "late-generic-section",
            "read_resource",
            json!({"kind":"book","id":"book","path":"/data/sections/1/text"}),
        ),
        (
            "late-generic-chunk",
            "read_resource",
            json!({"kind":"book","id":"book","path":"/chunks/1/text"}),
        ),
        (
            "summary",
            "read_resource",
            json!({"kind":"book","id":"book","path":"/data/summary"}),
        ),
        (
            "bad-scope-argument",
            "read_original",
            json!({"section":1,"through":99}),
        ),
    ] {
        let denied = f.invoke(&task, id, tool, args);
        assert_eq!(denied["ok"], false, "{tool} unexpectedly accepted {denied}");
        assert!(!denied.to_string().contains("FORBIDDEN"));
    }
    let pages = f.call(
        &task,
        "saved-source",
        "read_tool_result",
        json!({"callId":"search","path":"/excerpts","limit":24000}),
    );
    assert!(!pages.to_string().contains("FORBIDDEN"));
    let choices = f.call(&task, "player-input", "read_player_choices", json!({}));
    assert!(choices.to_string().contains("玩家明确保留原作人物身份"));
    assert!(!choices.to_string().contains("AI曾经写下的正文"));
}

#[test]
fn requested_large_skill_requires_complete_body_delivery_from_its_pinned_version() {
    let f = Fixture::new(Value::Null);
    let body = format!("# 分段技能\n{}方法最后一条。", "方法🙂".repeat(6000));
    let task=f.start("required-large",json!({"skills":["owned-required"],"customSkills":[{"id":"owned-required","name":"必须读取的长技能","version":"2.0.0","hash":"original-skill-hash","content":body,"files":{"references/note.md":"原版本支持资料"}}]}),true);
    let fetched = f.call(
        &task,
        "method",
        "read_skill",
        json!({"id":"owned-required"}),
    );
    assert_eq!(fetched["requiresRead"], true);
    assert_eq!(fetched["bodyRead"], false);
    assert_eq!(
        fetched["read"],
        json!({"callId":"method","path":"/body","offset":0,"limit":2000})
    );
    let unfinished = |id: &str| {
        f.invoke(
            &task,
            id,
            "finish_task",
            json!({"summary":"只读取方法，不修改故事","outcome":"no_changes_needed"}),
        )
    };
    assert_eq!(unfinished("finish-before-body")["ok"], false);
    // A later preference/snapshot edit cannot replace the original method or
    // supporting files already pinned in this task's read_skill call result.
    {
        let mut meta = f.gateway.0.task(&task.id).unwrap()["metadata_json"].clone();
        meta["customSkills"][0]["content"] = "新版本不应混进当前任务".into();
        meta["customSkills"][0]["version"] = "9.0.0".into();
        meta["customSkills"][0]["hash"] = "changed-hash".into();
        meta["customSkills"][0]["files"]["references/note.md"] = "新版本支持文件".into();
        f.store
            .lock()
            .unwrap()
            .execute(
                "UPDATE pi_tasks SET metadata_json=? WHERE id=?",
                params![meta.to_string(), task.id],
            )
            .unwrap();
    }
    let support = f.call(
        &task,
        "support-only",
        "read_skill_resource",
        json!({"id":"owned-required","path":"references/note.md"}),
    );
    assert_eq!(support["version"], "2.0.0");
    assert_eq!(support["text"], "原版本支持资料");
    assert_eq!(
        unfinished("finish-after-support")["ok"],
        false,
        "supporting files cannot stand in for the method body"
    );
    let middle = f.call(
        &task,
        "middle-first",
        "read_tool_result",
        json!({"callId":"method","path":"/body","offset":2000,"limit":24000}),
    );
    assert_eq!(middle["nextOffset"], 4000);
    assert_eq!(middle["skillRead"]["requiresRead"], true);
    assert_eq!(middle["skillRead"]["read"]["offset"], 0);
    // Re-reading an overlapping part cannot hide the unread initial interval.
    f.call(
        &task,
        "overlap",
        "read_tool_result",
        json!({"callId":"method","path":"/body","offset":2500,"limit":1000}),
    );
    assert_eq!(unfinished("finish-with-gap")["ok"], false);
    let first = f.call(
        &task,
        "body-resource-first",
        "read_skill_resource",
        json!({"id":"owned-required","path":"SKILL.md","offset":0,"limit":24000}),
    );
    assert_eq!(first["version"], "2.0.0");
    assert_eq!(first["text"], body.chars().take(2000).collect::<String>());
    assert_eq!(first["skillRead"]["read"]["offset"], 4000);
    let mut next = 4000;
    let total = body.chars().count();
    while next < total {
        let page = if next % 4000 == 0 {
            f.call(
                &task,
                &format!("tool-page-{next}"),
                "read_tool_result",
                json!({"callId":"method","path":"/body","offset":next,"limit":24000}),
            )
        } else {
            f.call(
                &task,
                &format!("resource-page-{next}"),
                "read_skill_resource",
                json!({"id":"owned-required","path":"SKILL.md","offset":next,"limit":24000}),
            )
        };
        let end = page["nextOffset"].as_u64().unwrap() as usize;
        assert!(end > next);
        assert_eq!(
            page["text"],
            body.chars().skip(next).take(end - next).collect::<String>()
        );
        assert_eq!(page["skillRead"]["bodyRead"], end == total);
        next = end;
    }
    let metadata = f.gateway.0.task(&task.id).unwrap()["metadata_json"].clone();
    assert_eq!(metadata["skillReads"][0]["bodyRanges"], json!([[0, total]]));
    assert_eq!(metadata["skillReads"][0]["bodyRead"], true);
    assert_eq!(metadata["skillReads"][0]["version"], "2.0.0");
    let complete = unfinished("finish-after-body");
    assert_eq!(complete["ok"], true, "{complete}");
    assert_eq!(complete["data"]["status"], "answered");
    assert_eq!(
        f.count("SELECT COUNT(*) FROM pi_calls WHERE tool='record_skill_check'"),
        0
    );
    assert_eq!(f.count("SELECT COUNT(*) FROM nodes"), 1);
}

#[test]
fn preview_turn_record_hydrates_live_state_and_check_draft_exposes_turn_route_conflicts_and_world_evidence() {
    let f = Fixture::new(Value::Null);
    let task = f.start("tools-b53", json!({}), false);

    // 1) preview_turn_record uses real protagonist money (10 in fixture) + staged state edits instead of empty {}
    let preview = f.call(
        &task,
        "prev-1",
        "preview_turn_record",
        json!({"record": {"money": -4, "time": 15}}),
    );
    assert_eq!(preview["after"]["stats"]["money"].as_f64(), Some(6.0));
    assert_eq!(preview["after"]["time"]["elapsedMinutes"].as_f64(), Some(15.0));

    // 2) read_evidence schema & filter accept sourceKind = "world" and "player"
    let choices = f.call(&task, "read-choices", "read_player_choices", json!({}));
    assert!(!choices["references"].as_array().unwrap().is_empty());
    // Confirm model delivery so receipt enters pages()
    let req_adm = f.gateway.reserve_model_request(&task.permit, "model-ev1", "main", &json!({"id":"m"})).unwrap();
    assert_eq!(req_adm["admitted"], true);
    {
        let mut db = f.store.lock().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
        let hash: String = tx
            .query_row(
                "SELECT delivery_hash FROM pi_tool_deliveries WHERE task_id=? AND call_id='read-choices'",
                [&task.id],
                |r| r.get(0),
            )
            .unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO pi_context_deliveries(task_id,request_id,actor_id,call_id,delivery_hash,world_version,intent_revision,status) VALUES(?,?,'','read-choices',?,?,0,'accepted')",
            params![task.id, "model-ev1", hash, task.version],
        )
        .unwrap();
        tx.commit().unwrap();
    }
    let world_ev = f.call(&task, "ev-world", "read_evidence", json!({"sourceKind": "world"}));
    assert!(!world_ev["value"].as_array().unwrap().is_empty());
    let player_ev = f.call(&task, "ev-player", "read_evidence", json!({"sourceKind": "player"}));
    assert!(!player_ev["value"].as_array().unwrap().is_empty());

    // 3) check_draft surfaces turns & routes rebaseConflicts in both top-level and constraints
    f.call(&task, "st-turn", "stage_story_turn", json!({"narrative":"一段新剧情","record":{},"summary":"新剧情"}));
    f.call(&task, "st-route", "stage_route", json!({"name":"支线","summary":"开支线"}));
    {
        let db = f.store.lock().unwrap();
        let raw: String = db.query_row("SELECT workspace_json FROM pi_tasks WHERE id=?", [&task.id], |r| r.get(0)).unwrap();
        let mut w: Value = serde_json::from_str(&raw).unwrap();
        w["turns"][0]["rebaseConflicts"] = json!([{"path":"/headId","reason":"story_advanced"}]);
        w["routes"][0]["needsRelocation"] = true.into();
        w["routes"][0]["rebaseConflicts"] = json!([{"path":"/headId","reason":"target_missing"}]);
        db.execute("UPDATE pi_tasks SET workspace_json=? WHERE id=?", params![w.to_string(), task.id]).unwrap();
    }
    let checked = f.call(&task, "chk-1", "check_draft", json!({}));
    let conflicts = checked["constraints"]["rebaseConflicts"].as_array().unwrap();
    assert_eq!(conflicts.len(), 2);
    assert!(conflicts.iter().any(|c| c["collection"] == "turns"));
    assert!(conflicts.iter().any(|c| c["collection"] == "routes" && c["needsRelocation"] == true));
}

#[test]
fn stage_edits_supports_empty_path_dash_append_and_collection_element_ref_append() {
    let f = Fixture::new(Value::Null);
    let task = f.start("tools-f34", json!({}), false);

    // 1) Explicit empty path `""` and JSON Patch `/-` append both pass validation and push cleanly
    f.call(
        &task,
        "card-empty-path",
        "stage_edit",
        json!({
            "kind": "cards",
            "path": "",
            "operation": "append",
            "value": {"id": "card-1", "kind": "faction", "title": "玄鸟司", "body": "北梁暗卫机构"},
            "summary": "新增玄鸟司"
        }),
    );
    f.call(
        &task,
        "item-dash-path",
        "stage_edit",
        json!({
            "kind": "protagonist",
            "path": "/items/-",
            "operation": "append",
            "value": "北柴胡护心散",
            "summary": "行囊新增北柴胡护心散"
        }),
    );

    // 2) Reusing an existing element `ref` from `read_resource` when appending new cards in `stage_edits`
    let first_card = f.call(&task, "read-card-0", "read_resource", json!({"kind": "cards", "path": "/0"}));
    let card_ref = first_card["ref"].clone();
    assert_eq!(card_ref["entityId"], "card-1");
    assert_eq!(card_ref["path"], "/0");

    f.call(
        &task,
        "batch-append-with-ref",
        "stage_edits",
        json!({
            "edits": [
                {
                    "ref": card_ref.clone(),
                    "operation": "append",
                    "value": {"id": "card-2", "kind": "faction", "title": "寒鸦队", "body": "斥候精锐"},
                    "summary": "新增寒鸦队"
                },
                {
                    "ref": card_ref,
                    "path": "/-",
                    "operation": "append",
                    "value": {"id": "card-3", "kind": "custom", "title": "回云纹", "body": "靖安侯府暗记"},
                    "summary": "新增回云纹"
                },
                {
                    "kind": "cards",
                    "path": "/0/body",
                    "operation": "replace_text",
                    "find": "机构",
                    "replace": "",
                    "summary": "精简玄鸟司说明"
                }
            ]
        }),
    );

    let cards = f.call(&task, "read-cards", "read_resource", json!({"kind": "cards"}));
    let arr = cards["value"].as_array().unwrap();
    assert_eq!(arr.len(), 3);
    assert_eq!(arr[0]["title"], "玄鸟司");
    assert_eq!(arr[0]["body"], "北梁暗卫");
    assert_eq!(arr[1]["title"], "寒鸦队");
    assert_eq!(arr[2]["title"], "回云纹");

    let prot = f.call(&task, "read-prot", "read_resource", json!({"kind": "protagonist"}));
    assert_eq!(prot["value"]["items"], json!(["北柴胡护心散"]));
}

#[test]
fn r42_scoped_book_from_gt_zero_preserves_true_indices_fences_edits_keeps_story_notes_and_guards_original_opening_lines() {
    let f = Fixture::new(json!({
        "bookId": "book4",
        "through": null,
        "position": 2,
        "method": "search",
        "instructions": ""
    }));
    {
        let db = f.store.lock().unwrap();
        let sections_json = json!({
            "id": "book4",
            "title": "四章原著",
            "format": "txt",
            "createdAt": "test",
            "summary": "FORBIDDEN_SUMMARY",
            "sections": [
                {"title": "第一章", "text": "第一章禁读前文 FORBIDDEN_SEC0"},
                {"title": "第二章", "text": "第二章禁读前文 FORBIDDEN_SEC1"},
                {"title": "第三章", "text": "第三章允许正文 ALLOWED_SEC2"},
                {"title": "第四章", "text": "第四章禁读后文 FORBIDDEN_SEC3"}
            ]
        });
        db.execute(
            "INSERT INTO source_books VALUES('book4','四章原著','txt','test',?)",
            [sections_json.to_string()],
        )
        .unwrap();
        db.execute_batch(
            "INSERT INTO source_sections VALUES('book4',0,'第一章',1),('book4',1,'第二章',2),('book4',2,'第三章',3),('book4',3,'第四章',4);
             INSERT INTO source_chunks VALUES('book4',0,0,'第一章禁读前文 FORBIDDEN_SEC0'),('book4',1,1,'第二章禁读前文 FORBIDDEN_SEC1'),('book4',2,2,'第三章允许正文 ALLOWED_SEC2'),('book4',3,3,'第四章禁读后文 FORBIDDEN_SEC3');
             INSERT INTO canon_notes(id,book_id,world_id,kind,title,scope_json,content,refs_json,model,status,active,progress_json,created_at,updated_at) VALUES
               ('cn-early','book4',NULL,'person','早章札记','{}','第一章秘密 FORBIDDEN_SEC0','[0]','','done',1,'{}','t','t'),
               ('cn-allowed','book4',NULL,'person','三章札记','{}','第三章线索 ALLOWED_NOTE2','[2]','','done',1,'{}','t','t'),
               ('cn-late','book4',NULL,'person','晚章札记','{}','第四章剧透 FORBIDDEN_SEC3','[3]','','done',1,'{}','t','t');
             INSERT INTO story_notes(id,world_id,kind,title,scope_json,content,refs_json,model,status,active,progress_json,created_at,updated_at) VALUES
               ('sn-route','world','plot','本局推进札记',json_object('toNode','opening'),'本局札记：主角带着暗号线索','[]','','done',1,'{}','t','t');",
        )
        .unwrap();
    }

    let row = f
        .gateway
        .start_task(
            "session",
            "r42-book-task",
            "只校对第三章并查本局札记",
            "preview",
            false,
            json!({"model": "no-model-request"}),
            json!({"referenceScope": {"bookId": "book4", "from": 2, "through": 2, "explicitRange": true}}),
        )
        .unwrap();
    let task = Task {
        id: "r42-book-task".into(),
        version: row["base_world_version"].as_str().unwrap().into(),
        permit: f.gateway.permit("r42-book-task").unwrap(),
    };

    // 1) `read_canon_notes` under `agent.referenceScope` (from=2, through=2) preserves `story_notes` while fencing `canon_notes` to section 2:
    let notes = f.call(&task, "read-notes", "read_canon_notes", json!({"query": ""}));
    let note_ids: Vec<&str> = notes["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert!(note_ids.contains(&"sn-route"), "story_notes must survive agent.referenceScope: {notes}");
    assert!(note_ids.contains(&"cn-allowed"), "in-range canon_note must remain readable: {notes}");
    assert!(!note_ids.contains(&"cn-early") && !note_ids.contains(&"cn-late"), "out-of-range canon_notes must be excluded: {notes}");

    // 2) `read_resource` on `/data/sections` with `from = 2` starts at offset 2, returns true index 2 + ref `/data/sections/2`, and leaks nothing:
    let sec_list = f.call(&task, "read-secs", "read_resource", json!({"kind": "book", "id": "book4", "path": "/data/sections"}));
    assert_eq!(sec_list["offset"], 2);
    assert_eq!(sec_list["value"].as_array().unwrap().len(), 1);
    assert_eq!(sec_list["value"][0]["section"], 2);
    assert_eq!(sec_list["value"][0]["editPath"], "/data/sections/2");
    assert_eq!(sec_list["items"][0]["index"], 2);
    assert_eq!(sec_list["items"][0]["ref"]["path"], "/data/sections/2");
    assert!(!sec_list.to_string().contains("FORBIDDEN"));

    // Reading `/data/sections/0` or `/data/sections/3` fails; reading `/data/sections/2/text` succeeds:
    assert_eq!(f.invoke(&task, "read-sec0", "read_resource", json!({"kind": "book", "id": "book4", "path": "/data/sections/0/text"}))["ok"], false);
    assert_eq!(f.invoke(&task, "read-sec3", "read_resource", json!({"kind": "book", "id": "book4", "path": "/data/sections/3/text"}))["ok"], false);
    let sec2_text = f.call(&task, "read-sec2", "read_resource", json!({"kind": "book", "id": "book4", "path": "/data/sections/2/text"}));
    assert_eq!(sec2_text["text"], "第三章允许正文 ALLOWED_SEC2");

    // 3) `stage_edit` rejects out-of-range section 0/3, whole-array replacement, section removal, and book title on a chapter-fenced task:
    for (cid, bad_args) in [
        ("bad-sec0", json!({"kind":"book","id":"book4","path":"/data/sections/0/text","operation":"set","value":"误改第一章","summary":"误改0"})),
        ("bad-sec3", json!({"kind":"book","id":"book4","path":"/data/sections/3/text","operation":"set","value":"误改第四章","summary":"误改3"})),
        ("bad-whole", json!({"kind":"book","id":"book4","path":"/data/sections","operation":"set","value":[{"title":"三","text":"只剩一章"}],"summary":"整组覆盖"})),
        ("bad-rm", json!({"kind":"book","id":"book4","path":"/data/sections/2","operation":"remove","summary":"删章"})),
        ("bad-title", json!({"kind":"book","id":"book4","path":"/title","operation":"set","value":"改整书标题","summary":"改书名"})),
    ] {
        let rejected = f.invoke(&task, cid, "stage_edit", bad_args);
        assert_eq!(rejected["ok"], false, "{cid} must be rejected: {rejected}");
        assert!(
            rejected["error"]["message"].as_str().unwrap_or("").contains("/data/sections/2..=2"),
            "error must guide agent to true allowed section range: {rejected}"
        );
    }

    // Staging via `/data/sections/2/text` AND via `items[0].ref` + `/title` edits ONLY section 2:
    let sec2_ref = sec_list["items"][0]["ref"].clone();
    f.call(&task, "edit-sec2-title", "stage_edit", json!({
        "ref": sec2_ref,
        "path": "/title",
        "operation": "set",
        "value": "第三章·校订",
        "summary": "校订第三章标题"
    }));
    f.call(&task, "edit-sec2-text", "stage_edit", json!({
        "kind": "book",
        "id": "book4",
        "path": "/data/sections/2/text",
        "operation": "set",
        "value": "第三章校订后正文。",
        "summary": "校订第三章正文"
    }));

    let previewed = f.call(&task, "fin-preview", "finish_task", json!({"summary": "完成第三章校订预览"}));
    assert_eq!(previewed["status"], "previewed");
    let preview_str = previewed["preview"].to_string();
    assert!(!preview_str.contains("FORBIDDEN"), "scoped preview must never leak out-of-range chapters: {preview_str}");
    assert_eq!(previewed["preview"]["changes"][0]["after"]["data"]["sections"][0]["section"], 2);
    assert_eq!(previewed["preview"]["changes"][0]["after"]["data"]["sections"][0]["text"], "第三章校订后正文。");

    let adopted = f.gateway.adopt_preview("r42-book-task").unwrap();
    assert_eq!(adopted["status"], "committed");
    {
        let db = f.store.lock().unwrap();
        let derived_raw: String = db
            .query_row("SELECT json FROM source_books WHERE id<>'book4'", [], |r| r.get(0))
            .unwrap();
        let derived: Value = serde_json::from_str(&derived_raw).unwrap();
        let secs = derived["sections"].as_array().unwrap();
        assert_eq!(secs.len(), 4);
        assert_eq!(secs[0]["text"], "第一章禁读前文 FORBIDDEN_SEC0", "Chapter 0 must remain untouched");
        assert_eq!(secs[1]["text"], "第二章禁读前文 FORBIDDEN_SEC1", "Chapter 1 must remain untouched");
        assert_eq!(secs[2]["title"], "第三章·校订");
        assert_eq!(secs[2]["text"], "第三章校订后正文。");
        assert_eq!(secs[3]["text"], "第四章禁读后文 FORBIDDEN_SEC3", "Chapter 3 must remain untouched");
    }

    // 4) `delete_line` blocks deleting a route whose exclusive opening node is referenced by `agentOriginalNodeId`:
    {
        let db = f.store.lock().unwrap();
        let st: String = db.query_row("SELECT state_json FROM states WHERE node_id='opening'", [], |r| r.get(0)).unwrap();
        db.execute(
            "INSERT INTO lines(id,world_id,name,node_id,created_at) VALUES('line-orig-only','world','保留原开场线','opening','test')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO nodes(id,world_id,parent_id,seq,kind,narrative,meta_json,created_at) VALUES('opening-cloned','world',NULL,2,'opening','润色后的新开场',?,'test')",
            [json!({"agentOriginalNodeId": "opening"}).to_string()],
        )
        .unwrap();
        db.execute("INSERT INTO states(node_id,state_json) VALUES('opening-cloned',?)", [st]).unwrap();
        db.execute("UPDATE lines SET node_id='opening-cloned' WHERE id='line'", []).unwrap();
    }
    let del_task = f.start("r42-del-orig-line", json!({}), false);
    f.call(&del_task, "rm-orig-line", "stage_edit", json!({
        "kind": "line",
        "id": "line-orig-only",
        "operation": "remove",
        "summary": "尝试删除唯一持有原始开场的旧线"
    }));
    let val = f.invoke(&del_task, "val-orig-line", "validate_changes", json!({}));
    assert_eq!(val["ok"], false, "must forbid deleting route holding exclusive agentOriginalNodeId node: {val}");
    assert!(val["error"]["message"].as_str().unwrap_or("").contains("历史修订节点引用"));
}

#[test]
fn r43_workspace_dedup_rebase_conflicts_read_cache_stamp_and_preview_continuation() {
    let f = Fixture::new(json!({"bookId": "book-r43", "position": 0, "through": null}));
    {
        let db = f.store.lock().unwrap();
        db.execute(
            "INSERT INTO source_books(id,title,format,created_at,json) VALUES('book-r43','校正底本','txt','t',?)",
            [json!({"sections":[{"title":"第一章 初见","text":"甲乙在茶馆相遇。"},{"title":"第二章 再议","text":"众人商议行程。"}]}).to_string()],
        )
        .unwrap();
        db.execute_batch(
            "INSERT INTO source_sections(book_id,section,title,page) VALUES('book-r43',0,'第一章 初见',NULL),('book-r43',1,'第二章 再议',NULL);
             INSERT INTO source_chunks(book_id,ordinal,section,text) VALUES('book-r43',0,0,'甲乙在茶馆相遇。'),('book-r43',1,1,'众人商议行程。');
             INSERT INTO canon_notes(id,book_id,world_id,kind,title,scope_json,content,refs_json,model,status,active,progress_json,created_at,updated_at)
               VALUES('cn-1','book-r43',NULL,'plot','初版梗概','{\"from\":0,\"to\":1}','旧版札记正文','[]','m','done',1,'{}','t1','t1');",
        )
        .unwrap();
    }

    let task = f.start("r43-ws-task", json!({}), false);

    // 1) F6: read_canon_notes & list_sections reflect live DB mutations without stale cache hits
    let notes1 = f.call(&task, "rcn-1", "read_canon_notes", json!({}));
    assert!(notes1.to_string().contains("旧版札记正文"));
    let secs1 = f.call(&task, "ls-1", "list_sections", json!({}));
    assert!(secs1.to_string().contains("第一章 初见"));
    {
        let db = f.store.lock().unwrap();
        // Same-length replacement ("旧版札记正文" -> "新版札记正文") and same timestamp to test content hash stamp!
        db.execute("UPDATE canon_notes SET content='新版札记正文' WHERE id='cn-1'", []).unwrap();
        db.execute("UPDATE source_sections SET title='第一章 重逢' WHERE book_id='book-r43' AND section=0", []).unwrap();
    }
    let notes2 = f.call(&task, "rcn-2", "read_canon_notes", json!({}));
    assert!(notes2.to_string().contains("新版札记正文"), "canon_notes cache must invalidate on content change: {notes2}");
    let secs2 = f.call(&task, "ls-2", "list_sections", json!({}));
    assert!(secs2.to_string().contains("第一章 重逢"), "list_sections cache must invalidate on section title change: {secs2}");

    // 2) F4 + F12: stage_story_turn updates record in place when narrative matches, and preview strips internal fields
    f.call(
        &task,
        "turn-1",
        "stage_story_turn",
        json!({
            "narrative": "茶馆外忽然落起细雨，旅人推门而入。",
            "record": {"elapsedMinutes": 5, "summary": "推门入馆", "protagonist": {"moneyDelta": 0}, "people": [], "items": [], "statuses": [], "goals": [], "timeline": []},
            "choices": [{"id": "c1", "label": "落座", "hint": "先听动静"}],
            "summary": "暂存首段"
        }),
    );
    let updated_turn = f.call(
        &task,
        "turn-2",
        "stage_story_turn",
        json!({
            "narrative": "茶馆外忽然落起细雨，旅人推门而入。",
            "record": {"elapsedMinutes": 30, "summary": "推门入馆久坐", "protagonist": {"moneyDelta": -2}, "people": [], "items": [], "statuses": [], "goals": [], "timeline": []},
            "choices": [{"id": "c1", "label": "点茶", "hint": "花两文钱"}],
            "summary": "修正耗时与花费"
        }),
    );
    assert_eq!(updated_turn["updated"], true, "record fix on same narrative must update turn in place (F4)");
    assert_ne!(updated_turn["deduped"], true);
    let validated = f.call(&task, "val-turn", "validate_changes", json!({}));
    let preview_json = validated["preview"].to_string();
    assert!(!preview_json.contains("_fingerprint") && !preview_json.contains("_agentCall") && !preview_json.contains("callId"), "preview must strip internal fields (F12): {preview_json}");
    let turn_change = validated["preview"]["changes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["kind"] == "story")
        .unwrap();
    assert_eq!(turn_change["after"]["record"]["elapsedMinutes"], 30);

    // 3) F7: stage_route updates `activate` on named route and deactivates previously active route
    f.call(&task, "rt-0", "stage_route", json!({"name": "支线零", "headId": "opening", "activate": true, "summary": "先切支线零"}));
    f.call(&task, "rt-1", "stage_route", json!({"name": "支线甲", "headId": "opening", "activate": false, "summary": "建支线不切换"}));
    let rt_upd = f.call(&task, "rt-2", "stage_route", json!({"name": "支线甲", "headId": "opening", "activate": true, "summary": "改为切到支线甲"}));
    assert_eq!(rt_upd["updated"], true, "changing activate on named route must update in place (F7)");
    assert_ne!(rt_upd["deduped"], true);
    let rt_val = f.call(&task, "val-rt", "validate_changes", json!({}));
    let line_changes: Vec<&Value> = rt_val["preview"]["changes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["kind"] == "line")
        .collect();
    assert_eq!(line_changes.len(), 2);
    assert_eq!(line_changes[0]["after"]["activate"], false, "earlier route must be deactivated when a later route activates");
    assert_eq!(line_changes[1]["after"]["activate"], true, "updated route must carry activate=true (F7)");

    // 4) F3: editing a single array element does not clear whole-array rebaseConflicts, and target_missing rejects until discarded
    {
        let db = f.store.lock().unwrap();
        let ws_raw: String = db.query_row("SELECT workspace_json FROM pi_tasks WHERE id='r43-ws-task'", [], |r| r.get(0)).unwrap();
        let mut ws_val: Value = serde_json::from_str(&ws_raw).unwrap();
        ws_val["edits"] = json!([
            {
                "kind": "people",
                "id": "opening",
                "original": [{"id":"p1","name":"甲","attitude":"冷淡"},{"id":"p2","name":"乙","attitude":"中立"}],
                "after": [{"id":"p1","name":"甲","attitude":"冷淡"},{"id":"p2","name":"乙","attitude":"友善"}],
                "rebaseConflicts": [{"path": "", "original": [], "current": [], "proposed": []}],
                "summaries": ["旧修改"]
            },
            {
                "kind": "node",
                "id": "missing-node-99",
                "needsRelocation": true,
                "original": {"id":"missing-node-99","narrative":"旧"},
                "after": {"id":"missing-node-99","narrative":"新"},
                "rebaseConflicts": [{"path": "", "reason": "target_missing", "oldId": "missing-node-99"}],
                "summaries": ["缺失节点"]
            }
        ]);
        db.execute("UPDATE pi_tasks SET workspace_json=? WHERE id='r43-ws-task'", [ws_val.to_string()]).unwrap();
    }
    let missing_attempt = f.invoke(
        &task,
        "f3-missing",
        "stage_edit",
        json!({"kind": "node", "id": "missing-node-99", "path": "/narrative", "operation": "set", "value": "硬改", "summary": "尝试硬改缺失节点"}),
    );
    assert_eq!(missing_attempt["ok"], false, "target_missing draft must stay blocked until discarded (F3)");
    assert_eq!(missing_attempt["error"]["code"], "rebase_target_missing");

    f.call(
        &task,
        "f3-subpath",
        "stage_edit",
        json!({"kind": "people", "id": "opening", "path": "/0/attitude", "operation": "set", "value": "热络", "summary": "仅改单个人物子字段"}),
    );
    {
        let db = f.store.lock().unwrap();
        let ws_raw: String = db.query_row("SELECT workspace_json FROM pi_tasks WHERE id='r43-ws-task'", [], |r| r.get(0)).unwrap();
        let ws_val: Value = serde_json::from_str(&ws_raw).unwrap();
        let people_edit = ws_val["edits"].as_array().unwrap().iter().find(|e| e["kind"] == "people").unwrap();
        assert_eq!(
            people_edit["rebaseConflicts"].as_array().unwrap().len(),
            1,
            "editing /0/attitude must NOT wipe whole-array rebase conflict at '' (F3)"
        );
    }

    // 5) F5: preview task refuses implicit finish when plan has in_progress step or ends with '?', and allows continuation after implicitFinish
    f.gateway.stop(&task.id).unwrap();
    f.gateway.release_host(&task.permit).unwrap();
    let prev_row = f
        .gateway
        .start_task(
            "session",
            "r43-prev-task",
            "分两步校订设定",
            "preview",
            false,
            json!({"model":"no-model-request"}),
            json!({}),
        )
        .unwrap();
    let prev_task = Task {
        id: "r43-prev-task".into(),
        version: prev_row["base_world_version"].as_str().unwrap().into(),
        permit: f.gateway.permit("r43-prev-task").unwrap(),
    };
    f.call(
        &prev_task,
        "pv-edit-1",
        "stage_edit",
        json!({"kind": "protagonist", "id": "opening", "path": "/identity", "operation": "set", "value": "游侠", "summary": "改身份"}),
    );
    f.call(
        &prev_task,
        "pv-plan-open",
        "update_plan",
        json!({"steps": [{"id": "s1", "text": "改身份", "status": "completed"}, {"id": "s2", "text": "改随身物", "status": "in_progress"}]}),
    );
    assert!(
        !f.gateway.finish_preview_reply(&prev_task.permit, "第一步已暂存，接下来继续第二步。").unwrap(),
        "in_progress plan step must NOT lock task into previewed (F5)"
    );
    f.call(
        &prev_task,
        "pv-plan-done",
        "update_plan",
        json!({"steps": [{"id": "s1", "text": "改身份", "status": "completed"}, {"id": "s2", "text": "改随身物", "status": "completed"}]}),
    );
    assert!(
        !f.gateway.finish_preview_reply(&prev_task.permit, "是否还需要顺便调整银两？").unwrap(),
        "question-ending reply must NOT lock task into previewed (F5)"
    );
    assert!(
        f.gateway.finish_preview_reply(&prev_task.permit, "已完成预览草稿整理。").unwrap(),
        "completed plan + non-question summary may materialize preview with implicitFinish (F5)"
    );
    let opts = story_core::pi_resume::check(&f.store, &json!({"taskId": "r43-prev-task"})).unwrap();
    assert_eq!(opts["canContinue"], true, "implicitly previewed task must remain continuable (F5): {opts}");
    let resumed_permit = f.gateway.resume_task("r43-prev-task").unwrap();
    assert_eq!(resumed_permit.task_id, "r43-prev-task");
    assert_eq!(f.gateway.0.task("r43-prev-task").unwrap()["status"], "running");
}
