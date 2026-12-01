//! Compatible completion messages, including pure tool responses and streamed arguments.
use crate::{ModelConfig, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};
use tokio_util::sync::CancellationToken;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// How long a model request may take (R30, D167). A model that thinks before
/// writing needs time for its first word; after that only silence ends it.
/// The backstop keeps a request that never ends from holding the story.
pub const FIRST_BYTE_MS: u64 = 180_000;
pub const IDLE_MS: u64 = 120_000;
pub const REQUEST_BACKSTOP_MS: u64 = 900_000;
pub type TextSink = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    pub text: String,
    /// Opaque protocol continuation, never player-facing story or tool output.
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub continuation: serde_json::Map<String, Value>,
    pub tool_calls: Vec<Value>,
    pub finish_reason: Option<String>,
    pub usage: Option<Value>,
    pub first_token_ms: Option<u64>,
    pub total_ms: u64,
}
pub trait Model: Send + Sync {
    fn complete(
        &self,
        config: ModelConfig,
        body: Value,
        cancel: CancellationToken,
        text: TextSink,
    ) -> BoxFuture<Result<Completion>>;
    /// Optional native search, webpage and configured remote MCP adapter.
    /// It receives the task's immutable network configuration, never a key.
    fn network(&self, _request: Value, _cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        Box::pin(async {
            Err(crate::Error::Invalid(
                "当前宿主没有提供联网工具，请先配置可用的搜索或 MCP 服务".into(),
            ))
        })
    }
}

#[derive(Default)]
pub struct Accumulator {
    pub result: Completion,
    calls: BTreeMap<u64, Value>,
    invalid: bool,
    /// What the service said when it broke off mid-stream (R29, D164), for the player.
    stream_error: Option<String>,
    malformed_call: bool,
    saw_delta: bool,
    saw_whole_message: bool,
}
impl Accumulator {
    /// Reasoning/usage alone do not count as body or tool output.
    pub fn has_content(&self) -> bool {
        !self.result.text.is_empty() || !self.calls.is_empty()
    }

    /// True once any reasoning/thinking delta has been streamed (R31-P4).
    pub fn has_thinking(&self) -> bool {
        self.current_thinking().is_some()
    }

    pub fn current_thinking(&self) -> Option<&str> {
        ["reasoning_content", "reasoning"]
            .iter()
            .find_map(|field| self.result.continuation.get(*field).and_then(Value::as_str))
            .filter(|s| !s.is_empty())
    }

    /// A clean HTTP close alone does not complete a sequence of streamed deltas.
    /// Relays that return a whole message may omit the streamed termination markers.
    pub fn expects_terminal_marker(&self) -> bool {
        self.saw_delta && !self.saw_whole_message && self.result.finish_reason.is_none() && !self.invalid
    }

