---
name: spl-lang
description: Author, verify, and audit sound SPL v6 programs and packages. Covers the SPL v6 EBNF grammar, Algebraic Subtyping invariants, Formal Verification contracts (`readonly struct`, `ReadonlyArray`, `spl verify`), standard library, and live SPL & JS/TS dependency discovery via `spl context`, `spl check`, `spl verify`, and `spl audit`.
---

# Writing SPL v6 Code

Follow this workflow whenever authoring, editing, or debugging SPL v6 code in a project.

## 0 Installation (if spl not present)

Clone this github repository:

```bash
git clone https://github.com/dgawlik/semantic-prompt-language
```

Install locally:

```bash
cd semantic-prompt-language && npm link 
```

Use 

```bash
spl
```

for help.



## 1. Live Dependency & Context Discovery (ALWAYS DO FIRST)

Before writing code in any SPL package (directory containing `spl.toml`), gather exact definitions of all SPL and JS/TS dependencies:

```bash
spl context . --deps-only
```

- `spl context` inspects `spl.toml`, resolves folder / GitHub / `.zip` dependencies, lists every `pub` symbol from SPL dependencies, and auto-generates exact SPL FFI signatures from JS/TS `.d.ts`/`.ts`/`.js` dependencies.
- If a JS/TS dependency exposes optional parameters (`x?: T`) or `T | undefined`, SPL maps them to `Option[T]` (`None` marshals to JS `undefined`). `Promise<T>` maps to `async extern fn` (`ffi_async` effect, automatically awaited), returning `Result[T, Error]`. Stateful JS classes map to `JsRef[JsValue]`.
- For the full authoritative syntax grammar, consult `grammar/spl_v6.ebnf` (or run `spl context .`).

## 2. Syntax & Grammar Essentials (`grammar/spl_v6.ebnf`)

- **Declarations**: `module name;`, `import self::sub::{Sym};`, `import dep;`, `pub struct Name { field: T }`, `pub enum Name { Unit, Tuple(T), Named { f: T } }`, `trait Name { fn m(self) -> T; }`, `impl Trait for Type { ... }`, `[async] effect Name { fn op(a: T) -> R; }`, `[async] extern fn name(a: T) -> R = "jsName";`, `pub fn name(a: T) -[eff]-> R { ... }`, `test "desc" { ... }`.
- **Flat Binary Operators (CRITICAL)**:
  - **NEVER** mix two distinct binary operators without parentheses:
    - Bad: `1 + 2 * 3`, `a + b == c`, `x < 10 and y > 0`
    - Good: `1 + (2 * 3)`, `(a + b) == c`, `(x < 10) and (y > 0)`
  - Same associative operator chains left-to-right (`a + b + c`, `a and b and c`, `x |> f() |> g()`).
  - **NEVER** chain comparison operators (`a < b < c` is a compile error; write `(a < b) and (b < c)`).
- **Expression-Oriented Blocks**:
  - Final expression without `;` is the block's value.
  - Block ending with `;` evaluates to `null` (`Null`).
- **UFCS & Field Closures**:
  - `x.foo(a)` resolves inherent/interface/trait methods first, then free functions `foo(x, a)`.
  - Invoke a closure stored in a field with parentheses: `(obj.callback)(a)`.
- **

## 3. Typing Invariants & Soundness Rules

1. **Algebraic Subtyping Lattice**: `Object` is top (`T <: Object`); `Never` is bottom (`Never <: T`). Built-in interfaces: `Primitive`, `Numeric` (`number`, `bigint`), `Callable`, `Composite`.
2. **Primitives & Finite `number`**: `number`, `string`, `boolean`, `bigint`, `symbol`, `Null` are immutable. `number` forbids `NaN`/`Infinity` and normalizes `-0` to `0`; `/` and `%` by `0` trap (use `.checked_div(b) -> Option[number]`).
3. **Variance & Mutability**:
   - `Array[T]` is **strictly invariant** (`Array[number]` is NOT `Array[Object]`).
   - Mutable struct/record fields are write-invariant (`{ mut x: number, .. }`) and read-covariant (`{ readonly x: Object, .. }`).
   - Nominal structs satisfy structural row constraints without becoming interchangeable with other nominal structs.
   - **Value Restriction**: Mutable allocations (`let xs = []`) cannot generalize polymorphically; annotate (`let xs: Array[User] = []`) or constrain by concrete use.
