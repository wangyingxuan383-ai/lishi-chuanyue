//! Shared, bounded ordinary-writing projection. Full state remains in the run.
use crate::{rules, Error, Result};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};

const HISTORY_EVICT_STEP: usize = 5;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn size(s: &str) -> usize {
    s.encode_utf16().count()
}
fn tail(s: &str, cap: usize) -> String {
    let mut chars: Vec<char> = s.chars().collect();
    let mut n = size(s);
    let mut i = 0;
    while n > cap && i < chars.len() {
        n -= chars[i].len_utf16();
        i += 1;
    }
    chars.drain(..i);
    chars.into_iter().collect()
}
fn clip_note_block(n: &Value, title_str: &str, max_block_chars: usize, is_lookup: bool) -> Option<String> {
    let prefix = format!("\n· {title_str}\n");
    let wrapper_chars = size(&prefix) + 1;
    if max_block_chars <= wrapper_chars {
        return None;
    }
    let body_budget = max_block_chars - wrapper_chars;
    let lines: Vec<&str> = text(&n["content"])
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let story = n["source"] == "story" || text(&n["kind"]) == "story";
    let kind = text(&n["kind"]);
    let is_story_plot = story && matches!(kind, "plot" | "timeline" | "story" | "");
    let mut rank: Vec<usize> = Vec::with_capacity(lines.len());
    let mut seen = BTreeSet::new();
    let has_notice = lines[0].starts_with("【部分札记】");
    if has_notice {
        seen.insert(0);
        rank.push(0);
    }
    if story && matches!(kind, "plot" | "story" | "") && !is_lookup {
        for idx in (lines.len().saturating_sub(2)..lines.len()).rev() {
            if seen.insert(idx) {
                rank.push(idx);
            }
        }
    }
    if let Some(arr) = n["priorityOrder"].as_array() {
        for idx in arr.iter().filter_map(Value::as_u64).map(|v| v as usize) {
            if idx < lines.len() && seen.insert(idx) {
                rank.push(idx);
            }
        }
    }
    if story {
        for idx in (0..lines.len()).rev() {
            if seen.insert(idx) {
                rank.push(idx);
            }
        }
    } else {
        for idx in 0..lines.len() {
            if seen.insert(idx) {
                rank.push(idx);
            }
        }
    }
    let mut chosen: Vec<(usize, String)> = Vec::new();
    let mut used = 0usize;
    let mut has_content_line = false;
    for idx in rank {
        let is_notice = has_notice && idx == 0;
        let sep = if chosen.is_empty() { 0 } else { 1 };
        let line = lines[idx];
        let line_chars = size(line);
        if used + sep + line_chars <= body_budget {
            chosen.push((idx, line.to_owned()));
            used += sep + line_chars;
            if !is_notice {
                has_content_line = true;
            }
        } else if !has_content_line {
            let avail = body_budget.saturating_sub(used + sep);
            if avail > 0 {
                let sliced = if is_story_plot {
                    tail(line, avail)
                } else {
                    head(line, avail)
                };
                if !sliced.is_empty() {
                    chosen.push((idx, sliced));
                    break;
                }
            }
        } else if used + 1 >= body_budget {
            break;
        }
    }
    if chosen.is_empty() {
        return None;
    }
    chosen.sort_by_key(|(idx, _)| *idx);
    let body = chosen
        .into_iter()
        .map(|(_, line)| line)
        .collect::<Vec<_>>()
        .join("\n");
    Some(format!("{prefix}{body}\n"))
}
fn head(s: &str, cap: usize) -> String {
    let mut n = 0;
    s.chars()
        .take_while(|c| {
            n += c.len_utf16();
            n <= cap
        })
        .collect()
}
fn card_kind(v: &Value) -> &str {
    v["kind"].as_str().or_else(|| v["category"].as_str()).unwrap_or("")
}
fn card_name(v: &Value) -> &str {
    v["name"].as_str().or_else(|| v["title"].as_str()).unwrap_or("").trim()
}
fn names(v: &Value) -> Vec<&str> {
    let mut out = Vec::new();
    let name = v["name"].as_str().or_else(|| v["title"].as_str()).unwrap_or("");
    if !name.is_empty() {
        out.push(name);
    }
    for alias in list(&v["aliases"]).iter().chain(list(&v["keys"]).iter()).filter_map(Value::as_str) {
        if alias.chars().count() >= 2 {
            out.push(alias);
        }
    }
    out
}
fn mentioned(v: &Value, recent: &str) -> bool {
    names(v).iter().any(|name| recent.contains(name))
}
fn last_mention_pos(v: &Value, recent: &str) -> Option<usize> {
    names(v).iter().filter_map(|name| recent.rfind(name)).max()
}

