# SPL v6 Formal Verification & Value-Immutability Specification

> **Status**: Specification (Tier 3 — Sound Formal Verification, `readonly struct`, and `ReadonlyArray[T]`)
> **Verification Architecture**: Hybrid Deductive Verification (Weakest Precondition + Explicit Heap) & Bounded Symbolic Execution over SMT-LIB2 (`z3` / `cvc5`)
> **Core Guarantee**: Zero breaking changes to existing SPL v6 programs; 100% sound static verification (no false proofs) with runtime contract enforcement at `pub fn`, `extern fn`, `effect`, and reflection boundaries across both ESM JS and WasmGC targets.

---

## 1. Design Principles & Goals

1. **Zero Breaking Changes**:
   - All contract keywords (`requires`, `ensures`, `modifies`, `invariant`, `decreases`) are **contextual**—existing variables and struct fields (such as `let result = ...` or `struct S { invariant: boolean }`) remain 100% valid.
   - `readonly` and `..` are already tokens in SPL v6 ([grammar/spl_v6.ebnf](grammar/spl_v6.ebnf)).
   - Existing `assert(cond)` calls remain valid runtime checks and automatically become static Verification Conditions (VCs) under `spl verify`.
2. **Zero Runtime npm Dependencies**:
   - Preserves `package.json` `"dependencies": {}`.
   - `spl verify` communicates with an external SMT-LIB2 solver (`z3` or `cvc5`) over stdin/stdout via a pluggable solver driver, with deterministic resource limits and `--emit-smt` debugging output.
3. **Instant `spl check`, Dedicated `spl verify`**:
   - `spl check` lexes, parses, typechecks, purity-checks, and effect-checks all contracts with zero SMT solver latency and no requirement for `z3`/`cvc5` to be installed.
   - `spl verify` discharges VCs statically in either **deductive** (default, unbounded proofs) or **bounded** (`--mode bounded --bound <k>`, zero-invariant bug/trap finding) mode.
4. **Value-First Ergonomics, Sound Mutable Escape Hatch**:
   - Deeply immutable `readonly struct` and covariant `ReadonlyArray[T]` provide zero-aliasing, zero-`modifies` verification for domain logic.
   - Existing mutable `struct`s, records, and `Array[T]` remain fully verifiable via a sound Burstall-Bornat explicit heap model (`modifies`, `old(...)`, `ref_eq`).
5. **End-to-End Boundary Soundness (JS & WasmGC Parity)**:
   - Proved guarantees cannot be subverted by untrusted JS callers, buggy `extern fn`s, mocked `effect` handlers, or dynamic `meta[T]().construct(...)` reflection.

---

## 2. Compilation & Verification Pipeline

```text
SPL Source(s)
   │
   ▼  lexer.ts → parser.ts → linker.ts → checker.ts
CheckedProgram (types, effects, immutability, purity & encapsulation checked)
   │
   ├──▶ src/verify_ir.ts     Verification IR (SSA / CFG + Explicit Heap + Safe-Int Analysis)
   │       │
   │       ├──▶ Deductive Mode:  WP VC Generation (requires/ensures/invariant/decreases/traps)
   │       └──▶ Bounded Mode:    Loop/Recursion Unrolling (depth k) -> Path Constraints + Traps
   │               │
   │               ▼
   │       src/smt_emit.ts    SMT-LIB2 Encoder (Int / QF_FP / Datatypes / Arrays / Quantifiers)
   │               │
   │               ▼
   │       src/smt_solver.ts  External Solver Driver (`z3` / `cvc5` subprocess + model parser)
   │               │
   │               ▼
   │       Diagnostics & Concrete SPL Counterexamples (mapped to exact Source Spans)
   │
   ├──▶ src/codegen.ts        ESM JS + runtime boundary contract checks
   └──▶ src/wasm_codegen.ts   WasmGC + identical runtime boundary contract checks
```

---

## 3. Language Extensions & Grammar Deltas (Zero-Breaking)

All additions below extend [grammar/spl_v6.ebnf](grammar/spl_v6.ebnf) without reserving new hard keywords.

### 3.1 Deeply Immutable `readonly struct`, `ReadonlyArray[T]` & Copy-Update

```ebnf
struct_decl       = [ "readonly" ] , "struct" , IDENT , [ type_param_list ] ,
                    "{" , [ struct_member , { "," , struct_member } , [ "," ] ] , "}" ;

struct_member     = IDENT , ":" , type_expr                  (* field; lookahead ':' disambiguates *)
                  | "invariant" , expr ;                     (* struct invariant; lookahead != ':' *)

primary_type      = ...
                  | "ReadonlyArray" , "[" , type_expr , "]" ;

struct_lit        = UPPER_IDENT , [ "::" , UPPER_IDENT | type_arg_list ] ,
                    "{" , [ struct_update_base , "," ] ,
                    [ field_init , { "," , field_init } , [ "," ] ] , "}" ;

struct_update_base = ".." , expr ;
```

