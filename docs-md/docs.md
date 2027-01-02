# SPL v6 Technical Documentation

Authoritative reference synchronized with [SPEC.md](../SPEC.md), [VERIFICATION_SPEC.md](../VERIFICATION_SPEC.md), [WASM_SPEC.md](../WASM_SPEC.md), [RUNTIME.md](../RUNTIME.md), and [grammar/spl_v6.ebnf](../grammar/spl_v6.ebnf).

## 00. Architecture & Source Map
- `src/ast.ts`, `src/lexer.ts`, `src/parser.ts` — AST, lexer, and recursive-descent parser with Pony/Pyret flat binary operators (`E_FLAT_OP`) and zero-breaking contextual verification contracts.
- `src/types.ts`, `src/checker.ts` — Algebraic Subtyping biunification solver, invariance/polarity, Value Restriction, deep immutability (`readonly struct`, covariant `ReadonlyArray[T]`), mutable struct invariant encapsulation, contract purity checks, trait coherence, UFCS, exhaustive `match`, and transitive effect inference.
- `src/smt_solver.ts`, `src/smt_emit.ts`, `src/verify_ir.ts`, `src/verifier.ts` — External SMT-LIB2 driver (`z3`/`cvc5` + zero-dependency sound `builtin` fallback), deductive WP & bounded symbolic VC engine, Burstall-Bornat explicit heap framing (`modifies`, `old()`, `ref_eq`), two-tier sound numerics (Safe-Int + `QF_FP`), loop `invariant`/`decreases`, quantifiers, trait LSP checks, and counterexample reconstruction.
- `src/codegen.ts`, `src/runtime.ts`, `src/wasm_emit.ts`, `src/wasm_ir.ts`, `src/wasm_codegen.ts`, `src/wasm_runtime.ts` — Dual ESM JS and native WasmGC backends with `.d.ts` + `.effects.json` manifests, auto-async & zero-flag CPS lowering, finite `number` ops, `Option`/`Result`/`Ordering`, `[SPL_META]` reflection, cycle-safe `FromJs`/`ToJs`, runtime contract boundary enforcement, and scoped `__fx` contexts.
- `src/toml.ts`, `src/zip.ts`, `src/package.ts` — Zero-dependency TOML, hardened ZIP extractor (zip-slip, symlink, zip-bomb guards), folder/GitHub/zip resolver, single-version diamond checks (`E_DEP_CONFLICT`), and `spl.lock`.
- `src/js_binder.ts`, `src/linker.ts` — Sound `.d.ts`/`.ts`/`.js` → SPL FFI auto-binder and acyclic module DAG linker (`E_IMPORT_CYCLE`, `E_PRIVATE_SYMBOL`).
- `src/audit.ts`, `src/context.ts`, `src/cli.ts` — Informational effect & assumption auditor (`spl audit --diff --deny`), live LLM context generator (`spl context`), and the 11-command CLI (including `spl verify`).

## 01. Type System & Soundness Invariants
- **Primitives** (immutable): `number` (strictly finite float64, `-0` → `0`), `string`, `boolean`, `bigint`, `symbol`, `Null` (unit type; no `undefined`).
- **Lattice**: `Object` (⊤), `Never` (⊥), `A | B`, `A & B`, built-in interfaces (`Primitive`, `Numeric`, `Callable`, `Composite`).
- **Variance**: `Array[T]` is strictly invariant; mutable fields are read-covariant (`readonly`) and write-invariant (`mut`); tuples and ADT payloads are immutable and covariant; functions are contravariant in params and covariant in return & effects.
- **Value Restriction**: Mutable allocations (`let xs = []`) cannot generalize polymorphically.
- **Binary Trait Rule**: Un-narrowed unions (`number | string`) cannot use `+`, `==`, `<`; narrow with `match` first.

