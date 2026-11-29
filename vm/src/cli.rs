use crate::bytecode::{bytecode_sha256, parse_bytecode};
use crate::catalog::SignatureCatalog;
use crate::effects::mcp::{parse_mcp_servers_config, McpServerConfig};
use crate::effects::tool_bridge::ToolsWorkerConfig;
use crate::effects::{RuntimeDispatcher, RuntimeDispatcherConfig};
use crate::state::{commit_state_atomic, load_state_file};
use crate::trace::{read_wal_jsonl, EffectOutcome, EffectRecord, VmLimits, VmResult};
use crate::types::SplType;
use crate::value::{canonical_json_parse, canonical_json_stringify, JsonValue};
use crate::verifier::{verify_program, VerifyOptions};
use crate::vm::{
    format_effect_args_for_display, run_vm, EffectRecordedCallback, EffectStartCallback,
    LogCallback, NoopDispatcher, ReplayMode, RunVmOptions,
};
use clap::{Args, Parser, Subcommand};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Parser, Debug)]
#[command(
    name = "spl-vm",
    version = "6.0.0",
    about = "Deterministic, statically verified stack virtual machine for SPL (SPLB 6)"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Verify and execute compiled SPLB 6 bytecode
    Run(RunArgs),
    /// Run the mandatory 4-phase static bytecode verifier without executing
    Verify(VerifyArgs),
    /// Strictly replay a recorded trace offline or recover from a WAL
    Replay(ReplayArgs),
    /// Inspect bytecode SHA-256, catalog digest, capabilities, types, and functions
    Inspect(InspectArgs),
}

#[derive(Args, Debug)]
pub struct RunArgs {
    /// Path to .splb bytecode file (or '-' for stdin; omitted when using --envelope)
    pub file: Option<String>,

    /// Machine-to-machine JSON Run Envelope file (or '-' for stdin)
    #[arg(long)]
    pub envelope: Option<String>,

    /// Signature Catalog JSON file (auto-uses ./catalog.json if present)
    #[arg(short = 'c', long)]
    pub catalog: Option<PathBuf>,

    /// Input values JSON file
    #[arg(short = 'i', long, alias = "input")]
    pub inputs: Option<PathBuf>,

    /// Inline JSON object for inputs
    #[arg(long)]
    pub input_json: Option<String>,

    /// Pass individual typed input as key=value (repeatable)
    #[arg(long = "arg")]
    pub args: Vec<String>,

    /// Initial durable state JSON file
    #[arg(short = 's', long)]
    pub state: Option<PathBuf>,

    /// Atomically overwrite --state file on clean exit (rolled back on trap)
    #[arg(long)]
    pub commit_state: bool,

    /// Atomically write final state to a specific file on clean exit
    #[arg(long)]
    pub save_state: Option<PathBuf>,

    /// Mount virtual FS / shell root as root=dir (repeatable)
    #[arg(long = "mount")]
    pub mounts: Vec<String>,

    /// MCP servers configuration JSON (stdio & Streamable HTTP)
    #[arg(long)]
    pub mcp_config: Option<PathBuf>,

    /// ESM module exporting host JS tool handlers (spawned via Node JSON-RPC shim)
    #[arg(long)]
    pub js_tools: Option<PathBuf>,

    /// Custom external executable speaking JSON-RPC 2.0 over stdio for tool.*
    #[arg(long)]
    pub tools_worker: Option<String>,

    /// Override VM logical limits JSON file
    #[arg(long)]
    pub limits: Option<PathBuf>,

    /// Append-only effect WAL JSONL file (resumes automatically if non-empty)
    #[arg(long)]
    pub wal: Option<PathBuf>,

    /// Save full canonical trace JSON to file
    #[arg(long)]
    pub trace_out: Option<PathBuf>,

    /// Print full canonical trace JSON to stdout
    #[arg(long)]
    pub json: bool,

    /// Print only the result JSON object to stdout
    #[arg(long)]
    pub result_only: bool,

    /// Suppress diagnostic messages on stderr
    #[arg(short = 'q', long)]
    pub quiet: bool,
}

#[derive(Args, Debug)]
pub struct VerifyArgs {
    /// Path to .splb bytecode file (or '-' for stdin)
    pub file: String,

    /// Signature Catalog JSON file for digest & capability authorization checks
    #[arg(short = 'c', long)]
    pub catalog: Option<PathBuf>,

    /// Mounted virtual roots as root=dir (repeatable; checks required mounts if provided)
    #[arg(long = "mount")]
    pub mounts: Vec<String>,