**Disambiguation Rules**:
- Inside `struct { ... }`, `invariant` followed immediately by `:` parses as a normal field named `invariant`; otherwise it parses as a `struct` invariant clause.
- Inside `StructName { ..base, field: val }`, `..base` must appear first (if present) and evaluates `base` once before overriding the listed fields to construct a fresh struct instance.

### 3.2 Function, Method, Trait, Effect, Extern & Loop Contracts

```ebnf
fn_decl           = "fn" , IDENT , [ type_param_list ] ,
                    param_list , [ return_sig ] , { fn_contract } , block_expr ;

method_fn_decl    = "fn" , IDENT , [ type_param_list ] ,
                    param_list_with_self , [ return_sig ] , { fn_contract } , block_expr ;

trait_method_sig  = "fn" , IDENT , [ type_param_list ] ,
                    typed_param_list_with_self , return_sig_required , { fn_contract } , ";" ;

effect_method_sig = "fn" , IDENT , [ type_param_list ] ,
                    typed_param_list , return_sig_required , { fn_contract } , ";" ;

extern_fn_decl    = [ "async" ] , "extern" , [ "async" ] , "fn" , IDENT ,
                    typed_param_list , "->" , type_expr , [ "=" , STRING ] ,
                    { fn_contract } , ";" ;

fn_contract       = "requires" , expr
                  | "ensures" , [ "(" , IDENT , ")" , "=>" ] , expr
                  | "modifies" , expr , { "," , expr }
                  | "decreases" , expr , { "," , expr } ;

while_expr        = "while" , expr , { loop_contract } , block_expr ;
loop_expr         = "loop" , { loop_contract } , block_expr ;
for_expr          = "for" , IDENT , "in" , expr , { loop_contract } , block_expr ;

loop_contract     = "invariant" , expr
                  | "decreases" , expr , { "," , expr } ;
```

### 3.3 Quantifiers & Specification Intrinsics

```ebnf
expr              = ...
                  | quantifier_expr ;

quantifier_expr   = ( "forall" | "exists" ) , IDENT , "in" , expr , "=>" , expr ;
```

- **Contextual Parsing of `forall` / `exists`**: Recognized only when followed by `IDENT "in"`; otherwise `forall`/`exists` parse as ordinary identifiers.
- **Flat Binary Operator Rule (`SPEC §3.3`)**: Quantifiers sit at the same precedence level as `lambda_expr`. Combining a quantifier with binary operators requires explicit parentheses: `(forall x in xs => x > 0n) and (xs.len() > 0)`.
- **Return Value Binding in `ensures`**:
  - Writing `ensures (r) => expr` binds `r` to the return value.
  - Writing `ensures expr` (without an explicit binder) implicitly binds contextual identifier `result` to the return value.
  - **Shadowing Guard**: If a function already has a parameter named `result`, using shorthand `ensures expr` referencing `result` is a compile error (`E_CONTRACT_RESULT_SHADOWED`), instructing the user to use `ensures (r) => ...`.
- **Specification-Only Intrinsics**:
  - `old(expr)`: Valid **only** inside `ensures` and loop `invariant` clauses. Evaluates `expr` in the function's entry pre-state heap. Nesting `old(old(e))` is a compile error (`E_NESTED_OLD`).
  - `assert(cond)`: Existing SPL built-in (`boolean -> Null`). Checked both **statically** (as a VC in `spl verify`) and **at runtime** (`SplTrap::ContractViolation` if false).
  - `assume(cond)`: Built-in (`boolean -> Null`). Introduces `cond` as an unchecked hypothesis in `spl verify`, checks `cond` at runtime (`SplTrap::ContractViolation` if false), and taints the enclosing function with an `ASSUMPTION` audit flag (Section 10.2).

---

## 4. Type System Rules: Deep Immutability & Invariant Encapsulation

### 4.1 Deep Immutability Predicate (`Immutable(T)`)

A type $T$ is **deeply immutable** (`Immutable(T)`) iff it is inductively (coinductively for isorecursive nominal types) satisfied by:

| Type $T$ | `Immutable(T)` |
| --- | --- |
| `number`, `string`, `boolean`, `bigint`, `symbol`, `Null`, `Never`, `Range` | **Yes** |
| `(T1, ..., Tn)` (Tuple) | **Yes** iff $\forall i.\; \text{Immutable}(T_i)$ |
| `ReadonlyArray[E]` | **Yes** iff $\text{Immutable}(E)$ |
| `readonly struct S[T1..Tn]` | **Yes** iff every field type (after instantiating `T1..Tn`) satisfies `Immutable` |
| `enum E[T1..Tn]` | **Yes** iff every variant payload type (after instantiating `T1..Tn`) satisfies `Immutable` |
| `Array[E]`, mutable `struct`, structural `{ ... }`, `Map`, `Set`, `JsRef`, `JsValue`, `Callable`, `Object` | **No** |

### 4.2 `readonly struct` Rules

