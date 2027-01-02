import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  detectExternalSolver,
  formatVerifyReport,
  parseSExprs,
  verify,
} from "../src/index.js";

test("Sprint 15: deductive pure verification proves valid bigint, readonly struct, enum match, and div-by-zero safety", () => {
  const src = `
    module pure_proofs;

    pub readonly struct Point {
      x: bigint,
      y: bigint,
      invariant (self.x >= 0n) and (self.y >= 0n),
    }

    pub enum Sign {
      Neg,
      Zero,
      Pos,
    }

    pub fn abs_bigint(x: bigint) -> bigint
      ensures result >= 0n
    {
      if x < 0n {
        -x
      } else {
        x
      }
    }

    pub fn safe_div(a: bigint, b: bigint) -> bigint
      requires b != 0n
      ensures true
    {
      a / b
    }

    pub fn move_right(p: Point, dx: bigint) -> Point
      requires dx >= 0n
      ensures (result.x == (p.x + dx)) and (result.y == p.y)
    {
      Point { ..p, x: p.x + dx }
    }

    pub fn sign_value(s: Sign) -> bigint
      ensures (result >= -1n) and (result <= 1n)
    {
      match s {
        Sign::Neg => -1n,
        Sign::Zero => 0n,
        Sign::Pos => 1n,
      }
    }
  `;

  const report = verify(src, { mode: "deductive", solver: "builtin" });
  assert.equal(report.ok, true, formatVerifyReport(report));
  assert.equal(report.summary.failed, 0);
  assert.equal(report.summary.unknown, 0);
  assert.ok(report.summary.proved >= 5);

  // If external z3/cvc5 is installed, also verify with real external SMT solver!
  if (detectExternalSolver()) {
    const extReport = verify(src, { mode: "deductive" });
    assert.equal(extReport.ok, true, formatVerifyReport(extReport));
  }
});

test("Sprint 15: deductive verification catches bugs with concrete counterexamples & emits valid SMT-LIB2", () => {
  const src = `
    module buggy_math;

    pub fn bad_abs(x: bigint) -> bigint
      ensures result >= 0n
    {
      x
    }

    pub fn unchecked_div(a: bigint, b: bigint) -> bigint
      ensures true
    {
      a / b
    }
  `;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-smt-"));
  try {
    const report = verify(src, {
      mode: "deductive",
      solver: "builtin",
      emitSmtDir: tmpDir,
      emitTest: true,
    });
    assert.equal(report.ok, false);

    const absFail = report.results.find((r) => r.fnName === "bad_abs" && r.status === "FAILED");
    assert.ok(absFail, "bad_abs must fail postcondition");
    assert.ok(absFail!.counterexample && absFail!.counterexample.length > 0);
    assert.ok(absFail!.suggestedTest?.includes('test "counterexample:'));

    const divFail = report.results.find((r) => r.fnName === "unchecked_div" && r.code === "E_VERIFY_DIV_BY_ZERO");
    assert.ok(divFail && divFail.status === "FAILED", "unchecked_div must fail div-by-zero VC");
    const bEntry = divFail!.counterexample?.find((c) => c.name === "b");
    assert.equal(bEntry?.value, "0n");

    // Verify emitted SMT-LIB2 files parse cleanly as valid S-expressions
    const smtFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".smt2"));
    assert.ok(smtFiles.length >= 2);
    for (const f of smtFiles) {
      const content = fs.readFileSync(path.join(tmpDir, f), "utf8");
      const forms = parseSExprs(content);
      assert.ok(forms.length >= 3, `Expected valid SMT-LIB2 forms in ${f}`);
      assert.ok(content.includes("(set-logic ALL)"));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Sprint 16: bounded symbolic mode finds loop bugs without invariants and reports UNWIND_EXCEEDED", () => {
  const buggyLoop = `
    module bounded_demo;

    pub fn countdown_bug(n: bigint) -> bigint
      requires (n >= 0n) and (n <= 4n)
      ensures result == 0n
    {
      let cur = n;
      while cur > 1n {
        cur = cur - 1n;
      }
      cur
    }
  `;

  const r1 = verify(buggyLoop, { mode: "bounded", bound: 5, solver: "builtin", emitTest: true });
  assert.equal(r1.ok, false);
  const ensFail = r1.results.find((r) => r.kind === "ensures" && r.status === "FAILED");
  assert.ok(ensFail, "bounded mode should find counterexample n=1..4 leaving cur=1");
  assert.equal(r1.summary.unwindExceeded, 0);

  // Exceeding bound explicitly produces UNWIND_EXCEEDED (never silently PROVED!)
  const r2 = verify(buggyLoop, { mode: "bounded", bound: 2, solver: "builtin", strict: true });
  assert.equal(r2.ok, false);
  assert.ok(r2.summary.unwindExceeded >= 1, "bound=2 with n<=4 must trigger UNWIND_EXCEEDED");
});