4. **Binary Traits on Unions**: Un-narrowed unions (`number | string`) cannot use `+`, `==`, `<`; narrow with `match` first.
5. **Exhaustive `match`**: Every variant / union member must be covered. Guarded arms (`n: number if n > 0 => ...`) do **not** count toward exhaustiveness. Unreachable arms are compile errors.
6. **Safe Indexing & Conversions**:
   - `arr[i]` returns `Option[T]` (`Some(v)` / `None`), never `undefined`.
   - `arr[i] = v;` traps on OOB; `arr.set(i, v)` returns `Result[Null, BoundsError]`.
   - Infallible conversions: `.to[string]()`. Fallible conversions: `.try_to[number]()` / `.try_to[bigint]()` -> `Result[T, Error]`.
   - Propagate `Option`/`Result` with `?`.
7. **Inferred Effects, Auto-Async & Test Mocking**:
   - Do NOT write `async`/`await` on normal `fn` declarations—async is inferred automatically from `fs`, `net`, `proc`, `ffi_async`, or `async effect`.
   - All effects are denied by default inside `test "..." { ... }` blocks; mock every used effect with `with_effects { fs: { ... }, clock: { ... } } { ... }`.

## 4. Nominal Types, Records, Traits, ADTs, Pattern Matching & UFCS

### 4.1 Nominal Types (`struct`)

Nominal `struct`s carry distinct runtime and compile-time identities (`struct User { name: string }` is **not** interchangeable with `struct Admin { name: string }` or structural record `{ name: string }`):

```spl
pub struct Point {
  x: number,
  y: number,
}

// Generic & recursive nominal structs are valid (isorecursive)
pub struct Node[T] {
  value: T,
  next: Option[Node[T]],
}

// Inherent methods (cannot be added on sealed built-in types)
impl Point {
  pub fn dist_sq(self) -> number {
    (self.x * self.x) + (self.y * self.y)
  }
}

let p = Point { x: 3, y: 4 };
p.x = 5; // struct fields are mutable by default; shapes stay closed after construction
```

### 4.2 Structural Records & Row Polymorphism

Records `{ a: 1, b: "ok" }` are structurally typed and support open row constraints (`..`). Every nominal `struct` automatically satisfies any compatible row constraint without losing nominal isolation:

```spl
// Read-only row constraint (covariant): accepts Point, records, or any struct with `x: number`
fn get_x(r: { readonly x: number, .. }) -> number {
  r.x
}

// Mutable row constraint (write-invariant): prevents widening `{ mut x: number }` to `{ mut x: Object }`
fn reset_x(r: { mut x: number, .. }) {
  r.x = 0;
}

let rec = { x: 10, label: "origin" };
let a = get_x(rec);                 // 10
let b = get_x(Point { x: 7, y: 2 }); // 7 — nominal-to-row compatibility
```

- **Closed Shapes**: Once constructed, a record or struct cannot gain or delete fields dynamically.
- **Disambiguation**: `{ a: 1 }` parses as a record literal; `{ let a = 1; a }` parses as a block expression.

### 4.3 Traits & Implementations

Traits define polymorphic contracts with methods, optional supertraits (`Ord: Eq`), and associated types (`type Err;`). SPL uses uniform runtime dispatch (trait dictionaries/vtables) so traits work across subtyping and unions:

```spl
trait Summarizable {
  fn summary(self) -> string;
}

impl Summarizable for Point {
  fn summary(self) -> string {
    `(${self.x.to[string]()}, ${self.y.to[string]()})`
  }
}

// Operator & protocol traits (Add, Eq, Ord, Iterable[T], From, TryFrom, ...)
impl Eq for Point {
  fn eq(self, other: Point) -> boolean {
    (self.x == other.x) and (self.y == other.y) // `!=` is derived automatically
  }
}

struct Countdown { start: number }

impl Iterable[number] for Countdown {
  fn iter(self) -> () -> Option[number] {
    let cur = self.start;
    () => {
      if cur <= 0 { None } else { let v = cur; cur = cur - 1; Some(v) }
    }
  }
}
```

- **Coherence & Orphan Rules**: `impl Trait for Type` is allowed **only** in the module defining `Trait` or the module defining `Type`. Duplicate impls are compile errors.
- **Sealed Built-ins**: Built-in traits (`Add`, `Eq`, `Ord`, `Iterable`, etc.) cannot be overridden on built-in types (`number`, `string`, `Array`, `Range`, `Option`, `Result`, `Map`, `Set`, etc.).
- **Supertraits**: Implementing `Ord` requires `Eq`; `<`, `<=`, `>`, `>=` all derive from `Ord::cmp -> Ordering`.
- **Binary Traits on Unions**: Narrow unions (`number | string`) with `match` before applying `+`, `==`, `<`, etc.