1. **Deep Immutability Check**: Every field of a `readonly struct` must have a type satisfying `Immutable(T)`. Generic `readonly struct Box[T] { val: T }` enforces `Immutable(T)` at every instantiation site (e.g., `Box[bigint]` is valid; `Box[Array[bigint]]` fails with `E_MUTABLE_IN_READONLY_STRUCT`).
2. **Write Prohibition**: Assigning `s.f = v;` to any field of a `readonly struct` is a compile error (`E_READONLY_FIELD_WRITE`).
3. **Row Polarity**: A `readonly struct` satisfies `{ readonly f: T, .. }` (covariant read) and **never** satisfies `{ mut f: T, .. }`.
4. **Variance**: Because all fields are immutable, type parameters of a `readonly struct` in covariant positions are **covariant** (unlike mutable `struct`s whose mutable fields are invariant).
5. **Value Equality & Zero-Aliasing Verification**:
   - `readonly struct` values have no observable mutation; they never appear in `modifies` clauses (`E_MODIFIES_IMMUTABLE`) and compile directly to pure algebraic SMT datatypes.
   - Structural copy-update `S { ..base, f: v }` constructs a fresh value preserving all unlisted fields of `base` (works on both `readonly struct` and mutable `struct`, enforcing invariants on the new instance).
   - **Runtime Representation**:
     - ESM JS: plain object with `[SPL_META]` + `Object.freeze(obj)` (shallow-frozen; deep immutability is guaranteed statically by the typechecker and enforced at FFI by `FromJs`).
     - WasmGC: `(type $Struct_<Name> (sub final $SplStructBase (struct (field $desc_id i32) (field <FieldTy>) ...)))` with immutable WASM struct fields (no `(mut ...)`).

### 4.3 `ReadonlyArray[T]` Rules

1. **Variance**: Strictly **covariant** in `T` (`ReadonlyArray[number] <: ReadonlyArray[Object]`).
2. **Built-in Operations**:
   - Indexing `ro[i] -> Option[T]` (read-only; `ro[i] = v;` is a compile error `E_READONLY_INDEX_WRITE`).
   - `.len() -> number`, `.get(i) -> Option[T]`, `.iter() -> () -> Option[T]`, `.map(f)`, `.filter(f)`, `.reduce(init, f)`, `.to_array() -> Array[T]` (returns a fresh shallow mutable copy).
   - `Iterable[T]` and `Eq` (element-wise when `T: Eq`) are sealed built-in implementations.
   - Conversion from mutable `Array[T]`: `arr.freeze() -> ReadonlyArray[T]` creates a **fresh shallow copy** (O(n)) so subsequent mutations to `arr` cannot alter the frozen snapshot.
3. **Runtime Representation**:
   - ESM JS: frozen JS array copy with `[SPL_META]` descriptor (`kind: "ReadonlyArray"`).
   - WasmGC: `(type $SplReadonlyArray (struct (field $desc_id i32) (field $len i32) (field $data (ref $AnyArr))))` with immutable `$len` and `$data` slots and no mutating methods exposed.

### 4.4 Encapsulation of Mutable `struct` Invariants

To prevent external callers or row-polymorphic views from breaking a mutable struct's invariant:

1. **Invariant Field Set**: Let $\text{InvFields}(S)$ be the set of fields of mutable `struct S` referenced in any `invariant` clause of `S`.
2. **Encapsulation**:
   - Fields in $\text{InvFields}(S)$ are **read-only outside `impl S`** (`acc.balance = -1n;` outside `impl Account` is a compile error `E_INVARIANT_FIELD_WRITE`).
   - Fields **not** in $\text{InvFields}(S)$ remain mutable externally as in standard SPL v6.
3. **Row Polymorphism Restriction (Soundness Rule)**:
   - A mutable `struct S` satisfies `{ readonly f: T, .. }` for all fields `f`.
   - `S` satisfies `{ mut f: T, .. }` **only** if $f \notin \text{InvFields}(S)$. Passing `Account` to `{ mut balance: bigint, .. }` is a compile error (`E_INVARIANT_ROW_MUTATION`).
4. **Visible-State Discipline**:
   - Inside an `impl S` method, fields in $\text{InvFields}(S)$ may temporarily violate the invariant during multi-field updates (e.g., updating `self.low` and `self.high`), **provided** the invariant is proved to hold:
     1. Immediately after every `S { ... }` constructor expression.
     2. Immediately **before** any outgoing call (function, method, or closure) that could observe `self` (preventing re-entrancy paradoxes).
     3. At every method exit (`return`, `?`, or block completion).

---

## 5. Specification Expression Rules (Purity, Totality & Termination)

Every expression appearing in `requires`, `ensures`, `invariant`, `decreases`, or quantifier bodies must satisfy **all four** rules checked by `checker.ts` / `verify_ir.ts`:

1. **Boolean / Measure Typing**:
   - `requires`, `ensures`, `invariant`, `assert`, `assume`, and quantifier bodies must have static type `boolean`.
   - `decreases` expressions must have type `bigint`, safe-integer `number`, `boolean` (`false < true`), or a finite nominal `enum` / `readonly struct` (structural subterm order).
