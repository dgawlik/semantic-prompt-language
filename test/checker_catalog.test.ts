import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SignatureCatalog,
  SplCompileError,
  TomlParseError,
  buildCatalogLarkGrammar,
  checkSource,
  computeCatalogSha256,
  createEmptyCatalog,
  parseCatalogText,
  parseCatalogToml,
  parseToml,
  parseWorkflowCatalogToml,
  runProgram,
  validateSignatureCatalog,
} from "../src/index.js";

function makeCatalog(): SignatureCatalog {
  const cat = createEmptyCatalog();
  cat.models.strict_mod = {
    provider: "openai",
    model: "gpt-4.1",
    max_output_tokens: 512,
    temperature: 0,
    strict_schema: true,
  };
  cat.decisions.cls = {
    adapter: "openai_logprobs",
    model: "gpt-4.1-mini",
    top_logprobs: 20,
    temperature: 0,
  };
  cat.fs_roots.ro = {
    permissions: ["read", "list"],
    max_file_bytes: 1024,
  };
  return cat;
}

function expectCompileError(src: string, code: string, catalog = makeCatalog()): void {
  assert.throws(
    () => checkSource(src, catalog),
    (err: unknown) => {
      assert.ok(err instanceof SplCompileError, `Expected SplCompileError, got ${String(err)}`);
      assert.ok(
        err.diagnostics.some((d) => d.code === code),
        `Expected diagnostic '${code}', got: ${err.diagnostics.map((d) => `${d.code}:${d.message}`).join("; ")}`
      );
      return true;
    }
  );
}

