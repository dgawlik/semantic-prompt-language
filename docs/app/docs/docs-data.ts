export interface TocItem {
  id: string;
  num: string;
  label: string;
}

export const DOCS_TOC: TocItem[] = [
  { id: "architecture", num: "00", label: "Architecture & Modules" },
  { id: "type-system", num: "01", label: "Algebraic Subtyping" },
  { id: "syntax-operators", num: "02", label: "Syntax & Flat Operators" },
  { id: "traits-stdlib", num: "03", label: "Traits & Stdlib" },
  { id: "effects-testing", num: "04", label: "Effects & Test Mocking" },
  { id: "runtime-reflection", num: "05", label: "Runtime & Reflection" },
  { id: "js-ffi", num: "06", label: "JS/TS Interop & Auto-FFI" },
  { id: "packages-security", num: "07", label: "Packages, Lock & Zips" },
  { id: "cli-skill", num: "08", label: "CLI & LLM Agent Skill" },
  { id: "formal-verification", num: "09", label: "Formal Verification" },
  { id: "examples-wasm", num: "10", label: "Examples & WASM" },
];

export const SRC_MODULE_MAP = [
  {
    mod: "src/ast.ts, lexer.ts, parser.ts",
    role: "SPL v6 AST, tokenizer, and recursive-descent parser enforcing Pony/Pyret flat binary operators, expression blocks, ADTs, traits, effects, match, UFCS, and contextual member identifiers.",
  },
  {
    mod: "src/types.ts",
    role: "Simple-sub / MLsub Algebraic Subtyping lattice (Object top, Never bottom, built-in interfaces, unions/intersections, biunification, invariant Array[T], in/out mutable field polarity, and Value Restriction).",
  },
  {
    mod: "src/checker.ts",
    role: "Static checker for coherence/orphan/sealed-builtin trait rules, binary-trait union rejection, UFCS priority, exhaustive pattern matching (excluding guards), flow narrowing, and fixed-point effect inference.",
  },
  {
    mod: "src/codegen.ts",
    role: "Compiles checked SPL v6 programs into ESM JavaScript, TypeScript .d.ts declarations, and .effects.json manifests with uniform runtime dispatch, automatic async lowering, dual sync/$async HOFs, and FFI export wrappers.",
  },
  {
    mod: "src/runtime.ts",
    role: "Zero-dependency 100% safe core runtime: finite number arithmetic, Option/Result/Ordering, [SPL_META] zero-wrapper reflection with checked construct(), cycle-safe FromJs/ToJs, JsRef, SplMap/SplSet, and scoped __fx contexts.",
  },
  {
    mod: "src/toml.ts, zip.ts, package.ts",
    role: "Zero-dependency TOML parser/serializer, hardened pure-Node ZIP reader/writer (zip-slip, symlink & zip-bomb guards), folder/GitHub/zip resolver, single-version diamond check, and deterministic spl.lock.",
  },
  {
    mod: "src/js_binder.ts, linker.ts",
    role: "Sound TypeScript/JavaScript -> SPL auto-binder (.d.ts/.ts/.js) and multi-file acyclic module DAG linker enforcing pub visibility and live ESM FFI binding.",
  },
  {
    mod: "src/audit.ts, context.ts, cli.ts",
    role: "Informational effect & assumption auditor (tree, --diff vs spl.lock, --deny), live LLM context generator (`spl context`), and the 11-command `spl` CLI.",
  },
  {
    mod: "src/smt_solver.ts, smt_emit.ts, verify_ir.ts, verifier.ts",
    role: "Formal Verification engine (VERIFICATION_SPEC.md): external SMT-LIB2 driver (`z3`/`cvc5`) + sound zero-dep `builtin` fallback, deductive WP & bounded symbolic VCs, Burstall-Bornat explicit heap framing, Safe-Int + IEEE-754 QF_FP numerics, loops, quantifiers, and trait LSP checks.",
  },
];