test("Sprint 16: two-tier numerics — Safe-Int overflow detection AND IEEE-754 QF_FP rounding/finiteness VCs", () => {
  // Tier 1 Safe-Int: valid bounded integer number arithmetic is PROVED fast
  const safeOk = verify(
    `
    pub fn inc_bounded(n: number) -> number
      requires (n >= 0) and (n <= 1000)
      ensures result == (n + 1)
    {
      n + 1
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(safeOk.ok, true, formatVerifyReport(safeOk));
  assert.ok(safeOk.results.every((r) => r.numberMode === "safe_int"));

  // Tier 1 Safe-Int: unbounded `a + b` triggers safe-int overflow VC!
  const safeOverflow = verify(
    `
    pub fn add_unbounded(a: number, b: number) -> number
      ensures true
    {
      a + b
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(safeOverflow.ok, false);
  assert.ok(safeOverflow.results.some((r) => r.code === "E_VERIFY_SAFE_INT_OVERFLOW" && r.status === "FAILED"));

  // Tier 2 QF_FP: catches IEEE-754 rounding (0.1 + 0.2 != 0.3) and 1e308 + 1e308 NonFiniteNumber trap!
  const fpBugs = verify(
    `
    pub fn bad_fp_rounding() -> boolean
      ensures result == true
    {
      (0.1 + 0.2) == 0.3
    }

    pub fn fp_overflow() -> number
      ensures true
    {
      1e308 + 1e308
    }
    `,
    { mode: "deductive", solver: "builtin" }
  );
  assert.equal(fpBugs.ok, false);
  const roundFail = fpBugs.results.find((r) => r.fnName === "bad_fp_rounding" && r.status === "FAILED");
  assert.ok(roundFail && roundFail.numberMode === "qf_fp", "0.1 + 0.2 == 0.3 must FAIL in QF_FP");
  const ovfFail = fpBugs.results.find((r) => r.fnName === "fp_overflow" && r.code === "E_VERIFY_NON_FINITE" && r.status === "FAILED");
  assert.ok(ovfFail && ovfFail.numberMode === "qf_fp", "1e308 + 1e308 must FAIL NonFiniteNumber VC in QF_FP");
});

test("Sprint 15: CLI `spl verify` exits 0 on proved file and 1 on failing file (--json supported)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-cli-verify-"));
  const cliPath = path.resolve("dist/src/cli.js");
  try {
    const okFile = path.join(tmpDir, "ok.spl");
    fs.writeFileSync(
      okFile,
      `
      module ok_cli;
      pub fn double_pos(x: bigint) -> bigint
        requires x > 0n
        ensures result > x
      {
        x + x
      }
      `,
      "utf8"
    );
    const out = execFileSync(process.execPath, [cliPath, "verify", okFile, "--solver", "builtin", "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.summary.proved >= 1);

    const badFile = path.join(tmpDir, "bad.spl");
    fs.writeFileSync(
      badFile,
      `
      module bad_cli;
      pub fn wrong(x: bigint) -> bigint
        ensures result > x
      {
        x
      }
      `,
      "utf8"
    );
    assert.throws(() => {
      execFileSync(process.execPath, [cliPath, "verify", badFile, "--solver", "builtin"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("examples/12_verified_ledger_app.spl passes spl verify and examples/13_unverified_buggy_ledger.spl fails with 4 counterexamples", () => {
  const okSrc = fs.readFileSync(path.resolve("examples/12_verified_ledger_app.spl"), "utf8");
  const okReport = verify(okSrc, { mode: "deductive", solver: "builtin" });
  assert.equal(okReport.ok, true, formatVerifyReport(okReport));
  assert.equal(okReport.summary.failed, 0);
  assert.ok(okReport.summary.proved >= 10);

  const badSrc = fs.readFileSync(path.resolve("examples/13_unverified_buggy_ledger.spl"), "utf8");
  const badReport = verify(badSrc, { mode: "deductive", solver: "builtin", emitTest: true });
  assert.equal(badReport.ok, false);
  assert.ok(
    badReport.results.some((r) => r.fnName === "transfer_buggy" && r.status === "FAILED" && r.counterexample?.some((c) => c.aliases)),
    "13_unverified_buggy_ledger must catch aliasing bug in transfer_buggy"
  );
  assert.ok(
    badReport.results.some((r) => r.fnName === "split_payout_unchecked" && r.code === "E_VERIFY_DIV_BY_ZERO" && r.status === "FAILED"),
    "13_unverified_buggy_ledger must catch div-by-zero in split_payout_unchecked"
  );
  assert.ok(
    badReport.results.some((r) => r.fnName === "sneaky_fee" && r.code === "E_VERIFY_MODIFIES" && r.status === "FAILED"),
    "13_unverified_buggy_ledger must catch frame violation in sneaky_fee"
  );
  assert.ok(
    badReport.results.some((r) => r.fnName === "float_pennies_match" && r.numberMode === "qf_fp" && r.status === "FAILED"),
    "13_unverified_buggy_ledger must catch IEEE-754 rounding in float_pennies_match"
  );
});
