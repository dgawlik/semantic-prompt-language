use crate::bytecode::{parse_indexed_ref, BytecodeFunction, BytecodeProgram, ConstEntry};
use crate::catalog::SignatureCatalog;
use crate::types::{are_eq_compatible, is_assignable, unify_types, SplType};
use crate::value::JsonValue;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyError {
    pub code: &'static str,
    pub message: String,
}

impl VerifyError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for VerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for VerifyError {}

#[derive(Debug, Clone, Default)]
pub struct VerifyOptions<'a> {
    pub catalog: Option<&'a SignatureCatalog>,
    pub mounted_roots: Option<&'a BTreeSet<String>>,
    pub max_operand_stack: usize,
    pub check_mounts: bool,
}

impl<'a> VerifyOptions<'a> {
    pub fn with_defaults() -> Self {
        Self {
            catalog: None,
            mounted_roots: None,
            max_operand_stack: 1024,
            check_mounts: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum SlotRef {
    Local(usize),
    Input(usize),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Provenance {
    None,
    FromSlot(SlotRef),
    NullLit,
    NullCheck { target: SlotRef, is_eq_null: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AbsVal {
    ty: SplType,
    prov: Provenance,
}

impl AbsVal {
    fn simple(ty: SplType) -> Self {
        Self {
            ty,
            prov: Provenance::None,
        }
    }

    fn from_slot(ty: SplType, slot: SlotRef) -> Self {
        Self {
            ty,
            prov: Provenance::FromSlot(slot),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AbsState {
    stack: Vec<AbsVal>,
    handlers: Vec<(usize, usize)>, // (catch_pc, stack_depth)
    init_locals: BTreeSet<usize>,
    non_null: BTreeSet<SlotRef>,
}

/// Run mandatory static bytecode verification (VM-SPEC.md §3).
pub fn verify_program(prog: &BytecodeProgram, opts: &VerifyOptions<'_>) -> Result<(), VerifyError> {
    let max_stack = if opts.max_operand_stack == 0 {
        1024
    } else {
        opts.max_operand_stack
    };

    // --- Phase 1: Structural & Pool Index Validation ---
    let mut fn_map: BTreeMap<&str, &BytecodeFunction> = BTreeMap::new();
    for f in &prog.functions {
        if fn_map.insert(f.name.as_str(), f).is_some() {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!("Duplicate function '{}'", f.name),
            ));
        }
        if f.ret_type_idx >= prog.types.len() {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!("FN {}: ret type t{} out of bounds", f.name, f.ret_type_idx),
            ));
        }
        for &pt in &f.param_type_idxs {
            if pt >= prog.types.len() {
                return Err(VerifyError::new(
                    "VERIFY_SYNTAX",
                    format!("FN {}: param type t{pt} out of bounds", f.name),
                ));
            }
        }
        if f.local_type_idxs.len() < f.param_type_idxs.len() {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!(
                    "FN {}: locals count ({}) < param count ({})",
                    f.name,
                    f.local_type_idxs.len(),
                    f.param_type_idxs.len()
                ),
            ));
        }
        for (slot, &lt) in f.local_type_idxs.iter().enumerate() {
            if lt >= prog.types.len() {
                return Err(VerifyError::new(
                    "VERIFY_SYNTAX",
                    format!("FN {}: local slot {slot} type t{lt} out of bounds", f.name),
                ));
            }
            if slot < f.param_type_idxs.len() && lt != f.param_type_idxs[slot] {
                return Err(VerifyError::new(
                    "VERIFY_TYPE_ERROR",
                    format!(
                        "FN {}: local slot {slot} type t{lt} does not match param type t{}",
                        f.name, f.param_type_idxs[slot]
                    ),
                ));
            }
            if prog.types[lt] == SplType::Void {
                return Err(VerifyError::new(
                    "VERIFY_TYPE_ERROR",
                    format!("FN {}: local slot {slot} cannot have type void", f.name),
                ));
            }
        }
        if f.code.is_empty() {
            return Err(VerifyError::new(
                "VERIFY_CFG_ERROR",
                format!("FN {}: empty instruction list", f.name),
            ));
        }
    }

    let main_fn = fn_map.get("main").ok_or_else(|| {
        VerifyError::new("VERIFY_CFG_ERROR", "Missing required entry function 'main'")
    })?;
    if !main_fn.param_type_idxs.is_empty() {
        return Err(VerifyError::new(
            "VERIFY_TYPE_ERROR",
            "Entry function 'main' MUST take 0 parameters",
        ));
    }

    // Validate INPUTS and STATE declarations + initializer refs
    let mut input_names = BTreeSet::new();
    for inp in &prog.inputs {
        if !input_names.insert(&inp.name) {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!("Duplicate input '{}'", inp.name),
            ));
        }
        if inp.type_idx >= prog.types.len() {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!("Input '{}': type t{} out of bounds", inp.name, inp.type_idx),
            ));
        }
        validate_init_ref(prog, &fn_map, &inp.default_ref, inp.type_idx, true, &inp.name)?;
    }

    let mut state_names = BTreeSet::new();
    let mut state_init_fns: Vec<&str> = Vec::new();
    for st in &prog.states {
        if !state_names.insert(&st.name) {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!("Duplicate state '{}'", st.name),
            ));
        }
        if st.type_idx >= prog.types.len() {
            return Err(VerifyError::new(
                "VERIFY_SYNTAX",
                format!("State '{}': type t{} out of bounds", st.name, st.type_idx),
            ));
        }
        validate_init_ref(prog, &fn_map, &st.init_ref, st.type_idx, false, &st.name)?;
        if let Some(fn_name) = st.init_ref.strip_prefix("fn:") {
            state_init_fns.push(fn_name);
        }
    }

    // Verify purity of STATE initializer functions (transitively)
    for init_fn in state_init_fns {
        verify_pure_init_fn(init_fn, &fn_map)?;
    }

    // --- Phase 2: Catalog Digest & Bijective CAPS Manifest ---
    if let Some(cat) = opts.catalog {
        let actual_sha = cat
            .compute_sha256()
            .map_err(|e| VerifyError::new("VERIFY_CATALOG_MISMATCH", e))?;
        if actual_sha != prog.catalog_sha256 {
            return Err(VerifyError::new(
                "VERIFY_CATALOG_MISMATCH",
                format!(
                    "CATALOG sha256 mismatch: bytecode expects {}, runtime catalog has {}",
                    prog.catalog_sha256, actual_sha
                ),
            ));
        }
    }

    let referenced_caps = collect_referenced_caps(prog)?;
    let mut sorted_declared = prog.capabilities.clone();
    sorted_declared.sort();
    sorted_declared.dedup();
    if sorted_declared != prog.capabilities {
        return Err(VerifyError::new(
            "VERIFY_CAPS_MISMATCH",
            "CAPS manifest MUST be canonically sorted and deduplicated",
        ));
    }
    let declared_set: BTreeSet<String> = prog.capabilities.iter().cloned().collect();
    if declared_set != referenced_caps {
        return Err(VerifyError::new(
            "VERIFY_CAPS_MISMATCH",
            format!(
                "CAPS manifest mismatch: declared {:?}, bytecode references {:?}",
                declared_set, referenced_caps
            ),
        ));
    }

    if let Some(cat) = opts.catalog {
        for cap in &declared_set {
            verify_capability_authorized(cap, cat, opts.mounted_roots, opts.check_mounts)?;
        }
    }

    // --- Phase 3: Abstract-Interpretation Type, Stack, & CFG Verification ---
    for f in &prog.functions {
        verify_function_cfg(prog, f, &fn_map, max_stack)?;
    }

    Ok(())
}

