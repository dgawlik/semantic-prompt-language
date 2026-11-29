use crate::catalog::SignatureCatalog;
use crate::schema::validate_json_against_schema;
use crate::trace::EffectOutcome;
use crate::value::{
    canonical_json_parse, json_value_to_serde, serde_to_json_value, JsonValue, SplErrorValue,
};
use crate::vm::EffectDispatchResult;
use serde_json::{json, Value as SerdeValue};
use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone)]
pub enum McpServerConfig {
    Stdio {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        cwd: Option<String>,
    },
    Http {
        url: String,
        headers: BTreeMap<String, String>,
    },
}

/// Expand `${ENV_VAR}` placeholders from process environment without leaking secrets to logs.
pub fn expand_env_vars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find('}') {
            let var_name = &after[..end];
            if !var_name.is_empty()
                && var_name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                let val = std::env::var(var_name).unwrap_or_default();
                out.push_str(&val);
                rest = &after[end + 1..];
                continue;
            }
        }
        out.push_str("${");
        rest = after;
    }
    out.push_str(rest);
    out
}

/// Parse standard `mcp_servers.json` (`{ "mcpServers": { ... } }` or top-level map).
pub fn parse_mcp_servers_config(val: &JsonValue) -> Result<BTreeMap<String, McpServerConfig>, String> {
    let JsonValue::Object(root) = val else {
        return Err("MCP servers config must be a JSON object".into());
    };
    let map = match root.get("mcpServers") {
        Some(JsonValue::Object(m)) => m,
        _ => root,
    };

    let mut out = BTreeMap::new();
    for (name, cfg_val) in map {
        let JsonValue::Object(cfg) = cfg_val else {
            continue;
        };
        if let Some(JsonValue::String(url)) = cfg.get("url") {
            let mut headers = BTreeMap::new();
            if let Some(JsonValue::Object(hdrs)) = cfg.get("headers") {
                for (hk, hv) in hdrs {
                    if let JsonValue::String(s) = hv {
                        headers.insert(hk.clone(), s.clone());
                    }
                }
            }
            out.insert(
                name.clone(),
                McpServerConfig::Http {
                    url: url.clone(),
                    headers,
                },
            );
        } else if let Some(JsonValue::String(command)) = cfg.get("command") {
            let args = match cfg.get("args") {
                Some(JsonValue::Array(arr)) => arr
                    .iter()
                    .filter_map(|v| match v {
                        JsonValue::String(s) => Some(s.clone()),
                        _ => None,
                    })
                    .collect(),
                _ => Vec::new(),
            };
            let mut env = BTreeMap::new();
            if let Some(JsonValue::Object(env_obj)) = cfg.get("env") {
                for (ek, ev) in env_obj {
                    if let JsonValue::String(s) = ev {
                        env.insert(ek.clone(), s.clone());
                    }
                }
            }
            let cwd = match cfg.get("cwd") {
                Some(JsonValue::String(s)) => Some(s.clone()),
                _ => None,
            };
            out.insert(
                name.clone(),
                McpServerConfig::Stdio {
                    command: command.clone(),
                    args,
                    env,
                    cwd,
                },
            );
        } else {
            return Err(format!(
                "MCP server '{name}' must specify either 'url' (HTTP) or 'command' (stdio)"
            ));
        }
    }
    Ok(out)
}

enum ActiveSession {
    Stdio(StdioMcpSession),
    Http(HttpMcpSession),
}

struct StdioMcpSession {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    stderr_tail: Arc<Mutex<String>>,
}

