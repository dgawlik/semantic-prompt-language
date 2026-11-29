use spl_vm::catalog::{
    DecisionProfile, FsRootConfig, ModelProfile, ShellProfile, SignatureCatalog, ToolSignature,
    WebFetchPolicy, WebSearchPolicy,
};
use spl_vm::effects::fs::{validate_virtual_path, VirtualFsAdapter};
use spl_vm::effects::mcp::{McpClientManager, McpServerConfig};
use spl_vm::effects::openai::OpenAiAdapter;
use spl_vm::effects::shell::ShellProfileAdapter;
use spl_vm::effects::tool_bridge::{ToolBridgeAdapter, ToolsWorkerConfig};
use spl_vm::effects::web::{is_private_or_reserved_ip, WebFetchAdapter};
use spl_vm::trace::EffectOutcome;
use spl_vm::value::{canonical_json_parse, JsonValue};
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn fs_sandbox_blocks_traversal_windows_ads_reserved_names_and_enforces_limits() {
    // Path validation checks
    for bad in [
        "../secret.txt",
        "a/../../b",
        "/etc/passwd",
        "a\\b.txt",
        "a\0b.txt",
        "C:foo.txt",
        "file.txt:stream",
        "CON",
        "sub/nul.txt",
        "COM1.log",
        "a//b",
    ] {
        let err = validate_virtual_path(bad).unwrap_err();
        assert_eq!(err.code, "POLICY_DENIED", "path '{bad}' should be denied");
    }

    let dir = tempdir().unwrap();
    let mut cat = SignatureCatalog::empty();
    cat.fs_roots.insert(
        "output".into(),
        FsRootConfig {
            permissions: vec![
                "read".into(),
                "write".into(),
                "append".into(),
                "exists".into(),
                "list".into(),
                "stat".into(),
            ],
            max_file_bytes: 32,
        },
    );
    cat.fs_roots.insert(
        "ro".into(),
        FsRootConfig {
            permissions: vec!["read".into(), "list".into()],
            max_file_bytes: 32,
        },
    );
    let mut mounts = BTreeMap::new();
    mounts.insert("output".into(), dir.path().to_path_buf());
    mounts.insert("ro".into(), dir.path().to_path_buf());
    let adapter = VirtualFsAdapter::new(cat, mounts);

    let call = |op: &str, root: &str, path: &str, content: Option<&str>| {
        let mut a = BTreeMap::new();
        a.insert("op".into(), JsonValue::String(op.into()));
        a.insert("root".into(), JsonValue::String(root.into()));
        a.insert("path".into(), JsonValue::String(path.into()));
        if let Some(c) = content {
            a.insert("content".into(), JsonValue::String(c.into()));
        }
        adapter.execute(&a).outcome
    };

    // Write + append + read + exists + stat + sorted list
    assert!(matches!(
        call("write", "output", "sub/b.txt", Some("hello")),
        EffectOutcome::Ok { value: JsonValue::Null, .. }
    ));
    assert!(matches!(
        call("append", "output", "sub/b.txt", Some(" world")),
        EffectOutcome::Ok { value: JsonValue::Null, .. }
    ));
    assert!(matches!(
        call("write", "output", "sub/a.txt", Some("first")),
        EffectOutcome::Ok { value: JsonValue::Null, .. }
    ));
    assert_eq!(
        call("read", "output", "sub/b.txt", None),
        EffectOutcome::Ok {
            value: JsonValue::String("hello world".into()),
            decision_scores: None,
            confidence: None,
        }
    );
    assert_eq!(
        call("list", "output", "sub", None),
        EffectOutcome::Ok {
            value: JsonValue::Array(vec![
                JsonValue::String("a.txt".into()),
                JsonValue::String("b.txt".into()),
            ]),
            decision_scores: None,
            confidence: None,
        }
    );

    // Max file bytes enforcement
    match call("write", "output", "big.txt", Some(&"x".repeat(40))) {
        EffectOutcome::Error { error } => assert_eq!(error.code, "FS_LIMIT_EXCEEDED"),
        other => panic!("expected FS_LIMIT_EXCEEDED, got {:?}", other),
    }

    // Read-only root rejects write
    match call("write", "ro", "x.txt", Some("no")) {
        EffectOutcome::Error { error } => assert_eq!(error.code, "POLICY_DENIED"),
        other => panic!("expected POLICY_DENIED, got {:?}", other),
    }
}

