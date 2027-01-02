# SPL v6 Built-ins Reference (`BUILTINS.md`)

Complete reference of all built-in types, interfaces, traits, free functions, methods, core effects, and runtime traps available in SPL v6 without any `import` statement (identical semantics across both the ESM JS backend and the native WasmGC `--target wasm-gc` backend).

---

## 1. Built-in Types & Algebraic Subtyping Lattice

### 1.1 Lattice Bounds & Interfaces

| Type / Interface | Role | Notes |
| --- | --- | --- |
| `Object` | Top type ($\top$) | Every type `T` satisfies `T <: Object`. Exposes `.meta()`, `.type_name()`, `.to_string()`, `.to[U]()`, `.try_to[U]()`, `.to_js()`. |
| `Never` | Bottom type ($\bot$) | Uninhabited. Type of diverging expressions (`return`, `break`, `continue`, `panic`, `loop` without `break`). `Never <: T` for all `T`. |
| `Primitive` | Interface | Supertype of `Numeric`, `string`, `boolean`, `symbol`, `Null`. |
| `Numeric` | Interface | Supertype of `number` and `bigint`. Exposes `.is_zero()`, `.sign()`, `.abs()`. |
| `Callable` | Interface | Supertype of all function types `(A1, ...) -[E]-> R`. |
| `Composite` | Interface | Supertype of `Array[T]`, `Record`, `Tuple`, `Enum`. |
| `Record` | Interface | Supertype of nominal `struct`s and structural records `{ f: T, .. }`. |
| `Tuple` | Interface | Supertype of fixed-length immutable tuples `(A, B, ...)`. |
| `Enum` | Interface | Supertype of nominal ADT `enum` instances. |

### 1.2 Immutable Primitives

| Type | Value Form | Invariants |
| --- | --- | --- |
| `number` | `42`, `3.14`, `0xff`, `1e-3` | Strictly finite IEEE-754 float64. `NaN` and `±Infinity` are forbidden (trap); `-0` is normalized to `0`. |
| `string` | `"hello"`, `` `x=${v}` `` | Immutable UTF-16 string. Supports `+` (concat), `==`/`!=`, `<`/`<=`/`>`/`>=`, indexing `s[i] -> Option[string]`, and `Iterable[string]`. |
| `boolean` | `true`, `false` | Supports `!`, `and` / `or` (short-circuiting), `==`/`!=`, `<`/`<=`/`>`/`>=`. |
| `bigint` | `0n`, `999999999999999999n` | Arbitrary-precision signed integer. Supports arithmetic, bitwise ops (except `>>>`), `==`/`!=`, `<`/`<=`/`>`/`>=`. |
| `symbol` | Opaque token | Supports `==`/`!=`. |
| `Null` | `null` | Singleton unit type. Not implicitly assignable to non-`Object` types. JS `undefined` does not exist in SPL. |

### 1.3 Built-in Composite, Collection & Algebraic Types

| Type | Variance / Mutability | Notes |
| --- | --- | --- |
| `Array[T]` | Mutable, **invariant** in `T` | Resizable homogeneous array. Implements `Eq`, `Iterable[T]`, `Index`, `IndexSet`. |
| `(A, B, ...)` | Immutable, covariant | Fixed-length tuple; access elements via `.0`, `.1`, etc. |
| `{ f: T, .. }` | Mutable by default (`readonly` / `mut`) | Row-polymorphic structural record. Closed shape after construction. |
| `Range` | Immutable nominal struct | Lazy half-open numeric sequence returned by `range(...)`. Fields: `.start`, `.end`, `.step`. Implements `Eq`, `Iterable[number]`. |
| `Map[K, V]` | Mutable, invariant | Key-value map. Implements `Iterable[(K, V)]` (yields `(K, V)` 2-tuples in insertion order). |
| `Set[T]` | Mutable, invariant | Unique element set. Implements `Iterable[T]` (yields `T` in insertion order). |
| `Option[T]` | Immutable ADT, covariant | Variants: `Some(T)`, `None`. Supports `?` propagation. |
| `Result[T, E]` | Immutable ADT, covariant | Variants: `Ok(T)`, `Err(E)`. Supports `?` propagation. |
| `Ordering` | Immutable ADT | Unit variants: `Less`, `Equal`, `Greater`. Returned by `Ord::cmp`. |

### 1.4 Reflection, Error & FFI Types