2. **Strict Purity (Zero Effects & Zero Mutation)**:
   - Inferred effect set must be **empty** (`inferredEffects.size === 0`). Calling `fs`, `net`, `clock`, `rand`, `io`, `ffi`, `ffi_async`, or user `effect`s in a contract is a compile error (`E_EFFECTFUL_SPEC`).
   - Calling any function with a non-empty `modifies` clause, or executing any assignment / `.push()` / `.pop()` / `.set()`, inside a spec expression is a compile error (`E_MUTATING_SPEC`).
3. **Well-Definedness (Trap-Freedom of Contracts)**:
   - Spec expressions themselves must not trap! For example, `requires (b != 0n) and ((a / b) > 0n)` is valid because short-circuit `and` guards `a / b`, whereas `requires (a / b) > 0n` emits a well-definedness VC failure (`E_SPEC_DIV_BY_ZERO`).
4. **Termination of Recursive Spec Functions (Axiom Consistency)**:
   - Any recursive function (direct or mutually recursive) called from a specification clause **must** declare a `decreases` clause and prove strict well-founded descent on every recursive call.
   - Calling an unproved or non-terminating recursive function in a contract is rejected (`E_SPEC_NON_TERMINATING`), preventing inconsistent SMT axioms (`bad(x) == bad(x) + 1` $\implies$ `unsat`).
5. **Bounded Quantifiers**:
   - `forall x in iter => P(x)` and `exists x in iter => P(x)` accept `iter` of type `Range`, `Array[T]`, or `ReadonlyArray[T]`.
   - **Range domain**: `forall i in range(a, b) => P(i)` lowers to $\forall i \in \mathbb{Z}.\; (a \le i < b) \implies P(i)$ (for `step == 1`; general non-zero step $s$ lowers to $\forall k \ge 0$ with $a + k \cdot s$ in bounds).
   - **Sequence domain**: `forall x in arr => P(x)` lowers to $\forall i.\; (0 \le i < \text{len}(arr)) \implies P(\text{select}(arr, i))$.
   - Because all quantifiers are **domain-bounded**, they can be both:
     - Encoded with clean SMT triggers (`select(arr, i)`) in **deductive mode** (and unrolled explicitly when length is statically bounded), and
     - Evaluated directly at **runtime** for boundary checks (`pub fn` / `extern fn` / `assert`)!

---

## 6. Explicit Heap & Framing Model (Mutable Objects & Arrays)

Pure functions over primitives, tuples, enums, `readonly struct`, and `ReadonlyArray[T]` bypass the heap model entirely and lower directly to pure SMT terms.

For functions that read or write mutable `struct`s, records, or `Array[T]`:

### 6.1 Burstall-Bornat Per-Field Heap Encoding

- Every heap object (mutable `struct`, record, or `Array[T]`) is represented by an opaque reference `Ref` (SMT `Int` sort, with `ref_eq(a, b)` encoded directly as `(= a b)`).
- A global allocation predicate `alloc: Array[Ref -> Bool]` tracks live references. Fresh allocations (`S { ... }`, `[...]`) pick a fresh `r` with `(not (select alloc r))` and update `alloc' = (store alloc r true)`, guaranteeing newly allocated objects never alias pre-existing references!
- Each mutable struct/record field `f: T` has an independent SMT array `H_f: Array[Ref -> [[T]]]`.
  - Read `x.f` → `(select H_f x)`
  - Write `x.f = v` → `H_f' = (store H_f x v)`
- Each mutable `Array[T]` has two SMT maps: `H_arr_len: Array[Ref -> Int]` (with `0 <= len <= 2^32 - 1`) and `H_arr_data: Array[Ref -> Array[Int -> [[T]]]]`.
  - Safe index `a[i]` → `ite (0 <= i < len(a)) (Some (select (select H_arr_data a) i)) None`.
  - Statement write `a[i] = v;` → generates VC `0 <= i < len(a)` (trap-freedom) and updates `H_arr_data`.
  - `.push(v)` → increments `H_arr_len[a]` and stores `v` at old length.

### 6.2 `modifies` Frame Checking & Call-Site Frame Axioms

1. **Function Body Check**: Every mutation `x.f = v`, `a[i] = v`, `a.push(v)` inside function `F` must prove that `x` (or `a`) is either:
   - Allocated freshly inside `F` (`not (select alloc_entry x)`), OR
   - Equal (`ref_eq`) to one of the references listed in `F`'s `modifies` clause (evaluated in pre-state `old(...)`).
   - Calling another function `G` with `modifies m1, ...` requires every `mi` to be freshly allocated in `F` or covered by `F`'s `modifies` set.
2. **Call-Site Frame Axiom**: When caller `C` invokes `F` with `modifies M`:
   - For every field map `H_f` (and `H_arr_len` / `H_arr_data`), the post-call heap `H_f_after` satisfies:
     $$\forall r \in \text{Ref}.\; (\text{alloc}_{\text{before}}(r) \land r \notin M) \implies H_{f,\text{after}}[r] = H_{f,\text{before}}[r]$$
   - Fresh allocations inside `F` satisfy `alloc_after(r)` without disturbing any pre-existing `r` outside `M`.
