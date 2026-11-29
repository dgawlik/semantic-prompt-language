use crate::catalog::SignatureCatalog;
use crate::schema::validate_json_against_schema;
use crate::trace::EffectOutcome;
use crate::value::{json_value_to_serde, serde_to_json_value, JsonValue, SplErrorValue};
use crate::vm::EffectDispatchResult;
use serde_json::{json, Value as SerdeValue};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

/// Minimal Node.js ESM JSON-RPC 2.0 stdio shim used when `--js-tools <module.mjs>` is passed.
const NODE_JS_TOOLS_SHIM: &str = r#"
import * as readline from "node:readline";
import { pathToFileURL } from "node:url";
import * as path from "node:path";

const modPath = process.argv[1];
const loaded = await import(pathToFileURL(path.resolve(modPath)).href);
const handlers = loaded.default && typeof loaded.default === "object" ? loaded.default : loaded;

function normalizeOut(v) {
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) return v.map(normalizeOut);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = normalizeOut(val);
    return out;
  }
  return v;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const id = req.id ?? null;
  try {
    if (req.method !== "tool/call") {
      throw Object.assign(new Error("Unknown method: " + req.method), { code: "TOOL_ERROR" });
    }
    const name = req.params?.name;
    const args = req.params?.args ?? {};
    const fn = handlers[name];
    if (typeof fn !== "function") {
      throw Object.assign(new Error("JS tool handler not found: " + name), { code: "TOOL_ERROR" });
    }
    const result = await fn(args);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: normalizeOut(result) }) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err),
        data: { code: "TOOL_ERROR", retryable: false }
      }
    }) + "\n");
  }
});
"#;

#[derive(Debug, Clone)]
pub struct ToolsWorkerConfig {
    pub command: String,
    pub args: Vec<String>,
}

impl ToolsWorkerConfig {
    /// Construct a worker config that runs a Node.js ESM `js_tools.mjs` module via inline shim.
    pub fn from_js_tools_module(module_path: &Path) -> Self {
        let abs = std::fs::canonicalize(module_path).unwrap_or_else(|_| module_path.to_path_buf());
        Self {
            command: "node".to_string(),
            args: vec![
                "--input-type=module".to_string(),
                "-e".to_string(),
                NODE_JS_TOOLS_SHIM.to_string(),
                "--".to_string(),
                abs.to_string_lossy().to_string(),
            ],
        }
    }
}