#[tokio::test]
async fn web_fetch_ssrf_blocking_domain_policy_and_truncation() {
    for ip in [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.5.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "224.0.0.1",
        "::1",
        "::",
        "fc00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
    ] {
        assert!(
            is_private_or_reserved_ip(ip.parse::<IpAddr>().unwrap()),
            "IP {ip} must be blocked"
        );
    }
    assert!(!is_private_or_reserved_ip("93.184.216.34".parse().unwrap()));

    // Policy blocks loopback SSRF
    let mut cat = SignatureCatalog::empty();
    cat.web.fetch = WebFetchPolicy {
        enabled: true,
        allowed_methods: vec!["GET".into()],
        allowed_domains: vec!["*".into()],
        denied_domains: vec!["evil.example".into()],
        block_private_ips: true,
        max_redirects: 2,
        max_response_bytes: 16,
    };
    let adapter = WebFetchAdapter::new(cat.clone());
    let mut args = BTreeMap::new();
    args.insert("url".into(), JsonValue::String("http://127.0.0.1:80/secret".into()));
    match adapter.fetch(&args).await.outcome {
        EffectOutcome::Error { error } => assert_eq!(error.code, "POLICY_DENIED"),
        other => panic!("expected POLICY_DENIED on SSRF, got {:?}", other),
    }

    // Denied domain overrides wildcard allow
    let mut args2 = BTreeMap::new();
    args2.insert("url".into(), JsonValue::String("https://evil.example/".into()));
    match adapter.fetch(&args2).await.outcome {
        EffectOutcome::Error { error } => assert_eq!(error.code, "POLICY_DENIED"),
        other => panic!("expected POLICY_DENIED on denied domain, got {:?}", other),
    }

    // Real local server truncation + lowercase headers (with block_private_ips = false for test)
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await;
            let body = "0123456789abcdefghijklmnopqrstuvwxyz";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Custom-Header: Hello\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let mut local_cat = cat;
    local_cat.web.fetch.block_private_ips = false;
    let local_adapter = WebFetchAdapter::new(local_cat);
    let mut local_args = BTreeMap::new();
    local_args.insert("url".into(), JsonValue::String(format!("http://{addr}/test")));
    match local_adapter.fetch(&local_args).await.outcome {
        EffectOutcome::Ok {
            value: JsonValue::Object(obj),
            ..
        } => {
            assert_eq!(obj.get("status"), Some(&JsonValue::Int(200)));
            assert_eq!(obj.get("truncated"), Some(&JsonValue::Bool(true)));
            assert_eq!(
                obj.get("body"),
                Some(&JsonValue::String("0123456789abcdef".into()))
            );
            if let Some(JsonValue::Object(hdrs)) = obj.get("headers") {
                assert_eq!(
                    hdrs.get("x-custom-header"),
                    Some(&JsonValue::String("Hello".into()))
                );
            } else {
                panic!("missing headers map");
            }
        }
        other => panic!("expected ok truncated web.fetch, got {:?}", other),
    }
}

