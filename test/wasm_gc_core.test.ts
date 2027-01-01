import { test } from "node:test";
import * as assert from "node:assert/strict";
import { SplFfiError, SplTrap, compileAndLoadWasm, compileWasm, createDeniedTestFx } from "../src/index.js";

test("Sprint 9: WasmGC binary validates and runs unboxed numeric compute, loops & recursion", async () => {
  const src = `
    module math_core;

    pub fn fib(n: number) -> number {
      if n <= 1 {
        n
      } else {
        fib(n - 1) + fib(n - 2)
      }
    }

    pub fn sum_to(n: number) -> number {
      let acc = 0;
      let i = 1;
      while i <= n {
        acc = acc + i;
        i = i + 1;
      }
      acc
    }

    pub fn loop_break_continue() -> number {
      let acc = 0;
      let i = 0;
      loop {
        i = i + 1;
        if i == 3 {
          continue;
        }
        if i > 5 {
          break;
        }
        acc = acc + i;
      }
      acc
    }

    pub fn early_return(x: number) -> number {
      if x < 0 {
        return -x;
      }
      x * 2
    }

    test "numeric core tests" {
      assert_eq(fib(10), 55);
      assert_eq(sum_to(10), 55);
      assert_eq(loop_break_continue(), 12);
      assert_eq(early_return(-7), 7);
      assert_eq(early_return(7), 14);
    }
  `;

  const compiled = compileWasm(src);
  assert.equal(WebAssembly.validate(compiled.wasm as BufferSource), true, "Emitted WasmGC binary must validate");

  const mod = await compileAndLoadWasm(src);
  assert.equal(mod.exports.fib(10), 55);
  assert.equal(mod.exports.sum_to(100), 5050);
  assert.equal(mod.exports.loop_break_continue(), 12);
  assert.equal(mod.exports.early_return(-9), 9);

  // Direct raw unboxed WASM export works with zero JS wrapper overhead
  const rawFib = mod.wasmExports.fib as (n: number) => number;
  assert.equal(rawFib(12), 144);

  // Embedded SPL test executes on WasmGC
  assert.equal(mod.tests.length, 1);
  await mod.tests[0].run(createDeniedTestFx());
});

test("Sprint 9: WasmGC enforces finite number invariants, -0 normalization, traps & pub fn boundary validation", async () => {
  const src = `
    module safety;

    pub fn neg_zero() -> number {
      -0
    }

    pub fn mul_zero(x: number) -> number {
      x * 0
    }

    pub fn div_by(a: number, b: number) -> number {
      a / b
    }

    pub fn overflow() -> number {
      1e308 * 10
    }

    pub fn safe_div(a: number, b: number) -> Option[number] {
      a.checked_div(b)
    }
  `;

  const mod = await compileAndLoadWasm(src);
  assert.equal(Object.is(mod.exports.neg_zero(), 0), true);
  assert.equal(Object.is(mod.exports.mul_zero(-5), 0), true);

  assert.throws(() => mod.exports.div_by(10, 0), (err: unknown) => err instanceof SplTrap && err.code === "DivisionByZero");
  assert.throws(() => mod.exports.overflow(), (err: unknown) => err instanceof SplTrap && err.code === "NonFiniteNumber");

  // Untrusted JS argument rejected at pub fn FromJs boundary (SPEC §8.1)
  assert.throws(() => mod.exports.div_by("not-a-number", 2), (err: unknown) => err instanceof SplFfiError);
  assert.throws(() => mod.exports.div_by(NaN, 2), (err: unknown) => err instanceof SplFfiError);

  const okDiv = mod.exports.safe_div(10, 2) as { tag: string; values: unknown[] };
  assert.equal(okDiv.tag, "Some");
  assert.equal(okDiv.values[0], 5);
  const noneDiv = mod.exports.safe_div(10, 0) as { tag: string };
  assert.equal(noneDiv.tag, "None");
});
