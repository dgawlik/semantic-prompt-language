use crate::catalog::SignatureCatalog;
use crate::trace::EffectOutcome;
use crate::value::{JsonValue, SplErrorValue};
use crate::vm::EffectDispatchResult;
use cap_std::fs::Dir;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Validate a virtual SPL path strictly per VM-SPEC.md §6.3.
pub fn validate_virtual_path(rel_path: &str) -> Result<Vec<String>, SplErrorValue> {
    if rel_path.contains('\0') {
        return Err(SplErrorValue::new(
            "POLICY_DENIED",
            "Null byte forbidden in virtual path",
            false,
        ));
    }
    if rel_path.contains('\\') {
        return Err(SplErrorValue::new(
            "POLICY_DENIED",
            "Backslashes forbidden in virtual path; use '/'",
            false,
        ));
    }
    if rel_path.starts_with('/') {
        return Err(SplErrorValue::new(
            "POLICY_DENIED",
            "Absolute paths are forbidden",
            false,
        ));
    }
    if rel_path.contains(':') {
        return Err(SplErrorValue::new(
            "POLICY_DENIED",
            "Colons (drive specifiers / NTFS ADS) are forbidden in virtual path",
            false,
        ));
    }
    if rel_path.is_empty() || rel_path == "." {
        return Ok(Vec::new());
    }

    let mut segs = Vec::new();
    for seg in rel_path.split('/') {
        if seg.is_empty() {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                "Empty path segment in virtual path",
                false,
            ));
        }
        if seg == ".." {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                "Path traversal ('..') is forbidden",
                false,
            ));
        }
        if seg == "." {
            continue;
        }
        // Check Windows reserved device names (with or without extension, e.g. CON, NUL.txt)
        let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
        if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                format!("Reserved device name '{seg}' is forbidden in virtual path"),
                false,
            ));
        }
        segs.push(seg.to_string());
    }
    Ok(segs)
}

pub struct VirtualFsAdapter {
    catalog: SignatureCatalog,
    mounts: BTreeMap<String, PathBuf>,
}

impl VirtualFsAdapter {
    pub fn new(catalog: SignatureCatalog, mounts: BTreeMap<String, PathBuf>) -> Self {
        Self { catalog, mounts }
    }

    pub fn execute(&self, args: &BTreeMap<String, JsonValue>) -> EffectDispatchResult {
        match self.execute_inner(args) {
            Ok(val) => EffectDispatchResult {
                outcome: EffectOutcome::Ok {
                    value: val,
                    decision_scores: None,
                    confidence: None,
                },
                non_normative_meta: None,
            },
            Err(err) => EffectDispatchResult {
                outcome: EffectOutcome::Error { error: err },
                non_normative_meta: None,
            },
        }
    }

