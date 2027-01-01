import { test } from "node:test";
import * as assert from "node:assert/strict";
import { compileAndLoadWasm, createDeniedTestFx } from "../src/index.js";

test("Sprint 10: WasmGC nominal structs, mutation, row polymorphism, arrays, tuples & nested-null indexing", async () => {
  const src = `
    module composites;

    pub struct Point {
      x: number,
      y: number,
    }

    pub struct NamedPoint {
      label: string,
      x: number,
      y: number,
    }

    fn read_x(p: { readonly x: number, .. }) -> number {
      p.x
    }

    fn bump_x(p: { mut x: number, .. }, dx: number) -> number {
      p.x = p.x + dx;
      p.x
    }

    pub fn run_composites() -> number {
      let p = Point { x: 10, y: 20 };
      let np = NamedPoint { label: "origin", x: 3, y: 4 };
      let rec = { x: 7, tag: "r" };

      let s1 = read_x(p) + read_x(np) + read_x(rec); // 10 + 3 + 7 = 20
      let s2 = bump_x(p, 5) + bump_x(rec, 2);        // 15 + 9 = 24

      let tup = (100, "hi", true);
      let t0 = tup.0;

      let xs: Array[number] = [1, 2, 3];
      xs.push(4);
      let total = 0;
      for v in xs {
        total = total + v;
      }

      // Nested-null indexing (Option[Null] vs None)
      let nulls: Array[Null] = [null];
      let got_null = match nulls[0] {
        Some(null) => 1,
        None => 0,
      };
      let oob = match nulls[5] {
        Some(_) => 0,
        None => 1,
      };

      let set_err = match xs.set(99, 1) {
        Ok(_) => 0,
        Err(_) => 1,
      };

      s1 + s2 + t0 + total + got_null + oob + set_err
    }

    test "composites pass on WasmGC" {
      assert_eq(run_composites(), 157);
    }
  `;

  const mod = await compileAndLoadWasm(src);
  assert.equal(mod.exports.run_composites(), 157);
  await mod.tests[0].run(createDeniedTestFx());
});

test("Sprint 10: WasmGC recursive ADTs, exhaustive match (guards, or-patterns, union narrowing), ? propagation & closures", async () => {
  const src = `
    module adts_and_closures;

    pub enum Expr {
      Num(number),
      Add { left: Expr, right: Expr },
      Neg(Expr),
    }

    pub fn eval_expr(e: Expr) -> number {
      match e {
        Expr::Num(n) => n,
        Expr::Add { left, right } => eval_expr(left) + eval_expr(right),
        Expr::Neg(inner) => -eval_expr(inner),
      }
    }

    pub fn classify(v: number | string | Null) -> string {
      match v {
        n: number if n > 10 => "big",
        0 | 1 => "unit",
        n: number => "small",
        s: string => s.to_upper(),
        null => "empty",
      }
    }

    fn safe_chain(a: number, b: number, c: number) -> Option[number] {
      let q1 = a.checked_div(b)?;
      let q2 = q1.checked_div(c)?;
      Some(q2)
    }

    pub fn closure_counter() -> number {
      let count = 0;
      let inc = (delta: number) => {
        count = count + delta;
        count
      };
      let a = inc(5);
      let b = inc(7);
      let doubled = [1, 2, 3].map((x) => x * 2).filter((x) => x > 2);
      a + b + count + doubled.len()
    }

    test "ADTs, match, ? and closures work on WasmGC" {
      let tree = Expr::Add {
        left: Expr::Num(10),
        right: Expr::Neg(Expr::Num(3)),
      };
      assert_eq(eval_expr(tree), 7);
      assert_eq(classify(20), "big");
      assert_eq(classify(1), "unit");
      assert_eq(classify(5), "small");
      assert_eq(classify("ok"), "OK");
      assert_eq(classify(null), "empty");
      assert_eq(safe_chain(20, 2, 5), Some(2));
      assert_eq(safe_chain(20, 0, 5), None);
      // a=5, b=12, count=12, doubled=[4,6] (len 2) => 31
      assert_eq(closure_counter(), 31);
    }
  `;

  const mod = await compileAndLoadWasm(src);
  await mod.tests[0].run(createDeniedTestFx());
});

