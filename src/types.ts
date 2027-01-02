import { Diagnostic, Span } from "./ast.js";

export type PrimName = "number" | "string" | "boolean" | "bigint" | "symbol" | "Null";
export type IfaceName = "Primitive" | "Numeric" | "Callable" | "Composite" | "Record" | "Tuple" | "Enum";

export interface EffectSet {
  fixed: Set<string>;
  vars: Set<number>;
}

export function makeEffectSet(fixed: Iterable<string> = [], vars: Iterable<number> = []): EffectSet {
  return { fixed: new Set(fixed), vars: new Set(vars) };
}

export function unionEffects(a: EffectSet, b: EffectSet): EffectSet {
  return {
    fixed: new Set([...a.fixed, ...b.fixed]),
    vars: new Set([...a.vars, ...b.vars]),
  };
}

export interface FieldPolarity {
  read?: Ty;
  write?: Ty;
}

export type Ty =
  | { kind: "top" }
  | { kind: "bot" }
  | { kind: "prim"; name: PrimName }
  | { kind: "iface"; name: IfaceName }
  | { kind: "js_value" }
  | { kind: "js_ref"; inner: Ty }
  | { kind: "array"; elem: Ty }
  | { kind: "readonly_array"; elem: Ty }
  | { kind: "tuple"; elems: Ty[] }
  | { kind: "record"; fields: Map<string, FieldPolarity>; open: boolean }
  | { kind: "struct"; name: string; typeArgs: Ty[]; fields: Map<string, Ty>; isReadonly?: boolean; invariantFields?: Set<string> }
  | { kind: "enum"; name: string; typeArgs: Ty[] }
  | { kind: "fn"; params: Ty[]; effects: EffectSet; ret: Ty }
  | { kind: "union"; members: Ty[] }
  | { kind: "inter"; members: Ty[] }
  | { kind: "var"; id: number; level: number; weak: boolean; lower: Ty[]; upper: Ty[] }
  | { kind: "param"; name: string; bounds: string[] };

export const TY_TOP: Ty = { kind: "top" };
export const TY_BOT: Ty = { kind: "bot" };
export const TY_NUMBER: Ty = { kind: "prim", name: "number" };
export const TY_STRING: Ty = { kind: "prim", name: "string" };
export const TY_BOOLEAN: Ty = { kind: "prim", name: "boolean" };
export const TY_BIGINT: Ty = { kind: "prim", name: "bigint" };
export const TY_SYMBOL: Ty = { kind: "prim", name: "symbol" };
export const TY_NULL: Ty = { kind: "prim", name: "Null" };
export const TY_JS_VALUE: Ty = { kind: "js_value" };

export const TY_IFACE_PRIMITIVE: Ty = { kind: "iface", name: "Primitive" };
export const TY_IFACE_NUMERIC: Ty = { kind: "iface", name: "Numeric" };
export const TY_IFACE_CALLABLE: Ty = { kind: "iface", name: "Callable" };
export const TY_IFACE_COMPOSITE: Ty = { kind: "iface", name: "Composite" };
export const TY_IFACE_RECORD: Ty = { kind: "iface", name: "Record" };
export const TY_IFACE_TUPLE: Ty = { kind: "iface", name: "Tuple" };
export const TY_IFACE_ENUM: Ty = { kind: "iface", name: "Enum" };

export function makeArrayTy(elem: Ty): Ty {
  return { kind: "array", elem };
}

export function makeReadonlyArrayTy(elem: Ty): Ty {
  return { kind: "readonly_array", elem };
}

export function makeTupleTy(elems: Ty[]): Ty {
  return { kind: "tuple", elems };
}

export function makeOptionTy(inner: Ty): Ty {
  return { kind: "enum", name: "Option", typeArgs: [inner] };
}

export function makeResultTy(ok: Ty, err: Ty): Ty {
  return { kind: "enum", name: "Result", typeArgs: [ok, err] };
}

export function makeOrderingTy(): Ty {
  return { kind: "enum", name: "Ordering", typeArgs: [] };
}

