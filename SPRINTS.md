# SPL v6 Implementation Sprints

Concentric evolutionary implementation plan derived from [SPEC.md](SPEC.md).

## Sprint 1: Core Runtime, Lexer, AST & Parser (MVP Core)
- [x] Replace legacy SPL v5 `src/` and `test/` modules and update `package.json` for SPL v6
- [x] Implement SPL v6 safe core runtime (`src/runtime.ts`): `SplTrap`, `SplFfiError`, finite `number` arithmetic + `checked_*`, `Option`/`Result`/`Ordering`, `[SPL_META]` zero-wrapper reflection & type-checked `construct`, safe `Array`/`Map`/`Set`/`String`/`Json` shims, cycle-safe `FromJs`/`ToJs`, `JsRef`, FFI export wrappers, scoped effect context (`__fx`, `with_effects`, denied test default)
- [x] Implement SPL v6 AST (`src/ast.ts`) and Lexer (`src/lexer.ts`)
- [x] Implement SPL v6 Recursive-Descent Parser (`src/parser.ts`) including Pony/Pyret flat operators, block expressions, structs, enums, traits, impls, effects, `match`, UFCS, `with_effects`, `test`, `extern`
- [x] Add Sprint 1 unit tests (`test/parser.test.ts`, `test/runtime.test.ts`) and verify `npm test` passes

## Sprint 2: Algebraic Subtyping & Static Checker
- [x] Implement Algebraic Subtyping lattice & biunification solver (`src/types.ts`): `Object` top, `Never` bottom, built-in interface hierarchy, invariant `Array[T]`, `in`/`out` mutable field polarity, closed object shapes, covariant tuples/ADT payloads, unions/intersections, isorecursive nominal types, effect sets
- [x] Implement Static Checker (`src/checker.ts`): Value Restriction, trait coherence & orphan rules, sealed builtin impls, `From`/`To`/`TryFrom`/`TryTo` blankets, binary-trait union rejection, derived `!=` & `Ord`
- [x] Implement UFCS lookup priority & ambiguity errors, exhaustive pattern matching (guard exclusion, unreachable arms, flow-sensitive narrowing)
- [x] Implement whole-body effect inference, effect polymorphism, sync/async effect classification, `pub fn` effect cap verification, and `test`/`with_effects` checking
- [x] Add Sprint 2 checker & soundness rejection tests (`test/checker.test.ts`) and verify `npm test` passes

## Sprint 3: TS/JS Compiler Backend, `.d.ts` Emission & CLI
- [x] Implement SPL v6 -> JS/TS + `.d.ts` + effect manifest compiler (`src/codegen.ts`)
- [x] Implement uniform runtime dispatch (trait dictionaries, reified `TypeDescriptor` params, implicit `__fx` threading)
- [x] Implement automatic `async` lowering + dual sync/`$async` companion emission for effect-polymorphic HOFs
- [x] Implement compiler-generated FFI validation wrappers on exported `pub fn`, `match` lowering, `?` propagation, UFCS, `with_effects`, and `test` blocks
- [x] Implement public compiler API (`src/index.ts`) and CLI (`src/cli.ts`: `check`, `build`, `run`, `test`, `inspect`)
- [x] Add Sprint 3 end-to-end compilation & execution tests (`test/codegen_e2e.test.ts`) and verify `npm test` passes

## Sprint 4: Stress Testing & Final Verification
- [x] Add comprehensive stress-test suite (`test/stress_soundness.test.ts`) verifying all 18 soundness invariants & corner cases in SPEC §9
- [x] Run full `npm run typecheck`, `npm test`, and CLI smoke tests (`check`, `build`, `run`, `test`, `inspect`)
- [x] Verify all checkboxes in `SPRINTS.md` are complete and report results

---

# SPL v6 Runtime, Toolchain & Skill Sprints ([RUNTIME.md](RUNTIME.md))

## Sprint 5: Manifest (`spl.toml`), Secure ZIP, Resolver & Lockfile (`spl.lock`)
- [x] Implement zero-dependency TOML parser & serializer (`src/toml.ts`)
- [x] Implement pure-Node secure ZIP reader/writer (`src/zip.ts`) with zip-slip, symlink, and zip-bomb (size/count/ratio) guards
- [x] Implement package manifest/lockfile & resolver (`src/package.ts`): `spl.toml` (`app`/`lib`), folders, GitHub repos, local/HTTPS `.zip` archives, global content-addressed cache (`$SPL_CACHE_DIR`), single-version conflict checks (`E_DEP_CONFLICT`), `source_sha256`, `--frozen`, and `spl init` scaffolding
- [x] Add Sprint 5 unit tests (`test/package_zip.test.ts`) and verify `npm test` passes

