// SPL v6 WasmGC Host Runtime Bridge
// Connects compiled WasmGC `.wasm` binaries to SPL v6's sound runtime (`src/runtime.ts`):
//   - Bidirectional WasmGC <-> SPL/JS value marshaling (cycle-safe)
//   - Host traps (`SplTrap`), string/bigint/Map/Set/JSON ops, conversions (`To`/`TryTo`)
//   - Runtime reflection (`meta()`, `meta[T]()`, `construct()`)
//   - Scoped effects (`__fx`, `with_effects`) & zero-flag CPS async Promise trampoline
//   - Exported `pub fn` boundary validation (`FromJs` / `ToJs`) & `extern fn` bridges

import * as rt from "./runtime.js";

// Host-boxed value sub-kinds stored in `$BoxHost.kind`
export const HOST_KIND_STRING = 1;
export const HOST_KIND_BIGINT = 2;
export const HOST_KIND_SYMBOL = 3;
export const HOST_KIND_MAP = 4;
export const HOST_KIND_SET = 5;
export const HOST_KIND_JSREF = 6;
export const HOST_KIND_JSVALUE = 7;
export const HOST_KIND_FX = 8;
export const HOST_KIND_PROMISE = 9;
export const HOST_KIND_TYPEINFO = 10;

// WasmGC object tag kinds returned by `__w_tag_kind(anyref)`
export const TAG_NULL = 0;
export const TAG_F64 = 1;
export const TAG_BOOL = 2;
export const TAG_HOST = 3;
export const TAG_ARRAY = 4;
export const TAG_TUPLE = 5;
export const TAG_RECORD = 6;
export const TAG_ENUM = 7;
export const TAG_CLOSURE = 8;
export const TAG_STRUCT = 9;
export const TAG_RANGE = 10;

// Fixed built-in TypeDescriptor IDs (0..15)
export const DESC_ID_OBJECT = 0;
export const DESC_ID_NEVER = 1;
export const DESC_ID_NUMBER = 2;
export const DESC_ID_STRING = 3;
export const DESC_ID_BOOLEAN = 4;
export const DESC_ID_BIGINT = 5;
export const DESC_ID_SYMBOL = 6;
export const DESC_ID_NULL = 7;
export const DESC_ID_JSVALUE = 8;
export const DESC_ID_CALLABLE = 9;
export const DESC_ID_MAP = 10;
export const DESC_ID_SET = 11;
export const DESC_ID_OPTION = 12;
export const DESC_ID_RESULT = 13;
export const DESC_ID_ORDERING = 14;
export const DESC_ID_RANGE = 15;

export interface WasmDescSpec {
  id: number;
  kind:
    | "primitive"
    | "object"
    | "never"
    | "array"
    | "readonly_array"
    | "tuple"
    | "record"
    | "struct"
    | "enum"
    | "option"
    | "result"
    | "function"
    | "union"
    | "interface"
    | "map"
    | "set"
    | "jsref"
    | "jsvalue";
  name: string;
  module?: string;
  isReadonly?: boolean;
  invariantFnName?: string;
  elemDescId?: number;
  elemDescIds?: number[];
  memberDescIds?: number[];
  typeArgDescIds?: number[];
  fields?: Array<{ name: string; fieldId: number; descId: number; mutable: boolean }>;
  variants?: Array<{
    name: string;
    tagId: number;
    payloadKind: "unit" | "tuple" | "struct";
    fieldNames?: string[];
    tupleTypeDescIds?: number[];
    fields?: Array<{ name: string; fieldId: number; descId: number; mutable: boolean }>;
  }>;
}

export type WasmScalarKind = "f64" | "i32" | "any";

export interface WasmExportSpec {
  name: string;
  rawName: string;
  isAsync: boolean;
  isPure: boolean;
  paramDescs: number[];
  retDesc: number;
  paramKinds: WasmScalarKind[];
  retKind: WasmScalarKind;
  reifiedTypeParamCount?: number;
  requiresFnName?: string;
}

export interface WasmTestSpec {
  name: string;
  rawName: string;
  isAsync: boolean;
  isRootPkg?: boolean;
}

export interface WasmModuleMeta {
  moduleName: string;
  strings: string[];
  fieldNames: string[];
  enumTags: string[];
  descriptors: WasmDescSpec[];
  exports: WasmExportSpec[];
  internalFns: WasmExportSpec[];
  tests: WasmTestSpec[];
  externFns: Array<{ name: string; jsName: string; isAsync: boolean; retDescId: number; ensuresFnName?: string }>;
  effectEnsures?: Record<string, string>;
}

export interface WasmRawIntrinsics {
  __w_tag_kind(v: unknown): number;
  __w_box_f64(v: number): unknown;
  __w_unbox_f64(v: unknown): number;
  __w_box_bool(v: number): unknown;
  __w_unbox_bool(v: unknown): number;
  __w_null(): unknown;
  __w_box_host(kind: number, ext: unknown): unknown;
  __w_unbox_host(v: unknown): unknown;
  __w_host_kind(v: unknown): number;
  __w_new_array(descId: number, len: number): unknown;
  __w_arr_len(arr: unknown): number;
  __w_arr_get(arr: unknown, idx: number): unknown;
  __w_arr_push(arr: unknown, val: unknown): void;
  __w_new_tuple(descId: number, len: number): unknown;
  __w_tup_len(tup: unknown): number;
  __w_tup_get(tup: unknown, idx: number): unknown;
  __w_tup_set(tup: unknown, idx: number, val: unknown): void;
  __w_new_record(descId: number, len: number): unknown;
  __w_rec_len(rec: unknown): number;
  __w_rec_key(rec: unknown, idx: number): number;
  __w_rec_val(rec: unknown, idx: number): unknown;
  __w_rec_set_entry(rec: unknown, idx: number, keyId: number, val: unknown): void;
  __w_new_enum(descId: number, tagId: number, valLen: number, fkeyLen: number): unknown;
  __w_enum_desc(e: unknown): number;
  __w_enum_tag(e: unknown): number;
  __w_enum_vlen(e: unknown): number;
  __w_enum_vget(e: unknown, idx: number): unknown;
  __w_enum_vset(e: unknown, idx: number, val: unknown): void;
  __w_enum_fklen(e: unknown): number;
  __w_enum_fkget(e: unknown, idx: number): number;
  __w_enum_fkset(e: unknown, idx: number, fieldId: number): void;
  __w_struct_desc(s: unknown): number;
  __w_get_field(obj: unknown, fieldId: number): unknown;
  __w_set_field(obj: unknown, fieldId: number, val: unknown): void;
  __w_new_struct_by_desc(descId: number, vals: unknown): unknown;
  __w_new_any_arr(len: number): unknown;
  __w_any_arr_set(arr: unknown, idx: number, val: unknown): void;
  __w_invoke_closure(cl: unknown, args: unknown, fx: unknown): unknown;
  __w_closure_is_async(cl: unknown): number;
  __w_obj_desc(obj: unknown): number;
  __w_new_range(start: number, end: number, step: number): unknown;
  __w_range_start(r: unknown): number;
  __w_range_end(r: unknown): number;
  __w_range_step(r: unknown): number;
  [name: string]: unknown;
}

export interface LoadedWasmSplModule {
  exports: Record<string, (...args: unknown[]) => unknown>;
  internal: Record<string, (...args: unknown[]) => unknown>;
  descriptors: Record<string, rt.TypeDescriptor>;
  tests: Array<{ name: string; isRootPkg?: boolean; run: (fx?: rt.SplEffectContext) => Promise<unknown> }>;
  wasmInstance: WebAssembly.Instance;
  wasmExports: Record<string, unknown>;
}