describe("§11.5.2 Static Type Checker & Catalog Verification", () => {
  it("forbids implicit int/float coercion and allows explicit casts", async () => {
    expectCompileError("fn main() -> float { return 1 + 2.0; }", "E_TYPE_MISMATCH");
    expectCompileError("fn main() -> float { return 1.0 % 2.0; }", "E_TYPE_MISMATCH");
    expectCompileError("fn main() -> int { return 1.0 & 2.0; }", "E_TYPE_MISMATCH");

    const trace = await runProgram({
      source: "fn main() -> float { return (1 as float) + 2.5; }",
      catalog: makeCatalog(),
    });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, 3.5);
  });

  it("enforces nullability checks and flow-sensitive narrowing", async () => {
    expectCompileError(
      `type Box = { v: int };
       input b: Box?;
       fn main() -> int { return b.v; }`,
      "E_NULLABLE_ACCESS"
    );

    // Mutable binding safely narrows until mutated, and invalidates after mutation
    const mutOk = await runProgram({
      source: `type Box = { v: int };
       fn main() -> int {
         let mut b: Box? = { v: 1 };
         if (b != null) { return b.v; }
         return 0;
       }`,
      catalog: makeCatalog(),
    });
    assert.equal(mutOk.result.status, "ok");
    assert.equal(mutOk.result.value, 1n);

    expectCompileError(
      `type Box = { v: int };
       fn main() -> int {
         let mut b: Box? = { v: 1 };
         if (b != null) {
           b = null;
           return b.v;
         }
         return 0;
       }`,
      "E_NULLABLE_ACCESS"
    );

    // Immutable narrowing via `if (b != null)` AND early return `if (b == null) { return ...; }`
    const src = `
      type Box = { v: int };
      input a: Box?;
      input b: Box?;
      fn main() -> int {
        let mut sum = 0;
        if (a != null) {
          sum = sum + a.v;
        }
        let viaOpt = a?.v ?? 100;
        if (b == null) {
          return sum + viaOpt;
        }
        return sum + viaOpt + b.v;
      }
    `;
    const t1 = await runProgram({ source: src, catalog: makeCatalog(), inputs: { a: null, b: { v: 7 } } });
    assert.equal(t1.result.status, "ok");
    assert.equal(t1.result.value, 107n);

    const t2 = await runProgram({ source: src, catalog: makeCatalog(), inputs: { a: { v: 5 }, b: null } });
    assert.equal(t2.result.status, "ok");
    assert.equal(t2.result.value, 10n);
  });

  it("rejects recursive type aliases and general union types", () => {
    expectCompileError("type Node = { next: Node? }; fn main() -> int { return 0; }", "E_RECURSIVE_TYPE");
    expectCompileError("type Bad = int | string; fn main() -> int { return 0; }", "E_INVALID_UNION");
    expectCompileError('type Single = "only"; fn main() -> int { return 0; }', "E_INVALID_UNION");
  });

  it("enforces switch exhaustiveness and rejects duplicate cases", () => {
    expectCompileError(
      `type Status = "open" | "closed" | "pending";
       input s: Status;
       fn main() -> int {
         switch (s) {
           case "open": { return 1; }
           case "closed": { return 2; }
         }
       }`,
      "E_NON_EXHAUSTIVE_SWITCH"
    );

    expectCompileError(
      `input x: int;
       fn main() -> int {
         switch (x) {
           case 1: { return 1; }
           case 1: { return 2; }
           default: { return 0; }
         }
       }`,
      "E_DUPLICATE_CASE"
    );
  });

  it("enforces immutability, missing returns, jump contexts, and template types", () => {
    expectCompileError("fn main() -> int { let x = 1; x = 2; return x; }", "E_IMMUTABLE_BINDING");
    expectCompileError("input x: int; fn main() -> int { x = 2; return x; }", "E_IMMUTABLE_BINDING");
    expectCompileError("input b: bool; fn main() -> int { if (b) { return 1; } }", "E_MISSING_RETURN");
    expectCompileError("fn main() -> void { break; }", "E_INVALID_JUMP");
    expectCompileError("fn main() -> string { let x: int? = null; return `${x}`; }", "E_TEMPLATE_TYPE");
  });

  it("rejects non-strict JSON Schemas, unknown capabilities, denied fs perms, and impure state inits", () => {
    expectCompileError(
      'fn main() -> map<string, int> { return model.ask<map<string, int>>("strict_mod", "hi"); }',
      "E_SCHEMA_NOT_STRICT"
    );
    expectCompileError(
      'fn main() -> json { return model.ask<json>("strict_mod", "hi"); }',
      "E_SCHEMA_NOT_STRICT"
    );
    expectCompileError(
      'fn main() -> string { return model.ask<string>("no_such_profile", "hi"); }',
      "E_UNKNOWN_CAPABILITY"
    );
    expectCompileError(
      'fn main() -> null { return fs.write("ro", "a.txt", "hi"); }',
      "E_CAPABILITY_DENIED"
    );
    expectCompileError(
      'state bad: string = model.ask<string>("strict_mod", "hi"); fn main() -> string { return bad; }',
      "E_IMPURE_INIT"
    );
  });

  it("normalizes human-friendly shorthand catalog.json into canonical SignatureCatalog", () => {
    const shortCat = validateSignatureCatalog({
      models: { default: "gpt-4.1" },
      decisions: { cls: "gpt-4.1-mini" },
      fs: { ws: "read", out: "readwrite" },
      web: { search: true, fetch: ["example.com", "*.docs.org"] },
      shell: {
        git_status: {
          cmd: ["git", "status", "--porcelain", "--", "${path}"],
          cwd: "ws",
          args: { "path?": "string" },
        },
      },
      tools: {
        score: {
          args: { amount: "int" },
          returns: { ok: "bool", score: "float" },
        },
      },
      mcp: {
        crm: {
          get_tier: {
            args: { id: "string" },
            returns: { tier: '"free" | "pro"' },
          },
        },
      },
    });

    const src = `
      fn main() -> string {
        let d = model.decide("cls", "ok?", ["yes", "no"]);
        let r = tool.score({ amount: 100 });
        let m = mcp.crm.get_tier({ id: "u1" });
        let g = shell.run("git_status", {});
        let f = fs.read("ws", "a.txt");
        fs.write("out", "b.txt", f);
        let w = web.fetch("https://example.com");
        return d + m.tier + w.body + (r.ok && g.exit_code == 0 ? "" : "");
      }
    `.replace('(r.ok && g.exit_code == 0 ? "" : "")', '""');

    const checked = checkSource(src, shortCat);
    assert.ok(checked.capabilities.includes("model:default") === false);
    assert.ok(checked.capabilities.includes("decision:cls"));
    assert.ok(checked.capabilities.includes("tool:score"));
    assert.ok(checked.capabilities.includes("mcp:crm.get_tier"));
    assert.ok(checked.capabilities.includes("shell:git_status"));
    assert.ok(checked.capabilities.includes("fs:ws:read"));
    assert.ok(checked.capabilities.includes("fs:out:write"));
    assert.ok(checked.capabilities.includes("web:fetch"));
  });

  it("type-checks the log(...) built-in and rejects invalid usages", () => {
    const valid = checkSource(
      `
      fn main() -> int {
        log("starting");
        log("count =", 42, true, null, { ok: true }, [1, 2]);
        return 1;
      }
      `,
      createEmptyCatalog()
    );
    assert.deepStrictEqual(valid.capabilities, []);

    expectCompileError("fn main() -> void { log(); }", "E_ARITY");
    expectCompileError('fn helper() -> void {} fn main() -> void { log(helper()); }', "E_TYPE_MISMATCH");
    expectCompileError('fn main() -> void { let x = log("hi"); }', "E_INVALID_TYPE");
    expectCompileError('state s: int = log("bad"); fn main() -> int { return s; }', "E_IMPURE_INIT");
  });

  it("rejects discarded pure expression statements with E_UNUSED_RESULT while allowing side-effecting calls", () => {
    expectCompileError(
      `fn main() -> list<int> {
        let mut xs = list<int>();
        list.push(xs, 1);
        return xs;
      }`,
      "E_UNUSED_RESULT"
    );
    expectCompileError(
      `fn main() -> string {
        let s = " hi ";
        str.trim(s);
        return s;
      }`,
      "E_UNUSED_RESULT"
    );
    expectCompileError("fn main() -> int { 1 + 2; return 3; }", "E_UNUSED_RESULT");

    // Side-effecting calls, try? effects, log(...), and user fn calls remain allowed
    const cat = validateSignatureCatalog({ fs: { out: "write" } });
    const checked = checkSource(
      `
      fn sideEffect() -> int {
        log("side");
        return 1;
      }
      fn main() -> int {
        log("start");
        sideEffect();
        fs.write("out", "a.txt", "hello");
        try? fs.write("out", "b.txt", "world");
        return 0;
      }
      `,
      cat
    );
    assert.ok(checked.capabilities.includes("fs:out:write"));
  });

  it("type-checks list.sort_by, overloaded math.abs/min/max, and fs.walk permissions", () => {
    // Valid list.sort_by with nested dotted path + overloaded math
    const valid = checkSource(
      `
      type Review = { score: int, tags: list<string> };
      type Entry = { path: string, review: Review };
      fn main() -> { sorted: list<Entry>, ai: int, af: float, mi: int, mf: float } {
        let items = list<Entry>();
        let sorted = list.sort_by(items, "review.score", "desc");
        return {
          sorted,
          ai: math.abs(-5),
          af: math.abs(-2.5),
          mi: math.min(1, math.max(2, 3)),
          mf: math.max(1.5, math.min(2.5, 0.5))
        };
      }
      `,
      createEmptyCatalog()
    );
    assert.ok(valid.ast.functions.length === 1);

    // Invalid list.sort_by: unknown field, non-sortable field, invalid order, dynamic field expr
    expectCompileError(
      `type Entry = { path: string };
       fn main() -> list<Entry> { return list.sort_by(list<Entry>(), "missing", "asc"); }`,
      "E_UNKNOWN_FIELD"
    );
    expectCompileError(
      `type Entry = { tags: list<string> };
       fn main() -> list<Entry> { return list.sort_by(list<Entry>(), "tags", "asc"); }`,
      "E_TYPE_MISMATCH"
    );
    expectCompileError(
      `type Entry = { path: string };
       fn main() -> list<Entry> { return list.sort_by(list<Entry>(), "path", "up"); }`,
      "E_TYPE_MISMATCH"
    );
    expectCompileError(
      `type Entry = { path: string };
       fn main() -> list<Entry> { let k = "path"; return list.sort_by(list<Entry>(), k, "asc"); }`,
      "E_LITERAL_REQUIRED"
    );

    // Invalid math overloads: mixed int/float or wrong type
    expectCompileError("fn main() -> float { return math.min(1, 2.0); }", "E_TYPE_MISMATCH");
    expectCompileError('fn main() -> int { return math.abs("no"); }', "E_TYPE_MISMATCH");

    // fs.walk allowed on read root (has list+stat) and explicit walk root, denied on write-only or list-only root
    const readCat = validateSignatureCatalog({ fs: { ws: "read", out: ["write"], walker: ["walk"] } });
    const walked = checkSource('fn main() -> list<string> { return fs.walk("ws", "."); }', readCat);
    assert.ok(walked.capabilities.includes("fs:ws:walk"));
    const explicitWalk = checkSource('fn main() -> list<string> { return fs.walk("walker", "."); }', readCat);
    assert.ok(explicitWalk.capabilities.includes("fs:walker:walk"));
    expectCompileError('fn main() -> list<string> { return fs.walk("out", "."); }', "E_CAPABILITY_DENIED", readCat);
    // makeCatalog() has ro with ["read", "list"] (no stat/walk) -> denied
    expectCompileError('fn main() -> list<string> { return fs.walk("ro", "."); }', "E_CAPABILITY_DENIED");
  });

  it("parses TOML catalogs identically to JSON/object catalogs and rejects malformed TOML", () => {
    const toml = `
      # Full SPL v5 TOML catalog test
      spec_version = "5"

      [models]
      default = "gpt-5"

      [models.fast]
      model = "gpt-4.1-mini"
      max_output_tokens = 4_096
      temperature = 0.0
      reasoning_effort = "low"
      strict_schema = false
      timeout_ms = 25_000

      [decisions]
      cls = "gpt-4.1-mini"

      [fs]
      ws = "read"
      out = "readwrite"

      [fs.limited]
      permissions = ["write", "exists"]
      max_file_bytes = 2_097_152

      [web]
      search = 8
      fetch = ["example.com", "*.docs.org"]

      [shell]
      pwd = "pwd"

      [shell.git_status]
      cmd = "git status --porcelain -- \${path}"
      cwd = "ws"
      args = { "path?" = "string" }
      env_allowlist = ["PATH"]

      [tools.score]
      description = """
Risk scorer"""
      args = { amount = "int" }
      returns = { ok = "bool", score = "float" }
      timeout_ms = 5_000

      [mcp.crm.get_tier]
      args = { id = "string" }
      returns = { tier = '"free" | "pro"' }
    `;

    const fromToml = parseCatalogToml(toml);
    const fromObj = validateSignatureCatalog({
      spec_version: "5",
      models: {
        default: "gpt-5",
        fast: {
          model: "gpt-4.1-mini",
          max_output_tokens: 4096,
          temperature: 0,
          reasoning_effort: "low",
          strict_schema: false,
          timeout_ms: 25000,
        },
      },
      decisions: { cls: "gpt-4.1-mini" },
      fs: {
        ws: "read",
        out: "readwrite",
        limited: { permissions: ["write", "exists"], max_file_bytes: 2097152 },
      },
      web: { search: 8, fetch: ["example.com", "*.docs.org"] },
      shell: {
        pwd: "pwd",
        git_status: {
          cmd: "git status --porcelain -- ${path}",
          cwd: "ws",
          args: { "path?": "string" },
          env_allowlist: ["PATH"],
        },
      },
      tools: {
        score: {
          description: "Risk scorer",
          args: { amount: "int" },
          returns: { ok: "bool", score: "float" },
          timeout_ms: 5000,
        },
      },
      mcp: {
        crm: {
          get_tier: {
            args: { id: "string" },
            returns: { tier: '"free" | "pro"' },
          },
        },
      },
    });

    assert.deepStrictEqual(fromToml, fromObj);
    assert.equal(computeCatalogSha256(fromToml), computeCatalogSha256(fromObj));

    // parseCatalogText auto-detects TOML vs JSON
    assert.equal(computeCatalogSha256(parseCatalogText(toml, "catalog.toml")), computeCatalogSha256(fromToml));
    assert.equal(
      computeCatalogSha256(parseCatalogText(JSON.stringify(fromObj), "catalog.json")),
      computeCatalogSha256(fromObj)
    );

    // TOML parser edge features: dotted keys, hex/octal/binary ints, array of tables, literal multiline strings
    const raw = parseToml(`
      a.b = 0xff
      c = 0o10
      d = 0b1010
      lit = '''
line1\\nliteral'''
      [[items]]
      name = "first"
      [[items]]
      name = "second"
    `);
    assert.deepStrictEqual(raw, {
      a: { b: 255 },
      c: 8,
      d: 10,
      lit: "line1\\nliteral",
      items: [{ name: "first" }, { name: "second" }],
    });

    // Malformed TOML throws TomlParseError with line/col
    assert.throws(() => parseToml('[models]\ndefault = "a"\ndefault = "b"'), TomlParseError);
    assert.throws(() => parseToml("[models]\n[models]"), TomlParseError);
    assert.throws(() => parseToml('args = { path? = "string" }'), TomlParseError);
    assert.throws(() => parseToml('\uFEFF[models]\ndefault = "a"'), TomlParseError);
  });

  it("treats empty web.fetch array as disabled and maps fetch = true to wildcard allowlist", () => {
    const emptyFetchToml = parseCatalogToml("[web]\nsearch = false\nfetch = []\n");
    assert.equal(emptyFetchToml.web.fetch.enabled, false);
    assert.deepStrictEqual(emptyFetchToml.web.fetch.allowed_domains, []);
    expectCompileError('fn main() -> string { return web.fetch("https://example.com").body; }', "E_UNKNOWN_CAPABILITY", emptyFetchToml);
    assert.ok(!buildCatalogLarkGrammar(emptyFetchToml).includes("eff_web_fetch"));

    const emptyFetchObj = validateSignatureCatalog({ web: { fetch: [] } });
    assert.equal(emptyFetchObj.web.fetch.enabled, false);
    assert.deepStrictEqual(emptyFetchObj.web.fetch.allowed_domains, []);

    const allowAllFetch = validateSignatureCatalog({ web: { fetch: true } });
    assert.equal(allowAllFetch.web.fetch.enabled, true);
    assert.deepStrictEqual(allowAllFetch.web.fetch.allowed_domains, ["*"]);
  });

  it("extracts embedded [workflow] prompt, output, and inputs from TOML without altering catalog_sha256", () => {
    const baseToml = `
      [models]
      default = "gpt-5"
    `;
    const withWorkflowToml = `
      [workflow]
      output = "workflow.spl"
      model = "gpt-5"
      max_attempts = 4
      prompt = """
Take inputs a and b and return their sum.
"""

      [workflow.inputs]
      a = 6
      b = 7

      [models]
      default = "gpt-5"
    `;

    const baseCat = parseCatalogToml(baseToml);
    const parsed = parseWorkflowCatalogToml(withWorkflowToml);

    assert.equal(computeCatalogSha256(parsed.catalog), computeCatalogSha256(baseCat));
    assert.deepStrictEqual(parsed.workflow, {
      inputs: { a: 6, b: 7 },
      max_attempts: 4,
      model: "gpt-5",
      output: "workflow.spl",
      prompt: "Take inputs a and b and return their sum.",
    });

    // Top-level [inputs] and `out` alias also work
    const alt = parseWorkflowCatalogToml(`
      [workflow]
      out = "gen/out.spl"
      prompt = "Do the thing."

      [inputs]
      topic = "spl"
    `);
    assert.deepStrictEqual(alt.workflow, {
      inputs: { topic: "spl" },
      output: "gen/out.spl",
      prompt: "Do the thing.",
    });
  });
});
