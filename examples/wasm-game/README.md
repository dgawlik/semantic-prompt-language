# SPL v6 Paddle Bounce — Compiled via JS to WebAssembly (`.wasm`)

A complete SPL v6 arcade game package demonstrating the full **SPL → JS → WebAssembly** pipeline, authored using [skills/spl-lang/SKILL.md](../../skills/spl-lang/SKILL.md).

## Architecture

- **`spl.toml`** — Runnable SPL `app` package declaring the local JS/TS dependency `wasm_bridge`.
- **`src/types.spl`** — Nominal structs (`GameState`), ADTs (`InputDir`, `TickOutcome`), and traits (`Describable`).
- **`src/kernel.spl`** — Pure numeric physics kernel (`step_ball_x`, `step_ball_y`, `clamp_paddle`, `move_paddle_x`, `bounce_wall_vx`, `bounce_ceiling_vy`, `paddle_hit`, `compute_deflect_vx`, `next_score`, `next_lives`), compiled by `spl build` into JS (`dist/kernel.js`) and then translated into a real WebAssembly 1.0 binary (`dist/game.wasm`).
- **`src/engine.spl`** — Stateful SPL game loop, collision orchestration, and ASCII renderer.
- **`src/main.spl`** — Runnable app entrypoint + JS/WASM parity verification via `wasm_bridge`.
- **`deps/wasm_bridge/`** — Typed JS/TS dependency containing a zero-dependency JS-to-WASM binary compiler (`js_to_wasm.mjs`).
- **`scripts/build_wasm.mjs`** — End-to-end build pipeline: `SPL -> spl build -> JS -> dist/game.wasm` + `WebAssembly.validate` & live instantiation test.
- **`index.html`** — Playable HTML5 Canvas arcade frontend powered directly by `dist/game.wasm`.

## Commands

Run from the repository root (after `npm run build`):

```bash
# 1. Inspect auto-generated JS/TS dependency bindings for LLM authoring
node dist/src/cli.js context examples/wasm-game --deps-only

# 2. Typecheck + run all SPL unit tests (including kernel, engine, and mocked FFI tests)
node dist/src/cli.js check examples/wasm-game --all-tests

# 3. Audit inferred package effects
node dist/src/cli.js audit examples/wasm-game

# 4. Run the SPL simulation directly
node dist/src/cli.js run examples/wasm-game

# 5. Compile SPL -> JS -> dist/game.wasm and verify WebAssembly execution
node examples/wasm-game/scripts/build_wasm.mjs
```

To play in a browser, serve `examples/wasm-game/` with any static HTTP server (e.g., `npx serve examples/wasm-game`) and open `index.html`.
