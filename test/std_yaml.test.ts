import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { auditLinkedPackage } from "../src/audit.js";
import { compileAndLoadPackage, compileAndLoadPackageWasm, linkAndCheckPackage } from "../src/linker.js";

const STD_YAML_DIR = path.resolve("std/yaml");

test("std/yaml has zero inferred effects and passes all embedded tests on JS & WasmGC", async () => {
  const linked = await linkAndCheckPackage(STD_YAML_DIR);
  const audit = auditLinkedPackage(linked);
  assert.deepEqual(audit.allEffects, []);

  const jsPkg = await compileAndLoadPackage(STD_YAML_DIR);
  assert.ok(jsPkg.tests.length >= 4);
  for (const t of jsPkg.tests) {
    await t.run();
  }

  const wasmPkg = await compileAndLoadPackageWasm(STD_YAML_DIR);
  assert.equal(wasmPkg.tests.length, jsPkg.tests.length);
  for (const t of wasmPkg.tests) {
    await t.run();
  }
});

const CONSUMER_MAIN = `
module yaml_stress;

import yaml;
import yaml::types::{YamlValue, YamlError, StringifyOptions};

pub struct Endpoint {
  host: string,
  port: number,
  tls: Option[boolean],
}

pub struct AppConfig {
  name: string,
  endpoints: Array[Endpoint],
  labels: Map[string, string],
  coords: (number, number),
  tags: Set[string],
}

pub enum Command {
  Ping,
  Echo(string),
  WrapList(Array[number]),
  Move(number, number),
  Deploy { env: string, replicas: number, canary: Option[boolean] },
}

pub struct DagNode {
  label: string,
  left: Option[DagNode],
  right: Option[DagNode],
}

fn unwrap_ok[T](r: Result[T, YamlError]) -> T {
  match r {
    Ok(v) => v,
    Err(e) => panic(\`Unexpected YamlError[\${e.code}] at \${e.line.to[string]()}:\${e.col.to[string]()} (\${e.path}): \${e.message}\`),
  }
}

fn expect_err_code[T](r: Result[T, YamlError], expected: string) {
  match r {
    Ok(_) => panic(\`Expected error '\${expected}', got Ok\`),
    Err(e) => assert_eq(e.code, expected),
  }
}

test "C1-C2: empty docs, CRLF normalization, Core Schema scalars, URLs, comments, Norway safety" {
  assert_eq(unwrap_ok(yaml::parse("")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("   \\r\\n  # comment\\r\\n")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("---\\r\\n...\\r\\n")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("--- \\"inline root\\"")), YamlValue::Str("inline root"));

  // Core schema nulls, bools, ints, floats
  assert_eq(unwrap_ok(yaml::parse("null")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("Null")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("NULL")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("~")), YamlValue::Null);
  assert_eq(unwrap_ok(yaml::parse("true")), YamlValue::Bool(true));
  assert_eq(unwrap_ok(yaml::parse("True")), YamlValue::Bool(true));
  assert_eq(unwrap_ok(yaml::parse("TRUE")), YamlValue::Bool(true));
  assert_eq(unwrap_ok(yaml::parse("false")), YamlValue::Bool(false));
  assert_eq(unwrap_ok(yaml::parse("False")), YamlValue::Bool(false));
  assert_eq(unwrap_ok(yaml::parse("FALSE")), YamlValue::Bool(false));
  assert_eq(unwrap_ok(yaml::parse("-0")), YamlValue::Num(0));
  assert_eq(unwrap_ok(yaml::parse("+42")), YamlValue::Num(42));
  assert_eq(unwrap_ok(yaml::parse("0xFF")), YamlValue::Num(255));
  assert_eq(unwrap_ok(yaml::parse("0o755")), YamlValue::Num(493));
  assert_eq(unwrap_ok(yaml::parse(".5")), YamlValue::Num(0.5));
  assert_eq(unwrap_ok(yaml::parse("-2.5e-1")), YamlValue::Num(-0.25));

  // YAML 1.1 Norway pitfalls, URLs, times, inline hash without space remain strings
  assert_eq(unwrap_ok(yaml::parse("NO")), YamlValue::Str("NO"));
  assert_eq(unwrap_ok(yaml::parse("yes")), YamlValue::Str("yes"));
  assert_eq(unwrap_ok(yaml::parse("no")), YamlValue::Str("no"));
  assert_eq(unwrap_ok(yaml::parse("on")), YamlValue::Str("on"));
  assert_eq(unwrap_ok(yaml::parse("off")), YamlValue::Str("off"));
  assert_eq(unwrap_ok(yaml::parse("https://example.com:8443/v1")), YamlValue::Str("https://example.com:8443/v1"));
  assert_eq(unwrap_ok(yaml::parse("12:30")), YamlValue::Str("12:30"));
  assert_eq(unwrap_ok(yaml::parse("foo#bar # real comment")), YamlValue::Str("foo#bar"));
}

test "C3: quoted strings, escapes, unicode, and multiline folding" {
  assert_eq(unwrap_ok(yaml::parse("'it''s a \\\\literal\\\\'")), YamlValue::Str("it's a \\\\literal\\\\"));
  assert_eq(unwrap_ok(yaml::parse("'line1\\n  line2\\n\\n  para2'")), YamlValue::Str("line1 line2\\npara2"));
  assert_eq(unwrap_ok(yaml::parse("\\"a\\\\nb\\\\tc\\\\\\"d\\\\\\\\e\\\\/f\\"")), YamlValue::Str("a\\nb\\tc\\"d\\\\e/f"));
  assert_eq(unwrap_ok(yaml::parse("\\"\\\\x41\\\\u03bb\\"")), YamlValue::Str("A\u03bb"));
  assert_eq(unwrap_ok(yaml::parse("\\"hello\\\\\\n  world\\"")), YamlValue::Str("helloworld"));
  assert_eq(unwrap_ok(yaml::parse("\\"first\\n  second\\n\\n  third\\"")), YamlValue::Str("first second\\nthird"));

  expect_err_code(yaml::parse("\\"unterminated"), "UnterminatedString");
  expect_err_code(yaml::parse("'unterminated"), "UnterminatedString");
  expect_err_code(yaml::parse("\\"bad \\\\q escape\\""), "InvalidEscape");
  expect_err_code(yaml::parse("\\"bad \\\\xZZ\\""), "InvalidEscape");
}

test "C4: block scalars literal | and folded > with chomping and explicit indent" {
  let y = "clip: |\\n  a\\n  b\\n\\nstrip: |-\\n  a\\n  b\\n\\nkeep: |+\\n  a\\n\\nexp: |2-\\n    indented\\n  normal\\nfold: >-\\n  one\\n  two\\n\\n  three\\n    code\\n  four\\n";
  let parsed = unwrap_ok(yaml::parse(y));
  match parsed {
    YamlValue::Map(m) => {
      assert_eq(m.get("clip"), Some(YamlValue::Str("a\\nb\\n")));
      assert_eq(m.get("strip"), Some(YamlValue::Str("a\\nb")));
      assert_eq(m.get("keep"), Some(YamlValue::Str("a\\n\\n")));
      assert_eq(m.get("exp"), Some(YamlValue::Str("  indented\\nnormal")));
      assert_eq(m.get("fold"), Some(YamlValue::Str("one two\\nthree\\n  code\\nfour")));
    },
    _ => panic("expected map"),
  }
  expect_err_code(yaml::parse("bad: |--\\n  hi"), "InvalidBlockScalar");
}

test "C5-C6: compact block collections and multiline flow collections" {
  let doc = "seq_under_map:\\n- first\\n- second\\ncompact_nested:\\n  - - 1\\n    - 2\\n  - - 3\\ncompact_maps:\\n  - name: ada\\n    role: dev\\n  - name: grace\\n    role: lead\\nflow_mix: [\\n  {\\"k\\":1, empty:,},\\n  [true, null, 'ok',],\\n]\\n";
  let v = unwrap_ok(yaml::parse(doc));
  match v {
    YamlValue::Map(m) => {
      assert_eq(m.get("seq_under_map"), Some(YamlValue::Seq([YamlValue::Str("first"), YamlValue::Str("second")])));
      match m.get("compact_maps") {
        Some(YamlValue::Seq(xs)) => assert_eq(xs.len(), 2),
        _ => panic("expected seq"),
      }
      // Full stringify -> parse round-trip preserves exact structural equality!
      let out = unwrap_ok(yaml::stringify(v));
      assert_eq(unwrap_ok(yaml::parse(out)), v);
    },
    _ => panic("expected map"),
  }
  expect_err_code(yaml::parse("[1, 2"), "UnterminatedFlow");
  expect_err_code(yaml::parse("{a: 1"), "UnterminatedFlow");
}

test "C7-C8: strict soundness rejections (duplicates, .inf/.nan, tabs, anchors, tags, depth, multi-doc)" {
  expect_err_code(yaml::parse("a: 1\\na: 2"), "DuplicateKey");
  expect_err_code(yaml::parse("{a: 1, a: 2}"), "DuplicateKey");
  // Coerced scalar key collision: 1 and "1" collide!
  expect_err_code(yaml::parse("1: first\\n\\"1\\": second"), "DuplicateKey");
  // Non-finite floats & numeric overflow
  expect_err_code(yaml::parse(".inf"), "NonFiniteNumber");
  expect_err_code(yaml::parse("+.Inf"), "NonFiniteNumber");
  expect_err_code(yaml::parse("-.INF"), "NonFiniteNumber");
  expect_err_code(yaml::parse(".nan"), "NonFiniteNumber");
  expect_err_code(yaml::parse("1e999"), "NonFiniteNumber");
  // Tabs in block indentation
  expect_err_code(yaml::parse("a:\\n\\tb: 1"), "InvalidIndentation");
  // Unsupported YAML features
  expect_err_code(yaml::parse("a: &ref 1"), "UnsupportedFeature");
  expect_err_code(yaml::parse("a: *ref"), "UnsupportedFeature");
  expect_err_code(yaml::parse("a: !!str 123"), "UnsupportedFeature");
  expect_err_code(yaml::parse("? a\\n: b"), "UnsupportedFeature");
  expect_err_code(yaml::parse("[1, 2]: val"), "UnsupportedKey");
  expect_err_code(yaml::parse("%TAG !e! tag:example.com,2000:\\n---\\na: 1"), "UnsupportedFeature");
  // Multiple documents & trailing garbage
  expect_err_code(yaml::parse("---\\na: 1\\n---\\nb: 2"), "MultipleDocuments");
  expect_err_code(yaml::parse("a: 1\\n...\\nextra"), "TrailingContent");
  // Max depth guard
  expect_err_code(yaml::parse_with_depth("[[[[[1]]]]]", 3), "MaxDepthExceeded");
}

test "C9: lossless quoting torture and stringify_with options" {
  let tricky: Array[string] = [
    "",
    "null",
    "Null",
    "~",
    "true",
    "FALSE",
    "42",
    "-3.14",
    "0x10",
    "0o77",
    ".inf",
    "-.nan",
    "---",
    "...",
    " leading",
    "trailing ",
    "a: b",
    "a #comment",
    "- dash",
    "[flow]",
    "{map}",
    "line1\\nline2\\t\\"q\\"\\\\slash",
    "safe_plain_string",
    "NO",
  ];
  let emitted = unwrap_ok(yaml::stringify_value(tricky));
  let decoded = unwrap_ok(yaml::parse_as[Array[string]](emitted));
  assert_eq(decoded, tricky);

  // sort_keys, indent: 4, trailing_newline: true
  let opts = yaml::default_options();
  opts.indent = 4;
  opts.sort_keys = true;
  opts.trailing_newline = true;
  let m = Map[string, number]();
  m.set("z", 1);
  m.set("a", 2);
  let sorted_out = unwrap_ok(yaml::stringify_value_with(m, opts));
  assert_eq(sorted_out, "a: 2\\nz: 1\\n");

  let bad_opts = yaml::default_options();
  bad_opts.indent = 0;
  expect_err_code(yaml::stringify_with(YamlValue::Null, bad_opts), "InvalidOption");
}

test "C10: generic reflection stringify_value and parse_as[T] across all SPL types" {
  let labels = Map[string, string]();
  labels.set("env", "prod");
  labels.set("tier", "edge");
  let tags = Set[string]();
  tags.add("v6");
  tags.add("wasm");

  let cfg = AppConfig {
    name: "gateway",
    endpoints: [
      Endpoint { host: "10.0.0.1", port: 443, tls: Some(true) },
      Endpoint { host: "10.0.0.2", port: 80, tls: None },
    ],
    labels: labels,
    coords: (52.23, 21.01),
    tags: tags,
  };

  let text = unwrap_ok(yaml::stringify_value(cfg));
  let back = unwrap_ok(yaml::parse_as[AppConfig](text));
  assert_eq(back.name, "gateway");
  assert_eq(back.endpoints.len(), 2);
  match back.endpoints[0] {
    Some(ep) => {
      assert_eq(ep.host, "10.0.0.1");
      assert_eq(ep.port, 443);
      assert_eq(ep.tls, Some(true));
    },
    None => panic("missing ep 0"),
  }
  match back.endpoints[1] {
    Some(ep) => {
      assert_eq(ep.tls.is_none(), true);
    },
    None => panic("missing ep 1"),
  }
  assert_eq(back.labels.get("env"), Some("prod"));
  assert_eq(back.coords.0, 52.23);
  assert_eq(back.coords.1, 21.01);
  assert_eq(back.tags.has("v6"), true);
  assert_eq(back.tags.has("wasm"), true);
  // Invariant Array descriptor check on deserialized array
  let ep_obj: Object = back.endpoints;
  assert_eq(ep_obj is Array[Endpoint], true);
  assert_eq(ep_obj is Array[Object], false);

  // Structural records, unions, bigints, ranges, Result, and all Enum payload shapes
  let rec = { title: "ok", count: 7 };
  let rec_y = unwrap_ok(yaml::stringify_value(rec));
  let rec_back = unwrap_ok(yaml::parse_as[{ title: string, count: number }](rec_y));
  assert_eq(rec_back.title, "ok");
  assert_eq(rec_back.count, 7);

  let cmds: Array[Command] = [
    Command::Ping,
    Command::Echo("hello"),
    Command::WrapList([1, 2, 3]),
    Command::Move(10, -5),
    Command::Deploy { env: "staging", replicas: 3, canary: None },
  ];
  let cmds_y = unwrap_ok(yaml::stringify_value(cmds));
  let cmds_back = unwrap_ok(yaml::parse_as[Array[Command]](cmds_y));
  assert_eq(cmds_back, cmds);

  // Omitted Option field in enum struct variant defaults to None
  let dep = unwrap_ok(yaml::parse_as[Command]("Deploy:\\n  env: prod\\n  replicas: 5\\n"));
  assert_eq(dep, Command::Deploy { env: "prod", replicas: 5, canary: None });

  // Union & bigint round-trip
  let u1 = unwrap_ok(yaml::parse_as[number | string]("123"));
  assert_eq(u1, 123);
  let u2 = unwrap_ok(yaml::parse_as[number | string]("abc"));
  assert_eq(u2, "abc");
  assert_eq(unwrap_ok(yaml::stringify_value(42n)), "42");
  assert_eq(unwrap_ok(yaml::parse_as[bigint]("42")), 42n);
  expect_err_code(yaml::stringify_value(99999999999999999999n), "BigIntOutOfRange");
  expect_err_code(yaml::parse_as[bigint]("3.5"), "NotAnInteger");

  // Range serializes as sequence
  assert_eq(unwrap_ok(yaml::stringify_value(range(1, 4))), "- 1\\n- 2\\n- 3");
}

test "C11-C12: DAG shared refs allowed, cycles rejected, unsupported types & prototype keys safe" {
  // DAG (shared child referenced twice) MUST succeed!
  let leaf = DagNode { label: "leaf", left: None, right: None };
  let root = DagNode { label: "root", left: Some(leaf), right: Some(leaf) };
  let dag_y = unwrap_ok(yaml::stringify_value(root));
  let dag_back = unwrap_ok(yaml::parse_as[DagNode](dag_y));
  assert_eq(dag_back.label, "root");

  // True cycle in struct MUST fail with CyclicReference!
  let cyc = DagNode { label: "loop", left: None, right: None };
  cyc.left = Some(cyc);
  expect_err_code(yaml::stringify_value(cyc), "CyclicReference");

  // True cycle in Array[Object] MUST fail with CyclicReference!
  let arr: Array[Object] = [];
  arr.push(arr);
  expect_err_code(yaml::stringify_value(arr), "CyclicReference");

  // Unsupported closure MUST fail with UnsupportedType!
  let f = (x: number) => x + 1;
  expect_err_code(yaml::stringify_value(f), "UnsupportedType");

  // Strict missing required field & unknown field (including prototype keys!)
  expect_err_code(yaml::parse_as[Endpoint]("host: a\\n"), "MissingField");
  expect_err_code(yaml::parse_as[Endpoint]("host: a\\nport: 80\\n__proto__: bad\\n"), "UnknownField");
  expect_err_code(yaml::parse_as[Endpoint]("host: a\\nport: 80\\nconstructor: bad\\n"), "UnknownField");

  // Prototype keys in untyped YamlValue::Map work cleanly without polluting JS objects
  let proto_val = unwrap_ok(yaml::parse("__proto__: 1\\nconstructor: 2\\ntoString: 3\\n"));
  match proto_val {
    YamlValue::Map(m) => {
      assert_eq(m.get("__proto__"), Some(YamlValue::Num(1)));
      assert_eq(m.get("constructor"), Some(YamlValue::Num(2)));
      assert_eq(m.get("toString"), Some(YamlValue::Num(3)));
    },
    _ => panic("expected map"),
  }
}

test "C13: surrogate pair 8-digit unicode escapes, multiline plain scalars, empty block scalars, Result round-trip, and exact line/col/path diagnostics" {
  // 8-digit Unicode surrogate pair escape (\U0001F600 -> 😀)
  let emoji_val = unwrap_ok(yaml::parse("\\"\\\\U0001F600\\""));
  assert_eq(emoji_val, YamlValue::Str("\u{1F600}"));
  let emoji_rt = unwrap_ok(yaml::parse(unwrap_ok(yaml::stringify(emoji_val))));
  assert_eq(emoji_rt, emoji_val);

  // Multiline plain scalar
  let ml = unwrap_ok(yaml::parse("desc: hello\\n  world\\n\\n  para2\\nnext: 1\\n"));
  match ml {
    YamlValue::Map(m) => {
      assert_eq(m.get("desc"), Some(YamlValue::Str("hello world\\npara2")));
      assert_eq(m.get("next"), Some(YamlValue::Num(1)));
    },
    _ => panic("expected map"),
  }

  // Empty block scalars
  let eb = unwrap_ok(yaml::parse("a: |\\nb: |-\\nc: |+\\n\\nd: 1\\n"));
  match eb {
    YamlValue::Map(m) => {
      assert_eq(m.get("a"), Some(YamlValue::Str("")));
      assert_eq(m.get("b"), Some(YamlValue::Str("")));
      assert_eq(m.get("c"), Some(YamlValue::Str("\\n")));
      assert_eq(m.get("d"), Some(YamlValue::Num(1)));
    },
    _ => panic("expected map"),
  }

  // Result[Endpoint, string] round-trip
  let r_ok: Result[Endpoint, string] = Ok(Endpoint { host: "h", port: 80, tls: None });
  let r_ok_y = unwrap_ok(yaml::stringify_value(r_ok));
  assert_eq(unwrap_ok(yaml::parse_as[Result[Endpoint, string]](r_ok_y)), r_ok);
  let r_err: Result[Endpoint, string] = Err("timeout");
  let r_err_y = unwrap_ok(yaml::stringify_value(r_err));
  assert_eq(unwrap_ok(yaml::parse_as[Result[Endpoint, string]](r_err_y)), r_err);

  // Exact 1-indexed line/col on parse error
  match yaml::parse("first: 1\\nfirst: 2\\n") {
    Ok(_) => panic("expected DuplicateKey"),
    Err(e) => {
      assert_eq(e.code, "DuplicateKey");
      assert_eq(e.line, 2);
      assert_eq(e.col, 1);
    },
  }

  // Exact JSONPath on nested materialize error
  match yaml::parse_as[AppConfig]("name: app\\nendpoints:\\n  - host: a\\n    port: 80\\n  - host: b\\n    port: not_a_num\\nlabels: {}\\ncoords: [1, 2]\\ntags: []\\n") {
    Ok(_) => panic("expected TypeMismatch"),
    Err(e) => {
      assert_eq(e.code, "TypeMismatch");
      assert_eq(e.path, "$.endpoints[1].port");
    },
  }
}
`;

test("C1-C12: comprehensive consumer stress & soundness suite passes on both ESM JS and WasmGC", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-yaml-stress-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    const yamlPathToml = STD_YAML_DIR.replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]\nname = "yaml_stress"\nversion = "0.1.0"\nkind = "lib"\nentry = "src/lib.spl"\n\n[dependencies]\nyaml = { path = "${yamlPathToml}" }\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(tmpDir, "src", "lib.spl"), CONSUMER_MAIN, "utf8");

    const jsPkg = await compileAndLoadPackage(tmpDir);
    const jsRootTests = jsPkg.tests.filter((t) => t.isRootPkg);
    assert.equal(jsRootTests.length, 9);
    for (const t of jsRootTests) {
      await t.run();
    }

    const wasmPkg = await compileAndLoadPackageWasm(tmpDir);
    const wasmRootTests = wasmPkg.tests.filter((t) => t.isRootPkg);
    assert.equal(wasmRootTests.length, 9);
    for (const t of wasmRootTests) {
      await t.run();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