## Sprint 6: Sound JS/TS Auto-Binder & Multi-File Module Linker
- [x] Implement sound JS/TS dependency binder (`src/js_binder.ts`) mapping `.d.ts`/`.ts`/`.js` exports per RUNTIME §5.1 (`void -> Null`, `T | undefined -> Option[T]`, `Promise<T> -> async extern`, classes `-> JsRef`, untyped/complex `-> JsValue`)
- [x] Update `src/runtime.ts` FFI boundary to support `Option[T]` ↔ JS `undefined` marshaling cleanly
- [x] Implement multi-file package linker (`src/linker.ts`): `import self::...` & `import dep::...`, strict acyclic module DAG (`E_IMPORT_CYCLE`), `pub` visibility enforcement (`E_PRIVATE_SYMBOL`), and runtime JS dependency binding
- [x] Add Sprint 6 tests (`test/linker_js_interop.test.ts`) and verify `npm test` passes

## Sprint 7: Informational Effect Auditor, LLM Context, Agent Skill & Full CLI
- [x] Implement informational effect auditor (`src/audit.ts`): transitive effect tree, lockfile `--diff`, `--json`, and CI `--deny <effect>` flag
- [x] Implement live LLM context generator (`src/context.ts`) and repository Agent Skill (`skills/spl-lang/SKILL.md`)
- [x] Upgrade CLI (`src/cli.ts`) and public API (`src/index.ts`) with full package support for `init`, `install`, `update`, `check` (typecheck + root tests with per-test timeout, `--all-tests`, `--no-tests`), `test`, `build`, `run` (`app` vs `lib`, exit codes), `audit`, `context`, and `inspect`
- [x] Verify Sprint 7 builds cleanly and existing tests remain green

## Sprint 8: Stress-Testing All RUNTIME.md Invariants & Corner Cases
- [x] Add comprehensive stress-test suite (`test/runtime_toolchain.test.ts`) covering every row of RUNTIME.md §8 (zip-slip, zip-bomb, symlinks, HTTP rejection, diamond conflicts, circular imports, private visibility, hanging test timeout in `spl check`, `spl audit --diff` & `--deny`, `lib` vs `app` `spl run`, JS/TS live calls, `spl context` & `skills/spl-lang/SKILL.md`)
- [x] Run full `npm run typecheck`, `npm test`, and end-to-end CLI workflow checks
- [x] Check off all checkboxes in `SPRINTS.md` and report results

---

# SPL v6 Native WasmGC Backend Sprints ([WASM_SPEC.md](WASM_SPEC.md))

## Sprint 9: WasmGC Binary Encoder, Core Type Hierarchy & Numeric/Scalar MVP
- [x] Implement zero-dependency WasmGC binary encoder (`src/wasm_emit.ts`): LEB128/SLEB128, `rec`/`sub`/`struct`/`array`/`func` type sections, imports, globals, exports, element/code sections, `wasm:js-string` builtins, `return_call`/`call_ref`
- [x] Implement host WasmGC runtime bridge (`src/wasm_runtime.ts`): `SplTrap` trap import, value marshaling (`jsToWasm`/`wasmToJs` with cycle-safe `FromJs`/`ToJs`), string/bigint/Map/Set/JSON/effect/Promise helpers
- [x] Implement initial Typed WasmIR & compiler (`src/wasm_ir.ts`, `src/wasm_codegen.ts`) for Sprint 9 MVP: unboxed `f64`/`i32` scalars, finite-number & `-0` guards, `if/else`, `while`/`loop`, local bindings, direct & recursive functions, raw + validated exports
- [x] Add Sprint 9 unit tests (`test/wasm_gc_core.test.ts`) validating `.wasm` binaries and verifying numeric parity & traps

