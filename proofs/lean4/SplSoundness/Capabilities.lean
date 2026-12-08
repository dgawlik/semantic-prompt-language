/-
  SPL v5 Capability Catalogs, Sidecar Ceilings & Trace Containment (`src/catalog.ts`, `src/package.ts`)

  Formalizes:
  - Capability identifiers (`Cap`) matching `Checker.recordCapability`
  - Signature catalogs (`Catalog`) and pure catalog (`Catalog.pure`)
  - Capability attenuation / ceiling preorder (`CatalogLeq`)
  - Trace containment (`TraceAllowed`) and monotonicity across ceilings
-/

namespace SplSoundness

/-- Virtual filesystem operations governed by `[fs.<root>]`. -/
inductive FsOp where
  | read
  | write
  | append
  | existsOp
  | list
  | stat
  | walk
deriving DecidableEq, Repr

/-- Statically checked and trace-recorded SPL v5 capability identifiers. -/
inductive Cap where
  | modelAsk (profile : String)
  | modelDecide (profile : String)
  | webSearch
  | webFetch
  | fs (root : String) (op : FsOp)
  | shell (profile : String)
  | jsTool (name : String)
  | mcpTool (server : String) (tool : String)
  | env (varName : String)
deriving DecidableEq, Repr

/-- Semantic capability policy representing a compiled `catalog.toml` or `<stem>.toml` sidecar. -/
structure Catalog where
  allows : Cap → Prop

/-- Pure catalog granting zero capabilities (default for `spl create` and pure dependencies). -/
def Catalog.pure : Catalog :=
  { allows := fun _ => False }

/-- Attenuation / master ceiling ordering (`validateCatalogWithinCeiling`): every capability in `C₁` is allowed by `C₂`. -/
def CatalogLeq (C₁ C₂ : Catalog) : Prop :=
  ∀ c, C₁.allows c → C₂.allows c

theorem catalogLeq_refl (C : Catalog) : CatalogLeq C C :=
  fun _ h => h

theorem catalogLeq_trans {C₁ C₂ C₃ : Catalog}
    (h₁₂ : CatalogLeq C₁ C₂) (h₂₃ : CatalogLeq C₂ C₃) : CatalogLeq C₁ C₃ :=
  fun c hc => h₂₃ c (h₁₂ c hc)

theorem pure_catalog_leq (C : Catalog) : CatalogLeq Catalog.pure C :=
  fun _ h => False.elim h

/-- Abstract `NormativeTrace` effect capability log. -/
abbrev Trace := List Cap

/-- Every effect capability recorded in `tr` is permitted by `C`. -/
def TraceAllowed (C : Catalog) (tr : Trace) : Prop :=
  ∀ c, c ∈ tr → C.allows c

theorem traceAllowed_nil (C : Catalog) : TraceAllowed C [] := by
  intro c hc
  cases hc

theorem traceAllowed_singleton {C : Catalog} {c : Cap} (h : C.allows c) : TraceAllowed C [c] := by
  intro c' hc'
  cases hc' with
  | head => exact h
  | tail _ hNil => cases hNil

theorem traceAllowed_append {C : Catalog} {tr₁ tr₂ : Trace}
    (h₁ : TraceAllowed C tr₁) (h₂ : TraceAllowed C tr₂) : TraceAllowed C (tr₁ ++ tr₂) := by
  intro c hc
  cases List.mem_append.mp hc with
  | inl hm₁ => exact h₁ c hm₁
  | inr hm₂ => exact h₂ c hm₂

theorem traceAllowed_mono {C₁ C₂ : Catalog} {tr : Trace}
    (hLeq : CatalogLeq C₁ C₂) (hTr : TraceAllowed C₁ tr) : TraceAllowed C₂ tr :=
  fun c hc => hLeq c (hTr c hc)

end SplSoundness
