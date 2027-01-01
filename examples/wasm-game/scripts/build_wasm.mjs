#!/usr/bin/env node
// Full SPL -> JS -> WebAssembly (.wasm) Build & Verification Pipeline
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileSplJsToWasm } from "../deps/wasm_bridge/js_to_wasm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(pkgDir, "../..");
const cliPath = path.join(repoRoot, "dist/src/cli.js");
const distDir = path.join(pkgDir, "dist");

fs.mkdirSync(distDir, { recursive: true });

// Step 1: Compile full SPL package -> JS + .d.ts + .effects.json
execFileSync(process.execPath, [cliPath, "build", pkgDir, "--out", distDir], { stdio: "inherit" });

// Step 2: Compile pure numeric SPL physics kernel (`src/kernel.spl`) -> JS (`dist/kernel.js`)
const kernelSpl = path.join(pkgDir, "src/kernel.spl");
execFileSync(process.execPath, [cliPath, "build", kernelSpl, "--out", distDir], { stdio: "inherit" });

// Step 3: Compile SPL-generated JavaScript (`dist/kernel.js`) -> WebAssembly binary (`dist/game.wasm`)
const kernelJs = fs.readFileSync(path.join(distDir, "kernel.js"), "utf8");
const { wasmBytes, exports: exportNames } = compileSplJsToWasm(kernelJs);

if (!WebAssembly.validate(wasmBytes)) {
  throw new Error("Generated dist/game.wasm failed WebAssembly.validate()");
}

const wasmOutPath = path.join(distDir, "game.wasm");
fs.writeFileSync(wasmOutPath, wasmBytes);

// Also emit a classic-script base64 wrapper so index.html can run directly via file:// without CORS blocks
const wasmJsOutPath = path.join(distDir, "game.wasm.js");
const wasmBase64 = Buffer.from(wasmBytes).toString("base64");
fs.writeFileSync(
  wasmJsOutPath,
  `// Auto-generated from dist/game.wasm for zero-server file:// playback\nwindow.__SPL_GAME_WASM_BASE64__ = ${JSON.stringify(wasmBase64)};\n`,
  "utf8"
);

// Step 4: Instantiate & verify live WebAssembly execution
const { instance } = await WebAssembly.instantiate(wasmBytes);
const wasm = instance.exports;

const bx = wasm.step_ball_x(10, 1);
const by = wasm.step_ball_y(4, 1);
const px = wasm.move_paddle_x(8, 1, 2, 15);
const hit = wasm.paddle_hit(10, 11, 8, 5, 11);
const score = wasm.next_score(0, hit);

console.log(`\nCompiled SPL -> JS -> WASM successfully:`);
console.log(`  Output:  ${wasmOutPath} (${wasmBytes.byteLength} bytes)`);
console.log(`  Exports: ${exportNames.join(", ")}`);
console.log(`  Verify:  step_ball=(${bx},${by}), paddle=${px}, hit=${hit}, score=${score}`);
