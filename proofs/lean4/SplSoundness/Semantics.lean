/-
  SPL v5 Core Operational Semantics, Static Type Checker & Soundness Proofs
  (`src/checker.ts`, `src/interpreter.ts`)

  Mechanizes the core SPL v5 expression language and proves:
  1. `soundness` (Progress + Type Preservation + Capability Safety):
     Every well-typed expression evaluated under a well-typed environment and
     schema-validating host NEVER gets stuck, ALWAYS produces a value of its
     static type when returning `.ok v`, and ONLY executes effects permitted
     by its active capability catalog `C`.
  2. `ceiling_safety`:
     Under a sidecar catalog `C_sidecar` bounded by master ceiling `C_master`
     (`CatalogLeq C_sidecar C_master`), every runtime effect is permitted by `C_master`.
  3. `trap_uncatchable` & `err_caught_by_tryOpt`:
     `try? e` catches recoverable `.err` into `.ok .vNull : τ?` while ALWAYS
     propagating uncatchable VM traps (`DIV_BY_ZERO`, `NUM_OVERFLOW`, `REPLAY_DIVERGENCE`).
  4. `replay_determinism`:
     Evaluating identical `(fuel, ρ, e)` under agreeing hosts produces identical
     `(trace, outcome)`.
-/

import SplSoundness.Types
import SplSoundness.Values
import SplSoundness.Capabilities

namespace SplSoundness

/-- Checked 64-bit signed integer bounds matching `INT64_MIN` and `INT64_MAX` in `src/canonical.ts`. -/
def INT64_MIN : Int := -(2 ^ 63)
def INT64_MAX : Int := (2 ^ 63) - 1

/-- Checked 64-bit integer addition: returns `none` on `NUM_OVERFLOW`. -/
def checkedAdd64 (a b : Int) : Option Int :=
  let s := a + b
  if decide (INT64_MIN ≤ s ∧ s ≤ INT64_MAX) then some s else none

/- Core SPL v5 expression AST capturing SPL's defining safety mechanisms. -/
mutual
  inductive Expr where
    | eNull
    | eVoid
    | eBool (b : Bool)
    | eInt (n : Int)
    | eFloat (f : Int)
    | eStr (s : String)
    | eVar (x : String)
    | eAddInt (e₁ e₂ : Expr)
    | eDivInt (e₁ e₂ : Expr)
    | eIntToFloat (e : Expr)
    | eList (xs : ExprList)
    | eFieldReq (e : Expr) (k : String)
    | eFieldOpt (e : Expr) (k : String)
    | eOptChainReq (e : Expr) (k : String)
    | eCoalesce (e₁ e₂ : Expr)
    | eIfNotNull (x : String) (eThen eElse : Expr)
    | eLet (x : String) (e₁ e₂ : Expr)
    | eTryOpt (e : Expr)
    | eEffect (cap : Cap) (reqTy respTy : SplType) (eArg : Expr)

  inductive ExprList where
    | nil
    | cons (hd : Expr) (tl : ExprList)
end

/-- Static type environment `Γ`. -/
abbrev TyEnv := List (String × SplType)

/-- Runtime immutable value environment `ρ` (pure value semantics, no heap mutation). -/
abbrev ValEnv := List (String × Val)

def lookupTy : TyEnv → String → Option SplType
  | [], _ => none
  | (k, τ) :: rest, x => if k == x then some τ else lookupTy rest x

def lookupVal : ValEnv → String → Option Val
  | [], _ => none
  | (k, v) :: rest, x => if k == x then some v else lookupVal rest x