3. **Aliasing**: If `F(a: Account, b: Account)` does **not** declare `requires !ref_eq(a, b)`, the solver freely tests `(= a b)` and will report a counterexample whenever aliasing breaks a postcondition or invariant.
4. **Loop Framing**: A loop body may mutate only locals and references allowed by the enclosing function's `modifies` clause (or freshly allocated inside the loop). Unmodified heap locations are automatically framed across loop iterations; modified locations are havoced to arbitrary values satisfying the loop's `invariant` clauses.

---

## 7. Sound Numeric Encoding (`bigint` & Finite IEEE-754 `number`)

### 7.1 `bigint` (Exact Mathematical Integers)

- Encoded directly as SMT-LIB2 `Int`.
- `+`, `-`, `*`, unary `-`, comparisons map directly to SMT `+`, `-`, `*`, `<`, `<=`, `>`, `>=`, `=`.
- `/` and `%` emit mandatory divisor VC `rhs != 0` (`SplTrap::DivisionByZero`) and use **truncation-toward-zero** semantics matching JS/SPL `BigInt` (`tdiv`/`trem` defined via SMT Euclidean `div`/`mod` + sign adjustment).
- `.checked_div(b)` / `.checked_rem(b)` return `None` when `b == 0` and `Some(tdiv/trem)` otherwise (never trap).

### 7.2 `number` (Sound Safe-Int Fast Path + Bit-Precise `QF_FP` Fallback)

SPL `number` is strictly finite IEEE-754 binary64 with `-0` normalized to `+0` and traps on `NaN`/`±Infinity` ([SPEC.md §2.2, §6](SPEC.md)). Modeling `number` as SMT `Real` is **forbidden** because it is unsound for rounding and overflow.

Instead, the verifier uses a **two-tier 100% sound strategy**:

1. **Tier 1 — Sound Safe-Integer Fast Path (SMT `Int`)**:
   - Let $M = 2^{53} - 1 = 9007199254740991$ (`Number.MAX_SAFE_INTEGER`). Every integer in $[-M, M]$ is represented **bit-for-bit exactly** in IEEE-754 float64 with exact `+`, `-`, `*`, unary `-`, and comparisons whenever the result also lies in $[-M, M]$.
   - A `number` variable/expression qualifies for Tier 1 iff every operation touching it in the VC slice is in:
     `{ integer literal in [-M, M], arr.len(), ro.len(), str.len(), +, -, *, unary -, ==, !=, <, <=, >, >= }`.
   - **Mandatory Soundness Side-Conditions**: Every Tier 1 parameter (unless derived from `.len()` which is bounded in $[0, 2^{32}-1]$) must be constrained to an integer in $[-M, M]$, and every Tier 1 arithmetic operation emits an automatic VC proving the mathematical result $r$ satisfies $-M \le r \le M$.
   - This makes array indexing, `range(...)`, `while i < arr.len()`, and integer-count arithmetic solve in milliseconds via `QF_LIA` / `LIA` with **zero loss of IEEE-754 soundness**.
2. **Tier 2 — Bit-Precise IEEE-754 `QF_FP` Fallback**:
   - Whenever a VC slice involves fractional literals (`0.5`), `/`, `%`, `**`, `.sqrt()`, `.floor()`, `.ceil()`, `.round()`, bitwise ops on `number`, or when a Tier 1 safe-int side-condition fails, that VC slice automatically lowers `number` to SMT-LIB2 `Float64` (`(_ FloatingPoint 11 53)`) with rounding mode `RNE` (round-nearest-even):
     - Every `number` input assumes `(and (not (fp.isNaN x)) (not (fp.isInfinite x)) (not (fp.isNegativeZero x)))`.
     - Every arithmetic op emits a mandatory **finiteness VC**: `(and (not (fp.isNaN res)) (not (fp.isInfinite res)))` (`SplTrap::NonFiniteNumber`), plus `(not (fp.isZero rhs))` for `/` and `%` (`SplTrap::DivisionByZero`).
     - `-0.0` normalization is encoded via `(fp.add RNE res (_ +zero 11 53))`.
     - Non-trapping `.checked_add/sub/mul/div/rem/sqrt` return `None` when the `QF_FP` result is non-finite (or divisor is zero / input $< 0$ for `sqrt`) and `Some(norm(res))` otherwise.

---

## 8. Dual Verification Modes (Deductive & Bounded)

Both modes share the same `verify_ir.ts`, `smt_emit.ts`, `smt_solver.ts`, and contract syntax:

### 8.1 Deductive Mode (`spl verify` / `--mode deductive`, Default)

- **Method**: Modular Weakest Precondition (WP) verification per function.
- **Callee Abstraction**: Function calls are replaced by their contract (`assert requires`, havoc `modifies` + frame axiom, `assume ensures`). The callee's body is verified independently.
- **Loops**: Require `invariant` clauses (checked on entry and inductive preservation) and, when proving termination (`--check-termination` or inside spec functions), a `decreases` measure proved strictly decreasing and bounded below.
- **Recursion**: Verified inductively by assuming the callee's contract on recursive calls (and proving `decreases` strict descent).
- **Guarantee**: `PROVED` means the property and trap-freedom hold for **all** possible inputs, arbitrary array lengths, and unbounded loop iterations.

