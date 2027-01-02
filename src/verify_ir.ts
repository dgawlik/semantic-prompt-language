// SPL v6 Verification IR & VC Generator (VERIFICATION_SPEC §5–§9)
// Supports both Deductive WP Verification and Bounded Symbolic Execution over
// pure immutable types, explicit Burstall-Bornat heap, two-tier numerics, loops,
// quantifiers, recursive spec termination, and trait LSP subtyping.

import {
  BlockExpr,
  ContractClausesAst,
  Expr,
  FnDecl,
  MatchArm,
  Pattern,
  Span,
  Stmt,
  StructDecl,
} from "./ast.js";
import { CheckedProgram } from "./checker.js";
import { Ty, TY_BIGINT, TY_BOOLEAN, TY_NUMBER, formatTy } from "./types.js";
import {
  MAX_ARRAY_LEN,
  MAX_SAFE_INT,
  MIN_SAFE_INT,
  NumberMode,
  SmtScriptBuilder,
  shortSortTag,
  smtEscapeString,
  smtFpLit,
  smtIntLit,
  smtSanitizeIdent,
} from "./smt_emit.js";

export type VerifyMode = "deductive" | "bounded";

export type VcKind =
  | "requires"
  | "ensures"
  | "assert"
  | "invariant"
  | "invariant_reentrant"
  | "loop_invariant_init"
  | "loop_invariant_preserved"
  | "decreases"
  | "modifies"
  | "div_by_zero"
  | "non_finite"
  | "safe_int_overflow"
  | "index_oob"
  | "panic"
  | "spec_well_defined"
  | "spec_termination"
  | "trait_lsp_pre"
  | "trait_lsp_post"
  | "trait_lsp_frame"
  | "unwind";

export interface TrackedSymbol {
  splName: string;
  smtName: string;
  ty?: Ty;
  isOld?: boolean;
  isRef?: boolean;
}

export interface VerificationCondition {
  id: string;
  fnName: string;
  kind: VcKind;
  code: string;
  message: string;
  span?: Span;
  smt2: string;
  querySymbols: string[];
  trackedSymbols: TrackedSymbol[];
  usesAssume: boolean;
  numberMode: NumberMode;
  isStaticError?: boolean;
}

export interface VcGenOptions {
  mode: VerifyMode;
  bound: number;
  checkTraps: boolean;
  checkTermination: boolean;
  fnFilter?: string;
  forceNumberMode?: NumberMode;
}

interface HeapState {
  alloc: string; // (Array Int Bool)
  fields: Map<string, string>; // "Struct.field" -> (Array Int Sort)
  arrLen: string; // (Array Int Int)
  arrData: Map<string, string>; // elemSortTag -> (Array Int (Array Int ElemSort))
}

interface SymState {
  env: Map<string, { term: string; ty?: Ty }>;
  heap: HeapState;
  pathCond: string[];
  returned: boolean;
  returnBranches: Array<{ cond: string; val: string; heap: HeapState }>;
  usesAssume: boolean;
}

function andAll(conds: string[]): string {
  const filtered = conds.filter((c) => c !== "true");
  if (filtered.length === 0) return "true";
  if (filtered.length === 1) return filtered[0];
  return `(and ${filtered.join(" ")})`;
}

function orAll(conds: string[]): string {
  const filtered = conds.filter((c) => c !== "false");
  if (filtered.length === 0) return "false";
  if (filtered.length === 1) return filtered[0];
  return `(or ${filtered.join(" ")})`;
}

function implies(a: string, b: string): string {
  if (a === "true") return b;
  if (a === "false" || b === "true") return "true";
  return `(=> ${a} ${b})`;
}

function cloneHeap(h: HeapState): HeapState {
  return {
    alloc: h.alloc,
    fields: new Map(h.fields),
    arrLen: h.arrLen,
    arrData: new Map(h.arrData),
  };
}

function cloneState(s: SymState): SymState {
  return {
    env: new Map(s.env),
    heap: cloneHeap(s.heap),
    pathCond: [...s.pathCond],
    returned: s.returned,
    returnBranches: [...s.returnBranches],
    usesAssume: s.usesAssume,
  };
}

/**
 * Inspect a function's AST to decide whether Tier 1 Safe-Int (`safe_int`) or
 * Tier 2 Bit-Precise IEEE-754 (`qf_fp`) should be used (VERIFICATION_SPEC §7.2).
 */
export function detectNumberMode(fn: FnDecl, checked: CheckedProgram): NumberMode {
  let needsFp = false;
  const isNumExpr = (e: Expr): boolean => {
    const ty = checked.exprInfo.get(e)?.type;
    if (!ty) return false;
    const r = checked.solver.resolvePositive(ty);
    return r.kind === "prim" && r.name === "number";
  };

  const visit = (e: Expr): void => {
    if (needsFp) return;
    switch (e.kind) {
      case "num_lit":
        if (!Number.isInteger(e.value) || Math.abs(e.value) > Number(MAX_SAFE_INT)) {
          needsFp = true;
        }
        return;
      case "binary":
        if (isNumExpr(e.left) || isNumExpr(e.right)) {
          if (["/", "%", "**", "&", "|", "^", "<<", ">>", ">>>"].includes(e.op)) {
            needsFp = true;
            return;
          }
        }
        visit(e.left);
        visit(e.right);
        return;
      case "method_call":
        if (
          isNumExpr(e.object) &&
          ["sqrt", "floor", "ceil", "round", "checked_add", "checked_sub", "checked_mul", "checked_div", "checked_rem", "checked_pow", "checked_sqrt"].includes(
            e.method
          )
        ) {
          needsFp = true;
          return;
        }
        visit(e.object);
        e.args.forEach(visit);
        return;
      case "call":
        if (e.callee.kind === "ident" && e.callee.name.startsWith("checked_")) {
          needsFp = true;
          return;
        }
        visit(e.callee);
        e.args.forEach(visit);
        return;
      case "unary":
        visit(e.operand);
        return;
      case "block":
        for (const s of e.stmts) {
          if (s.kind === "let_stmt") visit(s.init);
          else if (s.kind === "assign_stmt") visit(s.value);
          else visit(s.expr);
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
      case "while_expr":
        visit(e.cond);
        e.contracts?.invariants.forEach((i) => visit(i.expr));
        visit(e.body);
        return;
      case "loop_expr":
        e.contracts?.invariants.forEach((i) => visit(i.expr));
        visit(e.body);
        return;
      case "for_expr":
        visit(e.iter);
        e.contracts?.invariants.forEach((i) => visit(i.expr));
        visit(e.body);
        return;
      case "quantifier":
        visit(e.domain);
        visit(e.body);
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
      case "field":
      case "try_prop":
        visit(e.kind === "field" ? e.object : e.expr);
        return;
      case "index":
        visit(e.object);
        visit(e.index);
        return;
      default:
        return;
    }
  };

  visit(fn.body);
  fn.contracts?.requires.forEach((r) => visit(r.expr));
  fn.contracts?.ensures.forEach((en) => visit(en.expr));
  return needsFp ? "qf_fp" : "safe_int";
}

function collectMutatedVars(block: BlockExpr): Set<string> {
  const out = new Set<string>();
  const walkStmt = (s: Stmt): void => {
    if (s.kind === "assign_stmt") {
      if (s.target.kind === "lv_ident") out.add(s.target.name);
    } else if (s.kind === "expr_stmt") {
      walkExpr(s.expr);
    }
  };
  const walkExpr = (e: Expr): void => {
    if (e.kind === "block") {
      e.stmts.forEach(walkStmt);
      if (e.tail) walkExpr(e.tail);
    } else if (e.kind === "if_expr") {
      walkExpr(e.thenBranch);
      if (e.elseBranch) walkExpr(e.elseBranch);
    } else if (e.kind === "match_expr") {
      e.arms.forEach((a) => walkExpr(a.body));
    } else if (e.kind === "while_expr" || e.kind === "loop_expr" || e.kind === "for_expr") {
      walkExpr(e.body);
    }
  };
  walkExpr(block);
  return out;
}

function collectCalledFunctions(expr: Expr, out = new Set<string>()): Set<string> {
  switch (expr.kind) {
    case "call":
      if (expr.callee.kind === "ident") out.add(expr.callee.name);
      collectCalledFunctions(expr.callee, out);
      expr.args.forEach((a) => collectCalledFunctions(a, out));
      return out;
    case "method_call":
      collectCalledFunctions(expr.object, out);
      expr.args.forEach((a) => collectCalledFunctions(a, out));
      return out;
    case "binary":
    case "pipe":
      collectCalledFunctions(expr.left, out);
      collectCalledFunctions(expr.right, out);
      return out;
    case "unary":
      return collectCalledFunctions(expr.operand, out);
    case "block":
      expr.stmts.forEach((s) => {
        if (s.kind === "let_stmt") collectCalledFunctions(s.init, out);
        else if (s.kind === "assign_stmt") collectCalledFunctions(s.value, out);
        else collectCalledFunctions(s.expr, out);
      });
      if (expr.tail) collectCalledFunctions(expr.tail, out);
      return out;
    case "if_expr":
      collectCalledFunctions(expr.cond, out);
      collectCalledFunctions(expr.thenBranch, out);
      if (expr.elseBranch) collectCalledFunctions(expr.elseBranch, out);
      return out;
    case "match_expr":
      collectCalledFunctions(expr.scrutinee, out);
      expr.arms.forEach((a) => {
        if (a.guard) collectCalledFunctions(a.guard, out);
        collectCalledFunctions(a.body, out);
      });
      return out;
    case "while_expr":
      collectCalledFunctions(expr.cond, out);
      collectCalledFunctions(expr.body, out);
      return out;
    case "loop_expr":
      collectCalledFunctions(expr.body, out);
      return out;
    case "for_expr":
      collectCalledFunctions(expr.iter, out);
      collectCalledFunctions(expr.body, out);
      return out;
    case "quantifier":
      collectCalledFunctions(expr.domain, out);
      collectCalledFunctions(expr.body, out);
      return out;
    case "field":
      return collectCalledFunctions(expr.object, out);
    case "index":
      collectCalledFunctions(expr.object, out);
      return collectCalledFunctions(expr.index, out);
    case "try_prop":
    case "is_expr":
      return collectCalledFunctions(expr.expr, out);
    case "return_expr":
      return expr.value ? collectCalledFunctions(expr.value, out) : out;
    case "array_lit":
    case "tuple_lit":
      expr.elems.forEach((e) => collectCalledFunctions(e, out));
      return out;
    case "record_lit":
      expr.fields.forEach((f) => collectCalledFunctions(f.value, out));
      return out;
    case "struct_lit":
      if (expr.base) collectCalledFunctions(expr.base, out);
      expr.fields.forEach((f) => collectCalledFunctions(f.value, out));
      return out;
    default:
      return out;
  }
}

function findRecursiveFunctions(checked: CheckedProgram): Set<string> {
  const graph = new Map<string, Set<string>>();
  for (const [name, info] of checked.functions) {
    if (!info.decl) continue;
    graph.set(name, collectCalledFunctions(info.decl.body));
  }
  const recursive = new Set<string>();
  for (const start of graph.keys()) {
    const visited = new Set<string>();
    const stack = [...(graph.get(start) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === start) {
        recursive.add(start);
        break;
      }
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of graph.get(cur) ?? []) stack.push(nxt);
    }
  }
  return recursive;
}

function collectSpecReferencedFunctions(checked: CheckedProgram): Set<string> {
  const referenced = new Set<string>();
  const scanContracts = (c?: ContractClausesAst): void => {
    if (!c) return;
    c.requires.forEach((r) => collectCalledFunctions(r.expr, referenced));
    c.ensures.forEach((e) => collectCalledFunctions(e.expr, referenced));
    c.decreases.forEach((d) => d.exprs.forEach((x) => collectCalledFunctions(x, referenced)));
  };
  for (const info of checked.functions.values()) scanContracts(info.decl?.contracts);
  for (const s of checked.structs.values()) {
    s.invariants?.forEach((i) => collectCalledFunctions(i.expr, referenced));
  }
  for (const t of checked.traits.values()) {
    t.methods.forEach((m) => scanContracts(m.contracts));
  }
  for (const ti of checked.traitImpls) {
    ti.impl.methods.forEach((m) => scanContracts(m.contracts));
  }
  for (const methods of checked.inherentMethods.values()) {
    for (const m of methods.values()) scanContracts(m.contracts);
  }
  return referenced;
}

/**
 * Main entry: generate all Verification Conditions for a `CheckedProgram`.
 */