impl StdioMcpSession {
    async fn connect(
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        cwd: Option<&str>,
        timeout_ms: u64,
    ) -> Result<Self, SplErrorValue> {
        let mut cmd = Command::new(command);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        for (k, v) in env {
            cmd.env(k, expand_env_vars(v));
        }

        let mut child = cmd.spawn().map_err(|e| {
            SplErrorValue::new(
                "TOOL_ERROR",
                format!("Failed to spawn MCP stdio server '{command}': {e}"),
                false,
            )
        })?;

        let stdin = child.stdin.take().ok_or_else(|| {
            SplErrorValue::new("TOOL_ERROR", "MCP stdio server missing stdin", false)
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            SplErrorValue::new("TOOL_ERROR", "MCP stdio server missing stdout", false)
        })?;
        let stderr = child.stderr.take();
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        if let Some(mut err_pipe) = stderr {
            let tail_clone = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                while let Ok(n) = err_pipe.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    let mut guard = tail_clone.lock().await;
                    guard.push_str(&chunk);
                    if guard.len() > 4096 {
                        let keep = guard.len() - 4096;
                        guard.drain(..keep);
                    }
                }
            });
        }

        let mut sess = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            stderr_tail,
        };

        // MCP handshake: initialize -> notifications/initialized
        let init_params = json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "spl-vm", "version": "6.0.0" }
        });
        let _init_res = sess
            .request("initialize", init_params, timeout_ms)
            .await?;
        sess.notify("notifications/initialized", json!({})).await?;

        Ok(sess)
    }

    async fn notify(&mut self, method: &str, params: SerdeValue) -> Result<(), SplErrorValue> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let line = format!("{}\n", serde_json::to_string(&msg).unwrap());
        self.stdin
            .write_all(line.as_bytes())
            .await
            .and_then(|_| Ok(()))
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("MCP stdio write error: {e}"), true))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("MCP stdio flush error: {e}"), true))?;
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        params: SerdeValue,
        timeout_ms: u64,
    ) -> Result<SerdeValue, SplErrorValue> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let line = format!("{}\n", serde_json::to_string(&msg).unwrap());
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("MCP stdio write error: {e}"), true))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("MCP stdio flush error: {e}"), true))?;

        let read_fut = async {
            loop {
                let mut resp_line = String::new();
                let n = self.stdout.read_line(&mut resp_line).await.map_err(|e| {
                    SplErrorValue::new("TOOL_ERROR", format!("MCP stdio read error: {e}"), true)
                })?;
                if n == 0 {
                    let tail = self.stderr_tail.lock().await.clone();
                    return Err(SplErrorValue::new(
                        "TOOL_ERROR",
                        format!("MCP stdio server closed stdout unexpectedly. stderr: {tail}"),
                        true,
                    ));
                }
                let trimmed = resp_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(parsed) = serde_json::from_str::<SerdeValue>(trimmed) else {
                    continue;
                };
                // Skip server-initiated notifications without matching id
                if parsed.get("id").and_then(|v| v.as_u64()) != Some(id) {
                    continue;
                }
                if let Some(err) = parsed.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("MCP JSON-RPC error");
                    return Err(SplErrorValue::new("TOOL_ERROR", msg, false));
                }
                return Ok(parsed.get("result").cloned().unwrap_or(SerdeValue::Null));
            }
        };

        tokio::time::timeout(Duration::from_millis(timeout_ms), read_fut)
            .await
            .map_err(|_| {
                SplErrorValue::new(
                    "TOOL_ERROR",
                    format!("MCP stdio request '{method}' timed out after {timeout_ms}ms"),
                    true,
                )
            })?
    }

    async fn shutdown(mut self) {
        drop(self.stdin);
        let _ = tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await;
        let _ = self.child.kill().await;
    }
}

struct HttpMcpSession {
    http: reqwest::Client,
    url: String,
    headers: BTreeMap<String, String>,
    protocol_version: String,
    session_id: Option<String>,
    next_id: u64,
}