/** Build live `rt.TypeDescriptor` objects from static `WasmDescSpec[]` metadata. */
function buildDescriptors(
  meta: WasmModuleMeta,
  getIntrinsics: () => WasmRawIntrinsics,
  jsToWasm: (v: unknown, descId?: number) => unknown,
  wasmToJs: (v: unknown) => unknown
): Map<number, rt.TypeDescriptor> {
  const map = new Map<number, rt.TypeDescriptor>();
  const fieldIdByName = new Map<string, number>();
  meta.fieldNames.forEach((n, idx) => fieldIdByName.set(n, idx));

  // Builtin base descriptors
  map.set(DESC_ID_OBJECT, rt.DESC_OBJECT);
  map.set(DESC_ID_NEVER, rt.DESC_NEVER);
  map.set(DESC_ID_NUMBER, rt.DESC_NUMBER);
  map.set(DESC_ID_STRING, rt.DESC_STRING);
  map.set(DESC_ID_BOOLEAN, rt.DESC_BOOLEAN);
  map.set(DESC_ID_BIGINT, rt.DESC_BIGINT);
  map.set(DESC_ID_SYMBOL, rt.DESC_SYMBOL);
  map.set(DESC_ID_NULL, rt.DESC_NULL);
  map.set(DESC_ID_JSVALUE, rt.DESC_JS_VALUE);
  map.set(DESC_ID_CALLABLE, rt.DESC_FUNCTION);
  map.set(DESC_ID_MAP, rt.makeMapDesc(rt.DESC_OBJECT, rt.DESC_OBJECT));
  map.set(DESC_ID_SET, rt.makeSetDesc(rt.DESC_OBJECT));
  map.set(DESC_ID_OPTION, rt.DESC_OPTION());
  map.set(DESC_ID_RESULT, rt.DESC_RESULT());
  map.set(DESC_ID_ORDERING, rt.DESC_ORDERING);
  map.set(DESC_ID_RANGE, rt.DESC_RANGE);

  // First pass: create placeholders for all custom descriptors (supports recursive structs/enums)
  for (const spec of meta.descriptors) {
    if (map.has(spec.id)) continue;
    if (spec.kind === "struct") {
      map.set(spec.id, rt.createPendingDesc(spec.module ?? meta.moduleName, spec.name, "Struct"));
    } else if (spec.kind === "enum") {
      map.set(spec.id, rt.createPendingDesc(spec.module ?? meta.moduleName, spec.name, "Enum"));
    } else if (spec.kind === "jsref") {
      map.set(spec.id, { name: "JsRef", module: "std::ffi", kind: "JsRef", typeArgs: [], fields: [], variants: [], constructors: [] });
    } else if (spec.kind === "interface") {
      map.set(spec.id, { name: spec.name, module: "std::core", kind: "Interface", typeArgs: [], fields: [], variants: [], constructors: [] });
    }
  }

  const resolveDesc = (id: number | undefined): rt.TypeDescriptor => {
    if (id === undefined) return rt.DESC_OBJECT;
    const found = map.get(id);
    if (found) return found;
    const spec = meta.descriptors.find((d) => d.id === id);
    if (!spec) return rt.DESC_OBJECT;
    if (spec.kind === "array") {
      const d = rt.makeArrayDesc(resolveDesc(spec.elemDescId));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "readonly_array") {
      const d = rt.makeReadonlyArrayDesc(resolveDesc(spec.elemDescId));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "tuple") {
      const d = rt.makeTupleDesc((spec.elemDescIds ?? []).map((e) => resolveDesc(e)));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "union") {
      const d = rt.makeUnionDesc((spec.memberDescIds ?? []).map((m) => resolveDesc(m)));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "record") {
      const d = rt.makeRecordDesc(
        (spec.fields ?? []).map((f) => ({
          name: f.name,
          type: resolveDesc(f.descId),
          mutable: f.mutable,
        }))
      );
      map.set(id, d);
      return d;
    }
    if (spec.kind === "option") {
      const d = rt.DESC_OPTION(resolveDesc(spec.typeArgDescIds?.[0]));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "result") {
      const d = rt.DESC_RESULT(resolveDesc(spec.typeArgDescIds?.[0]), resolveDesc(spec.typeArgDescIds?.[1]));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "map") {
      const d = rt.makeMapDesc(resolveDesc(spec.typeArgDescIds?.[0]), resolveDesc(spec.typeArgDescIds?.[1]));
      map.set(id, d);
      return d;
    }
    if (spec.kind === "set") {
      const d = rt.makeSetDesc(resolveDesc(spec.typeArgDescIds?.[0]));
      map.set(id, d);
      return d;
    }
    return rt.DESC_OBJECT;
  };

  // Second pass: finalize all descriptors
  for (const spec of meta.descriptors) {
    if (spec.id <= DESC_ID_RANGE) continue;
    if (spec.kind === "struct") {
      const pending = map.get(spec.id)!;
      const fields = (spec.fields ?? []).map((f) => ({
        name: f.name,
        type: resolveDesc(f.descId),
        mutable: f.mutable,
      }));
      const invariantCheck = spec.invariantFnName
        ? (selfObj: unknown): boolean => {
            const exportsRec = getIntrinsics() as unknown as Record<string, unknown>;
            const invFn = exportsRec[spec.invariantFnName!] as ((v: unknown) => number) | undefined;
            if (!invFn) return true;
            return invFn(jsToWasm(selfObj, spec.id)) !== 0;
          }
        : undefined;
      rt.finalizeStructDesc(pending, fields, [], { isReadonly: spec.isReadonly, invariantCheck });
    } else if (spec.kind === "enum") {
      const pending = map.get(spec.id)!;
      const variants = (spec.variants ?? []).map((v) => ({
        name: v.name,
        payloadKind: v.payloadKind,
        tupleTypes: v.tupleTypeDescIds ? v.tupleTypeDescIds.map((tid) => resolveDesc(tid)) : undefined,
        fields: v.fields
          ? v.fields.map((f) => ({
              name: f.name,
              type: resolveDesc(f.descId),
              mutable: f.mutable,
            }))
          : undefined,
      }));
      rt.finalizeEnumDesc(pending, variants);
    } else if (!map.has(spec.id)) {
      resolveDesc(spec.id);
    }
  }

  return map;
}