export function makeUnionTy(members: Ty[]): Ty {
  const flat: Ty[] = [];
  for (const m of members) {
    if (m.kind === "bot") continue;
    if (m.kind === "top") return TY_TOP;
    if (m.kind === "union") flat.push(...m.members);
    else flat.push(m);
  }
  const dedup: Ty[] = [];
  const seen = new Set<string>();
  for (const m of flat) {
    const key = formatTy(m);
    if (!seen.has(key)) {
      seen.add(key);
      dedup.push(m);
    }
  }
  if (dedup.length === 0) return TY_BOT;
  if (dedup.length === 1) return dedup[0];
  // Merge covariant nominal enums of the same name: Option[A] | Option[B] => Option[A | B]
  const enumsByName = new Map<string, Extract<Ty, { kind: "enum" }>[]>();
  const nonEnums: Ty[] = [];
  for (const m of dedup) {
    if (m.kind === "enum") {
      const list = enumsByName.get(m.name) ?? [];
      list.push(m);
      enumsByName.set(m.name, list);
    } else {
      nonEnums.push(m);
    }
  }
  const merged: Ty[] = [...nonEnums];
  for (const [name, list] of enumsByName.entries()) {
    if (list.length === 1) {
      merged.push(list[0]);
    } else {
      const arity = list[0].typeArgs.length;
      const mergedArgs: Ty[] = [];
      for (let i = 0; i < arity; i++) {
        mergedArgs.push(makeUnionTy(list.map((e) => e.typeArgs[i])));
      }
      merged.push({ kind: "enum", name, typeArgs: mergedArgs });
    }
  }
  if (merged.length === 1) return merged[0];
  return { kind: "union", members: merged };
}

export function makeInterTy(members: Ty[]): Ty {
  const flat: Ty[] = [];
  for (const m of members) {
    if (m.kind === "top") continue;
    if (m.kind === "bot") return TY_BOT;
    if (m.kind === "inter") flat.push(...m.members);
    else flat.push(m);
  }
  const dedup: Ty[] = [];
  const seen = new Set<string>();
  for (const m of flat) {
    const key = formatTy(m);
    if (!seen.has(key)) {
      seen.add(key);
      dedup.push(m);
    }
  }
  if (dedup.length === 0) return TY_TOP;
  if (dedup.length === 1) return dedup[0];
  return { kind: "inter", members: dedup };
}

export function makeRecordTy(fields: Map<string, FieldPolarity>, open: boolean): Ty {
  return { kind: "record", fields, open };
}

export function makeMutRecordTy(fields: Record<string, Ty>, open = false): Ty {
  const m = new Map<string, FieldPolarity>();
  for (const [k, v] of Object.entries(fields)) {
    m.set(k, { read: v, write: v });
  }
  return { kind: "record", fields: m, open };
}

/**
 * Simple-sub / MLsub Biunification Constraint Solver (SPEC §2.1, §2.5).
 */
export class TypeSolver {
  private nextVarId = 1;
  private nextEffVarId = 1;
  public readonly diagnostics: Diagnostic[] = [];

  freshVar(level = 0, weak = false): Extract<Ty, { kind: "var" }> {
    return { kind: "var", id: this.nextVarId++, level, weak, lower: [], upper: [] };
  }

  freshEffectVar(): number {
    return this.nextEffVarId++;
  }

  /**
   * Mark all type variables reachable from `ty` as weak (monomorphic) to enforce
   * the Value Restriction on mutable allocations (SPEC §2.5).
   */
  markWeak(ty: Ty, seen = new Set<number>()): void {
    switch (ty.kind) {
      case "var":
        if (seen.has(ty.id)) return;
        seen.add(ty.id);
        ty.weak = true;
        for (const l of ty.lower) this.markWeak(l, seen);
        for (const u of ty.upper) this.markWeak(u, seen);
        return;
      case "array":
        this.markWeak(ty.elem, seen);
        return;
      case "readonly_array":
        this.markWeak(ty.elem, seen);
        return;
      case "js_ref":
        this.markWeak(ty.inner, seen);
        return;
      case "tuple":
        ty.elems.forEach((e) => this.markWeak(e, seen));
        return;
      case "record":
        for (const fp of ty.fields.values()) {
          if (fp.read) this.markWeak(fp.read, seen);
          if (fp.write) this.markWeak(fp.write, seen);
        }
        return;
      case "struct":
        ty.typeArgs.forEach((a) => this.markWeak(a, seen));
        for (const f of ty.fields.values()) this.markWeak(f, seen);
        return;
      case "enum":
        ty.typeArgs.forEach((a) => this.markWeak(a, seen));
        return;
      case "fn":
        ty.params.forEach((p) => this.markWeak(p, seen));
        this.markWeak(ty.ret, seen);
        return;
      case "union":
      case "inter":
        ty.members.forEach((m) => this.markWeak(m, seen));
        return;
    }
  }

