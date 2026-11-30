import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SplCompileError,
  checkSource,
  createEmptyCatalog,
  formatEffectArgsForDisplay,
  runProgram,
  validateSignatureCatalog,
} from "../src/index.js";

async function evalSpl(src: string, inputs: Record<string, unknown> = {}, limits?: Record<string, unknown>) {
  return runProgram({ source: src, inputs, limits });
}

describe("§11.5.4 AST Interpreter Semantics, Value Isolation, Built-ins, Traps & Limits", () => {
  it("traps on checked int64 overflow, div-by-zero, non-finite float, and shift bounds", async () => {
    const ovf = await evalSpl("fn main() -> int { return 9223372036854775807 + 1; }");
    assert.equal(ovf.result.status, "trap");
    assert.equal(ovf.result.trap_code, "NUM_OVERFLOW");

    const negMin = await evalSpl("fn main() -> int { let x = -9223372036854775808; return -x; }");
    assert.equal(negMin.result.status, "trap");
    assert.equal(negMin.result.trap_code, "NUM_OVERFLOW");

    const divZero = await evalSpl("fn main() -> int { return 10 / 0; }");
    assert.equal(divZero.result.status, "trap");
    assert.equal(divZero.result.trap_code, "DIV_BY_ZERO");

    const fInf = await evalSpl("fn main() -> float { return 1.0 / 0.0; }");
    assert.equal(fInf.result.status, "trap");
    assert.equal(fInf.result.trap_code, "FLOAT_NON_FINITE");

    const shiftBad = await evalSpl("fn main() -> int { return 1 << 64; }");
    assert.equal(shiftBad.result.status, "trap");
    assert.equal(shiftBad.result.trap_code, "SHIFT_OUT_OF_RANGE");

    const f2iOvf = await evalSpl("fn main() -> int { return 1e30 as int; }");
    assert.equal(f2iOvf.result.status, "trap");
    assert.equal(f2iOvf.result.trap_code, "NUM_OVERFLOW");
  });

  it("normalizes -0.0 to 0.0 and computes 64-bit bitwise operations", async () => {
    const res = await evalSpl(`
      fn main() -> { negz: string, sh: int, ushr: int, bnot: int } {
        let z = -0.0;
        let negOne = -1;
        return {
          negz: \`\${z}\`,
          sh: (1 << 4) | (3 ^ 1),
          ushr: negOne >>> 60,
          bnot: ~0
        };
      }
    `);
    assert.equal(res.result.status, "ok");
    assert.deepStrictEqual(res.result.value, {
      bnot: -1n,
      negz: "0",
      sh: 18n,
      ushr: 15n,
    });
  });

  it("enforces pure value semantics (no aliasing across let copies, nested lvalues, or fn calls)", async () => {
    const res = await evalSpl(`
      type Inner = { c: int };
      type Outer = { arr: list<Inner> };

      fn mutateParam(x: Outer) -> int {
        let mut local = x;
        local.arr[0].c = 999;
        return local.arr[0].c;
      }

      fn main() -> { orig: int, copy: int, fnRes: int } {
        let a: Outer = { arr: [{ c: 1 }, { c: 2 }] };
        let mut b = a;
        b.arr[0].c = 42;
        let fr = mutateParam(a);
        return { orig: a.arr[0].c, copy: b.arr[0].c, fnRes: fr };
      }
    `);
    assert.equal(res.result.status, "ok");
    assert.deepStrictEqual(res.result.value, { orig: 1n, copy: 42n, fnRes: 999n });
  });

  it("uses Unicode code-point string semantics and code-point key sorting", async () => {
    const res = await evalSpl(`
      fn main() -> { l: int, ch: string, sl: string, cpOrder: bool, keys: list<string> } {
        let s = "a\\u{1F600}b";
        let m: map<string, int> = { "\\u{10000}": 1, "\\u{E000}": 2, "b": 3, "a": 4 };
        return {
          l: len(s),
          ch: s[1],
          sl: str.slice(s, 1, 3),
          cpOrder: "\\u{E000}" < "\\u{10000}",
          keys: map.keys(m)
        };
      }
    `);
    assert.equal(res.result.status, "ok");
    assert.deepStrictEqual(res.result.value, {
      ch: "😀",
      cpOrder: true,
      keys: ["a", "b", "\uE000", "\u{10000}"],
      l: 3n,
      sl: "😀b",
    });
  });

  it("executes loops, break/continue, recursion, builtins, and CAST_JSON", async () => {
    const res = await evalSpl(`
      fn fib(n: int) -> int {
        if (n <= 1) { return n; }
        return fib(n - 1) + fib(n - 2);
      }

      fn main() -> { f7: int, sum: int, parsed: { x: int } } {
        let mut sum = 0;
        for (v in [1, 2, 3, 4, 5]) {
          if (v == 2) { continue; }
          if (v == 5) { break; }
          sum = sum + v;
        }
        let j = json.parse("{\\"x\\": 77}");
        let p = j as { x: int };
        return { f7: fib(7), sum: sum, parsed: p };
      }
    `);
    assert.equal(res.result.status, "ok");
    assert.deepStrictEqual(res.result.value, { f7: 13n, parsed: { x: 77n }, sum: 8n });
  });

  it("unwinds try/catch for recoverable errors across frames, but never catches VM traps", async () => {
    const caught = await evalSpl(`
      fn parseBad() -> json {
        return json.parse("{not valid json");
      }
      fn main() -> string {
        try {
          let x = parseBad();
          return json.stringify(x);
        } catch (err) {
          return err.code;
        }
      }
    `);
    assert.equal(caught.result.status, "ok");
    assert.equal(caught.result.value, "JSON_PARSE_ERROR");

    const uncaughtTrap = await evalSpl(`
      fn main() -> int {
        try {
          return 1 / 0;
        } catch (err) {
          return 99;
        }
      }
    `);
    assert.equal(uncaughtTrap.result.status, "trap");
    assert.equal(uncaughtTrap.result.trap_code, "DIV_BY_ZERO");
  });

  it("enforces deterministic logical limits (max_steps, max_call_depth, max_memory_bytes)", async () => {
    const stepTrap = await evalSpl(
      `fn main() -> int { let mut i = 0; while (true) { i = i + 1; } return i; }`,
      {},
      { max_steps: 200 }
    );
    assert.equal(stepTrap.result.status, "trap");
    assert.equal(stepTrap.result.trap_code, "LIMIT_EXCEEDED");

    const depthTrap = await evalSpl(
      `fn rec(n: int) -> int { return rec(n + 1); } fn main() -> int { return rec(0); }`,
      {},
      { max_call_depth: 10 }
    );
    assert.equal(depthTrap.result.status, "trap");
    assert.equal(depthTrap.result.trap_code, "LIMIT_EXCEEDED");

    const memTrap = await evalSpl(
      `fn main() -> string {
         let mut s = "abcdefghij";
         let mut i = 0;
         while (i < 12) { s = s + s; i = i + 1; }
         return s;
       }`,
      {},
      { max_memory_bytes: 2048 }
    );
    assert.equal(memTrap.result.status, "trap");
    assert.equal(memTrap.result.trap_code, "LIMIT_EXCEEDED");
  });

  it("executes log(...) built-in via onLog hook without adding trace effects", async () => {
    const src = `
      fn main() -> string {
        let j = json.parse("{\\"k\\":1}");
        log("hello world");
        log("step", 2, 3.5, false, null, [1, 2], j);
        return "done";
      }
      `;
    const logs: string[] = [];
    const trace = await runProgram({
      source: src,
      onLog: (msg) => logs.push(msg),
    });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, "done");
    assert.equal(trace.effects.length, 0);
    assert.deepStrictEqual(logs, [
      "hello world",
      'step 2 3.5 false null [1,2] {"k":1}',
    ]);
  });

  it("invokes onEffectStart eagerly before dispatch resolves with arguments and truncates long display strings", async () => {
    const catalog = validateSignatureCatalog({
      models: { default: "gpt-4.1" },
    });
    const src = `
      fn main() -> string {
        log("before ask");
        let r = model.ask<string>("default", "Summarize", { input: { file: "a.ts" } });
        log("after ask", r);
        return r;
      }
      `;

    const events: string[] = [];
    const trace = await runProgram({
      source: src,
      catalog,
      onLog: (msg) => events.push(`log:${msg}`),
      onEffectStart: (ev) => {
        events.push(`start:#${ev.seq}:${ev.kind}:${ev.target}:${formatEffectArgsForDisplay(ev.args)}`);
      },
      onEffectRecorded: (rec) => {
        events.push(`recorded:#${rec.seq}:${rec.outcome.status}`);
      },
      dispatcher: {
        async dispatch(req) {
          events.push(`dispatch:#${req.seq}`);
          return { outcome: { status: "ok", value: "summary" } };
        },
      },
    });

    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(events, [
      "log:before ask",
      'start:#0:model.ask:default:{"input":{"file":"a.ts"},"prompt":"Summarize"}',
      "dispatch:#0",
      "recorded:#0:ok",
      "log:after ask summary",
    ]);

    const huge = "x".repeat(300);
    const formatted = formatEffectArgsForDisplay({ path: "src/vm.ts", source: huge }, 20, 200);
    assert.ok(formatted.includes('"path":"src/vm.ts"'));
    assert.ok(formatted.includes("... (+280 chars)"));
  });

  it("supports try? expression for recoverable errors, ?? chaining, and rejects traps/void", async () => {
    const src = `
      type Pair = { x: int };
      fn main() -> { ok_val: int?, bad_json: int?, bad_cast: Pair?, map_miss: int, chained: string } {
        let m: map<string, int> = { a: 10 };
        let ok_val = try? json.parse("42") as int;
        let bad_json = try? json.parse("{broken") as int;
        let bad_cast = try? json.parse("{\\"y\\": 1}") as Pair;
        let map_miss = try? m["missing"] ?? -1;
        let chained = try? json.parse("bad") as string ?? "fallback";
        return {
          ok_val: ok_val,
          bad_json: bad_json,
          bad_cast: bad_cast,
          map_miss: map_miss,
          chained: chained
        };
      }
    `;
    const trace = await evalSpl(src);
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      bad_cast: null,
      bad_json: null,
      chained: "fallback",
      map_miss: -1n,
      ok_val: 42n,
    });

    // Uncatchable VM trap must NOT be swallowed by try?
    const divZero = await evalSpl("fn main() -> int? { return try? (1 / 0); }");
    assert.equal(divZero.result.status, "trap");
    assert.equal(divZero.result.trap_code, "DIV_BY_ZERO");

    // try? rejects void expressions at compile time
    assert.throws(
      () => checkSource('fn main() -> void { let x = try? log("hi"); }', createEmptyCatalog()),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_INVALID_TYPE")
    );
  });

  it("widens structured values, nested empty lists, and heterogeneous arrays directly into json opts", async () => {
    const catalog = validateSignatureCatalog({
      models: { default: "gpt-5" },
    });
    const src = `
      type Finding = { path: string, score: int };
      fn main() -> string {
        let mut findings: list<Finding> = [];
        findings = list.push(findings, { path: "src/a.ts", score: 80 });
        let r1 = model.ask<string>("default", "Report", { input: findings });
        let r2 = model.ask<string>("default", "Meta", { input: { empty_files: [], mixed: [1, "two", { empty: [] }] } });
        return \`\${r1}|\${r2}\`;
      }
      `;

    const seenInputs: unknown[] = [];
    const trace = await runProgram({
      source: src,
      catalog,
      dispatcher: {
        async dispatch(req) {
          seenInputs.push(req.args.input);
          return { outcome: { status: "ok", value: "ok" } };
        },
      },
    });

    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, "ok|ok");
    assert.deepStrictEqual(seenInputs, [
      [{ path: "src/a.ts", score: 80n }],
      { empty_files: [], mixed: [1n, "two", { empty: [] }] },
    ]);
  });

  it("executes list.sort_by (nested paths, asc/desc, stability, value isolation) and overloaded math.abs/min/max", async () => {
    const src = `
      type Review = { score: int, tag: string };
      type Entry = { path: string, review: Review };
      fn main() -> {
        desc_paths: list<string>,
        asc_paths: list<string>,
        orig_first: string,
        ai: int,
        af: float,
        mini: int,
        maxi: int,
        minf: float,
        maxf: float
      } {
        let mut items = list<Entry>();
        items = list.push(items, { path: "b.ts", review: { score: 50, tag: "mid" } });
        items = list.push(items, { path: "a.ts", review: { score: 90, tag: "high" } });
        items = list.push(items, { path: "c.ts", review: { score: 50, tag: "mid2" } });
        items = list.push(items, { path: "d.ts", review: { score: 10, tag: "low" } });

        let byDesc = list.sort_by(items, "review.score", "desc");
        let byAsc = list.sort_by(items, "review.score", "asc");

        let mut desc_paths = list<string>();
        for (e in byDesc) { desc_paths = list.push(desc_paths, e.path); }
        let mut asc_paths = list<string>();
        for (e in byAsc) { asc_paths = list.push(asc_paths, e.path); }

        return {
          desc_paths,
          asc_paths,
          orig_first: items[0].path,
          ai: math.abs(-42),
          af: math.abs(-0.0),
          mini: math.min(-10, 5),
          maxi: math.max(-10, 5),
          minf: math.min(-1.5, 2.5),
          maxf: math.max(-1.5, -0.0)
        };
      }
    `;
    const trace = await evalSpl(src);
    assert.equal(trace.result.status, "ok");
    const val = trace.result.value as Record<string, unknown>;
    // Stability check: "b.ts" and "c.ts" tie on score 50, so "b.ts" stays before "c.ts" in both asc and desc
    assert.deepStrictEqual(val.desc_paths, ["a.ts", "b.ts", "c.ts", "d.ts"]);
    assert.deepStrictEqual(val.asc_paths, ["d.ts", "b.ts", "c.ts", "a.ts"]);
    assert.equal(val.orig_first, "b.ts");
    assert.equal(val.ai, 42n);
    assert.ok(Object.is(val.af, 0));
    assert.equal(val.mini, -10n);
    assert.equal(val.maxi, 5n);
    assert.equal(val.minf, -1.5);
    assert.ok(Object.is(val.maxf, 0));

    // math.abs(INT64_MIN) traps on checked i64 overflow
    const ovf = await evalSpl("fn main() -> int { return math.abs(-9223372036854775808); }");
    assert.equal(ovf.result.status, "trap");
    assert.equal(ovf.result.trap_code, "NUM_OVERFLOW");
  });
});
