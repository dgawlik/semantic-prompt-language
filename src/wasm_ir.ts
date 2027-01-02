// SPL v6 Typed WasmGC IR Planner
// Performs static preparation over a CheckedProgram before WasmGC binary emission:
//   - String / field-name / enum-tag interning tables
//   - TypeDescriptor registry (`desc_id` matching `src/wasm_runtime.ts`)
//   - Hybrid unboxed scalar (`f64`/`i32`) vs boxed `anyref` representation analysis
//   - Nominal struct concrete field layouts
//   - Closure capture analysis (identifying mutable captured bindings -> `$Cell`)
//   - Async expression & callback classification for CPS lowering

import {
  BlockExpr,
  Expr,
  FnDecl,
  Pattern,
  Stmt,
  TypeAst,
} from "./ast.js";
import { CheckedFnInfo, CheckedProgram, collectReifiedGenericFns } from "./checker.js";
import { Ty } from "./types.js";
import {
  DESC_ID_BIGINT,
  DESC_ID_BOOLEAN,
  DESC_ID_CALLABLE,
  DESC_ID_JSVALUE,
  DESC_ID_MAP,
  DESC_ID_NEVER,
  DESC_ID_NULL,
  DESC_ID_NUMBER,
  DESC_ID_OBJECT,
  DESC_ID_OPTION,
  DESC_ID_ORDERING,
  DESC_ID_RANGE,
  DESC_ID_RESULT,
  DESC_ID_SET,
  DESC_ID_STRING,
  DESC_ID_SYMBOL,
  WasmDescSpec,
  WasmScalarKind,
} from "./wasm_runtime.js";

export interface StructFieldLayout {
  name: string;
  fieldId: number;
  slotIdx: number; // 1-based (slot 0 is `$desc_id: i32`)
  scalarKind: WasmScalarKind;
  descId: number;
}

export interface StructLayout {
  name: string;
  descId: number;
  fields: StructFieldLayout[];
  typeIdx: number; // populated during rec group creation
}

export interface FnWasmPlan {
  name: string;
  rawName: string;
  isPub: boolean;
  isAsync: boolean;
  isPure: boolean;
  isEffectPolymorphic: boolean;
  paramNames: string[];
  paramKinds: WasmScalarKind[];
  paramDescs: number[];
  reifiedTypeParams: string[];
  retKind: WasmScalarKind;
  retDesc: number;
  capturedMutableVars: Set<string>;
  decl?: FnDecl;
}

export class WasmProgramPlan {
  readonly strings: string[] = [];
  private readonly stringIndex = new Map<string, number>();

  readonly fieldNames: string[] = [];
  private readonly fieldIndex = new Map<string, number>();

  readonly enumTags: string[] = [];
  private readonly tagIndex = new Map<string, number>();

  readonly descriptors: WasmDescSpec[] = [];
  private readonly descByKey = new Map<string, number>();

  readonly structLayouts = new Map<string, StructLayout>();
  readonly structLayoutList: StructLayout[] = [];
  readonly enumDescIds = new Map<string, number>();
  readonly fnPlans = new Map<string, FnWasmPlan>();
  readonly reifiedGenericFns: Map<string, string[]>;
  readonly externSpecs: Array<{ name: string; jsName: string; isAsync: boolean; retDescId: number }> = [];
  readonly externIndexByName = new Map<string, number>();