export function generateVerificationConditions(
  checked: CheckedProgram,
  options: VcGenOptions
): VerificationCondition[] {
  const vcs: VerificationCondition[] = [];
  const recursiveFns = findRecursiveFunctions(checked);
  const specFns = collectSpecReferencedFunctions(checked);

  // V7: Check termination requirement on recursive functions referenced inside specifications
  for (const fnName of specFns) {
    if (recursiveFns.has(fnName)) {
      const fn = checked.functions.get(fnName)?.decl;
      if (fn && (!fn.contracts?.decreases || fn.contracts.decreases.length === 0)) {
        vcs.push({
          id: `${fnName}::spec_termination`,
          fnName,
          kind: "spec_termination",
          code: "E_SPEC_NON_TERMINATING",
          message: `Recursive function '${fnName}' is called inside a specification clause without a 'decreases' termination measure (VERIFICATION_SPEC §5.4)`,
          span: fn.span,
          smt2: "; Static termination error: missing decreases clause",
          querySymbols: [],
          trackedSymbols: [],
          usesAssume: false,
          numberMode: "safe_int",
          isStaticError: true,
        });
      }
    }
  }

  // Verify top-level functions
  for (const [name, info] of checked.functions) {
    if (options.fnFilter && !name.includes(options.fnFilter)) continue;
    const fn = info.decl;
    if (!fn) continue;
    const hasContracts = Boolean(
      fn.contracts &&
        (fn.contracts.requires.length > 0 ||
          fn.contracts.ensures.length > 0 ||
          fn.contracts.modifies.length > 0 ||
          fn.contracts.decreases.length > 0)
    );
    const hasBodyAsserts = exprContainsAssertOrLoopContract(fn.body);
    if (!hasContracts && !hasBodyAsserts && !options.checkTraps && options.mode !== "bounded") {
      continue;
    }
    const numMode = options.forceNumberMode ?? detectNumberMode(fn, checked);
    const fnVcs = verifyFunctionDecl(checked, name, fn, info.params, info.retType, undefined, options, numMode, recursiveFns);
    vcs.push(...fnVcs);
  }

  // Verify inherent impl methods
  for (const [structName, methods] of checked.inherentMethods) {
    const sDecl = checked.structs.get(structName);
    for (const [mName, fn] of methods) {
      const fullName = `${structName}.${mName}`;
      if (options.fnFilter && !fullName.includes(options.fnFilter)) continue;
      const hasContracts = Boolean(fn.contracts || sDecl?.invariants?.length);
      if (!hasContracts && !exprContainsAssertOrLoopContract(fn.body) && !options.checkTraps && options.mode !== "bounded") {
        continue;
      }
      const selfTy = buildStructTyForVerify(checked, structName);
      const params = fn.params.map((p) => ({
        name: p.name,
        type: checked.exprInfo.get(fn.body)?.type ? resolveParamTySimple(checked, p.type) : TY_BIGINT,
      }));
      const retTy = fn.retType ? resolveParamTySimple(checked, fn.retType) : checked.exprInfo.get(fn.body)?.type ?? TY_BIGINT;
      const numMode = options.forceNumberMode ?? detectNumberMode(fn, checked);
      const fnVcs = verifyFunctionDecl(checked, fullName, fn, params, retTy, { name: structName, ty: selfTy, decl: sDecl }, options, numMode, recursiveFns);
      vcs.push(...fnVcs);
    }
  }

  // Verify trait impl methods + Trait LSP Behavioral Subtyping (VERIFICATION_SPEC §9.1)
  for (const ti of checked.traitImpls) {
    const tDecl = checked.traits.get(ti.traitName);
    const selfTy = buildStructTyForVerify(checked, ti.targetName);
    const sDecl = checked.structs.get(ti.targetName);
    for (const m of ti.impl.methods) {
      const fullName = `${ti.traitName}::${ti.targetName}.${m.name}`;
      if (options.fnFilter && !fullName.includes(options.fnFilter)) continue;
      const traitSig = tDecl?.methods.find((tm) => tm.name === m.name);
      const params = m.params.map((p) => ({ name: p.name, type: resolveParamTySimple(checked, p.type) }));
      const retTy = m.retType ? resolveParamTySimple(checked, m.retType) : checked.exprInfo.get(m.body)?.type ?? TY_BIGINT;

      if (traitSig?.contracts) {
        vcs.push(...verifyTraitLsp(checked, fullName, traitSig.contracts, m, params, retTy, { name: ti.targetName, ty: selfTy, decl: sDecl }));
      }
      if (m.contracts || traitSig?.contracts || sDecl?.invariants?.length || exprContainsAssertOrLoopContract(m.body)) {
        // Merge inherited trait requires if impl didn't override requires
        const effectiveFn: FnDecl =
          traitSig?.contracts && (!m.contracts || m.contracts.requires.length === 0)
            ? {
                ...m,
                contracts: {
                  requires: traitSig.contracts.requires,
                  ensures: [...(m.contracts?.ensures ?? []), ...traitSig.contracts.ensures],
                  modifies: m.contracts?.modifies ?? traitSig.contracts.modifies,
                  decreases: m.contracts?.decreases ?? traitSig.contracts.decreases,
                },
              }
            : m;
        const numMode = options.forceNumberMode ?? detectNumberMode(effectiveFn, checked);
        vcs.push(
          ...verifyFunctionDecl(
            checked,
            fullName,
            effectiveFn,
            params,
            retTy,
            { name: ti.targetName, ty: selfTy, decl: sDecl },
            options,
            numMode,
            recursiveFns
          )
        );
      }
    }
  }

  return vcs;
}

function resolveParamTySimple(checked: CheckedProgram, ast?: { kind: string; name?: string; elem?: unknown; elems?: unknown[] }): Ty {
  if (!ast) return TY_BIGINT;
  if (ast.kind === "t_prim") {
    if (ast.name === "bigint") return TY_BIGINT;
    if (ast.name === "number") return TY_NUMBER;
    if (ast.name === "boolean") return TY_BOOLEAN;
    if (ast.name === "string") return { kind: "prim", name: "string" };
    if (ast.name === "Null") return { kind: "prim", name: "Null" };
  }
  if (ast.kind === "t_array") {
    return { kind: "array", elem: resolveParamTySimple(checked, ast.elem as { kind: string }) };
  }
  if (ast.kind === "t_readonly_array") {
    return { kind: "readonly_array", elem: resolveParamTySimple(checked, ast.elem as { kind: string }) };
  }
  if (ast.kind === "t_named" && ast.name) {
    if (checked.structs.has(ast.name)) return buildStructTyForVerify(checked, ast.name);
    if (checked.enums.has(ast.name)) return { kind: "enum", name: ast.name, typeArgs: [] };
  }
  return TY_BIGINT;
}

function buildStructTyForVerify(checked: CheckedProgram, name: string): Ty {
  const s = checked.structs.get(name);
  if (!s) return { kind: "struct", name, typeArgs: [], fields: new Map() };
  const fields = new Map<string, Ty>();
  for (const f of s.fields) {
    fields.set(f.name, resolveParamTySimple(checked, f.type));
  }
  return {
    kind: "struct",
    name,
    typeArgs: [],
    fields,
    isReadonly: s.isReadonly,
    invariantFields: checked.structInvariantFields.get(name),
  };
}

function exprContainsAssertOrLoopContract(expr: Expr): boolean {
  switch (expr.kind) {
    case "call":
      if (expr.callee.kind === "ident" && (expr.callee.name === "assert" || expr.callee.name === "assume" || expr.callee.name === "panic")) {
        return true;
      }
      return exprContainsAssertOrLoopContract(expr.callee) || expr.args.some(exprContainsAssertOrLoopContract);
    case "block":
      return (
        expr.stmts.some((s) =>
          s.kind === "let_stmt"
            ? exprContainsAssertOrLoopContract(s.init)
            : s.kind === "assign_stmt"
              ? exprContainsAssertOrLoopContract(s.value)
              : exprContainsAssertOrLoopContract(s.expr)
        ) || Boolean(expr.tail && exprContainsAssertOrLoopContract(expr.tail))
      );
    case "if_expr":
      return (
        exprContainsAssertOrLoopContract(expr.cond) ||
        exprContainsAssertOrLoopContract(expr.thenBranch) ||
        Boolean(expr.elseBranch && exprContainsAssertOrLoopContract(expr.elseBranch))
      );
    case "match_expr":
      return exprContainsAssertOrLoopContract(expr.scrutinee) || expr.arms.some((a) => exprContainsAssertOrLoopContract(a.body));
    case "while_expr":
    case "loop_expr":
    case "for_expr":
      return Boolean(expr.contracts) || exprContainsAssertOrLoopContract(expr.body);
    default:
      return false;
  }
}

// ============================================================================
// Core Per-Function Symbolic Execution / WP VC Engine
// ============================================================================

interface SelfContext {
  name: string;
  ty: Ty;
  decl?: StructDecl;
}