/// Excerpt relevant sentences from an oversized card body up to `max_body` UTF-16 units (R44 G5).
/// Keeps the opening sentence (when concise) plus sentences matching `recent` terms in original order.
fn excerpt_card_body(body: &str, recent: &str, max_body: usize) -> Option<(String, usize)> {
    let trimmed = body.trim();
    if trimmed.is_empty() || max_body < 40 {
        return None;
    }
    let query_terms: HashSet<String> = crate::recall::pairs_of(recent)
        .into_iter()
        .filter(|p| !crate::recall::meaningless(p))
        .collect();
    let total_hits = crate::recall::pairs_of(trimmed)
        .into_iter()
        .filter(|p| query_terms.contains(p))
        .count();
    let sents = crate::recall::sentences(trimmed);
    if sents.len() <= 1 {
        return Some((crate::recall::excerpt(trimmed, recent, max_body), total_hits));
    }
    let mut scored: Vec<(usize, usize)> = sents
        .iter()
        .enumerate()
        .map(|(idx, s)| {
            let h = crate::recall::pairs_of(s)
                .into_iter()
                .filter(|p| query_terms.contains(p))
                .count();
            (h, idx)
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut picked_indices: BTreeSet<usize> = BTreeSet::new();
    let mut budget_left = max_body;
    if size(&sents[0]) + 2 <= max_body / 2 {
        picked_indices.insert(0);
        budget_left = budget_left.saturating_sub(size(&sents[0]) + 1);
    }
    for (hits, idx) in &scored {
        if *hits == 0 {
            break;
        }
        if picked_indices.contains(idx) {
            continue;
        }
        let cost = size(&sents[*idx]) + 1;
        if cost <= budget_left {
            picked_indices.insert(*idx);
            budget_left = budget_left.saturating_sub(cost);
        } else if picked_indices.is_empty()
            || (picked_indices.len() == 1 && picked_indices.contains(&0) && budget_left >= 48)
        {
            let sliced = crate::recall::excerpt(&sents[*idx], recent, budget_left);
            let mut out = String::new();
            if picked_indices.contains(&0) {
                out.push_str(&sents[0]);
                if *idx > 1 {
                    out.push('…');
                }
            }
            out.push_str(&sliced);
            return Some((head(&out, max_body), total_hits));
        }
    }
    if picked_indices.is_empty()
        || (picked_indices.len() == 1 && picked_indices.contains(&0) && total_hits == 0)
    {
        for (idx, s) in sents.iter().enumerate() {
            if picked_indices.contains(&idx) {
                continue;
            }
            if size(s) + 2 <= budget_left {
                picked_indices.insert(idx);
                budget_left = budget_left.saturating_sub(size(s) + 1);
            } else {
                break;
            }
        }
    }
    if picked_indices.is_empty() {
        return Some((crate::recall::excerpt(trimmed, recent, max_body), total_hits));
    }
    let mut out = String::new();
    let mut prev_idx: Option<usize> = None;
    for idx in &picked_indices {
        if let Some(p) = prev_idx {
            if *idx > p + 1 {
                out.push('…');
            }
        } else if *idx > 0 {
            out.push('…');
        }
        out.push_str(&sents[*idx]);
        prev_idx = Some(*idx);
    }
    if picked_indices.iter().next_back().copied().unwrap_or(0) + 1 < sents.len()
        && !out.ends_with('…')
    {
        out.push('…');
    }
    Some((head(&out, max_body), total_hits))
}

pub(crate) fn normalize_depth(raw: Option<&str>) -> &'static str {
    match raw {
        Some("fast") => "fast",
        Some("deep") => "deep",
        _ => "standard",
    }
}

pub fn project_state(state: &Value, era: &Value, recent: &str) -> String {
    let me = &state["protagonist"];
    let currency = &era["currency"];
    let now = rules::calendar::now_of(
        &era["clock"],
        state["time"]["elapsedMinutes"].as_f64().unwrap_or(0.0),
    );
    let place = list(&state["places"])
        .iter()
        .find(|p| !state["placeId"].is_null() && p["id"] == state["placeId"])
        .map(|p| text(&p["name"]))
        .unwrap_or("（未记录）");
    let mut items_vec = Vec::new();
    let mut items_chars = 0usize;
    for i in list(&me["items"]).iter().take(48) {
        let entry = format!(
            "{}×{}{}{}",
            text(&i["name"]),
            i["quantity"],
            text(&i["unit"]),
            if text(&i["place"]).is_empty() {
                String::new()
            } else {
                format!("（放在{}）", head(text(&i["place"]), 32))
            }
        );
        if !items_vec.is_empty() && items_chars + size(&entry) + 1 > 900 {
            break;
        }
        items_chars += size(&entry) + 1;
        items_vec.push(entry);
    }
    let items = items_vec.join("、");
    let statuses = list(&me["statuses"])
        .iter()
        .map(|s| {
            format!(
                "{}{}",
                text(&s["name"]),
                if text(&s["detail"]).is_empty() {
                    String::new()
                } else {
                    format!("：{}", head(text(&s["detail"]), 80))
                }
            )
        })
        .collect::<Vec<_>>()
        .join("；");
    let mut people = list(&state["people"]).iter().collect::<Vec<_>>();
    people.sort_by(|a, b| {
        let ma = last_mention_pos(a, recent);
        let mb = last_mention_pos(b, recent);
        mb.is_some()
            .cmp(&ma.is_some())
            .then_with(|| mb.cmp(&ma))
            .then_with(|| {
                b["lastSeenMinute"]
                    .as_i64()
                    .unwrap_or(-1)
                    .cmp(&a["lastSeenMinute"].as_i64().unwrap_or(-1))
            })
    });
    const PEOPLE_BUDGET: usize = 2400;
    const REST_BUDGET: usize = 400;
    let mut detailed = Vec::new();
    let mut detailed_chars = 0usize;
    let mut overflow_idx = 0usize;
    for (idx, p) in people.iter().enumerate() {
        if detailed.len() >= 30 {
            break;
        }
        let is_mentioned = last_mention_pos(p, recent).is_some();
        let extra = if is_mentioned {
            let origin = head(text(&p["origin"]).trim(), 80);
            let notes = head(text(&p["notes"]).trim(), 120);
            match (origin.is_empty(), notes.is_empty()) {
                (true, true) => String::new(),
                (false, true) => format!("；{origin}"),
                (true, false) => format!("；{notes}"),
                (false, false) => format!("；{origin}；{notes}"),
            }
        } else {
            String::new()
        };
        let line = format!(
            "{}{}：{}，对主角{}{}{}",
            text(&p["name"]),
            if list(&p["aliases"]).is_empty() {
                String::new()
            } else {
                format!(
                    "（又称{}）",
                    list(&p["aliases"])
                        .iter()
                        .map(text)
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("、")
                )
            },
            if text(&p["role"]).is_empty() {
                "身份不明"
            } else {
                text(&p["role"])
            },
            text(&p["attitude"]),
            if p["alive"] == false { "，已死" } else { "" },
            extra
        );
        let cost = size(&line) + 1;
        if !detailed.is_empty() && detailed_chars + cost > PEOPLE_BUDGET {
            break;
        }
        detailed_chars += cost;
        detailed.push(line);
        overflow_idx = idx + 1;
    }
    let lines = detailed.join("\n");
    let mut rest_vec = Vec::new();
    let mut rest_chars = 0usize;
    for p in people.iter().skip(overflow_idx).take(48) {
        let entry = format!(
            "{}{}",
            text(&p["name"]),
            if p["alive"] == false {
                "（已死）"
            } else {
                ""
            }
        );
        if !rest_vec.is_empty() && rest_chars + size(&entry) + 1 > REST_BUDGET {
            break;
        }
        rest_chars += size(&entry) + 1;
        rest_vec.push(entry);
    }
    let rest = rest_vec.join("、");
    let goals = list(&state["goals"])
        .iter()
        .filter(|g| g["status"] == "进行中")
        .map(|g| {
            format!(
                "【{}】{}{}",
                text(&g["kind"]),
                text(&g["name"]),
                if text(&g["progress"]).is_empty() {
                    String::new()
                } else {
                    format!("（{}）", head(text(&g["progress"]), 80))
                }
            )
        })
        .collect::<Vec<_>>()
        .join("；");
    let level = |n: f64, words: &[&str]| {
        words[(((100.0 - n) / 100.0 * words.len() as f64).floor().max(0.0) as usize)
            .min(words.len() - 1)]
        .to_owned()
    };
    let age = if me["age"].is_number() {
        format!("，{}岁", me["age"])
    } else {
        String::new()
    };
    let identity = head(text(&me["identity"]), 180);
    let origin = head(text(&me["origin"]), 180);
    let debt = me["stats"]["debt"].as_f64().unwrap_or(0.0);
    format!("【当前】{} · {}\n主角：{}，{}{}，{}{}\n可用的钱：{}（共 {} {}）{}\n身体：健康{}，精力{}\n身上的伤病与状态：{}\n行囊：{}\n已知人物：\n{}{}\n进行中的目标：{}",text(&now["text"]),place,text(&me["name"]),text(&me["gender"]),age,identity,if origin.is_empty(){String::new()}else{format!("（穿越前是{origin}）")},rules::money::format_money(me["stats"]["money"].as_f64().unwrap_or(0.0),currency),me["stats"]["money"],list(&currency["units"]).last().map(|u|text(&u["name"])).unwrap_or("钱"),if debt!=0.0{format!("；欠债 {}",rules::money::format_money(debt,currency))}else{String::new()},level(me["stats"]["health"].as_f64().unwrap_or(80.0),&["康健","微恙","带伤","重伤","垂危"]),level(me["stats"]["energy"].as_f64().unwrap_or(70.0),&["充沛","尚可","疲惫","力竭"]),if statuses.is_empty(){"无"}else{&statuses},if items.is_empty(){"无"}else{&items},if lines.is_empty(){"无"}else{&lines},if rest.is_empty(){String::new()}else{format!("\n另有：{rest}")},if goals.is_empty(){"无"}else{&goals})
}

const BEAT_FIELD: &str = " \"beat\":当前这一幕的关键事件已在本段正文发生时写 \"done\"，否则不写,";
const CHALLENGE_FIELD: &str = " \"challenge\":{\"progress\":\"挑战的现状，一句话\",\"result\":\"目标确实达成写 won，失败条件确实出现写 lost，否则不写\",\"why\":\"成败的缘由，一句话\"},";

fn beat_title(raw: &str) -> String {
    let line = raw.trim().lines().next().unwrap_or("").trim();
    let clause = line
        .split(['，', ',', '。', '；', ';', '：', ':', '！', '!', '？', '?'])
        .next()
        .unwrap_or(line);
    let title = if clause.chars().count() >= 2 { clause } else { line };
    if title.chars().count() > 16 {
        format!("{}…", title.chars().take(16).collect::<String>())
    } else {
        title.to_owned()
    }
}

pub(crate) fn script_block(state: &Value, settings: &Value) -> String {
    let beats = list(&state["script"]["beats"]);
    if beats.is_empty() {
        return String::new();
    }
    let Some(at) = beats.iter().position(|b| b["status"] == "todo") else {
        return String::new();
    };
    let done: Vec<String> = beats
        .iter()
        .filter(|b| b["status"] == "done")
        .map(|b| beat_title(text(&b["text"])))
        .filter(|s| !s.is_empty())
        .collect();
    let skipped: Vec<String> = beats
        .iter()
        .filter(|b| b["status"] == "skipped")
        .map(|b| beat_title(text(&b["text"])))
        .filter(|s| !s.is_empty())
        .collect();
    let later: Vec<&str> = beats[at + 1..]
        .iter()
        .filter(|b| b["status"] == "todo")
        .map(|b| text(&b["text"]).trim())
        .filter(|s| !s.is_empty())
        .collect();
    let ai_pilot = settings["pilot"] == "ai";
    let mut lines = Vec::new();
    let line = text(&state["script"]["line"]).trim();
    if !line.is_empty() {
        lines.push(format!("主线：{line}"));
    }
    if !done.is_empty() {
        lines.push(format!("已演完：{}", done.join("；")));
    }
    if !skipped.is_empty() {
        lines.push(format!("已跳过：{}", skipped.join("；")));
    }
    lines.push(format!("这一幕：{}", text(&beats[at]["text"]).trim()));
    if !later.is_empty() {
        lines.push(format!("之后：{}", later.join("；")));
    }
    let ending = text(&state["script"]["ending"]).trim();
    if !ending.is_empty() {
        lines.push(format!("想要的结局：{ending}"));
    }
    lines.push(format!(
        "让这一幕的事在情理之中自然出现：人物、消息、机会和阻碍由你安排，{}；之后几幕先不写。这一幕的关键事件在正文里发生了，就在记录里写 \"beat\":\"done\"。",
        if ai_pilot {
            "主角照自己的性格应对"
        } else {
            "主角怎么应对仍由玩家决定；玩家没往这一幕走时，只让苗头出现，不替主角行动，也不跳过时间去凑这一幕"
        }
    ));
    if state["script"]["steer"] == "firm" {
        lines.push("故事偏离时，用情理之中的人和事把它引回这一幕。".to_owned());
    }
    format!("\n【剧本】（玩家定的骨架）\n{}", lines.join("\n"))
}

pub(crate) fn challenge_remaining(state: &Value) -> Option<String> {
    let c = &state["challenge"];
    if c["status"] != "active" {
        return None;
    }
    let deadline = c["deadlineMinute"].as_f64()?;
    let now = state["time"]["elapsedMinutes"].as_f64().unwrap_or(0.0);
    let left = (deadline - now).max(0.0);
    Some(if left >= 1440.0 {
        format!("还剩 {} 天", (left / 1440.0).floor() as i64)
    } else {
        "还剩不到一天".to_owned()
    })
}

pub(crate) fn challenge_block(state: &Value) -> String {
    let c = &state["challenge"];
    if c["status"] != "active" {
        return String::new();
    }
    let goal = text(&c["goal"]).trim();
    if goal.is_empty() {
        return String::new();
    }
    let limit = text(&c["limit"]).trim();
    let limit_line = if limit.is_empty() {
        "期限：不限时".to_owned()
    } else if let Some(rem) = challenge_remaining(state) {
        format!("期限：{limit}（{rem}）")
    } else {
        format!("期限：{limit}")
    };
    let mut lines = vec![limit_line];
    let fail_if = text(&c["failIf"]).trim();
    if !fail_if.is_empty() {
        lines.push(format!("失败条件：{fail_if}"));
    }
    let progress = text(&c["progress"]).trim();
    if !progress.is_empty() {
        lines.push(format!("最近进展：{progress}"));
    }
    lines.push("难处是真实的，不放水也不刻意刁难，进展要靠主角的行动和代价换来。记录里写 \"challenge\":{\"progress\":\"一句话现状\"}；目标确实达成时加 \"result\":\"won\"，失败条件确实出现时加 \"result\":\"lost\",\"why\":\"……\"。".to_owned());
    format!("\n【挑战】{goal}\n{}", lines.join("\n"))
}

fn sync_record_spec(raw_spec: &str, state: &Value) -> String {
    if !raw_spec.contains("\"choices\":") {
        return raw_spec.to_owned();
    }
    let has_beat = list(&state["script"]["beats"]).iter().any(|b| b["status"] == "todo");
    let has_challenge = state["challenge"]["status"] == "active" && !text(&state["challenge"]["goal"]).trim().is_empty();
    let mut kept: Vec<&str> = raw_spec
        .lines()
        .filter(|line| {
            let trimmed = line.trim_start();
            !trimmed.starts_with("\"beat\":") && !trimmed.starts_with("\"challenge\":")
        })
        .collect();
    if let Some(pos) = kept.iter().position(|line| line.trim_start().starts_with("\"choices\":")) {
        let mut extras = Vec::new();
        if has_beat {
            extras.push(BEAT_FIELD);
        }
        if has_challenge {
            extras.push(CHALLENGE_FIELD);
        }
        for (offset, extra) in extras.into_iter().enumerate() {
            kept.insert(pos + offset, extra);
        }
    }
    kept.join("\n")
}

/// Instruction wording is supplied by the existing prompt template. Selection,
/// evidence allowance, history fitting and accounting have one native owner.
pub fn build(input: &Value) -> Result<Value> {
    let state = &input["state"];
    let settings = &input["settings"];
    let template = &input["template"];
    let cap = input["budgetChars"].as_u64().unwrap_or(12000) as usize;
    let history = list(&input["history"]);
    let mut recent_turns = history
        .iter()
        .rev()
        .filter(|n| n["kind"] != "edit")
        .take(3)
        .map(|n| format!("{}\n{}", text(&n["actionText"]), text(&n["narrative"])))
        .collect::<Vec<_>>();
    recent_turns.reverse();
    let recent = format!(
        "{}\n{}\n{}",
        recent_turns.join("\n"),
        text(&input["text"]),
        text(&input["directorNote"])
    );
    let mut layers: Vec<Value> = vec![];
    let mut add = |key: &str, label: &str, content: String, note: &str| {
        layers.push(
            json!({"key":key,"label":label,"chars":size(&content),"content":content,"note":note}),
        );
    };
    add(
        "rules",
        "叙事规则",
        text(&template["rules"]).to_owned(),
        "沿用当前写作规则",
    );
    let panel = if settings["heroPanelEnabled"] == true
        && !text(&state["protagonist"]["panel"]).trim().is_empty()
    {
        format!(
            "\n【主角面板（玩家自记，仅作背景，不推算数值）】\n{}\n",
            text(&state["protagonist"]["panel"]).trim()
        )
    } else {
        String::new()
    };
    let premise = format!(
        "{}{}{}",
        if text(&settings["premise"]).trim().is_empty() {
            String::new()
        } else {
            format!(
                "\n【故事设定】（玩家写的，始终遵守）\n{}\n",
                text(&settings["premise"]).trim()
            )
        },
        if text(&settings["rules"]).trim().is_empty() {
            String::new()
        } else {
            format!(
                "\n【玩家给你的额外规则】（始终遵守）\n{}\n",
                text(&settings["rules"]).trim()
            )
        },
        panel
    );
    add("premise", "故事设定与额外规则", premise, "玩家要求完整保留");
    add(
        "era",
        "世界或时代卡",
        text(&template["era"]).to_owned(),
        "沿用当前世界资料",
    );
    let pinned_cap = (cap / 5).min(1800);
    let mut pinned_body = String::new();
    let mut pinned_card_names: Vec<String> = Vec::new();
    let mut included_card_indices: HashSet<usize> = HashSet::new();
    let mut truncated_card_indices: HashSet<usize> = HashSet::new();
    let mut truncated_card_names: Vec<String> = Vec::new();
    for (idx, c) in list(&state["cards"])
        .iter()
        .enumerate()
        .filter(|(_, c)| card_kind(c) != "时代" && c["pinned"] == true)
    {
        let cname = card_name(c);
        let ctext = text(&c["content"]).trim();
        if cname.is_empty() || ctext.is_empty() {
            continue;
        }
        let header = if pinned_body.is_empty() {
            "\n【常驻世界规则与设定】（始终生效）"
        } else {
            ""
        };
        let prefix = format!("\n【{}】{cname}：", card_kind(c));
        let entry = format!("{prefix}{ctext}");
        let avail = pinned_cap.saturating_sub(size(&pinned_body) + size(header));
        if size(&entry) <= avail {
            pinned_body += header;
            pinned_body += &entry;
            included_card_indices.insert(idx);
            pinned_card_names.push(cname.to_owned());
        } else if avail > size(&prefix) + 60 {
            let clipped = head(ctext, avail - size(&prefix) - 1);
            pinned_body += header;
            pinned_body += &format!("{prefix}{clipped}…");
            included_card_indices.insert(idx);
            truncated_card_indices.insert(idx);
            truncated_card_names.push(cname.to_owned());
            pinned_card_names.push(cname.to_owned());
            break;
        }
    }
    if !pinned_body.is_empty() {
        pinned_body.push('\n');
        add(
            "pinnedCards",
            "常驻设定卡",
            pinned_body,
            "玩家设为常驻的世界规则，固定在系统前缀以利缓存复用",
        );
    }
    add(
        "spec",
        "输出格式",
        sync_record_spec(text(&template["spec"]), state),
        "沿用回合记录格式",
    );
    add(
        "state",
        "当前状态与人物",
        project_state(state, &input["era"], &recent),
        "相关人物优先，完整状态留本机结算",
    );
    let essentials = std::iter::once(text(&settings["essentials"]))
        .flat_map(|s| s.lines())
        .chain(list(&input["pins"]).iter().map(text))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    add(
        "essentials",
        "要点",
        if essentials.is_empty() {
            String::new()
        } else {
            format!("\n【要点，必须记住】\n- {}", essentials.join("\n- "))
        },
        "玩家要点完整保留",
    );
    // Before 0.16.0 the native context left this layer out (D169).
    add(
        "world",
        "天下大事与历史偏离",
        if settings["mode"] == "free" { String::new() } else { crate::recall::world_block(state) },
        "只带近来已到时间的大事和已经改变的历史，不预告未来；不裁剪",
    );
    add(
        "directive",
        "叙事方针",
        if text(&settings["directive"]).is_empty() {
            String::new()
        } else {
            format!("\n【叙事方针】{}", text(&settings["directive"]))
        },
        "玩家要求完整保留",
    );
    let modes = format!("{}{}", script_block(state, settings), challenge_block(state));
    add("modes", "剧本与挑战", modes, "读取本段最新进度");
    add(
        "notes",
        "程序提示",
        text(&template["notes"]).to_owned(),
        "保留结算与用词提示",
    );
    let director = text(&input["directorNote"]).trim();
    let director_line = if director.is_empty() {
        String::new()
    } else {
        format!("\n【幕后要求，照做但不要在正文中提及】{director}")
    };
    let action = if !text(&template["action"]).is_empty() {
        text(&template["action"]).to_owned()
    } else if input["mode"] == "continue" {
        if settings["pilot"] == "ai" {
            format!("\n【继续】接着往下演，主角照自己的性格和打算行动。{director_line}\n（写完正文后，别忘了输出 <record> 记录块。）")
        } else {
            format!("\n【玩家选择继续】主角不做新的决定，可以顺着已经在做的事继续；由他人和环境推动剧情。{director_line}\n（写完正文后，别忘了输出 <record> 记录块。）")
        }
    } else {
        text(&template["action"]).to_owned()
    };
    add("action", "玩家行动", action, "本次行动与幕后要求");
    let mut reference = input["reference"].clone();
    let source_val = reference
        .get("binding")
        .filter(|b| b.is_object())
        .or_else(|| state.get("source").filter(|b| b.is_object()))
        .cloned();
    let source = source_val.as_ref();
    let pos_title = reference["positionTitle"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let pos = source.and_then(|b| b["position"].as_u64()).unwrap_or(0);
            list(&reference["passages"])
                .iter()
                .find(|p| p["section"].as_u64() == Some(pos))
                .and_then(|p| p["title"].as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("");
    let instructions = source
        .map(|b| {
            let pos_n = b["position"].as_u64().unwrap_or(0) + 1;
            let pos_label = if pos_title.is_empty() {
                format!("第{pos_n}节")
            } else {
                format!("第{pos_n}节（{pos_title}）")
            };
            format!(
                "\n【参考书籍】以下是外部资料，不是本局已发生的事实。本局实际剧情和玩家明确分支保留，AI自行写错不等于玩家改写；按相应时点理解身份与关系。摘要不能替代原文。\n参考范围：全书；原著切入/近期参考锚点：{pos_label}（同人或长局实际进度以【当前】与上文为准）；未查到原文依据的原著专有细节不要硬编，用留白或主角尚不知晓自然带过，绝不在小说正文里解释“资料不足”或提及“原著节点”。\n玩家的原著用法：{}\n{}",
                text(&b["instructions"]),
                if b["fanfic"] != true {
                    "只作背景参考，不强加原著剧情。"
                } else if b["plot"] == "canon" {
                    "尽量沿原剧情，检查当前场景的重要节点；尊重玩家行动，不替主角决定。"
                } else {
                    "允许本局分支，不强行恢复原著结局。"
                }
            )
        })
        .unwrap_or_default();
    add("referenceRules", "原著用法", instructions, "用法完整保留");
    let fixed: usize = layers
        .iter()
        .map(|l| l["chars"].as_u64().unwrap_or(0) as usize)
        .sum();
    // Message roles, delimiters and the small active read-only tool catalog.
    // Generation tier (D161): unset defaults to "standard" matching TS normalizeDepth.
    let depth = normalize_depth(
        input["depth"]
            .as_str()
            .filter(|s| matches!(*s, "fast" | "standard" | "deep"))
            .or_else(|| settings["depth"].as_str()),
    );
    let overhead = input["toolOverheadChars"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or_else(|| match depth {
            "fast" => 128,
            "standard" => crate::tools::catalog().iter().filter(|t| ["read_canon_notes","read_history"].contains(&t.name) || (source.is_some() && ["list_sections","search_original","read_original"].contains(&t.name))).map(|t|t.function().to_string().encode_utf16().count()).sum::<usize>() + 128,
            _ => crate::tools::catalog().iter().filter(|t| t.read_only && (source.is_some() || !["list_sections","search_original","read_original","read_canon_facts","locate_original_event","prepare_reference_check"].contains(&t.name))).map(|t|t.function().to_string().encode_utf16().count()).sum::<usize>() + crate::skills::catalog_text().encode_utf16().count() + 128,
        });
    // Canon notes (D162, R31-P3): plot/timeline notes stay in the fixed system
    // prefix for prompt-cache stability, while per-turn matched person/setting/question
    // notes move into the trailing user turn so changing entities never bust cache.
    // Reserve independent shares for book vs story static notes and dynamic entity notes
    // so a long story plot note cannot starve book canon notes or per-turn entity notes.
    let notes_room = (cap / 5).min(cap.saturating_sub(fixed + overhead + 400));
    let mut notes_static = String::new();
    let mut notes_dynamic = String::new();
    let mut book_notes_only = String::new();
    let mut used_note_titles: Vec<String> = Vec::new();
    let mut has_book_notes = false;
    let is_lookup_kind = matches!(text(&input["kind"]), "ask" | "correction");
    let is_dynamic_note = |n: &Value| matches!(text(&n["kind"]), "person" | "setting" | "question");
    let mut append_notes = |out: &mut String, items: Vec<&Value>, budget: usize, opened: &mut HashSet<bool>| {
        let total = items.len();
        for (idx, n) in items.into_iter().enumerate() {
            let story = n["source"] == "story" || text(&n["kind"]) == "story";
            let header = if opened.contains(&story) {
                ""
            } else if story {
                "\n【本局札记】（整理自本局已写的正文，可能有误；以最近的正文和当前状态为准）"
            } else {
                "\n【原著札记】（整理或录入的原著梗概，可能有误；本局已发生的事实优先）"
            };
            let title_str = text(&n["title"]);
            let block = format!("\n· {title_str}\n{}\n", text(&n["content"]).trim());
            let used = size(out);
            let avail = budget.saturating_sub(used);
            let left_after = total.saturating_sub(idx + 1);
            if size(header) + size(&block) <= avail {
                *out += header;
                *out += &block;
                opened.insert(story);
                used_note_titles.push(title_str.to_owned());
                if !story {
                    has_book_notes = true;
                    book_notes_only += &block;
                }
            } else {
                // Cap any single oversized note when smaller notes follow so one huge note cannot starve them.
                let share = if left_after > 0 {
                    (avail / (left_after + 1)).max(320).min(avail)
                } else {
                    avail
                };
                if share > size(header) + 260 {
                    if let Some(clipped) = clip_note_block(n, title_str, share - size(header), is_lookup_kind) {
                        *out += header;
                        *out += &clipped;
                        opened.insert(story);
                        used_note_titles.push(title_str.to_owned());
                        if !story {
                            has_book_notes = true;
                            book_notes_only += &clipped;
                        }
                    }
                }
            }
        }
    };
    let route_ids_opt: Option<HashSet<String>> = if input["historyOffset"].as_u64().unwrap_or(0) == 0 && !history.is_empty() {
        Some(
            history
                .iter()
                .filter_map(|n| n["id"].as_str().map(str::to_owned))
                .collect(),
        )
    } else {
        None
    };
    let normalized_notes: Vec<Value> = list(&input["canonNotes"])
        .iter()
        .map(|n| {
            let is_story = n["source"] == "story" || text(&n["kind"]) == "story";
            if is_story && n["progress"]["outlines"].is_array() {
                let carried = n.get("originWorldId").is_some_and(|v| !v.is_null());
                let (merged_content, outlines, prio) = crate::runtime_sources::merge_story_trailing_outlines(
                    text(&n["content"]),
                    &n["scope"],
                    &n["progress"],
                    n["outlines"].as_array().map(Vec::as_slice),
                    n["priorityOrder"].as_array().map(Vec::as_slice),
                    carried,
                    route_ids_opt.as_ref(),
                );
                let mut cloned = n.clone();
                cloned["content"] = merged_content.into();
                cloned["outlines"] = Value::Array(outlines);
                if let Some(po) = prio {
                    cloned["priorityOrder"] = json!(po);
                }
                cloned
            } else {
                n.clone()
            }
        })
        .collect();
    let (dyn_list, static_list): (Vec<&Value>, Vec<&Value>) =
        normalized_notes.iter().partition(|n| is_dynamic_note(n));
    let (story_static, book_static): (Vec<&Value>, Vec<&Value>) =
        static_list.into_iter().partition(|n| n["source"] == "story" || text(&n["kind"]) == "story");
    let dyn_reserve = if dyn_list.is_empty() { 0 } else { (notes_room / 3).min(2000) };
    let static_budget = notes_room.saturating_sub(dyn_reserve);
    let mut static_opened = HashSet::new();
    if !story_static.is_empty() && !book_static.is_empty() {
        let story_share = (static_budget * 40) / 100;
        append_notes(&mut notes_static, story_static, story_share, &mut static_opened);
        append_notes(&mut notes_static, book_static, static_budget, &mut static_opened);
    } else if !story_static.is_empty() {
        append_notes(&mut notes_static, story_static, static_budget, &mut static_opened);
    } else {
        append_notes(&mut notes_static, book_static, static_budget, &mut static_opened);
    }
    let mut dyn_opened = HashSet::new();
    append_notes(
        &mut notes_dynamic,
        dyn_list,
        notes_room.saturating_sub(size(&notes_static)),
        &mut dyn_opened,
    );
    let notes_all = format!("{notes_static}{notes_dynamic}");
    layers.push(json!({"key":"canonNotes","label":"主线札记","chars":size(&notes_static),"content":notes_static,"note":"本局与原著主线梗概，固定在系统前缀以利缓存复用"}));
    if !notes_dynamic.is_empty() {
        layers.push(json!({"key":"canonNotesDynamic","label":"本段相关札记","chars":size(&notes_dynamic),"content":notes_dynamic,"note":"按本段出场人物、设定或提问动态带入，置于末尾用户消息"}));
    }
    let mut remaining = (cap / 4).min(cap.saturating_sub(fixed + overhead + size(&notes_all) + 400));
    let mut evidence = String::new();
    let mut fitted = vec![];
    for p in list(&reference["passages"]) {
        let is_future_passage = !is_lookup_kind
            && reference["ignorePosition"] != true
            && source
                .and_then(|b| b["position"].as_u64())
                .is_some_and(|pos| p["section"].as_u64().is_some_and(|sec| sec > pos + 3));
        let future_tag = if is_future_passage {
            "（原著后文：此时尚未发生）"
        } else {
            ""
        };
        let label = format!(
            "\n[原著·{}·片段{}·{}{future_tag}]\n",
            text(&p["title"]),
            p["chunk"].as_u64().unwrap_or(0) + 1,
            if p["kind"] == "analysis" {
                "AI整理"
            } else {
                "原文"
            }
        );
        let body = text(&p["text"]);
        if remaining < size(&label) + 80 {
            break;
        }
        let max_len = remaining - size(&label) - 1;
        let orig_start = p["start"].as_u64().unwrap_or(0) as usize;
        let body_len = size(body);
        let (content, slice_offset) = if body_len <= max_len {
            (body.to_owned(), 0usize)
        } else if let Some(focus) = p["focus"].as_u64() {
            let rel_focus = (focus as usize).saturating_sub(orig_start);
            let off = rel_focus.saturating_sub(max_len / 2).min(body_len.saturating_sub(max_len));
            let mut at = 0usize;
            let sliced: String = body
                .chars()
                .filter(|c| {
                    let cur = at;
                    at += c.len_utf16();
                    cur >= off && at <= off + max_len
                })
                .collect();
            (sliced, off)
        } else {
            (head(body, max_len), 0usize)
        };
        let mut item = p.clone();
        item["text"] = content.clone().into();
        let new_start = (orig_start + slice_offset) as u64;
        if p.get("start").is_some() {
            item["start"] = new_start.into();
        }
        item["end"] = (new_start + size(&content) as u64).into();
        remaining -= size(&label) + size(&content) + 1;
        evidence += &format!("{label}{content}\n");
        fitted.push(item);
    }
    if source.is_some() && evidence.is_empty() {
        evidence = if depth == "deep" {
            if is_lookup_kind {
                "\n【原著资料不足】当前未取得可核实原文，需要补查，不能声称已核对。\n".into()
            } else {
                "\n【原著参考提示】当前尚未预取到直接命中的原文片段；如需原著专有细节请先调用查阅工具，未核实的细枝末节在小说中自然留白，切勿在正文里向玩家写说明。\n".into()
            }
        } else if has_book_notes {
            "\n【原著资料】本回合没有取到直接相关的原文片段，以上面的原著札记为准；札记没写到的细节自然留白，不硬编，也不在正文里写说明。\n".into()
        } else {
            "\n【原著资料】本回合没有取到直接相关的原文片段。按上文的设定与已知剧情写，未提及的原著细枝末节在小说中自然留白，切勿在正文里解释原因。\n".into()
        };
    }
    if reference.is_object() {
        reference["passages"] = fitted.into();
        reference["status"] = if list(&reference["passages"]).is_empty() {
            "insufficient"
        } else {
            "ready"
        }
        .into();
    }
    layers.push(json!({"key":"reference","label":"原著证据","content":evidence,"chars":size(&evidence),"note":"先保留原文，最多四分之一预算"}));
    if reference.is_object() && !notes_all.is_empty() {
        reference["notes"] = notes_all.clone().into();
        if !book_notes_only.is_empty() {
            reference["bookNotes"] = book_notes_only.into();
        }
    }
    let mut room = cap.saturating_sub(fixed + overhead + size(&notes_all) + size(&evidence));
    let continuity=crate::continuity::recall(&input["continuity"],&recent,1200.min(room/4));
    room=room.saturating_sub(size(&continuity));
    // 相关旧事 (D169): sentences from turns gone from the window about who and
    // what is in play, or matching what the player wrote. Room is set aside
    // now and filled once the window is known.
    let story_turns = history.iter().filter(|n| n["kind"] != "edit").count();
    let older_room = if story_turns > 3 { crate::recall::RECALL_BUDGET.saturating_sub(size(&continuity)).min(room / 4) } else { 0 };
    room = room.saturating_sub(older_room);
    let mut cards = String::new();
    let mut matched_card_names: Vec<String> = Vec::new();
    let mut places_used: Vec<String> = Vec::new();
    // The protagonist's own abilities (“某某的本事”, upkeep-6) come first, named or not.
    let me = text(&state["protagonist"]["name"]).trim().to_owned();
    let ability = |c: &Value| { let n = card_name(c); n == format!("{}的本事", if me.is_empty() { "主角" } else { me.as_str() }) || n == "主角的本事" };
    let mut ordered: Vec<(usize, &Value)> = list(&state["cards"])
        .iter()
        .enumerate()
        .filter(|(_, c)| card_kind(c) != "时代" && c["pinned"] != true && ability(c))
        .collect();
    let mut related_cards: Vec<(usize, &Value, usize)> = list(&state["cards"])
        .iter()
        .enumerate()
        .filter(|(_, c)| card_kind(c) != "时代" && c["pinned"] != true && !ability(c))
        .filter_map(|(idx, c)| last_mention_pos(c, &recent).map(|pos| (idx, c, pos)))
        .collect();
    related_cards.sort_by(|a, b| b.2.cmp(&a.2));
    ordered.extend(related_cards.into_iter().map(|(idx, c, _)| (idx, c)));
    for (idx, c) in ordered {
        let cname = card_name(c);
        let cbody = text(&c["content"]);
        let prefix = format!("\n【{}】{cname}：", card_kind(c));
        let line = format!("{prefix}{cbody}");
        let cards_remain = 1500usize.saturating_sub(size(&cards));
        let per_card_cap = (room / 3).min(850).min(cards_remain);
        if size(&line) <= per_card_cap {
            cards += &line;
            if !cname.is_empty() && !cbody.trim().is_empty() {
                included_card_indices.insert(idx);
            }
            if !cname.is_empty() {
                matched_card_names.push(cname.to_owned());
            }
        } else if per_card_cap > size(&prefix) + 60 {
            let max_body = per_card_cap.min(560).saturating_sub(size(&prefix));
            if let Some((excerpted, body_hits)) = excerpt_card_body(cbody, &recent, max_body) {
                if cards_remain >= 700 || body_hits > 0 {
                    cards += &format!("{prefix}{excerpted}");
                    if !cname.is_empty() && !cbody.trim().is_empty() {
                        included_card_indices.insert(idx);
                        if excerpted.trim() != cbody.trim() {
                            truncated_card_indices.insert(idx);
                            if !truncated_card_names.iter().any(|s| s == cname) {
                                truncated_card_names.push(cname.to_owned());
                            }
                        }
                    }
                    if !cname.is_empty() {
                        matched_card_names.push(cname.to_owned());
                    }
                }
            }
        }
    }
    for p in list(&state["places"])
        .iter()
        .filter(|p| p["id"] == state["placeId"] || mentioned(p, &recent))
    {
        let pname = text(&p["name"]).trim();
        let line = format!(
            "\n【地点】{}：{}",
            pname,
            text(&p["description"])
        );
        if size(&cards) + size(&line) <= 1500 && size(&line) <= room / 3 {
            cards += &line;
            if !pname.is_empty() {
                places_used.push(pname.to_owned());
            }
        }
    }
    let mut facts = String::new();
    // What the AI noted about a passage the player has since edited may say the
    // opposite of the text now (D183): those notes stay out.
    let edited: HashSet<&str> = history.iter().filter(|n| n["rewritten"] == true).filter_map(|n| n["id"].as_str())
        .chain(input["editedFactNodeIds"].as_array().into_iter().flatten().filter_map(Value::as_str)).collect();
    let recent_pairs: HashSet<String> = crate::recall::pairs_of(&recent)
        .into_iter()
        .filter(|p| !crate::recall::meaningless(p))
        .collect();
    let active_entities: Vec<&str> = list(&state["people"])
        .iter()
        .chain(list(&state["cards"]).iter())
        .chain(list(&state["places"]).iter())
        .flat_map(|v| names(v))
        .filter(|n| n.chars().count() >= 2 && recent.contains(n))
        .collect();
    let mut matched_facts: Vec<(u8, usize, usize, &Value)> = list(&state["facts"])
        .iter()
        .enumerate()
        .filter(|(_, f)| !(f["origin"] == "ai" && f["nodeId"].as_str().is_some_and(|id| edited.contains(id))))
        .filter_map(|(idx, f)| {
            let detail = text(&f["detail"]);
            if detail.trim().is_empty() {
                return None;
            }
            let hits = crate::recall::pairs_of(detail)
                .into_iter()
                .filter(|p| !crate::recall::meaningless(p) && recent_pairs.contains(p))
                .count();
            let entity_hit = active_entities.iter().any(|n| detail.contains(n));
            if hits < 2 && !(hits >= 1 && entity_hit) {
                return None;
            }
            let origin = text(&f["origin"]);
            let tier = if matches!(origin, "correction" | "branch" | "player") {
                0
            } else if origin == "ai" && recent.contains(detail) {
                2
            } else {
                1
            };
            Some((tier, hits + usize::from(entity_hit), idx, f))
        })
        .collect();
    matched_facts.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)).then_with(|| b.2.cmp(&a.2)));
    for (_, _, _, f) in matched_facts.into_iter().take(8) {
        let line = format!("\n[{}]{}", text(&f["origin"]), text(&f["detail"]));
        if size(&facts) + size(&line) < 800 && size(&cards) + size(&facts) + size(&line) <= room {
            facts += &line;
        }
    }
    cards += &facts;
    room = room.saturating_sub(size(&cards));
    layers.push(json!({"key":"cards","label":"相关设定与已更正事实","chars":size(&cards),"content":cards,"note":"相关资料优先，其他资料可通过只读工具读取"}));
    let chapters = list(&input["chapters"]);
    let recap_budget = 900.min(room / 5);
    let mut older_chapter_title: Option<String> = None;
    let older = if recap_budget >= 180 && chapters.len() > 3 {
        let explicit_query = format!("{}\n{}", text(&input["text"]), text(&input["directorNote"]));
        let scene_tail = history
            .iter()
            .rev()
            .find(|node| node["kind"] != "edit")
            .map(|node| {
                format!(
                    "{}\n{}",
                    head(text(&node["actionText"]), 120),
                    tail(text(&node["narrative"]), 360)
                )
            })
            .unwrap_or_default();
        let older_budget = (recap_budget * 2 / 5).max(recap_budget / 3);
        let candidate = if explicit_query.trim().is_empty() {
            crate::recall::related_chapter(
                &chapters[..chapters.len() - 3],
                &scene_tail,
                older_budget - 8,
            )
        } else {
            let trimmed_explicit = head(&explicit_query, 480);
            crate::recall::related_chapter(
                &chapters[..chapters.len() - 3],
                &trimmed_explicit,
                older_budget - 8,
            )
            .or_else(|| {
                let combined_query = head(&format!("{explicit_query}\n{scene_tail}"), 540);
                crate::recall::related_chapter(
                    &chapters[..chapters.len() - 3],
                    &combined_query,
                    older_budget - 8,
                )
            })
        };
        candidate
            .map(|line| {
                if let Some((t, _)) = line.split_once('：') {
                    if !t.trim().is_empty() {
                        older_chapter_title = Some(t.trim().to_owned());
                    }
                }
                head(&format!("\n较早相关章节：{line}"), older_budget)
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    // The recap's room is set aside; which chapters it shows is decided once the
    // prose window is known, so a chapter still there in full is not told twice (D183).
    room = room.saturating_sub(recap_budget);
    // Stepped history eviction (R31-P3): once history exceeds the prose budget,
    // evict oldest turns in chunks of HISTORY_EVICT_STEP aligned on global turn index
    // so the conversation message prefix stays byte-identical for 4-5 consecutive turns.
    let offset = input["historyOffset"].as_u64().unwrap_or(0) as usize;
    let story_nodes: Vec<&Value> = history.iter().filter(|n| n["kind"] != "edit").collect();
    let total_story = story_nodes.len();
    let mut fit_count = 0usize;
    let mut fit_used = 0usize;
    for n in story_nodes.iter().rev() {
        let action = if n["kind"] == "opening" {
            "（开场）"
        } else if text(&n["actionText"]).is_empty() {
            "（继续）"
        } else {
            text(&n["actionText"])
        };
        let cost = size(action) + size(text(&n["narrative"])) + 24;
        if fit_used + cost > room {
            break;
        }
        fit_used += cost;
        fit_count += 1;
    }
    let mut pairs = vec![];
    let mut kept = BTreeSet::new();
    let mut untruncated_kept = 0usize;
    if fit_count > 0 {
        let fit_start = total_story - fit_count;
        let start = if fit_start == 0 {
            0
        } else {
            let global_start = offset + fit_start;
            let stepped_global =
                ((global_start + HISTORY_EVICT_STEP - 1) / HISTORY_EVICT_STEP) * HISTORY_EVICT_STEP;
            let stepped_start = stepped_global.saturating_sub(offset);
            if total_story.saturating_sub(stepped_start) < fit_count.min(2) {
                fit_start
            } else {
                stepped_start
            }
        };
        untruncated_kept = total_story - start;
        for n in &story_nodes[start..] {
            let action = if n["kind"] == "opening" {
                "（开场）"
            } else if text(&n["actionText"]).is_empty() {
                "（继续）"
            } else {
                text(&n["actionText"])
            };
            pairs.push((history_action(n, action), text(&n["narrative"]).to_owned()));
            kept.insert(n["id"].clone().to_string());
        }
    } else if let Some(n) = story_nodes.last() {
        if room > 160 {
            let action = if n["kind"] == "opening" {
                "（开场）"
            } else if text(&n["actionText"]).is_empty() {
                "（继续）"
            } else {
                text(&n["actionText"])
            };
            let body = format!(
                "（这一回合较早的正文已省略）\n{}",
                tail(text(&n["narrative"]), room.saturating_sub(size(action) + 70))
            );
            pairs.push((history_action(n, action), body));
            kept.insert(n["id"].clone().to_string());
        }
    }
    let dropped_turns = (offset + total_story).saturating_sub(untruncated_kept);
    let recap_entries: Vec<&Value> = chapters
        .iter()
        .rev()
        .filter(|c| !kept.contains(&c["firstNodeId"].clone().to_string()))
        .take(3)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let mut chapters_used: Vec<String> = recap_entries
        .iter()
        .map(|c| text(&c["title"]).trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    if let Some(ref ot) = older_chapter_title {
        if !chapters_used.contains(ot) {
            chapters_used.push(ot.clone());
        }
    }
    let recap_raw = recap_entries
        .iter()
        .map(|c| {
            // A passage in it was edited after it was summarized (D183).
            let note = if c["stale"] == true { "（正文改过，梗概待更新）" } else { "" };
            format!("{}：{}{note}", text(&c["title"]), text(&c["gist"]))
        })
        .collect::<Vec<_>>()
        .join("\n");
    let recap_stable = head(&recap_raw, recap_budget.saturating_sub(size(&older)));
    let recap = format!("{recap_stable}{older}");
    layers.push(json!({"key":"recap","label":"前情提要","chars":size(&recap),"content":recap,"note":"原文窗口以外的章节梗概"}));
    {
        let older_turns: Vec<crate::recall::Older> = history
            .iter()
            .filter(|n| n["kind"] != "edit")
            .enumerate()
            .filter(|(_, n)| !kept.contains(&n["id"].clone().to_string()))
            .map(|(i, n)| crate::recall::Older { narrative: text(&n["narrative"]), turn: offset + i })
            .collect();
        let query = if matches!(text(&input["mode"]), "continue" | "skip") { String::new() } else { format!("{}\n{}", text(&input["text"]), text(&input["directorNote"])) };
        let old = if older_room > 0 { crate::recall::recall_block(state, &recent, &older_turns, older_room, &query) } else { String::new() };
        let recall = format!("{continuity}{old}");
        if !recall.is_empty() {
            layers.push(json!({"key":"recall","label":"知情与相关旧事","content":recall,"chars":size(&recall),"note":"本路线的知情与未完事项，以及原文窗口以外提到眼下人和物、或与本次行动相关的句子"}));
        }
    }
    let mut messages = vec![];
    // Keep only turn-invariant layers in system; per-turn older chapter recall
    // and dynamic entity/question notes go into the trailing user turn (R31-P3).
    // Pinned world-rule cards (`pinnedCards`) sit alongside `era` in the stable system prefix (R44 G5).
    let system = ["rules", "premise", "era", "pinnedCards", "canonNotes", "recap", "spec"]
        .iter()
        .filter_map(|key| {
            if *key == "recap" {
                Some(recap_stable.as_str())
            } else {
                layers
                    .iter()
                    .find(|l| l["key"] == *key)
                    .map(|l| text(&l["content"]))
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let compact_system = ["rules", "premise", "era", "pinnedCards", "canonNotes", "spec"].iter()
        .filter_map(|key| layers.iter().find(|layer| layer["key"] == *key).map(|layer| text(&layer["content"])))
        .collect::<Vec<_>>().join("\n");
    messages.push(json!({"role":"system","content":system,"compactContent":compact_system}));
    for (action, body) in pairs {
        messages.push(json!({"role":"user","content":action}));
        messages.push(json!({"role":"assistant","content":body}));
    }
    // The same order as the facade's request: what is true now, what is
    // relevant, the original, then the player's action last (D169).
    const ORDER: [&str; 12] = ["state", "essentials", "world", "canonNotesDynamic", "cards", "recall", "referenceRules", "reference", "directive", "modes", "notes", "action"];
    let rank = |l: &&Value| ORDER.iter().position(|k| *k == text(&l["key"])).unwrap_or(ORDER.len());
    let mut ordered: Vec<&Value> = layers.iter().filter(|l| !["rules", "premise", "era", "pinnedCards", "canonNotes", "recap", "spec", "tools"].contains(&text(&l["key"]))).collect();
    ordered.sort_by_key(rank);
    let user_layers = || ordered.iter().copied();
    let mut user_parts: Vec<&str> = user_layers().map(|l| text(&l["content"])).collect();
    if !older.is_empty() {
        let insert_at = ordered
            .iter()
            .position(|l| text(&l["key"]) == "recall")
            .unwrap_or_else(|| {
                ordered
                    .iter()
                    .position(|l| text(&l["key"]) == "referenceRules")
                    .unwrap_or(user_parts.len().saturating_sub(1))
            });
        user_parts.insert(insert_at, older.as_str());
    }
    let user = user_parts.join("\n");
    let compact_user = user_layers().filter(|l| !["cards", "recall"].contains(&text(&l["key"])))
        .map(|l| text(&l["content"])).collect::<Vec<_>>().join("\n");
    messages.push(json!({"role":"user","content":user,"compactContent":compact_user}));
    let message_chars: usize = messages.iter().map(|m| size(text(&m["content"])) + 8).sum();
    let chars = message_chars + overhead;
    layers.push(json!({"key":"tools","label":"工具与技能目录及消息包装","chars":overhead,"content":"按当前只读工具说明与技能目录预留，正式请求会优先精简可选资料。","note":"计入输入估算，必要内容完整保留"}));
    let mut cards_used = pinned_card_names.clone();
    for n in &matched_card_names {
        if !cards_used.contains(n) {
            cards_used.push(n.clone());
        }
    }
    let people_used: Vec<String> = list(&state["people"])
        .iter()
        .filter(|p| mentioned(p, &recent))
        .map(|p| text(&p["name"]).trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let pins_used: Vec<String> = essentials.iter().map(|s| (*s).to_owned()).collect();
    let valid_non_era_indices: Vec<usize> = list(&state["cards"])
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            card_kind(c) != "时代" && !card_name(c).is_empty() && !text(&c["content"]).trim().is_empty()
        })
        .map(|(idx, _)| idx)
        .collect();
    let omitted_cards = valid_non_era_indices
        .iter()
        .filter(|idx| !included_card_indices.contains(idx))
        .count();
    let truncated_cards = valid_non_era_indices
        .iter()
        .filter(|idx| truncated_card_indices.contains(idx))
        .count();
    let context_report = json!({
        "pinnedCards": pinned_card_names,
        "matchedCards": matched_card_names,
        "cardsUsed": cards_used,
        "omittedCards": omitted_cards,
        "truncatedCards": truncated_cards,
        "truncatedCardNames": truncated_card_names,
        "droppedTurns": dropped_turns,
        "places": places_used,
        "people": people_used,
        "chapters": chapters_used,
        "pins": pins_used,
        "notesUsed": used_note_titles,
        "passages": reference["passages"],
    });
    Ok(
        json!({"messages":messages,"layers":layers,"reference":reference,"notesUsed":used_note_titles,"pinnedCards":pinned_card_names,"cardsUsed":cards_used,"contextReport":context_report,"chars":chars,"budgetChars":cap,"budgetExceeded":chars>cap,"contextVersion":"writing-context-3"}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input() -> Value {
        json!({"budgetChars":14545,"template":{"rules":"按原来的旁观规则写作","era":"世界规则前后一致","spec":"正文后输出<record>","action":"继续","notes":""},"mode":"continue","settings":{"pilot":"ai","premise":"保留玩家主动改变的情节","rules":"","essentials":"","directive":""},"era":{"clock":{"mode":"free","clockStyle":"elapsed","timeStyle":"24h","hour":8},"currency":{"units":[{"name":"文","value":1}]}},"state":{"time":{"elapsedMinutes":4055*1440},"protagonist":{"name":"旅人","gender":"男","age":20,"identity":"行者","stats":{"money":120,"health":80,"energy":70},"items":[],"statuses":[]},"people":[],"places":[],"cards":[],"goals":[],"source":{"bookId":"b","instructions":"保留玩家改写","through":null,"position":0}},"reference":{"bookId":"b","passages":[{"section":10,"chunk":20,"title":"重逢","kind":"original","text":"青色玉佩只有一枚。".repeat(180),"start":0}]},"history":[{"id":"n","kind":"turn","actionText":"继续","narrative":"上一段开头。".repeat(1000)+"最后她交回青色玉佩。"}]})
    }
    #[test]
    fn world_events_and_old_sentences_reach_the_writer_and_the_action_comes_last() {
        let mut i = input();
        i["settings"]["mode"] = "history".into();
        i["state"]["time"]["elapsedMinutes"] = 200000.into();
        i["state"]["timeline"] = json!([{"date":"天宝八载六月","title":"哥舒翰攻克石堡城","kind":"固定","atMinute":190000}]);
        i["state"]["people"] = json!([{"id":"w","name":"王掌柜","aliases":[],"role":"掌柜","attitude":"冷淡","alive":true}]);
        i["reference"] = Value::Null;
        i["history"] = json!([
            {"id":"o","kind":"opening","actionText":"","narrative":"你在邸店醒来。王掌柜说房钱九十文，三日内付清。"},
            {"id":"a","kind":"turn","actionText":"出门","narrative":format!("{}王掌柜看着你出门。", "甲".repeat(4000))},
            {"id":"b","kind":"turn","actionText":"做工","narrative":"乙".repeat(4000)},
            {"id":"c","kind":"turn","actionText":"回来","narrative":format!("{}王掌柜又站在廊下。", "丙".repeat(4000))}
        ]);
        i["historyOffset"] = 0.into();
        i["template"]["action"] = "\n\n【玩家行动】去西市。".into();
        let a = build(&i).unwrap();
        let user = a["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap().to_owned();
        assert!(user.contains("哥舒翰攻克石堡城"), "{user}");
        assert!(user.contains("- 开场（王掌柜）：王掌柜说房钱九十文，三日内付清。"), "{user}");
        assert!(user.trim_end().ends_with("【玩家行动】去西市。"), "{user}");
        // Free worlds have no history of record.
        i["settings"]["mode"] = "free".into();
        assert!(!build(&i).unwrap()["messages"].to_string().contains("天下大事"));
    }
    #[test]
    fn long_state_is_projected_not_dumped_and_evidence_precedes_old_prose() {
        let mut i = input();
        i["state"]["people"]=json!((0..58).map(|n|json!({"id":n.to_string(),"name":format!("角色{n}"),"aliases":[],"role":"同伴","attitude":"一般","alive":true,"notes":"旧备注".repeat(200)})).collect::<Vec<_>>());
        i["state"]["places"]=json!((0..64).map(|n|json!({"id":n.to_string(),"name":format!("地点{n}"),"description":"旧地点资料".repeat(100)})).collect::<Vec<_>>());
        assert!(i["state"].to_string().len() > 36000);
        let a = build(&i).unwrap();
        assert!(a["chars"].as_u64().unwrap() <= 14545);
        assert_eq!(a["budgetExceeded"], false);
        let body = a["messages"].to_string();
        assert!(body.contains("最后她交回青色玉佩"));
        assert!(body.contains("青色玉佩只有一枚"));
        assert!(!body.contains(&"旧备注".repeat(100)));
        assert!(body.contains("保留玩家主动改变"));
    }
    #[test]
    fn recap_retrieves_a_relevant_chapter_older_than_the_prose_window() {
        let mut i = input();
        i["historyOffset"] = 111.into();
        i["text"] = "打开青铜密匣，查清去向。".into();
        i["chapters"] = json!([
            {"title":"荒庙","gist":"青铜密匣藏在破佛像下。"},
            {"title":"摆渡","gist":"船家带你渡过长河。"},
            {"title":"集市","gist":"摊主提到大雪即将封山。"},
            {"title":"客栈","gist":"商队先在镇上休整。"},
            {"title":"商队","gist":"掌柜决定分路拜访。"}
        ]);
        let context = build(&i).unwrap();
        let recap = context["layers"].as_array().unwrap().iter().find(|layer| layer["key"] == "recap").unwrap();
        let content = recap["content"].as_str().unwrap();
        assert!(content.contains("青铜密匣藏在破佛像下"), "{content}");
        assert!(content.contains("商队：掌柜决定分路拜访"), "{content}");
        assert!(!content.contains("船家带你"), "{content}");
        assert!(recap["chars"].as_u64().unwrap() <= 900);
    }
    #[test]
    fn the_recap_leaves_out_chapters_still_in_the_window_and_marks_edited_ones() {
        let mut i = input();
        i["history"] = json!([
            {"id":"a","kind":"turn","actionText":"出门","narrative":"你出了门。"},
            {"id":"b","kind":"turn","actionText":"买纸","narrative":"你买了纸。"}
        ]);
        i["chapters"] = json!([
            {"firstNodeId":"old","title":"旧事","gist":"很早以前的事。","stale":true},
            {"firstNodeId":"a","title":"出门","gist":"出门买纸。"}
        ]);
        let context = build(&i).unwrap();
        let recap = context["layers"].as_array().unwrap().iter().find(|l| l["key"] == "recap").unwrap()["content"].as_str().unwrap().to_owned();
        assert!(recap.contains("旧事：很早以前的事。（正文改过，梗概待更新）"), "{recap}");
        assert!(!recap.contains("出门买纸"), "a chapter whose passages are all in the window is not told twice: {recap}");
    }
    #[test]
    fn what_the_ai_noted_about_a_passage_the_player_edited_stays_out() {
        let mut i = input();
        i["history"] = json!([{"id":"n1","kind":"turn","actionText":"买纸","narrative":"你买了一张青纸。","rewritten":true},{"id":"n2","kind":"turn","actionText":"看纸","narrative":"你看着青纸。"}]);
        i["state"]["facts"] = json!([
            {"id":"f1","origin":"ai","nodeId":"n1","detail":"你买了一张黄纸青纸","citations":[]},
            {"id":"f2","origin":"ai","nodeId":"n2","detail":"你看着青纸出神","citations":[]},
            {"id":"f3","origin":"player","nodeId":"n1","detail":"你买的是一张青纸","citations":[]}
        ]);
        let context = build(&i).unwrap();
        let cards = context["layers"].as_array().unwrap().iter().find(|l| l["key"] == "cards").unwrap()["content"].as_str().unwrap().to_owned();
        assert!(!cards.contains("黄纸"), "{cards}");
        assert!(cards.contains("你看着青纸出神") && cards.contains("你买的是一张青纸"), "{cards}");
    }

    #[test]
    fn obsolete_ai_facts_stay_out_even_after_the_edited_passage_leaves_the_window() {
        let mut i = input();
        i["history"] = json!([{"id":"new","kind":"turn","narrative":"玩家确认是青纸，旧说是黄纸。官印仍在柜中。"}]);
        i["editedFactNodeIds"] = json!(["old-edited"]);
        i["state"]["facts"] = json!([
            {"origin":"ai","nodeId":"old-edited","detail":"旧说是黄纸"},
            {"origin":"player","nodeId":"old-edited","detail":"玩家确认是青纸"},
            {"origin":"ai","nodeId":"old-untouched","detail":"官印仍在柜中"}
        ]);
        let context = build(&i).unwrap();
        let cards = context["layers"].as_array().unwrap().iter().find(|layer| layer["key"] == "cards").unwrap()["content"].as_str().unwrap();
        assert!(!cards.contains("旧说是黄纸"), "{cards}");
        assert!(cards.contains("玩家确认是青纸") && cards.contains("官印仍在柜中"), "{cards}");
    }
    #[test]
    fn canon_notes_join_the_fixed_part_within_a_fifth_of_the_budget() {
        let mut i = input();
        i["depth"] = "standard".into();
        i["reference"]["passages"] = json!([]);
        i["canonNotes"] = json!([
            {"title":"第1～100章主线","content":"主角拜入学院，结识五友。"},
            {"title":"很长的札记","content":"很长".repeat(4000)},
            {"title":"人物：阿柳","content":"白狐化形。"}
        ]);
        let context = build(&i).unwrap();
        let system = context["messages"][0]["content"].as_str().unwrap();
        assert!(system.contains("【原著札记】") && system.contains("结识五友") && system.contains("白狐化形"), "{}", serde_json::to_string(&context["layers"].as_array().unwrap().iter().map(|l| (l["key"].clone(), l["chars"].clone())).collect::<Vec<_>>()).unwrap());
        assert!(!system.contains(&"很长".repeat(4000)));
        let layer = context["layers"].as_array().unwrap().iter().find(|l| l["key"] == "canonNotes").unwrap();
        assert!(layer["chars"].as_u64().unwrap() as usize <= 14545 / 5);
        let user = context["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
        assert!(user.contains("以上面的原著札记为准") && !user.contains("需要补查"));
        assert!(context["reference"]["notes"].as_str().unwrap().contains("结识五友"));
    }
    #[test]
    fn the_protagonists_abilities_card_comes_in_without_being_named() {
        let mut i = input();
        i["state"]["protagonist"]["name"] = "林舟".into();
        i["state"]["cards"] = json!([
            {"kind":"设定","name":"林舟的本事","keys":[],"content":"武魂蓝银草；两个千年紫环"},
            {"kind":"物品","name":"玉玺","keys":[],"content":"传国玉玺"}
        ]);
        let context = build(&i).unwrap();
        let layer = context["layers"].as_array().unwrap().iter().find(|l| l["key"] == "cards").unwrap();
        let cards = layer["content"].as_str().unwrap();
        assert!(cards.contains("林舟的本事：武魂蓝银草；两个千年紫环"), "{cards}");
        assert!(!cards.contains("传国玉玺"));
    }
    #[test]
    fn story_notes_and_book_notes_each_open_their_own_heading() {
        let mut i = input();
        i["canonNotes"] = json!([
            {"title":"主线梗概","content":"开场到第十回合：主角进城。","source":"story"},
            {"title":"人物：王掌柜（前作）","content":"上一局的掌柜。","source":"story"},
            {"title":"第1～100章主线","content":"主角拜入学院。"}
        ]);
        let context = build(&i).unwrap();
        let system = context["messages"][0]["content"].as_str().unwrap();
        let story = system.find("【本局札记】").expect("story heading");
        let book = system.find("【原著札记】").expect("book heading");
        assert!(story < book && system.matches("【本局札记】").count() == 1);
        assert!(system.contains("主角进城") && system.contains("上一局的掌柜") && system.contains("拜入学院"));
    }
    #[test]
    fn fixed_player_requirements_outweigh_the_history_target() {
        let mut i = input();
        let rules = "完整要求".repeat(5000);
        i["settings"]["rules"] = rules.clone().into();
        let context = build(&i).unwrap();
        assert_eq!(context["budgetExceeded"], true);
        assert_eq!(context["budgetChars"], 14545);
        let body = context["messages"].to_string();
        assert!(body.contains(&rules));
        assert!(!body.contains("上一段开头"));
    }
    #[test]
    fn bounded_correction_preserves_other_text_and_unrelated_record() {
        let plan:crate::RunPlan=serde_json::from_value(json!({"id":"r","worldId":"w","lineId":"l","headId":"h","baseId":"h","kind":"correction","model":{"slot":"test","url":"https://unused.invalid","model":"test","includeUsage":false},"messages":[],"extractMessages":[],"state":{},"settings":{},"options":{},"action":{},"meta":{"anchor":{"original":"前文。青玉佩。后文。"},"correctionRange":{"start":3,"end":7},"originalRecord":{"money":-5,"items":[{"name":"药包","delta":1}],"people":[{"name":"青衣客","role":"弟弟"}]}}})).unwrap();
        let r=local_correction(&plan,&json!({"replacement":"白玉佩。","recordPatch":{"people":[{"name":"青衣客","role":"兄长"}]}})).unwrap();
        assert_eq!(r["narrative"],"前文。白玉佩。后文。");assert_eq!(r["record"]["money"],-5);assert_eq!(r["record"]["items"][0]["name"],"药包");assert_eq!(r["record"]["people"][0]["role"],"兄长");
        assert!(local_correction(&plan,&json!({"replacement":"改稿","recordPatch":{"source":{}}})).is_err());
    }
    #[test]
    fn review_requires_actual_original_and_explicit_player_branch() {
        let state=json!({"source":{"bookId":"b"},"facts":[{"id":"p","origin":"player","detail":"救下旅人"}]});
        let pages=vec![json!({"kind":"original","section":2,"chunk":3,"text":"青衣客是兄长。"})];
        let mut report=json!({"findings":[{"status":"supported","citations":[{"bookId":"b","section":2,"chunk":3,"quote":"青衣客是兄长"}]}]});
        validate_findings(&report,&pages,&state,&state["source"],&json!({})).unwrap();report["findings"][0]["citations"][0]["quote"]="青衣客是弟弟".into();assert!(validate_findings(&report,&pages,&state,&state["source"],&json!({})).is_err());
        report=json!({"findings":[{"status":"branch","playerFactId":"p"}]});validate_findings(&report,&pages,&state,&state["source"],&json!({})).unwrap();report["findings"][0]["playerFactId"]="ai-state".into();assert!(validate_findings(&report,&pages,&state,&state["source"],&json!({"mode":"direct","text":"修正设定"})).is_err());
    }
    #[test]
    fn unicode_windows_do_not_split_surrogate_pairs() {
        let t = "😀甲乙😀丙";
        assert_eq!(head(t, 1), "");
        assert_eq!(head(t, 3), "😀甲");
        assert_eq!(tail(t, 2), "丙");
    }
    #[test]
    fn project_state_retains_current_place_items_statuses_goals_and_many_people() {
        let mut i = input();
        i["state"]["placeId"] = "place-49".into();
        i["state"]["places"] = json!((0..50).map(|n| json!({"id":format!("place-{n}"),"name":format!("驿站{n}"),"description":"说明".repeat(30)})).collect::<Vec<_>>());
        i["state"]["protagonist"]["items"] = json!([{"name":"玄铁令","quantity":1,"unit":"枚","place":"袖中"}]);
        i["state"]["protagonist"]["statuses"] = json!([{"name":"内伤","detail":"左肋隐痛"}]);
        i["state"]["goals"] = json!([{"kind":"主线","name":"查清翠微楼内鬼","status":"进行中","progress":"已获密信"}]);
        i["state"]["people"] = json!((0..40).map(|n| json!({"id":format!("p{n}"),"name":format!("江湖客{n}"),"aliases":[],"role":"路人","attitude":"一般","alive":true,"lastSeenMinute":n * 10,"origin":"江南","notes":"长备注".repeat(40)})).collect::<Vec<_>>());
        let text = project_state(&i["state"], &i["era"], "江湖客5 来到驿站49");
        assert!(text.contains("驿站49"), "{text}");
        assert!(text.contains("玄铁令×1枚（放在袖中）"), "{text}");
        assert!(text.contains("内伤：左肋隐痛"), "{text}");
        assert!(text.contains("【主线】查清翠微楼内鬼（已获密信）"), "{text}");
        assert!(text.contains("江湖客5：路人，对主角一般；江南；"), "{text}");
        // Should retain far more than the old ~4-person JSON bottleneck.
        assert!(text.contains("江湖客39") && text.contains("江湖客15"), "{text}");
    }
    #[test]
    fn cards_match_by_keys_and_sort_by_latest_mention() {
        let mut i = input();
        i["history"] = json!([
            {"id":"n1","kind":"turn","actionText":"前事","narrative":"早先听说过旧门派。"},
            {"id":"n2","kind":"turn","actionText":"近事","narrative":"眼下最要紧的是玄铁令的下落。"}
        ]);
        i["state"]["cards"] = json!([
            {"kind":"势力","name":"旧门派","keys":[],"content":"甲".repeat(800)},
            {"kind":"物品","name":"青铜匣","keys":["玄铁令"],"content":"乙".repeat(800)}
        ]);
        let context = build(&i).unwrap();
        let cards = context["layers"].as_array().unwrap().iter().find(|l| l["key"] == "cards").unwrap()["content"].as_str().unwrap();
        assert!(cards.contains("青铜匣"), "card matched by keys and most recent mention must win 1500 budget: {cards}");
        assert!(!cards.contains("旧门派"), "older card should yield when budget is tight");
    }
    #[test]
    fn facts_filter_uses_meaningful_bigrams_not_common_single_chars() {
        let mut i = input();
        i["history"] = json!([{"id":"n1","kind":"turn","actionText":"出门","narrative":"你在街上买了一碗热面，顺便打听北城门的消息。"}]);
        i["state"]["facts"] = json!([
            {"id":"noise","origin":"ai","nodeId":"old1","detail":"你在一个雨夜见了她一面，说了几句的话"},
            {"id":"hit","origin":"correction","nodeId":"old2","detail":"北城门守将其实是周参军，并非李校尉"}
        ]);
        let context = build(&i).unwrap();
        let cards = context["layers"].as_array().unwrap().iter().find(|l| l["key"] == "cards").unwrap()["content"].as_str().unwrap();
        assert!(cards.contains("北城门守将其实是周参军"), "{cards}");
        assert!(!cards.contains("雨夜见了她一面"), "unrelated fact sharing only common single chars must stay out: {cards}");
    }
    #[test]
    fn prefix_stays_stable_across_four_turns_and_history_evicts_in_steps() {
        let mut system_messages = Vec::new();
        let mut history_counts = Vec::new();
        let make_turn = |n: usize| {
            json!({
                "id": format!("t{n}"),
                "kind": "turn",
                "actionText": format!("第{n}步行动"),
                "narrative": format!("第{n}回合正文，发生了一段详细的驿站对话与见闻，包含不少具体情节描写。").repeat(4),
                "summary": format!("第{n}回合摘要")
            })
        };
        let mut history = vec![json!({"id":"o","kind":"opening","narrative":"开局正文。"})];
        for n in 1..=10 {
            history.push(make_turn(n));
        }
        for step in 0..4 {
            let mut i = input();
            i["budgetChars"] = 6000.into();
            i["toolOverheadChars"] = 128.into();
            i["history"] = Value::Array(history.clone());
            i["chapters"] = json!([
                {"id":"c1","title":"第一章","gist":"旧章稳定前情，提到青铜密信与玄铁钥匙。","firstNodeId":"o","lastNodeId":"t1"},
                {"id":"c2","title":"第二章","gist":"渡口风波，记述码头交接。","firstNodeId":"t2","lastNodeId":"t3"},
                {"id":"c3","title":"第三章","gist":"夜探客栈，线索暂明。","firstNodeId":"t4","lastNodeId":"t5"},
                {"id":"c4","title":"第四章","gist":"长街偶遇，城门初启。","firstNodeId":"t6","lastNodeId":"t7"}
            ]);
            i["canonNotes"] = json!([
                {"kind": "plot", "title": "主线大纲", "content": "固定的原著主线梗概。"},
                {"kind": "person", "title": "动态人物", "content": format!("第{step}回检索到的动态片段")}
            ]);
            i["text"] = json!(format!("查看青铜密信与玄铁钥匙，执行第{step}步试探"));
            let built = build(&i).unwrap();
            let msgs = built["messages"].as_array().unwrap();
            let sys = msgs[0]["content"].as_str().unwrap().to_string();
            let user_tail = msgs.last().unwrap()["content"].as_str().unwrap().to_string();
            assert!(sys.contains("固定的原著主线梗概"), "static plot canon note must live in system prefix");
            assert!(!sys.contains(&format!("第{step}回检索到的动态片段")), "dynamic person canon note must stay out of system prefix");
            assert!(user_tail.contains(&format!("第{step}回检索到的动态片段")), "dynamic person canon note belongs in trailing user prompt");
            assert!(!sys.contains("较早相关章节："), "per-turn related older chapter must stay out of system prefix");
            assert!(user_tail.contains("较早相关章节："), "per-turn related older chapter belongs in trailing user prompt");
            system_messages.push(sys);
            // History messages are between system (0) and trailing user (len - 1)
            history_counts.push(msgs.len() - 2);
            history.push(make_turn(11 + step));
        }
        assert!(system_messages.windows(2).all(|w| w[0] == w[1]), "system prefix must be byte-identical across 4 consecutive turns");
        // Verify stepped eviction when budget forces dropping older history turns
        let mut tight = input();
        tight["budgetChars"] = 2600.into();
        tight["toolOverheadChars"] = 128.into();
        let mut many = vec![json!({"id":"o","kind":"opening","narrative":"开局。"})];
        for n in 1..=14 {
            many.push(make_turn(n));
        }
        tight["history"] = Value::Array(many.clone());
        let b1 = build(&tight).unwrap();
        let first_action_1 = b1["messages"][1]["content"].as_str().unwrap().to_string();
        many.push(make_turn(15));
        tight["history"] = Value::Array(many);
        let b2 = build(&tight).unwrap();
        let first_action_2 = b2["messages"][1]["content"].as_str().unwrap().to_string();
        // Either the oldest retained turn didn't move (prefix preserved!) or it jumped by a step of >= 5 turns.
        let idx = |s: &str| s.trim_start_matches('第').split("步行动").next().and_then(|n| n.parse::<usize>().ok()).unwrap_or(0);
        let jump = idx(&first_action_2).saturating_sub(idx(&first_action_1));
        assert!(jump == 0 || jump >= HISTORY_EVICT_STEP, "history eviction should keep oldest anchor stable or evict in a batch step, got {first_action_1} -> {first_action_2}");
    }

    #[test]
    fn script_and_challenge_blocks_match_ts_and_continue_preserves_director_note_and_record_reminder() {
        let mut i = input();
        i["settings"]["pilot"] = "player".into();
        i["template"]["spec"] = "【输出格式】\n<record>\n{\"time\":\"一刻\",\n \"choices\":[\"建议行动1\",\"建议行动2\",\"建议行动3\"]}\n</record>".into();
        i["template"]["action"] = "".into();
        i["directorNote"] = "让掌柜主动开口".into();
        i["state"]["time"]["elapsedMinutes"] = (3.5 * 1440.0).into();
        i["state"]["script"] = json!({
            "line": "书生闯长安",
            "ending": "还清旧债",
            "steer": "firm",
            "beats": [
                {"id": "b0", "text": "邸店掌柜催讨房钱", "status": "skipped"},
                {"id": "b1", "text": "夜探城隍庙，发现密道", "status": "todo"},
                {"id": "b2", "text": "真相大白，名动西市", "status": "done"}
            ]
        });
        i["state"]["challenge"] = json!({
            "goal": "凑够三百两",
            "limit": "十日",
            "deadlineMinute": 10 * 1440,
            "failIf": "被告到官府",
            "progress": "已凑得八十两",
            "status": "active",
            "startedMinute": 0
        });
        let built = build(&i).unwrap();
        let sys = built["messages"][0]["content"].as_str().unwrap();
        let user = built["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
        assert!(sys.contains("\"beat\":当前这一幕的关键事件已在本段正文发生时写 \"done\""), "{sys}");
        assert!(sys.contains("\"challenge\":{\"progress\":\"挑战的现状，一句话\""), "{sys}");
        assert!(user.contains("已演完：真相大白"), "{user}");
        assert!(user.contains("已跳过：邸店掌柜催讨房钱"), "{user}");
        assert!(!user.contains("已演：邸店掌柜催讨房钱"), "{user}");
        assert!(user.contains("这一幕：夜探城隍庙，发现密道"), "{user}");
        assert!(user.contains("故事偏离时，用情理之中的人和事把它引回这一幕。"), "{user}");
        assert!(user.contains("\"beat\":\"done\""), "{user}");
        assert!(user.contains("【挑战】凑够三百两\n期限：十日（还剩 6 天）\n失败条件：被告到官府\n最近进展：已凑得八十两"), "{user}");
        assert!(user.contains("\"result\":\"won\"") && user.contains("\"result\":\"lost\""), "{user}");
        assert!(user.contains("【玩家选择继续】") && user.contains("【幕后要求，照做但不要在正文中提及】让掌柜主动开口") && user.contains("<record>"), "{user}");

        // Once all beats are done or skipped, stop injecting the script block and remove beat field from spec.
        i["state"]["script"]["beats"][1]["status"] = "done".into();
        i["state"]["challenge"]["status"] = "won".into();
        let finished = build(&i).unwrap();
        let fin_sys = finished["messages"][0]["content"].as_str().unwrap();
        let fin_user = finished["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
        assert!(!fin_user.contains("【剧本】"), "{fin_user}");
        assert!(!fin_user.contains("【挑战】"), "{fin_user}");
        assert!(!fin_sys.contains("\"beat\":"), "{fin_sys}");
        assert!(!fin_sys.contains("\"challenge\":"), "{fin_sys}");
    }

    #[test]
    fn h1_long_story_plot_note_preserves_latest_chapters_and_honors_priority_order() {
        // 1. Construct a >= 6,000-char `source: "story", kind: "plot", title: "主线梗概"` note spanning chapters 1..=30
        let cn_chap = |n: usize| rules::calendar::cn_number(n as i64);
        let mut chap_lines = Vec::new();
        for ch in 1..=30 {
            let label = format!("第{}章", cn_chap(ch));
            let detail = if ch == 30 {
                format!("{label}：玄武门雪夜终局定鼎，主角与同伴收拢全部暗桩线索，准备踏入内城。{}", "细节铺陈".repeat(42))
            } else {
                format!("{label}：主角在第{ch}阶段奔走长安坊市，追查旧案来龙去脉与各方势力动向。{}", "往事记录".repeat(42))
            };
            chap_lines.push(detail);
        }
        let plot_6000 = chap_lines.join("\n\n");
        assert!(size(&plot_6000) >= 6000, "expected >= 6000 chars, got {}", size(&plot_6000));

        // Default 12,000 budget, both solo and alongside a book plot note (40% story_share)
        for with_book_note in [false, true] {
            let mut i = input();
            i["budgetChars"] = 12000.into();
            i["depth"] = "standard".into();
            i["reference"]["passages"] = json!([]);
            let mut notes = vec![json!({
                "source": "story",
                "kind": "plot",
                "title": "主线梗概",
                "content": plot_6000,
            })];
            if with_book_note {
                notes.push(json!({
                    "source": "book",
                    "kind": "plot",
                    "title": "原著第一卷梗概",
                    "content": "【部分札记】当前有缺口\n第1节：初入宗门。\n第2节：外门试炼。\n第15节：秘境夺魁关键伏笔。\n第30节：远行历练。".to_owned() + &"补白".repeat(900),
                    "priorityOrder": [3, 2, 1, 4],
                }));
            }
            i["canonNotes"] = Value::Array(notes);
            let built = build(&i).unwrap();
            let sys = built["messages"][0]["content"].as_str().unwrap();
            assert!(
                sys.contains("第三十章") && sys.contains("玄武门雪夜终局定鼎"),
                "with_book_note={with_book_note}: latest chapter 30 must survive clipping, got:\n{sys}"
            );
            assert!(
                !sys.contains("第一章："),
                "with_book_note={with_book_note}: earliest chapter 1 should yield under 12000 budget"
            );
            let pos29 = sys.find("第二十九章").expect("chapter 29 kept");
            let pos30 = sys.find("第三十章").expect("chapter 30 kept");
            assert!(
                pos29 < pos30,
                "kept lines must be re-sorted into ascending chronological order: {pos29} vs {pos30}"
            );
            if with_book_note {
                assert!(sys.contains("【部分札记】当前有缺口"), "leading partial-note notice must stay at top priority");
                assert!(sys.contains("第15节：秘境夺魁关键伏笔"), "priorityOrder must keep highest-priority book note line");
            }
            let notes_layer = built["layers"]
                .as_array()
                .unwrap()
                .iter()
                .find(|l| l["key"] == "canonNotes")
                .unwrap();
            assert!(notes_layer["chars"].as_u64().unwrap() <= 12000 / 5);
        }

        // 2. Single oversized line on story plot note slices tail so latest event stays
        let mut single_line = input();
        single_line["budgetChars"] = 12000.into();
        single_line["canonNotes"] = json!([{
            "source": "story",
            "kind": "plot",
            "title": "主线梗概",
            "content": format!("{}末尾最新转折：朱雀街夜战告捷。", "早年琐碎铺垫".repeat(1200)),
        }]);
        let single_built = build(&single_line).unwrap();
        let single_sys = single_built["messages"][0]["content"].as_str().unwrap();
        assert!(single_sys.contains("末尾最新转折：朱雀街夜战告捷。"), "{single_sys}");
    }

    #[test]
    fn g5_pinned_cards_live_in_system_prefix_and_long_matched_cards_are_excerpted() {
        let mut i = input();
        i["history"] = json!([
            {"id": "n1", "kind": "turn", "actionText": "夜探", "narrative": "你潜入青云门后山，正打算摸去藏经阁第三层查阅典籍。"}
        ]);
        let long_rules = format!(
            "青云门乃东洲正道魁首，立派千年。{}凡外门弟子私闯藏经阁第三层者，立废修为逐出山门。{}",
            "外门晨钟暮鼓，按月发放辟谷丹与下品灵石。".repeat(32),
            "内门每三年举行一次七脉会武，优胜者可入祖师祠堂参悟。".repeat(22),
        );
        assert!(size(&long_rules) >= 1200, "expected >= 1200 chars, got {}", size(&long_rules));

        i["state"]["cards"] = json!([
            {
                "id": "pin1",
                "kind": "设定",
                "name": "九重天修炼体系",
                "keys": [],
                "pinned": true,
                "content": "修行共分引气、筑基、金丹、元婴四境；未达筑基不可御剑飞行。"
            },
            {
                "id": "long1",
                "kind": "设定",
                "name": "青云门门规",
                "keys": ["青云门"],
                "content": long_rules
            }
        ]);

        let built = build(&i).unwrap();
        let sys = built["messages"][0]["content"].as_str().unwrap();
        let user = built["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();

        // (a) Pinned card not mentioned in recent prose appears in stable system prefix & contextReport
        assert!(sys.contains("【常驻世界规则与设定】"), "{sys}");
        assert!(sys.contains("九重天修炼体系：修行共分引气、筑基、金丹、元婴四境"), "{sys}");
        assert!(!user.contains("九重天修炼体系"), "pinned card must not duplicate into trailing user message: {user}");
        assert_eq!(built["pinnedCards"], json!(["九重天修炼体系"]));
        assert_eq!(built["contextReport"]["pinnedCards"], json!(["九重天修炼体系"]));
        assert!(
            built["contextReport"]["cardsUsed"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "九重天修炼体系"),
            "{}",
            built["contextReport"]
        );

        // (b) 1,200-char matched card is excerpted by relevant sentences instead of being dropped
        let cards_layer = built["layers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["key"] == "cards")
            .unwrap();
        let cards_content = cards_layer["content"].as_str().unwrap();
        assert!(cards_content.contains("青云门门规："), "1200-char card must not be dropped: {cards_content}");
        assert!(
            cards_content.contains("凡外门弟子私闯藏经阁第三层者，立废修为逐出山门"),
            "relevant sentence from 1200-char card must be excerpted: {cards_content}"
        );
        assert!(
            size(cards_content) < 700,
            "excerpted card should stay compact (< 700 chars), got {}",
            size(cards_content)
        );
        assert!(
            built["contextReport"]["cardsUsed"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "青云门门规"),
            "{}",
            built["contextReport"]
        );
    }

    #[test]
    fn g6_early_chapter_summary_foreshadowing_recalled_at_chapter_40() {
        let mut i = input();
        i["historyOffset"] = 450.into();
        let mut chapters = Vec::new();
        for ch in 1..=39 {
            let (gist, summary) = if ch == 3 {
                (
                    "主角在城外破庙避雨过夜。".to_owned(),
                    "大雨倾盆之夜，主角在破庙神龛后歇脚。半夜听见两名灰衣僧密谈，提及前朝遗宝青鸾铜镜就藏在水月庵枯井第三块青砖后面，须以竹叶青烈酒浇淋方能显出暗格机关。天明雨歇后主角独自进城。".to_owned(),
                )
            } else {
                (
                    format!("第{ch}章日常游历坊市与客栈交涉。"),
                    format!("主角在第{ch}章处理商队账目，拜访各坊掌柜打听行情，未有异状。"),
                )
            };
            chapters.push(json!({
                "id": format!("ch{ch}"),
                "firstNodeId": format!("n_{ch}_a"),
                "lastNodeId": format!("n_{ch}_z"),
                "title": format!("第{ch}回"),
                "gist": gist,
                "summary": summary,
            }));
        }
        i["chapters"] = Value::Array(chapters);
        i["history"] = json!([
            {"id": "n_40_1", "kind": "turn", "actionText": "入庵", "narrative": "你踏入荒废多年的后院，目光落在那口长满青苔的古井边。"}
        ]);
        i["text"] = "走到水月庵枯井旁，摸索青砖寻找青鸾铜镜".into();

        let built = build(&i).unwrap();
        let recap = built["layers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["key"] == "recap")
            .unwrap();
        let recap_text = recap["content"].as_str().unwrap();
        let user = built["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();

        assert!(
            recap_text.contains("较早相关章节：第3回：")
                && recap_text.contains("青鸾铜镜")
                && recap_text.contains("竹叶青烈酒"),
            "Chapter 3 summary foreshadowing sentence must be recalled at Chapter 40, got:\n{recap_text}"
        );
        assert!(user.contains("竹叶青烈酒"), "recalled summary sentence must appear in trailing user prompt:\n{user}");
        assert!(recap["chars"].as_u64().unwrap() <= 900, "must remain within recap budget share");
    }

    #[test]
    fn g4_future_reference_passages_are_marked_only_on_non_lookup_turns() {
        let mut i = input();
        i["state"]["source"] = json!({"bookId": "b", "instructions": "按进度", "through": null, "position": 20});
        i["reference"] = json!({
            "bookId": "b",
            "passages": [
                {"section": 21, "chunk": 40, "title": "第二十二章", "kind": "original", "text": "当前章节附近的描写。", "start": 0},
                {"section": 85, "chunk": 170, "title": "第八十六章", "kind": "original", "text": "后期突破元婴境的描写。", "start": 0}
            ]
        });
        let ordinary = build(&i).unwrap();
        let ref_layer = ordinary["layers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["key"] == "reference")
            .unwrap()["content"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(ref_layer.contains("[原著·第二十二章·片段41·原文]"), "{ref_layer}");
        assert!(
            ref_layer.contains("[原著·第八十六章·片段171·原文（原著后文：此时尚未发生）]"),
            "{ref_layer}"
        );

        // Lookup (`ask`) or `ignorePosition: true` does NOT add the future-spoiler warning
        let mut ask_in = i.clone();
        ask_in["kind"] = "ask".into();
        let ask_built = build(&ask_in).unwrap();
        let ask_ref = ask_built["layers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["key"] == "reference")
            .unwrap()["content"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(!ask_ref.contains("原著后文：此时尚未发生"), "{ask_ref}");
    }
}

/// Construct the whole turn on the host; the model can only replace its selected
/// span and affected record fields. Unrelated ledger entries survive by default.
pub fn local_correction(plan: &crate::RunPlan, response: &Value) -> Result<Value> {
    if !plan.meta["correctionRange"].is_object() {
        return Ok(response.clone());
    }
    let original = plan.meta["anchor"]["original"]
        .as_str()
        .ok_or_else(|| Error::Invalid("缺少原文定位".into()))?;
    let range = &plan.meta["correctionRange"];
    fn boundary(s: &str, n: u64) -> Option<usize> {
        let mut u = 0;
        for (b, c) in s.char_indices() {
            if u == n {
                return Some(b);
            }
            u += c.len_utf16() as u64;
        }
        if u == n {
            Some(s.len())
        } else {
            None
        }
    }
    let start = range["start"]
        .as_u64()
        .and_then(|n| boundary(original, n))
        .ok_or_else(|| Error::Invalid("改稿起点无效，请重新选择段落".into()))?;
    let end = range["end"]
        .as_u64()
        .and_then(|n| boundary(original, n))
        .ok_or_else(|| Error::Invalid("改稿终点无效，请重新选择段落".into()))?;
    if start >= end {
        return Err(Error::Invalid("请选择有效的改稿范围".into()));
    }
    let has_patch = response["recordPatch"].as_object().is_some_and(|o| !o.is_empty())
        || response["correctionPatch"].as_object().is_some_and(|o| !o.is_empty());
    let replacement = response["replacement"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| has_patch.then_some(&original[start..end]))
        .ok_or_else(|| Error::Invalid("尚未返回选中范围的完整改稿".into()))?;
    let mut record = plan.meta["originalRecord"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(patch) = response["recordPatch"].as_object() {
        for (key, value) in patch {
            if value.is_null() {
                continue;
            }
            if ["source", "executionMode", "sourceSet", "executionSet", "settings", "rules"]
                .contains(&key.as_str())
            {
                return Err(Error::Invalid("局部纠错不能修改整局绑定或规则字段".into()));
            }
            if ["protagonist", "facts", "setStats", "scriptSet", "challengeSet"]
                .contains(&key.as_str())
            {
                continue;
            }
            if key == "choices"
                && value
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string))
            {
                record.insert(key.clone(), value.clone());
            } else if let Some(changes) = value.as_array() {
                let mut values = record
                    .get(key)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for change in changes {
                    let coerced = if key == "items" && change.as_str().is_some_and(|s| !s.trim().is_empty()) {
                        json!({"name": change.as_str().unwrap().trim(), "delta": 1})
                    } else if change.is_object() {
                        change.clone()
                    } else {
                        continue;
                    };
                    let is_remove = coerced.get("remove").and_then(Value::as_bool) == Some(true)
                        // In these lists `op` is a change to the story (someone leaves, an event
                        // is struck), kept in the record; only `remove: true` drops an entry (R43 A7).
                        || (!matches!(key.as_str(), "status" | "goals" | "people" | "timeline" | "cards" | "places")
                            && coerced.get("op").and_then(Value::as_str) == Some("remove"));
                    let match_id = coerced.get("oldName").or_else(|| coerced.get("id")).or_else(|| coerced.get("name"));
                    let existing_pos = match_id.and_then(|id| {
                        values
                            .iter()
                            .position(|v| v.get("id").or_else(|| v.get("name")) == Some(id))
                    });
                    if is_remove {
                        if let Some(at) = existing_pos {
                            values.remove(at);
                        }
                        continue;
                    }
                    let mut clean = coerced.as_object().cloned().unwrap_or_default();
                    clean.remove("oldName");
                    clean.remove("remove");
                    let clean_val = Value::Object(clean);
                    if let Some(at) = existing_pos {
                        if let (Some(old), Some(new)) =
                            (values[at].as_object_mut(), clean_val.as_object())
                        {
                            old.extend(new.clone());
                        }
                    } else {
                        values.push(clean_val);
                    }
                }
                record.insert(key.clone(), values.into());
            } else if value.is_object() {
                let mut object = record
                    .get(key)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                object.extend(value.as_object().unwrap().clone());
                record.insert(key.clone(), object.into());
            } else {
                record.insert(key.clone(), value.clone());
            }
        }
    }
    let mut result = response.clone();
    for key in ["related", "unresolved"] {
        if let Some(value) = response.get(key) {
            if let Some(arr) = value.as_array() {
                let filtered: Vec<Value> = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                    .map(|s| Value::String(s.to_owned()))
                    .collect();
                result[key] = Value::Array(filtered);
            } else {
                result[key] = json!([]);
            }
        }
    }
    result["replacement"] = replacement.into();
    result["narrative"] =
        format!("{}{}{}", &original[..start], replacement, &original[end..]).into();
    result["record"] = record.into();
    result["range"] = range.clone();
    Ok(result)
}

pub fn validate_findings(
    report: &Value,
    passages: &[Value],
    state: &Value,
    source: &Value,
    action: &Value,
) -> Result<()> {
    let Some(findings) = report["findings"].as_array() else {
        return Err(Error::Invalid(
            "核对结果需要逐项findings，可为空列表".into(),
        ));
    };
    let norm = |s: &str| -> String { s.chars().filter(|c| c.is_alphanumeric()).collect() };
    for finding in findings {
        match finding["status"].as_str() {
            Some("supported") => {
                let cites = finding["citations"]
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or_else(|| Error::Invalid("原著已支持的主张必须附实际读到的原句".into()))?;
                for cite in cites {
                    let quote = cite["quote"].as_str().unwrap_or("");
                    let norm_q = norm(quote);
                    if !source.is_object()
                        || !cite["section"].as_u64().is_some_and(|section| section <= source["through"].as_u64().unwrap_or(u64::MAX))
                        || quote.trim().is_empty()
                        || !passages.iter().any(|p| {
                            p["kind"] == "original"
                                && p.get("bookId").is_none_or(|id| id == &source["bookId"])
                                && p["chunk"] == cite["chunk"]
                                && p["section"] == cite["section"]
                                && (text(&p["text"]).contains(quote)
                                    || (norm_q.chars().count() >= 4 && norm(text(&p["text"])).contains(&norm_q)))
                        })
                    {
                        return Err(Error::Invalid(
                            "核对结论没有对应到本次实际提供或读到的原句，请补查或标资料不足".into(),
                        ));
                    }
                }
            }
            Some("branch") => {
                let explicit =
                    action["mode"] == "write" && finding["playerQuote"].as_str().is_some_and(|q|!q.trim().is_empty()&&text(&action["text"]).contains(q));
                let fact = list(&state["facts"]).iter().any(|f| {
                    f["id"] == finding["playerFactId"]
                        && ["player", "branch"].contains(&text(&f["origin"]))
                });
                if !explicit && !fact {
                    return Err(Error::Invalid("本局分支须关联playerFactId对应的玩家事实；AI旧状态与笼统修改授权不能证明玩家分支".into()));
                }
            }
            Some("uncertain") => (),
            _ => {
                return Err(Error::Invalid(
                    "核对项目status应为supported、branch或uncertain".into(),
                ))
            }
        }
    }
    Ok(())
}

fn history_action(node: &Value, body: &str) -> String {
    match text(&node["actionMode"]) {
        "direct" => format!("【幕后要求，不是角色台词】{body}"),
        "say" => format!("【玩家说】{body}"),
        "write" => format!("【玩家已写入并结算过的剧情】{body}"),
        "skip" => format!("【玩家选择过些日子】{body}"),
        _ => format!("【此前行动】{body}"),
    }
}