    /// Output verification result as JSON
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ReplayArgs {
    /// Path to .splb bytecode file (or '-' for stdin)
    pub file: String,

    /// Recorded trace JSON file
    #[arg(short = 't', long)]
    pub trace: Option<PathBuf>,

    /// Strict offline replay (0 live calls; traps REPLAY_DIVERGENCE on mismatch/exhaustion)
    #[arg(long)]
    pub strict: bool,

    /// Partial effect WAL JSONL for crash recovery
    #[arg(long)]
    pub wal: Option<PathBuf>,

    /// Signature Catalog JSON (needed for live recovery)
    #[arg(short = 'c', long)]
    pub catalog: Option<PathBuf>,

    /// Override inputs JSON file
    #[arg(short = 'i', long)]
    pub inputs: Option<PathBuf>,

    /// Initial state JSON file
    #[arg(short = 's', long)]
    pub state: Option<PathBuf>,

    /// Mount virtual FS / shell root for live recovery (repeatable)
    #[arg(long = "mount")]
    pub mounts: Vec<String>,

    /// MCP servers configuration JSON for live recovery
    #[arg(long)]
    pub mcp_config: Option<PathBuf>,

    /// JS tools module for live recovery
    #[arg(long)]
    pub js_tools: Option<PathBuf>,

    /// Custom external tools worker for live recovery
    #[arg(long)]
    pub tools_worker: Option<String>,

    /// Write replayed trace JSON to file
    #[arg(long)]
    pub trace_out: Option<PathBuf>,

    /// Output raw canonical trace JSON
    #[arg(long)]
    pub json: bool,

    /// Suppress diagnostic messages and eager effect/log printing on stderr
    #[arg(short = 'q', long)]
    pub quiet: bool,
}

#[derive(Args, Debug)]
pub struct InspectArgs {
    /// Path to .splb bytecode file (or '-' for stdin)
    pub file: String,

    /// Also print the full SPLB 6 bytecode disassembly
    #[arg(long)]
    pub disasm: bool,

    /// Output inspection report as JSON
    #[arg(long)]
    pub json: bool,
}

fn ansi_stderr(enabled: bool, code: &str, text: &str) -> String {
    if enabled {
        format!("\x1b[{code}m{text}\x1b[0m")
    } else {
        text.to_string()
    }
}

fn make_stderr_hooks(
    quiet: bool,
) -> (
    Option<LogCallback>,
    Option<EffectStartCallback>,
    Option<EffectRecordedCallback>,
) {
    if quiet {
        return (Some(Arc::new(|_| {})), None, None);
    }

    let use_color = io::stderr().is_terminal() && std::env::var_os("NO_COLOR").is_none();

    let on_log: LogCallback = Arc::new(move |msg: &str| {
        let mut stderr = io::stderr();
        let _ = writeln!(stderr, "{} {}", ansi_stderr(use_color, "32", "[log]"), msg);
        let _ = stderr.flush();
    });

    let on_effect_start: EffectStartCallback = Arc::new(move |ev| {
        let tag = if ev.replayed {
            format!("[effect #{} replay]", ev.seq)
        } else {
            format!("[effect #{}]", ev.seq)
        };
        let args_str = format_effect_args_for_display(&ev.args, 200, 1024);
        let mut stderr = io::stderr();
        let _ = writeln!(
            stderr,
            "{} {} {} {}",
            ansi_stderr(use_color, "2", &tag),
            ansi_stderr(use_color, "36", ev.kind.as_str()),
            ansi_stderr(use_color, "33", &ev.target),
            ansi_stderr(use_color, "2", &args_str),
        );
        let _ = stderr.flush();
    });

    let on_effect_recorded: EffectRecordedCallback = Arc::new(move |rec| {
        let tag = format!("[effect #{}]", rec.seq);
        match &rec.outcome {
            EffectOutcome::Error { error } => {
                let mut stderr = io::stderr();
                let _ = writeln!(
                    stderr,
                    "{} {} {}",
                    ansi_stderr(use_color, "2", &tag),
                    ansi_stderr(use_color, "31", &format!("err:{}", error.code)),
                    error.message,
                );
                let _ = stderr.flush();
            }
            EffectOutcome::Ok {
                value,
                confidence: Some(conf),
                ..
            } => {
                let choice = match value {
                    JsonValue::String(s) => s.clone(),
                    JsonValue::Null => "null".to_string(),
                    other => canonical_json_stringify(other).unwrap_or_else(|_| "?".to_string()),
                };
                let mut stderr = io::stderr();
                let _ = writeln!(
                    stderr,
                    "{} {} {}",
                    ansi_stderr(use_color, "2", &tag),
                    ansi_stderr(use_color, "32", "ok"),
                    ansi_stderr(
                        use_color,
                        "2",
                        &format!("(choice={choice}, confidence={:.1}%)", conf * 100.0)
                    ),
                );
                let _ = stderr.flush();
            }
            _ => {}
        }
    });

    (
        Some(on_log),
        Some(on_effect_start),
        Some(on_effect_recorded),
    )
}

/// Entrypoint returning process exit code:
/// `0` = ok, `1` = VM trap / unhandled error, `2` = verification / CLI / I/O error.
pub async fn run_cli(cli: Cli) -> i32 {
    match cli.command {
        Commands::Run(args) => cmd_run(args).await,
        Commands::Verify(args) => cmd_verify(args),
        Commands::Replay(args) => cmd_replay(args).await,
        Commands::Inspect(args) => cmd_inspect(args),
    }
}

async fn cmd_run(args: RunArgs) -> i32 {
    if let Some(env_path) = args.envelope.clone() {
        return cmd_run_envelope(&env_path).await;
    }

    let Some(file_arg) = args.file else {
        eprintln!("Error: missing <file.splb> argument (or pass --envelope <file|->)");
        return 2;
    };

    let bytecode_text = match read_text_or_stdin(&file_arg) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let catalog = match resolve_catalog(args.catalog.as_deref(), args.quiet) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let mounts = match parse_mounts(&args.mounts) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let mcp_servers = match load_mcp_config(args.mcp_config.as_deref()) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let tools_worker = match resolve_tools_worker(args.js_tools.as_deref(), args.tools_worker.as_deref()) {
        Ok(w) => w,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let limits = match load_limits(args.limits.as_deref()) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    // Parse bytecode header briefly to allow --arg type coercion
    let parsed_preview = parse_bytecode(&bytecode_text).ok();
    let inputs = match load_inputs(
        args.inputs.as_deref(),
        args.input_json.as_deref(),
        &args.args,
        parsed_preview.as_ref(),
    ) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let initial_state = match args.state.as_deref() {
        Some(p) => match load_state_file(p) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("Error: {e}");
                return 2;
            }
        },
        None => BTreeMap::new(),
    };

