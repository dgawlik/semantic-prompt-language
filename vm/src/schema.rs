use crate::types::SplType;
use crate::value::{JsonValue, SplValue, normalize_float};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Validate and coerce a `JsonValue` into a strongly-typed `SplValue` matching `SplType`.
pub fn validate_json_against_type(
    val: &JsonValue,
    ty: &SplType,
    path: &str,
) -> Result<SplValue, String> {
    match ty {
        SplType::Null | SplType::Void => match val {
            JsonValue::Null => Ok(SplValue::Null),
            _ => Err(format!("{path}: expected null")),
        },
        SplType::Bool => match val {
            JsonValue::Bool(b) => Ok(SplValue::Bool(*b)),
            _ => Err(format!("{path}: expected boolean")),
        },
        SplType::Int => match val {
            JsonValue::Int(i) => Ok(SplValue::Int(*i)),
            JsonValue::Float(f) if f.is_finite() && f.fract() == 0.0 => {
                if *f < -9223372036854775808.0 || *f >= 9223372036854775808.0 {
                    Err(format!("{path}: integer out of signed 64-bit range"))
                } else {
                    Ok(SplValue::Int(*f as i64))
                }
            }
            _ => Err(format!("{path}: expected 64-bit integer")),
        },
        SplType::Float => match val {
            JsonValue::Float(f) => {
                let clean = normalize_float(*f).map_err(|_| format!("{path}: non-finite float"))?;
                Ok(SplValue::Float(clean))
            }
            JsonValue::Int(i) => Ok(SplValue::Float(*i as f64)),
            _ => Err(format!("{path}: expected finite float")),
        },
        SplType::String => match val {
            JsonValue::String(s) => Ok(SplValue::String(Arc::from(s.as_str()))),
            _ => Err(format!("{path}: expected string")),
        },
        SplType::StrUnion(lits) => match val {
            JsonValue::String(s) if lits.contains(s) => Ok(SplValue::String(Arc::from(s.as_str()))),
            JsonValue::String(s) => Err(format!(
                "{path}: string '{s}' not in allowed union {:?}",
                lits
            )),
            _ => Err(format!("{path}: expected string in union {:?}", lits)),
        },
        SplType::Json => Ok(SplValue::Json(Arc::new(val.clone()))),
        SplType::Nullable(inner) => match val {
            JsonValue::Null => Ok(SplValue::Null),
            other => validate_json_against_type(other, inner, path),
        },
        SplType::List(elem_ty) => match val {
            JsonValue::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for (i, item) in items.iter().enumerate() {
                    out.push(validate_json_against_type(
                        item,
                        elem_ty,
                        &format!("{path}[{i}]"),
                    )?);
                }
                Ok(SplValue::List(Arc::new(out)))
            }
            _ => Err(format!("{path}: expected array")),
        },
        SplType::Map(val_ty) => match val {
            JsonValue::Object(obj) => {
                let mut out = BTreeMap::new();
                for (k, v) in obj {
                    out.insert(
                        k.clone(),
                        validate_json_against_type(v, val_ty, &format!("{path}.{k}"))?,
                    );
                }
                Ok(SplValue::Map(Arc::new(out)))
            }
            _ => Err(format!("{path}: expected object (map)")),
        },
        SplType::Record(fields) => match val {
            JsonValue::Object(obj) => {
                for k in obj.keys() {
                    if !fields.contains_key(k) {
                        return Err(format!("{path}: unexpected extra field '{k}'"));
                    }
                }
                let mut out = BTreeMap::new();
                for (k, ft) in fields {
                    match obj.get(k) {
                        Some(v) => {
                            out.insert(
                                k.clone(),
                                validate_json_against_type(v, ft, &format!("{path}.{k}"))?,
                            );
                        }
                        None => {
                            if matches!(ft, SplType::Nullable(_)) {
                                out.insert(k.clone(), SplValue::Null);
                            } else {
                                return Err(format!("{path}: missing required field '{k}'"));
                            }
                        }
                    }
                }
                Ok(SplValue::Record(Arc::new(out)))
            }
            _ => Err(format!("{path}: expected object (record)")),
        },
        SplType::Error => validate_json_against_type(val, &SplType::error_record_type(), path),
    }
}