  /**
   * Solve `lhs <: rhs` under Algebraic Subtyping rules.
   */
  constrain(lhs: Ty, rhs: Ty, span?: Span, cache = new Set<string>()): boolean {
    if (lhs === rhs) return true;
    if (lhs.kind === "bot" || rhs.kind === "top") return true;
    if (lhs.kind === "js_value" && rhs.kind === "js_value") return true;

    const pairKey = this.pairKey(lhs, rhs);
    if (pairKey) {
      if (cache.has(pairKey)) return true;
      cache.add(pairKey);
    }

    // Type variables (biunification)
    if (lhs.kind === "var") {
      if (rhs.kind === "var" && lhs.id === rhs.id) return true;
      if (lhs.weak && rhs.kind === "var") rhs.weak = true;
      if (rhs.kind === "var" && rhs.weak) lhs.weak = true;
      if (!lhs.upper.includes(rhs)) {
        lhs.upper.push(rhs);
        if (rhs.kind === "var" && !rhs.lower.includes(lhs)) {
          rhs.lower.push(lhs);
        }
        for (const lb of [...lhs.lower]) {
          if (!this.constrain(lb, rhs, span, cache)) return false;
        }
        if (rhs.kind === "var") {
          for (const ub of [...rhs.upper]) {
            if (!this.constrain(lhs, ub, span, cache)) return false;
          }
        }
      }
      return true;
    }
    if (rhs.kind === "var") {
      if (!rhs.lower.includes(lhs)) {
        rhs.lower.push(lhs);
        for (const ub of [...rhs.upper]) {
          if (!this.constrain(lhs, ub, span, cache)) return false;
        }
      }
      return true;
    }

    // Unions & Intersections
    if (lhs.kind === "union") {
      return lhs.members.every((m) => this.constrain(m, rhs, span, cache));
    }
    if (rhs.kind === "inter") {
      return rhs.members.every((m) => this.constrain(lhs, m, span, cache));
    }
    if (rhs.kind === "union") {
      // Try matching any branch without polluting diagnostics on failed speculative attempts
      for (const m of rhs.members) {
        const snapLen = this.diagnostics.length;
        if (this.tryConstrainSpeculative(lhs, m)) {
          return this.constrain(lhs, m, span, cache);
        }
        this.diagnostics.length = snapLen;
      }
      this.report(span, `Type '${this.pretty(lhs)}' is not a subtype of '${this.pretty(rhs)}'`);
      return false;
    }
    if (lhs.kind === "inter") {
      for (const m of lhs.members) {
        if (this.tryConstrainSpeculative(m, rhs)) {
          return this.constrain(m, rhs, span, cache);
        }
      }
      this.report(span, `Type '${this.pretty(lhs)}' is not a subtype of '${this.pretty(rhs)}'`);
      return false;
    }

    // Rigid type parameters
    if (lhs.kind === "param" && rhs.kind === "param") {
      if (lhs.name === rhs.name) return true;
      this.report(span, `Incompatible type parameters '${lhs.name}' and '${rhs.name}'`);
      return false;
    }

    // Built-in interface hierarchy (§2.3)
    if (rhs.kind === "iface") {
      if (this.satisfiesInterface(lhs, rhs.name)) return true;
      this.report(span, `Type '${this.pretty(lhs)}' does not implement interface '${rhs.name}'`);
      return false;
    }

    // Primitives
    if (lhs.kind === "prim" && rhs.kind === "prim") {
      if (lhs.name === rhs.name) return true;
      this.report(span, `Type '${lhs.name}' is not assignable to '${rhs.name}'`);
      return false;
    }

    // JsRef
    if (lhs.kind === "js_ref" && rhs.kind === "js_ref") {
      return this.constrain(lhs.inner, rhs.inner, span, cache) && this.constrain(rhs.inner, lhs.inner, span, cache);
    }

    // Arrays: STRICTLY INVARIANT (§2.2, §2.5)
    if (lhs.kind === "array" && rhs.kind === "array") {
      const cov = this.constrain(lhs.elem, rhs.elem, span, cache);
      const contra = this.constrain(rhs.elem, lhs.elem, span, cache);
      return cov && contra;
    }

    // ReadonlyArrays: STRICTLY COVARIANT (VERIFICATION_SPEC §4.3)
    if (lhs.kind === "readonly_array" && rhs.kind === "readonly_array") {
      return this.constrain(lhs.elem, rhs.elem, span, cache);
    }

    // Tuples: COVARIANT (§2.2)
    if (lhs.kind === "tuple" && rhs.kind === "tuple") {
      if (lhs.elems.length !== rhs.elems.length) {
        this.report(span, `Tuple length mismatch: expected ${rhs.elems.length}, got ${lhs.elems.length}`);
        return false;
      }
      return lhs.elems.every((e, i) => this.constrain(e, rhs.elems[i], span, cache));
    }

    // Nominal Enums: COVARIANT in typeArgs (immutable payloads §2.2)
    if (lhs.kind === "enum" && rhs.kind === "enum") {
      if (lhs.name !== rhs.name || lhs.typeArgs.length !== rhs.typeArgs.length) {
        this.report(span, `Enum '${this.pretty(lhs)}' is not assignable to '${this.pretty(rhs)}'`);
        return false;
      }
      return lhs.typeArgs.every((a, i) => this.constrain(a, rhs.typeArgs[i], span, cache));
    }

    // Nominal Structs: nominal identity (covariant in typeArgs if readonly, invariant otherwise)
    if (lhs.kind === "struct" && rhs.kind === "struct") {
      if (lhs.name !== rhs.name || lhs.typeArgs.length !== rhs.typeArgs.length) {
        this.report(span, `Nominal struct '${lhs.name}' is not assignable to '${rhs.name}' (§2.4)`);
        return false;
      }
      if (lhs.isReadonly && rhs.isReadonly) {
        return lhs.typeArgs.every((a, i) => this.constrain(a, rhs.typeArgs[i], span, cache));
      }
      return lhs.typeArgs.every(
        (a, i) => this.constrain(a, rhs.typeArgs[i], span, cache) && this.constrain(rhs.typeArgs[i], a, span, cache)
      );
    }

    // Nominal Struct -> Structural Row Record (§2.4, §2.5, VERIFICATION_SPEC §4.2, §4.4)
    if (lhs.kind === "struct" && rhs.kind === "record") {
      for (const [k, rPol] of rhs.fields.entries()) {
        const lField = lhs.fields.get(k);
        if (!lField) {
          this.report(span, `Struct '${lhs.name}' is missing required field '${k}'`);
          return false;
        }
        if (rPol.read && !this.constrain(lField, rPol.read, span, cache)) return false;
        if (rPol.write) {
          if (lhs.isReadonly) {
            this.diagnostics.push({
              code: "E_READONLY_FIELD_WRITE",
              message: `Readonly struct '${lhs.name}' cannot satisfy mutable row constraint on field '${k}'`,
              span,
            });
            return false;
          }
          if (lhs.invariantFields?.has(k)) {
            this.diagnostics.push({
              code: "E_INVARIANT_ROW_MUTATION",
              message: `Struct '${lhs.name}' field '${k}' is protected by a struct invariant and cannot satisfy mutable row constraint '{ mut ${k}: ... }'`,
              span,
            });
            return false;
          }
          if (!this.constrain(rPol.write, lField, span, cache)) return false;
        }
      }
      if (!rhs.open && lhs.fields.size !== rhs.fields.size) {
        this.report(span, `Struct '${lhs.name}' has extra fields not permitted by closed record '${this.pretty(rhs)}'`);
        return false;
      }
      return true;
    }

    // Structural Record -> Structural Record (§2.4, §2.5)
    if (lhs.kind === "record" && rhs.kind === "record") {
      for (const [k, rPol] of rhs.fields.entries()) {
        const lPol = lhs.fields.get(k);
        if (!lPol) {
          this.report(span, `Record '${this.pretty(lhs)}' is missing required field '${k}'`);
          return false;
        }
        if (rPol.read) {
          if (!lPol.read) {
            this.report(span, `Field '${k}' is not readable`);
            return false;
          }
          if (!this.constrain(lPol.read, rPol.read, span, cache)) return false;
        }
        if (rPol.write) {
          if (!lPol.write) {
            this.report(span, `Field '${k}' is readonly and cannot be mutated`);
            return false;
          }
          if (!this.constrain(rPol.write, lPol.write, span, cache)) return false;
        }
      }
      if (!rhs.open) {
        for (const k of lhs.fields.keys()) {
          if (!rhs.fields.has(k)) {
            this.report(span, `Record has unexpected extra field '${k}'`);
            return false;
          }
        }
      }
      return true;
    }

    // Functions: contravariant params, covariant return, covariant effects (§2.2)
    if (lhs.kind === "fn" && rhs.kind === "fn") {
      if (lhs.params.length !== rhs.params.length) {
        this.report(span, `Function arity mismatch: expected ${rhs.params.length} param(s), got ${lhs.params.length}`);
        return false;
      }
      for (let i = 0; i < lhs.params.length; i++) {
        if (!this.constrain(rhs.params[i], lhs.params[i], span, cache)) return false;
      }
      if (!this.constrain(lhs.ret, rhs.ret, span, cache)) return false;
      // Effect covariance: if rhs has no effect vars, lhs fixed effects must be subset of rhs fixed effects
      if (rhs.effects.vars.size === 0) {
        for (const eff of lhs.effects.fixed) {
          if (!rhs.effects.fixed.has(eff)) {
            this.report(span, `Function performs effect '${eff}' not allowed by target function type`);
            return false;
          }
        }
      }
      return true;
    }

    this.report(span, `Type '${this.pretty(lhs)}' is not a subtype of '${this.pretty(rhs)}'`);
    return false;
  }