### 8.2 Bounded Symbolic Mode (`spl verify --mode bounded --bound <k>`)

- **Method**: Bounded symbolic execution (default `k = 8`).
- **Loops & Recursion**: Automatically unrolled up to depth `k` without requiring manual `invariant` or `decreases` clauses.
  - If an execution path can exceed bound `k`, the verifier emits an explicit **`UNWIND_EXCEEDED`** warning (or error under `--strict-unwinding`) so a bounded pass is **never** mistaken for an unbounded proof!
- **Callee Handling**: Small pure private helpers are inlined up to call depth `k`; functions with contracts may use either their body or contract (`--inline-verified`).
- **Primary Use Cases**:
  1. Zero-annotation **trap-freedom hunting** (finding `DivisionByZero`, `NonFiniteNumber`, `IndexOutOfBounds`, or `panic` counterexamples on existing SPL code).
  2. Rapidly checking `requires`/`ensures`/`assert` during development before writing loop invariants.
  3. Optionally generating concrete SPL regression `test "..." { ... }` snippets from counterexamples (`--emit-test`).

---

## 9. Traits, Effects, FFI & Runtime Boundary Enforcement

### 9.1 Trait Contracts (Behavioral Subtyping)

A `trait` method signature may attach `requires`, `ensures`, `modifies`, and `decreases`:
```spl
trait NonEmptyStack[T] {
  fn len(self) -> number
    ensures result >= 0;

  fn pop(self) -> T
    requires self.len() > 0
    modifies self
    ensures self.len() == (old(self.len()) - 1);
}
```
- **Impl Obligation (LSP)**: Every `impl Trait for Type` must prove:
  1. **Precondition weakening**: $\text{Req}_{\text{trait}} \implies \text{Req}_{\text{impl}}$ (omitting `requires` in the `impl` inherits $\text{Req}_{\text{trait}}$).
  2. **Postcondition strengthening**: $\text{Req}_{\text{trait}} \land \text{Ens}_{\text{impl}} \implies \text{Ens}_{\text{trait}}$ (and the `impl` body satisfies $\text{Ens}_{\text{impl}}$).
  3. **Frame narrowing**: $\text{Modifies}_{\text{impl}} \subseteq \text{Modifies}_{\text{trait}}$.
- **Built-in Operator Trait Laws**: Built-in sealed primitive impls (`number`, `bigint`, `string`, `boolean`) carry built-in exact axioms. User `impl Eq` / `impl Ord` may optionally attach `ensures` contracts; without them, custom trait methods are treated soundly as uninterpreted pure functions (or effectful/mutating per signature).

### 9.2 Effect & `extern fn` Contracts

- `effect` and `extern fn` declarations may carry `requires` and `ensures`:
  ```spl
  extern fn parse_port(raw: string) -> Result[number, Error]
    ensures match result {
      Result::Ok(p) => (p >= 1) and (p <= 65535),
      Result::Err(_) => true,
    };
  ```
- **Static Role**: In `spl verify`, callers must prove the `requires` of an `effect`/`extern fn` call and may rely on its `ensures` as a post-call axiom.
- **Runtime Enforcement (Closing the Trust Gap)**:
  - **`extern fn` return checks**: The compiler-generated FFI wrapper validates the `ensures` clause on the return value *after* `FromJs` marshaling; if it fails, the wrapper returns `Result::Err(FfiError { code: "E_EXTERN_CONTRACT", ... })` (for `Result`-returning externs) or throws `SplTrap::ContractViolation`.
  - **`effect` handler checks**: Inside `with_effects { ... }` mocks (and default host effect bridges), effect return values are runtime-checked against any declared `ensures` clause, throwing `SplTrap::ContractViolation` if a mock breaks the effect contract.

### 9.3 Runtime Boundary Checks (ESM JS & WasmGC Parity)

| Boundary / Construct | Default Codegen (`spl build` / `spl run`) | `--runtime-contracts=all` (Dev/Test) |
| --- | --- | --- |
| `pub fn` called from external JS/TS (FFI wrapper) | Enforces `FromJs` + struct `invariant`s + `requires` (throws `SplFfiError` on failure) | Same + checks `ensures` |
| `pub fn` called from verified SPL | Erased (proved statically) if verified; checked if caller is unverified | Checked (`SplTrap::ContractViolation`) |
| `extern fn` with `ensures` | Always runtime-checked on return | Always runtime-checked |
| `effect` with `ensures` | Always runtime-checked on handler return | Always runtime-checked |
| `struct` with `invariant` via `FromJs` / `meta[T]().construct()` | Always runtime-checked (returns `Result::Err`) | Always runtime-checked |
| `assert(cond)` / `assume(cond)` | Always runtime-checked (`SplTrap::ContractViolation`) | Always runtime-checked |

- **New Trap Code**: `SplTrap::ContractViolation` (consistent across `src/runtime.ts` and `src/wasm_runtime.ts`).
- **Quantifiers at Runtime**: Bounded `forall`/`exists` over `Range`, `Array`, and `ReadonlyArray` lower directly to short-circuiting loops in both JS and WasmGC, so boundary contracts containing quantifiers are executable without special restrictions!

