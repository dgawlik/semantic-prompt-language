# SPL v6 Language Specification

> **Status**: Specification (v6 — Clean-slate redesign replacing SPL v5)  
> **Compilation Target**: TypeScript / JavaScript (ESM, Node.js / Bun / Browser)  
> **Core Guarantee**: 100% sound static type system and safe core runtime with zero undefined/type-confusion leaks across SPL and JS/TS FFI boundaries.

---

## 1. Design Principles & Scope

1. **Clean-Slate Redesign**: SPL v6 replaces SPL v5 in this repository. It compiles to idiomatic TypeScript/JavaScript (with generated `.d.ts` declarations) rather than relying on a standalone VM.
2. **100% Sound Core Runtime**: Well-typed SPL programs cannot exhibit type confusion, unguarded `null`/`undefined` dereferences, out-of-bounds `undefined` reads, `NaN`/`Infinity` corruption, or FFI-induced type violations.
3. **Minimal, LLM-Friendly Syntax**: Brace-based, regular, low-ambiguity grammar with flat binary operators (no hidden precedence traps), expression-oriented blocks, UFCS, and exhaustive pattern matching.
4. **Seamless TS/JS Interop**: Primitives map directly to native JS primitives; generic functions compile to single, unmangled JS functions via uniform runtime dispatch; the standard library is implemented as thin, sound shims over JS/TS natives.
5. **Compiler-Inferred, Mockable Side Effects**: Effects are inferred automatically from function bodies (including automatic `async` lowering) and threaded via an implicit capability context that tests can mock locally without global monkey-patching.

---

## 2. Type System Foundation

### 2.1 Algebraic Subtyping (MLsub / Simple-sub)

SPL uses **Algebraic Subtyping** (global principal type inference via biunification) over a bounded distributive type lattice:

- **Top Type (`Object`, $\top$)**: Every type `T` satisfies `T <: Object`.
- **Bottom Type (`Never`, $\bot$)**: Every type `T` satisfies `Never <: T`. `Never` is uninhabited and is the type of diverging expressions (`return`, `break`, `continue`, `panic`, infinite `loop` without `break`, and exhaustive empty `match`).
- **Structural Unions (`A | B`)**: Covariant least upper bound (join) in positive positions.
- **Structural Intersections (`A & B`)**: Contravariant greatest lower bound (meet) in negative positions.
- **Principal Inference**: Type annotations are optional on local bindings and private functions; the compiler infers principal types globally.

> **Relationship to Monomorphization**: Because Algebraic Subtyping permits values widened to `Object`, interfaces, and unions (e.g., `Array[Object]`, `number | string`), SPL uses **uniform runtime dispatch** (trait dictionaries, vtables, and reified `TypeDescriptor`s) as its semantic model. Monomorphization / devirtualization is permitted strictly as a semantics-preserving backend optimization.

### 2.2 Built-in Types

#### Immutable Primitives (mapped directly to JS primitives)
| SPL Type | JS Representation | Notes |
| --- | --- | --- |
| `number` | `number` | **Strictly finite** IEEE-754 float64 (`Number.isFinite(x)`). `NaN` and `±Infinity` are forbidden; `-0` is normalized to `0`. |
| `string` | `string` | Immutable JS string. |
| `boolean` | `boolean` | `true` or `false`. |
| `bigint` | `bigint` | Arbitrary-precision signed integer. |
| `symbol` | `symbol` | Unique opaque identity token. |
| `Null` | `null` | Singleton unit type with sole value `null`. Not implicitly assignable to any other non-`Object` type. JS `undefined` does not exist in SPL. |

#### Composite, Nominal & Algebraic Types
- **Arrays (`Array[T]`)**: Mutable, homogeneous resizable sequence backed by JS `Array`. **Invariant** in `T`.
- **Nominal Structs (`struct Name[T...] { ... }`)**: Nominal product types with named mutable fields. Two distinct `struct` declarations are never interchangeable even if their fields match identically.
- **Structural / Row-Polymorphic Records (`{ a: T, b: U, .. }`)**: Structural product types supporting row polymorphism (width subtyping).
- **Tuples (`(A, B, ...)`)**: Anonymous fixed-length immutable algebraic product types. **Covariant** in each element type.
- **Algebraic Sum Types (`enum Name[T...] { VariantA(...), VariantB { ... } }`)**: Nominally tagged discriminated unions. Distinct from structural unions `A | B` so overlapping payloads (e.g., `Result[string, string]`) remain distinguishable via runtime tags. Variant payload fields are immutable (making `Option[T]` and `Result[T, E]` **covariant**; mutable state inside an enum is held via a mutable `struct` or `Array`).
- **Functions (`(A1, ..., An) -[E]-> R`)**: First-class callable objects. **Contravariant** in parameters `Ai`, **covariant** in return type `R`, and **covariant** in effect set `E`.