### 4.4 Algebraic Data Types (ADTs) & Exhaustive Pattern Matching

`enum` defines nominally tagged discriminated unions supporting unit, tuple, and struct-payload variants (including recursive ADTs). Unlike structural unions `A | B`, variants with identical payload types remain distinct via tags (e.g., `Result[string, string]`):

```spl
pub enum Expr {
  Lit(number),
  Neg(Expr),
  Bin { op: string, left: Expr, right: Expr },
}

fn eval(e: Expr) -> number {
  match e {
    Expr::Lit(n) => n,
    Expr::Neg(inner) => -eval(inner),
    Expr::Bin { op: "+", left, right } => eval(left) + eval(right),
    Expr::Bin { op: "*", left, right } => eval(left) * eval(right),
    Expr::Bin { op: _, left: _, right: _ } => 0,
  }
}

// Structural union narrowing, literals, or-patterns, tuples, records, and guards
fn classify(v: number | string | Null) -> string {
  match v {
    null => "empty",
    0 | 1 => "bit",
    n: number if n > 0 => `pos:${n.to[string]()}`,
    n: number => `neg:${n.to[string]()}`,
    s: string => `str:${s}`,
  }
}
```

- **Exhaustiveness**: Every variant or union member must be covered; missing witnesses are compile errors.
- **Guards**: Guarded arms (`pat if cond => ...`) do **not** contribute to exhaustiveness—always include an unguarded fallback.
- **Unreachable Arms**: Shadowed arms are compile errors. Avoid writing two `Some(...)` arms on `Option`; match `Some(v) => match v { ... }, None => ...` instead.
- **Loops & `match`**: Do not put `break;` directly inside a `match` arm inside a loop (set a `let done = false;` flag instead so JS IIFE lowering stays valid).

### 4.5 UFCS (Uniform Function Call Syntax) & Pipes (`|>`)

`x.foo(a, b)` resolves deterministically in strict priority order:

1. **Inherent / Built-in Interface / Trait Method**: Look up `foo` on `x`'s static type, built-in interfaces (`Object`, `Numeric`, `Iterable`, etc.), or implemented traits in scope.
2. **Free Function in Scope (UFCS)**: Desugar `x.foo(a, b)` to `foo(x, a, b)`.

```spl
fn double(n: number) -> number { n * 2 }
fn add(a: number, b: number) -> number { a + b }

let a = 5.double().add(3);              // UFCS -> add(double(5), 3) == 13
let b = 5 |> double() |> add(3);        // Pipe -> add(double(5), 3) == 13
let s = range(1, 6)
  |> filter((n) => (n % 2) == 1)
  |> reduce(0, (acc, n) => acc + n);    // 9
```

- **Ambiguity**: If two traits in scope define `foo` on the same type, or two imports define free `foo`, the compiler emits an ambiguity error; disambiguate explicitly via `Trait::foo(x, a)` or `mod::foo(x, a)`.
- **Field Closures**: Fields never shadow methods or UFCS functions. Invoke a closure stored in a field with parentheses: `(obj.callback)(arg)`.

### 4.6 Formal Verification, `readonly struct` & `ReadonlyArray[T]` (`VERIFICATION_SPEC.md`)

SPL v6 supports zero-breaking contextual verification contracts, deeply immutable value types, and hybrid deductive/bounded SMT verification (`spl verify`):

```spl
pub readonly struct Receipt {
  amount: bigint,
  fee: bigint,
  invariant (self.amount > 0n) and (self.fee >= 0n),
}

pub struct Account {
  balance: bigint,
  invariant self.balance >= 0n, // `balance` becomes encapsulated (read-only outside `impl Account`)
}

impl Account {
  pub fn debit(self, amt: bigint) -> Null
    requires (amt > 0n) and (self.balance >= amt)
    modifies self
    ensures self.balance == (old(self.balance) - amt)
  {
    self.balance = self.balance - amt;
    null
  }
}

pub fn transfer(from: Account, to: Account, amt: bigint) -> Receipt
  requires (amt > 0n) and (from.balance >= amt) and (!ref_eq(from, to))
  modifies from, to
  ensures from.balance == (old(from.balance) - amt)
{
  from.debit(amt);
  let r = Receipt { amount: amt, fee: 0n };
  Receipt { ..r, fee: 2n } // copy-update syntax reusing `..`
}
```

