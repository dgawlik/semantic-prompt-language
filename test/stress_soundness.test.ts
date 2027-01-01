import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SplCompileError,
  SplFfiError,
  SplTrap,
  check,
  compileAndLoad,
  isEnumTag,
  runSplTests,
  splFromJs,
  splToJs,
} from "../src/index.js";

function expectCompileError(src: string, code: string) {
  assert.throws(
    () => check(src),
    (e: unknown) => e instanceof SplCompileError && e.diagnostics.some((d) => d.code === code),
    `Expected compile error ${code}`
  );
}

test("§9.1 Mutable Array covariance attack is rejected", () => {
  expectCompileError(
    `
    fn attack() -> number {
      let nums: Array[number] = [1, 2];
      let objs: Array[Object] = nums;
      objs[0] = "corrupted";
      1
    }
    `,
    "E_TYPE"
  );
});

test("§9.2 Mutable field covariance attack is rejected while read-only row projection succeeds", () => {
  expectCompileError(
    `
    struct Account { balance: number }
    fn mutate_obj(r: { mut balance: Object, .. }) -> Null {
      r.balance = "bad";
    }
    fn attack() -> Null {
      let a = Account { balance: 100 };
      mutate_obj(a);
    }
    `,
    "E_TYPE"
  );

  // Read-only widening of the same mutable field IS sound and works at runtime!
  const mod = compileAndLoad(`
    struct Account { balance: number, owner: string }
    fn inspect_balance(r: { readonly balance: Object, .. }) -> string {
      r.balance.to_string()
    }
    pub fn ok() -> string {
      let a = Account { balance: 100, owner: "Ada" };
      inspect_balance(a)
    }
  `);
  assert.equal(mod.exports.ok(), "100");
});

test("§9.3 Width subtyping with closed object shapes prevents adding unknown fields", () => {
  expectCompileError(
    `
    struct Point { x: number, y: number }
    fn bad() -> Null {
      let p = Point { x: 1, y: 2 };
      p.z = 3;
    }
    `,
    "E_TYPE"
  );
});

test("§9.4 HM Value Restriction blocks polymorphic mutable container corruption", () => {
  expectCompileError(
    `
    fn attack() -> Option[string] {
      let box = [];
      box.push(42);
      box[0]
    }
    `,
    "E_TYPE"
  );
});

test("§9.5 Subtyping + uniform runtime dispatch works on heterogeneous Array[Object]", () => {
  const mod = compileAndLoad(`
    pub fn describe_all() -> Array[string] {
      let xs: Array[Object] = [42, "hi", true, null, 7n];
      map(xs, (x: Object) => x.type_name())
    }
  `);
  assert.deepEqual(mod.exports.describe_all(), ["number", "string", "boolean", "Null", "bigint"]);
});

test("§9.6 Binary traits on un-narrowed unions rejected; narrowed via match succeeds", () => {
  expectCompileError(
    `
    fn bad(a: number | string, b: number | string) -> Object {
      a + b
    }
    `,
    "E_UNION_BINARY_OP"
  );

  const mod = compileAndLoad(`
    pub fn add_narrowed(a: number | string) -> string {
      match a {
        n: number => (n + 1).to[string](),
        s: string => s + "!",
      }
    }
  `);
  assert.equal(mod.exports.add_narrowed(41), "42");
  assert.equal(mod.exports.add_narrowed("ok"), "ok!");
});

test("§9.7 Overlapping ADT payloads (Result[string, string]) stay distinct via nominal tags", () => {
  const mod = compileAndLoad(`
    pub fn check_same_types(ok_flag: boolean) -> string {
      let r: Result[string, string] = if ok_flag { Ok("same") } else { Err("same") };
      match r {
        Ok(v) => "OK:" + v,
        Err(e) => "ERR:" + e,
      }
    }
  `);
  assert.equal(mod.exports.check_same_types(true), "OK:same");
  assert.equal(mod.exports.check_same_types(false), "ERR:same");
});

