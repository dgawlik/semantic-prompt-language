use crate::builtins::{call_builtin, format_log_args};
use crate::bytecode::{
    bytecode_sha256, parse_bytecode, parse_indexed_ref, BytecodeProgram,
    ConstEntry,
};
use crate::catalog::SignatureCatalog;
use crate::schema::{validate_and_coerce, validate_json_against_type};
use crate::trace::{
    append_wal_record, EffectKind, EffectOutcome, EffectRecord, NormativeTrace, VmLimits,
    VmMetrics, VmResult,
};
use crate::types::SplType;
use crate::value::{
    canonical_json_stringify, cast_float_to_int, code_point_at, deep_equal_spl,
    format_value_for_template, logical_size_bytes, normalize_float, spl_value_to_json,
    structural_work_units, JsonValue, SplErrorValue, SplValue, TrapCode, VmFault,
};
use crate::verifier::{verify_program, VerifyError, VerifyOptions};
use async_trait::async_trait;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct EffectRequest {
    pub seq: usize,
    pub kind: EffectKind,
    pub target: String,
    pub args: BTreeMap<String, JsonValue>,
    pub schema: Option<JsonValue>,
    pub decide_options: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct EffectStartEvent {
    pub seq: usize,
    pub kind: EffectKind,
    pub target: String,
    pub args: BTreeMap<String, JsonValue>,
    pub replayed: bool,
}

pub type LogCallback = Arc<dyn Fn(&str) + Send + Sync>;
pub type EffectStartCallback = Arc<dyn Fn(&EffectStartEvent) + Send + Sync>;
pub type EffectRecordedCallback = Arc<dyn Fn(&EffectRecord) + Send + Sync>;

fn truncate_display_json(v: &JsonValue, max_str_chars: usize) -> JsonValue {
    match v {
        JsonValue::String(s) => {
            let total = s.chars().count();
            if total > max_str_chars {
                let prefix: String = s.chars().take(max_str_chars).collect();
                JsonValue::String(format!("{prefix}... (+{} chars)", total - max_str_chars))
            } else {
                JsonValue::String(s.clone())
            }
        }
        JsonValue::Array(items) => JsonValue::Array(
            items
                .iter()
                .map(|item| truncate_display_json(item, max_str_chars))
                .collect(),
        ),
        JsonValue::Object(map) => {
            let mut out = BTreeMap::new();
            for (k, val) in map {
                out.insert(k.clone(), truncate_display_json(val, max_str_chars));
            }
            JsonValue::Object(out)
        }
        other => other.clone(),
    }
}

pub fn format_effect_args_for_display(
    args: &BTreeMap<String, JsonValue>,
    max_str_chars: usize,
    max_total_chars: usize,
) -> String {
    let truncated = truncate_display_json(&JsonValue::Object(args.clone()), max_str_chars);
    let json = canonical_json_stringify(&truncated).unwrap_or_else(|_| "{}".to_string());
    let total = json.chars().count();
    if total > max_total_chars {
        let prefix: String = json.chars().take(max_total_chars).collect();
        format!("{prefix}... (+{} chars)", total - max_total_chars)
    } else {
        json
    }
}

#[derive(Debug, Clone)]
pub struct EffectDispatchResult {
    pub outcome: EffectOutcome,
    pub non_normative_meta: Option<BTreeMap<String, JsonValue>>,
}

#[async_trait]
pub trait EffectDispatcher: Send + Sync {
    async fn dispatch(&self, req: EffectRequest) -> EffectDispatchResult;
    async fn shutdown(&self) {}
}

pub struct NoopDispatcher;

#[async_trait]
impl EffectDispatcher for NoopDispatcher {
    async fn dispatch(&self, req: EffectRequest) -> EffectDispatchResult {
        EffectDispatchResult {
            outcome: EffectOutcome::Error {
                error: SplErrorValue::new(
                    "NO_DISPATCHER",
                    format!("No effect dispatcher configured for {}:{}", req.kind.as_str(), req.target),
                    false,
                ),
            },
            non_normative_meta: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayMode {
    Live,
    Recovery,
    StrictReplay,
}

pub struct RunVmOptions<'a> {
    pub bytecode_text: &'a str,
    pub catalog: Option<&'a SignatureCatalog>,
    pub mounted_roots: Option<&'a BTreeSet<String>>,
    pub inputs: BTreeMap<String, JsonValue>,
    pub initial_state: BTreeMap<String, JsonValue>,
    pub limits: VmLimits,
    pub dispatcher: Arc<dyn EffectDispatcher>,
    pub replay_log: Vec<EffectRecord>,
    pub replay_mode: ReplayMode,
    pub wal_path: Option<PathBuf>,
    pub on_log: Option<LogCallback>,
    pub on_effect_start: Option<EffectStartCallback>,
    pub on_effect_recorded: Option<EffectRecordedCallback>,
}

#[derive(Debug)]
pub enum RunVmError {
    Verify(VerifyError),
    InputValidation(String),
}

impl std::fmt::Display for RunVmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunVmError::Verify(e) => write!(f, "{e}"),
            RunVmError::InputValidation(m) => write!(f, "INPUT_ERROR: {m}"),
        }
    }
}

impl std::error::Error for RunVmError {}

struct CallFrame {
    fn_idx: usize,
    pc: usize,
    locals: Vec<SplValue>,
}

#[derive(Debug, Clone, Copy)]
struct TryHandler {
    frame_index: usize,
    catch_pc: usize,
    stack_depth: usize,
}

/// Parse, statically verify, and execute `SPLB 6` bytecode deterministically.
pub async fn run_vm(opts: RunVmOptions<'_>) -> Result<NormativeTrace, RunVmError> {
    let prog = parse_bytecode(opts.bytecode_text)
        .map_err(|e| RunVmError::Verify(VerifyError::new(e.code, e.message)))?;
    let bytecode_sha = bytecode_sha256(opts.bytecode_text);

    let check_mounts = opts.replay_mode != ReplayMode::StrictReplay && opts.mounted_roots.is_some();
    verify_program(
        &prog,
        &VerifyOptions {
            catalog: opts.catalog,
            mounted_roots: opts.mounted_roots,
            max_operand_stack: opts.limits.max_operand_stack,
            check_mounts,
        },
    )
    .map_err(RunVmError::Verify)?;

    let mut engine = StackVm::new(prog, bytecode_sha, opts);
    let trace = engine.run().await?;
    engine.dispatcher.shutdown().await;
    Ok(trace)
}

