import {
  BinaryOp,
  BlockExpr,
  ContractClausesAst,
  Diagnostic,
  EffectDecl,
  EnumDecl,
  Expr,
  ExternFnDecl,
  FnDecl,
  ImplDecl,
  LoopContractsAst,
  MatchArm,
  Pattern,
  ProgramAst,
  Span,
  SplCompileError,
  StructDecl,
  TestDecl,
  TraitDecl,
  TypeAliasDecl,
  TypeAst,
} from "./ast.js";
import {
  EffectSet,
  FieldPolarity,
  IfaceName,
  TY_BIGINT,
  TY_BOOLEAN,
  TY_BOT,
  TY_IFACE_CALLABLE,
  TY_IFACE_COMPOSITE,
  TY_IFACE_ENUM,
  TY_IFACE_NUMERIC,
  TY_IFACE_PRIMITIVE,
  TY_IFACE_RECORD,
  TY_IFACE_TUPLE,
  TY_JS_VALUE,
  TY_NULL,
  TY_NUMBER,
  TY_STRING,
  TY_SYMBOL,
  TY_TOP,
  Ty,
  TypeSolver,
  formatTy,
  makeArrayTy,
  makeEffectSet,
  makeInterTy,
  makeMutRecordTy,
  makeOptionTy,
  makeOrderingTy,
  makeReadonlyArrayTy,
  makeRecordTy,
  makeResultTy,
  makeTupleTy,
  makeUnionTy,
  unionEffects,
} from "./types.js";

export const CORE_SYNC_EFFECTS = new Set(["env", "clock", "rand", "io", "ffi"]);
export const CORE_ASYNC_EFFECTS = new Set(["net", "fs", "proc", "ffi_async"]);

export const BUILTIN_TRAITS = new Set([
  "Add",
  "Sub",
  "Mul",
  "Div",
  "Rem",
  "Pow",
  "Neg",
  "Not",
  "BitNot",
  "BitAnd",
  "BitOr",
  "BitXor",
  "Shl",
  "Shr",
  "Ushr",
  "Eq",
  "Ord",
  "Index",
  "IndexSet",
  "Iterable",
  "From",
  "To",
  "TryFrom",
  "TryTo",
  "FromJs",
  "ToJs",
]);

export const SEALED_BUILTIN_TYPES = new Set([
  "number",
  "string",
  "boolean",
  "bigint",
  "symbol",
  "Null",
  "Object",
  "Never",
  "Array",
  "ReadonlyArray",
  "Option",
  "Result",
  "Ordering",
  "Range",
  "Map",
  "Set",
  "JsRef",
  "JsValue",
]);

export const BINARY_OP_TRAIT: Partial<Record<BinaryOp, string>> = {
  "+": "Add",
  "-": "Sub",
  "*": "Mul",
  "/": "Div",
  "%": "Rem",
  "**": "Pow",
  "&": "BitAnd",
  "|": "BitOr",
  "^": "BitXor",
  "<<": "Shl",
  ">>": "Shr",
  ">>>": "Ushr",
  "==": "Eq",
  "!=": "Eq",
  "<": "Ord",
  "<=": "Ord",
  ">": "Ord",
  ">=": "Ord",
};

export interface CheckedFnInfo {
  name: string;
  isPub: boolean;
  typeParams: string[];
  params: Array<{ name: string; type: Ty }>;
  retType: Ty;
  inferredEffects: Set<string>;
  isAsync: boolean;
  isEffectPolymorphic: boolean;
  effectCap?: string[];
  usesAssume?: boolean;
  decl?: FnDecl;
}

export interface CheckedMethodCallInfo {
  kind: "inherent" | "trait" | "builtin_iface" | "ufcs" | "effect";
  targetName: string;
  traitName?: string;
  effectName?: string;
  isAsyncEffect?: boolean;
}

export interface CheckedExprInfo {
  type: Ty;
  effects: Set<string>;
  methodCall?: CheckedMethodCallInfo;
  operatorImpl?: { typeName: string; traitName: string; methodName: string };
  resolvedPath?: { kind: "enum_unit" | "enum_ctor" | "trait_method" | "fn"; enumName?: string; variantName?: string; target?: string };
}

export interface CheckedProgram {
  program: ProgramAst;
  moduleName: string;
  structs: Map<string, StructDecl>;
  structInvariantFields: Map<string, Set<string>>;
  enums: Map<string, EnumDecl>;
  traits: Map<string, TraitDecl>;
  effects: Map<string, { isAsync: boolean; decl?: EffectDecl }>;
  externs: Map<string, ExternFnDecl>;
  functions: Map<string, CheckedFnInfo>;
  inherentMethods: Map<string, Map<string, FnDecl>>;
  traitImpls: Array<{ traitName: string; traitArgs: Ty[]; targetName: string; impl: ImplDecl }>;
  tests: TestDecl[];
  exprInfo: Map<Expr, CheckedExprInfo>;
  solver: TypeSolver;
}

interface VarBinding {
  type: Ty;
  weak: boolean;
  typeParams?: Set<number>;
}

class Scope {
  private readonly vars = new Map<string, VarBinding>();
  constructor(public readonly parent?: Scope) {}
  set(name: string, binding: VarBinding): void {
    this.vars.set(name, binding);
  }
  get(name: string): VarBinding | undefined {
    return this.vars.get(name) ?? this.parent?.get(name);
  }
  child(): Scope {
    return new Scope(this);
  }
}

export interface CheckOptions {
  skipTestChecks?: boolean;
}

