import { test } from "node:test";
import * as assert from "node:assert/strict";
import { runSplTests, runSplTestsWasm } from "../src/index.js";

const REFLECTION_PROGRAM = `
module reflect_soundness;

pub struct Address {
  city: string,
  zip: number,
}

pub struct User {
  name: string,
  age: number,
  nick: Option[string],
  tags: Array[string],
  addr: Address,
}

pub enum Shape {
  Point,
  Circle(number),
  Pair(number, string),
  Rect { w: number, h: number },
}

pub fn decode_generic[T](raw: Object) -> Result[T, { code: string, message: string, path: string, .. }] {
  materialize[T](raw)
}

pub fn decode_nested[T](raw: Object) -> Result[T, { code: string, message: string, path: string, .. }] {
  decode_generic[T](raw)
}

test "read-only dynamic field reading preserves closed-shape and prototype isolation" {
  let u = User {
    name: "Ada",
    age: 36,
    nick: Some("lovelace"),
    tags: ["math", "code"],
    addr: Address { city: "London", zip: 1000 },
  };

  // Declared struct fields
  match u.get_field("name") {
    Some(v) => match v {
      s: string => assert_eq(s, "Ada"),
      _ => panic("expected string"),
    },
    None => panic("missing field name"),
  }
  assert_eq(u.get_field("nonexistent").is_none(), true);
  // Prototype keys MUST NEVER leak
  assert_eq(u.get_field("__proto__").is_none(), true);
  assert_eq(u.get_field("constructor").is_none(), true);
  assert_eq(u.get_field("toString").is_none(), true);

  // Declaration order field_entries on struct & structural record
  let entries = u.field_entries();
  assert_eq(entries.len(), 5);
  match entries[0] {
    Some(pair) => assert_eq(pair.0, "name"),
    None => panic("missing entry 0"),
  }

  let rec = { alpha: 1, beta: true };
  assert_eq(rec.field_entries().len(), 2);
  assert_eq(rec.get_field("toString").is_none(), true);
  match rec.get_field("alpha") {
    Some(v) => match v {
      n: number => assert_eq(n, 1),
      _ => panic("expected number"),
    },
    None => panic("missing alpha"),
  }

  // Primitives have no fields
  assert_eq(42.get_field("toString").is_none(), true);
  assert_eq("abc".field_entries().len(), 0);
}

test "elements snapshot and invariant Array[T] runtime matching preserve soundness" {
  let nums: Array[number] = [10, 20, 30];
  let obj: Object = nums;

  // Invariant Array[T] check: Array[number] is NOT Array[Object]!
  assert_eq(obj is Array[Object], false);
  assert_eq(obj is Array[number], true);

  // Mutating reflected elements snapshot MUST NOT mutate original Array[number]
  match obj.elements() {
    Some(snap) => {
      assert_eq(snap.len(), 3);
      snap.push("evil");
      assert_eq(snap.len(), 4);
    },
    None => panic("expected elements"),
  }
  assert_eq(nums.len(), 3);
  assert_eq(nums, [10, 20, 30]);

  // Tuple, Set, Range elements
  let tup: Object = (1, "two", true);
  match tup.elements() {
    Some(es) => assert_eq(es.len(), 3),
    None => panic("expected tuple elements"),
  }
  let s = Set[number]();
  s.add(7);
  s.add(9);
  match s.elements() {
    Some(es) => assert_eq(es.len(), 2),
    None => panic("expected set elements"),
  }
  let r: Object = range(0, 4);
  match r.elements() {
    Some(es) => assert_eq(es.len(), 4),
    None => panic("expected range elements"),
  }
}

test "map_entries, enum_info, and ref_eq identity work soundly" {
  let m = Map[string, number]();
  m.set("a", 1);
  m.set("b", 2);
  match m.map_entries() {
    Some(es) => assert_eq(es.len(), 2),
    None => panic("expected map entries"),
  }

  let p: Object = Shape::Point;
  match p.enum_info() {
    Some(info) => {
      assert_eq(info.tag, "Point");
      assert_eq(info.payload_kind, "unit");
    },
    None => panic("expected enum_info"),
  }

  let c: Object = Shape::Circle(5);
  match c.enum_info() {
    Some(info) => {
      assert_eq(info.tag, "Circle");
      assert_eq(info.payload_kind, "tuple");
      assert_eq(info.values.len(), 1);
    },
    None => panic("expected enum_info"),
  }

  let rect: Object = Shape::Rect { w: 3, h: 4 };
  match rect.enum_info() {
    Some(info) => {
      assert_eq(info.tag, "Rect");
      assert_eq(info.payload_kind, "struct");
      assert_eq(info.fields.len(), 2);
    },
    None => panic("expected enum_info"),
  }

  // ref_eq distinguishes identical reference vs structurally equal clone
  let a1 = Address { city: "NYC", zip: 10001 };
  let a2 = Address { city: "NYC", zip: 10001 };
  assert_eq(ref_eq(a1, a1), true);
  assert_eq(ref_eq(a1, a2), false);
}

test "materialize[T] and reified generic functions validate structs, options, enums, and reject unknown fields" {
  let addr_map = Map[string, Object]();
  addr_map.set("city", "Paris");
  addr_map.set("zip", 75001);

  let tags: Array[Object] = ["rust", "spl"];
  let user_map = Map[string, Object]();
  user_map.set("name", "Grace");
  user_map.set("age", 85);
  // nick omitted -> defaults to None!
  user_map.set("tags", tags);
  user_map.set("addr", addr_map);

  // Direct call to nested reified generic function
  let res = decode_nested[User](user_map);
  match res {
    Ok(u) => {
      assert_eq(u.name, "Grace");
      assert_eq(u.age, 85);
      assert_eq(u.nick.is_none(), true);
      assert_eq(u.tags, ["rust", "spl"]);
      assert_eq(u.addr.city, "Paris");
      assert_eq(u.addr.zip, 75001);
      // Materialized Array[string] preserves invariant descriptor!
      let t_obj: Object = u.tags;
      assert_eq(t_obj is Array[string], true);
      assert_eq(t_obj is Array[Object], false);
    },
    Err(e) => panic(e.message),
  }

  // UFCS call to reified generic function
  let res2 = user_map.decode_generic[User]();
  assert_eq(res2.is_ok(), true);

  // Strict unknown field rejection
  let bad_map = Map[string, Object]();
  bad_map.set("city", "Paris");
  bad_map.set("zip", 75001);
  bad_map.set("extra", true);
  match decode_generic[Address](bad_map) {
    Ok(_) => panic("expected UnknownField error"),
    Err(e) => assert_eq(e.code, "UnknownField"),
  }

  // Externally tagged enums (unit, 1-arg tuple, multi-arg tuple, struct)
  match decode_generic[Shape]("Point") {
    Ok(s) => assert_eq(s, Shape::Point),
    Err(e) => panic(e.message),
  }
  let c_map = Map[string, Object]();
  c_map.set("Circle", 9);
  match decode_generic[Shape](c_map) {
    Ok(s) => assert_eq(s, Shape::Circle(9)),
    Err(e) => panic(e.message),
  }
  let pair_args: Array[Object] = [4, "four"];
  let p_map = Map[string, Object]();
  p_map.set("Pair", pair_args);
  match decode_generic[Shape](p_map) {
    Ok(s) => assert_eq(s, Shape::Pair(4, "four")),
    Err(e) => panic(e.message),
  }
  let r_fields = Map[string, Object]();
  r_fields.set("w", 10);
  r_fields.set("h", 20);
  let r_map = Map[string, Object]();
  r_map.set("Rect", r_fields);
  match decode_generic[Shape](r_map) {
    Ok(s) => assert_eq(s, Shape::Rect { w: 10, h: 20 }),
    Err(e) => panic(e.message),
  }
}
`;

test("sound reflection, invariant Array matching, and reified materialize[T] pass on ESM JS & WasmGC", async () => {
  const jsRes = await runSplTests(REFLECTION_PROGRAM);
  assert.equal(jsRes.length, 4);
  for (const r of jsRes) {
    assert.equal(r.passed, true, `JS test '${r.name}' failed: ${r.error ?? ""}`);
  }

  const wasmRes = await runSplTestsWasm(REFLECTION_PROGRAM);
  assert.equal(wasmRes.length, 4);
  for (const r of wasmRes) {
    assert.equal(r.passed, true, `WasmGC test '${r.name}' failed: ${r.error ?? ""}`);
  }
});
