import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { compileAndLoadPackage, compileAndLoadPackageWasm, createDeniedTestFx } from "../src/index.js";

const CLI = path.resolve("dist/src/cli.js");
const YAML_PKG = path.resolve("std/yaml");

test("std/yaml passes spl check on both JS and native WasmGC, and audits as 100% pure", () => {
  const jsOut = execFileSync(process.execPath, [CLI, "check", YAML_PKG, "--all-tests"], { encoding: "utf8" });
  assert.match(jsOut, /OK \(yaml\): 2 module\(s\), 6\/6 test\(s\) passed/);

  const wasmOut = execFileSync(
    process.execPath,
    [CLI, "check", YAML_PKG, "--target", "wasm-gc", "--all-tests"],
    { encoding: "utf8" }
  );
  assert.match(wasmOut, /OK \(yaml\): 2 module\(s\), 6\/6 test\(s\) passed/);

  const auditOut = execFileSync(process.execPath, [CLI, "audit", YAML_PKG], { encoding: "utf8" });
  assert.match(auditOut, /Total effects: \(pure\)/);
});

test("std/yaml can be imported as a path dependency and round-trips YAML on both JS and WasmGC", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-yaml-consumer-"));
  try {
    const yamlRel = path.relative(tmpDir, YAML_PKG).replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]
name = "yaml_consumer"
version = "0.1.0"
kind = "app"
entry = "src/main.spl"

[dependencies]
yaml = { path = "${yamlRel}" }
`,
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "src/main.spl"),
      `module yaml_consumer;

import yaml::{
  YamlValue,
  parse,
  stringify,
  yaml_get,
  yaml_at,
  yaml_map,
  yaml_seq,
  yaml_entry,
  yaml_str,
  yaml_num,
  yaml_bool,
  yaml_eq,
};

pub fn main() -> string {
  let cfg = yaml_map([
    yaml_entry("service", yaml_str("lunar")),
    yaml_entry("port", yaml_num(8080)),
    yaml_entry("tls", yaml_bool(true)),
    yaml_entry("tags", yaml_seq([yaml_str("wasm"), yaml_str("spl")])),
  ]);
  stringify(cfg)
}

test "consumer parses and round-trips yaml package" {
  let text = main();
  let parsed = match parse(text) {
    Ok(v) => v,
    Err(_) => YamlValue::YNull,
  };
  assert_eq(yaml_get(parsed, "service"), Some(YamlValue::YStr("lunar")));
  assert_eq(yaml_get(parsed, "port"), Some(YamlValue::YNum(8080)));
  let tags = match yaml_get(parsed, "tags") {
    Some(v) => v,
    None => YamlValue::YNull,
  };
  assert_eq(yaml_at(tags, 0), Some(YamlValue::YStr("wasm")));
  assert_eq(yaml_eq(parsed, match parse(stringify(parsed)) { Ok(v) => v, Err(_) => YamlValue::YNull }), true);
}
`,
      "utf8"
    );

    const jsPkg = await compileAndLoadPackage(tmpDir);
    const wasmPkg = await compileAndLoadPackageWasm(tmpDir);

    const jsOut = await jsPkg.exports.main();
    const wasmOut = await wasmPkg.exports.main();
    assert.equal(wasmOut, jsOut);
    assert.match(String(wasmOut), /service: lunar/);
    assert.match(String(wasmOut), /port: 8080/);
    assert.match(String(wasmOut), /- wasm/);

    for (const t of jsPkg.tests.filter((x) => x.isRootPkg)) {
      await t.run(createDeniedTestFx());
    }
    for (const t of wasmPkg.tests.filter((x) => x.isRootPkg)) {
      await t.run(createDeniedTestFx());
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