export function checkProgram(program: ProgramAst, options: CheckOptions = {}): CheckedProgram {
  const solver = new TypeSolver();
  const diagnostics: Diagnostic[] = [];
  const moduleName = program.moduleName ?? "main";

  const report = (code: string, message: string, span?: Span): void => {
    diagnostics.push({ code, message, span });
  };

  const structs = new Map<string, StructDecl>();
  const enums = new Map<string, EnumDecl>();
  const traits = new Map<string, TraitDecl>();
  const typeAliases = new Map<string, TypeAliasDecl>();
  const effectDecls = new Map<string, { isAsync: boolean; decl?: EffectDecl }>();
  const externs = new Map<string, ExternFnDecl>();
  const fnDecls = new Map<string, FnDecl>();
  const inherentMethods = new Map<string, Map<string, FnDecl>>();
  const traitImpls: Array<{ traitName: string; traitArgs: Ty[]; targetName: string; impl: ImplDecl }> = [];
  const tests: TestDecl[] = [];
  const exprInfo = new Map<Expr, CheckedExprInfo>();

  // Register core effects
  for (const e of CORE_SYNC_EFFECTS) effectDecls.set(e, { isAsync: false });
  for (const e of CORE_ASYNC_EFFECTS) effectDecls.set(e, { isAsync: true });

  // Register built-in ADTs
  enums.set("Option", {
    kind: "enum",
    isPub: true,
    name: "Option",
    typeParams: [{ name: "T", bounds: [], span: program.span }],
    variants: [
      { name: "Some", payload: { kind: "tuple", types: [{ kind: "t_named", name: "T", typeArgs: [], span: program.span }] }, span: program.span },
      { name: "None", payload: { kind: "unit" }, span: program.span },
    ],
    span: program.span,
  });
  enums.set("Result", {
    kind: "enum",
    isPub: true,
    name: "Result",
    typeParams: [
      { name: "T", bounds: [], span: program.span },
      { name: "E", bounds: [], span: program.span },
    ],
    variants: [
      { name: "Ok", payload: { kind: "tuple", types: [{ kind: "t_named", name: "T", typeArgs: [], span: program.span }] }, span: program.span },
      { name: "Err", payload: { kind: "tuple", types: [{ kind: "t_named", name: "E", typeArgs: [], span: program.span }] }, span: program.span },
    ],
    span: program.span,
  });
  enums.set("Ordering", {
    kind: "enum",
    isPub: true,
    name: "Ordering",
    typeParams: [],
    variants: [
      { name: "Less", payload: { kind: "unit" }, span: program.span },
      { name: "Equal", payload: { kind: "unit" }, span: program.span },
      { name: "Greater", payload: { kind: "unit" }, span: program.span },
    ],
    span: program.span,
  });

  // Pass 1: Collect top-level declarations
  for (const d of program.decls) {
    switch (d.kind) {
      case "struct":
        if (structs.has(d.name) || enums.has(d.name)) report("E_DUP_DECL", `Duplicate type '${d.name}'`, d.span);
        structs.set(d.name, d);
        break;
      case "enum":
        if (structs.has(d.name) || enums.has(d.name)) report("E_DUP_DECL", `Duplicate type '${d.name}'`, d.span);
        enums.set(d.name, d);
        break;
      case "trait":
        if (traits.has(d.name) || BUILTIN_TRAITS.has(d.name)) report("E_DUP_DECL", `Duplicate or reserved trait '${d.name}'`, d.span);
        traits.set(d.name, d);
        break;
      case "type_alias":
        if (typeAliases.has(d.name)) report("E_DUP_DECL", `Duplicate type alias '${d.name}'`, d.span);
        typeAliases.set(d.name, d);
        break;
      case "effect":
        if (effectDecls.has(d.name)) report("E_DUP_DECL", `Duplicate effect '${d.name}'`, d.span);
        effectDecls.set(d.name, { isAsync: d.isAsync, decl: d });
        break;
      case "extern_fn":
        if (externs.has(d.name) || fnDecls.has(d.name)) report("E_DUP_DECL", `Duplicate function '${d.name}'`, d.span);
        externs.set(d.name, d);
        break;
      case "fn":
        if (fnDecls.has(d.name) || externs.has(d.name)) report("E_DUP_DECL", `Duplicate function '${d.name}'`, d.span);
        fnDecls.set(d.name, d);
        break;
      case "test":
        tests.push(d);
        break;
    }
  }

  // Pass 2: Validate type aliases are non-cyclic (SPEC §2.5)
  const checkAliasCycle = (name: string, stack: Set<string>, span: Span): void => {
    const alias = typeAliases.get(name);
    if (!alias) return;
    const walk = (t: TypeAst): void => {
      switch (t.kind) {
        case "t_named":
          if (stack.has(t.name)) {
            report("E_CYCLIC_ALIAS", `Unguarded cyclic type alias '${t.name}' is forbidden (§2.5)`, t.span);
            return;
          }
          if (typeAliases.has(t.name)) {
            const next = new Set(stack);
            next.add(t.name);
            checkAliasCycle(t.name, next, span);
          }
          t.typeArgs.forEach(walk);
          return;
        case "t_array":
        case "t_readonly_array":
          walk(t.elem);
          return;
        case "t_tuple":
          t.elems.forEach(walk);
          return;
        case "t_record":
          t.fields.forEach((f) => walk(f.type));
          return;
        case "t_union":
        case "t_intersection":
          t.members.forEach(walk);
          return;
        case "t_fn":
          t.params.forEach(walk);
          walk(t.ret);
          return;
      }
    };
    walk(alias.target);
  };
  for (const [name, alias] of typeAliases.entries()) {
    checkAliasCycle(name, new Set([name]), alias.span);
  }

  // Pass 2b: Extract invariant-protected fields for each struct (VERIFICATION_SPEC §4.4)
  const structInvariantFields = new Map<string, Set<string>>();
  const collectSelfFields = (expr: Expr, out: Set<string>): void => {
    switch (expr.kind) {
      case "field":
        if (expr.object.kind === "ident" && expr.object.name === "self") {
          out.add(expr.field);
        } else {
          collectSelfFields(expr.object, out);
        }
        return;
      case "binary":
      case "pipe":
        collectSelfFields(expr.left, out);
        collectSelfFields(expr.right, out);
        return;
      case "unary":
        collectSelfFields(expr.operand, out);
        return;
      case "is_expr":
      case "try_prop":
        collectSelfFields(expr.expr, out);
        return;
      case "index":
        collectSelfFields(expr.object, out);
        collectSelfFields(expr.index, out);
        return;
      case "method_call":
        collectSelfFields(expr.object, out);
        expr.args.forEach((a) => collectSelfFields(a, out));
        return;
      case "call":
        collectSelfFields(expr.callee, out);
        expr.args.forEach((a) => collectSelfFields(a, out));
        return;
      case "if_expr":
        collectSelfFields(expr.cond, out);
        expr.thenBranch.stmts.forEach((s) => {
          if (s.kind === "let_stmt") collectSelfFields(s.init, out);
          else if (s.kind === "expr_stmt") collectSelfFields(s.expr, out);
        });
        if (expr.thenBranch.tail) collectSelfFields(expr.thenBranch.tail, out);
        if (expr.elseBranch) collectSelfFields(expr.elseBranch, out);
        return;
      case "match_expr":
        collectSelfFields(expr.scrutinee, out);
        expr.arms.forEach((a) => {
          if (a.guard) collectSelfFields(a.guard, out);
          collectSelfFields(a.body, out);
        });
        return;
      case "quantifier":
        collectSelfFields(expr.domain, out);
        collectSelfFields(expr.body, out);
        return;
      case "block":
        expr.stmts.forEach((s) => {
          if (s.kind === "let_stmt") collectSelfFields(s.init, out);
          else if (s.kind === "expr_stmt") collectSelfFields(s.expr, out);
        });
        if (expr.tail) collectSelfFields(expr.tail, out);
        return;
      case "array_lit":
      case "tuple_lit":
        expr.elems.forEach((e) => collectSelfFields(e, out));
        return;
      case "record_lit":
      case "struct_lit":
        if (expr.kind === "struct_lit" && expr.base) collectSelfFields(expr.base, out);
        expr.fields.forEach((f) => collectSelfFields(f.value, out));
        return;
      case "template_str":
        expr.parts.forEach((p) => {
          if (p.kind === "expr") collectSelfFields(p.expr, out);
        });
        return;
      default:
        return;
    }
  };
  for (const s of structs.values()) {
    if (s.invariants && s.invariants.length > 0) {
      const fset = new Set<string>();
      for (const inv of s.invariants) collectSelfFields(inv.expr, fset);
      structInvariantFields.set(s.name, fset);
    }
  }

  // Helper: Resolve TypeAst -> Ty (isorecursive for nominal structs/enums!)
  const resolveType = (
    ast: TypeAst,
    typeParamMap: Map<string, Ty>,
    aliasStack = new Set<string>(),
    structStack = new Set<string>()
  ): Ty => {
    switch (ast.kind) {
      case "t_prim":
        switch (ast.name) {
          case "number":
            return TY_NUMBER;
          case "string":
            return TY_STRING;
          case "boolean":
            return TY_BOOLEAN;
          case "bigint":
            return TY_BIGINT;
          case "symbol":
            return TY_SYMBOL;
          case "Null":
            return TY_NULL;
          case "Object":
            return TY_TOP;
          case "Never":
            return TY_BOT;
          case "JsValue":
            return TY_JS_VALUE;
        }
      case "t_array":
        return makeArrayTy(resolveType(ast.elem, typeParamMap, aliasStack, structStack));
      case "t_readonly_array":
        return makeReadonlyArrayTy(resolveType(ast.elem, typeParamMap, aliasStack, structStack));
      case "t_tuple":
        return makeTupleTy(ast.elems.map((e) => resolveType(e, typeParamMap, aliasStack, structStack)));
      case "t_union":
        return makeUnionTy(ast.members.map((m) => resolveType(m, typeParamMap, aliasStack, structStack)));
      case "t_intersection":
        return makeInterTy(ast.members.map((m) => resolveType(m, typeParamMap, aliasStack, structStack)));
      case "t_record": {
        const fields = new Map<string, FieldPolarity>();
        for (const f of ast.fields) {
          const ft = resolveType(f.type, typeParamMap, aliasStack, structStack);
          fields.set(f.name, f.mode === "readonly" ? { read: ft } : { read: ft, write: ft });
        }
        return makeRecordTy(fields, ast.open);
      }
      case "t_fn": {
        const params = ast.params.map((p) => resolveType(p, typeParamMap, aliasStack, structStack));
        const ret = resolveType(ast.ret, typeParamMap, aliasStack, structStack);
        const effs = ast.effects
          ? makeEffectSet(ast.effects)
          : makeEffectSet([], [solver.freshEffectVar()]);
        return { kind: "fn", params, effects: effs, ret };
      }
      case "t_named": {
        if (typeParamMap.has(ast.name)) return typeParamMap.get(ast.name)!;
        if (ast.name === "Self" && typeParamMap.has("Self")) return typeParamMap.get("Self")!;
        if (ast.name.startsWith("Self.")) return TY_TOP; // associated type projection resolved in impls
        if (ast.name === "Primitive") return TY_IFACE_PRIMITIVE;
        if (ast.name === "Numeric") return TY_IFACE_NUMERIC;
        if (ast.name === "Callable") return TY_IFACE_CALLABLE;
        if (ast.name === "Composite") return TY_IFACE_COMPOSITE;
        if (ast.name === "Record") return TY_IFACE_RECORD;
        if (ast.name === "Tuple") return TY_IFACE_TUPLE;
        if (ast.name === "Enum") return TY_IFACE_ENUM;
        if (ast.name === "JsRef") {
          const inner = ast.typeArgs[0] ? resolveType(ast.typeArgs[0], typeParamMap, aliasStack, structStack) : TY_TOP;
          return { kind: "js_ref", inner };
        }
        if (ast.name === "Map" || ast.name === "Set") {
          const args = ast.typeArgs.map((a) => resolveType(a, typeParamMap, aliasStack, structStack));
          return { kind: "struct", name: ast.name, typeArgs: args, fields: new Map() };
        }
        if (ast.name === "Range") return makeRangeTy();
        if (ast.name === "TypeInfo") return makeTypeInfoTy();
        if (ast.name === "FieldInfo") return makeFieldInfoTy();
        if (ast.name === "VariantInfo") return makeVariantInfoTy();
        if (ast.name === "ConstructorInfo") return makeCtorInfoTy();
        if (ast.name === "Error" || ast.name === "FfiError" || ast.name === "BoundsError" || ast.name === "ConstructError") {
          return makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true);
        }
        if (typeAliases.has(ast.name)) {
          if (aliasStack.has(ast.name)) return TY_TOP;
          const alias = typeAliases.get(ast.name)!;
          const nextMap = new Map(typeParamMap);
          alias.typeParams.forEach((tp, idx) => {
            const arg = ast.typeArgs[idx]
              ? resolveType(ast.typeArgs[idx], typeParamMap, aliasStack, structStack)
              : solver.freshVar();
            nextMap.set(tp.name, arg);
          });
          const nextStack = new Set(aliasStack);
          nextStack.add(ast.name);
          return resolveType(alias.target, nextMap, nextStack, structStack);
        }
        if (structs.has(ast.name)) {
          const s = structs.get(ast.name)!;
          const args = s.typeParams.map((tp, idx) =>
            ast.typeArgs[idx] ? resolveType(ast.typeArgs[idx], typeParamMap, aliasStack, structStack) : solver.freshVar()
          );
          const fields = new Map<string, Ty>();
          // Isorecursive guard: if already unfolding this struct, leave fields empty on inner ref
          if (!structStack.has(ast.name)) {
            const nextMap = new Map<string, Ty>();
            s.typeParams.forEach((tp, i) => nextMap.set(tp.name, args[i]));
            const nextStructStack = new Set(structStack);
            nextStructStack.add(ast.name);
            for (const f of s.fields) {
              fields.set(f.name, resolveType(f.type, nextMap, aliasStack, nextStructStack));
            }
          }
          return {
            kind: "struct",
            name: s.name,
            typeArgs: args,
            fields,
            isReadonly: s.isReadonly,
            invariantFields: structInvariantFields.get(s.name),
          };
        }
        if (enums.has(ast.name)) {
          const e = enums.get(ast.name)!;
          const args = e.typeParams.map((tp, idx) =>
            ast.typeArgs[idx] ? resolveType(ast.typeArgs[idx], typeParamMap, aliasStack, structStack) : solver.freshVar()
          );
          return { kind: "enum", name: e.name, typeArgs: args };
        }
        report("E_UNKNOWN_TYPE", `Unknown type '${ast.name}'`, ast.span);
        return TY_TOP;
      }
    }
  };

  const getStructFields = (structName: string, typeArgs: Ty[]): Map<string, Ty> => {
    if (structName === "TypeInfo") {
      return new Map<string, Ty>([
        ["name", TY_STRING],
        ["module", TY_STRING],
        ["kind", TY_STRING],
        ["typeArgs", makeArrayTy(makeTypeInfoTy())],
        ["fields", makeArrayTy(makeFieldInfoTy())],
        ["variants", makeArrayTy(makeVariantInfoTy())],
        ["constructors", makeArrayTy(makeCtorInfoTy())],
      ]);
    }
    if (structName === "FieldInfo") {
      return new Map<string, Ty>([
        ["name", TY_STRING],
        ["type", makeTypeInfoTy()],
        ["mutable", TY_BOOLEAN],
      ]);
    }
    if (structName === "VariantInfo") {
      return new Map<string, Ty>([
        ["name", TY_STRING],
        ["payloadKind", TY_STRING],
        ["tupleTypes", makeArrayTy(makeTypeInfoTy())],
        ["fields", makeArrayTy(makeFieldInfoTy())],
      ]);
    }
    const s = structs.get(structName);
    if (!s) return new Map();
    const map = new Map<string, Ty>();
    s.typeParams.forEach((tp, i) => map.set(tp.name, typeArgs[i] ?? solver.freshVar()));
    const out = new Map<string, Ty>();
    for (const f of s.fields) {
      out.set(f.name, resolveType(f.type, map, new Set(), new Set([structName])));
    }
    return out;
  };

  // Pass 3: Register impl blocks & check coherence / orphan / sealed rules (§3.1)
  const seenImplKeys = new Set<string>();
  const getTargetTypeName = (t: TypeAst): string => {
    if (t.kind === "t_prim") return t.name;
    if (t.kind === "t_array") return "Array";
    if (t.kind === "t_readonly_array") return "ReadonlyArray";
    if (t.kind === "t_named") return t.name;
    return formatTy(resolveType(t, new Map()));
  };

  // Deep immutability check (VERIFICATION_SPEC §4.1)
  const isDeeplyImmutable = (
    ty: Ty,
    allowTypeParams = false,
    seen = new Set<string>()
  ): boolean => {
    const r = solver.resolvePositive(ty);
    switch (r.kind) {
      case "prim":
      case "bot":
        return true;
      case "iface":
        return r.name === "Primitive" || r.name === "Numeric";
      case "param":
        return allowTypeParams;
      case "var":
        return true; // unresolved var validated once instantiated/constrained
      case "tuple":
        return r.elems.every((e) => isDeeplyImmutable(e, allowTypeParams, seen));
      case "readonly_array":
        return isDeeplyImmutable(r.elem, allowTypeParams, seen);
      case "struct": {
        if (r.name === "Range") return true;
        const sDecl = structs.get(r.name);
        if (!sDecl?.isReadonly) return false;
        const key = `struct:${r.name}:${r.typeArgs.map((a) => formatTy(a)).join(",")}`;
        if (seen.has(key)) return true;
        const nextSeen = new Set(seen);
        nextSeen.add(key);
        if (!r.typeArgs.every((a) => isDeeplyImmutable(a, allowTypeParams, nextSeen))) return false;
        const fields = r.fields.size > 0 ? r.fields : getStructFields(r.name, r.typeArgs);
        for (const ft of fields.values()) {
          if (!isDeeplyImmutable(ft, allowTypeParams, nextSeen)) return false;
        }
        return true;
      }
      case "enum": {
        const eDecl = enums.get(r.name);
        if (!eDecl) return false;
        const key = `enum:${r.name}:${r.typeArgs.map((a) => formatTy(a)).join(",")}`;
        if (seen.has(key)) return true;
        const nextSeen = new Set(seen);
        nextSeen.add(key);
        const tpMap = new Map<string, Ty>();
        eDecl.typeParams.forEach((tp, idx) => tpMap.set(tp.name, r.typeArgs[idx] ?? TY_TOP));
        for (const v of eDecl.variants) {
          if (v.payload.kind === "tuple") {
            for (const pt of v.payload.types) {
              if (!isDeeplyImmutable(resolveType(pt, tpMap), allowTypeParams, nextSeen)) return false;
            }
          } else if (v.payload.kind === "struct") {
            for (const pf of v.payload.fields) {
              if (!isDeeplyImmutable(resolveType(pf.type, tpMap), allowTypeParams, nextSeen)) return false;
            }
          }
        }
        return true;
      }
      case "union":
        return r.members.every((m) => isDeeplyImmutable(m, allowTypeParams, seen));
      default:
        return false;
    }
  };

  // Pass 2c: Enforce deep immutability on `readonly struct` declarations (VERIFICATION_SPEC §4.2)
  for (const s of structs.values()) {
    if (!s.isReadonly) continue;
    const tpMap = new Map<string, Ty>();
    for (const tp of s.typeParams) {
      tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
    }
    for (const f of s.fields) {
      const ft = resolveType(f.type, tpMap, new Set(), new Set([s.name]));
      if (!isDeeplyImmutable(ft, true)) {
        report(
          "E_MUTABLE_IN_READONLY_STRUCT",
          `Field '${f.name}: ${formatTy(ft)}' in readonly struct '${s.name}' must be deeply immutable (VERIFICATION_SPEC §4.2)`,
          f.span
        );
      }
    }
  }

  for (const d of program.decls) {
    if (d.kind !== "impl") continue;
    const targetName = getTargetTypeName(d.targetType);
    const tpMap = new Map<string, Ty>();
    for (const tp of d.typeParams) {
      tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
    }

    if (!d.traitRef) {
      // Inherent impl
      if (SEALED_BUILTIN_TYPES.has(targetName)) {
        report("E_SEALED_IMPL", `Cannot add inherent impl on built-in type '${targetName}' (§3.1)`, d.span);
        continue;
      }
      if (!inherentMethods.has(targetName)) inherentMethods.set(targetName, new Map());
      const map = inherentMethods.get(targetName)!;
      for (const m of d.methods) {
        if (map.has(m.name)) report("E_DUP_METHOD", `Duplicate method '${m.name}' on '${targetName}'`, m.span);
        map.set(m.name, m);
      }
      continue;
    }

    const traitName = d.traitRef.name;
    const isLocalTrait = traits.has(traitName);
    const isBuiltinTrait = BUILTIN_TRAITS.has(traitName);
    const isLocalType = structs.has(targetName) || enums.has(targetName);

    if (!isLocalTrait && !isBuiltinTrait) {
      report("E_UNKNOWN_TRAIT", `Unknown trait '${traitName}'`, d.traitRef.span);
      continue;
    }

    // Sealed builtin rule & orphan rule (§3.1)
    if (isBuiltinTrait && SEALED_BUILTIN_TYPES.has(targetName)) {
      report(
        "E_SEALED_IMPL",
        `Built-in trait '${traitName}' implementation on built-in type '${targetName}' is sealed and cannot be overridden (§3.1)`,
        d.span
      );
      continue;
    }
    if (!isLocalTrait && !isLocalType) {
      report(
        "E_ORPHAN_IMPL",
        `Orphan impl violation: neither trait '${traitName}' nor type '${targetName}' is defined in this module (§3.1)`,
        d.span
      );
      continue;
    }

    const traitArgs = d.traitRef.typeArgs.map((a) => resolveType(a, tpMap));
    const implKey = `${traitName}[${traitArgs.map((a) => formatTy(a)).join(",")}]::${targetName}`;
    if (seenImplKeys.has(implKey)) {
      report("E_DUPLICATE_IMPL", `Duplicate implementation of '${traitName}' for '${targetName}' (§3.1)`, d.span);
      continue;
    }
    seenImplKeys.add(implKey);

    // Check required methods for local traits
    if (isLocalTrait) {
      const tDecl = traits.get(traitName)!;
      const provided = new Set(d.methods.map((m) => m.name));
      for (const req of tDecl.methods) {
        if (!provided.has(req.name)) {
          report("E_MISSING_METHOD", `Impl of '${traitName}' for '${targetName}' is missing method '${req.name}'`, d.span);
        }
      }
      const providedAssoc = new Set(d.assocBindings.map((a) => a.name));
      for (const a of tDecl.assocTypes) {
        if (!providedAssoc.has(a)) {
          report("E_MISSING_ASSOC", `Impl of '${traitName}' for '${targetName}' is missing associated type '${a}'`, d.span);
        }
      }
    }

    // Check Iterable[T] impl shape (§3.4)
    if (traitName === "Iterable") {
      if (d.traitRef.typeArgs.length !== 1) {
        report("E_TRAIT_ARITY", `Trait 'Iterable[T]' expects 1 type argument, got ${d.traitRef.typeArgs.length}`, d.traitRef.span);
      }
      const iterMethod = d.methods.find((m) => m.name === "iter");
      if (!iterMethod) {
        report("E_MISSING_METHOD", `Impl of 'Iterable' for '${targetName}' is missing required method 'fn iter(self) -> () -> Option[T]' (§3.4)`, d.span);
      } else {
        if (iterMethod.params.length !== 0) {
          report("E_ARITY", `Method 'Iterable::iter' takes only 'self' (0 extra parameters), got ${iterMethod.params.length}`, iterMethod.span);
        }
        if (iterMethod.retType && traitArgs[0]) {
          const declaredRet = resolveType(iterMethod.retType, tpMap);
          solver.constrain(
            declaredRet,
            { kind: "fn", params: [], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: makeOptionTy(traitArgs[0]) },
            iterMethod.retType.span
          );
        }
      }
    }

    // Check Ord requires Eq (§3.3)
    if (traitName === "Ord") {
      const hasEq = traitImpls.some((ti) => ti.traitName === "Eq" && ti.targetName === targetName) ||
        program.decls.some(
          (other) => other.kind === "impl" && other.traitRef?.name === "Eq" && getTargetTypeName(other.targetType) === targetName
        );
      if (!hasEq) {
        report("E_MISSING_SUPERTRAIT", `Implementing 'Ord' for '${targetName}' requires implementing 'Eq' (§3.3)`, d.span);
      }
    }

    traitImpls.push({ traitName, traitArgs, targetName, impl: d });
  }

  // Pass 4: Build function signatures (supporting global mutual recursion)
  const functions = new Map<string, CheckedFnInfo>();
  const fnCallEdges = new Map<string, Set<string>>();

  for (const [name, fn] of fnDecls.entries()) {
    const tpMap = new Map<string, Ty>();
    for (const tp of fn.typeParams) {
      tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
    }
    const params = fn.params.map((p) => ({
      name: p.name,
      type: p.type ? resolveType(p.type, tpMap) : solver.freshVar(),
    }));
    const retType = fn.retType ? resolveType(fn.retType, tpMap) : solver.freshVar();
    functions.set(name, {
      name,
      isPub: fn.isPub,
      typeParams: fn.typeParams.map((tp) => tp.name),
      params,
      retType,
      inferredEffects: new Set(),
      isAsync: false,
      isEffectPolymorphic: false,
      effectCap: fn.effectCap,
      decl: fn,
    });
    fnCallEdges.set(name, new Set());
  }

  // Helper: Check if expression is a syntactic value (Value Restriction §2.5)
  const isSyntacticValue = (e: Expr): boolean => {
    switch (e.kind) {
      case "num_lit":
      case "bigint_lit":
      case "str_lit":
      case "bool_lit":
      case "null_lit":
      case "lambda":
      case "ident":
        return true;
      case "tuple_lit":
        return e.elems.every(isSyntacticValue);
      default:
        return false;
    }
  };

  // Helper: Check if type is a built-in type supporting an operator trait
  const builtinSupportsTrait = (ty: Ty, traitName: string): boolean => {
    if (ty.kind === "prim") {
      switch (ty.name) {
        case "number":
          return [
            "Add",
            "Sub",
            "Mul",
            "Div",
            "Rem",
            "Pow",
            "Neg",
            "BitNot",
            "BitAnd",
            "BitOr",
            "BitXor",
            "Shl",
            "Shr",
            "Ushr",
            "Eq",
            "Ord",
            "FromJs",
            "ToJs",
          ].includes(traitName);
        case "bigint":
          return [
            "Add",
            "Sub",
            "Mul",
            "Div",
            "Rem",
            "Pow",
            "Neg",
            "BitNot",
            "BitAnd",
            "BitOr",
            "BitXor",
            "Shl",
            "Shr",
            "Eq",
            "Ord",
            "FromJs",
            "ToJs",
          ].includes(traitName);
        case "string":
          return ["Add", "Eq", "Ord", "Iterable", "FromJs", "ToJs"].includes(traitName);
        case "boolean":
          return ["Not", "Eq", "Ord", "FromJs", "ToJs"].includes(traitName);
        case "symbol":
        case "Null":
          return ["Eq", "FromJs", "ToJs"].includes(traitName);
      }
    }
    if (ty.kind === "array" || ty.kind === "readonly_array") {
      return traitName === "Eq" || traitName === "Iterable" || traitName === "FromJs" || traitName === "ToJs";
    }
    if (ty.kind === "tuple" || ty.kind === "record" || ty.kind === "enum") {
      if (ty.kind === "enum" && traitName === "Iterable") {
        return traitImpls.some((ti) => ti.traitName === "Iterable" && ti.targetName === ty.name);
      }
      return traitName === "Eq" || traitName === "FromJs" || traitName === "ToJs";
    }
    if (ty.kind === "struct") {
      if (traitName === "FromJs" || traitName === "ToJs") return true;
      if (ty.name === "Range" && (traitName === "Eq" || traitName === "Iterable")) return true;
      if ((ty.name === "Set" || ty.name === "Map") && traitName === "Iterable") return true;
      return traitImpls.some((ti) => ti.traitName === traitName && ti.targetName === ty.name);
    }
    if (ty.kind === "param") {
      return ty.bounds.includes(traitName) || (traitName === "Eq" && ty.bounds.includes("Ord"));
    }
    return false;
  };

  const findTraitImpl = (ty: Ty, traitName: string): { typeName: string; impl: ImplDecl } | undefined => {
    if (ty.kind === "struct" || ty.kind === "enum") {
      const found = traitImpls.find((ti) => ti.traitName === traitName && ti.targetName === ty.name);
      if (found) return { typeName: ty.name, impl: found.impl };
    }
    return undefined;
  };

  /** Returns the element type `T` if `ty` implements `Iterable[T]`, or `undefined` if not iterable. */
  const tryIterableElem = (ty: Ty): Ty | undefined => {
    const res = solver.resolvePositive(ty);
    if (res.kind === "array" || res.kind === "readonly_array") return res.elem;
    if (res.kind === "prim" && res.name === "string") return TY_STRING;
    if (res.kind === "struct" && res.name === "Range") return TY_NUMBER;
    if (res.kind === "struct" && res.name === "Set") return res.typeArgs[0] ?? TY_TOP;
    if (res.kind === "struct" && res.name === "Map") {
      return makeTupleTy([res.typeArgs[0] ?? TY_TOP, res.typeArgs[1] ?? TY_TOP]);
    }
    if (res.kind === "struct" || res.kind === "enum") {
      const ti = traitImpls.find((t) => t.traitName === "Iterable" && t.targetName === res.name);
      if (ti && ti.traitArgs[0]) {
        const subMap = new Map<string, Ty>();
        ti.impl.typeParams.forEach((tp, idx) => {
          if (res.typeArgs[idx]) subMap.set(tp.name, res.typeArgs[idx]);
        });
        return substituteParams(ti.traitArgs[0], subMap);
      }
    }
    if (res.kind === "param" && res.bounds.includes("Iterable")) {
      return solver.freshVar();
    }
    return undefined;
  };

  const requireIterableElem = (ty: Ty, span: Span): Ty => {
    const res = solver.resolvePositive(ty);
    if (res.kind === "var") {
      return solver.freshVar();
    }
    const elem = tryIterableElem(res);
    if (elem) return elem;
    report("E_NOT_ITERABLE", `Type '${formatTy(res)}' does not implement built-in trait 'Iterable' (§3.4)`, span);
    return TY_TOP;
  };

  // Context for checking a function / method / test body
  interface CheckCtx {
    currentFn?: string;
    currentImplStruct?: string;
    expectedRet: Ty;
    typeParamMap: Map<string, Ty>;
    effects: Set<string>;
    paramFnNames: Set<string>;
    isEffectPolymorphic: boolean;
    inLoop: boolean;
    mockedEffects: Set<string>;
    inTest: boolean;
    inSpec?: boolean;
    allowOld?: boolean;
    inOld?: boolean;
    usesAssume?: boolean;
  }

  const isTypeUnion = (t: Ty): boolean => {
    const r = solver.resolvePositive(t);
    return r.kind === "union" && r.members.length > 1;
  };

  // Flow-sensitive narrowing extractor for `if cond` and `and` RHS
  const extractNarrowing = (
    cond: Expr,
    scope: Scope,
    ctx: CheckCtx
  ): { thenNarrow: Map<string, Ty>; elseNarrow: Map<string, Ty> } => {
    const thenNarrow = new Map<string, Ty>();
    const elseNarrow = new Map<string, Ty>();

    if (cond.kind === "binary" && cond.op === "and") {
      const left = extractNarrowing(cond.left, scope, ctx);
      const right = extractNarrowing(cond.right, applyNarrow(scope, left.thenNarrow), ctx);
      for (const [k, v] of left.thenNarrow.entries()) thenNarrow.set(k, v);
      for (const [k, v] of right.thenNarrow.entries()) thenNarrow.set(k, v);
      return { thenNarrow, elseNarrow };
    } else if (cond.kind === "is_expr" && cond.expr.kind === "ident") {
      const targetTy = resolveType(cond.type, ctx.typeParamMap);
      thenNarrow.set(cond.expr.name, targetTy);
      const cur = scope.get(cond.expr.name);
      if (cur) {
        const res = solver.resolvePositive(cur.type);
        if (res.kind === "union") {
          const rem = res.members.filter((m) => formatTy(m) !== formatTy(targetTy));
          if (rem.length > 0) elseNarrow.set(cond.expr.name, makeUnionTy(rem));
        }
      }
    } else if (cond.kind === "binary" && (cond.op === "!=" || cond.op === "==")) {
      let identName: string | undefined;
      if (cond.left.kind === "ident" && cond.right.kind === "null_lit") identName = cond.left.name;
      else if (cond.right.kind === "ident" && cond.left.kind === "null_lit") identName = cond.right.name;
      if (identName) {
        const cur = scope.get(identName);
        if (cur) {
          const res = solver.resolvePositive(cur.type);
          if (res.kind === "union") {
            const nonNull = makeUnionTy(res.members.filter((m) => !(m.kind === "prim" && m.name === "Null")));
            if (cond.op === "!=") {
              thenNarrow.set(identName, nonNull);
              elseNarrow.set(identName, TY_NULL);
            } else {
              thenNarrow.set(identName, TY_NULL);
              elseNarrow.set(identName, nonNull);
            }
          }
        }
      }
    }
    return { thenNarrow, elseNarrow };
  };

  const applyNarrow = (scope: Scope, narrow: Map<string, Ty>): Scope => {
    if (narrow.size === 0) return scope;
    const child = scope.child();
    for (const [k, ty] of narrow.entries()) {
      const prev = scope.get(k);
      child.set(k, { type: ty, weak: prev?.weak ?? false });
    }
    return child;
  };

  const checkBlock = (block: BlockExpr, scope: Scope, ctx: CheckCtx): Ty => {
    const inner = scope.child();
    let diverged = false;
    for (const st of block.stmts) {
      if (st.kind === "let_stmt") {
        let initTy = checkExpr(st.init, inner, ctx);
        const weak = !isSyntacticValue(st.init);
        if (weak) {
          // Enforce Value Restriction (§2.5): mutable allocations cannot generalize
          solver.markWeak(initTy);
        }
        if (st.type) {
          const annTy = resolveType(st.type, ctx.typeParamMap);
          solver.constrain(initTy, annTy, st.span);
          initTy = annTy;
        }
        inner.set(st.name, { type: initTy, weak });
      } else if (st.kind === "assign_stmt") {
        const valTy = checkExpr(st.value, inner, ctx);
        if (st.target.kind === "lv_ident") {
          const b = inner.get(st.target.name);
          if (!b) {
            report("E_UNDEF", `Undefined variable '${st.target.name}'`, st.target.span);
          } else {
            solver.constrain(valTy, b.type, st.span);
          }
        } else if (st.target.kind === "lv_field") {
          const objTy = checkExpr(st.target.object, inner, ctx);
          const resolvedObj = solver.resolvePositive(objTy);
          // Closed shape, readonly struct, invariant encapsulation & field write polarity check (§2.4, §2.5, VERIFICATION_SPEC §4.2, §4.4)
          if (resolvedObj.kind === "tuple") {
            report("E_IMMUTABLE", `Tuple elements are immutable (§2.2)`, st.target.span);
          } else if (resolvedObj.kind === "prim") {
            report("E_IMMUTABLE", `Primitive '${resolvedObj.name}' is immutable (§2.2)`, st.target.span);
          } else if (resolvedObj.kind === "struct") {
            if (resolvedObj.isReadonly) {
              report(
                "E_READONLY_FIELD_WRITE",
                `Cannot mutate field '${st.target.field}' of readonly struct '${resolvedObj.name}' (VERIFICATION_SPEC §4.2)`,
                st.target.span
              );
            } else if (
              resolvedObj.invariantFields?.has(st.target.field) &&
              ctx.currentImplStruct !== resolvedObj.name
            ) {
              report(
                "E_INVARIANT_FIELD_WRITE",
                `Field '${st.target.field}' of struct '${resolvedObj.name}' is protected by an invariant and cannot be mutated outside 'impl ${resolvedObj.name}' (VERIFICATION_SPEC §4.4)`,
                st.target.span
              );
            } else {
              const sFields = resolvedObj.fields.size > 0 ? resolvedObj.fields : getStructFields(resolvedObj.name, resolvedObj.typeArgs);
              const fTy = sFields.get(st.target.field);
              if (!fTy) {
                report("E_TYPE", `Struct '${resolvedObj.name}' has no field '${st.target.field}'`, st.target.span);
              } else {
                solver.constrain(valTy, fTy, st.span);
              }
            }
          } else {
            const writeConstraint = makeRecordTy(new Map([[st.target.field, { write: valTy }]]), true);
            solver.constrain(objTy, writeConstraint, st.span);
          }
        } else if (st.target.kind === "lv_index") {
          const objTy = checkExpr(st.target.object, inner, ctx);
          const idxTy = checkExpr(st.target.index, inner, ctx);
          const resolvedObj = solver.resolvePositive(objTy);
          if (resolvedObj.kind === "readonly_array") {
            report("E_READONLY_INDEX_WRITE", `Cannot mutate element of ReadonlyArray (VERIFICATION_SPEC §4.3)`, st.target.span);
          } else if (resolvedObj.kind === "array") {
            solver.constrain(idxTy, TY_NUMBER, st.target.index.span);
            solver.constrain(valTy, resolvedObj.elem, st.span);
          } else if (resolvedObj.kind === "struct" && resolvedObj.name === "Map") {
            if (resolvedObj.typeArgs[0]) solver.constrain(idxTy, resolvedObj.typeArgs[0], st.target.index.span);
            if (resolvedObj.typeArgs[1]) solver.constrain(valTy, resolvedObj.typeArgs[1], st.span);
          } else {
            const elemVar = solver.freshVar(0, true);
            solver.constrain(objTy, makeArrayTy(elemVar), st.target.span);
            solver.constrain(idxTy, TY_NUMBER, st.target.index.span);
            solver.constrain(valTy, elemVar, st.span);
          }
        }
      } else {
        const et = checkExpr(st.expr, inner, ctx);
        if (et.kind === "bot") diverged = true;
      }
    }

    if (block.tail) {
      const tailTy = checkExpr(block.tail, inner, ctx);
      exprInfo.set(block, { type: diverged ? TY_BOT : tailTy, effects: new Set(ctx.effects) });
      return diverged ? TY_BOT : tailTy;
    }
    const resTy = diverged ? TY_BOT : TY_NULL;
    exprInfo.set(block, { type: resTy, effects: new Set(ctx.effects) });
    return resTy;
  };

  const checkPattern = (pat: Pattern, scrutTy: Ty, armScope: Scope, ctx: CheckCtx): void => {
    switch (pat.kind) {
      case "pat_wild":
        return;
      case "pat_ident": {
        if (pat.type) {
          const t = resolveType(pat.type, ctx.typeParamMap);
          armScope.set(pat.name, { type: t, weak: false });
        } else {
          armScope.set(pat.name, { type: scrutTy, weak: false });
        }
        return;
      }
      case "pat_lit": {
        const litTy =
          pat.litKind === "number"
            ? TY_NUMBER
            : pat.litKind === "bigint"
              ? TY_BIGINT
              : pat.litKind === "string"
                ? TY_STRING
                : pat.litKind === "boolean"
                  ? TY_BOOLEAN
                  : TY_NULL;
        const resolved = solver.resolvePositive(scrutTy);
        if (resolved.kind !== "top" && resolved.kind !== "var") {
          const ok =
            resolved.kind === "union"
              ? resolved.members.some((m) => m.kind === "prim" && m.name === (litTy as Extract<Ty, { kind: "prim" }>).name)
              : resolved.kind === "prim" && resolved.name === (litTy as Extract<Ty, { kind: "prim" }>).name;
          if (!ok) {
            report("E_PATTERN_TYPE", `Literal pattern of type '${formatTy(litTy)}' cannot match '${solver.pretty(scrutTy)}'`, pat.span);
          }
        }
        return;
      }
      case "pat_tuple": {
        const resolved = solver.resolvePositive(scrutTy);
        if (resolved.kind === "tuple") {
          if (resolved.elems.length !== pat.elems.length) {
            report("E_PATTERN_ARITY", `Tuple pattern length ${pat.elems.length} does not match ${resolved.elems.length}`, pat.span);
            return;
          }
          pat.elems.forEach((p, i) => checkPattern(p, resolved.elems[i], armScope, ctx));
        } else {
          pat.elems.forEach((p) => checkPattern(p, solver.freshVar(), armScope, ctx));
        }
        return;
      }
      case "pat_record": {
        const resolved = solver.resolvePositive(scrutTy);
        for (const f of pat.fields) {
          let fTy: Ty = solver.freshVar();
          if (resolved.kind === "struct") {
            const fields = resolved.fields.size > 0 ? resolved.fields : getStructFields(resolved.name, resolved.typeArgs);
            fTy = fields.get(f.name) ?? TY_TOP;
          } else if (resolved.kind === "record") {
            fTy = resolved.fields.get(f.name)?.read ?? TY_TOP;
          }
          checkPattern(f.pattern, fTy, armScope, ctx);
        }
        return;
      }
      case "pat_variant": {
        const resolved = solver.resolvePositive(scrutTy);
        let enumName = pat.enumName;
        let enumArgs: Ty[] = [];
        if (resolved.kind === "enum") {
          enumName = enumName ?? resolved.name;
          enumArgs = resolved.typeArgs;
        } else if (!enumName) {
          // Resolve built-in unqualified variants
          if (pat.variantName === "Some" || pat.variantName === "None") enumName = "Option";
          else if (pat.variantName === "Ok" || pat.variantName === "Err") enumName = "Result";
          else if (pat.variantName === "Less" || pat.variantName === "Equal" || pat.variantName === "Greater") enumName = "Ordering";
        }
        if (!enumName || !enums.has(enumName)) {
          report("E_UNKNOWN_VARIANT", `Unknown enum variant '${pat.variantName}'`, pat.span);
          return;
        }
        const eDecl = enums.get(enumName)!;
        const variant = eDecl.variants.find((v) => v.name === pat.variantName);
        if (!variant) {
          report("E_UNKNOWN_VARIANT", `Enum '${enumName}' has no variant '${pat.variantName}'`, pat.span);
          return;
        }
        const tpMap = new Map<string, Ty>();
        eDecl.typeParams.forEach((tp, i) => tpMap.set(tp.name, enumArgs[i] ?? solver.freshVar()));
        if (variant.payload.kind === "tuple" && pat.args) {
          if (pat.args.length !== variant.payload.types.length) {
            report("E_PATTERN_ARITY", `Variant '${enumName}::${variant.name}' expects ${variant.payload.types.length} arg(s)`, pat.span);
            return;
          }
          pat.args.forEach((p, i) => checkPattern(p, resolveType(variant.payload.kind === "tuple" ? variant.payload.types[i] : { kind: "t_prim", name: "Object", span: pat.span }, tpMap), armScope, ctx));
        } else if (variant.payload.kind === "struct" && pat.fields) {
          const fMap = new Map(variant.payload.fields.map((f) => [f.name, resolveType(f.type, tpMap)]));
          for (const pf of pat.fields) {
            const ft = fMap.get(pf.name);
            if (!ft) report("E_UNKNOWN_FIELD", `Variant '${enumName}::${variant.name}' has no field '${pf.name}'`, pat.span);
            else checkPattern(pf.pattern, ft, armScope, ctx);
          }
        }
        return;
      }
      case "pat_or":
        for (const p of pat.patterns) checkPattern(p, scrutTy, armScope, ctx);
        return;
    }
  };

  // Exhaustiveness & Unreachable Arm Checker (§4.4)
  const checkMatchExhaustiveness = (scrutTy: Ty, arms: MatchArm[], span: Span, ctx: CheckCtx): void => {
    const resolved = solver.resolvePositive(scrutTy);

    const flattenPatterns = (p: Pattern): Pattern[] => (p.kind === "pat_or" ? p.patterns.flatMap(flattenPatterns) : [p]);
    const isWildcard = (p: Pattern): boolean =>
      p.kind === "pat_wild" || (p.kind === "pat_ident" && !p.type) || p.kind === "pat_record" || p.kind === "pat_tuple";

    // Case 1: Nominal Enum
    if (resolved.kind === "enum" && enums.has(resolved.name)) {
      const eDecl = enums.get(resolved.name)!;
      const missing = new Set(eDecl.variants.map((v) => v.name));
      for (const arm of arms) {
        if (missing.size === 0) {
          report("E_UNREACHABLE_ARM", `Unreachable match arm in '${resolved.name}' match (§4.4)`, arm.span);
          continue;
        }
        // Guarded arms DO NOT satisfy exhaustiveness (§4.4)
        if (arm.guard) continue;
        for (const p of flattenPatterns(arm.pattern)) {
          if (isWildcard(p)) {
            missing.clear();
          } else if (p.kind === "pat_variant") {
            missing.delete(p.variantName);
          }
        }
      }
      if (missing.size > 0) {
        report(
          "E_NON_EXHAUSTIVE",
          `Non-exhaustive match on '${resolved.name}': missing variant(s) ${Array.from(missing).join(", ")} (§4.4)`,
          span
        );
      }
      return;
    }

    // Case 2: Boolean
    if (resolved.kind === "prim" && resolved.name === "boolean") {
      const missing = new Set(["true", "false"]);
      for (const arm of arms) {
        if (missing.size === 0) {
          report("E_UNREACHABLE_ARM", "Unreachable match arm in boolean match (§4.4)", arm.span);
          continue;
        }
        if (arm.guard) continue;
        for (const p of flattenPatterns(arm.pattern)) {
          if (isWildcard(p) || (p.kind === "pat_ident" && p.type?.kind === "t_prim" && p.type.name === "boolean")) {
            missing.clear();
          } else if (p.kind === "pat_lit" && p.litKind === "boolean") {
            missing.delete(String(p.value));
          }
        }
      }
      if (missing.size > 0) {
        report("E_NON_EXHAUSTIVE", `Non-exhaustive boolean match: missing ${Array.from(missing).join(", ")} (§4.4)`, span);
      }
      return;
    }

    // Case 3: Structural Union `A | B | ...`
    if (resolved.kind === "union") {
      const missing = new Map<string, Ty>(resolved.members.map((m) => [formatTy(m), m]));
      for (const arm of arms) {
        if (missing.size === 0) {
          report("E_UNREACHABLE_ARM", "Unreachable match arm in union match (§4.4)", arm.span);
          continue;
        }
        if (arm.guard) continue;
        for (const p of flattenPatterns(arm.pattern)) {
          if (isWildcard(p)) {
            missing.clear();
          } else if (p.kind === "pat_lit" && p.litKind === "null") {
            missing.delete("Null");
          } else if (p.kind === "pat_ident" && p.type) {
            const pt = resolveType(p.type, ctx.typeParamMap);
            for (const [k, m] of [...missing.entries()]) {
              if (formatTy(m) === formatTy(pt) || pt.kind === "top") {
                missing.delete(k);
              }
            }
          }
        }
      }
      if (missing.size > 0) {
        report(
          "E_NON_EXHAUSTIVE",
          `Non-exhaustive match on union '${formatTy(resolved)}': missing case(s) ${Array.from(missing.keys()).join(", ")} (§4.4)`,
          span
        );
      }
      return;
    }

    // Case 4: Null singleton
    if (resolved.kind === "prim" && resolved.name === "Null") {
      let covered = false;
      for (const arm of arms) {
        if (covered) {
          report("E_UNREACHABLE_ARM", "Unreachable match arm (§4.4)", arm.span);
          continue;
        }
        if (arm.guard) continue;
        for (const p of flattenPatterns(arm.pattern)) {
          if (isWildcard(p) || (p.kind === "pat_lit" && p.litKind === "null")) covered = true;
        }
      }
      if (!covered) report("E_NON_EXHAUSTIVE", "Non-exhaustive match on 'Null' (§4.4)", span);
      return;
    }

    // Case 5: Infinite / general domain (number, string, bigint, struct, Object, etc.)
    let covered = false;
    for (const arm of arms) {
      if (covered) {
        report("E_UNREACHABLE_ARM", "Unreachable match arm (§4.4)", arm.span);
        continue;
      }
      if (arm.guard) continue;
      for (const p of flattenPatterns(arm.pattern)) {
        if (isWildcard(p)) covered = true;
        else if (p.kind === "pat_ident" && p.type) {
          const pt = resolveType(p.type, ctx.typeParamMap);
          if (formatTy(pt) === formatTy(resolved) || pt.kind === "top") covered = true;
        }
      }
    }
    if (!covered) {
      report("E_NON_EXHAUSTIVE", `Non-exhaustive match on '${solver.pretty(resolved)}': add wildcard '_' arm (§4.4)`, span);
    }
  };

  const checkExpr = (expr: Expr, scope: Scope, ctx: CheckCtx): Ty => {
    const recordInfo = (ty: Ty, extra?: Partial<CheckedExprInfo>): Ty => {
      exprInfo.set(expr, { type: ty, effects: new Set(ctx.effects), ...extra });
      return ty;
    };

    switch (expr.kind) {
      case "num_lit":
        return recordInfo(TY_NUMBER);
      case "bigint_lit":
        return recordInfo(TY_BIGINT);
      case "str_lit":
        return recordInfo(TY_STRING);
      case "bool_lit":
        return recordInfo(TY_BOOLEAN);
      case "null_lit":
        return recordInfo(TY_NULL);

      case "template_str": {
        for (const p of expr.parts) {
          if (p.kind === "expr") {
            const pt = checkExpr(p.expr, scope, ctx);
            solver.constrain(pt, TY_TOP, p.expr.span);
          }
        }
        return recordInfo(TY_STRING);
      }

      case "block":
        return checkBlock(expr, scope, ctx);

      case "ident": {
        // Effect namespace identifier (handled in method_call)
        if (effectDecls.has(expr.name)) {
          return recordInfo(TY_TOP);
        }
        // Built-in unit enum variants
        if (expr.name === "None") {
          return recordInfo(makeOptionTy(solver.freshVar()), {
            resolvedPath: { kind: "enum_unit", enumName: "Option", variantName: "None" },
          });
        }
        if (expr.name === "Some") {
          const t = solver.freshVar();
          return recordInfo({ kind: "fn", params: [t], effects: makeEffectSet(), ret: makeOptionTy(t) }, {
            resolvedPath: { kind: "enum_ctor", enumName: "Option", variantName: "Some" },
          });
        }
        if (expr.name === "Ok") {
          const t = solver.freshVar();
          const e = solver.freshVar();
          return recordInfo({ kind: "fn", params: [t], effects: makeEffectSet(), ret: makeResultTy(t, e) }, {
            resolvedPath: { kind: "enum_ctor", enumName: "Result", variantName: "Ok" },
          });
        }
        if (expr.name === "Err") {
          const t = solver.freshVar();
          const e = solver.freshVar();
          return recordInfo({ kind: "fn", params: [e], effects: makeEffectSet(), ret: makeResultTy(t, e) }, {
            resolvedPath: { kind: "enum_ctor", enumName: "Result", variantName: "Err" },
          });
        }
        const local = scope.get(expr.name);
        if (local) return recordInfo(local.type);

        const fnInfo = functions.get(expr.name);
        if (fnInfo) {
          // Instantiate generic function parameters with fresh type vars at use site
          const instMap = new Map<string, Ty>();
          for (const tp of fnInfo.typeParams) instMap.set(tp, solver.freshVar());
          const subst = (t: Ty): Ty => substituteParams(t, instMap);
          return recordInfo(
            {
              kind: "fn",
              params: fnInfo.params.map((p) => subst(p.type)),
              effects: makeEffectSet(fnInfo.inferredEffects, fnInfo.isEffectPolymorphic ? [solver.freshEffectVar()] : []),
              ret: subst(fnInfo.retType),
            },
            { resolvedPath: { kind: "fn", target: expr.name } }
          );
        }

        const ext = externs.get(expr.name);
        if (ext) {
          const eff = ext.isAsync ? "ffi_async" : "ffi";
          return recordInfo({
            kind: "fn",
            params: ext.params.map((p) => resolveType(p.type!, new Map())),
            effects: makeEffectSet([eff]),
            ret: makeResultTy(resolveType(ext.retType, new Map()), makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)),
          });
        }

        // Built-in core functions
        const builtinTy = lookupBuiltinFnType(expr.name, solver);
        if (builtinTy) return recordInfo(builtinTy);

        report("E_UNDEF", `Undefined identifier '${expr.name}'`, expr.span);
        return recordInfo(TY_TOP);
      }

      case "path_expr": {
        if (expr.segments.length === 2) {
          const [head, tail] = expr.segments;
          // Enum::Variant
          if (enums.has(head)) {
            const eDecl = enums.get(head)!;
            const v = eDecl.variants.find((x) => x.name === tail);
            if (!v) {
              report("E_UNKNOWN_VARIANT", `Enum '${head}' has no variant '${tail}'`, expr.span);
              return recordInfo(TY_TOP);
            }
            const tpMap = new Map<string, Ty>();
            const args = eDecl.typeParams.map((tp) => {
              const fv = solver.freshVar();
              tpMap.set(tp.name, fv);
              return fv;
            });
            const enumTy: Ty = { kind: "enum", name: head, typeArgs: args };
            if (v.payload.kind === "unit") {
              return recordInfo(enumTy, { resolvedPath: { kind: "enum_unit", enumName: head, variantName: tail } });
            }
            if (v.payload.kind === "tuple") {
              const pTypes = v.payload.types.map((t) => resolveType(t, tpMap));
              return recordInfo(
                { kind: "fn", params: pTypes, effects: makeEffectSet(), ret: enumTy },
                { resolvedPath: { kind: "enum_ctor", enumName: head, variantName: tail } }
              );
            }
          }
          // Trait::method explicit disambiguation (§4.3)
          if (traits.has(head) || BUILTIN_TRAITS.has(head)) {
            return recordInfo(
              { kind: "fn", params: [TY_TOP], effects: makeEffectSet(), ret: solver.freshVar() },
              { resolvedPath: { kind: "trait_method", target: `${head}::${tail}` } }
            );
          }
          // Effect::method
          if (effectDecls.has(head)) {
            const effInfo = effectDecls.get(head)!;
            return recordInfo({ kind: "fn", params: [], effects: makeEffectSet([head]), ret: TY_TOP });
          }
        }
        report("E_UNKNOWN_PATH", `Cannot resolve path '${expr.segments.join("::")}'`, expr.span);
        return recordInfo(TY_TOP);
      }

      case "array_lit": {
        // Array literal is a mutable allocation -> elem var is weak (Value Restriction §2.5)
        const elemTy = solver.freshVar(0, true);
        for (const el of expr.elems) {
          const et = checkExpr(el, scope, ctx);
          solver.constrain(et, elemTy, el.span);
        }
        return recordInfo(makeArrayTy(elemTy));
      }

      case "tuple_lit": {
        const elems = expr.elems.map((e) => checkExpr(e, scope, ctx));
        return recordInfo(makeTupleTy(elems));
      }

      case "record_lit": {
        const fields = new Map<string, FieldPolarity>();
        for (const f of expr.fields) {
          const ft = checkExpr(f.value, scope, ctx);
          solver.markWeak(ft);
          fields.set(f.name, { read: ft, write: ft });
        }
        return recordInfo(makeRecordTy(fields, false));
      }

      case "struct_lit": {
        if (expr.variant) {
          // Struct-style Enum variant literal `PaymentStatus::Failed { reason: "x" }`
          const eDecl = enums.get(expr.name);
          if (!eDecl) {
            report("E_UNKNOWN_TYPE", `Unknown enum '${expr.name}'`, expr.span);
            return recordInfo(TY_TOP);
          }
          const v = eDecl.variants.find((x) => x.name === expr.variant);
          if (!v || v.payload.kind !== "struct") {
            report("E_UNKNOWN_VARIANT", `Enum '${expr.name}' has no struct variant '${expr.variant}'`, expr.span);
            return recordInfo(TY_TOP);
          }
          const tpMap = new Map<string, Ty>();
          const args = eDecl.typeParams.map((tp, idx) => {
            const t = expr.typeArgs?.[idx] ? resolveType(expr.typeArgs[idx], ctx.typeParamMap) : solver.freshVar();
            tpMap.set(tp.name, t);
            return t;
          });
          const expected = new Map(v.payload.fields.map((f) => [f.name, resolveType(f.type, tpMap)]));
          const provided = new Set<string>();
          for (const f of expr.fields) {
            provided.add(f.name);
            const ft = checkExpr(f.value, scope, ctx);
            const exp = expected.get(f.name);
            if (!exp) report("E_UNKNOWN_FIELD", `Unknown field '${f.name}' on '${expr.name}::${expr.variant}'`, f.span);
            else solver.constrain(ft, exp, f.span);
          }
          for (const k of expected.keys()) {
            if (!provided.has(k)) report("E_MISSING_FIELD", `Missing field '${k}' on '${expr.name}::${expr.variant}'`, expr.span);
          }
          return recordInfo({ kind: "enum", name: expr.name, typeArgs: args });
        }

        const sDecl = structs.get(expr.name);
        if (!sDecl) {
          report("E_UNKNOWN_TYPE", `Unknown struct '${expr.name}'`, expr.span);
          return recordInfo(TY_TOP);
        }
        const tpMap = new Map<string, Ty>();
        const args = sDecl.typeParams.map((tp, idx) => {
          const t = expr.typeArgs?.[idx]
            ? resolveType(expr.typeArgs[idx], ctx.typeParamMap)
            : solver.freshVar(0, !sDecl.isReadonly);
          tpMap.set(tp.name, t);
          return t;
        });
        const expected = new Map(sDecl.fields.map((f) => [f.name, resolveType(f.type, tpMap, new Set(), new Set([sDecl.name]))]));
        const structTy: Ty = {
          kind: "struct",
          name: sDecl.name,
          typeArgs: args,
          fields: expected,
          isReadonly: sDecl.isReadonly,
          invariantFields: structInvariantFields.get(sDecl.name),
        };
        if (expr.base) {
          const baseTy = checkExpr(expr.base, scope, ctx);
          solver.constrain(baseTy, structTy, expr.base.span);
        }
        const provided = new Set<string>();
        for (const f of expr.fields) {
          provided.add(f.name);
          const ft = checkExpr(f.value, scope, ctx);
          const exp = expected.get(f.name);
          if (!exp) report("E_UNKNOWN_FIELD", `Struct '${expr.name}' has no field '${f.name}'`, f.span);
          else solver.constrain(ft, exp, f.span);
        }
        if (!expr.base) {
          for (const k of expected.keys()) {
            if (!provided.has(k)) report("E_MISSING_FIELD", `Missing required field '${k}' on struct '${expr.name}'`, expr.span);
          }
        }
        if (sDecl.isReadonly) {
          for (const a of args) {
            const ra = solver.resolvePositive(a);
            if (ra.kind !== "var" && ra.kind !== "param" && !isDeeplyImmutable(ra, false)) {
              report(
                "E_MUTABLE_IN_READONLY_STRUCT",
                `Type argument '${formatTy(ra)}' in readonly struct '${sDecl.name}' must be deeply immutable (VERIFICATION_SPEC §4.2)`,
                expr.span
              );
            }
          }
        }
        return recordInfo(structTy);
      }

      case "unary": {
        const opTy = checkExpr(expr.operand, scope, ctx);
        const res = solver.resolvePositive(opTy);
        if (expr.op === "!") {
          if (res.kind === "prim" && res.name === "boolean") return recordInfo(TY_BOOLEAN);
          const impl = findTraitImpl(res, "Not");
          if (impl) return recordInfo(res, { operatorImpl: { typeName: impl.typeName, traitName: "Not", methodName: "not" } });
          solver.constrain(opTy, TY_BOOLEAN, expr.span);
          return recordInfo(TY_BOOLEAN);
        }
        if (expr.op === "-") {
          if (res.kind === "prim" && (res.name === "number" || res.name === "bigint")) return recordInfo(res);
          const impl = findTraitImpl(res, "Neg");
          if (impl) return recordInfo(res, { operatorImpl: { typeName: impl.typeName, traitName: "Neg", methodName: "neg" } });
          solver.constrain(opTy, TY_NUMBER, expr.span);
          return recordInfo(TY_NUMBER);
        }
        // ~
        if (res.kind === "prim" && (res.name === "number" || res.name === "bigint")) return recordInfo(res);
        const impl = findTraitImpl(res, "BitNot");
        if (impl) return recordInfo(res, { operatorImpl: { typeName: impl.typeName, traitName: "BitNot", methodName: "bit_not" } });
        solver.constrain(opTy, TY_NUMBER, expr.span);
        return recordInfo(TY_NUMBER);
      }

      case "binary": {
        // Short-circuit boolean control flow with flow-sensitive narrowing (§3.3)
        if (expr.op === "and" || expr.op === "or") {
          const lt = checkExpr(expr.left, scope, ctx);
          solver.constrain(lt, TY_BOOLEAN, expr.left.span);
          const { thenNarrow, elseNarrow } = extractNarrowing(expr.left, scope, ctx);
          const rhsScope = applyNarrow(scope, expr.op === "and" ? thenNarrow : elseNarrow);
          const rt = checkExpr(expr.right, rhsScope, ctx);
          solver.constrain(rt, TY_BOOLEAN, expr.right.span);
          return recordInfo(TY_BOOLEAN);
        }

        const lt = checkExpr(expr.left, scope, ctx);
        const rt = checkExpr(expr.right, scope, ctx);
        const lr = solver.resolvePositive(lt);
        const rr = solver.resolvePositive(rt);
        const traitName = BINARY_OP_TRAIT[expr.op]!;

        // Allow `x == null` / `x != null` on any union containing Null for narrowing
        if ((expr.op === "==" || expr.op === "!=") && (expr.right.kind === "null_lit" || expr.left.kind === "null_lit")) {
          return recordInfo(TY_BOOLEAN);
        }

        // Binary trait rule (§3.1): reject un-narrowed union operands
        if (isTypeUnion(lr) || isTypeUnion(rr)) {
          report(
            "E_UNION_BINARY_OP",
            `Binary operator '${expr.op}' (${traitName}) cannot be applied to un-narrowed union type ('${formatTy(lr)}' and '${formatTy(rr)}'); narrow with 'match' first (§3.1)`,
            expr.span
          );
          return recordInfo(expr.op === "==" || expr.op === "!=" || expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=" ? TY_BOOLEAN : TY_TOP);
        }

        // Require matching concrete types (both directions for invariance of binary Self)
        if (lr.kind === "var" && rr.kind !== "var") {
          solver.constrain(lt, rt, expr.span);
        } else if (rr.kind === "var" && lr.kind !== "var") {
          solver.constrain(rt, lt, expr.span);
        } else {
          solver.constrain(lt, rt, expr.span);
          solver.constrain(rt, lt, expr.span);
        }

        const finalTy = solver.resolvePositive(lt);
        if (finalTy.kind !== "var" && !builtinSupportsTrait(finalTy, traitName)) {
          report("E_MISSING_TRAIT", `Type '${formatTy(finalTy)}' does not implement '${traitName}' for operator '${expr.op}'`, expr.span);
        }

        const userImpl = findTraitImpl(finalTy, traitName);
        const opMethodName =
          traitName === "Add"
            ? "add"
            : traitName === "Sub"
              ? "sub"
              : traitName === "Mul"
                ? "mul"
                : traitName === "Div"
                  ? "div"
                  : traitName === "Rem"
                    ? "rem"
                    : traitName === "Pow"
                      ? "pow"
                      : traitName === "Eq"
                        ? "eq"
                        : traitName === "Ord"
                          ? "cmp"
                          : traitName.toLowerCase();

        const isBoolRes = expr.op === "==" || expr.op === "!=" || expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=";
        return recordInfo(
          isBoolRes ? TY_BOOLEAN : finalTy,
          userImpl ? { operatorImpl: { typeName: userImpl.typeName, traitName, methodName: opMethodName } } : undefined
        );
      }

      case "pipe": {
        const lt = checkExpr(expr.left, scope, ctx);
        if (expr.right.kind === "call") {
          const syntheticCall: Expr = {
            kind: "call",
            callee: expr.right.callee,
            typeArgs: expr.right.typeArgs,
            args: [expr.left, ...expr.right.args],
            span: expr.span,
          };
          const calleeName = expr.right.callee.kind === "ident" ? expr.right.callee.name : undefined;
          const elemHint = tryIterableElem(lt);
          let rightArgTys: Ty[];
          if (
            (calleeName === "map" || calleeName === "filter") &&
            expr.right.args.length === 1 &&
            expr.right.args[0].kind === "lambda" &&
            elemHint
          ) {
            rightArgTys = [checkLambdaExpr(expr.right.args[0], scope, ctx, [elemHint])];
          } else if (
            calleeName === "reduce" &&
            expr.right.args.length === 2 &&
            expr.right.args[1].kind === "lambda"
          ) {
            const initTy = checkExpr(expr.right.args[0], scope, ctx);
            rightArgTys = [
              initTy,
              checkLambdaExpr(expr.right.args[1], scope, ctx, [solver.resolvePositive(initTy), elemHint]),
            ];
          } else {
            rightArgTys = expr.right.args.map((a) => checkExpr(a, scope, ctx));
          }
          const res = checkCallExpr(syntheticCall, [lt, ...rightArgTys], scope, ctx);
          return recordInfo(res);
        }
        const fnTy = checkExpr(expr.right, scope, ctx);
        const retVar = solver.freshVar();
        solver.constrain(fnTy, { kind: "fn", params: [lt], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: retVar }, expr.span);
        return recordInfo(retVar);
      }

      case "is_expr": {
        checkExpr(expr.expr, scope, ctx);
        resolveType(expr.type, ctx.typeParamMap);
        return recordInfo(TY_BOOLEAN);
      }

      case "try_prop": {
        const innerTy = checkExpr(expr.expr, scope, ctx);
        const res = solver.resolvePositive(innerTy);
        if (res.kind === "enum" && res.name === "Option") {
          const okTy = res.typeArgs[0] ?? solver.freshVar();
          solver.constrain(makeOptionTy(TY_BOT), ctx.expectedRet, expr.span);
          return recordInfo(okTy);
        }
        if (res.kind === "enum" && res.name === "Result") {
          const okTy = res.typeArgs[0] ?? solver.freshVar();
          const errTy = res.typeArgs[1] ?? solver.freshVar();
          solver.constrain(makeResultTy(TY_BOT, errTy), ctx.expectedRet, expr.span);
          return recordInfo(okTy);
        }
        const okVar = solver.freshVar();
        const errVar = solver.freshVar();
        solver.constrain(innerTy, makeResultTy(okVar, errVar), expr.span);
        solver.constrain(makeResultTy(TY_BOT, errVar), ctx.expectedRet, expr.span);
        return recordInfo(okVar);
      }

      case "field": {
        const objTy = checkExpr(expr.object, scope, ctx);
        const res = solver.resolvePositive(objTy);
        // Tuple numeric field `t.0`
        if (/^[0-9]+$/.test(expr.field)) {
          const idx = Number(expr.field);
          if (res.kind === "tuple") {
            if (idx >= res.elems.length) {
              report("E_TUPLE_INDEX", `Tuple index ${idx} out of bounds`, expr.span);
              return recordInfo(TY_TOP);
            }
            return recordInfo(res.elems[idx]);
          }
          report("E_FIELD", `Cannot access tuple index '.${expr.field}' on '${formatTy(res)}'`, expr.span);
          return recordInfo(TY_TOP);
        }
        if (res.kind === "struct") {
          const fields = res.fields.size > 0 ? res.fields : getStructFields(res.name, res.typeArgs);
          const ft = fields.get(expr.field);
          if (!ft) {
            report("E_UNKNOWN_FIELD", `Struct '${res.name}' has no field '${expr.field}'`, expr.span);
            return recordInfo(TY_TOP);
          }
          return recordInfo(ft);
        }
        if (res.kind === "record") {
          const fp = res.fields.get(expr.field);
          if (fp?.read) return recordInfo(fp.read);
          if (!res.open) {
            report("E_UNKNOWN_FIELD", `Record '${formatTy(res)}' has no field '${expr.field}'`, expr.span);
            return recordInfo(TY_TOP);
          }
        }
        // Row polymorphism read constraint: covariant `read: α` (§2.5)!
        const fieldVar = solver.freshVar();
        solver.constrain(objTy, makeRecordTy(new Map([[expr.field, { read: fieldVar }]]), true), expr.span);
        return recordInfo(fieldVar);
      }

      case "index": {
        const objTy = checkExpr(expr.object, scope, ctx);
        const idxTy = checkExpr(expr.index, scope, ctx);
        const res = solver.resolvePositive(objTy);
        if (res.kind === "array" || res.kind === "readonly_array") {
          solver.constrain(idxTy, TY_NUMBER, expr.index.span);
          return recordInfo(makeOptionTy(res.elem));
        }
        if (res.kind === "prim" && res.name === "string") {
          solver.constrain(idxTy, TY_NUMBER, expr.index.span);
          return recordInfo(makeOptionTy(TY_STRING));
        }
        if (res.kind === "struct" && res.name === "Map") {
          if (res.typeArgs[0]) solver.constrain(idxTy, res.typeArgs[0], expr.index.span);
          return recordInfo(makeOptionTy(res.typeArgs[1] ?? TY_TOP));
        }
        const elemVar = solver.freshVar();
        solver.constrain(objTy, makeArrayTy(elemVar), expr.span);
        solver.constrain(idxTy, TY_NUMBER, expr.index.span);
        return recordInfo(makeOptionTy(elemVar));
      }

      case "method_call": {
        // Case 0: Effect call `fs.read_file(...)`, `clock.now_ms()`, `RemoteDb.query(...)`
        if (expr.object.kind === "ident" && effectDecls.has(expr.object.name) && !scope.get(expr.object.name)) {
          const effName = expr.object.name;
          const effInfo = effectDecls.get(effName)!;
          ctx.effects.add(effName);
          if (ctx.inTest && !ctx.mockedEffects.has(effName)) {
            report(
              "E_UNMOCKED_TEST_EFFECT",
              `Effect '${effName}' is used in test without a 'with_effects' mock (§5.3)`,
              expr.span
            );
          }
          const argTys = expr.args.map((a) => checkExpr(a, scope, ctx));
          const retTy = checkEffectMethodCall(effName, expr.method, argTys, effInfo.decl, resolveType, solver, expr.span, report);
          return recordInfo(retTy, {
            methodCall: {
              kind: "effect",
              targetName: expr.method,
              effectName: effName,
              isAsyncEffect: effInfo.isAsync,
            },
          });
        }

        const objTy = checkExpr(expr.object, scope, ctx);
        const res = solver.resolvePositive(objTy);
        const iterElemHint = tryIterableElem(res);
        const argTys = expr.args.map((a, idx) => {
          if (iterElemHint && a.kind === "lambda") {
            if ((expr.method === "map" || expr.method === "filter") && idx === 0) {
              return checkLambdaExpr(a, scope, ctx, [iterElemHint]);
            }
            if (expr.method === "reduce" && idx === 1 && expr.args.length === 2) {
              const initInfo = exprInfo.get(expr.args[0]);
              const accHint = initInfo ? solver.resolvePositive(initInfo.type) : undefined;
              return checkLambdaExpr(a, scope, ctx, [accHint, iterElemHint]);
            }
          }
          return checkExpr(a, scope, ctx);
        });

        // UFCS Priority 1: Inherent / Built-in Interface / Trait Method (§4.3)
        // 1a. Inherent methods on nominal struct/enum
        if (res.kind === "struct" || res.kind === "enum") {
          const inh = inherentMethods.get(res.name)?.get(expr.method);
          if (inh) {
            const retTy = inh.retType ? resolveType(inh.retType, new Map()) : solver.freshVar();
            if (argTys.length !== inh.params.length) {
              report("E_ARITY", `Method '${res.name}.${expr.method}' expects ${inh.params.length} arg(s), got ${argTys.length}`, expr.span);
            } else {
              inh.params.forEach((p, i) => {
                if (p.type) solver.constrain(argTys[i], resolveType(p.type, new Map()), expr.args[i].span);
              });
            }
            return recordInfo(retTy, { methodCall: { kind: "inherent", targetName: `${res.name}__${expr.method}` } });
          }

          // 1b. Trait methods implemented for this type (check ambiguity!)
          const matchingTraits = traitImpls.filter(
            (ti) => ti.targetName === res.name && ti.impl.methods.some((m) => m.name === expr.method)
          );
          if (matchingTraits.length > 1) {
            report(
              "E_AMBIGUOUS_METHOD",
              `Ambiguous method '${expr.method}' on '${res.name}': implemented by multiple traits (${matchingTraits.map((t) => t.traitName).join(", ")}); disambiguate with Trait::${expr.method}(...) (§4.3)`,
              expr.span
            );
            return recordInfo(TY_TOP);
          }
          if (matchingTraits.length === 1) {
            const ti = matchingTraits[0];
            const m = ti.impl.methods.find((x) => x.name === expr.method)!;
            const retTy = m.retType ? resolveType(m.retType, new Map()) : solver.freshVar();
            return recordInfo(retTy, {
              methodCall: { kind: "trait", targetName: expr.method, traitName: ti.traitName },
            });
          }
        }

        // 1c. Built-in Interface & Standard Methods (Object, Numeric, Array, string, Iterable, Range, To/TryTo/ToJs, etc.)
        const builtinMethod = checkBuiltinMethod(res, expr.method, expr.typeArgs, argTys, expr.args, ctx, resolveType, tryIterableElem, solver, expr.span, report);
        if (builtinMethod) {
          return recordInfo(builtinMethod.ret, {
            methodCall: { kind: "builtin_iface", targetName: builtinMethod.id },
          });
        }

        // UFCS Priority 2: Free function in scope `foo(x, ...args)` (§4.3)
        if (functions.has(expr.method)) {
          const fnInfo = functions.get(expr.method)!;
          if (ctx.currentFn) fnCallEdges.get(ctx.currentFn)?.add(expr.method);
          const allArgs = [objTy, ...argTys];
          if (allArgs.length !== fnInfo.params.length) {
            report("E_ARITY", `UFCS call '${expr.method}' expects ${fnInfo.params.length} arg(s) (including receiver), got ${allArgs.length}`, expr.span);
            return recordInfo(TY_TOP);
          }
          const instMap = new Map<string, Ty>();
          fnInfo.typeParams.forEach((tp, idx) => {
            instMap.set(tp, expr.typeArgs?.[idx] ? resolveType(expr.typeArgs[idx], ctx.typeParamMap) : solver.freshVar());
          });
          fnInfo.params.forEach((p, i) => solver.constrain(allArgs[i], substituteParams(p.type, instMap), expr.span));
          for (const eff of fnInfo.inferredEffects) ctx.effects.add(eff);
          return recordInfo(substituteParams(fnInfo.retType, instMap), {
            methodCall: { kind: "ufcs", targetName: expr.method },
          });
        }

        // Note: Do NOT resolve field closures on `x.foo()` (§4.3: must use `(x.foo)()`)
        report("E_UNKNOWN_METHOD", `No method or UFCS function '${expr.method}' found for '${solver.pretty(res)}' (to call a field closure, use '(x.${expr.method})()')`, expr.span);
        return recordInfo(TY_TOP);
      }

      case "call": {
        const calleeName = expr.callee.kind === "ident" ? expr.callee.name : undefined;
        let argTys: Ty[];
        if (calleeName === "old") {
          const innerCtx = ctx.inOld ? ctx : { ...ctx, inOld: true };
          if (ctx.inOld) {
            report("E_NESTED_OLD", `Nested 'old(old(...))' is not permitted (VERIFICATION_SPEC §3.3)`, expr.span);
          }
          argTys = expr.args.map((a) => checkExpr(a, scope, innerCtx));
        } else if (
          (calleeName === "map" || calleeName === "filter") &&
          expr.args.length === 2 &&
          expr.args[1].kind === "lambda"
        ) {
          const iterTy = checkExpr(expr.args[0], scope, ctx);
          const elemHint = tryIterableElem(iterTy);
          argTys = [iterTy, checkLambdaExpr(expr.args[1], scope, ctx, elemHint ? [elemHint] : undefined)];
        } else if (calleeName === "reduce" && expr.args.length === 3 && expr.args[2].kind === "lambda") {
          const iterTy = checkExpr(expr.args[0], scope, ctx);
          const initTy = checkExpr(expr.args[1], scope, ctx);
          const elemHint = tryIterableElem(iterTy);
          argTys = [
            iterTy,
            initTy,
            checkLambdaExpr(expr.args[2], scope, ctx, [solver.resolvePositive(initTy), elemHint]),
          ];
        } else {
          argTys = expr.args.map((a) => checkExpr(a, scope, ctx));
        }
        return recordInfo(checkCallExpr(expr, argTys, scope, ctx));
      }

      case "if_expr": {
        const condTy = checkExpr(expr.cond, scope, ctx);
        solver.constrain(condTy, TY_BOOLEAN, expr.cond.span);
        const { thenNarrow, elseNarrow } = extractNarrowing(expr.cond, scope, ctx);
        const thenTy = checkBlock(expr.thenBranch, applyNarrow(scope, thenNarrow), ctx);
        if (expr.elseBranch) {
          const elseScope = applyNarrow(scope, elseNarrow);
          const elseTy =
            expr.elseBranch.kind === "block"
              ? checkBlock(expr.elseBranch, elseScope, ctx)
              : checkExpr(expr.elseBranch, elseScope, ctx);
          return recordInfo(makeUnionTy([thenTy, elseTy]));
        }
        return recordInfo(makeUnionTy([thenTy, TY_NULL]));
      }

      case "match_expr": {
        const scrutTy = checkExpr(expr.scrutinee, scope, ctx);
        const armTys: Ty[] = [];
        for (const arm of expr.arms) {
          const armScope = scope.child();
          checkPattern(arm.pattern, scrutTy, armScope, ctx);
          if (arm.guard) {
            const gTy = checkExpr(arm.guard, armScope, ctx);
            solver.constrain(gTy, TY_BOOLEAN, arm.guard.span);
          }
          armTys.push(checkExpr(arm.body, armScope, ctx));
        }
        checkMatchExhaustiveness(scrutTy, expr.arms, expr.span, ctx);
        return recordInfo(makeUnionTy(armTys));
      }

      case "loop_expr": {
        if (expr.contracts) checkLoopContracts(expr.contracts, scope, ctx);
        const prevLoop = ctx.inLoop;
        ctx.inLoop = true;
        checkBlock(expr.body, scope, ctx);
        ctx.inLoop = prevLoop;
        const hasBreak = blockContainsBreak(expr.body);
        return recordInfo(hasBreak ? TY_NULL : TY_BOT);
      }

      case "while_expr": {
        const condTy = checkExpr(expr.cond, scope, ctx);
        solver.constrain(condTy, TY_BOOLEAN, expr.cond.span);
        if (expr.contracts) checkLoopContracts(expr.contracts, scope, ctx);
        const prevLoop = ctx.inLoop;
        ctx.inLoop = true;
        checkBlock(expr.body, scope, ctx);
        ctx.inLoop = prevLoop;
        return recordInfo(TY_NULL);
      }

      case "for_expr": {
        const iterTy = checkExpr(expr.iter, scope, ctx);
        const elemTy = requireIterableElem(iterTy, expr.iter.span);
        const loopScope = scope.child();
        loopScope.set(expr.binding, { type: elemTy, weak: false });
        if (expr.contracts) checkLoopContracts(expr.contracts, loopScope, ctx);
        const prevLoop = ctx.inLoop;
        ctx.inLoop = true;
        checkBlock(expr.body, loopScope, ctx);
        ctx.inLoop = prevLoop;
        return recordInfo(TY_NULL);
      }

      case "quantifier": {
        const domTy = checkExpr(expr.domain, scope, ctx);
        const resDom = solver.resolvePositive(domTy);
        let elemTy: Ty;
        if (resDom.kind === "array" || resDom.kind === "readonly_array") {
          elemTy = resDom.elem;
        } else if (resDom.kind === "struct" && resDom.name === "Range") {
          elemTy = TY_NUMBER;
        } else if (resDom.kind === "var") {
          elemTy = solver.freshVar();
        } else {
          report(
            "E_QUANTIFIER_DOMAIN",
            `Quantifier '${expr.quant}' domain must be Range, Array[T], or ReadonlyArray[T], got '${formatTy(resDom)}' (VERIFICATION_SPEC §5.5)`,
            expr.domain.span
          );
          elemTy = TY_TOP;
        }
        const qScope = scope.child();
        qScope.set(expr.binding, { type: elemTy, weak: false });
        const bodyTy = checkExpr(expr.body, qScope, ctx);
        solver.constrain(bodyTy, TY_BOOLEAN, expr.body.span);
        return recordInfo(TY_BOOLEAN);
      }

      case "return_expr": {
        const valTy = expr.value ? checkExpr(expr.value, scope, ctx) : TY_NULL;
        solver.constrain(valTy, ctx.expectedRet, expr.span);
        return recordInfo(TY_BOT);
      }

      case "break_expr":
      case "continue_expr": {
        if (!ctx.inLoop) {
          report("E_CONTROL_FLOW", `'${expr.kind === "break_expr" ? "break" : "continue"}' used outside of loop`, expr.span);
        }
        return recordInfo(TY_BOT);
      }

      case "lambda": {
        return checkLambdaExpr(expr, scope, ctx);
      }

      case "with_effects": {
        const nextMocked = new Set(ctx.mockedEffects);
        for (const h of expr.handlers) {
          if (!effectDecls.has(h.effectName)) {
            report("E_UNKNOWN_EFFECT", `Unknown effect '${h.effectName}' in 'with_effects'`, h.span);
          } else {
            nextMocked.add(h.effectName);
          }
          checkExpr(h.handlerExpr, scope, ctx);
        }
        const subCtx: CheckCtx = { ...ctx, mockedEffects: nextMocked, effects: new Set() };
        const resTy = checkBlock(expr.body, scope, subCtx);
        // Unmocked effects inside body propagate outward; mocked ones are handled!
        for (const e of subCtx.effects) {
          if (!nextMocked.has(e)) ctx.effects.add(e);
        }
        return recordInfo(resTy);
      }
    }
  };

  const checkLambdaExpr = (
    expr: Extract<Expr, { kind: "lambda" }>,
    scope: Scope,
    ctx: CheckCtx,
    expectedParamTys?: Array<Ty | undefined>
  ): Ty => {
    const lamScope = scope.child();
    const pTys = expr.params.map((p, idx) => {
      const hint = expectedParamTys?.[idx];
      const t = p.type
        ? resolveType(p.type, ctx.typeParamMap)
        : hint && hint.kind !== "var"
          ? hint
          : solver.freshVar();
      lamScope.set(p.name, { type: t, weak: false });
      return t;
    });
    const retVar = expr.retType ? resolveType(expr.retType, ctx.typeParamMap) : solver.freshVar();
    const lamCtx: CheckCtx = {
      currentFn: ctx.currentFn,
      expectedRet: retVar,
      typeParamMap: ctx.typeParamMap,
      effects: new Set(),
      paramFnNames: new Set(expr.params.map((p) => p.name)),
      isEffectPolymorphic: false,
      inLoop: false,
      mockedEffects: ctx.mockedEffects,
      inTest: ctx.inTest,
    };
    const bodyTy = checkExpr(expr.body, lamScope, lamCtx);
    solver.constrain(bodyTy, retVar, expr.body.span);
    const fnTy: Ty = {
      kind: "fn",
      params: pTys,
      effects: makeEffectSet(lamCtx.effects),
      ret: retVar,
    };
    exprInfo.set(expr, { type: fnTy, effects: new Set(lamCtx.effects) });
    return fnTy;
  };

  const checkCallExpr = (
    expr: Extract<Expr, { kind: "call" }>,
    argTys: Ty[],
    scope: Scope,
    ctx: CheckCtx
  ): Ty => {
    // Special generic built-ins: `meta[T]()`, `from_js[T](raw)`, `Map[K, V]()`, `Set[T]()`
    if (expr.callee.kind === "ident") {
      const name = expr.callee.name;
      if (name === "meta") {
        if (expr.typeArgs && expr.typeArgs.length === 1) {
          resolveType(expr.typeArgs[0], ctx.typeParamMap);
        }
        return makeTypeInfoTy();
      }
      if (name === "from_js") {
        const targetTy = expr.typeArgs?.[0] ? resolveType(expr.typeArgs[0], ctx.typeParamMap) : solver.freshVar();
        return makeResultTy(targetTy, makeMutRecordTy({ code: TY_STRING, message: TY_STRING, path: TY_STRING }, true));
      }
      if (name === "materialize") {
        const targetTy = expr.typeArgs?.[0] ? resolveType(expr.typeArgs[0], ctx.typeParamMap) : solver.freshVar();
        if (argTys[0]) solver.constrain(argTys[0], TY_TOP, expr.args[0].span);
        return makeResultTy(targetTy, makeMutRecordTy({ code: TY_STRING, message: TY_STRING, path: TY_STRING }, true));
      }
      if (name === "ref_eq") {
        if (argTys[0]) solver.constrain(argTys[0], TY_TOP, expr.args[0].span);
        if (argTys[1]) solver.constrain(argTys[1], TY_TOP, expr.args[1].span);
        return TY_BOOLEAN;
      }
      if (name === "to_js") {
        return TY_JS_VALUE;
      }
      if (name === "Map") {
        const k = expr.typeArgs?.[0] ? resolveType(expr.typeArgs[0], ctx.typeParamMap) : solver.freshVar(0, true);
        const v = expr.typeArgs?.[1] ? resolveType(expr.typeArgs[1], ctx.typeParamMap) : solver.freshVar(0, true);
        return { kind: "struct", name: "Map", typeArgs: [k, v], fields: new Map() };
      }
      if (name === "Set") {
        const t = expr.typeArgs?.[0] ? resolveType(expr.typeArgs[0], ctx.typeParamMap) : solver.freshVar(0, true);
        return { kind: "struct", name: "Set", typeArgs: [t], fields: new Map() };
      }
      if (name === "JsRef") {
        return { kind: "js_ref", inner: argTys[0] ?? TY_TOP };
      }
      if (name === "panic") {
        if (argTys[0]) solver.constrain(argTys[0], TY_STRING, expr.args[0].span);
        return TY_BOT;
      }
      if (name === "assert") {
        if (argTys[0]) solver.constrain(argTys[0], TY_BOOLEAN, expr.args[0].span);
        return TY_NULL;
      }
      if (name === "assume") {
        if (argTys.length !== 1) {
          report("E_ARITY", `'assume' expects 1 boolean argument, got ${argTys.length}`, expr.span);
        } else {
          solver.constrain(argTys[0], TY_BOOLEAN, expr.args[0].span);
        }
        ctx.usesAssume = true;
        return TY_NULL;
      }
      if (name === "old") {
        if (!ctx.inSpec || !ctx.allowOld) {
          report("E_OLD_OUTSIDE_SPEC", `'old(...)' is only valid inside 'ensures' and loop 'invariant' clauses (VERIFICATION_SPEC §3.3)`, expr.span);
        }
        if (ctx.inOld) {
          report("E_NESTED_OLD", `Nested 'old(old(...))' is not permitted (VERIFICATION_SPEC §3.3)`, expr.span);
        }
        if (argTys.length !== 1) {
          report("E_ARITY", `'old' expects 1 argument, got ${argTys.length}`, expr.span);
          return TY_TOP;
        }
        return argTys[0];
      }
      if (name === "assert_eq") {
        if (argTys.length === 2) {
          const snap = solver.diagnostics.length;
          if (!solver.constrain(argTys[0], argTys[1], expr.span)) {
            solver.diagnostics.length = snap;
            solver.constrain(argTys[1], argTys[0], expr.span);
          }
        }
        return TY_NULL;
      }
      if (name === "range") {
        if (argTys.length < 1 || argTys.length > 3) {
          report("E_ARITY", `'range' expects 1, 2, or 3 arguments, got ${argTys.length}`, expr.span);
        } else {
          argTys.forEach((t, i) => solver.constrain(t, TY_NUMBER, expr.args[i].span));
        }
        return makeRangeTy();
      }
      if (name === "map" && argTys.length === 2) {
        const a = requireIterableElem(argTys[0], expr.args[0].span);
        const b = solver.freshVar();
        const effVar = solver.freshEffectVar();
        solver.constrain(argTys[1], { kind: "fn", params: [a], effects: makeEffectSet([], [effVar]), ret: b }, expr.args[1].span);
        const fnRes = solver.resolvePositive(argTys[1]);
        if (fnRes.kind === "fn") {
          for (const e of fnRes.effects.fixed) ctx.effects.add(e);
        }
        if (expr.args[1].kind === "ident" && ctx.paramFnNames.has(expr.args[1].name)) {
          ctx.isEffectPolymorphic = true;
        }
        return makeArrayTy(b);
      }
      if (name === "filter" && argTys.length === 2) {
        const a = requireIterableElem(argTys[0], expr.args[0].span);
        solver.constrain(argTys[1], { kind: "fn", params: [a], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: TY_BOOLEAN }, expr.args[1].span);
        const fnRes = solver.resolvePositive(argTys[1]);
        if (fnRes.kind === "fn") {
          for (const e of fnRes.effects.fixed) ctx.effects.add(e);
        }
        if (expr.args[1].kind === "ident" && ctx.paramFnNames.has(expr.args[1].name)) {
          ctx.isEffectPolymorphic = true;
        }
        return makeArrayTy(a);
      }
      if (name === "reduce") {
        if (argTys.length !== 3) {
          report("E_ARITY", `'reduce' expects 3 arguments (iterable, init, reducer), got ${argTys.length}`, expr.span);
          return TY_TOP;
        }
        const elemTy = requireIterableElem(argTys[0], expr.args[0].span);
        const accVar = solver.freshVar();
        solver.constrain(argTys[1], accVar, expr.args[1].span);
        solver.constrain(
          argTys[2],
          { kind: "fn", params: [accVar, elemTy], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: accVar },
          expr.args[2].span
        );
        const fnRes = solver.resolvePositive(argTys[2]);
        if (fnRes.kind === "fn") {
          for (const e of fnRes.effects.fixed) ctx.effects.add(e);
        }
        if (expr.args[2].kind === "ident" && ctx.paramFnNames.has(expr.args[2].name)) {
          ctx.isEffectPolymorphic = true;
        }
        return accVar;
      }
      if (name === "extern" || externs.has(name)) {
        const ext = externs.get(name)!;
        const eff = ext.isAsync ? "ffi_async" : "ffi";
        ctx.effects.add(eff);
        if (ctx.inTest && !ctx.mockedEffects.has(eff)) {
          report("E_UNMOCKED_TEST_EFFECT", `Extern FFI effect '${eff}' is unmocked in test (§5.3)`, expr.span);
        }
        ext.params.forEach((p, i) => {
          if (argTys[i] && p.type) solver.constrain(argTys[i], resolveType(p.type, new Map()), expr.args[i].span);
        });
        return makeResultTy(resolveType(ext.retType, new Map()), makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true));
      }
      if (ctx.paramFnNames.has(name)) {
        ctx.isEffectPolymorphic = true;
      }
      if (functions.has(name) && ctx.currentFn) {
        fnCallEdges.get(ctx.currentFn)?.add(name);
      }
    }

    // Trait::method explicit call (`Add::add(a, b)`, `Summarizable::summary(o)`)
    if (expr.callee.kind === "path_expr" && expr.callee.segments.length === 2) {
      const [head, tail] = expr.callee.segments;
      if (traits.has(head)) {
        const tDecl = traits.get(head)!;
        const sig = tDecl.methods.find((m) => m.name === tail);
        if (sig) {
          checkExpr(expr.callee, scope, ctx);
          return resolveType(sig.retType, new Map());
        }
      }
    }

    // Direct call to a known top-level function with explicit type arguments (`foo[T](args...)`)
    if (expr.callee.kind === "ident" && expr.typeArgs && expr.typeArgs.length > 0 && !scope.get(expr.callee.name)) {
      const fnInfo = functions.get(expr.callee.name);
      if (fnInfo) {
        if (argTys.length !== fnInfo.params.length) {
          report("E_ARITY", `Expected ${fnInfo.params.length} argument(s), got ${argTys.length}`, expr.span);
          return fnInfo.retType;
        }
        const instMap = new Map<string, Ty>();
        fnInfo.typeParams.forEach((tp, idx) => {
          instMap.set(tp, expr.typeArgs?.[idx] ? resolveType(expr.typeArgs[idx], ctx.typeParamMap) : solver.freshVar());
        });
        fnInfo.params.forEach((p, i) => {
          solver.constrain(argTys[i], substituteParams(p.type, instMap), expr.args[i].span);
        });
        for (const eff of fnInfo.inferredEffects) {
          ctx.effects.add(eff);
          if (ctx.inTest && !ctx.mockedEffects.has(eff)) {
            report(
              "E_UNMOCKED_TEST_EFFECT",
              `Called function performs effect '${eff}' which is not mocked via 'with_effects' in this test (§5.3)`,
              expr.span
            );
          }
        }
        for (const a of argTys) {
          const ar = solver.resolvePositive(a);
          if (ar.kind === "fn") {
            for (const eff of ar.effects.fixed) ctx.effects.add(eff);
          }
        }
        return substituteParams(fnInfo.retType, instMap);
      }
    }

    const calleeTy = checkExpr(expr.callee, scope, ctx);
    const resolved = solver.resolvePositive(calleeTy);
    if (resolved.kind === "fn") {
      if (argTys.length !== resolved.params.length) {
        report("E_ARITY", `Expected ${resolved.params.length} argument(s), got ${argTys.length}`, expr.span);
        return resolved.ret;
      }
      for (let i = 0; i < argTys.length; i++) {
        solver.constrain(argTys[i], resolved.params[i], expr.args[i].span);
      }
      for (const eff of resolved.effects.fixed) {
        ctx.effects.add(eff);
        if (ctx.inTest && !ctx.mockedEffects.has(eff)) {
          report(
            "E_UNMOCKED_TEST_EFFECT",
            `Called function performs effect '${eff}' which is not mocked via 'with_effects' in this test (§5.3)`,
            expr.span
          );
        }
      }
      // Also propagate effects from any callback arguments passed into an effect-polymorphic function
      for (const a of argTys) {
        const ar = solver.resolvePositive(a);
        if (ar.kind === "fn") {
          for (const eff of ar.effects.fixed) ctx.effects.add(eff);
        }
      }
      return resolved.ret;
    }

    const retVar = solver.freshVar();
    solver.constrain(
      calleeTy,
      { kind: "fn", params: argTys, effects: makeEffectSet([], [solver.freshEffectVar()]), ret: retVar },
      expr.span
    );
    return retVar;
  };

  // Contract checking helpers (VERIFICATION_SPEC §3, §5)
  const exprMentionsIdent = (e: Expr, target: string): boolean => {
    switch (e.kind) {
      case "ident":
        return e.name === target;
      case "binary":
      case "pipe":
        return exprMentionsIdent(e.left, target) || exprMentionsIdent(e.right, target);
      case "unary":
        return exprMentionsIdent(e.operand, target);
      case "is_expr":
      case "try_prop":
        return exprMentionsIdent(e.expr, target);
      case "field":
        return exprMentionsIdent(e.object, target);
      case "index":
        return exprMentionsIdent(e.object, target) || exprMentionsIdent(e.index, target);
      case "method_call":
        return exprMentionsIdent(e.object, target) || e.args.some((a) => exprMentionsIdent(a, target));
      case "call":
        return exprMentionsIdent(e.callee, target) || e.args.some((a) => exprMentionsIdent(a, target));
      case "if_expr":
        return (
          exprMentionsIdent(e.cond, target) ||
          blockMentionsIdent(e.thenBranch, target) ||
          Boolean(e.elseBranch && exprMentionsIdent(e.elseBranch, target))
        );
      case "match_expr":
        return (
          exprMentionsIdent(e.scrutinee, target) ||
          e.arms.some((a) => Boolean(a.guard && exprMentionsIdent(a.guard, target)) || exprMentionsIdent(a.body, target))
        );
      case "quantifier":
        return exprMentionsIdent(e.domain, target) || (e.binding !== target && exprMentionsIdent(e.body, target));
      case "block":
        return blockMentionsIdent(e, target);
      case "array_lit":
      case "tuple_lit":
        return e.elems.some((x) => exprMentionsIdent(x, target));
      case "record_lit":
        return e.fields.some((f) => exprMentionsIdent(f.value, target));
      case "struct_lit":
        return Boolean(e.base && exprMentionsIdent(e.base, target)) || e.fields.some((f) => exprMentionsIdent(f.value, target));
      case "template_str":
        return e.parts.some((p) => p.kind === "expr" && exprMentionsIdent(p.expr, target));
      case "lambda":
        return !e.params.some((p) => p.name === target) && exprMentionsIdent(e.body, target);
      default:
        return false;
    }
  };

  const blockMentionsIdent = (b: BlockExpr, target: string): boolean => {
    for (const s of b.stmts) {
      if (s.kind === "let_stmt" && exprMentionsIdent(s.init, target)) return true;
      if (s.kind === "expr_stmt" && exprMentionsIdent(s.expr, target)) return true;
    }
    return Boolean(b.tail && exprMentionsIdent(b.tail, target));
  };

  const MUTATING_METHODS = new Set(["push", "pop", "set", "add", "delete", "clear"]);
  const findSpecMutation = (e: Expr): Span | undefined => {
    switch (e.kind) {
      case "block":
        for (const s of e.stmts) {
          if (s.kind === "assign_stmt") return s.span;
          if (s.kind === "let_stmt") {
            const m = findSpecMutation(s.init);
            if (m) return m;
          } else if (s.kind === "expr_stmt") {
            const m = findSpecMutation(s.expr);
            if (m) return m;
          }
        }
        return e.tail ? findSpecMutation(e.tail) : undefined;
      case "method_call": {
        if (MUTATING_METHODS.has(e.method)) return e.span;
        const o = findSpecMutation(e.object);
        if (o) return o;
        for (const a of e.args) {
          const m = findSpecMutation(a);
          if (m) return m;
        }
        return undefined;
      }
      case "call": {
        if (e.callee.kind === "ident") {
          const f = fnDecls.get(e.callee.name);
          if (f?.contracts?.modifies && f.contracts.modifies.length > 0) return e.span;
        }
        const c = findSpecMutation(e.callee);
        if (c) return c;
        for (const a of e.args) {
          const m = findSpecMutation(a);
          if (m) return m;
        }
        return undefined;
      }
      case "binary":
      case "pipe":
        return findSpecMutation(e.left) ?? findSpecMutation(e.right);
      case "unary":
        return findSpecMutation(e.operand);
      case "is_expr":
      case "try_prop":
        return findSpecMutation(e.expr);
      case "field":
        return findSpecMutation(e.object);
      case "index":
        return findSpecMutation(e.object) ?? findSpecMutation(e.index);
      case "if_expr":
        return findSpecMutation(e.cond) ?? findSpecMutation(e.thenBranch) ?? (e.elseBranch ? findSpecMutation(e.elseBranch) : undefined);
      case "match_expr": {
        const s = findSpecMutation(e.scrutinee);
        if (s) return s;
        for (const a of e.arms) {
          if (a.guard) {
            const g = findSpecMutation(a.guard);
            if (g) return g;
          }
          const b = findSpecMutation(a.body);
          if (b) return b;
        }
        return undefined;
      }
      case "quantifier":
        return findSpecMutation(e.domain) ?? findSpecMutation(e.body);
      case "array_lit":
      case "tuple_lit":
        for (const el of e.elems) {
          const m = findSpecMutation(el);
          if (m) return m;
        }
        return undefined;
      case "record_lit":
        for (const f of e.fields) {
          const m = findSpecMutation(f.value);
          if (m) return m;
        }
        return undefined;
      case "struct_lit":
        if (e.base) {
          const b = findSpecMutation(e.base);
          if (b) return b;
        }
        for (const f of e.fields) {
          const m = findSpecMutation(f.value);
          if (m) return m;
        }
        return undefined;
      default:
        return undefined;
    }
  };

  const checkSpecExpr = (expr: Expr, scope: Scope, baseCtx: CheckCtx, allowOld: boolean): Ty => {
    const specCtx: CheckCtx = {
      ...baseCtx,
      currentFn: undefined, // do not pollute function call graph with spec calls
      effects: new Set(),
      inSpec: true,
      allowOld,
      inOld: false,
      inTest: false,
    };
    const ty = checkExpr(expr, scope, specCtx);
    if (specCtx.effects.size > 0) {
      report(
        "E_EFFECTFUL_SPEC",
        `Specification expression must be pure; found effect(s): ${Array.from(specCtx.effects).join(", ")} (VERIFICATION_SPEC §5.2)`,
        expr.span
      );
    }
    const mutSpan = findSpecMutation(expr);
    if (mutSpan) {
      report(
        "E_MUTATING_SPEC",
        `Specification expression cannot perform mutations (VERIFICATION_SPEC §5.2)`,
        mutSpan
      );
    }
    return ty;
  };

  const checkDecreasesMeasure = (expr: Expr, scope: Scope, ctx: CheckCtx): void => {
    const ty = solver.resolvePositive(checkSpecExpr(expr, scope, ctx, false));
    const ok =
      ty.kind === "var" ||
      ty.kind === "param" ||
      (ty.kind === "prim" && (ty.name === "bigint" || ty.name === "number" || ty.name === "boolean")) ||
      ty.kind === "enum" ||
      (ty.kind === "struct" && Boolean(ty.isReadonly));
    if (!ok) {
      report(
        "E_DECREASES_TYPE",
        `'decreases' measure must have type bigint, number, boolean, enum, or readonly struct; got '${formatTy(ty)}' (VERIFICATION_SPEC §5.1)`,
        expr.span
      );
    }
  };

  const checkLoopContracts = (contracts: LoopContractsAst, scope: Scope, ctx: CheckCtx): void => {
    for (const inv of contracts.invariants) {
      const ty = checkSpecExpr(inv.expr, scope, ctx, true);
      solver.constrain(ty, TY_BOOLEAN, inv.span);
    }
    for (const dec of contracts.decreases) {
      for (const e of dec.exprs) checkDecreasesMeasure(e, scope, ctx);
    }
  };

  const checkFnContracts = (
    contracts: ContractClausesAst,
    scope: Scope,
    ctx: CheckCtx,
    retTy: Ty,
    paramNames: Set<string>
  ): void => {
    for (const req of contracts.requires) {
      const ty = checkSpecExpr(req.expr, scope, ctx, false);
      solver.constrain(ty, TY_BOOLEAN, req.span);
    }
    for (const ens of contracts.ensures) {
      const ensScope = scope.child();
      if (ens.binder) {
        ensScope.set(ens.binder, { type: retTy, weak: false });
      } else {
        if (paramNames.has("result") && exprMentionsIdent(ens.expr, "result")) {
          report(
            "E_CONTRACT_RESULT_SHADOWED",
            `Parameter 'result' shadows implicit return binder in 'ensures'; use explicit 'ensures (r) => ...' (VERIFICATION_SPEC §3.3)`,
            ens.span
          );
        } else {
          ensScope.set("result", { type: retTy, weak: false });
        }
      }
      const ty = checkSpecExpr(ens.expr, ensScope, ctx, true);
      solver.constrain(ty, TY_BOOLEAN, ens.span);
    }
    for (const mod of contracts.modifies) {
      const targetTy = solver.resolvePositive(checkExpr(mod.target, scope, { ...ctx, currentFn: undefined, effects: new Set() }));
      if (targetTy.kind !== "var" && targetTy.kind !== "param" && isDeeplyImmutable(targetTy, false)) {
        report(
          "E_MODIFIES_IMMUTABLE",
          `'modifies' target has deeply immutable type '${formatTy(targetTy)}' (VERIFICATION_SPEC §4.2)`,
          mod.span
        );
      }
    }
    for (const dec of contracts.decreases) {
      for (const e of dec.exprs) checkDecreasesMeasure(e, scope, ctx);
    }
  };

  // Pass 5: Type-check all struct invariants, trait/effect/extern contracts, function bodies, impl methods, and tests
  for (const s of structs.values()) {
    if (!s.invariants || s.invariants.length === 0) continue;
    const tpMap = new Map<string, Ty>();
    const args: Ty[] = [];
    for (const tp of s.typeParams) {
      const p: Ty = { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) };
      tpMap.set(tp.name, p);
      args.push(p);
    }
    const fields = new Map<string, Ty>();
    for (const f of s.fields) {
      fields.set(f.name, resolveType(f.type, tpMap, new Set(), new Set([s.name])));
    }
    const selfTy: Ty = {
      kind: "struct",
      name: s.name,
      typeArgs: args,
      fields,
      isReadonly: s.isReadonly,
      invariantFields: structInvariantFields.get(s.name),
    };
    const scope = new Scope();
    scope.set("self", { type: selfTy, weak: false });
    const ctx: CheckCtx = {
      currentImplStruct: s.name,
      expectedRet: TY_BOOLEAN,
      typeParamMap: tpMap,
      effects: new Set(),
      paramFnNames: new Set(),
      isEffectPolymorphic: false,
      inLoop: false,
      mockedEffects: new Set(),
      inTest: false,
    };
    for (const inv of s.invariants) {
      const ty = checkSpecExpr(inv.expr, scope, ctx, false);
      solver.constrain(ty, TY_BOOLEAN, inv.span);
    }
  }

  for (const t of traits.values()) {
    const baseMap = new Map<string, Ty>();
    for (const tp of t.typeParams) baseMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
    baseMap.set("Self", { kind: "param", name: "Self", bounds: [t.name] });
    for (const m of t.methods) {
      if (!m.contracts) continue;
      const tpMap = new Map(baseMap);
      for (const tp of m.typeParams) tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
      const scope = new Scope();
      const paramNames = new Set<string>();
      if (m.hasSelf) scope.set("self", { type: tpMap.get("Self")!, weak: false });
      for (const p of m.params) {
        scope.set(p.name, { type: p.type ? resolveType(p.type, tpMap) : TY_TOP, weak: false });
        paramNames.add(p.name);
      }
      const retTy = resolveType(m.retType, tpMap);
      checkFnContracts(
        m.contracts,
        scope,
        {
          expectedRet: retTy,
          typeParamMap: tpMap,
          effects: new Set(),
          paramFnNames: new Set(),
          isEffectPolymorphic: false,
          inLoop: false,
          mockedEffects: new Set(),
          inTest: false,
        },
        retTy,
        paramNames
      );
    }
  }

  for (const eff of effectDecls.values()) {
    if (!eff.decl) continue;
    for (const m of eff.decl.methods) {
      if (!m.contracts) continue;
      const tpMap = new Map<string, Ty>();
      for (const tp of m.typeParams) tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
      const scope = new Scope();
      const paramNames = new Set<string>();
      for (const p of m.params) {
        scope.set(p.name, { type: p.type ? resolveType(p.type, tpMap) : TY_TOP, weak: false });
        paramNames.add(p.name);
      }
      const retTy = resolveType(m.retType, tpMap);
      checkFnContracts(
        m.contracts,
        scope,
        {
          expectedRet: retTy,
          typeParamMap: tpMap,
          effects: new Set(),
          paramFnNames: new Set(),
          isEffectPolymorphic: false,
          inLoop: false,
          mockedEffects: new Set(),
          inTest: false,
        },
        retTy,
        paramNames
      );
    }
  }

  for (const ext of externs.values()) {
    if (!ext.contracts) continue;
    const scope = new Scope();
    const paramNames = new Set<string>();
    for (const p of ext.params) {
      scope.set(p.name, { type: p.type ? resolveType(p.type, new Map()) : TY_TOP, weak: false });
      paramNames.add(p.name);
    }
    const retTy = resolveType(ext.retType, new Map());
    checkFnContracts(
      ext.contracts,
      scope,
      {
        expectedRet: retTy,
        typeParamMap: new Map(),
        effects: new Set(),
        paramFnNames: new Set(),
        isEffectPolymorphic: false,
        inLoop: false,
        mockedEffects: new Set(),
        inTest: false,
      },
      retTy,
      paramNames
    );
  }

  const checkFnBody = (fn: FnDecl, info?: CheckedFnInfo, selfType?: Ty): void => {
    const scope = new Scope();
    const tpMap = new Map<string, Ty>();
    for (const tp of fn.typeParams) {
      tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
    }
    if (selfType) {
      tpMap.set("Self", selfType);
      if (fn.hasSelf) scope.set("self", { type: selfType, weak: false });
    }
    const paramFnNames = new Set<string>();
    const paramNames = new Set<string>();
    const params = info
      ? info.params
      : fn.params.map((p) => ({ name: p.name, type: p.type ? resolveType(p.type, tpMap) : solver.freshVar() }));
    for (const p of params) {
      scope.set(p.name, { type: p.type, weak: false });
      paramNames.add(p.name);
      if (p.type.kind === "fn" || p.type.kind === "var") paramFnNames.add(p.name);
    }
    const expectedRet = info ? info.retType : fn.retType ? resolveType(fn.retType, tpMap) : solver.freshVar();
    const ctx: CheckCtx = {
      currentFn: info?.name,
      currentImplStruct: selfType?.kind === "struct" ? selfType.name : undefined,
      expectedRet,
      typeParamMap: tpMap,
      effects: new Set(),
      paramFnNames,
      isEffectPolymorphic: false,
      inLoop: false,
      mockedEffects: new Set(),
      inTest: false,
      usesAssume: false,
    };
    const bodyTy = checkBlock(fn.body, scope, ctx);
    solver.constrain(bodyTy, expectedRet, fn.body.span);
    if (fn.contracts) {
      checkFnContracts(fn.contracts, scope, ctx, expectedRet, paramNames);
    }
    if (info) {
      info.inferredEffects = new Set(ctx.effects);
      info.isEffectPolymorphic = ctx.isEffectPolymorphic;
      if (ctx.usesAssume) info.usesAssume = true;
    }
  };

  for (const [name, fn] of fnDecls.entries()) {
    checkFnBody(fn, functions.get(name)!);
  }

  for (const d of program.decls) {
    if (d.kind === "impl") {
      const tpMap = new Map<string, Ty>();
      for (const tp of d.typeParams) tpMap.set(tp.name, { kind: "param", name: tp.name, bounds: tp.bounds.map((b) => b.name) });
      const selfType = resolveType(d.targetType, tpMap);
      for (const m of d.methods) {
        checkFnBody(m, undefined, selfType);
      }
    }
  }

  // Pass 6: Fixed-point transitive effect propagation across call graph (§5.1, §5.2)
  let changed = true;
  while (changed) {
    changed = false;
    for (const [fnName, callees] of fnCallEdges.entries()) {
      const caller = functions.get(fnName)!;
      for (const calleeName of callees) {
        const callee = functions.get(calleeName);
        if (!callee) continue;
        for (const eff of callee.inferredEffects) {
          if (!caller.inferredEffects.has(eff)) {
            caller.inferredEffects.add(eff);
            changed = true;
          }
        }
      }
    }
  }

  // Determine sync vs async for every function & verify pub fn effect caps (§5.1, §5.2)
  for (const info of functions.values()) {
    for (const eff of info.inferredEffects) {
      if (effectDecls.get(eff)?.isAsync) info.isAsync = true;
    }
    if (info.effectCap !== undefined) {
      const capSet = new Set(info.effectCap);
      for (const eff of info.inferredEffects) {
        if (!capSet.has(eff)) {
          report(
            "E_EFFECT_EXCEEDED",
            `Function '${info.name}' performs inferred effect '${eff}' exceeding declared cap -[${info.effectCap.join(", ")}]-> (§5.1)`,
            info.decl?.span
          );
        }
      }
    }
  }

  // Pass 7: Check test blocks (enforcing unmocked effect denial §5.3)
  if (!options.skipTestChecks) {
    for (const t of tests) {
      const ctx: CheckCtx = {
        expectedRet: TY_TOP,
        typeParamMap: new Map(),
        effects: new Set(),
        paramFnNames: new Set(),
        isEffectPolymorphic: false,
        inLoop: false,
        mockedEffects: new Set(),
        inTest: true,
      };
      checkBlock(t.body, new Scope(), ctx);
    }
  }

  const allDiagnostics = [...diagnostics, ...solver.diagnostics];
  if (allDiagnostics.length > 0) {
    throw new SplCompileError(allDiagnostics);
  }

  return {
    program,
    moduleName,
    structs,
    structInvariantFields,
    enums,
    traits,
    effects: effectDecls,
    externs,
    functions,
    inherentMethods,
    traitImpls,
    tests,
    exprInfo,
    solver,
  };
}