    let replay_log = match args.wal.as_deref() {
        Some(p) => match read_wal_jsonl(p) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("Error: {e}");
                return 2;
            }
        },
        None => Vec::new(),
    };
    let replay_mode = if replay_log.is_empty() {
        ReplayMode::Live
    } else {
        ReplayMode::Recovery
    };

    let mounted_set: BTreeSet<String> = mounts.keys().cloned().collect();
    let dispatcher = Arc::new(RuntimeDispatcher::new(RuntimeDispatcherConfig {
        catalog: catalog.clone(),
        mounts,
        mcp_servers,
        tools_worker,
        openai_api_key: None,
        openai_base_url: None,
    }));

    let (on_log, on_effect_start, on_effect_recorded) = make_stderr_hooks(args.quiet);
    let trace = match run_vm(RunVmOptions {
        bytecode_text: &bytecode_text,
        catalog: Some(&catalog),
        mounted_roots: Some(&mounted_set),
        inputs,
        initial_state,
        limits,
        dispatcher,
        replay_log,
        replay_mode,
        wal_path: args.wal.clone(),
        on_log,
        on_effect_start,
        on_effect_recorded,
    })
    .await
    {
        Ok(t) => t,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    // Atomic state commit ONLY on clean ok completion
    if let VmResult::Ok {
        ref final_state, ..
    } = trace.result
    {
        let commit_target = args
            .save_state
            .as_deref()
            .or_else(|| if args.commit_state { args.state.as_deref() } else { None });
        if let Some(target_path) = commit_target {
            if let Err(e) = commit_state_atomic(target_path, final_state) {
                eprintln!("Error committing durable state: {e}");
                return 2;
            }
        }
    }

    if let Some(trace_path) = args.trace_out {
        match trace.full_canonical_json() {
            Ok(json_str) => {
                if let Err(e) = write_file_ensuring_dir(&trace_path, &format!("{json_str}\n")) {
                    eprintln!("Error writing trace: {e}");
                    return 2;
                }
            }
            Err(e) => {
                eprintln!("Error serializing trace: {e}");
                return 2;
            }
        }
    }

    if args.result_only {
        match canonical_json_stringify(&trace.result.to_json()) {
            Ok(s) => println!("{s}"),
            Err(e) => {
                eprintln!("Error serializing result: {e}");
                return 2;
            }
        }
    } else {
        match trace.full_canonical_json() {
            Ok(s) => println!("{s}"),
            Err(e) => {
                eprintln!("Error serializing trace: {e}");
                return 2;
            }
        }
    }

    if trace.result.is_ok() {
        0
    } else {
        1
    }
}

