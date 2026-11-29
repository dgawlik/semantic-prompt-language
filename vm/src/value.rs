use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use thiserror::Error;

/// Canonical finite JSON value (keys always in UTF-8 / Unicode code-point order).
#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    String(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

/// Pure value-semantic runtime value (Copy-on-Write via Arc::make_mut).
#[derive(Debug, Clone, PartialEq)]
pub enum SplValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    String(Arc<str>),
    List(Arc<Vec<SplValue>>),
    Map(Arc<BTreeMap<String, SplValue>>),
    Record(Arc<BTreeMap<String, SplValue>>),
    Json(Arc<JsonValue>),
}

/// Recoverable SPL `Error` record (`try`/`catch`).
#[derive(Debug, Clone, PartialEq)]
pub struct SplErrorValue {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub details: Option<JsonValue>,
}

impl SplErrorValue {
    pub fn new(code: impl Into<String>, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable,
            details: None,
        }
    }

    pub fn with_details(mut self, details: JsonValue) -> Self {
        self.details = Some(details);
        self
    }

    pub fn to_spl_record(&self) -> SplValue {
        let mut rec = BTreeMap::new();
        rec.insert("code".to_string(), SplValue::String(Arc::from(self.code.as_str())));
        rec.insert(
            "details".to_string(),
            match &self.details {
                Some(j) => SplValue::Json(Arc::new(j.clone())),
                None => SplValue::Null,
            },
        );
        rec.insert(
            "message".to_string(),
            SplValue::String(Arc::from(self.message.as_str())),
        );
        rec.insert("retryable".to_string(), SplValue::Bool(self.retryable));
        SplValue::Record(Arc::new(rec))
    }

    pub fn to_json(&self) -> JsonValue {
        let mut obj = BTreeMap::new();
        obj.insert("code".to_string(), JsonValue::String(self.code.clone()));
        obj.insert(
            "details".to_string(),
            self.details.clone().unwrap_or(JsonValue::Null),
        );
        obj.insert("message".to_string(), JsonValue::String(self.message.clone()));
        obj.insert("retryable".to_string(), JsonValue::Bool(self.retryable));
        JsonValue::Object(obj)
    }

    pub fn from_json(val: &JsonValue) -> Result<Self, String> {
        let JsonValue::Object(obj) = val else {
            return Err("Error value must be a JSON object".into());
        };
        let code = match obj.get("code") {
            Some(JsonValue::String(s)) => s.clone(),
            _ => return Err("Error.code must be a string".into()),
        };
        let message = match obj.get("message") {
            Some(JsonValue::String(s)) => s.clone(),
            _ => return Err("Error.message must be a string".into()),
        };
        let retryable = match obj.get("retryable") {
            Some(JsonValue::Bool(b)) => *b,
            _ => return Err("Error.retryable must be a bool".into()),
        };
        let details = match obj.get("details") {
            None | Some(JsonValue::Null) => None,
            Some(v) => Some(v.clone()),
        };
        Ok(Self {
            code,
            message,
            retryable,
            details,
        })
    }
}

/// Uncatchable VM trap codes (VM-SPEC.md §5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrapCode {
    LimitExceeded,
    NumOverflow,
    DivByZero,
    FloatNonFinite,
    ShiftOutOfRange,
    IndexOutOfBounds,
    ReplayDivergence,
    UnhandledError,
    InternalInvariant,
}

impl TrapCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrapCode::LimitExceeded => "LIMIT_EXCEEDED",
            TrapCode::NumOverflow => "NUM_OVERFLOW",
            TrapCode::DivByZero => "DIV_BY_ZERO",
            TrapCode::FloatNonFinite => "FLOAT_NON_FINITE",
            TrapCode::ShiftOutOfRange => "SHIFT_OUT_OF_RANGE",
            TrapCode::IndexOutOfBounds => "INDEX_OUT_OF_BOUNDS",
            TrapCode::ReplayDivergence => "REPLAY_DIVERGENCE",
            TrapCode::UnhandledError => "UNHANDLED_ERROR",
            TrapCode::InternalInvariant => "INTERNAL_INVARIANT",
        }
    }
}

#[derive(Debug, Error)]
pub enum VmFault {
    #[error("Recoverable SPL error {0:?}")]
    Recoverable(SplErrorValue),
    #[error("VM trap {code:?}: {message}")]
    Trap { code: TrapCode, message: String },
}

