use crate::types::{parse_canonical_type, SplType};
use crate::value::{
    canonical_json_parse, canonical_json_stringify, escape_json_string, format_float_canonical,
    sha256_hex, JsonValue,
};

#[derive(Debug, Clone, PartialEq)]
pub enum ConstEntry {
    Int(i64),
    Float(f64),
    String(String),
    Json(JsonValue),
}

#[derive(Debug, Clone, PartialEq)]
pub struct BytecodeInputDecl {
    pub name: String,
    pub type_idx: usize,
    pub default_ref: String, // "NONE", "c<idx>", or "fn:<name>"
}

#[derive(Debug, Clone, PartialEq)]
pub struct BytecodeStateDecl {
    pub name: String,
    pub type_idx: usize,
    pub init_ref: String, // "c<idx>" or "fn:<name>"
}

#[derive(Debug, Clone, PartialEq)]
pub struct Instruction {
    pub op: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BytecodeFunction {
    pub name: String,
    pub param_type_idxs: Vec<usize>,
    pub ret_type_idx: usize,
    pub local_type_idxs: Vec<usize>,
    pub code: Vec<Instruction>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BytecodeProgram {
    pub catalog_sha256: String,
    pub capabilities: Vec<String>,
    pub inputs: Vec<BytecodeInputDecl>,
    pub states: Vec<BytecodeStateDecl>,
    pub consts: Vec<ConstEntry>,
    pub types: Vec<SplType>,
    pub schemas: Vec<JsonValue>,
    pub functions: Vec<BytecodeFunction>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    pub code: &'static str,
    pub message: String,
}

impl ParseError {
    pub fn unsupported(msg: impl Into<String>) -> Self {
        Self {
            code: "VERIFY_UNSUPPORTED_VERSION",
            message: msg.into(),
        }
    }

    pub fn syntax(msg: impl Into<String>) -> Self {
        Self {
            code: "VERIFY_SYNTAX",
            message: msg.into(),
        }
    }
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ParseError {}

/// Strict parser for canonical UTF-8 `SPLB 6` textual bytecode.
pub fn parse_bytecode(text: &str) -> Result<BytecodeProgram, ParseError> {
    if text.starts_with('\u{FEFF}') {
        return Err(ParseError::syntax("UTF-8 BOM is forbidden in SPLB 6 bytecode"));
    }
    if text.contains('\r') {
        return Err(ParseError::syntax("CR/CRLF line endings are forbidden in SPLB 6 bytecode; LF required"));
    }
    if !text.ends_with('\n') {
        return Err(ParseError::syntax("SPLB 6 bytecode must end with a single LF newline"));
    }

    let lines: Vec<&str> = text[..text.len() - 1].split('\n').collect();
    for (idx, line) in lines.iter().enumerate() {
        if line.ends_with(' ') || line.ends_with('\t') {
            return Err(ParseError::syntax(format!(
                "Trailing whitespace on line {}",
                idx + 1
            )));
        }
    }

    let mut i = 0usize;
    let expect_line = |idx: &mut usize| -> Result<&str, ParseError> {
        if *idx >= lines.len() {
            return Err(ParseError::syntax("Unexpected end of SPLB 6 bytecode"));
        }
        let line = lines[*idx];
        *idx += 1;
        Ok(line)
    };

    let header = expect_line(&mut i)?;
    if header != "SPLB 6" {
        if header.starts_with("SPLB ") {
            return Err(ParseError::unsupported(format!(
                "Unsupported bytecode header '{header}'; spl-vm requires 'SPLB 6'"
            )));
        }
        return Err(ParseError::syntax(format!(
            "Invalid bytecode header '{header}'; expected 'SPLB 6'"
        )));
    }

    let cat_line = expect_line(&mut i)?;
    let catalog_sha256 = cat_line
        .strip_prefix("CATALOG ")
        .ok_or_else(|| ParseError::syntax("Expected CATALOG header"))?
        .to_string();
    if catalog_sha256.len() != 64 || !catalog_sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(ParseError::syntax(format!(
            "Invalid CATALOG sha256 digest: '{catalog_sha256}'"
        )));
    }

    let caps_line = expect_line(&mut i)?;
    let caps_raw = caps_line
        .strip_prefix("CAPS ")
        .ok_or_else(|| ParseError::syntax("Expected CAPS header"))?;
    let caps_json = canonical_json_parse(caps_raw)
        .map_err(|e| ParseError::syntax(format!("Invalid CAPS JSON: {e}")))?;
    let capabilities = match caps_json {
        JsonValue::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                match item {
                    JsonValue::String(s) => out.push(s),
                    _ => return Err(ParseError::syntax("CAPS entries must be strings")),
                }
            }
            out
        }
        _ => return Err(ParseError::syntax("CAPS must be a JSON array of strings")),
    };

