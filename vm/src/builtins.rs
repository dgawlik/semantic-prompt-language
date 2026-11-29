use crate::value::{
    canonical_json_parse, canonical_json_stringify, canonical_spl_stringify, code_point_slice,
    deep_equal_spl, format_float_canonical, normalize_float, structural_work_units, JsonValue,
    SplValue, TrapCode, VmFault,
};
use std::io::Write;
use std::sync::Arc;

pub fn format_log_arg(v: &SplValue) -> Result<String, VmFault> {
    match v {
        SplValue::String(s) => Ok(s.to_string()),
        SplValue::Null => Ok("null".to_string()),
        SplValue::Bool(b) => Ok(if *b { "true" } else { "false" }.to_string()),
        SplValue::Int(i) => Ok(i.to_string()),
        SplValue::Float(f) => format_float_canonical(*f)
            .map_err(|m| VmFault::trap(TrapCode::FloatNonFinite, m)),
        SplValue::Json(j) => match j.as_ref() {
            JsonValue::String(s) => Ok(s.clone()),
            JsonValue::Null => Ok("null".to_string()),
            JsonValue::Bool(b) => Ok(if *b { "true" } else { "false" }.to_string()),
            JsonValue::Int(i) => Ok(i.to_string()),
            JsonValue::Float(f) => format_float_canonical(*f)
                .map_err(|m| VmFault::trap(TrapCode::FloatNonFinite, m)),
            other => canonical_json_stringify(other)
                .map_err(|m| VmFault::trap(TrapCode::FloatNonFinite, m)),
        },
        other => canonical_spl_stringify(other)
            .map_err(|m| VmFault::trap(TrapCode::FloatNonFinite, m)),
    }
}

pub fn format_log_args(args: &[SplValue]) -> Result<String, VmFault> {
    let mut parts = Vec::with_capacity(args.len());
    for arg in args {
        parts.push(format_log_arg(arg)?);
    }
    Ok(parts.join(" "))
}