### 2.3 Built-in Interface Hierarchy

Everything in SPL—including primitives—participates in a single interface hierarchy rooted at `Object`:

```text
Object  (⊤ — meta(), type_name(), to_string())
├── Primitive  (immutable scalar values)
│   ├── Numeric  (is_zero(), sign(), abs())
│   │   ├── number
│   │   └── bigint
│   ├── string
│   ├── boolean
│   ├── symbol
│   └── Null
├── Callable  (function types)
└── Composite  (structured values)
    ├── Array[T]
    ├── Record  (nominal structs & structural records)
    ├── Tuple
    └── Enum  (nominal ADT instances)
```

- **Soundness Rule for Interface Methods**: Methods on `Object` and supertypes must not place `Self` in contravariant argument positions. Binary operations (`+`, `==`, `<`) and conversions (`From`, `To`) belong to **traits**, not `Object`.

### 2.4 Nominal Types & Row Polymorphism

- **Nominal-to-Row Compatibility**: Any nominal `struct` automatically satisfies a structural row constraint `{ field: T, .. }` if it possesses those fields with compatible variance.
- **Nominal Isolation**: A structural record `{ name: string }` is **not** assignable to `struct User { name: string }`, and `struct Admin { name: string }` is **not** assignable to `User`.
- **Closed Object Shapes**: Once constructed, an object's field set is fixed—fields cannot be dynamically deleted or added through a narrower supertype view. This guarantees that width subtyping `{ a: number, b: string } <: { a: number }` never corrupts hidden fields.

### 2.5 Mutability, Variance & Soundness Rules

1. **Mutable-by-Default**: Variable bindings, `struct` fields, structural record fields, and `Array[T]` elements are mutable by default. Primitives, tuples, and ADT variant payloads are immutable values.
2. **Field Polarity (Invariance on Write, Covariance on Read)**:
   - Under Algebraic Subtyping, each mutable field `f: T` has a covariant read capability (`out T`) and a contravariant write capability (`in T`).
   - A function that only **reads** `r.f` infers `{ readonly f: α, .. }` (covariant, allowing `User` where `{ readonly name: Object, .. }` is expected).
   - A function that **writes** `r.f = v` infers `{ mut f: α, .. }` (invariant, forbidding `{ mut score: number }` from widening to `{ mut score: Object }`).
3. **Invariant Arrays**: `Array[T]` is strictly invariant in `T`. `Array[number]` is never a subtype of `Array[Object]`.
4. **Value Restriction**: Mutable allocations (`[]`, struct/record literals, and function calls returning mutable values) are **not** polymorphically generalized at `let` bindings; their type variables remain monomorphic until resolved by concrete usage (or explicit type annotation). This prevents the ML unsoundness bug (`let xs = []; xs.push(1); let s: string = xs[0]`).
5. **Isorecursive Nominal Types**: Recursive `struct` and `enum` definitions are valid and unfolded at nominal constructor/pattern-match boundaries, ensuring decidable subtyping. Unguarded cyclic `type` aliases (`type Loop = Loop`) are compile errors.
6. **Closures**: Closures capture mutable bindings by reference. Capturing/mutating local variables is heap mutation (not an external I/O effect) and respects the Value Restriction.

---

## 3. Traits, Conversions & Operators

### 3.1 Uniform Runtime Dispatch & Coherence