---

## 10. SMT-LIB2 Solver Driver, Diagnostics & CLI

### 10.1 CLI Surface (`src/cli.ts`)

```text
spl verify [path] [options]
  --mode <deductive|bounded>   Verification mode (default: deductive)
  --bound <k>                  Unwind depth for bounded mode (default: 8)
  --fn <name>                  Verify only matching function(s) / struct(s)
  --solver <z3|cvc5|path>      SMT-LIB2 solver binary (default: auto-detect z3, then cvc5; env: SPL_SMT_SOLVER)
  --timeout-ms <ms>            Per-VC wall-clock timeout (default: 5000)
  --rlimit <n>                 Deterministic Z3 resource limit (default: 1000000)
  --check-traps                Check all implicit SplTrap VCs even on unannotated functions (default: on for functions with contracts, opt-in for all)
  --check-termination          Require termination proofs on all recursive/looping functions (always on for spec functions)
  --strict                     Treat UNKNOWN, UNWIND_EXCEEDED, and `assume(...)` as hard errors (exit code 1)
  --emit-smt <dir>             Write generated .smt2 VC files for offline inspection
  --emit-test                  Print concrete SPL `test` snippet for each counterexample
  --json                       Machine-readable verification report
```

### 10.2 Four-Valued Verification Status & Audit Integration

Every VC reports one of four unambiguous statuses:

| Status | SMT Result | Meaning & Exit Behavior |
| --- | --- | --- |
| `PROVED` | `unsat` (for negated VC) | Mathematically proved (unbounded in deductive mode; up to bound `k` in bounded mode). |
| `PROVED_WITH_ASSUMPTIONS` | `unsat` using `assume(...)` | Proved only under explicit `assume(...)` hypotheses; surfaced in `spl audit` and fails `--strict`. |
| `FAILED` | `sat` + model | Genuine violation! Reconstructs concrete SPL values for parameters, `old(...)` heap fields, and failing branch/trap span. Exit code 1. |
| `UNKNOWN` | `unknown` / timeout | Solver could not decide within limits. Never treated as proved; reports actionable hint (e.g., missing loop invariant, `QF_FP` complexity, or increase `--rlimit`). Exit code 1. |

### 10.3 Counterexample Reconstruction

When the solver returns `sat`, `src/smt_solver.ts` queries `(get-value (...))` for all parameters, relevant heap pre-state fields, and the failing condition's sub-expressions, formatting an SPL-native diagnostic:

```text
E_VERIFY_ENSURES (src/ledger.spl:24:3): Postcondition failed in `transfer`
  ensures from.balance == (old(from.balance) - amount)
  Counterexample:
    from   = Account#0 { id: "", balance: 100n }
    to     = Account#0   <-- aliases `from` (ref_eq(from, to) == true)
    amount = 50n
    old(from.balance) = 100n
    from.balance      = 100n   (expected 50n)
```

---

## 11. Soundness Invariants & Corner-Case Verification Matrix

