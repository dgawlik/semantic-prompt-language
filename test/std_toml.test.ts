import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { compileAndLoadPackage, compileAndLoadPackageWasm, createDeniedTestFx } from "../src/index.js";

const CLI = path.resolve("dist/src/cli.js");
const TOML_PKG = path.resolve("std/toml");

test("std/toml passes spl check on both JS and native WasmGC, and audits as 100% pure", () => {
  const jsOut = execFileSync(process.execPath, [CLI, "check", TOML_PKG, "--all-tests"], { encoding: "utf8" });
  assert.match(jsOut, /OK \(toml\): 2 module\(s\), 5\/5 test\(s\) passed/);

  const wasmOut = execFileSync(
    process.execPath,
    [CLI, "check", TOML_PKG, "--target", "wasm-gc", "--all-tests"],
    { encoding: "utf8" }
  );
  assert.match(wasmOut, /OK \(toml\): 2 module\(s\), 5\/5 test\(s\) passed/);

  const auditOut = execFileSync(process.execPath, [CLI, "audit", TOML_PKG], { encoding: "utf8" });
  assert.match(auditOut, /Total effects: \(pure\)/);
});

test("std/toml can be imported as a dependency and reads real spl.toml manifests on both JS and WasmGC", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-toml-consumer-"));
  try {
    const tomlRel = path.relative(tmpDir, TOML_PKG).replace(/\\/g, "/");
    const realManifest = fs.readFileSync(path.resolve("examples/wasm-game/spl.toml"), "utf8");

    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]
name = "toml_consumer"
version = "0.1.0"
kind = "app"
entry = "src/main.spl"

[dependencies]
toml = { path = "${tomlRel}" }
`,
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "src/main.spl"),
      `module toml_consumer;

import toml::{TomlValue, parse, toml_get_path};

pub fn inspect_manifest(raw: string) -> string {
  let doc = match parse(raw) {
    Ok(v) => v,
    Err(e) => return \`ERR:\${e.code}:\${e.message}\`,
  };
  let name = match toml_get_path(doc, "package.name") {
    Some(TomlValue::TStr(s)) => s,
    _ => "?",
  };
  let dep_path = match toml_get_path(doc, "dependencies.wasm_bridge.path") {
    Some(TomlValue::TStr(s)) => s,
    _ => "?",
  };
  let timeout = match toml_get_path(doc, "test.timeout_ms") {
    Some(TomlValue::TNum(n)) => n.to[string](),
    _ => "?",
  };
  \`\${name}|\${dep_path}|\${timeout}\`
}

pub fn main() -> string {
  inspect_manifest("[package]\\nname = \\"demo\\"\\n[test]\\ntimeout_ms = 1234\\n[dependencies]\\nwasm_bridge = { path = \\"./b\\" }\\n")
}

test "consumer reads TOML manifest" {
  assert_eq(main(), "demo|./b|1234");
}
`,
      "utf8"
    );

    const jsPkg = await compileAndLoadPackage(tmpDir);
    const wasmPkg = await compileAndLoadPackageWasm(tmpDir);

    assert.equal(await jsPkg.exports.inspect_manifest(realManifest), "wasm_game|./deps/wasm_bridge|5000");
    assert.equal(await wasmPkg.exports.inspect_manifest(realManifest), "wasm_game|./deps/wasm_bridge|5000");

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