function verifyFunctionDecl(
  checked: CheckedProgram,
  fnName: string,
  fn: FnDecl,
  params: Array<{ name: string; type: Ty }>,
  retTy: Ty,
  selfCtx: SelfContext | undefined,
  options: VcGenOptions,
  numberMode: NumberMode,
  recursiveFns: Set<string>
): VerificationCondition[] {
  const vcs: VerificationCondition[] = [];
  let vcSeq = 0;

  const baseSmt = new SmtScriptBuilder(checked, numberMode);
  const trackedSymbols: TrackedSymbol[] = [];

  // Initialize pre-state heap (Burstall-Bornat per-field maps)
  const initHeap = (): HeapState => {
    const alloc = baseSmt.declareConst("H_alloc_0", "(Array Int Bool)");
    const arrLen = baseSmt.declareConst("H_arr_len_0", "(Array Int Int)");
    const fields = new Map<string, string>();
    const arrData = new Map<string, string>();

    for (const [sName, sDecl] of checked.structs) {
      if (sDecl.isReadonly) continue;
      for (const f of sDecl.fields) {
        const fTy = resolveParamTySimple(checked, f.type);
        const fSort = baseSmt.sortForTy(fTy);
        const mapName = baseSmt.declareConst(`H_${smtSanitizeIdent(sName)}_${smtSanitizeIdent(f.name)}_0`, `(Array Int ${fSort})`);
        fields.set(`${sName}.${f.name}`, mapName);
      }
    }
    return { alloc, fields, arrLen, arrData };
  };

  const getFieldMap = (heap: HeapState, smt: SmtScriptBuilder, structName: string, fieldName: string, fieldTy?: Ty): string => {
    const key = `${structName}.${fieldName}`;
    let m = heap.fields.get(key);
    if (!m) {
      const fSort = smt.sortForTy(fieldTy);
      m = smt.declareConst(`H_${smtSanitizeIdent(structName)}_${smtSanitizeIdent(fieldName)}_0`, `(Array Int ${fSort})`);
      heap.fields.set(key, m);
    }
    return m;
  };

  const getArrDataMap = (heap: HeapState, smt: SmtScriptBuilder, elemTy?: Ty): string => {
    const elemSort = smt.sortForTy(elemTy);
    const tag = shortSortTag(elemSort);
    let m = heap.arrData.get(tag);
    if (!m) {
      m = smt.declareConst(`H_arr_data_${tag}_0`, `(Array Int (Array Int ${elemSort}))`);
      heap.arrData.set(tag, m);
    }
    return m;
  };

  const entryHeap = initHeap();
  const entryEnv = new Map<string, { term: string; ty?: Ty }>();
  const entryAssumptions: string[] = [];

  const assumeTypeWellFormed = (term: string, ty: Ty, heap: HeapState, smt: SmtScriptBuilder): void => {
    const r = checked.solver.resolvePositive(ty);
    if (r.kind === "prim" && r.name === "number") {
      if (numberMode === "safe_int") {
        entryAssumptions.push(`(<= ${smtIntLit(MIN_SAFE_INT)} ${term})`);
        entryAssumptions.push(`(<= ${term} ${smtIntLit(MAX_SAFE_INT)})`);
      } else {
        entryAssumptions.push(`(spl_fp_valid_input ${term})`);
      }
    } else if (r.kind === "array") {
      entryAssumptions.push(`(select ${heap.alloc} ${term})`);
      entryAssumptions.push(`(<= 0 (select ${heap.arrLen} ${term}))`);
      entryAssumptions.push(`(<= (select ${heap.arrLen} ${term}) ${smtIntLit(MAX_ARRAY_LEN)})`);
    } else if (r.kind === "readonly_array") {
      const dt = smt.sortForTy(r);
      entryAssumptions.push(`(<= 0 (${dt}_len ${term}))`);
      entryAssumptions.push(`(<= (${dt}_len ${term}) ${smtIntLit(MAX_ARRAY_LEN)})`);
    } else if (r.kind === "struct") {
      const sDecl = checked.structs.get(r.name);
      if (sDecl && !sDecl.isReadonly) {
        entryAssumptions.push(`(select ${heap.alloc} ${term})`);
        // Assume struct invariants hold on entry for all struct parameters!
        if (sDecl.invariants && sDecl.invariants.length > 0) {
          const invState: SymState = {
            env: new Map([["self", { term, ty }]]),
            heap,
            pathCond: [],
            returned: false,
            returnBranches: [],
            usesAssume: false,
          };
          for (const inv of sDecl.invariants) {
            const invTerm = lowerExprPure(inv.expr, invState, heap, smt);
            entryAssumptions.push(invTerm);
          }
        }
      } else if (sDecl?.isReadonly && sDecl.invariants && sDecl.invariants.length > 0) {
        const invState: SymState = {
          env: new Map([["self", { term, ty }]]),
          heap,
          pathCond: [],
          returned: false,
          returnBranches: [],
          usesAssume: false,
        };
        for (const inv of sDecl.invariants) {
          entryAssumptions.push(lowerExprPure(inv.expr, invState, heap, smt));
        }
      }
    }
  };

  // Declare symbolic parameters
  if (selfCtx && fn.hasSelf) {
    const sort = baseSmt.sortForTy(selfCtx.ty);
    const sym = baseSmt.declareConst("p_self", sort, true);
    entryEnv.set("self", { term: sym, ty: selfCtx.ty });
    trackedSymbols.push({ splName: "self", smtName: sym, ty: selfCtx.ty, isRef: !selfCtx.decl?.isReadonly });
  }
  for (const p of params) {
    const sort = baseSmt.sortForTy(p.type);
    const sym = baseSmt.declareConst(`p_${smtSanitizeIdent(p.name)}`, sort, true);
    entryEnv.set(p.name, { term: sym, ty: p.type });
    const r = checked.solver.resolvePositive(p.type);
    const isRef = r.kind === "array" || (r.kind === "struct" && !checked.structs.get(r.name)?.isReadonly);
    trackedSymbols.push({ splName: p.name, smtName: sym, ty: p.type, isRef });
  }

  // Helper to lower pure specification expressions (with optional `oldHeap`)
  const lowerExprPure = (
    expr: Expr,
    st: SymState,
    oldHeap: HeapState,
    smt: SmtScriptBuilder,
    inOld = false,
    onCheck?: (kind: VcKind, code: string, msg: string, cond: string, span?: Span) => void
  ): string => {
    const activeHeap = inOld ? oldHeap : st.heap;
    const ty = checked.exprInfo.get(expr)?.type;

    switch (expr.kind) {
      case "bigint_lit":
        return smtIntLit(expr.value);
      case "num_lit":
        return numberMode === "qf_fp" ? smtFpLit(expr.value) : smtIntLit(BigInt(Math.trunc(expr.value)));
      case "bool_lit":
        return expr.value ? "true" : "false";
      case "str_lit":
        return smtEscapeString(expr.value);
      case "null_lit":
        return "0";
      case "ident": {
        if (expr.name === "None") {
          const dt = smt.sortForTy(ty);
          const tag = dt.startsWith("Option_") ? dt.slice("Option_".length) : "Int";
          return `None_${tag}`;
        }
        const b = st.env.get(expr.name);
        if (b) return b.term;
        return smt.declareConst(`free_${smtSanitizeIdent(expr.name)}`, smt.sortForTy(ty));
      }
      case "path_expr": {
        if (expr.segments.length === 2) {
          const [head, tail] = expr.segments;
          if (head === "Option" && tail === "None") {
            const dt = smt.sortForTy(ty);
            const tag = dt.startsWith("Option_") ? dt.slice("Option_".length) : "Int";
            return `None_${tag}`;
          }
          if (head === "Ordering") return `Ordering_${tail}`;
          if (checked.enums.has(head)) {
            smt.ensureEnumDatatype(head);
            return `Enum_${smtSanitizeIdent(head)}_${smtSanitizeIdent(tail)}`;
          }
        }
        return smt.declareConst(smt.fresh("path"), smt.sortForTy(ty));
      }
      case "unary": {
        const sub = lowerExprPure(expr.operand, st, oldHeap, smt, inOld, onCheck);
        if (expr.op === "!") return `(not ${sub})`;
        if (expr.op === "-") {
          const opTy = checked.exprInfo.get(expr.operand)?.type;
          const r = opTy ? checked.solver.resolvePositive(opTy) : undefined;
          if (r?.kind === "prim" && r.name === "number" && numberMode === "qf_fp") {
            return `(spl_fp_norm (fp.neg ${sub}))`;
          }
          return `(- ${sub})`;
        }
        return smt.declareConst(smt.fresh("unop"), smt.sortForTy(ty));
      }
      case "binary": {
        if (expr.op === "and") {
          const l = lowerExprPure(expr.left, st, oldHeap, smt, inOld, onCheck);
          // Short-circuit well-definedness: RHS checks are guarded by LHS!
          const rhsState = cloneState(st);
          rhsState.pathCond.push(l);
          const r = lowerExprPure(expr.right, rhsState, oldHeap, smt, inOld, (k, c, m, cond, sp) =>
            onCheck?.(k, c, m, implies(l, cond), sp)
          );
          return `(and ${l} ${r})`;
        }
        if (expr.op === "or") {
          const l = lowerExprPure(expr.left, st, oldHeap, smt, inOld, onCheck);
          const rhsState = cloneState(st);
          rhsState.pathCond.push(`(not ${l})`);
          const r = lowerExprPure(expr.right, rhsState, oldHeap, smt, inOld, (k, c, m, cond, sp) =>
            onCheck?.(k, c, m, implies(`(not ${l})`, cond), sp)
          );
          return `(or ${l} ${r})`;
        }
        const l = lowerExprPure(expr.left, st, oldHeap, smt, inOld, onCheck);
        const r = lowerExprPure(expr.right, st, oldHeap, smt, inOld, onCheck);
        const lTy = checked.exprInfo.get(expr.left)?.type;
        const lRes = lTy ? checked.solver.resolvePositive(lTy) : undefined;
        const isNum = lRes?.kind === "prim" && lRes.name === "number";

        if (isNum && numberMode === "qf_fp") {
          switch (expr.op) {
            case "+":
            case "-":
            case "*":
            case "/":
            case "%": {
              if (expr.op === "/" || expr.op === "%") {
                onCheck?.("div_by_zero", "E_VERIFY_DIV_BY_ZERO", "Possible division or remainder by zero", `(not (fp.isZero ${r}))`, expr.span);
              }
              const fpOp =
                expr.op === "+"
                  ? `(fp.add RNE ${l} ${r})`
                  : expr.op === "-"
                    ? `(fp.sub RNE ${l} ${r})`
                    : expr.op === "*"
                      ? `(fp.mul RNE ${l} ${r})`
                      : expr.op === "/"
                        ? `(fp.div RNE ${l} ${r})`
                        : `(fp.rem ${l} ${r})`;
              onCheck?.("non_finite", "E_VERIFY_NON_FINITE", "Floating-point operation may produce NaN or ±Infinity", `(spl_fp_finite ${fpOp})`, expr.span);
              return `(spl_fp_norm ${fpOp})`;
            }
            case "==":
              return `(fp.eq ${l} ${r})`;
            case "!=":
              return `(not (fp.eq ${l} ${r}))`;
            case "<":
              return `(fp.lt ${l} ${r})`;
            case "<=":
              return `(fp.leq ${l} ${r})`;
            case ">":
              return `(fp.gt ${l} ${r})`;
            case ">=":
              return `(fp.geq ${l} ${r})`;
          }
        }

        // Integer / BigInt / Safe-Int / Equality semantics
        switch (expr.op) {
          case "+": {
            const res = `(+ ${l} ${r})`;
            if (isNum) {
              onCheck?.(
                "safe_int_overflow",
                "E_VERIFY_SAFE_INT_OVERFLOW",
                "Safe-integer addition may exceed IEEE-754 exact integer range [-2^53+1, 2^53-1]",
                `(and (<= ${smtIntLit(MIN_SAFE_INT)} ${res}) (<= ${res} ${smtIntLit(MAX_SAFE_INT)}))`,
                expr.span
              );
            }
            return res;
          }
          case "-": {
            const res = `(- ${l} ${r})`;
            if (isNum) {
              onCheck?.(
                "safe_int_overflow",
                "E_VERIFY_SAFE_INT_OVERFLOW",
                "Safe-integer subtraction may exceed IEEE-754 exact integer range [-2^53+1, 2^53-1]",
                `(and (<= ${smtIntLit(MIN_SAFE_INT)} ${res}) (<= ${res} ${smtIntLit(MAX_SAFE_INT)}))`,
                expr.span
              );
            }
            return res;
          }
          case "*": {
            const res = `(* ${l} ${r})`;
            if (isNum) {
              onCheck?.(
                "safe_int_overflow",
                "E_VERIFY_SAFE_INT_OVERFLOW",
                "Safe-integer multiplication may exceed IEEE-754 exact integer range [-2^53+1, 2^53-1]",
                `(and (<= ${smtIntLit(MIN_SAFE_INT)} ${res}) (<= ${res} ${smtIntLit(MAX_SAFE_INT)}))`,
                expr.span
              );
            }
            return res;
          }
          case "/":
            smt.markUsesTdiv();
            onCheck?.("div_by_zero", "E_VERIFY_DIV_BY_ZERO", "Possible division by zero", `(not (= ${r} 0))`, expr.span);
            return `(spl_tdiv ${l} ${r})`;
          case "%":
            smt.markUsesTdiv();
            onCheck?.("div_by_zero", "E_VERIFY_DIV_BY_ZERO", "Possible remainder by zero", `(not (= ${r} 0))`, expr.span);
            return `(spl_trem ${l} ${r})`;
          case "==":
            return `(= ${l} ${r})`;
          case "!=":
            return `(not (= ${l} ${r}))`;
          case "<":
            return `(< ${l} ${r})`;
          case "<=":
            return `(<= ${l} ${r})`;
          case ">":
            return `(> ${l} ${r})`;
          case ">=":
            return `(>= ${l} ${r})`;
          default:
            return smt.declareConst(smt.fresh("binop"), smt.sortForTy(ty));
        }
      }
      case "field": {
        const obj = lowerExprPure(expr.object, st, oldHeap, smt, inOld, onCheck);
        const objTy = checked.exprInfo.get(expr.object)?.type;
        const objRes = objTy ? checked.solver.resolvePositive(objTy) : undefined;
        if (objRes?.kind === "tuple" && /^\d+$/.test(expr.field)) {
          const dt = smt.sortForTy(objRes);
          return `(${dt}_f${expr.field} ${obj})`;
        }
        if (objRes?.kind === "struct") {
          if (objRes.name === "Range") {
            return `(SplRange_${expr.field} ${obj})`;
          }
          const sDecl = checked.structs.get(objRes.name);
          if (sDecl?.isReadonly) {
            const dt = smt.sortForTy(objRes);
            return `(${dt}_${smtSanitizeIdent(expr.field)} ${obj})`;
          }
          const fMap = getFieldMap(activeHeap, smt, objRes.name, expr.field, ty);
          return `(select ${fMap} ${obj})`;
        }
        return smt.declareConst(smt.fresh(`fld_${expr.field}`), smt.sortForTy(ty));
      }
      case "index": {
        const obj = lowerExprPure(expr.object, st, oldHeap, smt, inOld, onCheck);
        const idx = lowerExprPure(expr.index, st, oldHeap, smt, inOld, onCheck);
        const objTy = checked.exprInfo.get(expr.object)?.type;
        const objRes = objTy ? checked.solver.resolvePositive(objTy) : undefined;
        if (objRes?.kind === "array") {
          const dt = smt.ensureEnumDatatype("Option", [objRes.elem]);
          const tag = dt.slice("Option_".length);
          const dataMap = getArrDataMap(activeHeap, smt, objRes.elem);
          const len = `(select ${activeHeap.arrLen} ${obj})`;
          return `(ite (and (<= 0 ${idx}) (< ${idx} ${len})) (Some_${tag} (select (select ${dataMap} ${obj}) ${idx})) None_${tag})`;
        }
        if (objRes?.kind === "readonly_array") {
          const roDt = smt.sortForTy(objRes);
          const optDt = smt.ensureEnumDatatype("Option", [objRes.elem]);
          const tag = optDt.slice("Option_".length);
          return `(ite (and (<= 0 ${idx}) (< ${idx} (${roDt}_len ${obj}))) (Some_${tag} (select (${roDt}_data ${obj}) ${idx})) None_${tag})`;
        }
        return smt.declareConst(smt.fresh("idx"), smt.sortForTy(ty));
      }
      case "tuple_lit": {
        const dt = smt.sortForTy(ty);
        const elems = expr.elems.map((e) => lowerExprPure(e, st, oldHeap, smt, inOld, onCheck));
        return `(mk_${dt} ${elems.join(" ")})`;
      }
      case "struct_lit": {
        if (expr.variant) {
          const dt = smt.ensureEnumDatatype(expr.name);
          const eDecl = checked.enums.get(expr.name);
          const v = eDecl?.variants.find((x) => x.name === expr.variant);
          if (v && v.payload.kind === "struct") {
            const byName = new Map(expr.fields.map((f) => [f.name, lowerExprPure(f.value, st, oldHeap, smt, inOld, onCheck)]));
            const ordered = v.payload.fields.map((f) => byName.get(f.name) ?? "0");
            return `(${dt}_${smtSanitizeIdent(expr.variant)} ${ordered.join(" ")})`;
          }
        }
        const sDecl = checked.structs.get(expr.name);
        if (sDecl?.isReadonly) {
          const dt = smt.sortForTy(ty);
          const baseTerm = expr.base ? lowerExprPure(expr.base, st, oldHeap, smt, inOld, onCheck) : undefined;
          const byName = new Map(expr.fields.map((f) => [f.name, lowerExprPure(f.value, st, oldHeap, smt, inOld, onCheck)]));
          const ordered = sDecl.fields.map(
            (f) => byName.get(f.name) ?? `(${dt}_${smtSanitizeIdent(f.name)} ${baseTerm!})`
          );
          return `(mk_${dt} ${ordered.join(" ")})`;
        }
        return smt.declareConst(smt.fresh(`struct_${expr.name}`), smt.sortForTy(ty));
      }
      case "method_call": {
        const mc = checked.exprInfo.get(expr)?.methodCall;
        const obj = lowerExprPure(expr.object, st, oldHeap, smt, inOld, onCheck);
        const objTy = checked.exprInfo.get(expr.object)?.type;
        const objRes = objTy ? checked.solver.resolvePositive(objTy) : undefined;
        if (mc?.targetName === "arr.len" && objRes?.kind === "array") {
          return `(select ${activeHeap.arrLen} ${obj})`;
        }
        if (mc?.targetName === "roarr.len" && objRes?.kind === "readonly_array") {
          const dt = smt.sortForTy(objRes);
          return `(${dt}_len ${obj})`;
        }
        if (mc?.targetName === "arr.get" && objRes?.kind === "array" && expr.args[0]) {
          const idx = lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck);
          const dt = smt.ensureEnumDatatype("Option", [objRes.elem]);
          const tag = dt.slice("Option_".length);
          const dataMap = getArrDataMap(activeHeap, smt, objRes.elem);
          return `(ite (and (<= 0 ${idx}) (< ${idx} (select ${activeHeap.arrLen} ${obj}))) (Some_${tag} (select (select ${dataMap} ${obj}) ${idx})) None_${tag})`;
        }
        if (mc?.targetName === "roarr.get" && objRes?.kind === "readonly_array" && expr.args[0]) {
          const idx = lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck);
          const roDt = smt.sortForTy(objRes);
          const optDt = smt.ensureEnumDatatype("Option", [objRes.elem]);
          const tag = optDt.slice("Option_".length);
          return `(ite (and (<= 0 ${idx}) (< ${idx} (${roDt}_len ${obj}))) (Some_${tag} (select (${roDt}_data ${obj}) ${idx})) None_${tag})`;
        }
        if (mc?.targetName === "arr.freeze" && objRes?.kind === "array") {
          const roDt = smt.sortForTy(ty);
          const dataMap = getArrDataMap(activeHeap, smt, objRes.elem);
          return `(mk_${roDt} (select ${activeHeap.arrLen} ${obj}) (select ${dataMap} ${obj}))`;
        }
        if (mc?.targetName === "opt.is_some" && objRes?.kind === "enum" && objRes.name === "Option") {
          const dt = smt.ensureEnumDatatype("Option", objRes.typeArgs);
          return `((_ is Some_${dt.slice("Option_".length)}) ${obj})`;
        }
        if (mc?.targetName === "opt.is_none" && objRes?.kind === "enum" && objRes.name === "Option") {
          const dt = smt.ensureEnumDatatype("Option", objRes.typeArgs);
          return `((_ is None_${dt.slice("Option_".length)}) ${obj})`;
        }
        if (mc?.targetName === "res.is_ok" && objRes?.kind === "enum" && objRes.name === "Result") {
          const dt = smt.ensureEnumDatatype("Result", objRes.typeArgs);
          return `((_ is Ok_${dt.slice("Result_".length)}) ${obj})`;
        }
        if (mc?.targetName === "res.is_err" && objRes?.kind === "enum" && objRes.name === "Result") {
          const dt = smt.ensureEnumDatatype("Result", objRes.typeArgs);
          return `((_ is Err_${dt.slice("Result_".length)}) ${obj})`;
        }
        if (mc?.targetName === "numeric.abs") {
          return numberMode === "qf_fp" && objRes?.kind === "prim" && objRes.name === "number"
            ? `(fp.abs ${obj})`
            : `(ite (< ${obj} 0) (- ${obj}) ${obj})`;
        }
        if (mc?.targetName === "numeric.is_zero") {
          return numberMode === "qf_fp" && objRes?.kind === "prim" && objRes.name === "number"
            ? `(fp.isZero ${obj})`
            : `(= ${obj} 0)`;
        }
        if (mc?.targetName === "num.checked_div" && expr.args[0] && numberMode === "qf_fp") {
          const rhs = lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck);
          const optDt = smt.ensureEnumDatatype("Option", [TY_NUMBER]);
          const tag = optDt.slice("Option_".length);
          const divTerm = `(fp.div RNE ${obj} ${rhs})`;
          return `(ite (and (not (fp.isZero ${rhs})) (spl_fp_finite ${divTerm})) (Some_${tag} (spl_fp_norm ${divTerm})) None_${tag})`;
        }
        if (mc?.targetName === "num.sqrt" && numberMode === "qf_fp") {
          onCheck?.("non_finite", "E_VERIFY_NON_FINITE", "sqrt of negative number produces NaN", `(fp.geq ${obj} (_ +zero 11 53))`, expr.span);
          return `(spl_fp_norm (fp.sqrt RNE ${obj}))`;
        }
        // Uninterpreted pure function application for general methods
        const args = [obj, ...expr.args.map((a) => lowerExprPure(a, st, oldHeap, smt, inOld, onCheck))];
        const argSorts = [smt.sortForTy(objTy), ...expr.args.map((a) => smt.sortForTy(checked.exprInfo.get(a)?.type))];
        const fnSym = `uf_m_${smtSanitizeIdent(expr.method)}`;
        smt.declareFun(fnSym, argSorts, smt.sortForTy(ty));
        return `(${fnSym} ${args.join(" ")})`;
      }
      case "call": {
        if (expr.callee.kind === "ident") {
          const cname = expr.callee.name;
          if (cname === "old" && expr.args[0]) {
            return lowerExprPure(expr.args[0], st, oldHeap, smt, true, onCheck);
          }
          if (cname === "ref_eq" && expr.args.length === 2) {
            const a = lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck);
            const b = lowerExprPure(expr.args[1], st, oldHeap, smt, inOld, onCheck);
            return `(= ${a} ${b})`;
          }
          if (cname === "Some" && expr.args[0]) {
            const dt = smt.sortForTy(ty);
            const tag = dt.startsWith("Option_") ? dt.slice("Option_".length) : "Int";
            return `(Some_${tag} ${lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck)})`;
          }
          if (cname === "Ok" && expr.args[0]) {
            const dt = smt.sortForTy(ty);
            const tag = dt.startsWith("Result_") ? dt.slice("Result_".length) : "Int_Int";
            return `(Ok_${tag} ${lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck)})`;
          }
          if (cname === "Err" && expr.args[0]) {
            const dt = smt.sortForTy(ty);
            const tag = dt.startsWith("Result_") ? dt.slice("Result_".length) : "Int_Int";
            return `(Err_${tag} ${lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck)})`;
          }
          if (cname === "range") {
            const a = expr.args.length === 1 ? "0" : lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck);
            const b =
              expr.args.length === 1
                ? lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck)
                : lowerExprPure(expr.args[1], st, oldHeap, smt, inOld, onCheck);
            const step = expr.args.length === 3 ? lowerExprPure(expr.args[2], st, oldHeap, smt, inOld, onCheck) : "1";
            smt.sortForTy({ kind: "struct", name: "Range", typeArgs: [], fields: new Map() });
            return `(mk_SplRange ${a} ${b} ${step})`;
          }
          // Inline small pure helper functions in specs when non-recursive
          const targetFn = checked.functions.get(cname);
          if (targetFn?.decl && !recursiveFns.has(cname) && targetFn.inferredEffects.size === 0 && !targetFn.decl.contracts?.modifies.length) {
            const args = expr.args.map((a) => lowerExprPure(a, st, oldHeap, smt, inOld, onCheck));
            const subEnv = new Map(st.env);
            targetFn.params.forEach((p, idx) => {
              if (args[idx] !== undefined) subEnv.set(p.name, { term: args[idx], ty: p.type });
            });
            const subState: SymState = { ...cloneState(st), env: subEnv };
            if (targetFn.decl.body.stmts.length === 0 && targetFn.decl.body.tail) {
              return lowerExprPure(targetFn.decl.body.tail, subState, oldHeap, smt, inOld, onCheck);
            }
          }
        }
        // Path enum tuple constructor `Expr::Lit(5)`
        if (expr.callee.kind === "path_expr" && expr.callee.segments.length === 2) {
          const [eName, vName] = expr.callee.segments;
          if (eName === "Option" && vName === "Some") {
            const dt = smt.sortForTy(ty);
            const tag = dt.slice("Option_".length);
            return `(Some_${tag} ${lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck)})`;
          }
          if (eName === "Result" && (vName === "Ok" || vName === "Err")) {
            const dt = smt.sortForTy(ty);
            const tag = dt.slice("Result_".length);
            return `(${vName}_${tag} ${lowerExprPure(expr.args[0], st, oldHeap, smt, inOld, onCheck)})`;
          }
          if (checked.enums.has(eName)) {
            const dt = smt.ensureEnumDatatype(eName);
            const args = expr.args.map((a) => lowerExprPure(a, st, oldHeap, smt, inOld, onCheck));
            return `(${dt}_${smtSanitizeIdent(vName)} ${args.join(" ")})`;
          }
        }
        const args = expr.args.map((a) => lowerExprPure(a, st, oldHeap, smt, inOld, onCheck));
        const argSorts = expr.args.map((a) => smt.sortForTy(checked.exprInfo.get(a)?.type));
        const fnSym =
          expr.callee.kind === "ident" ? `uf_${smtSanitizeIdent(expr.callee.name)}` : smt.fresh("uf");
        smt.declareFun(fnSym, argSorts, smt.sortForTy(ty));
        return `(${fnSym} ${args.join(" ")})`;
      }
      case "if_expr": {
        const c = lowerExprPure(expr.cond, st, oldHeap, smt, inOld, onCheck);
        const t = expr.thenBranch.tail ? lowerExprPure(expr.thenBranch.tail, st, oldHeap, smt, inOld, onCheck) : "0";
        const e = expr.elseBranch
          ? expr.elseBranch.kind === "block"
            ? expr.elseBranch.tail
              ? lowerExprPure(expr.elseBranch.tail, st, oldHeap, smt, inOld, onCheck)
              : "0"
            : lowerExprPure(expr.elseBranch, st, oldHeap, smt, inOld, onCheck)
          : "0";
        return `(ite ${c} ${t} ${e})`;
      }
      case "match_expr": {
        const scrut = lowerExprPure(expr.scrutinee, st, oldHeap, smt, inOld, onCheck);
        const scrutTy = checked.exprInfo.get(expr.scrutinee)?.type;
        return lowerMatchPure(expr.arms, scrut, scrutTy, st, oldHeap, smt, inOld, onCheck);
      }
      case "quantifier": {
        const domTy = checked.exprInfo.get(expr.domain)?.type;
        const domRes = domTy ? checked.solver.resolvePositive(domTy) : undefined;
        const qKw = expr.quant;
        const idxVar = smt.fresh(`q_${expr.binding}`);
        if (domRes?.kind === "struct" && domRes.name === "Range") {
          const domTerm = lowerExprPure(expr.domain, st, oldHeap, smt, inOld, onCheck);
          const lo = `(SplRange_start ${domTerm})`;
          const hi = `(SplRange_end ${domTerm})`;
          const sub = cloneState(st);
          sub.env.set(expr.binding, { term: idxVar, ty: TY_NUMBER });
          const bodyTerm = lowerExprPure(expr.body, sub, oldHeap, smt, inOld, onCheck);
          const guard = `(and (<= ${lo} ${idxVar}) (< ${idxVar} ${hi}))`;
          return qKw === "forall"
            ? `(forall ((${idxVar} Int)) (=> ${guard} ${bodyTerm}))`
            : `(exists ((${idxVar} Int)) (and ${guard} ${bodyTerm}))`;
        }
        if (domRes?.kind === "array" || domRes?.kind === "readonly_array") {
          const domTerm = lowerExprPure(expr.domain, st, oldHeap, smt, inOld, onCheck);
          let lenTerm: string;
          let elemTerm: string;
          if (domRes.kind === "array") {
            const dataMap = getArrDataMap(activeHeap, smt, domRes.elem);
            lenTerm = `(select ${activeHeap.arrLen} ${domTerm})`;
            elemTerm = `(select (select ${dataMap} ${domTerm}) ${idxVar})`;
          } else {
            const roDt = smt.sortForTy(domRes);
            lenTerm = `(${roDt}_len ${domTerm})`;
            elemTerm = `(select (${roDt}_data ${domTerm}) ${idxVar})`;
          }
          const sub = cloneState(st);
          sub.env.set(expr.binding, { term: elemTerm, ty: domRes.elem });
          const bodyTerm = lowerExprPure(expr.body, sub, oldHeap, smt, inOld, onCheck);
          const guard = `(and (<= 0 ${idxVar}) (< ${idxVar} ${lenTerm}))`;
          return qKw === "forall"
            ? `(forall ((${idxVar} Int)) (=> ${guard} ${bodyTerm}))`
            : `(exists ((${idxVar} Int)) (and ${guard} ${bodyTerm}))`;
        }
        return "true";
      }
      case "block": {
        const sub = cloneState(st);
        for (const s of expr.stmts) {
          if (s.kind === "let_stmt") {
            const v = lowerExprPure(s.init, sub, oldHeap, smt, inOld, onCheck);
            sub.env.set(s.name, { term: v, ty: checked.exprInfo.get(s.init)?.type });
          }
        }
        return expr.tail ? lowerExprPure(expr.tail, sub, oldHeap, smt, inOld, onCheck) : "0";
      }
      default:
        return smt.declareConst(smt.fresh("expr"), smt.sortForTy(ty));
    }
  };

  const lowerPatternMatch = (
    pat: Pattern,
    scrut: string,
    scrutTy: Ty | undefined,
    smt: SmtScriptBuilder,
    bindings: Map<string, { term: string; ty?: Ty }>
  ): string => {
    switch (pat.kind) {
      case "pat_wild":
        return "true";
      case "pat_ident":
        bindings.set(pat.name, { term: scrut, ty: scrutTy });
        return "true";
      case "pat_lit": {
        const lit =
          pat.litKind === "bigint"
            ? smtIntLit(pat.value as bigint)
            : pat.litKind === "number"
              ? numberMode === "qf_fp"
                ? smtFpLit(pat.value as number)
                : smtIntLit(BigInt(Math.trunc(pat.value as number)))
              : pat.litKind === "boolean"
                ? (pat.value ? "true" : "false")
                : pat.litKind === "string"
                  ? smtEscapeString(pat.value as string)
                  : "0";
        return pat.litKind === "number" && numberMode === "qf_fp" ? `(fp.eq ${scrut} ${lit})` : `(= ${scrut} ${lit})`;
      }
      case "pat_or":
        return orAll(pat.patterns.map((p) => lowerPatternMatch(p, scrut, scrutTy, smt, bindings)));
      case "pat_tuple": {
        const r = scrutTy ? checked.solver.resolvePositive(scrutTy) : undefined;
        const dt = r ? smt.sortForTy(r) : "Tuple_0";
        const conds = pat.elems.map((p, i) => {
          const elemTy = r?.kind === "tuple" ? r.elems[i] : undefined;
          return lowerPatternMatch(p, `(${dt}_f${i} ${scrut})`, elemTy, smt, bindings);
        });
        return andAll(conds);
      }
      case "pat_variant": {
        const r = scrutTy ? checked.solver.resolvePositive(scrutTy) : undefined;
        let enumName = pat.enumName;
        let typeArgs: Ty[] = [];
        if (r?.kind === "enum") {
          enumName = enumName ?? r.name;
          typeArgs = r.typeArgs;
        } else if (!enumName) {
          if (pat.variantName === "Some" || pat.variantName === "None") enumName = "Option";
          else if (pat.variantName === "Ok" || pat.variantName === "Err") enumName = "Result";
          else if (pat.variantName === "Less" || pat.variantName === "Equal" || pat.variantName === "Greater") enumName = "Ordering";
        }
        if (!enumName) return "true";
        const dt = smt.ensureEnumDatatype(enumName, typeArgs);
        let ctorName: string;
        if (enumName === "Option") {
          ctorName = `${pat.variantName}_${dt.slice("Option_".length)}`;
        } else if (enumName === "Result") {
          ctorName = `${pat.variantName}_${dt.slice("Result_".length)}`;
        } else if (enumName === "Ordering") {
          ctorName = `Ordering_${pat.variantName}`;
        } else {
          ctorName = `${dt}_${smtSanitizeIdent(pat.variantName)}`;
        }
        const conds: string[] = [`((_ is ${ctorName}) ${scrut})`];
        if (pat.args) {
          pat.args.forEach((p, i) => {
            const innerTy =
              enumName === "Option"
                ? typeArgs[0]
                : enumName === "Result"
                  ? pat.variantName === "Ok"
                    ? typeArgs[0]
                    : typeArgs[1]
                  : undefined;
            conds.push(lowerPatternMatch(p, `(${ctorName}_${i} ${scrut})`, innerTy, smt, bindings));
          });
        }
        if (pat.fields) {
          for (const pf of pat.fields) {
            conds.push(lowerPatternMatch(pf.pattern, `(${ctorName}_${smtSanitizeIdent(pf.name)} ${scrut})`, undefined, smt, bindings));
          }
        }
        return andAll(conds);
      }
      default:
        return "true";
    }
  };

  const lowerMatchPure = (
    arms: MatchArm[],
    scrut: string,
    scrutTy: Ty | undefined,
    st: SymState,
    oldHeap: HeapState,
    smt: SmtScriptBuilder,
    inOld: boolean,
    onCheck?: (kind: VcKind, code: string, msg: string, cond: string, span?: Span) => void
  ): string => {
    const buildFrom = (idx: number): string => {
      const arm = arms[idx];
      const bindings = new Map<string, { term: string; ty?: Ty }>();
      let cond = lowerPatternMatch(arm.pattern, scrut, scrutTy, smt, bindings);
      const armState = cloneState(st);
      for (const [k, v] of bindings) armState.env.set(k, v);
      if (arm.guard) {
        cond = andAll([cond, lowerExprPure(arm.guard, armState, oldHeap, smt, inOld, onCheck)]);
      }
      const body = lowerExprPure(arm.body, armState, oldHeap, smt, inOld, onCheck);
      if (idx === arms.length - 1) return body;
      return `(ite ${cond} ${body} ${buildFrom(idx + 1)})`;
    };
    return arms.length > 0 ? buildFrom(0) : "0";
  };

  // Emit a single VC (negated goal: UNSAT => PROVED, SAT => counterexample!)
  const emitVc = (
    kind: VcKind,
    code: string,
    message: string,
    pathCond: string[],
    goal: string,
    span: Span | undefined,
    usesAssume: boolean
  ): void => {
    const vcSmt = new SmtScriptBuilder(checked, numberMode);
    // Replay base declarations and entry assumptions
    const snapshot = baseSmt.build();
    const lines = [
      snapshot,
      ...entryAssumptions.map((a) => `(assert ${a})`),
      `(assert (not ${implies(andAll(pathCond), goal)}))`,
    ];
    // Combine cleanly (if baseSmt already has declarations, reuse them verbatim)
    void vcSmt;
    vcs.push({
      id: `${fnName}::${kind}_${++vcSeq}`,
      fnName,
      kind,
      code,
      message,
      span,
      smt2: lines.join("\n"),
      querySymbols: baseSmt.getQuerySymbols(),
      trackedSymbols: [...trackedSymbols],
      usesAssume,
      numberMode,
    });
  };

  // Apply type well-formedness & struct invariants to parameters
  if (selfCtx && fn.hasSelf) {
    assumeTypeWellFormed("p_self", selfCtx.ty, entryHeap, baseSmt);
  }
  for (const p of params) {
    assumeTypeWellFormed(`p_${smtSanitizeIdent(p.name)}`, p.type, entryHeap, baseSmt);
  }

  // Evaluate `modifies` targets in entry pre-state
  const modifiesTargets: string[] = [];
  const entryStateForContracts: SymState = {
    env: new Map(entryEnv),
    heap: cloneHeap(entryHeap),
    pathCond: [],
    returned: false,
    returnBranches: [],
    usesAssume: false,
  };
  if (fn.contracts) {
    for (const m of fn.contracts.modifies) {
      modifiesTargets.push(lowerExprPure(m.target, entryStateForContracts, entryHeap, baseSmt));
    }
    // Check well-definedness of `requires` and assume them!
    for (const req of fn.contracts.requires) {
      const reqTerm = lowerExprPure(req.expr, entryStateForContracts, entryHeap, baseSmt, false, (k, c, m, cond, sp) => {
        emitVc("spec_well_defined", "E_SPEC_WELL_DEFINED", `Precondition well-definedness failed (${m})`, [], cond, sp ?? req.span, false);
      });
      entryAssumptions.push(reqTerm);
    }
  }

  // Capture `decreases` entry measure (if recursive)
  const entryDecreases: string[] = [];
  if (fn.contracts?.decreases && fn.contracts.decreases.length > 0) {
    for (const e of fn.contracts.decreases[0].exprs) {
      entryDecreases.push(lowerExprPure(e, entryStateForContracts, entryHeap, baseSmt));
    }
  }

  const checkFrameAllowed = (refTerm: string, st: SymState, span?: Span): void => {
    // Allowed if freshly allocated inside function OR equals one of the `modifies` targets
    const freshCond = `(not (select ${entryHeap.alloc} ${refTerm}))`;
    const allowed = orAll([freshCond, ...modifiesTargets.map((m) => `(= ${refTerm} ${m})`)]);
    emitVc(
      "modifies",
      "E_VERIFY_MODIFIES",
      `Heap mutation in '${fnName}' is not permitted by its 'modifies' clause (VERIFICATION_SPEC §6.2)`,
      st.pathCond,
      allowed,
      span,
      st.usesAssume
    );
  };

  const checkSelfInvariant = (st: SymState, kind: "invariant" | "invariant_reentrant", msg: string, span?: Span): void => {
    if (!selfCtx?.decl?.invariants || selfCtx.decl.invariants.length === 0) return;
    for (const inv of selfCtx.decl.invariants) {
      const invTerm = lowerExprPure(inv.expr, st, entryHeap, baseSmt);
      emitVc(kind, kind === "invariant_reentrant" ? "E_VERIFY_INVARIANT_REENTRANT" : "E_VERIFY_INVARIANT", msg, st.pathCond, invTerm, span ?? inv.span, st.usesAssume);
    }
  };

  // --- Imperative / Symbolic Statement & Expression Executor ---

  const execBlock = (block: BlockExpr, st: SymState, inlineDepth: number): { val: string; state: SymState } => {
    let cur = st;
    for (const stmt of block.stmts) {
      if (cur.returned) break;
      cur = execStmt(stmt, cur, inlineDepth);
    }
    if (cur.returned) return { val: "0", state: cur };
    if (block.tail) {
      return execExpr(block.tail, cur, inlineDepth);
    }
    return { val: "0", state: cur };
  };

  const execStmt = (stmt: Stmt, st: SymState, inlineDepth: number): SymState => {
    if (stmt.kind === "let_stmt") {
      const res = execExpr(stmt.init, st, inlineDepth);
      const next = cloneState(res.state);
      next.env.set(stmt.name, { term: res.val, ty: checked.exprInfo.get(stmt.init)?.type });
      return next;
    }
    if (stmt.kind === "assign_stmt") {
      const valRes = execExpr(stmt.value, st, inlineDepth);
      const next = cloneState(valRes.state);
      if (stmt.target.kind === "lv_ident") {
        const prev = next.env.get(stmt.target.name);
        next.env.set(stmt.target.name, { term: valRes.val, ty: prev?.ty ?? checked.exprInfo.get(stmt.value)?.type });
        return next;
      }
      if (stmt.target.kind === "lv_field") {
        const objRes = execExpr(stmt.target.object, next, inlineDepth);
        const st2 = cloneState(objRes.state);
        const objTy = checked.exprInfo.get(stmt.target.object)?.type;
        const resolvedObj = objTy ? checked.solver.resolvePositive(objTy) : undefined;
        const structName = resolvedObj?.kind === "struct" ? resolvedObj.name : "Record";
        checkFrameAllowed(objRes.val, st2, stmt.span);
        const oldMap = getFieldMap(st2.heap, baseSmt, structName, stmt.target.field, checked.exprInfo.get(stmt.value)?.type);
        const updated = `(store ${oldMap} ${objRes.val} ${valRes.val})`;
        st2.heap.fields.set(`${structName}.${stmt.target.field}`, updated);
        return st2;
      }
      if (stmt.target.kind === "lv_index") {
        const objRes = execExpr(stmt.target.object, next, inlineDepth);
        const idxRes = execExpr(stmt.target.index, objRes.state, inlineDepth);
        const st2 = cloneState(idxRes.state);
        const objTy = checked.exprInfo.get(stmt.target.object)?.type;
        const resolvedObj = objTy ? checked.solver.resolvePositive(objTy) : undefined;
        checkFrameAllowed(objRes.val, st2, stmt.span);
        // Bounds trap VC: 0 <= idx < len(arr)
        emitVc(
          "index_oob",
          "E_VERIFY_INDEX_OOB",
          `Array index assignment may be out of bounds (SplTrap::IndexOutOfBounds)`,
          st2.pathCond,
          `(and (<= 0 ${idxRes.val}) (< ${idxRes.val} (select ${st2.heap.arrLen} ${objRes.val})))`,
          stmt.span,
          st2.usesAssume
        );
        const elemTy = resolvedObj?.kind === "array" ? resolvedObj.elem : undefined;
        const oldData = getArrDataMap(st2.heap, baseSmt, elemTy);
        const tag = shortSortTag(baseSmt.sortForTy(elemTy));
        const updatedArr = `(store (select ${oldData} ${objRes.val}) ${idxRes.val} ${valRes.val})`;
        st2.heap.arrData.set(tag, `(store ${oldData} ${objRes.val} ${updatedArr})`);
        return st2;
      }
      return next;
    }
    const res = execExpr(stmt.expr, st, inlineDepth);
    return res.state;
  };

  const emitCheckCallback = (st: SymState) => (kind: VcKind, code: string, msg: string, cond: string, span?: Span) => {
    emitVc(kind, code, msg, st.pathCond, cond, span, st.usesAssume);
  };

  const execExpr = (expr: Expr, st: SymState, inlineDepth: number): { val: string; state: SymState } => {
    const ty = checked.exprInfo.get(expr)?.type;

    switch (expr.kind) {
      case "block":
        return execBlock(expr, st, inlineDepth);

      case "unary": {
        const opRes = execExpr(expr.operand, st, inlineDepth);
        if (expr.op === "!") return { val: `(not ${opRes.val})`, state: opRes.state };
        if (expr.op === "-") {
          const opTy = checked.exprInfo.get(expr.operand)?.type;
          const r = opTy ? checked.solver.resolvePositive(opTy) : undefined;
          if (r?.kind === "prim" && r.name === "number" && numberMode === "qf_fp") {
            return { val: `(spl_fp_norm (fp.neg ${opRes.val}))`, state: opRes.state };
          }
          return { val: `(- ${opRes.val})`, state: opRes.state };
        }
        return { val: baseSmt.declareConst(baseSmt.fresh("unop"), baseSmt.sortForTy(ty)), state: opRes.state };
      }

      case "binary": {
        if (expr.op === "and") {
          const lRes = execExpr(expr.left, st, inlineDepth);
          const rhsIn = cloneState(lRes.state);
          rhsIn.pathCond.push(lRes.val);
          const rRes = execExpr(expr.right, rhsIn, inlineDepth);
          const merged = mergeStates(lRes.val, rRes.state, lRes.state, baseSmt);
          return { val: `(and ${lRes.val} ${rRes.val})`, state: merged };
        }
        if (expr.op === "or") {
          const lRes = execExpr(expr.left, st, inlineDepth);
          const rhsIn = cloneState(lRes.state);
          rhsIn.pathCond.push(`(not ${lRes.val})`);
          const rRes = execExpr(expr.right, rhsIn, inlineDepth);
          const merged = mergeStates(`(not ${lRes.val})`, rRes.state, lRes.state, baseSmt);
          return { val: `(or ${lRes.val} ${rRes.val})`, state: merged };
        }
        const lRes = execExpr(expr.left, st, inlineDepth);
        const rRes = execExpr(expr.right, lRes.state, inlineDepth);
        const cur = rRes.state;
        const l = lRes.val;
        const r = rRes.val;
        const lTy = checked.exprInfo.get(expr.left)?.type;
        const lResolved = lTy ? checked.solver.resolvePositive(lTy) : undefined;
        const isNum = lResolved?.kind === "prim" && lResolved.name === "number";

        if (isNum && numberMode === "qf_fp") {
          switch (expr.op) {
            case "+":
            case "-":
            case "*":
            case "/":
            case "%": {
              if (expr.op === "/" || expr.op === "%") {
                emitVc("div_by_zero", "E_VERIFY_DIV_BY_ZERO", "Possible division or remainder by zero", cur.pathCond, `(not (fp.isZero ${r}))`, expr.span, cur.usesAssume);
              }
              const fpOp =
                expr.op === "+"
                  ? `(fp.add RNE ${l} ${r})`
                  : expr.op === "-"
                    ? `(fp.sub RNE ${l} ${r})`
                    : expr.op === "*"
                      ? `(fp.mul RNE ${l} ${r})`
                      : expr.op === "/"
                        ? `(fp.div RNE ${l} ${r})`
                        : `(fp.rem ${l} ${r})`;
              emitVc("non_finite", "E_VERIFY_NON_FINITE", "Floating-point operation may produce NaN or ±Infinity", cur.pathCond, `(spl_fp_finite ${fpOp})`, expr.span, cur.usesAssume);
              return { val: `(spl_fp_norm ${fpOp})`, state: cur };
            }
            case "==":
              return { val: `(fp.eq ${l} ${r})`, state: cur };
            case "!=":
              return { val: `(not (fp.eq ${l} ${r}))`, state: cur };
            case "<":
              return { val: `(fp.lt ${l} ${r})`, state: cur };
            case "<=":
              return { val: `(fp.leq ${l} ${r})`, state: cur };
            case ">":
              return { val: `(fp.gt ${l} ${r})`, state: cur };
            case ">=":
              return { val: `(fp.geq ${l} ${r})`, state: cur };
          }
        }

        switch (expr.op) {
          case "+":
          case "-":
          case "*": {
            const res = `(${expr.op} ${l} ${r})`;
            if (isNum) {
              emitVc(
                "safe_int_overflow",
                "E_VERIFY_SAFE_INT_OVERFLOW",
                "Safe-integer arithmetic may exceed IEEE-754 exact integer range [-2^53+1, 2^53-1]",
                cur.pathCond,
                `(and (<= ${smtIntLit(MIN_SAFE_INT)} ${res}) (<= ${res} ${smtIntLit(MAX_SAFE_INT)}))`,
                expr.span,
                cur.usesAssume
              );
            }
            return { val: res, state: cur };
          }
          case "/":
            baseSmt.markUsesTdiv();
            emitVc("div_by_zero", "E_VERIFY_DIV_BY_ZERO", "Possible division by zero", cur.pathCond, `(not (= ${r} 0))`, expr.span, cur.usesAssume);
            return { val: `(spl_tdiv ${l} ${r})`, state: cur };
          case "%":
            baseSmt.markUsesTdiv();
            emitVc("div_by_zero", "E_VERIFY_DIV_BY_ZERO", "Possible remainder by zero", cur.pathCond, `(not (= ${r} 0))`, expr.span, cur.usesAssume);
            return { val: `(spl_trem ${l} ${r})`, state: cur };
          case "==":
            return { val: `(= ${l} ${r})`, state: cur };
          case "!=":
            return { val: `(not (= ${l} ${r}))`, state: cur };
          case "<":
          case "<=":
          case ">":
          case ">=":
            return { val: `(${expr.op} ${l} ${r})`, state: cur };
          default:
            return { val: baseSmt.declareConst(baseSmt.fresh("binop"), baseSmt.sortForTy(ty)), state: cur };
        }
      }

      case "return_expr": {
        const res = expr.value ? execExpr(expr.value, st, inlineDepth) : { val: "0", state: st };
        const next = cloneState(res.state);
        next.returnBranches.push({ cond: andAll(next.pathCond), val: res.val, heap: cloneHeap(next.heap) });
        next.returned = true;
        return { val: res.val, state: next };
      }

      case "if_expr": {
        const cRes = execExpr(expr.cond, st, inlineDepth);
        const cTerm = cRes.val;

        const thenIn = cloneState(cRes.state);
        thenIn.pathCond.push(cTerm);
        const thenOut = execBlock(expr.thenBranch, thenIn, inlineDepth);

        const elseIn = cloneState(cRes.state);
        elseIn.pathCond.push(`(not ${cTerm})`);
        const elseOut = expr.elseBranch
          ? expr.elseBranch.kind === "block"
            ? execBlock(expr.elseBranch, elseIn, inlineDepth)
            : execExpr(expr.elseBranch, elseIn, inlineDepth)
          : { val: "0", state: elseIn };

        // Merge return branches & post-state
        const merged = mergeStates(cTerm, thenOut.state, elseOut.state, baseSmt);
        const mergedVal =
          thenOut.state.returned && !elseOut.state.returned
            ? elseOut.val
            : !thenOut.state.returned && elseOut.state.returned
              ? thenOut.val
              : `(ite ${cTerm} ${thenOut.val} ${elseOut.val})`;
        return { val: mergedVal, state: merged };
      }

      case "match_expr": {
        const scRes = execExpr(expr.scrutinee, st, inlineDepth);
        const scrut = scRes.val;
        const scrutTy = checked.exprInfo.get(expr.scrutinee)?.type;

        let remainingCond = "true";
        const armResults: Array<{ cond: string; val: string; state: SymState }> = [];
        for (const arm of expr.arms) {
          const bindings = new Map<string, { term: string; ty?: Ty }>();
          let patCond = lowerPatternMatch(arm.pattern, scrut, scrutTy, baseSmt, bindings);
          const armIn = cloneState(scRes.state);
          for (const [k, v] of bindings) armIn.env.set(k, v);
          if (arm.guard) {
            const gRes = execExpr(arm.guard, armIn, inlineDepth);
            patCond = andAll([patCond, gRes.val]);
          }
          const thisCond = andAll([remainingCond, patCond]);
          armIn.pathCond.push(thisCond);
          const armOut = execExpr(arm.body, armIn, inlineDepth);
          armResults.push({ cond: thisCond, val: armOut.val, state: armOut.state });
          remainingCond = andAll([remainingCond, `(not ${patCond})`]);
        }

        // Fold merged state and value
        if (armResults.length === 0) return { val: "0", state: scRes.state };
        let curState = armResults[armResults.length - 1].state;
        let curVal = armResults[armResults.length - 1].val;
        for (let i = armResults.length - 2; i >= 0; i--) {
          const a = armResults[i];
          curState = mergeStates(a.cond, a.state, curState, baseSmt);
          curVal = `(ite ${a.cond} ${a.val} ${curVal})`;
        }
        return { val: curVal, state: curState };
      }

      case "while_expr": {
        if (options.mode === "bounded") {
          return execWhileBounded(expr, st, inlineDepth);
        }
        return execWhileDeductive(expr, st, inlineDepth);
      }

      case "for_expr": {
        return execForLoop(expr, st, inlineDepth);
      }

      case "loop_expr": {
        if (options.mode === "bounded") {
          // Unroll bounded loop up to bound
          let cur = st;
          for (let i = 0; i < options.bound; i++) {
            const res = execBlock(expr.body, cur, inlineDepth);
            cur = res.state;
            if (cur.returned) break;
          }
          return { val: "0", state: cur };
        }
        // Deductive loop with invariants
        if (expr.contracts?.invariants) {
          for (const inv of expr.contracts.invariants) {
            const invInit = lowerExprPure(inv.expr, st, entryHeap, baseSmt);
            emitVc("loop_invariant_init", "E_VERIFY_LOOP_INV_INIT", "Loop invariant may not hold on entry", st.pathCond, invInit, inv.span, st.usesAssume);
          }
        }
        return { val: "0", state: st };
      }

      case "struct_lit": {
        if (expr.variant) {
          return { val: lowerExprPure(expr, st, entryHeap, baseSmt, false, emitCheckCallback(st)), state: st };
        }
        const sDecl = checked.structs.get(expr.name);
        if (sDecl?.isReadonly) {
          const val = lowerExprPure(expr, st, entryHeap, baseSmt, false, emitCheckCallback(st));
          if (sDecl.invariants && sDecl.invariants.length > 0) {
            const invSt = cloneState(st);
            invSt.env.set("self", { term: val, ty });
            for (const inv of sDecl.invariants) {
              const invTerm = lowerExprPure(inv.expr, invSt, entryHeap, baseSmt);
              emitVc("invariant", "E_VERIFY_INVARIANT", `Readonly struct '${sDecl.name}' invariant may fail on construction`, st.pathCond, invTerm, expr.span, st.usesAssume);
            }
          }
          return { val, state: st };
        }
        // Mutable struct allocation on explicit heap!
        let cur = cloneState(st);
        const ref = baseSmt.declareConst(baseSmt.fresh(`ref_${expr.name}`), "Int");
        cur.pathCond.push(`(not (select ${cur.heap.alloc} ${ref}))`);
        cur.heap.alloc = `(store ${cur.heap.alloc} ${ref} true)`;
        const baseRef = expr.base ? execExpr(expr.base, cur, inlineDepth) : undefined;
        if (baseRef) cur = cloneState(baseRef.state);
        const fieldVals = new Map<string, string>();
        for (const f of expr.fields) {
          const fv = execExpr(f.value, cur, inlineDepth);
          cur = cloneState(fv.state);
          fieldVals.set(f.name, fv.val);
        }
        if (sDecl) {
          for (const f of sDecl.fields) {
            const fTy = resolveParamTySimple(checked, f.type);
            const oldMap = getFieldMap(cur.heap, baseSmt, sDecl.name, f.name, fTy);
            const val = fieldVals.get(f.name) ?? `(select ${oldMap} ${baseRef!.val})`;
            cur.heap.fields.set(`${sDecl.name}.${f.name}`, `(store ${oldMap} ${ref} ${val})`);
          }
          if (sDecl.invariants && sDecl.invariants.length > 0) {
            const invSt = cloneState(cur);
            invSt.env.set("self", { term: ref, ty });
            for (const inv of sDecl.invariants) {
              const invTerm = lowerExprPure(inv.expr, invSt, entryHeap, baseSmt);
              emitVc("invariant", "E_VERIFY_INVARIANT", `Struct '${sDecl.name}' invariant may fail on construction`, cur.pathCond, invTerm, expr.span, cur.usesAssume);
            }
          }
        }
        return { val: ref, state: cur };
      }

      case "array_lit": {
        let cur = cloneState(st);
        const ref = baseSmt.declareConst(baseSmt.fresh("arr"), "Int");
        cur.pathCond.push(`(not (select ${cur.heap.alloc} ${ref}))`);
        cur.heap.alloc = `(store ${cur.heap.alloc} ${ref} true)`;
        cur.heap.arrLen = `(store ${cur.heap.arrLen} ${ref} ${expr.elems.length})`;
        const resTy = ty ? checked.solver.resolvePositive(ty) : undefined;
        const elemTy = resTy?.kind === "array" ? resTy.elem : undefined;
        const oldData = getArrDataMap(cur.heap, baseSmt, elemTy);
        let arrTerm = `(select ${oldData} ${ref})`;
        for (let i = 0; i < expr.elems.length; i++) {
          const er = execExpr(expr.elems[i], cur, inlineDepth);
          cur = cloneState(er.state);
          arrTerm = `(store ${arrTerm} ${i} ${er.val})`;
        }
        const tag = shortSortTag(baseSmt.sortForTy(elemTy));
        cur.heap.arrData.set(tag, `(store ${oldData} ${ref} ${arrTerm})`);
        return { val: ref, state: cur };
      }

      case "call": {
        if (expr.callee.kind === "ident") {
          const cname = expr.callee.name;
          if (cname === "assert" && expr.args[0]) {
            const cRes = execExpr(expr.args[0], st, inlineDepth);
            emitVc("assert", "E_VERIFY_ASSERT", `Assertion failed in '${fnName}'`, cRes.state.pathCond, cRes.val, expr.span, cRes.state.usesAssume);
            const next = cloneState(cRes.state);
            next.pathCond.push(cRes.val);
            return { val: "0", state: next };
          }
          if (cname === "assume" && expr.args[0]) {
            const cRes = execExpr(expr.args[0], st, inlineDepth);
            const next = cloneState(cRes.state);
            next.pathCond.push(cRes.val);
            next.usesAssume = true;
            return { val: "0", state: next };
          }
          if (cname === "panic") {
            emitVc("panic", "E_VERIFY_PANIC", `Reachable panic(...) in '${fnName}'`, st.pathCond, "false", expr.span, st.usesAssume);
            const next = cloneState(st);
            next.returned = true;
            return { val: "0", state: next };
          }
          if (cname === "range" && expr.args.length === 3) {
            const sRes = execExpr(expr.args[2], st, inlineDepth);
            emitVc("div_by_zero", "E_VERIFY_RANGE_ZERO_STEP", "range() step cannot be zero", sRes.state.pathCond, `(not (= ${sRes.val} 0))`, expr.span, sRes.state.usesAssume);
          }

          // Visible-state re-entrancy check on outgoing calls from `impl Self`!
          if (selfCtx?.decl?.invariants?.length && !["ref_eq", "Some", "Ok", "Err", "range"].includes(cname)) {
            checkSelfInvariant(
              st,
              "invariant_reentrant",
              `Struct '${selfCtx.name}' invariant must hold before calling '${cname}' (visible-state re-entrancy rule, VERIFICATION_SPEC §4.4)`,
              expr.span
            );
          }

          // Calling another SPL function (modular contract abstraction OR bounded inline)
          const calleeInfo = checked.functions.get(cname);
          if (calleeInfo?.decl) {
            let cur = st;
            const argVals: string[] = [];
            for (const a of expr.args) {
              const ar = execExpr(a, cur, inlineDepth);
              cur = ar.state;
              argVals.push(ar.val);
            }

            // Recursive termination check (decreases)
            if (cname === fnName && entryDecreases.length > 0 && calleeInfo.decl.contracts?.decreases?.length) {
              const recState = cloneState(cur);
              calleeInfo.params.forEach((p, idx) => recState.env.set(p.name, { term: argVals[idx], ty: p.type }));
              const nextMeasures = calleeInfo.decl.contracts.decreases[0].exprs.map((e) =>
                lowerExprPure(e, recState, entryHeap, baseSmt)
              );
              const decCond = buildLexDecreaseCond(entryDecreases, nextMeasures);
              emitVc(
                "decreases",
                "E_VERIFY_DECREASES",
                `Recursive call to '${fnName}' may not strictly decrease its termination measure (VERIFICATION_SPEC §5.4)`,
                cur.pathCond,
                decCond,
                expr.span,
                cur.usesAssume
              );
            }

            // Bounded inlining if in bounded mode and callee has no ensures (or depth allows)
            if (options.mode === "bounded" && inlineDepth < options.bound && (!calleeInfo.decl.contracts?.ensures.length)) {
              const inState: SymState = {
                env: new Map(),
                heap: cloneHeap(cur.heap),
                pathCond: [...cur.pathCond],
                returned: false,
                returnBranches: [],
                usesAssume: cur.usesAssume,
              };
              calleeInfo.params.forEach((p, idx) => inState.env.set(p.name, { term: argVals[idx], ty: p.type }));
              const inRes = execBlock(calleeInfo.decl.body, inState, inlineDepth + 1);
              const retVal = inRes.state.returnBranches.length > 0 ? inRes.state.returnBranches[0].val : inRes.val;
              const next = cloneState(cur);
              next.heap = inRes.state.heap;
              next.usesAssume = cur.usesAssume || inRes.state.usesAssume;
              return { val: retVal, state: next };
            }

            return applyCalleeContract(cname, calleeInfo.decl.contracts, calleeInfo.params, calleeInfo.retType, argVals, cur, expr.span);
          }

          // Calling `extern fn` with contracts (VERIFICATION_SPEC §9.2)
          const extDecl = checked.externs.get(cname);
          if (extDecl) {
            let cur = st;
            const argVals: string[] = [];
            for (const a of expr.args) {
              const ar = execExpr(a, cur, inlineDepth);
              cur = ar.state;
              argVals.push(ar.val);
            }
            const extParams = extDecl.params.map((p) => ({ name: p.name, type: resolveParamTySimple(checked, p.type) }));
            return applyCalleeContract(cname, extDecl.contracts, extParams, resolveParamTySimple(checked, extDecl.retType), argVals, cur, expr.span);
          }
        }
        return { val: lowerExprPure(expr, st, entryHeap, baseSmt, false, emitCheckCallback(st)), state: st };
      }

      case "method_call": {
        const mc = checked.exprInfo.get(expr)?.methodCall;
        let cur = st;
        const objRes = execExpr(expr.object, cur, inlineDepth);
        cur = objRes.state;
        const argVals: string[] = [];
        for (const a of expr.args) {
          const ar = execExpr(a, cur, inlineDepth);
          cur = ar.state;
          argVals.push(ar.val);
        }

        // Effect call with contract (`VERIFICATION_SPEC §9.2`)
        if (mc?.kind === "effect" && mc.effectName) {
          const effDecl = checked.effects.get(mc.effectName)?.decl;
          const sig = effDecl?.methods.find((m) => m.name === mc.targetName);
          if (sig?.contracts) {
            const eParams = sig.params.map((p) => ({ name: p.name, type: resolveParamTySimple(checked, p.type) }));
            return applyCalleeContract(
              `${mc.effectName}.${mc.targetName}`,
              sig.contracts,
              eParams,
              resolveParamTySimple(checked, sig.retType),
              argVals,
              cur,
              expr.span
            );
          }
          const resSym = baseSmt.declareConst(baseSmt.fresh(`eff_${mc.targetName}`), baseSmt.sortForTy(ty));
          return { val: resSym, state: cur };
        }

        // `arr.freeze()` snapshots the current heap array length and data into a ReadonlyArray datatype!
        if (mc?.targetName === "arr.freeze") {
          const objTy = checked.exprInfo.get(expr.object)?.type;
          const rObj = objTy ? checked.solver.resolvePositive(objTy) : undefined;
          if (rObj?.kind === "array") {
            const roDt = baseSmt.sortForTy(ty);
            const dataMap = getArrDataMap(cur.heap, baseSmt, rObj.elem);
            return {
              val: `(mk_${roDt} (select ${cur.heap.arrLen} ${objRes.val}) (select ${dataMap} ${objRes.val}))`,
              state: cur,
            };
          }
        }

        // `arr.push(v)` mutates array on explicit heap
        if (mc?.targetName === "arr.push" && argVals.length === 1) {
          checkFrameAllowed(objRes.val, cur, expr.span);
          const next = cloneState(cur);
          const objTy = checked.exprInfo.get(expr.object)?.type;
          const rObj = objTy ? checked.solver.resolvePositive(objTy) : undefined;
          const elemTy = rObj?.kind === "array" ? rObj.elem : undefined;
          const oldLen = `(select ${next.heap.arrLen} ${objRes.val})`;
          const oldData = getArrDataMap(next.heap, baseSmt, elemTy);
          const tag = shortSortTag(baseSmt.sortForTy(elemTy));
          next.heap.arrData.set(tag, `(store ${oldData} ${objRes.val} (store (select ${oldData} ${objRes.val}) ${oldLen} ${argVals[0]}))`);
          next.heap.arrLen = `(store ${next.heap.arrLen} ${objRes.val} (+ ${oldLen} 1))`;
          return { val: "0", state: next };
        }

        // Calling an inherent or trait method with contract
        if (mc?.kind === "inherent" || mc?.kind === "trait") {
          if (selfCtx?.decl?.invariants?.length) {
            checkSelfInvariant(
              cur,
              "invariant_reentrant",
              `Struct '${selfCtx.name}' invariant must hold before calling method '${expr.method}' (VERIFICATION_SPEC §4.4)`,
              expr.span
            );
          }
          const objTy = checked.exprInfo.get(expr.object)?.type;
          const rObj = objTy ? checked.solver.resolvePositive(objTy) : undefined;
          if (rObj?.kind === "struct") {
            const inhDecl = checked.inherentMethods.get(rObj.name)?.get(expr.method);
            const tSig = mc.traitName ? checked.traits.get(mc.traitName)?.methods.find((m) => m.name === expr.method) : undefined;
            const contracts = inhDecl?.contracts ?? tSig?.contracts;
            if (contracts) {
              const mParams = [
                { name: "self", type: rObj },
                ...(inhDecl?.params ?? tSig?.params ?? []).map((p) => ({ name: p.name, type: resolveParamTySimple(checked, p.type) })),
              ];
              return applyCalleeContract(`${rObj.name}.${expr.method}`, contracts, mParams, ty ?? TY_BIGINT, [objRes.val, ...argVals], cur, expr.span);
            }
          }
        }

        return { val: lowerExprPure(expr, cur, entryHeap, baseSmt, false, emitCheckCallback(cur)), state: cur };
      }

      case "try_prop": {
        const inner = execExpr(expr.expr, st, inlineDepth);
        const innerTy = checked.exprInfo.get(expr.expr)?.type;
        const r = innerTy ? checked.solver.resolvePositive(innerTy) : undefined;
        if (r?.kind === "enum" && (r.name === "Option" || r.name === "Result")) {
          const dt = baseSmt.ensureEnumDatatype(r.name, r.typeArgs);
          const tag = r.name === "Option" ? dt.slice("Option_".length) : dt.slice("Result_".length);
          const okCtor = r.name === "Option" ? `Some_${tag}` : `Ok_${tag}`;
          const next = cloneState(inner.state);
          // Early return on None/Err
          next.returnBranches.push({
            cond: andAll([...next.pathCond, `(not ((_ is ${okCtor}) ${inner.val}))`]),
            val: inner.val,
            heap: cloneHeap(next.heap),
          });
          next.pathCond.push(`((_ is ${okCtor}) ${inner.val})`);
          return { val: `(${okCtor}_0 ${inner.val})`, state: next };
        }
        return inner;
      }

      default:
        return { val: lowerExprPure(expr, st, entryHeap, baseSmt, false, emitCheckCallback(st)), state: st };
    }
  };

  const applyCalleeContract = (
    calleeName: string,
    contracts: ContractClausesAst | undefined,
    calleeParams: Array<{ name: string; type: Ty }>,
    calleeRetTy: Ty,
    argVals: string[],
    st: SymState,
    span?: Span
  ): { val: string; state: SymState } => {
    const preHeap = cloneHeap(st.heap);
    const calleeEnv = new Map<string, { term: string; ty?: Ty }>();
    calleeParams.forEach((p, idx) => {
      if (argVals[idx] !== undefined) calleeEnv.set(p.name, { term: argVals[idx], ty: p.type });
    });
    const preCalleeState: SymState = {
      env: calleeEnv,
      heap: preHeap,
      pathCond: [...st.pathCond],
      returned: false,
      returnBranches: [],
      usesAssume: st.usesAssume,
    };

    // 1. Check callee `requires` at call site
    if (contracts?.requires) {
      for (const req of contracts.requires) {
        const reqTerm = lowerExprPure(req.expr, preCalleeState, preHeap, baseSmt);
        emitVc(
          "requires",
          "E_VERIFY_REQUIRES",
          `Precondition of '${calleeName}' may not hold at call site`,
          st.pathCond,
          reqTerm,
          span,
          st.usesAssume
        );
      }
    }

    // 2. Check callee `modifies` are covered by caller's `modifies`, then havoc modified heap + emit frame axioms!
    const next = cloneState(st);
    const calleeModTerms: string[] = [];
    if (contracts?.modifies && contracts.modifies.length > 0) {
      for (const m of contracts.modifies) {
        const mTerm = lowerExprPure(m.target, preCalleeState, preHeap, baseSmt);
        calleeModTerms.push(mTerm);
        checkFrameAllowed(mTerm, st, span);
      }
      // Quantifier-free exact Burstall-Bornat store updates for `modifies` targets:
      // Any ref NOT in `calleeModTerms` automatically retains its pre-call value via Read-over-Write!
      for (const [k, oldMap] of preHeap.fields.entries()) {
        const [sName, fName] = k.split(".");
        const sDecl = checked.structs.get(sName);
        const fDecl = sDecl?.fields.find((x) => x.name === fName);
        const fSort = baseSmt.sortForTy(resolveParamTySimple(checked, fDecl?.type));
        let updatedMap = oldMap;
        for (const mTerm of calleeModTerms) {
          const freshFieldVal = baseSmt.declareConst(
            baseSmt.fresh(`post_${smtSanitizeIdent(sName)}_${smtSanitizeIdent(fName)}`),
            fSort
          );
          updatedMap = `(store ${updatedMap} ${mTerm} ${freshFieldVal})`;
        }
        next.heap.fields.set(k, updatedMap);
      }
      // Also allow modified arrays to change length & contents
      let updatedArrLen = preHeap.arrLen;
      for (const mTerm of calleeModTerms) {
        const freshLen = baseSmt.declareConst(baseSmt.fresh("post_arr_len"), "Int");
        next.pathCond.push(`(and (<= 0 ${freshLen}) (<= ${freshLen} ${smtIntLit(MAX_ARRAY_LEN)}))`);
        updatedArrLen = `(store ${updatedArrLen} ${mTerm} ${freshLen})`;
      }
      next.heap.arrLen = updatedArrLen;
    }

    // 3. Fresh symbolic return value + assume callee `ensures`
    const retSort = baseSmt.sortForTy(calleeRetTy);
    const retSym = baseSmt.declareConst(baseSmt.fresh(`ret_${calleeName}`), retSort);
    if (contracts?.ensures) {
      const postCalleeState: SymState = {
        env: new Map(calleeEnv),
        heap: next.heap,
        pathCond: [...next.pathCond],
        returned: false,
        returnBranches: [],
        usesAssume: next.usesAssume,
      };
      for (const ens of contracts.ensures) {
        const ensSt = cloneState(postCalleeState);
        ensSt.env.set(ens.binder ?? "result", { term: retSym, ty: calleeRetTy });
        const ensTerm = lowerExprPure(ens.expr, ensSt, preHeap, baseSmt);
        next.pathCond.push(ensTerm);
      }
    }

    return { val: retSym, state: next };
  };

  const execWhileDeductive = (
    expr: Extract<Expr, { kind: "while_expr" }>,
    st: SymState,
    inlineDepth: number
  ): { val: string; state: SymState } => {
    const invs = expr.contracts?.invariants ?? [];
    const decs = expr.contracts?.decreases ?? [];

    // 1. Check loop invariants hold on entry
    for (const inv of invs) {
      const initTerm = lowerExprPure(inv.expr, st, entryHeap, baseSmt);
      emitVc("loop_invariant_init", "E_VERIFY_LOOP_INV_INIT", `Loop invariant may not hold on entry in '${fnName}'`, st.pathCond, initTerm, inv.span, st.usesAssume);
    }

    // 2. Havoc mutated locals to arbitrary symbolic values at loop head
    const mutated = collectMutatedVars(expr.body);
    const makeHavocState = (): SymState => {
      const h = cloneState(st);
      for (const vName of mutated) {
        const prev = h.env.get(vName);
        if (prev) {
          const sym = baseSmt.declareConst(baseSmt.fresh(`loop_${vName}`), baseSmt.sortForTy(prev.ty));
          h.env.set(vName, { term: sym, ty: prev.ty });
        }
      }
      for (const inv of invs) {
        h.pathCond.push(lowerExprPure(inv.expr, h, entryHeap, baseSmt));
      }
      return h;
    };

    // 3. Inductive step: assume invariants && cond, execute body, prove invariants & decreases!
    const stepIn = makeHavocState();
    const condStep = lowerExprPure(expr.cond, stepIn, entryHeap, baseSmt);
    stepIn.pathCond.push(condStep);
    const preDec = decs.length > 0 ? decs[0].exprs.map((e) => lowerExprPure(e, stepIn, entryHeap, baseSmt)) : [];

    const stepOut = execBlock(expr.body, stepIn, inlineDepth);
    if (!stepOut.state.returned) {
      for (const inv of invs) {
        const postInv = lowerExprPure(inv.expr, stepOut.state, entryHeap, baseSmt);
        emitVc("loop_invariant_preserved", "E_VERIFY_LOOP_INV_PRESERVED", `Loop invariant may not be preserved by loop body in '${fnName}'`, stepOut.state.pathCond, postInv, inv.span, stepOut.state.usesAssume);
      }
      if (preDec.length > 0) {
        const postDec = decs[0].exprs.map((e) => lowerExprPure(e, stepOut.state, entryHeap, baseSmt));
        emitVc(
          "decreases",
          "E_VERIFY_DECREASES",
          `Loop termination measure 'decreases' may not strictly decrease or stay non-negative in '${fnName}'`,
          stepOut.state.pathCond,
          buildLexDecreaseCond(preDec, postDec),
          decs[0].span,
          stepOut.state.usesAssume
        );
      }
    }

    // 4. Loop exit state: havoced state assuming invariants && !cond
    const afterLoop = makeHavocState();
    afterLoop.returnBranches.push(...stepOut.state.returnBranches);
    const exitCond = lowerExprPure(expr.cond, afterLoop, entryHeap, baseSmt);
    afterLoop.pathCond.push(`(not ${exitCond})`);
    return { val: "0", state: afterLoop };
  };

  const execWhileBounded = (
    expr: Extract<Expr, { kind: "while_expr" }>,
    st: SymState,
    inlineDepth: number
  ): { val: string; state: SymState } => {
    let cur = cloneState(st);
    const exitStates: SymState[] = [];

    for (let iter = 0; iter < options.bound; iter++) {
      const cRes = execExpr(expr.cond, cur, inlineDepth);
      const exitBranch = cloneState(cRes.state);
      exitBranch.pathCond.push(`(not ${cRes.val})`);
      exitStates.push(exitBranch);

      const bodyIn = cloneState(cRes.state);
      bodyIn.pathCond.push(cRes.val);
      const bodyOut = execBlock(expr.body, bodyIn, inlineDepth);
      cur = bodyOut.state;
      if (cur.returned) break;
    }

    // After `bound` iterations, check if the loop condition can STILL be true -> UNWIND_EXCEEDED!
    if (!cur.returned) {
      const finalCond = execExpr(expr.cond, cur, inlineDepth);
      emitVc(
        "unwind",
        "E_VERIFY_UNWIND_EXCEEDED",
        `Bounded loop unrolling depth (${options.bound}) exceeded in '${fnName}' — increase --bound or add a loop invariant in deductive mode (VERIFICATION_SPEC §8.2)`,
        finalCond.state.pathCond,
        `(not ${finalCond.val})`,
        expr.span,
        finalCond.state.usesAssume
      );
      const lastExit = cloneState(finalCond.state);
      lastExit.pathCond.push(`(not ${finalCond.val})`);
      exitStates.push(lastExit);
    }

    // Merge exit states
    let merged = exitStates[exitStates.length - 1] ?? cur;
    for (let i = exitStates.length - 2; i >= 0; i--) {
      const c = andAll(exitStates[i].pathCond);
      merged = mergeStates(c, exitStates[i], merged, baseSmt);
    }
    return { val: "0", state: merged };
  };

  const execForLoop = (
    expr: Extract<Expr, { kind: "for_expr" }>,
    st: SymState,
    inlineDepth: number
  ): { val: string; state: SymState } => {
    const iterRes = execExpr(expr.iter, st, inlineDepth);
    const iterTy = checked.exprInfo.get(expr.iter)?.type;
    const rIter = iterTy ? checked.solver.resolvePositive(iterTy) : undefined;
    let lo = "0";
    let hi = "0";
    let getElem = (idx: string): string => idx;
    let elemTy: Ty = TY_NUMBER;

    if (rIter?.kind === "struct" && rIter.name === "Range") {
      lo = `(SplRange_start ${iterRes.val})`;
      hi = `(SplRange_end ${iterRes.val})`;
      elemTy = TY_NUMBER;
    } else if (rIter?.kind === "array") {
      hi = `(select ${iterRes.state.heap.arrLen} ${iterRes.val})`;
      const dataMap = getArrDataMap(iterRes.state.heap, baseSmt, rIter.elem);
      getElem = (idx) => `(select (select ${dataMap} ${iterRes.val}) ${idx})`;
      elemTy = rIter.elem;
    } else if (rIter?.kind === "readonly_array") {
      const roDt = baseSmt.sortForTy(rIter);
      hi = `(${roDt}_len ${iterRes.val})`;
      getElem = (idx) => `(select (${roDt}_data ${iterRes.val}) ${idx})`;
      elemTy = rIter.elem;
    } else {
      return { val: "0", state: iterRes.state };
    }

    if (options.mode === "bounded") {
      let cur = cloneState(iterRes.state);
      let idxTerm = lo;
      const exitStates: SymState[] = [];
      for (let step = 0; step < options.bound; step++) {
        const cond = `(< ${idxTerm} ${hi})`;
        const ex = cloneState(cur);
        ex.pathCond.push(`(not ${cond})`);
        exitStates.push(ex);

        const bodyIn = cloneState(cur);
        bodyIn.pathCond.push(cond);
        bodyIn.env.set(expr.binding, { term: getElem(idxTerm), ty: elemTy });
        const bodyOut = execBlock(expr.body, bodyIn, inlineDepth);
        cur = bodyOut.state;
        idxTerm = `(+ ${idxTerm} 1)`;
        if (cur.returned) break;
      }
      if (!cur.returned) {
        emitVc(
          "unwind",
          "E_VERIFY_UNWIND_EXCEEDED",
          `Bounded for-loop unrolling depth (${options.bound}) exceeded in '${fnName}'`,
          cur.pathCond,
          `(not (< ${idxTerm} ${hi}))`,
          expr.span,
          cur.usesAssume
        );
        const lastExit = cloneState(cur);
        lastExit.pathCond.push(`(not (< ${idxTerm} ${hi}))`);
        exitStates.push(lastExit);
      }
      let merged = exitStates[exitStates.length - 1] ?? cur;
      for (let i = exitStates.length - 2; i >= 0; i--) {
        merged = mergeStates(andAll(exitStates[i].pathCond), exitStates[i], merged, baseSmt);
      }
      return { val: "0", state: merged };
    }

    // Deductive `for` loop with optional invariants
    const invs = expr.contracts?.invariants ?? [];
    for (const inv of invs) {
      emitVc("loop_invariant_init", "E_VERIFY_LOOP_INV_INIT", `Loop invariant may not hold on entry in '${fnName}'`, iterRes.state.pathCond, lowerExprPure(inv.expr, iterRes.state, entryHeap, baseSmt), inv.span, iterRes.state.usesAssume);
    }
    const mutated = collectMutatedVars(expr.body);
    const makeHavoc = (): SymState => {
      const h = cloneState(iterRes.state);
      for (const vName of mutated) {
        const prev = h.env.get(vName);
        if (prev) h.env.set(vName, { term: baseSmt.declareConst(baseSmt.fresh(`for_${vName}`), baseSmt.sortForTy(prev.ty)), ty: prev.ty });
      }
      for (const inv of invs) h.pathCond.push(lowerExprPure(inv.expr, h, entryHeap, baseSmt));
      return h;
    };
    const stepIn = makeHavoc();
    const symIdx = baseSmt.declareConst(baseSmt.fresh("for_i"), "Int");
    stepIn.pathCond.push(`(and (<= ${lo} ${symIdx}) (< ${symIdx} ${hi}))`);
    stepIn.env.set(expr.binding, { term: getElem(symIdx), ty: elemTy });
    const stepOut = execBlock(expr.body, stepIn, inlineDepth);
    if (!stepOut.state.returned) {
      for (const inv of invs) {
        emitVc("loop_invariant_preserved", "E_VERIFY_LOOP_INV_PRESERVED", `Loop invariant may not be preserved in '${fnName}'`, stepOut.state.pathCond, lowerExprPure(inv.expr, stepOut.state, entryHeap, baseSmt), inv.span, stepOut.state.usesAssume);
      }
    }
    return { val: "0", state: makeHavoc() };
  };

  // Run symbolic execution over function body
  const initState: SymState = {
    env: new Map(entryEnv),
    heap: cloneHeap(entryHeap),
    pathCond: [],
    returned: false,
    returnBranches: [],
    usesAssume: false,
  };

  const bodyRes = execBlock(fn.body, initState, 0);

  // Collect all normal-exit + early-return exit paths
  const exits: Array<{ cond: string[]; val: string; heap: HeapState; usesAssume: boolean }> = [];
  for (const rb of bodyRes.state.returnBranches) {
    exits.push({ cond: [rb.cond], val: rb.val, heap: rb.heap, usesAssume: bodyRes.state.usesAssume });
  }
  if (!bodyRes.state.returned) {
    exits.push({ cond: bodyRes.state.pathCond, val: bodyRes.val, heap: bodyRes.state.heap, usesAssume: bodyRes.state.usesAssume });
  }

  // Check postconditions (`ensures`) and `impl Self` exit struct invariants across every exit path!
  for (const ex of exits) {
    const exitState: SymState = {
      env: new Map(entryEnv),
      heap: ex.heap,
      pathCond: ex.cond,
      returned: false,
      returnBranches: [],
      usesAssume: ex.usesAssume,
    };

    if (selfCtx?.decl?.invariants?.length) {
      checkSelfInvariant(exitState, "invariant", `Struct '${selfCtx.name}' invariant may not hold at exit of '${fnName}'`, fn.span);
    }

    if (fn.contracts?.ensures) {
      for (const ens of fn.contracts.ensures) {
        const ensState = cloneState(exitState);
        ensState.env.set(ens.binder ?? "result", { term: ex.val, ty: retTy });
        const ensTerm = lowerExprPure(ens.expr, ensState, entryHeap, baseSmt, false, (k, c, m, cond, sp) => {
          emitVc("spec_well_defined", "E_SPEC_WELL_DEFINED", `Postcondition well-definedness failed (${m})`, ex.cond, cond, sp ?? ens.span, ex.usesAssume);
        });
        emitVc("ensures", "E_VERIFY_ENSURES", `Postcondition failed in '${fnName}'`, ex.cond, ensTerm, ens.span, ex.usesAssume);
      }
    }
  }

  return vcs;
}

