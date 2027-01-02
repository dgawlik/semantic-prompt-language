// SPL v6 Native WebAssembly (WasmGC) Compiler Backend
// Compiles CheckedProgram directly to WasmGC `.wasm` binary + `.wasm.mjs` ESM host loader
// + `.d.ts` + `.effects.json` (zero intermediate JS compilation of SPL code).

import {
  BinaryOp,
  BlockExpr,
  Expr,
  FnDecl,
  MatchArm,
  Pattern,
  Stmt,
  StructDecl,
  TypeAst,
} from "./ast.js";
import { CheckedProgram } from "./checker.js";
import { CompileOptions, EffectManifestEntry, compileProgram } from "./codegen.js";
import {
  HT_ANY,
  HT_EXTERN,
  SubTypeDef,
  VT_ANY,
  VT_EXTERN,
  VT_F64,
  VT_I32,
  VT_REF_EXTERN,
  ValType,
  WasmFuncBuilder,
  WasmModuleBuilder,
  encodeUleb128,
  vtRef,
} from "./wasm_emit.js";
import { FnWasmPlan, StructLayout, WasmProgramPlan, analyzeCapturedMutableVars } from "./wasm_ir.js";
import {
  DESC_ID_NULL,
  DESC_ID_OBJECT,
  DESC_ID_OPTION,
  DESC_ID_ORDERING,
  DESC_ID_RANGE,
  DESC_ID_RESULT,
  HOST_KIND_BIGINT,
  HOST_KIND_MAP,
  HOST_KIND_PROMISE,
  HOST_KIND_SET,
  HOST_KIND_STRING,
  HOST_KIND_TYPEINFO,
  LoadedWasmSplModule,
  TAG_ARRAY,
  TAG_BOOL,
  TAG_CLOSURE,
  TAG_ENUM,
  TAG_F64,
  TAG_HOST,
  TAG_NULL,
  TAG_RANGE,
  TAG_RECORD,
  TAG_STRUCT,
  TAG_TUPLE,
  WasmModuleMeta,
  WasmScalarKind,
  instantiateSplWasm,
} from "./wasm_runtime.js";

export interface WasmCompileOutput {
  wasm: Uint8Array;
  loaderJs: string;
  dts: string;
  effectsManifest: Record<string, EffectManifestEntry>;
  meta: WasmModuleMeta;
}

interface CoreTypeIds {
  anyArr: number;
  i32Arr: number;
  boxF64: number;
  boxBool: number;
  boxNull: number;
  boxHost: number;
  cell: number;
  splArray: number;
  splTuple: number;
  splRecord: number;
  splEnum: number;
  closureFn: number;
  splClosure: number;
  structBase: number;
  splRange: number;
}

interface HostImports {
  jsStrConcat: number;
  jsStrEquals: number;
  jsStrLength: number;
  trap: number;
  strConst: number;
  bigintConst: number;
  f64Rem: number;
  f64Pow: number;
  f64Round: number;
  checkedNum: number;
  polyBinop: number;
  polyEqI32: number;
  polyCmpI32: number;
  polyUnop: number;
  strMethod: number;
  toString: number;
  convTo: number;
  convTryTo: number;
  mapNew: number;
  mapOp: number;
  setNew: number;
  setOp: number;
  collToArray: number;
  jsonParse: number;
  jsonStringify: number;
  metaOf: number;
  metaById: number;
  typeNameOf: number;
  typeInfoGetField: number;
  typeInfoConstruct: number;
  fromJs: number;
  materialize: number;
  refEq: number;
  reflectGetField: number;
  reflectFieldEntries: number;
  reflectElements: number;
  reflectMapEntries: number;
  reflectEnumInfo: number;
  toJs: number;
  jsRefNew: number;
  jsRefRaw: number;
  runtimeMatches: number;
  assertCond: number;
  assertEq: number;
  withEffectsPush: number;
  effectCallSync: number;
  effectCallAsync: number;
  externCallSync: number;
  externCallAsync: number;
  promiseResolve: number;
  promiseThen: number;
}

interface HelperFns {
  checkFinite: number;
  f64Div: number;
  arrPush: number;
  arrPop: number;
  arrGetOpt: number;
  arrSetRes: number;
  rangeNew: number;
  rangeLen: number;
  toIter: number;
  iterToArray: number;
  arrMapSync: number;
  arrFilterSync: number;
  arrMapAsync: number;
  arrFilterAsync: number;
  iterReduceSync: number;
  iterReduceAsync: number;
  getField: number;
  setField: number;
  newStructByDesc: number;
  invokeClosure: number;
  emitToIterBody: (iterableDispatchIdx: number | undefined) => void;
}

interface LocalBinding {
  idx: number;
  kind: WasmScalarKind;
  boxedCell: boolean;
  structName?: string;
}

interface LoopTarget {
  breakDepth: number;
  continueDepth: number;
}

interface FnEmitCtx {
  b: WasmFuncBuilder;
  scopes: Array<Map<string, LocalBinding>>;
  fxLocalIdx: number | null;
  retKind: WasmScalarKind;
  isAsync: boolean;
  capturedMutableVars: Set<string>;
  blockDepth: number;
  loopStack: LoopTarget[];
  /** Temporary reusable locals for boxing/unboxing and short-lived expressions */
  tmpAny: number;
  tmpF64: number;
  tmpI32: number;
  tmpAny2: number;
  tmpI32_2: number;
  typeParamNames: Set<string>;
  typeParamLocals: Map<string, number>;
  selfStructName?: string;
}

function scalarToValType(k: WasmScalarKind): ValType {
  if (k === "f64") return VT_F64;
  if (k === "i32") return VT_I32;
  return VT_ANY;
}

export function compileWasmProgram(
  checked: CheckedProgram,
  options: CompileOptions = {}
): WasmCompileOutput {
  const runtimeImport = options.runtimeImport ?? "spl-lang/wasm-runtime";
  const plan = new WasmProgramPlan(checked);

  // Reuse existing .d.ts & effectsManifest generation for 100% parity
  const jsRefOut = compileProgram(checked, { runtimeImport: "spl-lang/runtime" });

  // Propagate `isPure = false` across call graph so pure functions never call fx-requiring functions
  let changed = true;
  while (changed) {
    changed = false;
    for (const [, fp] of plan.fnPlans) {
      if (!fp.isPure || !fp.decl) continue;
      if (callsNonPureFn(fp.decl.body, plan)) {
        fp.isPure = false;
        changed = true;
      }
    }
  }

  const mod = new WasmModuleBuilder();

  // --- 1. Canonical WasmGC `rec` Type Group ---
  // Reserve indices 0..13 for core types + one concrete final subtype per nominal struct
  const recDefs: SubTypeDef[] = [
    /* 0  $AnyArr        */ { comp: { kind: "array", elem: VT_ANY, mutable: true } },
    /* 1  $I32Arr        */ { comp: { kind: "array", elem: VT_I32, mutable: true } },
    /* 2  $BoxF64        */ { comp: { kind: "struct", fields: [{ type: VT_F64, mutable: false }] } },
    /* 3  $BoxBool       */ { comp: { kind: "struct", fields: [{ type: VT_I32, mutable: false }] } },
    /* 4  $BoxNull       */ { comp: { kind: "struct", fields: [] } },
    /* 5  $BoxHost       */ {
      comp: {
        kind: "struct",
        fields: [
          { type: VT_I32, mutable: false },
          { type: VT_EXTERN, mutable: false },
        ],
      },
    },
    /* 6  $Cell          */ { comp: { kind: "struct", fields: [{ type: VT_ANY, mutable: true }] } },
    /* 7  $SplArray      */ {
      comp: {
        kind: "struct",
        fields: [
          { type: VT_I32, mutable: false },
          { type: VT_I32, mutable: true },
          { type: vtRef(0), mutable: true },
        ],
      },
    },
    /* 8  $SplTuple      */ {
      comp: {
        kind: "struct",
        fields: [
          { type: VT_I32, mutable: false },
          { type: vtRef(0), mutable: false },
        ],
      },
    },
    /* 9  $SplRecord     */ {
      comp: {
        kind: "struct",
        fields: [
          { type: VT_I32, mutable: false },
          { type: vtRef(1), mutable: false },
          { type: vtRef(0), mutable: false },
        ],
      },
    },
    /* 10 $SplEnum       */ {
      comp: {
        kind: "struct",
        fields: [
          { type: VT_I32, mutable: false },
          { type: VT_I32, mutable: false },
          { type: vtRef(0), mutable: false },
          { type: vtRef(1), mutable: false },
        ],
      },
    },
    /* 11 $ClosureFn     */ {
      comp: {
        kind: "func",
        params: [vtRef(0), vtRef(0), VT_EXTERN],
        results: [VT_ANY],
      },
    },
    /* 12 $SplClosure    */ {
      comp: {
        kind: "struct",
        fields: [
          { type: vtRef(11), mutable: false },
          { type: vtRef(0), mutable: false },
          { type: VT_I32, mutable: false },
        ],
      },
    },
    /* 13 $SplStructBase */ {
      final: false,
      supers: [],
      comp: {
        kind: "struct",
        fields: [{ type: VT_I32, mutable: false }],
      },
    },
    /* 14 $SplRange      */ {
      comp: {
        kind: "struct",
        fields: [
          { type: VT_F64, mutable: false },
          { type: VT_F64, mutable: false },
          { type: VT_F64, mutable: false },
        ],
      },
    },
  ];

  // Append one concrete final subtype per user nominal struct
  for (const layout of plan.structLayoutList) {
    const typeIdx = recDefs.length;
    layout.typeIdx = typeIdx;
    recDefs.push({
      final: true,
      supers: [13],
      comp: {
        kind: "struct",
        fields: [
          { type: VT_I32, mutable: false }, // slot 0: $desc_id
          ...layout.fields.map((f) => ({
            type: scalarToValType(f.scalarKind),
            mutable: true,
          })),
        ],
      },
    });
  }

  mod.addRecGroup(recDefs);

  const T: CoreTypeIds = {
    anyArr: 0,
    i32Arr: 1,
    boxF64: 2,
    boxBool: 3,
    boxNull: 4,
    boxHost: 5,
    cell: 6,
    splArray: 7,
    splTuple: 8,
    splRecord: 9,
    splEnum: 10,
    closureFn: 11,
    splClosure: 12,
    structBase: 13,
    splRange: 14,
  };

  // --- 2. Host Imports (`wasm:js-string` + `env.*`) ---
  const H: HostImports = {
    jsStrConcat: mod.addImportFunc("wasm:js-string", "concat", [VT_EXTERN, VT_EXTERN], [VT_REF_EXTERN]),
    jsStrEquals: mod.addImportFunc("wasm:js-string", "equals", [VT_EXTERN, VT_EXTERN], [VT_I32]),
    jsStrLength: mod.addImportFunc("wasm:js-string", "length", [VT_EXTERN], [VT_I32]),
    trap: mod.addImportFunc("env", "trap", [VT_I32, VT_I32], []),
    strConst: mod.addImportFunc("env", "str_const", [VT_I32], [VT_EXTERN]),
    bigintConst: mod.addImportFunc("env", "bigint_const", [VT_I32], [VT_EXTERN]),
    f64Rem: mod.addImportFunc("env", "f64_rem", [VT_F64, VT_F64], [VT_F64]),
    f64Pow: mod.addImportFunc("env", "f64_pow", [VT_F64, VT_F64], [VT_F64]),
    f64Round: mod.addImportFunc("env", "f64_round", [VT_F64], [VT_F64]),
    checkedNum: mod.addImportFunc("env", "checked_num", [VT_I32, VT_F64, VT_F64], [VT_ANY]),
    polyBinop: mod.addImportFunc("env", "poly_binop", [VT_I32, VT_ANY, VT_ANY], [VT_ANY]),
    polyEqI32: mod.addImportFunc("env", "poly_eq_i32", [VT_ANY, VT_ANY], [VT_I32]),
    polyCmpI32: mod.addImportFunc("env", "poly_cmp_i32", [VT_ANY, VT_ANY], [VT_I32]),
    polyUnop: mod.addImportFunc("env", "poly_unop", [VT_I32, VT_ANY], [VT_ANY]),
    strMethod: mod.addImportFunc("env", "str_method", [VT_I32, VT_EXTERN, VT_ANY], [VT_ANY]),
    toString: mod.addImportFunc("env", "to_string", [VT_ANY], [VT_EXTERN]),
    convTo: mod.addImportFunc("env", "conv_to", [VT_ANY, VT_I32], [VT_ANY]),
    convTryTo: mod.addImportFunc("env", "conv_try_to", [VT_ANY, VT_I32], [VT_ANY]),
    mapNew: mod.addImportFunc("env", "map_new", [], [VT_EXTERN]),
    mapOp: mod.addImportFunc("env", "map_op", [VT_I32, VT_EXTERN, VT_ANY, VT_ANY], [VT_ANY]),
    setNew: mod.addImportFunc("env", "set_new", [], [VT_EXTERN]),
    setOp: mod.addImportFunc("env", "set_op", [VT_I32, VT_EXTERN, VT_ANY], [VT_ANY]),
    collToArray: mod.addImportFunc("env", "coll_to_array", [VT_I32, VT_EXTERN], [VT_ANY]),
    jsonParse: mod.addImportFunc("env", "json_parse", [VT_EXTERN], [VT_ANY]),
    jsonStringify: mod.addImportFunc("env", "json_stringify", [VT_ANY], [VT_ANY]),
    metaOf: mod.addImportFunc("env", "meta_of", [VT_ANY], [VT_ANY]),
    metaById: mod.addImportFunc("env", "meta_by_id", [VT_I32], [VT_ANY]),
    typeNameOf: mod.addImportFunc("env", "type_name_of", [VT_ANY], [VT_EXTERN]),
    typeInfoGetField: mod.addImportFunc("env", "typeinfo_get_field", [VT_EXTERN, VT_I32], [VT_ANY]),
    typeInfoConstruct: mod.addImportFunc("env", "typeinfo_construct", [VT_EXTERN, VT_ANY], [VT_ANY]),
    fromJs: mod.addImportFunc("env", "from_js", [VT_I32, VT_ANY], [VT_ANY]),
    materialize: mod.addImportFunc("env", "materialize", [VT_I32, VT_ANY], [VT_ANY]),
    refEq: mod.addImportFunc("env", "ref_eq", [VT_ANY, VT_ANY], [VT_I32]),
    reflectGetField: mod.addImportFunc("env", "reflect_get_field", [VT_ANY, VT_EXTERN], [VT_ANY]),
    reflectFieldEntries: mod.addImportFunc("env", "reflect_field_entries", [VT_ANY], [VT_ANY]),
    reflectElements: mod.addImportFunc("env", "reflect_elements", [VT_ANY], [VT_ANY]),
    reflectMapEntries: mod.addImportFunc("env", "reflect_map_entries", [VT_ANY], [VT_ANY]),
    reflectEnumInfo: mod.addImportFunc("env", "reflect_enum_info", [VT_ANY], [VT_ANY]),
    toJs: mod.addImportFunc("env", "to_js", [VT_ANY], [VT_ANY]),
    jsRefNew: mod.addImportFunc("env", "jsref_new", [VT_ANY], [VT_ANY]),
    jsRefRaw: mod.addImportFunc("env", "jsref_raw", [VT_ANY], [VT_ANY]),
    runtimeMatches: mod.addImportFunc("env", "runtime_matches", [VT_ANY, VT_I32], [VT_I32]),
    assertCond: mod.addImportFunc("env", "assert_cond", [VT_I32, VT_I32], []),
    assertEq: mod.addImportFunc("env", "assert_eq", [VT_ANY, VT_ANY], []),
    withEffectsPush: mod.addImportFunc("env", "with_effects_push", [VT_EXTERN, VT_ANY], [VT_EXTERN]),
    effectCallSync: mod.addImportFunc("env", "effect_call_sync", [VT_EXTERN, VT_I32, VT_I32, VT_ANY], [VT_ANY]),
    effectCallAsync: mod.addImportFunc("env", "effect_call_async", [VT_EXTERN, VT_I32, VT_I32, VT_ANY], [VT_ANY]),
    externCallSync: mod.addImportFunc("env", "extern_call_sync", [VT_EXTERN, VT_I32, VT_ANY], [VT_ANY]),
    externCallAsync: mod.addImportFunc("env", "extern_call_async", [VT_EXTERN, VT_I32, VT_ANY], [VT_ANY]),
    promiseResolve: mod.addImportFunc("env", "promise_resolve", [VT_ANY], [VT_ANY]),
    promiseThen: mod.addImportFunc("env", "promise_then", [VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]),
  };

  // --- 3. Singleton Globals (`$SPL_NULL`, `$EMPTY_ANY_ARR`, `$EMPTY_I32_ARR`) ---
  const gNull = mod.addGlobal(vtRef(T.boxNull), false, [0xfb, 0x00, ...encodeUleb128(T.boxNull)]);
  const gEmptyAnyArr = mod.addGlobal(vtRef(T.anyArr), false, [0xfb, 0x08, ...encodeUleb128(T.anyArr), 0]);
  const gEmptyI32Arr = mod.addGlobal(vtRef(T.i32Arr), false, [0xfb, 0x08, ...encodeUleb128(T.i32Arr), 0]);

  // Pre-intern common trap codes & messages
  const TRAP_NON_FINITE_CODE = plan.internString("NonFiniteNumber");
  const TRAP_NON_FINITE_MSG = plan.internString("Non-finite number (NaN or Infinity) is forbidden in SPL v6");
  const TRAP_DIV_ZERO_CODE = plan.internString("DivisionByZero");
  const TRAP_DIV_ZERO_MSG = plan.internString("Division by zero");
  const TRAP_BOUNDS_CODE = plan.internString("BoundsError");
  const TRAP_BOUNDS_MSG = plan.internString("Array index out of bounds");
  const TRAP_FIELD_CODE = plan.internString("FieldError");
  const TRAP_FIELD_MSG = plan.internString("Unknown field on closed object shape");
  const TRAP_MATCH_CODE = plan.internString("InternalInvariant");
  const TRAP_MATCH_MSG = plan.internString("Non-exhaustive match at runtime");
  const TRAP_CALL_CODE = plan.internString("TypeError");
  const TRAP_CALL_MSG = plan.internString("Value is not callable");
  const TRAP_CONTRACT_CODE = plan.internString("ContractViolation");
  const TRAP_CONTRACT_MSG = plan.internString("Struct invariant violated upon construction");

  // --- 4. Core WasmGC Runtime Helper Functions ---
  const helpers = emitCoreHelpers(mod, T, H, plan, {
    gNull,
    gEmptyAnyArr,
    gEmptyI32Arr,
    TRAP_NON_FINITE_CODE,
    TRAP_NON_FINITE_MSG,
    TRAP_DIV_ZERO_CODE,
    TRAP_DIV_ZERO_MSG,
    TRAP_BOUNDS_CODE,
    TRAP_BOUNDS_MSG,
    TRAP_FIELD_CODE,
    TRAP_FIELD_MSG,
    TRAP_CALL_CODE,
    TRAP_CALL_MSG,
  });

  // Export host marshaling intrinsics `__w_*` used by `src/wasm_runtime.ts`
  emitHostMarshalingIntrinsics(mod, T, helpers, gNull);

  // --- 5. Reserve Function Slots for All SPL Functions, Methods, Trait Impls & Tests ---
  const fnIdxByName = new Map<string, number>();
  const fnBodyByName = new Map<string, WasmFuncBuilder>();

  for (const [name, fp] of plan.fnPlans) {
    const params: ValType[] = fp.paramKinds.map(scalarToValType);
    if (!fp.isPure) params.push(VT_EXTERN);
    for (let i = 0; i < fp.reifiedTypeParams.length; i++) {
      params.push(VT_I32);
    }
    const res: ValType[] = [scalarToValType(fp.retKind)];
    const { fnIdx, body } = mod.addFunc(params, res);
    fnIdxByName.set(name, fnIdx);
    fnBodyByName.set(name, body);
    mod.exportFunc(fp.rawName, fnIdx);
  }

  // Inherent methods: uniform `(self: anyref, args: (ref $AnyArr), fx: externref) -> anyref`
  const inherentFnIdx = new Map<string, number>();
  const inherentDecls: Array<{ key: string; typeName: string; method: FnDecl; body: WasmFuncBuilder }> = [];
  for (const [typeName, methods] of checked.inherentMethods) {
    for (const [mName, decl] of methods) {
      const key = `${typeName}__${mName}`;
      const { fnIdx, body } = mod.addFunc([VT_ANY, vtRef(T.anyArr), VT_EXTERN], [VT_ANY]);
      inherentFnIdx.set(key, fnIdx);
      inherentDecls.push({ key, typeName, method: decl, body });
    }
  }

  // Trait impl methods: uniform `(self: anyref, args: (ref $AnyArr), fx: externref) -> anyref`
  const traitImplFnIdx = new Map<string, number>();
  const traitImplDecls: Array<{
    key: string;
    traitName: string;
    targetName: string;
    method: FnDecl;
    body: WasmFuncBuilder;
  }> = [];
  for (const ti of checked.traitImpls) {
    for (const m of ti.impl.methods) {
      const key = `${ti.traitName}::${ti.targetName}::${m.name}`;
      const { fnIdx, body } = mod.addFunc([VT_ANY, vtRef(T.anyArr), VT_EXTERN], [VT_ANY]);
      traitImplFnIdx.set(key, fnIdx);
      traitImplDecls.push({ key, traitName: ti.traitName, targetName: ti.targetName, method: m, body });
    }
  }

  // Trait runtime dispatchers (one per trait method across all declared traits)
  const traitDispatchFnIdx = new Map<string, number>();
  const traitMethodsToDispatch = new Set<string>();
  for (const ti of checked.traitImpls) {
    for (const m of ti.impl.methods) {
      traitMethodsToDispatch.add(`${ti.traitName}::${m.name}`);
    }
  }
  for (const [tName, tDecl] of checked.traits) {
    for (const m of tDecl.methods) {
      traitMethodsToDispatch.add(`${tName}::${m.name}`);
    }
  }
  for (const key of traitMethodsToDispatch) {
    const { fnIdx, body } = mod.addFunc([VT_ANY, vtRef(T.anyArr), VT_EXTERN], [VT_ANY]);
    traitDispatchFnIdx.set(key, fnIdx);
    const [traitName, methodName] = key.split("::");
    emitTraitDispatcher(mod, body, T, H, plan, traitName, methodName, traitImplFnIdx);
  }
  // Finalize `$to_iter` now that `Iterable::iter` trait dispatcher (if any) is registered
  helpers.emitToIterBody(traitDispatchFnIdx.get("Iterable::iter"));

  // Test functions: `(fx: externref) -> anyref`
  const testSpecs: WasmModuleMeta["tests"] = [];
  const testBuilders: Array<{ idx: number; name: string; isAsync: boolean; body: WasmFuncBuilder; ast: BlockExpr }> = [];
  checked.tests.forEach((t, i) => {
    const rawName = `__spl_test_${i}`;
    const isAsync = plan.isAsyncExpr(t.body);
    const { fnIdx, body } = mod.addFunc([VT_EXTERN], [VT_ANY]);
    mod.exportFunc(rawName, fnIdx);
    testSpecs.push({ name: t.name, rawName, isAsync });
    testBuilders.push({ idx: i, name: t.name, isAsync, body, ast: t.body });
  });

  // Helper to create a closure wrapper around a named top-level SPL function (when used as a first-class value!)
  const fnClosureWrapperCache = new Map<string, number>();
  const getFnClosureWrapper = (fnName: string): { fnIdx: number; isAsync: boolean } => {
    const fp = plan.fnPlans.get(fnName)!;
    const cached = fnClosureWrapperCache.get(fnName);
    if (cached !== undefined) return { fnIdx: cached, isAsync: fp.isAsync };
    const { fnIdx, body } = mod.addFuncWithType(T.closureFn, 3); // (env, args, fx) -> anyref
    mod.declareFuncRef(fnIdx);
    fnClosureWrapperCache.set(fnName, fnIdx);

    // Unpack args[i] according to fp.paramKinds
    for (let i = 0; i < fp.paramKinds.length; i++) {
      body.localGet(1).i32Const(i).arrayGet(T.anyArr);
      emitCoerce(body, T, "any", fp.paramKinds[i]);
    }
    if (!fp.isPure) {
      body.localGet(2); // fx
    }
    for (let i = 0; i < fp.reifiedTypeParams.length; i++) {
      body.i32Const(DESC_ID_OBJECT);
    }
    body.call(fnIdxByName.get(fnName)!);
    emitCoerce(body, T, fp.retKind, "any");
    return { fnIdx, isAsync: fp.isAsync };
  };

  // Pre-declare struct invariant check functions: `__inv_<name>(self: anyref) -> i32`
  const structInvFnIdx = new Map<string, number>();
  const structInvBuilders: Array<{ name: string; decl: StructDecl; body: WasmFuncBuilder }> = [];
  for (const [sName, sDecl] of checked.structs) {
    if (!sDecl.invariants || sDecl.invariants.length === 0) continue;
    const { fnIdx, body } = mod.addFunc([VT_ANY], [VT_I32]);
    mod.exportFunc(`__inv_${sName}`, fnIdx);
    structInvFnIdx.set(sName, fnIdx);
    structInvBuilders.push({ name: sName, decl: sDecl, body });
  }

  // Pre-declare pub fn `requires` boundary check functions: `__req_<fn>(...params) -> i32`
  const fnReqExportName = new Map<string, string>();
  const fnReqBuilders: Array<{ name: string; fp: FnWasmPlan; body: WasmFuncBuilder }> = [];
  for (const [name, fp] of plan.fnPlans) {
    if (!fp.isPub || !fp.decl?.contracts || fp.decl.contracts.requires.length === 0) continue;
    const reqParamTypes = fp.paramKinds.map(scalarToValType);
    const { fnIdx, body } = mod.addFunc(reqParamTypes, [VT_I32]);
    const reqExport = `__req_${name}`;
    mod.exportFunc(reqExport, fnIdx);
    fnReqExportName.set(name, reqExport);
    fnReqBuilders.push({ name, fp, body });
  }

  // Pre-declare extern fn & effect `ensures` runtime boundary check functions
  const extEnsExportName = new Map<string, string>();
  const extEnsBuilders: Array<{ name: string; clauses: NonNullable<import("./ast.js").ContractClausesAst["ensures"]>; body: WasmFuncBuilder }> = [];
  for (const [eName, ext] of checked.externs) {
    if (!ext.contracts?.ensures.length) continue;
    const { fnIdx, body } = mod.addFunc([VT_ANY], [VT_I32]);
    const expName = `__ext_ens_${eName}`;
    mod.exportFunc(expName, fnIdx);
    extEnsExportName.set(eName, expName);
    extEnsBuilders.push({ name: eName, clauses: ext.contracts.ensures, body });
  }
  const effEnsMap: Record<string, string> = {};
  const effEnsBuilders: Array<{ key: string; clauses: NonNullable<import("./ast.js").ContractClausesAst["ensures"]>; body: WasmFuncBuilder }> = [];
  for (const [effName, effInfo] of checked.effects) {
    if (!effInfo.decl) continue;
    for (const m of effInfo.decl.methods) {
      if (!m.contracts?.ensures.length) continue;
      const { fnIdx, body } = mod.addFunc([VT_ANY], [VT_I32]);
      const expName = `__eff_ens_${effName}_${m.name}`;
      mod.exportFunc(expName, fnIdx);
      effEnsMap[`${effName}.${m.name}`] = expName;
      effEnsBuilders.push({ key: `${effName}.${m.name}`, clauses: m.contracts.ensures, body });
    }
  }

  // --- 6. Emit Function Bodies ---
  const compilerCtx: EmitterShared = {
    mod,
    plan,
    checked,
    T,
    H,
    helpers,
    gNull,
    gEmptyAnyArr,
    gEmptyI32Arr,
    fnIdxByName,
    inherentFnIdx,
    traitImplFnIdx,
    traitDispatchFnIdx,
    structInvFnIdx,
    getFnClosureWrapper,
    TRAP_MATCH_CODE,
    TRAP_MATCH_MSG,
    TRAP_CALL_CODE,
    TRAP_CALL_MSG,
    TRAP_CONTRACT_CODE,
    TRAP_CONTRACT_MSG,
  };

  // Emit struct invariant check functions
  for (const { name: sName, decl: sDecl, body: ib } of structInvBuilders) {
    const ictx = createFnEmitCtx(ib, null, "i32", false, new Set(), new Set(sDecl.typeParams.map((tp) => tp.name)), sName);
    ictx.scopes[0].set("self", { idx: 0, kind: "any", boxedCell: false, structName: sName });
    const okLoc = ib.addLocal(VT_I32);
    ib.i32Const(1).localSet(okLoc);
    for (const inv of sDecl.invariants!) {
      ib.localGet(okLoc).if_([0x40]);
      emitExpr(compilerCtx, ictx, inv.expr, "i32");
      ib.localSet(okLoc).end();
    }
    ib.localGet(okLoc);
  }

  // Emit pub fn `requires` boundary check functions
  for (const { name, fp, body: rb } of fnReqBuilders) {
    const rctx = createFnEmitCtx(rb, null, "i32", false, new Set(), new Set(fp.decl!.typeParams.map((tp) => tp.name)));
    fp.paramNames.forEach((pName, i) => {
      const structName = getStructNameFromTy(plan.resolveTy(checked.functions.get(name)?.params[i]?.type));
      rctx.scopes[0].set(pName, { idx: i, kind: fp.paramKinds[i], boxedCell: false, structName });
    });
    const okLoc = rb.addLocal(VT_I32);
    rb.i32Const(1).localSet(okLoc);
    for (const req of fp.decl!.contracts!.requires) {
      rb.localGet(okLoc).if_([0x40]);
      emitExpr(compilerCtx, rctx, req.expr, "i32");
      rb.localSet(okLoc).end();
    }
    rb.localGet(okLoc);
  }

  // Emit extern fn & effect `ensures` runtime check functions
  for (const { clauses, body: eb } of [...extEnsBuilders, ...effEnsBuilders]) {
    const ectx = createFnEmitCtx(eb, null, "i32", false, new Set(), new Set());
    const okLoc = eb.addLocal(VT_I32);
    eb.i32Const(1).localSet(okLoc);
    for (const en of clauses) {
      ectx.scopes[0].set(en.binder ?? "result", { idx: 0, kind: "any", boxedCell: false });
      eb.localGet(okLoc).if_([0x40]);
      emitExpr(compilerCtx, ectx, en.expr, "i32");
      eb.localSet(okLoc).end();
    }
    eb.localGet(okLoc);
  }

  // Emit all top-level SPL functions
  for (const [name, fp] of plan.fnPlans) {
    if (!fp.decl) continue;
    const b = fnBodyByName.get(name)!;
    const fxLocalIdx = fp.isPure ? null : fp.paramNames.length;
    const typeParamLocals = new Map<string, number>();
    const tpBase = fp.paramNames.length + (fp.isPure ? 0 : 1);
    fp.reifiedTypeParams.forEach((tp, idx) => {
      typeParamLocals.set(tp, tpBase + idx);
    });
    const fctx = createFnEmitCtx(
      b,
      fxLocalIdx,
      fp.retKind,
      fp.isAsync,
      fp.capturedMutableVars,
      new Set(fp.decl.typeParams.map((tp) => tp.name)),
      undefined,
      typeParamLocals
    );

    // Bind parameters (box into `$Cell` if captured & mutated!)
    fp.paramNames.forEach((pName, i) => {
      const kind = fp.paramKinds[i];
      const structName = getStructNameFromTy(plan.resolveTy(checked.functions.get(name)?.params[i]?.type));
      if (fp.capturedMutableVars.has(pName)) {
        const cellLoc = b.addLocal(vtRef(T.cell));
        b.localGet(i);
        emitCoerce(b, T, kind, "any");
        b.structNew(T.cell).localSet(cellLoc);
        fctx.scopes[0].set(pName, { idx: cellLoc, kind: "any", boxedCell: true, structName });
      } else {
        fctx.scopes[0].set(pName, { idx: i, kind, boxedCell: false, structName });
      }
    });

    if (fp.isAsync) {
      emitAsyncBlockTail(compilerCtx, fctx, fp.decl.body);
    } else {
      emitBlock(compilerCtx, fctx, fp.decl.body, fp.retKind);
    }
  }

  // Emit inherent method bodies
  for (const entry of inherentDecls) {
    const { typeName, method, body: b } = entry;
    const captured = analyzeCapturedMutableVars(method.params.map((p) => p.name), method.body);
    const fctx = createFnEmitCtx(b, 2, "any", plan.isAsyncExpr(method.body), captured, new Set(method.typeParams.map((tp) => tp.name)), typeName);
    let argOffset = 0;
    if (method.hasSelf) {
      fctx.scopes[0].set("self", { idx: 0, kind: "any", boxedCell: false, structName: typeName });
    }
    for (const p of method.params) {
      if (captured.has(p.name)) {
        const cellLoc = b.addLocal(vtRef(T.cell, true));
        b.localGet(1).i32Const(argOffset++).arrayGet(T.anyArr).structNew(T.cell).localSet(cellLoc);
        fctx.scopes[0].set(p.name, { idx: cellLoc, kind: "any", boxedCell: true });
      } else {
        const loc = b.addLocal(VT_ANY);
        b.localGet(1).i32Const(argOffset++).arrayGet(T.anyArr).localSet(loc);
        fctx.scopes[0].set(p.name, { idx: loc, kind: "any", boxedCell: false });
      }
    }
    if (fctx.isAsync) {
      emitAsyncBlockTail(compilerCtx, fctx, method.body);
    } else {
      emitBlock(compilerCtx, fctx, method.body, "any");
    }
  }

  // Emit trait impl method bodies
  for (const entry of traitImplDecls) {
    const { targetName, method, body: b } = entry;
    const captured = analyzeCapturedMutableVars(method.params.map((p) => p.name), method.body);
    const fctx = createFnEmitCtx(b, 2, "any", plan.isAsyncExpr(method.body), captured, new Set(method.typeParams.map((tp) => tp.name)), targetName);
    let argOffset = 0;
    if (method.hasSelf) {
      fctx.scopes[0].set("self", { idx: 0, kind: "any", boxedCell: false, structName: targetName });
    }
    for (const p of method.params) {
      if (captured.has(p.name)) {
        const cellLoc = b.addLocal(vtRef(T.cell, true));
        b.localGet(1).i32Const(argOffset++).arrayGet(T.anyArr).structNew(T.cell).localSet(cellLoc);
        fctx.scopes[0].set(p.name, { idx: cellLoc, kind: "any", boxedCell: true });
      } else {
        const loc = b.addLocal(VT_ANY);
        b.localGet(1).i32Const(argOffset++).arrayGet(T.anyArr).localSet(loc);
        fctx.scopes[0].set(p.name, { idx: loc, kind: "any", boxedCell: false });
      }
    }
    if (fctx.isAsync) {
      emitAsyncBlockTail(compilerCtx, fctx, method.body);
    } else {
      emitBlock(compilerCtx, fctx, method.body, "any");
    }
  }

  // Emit test bodies
  for (const tb of testBuilders) {
    const captured = analyzeCapturedMutableVars([], tb.ast);
    const fctx = createFnEmitCtx(tb.body, 0, "any", tb.isAsync, captured, new Set());
    if (tb.isAsync) {
      emitAsyncBlockTail(compilerCtx, fctx, tb.ast);
    } else {
      emitBlock(compilerCtx, fctx, tb.ast, "any");
    }
  }

  const wasm = mod.finish();

  // Build metadata for host loader
  const exportSpecs: WasmModuleMeta["exports"] = [];
  const internalSpecs: WasmModuleMeta["internalFns"] = [];
  for (const [, fp] of plan.fnPlans) {
    const spec = {
      name: fp.name,
      rawName: fp.rawName,
      isAsync: fp.isAsync,
      isPure: fp.isPure,
      paramDescs: fp.paramDescs,
      retDesc: fp.retDesc,
      paramKinds: fp.paramKinds,
      retKind: fp.retKind,
      reifiedTypeParamCount: fp.reifiedTypeParams.length,
      requiresFnName: fnReqExportName.get(fp.name),
    };
    internalSpecs.push(spec);
    if (fp.isPub) exportSpecs.push(spec);
  }

  const meta: WasmModuleMeta = {
    moduleName: checked.moduleName,
    strings: plan.strings,
    fieldNames: plan.fieldNames,
    enumTags: plan.enumTags,
    descriptors: plan.descriptors,
    exports: exportSpecs,
    internalFns: internalSpecs,
    tests: testSpecs,
    externFns: plan.externSpecs.map((es) => ({
      ...es,
      ensuresFnName: extEnsExportName.get(es.name),
    })),
    effectEnsures: Object.keys(effEnsMap).length > 0 ? effEnsMap : undefined,
  };

  const loaderJs = buildWasmLoaderJs(meta, runtimeImport);

  return {
    wasm,
    loaderJs,
    dts: jsRefOut.dts,
    effectsManifest: jsRefOut.effectsManifest,
    meta,
  };
}

