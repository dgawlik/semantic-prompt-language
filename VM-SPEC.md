# SPL Virtual Machine (`spl-vm`) Specification

> **Status:** Normative Engineering Specification (VM v6 / Bytecode `SPLB 6`)
> **Related:** [SPL Language Specification (v5)](SPEC.md)
> **Implementation Root:** `./vm` (Rust library crate `spl_vm` + standalone executable `spl-vm`)
> **Keywords:** The key words `MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `MAY`, and `OPTIONAL` in this document are to be interpreted as described in RFC 2119.

---

## 1. Scope, Architecture, and Relationship to `SPEC.md`

This specification defines **`spl-vm`**, a standalone, native virtual machine implemented in **Rust** (under `./vm`) for executing compiled Semantic Prompt Language (SPL) bytecode produced by the TypeScript frontend (`src/compiler.ts`).

Unlike the earlier Node.js reference runtime (`src/vm.ts` + `src/host/*`), where the VM delegated effects to an embedding JavaScript host:

1. **Self-contained effect runtime:** All language effects—model generation (`model.ask`), closed-set decisions (`model.decide`), web search (`web.search`), hardened web fetch (`web.fetch`), capability-based virtual filesystem I/O (`fs.*`), preconfigured shell profiles (`shell.run`), standard MCP client extensions (`mcp.*`), and the external JSON-RPC tool worker bridge (`tool.*`)—are natively implemented and enforced by `spl-vm`.
2. **Clean break to `SPLB 6`:** `spl-vm` executes **`SPLB 6`**, an evolution of the canonical UTF-8 textual stack bytecode from `SPEC.md` (`SPLB 5`). `SPLB 6` preserves human-readability, determinism, and git-diffability while adding explicit type annotations and a `TYPES` pool so `spl-vm` can **statically verify bytecode soundness at load time** without access to SPL source code. `spl-vm` MUST reject `SPLB 5` bytecode with `VERIFY_UNSUPPORTED_VERSION`.
3. **Defense-in-depth verification:** Every `.splb` module MUST pass a mandatory multi-phase static bytecode verifier (structural validity, `CATALOG` digest check, exact `CAPS` manifest verification, CFG/stack-height/type checking) before instruction `0000` executes, reinforced by runtime safety checks on every boundary.
4. **Full determinism, state, and replay guarantees:** `spl-vm` preserves all execution invariants from `SPEC.md` Sections 7 and 9: deterministic evaluation order, pure value semantics, checked 64-bit integer and finite 64-bit float arithmetic, deterministic logical limits (steps, stack, call depth, logical memory, effect budgets), atomic transactional durable state (`state`), append-only WAL crash recovery, and strict offline replay with `REPLAY_DIVERGENCE` trapping.
5. **Library + CLI packaging:** `./vm` exposes both a reusable Rust library crate (`spl_vm`) and a standalone CLI binary (`spl-vm`) that can be run directly by users/scripts or invoked as a subprocess by the TypeScript frontend/CLI (`src/cli.ts`).

### 1.1 System Pipeline

```text
SPL Source (.spl) + Signature Catalog (catalog.json)
   │  [TypeScript Frontend: src/parser.ts -> src/checker.ts -> src/compiler.ts]
   ▼
Canonical UTF-8 Textual Stack Bytecode (SPLB 6, .splb)
   │  ═══════════════════════ VM TRUST BOUNDARY ═══════════════════════
   │  [spl-vm (Rust): Loader & Static Bytecode Verifier]
   │    1. Parse SPLB 6 syntax & indices
   │    2. Verify CATALOG sha256 & bijective CAPS authorization
   │    3. Abstract-interpret CFG (stack height, types, locals, handlers)
   ▼
Deterministic Stack VM Execution Engine (Rust)
   ├── Pure Ops & Built-ins (checked i64, finite f64, UTF-8 scalar strings, CoW values)
   ├── Logical Resource Accounting (steps, memory, stack, call depth, effect budgets)
   ├── Staged Durable State + Append-Only WAL / Replay Interceptor
   └── Built-in Effect Runtime (Tokio async)
         ├── model.ask / model.decide / web.search  ──► OpenAI HTTP Client (rustls)
         ├── web.fetch                              ──► Hardened HTTP Client (SSRF + DNS pin)
         ├── fs.*                                   ──► Capability-Based FS (cap-std)
         ├── shell.run                              ──► Direct Process Exec (no shell, Job/PG kill)
         ├── mcp.<srv>.<tool>                       ──► Standard MCP Client (stdio & Streamable HTTP)
         └── tool.<name>                            ──► External JSON-RPC Worker Bridge (stdio)
   ▼
Result + Atomic Durable State Commit (or Rollback) + Normative Logical Trace JSON
```

---

## 2. Canonical Bytecode Format (`SPLB 6`)

`SPLB 6` is a canonical UTF-8 text file (`.splb`, no BOM) with `\n` (LF) line endings, no trailing whitespace on any line, and exactly one trailing `\n`.

### 2.1 File Layout

Sections MUST appear in this exact order (empty `INPUTS`, `STATE`, `CONSTS`, `TYPES`, or `SCHEMAS` sections retain their header line with zero indented entries):

```text
SPLB 6
CATALOG <64-char lowercase hex sha256>
CAPS <canonical JSON array of sorted capability strings>
INPUTS
  <name> <t_idx> <const_idx_or_NONE>
STATE
  <name> <t_idx> <const_idx_or_fn_ref>
CONSTS
  c0 <kind> <canonical_literal>
TYPES
  t0 <canonical_type_expr>
SCHEMAS
  s0 <canonical_json_schema>
FN <name> (<param_t_idxs>) -> <ret_t_idx> locals=[<local_t_idxs>]
  0000: <OPCODE> [operands...]
  0001: <OPCODE> [operands...]
END
```

### 2.2 Delta from `SPLB 5`

To make bytecode **statically verifiable without SPL source**, `SPLB 6` introduces four structural refinements over `SPLB 5`:

1. **Version Header:** `SPLB 6` replaces `SPLB 5`.
2. **Deduplicated `TYPES` Pool (`t0`, `t1`, ...):** Stores canonical SPL type expressions (same grammar as `SPEC.md` §8.1: `int`, `float`, `bool`, `string`, `null`, `json`, `void`, `Error`, `T?`, `list<T>`, `map<string,T>`, `{a:int,b:string}`, `("a"|"b")`), assigned sequentially on first encounter during canonical compilation.
3. **Typed `FN` Headers & Local Slots:** Each `FN` header specifies parameter types (`t_idx` list), return type (`t_idx`), and the full `locals=[t0,t1,...]` array covering all local slots `0..locals.len()-1` (where slots `0..arity-1` MUST match `<param_t_idxs>`).
4. **Explicit Type Operands on Polymorphic / Boundary Instructions:**
   - `MAKE_LIST <n> t<list_type>` — explicitly types empty or non-empty list construction.
   - `MAKE_MAP <n> t<map_type>` — explicitly types empty or non-empty map construction.
   - `MAKE_REC <n> t<rec_type>` — explicitly types record construction.
   - `CAST_JSON s<schema_idx> t<target_type>` — carries both runtime JSON Schema and static target SPL type.
   - `EFF_ASK c<prof> s<schema_idx> t<ret_type> <has_opts>` — carries static return type alongside strict JSON schema.
   - `EFF_DECIDE c<prof> c<opts_list> t<ret_type> <has_cfg>` — carries exact literal union `U` or `U?` return type.
   - `EFF_JS_TOOL c<name> s<res_idx> t<ret_type>` and `EFF_MCP_TOOL c<srv> c<tool> s<res_idx> t<ret_type>` — carry static return type for verification.
   - `STATE` entries MAY reference either a constant `c<idx>` or a pure zero-argument initializer function `fn:<init_name>` (for complex default expressions like lists/records).

All other canonicalization rules from `SPEC.md` §8.1 apply verbatim:
- `INPUTS` and `STATE` appear in AST declaration order.
- `CONSTS` kinds are `I` (base-10 `i64`), `F` (ECMAScript canonical finite `f64`), `S` (canonical JSON string), and `J` (canonical JSON value).
- `FN` blocks are emitted sorted lexicographically by function name, with `main` always emitted last.
- Instruction addresses are 4-digit zero-padded decimal indices (`0000:`, expanding to 5+ digits if `>= 10000`).

### 2.3 Complete `SPLB 6` Opcode Table

Every instruction operates on the operand stack (top of stack = right-hand operand for binary ops).

| Category | Mnemonic | Operands | Stack Effect | Semantics |
|---|---|---|---|---|
| **Constants & Stack** | `PUSH_CONST` | `c<idx>` | `-> v` | Push constant from `CONSTS` pool |
| | `PUSH_NULL` | — | `-> null` | Push `null` |
| | `PUSH_TRUE` | — | `-> true` | Push `true` |
| | `PUSH_FALSE` | — | `-> false` | Push `false` |
| | `POP` | — | `v ->` | Discard top value |
| | `DUP` | — | `v -> v, v` | Duplicate top value |
| **Bindings** | `LOAD_LOCAL` | `<slot>` | `-> v` | Push local slot (must be initialized on all paths) |
| | `STORE_LOCAL` | `<slot>` | `v ->` | Store top value into local slot |
| | `LOAD_INPUT` | `<idx>` | `-> v` | Push validated input by index |
| | `LOAD_STATE` | `<idx>` | `-> v` | Push staged durable state value |
| | `STORE_STATE` | `<idx>` | `v ->` | Update staged durable state value |
| **Int Math** | `IADD` `ISUB` `IMUL` `IDIV` `IMOD` | — | `int, int -> int` | Checked 64-bit signed integer arithmetic |
| | `INEG` | — | `int -> int` | Checked 64-bit signed negation |
| **Bitwise** | `BIT_AND` `BIT_OR` `BIT_XOR` | — | `int, int -> int` | 64-bit bitwise op |
| | `BIT_NOT` | — | `int -> int` | 64-bit bitwise NOT |
| | `SHL` `SHR` `USHR` | — | `int, int -> int` | Checked shift (count must be in `0..=63`) |
| **Float Math** | `FADD` `FSUB` `FMUL` `FDIV` | — | `float, float -> float` | Finite `f64` arithmetic (`-0.0 -> +0.0`) |
| | `FNEG` | — | `float -> float` | Finite `f64` negation (`-0.0 -> +0.0`) |
| **Compare & Logic** | `EQ` `NEQ` | — | `a, b -> bool` | Deep structural equality on compatible types |
| | `ILT` `ILE` `IGT` `IGE` | — | `int, int -> bool` | Signed `i64` comparison |
| | `FLT` `FLE` `FGT` `FGE` | — | `float, float -> bool` | Finite `f64` comparison |
| | `SLT` `SLE` `SGT` `SGE` | — | `string, string -> bool` | Unicode scalar value lexicographical comparison |
| | `NOT` | — | `bool -> bool` | Boolean negation |
| | `IS_NULL` | — | `v -> bool` | Push `v == null` |
| **Casts & Strings** | `CAST_I2F` | — | `int -> float` | Explicit `int as float` (IEEE-754 round-to-nearest-even) |
| | `CAST_F2I` | — | `float -> int` | Explicit `float as int` (truncate toward zero; traps `NUM_OVERFLOW` if out of `i64` range) |
| | `CAST_JSON` | `s<idx> t<type>` | `json -> T` | Runtime-validate `json` against `s<idx>` & `t<type>` (raises catchable `CAST_ERROR`) |
| | `STR_CONCAT` | `<n>` | `s1..sn -> string` | Concatenate `n` strings (`n >= 0`) |
| | `FMT_VAL` | — | `v -> string` | Format `string \| int \| float \| bool` canonically for templates |
| **Containers** | `MAKE_LIST` | `<n> t<list>` | `v1..vn -> list<T>` | Construct list of `n` elements |
| | `MAKE_REC` | `<n> t<rec>` | `k1,v1..kn,vn -> rec` | Construct closed record (keys stored in sorted order) |
| | `MAKE_MAP` | `<n> t<map>` | `k1,v1..kn,vn -> map<string,T>` | Construct map (keys stored in canonical sorted order) |
| | `GET_FIELD` | `c<key>` | `rec -> v` | Read record field |
| | `GET_FIELD_OPT` | `c<key>` | `rec? -> v?` | If `null`, push `null`; else read field |
| | `SET_FIELD` | `c<key>` | `rec, v -> rec'` | Value-semantic (CoW) record field update |
| | `GET_INDEX` | — | `col, idx -> v` | Index `list<T>` (`int`), `string` (`int`), or `map<string,T>` (`string`) |
| | `GET_INDEX_OPT` | — | `col?, idx -> v?` | Safe optional index (`null` propagates) |
| | `SET_INDEX` | — | `col, idx, v -> col'` | Value-semantic (CoW) list/map index update |
| | `LIST_LEN` | — | `list<T> -> int` | Push list length (used for `for` loop lowering) |
| **Control Flow** | `JMP` | `<pc>` | — | Unconditional jump |
| | `JMP_IF_FALSE` | `<pc>` | `bool ->` | Pop `bool`, jump if `false` |
| | `JMP_IF_TRUE` | `<pc>` | `bool ->` | Pop `bool`, jump if `true` |
| | `JMP_IF_NULL` | `<pc>` | `v -> v` | Peek top; jump if `null` (does NOT pop) |
| | `JMP_IF_NOT_NULL` | `<pc>` | `v -> v` | Peek top; jump if non-null (does NOT pop) |
| | `CALL_FN` | `<name> <arity>` | `a1..an -> r` | Call top-level SPL function |
| | `CALL_BUILTIN` | `<id> <arity>` | `a1..an -> r` | Call pure deterministic built-in |
| | `RET` | — | `v ->` | Return top value to caller frame (or exit `main`) |
| **Exceptions** | `TRY_PUSH` | `<catch_pc>` | — | Push exception handler `(catch_pc, stack_depth)` |
| | `TRY_POP` | — | — | Pop innermost exception handler |
| **Effects** | `EFF_ASK` | `c<prof> s<idx> t<ret> <has_opts>` | `prompt, [opts] -> T` | Invoke `model.ask<T>` |
| | `EFF_DECIDE` | `c<prof> c<opts> t<ret> <has_cfg>` | `prompt, [cfg] -> U \| U?` | Invoke `model.decide` |
| | `EFF_WEB_SEARCH` | `<has_opts>` | `query, [opts] -> list<WebSearchResult>` | Invoke `web.search` |
| | `EFF_WEB_FETCH` | `<has_opts>` | `url, [opts] -> WebFetchResponse` | Invoke `web.fetch` |
| | `EFF_FS` | `<op> c<root>` | `path, [content] -> r` | Invoke `fs.<op>` (`read\|write\|append\|exists\|list\|stat`) |
| | `EFF_SHELL` | `c<prof> s<res_idx>` | `args -> ShellResult` | Invoke `shell.run` |
| | `EFF_JS_TOOL` | `c<name> s<res_idx> t<ret>` | `args -> T` | Invoke external `tool.<name>` worker |
| | `EFF_MCP_TOOL` | `c<srv> c<tool> s<res_idx> t<ret>` | `args -> T` | Invoke `mcp.<srv>.<tool>` |

---

## 3. Load-Time Bytecode Verifier & Capability Enforcement

`spl-vm` treats every `.splb` artifact as **untrusted input**. Before executing any instruction (and as the standalone action of `spl-vm verify`), `spl-vm` MUST execute all four verification phases below. If any phase fails, execution MUST NOT start.

### 3.1 Phase 1 — Lexical & Structural Validation
- Verify valid UTF-8 (no BOM), LF-only line endings, header `SPLB 6` (any other version fails with `VERIFY_UNSUPPORTED_VERSION`).
- Verify exact section order, contiguous 0-based IDs in `CONSTS` (`c0..`), `TYPES` (`t0..`), `SCHEMAS` (`s0..`), and contiguous 0-based PCs (`0000..`) inside every `FN`.
- Verify `main` exists with zero parameters (`()`).
- Verify all pool references (`c<idx>`, `t<idx>`, `s<idx>`), local slot indices, input indices, state indices, function names, built-in names, and branch/catch PCs are in bounds.
- Verify `STATE` initializer functions (`fn:<name>`) take 0 arguments, return the declared state type, and contain **zero** effect instructions, `LOAD_INPUT`, `LOAD_STATE`, or `STORE_STATE` instructions (transitively).

### 3.2 Phase 2 — Catalog & Capability Verification
1. **Catalog Integrity:** Compute `sha256(canonical_json(catalog))` and compare against the `CATALOG` header. Mismatch fails with `VERIFY_CATALOG_MISMATCH` (in strict offline `replay` mode without a catalog file, the trace's `catalog_sha256` MUST still match the bytecode's `CATALOG` header).
2. **Bijective `CAPS` Check:** Walk every reachable and unreachable instruction across all `FN` blocks and collect the exact set of referenced capability strings:
   - `EFF_ASK c<p>` -> `model:<p>`
   - `EFF_DECIDE c<p>` -> `decision:<p>`
   - `EFF_WEB_SEARCH` -> `web:search`
   - `EFF_WEB_FETCH` -> `web:fetch`
   - `EFF_FS <op> c<r>` -> `fs:<r>:<op>`
   - `EFF_SHELL c<p>` -> `shell:<p>`
   - `EFF_JS_TOOL c<n>` -> `tool:<n>`
   - `EFF_MCP_TOOL c<s> c<t>` -> `mcp:<s>.<t>`
   The sorted unique set MUST equal the `CAPS` header exactly. Missing or extraneous entries fail with `VERIFY_CAPS_MISMATCH`.
3. **Runtime Authorization:** Every capability in `CAPS` MUST be permitted by the loaded Signature Catalog (e.g., profile exists, `fs_roots[r].permissions` contains `<op>`, `web.search.enabled == true`, `web.fetch.enabled == true`, tool/MCP entry exists). Any unauthorized capability fails with `VERIFY_CAPABILITY_DENIED`.
4. **Mount Pre-check (Live Mode):** In live execution mode, every referenced `fs:<r>:*` root and every `shell:<p>` profile's `cwd_root` MUST have a mounted host directory configured via `--mount` / envelope, or fail with `VERIFY_CAPABILITY_DENIED`.

### 3.3 Phase 3 — Abstract-Interpretation Type, Stack, and CFG Verification
For each `FN`, the verifier performs a deterministic forward dataflow analysis over the instruction CFG tracking the abstract state `(operand_stack: Vec<SplType>, handler_stack: Vec<(usize, usize)>, init_locals: BitSet)`:

- **Entry state:** `operand_stack = []`, `handler_stack = []`, `init_locals = {0..arity-1}`.
- **Fixed-point merge at join PCs:**
  - `operand_stack.len()` and `handler_stack` MUST be identical across all incoming edges; otherwise fail with `VERIFY_STACK_ERROR`.
  - Corresponding stack element types MUST unify identically (or `T` with `null` unifying to `T?`, or literal union subset widening to declared union); incompatible types fail with `VERIFY_TYPE_ERROR`.
  - `init_locals` merges via set intersection (a local is considered initialized only if initialized on every path).
- **Per-instruction checks:**
  - No stack underflow; static stack height MUST remain `<= max_operand_stack`.
  - Every `LOAD_LOCAL slot` requires `slot` in `init_locals`; every `STORE_LOCAL slot` requires top-of-stack assignable to `locals[slot]` and marks `slot` initialized.
  - Arithmetic, bitwise, shift, comparison, `FMT_VAL`, container, field/index, and `CALL_FN` / `CALL_BUILTIN` operands MUST match their exact typed signatures.
  - `TRY_PUSH catch_pc` pushes `(catch_pc, stack_depth)` and enqueues `catch_pc` with the prefix `operand_stack[..stack_depth]` plus `Error` on top, and the enclosing `handler_stack`. `TRY_POP` requires a non-empty `handler_stack`.
  - No execution path may fall off the end of a `FN` without `RET`; `RET` requires top-of-stack assignable to `<ret_type>` (with `null` for `void`) and an empty `handler_stack` (every `TRY_PUSH` properly balanced before returning).
  - Effect instructions validate that `c<prof>` / `c<root>` / `c<name>` / `c<srv>` / `c<tool>` are string constants (`S`), `c<opts>` for `EFF_DECIDE` is a JSON array of `>= 2` distinct strings matching `t<ret>`, and argument records match the catalog `params_schema` / expected option record shape.

### 3.4 Phase 4 — Runtime Safety Assertions
Even after static verification passes, `spl-vm` MUST keep runtime tags on every `SplValue` and fail-closed with `INTERNAL_INVARIANT` (uncatchable trap) if an impossible tag mismatch ever occurs at runtime.

### 3.5 Verification Error Codes

| Code | Trigger |
|---|---|
| `VERIFY_UNSUPPORTED_VERSION` | Header is not `SPLB 6` (including `SPLB 5`) |
| `VERIFY_SYNTAX` | Malformed UTF-8, section order, literal, opcode, or pool index |
| `VERIFY_CATALOG_MISMATCH` | `CATALOG` SHA-256 does not match runtime catalog |
| `VERIFY_CAPS_MISMATCH` | `CAPS` header does not match exact effect opcodes in bytecode |
| `VERIFY_CAPABILITY_DENIED` | Capability disallowed by catalog or missing required FS mount |
| `VERIFY_STACK_ERROR` | Stack underflow, height mismatch at join, or unbalanced `TRY_PUSH`/`TRY_POP` |
| `VERIFY_TYPE_ERROR` | Static type mismatch on opcode, local, call, or return |
| `VERIFY_CFG_ERROR` | Invalid jump target, fallthrough without `RET`, or impure `STATE` init function |

---

## 4. Value Model, Determinism, Arithmetic, and Built-ins

### 4.1 Rust Runtime Value Representation

`spl_vm` represents runtime values as a tagged enum with **pure value semantics** (Copy-on-Write via `Arc::make_mut` so cloning is $O(1)$ and mutations never alias other bindings or caller frames):

```rust
pub enum SplValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),                       // invariant: finite && !is_neg_zero
    String(Arc<str>),                 // valid UTF-8
    List(Arc<Vec<SplValue>>),
    Map(Arc<BTreeMap<String, SplValue>>),
    Record(Arc<BTreeMap<String, SplValue>>),
    Json(Arc<JsonValue>),             // canonical finite JSON tree with BTreeMap keys
}
```

- **`BTreeMap<String, _>`** guarantees canonical Unicode code-point (UTF-8 byte) key order for `Record`, `Map`, and `Json::Object` without post-hoc sorting.
- **No implicit coercion:** `Int` and `Float` never coerce implicitly.

### 4.2 Numeric, Bitwise, String, and Equality Semantics

1. **Checked `int` (`i64`):**
   - `IADD`, `ISUB`, `IMUL`, `INEG` use `i64::checked_*`; overflow traps with `NUM_OVERFLOW`.
   - `IDIV`, `IMOD` truncate toward zero (`i64::checked_div`, `i64::checked_rem`); `b == 0` traps with `DIV_BY_ZERO`; `i64::MIN / -1` and `i64::MIN % -1` trap with `NUM_OVERFLOW`.
   - `SHL`, `SHR` (arithmetic `>>`), `USHR` (logical `((a as u64) >> (n as u32)) as i64`) trap with `SHIFT_OUT_OF_RANGE` if `n < 0 || n > 63`.
2. **Finite `float` (`f64`):**
   - After every `FADD`, `FSUB`, `FMUL`, `FDIV`, `FNEG`, or `CAST_I2F`: if `!r.is_finite()`, trap with `FLOAT_NON_FINITE`; if `r == 0.0`, canonicalize to `+0.0_f64`.
   - `CAST_F2I`: truncate toward zero; if `f.trunc() < (i64::MIN as f64)` or `f.trunc() >= 9223372036854775808.0` (exact boundary `2^63`, since `i64::MAX` rounds up to `2^63` in `f64`), trap with `NUM_OVERFLOW`.
3. **Strings (Unicode Scalar Values):**
   - `len(s)`, `s[i]`, and `str.slice(s, start, end)` operate strictly on Unicode scalar values (`str::chars()`), NOT UTF-8 byte offsets or UTF-16 code units.
   - Out-of-bounds `s[i]` or invalid `start`/`end` (`start < 0 || end < start || end > len`) traps with `INDEX_OUT_OF_BOUNDS`.
   - `SLT`/`SLE`/`SGT`/`SGE` compare lexicographically by Unicode scalar value (equivalent to Rust's `str::cmp` on valid UTF-8).
4. **Canonical JSON & Float Formatting:**
   - Canonical JSON follows `SPEC.md` §5.1: UTF-8, no extra whitespace, keys sorted by UTF-8 byte / code-point order, RFC 8259 minimal string escaping, exact base-10 `i64`, and **ECMAScript shortest round-trip** `f64` formatting (using `ryu-js` or equivalent ECMAScript `Number::toString` formatter so `-0.0` renders as `0` and float formatting matches `SPEC.md`).
   - `FMT_VAL` formats `string` verbatim, `int` as base-10, `bool` as `"true"`/`"false"`, and `float` with the same ECMAScript shortest round-trip rule.
5. **Deep Structural Equality (`EQ`, `NEQ`):**
   - Compares values structurally (accounting for logical step work units per §5.2).

### 4.3 Pure Deterministic Built-in Functions (`CALL_BUILTIN`)

Pure built-ins never produce WAL or trace effect entries and MUST match `SPEC.md` §4.7 exactly:

- **General:** `len(string | list<T> | map<string, T>) -> int`, `log(val1, ...rest) -> void` (eagerly emits diagnostic log lines to stderr/host log callback; never recorded in WAL/trace effects; forbidden in pure state initializers)
- **String:** `str.slice`, `str.split`, `str.join`, `str.trim`, `str.lower`, `str.upper` (Unicode simple case folding), `str.contains`, `str.starts_with`, `str.ends_with`, `str.replace`
- **List:** `list.push`, `list.slice`, `list.concat`, `list.contains`
- **Map:** `map.has`, `map.get`, `map.set`, `map.delete`, `map.keys` (canonical order), `map.values` (canonical key order)
- **Math:** `math.abs_i` (traps `NUM_OVERFLOW` on `i64::MIN`), `math.abs_f`, `math.min_i`, `math.max_i`, `math.min_f`, `math.max_f`, `math.floor`, `math.ceil`, `math.round` (all float math canonicalizes `-0.0 -> +0.0` and traps `FLOAT_NON_FINITE` if non-finite)
- **JSON:** `json.stringify` (canonical JSON), `json.parse` (raises catchable `Error { code: "JSON_PARSE_ERROR", retryable: false, ... }` on syntax error or non-finite/out-of-range numbers)

---

## 5. Execution Semantics, Logical Limits, Durable State, and Replay

### 5.1 Errors vs. Uncatchable Traps

- **Recoverable `Error` (`try` / `catch`):**
  Raised by effect failures, policy denials, schema validation failures (`CAST_ERROR`, `MODEL_SCHEMA_ERROR`, `TOOL_SCHEMA_ERROR`), `json.parse` (`JSON_PARSE_ERROR`), and missing map keys on `GET_INDEX` (`KEY_NOT_FOUND`). Represented as:
  `{ code: string, message: string, retryable: bool, details: json? }`.
  Unwinds call frames and operand stack to the innermost active `TRY` handler, pushes the `Error` record, and jumps to `catch_pc`. If no handler exists, halts with trap `UNHANDLED_ERROR`.
- **Uncatchable VM Traps (immediate halt + state rollback):**
  `LIMIT_EXCEEDED`, `NUM_OVERFLOW`, `DIV_BY_ZERO`, `FLOAT_NON_FINITE`, `SHIFT_OUT_OF_RANGE`, `INDEX_OUT_OF_BOUNDS`, `REPLAY_DIVERGENCE`, `UNHANDLED_ERROR`, `INTERNAL_INVARIANT`.

### 5.2 Deterministic Logical Limits

All limits are deterministic and independent of wall-clock time or Rust allocator layout. Defaults match `SPEC.md` §9.2:

```json
{
  "max_steps": 100000,
  "max_call_depth": 64,
  "max_operand_stack": 1024,
  "max_memory_bytes": 16777216,
  "max_state_bytes": 1048576,
  "max_effects_total": 64,
  "max_effects_by_kind": {
    "model.ask": 16,
    "model.decide": 32,
    "web.search": 8,
    "web.fetch": 16,
    "fs": 32,
    "shell": 8,
    "js_tool": 32,
    "mcp_tool": 32
  }
}
```

- **Step accounting:** Every executed opcode increments `steps` by `1`. Variable-length operations (`STR_CONCAT`, `MAKE_LIST`, `MAKE_MAP`, `MAKE_REC`, `CALL_BUILTIN`, `EQ`/`NEQ`) charge an additional `1` step per 64 elements/code-points processed.
- **Logical memory accounting:**
  - `Null`, `Bool`, `Int`, `Float`: `8` bytes
  - `String`: `16 + utf8_byte_len` bytes
  - `List`: `24 + sum(size(item))` bytes
  - `Record` / `Map` / `Json::Object`: `24 + sum(size(key) + size(val))` bytes
  - Tracked across operand stack, active call-frame locals, inputs, and staged state; `max_state_bytes` additionally caps total logical size of staged durable state on every `STORE_STATE`.
- Exceeding any limit traps immediately with `LIMIT_EXCEEDED` **before** completing the offending instruction.

### 5.3 Transactional Durable State (`state`)

1. At run start, `spl-vm` loads the initial state JSON (if supplied), validates every existing field against its declared `STATE` type, and evaluates the constant or pure `fn:<init>` initializer for any missing field.
2. During execution, `LOAD_STATE` and `STORE_STATE` access an in-memory staged table.
3. **Atomic commit:** Only if `main` returns normally does `spl-vm` emit `final_state` and (when `--commit-state` or `--save-state` is enabled) write canonical JSON to a sibling temporary file in the target directory, call `sync_all()`, and atomically replace the destination file.
4. **Rollback:** On any trap, staged state is discarded, `result.final_state` is `null`, and the state file on disk MUST remain untouched.

### 5.4 Append-Only Effect WAL, Crash Recovery, and Strict Replay

Every effect invocation executes this deterministic protocol:
1. Evaluate arguments left-to-right and check `max_effects_total` and `max_effects_by_kind[kind]`.
2. Normalize `(kind, target, canonical_args)`.
3. **Replay check (`next_seq < replay_log.len()`):**
   - Compare `(seq, kind, target, canonical_json(args))` byte-for-byte against `replay_log[next_seq]`.
   - On any difference, trap immediately with `REPLAY_DIVERGENCE`.
   - On exact match, validate and inject the recorded `outcome` without performing any live I/O.
4. **Live dispatch (`next_seq == replay_log.len()`):**
   - In **strict replay mode** (`--strict`), trap immediately with `REPLAY_DIVERGENCE`.
   - In **live / recovery mode**, dispatch to the built-in effect runtime (§6), runtime-validate the returned value against the expected SPL type/schema, append the canonical `EffectRecord` line to the WAL file (if `--wal` is configured) with `flush()` + `sync_data()` **before** resuming VM execution, and return the value (or raise catchable `Error`).

### 5.5 Normative Logical Trace Format

`spl-vm` emits the exact normative trace JSON schema defined in `SPEC.md` §9.3 (`spec_version: "6"`, `bytecode_sha256`, `catalog_sha256`, `inputs`, `initial_state`, `limits`, `effects[]`, `result`). Two traces are normatively equivalent iff they are byte-identical in canonical JSON after stripping every `non_normative_meta` field.

---

## 6. Built-in Native Effect Implementations

All effect adapters run asynchronously on a Tokio runtime owned by `spl-vm`. No effect may leak host secrets into returned values, error messages, WAL entries, or trace metadata.

### 6.1 Model Leaves (`model.ask<T>`, `model.decide`)

Backed by a built-in Rust OpenAI HTTP client (`reqwest` with `rustls` TLS):
- **Configuration:** Reads `OPENAI_API_KEY` (required when live model or web-search effects execute) and optional `OPENAI_BASE_URL` (default `https://api.openai.com/v1`) exclusively from environment variables.
- **Explicit parameters (no hidden defaults):** Every request MUST explicitly serialize `model`, `max_output_tokens` / `max_tokens`, `temperature` (when configured in profile), `store: false`, and explicit request timeout + bounded retry policy (retryable only on transport error, HTTP `429`, or `5xx`).
- **`model.ask<T>`:**
  - Calls `POST /v1/responses`.
  - If `T == string` (non-enum): `text.format = { "type": "text" }`.
  - Otherwise: `text.format = { "type": "json_schema", "strict": profile.strict_schema, "name": "spl_output", "schema": wire_schema }`. If top-level schema is not `type: "object"`, wraps in `{"type":"object","properties":{"value":<schema>},"required":["value"],"additionalProperties":false}` and unwraps `value` after parsing.
  - Strictly parses response JSON and validates against `s<idx>` and `t<ret>` (including `i64` bounds, finite `f64`, no extra properties). Failure raises catchable `Error { code: "MODEL_SCHEMA_ERROR", retryable: true, ... }`.
- **`model.decide`:**
  - Adapter `openai_logprobs`: calls `POST /v1/chat/completions` with `logprobs: true`, `top_logprobs: profile.top_logprobs`, `max_tokens: 1` (or unambiguous single-token labels mapped bijectively to `options`), extracts log-probabilities across all candidate options, computes numerically stable softmax (`exp(lp - max_lp)`) so `sum(scores) == 1.0`, and selects the argmax with deterministic tie-breaking by option list index.
  - Validates `min_confidence` in `[0.0, 1.0]` (otherwise raises `INVALID_ARGUMENT`). If winning probability `< min_confidence`, returns `null`.
  - Records `decision_scores` and `confidence` in the effect `outcome`.

### 6.2 Web Effects (`web.search`, `web.fetch`)

#### `web.search`
- Enforces `catalog.web.search.enabled` (else raises `POLICY_DENIED`) and caps `max_results` at `catalog.web.search.max_results_cap`.
- **Native implementation:** Reuses the VM's built-in OpenAI Responses API client with the `web_search` built-in tool (optionally scoped by `opts.domain` when supplied), requesting structured extraction into `list<WebSearchResult>` (`{ title: string, url: string, snippet: string }`) and enforcing the `max_results` cap.
- Records non-normative latency/token usage in `non_normative_meta`; network/API failures raise catchable `Error { code: "WEB_ERROR", retryable: true, ... }`.

#### `web.fetch`
- Enforces `catalog.web.fetch.enabled`, `allowed_methods`, `allowed_domains`, `denied_domains` (deny overrides allow; wildcard `*.example.org` matches `example.org` and subdomains), `max_redirects`, and `max_response_bytes`.
- **SSRF & DNS-rebinding defense (`block_private_ips`):**
  - Resolves DNS explicitly prior to connecting and rejects any private, loopback, link-local, CGNAT (`100.64.0.0/10`), multicast, unspecified, ULA (`fc00::/7`), or IPv4-mapped IPv6 (`::ffff:...`) address with `POLICY_DENIED`.
  - Connects directly to the validated socket IP via a custom resolver/pinning hook so a second DNS lookup cannot rebind to a private IP.
  - Disables automatic redirects and manually follows `3xx` responses up to `max_redirects`, re-running scheme (`http`/`https`), domain allow/deny, and DNS/IP validation on every hop.
- **Streaming cap:** Reads the response body incrementally and stops at `max_response_bytes`, setting `truncated: true` if more bytes remain. Decodes UTF-8 lossily if non-UTF-8 text is returned. Normalizes response header keys to lowercase in canonical sorted order.

### 6.3 Capability-Based Sandboxed Filesystem (`fs.*`)

`spl-vm` implements `fs.read`, `fs.write`, `fs.append`, `fs.exists`, `fs.list`, and `fs.stat` using **capability-based directory handles (`cap-std`)** anchored on each mounted root directory:

1. **Permission check:** Verifies `catalog.fs_roots[root].permissions` includes `<op>` (else `POLICY_DENIED`).
2. **Strict virtual path validation:**
   - MUST use `/` separators only; MUST NOT contain `\`, `\0`, leading `/`, `..`, empty segments (`a//b`), or drive prefixes (`C:`).
   - **Windows safety rules (enforced on all platforms for portability):** MUST NOT contain `:` (blocks NTFS Alternate Data Streams and drive specifiers) and MUST NOT contain segments whose stem matches Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, case-insensitive). Violations raise `POLICY_DENIED`.
3. **TOCTOU-resistant handle-relative I/O:**
   - At VM startup, each mounted host directory is opened once as an OS directory handle (`cap_std::fs::Dir`).
   - All relative path traversals, symlink checks, reads, writes, appends, stats, and directory listings execute relative to that `Dir` handle (`openat` on Unix; NT handle-relative APIs on Windows). Any symlink or Windows NTFS junction resolving outside the root directory MUST fail with `POLICY_DENIED`.
4. **Size caps & determinism:**
   - `fs.read` caps reads at `max_file_bytes` (raises `FS_LIMIT_EXCEEDED` if file exceeds limit) and requires valid UTF-8 (else `FS_ERROR`).
   - `fs.write` / `fs.append` check `max_file_bytes` against the resulting file size before committing (creating missing parent directories safely within the `Dir` handle).
   - `fs.list` returns entry names sorted lexicographically by Unicode scalar value.
   - Missing files on `fs.read` / `fs.list` raise `FS_NOT_FOUND`; `fs.exists` returns `false`; `fs.stat` returns `{ exists: false, is_file: false, is_dir: false, size_bytes: 0 }`.

### 6.4 Preconfigured Shell Profiles (`shell.run`)

1. **No shell interpolation:** `spl-vm` spawns `profile.executable` directly via `tokio::process::Command::new(&profile.executable)` with an explicit `argv` vector constructed from `base_argv` + substituted `argv_template` slots (skipping slots referencing absent/null optional params). Invoking `/bin/sh -c`, `cmd.exe /c`, or PowerShell evaluation is FORBIDDEN.
2. **Environment & CWD isolation:**
   - Sets working directory to the mounted `profile.cwd_root`.
   - Calls `env_clear()` and copies ONLY keys explicitly listed in `profile.env_allowlist` from the VM's environment.
   - Closes `stdin` (`Stdio::null()`).
3. **Bounded output & timeout cleanup:**
   - Concurrently drains `stdout` and `stderr` up to `max_stdout_bytes` and `max_stderr_bytes` (continuing to drain excess bytes without unbounded buffering so the child never deadlocks on a full pipe, setting `truncated: true`).
   - Enforces `profile.timeout_ms`. On timeout, terminates the **entire child process tree** (Unix process group `killpg(..., SIGKILL)`; Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) and raises catchable `Error { code: "SHELL_ERROR", retryable: true, ... }`.
   - Non-zero exit codes return normally in `ShellResult { exit_code, stdout, stderr, truncated }`.

### 6.5 Standard MCP Client (`mcp.<server>.<tool>`)

`spl-vm` includes a standards-compliant **Model Context Protocol (MCP 2025-03-26 / 2025-06-18)** client (implemented via `rmcp` or a dedicated spec-compliant JSON-RPC 2.0 module) supporting both **stdio** and **Streamable HTTP** transports.

#### Server Configuration (`mcp_servers.json`)
Compatible with standard MCP config files (supporting both `{ "mcpServers": { ... } }` and top-level server map):
- **Stdio server:** `{ "command": "...", "args": [...], "env": { "KEY": "${ENV_VAR}" }, "cwd": "..." }`
- **Streamable HTTP server:** `{ "url": "https://...", "headers": { "Authorization": "Bearer ${TOKEN}" } }`
- `${ENV_VAR}` placeholders in `env` and `headers` are expanded from process environment at connection time and NEVER persisted to traces or WAL. Interactive OAuth 2.1 browser flows are out of scope for headless VM execution.

#### Transports & Protocol Rules
1. **Stdio transport:**
   - Spawns `command` directly (no shell) with piped `stdin`/`stdout`/`stderr`.
   - Speaks newline-delimited JSON-RPC 2.0 (`\n`-terminated single-line JSON messages) over `stdin`/`stdout`. Captures `stderr` into a bounded ring buffer for error diagnostics.
   - Ignores server-initiated notifications/logs unless protocol-defined; cleanly terminates child process (close stdin -> grace timeout -> kill process tree) on VM shutdown.
2. **Streamable HTTP transport (MCP 2025 standard):**
   - Sends JSON-RPC requests via HTTP `POST` to the server endpoint with headers `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: <negotiated>`, and `Mcp-Session-Id: <id>` (once assigned by server).
   - Handles both `Content-Type: application/json` direct responses and `Content-Type: text/event-stream` SSE streams (parsing `data:` events until the matching JSON-RPC response ID arrives).
   - Sends best-effort HTTP `DELETE` with `Mcp-Session-Id` on VM shutdown to terminate sessions cleanly.
3. **Lifecycle (Lazy Connect):**
   - Connections are established lazily on the first `mcp.<server>.<tool>` call to a given `<server>` and reused for subsequent calls within the same VM run.
   - Handshake MUST send `initialize` (with `protocolVersion`, `capabilities`, `clientInfo: { name: "spl-vm", version }`), verify server compatibility, and send `notifications/initialized` before issuing `tools/call`.
   - Enforces `catalog.mcp_tools[server][tool].timeout_ms` on every `tools/call`.
4. **Result Extraction & Boundary Validation:**
   - If MCP response has `isError: true` or JSON-RPC `error`, raises catchable `Error { code: "TOOL_ERROR", retryable: ..., ... }`.
   - Otherwise extracts `structuredContent` if present; else joins `content` items of `type: "text"` and attempts canonical JSON parsing (falling back to plain string).
   - Strictly validates extracted value against `catalog.mcp_tools[server][tool].result_schema` and `t<ret>` (raising `TOOL_SCHEMA_ERROR` on mismatch).

### 6.6 External Tool Worker Bridge (`tool.<name>`)

To preserve SPL's `tool.<name>(args)` namespace without embedding a JavaScript engine inside Rust, `spl-vm` delegates `EFF_JS_TOOL` to an external worker process speaking **newline-delimited JSON-RPC 2.0 over stdio**:

- **Configuration:** Configured via `--tools-worker <cmd>` (generic executable) or `--js-tools <module.mjs>` (which launches a bundled minimal Node.js shim `node <shim> <module.mjs>`).
- **Wire Protocol:**
  - Request (VM -> worker `stdin`):
    `{"jsonrpc":"2.0","id":1,"method":"tool/call","params":{"name":"parse_invoice","args":{...}}}`
  - Success response (worker `stdout` -> VM):
    `{"jsonrpc":"2.0","id":1,"result":<canonical_json_value>}`
  - Error response (worker `stdout` -> VM):
    `{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"...","data":{"code":"TOOL_ERROR","retryable":false}}}`
- **Lifecycle & Safety:**
  - Spawned lazily on the first `tool.*` call and kept alive for the duration of the VM run; terminated cleanly on VM exit.
  - Enforces `catalog.js_tools[name].timeout_ms` per call; if a call times out or the worker crashes, kills/resets the worker and raises catchable `Error { code: "TOOL_ERROR", retryable: true, ... }`.
  - Validates returned `result` against `catalog.js_tools[name].result_schema` and `t<ret>` (raising `TOOL_SCHEMA_ERROR` on mismatch).

---

## 7. Rust Crate Structure, CLI, and Subprocess Contract

### 7.1 Workspace Layout (`./vm`)

```text
vm/
├── Cargo.toml
├── src/
│   ├── lib.rs            # Public library API: verify_bytecode, run_vm, replay_vm
│   ├── main.rs           # Standalone CLI entrypoint (spl-vm)
│   ├── bytecode.rs       # SPLB 6 parser, AST, serializer, canonical SHA-256
│   ├── verifier.rs       # 4-phase static bytecode & capability verifier
│   ├── value.rs          # SplValue (CoW), checked i64/f64, canonical JSON (ryu-js)
│   ├── schema.rs         # SPL type & JSON Schema runtime validator
│   ├── builtins.rs       # Pure deterministic built-ins
│   ├── vm.rs             # Stack VM execution loop, limits, try/catch, WAL/replay
│   ├── state.rs          # Transactional durable state load + atomic commit
│   ├── trace.rs          # Normative trace & WAL serialization
│   ├── effects/
│   │   ├── mod.rs        # EffectDispatcher trait + built-in RuntimeDispatcher
│   │   ├── openai.rs     # model.ask, model.decide, web.search
│   │   ├── web.rs        # Hardened web.fetch (SSRF + DNS pinning)
│   │   ├── fs.rs         # Capability-based FS (cap-std)
│   │   ├── shell.rs      # Preconfigured shell profiles (no shell, Job/PG kill)
│   │   ├── mcp.rs        # Standard MCP client (stdio + Streamable HTTP)
│   │   └── tool_bridge.rs# External JSON-RPC stdio bridge for tool.*
│   └── cli.rs            # Subcommands, flags, and JSON envelope mode
└── tests/                # Conformance & adversarial security test suites
```

### 7.2 CLI Interface (`spl-vm`)

`spl-vm` mirrors the subcommand and flag conventions of `src/cli.ts`:

- `spl-vm run <file.splb|-> [options]`
  - `-c, --catalog <file.json>` — Signature Catalog JSON (auto-detects `./catalog.json` if omitted)
  - `-i, --inputs <file.json>` / `--input-json <json>` / `--arg <key=value>` (repeatable)
  - `-s, --state <file.json>` / `--commit-state` / `--save-state <file.json>`
  - `--mount <root=dir>` (repeatable)
  - `--mcp-config <file.json>` — MCP servers configuration
  - `--js-tools <module.mjs>` / `--tools-worker <cmd>` — External worker for `tool.*`
  - `--limits <file.json>` — Override logical `VmLimits`
  - `--wal <wal.jsonl>` — Append-only effect WAL (auto-resumes if non-empty)
  - `--trace-out <file.json>` — Write normative canonical trace JSON
  - `--envelope <file.json|->` — Machine-to-machine JSON Run Envelope mode (ideal for subprocess callers like `src/cli.ts`)
  - `--json` / `--result-only` / `-q, --quiet`
- `spl-vm verify <file.splb|-> [-c <catalog.json>] [--mount <root=dir>] [--json]`
  - Runs the full static bytecode verifier without executing code.
- `spl-vm replay <file.splb|-> --trace <trace.json> [--strict] [--wal <wal.jsonl>] [...]`
  - Strictly replays a trace offline (`0` network/process calls) or recovers from a partial WAL.
- `spl-vm inspect <file.splb|-> [--disasm] [--json]`
  - Prints `bytecode_sha256`, `catalog_sha256`, `CAPS`, `INPUTS`, `STATE`, `TYPES`, `SCHEMAS`, and `FN` signatures.

### 7.3 Subprocess JSON Run Envelope (`--envelope`)

For clean integration with the TypeScript CLI (`src/cli.ts`) or embedding hosts, `spl-vm run --envelope -` reads a single UTF-8 JSON object from `stdin` and writes a single canonical JSON trace object to `stdout`:

```json
{
  "bytecode": "SPLB 6\n...",
  "catalog": { "...": "..." },
  "inputs": { "...": "..." },
  "initial_state": { "...": "..." },
  "limits": { "...": "..." },
  "mounts": { "workspace": "/abs/path" },
  "mcp_servers": { "...": "..." },
  "tools_worker": { "command": "node", "args": ["shim.mjs", "js_tools.mjs"] },
  "replay_effects": [],
  "strict_replay": false
}
```

### 7.4 Exit Codes and Secrets Hygiene

- **Exit codes:**
  - `0`: Program verified and returned normally (`result.status == "ok"`).
  - `1`: Runtime VM trap or unhandled error (`result.status == "trap"`).
  - `2`: Verification error (`VERIFY_*`), invalid CLI arguments, or missing configuration/I/O error prior to execution.
- **Secrets hygiene:**
  - API keys (`OPENAI_API_KEY`) and MCP/tool credentials MUST be supplied via environment variables only.
  - `spl-vm` MUST NEVER write environment secrets, resolved `Authorization` headers, or raw env dumps into traces, WAL files, stdout results, or error messages.

---

## 8. Conformance & Security Test Matrix

A conforming `./vm` implementation MUST pass the following automated Rust test suites (`cargo test`):

1. **Bytecode Parser & Static Verifier (`tests/verifier.rs`):**
   - Rejects `SPLB 5`, malformed headers, out-of-order sections, out-of-bounds indices, type mismatches, stack-height merge divergences, uninitialized local reads, unbalanced `TRY_PUSH`/`TRY_POP`, fallthrough functions, impure `STATE` initializers, `CATALOG` hash mismatches, and `CAPS` discrepancies (missing or extra capabilities).
2. **Value, Arithmetic, & Built-in Semantics (`tests/vm_semantics.rs`):**
   - Signed `i64` overflow (`i64::MAX + 1`, `-i64::MIN`, `i64::MIN / -1`, `DIV_BY_ZERO`), shift bounds (`< 0`, `>= 64`), finite `f64` (`NaN`/`±Infinity` trap, `-0.0 -> +0.0`), ECMAScript canonical float JSON formatting, Unicode scalar string indexing/slicing (multi-byte emoji/combining marks), CoW isolation on nested mutations, and `try`/`catch` multi-frame unwinding.
3. **Logical Limits & Traps (`tests/limits.rs`):**
   - Deterministic `LIMIT_EXCEEDED` traps for `max_steps` (including variable-length work units), `max_call_depth`, `max_operand_stack`, `max_memory_bytes`, `max_state_bytes`, `max_effects_total`, and `max_effects_by_kind`.
4. **Durable State, WAL Recovery, & Replay (`tests/state_replay.rs`):**
   - Atomic state commit on normal return, full rollback on trap/unhandled error, mid-run crash recovery from partial `wal.jsonl`, strict offline replay (`0` live effect calls), and mandatory `REPLAY_DIVERGENCE` on mutated effect kind/target/args or unexpected extra effect.
5. **Sandboxed FS Security (`tests/fs_security.rs`):**
   - Blocks `..`, leading `/`, `\`, `\0`, drive letters, Windows ADS (`foo:bar`), Windows reserved names (`CON`, `NUL.txt`), symlinks and junctions escaping the mounted root, `max_file_bytes` violations, and read-only root write attempts.
6. **Hardened Web Fetch & Shell Profiles (`tests/web_shell_security.rs`):**
   - Blocks loopback/private/link-local/CGNAT/IPv4-mapped IPv6 targets, redirect-to-private-IP SSRF, domain denylist/allowlist enforcement, streaming `max_response_bytes` truncation, shell metacharacters passed literally as argv (zero shell interpolation), `env_allowlist` stripping, and child process-tree kill on `timeout_ms`.
7. **Standard MCP & Tool Bridge (`tests/mcp_and_tools.rs`):**
   - End-to-end mock stdio MCP server and mock Streamable HTTP MCP server (both direct JSON and SSE responses, `Mcp-Session-Id` persistence, `DELETE` teardown, `isError: true`, schema validation mismatch).
   - End-to-end mock stdio JSON-RPC `tool.*` worker (success, timeout kill + recovery, schema mismatch).
8. **Cross-Frontend Integration:**
   - Compiles representative `.spl` programs with the updated TypeScript `SPLB 6` compiler (`src/compiler.ts`), verifies and executes them via `spl-vm` (both CLI flags and `--envelope -`), and asserts deterministic canonical trace output.