/- Static typing judgment `HasType C Γ e τ` (`src/checker.ts`). -/
mutual
  inductive HasType (C : Catalog) : TyEnv → Expr → SplType → Prop where
    | tNull : HasType C Γ .eNull .null
    | tVoid : HasType C Γ .eVoid .void
    | tBool : HasType C Γ (.eBool b) .bool
    | tInt : HasType C Γ (.eInt n) .int
    | tFloat : HasType C Γ (.eFloat f) .float
    | tStr : HasType C Γ (.eStr s) .str
    | tStrLit : s ∈ lits → HasType C Γ (.eStr s) (.strUnion lits)
    | tVar :
        lookupTy Γ x = some τ →
        HasType C Γ (.eVar x) τ
    | tAddInt :
        HasType C Γ e₁ .int →
        HasType C Γ e₂ .int →
        HasType C Γ (.eAddInt e₁ e₂) .int
    | tDivInt :
        HasType C Γ e₁ .int →
        HasType C Γ e₂ .int →
        HasType C Γ (.eDivInt e₁ e₂) .int
    | tIntToFloat :
        HasType C Γ e .int →
        HasType C Γ (.eIntToFloat e) .float
    | tList :
        HasListExprType C Γ xs τ →
        HasType C Γ (.eList xs) (.list τ)
    | tFieldReq :
        HasType C Γ e (.record ft) →
        lookupFieldType ft k = some (false, τ) →
        HasType C Γ (.eFieldReq e k) τ
    | tFieldOpt :
        HasType C Γ e (.record ft) →
        lookupFieldType ft k = some (true, τ) →
        HasType C Γ (.eFieldOpt e k) (.nullable τ)
    | tOptChainReq :
        HasType C Γ e (.nullable (.record ft)) →
        lookupFieldType ft k = some (false, τ) →
        HasType C Γ (.eOptChainReq e k) (.nullable τ)
    | tCoalesce :
        HasType C Γ e₁ (.nullable τ) →
        HasType C Γ e₂ τ →
        HasType C Γ (.eCoalesce e₁ e₂) τ
    | tIfNotNull :
        lookupTy Γ x = some (.nullable τx) →
        HasType C ((x, τx) :: Γ) eThen τ →
        HasType C Γ eElse τ →
        HasType C Γ (.eIfNotNull x eThen eElse) τ
    | tLet :
        HasType C Γ e₁ τ₁ →
        HasType C ((x, τ₁) :: Γ) e₂ τ₂ →
        HasType C Γ (.eLet x e₁ e₂) τ₂
    | tTryOpt :
        HasType C Γ e τ →
        HasType C Γ (.eTryOpt e) (.nullable τ)
    | tEffect :
        C.allows cap →
        HasType C Γ eArg reqTy →
        HasType C Γ (.eEffect cap reqTy respTy eArg) respTy
    | tSub :
        HasType C Γ e τ₁ →
        Assign τ₁ τ₂ →
        HasType C Γ e τ₂

  inductive HasListExprType (C : Catalog) : TyEnv → ExprList → SplType → Prop where
    | nil : HasListExprType C Γ .nil τ
    | cons :
        HasType C Γ hd τ →
        HasListExprType C Γ tl τ →
        HasListExprType C Γ (.cons hd tl) τ
end

/-- Runtime host response: either a schema-validated value or a recoverable error. -/
inductive HostOutcome where
  | ok (v : Val)
  | err (msg : String)

/-- Abstract `HostRuntime` effect dispatcher. -/
structure Host where
  call : Cap → SplType → SplType → Val → HostOutcome

/--
  Host boundary contract (`validateValueAgainstJsonSchema` in `src/types.ts` & `src/interpreter.ts`):
  every `.ok` payload returned by the host is runtime-validated against `respTy`.
-/
def HostOk (H : Host) : Prop :=
  ∀ cap reqTy respTy vArg,
    HasValType vArg reqTy →
    match H.call cap reqTy respTy vArg with
    | .ok vResp => HasValType vResp respTy
    | .err _ => True

/-- Runtime evaluation outcomes distinguishing normal values, recoverable errors, uncatchable VM traps, `max_steps`, and type errors (`stuck`). -/
inductive Outcome where
  | ok (v : Val)
  | err (msg : String)
  | trap (msg : String)
  | outOfSteps
  | stuck

abbrev EvalResult := Trace × Outcome

/-- Helper for null-testing a runtime value. -/
def isNullVal : Val → Bool
  | .vNull => true
  | _ => false

theorem isNullVal_false_ne {v : Val} (h : isNullVal v = false) : v ≠ .vNull := by
  cases v with
  | vNull => cases h
  | _ => intro heq; cases heq

theorem nullable_non_null {v : Val} {τ : SplType}
    (hv : HasValType v (.nullable τ)) (hne : v ≠ .vNull) : HasValType v τ := by
  cases hv with
  | null_opt => exact absurd rfl hne
  | some_opt hInner => exact hInner

/-
  Deterministic, fuel-bounded AST interpreter (`src/interpreter.ts`), where `fuel : Nat`
  models SPL's `max_steps` logical execution budget and each step accumulates `NormativeTrace`.
