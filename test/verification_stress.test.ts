import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SplFfiError,
  SplTrap,
  auditLinkedPackage,
  compileAndLoad,
  compileAndLoadWasm,
  createDefaultFx,
  formatVerifyReport,
  isEnumTag,
  linkAndCheckPackage,
  verify,
} from "../src/index.js";

test("Sprint 17 (V9 & V10): Explicit Heap catches self-transfer aliasing bug and proves transfer with !ref_eq + call-site framing", () => {
  // Missing `!ref_eq(from, to)` MUST FAIL with aliasing counterexample!
  const buggyTransfer = `
    module ledger_bug;

    pub struct Account {
      balance: bigint,
      invariant self.balance >= 0n,
    }

    impl Account {
      pub fn debit(self, amt: bigint) -> Null
        requires (amt > 0n) and (self.balance >= amt)
        modifies self
        ensures self.balance == (old(self.balance) - amt)
      {
        self.balance = self.balance - amt;
        null
      }

      pub fn credit(self, amt: bigint) -> Null
        requires amt > 0n
        modifies self
        ensures self.balance == (old(self.balance) + amt)
      {
        self.balance = self.balance + amt;
        null
      }
    }

    pub fn transfer_buggy(from: Account, to: Account, amt: bigint) -> Null
      requires (amt > 0n) and (from.balance >= amt)
      modifies from, to
      ensures from.balance == (old(from.balance) - amt)
      ensures to.balance == (old(to.balance) + amt)
    {
      from.debit(amt);
      to.credit(amt);
      null
    }
  `;

  const rBug = verify(buggyTransfer, { mode: "deductive", solver: "builtin" });
  assert.equal(rBug.ok, false);
  const transferFail = rBug.results.find((r) => r.fnName === "transfer_buggy" && r.status === "FAILED");
  assert.ok(transferFail, "transfer_buggy must fail without !ref_eq(from, to)");
  const aliasEntry = transferFail!.counterexample?.find((c) => c.aliases !== undefined);
  assert.ok(aliasEntry, `Expected aliasing counterexample, got: ${JSON.stringify(transferFail!.counterexample)}`);

  // Fixed transfer WITH `!ref_eq(from, to)` + caller proving untouched `treasury` via call-site frame axiom!
  const fixedTransfer = `
    module ledger_ok;

    pub struct Account {
      balance: bigint,
      invariant self.balance >= 0n,
    }

    impl Account {
      pub fn debit(self, amt: bigint) -> Null
        requires (amt > 0n) and (self.balance >= amt)
        modifies self
        ensures self.balance == (old(self.balance) - amt)
      {
        self.balance = self.balance - amt;
        null
      }

      pub fn credit(self, amt: bigint) -> Null
        requires amt > 0n
        modifies self
        ensures self.balance == (old(self.balance) + amt)
      {
        self.balance = self.balance + amt;
        null
      }
    }

    pub fn transfer(from: Account, to: Account, amt: bigint) -> Null
      requires (amt > 0n) and (from.balance >= amt) and (!ref_eq(from, to))
      modifies from, to
      ensures from.balance == (old(from.balance) - amt)
      ensures to.balance == (old(to.balance) + amt)
      ensures (from.balance + to.balance) == (old(from.balance) + old(to.balance))
    {
      from.debit(amt);
      to.credit(amt);
      null
    }

    pub fn pay_fee(alice: Account, bob: Account, treasury: Account) -> Null
      requires (alice.balance >= 10n) and (!ref_eq(alice, bob)) and (!ref_eq(alice, treasury)) and (!ref_eq(bob, treasury))
      modifies alice, bob
      ensures treasury.balance == old(treasury.balance)
    {
      transfer(alice, bob, 10n)
    }
  `;

  const rOk = verify(fixedTransfer, { mode: "deductive", solver: "builtin" });
  assert.equal(rOk.ok, true, formatVerifyReport(rOk));

  // V10: Mutating an object NOT listed in `modifies` fails E_VERIFY_MODIFIES!
  const badFrame = verify(
    `
    pub struct Boxed { v: bigint }
    pub fn sneaky(a: Boxed, b: Boxed) -> Null
      requires !ref_eq(a, b)
      modifies a
    {
      b.v = 1n;
      null
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(badFrame.ok, false);
  assert.ok(badFrame.results.some((r) => r.code === "E_VERIFY_MODIFIES" && r.status === "FAILED"));
});

test("Sprint 17 (V6, V7, V8): Visible-state re-entrancy, recursive spec termination, and spec well-definedness", () => {
  // V6: Calling another function inside `impl Self` while invariant is temporarily broken fails E_VERIFY_INVARIANT_REENTRANT!
  const reentrantBug = verify(
    `
    fn noop() -> Null { null }

    pub struct Account {
      balance: bigint,
      invariant self.balance >= 0n,
    }

    impl Account {
      pub fn broken_reentrant(self) -> Null
        modifies self
      {
        self.balance = -5n;
        noop();
        self.balance = 10n;
        null
      }
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(reentrantBug.ok, false);
  assert.ok(reentrantBug.results.some((r) => r.code === "E_VERIFY_INVARIANT_REENTRANT" && r.status === "FAILED"));

  // V7: Recursive function referenced inside a contract without `decreases` is rejected (E_SPEC_NON_TERMINATING)
  const nonTermSpec = verify(
    `
    fn bad_rec(n: bigint) -> bigint {
      bad_rec(n) + 1n
    }

    pub fn caller(x: bigint) -> bigint
      ensures result == bad_rec(x)
    {
      x
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(nonTermSpec.ok, false);
  assert.ok(nonTermSpec.results.some((r) => r.code === "E_SPEC_NON_TERMINATING" && r.status === "FAILED"));

  // Valid recursive function WITH `decreases` proves termination cleanly!
  const termOk = verify(
    `
    pub fn sum_down(n: bigint) -> bigint
      requires n >= 0n
      decreases n
      ensures result >= 0n
    {
      if n == 0n {
        0n
      } else {
        n + sum_down(n - 1n)
      }
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(termOk.ok, true, formatVerifyReport(termOk));

  // V8: Unguarded division inside `requires` fails E_SPEC_WELL_DEFINED; guarded passes!
  const badSpec = verify(
    `
    pub fn f(a: bigint, b: bigint) -> bigint
      requires (a / b) > 0n
      ensures true
    { a }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(badSpec.ok, false);
  assert.ok(badSpec.results.some((r) => r.code === "E_SPEC_WELL_DEFINED" && r.status === "FAILED"));

  const guardedSpec = verify(
    `
    pub fn f(a: bigint, b: bigint) -> bigint
      requires (b != 0n) and ((a / b) > 0n)
      ensures true
    { a }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(guardedSpec.ok, true, formatVerifyReport(guardedSpec));
});

test("Sprint 17: Deductive while-loop invariants, decreases, and bounded quantifiers", () => {
  const src = `
    module loops_and_quant;

    pub fn sum_to_n(n: bigint) -> bigint
      requires n >= 0n
      ensures result >= 0n
    {
      let i = 0n;
      let acc = 0n;
      while i < n
        invariant (i >= 0n) and (i <= n)
        invariant acc >= 0n
        decreases n - i
      {
        acc = acc + i;
        i = i + 1n;
      }
      acc
    }

    pub fn check_quant_proved(xs: ReadonlyArray[bigint]) -> boolean
      requires forall x in xs => x >= 0n
      ensures result == true
    {
      forall x in xs => x >= 0n
    }
  `;

  const r = verify(src, { mode: "deductive", solver: "builtin" });
  assert.equal(r.ok, true, formatVerifyReport(r));

  // Failing loop invariant preservation is caught!
  const badLoop = verify(
    `
    pub fn bad_loop(n: bigint) -> bigint
      requires n >= 0n
      ensures result >= 0n
    {
      let i = 0n;
      while i < n
        invariant i >= 0n
        decreases n - i
      {
        i = i - 1n;
      }
      i
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(badLoop.ok, false);
  assert.ok(badLoop.results.some((x) => x.code === "E_VERIFY_DECREASES" && x.status === "FAILED"));
});

test("Sprint 18 (V15): Trait behavioral subtyping (LSP) verifies valid impls and rejects pre/post/frame violations", () => {
  const validLsp = verify(
    `
    trait Counter {
      fn step(self, n: bigint) -> bigint
        requires n >= 0n
        ensures result >= n;
    }

    pub readonly struct FastCounter { bias: bigint, invariant self.bias >= 0n }

    impl Counter for FastCounter {
      fn step(self, n: bigint) -> bigint
        requires n >= -10n
        ensures result >= (n + self.bias)
      {
        n + self.bias
      }
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(validLsp.ok, true, formatVerifyReport(validLsp));

  // Strengthening precondition violates LSP!
  const badPre = verify(
    `
    trait Counter {
      fn step(self, n: bigint) -> bigint
        requires n >= 0n
        ensures result >= 0n;
    }

    pub readonly struct StrictCounter { id: bigint }

    impl Counter for StrictCounter {
      fn step(self, n: bigint) -> bigint
        requires n >= 10n
        ensures result >= 0n
      {
        n
      }
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(badPre.ok, false);
  assert.ok(badPre.results.some((r) => r.code === "E_VERIFY_TRAIT_LSP_PRE" && r.status === "FAILED"));

  // Weakening postcondition violates LSP!
  const badPost = verify(
    `
    trait Counter {
      fn step(self, n: bigint) -> bigint
        requires n >= 0n
        ensures result >= 10n;
    }

    pub readonly struct WeakCounter { id: bigint }

    impl Counter for WeakCounter {
      fn step(self, n: bigint) -> bigint
        requires n >= 0n
        ensures result >= 0n
      {
        n
      }
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(badPost.ok, false);
  assert.ok(badPost.results.some((r) => r.code === "E_VERIFY_TRAIT_LSP_POST" && r.status === "FAILED"));
});

test("Sprint 18 (V13 & V14): extern fn & effect `ensures` and FromJs struct invariants enforced at runtime on JS & WasmGC", async () => {
  const src = `
    module boundary_contracts;

    pub struct PositiveBox {
      val: bigint,
      invariant self.val > 0n,
    }

    effect PortSource {
      fn get_port() -> number
        ensures (result >= 1) and (result <= 65535);
    }

    extern fn raw_port() -> number = "rawPort"
      ensures (result >= 1) and (result <= 65535);

    pub fn read_extern_port() -> Result[number, Error] {
      raw_port()
    }

    pub fn read_effect_port() -> number {
      PortSource.get_port()
    }

    pub fn accept_box(b: PositiveBox) -> bigint {
      b.val
    }
  `;

  const jsMod = compileAndLoad(src);
  const wasmGood = await compileAndLoadWasm(src, { rawPort: () => 8080 });
  const wasmBad = await compileAndLoadWasm(src, { rawPort: () => 99999 });

  // 1. FromJs rejects invalid struct invariant on pub fn boundary (V14)
  assert.equal(jsMod.exports.accept_box({ val: 5n }), 5n);
  assert.throws(
    () => jsMod.exports.accept_box({ val: 0n }),
    (e: unknown) => e instanceof SplFfiError && e.code === "InvariantViolation"
  );
  assert.equal(wasmGood.exports.accept_box({ val: 5n }), 5n);
  assert.throws(
    () => wasmGood.exports.accept_box({ val: 0n }),
    (e: unknown) => e instanceof SplFfiError && e.code === "InvariantViolation"
  );

  // 2. extern fn `ensures` runtime check (V13)
  const goodFx = { ...createDefaultFx(), ffi: { rawPort: () => 8080 }, PortSource: { get_port: () => 443 } };
  const badFx = { ...createDefaultFx(), ffi: { rawPort: () => 99999 }, PortSource: { get_port: () => 0 } };

  const jsExtOk = jsMod.internal.read_extern_port(goodFx);
  assert.ok(isEnumTag(jsExtOk, "Result", "Ok"));
  const jsExtBad = jsMod.internal.read_extern_port(badFx);
  assert.ok(isEnumTag(jsExtBad, "Result", "Err"));

  const wExtOk = wasmGood.internal.read_extern_port(goodFx);
  assert.ok(isEnumTag(wExtOk, "Result", "Ok"));
  const wExtBad = wasmBad.internal.read_extern_port(badFx);
  assert.ok(isEnumTag(wExtBad, "Result", "Err"));

  // 3. effect `ensures` runtime check (V13)
  assert.equal(jsMod.internal.read_effect_port(goodFx), 443);
  assert.throws(
    () => jsMod.internal.read_effect_port(badFx),
    (e: unknown) => e instanceof SplTrap && e.code === "ContractViolation"
  );
  assert.equal(wasmGood.internal.read_effect_port(goodFx), 443);
  assert.throws(
    () => wasmGood.internal.read_effect_port(badFx),
    (e: unknown) => e instanceof SplTrap && e.code === "ContractViolation"
  );
});

test("Sprint 18 (V17): assume(...) marks PROVED_WITH_ASSUMPTIONS, fails --strict, and surfaces in spl audit", async () => {
  const src = `
    module assume_audit;

    pub fn risky(x: bigint) -> bigint
      ensures result > 0n
    {
      assume(x > 0n);
      x
    }
  `;

  const rNonStrict = verify(src, { mode: "deductive", solver: "builtin", strict: false });
  assert.equal(rNonStrict.ok, true);
  assert.equal(rNonStrict.summary.provedWithAssumptions, 1);
  assert.deepEqual(rNonStrict.assumptionsUsedByFn, ["risky"]);

  const rStrict = verify(src, { mode: "deductive", solver: "builtin", strict: true });
  assert.equal(rStrict.ok, false);

  // Verify `spl audit` surfaces `assume(...)`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-audit-assume-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]\nname = "assume_pkg"\nversion = "0.1.0"\nkind = "lib"\n`,
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "lib.spl"), src, "utf8");
    const linked = await linkAndCheckPackage(tmpDir);
    const audit = auditLinkedPackage(linked);
    assert.ok(audit.assumptions.some((a) => a.includes("risky")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