| Type | Description |
| --- | --- |
| `TypeInfo` | Runtime metadata descriptor returned by `x.meta()` and `meta[T]()`. |
| `FieldInfo` | `{ name: string, type: Object, mutable: boolean }` entry in `TypeInfo.fields`. |
| `ConstructorInfo` | `{ name: string, construct: (Array[Object]) -> Result[Object, Error] }` entry in `TypeInfo.constructors`. |
| `Error`, `FfiError`, `BoundsError`, `ConstructError` | Open error records `{ code: string, message: string, .. }` (and `path: string` on `FfiError` from `from_js`). |
| `JsValue` | Opaque untyped JavaScript value at FFI boundaries. |
| `JsRef[T]` | Opaque zero-copy handle wrapping an external stateful JS object. |

---

## 2. Built-in Traits

All built-in trait implementations on sealed built-in types (`number`, `string`, `boolean`, `bigint`, `symbol`, `Null`, `Object`, `Never`, `Array`, `Option`, `Result`, `Ordering`, `Range`, `Map`, `Set`, `JsRef`, `JsValue`) are **sealed** and cannot be overridden. User `struct` and `enum` types may implement built-in traits subject to coherence and orphan rules.

| Trait | Method / Operator | Notes |
| --- | --- | --- |
| `Add`, `Sub`, `Mul`, `Div`, `Rem`, `Pow` | `+`, `-`, `*`, `/`, `%`, `**` | Binary traits require matching concrete types (narrow unions first). |
| `Neg`, `Not`, `BitNot` | `-x`, `!x`, `~x` | Unary operator traits. |
| `BitAnd`, `BitOr`, `BitXor`, `Shl`, `Shr`, `Ushr` | `&`, `\|`, `^`, `<<`, `>>`, `>>>` | Bitwise ops on 32-bit `number` and `bigint` (no `>>>` on `bigint`). |
| `Eq` | `fn eq(self, other: Self) -> boolean` (`==`, derived `!=`) | `!=` is derived from `!eq(...)` and cannot contradict `==`. |
| `Ord: Eq` | `fn cmp(self, other: Self) -> Ordering` (`<`, `<=`, `>`, `>=`) | Requires `Eq`. All four ordering operators derive from `cmp`. |
| `Index[K, V]` | `x[i]` / `get -> Option[V]` | Safe read indexing; never returns `undefined`. |
| `IndexSet[K, V]` | `x[i] = v;` / `set -> Result[Null, BoundsError]` | Statement `x[i] = v;` traps on `Err`; `.set(i, v)` returns `Result`. |
| `Iterable[T]` | `fn iter(self) -> () -> Option[T]` | Pull-based lazy iteration protocol. Sealed built-in impls: `Array[T]`, `Range`, `Set[T]`, `Map[K, V]` (as `(K, V)`), `string` (single-char `string`s). Powers `for x in ...`, `map`, `filter`, `reduce`, and `.to_array()`. |
| `From[T]` / `To[U]` | `.to[U]()` | Infallible explicit conversions (e.g., any value `.to[string]()`, identity `T -> T`). |
| `TryFrom[T]` / `TryTo[U]` | `.try_to[U]() -> Result[U, Error]` | Fallible explicit conversions (`string -> number`, `string -> bigint`, `bigint <-> number`). |
| `FromJs` / `ToJs` | `from_js[T](raw)`, `to_js(v)` / `.to_js()` | Cycle-safe deep-cloning & runtime validation across JS/TS FFI boundaries. |

---

## 3. Built-in Free Functions

### 3.1 Iteration & Higher-Order Functions (Effect-Polymorphic)

All iteration HOFs accept **any `Iterable[T]`** (`Array[T]`, `Range`, `Set[T]`, `Map[K, V]`, `string`, or custom `impl Iterable[T]`) and automatically lower to `async` (or WasmGC CPS) when given an async callback.

| Function | Signature | Behavior |
| --- | --- | --- |
| `range` | `range(end: number) -> Range`<br>`range(start: number, end: number) -> Range`<br>`range(start: number, end: number, step: number) -> Range` | Constructs an immutable lazy half-open `[start, end)` `Range`. Defaults: `start = 0`, `step = 1`. Supports negative steps. Traps with `SplTrap::Panic` if `step == 0`. |
| `map` | `map[T, B, E](iter: Iterable[T], f: (T) -[E]-> B) -[E]-> Array[B]` | Pulls elements lazily from `iter`, applies `f`, and collects results into a new `Array[B]`. |
| `filter` | `filter[T, E](iter: Iterable[T], pred: (T) -[E]-> boolean) -[E]-> Array[T]` | Pulls elements lazily from `iter` and collects those for which `pred(el)` is `true`. |
| `reduce` | `reduce[T, U, E](iter: Iterable[T], init: U, f: (U, T) -[E]-> U) -[E]-> U` | Left-folds `iter` starting from `init` via `acc = f(acc, el)`. Total on empty iterables (returns `init`). Supports piping (`range(1, 6) \|> reduce(0, (a, b) => a + b)`). |
| `len` | `len[T](arr: Array[T]) -> number` | Returns the length of an array (also available as `arr.len()`, `str.len()`, `range.len()`, `map.len()`, `set.len()`). |