export const TYPE_SYSTEM_ROWS = [
  { spl: "number", js: "number (finite f64)", notes: "NaN & ±Infinity forbidden; -0 normalized to 0; /0 traps (use .checked_div)." },
  { spl: "bigint", js: "bigint", notes: "Arbitrary-precision signed integer; immutable value; implements Numeric." },
  { spl: "string", js: "string", notes: "Immutable UTF-16 string; supports + concat, .len(), .split(), .trim(), etc." },
  { spl: "boolean", js: "boolean", notes: "true | false; short-circuit `and` / `or` with flow-sensitive narrowing." },
  { spl: "symbol", js: "symbol", notes: "Unique opaque identity token; immutable." },
  { spl: "Null", js: "null", notes: "Unit type with sole value null (block statements evaluate to null). No `undefined`." },
  { spl: "Object / Never", js: "top ⊤ / bottom ⊥", notes: "Every type T <: Object (meta, type_name, to_string); Never <: T (diverging)." },
  { spl: "Array[T]", js: "Array + [SPL_META]", notes: "Mutable & strictly INVARIANT in T; arr[i] returns Option[T]; .freeze() snapshots to ReadonlyArray[T]." },
  { spl: "ReadonlyArray[T]", js: "Frozen Array + [SPL_META]", notes: "Immutable & strictly COVARIANT in T; usable inside deeply immutable readonly structs." },
  { spl: "struct / readonly struct", js: "Object / Frozen Object", notes: "Nominal product; readonly structs enforce deep immutability & zero-aliasing verification; copy-update via `S { ..base, f: v }`." },
  { spl: "{ readonly a: T, mut b: U, .. }", js: "Row-polymorphic record", notes: "Covariant reads (readonly), invariant writes (mut); closed object shapes." },
  { spl: "enum Name", js: "Frozen tagged object", notes: "Nominally tagged ADT (unit/tuple/struct variants); immutable covariant payloads." },
  { spl: "(A, B) / (A) -[E]-> R", js: "Frozen Array / Function", notes: "Covariant immutable tuples; contravariant params, covariant return & effects." },
];

export const SOUNDNESS_INVARIANTS = [
  { case: "Mutable Array covariance", rule: "Array[T] is strictly invariant; Array[number] is not Array[Object] (E_TYPE)." },
  { case: "Mutable field covariance", rule: "Mutable fields use in/out polarity: reads are covariant, writes are invariant." },
  { case: "HM let-polymorphism + mutation", rule: "Value Restriction marks mutable allocations (`let xs = []`) weak/monomorphic." },
  { case: "Binary ops on unions", rule: "`(number | string) + (number | string)` rejected (E_UNION_BINARY_OP); narrow with match." },
  { case: "Nested-null indexing", rule: "`arr[i]` returns Option[T] (`Some(null)` vs `None`), preventing ambiguity on Array[Null]." },
  { case: "Mixed operator precedence", rule: "Pony/Pyret flat binary operators reject `1 + 2 * 3` and `a < b < c` (E_FLAT_OP)." },
  { case: "Guarded match exhaustiveness", rule: "Arms with `if` guards never satisfy exhaustiveness; shadowed arms fail (E_UNREACHABLE_ARM)." },
  { case: "JS mutating FFI arrays", rule: "Iterative memoized deep-cloning on FromJs/ToJs isolates mutable containers & preserves cycles." },
  { case: "Untrusted JS calling pub fn", rule: "Compiler-generated `splExportWrap` validates every incoming JS argument via FromJs." },
  { case: "Effect-polymorphic async HOFs", rule: "HOFs emit both synchronous `fn` and async companion `fn$async`, selected statically at call sites." },
  { case: "Invariant-protected struct fields", rule: "Fields referenced in a mutable struct's `invariant` are read-only outside `impl Self` and rejected from `{ mut f: T, .. }` rows." },
  { case: "Mutable heap aliasing", rule: "Burstall-Bornat per-field heap maps model aliasing natively; self-transfer bugs fail `spl verify` unless guarded by `!ref_eq(a, b)`." },
  { case: "Floating-point vs integer math", rule: "`bigint` maps to exact SMT `Int`; `number` uses a sound Safe-Int fast path (`[-2^53+1, 2^53-1]`) with automatic bit-precise IEEE-754 `QF_FP` fallback." },
];

export const SYNTAX_SAMPLE_SPL = `module shapes;

pub struct Box {
  label: string,
  score: number,
}

pub enum Shape {
  Point,
  Circle(number),
  Rect { width: number, height: number },
}

// Flat operators: explicit parens when mixing distinct ops
pub fn area(s: Shape) -> number {
  match s {
    Shape::Point => 0,
    Shape::Circle(r) => 3.14159 * (r * r),
    Shape::Rect { width, height } => width * height,
  }
}

// Row polymorphism: covariant readonly label, invariant mutable score
pub fn bump_and_tag(item: { readonly label: Object, mut score: number, .. }) -> string {
  item.score = item.score + 10;
  \`\${item.label.to_string()}=\${item.score.to[string]()}\`
}`;

