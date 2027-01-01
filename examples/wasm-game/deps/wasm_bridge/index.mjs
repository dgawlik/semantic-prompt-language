import { compileSplJsToWasm } from "./js_to_wasm.mjs";

export { compileSplJsToWasm };

export async function compileJsToWasmSummary(jsSource) {
  const { wasmBytes, exports } = compileSplJsToWasm(jsSource);
  const valid = WebAssembly.validate(wasmBytes);
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const ex = instance.exports;
  const sample_ball_x = typeof ex.step_ball_x === "function" ? Number(ex.step_ball_x(10, 3)) : 0;
  const sample_paddle_x = typeof ex.clamp_paddle === "function" ? Number(ex.clamp_paddle(25, 20)) : 0;
  return {
    valid,
    byte_length: wasmBytes.byteLength,
    export_count: exports.length,
    sample_ball_x,
    sample_paddle_x,
  };
}

export async function runWasmStepX(jsSource, x, vx) {
  const { wasmBytes } = compileSplJsToWasm(jsSource, ["step_ball_x"]);
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  return Number(instance.exports.step_ball_x(x, vx));
}
