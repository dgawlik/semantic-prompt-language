use crate::catalog::{DecisionProfile, ModelProfile, SignatureCatalog};
use crate::trace::EffectOutcome;
use crate::value::{
    canonical_json_parse, canonical_json_stringify, json_value_to_serde, serde_to_json_value,
    JsonValue, SplErrorValue,
};
use crate::vm::EffectDispatchResult;
use serde_json::{json, Value as SerdeValue};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS: u64 = 60_000;
const MAX_RETRIES: usize = 2;

pub struct OpenAiAdapter {
    catalog: SignatureCatalog,
    http: reqwest::Client,
    api_key_override: Option<String>,
    base_url_override: Option<String>,
}

impl OpenAiAdapter {
    pub fn new(catalog: SignatureCatalog) -> Self {
        Self {
            catalog,
            http: reqwest::Client::new(),
            api_key_override: None,
            base_url_override: None,
        }
    }

    pub fn with_overrides(
        catalog: SignatureCatalog,
        api_key: Option<String>,
        base_url: Option<String>,
    ) -> Self {
        Self {
            catalog,
            http: reqwest::Client::new(),
            api_key_override: api_key,
            base_url_override: base_url,
        }
    }

    fn resolve_api_key(&self) -> Result<String, SplErrorValue> {
        if let Some(ref k) = self.api_key_override {
            if !k.is_empty() {
                return Ok(k.clone());
            }
        }
        match std::env::var("OPENAI_API_KEY") {
            Ok(k) if !k.trim().is_empty() => Ok(k),
            _ => Err(SplErrorValue::new(
                "MODEL_ERROR",
                "OPENAI_API_KEY environment variable is not set",
                false,
            )),
        }
    }