fn validate_init_ref(
    prog: &BytecodeProgram,
    fn_map: &BTreeMap<&str, &BytecodeFunction>,
    init_ref: &str,
    expected_type_idx: usize,
    allow_none: bool,
    decl_name: &str,
) -> Result<(), VerifyError> {
    if allow_none && init_ref == "NONE" {
        return Ok(());
    }
    if let Some(fn_name) = init_ref.strip_prefix("fn:") {
        let f = fn_map.get(fn_name).ok_or_else(|| {
            VerifyError::new(
                "VERIFY_CFG_ERROR",
                format!("Initializer function '{fn_name}' for '{decl_name}' not found"),
            )
        })?;
        if !f.param_type_idxs.is_empty() {
            return Err(VerifyError::new(
                "VERIFY_TYPE_ERROR",
                format!("Initializer function '{fn_name}' must take 0 parameters"),
            ));
        }
        let ret_ty = &prog.types[f.ret_type_idx];
        let exp_ty = &prog.types[expected_type_idx];
        if !is_assignable(ret_ty, exp_ty) {
            return Err(VerifyError::new(
                "VERIFY_TYPE_ERROR",
                format!(
                    "Initializer function '{fn_name}' returns {}, expected {}",
                    ret_ty.canonical_string(),
                    exp_ty.canonical_string()
                ),
            ));
        }
        return Ok(());
    }
    let c_idx = parse_indexed_ref(init_ref, 'c')
        .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
    if c_idx >= prog.consts.len() {
        return Err(VerifyError::new(
            "VERIFY_SYNTAX",
            format!("Initializer constant c{c_idx} for '{decl_name}' out of bounds"),
        ));
    }
    Ok(())
}

fn verify_pure_init_fn(
    root_name: &str,
    fn_map: &BTreeMap<&str, &BytecodeFunction>,
) -> Result<(), VerifyError> {
    let mut visited = BTreeSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(root_name);
    while let Some(name) = queue.pop_front() {
        if !visited.insert(name) {
            continue;
        }
        let Some(f) = fn_map.get(name) else {
            return Err(VerifyError::new(
                "VERIFY_CFG_ERROR",
                format!("Unknown function '{name}' called from state initializer"),
            ));
        };
        for ins in &f.code {
            let is_impure_builtin = ins.op == "CALL_BUILTIN"
                && ins.args.first().map(|s| s.as_str()) == Some("log");
            if ins.op.starts_with("EFF_")
                || is_impure_builtin
                || ins.op == "LOAD_INPUT"
                || ins.op == "LOAD_STATE"
                || ins.op == "STORE_STATE"
            {
                return Err(VerifyError::new(
                    "VERIFY_CFG_ERROR",
                    format!(
                        "State initializer '{}' is impure: forbidden opcode '{}' in '{}'",
                        root_name, ins.op, name
                    ),
                ));
            }
            if ins.op == "CALL_FN" {
                if let Some(callee) = ins.args.first() {
                    queue.push_back(callee.as_str());
                }
            }
        }
    }
    Ok(())
}

fn collect_referenced_caps(prog: &BytecodeProgram) -> Result<BTreeSet<String>, VerifyError> {
    let mut caps = BTreeSet::new();
    for f in &prog.functions {
        for (pc, ins) in f.code.iter().enumerate() {
            match ins.op.as_str() {
                "EFF_ASK" => {
                    let prof = const_str_arg(prog, ins, 0, &f.name, pc)?;
                    caps.insert(format!("model:{prof}"));
                }
                "EFF_DECIDE" => {
                    let prof = const_str_arg(prog, ins, 0, &f.name, pc)?;
                    caps.insert(format!("decision:{prof}"));
                }
                "EFF_WEB_SEARCH" => {
                    caps.insert("web:search".to_string());
                }
                "EFF_WEB_FETCH" => {
                    caps.insert("web:fetch".to_string());
                }
                "EFF_FS" => {
                    let op = ins.args.first().ok_or_else(|| {
                        VerifyError::new(
                            "VERIFY_SYNTAX",
                            format!("FN {}:{pc}: EFF_FS missing op", f.name),
                        )
                    })?;
                    if !matches!(
                        op.as_str(),
                        "read" | "write" | "append" | "exists" | "list" | "stat"
                    ) {
                        return Err(VerifyError::new(
                            "VERIFY_SYNTAX",
                            format!("FN {}:{pc}: invalid fs op '{op}'", f.name),
                        ));
                    }
                    let root = const_str_arg(prog, ins, 1, &f.name, pc)?;
                    caps.insert(format!("fs:{root}:{op}"));
                }
                "EFF_SHELL" => {
                    let prof = const_str_arg(prog, ins, 0, &f.name, pc)?;
                    caps.insert(format!("shell:{prof}"));
                }
                "EFF_JS_TOOL" => {
                    let name = const_str_arg(prog, ins, 0, &f.name, pc)?;
                    caps.insert(format!("tool:{name}"));
                }
                "EFF_MCP_TOOL" => {
                    let srv = const_str_arg(prog, ins, 0, &f.name, pc)?;
                    let tool = const_str_arg(prog, ins, 1, &f.name, pc)?;
                    caps.insert(format!("mcp:{srv}.{tool}"));
                }
                _ => {}
            }
        }
    }
    Ok(caps)
}

fn verify_capability_authorized(
    cap: &str,
    cat: &SignatureCatalog,
    mounted_roots: Option<&BTreeSet<String>>,
    check_mounts: bool,
) -> Result<(), VerifyError> {
    if let Some(prof) = cap.strip_prefix("model:") {
        if !cat.models.contains_key(prof) {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("Model profile '{prof}' is not declared in catalog"),
            ));
        }
    } else if let Some(prof) = cap.strip_prefix("decision:") {
        if !cat.decisions.contains_key(prof) {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("Decision profile '{prof}' is not declared in catalog"),
            ));
        }
    } else if cap == "web:search" {
        if !cat.web.search.enabled {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                "web:search is disabled in catalog",
            ));
        }
    } else if cap == "web:fetch" {
        if !cat.web.fetch.enabled {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                "web:fetch is disabled in catalog",
            ));
        }
    } else if let Some(rest) = cap.strip_prefix("fs:") {
        let Some((root, op)) = rest.split_once(':') else {
            return Err(VerifyError::new(
                "VERIFY_CAPS_MISMATCH",
                format!("Malformed fs capability '{cap}'"),
            ));
        };
        let cfg = cat.fs_roots.get(root).ok_or_else(|| {
            VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("FS root '{root}' is not declared in catalog"),
            )
        })?;
        if !cfg.permissions.iter().any(|p| p == op) {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("FS root '{root}' does not permit '{op}'"),
            ));
        }
        if check_mounts {
            let is_mounted = mounted_roots.map_or(false, |m| m.contains(root));
            if !is_mounted {
                return Err(VerifyError::new(
                    "VERIFY_CAPABILITY_DENIED",
                    format!("FS root '{root}' is not mounted (pass --mount {root}=<dir>)"),
                ));
            }
        }
    } else if let Some(prof) = cap.strip_prefix("shell:") {
        let sp = cat.shell_profiles.get(prof).ok_or_else(|| {
            VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("Shell profile '{prof}' is not declared in catalog"),
            )
        })?;
        if check_mounts {
            let is_mounted = mounted_roots.map_or(false, |m| m.contains(&sp.cwd_root));
            if !is_mounted {
                return Err(VerifyError::new(
                    "VERIFY_CAPABILITY_DENIED",
                    format!(
                        "Shell profile '{prof}' requires mounted cwd_root '{}' (pass --mount {}=<dir>)",
                        sp.cwd_root, sp.cwd_root
                    ),
                ));
            }
        }
    } else if let Some(name) = cap.strip_prefix("tool:") {
        if !cat.js_tools.contains_key(name) {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("External tool '{name}' is not declared in catalog"),
            ));
        }
    } else if let Some(rest) = cap.strip_prefix("mcp:") {
        let Some((srv, tool)) = rest.split_once('.') else {
            return Err(VerifyError::new(
                "VERIFY_CAPS_MISMATCH",
                format!("Malformed mcp capability '{cap}'"),
            ));
        };
        let ok = cat
            .mcp_tools
            .get(srv)
            .and_then(|m| m.get(tool))
            .is_some();
        if !ok {
            return Err(VerifyError::new(
                "VERIFY_CAPABILITY_DENIED",
                format!("MCP tool '{srv}.{tool}' is not declared in catalog"),
            ));
        }
    } else {
        return Err(VerifyError::new(
            "VERIFY_CAPS_MISMATCH",
            format!("Unknown capability entry '{cap}'"),
        ));
    }
    Ok(())
}

