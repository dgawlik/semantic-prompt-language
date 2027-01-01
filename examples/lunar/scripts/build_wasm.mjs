#!/usr/bin/env node
// Full SPL -> JS -> WebAssembly 1.0 (.wasm) Lunar Pixel Shader Build & Benchmark Pipeline
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileSplShaderJsToWasm } from "../deps/wasm_shader/js_to_wasm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(pkgDir, "../..");
const cliPath = path.join(repoRoot, "dist/src/cli.js");
const distDir = path.join(pkgDir, "dist");

fs.mkdirSync(distDir, { recursive: true });

// Step 1: Compile full SPL package -> JS + .d.ts + .effects.json
execFileSync(process.execPath, [cliPath, "build", pkgDir, "--out", distDir], { stdio: "inherit" });

// Step 2: Compile pure numeric SPL lunar shader (`src/shader.spl`) -> JS (`dist/shader.js`)
const shaderSpl = path.join(pkgDir, "src/shader.spl");
execFileSync(process.execPath, [cliPath, "build", shaderSpl, "--out", distDir], { stdio: "inherit" });

// Step 3: Compile SPL-generated JavaScript (`dist/shader.js`) -> WebAssembly binary (`dist/lunar.wasm`)
const shaderJs = fs.readFileSync(path.join(distDir, "shader.js"), "utf8");
const { wasmBytes, exports: exportNames } = compileSplShaderJsToWasm(shaderJs);

if (!WebAssembly.validate(wasmBytes)) {
  throw new Error("Generated dist/lunar.wasm failed WebAssembly.validate()");
}

const wasmOutPath = path.join(distDir, "lunar.wasm");
fs.writeFileSync(wasmOutPath, wasmBytes);

// Also emit a classic-script base64 wrapper so index.html works directly via file:// without CORS blocks
const wasmJsOutPath = path.join(distDir, "lunar.wasm.js");
const wasmBase64 = Buffer.from(wasmBytes).toString("base64");
fs.writeFileSync(
  wasmJsOutPath,
  `// Auto-generated from dist/lunar.wasm for zero-server file:// playback\nwindow.__SPL_LUNAR_WASM_BASE64__ = ${JSON.stringify(wasmBase64)};\n`,
  "utf8"
);

// Step 4: Instantiate, verify & benchmark live WebAssembly framebuffer rendering
const { instance } = await WebAssembly.instantiate(wasmBytes);
const wasm = instance.exports;

const W = 256;
const H = 256;
const t0 = performance.now();
const pixels = wasm.render_frame(W, H, 1.2, 1.5707963267948966, 0);
const elapsedMs = performance.now() - t0;

const mem = new Uint8Array(wasm.memory.buffer, 0, W * H * 4);
const centerOff = ((H / 2) * W + (W / 2)) * 4;
const centerRgb = [mem[centerOff], mem[centerOff + 1], mem[centerOff + 2], mem[centerOff + 3]];
const cornerRgb = [mem[0], mem[1], mem[2], mem[3]];

console.log(`\nCompiled SPL -> JS -> WebAssembly Lunar Shader successfully:`);
console.log(`  Output:   ${wasmOutPath} (${wasmBytes.byteLength} bytes)`);
console.log(`  Exports:  ${exportNames.join(", ")}`);
console.log(`  Rendered: ${W}x${H} (${pixels} px) in ${elapsedMs.toFixed(2)} ms`);
console.log(`  Samples:  center=rgba(${centerRgb.join(",")}), sky=rgba(${cornerRgb.join(",")})`);