    fn resolve_base_url(&self) -> String {
        if let Some(ref u) = self.base_url_override {
            return u.trim_end_matches('/').to_string();
        }
        std::env::var("OPENAI_BASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_OPENAI_BASE_URL.to_string())
            .trim_end_matches('/')
            .to_string()
    }

    async fn post_json(
        &self,
        path: &str,
        body: &SerdeValue,
        timeout_ms: u64,
    ) -> Result<(SerdeValue, Option<String>), SplErrorValue> {
        let api_key = self.resolve_api_key()?;
        let url = format!("{}{}", self.resolve_base_url(), path);
        let timeout = Duration::from_millis(timeout_ms);

        let mut last_err: Option<SplErrorValue> = None;
        for attempt in 0..=MAX_RETRIES {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(250 * (1u64 << (attempt - 1)))).await;
            }
            let resp_res = self
                .http
                .post(&url)
                .timeout(timeout)
                .bearer_auth(&api_key)
                .header("Content-Type", "application/json")
                .json(body)
                .send()
                .await;

            match resp_res {
                Ok(resp) => {
                    let status = resp.status();
                    let req_id = resp
                        .headers()
                        .get("x-request-id")
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string());
                    let text = resp.text().await.unwrap_or_default();
                    if status.is_success() {
                        let parsed: SerdeValue = serde_json::from_str(&text).map_err(|e| {
                            SplErrorValue::new(
                                "MODEL_ERROR",
                                format!("OpenAI returned invalid JSON: {e}"),
                                true,
                            )
                        })?;
                        return Ok((parsed, req_id));
                    }
                    let retryable = status.as_u16() == 429 || status.is_server_error();
                    let err = SplErrorValue::new(
                        "MODEL_ERROR",
                        format!("OpenAI HTTP {}: {}", status.as_u16(), truncate_msg(&text, 400)),
                        retryable,
                    );
                    if !retryable || attempt == MAX_RETRIES {
                        return Err(err);
                    }
                    last_err = Some(err);
                }
                Err(e) => {
                    let err = SplErrorValue::new(
                        "MODEL_ERROR",
                        format!("OpenAI request failed: {e}"),
                        true,
                    );
                    if attempt == MAX_RETRIES {
                        return Err(err);
                    }
                    last_err = Some(err);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| {
            SplErrorValue::new("MODEL_ERROR", "OpenAI request failed", true)
        }))
    }

    pub async fn ask(
        &self,
        profile_name: &str,
        args: &BTreeMap<String, JsonValue>,
        schema: &JsonValue,
    ) -> EffectDispatchResult {
        let start = Instant::now();
        let Some(profile) = self.catalog.models.get(profile_name) else {
            return EffectDispatchResult {
                outcome: EffectOutcome::Error {
                    error: SplErrorValue::new(
                        "MODEL_ERROR",
                        format!("Model profile '{profile_name}' not found"),
                        false,
                    ),
                },
                non_normative_meta: None,
            };
        };

        match self.ask_inner(profile, args, schema).await {
            Ok((val, mut meta)) => {
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Ok {
                        value: val,
                        decision_scores: None,
                        confidence: None,
                    },
                    non_normative_meta: Some(meta),
                }
            }
            Err(err) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Error { error: err },
                    non_normative_meta: Some(meta),
                }
            }
        }
    }

    async fn ask_inner(
        &self,
        profile: &ModelProfile,
        args: &BTreeMap<String, JsonValue>,
        schema: &JsonValue,
    ) -> Result<(JsonValue, BTreeMap<String, JsonValue>), SplErrorValue> {
        let prompt = match args.get("prompt") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err(SplErrorValue::new("INVALID_ARGUMENT", "Missing prompt", false)),
        };

        let is_plain_text = match schema {
            JsonValue::Object(m) => {
                matches!(m.get("type"), Some(JsonValue::String(t)) if t == "string")
                    && !m.contains_key("enum")
            }
            _ => false,
        };

        let is_object_schema = match schema {
            JsonValue::Object(m) => {
                matches!(m.get("type"), Some(JsonValue::String(t)) if t == "object")
            }
            _ => false,
        };
        let needs_wrapper = !is_plain_text && !is_object_schema;

        let wire_schema = if needs_wrapper {
            let mut props = BTreeMap::new();
            props.insert("value".into(), schema.clone());
            let mut obj = BTreeMap::new();
            obj.insert("additionalProperties".into(), JsonValue::Bool(false));
            obj.insert("properties".into(), JsonValue::Object(props));
            obj.insert(
                "required".into(),
                JsonValue::Array(vec![JsonValue::String("value".into())]),
            );
            obj.insert("type".into(), JsonValue::String("object".into()));
            JsonValue::Object(obj)
        } else {
            schema.clone()
        };

        let user_content = if let Some(input_val) = args.get("input") {
            let canon = canonical_json_stringify(input_val).unwrap_or_default();
            format!("{prompt}\n\nINPUT_DATA:\n{canon}")
        } else {
            prompt.to_string()
        };

        let mut input_messages = Vec::new();
        if let Some(JsonValue::String(sys)) = args.get("system") {
            input_messages.push(json!({ "role": "system", "content": sys }));
        }
        input_messages.push(json!({ "role": "user", "content": user_content }));

        let text_format = if is_plain_text {
            json!({ "type": "text" })
        } else {
            let wire_serde = json_value_to_serde(&wire_schema).map_err(|e| {
                SplErrorValue::new("MODEL_SCHEMA_ERROR", format!("Invalid wire schema: {e}"), false)
            })?;
            json!({
                "type": "json_schema",
                "name": "spl_output",
                "strict": profile.strict_schema,
                "schema": wire_serde,
            })
        };

        let mut req_body = serde_json::Map::new();
        req_body.insert("model".into(), json!(profile.model));
        req_body.insert("input".into(), SerdeValue::Array(input_messages));
        req_body.insert("max_output_tokens".into(), json!(profile.max_output_tokens));
        req_body.insert("store".into(), json!(profile.store.unwrap_or(false)));
        req_body.insert("text".into(), json!({ "format": text_format }));
        if let Some(temp) = profile.temperature {
            req_body.insert("temperature".into(), json!(temp));
        }
        if let Some(ref eff) = profile.reasoning_effort {
            req_body.insert("reasoning".into(), json!({ "effort": eff }));
        }

        let (resp_json, header_req_id) = self
            .post_json(
                "/responses",
                &SerdeValue::Object(req_body),
                profile.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
            )
            .await?;

        let raw_text = extract_responses_output_text(&resp_json).ok_or_else(|| {
            SplErrorValue::new(
                "MODEL_SCHEMA_ERROR",
                "OpenAI Responses API returned no output text",
                true,
            )
        })?;

        let mut meta = BTreeMap::new();
        if let Some(id) = resp_json
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or(header_req_id)
        {
            meta.insert("provider_request_id".into(), JsonValue::String(id));
        }
        if let Some(usage) = resp_json.get("usage") {
            if let Ok(u) = serde_to_json_value(usage) {
                meta.insert("usage".into(), u);
            }
        }

        if is_plain_text {
            return Ok((JsonValue::String(raw_text), meta));
        }

        let parsed = canonical_json_parse(raw_text.trim()).map_err(|e| {
            SplErrorValue::new(
                "MODEL_SCHEMA_ERROR",
                format!("Model returned invalid JSON for schema: {e}"),
                true,
            )
        })?;

        let unwrapped = if needs_wrapper {
            match parsed {
                JsonValue::Object(mut obj) => obj.remove("value").ok_or_else(|| {
                    SplErrorValue::new(
                        "MODEL_SCHEMA_ERROR",
                        "Wrapped model response missing 'value' property",
                        true,
                    )
                })?,
                _ => {
                    return Err(SplErrorValue::new(
                        "MODEL_SCHEMA_ERROR",
                        "Wrapped model response was not a JSON object",
                        true,
                    ))
                }
            }
        } else {
            parsed
        };

        Ok((unwrapped, meta))
    }

    pub async fn decide(
        &self,
        profile_name: &str,
        args: &BTreeMap<String, JsonValue>,
        options: &[String],
    ) -> EffectDispatchResult {
        let start = Instant::now();
        let Some(profile) = self.catalog.decisions.get(profile_name) else {
            return EffectDispatchResult {
                outcome: EffectOutcome::Error {
                    error: SplErrorValue::new(
                        "DECISION_ERROR",
                        format!("Decision profile '{profile_name}' not found"),
                        false,
                    ),
                },
                non_normative_meta: None,
            };
        };

        match self.decide_inner(profile, args, options).await {
            Ok((choice, scores, confidence, mut meta)) => {
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Ok {
                        value: choice.map(JsonValue::String).unwrap_or(JsonValue::Null),
                        decision_scores: Some(scores),
                        confidence: Some(confidence),
                    },
                    non_normative_meta: Some(meta),
                }
            }
            Err(err) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Error { error: err },
                    non_normative_meta: Some(meta),
                }
            }
        }
    }

    async fn decide_inner(
        &self,
        profile: &DecisionProfile,
        args: &BTreeMap<String, JsonValue>,
        options: &[String],
    ) -> Result<(Option<String>, BTreeMap<String, f64>, f64, BTreeMap<String, JsonValue>), SplErrorValue>
    {
        if profile.adapter != "openai_logprobs" {
            return Err(SplErrorValue::new(
                "DECISION_ERROR",
                format!("Unsupported decision adapter '{}'", profile.adapter),
                false,
            ));
        }
        let prompt = match args.get("prompt") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err(SplErrorValue::new("INVALID_ARGUMENT", "Missing prompt", false)),
        };

        // Map each option to an unambiguous single-token label: "0", "1", ... or "A", "B", ...
        let labels: Vec<String> = (0..options.len())
            .map(|i| {
                if i < 26 {
                    ((b'A' + i as u8) as char).to_string()
                } else {
                    i.to_string()
                }
            })
            .collect();

        let mut option_lines = String::new();
        for (lbl, opt) in labels.iter().zip(options.iter()) {
            option_lines.push_str(&format!("{lbl}: {opt}\n"));
        }

        let mut user_content = format!(
            "{prompt}\n\nChoose exactly ONE option and reply with ONLY its single-character label:\n{option_lines}"
        );
        if let Some(ctx) = args.get("context") {
            if let Ok(canon) = canonical_json_stringify(ctx) {
                user_content.push_str(&format!("\nCONTEXT:\n{canon}"));
            }
        }

        let mut messages = Vec::new();
        let sys_msg = match args.get("system") {
            Some(JsonValue::String(s)) => format!(
                "{s}\nReply with ONLY the single label character corresponding to the best option."
            ),
            _ => "You are a strict classifier. Reply with ONLY the single label character corresponding to the best option.".to_string(),
        };
        messages.push(json!({ "role": "system", "content": sys_msg }));
        messages.push(json!({ "role": "user", "content": user_content }));

        let mut req_body = serde_json::Map::new();
        req_body.insert("model".into(), json!(profile.model));
        req_body.insert("messages".into(), SerdeValue::Array(messages));
        req_body.insert("max_tokens".into(), json!(1));
        req_body.insert("logprobs".into(), json!(true));
        req_body.insert("top_logprobs".into(), json!(profile.top_logprobs.clamp(1, 20)));
        req_body.insert("store".into(), json!(profile.store.unwrap_or(false)));
        if let Some(temp) = profile.temperature {
            req_body.insert("temperature".into(), json!(temp));
        }

        let (resp_json, header_req_id) = self
            .post_json(
                "/chat/completions",
                &SerdeValue::Object(req_body),
                profile.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
            )
            .await?;

        let choice0 = resp_json
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .ok_or_else(|| {
                SplErrorValue::new("DECISION_ERROR", "OpenAI returned no completion choices", true)
            })?;

        // Extract logprobs from first token
        let mut raw_logprobs: Vec<f64> = vec![-100.0; options.len()];
        let mut matched_any = false;

        if let Some(top_arr) = choice0
            .get("logprobs")
            .and_then(|l| l.get("content"))
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .and_then(|tok| tok.get("top_logprobs"))
            .and_then(|t| t.as_array())
        {
            for entry in top_arr {
                let tok = entry.get("token").and_then(|t| t.as_str()).unwrap_or("").trim();
                let lp = entry.get("logprob").and_then(|v| v.as_f64()).unwrap_or(-100.0);
                for (idx, (lbl, opt)) in labels.iter().zip(options.iter()).enumerate() {
                    if tok == lbl || tok.eq_ignore_ascii_case(opt) {
                        if !matched_any || lp > raw_logprobs[idx] {
                            raw_logprobs[idx] = lp;
                        }
                        matched_any = true;
                    }
                }
            }
        }

        // Fallback to message.content if logprobs did not include candidate tokens
        if !matched_any {
            let content = choice0
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .trim();
            for (idx, (lbl, opt)) in labels.iter().zip(options.iter()).enumerate() {
                if content == lbl || content.eq_ignore_ascii_case(opt) {
                    raw_logprobs[idx] = 0.0;
                    matched_any = true;
                    break;
                }
            }
        }

        if !matched_any {
            return Err(SplErrorValue::new(
                "MODEL_SCHEMA_ERROR",
                "Decision model output did not match any candidate option",
                true,
            ));
        }

        // Numerically stable softmax
        let max_lp = raw_logprobs
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        let exps: Vec<f64> = raw_logprobs.iter().map(|lp| (lp - max_lp).exp()).collect();
        let sum_exp: f64 = exps.iter().sum();
        let probs: Vec<f64> = exps.iter().map(|e| e / sum_exp).collect();

        // Deterministic argmax (ties broken by lowest option index)
        let mut best_idx = 0usize;
        let mut best_prob = probs[0];
        for (idx, &p) in probs.iter().enumerate().skip(1) {
            if p > best_prob {
                best_prob = p;
                best_idx = idx;
            }
        }

        let mut scores = BTreeMap::new();
        for (opt, &p) in options.iter().zip(probs.iter()) {
            scores.insert(opt.clone(), if p == 0.0 { 0.0 } else { p });
        }

        let min_conf = args.get("min_confidence").and_then(|v| match v {
            JsonValue::Float(f) => Some(*f),
            JsonValue::Int(i) => Some(*i as f64),
            _ => None,
        });

        let selected = match min_conf {
            Some(threshold) if best_prob < threshold => None,
            _ => Some(options[best_idx].clone()),
        };

        let mut meta = BTreeMap::new();
        if let Some(id) = resp_json
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or(header_req_id)
        {
            meta.insert("provider_request_id".into(), JsonValue::String(id));
        }
        if let Some(usage) = resp_json.get("usage") {
            if let Ok(u) = serde_to_json_value(usage) {
                meta.insert("usage".into(), u);
            }
        }

        Ok((selected, scores, best_prob, meta))
    }

    /// Native `web.search` via OpenAI Responses API `web_search` tool (VM-SPEC.md §6.2).
    pub async fn web_search(&self, args: &BTreeMap<String, JsonValue>) -> EffectDispatchResult {
        let start = Instant::now();
        let policy = &self.catalog.web.search;
        if !policy.enabled {
            return EffectDispatchResult {
                outcome: EffectOutcome::Error {
                    error: SplErrorValue::new(
                        "POLICY_DENIED",
                        "web.search is disabled by catalog policy",
                        false,
                    ),
                },
                non_normative_meta: None,
            };
        }

        match self.web_search_inner(args, policy.max_results_cap).await {
            Ok((results, mut meta)) => {
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Ok {
                        value: results,
                        decision_scores: None,
                        confidence: None,
                    },
                    non_normative_meta: Some(meta),
                }
            }
            Err(err) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Error { error: err },
                    non_normative_meta: Some(meta),
                }
            }
        }
    }

    async fn web_search_inner(
        &self,
        args: &BTreeMap<String, JsonValue>,
        max_cap: u64,
    ) -> Result<(JsonValue, BTreeMap<String, JsonValue>), SplErrorValue> {
        let query = match args.get("query") {
            Some(JsonValue::String(s)) => s.clone(),
            _ => return Err(SplErrorValue::new("INVALID_ARGUMENT", "Missing search query", false)),
        };
        let requested = match args.get("max_results") {
            Some(JsonValue::Int(i)) if *i > 0 => *i as u64,
            _ => max_cap.max(1),
        };
        let limit = requested.min(max_cap) as usize;

        let domain = match args.get("domain") {
            Some(JsonValue::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            _ => None,
        };

        let search_model = std::env::var("SPL_WEB_SEARCH_MODEL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.catalog.models.get("default").map(|m| m.model.clone()))
            .unwrap_or_else(|| "gpt-4.1-mini".to_string());

        let mut tool_obj = serde_json::Map::new();
        tool_obj.insert("type".into(), json!("web_search"));
        if let Some(ref d) = domain {
            tool_obj.insert("filters".into(), json!({ "allowed_domains": [d] }));
        }

        let results_schema = json!({
            "type": "object",
            "properties": {
                "results": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": { "type": "string" },
                            "url": { "type": "string" },
                            "snippet": { "type": "string" }
                        },
                        "required": ["title", "url", "snippet"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["results"],
            "additionalProperties": false
        });

        let prompt = if let Some(ref d) = domain {
            format!("Search the web on domain '{d}' for: {query}. Return up to {limit} factual results with title, url, and concise snippet.")
        } else {
            format!("Search the web for: {query}. Return up to {limit} factual results with title, url, and concise snippet.")
        };

        let req_body = json!({
            "model": search_model,
            "tools": [SerdeValue::Object(tool_obj)],
            "input": prompt,
            "store": false,
            "text": {
                "format": {
                    "type": "json_schema",
                    "name": "web_search_results",
                    "strict": true,
                    "schema": results_schema
                }
            }
        });

        let (resp_json, header_req_id) = self
            .post_json("/responses", &req_body, DEFAULT_TIMEOUT_MS)
            .await
            .map_err(|mut e| {
                e.code = "WEB_ERROR".to_string();
                e
            })?;

        let mut meta = BTreeMap::new();
        if let Some(id) = resp_json
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or(header_req_id)
        {
            meta.insert("provider_request_id".into(), JsonValue::String(id));
        }

        let mut items: Vec<JsonValue> = Vec::new();
        if let Some(raw_text) = extract_responses_output_text(&resp_json) {
            if let Ok(JsonValue::Object(mut obj)) = canonical_json_parse(raw_text.trim()) {
                if let Some(JsonValue::Array(arr)) = obj.remove("results") {
                    items = arr;
                }
            }
        }

        // Fallback: extract url_citation annotations from Responses output if structured list was empty
        if items.is_empty() {
            if let Some(outputs) = resp_json.get("output").and_then(|v| v.as_array()) {
                for item in outputs {
                    if let Some(contents) = item.get("content").and_then(|v| v.as_array()) {
                        for c in contents {
                            if let Some(annots) = c.get("annotations").and_then(|v| v.as_array()) {
                                for a in annots {
                                    if a.get("type").and_then(|v| v.as_str()) == Some("url_citation") {
                                        let url = a.get("url").and_then(|v| v.as_str()).unwrap_or("");
                                        let title = a.get("title").and_then(|v| v.as_str()).unwrap_or(url);
                                        let mut rec = BTreeMap::new();
                                        rec.insert("snippet".into(), JsonValue::String(String::new()));
                                        rec.insert("title".into(), JsonValue::String(title.into()));
                                        rec.insert("url".into(), JsonValue::String(url.into()));
                                        items.push(JsonValue::Object(rec));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        items.truncate(limit);
        Ok((JsonValue::Array(items), meta))
    }
}

fn extract_responses_output_text(resp: &SerdeValue) -> Option<String> {
    if let Some(s) = resp.get("output_text").and_then(|v| v.as_str()) {
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    let outputs = resp.get("output")?.as_array()?;
    let mut parts = Vec::new();
    for item in outputs {
        if let Some(contents) = item.get("content").and_then(|v| v.as_array()) {
            for c in contents {
                if let Some(t) = c.get("text").and_then(|v| v.as_str()) {
                    parts.push(t);
                }
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn truncate_msg(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}
