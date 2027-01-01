import test from "node:test";
import assert from "node:assert/strict";
import {
  DESC_NUMBER,
  DESC_STRING,
  DESC_NULL,
  DESC_OBJECT,
  SplFfiError,
  SplTrap,
  Some,
  None,
  isEnumTag,
  makeArrayDesc,
  makeStructDesc,
  splAdd,
  splArray,
  splDiv,
  splEq,
  splExportWrap,
  splFromJs,
  splIndexGet,
  splIndexSet,
  splIndexSetTrap,
  splMeta,
  splNormNum,
  splToJs,
  createDeniedTestFx,
  splWithEffects,
  checkedNum,
} from "../src/runtime.js";

test("finite number arithmetic normalizes -0 and traps on div-by-zero / NaN / Infinity", () => {
  assert.equal(Object.is(splNormNum(-0), 0), true);
  assert.equal(splAdd(2, 3), 5);
  assert.throws(() => splDiv(1, 0), (e: unknown) => e instanceof SplTrap && e.code === "DivisionByZero");
  assert.throws(() => splAdd(1e308, 1e308), (e: unknown) => e instanceof SplTrap && e.code === "NonFiniteNumber");
  assert.equal(isEnumTag(checkedNum.div(1, 0), "Option", "None"), true);
  assert.equal(isEnumTag(checkedNum.div(6, 2), "Option", "Some"), true);
});

test("safe array indexing returns Option[T] avoiding nested-null ambiguity", () => {
  const arr = splArray(DESC_NULL, [null]);
  const hit = splIndexGet(arr, 0);
  const miss = splIndexGet(arr, 1);
  assert.equal(isEnumTag(hit, "Option", "Some"), true);
  assert.equal(hit._values![0], null);
  assert.equal(isEnumTag(miss, "Option", "None"), true);

  const okWrite = splIndexSet(arr, 0, null);
  assert.equal(isEnumTag(okWrite, "Result", "Ok"), true);
  const errWrite = splIndexSet(arr, 5, null);
  assert.equal(isEnumTag(errWrite, "Result", "Err"), true);
  assert.throws(() => splIndexSetTrap(arr, 5, null), (e: unknown) => e instanceof SplTrap && e.code === "IndexOutOfBounds");
});

test("runtime reflection metadata works on primitives, empty generic arrays, and checked constructors", () => {
  assert.equal(splMeta(42).name, "number");
  assert.equal(splMeta(null).name, "Null");

  const userDesc = makeStructDesc("app", "User", [
    { name: "name", type: DESC_STRING, mutable: true },
    { name: "age", type: DESC_NUMBER, mutable: true },
  ]);
  const emptyUsers = splArray(userDesc, []);
  assert.equal(splMeta(emptyUsers).name, "Array[User]");
  assert.equal(JSON.stringify(emptyUsers), "[]");

  const ok = userDesc.constructors[0].construct(["Ada", 36]);
  assert.equal(isEnumTag(ok, "Result", "Ok"), true);
  const bad = userDesc.constructors[0].construct(["Ada", "not-a-number"]);
  assert.equal(isEnumTag(bad, "Result", "Err"), true);
});

test("FromJs / ToJs validates runtime shapes, isolates JS mutations, and handles cyclic graphs", () => {
  const arrDesc = makeArrayDesc(DESC_NUMBER);
  const jsArr: unknown[] = [1, 2, 3];
  const converted = splFromJs<number[]>(arrDesc, jsArr);
  assert.equal(isEnumTag(converted, "Result", "Ok"), true);
  const splArr = converted._values![0] as number[];

  // External JS mutation does NOT corrupt SPL array
  jsArr.push("evil");
  assert.deepEqual(splArr, [1, 2, 3]);

  // Rejects undefined and NaN
  assert.equal(isEnumTag(splFromJs(DESC_NUMBER, undefined), "Result", "Err"), true);
  assert.equal(isEnumTag(splFromJs(DESC_NUMBER, Number.NaN), "Result", "Err"), true);

  // Cyclic graph round-trip without stack overflow
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  const fromCyclic = splFromJs<unknown[]>(makeArrayDesc(DESC_OBJECT), cyclic);
  assert.equal(isEnumTag(fromCyclic, "Result", "Ok"), true);
  const cloned = fromCyclic._values![0] as unknown[];
  assert.equal(cloned[0], cloned);
  const backToJs = splToJs(cloned) as unknown[];
  assert.equal(backToJs[0], backToJs);
  assert.notEqual(backToJs, cloned);
});

test("exported pub fn boundary wrapper blocks untrusted JS arguments", () => {
  const wrapped = splExportWrap("add", [DESC_NUMBER, DESC_NUMBER], false, (a, b) => splAdd(a, b));
  assert.equal(wrapped(2, 3), 5);
  assert.throws(() => wrapped("hack", 3), (e: unknown) => e instanceof SplFfiError);
  assert.throws(() => wrapped(undefined, 3), (e: unknown) => e instanceof SplFfiError);
});

test("denied test fx blocks unmocked effects and with_effects overrides locally", () => {
  const denied = createDeniedTestFx();
  assert.throws(() => denied.clock!.now_ms(), (e: unknown) => e instanceof SplTrap && e.code === "UnmockedEffect");

  const result = splWithEffects(denied, { clock: { now_ms: () => 12345 } }, (fx) => fx.clock!.now_ms());
  assert.equal(result, 12345);
  assert.throws(() => denied.clock!.now_ms(), (e: unknown) => e instanceof SplTrap && e.code === "UnmockedEffect");
});

test("structural equality works on ADTs and records", () => {
  assert.equal(splEq(Some(1), Some(1)), true);
  assert.equal(splEq(Some(1), Some(2)), false);
  assert.equal(splEq(None, None), true);
});
