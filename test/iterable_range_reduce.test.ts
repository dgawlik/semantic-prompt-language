import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  SplCompileError,
  SplTrap,
  check,
  compileAndLoad,
  compileAndLoadWasm,
  runSplTests,
  runSplTestsWasm,
} from "../src/index.js";

test("range() built-in supports 1/2/3 args, negative steps, empty ranges, lazy break, .len(), Eq, and zero-step trap on JS & WasmGC", async () => {
  const src = `
    module range_test;

    pub fn test_ranges() -> {
      r1: Array[number],
      r2: Array[number],
      r3: Array[number],
      r_neg: Array[number],
      r_empty: Array[number],
      lens: Array[number],
      fields: Array[number],
      eq_same: boolean,
      eq_diff: boolean,
      lazy_sum: number,
      re_iter_sum: number,
    } {
      let r1 = range(5).to_array();
      let r2 = range(2, 6).to_array();
      let r3 = range(0, 10, 3).to_array();
      let r_neg = range(5, 0, -2).to_array();
      let r_empty = range(5, 2).to_array();

      let lens = [
        range(5).len(),
        range(2, 6).len(),
        range(0, 10, 3).len(),
        range(5, 0, -2).len(),
        range(5, 2).len(),
        range(0).len(),
        range(0, 5, -1).len(),
      ];

      let rg = range(3, 15, 4);
      let fields = [rg.start, rg.end, rg.step];
      let eq_same = range(0, 5, 1) == range(5);
      let eq_diff = range(0, 5, 1) == range(0, 5, 2);

      // Laziness stress test: huge range breaks after 5 iterations in O(1) memory!
      let lazy_sum = 0;
      for i in range(0, 100000000) {
        if i >= 5 {
          break;
        }
        lazy_sum = lazy_sum + i;
      }

      // Re-iterability: same Range value iterated twice yields fresh cursors
      let reusable = range(1, 4);
      let re_iter_sum = 0;
      for a in reusable {
        for b in reusable {
          re_iter_sum = re_iter_sum + (a * b);
        }
      }

      {
        r1: r1,
        r2: r2,
        r3: r3,
        r_neg: r_neg,
        r_empty: r_empty,
        lens: lens,
        fields: fields,
        eq_same: eq_same,
        eq_diff: eq_diff,
        lazy_sum: lazy_sum,
        re_iter_sum: re_iter_sum,
      }
    }

    pub fn zero_step() -> Range {
      range(0, 10, 0)
    }
  `;

  const jsMod = compileAndLoad(src);
  const wasmMod = await compileAndLoadWasm(src);

  const jsRes = jsMod.exports.test_ranges() as Record<string, unknown>;
  const wasmRes = wasmMod.exports.test_ranges() as Record<string, unknown>;

  assert.deepEqual(jsRes, {
    r1: [0, 1, 2, 3, 4],
    r2: [2, 3, 4, 5],
    r3: [0, 3, 6, 9],
    r_neg: [5, 3, 1],
    r_empty: [],
    lens: [5, 4, 4, 3, 0, 0, 0],
    fields: [3, 15, 4],
    eq_same: true,
    eq_diff: false,
    lazy_sum: 10,
    re_iter_sum: 36,
  });
  assert.deepEqual(wasmRes, jsRes);

  assert.throws(() => jsMod.exports.zero_step(), (err: unknown) => err instanceof SplTrap && err.code === "Panic");
  assert.throws(() => wasmMod.exports.zero_step(), (err: unknown) => err instanceof SplTrap && err.code === "Panic");
});

