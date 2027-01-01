# SPL v6 Native WebAssembly (WasmGC) Backend Specification

> **Status**: Specification (Tier 2 — Native WasmGC Compilation Target for Browser & Node.js)  
> **Target Standard**: WebAssembly 3.0 Core + WasmGC (`struct`, `array`, `rec`/`sub`, `ref.test`, `ref.cast`, `call_ref`) + Tail Calls (`return_call`, `return_call_ref`) + JS String Builtins (`wasm:js-string`)  
> **Flags Required**: **None** (runs unflagged on Node.js 22/24+, Chrome, Firefox, and Safari)  
> **Core Guarantee**: 100% semantic & soundness parity with [SPEC.md](SPEC.md) and [RUNTIME.md](RUNTIME.md), with zero breaking changes to the default ESM JS target.

---

## 1. Design Goals & CLI Surface

1. **Additive Target Flag (`--target wasm-gc`)**:
   - The default compilation target for `spl build`, `spl run`, and `spl test` remains ESM JavaScript (zero breaking changes).
   - Passing `--target wasm-gc` compiles SPL source files or whole linked packages natively from checked AST → Typed WasmIR → WasmGC `.wasm` binary (no intermediate JS compilation of SPL code).
2. **Output Artifacts (`spl build [path] --target wasm-gc`)**:
   - `<stem>.wasm` — native WasmGC binary module.
   - `<stem>.wasm.mjs` — thin ESM host loader that instantiates `<stem>.wasm`, wires host effects / `extern` FFI imports / `FromJs` & `ToJs` boundary validation, and exports the exact same public JS API as the ESM JS backend (plus `wasmExports` and `wasmInstance` for low-level direct access).
   - `<stem>.d.ts` — identical TypeScript declarations.
   - `<stem>.effects.json` — identical effect audit manifest.
3. **Whole-Program Package Linking**:
   - Multi-module SPL packages (`spl.toml` + `import self::...` + SPL dependencies) are linked via `linkAndCheckPackage` into a **single** `<pkg>.wasm` binary + `<pkg>.wasm.mjs` loader.
   - Intra-package calls compile to direct WASM `call` instructions with unified `desc_id` and `field_id` tables; JS/TS dependencies are imported into `<pkg>.wasm` through `<pkg>.wasm.mjs`.

---

## 2. Compilation Pipeline Architecture

```text
SPL Source(s)
   │
   ▼  lexer.ts → parser.ts → linker.ts → checker.ts  (100% shared front-end)
CheckedProgram
   │
   ▼  src/wasm_ir.ts      Typed WasmIR Lowering:
   │                        - Hybrid unboxed scalar / boxed anyref representation
   │                        - Closure conversion (lifted lambdas + mutable $Cell boxes)
   │                        - CPS lowering for inferred `isAsync` functions
   │                        - Pattern-match decision tree lowering
   │                        - Explicit finite-number & bounds guards
   │
   ▼  src/wasm_emit.ts    Zero-Dependency WasmGC Binary Encoder:
   │                        - Recursive `rec` GC type group
   │                        - Concrete nominal struct subtypes + field-ID dispatchers
   │                        - Direct `.wasm` binary bytes (validated by `WebAssembly.validate`)
   │
   ▼  src/wasm_codegen.ts Host Loader & Runtime Bridge (`src/wasm_runtime.ts`):
                            - Emits `<stem>.wasm`, `<stem>.wasm.mjs`, `<stem>.d.ts`, `<stem>.effects.json`
```

---

## 3. Value Representation & WasmGC Type System

### 3.1 Hybrid Unboxed + Auto-Boxed Strategy

To achieve native WASM compute performance while preserving SPL's Algebraic Subtyping lattice (`Object` top, `Never` bottom, unions, traits, uniform dispatch):