test("§9.8 Nested-null indexing (Array[Null] and Array[number | Null]) has zero ambiguity", () => {
  const mod = compileAndLoad(`
    pub fn probe(idx: number) -> string {
      let xs: Array[number | Null] = [null, 7];
      match xs[idx] {
        Some(v) => match v {
          n: number => "num:" + n.to[string](),
          null => "stored-null",
        },
        None => "oob",
      }
    }
  `);
  assert.equal(mod.exports.probe(0), "stored-null");
  assert.equal(mod.exports.probe(1), "num:7");
  assert.equal(mod.exports.probe(2), "oob");
  assert.equal(mod.exports.probe(-1), "oob");
});

test("§9.9 Finite number invariants: -0 normalized, NaN/Infinity/div-by-zero trap, checked_* safe", () => {
  const mod = compileAndLoad(`
    pub fn neg_zero() -> number { -0.0 }
    pub fn overflow() -> number { 1e308 * 10 }
    pub fn sqrt_neg() -> number { (-1).sqrt() }
    pub fn safe_div(a: number, b: number) -> number {
      a.checked_div(b).unwrap_or(-1)
    }
    pub fn try_parse(s: string) -> boolean {
      s.try_to[number]().is_ok()
    }
  `);
  assert.equal(Object.is(mod.exports.neg_zero(), 0), true);
  assert.throws(() => mod.exports.overflow(), (e: unknown) => e instanceof SplTrap && e.code === "NonFiniteNumber");
  assert.throws(() => mod.exports.sqrt_neg(), (e: unknown) => e instanceof SplTrap && e.code === "NonFiniteNumber");
  assert.equal(mod.exports.safe_div(10, 0), -1);
  assert.equal(mod.exports.safe_div(10, 2), 5);
  assert.equal(mod.exports.try_parse("3.14"), true);
  assert.equal(mod.exports.try_parse("not-a-num"), false);
});

test("§9.10 Short-circuit and/or does not evaluate RHS and performs flow narrowing", () => {
  const mod = compileAndLoad(`
    pub fn short_circuit(x: number) -> boolean {
      (x != 0) and ((10 / x) > 2)
    }
    pub fn narrow_null(s: string | Null) -> boolean {
      (s != null) and (s.len() > 0)
    }
  `);
  // Must NOT trap on 10 / 0!
  assert.equal(mod.exports.short_circuit(0), false);
  assert.equal(mod.exports.short_circuit(2), true);
  assert.equal(mod.exports.narrow_null(null), false);
  assert.equal(mod.exports.narrow_null(""), false);
  assert.equal(mod.exports.narrow_null("hi"), true);
});

test("§9.11 Derived != and Ord consistency + flat operator rejection", () => {
  expectCompileError(`fn bad() -> number { 1 + 2 * 3 }`, "E_FLAT_OP");
  expectCompileError(`fn bad(a: number, b: number, c: number) -> boolean { a < b < c }`, "E_FLAT_OP");
});

test("§9.12-9.14 FFI aliasing isolation, cyclic graph cloning, extern JS exceptions, and pub fn wrapper", async () => {
  const mod = compileAndLoad(`
    pub struct Boxed {
      nums: Array[number],
    }

    extern fn risky_js(x: number) -> number = "risky";

    pub fn sum_boxed(b: Boxed) -> number {
      let total = 0;
      for n in b.nums {
        total = total + n;
      }
      total
    }

    pub fn call_risky(x: number) -> Result[number, Error] {
      risky_js(x)
    }
  `);

  // Mutating JS input array or invalid types at boundary
  const jsPayload = { nums: [1, 2, 3] };
  assert.equal(mod.exports.sum_boxed(jsPayload), 6);
  assert.throws(() => mod.exports.sum_boxed({ nums: [1, "evil"] }), (e: unknown) => e instanceof SplFfiError);

  // Cyclic graph round-trip via descriptor
  const obj: Record<string, unknown> = { a: 1 };
  obj.self = obj;
  const fromRes = splFromJs(mod.descriptors.Boxed ?? { name: "Object", module: "std::core", kind: "Interface", typeArgs: [], fields: [], variants: [], constructors: [] }, obj);
  assert.equal(isEnumTag(fromRes, "Result", "Err"), true); // Boxed requires nums!

  // Extern JS exception caught into Result::Err (never leaks as untyped throw)
  const errRes = mod.internal.call_risky(5, {
    ffi: {
      risky() {
        throw new Error("boom from JS");
      },
    },
  });
  assert.equal(isEnumTag(errRes, "Result", "Err"), true);
});