- **Deep Immutability**: `readonly struct` forbids mutable fields (`Array[T]`, mutable `struct`); use covariant `ReadonlyArray[T]` (`.freeze()` creates an isolated frozen copy; `.to_array()` returns a mutable copy).
- **Encapsulated Invariants**: Fields referenced by a mutable `struct`'s `invariant` cannot be mutated outside `impl Self` or widened to `{ mut f: T, .. }`.
- **Contracts**: `requires`, `ensures` (uses `result` or explicit `ensures (r) => ...`), `modifies`, `decreases`, `invariant` (struct & loop), `old(expr)`, `assert(cond)`, `assume(cond)` (flagged by `spl audit` and `--strict`), and bounded `forall x in dom => pred` / `exists x in dom => pred`.
- **Purity & Termination**: Spec expressions must be pure and trap-free; recursive functions invoked inside contracts must declare a well-founded `decreases` measure.
- **Verification & Boundaries**: `spl verify` proves contracts deductively (default) or finds counterexamples in bounded mode (`--mode bounded --bound 8 --emit-test`). Runtime boundary checks automatically enforce `pub fn` `requires`, struct `invariant`s (`FromJs`, `construct()`), and `extern fn` / `effect` `ensures` on both JS and WasmGC.

## 5. Standard Library Quick Reference

- **ADTs**: `Option[T]` (`Some(v)`, `None`), `Result[T, E]` (`Ok(v)`, `Err(e)`), `Ordering` (`Less`, `Equal`, `Greater`)
- **Object (all values)**: `.meta() -> TypeInfo`, `.type_name() -> string`, `.to_string() -> string`, `.to[U]()`, `.try_to[U]()`, `.to_js() -> JsValue`
- **Numeric / Math**: `.is_zero()`, `.sign()`, `.abs()`, `.floor()`, `.ceil()`, `.round()`, `.sqrt()`, `.checked_add/sub/mul/div/rem/pow(b)`, `.checked_sqrt()`
- **String**: `.len()`, `.trim()`, `.to_upper()`, `.to_lower()`, `.split(sep)`, `.contains(s)`, `.starts_with(s)`, `.ends_with(s)`
- **Array / ReadonlyArray / Range / Iterable / HOFs**: `Iterable[T]` (`fn iter(self) -> () -> Option[T]`), `ReadonlyArray[T]` (covariant immutable, `arr.freeze()`, `.to_array()`), `range(end)` / `range(start, end)` / `range(start, end, step)` (`.start`, `.end`, `.step`, `.len()`), `for x in iter`, `arr[i]`, `.get(i)`, `.set(i, v)`, `.len()`, `.push(v)`, `.pop()`, `.iter()`, `.to_array()`, `.map(f)`, `.filter(f)`, `.reduce(init, f)`, `map(iter, f)`, `filter(iter, f)`, `reduce(iter, init, f)`
- **Verification Intrinsics**: `assert(cond)`, `assume(cond)`, `old(expr)` (inside `ensures`/loop `invariant`), `ref_eq(a, b)`, `forall x in dom => pred`, `exists x in dom => pred`
- **Collections & JSON**: `Map[K, V]()` (`.get`/`.set`/`.has`/`.len`/iterable `(K, V)`), `Set[T]()` (`.add`/`.has`/`.len`/iterable `T`), `json_parse(s)`, `json_stringify(v)`
- **Reflection & FFI**: `meta[T]()` (`.name`, `.module`, `.kind`, `.fields`, `.construct(args)`), `from_js[T](raw)`, `to_js(v)`, `JsRef(raw)`
- **Core Effects**: `fs.{read_file, write_file, exists}`, `net.{fetch, request, get, post, put, patch, delete, head, options, trace}`, `proc.{run}`, `env.{get}`, `clock.{now_ms}`, `rand.{next}`, `io.{println}`
- **Full Built-ins Reference**: See `BUILTINS.md` for complete signatures, traits, and runtime traps.


## 6. EBNF Grammar

(* ============================================================================
 * SPL v6 Formal Grammar (ISO/IEC 14977-style EBNF)
 *
 * Normative reference matching src/lexer.ts and src/parser.ts (SPEC.md v6).
 *
 * Notation:
 *   =       definition
 *   ,       concatenation
 *   |       alternation
 *   [ ... ] optional (0 or 1)
 *   { ... } repetition (0 or more)
 *   ( ... ) grouping
 *   "..."   terminal literal
 *   (* *)   comment / normative disambiguation note
 * ============================================================================ *)

