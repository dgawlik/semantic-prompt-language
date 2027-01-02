# `std/yaml` Specification (SPL v6)

> **Package**: `std/yaml` (`kind = "lib"`, pure SPL, **zero effects**)  
> **Target Backends**: ESM JavaScript & native WasmGC (`--target wasm-gc`)  
> **Dialect**: YAML 1.2.2 Core Schema (strict, single-document)

---

## 1. Goals & Soundness Guarantees

1. **Zero Effects**: Pure SPL implementation—no `ffi` / `fs` / `io` effects; usable inside pure functions and unmocked tests on both JS and WasmGC backends.
2. **100% Type Soundness**:
   - Preserves SPL's finite `number` invariant (`.inf`, `-.inf`, `.nan`, and overflow literals return `Err(YamlError)` instead of trapping).
   - Preserves `Array[T]`, `Map[K, V]`, `Set[T]` invariance and nominal `struct` / `enum` identity across reflection and materialization.
   - Never leaks JS `undefined` or JS prototype properties (`__proto__`, `constructor`, `toString`).
3. **Dual Ergonomic API**:
   - **Dynamic AST API**: `parse(src) -> Result[YamlValue, YamlError]` and `stringify(val) -> Result[string, YamlError]` (plus `stringify_with`).
   - **Generic Reflection API**: `stringify_value(val: Object) -> Result[string, YamlError]` (plus `stringify_value_with`) and `parse_as[T](src: string) -> Result[T, YamlError]` (plus `to_yaml_value` / `from_yaml_value[T]`).
4. **Defense in Depth**: Strict duplicate-key rejection, max nesting depth limit (default `64`), and cycle detection on arbitrary mutable SPL object graphs.

---

## 2. Language-Level Prerequisite: Sound Read-Only Reflection & Materialization

To support `stringify_value(v: Object)` and `parse_as[T](s: string)` in pure SPL with 100% soundness on both JS and WasmGC, SPL v6 adds the following **zero-effect, non-breaking** built-ins (documented in `SPEC.md` §7 and `BUILTINS.md`):

### 2.1 Read-Only Value Inspection (on `Object`)

| Method | Signature | Semantics & Soundness |
| --- | --- | --- |
| `.get_field(name)` | `(string) -> Option[Object]` | Reads a declared field on a `Struct` or `Record` **strictly by `meta().fields` membership**. Never accesses JS prototypes. Returns `None` for non-records or missing fields. |
| `.field_entries()` | `() -> Array[(string, Object)]` | Returns declared `(name, value)` pairs in declaration order for `Struct` / `Record`; empty `[]` for all other kinds. |
| `.elements()` | `() -> Option[Array[Object]]` | Returns `Some(fresh_shallow_copy)` for `Array[T]`, `Tuple`, `Set[T]`, `Range`; `None` otherwise. Fresh copy preserves `Array[T]` / `Set[T]` invariance. |
| `.map_entries()` | `() -> Option[Array[(Object, Object)]]` | Returns `Some(fresh_shallow_copy)` for `Map[K, V]`; `None` otherwise. |
| `.enum_info()` | `() -> Option[EnumInfo]` | Returns `Some({ tag: string, payload_kind: string, values: Array[Object], fields: Array[(string, Object)] })` for `Enum` instances (`payload_kind` is `"unit"`, `"tuple"`, or `"struct"`); `None` otherwise. |

### 2.2 Sound Type-Directed Materialization

```spl
materialize[T](val: Object) -> Result[T, Error]
```

Recursively validates and constructs a value of static type `T` from a dynamic SPL value (`null`, `boolean`, `number`, `string`, `bigint`, `Array[Object]`, `Map[string, Object]`, or an already-matching SPL value) with **zero effects** and **exact reified descriptors** (preserving `Array[U]` invariance and nominal `struct` / `enum` identity).

Rules for `materialize[T](val)`:
- **Primitives**:
  - `Null`: requires `null`.
  - `boolean`: requires `boolean`.
  - `number`: requires finite `number` (or `bigint` representable without precision loss); normalizes `-0` to `0`.
  - `bigint`: requires `bigint` or integer `number` (`NotAnInteger` on fractions).
  - `string`: requires `string`.
  - `Object`: accepts any SPL value (deep-cloning mutable containers safely).
- **`Option[U]`**:
  - `null` → `Ok(None)`.
  - Otherwise validates `val` as `U` and wraps `Ok(Some(u))`.
  - *(Note: `Option::Some(null)` serializes as `null` and materializes back as `None`, matching standard unwrapped-option semantics.)*