function substituteParams(ty: Ty, map: Map<string, Ty>): Ty {
  if (map.size === 0) return ty;
  switch (ty.kind) {
    case "param":
      return map.get(ty.name) ?? ty;
    case "array":
      return makeArrayTy(substituteParams(ty.elem, map));
    case "readonly_array":
      return makeReadonlyArrayTy(substituteParams(ty.elem, map));
    case "js_ref":
      return { kind: "js_ref", inner: substituteParams(ty.inner, map) };
    case "tuple":
      return makeTupleTy(ty.elems.map((e) => substituteParams(e, map)));
    case "enum":
      return { kind: "enum", name: ty.name, typeArgs: ty.typeArgs.map((a) => substituteParams(a, map)) };
    case "struct": {
      const fields = new Map<string, Ty>();
      for (const [k, v] of ty.fields.entries()) fields.set(k, substituteParams(v, map));
      return {
        kind: "struct",
        name: ty.name,
        typeArgs: ty.typeArgs.map((a) => substituteParams(a, map)),
        fields,
        isReadonly: ty.isReadonly,
        invariantFields: ty.invariantFields,
      };
    }
    case "record": {
      const fields = new Map<string, FieldPolarity>();
      for (const [k, fp] of ty.fields.entries()) {
        fields.set(k, {
          read: fp.read ? substituteParams(fp.read, map) : undefined,
          write: fp.write ? substituteParams(fp.write, map) : undefined,
        });
      }
      return makeRecordTy(fields, ty.open);
    }
    case "fn":
      return {
        kind: "fn",
        params: ty.params.map((p) => substituteParams(p, map)),
        effects: ty.effects,
        ret: substituteParams(ty.ret, map),
      };
    case "union":
      return makeUnionTy(ty.members.map((m) => substituteParams(m, map)));
    case "inter":
      return makeInterTy(ty.members.map((m) => substituteParams(m, map)));
    default:
      return ty;
  }
}