export async function compileAndLoadWasm(
  checked: CheckedProgram,
  externHandlers: Record<string, (...args: unknown[]) => unknown> = {}
): Promise<LoadedWasmSplModule & { compiled: WasmCompileOutput; checked: CheckedProgram }> {
  const compiled = compileWasmProgram(checked);
  const loaded = await instantiateSplWasm(compiled.wasm, compiled.meta, externHandlers);
  return { ...loaded, compiled, checked };
}

function buildWasmLoaderJs(meta: WasmModuleMeta, runtimeImport: string): string {
  const exportNames = meta.exports.map((e) => e.name);
  const reExports = exportNames.map((n) => `export const ${n} = __mod.exports.${n};`).join("\n");
  return `// Auto-generated SPL v6 WasmGC Host Loader (module: ${meta.moduleName})
import * as __fs from "node:fs";
import { instantiateSplWasm } from ${JSON.stringify(runtimeImport)};

const __META = ${JSON.stringify(meta, null, 2)};

export async function loadWasmModule(wasmUrlOrBytes, externHandlers = {}) {
  let bytes;
  if (wasmUrlOrBytes instanceof Uint8Array) {
    bytes = wasmUrlOrBytes;
  } else if (typeof wasmUrlOrBytes === "string" || wasmUrlOrBytes instanceof URL) {
    const url = wasmUrlOrBytes instanceof URL ? wasmUrlOrBytes : new URL(wasmUrlOrBytes, import.meta.url);
    if (url.protocol === "file:") {
      bytes = __fs.readFileSync(url);
    } else {
      const resp = await fetch(url);
      bytes = new Uint8Array(await resp.arrayBuffer());
    }
  } else {
    const defaultUrl = new URL("./${meta.moduleName}.wasm", import.meta.url);
    bytes = __fs.readFileSync(defaultUrl);
  }
  return instantiateSplWasm(bytes, __META, externHandlers);
}

const __mod = await loadWasmModule();
export const wasmInstance = __mod.wasmInstance;
export const wasmExports = __mod.wasmExports;
export const __SPL_TESTS__ = __mod.tests;
export const __SPL_DESCRIPTORS__ = __mod.descriptors;
export const __SPL_INTERNAL__ = __mod.internal;
${reExports}
`;
}

// ============================================================================
// Core Helpers, Marshaling Intrinsics & Trait Dispatchers
// ============================================================================

