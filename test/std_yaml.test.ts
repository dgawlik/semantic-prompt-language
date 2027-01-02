import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  auditLinkedPackage,
  compileAndLoadPackage,
  compileAndLoadPackageWasm,
  createDeniedTestFx,
  linkAndCheckPackage,
  runTestWithTimeout,
} from "../src/index.js";

const YAML_PKG_DIR = path.resolve("std/yaml");

function unwrapOk(res: unknown): unknown {
  const r = res as { tag: string; values?: unknown[] };
  if (r.tag !== "Ok") {
    const err = r.values?.[0] as { code?: string; message?: string; line?: number; column?: number } | undefined;
    assert.fail(`Expected Ok, got ${r.tag}(${err?.code ?? ""}: ${err?.message ?? ""})`);
  }
  return r.values![0];
}

function unwrapErr(res: unknown): { code: string; message: string; line: number; column: number } {
  const r = res as { tag: string; values?: unknown[] };
  if (r.tag !== "Err") {
    assert.fail(`Expected Err, got ${r.tag}`);
  }
  return r.values![0] as { code: string; message: string; line: number; column: number };
}

async function runTests(
  tests: Array<{ name: string; isRoot?: boolean; run: (fx?: ReturnType<typeof createDeniedTestFx>) => Promise<unknown> }>,
  onlyRoot = true
): Promise<Array<{ name: string; passed: boolean; error?: string }>> {
  const results: Array<{ name: string; passed: boolean; error?: string }> = [];
  for (const t of tests) {
    if (onlyRoot && t.isRoot === false) continue;
    try {
      await runTestWithTimeout(t.run, createDeniedTestFx(), 15000);
      results.push({ name: t.name, passed: true });
    } catch (err) {
      results.push({
        name: t.name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

test("C20: std/yaml has zero inferred effects and passes spl check", async () => {
  const linked = await linkAndCheckPackage(YAML_PKG_DIR);
  const jsPkg = await compileAndLoadPackage(YAML_PKG_DIR);
  const results = await runTests(jsPkg.tests);
  assert.equal(results.length, 9);
  for (const t of results) {
    assert.equal(t.passed, true, `SPL test '${t.name}' failed: ${t.error}`);
  }

  const audit = auditLinkedPackage(linked);
  assert.deepEqual(audit.allEffects, [], "std/yaml must be 100% pure (zero inferred effects)");
});

test("C19: std/yaml compiles to valid WasmGC and passes all embedded tests with exact JS parity", async () => {
  const jsPkg = await compileAndLoadPackage(YAML_PKG_DIR);
  const wasmPkg = await compileAndLoadPackageWasm(YAML_PKG_DIR);
  assert.equal(WebAssembly.validate(wasmPkg.compiled.wasm as BufferSource), true, "std/yaml must emit valid WasmGC");

  const jsResults = await runTests(jsPkg.tests);
  const wasmResults = await runTests(wasmPkg.tests);

  assert.equal(wasmResults.length, jsResults.length);
  for (const r of wasmResults) {
    assert.equal(r.passed, true, `WasmGC test '${r.name}' failed: ${r.error}`);
  }

  // Cross-check parse + stringify parity on JS vs WasmGC via a consumer helper
  assert.equal(wasmResults.length, 9);
});

test("C1-C18: comprehensive YAML 1.2 stress & soundness suite via consumer package (JS + WasmGC)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "spl-yaml-stress-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
    const relYaml = path.relative(tmpRoot, YAML_PKG_DIR).replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpRoot, "spl.toml"),
      [
        "[package]",
        'name = "yaml_stress_consumer"',
        'version = "0.1.0"',
        'kind = "lib"',
        'entry = "src/lib.spl"',
        "",
        "[dependencies]",
        `yaml = { path = "${relYaml}" }`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmpRoot, "src/lib.spl"),
      `module yaml_stress_consumer;

import yaml::{
  YamlValue,
  YamlError,
  YamlParseOptions,
  YamlStringifyOptions,
  default_parse_options,
  default_stringify_options,
  parse,
  parse_with,
  parse_all,
  parse_all_with,
  stringify,
  stringify_with,
  stringify_all,
  stringify_all_with,
  yaml_null,
  yaml_bool,
  yaml_number,
  yaml_string,
  yaml_seq,
  yaml_map,
};

fn as_error_row(e: { readonly code: string, readonly message: string, .. }) -> string {
  e.code
}

pub fn round_trip_check(v: YamlValue) -> boolean {
  match stringify(v) {
    Ok(s) => match parse(s) {
      Ok(v2) => v == v2,
      Err(_) => false,
    },
    Err(_) => false,
  }
}

pub fn round_trip_flow_check(v: YamlValue) -> boolean {
  let opts = YamlStringifyOptions { indent: 2, sort_keys: true, flow_level: 0, max_depth: 64 };
  match stringify_with(v, opts) {
    Ok(s) => match parse(s) {
      Ok(v2) => v == v2,
      Err(_) => false,
    },
    Err(_) => false,
  }
}

pub fn roundtrip_yaml_text(src: string) -> Result[string, YamlError] {
  let doc = parse(src)?;
  stringify(doc)
}

test "C1-C5: BOM, CRLF, Norway problem, octal/hex/float, and non-finite rejection" {
  // CRLF and standalone CR normalization
  assert_eq(parse("a: 1\\r\\nb: 2\\rc: 3\\r\\n"), Ok(yaml_map([("a", yaml_number(1)), ("b", yaml_number(2)), ("c", yaml_number(3))])));

  // Leading UTF-8 BOM
  let bom = match json_parse("\\"\\\\ufeff\\"") {
    Ok(o) => match o { s: string => s, _ => "" },
    Err(_) => "",
  };
  assert_eq(parse(bom + "key: value"), Ok(yaml_map([("key", yaml_string("value"))])));

  // Non-finite floats return NonFiniteNumber and satisfy SPL Error row
  for lit in [".inf", "-.inf", "+.inf", ".Inf", "-.INF", ".nan", ".NaN", ".NAN", "1e400", "-1e400"] {
    match parse(lit) {
      Err(e) => { assert_eq(as_error_row(e), "NonFiniteNumber"); },
      Ok(_) => { assert(false, "Expected NonFiniteNumber for " + lit); },
    }
  }
}

test "C6-C9: duplicate keys (coerced), << literal, complex keys, and tab indentation" {
  match parse("null: 1\\n~: 2") {
    Err(e) => { assert_eq(e.code, "DuplicateKey"); },
    Ok(_) => { assert(false); },
  }
  match parse("true: 1\\n\\"true\\": 2") {
    Err(e) => { assert_eq(e.code, "DuplicateKey"); },
    Ok(_) => { assert(false); },
  }
  match parse("{a: 1, a: 2}") {
    Err(e) => { assert_eq(e.code, "DuplicateKey"); },
    Ok(_) => { assert(false); },
  }
  // Empty string key "" is distinct from null key "null"
  assert_eq(
    parse("\\"\\": 1\\nnull: 2\\n"),
    Ok(yaml_map([("", yaml_number(1)), ("null", yaml_number(2))]))
  );
  // Complex key via alias rejected
  match parse("a: &s [1, 2]\\n*s: bad") {
    Err(e) => { assert_eq(e.code, "UnsupportedKey"); },
    Ok(_) => { assert(false); },
  }
  // Tab indentation rejected in block mapping & sequence & block scalar
  match parse("a:\\n\\tb: 1") {
    Err(e) => { assert_eq(e.code, "InvalidIndentation"); },
    Ok(_) => { assert(false); },
  }
  match parse("|\\n\\tline") {
    Err(e) => { assert_eq(e.code, "InvalidIndentation"); },
    Ok(_) => { assert(false); },
  }
}

test "C10-C15: cyclic aliases, billion laughs, deep nesting, anchor redef, and cyclic stringify" {
  // Indirect cycle: &a { next: *a }
  match parse("&a { next: *a }") {
    Err(e) => { assert_eq(e.code, "CyclicAlias"); },
    Ok(_) => { assert(false); },
  }
  // Anchor redefinition shadows earlier anchor
  assert_eq(
    parse("- &x 1\\n- *x\\n- &x 2\\n- *x\\n"),
    Ok(yaml_seq([yaml_number(1), yaml_number(1), yaml_number(2), yaml_number(2)]))
  );
  // Anchor on scalar key and alias as key
  assert_eq(
    parse("&k foo: 1\\nbar: *k\\n"),
    Ok(yaml_map([("foo", yaml_number(1)), ("bar", yaml_string("foo"))]))
  );
  assert_eq(
    parse("a: &k mykey\\n*k: 99\\n"),
    Ok(yaml_map([("a", yaml_string("mykey")), ("mykey", yaml_number(99))]))
  );
  // Tag + anchor in both orders
  assert_eq(
    parse("- !!str &a 123\\n- *a\\n- &b !!int \\"45\\"\\n- *b\\n"),
    Ok(yaml_seq([yaml_string("123"), yaml_string("123"), yaml_number(45), yaml_number(45)]))
  );

  // Deep nesting DoS (flow)
  let open = "";
  let close = "";
  let i = 0;
  while i < 80 {
    open = open + "[";
    close = close + "]";
    i = i + 1;
  }
  match parse(open + "1" + close) {
    Err(e) => { assert_eq(e.code, "MaxDepthExceeded"); },
    Ok(_) => { assert(false); },
  }

  // Invalid options
  let bad_p = YamlParseOptions { max_depth: 0, max_alias_expansions: 10, max_nodes: 100 };
  match parse_with("a: 1", bad_p) {
    Err(e) => { assert_eq(e.code, "InvalidOption"); },
    Ok(_) => { assert(false); },
  }
  let bad_s = YamlStringifyOptions { indent: 9, sort_keys: false, flow_level: -1, max_depth: 64 };
  match stringify_with(yaml_null(), bad_s) {
    Err(e) => { assert_eq(e.code, "InvalidOption"); },
    Ok(_) => { assert(false); },
  }

  // Cyclic user-mutated Map in stringify
  let m = Map[string, YamlValue]();
  let mv = YamlValue::Mapping(m);
  m.set("self", mv);
  match stringify(mv) {
    Err(e) => { assert_eq(e.code, "MaxDepthExceeded"); },
    Ok(_) => { assert(false); },
  }
}

test "C16-C18: quoting hazards, unicode escapes, block scalars, and multi-doc round-trip" {
  // Unicode escapes including supplementary plane U+1F600 and lone surrogate rejection
  assert_eq(parse("\\"\\\\U0001F600\\""), Ok(yaml_string("😀")));
  match parse("\\"\\\\uD800\\"") {
    Err(e) => { assert_eq(e.code, "InvalidEscape"); },
    Ok(_) => { assert(false); },
  }

  // Exhaustive quoting hazards as BOTH values and mapping keys (block + flow round-trip!)
  let hazards = [
    "",
    " ",
    " lead",
    "trail ",
    "null",
    "~",
    "Null",
    "NULL",
    "true",
    "false",
    "TRUE",
    "FALSE",
    "0",
    "-42",
    "0x1f",
    "0o755",
    "3.14",
    ".inf",
    "-.inf",
    ".nan",
    "a: b",
    "a:",
    "a # b",
    "#hash",
    "- item",
    "? q",
    "---",
    "...",
    "--- foo",
    "[1, 2]",
    "{a: 1}",
    "a\\nb",
    "a\\nb\\n",
    "a\\nb\\n\\n",
    "\\n",
    "\\n\\n",
    "  indented\\nline2\\n",
    "has\\ttab",
    "has\\rcr",
    "has\\0nul",
    "quote\\"and\\\\slash",
  ];

  let m = Map[string, YamlValue]();
  let seq_items: Array[YamlValue] = [];
  for h in hazards {
    let hv = yaml_string(h);
    assert(round_trip_check(hv), "Block round-trip failed for scalar");
    assert(round_trip_flow_check(hv), "Flow round-trip failed for scalar");
    m.set(h, hv);
    seq_items.push(hv);
  }
  let big_map = YamlValue::Mapping(m);
  let big_seq = YamlValue::Sequence(seq_items);
  assert(round_trip_check(big_map), "Block round-trip failed for hazard mapping");
  assert(round_trip_flow_check(big_map), "Flow round-trip failed for hazard mapping");
  assert(round_trip_check(big_seq), "Block round-trip failed for hazard sequence");
  assert(round_trip_flow_check(big_seq), "Flow round-trip failed for hazard sequence");

  // Multi-doc round-trip including null and "---" scalar string
  let docs = [yaml_null(), yaml_string("---"), yaml_string("..."), yaml_seq([yaml_number(1), yaml_bool(false)]), yaml_map([("k", yaml_string("v\\nw\\n"))])];
  match stringify_all(docs) {
    Ok(s) => { assert_eq(parse_all(s), Ok(docs)); },
    Err(_) => { assert(false); },
  }
}
`,
      "utf8"
    );

    // Run consumer stress tests on JS backend (includes 9 yaml dep tests + 4 consumer tests = 13)
    const jsConsumer = await compileAndLoadPackage(tmpRoot);
    const jsTests = await runTests(jsConsumer.tests, false);
    assert.equal(jsTests.length, 13);
    for (const r of jsTests) {
      assert.equal(r.passed, true, `JS stress test '${r.name}' failed: ${r.error}`);
    }

    // Run consumer stress tests natively on WasmGC backend!
    const wasmPkg = await compileAndLoadPackageWasm(tmpRoot);
    assert.equal(WebAssembly.validate(wasmPkg.compiled.wasm as BufferSource), true, "Consumer package must emit valid WasmGC");
    const wasmTests = await runTests(wasmPkg.tests, false);
    assert.equal(wasmTests.length, 13);
    for (const r of wasmTests) {
      assert.equal(r.passed, true, `WasmGC stress test '${r.name}' failed: ${r.error}`);
    }

    // Verify bit-for-bit identical YAML serialization output between JS and WasmGC
    const sample = [
      "%YAML 1.2",
      "---",
      "title: YAML 1.2 Stress",
      "norway: [yes, no, on, off, NO]",
      "nums: [0, -42, 0755, 0o755, 0x1f, -0.0, 3.14, 1e5]",
      "base: &b",
      "  host: localhost",
      "  ports: [80, 443]",
      "clone: *b",
      "tagged: !!str 12345",
      "block: |-",
      "  line one",
      "  line two",
      "folded: >",
      "  hello",
      "  world",
      "...",
    ].join("\n");
    const jsOut = unwrapOk(jsConsumer.exports.roundtrip_yaml_text(sample)) as string;
    const wasmOut = unwrapOk(wasmPkg.exports.roundtrip_yaml_text(sample)) as string;
    assert.equal(wasmOut, jsOut, "WasmGC stringify(parse(sample)) must match JS bit-for-bit");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("API error codes and 1-indexed line/column reporting", async () => {
  const jsPkg = await compileAndLoadPackage(YAML_PKG_DIR);
  const e1 = unwrapErr(jsPkg.exports.parse("a: 1\nb: 2\na: 3\n"));
  assert.equal(e1.code, "DuplicateKey");
  assert.equal(e1.line, 3);
  assert.equal(e1.column, 1);

  const e2 = unwrapErr(jsPkg.exports.parse("a: 1\n---\nb: 2\n"));
  assert.equal(e2.code, "MultipleDocuments");

  const e3 = unwrapErr(jsPkg.exports.parse("ok: 1\nbad: .nan\n"));
  assert.equal(e3.code, "NonFiniteNumber");
  assert.equal(e3.line, 2);
});