function blockContainsBreak(block: BlockExpr): boolean {
  const visitExpr = (e: Expr): boolean => {
    switch (e.kind) {
      case "break_expr":
        return true;
      case "block":
        return blockContainsBreak(e);
      case "if_expr":
        return blockContainsBreak(e.thenBranch) || Boolean(e.elseBranch && visitExpr(e.elseBranch));
      case "match_expr":
        return e.arms.some((a) => visitExpr(a.body));
      case "with_effects":
        return blockContainsBreak(e.body);
      default:
        return false;
    }
  };
  for (const s of block.stmts) {
    if (s.kind === "expr_stmt" && visitExpr(s.expr)) return true;
  }
  return Boolean(block.tail && visitExpr(block.tail));
}

function lookupBuiltinFnType(name: string, solver: TypeSolver): Ty | undefined {
  switch (name) {
    case "checked_add":
    case "checked_sub":
    case "checked_mul":
    case "checked_div":
    case "checked_rem":
    case "checked_pow":
      return { kind: "fn", params: [TY_NUMBER, TY_NUMBER], effects: makeEffectSet(), ret: makeOptionTy(TY_NUMBER) };
    case "checked_sqrt":
      return { kind: "fn", params: [TY_NUMBER], effects: makeEffectSet(), ret: makeOptionTy(TY_NUMBER) };
    case "json_parse":
      return {
        kind: "fn",
        params: [TY_STRING],
        effects: makeEffectSet(),
        ret: makeResultTy(TY_TOP, makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)),
      };
    case "json_stringify":
      return {
        kind: "fn",
        params: [TY_TOP],
        effects: makeEffectSet(),
        ret: makeResultTy(TY_STRING, makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)),
      };
    case "len": {
      const t = solver.freshVar();
      return { kind: "fn", params: [makeArrayTy(t)], effects: makeEffectSet(), ret: TY_NUMBER };
    }
    default:
      return undefined;
  }
}