export async function instantiateSplWasm(
  wasmBytes: Uint8Array,
  meta: WasmModuleMeta,
  externHandlers: Record<string, (...args: unknown[]) => unknown> = {},
  defaultFx?: rt.SplEffectContext
): Promise<LoadedWasmSplModule> {
  let intr!: WasmRawIntrinsics;
  const fieldIdByName = new Map<string, number>();
  meta.fieldNames.forEach((n, idx) => fieldIdByName.set(n, idx));
  const tagIdByName = new Map<string, number>();
  meta.enumTags.forEach((n, idx) => tagIdByName.set(n, idx));
  const descSpecById = new Map<number, WasmDescSpec>();
  meta.descriptors.forEach((d) => descSpecById.set(d.id, d));
  const descIdByStructName = new Map<string, number>();
  const descIdByEnumName = new Map<string, number>();
  for (const d of meta.descriptors) {
    if (d.kind === "struct") descIdByStructName.set(d.name, d.id);
    if (d.kind === "enum") descIdByEnumName.set(d.name, d.id);
  }
  descIdByEnumName.set("Option", DESC_ID_OPTION);
  descIdByEnumName.set("Result", DESC_ID_RESULT);
  descIdByEnumName.set("Ordering", DESC_ID_ORDERING);

  const descriptorsMap = buildDescriptors(
    meta,
    () => intr,
    (v, descId) => jsToWasm(v, descId),
    (v) => wasmToJs(v)
  );

  // Convert WasmGC `anyref` value -> SPL JS runtime value (cycle-safe)
  const wasmToJs = (val: unknown, seen = new WeakMap<object, unknown>()): unknown => {
    if (val === null || val === undefined) return null;
    if (typeof val === "number" || typeof val === "boolean" || typeof val === "string" || typeof val === "bigint") {
      return val;
    }
    const kind = intr.__w_tag_kind(val);
    switch (kind) {
      case TAG_NULL:
        return null;
      case TAG_F64:
        return intr.__w_unbox_f64(val);
      case TAG_BOOL:
        return intr.__w_unbox_bool(val) !== 0;
      case TAG_HOST: {
        const hk = intr.__w_host_kind(val);
        const ext = intr.__w_unbox_host(val);
        if (hk === HOST_KIND_PROMISE && ext && typeof (ext as Promise<unknown>).then === "function") {
          return (ext as Promise<unknown>).then((resolved) => wasmToJs(resolved));
        }
        return ext;
      }
      case TAG_ARRAY: {
        const keyObj = val as object;
        if (seen.has(keyObj)) return seen.get(keyObj);
        const descId = intr.__w_obj_desc(val);
        const desc = descriptorsMap.get(descId) ?? rt.makeArrayDesc(rt.DESC_OBJECT);
        const elemDesc = desc.elem ?? rt.DESC_OBJECT;
        const isRo = desc.kind === "ReadonlyArray";
        const out: unknown[] = [];
        rt.attachMeta(out, isRo ? rt.makeReadonlyArrayDesc(elemDesc) : rt.makeArrayDesc(elemDesc));
        seen.set(keyObj, out);
        const len = intr.__w_arr_len(val);
        for (let i = 0; i < len; i++) {
          out.push(wasmToJs(intr.__w_arr_get(val, i), seen));
        }
        return isRo ? Object.freeze(out) : out;
      }
      case TAG_TUPLE: {
        const keyObj = val as object;
        if (seen.has(keyObj)) return seen.get(keyObj);
        const descId = intr.__w_obj_desc(val);
        const desc = descriptorsMap.get(descId);
        const len = intr.__w_tup_len(val);
        const elems: unknown[] = [];
        for (let i = 0; i < len; i++) elems.push(wasmToJs(intr.__w_tup_get(val, i), seen));
        const tup = rt.splTuple([...(desc?.tupleElems ?? elems.map(() => rt.DESC_OBJECT))], elems);
        seen.set(keyObj, tup);
        return tup;
      }
      case TAG_RECORD: {
        const keyObj = val as object;
        if (seen.has(keyObj)) return seen.get(keyObj);
        const obj: Record<string, unknown> = {};
        seen.set(keyObj, obj);
        const len = intr.__w_rec_len(val);
        for (let i = 0; i < len; i++) {
          const fname = meta.fieldNames[intr.__w_rec_key(val, i)] ?? `f${i}`;
          obj[fname] = wasmToJs(intr.__w_rec_val(val, i), seen);
        }
        return rt.splRecord(obj);
      }
      case TAG_STRUCT: {
        const keyObj = val as object;
        if (seen.has(keyObj)) return seen.get(keyObj);
        const descId = intr.__w_struct_desc(val);
        const spec = descSpecById.get(descId);
        const desc = descriptorsMap.get(descId) ?? rt.DESC_OBJECT;
        const st: Record<string, unknown> = {};
        rt.attachMeta(st, desc);
        seen.set(keyObj, st);
        if (spec?.fields) {
          for (const f of spec.fields) {
            st[f.name] = wasmToJs(intr.__w_get_field(val, f.fieldId), seen);
          }
        }
        return desc.isReadonly ? Object.freeze(st) : st;
      }
      case TAG_ENUM: {
        const descId = intr.__w_enum_desc(val);
        const tagId = intr.__w_enum_tag(val);
        const desc = descriptorsMap.get(descId) ?? rt.DESC_OBJECT;
        const enumName = desc.name.split("[")[0];
        const tagName = meta.enumTags[tagId] ?? "Unknown";
        const vlen = intr.__w_enum_vlen(val);
        const fklen = intr.__w_enum_fklen(val);
        if (fklen > 0) {
          const fobj: Record<string, unknown> = {};
          for (let i = 0; i < fklen; i++) {
            const fname = meta.fieldNames[intr.__w_enum_fkget(val, i)] ?? `f${i}`;
            fobj[fname] = wasmToJs(intr.__w_enum_vget(val, i), seen);
          }
          return rt.splEnumStruct(desc, enumName, tagName, fobj);
        }
        if (vlen > 0) {
          const vals: unknown[] = [];
          for (let i = 0; i < vlen; i++) vals.push(wasmToJs(intr.__w_enum_vget(val, i), seen));
          return rt.splEnumTuple(desc, enumName, tagName, vals);
        }
        return rt.splEnumUnit(desc, enumName, tagName);
      }
      case TAG_RANGE: {
        return new rt.SplRange(
          intr.__w_range_start(val),
          intr.__w_range_end(val),
          intr.__w_range_step(val)
        );
      }
      case TAG_CLOSURE: {
        const cl = val;
        const isAsync = intr.__w_closure_is_async(cl) !== 0;
        const fn = (...args: unknown[]) => {
          const wArgs = intr.__w_new_any_arr(args.length);
          for (let i = 0; i < args.length; i++) {
            intr.__w_any_arr_set(wArgs, i, jsToWasm(args[i]));
          }
          const res = intr.__w_invoke_closure(cl, wArgs, rt.createDefaultFx());
          return isAsync ? Promise.resolve(wasmToJs(res)) : wasmToJs(res);
        };
        return fn;
      }
      default:
        return val;
    }
  };

  // Convert SPL JS runtime value -> WasmGC `anyref` value (cycle-safe)
  const jsToWasm = (val: unknown, hintDescId?: number, seen = new WeakMap<object, unknown>()): unknown => {
    if (val === null || val === undefined) return intr.__w_null();
    if (typeof val === "number") return intr.__w_box_f64(rt.splNormNum(val));
    if (typeof val === "boolean") return intr.__w_box_bool(val ? 1 : 0);
    if (typeof val === "string") return intr.__w_box_host(HOST_KIND_STRING, val);
    if (typeof val === "bigint") return intr.__w_box_host(HOST_KIND_BIGINT, val);
    if (typeof val === "symbol") return intr.__w_box_host(HOST_KIND_SYMBOL, val);
    if (typeof val === "function") {
      // Host JS callback wrapped as opaque host value (e.g. inside with_effects handlers)
      return intr.__w_box_host(HOST_KIND_JSVALUE, val);
    }
    if (typeof val === "object") {
      const obj = val as Record<string | symbol, unknown>;
      if (seen.has(obj)) return seen.get(obj);

      // TypeDescriptor (recursive-safe zero-copy host box)
      if (rt.isTypeDescriptor(obj)) {
        return intr.__w_box_host(HOST_KIND_TYPEINFO, obj);
      }
      // SplRange
      if (obj instanceof rt.SplRange) {
        return intr.__w_new_range(obj.start, obj.end, obj.step);
      }
      // JsRef
      if (obj instanceof rt.JsRef) {
        return intr.__w_box_host(HOST_KIND_JSREF, obj);
      }
      // Map / Set
      const metaDesc = obj[rt.SPL_META] as rt.TypeDescriptor | undefined;
      if (obj instanceof rt.SplMap || obj instanceof Map) {
        return intr.__w_box_host(HOST_KIND_MAP, obj);
      }
      if (obj instanceof rt.SplSet || obj instanceof Set) {
        return intr.__w_box_host(HOST_KIND_SET, obj);
      }

      // Enum
      if (typeof obj[rt.SPL_ENUM_TAG] === "string") {
        const rawEnumName = (obj[rt.SPL_ENUM_NAME] as string) ?? metaDesc?.name ?? "Option";
        const enumName = rawEnumName.split("[")[0];
        const tagName = obj[rt.SPL_ENUM_TAG] as string;
        const descId =
          enumName === "Option"
            ? DESC_ID_OPTION
            : enumName === "Result"
              ? DESC_ID_RESULT
              : enumName === "Ordering"
                ? DESC_ID_ORDERING
                : (descIdByEnumName.get(enumName) ?? hintDescId ?? DESC_ID_OPTION);
        const tagId = tagIdByName.get(tagName) ?? 0;
        const values = obj._values as unknown[] | undefined;
        const fields = obj._fields as Record<string, unknown> | undefined;
        if (fields) {
          const keys = Object.keys(fields);
          const wEnum = intr.__w_new_enum(descId, tagId, keys.length, keys.length);
          seen.set(obj, wEnum);
          keys.forEach((k, i) => {
            intr.__w_enum_fkset(wEnum, i, fieldIdByName.get(k) ?? 0);
            intr.__w_enum_vset(wEnum, i, jsToWasm(fields[k], undefined, seen));
          });
          return wEnum;
        }
        if (values && values.length > 0) {
          const wEnum = intr.__w_new_enum(descId, tagId, values.length, 0);
          seen.set(obj, wEnum);
          values.forEach((v, i) => {
            intr.__w_enum_vset(wEnum, i, jsToWasm(v, undefined, seen));
          });
          return wEnum;
        }
        return intr.__w_new_enum(descId, tagId, 0, 0);
      }

      // Tuple
      if (metaDesc?.kind === "Tuple" && Array.isArray(obj)) {
        const descId = hintDescId ?? DESC_ID_OBJECT;
        const elemHints = descSpecById.get(descId)?.elemDescIds;
        const wTup = intr.__w_new_tuple(descId, obj.length);
        seen.set(obj, wTup);
        for (let i = 0; i < obj.length; i++) {
          intr.__w_tup_set(wTup, i, jsToWasm(obj[i], elemHints?.[i], seen));
        }
        return wTup;
      }

      // Array
      if (Array.isArray(obj)) {
        const descId = hintDescId ?? DESC_ID_OBJECT;
        const elemHint = descSpecById.get(descId)?.elemDescId;
        const wArr = intr.__w_new_array(descId, obj.length);
        seen.set(obj, wArr);
        for (let i = 0; i < obj.length; i++) {
          intr.__w_arr_push(wArr, jsToWasm(obj[i], elemHint, seen));
        }
        return wArr;
      }

      // Nominal struct
      if (metaDesc?.kind === "Struct" || (hintDescId !== undefined && descSpecById.get(hintDescId)?.kind === "struct")) {
        const descId =
          (metaDesc?.name ? descIdByStructName.get(metaDesc.name) : undefined) ?? hintDescId ?? DESC_ID_OBJECT;
        const spec = descSpecById.get(descId);
        if (spec?.fields) {
          const valsArr = intr.__w_new_any_arr(spec.fields.length);
          const wStruct = intr.__w_new_struct_by_desc(descId, valsArr);
          seen.set(obj, wStruct);
          for (const f of spec.fields) {
            intr.__w_set_field(wStruct, f.fieldId, jsToWasm(obj[f.name], f.descId, seen));
          }
          return wStruct;
        }
      }

      // Structural Record / Plain JS object
      const keys = Object.keys(obj);
      const descId = hintDescId ?? DESC_ID_OBJECT;
      const wRec = intr.__w_new_record(descId, keys.length);
      seen.set(obj, wRec);
      keys.forEach((k, i) => {
        let fid = fieldIdByName.get(k);
        if (fid === undefined) {
          fid = meta.fieldNames.length;
          meta.fieldNames.push(k);
          fieldIdByName.set(k, fid);
        }
        intr.__w_rec_set_entry(wRec, i, fid, jsToWasm(obj[k], undefined, seen));
      });
      return wRec;
    }
    return intr.__w_box_host(HOST_KIND_JSVALUE, val);
  };

  const makeOption = (val: unknown | undefined): unknown => {
    if (val === undefined) {
      return intr.__w_new_enum(DESC_ID_OPTION, tagIdByName.get("None") ?? 1, 0, 0);
    }
    const w = intr.__w_new_enum(DESC_ID_OPTION, tagIdByName.get("Some") ?? 0, 1, 0);
    intr.__w_enum_vset(w, 0, val);
    return w;
  };

  const makeResultOk = (val: unknown): unknown => {
    const w = intr.__w_new_enum(DESC_ID_RESULT, tagIdByName.get("Ok") ?? 2, 1, 0);
    intr.__w_enum_vset(w, 0, val);
    return w;
  };

  const makeResultErr = (code: string, message: string): unknown => {
    const w = intr.__w_new_enum(DESC_ID_RESULT, tagIdByName.get("Err") ?? 3, 1, 0);
    intr.__w_enum_vset(w, 0, jsToWasm({ code, message }));
    return w;
  };

  const hostImports: WebAssembly.Imports = {
    env: {
      trap: (codeId: number, msgId: number): never => {
        const code = (meta.strings[codeId] ?? "InternalInvariant") as rt.TrapCode;
        const msg = meta.strings[msgId] ?? "Runtime trap";
        throw new rt.SplTrap(code, msg);
      },

      str_const: (id: number): string => meta.strings[id] ?? "",

      bigint_const: (id: number): bigint => BigInt(meta.strings[id] ?? "0"),

      // Numeric helpers not natively in WASM f64
      f64_rem: (a: number, b: number): number => rt.splRem(a, b) as number,
      f64_pow: (a: number, b: number): number => rt.splPow(a, b) as number,
      f64_round: (a: number): number => rt.stdMath.round(a),

      checked_num: (opId: number, a: number, b: number): unknown => {
        const ops = ["add", "sub", "mul", "div", "rem", "pow", "sqrt"] as const;
        const op = ops[opId];
        if (op === "sqrt") return jsToWasm(rt.stdMath.checked_sqrt(a), DESC_ID_OPTION);
        return jsToWasm(rt.checkedNum[op](a, b), DESC_ID_OPTION);
      },

      // Generic value ops (polymorphic +, -, *, /, %, **, ==, !=, cmp, unary -, abs, sign, is_zero)
      poly_binop: (opId: number, a: unknown, b: unknown): unknown => {
        const ja = wasmToJs(a);
        const jb = wasmToJs(b);
        switch (opId) {
          case 0:
            return jsToWasm(rt.splAdd(ja, jb));
          case 1:
            return jsToWasm(rt.splSub(ja, jb));
          case 2:
            return jsToWasm(rt.splMul(ja, jb));
          case 3:
            return jsToWasm(rt.splDiv(ja, jb));
          case 4:
            return jsToWasm(rt.splRem(ja, jb));
          case 5:
            return jsToWasm(rt.splPow(ja, jb));
          case 6:
            return intr.__w_box_bool(rt.splEq(ja, jb) ? 1 : 0);
          case 7:
            return intr.__w_box_bool(!rt.splEq(ja, jb) ? 1 : 0);
          case 8:
            return intr.__w_box_bool(rt.splLt(ja, jb) ? 1 : 0);
          case 9:
            return intr.__w_box_bool(rt.splLte(ja, jb) ? 1 : 0);
          case 10:
            return intr.__w_box_bool(rt.splGt(ja, jb) ? 1 : 0);
          case 11:
            return intr.__w_box_bool(rt.splGte(ja, jb) ? 1 : 0);
          case 12:
            return jsToWasm(rt.splCmp(ja, jb), DESC_ID_ORDERING);
          case 13:
            return jsToWasm(rt.splBitOp("&", ja, jb));
          case 14:
            return jsToWasm(rt.splBitOp("|", ja, jb));
          case 15:
            return jsToWasm(rt.splBitOp("^", ja, jb));
          case 16:
            return jsToWasm(rt.splBitOp("<<", ja, jb));
          case 17:
            return jsToWasm(rt.splBitOp(">>", ja, jb));
          case 18:
            return jsToWasm(rt.splBitOp(">>>", ja, jb));
          default:
            throw new rt.SplTrap("InternalInvariant", `Unknown poly_binop ${opId}`);
        }
      },

      poly_eq_i32: (a: unknown, b: unknown): number => (rt.splEq(wasmToJs(a), wasmToJs(b)) ? 1 : 0),
      poly_cmp_i32: (a: unknown, b: unknown): number => {
        const ord = rt.splCmp(wasmToJs(a), wasmToJs(b));
        if (rt.isEnumTag(ord, "Ordering", "Less")) return -1;
        if (rt.isEnumTag(ord, "Ordering", "Greater")) return 1;
        return 0;
      },

      poly_unop: (opId: number, a: unknown): unknown => {
        const ja = wasmToJs(a);
        switch (opId) {
          case 0:
            return jsToWasm(rt.splNeg(ja));
          case 1:
            return jsToWasm(rt.splAbs(ja as number | bigint));
          case 2:
            return jsToWasm(rt.splSign(ja as number | bigint));
          case 3:
            return intr.__w_box_bool(rt.splIsZero(ja as number | bigint) ? 1 : 0);
          case 4:
            return jsToWasm(rt.splBitNot(ja));
          default:
            throw new rt.SplTrap("InternalInvariant", `Unknown poly_unop ${opId}`);
        }
      },

      // String methods (using JS strings directly via externref)
      str_method: (opId: number, s: string, arg0: unknown): unknown => {
        switch (opId) {
          case 0:
            return intr.__w_box_host(HOST_KIND_STRING, s.trim());
          case 1:
            return intr.__w_box_host(HOST_KIND_STRING, s.toUpperCase());
          case 2:
            return intr.__w_box_host(HOST_KIND_STRING, s.toLowerCase());
          case 3: {
            const sep = String(wasmToJs(arg0));
            const parts = s.split(sep);
            const wArr = intr.__w_new_array(DESC_ID_OBJECT, parts.length);
            for (const p of parts) intr.__w_arr_push(wArr, intr.__w_box_host(HOST_KIND_STRING, p));
            return wArr;
          }
          case 4:
            return intr.__w_box_bool(s.includes(String(wasmToJs(arg0))) ? 1 : 0);
          case 5:
            return intr.__w_box_bool(s.startsWith(String(wasmToJs(arg0))) ? 1 : 0);
          case 6:
            return intr.__w_box_bool(s.endsWith(String(wasmToJs(arg0))) ? 1 : 0);
          case 7: {
            const idx = wasmToJs(arg0);
            if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= s.length) {
              return makeOption(undefined);
            }
            return makeOption(intr.__w_box_host(HOST_KIND_STRING, s[idx]));
          }
          default:
            throw new rt.SplTrap("InternalInvariant", `Unknown str_method ${opId}`);
        }
      },

      to_string: (v: unknown): string => rt.splToString(wasmToJs(v)),

      conv_to: (v: unknown, targetDescId: number): unknown => {
        const target = descriptorsMap.get(targetDescId) ?? rt.DESC_OBJECT;
        return jsToWasm(rt.splFrom(target, wasmToJs(v)), targetDescId);
      },

      conv_try_to: (v: unknown, targetDescId: number): unknown => {
        const target = descriptorsMap.get(targetDescId) ?? rt.DESC_OBJECT;
        return jsToWasm(rt.splTryFrom(target, wasmToJs(v)), DESC_ID_RESULT);
      },

      // Map & Set
      map_new: (): unknown => new rt.SplMap(),
      map_op: (opId: number, m: unknown, k: unknown, v: unknown): unknown => {
        const jm = m as rt.SplMap<unknown, unknown>;
        switch (opId) {
          case 0:
            return jsToWasm(jm.get(wasmToJs(k)), DESC_ID_OPTION);
          case 1:
            jm.set(wasmToJs(k), wasmToJs(v));
            return intr.__w_null();
          case 2:
            return intr.__w_box_bool(jm.has(wasmToJs(k)) ? 1 : 0);
          case 3:
            return intr.__w_box_f64(jm.len());
          default:
            return intr.__w_null();
        }
      },

      set_new: (): unknown => new rt.SplSet(),
      set_op: (opId: number, s: unknown, v: unknown): unknown => {
        const js = s as rt.SplSet<unknown>;
        switch (opId) {
          case 0:
            js.add(wasmToJs(v));
            return intr.__w_null();
          case 1:
            return intr.__w_box_bool(js.has(wasmToJs(v)) ? 1 : 0);
          case 2:
            return intr.__w_box_f64(js.len());
          default:
            return intr.__w_null();
        }
      },

      // Convert host-boxed Iterable (`string`, `Set`, `Map`) to `$SplArray` for uniform pull iteration
      coll_to_array: (kind: number, ext: unknown): unknown => {
        if (kind === HOST_KIND_STRING) {
          const s = String(ext ?? "");
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(s.length, 1));
          for (let i = 0; i < s.length; i++) {
            intr.__w_arr_push(wArr, intr.__w_box_host(HOST_KIND_STRING, s[i]));
          }
          return wArr;
        }
        if (kind === HOST_KIND_SET) {
          const jsSet = ext as rt.SplSet<unknown>;
          const items = jsSet.to_array();
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(items.length, 1));
          for (const it of items) intr.__w_arr_push(wArr, jsToWasm(it));
          return wArr;
        }
        if (kind === HOST_KIND_MAP) {
          const jsMap = ext as rt.SplMap<unknown, unknown>;
          const keys = jsMap.keys();
          const vals = jsMap.values();
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(keys.length, 1));
          for (let i = 0; i < keys.length; i++) {
            const wTup = intr.__w_new_tuple(DESC_ID_OBJECT, 2);
            intr.__w_tup_set(wTup, 0, jsToWasm(keys[i]));
            intr.__w_tup_set(wTup, 1, jsToWasm(vals[i]));
            intr.__w_arr_push(wArr, wTup);
          }
          return wArr;
        }
        throw new rt.SplTrap("InternalInvariant", `Host value kind ${kind} is not Iterable`);
      },

      // JSON
      json_parse: (s: string): unknown => jsToWasm(rt.stdJson.parse(s), DESC_ID_RESULT),
      json_stringify: (v: unknown): unknown => jsToWasm(rt.stdJson.stringify(wasmToJs(v)), DESC_ID_RESULT),

      // Reflection: meta(), meta[T](), type_name(), construct()
      meta_of: (v: unknown): unknown => {
        const jv = wasmToJs(v);
        const info = rt.splMeta(jv);
        return intr.__w_box_host(HOST_KIND_TYPEINFO, info);
      },

      meta_by_id: (descId: number): unknown => {
        const desc = descriptorsMap.get(descId) ?? rt.DESC_OBJECT;
        return intr.__w_box_host(HOST_KIND_TYPEINFO, desc);
      },

      type_name_of: (v: unknown): string => rt.splTypeName(wasmToJs(v)),

      typeinfo_get_field: (infoExt: unknown, fieldId: number): unknown => {
        const info = infoExt as Record<string, unknown>;
        const fname = meta.fieldNames[fieldId];
        return jsToWasm(info[fname]);
      },

      typeinfo_construct: (infoExt: unknown, argsVal: unknown): unknown => {
        const info = infoExt as rt.TypeDescriptor;
        const jArgs = wasmToJs(argsVal) as unknown[];
        const ctor = info.constructors[0];
        if (!ctor) return makeResultErr("ReflectError", `Type '${info.name}' has no constructible constructor`);
        return jsToWasm(ctor.construct(jArgs), DESC_ID_RESULT);
      },

      // FFI: from_js, to_js, JsRef
      from_js: (descId: number, raw: unknown): unknown => {
        const desc = descriptorsMap.get(descId) ?? rt.DESC_OBJECT;
        return jsToWasm(rt.splFromJs(desc, wasmToJs(raw)), DESC_ID_RESULT);
      },

      // Sound Read-Only Value Reflection & Type-Directed Materialization (SPEC §7.3)
      materialize: (descId: number, raw: unknown): unknown => {
        const desc = descriptorsMap.get(descId) ?? rt.DESC_OBJECT;
        const res = rt.splMaterialize(desc, wasmToJs(raw));
        if (rt.isEnumTag(res, "Result", "Ok")) {
          return makeResultOk(jsToWasm((res as unknown as { _values: unknown[] })._values[0], descId));
        }
        return jsToWasm(res, DESC_ID_RESULT);
      },

      ref_eq: (a: unknown, b: unknown): number => {
        if (a === b) return 1;
        if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
          const ka = intr.__w_tag_kind(a);
          const kb = intr.__w_tag_kind(b);
          if (ka === TAG_HOST && kb === TAG_HOST) {
            return intr.__w_unbox_host(a) === intr.__w_unbox_host(b) ? 1 : 0;
          }
        }
        return 0;
      },

      reflect_get_field: (v: unknown, nameExt: unknown): unknown => {
        if (v === null || v === undefined || typeof v !== "object") return makeOption(undefined);
        const name = String(nameExt ?? "");
        const kind = intr.__w_tag_kind(v);
        if (kind === TAG_STRUCT) {
          const descId = intr.__w_struct_desc(v);
          const spec = descSpecById.get(descId);
          const f = spec?.fields?.find((fld) => fld.name === name);
          if (!f) return makeOption(undefined);
          return makeOption(intr.__w_get_field(v, f.fieldId));
        }
        if (kind === TAG_RECORD) {
          const len = intr.__w_rec_len(v);
          for (let i = 0; i < len; i++) {
            const fname = meta.fieldNames[intr.__w_rec_key(v, i)];
            if (fname === name) return makeOption(intr.__w_rec_val(v, i));
          }
          return makeOption(undefined);
        }
        return makeOption(undefined);
      },

      reflect_field_entries: (v: unknown): unknown => {
        const wArr = intr.__w_new_array(DESC_ID_OBJECT, 4);
        if (v === null || v === undefined || typeof v !== "object") return wArr;
        const kind = intr.__w_tag_kind(v);
        if (kind === TAG_STRUCT) {
          const descId = intr.__w_struct_desc(v);
          const spec = descSpecById.get(descId);
          if (spec?.fields) {
            for (const f of spec.fields) {
              const tup = intr.__w_new_tuple(DESC_ID_OBJECT, 2);
              intr.__w_tup_set(tup, 0, intr.__w_box_host(HOST_KIND_STRING, f.name));
              intr.__w_tup_set(tup, 1, intr.__w_get_field(v, f.fieldId));
              intr.__w_arr_push(wArr, tup);
            }
          }
          return wArr;
        }
        if (kind === TAG_RECORD) {
          const len = intr.__w_rec_len(v);
          for (let i = 0; i < len; i++) {
            const fname = meta.fieldNames[intr.__w_rec_key(v, i)] ?? `f${i}`;
            const tup = intr.__w_new_tuple(DESC_ID_OBJECT, 2);
            intr.__w_tup_set(tup, 0, intr.__w_box_host(HOST_KIND_STRING, fname));
            intr.__w_tup_set(tup, 1, intr.__w_rec_val(v, i));
            intr.__w_arr_push(wArr, tup);
          }
          return wArr;
        }
        return wArr;
      },

      reflect_elements: (v: unknown): unknown => {
        if (v === null || v === undefined || typeof v !== "object") return makeOption(undefined);
        const kind = intr.__w_tag_kind(v);
        if (kind === TAG_ARRAY) {
          const len = intr.__w_arr_len(v);
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(len, 1));
          for (let i = 0; i < len; i++) {
            intr.__w_arr_push(wArr, intr.__w_arr_get(v, i));
          }
          return makeOption(wArr);
        }
        if (kind === TAG_TUPLE) {
          const len = intr.__w_tup_len(v);
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(len, 1));
          for (let i = 0; i < len; i++) {
            intr.__w_arr_push(wArr, intr.__w_tup_get(v, i));
          }
          return makeOption(wArr);
        }
        if (kind === TAG_RANGE) {
          const r = new rt.SplRange(intr.__w_range_start(v), intr.__w_range_end(v), intr.__w_range_step(v));
          const items = r.to_array();
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(items.length, 1));
          for (const n of items) intr.__w_arr_push(wArr, intr.__w_box_f64(n));
          return makeOption(wArr);
        }
        if (kind === TAG_HOST && intr.__w_host_kind(v) === HOST_KIND_SET) {
          const jsSet = intr.__w_unbox_host(v) as rt.SplSet<unknown>;
          const items = jsSet.to_array();
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(items.length, 1));
          for (const it of items) intr.__w_arr_push(wArr, jsToWasm(it));
          return makeOption(wArr);
        }
        return makeOption(undefined);
      },

      reflect_map_entries: (v: unknown): unknown => {
        if (v === null || v === undefined || typeof v !== "object") return makeOption(undefined);
        if (intr.__w_tag_kind(v) === TAG_HOST && intr.__w_host_kind(v) === HOST_KIND_MAP) {
          const jsMap = intr.__w_unbox_host(v) as rt.SplMap<unknown, unknown>;
          const keys = jsMap.keys();
          const vals = jsMap.values();
          const wArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(keys.length, 1));
          for (let i = 0; i < keys.length; i++) {
            const tup = intr.__w_new_tuple(DESC_ID_OBJECT, 2);
            intr.__w_tup_set(tup, 0, jsToWasm(keys[i]));
            intr.__w_tup_set(tup, 1, jsToWasm(vals[i]));
            intr.__w_arr_push(wArr, tup);
          }
          return makeOption(wArr);
        }
        return makeOption(undefined);
      },

      reflect_enum_info: (v: unknown): unknown => {
        if (v === null || v === undefined || typeof v !== "object") return makeOption(undefined);
        if (intr.__w_tag_kind(v) !== TAG_ENUM) return makeOption(undefined);
        const tagId = intr.__w_enum_tag(v);
        const tagName = meta.enumTags[tagId] ?? "Unknown";
        const vlen = intr.__w_enum_vlen(v);
        const fklen = intr.__w_enum_fklen(v);
        let payloadKind = "unit";
        const valuesArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(vlen, 1));
        const fieldsArr = intr.__w_new_array(DESC_ID_OBJECT, Math.max(fklen, 1));
        if (fklen > 0) {
          payloadKind = "struct";
          for (let i = 0; i < fklen; i++) {
            const fname = meta.fieldNames[intr.__w_enum_fkget(v, i)] ?? `f${i}`;
            const tup = intr.__w_new_tuple(DESC_ID_OBJECT, 2);
            intr.__w_tup_set(tup, 0, intr.__w_box_host(HOST_KIND_STRING, fname));
            intr.__w_tup_set(tup, 1, intr.__w_enum_vget(v, i));
            intr.__w_arr_push(fieldsArr, tup);
          }
        } else if (vlen > 0) {
          payloadKind = "tuple";
          for (let i = 0; i < vlen; i++) {
            intr.__w_arr_push(valuesArr, intr.__w_enum_vget(v, i));
          }
        }
        const rec = intr.__w_new_record(DESC_ID_OBJECT, 4);
        const ensureFid = (name: string): number => {
          let fid = fieldIdByName.get(name);
          if (fid === undefined) {
            fid = meta.fieldNames.length;
            meta.fieldNames.push(name);
            fieldIdByName.set(name, fid);
          }
          return fid;
        };
        intr.__w_rec_set_entry(rec, 0, ensureFid("tag"), intr.__w_box_host(HOST_KIND_STRING, tagName));
        intr.__w_rec_set_entry(rec, 1, ensureFid("payload_kind"), intr.__w_box_host(HOST_KIND_STRING, payloadKind));
        intr.__w_rec_set_entry(rec, 2, ensureFid("values"), valuesArr);
        intr.__w_rec_set_entry(rec, 3, ensureFid("fields"), fieldsArr);
        return makeOption(rec);
      },

      to_js: (v: unknown): unknown => {
        return intr.__w_box_host(HOST_KIND_JSVALUE, rt.splToJs(wasmToJs(v)));
      },

      jsref_new: (v: unknown): unknown => {
        return intr.__w_box_host(HOST_KIND_JSREF, new rt.JsRef(wasmToJs(v)));
      },

      jsref_raw: (v: unknown): unknown => {
        const ref = wasmToJs(v) as rt.JsRef<unknown>;
        return intr.__w_box_host(HOST_KIND_JSVALUE, ref.raw);
      },

      // Runtime type matching for union/type patterns (`x: T`, `x is T`)
      runtime_matches: (v: unknown, descId: number): number => {
        const desc = descriptorsMap.get(descId) ?? rt.DESC_OBJECT;
        return rt.splRuntimeMatches(wasmToJs(v), desc) ? 1 : 0;
      },

      // Assertions
      assert_cond: (cond: number, msgId: number): void => {
        rt.splAssert(cond !== 0, msgId >= 0 ? meta.strings[msgId] : undefined);
      },

      assert_eq: (a: unknown, b: unknown): void => {
        rt.splAssertEq(wasmToJs(a), wasmToJs(b));
      },

      // Effects & with_effects
      with_effects_push: (parentFx: unknown, overridesRec: unknown): unknown => {
        const pfx = (parentFx as rt.SplEffectContext | null) ?? rt.createDefaultFx();
        const ov: Record<string, Record<string, unknown>> = {};
        const jRec = wasmToJs(overridesRec) as Record<string, Record<string, unknown>>;
        for (const [effName, handlers] of Object.entries(jRec)) {
          ov[effName] = handlers;
        }
        return { ...pfx, ...ov };
      },

      effect_call_sync: (fx: unknown, effId: number, methodId: number, argsArr: unknown): unknown => {
        const pfx = (fx as rt.SplEffectContext | null) ?? rt.createDefaultFx();
        const effName = meta.strings[effId];
        const methodName = meta.strings[methodId];
        const handler = rt.splRequireEffect<Record<string, (...a: unknown[]) => unknown>>(pfx, effName);
        const fn = handler[methodName];
        if (typeof fn !== "function") {
          throw new rt.SplTrap("UnmockedEffect", `Effect method '${effName}.${methodName}' is not provided`);
        }
        const jArgs = wasmToJs(argsArr) as unknown[];
        const wRes = jsToWasm(fn(...jArgs));
        const effEnsName = meta.effectEnsures?.[`${effName}.${methodName}`];
        if (effEnsName) {
          const checkFn = (intr as unknown as Record<string, unknown>)[effEnsName] as ((v: unknown) => number) | undefined;
          if (checkFn && checkFn(wRes) === 0) {
            throw new rt.SplTrap("ContractViolation", `Effect '${effName}.${methodName}' postcondition (ensures) violated by handler`);
          }
        }
        return wRes;
      },

      effect_call_async: (fx: unknown, effId: number, methodId: number, argsArr: unknown): unknown => {
        const pfx = (fx as rt.SplEffectContext | null) ?? rt.createDefaultFx();
        const effName = meta.strings[effId];
        const methodName = meta.strings[methodId];
        const handler = rt.splRequireEffect<Record<string, (...a: unknown[]) => unknown>>(pfx, effName);
        const fn = handler[methodName];
        if (typeof fn !== "function") {
          throw new rt.SplTrap("UnmockedEffect", `Effect method '${effName}.${methodName}' is not provided`);
        }
        const jArgs = wasmToJs(argsArr) as unknown[];
        const effEnsName = meta.effectEnsures?.[`${effName}.${methodName}`];
        const p = Promise.resolve()
          .then(() => fn(...jArgs))
          .then((res) => {
            const wRes = jsToWasm(res);
            if (effEnsName) {
              const checkFn = (intr as unknown as Record<string, unknown>)[effEnsName] as ((v: unknown) => number) | undefined;
              if (checkFn && checkFn(wRes) === 0) {
                throw new rt.SplTrap("ContractViolation", `Effect '${effName}.${methodName}' postcondition (ensures) violated by handler`);
              }
            }
            return wRes;
          });
        return intr.__w_box_host(HOST_KIND_PROMISE, p);
      },

      extern_call_sync: (fx: unknown, externIdx: number, argsArr: unknown): unknown => {
        const spec = meta.externFns[externIdx];
        const pfx = (fx as rt.SplEffectContext | null) ?? rt.createDefaultFx();
        const ffiTable = rt.splRequireEffect<Record<string, (...a: unknown[]) => unknown>>(pfx, "ffi");
        const fn = ffiTable[spec.jsName] ?? externHandlers[spec.jsName];
        const jArgs = (wasmToJs(argsArr) as unknown[]).map((a) => {
          if (rt.isEnumTag(a, "Option", "None")) return undefined;
          if (rt.isEnumTag(a, "Option", "Some")) return (a as { _values: unknown[] })._values[0];
          return a;
        });
        if (typeof fn !== "function") {
          return makeResultErr("FfiError", `Extern JS function '${spec.jsName}' is not bound`);
        }
        try {
          const out = fn(...jArgs);
          const retDesc = descriptorsMap.get(spec.retDescId) ?? rt.DESC_OBJECT;
          const validated = rt.splFromJs(retDesc, out === undefined ? null : out);
          if (rt.isEnumTag(validated, "Result", "Err")) return jsToWasm(validated, DESC_ID_RESULT);
          const wVal = jsToWasm((validated as unknown as { _values: unknown[] })._values[0], spec.retDescId);
          if (spec.ensuresFnName) {
            const checkFn = (intr as unknown as Record<string, unknown>)[spec.ensuresFnName] as ((v: unknown) => number) | undefined;
            if (checkFn && checkFn(wVal) === 0) {
              return makeResultErr("E_EXTERN_CONTRACT", `Extern function '${spec.name}' postcondition (ensures) violated`);
            }
          }
          return makeResultOk(wVal);
        } catch (err) {
          return makeResultErr("JsException", err instanceof Error ? err.message : String(err));
        }
      },

      extern_call_async: (fx: unknown, externIdx: number, argsArr: unknown): unknown => {
        const spec = meta.externFns[externIdx];
        const pfx = (fx as rt.SplEffectContext | null) ?? rt.createDefaultFx();
        const ffiTable = rt.splRequireEffect<Record<string, (...a: unknown[]) => unknown>>(pfx, "ffi_async");
        const fn = ffiTable[spec.jsName] ?? externHandlers[spec.jsName];
        const jArgs = (wasmToJs(argsArr) as unknown[]).map((a) => {
          if (rt.isEnumTag(a, "Option", "None")) return undefined;
          if (rt.isEnumTag(a, "Option", "Some")) return (a as { _values: unknown[] })._values[0];
          return a;
        });
        const p = (async () => {
          if (typeof fn !== "function") {
            return makeResultErr("FfiError", `Async extern JS function '${spec.jsName}' is not bound`);
          }
          try {
            const out = await fn(...jArgs);
            const retDesc = descriptorsMap.get(spec.retDescId) ?? rt.DESC_OBJECT;
            const validated = rt.splFromJs(retDesc, out === undefined ? null : out);
            if (rt.isEnumTag(validated, "Result", "Err")) return jsToWasm(validated, DESC_ID_RESULT);
            const wVal = jsToWasm((validated as unknown as { _values: unknown[] })._values[0], spec.retDescId);
            if (spec.ensuresFnName) {
              const checkFn = (intr as unknown as Record<string, unknown>)[spec.ensuresFnName] as ((v: unknown) => number) | undefined;
              if (checkFn && checkFn(wVal) === 0) {
                return makeResultErr("E_EXTERN_CONTRACT", `Async extern function '${spec.name}' postcondition (ensures) violated`);
              }
            }
            return makeResultOk(wVal);
          } catch (err) {
            return makeResultErr("JsException", err instanceof Error ? err.message : String(err));
          }
        })();
        return intr.__w_box_host(HOST_KIND_PROMISE, p);
      },

      // Zero-flag CPS Async Promise Trampoline
      promise_resolve: (wVal: unknown): unknown => {
        // If already a promise box, unwrap to avoid double-boxing
        if (wVal && intr.__w_tag_kind(wVal) === TAG_HOST && intr.__w_host_kind(wVal) === HOST_KIND_PROMISE) {
          return wVal;
        }
        return intr.__w_box_host(HOST_KIND_PROMISE, Promise.resolve(wVal));
      },

      promise_then: (wPromiseOrVal: unknown, wContClosure: unknown, fx: unknown): unknown => {
        let p: Promise<unknown>;
        if (
          wPromiseOrVal &&
          intr.__w_tag_kind(wPromiseOrVal) === TAG_HOST &&
          intr.__w_host_kind(wPromiseOrVal) === HOST_KIND_PROMISE
        ) {
          p = intr.__w_unbox_host(wPromiseOrVal) as Promise<unknown>;
        } else {
          p = Promise.resolve(wPromiseOrVal);
        }
        const nextP = p.then((resolvedWVal) => {
          const argArr = intr.__w_new_any_arr(1);
          intr.__w_any_arr_set(argArr, 0, resolvedWVal);
          const next = intr.__w_invoke_closure(wContClosure, argArr, fx);
          if (next && intr.__w_tag_kind(next) === TAG_HOST && intr.__w_host_kind(next) === HOST_KIND_PROMISE) {
            return intr.__w_unbox_host(next) as Promise<unknown>;
          }
          return next;
        });
        return intr.__w_box_host(HOST_KIND_PROMISE, nextP);
      },

      // Make Option helper (unused directly by codegen if inlined, handy for host calls)
      make_none: (): unknown => makeOption(undefined),
    },
  };

  const wasmInstantiate = WebAssembly.instantiate as unknown as (
    bytes: Uint8Array,
    imports: WebAssembly.Imports,
    compileOptions?: { builtins?: string[] }
  ) => Promise<WebAssembly.WebAssemblyInstantiatedSource>;

  const { instance } = await wasmInstantiate(wasmBytes, hostImports, {
    builtins: ["js-string"],
  });

  intr = instance.exports as unknown as WasmRawIntrinsics;

  // Build validated public JS exports (SPEC §8.1) and internal direct wrappers
  const wrapFn = (spec: WasmExportSpec, validateBoundary: boolean) => {
    const rawFn = instance.exports[spec.rawName] as (...a: unknown[]) => unknown;
    const paramDescs = spec.paramDescs.map((id) => descriptorsMap.get(id) ?? rt.DESC_OBJECT);

    const invokeCore = (jsArgs: unknown[], fx: rt.SplEffectContext) => {
      const wasmArgs: unknown[] = [];
      for (let i = 0; i < spec.paramKinds.length; i++) {
        const rawArg = jsArgs[i];
        const kind = spec.paramKinds[i];
        if (kind === "f64") {
          wasmArgs.push(rt.splNormNum(rawArg as number));
        } else if (kind === "i32") {
          wasmArgs.push(rawArg ? 1 : 0);
        } else {
          wasmArgs.push(jsToWasm(rawArg, spec.paramDescs[i]));
        }
      }
      if (!spec.isPure) {
        wasmArgs.push(fx);
      }
      const rtp = spec.reifiedTypeParamCount ?? 0;
      for (let i = 0; i < rtp; i++) {
        wasmArgs.push(DESC_ID_OBJECT);
      }
      const rawOut = rawFn(...wasmArgs);
      if (spec.isAsync) {
        const p =
          rawOut && intr.__w_tag_kind(rawOut) === TAG_HOST && intr.__w_host_kind(rawOut) === HOST_KIND_PROMISE
            ? (intr.__w_unbox_host(rawOut) as Promise<unknown>)
            : Promise.resolve(rawOut);
        return p.then((res) => {
          const jsRes = wasmToJs(res);
          return validateBoundary ? rt.splToJs(jsRes) : jsRes;
        });
      }
      let jsRes: unknown;
      if (spec.retKind === "f64") jsRes = rawOut as number;
      else if (spec.retKind === "i32") jsRes = (rawOut as number) !== 0;
      else jsRes = wasmToJs(rawOut);
      return validateBoundary ? rt.splToJs(jsRes) : jsRes;
    };

    if (!validateBoundary) {
      return (...args: unknown[]) => {
        const hasFx = args.length > spec.paramKinds.length;
        const fx = hasFx ? (args[spec.paramKinds.length] as rt.SplEffectContext) : (defaultFx ?? rt.createDefaultFx());
        return invokeCore(args.slice(0, spec.paramKinds.length), fx);
      };
    }

    return (...args: unknown[]) => {
      const validated = paramDescs.map((desc, idx) => {
        const res = rt.splFromJs(desc, args[idx]);
        if (rt.isEnumTag(res, "Result", "Err")) {
          const err = (res as unknown as { _values: Array<{ code?: string; message: string; path?: string }> })._values[0];
          throw new rt.SplFfiError(
            err.code ?? "TypeMismatch",
            `Invalid argument ${idx} for exported SPL function '${spec.name}': ${err.message}`,
            err.path ?? `$[${idx}]`
          );
        }
        return (res as unknown as { _values: unknown[] })._values[0];
      });
      if (spec.requiresFnName) {
        const reqFn = instance.exports[spec.requiresFnName] as ((...a: unknown[]) => number) | undefined;
        if (reqFn) {
          const reqArgs: unknown[] = [];
          for (let i = 0; i < spec.paramKinds.length; i++) {
            const rawArg = validated[i];
            const kind = spec.paramKinds[i];
            if (kind === "f64") reqArgs.push(rt.splNormNum(rawArg as number));
            else if (kind === "i32") reqArgs.push(rawArg ? 1 : 0);
            else reqArgs.push(jsToWasm(rawArg, spec.paramDescs[i]));
          }
          if (reqFn(...reqArgs) === 0) {
            throw new rt.SplFfiError("ContractViolation", `Precondition (requires) failed on exported function '${spec.name}'`);
          }
        }
      }
      return invokeCore(validated, defaultFx ?? rt.createDefaultFx());
    };
  };

  const exportsMap: Record<string, (...args: unknown[]) => unknown> = {};
  for (const exp of meta.exports) {
    exportsMap[exp.name] = wrapFn(exp, true);
  }

  const internalMap: Record<string, (...args: unknown[]) => unknown> = {};
  for (const fn of meta.internalFns) {
    internalMap[fn.name] = wrapFn(fn, false);
  }

  const tests = meta.tests.map((t) => ({
    name: t.name,
    isRootPkg: t.isRootPkg,
    run: async (fx: rt.SplEffectContext = rt.createDeniedTestFx()) => {
      const rawFn = instance.exports[t.rawName] as (fx: rt.SplEffectContext) => unknown;
      const out = rawFn(fx);
      if (t.isAsync || (out && intr.__w_tag_kind(out) === TAG_HOST && intr.__w_host_kind(out) === HOST_KIND_PROMISE)) {
        const p =
          out && intr.__w_tag_kind(out) === TAG_HOST && intr.__w_host_kind(out) === HOST_KIND_PROMISE
            ? (intr.__w_unbox_host(out) as Promise<unknown>)
            : Promise.resolve(out);
        return wasmToJs(await p);
      }
      return wasmToJs(out);
    },
  }));

  const descriptorsByName: Record<string, rt.TypeDescriptor> = {};
  for (const d of meta.descriptors) {
    if (d.kind === "struct" || d.kind === "enum") {
      const desc = descriptorsMap.get(d.id);
      if (desc) descriptorsByName[d.name] = desc;
    }
  }

  return {
    exports: exportsMap,
    internal: internalMap,
    descriptors: descriptorsByName,
    tests,
    wasmInstance: instance,
    wasmExports: instance.exports as Record<string, unknown>,
  };
}
