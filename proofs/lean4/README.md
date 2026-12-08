# SPL v5 Type & Capability Soundness Proof (Lean 4)

A self-contained, **zero-dependency** (`Init` only, no Mathlib) Lean 4 formalization of the core **SPL v5** type system, capability attenuation model, and fuel-bounded AST interpreter (`src/types.ts`, `src/checker.ts`, `src/catalog.ts`, `src/interpreter.ts`).

## Structure

- [SplSoundness/Types.lean](SplSoundness/Types.lean) — Non-recursive `SplType` algebra (`Null`, `Bool`, `Int`, `Float`, `Str`, `Json`, `Void`, `List[T]`, `Map[Str, T]`, `T?`, closed string literal unions, closed records with required & optional fields), `ValidValueType`, `Assign` / `AssignFields`, and negative theorems (`no_int_to_float`, `no_float_to_int`, `no_void_to_json`, `no_void_to_nullable`).
- [SplSoundness/Values.lean](SplSoundness/Values.lean) — Immutable algebraic `Val` representation (pure value semantics), `IsJsonVal`, `ClosedRec`, `HasValType`, required/optional record lookup lemmas (`hasRecType_req_lookup`, `hasRecType_opt_lookup`), and **subtyping soundness (`val_subsumption`)**.
- [SplSoundness/Capabilities.lean](SplSoundness/Capabilities.lean) — `Cap` (`modelAsk`, `modelDecide`, `webSearch`, `webFetch`, `fs`, `shell`, `jsTool`, `mcpTool`, `env`), `Catalog`, `Catalog.pure`, ceiling preorder `CatalogLeq`, and `TraceAllowed` monotonicity.
- [SplSoundness/Semantics.lean](SplSoundness/Semantics.lean) — Core SPL expression AST (`eAddInt` with checked int64 overflow, `eDivInt` with `DIV_BY_ZERO` trap, explicit `eIntToFloat`, lists, required/optional field access, `?.`, `??`, flow-sensitive `if x != null` narrowing, `let`, `try?`, catalog-gated `eEffect`), `HasType`, schema-validating `HostOk`, fuel-indexed `eval` (modeling `max_steps` + `NormativeTrace`), and the main theorems:
  - `soundness` — Combined **Progress + Type Preservation + Capability Safety**
  - `progress` — Well-typed SPL expressions never evaluate to `.stuck`
  - `preservation` — Every `.ok v` returned by a well-typed expression inhabits its static type `τ`
  - `ceiling_safety` — Sidecar catalog effects always obey master `catalog.toml` ceilings (`CatalogLeq`)
  - `pure_emits_no_effects` — Expressions checked under `Catalog.pure` emit an empty effect trace `[]`
  - `trap_uncatchable` & `err_caught_by_tryOpt` — `try?` catches recoverable `.err` to `.ok .vNull` while propagating VM traps unchanged
  - `replay_determinism` — Agreeing hosts produce identical `(trace, outcome)`

## Checking Locally with Lean 4

Install Lean 4 via [`elan`](https://github.com/leanprover/elan), then run:

```bash
cd proofs/lean4
lake build
```

All proofs are constructive/core Lean 4 with **zero `sorry`s** and **zero custom axioms**.

## Scope Notes

This formalization covers the core expression calculus and safety invariants of SPL v5 (strict numeric typing, nullability + flow-sensitive narrowing, closed records with required/optional fields, immutable covariant collections, `Json` widening excluding `Void`, recoverable `try?` vs uncatchable VM traps, schema-validated effect boundaries, capability ceilings, `max_steps` fuel, and replay determinism). Imperative loop statements, tagged record unions, `async`/`await` coloring, and module linking are natural extensions over the same `SafeResult` framework.