- **Traits & Associated Types**: Traits may declare methods (with an implicit `Self` type) and associated types (e.g., `type Err;`).
- **Trait Dictionaries**: Generic functions constrained by traits receive implicit runtime trait dictionaries (and reified `TypeDescriptor`s when needed). No type-based name mangling is required.
- **Binary Trait Rule**: Binary traits (`Add`, `Eq`, `Ord`, etc.) require operands of a matching concrete type (or a common trait-implementing type). Un-narrowed unions such as `(number | string) + (number | string)` are compile-time errors until narrowed with `match`.
- **Coherence & Orphan Rules**:
  - A trait `impl Trait for Type` is legal **only** in the module that defines `Trait` or the module that defines `Type`.
  - Built-in trait implementations on primitive and standard types are **sealed** and cannot be overridden globally.
  - Overlapping or duplicate implementations are compile-time errors.

### 3.2 Conversions (`From`, `To`, `TryFrom`, `TryTo`)

All type conversions are explicit via traits—there are **no** implicit numeric or string coercions:

- **Infallible Conversions**:
  - `trait From[T] { fn from(value: T) -> Self }`
  - `trait To[U] { fn to(self) -> U }` — automatically provided via a blanket implementation for all `T, U` where `U: From[T]`. Users implement `From[T]` only, preventing conflicting `From`/`To` pairs.
  - Default built-in `From` impls include: `string: From[number]`, `string: From[boolean]`, `string: From[bigint]`, `string: From[Null]`, `From[T] for T` (reflexive identity).
- **Fallible Conversions**:
  - `trait TryFrom[T] { type Err; fn try_from(value: T) -> Result[Self, Self.Err] }`
  - `trait TryTo[U] { type Err; fn try_to(self) -> Result[U, Self.Err] }` — blanket-implemented from `TryFrom[T]` (and every `From[T]` automatically provides `TryFrom[T]` with `Err = Never`).
  - Default built-in `TryFrom` impls include: `number: TryFrom[string]`, `bigint: TryFrom[string]`, `number: TryFrom[bigint]` (fails on precision loss / non-finite overflow), `bigint: TryFrom[number]` (fails on non-integer `number`).

### 3.3 Flat Operators & Operator Traits

#### Flat Operator Precedence (Pony/Pyret Rule)
To eliminate operator-precedence bugs for both humans and LLMs:
1. **No Implicit Mixed Precedence**: Mixing two different binary operators in the same unparenthesized expression is a **compile-time error**.
   - Invalid: `1 + 2 * 3`, `a + b == c`, `x < 10 and y > 0`
   - Valid: `1 + (2 * 3)`, `(a + b) == c`, `(x < 10) and (y > 0)`
2. **Same-Operator Chaining**:
   - Associative/arithmetic/bitwise/logical operators chain left-to-right when repeated: `a + b + c` ≡ `(a + b) + c`; `a and b and c` ≡ `(a and b) and c`; `x |> f |> g` ≡ `g(f(x))`.
   - **Comparison operators (`==`, `!=`, `<`, `<=`, `>`, `>=`) are non-associative**: chaining like `a < b < c` or `a == b == c` is a compile-time error.
3. **Unary & Postfix Binding**:
   - Postfix operators (`.field`, `.method()`, `[i]`, `?`) bind tighter than unary operators (`-x`, `!x`, `~x`), which bind tighter than binary operators (`-a + -b` is valid).
   - Assignment (`=`) is a statement, not a binary expression operator (`x = a + b` needs no outer parens).

#### Operator-to-Trait Mapping
Every operator maps to a standard trait overridable for user types (except short-circuiting boolean control flow):

| Category | Operator(s) | Trait / Mechanism | Notes |
| --- | --- | --- | --- |
| Arithmetic | `+`, `-`, `*`, `/`, `%`, `**` | `Add`, `Sub`, `Mul`, `Div`, `Rem`, `Pow` | `string` implements `Add` (concat). `/`, `%` on `0` and non-finite `number` results trap (use `.checked_*` for `Option`). |
| Unary | `-x`, `!x`, `~x` | `Neg`, `Not`, `BitNot` | |
| Bitwise | `&`, `\|`, `^`, `<<`, `>>`, `>>>` | `BitAnd`, `BitOr`, `BitXor`, `Shl`, `Shr`, `Ushr` | On `bigint` and safe 32-bit `number` bit ops. |
| Equality | `==`, `!=` | `Eq` (`fn eq(self, other: Self) -> boolean`) | `!=` is derived as `!self.eq(other)` and cannot contradict `==`. |
| Ordering | `<`, `<=`, `>`, `>=` | `Ord: Eq` (`fn cmp(self, other: Self) -> Ordering`) | All four operators derive from `cmp`, guaranteeing total-order consistency. |
| Indexing | `x[i]`, `x[i] = v` | `Index[K, V]` (`get -> Option[V]`), `IndexSet[K, V]` (`set -> Result[Null, BoundsError]`) | Read `x[i]` always returns `Option[V]`. Statement `x[i] = v;` unwraps `set` and traps on `Err`; call `x.set(i, v)` directly for fallible `Result` handling. |
| Short-Circuit Logic | `and`, `or` | Built-in control flow on `boolean` | Lazy RHS evaluation; enables flow-sensitive type narrowing (e.g., `(x != null) and ...`). Not an eager trait method. |
| Propagation | `expr?` | Built-in on `Option[T]` / `Result[T, E]` | Early-returns `None` / `Err(e)` from enclosing function. |
| Pipe | `x \|> f(a)` | Syntactic desugaring to `f(x, a)` | Chains left-to-right; cannot mix unparenthesized with binary ops. |

