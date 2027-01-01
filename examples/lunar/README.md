# SPL v6 Lunar Pixel Shader (`examples/lunar`)

A real-time procedural 3D lunar animation pixel shader written in **SPL v6**, compiled via JavaScript into a standalone **WebAssembly 1.0** binary (`dist/lunar.wasm`) with exported linear memory.

## Architecture

- **`src/shader.spl`**: 100% pure numeric SPL v6 shader kernel (zero effects):
  - Pure SPL 7th-order Taylor `sin_approx` / `cos_approx`, bilinear value noise, and 3-octave fBm.
  - Seamless 3D spherical crater field (10 multi-scale impact craters with depressed bowls, rebound peaks, and raised ejecta rims) plus basaltic *maria* and highland regolith.
  - Finite-difference bump-mapped surface normals, Lommel-Seeliger + Lambert dusty lunar reflectance, cool Earthshine on the shadowed hemisphere, Blood Moon total-eclipse umbra blending, phase-reactive atmospheric corona, and a two-layer twinkling starfield.
- **`src/types.spl`**: Nominal structs, exhaustive `LunarPhase` enum, and `SceneLabel` trait.
- **`src/main.spl`**: CLI ASCII moon preview renderer and `ffi_async` WASM verification bridge with mocked unit tests.
- **`deps/wasm_shader/js_to_wasm.mjs`**: Zero-dependency JS → WebAssembly 1.0 compiler targeting `f64` math ops (`sqrt`, `floor`, `ceil`, `nearest`, `abs`), linear `WebAssembly.Memory`, and a native WASM `render_frame(w, h, t, phase, eclipse)` pixel loop.
- **`index.html`**: Interactive canvas viewer (supports both `http://` and direct `file://` playback via `dist/lunar.wasm.js`).

## Commands

```bash
# Typecheck all modules and run embedded SPL unit tests
spl check examples/lunar --all-tests

# Audit inferred effects across modules and dependencies
spl audit examples/lunar

# Render ASCII lunar preview directly from SPL
spl run examples/lunar

# Compile SPL -> JS -> WebAssembly (dist/lunar.wasm + dist/lunar.wasm.js)
node examples/lunar/scripts/build_wasm.mjs
```

Open `examples/lunar/index.html` in any browser to view the live WebAssembly lunar animation (drag horizontally to scrub lunar phases, or toggle Blood Moon Eclipse).