function checkEffectMethodCall(
  effName: string,
  method: string,
  argTys: Ty[],
  decl: EffectDecl | undefined,
  resolveType: (ast: TypeAst, map: Map<string, Ty>) => Ty,
  solver: TypeSolver,
  span: Span,
  report: (code: string, msg: string, span?: Span) => void
): Ty {
  const errRec = makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true);
  if (decl) {
    const sig = decl.methods.find((m) => m.name === method);
    if (!sig) {
      report("E_UNKNOWN_EFFECT_METHOD", `Effect '${effName}' has no method '${method}'`, span);
      return TY_TOP;
    }
    if (argTys.length !== sig.params.length) {
      report("E_ARITY", `Effect '${effName}.${method}' expects ${sig.params.length} arg(s), got ${argTys.length}`, span);
    } else {
      sig.params.forEach((p, i) => {
        if (p.type) solver.constrain(argTys[i], resolveType(p.type, new Map()), span);
      });
    }
    return resolveType(sig.retType, new Map());
  }

  switch (`${effName}.${method}`) {
    case "fs.read_file":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return makeResultTy(TY_STRING, errRec);
    case "fs.write_file":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      if (argTys[1]) solver.constrain(argTys[1], TY_STRING, span);
      return makeResultTy(TY_NULL, errRec);
    case "fs.exists":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return TY_BOOLEAN;
    case "net.fetch":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return makeResultTy(makeMutRecordTy({ status: TY_NUMBER, body: TY_STRING }), errRec);
    case "net.request": {
      const hdrTy = makeMutRecordTy({ name: TY_STRING, value: TY_STRING });
      const reqTy = makeMutRecordTy({
        method: TY_STRING,
        url: TY_STRING,
        headers: makeArrayTy(hdrTy),
        body: makeOptionTy(TY_STRING),
      });
      if (argTys[0]) solver.constrain(argTys[0], reqTy, span);
      return makeResultTy(
        makeMutRecordTy({ status: TY_NUMBER, body: TY_STRING, headers: makeArrayTy(hdrTy) }),
        errRec
      );
    }
    case "net.get":
    case "net.delete":
    case "net.head":
    case "net.options":
    case "net.trace": {
      const hdrTy = makeMutRecordTy({ name: TY_STRING, value: TY_STRING });
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      if (argTys[1]) solver.constrain(argTys[1], makeArrayTy(hdrTy), span);
      return makeResultTy(
        makeMutRecordTy({ status: TY_NUMBER, body: TY_STRING, headers: makeArrayTy(hdrTy) }),
        errRec
      );
    }
    case "net.post":
    case "net.put":
    case "net.patch": {
      const hdrTy = makeMutRecordTy({ name: TY_STRING, value: TY_STRING });
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      if (argTys[1]) solver.constrain(argTys[1], makeArrayTy(hdrTy), span);
      if (argTys[2]) solver.constrain(argTys[2], TY_STRING, span);
      return makeResultTy(
        makeMutRecordTy({ status: TY_NUMBER, body: TY_STRING, headers: makeArrayTy(hdrTy) }),
        errRec
      );
    }
    case "proc.run":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      if (argTys[1]) solver.constrain(argTys[1], makeArrayTy(TY_STRING), span);
      return makeResultTy(makeMutRecordTy({ code: TY_NUMBER, stdout: TY_STRING, stderr: TY_STRING }), errRec);
    case "env.get":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return makeOptionTy(TY_STRING);
    case "clock.now_ms":
      return TY_NUMBER;
    case "rand.next":
      return TY_NUMBER;
    case "io.println":
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return TY_NULL;
    default:
      report("E_UNKNOWN_EFFECT_METHOD", `Unknown effect operation '${effName}.${method}'`, span);
      return TY_TOP;
  }
}