  private tryConstrainSpeculative(lhs: Ty, rhs: Ty): boolean {
    // Non-mutating check for concrete union/intersection branch selection
    if (lhs === rhs || lhs.kind === "bot" || rhs.kind === "top") return true;
    if (lhs.kind === "var" || rhs.kind === "var") return true;
    if (lhs.kind === "prim" && rhs.kind === "prim") return lhs.name === rhs.name;
    if (rhs.kind === "iface") return this.satisfiesInterface(lhs, rhs.name);
    if (lhs.kind === "struct" && rhs.kind === "struct") return lhs.name === rhs.name;
    if (lhs.kind === "enum" && rhs.kind === "enum") {
      return (
        lhs.name === rhs.name &&
        lhs.typeArgs.length === rhs.typeArgs.length &&
        lhs.typeArgs.every((a, i) => this.tryConstrainSpeculative(a, rhs.typeArgs[i]))
      );
    }
    if (lhs.kind === "array" && rhs.kind === "array") {
      return this.tryConstrainSpeculative(lhs.elem, rhs.elem) && this.tryConstrainSpeculative(rhs.elem, lhs.elem);
    }
    if (lhs.kind === "readonly_array" && rhs.kind === "readonly_array") {
      return this.tryConstrainSpeculative(lhs.elem, rhs.elem);
    }
    if (lhs.kind === "tuple" && rhs.kind === "tuple") {
      return lhs.elems.length === rhs.elems.length && lhs.elems.every((e, i) => this.tryConstrainSpeculative(e, rhs.elems[i]));
    }
    if (lhs.kind === "fn" && rhs.kind === "fn") {
      return lhs.params.length === rhs.params.length;
    }
    if ((lhs.kind === "struct" || lhs.kind === "record") && rhs.kind === "record") {
      for (const k of rhs.fields.keys()) {
        if (!lhs.fields.has(k)) return false;
      }
      return true;
    }
    return false;
  }