- **`Array[U]`**: requires `Array`, validates every element against `U`, returns fresh `Array[U]` stamped with `DESC_ARRAY(U)`.
- **`Set[U]`**: requires `Array`, validates every element against `U`, returns fresh `Set[U]` stamped with `U`.
- **`Tuple` `(A, B, ...)`**: requires `Array` of exact length `N`, validates each position.
- **`Map[string, V]`**: requires `Map` (or `Record`/`Struct`), requires string keys, validates every value against `V`, returns fresh `Map[string, V]`. Non-string `K` returns `Err(TypeMismatch)`.
- **Nominal `Struct` & Structural `Record`**:
  - Accepts `Map[string, Object]` (or matching record/struct).
  - For each declared field `f: Ft`:
    - If present: validates value against `Ft` (error path `$.a.b`).
    - If missing and `Ft` is `Option[U]`: defaults to `None`.
    - If missing and non-optional: returns `Err({ code: "MissingField", message, path })`.
  - **Strict unknown-key rejection**: Any key present in input that is NOT declared on the target `Struct` / `Record` returns `Err({ code: "UnknownField", message, path })`.
- **Nominal `Enum` (externally tagged)** (including `Result[T, E]`, `Ordering`, user enums):
  - Unit variant `V`: matches string `"V"`.
  - Single-arg tuple variant `V(A)`: matches single-entry map `{ V: a }` (passing `a` directly as the 1 argument, even when `A` is itself an `Array`).
  - Multi-arg tuple variant `V(A, B, ...)`: matches single-entry map `{ V: [a, b, ...] }` with exact arity check.
  - Struct-payload variant `V { f1: T1, ... }`: matches single-entry map `{ V: { f1: ..., ... } }` with the same strict required/optional/unknown-field rules as structs.
- **Unions `A | B`**: tries members left-to-right, returning the first valid materialization or `Err(UnionMismatch)`.

### 2.3 Reified Generic Type Parameters & Invariant Array Matching Fix

1. **Generic Type-Param Reification**: Any generic function `fn f[T](...)` whose body uses `T` in a runtime-reified position (`meta[T]()`, `materialize[T](...)`, `from_js[T](...)`, `is T`, `try_to[T]()`, or calling another reified generic `g[T](...)`) receives hidden runtime `TypeDescriptor` (JS) / `descId: i32` (WasmGC) parameters at call sites. This fixes the latent `__type_T` gap in `src/codegen.ts` and enables `yaml.parse_as[T](src)` on both backends.
2. **Array Invariance Fix**: `splRuntimeMatches(val, DESC_ARRAY(E))` verifies exact invariant element descriptor equality (`descEquals(valMeta.elem, E)`), ensuring `Array[number] is Array[Object]` evaluates to `false`.

---

## 3. `std/yaml` Public API & Types

### 3.1 Core Data Types (`src/types.spl`)

```spl
pub enum YamlValue {
  Null,
  Bool(boolean),
  Num(number),
  Str(string),
  Seq(Array[YamlValue]),
  Map(Map[string, YamlValue]),
}

pub struct YamlError {
  code: string,
  message: string,
  line: number,
  col: number,
  path: string,
}

pub struct StringifyOptions {
  indent: number,           // default: 2 (must be 1..8)
  sort_keys: boolean,       // default: false (preserve insertion order)
  trailing_newline: boolean,// default: false
  max_depth: number,        // default: 64
}
```

- `impl Eq for YamlValue`: deep structural equality (including `Map` key-set + value equality, independent of insertion order or matching exact key-value pairs; `Seq` elementwise; scalars by value).
- `pub fn default_options() -> StringifyOptions`

### 3.2 Public Functions (`src/lib.spl`)

```spl
// Dynamic YamlValue API
pub fn parse(src: string) -> Result[YamlValue, YamlError]
pub fn stringify(val: YamlValue) -> Result[string, YamlError]
pub fn stringify_with(val: YamlValue, opts: StringifyOptions) -> Result[string, YamlError]

// Generic Reflection API
pub fn to_yaml_value(val: Object) -> Result[YamlValue, YamlError]
pub fn stringify_value(val: Object) -> Result[string, YamlError]
pub fn stringify_value_with(val: Object, opts: StringifyOptions) -> Result[string, YamlError]
pub fn from_yaml_value[T](val: YamlValue) -> Result[T, YamlError]
pub fn parse_as[T](src: string) -> Result[T, YamlError]
```

---

## 4. YAML 1.2.2 Core Schema Specification

### 4.1 Lexical & Structural Rules