/// Machine-to-machine JSON Run Envelope mode (`spl-vm run --envelope <file|->`).
async fn cmd_run_envelope(env_path: &str) -> i32 {
    let raw = match read_text_or_stdin(env_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error reading envelope: {e}");
            return 2;
        }
    };
    let parsed = match canonical_json_parse(&raw) {
        Ok(JsonValue::Object(obj)) => obj,
        Ok(_) => {
            eprintln!("Error: envelope must be a JSON object");
            return 2;
        }
        Err(e) => {
            eprintln!("Error parsing envelope JSON: {e}");
            return 2;
        }
    };

    let bytecode_text = match parsed.get("bytecode") {
        Some(JsonValue::String(s)) => s.clone(),
        _ => {
            eprintln!("Error: envelope missing 'bytecode' string");
            return 2;
        }
    };

    let catalog = match parsed.get("catalog") {
        Some(c) => match SignatureCatalog::from_json(c) {
            Ok(cat) => Some(cat),
            Err(e) => {
                eprintln!("Error validating envelope catalog: {e}");
                return 2;
            }
        },
        None => None,
    };

    let inputs = match parsed.get("inputs") {
        Some(JsonValue::Object(m)) => m.clone(),
        _ => BTreeMap::new(),
    };

    let initial_state = match parsed.get("initial_state") {
        Some(JsonValue::Object(m)) => m.clone(),
        _ => BTreeMap::new(),
    };

    let limits = match parsed.get("limits") {
        Some(l) => match VmLimits::from_json_overrides(l) {
            Ok(lim) => lim,
            Err(e) => {
                eprintln!("Error parsing envelope limits: {e}");
                return 2;
            }
        },
        None => VmLimits::default(),
    };

    let mut mounts = BTreeMap::new();
    if let Some(JsonValue::Object(m)) = parsed.get("mounts") {
        for (k, v) in m {
            if let JsonValue::String(p) = v {
                mounts.insert(k.clone(), PathBuf::from(p));
            }
        }
    }

    let mcp_servers = match parsed.get("mcp_servers") {
        Some(v) => match parse_mcp_servers_config(v) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("Error parsing envelope mcp_servers: {e}");
                return 2;
            }
        },
        None => BTreeMap::new(),
    };

    let tools_worker = match parsed.get("tools_worker") {
        Some(JsonValue::Object(obj)) => {
            if let Some(JsonValue::String(cmd)) = obj.get("command") {
                let args = match obj.get("args") {
                    Some(JsonValue::Array(arr)) => arr
                        .iter()
                        .filter_map(|v| match v {
                            JsonValue::String(s) => Some(s.clone()),
                            _ => None,
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                Some(ToolsWorkerConfig {
                    command: cmd.clone(),
                    args,
                })
            } else if let Some(JsonValue::String(mod_path)) = obj.get("js_tools") {
                Some(ToolsWorkerConfig::from_js_tools_module(Path::new(mod_path)))
            } else {
                None
            }
        }
        _ => None,
    };

    let mut replay_log = Vec::new();
    if let Some(JsonValue::Array(arr)) = parsed.get("replay_effects") {
        for item in arr {
            match EffectRecord::from_json(item) {
                Ok(r) => replay_log.push(r),
                Err(e) => {
                    eprintln!("Error parsing envelope replay_effects: {e}");
                    return 2;
                }
            }
        }
    }

    let strict_replay = matches!(parsed.get("strict_replay"), Some(JsonValue::Bool(true)));
    let replay_mode = if strict_replay {
        ReplayMode::StrictReplay
    } else if !replay_log.is_empty() {
        ReplayMode::Recovery
    } else {
        ReplayMode::Live
    };

    let wal_path = match parsed.get("wal_path") {
        Some(JsonValue::String(s)) => Some(PathBuf::from(s)),
        _ => None,
    };

    let mounted_set: BTreeSet<String> = mounts.keys().cloned().collect();
    let dispatcher: Arc<dyn crate::vm::EffectDispatcher> = if strict_replay {
        Arc::new(NoopDispatcher)
    } else {
        Arc::new(RuntimeDispatcher::new(RuntimeDispatcherConfig {
            catalog: catalog.clone().unwrap_or_else(SignatureCatalog::empty),
            mounts,
            mcp_servers,
            tools_worker,
            openai_api_key: None,
            openai_base_url: None,
        }))
    };

    let quiet = matches!(parsed.get("quiet"), Some(JsonValue::Bool(true)));
    let (on_log, on_effect_start, on_effect_recorded) = make_stderr_hooks(quiet);

    let trace = match run_vm(RunVmOptions {
        bytecode_text: &bytecode_text,
        catalog: catalog.as_ref(),
        mounted_roots: if strict_replay {
            None
        } else {
            Some(&mounted_set)
        },
        inputs,
        initial_state,
        limits,
        dispatcher,
        replay_log,
        replay_mode,
        wal_path,
        on_log,
        on_effect_start,
        on_effect_recorded,
    })
    .await
    {
        Ok(t) => t,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    match trace.full_canonical_json() {
        Ok(s) => println!("{s}"),
        Err(e) => {
            eprintln!("Error serializing trace: {e}");
            return 2;
        }
    }

    if trace.result.is_ok() {
        0
    } else {
        1
    }
}

fn cmd_verify(args: VerifyArgs) -> i32 {
    let text = match read_text_or_stdin(&args.file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };
    let prog = match parse_bytecode(&text) {
        Ok(p) => p,
        Err(e) => {
            if args.json {
                let mut m = BTreeMap::new();
                m.insert("code".into(), JsonValue::String(e.code.into()));
                m.insert("message".into(), JsonValue::String(e.message));
                m.insert("ok".into(), JsonValue::Bool(false));
                println!("{}", canonical_json_stringify(&JsonValue::Object(m)).unwrap());
            } else {
                eprintln!("{e}");
            }
            return 2;
        }
    };

    let catalog = match args.catalog.as_deref() {
        Some(p) => match load_catalog_file(p) {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("Error: {e}");
                return 2;
            }
        },
        None => None,
    };

    let mounts = match parse_mounts(&args.mounts) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };
    let mounted_set: BTreeSet<String> = mounts.keys().cloned().collect();
    let check_mounts = !args.mounts.is_empty();

    match verify_program(
        &prog,
        &VerifyOptions {
            catalog: catalog.as_ref(),
            mounted_roots: if check_mounts { Some(&mounted_set) } else { None },
            max_operand_stack: VmLimits::default().max_operand_stack,
            check_mounts,
        },
    ) {
        Ok(()) => {
            if args.json {
                let mut m = BTreeMap::new();
                m.insert("bytecode_sha256".into(), JsonValue::String(bytecode_sha256(&text)));
                m.insert("catalog_sha256".into(), JsonValue::String(prog.catalog_sha256));
                m.insert("ok".into(), JsonValue::Bool(true));
                println!("{}", canonical_json_stringify(&JsonValue::Object(m)).unwrap());
            } else {
                println!(
                    "OK: SPLB 6 bytecode verified ({} functions, {} capabilities)",
                    prog.functions.len(),
                    prog.capabilities.len()
                );
            }
            0
        }
        Err(e) => {
            if args.json {
                let mut m = BTreeMap::new();
                m.insert("code".into(), JsonValue::String(e.code.into()));
                m.insert("message".into(), JsonValue::String(e.message));
                m.insert("ok".into(), JsonValue::Bool(false));
                println!("{}", canonical_json_stringify(&JsonValue::Object(m)).unwrap());
            } else {
                eprintln!("{e}");
            }
            2
        }
    }
}

async fn cmd_replay(args: ReplayArgs) -> i32 {
    let bytecode_text = match read_text_or_stdin(&args.file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    let mut inputs = BTreeMap::new();
    let mut initial_state = BTreeMap::new();
    let mut limits = VmLimits::default();
    let mut replay_log = Vec::new();
    let mut trace_catalog_sha: Option<String> = None;

    if let Some(trace_path) = args.trace.as_deref() {
        let raw = match fs::read_to_string(trace_path) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("Error reading trace file: {e}");
                return 2;
            }
        };
        let parsed = match canonical_json_parse(&raw) {
            Ok(JsonValue::Object(obj)) => obj,
            _ => {
                eprintln!("Error: trace file must be a JSON object");
                return 2;
            }
        };
        if let Some(JsonValue::String(cs)) = parsed.get("catalog_sha256") {
            trace_catalog_sha = Some(cs.clone());
        }
        if let Some(JsonValue::Object(m)) = parsed.get("inputs") {
            inputs = m.clone();
        }
        if let Some(JsonValue::Object(m)) = parsed.get("initial_state") {
            initial_state = m.clone();
        }
        if let Some(lim) = parsed.get("limits") {
            if let Ok(parsed_lim) = VmLimits::from_json_overrides(lim) {
                limits = parsed_lim;
            }
        }
        if let Some(JsonValue::Array(arr)) = parsed.get("effects") {
            for item in arr {
                match EffectRecord::from_json(item) {
                    Ok(r) => replay_log.push(r),
                    Err(e) => {
                        eprintln!("Error parsing trace effect record: {e}");
                        return 2;
                    }
                }
            }
        }
    }

    if let Some(wal_path) = args.wal.as_deref() {
        match read_wal_jsonl(wal_path) {
            Ok(recs) => replay_log = recs,
            Err(e) => {
                eprintln!("Error reading WAL: {e}");
                return 2;
            }
        }
    }

    if let Some(inp_path) = args.inputs.as_deref() {
        match fs::read_to_string(inp_path).and_then(|s| {
            canonical_json_parse(&s).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
        }) {
            Ok(JsonValue::Object(m)) => inputs = m,
            Ok(_) => {
                eprintln!("Error: inputs file must be a JSON object");
                return 2;
            }
            Err(e) => {
                eprintln!("Error reading inputs: {e}");
                return 2;
            }
        }
    }

    if let Some(st_path) = args.state.as_deref() {
        match load_state_file(st_path) {
            Ok(m) => initial_state = m,
            Err(e) => {
                eprintln!("Error reading state: {e}");
                return 2;
            }
        }
    }

    // In strict replay mode, verify trace catalog_sha256 matches bytecode header
    if let Some(ref expected_cat_sha) = trace_catalog_sha {
        if let Ok(prog) = parse_bytecode(&bytecode_text) {
            if prog.catalog_sha256 != *expected_cat_sha {
                eprintln!(
                    "VERIFY_CATALOG_MISMATCH: bytecode expects {}, trace has {}",
                    prog.catalog_sha256, expected_cat_sha
                );
                return 2;
            }
        }
    }

    let replay_mode = if args.strict || args.wal.is_none() {
        ReplayMode::StrictReplay
    } else {
        ReplayMode::Recovery
    };

    let catalog = if let Some(p) = args.catalog.as_deref() {
        match load_catalog_file(p) {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("Error loading catalog: {e}");
                return 2;
            }
        }
    } else {
        None
    };

    let mounts = match parse_mounts(&args.mounts) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };
    let mounted_set: BTreeSet<String> = mounts.keys().cloned().collect();

    let dispatcher: Arc<dyn crate::vm::EffectDispatcher> =
        if replay_mode == ReplayMode::StrictReplay {
            Arc::new(NoopDispatcher)
        } else {
            let mcp_servers = match load_mcp_config(args.mcp_config.as_deref()) {
                Ok(m) => m,
                Err(e) => {
                    eprintln!("Error: {e}");
                    return 2;
                }
            };
            let tools_worker = match resolve_tools_worker(
                args.js_tools.as_deref(),
                args.tools_worker.as_deref(),
            ) {
                Ok(w) => w,
                Err(e) => {
                    eprintln!("Error: {e}");
                    return 2;
                }
            };
            Arc::new(RuntimeDispatcher::new(RuntimeDispatcherConfig {
                catalog: catalog.clone().unwrap_or_else(SignatureCatalog::empty),
                mounts,
                mcp_servers,
                tools_worker,
                openai_api_key: None,
                openai_base_url: None,
            }))
        };

    let (on_log, on_effect_start, on_effect_recorded) = make_stderr_hooks(args.quiet);
    let trace = match run_vm(RunVmOptions {
        bytecode_text: &bytecode_text,
        catalog: catalog.as_ref(),
        mounted_roots: if replay_mode == ReplayMode::StrictReplay {
            None
        } else {
            Some(&mounted_set)
        },
        inputs,
        initial_state,
        limits,
        dispatcher,
        replay_log,
        replay_mode,
        wal_path: args.wal,
        on_log,
        on_effect_start,
        on_effect_recorded,
    })
    .await
    {
        Ok(t) => t,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };

    if let Some(out_path) = args.trace_out {
        if let Ok(s) = trace.full_canonical_json() {
            let _ = write_file_ensuring_dir(&out_path, &format!("{s}\n"));
        }
    }

    match trace.full_canonical_json() {
        Ok(s) => println!("{s}"),
        Err(e) => {
            eprintln!("Error serializing trace: {e}");
            return 2;
        }
    }

    if trace.result.is_ok() {
        0
    } else {
        1
    }
}