| # | Corner Case / Paradox | Hazard if Unresolved | Normative Mitigation |
| --- | --- | --- | --- |
| V1 | `let result = ...` / `struct { invariant: bool }` in existing code | New keywords break valid SPL v6 programs | Contextual contract keywords + `:` lookahead in `struct` + `..base` update syntax (§3) |
| V2 | Function parameter named `result` inside `ensures` | Silent shadowing between parameter and return value | Compile error `E_CONTRACT_RESULT_SHADOWED`; require explicit `ensures (r) => ...` (§3.3) |
| V3 | Mutable `Array[T]` inside `readonly struct` | Mutating array breaks value immutability & zero-aliasing | Deep `Immutable(T)` check rejects mutable fields; use covariant `ReadonlyArray[T]` (§4.1–§4.3) |
| V4 | Mutating `arr` after `let ro = arr.freeze()` | Aliasing mutates frozen `ReadonlyArray[T]` | `.freeze()` allocates a fresh shallow copy (§4.3) |
| V5 | Passing invariant-bearing `struct` to `{ mut f: T, .. }` | Row-polymorphic helper smashes nominal struct invariant | Fields in $\text{InvFields}(S)$ forbid `{ mut f: T, .. }` row widening & external writes (§4.4) |
| V6 | Re-entrant callback observing half-updated struct | `impl` method calls closure while invariant is temporarily broken | Visible-state rule requires invariant to hold before any outgoing call (§4.4) |
| V7 | Non-terminating recursive `fn` called in `ensures` | `bad(x) == bad(x) + 1` yields `unsat` (proves anything!) | Recursive spec functions must be pure, total, and prove `decreases` (§5.4) |
| V8 | Partial/trapping expression inside `requires` (`a / b > 0`) | Undefined SMT division in hypothesis introduces unsoundness | Well-definedness VCs check contracts themselves for trap-freedom (§5.3) |
| V9 | Aliasing mutable parameters (`transfer(a, a, 50n)`) | Independent-variable encoding misses self-transfer bug | Burstall-Bornat heap maps `H_f[Ref]` model aliasing natively (§6.1) |
| V10 | Unlisted mutation escaping a function | Caller assumes untouched field stayed equal | Every write checked against `modifies` (or fresh `alloc`); frame axioms emitted at call sites (§6.2) |
| V11 | `number` modeled as SMT `Real` | Misses IEEE-754 rounding (`0.1 + 0.2 != 0.3`) & `NonFiniteNumber` traps | Safe-int `Int` fast path with mandatory $[-2^{53}+1, 2^{53}-1]$ VCs + bit-precise `QF_FP` fallback (§7.2) |
| V12 | Untrusted JS caller violating `pub fn` `requires` | External caller breaks proved postcondition / triggers `SplTrap` | `pub fn` FFI wrappers enforce `requires` + struct `invariant`s at runtime (§9.3) |
| V13 | Buggy `extern fn` or mocked `effect` violating `ensures` | Unsound axiom smuggled into verified SPL caller | FFI / `with_effects` wrappers check `ensures` at runtime (§9.2) |
| V14 | `meta[T]().construct(args)` bypassing struct `invariant` | Reflection allocates invalid struct instance | `construct()` & `FromJs[S]` evaluate `invariant` at runtime, returning `Result::Err` (§9.3) |
| V15 | `impl Trait` weakening postcondition / strengthening precondition | Polymorphic dispatch violates caller's verified assumptions | LSP verification checks on every `impl Trait` method (§9.1) |
| V16 | Bounded mode hitting unwind depth `k` silently | User mistakes bounded search for unbounded proof | Explicit `UNWIND_EXCEEDED` status; never reported as unbounded `PROVED` (§8.2) |
| V17 | `assume(false)` hiding unproved code in CI | Silent soundness backdoor | Taints function as `PROVED_WITH_ASSUMPTIONS`, flagged by `spl audit` and rejected by `--strict` (§10.2) |
| V18 | Reflection (`meta()`, `materialize[T]`) or `Object` downcasts | Dynamic type introspection cannot be statically solved | Treated soundly as opaque (unconstrained return within static type) unless guarded by runtime checks / contracts |

---

## 12. Phased Evolutionary Implementation Plan

Implementation proceeds in concentric, independently testable sprints (each passing `npm test` on both ESM JS and WasmGC):

1. **Sprint 1 — `readonly struct`, `ReadonlyArray[T]`, `..base` Copy-Update & Contract AST**:
   - Contextual contract parsing in `lexer.ts` / `parser.ts` / `ast.ts`.
   - Deep `Immutable(T)`, `ReadonlyArray[T]`, `Struct { ..base, ... }`, contract purity/type checking, and invariant encapsulation in `checker.ts`.
   - Runtime support (`readonly struct`, `ReadonlyArray[T]`, boundary `requires`/invariant/`assert` checks, `SplTrap::ContractViolation`) in `codegen.ts`, `runtime.ts`, `wasm_ir.ts`, `wasm_codegen.ts`, and `wasm_runtime.ts`.
2. **Sprint 2 — Pure Functional VC Engine & External SMT-LIB2 Driver (`spl verify`)**:
   - `src/smt_solver.ts` (`z3` / `cvc5` subprocess driver, timeout/rlimit, model parser, `--emit-smt`).
   - `src/verify_ir.ts` & `src/smt_emit.ts` for pure functions over `bigint`, `boolean`, `string` equality, tuples, `enum` ADTs, `readonly struct`, `ReadonlyArray[T]`, `if`, `match`, `assert`, `requires`, `ensures`, and trap-freedom (`/` & `%` by 0, `panic`).
   - Counterexample reconstruction + `spl verify` CLI integration.
3. **Sprint 3 — Bounded Symbolic Mode & Safe-Int / `QF_FP` Numerics**:
   - Bounded loop/recursion unrolling (`--mode bounded --bound k`), `UNWIND_EXCEEDED` reporting, and `--emit-test` counterexample test generation.
   - Sound Safe-Int Fast Path ($[-2^{53}+1, 2^{53}-1]$ VCs) + IEEE-754 `QF_FP` fallback (`NonFiniteNumber`, `DivisionByZero`, `-0` normalization).
4. **Sprint 4 — Explicit Heap, `modifies`, Loops, `decreases` & Quantifiers**:
   - Burstall-Bornat per-field heap maps (`H_f`, `H_arr_len`, `H_arr_data`, `alloc`), `old(...)`, `ref_eq`, `modifies` frame checking, and call-site frame axioms.
   - Deductive `while`/`loop`/`for` invariants, `decreases` termination checking (mandatory for recursive spec functions), and bounded `forall`/`exists` quantifiers (both SMT encoding and runtime lowering).
5. **Sprint 5 — Trait, Effect & `extern fn` Contracts + Stress Verification Suite**:
   - Trait behavioral subtyping (LSP) checks on `impl`s.
   - `extern fn` and `effect` `ensures` axioms + runtime wrapper enforcement (ESM JS & WasmGC).
   - Full stress-test suite verifying all 18 rows of the Soundness Matrix (§11) + `spl audit` assumption reporting.
