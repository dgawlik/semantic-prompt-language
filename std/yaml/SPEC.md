# SPL Standard Library: `std/yaml` Specification

> **Package**: `yaml` (`std/yaml/`, `kind = "lib"`)  
> **Implementation**: Pure SPL v6 (zero `extern fn`, zero `ffi` effects, `effects = []`)  
> **Targets**: Identical semantics on ESM JS/TS backend and native `--target wasm-gc` backend  
> **Standard**: YAML 1.2 Core Schema (strict finite-number & soundness adaptation for SPL v6)

---

## 1. Goals & Design Invariants

1. **Zero Effects & Dual-Target Portability**: Implemented 100% in pure SPL v6 with no JS FFI. `spl audit std/yaml` reports zero inferred effects, and all public APIs and tests execute identically under both JS and WasmGC.
2. **SPL v6 Soundness Compliance**:
   - **No runtime traps on untrusted input**: Malformed syntax, numeric overflow, `.inf`/`.nan`, cyclic aliases, billion-laughs expansion, deep nesting, invalid options, and cyclic `YamlValue` graphs all return `Result::Err(YamlError)` — never `SplTrap`.
   - **Strictly finite numbers**: `YamlValue::Number(number)` upholds SPL's finite IEEE-754 float64 invariant (`-0` normalized to `0`; `.inf`, `-.inf`, `.nan`, and overflow to `±Infinity` are rejected with `NonFiniteNumber`).
   - **No shared mutable aliasing from YAML aliases**: Expanding `*anchor` deep-clones the anchored subtree so mutating one branch of a parsed `YamlValue` never silently mutates another branch.
3. **Strict YAML 1.2 Core Schema**:
   - Booleans are strictly `true`/`True`/`TRUE` and `false`/`False`/`FALSE` (YAML 1.1 `yes`/`no`/`on`/`off` remain strings — eliminating the "Norway problem").
   - Duplicate mapping keys are rejected with `DuplicateKey` (YAML 1.2 §3.2.1.1).
   - `<<` is treated as an ordinary literal string key `"<<"` (no YAML 1.1 merge-key magic).
4. **Round-Trip Correctness**:
   - For every finite, acyclic `YamlValue` `v` within `max_depth`: `parse(stringify(v)?)? == v`.
   - For every finite, acyclic `docs: Array[YamlValue]` within `max_depth`: `parse_all(stringify_all(docs)?)? == docs`.

---

## 2. Package Layout & Public Exports

Because SPL v6 links external `import yaml::{...}` directly against the package root module (`src/lib.spl`), all public nominal types and API entry points are declared in `std/yaml/src/lib.spl`, while pure, zero-cycle helper modules separate low-level responsibilities:

```text
std/yaml/
├── spl.toml          # [package] name = "yaml", version = "0.1.0", kind = "lib"
├── SPEC.md           # This specification
├── SPRINTS.md        # Concentric sprint checklist
└── src/
    ├── lib.spl       # Public types, constructors/accessors, Eq, parser, serializer & tests
    ├── chars.spl     # Line/char scanning, whitespace/newline normalization, escape encoding/decoding
    ├── schema.spl    # YAML 1.2 Core Schema scalar classification, numeric parsing & tag resolution
    └── format.spl    # Safe scalar quoting, multiline literal formatting & indentation helpers
```

---

## 3. Data Model & Public API

### 3.1 Core Types

```spl
pub enum YamlValue {
  Null,
  Bool(boolean),
  Number(number),
  String(string),
  Sequence(Array[YamlValue]),
  Mapping(Map[string, YamlValue]),
}

pub struct YamlError {
  code: string,      // Machine-readable error code (see §7)
  message: string,   // Human-readable diagnostic
  line: number,      // 1-indexed line number (0 for non-positional errors)
  column: number,    // 1-indexed column number (0 for non-positional errors)
}

pub struct YamlParseOptions {
  max_depth: number,            // Default: 64 (>= 1)
  max_alias_expansions: number, // Default: 1024 (>= 0)
  max_nodes: number,            // Default: 100000 (>= 1)
}

pub struct YamlStringifyOptions {
  indent: number,      // Default: 2 (1..=8)
  sort_keys: boolean,  // Default: false (preserves Map insertion order)
  flow_level: number,  // Default: -1 (block style everywhere except empty []/{}; 0 = all flow; N > 0 = flow at depth >= N)
  max_depth: number,   // Default: 64 (>= 1)
}
```