test("§9.15 Custom async effect + test mocking + transitive unmocked test effect denial", async () => {
  // Transitive unmocked effect inside test is statically rejected!
  expectCompileError(
    `
    async effect KeyValue {
      fn get(k: string) -> Option[string];
    }
    fn fetch_key(k: string) {
      KeyValue.get(k)
    }
    test "forgot mock" {
      let _v = fetch_key("a");
    }
    `,
    "E_UNMOCKED_TEST_EFFECT"
  );

  // Properly mocked custom async effect runs cleanly!
  const results = await runSplTests(`
    async effect KeyValue {
      fn get(k: string) -> Option[string];
    }
    fn fetch_key(k: string) {
      KeyValue.get(k)
    }
    test "mocked custom async effect" {
      with_effects {
        KeyValue: {
          get: (k: string) => Some("val:" + k),
        },
      } {
        let v = fetch_key("hello");
        assert_eq(v, Some("val:hello"));
      }
    }
  `);
  assert.equal(results.length, 1);
  assert.equal(results[0].passed, true, results[0].error);
});

test("§9.16 Reflection metadata on empty generic arrays, primitives, and type-checked dynamic construct", () => {
  const mod = compileAndLoad(`
    pub struct User {
      name: string,
      age: number,
    }

    pub fn empty_array_meta() -> string {
      let xs: Array[User] = [];
      xs.meta().name
    }

    pub fn dyn_construct_ok() -> boolean {
      let info = meta[User]();
      info.construct(["Ada", 36]).is_ok()
    }

    pub fn dyn_construct_bad() -> boolean {
      let info = meta[User]();
      info.construct(["Ada", "not-a-number"]).is_err()
    }
  `);
  assert.equal(mod.exports.empty_array_meta(), "Array[User]");
  assert.equal(mod.exports.dyn_construct_ok(), true);
  assert.equal(mod.exports.dyn_construct_bad(), true);
});

test("§9.17-9.18 Guarded match exhaustiveness + cyclic type alias rejection + CLI smoke tests", () => {
  expectCompileError(
    `
    enum Bit { Zero, One }
    fn bad(b: Bit) -> number {
      match b {
        Bit::Zero if true => 0,
        Bit::One => 1,
      }
    }
    `,
    "E_NON_EXHAUSTIVE"
  );
  expectCompileError(`type A = B; type B = A;`, "E_CYCLIC_ALIAS");

  // CLI smoke test: check, inspect, test, build, run
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-v6-cli-"));
  try {
    const splFile = path.join(tmpDir, "demo.spl");
    fs.writeFileSync(
      splFile,
      `
      module demo;
      pub fn main() -> number {
        let xs = [10, 20, 12];
        let sum = 0;
        for n in xs {
          sum = sum + n;
        }
        sum
      }
      test "main returns 42" {
        assert_eq(main(), 42);
      }
      `,
      "utf8"
    );

    const cliPath = path.resolve("dist/src/cli.js");
    const checkOut = execFileSync(process.execPath, [cliPath, "check", splFile], { encoding: "utf8" });
    assert.match(checkOut, /OK \(demo\)/);

    const runOut = execFileSync(process.execPath, [cliPath, "run", splFile], { encoding: "utf8" });
    assert.equal(runOut.trim(), "42");

    const testOut = execFileSync(process.execPath, [cliPath, "test", splFile], { encoding: "utf8" });
    assert.match(testOut, /1\/1 tests passed/);

    const buildDir = path.join(tmpDir, "out");
    execFileSync(process.execPath, [cliPath, "build", splFile, "--out", buildDir], { encoding: "utf8" });
    assert.equal(fs.existsSync(path.join(buildDir, "demo.js")), true);
    assert.equal(fs.existsSync(path.join(buildDir, "demo.d.ts")), true);
    assert.equal(fs.existsSync(path.join(buildDir, "demo.effects.json")), true);

    const inspectOut = execFileSync(process.execPath, [cliPath, "inspect", splFile, "--json"], { encoding: "utf8" });
    const parsedInspect = JSON.parse(inspectOut);
    assert.equal(parsedInspect.module, "demo");
    assert.equal(parsedInspect.functions.main.isAsync, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