function buildLexDecreaseCond(before: string[], after: string[]): string {
  // Lexicographic well-founded order on Int >= 0:
  // all before_i >= 0, all after_i >= 0, and exists k: (before_j == after_j for j < k) and after_k < before_k
  const nonNeg: string[] = [];
  for (let i = 0; i < before.length; i++) {
    nonNeg.push(`(>= ${before[i]} 0)`);
    nonNeg.push(`(>= ${after[i]} 0)`);
  }
  const disj: string[] = [];
  for (let k = 0; k < before.length; k++) {
    const eqPrefix: string[] = [];
    for (let j = 0; j < k; j++) eqPrefix.push(`(= ${after[j]} ${before[j]})`);
    eqPrefix.push(`(< ${after[k]} ${before[k]})`);
    disj.push(andAll(eqPrefix));
  }
  return andAll([...nonNeg, orAll(disj)]);
}

function mergeStates(cond: string, thenSt: SymState, elseSt: SymState, smt: SmtScriptBuilder): SymState {
  if (thenSt.returned && !elseSt.returned) {
    const out = cloneState(elseSt);
    out.returnBranches = [...thenSt.returnBranches, ...elseSt.returnBranches];
    out.usesAssume = thenSt.usesAssume || elseSt.usesAssume;
    return out;
  }
  if (!thenSt.returned && elseSt.returned) {
    const out = cloneState(thenSt);
    out.returnBranches = [...thenSt.returnBranches, ...elseSt.returnBranches];
    out.usesAssume = thenSt.usesAssume || elseSt.usesAssume;
    return out;
  }

  // Compute longest common prefix of pathConds, preserving branch-local assumptions guarded by `cond`!
  let prefixLen = 0;
  while (
    prefixLen < thenSt.pathCond.length &&
    prefixLen < elseSt.pathCond.length &&
    thenSt.pathCond[prefixLen] === elseSt.pathCond[prefixLen]
  ) {
    prefixLen++;
  }
  const commonPath = thenSt.pathCond.slice(0, prefixLen);
  const thenExtra = thenSt.pathCond.slice(prefixLen).filter((c) => c !== cond);
  const elseExtra = elseSt.pathCond.slice(prefixLen).filter((c) => c !== `(not ${cond})`);
  if (thenExtra.length > 0) commonPath.push(implies(cond, andAll(thenExtra)));
  if (elseExtra.length > 0) commonPath.push(implies(`(not ${cond})`, andAll(elseExtra)));
  const env = new Map<string, { term: string; ty?: Ty }>();
  const keys = new Set([...thenSt.env.keys(), ...elseSt.env.keys()]);
  for (const k of keys) {
    const t = thenSt.env.get(k);
    const e = elseSt.env.get(k);
    if (t && e) {
      env.set(k, { term: t.term === e.term ? t.term : `(ite ${cond} ${t.term} ${e.term})`, ty: t.ty ?? e.ty });
    } else if (t) {
      env.set(k, t);
    } else if (e) {
      env.set(k, e);
    }
  }

  const fields = new Map<string, string>();
  const fKeys = new Set([...thenSt.heap.fields.keys(), ...elseSt.heap.fields.keys()]);
  for (const k of fKeys) {
    const tf = thenSt.heap.fields.get(k);
    const ef = elseSt.heap.fields.get(k);
    if (tf && ef) fields.set(k, tf === ef ? tf : `(ite ${cond} ${tf} ${ef})`);
    else if (tf) fields.set(k, tf);
    else if (ef) fields.set(k, ef);
  }

  const arrData = new Map<string, string>();
  const dKeys = new Set([...thenSt.heap.arrData.keys(), ...elseSt.heap.arrData.keys()]);
  for (const k of dKeys) {
    const td = thenSt.heap.arrData.get(k);
    const ed = elseSt.heap.arrData.get(k);
    if (td && ed) arrData.set(k, td === ed ? td : `(ite ${cond} ${td} ${ed})`);
    else if (td) arrData.set(k, td);
    else if (ed) arrData.set(k, ed);
  }

  void smt;
  return {
    env,
    heap: {
      alloc: thenSt.heap.alloc === elseSt.heap.alloc ? thenSt.heap.alloc : `(ite ${cond} ${thenSt.heap.alloc} ${elseSt.heap.alloc})`,
      fields,
      arrLen: thenSt.heap.arrLen === elseSt.heap.arrLen ? thenSt.heap.arrLen : `(ite ${cond} ${thenSt.heap.arrLen} ${elseSt.heap.arrLen})`,
      arrData,
    },
    pathCond: commonPath,
    returned: thenSt.returned && elseSt.returned,
    returnBranches: [...thenSt.returnBranches, ...elseSt.returnBranches],
    usesAssume: thenSt.usesAssume || elseSt.usesAssume,
  };
}

