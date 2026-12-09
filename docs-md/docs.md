# Semantic Prompt Language (SPL v5) — Comprehensive Technical Documentation

> **SPL v5** is a deterministic, statically typed workflow language, constrained-decoding compiler, capability-sandboxed AST interpreter, package manager, OpenAPI 3.x client generator, and dual-target TypeScript/Python transpiler.
>
> **Core Principle:** *The runtime owns control flow; LLMs and external systems are strictly typed, capability-governed leaf effects.*

---

## Table of Contents

- [0. Inner Workings of the Library](#0-inner-workings-of-the-library)
- [1. SPL Language Syntax](#1-spl-language-syntax)
- [1b. Builtins and Tools Documentation](#1b-builtins-and-tools-documentation)
- [2. CFG and Typechecking While Translating](#2-cfg-and-typechecking-while-translating)
- [2b. Runtime Checks, SHA-256 Checksums, and Auditing](#2b-runtime-checks-sha-256-checksums-and-auditing)
- [3. Multi-Module Projects](#3-multi-module-projects)
- [4. `catalog.toml` and Restrictions](#4-catalogtoml-and-restrictions)
- [5. Transpilation to Python / TypeScript](#5-transpilation-to-python--typescript)
- [6. Command Line](#6-command-line)
- [7. OpenAPI Imports](#7-openapi-imports)
- [8. MCP Integration with Example](#8-mcp-integration-with-example)
- [9. Tracing and Replay](#9-tracing-and-replay)
- [10. Safe Refactoring (`spl refactor`)](#10-safe-refactoring-spl-refactor)

---

## 0. Inner Workings of the Library

SPL v5 separates **probabilistic synthesis** (turning plain-English workflow intent into `.spl` source code) from **deterministic verification, execution, replay, and code generation**. Once `.spl` source crosses the static checker, no LLM participates in control flow.

### Architectural Pipeline

```text
  [workflow].prompt + catalog.toml (+ audited [dependencies])
               │
               ▼
  ┌──────────────────────────────────────────────────────────┐
  │ 1. Grammar Specialization (src/lark_grammar.ts)          │
  │    Specializes grammar/spl_v5.lark with catalog profiles,│
  │    FS roots, shell/tool/MCP names, & imported pub symbols│
  └──────────────────────────┬───────────────────────────────┘
                             ▼
  ┌──────────────────────────────────────────────────────────┐
  │ 2. Constrained Decoding + Repair Loop                    │
  │    (src/host/openai_adapter.ts)                          │
  │    OpenAI Responses API custom tool (Lark CFG)           │
  │    → Lex (lexer.ts) → Parse (parser.ts)                  │
  │    → Link (linker.ts) → Check (checker.ts)               │
  │    ↺ On SplCompileError: feed diagnostics back to model  │
  └──────────────────────────┬───────────────────────────────┘
       ═════════════ DETERMINISM BOUNDARY ═════════════
                             ▼
            Verified .spl module (SHA-256 addressed)
               ┌─────────────┴─────────────┐
               ▼                           ▼
  ┌─────────────────────────┐  ┌───────────────────────────┐
  │ 3A. AST Interpreter     │  │ 3B. Dual-Target Transpiler│
  │ (src/interpreter.ts)    │  │ (src/transpile.ts +       │
  │ • Logical limits        │  │  src/transpile_runtime.ts)│
  │ • Value isolation       │  │ • TypeScript npm package  │
  │ • Host adapters (host/) │  │ • Python 3.10+ package    │
  │ • NormativeTrace + WAL  │  │ • Baked SPL_CATALOG       │
  │ • Strict offline replay │  │ • Zero external runtime   │
  └─────────────────────────┘  └───────────────────────────┘
```

### Source Module Map (`src/`)

| Module | Responsibility |
|---|---|
| `src/lexer.ts` | UTF-8 BOM rejection, CRLF normalization, tokenizing SPL keywords, operators, template strings (with nested `{}` brace tracking), hex/int64/float literals, and comments. |
| `src/parser.ts` | Recursive-descent parser constructing `ProgramAst` (named modules, `use` declarations, `type`/`input`/`state`/`fn` declarations, statements, and operator-precedence expressions). Also lowers shorthand scripts without explicit `fn main`. |
| `src/types.ts` | Core SPL type representation (`SplType`), canonical type string formatting, JSON Schema conversion (`strict: true` for `model.ask` vs `strict: false` permissive decoding for `Json as T`), and runtime value validators. |
| `src/checker.ts` | Static semantic analyzer: type inference & assignability, nullability & flow-sensitive narrowing (`if x != null`, `and`/`or`, tagged union `switch`), exhaustiveness, immutability, return-path verification, unused-result rejection (`E_UNUSED_RESULT`), and static capability verification against `SignatureCatalog`. |
| `src/canonical.ts` | Deterministic foundation: `BigInt` checked 64-bit signed integers (`INT64_MIN`..`INT64_MAX`), IEEE-754 finite float normalization (`-0.0 → 0.0`), Unicode code-point string comparison & key sorting, `makeSplObject`, deep cloning (pure value semantics), canonical JSON stringify/parse, logical byte accounting, `sha256Hex`, and `SplTrapError` / `SplRecoverableError`. |
| `src/builtins.ts` | Pure standard library runtime implementations (`str.*`, `seq.*`, `list.*`, `rec.*`, `map.*`, `math.*`, `json.*`, `sys.*`, `len`, `log`) returning `{ value, workUnits }` for step accounting. |
| `src/toml.ts` | Zero-dependency TOML 1.0 parser (tables, inline tables with strict immutability checks, dotted keys, multi-line strings, arrays, numbers, booleans). |
| `src/catalog.ts` | Parses and normalizes shorthand or canonical `catalog.toml` / `catalog.json` into `SignatureCatalog`, extracts `[workflow]`, and computes `catalog_sha256`. |
| `src/lark_grammar.ts` | Maintains the lookaround-free, `llguidance`-compatible Lark CFG (`grammar/spl_v5.lark`), builds trie-based keyword-excluding identifier regexes, and generates catalog- & dependency-specialized grammars via `buildCatalogLarkGrammar`. |
| `src/package.ts` | Manifest parser (`spl.toml` / `catalog.toml` / `catalog.json`), capability attenuation (`buildAttenuatedCatalog`), ungranted manifest capability rejection (`validateDependencyDeclaredCapabilities`), local/git/sparse-registry resolution, `~/.spl/cache`, `.splpkg` packing/publishing, and `spl.lock` serialization. |
| `src/linker.ts` | Post-order dependency auditing (`auditProjectDependencies`), `use` import resolution, `pub` visibility enforcement, AST symbol mangling (`__pkg_<pkg>__<mod>__<sym>`), profile remapping, and linked program checking (`auditAndLinkProject`). |
| `src/interpreter.ts` | Direct Node.js AST interpreter (`AstInterpreter`, `runProgram`): step/memory/depth/effect counters, transactional state staging/commit/rollback, live vs recovery vs strict-replay effect dispatch, sensitive header redaction, and `NormativeTrace` emission. |
| `src/openapi.ts` | Zero-dependency YAML 1.2 subset + JSON parser, OpenAPI 3.x document loader, schema-to-SPL type compiler, client package code generator (`generateSplPackageFromOpenApi`), and manifest auto-wiring (`wireImportedPackageIntoCatalogToml`). |
| `src/transpile.ts` & `src/transpile_runtime.ts` | Dual-target code generator emitting standalone TypeScript and Python 3.10+ packages along with zero-dependency `_spl_runtime.ts` / `_spl_runtime.py` sidecars and baked `DefaultSplHost`. |
| `src/host/*` | Sandboxed host effect adapters: `openai_adapter.ts` (`model.ask`, `model.decide`, `web.search`, `translateProseToSpl`), `fs_adapter.ts` (virtual roots), `web_adapter.ts` (SSRF + domain/method/header enforcement), `shell_adapter.ts` (quoted template execution), `tools_adapter.ts` (JS & MCP dispatch + schema validation), `mcp_client.ts` (stdio & Streamable HTTP JSON-RPC 2.0), and `index.ts` (`HostRuntime`). |
| `src/cli.ts` & `src/cli_highlight.ts` | Full `spl` CLI entry point, interactive function runner, ANSI syntax highlighter, and streaming code printer (`StreamingSplPrinter`). |

---

## 1. SPL Language Syntax

SPL v5 uses a clean, Rust/TypeScript-inspired syntax designed to sit inside the **semantic intersection of TypeScript and Python** while remaining **LL(1)-friendly** for grammar-constrained LLM decoding.

### 1.1 Program Structure & Modules

Every modern `.spl` file is a named module starting with `module <name>;` followed by optional `use` imports, `type` aliases, `input`/`state` declarations, and `fn`/`async fn` definitions (no bare top-level statements in named modules):

```spl
module order_triage;

use pricing_pkg::{ apply_discount, DiscountResult };
use math_pkg::round_cents;

pub type Order = {
  id: Str,
  amount_cents: Int,
  note?: Str,                      // optional record field (reads as Str?)
};

pub type Route = "auto" | "manual" | "reject";

pub async fn evaluate(order: Order) -> { route: Route, total_cents: Int } {
  let disc = apply_discount(order.amount_cents);
  let verdict = await model.decide(
    "classifier_default",
    "Classify order risk",
    ["auto", "manual", "reject"],
    #{ context: order, min_confidence: 0.75 }
  );
  let route: Route = verdict ?? "manual";
  return #{ route, total_cents: disc.final_cents };
}
```

- **Visibility:** Prefix top-level `type`, `fn`, or `async fn` with `pub` to export it for `use` imports from other packages. Non-`pub` symbols are module-private (`E_PRIVATE_SYMBOL` if imported).
- **Comments:** Line comments `// ...` and block comments `/* ... */`.
- **Legacy script shorthand:** Files without `module` can declare `input`/`state` and top-level statements, which `parser.ts` automatically lowers into an implicit `fn main()`.

### 1.2 Type System

| SPL Type | Alias / Notes | Runtime Representation |
|---|---|---|
| `Int` | `int` — Signed 64-bit checked integer (`-2^63`..`2^63 - 1`) | `bigint` (traps `NUM_OVERFLOW` / `DIV_BY_ZERO`) |
| `Float` | `float` — Finite IEEE-754 double (`NaN`/`±Infinity` trap; `-0.0 → 0.0`) | `number` |
| `Bool` | `bool` — `true` / `false` | `boolean` |
| `Str` | `string` — Unicode code-point indexed string | `string` |
| `Null` | `null` | `null` |
| `Void` | `void` — Return type of functions returning nothing | `null` |
| `Json` | `json` — Arbitrary JSON value (`null`, bool, number, string, array, object) | `SplValue` |
| `Error` | Built-in `{ code: Str, message: Str, retryable: Bool, details: Json }` | `SplErrorValue` |
| `List[T]` | `list<T>` — Homogeneous list with pure value semantics | `SplValue[]` |
| `Map[Str, T]` | `map<string, T>` — String-keyed map (canonical code-point key order) | `SplObject` |
| `T?` | Nullable type (`T \| Null`) | `T \| null` |
| `{ a: Int, b?: Str }` | Closed record type. Optional fields (`b?: T`) may be omitted in literals and read as `T?`. | `SplObject` |
| `"a" \| "b" \| "c"` | Closed string literal union (enum) | `string` |
| `RecA \| RecB` | **Discriminated tagged record union** (requires a shared string-literal discriminator field whose values are disjoint across variants) | `SplObject` |
| `TypeName[T, U]` | **Rank-1 generic type alias** (instantiated structurally; non-recursive, lowers cleanly to JSON Schema) | Structural concrete type |

> **No implicit numeric coercion:** `Int` and `Float` never coerce implicitly (`1 + 1.5` is a compile error). Convert explicitly with `x as Float` or `y as Int`.
>
> **Non-recursive type aliases:** Recursive `type` cycles (including generic aliases) are rejected statically (`E_RECURSIVE_TYPE`) so every instantiated type lowers cleanly to finite JSON Schema.

#### Rank-1 Generic Types & Functions (Monomorphized)

SPL supports rank-1 generic type aliases and generic functions using `[T, U]` syntax. Generic functions are monomorphized at compile time per concrete type instantiation, preserving strict static checking, capability tracking, and zero-overhead runtime dispatch. Type arguments are inferred from call arguments, pipes, and expected return types, or passed explicitly via `fn_name[T](...)`:

```spl
pub type ApiResult[T] = { ok: Bool, data?: T };
pub type Pair[A, B]   = { first: A, second: B };

pub fn first[T](xs: List[T]) -> T? {
  if len(xs) == 0 { return null; }
  return xs[0];
}

pub fn unwrap_or[T](val: T?, fallback: T) -> T {
  if val != null { return val; }
  return fallback;
}

pub fn demo() -> Pair[Int, Str] {
  let n = first[Int]([10, 20]) ?? 0;              // explicit type argument
  let s = (["a", "b"] |> first()) ?? "empty";     // inferred through pipe
  let r = json.parse(raw) as ApiResult[Str];      // generic alias in JSON decode cast
  return #{ first: n, second: unwrap_or(r.data, s) };
}
```

#### Optional Record Fields & Tagged Unions

```spl
pub type SingleLoc = { locationType: "Airport" | "City", locationCode: Str };
pub type ListLoc   = { locationType: "AirportList" | "CityList", locationCodes: List[Str] };
pub type Location  = SingleLoc | ListLoc;

pub fn format_loc(loc: Location) -> Str {
  // Exhaustive switch narrows `loc` to the matching variant inside each case:
  switch loc.locationType {
    case "Airport", "City": {
      return loc.locationCode;
    }
    case "AirportList", "CityList": {
      return str.join(loc.locationCodes, ",");
    }
  }
}
```

### 1.3 Variables, Literals & Collections

- **Immutable by default:** `let x = 10;` cannot be reassigned. Use `let mut x: Int = 10;` for mutable bindings.
- **Record literals:** Always prefixed with `#{ ... }` to stay unambiguous with `{ ... }` blocks in LL(1) Lark grammars:
  ```spl
  let name = "Alice";
  let user = #{ name, role: "admin", "X-Custom": "1" };  // shorthand + quoted keys
  ```
- **Typed empty collection constructors:** Empty collections require a type constructor (or explicit annotation):
  ```spl
  let items = List[Str]();
  let headers = Map[Str, Str]();
  ```
- **Template strings:** Backtick strings interpolate expressions of type `Str`, `Int`, `Float`, `Bool`, or string-literal unions:
  ```spl
  let greeting = `Hello ${user.name}, total = $${total}`;  // bare `$` is allowed
  ```
- **Keywords (`src/lexer.ts`):** `and`, `as`, `async`, `await`, `break`, `case`, `catch`, `continue`, `default`, `else`, `false`, `fn`, `for`, `if`, `in`, `input`, `is`, `let`, `loop`, `module`, `mut`, `null`, `or`, `pub`, `return`, `state`, `switch`, `true`, `try`, `type`, `use`, `while`.

### 1.4 Operators & Precedence

From lowest to highest precedence:
1. Pipe: `|>` (`xs |> seq.filter((x) => x > 0) |> seq.len()` passes LHS as the **first** argument of the RHS call)
2. Null-coalescing: `??` (`maybe_val ?? "fallback"`)
3. Logical OR: `or` / `||` (short-circuiting, with RHS nullability narrowing)
4. Logical AND: `and` / `&&` (short-circuiting, with RHS nullability narrowing)
5. Bitwise OR / XOR / AND: `|`, `^`, `&` (on `Int`)
6. Equality: `==`, `!=` (deep structural equality on lists/records)
7. Relational & type check: `<`, `<=`, `>`, `>=`, `is Type` (code-point order on `Str`; runtime type test with flow-sensitive narrowing)
8. Shifts: `<<`, `>>`, `>>>` (`Int`, shift amount must be `0..63` or traps `SHIFT_OUT_OF_RANGE`)
9. Additive: `+`, `-` (`+` also concatenates `Str`)
10. Multiplicative: `*`, `/`, `%`
11. Cast: `expr as TargetType`
12. Unary: `-`, `!`, `~`, `await`, `try?`
13. Postfix: calls `f(...)`, field access `.field`, optional chaining `?.field`, indexing `[i]`, optional indexing `?.[i]`

### 1.5 Control Flow, Nullability Narrowing & Error Handling

- **Conditionals & Flow-Sensitive Narrowing (Field-Path, `is`, & Mutable-Safe):**
  Nullability (`!= null` / `== null`), runtime type checks (`expr is Type` / `!(expr is Type)`), and tagged-union discriminators (`== "Tag"` / `switch`) narrow both local variables and arbitrarily nested dotted field paths (such as `resp.data.user` or `resp.loc`), including `let mut` bindings, `Json` values, tagged unions, and monomorphized generic parameters. Any mutation to a narrowed path or its prefix (directly or inside branches, loops, `switch`, or `try/catch`) automatically invalidates affected narrowings:
  ```spl
  if resp.data != null and resp.data.user != null {
    // Both `resp.data` and `resp.data.user` are narrowed to non-null here
    return resp.data.user.name;
  }
  if !(raw is ApiResult[User]) {
    return "invalid";
  }
  // `raw` is narrowed to `ApiResult[User]` after the early-return guard!
  if loc is Airport {
    return loc.iata;
  }
  // `loc` is narrowed to the remaining union variant(s) in the else/fallthrough path
  ```
- **Loops:**
  - `for item in items { ... }` (over `List[T]`)
  - `for i in 0..10 { ... }` (exclusive range) / `for i in 1..=10 { ... }` (inclusive range)
  - `while cond { ... }` and `loop { ... }` with `break;` / `continue;`
- **Switch:** Exhaustive over `Bool`, string literal unions, and tagged record discriminators; requires `default:` for open types (`Int`, `Str`).
- **Lambdas:** Single-expression inline closures `(x) => x.price * 2` or `(acc, x) => acc + x` for higher-order `seq.*` builtins.
- **Recoverable Errors (`try/catch` & `try?`):**
  ```spl
  let body = try? await web.fetch(url);   // evaluates to null on catchable Error
  try {
    let parsed = json.parse(raw) as ApiResponse;
    return parsed.id;
  } catch err {
    sys.log("Parse failed:", err.code, err.message);
    return "fallback";
  }
  ```
- **Permissive External JSON Decoding (`Json as T`):**
  Casting `Json` to a record/union/list type validates the runtime value against a non-strict schema (`additionalProperties: true`): omitted optional fields stay absent, missing required-but-nullable fields normalize to `null`, unknown extra properties from evolving APIs are ignored, and missing required fields raise a catchable `CAST_ERROR`.
- **Unused-Result Guard (`E_UNUSED_RESULT`):** Pure expression statements whose return value is discarded are rejected at compile time; side-effecting calls (`log`, `sys.log`, `await ...`) are allowed as statements.

---

## 1b. Builtins and Tools Documentation

All pure builtins are implemented in `src/builtins.ts` (and higher-order `seq.*` callbacks in `src/interpreter.ts`) with exact 1:1 parity in `_spl_runtime.ts`, `_spl_runtime.py`, and the VS Code extension (`vscode-spl/spl-completion.js`). Functions marked **Pipe (`|>`)** accept the left-hand side of `|>` as their first argument (e.g. `text |> str.trim() |> str.lower()`).

### Global Builtins

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `len(val: Str \| List \| Map) -> Int` | No | Return length of a string (Unicode code points), list (elements), or map/record (keys). |
| `log(...values) -> Void` | No | Emit a diagnostic log message via `onLog` hook / `stderr` without recording a trace effect. |

### `str.*` — Strings (Unicode Code-Point Semantics)

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `str.trim(s: Str) -> Str` | Yes | Strip leading and trailing whitespace. |
| `str.lower(s: Str) -> Str` | Yes | Convert string to lowercase. |
| `str.upper(s: Str) -> Str` | Yes | Convert string to uppercase. |
| `str.len(s: Str) -> Int` | Yes | Number of Unicode code points in string. |
| `str.split(s: Str, sep: Str) -> List[Str]` | Yes | Split string by separator (empty `sep` splits into code points). |
| `str.join(items: List[Str], sep: Str) -> Str` | Yes | Join a list of strings with a separator. |
| `str.contains(s: Str, sub: Str) -> Bool` | Yes | Check if string contains substring. |
| `str.starts_with(s: Str, prefix: Str) -> Bool` | Yes | Check if string starts with prefix. |
| `str.ends_with(s: Str, suffix: Str) -> Bool` | Yes | Check if string ends with suffix. |
| `str.slice(s: Str, start: Int, end: Int) -> Str` | Yes | Slice string by Unicode code-point indices `[start, end)`. |
| `str.replace(s: Str, old: Str, new: Str) -> Str` | Yes | Replace all occurrences of `old` with `new`. |
| `str.match(s: Str, pattern: Str) -> List[Str]` | Yes | Match regular expression (`gu`) and return capture groups (empty list if no match; raises catchable `REGEX_ERROR` on invalid regex). |
| `str.fmt(template: Str, ...values) -> Str` | Yes | Format template string with positional `{}` / `{0}` placeholders. |
| `str.base64_encode(s: Str) -> Str` | Yes | Encode UTF-8 string to standard RFC 4648 Base64. |
| `str.base64_decode(s: Str) -> Str` | Yes | Decode Base64 string to UTF-8 (raises recoverable `ENCODING_ERROR` on invalid input). |
| `str.url_encode(s: Str) -> Str` | Yes | RFC 3986 percent-encode string for URLs/query params (also escapes `! ' ( ) *`). |
| `str.parse_int(s: Str) -> Int?` | Yes | Parse decimal `int64` or return `null` if invalid or out of range. |
| `str.parse_float(s: Str) -> Float?` | Yes | Parse finite `float64` (normalizing `-0.0` → `0.0`) or return `null`. |

### `seq.*` — Sequences & Lists (Pipe-Friendly, Value-Semantic)

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `seq.map(list: List[T], (x) => U) -> List[U]` | Yes | Transform every element in a list. |
| `seq.filter(list: List[T], (x) => Bool) -> List[T]` | Yes | Keep elements matching predicate. |
| `seq.flat_map(list: List[T], (x) => List[U]) -> List[U]` | Yes | Map each element to a list and flatten one level. |
| `seq.reduce(list: List[T], init: U, (acc, x) => U) -> U` | Yes | Fold a list into a single accumulated value. |
| `seq.sort_by(list: List[T], (x) => Key) -> List[T]` | Yes | Stable ascending sort by key lambda (`Int`, `Float`, `Str`, or `Bool`). |
| `seq.group_by(list: List[T], (x) => Str) -> Map[Str, List[T]]` | Yes | Group elements into a canonical code-point-sorted `Map[Str, List[T]]` by string key. |
| `seq.find(list: List[T], (x) => Bool) -> T?` | Yes | Return the first element matching predicate, or `null`. |
| `seq.slice(list: List[T], start: Int, end: Int) -> List[T]` | Yes | Return cloned sub-list `[start, end)` (traps `INDEX_OUT_OF_BOUNDS` if out of range). |
| `seq.concat(a: List[T], b: List[T]) -> List[T]` | Yes | Concatenate two lists of the same element type. |
| `seq.len(list: List[T]) -> Int` | Yes | Return number of elements in list. |
| `seq.unique(list: List[T]) -> List[T]` | Yes | Deduplicate list preserving first-seen order via deep structural equality. |

### `rec.*` — Immutable Maps & Records

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `rec.keys(m: Map[Str, T] \| Record) -> List[Str]` | Yes | Code-point sorted keys of a map or record. |
| `rec.values(m: Map[Str, T]) -> List[T]` | Yes | Values of a map in key-sorted order. |
| `rec.entries(m: Map[Str, T]) -> List[{ key: Str, value: T }]` | Yes | List of `{ key, value }` entries of a map in canonical key order. |
| `rec.has(m: Map \| Record, key: Str) -> Bool` | Yes | Check if own key exists in map or record. |
| `rec.get(m: Map[Str, T] \| Record, key: Str) -> T?` | Yes | Safely look up key or return `null`. |
| `rec.set(m: Map[Str, T], key: Str, value: T) -> Map[Str, T]` | Yes | Return a new map with `key` set to `value`. |
| `rec.del(m: Map[Str, T], key: Str) -> Map[Str, T]` | Yes | Return a new map without `key`. |
| `rec.merge(a: Map[Str, T], b: Map[Str, T]) -> Map[Str, T]` | Yes | Shallow-merge two maps (`b` overrides `a`). |

### `json.*` — JSON Helpers

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `json.parse(s: Str) -> Json` | Yes | Parse JSON string into `Json` (use `as MyType` to decode strictly; raises catchable `JSON_PARSE_ERROR` on invalid input). |
| `json.stringify(v: T) -> Str` | Yes | Serialize value to canonical compact RFC 8259 JSON with code-point sorted object keys. |
| `json.strip_nulls(v: T) -> Json` | Yes | Recursively remove `null` fields from records/maps while preserving array items (ideal before HTTP POST bodies). |

### `math.*` — Checked Numeric Builtins

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `math.abs(x: Int \| Float) -> Int \| Float` | Yes | Absolute value (`abs(INT64_MIN)` traps `NUM_OVERFLOW`; typed aliases `math.abs_i`, `math.abs_f`). |
| `math.min(a: T, b: T) -> T` | Yes | Minimum of two matching `Int` or `Float` values (typed aliases `math.min_i`, `math.min_f`). |
| `math.max(a: T, b: T) -> T` | Yes | Maximum of two matching `Int` or `Float` values (typed aliases `math.max_i`, `math.max_f`). |
| `math.clamp(x: T, lo: T, hi: T) -> T` | Yes | Clamp matching `Int` or `Float` value into `[lo, hi]`. |
| `math.floor(x: Float) -> Float` | Yes | Round finite float down to integer float (normalizes `-0.0` → `0.0`). |
| `math.ceil(x: Float) -> Float` | Yes | Round finite float up to integer float (normalizes `-0.0` → `0.0`). |
| `math.round(x: Float) -> Float` | Yes | Round finite float to nearest integer float (normalizes `-0.0` → `0.0`). |
| `math.pow(base: T, exp: T) -> T` | Yes | Exponentiation (`base ** exp`); negative `Int` exponent raises `INVALID_ARGUMENT` and overflow traps `NUM_OVERFLOW`. |

### `sys.*` — System, Time, Logging & Environment

| Signature | Async | Description |
|---|---|---|
| `sys.log(...values) -> Void` | No | Emit a structured diagnostic log (does not record a trace effect). |
| `sys.now_ms() -> Int` | No | Current UTC Unix timestamp in milliseconds. |
| `sys.iso_date() -> Str` | No | Current UTC date/time in ISO-8601 format (`YYYY-MM-DDTHH:mm:ss.sssZ`). |
| `sys.date_add_days(ymd: Str, days: Int) -> Str` | No | Add `days` to a calendar-validated `YYYY-MM-DD` date string (raises `INVALID_ARGUMENT` on invalid date). |
| `sys.env(name: Str) -> Str?` | No | Read an environment variable allowed by `[env].allow`, or `null` (undeclared keys fail with `E_CAPABILITY_DENIED` / `POLICY_DENIED`). |
| `await sys.sleep_ms(ms: Int) -> Null` | Yes | Asynchronously sleep for `ms` non-negative milliseconds (requires `async fn` + `await`). |
| `await sys.http_req(method: Method, url: Str, headers?: Map[Str, Str]?, body?: Str?) -> WebFetchResponse` | Yes | Low-level HTTP request (`"GET" \| "HEAD" \| "POST" \| "PUT" \| "PATCH" \| "DELETE"`) guarded by `[web.fetch]` policy (requires `async fn` + `await`). |

### `list.*` — Legacy List Helpers

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `list.push(xs: List[T], item: T) -> List[T]` | No | Return new list with `item` appended. |
| `list.slice(xs: List[T], start: Int, end: Int) -> List[T]` | No | Return sub-list `[start, end)`. |
| `list.concat(a: List[T], b: List[T]) -> List[T]` | No | Concatenate two lists. |
| `list.contains(xs: List[T], item: T) -> Bool` | No | Check whether list contains `item` (deep structural equality). |
| `list.sort_by(xs: List[R], field: Str, order: "asc" \| "desc") -> List[R]` | No | Stable sort list of records by dot-delimited field path. |

### `map.*` — Legacy Map Helpers

| Signature | Pipe (`|>`) | Description |
|---|---|---|
| `map.has(m: Map[Str, T], key: Str) -> Bool` | No | Check if map has `key`. |
| `map.get(m: Map[Str, T], key: Str) -> T?` | No | Get value for `key` or `null`. |
| `map.set(m: Map[Str, T], key: Str, val: T) -> Map[Str, T]` | No | Return new map with `key` set to `val`. |
| `map.delete(m: Map[Str, T], key: Str) -> Map[Str, T]` | No | Return new map without `key`. |
| `map.keys(m: Map[Str, T]) -> List[Str]` | No | Return code-point sorted list of keys. |
| `map.values(m: Map[Str, T]) -> List[T]` | No | Return list of values in canonical key order. |

### Effect & Tool Namespaces (Catalog-Gated, Always `await`-ed)

Every effect and tool call below is checked **statically** against `catalog.toml` and **recorded** in `NormativeTrace`:

| Signature | Catalog Gate | Description |
|---|---|---|
| `await model.ask[T](profile: Str, prompt: Str, opts?) -> T` | `[models.<profile>]` | Structured LLM generation leaf effect (`opts?: { system?: Str, context?: Json, temperature?: Float, max_output_tokens?: Int }`). Enforces strict JSON Schema when `strict_schema = true`. |
| `await model.decide(profile: Str, prompt: Str, options: List[Str], opts?) -> Union?` | `[decisions.<profile>]` | Logprobs-calibrated classification leaf effect (`opts?: { min_confidence?: Float, system?: Str, context?: Json }`). Returns `null` if confidence is below `min_confidence`. |
| `await web.fetch(url: Str, opts?) -> { status: Int, final_url: Str, headers: Map[Str, Str], body: Str, truncated: Bool }` | `[web.fetch]` | SSRF-protected HTTP fetch (`opts?: { method?: "GET"\|"HEAD"\|"POST"\|"PUT"\|"PATCH"\|"DELETE", headers?: Map[Str, Str]\|Null, body?: Str\|Null }`) with domain/method allowlists, private-IP DNS blocking, and trace header redaction. |
| `await web.search(query: Str, opts?) -> List[{ title: Str, url: Str, snippet: Str }]` | `[web.search]` | Web search effect (`opts?: { max_results?: Int, domain?: Str }`). |
| `await fs.read(root: Str, path: Str) -> Str` | `[fs.<root>]` (`read`) | Read UTF-8 file contents from a sandboxed virtual root. |
| `await fs.write(root: Str, path: Str, content: Str) -> Null` | `[fs.<root>]` (`write`) | Atomically write UTF-8 content to a file inside a virtual root. |
| `await fs.append(root: Str, path: Str, content: Str) -> Null` | `[fs.<root>]` (`append`) | Append UTF-8 content to a file inside a virtual root. |
| `await fs.exists(root: Str, path: Str) -> Bool` | `[fs.<root>]` (`exists`) | Check if relative path exists inside a virtual root. |
| `await fs.list(root: Str, dir: Str) -> List[Str]` | `[fs.<root>]` (`list`) | List direct children of a directory (sorted by Unicode code point). |
| `await fs.walk(root: Str, dir: Str) -> List[Str]` | `[fs.<root>]` (`walk`, or `list` + `stat`) | Recursively list relative file paths under a directory. |
| `await fs.stat(root: Str, path: Str) -> { exists: Bool, is_file: Bool, is_dir: Bool, size_bytes: Int }` | `[fs.<root>]` (`stat`) | Return file/directory metadata inside a virtual root. |
| `await shell.run(profile: Str, args: Record) -> { exit_code: Int, stdout: Str, stderr: Str, truncated: Bool }` | `[shell.<profile>]` | Execute a pre-approved shell command template with typed parameter quoting, filtered `env_allowlist`, timeout, and output caps. |
| `await tool.<name>(args: Record) -> ReturnType` | `[tools.<name>]` | Call a catalog-declared host JS tool; arguments and return payloads are schema-validated at compile time and runtime. |
| `await mcp.<server>.<tool>(args: Record) -> ReturnType` | `[mcp.<server>.<tool>]` | Call a catalog-declared Model Context Protocol (MCP) server tool over stdio or HTTP; arguments and results are schema-validated. |

---

## 2. CFG and Typechecking While Translating

SPL does **not** rely on prompt engineering alone to hope an LLM outputs valid syntax. Translation (`spl translate` / `translateProseToSpl`) combines **token-level Context-Free Grammar masking** with a **bounded static compile-repair loop**.

### 2.1 Lookaround-Free Lark CFG (`grammar/spl_v5.lark` & `src/lark_grammar.ts`)

OpenAI's `llguidance` constrained-decoding engine requires a **lookaround-free, greedy-only** Lark CFG (no negative lookaheads like `(?!if\b)`). To prevent keywords and effect namespaces (`if`, `let`, `model`, `fs`, `web`, `Str`, `List`, etc.) from being tokenized as user identifiers without lookarounds, `buildIdentExcludingRegex(...)` in `src/lark_grammar.ts` compiles a **character trie** over the excluded words into an exact pure-DFA regex (`LOWER_IDENT`, `TYPE_IDENT`, `FIELD_IDENT`).

### 2.2 Catalog & Dependency Specialization (`buildCatalogLarkGrammar`)

Before each translation call, `buildCatalogLarkGrammar(catalog, { importedModules })` specializes the base grammar dynamically:

| Catalog / Project Section | Locked Grammar Terminal / Rule |
|---|---|
| `[models]` | `model.ask` profile string literal is restricted strictly to declared model profile names. |
| `[decisions]` | `model.decide` profile string literal is restricted strictly to declared decision profile names. |
| `[fs]` | `fs.<op>` only emits ops permitted on each root (`read`, `write`, `append`, `exists`, `list`, `walk`, `stat`), and locks the root name string literal. |
| `[web.search]` / `[web.fetch]` | Omitted entirely from the grammar if disabled; `[web.fetch]` locks allowed HTTP method strings. |
| `[shell.<name>]` | `shell.run` locks profile names and valid argument record keys. |
| `[tools.<name>]` & `[mcp.<server>.<tool>]` | Only declared tool / `mcp.<server>.<tool>` paths and argument keys are syntactically reachable. |
| `[dependencies]` (`importedModules`) | `use <pkg>::{ ... };` is locked to the exact installed package names and their exported `pub` symbols. |

If a capability is not declared in `catalog.toml`, the model literally **cannot emit the tokens** to call it.

### 2.3 Bounded Compile-Repair Loop (`translateProseToSpl`)

1. **System prompt assembly (`src/host/openai_adapter.ts`):** Sends SPL v5 syntax examples, the catalog summary, and—when `[dependencies]` are present—every dependency's exported `pub type`, `pub fn`, and `pub async fn` signatures (`importedSignatures`).
2. **Constrained decoding call:** Invokes OpenAI's Responses API with a `custom` tool (`emit_spl_v5`) whose `format` is `{ type: "grammar", syntax: "lark", definition: specializedGrammar }`. When streaming is enabled, `StreamingSplPrinter` renders syntax-highlighted SPL live to `stderr`.
3. **Static verification (`checkSource` / `linkAndCheckSource`):** Parses the emitted code, links any `use` imports from audited dependencies, and runs `checkProgram(...)` verifying:
   - Exact type equality & assignability (including optional fields and tagged unions)
   - Nullability safety & flow-sensitive narrowing
   - Exhaustive `switch` branches & guaranteed `return` on all paths
   - Immutability (`let` vs `let mut`) and `E_UNUSED_RESULT`
   - Capability & schema conformance (`E_UNKNOWN_CAPABILITY`, `E_CAPABILITY_DENIED`, `E_SCHEMA_NOT_STRICT`, `E_PRIVATE_SYMBOL`)
4. **Automatic repair:** If `SplCompileError` is thrown and `attempt < maxAttempts` (default `3`), the exact formatted diagnostics (error code, line/column, message) are appended to the conversation history and the model retries under the same Lark CFG. If all attempts fail, `translateProseToSpl` throws the final `SplCompileError` without writing broken code.

---

## 2b. Runtime Checks, SHA-256 Checksums, and Auditing

Even after static verification succeeds, `AstInterpreter` (`src/interpreter.ts`) treats both `.spl` programs and external effect responses as **mutually untrusted**, enforcing five concentric defense layers.

### 2b.1 Deterministic Runtime Limits

Configured globally via `DEFAULT_RUNTIME_LIMITS` (`src/interpreter.ts`) or overridden in `catalog.toml` `[limits]`:

| Limit | Default | Enforcement |
|---|---|---|
| `max_steps` | `100,000` | Charged on every statement, expression, loop iteration, and `+ceil(workUnits / 64)` on deep string/list/map operations. |
| `max_call_depth` | `64` | Maximum active call stack frames. |
| `max_memory_bytes` | `16,777,216` (16 MB) | GC-independent logical accounting (`8 B` primitives, `16 B + utf8` strings, `24 B + sum` containers). |
| `max_state_bytes` | `1,048,576` (1 MB) | Cap on serialized durable `state`. |
| `max_effects_total` | `64` | Total external effect invocations per run. |
| `max_effects_by_kind` | `model.ask: 16`, `model.decide: 32`, `web.search: 8`, `web.fetch: 16`, `fs: 32`, `shell: 8`, `js_tool: 32`, `mcp_tool: 32` | Per-effect-kind quotas. |

### 2b.2 Numeric Safety, Value Isolation & Traps vs. Errors

- **Checked Arithmetic:** All `Int` arithmetic uses 64-bit signed `BigInt` (`checkInt64`); overflow traps `NUM_OVERFLOW`, division/modulo by zero traps `DIV_BY_ZERO`, shifts outside `0..63` trap `SHIFT_OUT_OF_RANGE`. All `Float` results reject `NaN`/`±Infinity` (`FLOAT_NON_FINITE`) and normalize `-0.0` to `0.0`.
- **Pure Value Semantics:** Every container assignment, argument pass, and builtin mutation deep-clones values (`deepCloneSpl`). There is zero reference aliasing across variables or frames.
- **Catchable `Error` vs. Uncatchable VM Traps:**
  - **Catchable (`try/catch`, `try?`):** `MODEL_SCHEMA_ERROR`, `MODEL_OUTPUT_TRUNCATED`, `DECISION_ERROR`, `POLICY_DENIED`, `FS_NOT_FOUND`, `FS_ERROR`, `WEB_ERROR`, `SHELL_ERROR`, `TOOL_ERROR`, `JSON_PARSE_ERROR`, `CAST_ERROR`, `ENCODING_ERROR`, `REGEX_ERROR`, `INVALID_ARGUMENT`.
  - **Uncatchable Traps (always halt immediately & roll back durable `state`):** `LIMIT_EXCEEDED`, `NUM_OVERFLOW`, `DIV_BY_ZERO`, `FLOAT_NON_FINITE`, `SHIFT_OUT_OF_RANGE`, `INDEX_OUT_OF_BOUNDS`, `REPLAY_DIVERGENCE`, `UNHANDLED_ERROR`, `VM_INVARIANT_VIOLATION`.

### 2b.3 The Four SHA-256 Checksums

All digests use standard UTF-8 SHA-256 hex (`createHash("sha256").update(data).digest("hex")` in `src/canonical.ts`):

| Digest | Input Hashed | Canonicalization Rules |
|---|---|---|
| **`source_sha256`** | LF-normalized `.spl` source text (`\r\n`/`\r` → `\n`) | Identical across Windows and Unix; changes on any source edit. |
| **`catalog_sha256`** | `canonicalJsonStringify(normalizedCatalog)` | Keys sorted by Unicode code point. Comments, whitespace, TOML vs. JSON syntax, and non-capability tables (`[workflow]`, `[package]`, `[exports]`, `[dependencies]`) **never** alter `catalog_sha256`—only policy/capability changes do. |
| **Package `sha256`** | `canonicalJsonStringify(files)` | Maps `{ [relPath]: lfNormalizedContent }` for the package manifest (`spl.toml` / `catalog.toml`) plus every exported `.spl` module file, sorted by key. |
| **`lock_sha256`** | `serializeLockfile(lock)` (canonical `spl.lock` TOML) | Packages sorted by `name`; `capabilities` and `dependencies` arrays sorted by code point. Covers every pinned dependency's version, source, and content `sha256`. |

### 2b.4 Static Capability Auditing (`spl audit`)

`auditProjectDependencies` (`src/linker.ts`) + `resolveDependencies` (`src/package.ts`) enforce **two independent security checks** on every dependency (and transitively on sub-dependencies):

1. **Manifest-level check (`validateDependencyDeclaredCapabilities`):** Every capability declared in a dependency's own manifest (`[models]`, `[decisions]`, `[fs]`, `[web.search]`, `[web.fetch]`, `[env]`, `[shell]`, `[tools]`, `[mcp]`) **must** be explicitly granted by the host in `[dependencies.<name>.grant.*]`. Even if the dependency's `.spl` code does not call that capability yet, ungranted manifest capabilities immediately fail `spl audit`, `spl install`, `spl check`, `spl run`, and `spl build` with a `Capability audit error`.
2. **AST-level check (`checkProgram(linkedAst, pkg.attenuatedCatalog)`):** Every `.spl` module in the dependency is statically type- and capability-checked against its **attenuated** catalog (which defaults to empty / pure if no `.grant` table exists). Attempting any ungranted effect fails compilation before execution.

---

## 3. Multi-Module Projects

SPL supports Cargo-style modular packages with explicit `pub` exports, capability attenuation, lockfile pinning (`spl.lock`), local/Git/sparse-registry sources, and AST-level linking.

### 3.1 App vs Library Packages (`spl.toml` or `catalog.toml`)

SPL packages come in two kinds (`[package].kind = "app" | "lib"`):
- **App package (`kind = "app"`, created by `spl init [dir]`):** Declares an `[entry]` table (`file`, optional `fn`, and optional `[entry.inputs]`). Run, check, inspect, audit, or build it directly with `spl run`, `spl check`, `spl inspect`, `spl audit`, or `spl build` (no `.spl` filename needed!).
- **Library package (`kind = "lib"`, created by `spl init --lib [dir]`):** Declares `[exports].modules` for reuse by apps and other libraries via `use <pkg>::...`. Attempting `spl run` directly on a library package raises a clear error pointing to its exported modules.

Both `spl.toml` and `catalog.toml` use the exact same manifest parser (`parsePackageManifestText`). Auto-discovery checks `spl.toml` → `catalog.toml` → `catalog.json`. (When `kind` is omitted, `[entry]` infers `"app"` and `[exports].modules` infers `"lib"`.)

```text
my_app/
├── catalog.toml              # [package] kind = "app" + [entry] + master capability ceiling
├── spl.lock                  # Canonical lockfile with source sha256 + capabilities_sha256
├── src/
│   ├── main.spl              # App entry point ([entry].file)
│   ├── fetcher.spl           # Sibling module (imported via `use self::fetcher::{ ... }`)
│   └── fetcher.toml          # Optional per-file capability sidecar
└── dependencies/             # Auto-discovered vendored dependencies (no [dependencies] table needed!)
    └── math_pkg/
        ├── catalog.toml      # [package] kind = "lib" + [exports]
        ├── .spl-import.json  # Pinned source_sha256 + capabilities_sha256 receipt
        └── src/
            └── math_pkg.spl  # pub fn / pub type definitions
```

**Importing a package into `dependencies/`:**
```bash
# Copies the package into ./dependencies/<name>/, checks capabilities against your
# catalog.toml upper cap, and pins source_sha256 + capabilities_sha256 (zero edits to catalog.toml!):
spl import ../package_to_import

# Optional hash pinning in CI / reproducible builds:
spl import ../package_to_import --source-sha256 <sha256> --capabilities-sha256 <sha256>

# Also supports .splpkg archives and --git <url> (--tag / --rev / --branch):
spl import ./math_pkg-0.1.0.splpkg
spl import --git https://github.com/org/math_pkg.git --tag v0.1.0
```
Every subsequent `spl check`, `spl run`, `spl audit`, and `spl build` auto-discovers `dependencies/<name>/`, re-verifies both `source_sha256` and `capabilities_sha256` against `.spl-import.json` / `spl.lock`, and rejects any post-import tampering.

**Library package (`packages/math_pkg/spl.toml`):**
```toml
[package]
name = "math_pkg"
version = "0.1.0"
kind = "lib"
spl_version = "5"
description = "Pure math helpers"

[exports]
modules = ["src/math_pkg.spl"]
```

**App package (`spl.toml`):**
```toml
[package]
name = "my_app"
version = "0.1.0"
kind = "app"
spl_version = "5"

[entry]
file = "src/main.spl"
# fn = "run"               # optional default function name (defaults to `main` if present)

[entry.inputs]             # optional default inputs / arguments for `spl run`
repo = "octocat/Hello-World"

[dependencies.math_pkg]
path = "./packages/math_pkg"
```

```bash
# Run, check, inspect, or audit the app package directly (zero file args needed):
spl run
spl run --arg repo=octocat/Hello-World
spl check
spl inspect
spl audit
spl build . --target ts
```

### 3.2 Importing Symbols (`use`)

```spl
module main_workflow;

use math_pkg::{ clamp_score, ScoreBox };   // external package symbol list
use self::fetcher::{ load_page };          // intra-package sibling module (src/fetcher.spl or fetcher.spl)
// Also supported:
// use math_pkg::clamp_score;              // single symbol
// use math_pkg;                           // all pub symbols in package
// use math_pkg::submodule::symbol;        // specific submodule symbol
// use self::helpers::clean;               // single pub symbol from sibling module
// use self::helpers;                      // all pub symbols from sibling module
```

### 3.3 Intra-Package Multisource Modules & Split Per-File Capabilities

Split a single project across multiple `.spl` files without creating separate packages using **`use self::<submod>::...`** and optional per-file capability sidecars (**`<stem>.toml`** next to `<stem>.spl`):

```text
my_app/
├── spl.toml                 # optional root ceiling (or empty for pure bottom-up split mode)
├── workflow.spl             # entry point (imports self::reader, self::helpers)
├── workflow.toml            # sidecar: grants ONLY workflow.spl capabilities (e.g. [fs] out = "readwrite")
└── src/
    ├── reader.spl           # sibling module
    ├── reader.toml          # sidecar: grants ONLY src/reader.spl capabilities (e.g. [fs] data = "read")
    └── helpers.spl          # no sidecar -> pure (0 capabilities in bottom-up split mode)
```

How per-file capability scoping and master computation work:
1. **Least-privilege per-file static checking:** Each file's functions are statically verified strictly against its own `<stem>.toml` (or explicit `catalog = "..."` in `[[workflows]]`). `workflow.spl` cannot directly call `fs.read("data", ...)` even though `src/reader.spl` holds `"data"`.
2. **Optional root ceiling enforcement:** If the root `catalog.toml` / `spl.toml` declares any capabilities, every per-file `<stem>.toml` is strictly validated against that root ceiling (`validateCatalogWithinCeiling`); any over-privileged domain, FS permission, model, or tool fails immediately.
3. **Computed merged master capabilities:** When running `spl check`, `spl run`, `spl inspect`, `spl audit workflow.spl`, or `spl build`, the entry point transitively scans all reachable `use self::...` modules (rejecting cycles with `E_IMPORT_CYCLE`), computes the merged master `SignatureCatalog` + `master_catalog_sha256`, executes/transpiles with it, and prints the per-file + merged master capabilities summary:

```text
Computed merged master capabilities:
  Modules:
    - workflow.spl (entry, catalog: workflow.toml)  used: [fs:out:write]
    - src/helpers.spl (self::helpers, catalog: (pure — no catalog))  used: [pure — 0 capabilities]
    - src/reader.spl (self::reader, catalog: src/reader.toml)  used: [fs:data:read]
  Master capabilities (used): [fs:data:read, fs:out:write]
  Master catalog (declared): [fs:data[exists,list,read,stat,walk], fs:out[append,exists,list,read,stat,walk,write]]
  master_catalog_sha256: <sha256>
```

4. **Multi-file translation (`[[workflows]]`):** Declare ordered `[[workflows]]` blocks in `spl.toml` / `catalog.toml` (with optional per-step `catalog = "..."`) so `spl translate` generates helper modules first and automatically grammar-locks their `pub` exports as `use self::<submod>::{ ... };` when translating downstream files.

### 3.4 How Linking & Profile Remapping Work (`src/linker.ts`)

1. **Topological post-order audit:** Transitive dependencies and intra-package `use self::...` sibling graphs are sorted topologically (rejecting cycles with `E_IMPORT_CYCLE`) and audited against their attenuated or per-file capability catalogs.
2. **Deterministic symbol mangling:** External dependency symbols are renamed with `__pkg_<pkgName>__<modIndex>__<symbol>` and intra-package sibling symbols with `__self__<stem>__<modIndex>__<symbol>` so names never collide.
3. **Profile & root remapping:** When a host grants `[dependencies.summarizer.grant.models] extractor = "fast"`, the linker rewrites `model.ask("extractor", ...)` inside `summarizer` to target the host's `"fast"` profile (likewise for `decisions`, `fs` roots, and `shell` profiles).
4. **Dependency sources:**
   - **Local path:** `[dependencies.math_pkg]` with `path = "./packages/math_pkg"`
   - **Git repository:** `git = "https://github.com/org/pkg.git"`, `tag = "v1.0.0"` (also `rev` or `branch`; cached in `~/.spl/cache`, override via `SPL_CACHE_DIR`)
   - **Sparse registry:** `version = "1.2.3"`, `registry = "./my-registry"` or HTTP registry (`PUT /packages/<name>-<version>.splpkg`, `POST /index/<name>.json`)

---

## 4. `catalog.toml` and Restrictions

Everything omitted from `catalog.toml` (or `spl.toml`) is **disabled by default**. Shorthand syntax normalizes deterministically into the canonical `SignatureCatalog` schema before hashing `catalog_sha256`.

### 4.1 Full Annotated Example

```toml
# Optional embedded workflow for `spl translate` and `spl run`
[workflow]
output = "workflow.spl"
model = "gpt-6-luna"                # optional translator model override
max_attempts = 3
prompt = """
Fetch the latest rates and summarize the best deal.
"""

[workflow.inputs]
currency = "PLN"

# 1. LLM Generation Profiles (`model.ask`)
[models]
default = "gpt-6-luna"
# Full table form:
# [models.fast]
# model = "gpt-4.1-mini"
# max_output_tokens = 4096
# strict_schema = true
# temperature = 0
# timeout_ms = 60000

# 2. Classification Profiles (`model.decide`)
[decisions]
classifier_default = "gpt-6-luna"
# [decisions.router]
# model = "gpt-4.1-mini"
# top_logprobs = 20

# 3. Virtual-Root Filesystem Sandboxing (`fs.*`)
[fs]
workspace = "read"                  # read, exists, list, stat, walk (1 MB cap)
output = "readwrite"                # adds write, append

# 4. Web Search & SSRF-Protected HTTP Fetch (`web.*`)
[web.search]
enabled = true
max_results_cap = 5

[web.fetch]
domains = ["fakestoreapi.com", "api.frankfurter.dev"]  # alias: allowed_domains
methods = ["GET", "POST", "PUT", "DELETE"]             # alias: allowed_methods (default: GET, HEAD)
denied_domains = ["internal.example.com"]
block_private_ips = true                               # always-on SSRF protection by default
max_redirects = 3
max_response_bytes = 524288                            # 512 KB default
timeout_ms = 30000

# 5. Environment Variable Allowlist (`sys.env`)
[env]
allow = ["API_KEY"]

# 6. Pre-Approved Shell Templates (`shell.run`)
[shell.git_status]
command = "git status --porcelain -- ${path}"          # ${param} safely shell-quoted
cwd = "workspace"
args = { "path?" = "string" }
env_allowlist = ["PATH"]
timeout_ms = 10000
max_stdout_bytes = 65536
max_stderr_bytes = 65536

# 7. Typed Host JS Tools (`tool.<name>`)
[tools.score_risk]
args = { amount_cents = "int", tier = '"free" | "pro"' }
returns = { score = "float", flagged = "bool" }

# 8. Typed MCP Server Tools (`mcp.<server>.<tool>`)
[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', active = "bool" }

# 9. Logical Execution Limits
[limits]
max_steps = 100000
max_call_depth = 64
max_memory_bytes = 16777216
max_effects_total = 64

# 10. Attenuated Dependency Grants
# IMPORTANT: Use table headers `[dependencies.<name>]` — NOT inline `{ path = ... }` —
# whenever adding `[dependencies.<name>.grant.*]` (TOML 1.0 forbids extending inline tables).
[dependencies.fakestore]
path = "./packages/fakestore"

[dependencies.fakestore.grant.web.fetch]
domains = ["fakestoreapi.com"]
methods = ["GET", "POST", "PUT", "DELETE"]

[dependencies.summarizer]
path = "./packages/summarizer"

[dependencies.summarizer.grant.models]
extractor = "default"               # maps dep profile "extractor" -> host [models].default

[dependencies.summarizer.grant.fs]
workspace = "read"

[dependencies.summarizer.grant.env]
allow = ["API_KEY"]
```

### 4.2 Security Enforcement Details

- **Virtual FS (`src/host/fs_adapter.ts`):** Rejects null bytes, backslashes (`\`), absolute/drive paths, `..` traversal, and empty path segments. Resolves real paths with `fs.realpath` (and walks up ancestors for not-yet-created write targets) to block symlink escapes outside the mounted root.
- **Web SSRF & Header Safety (`src/host/web_adapter.ts`):** Performs DNS resolution on the initial URL and **every redirect hop**, blocking loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254/16`, `fe80::/10`), CGNAT (`100.64/10`), ULA (`fc00::/7`), and multicast/reserved IPs when `block_private_ips = true`. Strips `Authorization`, `Proxy-Authorization`, and `Cookie` automatically on cross-origin 3xx redirects.
- **Shell Injection Prevention (`src/host/shell_adapter.ts`):** Programs cannot supply arbitrary shell strings—only typed arguments to catalog-declared templates. Every `${param}` is escaped according to the target shell (`powershell`, `posix`, `cmd`), null optional params collapse cleanly, and child environments are stripped to `PATH` + `env_allowlist`.
- **Sensitive Header Redaction:** `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, and `X-Auth-Token` are sent live on the wire but replaced with `"[REDACTED]"` before writing traces or WAL files.

---

## 5. Transpilation to Python / TypeScript

`spl build` (`src/transpile.ts` + `src/transpile_runtime.ts`) compiles verified `.spl` modules—along with all linked dependencies—into idiomatic, standalone **TypeScript** or **Python 3.10+** packages with **zero external runtime dependencies**.

### 5.1 1:1 Construct Mapping

| SPL v5 | TypeScript (`--target ts`) | Python (`--target py`) |
|---|---|---|
| `pub type A = { id: Str, note?: Str };` | `export interface A { id: string; note?: string \| null; }` | `class A(TypedDict, total=False): id: Required[str]; note: NotRequired[str \| None]` |
| `type Loc = Single \| List;` | `export type Loc = Single \| List;` | `Loc = Single \| List` |
| `List[T]`, `Map[Str, T]`, `T?` | `T[]`, `Record<string, T>`, `T \| null` | `list[T]`, `dict[str, T]`, `T \| None` |
| `pub fn f(...) -> R` / `pub async fn` | `export function f(...): R` / `export async function` | `def f(...) -> R:` / `async def f(...) -> R:` |
| `json.parse(s) as Resp` | `_splDecodeJson<Resp>(json.parse(s), schema)` | `_spl_decode_json(_spl_json.parse(s), schema)` |
| `xs \|> seq.filter((x) => x > 0)` | `seq.filter(xs, (x) => x > 0)` | `_spl_seq.filter(xs, lambda x: x > 0)` |
| `for i in 1..=n` / `loop { ... }` | `for (const i of _splRange(1, n, true))` / `while (true)` | `for i in range(1, n + 1):` / `while True:` |
| `try? await expr` | `(await (async () => { try { return ... } catch { return null } })())` | `(await _spl_try_opt_async(...))` |

### 5.2 Emitted Package Structure & Running Transpiled Code

```bash
# TypeScript target
spl build . --target ts -o dist/ts
# Emits: dist/ts/{package.json, tsconfig.json, src/_spl_runtime.ts, src/index.ts, src/<mod>.ts}

# Python 3.10+ target
spl build . --target py -o dist/py
# Emits: dist/py/{pyproject.toml, <pkg>/_spl_runtime.py, <pkg>/__init__.py, <pkg>/<mod>.py}
```

**Built-in `DefaultSplHost`:** The emitted `_spl_runtime` sidecar includes a zero-dependency host pre-baked with your `SPL_CATALOG` policy (`OPENAI_API_KEY` for `model.ask`/`model.decide`/`web.search`, `web.fetch` domain/method/header enforcement, virtual `fs` roots, and `shell` profiles). Customize mounts or JS/Python tool handlers via `configureSplHost` / `configure_spl_host`, or replace the host entirely via `setSplHost` / `set_spl_host`.

**Running TypeScript output:**
```ts
import { configureSplHost, evaluate } from "./dist/ts/dist/index.js";
configureSplHost({ mounts: { workspace: "." } });
const result = await evaluate({ id: "1", amount_cents: 5000 });
```

**Running Python output** *(always import as a package from `dist/py` or install via `pip install -e dist/py` — do **not** run `python <pkg>/workflow.py` directly because modules use relative imports `from ._spl_runtime import ...`)*:
```bash
# From dist/py (via emitted __main__.py CLI entrypoint, or pip install -e dist/py):
python -m my_pkg evaluate --args '{"id": "1", "amount_cents": 5000}'

# Or from dist/ts (after npm run build):
node dist/cli.js evaluate '{"id": "1", "amount_cents": 5000}'
```

---

## 6. Command Line

All CLI commands live in `src/cli.ts`. When `-c` is omitted, manifests are auto-discovered nearest to the target `.spl` file (walking up parent directories, then `cwd`) in order: `spl.toml` → `catalog.toml` → `catalog.json`.

| Command | Purpose & Key Flags |
|---|---|
| `spl init [dir] [--lib [-n pkg]] [--force]` | Scaffolds a starter self-contained `catalog.toml` (`gpt-6-luna` default + embedded `[workflow]`), or a library package (`spl.toml` + `src/<pkg>.spl`) with `--lib`. |
| `spl translate [file\|-] [-c cat.toml] [-m model] [--temperature n] [--max-attempts 3] [-o out.spl] [--no-stream] [--json]` | Translates `[workflow].prompt` (or prose file) via catalog- & dependency-locked Lark CFG with compile-repair loop. |
| `spl create <out.spl> "<prompt>" [--allow-model p] [--fs root=read] [--web-fetch-domain d] [--inherit-catalog] [--save-toml] [--dry-run] [--force]` | *(alias: `spl gen`)* Creates a new verified `.spl` module directly from a CLI prompt without hand-authoring a `.toml` or `.txt`. Pure (0 capabilities) by default; capability flags are validated against the parent `catalog.toml` ceiling and saved to a `<stem>.toml` sidecar automatically. |
| `spl inspect <file.spl> [-c cat.toml] [--json]` | Prints `source_sha256`, `catalog_sha256`, `lock_sha256`, required capabilities, inputs, state, and exported functions. |
| `spl check <file.spl\|-> [-c cat.toml] [-q]` | Parses, links dependencies, audits capabilities, and type-checks without executing. |
| `spl run <file.spl\|cat.toml\|prose.txt> [cat.toml] [options]` | Executes `.spl` in the AST interpreter. If a named module is run without `--fn`, opens an **interactive function picker** with default values and JSON/plain/`@file` argument prompts. Key flags: `--fn <name>`, `-i <inputs.json>`, `--arg k=v\|@file`, `-s <state.json>`, `--commit-state`, `--mount root=dir`, `--js-tools mod.mjs`, `--mcp-config mcp.json`, `--mcp-module mod.mjs`, `--wal wal.jsonl`, `--trace-out trace.json`, `--json`, `--result-only`. |
| `spl replay <file.spl> [-c cat.toml] -t <trace.json> [--strict] [--wal wal.jsonl]` | Strictly verifies a recorded trace offline (0 live calls) or resumes a crashed run from a WAL. |
| `spl import <spec.yml\|json\|url> [-n pkg] [-o dir] [--base-url url] [-c cat.toml] [--no-add] [--json]` | Generates a typed SPL package from an OpenAPI 3.x spec and wires `[web.fetch]`, `[dependencies.<pkg>]`, `[dependencies.<pkg>.grant.web.fetch]`, and `spl.lock`. |
| `spl add <name[@ver]> [--path dir \| --git url [--tag\|--rev\|--branch] \| --registry dir\|url] [-c cat.toml]` | Adds a `[dependencies.<name>]` table (default pure), runs capability audit, and updates `spl.lock`. |
| `spl grant <dep> [--from-manifest \| --model dep=host \| --decision dep=host \| --fs root=read \| --web-search \| --web-fetch-domain d \| --web-fetch-method M \| --env VAR \| --shell p \| --tool t \| --mcp srv.tool]` | Grants attenuated host capabilities to `<dep>` (auto-upgrading inline entries), verifies with `spl audit`, and updates `spl.lock`. |
| `spl remove <name> [-c cat.toml]` | Removes a dependency and its `.grant` tables and updates `spl.lock`. |
| `spl install [--frozen] [--registry dir\|url] [-c cat.toml]` | Fetches, caches, audits capabilities, and verifies/writes `spl.lock` (`--frozen` fails on any missing/mismatched SHA-256 in CI). |
| `spl update [name] [--registry dir\|url] [-c cat.toml]` | Re-resolves dependencies, re-audits capabilities, and refreshes `spl.lock`. |
| `spl audit [dir\|cat.toml] [--registry dir\|url] [--json]` | Verifies manifest & AST capability attenuation and prints the capability tree + `lock_sha256`. |
| `spl pack [dir] [-o out.splpkg]` | Creates a deterministic, gzipped, SHA-256-verified `.splpkg` archive. |
| `spl publish [dir] --registry <dir\|url>` | Packs and publishes `.splpkg` to a local or HTTP sparse registry (or `$SPL_REGISTRY`). |
| `spl build <file.spl\|dir\|cat.toml> --target <ts\|py> [-o out_dir] [--registry dir\|url]` | Transpiles an `.spl` file or package + linked dependencies to TypeScript or Python. |
| `spl refactor <file.spl> --fn <name> "<instruction>" [--dry-run] [--allow-signature-change] [--allow-new-capabilities] [--json]` | Refactors an existing function using graph-sliced context, `fn_refactor` Lark CFG decoding, byte-span splicing, and signature/capability invariant checks. Also supports deterministic `spl refactor rename <file> <old> <new>` and `spl refactor move <src> --fn <name> --to <dst>`. |

**Exit Codes:** `0` = success, `1` = compile/CLI/audit error, `2` = runtime VM trap (`trace.result.status === "trap"`).

---

## 7. OpenAPI Imports

`src/openapi.ts` turns any OpenAPI 3.x YAML or JSON specification (local file or HTTP URL) into a pure-SPL package built over `web.fetch`. Because it introduces **no bespoke effect namespace**, generated API clients inherit SPL's capability auditing, lockfile pinning, header redaction, strict offline replay, and TS/Python transpilation automatically.

### 7.1 What `spl import` Handles

- **Zero-dependency YAML 1.2 subset + JSON parser:** Supports mappings, sequences, block scalars (`|`, `>`), multi-line quoted/plain/flow scalars, and detects HTML responses from WAF/login portals with a helpful error message.
- **Server URL variable expansion:** Expands templates like `https://{environment}.sabre.com{basePath}` using `default` and `enum` values so every environment host is collected into `[web.fetch].allowed_domains`.
- **Schema → SPL Type Compiler:**
  - `components.schemas` topologically sorted; cyclic `$ref` schemas safely fall back to `Json` to satisfy SPL's non-recursive type checker.
  - Non-required properties emit optional `field?: T` fields; `allOf` merges object schemas and passes through single-element `allOf: [{ $ref }]` aliases; `oneOf`/`anyOf` merges polymorphic object variants.
  - String `enum` arrays compile to closed string literal unions (`"USD" | "EUR" | "PLN"`).
- **Parameters, Headers & Bodies:**
  - Every generated function takes `config: ClientConfig` (`{ base_url?: Str, headers?: Map[Str, Str] }`), merges default `Content-Type`/`Accept` and OpenAPI `in: header` parameters with `config.headers`, strips `null` fields via `json.strip_nulls()`, and decodes JSON responses permissively (`json.parse(resp.body) as RespType`).
  - **Array query parameters:** `explode: true` (OpenAPI default) serializes as repeated keys (`?tags=a&tags=b%20c`); `explode: false` serializes as comma-joined values (`?symbols=USD%2CPLN`), omitting empty lists.
  - **Form bodies (`application/x-www-form-urlencoded`):** Encoded via `str.url_encode` over `Map[Str, Str]`.
- **Self-verification & auto-wiring:** Generated SPL is immediately type-checked via `checkSource` before writing to disk. Unless `--no-add` is passed, `wireImportedPackageIntoCatalogToml` updates your `spl.toml` or `catalog.toml` (`[web.fetch]` + `[dependencies.<pkg>]` + `[dependencies.<pkg>.grant.web.fetch]`) and writes `spl.lock`.

### 7.2 End-to-End Example

```bash
mkdir my_store_app && cd my_store_app
spl init

# Import two live public OpenAPI 3.x specs directly from URLs:
spl import https://fakestoreapi.com/docs-data --name fakestore --base-url https://fakestoreapi.com
spl import https://api.frankfurter.dev/v1/openapi.json --name frankfurter

# Verify dependency capabilities & lockfile:
spl audit
```

Calling an imported endpoint with custom auth headers:
```spl
use sabre_flight_search::{ flight_search_post, FlightSearchRequest };

let res = await flight_search_post(req, #{
  headers: #{ "Authorization": `Bearer ${token}` }
});
```

---

## 8. MCP Integration with Example

SPL natively integrates **Model Context Protocol (MCP)** servers via `src/host/mcp_client.ts` (`McpClientManager`) and `src/host/tools_adapter.ts` (`ToolsAdapter`).

### 8.1 How MCP Calls Are Secured & Executed

1. **Static Gate:** Every `await mcp.<server>.<tool>(args)` call must be explicitly declared in `catalog.toml` under `[mcp.<server>.<tool>]` with typed `args` and `returns`. Undeclared MCP servers or tools are unreachable in the Lark CFG and rejected by the static checker (`E_UNKNOWN_CAPABILITY`).
2. **Transports (`McpClientManager`):**
   - **Stdio (`command` / `args` / `env` / `cwd`):** Spawns the external MCP server with `shell: false`, runs the JSON-RPC 2.0 `initialize` + `notifications/initialized` handshake (`protocolVersion: "2024-11-05"`), and invokes `tools/call` over newline-delimited JSON-RPC.
   - **Streamable HTTP / SSE (`url` / `headers`):** Sends JSON-RPC 2.0 POSTs with `Accept: application/json, text/event-stream`, tracks `Mcp-Session-Id` headers across calls, and parses both JSON and SSE `data:` responses.
   - Environment placeholders `${VAR_NAME}` in `env` and `headers` are expanded automatically from `process.env`.
3. **Runtime Boundary Validation:** Results (`structuredContent` or parsed text `content`) are strictly validated against the declared `returns` JSON Schema before entering the SPL interpreter. Timeout or protocol failures raise a catchable `TOOL_ERROR` (`isError: true` also maps to `TOOL_ERROR`).
4. **Custom Bridges:** Pass `--mcp-module ./bridge.mjs` exporting `export default async function(server, tool, args) { ... }` for in-process adapters or mocks.

### 8.2 Complete Runnable MCP Example

**1. `catalog.toml` — Declare allowed MCP tool & closed schemas:**
```toml
[models]
default = "gpt-6-luna"

[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }
timeout_ms = 10000
```

**2. `mcp.json` — Configure stdio and/or HTTP MCP servers:**
```json
{
  "mcpServers": {
    "crm": {
      "command": "node",
      "args": ["./crm_mcp_server.mjs"],
      "env": {
        "CRM_API_TOKEN": "${CRM_API_TOKEN}"
      }
    },
    "remote_kb": {
      "url": "https://mcp.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer ${KB_TOKEN}"
      }
    }
  }
}
```

**3. `crm_mcp_server.mjs` — Minimal zero-dependency stdio MCP server:**
```js
import * as readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "crm", version: "1.0.0" } }
    }) + "\n");
  } else if (req.method === "tools/call" && req.params?.name === "get_customer") {
    const id = req.params.arguments?.customer_id;
    const payload = id === "cust_42"
      ? { tier: "enterprise", account_age_days: 730 }
      : { tier: "free", account_age_days: 14 };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: JSON.stringify(payload) }] }
    }) + "\n");
  }
});
```

**4. `triage.spl` — Call the MCP tool inside SPL with static & runtime checks:**
```spl
module crm_triage;

pub async fn check_priority(customer_id: Str) -> { priority: Str, tier: Str } {
  let cust = await mcp.crm.get_customer(#{ customer_id });
  if cust.tier == "enterprise" and cust.account_age_days >= 365 {
    return #{ priority: "p0_vip", tier: cust.tier };
  }
  return #{ priority: "standard", tier: cust.tier };
}
```

**5. Run & record a replayable trace:**
```bash
spl run triage.spl -c catalog.toml --fn check_priority \
  --arg customer_id=cust_42 \
  --mcp-config mcp.json \
  --trace-out trace.json
```

---

## 9. Tracing and Replay

Every `spl run` produces a canonical **`NormativeTrace`** (`src/interpreter.ts`) that turns non-deterministic external calls (LLMs, HTTP APIs, MCP servers, shell commands) into an auditable, byte-reproducible execution record.

### 9.1 `NormativeTrace` Structure

```json
{
  "spec_version": "5",
  "module": "crm_triage",
  "entry_fn": "check_priority",
  "entry_args": { "customer_id": "cust_42" },
  "source_sha256": "e3b0c442...",
  "catalog_sha256": "9f86d081...",
  "lock_sha256": "355379ae...",
  "inputs": {},
  "initial_state": {},
  "limits": { "max_steps": 100000, "max_call_depth": 64, "...": "..." },
  "effects": [
    {
      "seq": 0,
      "kind": "mcp_tool",
      "target": "crm.get_customer",
      "args": { "customer_id": "cust_42" },
      "outcome": {
        "status": "ok",
        "value": { "account_age_days": 730, "tier": "enterprise" }
      }
    }
  ],
  "result": {
    "status": "ok",
    "value": { "priority": "p0_vip", "tier": "enterprise" },
    "final_state": {},
    "metrics": { "steps": 14, "peak_call_depth": 1, "peak_memory_bytes": 412, "effects_count": 1 }
  }
}
```

- **Canonical comparison (`stripNonNormativeMeta` / `canonicalTraceJson`):** Volatile telemetry like `latency_ms` or `provider_request_id` lives exclusively inside `non_normative_meta` and is stripped before normative equality checks.
- **Secret-free persistence:** Sensitive `web.fetch` headers (`Authorization`, `Cookie`, `X-Api-Key`, etc.) are redacted to `"[REDACTED]"` in both `NormativeTrace` and WAL entries—and both live runs and strict replays compare against the redacted canonical args so replay succeeds offline without ever storing secrets on disk.

### 9.2 Three Execution Modes (`replayMode`)

| Mode | Trigger | Behavior |
|---|---|---|
| **`live`** | Default `spl run` | Dispatches every effect to `HostRuntime`, records `EffectRecord` sequentially, commits durable `state` atomically only on clean return. |
| **`strict_replay`** | `spl replay <file.spl> -t trace.json --strict` | Performs **zero live calls**. Verifies `source_sha256`, `catalog_sha256`, and `lock_sha256`. On every effect `seq`, asserts byte-identical `(seq, kind, target, canonical_args)`. Any mismatch or exhausted log raises an **uncatchable `REPLAY_DIVERGENCE` trap** (cannot be caught by `try/catch`). |
| **`recovery`** | `spl run ... --wal run.jsonl` or `spl replay ... --wal run.jsonl` | Reads previously completed effects from an append-only JSONL Write-Ahead Log (`run.jsonl`), replays them deterministically without re-executing side effects, and seamlessly switches to live dispatch once the WAL prefix is exhausted—continuing to append each new effect as it completes. |

### 9.3 CLI Examples for Replay & Crash Recovery

```bash
# 1. Record a live run with crash-safe WAL + final trace
spl run workflow.spl -c catalog.toml --wal run.wal.jsonl --trace-out trace.json -s state.json --commit-state

# 2. If the process crashed mid-run after effect #3, resume without re-running effects #0..#3:
spl run workflow.spl -c catalog.toml --wal run.wal.jsonl --trace-out trace.json -s state.json --commit-state

# 3. Verify byte-identical execution completely offline (0 API keys or network required):
spl replay workflow.spl -c catalog.toml --trace trace.json --strict
```

---

## 10. Safe Refactoring (`spl refactor`)

SPL v5 supports both **AI-driven semantic refactoring** and **100% deterministic compiler refactoring** via `src/refactor.ts` and `refactorFunctionWithAi` in `src/host/openai_adapter.ts`. Rather than serializing raw ASTs to the LLM, SPL pairs **plain SPL text + narrowed Lark CFG decoding** for semantic edits with a **host-side Symbol, Call, Type & Capability Graph** for context slicing, mechanical edits, and invariant verification.

### 10.1 Host Program Graph (`buildPackageRefactorGraph`)

Before modifying any file, SPL indexes the package's `.spl` modules and sidecar `<stem>.toml` catalogs into a coarse graph:

- **Nodes:** files, `fn` declarations (with exact byte `Span` including leading `pub`, `nameSpan`, and per-function `CheckedFunction.capabilities`), and `type` declarations.
- **Edges:** intra-file and `use self::...` call sites, transitive type references, `use` imports (with exact `itemSpans`), and per-function capability requirements.
- **Transactional In-Memory Verification:** Multi-file edits are verified via `linkAndCheckSource(..., { sourceOverrides })` across every modified file and importing caller **before** writing a single byte to disk (and without modifying disk under `--dry-run`).

### 10.2 AI Semantic Refactoring (`spl refactor <file.spl> --fn <name> "<instruction>"`)

1. **Graph-Sliced Context (`prepareAiRefactorContext`):** Sends the LLM only the target function's plain SPL source, read-only file headers (`module`, `use`, `input`, `state`), relevant `type` declarations, callable function signatures (not bodies), and known package callers.
2. **Scoped Lark CFG (`fragmentMode: "fn_refactor"`):** Restricts the grammar start rule to `type_decl* (fn_decl | main_fn_decl)+`—preventing the model from emitting `module`, `use`, `input`, `state`, or rewriting unrelated functions while still allowing it to extract private helper functions and helper `type` aliases.
3. **Byte-Exact Span Splicing:** Splices the generated fragment directly at `[fn.span.offset, fn.span.endOffset]`, preserving all surrounding comments, imports, and sibling functions byte-for-byte.
4. **Static Invariant Repair Loop (`spliceAndVerifyAiRefactor`):** Every candidate is type-checked across the target file and all package callers, enforcing:
   - **Signature preservation (default):** Rejects `pub`, `async`, parameter, or return type drift with `E_REFACTOR_SIGNATURE_CHANGED` (override with `--allow-signature-change`).
   - **No capability escalation (default):** Rejects any newly introduced capability not previously used by the target function with `E_REFACTOR_NEW_CAPABILITY` (override with `--allow-new-capabilities`; always bounded by the file's `<stem>.toml` sidecar and master `catalog.toml` ceiling).

### 10.3 Deterministic Compiler Refactors (`rename` & `move`)

| Command | Zero-LLM Behavior & Guarantees |
|---|---|
| `spl refactor rename <file.spl> <old> <new> [--dry-run] [--json]` | Scope-aware AST identifier-span rewrite of any `fn` or `type` across `<file.spl>` and every package file importing it via `use self::...`. Ignores shadowed local variables, blocks name collisions/reserved words, and verifies every affected file compiles before committing. |
| `spl refactor move <src.spl> --fn <name> --to <dst.spl> [--dry-run] [--json]` | Moves `<name>` to an existing or newly created sibling module `<dst.spl>`, promotes to `pub` if `<src.spl>` still calls it, propagates required `use` imports, rewrites `use self::<src>::...` → `use self::<dst>::...` across all callers, rejects private-dependency or circular-import hazards, and verifies that `<dst>`'s sidecar `.toml` and master `catalog.toml` ceiling cover every capability used by `<name>`. |

### 10.4 CLI Examples

```bash
# 1. AI semantic refactor (preserves signature & capabilities by default; preview with --dry-run)
spl refactor src/my_fetcher.spl --fn fetch_repo "add try? fallback and extract URL normalization helper" --dry-run

# 2. Allow adding a sidecar-permitted capability during refactor
spl refactor src/my_fetcher.spl --fn fetch_repo "log status and retry once on 5xx" --allow-new-capabilities

# 3. Deterministic cross-package rename (updates callers and `use self::...`)
spl refactor rename src/my_fetcher.spl fetch_repo get_repo

# 4. Deterministic cross-module move (checks destination sidecar .toml + master ceiling)
spl refactor move src/my_fetcher.spl --fn format_slug --to src/urls.spl
```