export const TRAITS_SAMPLE_SPL = `struct Vec2 { x: number, y: number }

impl Add for Vec2 {
  fn add(self, other: Vec2) -> Vec2 {
    Vec2 { x: self.x + other.x, y: self.y + other.y }
  }
}

impl Eq for Vec2 {
  fn eq(self, other: Vec2) -> boolean {
    (self.x == other.x) and (self.y == other.y)  // != is derived automatically
  }
}

impl Ord for Vec2 {
  fn cmp(self, other: Vec2) -> Ordering {        // <, <=, >, >= derive from cmp
    if self.x < other.x { Ordering::Less }
    else if self.x > other.x { Ordering::Greater }
    else { Ordering::Equal }
  }
}`;

export const EFFECTS_SAMPLE_SPL = `pub async effect KeyValueStore {
  fn get(key: string) -> Option[string];
  fn put(key: string, val: string) -> Null;
}

// Effect-polymorphic HOF: emits sync \`apply_all\` + async \`apply_all$async\`
pub fn apply_all[A, B](items: Array[A], f: (A) -> B) -> Array[B] {
  map(items, f)
}

// Compiler infers \`KeyValueStore\` & lowers to JS async function automatically
pub fn get_or_init(k: string, def: string) -[KeyValueStore]-> string {
  match KeyValueStore.get(k) {
    Some(v) => v,
    None => {
      KeyValueStore.put(k, def);
      def
    },
  }
}

test "mocks KeyValueStore cleanly without touching disk or network" {
  let store = Map[string, string]();
  with_effects {
    KeyValueStore: {
      get: (k: string) => store.get(k),
      put: (k: string, v: string) => store.set(k, v),
    },
  } {
    assert_eq(get_or_init("mode", "fast"), "fast");
    assert_eq(get_or_init("mode", "slow"), "fast");
  }
}`;

export const REFLECTION_SAMPLE_SPL = `pub struct User { name: string, age: number }

pub fn reflection_demo() -> Result[Object, Error] {
  let empty_users: Array[User] = [];
  assert_eq(empty_users.meta().name, "Array[User]");
  assert_eq(42.meta().name, "number");

  // Type-checked dynamic constructor returns Result[Object, ConstructError]
  let info = meta[User]();
  info.construct(["Ada", 36])
}`;

export const JS_MAPPING_ROWS = [
  { ts: "number / string / boolean / bigint / symbol", spl: "Same SPL primitive", notes: "number is finite-checked; -0 normalized to 0." },
  { ts: "null / void", spl: "Null", notes: "JS undefined from void return normalizes to null." },
  { ts: "T | undefined / optional x?: T", spl: "Option[T]", notes: "None marshals to JS undefined; Some(v) marshals to v." },
  { ts: "T[] / Array<T> / [A, B]", spl: "Array[T] / (A, B)", notes: "Cycle-safe deep-cloned across the FFI boundary." },
  { ts: "interface Foo { a: number; b?: string }", spl: "pub struct Foo { a: number, b: Option[string] }", notes: "Auto-emitted as SPL struct with runtime validation." },
  { ts: "Promise<T> return", spl: "async extern fn -> T", notes: "Infers ffi_async; auto-awaited; returns Result[T, FfiError]." },
  { ts: "class DbPool / Date / Stream", spl: "JsRef[JsValue]", notes: "Zero-copy opaque handle for stateful JS instances." },
  { ts: "any / unknown / untyped .js / keyof / infer", spl: "JsValue", notes: "Sound fallback (never emits an unchecked cast)." },
];

export const PACKAGE_TOML_SAMPLE = `[package]
name = "order_service"
version = "0.1.0"
kind = "app"               # "app" (runnable) | "lib" (library)
entry = "src/main.spl"

[test]
timeout_ms = 5000          # per-test timeout enforced by spl check / spl test

[dependencies]
pricing   = { path = "../pricing_lib" }
http_kit  = { github = "acme/spl-http-kit", ref = "v1.2.0" }
vendor    = { zip = "https://example.com/lib-1.0.zip", sha256 = "e3b0c44..." }
js_helper = { path = "./deps/js_helper" }   # auto-detected JS/TS dependency`;

export const LOCKFILE_SAMPLE = `lockfile_version = 1

[[package]]
name = "http_kit"
lang = "spl"
source = "github:acme/spl-http-kit"
ref = "v1.2.0"
commit_sha = "8f4a9c2e1b..."
source_sha256 = "d7a8fbb307..."
effects = ["net"]
effects_sha256 = "3a1f09b2..."`;