- `YamlError` satisfies SPL's open `Error` row constraint `{ code: string, message: string, .. }` via nominal-to-row compatibility.
- Default option constructors:
  - `pub fn default_parse_options() -> YamlParseOptions`
  - `pub fn default_stringify_options() -> YamlStringifyOptions`

### 3.2 Equality (`impl Eq for YamlValue`)

Structural deep equality with depth guard (max depth 256 to prevent stack overflow on pathological user-mutated cyclic graphs):
- `Null == Null`
- `Bool(a) == Bool(b)` iff `a == b`
- `Number(a) == Number(b)` iff `a == b`
- `String(a) == String(b)` iff `a == b`
- `Sequence(a) == Sequence(b)` iff `a.len() == b.len()` and element-wise equal
- `Mapping(a) == Mapping(b)` iff `a.len() == b.len()` and every `(k, v)` in `a` exists in `b` with equal value (key-order independent).

### 3.3 Ergonomic Constructors & Inherent Methods

Constructors:
- `pub fn yaml_null() -> YamlValue`
- `pub fn yaml_bool(v: boolean) -> YamlValue`
- `pub fn yaml_number(v: number) -> YamlValue`
- `pub fn yaml_string(v: string) -> YamlValue`
- `pub fn yaml_seq(items: Array[YamlValue]) -> YamlValue`
- `pub fn yaml_map(entries: Array[(string, YamlValue)]) -> YamlValue` (inserts pairs in order into a fresh `Map[string, YamlValue]`)

Inherent methods on `YamlValue`:
- `pub fn is_null(self) -> boolean`
- `pub fn as_bool(self) -> Option[boolean]`
- `pub fn as_number(self) -> Option[number]`
- `pub fn as_string(self) -> Option[string]`
- `pub fn as_seq(self) -> Option[Array[YamlValue]]`
- `pub fn as_map(self) -> Option[Map[string, YamlValue]]`
- `pub fn get(self, key: string) -> Option[YamlValue]` (returns `None` if not a `Mapping` or key absent)
- `pub fn at(self, index: number) -> Option[YamlValue]` (returns `None` if not a `Sequence` or out of bounds)

### 3.4 Parsing & Serialization Entry Points

- `pub fn parse(input: string) -> Result[YamlValue, YamlError]`
- `pub fn parse_with(input: string, opts: YamlParseOptions) -> Result[YamlValue, YamlError]`
- `pub fn parse_all(input: string) -> Result[Array[YamlValue], YamlError]`
- `pub fn parse_all_with(input: string, opts: YamlParseOptions) -> Result[Array[YamlValue], YamlError]`
- `pub fn stringify(value: YamlValue) -> Result[string, YamlError]`
- `pub fn stringify_with(value: YamlValue, opts: YamlStringifyOptions) -> Result[string, YamlError]`
- `pub fn stringify_all(docs: Array[YamlValue]) -> Result[string, YamlError]`
- `pub fn stringify_all_with(docs: Array[YamlValue], opts: YamlStringifyOptions) -> Result[string, YamlError]`

---

## 4. Parsing Semantics (YAML 1.2 Core Schema)

### 4.1 Input Normalization & Lexical Rules
- Strip optional leading UTF-8 BOM (`\uFEFF`).
- Normalize `\r\n` and standalone `\r` line breaks to `\n`.
- Comments begin with `#` preceded by start-of-line or whitespace (outside quoted/block scalars) and run to end-of-line.
- **Tab indentation forbidden**: A tab character (`\t`) used in leading block indentation returns `InvalidIndentation`.

### 4.2 Document Streams & Empty Input
- Directives at the start of a document:
  - `%YAML 1.2` is accepted; any other `%YAML` version returns `UnsupportedDirective`.
  - `%TAG` directives are rejected with `UnsupportedDirective` (only standard `!!` Core Schema tags and verbatim `!<tag:yaml.org,2002:...>` are supported).
  - Directives must be followed by `---`.
- Document markers: `---` (start of document) and `...` (end of document) at column 0 followed by whitespace, comment, or EOF.
- Empty / whitespace-only / comment-only input:
  - `parse("")` -> `Ok(YamlValue::Null)`
  - `parse_all("")` -> `Ok([])`
