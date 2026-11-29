use spl_vm::catalog::SignatureCatalog;
use spl_vm::value::{canonical_json_parse, JsonValue};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

/// End-to-end cross-frontend integration test:
/// 1. Compiles SPL v5 source via the real TypeScript frontend (`dist/src/index.js`) into `SPLB 6`.
/// 2. Asserts catalog SHA-256 byte-identity between TypeScript and Rust on `examples/basic/catalog.json`.
/// 3. Executes the compiled `SPLB 6` via the real `spl-vm` binary using `--envelope -`.
#[test]
fn ts_compiler_to_rust_spl_vm_end_to_end_envelope() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let catalog_path = repo_root.join("examples").join("basic").join("catalog.json");

    // Verify Rust and TS compute the EXACT same catalog SHA-256 for shorthand examples/basic/catalog.json
    let raw_cat = std::fs::read_to_string(&catalog_path).unwrap();
    let rust_cat = SignatureCatalog::from_json(&canonical_json_parse(&raw_cat).unwrap()).unwrap();
    let rust_sha = rust_cat.compute_sha256().unwrap();

    let ts_compile_script = r#"
import * as fs from "node:fs";
import { compileSource, validateSignatureCatalog, computeCatalogSha256 } from "./dist/src/index.js";

const cat = validateSignatureCatalog(JSON.parse(fs.readFileSync(process.argv[1], "utf8")));
const source = `
type Item = { name: string, price: int };
input items: list<Item>;
input bonus: int?;
state total_runs: int = 0;

fn sum_prices(xs: list<Item>) -> int {
  let mut acc = 0;
  for (it in xs) {
    acc = acc + it.price;
  }
  return acc;
}

fn main() -> string {
  total_runs = total_runs + 1;
  let base = sum_prices(items);
  let extra = bonus ?? 0;
  let mut final_amt = base + extra;
  if (bonus != null) {
    final_amt = final_amt + 1;
  }
  return \`runs=\${total_runs},total=\${final_amt}\`;
}
`;
const compiled = compileSource(source, cat);
process.stdout.write(JSON.stringify({
  catalog_sha256: computeCatalogSha256(cat),
  bytecode: compiled.text
}));
"#;

    let ts_out = Command::new("node")
        .current_dir(&repo_root)
        .args(["--input-type=module", "-e", ts_compile_script, "--"])
        .arg(&catalog_path)
        .output()
        .expect("node must run TS compiler");
    assert!(
        ts_out.status.success(),
        "TS compiler failed: {}",
        String::from_utf8_lossy(&ts_out.stderr)
    );
    let ts_json = canonical_json_parse(&String::from_utf8(ts_out.stdout).unwrap()).unwrap();
    let JsonValue::Object(ts_obj) = ts_json else {
        panic!("expected object from TS compiler");
    };
    let Some(JsonValue::String(ts_sha)) = ts_obj.get("catalog_sha256") else {
        panic!("missing catalog_sha256");
    };
    assert_eq!(
        ts_sha, &rust_sha,
        "TS and Rust MUST compute identical catalog SHA-256 on shorthand catalog.json"
    );

    let Some(JsonValue::String(bytecode)) = ts_obj.get("bytecode") else {
        panic!("missing bytecode");
    };
    assert!(bytecode.starts_with("SPLB 6\n"));

    // Run `spl-vm run --envelope -`
    let spl_vm_bin = env!("CARGO_BIN_EXE_spl-vm");
    let envelope = serde_json::json!({
        "bytecode": bytecode,
        "catalog": serde_json::from_str::<serde_json::Value>(&raw_cat).unwrap(),
        "inputs": {
            "items": [
                { "name": "a", "price": 10 },
                { "name": "b", "price": 25 }
            ],
            "bonus": 5
        },
        "initial_state": { "total_runs": 2 }
    });

    let mut child = Command::new(spl_vm_bin)
        .args(["run", "--envelope", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn spl-vm");

    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&envelope).unwrap().as_bytes())
        .unwrap();

    let vm_out = child.wait_with_output().unwrap();
    assert!(
        vm_out.status.success(),
        "spl-vm failed (code {:?}): {}",
        vm_out.status.code(),
        String::from_utf8_lossy(&vm_out.stderr)
    );

    let trace = canonical_json_parse(&String::from_utf8(vm_out.stdout).unwrap()).unwrap();
    let JsonValue::Object(t_obj) = trace else {
        panic!("expected trace object");
    };
    assert_eq!(t_obj.get("spec_version"), Some(&JsonValue::String("6".into())));
    let Some(JsonValue::Object(res_obj)) = t_obj.get("result") else {
        panic!("missing result");
    };
    assert_eq!(res_obj.get("status"), Some(&JsonValue::String("ok".into())));
    // base=35, extra=5, bonus!=null -> +1 => 41, total_runs=3
    assert_eq!(
        res_obj.get("value"),
        Some(&JsonValue::String("runs=3,total=41".into()))
    );
    let Some(JsonValue::Object(fs_obj)) = res_obj.get("final_state") else {
        panic!("missing final_state");
    };
    assert_eq!(fs_obj.get("total_runs"), Some(&JsonValue::Int(3)));
}