(* ----------------------------------------------------------------------------
 * 1. Program & Top-Level Declarations
 * ---------------------------------------------------------------------------- *)

program         = [ module_decl ] , { import_decl } , { top_decl } , EOF ;

module_decl     = "module" , IDENT , ";" ;

import_decl     = "import" , IDENT , { "::" , IDENT } ,
                  [ "::" , "{" , ident_list , "}" ] ,
                  [ "as" , IDENT ] , ";" ;

ident_list      = IDENT , { "," , IDENT } , [ "," ] ;

top_decl        = [ "pub" ] , ( struct_decl
                              | enum_decl
                              | trait_decl
                              | effect_decl
                              | type_alias_decl
                              | extern_fn_decl
                              | fn_decl )
                | impl_decl
                | test_decl ;

(* ----------------------------------------------------------------------------
 * 2. Nominal Types, Traits, Impls, Effects, Externs, Functions & Tests
 * ---------------------------------------------------------------------------- *)

type_param_list = "[" , [ type_param , { "," , type_param } , [ "," ] ] , "]" ;
type_param      = IDENT , [ ":" , type_ref , { "+" , type_ref } ] ;

type_ref        = IDENT , [ type_arg_list ] ;
type_arg_list   = "[" , [ type_expr , { "," , type_expr } , [ "," ] ] , "]" ;

struct_decl     = [ "readonly" ] , "struct" , IDENT , [ type_param_list ] ,
                  "{" , [ struct_member , { "," , struct_member } , [ "," ] ] , "}" ;
struct_member   = IDENT , ":" , type_expr
                | "invariant" , expr ; (* contextual: lookahead != ':' *)
struct_fields   = "{" , [ struct_field , { "," , struct_field } , [ "," ] ] , "}" ;
struct_field    = IDENT , ":" , type_expr ;

enum_decl       = "enum" , IDENT , [ type_param_list ] , "{" ,
                  [ enum_variant , { "," , enum_variant } , [ "," ] ] , "}" ;

enum_variant    = IDENT , [ "(" , [ type_expr , { "," , type_expr } , [ "," ] ] , ")"
                          | struct_fields ] ;

trait_decl      = "trait" , IDENT , [ type_param_list ] ,
                  [ ":" , type_ref , { "+" , type_ref } ] ,
                  "{" , { assoc_type_decl | trait_method_sig } , "}" ;

assoc_type_decl = "type" , IDENT , ";" ;

trait_method_sig = "fn" , IDENT , [ type_param_list ] ,
                   typed_param_list_with_self , return_sig_required , ";" ;

impl_decl       = "impl" , [ type_param_list ] ,
                  [ type_ref , "for" ] , type_expr ,
                  "{" , { assoc_type_bind | [ "pub" ] , method_fn_decl } , "}" ;

assoc_type_bind = "type" , IDENT , "=" , type_expr , ";" ;

effect_decl     = [ "async" ] , "effect" , IDENT , "{" , { effect_method_sig } , "}" ;
effect_method_sig = "fn" , IDENT , [ type_param_list ] ,
                    typed_param_list , return_sig_required , ";" ;

type_alias_decl = "type" , IDENT , [ type_param_list ] , "=" , type_expr , ";" ;

extern_fn_decl  = [ "async" ] , "extern" , [ "async" ] , "fn" , IDENT ,
                  typed_param_list , "->" , type_expr , [ "=" , STRING ] , ";" ;

fn_decl         = "fn" , IDENT , [ type_param_list ] ,
                  param_list , [ return_sig ] , { fn_contract } , block_expr ;

method_fn_decl  = "fn" , IDENT , [ type_param_list ] ,
                  param_list_with_self , [ return_sig ] , { fn_contract } , block_expr ;

fn_contract     = "requires" , expr
                | "ensures" , [ "(" , IDENT , ")" , "=>" ] , expr
                | "modifies" , expr , { "," , expr }
                | "decreases" , expr , { "," , expr } ;

loop_contract   = "invariant" , expr
                | "decreases" , expr , { "," , expr } ;

test_decl       = "test" , STRING , block_expr ;

(* Parameters & Return Signatures *)

