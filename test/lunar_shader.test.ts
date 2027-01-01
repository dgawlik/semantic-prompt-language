import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const CLI = path.resolve("dist/src/cli.js");
const LUNAR_DIR = path.resolve("examples/lunar");

test("examples/lunar passes spl check --target wasm-gc, spl audit, and builds native WasmGC eclipse shader", async () => {
  // 1. Typecheck all SPL modules and run embedded SPL unit tests on native WasmGC
  const checkOut = execFileSync(process.execPath, [CLI, "check", LUNAR_DIR, "--target", "wasm-gc", "--all-tests"], {
    encoding: "utf8",
  });
  assert.match(checkOut, /OK \(lunar_shader\)/);
  assert.match(checkOut, /4\/4 test\(s\) passed/);

  // 2. Effect audit verifies entire lunar shader package is 100% pure
  const auditOut = execFileSync(process.execPath, [CLI, "audit", LUNAR_DIR], { encoding: "utf8" });
  assert.match(auditOut, /Total effects: \(pure\)/);
  assert.match(auditOut, /module lunar_shader::shader \[pure\]/);

  // 3. CLI run renders ASCII partial lunar eclipse preview via WasmGC
  const runOut = execFileSync(process.execPath, [CLI, "run", LUNAR_DIR, "--target", "wasm-gc"], {
    encoding: "utf8",
  });
  assert.match(runOut, /Lunar Eclipse/);

  // 4. Native SPL -> WasmGC build pipeline (`dist/shader.wasm` + `dist/shader.wasm.js`)
  const buildScript = path.join(LUNAR_DIR, "scripts/build_wasm.mjs");
  const buildOut = execFileSync(process.execPath, [buildScript], { encoding: "utf8" });
  assert.match(buildOut, /Built native SPL v6 -> WasmGC Lunar Eclipse Shader successfully/);

  const wasmPath = path.join(LUNAR_DIR, "dist/shader.wasm");
  const wasmJsPath = path.join(LUNAR_DIR, "dist/shader.wasm.js");
  const htmlPath = path.join(LUNAR_DIR, "index.html");
  assert.equal(fs.existsSync(wasmPath), true);
  assert.equal(fs.existsSync(wasmJsPath), true);
  assert.equal(fs.existsSync(htmlPath), true);

  const wasmBytes = fs.readFileSync(wasmPath);
  assert.equal(WebAssembly.validate(wasmBytes), true, "dist/shader.wasm must pass WebAssembly.validate()");

  // 5. Instantiate dist/shader.wasm natively and verify Full Moon -> Partial Ozone -> Blood Moon Totality
  const stubEnv = new Proxy({}, { get: () => () => 0 });
  const wasmInstantiate = WebAssembly.instantiate as unknown as (
    bytes: Uint8Array,
    imports: WebAssembly.Imports,
    opts?: { builtins?: string[] }
  ) => Promise<WebAssembly.WebAssemblyInstantiatedSource>;
  const { instance } = await wasmInstantiate(wasmBytes, { env: stubEnv }, { builtins: ["js-string"] });
  const shade = instance.exports.shade_eclipse_pixel as (
    px: number,
    py: number,
    w: number,
    h: number,
    t: number,
    progress: number,
    danjon: number
  ) => number;

  const unpack = (p: number) => [p & 255, (p >>> 8) & 255, (p >>> 16) & 255, (p >>> 24) & 255];

  const [fullR, fullG, fullB, fullA] = unpack(shade(32, 32, 64, 64, 0, -1.5, 0.72));
  const [skyR] = unpack(shade(1, 1, 64, 64, 0, -1.5, 0.72));
  const [bloodR, bloodG, bloodB] = unpack(shade(32, 32, 64, 64, 0, 0.0, 0.72));

  assert.equal(fullA, 255);
  assert.ok(fullR > 100 && fullR > skyR * 3, `Expected bright full moon (${fullR}) vs sky (${skyR})`);
  assert.ok(Math.abs(fullR - fullB) < 25, `Expected neutral silver full moon, got rgb(${fullR},${fullG},${fullB})`);
  assert.ok(bloodR > bloodB * 3 && bloodR > bloodG * 2, `Expected crimson blood moon, got rgb(${bloodR},${bloodG},${bloodB})`);
  assert.ok(bloodR < fullR, `Expected blood moon (${bloodR}) dimmer than full moon (${fullR})`);
});