#[test]
fn log_builtin_and_eager_effects_stream_to_stderr_in_rust_vm_cli() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("hello.txt"), "hi from disk").unwrap();

    let ts_compile_script = r#"
import { compileSource, validateSignatureCatalog } from "./dist/src/index.js";

const cat = validateSignatureCatalog({
  fs: { ws: "read" }
});
const source = `
fn main() -> string {
  log("reading file", "hello.txt");
  let body = fs.read("ws", "hello.txt");
  log("read bytes:", len(body));
  return body;
}
`;
const compiled = compileSource(source, cat);
process.stdout.write(JSON.stringify({
  catalog: cat,
  bytecode: compiled.text
}));
"#;

    let ts_out = Command::new("node")
        .current_dir(&repo_root)
        .args(["--input-type=module", "-e", ts_compile_script])
        .output()
        .expect("node must run TS compiler");
    assert!(
        ts_out.status.success(),
        "TS compiler failed: {}",
        String::from_utf8_lossy(&ts_out.stderr)
    );
    let ts_val: serde_json::Value = serde_json::from_slice(&ts_out.stdout).unwrap();
    let bytecode = ts_val["bytecode"].as_str().unwrap();
    let catalog = &ts_val["catalog"];

    let spl_vm_bin = env!("CARGO_BIN_EXE_spl-vm");

    // 1. Default (non-quiet): stderr eagerly receives [log] and [effect #0] with args, stdout has clean JSON trace
    let envelope = serde_json::json!({
        "bytecode": bytecode,
        "catalog": catalog,
        "mounts": { "ws": tmp.path().to_string_lossy() }
    });
    let mut child = Command::new(spl_vm_bin)
        .args(["run", "--envelope", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn spl-vm");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&envelope).unwrap().as_bytes())
        .unwrap();
    let vm_out = child.wait_with_output().unwrap();
    assert!(vm_out.status.success());

    let stderr_text = String::from_utf8(vm_out.stderr).unwrap();
    let idx_log1 = stderr_text
        .find("[log] reading file hello.txt")
        .expect("stderr should include first log line");
    let idx_eff = stderr_text
        .find(r#"[effect #0] fs ws:read {"op":"read","path":"hello.txt","root":"ws"}"#)
        .expect("stderr should include eager effect line with arguments");
    let idx_log2 = stderr_text
        .find("[log] read bytes: 12")
        .expect("stderr should include second log line");
    assert!(
        idx_log1 < idx_eff && idx_eff < idx_log2,
        "expected log -> effect -> log ordering in stderr, got:\n{stderr_text}"
    );

    let trace = canonical_json_parse(&String::from_utf8(vm_out.stdout).unwrap()).unwrap();
    let JsonValue::Object(t_obj) = trace else {
        panic!("expected trace object");
    };
    let Some(JsonValue::Object(res_obj)) = t_obj.get("result") else {
        panic!("missing result");
    };
    assert_eq!(
        res_obj.get("value"),
        Some(&JsonValue::String("hi from disk".into()))
    );

    // 2. quiet: true suppresses stderr output while preserving stdout trace
    let quiet_env = serde_json::json!({
        "bytecode": bytecode,
        "catalog": catalog,
        "mounts": { "ws": tmp.path().to_string_lossy() },
        "quiet": true
    });
    let mut qchild = Command::new(spl_vm_bin)
        .args(["run", "--envelope", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn quiet spl-vm");
    qchild
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&quiet_env).unwrap().as_bytes())
        .unwrap();
    let q_out = qchild.wait_with_output().unwrap();
    assert!(q_out.status.success());
    assert!(
        String::from_utf8(q_out.stderr).unwrap().trim().is_empty(),
        "quiet mode should suppress stderr"
    );
}
