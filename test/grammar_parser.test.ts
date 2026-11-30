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

    // Structural CFG hardening checks
    const postfixBlock = /postfix_op:[\s\S]*?\n\n/.exec(fileGrammar)?.[0] ?? "";
    assert.ok(!postfixBlock.includes('"("'), "postfix_op must not allow arbitrary method calls");
    assert.ok(fileGrammar.includes("builtin_call:"));
    assert.ok(fileGrammar.includes('list" "." "sort_by" "(" expr "," STRING "," ("\\"asc\\"" | "\\"desc\\"") ")"'));
    assert.ok(fileGrammar.includes("typed_empty_ctor:"));
    assert.ok(fileGrammar.includes('main_fn_decl: "fn" "main" "(" ")" "->" type_expr block'));
    assert.ok(fileGrammar.includes("str_union_type: STRING (\"|\" STRING)+ \"?\"?"));
    assert.ok(fileGrammar.includes("strict_type_expr:"));
    assert.ok(fileGrammar.includes('input_decl: "input" IDENT ":" type_expr ("=" pure_expr)? ";"'));
    assert.ok(fileGrammar.includes('state_decl: "state" IDENT ":" type_expr "=" pure_expr ";"'));
    const stmtBlock = /^stmt:[\s\S]*?\n\n/m.exec(fileGrammar)?.[0] ?? "";
    assert.ok(!stmtBlock.includes("break_stmt") && !stmtBlock.includes("continue_stmt"), "stmt must not allow break/continue outside loops");
    assert.ok(fileGrammar.includes("loop_stmt:") && fileGrammar.includes("break_stmt") && fileGrammar.includes("continue_stmt"));

    // Bare '$' inside TEMPLATE_TEXT regex (no lookarounds)
    const tmplMatch = /TEMPLATE_TEXT: \/(.+)\//.exec(fileGrammar);
    assert.ok(tmplMatch);
    const tmplRx = new RegExp(`^(${tmplMatch[1]})$`);
    assert.equal(tmplRx.test("Total: $100"), true);
    assert.equal(tmplRx.test("Cost: $$50.00 and $HOME"), true);
    assert.equal(tmplRx.test("hello ${x}"), false, "TEMPLATE_TEXT must stop before '${'");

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

    // Exact model & decision profiles locked, separating strict vs non-strict model.ask
    assert.ok(specialized.includes('"model" "." "ask" "<" strict_type_expr ">" "(" ("\\"default\\"" | "\\"fast\\"")'));
    assert.ok(specialized.includes('"model" "." "ask" "<" type_expr ">" "(" ("\\"loose\\"")'));
    assert.ok(specialized.includes('"\\"router\\""'));
    // web.search disabled -> omitted; web.fetch enabled -> included
    assert.ok(!specialized.includes("eff_web_search"));
    assert.ok(specialized.includes("eff_web_fetch"));
    // FS read-only workspace (including walk!) vs write-only output separated with exact arities
    assert.ok(specialized.includes('"fs" "." ("exists" | "list" | "read" | "stat" | "walk") "(" "\\"workspace\\"" "," expr ")"'));
    assert.ok(specialized.includes('"fs" "." ("append" | "write") "(" "\\"output\\"" "," expr "," expr ")"'));
    // Shell, tool, and MCP names AND parameter keys locked from params_schema.properties
    assert.ok(specialized.includes('"shell" "." "run" "(" "\\"git_show\\"" "," shell_args_0_git_show ")"'));
    assert.ok(specialized.includes('shell_args_0_git_show_entry: "rev" ":" expr | "rev"'));
    assert.ok(specialized.includes('"shell" "." "run" "(" "\\"git_status\\"" "," shell_args_1_git_status ")"'));
    assert.ok(specialized.includes('shell_args_1_git_status: "{" "}" | IDENT'));
    assert.ok(specialized.includes('"tool" "." "parse_csv" "(" tool_args_0_parse_csv ")"'));
    assert.ok(specialized.includes('tool_args_0_parse_csv_entry: "raw" ":" expr | "raw"'));
    assert.ok(specialized.includes('"mcp" "." "github" "." "list_issues" "(" mcp_args_0_github_list_issues ")"'));
    // "repo" allows record shorthand, whereas reserved keyword "state" requires explicit "state": expr
    assert.ok(specialized.includes('mcp_args_0_github_list_issues_entry: "repo" ":" expr | "repo" | "state" ":" expr'));

    // Empty catalog produces clean grammar with no empty effect_expr rule
    const emptyCfg = buildCatalogLarkGrammar(createEmptyCatalog());
    assert.ok(!emptyCfg.includes("effect_expr:"));
    assert.ok(emptyCfg.includes("try_expr:"));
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
});