- **Line endings**: `\r\n` and standalone `\r` normalize to `\n` (explicit `\r` escape inside double quotes is preserved).
- **Indentation**: Spaces only; leading `\t` in block indentation returns `Err("InvalidIndentation")`.
- **Comments**: `#` starts a comment to end-of-line ONLY at column 0 or when preceded by whitespace (`foo#bar` is a plain scalar `"foo#bar"`).
- **Empty documents**: Empty, whitespace-only, or comment-only input parses to `Ok(YamlValue::Null)`.
- **Document markers**: Optional `%YAML 1.2` directive and leading `---` (and optional trailing `...`). A second document (`---` after content) returns `Err("MultipleDocuments")`.
- **Max nesting depth**: Exceeding `max_depth` (default `64`) returns `Err("MaxDepthExceeded")`.

### 4.2 Scalar Resolution (YAML 1.2.2 Core Schema)

Plain (unquoted) scalars resolve in this exact order:
1. **Null**: `""` (empty value), `~`, `null`, `Null`, `NULL` → `YamlValue::Null`
2. **Boolean**: `true`, `True`, `TRUE` → `YamlValue::Bool(true)`; `false`, `False`, `FALSE` → `YamlValue::Bool(false)`. *(YAML 1.1 `yes`/`no`/`on`/`off`/`y`/`n` remain `YamlValue::Str`!)*
3. **Non-finite floats (rejected)**: `.inf`, `.Inf`, `.INF`, `+.inf`, `+.Inf`, `+.INF`, `-.inf`, `-.Inf`, `-.INF`, `.nan`, `.NaN`, `.NAN` → `Err("NonFiniteNumber")`.
4. **Integer**:
   - Decimal: `[-+]?[0-9]+`
   - Octal: `0o[0-7]+`
   - Hexadecimal: `0x[0-9a-fA-F]+`
   - Parsed to finite `number` (overflow to `±Infinity` returns `Err("NonFiniteNumber")`; `-0` normalizes to `0`).
5. **Float**: `[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?` (must contain `.` or `e`/`E`), parsed to finite `number` (overflow returns `Err("NonFiniteNumber")`; `-0.0` normalizes to `0`).
6. **String**: Any other plain scalar → `YamlValue::Str`.

Quoted scalars (`'...'`, `"..."`) and block scalars (`|`, `>`) ALWAYS resolve to `YamlValue::Str` (never coerced to null/bool/number).

### 4.3 Quoted Strings

