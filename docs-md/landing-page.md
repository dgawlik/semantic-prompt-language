# SPL v6 — Overview

**Sound Algebraic-Subtyping Language compiling to ESM JavaScript, TypeScript `.d.ts`, and WebAssembly.**

> **Start Here — Download `SKILL.md`:** Begin by downloading [skills/spl-lang/SKILL.md](../skills/spl-lang/SKILL.md) and adding it to your coding agent. It provides the complete SPL v6 EBNF grammar, soundness invariants, standard library quick reference, and CLI verification workflow (`spl context`, `spl check`, `spl audit`).

## Core Pillars

1. **100% Sound Static Type System (`SPEC.md`)**: Simple-sub/MLsub Algebraic Subtyping over `Object` (⊤) and `Never` (⊥), invariant `Array[T]`, covariant `readonly` / invariant `mut` row polymorphism, HM Value Restriction, isorecursive nominal ADTs, and exhaustive pattern matching.
2. **Minimal, LLM-Friendly Syntax (`grammar/spl_v6.ebnf`)**: Brace-based syntax with Pony/Pyret flat binary operators (no implicit mixed precedence or chained comparisons), expression-oriented blocks, UFCS, and pipes (`|>`).
3. **Inferred Mockable Effects & Auto-Async**: Effects (`fs`, `net`, `proc`, `env`, `clock`, `rand`, `io`, `ffi`, `ffi_async`, and custom `[async] effect`) are inferred automatically with dual sync/`$async` HOF companions. Unit tests deny unmocked effects by default and mock locally via `with_effects`.
4. **Zero-Wrapper Reflection & Safe FFI**: Non-enumerable `[SPL_META]` descriptors on composites + `typeof` dispatch for primitives expose fields, variants, and type-checked `ctor.construct(args) -> Result`. `FromJs`/`ToJs` perform cycle-safe deep cloning, with opaque `JsRef[T]` handles and validating wrappers on exported `pub fn`.
5. **Packages, Hardened Zips & Auto-Bound JS/TS Dependencies (`RUNTIME.md`)**: `spl.toml` + `spl.lock` support folders, GitHub repos, and `.zip` archives with zip-slip/symlink/zip-bomb protection, informational `spl audit --diff`, live `spl context`, and [skills/spl-lang/SKILL.md](../skills/spl-lang/SKILL.md).
6. **Examples & WebAssembly Arcade**: 11 self-tested examples in `examples/` plus `examples/wasm-game/` compiling an SPL game kernel via JS into a validated 667-byte WebAssembly 1.0 binary (`dist/game.wasm`) playable directly in `index.html`.