function emitCoreHelpers(
  mod: WasmModuleBuilder,
  T: CoreTypeIds,
  H: HostImports,
  plan: WasmProgramPlan,
  cfg: {
    gNull: number;
    gEmptyAnyArr: number;
    gEmptyI32Arr: number;
    TRAP_NON_FINITE_CODE: number;
    TRAP_NON_FINITE_MSG: number;
    TRAP_DIV_ZERO_CODE: number;
    TRAP_DIV_ZERO_MSG: number;
    TRAP_BOUNDS_CODE: number;
    TRAP_BOUNDS_MSG: number;
    TRAP_FIELD_CODE: number;
    TRAP_FIELD_MSG: number;
    TRAP_CALL_CODE: number;
    TRAP_CALL_MSG: number;
  }
): HelperFns {
  // 1. $check_finite(x: f64) -> f64 (inline finiteness check + `-0` -> `+0` normalization)
  const cf = mod.addFunc([VT_F64], [VT_F64]);
  {
    const b = cf.body;
    // if (x - x != 0.0) trap("NonFiniteNumber", ...)
    b.localGet(0).localGet(0).f64Sub().f64Const(0).f64Eq().i32Eqz();
    b.if_([0x40]);
    b.i32Const(cfg.TRAP_NON_FINITE_CODE).i32Const(cfg.TRAP_NON_FINITE_MSG).call(H.trap).unreachable();
    b.end();
    // Normalize -0.0 -> +0.0 via x + 0.0
    b.localGet(0).f64Const(0).f64Add();
  }

  // 2. $f64_div(a: f64, b: f64) -> f64
  const fd = mod.addFunc([VT_F64, VT_F64], [VT_F64]);
  {
    const b = fd.body;
    b.localGet(1).f64Const(0).f64Eq();
    b.if_([0x40]);
    b.i32Const(cfg.TRAP_DIV_ZERO_CODE).i32Const(cfg.TRAP_DIV_ZERO_MSG).call(H.trap).unreachable();
    b.end();
    b.localGet(0).localGet(1).f64Div().call(cf.fnIdx);
  }

  // 3. $arr_push(arr: (ref $SplArray), val: anyref) -> ()
  const ap = mod.addFunc([vtRef(T.splArray), VT_ANY], []);
  {
    const b = ap.body;
    const lenLoc = b.addLocal(VT_I32);
    const dataLoc = b.addLocal(vtRef(T.anyArr, true));
    const capLoc = b.addLocal(VT_I32);
    const newDataLoc = b.addLocal(vtRef(T.anyArr, true));

    b.localGet(0).structGet(T.splArray, 1).localSet(lenLoc);
    b.localGet(0).structGet(T.splArray, 2).localTee(dataLoc).arrayLen().localSet(capLoc);
    // If len >= cap, grow backing array (max(4, cap * 2))
    b.localGet(lenLoc).localGet(capLoc).i32GeS();
    b.if_([0x40]);
    const newCapLoc = b.addLocal(VT_I32);
    b.localGet(capLoc).i32Const(2).i32LtS();
    b.if_([0x7f]).i32Const(4).else_().localGet(capLoc).i32Const(2).i32Mul().end().localSet(newCapLoc);
    b.globalGet(cfg.gNull).localGet(newCapLoc).arrayNew(T.anyArr).localSet(newDataLoc);
    // array.copy dst=newData dstOff=0 src=data srcOff=0 len=len
    b.localGet(newDataLoc).i32Const(0).localGet(dataLoc).i32Const(0).localGet(lenLoc).arrayCopy(T.anyArr, T.anyArr);
    b.localGet(0).localGet(newDataLoc).refCast(T.anyArr).structSet(T.splArray, 2);
    b.localGet(newDataLoc).localSet(dataLoc);
    b.end();
    b.localGet(dataLoc).localGet(lenLoc).localGet(1).arraySet(T.anyArr);
    b.localGet(0).localGet(lenLoc).i32Const(1).i32Add().structSet(T.splArray, 1);
  }

  // 4. $arr_pop(arr: (ref $SplArray)) -> anyref (Option[T])
  const apop = mod.addFunc([vtRef(T.splArray)], [VT_ANY]);
  {
    const b = apop.body;
    const lenLoc = b.addLocal(VT_I32);
    const valLoc = b.addLocal(VT_ANY);
    const valsArr = b.addLocal(vtRef(T.anyArr, true));
    b.localGet(0).structGet(T.splArray, 1).localTee(lenLoc).i32Eqz();
    b.if_([0x6e]); // returns anyref
    // None
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("None"))
      .globalGet(cfg.gEmptyAnyArr)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.else_();
    b.localGet(lenLoc).i32Const(1).i32Sub().localSet(lenLoc);
    b.localGet(0).structGet(T.splArray, 2).localGet(lenLoc).arrayGet(T.anyArr).localSet(valLoc);
    b.localGet(0).localGet(lenLoc).structSet(T.splArray, 1);
    b.localGet(valLoc).arrayNewFixed(T.anyArr, 1).localSet(valsArr);
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("Some"))
      .localGet(valsArr)
      .refCast(T.anyArr)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.end();
  }

  // 5. $arr_get_opt(arr: (ref $SplArray), idxF64: f64) -> anyref (Option[T])
  const ag = mod.addFunc([vtRef(T.splArray), VT_F64], [VT_ANY]);
  {
    const b = ag.body;
    const iLoc = b.addLocal(VT_I32);
    const lenLoc = b.addLocal(VT_I32);
    // Check integer & in bounds: floor(idx) == idx && idx >= 0 && idx < len
    b.localGet(1).localGet(1).f64Floor().f64Ne();
    b.if_([0x6e]);
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("None"))
      .globalGet(cfg.gEmptyAnyArr)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.else_();
    b.localGet(1).i32TruncSatF64S().localSet(iLoc);
    b.localGet(0).structGet(T.splArray, 1).localSet(lenLoc);
    b.localGet(iLoc).i32Const(0).i32LtS().localGet(iLoc).localGet(lenLoc).i32GeS().i32Or();
    b.if_([0x6e]);
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("None"))
      .globalGet(cfg.gEmptyAnyArr)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.else_();
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("Some"))
      .localGet(0)
      .structGet(T.splArray, 2)
      .localGet(iLoc)
      .arrayGet(T.anyArr)
      .arrayNewFixed(T.anyArr, 1)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.end();
    b.end();
  }

  // 6. $arr_set_res(arr: (ref $SplArray), idxF64: f64, val: anyref, trapOnOob: i32) -> anyref (Result[Null, BoundsError])
  const aset = mod.addFunc([vtRef(T.splArray), VT_F64, VT_ANY, VT_I32], [VT_ANY]);
  {
    const b = aset.body;
    const iLoc = b.addLocal(VT_I32);
    const lenLoc = b.addLocal(VT_I32);
    const oobLoc = b.addLocal(VT_I32);
    b.localGet(1).localGet(1).f64Floor().f64Ne().localSet(oobLoc);
    b.localGet(oobLoc).i32Eqz();
    b.if_([0x40]);
    b.localGet(1).i32TruncSatF64S().localSet(iLoc);
    b.localGet(0).structGet(T.splArray, 1).localSet(lenLoc);
    b.localGet(iLoc).i32Const(0).i32LtS().localGet(iLoc).localGet(lenLoc).i32GeS().i32Or().localSet(oobLoc);
    b.end();
    b.localGet(oobLoc);
    b.if_([0x6e]);
    b.localGet(3);
    b.if_([0x40]);
    b.i32Const(cfg.TRAP_BOUNDS_CODE).i32Const(cfg.TRAP_BOUNDS_MSG).call(H.trap).unreachable();
    b.end();
    // Return Err({ code: "BoundsError", message: "Array index out of bounds" })
    const errRec = b.addLocal(VT_ANY);
    b.i32Const(DESC_ID_OBJECT)
      .i32Const(plan.internField("code"))
      .i32Const(plan.internField("message"))
      .arrayNewFixed(T.i32Arr, 2)
      .i32Const(HOST_KIND_STRING)
      .i32Const(cfg.TRAP_BOUNDS_CODE)
      .call(H.strConst)
      .structNew(T.boxHost)
      .i32Const(HOST_KIND_STRING)
      .i32Const(cfg.TRAP_BOUNDS_MSG)
      .call(H.strConst)
      .structNew(T.boxHost)
      .arrayNewFixed(T.anyArr, 2)
      .structNew(T.splRecord)
      .localSet(errRec);
    b.i32Const(DESC_ID_RESULT)
      .i32Const(plan.internTag("Err"))
      .localGet(errRec)
      .arrayNewFixed(T.anyArr, 1)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.else_();
    b.localGet(0).structGet(T.splArray, 2).localGet(iLoc).localGet(2).arraySet(T.anyArr);
    b.i32Const(DESC_ID_RESULT)
      .i32Const(plan.internTag("Ok"))
      .globalGet(cfg.gNull)
      .arrayNewFixed(T.anyArr, 1)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.end();
  }

  // 7. $invoke_closure(cl: anyref, args: (ref $AnyArr), fx: externref) -> anyref
  const ic = mod.addFunc([VT_ANY, vtRef(T.anyArr), VT_EXTERN], [VT_ANY]);
  {
    const b = ic.body;
    const clLoc = b.addLocal(vtRef(T.splClosure, true));
    b.localGet(0).refTest(T.splClosure);
    b.if_([0x6e]);
    b.localGet(0).refCast(T.splClosure).localTee(clLoc);
    b.structGet(T.splClosure, 1); // env
    b.localGet(1); // args
    b.localGet(2); // fx
    b.localGet(clLoc).structGet(T.splClosure, 0); // fn ref
    b.callRef(T.closureFn);
    b.else_();
    b.i32Const(cfg.TRAP_CALL_CODE).i32Const(cfg.TRAP_CALL_MSG).call(H.trap).unreachable();
    b.end();
  }

  // 8. $range_new(start: f64, end: f64, step: f64) -> (ref $SplRange)
  const TRAP_PANIC_CODE = plan.internString("Panic");
  const TRAP_RANGE_STEP_MSG = plan.internString("range() step cannot be 0");
  const TRAP_ITER_CODE = plan.internString("InternalInvariant");
  const TRAP_ITER_MSG = plan.internString("Value is not Iterable");
  const rNew = mod.addFunc([VT_F64, VT_F64, VT_F64], [vtRef(T.splRange)]);
  {
    const b = rNew.body;
    const sLoc = b.addLocal(VT_F64);
    const eLoc = b.addLocal(VT_F64);
    const stLoc = b.addLocal(VT_F64);
    b.localGet(0).call(cf.fnIdx).localSet(sLoc);
    b.localGet(1).call(cf.fnIdx).localSet(eLoc);
    b.localGet(2).call(cf.fnIdx).localSet(stLoc);
    b.localGet(stLoc).f64Const(0).f64Eq();
    b.if_([0x40]);
    b.i32Const(TRAP_PANIC_CODE).i32Const(TRAP_RANGE_STEP_MSG).call(H.trap).unreachable();
    b.end();
    b.localGet(sLoc).localGet(eLoc).localGet(stLoc).structNew(T.splRange);
  }

  // 8b. $range_len(r: (ref $SplRange)) -> f64
  const rLen = mod.addFunc([vtRef(T.splRange)], [VT_F64]);
  {
    const b = rLen.body;
    const sLoc = b.addLocal(VT_F64);
    const eLoc = b.addLocal(VT_F64);
    const stLoc = b.addLocal(VT_F64);
    const nLoc = b.addLocal(VT_F64);
    b.localGet(0).structGet(T.splRange, 0).localSet(sLoc);
    b.localGet(0).structGet(T.splRange, 1).localSet(eLoc);
    b.localGet(0).structGet(T.splRange, 2).localSet(stLoc);
    b.localGet(stLoc).f64Const(0).f64Gt();
    b.if_([0x7c]);
    b.localGet(sLoc).localGet(eLoc).f64Ge();
    b.if_([0x7c]).f64Const(0).else_();
    b.localGet(eLoc).localGet(sLoc).f64Sub().localGet(stLoc).f64Div().f64Ceil().localSet(nLoc);
    // Adjust down if start + step * (n - 1) >= end
    b.block([0x40]).loop([0x40]);
    b.localGet(nLoc).f64Const(0).f64Le().brIf(1);
    b.localGet(sLoc).localGet(stLoc).localGet(nLoc).f64Const(1).f64Sub().f64Mul().f64Add().localGet(eLoc).f64Lt().brIf(1);
    b.localGet(nLoc).f64Const(1).f64Sub().localSet(nLoc);
    b.br(0);
    b.end().end();
    // Adjust up if start + step * n < end
    b.block([0x40]).loop([0x40]);
    b.localGet(sLoc).localGet(stLoc).localGet(nLoc).f64Mul().f64Add().localGet(eLoc).f64Ge().brIf(1);
    b.localGet(nLoc).f64Const(1).f64Add().localSet(nLoc);
    b.br(0);
    b.end().end();
    b.localGet(nLoc).call(cf.fnIdx);
    b.end();
    b.else_();
    b.localGet(sLoc).localGet(eLoc).f64Le();
    b.if_([0x7c]).f64Const(0).else_();
    b.localGet(sLoc).localGet(eLoc).f64Sub().localGet(stLoc).f64Neg().f64Div().f64Ceil().localSet(nLoc);
    // Adjust down if start + step * (n - 1) <= end
    b.block([0x40]).loop([0x40]);
    b.localGet(nLoc).f64Const(0).f64Le().brIf(1);
    b.localGet(sLoc).localGet(stLoc).localGet(nLoc).f64Const(1).f64Sub().f64Mul().f64Add().localGet(eLoc).f64Gt().brIf(1);
    b.localGet(nLoc).f64Const(1).f64Sub().localSet(nLoc);
    b.br(0);
    b.end().end();
    // Adjust up if start + step * n > end
    b.block([0x40]).loop([0x40]);
    b.localGet(sLoc).localGet(stLoc).localGet(nLoc).f64Mul().f64Add().localGet(eLoc).f64Le().brIf(1);
    b.localGet(nLoc).f64Const(1).f64Add().localSet(nLoc);
    b.br(0);
    b.end().end();
    b.localGet(nLoc).call(cf.fnIdx);
    b.end();
    b.end();
  }

  // 8c. Native pull-iterator step closures for `$SplArray` and `$SplRange`
  const arrIterStep = mod.addFuncWithType(T.closureFn, 3); // env=[arr, iCell]
  mod.declareFuncRef(arrIterStep.fnIdx);
  {
    const b = arrIterStep.body;
    const arrLoc = b.addLocal(vtRef(T.splArray, true));
    const iCellLoc = b.addLocal(vtRef(T.cell, true));
    const idxLoc = b.addLocal(VT_I32);
    b.localGet(0).i32Const(0).arrayGet(T.anyArr).refCast(T.splArray).localSet(arrLoc);
    b.localGet(0).i32Const(1).arrayGet(T.anyArr).refCast(T.cell).localSet(iCellLoc);
    b.localGet(iCellLoc).structGet(T.cell, 0).refCast(T.boxF64).structGet(T.boxF64, 0).i32TruncSatF64S().localSet(idxLoc);
    b.localGet(idxLoc).localGet(arrLoc).structGet(T.splArray, 1).i32GeS();
    b.if_([0x6e]);
    b.i32Const(DESC_ID_OPTION).i32Const(plan.internTag("None")).globalGet(cfg.gEmptyAnyArr).globalGet(cfg.gEmptyI32Arr).structNew(T.splEnum);
    b.else_();
    b.localGet(iCellLoc).localGet(idxLoc).i32Const(1).i32Add().f64ConvertI32S().structNew(T.boxF64).structSet(T.cell, 0);
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("Some"))
      .localGet(arrLoc)
      .structGet(T.splArray, 2)
      .localGet(idxLoc)
      .arrayGet(T.anyArr)
      .arrayNewFixed(T.anyArr, 1)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.end();
  }

  const rangeIterStep = mod.addFuncWithType(T.closureFn, 3); // env=[range, kCell]
  mod.declareFuncRef(rangeIterStep.fnIdx);
  {
    const b = rangeIterStep.body;
    const rLoc = b.addLocal(vtRef(T.splRange, true));
    const kCellLoc = b.addLocal(vtRef(T.cell, true));
    const kLoc = b.addLocal(VT_F64);
    const curLoc = b.addLocal(VT_F64);
    const endLoc = b.addLocal(VT_F64);
    const stLoc = b.addLocal(VT_F64);
    b.localGet(0).i32Const(0).arrayGet(T.anyArr).refCast(T.splRange).localSet(rLoc);
    b.localGet(0).i32Const(1).arrayGet(T.anyArr).refCast(T.cell).localSet(kCellLoc);
    b.localGet(kCellLoc).structGet(T.cell, 0).refCast(T.boxF64).structGet(T.boxF64, 0).localSet(kLoc);
    b.localGet(rLoc).structGet(T.splRange, 1).localSet(endLoc);
    b.localGet(rLoc).structGet(T.splRange, 2).localSet(stLoc);
    b.localGet(rLoc).structGet(T.splRange, 0).localGet(stLoc).localGet(kLoc).f64Mul().f64Add().call(cf.fnIdx).localSet(curLoc);
    // inBounds = step > 0 ? cur < end : cur > end
    b.localGet(stLoc).f64Const(0).f64Gt();
    b.if_([0x7f]).localGet(curLoc).localGet(endLoc).f64Lt().else_().localGet(curLoc).localGet(endLoc).f64Gt().end();
    b.if_([0x6e]);
    b.localGet(kCellLoc).localGet(kLoc).f64Const(1).f64Add().structNew(T.boxF64).structSet(T.cell, 0);
    b.i32Const(DESC_ID_OPTION)
      .i32Const(plan.internTag("Some"))
      .localGet(curLoc)
      .structNew(T.boxF64)
      .arrayNewFixed(T.anyArr, 1)
      .globalGet(cfg.gEmptyI32Arr)
      .structNew(T.splEnum);
    b.else_();
    b.i32Const(DESC_ID_OPTION).i32Const(plan.internTag("None")).globalGet(cfg.gEmptyAnyArr).globalGet(cfg.gEmptyI32Arr).structNew(T.splEnum);
    b.end();
  }

  // 8d. $to_iter(val: anyref, fx: externref) -> anyref (`$SplClosure` `() -> Option[T]`)
  // Body is populated after `traitDispatchFnIdx` is emitted via `emitToIterBody`.
  const toIter = mod.addFunc([VT_ANY, VT_EXTERN], [VT_ANY]);
  const emitToIterBody = (iterableDispatchIdx: number | undefined): void => {
    const b = toIter.body;
    // Case 1: $SplArray
    b.localGet(0).refTest(T.splArray);
    b.if_([0x40]);
    b.refFunc(arrIterStep.fnIdx)
      .localGet(0)
      .f64Const(0)
      .structNew(T.boxF64)
      .structNew(T.cell)
      .arrayNewFixed(T.anyArr, 2)
      .i32Const(0)
      .structNew(T.splClosure)
      .return_();
    b.end();

    // Case 2: $SplRange
    b.localGet(0).refTest(T.splRange);
    b.if_([0x40]);
    b.refFunc(rangeIterStep.fnIdx)
      .localGet(0)
      .f64Const(0)
      .structNew(T.boxF64)
      .structNew(T.cell)
      .arrayNewFixed(T.anyArr, 2)
      .i32Const(0)
      .structNew(T.splClosure)
      .return_();
    b.end();

    // Case 3: $BoxHost (string, Set, Map) -> coll_to_array -> $arrIterStep
    b.localGet(0).refTest(T.boxHost);
    b.if_([0x40]);
    const hkLoc = b.addLocal(VT_I32);
    b.localGet(0).refCast(T.boxHost).structGet(T.boxHost, 0).localSet(hkLoc);
    b.localGet(hkLoc)
      .i32Const(HOST_KIND_STRING)
      .i32Eq()
      .localGet(hkLoc)
      .i32Const(HOST_KIND_SET)
      .i32Eq()
      .i32Or()
      .localGet(hkLoc)
      .i32Const(HOST_KIND_MAP)
      .i32Eq()
      .i32Or();
    b.if_([0x40]);
    b.refFunc(arrIterStep.fnIdx)
      .localGet(hkLoc)
      .localGet(0)
      .refCast(T.boxHost)
      .structGet(T.boxHost, 1)
      .call(H.collToArray)
      .f64Const(0)
      .structNew(T.boxF64)
      .structNew(T.cell)
      .arrayNewFixed(T.anyArr, 2)
      .i32Const(0)
      .structNew(T.splClosure)
      .return_();
    b.end();
    b.end();

    // Case 4: User nominal struct/enum implementing `Iterable[T]`
    if (iterableDispatchIdx !== undefined) {
      b.localGet(0).globalGet(cfg.gEmptyAnyArr).localGet(1).returnCall(iterableDispatchIdx);
    } else {
      b.i32Const(TRAP_ITER_CODE).i32Const(TRAP_ITER_MSG).call(H.trap).unreachable();
    }
  };

  // 8e. $iter_to_array(iterable: anyref, fx: externref) -> anyref (`$SplArray`)
  const iterToArr = mod.addFunc([VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = iterToArr.body;
    const nextLoc = b.addLocal(VT_ANY);
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const someTag = plan.internTag("Some");
    b.localGet(0).localGet(1).call(toIter.fnIdx).localSet(nextLoc);
    b.i32Const(DESC_ID_OBJECT)
      .i32Const(0)
      .globalGet(cfg.gNull)
      .i32Const(4)
      .arrayNew(T.anyArr)
      .structNew(T.splArray)
      .localSet(outLoc);
    b.block([0x40]).loop([0x40]);
    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(1).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne().brIf(1);
    b.localGet(outLoc).refCast(T.splArray).localGet(stepLoc).structGet(T.splEnum, 2).i32Const(0).arrayGet(T.anyArr).call(ap.fnIdx);
    b.br(0);
    b.end().end();
    b.localGet(outLoc);
  }

  // 8f. $iter_map_sync(iterable: anyref, fn: anyref, fx: externref) -> anyref
  const ams = mod.addFunc([VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = ams.body;
    const nextLoc = b.addLocal(VT_ANY);
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const someTag = plan.internTag("Some");
    b.localGet(0).localGet(2).call(toIter.fnIdx).localSet(nextLoc);
    b.i32Const(DESC_ID_OBJECT)
      .i32Const(0)
      .globalGet(cfg.gNull)
      .i32Const(4)
      .arrayNew(T.anyArr)
      .structNew(T.splArray)
      .localSet(outLoc);
    b.block([0x40]).loop([0x40]);
    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(2).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne().brIf(1);
    b.localGet(outLoc).refCast(T.splArray);
    b.localGet(1)
      .localGet(stepLoc)
      .structGet(T.splEnum, 2)
      .i32Const(0)
      .arrayGet(T.anyArr)
      .arrayNewFixed(T.anyArr, 1)
      .localGet(2)
      .call(ic.fnIdx);
    b.call(ap.fnIdx);
    b.br(0);
    b.end().end();
    b.localGet(outLoc);
  }

  // 9. $iter_filter_sync(iterable: anyref, fn: anyref, fx: externref) -> anyref
  const afs = mod.addFunc([VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = afs.body;
    const nextLoc = b.addLocal(VT_ANY);
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const elLoc = b.addLocal(VT_ANY);
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const someTag = plan.internTag("Some");
    b.localGet(0).localGet(2).call(toIter.fnIdx).localSet(nextLoc);
    b.i32Const(DESC_ID_OBJECT)
      .i32Const(0)
      .globalGet(cfg.gNull)
      .i32Const(4)
      .arrayNew(T.anyArr)
      .structNew(T.splArray)
      .localSet(outLoc);
    b.block([0x40]).loop([0x40]);
    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(2).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne().brIf(1);
    b.localGet(stepLoc).structGet(T.splEnum, 2).i32Const(0).arrayGet(T.anyArr).localSet(elLoc);
    b.localGet(1).localGet(elLoc).arrayNewFixed(T.anyArr, 1).localGet(2).call(ic.fnIdx);
    b.refCast(T.boxBool).structGet(T.boxBool, 0);
    b.if_([0x40]);
    b.localGet(outLoc).refCast(T.splArray).localGet(elLoc).call(ap.fnIdx);
    b.end();
    b.br(0);
    b.end().end();
    b.localGet(outLoc);
  }

  // 9b. $iter_reduce_sync(iterable: anyref, init: anyref, fn: anyref, fx: externref) -> anyref
  const irs = mod.addFunc([VT_ANY, VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = irs.body;
    const nextLoc = b.addLocal(VT_ANY);
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const accLoc = b.addLocal(VT_ANY);
    const someTag = plan.internTag("Some");
    b.localGet(0).localGet(3).call(toIter.fnIdx).localSet(nextLoc);
    b.localGet(1).localSet(accLoc);
    b.block([0x40]).loop([0x40]);
    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(3).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne().brIf(1);
    b.localGet(2)
      .localGet(accLoc)
      .localGet(stepLoc)
      .structGet(T.splEnum, 2)
      .i32Const(0)
      .arrayGet(T.anyArr)
      .arrayNewFixed(T.anyArr, 2)
      .localGet(3)
      .call(ic.fnIdx)
      .localSet(accLoc);
    b.br(0);
    b.end().end();
    b.localGet(accLoc);
  }

  // 10. $iter_map_async(iterable: anyref, fn: anyref, fx: externref) -> anyref (Promise)
  const mapStep = mod.addFuncWithType(T.closureFn, 3); // (env=[nextCl, fn, out, startedCell], args=[prevVal], fx) -> Promise
  mod.declareFuncRef(mapStep.fnIdx);
  const ama = mod.addFunc([VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = mapStep.body;
    const nextLoc = b.addLocal(VT_ANY);
    const fnLoc = b.addLocal(VT_ANY);
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const startedCell = b.addLocal(vtRef(T.cell, true));
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const someTag = plan.internTag("Some");

    b.localGet(0).i32Const(0).arrayGet(T.anyArr).localSet(nextLoc);
    b.localGet(0).i32Const(1).arrayGet(T.anyArr).localSet(fnLoc);
    b.localGet(0).i32Const(2).arrayGet(T.anyArr).refCast(T.splArray).localSet(outLoc);
    b.localGet(0).i32Const(3).arrayGet(T.anyArr).refCast(T.cell).localSet(startedCell);

    b.localGet(startedCell).structGet(T.cell, 0).refCast(T.boxBool).structGet(T.boxBool, 0);
    b.if_([0x40]);
    b.localGet(outLoc).refCast(T.splArray).localGet(1).i32Const(0).arrayGet(T.anyArr).call(ap.fnIdx);
    b.end();

    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(2).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne();
    b.if_([0x6e]);
    b.localGet(outLoc).call(H.promiseResolve);
    b.else_();
    b.localGet(startedCell).i32Const(1).structNew(T.boxBool).structSet(T.cell, 0);
    b.localGet(fnLoc)
      .localGet(stepLoc)
      .structGet(T.splEnum, 2)
      .i32Const(0)
      .arrayGet(T.anyArr)
      .arrayNewFixed(T.anyArr, 1)
      .localGet(2)
      .call(ic.fnIdx);
    b.refFunc(mapStep.fnIdx).localGet(0).i32Const(1).structNew(T.splClosure);
    b.localGet(2);
    b.call(H.promiseThen);
    b.end();
  }
  {
    const b = ama.body;
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const envLoc = b.addLocal(vtRef(T.anyArr, true));
    b.i32Const(DESC_ID_OBJECT)
      .i32Const(0)
      .globalGet(cfg.gNull)
      .i32Const(4)
      .arrayNew(T.anyArr)
      .structNew(T.splArray)
      .localSet(outLoc);
    b.localGet(0)
      .localGet(2)
      .call(toIter.fnIdx)
      .localGet(1)
      .localGet(outLoc)
      .i32Const(0)
      .structNew(T.boxBool)
      .structNew(T.cell)
      .arrayNewFixed(T.anyArr, 4)
      .localSet(envLoc);
    b.localGet(envLoc).refCast(T.anyArr).globalGet(cfg.gEmptyAnyArr).localGet(2).call(mapStep.fnIdx);
  }

  // 11. $iter_filter_async(iterable: anyref, fn: anyref, fx: externref) -> anyref (Promise)
  const filtStep = mod.addFuncWithType(T.closureFn, 3); // (env=[nextCl, fn, out, startedCell, lastElCell], args=[predBool], fx)
  mod.declareFuncRef(filtStep.fnIdx);
  const afa = mod.addFunc([VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = filtStep.body;
    const nextLoc = b.addLocal(VT_ANY);
    const fnLoc = b.addLocal(VT_ANY);
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const startedCell = b.addLocal(vtRef(T.cell, true));
    const lastElCell = b.addLocal(vtRef(T.cell, true));
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const someTag = plan.internTag("Some");

    b.localGet(0).i32Const(0).arrayGet(T.anyArr).localSet(nextLoc);
    b.localGet(0).i32Const(1).arrayGet(T.anyArr).localSet(fnLoc);
    b.localGet(0).i32Const(2).arrayGet(T.anyArr).refCast(T.splArray).localSet(outLoc);
    b.localGet(0).i32Const(3).arrayGet(T.anyArr).refCast(T.cell).localSet(startedCell);
    b.localGet(0).i32Const(4).arrayGet(T.anyArr).refCast(T.cell).localSet(lastElCell);

    b.localGet(startedCell).structGet(T.cell, 0).refCast(T.boxBool).structGet(T.boxBool, 0);
    b.if_([0x40]);
    b.localGet(1).i32Const(0).arrayGet(T.anyArr).refCast(T.boxBool).structGet(T.boxBool, 0);
    b.if_([0x40]);
    b.localGet(outLoc).refCast(T.splArray).localGet(lastElCell).structGet(T.cell, 0).call(ap.fnIdx);
    b.end();
    b.end();

    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(2).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne();
    b.if_([0x6e]);
    b.localGet(outLoc).call(H.promiseResolve);
    b.else_();
    const elLoc = b.addLocal(VT_ANY);
    b.localGet(stepLoc).structGet(T.splEnum, 2).i32Const(0).arrayGet(T.anyArr).localSet(elLoc);
    b.localGet(lastElCell).localGet(elLoc).structSet(T.cell, 0);
    b.localGet(startedCell).i32Const(1).structNew(T.boxBool).structSet(T.cell, 0);
    b.localGet(fnLoc).localGet(elLoc).arrayNewFixed(T.anyArr, 1).localGet(2).call(ic.fnIdx);
    b.refFunc(filtStep.fnIdx).localGet(0).i32Const(1).structNew(T.splClosure);
    b.localGet(2);
    b.call(H.promiseThen);
    b.end();
  }
  {
    const b = afa.body;
    const outLoc = b.addLocal(vtRef(T.splArray, true));
    const envLoc = b.addLocal(vtRef(T.anyArr, true));
    b.i32Const(DESC_ID_OBJECT)
      .i32Const(0)
      .globalGet(cfg.gNull)
      .i32Const(4)
      .arrayNew(T.anyArr)
      .structNew(T.splArray)
      .localSet(outLoc);
    b.localGet(0)
      .localGet(2)
      .call(toIter.fnIdx)
      .localGet(1)
      .localGet(outLoc)
      .i32Const(0)
      .structNew(T.boxBool)
      .structNew(T.cell)
      .globalGet(cfg.gNull)
      .structNew(T.cell)
      .arrayNewFixed(T.anyArr, 5)
      .localSet(envLoc);
    b.localGet(envLoc).refCast(T.anyArr).globalGet(cfg.gEmptyAnyArr).localGet(2).call(filtStep.fnIdx);
  }

  // 11b. $iter_reduce_async(iterable: anyref, init: anyref, fn: anyref, fx: externref) -> anyref (Promise)
  const redStep = mod.addFuncWithType(T.closureFn, 3); // (env=[nextCl, fn, accCell, startedCell], args=[nextAcc], fx)
  mod.declareFuncRef(redStep.fnIdx);
  const ira = mod.addFunc([VT_ANY, VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY]);
  {
    const b = redStep.body;
    const nextLoc = b.addLocal(VT_ANY);
    const fnLoc = b.addLocal(VT_ANY);
    const accCell = b.addLocal(vtRef(T.cell, true));
    const startedCell = b.addLocal(vtRef(T.cell, true));
    const stepLoc = b.addLocal(vtRef(T.splEnum, true));
    const someTag = plan.internTag("Some");

    b.localGet(0).i32Const(0).arrayGet(T.anyArr).localSet(nextLoc);
    b.localGet(0).i32Const(1).arrayGet(T.anyArr).localSet(fnLoc);
    b.localGet(0).i32Const(2).arrayGet(T.anyArr).refCast(T.cell).localSet(accCell);
    b.localGet(0).i32Const(3).arrayGet(T.anyArr).refCast(T.cell).localSet(startedCell);

    b.localGet(startedCell).structGet(T.cell, 0).refCast(T.boxBool).structGet(T.boxBool, 0);
    b.if_([0x40]);
    b.localGet(accCell).localGet(1).i32Const(0).arrayGet(T.anyArr).structSet(T.cell, 0);
    b.end();

    b.localGet(nextLoc).globalGet(cfg.gEmptyAnyArr).localGet(2).call(ic.fnIdx).refCast(T.splEnum).localTee(stepLoc);
    b.structGet(T.splEnum, 1).i32Const(someTag).i32Ne();
    b.if_([0x6e]);
    b.localGet(accCell).structGet(T.cell, 0).call(H.promiseResolve);
    b.else_();
    b.localGet(startedCell).i32Const(1).structNew(T.boxBool).structSet(T.cell, 0);
    b.localGet(fnLoc)
      .localGet(accCell)
      .structGet(T.cell, 0)
      .localGet(stepLoc)
      .structGet(T.splEnum, 2)
      .i32Const(0)
      .arrayGet(T.anyArr)
      .arrayNewFixed(T.anyArr, 2)
      .localGet(2)
      .call(ic.fnIdx);
    b.refFunc(redStep.fnIdx).localGet(0).i32Const(1).structNew(T.splClosure);
    b.localGet(2);
    b.call(H.promiseThen);
    b.end();
  }
  {
    const b = ira.body;
    const envLoc = b.addLocal(vtRef(T.anyArr, true));
    b.localGet(0)
      .localGet(3)
      .call(toIter.fnIdx)
      .localGet(2)
      .localGet(1)
      .structNew(T.cell)
      .i32Const(0)
      .structNew(T.boxBool)
      .structNew(T.cell)
      .arrayNewFixed(T.anyArr, 4)
      .localSet(envLoc);
    b.localGet(envLoc).refCast(T.anyArr).globalGet(cfg.gEmptyAnyArr).localGet(3).call(redStep.fnIdx);
  }

  // 12. $spl_get_field(obj: anyref, fieldId: i32) -> anyref (Row Polymorphism + TypeInfo + Structs + Records)
  const gf = mod.addFunc([VT_ANY, VT_I32], [VT_ANY]);
  {
    const b = gf.body;
    // Case A: `$BoxHost(kind = TYPEINFO)` -> delegate to host.typeinfo_get_field
    b.localGet(0).refTest(T.boxHost);
    b.if_([0x40]);
    b.localGet(0).refCast(T.boxHost).structGet(T.boxHost, 0).i32Const(HOST_KIND_TYPEINFO).i32Eq();
    b.if_([0x40]);
    b.localGet(0).refCast(T.boxHost).structGet(T.boxHost, 1).localGet(1).call(H.typeInfoGetField).return_();
    b.end();
    b.end();

    // Case B: `$SplRecord` -> scan keys array
    b.localGet(0).refTest(T.splRecord);
    b.if_([0x40]);
    const recLoc = b.addLocal(vtRef(T.splRecord, true));
    const keysLoc = b.addLocal(vtRef(T.i32Arr, true));
    const rLenLoc = b.addLocal(VT_I32);
    const rIdxLoc = b.addLocal(VT_I32);
    b.localGet(0).refCast(T.splRecord).localTee(recLoc).structGet(T.splRecord, 1).localTee(keysLoc).arrayLen().localSet(rLenLoc);
    b.i32Const(0).localSet(rIdxLoc);
    b.block([0x40]).loop([0x40]);
    b.localGet(rIdxLoc).localGet(rLenLoc).i32GeS().brIf(1);
    b.localGet(keysLoc).localGet(rIdxLoc).arrayGet(T.i32Arr).localGet(1).i32Eq();
    b.if_([0x40]);
    b.localGet(recLoc).structGet(T.splRecord, 2).localGet(rIdxLoc).arrayGet(T.anyArr).return_();
    b.end();
    b.localGet(rIdxLoc).i32Const(1).i32Add().localSet(rIdxLoc);
    b.br(0);
    b.end().end();
    b.end();

    // Case C: `$SplStructBase` -> dispatch per nominal struct layout
    for (const layout of plan.structLayoutList) {
      b.localGet(0).refTest(layout.typeIdx);
      b.if_([0x40]);
      const stLoc = b.addLocal(vtRef(layout.typeIdx, true));
      b.localGet(0).refCast(layout.typeIdx).localSet(stLoc);
      for (const f of layout.fields) {
        b.localGet(1).i32Const(f.fieldId).i32Eq();
        b.if_([0x40]);
        b.localGet(stLoc).structGet(layout.typeIdx, f.slotIdx);
        emitCoerce(b, T, f.scalarKind, "any");
        b.return_();
        b.end();
      }
      b.end();
    }

    // Case D: `$SplRange` fields (`start`, `end`, `step`)
    b.localGet(0).refTest(T.splRange);
    b.if_([0x40]);
    const rngLoc = b.addLocal(vtRef(T.splRange, true));
    b.localGet(0).refCast(T.splRange).localSet(rngLoc);
    b.localGet(1).i32Const(plan.internField("start")).i32Eq();
    b.if_([0x40]).localGet(rngLoc).structGet(T.splRange, 0).structNew(T.boxF64).return_().end();
    b.localGet(1).i32Const(plan.internField("end")).i32Eq();
    b.if_([0x40]).localGet(rngLoc).structGet(T.splRange, 1).structNew(T.boxF64).return_().end();
    b.localGet(1).i32Const(plan.internField("step")).i32Eq();
    b.if_([0x40]).localGet(rngLoc).structGet(T.splRange, 2).structNew(T.boxF64).return_().end();
    b.end();

    b.i32Const(cfg.TRAP_FIELD_CODE).i32Const(cfg.TRAP_FIELD_MSG).call(H.trap).unreachable();
  }

  // 13. $spl_set_field(obj: anyref, fieldId: i32, val: anyref) -> ()
  const sf = mod.addFunc([VT_ANY, VT_I32, VT_ANY], []);
  {
    const b = sf.body;
    // Case A: `$SplRecord`
    b.localGet(0).refTest(T.splRecord);
    b.if_([0x40]);
    const recLoc = b.addLocal(vtRef(T.splRecord, true));
    const keysLoc = b.addLocal(vtRef(T.i32Arr, true));
    const rLenLoc = b.addLocal(VT_I32);
    const rIdxLoc = b.addLocal(VT_I32);
    b.localGet(0).refCast(T.splRecord).localTee(recLoc).structGet(T.splRecord, 1).localTee(keysLoc).arrayLen().localSet(rLenLoc);
    b.i32Const(0).localSet(rIdxLoc);
    b.block([0x40]).loop([0x40]);
    b.localGet(rIdxLoc).localGet(rLenLoc).i32GeS().brIf(1);
    b.localGet(keysLoc).localGet(rIdxLoc).arrayGet(T.i32Arr).localGet(1).i32Eq();
    b.if_([0x40]);
    b.localGet(recLoc).structGet(T.splRecord, 2).localGet(rIdxLoc).localGet(2).arraySet(T.anyArr).return_();
    b.end();
    b.localGet(rIdxLoc).i32Const(1).i32Add().localSet(rIdxLoc);
    b.br(0);
    b.end().end();
    b.end();

    // Case B: Nominal structs
    for (const layout of plan.structLayoutList) {
      b.localGet(0).refTest(layout.typeIdx);
      b.if_([0x40]);
      const stLoc = b.addLocal(vtRef(layout.typeIdx, true));
      b.localGet(0).refCast(layout.typeIdx).localSet(stLoc);
      for (const f of layout.fields) {
        b.localGet(1).i32Const(f.fieldId).i32Eq();
        b.if_([0x40]);
        b.localGet(stLoc).localGet(2);
        emitCoerce(b, T, "any", f.scalarKind);
        b.structSet(layout.typeIdx, f.slotIdx).return_();
        b.end();
      }
      b.end();
    }

    // Case D: `$SplRange` fields (`start`, `end`, `step`)
    b.localGet(0).refTest(T.splRange);
    b.if_([0x40]);
    const rngLoc = b.addLocal(vtRef(T.splRange, true));
    b.localGet(0).refCast(T.splRange).localSet(rngLoc);
    b.localGet(1).i32Const(plan.internField("start")).i32Eq();
    b.if_([0x40]).localGet(rngLoc).structGet(T.splRange, 0).structNew(T.boxF64).return_().end();
    b.localGet(1).i32Const(plan.internField("end")).i32Eq();
    b.if_([0x40]).localGet(rngLoc).structGet(T.splRange, 1).structNew(T.boxF64).return_().end();
    b.localGet(1).i32Const(plan.internField("step")).i32Eq();
    b.if_([0x40]).localGet(rngLoc).structGet(T.splRange, 2).structNew(T.boxF64).return_().end();
    b.end();

    b.i32Const(cfg.TRAP_FIELD_CODE).i32Const(cfg.TRAP_FIELD_MSG).call(H.trap).unreachable();
  }

  // 14. $spl_new_struct_by_desc(descId: i32, vals: (ref $AnyArr)) -> anyref
  const nsd = mod.addFunc([VT_I32, vtRef(T.anyArr)], [VT_ANY]);
  {
    const b = nsd.body;
    for (const layout of plan.structLayoutList) {
      b.localGet(0).i32Const(layout.descId).i32Eq();
      b.if_([0x40]);
      b.i32Const(layout.descId);
      layout.fields.forEach((f, idx) => {
        b.localGet(1).i32Const(idx).arrayGet(T.anyArr);
        if (f.scalarKind === "f64") {
          // Allow null placeholder during cycle init
          b.localTee(b.addLocal(VT_ANY));
        }
        emitDefaultedUnbox(b, T, f.scalarKind);
      });
      b.structNew(layout.typeIdx).return_();
      b.end();
    }
    b.globalGet(cfg.gNull);
  }

  return {
    checkFinite: cf.fnIdx,
    f64Div: fd.fnIdx,
    arrPush: ap.fnIdx,
    arrPop: apop.fnIdx,
    arrGetOpt: ag.fnIdx,
    arrSetRes: aset.fnIdx,
    rangeNew: rNew.fnIdx,
    rangeLen: rLen.fnIdx,
    toIter: toIter.fnIdx,
    iterToArray: iterToArr.fnIdx,
    arrMapSync: ams.fnIdx,
    arrFilterSync: afs.fnIdx,
    arrMapAsync: ama.fnIdx,
    arrFilterAsync: afa.fnIdx,
    iterReduceSync: irs.fnIdx,
    iterReduceAsync: ira.fnIdx,
    getField: gf.fnIdx,
    setField: sf.fnIdx,
    newStructByDesc: nsd.fnIdx,
    invokeClosure: ic.fnIdx,
    emitToIterBody,
  };
}

function emitDefaultedUnbox(b: WasmFuncBuilder, T: CoreTypeIds, kind: WasmScalarKind): void {
  if (kind === "any") return;
  const tmp = b.addLocal(VT_ANY);
  b.localSet(tmp);
  if (kind === "f64") {
    b.localGet(tmp).refTest(T.boxF64).if_([0x7c]).localGet(tmp).refCast(T.boxF64).structGet(T.boxF64, 0).else_().f64Const(0).end();
  } else {
    b.localGet(tmp).refTest(T.boxBool).if_([0x7f]).localGet(tmp).refCast(T.boxBool).structGet(T.boxBool, 0).else_().i32Const(0).end();
  }
}

function emitHostMarshalingIntrinsics(
  mod: WasmModuleBuilder,
  T: CoreTypeIds,
  helpers: HelperFns,
  gNull: number
): void {
  const def = (name: string, params: ValType[], results: ValType[], emit: (b: WasmFuncBuilder) => void) => {
    const f = mod.addFunc(params, results);
    emit(f.body);
    mod.exportFunc(name, f.fnIdx);
  };

  def("__w_tag_kind", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refTest(T.boxNull).if_([0x40]).i32Const(TAG_NULL).return_().end();
    b.localGet(0).refTest(T.boxF64).if_([0x40]).i32Const(TAG_F64).return_().end();
    b.localGet(0).refTest(T.boxBool).if_([0x40]).i32Const(TAG_BOOL).return_().end();
    b.localGet(0).refTest(T.boxHost).if_([0x40]).i32Const(TAG_HOST).return_().end();
    b.localGet(0).refTest(T.splArray).if_([0x40]).i32Const(TAG_ARRAY).return_().end();
    b.localGet(0).refTest(T.splTuple).if_([0x40]).i32Const(TAG_TUPLE).return_().end();
    b.localGet(0).refTest(T.splRecord).if_([0x40]).i32Const(TAG_RECORD).return_().end();
    b.localGet(0).refTest(T.splEnum).if_([0x40]).i32Const(TAG_ENUM).return_().end();
    b.localGet(0).refTest(T.splClosure).if_([0x40]).i32Const(TAG_CLOSURE).return_().end();
    b.localGet(0).refTest(T.splRange).if_([0x40]).i32Const(TAG_RANGE).return_().end();
    b.localGet(0).refTest(T.structBase).if_([0x40]).i32Const(TAG_STRUCT).return_().end();
    b.i32Const(-1);
  });

  def("__w_box_f64", [VT_F64], [VT_ANY], (b) => {
    b.localGet(0).call(helpers.checkFinite).structNew(T.boxF64);
  });
  def("__w_unbox_f64", [VT_ANY], [VT_F64], (b) => {
    b.localGet(0).refCast(T.boxF64).structGet(T.boxF64, 0);
  });
  def("__w_box_bool", [VT_I32], [VT_ANY], (b) => {
    b.localGet(0).i32Const(0).i32Ne().structNew(T.boxBool);
  });
  def("__w_unbox_bool", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.boxBool).structGet(T.boxBool, 0);
  });
  def("__w_null", [], [VT_ANY], (b) => {
    b.globalGet(gNull);
  });
  def("__w_box_host", [VT_I32, VT_EXTERN], [VT_ANY], (b) => {
    b.localGet(0).localGet(1).structNew(T.boxHost);
  });
  def("__w_unbox_host", [VT_ANY], [VT_EXTERN], (b) => {
    b.localGet(0).refCast(T.boxHost).structGet(T.boxHost, 1);
  });
  def("__w_host_kind", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.boxHost).structGet(T.boxHost, 0);
  });

  // Arrays
  def("__w_new_array", [VT_I32, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).i32Const(0).globalGet(gNull).localGet(1).arrayNew(T.anyArr).structNew(T.splArray);
  });
  def("__w_arr_len", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splArray).structGet(T.splArray, 1);
  });
  def("__w_arr_get", [VT_ANY, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).refCast(T.splArray).structGet(T.splArray, 2).localGet(1).arrayGet(T.anyArr);
  });
  def("__w_arr_push", [VT_ANY, VT_ANY], [], (b) => {
    b.localGet(0).refCast(T.splArray).localGet(1).call(helpers.arrPush);
  });

  // Tuples
  def("__w_new_tuple", [VT_I32, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).globalGet(gNull).localGet(1).arrayNew(T.anyArr).structNew(T.splTuple);
  });
  def("__w_tup_len", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splTuple).structGet(T.splTuple, 1).arrayLen();
  });
  def("__w_tup_get", [VT_ANY, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).refCast(T.splTuple).structGet(T.splTuple, 1).localGet(1).arrayGet(T.anyArr);
  });
  def("__w_tup_set", [VT_ANY, VT_I32, VT_ANY], [], (b) => {
    b.localGet(0).refCast(T.splTuple).structGet(T.splTuple, 1).localGet(1).localGet(2).arraySet(T.anyArr);
  });

  // Records
  def("__w_new_record", [VT_I32, VT_I32], [VT_ANY], (b) => {
    b.localGet(0)
      .i32Const(0)
      .localGet(1)
      .arrayNew(T.i32Arr)
      .globalGet(gNull)
      .localGet(1)
      .arrayNew(T.anyArr)
      .structNew(T.splRecord);
  });
  def("__w_rec_len", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splRecord).structGet(T.splRecord, 1).arrayLen();
  });
  def("__w_rec_key", [VT_ANY, VT_I32], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splRecord).structGet(T.splRecord, 1).localGet(1).arrayGet(T.i32Arr);
  });
  def("__w_rec_val", [VT_ANY, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).refCast(T.splRecord).structGet(T.splRecord, 2).localGet(1).arrayGet(T.anyArr);
  });
  def("__w_rec_set_entry", [VT_ANY, VT_I32, VT_I32, VT_ANY], [], (b) => {
    b.localGet(0).refCast(T.splRecord).structGet(T.splRecord, 1).localGet(1).localGet(2).arraySet(T.i32Arr);
    b.localGet(0).refCast(T.splRecord).structGet(T.splRecord, 2).localGet(1).localGet(3).arraySet(T.anyArr);
  });

  // Enums
  def("__w_new_enum", [VT_I32, VT_I32, VT_I32, VT_I32], [VT_ANY], (b) => {
    b.localGet(0)
      .localGet(1)
      .globalGet(gNull)
      .localGet(2)
      .arrayNew(T.anyArr)
      .i32Const(0)
      .localGet(3)
      .arrayNew(T.i32Arr)
      .structNew(T.splEnum);
  });
  def("__w_enum_desc", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 0);
  });
  def("__w_enum_tag", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 1);
  });
  def("__w_enum_vlen", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 2).arrayLen();
  });
  def("__w_enum_vget", [VT_ANY, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 2).localGet(1).arrayGet(T.anyArr);
  });
  def("__w_enum_vset", [VT_ANY, VT_I32, VT_ANY], [], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 2).localGet(1).localGet(2).arraySet(T.anyArr);
  });
  def("__w_enum_fklen", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 3).arrayLen();
  });
  def("__w_enum_fkget", [VT_ANY, VT_I32], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 3).localGet(1).arrayGet(T.i32Arr);
  });
  def("__w_enum_fkset", [VT_ANY, VT_I32, VT_I32], [], (b) => {
    b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 3).localGet(1).localGet(2).arraySet(T.i32Arr);
  });

  // Structs & fields
  def("__w_struct_desc", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.structBase).structGet(T.structBase, 0);
  });
  def("__w_obj_desc", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refTest(T.splArray).if_([0x40]).localGet(0).refCast(T.splArray).structGet(T.splArray, 0).return_().end();
    b.localGet(0).refTest(T.splTuple).if_([0x40]).localGet(0).refCast(T.splTuple).structGet(T.splTuple, 0).return_().end();
    b.localGet(0).refTest(T.splRecord).if_([0x40]).localGet(0).refCast(T.splRecord).structGet(T.splRecord, 0).return_().end();
    b.localGet(0).refTest(T.splEnum).if_([0x40]).localGet(0).refCast(T.splEnum).structGet(T.splEnum, 0).return_().end();
    b.localGet(0).refTest(T.splRange).if_([0x40]).i32Const(DESC_ID_RANGE).return_().end();
    b.localGet(0).refTest(T.structBase).if_([0x40]).localGet(0).refCast(T.structBase).structGet(T.structBase, 0).return_().end();
    b.i32Const(DESC_ID_OBJECT);
  });
  def("__w_get_field", [VT_ANY, VT_I32], [VT_ANY], (b) => {
    b.localGet(0).localGet(1).call(helpers.getField);
  });
  def("__w_set_field", [VT_ANY, VT_I32, VT_ANY], [], (b) => {
    b.localGet(0).localGet(1).localGet(2).call(helpers.setField);
  });
  def("__w_new_struct_by_desc", [VT_I32, VT_ANY], [VT_ANY], (b) => {
    b.localGet(0).localGet(1).refCast(T.anyArr).call(helpers.newStructByDesc);
  });

  // Generic AnyArr & Closures
  def("__w_new_any_arr", [VT_I32], [VT_ANY], (b) => {
    b.globalGet(gNull).localGet(0).arrayNew(T.anyArr);
  });
  def("__w_any_arr_set", [VT_ANY, VT_I32, VT_ANY], [], (b) => {
    b.localGet(0).refCast(T.anyArr).localGet(1).localGet(2).arraySet(T.anyArr);
  });
  def("__w_invoke_closure", [VT_ANY, VT_ANY, VT_EXTERN], [VT_ANY], (b) => {
    b.localGet(0).localGet(1).refCast(T.anyArr).localGet(2).call(helpers.invokeClosure);
  });
  def("__w_closure_is_async", [VT_ANY], [VT_I32], (b) => {
    b.localGet(0).refCast(T.splClosure).structGet(T.splClosure, 2);
  });
  def("__w_new_range", [VT_F64, VT_F64, VT_F64], [VT_ANY], (b) => {
    b.localGet(0).localGet(1).localGet(2).call(helpers.rangeNew);
  });
  def("__w_range_start", [VT_ANY], [VT_F64], (b) => {
    b.localGet(0).refCast(T.splRange).structGet(T.splRange, 0);
  });
  def("__w_range_end", [VT_ANY], [VT_F64], (b) => {
    b.localGet(0).refCast(T.splRange).structGet(T.splRange, 1);
  });
  def("__w_range_step", [VT_ANY], [VT_F64], (b) => {
    b.localGet(0).refCast(T.splRange).structGet(T.splRange, 2);
  });
}

