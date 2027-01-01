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

## 0b. Usage examples

[Basics and Primitives](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/01_basics_and_primitives.spl)

[Operators and logic](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/02_flat_operators_and_logic.spl)

[ADTs and rows](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/03_algebraic_subtyping_and_rows.spl)

[Traits and operator overloading](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/05_traits_and_operator_overloading.spl)

[Conversions and error handling](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/06_conversions_and_error_handling.spl)

[UFCS and Hofs](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/07_ufcs_pipes_and_hofs.spl)

[Effects, async and mocking](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/08_effects_async_and_mocking.spl)

[Runtime reflection](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/09_runtime_reflection.spl)

[JS Interop](https://github.com/dgawlik/semantic-prompt-language/blob/main/examples/10_js_ts_ffi_interop.spl)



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

## 4. Standard Library Quick Reference

- **ADTs**: `Option[T]` (`Some(v)`, `None`), `Result[T, E]` (`Ok(v)`, `Err(e)`), `Ordering` (`Less`, `Equal`, `Greater`)
- **Object (all values)**: `.meta() -> TypeInfo`, `.type_name() -> string`, `.to_string() -> string`, `.to[U]()`, `.try_to[U]()`, `.to_js() -> JsValue`
- **Numeric / Math**: `.is_zero()`, `.sign()`, `.abs()`, `.floor()`, `.ceil()`, `.round()`, `.sqrt()`, `.checked_add/sub/mul/div/rem/pow(b)`, `.checked_sqrt()`
- **String**: `.len()`, `.trim()`, `.to_upper()`, `.to_lower()`, `.split(sep)`, `.contains(s)`, `.starts_with(s)`, `.ends_with(s)`
- **Array / Range / Iterable / HOFs**: `Iterable[T]` (`fn iter(self) -> () -> Option[T]`), `range(end)` / `range(start, end)` / `range(start, end, step)` (`.start`, `.end`, `.step`, `.len()`), `for x in iter`, `arr[i]`, `.get(i)`, `.set(i, v)`, `.len()`, `.push(v)`, `.pop()`, `.iter()`, `.to_array()`, `.map(f)`, `.filter(f)`, `.reduce(init, f)`, `map(iter, f)`, `filter(iter, f)`, `reduce(iter, init, f)`
- **Collections & JSON**: `Map[K, V]()` (`.get`/`.set`/`.has`/`.len`/iterable `(K, V)`), `Set[T]()` (`.add`/`.has`/`.len`/iterable `T`), `json_parse(s)`, `json_stringify(v)`
- **Reflection & FFI**: `meta[T]()` (`.name`, `.module`, `.kind`, `.fields`, `.construct(args)`), `from_js[T](raw)`, `to_js(v)`, `JsRef(raw)`
- **Core Effects**: `fs.{read_file, write_file, exists}`, `net.{fetch, request, get, post, put, patch, delete, head, options, trace}`, `proc.{run}`, `env.{get}`, `clock.{now_ms}`, `rand.{next}`, `io.{println}`
- **Full Built-ins Reference**: See `BUILTINS.md` for complete signatures, traits, and runtime traps.


## 5. EBNF Grammar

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


## 6. Verification Gate (ALWAYS RUN AFTER EDITS)

```bash
spl check .        # Links deps, typechecks all modules, and runs all root unit tests
spl audit . --diff # Reviews inferred effects & compares against spl.lock
```
