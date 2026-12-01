The ideal core language for Lark CFG constrained decoding and dual TypeScript/Python transpilation is a **brace-delimited, expression-oriented, JSON-typed functional-imperative hybrid** with a pipe operator (`|>`).

To make constrained decoding fast and reliable, the grammar must be **LL(1)-friendly** with zero lexer hacks. To make transpilation trivial, the semantics must sit strictly inside the **intersection of TypeScript and Python**.

---

### 1. Grammar Rules for Lark CFG Constrained Decoding

Constrained decoding engines (like `llguidance`, Outlines, or vLLM's Lark backend) struggle with indentation sensitivity, context-sensitive tokens, and deep lookahead. Design the syntax around seven rules:

* **Braces, never indentation:** `INDENT`/`DEDENT` requires a stateful custom lexer, which breaks or slows down pure CFG token masking. Use `{ ... }` for blocks.
* **Brackets for generics (`List[Str]`), never angle brackets:** Eliminates the classic `<` (less-than) vs. `<` (generic type) parsing ambiguity.
* **Explicit keywords and terminators:** Require `let`, `fn`, `async fn`, `type`, `loop`, `return`, `break`, `continue`, and `;` (or newline-free statement termination). Explicit tokens drastically shrink the valid token mask at each generation step, reducing LLM hallucination.
* **Separate object literals from blocks:** Prefix records/maps with `%` or `#{` (e.g., `#{ a: 1 }`), or require `let`/`return` inside blocks so `{` is never ambiguous.
* **`loop { ... }` and integer ranges (`..`, `..=`):** Using `loop { ... }` (with `break`/`continue` gated to `loop_block`) and `for i in 0..n { ... }` eliminates C-style `for (i = 0; ...)` syntax and parenthesized `while` headers. Keep `FLOAT` requiring digits after `.` (`/[0-9]+\.[0-9]+/`) so `0..10` and `1..=5` lex cleanly with zero ambiguity.
* **Explicit `async fn` + prefix `await`:** Marking async functions with `async fn` and consuming them with prefix `await` keeps the grammar LL(1) and avoids postfix `.await` parsing/scoping quirks.
* **Pipe operator (`|>`):** LLMs generate left-to-right data pipelines much more accurately than deeply nested function calls, and `a |> f(b)` lowers trivially to `f(a, b)` in both TS and Python.

```lark
start: top_item*

top_item: "async"? "fn" IDENT "(" params? ")" "->" type block  -> fn_def
        | "type" IDENT "=" "{" field_def* "}"                  -> type_def
        | stmt

block: "{" stmt* "}"
loop_block: "{" loop_stmt* "}"

stmt: "let" "mut"? IDENT (":" type)? "=" expr ";"              -> let_stmt
    | "if" expr block ("else" block)?                          -> if_stmt
    | "loop" loop_block                                        -> loop_stmt
    | "for" IDENT "in" expr loop_block                         -> for_stmt
    | "return" expr? ";"                                       -> ret_stmt
    | expr ";"                                                 -> expr_stmt

loop_stmt: "let" "mut"? IDENT (":" type)? "=" expr ";"         -> let_stmt
         | "if" expr loop_block ("else" loop_block)?           -> if_stmt
         | "loop" loop_block                                   -> loop_stmt
         | "for" IDENT "in" expr loop_block                    -> for_stmt
         | "return" expr? ";"                                  -> ret_stmt
         | "break" ";"                                         -> break_stmt
         | "continue" ";"                                      -> continue_stmt
         | expr ";"                                            -> expr_stmt

expr: pipe_expr
pipe_expr: or_expr ("|>" IDENT ("." IDENT)? "(" args? ")")*
// Precedence: pipe -> or -> and -> eq -> cmp -> range (.. / ..=) -> add -> mul -> unary ("await" | "!" | "-") -> postfix -> atom
range_expr: add_expr ((".." | "..=") add_expr)?
unary_expr: ("await" | "!" | "-") unary_expr | postfix_expr
```

---

### 2. Semantic Intersection (1:1 TS & Python Mapping)

Avoid features that exist in only one target (no `undefined`, no `this`, no classes/inheritance, no implicit type coercion, no mutable default arguments).

| Core Construct | Core Syntax | TypeScript Target | Python Target |
| --- | --- | --- | --- |
| **Primitives** | `Int`, `Float`, `Str`, `Bool`, `Null` | `number`, `string`, `boolean`, `null` | `int`, `float`, `str`, `bool`, `None` |
| **Collections** | `List[T]`, `Map[Str, T]` | `T[]`, `Record<string, T>` | `list[T]`, `dict[str, T]` |
| **Ranges** | `a..b` (exclusive), `a..=b` (inclusive) | `_range(a, b)` / `_rangeInc(a, b)` (or `for (let i = a; i < b; i++)`) | `range(a, b)` / `range(a, b + 1)` |
| **Loops** | `loop { ... break; continue; }` | `while (true) { ... break; continue; }` | `while True: ... break / continue` |
| **Structs** | `type User = { id: Int, name: Str }` | `interface User { id: number; name: string }` | `@dataclass class User: id: int; name: str` |
| **Optional** | `T?` with `??` coalescing | `T | null` with `??` | `T | None` with helper `_coalesce(a, b)` |
| **Lambdas** | `(x) => x + 1` | `(x) => x + 1` | `lambda x: x + 1` |
| **Errors** | `Result[T, Str]` or `try { } catch e { }` | `try { } catch (e) { }` | `try: ... except Exception as e: ...` |
| **Async Functions & IO** | `async fn f(...) -> T { ... await x ... }` | `async function f(...): Promise<T> { ... await x ... }` | `async def f(...) -> T: ... await x ...` |

* **No classes:** Model data with plain structs (`type`) and behavior with top-level functions. This avoids `this` binding bugs in JS and MRO/metaclass complexity in Python.
* **Strict equality only:** `==` compiles to `===` in TS and `==` in Python (with static type checks preventing cross-type comparisons).
* **Immutable by default:** `let` is `const` in TS; `let mut` is `let` in TS. Python emits standard bindings, with the compiler enforcing mutability rules before codegen.
* **Integer ranges (`Int` bounds only):** `a..b` yields `[a, b)` and `a..=b` yields `[a, b]` (empty when out of order). In `for i in a..b`, transpilers emit direct native loops; as an expression (`0..10 |> seq.map(...)`), it produces a `List[Int]` / iterable via a 3-line shim in TS and `range()` in Python.
* **`loop { ... }` over `while`:** Unconditional `loop { ... }` with explicit `if cond { break; }` eliminates `while` condition-vs-block `{` parsing ambiguities and maps 1:1 to `while (true)` / `while True`.
* **Explicit async coloring:** `await` is statically valid only inside `async fn` bodies, and calling an `async fn` requires `await` (or passing it to a structured concurrency helper), preventing unawaited `Promise` / `Coroutine` bugs in both targets.

---

### 3. Orthogonal Minimal Standard Library

Instead of 100+ overlapping methods across types, provide ~30 pure, pipe-friendly builtins organized into 6 namespaces. Every collection function takes the collection as its **first argument** so it composes seamlessly with `|>`.

| Namespace | Orthogonal Builtins | Day-to-Day Coverage |
| --- | --- | --- |
| **`seq`** (Lists) | `map`, `filter`, `reduce`, `flat_map`, `sort_by`, `group_by`, `slice`, `len`, `concat`, `find`, `unique` | Covers 95% of data pipelines, aggregations, and transformations without needing specialized helpers like `sum`, `any`, `all`, or `pluck`. |
| **`rec`** (Maps/Structs) | `get`, `set`, `del`, `keys`, `values`, `entries`, `merge`, `has` | Uniform immutable dictionary/record manipulation (compiles to spread `{...obj}` in TS and `{**d}` in Python). |
| **`str`** (Strings) | `split`, `join`, `trim`, `lower`, `upper`, `replace`, `match`, `fmt`, `slice`, `len` | Covers formatting, cleaning, and regex extraction (`match` returns a `List[Str]`). |
| **`json`** (Data) | `parse`, `stringify` | Handles serialization boundaries cleanly (`JSON.parse`/`stringify` and `json.loads`/`dumps`). |
| **`math`** (Numbers) | `abs`, `min`, `max`, `floor`, `ceil`, `round`, `pow`, `clamp` | Covers numeric bounds, rounding, and basic arithmetic. |
| **`sys`** (Time & IO) | `now_ms`, `iso_date`, `sleep_ms`, `http_req`, `env`, `log` | Single unified async `http_req(method, url, headers, body)` and `sleep_ms(ms)` replace separate HTTP/timer APIs (both called via `await`). |

---

### 4. Example in Practice

```text
type Order = { id: Str, total: Float, status: Str }

fn top_paid_ids(raw_json: Str, min_total: Float) -> List[Str] {
    let orders: List[Order] = json.parse(raw_json);
    return orders
        |> seq.filter((o) => o.status == "paid" and o.total >= min_total)
        |> seq.sort_by((o) => -o.total)
        |> seq.slice(0, 5)
        |> seq.map((o) => o.id);
}

async fn fetch_pages(base_url: Str, max_pages: Int, max_retries: Int) -> List[Str] {
    let mut pages: List[Str] = [];
    for page in 1..=max_pages {
        let mut attempt = 0;
        loop {
            let res = await sys.http_req("GET", str.fmt("{base_url}?page={page}"), #{}, null);
            if res.status == 200 {
                pages = seq.concat(pages, [res.body]);
                break;
            }
            attempt = attempt + 1;
            if attempt >= max_retries {
                break;
            }
            await sys.sleep_ms(200 * attempt);
        }
    }
    return pages;
}
```

This single snippet is unambiguous for a Lark parser, requires minimal tokens for an LLM to generate, and lowers directly into idiomatic TypeScript (`.filter().sort().slice().map()`) or Python (comprehensions / `sorted()`) with a tiny ~50-line runtime shim in each target language.