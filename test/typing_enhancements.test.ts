import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { checkSource, runProgram } from "../src/interpreter.js";
import { auditAndLinkProject } from "../src/linker.js";
import { parsePackageManifestText } from "../src/package.js";
import { parse } from "../src/parser.js";
import { transpileToPython, transpileToTypeScript } from "../src/transpile.js";
import { SignatureCatalog, createEmptyCatalog } from "../src/catalog.js";
import { SplCompileError } from "../src/types.js";

function makeCatalog(): SignatureCatalog {
  return createEmptyCatalog();
}

function expectCompileError(source: string, code: string, catalog: SignatureCatalog = makeCatalog()): void {
  assert.throws(
    () => checkSource(source, catalog),
    (err: unknown) => {
      assert.ok(err instanceof SplCompileError, `Expected SplCompileError, got ${String(err)}`);
      const codes = err.diagnostics.map((d) => d.code);
      assert.ok(codes.includes(code), `Expected diagnostic '${code}', got [${codes.join(", ")}]: ${err.message}`);
      return true;
    }
  );
}

describe("Field-path & mutable-safe narrowing", () => {
  it("narrows nested dotted field paths via != null, early return, and/or, and optional fields", async () => {
    const src = `
      type User = { name: Str };
      type Payload = { user?: User };
      type Response = { data?: Payload };

      fn read_name(resp: Response) -> Str {
        if resp.data != null and resp.data.user != null {
          return resp.data.user.name;
        }
        return "anon";
      }

      fn read_name_early(resp: Response) -> Str {
        if resp.data == null or resp.data.user == null {
          return "anon";
        }
        return resp.data.user.name;
      }

      fn main() -> List[Str] {
        let r1: Response = #{ data: #{ user: #{ name: "Alice" } } };
        let r2: Response = #{ data: #{} };
        let r3: Response = #{};
        return [
          read_name(r1),
          read_name(r2),
          read_name(r3),
          read_name_early(r1),
          read_name_early(r2),
          read_name_early(r3),
        ];
      }
    `;
    const trace = await runProgram({ source: src, catalog: makeCatalog() });
    assert.equal(trace.result.status, "ok");
    assert.deepEqual(trace.result.value, ["Alice", "anon", "anon", "Alice", "anon", "anon"]);

    // Narrowing one field does not narrow a sibling nullable field
    expectCompileError(
      `type Box = { v: Int };
       type Pair = { a?: Box, b?: Box };
       fn f(p: Pair) -> Int {
         if p.a != null {
           return p.b.v;
         }
         return 0;
       }
       fn main() -> Int { return f(#{}); }`,
      "E_NULLABLE_ACCESS"
    );
  });

  it("narrows dotted field paths holding tagged record unions via if and switch", async () => {
    const src = `
      type Airport = { locationType: "Airport", iata: Str };
      type City = { locationType: "City", country: Str };
      type Location = Airport | City;
      type Wrapper = { loc: Location };

      fn label_if(w: Wrapper) -> Str {
        if w.loc.locationType == "Airport" {
          return w.loc.iata;
        } else {
          return w.loc.country;
        }
      }

      fn label_switch(w: Wrapper) -> Str {
        switch w.loc.locationType {
          case "Airport": {
            return w.loc.iata;
          }
          case "City": {
            return w.loc.country;
          }
        }
      }

      fn main() -> List[Str] {
        let w1: Wrapper = #{ loc: #{ locationType: "Airport", iata: "WAW" } };
        let w2: Wrapper = #{ loc: #{ locationType: "City", country: "PL" } };
        return [label_if(w1), label_if(w2), label_switch(w1), label_switch(w2)];
      }
    `;
    const trace = await runProgram({ source: src, catalog: makeCatalog() });
    assert.equal(trace.result.status, "ok");
    assert.deepEqual(trace.result.value, ["WAW", "PL", "WAW", "PL"]);
  });

  it("supports let mut narrowing and invalidates narrowed paths on mutation across statements, branches, loops, and try/catch", async () => {
    // Field mutation on non-null record preserves non-null narrowing of the record itself
    const okSrc = `
      type Box = { v: Int };
      fn main() -> Int {
        let mut b: Box? = #{ v: 1 };
        if b != null {
          b.v = 42;
          return b.v;
        }
        return 0;
      }
    `;
    const okTrace = await runProgram({ source: okSrc, catalog: makeCatalog() });
    assert.equal(okTrace.result.status, "ok");
    assert.equal(okTrace.result.value, 42n);

    // Direct reassignment invalidates narrowing
    expectCompileError(
      `type Box = { v: Int };
       fn main() -> Int {
         let mut b: Box? = #{ v: 1 };
         if b == null { return 0; }
         b = null;
         return b.v;
       }`,
      "E_NULLABLE_ACCESS"
    );

    // Mutating parent field invalidates child field narrowing
    expectCompileError(
      `type User = { name: Str };
       type Payload = { user?: User };
       type Resp = { data?: Payload };
       fn main() -> Str {
         let mut r: Resp = #{ data: #{ user: #{ name: "Ada" } } };
         if r.data == null or r.data.user == null { return ""; }
         r.data = null;
         return r.data.user.name;
       }`,
      "E_NULLABLE_ACCESS"
    );

    // Mutation inside an `if` branch invalidates narrowing after the `if`
    expectCompileError(
      `type Box = { v: Int };
       input flag: Bool;
       fn main() -> Int {
         let mut b: Box? = #{ v: 1 };
         if b == null { return 0; }
         if flag {
           b = null;
         }
         return b.v;
       }`,
      "E_NULLABLE_ACCESS"
    );

    // Mutation inside a `while` loop invalidates outer narrowing inside the loop body
    expectCompileError(
      `type Box = { v: Int };
       fn main() -> Int {
         let mut b: Box? = #{ v: 1 };
         if b == null { return 0; }
         let mut i = 0;
         while i < 2 {
           let x = b.v;
           b = null;
           i = i + 1;
         }
         return i;
       }`,
      "E_NULLABLE_ACCESS"
    );

    // Mutation inside a `try` block invalidates narrowing in `catch`
    expectCompileError(
      `type Box = { v: Int };
       fn main() -> Int {
         let mut b: Box? = #{ v: 1 };
         if b == null { return 0; }
         try {
           b = null;
           return 1;
         } catch err {
           return b.v;
         }
       }`,
      "E_NULLABLE_ACCESS"
    );

    // Mutating a field on a tag-narrowed union invalidates tag narrowing
    expectCompileError(
      `type A = { tag: "a", x: Int };
       type B = { tag: "b", y: Str };
       type U = A | B;
       fn main() -> Int {
         let mut u: U = #{ tag: "a", x: 1 };
         if u.tag == "a" {
           u = #{ tag: "b", y: "hi" };
           return u.x;
         }
         return 0;
       }`,
      "E_UNKNOWN_FIELD"
    );
  });
});