### 3.2 Constructors & Collections

| Function / Value | Signature | Description |
| --- | --- | --- |
| `Some(v)` / `None` | `T -> Option[T]` / `Option[Never]` | `Option` constructors. |
| `Ok(v)` / `Err(e)` | `T -> Result[T, Never]` / `E -> Result[Never, E]` | `Result` constructors. |
| `Map[K, V]()` | `() -> Map[K, V]` | Allocates an empty typed `Map`. |
| `Set[T]()` | `() -> Set[T]` | Allocates an empty typed `Set`. |
| `JsRef(raw)` | `(T) -> JsRef[T]` | Wraps a JS value in an opaque zero-copy handle. |

### 3.3 Checked Finite Arithmetic

Non-trapping arithmetic returning `Option[number]` (`None` on division by zero, `NaN`, or `±Infinity`):

- `checked_add(a: number, b: number) -> Option[number]`
- `checked_sub(a: number, b: number) -> Option[number]`
- `checked_mul(a: number, b: number) -> Option[number]`
- `checked_div(a: number, b: number) -> Option[number]`
- `checked_rem(a: number, b: number) -> Option[number]`
- `checked_pow(a: number, b: number) -> Option[number]`
- `checked_sqrt(x: number) -> Option[number]`

### 3.4 JSON, Reflection & FFI

| Function | Signature | Description |
| --- | --- | --- |
| `json_parse` | `(s: string) -> Result[Object, Error]` | Parses strict finite JSON into validated SPL values. |
| `json_stringify` | `(v: Object) -> Result[string, Error]` | Serializes an SPL value to a JSON string. |
| `meta[T]()` | `() -> TypeInfo` | Returns the reified runtime `TypeInfo` descriptor for static type `T`. |
| `materialize[T](val)` | `(val: Object) -> Result[T, Error]` | Zero-effect sound type-directed validation & instantiation of `T` from dynamic SPL values (`Map`/`Array`/primitives). |
| `ref_eq(a, b)` | `(a: Object, b: Object) -> boolean` | Exact reference identity check (cycle-safe, non-recursive). |
| `from_js[T](raw)` | `(raw: JsValue) -> Result[T, FfiError]` | Validates and cycle-safely deep-clones an untyped JS value into SPL type `T`. |
| `to_js(v)` | `(v: Object) -> JsValue` | Cycle-safely deep-clones an SPL value into a plain JS value. |

### 3.5 Assertions & Traps

| Function | Signature | Description |
| --- | --- | --- |
| `panic` | `(msg: string) -> Never` | Immediately aborts execution with `SplTrap::Panic`. |
| `assert` | `(cond: boolean, msg?: string) -> Null` | Traps with `SplTrap::Panic` if `cond` is `false`. |
| `assert_eq` | `(a: T, b: T, msg?: string) -> Null` | Traps with `SplTrap::Panic` if `!splEq(a, b)`. |

---

## 4. Built-in Methods (by Receiver Type)

### 4.1 `Object` (Every Value, Including Primitives)

- `.meta() -> TypeInfo` — Runtime type descriptor.
- `.type_name() -> string` — Canonical type name string.
- `.to_string() -> string` — Human-readable string representation.
- `.to[U]() -> U` — Infallible conversion (`.to[string]()`, identity).
- `.try_to[U]() -> Result[U, Error]` — Fallible conversion (`.try_to[number]()`, `.try_to[bigint]()`).
- `.to_js() -> JsValue` — Convert to plain JS value.
- `.get_field(name: string) -> Option[Object]` — Sound read-only declared field lookup on `Struct` / `Record` (never leaks JS prototypes).
- `.field_entries() -> Array[(string, Object)]` — Declared `(name, value)` pairs in declaration order for `Struct` / `Record`.
- `.elements() -> Option[Array[Object]]` — Fresh shallow snapshot of elements for `Array`, `Tuple`, `Set`, or `Range` (preserves invariance).
- `.map_entries() -> Option[Array[(Object, Object)]]` — Fresh shallow snapshot of `(key, value)` pairs for `Map`.
- `.enum_info() -> Option[{ tag: string, payload_kind: string, values: Array[Object], fields: Array[(string, Object)] }]` — Read-only `Enum` tag and payload reflection.