| SPL Static Type | Unboxed Local / Param / Return / Struct Field | Boxed Polymorphic (`anyref`) Representation |
| --- | --- | --- |
| `number` | `f64` (strictly finite, `-0` → `+0`) | `(ref $BoxF64)` = `(struct (field f64))` |
| `boolean` | `i32` (`0` or `1`) | `(ref $BoxBool)` = `(struct (field i32))` |
| `Null` | `(ref $BoxNull)` (singleton global) | `(ref $BoxNull)` |
| `string` | `anyref` (`$BoxHost(kind=1, externref)`) | `$BoxHost(kind=1, externref)` (uses `wasm:js-string` builtins) |
| `bigint` | `anyref` (`$BoxHost(kind=2, externref)`) | `$BoxHost(kind=2, externref)` |
| `symbol` | `anyref` (`$BoxHost(kind=3, externref)`) | `$BoxHost(kind=3, externref)` |
| `Map[K, V]` / `Set[T]` | `anyref` (`$BoxHost(kind=4\|5, externref)`) | `$BoxHost(kind=4\|5, externref)` |
| `JsRef[T]` / `JsValue` | `anyref` (`$BoxHost(kind=6\|7, externref)`) | `$BoxHost(kind=6\|7, externref)` |
| `Array[T]` | `(ref $SplArray)` | `(ref $SplArray)` |
| Tuple `(A, B, ...)` | `(ref $SplTuple)` | `(ref $SplTuple)` |
| Structural Record `{ ... }` | `(ref $SplRecord)` | `(ref $SplRecord)` |
| Nominal `struct Name` | `(ref $Struct_Name)` (subtype of `$SplStructBase`) | `(ref $Struct_Name)` widened to `anyref` |
| Nominal `enum Name` | `(ref $SplEnum)` | `(ref $SplEnum)` |
| Function / Closure | `(ref $SplClosure)` | `(ref $SplClosure)` |
| `Object` / Union / TypeVar | `anyref` | `anyref` |

> **Soundness Rule for `Array[T]`**: Because generic HOFs (`map`, `filter`, `arr.len()`) use uniform runtime dispatch (`SPEC §2.1`), `$SplArray` stores elements in a uniform `(array (mut anyref))` backing with dynamic capacity doubling (`len`, `data`), while local scalars, parameters, loop variables, and nominal struct fields remain unboxed `f64`/`i32`.

### 3.2 Core Mutually Recursive `rec` Group

All runtime GC types live in a single canonical `rec` group (ensuring clean subtyping and mutually recursive references):

```wat
(rec
  (type $AnyArr        (array (mut anyref)))
  (type $I32Arr        (array (mut i32)))
  (type $BoxF64        (struct (field f64)))
  (type $BoxBool       (struct (field i32)))
  (type $BoxNull       (struct))
  (type $BoxHost       (struct (field $kind i32) (field $val externref)))
  (type $Cell          (struct (field (mut anyref))))
  (type $SplArray      (struct (field $desc_id i32) (field $len (mut i32)) (field $data (mut (ref $AnyArr)))))
  (type $SplTuple      (struct (field $desc_id i32) (field $elems (ref $AnyArr))))
  (type $SplRecord     (struct (field $desc_id i32) (field $keys (ref $I32Arr)) (field $vals (ref $AnyArr))))
  (type $SplEnum       (struct (field $desc_id i32) (field $tag_id i32) (field $values (ref $AnyArr)) (field $field_ids (ref $I32Arr))))
  (type $ClosureFn     (func (param $env (ref $AnyArr)) (param $args (ref $AnyArr)) (param $fx externref) (result anyref)))
  (type $SplClosure    (struct (field $fn (ref $ClosureFn)) (field $env (ref $AnyArr)) (field $is_async i32)))
  (type $SplStructBase (sub (struct (field $desc_id i32))))
  ;; Followed by one concrete final subtype per user nominal struct:
  ;; (type $Struct_<Name> (sub final $SplStructBase (struct (field $desc_id i32) (field (mut <FieldTy>)) ...)))
)
```

---

## 4. Soundness Invariants in WasmGC

### 4.1 Strictly Finite `number` & `-0` Normalization (`SPEC §2.2, §6`)