test("Iterable[T] works uniformly across Array, Range, Set, Map, string, and user impl Iterable[T] with for/map/filter/reduce on JS & WasmGC", async () => {
  const src = `
    module iterable_test;

    struct Countdown {
      start: number,
    }

    impl Iterable[number] for Countdown {
      fn iter(self) -> () -> Option[number] {
        let cur = self.start;
        () => {
          if cur <= 0 {
            None
          } else {
            let v = cur;
            cur = cur - 1;
            Some(v)
          }
        }
      }
    }

    pub fn run_all() -> {
      arr_sum: number,
      range_pipe: number,
      range_str: string,
      empty_reduce: number,
      set_sum: number,
      map_desc: string,
      str_chars: Array[string],
      custom_arr: Array[number],
      custom_map: Array[number],
      custom_filter: Array[number],
      custom_reduce: number,
      custom_for_break: number,
      manual_cursor: Array[number],
    } {
      let arr_sum = reduce([10, 20, 30], 0, (acc, x) => acc + x);

      let range_pipe = range(1, 11)
        |> filter((n) => (n % 2) == 0)
        |> map((n) => n * n)
        |> reduce(0, (acc, x) => acc + x);

      // Accumulator type U != element type T
      let range_str = range(1, 5).reduce("", (s, n) => s + n.to[string]());

      // Empty iterable returns init cleanly
      let empty_reduce = range(5, 2).reduce(99, (acc, x) => acc + x);

      // Set[T]: Iterable[T]
      let s = Set[number]();
      s.add(3);
      s.add(7);
      s.add(3);
      s.add(10);
      let set_sum = s.reduce(0, (acc, x) => acc + x);

      // Map[K, V]: Iterable[(K, V)]
      let m = Map[string, number]();
      m.set("a", 1);
      m.set("b", 2);
      let map_desc = "";
      for entry in m {
        map_desc = map_desc + entry.0 + "=" + entry.1.to[string]() + ";";
      }

      // string: Iterable[string]
      let str_chars = "spl".map((ch) => ch.to_upper());

      // Custom struct impl Iterable[number]
      let cd = Countdown { start: 4 };
      let custom_arr = cd.to_array();
      let custom_map = cd.map((n) => n * 10);
      let custom_filter = filter(cd, (n) => (n % 2) == 0);
      let custom_reduce = cd.reduce(1, (acc, n) => acc * n);

      let custom_for_break = 0;
      for v in cd {
        if v == 2 {
          break;
        }
        custom_for_break = custom_for_break + v;
      }

      // Direct pull cursor via .iter()
      let next = range(2, 5).iter();
      let manual_cursor: Array[number] = [];
      let done = false;
      while !done {
        match next() {
          Some(v) => { manual_cursor.push(v); },
          None => { done = true; },
        }
      }

      {
        arr_sum: arr_sum,
        range_pipe: range_pipe,
        range_str: range_str,
        empty_reduce: empty_reduce,
        set_sum: set_sum,
        map_desc: map_desc,
        str_chars: str_chars,
        custom_arr: custom_arr,
        custom_map: custom_map,
        custom_filter: custom_filter,
        custom_reduce: custom_reduce,
        custom_for_break: custom_for_break,
        manual_cursor: manual_cursor,
      }
    }
  `;

  const jsMod = compileAndLoad(src);
  const wasmMod = await compileAndLoadWasm(src);

  const jsRes = jsMod.exports.run_all() as Record<string, unknown>;
  const wasmRes = wasmMod.exports.run_all() as Record<string, unknown>;

  assert.deepEqual(jsRes, {
    arr_sum: 60,
    range_pipe: 220, // 2^2 + 4^2 + 6^2 + 8^2 + 10^2 = 4+16+36+64+100
    range_str: "1234",
    empty_reduce: 99,
    set_sum: 20,
    map_desc: "a=1;b=2;",
    str_chars: ["S", "P", "L"],
    custom_arr: [4, 3, 2, 1],
    custom_map: [40, 30, 20, 10],
    custom_filter: [4, 2],
    custom_reduce: 24,
    custom_for_break: 7, // 4 + 3
    manual_cursor: [2, 3, 4],
  });
  assert.deepEqual(wasmRes, jsRes);
});