describe("Rank-1 Generic Type Aliases & Monomorphized Generic Functions", () => {
  it("supports generic type aliases, nested instantiations, and JSON decode casts", async () => {
    const src = `
      type ApiResult[T] = { ok: Bool, data?: T };
      type Pair[A, B] = { first: A, second: B };
      type User = { id: Int, name: Str };

      fn main() -> Pair[Int, Str] {
        let raw = json.parse("{\\"ok\\": true, \\"data\\": {\\"id\\": 7, \\"name\\": \\"Grace\\"}}");
        let res = raw as ApiResult[User];
        if res.ok and res.data != null {
          return #{ first: res.data.id, second: res.data.name };
        }
        return #{ first: 0, second: "none" };
      }
    `;
    const trace = await runProgram({ source: src, catalog: makeCatalog() });
    assert.equal(trace.result.status, "ok");
    assert.deepEqual(trace.result.value, { first: 7n, second: "Grace" });

    // Arity mismatches
    expectCompileError(
      `type Box[T] = { v: T };
       fn main() -> Box { return #{ v: 1 }; }`,
      "E_TYPE_ARITY"
    );
    expectCompileError(
      `type Box[T] = { v: T };
       fn main() -> Box[Int, Str] { return #{ v: 1 }; }`,
      "E_TYPE_ARITY"
    );
    expectCompileError(
      `type Plain = { v: Int };
       fn main() -> Plain[Int] { return #{ v: 1 }; }`,
      "E_TYPE_ARITY"
    );
    // Recursive generic alias rejected
    expectCompileError(
      `type Loop[T] = { head: T, next?: Loop[T] };
       fn main() -> Int { return 0; }`,
      "E_RECURSIVE_TYPE"
    );
    // Void type argument rejected
    expectCompileError(
      `type Box[T] = { v: T };
       fn main() -> Box[Void] { return #{ v: 1 }; }`,
      "E_INVALID_TYPE"
    );
  });

  it("monomorphizes generic functions with explicit type args, inference, pipes, return hints, and recursion", async () => {
    const src = `
      type ApiResult[T] = { ok: Bool, data?: T };
      type Pair[A, B] = { first: A, second: B };

      fn first[T](xs: List[T]) -> T? {
        if len(xs) == 0 {
          return null;
        }
        return xs[0];
      }

      fn unwrap_or[T](val: T?, fallback: T) -> T {
        if val != null {
          return val;
        }
        return fallback;
      }

      fn with_default[T](xs: List[T], fallback: T) -> T {
        let f = first(xs);
        return unwrap_or(f, fallback);
      }

      fn extract_data[T](r: ApiResult[T]) -> T? {
        return r.data;
      }

      fn make_pair[A, B](a: A, b: B) -> Pair[A, B] {
        return #{ first: a, second: b };
      }

      fn countdown[T](xs: List[T], n: Int) -> List[T] {
        if n <= 0 {
          return xs;
        }
        return countdown(xs, n - 1);
      }

      fn main() -> Json {
        let a = first[Int]([10, 20, 30]) ?? 0;
        let b = first(["hello", "world"]) ?? "";
        let c = (["x", "y"] |> first()) ?? "";
        let empty_hint: Int? = first([]);
        let d = with_default([], 99);
        let e = unwrap_or(null, "fallback");
        let res: ApiResult[Int] = #{ ok: true, data: 42 };
        let extracted = extract_data(res) ?? 0;
        let p = make_pair(a, b);
        let cd = countdown([1, 2], 3);
        return #{
          a,
          b,
          c,
          empty_hint,
          d,
          e,
          extracted,
          p,
          cd,
        };
      }
    `;
    const trace = await runProgram({ source: src, catalog: makeCatalog() });
    assert.equal(trace.result.status, "ok");
    assert.deepEqual(trace.result.value, {
      a: 10n,
      b: "hello",
      c: "x",
      empty_hint: null,
      d: 99n,
      e: "fallback",
      extracted: 42n,
      p: { first: 10n, second: "hello" },
      cd: [1n, 2n],
    });

    // Uninferable type parameter requires explicit type args
    expectCompileError(
      `fn make_empty[T]() -> List[T] { return List[T](); }
       fn main() -> Int {
         let xs = make_empty();
         return len(xs);
       }`,
      "E_TYPE_INFERENCE"
    );

    // fn main cannot be generic
    expectCompileError(
      `fn main[T]() -> Int { return 0; }`,
      "E_MAIN_SIGNATURE"
    );

    // Polymorphic recursion terminates cleanly with E_RECURSIVE_GENERIC
    expectCompileError(
      `fn blowup[T](x: T) -> Int {
         return blowup([x]);
       }
       fn main() -> Int { return blowup(1); }`,
      "E_RECURSIVE_GENERIC"
    );

    // Calling non-generic function with explicit type args fails with E_TYPE_ARITY
    expectCompileError(
      `fn inc(x: Int) -> Int { return x + 1; }
       fn main() -> Int { return inc[Int](1); }`,
      "E_TYPE_ARITY"
    );
  });

  it("links generic types and generic functions across `use self::` modules and preserves capability tracking", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-generics-mod-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      const manifestText = `
[package]
name = "generics_app"
version = "0.1.0"

[entry]
file = "src/main.spl"
`;
      const libSrc = `
module utils;

pub type ApiResult[T] = { ok: Bool, data?: T };

pub fn first[T](xs: List[T]) -> T? {
  if len(xs) == 0 {
    return null;
  }
  return xs[0];
}

pub fn wrap_ok[T](val: T) -> ApiResult[T] {
  return #{ ok: true, data: val };
}
`;
      const mainSrc = `
use self::utils::{ ApiResult, first, wrap_ok };

fn main() -> ApiResult[Str] {
  let picked = first(["alpha", "beta"]) ?? "none";
  return wrap_ok(picked);
}
`;
      fs.writeFileSync(path.join(tmpDir, "catalog.toml"), manifestText, "utf8");
      fs.writeFileSync(path.join(tmpDir, "src", "utils.spl"), libSrc, "utf8");
      fs.writeFileSync(path.join(tmpDir, "src", "main.spl"), mainSrc, "utf8");

      const manifest = parsePackageManifestText(manifestText, path.join(tmpDir, "catalog.toml"));
      const linked = await auditAndLinkProject(mainSrc, tmpDir, manifest, {
        entryFilePath: path.join(tmpDir, "src", "main.spl"),
        manifestPath: path.join(tmpDir, "catalog.toml"),
      });

      const trace = await runProgram({
        source: mainSrc,
        catalog: linked.mergedCatalog,
        checked: linked.checked,
      });
      assert.equal(trace.result.status, "ok");
      assert.deepEqual(trace.result.value, { ok: true, data: "alpha" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("transpiles generic types and generic functions cleanly to TypeScript and Python", () => {
    const src = `
      module generics_demo;

      pub type ApiResult[T] = { ok: Bool, data?: T };

      pub fn first[T](xs: List[T]) -> T? {
        if len(xs) == 0 {
          return null;
        }
        return xs[0];
      }

      pub fn run_demo() -> ApiResult[Int] {
        let v = first[Int]([7, 8, 9]);
        if v != null {
          return #{ ok: true, data: v };
        }
        return #{ ok: false };
      }
    `;
    const ast = parse(src);
    checkSource(src, makeCatalog());

    const tsCode = transpileToTypeScript(ast, { runtimeImport: null, emitRuntime: true });
    assert.ok(tsCode.includes("export interface ApiResult<T>"), tsCode);
    assert.ok(tsCode.includes("export function first<T>(xs: T[]): T | null"), tsCode);
    assert.ok(tsCode.includes("first<number>([7, 8, 9])"), tsCode);

    const pyCode = transpileToPython(ast, { runtimeImport: null, emitRuntime: true });
    assert.ok(pyCode.includes('T = TypeVar("T")'), pyCode);
    assert.ok(pyCode.includes("class ApiResult(Generic[T], dict[str, Any]):"), pyCode);
    assert.ok(pyCode.includes("def first(xs: list[T]) -> T | None:"), pyCode);

    // Execute generated Python code via temp file to verify runtime validity
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-generics-py-"));
    try {
      const pyFile = path.join(tmpDir, "demo.py");
      fs.writeFileSync(pyFile, `${pyCode}\nimport json\nprint(json.dumps(run_demo()))\n`, "utf8");
      const pyOut = execFileSync("python", [pyFile], { encoding: "utf8" }).trim();
      assert.deepEqual(JSON.parse(pyOut), { ok: true, data: 7 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tracks capabilities inside monomorphized async generic functions", async () => {
    const src = `
      async fn fetch_and_wrap[T](url: Str, tag: T) -> { tag: T, status: Int } {
        let resp = await web.fetch(url);
        return #{ tag, status: resp.status };
      }

      async fn main() -> { tag: Str, status: Int } {
        return await fetch_and_wrap("https://example.com", "ok");
      }
    `;
    // Without web.fetch capability enabled, checker rejects the instantiated generic function
    expectCompileError(src, "E_UNKNOWN_CAPABILITY", makeCatalog());

    // With web.fetch enabled, checker succeeds and records web:fetch capability
    const cat = makeCatalog();
    cat.web.fetch.enabled = true;
    cat.web.fetch.allowed_domains = ["example.com"];
    const checked = checkSource(src, cat);
    assert.ok(checked.capabilities.includes("web:fetch"));
  });
});

describe("`is` runtime type check operator with flow-sensitive narrowing", () => {
  it("narrows tagged record unions (2-way, 3-way cascading, dotted paths) and nullable types via `is` and `!`", async () => {
    const src = `
      type Airport = { kind: "airport", iata: Str };
      type City    = { kind: "city", country: Str };
      type Region  = { kind: "region", area: Int };
      type Place   = Airport | City | Region;
      type Wrapper = { place: Place };

      fn describe_place(p: Place) -> Str {
        if p is Airport {
          return \`airport:\${p.iata}\`;
        }
        if p is City {
          return \`city:\${p.country}\`;
        }
        // Exhaustively narrowed to Region!
        return \`region:\${p.area}\`;
      }

      fn describe_wrapped(w: Wrapper) -> Str {
        if w.place is Airport and w.place.iata == "WAW" {
          return "home";
        }
        if !(w.place is Region) {
          return w.place.kind;
        }
        return \`area=\${w.place.area}\`;
      }

      fn describe_opt(p: Place?) -> Str {
        if p is Null {
          return "none";
        }
        if p is Airport {
          return p.iata;
        }
        return p.kind;
      }

      fn main() -> List[Str] {
        let a: Place = #{ kind: "airport", iata: "WAW" };
        let c: Place = #{ kind: "city", country: "PL" };
        let r: Place = #{ kind: "region", area: 42 };
        return [
          describe_place(a),
          describe_place(c),
          describe_place(r),
          describe_wrapped(#{ place: a }),
          describe_wrapped(#{ place: c }),
          describe_wrapped(#{ place: r }),
          describe_opt(null),
          describe_opt(a),
          describe_opt(c),
        ];
      }
    `;
    const trace = await runProgram({ source: src, catalog: makeCatalog() });
    assert.equal(trace.result.status, "ok");
    assert.deepEqual(trace.result.value, [
      "airport:WAW",
      "city:PL",
      "region:42",
      "home",
      "city",
      "area=42",
      "none",
      "WAW",
      "city",
    ]);
  });

  it("narrows dynamic Json, generic type aliases, Int vs Float, and monomorphized generic parameters", async () => {
    const src = `
      type User = { id: Int, name: Str };
      type ApiResult[T] = { ok: Bool, data?: T };

      fn parse_user_name(raw: Json) -> Str {
        if raw is ApiResult[User] and raw.ok and raw.data != null {
          return raw.data.name;
        }
        if !(raw is User) {
          return "invalid";
        }
        return raw.name;
      }

      fn describe[T](x: T) -> Str {
        if x is Int {
          return \`int:\${x + 1}\`;
        }
        if x is Float {
          return \`float:\${x}\`;
        }
        if x is Str {
          return \`str:\${str.upper(x)}\`;
        }
        return "other";
      }

      fn main() -> List[Str] {
        let wrapped = json.parse("{\\"ok\\": true, \\"data\\": {\\"id\\": 1, \\"name\\": \\"Ada\\"}}");
        let direct  = json.parse("{\\"id\\": 2, \\"name\\": \\"Grace\\"}");
        let bad     = json.parse("{\\"id\\": \\"nope\\"}");
        return [
          parse_user_name(wrapped),
          parse_user_name(direct),
          parse_user_name(bad),
          describe(41),
          describe(2.5),
          describe("hi"),
          describe(true),
        ];
      }
    `;
    const trace = await runProgram({ source: src, catalog: makeCatalog() });
    assert.equal(trace.result.status, "ok");
    assert.deepEqual(trace.result.value, [
      "Ada",
      "Grace",
      "invalid",
      "int:42",
      "float:2.5",
      "str:HI",
      "other",
    ]);

    // Mutable invalidation after `is` narrowing
    expectCompileError(
      `type User = { name: Str };
       fn main() -> Str {
         let mut raw: Json = json.parse("{\\"name\\": \\"Ada\\"}");
         if !(raw is User) { return ""; }
         raw = 123;
         return raw.name;
       }`,
      "E_TYPE_MISMATCH"
    );

    // Rejects `is Void` and applying `is` to a void expression
    expectCompileError(
      `fn main() -> Bool { return 1 is Void; }`,
      "E_INVALID_TYPE"
    );
    expectCompileError(
      `fn noop() -> Void { return; }
       fn main() -> Bool { return noop() is Int; }`,
      "E_TYPE_MISMATCH"
    );
  });

  it("transpiles `is` checks cleanly to TypeScript type predicates and executable Python", () => {
    const src = `
      module is_demo;

      pub type SingleLoc = { locationType: "Airport" | "City", locationCode: Str };
      pub type ListLoc   = { locationType: "AirportList" | "CityList", locationCodes: List[Str] };
      pub type Location  = SingleLoc | ListLoc;

      pub fn format_loc(loc: Location) -> Str {
        if loc is SingleLoc {
          return loc.locationCode;
        }
        return str.join(loc.locationCodes, ",");
      }

      pub fn run_demo() -> List[Str] {
        let a: Location = #{ locationType: "Airport", locationCode: "JFK" };
        let b: Location = #{ locationType: "CityList", locationCodes: ["NYC", "LA"] };
        return [format_loc(a), format_loc(b)];
      }
    `;
    const ast = parse(src);
    checkSource(src, makeCatalog());

    const tsCode = transpileToTypeScript(ast, { runtimeImport: null, emitRuntime: true });
    assert.ok(tsCode.includes("_splIs<SingleLoc>(loc,"), tsCode);

    const pyCode = transpileToPython(ast, { runtimeImport: null, emitRuntime: true });
    assert.ok(pyCode.includes("_spl_is(loc,"), pyCode);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-is-py-"));
    try {
      const pyFile = path.join(tmpDir, "demo.py");
      fs.writeFileSync(pyFile, `${pyCode}\nimport json\nprint(json.dumps(run_demo()))\n`, "utf8");
      const pyOut = execFileSync("python", [pyFile], { encoding: "utf8" }).trim();
      assert.deepEqual(JSON.parse(pyOut), ["JFK", "NYC,LA"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