    fn execute_inner(&self, args: &BTreeMap<String, JsonValue>) -> Result<JsonValue, SplErrorValue> {
        let op = match args.get("op") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err(SplErrorValue::new("FS_ERROR", "Missing fs op", false)),
        };
        let root_name = match args.get("root") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err(SplErrorValue::new("POLICY_DENIED", "Missing fs root", false)),
        };
        let rel_path = match args.get("path") {
            Some(JsonValue::String(s)) => s.as_str(),
            _ => return Err(SplErrorValue::new("POLICY_DENIED", "File path must be a string", false)),
        };

        let root_cfg = self.catalog.fs_roots.get(root_name).ok_or_else(|| {
            SplErrorValue::new(
                "POLICY_DENIED",
                format!("Unknown fs root '{root_name}'"),
                false,
            )
        })?;
        if !root_cfg.permissions.iter().any(|p| p == op) {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                format!("FS root '{root_name}' does not permit '{op}'"),
                false,
            ));
        }
        let host_dir = self.mounts.get(root_name).ok_or_else(|| {
            SplErrorValue::new(
                "POLICY_DENIED",
                format!("FS root '{root_name}' is not mounted"),
                false,
            )
        })?;

        let segs = validate_virtual_path(rel_path)?;
        let rel = if segs.is_empty() {
            PathBuf::from(".")
        } else {
            segs.iter().collect::<PathBuf>()
        };

        // Open root directory handle via cap-std (capability-based sandbox)
        let dir = Dir::open_ambient_dir(host_dir, cap_std::ambient_authority()).map_err(|e| {
            SplErrorValue::new(
                "FS_ERROR",
                format!("Failed opening mounted root '{root_name}': {e}"),
                false,
            )
        })?;

        let max_bytes = root_cfg.max_file_bytes;

        match op {
            "read" => {
                if segs.is_empty() {
                    return Err(SplErrorValue::new("FS_ERROR", "Cannot read root directory", false));
                }
                let mut file = dir.open(&rel).map_err(|e| map_cap_err(e, rel_path))?;
                let meta = file.metadata().map_err(|e| map_cap_err(e, rel_path))?;
                if meta.is_dir() {
                    return Err(SplErrorValue::new(
                        "FS_ERROR",
                        format!("Path '{rel_path}' is a directory"),
                        false,
                    ));
                }
                if meta.len() > max_bytes {
                    return Err(SplErrorValue::new(
                        "FS_LIMIT_EXCEEDED",
                        format!("File '{rel_path}' exceeds max_file_bytes ({max_bytes})"),
                        false,
                    ));
                }
                let mut buf = Vec::new();
                std::io::Read::by_ref(&mut file)
                    .take(max_bytes.saturating_add(1))
                    .read_to_end(&mut buf)
                    .map_err(|e| map_cap_err(e, rel_path))?;
                if (buf.len() as u64) > max_bytes {
                    return Err(SplErrorValue::new(
                        "FS_LIMIT_EXCEEDED",
                        format!("File '{rel_path}' exceeds max_file_bytes ({max_bytes})"),
                        false,
                    ));
                }
                let text = String::from_utf8(buf).map_err(|_| {
                    SplErrorValue::new(
                        "FS_ERROR",
                        format!("File '{rel_path}' is not valid UTF-8"),
                        false,
                    )
                })?;
                Ok(JsonValue::String(text))
            }
            "write" => {
                if segs.is_empty() {
                    return Err(SplErrorValue::new("FS_ERROR", "Cannot write root directory", false));
                }
                let content = match args.get("content") {
                    Some(JsonValue::String(s)) => s.as_str(),
                    _ => return Err(SplErrorValue::new("FS_ERROR", "Missing write content", false)),
                };
                if (content.len() as u64) > max_bytes {
                    return Err(SplErrorValue::new(
                        "FS_LIMIT_EXCEEDED",
                        format!("Write content exceeds max_file_bytes ({max_bytes})"),
                        false,
                    ));
                }
                ensure_parent_dirs(&dir, &rel, rel_path)?;
                let mut file = dir.create(&rel).map_err(|e| map_cap_err(e, rel_path))?;
                file.write_all(content.as_bytes())
                    .map_err(|e| map_cap_err(e, rel_path))?;
                Ok(JsonValue::Null)
            }
            "append" => {
                if segs.is_empty() {
                    return Err(SplErrorValue::new("FS_ERROR", "Cannot append root directory", false));
                }
                let content = match args.get("content") {
                    Some(JsonValue::String(s)) => s.as_str(),
                    _ => return Err(SplErrorValue::new("FS_ERROR", "Missing append content", false)),
                };
                ensure_parent_dirs(&dir, &rel, rel_path)?;
                let existing_len = match dir.metadata(&rel) {
                    Ok(m) => m.len(),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
                    Err(e) => return Err(map_cap_err(e, rel_path)),
                };
                if existing_len.saturating_add(content.len() as u64) > max_bytes {
                    return Err(SplErrorValue::new(
                        "FS_LIMIT_EXCEEDED",
                        format!("Append exceeds max_file_bytes ({max_bytes})"),
                        false,
                    ));
                }
                let mut opts = cap_std::fs::OpenOptions::new();
                opts.create(true).append(true);
                let mut file = dir
                    .open_with(&rel, &opts)
                    .map_err(|e| map_cap_err(e, rel_path))?;
                file.write_all(content.as_bytes())
                    .map_err(|e| map_cap_err(e, rel_path))?;
                Ok(JsonValue::Null)
            }
            "exists" => {
                if segs.is_empty() {
                    return Ok(JsonValue::Bool(true));
                }
                match dir.metadata(&rel) {
                    Ok(_) => Ok(JsonValue::Bool(true)),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(JsonValue::Bool(false)),
                    Err(e) => Err(map_cap_err(e, rel_path)),
                }
            }
            "stat" => {
                let mut obj = BTreeMap::new();
                let meta_res = if segs.is_empty() {
                    dir.dir_metadata()
                } else {
                    dir.metadata(&rel)
                };
                match meta_res {
                    Ok(m) => {
                        obj.insert("exists".into(), JsonValue::Bool(true));
                        obj.insert("is_dir".into(), JsonValue::Bool(m.is_dir()));
                        obj.insert("is_file".into(), JsonValue::Bool(m.is_file()));
                        obj.insert("size_bytes".into(), JsonValue::Int(m.len() as i64));
                        Ok(JsonValue::Object(obj))
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        obj.insert("exists".into(), JsonValue::Bool(false));
                        obj.insert("is_dir".into(), JsonValue::Bool(false));
                        obj.insert("is_file".into(), JsonValue::Bool(false));
                        obj.insert("size_bytes".into(), JsonValue::Int(0));
                        Ok(JsonValue::Object(obj))
                    }
                    Err(e) => Err(map_cap_err(e, rel_path)),
                }
            }
            "list" => {
                let entries = if segs.is_empty() {
                    dir.entries()
                } else {
                    dir.read_dir(&rel)
                }
                .map_err(|e| map_cap_err(e, rel_path))?;
                let mut names = Vec::new();
                for ent in entries {
                    let ent = ent.map_err(|e| map_cap_err(e, rel_path))?;
                    if let Some(s) = ent.file_name().to_str() {
                        names.push(s.to_string());
                    }
                }
                names.sort();
                Ok(JsonValue::Array(
                    names.into_iter().map(JsonValue::String).collect(),
                ))
            }
            other => Err(SplErrorValue::new(
                "FS_ERROR",
                format!("Unsupported fs op '{other}'"),
                false,
            )),
        }
    }
}