function checkBuiltinMethod(
  recv: Ty,
  method: string,
  typeArgs: TypeAst[] | undefined,
  argTys: Ty[],
  rawArgs: Expr[],
  ctx: { typeParamMap: Map<string, Ty>; effects: Set<string>; paramFnNames: Set<string>; isEffectPolymorphic: boolean },
  resolveType: (ast: TypeAst, map: Map<string, Ty>) => Ty,
  tryIterableElem: (ty: Ty) => Ty | undefined,
  solver: TypeSolver,
  span: Span,
  report: (code: string, msg: string, span?: Span) => void
): { id: string; ret: Ty } | undefined {
  // Object interface methods (available on EVERY type including primitives §2.3, §7)
  if (method === "meta") return { id: "object.meta", ret: makeTypeInfoTy() };
  if (method === "type_name") return { id: "object.type_name", ret: TY_STRING };
  if (method === "to_string") return { id: "object.to_string", ret: TY_STRING };
  if (method === "to_js") return { id: "ffi.to_js", ret: TY_JS_VALUE };
  if (method === "get_field") {
    if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
    return { id: "reflect.get_field", ret: makeOptionTy(TY_TOP) };
  }
  if (method === "field_entries") {
    return { id: "reflect.field_entries", ret: makeArrayTy({ kind: "tuple", elems: [TY_STRING, TY_TOP] }) };
  }
  if (method === "elements") {
    return { id: "reflect.elements", ret: makeOptionTy(makeArrayTy(TY_TOP)) };
  }
  if (method === "map_entries") {
    return { id: "reflect.map_entries", ret: makeOptionTy(makeArrayTy({ kind: "tuple", elems: [TY_TOP, TY_TOP] })) };
  }
  if (method === "enum_info") {
    return { id: "reflect.enum_info", ret: makeOptionTy(makeEnumInfoTy()) };
  }

  // Blanket To[U] / TryTo[U] (§3.2)
  if (method === "to") {
    const target = typeArgs?.[0] ? resolveType(typeArgs[0], ctx.typeParamMap) : TY_STRING;
    // Infallible built-in checks: anything -> string or T -> T
    if (!(target.kind === "prim" && target.name === "string") && formatTy(target) !== formatTy(recv)) {
      report("E_NO_FROM", `No infallible 'To[${formatTy(target)}]' conversion for '${formatTy(recv)}' (use 'try_to[${formatTy(target)}]()') (§3.2)`, span);
    }
    return { id: "conv.to", ret: target };
  }
  if (method === "try_to") {
    const target = typeArgs?.[0] ? resolveType(typeArgs[0], ctx.typeParamMap) : TY_NUMBER;
    return {
      id: "conv.try_to",
      ret: makeResultTy(target, makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)),
    };
  }

  // Numeric interface methods (§2.3)
  if ((recv.kind === "prim" && (recv.name === "number" || recv.name === "bigint")) || (recv.kind === "iface" && recv.name === "Numeric")) {
    if (method === "is_zero") return { id: "numeric.is_zero", ret: TY_BOOLEAN };
    if (method === "sign") return { id: "numeric.sign", ret: TY_NUMBER };
    if (method === "abs") return { id: "numeric.abs", ret: recv };
    if (recv.kind === "prim" && recv.name === "number") {
      if (["checked_add", "checked_sub", "checked_mul", "checked_div", "checked_rem", "checked_pow"].includes(method)) {
        if (argTys[0]) solver.constrain(argTys[0], TY_NUMBER, span);
        return { id: `num.${method}`, ret: makeOptionTy(TY_NUMBER) };
      }
      if (method === "checked_sqrt") return { id: "num.checked_sqrt", ret: makeOptionTy(TY_NUMBER) };
      if (["floor", "ceil", "round", "sqrt"].includes(method)) return { id: `num.${method}`, ret: TY_NUMBER };
    }
  }

  // String methods
  if (recv.kind === "prim" && recv.name === "string") {
    if (method === "len") return { id: "str.len", ret: TY_NUMBER };
    if (method === "trim" || method === "to_upper" || method === "to_lower") return { id: `str.${method}`, ret: TY_STRING };
    if (method === "split") {
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return { id: "str.split", ret: makeArrayTy(TY_STRING) };
    }
    if (method === "contains" || method === "starts_with" || method === "ends_with") {
      if (argTys[0]) solver.constrain(argTys[0], TY_STRING, span);
      return { id: `str.${method}`, ret: TY_BOOLEAN };
    }
  }

  // Array methods (strictly invariant elem §2.5!)
  if (recv.kind === "array") {
    if (method === "len") return { id: "arr.len", ret: TY_NUMBER };
    if (method === "push") {
      if (argTys[0]) solver.constrain(argTys[0], recv.elem, span);
      return { id: "arr.push", ret: TY_NULL };
    }
    if (method === "pop") return { id: "arr.pop", ret: makeOptionTy(recv.elem) };
    if (method === "get") {
      if (argTys[0]) solver.constrain(argTys[0], TY_NUMBER, span);
      return { id: "arr.get", ret: makeOptionTy(recv.elem) };
    }
    if (method === "set") {
      if (argTys[0]) solver.constrain(argTys[0], TY_NUMBER, span);
      if (argTys[1]) solver.constrain(argTys[1], recv.elem, span);
      return { id: "arr.set", ret: makeResultTy(TY_NULL, makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)) };
    }
    if (method === "freeze") {
      return { id: "arr.freeze", ret: makeReadonlyArrayTy(recv.elem) };
    }
    if (method === "map" && argTys[0]) {
      const b = solver.freshVar();
      solver.constrain(argTys[0], { kind: "fn", params: [recv.elem], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: b }, span);
      const fr = solver.resolvePositive(argTys[0]);
      if (fr.kind === "fn") for (const e of fr.effects.fixed) ctx.effects.add(e);
      if (rawArgs[0]?.kind === "ident" && ctx.paramFnNames.has(rawArgs[0].name)) ctx.isEffectPolymorphic = true;
      return { id: "iter.map", ret: makeArrayTy(b) };
    }
    if (method === "filter" && argTys[0]) {
      solver.constrain(argTys[0], { kind: "fn", params: [recv.elem], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: TY_BOOLEAN }, span);
      const fr = solver.resolvePositive(argTys[0]);
      if (fr.kind === "fn") for (const e of fr.effects.fixed) ctx.effects.add(e);
      if (rawArgs[0]?.kind === "ident" && ctx.paramFnNames.has(rawArgs[0].name)) ctx.isEffectPolymorphic = true;
      return { id: "iter.filter", ret: makeArrayTy(recv.elem) };
    }
    if (method === "reduce") {
      if (argTys.length !== 2) {
        report("E_ARITY", `Method 'reduce' expects 2 arguments (init, reducer), got ${argTys.length}`, span);
        return { id: "iter.reduce", ret: TY_TOP };
      }
      const accVar = solver.freshVar();
      solver.constrain(argTys[0], accVar, span);
      solver.constrain(argTys[1], { kind: "fn", params: [accVar, recv.elem], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: accVar }, span);
      const fr = solver.resolvePositive(argTys[1]);
      if (fr.kind === "fn") for (const e of fr.effects.fixed) ctx.effects.add(e);
      if (rawArgs[1]?.kind === "ident" && ctx.paramFnNames.has(rawArgs[1].name)) ctx.isEffectPolymorphic = true;
      return { id: "iter.reduce", ret: accVar };
    }
  }

  // ReadonlyArray methods (covariant, immutable VERIFICATION_SPEC §4.3)
  if (recv.kind === "readonly_array") {
    if (method === "len") return { id: "roarr.len", ret: TY_NUMBER };
    if (method === "get") {
      if (argTys[0]) solver.constrain(argTys[0], TY_NUMBER, span);
      return { id: "roarr.get", ret: makeOptionTy(recv.elem) };
    }
  }

  // Range methods (§3.4)
  if (recv.kind === "struct" && recv.name === "Range") {
    if (method === "len") return { id: "range.len", ret: TY_NUMBER };
  }

  // Iterable[T] built-in & derived methods (`iter`, `to_array`, `map`, `filter`, `reduce`) (§3.4)
  const iterElem = tryIterableElem(recv);
  if (iterElem) {
    if (method === "iter") {
      return {
        id: "iter.iter",
        ret: { kind: "fn", params: [], effects: makeEffectSet(), ret: makeOptionTy(iterElem) },
      };
    }
    if (method === "to_array") {
      return { id: "iter.to_array", ret: makeArrayTy(iterElem) };
    }
    if (method === "map" && argTys[0]) {
      const b = solver.freshVar();
      solver.constrain(argTys[0], { kind: "fn", params: [iterElem], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: b }, span);
      const fr = solver.resolvePositive(argTys[0]);
      if (fr.kind === "fn") for (const e of fr.effects.fixed) ctx.effects.add(e);
      if (rawArgs[0]?.kind === "ident" && ctx.paramFnNames.has(rawArgs[0].name)) ctx.isEffectPolymorphic = true;
      return { id: "iter.map", ret: makeArrayTy(b) };
    }
    if (method === "filter" && argTys[0]) {
      solver.constrain(argTys[0], { kind: "fn", params: [iterElem], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: TY_BOOLEAN }, span);
      const fr = solver.resolvePositive(argTys[0]);
      if (fr.kind === "fn") for (const e of fr.effects.fixed) ctx.effects.add(e);
      if (rawArgs[0]?.kind === "ident" && ctx.paramFnNames.has(rawArgs[0].name)) ctx.isEffectPolymorphic = true;
      return { id: "iter.filter", ret: makeArrayTy(iterElem) };
    }
    if (method === "reduce") {
      if (argTys.length !== 2) {
        report("E_ARITY", `Method 'reduce' expects 2 arguments (init, reducer), got ${argTys.length}`, span);
        return { id: "iter.reduce", ret: TY_TOP };
      }
      const accVar = solver.freshVar();
      solver.constrain(argTys[0], accVar, span);
      solver.constrain(argTys[1], { kind: "fn", params: [accVar, iterElem], effects: makeEffectSet([], [solver.freshEffectVar()]), ret: accVar }, span);
      const fr = solver.resolvePositive(argTys[1]);
      if (fr.kind === "fn") for (const e of fr.effects.fixed) ctx.effects.add(e);
      if (rawArgs[1]?.kind === "ident" && ctx.paramFnNames.has(rawArgs[1].name)) ctx.isEffectPolymorphic = true;
      return { id: "iter.reduce", ret: accVar };
    }
  }

  // Option / Result helper methods
  if (recv.kind === "enum" && recv.name === "Option") {
    if (method === "is_some" || method === "is_none") return { id: `opt.${method}`, ret: TY_BOOLEAN };
    if (method === "unwrap_or" && argTys[0]) {
      const t = recv.typeArgs[0] ?? solver.freshVar();
      solver.constrain(argTys[0], t, span);
      return { id: "opt.unwrap_or", ret: t };
    }
  }
  if (recv.kind === "enum" && recv.name === "Result") {
    if (method === "is_ok" || method === "is_err") return { id: `res.${method}`, ret: TY_BOOLEAN };
    if (method === "unwrap_or" && argTys[0]) {
      const t = recv.typeArgs[0] ?? solver.freshVar();
      solver.constrain(argTys[0], t, span);
      return { id: "res.unwrap_or", ret: t };
    }
  }

  // Map / Set methods
  if (recv.kind === "struct" && recv.name === "Map") {
    const k = recv.typeArgs[0] ?? TY_TOP;
    const v = recv.typeArgs[1] ?? TY_TOP;
    if (method === "get") {
      if (argTys[0]) solver.constrain(argTys[0], k, span);
      return { id: "map.get", ret: makeOptionTy(v) };
    }
    if (method === "set") {
      if (argTys[0]) solver.constrain(argTys[0], k, span);
      if (argTys[1]) solver.constrain(argTys[1], v, span);
      return { id: "map.set", ret: TY_NULL };
    }
    if (method === "has") {
      if (argTys[0]) solver.constrain(argTys[0], k, span);
      return { id: "map.has", ret: TY_BOOLEAN };
    }
    if (method === "len") return { id: "map.len", ret: TY_NUMBER };
  }
  if (recv.kind === "struct" && recv.name === "Set") {
    const t = recv.typeArgs[0] ?? TY_TOP;
    if (method === "add") {
      if (argTys[0]) solver.constrain(argTys[0], t, span);
      return { id: "set.add", ret: TY_NULL };
    }
    if (method === "has") {
      if (argTys[0]) solver.constrain(argTys[0], t, span);
      return { id: "set.has", ret: TY_BOOLEAN };
    }
    if (method === "len") return { id: "set.len", ret: TY_NUMBER };
  }

  // TypeInfo reflection methods (§7.2)
  if (recv.kind === "struct" && recv.name === "TypeInfo") {
    if (method === "construct") {
      return {
        id: "reflect.construct",
        ret: makeResultTy(TY_TOP, makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)),
      };
    }
  }

  return undefined;
}

