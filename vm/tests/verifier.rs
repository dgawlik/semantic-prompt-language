use spl_vm::bytecode::{parse_bytecode, serialize_bytecode};
use spl_vm::catalog::SignatureCatalog;
use spl_vm::verifier::{verify_program, VerifyOptions};
use std::collections::BTreeSet;

fn empty_catalog_sha() -> String {
    SignatureCatalog::empty().compute_sha256().unwrap()
}

#[test]
fn rejects_splb_5_with_unsupported_version() {
    let bc = format!(
        "SPLB 5\nCATALOG {}\nCAPS []\nINPUTS\nSTATE\nCONSTS\nSCHEMAS\nFN main () -> int locals=0\n  0000: PUSH_NULL\n  0001: RET\nEND\n",
        empty_catalog_sha()
    );
    let err = parse_bytecode(&bc).unwrap_err();
    assert_eq!(err.code, "VERIFY_UNSUPPORTED_VERSION");
}

#[test]
fn rejects_bom_crlf_and_trailing_whitespace() {
    let sha = empty_catalog_sha();
    let valid = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: RET\nEND\n"
    );
    assert!(parse_bytecode(&valid).is_ok());

    let with_bom = format!("\u{FEFF}{valid}");
    assert_eq!(parse_bytecode(&with_bom).unwrap_err().code, "VERIFY_SYNTAX");

    let with_crlf = valid.replace('\n', "\r\n");
    assert_eq!(parse_bytecode(&with_crlf).unwrap_err().code, "VERIFY_SYNTAX");

    let with_trailing = valid.replace("TYPES\n", "TYPES \n");
    assert_eq!(parse_bytecode(&with_trailing).unwrap_err().code, "VERIFY_SYNTAX");
}

#[test]
fn round_trips_valid_splb_6_and_verifies_spec_section_10_example() {
    let mut cat = SignatureCatalog::empty();
    cat.models.insert(
        "default".into(),
        spl_vm::catalog::ModelProfile {
            provider: "openai".into(),
            model: "gpt-4.1".into(),
            max_output_tokens: 2048,
            temperature: Some(0.0),
            reasoning_effort: None,
            strict_schema: true,
            store: None,
            timeout_ms: None,
        },
    );
    cat.decisions.insert(
        "classifier_default".into(),
        spl_vm::catalog::DecisionProfile {
            adapter: "openai_logprobs".into(),
            model: "gpt-4.1-mini".into(),
            top_logprobs: 20,
            temperature: Some(0.0),
            store: None,
            timeout_ms: None,
        },
    );
    let sha = cat.compute_sha256().unwrap();

    let bc = format!(
        r#"SPLB 6
CATALOG {sha}
CAPS ["decision:classifier_default","model:default"]
INPUTS
  ticket t0 NONE
STATE
  approved_count t1 c0
CONSTS
  c0 I 0
  c1 S "classifier_default"
  c2 S "Classify refund ticket #"
  c3 S "id"
  c4 S ": "
  c5 S "text"
  c6 J ["approve","reject"]
  c7 S "min_confidence"
  c8 F 0.8
  c9 S "manual_review"
  c10 S "approve"
  c11 I 1
  c12 S "default"
  c13 S "Write brief approval reply for #"
  c14 S "rejected"
TYPES
  t0 {{id:int,text:string}}
  t1 int
  t2 string
  t3 ("approve"|"reject")?
  t4 {{min_confidence:float}}
SCHEMAS
  s0 {{"type":"string"}}
FN main () -> t2 locals=[t3]
  0000: PUSH_CONST c2
  0001: LOAD_INPUT 0
  0002: GET_FIELD c3
  0003: FMT_VAL
  0004: PUSH_CONST c4
  0005: LOAD_INPUT 0
  0006: GET_FIELD c5
  0007: FMT_VAL
  0008: STR_CONCAT 4
  0009: PUSH_CONST c7
  0010: PUSH_CONST c8
  0011: MAKE_REC 1 t4
  0012: EFF_DECIDE c1 c6 t3 1
  0013: STORE_LOCAL 0
  0014: LOAD_LOCAL 0
  0015: IS_NULL
  0016: JMP_IF_FALSE 0019
  0017: PUSH_CONST c9
  0018: RET
  0019: LOAD_LOCAL 0
  0020: PUSH_CONST c10
  0021: EQ
  0022: JMP_IF_FALSE 0034
  0023: LOAD_STATE 0
  0024: PUSH_CONST c11
  0025: IADD
  0026: STORE_STATE 0
  0027: PUSH_CONST c13
  0028: LOAD_INPUT 0
  0029: GET_FIELD c3
  0030: FMT_VAL
  0031: STR_CONCAT 2
  0032: EFF_ASK c12 s0 t2 0
  0033: RET
  0034: PUSH_CONST c14
  0035: RET
END
"#
    );

    let prog = parse_bytecode(&bc).expect("parse ok");
    let reserialized = serialize_bytecode(&prog).expect("serialize ok");
    assert_eq!(reserialized, bc);

    verify_program(
        &prog,
        &VerifyOptions {
            catalog: Some(&cat),
            mounted_roots: None,
            max_operand_stack: 1024,
            check_mounts: false,
        },
    )
    .expect("SPEC §10.2 SPLB 6 verifies cleanly");
}

