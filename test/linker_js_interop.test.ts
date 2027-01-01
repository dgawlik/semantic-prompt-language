import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SplCompileError } from "../src/ast.js";
import { extractJsPackageBindings } from "../src/js_binder.js";
import { compileAndLoadPackage, linkAndCheckPackage } from "../src/linker.js";
import { scaffoldPackage } from "../src/package.js";

test("JS/TS auto-binder applies sound RUNTIME.md §5.1 mapping", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-jsbind-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "index.d.ts"),
      `
      export interface Config {
        host: string;
        port?: number;
      }
      export class DbPool {}
      export function format(name: string, prefix?: string): string;
      export function lookup(key: string): string | undefined;
      export function ping(url: string): Promise<boolean>;
      export function logOnly(msg: string): void;
      export function tricky(x: keyof Config): unknown;
      `,
      "utf8"
    );

    const res = extractJsPackageBindings("my_js", tmp);
    assert.match(res.splSource, /pub type DbPool = JsRef\[JsValue\];/);
    assert.match(res.splSource, /port: Option\[number\]/);
    assert.match(res.splSource, /pub extern fn format\(name: string, prefix: Option\[string\]\) -> string/);
    assert.match(res.splSource, /pub extern fn lookup\(key: string\) -> Option\[string\]/);
    assert.match(res.splSource, /pub async extern fn ping\(url: string\) -> boolean/);
    assert.match(res.splSource, /pub extern fn logOnly\(msg: string\) -> Null/);
    assert.match(res.splSource, /pub extern fn tricky\(x: JsValue\) -> JsValue/);
    assert.deepEqual(res.effects, ["ffi", "ffi_async"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("multi-file linker links intra-package submodules, SPL deps, and live JS/TS deps end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-link-"));
  try {
    // 1. JS/TS dependency with .d.ts + real ESM .mjs runtime implementation
    const jsDir = path.join(tmp, "js_math");
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(
      path.join(jsDir, "package.json"),
      JSON.stringify({ name: "js_math", type: "module", main: "index.mjs", types: "index.d.ts" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(jsDir, "index.d.ts"),
      `
      export function multiply(a: number, b?: number): number;
      export function asyncUpper(s: string): Promise<string>;
      export function findTag(x: number): string | undefined;
      `,
      "utf8"
    );
    fs.writeFileSync(
      path.join(jsDir, "index.mjs"),
      `
      export function multiply(a, b = 10) { return a * b; }
      export async function asyncUpper(s) { return s.toUpperCase(); }
      export function findTag(x) { return x > 0 ? "pos" : undefined; }
      `,
      "utf8"
    );

    // 2. SPL library dependency
    const libDir = path.join(tmp, "spl_lib");
    scaffoldPackage(libDir, { kind: "lib", name: "spl_lib" });
    fs.writeFileSync(
      path.join(libDir, "src/lib.spl"),
      `
      module spl_lib;
      fn secret_helper(n: number) -> number { n + 1 }
      pub fn triple(n: number) -> number { n * 3 }
      `,
      "utf8"
    );

    // 3. App package with sibling submodule `src/helpers.spl` importing both deps
    const appDir = path.join(tmp, "my_app");
    scaffoldPackage(appDir, { kind: "app", name: "my_app" });
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      [
        "[package]",
        'name = "my_app"',
        'version = "0.1.0"',
        'kind = "app"',
        "",
        "[dependencies]",
        'spl_lib = { path = "../spl_lib" }',
        'js_math = { path = "../js_math" }',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(appDir, "src/helpers.spl"),
      `
      module helpers;
      import spl_lib::{triple};
      pub fn sixfold(n: number) -> number {
        triple(n) * 2
      }
      `,
      "utf8"
    );
    fs.writeFileSync(
      path.join(appDir, "src/main.spl"),
      `
      module my_app;
      import self::helpers::{sixfold};
      import js_math;

      pub fn main() -> Result[string, Error] {
        let base = sixfold(3);
        let scaled = js_math.multiply(base, None)?;
        let tag_opt = js_math.findTag(scaled)?;
        let tag = tag_opt.unwrap_or("none");
        let loud = js_math.asyncUpper(tag)?;
        Ok(\`\${loud}:\${scaled.to[string]()}\`)
      }
      `,
      "utf8"
    );

    const loaded = await compileAndLoadPackage(appDir);
    const out = await loaded.exports.main();
    assert.deepEqual(out, { tag: "Ok", values: ["POS:180"] });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("linker rejects circular module imports (E_IMPORT_CYCLE) and private imports (E_PRIVATE_SYMBOL)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-link-err-"));
  try {
    // 1. Circular imports: a -> b -> a
    const cycDir = path.join(tmp, "cyc");
    scaffoldPackage(cycDir, { kind: "app", name: "cyc" });
    fs.writeFileSync(path.join(cycDir, "src/main.spl"), "import self::a;\npub fn main() -> number { 1 }\n", "utf8");
    fs.writeFileSync(path.join(cycDir, "src/a.spl"), "import self::b;\npub fn fa() -> number { 1 }\n", "utf8");
    fs.writeFileSync(path.join(cycDir, "src/b.spl"), "import self::a;\npub fn fb() -> number { 2 }\n", "utf8");
    await assert.rejects(
      () => linkAndCheckPackage(cycDir),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_IMPORT_CYCLE"
    );

    // 2. Private symbol import
    const privDir = path.join(tmp, "priv");
    scaffoldPackage(privDir, { kind: "app", name: "priv" });
    fs.writeFileSync(path.join(privDir, "src/secret.spl"), "fn hidden() -> number { 99 }\n", "utf8");
    fs.writeFileSync(path.join(privDir, "src/main.spl"), "import self::secret::{hidden};\npub fn main() -> number { hidden() }\n", "utf8");
    await assert.rejects(
      () => linkAndCheckPackage(privDir),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_PRIVATE_SYMBOL"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