fn const_str_arg<'a>(
    prog: &'a BytecodeProgram,
    ins: &crate::bytecode::Instruction,
    arg_idx: usize,
    fn_name: &str,
    pc: usize,
) -> Result<&'a str, VerifyError> {
    let raw = ins.args.get(arg_idx).ok_or_else(|| {
        VerifyError::new(
            "VERIFY_SYNTAX",
            format!("FN {fn_name}:{pc}: {} missing arg {arg_idx}", ins.op),
        )
    })?;
    let c_idx = parse_indexed_ref(raw, 'c')
        .map_err(|e| VerifyError::new("VERIFY_SYNTAX", format!("FN {fn_name}:{pc}: {}", e.message)))?;
    match prog.consts.get(c_idx) {
        Some(ConstEntry::String(s)) => Ok(s.as_str()),
        Some(_) => Err(VerifyError::new(
            "VERIFY_TYPE_ERROR",
            format!("FN {fn_name}:{pc}: {} expects string constant at c{c_idx}", ins.op),
        )),
        None => Err(VerifyError::new(
            "VERIFY_SYNTAX",
            format!("FN {fn_name}:{pc}: const c{c_idx} out of bounds"),
        )),
    }
}

fn verify_function_cfg(
    prog: &BytecodeProgram,
    f: &BytecodeFunction,
    fn_map: &BTreeMap<&str, &BytecodeFunction>,
    max_stack: usize,
) -> Result<(), VerifyError> {
    let code_len = f.code.len();
    let mut states: Vec<Option<AbsState>> = vec![None; code_len];
    let mut worklist: VecDeque<usize> = VecDeque::new();

    let mut init_locals = BTreeSet::new();
    for slot in 0..f.param_type_idxs.len() {
        init_locals.insert(slot);
    }

    states[0] = Some(AbsState {
        stack: Vec::new(),
        handlers: Vec::new(),
        init_locals,
        non_null: BTreeSet::new(),
    });
    worklist.push_back(0);

    let ret_type = &prog.types[f.ret_type_idx];

    while let Some(pc) = worklist.pop_front() {
        let mut st = states[pc].clone().unwrap();
        let ins = &f.code[pc];

        let mut push_edge = |target_pc: usize, next_st: AbsState| -> Result<(), VerifyError> {
            if target_pc >= code_len {
                return Err(VerifyError::new(
                    "VERIFY_CFG_ERROR",
                    format!("FN {}:{pc}: jump target {target_pc} out of bounds (code len {code_len})", f.name),
                ));
            }
            if next_st.stack.len() > max_stack {
                return Err(VerifyError::new(
                    "VERIFY_STACK_ERROR",
                    format!(
                        "FN {}:{pc}: operand stack depth {} exceeds max_operand_stack {max_stack}",
                        f.name,
                        next_st.stack.len()
                    ),
                ));
            }
            match &mut states[target_pc] {
                None => {
                    states[target_pc] = Some(next_st);
                    worklist.push_back(target_pc);
                }
                Some(existing) => {
                    let merged = merge_states(existing, &next_st, &f.name, target_pc)?;
                    if merged != *existing {
                        *existing = merged;
                        worklist.push_back(target_pc);
                    }
                }
            }
            Ok(())
        };

        let pop_val = |st: &mut AbsState| -> Result<AbsVal, VerifyError> {
            st.stack.pop().ok_or_else(|| {
                VerifyError::new(
                    "VERIFY_STACK_ERROR",
                    format!("FN {}:{pc}: stack underflow on {}", f.name, ins.op),
                )
            })
        };

        let expect_arity = |n: usize| -> Result<(), VerifyError> {
            if ins.args.len() != n {
                return Err(VerifyError::new(
                    "VERIFY_SYNTAX",
                    format!(
                        "FN {}:{pc}: {} expects {n} operand(s), got {}",
                        f.name,
                        ins.op,
                        ins.args.len()
                    ),
                ));
            }
            Ok(())
        };

        let mut fallthrough = true;

        match ins.op.as_str() {
            "PUSH_CONST" => {
                expect_arity(1)?;
                let c_idx = parse_indexed_ref(&ins.args[0], 'c')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let c = prog.consts.get(c_idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: const c{c_idx} OOB", f.name))
                })?;
                let ty = match c {
                    ConstEntry::Int(_) => SplType::Int,
                    ConstEntry::Float(_) => SplType::Float,
                    ConstEntry::String(_) => SplType::String,
                    ConstEntry::Json(_) => SplType::Json,
                };
                st.stack.push(AbsVal::simple(ty));
            }
            "PUSH_NULL" => {
                expect_arity(0)?;
                st.stack.push(AbsVal {
                    ty: SplType::Null,
                    prov: Provenance::NullLit,
                });
            }
            "PUSH_TRUE" | "PUSH_FALSE" => {
                expect_arity(0)?;
                st.stack.push(AbsVal::simple(SplType::Bool));
            }
            "POP" => {
                expect_arity(0)?;
                pop_val(&mut st)?;
            }
            "DUP" => {
                expect_arity(0)?;
                let top = st.stack.last().cloned().ok_or_else(|| {
                    VerifyError::new("VERIFY_STACK_ERROR", format!("FN {}:{pc}: DUP underflow", f.name))
                })?;
                st.stack.push(top);
            }
            "LOAD_LOCAL" => {
                expect_arity(1)?;
                let slot = parse_usize(&ins.args[0], &f.name, pc)?;
                if slot >= f.local_type_idxs.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: local slot {slot} out of bounds", f.name),
                    ));
                }
                if !st.init_locals.contains(&slot) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: read of potentially uninitialized local slot {slot}", f.name),
                    ));
                }
                let mut ty = prog.types[f.local_type_idxs[slot]].clone();
                let sref = SlotRef::Local(slot);
                if st.non_null.contains(&sref) {
                    if let SplType::Nullable(inner) = ty {
                        ty = *inner;
                    }
                }
                st.stack.push(AbsVal::from_slot(ty, sref));
            }
            "STORE_LOCAL" => {
                expect_arity(1)?;
                let slot = parse_usize(&ins.args[0], &f.name, pc)?;
                if slot >= f.local_type_idxs.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: local slot {slot} out of bounds", f.name),
                    ));
                }
                let val = pop_val(&mut st)?;
                let expected = &prog.types[f.local_type_idxs[slot]];
                if !is_assignable(&val.ty, expected) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: STORE_LOCAL {slot} got {}, expected {}",
                            f.name,
                            val.ty.canonical_string(),
                            expected.canonical_string()
                        ),
                    ));
                }
                st.init_locals.insert(slot);
                st.non_null.remove(&SlotRef::Local(slot));
            }
            "LOAD_INPUT" => {
                expect_arity(1)?;
                let idx = parse_usize(&ins.args[0], &f.name, pc)?;
                let inp = prog.inputs.get(idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: input {idx} OOB", f.name))
                })?;
                let mut ty = prog.types[inp.type_idx].clone();
                let sref = SlotRef::Input(idx);
                if st.non_null.contains(&sref) {
                    if let SplType::Nullable(inner) = ty {
                        ty = *inner;
                    }
                }
                st.stack.push(AbsVal::from_slot(ty, sref));
            }
            "LOAD_STATE" => {
                expect_arity(1)?;
                let idx = parse_usize(&ins.args[0], &f.name, pc)?;
                let decl = prog.states.get(idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: state {idx} OOB", f.name))
                })?;
                st.stack
                    .push(AbsVal::simple(prog.types[decl.type_idx].clone()));
            }
            "STORE_STATE" => {
                expect_arity(1)?;
                let idx = parse_usize(&ins.args[0], &f.name, pc)?;
                let decl = prog.states.get(idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: state {idx} OOB", f.name))
                })?;
                let val = pop_val(&mut st)?;
                let expected = &prog.types[decl.type_idx];
                if !is_assignable(&val.ty, expected) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: STORE_STATE {idx} got {}, expected {}",
                            f.name,
                            val.ty.canonical_string(),
                            expected.canonical_string()
                        ),
                    ));
                }
            }
            "IADD" | "ISUB" | "IMUL" | "IDIV" | "IMOD" | "BIT_AND" | "BIT_OR" | "BIT_XOR"
            | "SHL" | "SHR" | "USHR" => {
                expect_arity(0)?;
                let b = pop_val(&mut st)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Int || b.ty != SplType::Int {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires (int, int)", f.name, ins.op),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Int));
            }
            "INEG" | "BIT_NOT" => {
                expect_arity(0)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Int {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires int", f.name, ins.op),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Int));
            }
            "FADD" | "FSUB" | "FMUL" | "FDIV" => {
                expect_arity(0)?;
                let b = pop_val(&mut st)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Float || b.ty != SplType::Float {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires (float, float)", f.name, ins.op),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Float));
            }
            "FNEG" => {
                expect_arity(0)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Float {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: FNEG requires float", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Float));
            }
            "EQ" | "NEQ" => {
                expect_arity(0)?;
                let b = pop_val(&mut st)?;
                let a = pop_val(&mut st)?;
                if !are_eq_compatible(&a.ty, &b.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: {} incompatible types {} and {}",
                            f.name,
                            ins.op,
                            a.ty.canonical_string(),
                            b.ty.canonical_string()
                        ),
                    ));
                }
                let is_eq = ins.op == "EQ";
                let prov = match (&a.prov, &b.prov) {
                    (Provenance::FromSlot(s), Provenance::NullLit)
                    | (Provenance::NullLit, Provenance::FromSlot(s)) => Provenance::NullCheck {
                        target: *s,
                        is_eq_null: is_eq,
                    },
                    _ => Provenance::None,
                };
                st.stack.push(AbsVal {
                    ty: SplType::Bool,
                    prov,
                });
            }
            "ILT" | "ILE" | "IGT" | "IGE" => {
                expect_arity(0)?;
                let b = pop_val(&mut st)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Int || b.ty != SplType::Int {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires (int, int)", f.name, ins.op),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Bool));
            }
            "FLT" | "FLE" | "FGT" | "FGE" => {
                expect_arity(0)?;
                let b = pop_val(&mut st)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Float || b.ty != SplType::Float {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires (float, float)", f.name, ins.op),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Bool));
            }
            "SLT" | "SLE" | "SGT" | "SGE" => {
                expect_arity(0)?;
                let b = pop_val(&mut st)?;
                let a = pop_val(&mut st)?;
                if !is_string_like(&a.ty) || !is_string_like(&b.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires (string, string)", f.name, ins.op),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Bool));
            }
            "NOT" => {
                expect_arity(0)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Bool {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: NOT requires bool", f.name),
                    ));
                }
                let prov = match a.prov {
                    Provenance::NullCheck { target, is_eq_null } => Provenance::NullCheck {
                        target,
                        is_eq_null: !is_eq_null,
                    },
                    _ => Provenance::None,
                };
                st.stack.push(AbsVal {
                    ty: SplType::Bool,
                    prov,
                });
            }
            "IS_NULL" => {
                expect_arity(0)?;
                let a = pop_val(&mut st)?;
                let prov = match a.prov {
                    Provenance::FromSlot(target) => Provenance::NullCheck {
                        target,
                        is_eq_null: true,
                    },
                    _ => Provenance::None,
                };
                st.stack.push(AbsVal {
                    ty: SplType::Bool,
                    prov,
                });
            }
            "CAST_I2F" => {
                expect_arity(0)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Int {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: CAST_I2F requires int", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Float));
            }
            "CAST_F2I" => {
                expect_arity(0)?;
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Float {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: CAST_F2I requires float", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Int));
            }
            "CAST_JSON" => {
                expect_arity(2)?;
                let s_idx = parse_indexed_ref(&ins.args[0], 's')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let t_idx = parse_indexed_ref(&ins.args[1], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                if s_idx >= prog.schemas.len() || t_idx >= prog.types.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: CAST_JSON index out of bounds", f.name),
                    ));
                }
                let a = pop_val(&mut st)?;
                if a.ty != SplType::Json {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: CAST_JSON requires json operand", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(prog.types[t_idx].clone()));
            }
            "STR_CONCAT" => {
                expect_arity(1)?;
                let n = parse_usize(&ins.args[0], &f.name, pc)?;
                for _ in 0..n {
                    let s = pop_val(&mut st)?;
                    if !is_string_like(&s.ty) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: STR_CONCAT requires string operands", f.name),
                        ));
                    }
                }
                st.stack.push(AbsVal::simple(SplType::String));
            }
            "FMT_VAL" => {
                expect_arity(0)?;
                let v = pop_val(&mut st)?;
                if !matches!(
                    v.ty,
                    SplType::String | SplType::StrUnion(_) | SplType::Int | SplType::Float | SplType::Bool
                ) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: FMT_VAL unsupported type {}",
                            f.name,
                            v.ty.canonical_string()
                        ),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::String));
            }
            "MAKE_LIST" => {
                expect_arity(2)?;
                let n = parse_usize(&ins.args[0], &f.name, pc)?;
                let t_idx = parse_indexed_ref(&ins.args[1], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let list_ty = prog.types.get(t_idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: type t{t_idx} OOB", f.name))
                })?;
                let SplType::List(elem_ty) = list_ty else {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: MAKE_LIST type t{t_idx} is not list<T>", f.name),
                    ));
                };
                for _ in 0..n {
                    let v = pop_val(&mut st)?;
                    if !is_assignable(&v.ty, elem_ty) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!(
                                "FN {}:{pc}: MAKE_LIST item {} not assignable to {}",
                                f.name,
                                v.ty.canonical_string(),
                                elem_ty.canonical_string()
                            ),
                        ));
                    }
                }
                st.stack.push(AbsVal::simple(list_ty.clone()));
            }
            "MAKE_MAP" => {
                expect_arity(2)?;
                let n = parse_usize(&ins.args[0], &f.name, pc)?;
                let t_idx = parse_indexed_ref(&ins.args[1], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let map_ty = prog.types.get(t_idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: type t{t_idx} OOB", f.name))
                })?;
                let SplType::Map(val_ty) = map_ty else {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: MAKE_MAP type t{t_idx} is not map<string,T>", f.name),
                    ));
                };
                for _ in 0..n {
                    let v = pop_val(&mut st)?;
                    let k = pop_val(&mut st)?;
                    if !is_string_like(&k.ty) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: MAKE_MAP key must be string", f.name),
                        ));
                    }
                    if !is_assignable(&v.ty, val_ty) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!(
                                "FN {}:{pc}: MAKE_MAP value {} not assignable to {}",
                                f.name,
                                v.ty.canonical_string(),
                                val_ty.canonical_string()
                            ),
                        ));
                    }
                }
                st.stack.push(AbsVal::simple(map_ty.clone()));
            }
            "MAKE_REC" => {
                expect_arity(2)?;
                let n = parse_usize(&ins.args[0], &f.name, pc)?;
                let t_idx = parse_indexed_ref(&ins.args[1], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let rec_ty = prog.types.get(t_idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: type t{t_idx} OOB", f.name))
                })?;
                match rec_ty {
                    SplType::Record(_) | SplType::Error | SplType::Json => {}
                    _ => {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!(
                                "FN {}:{pc}: MAKE_REC type {} is not a record",
                                f.name,
                                rec_ty.canonical_string()
                            ),
                        ));
                    }
                }
                for _ in 0..n {
                    let _v = pop_val(&mut st)?;
                    let k = pop_val(&mut st)?;
                    if !is_string_like(&k.ty) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: MAKE_REC key must be string", f.name),
                        ));
                    }
                }
                st.stack.push(AbsVal::simple(rec_ty.clone()));
            }
            "GET_FIELD" | "GET_FIELD_OPT" => {
                expect_arity(1)?;
                let key = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let obj = pop_val(&mut st)?;
                let optional = ins.op == "GET_FIELD_OPT";
                let base_ty = if optional {
                    match &obj.ty {
                        SplType::Nullable(inner) => inner.as_ref(),
                        SplType::Null => {
                            st.stack.push(AbsVal::simple(SplType::Null));
                            if pc + 1 >= code_len {
                                return Err(VerifyError::new(
                                    "VERIFY_CFG_ERROR",
                                    format!("FN {}:{pc}: control falls off end without RET", f.name),
                                ));
                            }
                            push_edge(pc + 1, st)?;
                            continue;
                        }
                        other => other,
                    }
                } else {
                    &obj.ty
                };
                let field_ty = lookup_record_field(base_ty, key).ok_or_else(|| {
                    VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: {} cannot read field '{}' on {}",
                            f.name,
                            ins.op,
                            key,
                            obj.ty.canonical_string()
                        ),
                    )
                })?;
                let res_ty = if optional {
                    SplType::nullable(field_ty)
                } else {
                    field_ty
                };
                st.stack.push(AbsVal::simple(res_ty));
            }
            "SET_FIELD" => {
                expect_arity(1)?;
                let key = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let val = pop_val(&mut st)?;
                let rec = pop_val(&mut st)?;
                let field_ty = lookup_record_field(&rec.ty, key).ok_or_else(|| {
                    VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: SET_FIELD '{}' invalid on {}",
                            f.name,
                            key,
                            rec.ty.canonical_string()
                        ),
                    )
                })?;
                if !is_assignable(&val.ty, &field_ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: SET_FIELD '{}' got {}, expected {}",
                            f.name,
                            key,
                            val.ty.canonical_string(),
                            field_ty.canonical_string()
                        ),
                    ));
                }
                st.stack.push(AbsVal::simple(rec.ty));
            }
            "GET_INDEX" | "GET_INDEX_OPT" => {
                expect_arity(0)?;
                let idx = pop_val(&mut st)?;
                let col = pop_val(&mut st)?;
                let optional = ins.op == "GET_INDEX_OPT";
                let base_ty = if optional {
                    match &col.ty {
                        SplType::Nullable(inner) => inner.as_ref(),
                        other => other,
                    }
                } else {
                    &col.ty
                };
                let elem_ty = match base_ty {
                    SplType::List(elem) => {
                        if idx.ty != SplType::Int {
                            return Err(VerifyError::new(
                                "VERIFY_TYPE_ERROR",
                                format!("FN {}:{pc}: list index must be int", f.name),
                            ));
                        }
                        (**elem).clone()
                    }
                    SplType::String | SplType::StrUnion(_) => {
                        if idx.ty != SplType::Int {
                            return Err(VerifyError::new(
                                "VERIFY_TYPE_ERROR",
                                format!("FN {}:{pc}: string index must be int", f.name),
                            ));
                        }
                        SplType::String
                    }
                    SplType::Map(val_ty) => {
                        if !is_string_like(&idx.ty) {
                            return Err(VerifyError::new(
                                "VERIFY_TYPE_ERROR",
                                format!("FN {}:{pc}: map index must be string", f.name),
                            ));
                        }
                        (**val_ty).clone()
                    }
                    _ => {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!(
                                "FN {}:{pc}: {} cannot index {}",
                                f.name,
                                ins.op,
                                col.ty.canonical_string()
                            ),
                        ));
                    }
                };
                let res_ty = if optional {
                    SplType::nullable(elem_ty)
                } else {
                    elem_ty
                };
                st.stack.push(AbsVal::simple(res_ty));
            }
            "SET_INDEX" => {
                expect_arity(0)?;
                let val = pop_val(&mut st)?;
                let idx = pop_val(&mut st)?;
                let col = pop_val(&mut st)?;
                match &col.ty {
                    SplType::List(elem) => {
                        if idx.ty != SplType::Int || !is_assignable(&val.ty, elem) {
                            return Err(VerifyError::new(
                                "VERIFY_TYPE_ERROR",
                                format!("FN {}:{pc}: SET_INDEX type mismatch on list", f.name),
                            ));
                        }
                    }
                    SplType::Map(val_ty) => {
                        if !is_string_like(&idx.ty) || !is_assignable(&val.ty, val_ty) {
                            return Err(VerifyError::new(
                                "VERIFY_TYPE_ERROR",
                                format!("FN {}:{pc}: SET_INDEX type mismatch on map", f.name),
                            ));
                        }
                    }
                    _ => {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!(
                                "FN {}:{pc}: SET_INDEX unsupported on {}",
                                f.name,
                                col.ty.canonical_string()
                            ),
                        ));
                    }
                }
                st.stack.push(AbsVal::simple(col.ty));
            }
            "LIST_LEN" => {
                expect_arity(0)?;
                let xs = pop_val(&mut st)?;
                if !matches!(xs.ty, SplType::List(_)) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: LIST_LEN requires list<T>", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::Int));
            }
            "JMP" => {
                expect_arity(1)?;
                let target = parse_usize(&ins.args[0], &f.name, pc)?;
                push_edge(target, st.clone())?;
                fallthrough = false;
            }
            "JMP_IF_FALSE" | "JMP_IF_TRUE" => {
                expect_arity(1)?;
                let target = parse_usize(&ins.args[0], &f.name, pc)?;
                let cond = pop_val(&mut st)?;
                if cond.ty != SplType::Bool {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: {} requires bool", f.name, ins.op),
                    ));
                }
                let mut jump_st = st.clone();
                let mut fall_st = st.clone();
                if let Provenance::NullCheck { target: sref, is_eq_null } = cond.prov {
                    // JMP_IF_FALSE: jump taken when cond == false, fallthrough when cond == true
                    // JMP_IF_TRUE: jump taken when cond == true, fallthrough when cond == false
                    let jump_is_cond_true = ins.op == "JMP_IF_TRUE";
                    if is_eq_null {
                        // cond is `x == null`: x is non-null when cond == false
                        if jump_is_cond_true {
                            fall_st.non_null.insert(sref);
                        } else {
                            jump_st.non_null.insert(sref);
                        }
                    } else {
                        // cond is `x != null`: x is non-null when cond == true
                        if jump_is_cond_true {
                            jump_st.non_null.insert(sref);
                        } else {
                            fall_st.non_null.insert(sref);
                        }
                    }
                }
                push_edge(target, jump_st)?;
                st = fall_st;
            }
            "JMP_IF_NULL" | "JMP_IF_NOT_NULL" => {
                expect_arity(1)?;
                let target = parse_usize(&ins.args[0], &f.name, pc)?;
                let top = st.stack.last().cloned().ok_or_else(|| {
                    VerifyError::new(
                        "VERIFY_STACK_ERROR",
                        format!("FN {}:{pc}: {} underflow", f.name, ins.op),
                    )
                })?;
                let mut jump_st = st.clone();
                let mut fall_st = st.clone();
                if ins.op == "JMP_IF_NULL" {
                    // Jump edge: top is null; fallthrough edge: top is non-null
                    jump_st.stack.last_mut().unwrap().ty = SplType::Null;
                    if let SplType::Nullable(inner) = &top.ty {
                        fall_st.stack.last_mut().unwrap().ty = (**inner).clone();
                    }
                } else {
                    // JMP_IF_NOT_NULL: jump edge: top is non-null; fallthrough edge: top is null
                    if let SplType::Nullable(inner) = &top.ty {
                        jump_st.stack.last_mut().unwrap().ty = (**inner).clone();
                    }
                    fall_st.stack.last_mut().unwrap().ty = SplType::Null;
                }
                push_edge(target, jump_st)?;
                st = fall_st;
            }
            "CALL_FN" => {
                expect_arity(2)?;
                let callee_name = &ins.args[0];
                let arity = parse_usize(&ins.args[1], &f.name, pc)?;
                let callee = fn_map.get(callee_name.as_str()).ok_or_else(|| {
                    VerifyError::new(
                        "VERIFY_CFG_ERROR",
                        format!("FN {}:{pc}: unknown callee '{callee_name}'", f.name),
                    )
                })?;
                if callee.param_type_idxs.len() != arity {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: CALL_FN {callee_name} arity mismatch: got {arity}, expected {}",
                            f.name,
                            callee.param_type_idxs.len()
                        ),
                    ));
                }
                let mut popped = Vec::with_capacity(arity);
                for _ in 0..arity {
                    popped.push(pop_val(&mut st)?);
                }
                popped.reverse();
                for (arg_i, (val, &pt_idx)) in
                    popped.iter().zip(callee.param_type_idxs.iter()).enumerate()
                {
                    let expected = &prog.types[pt_idx];
                    if !is_assignable(&val.ty, expected) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!(
                                "FN {}:{pc}: CALL_FN {callee_name} arg {arg_i} got {}, expected {}",
                                f.name,
                                val.ty.canonical_string(),
                                expected.canonical_string()
                            ),
                        ));
                    }
                }
                let callee_ret = &prog.types[callee.ret_type_idx];
                st.stack.push(AbsVal::simple(if *callee_ret == SplType::Void {
                    SplType::Null
                } else {
                    callee_ret.clone()
                }));
            }
            "CALL_BUILTIN" => {
                expect_arity(2)?;
                let id = &ins.args[0];
                let arity = parse_usize(&ins.args[1], &f.name, pc)?;
                let mut popped = Vec::with_capacity(arity);
                for _ in 0..arity {
                    popped.push(pop_val(&mut st)?);
                }
                popped.reverse();
                let arg_tys: Vec<SplType> = popped.into_iter().map(|v| v.ty).collect();
                let res_ty = verify_builtin_sig(id, &arg_tys).map_err(|m| {
                    VerifyError::new("VERIFY_TYPE_ERROR", format!("FN {}:{pc}: {m}", f.name))
                })?;
                st.stack.push(AbsVal::simple(res_ty));
            }
            "RET" => {
                expect_arity(0)?;
                let val = pop_val(&mut st)?;
                if !st.handlers.is_empty() {
                    return Err(VerifyError::new(
                        "VERIFY_STACK_ERROR",
                        format!("FN {}:{pc}: RET executed with active TRY handler", f.name),
                    ));
                }
                if !is_assignable(&val.ty, ret_type) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: RET value {} not assignable to {}",
                            f.name,
                            val.ty.canonical_string(),
                            ret_type.canonical_string()
                        ),
                    ));
                }
                fallthrough = false;
            }
            "TRY_PUSH" => {
                expect_arity(1)?;
                let catch_pc = parse_usize(&ins.args[0], &f.name, pc)?;
                let saved_depth = st.stack.len();
                let mut catch_st = AbsState {
                    stack: st.stack[..saved_depth].to_vec(),
                    handlers: st.handlers.clone(),
                    init_locals: st.init_locals.clone(),
                    non_null: st.non_null.clone(),
                };
                catch_st.stack.push(AbsVal::simple(SplType::Error));
                push_edge(catch_pc, catch_st)?;
                st.handlers.push((catch_pc, saved_depth));
            }
            "TRY_POP" => {
                expect_arity(0)?;
                if st.handlers.pop().is_none() {
                    return Err(VerifyError::new(
                        "VERIFY_STACK_ERROR",
                        format!("FN {}:{pc}: TRY_POP with empty handler stack", f.name),
                    ));
                }
            }
            "EFF_ASK" => {
                expect_arity(4)?;
                let _prof = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let s_idx = parse_indexed_ref(&ins.args[1], 's')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let t_idx = parse_indexed_ref(&ins.args[2], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                if s_idx >= prog.schemas.len() || t_idx >= prog.types.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: EFF_ASK schema/type index OOB", f.name),
                    ));
                }
                let has_opts = parse_flag01(&ins.args[3], &f.name, pc)?;
                if has_opts {
                    let opts_v = pop_val(&mut st)?;
                    if !matches!(opts_v.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: EFF_ASK opts must be record", f.name),
                        ));
                    }
                }
                let prompt = pop_val(&mut st)?;
                if !is_string_like(&prompt.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_ASK prompt must be string", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(prog.types[t_idx].clone()));
            }
            "EFF_DECIDE" => {
                expect_arity(4)?;
                let _prof = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let c_opts_idx = parse_indexed_ref(&ins.args[1], 'c')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let opts_arr = match prog.consts.get(c_opts_idx) {
                    Some(ConstEntry::Json(JsonValue::Array(arr))) if arr.len() >= 2 => arr,
                    _ => {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: EFF_DECIDE options must be JSON array of >= 2 strings", f.name),
                        ));
                    }
                };
                let mut lits = Vec::with_capacity(opts_arr.len());
                for item in opts_arr {
                    match item {
                        JsonValue::String(s) => lits.push(s.clone()),
                        _ => {
                            return Err(VerifyError::new(
                                "VERIFY_TYPE_ERROR",
                                format!("FN {}:{pc}: EFF_DECIDE option must be string", f.name),
                            ));
                        }
                    }
                }
                let t_idx = parse_indexed_ref(&ins.args[2], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let ret_ty = prog.types.get(t_idx).ok_or_else(|| {
                    VerifyError::new("VERIFY_SYNTAX", format!("FN {}:{pc}: type t{t_idx} OOB", f.name))
                })?;
                let expected_union = SplType::str_union(lits);
                if *ret_ty != expected_union && *ret_ty != SplType::nullable(expected_union) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!(
                            "FN {}:{pc}: EFF_DECIDE return type {} does not match options",
                            f.name,
                            ret_ty.canonical_string()
                        ),
                    ));
                }
                let has_cfg = parse_flag01(&ins.args[3], &f.name, pc)?;
                if has_cfg {
                    let cfg_v = pop_val(&mut st)?;
                    if !matches!(cfg_v.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: EFF_DECIDE cfg must be record", f.name),
                        ));
                    }
                }
                let prompt = pop_val(&mut st)?;
                if !is_string_like(&prompt.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_DECIDE prompt must be string", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(ret_ty.clone()));
            }
            "EFF_WEB_SEARCH" => {
                expect_arity(1)?;
                let has_opts = parse_flag01(&ins.args[0], &f.name, pc)?;
                if has_opts {
                    let opts_v = pop_val(&mut st)?;
                    if !matches!(opts_v.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: EFF_WEB_SEARCH opts must be record", f.name),
                        ));
                    }
                }
                let query = pop_val(&mut st)?;
                if !is_string_like(&query.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_WEB_SEARCH query must be string", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::List(Box::new(
                    SplType::web_search_result_type(),
                ))));
            }
            "EFF_WEB_FETCH" => {
                expect_arity(1)?;
                let has_opts = parse_flag01(&ins.args[0], &f.name, pc)?;
                if has_opts {
                    let opts_v = pop_val(&mut st)?;
                    if !matches!(opts_v.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: EFF_WEB_FETCH opts must be record", f.name),
                        ));
                    }
                }
                let url_v = pop_val(&mut st)?;
                if !is_string_like(&url_v.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_WEB_FETCH url must be string", f.name),
                    ));
                }
                st.stack
                    .push(AbsVal::simple(SplType::web_fetch_response_type()));
            }
            "EFF_FS" => {
                expect_arity(2)?;
                let op = ins.args[0].as_str();
                let _root = const_str_arg(prog, ins, 1, &f.name, pc)?;
                if matches!(op, "write" | "append") {
                    let content = pop_val(&mut st)?;
                    if !is_string_like(&content.ty) {
                        return Err(VerifyError::new(
                            "VERIFY_TYPE_ERROR",
                            format!("FN {}:{pc}: EFF_FS {op} content must be string", f.name),
                        ));
                    }
                }
                let path_v = pop_val(&mut st)?;
                if !is_string_like(&path_v.ty) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_FS path must be string", f.name),
                    ));
                }
                let res_ty = match op {
                    "read" => SplType::String,
                    "write" | "append" => SplType::Null,
                    "exists" => SplType::Bool,
                    "list" => SplType::List(Box::new(SplType::String)),
                    "stat" => SplType::fs_stat_type(),
                    _ => {
                        return Err(VerifyError::new(
                            "VERIFY_SYNTAX",
                            format!("FN {}:{pc}: unknown fs op '{op}'", f.name),
                        ))
                    }
                };
                st.stack.push(AbsVal::simple(res_ty));
            }
            "EFF_SHELL" => {
                expect_arity(2)?;
                let _prof = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let s_idx = parse_indexed_ref(&ins.args[1], 's')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                if s_idx >= prog.schemas.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: EFF_SHELL schema OOB", f.name),
                    ));
                }
                let arg_rec = pop_val(&mut st)?;
                if !matches!(arg_rec.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_SHELL args must be record", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(SplType::shell_result_type()));
            }
            "EFF_JS_TOOL" => {
                expect_arity(3)?;
                let _name = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let s_idx = parse_indexed_ref(&ins.args[1], 's')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let t_idx = parse_indexed_ref(&ins.args[2], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                if s_idx >= prog.schemas.len() || t_idx >= prog.types.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: EFF_JS_TOOL schema/type OOB", f.name),
                    ));
                }
                let arg_rec = pop_val(&mut st)?;
                if !matches!(arg_rec.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_JS_TOOL args must be record", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(prog.types[t_idx].clone()));
            }
            "EFF_MCP_TOOL" => {
                expect_arity(4)?;
                let _srv = const_str_arg(prog, ins, 0, &f.name, pc)?;
                let _tool = const_str_arg(prog, ins, 1, &f.name, pc)?;
                let s_idx = parse_indexed_ref(&ins.args[2], 's')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                let t_idx = parse_indexed_ref(&ins.args[3], 't')
                    .map_err(|e| VerifyError::new("VERIFY_SYNTAX", e.message))?;
                if s_idx >= prog.schemas.len() || t_idx >= prog.types.len() {
                    return Err(VerifyError::new(
                        "VERIFY_SYNTAX",
                        format!("FN {}:{pc}: EFF_MCP_TOOL schema/type OOB", f.name),
                    ));
                }
                let arg_rec = pop_val(&mut st)?;
                if !matches!(arg_rec.ty, SplType::Record(_) | SplType::Map(_) | SplType::Json) {
                    return Err(VerifyError::new(
                        "VERIFY_TYPE_ERROR",
                        format!("FN {}:{pc}: EFF_MCP_TOOL args must be record", f.name),
                    ));
                }
                st.stack.push(AbsVal::simple(prog.types[t_idx].clone()));
            }
            other => {
                return Err(VerifyError::new(
                    "VERIFY_SYNTAX",
                    format!("FN {}:{pc}: unknown opcode '{other}'", f.name),
                ));
            }
        }

        if fallthrough {
            if pc + 1 >= code_len {
                return Err(VerifyError::new(
                    "VERIFY_CFG_ERROR",
                    format!("FN {}:{pc}: control falls off end of function without RET", f.name),
                ));
            }
            push_edge(pc + 1, st)?;
        }
    }

    Ok(())
}

