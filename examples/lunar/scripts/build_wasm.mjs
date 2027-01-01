#!/usr/bin/env node
// Native SPL v6 -> WasmGC (.wasm) Lunar Eclipse Shader Build & Benchmark Pipeline
// Uses SPL's own native `--target wasm-gc` compiler directly (no JS middleman).
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(pkgDir, "../..");
const cliPath = path.join(repoRoot, "dist/src/cli.js");
const distDir = path.join(pkgDir, "dist");

fs.mkdirSync(distDir, { recursive: true });

// Step 1: Build full SPL package natively to WasmGC (`dist/lunar_shader.wasm` + `.wasm.mjs`)
execFileSync(
  process.execPath,
  [cliPath, "build", pkgDir, "--target", "wasm-gc", "--out", distDir],
  { stdio: "inherit" }
);

// Step 2: Build standalone pure shader module natively to WasmGC (`dist/shader.wasm`)
const shaderSpl = path.join(pkgDir, "src/shader.spl");
execFileSync(
  process.execPath,
  [cliPath, "build", shaderSpl, "--target", "wasm-gc", "--out", distDir],
  { stdio: "inherit" }
);

const wasmPath = path.join(distDir, "shader.wasm");
const wasmBytes = fs.readFileSync(wasmPath);

if (!WebAssembly.validate(wasmBytes)) {
  throw new Error("Generated dist/shader.wasm failed WebAssembly.validate()");
}

// Step 3: Emit classic-script base64 bundle so index.html works directly via file:// without CORS errors
const wasmJsOutPath = path.join(distDir, "shader.wasm.js");
const wasmBase64 = Buffer.from(wasmBytes).toString("base64");
fs.writeFileSync(
  wasmJsOutPath,
  `// Auto-generated from native WasmGC dist/shader.wasm for zero-server file:// playback\nwindow.__SPL_LUNAR_WASM_BASE64__ = ${JSON.stringify(wasmBase64)};\n`,
  "utf8"
);

// Step 4: Instantiate directly on native WasmGC & verify/benchmark real-time eclipse shading
const stubEnv = new Proxy(
  {
    trap: (codeId, msgId) => {
      throw new Error(`SPL WASM trap (${codeId}, ${msgId})`);
    },
  },
  {
    get(target, prop) {
      return prop in target ? target[prop] : () => 0;
    },
  }
);

const { instance } = await WebAssembly.instantiate(wasmBytes, { env: stubEnv }, { builtins: ["js-string"] });
const wasm = instance.exports;

const W = 256;
const H = 256;
const t0 = performance.now();
let centerFull = 0;
let centerBlood = 0;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const p = wasm.shade_eclipse_pixel(x, y, W, H, 1.2, 0.0, 0.72);
    if (x === W / 2 && y === H / 2) centerBlood = p;
  }
}
const elapsedMs = performance.now() - t0;
centerFull = wasm.shade_eclipse_pixel(W / 2, H / 2, W, H, 1.2, -1.5, 0.72);
const unpack = (p) => [p & 255, (p >>> 8) & 255, (p >>> 16) & 255, (p >>> 24) & 255];

console.log(`\nBuilt native SPL v6 -> WasmGC Lunar Eclipse Shader successfully:`);
console.log(`  Output:     ${wasmPath} (${wasmBytes.byteLength} bytes)`);
console.log(`  Rendered:   ${W}x${H} (${W * H} px) in ${elapsedMs.toFixed(2)} ms`);
console.log(`  Full Moon:  center=rgba(${unpack(centerFull).join(",")})`);
console.log(`  Blood Moon: center=rgba(${unpack(centerBlood).join(",")})`);
