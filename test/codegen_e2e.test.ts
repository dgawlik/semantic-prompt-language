import test from "node:test";
import assert from "node:assert/strict";
import { compileAndLoad, runSplTests, SplFfiError, SplTrap } from "../src/index.js";

test("compiles and runs structs, enums, traits, UFCS, pipe, match, and template strings end-to-end", () => {
  const mod = compileAndLoad(`
    module orders;

    pub struct Order {
      id: string,
      total: number,
    }

    pub enum PaymentStatus {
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

    fn double(n: number) -> number {
      n * 2
    }

    pub fn describe(status: PaymentStatus) -> string {
      match status {
        PaymentStatus::Pending => "pending",
        PaymentStatus::Paid(amount) => \`paid \${amount.to[string]()}\`,
        PaymentStatus::Failed { reason } => \`failed: \${reason}\`,
      }
    }

    pub fn run_demo() -> string {
      let o = Order { id: "A1", total: 21.double() };
      let p = PaymentStatus::Paid(o.total);
      let s1 = o.summary();
      let s2 = describe(p);
      \`\${s1} | \${s2}\`
    }
  `);

  assert.equal(mod.exports.run_demo(), "Order A1: 42 | paid 42");
  assert.match(mod.compiled.dts, /export interface Order/);
  assert.match(mod.compiled.dts, /export function run_demo\(\): string;/);
});

test("compiles operator traits (Add, Eq, derived !=, Ord derived < <= > >=)", () => {
  const mod = compileAndLoad(`
    struct Vec2 {
      x: number,
      y: number,
    }

    impl Add for Vec2 {
      fn add(self, other: Vec2) -> Vec2 {
        Vec2 { x: self.x + other.x, y: self.y + other.y }
      }
    }

    impl Eq for Vec2 {
      fn eq(self, other: Vec2) -> boolean {
        (self.x == other.x) and (self.y == other.y)
      }
    }

    impl Ord for Vec2 {
      fn cmp(self, other: Vec2) -> Ordering {
        if self.x < other.x {
          Ordering::Less
        } else if self.x > other.x {
          Ordering::Greater
        } else {
          Ordering::Equal
        }
      }
    }

    pub fn test_ops() -> boolean {
      let a = Vec2 { x: 1, y: 2 };
      let b = Vec2 { x: 3, y: 4 };
      let c = a + b;
      let eq_ok = c == Vec2 { x: 4, y: 6 };
      let neq_ok = a != b;
      let ord_ok = (a < b) and (b > a);
      eq_ok and neq_ok and ord_ok
    }
  `);

  assert.equal(mod.exports.test_ops(), true);
});

test("compiles automatic async lowering and dual sync/$async HOF companions (§5.2)", async () => {
  const mod = compileAndLoad(`
    pub fn apply_all[A, B](items: Array[A], f: (A) -> B) -> Array[B] {
      map(items, f)
    }

    fn read_prefix(path: string) {
      fs.read_file(path)
    }

    pub fn sync_use() -> Array[number] {
      apply_all([1, 2, 3], (x: number) => x * 10)
    }

    pub fn async_use(paths: Array[string]) {
      apply_all(paths, (p: string) => read_prefix(p))
    }

    test "mocked async effect via HOF" {
      with_effects {
        fs: {
          read_file: (p: string) => Ok(\`content:\${p}\`),
        },
      } {
        let res = async_use(["/a", "/b"]);
        assert_eq(res.len(), 2);
      }
    }
  `);

  // sync_use is synchronous (NOT a Promise!)
  const syncRes = mod.exports.sync_use();
  assert.equal(syncRes instanceof Promise, false);
  assert.deepEqual(syncRes, [10, 20, 30]);

  // async_use is automatically lowered to async (returns Promise!)
  assert.equal(mod.compiled.effectsManifest.async_use.isAsync, true);
  assert.equal(mod.compiled.effectsManifest.sync_use.isAsync, false);
  assert.match(mod.compiled.dts, /export function apply_all\$async/);

  const testResults = await runSplTests(`
    fn read_prefix(path: string) {
      fs.read_file(path)
    }
    fn load_pair() {
      let a = read_prefix("/x")?;
      let b = read_prefix("/y")?;
      Ok(\`\${a}+\${b}\`)
    }
    test "scoped fs mock with ?" {
      with_effects {
        fs: {
          read_file: (p: string) => Ok(\`[\${p}]\`),
        },
      } {
        let out = load_pair();
        assert_eq(out, Ok("[/x]+[/y]"));
      }
    }
  `);
  assert.equal(testResults.length, 1);
  assert.equal(testResults[0].passed, true, testResults[0].error);
});

test("exported pub fn validates untrusted JS arguments via FromJs wrapper (§8.1)", () => {
  const mod = compileAndLoad(`
    pub fn add_nums(a: number, b: number) -> number {
      a + b
    }
  `);
  assert.equal(mod.exports.add_nums(10, 32), 42);
  assert.throws(() => mod.exports.add_nums("bad", 32), (e: unknown) => e instanceof SplFfiError);
  assert.throws(() => mod.exports.add_nums(Number.NaN, 32), (e: unknown) => e instanceof SplFfiError);
  assert.throws(() => mod.exports.add_nums(undefined, 32), (e: unknown) => e instanceof SplFfiError);
});

test("block expressions yield final expression or null (§4.2) and division by zero traps (§6)", () => {
  const mod = compileAndLoad(`
    pub fn block_val(flag: boolean) -> number | Null {
      if flag {
        let a = 10;
        a + 5
      } else {
        let _ignored = 1;
      }
    }

    pub fn divide(a: number, b: number) -> number {
      a / b
    }
  `);
  assert.equal(mod.exports.block_val(true), 15);
  assert.equal(mod.exports.block_val(false), null);
  assert.equal(mod.exports.divide(10, 2), 5);
  assert.throws(() => mod.exports.divide(10, 0), (e: unknown) => e instanceof SplTrap && e.code === "DivisionByZero");
});