impl VmFault {
    pub fn trap(code: TrapCode, msg: impl Into<String>) -> Self {
        Self::Trap {
            code,
            message: msg.into(),
        }
    }

    pub fn recoverable(
        code: impl Into<String>,
        msg: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self::Recoverable(SplErrorValue::new(code, msg, retryable))
    }
}

/// Normalize finite f64 (`-0.0` -> `+0.0`), trapping on NaN / ±Infinity.
pub fn normalize_float(v: f64) -> Result<f64, VmFault> {
    if !v.is_finite() {
        return Err(VmFault::trap(
            TrapCode::FloatNonFinite,
            format!("Non-finite float value: {v}"),
        ));
    }
    if v == 0.0 {
        Ok(0.0_f64)
    } else {
        Ok(v)
    }
}

/// Checked `float as int` (truncate toward zero, exact 64-bit signed bounds).
pub fn cast_float_to_int(v: f64) -> Result<i64, VmFault> {
    let f = normalize_float(v)?;
    let t = f.trunc();
    // Exact representable bounds in IEEE-754 f64:
    // i64::MIN = -9223372036854775808.0 (-2^63, exact in f64)
    // 2^63 = 9223372036854775808.0 (exact in f64, strictly greater than i64::MAX)
    if t < -9223372036854775808.0 || t >= 9223372036854775808.0 {
        return Err(VmFault::trap(
            TrapCode::NumOverflow,
            format!("Float {v} out of signed 64-bit integer range"),
        ));
    }
    Ok(t as i64)
}

/// ECMAScript shortest round-trip float formatter (canonical `-0.0 -> "0"`).
pub fn format_float_canonical(v: f64) -> Result<String, String> {
    if !v.is_finite() {
        return Err(format!("Cannot serialize non-finite float: {v}"));
    }
    let clean = if v == 0.0 { 0.0_f64 } else { v };
    let mut buf = ryu_js::Buffer::new();
    Ok(buf.format_finite(clean).to_string())
}

/// Minimal RFC 8259 JSON string escaping.
pub fn escape_json_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) <= 0x1F => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn canonical_json_stringify(val: &JsonValue) -> Result<String, String> {
    let mut out = String::new();
    write_canonical_json(val, &mut out)?;
    Ok(out)
}

fn write_canonical_json(val: &JsonValue, out: &mut String) -> Result<(), String> {
    match val {
        JsonValue::Null => out.push_str("null"),
        JsonValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonValue::Int(i) => out.push_str(&i.to_string()),
        JsonValue::Float(f) => out.push_str(&format_float_canonical(*f)?),
        JsonValue::String(s) => out.push_str(&escape_json_string(s)),
        JsonValue::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(']');
        }
        JsonValue::Object(map) => {
            out.push('{');
            for (idx, (k, v)) in map.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&escape_json_string(k));
                out.push(':');
                write_canonical_json(v, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

pub fn spl_value_to_json(val: &SplValue) -> JsonValue {
    match val {
        SplValue::Null => JsonValue::Null,
        SplValue::Bool(b) => JsonValue::Bool(*b),
        SplValue::Int(i) => JsonValue::Int(*i),
        SplValue::Float(f) => JsonValue::Float(if *f == 0.0 { 0.0 } else { *f }),
        SplValue::String(s) => JsonValue::String(s.to_string()),
        SplValue::List(items) => JsonValue::Array(items.iter().map(spl_value_to_json).collect()),
        SplValue::Map(m) | SplValue::Record(m) => {
            let mut obj = BTreeMap::new();
            for (k, v) in m.iter() {
                obj.insert(k.clone(), spl_value_to_json(v));
            }
            JsonValue::Object(obj)
        }
        SplValue::Json(j) => (**j).clone(),
    }
}

pub fn canonical_spl_stringify(val: &SplValue) -> Result<String, String> {
    canonical_json_stringify(&spl_value_to_json(val))
}

/// Convert `serde_json::Value` to canonical `JsonValue`.
pub fn serde_to_json_value(v: &serde_json::Value) -> Result<JsonValue, String> {
    match v {
        serde_json::Value::Null => Ok(JsonValue::Null),
        serde_json::Value::Bool(b) => Ok(JsonValue::Bool(*b)),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(JsonValue::Int(i))
            } else if let Some(u) = n.as_u64() {
                if u <= i64::MAX as u64 {
                    Ok(JsonValue::Int(u as i64))
                } else {
                    let f = u as f64;
                    if !f.is_finite() {
                        return Err(format!("Non-finite JSON number: {n}"));
                    }
                    Ok(JsonValue::Float(f))
                }
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(format!("Non-finite JSON number: {n}"));
                }
                Ok(JsonValue::Float(if f == 0.0 { 0.0 } else { f }))
            } else {
                Err(format!("Unsupported JSON number: {n}"))
            }
        }
        serde_json::Value::String(s) => Ok(JsonValue::String(s.clone())),
        serde_json::Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(serde_to_json_value(item)?);
            }
            Ok(JsonValue::Array(out))
        }
        serde_json::Value::Object(map) => {
            let mut out = BTreeMap::new();
            for (k, val) in map {
                out.insert(k.clone(), serde_to_json_value(val)?);
            }
            Ok(JsonValue::Object(out))
        }
    }
}

