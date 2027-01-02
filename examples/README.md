# SPL v6 Examples

Every example in this directory is statically verified and executed by the automated test suite (`npm test`).

| # | File | Features Demonstrated |
| --- | --- | --- |
| 01 | [01_basics_and_primitives.spl](01_basics_and_primitives.spl) | Primitives (`number`, `bigint`, `string`, `boolean`, `Null`), finite checked math, block expressions, `while`/`loop` |
| 02 | [02_flat_operators_and_logic.spl](02_flat_operators_and_logic.spl) | Pony/Pyret flat binary operators, bitwise ops, short-circuit `and`/`or` & flow-sensitive narrowing |
| 03 | [03_algebraic_subtyping_and_rows.spl](03_algebraic_subtyping_and_rows.spl) | `Object` top, `Never` bottom, `Numeric` interface, nominal structs, covariant read-only & invariant mutable row polymorphism |
| 04 | [04_adts_and_pattern_matching.spl](04_adts_and_pattern_matching.spl) | Nominal ADTs (unit/tuple/struct variants), recursive `Expr` tree, tuples, exhaustive `match`, guards, or-patterns, union matching |
| 05 | [05_traits_and_operator_overloading.spl](05_traits_and_operator_overloading.spl) | Inherent impls, custom traits, `Add`/`Sub`/`Neg`/`Eq`/`Ord` operator traits, derived `!=` & `<,<=,>,>=`, `Trait::method` disambiguation |
| 06 | [06_conversions_and_error_handling.spl](06_conversions_and_error_handling.spl) | `To`/`TryTo` conversions, `Option`/`Result`, `?` propagation, safe indexing (`arr[i] -> Option[T]`), nested-null arrays, `.set()` |
| 07 | [07_ufcs_pipes_and_hofs.spl](07_ufcs_pipes_and_hofs.spl) | UFCS lookup, `(obj.field)()` closure calls, `|>` pipe chains, lambdas, generic HOFs, `Map`/`Set`, strict JSON |
| 08 | [08_effects_async_and_mocking.spl](08_effects_async_and_mocking.spl) | Inferred sync/async effects (`fs`, `clock`), custom `effect`/`async effect`, `pub fn` effect caps, dual sync/`$async` HOFs, `with_effects` mocks |
| 09 | [09_runtime_reflection.spl](09_runtime_reflection.spl) | Zero-wrapper `meta()`, `type_name()`, `meta[T]()`, empty `Array[T]` metadata, `FieldInfo`, type-checked dynamic `construct()` |
| 10 | [10_js_ts_ffi_interop.spl](10_js_ts_ffi_interop.spl) | `FromJs`/`ToJs`, `extern fn` / `async extern fn`, `JsRef[T]`, exported `pub fn` FFI boundary validation |
| 11 | [11_mini_app_order_pipeline.spl](11_mini_app_order_pipeline.spl) | End-to-end mini-app combining ADTs, structs, traits, row polymorphism, UFCS, pipes, `?`, async effects, JSON & test mocks |
| 12 | [12_verified_ledger_app.spl](12_verified_ledger_app.spl) | Formally verified ledger app (**passes** `spl verify`): `readonly struct`, `ReadonlyArray`, `invariant`, `modifies`, `!ref_eq`, loops, quantifiers |
| 13 | [13_unverified_buggy_ledger.spl](13_unverified_buggy_ledger.spl) | Buggy ledger app (**fails** `spl verify` with 4 counterexamples): self-transfer aliasing, div-by-zero, `modifies` frame violation, IEEE-754 `0.1 + 0.2 != 0.3` |

## Full Package & WebAssembly Examples

| Project | Highlights |
| --- | --- |
| [wasm-game/](wasm-game/README.md) | Multi-module SPL v6 Paddle Bounce arcade physics kernel compiled via JS → WebAssembly (`dist/game.wasm`) + playable `index.html` |
| [lunar/](lunar/README.md) | Procedural 3D lunar pixel shader (craters, maria, phases, Earthshine, Blood Moon eclipse, starfield) compiled from pure SPL v6 → JS → WebAssembly linear-memory framebuffer (`dist/lunar.wasm`) + interactive `index.html` |
| [agent/](agent/README.md) | Simple multi-tool AI agent using `std/openai`: typed `tool_for[Args]` schemas, `run_chat_tools` loop (calculator, note memory, clock), `chat_as[AgentReport]` Structured Outputs, and live/offline fallback |

## Running Examples with the CLI

```bash
npm run build

# Check, inspect inferred types/effects, run tests, execute main(), or build JS + .d.ts
node dist/src/cli.js check   examples/11_mini_app_order_pipeline.spl
node dist/src/cli.js verify  examples/12_verified_ledger_app.spl
node dist/src/cli.js verify  examples/13_unverified_buggy_ledger.spl --emit-test
node dist/src/cli.js inspect examples/08_effects_async_and_mocking.spl
node dist/src/cli.js test    examples/11_mini_app_order_pipeline.spl
node dist/src/cli.js run     examples/11_mini_app_order_pipeline.spl
node dist/src/cli.js build   examples/11_mini_app_order_pipeline.spl --out dist-examples
```