#[test]
fn rejects_catalog_mismatch_and_caps_mismatch_and_denied_mounts() {
    let mut cat = SignatureCatalog::empty();
    cat.fs_roots.insert(
        "workspace".into(),
        spl_vm::catalog::FsRootConfig {
            permissions: vec!["read".into()],
            max_file_bytes: 1024,
        },
    );
    let sha = cat.compute_sha256().unwrap();

    // 1. Wrong catalog digest
    let bad_sha = "0".repeat(64);
    let bc_bad_cat = format!(
        "SPLB 6\nCATALOG {bad_sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: RET\nEND\n"
    );
    let prog = parse_bytecode(&bc_bad_cat).unwrap();
    let err = verify_program(
        &prog,
        &VerifyOptions {
            catalog: Some(&cat),
            ..VerifyOptions::with_defaults()
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "VERIFY_CATALOG_MISMATCH");

    // 2. Missing CAPS entry for EFF_FS
    let bc_missing_cap = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 S \"workspace\"\n  c1 S \"a.txt\"\nTYPES\n  t0 string\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c1\n  0001: EFF_FS read c0\n  0002: RET\nEND\n"
    );
    let prog = parse_bytecode(&bc_missing_cap).unwrap();
    let err = verify_program(
        &prog,
        &VerifyOptions {
            catalog: Some(&cat),
            ..VerifyOptions::with_defaults()
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "VERIFY_CAPS_MISMATCH");

    // 3. Unauthorized write permission on read-only root
    let bc_write = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS [\"fs:workspace:write\"]\nINPUTS\nSTATE\nCONSTS\n  c0 S \"workspace\"\n  c1 S \"a.txt\"\n  c2 S \"hi\"\nTYPES\n  t0 null\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c1\n  0001: PUSH_CONST c2\n  0002: EFF_FS write c0\n  0003: RET\nEND\n"
    );
    let prog = parse_bytecode(&bc_write).unwrap();
    let err = verify_program(
        &prog,
        &VerifyOptions {
            catalog: Some(&cat),
            ..VerifyOptions::with_defaults()
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "VERIFY_CAPABILITY_DENIED");

    // 4. Missing required mount when check_mounts = true
    let bc_read = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS [\"fs:workspace:read\"]\nINPUTS\nSTATE\nCONSTS\n  c0 S \"workspace\"\n  c1 S \"a.txt\"\nTYPES\n  t0 string\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c1\n  0001: EFF_FS read c0\n  0002: RET\nEND\n"
    );
    let prog = parse_bytecode(&bc_read).unwrap();
    let empty_mounts = BTreeSet::new();
    let err = verify_program(
        &prog,
        &VerifyOptions {
            catalog: Some(&cat),
            mounted_roots: Some(&empty_mounts),
            max_operand_stack: 1024,
            check_mounts: true,
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "VERIFY_CAPABILITY_DENIED");
}

#[test]
fn rejects_type_stack_cfg_and_impure_state_init_violations() {
    let sha = empty_catalog_sha();

    // Type mismatch: adding int and string
    let bc_type = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\n  c1 S \"x\"\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: IADD\n  0003: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&bc_type).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_TYPE_ERROR"
    );

    // Uninitialized local read
    let bc_uninit = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[t0]\n  0000: LOAD_LOCAL 0\n  0001: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&bc_uninit).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_TYPE_ERROR"
    );

    // Stack height divergence at join
    let bc_join = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_TRUE\n  0001: JMP_IF_FALSE 0003\n  0002: PUSH_CONST c0\n  0003: PUSH_CONST c0\n  0004: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&bc_join).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_STACK_ERROR"
    );

    // Unbalanced TRY_PUSH before RET
    let bc_try = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: TRY_PUSH 0003\n  0001: PUSH_CONST c0\n  0002: RET\n  0003: POP\n  0004: PUSH_CONST c0\n  0005: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&bc_try).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_STACK_ERROR"
    );

    // Fallthrough without RET
    let bc_fall = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&bc_fall).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_CFG_ERROR"
    );

    // Impure STATE initializer (reads input)
    let bc_impure = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\n  x t0 NONE\nSTATE\n  s t0 fn:__init_s\nCONSTS\nTYPES\n  t0 int\nSCHEMAS\nFN __init_s () -> t0 locals=[]\n  0000: LOAD_INPUT 0\n  0001: RET\nEND\nFN main () -> t0 locals=[]\n  0000: LOAD_STATE 0\n  0001: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&bc_impure).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_CFG_ERROR"
    );
}