Inline helper `$check_finite(x: f64) -> f64` (zero host calls on the valid path):
1. Check finiteness: `f64.eq(f64.sub(x, x), 0.0)`. If `0` (i.e. `NaN`, `+Inf`, or `-Inf`), invoke `host.trap("NonFiniteNumber", ...)`.
2. Normalize `-0.0` → `+0.0`: `f64.add(x, 0.0)` (IEEE-754 guarantees `-0.0 + +0.0 == +0.0`).
3. Division / remainder: check `f64.eq(rhs, 0.0)` first; if true, invoke `host.trap("DivisionByZero", ...)`.

### 4.2 Nominal Structs & Row Polymorphism (`SPEC §2.4, §2.5`)

- **Nominal Direct Access**: When the receiver's static type is a known nominal `struct S`, `s.f` compiles directly to `struct.get $Struct_S <slot>` / `struct.set $Struct_S <slot>` (keeping `number`/`boolean` fields unboxed).
- **Row-Polymorphic Access**: All field names across the program are assigned deterministic compile-time integer IDs (`field_id: i32`). When the receiver's static type is a structural row (`{ readonly f: T, .. }` / `{ mut f: T, .. }`) or polymorphic type variable:
  - Read calls `$spl_get_field(obj: anyref, field_id: i32) -> anyref`.
  - Write calls `$spl_set_field(obj: anyref, field_id: i32, val: anyref)`.
  - Both dispatch on `$SplStructBase` (`$desc_id` → generated per-struct switch performing `ref.cast $Struct_S` + `struct.get`/`struct.set` with automatic box/unbox) or `$SplRecord` (scanning `$keys` → `$vals`).
  - **Closed Shape Guarantee**: Unknown `field_id`s trap rather than dynamically creating fields, enforcing `SPEC §2.4`.

### 4.3 Closures & Mutable Captures (`SPEC §2.5.6`)

- Before emitting WASM, the IR performs **capture analysis**:
  - Any local variable captured by an inner lambda AND mutated anywhere in its scope is promoted to a heap-allocated `(ref $Cell)`.
  - Reads/writes to that variable become `struct.get $Cell 0` / `struct.set $Cell 0`.
  - Every lambda compiles to a lifted top-level WasmGC function of type `$ClosureFn` and instantiates `$SplClosure(ref.func $lambda_N, env_arr, is_async)`.
  - Invoking a closure executes `call_ref $ClosureFn` (or `return_call_ref` in tail position).

### 4.4 Traits & Uniform Runtime Dispatch (`SPEC §3.1`)

- All trait methods and operator traits (`Add`, `Sub`, `Mul`, `Div`, `Rem`, `Pow`, `Neg`, `Eq`, `Ord`, `From`, `TryFrom`) dispatch through:
  - **Static Devirtualization**: When operand types are statically known concrete primitives (`number`, `boolean`, `string`) or concrete structs with a resolved `impl`, emit direct inline WASM instructions or direct `call $impl_fn`.
  - **Runtime Trait Dispatch**: For generic / polymorphic sites (`Array[Object]`, trait-bounded type params), dispatch on the runtime `desc_id` / primitive box type via a generated `$dispatch_trait_<Trait>_<Method>(self: anyref, args: (ref $AnyArr), fx: externref) -> anyref` table.
  - Derived `!=` delegates to `!Eq::eq`, and derived `<, <=, >, >=` delegate to `Ord::cmp` (`Ordering::Less/Equal/Greater`).

### 4.5 Exhaustive Pattern Matching & Flow Narrowing (`SPEC §4.4`)