- **Single-quoted `'...'`**: `''` unescapes to `'`; backslashes are literal; multiline folding folds single line breaks to `' '` and blank lines to `'\n'`.
- **Double-quoted `"..."`**: Supports YAML 1.2 escapes (`\0`, `\a`, `\b`, `\t`, `\n`, `\v`, `\f`, `\r`, `\e`, `\"`, `\/`, `\\`, `\ `, `\N`, `\_`, `\L`, `\P`, `\xXX`, `\uXXXX`, `\UXXXXXXXX`, and escaped newline `\` + LF). Invalid escape or unterminated string returns `Err("InvalidEscape" | "UnterminatedString")`.

### 4.4 Block Scalars (`|` Literal & `>` Folded)

- Supports chomping indicators (`-` strip, `+` keep, default clip) and explicit indentation indicator (`1`..`9`) in either order (`|-`, `|+`, `|2`, `|-2`, `|2-`, `>-`, `>+`, `>2`, ...), plus optional trailing `# comment`.
- Auto-detects indentation from the first non-empty content line when no explicit digit is given.
- Literal (`|`): preserves line breaks verbatim.
- Folded (`>`): folds single newlines between normal lines into a single space; preserves blank lines and more-indented lines verbatim.

### 4.5 Collections (Block & Flow)

- **Block mappings**: `key: value`, `key:` followed by indented nested block or null value, and compact sequence-under-mapping (`key:\n- item`).
- **Block sequences**: `- value`, `-` followed by nested block, compact nested sequences (`- - a`), and compact mapping-in-sequence (`- a: 1\n  b: 2`).
- **Flow sequences & mappings**: `[a, b, c]` and `{a: 1, b: 2}`, multiline-capable, optional trailing comma, JSON-compatible unspaced colon after quoted key (`{"a":1}`), nesting flow inside flow and flow inside block.
- **Mapping keys**:
  - Duplicate keys → `Err("DuplicateKey")`.
  - Scalar non-string keys (`1: a`, `true: b`, `null: c`, `3.5: d`) → coerced to canonical string (`"1"`, `"true"`, `"null"`, `"3.5"`); duplicate check runs on the coerced string key.
  - Complex collection keys (`[1, 2]: a`, `{a: 1}: b`, `? key`) → `Err("UnsupportedKey")` / `Err("UnsupportedFeature")`.

### 4.6 Explicitly Unsupported YAML Features (Clean Errors)

- Anchors (`&anchor`) and aliases (`*alias`) → `Err("UnsupportedFeature")`
- Explicit tags (`!!str`, `!custom`) → `Err("UnsupportedFeature")`
- Complex explicit mapping keys (`? ...`) → `Err("UnsupportedFeature")`
- Directives other than `%YAML 1.2` → `Err("UnsupportedFeature")`

---

## 5. Emitter Specification (`stringify` / `stringify_value`)

1. **Block-first formatting**:
   - Empty sequence emits `[]`; empty mapping emits `{}`.
   - Non-empty sequences emit `- item` lines; non-empty mappings emit `key: value` lines with `opts.indent` spaces per level.
   - `opts.sort_keys = true` sorts mapping keys lexicographically; default `false` preserves insertion order.
   - `opts.trailing_newline = true` appends `\n`.
2. **Lossless Scalar Quoting**:
   - `YamlValue::Null` → `"null"`
   - `YamlValue::Bool(b)` → `"true"` / `"false"`
   - `YamlValue::Num(n)` → finite canonical decimal string (`-0` normalized to `0`)
   - `YamlValue::Str(s)` → emitted plain ONLY when guaranteed to round-trip back to the exact identical `YamlValue::Str(s)` under §4.2; otherwise double-quoted with YAML 1.2 escapes. Specifically, quote whenever `s` is empty, has leading/trailing whitespace, contains control chars/newlines/tabs/`: `/` #`, starts with any YAML indicator (`-`, `?`, `:`, `,`, `[`, `]`, `{`, `}`, `#`, `&`, `*`, `!`, `|`, `>`, `'`, `"`, `%`, `@`, `` ` ``), equals `---`/`...`, or would resolve as null/bool/number/non-finite float under YAML 1.2 Core Schema.
3. **SPL Value Conversion (`to_yaml_value`)**:
   - `null` → `YamlValue::Null`
   - `boolean` → `YamlValue::Bool`
   - `number` → `YamlValue::Num`
   - `bigint` → `YamlValue::Num` if safely representable as finite integer, otherwise `Err("BigIntPrecisionLoss")`? Wait — for `stringify_value`, wait: `YamlValue::Num` holds `number`! If a `bigint` fits exactly in a finite IEEE-754 safe integer (`|n| <= 9007199254740991`), convert to `YamlValue::Num`; if larger, return `Err("BigIntOutOfRange")` rather than silently losing precision!
   - `string` → `YamlValue::Str`
   - `Array[T]`, `Tuple`, `Set[T]`, `Range` → `YamlValue::Seq`
   - `Struct`, `Record` → `YamlValue::Map` (declared fields in order)
   - `Map[K, V]` → `YamlValue::Map` (coercing scalar keys `string | number | boolean | bigint` to string; rejecting non-scalar keys with `Err("UnsupportedKey")` and duplicate coerced keys with `Err("DuplicateKey")`)
   - `Option::None` → `YamlValue::Null`; `Option::Some(v)` → `to_yaml_value(v)`
   - Other `Enum` → externally tagged (`"Unit"`, `{ Variant: val }`, `{ Variant: [v1, v2] }`, `{ Variant: { f: v } }`)
   - `Callable` (function/closure), `symbol`, `JsRef`, `JsValue` → `Err("UnsupportedType")`
   - **Cycles**: tracked via active ancestor stack (`Array[Object]` / `Set[Object]`) → returns `Err("CyclicReference")` (never overflows the stack; DAG shared references are allowed!).
   - **Depth**: exceeding `opts.max_depth` → `Err("MaxDepthExceeded")`.

---

## 6. Module Architecture (`std/yaml`)

```text
std/yaml/
├── SPEC.md
├── SPRINTS.md
├── spl.toml
└── src/
    ├── lib.spl       # Public API facade & package unit tests
    ├── types.spl     # YamlValue, YamlError, StringifyOptions, Eq impl
    ├── chars.spl     # Reusable pure-SPL character/substring/number-lex helpers
    ├── scalar.spl    # YAML 1.2 Core Schema scalar resolver, quote checker, escape/unescape
    ├── parser.spl    # Block + flow + block-scalar recursive-descent YAML 1.2 parser
    ├── emitter.spl   # YAML emitter with options, quoting, depth limit
    └── codec.spl     # Cycle-safe Object -> YamlValue & YamlValue -> materialize[T] bridge
```
