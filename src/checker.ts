import { SignatureCatalog, jsonSchemaToSplType } from "./catalog.js";
import { sortKeysCodePoint } from "./canonical.js";
import {
  BlockStmt,
  Expr,
  FnDecl,
  JsonSchema,
  ProgramAst,
  RecordField,
  Span,
  SplCompileError,
  SplDiagnostic,
  SplType,
  Stmt,
  T_BOOL,
  T_ERROR,
  T_ERROR_RECORD,
  T_FLOAT,
  T_FS_STAT,
  T_INT,
  T_JSON,
  T_NULL,
  T_SHELL_RESULT,
  T_STRING,
  T_VOID,
  T_WEB_FETCH_RESPONSE,
  T_WEB_SEARCH_RESULT,
  TypeAst,
  canonicalTypeString,
  findTaggedUnionDiscriminator,
  isAssignable,
  makeFnType,
  makeList,
  makeMap,
  makeNullable,
  makeRecord,
  makeStrUnion,
  makeTaggedUnion,
  splTypeToJsonSchema,
  typesEqual,
} from "./types.js";

export type BindingKind =
  | { kind: "local"; slot: number; mutable: boolean; type: SplType }
  | { kind: "input"; index: number; type: SplType }
  | { kind: "state"; index: number; type: SplType };

export interface ExprMeta {
  type: SplType;
  resolvedBinding?: BindingKind;
  builtinId?: string;
  fnName?: string;
  schema?: JsonSchema;
  decideOptions?: string[];
  decideHasOpts?: boolean;
  isMapLiteral?: boolean;
  castKind?: "i2f" | "f2i" | "json" | "noop";
  lambdaParamSlots?: number[];
}

export interface StmtMeta {
  localSlot?: number;
  forIndexSlot?: number;
  forListSlot?: number;
  forItemSlot?: number;
  catchSlot?: number;
  assignRoot?: BindingKind;
  assignStepKinds?: Array<"field" | "list_index" | "map_index">;
  assignStepTypes?: SplType[];
  switchExhaustiveNoDefault?: boolean;
}

export interface CheckedInput {
  index: number;
  name: string;
  type: SplType;
  defaultExpr?: Expr;
}

export interface CheckedState {
  index: number;
  name: string;
  type: SplType;
  initExpr: Expr;
}

export interface CheckedFunction {
  name: string;
  isPub?: boolean;
  isAsync?: boolean;
  params: Array<{ name: string; type: SplType; slot: number }>;
  retType: SplType;
  body: BlockStmt;
  localsCount: number;
  localTypes: SplType[];
  capabilities?: string[];
}

export interface CheckedProgram {
  moduleName?: string;
  inputs: CheckedInput[];
  states: CheckedState[];
  functions: CheckedFunction[];
  capabilities: string[];
  exprMeta: Map<Expr, ExprMeta>;
  stmtMeta: Map<Stmt, StmtMeta>;
}

export interface CheckProgramOptions {
  /**
   * Optional per-function capability catalog overrides (keyed by function name in the AST,
   * e.g. mangled sibling/dependency function names or `"main"`). Functions without an entry
   * fall back to the default `catalog` passed to `checkProgram`.
   */
  fnCatalogs?: Map<string, SignatureCatalog>;
}

const RESERVED_BUILTIN_NS = new Set(["str", "list", "map", "math", "json", "seq", "rec", "sys"]);
const EFFECT_NS = new Set(["model", "web", "fs", "shell", "tool", "mcp"]);

export function checkProgram(
  ast: ProgramAst,
  catalog: SignatureCatalog,
  opts?: CheckProgramOptions
): CheckedProgram {
  const checker = new Checker(ast, catalog, opts?.fnCatalogs);
  return checker.run();
}

class Scope {
  readonly vars = new Map<string, BindingKind>();
  readonly narrowed = new Map<string, SplType>();

  constructor(public readonly parent?: Scope) {}

  lookup(name: string): BindingKind | undefined {
    const v = this.vars.get(name);
    if (v) return v;
    return this.parent?.lookup(name);
  }

  lookupNarrowed(name: string): SplType | undefined {
    const n = this.narrowed.get(name);
    if (n) return n;
    return this.parent?.lookupNarrowed(name);
  }
}

class Checker {
  private diagnostics: SplDiagnostic[] = [];
  private typeAliases = new Map<string, TypeAst>();
  private resolvedAliases = new Map<string, SplType>();
  private resolvingAliases = new Set<string>();

  private inputs = new Map<string, CheckedInput>();
  private states = new Map<string, CheckedState>();
  private fnSigs = new Map<string, { params: SplType[]; retType: SplType; isAsync: boolean; decl: FnDecl }>();
  private capabilities = new Set<string>();
  private currentFnCapabilities = new Set<string>();
  private activeCatalog: SignatureCatalog;

  private exprMeta = new Map<Expr, ExprMeta>();
  private stmtMeta = new Map<Stmt, StmtMeta>();

  private currentFnRetType: SplType = T_VOID;
  private currentFnIsAsync = false;
  private inAwaitExpr = false;
  private currentLocalTypes: SplType[] = [];
  private loopDepth = 0;
  private pureMode = false;

  private recordCapability(cap: string): void {
    this.capabilities.add(cap);
    this.currentFnCapabilities.add(cap);
  }

  private allocLocalSlot(type: SplType): number {
    const slot = this.currentLocalTypes.length;
    this.currentLocalTypes.push(type);
    return slot;
  }

  constructor(
    private readonly ast: ProgramAst,
    private readonly catalog: SignatureCatalog,
    private readonly fnCatalogs?: Map<string, SignatureCatalog>
  ) {
    this.activeCatalog = catalog;
  }

  private err(code: string, message: string, span?: Span, expected?: string, found?: string): void {
    this.diagnostics.push({ code, message, span, expected, found });
  }

  run(): CheckedProgram {
    // 0. Reject unresolved `use` imports when checked standalone (must be linked via spl.toml)
    for (const u of this.ast.uses ?? []) {
      this.err(
        "E_UNRESOLVED_IMPORT",
        `Unresolved 'use ${u.modulePath.join("::")}' import; link dependencies using spl.toml`,
        u.span
      );
    }

    // 1. Register type aliases
    for (const td of this.ast.types) {
      if (this.typeAliases.has(td.name)) {
        this.err("E_DUPLICATE_TYPE", `Duplicate type alias '${td.name}'`, td.span);
      } else {
        this.typeAliases.set(td.name, td.typeAst);
      }
    }
    for (const td of this.ast.types) {
      this.resolveNamedType(td.name, td.span);
    }

    // 2. Register inputs
    const checkedInputs: CheckedInput[] = [];
    for (const inp of this.ast.inputs) {
      if (this.inputs.has(inp.name)) {
        this.err("E_DUPLICATE_INPUT", `Duplicate input '${inp.name}'`, inp.span);
        continue;
      }
      const type = this.resolveTypeAst(inp.typeAst);
      if (type.kind === "void") {
        this.err("E_INVALID_TYPE", "Input cannot have type void", inp.span);
      }
      const ci: CheckedInput = { index: checkedInputs.length, name: inp.name, type, defaultExpr: inp.defaultExpr };
      this.inputs.set(inp.name, ci);
      checkedInputs.push(ci);
    }

    // 3. Register states
    const checkedStates: CheckedState[] = [];
    for (const st of this.ast.states) {
      if (this.states.has(st.name) || this.inputs.has(st.name)) {
        this.err("E_DUPLICATE_STATE", `Duplicate top-level binding '${st.name}'`, st.span);
        continue;
      }
      const type = this.resolveTypeAst(st.typeAst);
      if (type.kind === "void") {
        this.err("E_INVALID_TYPE", "State cannot have type void", st.span);
      }
      const cs: CheckedState = { index: checkedStates.length, name: st.name, type, initExpr: st.initExpr };
      this.states.set(st.name, cs);
      checkedStates.push(cs);
    }

    // 4. Normalize entry point (§3.3) or verify named module
    const allFns: FnDecl[] = [...this.ast.functions];
    const isNamedModule = this.ast.moduleName !== undefined;
    const hasMain = allFns.some((f) => f.name === "main");
    const hasTopStmts = this.ast.topStmts.length > 0;

    if (isNamedModule) {
      if (hasTopStmts) {
        this.err(
          "E_MODULE_TOP_STMTS",
          `Named module '${this.ast.moduleName}' cannot contain top-level statements; define functions instead`,
          this.ast.topStmts[0].span
        );
      }
      if (allFns.length === 0) {
        this.err(
          "E_MISSING_ENTRY",
          `Named module '${this.ast.moduleName}' must define at least one function`,
          this.ast.span
        );
      }
    } else if (hasMain && hasTopStmts) {
      this.err(
        "E_DUPLICATE_ENTRY",
        "Program cannot declare both fn main and top-level executable statements",
        this.ast.topStmts[0].span
      );
    } else if (!hasMain && !hasTopStmts) {
      this.err("E_MISSING_ENTRY", "Program must define fn main or top-level statements", this.ast.span);
    }

    let syntheticMainBody: BlockStmt | null = null;
    if (!isNamedModule && !hasMain && hasTopStmts) {
      syntheticMainBody = {
        kind: "block",
        stmts: this.ast.topStmts,
        span: this.ast.span,
      };
    }

    // 5. Register function signatures
    for (const fn of allFns) {
      if (this.fnSigs.has(fn.name)) {
        this.err("E_DUPLICATE_FN", `Duplicate function '${fn.name}'`, fn.span);
        continue;
      }
      const params = fn.params.map((p) => {
        const pt = this.resolveTypeAst(p.typeAst);
        if (pt.kind === "void") this.err("E_INVALID_TYPE", `Parameter '${p.name}' cannot be void`, p.span);
        return pt;
      });
      const retType = this.resolveTypeAst(fn.retTypeAst);
      if (fn.name === "main" && params.length > 0) {
        this.err("E_MAIN_SIGNATURE", "fn main must take 0 parameters (use `input` declarations)", fn.span);
      }
      this.fnSigs.set(fn.name, { params, retType, isAsync: Boolean(fn.isAsync), decl: fn });
    }

    // 6. Check pure input defaults & state initializers
    const emptyScope = new Scope();
    for (const ci of checkedInputs) {
      if (ci.defaultExpr) {
        this.pureMode = true;
        const dt = this.checkExpr(ci.defaultExpr, emptyScope, ci.type);
        this.pureMode = false;
        if (!isAssignable(dt, ci.type)) {
          this.err(
            "E_TYPE_MISMATCH",
            `Default value for input '${ci.name}' has incompatible type`,
            ci.defaultExpr.span,
            canonicalTypeString(ci.type),
            canonicalTypeString(dt)
          );
        }
      }
    }
    for (const cs of checkedStates) {
      this.pureMode = true;
      const it = this.checkExpr(cs.initExpr, emptyScope, cs.type);
      this.pureMode = false;
      if (!isAssignable(it, cs.type)) {
        this.err(
          "E_TYPE_MISMATCH",
          `Initial value for state '${cs.name}' has incompatible type`,
          cs.initExpr.span,
          canonicalTypeString(cs.type),
          canonicalTypeString(it)
        );
      }
    }

    // 7. Check all declared functions
    const checkedFunctions: CheckedFunction[] = [];
    for (const fn of allFns) {
      const sig = this.fnSigs.get(fn.name);
      if (!sig) continue;
      checkedFunctions.push(this.checkFunction(fn, sig.params, sig.retType));
    }

    // 8. Check synthetic main if script-shorthand
    if (syntheticMainBody) {
      checkedFunctions.push(this.checkSyntheticMain(syntheticMainBody));
    }

    if (this.diagnostics.length > 0) {
      throw new SplCompileError(this.diagnostics);
    }

    return {
      ...(this.ast.moduleName !== undefined ? { moduleName: this.ast.moduleName } : {}),
      inputs: checkedInputs,
      states: checkedStates,
      functions: checkedFunctions,
      capabilities: sortKeysCodePoint(this.capabilities),
      exprMeta: this.exprMeta,
      stmtMeta: this.stmtMeta,
    };
  }

  private resolveNamedType(name: string, span: Span): SplType {
    const cached = this.resolvedAliases.get(name);
    if (cached) return cached;
    if (this.resolvingAliases.has(name)) {
      this.err("E_RECURSIVE_TYPE", `Recursive type alias '${name}' is forbidden in SPL v5`, span);
      return T_JSON;
    }
    const ast = this.typeAliases.get(name);
    if (!ast) {
      this.err("E_UNKNOWN_TYPE", `Unknown type '${name}'`, span);
      return T_JSON;
    }
    this.resolvingAliases.add(name);
    const resolved = this.resolveTypeAst(ast);
    this.resolvingAliases.delete(name);
    this.resolvedAliases.set(name, resolved);
    return resolved;
  }