#[tokio::test]
async fn shell_profile_no_interpolation_env_allowlist_and_timeout_kill() {
    let dir = tempdir().unwrap();
    let mut cat = SignatureCatalog::empty();
    let params_schema = canonical_json_parse(
        r#"{"additionalProperties":false,"properties":{"msg":{"type":"string"}},"required":["msg"],"type":"object"}"#,
    )
    .unwrap();
    cat.shell_profiles.insert(
        "echo_node".into(),
        ShellProfile {
            executable: "node".into(),
            base_argv: vec![
                "-e".into(),
                "console.log(JSON.stringify({arg: process.argv[1], hasSecret: Boolean(process.env.SECRET_SHOULD_NOT_LEAK)}))".into(),
            ],
            cwd_root: "workspace".into(),
            params_schema: params_schema.clone(),
            argv_template: vec!["${msg}".into()],
            env_allowlist: vec!["PATH".into(), "SystemRoot".into()],
            timeout_ms: 5000,
            max_stdout_bytes: 4096,
            max_stderr_bytes: 1024,
        },
    );
    cat.shell_profiles.insert(
        "slow_node".into(),
        ShellProfile {
            executable: "node".into(),
            base_argv: vec!["-e".into(), "setTimeout(() => {}, 10000)".into()],
            cwd_root: "workspace".into(),
            params_schema: canonical_json_parse(
                r#"{"additionalProperties":false,"properties":{},"required":[],"type":"object"}"#,
            )
            .unwrap(),
            argv_template: vec![],
            env_allowlist: vec!["SystemRoot".into()],
            timeout_ms: 150,
            max_stdout_bytes: 1024,
            max_stderr_bytes: 1024,
        },
    );

    let mut mounts = BTreeMap::new();
    mounts.insert("workspace".into(), dir.path().to_path_buf());
    let adapter = ShellProfileAdapter::new(cat, mounts);

    // Metacharacters passed literally (no shell interpolation)
    let mut args = BTreeMap::new();
    args.insert(
        "msg".into(),
        JsonValue::String("hello; echo PWNED && whoami".into()),
    );
    match adapter.execute("echo_node", &args).await.outcome {
        EffectOutcome::Ok {
            value: JsonValue::Object(res),
            ..
        } => {
            assert_eq!(res.get("exit_code"), Some(&JsonValue::Int(0)));
            let Some(JsonValue::String(stdout)) = res.get("stdout") else {
                panic!("missing stdout");
            };
            let parsed = canonical_json_parse(stdout.trim()).unwrap();
            let JsonValue::Object(obj) = parsed else {
                panic!("expected json");
            };
            assert_eq!(
                obj.get("arg"),
                Some(&JsonValue::String("hello; echo PWNED && whoami".into()))
            );
            assert_eq!(obj.get("hasSecret"), Some(&JsonValue::Bool(false)));
        }
        other => panic!("expected ok shell result, got {:?}", other),
    }

    // Timeout enforcement kills child and returns retryable SHELL_ERROR
    match adapter.execute("slow_node", &BTreeMap::new()).await.outcome {
        EffectOutcome::Error { error } => {
            assert_eq!(error.code, "SHELL_ERROR");
            assert!(error.retryable);
        }
        other => panic!("expected SHELL_ERROR timeout, got {:?}", other),
    }
}

#[tokio::test]
async fn openai_mock_server_ask_decide_and_web_search() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        for _ in 0..3 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 16384];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let resp_body = if req.contains("POST /v1/chat/completions") {
                r#"{"id":"cmpl_1","choices":[{"message":{"content":"A"},"logprobs":{"content":[{"token":"A","logprob":-0.1,"top_logprobs":[{"token":"A","logprob":-0.1},{"token":"B","logprob":-2.5}]}]}}],"usage":{"prompt_tokens":10,"completion_tokens":1}}"#
            } else if req.contains("\"web_search\"") {
                r#"{"id":"resp_ws","output_text":"{\"results\":[{\"title\":\"Rust Lang\",\"url\":\"https://rust-lang.org\",\"snippet\":\"Systems language\"}]}"}"#
            } else {
                // Wrapped int schema for model.ask<int>
                r#"{"id":"resp_ask","output_text":"{\"value\":42}"}"#
            };
            let http = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            let _ = sock.write_all(http.as_bytes()).await;
        }
    });

    let mut cat = SignatureCatalog::empty();
    cat.models.insert(
        "default".into(),
        ModelProfile {
            provider: "openai".into(),
            model: "gpt-4.1".into(),
            max_output_tokens: 256,
            temperature: Some(0.0),
            reasoning_effort: None,
            strict_schema: true,
            store: Some(false),
            timeout_ms: Some(5000),
        },
    );
    cat.decisions.insert(
        "clf".into(),
        DecisionProfile {
            adapter: "openai_logprobs".into(),
            model: "gpt-4.1-mini".into(),
            top_logprobs: 10,
            temperature: Some(0.0),
            store: Some(false),
            timeout_ms: Some(5000),
        },
    );
    cat.web.search = WebSearchPolicy {
        enabled: true,
        max_results_cap: 5,
    };

    let openai = OpenAiAdapter::with_overrides(
        cat,
        Some("test-key".into()),
        Some(format!("http://{addr}/v1")),
    );

    // 1. model.ask<int> (wrapped + unwrapped)
    let mut ask_args = BTreeMap::new();
    ask_args.insert("prompt".into(), JsonValue::String("Answer 42".into()));
    let int_schema = canonical_json_parse(r#"{"type":"integer"}"#).unwrap();
    match openai.ask("default", &ask_args, &int_schema).await.outcome {
        EffectOutcome::Ok { value, .. } => assert_eq!(value, JsonValue::Int(42)),
        other => panic!("expected 42, got {:?}", other),
    }

    // 2. model.decide with logprobs softmax & scores
    let mut dec_args = BTreeMap::new();
    dec_args.insert("prompt".into(), JsonValue::String("Approve?".into()));
    dec_args.insert("min_confidence".into(), JsonValue::Float(0.8));
    match openai
        .decide("clf", &dec_args, &["approve".into(), "reject".into()])
        .await
        .outcome
    {
        EffectOutcome::Ok {
            value,
            decision_scores,
            confidence,
        } => {
            assert_eq!(value, JsonValue::String("approve".into()));
            let scores = decision_scores.unwrap();
            let sum: f64 = scores.values().sum();
            assert!((sum - 1.0).abs() < 1e-9);
            assert!(confidence.unwrap() > 0.85);
        }
        other => panic!("expected approve decision, got {:?}", other),
    }

    // 3. web.search via OpenAI Responses API web_search tool
    let mut ws_args = BTreeMap::new();
    ws_args.insert("query".into(), JsonValue::String("rust".into()));
    match openai.web_search(&ws_args).await.outcome {
        EffectOutcome::Ok {
            value: JsonValue::Array(items),
            ..
        } => {
            assert_eq!(items.len(), 1);
        }
        other => panic!("expected web.search results, got {:?}", other),
    }
}