// ============================================================================
// Trait Behavioral Subtyping (LSP) Verification (VERIFICATION_SPEC §9.1)
// ============================================================================

function verifyTraitLsp(
  checked: CheckedProgram,
  fullName: string,
  traitContracts: ContractClausesAst,
  implFn: FnDecl,
  params: Array<{ name: string; type: Ty }>,
  retTy: Ty,
  selfCtx: SelfContext
): VerificationCondition[] {
  const vcs: VerificationCondition[] = [];
  const implContracts = implFn.contracts;
  if (!implContracts) return vcs;

  const numMode = detectNumberMode(implFn, checked);
  const smt = new SmtScriptBuilder(checked, numMode);
  const tracked: TrackedSymbol[] = [];
  const env = new Map<string, { term: string; ty?: Ty }>();

  const selfSym = smt.declareConst("p_self", smt.sortForTy(selfCtx.ty), true);
  env.set("self", { term: selfSym, ty: selfCtx.ty });
  tracked.push({ splName: "self", smtName: selfSym, ty: selfCtx.ty });
  for (const p of params) {
    const sym = smt.declareConst(`p_${smtSanitizeIdent(p.name)}`, smt.sortForTy(p.type), true);
    env.set(p.name, { term: sym, ty: p.type });
    tracked.push({ splName: p.name, smtName: sym, ty: p.type });
  }
  const retSym = smt.declareConst("p_result", smt.sortForTy(retTy), true);
  tracked.push({ splName: "result", smtName: retSym, ty: retTy });

  // Simple pure lowering for LSP contracts
  const evalSimple = (e: Expr, extra?: { binder: string; term: string }): string => {
    const localEnv = new Map(env);
    if (extra) localEnv.set(extra.binder, { term: extra.term, ty: retTy });
    const go = (ex: Expr): string => {
      switch (ex.kind) {
        case "bigint_lit":
          return smtIntLit(ex.value);
        case "num_lit":
          return numMode === "qf_fp" ? smtFpLit(ex.value) : smtIntLit(BigInt(Math.trunc(ex.value)));
        case "bool_lit":
          return ex.value ? "true" : "false";
        case "ident":
          return localEnv.get(ex.name)?.term ?? smt.declareConst(`free_${smtSanitizeIdent(ex.name)}`, "Int");
        case "unary":
          return ex.op === "!" ? `(not ${go(ex.operand)})` : `(- ${go(ex.operand)})`;
        case "binary": {
          const l = go(ex.left);
          const r = go(ex.right);
          if (ex.op === "and") return `(and ${l} ${r})`;
          if (ex.op === "or") return `(or ${l} ${r})`;
          if (ex.op === "==") return `(= ${l} ${r})`;
          if (ex.op === "!=") return `(not (= ${l} ${r}))`;
          return `(${ex.op} ${l} ${r})`;
        }
        case "field": {
          const o = go(ex.object);
          const sDecl = checked.structs.get(selfCtx.name);
          if (sDecl?.isReadonly) return `(RoStruct_${smtSanitizeIdent(selfCtx.name)}_${smtSanitizeIdent(ex.field)} ${o})`;
          const m = smt.declareConst(`H_${smtSanitizeIdent(selfCtx.name)}_${smtSanitizeIdent(ex.field)}_0`, "(Array Int Int)");
          return `(select ${m} ${o})`;
        }
        case "call":
          if (ex.callee.kind === "ident" && ex.callee.name === "old" && ex.args[0]) return go(ex.args[0]);
          return smt.declareConst(smt.fresh("call"), "Int");
        default:
          return smt.declareConst(smt.fresh("e"), "Int");
      }
    };
    return go(e);
  };

  const selfInvs = (selfCtx.decl?.invariants ?? []).map((inv) => evalSimple(inv.expr));
  const traitReq = andAll([...selfInvs, ...traitContracts.requires.map((r) => evalSimple(r.expr))]);

  // 1. Precondition weakening: Req_trait => Req_impl
  if (implContracts.requires.length > 0) {
    const implReq = andAll(implContracts.requires.map((r) => evalSimple(r.expr)));
    vcs.push({
      id: `${fullName}::trait_lsp_pre`,
      fnName: fullName,
      kind: "trait_lsp_pre",
      code: "E_VERIFY_TRAIT_LSP_PRE",
      message: `Trait impl '${fullName}' strengthens precondition (must satisfy Req_trait => Req_impl, VERIFICATION_SPEC §9.1)`,
      span: implFn.span,
      smt2: `${smt.build()}\n(assert (not ${implies(traitReq, implReq)}))`,
      querySymbols: smt.getQuerySymbols(),
      trackedSymbols: [...tracked],
      usesAssume: false,
      numberMode: numMode,
    });
  }

  // 2. Postcondition strengthening: (Req_trait and Ens_impl) => Ens_trait
  if (traitContracts.ensures.length > 0 && implContracts.ensures.length > 0) {
    const implEns = andAll(implContracts.ensures.map((e) => evalSimple(e.expr, { binder: e.binder ?? "result", term: retSym })));
    const traitEns = andAll(traitContracts.ensures.map((e) => evalSimple(e.expr, { binder: e.binder ?? "result", term: retSym })));
    vcs.push({
      id: `${fullName}::trait_lsp_post`,
      fnName: fullName,
      kind: "trait_lsp_post",
      code: "E_VERIFY_TRAIT_LSP_POST",
      message: `Trait impl '${fullName}' weakens postcondition (must satisfy (Req_trait && Ens_impl) => Ens_trait, VERIFICATION_SPEC §9.1)`,
      span: implFn.span,
      smt2: `${smt.build()}\n(assert (not ${implies(andAll([traitReq, implEns]), traitEns)}))`,
      querySymbols: smt.getQuerySymbols(),
      trackedSymbols: [...tracked],
      usesAssume: false,
      numberMode: numMode,
    });
  }

  // 3. Frame narrowing: Modifies_impl must be subset of Modifies_trait
  if (implContracts.modifies.length > 0) {
    const traitMods = new Set(traitContracts.modifies.map((m) => (m.target.kind === "ident" ? m.target.name : "")));
    for (const im of implContracts.modifies) {
      const mName = im.target.kind === "ident" ? im.target.name : "";
      if (!traitMods.has(mName)) {
        vcs.push({
          id: `${fullName}::trait_lsp_frame`,
          fnName: fullName,
          kind: "trait_lsp_frame",
          code: "E_VERIFY_TRAIT_LSP_FRAME",
          message: `Trait impl '${fullName}' modifies '${mName || "<expr>"}' which is not permitted by trait signature's 'modifies' clause (VERIFICATION_SPEC §9.1)`,
          span: im.span,
          smt2: "; Static LSP frame error",
          querySymbols: [],
          trackedSymbols: [],
          usesAssume: false,
          numberMode: numMode,
          isStaticError: true,
        });
      }
    }
  }

  return vcs;
}
