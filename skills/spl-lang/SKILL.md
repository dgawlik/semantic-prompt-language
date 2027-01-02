---
name: spl-lang
description: Author, verify, and audit sound SPL v6 programs and packages. Covers the SPL v6 EBNF grammar, Algebraic Subtyping invariants, standard library, and live SPL & JS/TS dependency discovery via `spl context`, `spl check`, and `spl audit`.
---

# Writing SPL v6 Code

Follow this workflow whenever authoring, editing, or debugging SPL v6 code in a project.

## 0a. Installation

Clone github repository:

```
git clone https://github.com/dgawlik/semantic-prompt-language
```

Install locally:

```
cd semantic-prompt-language && npm link 
```

Use 

```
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

## 5. Standard Library Quick Reference

- **ADTs**: `Option[T]` (`Some(v)`, `None`), `Result[T, E]` (`Ok(v)`, `Err(e)`), `Ordering` (`Less`, `Equal`, `Greater`)
- **Object (all values)**: `.meta() -> TypeInfo`, `.type_name() -> string`, `.to_string() -> string`, `.to[U]()`, `.try_to[U]()`, `.to_js() -> JsValue`
- **Numeric / Math**: `.is_zero()`, `.sign()`, `.abs()`, `.floor()`, `.ceil()`, `.round()`, `.sqrt()`, `.checked_add/sub/mul/div/rem/pow(b)`, `.checked_sqrt()`
- **String**: `.len()`, `.trim()`, `.to_upper()`, `.to_lower()`, `.split(sep)`, `.contains(s)`, `.starts_with(s)`, `.ends_with(s)`
- **Array / Range / Iterable / HOFs**: `Iterable[T]` (`fn iter(self) -> () -> Option[T]`), `range(end)` / `range(start, end)` / `range(start, end, step)` (`.start`, `.end`, `.step`, `.len()`), `for x in iter`, `arr[i]`, `.get(i)`, `.set(i, v)`, `.len()`, `.push(v)`, `.pop()`, `.iter()`, `.to_array()`, `.map(f)`, `.filter(f)`, `.reduce(init, f)`, `map(iter, f)`, `filter(iter, f)`, `reduce(iter, init, f)`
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

struct_decl     = "struct" , IDENT , [ type_param_list ] , struct_fields ;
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
                  param_list , [ return_sig ] , block_expr ;

method_fn_decl  = "fn" , IDENT , [ type_param_list ] ,
                  param_list_with_self , [ return_sig ] , block_expr ;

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
                | lambda_expr
                | flat_binary_or_pipe_expr ;

return_expr     = "return" , [ expr ] ;
break_expr      = "break" ;
continue_expr   = "continue" ;
loop_expr       = "loop" , block_expr ;
while_expr      = "while" , expr , block_expr ;
for_expr        = "for" , IDENT , "in" , expr , block_expr ;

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
spl audit . --diff # Reviews inferred effects & compares against spl.lock
```

---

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

### 4.4 `Array[T]`

- `.len() -> number`
- `.push(v: T) -> Null`
- `.pop() -> Option[T]`
- `.get(i: number) -> Option[T]` (same as `arr[i]`)
- `.set(i: number, v: T) -> Result[Null, BoundsError]` (`arr[i] = v;` traps on OOB)
- Plus all `Iterable[T]` methods (`.iter()`, `.to_array()`, `.map()`, `.filter()`, `.reduce()`).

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
| `Panic` | Explicit `panic(msg)`, failing `assert`/`assert_eq`, or `range(..., 0)` with zero step |
| `InternalInvariant` | Unreachable match fallback or invalid internal runtime dispatch |


## Examples