/// Result of calling a deterministic built-in: `(return_value, extra_work_units)`.
pub fn call_builtin(id: &str, args: &[SplValue]) -> Result<(SplValue, usize), VmFault> {
    match id {
        "log" => {
            if args.is_empty() {
                return Err(invariant(id, "expected at least 1 arg"));
            }
            let message = format_log_args(args)?;
            let mut stderr = std::io::stderr();
            let _ = writeln!(stderr, "[log] {message}");
            let _ = stderr.flush();
            let w = message.chars().count();
            Ok((SplValue::Null, w))
        }
        "len" => {
            expect_arity(id, args, 1)?;
            match &args[0] {
                SplValue::String(s) => {
                    let count = s.chars().count();
                    Ok((SplValue::Int(count as i64), count))
                }
                SplValue::List(xs) => Ok((SplValue::Int(xs.len() as i64), 1)),
                SplValue::Map(m) => Ok((SplValue::Int(m.len() as i64), 1)),
                _ => Err(invariant(id, "expected string, list, or map")),
            }
        }
        "str.slice" => {
            expect_arity(id, args, 3)?;
            let s = as_str(&args[0], id)?;
            let start = as_int(&args[1], id)?;
            let end = as_int(&args[2], id)?;
            let sliced = code_point_slice(s, start, end)?;
            let w = s.chars().count();
            Ok((SplValue::String(Arc::from(sliced.as_str())), w))
        }
        "str.split" => {
            expect_arity(id, args, 2)?;
            let s = as_str(&args[0], id)?;
            let sep = as_str(&args[1], id)?;
            let parts: Vec<SplValue> = if sep.is_empty() {
                s.chars()
                    .map(|c| SplValue::String(Arc::from(c.to_string().as_str())))
                    .collect()
            } else {
                s.split(sep)
                    .map(|p| SplValue::String(Arc::from(p)))
                    .collect()
            };
            let w = s.chars().count() + parts.len();
            Ok((SplValue::List(Arc::new(parts)), w))
        }
        "str.join" => {
            expect_arity(id, args, 2)?;
            let parts = as_list(&args[0], id)?;
            let sep = as_str(&args[1], id)?;
            let mut out = String::new();
            for (i, p) in parts.iter().enumerate() {
                if i > 0 {
                    out.push_str(sep);
                }
                out.push_str(as_str(p, id)?);
            }
            let w = out.chars().count() + parts.len();
            Ok((SplValue::String(Arc::from(out.as_str())), w))
        }
        "str.trim" => {
            expect_arity(id, args, 1)?;
            let s = as_str(&args[0], id)?;
            let trimmed = s.trim();
            Ok((SplValue::String(Arc::from(trimmed)), s.chars().count()))
        }
        "str.lower" => {
            expect_arity(id, args, 1)?;
            let s = as_str(&args[0], id)?;
            let lower = s.to_lowercase();
            Ok((SplValue::String(Arc::from(lower.as_str())), s.chars().count()))
        }
        "str.upper" => {
            expect_arity(id, args, 1)?;
            let s = as_str(&args[0], id)?;
            let upper = s.to_uppercase();
            Ok((SplValue::String(Arc::from(upper.as_str())), s.chars().count()))
        }
        "str.contains" => {
            expect_arity(id, args, 2)?;
            let s = as_str(&args[0], id)?;
            let sub = as_str(&args[1], id)?;
            Ok((SplValue::Bool(s.contains(sub)), s.chars().count()))
        }
        "str.starts_with" => {
            expect_arity(id, args, 2)?;
            let s = as_str(&args[0], id)?;
            let prefix = as_str(&args[1], id)?;
            Ok((SplValue::Bool(s.starts_with(prefix)), prefix.chars().count()))
        }
        "str.ends_with" => {
            expect_arity(id, args, 2)?;
            let s = as_str(&args[0], id)?;
            let suffix = as_str(&args[1], id)?;
            Ok((SplValue::Bool(s.ends_with(suffix)), suffix.chars().count()))
        }
        "str.replace" => {
            expect_arity(id, args, 3)?;
            let s = as_str(&args[0], id)?;
            let from = as_str(&args[1], id)?;
            let to = as_str(&args[2], id)?;
            let replaced = s.replace(from, to);
            let w = s.chars().count() + replaced.chars().count();
            Ok((SplValue::String(Arc::from(replaced.as_str())), w))
        }
        "list.push" => {
            expect_arity(id, args, 2)?;
            let mut xs = as_list(&args[0], id)?.clone();
            xs.push(args[1].clone());
            let w = xs.len();
            Ok((SplValue::List(Arc::new(xs)), w))
        }
        "list.slice" => {
            expect_arity(id, args, 3)?;
            let xs = as_list(&args[0], id)?;
            let start = as_int(&args[1], id)?;
            let end = as_int(&args[2], id)?;
            let len = xs.len() as i64;
            if start < 0 || end < start || end > len {
                return Err(VmFault::trap(
                    TrapCode::IndexOutOfBounds,
                    format!("list.slice [{start}, {end}) out of bounds for length {len}"),
                ));
            }
            let sliced = xs[start as usize..end as usize].to_vec();
            let w = sliced.len();
            Ok((SplValue::List(Arc::new(sliced)), w))
        }
        "list.concat" => {
            expect_arity(id, args, 2)?;
            let a = as_list(&args[0], id)?;
            let b = as_list(&args[1], id)?;
            let mut out = Vec::with_capacity(a.len() + b.len());
            out.extend(a.iter().cloned());
            out.extend(b.iter().cloned());
            let w = out.len();
            Ok((SplValue::List(Arc::new(out)), w))
        }
        "list.contains" => {
            expect_arity(id, args, 2)?;
            let xs = as_list(&args[0], id)?;
            let mut work = 0usize;
            for item in xs {
                work += structural_work_units(item);
                if deep_equal_spl(item, &args[1]) {
                    return Ok((SplValue::Bool(true), work));
                }
            }
            Ok((SplValue::Bool(false), work.max(xs.len())))
        }
        "map.has" => {
            expect_arity(id, args, 2)?;
            let m = as_map(&args[0], id)?;
            let k = as_str(&args[1], id)?;
            Ok((SplValue::Bool(m.contains_key(k)), 1))
        }
        "map.get" => {
            expect_arity(id, args, 2)?;
            let m = as_map(&args[0], id)?;
            let k = as_str(&args[1], id)?;
            Ok((m.get(k).cloned().unwrap_or(SplValue::Null), 1))
        }
        "map.set" => {
            expect_arity(id, args, 3)?;
            let mut m = as_map(&args[0], id)?.clone();
            let k = as_str(&args[1], id)?.to_string();
            m.insert(k, args[2].clone());
            let w = m.len();
            Ok((SplValue::Map(Arc::new(m)), w))
        }
        "map.delete" => {
            expect_arity(id, args, 2)?;
            let mut m = as_map(&args[0], id)?.clone();
            let k = as_str(&args[1], id)?;
            m.remove(k);
            let w = m.len();
            Ok((SplValue::Map(Arc::new(m)), w))
        }
        "map.keys" => {
            expect_arity(id, args, 1)?;
            let m = as_map(&args[0], id)?;
            let keys: Vec<SplValue> = m
                .keys()
                .map(|k| SplValue::String(Arc::from(k.as_str())))
                .collect();
            let w = keys.len();
            Ok((SplValue::List(Arc::new(keys)), w))
        }
        "map.values" => {
            expect_arity(id, args, 1)?;
            let m = as_map(&args[0], id)?;
            let vals: Vec<SplValue> = m.values().cloned().collect();
            let w = vals.len();
            Ok((SplValue::List(Arc::new(vals)), w))
        }
        "math.abs_i" => {
            expect_arity(id, args, 1)?;
            let x = as_int(&args[0], id)?;
            let r = x.checked_abs().ok_or_else(|| {
                VmFault::trap(TrapCode::NumOverflow, "Integer overflow in math.abs_i(INT64_MIN)")
            })?;
            Ok((SplValue::Int(r), 1))
        }
        "math.abs_f" => {
            expect_arity(id, args, 1)?;
            let x = as_float(&args[0], id)?;
            Ok((SplValue::Float(normalize_float(x.abs())?), 1))
        }
        "math.min_i" => {
            expect_arity(id, args, 2)?;
            let a = as_int(&args[0], id)?;
            let b = as_int(&args[1], id)?;
            Ok((SplValue::Int(a.min(b)), 1))
        }
        "math.max_i" => {
            expect_arity(id, args, 2)?;
            let a = as_int(&args[0], id)?;
            let b = as_int(&args[1], id)?;
            Ok((SplValue::Int(a.max(b)), 1))
        }
        "math.min_f" => {
            expect_arity(id, args, 2)?;
            let a = as_float(&args[0], id)?;
            let b = as_float(&args[1], id)?;
            Ok((SplValue::Float(normalize_float(a.min(b))?), 1))
        }
        "math.max_f" => {
            expect_arity(id, args, 2)?;
            let a = as_float(&args[0], id)?;
            let b = as_float(&args[1], id)?;
            Ok((SplValue::Float(normalize_float(a.max(b))?), 1))
        }
        "math.floor" => {
            expect_arity(id, args, 1)?;
            let x = as_float(&args[0], id)?;
            Ok((SplValue::Float(normalize_float(x.floor())?), 1))
        }
        "math.ceil" => {
            expect_arity(id, args, 1)?;
            let x = as_float(&args[0], id)?;
            Ok((SplValue::Float(normalize_float(x.ceil())?), 1))
        }
        "math.round" => {
            expect_arity(id, args, 1)?;
            let x = as_float(&args[0], id)?;
            // ECMAScript Math.round semantics: round half towards +Infinity
            let r = (x + 0.5).floor();
            Ok((SplValue::Float(normalize_float(r)?), 1))
        }
        "json.stringify" => {
            expect_arity(id, args, 1)?;
            let s = canonical_spl_stringify(&args[0])
                .map_err(|m| VmFault::trap(TrapCode::FloatNonFinite, m))?;
            let w = s.chars().count();
            Ok((SplValue::String(Arc::from(s.as_str())), w))
        }
        "json.parse" => {
            expect_arity(id, args, 1)?;
            let s = as_str(&args[0], id)?;
            let parsed = canonical_json_parse(s)
                .map_err(|m| VmFault::recoverable("JSON_PARSE_ERROR", m, false))?;
            let w = s.chars().count();
            Ok((SplValue::Json(Arc::new(parsed)), w))
        }
        _ => Err(VmFault::trap(
            TrapCode::InternalInvariant,
            format!("Unknown built-in '{id}'"),
        )),
    }
}

