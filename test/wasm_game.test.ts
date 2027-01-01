import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { compileAndLoadPackage } from "../src/index.js";

const GAME_DIR = path.resolve("examples/wasm-game");
const CLI = path.resolve("dist/src/cli.js");

test("examples/wasm-game passes spl check --all-tests, spl audit, and compiles SPL -> JS -> valid WebAssembly", async () => {
  // 1. spl check --all-tests (typechecks all 5 modules + runs all 4 SPL unit tests)
  const checkOut = execFileSync(process.execPath, [CLI, "check", GAME_DIR, "--all-tests"], { encoding: "utf8" });
  assert.match(checkOut, /4\/4 test\(s\) passed/);

  // 2. Run SPL -> JS -> WASM build pipeline
  const buildOut = execFileSync(process.execPath, [path.join(GAME_DIR, "scripts/build_wasm.mjs")], { encoding: "utf8" });
  assert.match(buildOut, /Compiled SPL -> JS -> WASM successfully/);

  const wasmPath = path.join(GAME_DIR, "dist/game.wasm");
  const kernelJsPath = path.join(GAME_DIR, "dist/kernel.js");
  assert.equal(fs.existsSync(wasmPath), true);

  const wasmBytes = fs.readFileSync(wasmPath);
  assert.equal(WebAssembly.validate(wasmBytes), true);

  // 3. Instantiate compiled WASM module and verify all 10 SPL kernel exports bit-for-bit
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const wasm = instance.exports as Record<string, (...args: number[]) => number>;

  assert.equal(wasm.step_ball_x(10, 1), 11);
  assert.equal(wasm.step_ball_y(4, 1), 5);
  assert.equal(wasm.clamp_paddle(-5, 15), 0);
  assert.equal(wasm.clamp_paddle(20, 15), 15);
  assert.equal(wasm.move_paddle_x(8, 1, 2, 15), 10);
  assert.equal(wasm.bounce_wall_vx(0, -1, 20), 1);
  assert.equal(wasm.bounce_wall_vx(19, 1, 20), -1);
  assert.equal(wasm.bounce_ceiling_vy(0, -1), 1);
  assert.equal(wasm.paddle_hit(10, 11, 8, 5, 11), 1);
  assert.equal(wasm.paddle_hit(1, 11, 8, 5, 11), 0);
  assert.equal(wasm.compute_deflect_vx(8, 8, 5, 1), -1);
  assert.equal(wasm.compute_deflect_vx(12, 8, 5, -1), 1);
  assert.equal(wasm.next_score(20, 1), 30);
  assert.equal(wasm.next_lives(3, 1), 2);

  // 4. Invoke SPL's `verify_kernel_wasm(kernelJs)` through live `wasm_bridge` JS/TS dependency!
  const loaded = await compileAndLoadPackage(GAME_DIR);
  const kernelJs = fs.readFileSync(kernelJsPath, "utf8");
  const verifyRes = await loaded.exports.verify_kernel_wasm(kernelJs);
  assert.deepEqual(verifyRes, { tag: "Ok", values: [wasmBytes.byteLength] });
});
