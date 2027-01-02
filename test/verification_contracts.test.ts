import test from "node:test";
import assert from "node:assert/strict";
import {
  SplCompileError,
  SplFfiError,
  SplTrap,
  check,
  compileAndLoad,
  compileAndLoadWasm,
  isEnumTag,
} from "../src/index.js";

function expectCompileError(src: string, code: string): void {
  assert.throws(
    () => check(src),
    (err: unknown) => {
      assert.ok(err instanceof SplCompileError, `Expected SplCompileError(${code}), got ${String(err)}`);
      assert.ok(
        err.diagnostics.some((d) => d.code === code),
        `Expected diagnostic '${code}', got: ${err.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ")}`
      );
      return true;
    }
  );
}

test("Sprint 14: zero-breaking contextual contract keywords (result, invariant field, forall/requires vars)", async () => {
  const src = `
    module compat_test;

    pub struct Legacy {
      invariant: boolean,
      result: number,
    }

    pub fn legacy_fn(requires: number, ensures: number) -> number {
      let result = requires + ensures;
      let forall = 10;
      let obj = Legacy { invariant: true, result: result + forall };
      if obj.invariant { obj.result } else { 0 }
    }
  `;

  const jsMod = compileAndLoad(src);
  assert.equal(jsMod.exports.legacy_fn(2, 3), 15);

  const wasmMod = await compileAndLoadWasm(src);
  assert.equal(wasmMod.exports.legacy_fn(2, 3), 15);
});

test("Sprint 14: deeply immutable readonly struct, copy-update ..base, and covariant ReadonlyArray[T] on JS & WasmGC", async () => {
  const src = `
    module immutable_domain;

    pub readonly struct LineItem {
      label: string,
      cents: bigint,
    }

    pub readonly struct Invoice {
      id: string,
      items: ReadonlyArray[LineItem],
      discount: bigint,
    }

    fn read_id(x: { readonly id: string, .. }) -> string {
      x.id
    }

    fn accept_objects(xs: ReadonlyArray[Object]) -> number {
      xs.len()
    }

    pub fn build_and_update() -> (string, bigint, number, number) {
      let raw = [
        LineItem { label: "A", cents: 100n },
        LineItem { label: "B", cents: 250n },
      ];
      let frozen = raw.freeze();
      // Mutating original Array must NOT alter the frozen ReadonlyArray snapshot!
      raw.push(LineItem { label: "C", cents: 999n });

      let inv1 = Invoice { id: "INV-1", items: frozen, discount: 50n };
      let inv2 = Invoice { ..inv1, discount: 25n };

      let total = inv2.items.reduce(0n, (acc, it) => acc + it.cents) - inv2.discount;
      let cov_len = accept_objects(inv2.items);
      (read_id(inv2), total, inv2.items.len(), cov_len)
    }
  `;

  const jsMod = compileAndLoad(src);
  assert.deepEqual(jsMod.exports.build_and_update(), ["INV-1", 325n, 2, 2]);

  const wasmMod = await compileAndLoadWasm(src);
  assert.deepEqual(wasmMod.exports.build_and_update(), ["INV-1", 325n, 2, 2]);
});

test("Sprint 14: static rejections for readonly struct, ReadonlyArray, and invariant field encapsulation", () => {
  // Mutable field inside readonly struct
  expectCompileError(
    `
    readonly struct Bad {
      items: Array[number],
    }
    `,
    "E_MUTABLE_IN_READONLY_STRUCT"
  );

  // Generic readonly struct instantiated with mutable type
  expectCompileError(
    `
    readonly struct Box[T] { val: T }
    fn f() {
      let b = Box { val: [1, 2] };
    }
    `,
    "E_MUTABLE_IN_READONLY_STRUCT"
  );

  // Writing to readonly struct field
  expectCompileError(
    `
    readonly struct Point { x: number, y: number }
    fn f(p: Point) {
      p.x = 10;
    }
    `,
    "E_READONLY_FIELD_WRITE"
  );

  // Passing readonly struct to mutable row constraint
  expectCompileError(
    `
    readonly struct Point { x: number, y: number }
    fn mut_x(r: { mut x: number, .. }) { r.x = 1; }
    fn f(p: Point) { mut_x(p); }
    `,
    "E_READONLY_FIELD_WRITE"
  );

  // Writing to ReadonlyArray index
  expectCompileError(
    `
    fn f(xs: ReadonlyArray[number]) {
      xs[0] = 5;
    }
    `,
    "E_READONLY_INDEX_WRITE"
  );

  // External write to invariant-protected field of mutable struct
  expectCompileError(
    `
    struct Account {
      balance: bigint,
      invariant self.balance >= 0n,
    }
    fn hack(a: Account) {
      a.balance = -10n;
    }
    `,
    "E_INVARIANT_FIELD_WRITE"
  );

  // Passing invariant-bearing struct to `{ mut balance: bigint, .. }` row
  expectCompileError(
    `
    struct Account {
      balance: bigint,
      invariant self.balance >= 0n,
    }
    fn reset(r: { mut balance: bigint, .. }) {
      r.balance = -1n;
    }
    fn hack(a: Account) {
      reset(a);
    }
    `,
    "E_INVARIANT_ROW_MUTATION"
  );
});

