use crate::types::{parse_canonical_type, SplType};
use crate::value::{canonical_json_stringify, sha256_hex, JsonValue};
use std::collections::BTreeMap;

const DEFAULT_MAX_OUTPUT_TOKENS: u64 = 16_384;
const DEFAULT_MAX_FILE_BYTES: u64 = 1_048_576;
const DEFAULT_MAX_RESPONSE_BYTES: u64 = 524_288;
const DEFAULT_TOOL_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_SHELL_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_SHELL_OUTPUT_BYTES: u64 = 65_536;

const READ_PERMS: &[&str] = &["read", "exists", "list", "stat"];
const READWRITE_PERMS: &[&str] = &["read", "write", "append", "exists", "list", "stat"];

#[derive(Debug, Clone, PartialEq)]
pub struct ModelProfile {
    pub provider: String,
    pub model: String,
    pub max_output_tokens: u64,
    pub temperature: Option<f64>,
    pub reasoning_effort: Option<String>,
    pub strict_schema: bool,
    pub store: Option<bool>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DecisionProfile {
    pub adapter: String,
    pub model: String,
    pub top_logprobs: u64,
    pub temperature: Option<f64>,
    pub store: Option<bool>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ShellProfile {
    pub executable: String,
    pub base_argv: Vec<String>,
    pub cwd_root: String,
    pub params_schema: JsonValue,
    pub argv_template: Vec<String>,
    pub env_allowlist: Vec<String>,
    pub timeout_ms: u64,
    pub max_stdout_bytes: u64,
    pub max_stderr_bytes: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FsRootConfig {
    pub permissions: Vec<String>,
    pub max_file_bytes: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebSearchPolicy {
    pub enabled: bool,
    pub max_results_cap: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebFetchPolicy {
    pub enabled: bool,
    pub allowed_methods: Vec<String>,
    pub allowed_domains: Vec<String>,
    pub denied_domains: Vec<String>,
    pub block_private_ips: bool,
    pub max_redirects: u64,
    pub max_response_bytes: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebPolicy {
    pub search: WebSearchPolicy,
    pub fetch: WebFetchPolicy,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolSignature {
    pub params_schema: JsonValue,
    pub result_schema: JsonValue,
    pub timeout_ms: u64,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SignatureCatalog {
    pub spec_version: String,
    pub models: BTreeMap<String, ModelProfile>,
    pub decisions: BTreeMap<String, DecisionProfile>,
    pub shell_profiles: BTreeMap<String, ShellProfile>,
    pub fs_roots: BTreeMap<String, FsRootConfig>,
    pub web: WebPolicy,
    pub js_tools: BTreeMap<String, ToolSignature>,
    pub mcp_tools: BTreeMap<String, BTreeMap<String, ToolSignature>>,
}

impl SignatureCatalog {
    pub fn empty() -> Self {
        Self {
            spec_version: "5".to_string(),
            models: BTreeMap::new(),
            decisions: BTreeMap::new(),
            shell_profiles: BTreeMap::new(),
            fs_roots: BTreeMap::new(),
            web: WebPolicy {
                search: WebSearchPolicy {
                    enabled: false,
                    max_results_cap: 0,
                },
                fetch: WebFetchPolicy {
                    enabled: false,
                    allowed_methods: Vec::new(),
                    allowed_domains: Vec::new(),
                    denied_domains: Vec::new(),
                    block_private_ips: true,
                    max_redirects: 0,
                    max_response_bytes: 0,
                },
            },
            js_tools: BTreeMap::new(),
            mcp_tools: BTreeMap::new(),
        }
    }

    pub fn to_canonical_json(&self) -> JsonValue {
        let mut root = BTreeMap::new();
        root.insert(
            "spec_version".to_string(),
            JsonValue::String(self.spec_version.clone()),
        );

        let mut models = BTreeMap::new();
        for (k, m) in &self.models {
            let mut obj = BTreeMap::new();
            obj.insert("provider".to_string(), JsonValue::String(m.provider.clone()));
            obj.insert("model".to_string(), JsonValue::String(m.model.clone()));
            obj.insert(
                "max_output_tokens".to_string(),
                JsonValue::Int(m.max_output_tokens as i64),
            );
            obj.insert("strict_schema".to_string(), JsonValue::Bool(m.strict_schema));
            if let Some(t) = m.temperature {
                obj.insert("temperature".to_string(), JsonValue::Float(t));
            }
            if let Some(re) = &m.reasoning_effort {
                obj.insert("reasoning_effort".to_string(), JsonValue::String(re.clone()));
            }
            if let Some(st) = m.store {
                obj.insert("store".to_string(), JsonValue::Bool(st));
            }
            if let Some(to) = m.timeout_ms {
                obj.insert("timeout_ms".to_string(), JsonValue::Int(to as i64));
            }
            models.insert(k.clone(), JsonValue::Object(obj));
        }
        root.insert("models".to_string(), JsonValue::Object(models));

        let mut decisions = BTreeMap::new();
        for (k, d) in &self.decisions {
            let mut obj = BTreeMap::new();
            obj.insert("adapter".to_string(), JsonValue::String(d.adapter.clone()));
            obj.insert("model".to_string(), JsonValue::String(d.model.clone()));
            obj.insert(
                "top_logprobs".to_string(),
                JsonValue::Int(d.top_logprobs as i64),
            );
            if let Some(t) = d.temperature {
                obj.insert("temperature".to_string(), JsonValue::Float(t));
            }
            if let Some(st) = d.store {
                obj.insert("store".to_string(), JsonValue::Bool(st));
            }
            if let Some(to) = d.timeout_ms {
                obj.insert("timeout_ms".to_string(), JsonValue::Int(to as i64));
            }
            decisions.insert(k.clone(), JsonValue::Object(obj));
        }
        root.insert("decisions".to_string(), JsonValue::Object(decisions));

        let mut shell_profiles = BTreeMap::new();
        for (k, s) in &self.shell_profiles {
            let mut obj = BTreeMap::new();
            obj.insert("executable".to_string(), JsonValue::String(s.executable.clone()));
            obj.insert("base_argv".to_string(), str_vec_to_json(&s.base_argv));
            obj.insert("cwd_root".to_string(), JsonValue::String(s.cwd_root.clone()));
            obj.insert("params_schema".to_string(), s.params_schema.clone());
            obj.insert("argv_template".to_string(), str_vec_to_json(&s.argv_template));
            obj.insert("env_allowlist".to_string(), str_vec_to_json(&s.env_allowlist));
            obj.insert("timeout_ms".to_string(), JsonValue::Int(s.timeout_ms as i64));
            obj.insert(
                "max_stdout_bytes".to_string(),
                JsonValue::Int(s.max_stdout_bytes as i64),
            );
            obj.insert(
                "max_stderr_bytes".to_string(),
                JsonValue::Int(s.max_stderr_bytes as i64),
            );
            shell_profiles.insert(k.clone(), JsonValue::Object(obj));
        }
        root.insert("shell_profiles".to_string(), JsonValue::Object(shell_profiles));

        let mut fs_roots = BTreeMap::new();
        for (k, f) in &self.fs_roots {
            let mut obj = BTreeMap::new();
            obj.insert("permissions".to_string(), str_vec_to_json(&f.permissions));
            obj.insert(
                "max_file_bytes".to_string(),
                JsonValue::Int(f.max_file_bytes as i64),
            );
            fs_roots.insert(k.clone(), JsonValue::Object(obj));
        }
        root.insert("fs_roots".to_string(), JsonValue::Object(fs_roots));

        let mut web = BTreeMap::new();
        let mut search = BTreeMap::new();
        search.insert("enabled".to_string(), JsonValue::Bool(self.web.search.enabled));
        search.insert(
            "max_results_cap".to_string(),
            JsonValue::Int(self.web.search.max_results_cap as i64),
        );
        web.insert("search".to_string(), JsonValue::Object(search));

        let mut fetch = BTreeMap::new();
        fetch.insert("enabled".to_string(), JsonValue::Bool(self.web.fetch.enabled));
        fetch.insert(
            "allowed_methods".to_string(),
            str_vec_to_json(&self.web.fetch.allowed_methods),
        );
        fetch.insert(
            "allowed_domains".to_string(),
            str_vec_to_json(&self.web.fetch.allowed_domains),
        );
        fetch.insert(
            "denied_domains".to_string(),
            str_vec_to_json(&self.web.fetch.denied_domains),
        );
        fetch.insert(
            "block_private_ips".to_string(),
            JsonValue::Bool(self.web.fetch.block_private_ips),
        );
        fetch.insert(
            "max_redirects".to_string(),
            JsonValue::Int(self.web.fetch.max_redirects as i64),
        );
        fetch.insert(
            "max_response_bytes".to_string(),
            JsonValue::Int(self.web.fetch.max_response_bytes as i64),
        );
        web.insert("fetch".to_string(), JsonValue::Object(fetch));
        root.insert("web".to_string(), JsonValue::Object(web));

        let mut js_tools = BTreeMap::new();
        for (k, t) in &self.js_tools {
            js_tools.insert(k.clone(), tool_sig_to_json(t));
        }
        root.insert("js_tools".to_string(), JsonValue::Object(js_tools));

        let mut mcp_tools = BTreeMap::new();
        for (srv, tools) in &self.mcp_tools {
            let mut srv_map = BTreeMap::new();
            for (tname, t) in tools {
                srv_map.insert(tname.clone(), tool_sig_to_json(t));
            }
            mcp_tools.insert(srv.clone(), JsonValue::Object(srv_map));
        }
        root.insert("mcp_tools".to_string(), JsonValue::Object(mcp_tools));

        JsonValue::Object(root)
    }

    pub fn compute_sha256(&self) -> Result<String, String> {
        let s = canonical_json_stringify(&self.to_canonical_json())?;
        Ok(sha256_hex(&s))
    }

    /// Normalize either a canonical SignatureCatalog JSON or shorthand catalog.json
    /// (100% compatible with `src/catalog.ts`'s `validateSignatureCatalog`).
    pub fn from_json(raw: &JsonValue) -> Result<Self, String> {
        let JsonValue::Object(obj) = raw else {
            return Err("Signature catalog must be a JSON object".into());
        };
        if let Some(sv) = obj.get("spec_version") {
            match sv {
                JsonValue::String(s) if s == "5" => {}
                other => return Err(format!("Unsupported catalog spec_version: {:?}", other)),
            }
        }

        let mut models = BTreeMap::new();
        if let Some(JsonValue::Object(m_obj)) = obj.get("models") {
            for (k, v) in m_obj {
                models.insert(k.clone(), normalize_model_profile(k, v)?);
            }
        }

        let mut decisions = BTreeMap::new();
        if let Some(JsonValue::Object(d_obj)) = obj.get("decisions") {
            for (k, v) in d_obj {
                decisions.insert(k.clone(), normalize_decision_profile(k, v)?);
            }
        }

        let mut fs_roots = BTreeMap::new();
        if let Some(JsonValue::Object(f_obj)) = obj.get("fs_roots").or_else(|| obj.get("fs")) {
            for (k, v) in f_obj {
                fs_roots.insert(k.clone(), normalize_fs_root(k, v)?);
            }
        }

        let mut shell_profiles = BTreeMap::new();
        if let Some(JsonValue::Object(s_obj)) =
            obj.get("shell_profiles").or_else(|| obj.get("shell"))
        {
            for (k, v) in s_obj {
                shell_profiles.insert(k.clone(), normalize_shell_profile(k, v)?);
            }
        }

        let mut js_tools = BTreeMap::new();
        if let Some(JsonValue::Object(t_obj)) = obj.get("js_tools").or_else(|| obj.get("tools")) {
            for (k, v) in t_obj {
                js_tools.insert(k.clone(), normalize_tool_sig(&format!("tools.{k}"), v)?);
            }
        }

        let mut mcp_tools = BTreeMap::new();
        if let Some(JsonValue::Object(m_obj)) = obj.get("mcp_tools").or_else(|| obj.get("mcp")) {
            for (srv, tools_val) in m_obj {
                let JsonValue::Object(tools_obj) = tools_val else {
                    continue;
                };
                let mut srv_map = BTreeMap::new();
                for (tname, tdef) in tools_obj {
                    srv_map.insert(
                        tname.clone(),
                        normalize_tool_sig(&format!("mcp.{srv}.{tname}"), tdef)?,
                    );
                }
                mcp_tools.insert(srv.clone(), srv_map);
            }
        }

        let web = normalize_web_policy(obj.get("web"));

        Ok(Self {
            spec_version: "5".to_string(),
            models,
            decisions,
            shell_profiles,
            fs_roots,
            web,
            js_tools,
            mcp_tools,
        })
    }
}

fn str_vec_to_json(v: &[String]) -> JsonValue {
    JsonValue::Array(v.iter().map(|s| JsonValue::String(s.clone())).collect())
}

fn tool_sig_to_json(t: &ToolSignature) -> JsonValue {
    let mut obj = BTreeMap::new();
    obj.insert("params_schema".to_string(), t.params_schema.clone());
    obj.insert("result_schema".to_string(), t.result_schema.clone());
    obj.insert("timeout_ms".to_string(), JsonValue::Int(t.timeout_ms as i64));
    if let Some(desc) = &t.description {
        obj.insert("description".to_string(), JsonValue::String(desc.clone()));
    }
    JsonValue::Object(obj)
}

fn json_as_u64(v: &JsonValue) -> Option<u64> {
    match v {
        JsonValue::Int(i) if *i >= 0 => Some(*i as u64),
        JsonValue::Float(f) if f.is_finite() && *f >= 0.0 && f.fract() == 0.0 => Some(*f as u64),
        _ => None,
    }
}

fn json_as_f64(v: &JsonValue) -> Option<f64> {
    match v {
        JsonValue::Float(f) if f.is_finite() => Some(if *f == 0.0 { 0.0 } else { *f }),
        JsonValue::Int(i) => Some(*i as f64),
        _ => None,
    }
}

fn json_as_str_vec(v: &JsonValue) -> Option<Vec<String>> {
    let JsonValue::Array(arr) = v else {
        return None;
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        match item {
            JsonValue::String(s) => out.push(s.clone()),
            _ => return None,
        }
    }
    Some(out)
}

fn normalize_model_profile(name: &str, raw: &JsonValue) -> Result<ModelProfile, String> {
    if let JsonValue::String(model) = raw {
        return Ok(ModelProfile {
            provider: "openai".to_string(),
            model: model.clone(),
            max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
            temperature: None,
            reasoning_effort: None,
            strict_schema: true,
            store: None,
            timeout_ms: None,
        });
    }
    let JsonValue::Object(o) = raw else {
        return Err(format!("models.{name}: expected model ID string or object"));
    };
    let model = match o.get("model") {
        Some(JsonValue::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err(format!("models.{name}: missing 'model' string")),
    };
    let provider = match o.get("provider") {
        Some(JsonValue::String(s)) => s.clone(),
        _ => "openai".to_string(),
    };
    let max_output_tokens = o
        .get("max_output_tokens")
        .and_then(json_as_u64)
        .unwrap_or(DEFAULT_MAX_OUTPUT_TOKENS);
    let strict_schema = match o.get("strict_schema") {
        Some(JsonValue::Bool(b)) => *b,
        _ => true,
    };
    let temperature = o.get("temperature").and_then(json_as_f64);
    let reasoning_effort = match o.get("reasoning_effort") {
        Some(JsonValue::String(s)) => Some(s.clone()),
        _ => None,
    };
    let store = match o.get("store") {
        Some(JsonValue::Bool(b)) => Some(*b),
        _ => None,
    };
    let timeout_ms = o.get("timeout_ms").and_then(json_as_u64);

    Ok(ModelProfile {
        provider,
        model,
        max_output_tokens,
        temperature,
        reasoning_effort,
        strict_schema,
        store,
        timeout_ms,
    })
}

fn normalize_decision_profile(name: &str, raw: &JsonValue) -> Result<DecisionProfile, String> {
    if let JsonValue::String(model) = raw {
        return Ok(DecisionProfile {
            adapter: "openai_logprobs".to_string(),
            model: model.clone(),
            top_logprobs: 20,
            temperature: None,
            store: None,
            timeout_ms: None,
        });
    }
    let JsonValue::Object(o) = raw else {
        return Err(format!("decisions.{name}: expected model ID string or object"));
    };
    let model = match o.get("model") {
        Some(JsonValue::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err(format!("decisions.{name}: missing 'model' string")),
    };
    let adapter = match o.get("adapter") {
        Some(JsonValue::String(s)) => s.clone(),
        _ => "openai_logprobs".to_string(),
    };
    let top_logprobs = o.get("top_logprobs").and_then(json_as_u64).unwrap_or(20);
    let temperature = o.get("temperature").and_then(json_as_f64);
    let store = match o.get("store") {
        Some(JsonValue::Bool(b)) => Some(*b),
        _ => None,
    };
    let timeout_ms = o.get("timeout_ms").and_then(json_as_u64);

    Ok(DecisionProfile {
        adapter,
        model,
        top_logprobs,
        temperature,
        store,
        timeout_ms,
    })
}

fn normalize_fs_root(name: &str, raw: &JsonValue) -> Result<FsRootConfig, String> {
    match raw {
        JsonValue::String(s) if s == "read" || s == "ro" => Ok(FsRootConfig {
            permissions: READ_PERMS.iter().map(|p| p.to_string()).collect(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        }),
        JsonValue::String(s) if s == "readwrite" || s == "rw" || s == "write" => Ok(FsRootConfig {
            permissions: READWRITE_PERMS.iter().map(|p| p.to_string()).collect(),
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        }),
        JsonValue::Array(_) => Ok(FsRootConfig {
            permissions: json_as_str_vec(raw)
                .ok_or_else(|| format!("fs.{name}: permissions must be strings"))?,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        }),
        JsonValue::Object(o) => {
            let permissions = match o.get("permissions") {
                Some(JsonValue::String(s)) if s == "read" || s == "ro" => {
                    READ_PERMS.iter().map(|p| p.to_string()).collect()
                }
                Some(JsonValue::String(s)) if s == "readwrite" || s == "rw" => {
                    READWRITE_PERMS.iter().map(|p| p.to_string()).collect()
                }
                Some(arr @ JsonValue::Array(_)) => json_as_str_vec(arr)
                    .ok_or_else(|| format!("fs_roots.{name}: permissions must be strings"))?,
                _ => {
                    return Err(format!(
                        "fs_roots.{name}: permissions must be an array or 'read'/'readwrite'"
                    ))
                }
            };
            let max_file_bytes = o
                .get("max_file_bytes")
                .and_then(json_as_u64)
                .unwrap_or(DEFAULT_MAX_FILE_BYTES);
            Ok(FsRootConfig {
                permissions,
                max_file_bytes,
            })
        }
        _ => Err(format!("fs.{name}: invalid configuration")),
    }
}

fn normalize_shell_profile(name: &str, raw: &JsonValue) -> Result<ShellProfile, String> {
    let JsonValue::Object(o) = raw else {
        return Err(format!("shell.{name}: must be an object"));
    };

    let (executable, base_argv, argv_template) = if let Some(cmd_val) = o.get("cmd") {
        let cmd = json_as_str_vec(cmd_val)
            .ok_or_else(|| format!("shell.{name}: cmd must be array of strings"))?;
        if cmd.is_empty() {
            return Err(format!("shell.{name}: cmd array cannot be empty"));
        }
        let exe = cmd[0].clone();
        let rest = &cmd[1..];
        if let Some(idx) = rest.iter().position(|t| t.contains("${")) {
            (exe, rest[..idx].to_vec(), rest[idx..].to_vec())
        } else {
            (exe, rest.to_vec(), Vec::new())
        }
    } else {
        let exe = match o.get("executable") {
            Some(JsonValue::String(s)) if !s.is_empty() => s.clone(),
            _ => return Err(format!("shell_profiles.{name}: missing executable or cmd")),
        };
        let base_argv = o
            .get("base_argv")
            .and_then(json_as_str_vec)
            .ok_or_else(|| format!("shell_profiles.{name}: base_argv must be string array"))?;
        let argv_template = o
            .get("argv_template")
            .and_then(json_as_str_vec)
            .ok_or_else(|| format!("shell_profiles.{name}: argv_template must be string array"))?;
        (exe, base_argv, argv_template)
    };

    let params_schema = if let Some(ps) = o.get("params_schema") {
        ps.clone()
    } else {
        shorthand_to_json_schema(o.get("args"))?
    };

    let cwd_root = match o.get("cwd_root").or_else(|| o.get("cwd")) {
        Some(JsonValue::String(s)) => s.clone(),
        _ => "workspace".to_string(),
    };
    let env_allowlist = o
        .get("env_allowlist")
        .and_then(json_as_str_vec)
        .unwrap_or_default();
    let timeout_ms = o
        .get("timeout_ms")
        .and_then(json_as_u64)
        .unwrap_or(DEFAULT_SHELL_TIMEOUT_MS);
    let max_stdout_bytes = o
        .get("max_stdout_bytes")
        .and_then(json_as_u64)
        .unwrap_or(DEFAULT_SHELL_OUTPUT_BYTES);
    let max_stderr_bytes = o
        .get("max_stderr_bytes")
        .and_then(json_as_u64)
        .unwrap_or(DEFAULT_SHELL_OUTPUT_BYTES);

    Ok(ShellProfile {
        executable,
        base_argv,
        cwd_root,
        params_schema,
        argv_template,
        env_allowlist,
        timeout_ms,
        max_stdout_bytes,
        max_stderr_bytes,
    })
}

fn normalize_web_policy(raw: Option<&JsonValue>) -> WebPolicy {
    let base = SignatureCatalog::empty().web;
    let Some(JsonValue::Object(o)) = raw else {
        return base;
    };

    let search = match o.get("search") {
        Some(JsonValue::Bool(true)) => WebSearchPolicy {
            enabled: true,
            max_results_cap: 5,
        },
        Some(v) if json_as_u64(v).is_some() => {
            let cap = json_as_u64(v).unwrap();
            WebSearchPolicy {
                enabled: cap > 0,
                max_results_cap: cap,
            }
        }
        Some(JsonValue::Object(s)) => WebSearchPolicy {
            enabled: match s.get("enabled") {
                Some(JsonValue::Bool(b)) => *b,
                _ => true,
            },
            max_results_cap: s.get("max_results_cap").and_then(json_as_u64).unwrap_or(5),
        },
        _ => base.search,
    };

    let fetch = match o.get("fetch") {
        Some(JsonValue::Bool(true)) => WebFetchPolicy {
            enabled: true,
            allowed_methods: vec!["GET".into(), "HEAD".into()],
            allowed_domains: Vec::new(),
            denied_domains: Vec::new(),
            block_private_ips: true,
            max_redirects: 3,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
        },
        Some(arr @ JsonValue::Array(_)) => WebFetchPolicy {
            enabled: true,
            allowed_methods: vec!["GET".into(), "HEAD".into()],
            allowed_domains: json_as_str_vec(arr).unwrap_or_default(),
            denied_domains: Vec::new(),
            block_private_ips: true,
            max_redirects: 3,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
        },
        Some(JsonValue::Object(f)) => WebFetchPolicy {
            enabled: match f.get("enabled") {
                Some(JsonValue::Bool(b)) => *b,
                _ => true,
            },
            allowed_methods: f
                .get("allowed_methods")
                .or_else(|| f.get("methods"))
                .and_then(json_as_str_vec)
                .unwrap_or_else(|| vec!["GET".into(), "HEAD".into()]),
            allowed_domains: f
                .get("allowed_domains")
                .or_else(|| f.get("domains"))
                .and_then(json_as_str_vec)
                .unwrap_or_default(),
            denied_domains: f
                .get("denied_domains")
                .and_then(json_as_str_vec)
                .unwrap_or_default(),
            block_private_ips: match f.get("block_private_ips") {
                Some(JsonValue::Bool(b)) => *b,
                _ => true,
            },
            max_redirects: f.get("max_redirects").and_then(json_as_u64).unwrap_or(3),
            max_response_bytes: f
                .get("max_response_bytes")
                .and_then(json_as_u64)
                .unwrap_or(DEFAULT_MAX_RESPONSE_BYTES),
        },
        _ => base.fetch,
    };

    WebPolicy { search, fetch }
}

fn normalize_tool_sig(label: &str, raw: &JsonValue) -> Result<ToolSignature, String> {
    let JsonValue::Object(o) = raw else {
        return Err(format!("{label}: must be a tool signature object"));
    };
    let params_schema = if let Some(ps) = o.get("params_schema") {
        ps.clone()
    } else {
        shorthand_to_json_schema(o.get("args"))?
    };
    let result_schema = if let Some(rs) = o.get("result_schema") {
        rs.clone()
    } else {
        shorthand_to_json_schema(o.get("returns"))?
    };
    let timeout_ms = o
        .get("timeout_ms")
        .and_then(json_as_u64)
        .unwrap_or(DEFAULT_TOOL_TIMEOUT_MS);
    let description = match o.get("description") {
        Some(JsonValue::String(s)) => Some(s.clone()),
        _ => None,
    };
    Ok(ToolSignature {
        params_schema,
        result_schema,
        timeout_ms,
        description,
    })
}

fn shorthand_to_json_schema(spec: Option<&JsonValue>) -> Result<JsonValue, String> {
    let Some(val) = spec else {
        let mut obj = BTreeMap::new();
        obj.insert("additionalProperties".into(), JsonValue::Bool(false));
        obj.insert("properties".into(), JsonValue::Object(BTreeMap::new()));
        obj.insert("required".into(), JsonValue::Array(Vec::new()));
        obj.insert("type".into(), JsonValue::String("object".into()));
        return Ok(JsonValue::Object(obj));
    };
    match val {
        JsonValue::Null => shorthand_to_json_schema(None),
        JsonValue::String(s) => {
            let trimmed = s.trim();
            let normalized = match trimmed {
                "boolean" => "bool",
                "integer" => "int",
                "number" => "float",
                other => other,
            };
            let ty = parse_canonical_type(normalized)?;
            Ok(spl_type_to_json_schema(&ty))
        }
        JsonValue::Object(obj) => {
            if is_already_json_schema(obj) {
                return Ok(val.clone());
            }
            let mut props = BTreeMap::new();
            let mut req = Vec::new();
            for (raw_k, v) in obj {
                let optional = raw_k.ends_with('?');
                let k = if optional {
                    raw_k[..raw_k.len() - 1].to_string()
                } else {
                    raw_k.clone()
                };
                props.insert(k.clone(), shorthand_to_json_schema(Some(v))?);
                if !optional {
                    req.push(k);
                }
            }
            req.sort();
            let mut out = BTreeMap::new();
            out.insert("additionalProperties".into(), JsonValue::Bool(false));
            out.insert("properties".into(), JsonValue::Object(props));
            out.insert(
                "required".into(),
                JsonValue::Array(req.into_iter().map(JsonValue::String).collect()),
            );
            out.insert("type".into(), JsonValue::String("object".into()));
            Ok(JsonValue::Object(out))
        }
        _ => Err(format!("Invalid catalog shorthand schema: {:?}", val)),
    }
}

fn is_already_json_schema(obj: &BTreeMap<String, JsonValue>) -> bool {
    if obj.contains_key("anyOf") || obj.contains_key("enum") {
        return true;
    }
    if let Some(JsonValue::String(t)) = obj.get("type") {
        if matches!(
            t.as_str(),
            "object" | "array" | "string" | "integer" | "number" | "boolean" | "null"
        ) && (obj.contains_key("properties")
            || obj.contains_key("items")
            || obj.contains_key("additionalProperties")
            || obj.len() == 1)
        {
            return true;
        }
    }
    false
}

pub fn spl_type_to_json_schema(ty: &SplType) -> JsonValue {
    let mut obj = BTreeMap::new();
    match ty {
        SplType::Null | SplType::Void => {
            obj.insert("type".into(), JsonValue::String("null".into()));
        }
        SplType::Bool => {
            obj.insert("type".into(), JsonValue::String("boolean".into()));
        }
        SplType::Int => {
            obj.insert("type".into(), JsonValue::String("integer".into()));
        }
        SplType::Float => {
            obj.insert("type".into(), JsonValue::String("number".into()));
        }
        SplType::String => {
            obj.insert("type".into(), JsonValue::String("string".into()));
        }
        SplType::Json => {}
        SplType::StrUnion(lits) => {
            let mut sorted = lits.clone();
            sorted.sort();
            obj.insert(
                "enum".into(),
                JsonValue::Array(sorted.into_iter().map(JsonValue::String).collect()),
            );
            obj.insert("type".into(), JsonValue::String("string".into()));
        }
        SplType::Nullable(inner) => {
            let mut null_obj = BTreeMap::new();
            null_obj.insert("type".into(), JsonValue::String("null".into()));
            obj.insert(
                "anyOf".into(),
                JsonValue::Array(vec![
                    spl_type_to_json_schema(inner),
                    JsonValue::Object(null_obj),
                ]),
            );
        }
        SplType::List(elem) => {
            obj.insert("items".into(), spl_type_to_json_schema(elem));
            obj.insert("type".into(), JsonValue::String("array".into()));
        }
        SplType::Map(val) => {
            obj.insert("additionalProperties".into(), spl_type_to_json_schema(val));
            obj.insert("type".into(), JsonValue::String("object".into()));
        }
        SplType::Record(fields) => {
            let mut props = BTreeMap::new();
            let mut req = Vec::new();
            for (k, v) in fields {
                props.insert(k.clone(), spl_type_to_json_schema(v));
                req.push(JsonValue::String(k.clone()));
            }
            obj.insert("additionalProperties".into(), JsonValue::Bool(false));
            obj.insert("properties".into(), JsonValue::Object(props));
            obj.insert("required".into(), JsonValue::Array(req));
            obj.insert("type".into(), JsonValue::String("object".into()));
        }
        SplType::Error => return spl_type_to_json_schema(&SplType::error_record_type()),
    }
    JsonValue::Object(obj)
}