### 3.4 Iteration Protocol (`Iterable[T]`), `Range` & `reduce`

SPL provides a built-in, pull-based, lazy iteration trait backed uniformly by both the ESM JS and native WasmGC backends:

```spl
trait Iterable[T] {
  fn iter(self) -> () -> Option[T];
}
```

- **Protocol**: Calling `x.iter()` returns a fresh pull-based cursor closure `() -> Option[T]`. Each call yields `Some(item)` until exhausted, after which it yields `None`. Because each `.iter()` creates an independent cursor, iterables remain safely re-iterable and O(1)-memory lazy.
- **Sealed Built-in Implementations**:
  - `Array[T]: Iterable[T]` (elements in index order)
  - `Range: Iterable[number]` (half-open lazy numeric sequence)
  - `Set[T]: Iterable[T]` (elements in insertion order)
  - `Map[K, V]: Iterable[(K, V)]` (key/value 2-tuples in insertion order)
  - `string: Iterable[string]` (single-character UTF-16 code-unit strings in index order)
- **User Implementations**: Nominal `struct` and `enum` types may implement `impl Iterable[T] for MyType { fn iter(self) -> () -> Option[T] { ... } }`, subject to standard coherence and orphan rules (§3.1).
- **Unified Language & HOF Integration**:
  - `for x in iter { ... }` accepts any `Iterable[T]` (pulling lazily; `break` stops pulling immediately; supports async loop bodies via automatic async / WasmGC CPS lowering).
  - Built-in HOFs & methods work uniformly on any `Iterable[T]` and are effect-polymorphic (auto-lowering to async when given an async callback):
    - `map(iter, f)` / `iter.map(f) -> Array[B]`
    - `filter(iter, f)` / `iter.filter(f) -> Array[T]`
    - `reduce(iter, init, f)` / `iter.reduce(init, f) -> U` (explicit accumulator `init: U`, total on empty iterables)
    - `iter.to_array() -> Array[T]`
- **Built-in `range(...)` & `Range`**:
  - `range(end)` ≡ `range(0, end, 1)`
  - `range(start, end)` ≡ `range(start, end, 1)`
  - `range(start, end, step)` produces an immutable lazy `Range` (`{ readonly start: number, readonly end: number, readonly step: number }`) yielding `start + step * k` while `< end` (if `step > 0`) or `> end` (if `step < 0`).
  - `step == 0` traps immediately with `SplTrap::Panic` to prevent non-termination.
  - Exposes `.start`, `.end`, `.step`, `.len() -> number`, `.iter()`, `.to_array()`, `.map()`, `.filter()`, `.reduce()`, and structural `Eq`.

---

## 4. Syntax, Expressions, UFCS & Pattern Matching

### 4.1 Minimal Grammar Overview

SPL uses a minimal, brace-delimited, Rust/TypeScript-familiar syntax:

```spl
module orders;

import std::fs;

struct Order {
  id: string,
  total: number,
}

enum PaymentStatus {
  Pending,
  Paid(number),
  Failed { reason: string },
}

trait Summarizable {
  fn summary(self) -> string;
}

impl Summarizable for Order {
  fn summary(self) -> string {
    `Order ${self.id}: ${self.total.to[string]()}`
  }
}

pub fn describe(status: PaymentStatus) -> string {
  match status {
    PaymentStatus::Pending => "pending",
    PaymentStatus::Paid(amount) => `paid ${amount.to[string]()}`,
    PaymentStatus::Failed { reason } => `failed: ${reason}`,
  }
}
```

