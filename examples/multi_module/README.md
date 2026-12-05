# Multi-Module Workflow Example (`math_pkg` + `workflow.spl`)

Demonstrates splitting reusable pure logic into a separate SPL package (`packages/math_pkg`) with two exported functions (`clamp_score`, `weighted_average`) and a private helper (`clamp_non_negative`), then importing and running them from a main workflow (`workflow.spl`).

## Layout

```text
examples/multi_module/
├── spl.toml                      # Consumer manifest declaring [dependencies] math_pkg
├── workflow.spl                  # Main workflow using `use math_pkg::{ ... };`
└── packages/
    └── math_pkg/
        ├── spl.toml              # Pure library package manifest
        └── src/math_pkg.spl      # Exports ScoreBox, clamp_score, weighted_average
```

## Commands

Run from `examples/multi_module/` (or from the repo root using `node dist/src/cli.js`):

```bash
cd examples/multi_module

# 1. Audit dependency capabilities (math_pkg is verified pure — 0 capabilities) & write spl.lock
spl install
spl audit

# 2. Statically typecheck & link workflow.spl against math_pkg
spl check workflow.spl -c spl.toml

# 3. Run directly using the default inputs in spl.toml (or pass custom --arg JSON)
spl run workflow.spl -c spl.toml --fn evaluate_scores --arg 'scores=[112,85,-10,92]' --arg 'weights=[0.2,0.3,0.1,0.4]'

# 4. Transpile the linked multi-module workflow into standalone TypeScript or Python
spl build . --target ts -o dist/ts
spl build . --target py -o dist/py
```
