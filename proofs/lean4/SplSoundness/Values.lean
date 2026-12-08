/-
  SPL v5 Runtime Values, Closed-Record Typing, and Subtyping Soundness (`src/types.ts`, `src/interpreter.ts`)

  Proves:
  - Pure value representation (`Val` has no heap references or mutable aliasing).
  - Every value of a `ValidValueType` is a valid JSON value (`hasValType_isJson`).
  - Required record fields are always present with matching type (`hasRecType_req_lookup`).
  - Optional record fields are either absent or present with matching type (`hasRecType_opt_lookup`).
  - Subtyping soundness (`val_subsumption`): `HasValType v τ₁ → Assign τ₁ τ₂ → HasValType v τ₂`.
-/

import SplSoundness.Types

namespace SplSoundness

mutual
  /-- Immutable algebraic SPL v5 runtime values (no pointers or mutable references). -/
  inductive Val where
    | vNull
    | vVoid
    | vBool (b : Bool)
    | vInt (n : Int)
    | vFloat (f : Int)   -- abstract finite IEEE-754 float carrier
    | vStr (s : String)
    | vList (xs : ValList)
    | vRecord (fs : FieldVals)

  inductive ValList where
    | nil
    | cons (hd : Val) (tl : ValList)

  inductive FieldVals where
    | nil
    | cons (k : String) (v : Val) (rest : FieldVals)
end

/-- Look up a runtime field value by key. -/
def lookupFieldVal : FieldVals → String → Option Val
  | .nil, _ => none
  | .cons k v rest, name => if k == name then some v else lookupFieldVal rest name

/- Predicate characterizing JSON-compatible runtime values (everything except `vVoid`). -/
mutual
  inductive IsJsonVal : Val → Prop where
    | vNull : IsJsonVal .vNull
    | vBool : IsJsonVal (.vBool b)
    | vInt : IsJsonVal (.vInt n)
    | vFloat : IsJsonVal (.vFloat f)
    | vStr : IsJsonVal (.vStr s)
    | vList : IsJsonList xs → IsJsonVal (.vList xs)
    | vRecord : IsJsonFields fs → IsJsonVal (.vRecord fs)

  inductive IsJsonList : ValList → Prop where
    | nil : IsJsonList .nil
    | cons : IsJsonVal hd → IsJsonList tl → IsJsonList (.cons hd tl)

  inductive IsJsonFields : FieldVals → Prop where
    | nil : IsJsonFields .nil
    | cons : IsJsonVal v → IsJsonFields rest → IsJsonFields (.cons k v rest)
end

/-- Closed-record invariant: every key present at runtime is declared in the record schema `ft`. -/
def ClosedRec : FieldVals → FieldTypes → Prop
  | .nil, _ => True
  | .cons k _ rest, ft => (lookupFieldType ft k ≠ none) ∧ ClosedRec rest ft

theorem closedRec_mono {fs : FieldVals} {ft₁ ft₂ : FieldTypes}
    (hSub : SubsetKeys ft₁ ft₂) : ClosedRec fs ft₁ → ClosedRec fs ft₂ :=
  match fs with
  | .nil => fun _ => trivial
  | .cons k _ _ => fun h => ⟨hSub k h.1, closedRec_mono hSub h.2⟩