### 4.2 Block Expressions

- Every `{ ... }` block is an expression.
- If the final item in a block is an expression without a trailing `;`, the block evaluates to that expression's value and type.
- If a block is empty or ends with a statement (including an expression terminated with `;`), the block evaluates to `null` of type `Null`.
- `if cond { a } else { b }` is an expression whose type is the union `Type(a) | Type(b)` (or `Type(a) | Null` if `else` is omitted).

### 4.3 Uniform Function Call Syntax (UFCS)

`x.foo(a, b)` is resolved deterministically in the following strict priority order:
1. **Inherent / Interface / Trait Method**: Look up method `foo` on the static type (or implemented interfaces/in-scope traits) of `x`.
2. **Free Function in Scope (UFCS)**: Look up function `foo` in lexical/imported scope and desugar to `foo(x, a, b)`.

**Disambiguation & Error Rules**:
- Calling a **closure stored in a field** requires explicit parentheses: `(x.foo)(a, b)`. Fields never silently shadow methods or UFCS functions.
- If two traits in scope both define `foo` for `x`, or two imports define free function `foo`, resolution is a **compile-time ambiguity error**, resolved explicitly via `Trait::foo(x, a, b)` or `mod::foo(x, a, b)`.

### 4.4 Exhaustive Pattern Matching

`match expr { arm1, arm2, ... }` is an expression supporting:
- Nominal ADT constructors (`Option::Some(v)`, `PaymentStatus::Failed { reason }`)
- Structural union / type patterns (`n: number => ...`, `s: string => ...`, `null => ...`)
- Literal patterns (`0`, `"ok"`, `true`, `false`, `1n`)
- Structural record & tuple destructuring (`{ name, age } => ...`, `(a, b) => ...`)
- Or-patterns (`1 | 2 | 3 => ...`), binding wildcards (`_`), and guards (`n: number if n > 0 => ...`)

**Compile-Time Guarantees**:
1. **Exhaustiveness**: Every possible runtime inhabitant of the scrutinee's static type must be covered; otherwise compilation fails with the exact missing witness(es).
2. **Guards Do Not Satisfy Exhaustiveness**: Arms with `if` guards are assumed potentially false when checking exhaustiveness.
3. **Unreachable Arms**: Any arm shadowed by earlier unguarded arms is a compile-time error.
4. **Flow-Sensitive Narrowing**: `match` arms and `if` checks (`x is Type`, `x != null`) refine the local variable's type within the dominated branch.

---

## 5. Side Effects, Async Lowering & Test Mocking

### 5.1 Effect Algebra & Inference

- **Built-in Core Effects**:
  - **Synchronous effects**: `env` (environment variables), `clock` (wall/monotonic time), `rand` (randomness), `io` (console/stdout/stderr), `ffi` (synchronous JS interop).
  - **Asynchronous effects**: `net` (HTTP/sockets), `fs` (filesystem), `proc` (child processes), `ffi_async` (Promise-returning JS interop).
- **User-Defined Effect Traits**: Users may declare custom effect interfaces via `effect MyService { ... }` or `async effect RemoteDb { ... }`.
- **Body Inference**: The compiler automatically infers the minimal effect set `E` of every function body as the union of all effects performed directly or transitively.
- **Effect Polymorphism**: Higher-order functions infer an effect variable `E`:
  ```spl
  fn map[A, B, E](items: Array[A], f: (A) -[E]-> B) -[E]-> Array[B]
  ```
  Passing a pure callback yields a pure call; passing a `fs` callback propagates `fs`.
- **Public Boundary Auditing**: Private functions rely purely on inference. Exported `pub fn` signatures may optionally declare an explicit effect cap (`pub fn run() -[fs, net]-> Result[...]`); if declared, the compiler rejects bodies that exceed the declared set. Build outputs also emit an inferred effect manifest for security auditing.

### 5.2 Automatic `async` Lowering