param_list                = "(" , [ param , { "," , param } , [ "," ] ] , ")" ;
param_list_with_self      = "(" , [ "self" , [ "," , param , { "," , param } , [ "," ] ]
                                  | param , { "," , param } , [ "," ] ] , ")" ;
typed_param_list          = "(" , [ typed_param , { "," , typed_param } , [ "," ] ] , ")" ;
typed_param_list_with_self = "(" , [ "self" , [ "," , typed_param , { "," , typed_param } , [ "," ] ]
                                   | typed_param , { "," , typed_param } , [ "," ] ] , ")" ;

param           = IDENT , [ ":" , type_expr ] ;
typed_param     = IDENT , ":" , type_expr ;

return_sig          = effect_arrow , type_expr | "->" , type_expr ;
return_sig_required = effect_arrow , type_expr | "->" , type_expr ;
effect_arrow        = "-" , "[" , [ IDENT , { "," , IDENT } , [ "," ] ] , "]" , "->" ;

(* ----------------------------------------------------------------------------
 * 3. Type Expressions (Algebraic Subtyping Lattice — SPEC §2)
 * ---------------------------------------------------------------------------- *)

type_expr       = union_type ;
union_type      = inter_type , { "|" , inter_type } ;
inter_type      = primary_type , { "&" , primary_type } ;

primary_type    = prim_type
                | "Array" , "[" , type_expr , "]"
                | "ReadonlyArray" , "[" , type_expr , "]"
                | named_type
                | record_type
                | fn_or_tuple_or_paren_type ;

prim_type       = "number" | "string" | "boolean" | "bigint" | "symbol"
                | "Null" | "null" | "Object" | "Never" | "JsValue" ;

named_type      = IDENT , [ type_arg_list ] , [ "." , IDENT ] ;
                (* Built-in interfaces: Primitive, Numeric, Callable, Composite,
                   Record, Tuple, Enum; generic containers: Option[T], Result[T, E],
                   Map[K, V], Set[T], JsRef[T]; associated types: Self.Err *)

record_type     = "{" , [ record_type_items ] , "}" ;
record_type_items = ".." , [ "," ]
                  | record_field_type , { "," , record_field_type } ,
                    [ "," , [ ".." , [ "," ] ] ] ;
record_field_type = [ "readonly" | "mut" ] , IDENT , ":" , type_expr ;

fn_or_tuple_or_paren_type
                = "(" , [ type_expr , { "," , type_expr } , [ "," ] ] , ")" ,
                  [ return_sig_required ] ;
                (* Single item without trailing comma and without return_sig is parenthesized;
                   with return_sig is a function type; otherwise a tuple type. *)

(* ----------------------------------------------------------------------------
 * 4. Blocks & Statements (Expression-Oriented — SPEC §4.2)
 * ---------------------------------------------------------------------------- *)

block_expr      = "{" , { stmt } , [ expr ] , "}" ;
                (* A block ending with an expression evaluates to that expression.
                   An empty block or one ending with a statement evaluates to null : Null. *)

stmt            = let_stmt
                | assign_stmt
                | expr_stmt ;

let_stmt        = "let" , IDENT , [ ":" , type_expr ] , "=" , expr , ";" ;

assign_stmt     = lvalue , "=" , expr , ";" ;
lvalue          = IDENT
                | postfix_expr , "." , IDENT
                | postfix_expr , "[" , expr , "]" ;

expr_stmt       = expr , ";"
                | block_like_expr ; (* Trailing ';' optional after block-like expressions *)

block_like_expr = block_expr | if_expr | match_expr | loop_expr
                | while_expr | for_expr | with_effects_expr ;

(* ----------------------------------------------------------------------------
 * 5. Expressions & Pony/Pyret Flat Binary Operators (SPEC §3.3)
 * ---------------------------------------------------------------------------- *)

expr            = return_expr
                | break_expr
                | continue_expr
                | loop_expr
                | while_expr
                | for_expr
                | with_effects_expr
                | quantifier_expr
                | lambda_expr
                | flat_binary_or_pipe_expr ;

return_expr     = "return" , [ expr ] ;
break_expr      = "break" ;
continue_expr   = "continue" ;
loop_expr       = "loop" , { loop_contract } , block_expr ;
while_expr      = "while" , expr , { loop_contract } , block_expr ;
for_expr        = "for" , IDENT , "in" , expr , { loop_contract } , block_expr ;
quantifier_expr = ( "forall" | "exists" ) , IDENT , "in" , expr , "=>" , expr ;

