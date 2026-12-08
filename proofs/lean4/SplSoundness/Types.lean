/-
  SPL v5 Core Type System & Assignability (`src/types.ts`)

  Formalizes SPL v5's non-recursive type algebra:
  - Primitives: Null, Bool, Int, Float, Str, Json, Void
  - Value-semantic immutable collections: List[T], Map[Str, T]
  - Explicit nullability: T?
  - Closed string literal unions: "a" | "b" | ...
  - Closed records with required & optional fields: { a: Int, b?: Str }
  - Strict assignability (no implicit Int/Float coercion, no Void in Json)
-/

namespace SplSoundness

mutual
  /-- Non-recursive SPL v5 static types (recursive aliases are statically rejected by `E_RECURSIVE_TYPE`). -/
  inductive SplType where
    | null
    | bool
    | int
    | float
    | str
    | json
    | void
    | list (elem : SplType)
    | map (val : SplType)
    | nullable (inner : SplType)
    | strUnion (lits : List String)
    | record (fields : FieldTypes)

  /-- Closed record field schema list: `(fieldName, isOptional, fieldType)`. -/
  inductive FieldTypes where
    | nil
    | cons (name : String) (optional : Bool) (ty : SplType) (rest : FieldTypes)
end

/-- Look up a field declaration in a closed record schema. -/
def lookupFieldType : FieldTypes → String → Option (Bool × SplType)
  | .nil, _ => none
  | .cons k opt ty rest, name =>
      if k == name then some (opt, ty) else lookupFieldType rest name

/- Well-formed runtime value types (forbids `Void` inside `Json`, `List`, `Map`, `Nullable`, or records). -/
mutual
  inductive ValidValueType : SplType → Prop where
    | null : ValidValueType .null
    | bool : ValidValueType .bool
    | int : ValidValueType .int
    | float : ValidValueType .float
    | str : ValidValueType .str
    | json : ValidValueType .json
    | strUnion : ValidValueType (.strUnion lits)
    | list : ValidValueType τ → ValidValueType (.list τ)
    | map : ValidValueType τ → ValidValueType (.map τ)
    | nullable : ValidValueType τ → ValidValueType (.nullable τ)
    | record : ValidFieldTypes ft → ValidValueType (.record ft)

  inductive ValidFieldTypes : FieldTypes → Prop where
    | nil : ValidFieldTypes .nil
    | cons : ValidValueType τ → ValidFieldTypes rest → ValidFieldTypes (.cons k opt τ rest)
end

/-- Closed-record key containment: every field declared in `fs₁` is also declared in `fs₂`. -/
def SubsetKeys (fs₁ fs₂ : FieldTypes) : Prop :=
  ∀ k, lookupFieldType fs₁ k ≠ none → lookupFieldType fs₂ k ≠ none

/-
  SPL v5 static assignability (`isAssignable` in `src/types.ts`).
  - Immutable `List[T]` and `Map[Str, T]` are safely covariant (pure value semantics).
  - `T` widens to `T?`, and `Null` widens to `T?`.
  - String literal unions widen to `Str` or superset string literal unions.
  - Any `ValidValueType` widens to `Json`, while `Void` never widens to `Json`.
  - No implicit `Int` ↔ `Float` coercion.
  - Closed record subtyping enforces `SubsetKeys` (no undeclared extra fields).
-/
mutual
  inductive Assign : SplType → SplType → Prop where
    | refl : Assign τ τ
    | null_opt : Assign .null (.nullable τ)
    | val_opt : Assign τ₁ τ₂ → Assign τ₁ (.nullable τ₂)
    | opt_opt : Assign τ₁ τ₂ → Assign (.nullable τ₁) (.nullable τ₂)
    | str_u_str : Assign (.strUnion lits) .str
    | str_u_sub : (∀ s, s ∈ l₁ → s ∈ l₂) → Assign (.strUnion l₁) (.strUnion l₂)
    | to_json : ValidValueType τ → Assign τ .json
    | list_cov : Assign τ₁ τ₂ → Assign (.list τ₁) (.list τ₂)
    | map_cov : Assign τ₁ τ₂ → Assign (.map τ₁) (.map τ₂)
    | rec_sub :
        SubsetKeys fs₁ fs₂ →
        AssignFields fs₁ fs₂ →
        Assign (.record fs₁) (.record fs₂)

  inductive AssignFields : FieldTypes → FieldTypes → Prop where
    | nil : AssignFields fs₁ .nil
    | cons_req :
        lookupFieldType fs₁ k = some (false, τ₁) →
        Assign τ₁ τ₂ →
        AssignFields fs₁ rest₂ →
        AssignFields fs₁ (.cons k false τ₂ rest₂)
    | cons_opt_present :
        lookupFieldType fs₁ k = some (opt₁, τ₁) →
        Assign τ₁ τ₂ →
        AssignFields fs₁ rest₂ →
        AssignFields fs₁ (.cons k true τ₂ rest₂)
    | cons_opt_absent :
        lookupFieldType fs₁ k = none →
        AssignFields fs₁ rest₂ →
        AssignFields fs₁ (.cons k true τ₂ rest₂)
end

/-- SPL forbids implicit `Int` -> `Float` coercion (explicit `as Float` cast required). -/
theorem no_int_to_float : ¬ Assign .int .float := by
  intro h
  cases h

/-- SPL forbids implicit `Float` -> `Int` coercion (explicit `as Int` cast required). -/
theorem no_float_to_int : ¬ Assign .float .int := by
  intro h
  cases h

/-- `Void` is not a valid value type. -/
theorem void_not_valid_value : ¬ ValidValueType .void := by
  intro h
  cases h

/-- `Void` can never widen to `Json`. -/
theorem no_void_to_json : ¬ Assign .void .json := by
  intro h
  cases h with
  | to_json hv => exact void_not_valid_value hv

/-- `Void` can never widen to any valid value type (including `Json` or any nested `T?`). -/
theorem no_void_to_valid_value {τ : SplType} (h : Assign .void τ) (hv : ValidValueType τ) : False :=
  match h with
  | .refl => void_not_valid_value hv
  | .val_opt hsub =>
      match hv with
      | .nullable hvInner => no_void_to_valid_value hsub hvInner
  | .to_json hvVoid => void_not_valid_value hvVoid

/-- `Void` can never widen to a nullable valid value type. -/
theorem no_void_to_nullable {τ : SplType} (hv : ValidValueType τ) : ¬ Assign .void (.nullable τ) :=
  fun h => no_void_to_valid_value h (.nullable hv)

end SplSoundness