  private resolveTypeAst(ast: TypeAst, opts?: { allowSingleStrLit?: boolean }): SplType {
    switch (ast.kind) {
      case "t_prim":
        switch (ast.name) {
          case "null":
            return T_NULL;
          case "bool":
            return T_BOOL;
          case "int":
            return T_INT;
          case "float":
            return T_FLOAT;
          case "string":
            return T_STRING;
          case "json":
            return T_JSON;
          case "void":
            return T_VOID;
          case "Error":
            return T_ERROR;
        }
      case "t_named":
        return this.resolveNamedType(ast.name, ast.span);
      case "t_str_lit":
        if (opts?.allowSingleStrLit) {
          return makeStrUnion([ast.value]);
        }
        this.err(
          "E_INVALID_UNION",
          "Standalone string literal type requires a closed union of at least 2 distinct string literals",
          ast.span
        );
        return T_STRING;
      case "t_list": {
        const elem = this.resolveTypeAst(ast.elem);
        if (elem.kind === "void") this.err("E_INVALID_TYPE", "list<void> is not valid", ast.span);
        return makeList(elem);
      }
      case "t_map": {
        const val = this.resolveTypeAst(ast.value);
        if (val.kind === "void") this.err("E_INVALID_TYPE", "map<string, void> is not valid", ast.span);
        return makeMap(val);
      }
      case "t_record": {
        const seen = new Set<string>();
        const fields: RecordField[] = [];
        for (const f of ast.fields) {
          if (seen.has(f.name)) {
            this.err("E_DUPLICATE_FIELD", `Duplicate record field '${f.name}'`, f.span);
            continue;
          }
          seen.add(f.name);
          const ft = this.resolveTypeAst(f.type, { allowSingleStrLit: true });
          if (ft.kind === "void") this.err("E_INVALID_TYPE", `Record field '${f.name}' cannot be void`, f.span);
          fields.push(f.optional ? { name: f.name, type: ft, optional: true } : { name: f.name, type: ft });
        }
        return makeRecord(fields);
      }
      case "t_nullable": {
        const inner = this.resolveTypeAst(ast.inner, opts);
        if (inner.kind === "void") {
          this.err("E_INVALID_TYPE", "void? is not valid", ast.span);
          return T_VOID;
        }
        return makeNullable(inner);
      }
      case "t_union": {
        // Closed string literal unions, T | null, or discriminated tagged record unions
        let hasNull = false;
        const strLits: string[] = [];
        const otherTypes: TypeAst[] = [];

        for (const m of ast.members) {
          if (m.kind === "t_prim" && m.name === "null") {
            hasNull = true;
          } else if (m.kind === "t_str_lit") {
            strLits.push(m.value);
          } else if (m.kind === "t_nullable" && m.inner.kind === "t_str_lit") {
            hasNull = true;
            strLits.push(m.inner.value);
          } else if (m.kind === "t_nullable") {
            hasNull = true;
            otherTypes.push(m.inner);
          } else {
            otherTypes.push(m);
          }
        }

        if (otherTypes.length === 0 && strLits.length > 0) {
          const uniq = Array.from(new Set(strLits));
          if (uniq.length < 2 && !opts?.allowSingleStrLit) {
            this.err("E_INVALID_UNION", "String literal union must have at least 2 distinct literals", ast.span);
            return hasNull ? makeNullable(T_STRING) : T_STRING;
          }
          const u = makeStrUnion(uniq);
          return hasNull ? makeNullable(u) : u;
        }
        if (strLits.length === 0 && hasNull && otherTypes.length === 1) {
          const inner = this.resolveTypeAst(otherTypes[0], opts);
          return makeNullable(inner);
        }
        if (strLits.length === 0 && otherTypes.length >= 2) {
          const records: Array<Extract<SplType, { kind: "record" }>> = [];
          let allRecs = true;
          for (const ot of otherTypes) {
            const rt = this.resolveTypeAst(ot);
            if (rt.kind === "record") {
              records.push(rt);
            } else if (rt.kind === "tagged_union") {
              for (const v of rt.variants) records.push(v.record);
            } else {
              allRecs = false;
              break;
            }
          }
          if (allRecs && records.length >= 2) {
            const tu = findTaggedUnionDiscriminator(records);
            if (tu) {
              return hasNull ? makeNullable(tu) : tu;
            }
            this.err(
              "E_INVALID_UNION",
              "Record union must share a common required discriminator field with disjoint string literal tags",
              ast.span
            );
            return T_JSON;
          }
        }
        this.err(
          "E_INVALID_UNION",
          "General union types are not supported in SPL v5; only closed string literal unions, tagged record unions, or T | null are allowed",
          ast.span
        );
        return T_JSON;
      }
    }
  }

  private createModuleScope(): Scope {
    const scope = new Scope();
    for (const [name, inp] of this.inputs) {
      scope.vars.set(name, { kind: "input", index: inp.index, type: inp.type });
    }
    for (const [name, st] of this.states) {
      scope.vars.set(name, { kind: "state", index: st.index, type: st.type });
    }
    return scope;
  }

  private checkFunction(fn: FnDecl, paramTypes: SplType[], retType: SplType): CheckedFunction {
    const prevCatalog = this.activeCatalog;
    this.activeCatalog = this.fnCatalogs?.get(fn.name) ?? this.catalog;
    this.currentFnCapabilities = new Set<string>();
    try {
      const modScope = this.createModuleScope();
      const fnScope = new Scope(modScope);
      this.currentLocalTypes = [];
      this.currentFnRetType = retType;
      this.currentFnIsAsync = Boolean(fn.isAsync);
      this.inAwaitExpr = false;
      this.loopDepth = 0;

      const checkedParams: Array<{ name: string; type: SplType; slot: number }> = [];
      for (let i = 0; i < fn.params.length; i++) {
        const p = fn.params[i];
        if (fnScope.vars.has(p.name)) {
          this.err("E_DUPLICATE_BINDING", `Duplicate parameter '${p.name}'`, p.span);
          continue;
        }
        const slot = this.allocLocalSlot(paramTypes[i]);
        fnScope.vars.set(p.name, { kind: "local", slot, mutable: false, type: paramTypes[i] });
        checkedParams.push({ name: p.name, type: paramTypes[i], slot });
      }

      const alwaysReturns = this.checkBlock(fn.body, fnScope, false);
      if (retType.kind !== "void" && !alwaysReturns) {
        this.err(
          "E_MISSING_RETURN",
          `Function '${fn.name}' must return a value of type '${canonicalTypeString(retType)}' on all paths`,
          fn.span
        );
      }

      return {
        name: fn.name,
        ...(fn.isPub ? { isPub: true } : {}),
        ...(fn.isAsync ? { isAsync: true } : {}),
        params: checkedParams,
        retType,
        body: fn.body,
        localsCount: this.currentLocalTypes.length,
        localTypes: [...this.currentLocalTypes],
        capabilities: sortKeysCodePoint(this.currentFnCapabilities),
      };
    } finally {
      this.activeCatalog = prevCatalog;
    }
  }

  private checkSyntheticMain(body: BlockStmt): CheckedFunction {
    const prevCatalog = this.activeCatalog;
    this.activeCatalog = this.fnCatalogs?.get("main") ?? this.catalog;
    this.currentFnCapabilities = new Set<string>();
    try {
      const modScope = this.createModuleScope();
      const fnScope = new Scope(modScope);
      this.currentLocalTypes = [];
      this.currentFnIsAsync = true;
      this.inAwaitExpr = false;
      this.loopDepth = 0;

      // Infer unified return type from top-level return statements
      const inferredReturns: SplType[] = [];
      this.currentFnRetType = T_JSON; // sentinel while collecting returns? Better: two-pass or infer directly!
      // Collect return types cleanly by tracking a collector array:
      this.syntheticReturnCollector = inferredReturns;
      this.checkBlock(body, fnScope, false);
      this.syntheticReturnCollector = null;

      let retType: SplType = T_VOID;
      if (inferredReturns.length > 0) {
        retType = inferredReturns[0];
        for (let i = 1; i < inferredReturns.length; i++) {
          const next = inferredReturns[i];
          if (typesEqual(retType, next)) continue;
          if (retType.kind === "null" && next.kind !== "void") {
            retType = makeNullable(next);
          } else if (next.kind === "null" && retType.kind !== "void") {
            retType = makeNullable(retType);
          } else if (isAssignable(next, retType)) {
            continue;
          } else if (isAssignable(retType, next)) {
            retType = next;
          } else {
            this.err(
              "E_TYPE_MISMATCH",
              "Incompatible return types in top-level statements",
              body.span,
              canonicalTypeString(retType),
              canonicalTypeString(next)
            );
          }
        }
      }

      return {
        name: "main",
        isAsync: true,
        params: [],
        retType,
        body,
        localsCount: this.currentLocalTypes.length,
        localTypes: [...this.currentLocalTypes],
        capabilities: sortKeysCodePoint(this.currentFnCapabilities),
      };
    } finally {
      this.activeCatalog = prevCatalog;
    }
  }

  private syntheticReturnCollector: SplType[] | null = null;

  private checkBlock(block: BlockStmt, parentScope: Scope, createChild = true): boolean {
    const scope = createChild ? new Scope(parentScope) : parentScope;
    let terminated = false;
    for (const stmt of block.stmts) {
      const stmtTerminates = this.checkStmt(stmt, scope);
      if (stmtTerminates) terminated = true;
    }
    return terminated;
  }