test("Sprint 11: WasmGC traits, operator overloading, strings, Map/Set/JSON, reflection & FFI", async () => {
  const src = `
    module traits_reflect;

    pub struct Vec2 {
      x: number,
      y: number,
    }

    impl Vec2 {
      pub fn mag2(self) -> number {
        (self.x * self.x) + (self.y * self.y)
      }
    }

    pub trait Label {
      fn label(self) -> string;
    }

    impl Label for Vec2 {
      fn label(self) -> string {
        \`(\${self.x},\${self.y})\`
      }
    }

    impl Add for Vec2 {
      fn add(self, rhs: Vec2) -> Vec2 {
        Vec2 { x: self.x + rhs.x, y: self.y + rhs.y }
      }
    }

    impl Eq for Vec2 {
      fn eq(self, rhs: Vec2) -> boolean {
        (self.x == rhs.x) and (self.y == rhs.y)
      }
    }

    impl Ord for Vec2 {
      fn cmp(self, rhs: Vec2) -> Ordering {
        let a = self.mag2();
        let b = rhs.mag2();
        if a < b {
          Ordering::Less
        } else if a > b {
          Ordering::Greater
        } else {
          Ordering::Equal
        }
      }
    }

    fn call_label[T: Label](item: T) -> string {
      Label::label(item)
    }

    extern fn host_add(a: number, b: number) -> number = "host_add";
    extern fn host_boom() -> number = "host_boom";

    test "traits, operators, collections, reflection & conversions on WasmGC" {
      let a = Vec2 { x: 1, y: 2 };
      let b = Vec2 { x: 3, y: 4 };
      let c = a + b;
      assert_eq(c == Vec2 { x: 4, y: 6 }, true);
      assert_eq(a != b, true);
      assert_eq(a < b, true);
      assert_eq(b > a, true);
      assert_eq(c.label(), "(4,6)");
      assert_eq(call_label(c), "(4,6)");

      // Strings, conversions, Map, Set, JSON
      let s = "  hello spl  ".trim().to_upper();
      assert_eq(s, "HELLO SPL");
      assert_eq(s.len(), 9);
      assert_eq(42.to[string](), "42");
      assert_eq("123".try_to[number](), Ok(123));

      let m = Map();
      m.set("k", 99);
      assert_eq(m.get("k"), Some(99));
      assert_eq(m.has("k"), true);
      assert_eq(m.len(), 1);

      let st = Set();
      st.add("a");
      st.add("a");
      assert_eq(st.len(), 1);

      let parsed = json_parse("{\\"x\\": 7}")?;
      let dumped = json_stringify(parsed)?;
      assert_eq(dumped.contains("7"), true);

      // Runtime reflection
      let info = meta[Vec2]();
      assert_eq(info.name, "Vec2");
      assert_eq(c.type_name(), "Vec2");
      let built = info.construct([10, 20]);
      assert_eq(built.is_ok(), true);
      let bad = info.construct(["wrong", 20]);
      assert_eq(bad.is_err(), true);

      // FFI extern fn + JsRef + from_js/to_js
      with_effects {
        ffi: {
          host_add: (x: number, y: number) => x + y,
        },
      } {
        assert_eq(host_add(19, 23), Ok(42));
      }
      let raw = to_js(c);
      let roundtrip = from_js[Vec2](raw);
      assert_eq(roundtrip.is_ok(), true);
      let jref = JsRef(raw);
      assert_eq(jref.type_name(), "JsRef");
    }
  `;

  const mod = await compileAndLoadWasm(src, {
    host_boom: () => {
      throw new Error("js blew up");
    },
  });
  await mod.tests[0].run(createDeniedTestFx());
});