#[test]
fn verifies_flow_sensitive_null_narrowing_in_bytecode() {
    let sha = empty_catalog_sha();
    // input rec: {a:int}?; if (rec != null) { return rec.a; } return 0;
    let bc = format!(
        r#"SPLB 6
CATALOG {sha}
CAPS []
INPUTS
  rec t0 NONE
STATE
CONSTS
  c0 S "a"
  c1 I 0
TYPES
  t0 {{a:int}}?
  t1 int
SCHEMAS
FN main () -> t1 locals=[]
  0000: LOAD_INPUT 0
  0001: PUSH_NULL
  0002: NEQ
  0003: JMP_IF_FALSE 0007
  0004: LOAD_INPUT 0
  0005: GET_FIELD c0
  0006: RET
  0007: PUSH_CONST c1
  0008: RET
END
"#
    );
    let prog = parse_bytecode(&bc).unwrap();
    verify_program(&prog, &VerifyOptions::with_defaults()).expect("narrowed GET_FIELD verifies");
}

#[test]
fn verifies_log_builtin_and_rejects_invalid_log_usage() {
    let sha = empty_catalog_sha();
    let valid = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 S \"hello\"\n  c1 I 42\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: CALL_BUILTIN log 2\n  0003: POP\n  0004: PUSH_CONST c1\n  0005: RET\nEND\n"
    );
    verify_program(&parse_bytecode(&valid).unwrap(), &VerifyOptions::with_defaults())
        .expect("valid log builtin verifies");

    // 0-arity log rejected
    let zero_arity = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: CALL_BUILTIN log 0\n  0001: POP\n  0002: PUSH_CONST c0\n  0003: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&zero_arity).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_TYPE_ERROR"
    );

    // Storing void result of log into a local rejected
    let store_void = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 S \"x\"\n  c1 I 1\nTYPES\n  t0 int\n  t1 json\nSCHEMAS\nFN main () -> t0 locals=[t1]\n  0000: PUSH_CONST c0\n  0001: CALL_BUILTIN log 1\n  0002: STORE_LOCAL 0\n  0003: PUSH_CONST c1\n  0004: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&store_void).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_TYPE_ERROR"
    );

    // log inside pure state initializer rejected
    let impure_init = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\n  s t0 fn:__init_s\nCONSTS\n  c0 S \"init\"\n  c1 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN __init_s () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: CALL_BUILTIN log 1\n  0002: POP\n  0003: PUSH_CONST c1\n  0004: RET\nEND\nFN main () -> t0 locals=[]\n  0000: LOAD_STATE 0\n  0001: RET\nEND\n"
    );
    assert_eq!(
        verify_program(&parse_bytecode(&impure_init).unwrap(), &VerifyOptions::with_defaults())
            .unwrap_err()
            .code,
        "VERIFY_CFG_ERROR"
    );
}