/// Validate a `JsonValue` against a canonical JSON Schema (`SCHEMAS` pool / catalog schema).
pub fn validate_json_against_schema(
    val: &JsonValue,
    schema: &JsonValue,
    path: &str,
) -> Result<(), String> {
    let JsonValue::Object(s) = schema else {
        return Ok(());
    };
    if s.is_empty() {
        return Ok(());
    }

    if let Some(JsonValue::Array(branches)) = s.get("anyOf") {
        let mut last_err = String::from("no anyOf branch matched");
        for b in branches {
            match validate_json_against_schema(val, b, path) {
                Ok(()) => return Ok(()),
                Err(e) => last_err = e,
            }
        }
        return Err(format!("{path}: {last_err}"));
    }

    if let Some(JsonValue::Array(enum_vals)) = s.get("enum") {
        if !enum_vals.iter().any(|ev| ev == val) {
            return Err(format!("{path}: value not in schema enum"));
        }
    }

    if let Some(JsonValue::String(ty)) = s.get("type") {
        match ty.as_str() {
            "null" => {
                if !matches!(val, JsonValue::Null) {
                    return Err(format!("{path}: expected null"));
                }
            }
            "boolean" => {
                if !matches!(val, JsonValue::Bool(_)) {
                    return Err(format!("{path}: expected boolean"));
                }
            }
            "integer" => match val {
                JsonValue::Int(_) => {}
                JsonValue::Float(f)
                    if f.is_finite()
                        && f.fract() == 0.0
                        && *f >= -9223372036854775808.0
                        && *f < 9223372036854775808.0 => {}
                _ => return Err(format!("{path}: expected signed 64-bit integer")),
            },
            "number" => match val {
                JsonValue::Int(_) => {}
                JsonValue::Float(f) if f.is_finite() => {}
                _ => return Err(format!("{path}: expected finite number")),
            },
            "string" => {
                if !matches!(val, JsonValue::String(_)) {
                    return Err(format!("{path}: expected string"));
                }
            }
            "array" => {
                let JsonValue::Array(items) = val else {
                    return Err(format!("{path}: expected array"));
                };
                if let Some(item_schema) = s.get("items") {
                    for (i, item) in items.iter().enumerate() {
                        validate_json_against_schema(item, item_schema, &format!("{path}[{i}]"))?;
                    }
                }
            }
            "object" => {
                let JsonValue::Object(obj) = val else {
                    return Err(format!("{path}: expected object"));
                };
                let props = match s.get("properties") {
                    Some(JsonValue::Object(p)) => Some(p),
                    _ => None,
                };
                if let Some(JsonValue::Array(req)) = s.get("required") {
                    for r in req {
                        if let JsonValue::String(rk) = r {
                            if !obj.contains_key(rk) {
                                return Err(format!("{path}: missing required property '{rk}'"));
                            }
                        }
                    }
                }
                let add_props = s.get("additionalProperties");
                for (k, v) in obj {
                    if let Some(p) = props.and_then(|pm| pm.get(k)) {
                        validate_json_against_schema(v, p, &format!("{path}.{k}"))?;
                    } else {
                        match add_props {
                            Some(JsonValue::Bool(false)) => {
                                return Err(format!(
                                    "{path}: additional property '{k}' is forbidden"
                                ));
                            }
                            Some(ap_schema @ JsonValue::Object(_)) => {
                                validate_json_against_schema(
                                    v,
                                    ap_schema,
                                    &format!("{path}.{k}"),
                                )?;
                            }
                            _ => {}
                        }
                    }
                }
            }
            other => return Err(format!("{path}: unsupported JSON Schema type '{other}'")),
        }
    }
    Ok(())
}

/// Validate a `JsonValue` against BOTH a JSON Schema and a static `SplType`, returning typed `SplValue`.
pub fn validate_and_coerce(
    val: &JsonValue,
    schema: Option<&JsonValue>,
    ty: &SplType,
    path: &str,
) -> Result<SplValue, String> {
    if let Some(s) = schema {
        validate_json_against_schema(val, s, path)?;
    }
    validate_json_against_type(val, ty, path)
}

/// Convert a JSON Schema (e.g., from catalog) into its corresponding SPL static type.
pub fn json_schema_to_spl_type(schema: &JsonValue) -> SplType {
    let JsonValue::Object(s) = schema else {
        return SplType::Json;
    };
    if s.is_empty() {
        return SplType::Json;
    }
    if let Some(JsonValue::Array(branches)) = s.get("anyOf") {
        let has_null = branches.iter().any(|b| {
            matches!(b, JsonValue::Object(m) if matches!(m.get("type"), Some(JsonValue::String(t)) if t == "null"))
        });
        let non_null: Vec<&JsonValue> = branches
            .iter()
            .filter(|b| {
                !matches!(b, JsonValue::Object(m) if matches!(m.get("type"), Some(JsonValue::String(t)) if t == "null"))
            })
            .collect();
        if has_null && non_null.len() == 1 {
            return SplType::nullable(json_schema_to_spl_type(non_null[0]));
        }
        return SplType::Json;
    }
    if let Some(JsonValue::Array(en)) = s.get("enum") {
        let lits: Vec<String> = en
            .iter()
            .filter_map(|v| match v {
                JsonValue::String(st) => Some(st.clone()),
                _ => None,
            })
            .collect();
        if lits.len() == en.len() && lits.len() >= 2 {
            return SplType::str_union(lits);
        }
        if lits.len() == 1 && en.len() == 1 {
            return SplType::String;
        }
        return SplType::Json;
    }
    match s.get("type") {
        Some(JsonValue::String(t)) => match t.as_str() {
            "null" => SplType::Null,
            "boolean" => SplType::Bool,
            "integer" => SplType::Int,
            "number" => SplType::Float,
            "string" => SplType::String,
            "array" => {
                let item_ty = s
                    .get("items")
                    .map(json_schema_to_spl_type)
                    .unwrap_or(SplType::Json);
                SplType::List(Box::new(item_ty))
            }
            "object" => {
                if let Some(JsonValue::Object(props)) = s.get("properties") {
                    let req: Vec<String> = match s.get("required") {
                        Some(JsonValue::Array(arr)) => arr
                            .iter()
                            .filter_map(|v| match v {
                                JsonValue::String(st) => Some(st.clone()),
                                _ => None,
                            })
                            .collect(),
                        _ => Vec::new(),
                    };
                    let mut fields = BTreeMap::new();
                    for (k, v) in props {
                        let ft = json_schema_to_spl_type(v);
                        let ft = if req.contains(k) {
                            ft
                        } else {
                            SplType::nullable(ft)
                        };
                        fields.insert(k.clone(), ft);
                    }
                    SplType::Record(fields)
                } else if let Some(ap @ JsonValue::Object(_)) = s.get("additionalProperties") {
                    SplType::Map(Box::new(json_schema_to_spl_type(ap)))
                } else {
                    SplType::Json
                }
            }
            _ => SplType::Json,
        },
        _ => SplType::Json,
    }
}