fn ensure_parent_dirs(dir: &Dir, rel: &Path, raw_path: &str) -> Result<(), SplErrorValue> {
    if let Some(parent) = rel.parent() {
        if !parent.as_os_str().is_empty() && parent != Path::new(".") {
            dir.create_dir_all(parent)
                .map_err(|e| map_cap_err(e, raw_path))?;
        }
    }
    Ok(())
}

fn map_cap_err(e: std::io::Error, rel_path: &str) -> SplErrorValue {
    let msg = e.to_string();
    // cap-std rejects symlink/junction escapes with PermissionDenied / InvalidInput / "escapes"
    if e.kind() == std::io::ErrorKind::PermissionDenied
        || msg.to_lowercase().contains("escape")
        || msg.to_lowercase().contains("symlink")
        || msg.to_lowercase().contains("outside")
    {
        return SplErrorValue::new(
            "POLICY_DENIED",
            format!("Path '{rel_path}' denied by sandbox: {msg}"),
            false,
        );
    }
    if e.kind() == std::io::ErrorKind::NotFound {
        return SplErrorValue::new("FS_NOT_FOUND", format!("Path not found: '{rel_path}'"), false);
    }
    SplErrorValue::new("FS_ERROR", format!("FS error on '{rel_path}': {msg}"), false)
}