  constructor(public readonly checked: CheckedProgram) {
    this.reifiedGenericFns = collectReifiedGenericFns(checked);
    // Seed built-in enum tags at deterministic indices
    this.internTag("Some"); // 0
    this.internTag("None"); // 1
    this.internTag("Ok"); // 2
    this.internTag("Err"); // 3
    this.internTag("Less"); // 4
    this.internTag("Equal"); // 5
    this.internTag("Greater"); // 6

    // Seed common reflection/error/range field names
    for (const f of ["code", "message", "path", "name", "module", "kind", "fields", "variants", "tag", "payload_kind", "values", "start", "end", "step"]) {
      this.internField(f);
    }

    // Seed fixed built-in descriptors (0..15)
    this.descriptors.push(
      { id: DESC_ID_OBJECT, kind: "object", name: "Object" },
      { id: DESC_ID_NEVER, kind: "never", name: "Never" },
      { id: DESC_ID_NUMBER, kind: "primitive", name: "number" },
      { id: DESC_ID_STRING, kind: "primitive", name: "string" },
      { id: DESC_ID_BOOLEAN, kind: "primitive", name: "boolean" },
      { id: DESC_ID_BIGINT, kind: "primitive", name: "bigint" },
      { id: DESC_ID_SYMBOL, kind: "primitive", name: "symbol" },
      { id: DESC_ID_NULL, kind: "primitive", name: "Null" },
      { id: DESC_ID_JSVALUE, kind: "jsvalue", name: "JsValue" },
      { id: DESC_ID_CALLABLE, kind: "function", name: "Function" },
      { id: DESC_ID_MAP, kind: "map", name: "Map" },
      { id: DESC_ID_SET, kind: "set", name: "Set" },
      {
        id: DESC_ID_OPTION,
        kind: "enum",
        name: "Option",
        module: "std",
        variants: [
          { name: "Some", tagId: this.internTag("Some"), payloadKind: "tuple" },
          { name: "None", tagId: this.internTag("None"), payloadKind: "unit" },
        ],
      },
      {
        id: DESC_ID_RESULT,
        kind: "enum",
        name: "Result",
        module: "std",
        variants: [
          { name: "Ok", tagId: this.internTag("Ok"), payloadKind: "tuple" },
          { name: "Err", tagId: this.internTag("Err"), payloadKind: "tuple" },
        ],
      },
      {
        id: DESC_ID_ORDERING,
        kind: "enum",
        name: "Ordering",
        module: "std",
        variants: [
          { name: "Less", tagId: this.internTag("Less"), payloadKind: "unit" },
          { name: "Equal", tagId: this.internTag("Equal"), payloadKind: "unit" },
          { name: "Greater", tagId: this.internTag("Greater"), payloadKind: "unit" },
        ],
      },
      {
        id: DESC_ID_RANGE,
        kind: "struct",
        name: "Range",
        module: "std::core",
        fields: [
          { name: "start", fieldId: this.internField("start"), descId: DESC_ID_NUMBER, mutable: false },
          { name: "end", fieldId: this.internField("end"), descId: DESC_ID_NUMBER, mutable: false },
          { name: "step", fieldId: this.internField("step"), descId: DESC_ID_NUMBER, mutable: false },
        ],
      }
    );

    this.enumDescIds.set("Option", DESC_ID_OPTION);
    this.enumDescIds.set("Result", DESC_ID_RESULT);
    this.enumDescIds.set("Ordering", DESC_ID_ORDERING);

    // Reserve descriptor IDs for all user structs and enums first (supports recursion)
    for (const [name, s] of checked.structs) {
      const id = this.descriptors.length;
      this.descriptors.push({
        id,
        kind: "struct",
        name,
        module: checked.moduleName,
        fields: [],
        isReadonly: s.isReadonly || undefined,
        invariantFnName: s.invariants && s.invariants.length > 0 ? `__inv_${name}` : undefined,
      });
      const layout: StructLayout = { name, descId: id, fields: [], typeIdx: -1 };
      this.structLayouts.set(name, layout);
      this.structLayoutList.push(layout);
      for (const f of s.fields) this.internField(f.name);
    }

    for (const [name, e] of checked.enums) {
      if (this.enumDescIds.has(name)) continue;
      const id = this.descriptors.length;
      const variants = e.variants.map((v) => {
        const tagId = this.internTag(v.name);
        if (v.payload.kind === "struct") {
          for (const f of v.payload.fields) this.internField(f.name);
          return {
            name: v.name,
            tagId,
            payloadKind: "struct" as const,
            fieldNames: v.payload.fields.map((f) => f.name),
          };
        }
        return {
          name: v.name,
          tagId,
          payloadKind: v.payload.kind as "unit" | "tuple",
        };
      });
      this.descriptors.push({
        id,
        kind: "enum",
        name,
        module: checked.moduleName,
        variants,
      });
      this.enumDescIds.set(name, id);
    }

    // Finalize struct field layouts now that all struct/enum descriptor IDs exist
    for (const [name, s] of checked.structs) {
      const layout = this.structLayouts.get(name)!;
      const spec = this.descriptors[layout.descId];
      spec.fields = [];
      const invFields = checked.structInvariantFields.get(name);
      const tpSet = new Set(s.typeParams.map((tp) => tp.name));
      s.fields.forEach((f, idx) => {
        const fieldId = this.internField(f.name);
        const descId = this.descIdForTypeAst(f.type, tpSet);
        const scalarKind = this.scalarKindForTypeAst(f.type, tpSet);
        layout.fields.push({
          name: f.name,
          fieldId,
          slotIdx: idx + 1,
          scalarKind,
          descId,
        });
        spec.fields!.push({ name: f.name, fieldId, descId, mutable: !s.isReadonly && !invFields?.has(f.name) });
      });
    }

    // Finalize enum variant payload type descriptors now that all struct/enum descriptor IDs exist
    for (const [name, e] of checked.enums) {
      const id = this.enumDescIds.get(name);
      if (id === undefined) continue;
      const spec = this.descriptors[id];
      const tpSet = new Set(e.typeParams.map((tp) => tp.name));
      spec.variants = e.variants.map((v) => {
        const tagId = this.internTag(v.name);
        if (v.payload.kind === "struct") {
          const fields = v.payload.fields.map((f) => ({
            name: f.name,
            fieldId: this.internField(f.name),
            descId: this.descIdForTypeAst(f.type, tpSet),
            mutable: false,
          }));
          return {
            name: v.name,
            tagId,
            payloadKind: "struct" as const,
            fieldNames: fields.map((f) => f.name),
            fields,
          };
        }
        if (v.payload.kind === "tuple") {
          return {
            name: v.name,
            tagId,
            payloadKind: "tuple" as const,
            tupleTypeDescIds: v.payload.types.map((t) => this.descIdForTypeAst(t, tpSet)),
          };
        }
        return {
          name: v.name,
          tagId,
          payloadKind: "unit" as const,
        };
      });
    }

    // Register extern functions
    for (const [name, ext] of checked.externs) {
      const idx = this.externSpecs.length;
      const retDescId = this.descIdForTypeAst(ext.retType, new Set());
      this.externSpecs.push({
        name,
        jsName: ext.jsName,
        isAsync: ext.isAsync,
        retDescId,
      });
      this.externIndexByName.set(name, idx);
    }

    // Plan function signatures
    for (const [name, fnInfo] of checked.functions) {
      if (!fnInfo.decl) continue;
      this.fnPlans.set(name, this.planFn(fnInfo));
    }
  }