test("Sprint 14: contract static checks (purity, mutation, old(), result shadowing, modifies immutable)", () => {
  // Effectful spec
  expectCompileError(
    `
    fn f(x: number) -> number
      requires clock.now_ms() > 0
    { x }
    `,
    "E_EFFECTFUL_SPEC"
  );

  // Mutating spec
  expectCompileError(
    `
    fn f(xs: Array[number]) -> number
      requires { xs.push(1); true }
    { 0 }
    `,
    "E_MUTATING_SPEC"
  );

  // old() outside ensures/loop invariant
  expectCompileError(
    `
    fn f(x: number) -> number
      requires old(x) > 0
    { x }
    `,
    "E_OLD_OUTSIDE_SPEC"
  );

  // Nested old(old(...))
  expectCompileError(
    `
    fn f(x: number) -> number
      ensures old(old(x)) == x
    { x }
    `,
    "E_NESTED_OLD"
  );

  // Parameter named `result` shadowing implicit `ensures` binder
  expectCompileError(
    `
    fn f(result: number) -> number
      ensures result >= 0
    { result }
    `,
    "E_CONTRACT_RESULT_SHADOWED"
  );

  // Explicit binder solves shadowing cleanly
  const okChecked = check(`
    fn f(result: number) -> number
      ensures (r) => r == result
    { result }
  `);
  assert.ok(okChecked.functions.has("f"));

  // modifies on immutable target
  expectCompileError(
    `
    readonly struct R { x: bigint }
    fn f(r: R)
      modifies r
    {}
    `,
    "E_MODIFIES_IMMUTABLE"
  );
});

test("Sprint 14: runtime boundary enforcement (pub fn requires, struct invariant, construct, quantifiers, assert/assume) on JS & WasmGC", async () => {
  const src = `
    module contracts_runtime;

    pub struct Account {
      balance: bigint,
      invariant self.balance >= 0n,
    }

    impl Account {
      pub fn deposit(self, amt: bigint) -> bigint
        requires amt > 0n
        modifies self
        ensures self.balance == (old(self.balance) + amt)
      {
        self.balance = self.balance + amt;
        self.balance
      }
    }

    pub fn safe_div(a: bigint, b: bigint) -> bigint
      requires b != 0n
    {
      a / b
    }

    pub fn make_account(initial: bigint) -> Account {
      Account { balance: initial }
    }

    pub fn check_all_pos(xs: Array[bigint]) -> boolean {
      forall x in xs => x > 0n
    }

    pub fn check_any_even(n: number) -> boolean {
      exists i in range(1, n) => (i % 2) == 0
    }

    pub fn trigger_assert(ok: boolean) -> Null {
      assert(ok);
      null
    }

    pub fn trigger_assume(ok: boolean) -> Null {
      assume(ok);
      null
    }

    pub fn reflect_construct(val: bigint) -> boolean {
      let info = meta[Account]();
      let res = info.construct([val]);
      res.is_ok()
    }
  `;

  const checked = check(src);
  assert.equal(checked.functions.get("trigger_assume")?.usesAssume, true);
  assert.equal(checked.functions.get("safe_div")?.usesAssume, undefined);

  const jsMod = compileAndLoad(src);
  const wasmMod = await compileAndLoadWasm(src);

  for (const [label, mod] of [
    ["JS", jsMod],
    ["WasmGC", wasmMod],
  ] as const) {
    assert.equal(mod.exports.safe_div(10n, 2n), 5n, `${label}: safe_div valid`);
    assert.throws(
      () => mod.exports.safe_div(10n, 0n),
      (e: unknown) => e instanceof SplFfiError && e.code === "ContractViolation",
      `${label}: pub fn requires throws SplFfiError(ContractViolation)`
    );

    assert.deepEqual(mod.exports.make_account(100n), { balance: 100n }, `${label}: valid Account`);
    assert.throws(
      () => mod.exports.make_account(-5n),
      (e: unknown) => e instanceof SplTrap && e.code === "ContractViolation",
      `${label}: invalid Account construction traps`
    );

    assert.equal(mod.exports.check_all_pos([1n, 2n, 3n]), true, `${label}: forall true`);
    assert.equal(mod.exports.check_all_pos([1n, 0n, 3n]), false, `${label}: forall false`);
    assert.equal(mod.exports.check_any_even(5), true, `${label}: exists true`);
    assert.equal(mod.exports.check_any_even(2), false, `${label}: exists false`);

    assert.equal(mod.exports.trigger_assert(true), null, `${label}: assert true`);
    assert.throws(
      () => mod.exports.trigger_assert(false),
      (e: unknown) => e instanceof SplTrap && e.code === "ContractViolation",
      `${label}: assert false traps ContractViolation`
    );
    assert.throws(
      () => mod.exports.trigger_assume(false),
      (e: unknown) => e instanceof SplTrap && e.code === "ContractViolation",
      `${label}: assume false traps ContractViolation`
    );

    assert.equal(mod.exports.reflect_construct(50n), true, `${label}: meta construct valid`);
    assert.equal(mod.exports.reflect_construct(-1n), false, `${label}: meta construct rejects invariant violation`);
  }
});
