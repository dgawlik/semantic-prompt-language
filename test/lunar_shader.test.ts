import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const CLI = path.resolve("dist/src/cli.js");
const LUNAR_DIR = path.resolve("examples/lunar");

test("examples/lunar passes spl check --all-tests, spl audit --diff, and compiles SPL -> JS -> valid WebAssembly lunar shader", async () => {
  // 1. Typecheck all SPL modules and run embedded SPL unit tests
  const checkOut = execFileSync(process.execPath, [CLI, "check", LUNAR_DIR, "--all-tests"], { encoding: "utf8" });
  assert.match(checkOut, /OK \(lunar_shader\)/);
  assert.match(checkOut, /4\/4 test\(s\) passed/);

  // 2. Effect audit verifies pure shader kernel + unchanged lockfile diff
  const auditOut = execFileSync(process.execPath, [CLI, "audit", LUNAR_DIR, "--diff"], { encoding: "utf8" });
  assert.match(auditOut, /module lunar_shader::shader \[pure\]/);
  assert.match(auditOut, /Lockfile Effect Diff:/);

  // 3. CLI run renders ASCII preview of the Moon from SPL
  const runOut = execFileSync(process.execPath, [CLI, "run", LUNAR_DIR], { encoding: "utf8" });
  assert.match(runOut, /Lunar Orbit/);

  // 4. Full SPL -> JS -> WebAssembly 1.0 shader build script
  const buildScript = path.join(LUNAR_DIR, "scripts/build_wasm.mjs");
  const buildOut = execFileSync(process.execPath, [buildScript], { encoding: "utf8" });
  assert.match(buildOut, /Compiled SPL -> JS -> WebAssembly Lunar Shader successfully/);

  // 5. Load & validate dist/lunar.wasm + dist/lunar.wasm.js + index.html
  const wasmPath = path.join(LUNAR_DIR, "dist/lunar.wasm");
  const wasmJsPath = path.join(LUNAR_DIR, "dist/lunar.wasm.js");
  const htmlPath = path.join(LUNAR_DIR, "index.html");
  assert.equal(fs.existsSync(wasmPath), true);
  assert.equal(fs.existsSync(wasmJsPath), true);
  assert.equal(fs.existsSync(htmlPath), true);

  const wasmBytes = fs.readFileSync(wasmPath);
  assert.equal(WebAssembly.validate(wasmBytes), true, "dist/lunar.wasm must pass WebAssembly.validate()");

  // 6. Execute live WebAssembly shader framebuffer rendering across phases, eclipse & animation time
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const wasm = instance.exports as {
    memory: WebAssembly.Memory;
    shade_lunar_pixel: (
      px: number,
      py: number,
      w: number,
      h: number,
      t: number,
      phase: number,
      eclipse: number
    ) => number;
    render_frame: (w: number, h: number, t: number, phase: number, eclipse: number) => number;
  };

  const W = 64;
  const H = 64;
  const centerIdx = ((H / 2) * W + (W / 2)) * 4;

  // Full Moon frame
  assert.equal(wasm.render_frame(W, H, 0, Math.PI / 2, 0), W * H);
  const fbFull = new Uint8Array(wasm.memory.buffer, 0, W * H * 4).slice();
  const fullCenterR = fbFull[centerIdx];
  const fullCenterA = fbFull[centerIdx + 3];
  const skyR = fbFull[0];
  assert.equal(fullCenterA, 255);
  assert.ok(fullCenterR > 80, `Expected bright full moon center, got R=${fullCenterR}`);
  assert.ok(fullCenterR > skyR * 3, `Expected moon (${fullCenterR}) much brighter than sky (${skyR})`);

  // New Moon frame (shadowed Earthshine should be dramatically dimmer than Full Moon)
  assert.equal(wasm.render_frame(W, H, 0, -Math.PI / 2, 0), W * H);
  const fbNew = new Uint8Array(wasm.memory.buffer, 0, W * H * 4).slice();
  const newCenterR = fbNew[centerIdx];
  assert.ok(newCenterR < fullCenterR / 2, `Expected New Moon (${newCenterR}) dimmer than Full Moon (${fullCenterR})`);

  // Blood Moon Total Eclipse (red channel dominates blue channel)
  assert.equal(wasm.render_frame(W, H, 0, Math.PI / 2, 1), W * H);
  const fbBlood = new Uint8Array(wasm.memory.buffer, 0, W * H * 4).slice();
  assert.ok(
    fbBlood[centerIdx] > fbBlood[centerIdx + 2] * 2,
    `Expected crimson Blood Moon center, got rgba(${fbBlood[centerIdx]},${fbBlood[centerIdx + 1]},${fbBlood[centerIdx + 2]})`
  );

  // Axial rotation over time changes surface pixels
  assert.equal(wasm.render_frame(W, H, 5.0, Math.PI / 2, 0), W * H);
  const fbLater = new Uint8Array(wasm.memory.buffer, 0, W * H * 4).slice();
  let diffPixels = 0;
  for (let i = 0; i < fbFull.length; i += 4) {
    if (fbFull[i] !== fbLater[i] || fbFull[i + 1] !== fbLater[i + 1] || fbFull[i + 2] !== fbLater[i + 2]) {
      diffPixels++;
    }
  }
  assert.ok(diffPixels > 200, `Expected animation time to rotate lunar surface & stars, diffPixels=${diffPixels}`);
});