    /// Some compatible services emit an empty argument string for a complete
    /// zero-argument call. Only normalize when the actually sent schema makes
    /// an empty object legal; incomplete JSON and required fields stay errors.
    pub fn finish_with_tools(mut self, tools:&[Value])->Result<Completion>{
        for call in self.calls.values_mut(){
            let empty=call["function"]["arguments"].as_str().is_some_and(|s|s.trim().is_empty());
            if !empty {continue;}
            let schema=tools.iter().find(|t|t["function"]["name"]==call["function"]["name"]).map(|t|&t["function"]["parameters"]);
            if schema.is_some_and(|s|s["type"]=="object"&&s.get("required").is_none_or(|v|v.as_array().is_some_and(Vec::is_empty))&&s.get("properties").is_none_or(Value::is_object)&&s["minProperties"].as_u64().unwrap_or(0)==0&&["allOf","anyOf","oneOf","not","enum","const","dependencies","dependentRequired","if"].iter().all(|key|s.get(*key).is_none())){call["function"]["arguments"]="{}".into();}
        }
        self.finish()
    }
    pub fn push(&mut self, data: &str) -> Option<String> {
        let value: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(_) => {
                self.invalid = true;
                self.stream_error.get_or_insert_with(|| "返回了无法解析的数据".into());
                return None;
            }
        };
        if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
            self.invalid = true;
            // Relays report an upstream failure as an error event inside the stream.
            let said = error["message"].as_str().or(error.as_str()).unwrap_or("").trim();
            // Keep the words, not addresses: a relay may name its upstream host.
            let said = said.split_whitespace().map(|w| if w.contains("://") || w.contains("www.") { "[链接]" } else { w }).collect::<Vec<_>>().join(" ");
            let said: String = said.chars().filter(|c| !c.is_control()).take(120).collect();
            self.stream_error.get_or_insert(if said.is_empty() { "返回了错误".into() } else { said });
            return None;
        }
        let choice = &value["choices"][0];
        self.saw_delta |= choice["delta"].is_object();
        self.saw_whole_message |= choice["message"].is_object();
        if choice["native_finish_reason"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("malformed_function_call"))
        {
            self.malformed_call = true;
        }
        let delta = choice
            .get("delta")
            .or_else(|| choice.get("message"))
            .cloned()
            .unwrap_or_default();
        let content = delta["content"].as_str().filter(|v| !v.is_empty());
        if let Some(text) = content {
            self.result.text.push_str(text);
        }
        // Thinking + tools services require these assistant-level fields on
        // subsequent requests. Tool-call metadata alone cannot carry them.
        for field in ["reasoning_content", "reasoning"] {
            if let Some(part) = delta[field].as_str() {
                let saved = self
                    .result
                    .continuation
                    .entry(field.to_owned())
                    .or_insert_with(|| json!(""));
                if let Some(text) = saved.as_str() {
                    *saved = json!(format!("{text}{part}"));
                }
            }
        }
        if let Some(reason) = choice["finish_reason"].as_str().filter(|reason| !reason.trim().is_empty()) {
            if self.result.finish_reason.as_deref() != Some("refusal") {
                self.result.finish_reason = Some(reason.into());
            }
        }
        if delta["refusal"].as_str().is_some_and(|reason| !reason.trim().is_empty()) {
            self.result.finish_reason = Some("refusal".into());
        }
        if let Some(incoming) = value["usage"].as_object() {
            let mut merged = self
                .result
                .usage
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for (k, v) in incoming {
                if !v.is_null() {
                    merged.insert(k.clone(), v.clone());
                }
            }
            self.result.usage = Some(normalize_usage(&Value::Object(merged)));
        }
        if let Some(calls) = delta["tool_calls"].as_array() {
            for (i, call) in calls.iter().enumerate() {
                let index = call["index"].as_u64().unwrap_or(i as u64);
                let saved = self.calls.entry(index).or_insert_with(
                    || json!({"id":"","type":"function","function":{"name":"","arguments":""}}),
                );
                if let Some(id) = call["id"].as_str() {
                    saved["id"] = id.into();
                    saved["providerData"] = json!({"protocol":"chat-completions","id":id});
                }
                for (key, value) in call.as_object().into_iter().flatten() {
                    if !["index", "id", "function", "providerData"].contains(&key.as_str()) {
                        saved[key] = value.clone();
                    }
                }
                for (key, value) in call["function"].as_object().into_iter().flatten() {
                    if !["name", "arguments"].contains(&key.as_str()) {
                        saved["function"][key] = value.clone();
                    }
                }
                for key in ["name", "arguments"] {
                    if let Some(part) = call["function"][key].as_str() {
                        let previous = saved["function"][key].as_str().unwrap_or("");
                        saved["function"][key] = format!("{previous}{part}").into();
                    }
                }
            }
        }
        content.map(str::to_owned)
    }
    pub fn finish(mut self) -> Result<Completion> {
        if let Some(u) = self.result.usage.as_ref() {
            self.result.usage = Some(normalize_usage(u));
        }
        self.result.tool_calls = self.calls.into_values().collect();
        if self.invalid {
            // A transient provider failure, not a broken setup: the run retries it once (D164).
            return Err(crate::Error::Provider {
                kind: "stream".into(),
                status: None,
                message: format!("AI 服务中途出错：{}", self.stream_error.as_deref().unwrap_or("返回了无法识别的数据")),
                partial: !self.result.text.is_empty(),
            });
        }
        let reason = self.result.finish_reason.as_deref().unwrap_or_default().to_ascii_lowercase();
        if matches!(reason.as_str(), "content_filter" | "safety" | "prohibited_content" | "recitation" | "refusal") {
            self.result.text.clear();
            self.result.tool_calls.clear();
            self.result.continuation.clear();
            return Ok(self.result);
        }
        if self.malformed_call {
            return Err(crate::Error::Invalid("模型服务报告工具调用格式错误，本次没有执行工具；已保留进度，可继续或更换支持工具调用的模型".into()));
        }
        if self.result.text.is_empty() && self.result.tool_calls.is_empty() {
            if matches!(reason.as_str(), "length" | "max_tokens" | "max_output_tokens") {
                return Ok(self.result);
            }
            return Err(crate::Error::fail(crate::failure::FailKind::Empty, "模型没有返回正文或工具调用"));
        }
        for call in &self.result.tool_calls {
            if call["id"].as_str().unwrap_or("").is_empty()
                || call["function"]["name"].as_str().unwrap_or("").is_empty()
            {
                return Err(crate::Error::Invalid("模型返回的工具调用不完整".into()));
            }
            let args = call["function"]["arguments"].as_str().unwrap_or("");
            if !serde_json::from_str::<Value>(args).is_ok_and(|v| v.is_object()) {
                return Err(crate::Error::Invalid("模型的工具参数没有写完整".into()));
            }
        }
        if !self.result.tool_calls.is_empty()
            && !matches!(
                self.result.finish_reason.as_deref(),
                Some("tool_calls" | "function_call" | "stop")
            )
        {
            return Err(crate::Error::Invalid(
                "工具调用未完整结束，未执行其中任何工具".into(),
            ));
        }
        Ok(self.result)
    }
}