pub fn json_value_to_serde(v: &JsonValue) -> Result<serde_json::Value, String> {
    match v {
        JsonValue::Null => Ok(serde_json::Value::Null),
        JsonValue::Bool(b) => Ok(serde_json::Value::Bool(*b)),
        JsonValue::Int(i) => Ok(serde_json::Value::Number((*i).into())),
        JsonValue::Float(f) => {
            let clean = if *f == 0.0 { 0.0 } else { *f };
            serde_json::Number::from_f64(clean)
                .map(serde_json::Value::Number)
                .ok_or_else(|| format!("Non-finite float: {f}"))
        }
        JsonValue::String(s) => Ok(serde_json::Value::String(s.clone())),
        JsonValue::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(json_value_to_serde(item)?);
            }
            Ok(serde_json::Value::Array(out))
        }
        JsonValue::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, val) in map {
                out.insert(k.clone(), json_value_to_serde(val)?);
            }
            Ok(serde_json::Value::Object(out))
        }
    }
}

/// Strict canonical JSON parser preserving `i64` vs `f64` distinctions.
pub fn canonical_json_parse(text: &str) -> Result<JsonValue, String> {
    let raw: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("Invalid JSON: {e}"))?;
    serde_to_json_value(&raw)
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Template interpolation formatter (`FMT_VAL`).
pub fn format_value_for_template(val: &SplValue) -> Result<String, VmFault> {
    match val {
        SplValue::String(s) => Ok(s.to_string()),
        SplValue::Int(i) => Ok(i.to_string()),
        SplValue::Bool(b) => Ok(if *b { "true" } else { "false" }.to_string()),
        SplValue::Float(f) => format_float_canonical(*f)
            .map_err(|m| VmFault::trap(TrapCode::FloatNonFinite, m)),
        _ => Err(VmFault::trap(
            TrapCode::InternalInvariant,
            format!("FMT_VAL called on non-formattable value: {:?}", val),
        )),
    }
}

/// Deterministic logical memory size in bytes (VM-SPEC.md §5.2).
pub fn logical_size_bytes(val: &SplValue) -> usize {
    match val {
        SplValue::Null | SplValue::Bool(_) | SplValue::Int(_) | SplValue::Float(_) => 8,
        SplValue::String(s) => 16 + s.len(),
        SplValue::List(items) => {
            let sum: usize = items.iter().map(logical_size_bytes).sum();
            24 + sum
        }
        SplValue::Map(m) | SplValue::Record(m) => {
            let sum: usize = m
                .iter()
                .map(|(k, v)| (16 + k.len()) + logical_size_bytes(v))
                .sum();
            24 + sum
        }
        SplValue::Json(j) => json_logical_size_bytes(j),
    }
}

pub fn json_logical_size_bytes(val: &JsonValue) -> usize {
    match val {
        JsonValue::Null | JsonValue::Bool(_) | JsonValue::Int(_) | JsonValue::Float(_) => 8,
        JsonValue::String(s) => 16 + s.len(),
        JsonValue::Array(items) => {
            let sum: usize = items.iter().map(json_logical_size_bytes).sum();
            24 + sum
        }
        JsonValue::Object(m) => {
            let sum: usize = m
                .iter()
                .map(|(k, v)| (16 + k.len()) + json_logical_size_bytes(v))
                .sum();
            24 + sum
        }
    }
}