fn expect_arity(id: &str, args: &[SplValue], expected: usize) -> Result<(), VmFault> {
    if args.len() != expected {
        return Err(invariant(
            id,
            &format!("expected {expected} args, got {}", args.len()),
        ));
    }
    Ok(())
}

fn invariant(id: &str, msg: &str) -> VmFault {
    VmFault::trap(TrapCode::InternalInvariant, format!("builtin {id}: {msg}"))
}

fn as_str<'a>(v: &'a SplValue, id: &str) -> Result<&'a str, VmFault> {
    match v {
        SplValue::String(s) => Ok(s.as_ref()),
        _ => Err(invariant(id, "expected string")),
    }
}

fn as_int(v: &SplValue, id: &str) -> Result<i64, VmFault> {
    match v {
        SplValue::Int(i) => Ok(*i),
        _ => Err(invariant(id, "expected int")),
    }
}

fn as_float(v: &SplValue, id: &str) -> Result<f64, VmFault> {
    match v {
        SplValue::Float(f) => Ok(*f),
        _ => Err(invariant(id, "expected float")),
    }
}

fn as_list<'a>(v: &'a SplValue, id: &str) -> Result<&'a Vec<SplValue>, VmFault> {
    match v {
        SplValue::List(xs) => Ok(xs.as_ref()),
        _ => Err(invariant(id, "expected list")),
    }
}

fn as_map<'a>(
    v: &'a SplValue,
    id: &str,
) -> Result<&'a std::collections::BTreeMap<String, SplValue>, VmFault> {
    match v {
        SplValue::Map(m) => Ok(m.as_ref()),
        _ => Err(invariant(id, "expected map")),
    }
}