export const CLI_COMMANDS = [
  { cmd: "spl init [dir] [--app | --lib] [--name <pkg>]", desc: "Scaffold spl.toml, src/main.spl (app) or src/lib.spl (lib), starter test, and .gitignore." },
  { cmd: "spl install [dir] [--frozen]", desc: "Resolve folder/GitHub/zip deps with security guards, infer effects, and write/verify spl.lock." },
  { cmd: "spl update [dir]", desc: "Re-resolve dependencies, refresh spl.lock, and print any effect diff." },
  { cmd: "spl check [path] [--all-tests] [--no-tests] [--timeout <ms>]", desc: "Primary gate: links package + JS/TS bindings, typechecks all modules (including contract purity), and runs all root tests offline with timeouts." },
  { cmd: "spl verify [path] [--mode <deductive|bounded>] [--bound <k>] [--solver <z3|cvc5|builtin>] [--strict] [--emit-smt <dir>] [--emit-test]", desc: "Formally verify contracts, explicit heap framing, loops, quantifiers, trait LSP, and trap-freedom via SMT-LIB2 with concrete counterexample reporting." },
  { cmd: "spl test [path] [--filter <pat>] [--all] [--timeout <ms>]", desc: "Run SPL test blocks under createDeniedTestFx() requiring explicit with_effects mocks." },
  { cmd: "spl build [path] [--out <dir>]", desc: "Compile SPL file or linked package to standalone ESM .js, TypeScript .d.ts, and .effects.json." },
  { cmd: "spl run [path] [--fn <name>] [--args <json>]", desc: "Execute a runnable app's main() (rejects bare lib packages). Exits non-zero on Result::Err or SplTrap." },
  { cmd: "spl audit [path] [--diff] [--json] [--deny <eff>]", desc: "Print transitive package -> module -> function effect tree, diff against spl.lock, or fail CI via --deny." },
  { cmd: "spl context [path] [--deps-only] [--json] [--max-bytes <n>]", desc: "Emit live LLM authoring context: EBNF grammar, typing invariants, stdlib, and resolved SPL + JS/TS dep APIs." },
  { cmd: "spl inspect [path] [--json]", desc: "Print inferred function signatures, nominal types, effects, and module list." },
];

export const EXAMPLES_LIST = [
  { file: "01_basics_and_primitives.spl", desc: "Primitives, finite checked math, block expressions, while & loop" },
  { file: "02_flat_operators_and_logic.spl", desc: "Pony/Pyret flat operators, bitwise ops, short-circuit and/or narrowing" },
  { file: "03_algebraic_subtyping_and_rows.spl", desc: "Object/Never, Numeric interface, nominal structs, readonly/mut row polymorphism" },
  { file: "04_adts_and_pattern_matching.spl", desc: "Unit/tuple/struct ADTs, recursive Expr evaluator, tuples, exhaustive match & guards" },
  { file: "05_traits_and_operator_overloading.spl", desc: "Inherent & trait impls, Add/Sub/Neg/Eq/Ord, derived != & comparisons, Trait::method" },
  { file: "06_conversions_and_error_handling.spl", desc: "To/TryTo conversions, Option/Result, ? propagation, safe indexing & nested-null arrays" },
  { file: "07_ufcs_pipes_and_hofs.spl", desc: "UFCS, (obj.field)() closures, |> pipes, generic HOFs, Map/Set, strict JSON" },
  { file: "08_effects_async_and_mocking.spl", desc: "Inferred fs/clock effects, custom effect/async effect, effect caps, dual $async HOFs, with_effects" },
  { file: "09_runtime_reflection.spl", desc: "Zero-wrapper meta(), meta[T](), empty Array[Profile] metadata, checked construct()" },
  { file: "10_js_ts_ffi_interop.spl", desc: "FromJs/ToJs, extern fn / async extern fn, JsRef[T], exported pub fn wrappers" },
  { file: "11_mini_app_order_pipeline.spl", desc: "End-to-end mini-app combining ADTs, traits, rows, UFCS, pipes, ?, async effects & JSON" },
  { file: "12_verified_ledger_app.spl", desc: "Formally verified ledger app (40/40 VCs PROVED): readonly struct, ReadonlyArray, invariants, modifies, !ref_eq, loops & quantifiers" },
  { file: "13_unverified_buggy_ledger.spl", desc: "Buggy ledger app (caught by `spl verify`): self-transfer aliasing, div-by-zero, modifies frame violation & IEEE-754 0.1 + 0.2 != 0.3" },
  { file: "wasm-game/", desc: "Multi-module SPL Paddle Bounce arcade compiled via JS -> dist/game.wasm (667 bytes) + playable HTML5 Canvas" },
];