SPL has **no manual `async`/`await` coloring** in user code:
- Any function whose inferred effect set contains an async effect compiles to a JS `async function`, and calls to it automatically emit `await`.
- Any function with only sync effects (or pure) compiles to a synchronous JS `function`.
- **Effect-Polymorphic HOF Lowering**: An effect-polymorphic function like `map` compiles to a synchronous JS function `map` plus an async companion `map$async` (emitted whenever called with an async callback or exported as `pub`). Call sites statically select `map` or `await map$async` based on whether the callback's inferred effects include an async effect. This preserves exact, un-wrapped synchronous return types in TS/JS interop.

### 5.3 Scoped Effect Context & Test Mocking

- Every effectful function receives a compiler-threaded implicit effect context parameter (`__fx`) containing handler implementations for the active effect capabilities.
- Pure functions receive **no** `__fx` parameter.
- **Scoped Mocking in Tests**: Tests (and sandboxed runners) override any subset of effects lexically and concurrency-safely via `with_effects`:
  ```spl
  test "reads config without touching disk" {
    with_effects {
      fs: MockFs { files: { "/app.cfg": "port=8080" } },
      clock: FixedClock { now_ms: 1700000000000 },
    } {
      let cfg = load_config("/app.cfg")?;
      assert_eq(cfg.port, 8080);
    }
  }
  ```
- Unmocked effects inside a `test` block are **denied by default** (failing at compile time or via test policy) unless explicitly mocked or permitted by the test harness.

---

## 6. Runtime Safety, Traps & Error Model

1. **Recoverable Errors**: Represented explicitly via `Option[T]` and `Result[T, E]` with `?` early-return propagation. SPL has no untyped `try`/`throw` exception control flow.
2. **Safe Indexing**: `arr[i]` returns `Option[T]` (`None` for out-of-bounds or non-integer/negative indices), preventing nested-null ambiguity on `Array[Null]` or `Array[number | null]`. Fallible writes use `arr.set(i, v) -> Result[Null, BoundsError]`, while statement syntax `arr[i] = v;` traps with `SplTrap::IndexOutOfBounds` if `set` fails (so bounds errors can never be silently discarded).
3. **Finite `number` Safety**:
   - Every arithmetic operation on `number` validates `Number.isFinite(res)` and normalizes `-0` to `0`.
   - Integer/float division or remainder by `0`, or any operation producing `NaN` or `±Infinity`, raises a structured **`SplTrap`** (`DivisionByZero`, `NonFiniteNumber`).
   - Non-trapping alternatives (`checked_add`, `checked_sub`, `checked_mul`, `checked_div`, `checked_rem`, `checked_pow`) return `Option[number]` / `Option[bigint]`.
4. **Trap Semantics**: `SplTrap` (arithmetic faults, explicit `panic(msg)`, internal invariant failure) aborts the current execution cleanly. Traps are **uncatchable** inside normal SPL functions and may only be intercepted at top-level host/test-runner boundaries.

---

## 7. Runtime Reflection & Metadata

Every value in SPL—including primitives, arrays, records, structs, enums, and functions—exposes a uniform runtime metadata interface via `x.meta() -> TypeInfo` and `meta[T]() -> TypeInfo`:

### 7.1 Zero-Wrapper Representation
- **Primitives**: Resolved via fast `typeof x` (and `x === null`) dispatch to frozen singleton `TypeDescriptor` objects. Zero boxing overhead.
- **SPL-Allocated Composites (Nominal Structs, Enums, Structural Records, Arrays, Tuples)**: Carry a **non-enumerable `Symbol` property** `obj[SPL_META]` referencing their frozen `TypeDescriptor`. Non-enumerable symbols are invisible to `JSON.stringify`, `Object.keys`, `for..in`, and JS array iteration, preserving seamless JS interop.
- **Generic Functions**: Reified `TypeDescriptor` arguments (`__type_T`) are passed implicitly whenever a generic function inspects `meta[T]()` or constructs generic containers (`Array[T]`), ensuring even an empty `Array[User]` knows its exact element type `User` at runtime.