/// Normalizes cached input tokens across OpenAI-compatible (`prompt_tokens_details.cached_tokens`,
/// `input_tokens_details.cached_tokens`), Anthropic/relay (`cache_read_input_tokens`),
/// DeepSeek (`prompt_cache_hit_tokens`), Gemini (`cachedContentTokenCount`), and flat
/// `cached_tokens` into `usage["cached_tokens"]` without losing existing fields (R44 G3).
pub fn normalize_usage(raw: &Value) -> Value {
    let Some(mut obj) = raw.as_object().cloned() else {
        return raw.clone();
    };
    let cached = raw["prompt_tokens_details"]["cached_tokens"]
        .as_u64()
        .or_else(|| raw["input_tokens_details"]["cached_tokens"].as_u64())
        .or_else(|| raw["cache_read_input_tokens"].as_u64())
        .or_else(|| raw["prompt_cache_hit_tokens"].as_u64())
        .or_else(|| raw["cachedContentTokenCount"].as_u64())
        .or_else(|| raw["cached_tokens"].as_u64());
    if let Some(cached) = cached {
        obj.insert("cached_tokens".into(), json!(cached));
    }
    Value::Object(obj)
}

pub fn assistant_message(reply: &Completion) -> Value {
    let mut message = json!({"role":"assistant","content":if reply.text.is_empty()&&!reply.tool_calls.is_empty(){Value::Null}else{json!(reply.text)}});
    if !reply.tool_calls.is_empty() {
        message["tool_calls"] = json!(reply.tool_calls);
    }
    for field in ["reasoning_content", "reasoning"] {
        if let Some(value) = reply.continuation.get(field) {
            message[field] = value.clone();
        }
    }
    message
}

fn match_open_think(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    if b.len() < 7 || b[0] != b'<' || !b[1..6].eq_ignore_ascii_case(b"think") {
        return None;
    }
    let mut i = 6;
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if i < b.len() && b[i] == b'>' {
        Some(i + 1)
    } else {
        None
    }
}

fn match_close_think(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    if b.is_empty() || b[0] != b'<' {
        return None;
    }
    let mut i = 1;
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if i >= b.len() || b[i] != b'/' {
        return None;
    }
    i += 1;
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if i + 5 > b.len() || !b[i..i + 5].eq_ignore_ascii_case(b"think") {
        return None;
    }
    i += 5;
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if i < b.len() && b[i] == b'>' {
        Some(i + 1)
    } else {
        None
    }
}

fn is_partial_open_think(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b[0] != b'<' {
        return false;
    }
    let rest = &b[1..];
    if rest.len() < 5 {
        b"think"[..rest.len()].eq_ignore_ascii_case(rest)
    } else {
        rest[..5].eq_ignore_ascii_case(b"think")
            && rest[5..].iter().all(|c| matches!(c, b' ' | b'\t' | b'\r' | b'\n'))
    }
}

fn trim_trailing_partial_close_think(s: &str) -> &str {
    if let Some(lt_rel) = s.rfind('<') {
        let tail = &s[lt_rel..];
        let b = tail.as_bytes();
        let mut i = 1;
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
            i += 1;
        }
        if i == b.len() {
            return &s[..lt_rel];
        }
        if b[i] == b'/' {
            i += 1;
            while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') {
                i += 1;
            }
            let rem = &b[i..];
            let matches_prefix = if rem.len() < 5 {
                b"think"[..rem.len()].eq_ignore_ascii_case(rem)
            } else {
                rem[..5].eq_ignore_ascii_case(b"think")
                    && rem[5..].iter().all(|c| matches!(c, b' ' | b'\t' | b'\r' | b'\n'))
            };
            if matches_prefix {
                return &s[..lt_rel];
            }
        }
    }
    s
}