struct StackVm {
    prog: BytecodeProgram,
    fn_index: BTreeMap<String, usize>,
    bytecode_sha: String,
    limits: VmLimits,
    dispatcher: Arc<dyn EffectDispatcher>,
    replay_log: Vec<EffectRecord>,
    replay_mode: ReplayMode,
    wal_path: Option<PathBuf>,
    on_log: Option<LogCallback>,
    on_effect_start: Option<EffectStartCallback>,
    on_effect_recorded: Option<EffectRecordedCallback>,

    raw_inputs: BTreeMap<String, JsonValue>,
    raw_initial_state: BTreeMap<String, JsonValue>,

    inputs: Vec<SplValue>,
    states: Vec<SplValue>,

    stack: Vec<SplValue>,
    frames: Vec<CallFrame>,
    try_handlers: Vec<TryHandler>,

    steps: usize,
    peak_call_depth: usize,
    peak_operand_stack: usize,
    peak_memory_bytes: usize,
    effects_total: usize,
    effects_by_kind: BTreeMap<EffectKind, usize>,
    recorded_effects: Vec<EffectRecord>,
}

impl StackVm {
    fn new(prog: BytecodeProgram, bytecode_sha: String, opts: RunVmOptions<'_>) -> Self {
        let mut fn_index = BTreeMap::new();
        for (i, f) in prog.functions.iter().enumerate() {
            fn_index.insert(f.name.clone(), i);
        }
        Self {
            prog,
            fn_index,
            bytecode_sha,
            limits: opts.limits,
            dispatcher: opts.dispatcher,
            replay_log: opts.replay_log,
            replay_mode: opts.replay_mode,
            wal_path: opts.wal_path,
            on_log: opts.on_log,
            on_effect_start: opts.on_effect_start,
            on_effect_recorded: opts.on_effect_recorded,
            raw_inputs: opts.inputs,
            raw_initial_state: opts.initial_state,
            inputs: Vec::new(),
            states: Vec::new(),
            stack: Vec::new(),
            frames: Vec::new(),
            try_handlers: Vec::new(),
            steps: 0,
            peak_call_depth: 0,
            peak_operand_stack: 0,
            peak_memory_bytes: 0,
            effects_total: 0,
            effects_by_kind: BTreeMap::new(),
            recorded_effects: Vec::new(),
        }
    }

    async fn run(&mut self) -> Result<NormativeTrace, RunVmError> {
        // Initialize inputs
        let mut inputs_snapshot = BTreeMap::new();
        for i in 0..self.prog.inputs.len() {
            let decl = self.prog.inputs[i].clone();
            let ty = self.prog.types[decl.type_idx].clone();
            let val = if let Some(raw_v) = self.raw_inputs.get(&decl.name) {
                validate_json_against_type(raw_v, &ty, &format!("inputs.{}", decl.name))
                    .map_err(RunVmError::InputValidation)?
            } else if decl.default_ref == "NONE" {
                return Err(RunVmError::InputValidation(format!(
                    "Missing required input '{}'",
                    decl.name
                )));
            } else {
                self.eval_init_ref(&decl.default_ref, &ty)
                    .await
                    .map_err(|e| RunVmError::InputValidation(format!("Input '{}' default init failed: {e}", decl.name)))?
            };
            inputs_snapshot.insert(decl.name.clone(), spl_value_to_json(&val));
            self.inputs.push(val);
        }

        // Initialize durable state
        let mut initial_state_snapshot = BTreeMap::new();
        for i in 0..self.prog.states.len() {
            let decl = self.prog.states[i].clone();
            let ty = self.prog.types[decl.type_idx].clone();
            let val = if let Some(raw_v) = self.raw_initial_state.get(&decl.name) {
                validate_json_against_type(raw_v, &ty, &format!("state.{}", decl.name))
                    .map_err(RunVmError::InputValidation)?
            } else {
                self.eval_init_ref(&decl.init_ref, &ty)
                    .await
                    .map_err(|e| RunVmError::InputValidation(format!("State '{}' init failed: {e}", decl.name)))?
            };
            initial_state_snapshot.insert(decl.name.clone(), spl_value_to_json(&val));
            self.states.push(val);
        }

        let main_idx = *self.fn_index.get("main").unwrap();
        let exec_res = self.execute_function(main_idx, Vec::new()).await;

        let result = match exec_res {
            Ok(ret_val) => {
                let mut final_state = BTreeMap::new();
                for (i, decl) in self.prog.states.iter().enumerate() {
                    final_state.insert(decl.name.clone(), spl_value_to_json(&self.states[i]));
                }
                VmResult::Ok {
                    value: spl_value_to_json(&ret_val),
                    final_state,
                    metrics: self.metrics(),
                }
            }
            Err(fault) => {
                let (trap_code, trap_message) = match fault {
                    VmFault::Trap { code, message } => (code, message),
                    VmFault::Recoverable(err) => (
                        TrapCode::UnhandledError,
                        format!("{}: {}", err.code, err.message),
                    ),
                };
                let (trap_fn, trap_pc) = match self.frames.last() {
                    Some(fr) => (
                        self.prog.functions[fr.fn_idx].name.clone(),
                        fr.pc.saturating_sub(1),
                    ),
                    None => ("main".to_string(), 0),
                };
                VmResult::Trap {
                    trap_code,
                    trap_message,
                    trap_pc,
                    trap_fn,
                    metrics: self.metrics(),
                }
            }
        };

        Ok(NormativeTrace {
            spec_version: "6".to_string(),
            bytecode_sha256: self.bytecode_sha.clone(),
            catalog_sha256: self.prog.catalog_sha256.clone(),
            inputs: inputs_snapshot,
            initial_state: initial_state_snapshot,
            limits: self.limits.clone(),
            effects: self.recorded_effects.clone(),
            result,
        })
    }