fn cmd_inspect(args: InspectArgs) -> i32 {
    let text = match read_text_or_stdin(&args.file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error: {e}");
            return 2;
        }
    };
    let prog = match parse_bytecode(&text) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let sha = bytecode_sha256(&text);

    if args.json {
        let mut obj = BTreeMap::new();
        obj.insert("bytecode_sha256".into(), JsonValue::String(sha));
        obj.insert(
            "capabilities".into(),
            JsonValue::Array(
                prog.capabilities
                    .iter()
                    .map(|c| JsonValue::String(c.clone()))
                    .collect(),
            ),
        );
        obj.insert("catalog_sha256".into(), JsonValue::String(prog.catalog_sha256));
        obj.insert(
            "functions".into(),
            JsonValue::Array(
                prog.functions
                    .iter()
                    .map(|f| {
                        let mut fm = BTreeMap::new();
                        fm.insert("instructions".into(), JsonValue::Int(f.code.len() as i64));
                        fm.insert(
                            "locals".into(),
                            JsonValue::Int(f.local_type_idxs.len() as i64),
                        );
                        fm.insert("name".into(), JsonValue::String(f.name.clone()));
                        fm.insert(
                            "ret_type".into(),
                            JsonValue::String(prog.types[f.ret_type_idx].canonical_string()),
                        );
                        JsonValue::Object(fm)
                    })
                    .collect(),
            ),
        );
        obj.insert("spec_version".into(), JsonValue::String("6".into()));
        println!("{}", canonical_json_stringify(&JsonValue::Object(obj)).unwrap());
    } else {
        println!("SPLB 6 Bytecode ({})", args.file);
        println!("  bytecode_sha256: {sha}");
        println!("  catalog_sha256:  {}", prog.catalog_sha256);
        println!("  capabilities:    {:?}", prog.capabilities);
        println!("  inputs:          {}", prog.inputs.len());
        println!("  states:          {}", prog.states.len());
        println!("  types:           {}", prog.types.len());
        println!("  schemas:         {}", prog.schemas.len());
        println!("  functions:");
        for f in &prog.functions {
            let params: Vec<String> = f
                .param_type_idxs
                .iter()
                .map(|&i| prog.types[i].canonical_string())
                .collect();
            println!(
                "    fn {}({}) -> {}  (locals={}, instructions={})",
                f.name,
                params.join(", "),
                prog.types[f.ret_type_idx].canonical_string(),
                f.local_type_idxs.len(),
                f.code.len()
            );
        }
        if args.disasm {
            println!("\n{text}");
        }
    }
    0
}

