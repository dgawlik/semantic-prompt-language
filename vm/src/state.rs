use crate::value::{canonical_json_parse, canonical_json_stringify, JsonValue};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

/// Load initial durable state map from a JSON file (or empty map if absent).
pub fn load_state_file(path: &Path) -> Result<BTreeMap<String, JsonValue>, String> {
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("Failed to read state file: {e}"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(BTreeMap::new());
    }
    let val = canonical_json_parse(trimmed)?;
    match val {
        JsonValue::Object(map) => Ok(map),
        _ => Err("State file must contain a JSON object".into()),
    }
}

/// Atomically write canonical JSON durable state to disk (sibling temp -> sync_all -> rename).
pub fn commit_state_atomic(
    path: &Path,
    final_state: &BTreeMap<String, JsonValue>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|e| format!("Failed creating state dir: {e}"))?;

    let payload = format!(
        "{}\n",
        canonical_json_stringify(&JsonValue::Object(final_state.clone()))?
    );

    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("state.json");
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{pid}.{nanos}"));

    {
        let mut f =
            File::create(&tmp_path).map_err(|e| format!("Failed creating temp state file: {e}"))?;
        f.write_all(payload.as_bytes())
            .and_then(|_| f.flush())
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("Failed writing/syncing temp state file: {e}"))?;
    }

    // On Windows, fs::rename fails if target exists in some cases; handle cleanly.
    if let Err(err) = fs::rename(&tmp_path, path) {
        #[cfg(windows)]
        {
            if path.exists() {
                let _ = fs::remove_file(path);
                if let Err(e2) = fs::rename(&tmp_path, path) {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(format!("Failed replacing state file: {e2}"));
                }
                return Ok(());
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed committing state file: {err}"));
    }

    Ok(())
}
