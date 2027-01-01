import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "../src/parser.js";
import { SplCompileError } from "../src/ast.js";

test("parses module, struct, enum, trait, impl, match, template string, and block expressions", () => {
  const src = `
    module orders;

    import std::fs;

    struct Order {
      id: string,
      total: number,
    }

    enum PaymentStatus {
      Pending,
      Paid(number),
      Failed { reason: string },
    }

    trait Summarizable {
      fn summary(self) -> string;
    }

    impl Summarizable for Order {
      fn summary(self) -> string {
        \`Order \${self.id}: \${self.total.to[string]()}\`
      }
    }

    pub fn describe(status: PaymentStatus) -> string {
      match status {
        PaymentStatus::Pending => "pending",
        PaymentStatus::Paid(amount) => \`paid \${amount.to[string]()}\`,
        PaymentStatus::Failed { reason } => \`failed: \${reason}\`,
      }
    }
  `;
  const prog = parse(src);
  assert.equal(prog.moduleName, "orders");
  assert.equal(prog.imports.length, 1);
  assert.equal(prog.decls.length, 5);
  assert.equal(prog.decls[0].kind, "struct");
  assert.equal(prog.decls[1].kind, "enum");
  assert.equal(prog.decls[2].kind, "trait");
  assert.equal(prog.decls[3].kind, "impl");
  assert.equal(prog.decls[4].kind, "fn");
});

test("enforces Pony/Pyret flat binary operator rules (§3.3)", () => {
  // Mixing distinct operators without parens fails
  assert.throws(
    () => parse("fn f() -> number { 1 + 2 * 3 }"),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics[0].code === "E_FLAT_OP"
  );
  assert.throws(
    () => parse("fn f(a: number, b: number, c: number) -> boolean { a + b == c }"),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics[0].code === "E_FLAT_OP"
  );
  assert.throws(
    () => parse("fn f(x: number, y: number) -> boolean { x < 10 and y > 0 }"),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics[0].code === "E_FLAT_OP"
  );
  // Chaining comparisons fails
  assert.throws(
    () => parse("fn f(a: number, b: number, c: number) -> boolean { a < b < c }"),
    (err: unknown) => err instanceof SplCompileError && err.diagnostics[0].code === "E_FLAT_OP"
  );
  // Same associative op chains left-to-right; parenthesized mixing succeeds; unary binds tighter
  const ok = parse(`
    fn ok(a: number, b: number, c: number) -> boolean {
      let s = a + b + c;
      let u = -a + -b;
      let m = 1 + (2 * 3);
      (s > m) and (u < 0)
    }
  `);
  assert.equal(ok.decls.length, 1);
});

test("parses effect declarations, effect caps, with_effects, and test blocks", () => {
  const prog = parse(`
    async effect RemoteDb {
      fn query(sql: string) -> string;
    }

    pub fn load(id: string) -[fs, RemoteDb]-> string {
      id
    }

    test "mocked" {
      with_effects {
        clock: { now_ms: () => 42 },
      } {
        let t = 1;
        t
      }
    }
  `);
  assert.equal(prog.decls.length, 3);
  assert.equal(prog.decls[0].kind, "effect");
  if (prog.decls[0].kind === "effect") assert.equal(prog.decls[0].isAsync, true);
  assert.equal(prog.decls[1].kind, "fn");
  if (prog.decls[1].kind === "fn") assert.deepEqual(prog.decls[1].effectCap, ["fs", "RemoteDb"]);
  assert.equal(prog.decls[2].kind, "test");
});

test("parses structural row types, unions, intersections, and function types", () => {
  const prog = parse(`
    type Named = { readonly name: string, mut score: number, .. };
    type NumOrStr = number | string;
    type Mapper = (number) -[fs]-> string;
  `);
  assert.equal(prog.decls.length, 3);
});
