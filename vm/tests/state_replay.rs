use async_trait::async_trait;
use spl_vm::catalog::SignatureCatalog;
use spl_vm::state::{commit_state_atomic, load_state_file};
use spl_vm::trace::{read_wal_jsonl, EffectOutcome, VmLimits, VmResult};
use spl_vm::value::{JsonValue, TrapCode};
use spl_vm::vm::{
    run_vm, EffectDispatchResult, EffectDispatcher, EffectRequest, NoopDispatcher, ReplayMode,
    RunVmOptions,
};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tempfile::tempdir;

struct MockAskDispatcher {
    calls: AtomicUsize,
}

#[async_trait]
impl EffectDispatcher for MockAskDispatcher {
    async fn dispatch(&self, req: EffectRequest) -> EffectDispatchResult {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let prompt = match req.args.get("prompt") {
            Some(JsonValue::String(s)) => s.clone(),
            _ => String::new(),
        };
        let mut meta = BTreeMap::new();
        meta.insert("latency_ms".into(), JsonValue::Int((100 + n) as i64));
        EffectDispatchResult {
            outcome: EffectOutcome::Ok {
                value: JsonValue::String(format!("reply:{prompt}")),
                decision_scores: None,
                confidence: None,
            },
            non_normative_meta: Some(meta),
        }
    }
}

fn make_model_catalog() -> SignatureCatalog {
    let mut cat = SignatureCatalog::empty();
    cat.models.insert(
        "default".into(),
        spl_vm::catalog::ModelProfile {
            provider: "openai".into(),
            model: "gpt-4.1".into(),
            max_output_tokens: 1024,
            temperature: Some(0.0),
            reasoning_effort: None,
            strict_schema: true,
            store: None,
            timeout_ms: None,
        },
    );
    cat
}

