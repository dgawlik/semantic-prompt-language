import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "../src/parser.js";
import { checkProgram } from "../src/checker.js";
import { SplCompileError } from "../src/ast.js";

function checkOk(src: string) {
  return checkProgram(parse(src));
}

function checkErr(src: string, expectedCode?: string) {
  assert.throws(
    () => checkProgram(parse(src)),
    (err: unknown) => {
      if (!(err instanceof SplCompileError)) return false;
      if (expectedCode) {
        return err.diagnostics.some((d) => d.code === expectedCode);
      }
      return true;
    },
    `Expected compile error${expectedCode ? ` (${expectedCode})` : ""} for:\n${src}`
  );
}

test("accepts Algebraic Subtyping lattice: Object top, Never bottom, interfaces, and row polymorphism", () => {
  const checked = checkOk(`
    struct User {
      name: string,
      score: number,
    }

    fn take_object(x: Object) -> string {
      x.type_name()
    }

    fn take_numeric(n: Numeric) -> boolean {
      n.is_zero()
    }

    fn read_name(r: { readonly name: Object, .. }) -> Object {
      r.name
    }

    fn bump_score(r: { mut score: number, .. }) -> number {
      r.score = r.score + 1;
      r.score
    }

    pub fn demo() -> string {
      let u = User { name: "Ada", score: 10 };
      let _o = take_object(42);
      let _n = take_numeric(10n);
      let _r = read_name(u);
      let _s = bump_score(u);
      u.name
    }
  `);
  assert.equal(checked.functions.get("demo")?.inferredEffects.size, 0);
});

test("rejects mutable Array covariance and mutable field covariance (§2.5)", () => {
  // Array[number] is NOT a subtype of Array[Object]
  checkErr(
    `
    fn bad() -> Array[Object] {
      let nums: Array[number] = [1, 2, 3];
      nums
    }
    `,
    "E_TYPE"
  );

  // Mutable field { mut score: number } is NOT a subtype of { mut score: Object }
  checkErr(
    `
    struct User { score: number }
    fn corrupt(r: { mut score: Object, .. }) -> Null {
      r.score = "hacked";
    }
    fn bad() -> Null {
      let u = User { score: 10 };
      corrupt(u);
    }
    `,
    "E_TYPE"
  );
});

test("enforces nominal struct isolation and closed shapes (§2.4)", () => {
  checkErr(
    `
    struct User { name: string }
    struct Admin { name: string }
    fn need_user(u: User) -> string { u.name }
    fn bad() -> string {
      let a = Admin { name: "root" };
      need_user(a)
    }
    `,
    "E_TYPE"
  );
});

test("enforces HM Value Restriction on mutable allocations (§2.5)", () => {
  // let xs = []; xs.push(1); let s: Option[string] = xs[0]; -> MUST FAIL
  checkErr(
    `
    fn bad() -> Option[string] {
      let xs = [];
      xs.push(1);
      xs[0]
    }
    `,
    "E_TYPE"
  );
});

test("rejects unguarded cyclic type aliases while allowing isorecursive nominal types (§2.5)", () => {
  checkErr("type Loop = Loop;", "E_CYCLIC_ALIAS");

  checkOk(`
    struct Node {
      value: number,
      next: Option[Node],
    }
    enum Expr {
      Lit(number),
      Add(Expr, Expr),
    }
    fn leaf(n: number) -> Node {
      Node { value: n, next: None }
    }
  `);
});

test("enforces trait coherence, sealed builtin impls, orphan rules, and Ord: Eq (§3.1, §3.3)", () => {
  // Cannot override Add for builtin number
  checkErr(
    `
    impl Add for number {
      fn add(self, other: number) -> number { self }
    }
    `,
    "E_SEALED_IMPL"
  );

  // Duplicate impl rejected
  checkErr(
    `
    struct Vec2 { x: number, y: number }
    impl Eq for Vec2 { fn eq(self, other: Vec2) -> boolean { true } }
    impl Eq for Vec2 { fn eq(self, other: Vec2) -> boolean { false } }
    `,
    "E_DUPLICATE_IMPL"
  );

  // Ord without Eq rejected
  checkErr(
    `
    struct Score { v: number }
    impl Ord for Score { fn cmp(self, other: Score) -> Ordering { Ordering::Equal } }
    `,
    "E_MISSING_SUPERTRAIT"
  );
});

test("rejects binary operators on un-narrowed union types (§3.1)", () => {
  checkErr(
    `
    fn bad(a: number | string, b: number | string) -> Object {
      a + b
    }
    `,
    "E_UNION_BINARY_OP"
  );
});

test("enforces exhaustive pattern matching, guard exclusion, and unreachable arm errors (§4.4)", () => {
  // Missing variant
  checkErr(
    `
    enum Color { Red, Green, Blue }
    fn bad(c: Color) -> number {
      match c {
        Color::Red => 1,
        Color::Green => 2,
      }
    }
    `,
    "E_NON_EXHAUSTIVE"
  );

  // Guarded arm does NOT count toward exhaustiveness
  checkErr(
    `
    fn bad(x: number) -> number {
      match x {
        n if n > 0 => n,
      }
    }
    `,
    "E_NON_EXHAUSTIVE"
  );

  // Unreachable arm
  checkErr(
    `
    fn bad(b: boolean) -> number {
      match b {
        true => 1,
        false => 0,
        _ => 2,
      }
    }
    `,
    "E_UNREACHABLE_ARM"
  );

  // Exhaustive union match succeeds
  checkOk(`
    fn ok(x: number | string | Null) -> string {
      match x {
        n: number => n.to[string](),
        s: string => s,
        null => "empty",
      }
    }
  `);
});

test("enforces UFCS priority and ambiguity errors (§4.3)", () => {
  checkErr(
    `
    struct Item { id: number }
    trait A { fn tag(self) -> string; }
    trait B { fn tag(self) -> string; }
    impl A for Item { fn tag(self) -> string { "a" } }
    impl B for Item { fn tag(self) -> string { "b" } }
    fn bad(i: Item) -> string {
      i.tag()
    }
    `,
    "E_AMBIGUOUS_METHOD"
  );

  // Free fn UFCS works when no method matches
  checkOk(`
    fn double(n: number) -> number { n * 2 }
    fn run() -> number { 21.double() }
  `);
});

test("infers transitive effects, auto-async classification, pub fn caps, and test unmocked-effect denial (§5)", () => {
  const checked = checkOk(`
    fn helper(p: string) {
      fs.read_file(p)
    }

    pub fn load(p: string) -[fs]-> Result[string, Error] {
      helper(p)
    }

    test "mocked fs" {
      with_effects {
        fs: { read_file: (p: string) => Ok("hello") },
      } {
        let _r = load("/a.txt");
      }
    }
  `);
  assert.equal(checked.functions.get("helper")?.inferredEffects.has("fs"), true);
  assert.equal(checked.functions.get("helper")?.isAsync, true);
  assert.equal(checked.functions.get("load")?.isAsync, true);

  // Exceeding declared effect cap fails
  checkErr(
    `
    pub fn pure_fn(p: string) -[]-> Result[string, Error] {
      fs.read_file(p)
    }
    `,
    "E_EFFECT_EXCEEDED"
  );

  // Unmocked effect inside test fails
  checkErr(
    `
    test "unmocked" {
      let _t = clock.now_ms();
    }
    `,
    "E_UNMOCKED_TEST_EFFECT"
  );
});