/// Deep structural equality (handles Map/Record/Json equivalence and -0.0 == 0.0).
pub fn deep_equal_spl(a: &SplValue, b: &SplValue) -> bool {
    match (a, b) {
        (SplValue::Null, SplValue::Null) => true,
        (SplValue::Bool(x), SplValue::Bool(y)) => x == y,
        (SplValue::Int(x), SplValue::Int(y)) => x == y,
        (SplValue::Float(x), SplValue::Float(y)) => x == y,
        (SplValue::String(x), SplValue::String(y)) => x == y,
        (SplValue::List(x), SplValue::List(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(u, v)| deep_equal_spl(u, v))
        }
        (SplValue::Map(x), SplValue::Map(y)) | (SplValue::Record(x), SplValue::Record(y)) => {
            x.len() == y.len()
                && x.iter()
                    .zip(y.iter())
                    .all(|((kx, vx), (ky, vy))| kx == ky && deep_equal_spl(vx, vy))
        }
        (SplValue::Json(x), SplValue::Json(y)) => deep_equal_json(x, y),
        _ => false,
    }
}

pub fn deep_equal_json(a: &JsonValue, b: &JsonValue) -> bool {
    match (a, b) {
        (JsonValue::Null, JsonValue::Null) => true,
        (JsonValue::Bool(x), JsonValue::Bool(y)) => x == y,
        (JsonValue::Int(x), JsonValue::Int(y)) => x == y,
        (JsonValue::Float(x), JsonValue::Float(y)) => x == y,
        (JsonValue::Int(x), JsonValue::Float(y)) | (JsonValue::Float(y), JsonValue::Int(x)) => {
            (*x as f64) == *y && ((*y) as i64) == *x
        }
        (JsonValue::String(x), JsonValue::String(y)) => x == y,
        (JsonValue::Array(x), JsonValue::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(u, v)| deep_equal_json(u, v))
        }
        (JsonValue::Object(x), JsonValue::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .zip(y.iter())
                    .all(|((kx, vx), (ky, vy))| kx == ky && deep_equal_json(vx, vy))
        }
        _ => false,
    }
}

/// Structural element count for deterministic step accounting (`1` step per 64 units).
pub fn structural_work_units(val: &SplValue) -> usize {
    match val {
        SplValue::Null | SplValue::Bool(_) | SplValue::Int(_) | SplValue::Float(_) => 1,
        SplValue::String(s) => s.chars().count().max(1),
        SplValue::List(items) => 1 + items.iter().map(structural_work_units).sum::<usize>(),
        SplValue::Map(m) | SplValue::Record(m) => {
            1 + m
                .iter()
                .map(|(k, v)| k.chars().count() + structural_work_units(v))
                .sum::<usize>()
        }
        SplValue::Json(j) => json_work_units(j),
    }
}

fn json_work_units(val: &JsonValue) -> usize {
    match val {
        JsonValue::Null | JsonValue::Bool(_) | JsonValue::Int(_) | JsonValue::Float(_) => 1,
        JsonValue::String(s) => s.chars().count().max(1),
        JsonValue::Array(items) => 1 + items.iter().map(json_work_units).sum::<usize>(),
        JsonValue::Object(m) => {
            1 + m
                .iter()
                .map(|(k, v)| k.chars().count() + json_work_units(v))
                .sum::<usize>()
        }
    }
}

/// Unicode scalar value indexing (`s[i]`).
pub fn code_point_at(s: &str, idx: i64) -> Result<String, VmFault> {
    if idx < 0 {
        return Err(VmFault::trap(
            TrapCode::IndexOutOfBounds,
            format!("String index {idx} out of bounds"),
        ));
    }
    match s.chars().nth(idx as usize) {
        Some(ch) => Ok(ch.to_string()),
        None => Err(VmFault::trap(
            TrapCode::IndexOutOfBounds,
            format!("String index {idx} out of bounds"),
        )),
    }
}

/// Unicode scalar value slicing (`str.slice(s, start, end)`).
pub fn code_point_slice(s: &str, start: i64, end: i64) -> Result<String, VmFault> {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len() as i64;
    if start < 0 || end < start || end > len {
        return Err(VmFault::trap(
            TrapCode::IndexOutOfBounds,
            format!("String slice [{start}, {end}) out of bounds for length {len}"),
        ));
    }
    Ok(chars[start as usize..end as usize].iter().collect())
}