### 4.2 `Numeric` (`number`, `bigint`) & `number`

- **All `Numeric`**: `.is_zero() -> boolean`, `.sign() -> number` (`-1`, `0`, `1`), `.abs() -> Self`.
- **`number` math**: `.floor() -> number`, `.ceil() -> number`, `.round() -> number`, `.sqrt() -> number` (traps if `< 0`).
- **`number` checked**: `.checked_add(b)`, `.checked_sub(b)`, `.checked_mul(b)`, `.checked_div(b)`, `.checked_rem(b)`, `.checked_pow(b)`, `.checked_sqrt()` → `Option[number]`.

### 4.3 `string`

- `.len() -> number`
- `.trim() -> string`, `.to_upper() -> string`, `.to_lower() -> string`
- `.split(sep: string) -> Array[string]`
- `.contains(sub: string) -> boolean`, `.starts_with(prefix: string) -> boolean`, `.ends_with(suffix: string) -> boolean`
- Indexing: `s[i] -> Option[string]`
- Plus all `Iterable[string]` methods (`.iter()`, `.to_array()`, `.map()`, `.filter()`, `.reduce()`).

### 4.4 `Array[T]` & `ReadonlyArray[T]`

- `Array[T]` (mutable, invariant):
  - `.len() -> number`
  - `.push(v: T) -> Null`
  - `.pop() -> Option[T]`
  - `.get(i: number) -> Option[T]` (same as `arr[i]`)
  - `.set(i: number, v: T) -> Result[Null, BoundsError]` (`arr[i] = v;` traps on OOB)
  - `.freeze() -> ReadonlyArray[T]` (allocates an isolated frozen shallow copy)
  - Plus all `Iterable[T]` methods (`.iter()`, `.to_array()`, `.map()`, `.filter()`, `.reduce()`).
- `ReadonlyArray[T]` (immutable, covariant):
  - `.len() -> number`
  - `.get(i: number) -> Option[T]` (same as `ro[i]`)
  - Plus all `Iterable[T]` methods (`.iter()`, `.to_array()`, `.map()`, `.filter()`, `.reduce()`).

### 4.4b Formal Verification Intrinsics (`VERIFICATION_SPEC.md`)

- `assert(cond: boolean) -> Null` — Checked statically as a VC by `spl verify` and at runtime (`SplTrap::ContractViolation`).
- `assume(cond: boolean) -> Null` — Introduces an unchecked hypothesis in `spl verify` (flagged in `spl audit` and rejected by `--strict`) and checks at runtime (`SplTrap::ContractViolation`).
- `old(expr)` — Valid only inside `ensures` and loop `invariant` clauses; evaluates `expr` in function-entry pre-state.
- `forall x in domain => pred` / `exists x in domain => pred` — Domain-bounded quantifiers over `Range`, `Array[T]`, or `ReadonlyArray[T]`, verifiable via SMT and executable at runtime.

### 4.5 `Range`

- Fields (read-only): `.start: number`, `.end: number`, `.step: number`
- `.len() -> number` — Exact element count computed in O(1) without allocation.
- Plus all `Iterable[number]` methods (`.iter()`, `.to_array()`, `.map()`, `.filter()`, `.reduce()`).

### 4.6 `Iterable[T]` (All Built-in & Custom Iterables)

Available on `Array[T]`, `Range`, `Set[T]`, `Map[K, V]`, `string`, and every user `struct`/`enum` with `impl Iterable[T]`:

- `.iter() -> () -> Option[T]` — Returns a fresh pull cursor closure.
- `.to_array() -> Array[T]` — Materializes all remaining elements into an `Array[T]`.
- `.map(f: (T) -[E]-> B) -[E]-> Array[B]` — Maps elements (effect-polymorphic, auto-async).
- `.filter(pred: (T) -[E]-> boolean) -[E]-> Array[T]` — Filters elements (effect-polymorphic, auto-async).
- `.reduce(init: U, f: (U, T) -[E]-> U) -[E]-> U` — Left-folds elements (effect-polymorphic, auto-async).