    if expect_line(&mut i)? != "INPUTS" {
        return Err(ParseError::syntax("Expected INPUTS section"));
    }
    let mut inputs = Vec::new();
    while i < lines.len() && lines[i].starts_with("  ") {
        let parts: Vec<&str> = lines[i][2..].split(' ').collect();
        i += 1;
        if parts.len() != 3 {
            return Err(ParseError::syntax(format!(
                "Invalid INPUTS entry on line {i}"
            )));
        }
        let type_idx = parse_indexed_ref(parts[1], 't')?;
        inputs.push(BytecodeInputDecl {
            name: parts[0].to_string(),
            type_idx,
            default_ref: parts[2].to_string(),
        });
    }

    if expect_line(&mut i)? != "STATE" {
        return Err(ParseError::syntax("Expected STATE section"));
    }
    let mut states = Vec::new();
    while i < lines.len() && lines[i].starts_with("  ") {
        let parts: Vec<&str> = lines[i][2..].split(' ').collect();
        i += 1;
        if parts.len() != 3 {
            return Err(ParseError::syntax(format!(
                "Invalid STATE entry on line {i}"
            )));
        }
        let type_idx = parse_indexed_ref(parts[1], 't')?;
        states.push(BytecodeStateDecl {
            name: parts[0].to_string(),
            type_idx,
            init_ref: parts[2].to_string(),
        });
    }

    if expect_line(&mut i)? != "CONSTS" {
        return Err(ParseError::syntax("Expected CONSTS section"));
    }
    let mut consts = Vec::new();
    while i < lines.len() && lines[i].starts_with("  ") {
        let body = &lines[i][2..];
        i += 1;
        let (id_part, rest) = body
            .split_once(' ')
            .ok_or_else(|| ParseError::syntax(format!("Invalid CONSTS line {i}: '{body}'")))?;
        let idx = parse_indexed_ref(id_part, 'c')?;
        if idx != consts.len() {
            return Err(ParseError::syntax(format!(
                "Non-contiguous CONSTS index c{idx}, expected c{}",
                consts.len()
            )));
        }
        let (kind, payload) = rest
            .split_once(' ')
            .ok_or_else(|| ParseError::syntax(format!("Invalid CONSTS entry on line {i}")))?;
        match kind {
            "I" => {
                let v = payload.parse::<i64>().map_err(|_| {
                    ParseError::syntax(format!("Invalid i64 constant '{payload}'"))
                })?;
                consts.push(ConstEntry::Int(v));
            }
            "F" => {
                let v = payload.parse::<f64>().map_err(|_| {
                    ParseError::syntax(format!("Invalid f64 constant '{payload}'"))
                })?;
                if !v.is_finite() {
                    return Err(ParseError::syntax(format!(
                        "Non-finite float constant '{payload}'"
                    )));
                }
                consts.push(ConstEntry::Float(if v == 0.0 { 0.0 } else { v }));
            }
            "S" => {
                let j = canonical_json_parse(payload).map_err(|e| {
                    ParseError::syntax(format!("Invalid string constant on line {i}: {e}"))
                })?;
                let JsonValue::String(s) = j else {
                    return Err(ParseError::syntax(format!(
                        "Expected JSON string for S constant on line {i}"
                    )));
                };
                consts.push(ConstEntry::String(s));
            }
            "J" => {
                let j = canonical_json_parse(payload).map_err(|e| {
                    ParseError::syntax(format!("Invalid JSON constant on line {i}: {e}"))
                })?;
                consts.push(ConstEntry::Json(j));
            }
            _ => {
                return Err(ParseError::syntax(format!(
                    "Unknown CONSTS kind '{kind}' on line {i}"
                )));
            }
        }
    }