function makeRangeTy(): Ty {
  return {
    kind: "struct",
    name: "Range",
    typeArgs: [],
    fields: new Map<string, Ty>([
      ["start", TY_NUMBER],
      ["end", TY_NUMBER],
      ["step", TY_NUMBER],
    ]),
  };
}

function makeFieldInfoTy(): Ty {
  return {
    kind: "struct",
    name: "FieldInfo",
    typeArgs: [],
    fields: new Map(),
  };
}

function makeVariantInfoTy(): Ty {
  return {
    kind: "struct",
    name: "VariantInfo",
    typeArgs: [],
    fields: new Map(),
  };
}

function makeCtorInfoTy(): Ty {
  return {
    kind: "struct",
    name: "ConstructorInfo",
    typeArgs: [],
    fields: new Map<string, Ty>([
      ["name", TY_STRING],
      [
        "construct",
        {
          kind: "fn",
          params: [makeArrayTy(TY_TOP)],
          effects: makeEffectSet(),
          ret: makeResultTy(TY_TOP, makeMutRecordTy({ code: TY_STRING, message: TY_STRING }, true)),
        },
      ],
    ]),
  };
}

function makeEnumInfoTy(): Ty {
  return makeMutRecordTy(
    {
      tag: TY_STRING,
      payload_kind: TY_STRING,
      values: makeArrayTy(TY_TOP),
      fields: makeArrayTy({ kind: "tuple", elems: [TY_STRING, TY_TOP] }),
    },
    false
  );
}