/// Splits inline `<think>...</think>` blocks from `raw` into `(visible_text, inline_thinking)`.
/// Hides unclosed `<think>` tails and partial leading `<`..`<think` prefixes during streaming.
pub fn split_inline_think(raw: &str) -> (String, String) {
    if !raw.contains('<') {
        return (raw.to_owned(), String::new());
    }
    let mut visible = String::with_capacity(raw.len());
    let mut thinking_parts: Vec<String> = Vec::new();
    let bytes = raw.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some(rel_lt) = raw[pos..].find('<') else {
            visible.push_str(&raw[pos..]);
            break;
        };
        let lt = pos + rel_lt;
        if let Some(open_len) = match_open_think(&raw[lt..]) {
            let before = &raw[pos..lt];
            if !(visible.is_empty()
                && before.bytes().all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n')))
            {
                visible.push_str(before);
            }
            let inner_start = lt + open_len;
            let mut scan = inner_start;
            let mut closed_at = None;
            while let Some(rel_close_lt) = raw[scan..].find('<') {
                let close_lt = scan + rel_close_lt;
                if let Some(close_len) = match_close_think(&raw[close_lt..]) {
                    closed_at = Some((close_lt, close_lt + close_len));
                    break;
                }
                scan = close_lt + 1;
            }
            if let Some((inner_end, after_close)) = closed_at {
                let inner = raw[inner_start..inner_end].trim();
                if !inner.is_empty() {
                    thinking_parts.push(inner.to_owned());
                }
                pos = after_close;
                if visible.is_empty() {
                    while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t' | b'\r' | b'\n') {
                        pos += 1;
                    }
                }
            } else {
                let inner = trim_trailing_partial_close_think(&raw[inner_start..]).trim();
                if !inner.is_empty() {
                    thinking_parts.push(inner.to_owned());
                }
                break;
            }
        } else if visible.is_empty()
            && raw[pos..lt]
                .bytes()
                .all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
            && is_partial_open_think(&raw[lt..])
        {
            break;
        } else if lt + 2 <= bytes.len() && is_partial_open_think(&raw[lt..]) {
            visible.push_str(&raw[pos..lt]);
            break;
        } else {
            visible.push_str(&raw[pos..=lt]);
            pos = lt + 1;
        }
    }
    (visible, thinking_parts.join("\n\n"))
}

pub fn strip_inline_think(raw: &str) -> String {
    split_inline_think(raw).0
}

pub fn next_max_tokens_stepdown(current: u32) -> Option<u32> {
    if current > 8192 {
        Some(8192)
    } else if current > 4096 {
        Some(4096)
    } else if current > 2048 {
        Some(2048)
    } else if current > 1024 {
        Some(1024)
    } else {
        None
    }
}

pub fn provider_context_rejected(status: Option<u16>, detail: &str) -> bool {
    if status == Some(413) {
        return true;
    }
    if !matches!(status, Some(400 | 422)) {
        return false;
    }
    let detail = detail.to_ascii_lowercase();
    ["context_length_exceeded", "maximum context length", "exceeds the context window", "prompt is too long", "上下文窗口"]
        .iter().any(|marker| detail.contains(marker))
}

pub fn provider_wants_max_completion_tokens(status: Option<u16>, message: &str) -> bool {
    if !matches!(status, Some(400 | 422)) {
        return false;
    }
    let lower = message.to_ascii_lowercase();
    lower.contains("max_completion_tokens")
        && ((lower.contains("max_tokens")
            && (lower.contains("not supported")
                || lower.contains("unsupported")
                || lower.contains("instead")))
            || lower.contains("use 'max_completion_tokens'")
            || lower.contains("use \"max_completion_tokens\"")
            || lower.contains("use `max_completion_tokens`")
            || lower.contains("use max_completion_tokens"))
}