  internString(s: string): number {
    const existing = this.stringIndex.get(s);
    if (existing !== undefined) return existing;
    const id = this.strings.length;
    this.strings.push(s);
    this.stringIndex.set(s, id);
    return id;
  }

  internField(name: string): number {
    const existing = this.fieldIndex.get(name);
    if (existing !== undefined) return existing;
    const id = this.fieldNames.length;
    this.fieldNames.push(name);
    this.fieldIndex.set(name, id);
    return id;
  }

  internTag(tag: string): number {
    const existing = this.tagIndex.get(tag);
    if (existing !== undefined) return existing;
    const id = this.enumTags.length;
    this.enumTags.push(tag);
    this.tagIndex.set(tag, id);
    return id;
  }

  resolveTy(ty: Ty | undefined): Ty | undefined {
    if (!ty) return undefined;
    try {
      return this.checked.solver.resolvePositive(ty);
    } catch {
      return ty;
    }
  }

  scalarKindForTy(ty: Ty | undefined, isGenericParam = false): WasmScalarKind {
    if (isGenericParam || !ty) return "any";
    const resolved = this.resolveTy(ty);
    if (!resolved) return "any";
    if (resolved.kind === "prim") {
      if (resolved.name === "number") return "f64";
      if (resolved.name === "boolean") return "i32";
    }
    return "any";
  }

  scalarKindForTypeAst(t: TypeAst, typeParams: Set<string>): WasmScalarKind {
    if (t.kind === "t_prim") {
      if (t.name === "number") return "f64";
      if (t.name === "boolean") return "i32";
    }
    if (t.kind === "t_named" && !typeParams.has(t.name)) {
      if (t.name === "number") return "f64";
      if (t.name === "boolean") return "i32";
    }
    return "any";
  }