### 7.2 `TypeInfo` Capabilities
Querying `meta()` returns an immutable `TypeInfo` descriptor exposing:
- **Type Identity**: `name: string`, `module: string`, `kind: TypeKind` (`Primitive | Struct | Record | Enum | Tuple | Array | Function | Union | Interface`), and generic `type_args: Array[TypeInfo]`.
- **Fields**: `fields: Array[FieldInfo]` where each entry exposes `name: string`, `type_info: TypeInfo`, and `mutable: boolean`.
- **Variants (for Enums)**: `variants: Array[VariantInfo]` with variant tag name and payload descriptors.
- **Constructors**: `constructors: Array[ConstructorInfo]` exposing constructor name, parameter names/types, and a **type-checked dynamic invoker**:
  ```spl
  ctor.construct(args: Array[Object]) -> Result[Object, ConstructError]
  ```
  `construct` validates every argument against the constructor's runtime `TypeDescriptor`s before allocating the value, keeping dynamic reflection 100% sound.

### 7.3 Sound Read-Only Value Inspection & Type-Directed Materialization
To enable zero-effect generic serializers/deserializers (such as `std/yaml`) across both JS and WasmGC without compromising type soundness:
- **Read-Only Field & Container Inspection (on `Object`)**:
  - `x.get_field(name: string) -> Option[Object]` and `x.field_entries() -> Array[(string, Object)]` inspect **only** declared `SPL_META.fields` on `Struct` and `Record` values (never JS prototype properties).
  - `x.elements() -> Option[Array[Object]]` and `x.map_entries() -> Option[Array[(Object, Object)]]` return **fresh shallow snapshots**, preserving strict `Array[T]` / `Set[T]` / `Map[K, V]` invariance.
  - `x.enum_info() -> Option[{ tag: string, payload_kind: string, values: Array[Object], fields: Array[(string, Object)] }]` inspects nominal `Enum` instances.
  - `ref_eq(a: Object, b: Object) -> boolean` tests exact reference identity without recursing (enabling cycle detection).
- **Type-Directed Materialization (`materialize[T](val: Object) -> Result[T, Error]`)**: Pure, zero-effect recursive validation and instantiation of any static type `T` from dynamic SPL values (`null | boolean | number | string | bigint | Array[Object] | Map[string, Object]`), stamping exact invariant descriptors, defaulting omitted `Option[U]` fields to `None`, rejecting unknown fields, and supporting externally-tagged `Enum`s.

---

## 8. TypeScript / JavaScript Interop & Standard Library

### 8.1 FFI Boundary (`FromJs` & `ToJs`)

All data crossing between untyped JS/TS and SPL passes through the `FromJs` and `ToJs` traits (written as constraint `T: FromJs` / `T: ToJs`):

```spl
trait FromJs {
  fn from_js(value: JsValue) -> Result[Self, FfiError];
}

trait ToJs {
  fn to_js(self) -> JsValue;
}
```

- **Runtime Validation**: `FromJs[T]` recursively validates the runtime JS shape, rejects `undefined` (unless explicitly mapped), rejects `NaN`/`±Infinity` for `number`, verifies nominal/structural fields, and attaches `[SPL_META]` descriptors.
- **FFI Aliasing Protection (Cycle-Safe Deep Cloning)**: To prevent external JS from mutating an SPL-validated `Array[T]` or `struct` after crossing the boundary, `FromJs[T]` and `ToJs[T]` perform **iterative, memoized deep-cloning** (tracking visited references via `Map`/`WeakMap`) for mutable containers. Cyclic object graphs are preserved safely without stack overflow.
- **Zero-Copy External Handles (`JsRef[T]`)**: When zero-copy interop with a stateful JS object (e.g., DOM node, stream, DB client) is required, code uses an opaque `JsRef[T]` handle whose operations execute through FFI-marked (`ffi` / `ffi_async`) bindings with boundary validation on inputs/outputs.
- **Exported Function Wrappers**: Every SPL `pub fn` exported for direct JS/TS consumption compiles with a generated FFI entry wrapper that validates incoming JS arguments via `FromJs` (throwing a typed `SplFfiError` to JS on contract violation) and converts return values via `ToJs`. Internal SPL-to-SPL calls bypass the wrapper directly.
- **JS Exceptions**: Calling an external JS function that throws is caught at the FFI boundary and surfaced to SPL as `Result::Err(FfiError)` (never escaping as an untyped JS exception into SPL core).

### 8.2 Standard Library Shims

The SPL standard library is implemented as thin, effect-annotated, type-safe shims over native JS/TS APIs:
- **Pure / Core**: `std::array`, `std::string`, `std::math` (finite-checked), `std::map` (over JS `Map`, invariant values, `get -> Option[V]`), `std::set` (over JS `Set`, invariant elements), `std::json` (strict finite JSON parse/stringify -> `Result`), `std::reflect`.
- **Effectful**: `std::fs` (`fs`), `std::net` (`net`), `std::proc` (`proc`), `std::env` (`env`), `std::clock` (`clock`), `std::rand` (`rand`), `std::io` (`io`).