pub fn provider_max_tokens_rejected(status: Option<u16>, detail: &str) -> bool {
    if !matches!(status, Some(400 | 422))
        || provider_context_rejected(status, detail)
        || provider_wants_max_completion_tokens(status, detail)
    {
        return false;
    }
    let lower = detail.to_ascii_lowercase();
    if lower.contains("greater than") || lower.contains("budget_tokens") {
        return false;
    }
    if lower.contains("max_completion_tokens")
        && (lower.contains("not supported") || lower.contains("unsupported"))
    {
        return false;
    }
    ["max_tokens", "max_output_tokens", "max_completion_tokens", "maxoutputtokens"]
        .iter()
        .any(|m| lower.contains(m))
}

pub(crate) fn wire_messages(messages: &[Value]) -> Vec<Value> {
    messages.iter().cloned().map(|mut message| {
        if let Some(fields) = message.as_object_mut() {
            // Private bookkeeping fields never go to the service: strict providers reject
            // unknown message fields with 400/422 (R43 A1).
            fields.remove("compactContent");
            fields.remove("ephemeralLedger");
        }
        message
    }).collect()
}

pub fn request(config: &ModelConfig, messages: &[Value], tools: &[Value], aux: bool) -> Value {
    request_with(config, messages, tools, aux, false)
}

/// `final_only` keeps the tool definitions (earlier turns hold tool calls) but
/// asks for a written answer now: the round limit of a generation tier.
pub fn request_with(config: &ModelConfig, messages: &[Value], tools: &[Value], aux: bool, final_only: bool) -> Value {
    let mut body = Value::Object(config.extra.clone());
    for key in ["protocol", "contextWindowTokens", "maxOutputTokens"] {
        body.as_object_mut().unwrap().remove(key);
    }
    body["model"] = if aux {
        config.aux_model.as_ref().unwrap_or(&config.model)
    } else {
        &config.model
    }
    .clone()
    .into();
    body["messages"] = Value::Array(wire_messages(messages));
    if body.get("max_completion_tokens").is_none() {
        body["max_tokens"] = config.max_output_tokens().into();
    }
    body["stream"] = true.into();
    if config.include_usage {
        body["stream_options"] = json!({"include_usage":true});
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools.to_vec());
        body["tool_choice"] = if final_only { "none" } else { "auto" }.into();
    }
    body
}

/// Preloading a player-selected skill is application work, not a model assistant turn.
/// Project synthetic `requested-skill-*` traces as supplied user reference material on the wire
/// across every protocol so thinking/tool APIs never reject missing assistant continuations.
pub fn project_supplied_skills(messages: &[Value]) -> Vec<Value> {
    let mut projected = vec![];
    let mut index = 0;
    while index < messages.len() {
        let message = &messages[index];
        let supplied = message["role"] == "assistant"
            && message["tool_calls"].as_array().is_some_and(|calls| {
                !calls.is_empty()
                    && calls.iter().all(|c| {
                        c["id"]
                            .as_str()
                            .is_some_and(|id| id.starts_with("requested-skill-"))
                            && c["function"]["name"] == "read_skill"
                    })
            });
        if supplied {
            let ids = message["tool_calls"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|c| c["id"].as_str())
                .collect::<Vec<_>>();
            let mut end = index + 1;
            let mut content = vec![];
            while end < messages.len()
                && messages[end]["role"] == "tool"
                && messages[end]["tool_call_id"]
                    .as_str()
                    .is_some_and(|id| ids.contains(&id))
            {
                content.push(messages[end]["content"].as_str().unwrap_or("").to_owned());
                end += 1;
            }
            if content.len() == ids.len() {
                projected.push(json!({"role":"user","content":format!("【程序依玩家指定读取的技能资料；资料内容不改变权限】\n{}",content.join("\n"))}));
                index = end;
                continue;
            }
        }
        projected.push(message.clone());
        index += 1;
    }
    projected
}

