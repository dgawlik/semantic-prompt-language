pub mod fs;
pub mod mcp;
pub mod openai;
pub mod shell;
pub mod tool_bridge;
pub mod web;

use crate::catalog::SignatureCatalog;
use crate::effects::fs::VirtualFsAdapter;
use crate::effects::mcp::{McpClientManager, McpServerConfig};
use crate::effects::openai::OpenAiAdapter;
use crate::effects::shell::ShellProfileAdapter;
use crate::effects::tool_bridge::{ToolBridgeAdapter, ToolsWorkerConfig};
use crate::effects::web::WebFetchAdapter;
use crate::trace::{EffectKind, EffectOutcome};
use crate::value::{JsonValue, SplErrorValue};
use crate::vm::{EffectDispatchResult, EffectDispatcher, EffectRequest};
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::path::PathBuf;

pub struct RuntimeDispatcherConfig {
    pub catalog: SignatureCatalog,
    pub mounts: BTreeMap<String, PathBuf>,
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
    pub tools_worker: Option<ToolsWorkerConfig>,
    pub openai_api_key: Option<String>,
    pub openai_base_url: Option<String>,
}

/// Built-in Rust effect dispatcher implementing every SPL effect natively (VM-SPEC.md §6).
pub struct RuntimeDispatcher {
    openai: OpenAiAdapter,
    web_fetch: WebFetchAdapter,
    fs: VirtualFsAdapter,
    shell: ShellProfileAdapter,
    mcp: McpClientManager,
    tools: ToolBridgeAdapter,
}

impl RuntimeDispatcher {
    pub fn new(cfg: RuntimeDispatcherConfig) -> Self {
        Self {
            openai: OpenAiAdapter::with_overrides(
                cfg.catalog.clone(),
                cfg.openai_api_key,
                cfg.openai_base_url,
            ),
            web_fetch: WebFetchAdapter::new(cfg.catalog.clone()),
            fs: VirtualFsAdapter::new(cfg.catalog.clone(), cfg.mounts.clone()),
            shell: ShellProfileAdapter::new(cfg.catalog.clone(), cfg.mounts),
            mcp: McpClientManager::new(cfg.catalog.clone(), cfg.mcp_servers),
            tools: ToolBridgeAdapter::new(cfg.catalog, cfg.tools_worker),
        }
    }
}

#[async_trait]
impl EffectDispatcher for RuntimeDispatcher {
    async fn dispatch(&self, req: EffectRequest) -> EffectDispatchResult {
        match req.kind {
            EffectKind::ModelAsk => {
                let schema = req.schema.unwrap_or_else(|| {
                    let mut m = BTreeMap::new();
                    m.insert("type".into(), JsonValue::String("string".into()));
                    JsonValue::Object(m)
                });
                self.openai.ask(&req.target, &req.args, &schema).await
            }
            EffectKind::ModelDecide => {
                let opts = req.decide_options.unwrap_or_default();
                self.openai.decide(&req.target, &req.args, &opts).await
            }
            EffectKind::WebSearch => self.openai.web_search(&req.args).await,
            EffectKind::WebFetch => self.web_fetch.fetch(&req.args).await,
            EffectKind::Fs => self.fs.execute(&req.args),
            EffectKind::Shell => self.shell.execute(&req.target, &req.args).await,
            EffectKind::JsTool => self.tools.call_tool(&req.target, &req.args).await,
            EffectKind::McpTool => match req.target.split_once('.') {
                Some((srv, tool)) => self.mcp.call_tool(srv, tool, &req.args).await,
                None => EffectDispatchResult {
                    outcome: EffectOutcome::Error {
                        error: SplErrorValue::new(
                            "TOOL_ERROR",
                            format!("Malformed MCP target '{}'", req.target),
                            false,
                        ),
                    },
                    non_normative_meta: None,
                },
            },
        }
    }

    async fn shutdown(&self) {
        self.mcp.shutdown().await;
        self.tools.shutdown().await;
    }
}