  private satisfiesInterface(ty: Ty, iface: IfaceName): boolean {
    if (ty.kind === "iface") {
      if (ty.name === iface) return true;
      if (iface === "Primitive" && ty.name === "Numeric") return true;
      if (iface === "Composite" && (ty.name === "Record" || ty.name === "Tuple" || ty.name === "Enum")) return true;
      return false;
    }
    switch (iface) {
      case "Primitive":
        return ty.kind === "prim";
      case "Numeric":
        return ty.kind === "prim" && (ty.name === "number" || ty.name === "bigint");
      case "Callable":
        return ty.kind === "fn";
      case "Composite":
        return ty.kind === "array" || ty.kind === "readonly_array" || ty.kind === "struct" || ty.kind === "record" || ty.kind === "tuple" || ty.kind === "enum";
      case "Record":
        return ty.kind === "struct" || ty.kind === "record";
      case "Tuple":
        return ty.kind === "tuple";
      case "Enum":
        return ty.kind === "enum";
    }
  }

  private pairKey(a: Ty, b: Ty): string | undefined {
    if (a.kind === "var" && b.kind === "var") return `v${a.id}<:v${b.id}`;
    if (a.kind === "var") return `v${a.id}<:${formatTy(b)}`;
    if (b.kind === "var") return `${formatTy(a)}<:v${b.id}`;
    if (a.kind === "struct" && b.kind === "struct") return `s${a.name}<:s${b.name}`;
    if (a.kind === "enum" && b.kind === "enum") return `e${a.name}<:e${b.name}`;
    return undefined;
  }