fn read_text_or_stdin(arg: &str) -> Result<String, String> {
    if arg == "-" {
        let mut buf = String::new();
        io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("Failed reading stdin: {e}"))?;
        Ok(buf)
    } else {
        fs::read_to_string(arg).map_err(|e| format!("Failed reading '{arg}': {e}"))
    }
}

fn load_catalog_file(path: &Path) -> Result<SignatureCatalog, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("Failed reading catalog '{}': {e}", path.display()))?;
    let val = canonical_json_parse(&raw)?;
    SignatureCatalog::from_json(&val)
}

fn resolve_catalog(flag_path: Option<&Path>, quiet: bool) -> Result<SignatureCatalog, String> {
    if let Some(p) = flag_path {
        return load_catalog_file(p);
    }
    let auto = Path::new("catalog.json");
    if auto.exists() {
        if !quiet {
            eprintln!("Using catalog: ./catalog.json");
        }
        return load_catalog_file(auto);
    }
    Ok(SignatureCatalog::empty())
}

fn parse_mounts(specs: &[String]) -> Result<BTreeMap<String, PathBuf>, String> {
    let mut out = BTreeMap::new();
    for spec in specs {
        let (root, dir) = spec
            .split_once('=')
            .or_else(|| spec.split_once(':'))
            .ok_or_else(|| format!("Invalid --mount '{spec}'; expected <root>=<dir>"))?;
        if root.is_empty() || dir.is_empty() {
            return Err(format!("Invalid --mount '{spec}'; expected <root>=<dir>"));
        }
        let abs = fs::canonicalize(dir).unwrap_or_else(|_| PathBuf::from(dir));
        out.insert(root.to_string(), abs);
    }
    Ok(out)
}