struct ActiveWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl ActiveWorker {
    async fn spawn(cfg: &ToolsWorkerConfig) -> Result<Self, SplErrorValue> {
        let mut child = Command::new(&cfg.command)
            .args(&cfg.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| {
                SplErrorValue::new(
                    "TOOL_ERROR",
                    format!("Failed to spawn tools worker '{}': {e}", cfg.command),
                    false,
                )
            })?;

        let stdin = child.stdin.take().ok_or_else(|| {
            SplErrorValue::new("TOOL_ERROR", "Tools worker missing stdin", false)
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            SplErrorValue::new("TOOL_ERROR", "Tools worker missing stdout", false)
        })?;

        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        })
    }

    async fn call(
        &mut self,
        name: &str,
        args: SerdeValue,
        timeout_ms: u64,
    ) -> Result<SerdeValue, SplErrorValue> {
        let id = self.next_id;
        self.next_id += 1;
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tool/call",
            "params": { "name": name, "args": args }
        });
        let line = format!("{}\n", serde_json::to_string(&req).unwrap());
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("Worker write error: {e}"), true))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| SplErrorValue::new("TOOL_ERROR", format!("Worker flush error: {e}"), true))?;

        let read_fut = async {
            loop {
                let mut resp_line = String::new();
                let n = self.stdout.read_line(&mut resp_line).await.map_err(|e| {
                    SplErrorValue::new("TOOL_ERROR", format!("Worker read error: {e}"), true)
                })?;
                if n == 0 {
                    return Err(SplErrorValue::new(
                        "TOOL_ERROR",
                        "Tools worker exited unexpectedly",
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
                if parsed.get("id").and_then(|v| v.as_u64()) != Some(id) {
                    continue;
                }
                if let Some(err) = parsed.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("External tool error");
                    let code = err
                        .get("data")
                        .and_then(|d| d.get("code"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("TOOL_ERROR");
                    let retryable = err
                        .get("data")
                        .and_then(|d| d.get("retryable"))
                        .and_then(|r| r.as_bool())
                        .unwrap_or(false);
                    return Err(SplErrorValue::new(code, msg, retryable));
                }
                return Ok(parsed.get("result").cloned().unwrap_or(SerdeValue::Null));
            }
        };

        tokio::time::timeout(Duration::from_millis(timeout_ms), read_fut)
            .await
            .map_err(|_| {
                SplErrorValue::new(
                    "TOOL_ERROR",
                    format!("External tool '{name}' timed out after {timeout_ms}ms"),
                    true,
                )
            })?
    }

    async fn shutdown(mut self) {
        drop(self.stdin);
        let _ = tokio::time::timeout(Duration::from_millis(300), self.child.wait()).await;
        let _ = self.child.kill().await;
    }
}

pub struct ToolBridgeAdapter {
    catalog: SignatureCatalog,
    config: Option<ToolsWorkerConfig>,
    worker: Mutex<Option<ActiveWorker>>,
}

impl ToolBridgeAdapter {
    pub fn new(catalog: SignatureCatalog, config: Option<ToolsWorkerConfig>) -> Self {
        Self {
            catalog,
            config,
            worker: Mutex::new(None),
        }
    }

    pub async fn call_tool(
        &self,
        name: &str,
        args: &BTreeMap<String, JsonValue>,
    ) -> EffectDispatchResult {
        let start = Instant::now();
        match self.call_tool_inner(name, args).await {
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
        name: &str,
        args: &BTreeMap<String, JsonValue>,
    ) -> Result<JsonValue, SplErrorValue> {
        let sig = self.catalog.js_tools.get(name).ok_or_else(|| {
            SplErrorValue::new("POLICY_DENIED", format!("Unknown tool '{name}'"), false)
        })?;

        validate_json_against_schema(&JsonValue::Object(args.clone()), &sig.params_schema, "$")
            .map_err(|m| SplErrorValue::new("INVALID_ARGUMENT", m, false))?;

        let cfg = self.config.as_ref().ok_or_else(|| {
            SplErrorValue::new(
                "TOOL_ERROR",
                format!(
                    "No external tools worker configured for tool '{name}' (pass --js-tools or --tools-worker)"
                ),
                false,
            )
        })?;

        let serde_args = json_value_to_serde(&JsonValue::Object(args.clone())).map_err(|e| {
            SplErrorValue::new("INVALID_ARGUMENT", format!("Invalid tool args: {e}"), false)
        })?;

        let mut guard = self.worker.lock().await;
        if guard.is_none() {
            *guard = Some(ActiveWorker::spawn(cfg).await?);
        }

        let res = guard
            .as_mut()
            .unwrap()
            .call(name, serde_args, sig.timeout_ms)
            .await;

        let raw_val = match res {
            Ok(v) => v,
            Err(e) => {
                // Kill and reset worker on timeout or crash so subsequent calls start clean
                if e.retryable {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
                }
                return Err(e);
            }
        };

        let val = serde_to_json_value(&raw_val).map_err(|e| {
            SplErrorValue::new("TOOL_SCHEMA_ERROR", format!("Invalid tool result: {e}"), false)
        })?;
        validate_json_against_schema(&val, &sig.result_schema, "$")
            .map_err(|m| SplErrorValue::new("TOOL_SCHEMA_ERROR", m, false))?;
        Ok(val)
    }

    pub async fn shutdown(&self) {
        let worker = { self.worker.lock().await.take() };
        if let Some(w) = worker {
            w.shutdown().await;
        }
    }
}