- Multiple documents:
  - `parse` returns `Err(YamlError { code: "MultipleDocuments", ... })` when more than one document is present.
  - `parse_all` returns `Ok(docs)` with every document in order (e.g. `---\n---` -> `[Null, Null]`).

### 4.3 YAML 1.2 Core Schema Scalar Resolution (Plain Scalars)
Plain (unquoted) scalars are resolved in strict YAML 1.2 Core Schema order:
1. **Null**: `""` (empty node), `~`, `null`, `Null`, `NULL` -> `YamlValue::Null`
2. **Bool**: `true`, `True`, `TRUE` -> `YamlValue::Bool(true)`; `false`, `False`, `FALSE` -> `YamlValue::Bool(false)`
3. **Integer**:
   - Base-10: `[-+]?[0-9]+` -> `YamlValue::Number(n)` (via `.try_to[number]()`; overflow to non-finite -> `NonFiniteNumber`)
   - Base-8: `0o[0-7]+` -> parsed as unsigned octal to finite `number` (overflow -> `NonFiniteNumber`)
   - Base-16: `0x[0-9a-fA-F]+` -> parsed as unsigned hex to finite `number` (overflow -> `NonFiniteNumber`)
   - Leading-zero decimal like `0755` parses as decimal `755` (YAML 1.2 rule, NOT octal).
4. **Non-Finite Float Rejection**:
   - `[-+]?(\.inf|\.Inf|\.INF)` and `\.nan|\.NaN|\.NAN` -> `Err(YamlError { code: "NonFiniteNumber", ... })`
5. **Float**:
   - `[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?` (containing `.` or `e`/`E`) -> `YamlValue::Number(n)` (`-0` normalized to `0`; overflow -> `NonFiniteNumber`)
6. **String**: Anything else -> `YamlValue::String(text)`