function emitTraitDispatcher(
  _mod: WasmModuleBuilder,
  b: WasmFuncBuilder,
  T: CoreTypeIds,
  H: HostImports,
  plan: WasmProgramPlan,
  traitName: string,
  methodName: string,
  traitImplFnIdx: Map<string, number>
): void {
  // Check user impls for nominal structs & enums
  for (const [key, fnIdx] of traitImplFnIdx) {
    const [tName, targetName, mName] = key.split("::");
    if (tName !== traitName || mName !== methodName) continue;
    const sLayout = plan.structLayouts.get(targetName);
    if (sLayout) {
      b.localGet(0).refTest(sLayout.typeIdx);
      b.if_([0x40]);
      b.localGet(0).localGet(1).localGet(2).returnCall(fnIdx);
      b.end();
      continue;
    }
    const eDescId = plan.enumDescIds.get(targetName);
    if (eDescId !== undefined) {
      b.localGet(0).refTest(T.splEnum);
      b.if_([0x40]);
      b.localGet(0).refCast(T.splEnum).structGet(T.splEnum, 0).i32Const(eDescId).i32Eq();
      b.if_([0x40]);
      b.localGet(0).localGet(1).localGet(2).returnCall(fnIdx);
      b.end();
      b.end();
    }
  }

  // Fallback trap for missing impl
  const codeId = plan.internString("TraitDispatchError");
  const msgId = plan.internString(`No impl of '${traitName}::${methodName}' for runtime value`);
  b.i32Const(codeId).i32Const(msgId).call(H.trap).unreachable();
}

// ============================================================================
// Expression & Statement Emission (Sync + CPS Async)
// ============================================================================

interface EmitterShared {
  mod: WasmModuleBuilder;
  plan: WasmProgramPlan;
  checked: CheckedProgram;
  T: CoreTypeIds;
  H: HostImports;
  helpers: HelperFns;
  gNull: number;
  gEmptyAnyArr: number;
  gEmptyI32Arr: number;
  fnIdxByName: Map<string, number>;
  inherentFnIdx: Map<string, number>;
  traitImplFnIdx: Map<string, number>;
  traitDispatchFnIdx: Map<string, number>;
  structInvFnIdx: Map<string, number>;
  getFnClosureWrapper: (fnName: string) => { fnIdx: number; isAsync: boolean };
  TRAP_MATCH_CODE: number;
  TRAP_MATCH_MSG: number;
  TRAP_CALL_CODE: number;
  TRAP_CALL_MSG: number;
  TRAP_CONTRACT_CODE: number;
  TRAP_CONTRACT_MSG: number;
}

function createFnEmitCtx(
  b: WasmFuncBuilder,
  fxLocalIdx: number | null,
  retKind: WasmScalarKind,
  isAsync: boolean,
  capturedMutableVars: Set<string>,
  typeParamNames: Set<string>,
  selfStructName?: string,
  typeParamLocals: Map<string, number> = new Map()
): FnEmitCtx {
  return {
    b,
    scopes: [new Map()],
    fxLocalIdx,
    retKind,
    isAsync,
    capturedMutableVars,
    blockDepth: 0,
    loopStack: [],
    tmpAny: b.addLocal(VT_ANY),
    tmpF64: b.addLocal(VT_F64),
    tmpI32: b.addLocal(VT_I32),
    tmpAny2: b.addLocal(VT_ANY),
    tmpI32_2: b.addLocal(VT_I32),
    typeParamNames,
    typeParamLocals,
    selfStructName,
  };
}

function emitDescId(S: EmitterShared, ctx: FnEmitCtx, typeAst: TypeAst | undefined): void {
  if (typeAst && typeAst.kind === "t_named" && ctx.typeParamLocals.has(typeAst.name)) {
    ctx.b.localGet(ctx.typeParamLocals.get(typeAst.name)!);
    return;
  }
  const descId = typeAst ? S.plan.descIdForTypeAst(typeAst, ctx.typeParamNames) : DESC_ID_OBJECT;
  ctx.b.i32Const(descId);
}

function lookupLocal(ctx: FnEmitCtx, name: string): LocalBinding | undefined {
  for (let i = ctx.scopes.length - 1; i >= 0; i--) {
    const found = ctx.scopes[i].get(name);
    if (found) return found;
  }
  return undefined;
}

function emitCoerce(b: WasmFuncBuilder, T: CoreTypeIds, got: WasmScalarKind, want: WasmScalarKind | "void"): void {
  if (got === want) return;
  if (want === "void") {
    b.drop();
    return;
  }
  if (got === "f64" && want === "any") {
    b.structNew(T.boxF64);
    return;
  }
  if (got === "i32" && want === "any") {
    b.structNew(T.boxBool);
    return;
  }
  if (got === "any" && want === "f64") {
    b.refCast(T.boxF64).structGet(T.boxF64, 0);
    return;
  }
  if (got === "any" && want === "i32") {
    b.refCast(T.boxBool).structGet(T.boxBool, 0);
    return;
  }
  // f64 <-> i32 shouldn't happen in well-typed SPL, trap safely
  b.unreachable();
}

function emitPushFx(ctx: FnEmitCtx, S: EmitterShared): void {
  if (ctx.fxLocalIdx !== null) {
    ctx.b.localGet(ctx.fxLocalIdx);
  } else {
    ctx.b.refNull(HT_EXTERN);
  }
}

function exprScalarKind(S: EmitterShared, expr: Expr): WasmScalarKind {
  const info = S.checked.exprInfo.get(expr);
  return S.plan.scalarKindForTy(info?.type);
}

function getStructNameFromTy(ty: import("./types.js").Ty | undefined): string | undefined {
  if (!ty) return undefined;
  if (ty.kind === "struct") return ty.name;
  return undefined;
}

function emitBlock(S: EmitterShared, ctx: FnEmitCtx, block: BlockExpr, want: WasmScalarKind | "void"): void {
  ctx.scopes.push(new Map());
  for (const st of block.stmts) {
    emitStmt(S, ctx, st);
  }
  if (block.tail) {
    emitExpr(S, ctx, block.tail, want);
  } else if (want !== "void") {
    ctx.b.globalGet(S.gNull);
    emitCoerce(ctx.b, S.T, "any", want);
  }
  ctx.scopes.pop();
}

function emitStmt(S: EmitterShared, ctx: FnEmitCtx, stmt: Stmt): void {
  const b = ctx.b;
  switch (stmt.kind) {
    case "let_stmt": {
      const info = S.checked.exprInfo.get(stmt.init);
      const structName = getStructNameFromTy(S.plan.resolveTy(info?.type));
      const useCell = ctx.capturedMutableVars.has(stmt.name);
      if (useCell) {
        const loc = b.addLocal(vtRef(S.T.cell, true));
        emitExpr(S, ctx, stmt.init, "any");
        b.structNew(S.T.cell).localSet(loc);
        ctx.scopes[ctx.scopes.length - 1].set(stmt.name, { idx: loc, kind: "any", boxedCell: true, structName });
      } else {
        const kind = stmt.type
          ? S.plan.scalarKindForTypeAst(stmt.type, ctx.typeParamNames)
          : exprScalarKind(S, stmt.init);
        const loc = b.addLocal(scalarToValType(kind));
        emitExpr(S, ctx, stmt.init, kind);
        b.localSet(loc);
        ctx.scopes[ctx.scopes.length - 1].set(stmt.name, { idx: loc, kind, boxedCell: false, structName });
      }
      return;
    }
    case "assign_stmt": {
      if (stmt.target.kind === "lv_ident") {
        const binding = lookupLocal(ctx, stmt.target.name);
        if (!binding) {
          b.unreachable();
          return;
        }
        if (binding.boxedCell) {
          b.localGet(binding.idx).refCast(S.T.cell);
          emitExpr(S, ctx, stmt.value, "any");
          b.structSet(S.T.cell, 0);
        } else {
          emitExpr(S, ctx, stmt.value, binding.kind);
          b.localSet(binding.idx);
        }
        return;
      }
      if (stmt.target.kind === "lv_field") {
        const lv = stmt.target;
        const objTy = S.plan.resolveTy(S.checked.exprInfo.get(lv.object)?.type);
        const sName = getStructNameFromTy(objTy);
        const layout = sName ? S.plan.structLayouts.get(sName) : undefined;
        const fieldLayout = layout?.fields.find((f) => f.name === lv.field);
        if (layout && fieldLayout) {
          emitExpr(S, ctx, lv.object, "any");
          b.refCast(layout.typeIdx);
          emitExpr(S, ctx, stmt.value, fieldLayout.scalarKind);
          b.structSet(layout.typeIdx, fieldLayout.slotIdx);
          return;
        }
        const fid = S.plan.internField(lv.field);
        emitExpr(S, ctx, lv.object, "any");
        b.i32Const(fid);
        emitExpr(S, ctx, stmt.value, "any");
        b.call(S.helpers.setField);
        return;
      }
      if (stmt.target.kind === "lv_index") {
        emitExpr(S, ctx, stmt.target.object, "any");
        b.refCast(S.T.splArray);
        emitExpr(S, ctx, stmt.target.index, "f64");
        emitExpr(S, ctx, stmt.value, "any");
        b.i32Const(1); // trap on OOB (SPEC §6)
        b.call(S.helpers.arrSetRes).drop();
        return;
      }
      b.unreachable();
      return;
    }
    case "expr_stmt":
      emitExpr(S, ctx, stmt.expr, "void");
      return;
  }
}

