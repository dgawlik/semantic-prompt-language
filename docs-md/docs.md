# SPL v6 Technical Documentation

Authoritative reference synchronized with [SPEC.md](../SPEC.md), [RUNTIME.md](../RUNTIME.md), and [grammar/spl_v6.ebnf](../grammar/spl_v6.ebnf).

## 00. Architecture & Source Map
- `src/ast.ts`, `src/lexer.ts`, `src/parser.ts` — AST, lexer, and recursive-descent parser with Pony/Pyret flat binary operators (`E_FLAT_OP`).
- `src/types.ts`, `src/checker.ts` — Algebraic Subtyping biunification solver, invariance/polarity, Value Restriction, trait coherence, UFCS, exhaustive `match`, and transitive effect inference.
- `src/codegen.ts`, `src/runtime.ts` — ESM JS + `.d.ts` + `.effects.json` backend, auto-async & dual `$async` HOF lowering, finite `number` ops, `Option`/`Result`/`Ordering`, `[SPL_META]` reflection, cycle-safe `FromJs`/`ToJs`, and scoped `__fx` contexts.
- `src/toml.ts`, `src/zip.ts`, `src/package.ts` — Zero-dependency TOML, hardened ZIP extractor (zip-slip, symlink, zip-bomb guards), folder/GitHub/zip resolver, single-version diamond checks (`E_DEP_CONFLICT`), and `spl.lock`.
- `src/js_binder.ts`, `src/linker.ts` — Sound `.d.ts`/`.ts`/`.js` → SPL FFI auto-binder and acyclic module DAG linker (`E_IMPORT_CYCLE`, `E_PRIVATE_SYMBOL`).
- `src/audit.ts`, `src/context.ts`, `src/cli.ts` — Informational effect auditor (`spl audit --diff --deny`), LLM context generator (`spl context`), and the 10-command CLI.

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

## 03. CLI Reference
- `spl init [dir] [--app | --lib] [--name <pkg>]`
- `spl install [dir] [--frozen]` / `spl update [dir]`
- `spl check [path] [--all-tests] [--no-tests] [--timeout <ms>]`
- `spl test [path] [--filter <pat>] [--all] [--timeout <ms>]`
- `spl build [path] [--out <dir>]`
- `spl run [path] [--fn <name>] [--args <json>]`
- `spl audit [path] [--diff] [--json] [--deny <eff>]`
- `spl context [path] [--deps-only] [--json] [--max-bytes <n>]`
- `spl inspect [path] [--json]`

## 04. LLM Skill & Examples
- Skill: [skills/spl-lang/SKILL.md](../skills/spl-lang/SKILL.md)
- Examples: [examples/01..11](../examples/README.md) and [examples/wasm-game](../examples/wasm-game/README.md) (SPL → JS → `dist/game.wasm` + `index.html`).