with_effects_expr = "with_effects" , "{" ,
                    [ effect_handler_entry , { "," , effect_handler_entry } , [ "," ] ] ,
                    "}" , block_expr ;
effect_handler_entry = IDENT , ":" , expr ;

lambda_expr     = param_list , [ "->" , type_expr ] , "=>" , expr ;

(* Flat Binary Operator & Pipe Rules (SPEC §3.3):
 *   1. Distinct binary operators CANNOT be mixed without explicit parentheses.
 *   2. Associative / arithmetic / bitwise / logical ops chain left-to-right
 *      ONLY with the SAME operator.
 *   3. Comparison operators (==, !=, <, <=, >, >=) are strictly non-associative
 *      (single occurrence per parenthesized group).
 *   4. Pipe '|>' chains left-to-right and cannot mix unparenthesized with binary ops. *)

flat_binary_or_pipe_expr
                = is_expr , { "|>" , is_expr }
                | is_expr , "+"   , is_expr , { "+"   , is_expr }
                | is_expr , "-"   , is_expr , { "-"   , is_expr }
                | is_expr , "*"   , is_expr , { "*"   , is_expr }
                | is_expr , "/"   , is_expr , { "/"   , is_expr }
                | is_expr , "%"   , is_expr , { "%"   , is_expr }
                | is_expr , "**"  , is_expr , { "**"  , is_expr }
                | is_expr , "&"   , is_expr , { "&"   , is_expr }
                | is_expr , "|"   , is_expr , { "|"   , is_expr }
                | is_expr , "^"   , is_expr , { "^"   , is_expr }
                | is_expr , "<<"  , is_expr , { "<<"  , is_expr }
                | is_expr , ">>"  , is_expr , { ">>"  , is_expr }
                | is_expr , ">>>" , is_expr , { ">>>" , is_expr }
                | is_expr , "and" , is_expr , { "and" , is_expr }
                | is_expr , "or"  , is_expr , { "or"  , is_expr }
                | is_expr , cmp_op , is_expr ;

cmp_op          = "==" | "!=" | "<" | "<=" | ">" | ">=" ;

is_expr         = unary_expr , [ "is" , type_expr ] ;

unary_expr      = ( "-" | "!" | "~" ) , unary_expr
                | postfix_expr ;

postfix_expr    = primary_expr , { postfix_op } ;

postfix_op      = "." , INT_DIGITS                                  (* tuple field access: t.0 *)
                | "." , MEMBER_IDENT , [ type_arg_list ] , arg_list (* method or UFCS call *)
                | "." , MEMBER_IDENT                                (* field access *)
                | type_arg_list , arg_list                          (* generic call: f[T](x) *)
                | "[" , expr , "]"                                  (* safe indexing -> Option[T] *)
                | arg_list                                          (* call *)
                | "?" ;                                             (* Option/Result propagation *)

arg_list        = "(" , [ expr , { "," , expr } , [ "," ] ] , ")" ;

primary_expr    = NUMBER
                | BIGINT
                | STRING
                | template_str
                | "true" | "false" | "null"
                | if_expr
                | match_expr
                | array_lit
                | tuple_or_paren_expr
                | record_lit
                | block_expr
                | struct_lit
                | path_expr
                | IDENT ;
                (* Disambiguation:
                   - '{' followed by (IDENT | STRING) ':' parses as record_lit; else block_expr.
                   - Uppercase IDENT (or Enum::Variant) followed by '{' with field_init_list
                     parses as struct_lit. *)

if_expr         = "if" , expr , block_expr ,
                  [ "else" , ( if_expr | block_expr ) ] ;

match_expr      = "match" , expr , "{" ,
                  [ match_arm , { [ "," ] , match_arm } , [ "," ] ] , "}" ;
match_arm       = pattern , [ "if" , expr ] , "=>" , expr ;

array_lit       = "[" , [ expr , { "," , expr } , [ "," ] ] , "]" ;

tuple_or_paren_expr
                = "(" , ")"
                | "(" , expr , "," , [ expr , { "," , expr } , [ "," ] ] , ")"
                | "(" , expr , ")" ;

record_lit      = "{" , [ record_entry , { "," , record_entry } , [ "," ] ] , "}" ;
record_entry    = ( IDENT | STRING ) , ":" , expr ;

struct_lit      = UPPER_IDENT , [ "::" , UPPER_IDENT | type_arg_list ] ,
                  "{" , [ field_init , { "," , field_init } , [ "," ] ] , "}" ;