fn merge_states(
    a: &AbsState,
    b: &AbsState,
    fn_name: &str,
    pc: usize,
) -> Result<AbsState, VerifyError> {
    if a.stack.len() != b.stack.len() {
        return Err(VerifyError::new(
            "VERIFY_STACK_ERROR",
            format!(
                "FN {fn_name}:{pc}: stack height mismatch at join ({} vs {})",
                a.stack.len(),
                b.stack.len()
            ),
        ));
    }
    if a.handlers != b.handlers {
        return Err(VerifyError::new(
            "VERIFY_STACK_ERROR",
            format!("FN {fn_name}:{pc}: TRY handler stack mismatch at join"),
        ));
    }
    let mut stack = Vec::with_capacity(a.stack.len());
    for (i, (va, vb)) in a.stack.iter().zip(b.stack.iter()).enumerate() {
        let ty = unify_types(&va.ty, &vb.ty).ok_or_else(|| {
            VerifyError::new(
                "VERIFY_TYPE_ERROR",
                format!(
                    "FN {fn_name}:{pc}: stack slot {i} incompatible types {} and {} at join",
                    va.ty.canonical_string(),
                    vb.ty.canonical_string()
                ),
            )
        })?;
        let prov = if va.prov == vb.prov {
            va.prov.clone()
        } else {
            Provenance::None
        };
        stack.push(AbsVal { ty, prov });
    }
    let init_locals: BTreeSet<usize> = a.init_locals.intersection(&b.init_locals).copied().collect();
    let non_null: BTreeSet<SlotRef> = a.non_null.intersection(&b.non_null).copied().collect();
    Ok(AbsState {
        stack,
        handlers: a.handlers.clone(),
        init_locals,
        non_null,
    })
}