## Sprint 10: Composites, Row Polymorphism, ADTs, Pattern Matching & Closures
- [x] Implement WasmGC nominal `struct` subtypes (`$Struct_<Name> <: $SplStructBase`), structural records (`$SplRecord`), tuples (`$SplTuple`), and dynamic `Array[T]` (`$SplArray`) with safe `Option[T]` indexing and `.set()`
- [x] Implement compile-time field-ID tables and `$spl_get_field`/`$spl_set_field` dispatchers for row polymorphism and closed-shape enforcement
- [x] Implement nominal `enum` ADTs (`$SplEnum`), exhaustive `match` decision trees (literals, types, variants, tuples, records, or-patterns, guards), and `?` early propagation
- [x] Implement closure conversion (capture analysis, mutable `$Cell` heap boxing, lifted `$ClosureFn`, `call_ref`) and `for` loops
- [x] Add Sprint 10 tests covering structs, rows, ADTs, pattern matching, arrays, and closures

## Sprint 11: Traits, Uniform Dispatch, Strings/Collections, Reflection & FFI
- [x] Implement operator traits (`Add`, `Sub`, `Mul`, `Div`, `Rem`, `Pow`, `Neg`, `Eq`, derived `!=`, `Ord`, derived `< <= > >=`), custom traits, `From`/`To`/`TryFrom`/`TryTo`, and uniform runtime dispatch on `Object`/unions
- [x] Implement `string` (`wasm:js-string` + template strings + string methods), `bigint`, `symbol`, `Map[K, V]`, `Set[T]`, and `json_parse`/`json_stringify`
- [x] Implement runtime reflection (`meta()`, `meta[T]()`, `type_name()`, `construct()`) via shared `desc_id` metadata tables
- [x] Implement `extern fn`, `JsRef[T]`, `FromJs`/`ToJs`, and `pub fn` boundary validation wrappers in `<stem>.wasm.mjs`
- [x] Add Sprint 11 tests verifying traits, reflection, collections, and FFI soundness

## Sprint 12: Scoped Effects, Zero-Flag CPS Async Lowering & Multi-Module CLI Integration
- [x] Implement scoped effect context (`__fx`) threading, core effects (`fs`, `net`, `proc`, `env`, `clock`, `rand`, `io`), custom `effect`/`async effect`, and `with_effects`
- [x] Implement zero-flag CPS async lowering (`isAsync` functions, continuation closures, `host.promise_then`, async `if/match/while/loop/for/with_effects`, dual sync/async `map`/`filter`)
- [x] Implement whole-program package linking for `--target wasm-gc` and wire `--target wasm-gc` into `src/index.ts` and `src/cli.ts` (`spl build`, `spl run`, `spl test`)
- [x] Add Sprint 12 tests covering async effects, test sandboxing, multi-module packages, and CLI `--target wasm-gc`

## Sprint 13: Full Suite Parity & Stress Testing (W1–W12)
- [x] Add comprehensive WasmGC stress-test suite (`test/wasm_gc_stress.test.ts`) covering all 12 rows of `WASM_SPEC.md §7` including all 11 examples (`examples/01..11`) and `examples/lunar` compiled natively via `--target wasm-gc`
- [x] Run full `npm run typecheck`, `npm test`, and CLI verification
- [x] Check off all checkboxes in `SPRINTS.md` and report results


---

# SPL v6 Formal Verification & Value-Immutability Sprints ([VERIFICATION_SPEC.md](VERIFICATION_SPEC.md))

## Sprint 14 (Verification Sprint 1): `readonly struct`, `ReadonlyArray[T]`, Copy-Update & Contract AST / Runtime
- [x] Extend `src/ast.ts`, `src/lexer.ts`, `src/parser.ts` with zero-breaking contextual contracts (`requires`, `ensures`, `modifies`, `invariant`, `decreases`, `forall`/`exists`), `readonly struct`, `ReadonlyArray[T]`, and `Struct { ..base, f: v }` copy-update
- [x] Extend `src/types.ts` and `src/checker.ts` with `ReadonlyArray[T]` (covariant), `readonly struct` deep `Immutable(T)` checking & covariance, mutable struct `invariant` field encapsulation & `{ mut ... }` row restriction, contract type/purity/shadowing/`old()` checks, and `assume(cond)`
- [x] Add `SplTrap::ContractViolation`, `ReadonlyArray[T]` + `.freeze()`/`.to_array()`, `readonly struct` freezing, `Struct { ..base }` lowering, bounded `forall`/`exists` runtime lowering, and boundary `requires`/invariant/`assert`/`assume` checks to both ESM JS (`src/runtime.ts`, `src/codegen.ts`) and WasmGC (`src/wasm_runtime.ts`, `src/wasm_ir.ts`, `src/wasm_codegen.ts`)
- [x] Add Sprint 14 unit tests (`test/verification_contracts.test.ts`) covering grammar backward-compatibility, deep immutability, invariant encapsulation, and runtime boundary enforcement on both JS & WasmGC