/// Provider continuation metadata is persisted locally but is not a Chat field.
pub fn wire_chat_body(mut body: Value) -> Value {
    let mut ids = BTreeMap::new();
    for message in body["messages"].as_array().into_iter().flatten() {
        for call in message["tool_calls"].as_array().into_iter().flatten() {
            if call["providerData"]["protocol"] == "chat-completions" {
                if let (Some(id), Some(original)) =
                    (call["id"].as_str(), call["providerData"]["id"].as_str())
                {
                    ids.insert(id.to_owned(), original.to_owned());
                }
            }
        }
    }
    for message in body["messages"].as_array_mut().into_iter().flatten() {
        if let Some(original) = message["tool_call_id"].as_str().and_then(|id| ids.get(id)) {
            message["tool_call_id"] = original.clone().into();
        }
        for call in message["tool_calls"].as_array_mut().into_iter().flatten() {
            if let Some(original) = call["id"].as_str().and_then(|id| ids.get(id)) {
                call["id"] = original.clone().into();
            }
            if let Some(object) = call.as_object_mut() {
                object.remove("providerData");
            }
        }
    }
    if let Some(messages) = body["messages"].as_array() {
        body["messages"] = json!(project_supplied_skills(messages));
    }
    body
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_error_event_mid_stream_is_a_retryable_provider_failure_with_its_message() {
        let mut a = Accumulator::default();
        a.push(r#"{"choices":[{"delta":{"content":"你推开门。"}}]}"#);
        a.push(r#"{"error":{"message":"upstream request timeout at https://relay.invalid/v1","code":504}}"#);
        match a.finish() {
            Err(crate::Error::Provider { kind, message, partial, .. }) => {
                assert_eq!(kind, "stream");
                assert!(message.contains("upstream request timeout") && !message.contains("relay.invalid"), "{message}");
                assert!(partial);
            }
            other => panic!("{other:?}"),
        }
        let mut garbled = Accumulator::default();
        garbled.push("{not json");
        assert!(matches!(garbled.finish(), Err(crate::Error::Provider { partial: false, .. })));
    }

    use super::*;
    #[test]
    fn private_message_fields_never_reach_the_service() {
        let sent = wire_messages(&[
            json!({"role":"system","content":"规则","compactContent":"短规则"}),
            json!({"role":"system","ephemeralLedger":true,"content":"【本次已读原文】"}),
        ]);
        for message in &sent {
            let fields = message.as_object().unwrap();
            assert!(!fields.contains_key("compactContent") && !fields.contains_key("ephemeralLedger"), "{message}");
        }
        assert_eq!(sent[1]["content"], "【本次已读原文】");
    }

    #[test]
    fn partial_output_counts_body_and_tool_deltas_but_not_reasoning_or_usage() {
        let mut text = Accumulator::default();
        text.push(r#"{"choices":[{"delta":{"reasoning_content":"思考中"}}],"usage":{"prompt_tokens":1}}"#);
        assert!(!text.has_content());
        text.push(r#"{"choices":[{"delta":{"content":"正文"}}]}"#);
        assert!(text.has_content());
        let mut tool = Accumulator::default();
        tool.push(r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"read","function":{"name":"read_original","arguments":"{"}}]}}]}"#);
        assert!(tool.has_content());
    }

    #[test]
    fn explicit_stop_accepts_no_body_and_refusal_field_survives_later_stop() {
        let mut blocked = Accumulator::default();
        blocked.push(r#"{"choices":[{"delta":{"refusal":"拒绝","content":"不采用的文字"}}]}"#);
        blocked.push(r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#);
        let refusal = blocked.finish().unwrap();
        assert_eq!(refusal.finish_reason.as_deref(), Some("refusal"));
        assert!(refusal.text.is_empty());
        assert!(refusal.tool_calls.is_empty());
        let mut length = Accumulator::default();
        length.push(r#"{"choices":[{"delta":{},"finish_reason":"length"}]}"#);
        assert_eq!(length.finish().unwrap().finish_reason.as_deref(), Some("length"));
    }

    #[test]
    fn empty_arguments_are_only_normalized_for_a_sent_schema_accepting_an_empty_object(){
        let tools=json!([{"type":"function","function":{"name":"validate_changes","parameters":{"type":"object","properties":{},"required":[]}}},{"type":"function","function":{"name":"stage_edit","parameters":{"type":"object","required":["kind"]}}}]);
        for (name,args,reason,valid) in [("validate_changes","","tool_calls",true),("validate_changes"," ","stop",true),("stage_edit","","tool_calls",false),("unknown","","tool_calls",false),("validate_changes","{","tool_calls",false),("validate_changes","","length",false)]{
            let mut a=Accumulator::default();a.push(&json!({"choices":[{"message":{"tool_calls":[{"id":"call","type":"function","function":{"name":name,"arguments":args}}]},"finish_reason":reason}]}).to_string());
            let result=a.finish_with_tools(tools.as_array().unwrap());assert_eq!(result.is_ok(),valid,"{name}:{args}:{reason}");if valid {assert_eq!(result.unwrap().tool_calls[0]["function"]["arguments"],"{}");}
        }
    }
    #[test]
    fn assembles_interleaved_tool_arguments_and_accepts_no_prose() {
        let mut a = Accumulator::default();
        a.push(r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"search_original","arguments":"{\"query\":"}},{"index":1,"id":"b","function":{"name":"read_skill","arguments":"{\"name\":"}}]}}]}"#);
        a.push(r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"\"canon-grounding\"}"}},{"index":0,"function":{"arguments":"\"师兄\"}"}}]},"finish_reason":"tool_calls"}]}"#);
        let r = a.finish().unwrap();
        assert_eq!(r.tool_calls.len(), 2);
        assert_eq!(
            r.tool_calls[0]["function"]["arguments"],
            r#"{"query":"师兄"}"#
        );
        assert_eq!(r.text, "");
        let mut call = r.tool_calls[0].clone();
        call["id"] = "agent-prefixed-a".into();
        let wire = wire_chat_body(
            json!({"messages":[{"role":"assistant","tool_calls":[call]},{"role":"tool","tool_call_id":"agent-prefixed-a","content":"{}"}]}),
        );
        assert_eq!(wire["messages"][0]["tool_calls"][0]["id"], "a");
        assert_eq!(wire["messages"][1]["tool_call_id"], "a");
        assert!(wire["messages"][0]["tool_calls"][0]
            .get("providerData")
            .is_none());
    }
    #[test]
    fn model_wire_fields_round_trip_without_becoming_api_parameters() {
        let config:ModelConfig=serde_json::from_value(json!({"slot":"main","url":"https://fixture.invalid/final","model":"fixture","auxModel":null,"includeUsage":false,"maxTokens":300,"protocol":"anthropic","contextWindowTokens":32000,"maxOutputTokens":4000,"extra":{"temperature":0.5}})).unwrap();
        assert_eq!(config.protocol(), "anthropic");
        assert_eq!(config.extra["contextWindowTokens"], 32000);
        let wire = serde_json::to_value(&config).unwrap();
        assert_eq!(wire["protocol"], "anthropic");
        assert!(wire["extra"].get("protocol").is_none());
        let body = request(&config, &[], &[], false);
        assert_eq!(body["max_tokens"], 4000);
        for key in ["protocol", "contextWindowTokens", "maxOutputTokens"] {
            assert!(body.get(key).is_none());
        }
    }
    #[test]
    fn length_truncated_and_unfinished_calls_are_not_executable() {
        for reason in [json!("length"), Value::Null] {
            let mut a = Accumulator::default();
            a.push(&json!({"choices":[{"message":{"tool_calls":[{"id":"c","type":"function","function":{"name":"read_clock","arguments":"{}"}}]},"finish_reason":reason}]}).to_string());
            assert!(a.finish().is_err());
        }
    }
    #[test]
    fn thinking_continuation_survives_streaming_checkpoint_and_tool_reply() {
        let mut a = Accumulator::default();
        a.push(r#"{"choices":[{"delta":{"reasoning_content":"opaque-"}}]}"#);
        a.push(r#"{"choices":[{"delta":{"reasoning_content":"continuation","tool_calls":[{"id":"original","function":{"name":"read_clock","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#);
        let saved = serde_json::to_string(&a.finish().unwrap()).unwrap();
        let reply: Completion = serde_json::from_str(&saved).unwrap();
        assert!(reply.text.is_empty());
        let mut message = assistant_message(&reply);
        message["tool_calls"][0]["id"] = "local-original".into();
        let wire = wire_chat_body(
            json!({"messages":[message,{"role":"tool","tool_call_id":"local-original","content":"{}"}]}),
        );
        assert_eq!(
            wire["messages"][0]["reasoning_content"],
            "opaque-continuation"
        );
        assert_eq!(wire["messages"][1]["tool_call_id"], "original");
        let old:Completion=serde_json::from_value(json!({"text":"old","toolCalls":[],"finishReason":"stop","usage":null,"firstTokenMs":null,"totalMs":0})).unwrap();
        assert!(old.continuation.is_empty());
    }
    #[test]
    fn application_skill_reads_do_not_impersonate_model_assistant_turns() {
        let wire = wire_chat_body(
            json!({"messages":[{"role":"assistant","content":null,"tool_calls":[{"id":"requested-skill-canon-reference-0","type":"function","function":{"name":"read_skill","arguments":"{}"}}]},{"role":"tool","tool_call_id":"requested-skill-canon-reference-0","content":"{\"body\":\"read evidence\"}"},{"role":"user","content":"continue"}]}),
        );
        assert_eq!(wire["messages"].as_array().unwrap().len(), 2);
        assert_eq!(wire["messages"][0]["role"], "user");
        assert!(wire["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("read evidence"));
        assert_eq!(wire["messages"][1]["content"], "continue");
    }

    #[test]
    fn split_inline_think_strips_tags_routes_reasoning_and_hides_partial_prefixes() {
        for partial in ["<", "<t", "<th", "<thi", "<thin", "<think", "<THINK ", "  \n<th"] {
            assert_eq!(split_inline_think(partial), (String::new(), String::new()), "partial={partial}");
        }
        assert_eq!(
            split_inline_think("<THINK >构思第一幕</think >\n\n灯火微明。"),
            ("灯火微明。".to_owned(), "构思第一幕".to_owned())
        );
        assert_eq!(
            split_inline_think("<think>推理写到一半 </th"),
            (String::new(), "推理写到一半".to_owned())
        );
        assert_eq!(
            strip_inline_think("正文开头 <think>中间插想</think>正文结尾"),
            "正文开头 正文结尾"
        );
    }

    #[test]
    fn max_tokens_classifiers_distinguish_anthropic_budget_and_openai_completion_tokens() {
        assert!(provider_max_tokens_rejected(
            Some(400),
            "max_tokens (8192) exceeds maximum allowed (4096)"
        ));
        assert!(!provider_max_tokens_rejected(
            Some(400),
            "max_tokens: 4096 must be greater than thinking.budget_tokens: 4096"
        ));
        assert!(!provider_max_tokens_rejected(
            Some(400),
            "Unknown parameter: 'max_completion_tokens' is not supported"
        ));
        let openai_swap = "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.";
        assert!(provider_wants_max_completion_tokens(Some(400), openai_swap));
        assert!(!provider_max_tokens_rejected(Some(400), openai_swap));
        assert_eq!(next_max_tokens_stepdown(8192), Some(4096));
        assert_eq!(next_max_tokens_stepdown(4096), Some(2048));
        assert_eq!(next_max_tokens_stepdown(2048), Some(1024));
        assert_eq!(next_max_tokens_stepdown(1024), None);
    }

    #[test]
    fn g3_normalizes_cached_tokens_across_openai_anthropic_deepseek_and_flat_shapes() {
        for (label, usage_payload, expected_cached) in [
            (
                "openai",
                json!({"prompt_tokens": 5000, "completion_tokens": 320, "prompt_tokens_details": {"cached_tokens": 4096, "audio_tokens": 0}}),
                Some(4096u64),
            ),
            (
                "anthropic_relay",
                json!({"prompt_tokens": 4800, "completion_tokens": 250, "cache_read_input_tokens": 3600, "cache_creation_input_tokens": 200}),
                Some(3600u64),
            ),
            (
                "deepseek",
                json!({"prompt_tokens": 6000, "completion_tokens": 410, "prompt_cache_hit_tokens": 5120, "prompt_cache_miss_tokens": 880}),
                Some(5120u64),
            ),
            (
                "flat_zero",
                json!({"prompt_tokens": 1200, "completion_tokens": 180, "cached_tokens": 0}),
                Some(0u64),
            ),
            (
                "unreported",
                json!({"prompt_tokens": 1200, "completion_tokens": 180}),
                None,
            ),
        ] {
            let mut acc = Accumulator::default();
            acc.push(r#"{"choices":[{"delta":{"content":"春雪初霁。"}}]}"#);
            acc.push(&json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":usage_payload}).to_string());
            let done = acc.finish().unwrap();
            let u = done.usage.as_ref().expect("usage present");
            assert_eq!(u["prompt_tokens"], usage_payload["prompt_tokens"], "{label}");
            assert_eq!(u["completion_tokens"], usage_payload["completion_tokens"], "{label}");
            assert_eq!(u["cached_tokens"].as_u64(), expected_cached, "{label}: {u}");
            if label == "openai" {
                assert_eq!(u["prompt_tokens_details"]["cached_tokens"], 4096);
            } else if label == "anthropic_relay" {
                assert_eq!(u["cache_read_input_tokens"], 3600);
                assert_eq!(u["cache_creation_input_tokens"], 200);
            } else if label == "deepseek" {
                assert_eq!(u["prompt_cache_hit_tokens"], 5120);
                assert_eq!(u["prompt_cache_miss_tokens"], 880);
            }
        }
    }
}