### 4.4 Scalar Styles
- **Double-quoted (`"..."`)**: Always produces `YamlValue::String` (unless overridden by an explicit `!!` tag). Supports full YAML 1.2 escapes: `\\`, `\"`, `\/`, `\0`, `\a`, `\b`, `\t`, `\n`, `\v`, `\f`, `\r`, `\e`, `\ `, `\N` (`\u0085`), `\_` (`\u00A0`), `\L` (`\u2028`), `\P` (`\u2029`), `\xXX`, `\uXXXX`, `\UXXXXXXXX` (validated scalar value), escaped line breaks (`\` + `\n` folds newline and following indentation), and YAML multiline line-folding (single newline -> space, `n >= 2` newlines -> `n - 1` newlines).
- **Single-quoted (`'...'`)**: Always produces `YamlValue::String` (unless overridden by explicit tag). `''` decodes to `'`. Supports multiline line-folding.
- **Plain multiline scalars**: Continuation lines indented more than parent block context fold single line breaks to space and blank lines to `\n`.
- **Block scalars (`|` literal, `>` folded)**:
  - Header supports optional chomping (`-` strip, `+` keep, default clip) and optional explicit indentation indicator (`1`–`9`) in either order (`|2-` or `|-2`), followed by optional whitespace and `# comment`.
  - Literal `|` preserves line breaks; folded `>` folds non-indented non-empty lines with spaces while preserving blank lines and more-indented lines verbatim.

### 4.5 Collections & Mapping Keys
- **Block Sequences**: Lines starting with `-` followed by space, newline, or EOF at the sequence's indentation column. Supports compact nested sequences (`- - 1`) and compact block mappings (`- a: 1\n  b: 2`).
- **Block Mappings**: `key: value` where `:` is followed by space, tab, newline, or EOF; also supports explicit scalar keys (`? key\n: value`), empty null values (`key:`), and empty null keys (`: value`).
- **Flow Sequences (`[...]`) & Flow Mappings (`{...}`)**: Full nested support, multiline formatting, optional trailing comma, inline comments, implicit null values (`{a:}` or `{a}` -> `"a": null`).
- **Key Coercion**:
  - `String(s)` -> `s`
  - `Number(n)` -> `n.to[string]()`
  - `Bool(b)` -> `"true"` / `"false"`
  - `Null` -> `"null"`
  - `Sequence(_)` or `Mapping(_)` -> `Err(YamlError { code: "UnsupportedKey", ... })`
- **Duplicate Keys**: After key coercion, if `map.has(key_str)` is already `true`, return `Err(YamlError { code: "DuplicateKey", ... })`.

### 4.6 Explicit Tags (`!!` and `!<...>`)
- Supported tags:
  - `!!null` / `!<tag:yaml.org,2002:null>`
  - `!!bool` / `!<tag:yaml.org,2002:bool>`
  - `!!int` / `!<tag:yaml.org,2002:int>`
  - `!!float` / `!<tag:yaml.org,2002:float>`
  - `!!str` / `!<tag:yaml.org,2002:str>`
  - `!!seq` / `!<tag:yaml.org,2002:seq>`
  - `!!map` / `!<tag:yaml.org,2002:map>`
  - Non-specific `!` forces scalar to `YamlValue::String` (leaves collections as-is).
- Tag/node mismatches (e.g. `!!int "abc"`, `!!seq {a: 1}`, `!!str [1]`) return `Err(YamlError { code: "TagMismatch", ... })`.
- Unknown tags (e.g. `!custom`) return `Err(YamlError { code: "UnsupportedTag", ... })`.

### 4.7 Anchors (`&name`) & Aliases (`*name`)
- Anchors are scoped per document (cleared at each `---`).
- Redefining an anchor shadows the previous binding for subsequent aliases.
- Anchor names allow non-whitespace, non-flow-indicator characters (`[^ \t\r\n,\[\]{}]`).
- Undefined alias -> `UndefinedAlias`.
- Self-referential / cyclic alias (`&a [*a]`) -> `CyclicAlias`.
- Expanding an alias deep-clones the target value while incrementing `alias_expansions` (limit `opts.max_alias_expansions` -> `AliasLimitExceeded`) and `nodes` (limit `opts.max_nodes` -> `NodeLimitExceeded`).

---

## 5. Serialization Semantics (`stringify`)

### 5.1 Formatting Rules
- **Options validation**: `indent` must be an integer in `1..=8`, `max_depth >= 1`, else `InvalidOption`.
- **Cycle & depth safety**: Every recursive descent checks `depth > opts.max_depth` and returns `MaxDepthExceeded` (guarantees termination even on user-mutated cyclic `Array`/`Map` graphs).
- **Scalars**:
  - `Null` -> `"null"`
  - `Bool(true/false)` -> `"true"` / `"false"`
  - `Number(n)` -> `n.to[string]()` (guaranteed finite by SPL)
  - `String(s)`:
    - Emit plain (unquoted) when guaranteed safe to round-trip back as `YamlValue::String` in the current context (block value, flow value, or key).
    - In block value position (not key, not flow), multiline strings containing `\n` without non-printable control characters (`\r`, `\t`, `< 0x20`, `\x7F`) may be emitted as literal block scalars (`|`, `|-`, `|+`, with explicit indent indicator if leading line begins with spaces).
    - Otherwise emit as a double-quoted string with canonical YAML 1.2 escapes (`\\`, `\"`, `\n`, `\r`, `\t`, `\0`, `\xXX` / `\uXXXX`).
- **Collections**:
  - Empty `Sequence([])` -> `"[]"`; empty `Mapping({})` -> `"{}"`.
  - Block style (default when `flow_level < 0` or `depth < flow_level`):
    - Sequences use `- ` entries; mappings inside sequence items start compactly on the same line (`- key: val`) when non-empty.
    - Mappings use `key: value` for inline scalars/empty collections, and `key:\n<indented>` for non-empty nested block collections.
    - When `sort_keys == true`, mapping keys are sorted lexicographically (UTF-16 code-unit order via SPL `<`); otherwise `Map` insertion order is preserved.
  - Flow style (when `flow_level >= 0` and `depth >= flow_level`):
    - Sequences emit `[a, b, c]`; mappings emit `{k1: v1, k2: v2}`.
- **Multi-document (`stringify_all`)**:
  - Empty `docs` array -> `""`.
  - 1 document -> `stringify_with(docs[0], opts)`.
  - $N \ge 2$ documents -> each document prefixed by `---\n` (or `--- <inline>` if desired; using `---\n<doc>` uniformly ensures unambiguous parsing even for scalar/null documents).

---

## 6. Corner Cases & Stress-Test Matrix

| # | Scenario | Expected Behavior |
|---|----------|-------------------|
| C1 | Empty / whitespace / comment-only input | `parse` -> `Ok(Null)`, `parse_all` -> `Ok([])` |
| C2 | Multi-doc input passed to `parse` | `Err(MultipleDocuments)` |
| C3 | Norway problem (`yes`, `no`, `on`, `off`, `NO`) | Parsed as `YamlValue::String` (NOT `Bool`) |
| C4 | YAML 1.2 numbers (`0755`, `0o755`, `0x1f`, `-0.0`, `1e5`) | `755`, `493`, `31`, `0`, `100000` |
| C5 | Non-finite floats (`.inf`, `-.inf`, `+.Inf`, `.nan`, `1e400`) | `Err(NonFiniteNumber)` |
| C6 | Duplicate keys (`a: 1\na: 2` and `1: a\n"1": b` and `null: a\n~: b`) | `Err(DuplicateKey)` |
| C7 | Merge key literal (`<<: foo`) | Ordinary key `"<<"` with value `"foo"` |
| C8 | Complex collection key (`[a, b]: 1`, `? {a: 1}\n: 2`) | `Err(UnsupportedKey)` |
| C9 | Tab indentation (`\ta: 1`) | `Err(InvalidIndentation)` |
| C10 | Cyclic alias (`&a [*a]`) | `Err(CyclicAlias)` |
| C11 | Billion laughs exponential alias bomb | `Err(AliasLimitExceeded)` or `Err(NodeLimitExceeded)` |
| C12 | Deep nesting (`[[[[...]]]]` > `max_depth`) | `Err(MaxDepthExceeded)` |
| C13 | Anchor isolation across `---` document boundary | `Err(UndefinedAlias)` in doc 2 |
| C14 | Mutating an alias-expanded array/map | Does NOT mutate the original anchored branch |
| C15 | Cyclic user-mutated `YamlValue` passed to `stringify` | `Err(MaxDepthExceeded)` (no stack overflow) |
| C16 | Quoting hazards (`""`, `"true"`, `"null"`, `"123"`, `"a: b"`, `"#c"`, `"---"`, `" lead"`, `"a\nb\n"`) | Exact round-trip `parse(stringify(v)?)? == v` |
| C17 | Block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`, `|2-`, leading-space lines) | Exact YAML 1.2 chomping & folding |
| C18 | Explicit tags (`!!str 123`, `!!int "42"`, `!!int "bad"`, `!custom 1`) | `"123"`, `42`, `Err(TagMismatch)`, `Err(UnsupportedTag)` |
| C19 | Dual backend parity | JS and `--target wasm-gc` produce identical results |
| C20 | Effect audit | `spl audit std/yaml` reports `effects = []` |

---

## 7. Standard Error Codes (`YamlError.code`)

- `SyntaxError` — unexpected token, unclosed quote/bracket, malformed block/flow structure
- `InvalidIndentation` — bad indentation or tab character in block indentation
- `InvalidEscape` — unrecognized or malformed escape sequence in double-quoted string
- `NonFiniteNumber` — `.inf`, `-.inf`, `.nan`, or numeric overflow to non-finite float64
- `DuplicateKey` — duplicate mapping key after scalar key coercion
- `UnsupportedKey` — non-scalar (sequence/mapping) key
- `MultipleDocuments` — multiple YAML documents passed to single-document `parse`
- `UnsupportedDirective` — unsupported `%YAML` version or `%TAG` directive
- `UnsupportedTag` — unknown/custom tag outside YAML 1.2 Core Schema
- `TagMismatch` — explicit tag incompatible with node kind or scalar format
- `UndefinedAlias` — `*name` references an anchor not defined in the current document
- `CyclicAlias` — alias directly or indirectly references an enclosing anchor
- `AliasLimitExceeded` — alias expansion count exceeds `max_alias_expansions`
- `NodeLimitExceeded` — total materialized nodes exceed `max_nodes`
- `MaxDepthExceeded` — nesting depth exceeds `max_depth` (parser or serializer)
- `InvalidOption` — invalid `YamlParseOptions` or `YamlStringifyOptions` parameter