impl HttpMcpSession {
    async fn connect(
        url: String,
        headers: BTreeMap<String, String>,
        timeout_ms: u64,
    ) -> Result<Self, SplErrorValue> {
        let mut sess = Self {
            http: reqwest::Client::new(),
            url,
            headers,
            protocol_version: MCP_PROTOCOL_VERSION.to_string(),
            session_id: None,
            next_id: 1,
        };

        let init_params = json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "spl-vm", "version": "6.0.0" }
        });
        let init_res = sess
            .request("initialize", init_params, timeout_ms)
            .await?;
        if let Some(negotiated) = init_res.get("protocolVersion").and_then(|v| v.as_str()) {
            sess.protocol_version = negotiated.to_string();
        }
        let _ = sess
            .notify("notifications/initialized", json!({}), timeout_ms)
            .await;
        Ok(sess)
    }

    fn build_post(&self, timeout_ms: u64) -> reqwest::RequestBuilder {
        let mut req = self
            .http
            .post(&self.url)
            .timeout(Duration::from_millis(timeout_ms))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", &self.protocol_version);
        if let Some(ref sid) = self.session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), expand_env_vars(v));
        }
        req
    }

    async fn notify(
        &mut self,
        method: &str,
        params: SerdeValue,
        timeout_ms: u64,
    ) -> Result<(), SplErrorValue> {
        let body = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let resp = self
            .build_post(timeout_ms)
            .json(&body)
            .send()
            .await
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("MCP HTTP notify error: {e}"), true))?;
        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
        {
            self.session_id = Some(sid.to_string());
        }
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        params: SerdeValue,
        timeout_ms: u64,
    ) -> Result<SerdeValue, SplErrorValue> {
        let id = self.next_id;
        self.next_id += 1;
        let body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });

        let resp = self
            .build_post(timeout_ms)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                SplErrorValue::new("TOOL_ERROR", format!("MCP HTTP request failed: {e}"), true)
            })?;

        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
        {
            self.session_id = Some(sid.to_string());
        }

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let text = resp.text().await.unwrap_or_default();

        if !status.is_success() {
            return Err(SplErrorValue::new(
                "TOOL_ERROR",
                format!("MCP HTTP {}: {}", status.as_u16(), text),
                status.is_server_error() || status.as_u16() == 429,
            ));
        }

        let rpc_resp = if content_type.contains("text/event-stream") {
            parse_sse_jsonrpc_response(&text, id).ok_or_else(|| {
                SplErrorValue::new(
                    "TOOL_ERROR",
                    "MCP Streamable HTTP SSE response contained no matching JSON-RPC message",
                    true,
                )
            })?
        } else {
            serde_json::from_str::<SerdeValue>(&text).map_err(|e| {
                SplErrorValue::new("TOOL_ERROR", format!("MCP HTTP invalid JSON: {e}"), true)
            })?
        };

        if let Some(err) = rpc_resp.get("error") {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("MCP JSON-RPC error");
            return Err(SplErrorValue::new("TOOL_ERROR", msg, false));
        }
        Ok(rpc_resp.get("result").cloned().unwrap_or(SerdeValue::Null))
    }

    async fn shutdown(self) {
        if let Some(ref sid) = self.session_id {
            let mut req = self
                .http
                .delete(&self.url)
                .timeout(Duration::from_secs(2))
                .header("MCP-Protocol-Version", &self.protocol_version)
                .header("Mcp-Session-Id", sid);
            for (k, v) in &self.headers {
                req = req.header(k.as_str(), expand_env_vars(v));
            }
            let _ = req.send().await;
        }
    }
}