field_init      = IDENT , [ ":" , expr ] ;

path_expr       = IDENT , "::" , IDENT , { "::" , IDENT } ;

template_str    = "`" , { TEMPLATE_TEXT | "${" , expr , "}" } , "`" ;

(* ----------------------------------------------------------------------------
 * 6. Pattern Matching Grammar (SPEC §4.4)
 * ---------------------------------------------------------------------------- *)

pattern         = single_pattern , { "|" , single_pattern } ;

single_pattern  = "_"
                | pat_literal
                | pat_tuple
                | pat_record
                | pat_variant
                | IDENT , [ ":" , type_expr ] ;

pat_literal     = [ "-" ] , ( NUMBER | BIGINT )
                | STRING
                | "true" | "false" | "null" ;

pat_tuple       = "(" , [ pattern , { "," , pattern } , [ "," ] ] , ")" ;

pat_record      = "{" , [ pat_field , { "," , pat_field } , [ "," ] ] , "}" ;
pat_field       = IDENT , [ ":" , pattern ] ;

pat_variant     = [ UPPER_IDENT , "::" ] , UPPER_IDENT ,
                  [ "(" , [ pattern , { "," , pattern } , [ "," ] ] , ")"
                  | "{" , [ pat_field , { "," , pat_field } , [ "," ] ] , "}" ] ;

(* ----------------------------------------------------------------------------
 * 7. Lexical Grammar
 * ---------------------------------------------------------------------------- *)

KEYWORD         = "module" | "import" | "as" | "pub" | "fn" | "struct" | "enum"
                | "trait" | "impl" | "for" | "in" | "effect" | "async" | "type"
                | "let" | "if" | "else" | "match" | "loop" | "while" | "return"
                | "break" | "continue" | "and" | "or" | "is" | "true" | "false"
                | "null" | "test" | "with_effects" | "extern" | "readonly"
                | "mut" | "where" ;

IDENT           = ( LETTER | "_" ) , { LETTER | DIGIT | "_" } ; (* excluding KEYWORD *)
MEMBER_IDENT    = IDENT | KEYWORD ;                             (* contextual keywords allowed after '.' *)
UPPER_IDENT     = UPPER_LETTER , { LETTER | DIGIT | "_" } ;

NUMBER          = "0" , ( "x" | "X" ) , HEX_DIGIT , { HEX_DIGIT | "_" }
                | DIGIT , { DIGIT | "_" } ,
                  [ "." , DIGIT , { DIGIT | "_" } ] ,
                  [ ( "e" | "E" ) , [ "+" | "-" ] , DIGIT , { DIGIT | "_" } ] ;
                (* Must evaluate to a finite IEEE-754 float64; -0 normalized to 0. *)

BIGINT          = ( "0" , ( "x" | "X" ) , HEX_DIGIT , { HEX_DIGIT | "_" }
                  | DIGIT , { DIGIT | "_" } ) , "n" ;

STRING          = '"' , { STR_CHAR | STR_ESCAPE } , '"' ;
STR_ESCAPE      = "\" , ( '"' | "\" | "n" | "r" | "t" | "0" ) ;

TEMPLATE_TEXT   = { TPL_CHAR | TPL_ESCAPE } ;
TPL_ESCAPE      = "\" , ( "`" | "\" | "$" | "n" | "r" | "t" ) ;

INT_DIGITS      = DIGIT , { DIGIT } ;
UPPER_LETTER    = "A".."Z" ;
LETTER          = "A".."Z" | "a".."z" ;
DIGIT           = "0".."9" ;
HEX_DIGIT       = DIGIT | "a".."f" | "A".."F" ;

LINE_COMMENT    = "//" , { ? any char except LF ? } ;
BLOCK_COMMENT   = "/*" , { ? any char ? } , "*/" ;
WHITESPACE      = " " | "\t" | "\r" | "\n" ;


## 7. Verification Gate (ALWAYS RUN AFTER EDITS)

```bash
spl check .        # Links deps, typechecks all modules, and runs all root unit tests
spl verify .       # Formally verifies contracts, heap framing, loops & trap-freedom (SMT)
spl audit . --diff # Reviews inferred effects & assumptions, comparing against spl.lock
```

## 8. Examples

[Link](../../examples/)

## 9. Coding Guidelines

1. Write modular code with good abstractions
2. Don't Repeat Yourself principle
3. Small reusable modules
4. Small reusable functions
5. Generic / polymorphic functions