## Sprint 15 (Verification Sprint 2): Pure Functional VC Engine, SMT-LIB2 Driver & `spl verify`
- [x] Implement external SMT-LIB2 solver driver (`src/smt_solver.ts`): auto-detect `z3`/`cvc5`/`SPL_SMT_SOLVER`, pluggable backend interface, deterministic timeout/rlimit, `--emit-smt`, model parsing, and 4-valued VC status (`PROVED`, `PROVED_WITH_ASSUMPTIONS`, `FAILED`, `UNKNOWN`)
- [x] Implement Verification IR (`src/verify_ir.ts`) and SMT-LIB2 encoder (`src/smt_emit.ts`) for pure functions (`bigint`, `boolean`, `string`, tuples, `enum` ADTs, `readonly struct`, `ReadonlyArray[T]`, `if`, `match`, `assert`, `assume`, `requires`, `ensures`, div/rem-by-0 & `panic` trap VCs)
- [x] Implement deductive Weakest Precondition (WP) verifier (`src/verifier.ts`), concrete SPL counterexample reconstruction, public API (`verify` in `src/index.ts`), and `spl verify` CLI command in `src/cli.ts`
- [x] Add Sprint 15 tests (`test/verification_smt.test.ts`) verifying SMT-LIB2 emission, deductive WP proofs, counterexample reconstruction, and CLI `spl verify`

## Sprint 16 (Verification Sprint 3): Bounded Symbolic Mode & Safe-Int / `QF_FP` Numerics
- [x] Implement bounded symbolic execution mode (`--mode bounded --bound k`) with loop/recursion unrolling, explicit `UNWIND_EXCEEDED` reporting, trap-freedom hunting (`--check-traps`), and `--emit-test` counterexample test snippet generation
- [x] Implement two-tier sound numeric encoding: Safe-Int Fast Path (`[-2^53+1, 2^53-1]` with mandatory bounds VCs) + bit-precise IEEE-754 `QF_FP` fallback (`Float64`, `RNE`, `fp.isFinite`, divisor `!= 0`, `-0.0` normalization, `.checked_*`)
- [x] Add Sprint 16 tests covering bounded mode, `UNWIND_EXCEEDED`, safe-int overflow detection, and `QF_FP` rounding/finiteness VCs

## Sprint 17 (Verification Sprint 4): Explicit Heap, `modifies`, Loops, `decreases` & Quantifiers
- [x] Implement Burstall-Bornat explicit heap encoding (`H_f`, `H_arr_len`, `H_arr_data`, `alloc`, `ref_eq`), `old(...)`, `modifies` frame checking, call-site frame axioms, and visible-state mutable struct invariant checks (construction, outgoing calls, method exit)
- [x] Implement deductive loop verification (`while`/`loop`/`for` `invariant` & `decreases`), termination checking (mandatory for recursive spec functions), and bounded `forall`/`exists` SMT encoding
- [x] Add Sprint 17 tests covering aliasing counterexamples (`transfer(a, a)`), `modifies` framing, loop invariants, termination/spec-recursion soundness, and quantifiers

## Sprint 18 (Verification Sprint 5): Trait/Effect/Extern Contracts, Audit & Full V1–V18 Stress Suite
- [x] Implement trait behavioral subtyping (LSP) verification on `impl Trait`, `extern fn` / `effect` `ensures` axioms + runtime wrapper enforcement (ESM JS & WasmGC), and `spl audit` assumption reporting (`PROVED_WITH_ASSUMPTIONS`)
- [x] Update `SPEC.md` cross-reference, `grammar/spl_v6.ebnf`, and `BUILTINS.md` for verification & immutability extensions
- [x] Add comprehensive stress-test suite (`test/verification_stress.test.ts`) verifying all 18 rows of `VERIFICATION_SPEC.md §11` (V1–V18) on both JS & WasmGC + real Z3 (when installed) and deterministic SMT harness
- [x] Run full `npm run typecheck`, `npm test`, and CLI smoke tests; check off all checkboxes in `SPRINTS.md` and report results
