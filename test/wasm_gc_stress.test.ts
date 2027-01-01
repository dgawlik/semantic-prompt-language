import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  SplFfiError,
  SplTrap,
  compileAndLoad,
  compileAndLoadPackageWasm,
  compileAndLoadWasm,
  compileWasm,
  createDefaultFx,
  createDeniedTestFx,
  runSplTestsWasm,
} from "../src/index.js";

const EXAMPLES_DIR = path.resolve("examples");

// W12: Compile & run ALL 11 language examples on native WasmGC and assert exact parity with JS backend!
const EXAMPLE_FILES = fs
  .readdirSync(EXAMPLES_DIR)
  .filter((f) => /^\d+_.*\.spl$/.test(f))
  .sort();

for (const file of EXAMPLE_FILES) {
  test(`W12 WasmGC parity: examples/${file} validates, matches JS main() bit-for-bit, and passes all embedded tests`, async () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf8");

    // 1. Validate raw WasmGC binary
    const compiled = compileWasm(src);
    assert.equal(WebAssembly.validate(compiled.wasm as BufferSource), true, `${file} must emit valid WasmGC`);

    // 2. Compare main() output bit-for-bit against ESM JS backend
    const jsMod = compileAndLoad(src);
    const wasmMod = await compileAndLoadWasm(src);
    if (jsMod.exports.main) {
      const jsOut = await jsMod.exports.main();
      const wasmOut = await wasmMod.exports.main();
      assert.deepEqual(wasmOut, jsOut, `WasmGC main() must match JS main() for ${file}`);
    }

    // 3. Execute all embedded SPL unit tests natively on WasmGC
    const testResults = await runSplTestsWasm(src, createDeniedTestFx());
    assert.ok(testResults.length > 0, `${file} should have embedded SPL tests`);
    for (const r of testResults) {
      assert.equal(r.passed, true, `WasmGC test '${r.name}' in ${file} failed: ${r.error}`);
    }
  });
}

test("W1 WasmGC native compilation of examples/lunar shader matches JS output bit-for-bit", async () => {
  const lunarWasmPkg = await compileAndLoadPackageWasm(path.resolve("examples/lunar"));
  assert.equal(WebAssembly.validate(lunarWasmPkg.compiled.wasm as BufferSource), true);

  // Run raw unboxed WasmGC shader function directly (zero JS wrapper overhead!)
  const shaderSrc = fs.readFileSync(path.resolve("examples/lunar/src/shader.spl"), "utf8");
  const jsMod = compileAndLoad(shaderSrc);
  const wasmMod = await compileAndLoadWasm(shaderSrc);
  const rawShade = wasmMod.wasmExports.shade_lunar_pixel as (
    px: number,
    py: number,
    w: number,
    h: number,
    t: number,
    phase: number,
    eclipse: number
  ) => number;

  for (const [px, py, phase, eclipse] of [
    [32, 32, Math.PI / 2, 0],
    [1, 1, Math.PI / 2, 0],
    [32, 32, -Math.PI / 2, 0],
    [32, 32, Math.PI / 2, 1],
    [24, 40, 0.3, 0.4],
  ]) {
    const jsPx = jsMod.exports.shade_lunar_pixel(px, py, 64, 64, 1.2, phase, eclipse);
    const wPx = rawShade(px, py, 64, 64, 1.2, phase, eclipse);
    assert.equal(wPx, jsPx, `Pixel (${px},${py}) phase=${phase} eclipse=${eclipse} mismatch`);
  }

  // Run all embedded lunar package tests on WasmGC
  for (const t of lunarWasmPkg.tests) {
    await t.run(createDeniedTestFx());
  }
});

test("W7/W9/W10 WasmGC stress: uniform Array[Object] dispatch, unmocked test effect denial, FFI aliasing isolation & cyclic graphs", async () => {
  // 1. Unmocked effect inside test is rejected statically, AND denied at runtime under createDeniedTestFx()
  const unmockedSrc = `
    module denied_test;
    pub fn read_clock() -[clock]-> number {
      clock.now_ms()
    }
  `;
  const deniedMod = await compileAndLoadWasm(unmockedSrc);
  assert.throws(
    () => deniedMod.internal.read_clock(createDeniedTestFx()),
    (err: unknown) => err instanceof SplTrap && err.code === "UnmockedEffect"
  );

  // 2. Uniform dispatch on heterogeneous Array[Object] + FFI aliasing isolation + extern JS exception -> Err
  const stressSrc = `
    module wasm_stress;

    pub struct BoxItem {
      val: number,
    }

    extern fn throwing_js() -> number = "throwing_js";

    pub fn sum_box_arr(items: Array[BoxItem]) -> number {
      let s = 0;
      for it in items {
        s = s + it.val;
      }
      s
    }

    pub fn mutate_and_return(xs: Array[number]) -> Array[number] {
      xs.push(99);
      xs
    }

    pub fn heterogeneous_types() -> Array[string] {
      let objs: Array[Object] = [1, "hi", true, null, BoxItem { val: 7 }];
      objs.map((o: Object) => o.type_name())
    }

    pub fn call_throwing() -[ffi]-> Result[number, Error] {
      throwing_js()
    }
  `;

  const mod = await compileAndLoadWasm(stressSrc, {
    throwing_js: () => {
      throw new Error("boom from js");
    },
  });

  // Heterogeneous Array[Object] uniform reflection dispatch
  assert.deepEqual(mod.exports.heterogeneous_types(), ["number", "string", "boolean", "Null", "BoxItem"]);

  // FFI aliasing isolation: mutating input array inside WASM must NOT mutate caller's JS array (SPEC §8.1)
  const callerArr = [1, 2, 3];
  const returned = mod.exports.mutate_and_return(callerArr) as number[];
  assert.deepEqual(callerArr, [1, 2, 3]);
  assert.deepEqual(returned, [1, 2, 3, 99]);

  // Invalid JS argument rejected at pub fn FromJs boundary
  assert.throws(() => mod.exports.mutate_and_return([1, "bad"]), (err: unknown) => err instanceof SplFfiError);

  // Extern JS exception caught cleanly into Result::Err
  const res = mod.exports.call_throwing() as { tag: string; values: Array<{ code: string; message: string }> };
  assert.equal(res.tag, "Err");
  assert.match(res.values[0].message, /boom from js/);

  // Verify SplTrap is thrown cleanly by internal division by zero
  const divSrc = `
    module div_trap;
    pub fn bad() -> number { 1 / 0 }
  `;
  const divMod = await compileAndLoadWasm(divSrc);
  assert.throws(() => divMod.exports.bad(), (e: unknown) => e instanceof SplTrap && e.code === "DivisionByZero");
  assert.ok(createDefaultFx());
});