  /**
   * Resolve a type in positive (output) polarity by coalescing lower bounds of type vars.
   */
  resolvePositive(ty: Ty, seen = new Set<number>()): Ty {
    switch (ty.kind) {
      case "var": {
        if (seen.has(ty.id)) return TY_BOT;
        const nextSeen = new Set(seen);
        nextSeen.add(ty.id);
        const concreteLower = ty.lower
          .map((l) => this.resolvePositive(l, nextSeen))
          .filter((t) => t.kind !== "var" && t.kind !== "bot");
        if (concreteLower.length > 0) return makeUnionTy(concreteLower);
        const concreteUpper = ty.upper
          .map((u) => this.resolveNegative(u, nextSeen))
          .filter((t) => t.kind !== "var" && t.kind !== "top");
        if (concreteUpper.length > 0) return makeInterTy(concreteUpper);
        return ty;
      }
      case "array":
        return makeArrayTy(this.resolvePositive(ty.elem, seen));
      case "readonly_array":
        return makeReadonlyArrayTy(this.resolvePositive(ty.elem, seen));
      case "js_ref":
        return { kind: "js_ref", inner: this.resolvePositive(ty.inner, seen) };
      case "tuple":
        return makeTupleTy(ty.elems.map((e) => this.resolvePositive(e, seen)));
      case "enum":
        return { kind: "enum", name: ty.name, typeArgs: ty.typeArgs.map((a) => this.resolvePositive(a, seen)) };
      case "struct": {
        const fields = new Map<string, Ty>();
        for (const [k, v] of ty.fields.entries()) fields.set(k, this.resolvePositive(v, seen));
        return {
          kind: "struct",
          name: ty.name,
          typeArgs: ty.typeArgs.map((a) => this.resolvePositive(a, seen)),
          fields,
          isReadonly: ty.isReadonly,
          invariantFields: ty.invariantFields,
        };
      }
      case "record": {
        const fields = new Map<string, FieldPolarity>();
        for (const [k, fp] of ty.fields.entries()) {
          fields.set(k, {
            read: fp.read ? this.resolvePositive(fp.read, seen) : undefined,
            write: fp.write ? this.resolveNegative(fp.write, seen) : undefined,
          });
        }
        return { kind: "record", fields, open: ty.open };
      }
      case "fn":
        return {
          kind: "fn",
          params: ty.params.map((p) => this.resolveNegative(p, seen)),
          effects: ty.effects,
          ret: this.resolvePositive(ty.ret, seen),
        };
      case "union":
        return makeUnionTy(ty.members.map((m) => this.resolvePositive(m, seen)));
      case "inter":
        return makeInterTy(ty.members.map((m) => this.resolvePositive(m, seen)));
      default:
        return ty;
    }
  }

