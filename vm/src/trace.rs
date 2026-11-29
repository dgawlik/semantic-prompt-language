use crate::value::{
    canonical_json_parse, canonical_json_stringify, JsonValue, SplErrorValue, TrapCode,
};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EffectKind {
    ModelAsk,
    ModelDecide,
    WebSearch,
    WebFetch,
    Fs,
    Shell,
    JsTool,
    McpTool,
}

impl EffectKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            EffectKind::ModelAsk => "model.ask",
            EffectKind::ModelDecide => "model.decide",
            EffectKind::WebSearch => "web.search",
            EffectKind::WebFetch => "web.fetch",
            EffectKind::Fs => "fs",
            EffectKind::Shell => "shell",
            EffectKind::JsTool => "js_tool",
            EffectKind::McpTool => "mcp_tool",
        }
    }

    pub fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "model.ask" => Ok(EffectKind::ModelAsk),
            "model.decide" => Ok(EffectKind::ModelDecide),
            "web.search" => Ok(EffectKind::WebSearch),
            "web.fetch" => Ok(EffectKind::WebFetch),
            "fs" => Ok(EffectKind::Fs),
            "shell" => Ok(EffectKind::Shell),
            "js_tool" => Ok(EffectKind::JsTool),
            "mcp_tool" => Ok(EffectKind::McpTool),
            other => Err(format!("Unknown effect kind '{other}'")),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct VmLimits {
    pub max_steps: usize,
    pub max_call_depth: usize,
    pub max_operand_stack: usize,
    pub max_memory_bytes: usize,
    pub max_state_bytes: usize,
    pub max_effects_total: usize,
    pub max_effects_by_kind: BTreeMap<String, usize>,
}

impl Default for VmLimits {
    fn default() -> Self {
        let mut by_kind = BTreeMap::new();
        by_kind.insert("model.ask".into(), 16);
        by_kind.insert("model.decide".into(), 32);
        by_kind.insert("web.search".into(), 8);
        by_kind.insert("web.fetch".into(), 16);
        by_kind.insert("fs".into(), 32);
        by_kind.insert("shell".into(), 8);
        by_kind.insert("js_tool".into(), 32);
        by_kind.insert("mcp_tool".into(), 32);
        Self {
            max_steps: 100_000,
            max_call_depth: 64,
            max_operand_stack: 1024,
            max_memory_bytes: 16_777_216,
            max_state_bytes: 1_048_576,
            max_effects_total: 64,
            max_effects_by_kind: by_kind,
        }
    }
}

impl VmLimits {
    pub fn from_json_overrides(val: &JsonValue) -> Result<Self, String> {
        let mut lim = Self::default();
        let JsonValue::Object(obj) = val else {
            return Err("limits must be a JSON object".into());
        };
        if let Some(v) = obj.get("max_steps") {
            lim.max_steps = as_usize(v, "max_steps")?;
        }
        if let Some(v) = obj.get("max_call_depth") {
            lim.max_call_depth = as_usize(v, "max_call_depth")?;
        }
        if let Some(v) = obj.get("max_operand_stack") {
            lim.max_operand_stack = as_usize(v, "max_operand_stack")?;
        }
        if let Some(v) = obj.get("max_memory_bytes") {
            lim.max_memory_bytes = as_usize(v, "max_memory_bytes")?;
        }
        if let Some(v) = obj.get("max_state_bytes") {
            lim.max_state_bytes = as_usize(v, "max_state_bytes")?;
        }
        if let Some(v) = obj.get("max_effects_total") {
            lim.max_effects_total = as_usize(v, "max_effects_total")?;
        }
        if let Some(JsonValue::Object(m)) = obj.get("max_effects_by_kind") {
            for (k, v) in m {
                lim.max_effects_by_kind
                    .insert(k.clone(), as_usize(v, &format!("max_effects_by_kind.{k}"))?);
            }
        }
        Ok(lim)
    }

    pub fn to_json(&self) -> JsonValue {
        let mut by_kind = BTreeMap::new();
        for (k, v) in &self.max_effects_by_kind {
            by_kind.insert(k.clone(), JsonValue::Int(*v as i64));
        }
        let mut obj = BTreeMap::new();
        obj.insert("max_call_depth".into(), JsonValue::Int(self.max_call_depth as i64));
        obj.insert("max_effects_by_kind".into(), JsonValue::Object(by_kind));
        obj.insert(
            "max_effects_total".into(),
            JsonValue::Int(self.max_effects_total as i64),
        );
        obj.insert(
            "max_memory_bytes".into(),
            JsonValue::Int(self.max_memory_bytes as i64),
        );
        obj.insert(
            "max_operand_stack".into(),
            JsonValue::Int(self.max_operand_stack as i64),
        );
        obj.insert(
            "max_state_bytes".into(),
            JsonValue::Int(self.max_state_bytes as i64),
        );
        obj.insert("max_steps".into(), JsonValue::Int(self.max_steps as i64));
        JsonValue::Object(obj)
    }
}