---

## 9. Soundness Invariants & Corner-Case Verification Matrix

Every potential soundness hazard identified during specification review is mitigated by a normative rule:

| Corner Case / Paradox | Hazard if Unresolved | Normative Mitigation in SPL v6 |
| --- | --- | --- |
| Mutable `Array` covariance | `Array[number]` aliased as `Array[Object]` accepts `"str"` | `Array[T]` is strictly invariant (§2.5) |
| Mutable field covariance | `{ a: number }` widened to `{ a: Object }`, written `"str"` | Mutable fields are write-invariant (`in/out` polarity); read-only uses stay covariant (§2.5) |
| Width subtyping + field mutation | Deleting/overwriting hidden fields through narrower view | Object shapes are closed after construction (§2.4) |
| HM `let`-polymorphism + mutation | `let xs = []; xs.push(1); let s: string = xs[0]` | Value Restriction on mutable allocations (§2.5) |
| Subtyping vs. Monomorphization | Cannot monomorphize `Array[Object]` or `number \| string` | Uniform runtime dispatch (dictionaries/vtables/reified descriptors) (§2.1, §3.1) |
| Binary traits on unions | `(number \| string) + (number \| string)` mixes `1 + "a"` | Binary traits require matching concrete types; narrow unions first (§3.1) |
| Overlapping ADT payloads | `Result[string, string]` collapses if untagged | ADTs are nominally tagged variants, distinct from structural `A \| B` (§2.2) |
| Nested-null indexing ambiguity | `arr[i] -> T \| null` cannot distinguish OOB vs `null` element | `arr[i]` returns `Option[T]` (`Some(null)` vs `None`) (§6) |
| `NaN` / `Infinity` in JS `number` | `NaN == NaN` is `false`, breaking `Eq` & `Ord` | `number` is strictly finite; `-0` normalized; non-finite ops trap or use `checked_*` (§2.2, §6) |
| Short-circuiting `and`/`or` | Eager trait method evaluates RHS and breaks narrowing | `and`/`or` are built-in short-circuiting boolean control flow (§3.3) |
| Inconsistent `!=` or `<`/`>` overrides | User defines `a == b` and `a != b` both `true` | `!=` derives from `Eq::eq`; `<,<=,>,>=` derive from `Ord::cmp` (§3.3) |
| JS mutating FFI-shared arrays | JS pushes `"evil"` into validated `Array[number]` | Cycle-safe deep clone on `FromJs`/`ToJs`; opaque `JsRef[T]` for zero-copy handles (§8.1) |
| Cyclic mutable graphs on FFI clone | Infinite recursion / stack overflow | Iterative memoized graph cloning (`Map`/`WeakMap`) (§8.1) |
| Untrusted JS calling exported SPL fn | JS passes `undefined` to `pub fn f(n: number)` | Compiler-generated FFI validation wrapper on exported JS entry points (§8.1) |
| Effect-polymorphic HOF + JS `async` | Sync `map` forced to return `Promise`, or async callback unawaited | Dual sync/`$async` companion lowering for effect-polymorphic HOFs (§5.2) |
| Reflection on empty generic `Array[T]` | Raw JS `[]` erases `T` | Non-enumerable `[SPL_META]` Symbol + reified `TypeDescriptor` params (§7.1) |
| Match guards breaking exhaustiveness | Guarded arm treated as covering variant when guard is `false` | Guards are excluded from exhaustiveness coverage (§4.4) |
| Infinite recursive type unfolding | Biunification diverges on cyclic aliases | Isorecursive nominal types; unguarded cyclic aliases rejected (§2.5) |

---

## 10. Related Specifications

- **Runtime, Package Toolchain & Effect Auditor**: [RUNTIME.md](RUNTIME.md)
- **Native WebAssembly (WasmGC) Backend**: [WASM_SPEC.md](WASM_SPEC.md)
- **Formal Verification, `readonly struct` & `ReadonlyArray[T]`**: [VERIFICATION_SPEC.md](VERIFICATION_SPEC.md)