export const VERIFICATION_SAMPLE_SPL = `module verified_ledger;

pub readonly struct Receipt {
  amount: bigint,
  fee: bigint,
  invariant (self.amount > 0n) and (self.fee >= 0n),
}

pub struct Account {
  balance: bigint,
  invariant self.balance >= 0n,   // encapsulated: read-only outside \`impl Account\`
}

impl Account {
  pub fn debit(self, amt: bigint) -> Null
    requires (amt > 0n) and (self.balance >= amt)
    modifies self
    ensures self.balance == (old(self.balance) - amt)
  {
    self.balance = self.balance - amt;
    null
  }

  pub fn credit(self, amt: bigint) -> Null
    requires amt > 0n
    modifies self
    ensures self.balance == (old(self.balance) + amt)
  {
    self.balance = self.balance + amt;
    null
  }
}

// Explicit heap framing catches self-transfer aliasing unless \`!ref_eq(from, to)\` is required
pub fn transfer(from: Account, to: Account, amt: bigint) -> Receipt
  requires (amt > 0n) and (from.balance >= amt) and (!ref_eq(from, to))
  modifies from, to
  ensures (from.balance + to.balance) == (old(from.balance) + old(to.balance))
{
  from.debit(amt);
  to.credit(amt);
  let r = Receipt { amount: amt, fee: 0n };
  Receipt { ..r, fee: 2n }        // copy-update syntax reusing \`..\`
}`;

export const VERIFICATION_CLI_SAMPLE = `# Deductive verification (40/40 VCs proved, exit 0)
node dist/src/cli.js verify examples/12_verified_ledger_app.spl

# Catch aliasing, div-by-zero, frame & IEEE-754 QF_FP bugs with concrete counterexamples (exit 1)
node dist/src/cli.js verify examples/13_unverified_buggy_ledger.spl --emit-test

# Bounded symbolic mode (zero loop invariants needed; explicit UNWIND_EXCEEDED warning)
node dist/src/cli.js verify examples/12_verified_ledger_app.spl --mode bounded --bound 8

# Emit standalone SMT-LIB2 scripts for z3 / cvc5 offline inspection
node dist/src/cli.js verify examples/12_verified_ledger_app.spl --emit-smt ./smt-out`;

export const VERIFICATION_ROWS = [
  { feature: "Contextual Contracts", detail: "`requires`, `ensures` (`result` or `(r) => ...`), `modifies`, `invariant` (struct & loop), `decreases`, `old(expr)`, `assert`, `assume`, bounded `forall`/`exists` — zero breaking changes." },
  { feature: "Deep Value Immutability", detail: "`readonly struct` enforces deep immutability across all fields & generic args; covariant `ReadonlyArray[T]` provides `.freeze()` / `.to_array()` with zero aliasing or `modifies` overhead." },
  { feature: "Explicit Heap & Framing", detail: "Burstall-Bornat per-field heap maps (`H_f`, `H_arr_len`, `H_arr_data`, `alloc`) verify `modifies` frames, prove untouched callers via frame axioms, catch `ref_eq` aliasing, and enforce visible-state re-entrancy." },
  { feature: "Two-Tier Sound Numerics", detail: "`bigint` maps to exact SMT `Int`; `number` uses a Safe-Int fast path (`[-2^53+1, 2^53-1]` with overflow VCs) and automatically falls back to bit-precise IEEE-754 `QF_FP` (`0.1 + 0.2 != 0.3`, `NonFiniteNumber`)." },
  { feature: "Dual Modes & Solver Driver", detail: "Deductive WP proofs (default) + bounded symbolic execution (`--mode bounded --bound k` with `UNWIND_EXCEEDED`). Uses external `z3`/`cvc5` over SMT-LIB2 or zero-dep `--solver builtin`." },
  { feature: "Boundaries & Trait LSP", detail: "Trait `impl`s prove Liskov precondition weakening & postcondition strengthening. Runtime checks enforce `pub fn` `requires`, struct `invariant`s (`FromJs`/`construct`), and `extern fn`/`effect` `ensures` on JS & WasmGC." },
];

export const WASM_BUILD_CLI = `# Inspect live JS/TS dependency bindings via the LLM skill workflow
node dist/src/cli.js context examples/wasm-game --deps-only

# Typecheck all 5 modules + run all 4 SPL unit tests
node dist/src/cli.js check examples/wasm-game --all-tests

# Audit effects (kernel & engine are [pure]; wasm_bridge is [ffi_async])
node dist/src/cli.js audit examples/wasm-game

# Compile SPL -> dist/kernel.js -> dist/game.wasm (validated WebAssembly 1.0) + dist/game.wasm.js
node examples/wasm-game/scripts/build_wasm.mjs`;