#[tokio::test]
async fn durable_state_atomic_commit_rollback_wal_recovery_and_strict_replay() {
    let cat = make_model_catalog();
    let sha = cat.compute_sha256().unwrap();

    // Two sequential model.ask calls + durable state counter increment
    let bc = format!(
        r#"SPLB 6
CATALOG {sha}
CAPS ["model:default"]
INPUTS
STATE
  counter t0 c0
CONSTS
  c0 I 0
  c1 S "default"
  c2 S "step1"
  c3 S "step2"
  c4 I 1
TYPES
  t0 int
  t1 string
SCHEMAS
  s0 {{"type":"string"}}
FN main () -> t1 locals=[t1]
  0000: PUSH_CONST c2
  0001: EFF_ASK c1 s0 t1 0
  0002: STORE_LOCAL 0
  0003: LOAD_STATE 0
  0004: PUSH_CONST c4
  0005: IADD
  0006: STORE_STATE 0
  0007: PUSH_CONST c3
  0008: EFF_ASK c1 s0 t1 0
  0009: LOAD_LOCAL 0
  0010: STR_CONCAT 2
  0011: RET
END
"#
    );

    let dir = tempdir().unwrap();
    let wal_path = dir.path().join("run.wal.jsonl");
    let state_path = dir.path().join("state.json");

    // 1. Live run with WAL enabled
    let live_disp = Arc::new(MockAskDispatcher {
        calls: AtomicUsize::new(0),
    });
    let live_trace = run_vm(RunVmOptions {
        bytecode_text: &bc,
        catalog: Some(&cat),
        mounted_roots: None,
        inputs: BTreeMap::new(),
        initial_state: BTreeMap::new(),
        limits: VmLimits::default(),
        dispatcher: live_disp.clone(),
        replay_log: Vec::new(),
        replay_mode: ReplayMode::Live,
        wal_path: Some(wal_path.clone()),
        on_log: None,
        on_effect_start: None,
        on_effect_recorded: None,
    })
    .await
    .unwrap();

    assert_eq!(live_disp.calls.load(Ordering::SeqCst), 2);
    let VmResult::Ok {
        ref value,
        ref final_state,
        ..
    } = live_trace.result
    else {
        panic!("expected ok result");
    };
    assert_eq!(*value, JsonValue::String("reply:step2reply:step1".into()));
    assert_eq!(final_state.get("counter"), Some(&JsonValue::Int(1)));

    // Commit state atomically and verify reload
    commit_state_atomic(&state_path, final_state).unwrap();
    assert_eq!(load_state_file(&state_path).unwrap(), *final_state);

    // 2. Strict offline replay (0 live calls, normative trace byte-identical)
    let strict_trace = run_vm(RunVmOptions {
        bytecode_text: &bc,
        catalog: Some(&cat),
        mounted_roots: None,
        inputs: BTreeMap::new(),
        initial_state: BTreeMap::new(),
        limits: VmLimits::default(),
        dispatcher: Arc::new(NoopDispatcher),
        replay_log: live_trace.effects.clone(),
        replay_mode: ReplayMode::StrictReplay,
        wal_path: None,
        on_log: None,
        on_effect_start: None,
        on_effect_recorded: None,
    })
    .await
    .unwrap();

    assert_eq!(
        live_trace.canonical_normative_json().unwrap(),
        strict_trace.canonical_normative_json().unwrap()
    );

    // 3. Mid-run crash recovery from partial WAL (only seq 0 recorded -> seq 1 runs live)
    let wal_records = read_wal_jsonl(&wal_path).unwrap();
    assert_eq!(wal_records.len(), 2);
    let partial_wal = vec![wal_records[0].clone()];

    let rec_disp = Arc::new(MockAskDispatcher {
        calls: AtomicUsize::new(0),
    });
    let recovered = run_vm(RunVmOptions {
        bytecode_text: &bc,
        catalog: Some(&cat),
        mounted_roots: None,
        inputs: BTreeMap::new(),
        initial_state: BTreeMap::new(),
        limits: VmLimits::default(),
        dispatcher: rec_disp.clone(),
        replay_log: partial_wal,
        replay_mode: ReplayMode::Recovery,
        wal_path: None,
        on_log: None,
        on_effect_start: None,
        on_effect_recorded: None,
    })
    .await
    .unwrap();
    assert_eq!(rec_disp.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        live_trace.canonical_normative_json().unwrap(),
        recovered.canonical_normative_json().unwrap()
    );

    // 4. Replay divergence traps (mutated args & exhausted strict log)
    let mut mutated = live_trace.effects.clone();
    mutated[0]
        .args
        .insert("prompt".into(), JsonValue::String("tampered".into()));
    let div_trace = run_vm(RunVmOptions {
        bytecode_text: &bc,
        catalog: Some(&cat),
        mounted_roots: None,
        inputs: BTreeMap::new(),
        initial_state: BTreeMap::new(),
        limits: VmLimits::default(),
        dispatcher: Arc::new(NoopDispatcher),
        replay_log: mutated,
        replay_mode: ReplayMode::StrictReplay,
        wal_path: None,
        on_log: None,
        on_effect_start: None,
        on_effect_recorded: None,
    })
    .await
    .unwrap();
    match div_trace.result {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::ReplayDivergence),
        other => panic!("expected REPLAY_DIVERGENCE, got {:?}", other),
    }

    let exhausted = run_vm(RunVmOptions {
        bytecode_text: &bc,
        catalog: Some(&cat),
        mounted_roots: None,
        inputs: BTreeMap::new(),
        initial_state: BTreeMap::new(),
        limits: VmLimits::default(),
        dispatcher: Arc::new(NoopDispatcher),
        replay_log: vec![live_trace.effects[0].clone()],
        replay_mode: ReplayMode::StrictReplay,
        wal_path: None,
        on_log: None,
        on_effect_start: None,
        on_effect_recorded: None,
    })
    .await
    .unwrap();
    match exhausted.result {
        VmResult::Trap { trap_code, .. } => assert_eq!(trap_code, TrapCode::ReplayDivergence),
        other => panic!("expected REPLAY_DIVERGENCE on exhausted log, got {:?}", other),
    }
}
