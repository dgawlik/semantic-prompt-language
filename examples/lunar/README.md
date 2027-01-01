# SPL v6 Total Lunar Eclipse Shader (`examples/lunar`)

A real-time procedural **Total Lunar Eclipse (Blood Moon)** WebAssembly pixel shader written in **SPL v6** and compiled **natively to WasmGC** via `spl build --target wasm-gc` (zero intermediate JS compilation).

## Visual & Astronomical Features (`src/shader.spl`)

- **Continuous Eclipse Timeline (`P1 → U1 → U2 → MAX → U3 → U4 → P4`)**: Earth's curved umbra and penumbra sweep diagonally across the Moon's cratered disc.
- **Turquoise Ozone Fringe (Chappuis Band)**: Realistic cyan-cobalt refracted border hugging Earth's curved shadow edge during partial eclipse.
- **Danjon-Scale Blood Moon Totality**: Radial Rayleigh-scattered gradient from deep brick-maroon umbra core to glowing copper-vermilion and radiant fiery amber limb.
- **Detailed 3D Lunar Surface**: Sculpted near-side basaltic *maria* (Imbrium, Serenitatis, Tranquillitatis, Procellarum, Fecunditatis), 12 multi-scale 3D impact craters with bump-mapped normals, radiating bright Tycho ejecta rays, and subtle lunar libration.
- **Emerging Milky Way & 3-Layer Starfield**: Faint background stars and a diagonal Milky Way dust band brighten dynamically as the Moon slips into totality, paired with phase-reactive lunar corona and subtle 4-point diffraction spikes.

## Commands

```bash
# Typecheck all modules and run embedded tests natively on WasmGC
spl check examples/lunar --target wasm-gc --all-tests

# Audit inferred effects (src/shader.spl is 100% [pure])
spl audit examples/lunar

# Render an ASCII eclipse preview in the terminal via WasmGC
spl run examples/lunar --target wasm-gc

# Build native WasmGC shader (`dist/shader.wasm` + `dist/shader.wasm.js` for file:// playback)
node examples/lunar/scripts/build_wasm.mjs
```

Open `examples/lunar/index.html` in any modern browser to watch and scrub the live WebAssembly Total Lunar Eclipse animation.