### 4.7 `Option[T]` & `Result[T, E]`

- `Option[T]`: `.is_some() -> boolean`, `.is_none() -> boolean`, `.unwrap_or(fallback: T) -> T`
- `Result[T, E]`: `.is_ok() -> boolean`, `.is_err() -> boolean`, `.unwrap_or(fallback: T) -> T`

### 4.8 `Map[K, V]` & `Set[T]`

- `Map[K, V]`: `.get(k: K) -> Option[V]`, `.set(k: K, v: V) -> Null`, `.has(k: K) -> boolean`, `.len() -> number`, indexing `m[k] -> Option[V]` / `m[k] = v;`, plus `Iterable[(K, V)]` methods.
- `Set[T]`: `.add(v: T) -> Null`, `.has(v: T) -> boolean`, `.len() -> number`, plus `Iterable[T]` methods.

### 4.9 `TypeInfo`

- `.name: string`, `.module: string`, `.kind: string`, `.typeArgs: Array[Object]`, `.fields: Array[FieldInfo]`, `.variants: Array[Object]`, `.constructors: Array[ConstructorInfo]`
- `.construct(args: Array[Object]) -> Result[Object, ConstructError]` — Type-checked dynamic instantiation.

---

## 5. Built-in Core Effects

All effects are inferred automatically from function bodies, audited by `spl audit`, denied by default inside `test "..." { ... }` blocks, and locally mockable via `with_effects { ... } { ... }`.

### 5.1 Synchronous Core Effects

| Effect | Operations |
| --- | --- |
| `env` | `env.get(key: string) -> Option[string]` |
| `clock` | `clock.now_ms() -> number` |
| `rand` | `rand.next() -> number` (uniform in `[0, 1)`) |
| `io` | `io.println(msg: string) -> Null` |
| `ffi` | Synchronous `extern fn ...` calls (`Result[T, Error]`) |

### 5.2 Asynchronous Core Effects (Auto-Async Lowered)

Using any async effect automatically lowers the enclosing function (and callers) to `async` in JS or zero-flag CPS Promises in WasmGC.

| Effect | Operations |
| --- | --- |
| `fs` | `fs.read_file(path: string) -> Result[string, Error]`<br>`fs.write_file(path: string, content: string) -> Result[Null, Error]`<br>`fs.exists(path: string) -> boolean` |
| `net` | `net.fetch(url: string) -> Result[{ status: number, body: string }, Error]`<br>`net.request(req: { method: string, url: string, headers: Array[Header], body: Option[string] }) -> Result[HttpResponse, Error]`<br>`net.get(url, headers) -> Result[HttpResponse, Error]`<br>`net.post(url, headers, body) -> Result[HttpResponse, Error]`<br>`net.put(url, headers, body) -> Result[HttpResponse, Error]`<br>`net.patch(url, headers, body) -> Result[HttpResponse, Error]`<br>`net.delete(url, headers) -> Result[HttpResponse, Error]`<br>`net.head(url, headers) -> Result[HttpResponse, Error]`<br>`net.options(url, headers) -> Result[HttpResponse, Error]`<br>`net.trace(url, headers) -> Result[HttpResponse, Error]`<br>*(where `Header = { name: string, value: string }` and `HttpResponse = { status: number, body: string, headers: Array[Header] }`)* |
| `proc` | `proc.run(cmd: string, args: Array[string]) -> Result[{ code: number, stdout: string, stderr: string }, Error]` |
| `ffi_async` | Asynchronous `async extern fn ...` calls (`Result[T, Error]`) |

---

## 6. Runtime Traps (`SplTrap`)

Traps represent unrecoverable contract or arithmetic violations and cannot be caught inside normal SPL functions:

| Trap Code | Trigger |
| --- | --- |
| `DivisionByZero` | `/` or `%` with divisor `0` / `0n` |
| `NonFiniteNumber` | Arithmetic producing `NaN` or `±Infinity` (e.g., `sqrt(-1)`, overflow) |
| `IndexOutOfBounds` | Statement assignment `arr[i] = v;` with invalid/out-of-bounds index |
| `UnmockedEffect` | Invoking an effect operation with no handler in current `__fx` (including unmocked test effects) |
| `ContractViolation` | Failing `assert`, `assume`, struct `invariant`, or runtime contract check |
| `Panic` | Explicit `panic(msg)`, failing `assert_eq`, or `range(..., 0)` with zero step |
| `InternalInvariant` | Unreachable match fallback or invalid internal runtime dispatch |