#[tokio::test]
async fn mcp_2025_stdio_and_streamable_http_sse_and_js_tool_bridge() {
    // 1. Mock Streamable HTTP MCP 2025 server (SSE response + Mcp-Session-Id + DELETE cleanup)
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_addr = listener.local_addr().unwrap();
    let saw_delete = Arc::new(AtomicBool::new(false));
    let saw_delete_clone = Arc::clone(&saw_delete);

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 16384];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);

            if req.starts_with("DELETE ") {
                if req.to_ascii_lowercase().contains("mcp-session-id: sess-42") {
                    saw_delete_clone.store(true, Ordering::SeqCst);
                }
                let _ = sock
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .await;
                break;
            }

            let body_str = req.split("\r\n\r\n").nth(1).unwrap_or("");
            let parsed: serde_json::Value =
                serde_json::from_str(body_str).unwrap_or(serde_json::Value::Null);
            let method = parsed.get("method").and_then(|v| v.as_str()).unwrap_or("");
            let id = parsed.get("id").and_then(|v| v.as_u64()).unwrap_or(1);

            if method == "initialize" {
                let payload = format!(
                    r#"{{"jsonrpc":"2.0","id":{id},"result":{{"protocolVersion":"2025-06-18","capabilities":{{}},"serverInfo":{{"name":"mock","version":"1"}}}}}}"#
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-42\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    payload.len(),
                    payload
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            } else if method == "notifications/initialized" {
                let _ = sock
                    .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            } else if method == "tools/call" {
                // Reply using Streamable HTTP SSE format
                let sse = format!(
                    "event: message\ndata: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"structuredContent\":{{\"tier\":\"pro\",\"account_age_days\":120}}}}}}\n\n"
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nMcp-Session-Id: sess-42\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse.len(),
                    sse
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        }
    });

    // 2. Mock stdio MCP server via node -e
    let stdio_script = r#"
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ echoed: msg.params.arguments.text }) }] } }) + "\n");
  }
});
"#;

    let mut cat = SignatureCatalog::empty();
    let crm_sig = ToolSignature {
        params_schema: canonical_json_parse(
            r#"{"additionalProperties":false,"properties":{"customer_id":{"type":"string"}},"required":["customer_id"],"type":"object"}"#,
        )
        .unwrap(),
        result_schema: canonical_json_parse(
            r#"{"additionalProperties":false,"properties":{"account_age_days":{"type":"integer"},"tier":{"enum":["enterprise","free","pro"],"type":"string"}},"required":["account_age_days","tier"],"type":"object"}"#,
        )
        .unwrap(),
        timeout_ms: 5000,
        description: None,
    };
    let echo_sig = ToolSignature {
        params_schema: canonical_json_parse(
            r#"{"additionalProperties":false,"properties":{"text":{"type":"string"}},"required":["text"],"type":"object"}"#,
        )
        .unwrap(),
        result_schema: canonical_json_parse(
            r#"{"additionalProperties":false,"properties":{"echoed":{"type":"string"}},"required":["echoed"],"type":"object"}"#,
        )
        .unwrap(),
        timeout_ms: 5000,
        description: None,
    };
    let mut crm_map = BTreeMap::new();
    crm_map.insert("get_customer".into(), crm_sig);
    cat.mcp_tools.insert("crm".into(), crm_map);
    let mut local_map = BTreeMap::new();
    local_map.insert("echo".into(), echo_sig);
    cat.mcp_tools.insert("local".into(), local_map);

    // JS tool signature matching examples/basic/js_tools.mjs
    cat.js_tools.insert(
        "score_risk".into(),
        ToolSignature {
            params_schema: canonical_json_parse(
                r#"{"additionalProperties":false,"properties":{"account_age_days":{"type":"integer"},"amount_cents":{"type":"integer"}},"required":["account_age_days","amount_cents"],"type":"object"}"#,
            )
            .unwrap(),
            result_schema: canonical_json_parse(
                r#"{"additionalProperties":false,"properties":{"flagged":{"type":"boolean"},"score":{"type":"number"}},"required":["flagged","score"],"type":"object"}"#,
            )
            .unwrap(),
            timeout_ms: 5000,
            description: None,
        },
    );

    let mut mcp_cfgs = BTreeMap::new();
    mcp_cfgs.insert(
        "crm".into(),
        McpServerConfig::Http {
            url: format!("http://{http_addr}/mcp"),
            headers: BTreeMap::new(),
        },
    );
    mcp_cfgs.insert(
        "local".into(),
        McpServerConfig::Stdio {
            command: "node".into(),
            args: vec!["-e".into(), stdio_script.into()],
            env: BTreeMap::new(),
            cwd: None,
        },
    );

    let mcp = McpClientManager::new(cat.clone(), mcp_cfgs);

    let mut crm_args = BTreeMap::new();
    crm_args.insert("customer_id".into(), JsonValue::String("cust_1".into()));
    match mcp.call_tool("crm", "get_customer", &crm_args).await.outcome {
        EffectOutcome::Ok {
            value: JsonValue::Object(obj),
            ..
        } => {
            assert_eq!(obj.get("tier"), Some(&JsonValue::String("pro".into())));
            assert_eq!(obj.get("account_age_days"), Some(&JsonValue::Int(120)));
        }
        other => panic!("expected HTTP SSE MCP result, got {:?}", other),
    }

    let mut echo_args = BTreeMap::new();
    echo_args.insert("text".into(), JsonValue::String("ping".into()));
    match mcp.call_tool("local", "echo", &echo_args).await.outcome {
        EffectOutcome::Ok {
            value: JsonValue::Object(obj),
            ..
        } => {
            assert_eq!(obj.get("echoed"), Some(&JsonValue::String("ping".into())));
        }
        other => panic!("expected stdio MCP result, got {:?}", other),
    }

    mcp.shutdown().await;
    // Give HTTP server a tiny moment to process DELETE
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert!(saw_delete.load(Ordering::SeqCst), "expected HTTP DELETE with Mcp-Session-Id on shutdown");

    // 3. External JS tools worker bridge running examples/basic/js_tools.mjs
    let js_tools_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("examples")
        .join("basic")
        .join("js_tools.mjs");
    let worker_cfg = ToolsWorkerConfig::from_js_tools_module(&js_tools_path);
    let bridge = ToolBridgeAdapter::new(cat, Some(worker_cfg));

    let mut risk_args = BTreeMap::new();
    risk_args.insert("account_age_days".into(), JsonValue::Int(10));
    risk_args.insert("amount_cents".into(), JsonValue::Int(50000));
    match bridge.call_tool("score_risk", &risk_args).await.outcome {
        EffectOutcome::Ok {
            value: JsonValue::Object(obj),
            ..
        } => {
            assert!(obj.contains_key("score"));
            assert!(obj.contains_key("flagged"));
        }
        other => panic!("expected score_risk ok result, got {:?}", other),
    }
    bridge.shutdown().await;
}