test("Effect-polymorphic async reduce/map/filter and async for-in over Range & custom Iterable work on JS & WasmGC", async () => {
  const src = `
    module async_iter_test;

    async effect KV {
      fn load(k: string) -> number;
    }

    struct KeySeq {
      prefix: string,
      count: number,
    }

    impl Iterable[string] for KeySeq {
      fn iter(self) -> () -> Option[string] {
        let i = 0;
        () => {
          if i >= self.count {
            None
          } else {
            let k = self.prefix + i.to[string]();
            i = i + 1;
            Some(k)
          }
        }
      }
    }

    fn sum_async_range(n: number) -[KV]-> number {
      reduce(range(1, n + 1), 0, (acc, i) => acc + KV.load("k" + i.to[string]()))
    }

    fn map_async_custom(ks: KeySeq) -[KV]-> Array[number] {
      ks.map((k) => KV.load(k))
    }

    fn for_async_range(n: number) -[KV]-> number {
      let acc: Array[number] = [0];
      for i in range(1, n + 1) {
        let cur = match acc[0] { Some(v) => v, None => 0 };
        acc[0] = cur + KV.load("k" + i.to[string]());
      }
      match acc[0] { Some(v) => v, None => 0 }
    }

    test "async reduce, map, and for-in over Range and custom Iterable" {
      with_effects {
        KV: {
          load: (k: string) => if k == "k1" { 10 } else if k == "k2" { 20 } else if k == "k3" { 30 } else { 5 },
        },
      } {
        assert_eq(sum_async_range(3), 60);
        assert_eq(for_async_range(3), 60);
        assert_eq(map_async_custom(KeySeq { prefix: "k", count: 3 }), [5, 10, 20]);
      }
    }
  `;

  const jsTests = await runSplTests(src);
  assert.equal(jsTests.length, 1);
  assert.equal(jsTests[0].passed, true, jsTests[0].error);

  const wasmTests = await runSplTestsWasm(src);
  assert.equal(wasmTests.length, 1);
  assert.equal(wasmTests[0].passed, true, wasmTests[0].error);
});

test("Iterable, range, and reduce enforce static soundness errors", () => {
  // Non-iterable in `for`
  assert.throws(
    () => check(`fn bad() { for x in 42 { } }`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_NOT_ITERABLE")
  );

  // Non-iterable in `reduce`
  assert.throws(
    () => check(`fn bad() -> number { reduce(true, 0, (a, _b) => a) }`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_NOT_ITERABLE")
  );

  // Sealed built-in Iterable cannot be overridden
  assert.throws(
    () => check(`impl Iterable[number] for Range { fn iter(self) -> () -> Option[number] { () => None } }`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_SEALED_IMPL")
  );

  // Missing `iter` method in user impl
  assert.throws(
    () => check(`struct Empty {} impl Iterable[number] for Empty {}`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_MISSING_METHOD")
  );

  // Wrong arity on `range` and `reduce`
  assert.throws(
    () => check(`fn bad() -> Range { range() }`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_ARITY")
  );
  assert.throws(
    () => check(`fn bad() -> Range { range(1, 2, 3, 4) }`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_ARITY")
  );
  assert.throws(
    () => check(`fn bad() -> number { reduce([1, 2], 0) }`),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_ARITY")
  );
});

test("BUILTINS.md exists and documents all core built-ins including Iterable, range, and reduce", () => {
  const md = fs.readFileSync(path.resolve("BUILTINS.md"), "utf8");
  for (const needle of [
    "Iterable[T]",
    "range(start: number, end: number, step: number)",
    "reduce[T, U, E]",
    "`Range`",
    "Option[T]",
    "Result[T, E]",
    "net.post",
    "SplTrap",
  ]) {
    assert.ok(md.includes(needle), `BUILTINS.md missing expected section/symbol: ${needle}`);
  }
});
