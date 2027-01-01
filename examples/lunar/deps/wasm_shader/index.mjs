import { compileSplShaderJsToWasm } from "./js_to_wasm.mjs";

export async function compileShaderJsToWasmSummary(jsSource) {
  const { wasmBytes, exports } = compileSplShaderJsToWasm(jsSource);
  const valid = WebAssembly.validate(wasmBytes);
  let center_rgba = 0;
  let sky_rgba = 0;
  let frame_pixels = 0;

  if (valid) {
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const wasm = instance.exports;
    if (typeof wasm.shade_lunar_pixel === "function") {
      center_rgba = wasm.shade_lunar_pixel(32, 32, 64, 64, 0, 1.2, 0);
      sky_rgba = wasm.shade_lunar_pixel(1, 1, 64, 64, 0, 1.2, 0);
    }
    if (typeof wasm.render_frame === "function") {
      frame_pixels = wasm.render_frame(32, 32, 0, 1.2, 0);
    }
  }

  return {
    valid,
    byte_length: wasmBytes.byteLength,
    export_count: exports.length,
    center_rgba,
    sky_rgba,
    frame_pixels,
  };
}