## 02. Effects, Auto-Async & Testing
- **Sync effects**: `env`, `clock`, `rand`, `io`, `ffi`, custom `effect`.
- **Async effects**: `fs`, `net`, `proc`, `ffi_async`, custom `async effect`.
- **Test Sandbox**: Unmocked effects inside `test` blocks are rejected statically and denied at runtime (`createDeniedTestFx`); use `with_effects { ... } { ... }` for scoped mocks.
- **Audit**: `spl audit` prints the full package → module → function effect tree, `--diff` compares against `spl.lock`, and `--deny <eff>` fails CI if denied effects appear.

## 03. Formal Verification & Value Immutability (`VERIFICATION_SPEC.md`)
- **Zero-Breaking Contracts**: Contextual clauses `requires`, `ensures` (default `result` or explicit `(r) => ...`), `modifies`, `invariant` (struct & loop), `decreases`, `old(expr)`, and bounded quantifiers `forall`/`exists` over `Range`, `Array[T]`, and `ReadonlyArray[T]`.
- **Deep Value Immutability**: `readonly struct` (every field deeply immutable; `Struct { ..base, f: v }` copy-update; zero aliasing, zero `modifies`) and covariant `ReadonlyArray[T]` (`.freeze()` shallow copy, `.to_array()`).
- **Explicit Heap & Encapsulated Invariants**: Mutable `struct` fields referenced in `invariant` are read-only outside `impl Self` and rejected from `{ mut f: T, .. }` rows. Burstall-Bornat per-field heap maps catch aliasing bugs (`!ref_eq(a, b)`), check `modifies` frames, enforce visible-state re-entrancy, and emit call-site frame axioms.
- **Two-Tier Sound Numerics**: `bigint` → exact SMT `Int`; `number` → sound Safe-Int fast path ($[-2^{53}+1, 2^{53}-1]$ with mandatory overflow VCs) + bit-precise IEEE-754 `QF_FP` fallback (catches `0.1 + 0.2 != 0.3` and `NonFiniteNumber` overflow).
- **Dual Modes & Boundaries**: `spl verify` supports deductive proofs (default) and bounded symbolic execution (`--mode bounded --bound <k>` with explicit `UNWIND_EXCEEDED` and `--emit-test`), external `z3`/`cvc5` or built-in `--solver builtin`, trait LSP checks, `assume(...)` auditing (`spl audit`), and runtime boundary enforcement on `pub fn`, `extern fn`, `effect`, `FromJs`, and `meta[T]().construct()` across JS and WasmGC.

## 04. CLI Reference
- `spl init [dir] [--app | --lib] [--name <pkg>]`
- `spl install [dir] [--frozen]` / `spl update [dir]`
- `spl check [path] [--all-tests] [--no-tests] [--timeout <ms>] [--target <js|wasm-gc>]`
- `spl verify [path] [--mode <deductive|bounded>] [--bound <k>] [--fn <name>] [--solver <z3|cvc5|builtin|path>] [--strict] [--emit-smt <dir>] [--emit-test] [--json]`
- `spl test [path] [--filter <pat>] [--all] [--timeout <ms>] [--target <js|wasm-gc>]`
- `spl build [path] [--out <dir>] [--target <js|wasm-gc>]`
- `spl run [path] [--fn <name>] [--args <json>] [--target <js|wasm-gc>]`
- `spl audit [path] [--diff] [--json] [--deny <eff>]`
- `spl context [path] [--deps-only] [--json] [--max-bytes <n>]`
- `spl inspect [path] [--json]`

## 05. LLM Skill & Examples
- Skill: [skills/spl-lang/SKILL.md](../skills/spl-lang/SKILL.md)
- Examples: [examples/01..13](../examples/README.md) (including [12_verified_ledger_app.spl](../examples/12_verified_ledger_app.spl) and [13_unverified_buggy_ledger.spl](../examples/13_unverified_buggy_ledger.spl)), [examples/wasm-game](../examples/wasm-game/README.md), and [examples/lunar](../examples/lunar/README.md).
