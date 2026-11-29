pub mod builtins;
pub mod bytecode;
pub mod catalog;
pub mod cli;
pub mod effects;
pub mod schema;
pub mod state;
pub mod trace;
pub mod types;
pub mod value;
pub mod verifier;
pub mod vm;

pub use bytecode::{bytecode_sha256, parse_bytecode, serialize_bytecode, BytecodeProgram};
pub use catalog::SignatureCatalog;
pub use effects::{RuntimeDispatcher, RuntimeDispatcherConfig};
pub use trace::{EffectKind, EffectOutcome, EffectRecord, NormativeTrace, VmLimits, VmResult};
pub use value::{canonical_json_parse, canonical_json_stringify, JsonValue, SplErrorValue, SplValue, TrapCode};
pub use verifier::{verify_program, VerifyError, VerifyOptions};
pub use vm::{
    format_effect_args_for_display, run_vm, EffectDispatchResult, EffectDispatcher,
    EffectRecordedCallback, EffectRequest, EffectStartCallback, EffectStartEvent, LogCallback,
    ReplayMode, RunVmError, RunVmOptions,
};