function makeTypeInfoTy(): Ty {
  return {
    kind: "struct",
    name: "TypeInfo",
    typeArgs: [],
    fields: new Map(),
  };
}

function typeAstMentionsAny(t: TypeAst, tpSet: Set<string>): boolean {
  switch (t.kind) {
    case "t_prim":
      return false;
    case "t_named":
      return tpSet.has(t.name) || t.typeArgs.some((a) => typeAstMentionsAny(a, tpSet));
    case "t_array":
    case "t_readonly_array":
      return typeAstMentionsAny(t.elem, tpSet);
    case "t_tuple":
      return t.elems.some((e) => typeAstMentionsAny(e, tpSet));
    case "t_union":
      return t.members.some((m) => typeAstMentionsAny(m, tpSet));
    case "t_intersection":
      return t.members.some((m) => typeAstMentionsAny(m, tpSet));
    case "t_record":
      return t.fields.some((f) => typeAstMentionsAny(f.type, tpSet));
    case "t_fn":
      return t.params.some((p) => typeAstMentionsAny(p, tpSet)) || typeAstMentionsAny(t.ret, tpSet);
  }
}

/**
 * Computes which generic top-level functions require runtime `TypeDescriptor` / `descId`
 * arguments (transitively) because their body uses a type parameter in a reified position
 * (`meta[T]`, `materialize[T]`, `from_js[T]`, `is T`, `x: T`, `to[T]`, `try_to[T]`,
 * `Map[K, V]`, `Set[T]`, or calling another reified generic function).
 */
export function collectReifiedGenericFns(checked: CheckedProgram): Map<string, string[]> {
  const reified = new Map<string, string[]>();

  const patUsesReified = (pat: Pattern, tpSet: Set<string>): boolean => {
    switch (pat.kind) {
      case "pat_ident":
        return Boolean(pat.type && typeAstMentionsAny(pat.type, tpSet));
      case "pat_tuple":
        return pat.elems.some((e) => patUsesReified(e, tpSet));
      case "pat_record":
        return pat.fields.some((f) => patUsesReified(f.pattern, tpSet));
      case "pat_variant":
        return Boolean(
          pat.args?.some((a) => patUsesReified(a, tpSet)) ||
            pat.fields?.some((f) => patUsesReified(f.pattern, tpSet))
        );
      case "pat_or":
        return pat.patterns.some((p) => patUsesReified(p, tpSet));
      default:
        return false;
    }
  };

  const exprUsesReified = (e: Expr, tpSet: Set<string>): boolean => {
    switch (e.kind) {
      case "call": {
        if (e.callee.kind === "ident") {
          const n = e.callee.name;
          if (
            (n === "meta" || n === "materialize" || n === "from_js" || n === "Map" || n === "Set" || reified.has(n)) &&
            e.typeArgs?.some((ta) => typeAstMentionsAny(ta, tpSet))
          ) {
            return true;
          }
        }
        return exprUsesReified(e.callee, tpSet) || e.args.some((a) => exprUsesReified(a, tpSet));
      }
      case "method_call": {
        if ((e.method === "to" || e.method === "try_to") && e.typeArgs?.some((ta) => typeAstMentionsAny(ta, tpSet))) {
          return true;
        }
        return exprUsesReified(e.object, tpSet) || e.args.some((a) => exprUsesReified(a, tpSet));
      }
      case "is_expr":
        return typeAstMentionsAny(e.type, tpSet) || exprUsesReified(e.expr, tpSet);
      case "block":
        return blockUsesReified(e, tpSet);
      case "if_expr":
        return (
          exprUsesReified(e.cond, tpSet) ||
          blockUsesReified(e.thenBranch, tpSet) ||
          Boolean(e.elseBranch && (e.elseBranch.kind === "block" ? blockUsesReified(e.elseBranch, tpSet) : exprUsesReified(e.elseBranch, tpSet)))
        );
      case "match_expr":
        return (
          exprUsesReified(e.scrutinee, tpSet) ||
          e.arms.some(
            (a) =>
              patUsesReified(a.pattern, tpSet) ||
              Boolean(a.guard && exprUsesReified(a.guard, tpSet)) ||
              exprUsesReified(a.body, tpSet)
          )
        );
      case "loop_expr":
        return blockUsesReified(e.body, tpSet);
      case "while_expr":
        return exprUsesReified(e.cond, tpSet) || blockUsesReified(e.body, tpSet);
      case "for_expr":
        return exprUsesReified(e.iter, tpSet) || blockUsesReified(e.body, tpSet);
      case "with_effects":
        return (
          e.handlers.some((h) => exprUsesReified(h.handlerExpr, tpSet)) ||
          blockUsesReified(e.body, tpSet)
        );
      case "lambda":
        return exprUsesReified(e.body, tpSet);
      case "binary":
        return exprUsesReified(e.left, tpSet) || exprUsesReified(e.right, tpSet);
      case "pipe":
        return exprUsesReified(e.left, tpSet) || exprUsesReified(e.right, tpSet);
      case "unary":
        return exprUsesReified(e.operand, tpSet);
      case "field":
        return exprUsesReified(e.object, tpSet);
      case "try_prop":
        return exprUsesReified(e.expr, tpSet);
      case "index":
        return exprUsesReified(e.object, tpSet) || exprUsesReified(e.index, tpSet);
      case "array_lit":
      case "tuple_lit":
        return e.elems.some((el) => exprUsesReified(el, tpSet));
      case "record_lit":
        return e.fields.some((f) => exprUsesReified(f.value, tpSet));
      case "struct_lit":
        return Boolean(e.base && exprUsesReified(e.base, tpSet)) || e.fields.some((f) => exprUsesReified(f.value, tpSet));
      case "quantifier":
        return exprUsesReified(e.domain, tpSet) || exprUsesReified(e.body, tpSet);
      case "template_str":
        return e.parts.some((p) => p.kind === "expr" && exprUsesReified(p.expr, tpSet));
      case "return_expr":
        return Boolean(e.value && exprUsesReified(e.value, tpSet));
      default:
        return false;
    }
  };

  const blockUsesReified = (b: BlockExpr, tpSet: Set<string>): boolean => {
    for (const s of b.stmts) {
      if (s.kind === "let_stmt" && exprUsesReified(s.init, tpSet)) return true;
      if (s.kind === "assign_stmt") {
        if (exprUsesReified(s.value, tpSet)) return true;
        if (s.target.kind === "lv_field" && exprUsesReified(s.target.object, tpSet)) return true;
        if (s.target.kind === "lv_index" && (exprUsesReified(s.target.object, tpSet) || exprUsesReified(s.target.index, tpSet))) return true;
      }
      if (s.kind === "expr_stmt" && exprUsesReified(s.expr, tpSet)) return true;
    }
    return Boolean(b.tail && exprUsesReified(b.tail, tpSet));
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, fnInfo] of checked.functions) {
      if (reified.has(name) || fnInfo.typeParams.length === 0 || !fnInfo.decl) continue;
      const tpSet = new Set(fnInfo.typeParams);
      if (blockUsesReified(fnInfo.decl.body, tpSet)) {
        reified.set(name, [...fnInfo.typeParams]);
        changed = true;
      }
    }
  }
  return reified;
}
