import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { compileAndLoad, runSplTests } from "../src/index.js";

const EXAMPLES_DIR = path.resolve("examples");
const GRAMMAR_FILE = path.resolve("grammar/spl_v6.ebnf");

const exampleFiles = fs
  .readdirSync(EXAMPLES_DIR)
  .filter((f) => f.endsWith(".spl"))
  .sort();

test("examples directory contains extensive SPL v6 example suite", () => {
  assert.ok(exampleFiles.length >= 11, `Expected at least 11 examples, found ${exampleFiles.length}`);
});

for (const file of exampleFiles) {
  test(`example ${file}: typechecks, compiles (.js + .d.ts), runs main(), and passes all embedded SPL tests`, async () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf8");
    const mod = compileAndLoad(src);
    assert.ok(mod.compiled.js.length > 0);
    assert.ok(mod.compiled.dts.length > 0);

    // Execute exported main() if present
    if (mod.exports.main) {
      const res = await mod.exports.main();
      assert.notEqual(res, undefined);
    }

    // Run every embedded SPL `test "..." { ... }` block
    const results = await runSplTests(src);
    assert.ok(results.length >= 1, `${file} should have at least one embedded SPL test`);
    for (const r of results) {
      assert.equal(r.passed, true, `${file} test '${r.name}' failed: ${r.error}`);
    }
  });
}

test("grammar/spl_v6.ebnf exists and defines core SPL v6 productions", () => {
  const ebnf = fs.readFileSync(GRAMMAR_FILE, "utf8");
  for (const prod of [
    "program",
    "struct_decl",
    "enum_decl",
    "trait_decl",
    "impl_decl",
    "effect_decl",
    "extern_fn_decl",
    "fn_decl",
    "test_decl",
    "flat_binary_or_pipe_expr",
    "with_effects_expr",
    "match_expr",
    "pattern",
  ]) {
    assert.match(ebnf, new RegExp(`^${prod}\\s*=`, "m"), `Missing EBNF production '${prod}'`);
  }
});