fn load_mcp_config(path: Option<&Path>) -> Result<BTreeMap<String, McpServerConfig>, String> {
    let Some(p) = path else {
        return Ok(BTreeMap::new());
    };
    let raw = fs::read_to_string(p)
        .map_err(|e| format!("Failed reading MCP config '{}': {e}", p.display()))?;
    let val = canonical_json_parse(&raw)?;
    parse_mcp_servers_config(&val)
}

fn resolve_tools_worker(
    js_tools: Option<&Path>,
    tools_worker: Option<&str>,
) -> Result<Option<ToolsWorkerConfig>, String> {
    if let Some(mod_path) = js_tools {
        return Ok(Some(ToolsWorkerConfig::from_js_tools_module(mod_path)));
    }
    if let Some(cmd) = tools_worker {
        let parts: Vec<String> = cmd.split_whitespace().map(|s| s.to_string()).collect();
        if parts.is_empty() {
            return Err("--tools-worker command cannot be empty".into());
        }
        return Ok(Some(ToolsWorkerConfig {
            command: parts[0].clone(),
            args: parts[1..].to_vec(),
        }));
    }
    Ok(None)
}

fn load_limits(path: Option<&Path>) -> Result<VmLimits, String> {
    let Some(p) = path else {
        return Ok(VmLimits::default());
    };
    let raw = fs::read_to_string(p)
        .map_err(|e| format!("Failed reading limits '{}': {e}", p.display()))?;
    let val = canonical_json_parse(&raw)?;
    VmLimits::from_json_overrides(&val)
}