    if expect_line(&mut i)? != "TYPES" {
        return Err(ParseError::syntax("Expected TYPES section"));
    }
    let mut types = Vec::new();
    while i < lines.len() && lines[i].starts_with("  ") {
        let body = &lines[i][2..];
        i += 1;
        let (id_part, ty_str) = body
            .split_once(' ')
            .ok_or_else(|| ParseError::syntax(format!("Invalid TYPES entry on line {i}")))?;
        let idx = parse_indexed_ref(id_part, 't')?;
        if idx != types.len() {
            return Err(ParseError::syntax(format!(
                "Non-contiguous TYPES index t{idx}, expected t{}",
                types.len()
            )));
        }
        let ty = parse_canonical_type(ty_str).map_err(|e| {
            ParseError::syntax(format!("Invalid type in TYPES t{idx}: {e}"))
        })?;
        types.push(ty);
    }

    if expect_line(&mut i)? != "SCHEMAS" {
        return Err(ParseError::syntax("Expected SCHEMAS section"));
    }
    let mut schemas = Vec::new();
    while i < lines.len() && lines[i].starts_with("  ") {
        let body = &lines[i][2..];
        i += 1;
        let (id_part, schema_str) = body
            .split_once(' ')
            .ok_or_else(|| ParseError::syntax(format!("Invalid SCHEMAS entry on line {i}")))?;
        let idx = parse_indexed_ref(id_part, 's')?;
        if idx != schemas.len() {
            return Err(ParseError::syntax(format!(
                "Non-contiguous SCHEMAS index s{idx}, expected s{}",
                schemas.len()
            )));
        }
        let schema = canonical_json_parse(schema_str).map_err(|e| {
            ParseError::syntax(format!("Invalid JSON schema s{idx}: {e}"))
        })?;
        schemas.push(schema);
    }

    let mut functions = Vec::new();
    while i < lines.len() {
        let header = expect_line(&mut i)?;
        let (name, param_type_idxs, ret_type_idx, local_type_idxs) = parse_fn_header(header)?;
        let mut code = Vec::new();
        while i < lines.len() && lines[i] != "END" {
            let line = lines[i];
            i += 1;
            let body = line.strip_prefix("  ").ok_or_else(|| {
                ParseError::syntax(format!("Expected indented instruction on line {i}"))
            })?;
            let (pc_str, rest) = body.split_once(": ").ok_or_else(|| {
                ParseError::syntax(format!("Invalid instruction syntax on line {i}: '{body}'"))
            })?;
            let pc = pc_str.parse::<usize>().map_err(|_| {
                ParseError::syntax(format!("Invalid PC '{pc_str}' on line {i}"))
            })?;
            if pc != code.len() {
                return Err(ParseError::syntax(format!(
                    "Non-contiguous PC {pc}, expected {} in FN {name}",
                    code.len()
                )));
            }
            let mut parts = rest.split(' ');
            let op = parts
                .next()
                .ok_or_else(|| ParseError::syntax(format!("Missing opcode on line {i}")))?
                .to_string();
            let args: Vec<String> = parts.map(|s| s.to_string()).collect();
            code.push(Instruction { op, args });
        }
        if expect_line(&mut i)? != "END" {
            return Err(ParseError::syntax(format!("Expected END for FN {name}")));
        }
        functions.push(BytecodeFunction {
            name,
            param_type_idxs,
            ret_type_idx,
            local_type_idxs,
            code,
        });
    }

    Ok(BytecodeProgram {
        catalog_sha256,
        capabilities,
        inputs,
        states,
        consts,
        types,
        schemas,
        functions,
    })
}

fn parse_fn_header(
    header: &str,
) -> Result<(String, Vec<usize>, usize, Vec<usize>), ParseError> {
    let rest = header
        .strip_prefix("FN ")
        .ok_or_else(|| ParseError::syntax(format!("Invalid FN header: '{header}'")))?;
    let (name, rest) = rest
        .split_once(" (")
        .ok_or_else(|| ParseError::syntax(format!("Invalid FN header: '{header}'")))?;
    if name.is_empty() {
        return Err(ParseError::syntax("Empty function name"));
    }
    let (params_str, rest) = rest
        .split_once(") -> ")
        .ok_or_else(|| ParseError::syntax(format!("Invalid FN header: '{header}'")))?;
    let (ret_str, locals_part) = rest
        .split_once(" locals=[")
        .ok_or_else(|| ParseError::syntax(format!("Invalid FN header: '{header}'")))?;
    let locals_str = locals_part
        .strip_suffix(']')
        .ok_or_else(|| ParseError::syntax(format!("Invalid FN header locals: '{header}'")))?;

    let param_type_idxs = if params_str.is_empty() {
        Vec::new()
    } else {
        params_str
            .split(',')
            .map(|p| parse_indexed_ref(p, 't'))
            .collect::<Result<Vec<_>, _>>()?
    };
    let ret_type_idx = parse_indexed_ref(ret_str, 't')?;
    let local_type_idxs = if locals_str.is_empty() {
        Vec::new()
    } else {
        locals_str
            .split(',')
            .map(|l| parse_indexed_ref(l, 't'))
            .collect::<Result<Vec<_>, _>>()?
    };

    Ok((name.to_string(), param_type_idxs, ret_type_idx, local_type_idxs))
}

