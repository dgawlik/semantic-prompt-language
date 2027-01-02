# SPL v6 — Sound Algebraic-Subtyping Language for TS/JS & WebAssembly

SPL v6 is a **100% sound**, minimal, LLM-friendly programming language compiling to idiomatic **ESM JavaScript, TypeScript `.d.ts`, and WebAssembly** with zero runtime npm dependencies.

## Highlights

- **Algebraic Subtyping Lattice** (`SPEC.md`): Global principal type inference via Simple-sub/MLsub biunification over `Object` (⊤), `Never` (⊥), built-in interfaces (`Primitive`, `Numeric`, `Callable`, `Composite`), nominal `struct`s, structural/row-polymorphic records (covariant `readonly` reads, invariant `mut` writes), invariant `Array[T]`, HM Value Restriction, and nominally tagged ADTs (`enum`).
- **Pony/Pyret Flat Binary Operators**: Mixing distinct binary operators (`1 + 2 * 3`) or chaining comparisons (`a < b < c`) without parentheses is a compile-time error (`E_FLAT_OP`).
- **100% Safe Core Runtime**: Strictly finite `number` (`NaN`/`±Infinity` forbidden, `-0` normalized to `0`, div-by-zero traps, `checked_*` helpers), no `undefined`, safe `arr[i] -> Option[T]`, zero-wrapper `[SPL_META]` reflection with type-checked `ctor.construct(args) -> Result`, and cycle-safe deep-cloning `FromJs`/`ToJs` FFI wrappers.
- **Compiler-Inferred Mockable Effects & Auto-Async**: Core effects (`fs`, `net`, `proc`, `env`, `clock`, `rand`, `io`, `ffi`, `ffi_async`) and custom `[async] effect` traits are inferred transitively with automatic `async` lowering and dual sync/`$async` HOF companions. Tests deny unmocked effects by default (`with_effects` scoped mocks).
- **Packages, Hardened Zips & Auto-Bound JS/TS Dependencies** (`RUNTIME.md`): Point `spl.toml` dependencies at folders, GitHub repos, or `.zip` archives (with zip-slip, symlink & zip-bomb guards and `spl.lock`), and import `.d.ts`/`.ts`/`.js` packages with automatically synthesized sound SPL FFI bindings.
- **Formal Verification & Value Immutability** (`VERIFICATION_SPEC.md`): Zero-breaking contextual contracts (`requires`, `ensures`, `modifies`, `invariant`, `decreases`, bounded `forall`/`exists`, `old()`), deeply immutable `readonly struct` + `..base` copy-update + covariant `ReadonlyArray[T]`, explicit Burstall-Bornat heap framing with `ref_eq` aliasing detection, two-tier sound numerics (Safe-Int fast path + bit-precise IEEE-754 `QF_FP`), deductive & bounded symbolic verification via `spl verify` (`z3`/`cvc5` or zero-dep built-in solver), trait LSP checks, and runtime boundary enforcement on both ESM JS and WasmGC.
- **Repository LLM Skill**: Includes [skills/spl-lang/SKILL.md](skills/spl-lang/SKILL.md) + `spl context` so LLMs write sound SPL grounded in [grammar/spl_v6.ebnf](grammar/spl_v6.ebnf) and live dependency definitions.

## Quick Sample

```spl
module order_pipeline;

pub struct Order { id: string, total: number }

pub enum Status {
  Pending,
  Paid(number),
  Failed { reason: string },
}

pub async effect OrderRepo {
  fn save(id: string, payload_json: string) -> Result[Null, Error];
}

pub fn record_order(o: { readonly id: string, .. }, st: Status) -[OrderRepo]-> Result[string, Error] {
  let msg = match st {
    Status::Pending => "pending",
    Status::Paid(amt) => `paid ${amt.to[string]()}`,
    Status::Failed { reason } => `failed: ${reason}`,
  };
  OrderRepo.save(o.id, msg)?;
  Ok(`#${o.id}: ${msg}`)
}

test "mocks async OrderRepo cleanly" {
  with_effects {
    OrderRepo: { save: (_id: string, _p: string) => Ok(null) },
  } {
    let o = Order { id: "A1", total: 42 };
    assert_eq(record_order(o, Status::Paid(o.total)), Ok("#A1: paid 42"));
  }
}
```

## Quick Start

```bash
npm install
npm run build
npm test
```

## CLI Usage

```bash
# Scaffold an app or library package
node dist/src/cli.js init my_app --app

# Typecheck + run all root unit tests offline
node dist/src/cli.js check examples/wasm-game --all-tests

# Formally verify contracts, heap framing, loops, and trap-freedom (deductive or bounded)
node dist/src/cli.js verify examples/12_verified_ledger_app.spl
node dist/src/cli.js verify examples/13_unverified_buggy_ledger.spl --emit-test
node dist/src/cli.js verify examples/12_verified_ledger_app.spl --mode bounded --bound 8

# Audit transitive package effects (or diff against spl.lock)
node dist/src/cli.js audit examples/wasm-game --diff

# Generate live LLM context (EBNF + invariants + stdlib + resolved SPL & JS/TS deps)
node dist/src/cli.js context examples/wasm-game --deps-only

# Run app or compile to ESM JS + .d.ts + .effects.json
node dist/src/cli.js run   examples/wasm-game
node dist/src/cli.js build examples/wasm-game --out examples/wasm-game/dist

# Build the SPL -> JS -> WebAssembly arcade game (dist/game.wasm + index.html)
node examples/wasm-game/scripts/build_wasm.mjs
```

## Repository Map

- [SPEC.md](SPEC.md) — Formal SPL v6 language & soundness specification
- [VERIFICATION_SPEC.md](VERIFICATION_SPEC.md) — Formal verification, `readonly struct`, `ReadonlyArray[T]` & SMT-LIB2 specification
- [WASM_SPEC.md](WASM_SPEC.md) — Native WebAssembly (WasmGC) compilation target specification
- [RUNTIME.md](RUNTIME.md) — Package manager, JS/TS auto-binder, auditor & LLM skill specification
- [grammar/spl_v6.ebnf](grammar/spl_v6.ebnf) — Authoritative ISO/IEC 14977-style EBNF grammar
- [skills/spl-lang/SKILL.md](skills/spl-lang/SKILL.md) — Agent Skill for LLM authoring
- [examples/](examples/README.md) — 13 progressive core examples (including verified & buggy ledger apps) + [examples/wasm-game/](examples/wasm-game/README.md) & [examples/lunar/](examples/lunar/README.md)
- [docs/](docs/) — Next.js documentation site and live SPL v6 Playground (`npm --prefix docs run dev`)

## License

Apache 2.0
