use spl_vm::catalog::SignatureCatalog;
use spl_vm::trace::{VmLimits, VmResult};
use spl_vm::value::{canonical_json_stringify, JsonValue, TrapCode};
use spl_vm::vm::{run_vm, NoopDispatcher, ReplayMode, RunVmOptions};
use std::collections::BTreeMap;
use std::sync::Arc;

fn empty_sha() -> String {
    SignatureCatalog::empty().compute_sha256().unwrap()
}

async fn run_simple(bc: &str, inputs: BTreeMap<String, JsonValue>, limits: VmLimits) -> VmResult {
    let trace = run_vm(RunVmOptions {
        bytecode_text: bc,
        catalog: None,
        mounted_roots: None,
        inputs,
        initial_state: BTreeMap::new(),
        limits,
        dispatcher: Arc::new(NoopDispatcher),
        replay_log: Vec::new(),
        replay_mode: ReplayMode::Live,
        wal_path: None,
        on_log: None,
        on_effect_start: None,
        on_effect_recorded: None,
    })
    .await
    .expect("vm verify + run");
    trace.result
}

#[tokio::test]
async fn checked_int64_overflow_div_zero_and_shift_traps() {
    let sha = empty_sha();

    // i64::MAX + 1 -> NUM_OVERFLOW
    let bc_ovf = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 9223372036854775807\n  c1 I 1\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: IADD\n  0003: RET\nEND\n"
    );
    match run_simple(&bc_ovf, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::NumOverflow),
        other => panic!("expected NUM_OVERFLOW trap, got {:?}", other),
    }

    // 1 / 0 -> DIV_BY_ZERO (uncatchable even inside try/catch!)
    let bc_div0 = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\n  c1 I 0\n  c2 I 99\nTYPES\n  t0 int\n  t1 Error\nSCHEMAS\nFN main () -> t0 locals=[t1]\n  0000: TRY_PUSH 0006\n  0001: PUSH_CONST c0\n  0002: PUSH_CONST c1\n  0003: IDIV\n  0004: TRY_POP\n  0005: RET\n  0006: STORE_LOCAL 0\n  0007: PUSH_CONST c2\n  0008: RET\nEND\n"
    );
    match run_simple(&bc_div0, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::DivByZero),
        other => panic!("expected uncatchable DIV_BY_ZERO trap, got {:?}", other),
    }

    // Shift >= 64 -> SHIFT_OUT_OF_RANGE
    let bc_shift = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\n  c1 I 64\nTYPES\n  t0 int\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: SHL\n  0003: RET\nEND\n"
    );
    match run_simple(&bc_shift, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::ShiftOutOfRange),
        other => panic!("expected SHIFT_OUT_OF_RANGE trap, got {:?}", other),
    }
}

#[tokio::test]
async fn finite_float_and_neg_zero_canonicalization() {
    let sha = empty_sha();
    // 1.0 / 0.0 -> FLOAT_NON_FINITE
    let bc_inf = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 F 1\n  c1 F 0\nTYPES\n  t0 float\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: FDIV\n  0003: RET\nEND\n"
    );
    match run_simple(&bc_inf, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::FloatNonFinite),
        other => panic!("expected FLOAT_NON_FINITE trap, got {:?}", other),
    }

    // -0.0 canonicalizes to +0.0 and formats as "0"
    let bc_neg0 = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 F 0\nTYPES\n  t0 string\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: FNEG\n  0002: FMT_VAL\n  0003: RET\nEND\n"
    );
    match run_simple(&bc_neg0, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Ok { value, .. } => assert_eq!(value, JsonValue::String("0".into())),
        other => panic!("expected ok '0', got {:?}", other),
    }
}