pub fn parse_indexed_ref(s: &str, prefix: char) -> Result<usize, ParseError> {
    let rest = s.strip_prefix(prefix).ok_or_else(|| {
        ParseError::syntax(format!("Expected '{prefix}<idx>' reference, got '{s}'"))
    })?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ParseError::syntax(format!(
            "Invalid '{prefix}<idx>' reference: '{s}'"
        )));
    }
    rest.parse::<usize>()
        .map_err(|_| ParseError::syntax(format!("Index overflow in '{s}'")))
}

fn format_pc(pc: usize) -> String {
    if pc < 10_000 {
        format!("{pc:04}")
    } else {
        pc.to_string()
    }
}

pub fn serialize_bytecode(prog: &BytecodeProgram) -> Result<String, String> {
    let mut lines = Vec::new();
    lines.push("SPLB 6".to_string());
    lines.push(format!("CATALOG {}", prog.catalog_sha256));
    let caps_json = JsonValue::Array(
        prog.capabilities
            .iter()
            .map(|s| JsonValue::String(s.clone()))
            .collect(),
    );
    lines.push(format!("CAPS {}", canonical_json_stringify(&caps_json)?));

    lines.push("INPUTS".to_string());
    for inp in &prog.inputs {
        lines.push(format!("  {} t{} {}", inp.name, inp.type_idx, inp.default_ref));
    }

    lines.push("STATE".to_string());
    for st in &prog.states {
        lines.push(format!("  {} t{} {}", st.name, st.type_idx, st.init_ref));
    }

    lines.push("CONSTS".to_string());
    for (idx, c) in prog.consts.iter().enumerate() {
        match c {
            ConstEntry::Int(v) => lines.push(format!("  c{idx} I {v}")),
            ConstEntry::Float(v) => {
                lines.push(format!("  c{idx} F {}", format_float_canonical(*v)?));
            }
            ConstEntry::String(s) => {
                lines.push(format!("  c{idx} S {}", escape_json_string(s)));
            }
            ConstEntry::Json(j) => {
                lines.push(format!("  c{idx} J {}", canonical_json_stringify(j)?));
            }
        }
    }

    lines.push("TYPES".to_string());
    for (idx, t) in prog.types.iter().enumerate() {
        lines.push(format!("  t{idx} {}", t.canonical_string()));
    }

    lines.push("SCHEMAS".to_string());
    for (idx, s) in prog.schemas.iter().enumerate() {
        lines.push(format!("  s{idx} {}", canonical_json_stringify(s)?));
    }

    for fn_def in &prog.functions {
        let params: Vec<String> = fn_def.param_type_idxs.iter().map(|i| format!("t{i}")).collect();
        let locals: Vec<String> = fn_def.local_type_idxs.iter().map(|i| format!("t{i}")).collect();
        lines.push(format!(
            "FN {} ({}) -> t{} locals=[{}]",
            fn_def.name,
            params.join(","),
            fn_def.ret_type_idx,
            locals.join(",")
        ));
        for (pc, ins) in fn_def.code.iter().enumerate() {
            if ins.args.is_empty() {
                lines.push(format!("  {}: {}", format_pc(pc), ins.op));
            } else {
                lines.push(format!("  {}: {} {}", format_pc(pc), ins.op, ins.args.join(" ")));
            }
        }
        lines.push("END".to_string());
    }

    Ok(format!("{}\n", lines.join("\n")))
}

pub fn bytecode_sha256(text: &str) -> String {
    sha256_hex(text)
}