function emitExpr(S: EmitterShared, ctx: FnEmitCtx, expr: Expr, want: WasmScalarKind | "void"): void {
  const b = ctx.b;
  const info = S.checked.exprInfo.get(expr);

  switch (expr.kind) {
    case "num_lit": {
      const v = Object.is(expr.value, -0) ? 0 : expr.value;
      if (want === "void") return;
      b.f64Const(v);
      emitCoerce(b, S.T, "f64", want);
      return;
    }
    case "bool_lit": {
      if (want === "void") return;
      b.i32Const(expr.value ? 1 : 0);
      emitCoerce(b, S.T, "i32", want);
      return;
    }
    case "null_lit": {
      if (want === "void") return;
      b.globalGet(S.gNull);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "str_lit": {
      if (want === "void") return;
      const id = S.plan.internString(expr.value);
      b.i32Const(HOST_KIND_STRING).i32Const(id).call(S.H.strConst).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "bigint_lit": {
      if (want === "void") return;
      const id = S.plan.internString(expr.value.toString());
      b.i32Const(HOST_KIND_BIGINT).i32Const(id).call(S.H.bigintConst).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "template_str": {
      if (expr.parts.length === 0) {
        if (want === "void") return;
        const id = S.plan.internString("");
        b.i32Const(HOST_KIND_STRING).i32Const(id).call(S.H.strConst).structNew(S.T.boxHost);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      const accLoc = b.addLocal(VT_EXTERN);
      expr.parts.forEach((p, idx) => {
        if (p.kind === "text") {
          b.i32Const(S.plan.internString(p.value)).call(S.H.strConst);
        } else {
          emitExpr(S, ctx, p.expr, "any");
          b.call(S.H.toString);
        }
        if (idx === 0) {
          b.localSet(accLoc);
        } else {
          const rhsLoc = b.addLocal(VT_EXTERN);
          b.localSet(rhsLoc);
          b.localGet(accLoc).localGet(rhsLoc).call(S.H.jsStrConcat).localSet(accLoc);
        }
      });
      if (want === "void") return;
      b.i32Const(HOST_KIND_STRING).localGet(accLoc).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "ident": {
      if (expr.name === "None") {
        if (want === "void") return;
        b.i32Const(DESC_ID_OPTION)
          .i32Const(S.plan.internTag("None"))
          .globalGet(S.gEmptyAnyArr)
          .globalGet(S.gEmptyI32Arr)
          .structNew(S.T.splEnum);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      if (expr.name === "Some" || expr.name === "Ok" || expr.name === "Err") {
        if (want === "void") return;
        emitEnumCtorClosure(S, b, expr.name === "Some" ? "Option" : "Result", expr.name);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      const binding = lookupLocal(ctx, expr.name);
      if (binding) {
        if (want === "void") return;
        if (binding.boxedCell) {
          b.localGet(binding.idx).refCast(S.T.cell).structGet(S.T.cell, 0);
          emitCoerce(b, S.T, "any", want);
        } else {
          b.localGet(binding.idx);
          emitCoerce(b, S.T, binding.kind, want);
        }
        return;
      }
      // Top-level SPL function used as a first-class value -> wrap in `$SplClosure`
      if (S.plan.fnPlans.has(expr.name)) {
        if (want === "void") return;
        const { fnIdx, isAsync } = S.getFnClosureWrapper(expr.name);
        b.refFunc(fnIdx).globalGet(S.gEmptyAnyArr).i32Const(isAsync ? 1 : 0).structNew(S.T.splClosure);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      b.unreachable();
      return;
    }
    case "path_expr": {
      if (expr.segments.length === 2) {
        const [head, tail] = expr.segments;
        const enumDescId = S.plan.enumDescIds.get(head);
        if (enumDescId !== undefined) {
          const eDecl = S.checked.enums.get(head);
          const v = eDecl?.variants.find((x) => x.name === tail);
          if (want === "void") return;
          if (!v || v.payload.kind === "unit") {
            b.i32Const(enumDescId)
              .i32Const(S.plan.internTag(tail))
              .globalGet(S.gEmptyAnyArr)
              .globalGet(S.gEmptyI32Arr)
              .structNew(S.T.splEnum);
          } else {
            emitEnumCtorClosure(S, b, head, tail);
          }
          emitCoerce(b, S.T, "any", want);
          return;
        }
      }
      b.unreachable();
      return;
    }
    case "block": {
      emitBlock(S, ctx, expr, want);
      return;
    }
    case "if_expr": {
      emitExpr(S, ctx, expr.cond, "i32");
      const bt = want === "void" ? [0x40] : S.mod.blockType(scalarToValType(want));
      b.if_(bt);
      ctx.blockDepth++;
      emitBlock(S, ctx, expr.thenBranch, want);
      if (expr.elseBranch) {
        b.else_();
        if (expr.elseBranch.kind === "if_expr") {
          emitExpr(S, ctx, expr.elseBranch, want);
        } else {
          emitBlock(S, ctx, expr.elseBranch, want);
        }
      } else if (want !== "void") {
        b.else_();
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      ctx.blockDepth--;
      b.end();
      return;
    }
    case "while_expr": {
      // block $break { loop $cont { if (!cond) br $break; body; br $cont } }
      b.block([0x40]);
      ctx.blockDepth++;
      const breakDepth = ctx.blockDepth;
      b.loop([0x40]);
      ctx.blockDepth++;
      const continueDepth = ctx.blockDepth;
      ctx.loopStack.push({ breakDepth, continueDepth });
      emitExpr(S, ctx, expr.cond, "i32");
      b.i32Eqz().brIf(ctx.blockDepth - breakDepth);
      emitBlock(S, ctx, expr.body, "void");
      b.br(ctx.blockDepth - continueDepth);
      ctx.loopStack.pop();
      ctx.blockDepth -= 2;
      b.end().end();
      if (want !== "void") {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      return;
    }
    case "loop_expr": {
      b.block([0x40]);
      ctx.blockDepth++;
      const breakDepth = ctx.blockDepth;
      b.loop([0x40]);
      ctx.blockDepth++;
      const continueDepth = ctx.blockDepth;
      ctx.loopStack.push({ breakDepth, continueDepth });
      emitBlock(S, ctx, expr.body, "void");
      b.br(ctx.blockDepth - continueDepth);
      ctx.loopStack.pop();
      ctx.blockDepth -= 2;
      b.end().end();
      if (want !== "void") {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      return;
    }
    case "for_expr": {
      const nextLoc = b.addLocal(VT_ANY);
      const stepLoc = b.addLocal(vtRef(S.T.splEnum, true));
      const someTag = S.plan.internTag("Some");
      emitExpr(S, ctx, expr.iter, "any");
      emitPushFx(ctx, S);
      b.call(S.helpers.toIter).localSet(nextLoc);

      // block $break { loop $outer { step = next(); if step.tag != Some br $break; block $cont { body }; br $outer } }
      b.block([0x40]);
      ctx.blockDepth++;
      const breakDepth = ctx.blockDepth;
      b.loop([0x40]);
      ctx.blockDepth++;
      const outerDepth = ctx.blockDepth;
      b.localGet(nextLoc).globalGet(S.gEmptyAnyArr);
      emitPushFx(ctx, S);
      b.call(S.helpers.invokeClosure).refCast(S.T.splEnum).localTee(stepLoc);
      b.structGet(S.T.splEnum, 1).i32Const(someTag).i32Ne().brIf(ctx.blockDepth - breakDepth);

      b.block([0x40]);
      ctx.blockDepth++;
      const contDepth = ctx.blockDepth;
      ctx.loopStack.push({ breakDepth, continueDepth: contDepth });

      ctx.scopes.push(new Map());
      const useCell = ctx.capturedMutableVars.has(expr.binding);
      const iterTy = S.plan.resolveTy(S.checked.exprInfo.get(expr.iter)?.type);
      const elemKind: WasmScalarKind = !useCell
        ? iterTy?.kind === "array" || iterTy?.kind === "readonly_array"
          ? S.plan.scalarKindForTy(iterTy.elem)
          : iterTy?.kind === "struct" && iterTy.name === "Range"
            ? "f64"
            : "any"
        : "any";
      if (useCell) {
        const cellLoc = b.addLocal(vtRef(S.T.cell, true));
        b.localGet(stepLoc).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr).structNew(S.T.cell).localSet(cellLoc);
        ctx.scopes[ctx.scopes.length - 1].set(expr.binding, { idx: cellLoc, kind: "any", boxedCell: true });
      } else {
        const elLoc = b.addLocal(scalarToValType(elemKind));
        b.localGet(stepLoc).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr);
        emitCoerce(b, S.T, "any", elemKind);
        b.localSet(elLoc);
        ctx.scopes[ctx.scopes.length - 1].set(expr.binding, { idx: elLoc, kind: elemKind, boxedCell: false });
      }
      emitBlock(S, ctx, expr.body, "void");
      ctx.scopes.pop();
      ctx.loopStack.pop();
      ctx.blockDepth--;
      b.end(); // $cont

      b.br(ctx.blockDepth - outerDepth);
      ctx.blockDepth -= 2;
      b.end().end();

      if (want !== "void") {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      return;
    }
    case "break_expr": {
      const top = ctx.loopStack[ctx.loopStack.length - 1];
      if (!top) {
        b.unreachable();
        return;
      }
      b.br(ctx.blockDepth - top.breakDepth);
      return;
    }
    case "continue_expr": {
      const top = ctx.loopStack[ctx.loopStack.length - 1];
      if (!top) {
        b.unreachable();
        return;
      }
      b.br(ctx.blockDepth - top.continueDepth);
      return;
    }
    case "return_expr": {
      if (expr.value) {
        emitExpr(S, ctx, expr.value, ctx.retKind);
      } else {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", ctx.retKind);
      }
      b.return_();
      return;
    }
    case "unary": {
      if (expr.op === "!") {
        emitExpr(S, ctx, expr.operand, "i32");
        b.i32Eqz();
        emitCoerce(b, S.T, "i32", want);
        return;
      }
      if (expr.op === "~") {
        const opKind = exprScalarKind(S, expr.operand);
        if (opKind === "f64") {
          emitExpr(S, ctx, expr.operand, "f64");
          b.i32TruncSatF64S().i32Const(-1).i32Xor().f64ConvertI32S().call(S.helpers.checkFinite);
          emitCoerce(b, S.T, "f64", want);
          return;
        }
        emitExpr(S, ctx, expr.operand, "any");
        b.localSet(ctx.tmpAny);
        b.i32Const(4).localGet(ctx.tmpAny).call(S.H.polyUnop);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      // Unary '-'
      const opKind = exprScalarKind(S, expr.operand);
      if (opKind === "f64" && !info?.operatorImpl) {
        emitExpr(S, ctx, expr.operand, "f64");
        b.f64Neg().call(S.helpers.checkFinite);
        emitCoerce(b, S.T, "f64", want);
        return;
      }
      if (info?.operatorImpl) {
        const key = `${info.operatorImpl.traitName}::${info.operatorImpl.typeName}::${info.operatorImpl.methodName}`;
        const fnIdx = S.traitImplFnIdx.get(key);
        if (fnIdx !== undefined) {
          emitExpr(S, ctx, expr.operand, "any");
          b.globalGet(S.gEmptyAnyArr);
          emitPushFx(ctx, S);
          b.call(fnIdx);
          emitCoerce(b, S.T, "any", want);
          return;
        }
      }
      emitExpr(S, ctx, expr.operand, "any");
      b.localSet(ctx.tmpAny);
      b.i32Const(0).localGet(ctx.tmpAny).call(S.H.polyUnop);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "binary": {
      emitBinaryExpr(S, ctx, expr, want);
      return;
    }
    case "pipe": {
      if (expr.right.kind === "call") {
        const synthetic: Expr = {
          kind: "call",
          callee: expr.right.callee,
          typeArgs: expr.right.typeArgs,
          args: [expr.left, ...expr.right.args],
          span: expr.span,
        };
        const rInfo = S.checked.exprInfo.get(expr.right);
        if (rInfo) S.checked.exprInfo.set(synthetic, rInfo);
        emitExpr(S, ctx, synthetic, want);
        return;
      }
      const synthetic: Expr = {
        kind: "call",
        callee: expr.right,
        args: [expr.left],
        span: expr.span,
      };
      if (info) S.checked.exprInfo.set(synthetic, info);
      emitExpr(S, ctx, synthetic, want);
      return;
    }
    case "array_lit": {
      const descId = S.plan.descIdForTy(info?.type, ctx.typeParamNames);
      const arrLoc = b.addLocal(vtRef(S.T.splArray, true));
      const cap = Math.max(expr.elems.length, 4);
      b.i32Const(descId).i32Const(0).globalGet(S.gNull).i32Const(cap).arrayNew(S.T.anyArr).structNew(S.T.splArray).localSet(arrLoc);
      for (const el of expr.elems) {
        b.localGet(arrLoc).refCast(S.T.splArray);
        emitExpr(S, ctx, el, "any");
        b.call(S.helpers.arrPush);
      }
      if (want === "void") return;
      b.localGet(arrLoc);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "tuple_lit": {
      const descId = S.plan.descIdForTy(info?.type, ctx.typeParamNames);
      b.i32Const(descId);
      for (const el of expr.elems) {
        emitExpr(S, ctx, el, "any");
      }
      b.arrayNewFixed(S.T.anyArr, expr.elems.length).structNew(S.T.splTuple);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "record_lit": {
      const descId = S.plan.descIdForTy(info?.type, ctx.typeParamNames);
      b.i32Const(descId);
      for (const f of expr.fields) {
        b.i32Const(S.plan.internField(f.name));
      }
      b.arrayNewFixed(S.T.i32Arr, expr.fields.length);
      for (const f of expr.fields) {
        emitExpr(S, ctx, f.value, "any");
      }
      b.arrayNewFixed(S.T.anyArr, expr.fields.length);
      b.structNew(S.T.splRecord);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "struct_lit": {
      if (expr.variant) {
        // Struct-payload enum variant: `EnumName::Variant { a: 1, b: 2 }`
        const eDescId = S.plan.enumDescIds.get(expr.name) ?? DESC_ID_OBJECT;
        const tagId = S.plan.internTag(expr.variant);
        b.i32Const(eDescId).i32Const(tagId);
        for (const f of expr.fields) {
          emitExpr(S, ctx, f.value, "any");
        }
        b.arrayNewFixed(S.T.anyArr, expr.fields.length);
        for (const f of expr.fields) {
          b.i32Const(S.plan.internField(f.name));
        }
        b.arrayNewFixed(S.T.i32Arr, expr.fields.length);
        b.structNew(S.T.splEnum);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      const layout = S.plan.structLayouts.get(expr.name);
      if (!layout) {
        b.unreachable();
        return;
      }
      // Evaluate base (if copy-update `S { ..base, f: v }`) and field values in source order
      let baseLoc: number | undefined;
      if (expr.base) {
        baseLoc = b.addLocal(vtRef(layout.typeIdx, true));
        emitExpr(S, ctx, expr.base, "any");
        b.refCast(layout.typeIdx).localSet(baseLoc);
      }
      const byName = new Map<string, number>();
      for (const f of expr.fields) {
        const fl = layout.fields.find((x) => x.name === f.name)!;
        const loc = b.addLocal(scalarToValType(fl.scalarKind));
        emitExpr(S, ctx, f.value, fl.scalarKind);
        b.localSet(loc);
        byName.set(f.name, loc);
      }
      const invFn = S.structInvFnIdx.get(expr.name);
      if (want === "void" && invFn === undefined) return;
      b.i32Const(layout.descId);
      for (const fl of layout.fields) {
        if (byName.has(fl.name)) {
          b.localGet(byName.get(fl.name)!);
        } else {
          b.localGet(baseLoc!).structGet(layout.typeIdx, fl.slotIdx);
        }
      }
      b.structNew(layout.typeIdx);
      if (invFn !== undefined) {
        const instLoc = b.addLocal(VT_ANY);
        b.localTee(instLoc).call(invFn).i32Eqz().if_([0x40]);
        b.i32Const(S.TRAP_CONTRACT_CODE).i32Const(S.TRAP_CONTRACT_MSG).call(S.H.trap).unreachable();
        b.end();
        if (want === "void") return;
        b.localGet(instLoc);
      }
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "quantifier": {
      const nextLoc = b.addLocal(VT_ANY);
      const stepLoc = b.addLocal(vtRef(S.T.splEnum, true));
      const resLoc = b.addLocal(VT_I32);
      const someTag = S.plan.internTag("Some");
      const isForall = expr.quant === "forall";
      b.i32Const(isForall ? 1 : 0).localSet(resLoc);
      emitExpr(S, ctx, expr.domain, "any");
      emitPushFx(ctx, S);
      b.call(S.helpers.toIter).localSet(nextLoc);

      b.block([0x40]);
      ctx.blockDepth++;
      const exitDepth = ctx.blockDepth;
      b.loop([0x40]);
      ctx.blockDepth++;
      const loopDepth = ctx.blockDepth;

      b.localGet(nextLoc).globalGet(S.gEmptyAnyArr);
      emitPushFx(ctx, S);
      b.call(S.helpers.invokeClosure).refCast(S.T.splEnum).localTee(stepLoc);
      b.structGet(S.T.splEnum, 1).i32Const(someTag).i32Ne().brIf(ctx.blockDepth - exitDepth);

      ctx.scopes.push(new Map());
      const domTy = S.plan.resolveTy(S.checked.exprInfo.get(expr.domain)?.type);
      const elemKind: WasmScalarKind =
        domTy?.kind === "array" || domTy?.kind === "readonly_array"
          ? S.plan.scalarKindForTy(domTy.elem)
          : domTy?.kind === "struct" && domTy.name === "Range"
            ? "f64"
            : "any";
      const elLoc = b.addLocal(scalarToValType(elemKind));
      b.localGet(stepLoc).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr);
      emitCoerce(b, S.T, "any", elemKind);
      b.localSet(elLoc);
      ctx.scopes[ctx.scopes.length - 1].set(expr.binding, { idx: elLoc, kind: elemKind, boxedCell: false });

      emitExpr(S, ctx, expr.body, "i32");
      ctx.scopes.pop();
      if (isForall) {
        b.i32Eqz().if_([0x40]).i32Const(0).localSet(resLoc).br(ctx.blockDepth + 1 - exitDepth).end();
      } else {
        b.if_([0x40]).i32Const(1).localSet(resLoc).br(ctx.blockDepth + 1 - exitDepth).end();
      }
      b.br(ctx.blockDepth - loopDepth);
      ctx.blockDepth--;
      b.end();
      ctx.blockDepth--;
      b.end();
      b.localGet(resLoc);
      emitCoerce(b, S.T, "i32", want);
      return;
    }
    case "field": {
      // Numeric field access on tuple (`t.0`, `t.1`)
      if (/^\d+$/.test(expr.field)) {
        emitExpr(S, ctx, expr.object, "any");
        b.refCast(S.T.splTuple).structGet(S.T.splTuple, 1).i32Const(Number(expr.field)).arrayGet(S.T.anyArr);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      const objTy = S.plan.resolveTy(S.checked.exprInfo.get(expr.object)?.type);
      const sName = getStructNameFromTy(objTy);
      if (sName === "Range" && (expr.field === "start" || expr.field === "end" || expr.field === "step")) {
        const slot = expr.field === "start" ? 0 : expr.field === "end" ? 1 : 2;
        emitExpr(S, ctx, expr.object, "any");
        b.refCast(S.T.splRange).structGet(S.T.splRange, slot);
        emitCoerce(b, S.T, "f64", want);
        return;
      }
      const layout = sName ? S.plan.structLayouts.get(sName) : undefined;
      const fl = layout?.fields.find((f) => f.name === expr.field);
      if (layout && fl) {
        emitExpr(S, ctx, expr.object, "any");
        b.refCast(layout.typeIdx).structGet(layout.typeIdx, fl.slotIdx);
        emitCoerce(b, S.T, fl.scalarKind, want);
        return;
      }
      const fid = S.plan.internField(expr.field);
      emitExpr(S, ctx, expr.object, "any");
      b.i32Const(fid).call(S.helpers.getField);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "index": {
      const objTy = S.plan.resolveTy(S.checked.exprInfo.get(expr.object)?.type);
      if (objTy?.kind === "prim" && objTy.name === "string") {
        b.i32Const(7);
        emitExpr(S, ctx, expr.object, "any");
        b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1);
        emitExpr(S, ctx, expr.index, "any");
        b.call(S.H.strMethod);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      if (objTy?.kind === "struct" && objTy.name === "Map") {
        b.i32Const(0);
        emitExpr(S, ctx, expr.object, "any");
        b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1);
        emitExpr(S, ctx, expr.index, "any");
        b.globalGet(S.gNull);
        b.call(S.H.mapOp);
        emitCoerce(b, S.T, "any", want);
        return;
      }
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray);
      emitExpr(S, ctx, expr.index, "f64");
      b.call(S.helpers.arrGetOpt);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "is_expr": {
      emitExpr(S, ctx, expr.expr, "any");
      emitDescId(S, ctx, expr.type);
      b.call(S.H.runtimeMatches);
      emitCoerce(b, S.T, "i32", want);
      return;
    }
    case "try_prop": {
      const valLoc = b.addLocal(VT_ANY);
      const tagLoc = b.addLocal(VT_I32);
      emitExpr(S, ctx, expr.expr, "any");
      b.localTee(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 1).localSet(tagLoc);
      // If tag == None || tag == Err -> early return valLoc
      b.localGet(tagLoc)
        .i32Const(S.plan.internTag("None"))
        .i32Eq()
        .localGet(tagLoc)
        .i32Const(S.plan.internTag("Err"))
        .i32Eq()
        .i32Or();
      b.if_([0x40]);
      b.localGet(valLoc);
      emitCoerce(b, S.T, "any", ctx.retKind);
      b.return_();
      b.end();
      if (want === "void") return;
      b.localGet(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "match_expr": {
      emitMatchExpr(S, ctx, expr, want);
      return;
    }
    case "lambda": {
      emitLambdaExpr(S, ctx, expr, want);
      return;
    }
    case "call": {
      emitCallExpr(S, ctx, expr, want);
      return;
    }
    case "method_call": {
      emitMethodCallExpr(S, ctx, expr, want);
      return;
    }
    case "with_effects": {
      const newFxLoc = b.addLocal(VT_EXTERN);
      // Build record of `{ effName: handler, ... }`
      b.i32Const(DESC_ID_OBJECT);
      for (const h of expr.handlers) b.i32Const(S.plan.internField(h.effectName));
      b.arrayNewFixed(S.T.i32Arr, expr.handlers.length);
      for (const h of expr.handlers) emitExpr(S, ctx, h.handlerExpr, "any");
      b.arrayNewFixed(S.T.anyArr, expr.handlers.length);
      b.structNew(S.T.splRecord);
      const recLoc = b.addLocal(VT_ANY);
      b.localSet(recLoc);

      emitPushFx(ctx, S);
      b.localGet(recLoc).call(S.H.withEffectsPush).localSet(newFxLoc);

      const prevFx = ctx.fxLocalIdx;
      ctx.fxLocalIdx = newFxLoc;
      emitBlock(S, ctx, expr.body, want);
      ctx.fxLocalIdx = prevFx;
      return;
    }
  }
}

function emitBinaryExpr(
  S: EmitterShared,
  ctx: FnEmitCtx,
  expr: Extract<Expr, { kind: "binary" }>,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;
  const info = S.checked.exprInfo.get(expr);

  // Short-circuit `and` / `or` (SPEC §3.3)
  if (expr.op === "and") {
    emitExpr(S, ctx, expr.left, "i32");
    b.if_([0x7f]);
    ctx.blockDepth++;
    emitExpr(S, ctx, expr.right, "i32");
    b.else_();
    b.i32Const(0);
    ctx.blockDepth--;
    b.end();
    emitCoerce(b, S.T, "i32", want);
    return;
  }
  if (expr.op === "or") {
    emitExpr(S, ctx, expr.left, "i32");
    b.if_([0x7f]);
    ctx.blockDepth++;
    b.i32Const(1);
    b.else_();
    emitExpr(S, ctx, expr.right, "i32");
    ctx.blockDepth--;
    b.end();
    emitCoerce(b, S.T, "i32", want);
    return;
  }

  // Custom operator trait impl (Add, Sub, Eq, Ord, etc.)
  if (info?.operatorImpl) {
    const key = `${info.operatorImpl.traitName}::${info.operatorImpl.typeName}::${info.operatorImpl.methodName}`;
    const fnIdx = S.traitImplFnIdx.get(key);
    if (fnIdx !== undefined) {
      emitExpr(S, ctx, expr.left, "any");
      emitExpr(S, ctx, expr.right, "any");
      b.arrayNewFixed(S.T.anyArr, 1);
      emitPushFx(ctx, S);
      b.call(fnIdx);
      if (expr.op === "!=") {
        b.refCast(S.T.boxBool).structGet(S.T.boxBool, 0).i32Eqz();
        emitCoerce(b, S.T, "i32", want);
        return;
      }
      if (["<", "<=", ">", ">="].includes(expr.op)) {
        const tagLoc = b.addLocal(VT_I32);
        b.refCast(S.T.splEnum).structGet(S.T.splEnum, 1).localSet(tagLoc);
        const lessTag = S.plan.internTag("Less");
        const eqTag = S.plan.internTag("Equal");
        const gtTag = S.plan.internTag("Greater");
        if (expr.op === "<") b.localGet(tagLoc).i32Const(lessTag).i32Eq();
        else if (expr.op === "<=") b.localGet(tagLoc).i32Const(lessTag).i32Eq().localGet(tagLoc).i32Const(eqTag).i32Eq().i32Or();
        else if (expr.op === ">") b.localGet(tagLoc).i32Const(gtTag).i32Eq();
        else b.localGet(tagLoc).i32Const(gtTag).i32Eq().localGet(tagLoc).i32Const(eqTag).i32Eq().i32Or();
        emitCoerce(b, S.T, "i32", want);
        return;
      }
      emitCoerce(b, S.T, "any", want);
      return;
    }
  }

  const lTy = S.plan.resolveTy(S.checked.exprInfo.get(expr.left)?.type);
  const rTy = S.plan.resolveTy(S.checked.exprInfo.get(expr.right)?.type);
  const bothNum = lTy?.kind === "prim" && lTy.name === "number" && rTy?.kind === "prim" && rTy.name === "number";
  const bothStr = lTy?.kind === "prim" && lTy.name === "string" && rTy?.kind === "prim" && rTy.name === "string";
  const bothBool = lTy?.kind === "prim" && lTy.name === "boolean" && rTy?.kind === "prim" && rTy.name === "boolean";

  // Fast unboxed f64 arithmetic, bitwise, and comparisons
  if (bothNum) {
    emitExpr(S, ctx, expr.left, "f64");
    emitExpr(S, ctx, expr.right, "f64");
    switch (expr.op) {
      case "+":
        b.f64Add().call(S.helpers.checkFinite);
        emitCoerce(b, S.T, "f64", want);
        return;
      case "-":
        b.f64Sub().call(S.helpers.checkFinite);
        emitCoerce(b, S.T, "f64", want);
        return;
      case "*":
        b.f64Mul().call(S.helpers.checkFinite);
        emitCoerce(b, S.T, "f64", want);
        return;
      case "/":
        b.call(S.helpers.f64Div);
        emitCoerce(b, S.T, "f64", want);
        return;
      case "%":
        b.call(S.H.f64Rem);
        emitCoerce(b, S.T, "f64", want);
        return;
      case "**":
        b.call(S.H.f64Pow);
        emitCoerce(b, S.T, "f64", want);
        return;
      case "&":
      case "|":
      case "^":
      case "<<":
      case ">>":
      case ">>>": {
        const rhsLoc = b.addLocal(VT_I32);
        b.i32TruncSatF64S().localSet(rhsLoc);
        b.i32TruncSatF64S().localGet(rhsLoc);
        if (expr.op === "&") b.i32And().f64ConvertI32S();
        else if (expr.op === "|") b.i32Or().f64ConvertI32S();
        else if (expr.op === "^") b.i32Xor().f64ConvertI32S();
        else if (expr.op === "<<") b.i32Shl().f64ConvertI32S();
        else if (expr.op === ">>") b.i32ShrS().f64ConvertI32S();
        else b.i32ShrU().f64ConvertI32U();
        b.call(S.helpers.checkFinite);
        emitCoerce(b, S.T, "f64", want);
        return;
      }
      case "==":
        b.f64Eq();
        emitCoerce(b, S.T, "i32", want);
        return;
      case "!=":
        b.f64Ne();
        emitCoerce(b, S.T, "i32", want);
        return;
      case "<":
        b.f64Lt();
        emitCoerce(b, S.T, "i32", want);
        return;
      case "<=":
        b.f64Le();
        emitCoerce(b, S.T, "i32", want);
        return;
      case ">":
        b.f64Gt();
        emitCoerce(b, S.T, "i32", want);
        return;
      case ">=":
        b.f64Ge();
        emitCoerce(b, S.T, "i32", want);
        return;
    }
  }

  // Fast `wasm:js-string` concatenation & equality
  if (bothStr && expr.op === "+") {
    const lExt = b.addLocal(VT_EXTERN);
    const rExt = b.addLocal(VT_EXTERN);
    emitExpr(S, ctx, expr.left, "any");
    b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(lExt);
    emitExpr(S, ctx, expr.right, "any");
    b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(rExt);
    b.i32Const(HOST_KIND_STRING).localGet(lExt).localGet(rExt).call(S.H.jsStrConcat).structNew(S.T.boxHost);
    emitCoerce(b, S.T, "any", want);
    return;
  }
  if (bothStr && (expr.op === "==" || expr.op === "!=")) {
    const lExt = b.addLocal(VT_EXTERN);
    const rExt = b.addLocal(VT_EXTERN);
    emitExpr(S, ctx, expr.left, "any");
    b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(lExt);
    emitExpr(S, ctx, expr.right, "any");
    b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(rExt);
    b.localGet(lExt).localGet(rExt).call(S.H.jsStrEquals);
    if (expr.op === "!=") b.i32Eqz();
    emitCoerce(b, S.T, "i32", want);
    return;
  }

  // Fast unboxed boolean == / !=
  if (bothBool && (expr.op === "==" || expr.op === "!=")) {
    emitExpr(S, ctx, expr.left, "i32");
    emitExpr(S, ctx, expr.right, "i32");
    if (expr.op === "==") b.i32Eq();
    else b.i32Ne();
    emitCoerce(b, S.T, "i32", want);
    return;
  }

  // Polymorphic fallback via `host.poly_binop` / `host.poly_eq_i32`
  if (expr.op === "==" || expr.op === "!=") {
    emitExpr(S, ctx, expr.left, "any");
    emitExpr(S, ctx, expr.right, "any");
    b.call(S.H.polyEqI32);
    if (expr.op === "!=") b.i32Eqz();
    emitCoerce(b, S.T, "i32", want);
    return;
  }

  const opMap: Partial<Record<BinaryOp, number>> = {
    "+": 0,
    "-": 1,
    "*": 2,
    "/": 3,
    "%": 4,
    "**": 5,
    "<": 8,
    "<=": 9,
    ">": 10,
    ">=": 11,
    "&": 13,
    "|": 14,
    "^": 15,
    "<<": 16,
    ">>": 17,
    ">>>": 18,
  };
  const opId = opMap[expr.op];
  if (opId !== undefined) {
    const lLoc = b.addLocal(VT_ANY);
    const rLoc = b.addLocal(VT_ANY);
    emitExpr(S, ctx, expr.left, "any");
    b.localSet(lLoc);
    emitExpr(S, ctx, expr.right, "any");
    b.localSet(rLoc);
    b.i32Const(opId).localGet(lLoc).localGet(rLoc).call(S.H.polyBinop);
    emitCoerce(b, S.T, "any", want);
    return;
  }

  b.unreachable();
}

function emitEnumCtorClosure(S: EmitterShared, b: WasmFuncBuilder, enumName: string, variantName: string): void {
  const eDescId = S.plan.enumDescIds.get(enumName) ?? DESC_ID_OBJECT;
  const tagId = S.plan.internTag(variantName);
  const { fnIdx, body } = S.mod.addFuncWithType(S.T.closureFn, 3);
  S.mod.declareFuncRef(fnIdx);
  body
    .i32Const(eDescId)
    .i32Const(tagId)
    .localGet(1) // args (ref $AnyArr)
    .globalGet(S.gEmptyI32Arr)
    .structNew(S.T.splEnum);
  b.refFunc(fnIdx).globalGet(S.gEmptyAnyArr).i32Const(0).structNew(S.T.splClosure);
}

function emitLambdaExpr(
  S: EmitterShared,
  ctx: FnEmitCtx,
  expr: Extract<Expr, { kind: "lambda" }>,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;
  if (want === "void") return;

  // Collect free variables referenced inside lambda from enclosing scopes
  const freeNames = collectFreeVars(expr);
  const capturedBindings: Array<{ name: string; binding: LocalBinding }> = [];
  for (const name of freeNames) {
    const binding = lookupLocal(ctx, name);
    if (binding) capturedBindings.push({ name, binding });
  }

  const lamAsync = S.plan.isAsyncExpr(expr.body);
  const { fnIdx, body: lb } = S.mod.addFuncWithType(S.T.closureFn, 3); // (env, args, fx) -> anyref
  S.mod.declareFuncRef(fnIdx);

  const lctx = createFnEmitCtx(lb, 2, "any", lamAsync, new Set(), ctx.typeParamNames);

  // Unpack captured environment
  capturedBindings.forEach((cap, idx) => {
    if (cap.binding.boxedCell) {
      const cellLoc = lb.addLocal(vtRef(S.T.cell, true));
      lb.localGet(0).i32Const(idx).arrayGet(S.T.anyArr).refCast(S.T.cell).localSet(cellLoc);
      lctx.scopes[0].set(cap.name, { idx: cellLoc, kind: "any", boxedCell: true, structName: cap.binding.structName });
    } else {
      const loc = lb.addLocal(scalarToValType(cap.binding.kind));
      lb.localGet(0).i32Const(idx).arrayGet(S.T.anyArr);
      emitCoerce(lb, S.T, "any", cap.binding.kind);
      lb.localSet(loc);
      lctx.scopes[0].set(cap.name, { idx: loc, kind: cap.binding.kind, boxedCell: false, structName: cap.binding.structName });
    }
  });

  // Unpack lambda parameters
  expr.params.forEach((p, idx) => {
    const pKind: WasmScalarKind = p.type ? S.plan.scalarKindForTypeAst(p.type, ctx.typeParamNames) : "any";
    const loc = lb.addLocal(scalarToValType(pKind));
    lb.localGet(1).i32Const(idx).arrayGet(S.T.anyArr);
    emitCoerce(lb, S.T, "any", pKind);
    lb.localSet(loc);
    lctx.scopes[0].set(p.name, { idx: loc, kind: pKind, boxedCell: false });
  });

  if (lamAsync) {
    emitAsyncExprTail(S, lctx, expr.body);
  } else {
    emitExpr(S, lctx, expr.body, "any");
  }

  // Instantiate `$SplClosure` with captured environment array
  b.refFunc(fnIdx);
  for (const cap of capturedBindings) {
    b.localGet(cap.binding.idx);
    if (!cap.binding.boxedCell) {
      emitCoerce(b, S.T, cap.binding.kind, "any");
    }
  }
  b.arrayNewFixed(S.T.anyArr, capturedBindings.length);
  b.i32Const(lamAsync ? 1 : 0);
  b.structNew(S.T.splClosure);
  emitCoerce(b, S.T, "any", want);
}

function emitCallExpr(
  S: EmitterShared,
  ctx: FnEmitCtx,
  expr: Extract<Expr, { kind: "call" }>,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;

  if (expr.callee.kind === "ident") {
    const name = expr.callee.name;
    // Built-in enum constructors
    if (name === "Some" || name === "Ok" || name === "Err") {
      const eDescId = name === "Some" ? DESC_ID_OPTION : DESC_ID_RESULT;
      const tagId = S.plan.internTag(name);
      b.i32Const(eDescId).i32Const(tagId);
      for (const a of expr.args) emitExpr(S, ctx, a, "any");
      b.arrayNewFixed(S.T.anyArr, expr.args.length).globalGet(S.gEmptyI32Arr).structNew(S.T.splEnum);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "assert" || name === "assume") {
      emitExpr(S, ctx, expr.args[0], "i32");
      if (expr.args[1] && expr.args[1].kind === "str_lit") {
        b.i32Const(S.plan.internString(expr.args[1].value));
      } else {
        b.i32Const(-1);
      }
      b.call(S.H.assertCond);
      if (want !== "void") {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      return;
    }
    if (name === "assert_eq") {
      emitExpr(S, ctx, expr.args[0], "any");
      emitExpr(S, ctx, expr.args[1], "any");
      b.call(S.H.assertEq);
      if (want !== "void") {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      return;
    }
    if (name === "meta" && expr.typeArgs?.[0]) {
      emitDescId(S, ctx, expr.typeArgs[0]);
      b.call(S.H.metaById);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "from_js" && expr.typeArgs?.[0]) {
      emitDescId(S, ctx, expr.typeArgs[0]);
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.H.fromJs);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "materialize") {
      emitDescId(S, ctx, expr.typeArgs?.[0]);
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.H.materialize);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "ref_eq") {
      emitExpr(S, ctx, expr.args[0], "any");
      emitExpr(S, ctx, expr.args[1], "any");
      b.call(S.H.refEq);
      emitCoerce(b, S.T, "i32", want);
      return;
    }
    if (name === "to_js") {
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.H.toJs);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "JsRef") {
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.H.jsRefNew);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "Map") {
      b.i32Const(HOST_KIND_MAP).call(S.H.mapNew).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "Set") {
      b.i32Const(HOST_KIND_SET).call(S.H.setNew).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "json_parse") {
      emitExpr(S, ctx, expr.args[0], "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).call(S.H.jsonParse);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "json_stringify") {
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.H.jsonStringify);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "range") {
      if (expr.args.length === 1) {
        b.f64Const(0);
        emitExpr(S, ctx, expr.args[0], "f64");
        b.f64Const(1);
      } else if (expr.args.length === 2) {
        emitExpr(S, ctx, expr.args[0], "f64");
        emitExpr(S, ctx, expr.args[1], "f64");
        b.f64Const(1);
      } else {
        emitExpr(S, ctx, expr.args[0], "f64");
        emitExpr(S, ctx, expr.args[1], "f64");
        emitExpr(S, ctx, expr.args[2], "f64");
      }
      b.call(S.helpers.rangeNew);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "map" || name === "filter") {
      const iterTmp = b.addLocal(VT_ANY);
      const cbLoc = b.addLocal(VT_ANY);
      const isAsyncLoc = b.addLocal(VT_I32);
      emitExpr(S, ctx, expr.args[0], "any");
      b.localSet(iterTmp);
      emitExpr(S, ctx, expr.args[1], "any");
      b.localSet(cbLoc);
      // Dispatch sync vs async dynamically using `$SplClosure.is_async`!
      b.localGet(cbLoc).refTest(S.T.splClosure).if_([0x7f]).localGet(cbLoc).refCast(S.T.splClosure).structGet(S.T.splClosure, 2).else_().i32Const(0).end().localSet(isAsyncLoc);
      b.localGet(isAsyncLoc);
      b.if_([0x6e]);
      b.localGet(iterTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(name === "map" ? S.helpers.arrMapAsync : S.helpers.arrFilterAsync);
      b.else_();
      b.localGet(iterTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(name === "map" ? S.helpers.arrMapSync : S.helpers.arrFilterSync);
      b.end();
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (name === "reduce") {
      const iterTmp = b.addLocal(VT_ANY);
      const initTmp = b.addLocal(VT_ANY);
      const cbLoc = b.addLocal(VT_ANY);
      const isAsyncLoc = b.addLocal(VT_I32);
      emitExpr(S, ctx, expr.args[0], "any");
      b.localSet(iterTmp);
      emitExpr(S, ctx, expr.args[1], "any");
      b.localSet(initTmp);
      emitExpr(S, ctx, expr.args[2], "any");
      b.localSet(cbLoc);
      b.localGet(cbLoc).refTest(S.T.splClosure).if_([0x7f]).localGet(cbLoc).refCast(S.T.splClosure).structGet(S.T.splClosure, 2).else_().i32Const(0).end().localSet(isAsyncLoc);
      b.localGet(isAsyncLoc);
      b.if_([0x6e]);
      b.localGet(iterTmp).localGet(initTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(S.helpers.iterReduceAsync);
      b.else_();
      b.localGet(iterTmp).localGet(initTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(S.helpers.iterReduceSync);
      b.end();
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Extern function call
    const extIdx = S.plan.externIndexByName.get(name);
    if (extIdx !== undefined) {
      const extSpec = S.plan.externSpecs[extIdx];
      const arrLoc = b.addLocal(vtRef(S.T.splArray, true));
      b.i32Const(DESC_ID_OBJECT).i32Const(0).globalGet(S.gNull).i32Const(Math.max(expr.args.length, 1)).arrayNew(S.T.anyArr).structNew(S.T.splArray).localSet(arrLoc);
      for (const a of expr.args) {
        b.localGet(arrLoc).refCast(S.T.splArray);
        emitExpr(S, ctx, a, "any");
        b.call(S.helpers.arrPush);
      }
      emitPushFx(ctx, S);
      b.i32Const(extIdx).localGet(arrLoc).call(extSpec.isAsync ? S.H.externCallAsync : S.H.externCallSync);
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Direct call to known top-level SPL function (only if not shadowed by a local closure)
    if (!lookupLocal(ctx, name) && S.plan.fnPlans.has(name)) {
      const fp = S.plan.fnPlans.get(name)!;
      const fnIdx = S.fnIdxByName.get(name)!;
      for (let i = 0; i < fp.paramKinds.length; i++) {
        emitExpr(S, ctx, expr.args[i], fp.paramKinds[i]);
      }
      if (!fp.isPure) emitPushFx(ctx, S);
      for (let i = 0; i < fp.reifiedTypeParams.length; i++) {
        emitDescId(S, ctx, expr.typeArgs?.[i]);
      }
      b.call(fnIdx);
      emitCoerce(b, S.T, fp.retKind, want);
      return;
    }
  }

  // Path expression calls: `Enum::Variant(args)` or `Trait::method(self, args)`
  if (expr.callee.kind === "path_expr" && expr.callee.segments.length === 2) {
    const [head, tail] = expr.callee.segments;
    const enumDescId = S.plan.enumDescIds.get(head);
    if (enumDescId !== undefined) {
      const tagId = S.plan.internTag(tail);
      b.i32Const(enumDescId).i32Const(tagId);
      for (const a of expr.args) emitExpr(S, ctx, a, "any");
      b.arrayNewFixed(S.T.anyArr, expr.args.length).globalGet(S.gEmptyI32Arr).structNew(S.T.splEnum);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    if (S.checked.traits.has(head)) {
      const dispIdx = S.traitDispatchFnIdx.get(`${head}::${tail}`);
      if (dispIdx !== undefined) {
        emitExpr(S, ctx, expr.args[0], "any");
        for (let i = 1; i < expr.args.length; i++) emitExpr(S, ctx, expr.args[i], "any");
        b.arrayNewFixed(S.T.anyArr, Math.max(0, expr.args.length - 1));
        emitPushFx(ctx, S);
        b.call(dispIdx);
        emitCoerce(b, S.T, "any", want);
        return;
      }
    }
  }

  // Indirect closure call
  const clLoc = b.addLocal(VT_ANY);
  emitExpr(S, ctx, expr.callee, "any");
  b.localSet(clLoc);
  b.localGet(clLoc);
  for (const a of expr.args) emitExpr(S, ctx, a, "any");
  b.arrayNewFixed(S.T.anyArr, expr.args.length);
  emitPushFx(ctx, S);
  b.call(S.helpers.invokeClosure);
  emitCoerce(b, S.T, "any", want);
}

function emitMethodCallExpr(
  S: EmitterShared,
  ctx: FnEmitCtx,
  expr: Extract<Expr, { kind: "method_call" }>,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;
  const mc = S.checked.exprInfo.get(expr)?.methodCall;

  // 1. Effect call (`fs.read_file`, `clock.now_ms`, custom effects)
  if (mc?.kind === "effect") {
    const arrLoc = b.addLocal(vtRef(S.T.splArray, true));
    b.i32Const(DESC_ID_OBJECT).i32Const(0).globalGet(S.gNull).i32Const(Math.max(expr.args.length, 1)).arrayNew(S.T.anyArr).structNew(S.T.splArray).localSet(arrLoc);
    for (const a of expr.args) {
      b.localGet(arrLoc).refCast(S.T.splArray);
      emitExpr(S, ctx, a, "any");
      b.call(S.helpers.arrPush);
    }
    emitPushFx(ctx, S);
    b.i32Const(S.plan.internString(mc.effectName!))
      .i32Const(S.plan.internString(mc.targetName))
      .localGet(arrLoc)
      .call(mc.isAsyncEffect ? S.H.effectCallAsync : S.H.effectCallSync);
    emitCoerce(b, S.T, "any", want);
    return;
  }

  // 2. UFCS free function call (`x.foo(a)` -> `foo(x, a)`)
  if (mc?.kind === "ufcs") {
    const fp = S.plan.fnPlans.get(mc.targetName);
    const fnIdx = S.fnIdxByName.get(mc.targetName);
    if (fp && fnIdx !== undefined) {
      const allArgs = [expr.object, ...expr.args];
      for (let i = 0; i < fp.paramKinds.length; i++) {
        emitExpr(S, ctx, allArgs[i], fp.paramKinds[i]);
      }
      if (!fp.isPure) emitPushFx(ctx, S);
      for (let i = 0; i < fp.reifiedTypeParams.length; i++) {
        emitDescId(S, ctx, expr.typeArgs?.[i]);
      }
      b.call(fnIdx);
      emitCoerce(b, S.T, fp.retKind, want);
      return;
    }
  }

  // 3. Inherent method
  if (mc?.kind === "inherent") {
    const fnIdx = S.inherentFnIdx.get(mc.targetName);
    if (fnIdx !== undefined) {
      emitExpr(S, ctx, expr.object, "any");
      for (const a of expr.args) emitExpr(S, ctx, a, "any");
      b.arrayNewFixed(S.T.anyArr, expr.args.length);
      emitPushFx(ctx, S);
      b.call(fnIdx);
      emitCoerce(b, S.T, "any", want);
      return;
    }
  }

  // 4. Trait method
  if (mc?.kind === "trait" && mc.traitName) {
    const dispIdx = S.traitDispatchFnIdx.get(`${mc.traitName}::${mc.targetName}`);
    if (dispIdx !== undefined) {
      emitExpr(S, ctx, expr.object, "any");
      for (const a of expr.args) emitExpr(S, ctx, a, "any");
      b.arrayNewFixed(S.T.anyArr, expr.args.length);
      emitPushFx(ctx, S);
      b.call(dispIdx);
      emitCoerce(b, S.T, "any", want);
      return;
    }
  }

  // 5. Built-in interface methods (`Object`, `Numeric`, `number`, `string`, `Array`, `Map`, `Set`, `TypeInfo`, `JsRef`)
  if (mc?.kind === "builtin_iface") {
    emitBuiltinMethod(S, ctx, mc.targetName, expr, want);
    return;
  }

  b.unreachable();
}

function emitBuiltinMethod(
  S: EmitterShared,
  ctx: FnEmitCtx,
  id: string,
  expr: Extract<Expr, { kind: "method_call" }>,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;
  const objKind = exprScalarKind(S, expr.object);

  switch (id) {
    // Fast native WasmGC f64 math
    case "numeric.abs":
      if (objKind === "f64") {
        emitExpr(S, ctx, expr.object, "f64");
        b.f64Abs().call(S.helpers.checkFinite);
        emitCoerce(b, S.T, "f64", want);
        return;
      }
      emitExpr(S, ctx, expr.object, "any");
      b.localSet(ctx.tmpAny);
      b.i32Const(1).localGet(ctx.tmpAny).call(S.H.polyUnop);
      emitCoerce(b, S.T, "any", want);
      return;
    case "numeric.sign":
      if (objKind === "f64") {
        emitExpr(S, ctx, expr.object, "f64");
        b.localTee(ctx.tmpF64).f64Const(0).f64Gt().if_([0x7c]).f64Const(1).else_();
        b.localGet(ctx.tmpF64).f64Const(0).f64Lt().if_([0x7c]).f64Const(-1).else_().f64Const(0).end().end();
        emitCoerce(b, S.T, "f64", want);
        return;
      }
      emitExpr(S, ctx, expr.object, "any");
      b.localSet(ctx.tmpAny);
      b.i32Const(2).localGet(ctx.tmpAny).call(S.H.polyUnop);
      emitCoerce(b, S.T, "any", want);
      return;
    case "numeric.is_zero":
      if (objKind === "f64") {
        emitExpr(S, ctx, expr.object, "f64");
        b.f64Const(0).f64Eq();
        emitCoerce(b, S.T, "i32", want);
        return;
      }
      emitExpr(S, ctx, expr.object, "any");
      b.localSet(ctx.tmpAny);
      b.i32Const(3).localGet(ctx.tmpAny).call(S.H.polyUnop);
      emitCoerce(b, S.T, "any", want);
      return;
    case "num.floor":
      emitExpr(S, ctx, expr.object, "f64");
      b.f64Floor().call(S.helpers.checkFinite);
      emitCoerce(b, S.T, "f64", want);
      return;
    case "num.ceil":
      emitExpr(S, ctx, expr.object, "f64");
      b.f64Ceil().call(S.helpers.checkFinite);
      emitCoerce(b, S.T, "f64", want);
      return;
    case "num.round":
      emitExpr(S, ctx, expr.object, "f64");
      b.call(S.H.f64Round);
      emitCoerce(b, S.T, "f64", want);
      return;
    case "num.sqrt":
      emitExpr(S, ctx, expr.object, "f64");
      b.f64Sqrt().call(S.helpers.checkFinite);
      emitCoerce(b, S.T, "f64", want);
      return;
    case "num.checked_add":
    case "num.checked_sub":
    case "num.checked_mul":
    case "num.checked_div":
    case "num.checked_rem":
    case "num.checked_pow":
    case "num.checked_sqrt": {
      const ops = ["checked_add", "checked_sub", "checked_mul", "checked_div", "checked_rem", "checked_pow", "checked_sqrt"];
      const opId = ops.indexOf(id.slice("num.".length));
      b.i32Const(opId);
      emitExpr(S, ctx, expr.object, "f64");
      if (expr.args[0]) emitExpr(S, ctx, expr.args[0], "f64");
      else b.f64Const(0);
      b.call(S.H.checkedNum);
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Object reflection & conversions
    case "object.meta":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.metaOf);
      emitCoerce(b, S.T, "any", want);
      return;
    case "object.type_name": {
      const extLoc = b.addLocal(VT_EXTERN);
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.typeNameOf).localSet(extLoc);
      if (want === "void") return;
      b.i32Const(HOST_KIND_STRING).localGet(extLoc).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "object.to_string": {
      const extLoc = b.addLocal(VT_EXTERN);
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.toString).localSet(extLoc);
      if (want === "void") return;
      b.i32Const(HOST_KIND_STRING).localGet(extLoc).structNew(S.T.boxHost);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "conv.to": {
      emitExpr(S, ctx, expr.object, "any");
      emitDescId(S, ctx, expr.typeArgs?.[0]);
      b.call(S.H.convTo);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "conv.try_to": {
      emitExpr(S, ctx, expr.object, "any");
      emitDescId(S, ctx, expr.typeArgs?.[0]);
      b.call(S.H.convTryTo);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "ffi.to_js":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.toJs);
      emitCoerce(b, S.T, "any", want);
      return;
    case "reflect.get_field":
      emitExpr(S, ctx, expr.object, "any");
      emitExpr(S, ctx, expr.args[0], "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1);
      b.call(S.H.reflectGetField);
      emitCoerce(b, S.T, "any", want);
      return;
    case "reflect.field_entries":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.reflectFieldEntries);
      emitCoerce(b, S.T, "any", want);
      return;
    case "reflect.elements":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.reflectElements);
      emitCoerce(b, S.T, "any", want);
      return;
    case "reflect.map_entries":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.reflectMapEntries);
      emitCoerce(b, S.T, "any", want);
      return;
    case "reflect.enum_info":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.reflectEnumInfo);
      emitCoerce(b, S.T, "any", want);
      return;
    case "opt.is_some":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splEnum).structGet(S.T.splEnum, 1).i32Const(S.plan.internTag("Some")).i32Eq();
      emitCoerce(b, S.T, "i32", want);
      return;
    case "opt.is_none":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splEnum).structGet(S.T.splEnum, 1).i32Const(S.plan.internTag("None")).i32Eq();
      emitCoerce(b, S.T, "i32", want);
      return;
    case "opt.unwrap_or": {
      const oLoc = b.addLocal(vtRef(S.T.splEnum, true));
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splEnum).localTee(oLoc).structGet(S.T.splEnum, 1).i32Const(S.plan.internTag("Some")).i32Eq();
      b.if_([0x6e]);
      ctx.blockDepth++;
      b.localGet(oLoc).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr);
      b.else_();
      emitExpr(S, ctx, expr.args[0], "any");
      ctx.blockDepth--;
      b.end();
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "res.is_ok":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splEnum).structGet(S.T.splEnum, 1).i32Const(S.plan.internTag("Ok")).i32Eq();
      emitCoerce(b, S.T, "i32", want);
      return;
    case "res.is_err":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splEnum).structGet(S.T.splEnum, 1).i32Const(S.plan.internTag("Err")).i32Eq();
      emitCoerce(b, S.T, "i32", want);
      return;
    case "res.unwrap_or": {
      const rLoc = b.addLocal(vtRef(S.T.splEnum, true));
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splEnum).localTee(rLoc).structGet(S.T.splEnum, 1).i32Const(S.plan.internTag("Ok")).i32Eq();
      b.if_([0x6e]);
      ctx.blockDepth++;
      b.localGet(rLoc).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr);
      b.else_();
      emitExpr(S, ctx, expr.args[0], "any");
      ctx.blockDepth--;
      b.end();
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Strings (`wasm:js-string.length` + host string methods)
    case "str.len":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).call(S.H.jsStrLength).f64ConvertI32S();
      emitCoerce(b, S.T, "f64", want);
      return;
    case "str.trim":
    case "str.to_upper":
    case "str.to_lower":
    case "str.split":
    case "str.contains":
    case "str.starts_with":
    case "str.ends_with": {
      const ops = ["trim", "to_upper", "to_lower", "split", "contains", "starts_with", "ends_with"];
      const opId = ops.indexOf(id.slice("str.".length));
      const sExt = b.addLocal(VT_EXTERN);
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(sExt);
      b.i32Const(opId).localGet(sExt);
      if (expr.args[0]) emitExpr(S, ctx, expr.args[0], "any");
      else b.globalGet(S.gNull);
      b.call(S.H.strMethod);
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Arrays & ReadonlyArrays (native WasmGC!)
    case "arr.len":
    case "roarr.len":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray).structGet(S.T.splArray, 1).f64ConvertI32S();
      emitCoerce(b, S.T, "f64", want);
      return;
    case "arr.freeze": {
      const roTy = S.checked.exprInfo.get(expr)?.type;
      const roDescId = S.plan.descIdForTy(roTy, ctx.typeParamNames);
      const srcLoc = b.addLocal(vtRef(S.T.splArray, true));
      const dstLoc = b.addLocal(vtRef(S.T.splArray, true));
      const lenLoc = b.addLocal(VT_I32);
      const iLoc = b.addLocal(VT_I32);
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray).localTee(srcLoc).structGet(S.T.splArray, 1).localSet(lenLoc);
      b.i32Const(roDescId).i32Const(0).globalGet(S.gEmptyAnyArr).structNew(S.T.splArray).localSet(dstLoc);
      b.i32Const(0).localSet(iLoc);
      b.block([0x40]).loop([0x40]);
      b.localGet(iLoc).localGet(lenLoc).i32GeS().brIf(1);
      b.localGet(dstLoc)
        .refCast(S.T.splArray)
        .localGet(srcLoc)
        .refCast(S.T.splArray)
        .structGet(S.T.splArray, 2)
        .localGet(iLoc)
        .arrayGet(S.T.anyArr)
        .call(S.helpers.arrPush);
      b.localGet(iLoc).i32Const(1).i32Add().localSet(iLoc);
      b.br(0).end().end();
      b.localGet(dstLoc);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "arr.push":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray);
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.helpers.arrPush);
      if (want !== "void") {
        b.globalGet(S.gNull);
        emitCoerce(b, S.T, "any", want);
      }
      return;
    case "arr.pop":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray).call(S.helpers.arrPop);
      emitCoerce(b, S.T, "any", want);
      return;
    case "arr.get":
    case "roarr.get":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray);
      emitExpr(S, ctx, expr.args[0], "f64");
      b.call(S.helpers.arrGetOpt);
      emitCoerce(b, S.T, "any", want);
      return;
    case "arr.set":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splArray);
      emitExpr(S, ctx, expr.args[0], "f64");
      emitExpr(S, ctx, expr.args[1], "any");
      b.i32Const(0); // return Err instead of trap
      b.call(S.helpers.arrSetRes);
      emitCoerce(b, S.T, "any", want);
      return;
    case "range.len":
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.splRange).call(S.helpers.rangeLen);
      emitCoerce(b, S.T, "f64", want);
      return;
    case "iter.iter":
      emitExpr(S, ctx, expr.object, "any");
      emitPushFx(ctx, S);
      b.call(S.helpers.toIter);
      emitCoerce(b, S.T, "any", want);
      return;
    case "iter.to_array":
      emitExpr(S, ctx, expr.object, "any");
      emitPushFx(ctx, S);
      b.call(S.helpers.iterToArray);
      emitCoerce(b, S.T, "any", want);
      return;
    case "arr.map":
    case "arr.filter":
    case "iter.map":
    case "iter.filter": {
      const iterTmp = b.addLocal(VT_ANY);
      const cbLoc = b.addLocal(VT_ANY);
      const isAsyncLoc = b.addLocal(VT_I32);
      const isMap = id === "arr.map" || id === "iter.map";
      emitExpr(S, ctx, expr.object, "any");
      b.localSet(iterTmp);
      emitExpr(S, ctx, expr.args[0], "any");
      b.localSet(cbLoc);
      b.localGet(cbLoc).refTest(S.T.splClosure).if_([0x7f]).localGet(cbLoc).refCast(S.T.splClosure).structGet(S.T.splClosure, 2).else_().i32Const(0).end().localSet(isAsyncLoc);
      b.localGet(isAsyncLoc);
      b.if_([0x6e]);
      b.localGet(iterTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(isMap ? S.helpers.arrMapAsync : S.helpers.arrFilterAsync);
      b.else_();
      b.localGet(iterTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(isMap ? S.helpers.arrMapSync : S.helpers.arrFilterSync);
      b.end();
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "iter.reduce": {
      const iterTmp = b.addLocal(VT_ANY);
      const initTmp = b.addLocal(VT_ANY);
      const cbLoc = b.addLocal(VT_ANY);
      const isAsyncLoc = b.addLocal(VT_I32);
      emitExpr(S, ctx, expr.object, "any");
      b.localSet(iterTmp);
      emitExpr(S, ctx, expr.args[0], "any");
      b.localSet(initTmp);
      emitExpr(S, ctx, expr.args[1], "any");
      b.localSet(cbLoc);
      b.localGet(cbLoc).refTest(S.T.splClosure).if_([0x7f]).localGet(cbLoc).refCast(S.T.splClosure).structGet(S.T.splClosure, 2).else_().i32Const(0).end().localSet(isAsyncLoc);
      b.localGet(isAsyncLoc);
      b.if_([0x6e]);
      b.localGet(iterTmp).localGet(initTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(S.helpers.iterReduceAsync);
      b.else_();
      b.localGet(iterTmp).localGet(initTmp).localGet(cbLoc);
      emitPushFx(ctx, S);
      b.call(S.helpers.iterReduceSync);
      b.end();
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Map & Set
    case "map.get":
    case "map.set":
    case "map.has":
    case "map.len": {
      const ops = ["get", "set", "has", "len"];
      const opId = ops.indexOf(id.slice("map.".length));
      const mExt = b.addLocal(VT_EXTERN);
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(mExt);
      b.i32Const(opId).localGet(mExt);
      if (expr.args[0]) emitExpr(S, ctx, expr.args[0], "any");
      else b.globalGet(S.gNull);
      if (expr.args[1]) emitExpr(S, ctx, expr.args[1], "any");
      else b.globalGet(S.gNull);
      b.call(S.H.mapOp);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "set.add":
    case "set.has":
    case "set.len": {
      const ops = ["add", "has", "len"];
      const opId = ops.indexOf(id.slice("set.".length));
      const sExt = b.addLocal(VT_EXTERN);
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(sExt);
      b.i32Const(opId).localGet(sExt);
      if (expr.args[0]) emitExpr(S, ctx, expr.args[0], "any");
      else b.globalGet(S.gNull);
      b.call(S.H.setOp);
      emitCoerce(b, S.T, "any", want);
      return;
    }

    // Reflection & JsRef
    case "reflect.construct": {
      const tiExt = b.addLocal(VT_EXTERN);
      emitExpr(S, ctx, expr.object, "any");
      b.refCast(S.T.boxHost).structGet(S.T.boxHost, 1).localSet(tiExt);
      b.localGet(tiExt);
      emitExpr(S, ctx, expr.args[0], "any");
      b.call(S.H.typeInfoConstruct);
      emitCoerce(b, S.T, "any", want);
      return;
    }
    case "jsref.raw":
      emitExpr(S, ctx, expr.object, "any");
      b.call(S.H.jsRefRaw);
      emitCoerce(b, S.T, "any", want);
      return;

    default:
      b.unreachable();
      return;
  }
}

// ============================================================================
// Pattern Matching Lowering
// ============================================================================

function emitMatchExpr(
  S: EmitterShared,
  ctx: FnEmitCtx,
  expr: Extract<Expr, { kind: "match_expr" }>,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;
  const scrutLoc = b.addLocal(VT_ANY);
  emitExpr(S, ctx, expr.scrutinee, "any");
  b.localSet(scrutLoc);

  const bt = want === "void" ? [0x40] : S.mod.blockType(scalarToValType(want));
  b.block(bt);
  ctx.blockDepth++;
  const exitDepth = ctx.blockDepth;

  for (const arm of expr.arms) {
    emitMatchArm(S, ctx, arm, scrutLoc, exitDepth, want);
  }

  // Fallback unreachable trap
  b.i32Const(S.TRAP_MATCH_CODE).i32Const(S.TRAP_MATCH_MSG).call(S.H.trap).unreachable();
  ctx.blockDepth--;
  b.end();
}

function emitMatchArm(
  S: EmitterShared,
  ctx: FnEmitCtx,
  arm: MatchArm,
  scrutLoc: number,
  exitDepth: number,
  want: WasmScalarKind | "void"
): void {
  const b = ctx.b;
  b.block([0x40]); // $arm_fail
  ctx.blockDepth++;
  const failDepth = ctx.blockDepth;

  ctx.scopes.push(new Map());
  emitPatternMatch(S, ctx, arm.pattern, scrutLoc, failDepth);
  if (arm.guard) {
    emitExpr(S, ctx, arm.guard, "i32");
    b.i32Eqz().brIf(ctx.blockDepth - failDepth);
  }
  emitExpr(S, ctx, arm.body, want);
  ctx.scopes.pop();
  b.br(ctx.blockDepth - exitDepth);

  ctx.blockDepth--;
  b.end(); // $arm_fail
}

function emitPatternMatch(
  S: EmitterShared,
  ctx: FnEmitCtx,
  pat: Pattern,
  scrutLoc: number,
  failDepth: number
): void {
  const b = ctx.b;
  switch (pat.kind) {
    case "pat_wild":
      return;
    case "pat_ident": {
      if (pat.type) {
        const descId = S.plan.descIdForTypeAst(pat.type, ctx.typeParamNames);
        b.localGet(scrutLoc).i32Const(descId).call(S.H.runtimeMatches).i32Eqz().brIf(ctx.blockDepth - failDepth);
      }
      const kind: WasmScalarKind = pat.type
        ? S.plan.scalarKindForTypeAst(pat.type, ctx.typeParamNames)
        : "any";
      const sName =
        pat.type?.kind === "t_named" && S.plan.structLayouts.has(pat.type.name)
          ? pat.type.name
          : undefined;
      const loc = b.addLocal(scalarToValType(kind));
      b.localGet(scrutLoc);
      emitCoerce(b, S.T, "any", kind);
      b.localSet(loc);
      ctx.scopes[ctx.scopes.length - 1].set(pat.name, { idx: loc, kind, boxedCell: false, structName: sName });
      return;
    }
    case "pat_lit": {
      if (pat.litKind === "number") {
        b.localGet(scrutLoc).refTest(S.T.boxF64).i32Eqz().brIf(ctx.blockDepth - failDepth);
        b.localGet(scrutLoc)
          .refCast(S.T.boxF64)
          .structGet(S.T.boxF64, 0)
          .f64Const(Number(pat.value))
          .f64Ne()
          .brIf(ctx.blockDepth - failDepth);
        return;
      }
      if (pat.litKind === "boolean") {
        b.localGet(scrutLoc).refTest(S.T.boxBool).i32Eqz().brIf(ctx.blockDepth - failDepth);
        b.localGet(scrutLoc)
          .refCast(S.T.boxBool)
          .structGet(S.T.boxBool, 0)
          .i32Const(pat.value ? 1 : 0)
          .i32Ne()
          .brIf(ctx.blockDepth - failDepth);
        return;
      }
      if (pat.litKind === "null") {
        b.localGet(scrutLoc).refTest(S.T.boxNull).i32Eqz().brIf(ctx.blockDepth - failDepth);
        return;
      }
      if (pat.litKind === "string") {
        b.localGet(scrutLoc).refTest(S.T.boxHost).i32Eqz().brIf(ctx.blockDepth - failDepth);
        b.localGet(scrutLoc)
          .refCast(S.T.boxHost)
          .structGet(S.T.boxHost, 0)
          .i32Const(HOST_KIND_STRING)
          .i32Ne()
          .brIf(ctx.blockDepth - failDepth);
        b.localGet(scrutLoc)
          .refCast(S.T.boxHost)
          .structGet(S.T.boxHost, 1)
          .i32Const(S.plan.internString(String(pat.value)))
          .call(S.H.strConst)
          .call(S.H.jsStrEquals)
          .i32Eqz()
          .brIf(ctx.blockDepth - failDepth);
        return;
      }
      // bigint literal
      const litLoc = b.addLocal(VT_ANY);
      b.i32Const(HOST_KIND_BIGINT)
        .i32Const(S.plan.internString(String(pat.value)))
        .call(S.H.bigintConst)
        .structNew(S.T.boxHost)
        .localSet(litLoc);
      b.localGet(scrutLoc).localGet(litLoc).call(S.H.polyEqI32).i32Eqz().brIf(ctx.blockDepth - failDepth);
      return;
    }
    case "pat_tuple": {
      b.localGet(scrutLoc).refTest(S.T.splTuple).i32Eqz().brIf(ctx.blockDepth - failDepth);
      b.localGet(scrutLoc)
        .refCast(S.T.splTuple)
        .structGet(S.T.splTuple, 1)
        .arrayLen()
        .i32Const(pat.elems.length)
        .i32Ne()
        .brIf(ctx.blockDepth - failDepth);
      pat.elems.forEach((sub, idx) => {
        const subLoc = b.addLocal(VT_ANY);
        b.localGet(scrutLoc).refCast(S.T.splTuple).structGet(S.T.splTuple, 1).i32Const(idx).arrayGet(S.T.anyArr).localSet(subLoc);
        emitPatternMatch(S, ctx, sub, subLoc, failDepth);
      });
      return;
    }
    case "pat_record": {
      for (const f of pat.fields) {
        const subLoc = b.addLocal(VT_ANY);
        b.localGet(scrutLoc).i32Const(S.plan.internField(f.name)).call(S.helpers.getField).localSet(subLoc);
        emitPatternMatch(S, ctx, f.pattern, subLoc, failDepth);
      }
      return;
    }
    case "pat_variant": {
      b.localGet(scrutLoc).refTest(S.T.splEnum).i32Eqz().brIf(ctx.blockDepth - failDepth);
      let enumName = pat.enumName;
      if (!enumName) {
        if (pat.variantName === "Some" || pat.variantName === "None") enumName = "Option";
        else if (pat.variantName === "Ok" || pat.variantName === "Err") enumName = "Result";
        else if (pat.variantName === "Less" || pat.variantName === "Equal" || pat.variantName === "Greater") enumName = "Ordering";
      }
      if (enumName) {
        const eDescId = S.plan.enumDescIds.get(enumName);
        if (eDescId !== undefined) {
          b.localGet(scrutLoc)
            .refCast(S.T.splEnum)
            .structGet(S.T.splEnum, 0)
            .i32Const(eDescId)
            .i32Ne()
            .brIf(ctx.blockDepth - failDepth);
        }
      }
      b.localGet(scrutLoc)
        .refCast(S.T.splEnum)
        .structGet(S.T.splEnum, 1)
        .i32Const(S.plan.internTag(pat.variantName))
        .i32Ne()
        .brIf(ctx.blockDepth - failDepth);

      if (pat.args) {
        pat.args.forEach((sub, idx) => {
          const subLoc = b.addLocal(VT_ANY);
          b.localGet(scrutLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 2).i32Const(idx).arrayGet(S.T.anyArr).localSet(subLoc);
          emitPatternMatch(S, ctx, sub, subLoc, failDepth);
        });
      }
      if (pat.fields) {
        const fkLoc = b.addLocal(vtRef(S.T.i32Arr, true));
        const fvLoc = b.addLocal(vtRef(S.T.anyArr, true));
        b.localGet(scrutLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 3).localSet(fkLoc);
        b.localGet(scrutLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 2).localSet(fvLoc);
        for (const f of pat.fields) {
          const targetFid = S.plan.internField(f.name);
          const subLoc = b.addLocal(VT_ANY);
          const scanI = b.addLocal(VT_I32);
          const scanLen = b.addLocal(VT_I32);
          b.globalGet(S.gNull).localSet(subLoc);
          b.localGet(fkLoc).arrayLen().localSet(scanLen);
          b.i32Const(0).localSet(scanI);
          b.block([0x40]).loop([0x40]);
          ctx.blockDepth += 2;
          b.localGet(scanI).localGet(scanLen).i32GeS().brIf(1);
          b.localGet(fkLoc).localGet(scanI).arrayGet(S.T.i32Arr).i32Const(targetFid).i32Eq();
          b.if_([0x40]);
          b.localGet(fvLoc).localGet(scanI).arrayGet(S.T.anyArr).localSet(subLoc);
          b.br(2);
          b.end();
          b.localGet(scanI).i32Const(1).i32Add().localSet(scanI);
          b.br(0);
          ctx.blockDepth -= 2;
          b.end().end();
          emitPatternMatch(S, ctx, f.pattern, subLoc, failDepth);
        }
      }
      return;
    }
    case "pat_or": {
      // Match succeeds if ANY sub-pattern matches
      b.block([0x40]); // $or_ok
      ctx.blockDepth++;
      const okDepth = ctx.blockDepth;
      for (const sub of pat.patterns) {
        b.block([0x40]); // $sub_fail
        ctx.blockDepth++;
        const subFailDepth = ctx.blockDepth;
        emitPatternMatch(S, ctx, sub, scrutLoc, subFailDepth);
        b.br(ctx.blockDepth - okDepth);
        ctx.blockDepth--;
        b.end();
      }
      b.br(ctx.blockDepth - failDepth);
      ctx.blockDepth--;
      b.end();
      return;
    }
  }
}

// ============================================================================
// Zero-Flag CPS Async Lowering (Sprint 12)
// ============================================================================

function emitAsyncBlockTail(S: EmitterShared, ctx: FnEmitCtx, block: BlockExpr): void {
  // Emit statements sequentially; whenever a statement or tail is async, chain via `host.promise_then`
  const b = ctx.b;
  ctx.scopes.push(new Map());
  emitAsyncStmtsAndTail(S, ctx, block.stmts, 0, block.tail);
  ctx.scopes.pop();
}

function emitAsyncExprTail(S: EmitterShared, ctx: FnEmitCtx, expr: Expr): void {
  if (expr.kind === "block") {
    emitAsyncBlockTail(S, ctx, expr);
    return;
  }
  if (!S.plan.isAsyncExpr(expr)) {
    emitExpr(S, ctx, expr, "any");
    ctx.b.call(S.H.promiseResolve);
    return;
  }
  emitAsyncSingleExpr(S, ctx, expr);
}

function emitAsyncStmtsAndTail(
  S: EmitterShared,
  ctx: FnEmitCtx,
  stmts: Stmt[],
  startIdx: number,
  tail: Expr | undefined
): void {
  const b = ctx.b;
  for (let i = startIdx; i < stmts.length; i++) {
    const st = stmts[i];
    if (st.kind === "expr_stmt" && st.expr.kind === "return_expr") {
      if (st.expr.value) {
        emitAsyncExprTail(S, ctx, st.expr.value);
      } else {
        b.globalGet(S.gNull).call(S.H.promiseResolve);
      }
      return;
    }
    if (!S.plan.isAsyncStmt(st)) {
      emitStmt(S, ctx, st);
      continue;
    }

    // Async statement: evaluate its async RHS, then continue remaining stmts + tail inside a WasmGC continuation closure!
    const snapshot = snapshotAllLocals(ctx);
    const { fnIdx, body: cb } = S.mod.addFuncWithType(S.T.closureFn, 3);
    S.mod.declareFuncRef(fnIdx);

    const cctx = createFnEmitCtx(cb, 2, "any", true, ctx.capturedMutableVars, ctx.typeParamNames, ctx.selfStructName);
    restoreSnapshot(cb, S, cctx, snapshot);

    if (st.kind === "let_stmt") {
      // Special case: `let x = async_expr?;` short-circuits remaining statements on None / Err!
      if (st.init.kind === "try_prop") {
        const valLoc = cb.addLocal(VT_ANY);
        const tagLoc = cb.addLocal(VT_I32);
        cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr).localTee(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 1).localSet(tagLoc);
        cb.localGet(tagLoc)
          .i32Const(S.plan.internTag("None"))
          .i32Eq()
          .localGet(tagLoc)
          .i32Const(S.plan.internTag("Err"))
          .i32Eq()
          .i32Or();
        cb.if_([0x6e]);
        cb.localGet(valLoc).call(S.H.promiseResolve);
        cb.else_();
        const info = S.checked.exprInfo.get(st.init);
        const structName = getStructNameFromTy(S.plan.resolveTy(info?.type));
        const useCell = ctx.capturedMutableVars.has(st.name);
        if (useCell) {
          const loc = cb.addLocal(vtRef(S.T.cell, true));
          cb.localGet(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr).structNew(S.T.cell).localSet(loc);
          cctx.scopes[0].set(st.name, { idx: loc, kind: "any", boxedCell: true, structName });
        } else {
          const kind = st.type ? S.plan.scalarKindForTypeAst(st.type, ctx.typeParamNames) : exprScalarKind(S, st.init);
          const loc = cb.addLocal(scalarToValType(kind));
          cb.localGet(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr);
          emitCoerce(cb, S.T, "any", kind);
          cb.localSet(loc);
          cctx.scopes[0].set(st.name, { idx: loc, kind, boxedCell: false, structName });
        }
        emitAsyncStmtsAndTail(S, cctx, stmts, i + 1, tail);
        cb.end();

        emitAsyncSingleExpr(S, ctx, st.init.expr);
        emitContClosure(b, S, fnIdx, snapshot);
        emitPushFx(ctx, S);
        b.call(S.H.promiseThen);
        return;
      }

      // Normal async `let x = async_expr;`
      const info = S.checked.exprInfo.get(st.init);
      const structName = getStructNameFromTy(S.plan.resolveTy(info?.type));
      const useCell = ctx.capturedMutableVars.has(st.name);
      if (useCell) {
        const loc = cb.addLocal(vtRef(S.T.cell, true));
        cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr).structNew(S.T.cell).localSet(loc);
        cctx.scopes[0].set(st.name, { idx: loc, kind: "any", boxedCell: true, structName });
      } else {
        const kind = st.type ? S.plan.scalarKindForTypeAst(st.type, ctx.typeParamNames) : exprScalarKind(S, st.init);
        const loc = cb.addLocal(scalarToValType(kind));
        cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr);
        emitCoerce(cb, S.T, "any", kind);
        cb.localSet(loc);
        cctx.scopes[0].set(st.name, { idx: loc, kind, boxedCell: false, structName });
      }
      emitAsyncStmtsAndTail(S, cctx, stmts, i + 1, tail);

      emitAsyncSingleExpr(S, ctx, st.init);
      emitContClosure(b, S, fnIdx, snapshot);
      emitPushFx(ctx, S);
      b.call(S.H.promiseThen);
      return;
    }

    if (st.kind === "assign_stmt" && st.target.kind === "lv_ident") {
      const targetName = st.target.name;
      const binding = lookupLocal(cctx, targetName);
      if (binding) {
        if (binding.boxedCell) {
          cb.localGet(binding.idx).refCast(S.T.cell).localGet(1).i32Const(0).arrayGet(S.T.anyArr).structSet(S.T.cell, 0);
        } else {
          cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr);
          emitCoerce(cb, S.T, "any", binding.kind);
          cb.localSet(binding.idx);
        }
      }
      emitAsyncStmtsAndTail(S, cctx, stmts, i + 1, tail);

      emitAsyncSingleExpr(S, ctx, st.value);
      emitContClosure(b, S, fnIdx, snapshot);
      emitPushFx(ctx, S);
      b.call(S.H.promiseThen);
      return;
    }

    if (st.kind === "assign_stmt" && st.target.kind === "lv_field") {
      const lv = st.target;
      const objTy = S.plan.resolveTy(S.checked.exprInfo.get(lv.object)?.type);
      const sName = getStructNameFromTy(objTy);
      const layout = sName ? S.plan.structLayouts.get(sName) : undefined;
      const fieldLayout = layout?.fields.find((f) => f.name === lv.field);
      if (layout && fieldLayout) {
        emitExpr(S, cctx, lv.object, "any");
        cb.refCast(layout.typeIdx);
        cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr);
        emitCoerce(cb, S.T, "any", fieldLayout.scalarKind);
        cb.structSet(layout.typeIdx, fieldLayout.slotIdx);
      } else {
        const fid = S.plan.internField(lv.field);
        emitExpr(S, cctx, lv.object, "any");
        cb.i32Const(fid).localGet(1).i32Const(0).arrayGet(S.T.anyArr).call(S.helpers.setField);
      }
      emitAsyncStmtsAndTail(S, cctx, stmts, i + 1, tail);

      emitAsyncSingleExpr(S, ctx, st.value);
      emitContClosure(b, S, fnIdx, snapshot);
      emitPushFx(ctx, S);
      b.call(S.H.promiseThen);
      return;
    }

    if (st.kind === "assign_stmt" && st.target.kind === "lv_index") {
      emitExpr(S, cctx, st.target.object, "any");
      cb.refCast(S.T.splArray);
      emitExpr(S, cctx, st.target.index, "f64");
      cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr);
      cb.i32Const(1).call(S.helpers.arrSetRes).drop();
      emitAsyncStmtsAndTail(S, cctx, stmts, i + 1, tail);

      emitAsyncSingleExpr(S, ctx, st.value);
      emitContClosure(b, S, fnIdx, snapshot);
      emitPushFx(ctx, S);
      b.call(S.H.promiseThen);
      return;
    }

    if (st.kind === "expr_stmt") {
      emitAsyncStmtsAndTail(S, cctx, stmts, i + 1, tail);
      emitAsyncSingleExpr(S, ctx, st.expr);
      emitContClosure(b, S, fnIdx, snapshot);
      emitPushFx(ctx, S);
      b.call(S.H.promiseThen);
      return;
    }
  }

  // All statements done — emit tail
  if (!tail) {
    b.globalGet(S.gNull).call(S.H.promiseResolve);
    return;
  }
  if (!S.plan.isAsyncExpr(tail)) {
    emitExpr(S, ctx, tail, "any");
    b.call(S.H.promiseResolve);
    return;
  }
  emitAsyncSingleExpr(S, ctx, tail);
}

let asyncTmpCounter = 0;
function freshAsyncTmpName(): string {
  return `__spl_atmp_${++asyncTmpCounter}`;
}

/**
 * Evaluates a list of expressions sequentially (awaiting any async ones into fresh temporary locals),
 * then invokes `onReady` with synthetic `ident` expressions referencing the resolved values.
 */
function emitAsyncLiftExprs(
  S: EmitterShared,
  ctx: FnEmitCtx,
  exprs: Expr[],
  onReady: (cctx: FnEmitCtx, resolvedExprs: Expr[]) => void
): void {
  const firstAsyncIdx = exprs.findIndex((e) => S.plan.isAsyncExpr(e));
  if (firstAsyncIdx === -1) {
    onReady(ctx, exprs);
    return;
  }

  // Evaluate sync expressions before firstAsyncIdx? Keep them inline or lift them in order:
  const targetExpr = exprs[firstAsyncIdx];
  const tmpName = freshAsyncTmpName();
  const tmpIdent: Expr = { kind: "ident", name: tmpName, span: targetExpr.span };
  const origInfo = S.checked.exprInfo.get(targetExpr);
  if (origInfo) S.checked.exprInfo.set(tmpIdent, origInfo);

  const nextExprs = exprs.slice();
  nextExprs[firstAsyncIdx] = tmpIdent;

  const snapshot = snapshotAllLocals(ctx);
  const { fnIdx, body: cb } = S.mod.addFuncWithType(S.T.closureFn, 3);
  S.mod.declareFuncRef(fnIdx);

  const cctx = createFnEmitCtx(cb, 2, "any", true, ctx.capturedMutableVars, ctx.typeParamNames, ctx.selfStructName);
  restoreSnapshot(cb, S, cctx, snapshot);

  const kind = exprScalarKind(S, targetExpr);
  const structName = getStructNameFromTy(S.plan.resolveTy(origInfo?.type));
  const loc = cb.addLocal(scalarToValType(kind));
  cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr);
  emitCoerce(cb, S.T, "any", kind);
  cb.localSet(loc);
  cctx.scopes[0].set(tmpName, { idx: loc, kind, boxedCell: false, structName });

  emitAsyncLiftExprs(S, cctx, nextExprs, onReady);

  emitAsyncSingleExpr(S, ctx, targetExpr);
  emitContClosure(ctx.b, S, fnIdx, snapshot);
  emitPushFx(ctx, S);
  ctx.b.call(S.H.promiseThen);
}

function emitAsyncSingleExpr(S: EmitterShared, ctx: FnEmitCtx, expr: Expr): void {
  const b = ctx.b;
  if (!S.plan.isAsyncExpr(expr)) {
    emitExpr(S, ctx, expr, "any");
    b.call(S.H.promiseResolve);
    return;
  }

  switch (expr.kind) {
    case "block":
      emitAsyncBlockTail(S, ctx, expr);
      return;
    case "return_expr":
      if (expr.value) emitAsyncExprTail(S, ctx, expr.value);
      else b.globalGet(S.gNull).call(S.H.promiseResolve);
      return;
    case "with_effects": {
      const newFxLoc = b.addLocal(VT_EXTERN);
      b.i32Const(DESC_ID_OBJECT);
      for (const h of expr.handlers) b.i32Const(S.plan.internField(h.effectName));
      b.arrayNewFixed(S.T.i32Arr, expr.handlers.length);
      for (const h of expr.handlers) emitExpr(S, ctx, h.handlerExpr, "any");
      b.arrayNewFixed(S.T.anyArr, expr.handlers.length);
      b.structNew(S.T.splRecord);
      const recLoc = b.addLocal(VT_ANY);
      b.localSet(recLoc);
      emitPushFx(ctx, S);
      b.localGet(recLoc).call(S.H.withEffectsPush).localSet(newFxLoc);

      const prevFx = ctx.fxLocalIdx;
      ctx.fxLocalIdx = newFxLoc;
      emitAsyncBlockTail(S, ctx, expr.body);
      ctx.fxLocalIdx = prevFx;
      return;
    }
    case "if_expr": {
      emitAsyncLiftExprs(S, ctx, [expr.cond], (cctx, [condRes]) => {
        emitExpr(S, cctx, condRes, "i32");
        cctx.b.if_([0x6e]);
        cctx.blockDepth++;
        emitAsyncBlockTail(S, cctx, expr.thenBranch);
        cctx.b.else_();
        if (expr.elseBranch) {
          if (expr.elseBranch.kind === "if_expr") emitAsyncSingleExpr(S, cctx, expr.elseBranch);
          else emitAsyncBlockTail(S, cctx, expr.elseBranch);
        } else {
          cctx.b.globalGet(S.gNull).call(S.H.promiseResolve);
        }
        cctx.blockDepth--;
        cctx.b.end();
      });
      return;
    }
    case "match_expr": {
      emitAsyncLiftExprs(S, ctx, [expr.scrutinee], (cctx, [scrutRes]) => {
        const cb = cctx.b;
        const scrutLoc = cb.addLocal(VT_ANY);
        emitExpr(S, cctx, scrutRes, "any");
        cb.localSet(scrutLoc);
        cb.block([0x6e]);
        cctx.blockDepth++;
        const exitDepth = cctx.blockDepth;
        for (const arm of expr.arms) {
          cb.block([0x40]);
          cctx.blockDepth++;
          const failDepth = cctx.blockDepth;
          cctx.scopes.push(new Map());
          emitPatternMatch(S, cctx, arm.pattern, scrutLoc, failDepth);
          if (arm.guard) {
            emitExpr(S, cctx, arm.guard, "i32");
            cb.i32Eqz().brIf(cctx.blockDepth - failDepth);
          }
          emitAsyncExprTail(S, cctx, arm.body);
          cctx.scopes.pop();
          cb.br(cctx.blockDepth - exitDepth);
          cctx.blockDepth--;
          cb.end();
        }
        cb.i32Const(S.TRAP_MATCH_CODE).i32Const(S.TRAP_MATCH_MSG).call(S.H.trap).unreachable();
        cctx.blockDepth--;
        cb.end();
      });
      return;
    }
    case "while_expr": {
      // Lower async `while cond { body }` into a recursive WasmGC CPS step closure!
      // Ensure mutated locals are boxed in `$Cell` or snapshot them (note: mutable locals in async loops should use live cells)
      const snapshot = snapshotAllLocals(ctx);
      const { fnIdx: stepFn, body: sb } = S.mod.addFuncWithType(S.T.closureFn, 3);
      S.mod.declareFuncRef(stepFn);
      const sctx = createFnEmitCtx(sb, 2, "any", true, ctx.capturedMutableVars, ctx.typeParamNames, ctx.selfStructName);
      restoreSnapshot(sb, S, sctx, snapshot);
      emitAsyncLiftExprs(S, sctx, [expr.cond], (cctx, [condRes]) => {
        emitExpr(S, cctx, condRes, "i32");
        cctx.b.if_([0x6e]);
        cctx.blockDepth++;
        emitAsyncBlockTail(S, cctx, expr.body);
        cctx.b.refFunc(stepFn).localGet(0).i32Const(1).structNew(S.T.splClosure);
        emitPushFx(cctx, S);
        cctx.b.call(S.H.promiseThen);
        cctx.b.else_();
        cctx.b.globalGet(S.gNull).call(S.H.promiseResolve);
        cctx.blockDepth--;
        cctx.b.end();
      });
      // Kick off step 0
      const envArr = b.addLocal(vtRef(S.T.anyArr, true));
      for (const entry of snapshot) {
        b.localGet(entry.binding.idx);
        if (!entry.binding.boxedCell) emitCoerce(b, S.T, entry.binding.kind, "any");
      }
      b.arrayNewFixed(S.T.anyArr, snapshot.length).localSet(envArr);
      b.localGet(envArr).refCast(S.T.anyArr).globalGet(S.gEmptyAnyArr);
      emitPushFx(ctx, S);
      b.call(stepFn);
      return;
    }
    case "for_expr": {
      emitAsyncLiftExprs(S, ctx, [expr.iter], (cctx, [iterRes]) => {
        const cb = cctx.b;
        const nextLoc = cb.addLocal(VT_ANY);
        emitExpr(S, cctx, iterRes, "any");
        emitPushFx(cctx, S);
        cb.call(S.helpers.toIter).localSet(nextLoc);

        const snapshot = snapshotAllLocals(cctx);
        const { fnIdx: stepFn, body: sb } = S.mod.addFuncWithType(S.T.closureFn, 3);
        S.mod.declareFuncRef(stepFn);
        const sctx = createFnEmitCtx(sb, 2, "any", true, cctx.capturedMutableVars, cctx.typeParamNames, cctx.selfStructName);
        restoreSnapshot(sb, S, sctx, snapshot);

        const nSlot = snapshot.length;
        const sNext = sb.addLocal(VT_ANY);
        const stepEnum = sb.addLocal(vtRef(S.T.splEnum, true));
        const someTag = S.plan.internTag("Some");
        sb.localGet(0).i32Const(nSlot).arrayGet(S.T.anyArr).localSet(sNext);

        sb.localGet(sNext).globalGet(S.gEmptyAnyArr);
        emitPushFx(sctx, S);
        sb.call(S.helpers.invokeClosure).refCast(S.T.splEnum).localTee(stepEnum);
        sb.structGet(S.T.splEnum, 1).i32Const(someTag).i32Ne();
        sb.if_([0x6e]);
        sb.globalGet(S.gNull).call(S.H.promiseResolve);
        sb.else_();
        const elLoc = sb.addLocal(VT_ANY);
        sb.localGet(stepEnum).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr).localSet(elLoc);
        sctx.scopes.push(new Map());
        sctx.scopes[sctx.scopes.length - 1].set(expr.binding, { idx: elLoc, kind: "any", boxedCell: false });
        emitAsyncBlockTail(S, sctx, expr.body);
        sctx.scopes.pop();
        sb.refFunc(stepFn).localGet(0).i32Const(1).structNew(S.T.splClosure);
        emitPushFx(sctx, S);
        sb.call(S.H.promiseThen);
        sb.end();

        // Build env = [...snapshot, nextCl] and start step 0
        const envArr = cb.addLocal(vtRef(S.T.anyArr, true));
        for (const entry of snapshot) {
          cb.localGet(entry.binding.idx);
          if (!entry.binding.boxedCell) emitCoerce(cb, S.T, entry.binding.kind, "any");
        }
        cb.localGet(nextLoc).arrayNewFixed(S.T.anyArr, snapshot.length + 1).localSet(envArr);
        cb.localGet(envArr).refCast(S.T.anyArr).globalGet(S.gEmptyAnyArr);
        emitPushFx(cctx, S);
        cb.call(stepFn);
      });
      return;
    }
    case "try_prop": {
      const { fnIdx, body: cb } = S.mod.addFuncWithType(S.T.closureFn, 3);
      S.mod.declareFuncRef(fnIdx);
      const valLoc = cb.addLocal(VT_ANY);
      const tagLoc = cb.addLocal(VT_I32);
      cb.localGet(1).i32Const(0).arrayGet(S.T.anyArr).localTee(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 1).localSet(tagLoc);
      cb.localGet(tagLoc)
        .i32Const(S.plan.internTag("None"))
        .i32Eq()
        .localGet(tagLoc)
        .i32Const(S.plan.internTag("Err"))
        .i32Eq()
        .i32Or();
      cb.if_([0x6e]);
      cb.localGet(valLoc).call(S.H.promiseResolve);
      cb.else_();
      cb.localGet(valLoc).refCast(S.T.splEnum).structGet(S.T.splEnum, 2).i32Const(0).arrayGet(S.T.anyArr).call(S.H.promiseResolve);
      cb.end();

      emitAsyncSingleExpr(S, ctx, expr.expr);
      b.refFunc(fnIdx).globalGet(S.gEmptyAnyArr).i32Const(1).structNew(S.T.splClosure);
      emitPushFx(ctx, S);
      b.call(S.H.promiseThen);
      return;
    }
    case "call": {
      // Lift any async arguments first (e.g. `assert_eq(async_fn(), 42)`), then invoke call!
      const needLiftCallee = S.plan.isAsyncExpr(expr.callee);
      const needLiftArgs = expr.args.some((a) => S.plan.isAsyncExpr(a));
      if (needLiftCallee || needLiftArgs) {
        const list = needLiftCallee ? [expr.callee, ...expr.args] : expr.args;
        emitAsyncLiftExprs(S, ctx, list, (cctx, resolved) => {
          const syn: Expr = {
            ...expr,
            callee: needLiftCallee ? resolved[0] : expr.callee,
            args: needLiftCallee ? resolved.slice(1) : resolved,
          };
          const info = S.checked.exprInfo.get(expr);
          if (info) S.checked.exprInfo.set(syn, info);
          emitExpr(S, cctx, syn, "any");
          cctx.b.call(S.H.promiseResolve);
        });
        return;
      }
      emitExpr(S, ctx, expr, "any");
      b.call(S.H.promiseResolve);
      return;
    }
    case "method_call": {
      const needLiftObj = S.plan.isAsyncExpr(expr.object);
      const needLiftArgs = expr.args.some((a) => S.plan.isAsyncExpr(a));
      if (needLiftObj || needLiftArgs) {
        const list = needLiftObj ? [expr.object, ...expr.args] : expr.args;
        emitAsyncLiftExprs(S, ctx, list, (cctx, resolved) => {
          const syn: Expr = {
            ...expr,
            object: needLiftObj ? resolved[0] : expr.object,
            args: needLiftObj ? resolved.slice(1) : resolved,
          };
          const info = S.checked.exprInfo.get(expr);
          if (info) S.checked.exprInfo.set(syn, info);
          emitExpr(S, cctx, syn, "any");
          cctx.b.call(S.H.promiseResolve);
        });
        return;
      }
      emitExpr(S, ctx, expr, "any");
      b.call(S.H.promiseResolve);
      return;
    }
    case "binary": {
      emitAsyncLiftExprs(S, ctx, [expr.left, expr.right], (cctx, [l, r]) => {
        const syn: Expr = { ...expr, left: l, right: r };
        const info = S.checked.exprInfo.get(expr);
        if (info) S.checked.exprInfo.set(syn, info);
        emitExpr(S, cctx, syn, "any");
        cctx.b.call(S.H.promiseResolve);
      });
      return;
    }
    case "unary": {
      emitAsyncLiftExprs(S, ctx, [expr.operand], (cctx, [op]) => {
        const syn: Expr = { ...expr, operand: op };
        const info = S.checked.exprInfo.get(expr);
        if (info) S.checked.exprInfo.set(syn, info);
        emitExpr(S, cctx, syn, "any");
        cctx.b.call(S.H.promiseResolve);
      });
      return;
    }
    case "template_str": {
      const exprIndices: number[] = [];
      const subExprs: Expr[] = [];
      expr.parts.forEach((p, idx) => {
        if (p.kind === "expr") {
          exprIndices.push(idx);
          subExprs.push(p.expr);
        }
      });
      emitAsyncLiftExprs(S, ctx, subExprs, (cctx, resolved) => {
        const parts = expr.parts.slice();
        exprIndices.forEach((pIdx, rIdx) => {
          parts[pIdx] = { kind: "expr", expr: resolved[rIdx] };
        });
        const syn: Expr = { ...expr, parts };
        emitExpr(S, cctx, syn, "any");
        cctx.b.call(S.H.promiseResolve);
      });
      return;
    }
    case "pipe": {
      if (expr.right.kind === "call") {
        const syn: Expr = {
          kind: "call",
          callee: expr.right.callee,
          typeArgs: expr.right.typeArgs,
          args: [expr.left, ...expr.right.args],
          span: expr.span,
        };
        const rInfo = S.checked.exprInfo.get(expr.right);
        if (rInfo) S.checked.exprInfo.set(syn, rInfo);
        emitAsyncSingleExpr(S, ctx, syn);
        return;
      }
      const syn: Expr = { kind: "call", callee: expr.right, args: [expr.left], span: expr.span };
      const info = S.checked.exprInfo.get(expr);
      if (info) S.checked.exprInfo.set(syn, info);
      emitAsyncSingleExpr(S, ctx, syn);
      return;
    }
    case "array_lit":
    case "tuple_lit": {
      emitAsyncLiftExprs(S, ctx, expr.elems, (cctx, resolved) => {
        const syn: Expr = { ...expr, elems: resolved };
        const info = S.checked.exprInfo.get(expr);
        if (info) S.checked.exprInfo.set(syn, info);
        emitExpr(S, cctx, syn, "any");
        cctx.b.call(S.H.promiseResolve);
      });
      return;
    }
    case "record_lit":
    case "struct_lit": {
      emitAsyncLiftExprs(S, ctx, expr.fields.map((f) => f.value), (cctx, resolved) => {
        const syn: Expr = {
          ...expr,
          fields: expr.fields.map((f, i) => ({ ...f, value: resolved[i] })),
        };
        const info = S.checked.exprInfo.get(expr);
        if (info) S.checked.exprInfo.set(syn, info);
        emitExpr(S, cctx, syn, "any");
        cctx.b.call(S.H.promiseResolve);
      });
      return;
    }
    default: {
      emitExpr(S, ctx, expr, "any");
      b.call(S.H.promiseResolve);
      return;
    }
  }
}

interface SnapshotEntry {
  name: string;
  binding: LocalBinding;
  isTypeParam?: boolean;
}

function snapshotAllLocals(ctx: FnEmitCtx): SnapshotEntry[] {
  const seen = new Set<string>();
  const out: SnapshotEntry[] = [];
  for (let i = ctx.scopes.length - 1; i >= 0; i--) {
    for (const [name, binding] of ctx.scopes[i]) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, binding });
    }
  }
  for (const [tpName, locIdx] of ctx.typeParamLocals) {
    out.push({ name: tpName, binding: { idx: locIdx, kind: "i32", boxedCell: false }, isTypeParam: true });
  }
  return out;
}

function restoreSnapshot(cb: WasmFuncBuilder, S: EmitterShared, cctx: FnEmitCtx, snap: SnapshotEntry[]): void {
  snap.forEach((entry, idx) => {
    if (entry.isTypeParam) {
      const loc = cb.addLocal(VT_I32);
      cb.localGet(0).i32Const(idx).arrayGet(S.T.anyArr);
      emitCoerce(cb, S.T, "any", "i32");
      cb.localSet(loc);
      cctx.typeParamLocals.set(entry.name, loc);
    } else if (entry.binding.boxedCell) {
      const loc = cb.addLocal(vtRef(S.T.cell, true));
      cb.localGet(0).i32Const(idx).arrayGet(S.T.anyArr).refCast(S.T.cell).localSet(loc);
      cctx.scopes[0].set(entry.name, { idx: loc, kind: "any", boxedCell: true, structName: entry.binding.structName });
    } else {
      const loc = cb.addLocal(scalarToValType(entry.binding.kind));
      cb.localGet(0).i32Const(idx).arrayGet(S.T.anyArr);
      emitCoerce(cb, S.T, "any", entry.binding.kind);
      cb.localSet(loc);
      cctx.scopes[0].set(entry.name, { idx: loc, kind: entry.binding.kind, boxedCell: false, structName: entry.binding.structName });
    }
  });
}

function emitContClosure(b: WasmFuncBuilder, S: EmitterShared, fnIdx: number, snap: SnapshotEntry[]): void {
  b.refFunc(fnIdx);
  for (const entry of snap) {
    b.localGet(entry.binding.idx);
    if (!entry.binding.boxedCell) {
      emitCoerce(b, S.T, entry.binding.kind, "any");
    }
  }
  b.arrayNewFixed(S.T.anyArr, snap.length);
  b.i32Const(1);
  b.structNew(S.T.splClosure);
}

// ============================================================================
// AST Helpers
// ============================================================================

function collectFreeVars(lam: Extract<Expr, { kind: "lambda" }>): Set<string> {
  const free = new Set<string>();
  const bound = new Set<string>(lam.params.map((p) => p.name));
  const visit = (e: Expr, scope: Set<string>): void => {
    switch (e.kind) {
      case "ident":
        if (!scope.has(e.name)) free.add(e.name);
        return;
      case "lambda": {
        const inner = new Set(scope);
        e.params.forEach((p) => inner.add(p.name));
        visit(e.body, inner);
        return;
      }
      case "block": {
        const inner = new Set(scope);
        for (const s of e.stmts) {
          if (s.kind === "let_stmt") {
            visit(s.init, inner);
            inner.add(s.name);
          } else if (s.kind === "assign_stmt") {
            if (s.target.kind === "lv_ident") {
              if (!inner.has(s.target.name)) free.add(s.target.name);
            } else if (s.target.kind === "lv_field") {
              visit(s.target.object, inner);
            } else {
              visit(s.target.object, inner);
              visit(s.target.index, inner);
            }
            visit(s.value, inner);
          } else visit(s.expr, inner);
        }
        if (e.tail) visit(e.tail, inner);
        return;
      }
      case "if_expr":
        visit(e.cond, scope);
        visit(e.thenBranch, scope);
        if (e.elseBranch) visit(e.elseBranch, scope);
        return;
      case "match_expr":
        visit(e.scrutinee, scope);
        for (const a of e.arms) {
          const inner = new Set(scope);
          collectPatNames(a.pattern, inner);
          if (a.guard) visit(a.guard, inner);
          visit(a.body, inner);
        }
        return;
      case "loop_expr":
        visit(e.body, scope);
        return;
      case "while_expr":
        visit(e.cond, scope);
        visit(e.body, scope);
        return;
      case "for_expr": {
        visit(e.iter, scope);
        const inner = new Set(scope);
        inner.add(e.binding);
        visit(e.body, inner);
        return;
      }
      case "with_effects":
        e.handlers.forEach((h) => visit(h.handlerExpr, scope));
        visit(e.body, scope);
        return;
      case "binary":
        visit(e.left, scope);
        visit(e.right, scope);
        return;
      case "unary":
        visit(e.operand, scope);
        return;
      case "pipe":
        visit(e.left, scope);
        visit(e.right, scope);
        return;
      case "try_prop":
        visit(e.expr, scope);
        return;
      case "return_expr":
        if (e.value) visit(e.value, scope);
        return;
      case "call":
        visit(e.callee, scope);
        e.args.forEach((a) => visit(a, scope));
        return;
      case "method_call":
        visit(e.object, scope);
        e.args.forEach((a) => visit(a, scope));
        return;
      case "field":
        visit(e.object, scope);
        return;
      case "is_expr":
        visit(e.expr, scope);
        return;
      case "index":
        visit(e.object, scope);
        visit(e.index, scope);
        return;
      case "array_lit":
      case "tuple_lit":
        e.elems.forEach((el) => visit(el, scope));
        return;
      case "record_lit":
        e.fields.forEach((f) => visit(f.value, scope));
        return;
      case "struct_lit":
        if (e.base) visit(e.base, scope);
        e.fields.forEach((f) => visit(f.value, scope));
        return;
      case "quantifier":
        visit(e.domain, scope);
        {
          const next = new Set(scope);
          next.add(e.binding);
          visit(e.body, next);
        }
        return;
      case "template_str":
        for (const p of e.parts) if (p.kind === "expr") visit(p.expr, scope);
        return;
      default:
        return;
    }
  };
  visit(lam.body, bound);
  return free;
}

function collectPatNames(p: Pattern, out: Set<string>): void {
  switch (p.kind) {
    case "pat_ident":
      out.add(p.name);
      return;
    case "pat_tuple":
      p.elems.forEach((e) => collectPatNames(e, out));
      return;
    case "pat_record":
      p.fields.forEach((f) => collectPatNames(f.pattern, out));
      return;
    case "pat_variant":
      p.args?.forEach((a) => collectPatNames(a, out));
      p.fields?.forEach((f) => collectPatNames(f.pattern, out));
      return;
    case "pat_or":
      p.patterns.forEach((sp) => collectPatNames(sp, out));
      return;
    default:
      return;
  }
}

function callsNonPureFn(block: BlockExpr, plan: WasmProgramPlan): boolean {
  let found = false;
  const visit = (e: Expr): void => {
    if (found) return;
    switch (e.kind) {
      case "call":
        if (e.callee.kind === "ident") {
          const fp = plan.fnPlans.get(e.callee.name);
          if (fp && !fp.isPure) {
            found = true;
            return;
          }
        }
        visit(e.callee);
        e.args.forEach(visit);
        return;
      case "method_call": {
        const mc = plan.checked.exprInfo.get(e)?.methodCall;
        if (mc?.kind === "ufcs") {
          const fp = plan.fnPlans.get(mc.targetName);
          if (fp && !fp.isPure) {
            found = true;
            return;
          }
        }
        visit(e.object);
        e.args.forEach(visit);
        return;
      }
      case "block":
        for (const s of e.stmts) {
          if (s.kind === "let_stmt") visit(s.init);
          else if (s.kind === "assign_stmt") {
            if (s.target.kind === "lv_field") visit(s.target.object);
            else if (s.target.kind === "lv_index") {
              visit(s.target.object);
              visit(s.target.index);
            }
            visit(s.value);
          } else visit(s.expr);
        }
        if (e.tail) visit(e.tail);
        return;
      case "if_expr":
        visit(e.cond);
        visit(e.thenBranch);
        if (e.elseBranch) visit(e.elseBranch);
        return;
      case "match_expr":
        visit(e.scrutinee);
        for (const a of e.arms) {
          if (a.guard) visit(a.guard);
          visit(a.body);
        }
        return;
      case "loop_expr":
        visit(e.body);
        return;
      case "while_expr":
        visit(e.cond);
        visit(e.body);
        return;
      case "for_expr":
        visit(e.iter);
        visit(e.body);
        return;
      case "binary":
        visit(e.left);
        visit(e.right);
        return;
      case "unary":
        visit(e.operand);
        return;
      case "pipe":
        visit(e.left);
        visit(e.right);
        return;
      case "try_prop":
        visit(e.expr);
        return;
      case "return_expr":
        if (e.value) visit(e.value);
        return;
      case "array_lit":
      case "tuple_lit":
        e.elems.forEach(visit);
        return;
      case "record_lit":
        e.fields.forEach((f) => visit(f.value));
        return;
      case "struct_lit":
        if (e.base) visit(e.base);
        e.fields.forEach((f) => visit(f.value));
        return;
      case "quantifier":
        visit(e.domain);
        visit(e.body);
        return;
      case "field":
        visit(e.object);
        return;
      case "is_expr":
        visit(e.expr);
        return;
      case "index":
        visit(e.object);
        visit(e.index);
        return;
      case "template_str":
        for (const p of e.parts) if (p.kind === "expr") visit(p.expr);
        return;
      default:
        return;
    }
  };
  visit(block);
  return found;
}