fn is_string_like(ty: &SplType) -> bool {
    matches!(ty, SplType::String | SplType::StrUnion(_))
}

fn lookup_record_field(ty: &SplType, key: &str) -> Option<SplType> {
    match ty {
        SplType::Record(fields) => fields.get(key).cloned(),
        SplType::Error => lookup_record_field(&SplType::error_record_type(), key),
        _ => None,
    }
}

fn parse_usize(s: &str, fn_name: &str, pc: usize) -> Result<usize, VerifyError> {
    s.parse::<usize>().map_err(|_| {
        VerifyError::new(
            "VERIFY_SYNTAX",
            format!("FN {fn_name}:{pc}: expected non-negative integer, got '{s}'"),
        )
    })
}

fn parse_flag01(s: &str, fn_name: &str, pc: usize) -> Result<bool, VerifyError> {
    match s {
        "0" => Ok(false),
        "1" => Ok(true),
        _ => Err(VerifyError::new(
            "VERIFY_SYNTAX",
            format!("FN {fn_name}:{pc}: expected 0 or 1 flag, got '{s}'"),
        )),
    }
}

fn verify_builtin_sig(id: &str, args: &[SplType]) -> Result<SplType, String> {
    match id {
        "log" => {
            if !args.is_empty() && args.iter().all(|t| *t != SplType::Void) {
                Ok(SplType::Void)
            } else {
                Err("log expects at least 1 non-void argument".into())
            }
        }
        "len" => {
            if args.len() != 1 {
                return Err("len expects 1 arg".into());
            }
            match &args[0] {
                SplType::String | SplType::StrUnion(_) | SplType::List(_) | SplType::Map(_) => {
                    Ok(SplType::Int)
                }
                _ => Err(format!("len unsupported on {}", args[0].canonical_string())),
            }
        }
        "str.slice" => {
            if args.len() == 3
                && is_string_like(&args[0])
                && args[1] == SplType::Int
                && args[2] == SplType::Int
            {
                Ok(SplType::String)
            } else {
                Err("str.slice expects (string, int, int)".into())
            }
        }
        "str.split" => {
            if args.len() == 2 && is_string_like(&args[0]) && is_string_like(&args[1]) {
                Ok(SplType::List(Box::new(SplType::String)))
            } else {
                Err("str.split expects (string, string)".into())
            }
        }
        "str.join" => {
            if args.len() == 2
                && matches!(&args[0], SplType::List(e) if is_string_like(e))
                && is_string_like(&args[1])
            {
                Ok(SplType::String)
            } else {
                Err("str.join expects (list<string>, string)".into())
            }
        }
        "str.trim" | "str.lower" | "str.upper" => {
            if args.len() == 1 && is_string_like(&args[0]) {
                Ok(SplType::String)
            } else {
                Err(format!("{id} expects (string)"))
            }
        }
        "str.contains" | "str.starts_with" | "str.ends_with" => {
            if args.len() == 2 && is_string_like(&args[0]) && is_string_like(&args[1]) {
                Ok(SplType::Bool)
            } else {
                Err(format!("{id} expects (string, string)"))
            }
        }
        "str.replace" => {
            if args.len() == 3
                && is_string_like(&args[0])
                && is_string_like(&args[1])
                && is_string_like(&args[2])
            {
                Ok(SplType::String)
            } else {
                Err("str.replace expects (string, string, string)".into())
            }
        }
        "list.push" => {
            if args.len() == 2 {
                if let SplType::List(elem) = &args[0] {
                    if is_assignable(&args[1], elem) {
                        return Ok(args[0].clone());
                    }
                }
            }
            Err("list.push expects (list<T>, T)".into())
        }
        "list.slice" => {
            if args.len() == 3
                && matches!(&args[0], SplType::List(_))
                && args[1] == SplType::Int
                && args[2] == SplType::Int
            {
                Ok(args[0].clone())
            } else {
                Err("list.slice expects (list<T>, int, int)".into())
            }
        }
        "list.concat" => {
            if args.len() == 2 {
                if let (SplType::List(a), SplType::List(b)) = (&args[0], &args[1]) {
                    if let Some(u) = unify_types(a, b) {
                        return Ok(SplType::List(Box::new(u)));
                    }
                }
            }
            Err("list.concat expects (list<T>, list<T>)".into())
        }
        "list.contains" => {
            if args.len() == 2 {
                if let SplType::List(elem) = &args[0] {
                    if are_eq_compatible(elem, &args[1]) {
                        return Ok(SplType::Bool);
                    }
                }
            }
            Err("list.contains expects (list<T>, T)".into())
        }
        "map.has" => {
            if args.len() == 2 && matches!(&args[0], SplType::Map(_)) && is_string_like(&args[1]) {
                Ok(SplType::Bool)
            } else {
                Err("map.has expects (map<string, T>, string)".into())
            }
        }
        "map.get" => {
            if args.len() == 2 && is_string_like(&args[1]) {
                if let SplType::Map(val_ty) = &args[0] {
                    return Ok(SplType::nullable((**val_ty).clone()));
                }
            }
            Err("map.get expects (map<string, T>, string)".into())
        }
        "map.set" => {
            if args.len() == 3 && is_string_like(&args[1]) {
                if let SplType::Map(val_ty) = &args[0] {
                    if is_assignable(&args[2], val_ty) {
                        return Ok(args[0].clone());
                    }
                }
            }
            Err("map.set expects (map<string, T>, string, T)".into())
        }
        "map.delete" => {
            if args.len() == 2 && matches!(&args[0], SplType::Map(_)) && is_string_like(&args[1]) {
                Ok(args[0].clone())
            } else {
                Err("map.delete expects (map<string, T>, string)".into())
            }
        }
        "map.keys" => {
            if args.len() == 1 && matches!(&args[0], SplType::Map(_)) {
                Ok(SplType::List(Box::new(SplType::String)))
            } else {
                Err("map.keys expects (map<string, T>)".into())
            }
        }
        "map.values" => {
            if args.len() == 1 {
                if let SplType::Map(val_ty) = &args[0] {
                    return Ok(SplType::List(val_ty.clone()));
                }
            }
            Err("map.values expects (map<string, T>)".into())
        }
        "math.abs_i" => {
            if args == [SplType::Int] {
                Ok(SplType::Int)
            } else {
                Err("math.abs_i expects (int)".into())
            }
        }
        "math.min_i" | "math.max_i" => {
            if args == [SplType::Int, SplType::Int] {
                Ok(SplType::Int)
            } else {
                Err(format!("{id} expects (int, int)"))
            }
        }
        "math.abs_f" | "math.floor" | "math.ceil" | "math.round" => {
            if args == [SplType::Float] {
                Ok(SplType::Float)
            } else {
                Err(format!("{id} expects (float)"))
            }
        }
        "math.min_f" | "math.max_f" => {
            if args == [SplType::Float, SplType::Float] {
                Ok(SplType::Float)
            } else {
                Err(format!("{id} expects (float, float)"))
            }
        }
        "json.stringify" => {
            if args.len() == 1 && args[0] != SplType::Void {
                Ok(SplType::String)
            } else {
                Err("json.stringify expects 1 non-void value".into())
            }
        }
        "json.parse" => {
            if args.len() == 1 && is_string_like(&args[0]) {
                Ok(SplType::Json)
            } else {
                Err("json.parse expects (string)".into())
            }
        }
        _ => Err(format!("Unknown built-in '{id}'")),
    }
}