  descIdForTy(ty: Ty | undefined, typeParams = new Set<string>()): number {
    const r = this.resolveTy(ty);
    if (!r) return DESC_ID_OBJECT;
    switch (r.kind) {
      case "top":
      case "var":
        return DESC_ID_OBJECT;
      case "bot":
        return DESC_ID_NEVER;
      case "prim":
        switch (r.name) {
          case "number":
            return DESC_ID_NUMBER;
          case "string":
            return DESC_ID_STRING;
          case "boolean":
            return DESC_ID_BOOLEAN;
          case "bigint":
            return DESC_ID_BIGINT;
          case "symbol":
            return DESC_ID_SYMBOL;
          case "Null":
            return DESC_ID_NULL;
        }
        return DESC_ID_OBJECT;
      case "js_value":
        return DESC_ID_JSVALUE;
      case "js_ref":
        return this.getOrCreateDesc("jsref", () => ({ kind: "jsref", name: "JsRef" }));
      case "iface":
        return this.getOrCreateDesc(`iface:${r.name}`, () => ({
          kind: "interface",
          name: r.name,
        }));
      case "array": {
        const elemId = this.descIdForTy(r.elem, typeParams);
        return this.getOrCreateDesc(`arr:${elemId}`, () => ({
          kind: "array",
          name: `Array[${this.descriptors[elemId]?.name ?? "Object"}]`,
          elemDescId: elemId,
        }));
      }
      case "readonly_array": {
        const elemId = this.descIdForTy(r.elem, typeParams);
        return this.getOrCreateDesc(`roarr:${elemId}`, () => ({
          kind: "readonly_array",
          name: `ReadonlyArray[${this.descriptors[elemId]?.name ?? "Object"}]`,
          elemDescId: elemId,
          isReadonly: true,
        }));
      }
      case "tuple": {
        const elemIds = r.elems.map((e) => this.descIdForTy(e, typeParams));
        return this.getOrCreateDesc(`tup:${elemIds.join(",")}`, () => ({
          kind: "tuple",
          name: `(${elemIds.map((id) => this.descriptors[id]?.name ?? "Object").join(", ")})`,
          elemDescIds: elemIds,
        }));
      }
      case "record": {
        const entries = Array.from(r.fields.entries()).map(([name, info]) => ({
          name,
          fieldId: this.internField(name),
          descId: this.descIdForTy(info.read ?? info.write, typeParams),
          mutable: info.write !== undefined,
        }));
        const key = `rec:${entries.map((e) => `${e.name}:${e.descId}:${e.mutable ? 1 : 0}`).join(",")}`;
        return this.getOrCreateDesc(key, () => ({
          kind: "record",
          name: `{ ${entries.map((e) => `${e.name}: ${this.descriptors[e.descId]?.name ?? "Object"}`).join(", ")} }`,
          fields: entries,
        }));
      }
      case "struct":
        if (r.name === "Map") {
          const kId = r.typeArgs[0] ? this.descIdForTy(r.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          const vId = r.typeArgs[1] ? this.descIdForTy(r.typeArgs[1], typeParams) : DESC_ID_OBJECT;
          if (kId === DESC_ID_OBJECT && vId === DESC_ID_OBJECT) return DESC_ID_MAP;
          return this.getOrCreateDesc(`map:${kId}:${vId}`, () => ({
            kind: "map",
            name: `Map[${this.descriptors[kId]?.name ?? "Object"}, ${this.descriptors[vId]?.name ?? "Object"}]`,
            typeArgDescIds: [kId, vId],
          }));
        }
        if (r.name === "Set") {
          const eId = r.typeArgs[0] ? this.descIdForTy(r.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          if (eId === DESC_ID_OBJECT) return DESC_ID_SET;
          return this.getOrCreateDesc(`set:${eId}`, () => ({
            kind: "set",
            name: `Set[${this.descriptors[eId]?.name ?? "Object"}]`,
            typeArgDescIds: [eId],
          }));
        }
        if (r.name === "Range") return DESC_ID_RANGE;
        return this.structLayouts.get(r.name)?.descId ?? DESC_ID_OBJECT;
      case "enum":
        if (r.name === "Option") {
          const innerId = r.typeArgs[0] ? this.descIdForTy(r.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          if (innerId === DESC_ID_OBJECT) return DESC_ID_OPTION;
          return this.getOrCreateDesc(`opt:${innerId}`, () => ({
            kind: "option",
            name: `Option[${this.descriptors[innerId]?.name ?? "Object"}]`,
            typeArgDescIds: [innerId],
          }));
        }
        if (r.name === "Result") {
          const okId = r.typeArgs[0] ? this.descIdForTy(r.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          const errId = r.typeArgs[1] ? this.descIdForTy(r.typeArgs[1], typeParams) : DESC_ID_OBJECT;
          if (okId === DESC_ID_OBJECT && errId === DESC_ID_OBJECT) return DESC_ID_RESULT;
          return this.getOrCreateDesc(`res:${okId}:${errId}`, () => ({
            kind: "result",
            name: `Result[${this.descriptors[okId]?.name ?? "Object"}, ${this.descriptors[errId]?.name ?? "Object"}]`,
            typeArgDescIds: [okId, errId],
          }));
        }
        return this.enumDescIds.get(r.name) ?? DESC_ID_OBJECT;
      case "fn":
        return DESC_ID_CALLABLE;
      case "union": {
        const mems = r.members.map((m) => this.descIdForTy(m, typeParams));
        return this.getOrCreateDesc(`union:${mems.join("|")}`, () => ({
          kind: "union",
          name: mems.map((id) => this.descriptors[id]?.name ?? "Object").join(" | "),
          memberDescIds: mems,
        }));
      }
      case "inter":
      case "param":
        return DESC_ID_OBJECT;
    }
  }

  descIdForTypeAst(t: TypeAst, typeParams: Set<string>): number {
    switch (t.kind) {
      case "t_prim":
        switch (t.name) {
          case "number":
            return DESC_ID_NUMBER;
          case "string":
            return DESC_ID_STRING;
          case "boolean":
            return DESC_ID_BOOLEAN;
          case "bigint":
            return DESC_ID_BIGINT;
          case "symbol":
            return DESC_ID_SYMBOL;
          case "Null":
            return DESC_ID_NULL;
          case "Object":
            return DESC_ID_OBJECT;
          case "Never":
            return DESC_ID_NEVER;
          case "JsValue":
            return DESC_ID_JSVALUE;
        }
        return DESC_ID_OBJECT;
      case "t_array": {
        const elemId = this.descIdForTypeAst(t.elem, typeParams);
        return this.getOrCreateDesc(`arr:${elemId}`, () => ({
          kind: "array",
          name: `Array[${this.descriptors[elemId]?.name ?? "Object"}]`,
          elemDescId: elemId,
        }));
      }
      case "t_readonly_array": {
        const elemId = this.descIdForTypeAst(t.elem, typeParams);
        return this.getOrCreateDesc(`roarr:${elemId}`, () => ({
          kind: "readonly_array",
          name: `ReadonlyArray[${this.descriptors[elemId]?.name ?? "Object"}]`,
          elemDescId: elemId,
          isReadonly: true,
        }));
      }
      case "t_tuple": {
        const elemIds = t.elems.map((e) => this.descIdForTypeAst(e, typeParams));
        return this.getOrCreateDesc(`tup:${elemIds.join(",")}`, () => ({
          kind: "tuple",
          name: `(${elemIds.map((id) => this.descriptors[id]?.name ?? "Object").join(", ")})`,
          elemDescIds: elemIds,
        }));
      }
      case "t_record": {
        const entries = t.fields.map((f) => ({
          name: f.name,
          fieldId: this.internField(f.name),
          descId: this.descIdForTypeAst(f.type, typeParams),
          mutable: f.mode !== "readonly",
        }));
        const key = `rec:${entries.map((e) => `${e.name}:${e.descId}:${e.mutable ? 1 : 0}`).join(",")}`;
        return this.getOrCreateDesc(key, () => ({
          kind: "record",
          name: `{ ${entries.map((e) => `${e.name}: ${this.descriptors[e.descId]?.name ?? "Object"}`).join(", ")} }`,
          fields: entries,
        }));
      }
      case "t_fn":
        return DESC_ID_CALLABLE;
      case "t_union": {
        const mems = t.members.map((m) => this.descIdForTypeAst(m, typeParams));
        return this.getOrCreateDesc(`union:${mems.join("|")}`, () => ({
          kind: "union",
          name: mems.map((id) => this.descriptors[id]?.name ?? "Object").join(" | "),
          memberDescIds: mems,
        }));
      }
      case "t_intersection":
        return DESC_ID_OBJECT;
      case "t_named": {
        if (typeParams.has(t.name)) return DESC_ID_OBJECT;
        if (t.name === "Map") {
          const kId = t.typeArgs[0] ? this.descIdForTypeAst(t.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          const vId = t.typeArgs[1] ? this.descIdForTypeAst(t.typeArgs[1], typeParams) : DESC_ID_OBJECT;
          if (kId === DESC_ID_OBJECT && vId === DESC_ID_OBJECT) return DESC_ID_MAP;
          return this.getOrCreateDesc(`map:${kId}:${vId}`, () => ({
            kind: "map",
            name: `Map[${this.descriptors[kId]?.name ?? "Object"}, ${this.descriptors[vId]?.name ?? "Object"}]`,
            typeArgDescIds: [kId, vId],
          }));
        }
        if (t.name === "Set") {
          const eId = t.typeArgs[0] ? this.descIdForTypeAst(t.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          if (eId === DESC_ID_OBJECT) return DESC_ID_SET;
          return this.getOrCreateDesc(`set:${eId}`, () => ({
            kind: "set",
            name: `Set[${this.descriptors[eId]?.name ?? "Object"}]`,
            typeArgDescIds: [eId],
          }));
        }
        if (t.name === "Range") return DESC_ID_RANGE;
        if (t.name === "JsRef") return this.getOrCreateDesc("jsref", () => ({ kind: "jsref", name: "JsRef" }));
        if (t.name === "Option") {
          const innerId = t.typeArgs[0] ? this.descIdForTypeAst(t.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          if (innerId === DESC_ID_OBJECT) return DESC_ID_OPTION;
          return this.getOrCreateDesc(`opt:${innerId}`, () => ({
            kind: "option",
            name: `Option[${this.descriptors[innerId]?.name ?? "Object"}]`,
            typeArgDescIds: [innerId],
          }));
        }
        if (t.name === "Result") {
          const okId = t.typeArgs[0] ? this.descIdForTypeAst(t.typeArgs[0], typeParams) : DESC_ID_OBJECT;
          const errId = t.typeArgs[1] ? this.descIdForTypeAst(t.typeArgs[1], typeParams) : DESC_ID_OBJECT;
          if (okId === DESC_ID_OBJECT && errId === DESC_ID_OBJECT) return DESC_ID_RESULT;
          return this.getOrCreateDesc(`res:${okId}:${errId}`, () => ({
            kind: "result",
            name: `Result[${this.descriptors[okId]?.name ?? "Object"}, ${this.descriptors[errId]?.name ?? "Object"}]`,
            typeArgDescIds: [okId, errId],
          }));
        }
        if (t.name === "Ordering") return DESC_ID_ORDERING;
        if (this.structLayouts.has(t.name)) return this.structLayouts.get(t.name)!.descId;
        if (this.enumDescIds.has(t.name)) return this.enumDescIds.get(t.name)!;
        if (["Primitive", "Numeric", "Callable", "Composite", "Record", "Tuple", "Enum"].includes(t.name)) {
          return this.getOrCreateDesc(`iface:${t.name}`, () => ({ kind: "interface", name: t.name }));
        }
        return DESC_ID_OBJECT;
      }
    }
  }

  private getOrCreateDesc(key: string, make: () => Omit<WasmDescSpec, "id">): number {
    const existing = this.descByKey.get(key);
    if (existing !== undefined) return existing;
    const id = this.descriptors.length;
    this.descriptors.push({ id, ...make() });
    this.descByKey.set(key, id);
    return id;
  }

  private planFn(fnInfo: CheckedFnInfo): FnWasmPlan {
    const decl = fnInfo.decl!;
    const tpSet = new Set(fnInfo.typeParams);
    const hasGenericParams = tpSet.size > 0;

    // A function is "wasm-pure" (no __fx parameter) when it has no effects, is not async,
    // is not effect-polymorphic, and has no higher-order/with_effects/effectful calls.
    const isPure =
      fnInfo.inferredEffects.size === 0 &&
      !fnInfo.isAsync &&
      !fnInfo.isEffectPolymorphic &&
      !blockUsesFx(decl.body, this.checked);

    const paramKinds = fnInfo.params.map((p, i) => {
      if (hasGenericParams) return "any";
      const astParam = decl.params[i];
      if (astParam?.type) return this.scalarKindForTypeAst(astParam.type, tpSet);
      return this.scalarKindForTy(p.type, false);
    });
    const paramDescs = fnInfo.params.map((p, i) => {
      const astParam = decl.params[i];
      if (astParam?.type) return this.descIdForTypeAst(astParam.type, tpSet);
      return this.descIdForTy(p.type, tpSet);
    });

    const retKind: WasmScalarKind = fnInfo.isAsync
      ? "any"
      : hasGenericParams
        ? "any"
        : decl.retType
          ? this.scalarKindForTypeAst(decl.retType, tpSet)
          : this.scalarKindForTy(fnInfo.retType, false);
    const retDesc = decl.retType ? this.descIdForTypeAst(decl.retType, tpSet) : this.descIdForTy(fnInfo.retType, tpSet);

    const capturedMutableVars = analyzeCapturedMutableVars(
      decl.params.map((p) => p.name),
      decl.body
    );

    return {
      name: fnInfo.name,
      rawName: fnInfo.name,
      isPub: fnInfo.isPub,
      isAsync: fnInfo.isAsync,
      isPure,
      isEffectPolymorphic: fnInfo.isEffectPolymorphic,
      paramNames: fnInfo.params.map((p) => p.name),
      paramKinds,
      paramDescs,
      reifiedTypeParams: this.reifiedGenericFns.get(fnInfo.name) ?? [],
      retKind,
      retDesc,
      capturedMutableVars,
      decl,
    };
  }

  callbackIsAsync(expr: Expr): boolean {
    if (expr.kind === "lambda") return this.isAsyncExpr(expr.body);
    if (expr.kind === "ident") {
      const fn = this.checked.functions.get(expr.name);
      return Boolean(fn?.isAsync);
    }
    return false;
  }

  isAsyncStmt(stmt: Stmt): boolean {
    switch (stmt.kind) {
      case "let_stmt":
        return this.isAsyncExpr(stmt.init);
      case "assign_stmt": {
        const tgtAsync =
          stmt.target.kind === "lv_ident"
            ? false
            : stmt.target.kind === "lv_field"
              ? this.isAsyncExpr(stmt.target.object)
              : this.isAsyncExpr(stmt.target.object) || this.isAsyncExpr(stmt.target.index);
        return this.isAsyncExpr(stmt.value) || tgtAsync;
      }
      case "expr_stmt":
        return this.isAsyncExpr(stmt.expr);
    }
  }

  isAsyncExpr(expr: Expr): boolean {
    switch (expr.kind) {
      case "method_call": {
        const info = this.checked.exprInfo.get(expr);
        if (info?.methodCall?.kind === "effect" && info.methodCall.isAsyncEffect) return true;
        if (info?.methodCall?.kind === "ufcs") {
          const fn = this.checked.functions.get(info.methodCall.targetName);
          if (fn?.isAsync) return true;
        }
        if (this.isAsyncExpr(expr.object)) return true;
        if (expr.args.some((a) => this.isAsyncExpr(a))) return true;
        if (
          info?.methodCall?.targetName === "arr.map" ||
          info?.methodCall?.targetName === "arr.filter" ||
          info?.methodCall?.targetName === "iter.map" ||
          info?.methodCall?.targetName === "iter.filter"
        ) {
          if (expr.args[0] && this.callbackIsAsync(expr.args[0])) return true;
        }
        if (info?.methodCall?.targetName === "iter.reduce") {
          if (expr.args[1] && this.callbackIsAsync(expr.args[1])) return true;
        }
        return false;
      }
      case "call": {
        if (expr.callee.kind === "ident") {
          const fn = this.checked.functions.get(expr.callee.name);
          if (fn?.isAsync) return true;
          if (fn?.isEffectPolymorphic && expr.args.some((a) => this.callbackIsAsync(a))) return true;
          if (
            (expr.callee.name === "map" || expr.callee.name === "filter") &&
            expr.args[1] &&
            this.callbackIsAsync(expr.args[1])
          ) {
            return true;
          }
          if (expr.callee.name === "reduce" && expr.args[2] && this.callbackIsAsync(expr.args[2])) {
            return true;
          }
          const ext = this.checked.externs.get(expr.callee.name);
          if (ext?.isAsync) return true;
        }
        return this.isAsyncExpr(expr.callee) || expr.args.some((a) => this.isAsyncExpr(a));
      }
      case "block":
        return expr.stmts.some((s) => this.isAsyncStmt(s)) || Boolean(expr.tail && this.isAsyncExpr(expr.tail));
      case "if_expr":
        return (
          this.isAsyncExpr(expr.cond) ||
          this.isAsyncExpr(expr.thenBranch) ||
          Boolean(expr.elseBranch && this.isAsyncExpr(expr.elseBranch))
        );
      case "match_expr":
        return (
          this.isAsyncExpr(expr.scrutinee) ||
          expr.arms.some((a) => this.isAsyncExpr(a.body) || Boolean(a.guard && this.isAsyncExpr(a.guard)))
        );
      case "loop_expr":
        return this.isAsyncExpr(expr.body);
      case "while_expr":
        return this.isAsyncExpr(expr.cond) || this.isAsyncExpr(expr.body);
      case "for_expr":
        return this.isAsyncExpr(expr.iter) || this.isAsyncExpr(expr.body);
      case "with_effects":
        return this.isAsyncExpr(expr.body);
      case "binary":
        return this.isAsyncExpr(expr.left) || this.isAsyncExpr(expr.right);
      case "unary":
        return this.isAsyncExpr(expr.operand);
      case "pipe":
        return this.isAsyncExpr(expr.left) || this.isAsyncExpr(expr.right);
      case "try_prop":
        return this.isAsyncExpr(expr.expr);
      case "return_expr":
        return Boolean(expr.value && this.isAsyncExpr(expr.value));
      case "array_lit":
      case "tuple_lit":
        return expr.elems.some((e) => this.isAsyncExpr(e));
      case "record_lit":
        return expr.fields.some((f) => this.isAsyncExpr(f.value));
      case "struct_lit":
        return Boolean(expr.base && this.isAsyncExpr(expr.base)) || expr.fields.some((f) => this.isAsyncExpr(f.value));
      case "quantifier":
        return this.isAsyncExpr(expr.domain) || this.isAsyncExpr(expr.body);
      case "template_str":
        return expr.parts.some((p) => p.kind === "expr" && this.isAsyncExpr(p.expr));
      case "field":
        return this.isAsyncExpr(expr.object);
      case "is_expr":
        return this.isAsyncExpr(expr.expr);
      case "index":
        return this.isAsyncExpr(expr.object) || this.isAsyncExpr(expr.index);
      default:
        return false;
    }
  }
}

/** Check whether a block/expr may ever need `__fx` (effects, with_effects, closures, non-pure calls). */
function blockUsesFx(block: BlockExpr, checked: CheckedProgram): boolean {
  let uses = false;
  const visitStmt = (s: Stmt): void => {
    if (uses) return;
    if (s.kind === "let_stmt") visitExpr(s.init);
    else if (s.kind === "assign_stmt") {
      if (s.target.kind === "lv_field") visitExpr(s.target.object);
      else if (s.target.kind === "lv_index") {
        visitExpr(s.target.object);
        visitExpr(s.target.index);
      }
      visitExpr(s.value);
    } else visitExpr(s.expr);
  };
  const visitExpr = (e: Expr): void => {
    if (uses) return;
    switch (e.kind) {
      case "with_effects":
      case "lambda":
        uses = true;
        return;
      case "method_call": {
        const mc = checked.exprInfo.get(e)?.methodCall;
        if (mc?.kind === "effect" || mc?.kind === "trait" || mc?.kind === "inherent") {
          uses = true;
          return;
        }
        if (mc?.kind === "ufcs") {
          const fn = checked.functions.get(mc.targetName);
          if (!fn || fn.inferredEffects.size > 0 || fn.isAsync || fn.isEffectPolymorphic) {
            uses = true;
            return;
          }
        }
        if (
          mc?.targetName === "arr.map" ||
          mc?.targetName === "arr.filter" ||
          mc?.targetName === "iter.iter" ||
          mc?.targetName === "iter.to_array" ||
          mc?.targetName === "iter.map" ||
          mc?.targetName === "iter.filter" ||
          mc?.targetName === "iter.reduce"
        ) {
          uses = true;
          return;
        }
        visitExpr(e.object);
        e.args.forEach(visitExpr);
        return;
      }
      case "call": {
        if (e.callee.kind === "ident") {
          if (checked.externs.has(e.callee.name)) {
            uses = true;
            return;
          }
          const fn = checked.functions.get(e.callee.name);
          if (fn) {
            if (fn.inferredEffects.size > 0 || fn.isAsync || fn.isEffectPolymorphic) {
              uses = true;
              return;
            }
          } else if (
            ![
              "Some",
              "None",
              "Ok",
              "Err",
              "assert",
              "assert_eq",
              "meta",
              "from_js",
              "to_js",
              "JsRef",
              "Map",
              "Set",
              "range",
              "json_parse",
              "json_stringify",
            ].includes(e.callee.name)
          ) {
            // Indirect closure call or unknown function
            uses = true;
            return;
          }
        } else if (e.callee.kind === "path_expr") {
          if (e.callee.segments.length === 2 && checked.traits.has(e.callee.segments[0])) {
            uses = true;
            return;
          }
        } else {
          // Indirect closure call `(obj.cb)(...)`
          uses = true;
          return;
        }
        e.args.forEach(visitExpr);
        return;
      }
      case "block":
        e.stmts.forEach(visitStmt);
        if (e.tail) visitExpr(e.tail);
        return;
      case "if_expr":
        visitExpr(e.cond);
        visitExpr(e.thenBranch);
        if (e.elseBranch) visitExpr(e.elseBranch);
        return;
      case "match_expr":
        visitExpr(e.scrutinee);
        for (const a of e.arms) {
          if (a.guard) visitExpr(a.guard);
          visitExpr(a.body);
        }
        return;
      case "loop_expr":
        visitExpr(e.body);
        return;
      case "while_expr":
        visitExpr(e.cond);
        visitExpr(e.body);
        return;
      case "for_expr":
        uses = true;
        return;
      case "binary":
        visitExpr(e.left);
        visitExpr(e.right);
        return;
      case "unary":
        visitExpr(e.operand);
        return;
      case "pipe":
        visitExpr(e.left);
        visitExpr(e.right);
        return;
      case "try_prop":
        visitExpr(e.expr);
        return;
      case "return_expr":
        if (e.value) visitExpr(e.value);
        return;
      case "array_lit":
      case "tuple_lit":
        e.elems.forEach(visitExpr);
        return;
      case "record_lit":
        e.fields.forEach((f) => visitExpr(f.value));
        return;
      case "struct_lit":
        if (e.base) visitExpr(e.base);
        e.fields.forEach((f) => visitExpr(f.value));
        return;
      case "quantifier":
        uses = true; // uses toIter(__fx)
        return;
      case "field":
        visitExpr(e.object);
        return;
      case "is_expr":
        visitExpr(e.expr);
        return;
      case "index":
        visitExpr(e.object);
        visitExpr(e.index);
        return;
      case "template_str":
        for (const p of e.parts) if (p.kind === "expr") visitExpr(p.expr);
        return;
      default:
        return;
    }
  };
  block.stmts.forEach(visitStmt);
  if (block.tail) visitExpr(block.tail);
  return uses;
}

/**
 * Find all local variable names in a function body that are BOTH:
 *   1. Referenced (read or written) inside a nested lambda, AND
 *   2. Assigned (`x = ...`) anywhere in the function (inside or outside a lambda).
 * Such variables are boxed in a mutable WasmGC `$Cell` so closure captures share state (SPEC §2.5.6).
 */
export function analyzeCapturedMutableVars(paramNames: string[], body: BlockExpr): Set<string> {
  const captured = new Set<string>();
  const mutated = new Set<string>();

  const collectPatVars = (p: Pattern, out: Set<string>): void => {
    switch (p.kind) {
      case "pat_ident":
        out.add(p.name);
        return;
      case "pat_tuple":
        p.elems.forEach((e) => collectPatVars(e, out));
        return;
      case "pat_record":
        p.fields.forEach((f) => collectPatVars(f.pattern, out));
        return;
      case "pat_variant":
        p.args?.forEach((a) => collectPatVars(a, out));
        p.fields?.forEach((f) => collectPatVars(f.pattern, out));
        return;
      case "pat_or":
        p.patterns.forEach((sp) => collectPatVars(sp, out));
        return;
      default:
        return;
    }
  };

  const walk = (expr: Expr, inLambda: boolean, lambdaLocals: Set<string>): void => {
    switch (expr.kind) {
      case "ident":
        if (inLambda && !lambdaLocals.has(expr.name)) captured.add(expr.name);
        return;
      case "lambda": {
        const innerLocals = new Set<string>(expr.params.map((p) => p.name));
        walk(expr.body, true, innerLocals);
        return;
      }
      case "block": {
        const localCopy = new Set(lambdaLocals);
        for (const s of expr.stmts) {
          if (s.kind === "let_stmt") {
            walk(s.init, inLambda, localCopy);
            if (inLambda) localCopy.add(s.name);
          } else if (s.kind === "assign_stmt") {
            if (s.target.kind === "lv_ident") {
              mutated.add(s.target.name);
              if (inLambda && !localCopy.has(s.target.name)) captured.add(s.target.name);
            } else if (s.target.kind === "lv_field") {
              walk(s.target.object, inLambda, localCopy);
            } else {
              walk(s.target.object, inLambda, localCopy);
              walk(s.target.index, inLambda, localCopy);
            }
            walk(s.value, inLambda, localCopy);
          } else {
            walk(s.expr, inLambda, localCopy);
          }
        }
        if (expr.tail) walk(expr.tail, inLambda, localCopy);
        return;
      }
      case "if_expr":
        walk(expr.cond, inLambda, lambdaLocals);
        walk(expr.thenBranch, inLambda, lambdaLocals);
        if (expr.elseBranch) walk(expr.elseBranch, inLambda, lambdaLocals);
        return;
      case "match_expr":
        walk(expr.scrutinee, inLambda, lambdaLocals);
        for (const arm of expr.arms) {
          const armLocals = new Set(lambdaLocals);
          if (inLambda) collectPatVars(arm.pattern, armLocals);
          if (arm.guard) walk(arm.guard, inLambda, armLocals);
          walk(arm.body, inLambda, armLocals);
        }
        return;
      case "loop_expr":
        walk(expr.body, inLambda, lambdaLocals);
        return;
      case "while_expr":
        walk(expr.cond, inLambda, lambdaLocals);
        walk(expr.body, inLambda, lambdaLocals);
        return;
      case "for_expr": {
        walk(expr.iter, inLambda, lambdaLocals);
        const loopLocals = new Set(lambdaLocals);
        if (inLambda) loopLocals.add(expr.binding);
        walk(expr.body, inLambda, loopLocals);
        return;
      }
      case "with_effects":
        for (const h of expr.handlers) walk(h.handlerExpr, inLambda, lambdaLocals);
        walk(expr.body, inLambda, lambdaLocals);
        return;
      case "binary":
        walk(expr.left, inLambda, lambdaLocals);
        walk(expr.right, inLambda, lambdaLocals);
        return;
      case "unary":
        walk(expr.operand, inLambda, lambdaLocals);
        return;
      case "pipe":
        walk(expr.left, inLambda, lambdaLocals);
        walk(expr.right, inLambda, lambdaLocals);
        return;
      case "try_prop":
        walk(expr.expr, inLambda, lambdaLocals);
        return;
      case "return_expr":
        if (expr.value) walk(expr.value, inLambda, lambdaLocals);
        return;
      case "call":
        walk(expr.callee, inLambda, lambdaLocals);
        expr.args.forEach((a) => walk(a, inLambda, lambdaLocals));
        return;
      case "method_call":
        walk(expr.object, inLambda, lambdaLocals);
        expr.args.forEach((a) => walk(a, inLambda, lambdaLocals));
        return;
      case "field":
        walk(expr.object, inLambda, lambdaLocals);
        return;
      case "is_expr":
        walk(expr.expr, inLambda, lambdaLocals);
        return;
      case "index":
        walk(expr.object, inLambda, lambdaLocals);
        walk(expr.index, inLambda, lambdaLocals);
        return;
      case "array_lit":
      case "tuple_lit":
        expr.elems.forEach((e) => walk(e, inLambda, lambdaLocals));
        return;
      case "record_lit":
        expr.fields.forEach((f) => walk(f.value, inLambda, lambdaLocals));
        return;
      case "struct_lit":
        if (expr.base) walk(expr.base, inLambda, lambdaLocals);
        expr.fields.forEach((f) => walk(f.value, inLambda, lambdaLocals));
        return;
      case "quantifier":
        walk(expr.domain, inLambda, lambdaLocals);
        walk(expr.body, inLambda, lambdaLocals);
        return;
      case "template_str":
        for (const p of expr.parts) if (p.kind === "expr") walk(p.expr, inLambda, lambdaLocals);
        return;
      default:
        return;
    }
  };

  walk(body, false, new Set(paramNames));
  const result = new Set<string>();
  for (const name of captured) {
    if (mutated.has(name)) result.add(name);
  }
  return result;
}