fn load_inputs(
    file: Option<&Path>,
    inline_json: Option<&str>,
    kv_args: &[String],
    prog: Option<&crate::bytecode::BytecodeProgram>,
) -> Result<BTreeMap<String, JsonValue>, String> {
    let mut out = BTreeMap::new();
    if let Some(p) = file {
        let raw = fs::read_to_string(p)
            .map_err(|e| format!("Failed reading inputs '{}': {e}", p.display()))?;
        match canonical_json_parse(&raw)? {
            JsonValue::Object(m) => out.extend(m),
            _ => return Err("Inputs file must be a JSON object".into()),
        }
    }
    if let Some(inline) = inline_json {
        match canonical_json_parse(inline)? {
            JsonValue::Object(m) => out.extend(m),
            _ => return Err("--input-json must be a JSON object".into()),
        }
    }
    for kv in kv_args {
        let (k, raw_v) = kv
            .split_once('=')
            .ok_or_else(|| format!("Invalid --arg '{kv}'; expected key=value"))?;
        let declared_ty = prog.and_then(|p| {
            p.inputs
                .iter()
                .find(|inp| inp.name == k)
                .and_then(|inp| p.types.get(inp.type_idx))
        });
        let val = coerce_cli_arg(raw_v, declared_ty)?;
        out.insert(k.to_string(), val);
    }
    Ok(out)
}

fn coerce_cli_arg(raw_val: &str, declared_ty: Option<&SplType>) -> Result<JsonValue, String> {
    let Some(ty) = declared_ty else {
        return Ok(canonical_json_parse(raw_val).unwrap_or_else(|_| JsonValue::String(raw_val.into())));
    };
    let (inner, nullable) = match ty {
        SplType::Nullable(i) => (i.as_ref(), true),
        other => (other, false),
    };
    if nullable && raw_val == "null" {
        return Ok(JsonValue::Null);
    }
    match inner {
        SplType::String | SplType::StrUnion(_) => Ok(JsonValue::String(raw_val.into())),
        SplType::Bool => match raw_val {
            "true" => Ok(JsonValue::Bool(true)),
            "false" => Ok(JsonValue::Bool(false)),
            _ => Err(format!("Expected 'true' or 'false', got '{raw_val}'")),
        },
        SplType::Int => raw_val
            .parse::<i64>()
            .map(JsonValue::Int)
            .map_err(|_| format!("Expected 64-bit integer, got '{raw_val}'")),
        SplType::Float => {
            let f = raw_val
                .parse::<f64>()
                .map_err(|_| format!("Expected finite float, got '{raw_val}'"))?;
            if !f.is_finite() {
                return Err(format!("Expected finite float, got '{raw_val}'"));
            }
            Ok(JsonValue::Float(if f == 0.0 { 0.0 } else { f }))
        }
        _ => canonical_json_parse(raw_val),
    }
}

fn write_file_ensuring_dir(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating parent dir: {e}"))?;
        }
    }
    fs::write(path, content).map_err(|e| format!("Failed writing '{}': {e}", path.display()))
}
