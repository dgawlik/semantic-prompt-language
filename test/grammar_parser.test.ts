import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  INT64_MIN,
  RESERVED_IDENT_WORDS,
  SplCompileError,
  buildCatalogLarkGrammar,
  buildIdentExcludingRegex,
  buildSplV5LarkGrammar,
  checkSource,
  createEmptyCatalog,
  formatSplSource,
  lex,
  loadSplV5LarkGrammar,
  parse,
  runProgram,
  transpileToPython,
  transpileToTypeScript,
  validateSignatureCatalog,
} from "../src/index.js";

describe("§11.5.1 Grammar, Lexer & Parser Conformance", () => {
  it("loads normative llguidance-compatible Lark CFG file", () => {
    const g = loadSplV5LarkGrammar();
    assert.ok(g.includes("start: program"));
    assert.ok(g.includes("eff_decide"));
    assert.ok(g.includes("eff_ask"));
    // Guard against llguidance-unsupported regex/Lark constructs
    assert.ok(!g.includes("(?!") && !g.includes("(?="), "Lark CFG must not contain regex lookarounds");
    assert.ok(!g.includes("*?") && !g.includes("+?"), "Lark CFG must not contain lazy regex quantifiers");
    assert.ok(!/^\?/m.test(g), "Lark CFG must not use Python-Lark '?' rule prefixes");
    assert.ok(!/\s->\s[a-z_]+$/m.test(g), "Lark CFG must not use Python-Lark '-> alias' suffixes");
    assert.ok(g.includes("%ignore /[ \\t\\r\\n]+/"));
  });

  it("rejects UTF-8 BOM and normalizes CRLF line endings", () => {
    assert.throws(() => lex("\uFEFFfn main() -> int { return 1; }"), (err: unknown) => {
      assert.ok(err instanceof SplCompileError);
      assert.equal(err.diagnostics[0].code, "E_LEX_BOM");
      return true;
    });

    const ast = parse("fn main() -> int {\r\n  // line comment\r\n  /* block\r\n  comment */\r\n  return 42;\r\n}\r\n");
    assert.equal(ast.functions.length, 1);
    assert.equal(ast.functions[0].name, "main");
  });

  it("parses INT64_MIN, hex ints, floats, and unicode escapes", async () => {
    const src = `
      fn main() -> { min_i: int, hex_i: int, f: float, s: string } {
        return {
          min_i: -9223372036854775808,
          hex_i: 0xFF_00,
          f: 1_000.5e-1,
          s: "hi \\u{1F600}\\n"
        };
      }
    `;
    const trace = await runProgram({ source: src });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      f: 100.05,
      hex_i: 0xff00n,
      min_i: INT64_MIN,
      s: "hi 😀\n",
    });
  });

  it("rejects out-of-range positive int64 literal", () => {
    assert.throws(() => parse("fn main() -> int { return 9223372036854775808; }"), (err: unknown) => {
      assert.ok(err instanceof SplCompileError);
      assert.equal(err.diagnostics[0].code, "E_INT_OVERFLOW");
      return true;
    });
  });

  it("enforces exact operator precedence from §3.2", async () => {
    const src = `
      fn main() -> { a: int, b: bool, c: int, d: int } {
        let opt: int? = null;
        return {
          a: 1 + 2 * 3 - 4 / 2,
          b: true || false && false,
          c: (1 | 2 ^ 3 & 1) + (1 << 3),
          d: opt ?? 10 + 5
        };
      }
    `;
    const trace = await runProgram({ source: src });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      a: 5n,
      b: true,
      c: 11n, // (1 | (2 ^ (3 & 1))) + 8 = (1 | 3) + 8 = 3 + 8 = 11
      d: 15n,
    });
  });

  it("parses template strings with expressions and nested record braces", async () => {
    const src = `
      fn main() -> string {
        let n = 7;
        let ok = true;
        let f = 2.5;
        let r = \`n=\${n}, ok=\${ok}, f=\${f}, obj=\${json.stringify({ a: 1, b: "x" })}\`;
        return r;
      }
    `;
    const trace = await runProgram({ source: src });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, 'n=7, ok=true, f=2.5, obj={"a":1,"b":"x"}');
  });

  it("supports script-shorthand entry lowering and rejects duplicate/missing entry", async () => {
    const scriptSrc = `
      input x: int;
      let y = x * 2;
      return y + 1;
    `;
    const trace = await runProgram({ source: scriptSrc, inputs: { x: 20 } });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, 41n);

    assert.throws(
      () => checkSource("fn main() -> int { return 1; } let x = 2;", createEmptyCatalog()),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_DUPLICATE_ENTRY")
    );

    assert.throws(
      () => checkSource("type A = int;", createEmptyCatalog()),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_MISSING_ENTRY")
    );
  });

  it("formats compact single-line SPL into indented multi-line SPL with identical execution semantics", async () => {
    const oneLine =
      'type Pair = { a: int, b: int }; input p: Pair; fn add(x: int, y: int) -> int { return x + y; } fn main() -> int { let s = add(p.a, p.b); if (s > 10) { return s; } else { return 0; } }';
    const formatted = formatSplSource(oneLine);
    assert.ok(formatted.split("\n").length >= 10, `Expected multi-line output, got:\n${formatted}`);
    assert.ok(formatted.includes("  return x + y;\n"));
    const t1 = await runProgram({ source: oneLine, inputs: { p: { a: 7, b: 8 } } });
    const t2 = await runProgram({ source: formatted, inputs: { p: { a: 7, b: 8 } } });
    assert.equal(t1.result.status, "ok");
    assert.equal(t2.result.status, "ok");
    assert.equal(t1.result.value, 15n);
    assert.equal(t2.result.value, 15n);
  });

  it("keeps grammar/spl_v5.lark synced, excludes reserved words from IDENT without lookarounds, and allows bare $ in templates", async () => {
    const fileGrammar = loadSplV5LarkGrammar();
    assert.equal(fileGrammar, buildSplV5LarkGrammar());

    // Exact IDENT exclusion verification
    const identRx = new RegExp(`^(${buildIdentExcludingRegex(RESERVED_IDENT_WORDS)})$`);
    for (const kw of RESERVED_IDENT_WORDS) {
      assert.equal(identRx.test(kw), false, `IDENT regex must reject reserved word '${kw}'`);
    }
    for (const reservedRoot of ["str", "list", "map", "math", "json", "len", "log", "main"]) {
      assert.equal(identRx.test(reservedRoot), false, `IDENT regex must reject built-in/entry root '${reservedRoot}'`);
    }
    for (const valid of [
      "i",
      "in_x",
      "inp",
      "inputs",
      "mod",
      "mode",
      "models",
      "fs_root",
      "web_url",
      "for_each",
      "try_count",
      "type_name",
      "str_val",
      "list_items",
      "map_data",
      "math_score",
      "json_text",
      "length",
      "logger",
      "main_fn",
      "Review",
      "_tmp",
    ]) {
      assert.equal(identRx.test(valid), true, `IDENT regex must accept valid identifier '${valid}'`);
    }

    // Structural CFG hardening checks (simplified NEW-LARK-SPEC)
    const postfixBlock = /postfix_op:[\s\S]*?\n\n/.exec(fileGrammar)?.[0] ?? "";
    assert.ok(!postfixBlock.includes('"("'), "postfix_op must not allow arbitrary method calls");
    assert.ok(fileGrammar.includes("builtin_call:"));
    assert.ok(fileGrammar.includes("pipe_builtin_call:"));
    assert.ok(fileGrammar.includes('pipe_expr: bin_expr ("|>" pipe_target)*'));
    assert.ok(fileGrammar.includes('bin_expr: is_expr (BIN_OP is_expr)*'));
    assert.ok(fileGrammar.includes('is_expr: unary_expr'));
    assert.ok(fileGrammar.includes('"is" type_expr'));
    assert.ok(fileGrammar.includes('BIN_OP:') && fileGrammar.includes('"..="') && fileGrammar.includes('".."'));
    assert.ok(fileGrammar.includes('"loop" block'));
    assert.ok(fileGrammar.includes('fn_decl: "pub"? "async"? "fn" ident type_param_list? "(" param_list? ")" "->" type_expr block'));
    assert.ok(fileGrammar.includes('type_decl: "pub"? "type" type_ident type_param_list? "=" type_expr ";"'));
    assert.ok(fileGrammar.includes('type_param_list: "[" type_ident ("," type_ident)* "]"'));
    assert.ok(fileGrammar.includes('type_arg_list: "[" type_expr ("," type_expr)* "]"'));
    assert.ok(fileGrammar.includes("use_decl:"));
    assert.ok(fileGrammar.includes('unary_expr: ("await" | "try" "?" | UNARY_OP) unary_expr'));
    assert.ok(fileGrammar.includes('record_lit: "#{" record_entry_list? "}"'));
    assert.ok(fileGrammar.includes('record_entry: "..." expr | field_ident ":" expr | str_lit ":" expr | ident'));
    assert.ok(fileGrammar.includes('"List" "[" type_expr "]"'));
    assert.ok(fileGrammar.includes('"Map" "[" "Str" "," type_expr "]"'));
    assert.ok(fileGrammar.includes("typed_empty_ctor:"));
    assert.ok(fileGrammar.includes('main_fn_decl: "async"? "fn" "main" "(" ")" "->" type_expr block'));
    assert.ok(fileGrammar.includes('str_union_type: str_lit ("|" str_lit)+ "?"?'));
    assert.ok(fileGrammar.includes("strict_type_expr:"));
    assert.ok(fileGrammar.includes('input_decl: "input" ident ":" type_expr ("=" expr)? ";"'));
    assert.ok(fileGrammar.includes('state_decl: "state" ident ":" type_expr "=" expr ";"'));
    assert.ok(!fileGrammar.includes("loop_stmt:") && !fileGrammar.includes("loop_block:"), "duplicated loop_* rules should be collapsed");
    assert.ok(fileGrammar.includes("TYPE_IDENT:"), "TYPE_IDENT should separate PascalCase types from lowercase IDENT");
    // Guard against llguidance regex construction fuel exhaustion: heavy terminals referenced once via wrapper rules
    assert.equal((fileGrammar.match(/\bIDENT\b/g) ?? []).length, 2, "IDENT should appear once in rule and once in terminal def");
    assert.equal((fileGrammar.match(/\bTYPE_IDENT\b/g) ?? []).length, 2, "TYPE_IDENT should appear once in rule and once in terminal def");
    assert.equal((fileGrammar.match(/\bSTRING\b/g) ?? []).length, 2, "STRING should appear once in rule and once in terminal def");

    // Verify split casing IDENT (lowercase) vs TYPE_IDENT (PascalCase)
    const lowerIdentRx = new RegExp(`^(${buildIdentExcludingRegex(RESERVED_IDENT_WORDS, "lower")})$`);
    assert.equal(lowerIdentRx.test("my_var"), true);
    assert.equal(lowerIdentRx.test("_tmp"), true);
    assert.equal(lowerIdentRx.test("Review"), false);
    assert.equal(lowerIdentRx.test("return"), false);
    const upperTypeRx = new RegExp(`^(${buildIdentExcludingRegex(RESERVED_IDENT_WORDS, "upper")})$`);
    assert.equal(upperTypeRx.test("Review"), true);
    assert.equal(upperTypeRx.test("Str"), false);
    assert.equal(upperTypeRx.test("my_var"), false);

    // Compact zero-overlap template tokens (prevents BPE `$` + `{` trapping AND stays well within llguidance regex fuel)
    const textMatch = /TEMPLATE_TEXT: \/(.+)\//.exec(fileGrammar);
    const dollarMatch = /TEMPLATE_DOLLAR: \/(.+)\//.exec(fileGrammar);
    assert.ok(textMatch && dollarMatch);
    const textRx = new RegExp(`^(${textMatch[1]})$`);
    const dollarRx = new RegExp(`^(${dollarMatch[1]})$`);

    assert.equal(textRx.test("https://api.github.com/repos/"), true);
    assert.equal(textRx.test("hello {world}"), true);
    assert.equal(textRx.test("escaped \\$ and \\`"), true);
    assert.equal(textRx.test("Total: $100"), false, "TEMPLATE_TEXT must never consume unescaped '$'");
    assert.equal(textRx.test("hello ${x}"), false, "TEMPLATE_TEXT must reject unescaped '${'");
    assert.equal(dollarRx.test("$1"), true);
    assert.equal(dollarRx.test("$$5"), true);
    assert.equal(dollarRx.test("$H"), true);
    assert.equal(dollarRx.test("${"), false, "TEMPLATE_DOLLAR must reject '${'");
    assert.equal(fileGrammar.includes('template_part: TEMPLATE_TEXT | TEMPLATE_DOLLAR | "${" expr "}" | "$${" expr "}"'), true);

    // End-to-end compile & run with bare '$' in template and unambiguous `as` + bitwise `|`
    const src = `
      fn main() -> { msg: string, bits: int } {
        let item = "widget";
        let f = 1.9;
        return {
          msg: \`Price: $100 for \${item} ($$5 off)\`,
          bits: f as int | 2
        };
      }
    `;
    const trace = await runProgram({ source: src });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      bits: 3n,
      msg: "Price: $100 for widget ($$5 off)",
    });
  });

  it("generates catalog-specialized llguidance-compatible Lark CFG locking profiles, FS roots/ops, and tools", () => {
    const catalog = validateSignatureCatalog({
      models: {
        default: "gpt-5",
        fast: "gpt-4.1-mini",
        loose: { model: "gpt-4.1", strict_schema: false },
      },
      decisions: { router: "gpt-4.1-mini" },
      fs: { workspace: "read", output: "write" },
      web: { search: false, fetch: ["docs.rs"] },
      shell: {
        git_status: {
          cmd: ["git", "status"],
          cwd: "workspace",
        },
        git_show: {
          cmd: ["git", "show", "${rev}"],
          cwd: "workspace",
          args: { rev: "string" },
        },
      },
      tools: {
        parse_csv: { args: { raw: "string" }, returns: "int" },
      },
      mcp: {
        github: {
          list_issues: { args: { repo: "string", state: "string" }, returns: "json" },
        },
      },
    });

    const specialized = buildCatalogLarkGrammar(catalog);
    // Must stay 100% llguidance-compatible
    assert.ok(!specialized.includes("(?!") && !specialized.includes("(?="));
    assert.ok(!specialized.includes("*?") && !specialized.includes("+?"));
    assert.ok(!/^\?/m.test(specialized));
    assert.ok(!/\s->\s[a-z_]+$/m.test(specialized));

    // Exact model & decision profiles locked with NEW-LARK-SPEC bracket generics, separating strict vs non-strict model.ask
    assert.ok(specialized.includes('"model" "." "ask" "[" strict_type_expr "]" "(" ("\\"default\\"" | "\\"fast\\"")'));
    assert.ok(specialized.includes('"model" "." "ask" "[" type_expr "]" "(" ("\\"loose\\"")'));
    assert.ok(specialized.includes('"\\"router\\""'));
    // web.search disabled -> omitted; web.fetch enabled -> included
    assert.ok(!specialized.includes("eff_web_search"));
    assert.ok(specialized.includes("eff_web_fetch"));
    // FS read-only workspace (including walk!) vs write-only output separated with exact arities
    assert.ok(specialized.includes('"fs" "." ("exists" | "list" | "read" | "stat" | "walk") "(" "\\"workspace\\"" "," expr ")"'));
    assert.ok(specialized.includes('"fs" "." ("append" | "write") "(" "\\"output\\"" "," expr "," expr ")"'));
    // Shell, tool, and MCP names AND parameter keys locked from params_schema.properties (using #{...})
    assert.ok(specialized.includes('"shell" "." "run" "(" "\\"git_show\\"" "," shell_args_0_git_show ")"'));
    assert.ok(specialized.includes('shell_args_0_git_show_entry: "rev" ":" expr | "rev"'));
    assert.ok(specialized.includes('"shell" "." "run" "(" "\\"git_status\\"" "," shell_args_1_git_status ")"'));
    assert.ok(specialized.includes('shell_args_1_git_status: "#{" "}" | ident'));
    assert.ok(specialized.includes('"tool" "." "parse_csv" "(" tool_args_0_parse_csv ")"'));
    assert.ok(specialized.includes('tool_args_0_parse_csv_entry: "raw" ":" expr | "raw"'));
    assert.ok(specialized.includes('"mcp" "." "github" "." "list_issues" "(" mcp_args_0_github_list_issues ")"'));
    // "repo" allows record shorthand, whereas reserved keyword "state" requires explicit "state": expr
    assert.ok(specialized.includes('mcp_args_0_github_list_issues_entry: "repo" ":" expr | "repo" | "state" ":" expr'));

    // Empty catalog produces clean grammar with no empty effect_expr rule and enforces named modules
    const emptyCfg = buildCatalogLarkGrammar(createEmptyCatalog());
    assert.ok(!emptyCfg.includes("effect_expr:"));
    assert.ok(emptyCfg.includes('unary_expr: ("await" | "try" "?" | UNARY_OP) unary_expr'));
    assert.ok(emptyCfg.includes("program: module_decl module_header_decl* fn_decl+"));
    assert.ok(emptyCfg.includes('module_decl: "module" ident ";"'));
    assert.ok(!emptyCfg.includes("main_fn_decl:"));
  });

  it("parses and checks named modules with multiple functions and rejects top-level statements", async () => {
    const modSrc = `
      module text_math;

      type Summary = { label: string, total: int };

      fn add_pair(a: int, b: int) -> int {
        return a + b;
      }

      fn summarize(label: string, items: list<int>) -> Summary {
        let mut total = 0;
        for (x in items) {
          total = add_pair(total, x);
        }
        return { label, total };
      }
    `;

    const checked = checkSource(modSrc, createEmptyCatalog());
    assert.equal(checked.checked.moduleName, "text_math");
    assert.deepStrictEqual(
      checked.checked.functions.map((f) => f.name),
      ["add_pair", "summarize"]
    );

    const t1 = await runProgram({ source: modSrc, entryFn: "add_pair", entryArgs: [19, 23] });
    assert.equal(t1.result.status, "ok");
    assert.equal(t1.module, "text_math");
    assert.equal(t1.entry_fn, "add_pair");
    assert.deepStrictEqual(t1.entry_args, { a: 19n, b: 23n });
    assert.equal(t1.result.value, 42n);

    const t2 = await runProgram({
      source: modSrc,
      entryFn: "summarize",
      entryArgs: { label: "scores", items: [10, 20, 12] },
    });
    assert.equal(t2.result.status, "ok");
    assert.deepStrictEqual(t2.result.value, { label: "scores", total: 42n });

    // Named module cannot contain top-level statements or zero functions
    assert.throws(
      () => checkSource("module bad; let x = 1;", createEmptyCatalog()),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_MODULE_TOP_STMTS")
    );
    assert.throws(
      () => checkSource("module empty; type T = int;", createEmptyCatalog()),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_MISSING_ENTRY")
    );
  });

  it("parses record field shorthand and typed empty collection constructors", async () => {
    const src = `
      type Item = { path: string, score: int };
      fn main() -> { items: list<Item>, counts: map<string, int>, flags: map<string, bool> } {
        let mut items = list<Item>();
        let mut counts = map<int>();
        let mut flags = map<string, bool>();
        let path = "src/a.ts";
        let score = 42;
        items = list.push(items, { path, score });
        counts = map.set(counts, path, score);
        flags = map.set(flags, "ok", true);
        return { items, counts, flags };
      }
    `;
    const trace = await runProgram({ source: src });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      counts: { "src/a.ts": 42n },
      flags: { ok: true },
      items: [{ path: "src/a.ts", score: 42n }],
    });

    // Keywords cannot be used as record shorthand
    assert.throws(
      () => parse("fn main() -> { return: int } { return { return }; }"),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_PARSE_RECORD_KEY")
    );
  });

  it("executes NEW-LARK-SPEC modules with pipes, lambdas, ranges, loop{}, async/await, and orthogonal stdlib", async () => {
    const src = `
      module analytics;

      type Order = { id: Str, total: Float, status: Str };

      fn top_paid_ids(raw_json: Str, min_total: Float) -> List[Str] {
        let orders: List[Order] = json.parse(raw_json) as List[Order];
        return orders
          |> seq.filter((o) => o.status == "paid" and o.total >= min_total)
          |> seq.sort_by((o) => -o.total)
          |> seq.slice(0, 2)
          |> seq.map((o) => o.id);
      }

      fn range_and_loop(n: Int) -> { sum_sq: Int, count: Int, tags: List[Str], clamped: Int } {
        let sum_sq = 1..=n
          |> seq.map((x) => math.pow(x, 2))
          |> seq.reduce(0, (acc, x) => acc + x);

        let mut i = 0;
        let mut count = 0;
        loop {
          if i >= n {
            break;
          }
          i = i + 1;
          if i == 2 {
            continue;
          }
          count = count + 1;
        }

        let mut m = Map[Str, Int]();
        m = m |> rec.set("b", 2) |> rec.set("a", 1);
        let tags = m |> rec.keys();
        let clamped = math.clamp(sum_sq, 0, 20);
        return #{ sum_sq, count, tags, clamped };
      }

      async fn helper_double(x: Int) -> Int {
        await sys.sleep_ms(0);
        return x * 2;
      }

      async fn run_async_pipeline(n: Int) -> List[Int] {
        let mut out = List[Int]();
        for i in 0..n {
          let v = await helper_double(i);
          out = seq.concat(out, [v]);
        }
        return out |> seq.unique();
      }
    `;

    const ordersJson = JSON.stringify([
      { id: "o1", total: 25.0, status: "paid" },
      { id: "o2", total: 120.5, status: "pending" },
      { id: "o3", total: 99.0, status: "paid" },
      { id: "o4", total: 55.5, status: "paid" },
    ]);

    const t1 = await runProgram({
      source: src,
      entryFn: "top_paid_ids",
      entryArgs: { raw_json: ordersJson, min_total: 30.0 },
    });
    assert.equal(t1.result.status, "ok");
    assert.deepStrictEqual(t1.result.value, ["o3", "o4"]);

    const t2 = await runProgram({
      source: src,
      entryFn: "range_and_loop",
      entryArgs: [4],
    });
    assert.equal(t2.result.status, "ok");
    assert.deepStrictEqual(t2.result.value, {
      clamped: 20n,
      count: 3n,
      sum_sq: 30n, // 1 + 4 + 9 + 16
      tags: ["a", "b"],
    });

    const t3 = await runProgram({
      source: src,
      entryFn: "run_async_pipeline",
      entryArgs: [4],
    });
    assert.equal(t3.result.status, "ok");
    assert.deepStrictEqual(t3.result.value, [0n, 2n, 4n, 6n]);

    // Static async coloring checks
    assert.throws(
      () =>
        checkSource(
          `module bad1;
           async fn f() -> Int { return 1; }
           fn sync_caller() -> Int { return await f(); }`,
          createEmptyCatalog()
        ),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_AWAIT_OUTSIDE_ASYNC")
    );
    assert.throws(
      () =>
        checkSource(
          `module bad2;
           async fn f() -> Int { return 1; }
           fn sync_caller() -> Int { return f(); }`,
          createEmptyCatalog()
        ),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_ASYNC_CALL_IN_SYNC")
    );
    assert.throws(
      () =>
        checkSource(
          `module bad3;
           async fn f() -> Int { return 1; }
           async fn async_caller() -> Int { return f(); }`,
          createEmptyCatalog()
        ),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_MISSING_AWAIT")
    );
  });

  it("supports object spread (#{ ...base, k: v }) in grammar, checker, interpreter, and TS/Python transpilers", async () => {
    const lark = buildCatalogLarkGrammar(createEmptyCatalog());
    assert.ok(lark.includes('record_entry: "..." expr | field_ident ":" expr | str_lit ":" expr | ident'));

    const src = `
      module spread_demo;

      pub type User = { name: Str, role: Str, tags: List[Str], note?: Str };
      pub type SingleLoc = { locationType: "Airport" | "City", locationCode: Str };
      pub type ListLoc = { locationType: "AirportList" | "CityList", locationCodes: List[Str] };
      pub type Location = SingleLoc | ListLoc;

      pub fn run_spread() -> {
        updated: User,
        orig_role: Str,
        orig_tags_len: Int,
        loc_code: Str,
        hdr_auth: Str?,
        hdr_ct: Str?,
        merged_val: Int
      } {
        let base: User = #{ name: "Ada", role: "viewer", tags: ["core"] };
        let mut updated: User = #{ ...base, role: "admin", note: "promoted" };
        updated.tags = seq.concat(updated.tags, ["ops"]);

        let loc_a: SingleLoc = #{ locationType: "Airport", locationCode: "KRK" };
        let loc_b: Location = #{ ...loc_a, locationCode: "WAW" };
        let mut loc_code = "";
        switch loc_b.locationType {
          case "Airport", "City": { loc_code = loc_b.locationCode; }
          case "AirportList", "CityList": { loc_code = str.join(loc_b.locationCodes, ","); }
        }

        let base_hdrs: Map[Str, Str] = #{ "Content-Type": "application/json" };
        let full_hdrs = #{ ...base_hdrs, "Authorization": "Bearer xyz" };

        let a = #{ x: 1, y: 2 };
        let b = #{ y: 99, z: 3 };
        let merged = #{ ...a, ...b };

        return #{
          updated,
          orig_role: base.role,
          orig_tags_len: seq.len(base.tags),
          loc_code,
          hdr_auth: rec.get(full_hdrs, "Authorization"),
          hdr_ct: rec.get(full_hdrs, "Content-Type"),
          merged_val: merged.x + merged.y + merged.z
        };
      }
    `;

    const checked = checkSource(src, createEmptyCatalog());
    const trace = await runProgram({ source: src, entryFn: "run_spread" });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      hdr_auth: "Bearer xyz",
      hdr_ct: "application/json",
      loc_code: "WAW",
      merged_val: 103n,
      orig_role: "viewer",
      orig_tags_len: 1n,
      updated: { name: "Ada", note: "promoted", role: "admin", tags: ["core", "ops"] },
    });

    // Verify 1:1 transpilation to TypeScript (`...base`) and Python (`**base`)
    const tsCode = transpileToTypeScript(checked.ast);
    assert.ok(tsCode.includes("...base"), "TS output should emit object spread");
    assert.ok(tsCode.includes("...base_hdrs"), "TS output should emit map spread");
    const pyCode = transpileToPython(checked.ast);
    assert.ok(pyCode.includes("**base"), "Python output should emit dict unpacking spread");
    assert.ok(pyCode.includes("**base_hdrs"), "Python output should emit map dict unpacking");

    // Negative checks: non-record spread, nullable spread, duplicate explicit key
    assert.throws(
      () => checkSource(`module bad_sp1; pub fn f() -> { x: Int } { return #{ ...42, x: 1 }; }`, createEmptyCatalog()),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_TYPE_MISMATCH")
    );
    assert.throws(
      () =>
        checkSource(
          `module bad_sp2; pub fn f(u: { x: Int }?) -> { x: Int } { return #{ ...u, x: 1 }; }`,
          createEmptyCatalog()
        ),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_TYPE_MISMATCH")
    );
    assert.throws(
      () =>
        checkSource(
          `module bad_sp3; pub fn f(u: { x: Int }) -> { x: Int } { return #{ ...u, x: 1, x: 2 }; }`,
          createEmptyCatalog()
        ),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_DUPLICATE_FIELD")
    );
  });
});