-/
mutual
  def eval : Nat → Host → ValEnv → Expr → EvalResult
    | 0, _, _, _ => ([], .outOfSteps)
    | fuel + 1, H, ρ, e =>
        match e with
        | .eNull => ([], .ok .vNull)
        | .eVoid => ([], .ok .vVoid)
        | .eBool b => ([], .ok (.vBool b))
        | .eInt n => ([], .ok (.vInt n))
        | .eFloat f => ([], .ok (.vFloat f))
        | .eStr s => ([], .ok (.vStr s))
        | .eVar x =>
            match lookupVal ρ x with
            | some v => ([], .ok v)
            | none => ([], .stuck)
        | .eAddInt e₁ e₂ =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok (.vInt n₁) =>
                let (tr₂, r₂) := eval fuel H ρ e₂
                match r₂ with
                | .ok (.vInt n₂) =>
                    match checkedAdd64 n₁ n₂ with
                    | some sum => (tr₁ ++ tr₂, .ok (.vInt sum))
                    | none => (tr₁ ++ tr₂, .trap "NUM_OVERFLOW")
                | .ok _ => (tr₁ ++ tr₂, .stuck)
                | .err m => (tr₁ ++ tr₂, .err m)
                | .trap m => (tr₁ ++ tr₂, .trap m)
                | .outOfSteps => (tr₁ ++ tr₂, .outOfSteps)
                | .stuck => (tr₁ ++ tr₂, .stuck)
            | .ok _ => (tr₁, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eDivInt e₁ e₂ =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok (.vInt n₁) =>
                let (tr₂, r₂) := eval fuel H ρ e₂
                match r₂ with
                | .ok (.vInt n₂) =>
                    if n₂ == 0 then
                      (tr₁ ++ tr₂, .trap "DIV_BY_ZERO")
                    else
                      (tr₁ ++ tr₂, .ok (.vInt (n₁ / n₂)))
                | .ok _ => (tr₁ ++ tr₂, .stuck)
                | .err m => (tr₁ ++ tr₂, .err m)
                | .trap m => (tr₁ ++ tr₂, .trap m)
                | .outOfSteps => (tr₁ ++ tr₂, .outOfSteps)
                | .stuck => (tr₁ ++ tr₂, .stuck)
            | .ok _ => (tr₁, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eIntToFloat e₁ =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok (.vInt n) => (tr₁, .ok (.vFloat n))
            | .ok _ => (tr₁, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eList xs =>
            evalList fuel H ρ xs
        | .eFieldReq e₁ k =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok (.vRecord fs) =>
                match lookupFieldVal fs k with
                | some v => (tr₁, .ok v)
                | none => (tr₁, .stuck)
            | .ok _ => (tr₁, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eFieldOpt e₁ k =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok (.vRecord fs) =>
                match lookupFieldVal fs k with
                | some v => (tr₁, .ok v)
                | none => (tr₁, .ok .vNull)
            | .ok _ => (tr₁, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eOptChainReq e₁ k =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok v =>
                if isNullVal v then
                  (tr₁, .ok .vNull)
                else
                  match v with
                  | .vRecord fs =>
                      match lookupFieldVal fs k with
                      | some fv => (tr₁, .ok fv)
                      | none => (tr₁, .stuck)
                  | _ => (tr₁, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eCoalesce e₁ e₂ =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok v₁ =>
                if isNullVal v₁ then
                  let (tr₂, r₂) := eval fuel H ρ e₂
                  (tr₁ ++ tr₂, r₂)
                else
                  (tr₁, .ok v₁)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eIfNotNull x eThen eElse =>
            match lookupVal ρ x with
            | none => ([], .stuck)
            | some v =>
                if isNullVal v then
                  eval fuel H ρ eElse
                else
                  eval fuel H ρ eThen
        | .eLet x e₁ e₂ =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok v₁ =>
                let (tr₂, r₂) := eval fuel H ((x, v₁) :: ρ) e₂
                (tr₁ ++ tr₂, r₂)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eTryOpt e₁ =>
            let (tr₁, r₁) := eval fuel H ρ e₁
            match r₁ with
            | .ok v => (tr₁, .ok v)
            | .err _ => (tr₁, .ok .vNull)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
        | .eEffect cap reqTy respTy eArg =>
            let (tr₁, r₁) := eval fuel H ρ eArg
            match r₁ with
            | .ok vArg =>
                match H.call cap reqTy respTy vArg with
                | .ok vResp => (tr₁ ++ [cap], .ok vResp)
                | .err m => (tr₁ ++ [cap], .err m)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)

  def evalList : Nat → Host → ValEnv → ExprList → EvalResult
    | 0, _, _, _ => ([], .outOfSteps)
    | fuel + 1, H, ρ, xs =>
        match xs with
        | .nil => ([], .ok (.vList .nil))
        | .cons hd tl =>
            let (tr₁, r₁) := eval fuel H ρ hd
            match r₁ with
            | .ok vHd =>
                let (tr₂, r₂) := evalList fuel H ρ tl
                match r₂ with
                | .ok (.vList vTl) => (tr₁ ++ tr₂, .ok (.vList (.cons vHd vTl)))
                | .ok _ => (tr₁ ++ tr₂, .stuck)
                | .err m => (tr₁ ++ tr₂, .err m)
                | .trap m => (tr₁ ++ tr₂, .trap m)
                | .outOfSteps => (tr₁ ++ tr₂, .outOfSteps)
                | .stuck => (tr₁ ++ tr₂, .stuck)
            | .err m => (tr₁, .err m)
            | .trap m => (tr₁, .trap m)
            | .outOfSteps => (tr₁, .outOfSteps)
            | .stuck => (tr₁, .stuck)
end

-- --- Environment & Result Safety Predicates ---

/-- Environment consistency: every variable bound in `Γ` has a runtime value of that type in `ρ`. -/
def EnvOk (Γ : TyEnv) (ρ : ValEnv) : Prop :=
  ∀ x τ, lookupTy Γ x = some τ → ∃ v, lookupVal ρ x = some v ∧ HasValType v τ

theorem envOk_empty : EnvOk [] [] := by
  intro x τ h
  cases h

theorem envOk_extend {Γ : TyEnv} {ρ : ValEnv} {x : String} {v : Val} {τx : SplType}
    (hEnv : EnvOk Γ ρ) (hv : HasValType v τx) :
    EnvOk ((x, τx) :: Γ) ((x, v) :: ρ) := by
  intro y τ hLook
  dsimp [lookupTy] at hLook
  cases hEq : (x == y) with
  | true =>
      simp [hEq] at hLook
      rw [← hLook]
      exact ⟨v, by simp [lookupVal, hEq], hv⟩
  | false =>
      simp [hEq] at hLook
      let ⟨v', hvLook, hvTy⟩ := hEnv y τ hLook
      exact ⟨v', by simp [lookupVal, hEq, hvLook], hvTy⟩

/-- Narrowing `x : τ?` to `x : τ` in `Γ` preserves `EnvOk` without mutating `ρ`. -/
theorem envOk_narrow {Γ : TyEnv} {ρ : ValEnv} {x : String} {v : Val} {τx : SplType}
    (hEnv : EnvOk Γ ρ) (hVal : lookupVal ρ x = some v) (hv : HasValType v τx) :
    EnvOk ((x, τx) :: Γ) ρ := by
  intro y τ hLook
  dsimp [lookupTy] at hLook
  cases hEq : (x == y) with
  | true =>
      have hxy : x = y := beq_iff_eq.mp hEq
      simp [hEq] at hLook
      rw [← hxy, ← hLook]
      exact ⟨v, hVal, hv⟩
  | false =>
      simp [hEq] at hLook
      exact hEnv y τ hLook

/-- An outcome is safe for type `τ` iff it is not `.stuck`, and if `.ok v` then `HasValType v τ`. -/
def SafeOutcome (τ : SplType) : Outcome → Prop
  | .ok v => HasValType v τ
  | .err _ => True
  | .trap _ => True
  | .outOfSteps => True
  | .stuck => False

/-- Combined safety invariant: trace obeys catalog `C` and outcome satisfies Progress + Preservation. -/
def SafeResult (C : Catalog) (τ : SplType) (res : EvalResult) : Prop :=
  TraceAllowed C res.1 ∧ SafeOutcome τ res.2

theorem safeOutcome_subsumption {τ₁ τ₂ : SplType} {o : Outcome}
    (hSub : Assign τ₁ τ₂) (hSafe : SafeOutcome τ₁ o) : SafeOutcome τ₂ o := by
  cases o with
  | ok v => exact val_subsumption hSafe hSub
  | err _ => trivial
  | trap _ => trivial
  | outOfSteps => trivial
  | stuck => exact hSafe

theorem safeResult_subsumption {C : Catalog} {τ₁ τ₂ : SplType} {res : EvalResult}
    (hSub : Assign τ₁ τ₂) (hSafe : SafeResult C τ₁ res) : SafeResult C τ₂ res :=
  ⟨hSafe.1, safeOutcome_subsumption hSub hSafe.2⟩

-- --- Main Soundness Proof (Fuel + Structural Typing Induction) ---

private theorem eval_step_sound
    {H : Host} (hHost : HostOk H) {fuel : Nat}
    (ihEval : ∀ {C Γ e τ ρ}, HasType C Γ e τ → EnvOk Γ ρ → SafeResult C τ (eval fuel H ρ e))
    (ihList : ∀ {C Γ xs τ ρ}, HasListExprType C Γ xs τ → EnvOk Γ ρ → SafeResult C (.list τ) (evalList fuel H ρ xs))
    {C : Catalog} {Γ : TyEnv} {e : Expr} {τ : SplType} {ρ : ValEnv}
    (hTy : HasType C Γ e τ) (hEnv : EnvOk Γ ρ) :
    SafeResult C τ (eval (fuel + 1) H ρ e) := by
  refine @HasType.rec C
    (fun Γ e τ _ => ∀ ρ, EnvOk Γ ρ → SafeResult C τ (eval (fuel + 1) H ρ e))
    (fun _ _ _ _ => True)
    ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_ ?_
    ?_ ?_
    Γ e τ hTy ρ hEnv
  · intro _ _ _; exact ⟨traceAllowed_nil C, .null_null⟩
  · intro _ _ _; exact ⟨traceAllowed_nil C, .void_ok⟩
  · intro _ _ _ _; exact ⟨traceAllowed_nil C, .bool_ok⟩
  · intro _ _ _ _; exact ⟨traceAllowed_nil C, .int_ok⟩
  · intro _ _ _ _; exact ⟨traceAllowed_nil C, .float_ok⟩
  · intro _ _ _ _; exact ⟨traceAllowed_nil C, .str_ok⟩
  · intro _ _ _ hMem _ _; exact ⟨traceAllowed_nil C, .str_union hMem⟩
  · intro Γ x τ hLook ρ hEnv
    let ⟨v, hvLook, hvTy⟩ := hEnv x τ hLook
    simp [eval, hvLook]
    exact ⟨traceAllowed_nil C, hvTy⟩
  · intro Γ e₁ e₂ h₁ h₂ _ _ ρ hEnv
    have hs₁ := ihEval h₁ hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ .int := hs₁.2
            match v₁, hv₁ with
            | .vInt n₁, .int_ok =>
                have hs₂ := ihEval h₂ hEnv
                cases hR₂ : eval fuel H ρ e₂ with
                | mk tr₂ r₂ =>
                    rw [hR₂] at hs₂
                    have hTr : TraceAllowed C (tr₁ ++ tr₂) := traceAllowed_append hs₁.1 hs₂.1
                    cases r₂ with
                    | ok v₂ =>
                        have hv₂ : HasValType v₂ .int := hs₂.2
                        match v₂, hv₂ with
                        | .vInt n₂, .int_ok =>
                            cases hAdd : checkedAdd64 n₁ n₂ with
                            | some sum =>
                                simp [eval, hR₁, hR₂, hAdd]
                                exact ⟨hTr, .int_ok⟩
                            | none =>
                                simp [eval, hR₁, hR₂, hAdd]
                                exact ⟨hTr, trivial⟩
                    | err _ => simp [eval, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                    | trap _ => simp [eval, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                    | outOfSteps => simp [eval, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                    | stuck => exact False.elim hs₂.2
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ e₂ h₁ h₂ _ _ ρ hEnv
    have hs₁ := ihEval h₁ hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ .int := hs₁.2
            match v₁, hv₁ with
            | .vInt n₁, .int_ok =>
                have hs₂ := ihEval h₂ hEnv
                cases hR₂ : eval fuel H ρ e₂ with
                | mk tr₂ r₂ =>
                    rw [hR₂] at hs₂
                    have hTr : TraceAllowed C (tr₁ ++ tr₂) := traceAllowed_append hs₁.1 hs₂.1
                    cases r₂ with
                    | ok v₂ =>
                        have hv₂ : HasValType v₂ .int := hs₂.2
                        match v₂, hv₂ with
                        | .vInt n₂, .int_ok =>
                            cases hZero : (n₂ == 0) with
                            | true =>
                                simp [eval, hR₁, hR₂, hZero]
                                exact ⟨hTr, trivial⟩
                            | false =>
                                simp [eval, hR₁, hR₂, hZero]
                                exact ⟨hTr, .int_ok⟩
                    | err _ => simp [eval, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                    | trap _ => simp [eval, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                    | outOfSteps => simp [eval, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                    | stuck => exact False.elim hs₂.2
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ h₁ _ ρ hEnv
    have hs₁ := ihEval h₁ hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ .int := hs₁.2
            match v₁, hv₁ with
            | .vInt _, .int_ok =>
                simp [eval, hR₁]
                exact ⟨hs₁.1, .float_ok⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ xs τ hxs _ ρ hEnv
    exact ihList hxs hEnv
  · intro Γ e₁ ft k τ hRec hLook _ ρ hEnv
    have hs₁ := ihEval hRec hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ (.record ft) := hs₁.2
            match v₁, hv₁ with
            | .vRecord fs, .rec_ok _ _ hRecTy =>
                let ⟨fv, hfvLook, hfvTy⟩ := hasRecType_req_lookup hRecTy hLook
                simp [eval, hR₁, hfvLook]
                exact ⟨hs₁.1, hfvTy⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ ft k τ hRec hLook _ ρ hEnv
    have hs₁ := ihEval hRec hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ (.record ft) := hs₁.2
            match v₁, hv₁ with
            | .vRecord fs, .rec_ok _ _ hRecTy =>
                cases hasRecType_opt_lookup hRecTy hLook with
                | inl hNone =>
                    simp [eval, hR₁, hNone]
                    exact ⟨hs₁.1, .null_opt⟩
                | inr hSome =>
                    let ⟨fv, hfvLook, hfvTy⟩ := hSome
                    simp [eval, hR₁, hfvLook]
                    exact ⟨hs₁.1, .some_opt hfvTy⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ ft k τ hOpt hLook _ ρ hEnv
    have hs₁ := ihEval hOpt hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ (.nullable (.record ft)) := hs₁.2
            cases hNull : isNullVal v₁ with
            | true =>
                simp [eval, hR₁, hNull]
                exact ⟨hs₁.1, .null_opt⟩
            | false =>
                have hvRec : HasValType v₁ (.record ft) :=
                  nullable_non_null hv₁ (isNullVal_false_ne hNull)
                match v₁, hvRec with
                | .vRecord fs, .rec_ok _ _ hRecTy =>
                    let ⟨fv, hfvLook, hfvTy⟩ := hasRecType_req_lookup hRecTy hLook
                    simp [eval, hR₁, hNull, hfvLook]
                    exact ⟨hs₁.1, .some_opt hfvTy⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ τ e₂ h₁ h₂ _ _ ρ hEnv
    have hs₁ := ihEval h₁ hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hv₁ : HasValType v₁ (.nullable τ) := hs₁.2
            cases hNull : isNullVal v₁ with
            | true =>
                have hs₂ := ihEval h₂ hEnv
                cases hR₂ : eval fuel H ρ e₂ with
                | mk tr₂ r₂ =>
                    rw [hR₂] at hs₂
                    simp [eval, hR₁, hNull, hR₂]
                    exact ⟨traceAllowed_append hs₁.1 hs₂.1, hs₂.2⟩
            | false =>
                simp [eval, hR₁, hNull]
                exact ⟨hs₁.1, nullable_non_null hv₁ (isNullVal_false_ne hNull)⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ x τx eThen τ eElse hVar hThen hElse _ _ ρ hEnv
    let ⟨v, hvLook, hvTy⟩ := hEnv x (.nullable τx) hVar
    cases hNull : isNullVal v with
    | true =>
        simp [eval, hvLook, hNull]
        exact ihEval hElse hEnv
    | false =>
        simp [eval, hvLook, hNull]
        have hvNarrow : HasValType v τx := nullable_non_null hvTy (isNullVal_false_ne hNull)
        exact ihEval hThen (envOk_narrow hEnv hvLook hvNarrow)
  · intro Γ e₁ τ₁ x e₂ τ₂ h₁ h₂ _ _ ρ hEnv
    have hs₁ := ihEval h₁ hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ =>
            have hs₂ := ihEval h₂ (envOk_extend hEnv hs₁.2)
            cases hR₂ : eval fuel H ((x, v₁) :: ρ) e₂ with
            | mk tr₂ r₂ =>
                rw [hR₂] at hs₂
                simp [eval, hR₁, hR₂]
                exact ⟨traceAllowed_append hs₁.1 hs₂.1, hs₂.2⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ τ hBody _ ρ hEnv
    have hs₁ := ihEval hBody hEnv
    cases hR₁ : eval fuel H ρ e₁ with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok v₁ => simp [eval, hR₁]; exact ⟨hs₁.1, .some_opt hs₁.2⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, .null_opt⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro cap Γ eArg reqTy respTy hAllowed hArg _ ρ hEnv
    have hs₁ := ihEval hArg hEnv
    cases hR₁ : eval fuel H ρ eArg with
    | mk tr₁ r₁ =>
        rw [hR₁] at hs₁
        cases r₁ with
        | ok vArg =>
            have hCall := hHost cap reqTy respTy vArg hs₁.2
            have hTr : TraceAllowed C (tr₁ ++ [cap]) :=
              traceAllowed_append hs₁.1 (traceAllowed_singleton hAllowed)
            cases hOut : H.call cap reqTy respTy vArg with
            | ok vResp =>
                rw [hOut] at hCall
                simp [eval, hR₁, hOut]
                exact ⟨hTr, hCall⟩
            | err _ =>
                simp [eval, hR₁, hOut]
                exact ⟨hTr, trivial⟩
        | err _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | trap _ => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | outOfSteps => simp [eval, hR₁]; exact ⟨hs₁.1, trivial⟩
        | stuck => exact False.elim hs₁.2
  · intro Γ e₁ τ₁ τ₂ _ hAssign ihInner ρ hEnv
    exact safeResult_subsumption hAssign (ihInner ρ hEnv)
  · intros; trivial
  · intros; trivial

private theorem evalList_step_sound
    {H : Host} {fuel : Nat}
    (ihEval : ∀ {C Γ e τ ρ}, HasType C Γ e τ → EnvOk Γ ρ → SafeResult C τ (eval fuel H ρ e))
    (ihList : ∀ {C Γ xs τ ρ}, HasListExprType C Γ xs τ → EnvOk Γ ρ → SafeResult C (.list τ) (evalList fuel H ρ xs))
    {C : Catalog} {Γ : TyEnv} {xs : ExprList} {τ : SplType} {ρ : ValEnv}
    (hList : HasListExprType C Γ xs τ) (hEnv : EnvOk Γ ρ) :
    SafeResult C (.list τ) (evalList (fuel + 1) H ρ xs) := by
  match hList with
  | .nil =>
      exact ⟨traceAllowed_nil C, .list_ok .nil⟩
  | .cons (hd := hd) (tl := tl) hHd hTl =>
      have hs₁ := ihEval hHd hEnv
      cases hR₁ : eval fuel H ρ hd with
      | mk tr₁ r₁ =>
          rw [hR₁] at hs₁
          cases r₁ with
          | ok vHd =>
              have hs₂ := ihList hTl hEnv
              cases hR₂ : evalList fuel H ρ tl with
              | mk tr₂ r₂ =>
                  rw [hR₂] at hs₂
                  have hTr : TraceAllowed C (tr₁ ++ tr₂) := traceAllowed_append hs₁.1 hs₂.1
                  cases r₂ with
                  | ok vListVal =>
                      have hvList : HasValType vListVal (.list τ) := hs₂.2
                      match vListVal, hvList with
                      | .vList _, .list_ok hTlTy =>
                          simp [evalList, hR₁, hR₂]
                          exact ⟨hTr, .list_ok (.cons hs₁.2 hTlTy)⟩
                  | err _ => simp [evalList, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                  | trap _ => simp [evalList, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                  | outOfSteps => simp [evalList, hR₁, hR₂]; exact ⟨hTr, trivial⟩
                  | stuck => exact False.elim hs₂.2
          | err _ => simp [evalList, hR₁]; exact ⟨hs₁.1, trivial⟩
          | trap _ => simp [evalList, hR₁]; exact ⟨hs₁.1, trivial⟩
          | outOfSteps => simp [evalList, hR₁]; exact ⟨hs₁.1, trivial⟩
          | stuck => exact False.elim hs₁.2

private theorem soundness_induction (H : Host) (hHost : HostOk H) :
    ∀ (fuel : Nat),
      (∀ {C Γ e τ ρ}, HasType C Γ e τ → EnvOk Γ ρ → SafeResult C τ (eval fuel H ρ e)) ∧
      (∀ {C Γ xs τ ρ}, HasListExprType C Γ xs τ → EnvOk Γ ρ → SafeResult C (.list τ) (evalList fuel H ρ xs))
  | 0 =>
      ⟨fun _ _ => ⟨traceAllowed_nil _, trivial⟩,
       fun _ _ => ⟨traceAllowed_nil _, trivial⟩⟩
  | fuel + 1 =>
      let ⟨ihEval, ihList⟩ := soundness_induction H hHost fuel
      ⟨fun hTy hEnv => eval_step_sound hHost ihEval ihList hTy hEnv,
       fun hList hEnv => evalList_step_sound ihEval ihList hList hEnv⟩

-- --- Top-Level Soundness Theorems ---

/--
  **Theorem 1 — SPL Type & Capability Soundness (Progress + Preservation + Effect Containment).**
  If `e` has static type `τ` under catalog `C` and type environment `Γ`, `ρ` matches `Γ`,
  and `H` validates effect return schemas, then for any step budget `fuel`:
  1. `eval fuel H ρ e` NEVER gets `.stuck` (Progress),
  2. whenever it returns `.ok v`, `v` inhabits `τ` (Type Preservation), and
  3. every effect recorded in the trace is allowed by `C` (Capability Safety).
-/
theorem soundness {C : Catalog} {Γ : TyEnv} {e : Expr} {τ : SplType}
    {H : Host} {ρ : ValEnv} (fuel : Nat)
    (hTy : HasType C Γ e τ) (hEnv : EnvOk Γ ρ) (hHost : HostOk H) :
    SafeResult C τ (eval fuel H ρ e) :=
  (soundness_induction H hHost fuel).1 hTy hEnv

/-- Corollary (Progress): well-typed SPL expressions never evaluate to `.stuck`. -/
theorem progress {C : Catalog} {Γ : TyEnv} {e : Expr} {τ : SplType}
    {H : Host} {ρ : ValEnv} (fuel : Nat)
    (hTy : HasType C Γ e τ) (hEnv : EnvOk Γ ρ) (hHost : HostOk H) :
    (eval fuel H ρ e).2 ≠ .stuck := by
  have hSafe := soundness fuel hTy hEnv hHost
  intro hStuck
  have hOut := hSafe.2
  rw [hStuck] at hOut
  exact hOut

/-- Corollary (Type Preservation): every `.ok v` returned by a well-typed expression has type `τ`. -/
theorem preservation {C : Catalog} {Γ : TyEnv} {e : Expr} {τ : SplType}
    {H : Host} {ρ : ValEnv} {tr : Trace} {v : Val} (fuel : Nat)
    (hTy : HasType C Γ e τ) (hEnv : EnvOk Γ ρ) (hHost : HostOk H)
    (hEval : eval fuel H ρ e = (tr, .ok v)) :
    HasValType v τ := by
  have hSafe := soundness fuel hTy hEnv hHost
  rw [hEval] at hSafe
  exact hSafe.2

/--
  **Theorem 2 — Sidecar Ceiling Safety.**
  If `e` typechecks under sidecar catalog `C_sidecar` and `C_sidecar` obeys master ceiling `C_master`,
  then every effect emitted during execution is permitted by `C_master`.
-/
theorem ceiling_safety {C_sidecar C_master : Catalog} {Γ : TyEnv} {e : Expr} {τ : SplType}
    {H : Host} {ρ : ValEnv} (fuel : Nat)
    (hLeq : CatalogLeq C_sidecar C_master)
    (hTy : HasType C_sidecar Γ e τ) (hEnv : EnvOk Γ ρ) (hHost : HostOk H) :
    TraceAllowed C_master (eval fuel H ρ e).1 :=
  traceAllowed_mono hLeq (soundness fuel hTy hEnv hHost).1

/-- Corollary (Pure Module Isolation): a module checked under `Catalog.pure` emits zero effects. -/
theorem pure_emits_no_effects {Γ : TyEnv} {e : Expr} {τ : SplType}
    {H : Host} {ρ : ValEnv} (fuel : Nat)
    (hTy : HasType Catalog.pure Γ e τ) (hEnv : EnvOk Γ ρ) (hHost : HostOk H) :
    (eval fuel H ρ e).1 = [] := by
  have hTr := (soundness fuel hTy hEnv hHost).1
  cases hList : (eval fuel H ρ e).1 with
  | nil => rfl
  | cons c rest =>
      have hMem : c ∈ c :: rest := List.Mem.head rest
      rw [← hList] at hMem
      exact False.elim (hTr c hMem)

/--
  **Theorem 3 — Uncatchable VM Traps.**
  `try? e` catches recoverable `.err` into `.ok .vNull`, but ALWAYS propagates VM traps unchanged.
-/
theorem trap_uncatchable (fuel : Nat) (H : Host) (ρ : ValEnv) (e : Expr) (tr : Trace) (msg : String)
    (hTrap : eval fuel H ρ e = (tr, .trap msg)) :
    eval (fuel + 1) H ρ (.eTryOpt e) = (tr, .trap msg) := by
  simp [eval, hTrap]

theorem err_caught_by_tryOpt (fuel : Nat) (H : Host) (ρ : ValEnv) (e : Expr) (tr : Trace) (msg : String)
    (hErr : eval fuel H ρ e = (tr, .err msg)) :
    eval (fuel + 1) H ρ (.eTryOpt e) = (tr, .ok .vNull) := by
  simp [eval, hErr]

/--
  **Theorem 4 — Deterministic Replay.**
  Two hosts that return the same outcomes for identical effect calls produce identical `(trace, outcome)`.
-/
def HostsAgree (H₁ H₂ : Host) : Prop :=
  ∀ cap reqTy respTy vArg, H₁.call cap reqTy respTy vArg = H₂.call cap reqTy respTy vArg

theorem replay_determinism {H₁ H₂ : Host} (hAgree : HostsAgree H₁ H₂)
    (fuel : Nat) (ρ : ValEnv) (e : Expr) :
    eval fuel H₁ ρ e = eval fuel H₂ ρ e := by
  have hEq : H₁ = H₂ := by
    cases H₁; cases H₂
    congr
    funext cap reqTy respTy vArg
    exact hAgree cap reqTy respTy vArg
  rw [hEq]

end SplSoundness