  resolveNegative(ty: Ty, seen = new Set<number>()): Ty {
    switch (ty.kind) {
      case "var": {
        if (seen.has(ty.id)) return TY_TOP;
        const nextSeen = new Set(seen);
        nextSeen.add(ty.id);
        const concreteUpper = ty.upper
          .map((u) => this.resolveNegative(u, nextSeen))
          .filter((t) => t.kind !== "var" && t.kind !== "top");
        if (concreteUpper.length > 0) return makeInterTy(concreteUpper);
        const concreteLower = ty.lower
          .map((l) => this.resolvePositive(l, nextSeen))
          .filter((t) => t.kind !== "var" && t.kind !== "bot");
        if (concreteLower.length > 0) return makeUnionTy(concreteLower);
        return ty;
      }
      case "array":
        return makeArrayTy(this.resolvePositive(ty.elem, seen));
      case "readonly_array":
        return makeReadonlyArrayTy(this.resolveNegative(ty.elem, seen));
      case "tuple":
        return makeTupleTy(ty.elems.map((e) => this.resolveNegative(e, seen)));
      case "enum":
        return { kind: "enum", name: ty.name, typeArgs: ty.typeArgs.map((a) => this.resolveNegative(a, seen)) };
      case "fn":
        return {
          kind: "fn",
          params: ty.params.map((p) => this.resolvePositive(p, seen)),
          effects: ty.effects,
          ret: this.resolveNegative(ty.ret, seen),
        };
      case "union":
        return makeUnionTy(ty.members.map((m) => this.resolveNegative(m, seen)));
      case "inter":
        return makeInterTy(ty.members.map((m) => this.resolveNegative(m, seen)));
      default:
        return ty;
    }
  }

  pretty(ty: Ty): string {
    return formatTy(this.resolvePositive(ty));
  }

  private report(span: Span | undefined, message: string): void {
    this.diagnostics.push({ code: "E_TYPE", message, span });
  }
}

export function formatTy(ty: Ty, seen = new Set<number>()): string {
  switch (ty.kind) {
    case "top":
      return "Object";
    case "bot":
      return "Never";
    case "prim":
      return ty.name;
    case "iface":
      return ty.name;
    case "js_value":
      return "JsValue";
    case "js_ref":
      return `JsRef[${formatTy(ty.inner, seen)}]`;
    case "array":
      return `Array[${formatTy(ty.elem, seen)}]`;
    case "readonly_array":
      return `ReadonlyArray[${formatTy(ty.elem, seen)}]`;
    case "tuple":
      return `(${ty.elems.map((e) => formatTy(e, seen)).join(", ")})`;
    case "struct":
      return ty.typeArgs.length > 0 ? `${ty.name}[${ty.typeArgs.map((a) => formatTy(a, seen)).join(", ")}]` : ty.name;
    case "enum":
      return ty.typeArgs.length > 0 ? `${ty.name}[${ty.typeArgs.map((a) => formatTy(a, seen)).join(", ")}]` : ty.name;
    case "record": {
      const parts: string[] = [];
      for (const [k, fp] of ty.fields.entries()) {
        if (fp.read && fp.write) parts.push(`${k}: ${formatTy(fp.read, seen)}`);
        else if (fp.read) parts.push(`readonly ${k}: ${formatTy(fp.read, seen)}`);
        else if (fp.write) parts.push(`mut ${k}: ${formatTy(fp.write, seen)}`);
      }
      if (ty.open) parts.push("..");
      return `{ ${parts.join(", ")} }`;
    }
    case "fn": {
      const effs = Array.from(ty.effects.fixed).sort();
      const arrow = effs.length > 0 ? ` -[${effs.join(", ")}]-> ` : " -> ";
      return `(${ty.params.map((p) => formatTy(p, seen)).join(", ")})${arrow}${formatTy(ty.ret, seen)}`;
    }
    case "union":
      return ty.members.map((m) => formatTy(m, seen)).join(" | ");
    case "inter":
      return ty.members.map((m) => formatTy(m, seen)).join(" & ");
    case "param":
      return ty.name;
    case "var":
      if (seen.has(ty.id)) return `α${ty.id}`;
      seen.add(ty.id);
      return `α${ty.id}`;
  }
}