```spl
pub fn sum_to(n: number) -> number {
  let total = 0;
  for i in range(1, n+1) {
    total = total + i;
  }
  total
}

pub fn factorial_bigint(n: bigint) -> bigint {
  let acc = 1n;
  let cur = n;
  loop {
    if cur <= 1n {
      break;
    }
    acc = acc * cur;
    cur = cur - 1n;
  }
  acc
}

pub fn block_expression_demo(flag: boolean) -> string | Null {
  let result = if flag {
    12
  } else {
    13
  };
  `v${result.to_string()}`
}

pub fn safe_math_demo(a: number, b: number) -> number {
  // Finite number arithmetic traps on / 0 or overflow; checked_* returns Option[number].
  a.checked_div(b).unwrap_or(0)
}

pub struct User {
  name: string,
  score: number,
}

pub struct Bot {
  name: string,
  score: number,
  model: string,
}

trait Printable {
  fn print(self) -> string;
}

trait WithModel {
  fn getModel(self) -> string;
}

trait PrintableWithModel: Printable + WithModel {
   fn printWithModel(self) -> string;
}

fn format(e: {name: string, score: number, ..}) -> string {
  `${e.name} [${e.score}]`
}

impl Printable for User {
  fn print(self) -> string { format(self) }
}

impl Printable for Bot {
  fn print(self) -> string { format(self) }
}

impl WithModel for Bot {
  fn getModel(self) -> string {
    self.model
  }
}

impl PrintableWithModel for Bot {
  fn printWithModel(self) -> string {
    format(self) + "and the model is " + self.model
  }
}

 let u1 = User { name: "Agda", score: 20 };
  let b1 = Bot { name: "Terra", score: 30, model: "gpt-6" };

  assert_eq(u1.print(), "Agda [20]");
  assert_eq(b1.print(), "Terra [30]");

// Nominal sum type with unit, tuple, and struct variants
pub enum Shape {
  Point,
  Circle(number),
  Rect { width: number, height: number },
}

// Isorecursive ADT (expression tree)
pub enum Expr {
  Lit(number),
  Neg(Expr),
  Add(Expr, Expr),
  Mul(Expr, Expr),
}

pub fn area(s: Shape) -> number {
  match s {
    Shape::Point => 0,
    Shape::Circle(r) => 3.14159 * (r * r),
    Shape::Rect { width, height } => width * height,
  }
}

pub fn eval_expr(e: Expr) -> number {
  match e {
    Expr::Lit(n) => n,
    Expr::Neg(inner) => -eval_expr(inner),
    Expr::Add(l, r) => eval_expr(l) + eval_expr(r),
    Expr::Mul(l, r) => eval_expr(l) * eval_expr(r),
  }
}

// Exhaustive match over structural union `number | string | Null`
pub fn format_union(val: number | string | Null) -> string {
  match val {
    n: number if n > 100 => "large:" + n.to[string](),
    n: number => "num:" + n.to[string](),
    s: string => "str:" + s,
    null => "empty",
  }
}

// Or-patterns, tuple destructuring, and nominal distinction of Result[string, string]
pub fn classify_digit(n: number) -> string {
  match n {
    0 => "zero",
    1 | 3 | 5 | 7 | 9 => "odd-digit",
    2 | 4 | 6 | 8 => "even-digit",
    _ => "other",
  }
}

pub fn swap_pair(pair: (number, string)) -> (string, number) {
  match pair {
    (n, s) => (s, n),
  }
}

pub fn distinguish_same_payload(ok_flag: boolean) -> string {
  let res: Result[string, string] = if ok_flag { Ok("payload") } else { Err("payload") };
  match res {
    Ok(v) => "OK:" + v,
    Err(e) => "ERR:" + e,
  }
}

pub fn main() -> number {
  let tree = Expr::Mul(Expr::Add(Expr::Lit(2), Expr::Lit(5)), Expr::Lit(6));
  eval_expr(tree)
}

test "ADTs, recursive evaluation, tuples, and exhaustive matching" {
  assert_eq(area(Shape::Point), 0);
  assert_eq(area(Shape::Rect { width: 4, height: 5 }), 20);
  assert_eq(main(), 42);
  assert_eq(eval_expr(Expr::Neg(Expr::Lit(9))), -9);
  assert_eq(format_union(150), "large:150");
  assert_eq(format_union(7), "num:7");
  assert_eq(format_union("hi"), "str:hi");
  assert_eq(format_union(null), "empty");
  assert_eq(classify_digit(3), "odd-digit");
  assert_eq(classify_digit(8), "even-digit");
  assert_eq(classify_digit(42), "other");
  let swapped = swap_pair((10, "ten"));
  assert_eq(swapped.0, "ten");
  assert_eq(swapped.1, 10);
  assert_eq(distinguish_same_payload(true), "OK:payload");
  assert_eq(distinguish_same_payload(false), "ERR:payload");
}


fn add_n(x: number, n: number) -> number {
  x + n
}

fn triple(x: number) -> number {
  x * 3
}

// Generic higher-order function (effect-polymorphic!)
pub fn transform[A, B](items: Array[A], f: (A) -> B) -> Array[B] {
  map(items, f)
}
```