  private checkStmt(stmt: Stmt, scope: Scope): boolean {
    switch (stmt.kind) {
      case "let": {
        if (scope.vars.has(stmt.name)) {
          this.err("E_DUPLICATE_BINDING", `Variable '${stmt.name}' is already declared in this scope`, stmt.span);
        }
        const declaredType = stmt.typeAst ? this.resolveTypeAst(stmt.typeAst) : undefined;
        if (declaredType?.kind === "void") {
          this.err("E_INVALID_TYPE", "Cannot declare variable of type void", stmt.span);
        }
        const initType = this.checkExpr(stmt.init, scope, declaredType);
        if (initType.kind === "void") {
          this.err("E_INVALID_TYPE", "Cannot assign void expression to variable", stmt.init.span);
        }
        const finalType = declaredType ?? initType;
        if (declaredType && !this.isExprAssignable(stmt.init, initType, declaredType)) {
          this.err(
            "E_TYPE_MISMATCH",
            `Cannot initialize '${stmt.name}' of type '${canonicalTypeString(declaredType)}' with '${canonicalTypeString(initType)}'`,
            stmt.init.span,
            canonicalTypeString(declaredType),
            canonicalTypeString(initType)
          );
        }
        const slot = this.allocLocalSlot(finalType);
        scope.vars.set(stmt.name, { kind: "local", slot, mutable: stmt.mutable, type: finalType });
        this.stmtMeta.set(stmt, { localSlot: slot });
        return false;
      }

      case "assign": {
        const binding = scope.lookup(stmt.target.root);
        if (!binding) {
          this.err("E_UNDEFINED_VAR", `Undefined variable '${stmt.target.root}'`, stmt.target.span);
          this.checkExpr(stmt.value, scope);
          return false;
        }
        if (binding.kind === "input") {
          this.err("E_IMMUTABLE_BINDING", `Cannot assign to immutable input '${stmt.target.root}'`, stmt.target.span);
        } else if (binding.kind === "local" && !binding.mutable) {
          this.err("E_IMMUTABLE_BINDING", `Cannot assign to immutable binding '${stmt.target.root}' (declare with 'let mut')`, stmt.target.span);
        }

        let curType = binding.type;
        const stepKinds: Array<"field" | "list_index" | "map_index"> = [];
        const stepTypes: SplType[] = [];
        for (const seg of stmt.target.segments) {
          if (seg.kind === "field") {
            stepKinds.push("field");
            if (curType.kind === "nullable") {
              this.err("E_NULLABLE_ACCESS", "Cannot mutate field on nullable value", seg.span);
              break;
            }
            if (curType.kind !== "record") {
              this.err("E_TYPE_MISMATCH", `Cannot access field '.${seg.name}' on type '${canonicalTypeString(curType)}'`, seg.span);
              break;
            }
            const field = curType.fields.find((f) => f.name === seg.name);
            if (!field) {
              this.err("E_UNKNOWN_FIELD", `Record has no field '${seg.name}'`, seg.span);
              break;
            }
            curType = field.type;
            stepTypes.push(curType);
          } else {
            const idxType = this.checkExpr(seg.index, scope);
            if (curType.kind === "nullable") {
              this.err("E_NULLABLE_ACCESS", "Cannot index nullable value", seg.span);
              stepKinds.push("list_index");
              break;
            }
            if (curType.kind === "list") {
              stepKinds.push("list_index");
              if (idxType.kind !== "int") {
                this.err("E_TYPE_MISMATCH", "List index must be int", seg.index.span, "int", canonicalTypeString(idxType));
              }
              curType = curType.elem;
              stepTypes.push(curType);
            } else if (curType.kind === "map") {
              stepKinds.push("map_index");
              if (idxType.kind !== "string" && idxType.kind !== "str_union") {
                this.err("E_TYPE_MISMATCH", "Map index must be string", seg.index.span, "string", canonicalTypeString(idxType));
              }
              curType = curType.value;
              stepTypes.push(curType);
            } else {
              stepKinds.push("list_index");
              this.err("E_TYPE_MISMATCH", `Type '${canonicalTypeString(curType)}' is not index-assignable`, seg.span);
              break;
            }
          }
        }

        const valType = this.checkExpr(stmt.value, scope, curType);
        if (!this.isExprAssignable(stmt.value, valType, curType)) {
          this.err(
            "E_TYPE_MISMATCH",
            `Cannot assign '${canonicalTypeString(valType)}' to '${canonicalTypeString(curType)}'`,
            stmt.value.span,
            canonicalTypeString(curType),
            canonicalTypeString(valType)
          );
        }
        this.stmtMeta.set(stmt, { assignRoot: binding, assignStepKinds: stepKinds, assignStepTypes: stepTypes });
        return false;
      }

      case "if": {
        const condType = this.checkExpr(stmt.cond, scope, T_BOOL);
        if (condType.kind !== "bool") {
          this.err("E_TYPE_MISMATCH", "if condition must be bool", stmt.cond.span, "bool", canonicalTypeString(condType));
        }

        // §4.4 Flow-sensitive nullability & tagged-union discriminator narrowing (including `and` / `or` compounds)
        const thenNullNarrows = this.collectAndNotNullChecks(stmt.cond, scope);
        const elseNullNarrows = this.collectOrIsNullChecks(stmt.cond, scope);
        const tagNarrow = this.extractTagCheck(stmt.cond, scope);
        const thenScope = new Scope(scope);
        const elseScope = new Scope(scope);
        for (const n of thenNullNarrows) {
          thenScope.narrowed.set(n.name, n.nonNullType);
        }
        for (const n of elseNullNarrows) {
          elseScope.narrowed.set(n.name, n.nonNullType);
        }
        if (tagNarrow) {
          if (tagNarrow.thenType) thenScope.narrowed.set(tagNarrow.name, tagNarrow.thenType);
          if (tagNarrow.elseType) elseScope.narrowed.set(tagNarrow.name, tagNarrow.elseType);
        }

        const thenTerm = this.checkBlock(stmt.thenBlock, thenScope, false);
        let elseTerm = false;
        if (stmt.elseBranch) {
          if (stmt.elseBranch.kind === "if") {
            elseTerm = this.checkStmt(stmt.elseBranch, elseScope);
          } else {
            elseTerm = this.checkBlock(stmt.elseBranch, elseScope, false);
          }
        } else {
          if (thenTerm) {
            // Early exit narrowing: `if x == null { return ...; }` or `if !ok or x == null { return ...; }`
            for (const n of elseNullNarrows) {
              scope.narrowed.set(n.name, n.nonNullType);
            }
          }
          if (tagNarrow && tagNarrow.elseType && thenTerm) {
            scope.narrowed.set(tagNarrow.name, tagNarrow.elseType);
          }
        }

        return thenTerm && elseTerm;
      }

      case "switch": {
        const discType = this.checkExpr(stmt.discriminant, scope);
        if (
          discType.kind !== "bool" &&
          discType.kind !== "int" &&
          discType.kind !== "string" &&
          discType.kind !== "str_union"
        ) {
          this.err(
            "E_TYPE_MISMATCH",
            `switch discriminant must be bool, int, string, or string literal union; got '${canonicalTypeString(discType)}'`,
            stmt.discriminant.span
          );
        }

        const switchTagTarget = this.extractSwitchTagTarget(stmt.discriminant, scope);

        const seen = new Set<string>();
        const coveredTags = new Set<string>();
        let allCasesTerminate = stmt.cases.length > 0;
        for (const c of stmt.cases) {
          const caseTags: string[] = [];
          for (const lit of c.literals) {
            const key = `${lit.kind}:${String(lit.value)}`;
            if (seen.has(key)) {
              this.err("E_DUPLICATE_CASE", `Duplicate switch case literal '${String(lit.value)}'`, lit.span);
            }
            seen.add(key);
            if (lit.kind === "string") {
              caseTags.push(lit.value);
              coveredTags.add(lit.value);
            }

            if (discType.kind === "bool" && lit.kind !== "bool") {
              this.err("E_TYPE_MISMATCH", "Expected bool case literal", lit.span, "bool", lit.kind);
            } else if (discType.kind === "int" && lit.kind !== "int") {
              this.err("E_TYPE_MISMATCH", "Expected int case literal", lit.span, "int", lit.kind);
            } else if (discType.kind === "string" && lit.kind !== "string") {
              this.err("E_TYPE_MISMATCH", "Expected string case literal", lit.span, "string", lit.kind);
            } else if (discType.kind === "str_union") {
              if (lit.kind !== "string" || !discType.literals.includes(lit.value)) {
                this.err(
                  "E_TYPE_MISMATCH",
                  `Case literal '${String(lit.value)}' is not a member of ${canonicalTypeString(discType)}`,
                  lit.span
                );
              }
            }
          }
          const caseScope = new Scope(scope);
          if (switchTagTarget && caseTags.length > 0) {
            const narrowed = this.narrowTaggedUnionByTags(switchTagTarget.union, caseTags);
            if (narrowed) caseScope.narrowed.set(switchTagTarget.name, narrowed);
          }
          const bodyTerm = this.checkBlock(c.body, caseScope, false);
          if (!bodyTerm) allCasesTerminate = false;
        }

        let defaultTerm = false;
        if (stmt.defaultBlock) {
          const defaultScope = new Scope(scope);
          if (switchTagTarget) {
            const remaining = switchTagTarget.union.variants
              .flatMap((v) => v.tags)
              .filter((t) => !coveredTags.has(t));
            const narrowed = this.narrowTaggedUnionByTags(switchTagTarget.union, remaining);
            if (narrowed) defaultScope.narrowed.set(switchTagTarget.name, narrowed);
          }
          defaultTerm = this.checkBlock(stmt.defaultBlock, defaultScope, false);
        }

        // §4.5 Exhaustiveness for bool and str_union
        let exhaustive = Boolean(stmt.defaultBlock);
        if (!exhaustive && discType.kind === "bool") {
          exhaustive = seen.has("bool:true") && seen.has("bool:false");
          if (!exhaustive) {
            this.err("E_NON_EXHAUSTIVE_SWITCH", "switch over bool must cover true and false or include default", stmt.span);
          }
        } else if (!exhaustive && discType.kind === "str_union") {
          const missing = discType.literals.filter((l) => !seen.has(`string:${l}`));
          exhaustive = missing.length === 0;
          if (!exhaustive) {
            this.err(
              "E_NON_EXHAUSTIVE_SWITCH",
              `Non-exhaustive switch over ${canonicalTypeString(discType)}; missing: ${missing.join(", ")}`,
              stmt.span
            );
          }
        }

        this.stmtMeta.set(stmt, { switchExhaustiveNoDefault: exhaustive && !stmt.defaultBlock });
        return exhaustive && allCasesTerminate && (stmt.defaultBlock ? defaultTerm : true);
      }

      case "while": {
        const condType = this.checkExpr(stmt.cond, scope, T_BOOL);
        if (condType.kind !== "bool") {
          this.err("E_TYPE_MISMATCH", "while condition must be bool", stmt.cond.span, "bool", canonicalTypeString(condType));
        }
        this.loopDepth++;
        this.checkBlock(stmt.body, scope, true);
        this.loopDepth--;
        return false;
      }

      case "loop": {
        this.loopDepth++;
        this.checkBlock(stmt.body, scope, true);
        this.loopDepth--;
        // An unconditional loop without a `break` targeting it never falls through
        return !this.blockHasDirectBreak(stmt.body);
      }

      case "for": {
        const iterType = this.checkExpr(stmt.iterable, scope);
        let elemType: SplType = T_JSON;
        if (iterType.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "for-in iterable must be list<T>", stmt.iterable.span, "list<T>", canonicalTypeString(iterType));
        } else {
          elemType = iterType.elem;
        }
        const forListSlot = this.allocLocalSlot(iterType.kind === "list" ? iterType : makeList(elemType));
        const forIndexSlot = this.allocLocalSlot(T_INT);
        const forItemSlot = this.allocLocalSlot(elemType);
        this.stmtMeta.set(stmt, { forListSlot, forIndexSlot, forItemSlot });

        const bodyScope = new Scope(scope);
        bodyScope.vars.set(stmt.itemName, { kind: "local", slot: forItemSlot, mutable: false, type: elemType });
        this.loopDepth++;
        this.checkBlock(stmt.body, bodyScope, false);
        this.loopDepth--;
        return false;
      }

      case "try": {
        const tryTerm = this.checkBlock(stmt.tryBlock, scope, true);
        const catchSlot = this.allocLocalSlot(T_ERROR);
        this.stmtMeta.set(stmt, { catchSlot });
        const catchScope = new Scope(scope);
        catchScope.vars.set(stmt.errName, { kind: "local", slot: catchSlot, mutable: false, type: T_ERROR });
        const catchTerm = this.checkBlock(stmt.catchBlock, catchScope, false);
        return tryTerm && catchTerm;
      }

      case "return": {
        if (this.syntheticReturnCollector) {
          if (!stmt.value) {
            this.syntheticReturnCollector.push(T_VOID);
          } else {
            const vt = this.checkExpr(stmt.value, scope);
            this.syntheticReturnCollector.push(vt);
          }
          return true;
        }
        if (this.currentFnRetType.kind === "void") {
          if (stmt.value) {
            this.err("E_TYPE_MISMATCH", "Void function cannot return a value", stmt.value.span);
          }
        } else {
          if (!stmt.value) {
            this.err(
              "E_TYPE_MISMATCH",
              `Expected return value of type '${canonicalTypeString(this.currentFnRetType)}'`,
              stmt.span
            );
          } else {
            const vt = this.checkExpr(stmt.value, scope, this.currentFnRetType);
            if (!this.isExprAssignable(stmt.value, vt, this.currentFnRetType)) {
              this.err(
                "E_TYPE_MISMATCH",
                `Return value of type '${canonicalTypeString(vt)}' is not assignable to '${canonicalTypeString(this.currentFnRetType)}'`,
                stmt.value.span,
                canonicalTypeString(this.currentFnRetType),
                canonicalTypeString(vt)
              );
            }
          }
        }
        return true;
      }

      case "break":
      case "continue": {
        if (this.loopDepth === 0) {
          this.err("E_INVALID_JUMP", `'${stmt.kind}' is only valid inside a while or for loop`, stmt.span);
        }
        return true;
      }

      case "expr_stmt": {
        const t = this.checkExpr(stmt.expr, scope);
        if (t.kind !== "void" && !this.isSideEffectingExpr(stmt.expr)) {
          const meta = this.exprMeta.get(stmt.expr);
          const hint =
            meta?.builtinId && /^(list|map|str)\./.test(meta.builtinId)
              ? ` (values are immutable; assign the returned value, e.g. 'x = ${meta.builtinId}(x, ...)')`
              : " (assign it to a variable or return it)";
          this.err(
            "E_UNUSED_RESULT",
            `Discarded result of pure expression has no effect${hint}`,
            stmt.expr.span
          );
        }
        return false;
      }
    }
  }

  private blockHasDirectBreak(block: BlockStmt): boolean {
    for (const s of block.stmts) {
      if (s.kind === "break") return true;
      if (s.kind === "if") {
        if (this.blockHasDirectBreak(s.thenBlock)) return true;
        if (s.elseBranch) {
          if (s.elseBranch.kind === "block" && this.blockHasDirectBreak(s.elseBranch)) return true;
          if (s.elseBranch.kind === "if" && this.blockHasDirectBreak({ kind: "block", stmts: [s.elseBranch], span: s.elseBranch.span })) return true;
        }
      } else if (s.kind === "switch") {
        if (s.cases.some((c) => this.blockHasDirectBreak(c.body))) return true;
        if (s.defaultBlock && this.blockHasDirectBreak(s.defaultBlock)) return true;
      } else if (s.kind === "try") {
        if (this.blockHasDirectBreak(s.tryBlock) || this.blockHasDirectBreak(s.catchBlock)) return true;
      }
      // Nested while/loop/for swallow their own breaks
    }
    return false;
  }

  private isSideEffectingExpr(expr: Expr): boolean {
    switch (expr.kind) {
      case "eff_ask":
      case "eff_decide":
      case "eff_web_search":
      case "eff_web_fetch":
      case "eff_fs":
      case "eff_shell":
      case "eff_js_tool":
      case "eff_mcp_tool":
        return true;
      case "try_opt":
        return this.isSideEffectingExpr(expr.expr);
      case "await":
        return true;
      case "call": {
        const meta = this.exprMeta.get(expr);
        return (
          !meta?.builtinId ||
          meta.builtinId === "log" ||
          meta.builtinId === "sys.log" ||
          meta.builtinId === "sys.sleep_ms" ||
          meta.builtinId === "sys.http_req"
        );
      }
      default:
        return false;
    }
  }

  private extractNullCheck(
    cond: Expr,
    scope: Scope
  ): { name: string; nonNullType: SplType; isNotNull: boolean } | null {
    if (cond.kind !== "binary" || (cond.op !== "!=" && cond.op !== "==")) return null;
    let varExpr: Extract<Expr, { kind: "var_ref" }> | null = null;
    if (cond.left.kind === "var_ref" && cond.right.kind === "lit_null") varExpr = cond.left;
    else if (cond.right.kind === "var_ref" && cond.left.kind === "lit_null") varExpr = cond.right;
    if (!varExpr) return null;

    const binding = scope.lookup(varExpr.name);
    if (!binding) return null;
    // Narrowing only applies to immutable locals/params/inputs (§4.4)
    if (binding.kind === "state") return null;
    if (binding.kind === "local" && binding.mutable) return null;

    const curType = scope.lookupNarrowed(varExpr.name) ?? binding.type;
    if (curType.kind !== "nullable") return null;
    return {
      name: varExpr.name,
      nonNullType: curType.inner,
      isNotNull: cond.op === "!=",
    };
  }

  private collectAndNotNullChecks(
    cond: Expr,
    scope: Scope
  ): Array<{ name: string; nonNullType: SplType }> {
    const out: Array<{ name: string; nonNullType: SplType }> = [];
    const single = this.extractNullCheck(cond, scope);
    if (single && single.isNotNull) {
      out.push({ name: single.name, nonNullType: single.nonNullType });
      return out;
    }
    if (cond.kind === "binary" && cond.op === "&&") {
      out.push(...this.collectAndNotNullChecks(cond.left, scope));
      out.push(...this.collectAndNotNullChecks(cond.right, scope));
    }
    return out;
  }

  private collectOrIsNullChecks(
    cond: Expr,
    scope: Scope
  ): Array<{ name: string; nonNullType: SplType }> {
    const out: Array<{ name: string; nonNullType: SplType }> = [];
    const single = this.extractNullCheck(cond, scope);
    if (single && !single.isNotNull) {
      out.push({ name: single.name, nonNullType: single.nonNullType });
      return out;
    }
    if (cond.kind === "binary" && cond.op === "||") {
      out.push(...this.collectOrIsNullChecks(cond.left, scope));
      out.push(...this.collectOrIsNullChecks(cond.right, scope));
    }
    return out;
  }

  private narrowTaggedUnionByTags(
    union: Extract<SplType, { kind: "tagged_union" }>,
    tags: string[]
  ): SplType | null {
    const tagSet = new Set(tags);
    const matched = union.variants.filter((v) => v.tags.some((t) => tagSet.has(t)));
    if (matched.length === 0) return null;
    if (matched.length === 1) return matched[0].record;
    return makeTaggedUnion(union.tagField, matched);
  }

  private extractSwitchTagTarget(
    disc: Expr,
    scope: Scope
  ): { name: string; union: Extract<SplType, { kind: "tagged_union" }> } | null {
    if (disc.kind !== "prop_access" || disc.optional || disc.object.kind !== "var_ref") return null;
    const varName = disc.object.name;
    const binding = scope.lookup(varName);
    if (!binding || binding.kind === "state" || (binding.kind === "local" && binding.mutable)) return null;
    const curType = scope.lookupNarrowed(varName) ?? binding.type;
    if (curType.kind !== "tagged_union" || curType.tagField !== disc.property) return null;
    return { name: varName, union: curType };
  }

  private extractTagCheck(
    cond: Expr,
    scope: Scope
  ): { name: string; thenType?: SplType; elseType?: SplType } | null {
    if (cond.kind !== "binary" || (cond.op !== "==" && cond.op !== "!=")) return null;
    let propExpr: Extract<Expr, { kind: "prop_access" }> | null = null;
    let tagLit: string | null = null;
    if (cond.left.kind === "prop_access" && cond.right.kind === "lit_string") {
      propExpr = cond.left;
      tagLit = cond.right.value;
    } else if (cond.right.kind === "prop_access" && cond.left.kind === "lit_string") {
      propExpr = cond.right;
      tagLit = cond.left.value;
    }
    if (!propExpr || tagLit === null) return null;
    const target = this.extractSwitchTagTarget(propExpr, scope);
    if (!target) return null;
    const matched = this.narrowTaggedUnionByTags(target.union, [tagLit]);
    const otherTags = target.union.variants.flatMap((v) => v.tags).filter((t) => t !== tagLit);
    const unmatched = this.narrowTaggedUnionByTags(target.union, otherTags);
    if (cond.op === "==") {
      return { name: target.name, thenType: matched ?? undefined, elseType: unmatched ?? undefined };
    }
    return { name: target.name, thenType: unmatched ?? undefined, elseType: matched ?? undefined };
  }

  private isExprAssignable(expr: Expr, from: SplType, to: SplType): boolean {
    if (isAssignable(from, to)) return true;
    // Contextual string literal -> str_union or str_union?
    if (expr.kind === "lit_string") {
      if (to.kind === "str_union" && to.literals.includes(expr.value)) return true;
      if (to.kind === "nullable" && to.inner.kind === "str_union" && to.inner.literals.includes(expr.value)) {
        return true;
      }
    }
    return false;
  }

  private checkExpr(expr: Expr, scope: Scope, expected?: SplType): SplType {
    const unwrapExp = expected?.kind === "nullable" ? expected.inner : expected;

    const finish = (type: SplType, extra: Partial<ExprMeta> = {}): SplType => {
      this.exprMeta.set(expr, { type, ...extra });
      return type;
    };

    switch (expr.kind) {
      case "lit_null":
        return finish(T_NULL);
      case "lit_bool":
        return finish(T_BOOL);
      case "lit_int":
        return finish(T_INT);
      case "lit_float":
        return finish(T_FLOAT);
      case "lit_string":
        if (unwrapExp?.kind === "str_union" && unwrapExp.literals.includes(expr.value)) {
          return finish(unwrapExp);
        }
        return finish(T_STRING);

      case "template_str": {
        for (const p of expr.parts) {
          if (p.kind === "expr") {
            const pt = this.checkExpr(p.expr, scope);
            if (
              pt.kind !== "string" &&
              pt.kind !== "str_union" &&
              pt.kind !== "int" &&
              pt.kind !== "float" &&
              pt.kind !== "bool"
            ) {
              this.err(
                "E_TEMPLATE_TYPE",
                `Template interpolation requires string, int, float, or bool; got '${canonicalTypeString(pt)}'`,
                p.span
              );
            }
          }
        }
        return finish(T_STRING);
      }

      case "list_lit": {
        if (expr.items.length === 0) {
          if (unwrapExp?.kind === "list") {
            return finish(unwrapExp);
          }
          if (unwrapExp?.kind === "json") {
            return finish(makeList(T_JSON));
          }
          this.err(
            "E_AMBIGUOUS_EMPTY_LIST",
            "Empty list literal requires an explicit type annotation or contextual type",
            expr.span
          );
          return finish(makeList(T_JSON));
        }
        const elemExpected =
          unwrapExp?.kind === "list"
            ? unwrapExp.elem
            : unwrapExp?.kind === "json"
              ? T_JSON
              : undefined;
        let elemType = this.checkExpr(expr.items[0], scope, elemExpected);
        if (unwrapExp?.kind === "list" && elemExpected && this.isExprAssignable(expr.items[0], elemType, elemExpected)) {
          elemType = elemExpected;
        }
        for (let i = 1; i < expr.items.length; i++) {
          const it = this.checkExpr(expr.items[i], scope, unwrapExp?.kind === "json" ? T_JSON : elemType);
          if (!this.isExprAssignable(expr.items[i], it, elemType)) {
            if (elemType.kind === "null" && it.kind !== "void") {
              elemType = makeNullable(it);
            } else if (it.kind === "null") {
              elemType = makeNullable(elemType);
            } else if (isAssignable(elemType, it)) {
              elemType = it;
            } else if (unwrapExp?.kind === "json" && elemType.kind !== "void" && it.kind !== "void") {
              elemType = T_JSON;
            } else {
              this.err(
                "E_TYPE_MISMATCH",
                `List element ${i} has type '${canonicalTypeString(it)}', expected '${canonicalTypeString(elemType)}'`,
                expr.items[i].span
              );
            }
          }
        }
        return finish(makeList(elemType));
      }

      case "typed_empty_list": {
        const elem = this.resolveTypeAst(expr.elemTypeAst);
        if (elem.kind === "void") {
          this.err("E_INVALID_TYPE", "list<void> is not valid", expr.span);
        }
        return finish(makeList(elem));
      }

      case "typed_empty_map": {
        const val = this.resolveTypeAst(expr.valueTypeAst);
        if (val.kind === "void") {
          this.err("E_INVALID_TYPE", "map<string, void> is not valid", expr.span);
        }
        return finish(makeMap(val), { isMapLiteral: true });
      }

      case "record_lit": {
        const seen = new Set<string>();
        for (const e of expr.entries) {
          if (e.kind === "field") {
            if (seen.has(e.key)) {
              this.err("E_DUPLICATE_FIELD", `Duplicate field '${e.key}' in object literal`, e.span);
            }
            seen.add(e.key);
          }
        }

        if (unwrapExp?.kind === "map") {
          for (const e of expr.entries) {
            if (e.kind === "spread") {
              const st = this.checkExpr(e.expr, scope);
              if (st.kind === "map") {
                if (!isAssignable(st.value, unwrapExp.value)) {
                  this.err(
                    "E_TYPE_MISMATCH",
                    `Spread map value type '${canonicalTypeString(st.value)}' is not assignable to '${canonicalTypeString(unwrapExp.value)}'`,
                    e.span
                  );
                }
              } else if (st.kind === "record") {
                for (const f of st.fields) {
                  if (!isAssignable(f.type, unwrapExp.value)) {
                    this.err(
                      "E_TYPE_MISMATCH",
                      `Spread record field '${f.name}' has type '${canonicalTypeString(f.type)}', expected '${canonicalTypeString(unwrapExp.value)}'`,
                      e.span
                    );
                  }
                }
              } else {
                this.err(
                  "E_TYPE_MISMATCH",
                  `Cannot spread value of type '${canonicalTypeString(st)}' into '${canonicalTypeString(unwrapExp)}'`,
                  e.span
                );
              }
            } else {
              const vt = this.checkExpr(e.value, scope, unwrapExp.value);
              if (!this.isExprAssignable(e.value, vt, unwrapExp.value)) {
                this.err(
                  "E_TYPE_MISMATCH",
                  `Map value for '${e.key}' has type '${canonicalTypeString(vt)}', expected '${canonicalTypeString(unwrapExp.value)}'`,
                  e.value.span
                );
              }
            }
          }
          return finish(unwrapExp, { isMapLiteral: true });
        }

        if (expr.entries.length === 0) {
          if (unwrapExp?.kind === "record" && unwrapExp.fields.length === 0) {
            return finish(unwrapExp);
          }
          if (unwrapExp?.kind === "record") {
            const allNullable = unwrapExp.fields.every((f) => f.type.kind === "nullable");
            if (allNullable) {
              return finish(makeRecord([]));
            }
          }
          if (unwrapExp?.kind === "json") {
            return finish(makeRecord([]));
          }
          return finish(makeRecord([]));
        }

        let targetRec: Extract<SplType, { kind: "record" }> | undefined;
        if (unwrapExp?.kind === "record") {
          targetRec = unwrapExp;
        } else if (unwrapExp?.kind === "tagged_union") {
          const tagEntry = expr.entries.find(
            (e): e is Extract<typeof e, { kind: "field" }> => e.kind === "field" && e.key === unwrapExp.tagField
          );
          if (tagEntry && tagEntry.value.kind === "lit_string") {
            const v = unwrapExp.variants.find((vr) =>
              vr.tags.includes((tagEntry.value as Extract<Expr, { kind: "lit_string" }>).value)
            );
            if (v) targetRec = v.record;
          }
        }

        const expectedFieldMap = new Map<string, SplType>();
        if (targetRec) {
          for (const f of targetRec.fields) {
            expectedFieldMap.set(f.name, f.optional ? makeNullable(f.type) : f.type);
          }
        }

        const mergedFields = new Map<string, RecordField>();
        let inferredMapVal: SplType | null = null;
        for (const e of expr.entries) {
          if (e.kind === "spread") {
            const st = this.checkExpr(e.expr, scope);
            if (inferredMapVal !== null) {
              if (st.kind === "map") {
                if (!isAssignable(st.value, inferredMapVal)) {
                  this.err(
                    "E_TYPE_MISMATCH",
                    `Spread map value type '${canonicalTypeString(st.value)}' is not assignable to '${canonicalTypeString(inferredMapVal)}'`,
                    e.span
                  );
                }
              } else if (st.kind === "record") {
                for (const f of st.fields) {
                  if (!isAssignable(f.type, inferredMapVal)) {
                    this.err(
                      "E_TYPE_MISMATCH",
                      `Spread record field '${f.name}' has type '${canonicalTypeString(f.type)}', expected '${canonicalTypeString(inferredMapVal)}'`,
                      e.span
                    );
                  }
                }
              } else {
                this.err(
                  "E_TYPE_MISMATCH",
                  `Cannot spread value of type '${canonicalTypeString(st)}' in map literal; expected a map or record`,
                  e.span
                );
              }
            } else if (st.kind === "record") {
              for (const f of st.fields) {
                mergedFields.set(f.name, {
                  name: f.name,
                  type: f.type,
                  ...(f.optional ? { optional: true } : {}),
                });
              }
            } else if (st.kind === "map") {
              inferredMapVal = st.value;
              for (const f of mergedFields.values()) {
                if (!isAssignable(f.type, inferredMapVal)) {
                  this.err(
                    "E_TYPE_MISMATCH",
                    `Field '${f.name}' has type '${canonicalTypeString(f.type)}', incompatible with spread map value type '${canonicalTypeString(inferredMapVal)}'`,
                    e.span
                  );
                }
              }
            } else {
              this.err(
                "E_TYPE_MISMATCH",
                `Cannot spread value of type '${canonicalTypeString(st)}' in record literal; expected a record or map`,
                e.span
              );
            }
          } else if (inferredMapVal !== null) {
            const vt = this.checkExpr(e.value, scope, inferredMapVal);
            if (!this.isExprAssignable(e.value, vt, inferredMapVal)) {
              this.err(
                "E_TYPE_MISMATCH",
                `Map value for '${e.key}' has type '${canonicalTypeString(vt)}', expected '${canonicalTypeString(inferredMapVal)}'`,
                e.value.span
              );
            }
          } else {
            const ef = expectedFieldMap.get(e.key);
            const fieldExpected = ef ?? (unwrapExp?.kind === "json" ? T_JSON : undefined);
            const vt = this.checkExpr(e.value, scope, fieldExpected);
            if (vt.kind === "void") {
              this.err("E_INVALID_TYPE", `Record field '${e.key}' cannot have void value`, e.value.span);
            }
            mergedFields.set(e.key, {
              name: e.key,
              type: ef && this.isExprAssignable(e.value, vt, ef) ? ef : vt,
            });
          }
        }
        if (inferredMapVal !== null) {
          return finish(makeMap(inferredMapVal), { isMapLiteral: true });
        }
        return finish(makeRecord(Array.from(mergedFields.values())));
      }

      case "var_ref": {
        const binding = scope.lookup(expr.name);
        if (!binding) {
          if (this.pureMode && (this.inputs.has(expr.name) || this.states.has(expr.name))) {
            this.err("E_IMPURE_INIT", `Initializer cannot reference input/state '${expr.name}'`, expr.span);
          } else {
            this.err("E_UNDEFINED_VAR", `Undefined identifier '${expr.name}'`, expr.span);
          }
          return finish(T_JSON);
        }
        const effType = scope.lookupNarrowed(expr.name) ?? binding.type;
        return finish(effType, { resolvedBinding: binding });
      }

      case "unary": {
        const ot = this.checkExpr(expr.operand, scope);
        if (expr.op === "!") {
          if (ot.kind !== "bool") {
            this.err("E_TYPE_MISMATCH", "Unary '!' requires bool", expr.span, "bool", canonicalTypeString(ot));
          }
          return finish(T_BOOL);
        }
        if (expr.op === "~") {
          if (ot.kind !== "int") {
            this.err("E_TYPE_MISMATCH", "Bitwise '~' requires int", expr.span, "int", canonicalTypeString(ot));
          }
          return finish(T_INT);
        }
        // Unary '-'
        if (ot.kind === "int") return finish(T_INT);
        if (ot.kind === "float") return finish(T_FLOAT);
        this.err("E_TYPE_MISMATCH", "Unary '-' requires int or float", expr.span, "int | float", canonicalTypeString(ot));
        return finish(T_INT);
      }

      case "binary": {
        if (expr.op === "??") {
          const lt = this.checkExpr(expr.left, scope);
          if (lt.kind === "null") {
            const rt = this.checkExpr(expr.right, scope, expected);
            return finish(rt);
          }
          if (lt.kind !== "nullable") {
            this.err("E_TYPE_MISMATCH", "Left operand of '??' must be nullable (T?)", expr.left.span, "T?", canonicalTypeString(lt));
            const rt = this.checkExpr(expr.right, scope, expected);
            return finish(rt);
          }
          const rt = this.checkExpr(expr.right, scope, lt.inner);
          if (this.isExprAssignable(expr.right, rt, lt.inner)) {
            return finish(lt.inner);
          }
          if (isAssignable(lt.inner, rt)) {
            return finish(rt);
          }
          if (rt.kind === "nullable" && isAssignable(rt.inner, lt.inner)) {
            return finish(lt);
          }
          if (rt.kind === "nullable" && isAssignable(lt.inner, rt.inner)) {
            return finish(rt);
          }
          if (rt.kind === "null") {
            return finish(lt);
          }
          this.err(
            "E_TYPE_MISMATCH",
            `Right operand of '??' has type '${canonicalTypeString(rt)}', incompatible with '${canonicalTypeString(lt.inner)}'`,
            expr.right.span
          );
          return finish(lt.inner);
        }

        if (expr.op === "&&" || expr.op === "||") {
          const lt = this.checkExpr(expr.left, scope, T_BOOL);
          let rhsScope = scope;
          if (expr.op === "&&") {
            const narrows = this.collectAndNotNullChecks(expr.left, scope);
            const tagNarrow = this.extractTagCheck(expr.left, scope);
            if (narrows.length > 0 || tagNarrow?.thenType) {
              rhsScope = new Scope(scope);
              for (const n of narrows) rhsScope.narrowed.set(n.name, n.nonNullType);
              if (tagNarrow?.thenType) rhsScope.narrowed.set(tagNarrow.name, tagNarrow.thenType);
            }
          } else {
            const narrows = this.collectOrIsNullChecks(expr.left, scope);
            const tagNarrow = this.extractTagCheck(expr.left, scope);
            if (narrows.length > 0 || tagNarrow?.elseType) {
              rhsScope = new Scope(scope);
              for (const n of narrows) rhsScope.narrowed.set(n.name, n.nonNullType);
              if (tagNarrow?.elseType) rhsScope.narrowed.set(tagNarrow.name, tagNarrow.elseType);
            }
          }
          const rt = this.checkExpr(expr.right, rhsScope, T_BOOL);
          if (lt.kind !== "bool" || rt.kind !== "bool") {
            this.err("E_TYPE_MISMATCH", `Operator '${expr.op}' requires bool operands`, expr.span);
          }
          return finish(T_BOOL);
        }

        if (expr.op === "&" || expr.op === "|" || expr.op === "^" || expr.op === "<<" || expr.op === ">>" || expr.op === ">>>") {
          const lt = this.checkExpr(expr.left, scope, T_INT);
          const rt = this.checkExpr(expr.right, scope, T_INT);
          if (lt.kind !== "int" || rt.kind !== "int") {
            this.err("E_TYPE_MISMATCH", `Bitwise operator '${expr.op}' requires int operands`, expr.span);
          }
          return finish(T_INT);
        }

        if (expr.op === "==" || expr.op === "!=") {
          const lt = this.checkExpr(expr.left, scope);
          const rt = this.checkExpr(expr.right, scope, lt.kind === "str_union" ? lt : undefined);
          const ok =
            typesEqual(lt, rt) ||
            (lt.kind === "nullable" && (rt.kind === "null" || isAssignable(rt, lt.inner))) ||
            (rt.kind === "nullable" && (lt.kind === "null" || isAssignable(lt, rt.inner))) ||
            (lt.kind === "str_union" && rt.kind === "string") ||
            (rt.kind === "str_union" && lt.kind === "string");
          if (!ok) {
            this.err(
              "E_TYPE_MISMATCH",
              `Cannot compare '${canonicalTypeString(lt)}' and '${canonicalTypeString(rt)}' with '${expr.op}'`,
              expr.span
            );
          }
          return finish(T_BOOL);
        }

        if (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
          const lt = this.checkExpr(expr.left, scope);
          const rt = this.checkExpr(expr.right, scope);
          if (lt.kind === "int" && rt.kind === "int") return finish(T_BOOL);
          if (lt.kind === "float" && rt.kind === "float") return finish(T_BOOL);
          if ((lt.kind === "string" || lt.kind === "str_union") && (rt.kind === "string" || rt.kind === "str_union")) {
            return finish(T_BOOL);
          }
          this.err(
            "E_TYPE_MISMATCH",
            `Relational operator '${expr.op}' requires matching int, float, or string operands; got '${canonicalTypeString(lt)}' and '${canonicalTypeString(rt)}'`,
            expr.span
          );
          return finish(T_BOOL);
        }

        // Arithmetic & string '+'
        const lt = this.checkExpr(expr.left, scope);
        const rt = this.checkExpr(expr.right, scope);
        if (expr.op === "+" && (lt.kind === "string" || lt.kind === "str_union") && (rt.kind === "string" || rt.kind === "str_union")) {
          return finish(T_STRING);
        }
        if (expr.op === "%") {
          if (lt.kind !== "int" || rt.kind !== "int") {
            this.err("E_TYPE_MISMATCH", "Operator '%' is only defined for int operands", expr.span);
          }
          return finish(T_INT);
        }
        if (lt.kind === "int" && rt.kind === "int") return finish(T_INT);
        if (lt.kind === "float" && rt.kind === "float") return finish(T_FLOAT);
        this.err(
          "E_TYPE_MISMATCH",
          `Operator '${expr.op}' cannot be applied to '${canonicalTypeString(lt)}' and '${canonicalTypeString(rt)}' (explicit cast required for int/float)`,
          expr.span
        );
        return finish(lt.kind === "float" ? T_FLOAT : T_INT);
      }

      case "range": {
        const st = this.checkExpr(expr.start, scope, T_INT);
        const en = this.checkExpr(expr.end, scope, T_INT);
        if (st.kind !== "int" || en.kind !== "int") {
          this.err(
            "E_TYPE_MISMATCH",
            `Range bounds must be int; got '${canonicalTypeString(st)}' and '${canonicalTypeString(en)}'`,
            expr.span
          );
        }
        return finish(makeList(T_INT));
      }

      case "await": {
        if (this.pureMode) {
          this.err("E_IMPURE_INIT", "'await' is forbidden in state/input initializers", expr.span);
        }
        if (!this.currentFnIsAsync) {
          this.err(
            "E_AWAIT_OUTSIDE_ASYNC",
            "'await' can only be used inside an 'async fn' function",
            expr.span
          );
        }
        const prevAwait = this.inAwaitExpr;
        this.inAwaitExpr = true;
        const innerT = this.checkExpr(expr.expr, scope, expected);
        this.inAwaitExpr = prevAwait;
        return finish(innerT);
      }

      case "lambda": {
        const expFn = expected?.kind === "fn" ? expected : undefined;
        const lamScope = new Scope(scope);
        const paramTypes: SplType[] = [];
        const paramSlots: number[] = [];

        for (let i = 0; i < expr.params.length; i++) {
          const p = expr.params[i];
          if (lamScope.vars.has(p.name)) {
            this.err("E_DUPLICATE_BINDING", `Duplicate lambda parameter '${p.name}'`, p.span);
          }
          let pt: SplType;
          if (p.typeAst) {
            pt = this.resolveTypeAst(p.typeAst);
          } else if (expFn && expFn.params[i]) {
            pt = expFn.params[i];
          } else {
            this.err(
              "E_TYPE_MISMATCH",
              `Cannot infer type for lambda parameter '${p.name}'; add a type annotation or pass to a typed higher-order builtin`,
              p.span
            );
            pt = T_JSON;
          }
          const slot = this.allocLocalSlot(pt);
          lamScope.vars.set(p.name, { kind: "local", slot, mutable: false, type: pt });
          paramTypes.push(pt);
          paramSlots.push(slot);
        }

        const prevAsync = this.currentFnIsAsync;
        const prevAwait = this.inAwaitExpr;
        this.currentFnIsAsync = false;
        this.inAwaitExpr = false;
        const bodyType = this.checkExpr(expr.body, lamScope, expFn?.ret);
        this.currentFnIsAsync = prevAsync;
        this.inAwaitExpr = prevAwait;

        return finish(makeFnType(paramTypes, bodyType), { lambdaParamSlots: paramSlots });
      }

      case "cast": {
        const target = this.resolveTypeAst(expr.targetTypeAst);
        const src = this.checkExpr(expr.expr, scope, target);
        if (typesEqual(src, target) || this.isExprAssignable(expr.expr, src, target)) {
          return finish(target, { castKind: "noop" });
        }
        if (src.kind === "int" && target.kind === "float") {
          return finish(T_FLOAT, { castKind: "i2f" });
        }
        if (src.kind === "float" && target.kind === "int") {
          return finish(T_INT, { castKind: "f2i" });
        }
        if (src.kind === "json") {
          const schemaRes = splTypeToJsonSchema(target, { strict: false, forJsonDecode: true });
          if (!schemaRes.ok) {
            this.err("E_INVALID_CAST", schemaRes.reason, expr.span);
            return finish(target, { castKind: "noop" });
          }
          return finish(target, { castKind: "json", schema: schemaRes.schema });
        }
        this.err(
          "E_INVALID_CAST",
          `Cannot cast '${canonicalTypeString(src)}' to '${canonicalTypeString(target)}'`,
          expr.span
        );
        return finish(target, { castKind: "noop" });
      }

      case "try_opt": {
        const innerExpected = expected?.kind === "nullable" ? expected.inner : expected;
        const innerT = this.checkExpr(expr.expr, scope, innerExpected);
        if (innerT.kind === "void") {
          this.err("E_INVALID_TYPE", "try? cannot wrap a void expression", expr.span);
          return finish(T_NULL);
        }
        return finish(makeNullable(innerT));
      }

      case "prop_access": {
        const objType = this.checkExpr(expr.object, scope);
        if (expr.optional) {
          if (objType.kind === "null") return finish(T_NULL);
          const inner = objType.kind === "nullable" ? objType.inner : objType;
          const fieldType = this.lookupFieldType(inner, expr.property, expr.span);
          return finish(makeNullable(fieldType));
        }
        if (objType.kind === "nullable" || objType.kind === "null") {
          this.err("E_NULLABLE_ACCESS", `Cannot access '.${expr.property}' on nullable type '${canonicalTypeString(objType)}'; use '?.' or narrow with != null`, expr.span);
          return finish(T_JSON);
        }
        return finish(this.lookupFieldType(objType, expr.property, expr.span));
      }

      case "index_access": {
        const objType = this.checkExpr(expr.object, scope);
        const idxType = this.checkExpr(expr.index, scope);
        if (expr.optional) {
          if (objType.kind === "null") return finish(T_NULL);
          const inner = objType.kind === "nullable" ? objType.inner : objType;
          const elem = this.checkIndexTarget(inner, idxType, expr.span);
          return finish(makeNullable(elem));
        }
        if (objType.kind === "nullable" || objType.kind === "null") {
          this.err("E_NULLABLE_ACCESS", `Cannot index nullable type '${canonicalTypeString(objType)}'; use '?.[' or narrow`, expr.span);
          return finish(T_JSON);
        }
        return finish(this.checkIndexTarget(objType, idxType, expr.span));
      }

      case "call": {
        return this.checkCallExpr(expr, scope, finish);
      }

      case "eff_ask": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        const targetType = this.resolveTypeAst(expr.typeAst);
        if (expr.args.length < 2 || expr.args.length > 3) {
          this.err("E_ARITY", "model.ask expects 2 or 3 arguments (profile, prompt, opts?)", expr.span);
          return finish(targetType);
        }
        const profName = this.requireStringLiteral(expr.args[0], "model.ask profile");
        const promptType = this.checkExpr(expr.args[1], scope, T_STRING);
        if (promptType.kind !== "string" && promptType.kind !== "str_union") {
          this.err("E_TYPE_MISMATCH", "model.ask prompt must be string", expr.args[1].span);
        }
        if (expr.args[2]) {
          this.checkOptsRecord(
            expr.args[2],
            scope,
            { system: T_STRING, input: T_JSON },
            "model.ask opts"
          );
        }
        let strict = true;
        if (profName !== null) {
          const prof = this.activeCatalog.models[profName];
          if (!prof) {
            this.err("E_UNKNOWN_CAPABILITY", `Unknown model profile '${profName}' in Signature Catalog`, expr.args[0].span);
          } else {
            strict = prof.strict_schema;
            this.recordCapability(`model:${profName}`);
          }
        }
        const schemaRes = splTypeToJsonSchema(targetType, { strict });
        if (!schemaRes.ok) {
          this.err("E_SCHEMA_NOT_STRICT", schemaRes.reason, expr.typeAst.span);
          return finish(targetType, { schema: { type: "string" } });
        }
        return finish(targetType, { schema: schemaRes.schema });
      }

      case "eff_decide": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        if (expr.args.length < 3 || expr.args.length > 4) {
          this.err("E_ARITY", "model.decide expects 3 or 4 arguments (profile, prompt, options, opts?)", expr.span);
          return finish(T_STRING);
        }
        const profName = this.requireStringLiteral(expr.args[0], "model.decide profile");
        if (profName !== null) {
          if (!this.activeCatalog.decisions[profName]) {
            this.err("E_UNKNOWN_CAPABILITY", `Unknown decision profile '${profName}' in Signature Catalog`, expr.args[0].span);
          } else {
            this.recordCapability(`decision:${profName}`);
          }
        }
        const promptType = this.checkExpr(expr.args[1], scope, T_STRING);
        if (promptType.kind !== "string" && promptType.kind !== "str_union") {
          this.err("E_TYPE_MISMATCH", "model.decide prompt must be string", expr.args[1].span);
        }
        const optArg = expr.args[2];
        const options: string[] = [];
        if (optArg.kind !== "list_lit") {
          this.err("E_INVALID_DECIDE_OPTIONS", "model.decide options must be a list literal of >= 2 distinct string literals", optArg.span);
        } else {
          const seen = new Set<string>();
          for (const item of optArg.items) {
            if (item.kind !== "lit_string") {
              this.err("E_INVALID_DECIDE_OPTIONS", "Each option in model.decide must be a string literal", item.span);
            } else if (seen.has(item.value)) {
              this.err("E_INVALID_DECIDE_OPTIONS", `Duplicate option '${item.value}' in model.decide`, item.span);
            } else {
              seen.add(item.value);
              options.push(item.value);
            }
          }
          if (options.length < 2) {
            this.err("E_INVALID_DECIDE_OPTIONS", "model.decide requires at least 2 distinct options", optArg.span);
          }
        }
        let hasMinConf = false;
        if (expr.args[3]) {
          const present = this.checkOptsRecord(
            expr.args[3],
            scope,
            { min_confidence: T_FLOAT, system: T_STRING, context: T_JSON },
            "model.decide opts"
          );
          hasMinConf = present.has("min_confidence");
        }
        const unionType = options.length >= 2 ? makeStrUnion(options) : T_STRING;
        const retType = hasMinConf ? makeNullable(unionType) : unionType;
        return finish(retType, { decideOptions: options, decideHasOpts: Boolean(expr.args[3]) });
      }

      case "eff_web_search": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        if (!this.activeCatalog.web.search.enabled) {
          this.err("E_UNKNOWN_CAPABILITY", "web.search is not enabled in Signature Catalog", expr.span);
        } else {
          this.recordCapability("web:search");
        }
        if (expr.args.length < 1 || expr.args.length > 2) {
          this.err("E_ARITY", "web.search expects 1 or 2 arguments (query, opts?)", expr.span);
        } else {
          const qt = this.checkExpr(expr.args[0], scope, T_STRING);
          if (qt.kind !== "string" && qt.kind !== "str_union") {
            this.err("E_TYPE_MISMATCH", "web.search query must be string", expr.args[0].span);
          }
          if (expr.args[1]) {
            this.checkOptsRecord(expr.args[1], scope, { max_results: T_INT, domain: T_STRING }, "web.search opts");
          }
        }
        return finish(makeList(T_WEB_SEARCH_RESULT));
      }

      case "eff_web_fetch": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        if (!this.activeCatalog.web.fetch.enabled) {
          this.err("E_UNKNOWN_CAPABILITY", "web.fetch is not enabled in Signature Catalog", expr.span);
        } else {
          this.recordCapability("web:fetch");
        }
        if (expr.args.length < 1 || expr.args.length > 2) {
          this.err("E_ARITY", "web.fetch expects 1 or 2 arguments (url, opts?)", expr.span);
        } else {
          const ut = this.checkExpr(expr.args[0], scope, T_STRING);
          if (ut.kind !== "string" && ut.kind !== "str_union") {
            this.err("E_TYPE_MISMATCH", "web.fetch url must be string", expr.args[0].span);
          }
          if (expr.args[1]) {
            this.checkOptsRecord(
              expr.args[1],
              scope,
              {
                method: makeStrUnion(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
                headers: makeNullable(makeMap(T_STRING)),
                body: makeNullable(T_STRING),
              },
              "web.fetch opts"
            );
          }
        }
        return finish(T_WEB_FETCH_RESPONSE);
      }

      case "eff_fs": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        const needsContent = expr.op === "write" || expr.op === "append";
        const expectedArity = needsContent ? 3 : 2;
        if (expr.args.length !== expectedArity) {
          this.err("E_ARITY", `fs.${expr.op} expects ${expectedArity} arguments`, expr.span);
          return finish(T_NULL);
        }
        const rootName = this.requireStringLiteral(expr.args[0], `fs.${expr.op} root`);
        if (rootName !== null) {
          const rootCfg = this.activeCatalog.fs_roots[rootName];
          const permitted = rootCfg
            ? expr.op === "walk"
              ? rootCfg.permissions.includes("walk") ||
                (rootCfg.permissions.includes("list") && rootCfg.permissions.includes("stat"))
              : rootCfg.permissions.includes(expr.op)
            : false;
          if (!rootCfg) {
            this.err("E_UNKNOWN_CAPABILITY", `Unknown fs root '${rootName}' in Signature Catalog`, expr.args[0].span);
          } else if (!permitted) {
            this.err(
              "E_CAPABILITY_DENIED",
              `fs root '${rootName}' does not grant '${expr.op}' permission`,
              expr.span
            );
          } else {
            this.recordCapability(`fs:${rootName}:${expr.op}`);
          }
        }
        const pathT = this.checkExpr(expr.args[1], scope, T_STRING);
        if (pathT.kind !== "string" && pathT.kind !== "str_union") {
          this.err("E_TYPE_MISMATCH", `fs.${expr.op} path must be string`, expr.args[1].span);
        }
        if (needsContent) {
          const cT = this.checkExpr(expr.args[2], scope, T_STRING);
          if (cT.kind !== "string" && cT.kind !== "str_union") {
            this.err("E_TYPE_MISMATCH", `fs.${expr.op} content must be string`, expr.args[2].span);
          }
        }
        switch (expr.op) {
          case "read":
            return finish(T_STRING);
          case "write":
          case "append":
            return finish(T_NULL);
          case "exists":
            return finish(T_BOOL);
          case "list":
          case "walk":
            return finish(makeList(T_STRING));
          case "stat":
            return finish(T_FS_STAT);
        }
      }

      case "eff_shell": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        if (expr.args.length !== 2) {
          this.err("E_ARITY", "shell.run expects 2 arguments (profile, args)", expr.span);
          return finish(T_SHELL_RESULT);
        }
        const profName = this.requireStringLiteral(expr.args[0], "shell.run profile");
        if (profName !== null) {
          const prof = this.activeCatalog.shell_profiles[profName];
          if (!prof) {
            this.err("E_UNKNOWN_CAPABILITY", `Unknown shell profile '${profName}' in Signature Catalog`, expr.args[0].span);
            this.checkExpr(expr.args[1], scope);
          } else {
            this.recordCapability(`shell:${profName}`);
            const paramsType = jsonSchemaToSplType(prof.params_schema);
            const argT = this.checkExpr(expr.args[1], scope, paramsType);
            this.checkRecordMatchesSchemaType(expr.args[1], argT, paramsType, `shell.run("${profName}") args`);
          }
        } else {
          this.checkExpr(expr.args[1], scope);
        }
        const resSchema = splTypeToJsonSchema(T_SHELL_RESULT, { strict: true });
        return finish(T_SHELL_RESULT, { schema: resSchema.ok ? resSchema.schema : {} });
      }

      case "eff_js_tool": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        const sig = this.activeCatalog.js_tools[expr.name];
        if (!sig) {
          this.err("E_UNKNOWN_CAPABILITY", `Unknown JS tool 'tool.${expr.name}' in Signature Catalog`, expr.span);
          this.checkExpr(expr.arg, scope);
          return finish(T_JSON);
        }
        this.recordCapability(`tool:${expr.name}`);
        const paramsType = jsonSchemaToSplType(sig.params_schema);
        const resultType = jsonSchemaToSplType(sig.result_schema);
        const argT = this.checkExpr(expr.arg, scope, paramsType);
        this.checkRecordMatchesSchemaType(expr.arg, argT, paramsType, `tool.${expr.name} args`);
        return finish(resultType, { schema: sig.result_schema });
      }

      case "eff_mcp_tool": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "Effects are forbidden in state/input initializers", expr.span);
        const srv = this.activeCatalog.mcp_tools[expr.server];
        const sig = srv?.[expr.tool];
        if (!sig) {
          this.err("E_UNKNOWN_CAPABILITY", `Unknown MCP tool 'mcp.${expr.server}.${expr.tool}' in Signature Catalog`, expr.span);
          this.checkExpr(expr.arg, scope);
          return finish(T_JSON);
        }
        this.recordCapability(`mcp:${expr.server}.${expr.tool}`);
        const paramsType = jsonSchemaToSplType(sig.params_schema);
        const resultType = jsonSchemaToSplType(sig.result_schema);
        const argT = this.checkExpr(expr.arg, scope, paramsType);
        this.checkRecordMatchesSchemaType(expr.arg, argT, paramsType, `mcp.${expr.server}.${expr.tool} args`);
        return finish(resultType, { schema: sig.result_schema });
      }
    }
  }

  private checkRecordMatchesSchemaType(argExpr: Expr, actual: SplType, expected: SplType, label: string): void {
    if (this.isExprAssignable(argExpr, actual, expected)) return;
    // Allow omitting nullable fields in record literals for catalog tool/shell params
    if (argExpr.kind === "record_lit" && actual.kind === "record" && expected.kind === "record") {
      const actualMap = new Map(actual.fields.map((f) => [f.name, f.type]));
      const expectedMap = new Map(expected.fields.map((f) => [f.name, f.type]));
      let ok = true;
      for (const [k] of actualMap) {
        if (!expectedMap.has(k)) {
          this.err("E_UNKNOWN_FIELD", `${label}: unexpected field '${k}'`, argExpr.span);
          ok = false;
        }
      }
      for (const [k, et] of expectedMap) {
        const at = actualMap.get(k);
        if (!at) {
          if (et.kind !== "nullable") {
            this.err("E_MISSING_FIELD", `${label}: missing required field '${k}'`, argExpr.span);
            ok = false;
          }
        } else if (!isAssignable(at, et)) {
          this.err(
            "E_TYPE_MISMATCH",
            `${label}: field '${k}' has type '${canonicalTypeString(at)}', expected '${canonicalTypeString(et)}'`,
            argExpr.span
          );
          ok = false;
        }
      }
      if (ok) return;
    }
    this.err(
      "E_TYPE_MISMATCH",
      `${label}: expected '${canonicalTypeString(expected)}', got '${canonicalTypeString(actual)}'`,
      argExpr.span,
      canonicalTypeString(expected),
      canonicalTypeString(actual)
    );
  }

  private checkOptsRecord(
    expr: Expr,
    scope: Scope,
    allowed: Record<string, SplType>,
    label: string
  ): Set<string> {
    const present = new Set<string>();
    if (expr.kind !== "record_lit") {
      this.err("E_TYPE_MISMATCH", `${label} must be a record literal`, expr.span);
      this.checkExpr(expr, scope);
      return present;
    }
    const fieldMap = new Map<string, SplType>();
    const explicitSeen = new Set<string>();
    for (const entry of expr.entries) {
      if (entry.kind === "spread") {
        const st = this.checkExpr(entry.expr, scope);
        if (st.kind !== "record") {
          this.err(
            "E_TYPE_MISMATCH",
            `Cannot spread non-record type '${canonicalTypeString(st)}' in ${label}`,
            entry.span
          );
          continue;
        }
        for (const f of st.fields) {
          const expected = allowed[f.name];
          if (!expected) {
            const allowedList = Object.keys(allowed).join(", ");
            this.err(
              "E_UNKNOWN_FIELD",
              `Unknown option '${f.name}' from spread in ${label}. Allowed options: ${allowedList}`,
              entry.span,
              allowedList,
              f.name
            );
            continue;
          }
          const ft = f.optional ? makeNullable(f.type) : f.type;
          if (!isAssignable(ft, expected)) {
            this.err(
              "E_TYPE_MISMATCH",
              `${label}.${f.name} expected '${canonicalTypeString(expected)}', got '${canonicalTypeString(ft)}'`,
              entry.span
            );
          }
          present.add(f.name);
          fieldMap.set(f.name, expected);
        }
        continue;
      }
      if (explicitSeen.has(entry.key)) {
        this.err("E_DUPLICATE_FIELD", `Duplicate option '${entry.key}' in ${label}`, entry.span);
      }
      explicitSeen.add(entry.key);
      present.add(entry.key);
      const expected = allowed[entry.key];
      if (!expected) {
        const allowedList = Object.keys(allowed).join(", ");
        this.err(
          "E_UNKNOWN_FIELD",
          `Unknown option '${entry.key}' in ${label}. Allowed options: ${allowedList}`,
          entry.span,
          allowedList,
          entry.key
        );
        this.checkExpr(entry.value, scope);
        continue;
      }
      const vt = this.checkExpr(entry.value, scope, expected);
      if (!this.isExprAssignable(entry.value, vt, expected)) {
        this.err(
          "E_TYPE_MISMATCH",
          `${label}.${entry.key} expected '${canonicalTypeString(expected)}', got '${canonicalTypeString(vt)}'`,
          entry.value.span
        );
      }
      fieldMap.set(entry.key, expected);
    }
    this.exprMeta.set(
      expr,
      { type: makeRecord(Array.from(fieldMap.entries()).map(([name, type]) => ({ name, type }))) }
    );
    return present;
  }

  private requireStringLiteral(expr: Expr, label: string): string | null {
    if (expr.kind !== "lit_string") {
      this.err("E_LITERAL_REQUIRED", `${label} must be a compile-time string literal`, expr.span);
      return null;
    }
    this.exprMeta.set(expr, { type: T_STRING });
    return expr.value;
  }

  private lookupFieldType(objType: SplType, prop: string, span: Span): SplType {
    if (objType.kind === "error") {
      return this.lookupFieldType(T_ERROR_RECORD, prop, span);
    }
    if (objType.kind === "tagged_union") {
      if (prop === objType.tagField) {
        return makeStrUnion(objType.variants.flatMap((v) => v.tags));
      }
      const fieldTypes: SplType[] = [];
      for (const v of objType.variants) {
        const f = v.record.fields.find((x) => x.name === prop);
        if (!f) {
          this.err(
            "E_UNKNOWN_FIELD",
            `Tagged union field '.${prop}' is not present on all variants; narrow via 'switch x.${objType.tagField}' or 'if x.${objType.tagField} == ...'`,
            span
          );
          return T_JSON;
        }
        fieldTypes.push(f.optional ? makeNullable(f.type) : f.type);
      }
      if (fieldTypes.every((ft) => typesEqual(ft, fieldTypes[0]))) {
        return fieldTypes[0];
      }
      this.err(
        "E_TYPE_MISMATCH",
        `Tagged union field '.${prop}' has differing types across variants; narrow via 'switch x.${objType.tagField}'`,
        span
      );
      return T_JSON;
    }
    if (objType.kind !== "record") {
      this.err("E_TYPE_MISMATCH", `Cannot access property '.${prop}' on type '${canonicalTypeString(objType)}'`, span);
      return T_JSON;
    }
    const f = objType.fields.find((x) => x.name === prop);
    if (!f) {
      this.err("E_UNKNOWN_FIELD", `Record type '${canonicalTypeString(objType)}' has no field '${prop}'`, span);
      return T_JSON;
    }
    return f.optional ? makeNullable(f.type) : f.type;
  }

  private checkIndexTarget(objType: SplType, idxType: SplType, span: Span): SplType {
    if (objType.kind === "list") {
      if (idxType.kind !== "int") {
        this.err("E_TYPE_MISMATCH", "List index must be int", span, "int", canonicalTypeString(idxType));
      }
      return objType.elem;
    }
    if (objType.kind === "string" || objType.kind === "str_union") {
      if (idxType.kind !== "int") {
        this.err("E_TYPE_MISMATCH", "String index must be int", span, "int", canonicalTypeString(idxType));
      }
      return T_STRING;
    }
    if (objType.kind === "map") {
      if (idxType.kind !== "string" && idxType.kind !== "str_union") {
        this.err("E_TYPE_MISMATCH", "Map index must be string", span, "string", canonicalTypeString(idxType));
      }
      return objType.value;
    }
    this.err("E_TYPE_MISMATCH", `Type '${canonicalTypeString(objType)}' is not indexable`, span);
    return T_JSON;
  }

  private checkCallExpr(
    expr: Extract<Expr, { kind: "call" }>,
    scope: Scope,
    finish: (type: SplType, extra?: Partial<ExprMeta>) => SplType
  ): SplType {
    // 1. Namespaced pure built-in: str.*, list.*, map.*, math.*, json.*
    if (
      expr.callee.kind === "prop_access" &&
      !expr.callee.optional &&
      expr.callee.object.kind === "var_ref" &&
      RESERVED_BUILTIN_NS.has(expr.callee.object.name) &&
      !scope.lookup(expr.callee.object.name)
    ) {
      const id = `${expr.callee.object.name}.${expr.callee.property}`;
      return this.checkBuiltinCall(id, expr.args, expr.span, scope, finish);
    }

    // 2. Top-level built-in `len(...)` / `log(...)` or top-level SPL function
    if (expr.callee.kind === "var_ref") {
      const name = expr.callee.name;
      if (name === "len" && !scope.lookup("len") && !this.fnSigs.has("len")) {
        return this.checkBuiltinCall("len", expr.args, expr.span, scope, finish);
      }
      if (name === "log" && !scope.lookup("log") && !this.fnSigs.has("log")) {
        return this.checkBuiltinCall("log", expr.args, expr.span, scope, finish);
      }
      if (EFFECT_NS.has(name)) {
        this.err("E_PARSE_EFFECT", `'${name}' is a reserved effect namespace`, expr.callee.span);
        return finish(T_JSON);
      }
      const sig = this.fnSigs.get(name);
      if (!sig) {
        this.err("E_UNKNOWN_FN", `Unknown function '${name}'`, expr.callee.span);
        for (const a of expr.args) this.checkExpr(a, scope);
        return finish(T_JSON);
      }
      if (this.pureMode) {
        this.err("E_IMPURE_INIT", `Cannot call user function '${name}' in state/input initializer`, expr.span);
      }
      if (sig.isAsync) {
        if (!this.currentFnIsAsync) {
          this.err(
            "E_ASYNC_CALL_IN_SYNC",
            `Cannot call async function '${name}' from a non-async function; declare the caller as 'async fn' and use 'await'`,
            expr.span
          );
        } else if (!this.inAwaitExpr) {
          this.err("E_MISSING_AWAIT", `Async function '${name}' must be called with 'await'`, expr.span);
        }
      }
      if (expr.args.length !== sig.params.length) {
        this.err(
          "E_ARITY",
          `Function '${name}' expects ${sig.params.length} argument(s), got ${expr.args.length}`,
          expr.span
        );
      }
      for (let i = 0; i < expr.args.length; i++) {
        const expT = sig.params[i];
        const argT = this.checkExpr(expr.args[i], scope, expT);
        if (expT && !this.isExprAssignable(expr.args[i], argT, expT)) {
          this.err(
            "E_TYPE_MISMATCH",
            `Argument ${i} to '${name}' expected '${canonicalTypeString(expT)}', got '${canonicalTypeString(argT)}'`,
            expr.args[i].span
          );
        }
      }
      return finish(sig.retType, { fnName: name });
    }

    this.err("E_NOT_CALLABLE", "Only top-level named functions and built-ins are callable in SPL v5", expr.callee.span);
    for (const a of expr.args) this.checkExpr(a, scope);
    return finish(T_JSON);
  }

  private checkBuiltinCall(
    id: string,
    args: Expr[],
    span: Span,
    scope: Scope,
    finish: (type: SplType, extra?: Partial<ExprMeta>) => SplType
  ): SplType {
    const checkArgs = (expectedTypes: SplType[]): SplType[] => {
      if (args.length !== expectedTypes.length) {
        this.err("E_ARITY", `Built-in '${id}' expects ${expectedTypes.length} argument(s), got ${args.length}`, span);
      }
      const actual: SplType[] = [];
      for (let i = 0; i < args.length; i++) {
        const exp = expectedTypes[i];
        const t = this.checkExpr(args[i], scope, exp);
        actual.push(t);
        if (exp && !this.isExprAssignable(args[i], t, exp)) {
          this.err(
            "E_TYPE_MISMATCH",
            `Argument ${i} to '${id}' expected '${canonicalTypeString(exp)}', got '${canonicalTypeString(t)}'`,
            args[i].span
          );
        }
      }
      return actual;
    };

    switch (id) {
      case "len": {
        if (args.length !== 1) {
          this.err("E_ARITY", "len() expects 1 argument", span);
          return finish(T_INT, { builtinId: id });
        }
        const t = this.checkExpr(args[0], scope);
        if (t.kind !== "string" && t.kind !== "str_union" && t.kind !== "list" && t.kind !== "map") {
          this.err("E_TYPE_MISMATCH", `len() requires string, list, or map; got '${canonicalTypeString(t)}'`, args[0].span);
        }
        return finish(T_INT, { builtinId: id });
      }
      case "log": {
        if (this.pureMode) {
          this.err("E_IMPURE_INIT", "log() is forbidden in state/input initializers", span);
        }
        if (args.length < 1) {
          this.err("E_ARITY", "log() expects at least 1 argument", span);
          return finish(T_VOID, { builtinId: id });
        }
        for (let i = 0; i < args.length; i++) {
          const t = this.checkExpr(args[i], scope);
          if (t.kind === "void") {
            this.err("E_TYPE_MISMATCH", `Argument ${i} to 'log' cannot have type void`, args[i].span);
          }
        }
        return finish(T_VOID, { builtinId: id });
      }
      case "str.slice":
        checkArgs([T_STRING, T_INT, T_INT]);
        return finish(T_STRING, { builtinId: id });
      case "str.split":
        checkArgs([T_STRING, T_STRING]);
        return finish(makeList(T_STRING), { builtinId: id });
      case "str.join":
        checkArgs([makeList(T_STRING), T_STRING]);
        return finish(T_STRING, { builtinId: id });
      case "str.trim":
      case "str.lower":
      case "str.upper":
      case "str.base64_encode":
      case "str.base64_decode":
      case "str.url_encode":
        checkArgs([T_STRING]);
        return finish(T_STRING, { builtinId: id });
      case "str.parse_float":
        checkArgs([T_STRING]);
        return finish(makeNullable(T_FLOAT), { builtinId: id });
      case "str.parse_int":
        checkArgs([T_STRING]);
        return finish(makeNullable(T_INT), { builtinId: id });
      case "str.contains":
      case "str.starts_with":
      case "str.ends_with":
        checkArgs([T_STRING, T_STRING]);
        return finish(T_BOOL, { builtinId: id });
      case "str.replace":
        checkArgs([T_STRING, T_STRING, T_STRING]);
        return finish(T_STRING, { builtinId: id });
      case "str.len":
        checkArgs([T_STRING]);
        return finish(T_INT, { builtinId: id });
      case "str.match":
        checkArgs([T_STRING, T_STRING]);
        return finish(makeList(T_STRING), { builtinId: id });
      case "str.fmt": {
        if (args.length < 1) {
          this.err("E_ARITY", "str.fmt expects at least 1 argument (template, ...values)", span);
          return finish(T_STRING, { builtinId: id });
        }
        const tpl = this.checkExpr(args[0], scope, T_STRING);
        if (tpl.kind !== "string" && tpl.kind !== "str_union") {
          this.err("E_TYPE_MISMATCH", "str.fmt first argument must be string", args[0].span);
        }
        for (let i = 1; i < args.length; i++) {
          const vt = this.checkExpr(args[i], scope);
          if (vt.kind === "void") {
            this.err("E_TYPE_MISMATCH", `Argument ${i} to 'str.fmt' cannot have type void`, args[i].span);
          }
        }
        return finish(T_STRING, { builtinId: id });
      }

      // --- NEW-LARK-SPEC `seq.*` (pipe-friendly list transforms) ---
      case "seq.len": {
        if (args.length !== 1) {
          this.err("E_ARITY", "seq.len expects 1 argument", span);
          return finish(T_INT, { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        if (lt.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "seq.len argument must be List[T]", args[0].span);
        }
        return finish(T_INT, { builtinId: id });
      }
      case "seq.slice": {
        if (args.length !== 3) {
          this.err("E_ARITY", "seq.slice expects 3 arguments (list, start, end)", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const s = this.checkExpr(args[1], scope, T_INT);
        const e = this.checkExpr(args[2], scope, T_INT);
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "seq.slice first argument must be List[T]", args[0].span);
        if (s.kind !== "int" || e.kind !== "int") this.err("E_TYPE_MISMATCH", "seq.slice bounds must be Int", span);
        return finish(lt.kind === "list" ? lt : makeList(T_JSON), { builtinId: id });
      }
      case "seq.concat": {
        if (args.length !== 2) {
          this.err("E_ARITY", "seq.concat expects 2 arguments", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const a = this.checkExpr(args[0], scope);
        const b = this.checkExpr(args[1], scope, a.kind === "list" ? a : undefined);
        if (a.kind !== "list" || b.kind !== "list" || !typesEqual(a.elem, b.elem)) {
          this.err("E_TYPE_MISMATCH", "seq.concat requires two List[T] of the same element type", span);
        }
        return finish(a.kind === "list" ? a : makeList(T_JSON), { builtinId: id });
      }
      case "seq.unique": {
        if (args.length !== 1) {
          this.err("E_ARITY", "seq.unique expects 1 argument", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        if (lt.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "seq.unique argument must be List[T]", args[0].span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        return finish(lt, { builtinId: id });
      }
      case "seq.map": {
        if (args.length !== 2) {
          this.err("E_ARITY", "seq.map expects 2 arguments (list, (x) => ...)", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const elemT = lt.kind === "list" ? lt.elem : T_JSON;
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "seq.map first argument must be List[T]", args[0].span);
        const fnT = this.checkExpr(args[1], scope, makeFnType([elemT], T_JSON));
        if (fnT.kind !== "fn" || fnT.params.length !== 1) {
          this.err("E_TYPE_MISMATCH", "seq.map second argument must be a 1-arg lambda `(x) => expr`", args[1].span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        return finish(makeList(fnT.ret), { builtinId: id });
      }
      case "seq.flat_map": {
        if (args.length !== 2) {
          this.err("E_ARITY", "seq.flat_map expects 2 arguments (list, (x) => List[U])", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const elemT = lt.kind === "list" ? lt.elem : T_JSON;
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "seq.flat_map first argument must be List[T]", args[0].span);
        const fnT = this.checkExpr(args[1], scope, makeFnType([elemT], makeList(T_JSON)));
        if (fnT.kind !== "fn" || fnT.params.length !== 1 || fnT.ret.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "seq.flat_map callback must be `(x) => List[U]`", args[1].span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        return finish(fnT.ret, { builtinId: id });
      }
      case "seq.filter":
      case "seq.find": {
        if (args.length !== 2) {
          this.err("E_ARITY", `${id} expects 2 arguments (list, (x) => Bool)`, span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(id === "seq.find" ? makeNullable(T_JSON) : makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const elemT = lt.kind === "list" ? lt.elem : T_JSON;
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", `${id} first argument must be List[T]`, args[0].span);
        const fnT = this.checkExpr(args[1], scope, makeFnType([elemT], T_BOOL));
        if (fnT.kind !== "fn" || fnT.params.length !== 1 || fnT.ret.kind !== "bool") {
          this.err("E_TYPE_MISMATCH", `${id} predicate must be '(x) => Bool'`, args[1].span);
        }
        return finish(id === "seq.find" ? makeNullable(elemT) : lt.kind === "list" ? lt : makeList(T_JSON), {
          builtinId: id,
        });
      }
      case "seq.reduce": {
        if (args.length !== 3) {
          this.err("E_ARITY", "seq.reduce expects 3 arguments (list, init, (acc, x) => ...)", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(T_JSON, { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const elemT = lt.kind === "list" ? lt.elem : T_JSON;
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "seq.reduce first argument must be List[T]", args[0].span);
        const initT = this.checkExpr(args[1], scope);
        const fnT = this.checkExpr(args[2], scope, makeFnType([initT, elemT], initT));
        if (fnT.kind !== "fn" || fnT.params.length !== 2) {
          this.err("E_TYPE_MISMATCH", "seq.reduce callback must be '(acc, x) => U'", args[2].span);
          return finish(initT, { builtinId: id });
        }
        if (!isAssignable(fnT.ret, initT)) {
          this.err(
            "E_TYPE_MISMATCH",
            `seq.reduce callback returned '${canonicalTypeString(fnT.ret)}', expected '${canonicalTypeString(initT)}'`,
            args[2].span
          );
        }
        return finish(initT, { builtinId: id });
      }
      case "seq.sort_by": {
        if (args.length !== 2) {
          this.err("E_ARITY", "seq.sort_by expects 2 arguments (list, (x) => key)", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const elemT = lt.kind === "list" ? lt.elem : T_JSON;
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "seq.sort_by first argument must be List[T]", args[0].span);
        const fnT = this.checkExpr(args[1], scope, makeFnType([elemT], T_JSON));
        if (
          fnT.kind !== "fn" ||
          fnT.params.length !== 1 ||
          (fnT.ret.kind !== "int" &&
            fnT.ret.kind !== "float" &&
            fnT.ret.kind !== "string" &&
            fnT.ret.kind !== "str_union" &&
            fnT.ret.kind !== "bool")
        ) {
          this.err("E_TYPE_MISMATCH", "seq.sort_by key function must return Int, Float, Str, or Bool", args[1].span);
        }
        return finish(lt.kind === "list" ? lt : makeList(T_JSON), { builtinId: id });
      }
      case "seq.group_by": {
        if (args.length !== 2) {
          this.err("E_ARITY", "seq.group_by expects 2 arguments (list, (x) => Str)", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(makeMap(makeList(T_JSON)), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const elemT = lt.kind === "list" ? lt.elem : T_JSON;
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "seq.group_by first argument must be List[T]", args[0].span);
        const fnT = this.checkExpr(args[1], scope, makeFnType([elemT], T_STRING));
        if (
          fnT.kind !== "fn" ||
          fnT.params.length !== 1 ||
          (fnT.ret.kind !== "string" && fnT.ret.kind !== "str_union")
        ) {
          this.err("E_TYPE_MISMATCH", "seq.group_by key function must return Str", args[1].span);
        }
        return finish(makeMap(makeList(elemT)), { builtinId: id });
      }

      // --- NEW-LARK-SPEC `rec.*` (map/record helpers) ---
      case "rec.has": {
        if (args.length !== 2) {
          this.err("E_ARITY", "rec.has expects 2 arguments", span);
          return finish(T_BOOL, { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (mt.kind !== "map" && mt.kind !== "record") {
          this.err("E_TYPE_MISMATCH", "rec.has first argument must be Map or record", args[0].span);
        }
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "rec.has key must be Str", args[1].span);
        return finish(T_BOOL, { builtinId: id });
      }
      case "rec.get": {
        if (args.length !== 2) {
          this.err("E_ARITY", "rec.get expects 2 arguments", span);
          return finish(makeNullable(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "rec.get key must be Str", args[1].span);
        if (mt.kind === "map") return finish(makeNullable(mt.value), { builtinId: id });
        if (mt.kind === "record") return finish(makeNullable(T_JSON), { builtinId: id });
        this.err("E_TYPE_MISMATCH", "rec.get first argument must be Map or record", args[0].span);
        return finish(makeNullable(T_JSON), { builtinId: id });
      }
      case "rec.set": {
        if (args.length !== 3) {
          this.err("E_ARITY", "rec.set expects 3 arguments", span);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "rec.set key must be Str", args[1].span);
        if (mt.kind !== "map") {
          this.err("E_TYPE_MISMATCH", "rec.set first argument must be Map[Str, T]", args[0].span);
          this.checkExpr(args[2], scope);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        const vt = this.checkExpr(args[2], scope, mt.value);
        if (!this.isExprAssignable(args[2], vt, mt.value)) {
          this.err("E_TYPE_MISMATCH", `rec.set value expected '${canonicalTypeString(mt.value)}', got '${canonicalTypeString(vt)}'`, args[2].span);
        }
        return finish(mt, { builtinId: id });
      }
      case "rec.del": {
        if (args.length !== 2) {
          this.err("E_ARITY", "rec.del expects 2 arguments", span);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (mt.kind !== "map") this.err("E_TYPE_MISMATCH", "rec.del first argument must be Map[Str, T]", args[0].span);
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "rec.del key must be Str", args[1].span);
        return finish(mt.kind === "map" ? mt : makeMap(T_JSON), { builtinId: id });
      }
      case "rec.keys": {
        if (args.length !== 1) {
          this.err("E_ARITY", "rec.keys expects 1 argument", span);
          return finish(makeList(T_STRING), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        if (mt.kind !== "map" && mt.kind !== "record") {
          this.err("E_TYPE_MISMATCH", "rec.keys argument must be Map or record", args[0].span);
        }
        return finish(makeList(T_STRING), { builtinId: id });
      }
      case "rec.values": {
        if (args.length !== 1) {
          this.err("E_ARITY", "rec.values expects 1 argument", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        if (mt.kind !== "map") {
          this.err("E_TYPE_MISMATCH", "rec.values argument must be Map[Str, T]", args[0].span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        return finish(makeList(mt.value), { builtinId: id });
      }
      case "rec.entries": {
        if (args.length !== 1) {
          this.err("E_ARITY", "rec.entries expects 1 argument", span);
          return finish(makeList(makeRecord([{ name: "key", type: T_STRING }, { name: "value", type: T_JSON }])), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        if (mt.kind !== "map") {
          this.err("E_TYPE_MISMATCH", "rec.entries argument must be Map[Str, T]", args[0].span);
          return finish(makeList(makeRecord([{ name: "key", type: T_STRING }, { name: "value", type: T_JSON }])), { builtinId: id });
        }
        return finish(makeList(makeRecord([{ name: "key", type: T_STRING }, { name: "value", type: mt.value }])), {
          builtinId: id,
        });
      }
      case "rec.merge": {
        if (args.length !== 2) {
          this.err("E_ARITY", "rec.merge expects 2 arguments", span);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        const a = this.checkExpr(args[0], scope);
        const b = this.checkExpr(args[1], scope, a.kind === "map" ? a : undefined);
        if (a.kind !== "map" || b.kind !== "map" || !typesEqual(a.value, b.value)) {
          this.err("E_TYPE_MISMATCH", "rec.merge requires two Map[Str, T] with matching value types", span);
        }
        return finish(a.kind === "map" ? a : makeMap(T_JSON), { builtinId: id });
      }

      case "list.push": {
        if (args.length !== 2) {
          this.err("E_ARITY", "list.push expects 2 arguments", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        if (lt.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "list.push first argument must be list<T>", args[0].span);
          this.checkExpr(args[1], scope);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const vt = this.checkExpr(args[1], scope, lt.elem);
        if (!this.isExprAssignable(args[1], vt, lt.elem)) {
          this.err("E_TYPE_MISMATCH", `list.push element expected '${canonicalTypeString(lt.elem)}', got '${canonicalTypeString(vt)}'`, args[1].span);
        }
        return finish(lt, { builtinId: id });
      }
      case "list.slice": {
        if (args.length !== 3) {
          this.err("E_ARITY", "list.slice expects 3 arguments", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const s = this.checkExpr(args[1], scope, T_INT);
        const e = this.checkExpr(args[2], scope, T_INT);
        if (lt.kind !== "list") this.err("E_TYPE_MISMATCH", "list.slice first argument must be list<T>", args[0].span);
        if (s.kind !== "int" || e.kind !== "int") this.err("E_TYPE_MISMATCH", "list.slice bounds must be int", span);
        return finish(lt.kind === "list" ? lt : makeList(T_JSON), { builtinId: id });
      }
      case "list.concat": {
        if (args.length !== 2) {
          this.err("E_ARITY", "list.concat expects 2 arguments", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const a = this.checkExpr(args[0], scope);
        const b = this.checkExpr(args[1], scope, a.kind === "list" ? a : undefined);
        if (a.kind !== "list" || b.kind !== "list" || !typesEqual(a.elem, b.elem)) {
          this.err("E_TYPE_MISMATCH", "list.concat requires two list<T> of the same element type", span);
        }
        return finish(a.kind === "list" ? a : makeList(T_JSON), { builtinId: id });
      }
      case "list.contains": {
        if (args.length !== 2) {
          this.err("E_ARITY", "list.contains expects 2 arguments", span);
          return finish(T_BOOL, { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        if (lt.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "list.contains first argument must be list<T>", args[0].span);
          this.checkExpr(args[1], scope);
          return finish(T_BOOL, { builtinId: id });
        }
        const vt = this.checkExpr(args[1], scope, lt.elem);
        if (!this.isExprAssignable(args[1], vt, lt.elem)) {
          this.err("E_TYPE_MISMATCH", `list.contains value expected '${canonicalTypeString(lt.elem)}', got '${canonicalTypeString(vt)}'`, args[1].span);
        }
        return finish(T_BOOL, { builtinId: id });
      }
      case "list.sort_by": {
        if (args.length !== 3) {
          this.err("E_ARITY", 'list.sort_by expects 3 arguments (list, "field_path", "asc" | "desc")', span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const lt = this.checkExpr(args[0], scope);
        const fieldPath = this.requireStringLiteral(args[1], "list.sort_by field");
        const orderUnion = makeStrUnion(["asc", "desc"]);
        const ot = this.checkExpr(args[2], scope, orderUnion);
        if (!this.isExprAssignable(args[2], ot, orderUnion)) {
          this.err(
            "E_TYPE_MISMATCH",
            `list.sort_by order expected '"asc" | "desc"', got '${canonicalTypeString(ot)}'`,
            args[2].span
          );
        }
        if (lt.kind !== "list") {
          this.err("E_TYPE_MISMATCH", "list.sort_by first argument must be list<Record>", args[0].span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        if (fieldPath !== null) {
          let curType: SplType = lt.elem;
          const segs = fieldPath.split(".");
          for (const seg of segs) {
            if (!seg) {
              this.err("E_UNKNOWN_FIELD", `Invalid empty field segment in list.sort_by path '${fieldPath}'`, args[1].span);
              curType = T_JSON;
              break;
            }
            curType = this.lookupFieldType(curType, seg, args[1].span);
          }
          if (
            curType.kind !== "int" &&
            curType.kind !== "float" &&
            curType.kind !== "string" &&
            curType.kind !== "str_union" &&
            curType.kind !== "bool" &&
            curType.kind !== "json"
          ) {
            this.err(
              "E_TYPE_MISMATCH",
              `list.sort_by field '${fieldPath}' has unsortable type '${canonicalTypeString(curType)}' (expected int, float, string, or bool)`,
              args[1].span
            );
          }
        }
        return finish(lt, { builtinId: id });
      }

      case "map.has": {
        if (args.length !== 2) {
          this.err("E_ARITY", "map.has expects 2 arguments", span);
          return finish(T_BOOL, { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (mt.kind !== "map") this.err("E_TYPE_MISMATCH", "map.has first argument must be map<string, T>", args[0].span);
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "map.has key must be string", args[1].span);
        return finish(T_BOOL, { builtinId: id });
      }
      case "map.get": {
        if (args.length !== 2) {
          this.err("E_ARITY", "map.get expects 2 arguments", span);
          return finish(makeNullable(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (mt.kind !== "map") {
          this.err("E_TYPE_MISMATCH", "map.get first argument must be map<string, T>", args[0].span);
          return finish(makeNullable(T_JSON), { builtinId: id });
        }
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "map.get key must be string", args[1].span);
        return finish(makeNullable(mt.value), { builtinId: id });
      }
      case "map.set": {
        if (args.length !== 3) {
          this.err("E_ARITY", "map.set expects 3 arguments", span);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (mt.kind !== "map") {
          this.err("E_TYPE_MISMATCH", "map.set first argument must be map<string, T>", args[0].span);
          this.checkExpr(args[2], scope);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "map.set key must be string", args[1].span);
        const vt = this.checkExpr(args[2], scope, mt.value);
        if (!this.isExprAssignable(args[2], vt, mt.value)) {
          this.err("E_TYPE_MISMATCH", `map.set value expected '${canonicalTypeString(mt.value)}', got '${canonicalTypeString(vt)}'`, args[2].span);
        }
        return finish(mt, { builtinId: id });
      }
      case "map.delete": {
        if (args.length !== 2) {
          this.err("E_ARITY", "map.delete expects 2 arguments", span);
          return finish(makeMap(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        const kt = this.checkExpr(args[1], scope, T_STRING);
        if (mt.kind !== "map") this.err("E_TYPE_MISMATCH", "map.delete first argument must be map<string, T>", args[0].span);
        if (kt.kind !== "string" && kt.kind !== "str_union") this.err("E_TYPE_MISMATCH", "map.delete key must be string", args[1].span);
        return finish(mt.kind === "map" ? mt : makeMap(T_JSON), { builtinId: id });
      }
      case "map.keys": {
        if (args.length !== 1) {
          this.err("E_ARITY", "map.keys expects 1 argument", span);
          return finish(makeList(T_STRING), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        if (mt.kind !== "map") this.err("E_TYPE_MISMATCH", "map.keys argument must be map<string, T>", args[0].span);
        return finish(makeList(T_STRING), { builtinId: id });
      }
      case "map.values": {
        if (args.length !== 1) {
          this.err("E_ARITY", "map.values expects 1 argument", span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        const mt = this.checkExpr(args[0], scope);
        if (mt.kind !== "map") {
          this.err("E_TYPE_MISMATCH", "map.values argument must be map<string, T>", args[0].span);
          return finish(makeList(T_JSON), { builtinId: id });
        }
        return finish(makeList(mt.value), { builtinId: id });
      }

      case "math.abs": {
        if (args.length !== 1) {
          this.err("E_ARITY", "math.abs expects 1 argument", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(T_INT, { builtinId: id });
        }
        const t = this.checkExpr(args[0], scope);
        if (t.kind === "int" || t.kind === "float") return finish(t, { builtinId: id });
        this.err("E_TYPE_MISMATCH", `math.abs expects int or float; got '${canonicalTypeString(t)}'`, args[0].span);
        return finish(T_INT, { builtinId: id });
      }
      case "math.min":
      case "math.max": {
        if (args.length !== 2) {
          this.err("E_ARITY", `${id} expects 2 arguments`, span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(T_INT, { builtinId: id });
        }
        const a = this.checkExpr(args[0], scope);
        const b = this.checkExpr(args[1], scope, a.kind === "int" || a.kind === "float" ? a : undefined);
        if ((a.kind === "int" && b.kind === "int") || (a.kind === "float" && b.kind === "float")) {
          return finish(a, { builtinId: id });
        }
        this.err(
          "E_TYPE_MISMATCH",
          `${id} expects two matching int or float arguments; got '${canonicalTypeString(a)}' and '${canonicalTypeString(b)}'`,
          span
        );
        return finish(a.kind === "float" ? T_FLOAT : T_INT, { builtinId: id });
      }
      case "math.abs_i":
        checkArgs([T_INT]);
        return finish(T_INT, { builtinId: id });
      case "math.abs_f":
      case "math.floor":
      case "math.ceil":
      case "math.round":
        checkArgs([T_FLOAT]);
        return finish(T_FLOAT, { builtinId: id });
      case "math.pow": {
        if (args.length !== 2) {
          this.err("E_ARITY", "math.pow expects 2 arguments", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(T_FLOAT, { builtinId: id });
        }
        const a = this.checkExpr(args[0], scope);
        const b = this.checkExpr(args[1], scope, a.kind === "int" || a.kind === "float" ? a : undefined);
        if ((a.kind === "int" && b.kind === "int") || (a.kind === "float" && b.kind === "float")) {
          return finish(a, { builtinId: id });
        }
        this.err("E_TYPE_MISMATCH", "math.pow expects two matching Int or Float arguments", span);
        return finish(T_FLOAT, { builtinId: id });
      }
      case "math.clamp": {
        if (args.length !== 3) {
          this.err("E_ARITY", "math.clamp expects 3 arguments (value, min, max)", span);
          for (const a of args) this.checkExpr(a, scope);
          return finish(T_INT, { builtinId: id });
        }
        const v = this.checkExpr(args[0], scope);
        const lo = this.checkExpr(args[1], scope, v.kind === "int" || v.kind === "float" ? v : undefined);
        const hi = this.checkExpr(args[2], scope, v.kind === "int" || v.kind === "float" ? v : undefined);
        if (
          (v.kind === "int" && lo.kind === "int" && hi.kind === "int") ||
          (v.kind === "float" && lo.kind === "float" && hi.kind === "float")
        ) {
          return finish(v, { builtinId: id });
        }
        this.err("E_TYPE_MISMATCH", "math.clamp expects three matching Int or Float arguments", span);
        return finish(v.kind === "float" ? T_FLOAT : T_INT, { builtinId: id });
      }
      case "math.min_i":
      case "math.max_i":
        checkArgs([T_INT, T_INT]);
        return finish(T_INT, { builtinId: id });
      case "math.min_f":
      case "math.max_f":
        checkArgs([T_FLOAT, T_FLOAT]);
        return finish(T_FLOAT, { builtinId: id });

      // --- NEW-LARK-SPEC `sys.*` ---
      case "sys.log": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "sys.log() is forbidden in state/input initializers", span);
        if (args.length < 1) {
          this.err("E_ARITY", "sys.log() expects at least 1 argument", span);
          return finish(T_VOID, { builtinId: id });
        }
        for (let i = 0; i < args.length; i++) {
          const t = this.checkExpr(args[i], scope);
          if (t.kind === "void") this.err("E_TYPE_MISMATCH", `Argument ${i} to 'sys.log' cannot be void`, args[i].span);
        }
        return finish(T_VOID, { builtinId: id });
      }
      case "sys.now_ms": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "sys.now_ms() is forbidden in state/input initializers", span);
        checkArgs([]);
        return finish(T_INT, { builtinId: id });
      }
      case "sys.iso_date": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "sys.iso_date() is forbidden in state/input initializers", span);
        checkArgs([]);
        return finish(T_STRING, { builtinId: id });
      }
      case "sys.date_add_days": {
        checkArgs([T_STRING, T_INT]);
        return finish(T_STRING, { builtinId: id });
      }
      case "sys.env": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "sys.env() is forbidden in state/input initializers", span);
        checkArgs([T_STRING]);
        if (this.activeCatalog.env) {
          const allowed = this.activeCatalog.env.allow;
          if (args[0]?.kind === "lit_string") {
            const key = args[0].value;
            if (!allowed.includes(key)) {
              this.err(
                "E_CAPABILITY_DENIED",
                `Environment variable '${key}' is not in catalog [env].allow`,
                args[0].span
              );
            } else {
              this.recordCapability(`env:${key}`);
            }
          } else if (allowed.length === 0) {
            this.err("E_CAPABILITY_DENIED", "Catalog [env].allow is empty; sys.env is denied", span);
          } else {
            this.recordCapability("env:*");
          }
        }
        return finish(makeNullable(T_STRING), { builtinId: id });
      }
      case "sys.sleep_ms": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "sys.sleep_ms() is forbidden in state/input initializers", span);
        if (!this.currentFnIsAsync) {
          this.err("E_ASYNC_CALL_IN_SYNC", "sys.sleep_ms() must be called inside an 'async fn' with 'await'", span);
        } else if (!this.inAwaitExpr) {
          this.err("E_MISSING_AWAIT", "sys.sleep_ms() must be called with 'await'", span);
        }
        checkArgs([T_INT]);
        return finish(T_NULL, { builtinId: id });
      }
      case "sys.http_req": {
        if (this.pureMode) this.err("E_IMPURE_INIT", "sys.http_req() is forbidden in state/input initializers", span);
        if (!this.currentFnIsAsync) {
          this.err("E_ASYNC_CALL_IN_SYNC", "sys.http_req() must be called inside an 'async fn' with 'await'", span);
        } else if (!this.inAwaitExpr) {
          this.err("E_MISSING_AWAIT", "sys.http_req() must be called with 'await'", span);
        }
        if (!this.activeCatalog.web.fetch.enabled) {
          this.err("E_UNKNOWN_CAPABILITY", "sys.http_req requires web.fetch enabled in Signature Catalog", span);
        } else {
          this.recordCapability("web:fetch");
        }
        checkArgs([
          makeStrUnion(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
          T_STRING,
          makeNullable(makeMap(T_STRING)),
          makeNullable(T_STRING),
        ]);
        return finish(T_WEB_FETCH_RESPONSE, { builtinId: id });
      }

      case "json.stringify": {
        if (args.length !== 1) {
          this.err("E_ARITY", "json.stringify expects 1 argument", span);
          return finish(T_STRING, { builtinId: id });
        }
        const vt = this.checkExpr(args[0], scope);
        if (vt.kind === "void") this.err("E_TYPE_MISMATCH", "Cannot json.stringify a void value", args[0].span);
        return finish(T_STRING, { builtinId: id });
      }
      case "json.strip_nulls": {
        if (args.length !== 1) {
          this.err("E_ARITY", "json.strip_nulls expects 1 argument", span);
          return finish(T_JSON, { builtinId: id });
        }
        const vt = this.checkExpr(args[0], scope);
        if (vt.kind === "void") this.err("E_TYPE_MISMATCH", "Cannot json.strip_nulls on a void value", args[0].span);
        return finish(T_JSON, { builtinId: id });
      }
      case "json.parse":
        checkArgs([T_STRING]);
        return finish(T_JSON, { builtinId: id });

      default:
        this.err("E_UNKNOWN_BUILTIN", `Unknown built-in function '${id}'`, span);
        for (const a of args) this.checkExpr(a, scope);
        return finish(T_JSON);
    }
  }
}