    async fn eval_init_ref(&mut self, init_ref: &str, expected_ty: &SplType) -> Result<SplValue, VmFault> {
        if let Some(fn_name) = init_ref.strip_prefix("fn:") {
            let idx = *self.fn_index.get(fn_name).ok_or_else(|| {
                VmFault::trap(TrapCode::InternalInvariant, format!("Missing init fn '{fn_name}'"))
            })?;
            return self.execute_function(idx, Vec::new()).await;
        }
        let c_idx = parse_indexed_ref(init_ref, 'c')
            .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e.message))?;
        let val = self.const_to_value(c_idx)?;
        let j = spl_value_to_json(&val);
        validate_json_against_type(&j, expected_ty, "$init")
            .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e))
    }

    fn metrics(&self) -> VmMetrics {
        VmMetrics {
            steps: self.steps,
            peak_call_depth: self.peak_call_depth,
            peak_operand_stack: self.peak_operand_stack,
            peak_memory_bytes: self.peak_memory_bytes,
            effects_count: self.effects_total,
        }
    }

    fn charge_steps(&mut self, delta: usize) -> Result<(), VmFault> {
        let next = self.steps.saturating_add(delta);
        if next > self.limits.max_steps {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!("Step limit exceeded ({} > {})", next, self.limits.max_steps),
            ));
        }
        self.steps = next;
        Ok(())
    }

    fn charge_work(&mut self, units: usize) -> Result<(), VmFault> {
        let extra = units / 64;
        if extra > 0 {
            self.charge_steps(extra)?;
        }
        Ok(())
    }

    fn push(&mut self, val: SplValue) -> Result<(), VmFault> {
        if self.stack.len() + 1 > self.limits.max_operand_stack {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!(
                    "Operand stack limit exceeded ({})",
                    self.limits.max_operand_stack
                ),
            ));
        }
        self.stack.push(val);
        if self.stack.len() > self.peak_operand_stack {
            self.peak_operand_stack = self.stack.len();
        }
        Ok(())
    }

    fn pop(&mut self) -> Result<SplValue, VmFault> {
        self.stack.pop().ok_or_else(|| {
            VmFault::trap(TrapCode::InternalInvariant, "Operand stack underflow")
        })
    }

    fn check_memory(&mut self) -> Result<(), VmFault> {
        let mut total = 0usize;
        for v in &self.inputs {
            total += logical_size_bytes(v);
        }
        let mut state_bytes = 0usize;
        for v in &self.states {
            state_bytes += logical_size_bytes(v);
        }
        if state_bytes > self.limits.max_state_bytes {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!(
                    "Durable state size exceeded ({} > {})",
                    state_bytes, self.limits.max_state_bytes
                ),
            ));
        }
        total += state_bytes;
        for v in &self.stack {
            total += logical_size_bytes(v);
        }
        for fr in &self.frames {
            for v in &fr.locals {
                total += logical_size_bytes(v);
            }
        }
        if total > self.peak_memory_bytes {
            self.peak_memory_bytes = total;
        }
        if total > self.limits.max_memory_bytes {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!(
                    "Logical memory limit exceeded ({} > {})",
                    total, self.limits.max_memory_bytes
                ),
            ));
        }
        Ok(())
    }

    fn push_frame(&mut self, fn_idx: usize, args: Vec<SplValue>) -> Result<(), VmFault> {
        if self.frames.len() + 1 > self.limits.max_call_depth {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!("Call depth limit exceeded ({})", self.limits.max_call_depth),
            ));
        }
        let locals_len = self.prog.functions[fn_idx].local_type_idxs.len();
        let mut locals = vec![SplValue::Null; locals_len];
        for (i, a) in args.into_iter().enumerate() {
            locals[i] = a;
        }
        self.frames.push(CallFrame {
            fn_idx,
            pc: 0,
            locals,
        });
        if self.frames.len() > self.peak_call_depth {
            self.peak_call_depth = self.frames.len();
        }
        Ok(())
    }

    fn const_to_value(&self, c_idx: usize) -> Result<SplValue, VmFault> {
        match self.prog.consts.get(c_idx) {
            Some(ConstEntry::Int(i)) => Ok(SplValue::Int(*i)),
            Some(ConstEntry::Float(f)) => Ok(SplValue::Float(normalize_float(*f)?)),
            Some(ConstEntry::String(s)) => Ok(SplValue::String(Arc::from(s.as_str()))),
            Some(ConstEntry::Json(j)) => Ok(SplValue::Json(Arc::new(j.clone()))),
            None => Err(VmFault::trap(
                TrapCode::InternalInvariant,
                format!("Const c{c_idx} out of bounds"),
            )),
        }
    }

    fn const_str(&self, ref_str: &str) -> Result<String, VmFault> {
        let c_idx = parse_indexed_ref(ref_str, 'c')
            .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e.message))?;
        match self.prog.consts.get(c_idx) {
            Some(ConstEntry::String(s)) => Ok(s.clone()),
            _ => Err(VmFault::trap(
                TrapCode::InternalInvariant,
                format!("Expected string const at {ref_str}"),
            )),
        }
    }

    fn resolve_schema(&self, ref_str: &str) -> Result<JsonValue, VmFault> {
        let s_idx = parse_indexed_ref(ref_str, 's')
            .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e.message))?;
        self.prog.schemas.get(s_idx).cloned().ok_or_else(|| {
            VmFault::trap(TrapCode::InternalInvariant, format!("Schema {ref_str} OOB"))
        })
    }

    fn resolve_type(&self, ref_str: &str) -> Result<SplType, VmFault> {
        let t_idx = parse_indexed_ref(ref_str, 't')
            .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e.message))?;
        self.prog.types.get(t_idx).cloned().ok_or_else(|| {
            VmFault::trap(TrapCode::InternalInvariant, format!("Type {ref_str} OOB"))
        })
    }

    async fn execute_function(
        &mut self,
        fn_idx: usize,
        args: Vec<SplValue>,
    ) -> Result<SplValue, VmFault> {
        let base_frame_depth = self.frames.len();
        self.push_frame(fn_idx, args)?;
        self.check_memory()?;

        loop {
            let (cur_fn_idx, pc) = {
                let fr = self.frames.last().ok_or_else(|| {
                    VmFault::trap(TrapCode::InternalInvariant, "Empty call frame stack")
                })?;
                (fr.fn_idx, fr.pc)
            };
            let ins = self.prog.functions[cur_fn_idx]
                .code
                .get(pc)
                .cloned()
                .ok_or_else(|| {
                    VmFault::trap(TrapCode::InternalInvariant, format!("PC {pc} out of bounds"))
                })?;

            self.frames.last_mut().unwrap().pc = pc + 1;

            match self.step_instruction(&ins, base_frame_depth).await {
                Ok(Some(ret_val)) => return Ok(ret_val),
                Ok(None) => {}
                Err(VmFault::Recoverable(err_val)) => {
                    // Unwind to innermost active TRY handler within this call root
                    if let Some(handler) = self.try_handlers.pop() {
                        if handler.frame_index >= base_frame_depth {
                            self.frames.truncate(handler.frame_index + 1);
                            self.stack.truncate(handler.stack_depth);
                            self.push(err_val.to_spl_record())?;
                            self.frames.last_mut().unwrap().pc = handler.catch_pc;
                            self.check_memory()?;
                            continue;
                        }
                    }
                    return Err(VmFault::Recoverable(err_val));
                }
                Err(trap @ VmFault::Trap { .. }) => {
                    // Uncatchable VM trap halts immediately
                    return Err(trap);
                }
            }
        }
    }

    async fn step_instruction(
        &mut self,
        ins: &crate::bytecode::Instruction,
        base_frame_depth: usize,
    ) -> Result<Option<SplValue>, VmFault> {
        self.charge_steps(1)?;

        match ins.op.as_str() {
            "PUSH_CONST" => {
                let c_idx = parse_indexed_ref(&ins.args[0], 'c')
                    .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e.message))?;
                let v = self.const_to_value(c_idx)?;
                self.push(v)?;
            }
            "PUSH_NULL" => self.push(SplValue::Null)?,
            "PUSH_TRUE" => self.push(SplValue::Bool(true))?,
            "PUSH_FALSE" => self.push(SplValue::Bool(false))?,
            "POP" => {
                self.pop()?;
            }
            "DUP" => {
                let top = self.stack.last().cloned().ok_or_else(|| {
                    VmFault::trap(TrapCode::InternalInvariant, "DUP on empty stack")
                })?;
                self.push(top)?;
            }
            "LOAD_LOCAL" => {
                let slot: usize = ins.args[0].parse().unwrap();
                let v = self.frames.last().unwrap().locals[slot].clone();
                self.push(v)?;
            }
            "STORE_LOCAL" => {
                let slot: usize = ins.args[0].parse().unwrap();
                let v = self.pop()?;
                self.frames.last_mut().unwrap().locals[slot] = v;
                self.check_memory()?;
            }
            "LOAD_INPUT" => {
                let idx: usize = ins.args[0].parse().unwrap();
                let v = self.inputs[idx].clone();
                self.push(v)?;
            }
            "LOAD_STATE" => {
                let idx: usize = ins.args[0].parse().unwrap();
                let v = self.states[idx].clone();
                self.push(v)?;
            }
            "STORE_STATE" => {
                let idx: usize = ins.args[0].parse().unwrap();
                let v = self.pop()?;
                self.states[idx] = v;
                self.check_memory()?;
            }
            "IADD" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                let r = a.checked_add(b).ok_or_else(|| {
                    VmFault::trap(TrapCode::NumOverflow, format!("Integer overflow: {a} + {b}"))
                })?;
                self.push(SplValue::Int(r))?;
            }
            "ISUB" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                let r = a.checked_sub(b).ok_or_else(|| {
                    VmFault::trap(TrapCode::NumOverflow, format!("Integer overflow: {a} - {b}"))
                })?;
                self.push(SplValue::Int(r))?;
            }
            "IMUL" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                let r = a.checked_mul(b).ok_or_else(|| {
                    VmFault::trap(TrapCode::NumOverflow, format!("Integer overflow: {a} * {b}"))
                })?;
                self.push(SplValue::Int(r))?;
            }
            "IDIV" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                if b == 0 {
                    return Err(VmFault::trap(TrapCode::DivByZero, "Integer division by zero"));
                }
                let r = a.checked_div(b).ok_or_else(|| {
                    VmFault::trap(TrapCode::NumOverflow, "Integer overflow: INT64_MIN / -1")
                })?;
                self.push(SplValue::Int(r))?;
            }
            "IMOD" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                if b == 0 {
                    return Err(VmFault::trap(TrapCode::DivByZero, "Integer modulo by zero"));
                }
                let r = a.checked_rem(b).ok_or_else(|| {
                    VmFault::trap(TrapCode::NumOverflow, "Integer overflow: INT64_MIN % -1")
                })?;
                self.push(SplValue::Int(r))?;
            }
            "INEG" => {
                let a = expect_int(self.pop()?)?;
                let r = a.checked_neg().ok_or_else(|| {
                    VmFault::trap(TrapCode::NumOverflow, "Integer overflow: -INT64_MIN")
                })?;
                self.push(SplValue::Int(r))?;
            }
            "BIT_AND" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(a & b))?;
            }
            "BIT_OR" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(a | b))?;
            }
            "BIT_XOR" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(a ^ b))?;
            }
            "BIT_NOT" => {
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(!a))?;
            }
            "SHL" => {
                let n = expect_shift(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(a.wrapping_shl(n)))?;
            }
            "SHR" => {
                let n = expect_shift(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(a.wrapping_shr(n)))?;
            }
            "USHR" => {
                let n = expect_shift(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Int(((a as u64).wrapping_shr(n)) as i64))?;
            }
            "FADD" => {
                let b = expect_float(self.pop()?)?;
                let a = expect_float(self.pop()?)?;
                self.push(SplValue::Float(normalize_float(a + b)?))?;
            }
            "FSUB" => {
                let b = expect_float(self.pop()?)?;
                let a = expect_float(self.pop()?)?;
                self.push(SplValue::Float(normalize_float(a - b)?))?;
            }
            "FMUL" => {
                let b = expect_float(self.pop()?)?;
                let a = expect_float(self.pop()?)?;
                self.push(SplValue::Float(normalize_float(a * b)?))?;
            }
            "FDIV" => {
                let b = expect_float(self.pop()?)?;
                let a = expect_float(self.pop()?)?;
                self.push(SplValue::Float(normalize_float(a / b)?))?;
            }
            "FNEG" => {
                let a = expect_float(self.pop()?)?;
                self.push(SplValue::Float(normalize_float(-a)?))?;
            }
            "EQ" | "NEQ" => {
                let b = self.pop()?;
                let a = self.pop()?;
                let w = structural_work_units(&a).max(structural_work_units(&b));
                self.charge_work(w)?;
                let eq = deep_equal_spl(&a, &b);
                self.push(SplValue::Bool(if ins.op == "EQ" { eq } else { !eq }))?;
            }
            "ILT" | "ILE" | "IGT" | "IGE" => {
                let b = expect_int(self.pop()?)?;
                let a = expect_int(self.pop()?)?;
                let r = match ins.op.as_str() {
                    "ILT" => a < b,
                    "ILE" => a <= b,
                    "IGT" => a > b,
                    _ => a >= b,
                };
                self.push(SplValue::Bool(r))?;
            }
            "FLT" | "FLE" | "FGT" | "FGE" => {
                let b = expect_float(self.pop()?)?;
                let a = expect_float(self.pop()?)?;
                let r = match ins.op.as_str() {
                    "FLT" => a < b,
                    "FLE" => a <= b,
                    "FGT" => a > b,
                    _ => a >= b,
                };
                self.push(SplValue::Bool(r))?;
            }
            "SLT" | "SLE" | "SGT" | "SGE" => {
                let b = expect_string(self.pop()?)?;
                let a = expect_string(self.pop()?)?;
                let r = match ins.op.as_str() {
                    "SLT" => a.as_ref() < b.as_ref(),
                    "SLE" => a.as_ref() <= b.as_ref(),
                    "SGT" => a.as_ref() > b.as_ref(),
                    _ => a.as_ref() >= b.as_ref(),
                };
                self.push(SplValue::Bool(r))?;
            }
            "NOT" => {
                let a = expect_bool(self.pop()?)?;
                self.push(SplValue::Bool(!a))?;
            }
            "IS_NULL" => {
                let a = self.pop()?;
                self.push(SplValue::Bool(matches!(a, SplValue::Null)))?;
            }
            "CAST_I2F" => {
                let a = expect_int(self.pop()?)?;
                self.push(SplValue::Float(normalize_float(a as f64)?))?;
            }
            "CAST_F2I" => {
                let a = expect_float(self.pop()?)?;
                self.push(SplValue::Int(cast_float_to_int(a)?))?;
            }
            "CAST_JSON" => {
                let schema = self.resolve_schema(&ins.args[0])?;
                let target_ty = self.resolve_type(&ins.args[1])?;
                let raw = self.pop()?;
                let j = spl_value_to_json(&raw);
                let coerced = validate_and_coerce(&j, Some(&schema), &target_ty, "$")
                    .map_err(|m| VmFault::recoverable("CAST_ERROR", m, false))?;
                self.push(coerced)?;
                self.check_memory()?;
            }
            "STR_CONCAT" => {
                let n: usize = ins.args[0].parse().unwrap();
                let mut parts = Vec::with_capacity(n);
                for _ in 0..n {
                    parts.push(expect_string(self.pop()?)?);
                }
                parts.reverse();
                let total_len: usize = parts.iter().map(|s| s.len()).sum();
                let mut out = String::with_capacity(total_len);
                let mut cp_count = 0usize;
                for p in &parts {
                    out.push_str(p);
                    cp_count += p.chars().count();
                }
                self.charge_work(cp_count)?;
                self.push(SplValue::String(Arc::from(out.as_str())))?;
                self.check_memory()?;
            }
            "FMT_VAL" => {
                let v = self.pop()?;
                let s = format_value_for_template(&v)?;
                self.push(SplValue::String(Arc::from(s.as_str())))?;
                self.check_memory()?;
            }
            "MAKE_LIST" => {
                let n: usize = ins.args[0].parse().unwrap();
                let mut items = Vec::with_capacity(n);
                for _ in 0..n {
                    items.push(self.pop()?);
                }
                items.reverse();
                self.charge_work(n)?;
                self.push(SplValue::List(Arc::new(items)))?;
                self.check_memory()?;
            }
            "MAKE_REC" | "MAKE_MAP" => {
                let n: usize = ins.args[0].parse().unwrap();
                let mut pairs = Vec::with_capacity(n);
                for _ in 0..n {
                    let v = self.pop()?;
                    let k = expect_string(self.pop()?)?;
                    pairs.push((k.to_string(), v));
                }
                pairs.reverse();
                let mut map = BTreeMap::new();
                for (k, v) in pairs {
                    map.insert(k, v);
                }
                self.charge_work(n)?;
                let val = if ins.op == "MAKE_MAP" {
                    SplValue::Map(Arc::new(map))
                } else {
                    SplValue::Record(Arc::new(map))
                };
                self.push(val)?;
                self.check_memory()?;
            }
            "GET_FIELD" => {
                let key = self.const_str(&ins.args[0])?;
                let obj = self.pop()?;
                let SplValue::Record(rec) = obj else {
                    return Err(VmFault::trap(
                        TrapCode::InternalInvariant,
                        "GET_FIELD on non-record",
                    ));
                };
                let val = rec.get(&key).cloned().ok_or_else(|| {
                    VmFault::trap(
                        TrapCode::InternalInvariant,
                        format!("GET_FIELD missing key '{key}'"),
                    )
                })?;
                self.push(val)?;
            }
            "GET_FIELD_OPT" => {
                let key = self.const_str(&ins.args[0])?;
                let obj = self.pop()?;
                match obj {
                    SplValue::Null => self.push(SplValue::Null)?,
                    SplValue::Record(rec) => {
                        let val = rec.get(&key).cloned().unwrap_or(SplValue::Null);
                        self.push(val)?;
                    }
                    _ => {
                        return Err(VmFault::trap(
                            TrapCode::InternalInvariant,
                            "GET_FIELD_OPT on non-record",
                        ))
                    }
                }
            }
            "SET_FIELD" => {
                let key = self.const_str(&ins.args[0])?;
                let new_val = self.pop()?;
                let mut obj = self.pop()?;
                let SplValue::Record(ref mut rec_arc) = obj else {
                    return Err(VmFault::trap(
                        TrapCode::InternalInvariant,
                        "SET_FIELD on non-record",
                    ));
                };
                let rec = Arc::make_mut(rec_arc);
                rec.insert(key, new_val);
                self.push(obj)?;
                self.check_memory()?;
            }
            "GET_INDEX" | "GET_INDEX_OPT" => {
                let idx = self.pop()?;
                let col = self.pop()?;
                let opt = ins.op == "GET_INDEX_OPT";
                if opt && matches!(col, SplValue::Null) {
                    self.push(SplValue::Null)?;
                    return Ok(None);
                }
                match col {
                    SplValue::List(xs) => {
                        let i = expect_int(idx)?;
                        if i < 0 || (i as usize) >= xs.len() {
                            return Err(VmFault::trap(
                                TrapCode::IndexOutOfBounds,
                                format!("List index {i} out of bounds (len {})", xs.len()),
                            ));
                        }
                        self.push(xs[i as usize].clone())?;
                    }
                    SplValue::String(s) => {
                        let i = expect_int(idx)?;
                        let ch = code_point_at(&s, i)?;
                        self.push(SplValue::String(Arc::from(ch.as_str())))?;
                    }
                    SplValue::Map(m) => {
                        let k = expect_string(idx)?;
                        match m.get(k.as_ref()) {
                            Some(v) => self.push(v.clone())?,
                            None if opt => self.push(SplValue::Null)?,
                            None => {
                                return Err(VmFault::recoverable(
                                    "KEY_NOT_FOUND",
                                    format!("Map key '{k}' not found"),
                                    false,
                                ));
                            }
                        }
                    }
                    _ => {
                        return Err(VmFault::trap(
                            TrapCode::InternalInvariant,
                            "GET_INDEX on non-indexable value",
                        ))
                    }
                }
            }
            "SET_INDEX" => {
                let new_val = self.pop()?;
                let idx = self.pop()?;
                let mut col = self.pop()?;
                match col {
                    SplValue::List(ref mut xs_arc) => {
                        let i = expect_int(idx)?;
                        if i < 0 || (i as usize) >= xs_arc.len() {
                            return Err(VmFault::trap(
                                TrapCode::IndexOutOfBounds,
                                format!("List index {i} out of bounds (len {})", xs_arc.len()),
                            ));
                        }
                        let xs = Arc::make_mut(xs_arc);
                        xs[i as usize] = new_val;
                    }
                    SplValue::Map(ref mut m_arc) => {
                        let k = expect_string(idx)?;
                        let m = Arc::make_mut(m_arc);
                        m.insert(k.to_string(), new_val);
                    }
                    _ => {
                        return Err(VmFault::trap(
                            TrapCode::InternalInvariant,
                            "SET_INDEX on non-indexable value",
                        ))
                    }
                }
                self.push(col)?;
                self.check_memory()?;
            }
            "LIST_LEN" => {
                let xs = self.pop()?;
                let SplValue::List(list) = xs else {
                    return Err(VmFault::trap(
                        TrapCode::InternalInvariant,
                        "LIST_LEN on non-list",
                    ));
                };
                self.push(SplValue::Int(list.len() as i64))?;
            }
            "JMP" => {
                let target: usize = ins.args[0].parse().unwrap();
                self.frames.last_mut().unwrap().pc = target;
            }
            "JMP_IF_FALSE" => {
                let target: usize = ins.args[0].parse().unwrap();
                let cond = expect_bool(self.pop()?)?;
                if !cond {
                    self.frames.last_mut().unwrap().pc = target;
                }
            }
            "JMP_IF_TRUE" => {
                let target: usize = ins.args[0].parse().unwrap();
                let cond = expect_bool(self.pop()?)?;
                if cond {
                    self.frames.last_mut().unwrap().pc = target;
                }
            }
            "JMP_IF_NULL" => {
                let target: usize = ins.args[0].parse().unwrap();
                let is_null = matches!(self.stack.last(), Some(SplValue::Null));
                if is_null {
                    self.frames.last_mut().unwrap().pc = target;
                }
            }
            "JMP_IF_NOT_NULL" => {
                let target: usize = ins.args[0].parse().unwrap();
                let is_null = matches!(self.stack.last(), Some(SplValue::Null));
                if !is_null {
                    self.frames.last_mut().unwrap().pc = target;
                }
            }
            "CALL_FN" => {
                let callee_name = &ins.args[0];
                let arity: usize = ins.args[1].parse().unwrap();
                let mut args = Vec::with_capacity(arity);
                for _ in 0..arity {
                    args.push(self.pop()?);
                }
                args.reverse();
                let callee_idx = *self.fn_index.get(callee_name).ok_or_else(|| {
                    VmFault::trap(
                        TrapCode::InternalInvariant,
                        format!("Unknown callee '{callee_name}'"),
                    )
                })?;
                self.push_frame(callee_idx, args)?;
                self.check_memory()?;
            }
            "CALL_BUILTIN" => {
                let id = &ins.args[0];
                let arity: usize = ins.args[1].parse().unwrap();
                let mut args = Vec::with_capacity(arity);
                for _ in 0..arity {
                    args.push(self.pop()?);
                }
                args.reverse();
                let (res, work) = if id == "log" {
                    if args.is_empty() {
                        return Err(VmFault::trap(
                            TrapCode::InternalInvariant,
                            "builtin log: expected at least 1 arg",
                        ));
                    }
                    let message = format_log_args(&args)?;
                    if let Some(cb) = &self.on_log {
                        cb(&message);
                    } else {
                        use std::io::Write;
                        let mut stderr = std::io::stderr();
                        let _ = writeln!(stderr, "[log] {message}");
                        let _ = stderr.flush();
                    }
                    let w = message.chars().count();
                    (SplValue::Null, w)
                } else {
                    call_builtin(id, &args)?
                };
                self.charge_work(work)?;
                self.push(res)?;
                self.check_memory()?;
            }
            "RET" => {
                let ret_val = self.pop()?;
                self.frames.pop();
                if self.frames.len() == base_frame_depth {
                    return Ok(Some(ret_val));
                }
                self.push(ret_val)?;
            }
            "TRY_PUSH" => {
                let catch_pc: usize = ins.args[0].parse().unwrap();
                self.try_handlers.push(TryHandler {
                    frame_index: self.frames.len() - 1,
                    catch_pc,
                    stack_depth: self.stack.len(),
                });
            }
            "TRY_POP" => {
                self.try_handlers.pop().ok_or_else(|| {
                    VmFault::trap(TrapCode::InternalInvariant, "TRY_POP on empty handler stack")
                })?;
            }
            // --- Effects ---
            "EFF_ASK" => {
                let profile = self.const_str(&ins.args[0])?;
                let schema = self.resolve_schema(&ins.args[1])?;
                let ret_ty = self.resolve_type(&ins.args[2])?;
                let has_opts = ins.args[3] == "1";
                let mut eff_args = BTreeMap::new();
                if has_opts {
                    let opts_v = self.pop()?;
                    if let JsonValue::Object(m) = spl_value_to_json(&opts_v) {
                        eff_args.extend(m);
                    }
                }
                let prompt = expect_string(self.pop()?)?;
                eff_args.insert("prompt".into(), JsonValue::String(prompt.to_string()));
                let val = self
                    .invoke_effect(
                        EffectKind::ModelAsk,
                        profile,
                        eff_args,
                        Some(schema.clone()),
                        None,
                        |j| validate_and_coerce(j, Some(&schema), &ret_ty, "$"),
                        "MODEL_SCHEMA_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_DECIDE" => {
                let profile = self.const_str(&ins.args[0])?;
                let c_opts_idx = parse_indexed_ref(&ins.args[1], 'c')
                    .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e.message))?;
                let options_list: Vec<String> = match self.prog.consts.get(c_opts_idx) {
                    Some(ConstEntry::Json(JsonValue::Array(arr))) => arr
                        .iter()
                        .filter_map(|v| match v {
                            JsonValue::String(s) => Some(s.clone()),
                            _ => None,
                        })
                        .collect(),
                    _ => {
                        return Err(VmFault::trap(
                            TrapCode::InternalInvariant,
                            "EFF_DECIDE options must be JSON string array",
                        ))
                    }
                };
                let ret_ty = self.resolve_type(&ins.args[2])?;
                let has_cfg = ins.args[3] == "1";
                let mut eff_args = BTreeMap::new();
                if has_cfg {
                    let cfg_v = self.pop()?;
                    if let JsonValue::Object(m) = spl_value_to_json(&cfg_v) {
                        eff_args.extend(m);
                    }
                }
                let prompt = expect_string(self.pop()?)?;

                let has_min_conf = eff_args.contains_key("min_confidence");
                if let Some(mc_v) = eff_args.get("min_confidence") {
                    let mc = match mc_v {
                        JsonValue::Float(f) => *f,
                        JsonValue::Int(i) => *i as f64,
                        _ => f64::NAN,
                    };
                    if !mc.is_finite() || !(0.0..=1.0).contains(&mc) {
                        return Err(VmFault::recoverable(
                            "INVALID_ARGUMENT",
                            format!("min_confidence must be in [0.0, 1.0], got {mc}"),
                            false,
                        ));
                    }
                }

                eff_args.insert(
                    "options".into(),
                    JsonValue::Array(
                        options_list
                            .iter()
                            .map(|s| JsonValue::String(s.clone()))
                            .collect(),
                    ),
                );
                eff_args.insert("prompt".into(), JsonValue::String(prompt.to_string()));
                let opts_clone = options_list.clone();
                let val = self
                    .invoke_effect(
                        EffectKind::ModelDecide,
                        profile,
                        eff_args,
                        None,
                        Some(options_list),
                        |j| {
                            if matches!(j, JsonValue::Null) && !has_min_conf {
                                return Err("Decision API returned null without min_confidence".into());
                            }
                            if let JsonValue::String(s) = j {
                                if !opts_clone.contains(s) {
                                    return Err(format!("Decision choice '{s}' not in allowed options"));
                                }
                            }
                            validate_json_against_type(j, &ret_ty, "$")
                        },
                        "MODEL_SCHEMA_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_WEB_SEARCH" => {
                let has_opts = ins.args[0] == "1";
                let mut eff_args = BTreeMap::new();
                if has_opts {
                    let opts_v = self.pop()?;
                    if let JsonValue::Object(m) = spl_value_to_json(&opts_v) {
                        eff_args.extend(m);
                    }
                }
                let query = expect_string(self.pop()?)?;
                eff_args.insert("query".into(), JsonValue::String(query.to_string()));
                let expected = SplType::List(Box::new(SplType::web_search_result_type()));
                let val = self
                    .invoke_effect(
                        EffectKind::WebSearch,
                        "search".to_string(),
                        eff_args,
                        None,
                        None,
                        |j| validate_json_against_type(j, &expected, "$"),
                        "TOOL_SCHEMA_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_WEB_FETCH" => {
                let has_opts = ins.args[0] == "1";
                let mut eff_args = BTreeMap::new();
                if has_opts {
                    let opts_v = self.pop()?;
                    if let JsonValue::Object(m) = spl_value_to_json(&opts_v) {
                        eff_args.extend(m);
                    }
                }
                let url_s = expect_string(self.pop()?)?;
                eff_args.insert("url".into(), JsonValue::String(url_s.to_string()));
                let expected = SplType::web_fetch_response_type();
                let val = self
                    .invoke_effect(
                        EffectKind::WebFetch,
                        "fetch".to_string(),
                        eff_args,
                        None,
                        None,
                        |j| validate_json_against_type(j, &expected, "$"),
                        "TOOL_SCHEMA_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_FS" => {
                let fs_op = ins.args[0].clone();
                let root = self.const_str(&ins.args[1])?;
                let needs_content = fs_op == "write" || fs_op == "append";
                let content = if needs_content {
                    Some(expect_string(self.pop()?)?.to_string())
                } else {
                    None
                };
                let path_s = expect_string(self.pop()?)?.to_string();
                let mut eff_args = BTreeMap::new();
                eff_args.insert("op".into(), JsonValue::String(fs_op.clone()));
                eff_args.insert("path".into(), JsonValue::String(path_s));
                eff_args.insert("root".into(), JsonValue::String(root.clone()));
                if let Some(c) = content {
                    eff_args.insert("content".into(), JsonValue::String(c));
                }
                let expected = match fs_op.as_str() {
                    "read" => SplType::String,
                    "write" | "append" => SplType::Null,
                    "exists" => SplType::Bool,
                    "list" => SplType::List(Box::new(SplType::String)),
                    _ => SplType::fs_stat_type(),
                };
                let val = self
                    .invoke_effect(
                        EffectKind::Fs,
                        format!("{root}:{fs_op}"),
                        eff_args,
                        None,
                        None,
                        |j| validate_json_against_type(j, &expected, "$"),
                        "FS_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_SHELL" => {
                let profile = self.const_str(&ins.args[0])?;
                let arg_rec = self.pop()?;
                let eff_args = match spl_value_to_json(&arg_rec) {
                    JsonValue::Object(m) => m,
                    _ => BTreeMap::new(),
                };
                let expected = SplType::shell_result_type();
                let val = self
                    .invoke_effect(
                        EffectKind::Shell,
                        profile,
                        eff_args,
                        None,
                        None,
                        |j| validate_json_against_type(j, &expected, "$"),
                        "SHELL_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_JS_TOOL" => {
                let name = self.const_str(&ins.args[0])?;
                let schema = self.resolve_schema(&ins.args[1])?;
                let ret_ty = self.resolve_type(&ins.args[2])?;
                let arg_rec = self.pop()?;
                let eff_args = match spl_value_to_json(&arg_rec) {
                    JsonValue::Object(m) => m,
                    _ => BTreeMap::new(),
                };
                let val = self
                    .invoke_effect(
                        EffectKind::JsTool,
                        name,
                        eff_args,
                        Some(schema.clone()),
                        None,
                        |j| validate_and_coerce(j, Some(&schema), &ret_ty, "$"),
                        "TOOL_SCHEMA_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            "EFF_MCP_TOOL" => {
                let srv = self.const_str(&ins.args[0])?;
                let tool = self.const_str(&ins.args[1])?;
                let schema = self.resolve_schema(&ins.args[2])?;
                let ret_ty = self.resolve_type(&ins.args[3])?;
                let arg_rec = self.pop()?;
                let eff_args = match spl_value_to_json(&arg_rec) {
                    JsonValue::Object(m) => m,
                    _ => BTreeMap::new(),
                };
                let val = self
                    .invoke_effect(
                        EffectKind::McpTool,
                        format!("{srv}.{tool}"),
                        eff_args,
                        Some(schema.clone()),
                        None,
                        |j| validate_and_coerce(j, Some(&schema), &ret_ty, "$"),
                        "TOOL_SCHEMA_ERROR",
                    )
                    .await?;
                self.push(val)?;
                self.check_memory()?;
            }
            other => {
                return Err(VmFault::trap(
                    TrapCode::InternalInvariant,
                    format!("Unknown opcode '{other}'"),
                ));
            }
        }

        Ok(None)
    }

    async fn invoke_effect<F>(
        &mut self,
        kind: EffectKind,
        target: String,
        args: BTreeMap<String, JsonValue>,
        schema: Option<JsonValue>,
        decide_options: Option<Vec<String>>,
        validate: F,
        schema_err_code: &str,
    ) -> Result<SplValue, VmFault>
    where
        F: Fn(&JsonValue) -> Result<SplValue, String>,
    {
        // Budget checks
        if self.effects_total + 1 > self.limits.max_effects_total {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!(
                    "Total effect budget exceeded ({})",
                    self.limits.max_effects_total
                ),
            ));
        }
        let kind_count = *self.effects_by_kind.get(&kind).unwrap_or(&0);
        let kind_cap = self
            .limits
            .max_effects_by_kind
            .get(kind.as_str())
            .copied()
            .unwrap_or(self.limits.max_effects_total);
        if kind_count + 1 > kind_cap {
            return Err(VmFault::trap(
                TrapCode::LimitExceeded,
                format!("Effect budget exceeded for '{}' ({})", kind.as_str(), kind_cap),
            ));
        }

        let seq = self.effects_total;
        self.effects_total += 1;
        *self.effects_by_kind.entry(kind).or_insert(0) += 1;

        // Replay / Recovery check
        if seq < self.replay_log.len() {
            let rec = self.replay_log[seq].clone();
            let args_canon = canonical_json_stringify(&JsonValue::Object(args.clone()))
                .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e))?;
            let rec_args_canon = canonical_json_stringify(&JsonValue::Object(rec.args.clone()))
                .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e))?;
            if rec.seq != seq || rec.kind != kind || rec.target != target || rec_args_canon != args_canon {
                return Err(VmFault::trap(
                    TrapCode::ReplayDivergence,
                    format!(
                        "Replay divergence at seq {seq}: expected ({}, {}, {}), got ({}, {}, {})",
                        rec.kind.as_str(),
                        rec.target,
                        rec_args_canon,
                        kind.as_str(),
                        target,
                        args_canon
                    ),
                ));
            }
            if let Some(cb) = &self.on_effect_start {
                cb(&EffectStartEvent {
                    seq,
                    kind,
                    target: target.clone(),
                    args: args.clone(),
                    replayed: true,
                });
            }
            self.recorded_effects.push(rec.clone());
            return match rec.outcome {
                EffectOutcome::Ok { value, .. } => validate(&value)
                    .map_err(|m| VmFault::recoverable(schema_err_code, m, false)),
                EffectOutcome::Error { error } => Err(VmFault::Recoverable(error)),
            };
        }

        if self.replay_mode == ReplayMode::StrictReplay {
            return Err(VmFault::trap(
                TrapCode::ReplayDivergence,
                format!(
                    "Strict replay log exhausted at seq {seq} (attempted {}:{})",
                    kind.as_str(),
                    target
                ),
            ));
        }

        if let Some(cb) = &self.on_effect_start {
            cb(&EffectStartEvent {
                seq,
                kind,
                target: target.clone(),
                args: args.clone(),
                replayed: false,
            });
        }

        // Live dispatch
        let dispatch_res = self
            .dispatcher
            .dispatch(EffectRequest {
                seq,
                kind,
                target: target.clone(),
                args: args.clone(),
                schema,
                decide_options,
            })
            .await;

        let (final_outcome, validated_ret) = match dispatch_res.outcome {
            EffectOutcome::Ok {
                value,
                decision_scores,
                confidence,
            } => match validate(&value) {
                Ok(spl_val) => {
                    let normalized = spl_value_to_json(&spl_val);
                    (
                        EffectOutcome::Ok {
                            value: normalized,
                            decision_scores,
                            confidence,
                        },
                        Ok(spl_val),
                    )
                }
                Err(msg) => {
                    let err = SplErrorValue::new(
                        schema_err_code,
                        msg,
                        schema_err_code == "MODEL_SCHEMA_ERROR",
                    );
                    (
                        EffectOutcome::Error { error: err.clone() },
                        Err(VmFault::Recoverable(err)),
                    )
                }
            },
            EffectOutcome::Error { error } => (
                EffectOutcome::Error {
                    error: error.clone(),
                },
                Err(VmFault::Recoverable(error)),
            ),
        };

        let record = EffectRecord {
            seq,
            kind,
            target,
            args,
            outcome: final_outcome,
            non_normative_meta: dispatch_res.non_normative_meta,
        };

        if let Some(wal) = &self.wal_path {
            append_wal_record(wal, &record)
                .map_err(|e| VmFault::trap(TrapCode::InternalInvariant, e))?;
        }

        if let Some(cb) = &self.on_effect_recorded {
            cb(&record);
        }

        self.recorded_effects.push(record);
        validated_ret
    }
}

fn expect_int(v: SplValue) -> Result<i64, VmFault> {
    match v {
        SplValue::Int(i) => Ok(i),
        _ => Err(VmFault::trap(TrapCode::InternalInvariant, "Expected int")),
    }
}

fn expect_float(v: SplValue) -> Result<f64, VmFault> {
    match v {
        SplValue::Float(f) => Ok(f),
        _ => Err(VmFault::trap(TrapCode::InternalInvariant, "Expected float")),
    }
}

fn expect_bool(v: SplValue) -> Result<bool, VmFault> {
    match v {
        SplValue::Bool(b) => Ok(b),
        _ => Err(VmFault::trap(TrapCode::InternalInvariant, "Expected bool")),
    }
}

fn expect_string(v: SplValue) -> Result<Arc<str>, VmFault> {
    match v {
        SplValue::String(s) => Ok(s),
        _ => Err(VmFault::trap(TrapCode::InternalInvariant, "Expected string")),
    }
}

fn expect_shift(v: SplValue) -> Result<u32, VmFault> {
    let n = expect_int(v)?;
    if !(0..=63).contains(&n) {
        return Err(VmFault::trap(
            TrapCode::ShiftOutOfRange,
            format!("Shift count {n} out of range [0, 63]"),
        ));
    }
    Ok(n as u32)
}
