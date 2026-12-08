/-
  SPL v5 Type & Capability Soundness Formalization (Lean 4 Core / Zero Dependencies)

  Root module exporting:
  - `SplSoundness.Types`: SPL v5 non-recursive types, closed records, assignability (`no_int_to_float`, `no_void_to_json`)
  - `SplSoundness.Values`: immutable runtime values, closed-record lookup lemmas, `val_subsumption`
  - `SplSoundness.Capabilities`: capability catalogs, ceiling attenuation (`CatalogLeq`), `TraceAllowed`
  - `SplSoundness.Semantics`: fuel-bounded interpreter, `soundness`, `progress`, `preservation`,
    `ceiling_safety`, `pure_emits_no_effects`, `trap_uncatchable`, `replay_determinism`
-/

import SplSoundness.Types
import SplSoundness.Values
import SplSoundness.Capabilities
import SplSoundness.Semantics