/// Extract JSON-RPC response matching `id` from a Streamable HTTP `text/event-stream` payload.
fn parse_sse_jsonrpc_response(body: &str, id: u64) -> Option<SerdeValue> {
    let mut data_lines: Vec<&str> = Vec::new();
    let mut last_candidate: Option<SerdeValue> = None;

    for raw_line in body.lines().chain(std::iter::once("")) {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if !data_lines.is_empty() {
                let payload = data_lines.join("\n");
                data_lines.clear();
                if let Ok(parsed) = serde_json::from_str::<SerdeValue>(&payload) {
                    if parsed.get("id").and_then(|v| v.as_u64()) == Some(id) {
                        return Some(parsed);
                    }
                    if parsed.get("result").is_some() || parsed.get("error").is_some() {
                        last_candidate = Some(parsed);
                    }
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    last_candidate
}

fn extract_mcp_tool_result(result: &SerdeValue) -> Result<JsonValue, SplErrorValue> {
    if result.get("isError").and_then(|v| v.as_bool()) == Some(true) {
        let err_text = result
            .get("content")
            .and_then(|c| c.as_array())
            .and_then(|arr| {
                arr.iter().find_map(|item| {
                    if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                        item.get("text").and_then(|t| t.as_str())
                    } else {
                        None
                    }
                })
            })
            .unwrap_or("MCP tool returned isError=true");
        return Err(SplErrorValue::new("TOOL_ERROR", err_text, false));
    }

    if let Some(structured) = result.get("structuredContent") {
        if !structured.is_null() {
            return serde_to_json_value(structured).map_err(|e| {
                SplErrorValue::new("TOOL_SCHEMA_ERROR", format!("Invalid MCP structuredContent: {e}"), false)
            });
        }
    }

    if let Some(content) = result.get("content").and_then(|c| c.as_array()) {
        let texts: Vec<&str> = content
            .iter()
            .filter_map(|item| {
                if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                    item.get("text").and_then(|t| t.as_str())
                } else {
                    None
                }
            })
            .collect();
        if !texts.is_empty() {
            let combined = texts.join("\n").trim().to_string();
            if let Ok(parsed) = canonical_json_parse(&combined) {
                return Ok(parsed);
            }
            return Ok(JsonValue::String(combined));
        }
    }

    serde_to_json_value(result).map_err(|e| {
        SplErrorValue::new("TOOL_SCHEMA_ERROR", format!("Invalid MCP result: {e}"), false)
    })
}

pub struct McpClientManager {
    catalog: SignatureCatalog,
    configs: BTreeMap<String, McpServerConfig>,
    sessions: Mutex<HashMap<String, ActiveSession>>,
}

impl McpClientManager {
    pub fn new(catalog: SignatureCatalog, configs: BTreeMap<String, McpServerConfig>) -> Self {
        Self {
            catalog,
            configs,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub async fn call_tool(
        &self,
        server: &str,
        tool: &str,
        args: &BTreeMap<String, JsonValue>,
    ) -> EffectDispatchResult {
        let start = Instant::now();
        match self.call_tool_inner(server, tool, args).await {
            Ok(val) => {
                let mut meta = BTreeMap::new();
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

    async fn call_tool_inner(
        &self,
        server: &str,
        tool: &str,
        args: &BTreeMap<String, JsonValue>,
    ) -> Result<JsonValue, SplErrorValue> {
        let sig = self
            .catalog
            .mcp_tools
            .get(server)
            .and_then(|m| m.get(tool))
            .ok_or_else(|| {
                SplErrorValue::new(
                    "POLICY_DENIED",
                    format!("Unknown MCP tool '{server}.{tool}'"),
                    false,
                )
            })?;

        validate_json_against_schema(&JsonValue::Object(args.clone()), &sig.params_schema, "$")
            .map_err(|m| SplErrorValue::new("INVALID_ARGUMENT", m, false))?;

        let cfg = self.configs.get(server).ok_or_else(|| {
            SplErrorValue::new(
                "TOOL_ERROR",
                format!("MCP server '{server}' is not configured (pass --mcp-config)"),
                false,
            )
        })?;

        let timeout_ms = sig.timeout_ms;
        let serde_args = json_value_to_serde(&JsonValue::Object(args.clone())).map_err(|e| {
            SplErrorValue::new("INVALID_ARGUMENT", format!("Invalid MCP args: {e}"), false)
        })?;

        let mut sessions = self.sessions.lock().await;
        if !sessions.contains_key(server) {
            let new_sess = match cfg {
                McpServerConfig::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => ActiveSession::Stdio(
                    StdioMcpSession::connect(command, args, env, cwd.as_deref(), timeout_ms).await?,
                ),
                McpServerConfig::Http { url, headers } => ActiveSession::Http(
                    HttpMcpSession::connect(url.clone(), headers.clone(), timeout_ms).await?,
                ),
            };
            sessions.insert(server.to_string(), new_sess);
        }

        let call_params = json!({
            "name": tool,
            "arguments": serde_args
        });

        let raw_res = match sessions.get_mut(server).unwrap() {
            ActiveSession::Stdio(s) => s.request("tools/call", call_params, timeout_ms).await,
            ActiveSession::Http(h) => h.request("tools/call", call_params, timeout_ms).await,
        };

        let result_val = match raw_res {
            Ok(v) => v,
            Err(e) => {
                // Drop broken stdio session so next retry can reconnect cleanly
                if matches!(sessions.get(server), Some(ActiveSession::Stdio(_))) && e.retryable {
                    if let Some(ActiveSession::Stdio(old)) = sessions.remove(server) {
                        old.shutdown().await;
                    }
                }
                return Err(e);
            }
        };

        let extracted = extract_mcp_tool_result(&result_val)?;
        validate_json_against_schema(&extracted, &sig.result_schema, "$")
            .map_err(|m| SplErrorValue::new("TOOL_SCHEMA_ERROR", m, false))?;
        Ok(extracted)
    }

    pub async fn shutdown(&self) {
        let drained: Vec<ActiveSession> = {
            let mut guard = self.sessions.lock().await;
            guard.drain().map(|(_, v)| v).collect()
        };
        for sess in drained {
            match sess {
                ActiveSession::Stdio(s) => s.shutdown().await,
                ActiveSession::Http(h) => h.shutdown().await,
            }
        }
    }
}