- `match` expressions lower directly to structured WasmGC `block` cascades testing:
  - Primitive literals: `ref.test $BoxF64` + `f64.eq`, `ref.test $BoxBool` + `i32.eq`, `ref.test $BoxNull`, or `wasm:js-string.equals` for strings.
  - Type patterns (`x: number`, `u: User`): `ref.test $BoxF64` / `ref.test $Struct_User` (or `$BoxHost.kind` check).
  - Enum variants (`Option::Some(v)`, `Result::Ok(x)`, `Expr::Add { left, right }`): `ref.test $SplEnum` + `$desc_id` + `$tag_id` equality, extracting `$values[i]` or `$field_ids`.
  - Tuples & records: `ref.test $SplTuple` / `$SplRecord` + recursive sub-pattern tests.
  - Guards (`if cond`): evaluated after pattern bindings; on `false`, falls through to the next arm.

---

## 5. Effects, `with_effects`, and Zero-Flag CPS Async Lowering

### 5.1 Scoped Capability Context (`__fx`)

- Pure functions (no effects, no closure calls, no `with_effects`) omit `__fx` from their raw WASM signature (enabling direct zero-overhead numeric calls like `wasmExports.shade_lunar_pixel(...)`).
- Effectful or higher-order functions accept `__fx: externref` (an immutable JS capability map created by `createDefaultFx()` / `createDeniedTestFx()`).
- `with_effects { eff: handler } { body }` creates a scoped child context `child_fx = host.with_effects_push(parent_fx, overrides)` and passes `child_fx` into `body`. Because `__fx` is immutable and passed by value, nested scopes and concurrent async tasks never leak mocked handlers.

### 5.2 Zero-Flag CPS Lowering for `isAsync` Functions

Because JSPI is still flagged in Node v24 and unshipped in Safari, inferred `async` functions (`fs`, `net`, `proc`, `ffi_async`, `async effect`, or async HOF callbacks) compile via **Continuation-Passing Style (CPS)**:

1. Every async function `f(p0, ..., pn, fx)` returns an `anyref` wrapping a JS `Promise` (`$BoxHost(kind=9, promise)`).
2. Internally, `f` delegates to a CPS worker `f$cps(p0, ..., pn, fx, k_ret: (ref $SplClosure)) -> anyref`, where the initial `k_ret` resolves a freshly created Promise (or returns a resolved Promise via `host.promise_resolve(val)`).
3. Whenever an async sub-expression produces a Promise `$BoxHost(kind=9, p)`, the compiler captures all live locals into a WasmGC `$AnyArr` environment, constructs a continuation `$SplClosure`, and calls:
   ```wat
   call $host_promise_then (param $promise externref) (param $cont anyref) (param $fx externref) (result externref)
   ```
   The host executes `promise.then((val) => wasmExports.__invoke_cont(cont, val, fx))` and returns the chained Promise.
4. **Control Flow Across Suspension Points**:
   - **`if/else` & `match`**: Join continuation `k_join` is passed into every branch so both sync and async branches converge cleanly.
   - **`while` / `loop` / `for`**: Lowered into a recursive continuation closure `$loop_step` that invokes itself via `return_call_ref` (on sync iterations — zero stack growth!) or `host.promise_then` (on async iterations), passing `k_break` and `k_return`.
   - **Early `return` & `?`**: Simply invoke `k_return(val)` directly, bypassing remaining continuations.
   - **Dual HOFs (`arr.map`, `arr.filter`)**: When the callback is sync, runs an inline WasmGC loop; when the callback is async, chains iterations via `host.promise_then`.

---

## 6. Traps, Reflection & JS/TS FFI Boundary (`SPEC §6–§8`)

1. **`SplTrap` Unwinding**:
   - Runtime traps (`DivisionByZero`, `NonFiniteNumber`, `BoundsError`, `EffectDenied`, `InternalInvariant`) call imported `host.trap(code_id, msg_externref)` which immediately throws a genuine `new SplTrap(code, msg)` in JS, unwinding the WASM stack with a full JS+WASM stack trace.
2. **Runtime Reflection (`meta()`, `meta[T]()`, `construct()`)**:
   - The compiler emits a static metadata table in `<stem>.wasm.mjs` indexed by `desc_id`, mapping each nominal struct, enum, array, tuple, and primitive to its full `TypeDescriptor` (`name`, `module`, `kind`, `fields`, `variants`, and WasmGC constructor bridge).
   - Calling `x.meta()`, `x.type_name()`, `meta[T]()`, or `info.construct(args)` produces identical `TypeInfo` values and enforces runtime field type checks identically to `SPEC §7`.