theorem closed_lookup_none {fs : FieldVals} {ft : FieldTypes} {k : String}
    (hClosed : ClosedRec fs ft) (hNone : lookupFieldType ft k = none) :
    lookupFieldVal fs k = none := by
  cases fs with
  | nil => rfl
  | cons k' v rest =>
      dsimp [lookupFieldVal]
      cases hEq : (k' == k) with
      | true =>
          have hkeq : k' = k := beq_iff_eq.mp hEq
          rw [hkeq] at hClosed
          exact absurd hNone hClosed.1
      | false =>
          exact closed_lookup_none hClosed.2 hNone

/- Runtime value typing judgment (`validateRuntimeValue` in `src/types.ts`). -/
mutual
  inductive HasValType : Val → SplType → Prop where
    | null_null : HasValType .vNull .null
    | void_ok : HasValType .vVoid .void
    | null_opt : HasValType .vNull (.nullable τ)
    | some_opt : HasValType v τ → HasValType v (.nullable τ)
    | bool_ok : HasValType (.vBool b) .bool
    | int_ok : HasValType (.vInt n) .int
    | float_ok : HasValType (.vFloat f) .float
    | str_ok : HasValType (.vStr s) .str
    | str_union : s ∈ lits → HasValType (.vStr s) (.strUnion lits)
    | list_ok : HasListType xs τ → HasValType (.vList xs) (.list τ)
    | map_ok : HasMapType fs τ → HasValType (.vRecord fs) (.map τ)
    | rec_ok :
        IsJsonFields fs →
        ClosedRec fs ft →
        HasRecType fs ft →
        HasValType (.vRecord fs) (.record ft)
    | json_ok : IsJsonVal v → HasValType v .json

  inductive HasListType : ValList → SplType → Prop where
    | nil : HasListType .nil τ
    | cons : HasValType hd τ → HasListType tl τ → HasListType (.cons hd tl) τ

  inductive HasMapType : FieldVals → SplType → Prop where
    | nil : HasMapType .nil τ
    | cons : HasValType v τ → HasMapType rest τ → HasMapType (.cons k v rest) τ

  inductive HasRecType : FieldVals → FieldTypes → Prop where
    | nil {fs : FieldVals} : HasRecType fs .nil
    | cons_req {fs : FieldVals} {k : String} {v : Val} {τ : SplType} {rest : FieldTypes} :
        lookupFieldVal fs k = some v →
        HasValType v τ →
        HasRecType fs rest →
        HasRecType fs (.cons k false τ rest)
    | cons_opt_none {fs : FieldVals} {k : String} {τ : SplType} {rest : FieldTypes} :
        lookupFieldVal fs k = none →
        HasRecType fs rest →
        HasRecType fs (.cons k true τ rest)
    | cons_opt_some {fs : FieldVals} {k : String} {v : Val} {τ : SplType} {rest : FieldTypes} :
        lookupFieldVal fs k = some v →
        HasValType v τ →
        HasRecType fs rest →
        HasRecType fs (.cons k true τ rest)
end

/-- Helper: mapping a value-typing implication over a typed list. -/
theorem list_map_type {xs : ValList} {τ₁ τ₂ : SplType}
    (f : ∀ v, HasValType v τ₁ → HasValType v τ₂) :
    HasListType xs τ₁ → HasListType xs τ₂
  | .nil => .nil
  | .cons hd tl => .cons (f _ hd) (list_map_type f tl)

/-- Helper: mapping a value-typing implication over a typed map. -/
theorem map_map_type {fs : FieldVals} {τ₁ τ₂ : SplType}
    (f : ∀ v, HasValType v τ₁ → HasValType v τ₂) :
    HasMapType fs τ₁ → HasMapType fs τ₂
  | .nil => .nil
  | .cons hd tl => .cons (f _ hd) (map_map_type f tl)

/-- Helper: lifting `IsJsonVal` over a typed `ValList`. -/
theorem list_to_json {xs : ValList} {τ : SplType}
    (f : ∀ v, HasValType v τ → IsJsonVal v) :
    HasListType xs τ → IsJsonList xs
  | .nil => .nil
  | .cons hd tl => .cons (f _ hd) (list_to_json f tl)

/-- Helper: lifting `IsJsonVal` over a typed `FieldVals` map. -/
theorem map_to_json {fs : FieldVals} {τ : SplType}
    (f : ∀ v, HasValType v τ → IsJsonVal v) :
    HasMapType fs τ → IsJsonFields fs
  | .nil => .nil
  | .cons hd tl => .cons (f _ hd) (map_to_json f tl)

/-- Every runtime value inhabiting a `ValidValueType` is JSON-compatible (never `vVoid`). -/
theorem hasValType_isJson {v : Val} {τ : SplType}
    (hv : HasValType v τ) (hValid : ValidValueType τ) : IsJsonVal v :=
  match hv with
  | .null_null => .vNull
  | .void_ok => absurd hValid void_not_valid_value
  | .null_opt => .vNull
  | .some_opt hInner =>
      match hValid with
      | .nullable hValidInner => hasValType_isJson hInner hValidInner
  | .bool_ok => .vBool
  | .int_ok => .vInt
  | .float_ok => .vFloat
  | .str_ok => .vStr
  | .str_union _ => .vStr
  | .list_ok hxs =>
      match hValid with
      | .list hValidElem =>
          .vList (list_to_json (fun _ hElem => hasValType_isJson hElem hValidElem) hxs)
  | .map_ok hfs =>
      match hValid with
      | .map hValidVal =>
          .vRecord (map_to_json (fun _ hVal => hasValType_isJson hVal hValidVal) hfs)
  | .rec_ok hJson _ _ => .vRecord hJson
  | .json_ok hJson => hJson

/-- Looking up a required field in a well-typed record always succeeds with a value of the declared type. -/
theorem hasRecType_req_lookup {fs : FieldVals} {ft : FieldTypes} {k : String} {τ : SplType}
    (hRec : HasRecType fs ft) (hLook : lookupFieldType ft k = some (false, τ)) :
    ∃ v, lookupFieldVal fs k = some v ∧ HasValType v τ := by
  cases hRec with
  | nil =>
      simp [lookupFieldType] at hLook
  | @cons_req _ k' v' τ' rest hVal hTy hRest =>
      cases hEq : (k' == k) with
      | true =>
          have hkeq : k' = k := beq_iff_eq.mp hEq
          simp [lookupFieldType, hEq] at hLook
          rw [hkeq] at hVal
          rw [← hLook]
          exact ⟨v', hVal, hTy⟩
      | false =>
          simp [lookupFieldType, hEq] at hLook
          exact hasRecType_req_lookup hRest hLook
  | @cons_opt_none _ k' τ' rest _ hRest =>
      cases hEq : (k' == k) with
      | true =>
          simp [lookupFieldType, hEq] at hLook
      | false =>
          simp [lookupFieldType, hEq] at hLook
          exact hasRecType_req_lookup hRest hLook
  | @cons_opt_some _ k' _ τ' rest _ _ hRest =>
      cases hEq : (k' == k) with
      | true =>
          simp [lookupFieldType, hEq] at hLook
      | false =>
          simp [lookupFieldType, hEq] at hLook
          exact hasRecType_req_lookup hRest hLook

/-- Looking up an optional field in a well-typed record yields either `none` or `some v` of type `τ`. -/
theorem hasRecType_opt_lookup {fs : FieldVals} {ft : FieldTypes} {k : String} {τ : SplType}
    (hRec : HasRecType fs ft) (hLook : lookupFieldType ft k = some (true, τ)) :
    lookupFieldVal fs k = none ∨ ∃ v, lookupFieldVal fs k = some v ∧ HasValType v τ := by
  cases hRec with
  | nil =>
      simp [lookupFieldType] at hLook
  | @cons_req _ k' _ τ' rest _ _ hRest =>
      cases hEq : (k' == k) with
      | true =>
          simp [lookupFieldType, hEq] at hLook
      | false =>
          simp [lookupFieldType, hEq] at hLook
          exact hasRecType_opt_lookup hRest hLook
  | @cons_opt_none _ k' τ' rest hNone hRest =>
      cases hEq : (k' == k) with
      | true =>
          have hkeq : k' = k := beq_iff_eq.mp hEq
          rw [hkeq] at hNone
          exact Or.inl hNone
      | false =>
          simp [lookupFieldType, hEq] at hLook
          exact hasRecType_opt_lookup hRest hLook
  | @cons_opt_some _ k' v' τ' rest hVal hTy hRest =>
      cases hEq : (k' == k) with
      | true =>
          have hkeq : k' = k := beq_iff_eq.mp hEq
          simp [lookupFieldType, hEq] at hLook
          rw [hkeq] at hVal
          rw [← hLook]
          exact Or.inr ⟨v', hVal, hTy⟩
      | false =>
          simp [lookupFieldType, hEq] at hLook
          exact hasRecType_opt_lookup hRest hLook

/-- Unified lookup lemma for required or optional fields. -/
theorem hasRecType_any_lookup {fs : FieldVals} {ft : FieldTypes} {k : String} {opt : Bool} {τ : SplType}
    (hRec : HasRecType fs ft) (hLook : lookupFieldType ft k = some (opt, τ)) :
    lookupFieldVal fs k = none ∨ ∃ v, lookupFieldVal fs k = some v ∧ HasValType v τ := by
  cases opt with
  | false => exact Or.inr (hasRecType_req_lookup hRec hLook)
  | true => exact hasRecType_opt_lookup hRec hLook

/- Subtyping Soundness (Value Subsumption): static assignability preserves runtime value typing. -/
mutual
  theorem val_subsumption {v : Val} {τ₁ τ₂ : SplType}
      (hv : HasValType v τ₁) (hSub : Assign τ₁ τ₂) : HasValType v τ₂ :=
    match hSub with
    | .refl => hv
    | .null_opt =>
        match hv with
        | .null_null => .null_opt
    | .val_opt hInner => .some_opt (val_subsumption hv hInner)
    | .opt_opt hInner =>
        match hv with
        | .null_opt => .null_opt
        | .some_opt hSome => .some_opt (val_subsumption hSome hInner)
    | .str_u_str =>
        match hv with
        | .str_union _ => .str_ok
    | .str_u_sub hMem =>
        match hv with
        | .str_union hs => .str_union (hMem _ hs)
    | .to_json hValid => .json_ok (hasValType_isJson hv hValid)
    | .list_cov hElem =>
        match hv with
        | .list_ok hxs => .list_ok (list_map_type (fun _ h => val_subsumption h hElem) hxs)
    | .map_cov hVal =>
        match hv with
        | .map_ok hfs => .map_ok (map_map_type (fun _ h => val_subsumption h hVal) hfs)
    | .rec_sub hSubKeys hSubFields =>
        match hv with
        | .rec_ok hJson hClosed hRec =>
            .rec_ok hJson (closedRec_mono hSubKeys hClosed) (rec_subsumption hClosed hRec hSubFields)

  theorem rec_subsumption {fs : FieldVals} {ft₁ ft₂ : FieldTypes}
      (hClosed : ClosedRec fs ft₁) (hRec : HasRecType fs ft₁) (hSub : AssignFields ft₁ ft₂) :
      HasRecType fs ft₂ :=
    match hSub with
    | .nil => .nil
    | .cons_req hLook hSubTy hRest =>
        let ⟨_, hvLook, hvTy⟩ := hasRecType_req_lookup hRec hLook
        .cons_req hvLook (val_subsumption hvTy hSubTy) (rec_subsumption hClosed hRec hRest)
    | .cons_opt_present hLook hSubTy hRest =>
        match hasRecType_any_lookup hRec hLook with
        | .inl hNone =>
            .cons_opt_none hNone (rec_subsumption hClosed hRec hRest)
        | .inr ⟨_, hvLook, hvTy⟩ =>
            .cons_opt_some hvLook (val_subsumption hvTy hSubTy) (rec_subsumption hClosed hRec hRest)
    | .cons_opt_absent hNone hRest =>
        .cons_opt_none (closed_lookup_none hClosed hNone) (rec_subsumption hClosed hRec hRest)
end

end SplSoundness