#[tokio::test]
async fn unicode_code_point_strings_and_try_catch_json_parse() {
    let sha = empty_sha();
    // Test len("a🚀b") == 3 and "a🚀b"[1] == "🚀"
    let bc_uni = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 S \"a🚀b\"\n  c1 I 1\nTYPES\n  t0 string\nSCHEMAS\nFN main () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: GET_INDEX\n  0003: RET\nEND\n"
    );
    match run_simple(&bc_uni, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Ok { value, .. } => assert_eq!(value, JsonValue::String("🚀".into())),
        other => panic!("expected ok rocket emoji, got {:?}", other),
    }

    // Catchable JSON_PARSE_ERROR across nested helper function call
    let bc_catch = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 S \"{{bad\"\n  c1 S \"code\"\n  c2 S \"ok\"\nTYPES\n  t0 json\n  t1 string\n  t2 Error\nSCHEMAS\nFN parse_bad () -> t0 locals=[]\n  0000: PUSH_CONST c0\n  0001: CALL_BUILTIN json.parse 1\n  0002: RET\nEND\nFN main () -> t1 locals=[t2]\n  0000: TRY_PUSH 0005\n  0001: CALL_FN parse_bad 0\n  0002: POP\n  0003: TRY_POP\n  0004: PUSH_CONST c2\n  0005: STORE_LOCAL 0\n  0006: LOAD_LOCAL 0\n  0007: GET_FIELD c1\n  0008: RET\nEND\n"
    );
    // Note: fix fallthrough after 0004 by returning directly
    let bc_catch_fixed = bc_catch.replace("  0004: PUSH_CONST c2\n  0005: STORE_LOCAL 0", "  0004: PUSH_CONST c2\n  0005: RET\n  0006: STORE_LOCAL 0")
        .replace("TRY_PUSH 0005", "TRY_PUSH 0006")
        .replace("  0006: LOAD_LOCAL 0\n  0007: GET_FIELD c1\n  0008: RET", "  0007: LOAD_LOCAL 0\n  0008: GET_FIELD c1\n  0009: RET");
    match run_simple(&bc_catch_fixed, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Ok { value, .. } => {
            assert_eq!(value, JsonValue::String("JSON_PARSE_ERROR".into()))
        }
        other => panic!("expected caught JSON_PARSE_ERROR, got {:?}", other),
    }
}

#[tokio::test]
async fn pure_value_semantics_cow_isolation_and_limits() {
    let sha = empty_sha();
    // let a = [1, 2]; let mut b = a; b[0] = 99; return a[0] -> must remain 1
    let bc_cow = format!(
        "SPLB 6\nCATALOG {sha}\nCAPS []\nINPUTS\nSTATE\nCONSTS\n  c0 I 1\n  c1 I 2\n  c2 I 0\n  c3 I 99\nTYPES\n  t0 int\n  t1 list<int>\nSCHEMAS\nFN main () -> t0 locals=[t1,t1]\n  0000: PUSH_CONST c0\n  0001: PUSH_CONST c1\n  0002: MAKE_LIST 2 t1\n  0003: STORE_LOCAL 0\n  0004: LOAD_LOCAL 0\n  0005: STORE_LOCAL 1\n  0006: LOAD_LOCAL 1\n  0007: PUSH_CONST c2\n  0008: PUSH_CONST c3\n  0009: SET_INDEX\n  0010: STORE_LOCAL 1\n  0011: LOAD_LOCAL 0\n  0012: PUSH_CONST c2\n  0013: GET_INDEX\n  0014: RET\nEND\n"
    );
    match run_simple(&bc_cow, BTreeMap::new(), VmLimits::default()).await {
        VmResult::Ok { value, .. } => assert_eq!(value, JsonValue::Int(1)),
        other => panic!("expected 1 (no aliasing), got {:?}", other),
    }

    // Step limit trap
    let mut lim = VmLimits::default();
    lim.max_steps = 5;
    match run_simple(&bc_cow, BTreeMap::new(), lim).await {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::LimitExceeded),
        other => panic!("expected LIMIT_EXCEEDED, got {:?}", other),
    }

    // Canonical JSON formatting check (sorted keys + ryu-js float)
    let mut obj = BTreeMap::new();
    obj.insert("z".into(), JsonValue::Float(0.1));
    obj.insert("a".into(), JsonValue::Int(42));
    assert_eq!(
        canonical_json_stringify(&JsonValue::Object(obj)).unwrap(),
        r#"{"a":42,"z":0.1}"#
    );
}