fn as_usize(v: &JsonValue, name: &str) -> Result<usize, String> {
    match v {
        JsonValue::Int(i) if *i >= 0 => Ok(*i as usize),
        JsonValue::Float(f) if f.is_finite() && *f >= 0.0 && f.fract() == 0.0 => Ok(*f as usize),
        _ => Err(format!("Expected non-negative integer for {name}")),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum EffectOutcome {
    Ok {
        value: JsonValue,
        decision_scores: Option<BTreeMap<String, f64>>,
        confidence: Option<f64>,
    },
    Error {
        error: SplErrorValue,
    },
}

impl EffectOutcome {
    pub fn to_json(&self) -> JsonValue {
        let mut obj = BTreeMap::new();
        match self {
            EffectOutcome::Ok {
                value,
                decision_scores,
                confidence,
            } => {
                obj.insert("status".into(), JsonValue::String("ok".into()));
                obj.insert("value".into(), value.clone());
                if let Some(scores) = decision_scores {
                    let mut sm = BTreeMap::new();
                    for (k, v) in scores {
                        sm.insert(k.clone(), JsonValue::Float(if *v == 0.0 { 0.0 } else { *v }));
                    }
                    obj.insert("decision_scores".into(), JsonValue::Object(sm));
                }
                if let Some(conf) = confidence {
                    obj.insert(
                        "confidence".into(),
                        JsonValue::Float(if *conf == 0.0 { 0.0 } else { *conf }),
                    );
                }
            }
            EffectOutcome::Error { error } => {
                obj.insert("status".into(), JsonValue::String("error".into()));
                obj.insert("error".into(), error.to_json());
            }
        }
        JsonValue::Object(obj)
    }

    pub fn from_json(val: &JsonValue) -> Result<Self, String> {
        let JsonValue::Object(obj) = val else {
            return Err("Effect outcome must be a JSON object".into());
        };
        let status = match obj.get("status") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err("Effect outcome missing string status".into()),
        };
        match status {
            "ok" => {
                let value = obj.get("value").cloned().unwrap_or(JsonValue::Null);
                let decision_scores = match obj.get("decision_scores") {
                    Some(JsonValue::Object(sm)) => {
                        let mut out = BTreeMap::new();
                        for (k, v) in sm {
                            let f = match v {
                                JsonValue::Float(f) => *f,
                                JsonValue::Int(i) => *i as f64,
                                _ => return Err("decision_scores values must be numbers".into()),
                            };
                            out.insert(k.clone(), f);
                        }
                        Some(out)
                    }
                    _ => None,
                };
                let confidence = match obj.get("confidence") {
                    Some(JsonValue::Float(f)) => Some(*f),
                    Some(JsonValue::Int(i)) => Some(*i as f64),
                    _ => None,
                };
                Ok(EffectOutcome::Ok {
                    value,
                    decision_scores,
                    confidence,
                })
            }
            "error" => {
                let err_json = obj
                    .get("error")
                    .ok_or_else(|| "Effect error outcome missing 'error' field".to_string())?;
                Ok(EffectOutcome::Error {
                    error: SplErrorValue::from_json(err_json)?,
                })
            }
            other => Err(format!("Unknown effect outcome status '{other}'")),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct EffectRecord {
    pub seq: usize,
    pub kind: EffectKind,
    pub target: String,
    pub args: BTreeMap<String, JsonValue>,
    pub outcome: EffectOutcome,
    pub non_normative_meta: Option<BTreeMap<String, JsonValue>>,
}

impl EffectRecord {
    pub fn to_json(&self, include_meta: bool) -> JsonValue {
        let mut obj = BTreeMap::new();
        obj.insert("args".into(), JsonValue::Object(self.args.clone()));
        obj.insert("kind".into(), JsonValue::String(self.kind.as_str().into()));
        if include_meta {
            if let Some(meta) = &self.non_normative_meta {
                obj.insert("non_normative_meta".into(), JsonValue::Object(meta.clone()));
            }
        }
        obj.insert("outcome".into(), self.outcome.to_json());
        obj.insert("seq".into(), JsonValue::Int(self.seq as i64));
        obj.insert("target".into(), JsonValue::String(self.target.clone()));
        JsonValue::Object(obj)
    }

    pub fn from_json(val: &JsonValue) -> Result<Self, String> {
        let JsonValue::Object(obj) = val else {
            return Err("EffectRecord must be a JSON object".into());
        };
        let seq = as_usize(
            obj.get("seq").ok_or("EffectRecord missing seq")?,
            "EffectRecord.seq",
        )?;
        let kind_str = match obj.get("kind") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err("EffectRecord missing kind".into()),
        };
        let kind = EffectKind::from_str(kind_str)?;
        let target = match obj.get("target") {
            Some(JsonValue::String(s)) => s.clone(),
            _ => return Err("EffectRecord missing target".into()),
        };
        let args = match obj.get("args") {
            Some(JsonValue::Object(m)) => m.clone(),
            _ => return Err("EffectRecord missing args object".into()),
        };
        let outcome = EffectOutcome::from_json(
            obj.get("outcome").ok_or("EffectRecord missing outcome")?,
        )?;
        let non_normative_meta = match obj.get("non_normative_meta") {
            Some(JsonValue::Object(m)) => Some(m.clone()),
            _ => None,
        };
        Ok(Self {
            seq,
            kind,
            target,
            args,
            outcome,
            non_normative_meta,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct VmMetrics {
    pub steps: usize,
    pub peak_call_depth: usize,
    pub peak_operand_stack: usize,
    pub peak_memory_bytes: usize,
    pub effects_count: usize,
}

impl VmMetrics {
    pub fn to_json(&self) -> JsonValue {
        let mut obj = BTreeMap::new();
        obj.insert("effects_count".into(), JsonValue::Int(self.effects_count as i64));
        obj.insert("peak_call_depth".into(), JsonValue::Int(self.peak_call_depth as i64));
        obj.insert(
            "peak_memory_bytes".into(),
            JsonValue::Int(self.peak_memory_bytes as i64),
        );
        obj.insert(
            "peak_operand_stack".into(),
            JsonValue::Int(self.peak_operand_stack as i64),
        );
        obj.insert("steps".into(), JsonValue::Int(self.steps as i64));
        JsonValue::Object(obj)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum VmResult {
    Ok {
        value: JsonValue,
        final_state: BTreeMap<String, JsonValue>,
        metrics: VmMetrics,
    },
    Trap {
        trap_code: TrapCode,
        trap_message: String,
        trap_pc: usize,
        trap_fn: String,
        metrics: VmMetrics,
    },
}

impl VmResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, VmResult::Ok { .. })
    }

    pub fn to_json(&self) -> JsonValue {
        let mut obj = BTreeMap::new();
        match self {
            VmResult::Ok {
                value,
                final_state,
                metrics,
            } => {
                obj.insert("final_state".into(), JsonValue::Object(final_state.clone()));
                obj.insert("metrics".into(), metrics.to_json());
                obj.insert("status".into(), JsonValue::String("ok".into()));
                obj.insert("value".into(), value.clone());
            }
            VmResult::Trap {
                trap_code,
                trap_message,
                trap_pc,
                trap_fn,
                metrics,
            } => {
                obj.insert("final_state".into(), JsonValue::Null);
                obj.insert("metrics".into(), metrics.to_json());
                obj.insert("status".into(), JsonValue::String("trap".into()));
                obj.insert("trap_code".into(), JsonValue::String(trap_code.as_str().into()));
                obj.insert("trap_fn".into(), JsonValue::String(trap_fn.clone()));
                obj.insert("trap_message".into(), JsonValue::String(trap_message.clone()));
                obj.insert("trap_pc".into(), JsonValue::Int(*trap_pc as i64));
            }
        }
        JsonValue::Object(obj)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NormativeTrace {
    pub spec_version: String,
    pub bytecode_sha256: String,
    pub catalog_sha256: String,
    pub inputs: BTreeMap<String, JsonValue>,
    pub initial_state: BTreeMap<String, JsonValue>,
    pub limits: VmLimits,
    pub effects: Vec<EffectRecord>,
    pub result: VmResult,
}

impl NormativeTrace {
    pub fn to_json(&self, include_meta: bool) -> JsonValue {
        let mut obj = BTreeMap::new();
        obj.insert(
            "bytecode_sha256".into(),
            JsonValue::String(self.bytecode_sha256.clone()),
        );
        obj.insert(
            "catalog_sha256".into(),
            JsonValue::String(self.catalog_sha256.clone()),
        );
        obj.insert(
            "effects".into(),
            JsonValue::Array(self.effects.iter().map(|e| e.to_json(include_meta)).collect()),
        );
        obj.insert(
            "initial_state".into(),
            JsonValue::Object(self.initial_state.clone()),
        );
        obj.insert("inputs".into(), JsonValue::Object(self.inputs.clone()));
        obj.insert("limits".into(), self.limits.to_json());
        obj.insert("result".into(), self.result.to_json());
        obj.insert(
            "spec_version".into(),
            JsonValue::String(self.spec_version.clone()),
        );
        JsonValue::Object(obj)
    }

    pub fn canonical_normative_json(&self) -> Result<String, String> {
        canonical_json_stringify(&self.to_json(false))
    }

    pub fn full_canonical_json(&self) -> Result<String, String> {
        canonical_json_stringify(&self.to_json(true))
    }
}

/// Read append-only WAL JSONL file.
pub fn read_wal_jsonl(path: &Path) -> Result<Vec<EffectRecord>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("Failed reading WAL: {e}"))?;
    let mut records = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let j = canonical_json_parse(trimmed)
            .map_err(|e| format!("Invalid WAL JSON on line {}: {e}", idx + 1))?;
        records.push(EffectRecord::from_json(&j)?);
    }
    Ok(records)
}

/// Durably append one canonical EffectRecord line to WAL (`flush` + `sync_data`).
pub fn append_wal_record(path: &Path, record: &EffectRecord) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating WAL parent dir: {e}"))?;
        }
    }
    let line = canonical_json_stringify(&record.to_json(true))?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("Failed opening WAL: {e}"))?;
    file.write_all(line.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.flush())
        .and_then(|_| file.sync_data())
        .map_err(|e| format!("Failed syncing WAL record: {e}"))?;
    Ok(())
}
