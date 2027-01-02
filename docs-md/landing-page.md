# SPL v6 — Overview

**Sound Algebraic-Subtyping Language compiling to ESM JavaScript, TypeScript `.d.ts`, and WebAssembly.**

> **Start Here — Download `SKILL.md`:** Begin by downloading [skills/spl-lang/SKILL.md](../skills/spl-lang/SKILL.md) and adding it to your coding agent. It provides the complete SPL v6 EBNF grammar, soundness invariants, formal verification contracts, standard library quick reference, and CLI verification workflow (`spl context`, `spl check`, `spl verify`, `spl audit`).

## Core Pillars

1. **100% Sound Static Type System (`SPEC.md`)**: Simple-sub/MLsub Algebraic Subtyping over `Object` (⊤) and `Never` (⊥), invariant `Array[T]`, covariant `readonly` / invariant `mut` row polymorphism, HM Value Restriction, isorecursive nominal ADTs, and exhaustive pattern matching.
2. **Minimal, LLM-Friendly Syntax (`grammar/spl_v6.ebnf`)**: Brace-based syntax with Pony/Pyret flat binary operators (no implicit mixed precedence or chained comparisons), expression-oriented blocks, UFCS, and pipes (`|>`).
3. **Inferred Mockable Effects & Auto-Async**: Effects (`fs`, `net`, `proc`, `env`, `clock`, `rand`, `io`, `ffi`, `ffi_async`, and custom `[async] effect`) are inferred automatically with dual sync/`$async` HOF companions. Unit tests deny unmocked effects by default and mock locally via `with_effects`.
4. **Zero-Wrapper Reflection & Safe FFI**: Non-enumerable `[SPL_META]` descriptors on composites + `typeof` dispatch for primitives expose fields, variants, and type-checked `ctor.construct(args) -> Result`. `FromJs`/`ToJs` perform cycle-safe deep cloning, with opaque `JsRef[T]` handles and validating wrappers on exported `pub fn`.
5. **Packages, Hardened Zips & Auto-Bound JS/TS Dependencies (`RUNTIME.md`)**: `spl.toml` + `spl.lock` support folders, GitHub repos, and `.zip` archives with zip-slip/symlink/zip-bomb protection, informational `spl audit --diff`, live `spl context`, and [skills/spl-lang/SKILL.md](../skills/spl-lang/SKILL.md).
6. **Formal Verification & Value Immutability (`VERIFICATION_SPEC.md`)**: Contextual contracts (`requires`, `ensures`, `modifies`, `invariant`, `decreases`, `old()`, bounded `forall`/`exists`), deeply immutable `readonly struct` + `..base` copy-update + covariant `ReadonlyArray[T]`, explicit Burstall-Bornat heap framing (`!ref_eq`), two-tier Safe-Int + IEEE-754 `QF_FP` numerics, deductive & bounded `spl verify` (`z3`/`cvc5` or built-in solver), trait LSP checks, and runtime boundary enforcement across ESM JS and WasmGC.
7. **Examples & WebAssembly**: 13 self-tested examples in `examples/` (including passing and failing verification ledger apps `12_verified_ledger_app.spl` & `13_unverified_buggy_ledger.spl`) plus `examples/wasm-game/` and `examples/lunar/`.