3. **Exported `pub fn` Boundary Safety (`SPEC §8.1`)**:
   - `<stem>.wasm.mjs` wraps every exported `pub fn` with `FromJs`/`ToJs` boundary validation (rejecting untrusted JS `NaN`, `Infinity`, wrong types, `undefined` for non-`Option`, and deep-cloning mutable inputs/outputs with cycle safety).
   - `<stem>.wasm` also exports the raw compiled functions directly (accessible via `wasmExports` on the module) so verified numeric callers (e.g., pixel shaders) can invoke unboxed `(f64, ...) -> f64` exports with zero JS wrapper overhead.
4. **`extern fn` & `JsRef[T]`**:
   - JS/TS `extern fn` imports are wrapped in `<stem>.wasm.mjs` with `try/catch` (returning SPL `Result::Ok` / `Result::Err` on thrown JS exceptions, per `SPEC §8.2`), `Option[T]` ↔ `undefined` marshaling, and `JsRef[T]` stored inside `$BoxHost(kind=6, externref)`.

---

## 7. Stress-Test & Verification Matrix

Every item below must pass in automated tests (`npm test`) before Tier 2 is considered complete:

| # | Scenario | Expected WasmGC Behavior |
| --- | --- | --- |
| W1 | Pure numeric compute & loops (`examples/lunar` shader, Fibonacci, factorial) | Unboxed `f64` execution, passes `WebAssembly.validate()`, matches JS output bit-for-bit |
| W2 | Finite `number` invariants (`-0`, `1/0`, `1e308 * 10`, `checked_div`) | `-0` normalized to `0`; div-by-zero & overflow throw `SplTrap`; `checked_div(1, 0)` returns `None` |
| W3 | Nominal structs, mutation & closed-shape row polymorphism | Direct `struct.get`/`struct.set` on nominal types; row-polymorphic functions work across distinct structs & `{ ... }` records |
| W4 | `Array[T]` safety, nested-null indexing (`Array[Null]`), `Map`/`Set`/JSON | `arr[i]` returns `Option[T]` (`Some(null)` vs `None`); OOB `.set()` returns `Err(BoundsError)` |
| W5 | Recursive ADTs (`enum Expr`), exhaustive `match`, guards, or-patterns, union narrowing | Proper `SplEnum` tag dispatch & recursive evaluation; guarded fallthrough works |
| W6 | Closures capturing & mutating `let` variables + higher-order `map`/`filter` | `$Cell` reference semantics match SPEC §2.5.6; closures callable across scopes |
| W7 | Traits, operator overloading (`+`, `==`, `!=`, `<`), uniform dispatch on `Array[Object]` | Both static and runtime trait dispatch return identical results to JS backend |
| W8 | Runtime reflection (`meta()`, `meta[T]()`, `type_name()`, empty `Array[T]`, `construct()`) | Exact `TypeInfo` & `FieldInfo`; invalid `construct` returns `Result::Err` |
| W9 | Zero-flag CPS async effects (`fs`, `async effect`, `with_effects`, async loops & `arr.map`) | Runs unflagged in Node 24; denied by default in `test`; mocked via `with_effects` without leaking |
| W10 | FFI boundary (`pub fn` validation, `FromJs`/`ToJs` aliasing isolation, cyclic graphs, `extern fn` exception → `Err`) | Rejects untrusted JS args (`NaN`, wrong types); isolates external JS mutations |
| W11 | Multi-module package linking (`spl build/run/test --target wasm-gc`) | Whole-program `<pkg>.wasm` + `<pkg>.wasm.mjs` links submodules & JS/TS deps cleanly |
| W12 | All 11 language examples (`examples/01..11`) compiled & executed on `--target wasm-gc` | 100% pass rate with identical `main()` output and passing embedded SPL tests |
