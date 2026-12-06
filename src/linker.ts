import { SignatureCatalog } from "./catalog.js";
import { sortKeysCodePoint } from "./canonical.js";
import { CheckedProgram, checkProgram } from "./checker.js";
import {
  CheckResult,
  normalizeSplSource,
} from "./interpreter.js";
import { sha256Hex } from "./canonical.js";
import { computeCatalogSha256 } from "./catalog.js";
import {
  PackageManifest,
  ProfileRemap,
  ResolveDependenciesOptions,
  ResolvedPackage,
  SplLockfile,
  computeLockSha256,
  resolveDependencies,
} from "./package.js";
import { parse } from "./parser.js";
import {
  BlockStmt,
  Expr,
  FnDecl,
  LValue,
  ProgramAst,
  SplCompileError,
  SplDiagnostic,
  StateDecl,
  Stmt,
  TypeAst,
  TypeDecl,
  UseDecl,
  canonicalTypeString,
} from "./types.js";

function formatTypeAstForPrompt(t: TypeAst): string {
  switch (t.kind) {
    case "t_prim":
      switch (t.name) {
        case "null": return "Null";
        case "bool": return "Bool";
        case "int": return "Int";
        case "float": return "Float";
        case "string": return "Str";
        case "json": return "Json";
        case "void": return "Void";
        case "Error": return "Error";
      }
    case "t_named":
      return t.name;
    case "t_str_lit":
      return JSON.stringify(t.value);
    case "t_list":
      return `List[${formatTypeAstForPrompt(t.elem)}]`;
    case "t_map":
      return `Map[Str, ${formatTypeAstForPrompt(t.value)}]`;
    case "t_nullable":
      return `${formatTypeAstForPrompt(t.inner)}?`;
    case "t_union":
      return t.members.map(formatTypeAstForPrompt).join(" | ");
    case "t_record":
      return `{ ${t.fields.map((f) => `${f.name}${f.optional ? "?" : ""}: ${formatTypeAstForPrompt(f.type)}`).join(", ")} }`;
  }
}

export interface ExportedSymbolInfo {
  kind: "fn" | "type";
  name: string;
  mangledName: string;
  isPub: boolean;
  isAsync?: boolean;
  signature?: string;
  pkgName: string;
  moduleName: string;
  moduleIndex: number;
}

export interface AuditedPackageModule {
  pkgName: string;
  moduleIndex: number;
  relPath: string;
  moduleName: string;
  linkedAst: ProgramAst;
  checked: CheckedProgram;
  mangledAst: ProgramAst;
  symbols: Map<string, ExportedSymbolInfo>;
}

export interface AuditedPackage {
  pkg: ResolvedPackage;
  modules: AuditedPackageModule[];
  capabilities: string[];
  pure: boolean;
  exportsBySymbol: Map<string, ExportedSymbolInfo>;
  exportsBySubmodule: Map<string, Map<string, ExportedSymbolInfo>>;
}

export interface AuditTreeNode {
  name: string;
  version: string;
  source: string;
  sha256: string;
  pure: boolean;
  capabilities: string[];
  remaps: ProfileRemap;
  dependencies: AuditTreeNode[];
}

export interface ProjectAuditResult {
  resolved: Map<string, ResolvedPackage>;
  audited: Map<string, AuditedPackage>;
  auditTree: AuditTreeNode[];
  lock: SplLockfile;
  lockSha256: string;
  importedModules: Record<string, string[]>;
  importedSignatures: string[];
}

export interface LinkedProjectCheckResult extends CheckResult {
  rawAst: ProgramAst;
  linkedAst: ProgramAst;
  audit: ProjectAuditResult;
}

function sanitizeIdentPart(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, "_");
}

function stemName(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.spl$/i, "");
}

function rewriteTypeAst(t: TypeAst, typeMap: Map<string, string>): TypeAst {
  switch (t.kind) {
    case "t_prim":
    case "t_str_lit":
      return t;
    case "t_named": {
      const mapped = typeMap.get(t.name);
      return mapped ? { ...t, name: mapped } : t;
    }
    case "t_list":
      return { ...t, elem: rewriteTypeAst(t.elem, typeMap) };
    case "t_map":
      return { ...t, value: rewriteTypeAst(t.value, typeMap) };
    case "t_nullable":
      return { ...t, inner: rewriteTypeAst(t.inner, typeMap) };
    case "t_union":
      return { ...t, members: t.members.map((m) => rewriteTypeAst(m, typeMap)) };
    case "t_record":
      return {
        ...t,
        fields: t.fields.map((f) => ({ ...f, type: rewriteTypeAst(f.type, typeMap) })),
      };
  }
}

interface RewriteEnv {
  typeMap: Map<string, string>;
  fnMap: Map<string, string>;
  stateMap: Map<string, string>;
  remap?: ProfileRemap;
}

function rewriteProfileLiteral(expr: Expr | undefined, map: Record<string, string> | undefined): Expr | undefined {
  if (!expr || !map) return expr;
  if (expr.kind === "lit_string" && Object.prototype.hasOwnProperty.call(map, expr.value)) {
    return { ...expr, value: map[expr.value] };
  }
  return expr;
}

function rewriteExpr(expr: Expr, env: RewriteEnv, bound: Set<string>): Expr {
  switch (expr.kind) {
    case "lit_null":
    case "lit_bool":
    case "lit_int":
    case "lit_float":
    case "lit_string":
      return expr;
    case "template_str":
      return {
        ...expr,
        parts: expr.parts.map((p) =>
          p.kind === "text" ? p : { ...p, expr: rewriteExpr(p.expr, env, bound) }
        ),
      };
    case "list_lit":
      return { ...expr, items: expr.items.map((it) => rewriteExpr(it, env, bound)) };
    case "typed_empty_list":
      return { ...expr, elemTypeAst: rewriteTypeAst(expr.elemTypeAst, env.typeMap) };
    case "typed_empty_map":
      return { ...expr, valueTypeAst: rewriteTypeAst(expr.valueTypeAst, env.typeMap) };
    case "record_lit":
      return {
        ...expr,
        entries: expr.entries.map((e) =>
          e.kind === "spread"
            ? { ...e, expr: rewriteExpr(e.expr, env, bound) }
            : { ...e, value: rewriteExpr(e.value, env, bound) }
        ),
      };
    case "var_ref": {
      if (bound.has(expr.name)) return expr;
      const mappedState = env.stateMap.get(expr.name);
      if (mappedState) return { ...expr, name: mappedState };
      const mappedFn = env.fnMap.get(expr.name);
      if (mappedFn) return { ...expr, name: mappedFn };
      return expr;
    }
    case "unary":
      return { ...expr, operand: rewriteExpr(expr.operand, env, bound) };
    case "binary":
      return {
        ...expr,
        left: rewriteExpr(expr.left, env, bound),
        right: rewriteExpr(expr.right, env, bound),
      };
    case "range":
      return {
        ...expr,
        start: rewriteExpr(expr.start, env, bound),
        end: rewriteExpr(expr.end, env, bound),
      };
    case "await":
      return { ...expr, expr: rewriteExpr(expr.expr, env, bound) };
    case "lambda": {
      const nextBound = new Set(bound);
      const params = expr.params.map((p) => {
        nextBound.add(p.name);
        return p.typeAst ? { ...p, typeAst: rewriteTypeAst(p.typeAst, env.typeMap) } : p;
      });
      return { ...expr, params, body: rewriteExpr(expr.body, env, nextBound) };
    }
    case "cast":
      return {
        ...expr,
        expr: rewriteExpr(expr.expr, env, bound),
        targetTypeAst: rewriteTypeAst(expr.targetTypeAst, env.typeMap),
      };
    case "try_opt":
      return { ...expr, expr: rewriteExpr(expr.expr, env, bound) };
    case "prop_access":
      return { ...expr, object: rewriteExpr(expr.object, env, bound) };
    case "index_access":
      return {
        ...expr,
        object: rewriteExpr(expr.object, env, bound),
        index: rewriteExpr(expr.index, env, bound),
      };
    case "call": {
      const callee = rewriteExpr(expr.callee, env, bound);
      const args = expr.args.map((a) => rewriteExpr(a, env, bound));
      return { ...expr, callee, args };
    }
    case "eff_ask": {
      const args = expr.args.map((a, i) => {
        const rw = rewriteExpr(a, env, bound);
        return i === 0 ? (rewriteProfileLiteral(rw, env.remap?.models) ?? rw) : rw;
      });
      return { ...expr, typeAst: rewriteTypeAst(expr.typeAst, env.typeMap), args };
    }
    case "eff_decide": {
      const args = expr.args.map((a, i) => {
        const rw = rewriteExpr(a, env, bound);
        return i === 0 ? (rewriteProfileLiteral(rw, env.remap?.decisions) ?? rw) : rw;
      });
      return { ...expr, args };
    }
    case "eff_web_search":
      return { ...expr, args: expr.args.map((a) => rewriteExpr(a, env, bound)) };
    case "eff_web_fetch":
      return { ...expr, args: expr.args.map((a) => rewriteExpr(a, env, bound)) };
    case "eff_fs": {
      const args = expr.args.map((a, i) => {
        const rw = rewriteExpr(a, env, bound);
        return i === 0 ? (rewriteProfileLiteral(rw, env.remap?.fs) ?? rw) : rw;
      });
      return { ...expr, args };
    }
    case "eff_shell": {
      const args = expr.args.map((a, i) => {
        const rw = rewriteExpr(a, env, bound);
        return i === 0 ? (rewriteProfileLiteral(rw, env.remap?.shell) ?? rw) : rw;
      });
      return { ...expr, args };
    }
    case "eff_js_tool":
      return { ...expr, arg: rewriteExpr(expr.arg, env, bound) };
    case "eff_mcp_tool":
      return { ...expr, arg: rewriteExpr(expr.arg, env, bound) };
  }
}

function rewriteLValue(lv: LValue, env: RewriteEnv, bound: Set<string>): LValue {
  const root = !bound.has(lv.root) && env.stateMap.has(lv.root) ? env.stateMap.get(lv.root)! : lv.root;
  return {
    ...lv,
    root,
    segments: lv.segments.map((seg) =>
      seg.kind === "field" ? seg : { ...seg, index: rewriteExpr(seg.index, env, bound) }
    ),
  };
}

function rewriteBlock(block: BlockStmt, env: RewriteEnv, parentBound: Set<string>): BlockStmt {
  const bound = new Set(parentBound);
  const stmts: Stmt[] = [];
  for (const s of block.stmts) {
    stmts.push(rewriteStmt(s, env, bound));
  }
  return { ...block, stmts };
}

function rewriteStmt(stmt: Stmt, env: RewriteEnv, bound: Set<string>): Stmt {
  switch (stmt.kind) {
    case "let": {
      const init = rewriteExpr(stmt.init, env, bound);
      const typeAst = stmt.typeAst ? rewriteTypeAst(stmt.typeAst, env.typeMap) : undefined;
      bound.add(stmt.name);
      return { ...stmt, typeAst, init };
    }
    case "assign":
      return {
        ...stmt,
        target: rewriteLValue(stmt.target, env, bound),
        value: rewriteExpr(stmt.value, env, bound),
      };
    case "if":
      return {
        ...stmt,
        cond: rewriteExpr(stmt.cond, env, bound),
        thenBlock: rewriteBlock(stmt.thenBlock, env, bound),
        elseBranch: stmt.elseBranch
          ? stmt.elseBranch.kind === "block"
            ? rewriteBlock(stmt.elseBranch, env, bound)
            : (rewriteStmt(stmt.elseBranch, env, new Set(bound)) as Extract<Stmt, { kind: "if" }>)
          : undefined,
      };
    case "switch":
      return {
        ...stmt,
        discriminant: rewriteExpr(stmt.discriminant, env, bound),
        cases: stmt.cases.map((c) => ({ ...c, body: rewriteBlock(c.body, env, bound) })),
        defaultBlock: stmt.defaultBlock ? rewriteBlock(stmt.defaultBlock, env, bound) : undefined,
      };
    case "while":
      return {
        ...stmt,
        cond: rewriteExpr(stmt.cond, env, bound),
        body: rewriteBlock(stmt.body, env, bound),
      };
    case "loop":
      return { ...stmt, body: rewriteBlock(stmt.body, env, bound) };
    case "for": {
      const iterable = rewriteExpr(stmt.iterable, env, bound);
      const innerBound = new Set(bound);
      innerBound.add(stmt.itemName);
      return { ...stmt, iterable, body: rewriteBlock(stmt.body, env, innerBound) };
    }
    case "try": {
      const tryBlock = rewriteBlock(stmt.tryBlock, env, bound);
      const catchBound = new Set(bound);
      catchBound.add(stmt.errName);
      return { ...stmt, tryBlock, catchBlock: rewriteBlock(stmt.catchBlock, env, catchBound) };
    }
    case "return":
      return { ...stmt, value: stmt.value ? rewriteExpr(stmt.value, env, bound) : undefined };
    case "break":
    case "continue":
      return stmt;
    case "expr_stmt":
      return { ...stmt, expr: rewriteExpr(stmt.expr, env, bound) };
  }
}

function rewriteProgramAst(
  ast: ProgramAst,
  env: RewriteEnv,
  renameDeclarations: boolean
): ProgramAst {
  const types: TypeDecl[] = ast.types.map((td) => ({
    ...td,
    name: renameDeclarations ? (env.typeMap.get(td.name) ?? td.name) : td.name,
    typeAst: rewriteTypeAst(td.typeAst, env.typeMap),
  }));

  const inputs = ast.inputs.map((inp) => ({
    ...inp,
    typeAst: rewriteTypeAst(inp.typeAst, env.typeMap),
    defaultExpr: inp.defaultExpr ? rewriteExpr(inp.defaultExpr, env, new Set()) : undefined,
  }));

  const states: StateDecl[] = ast.states.map((st) => ({
    ...st,
    name: renameDeclarations ? (env.stateMap.get(st.name) ?? st.name) : st.name,
    typeAst: rewriteTypeAst(st.typeAst, env.typeMap),
    initExpr: rewriteExpr(st.initExpr, env, new Set()),
  }));

  const functions: FnDecl[] = ast.functions.map((fn) => {
    const paramBound = new Set<string>(inputs.map((i) => i.name));
    const params = fn.params.map((p) => {
      paramBound.add(p.name);
      return { ...p, typeAst: rewriteTypeAst(p.typeAst, env.typeMap) };
    });
    return {
      ...fn,
      name: renameDeclarations ? (env.fnMap.get(fn.name) ?? fn.name) : fn.name,
      params,
      retTypeAst: rewriteTypeAst(fn.retTypeAst, env.typeMap),
      body: rewriteBlock(fn.body, env, paramBound),
    };
  });

  const topBound = new Set<string>(inputs.map((i) => i.name));
  const topStmts = ast.topStmts.map((s) => rewriteStmt(s, env, topBound));

  return {
    ...ast,
    uses: [],
    types,
    inputs,
    states,
    functions,
    topStmts,
  };
}

function resolveUseDeclsIntoAst(
  consumerAst: ProgramAst,
  availableDeps: Map<string, AuditedPackage>,
  allowedDepNames: Set<string>
): ProgramAst {
  const uses: UseDecl[] = consumerAst.uses ?? [];
  if (uses.length === 0) {
    return consumerAst;
  }

  const diagnostics: SplDiagnostic[] = [];
  const importTypeMap = new Map<string, string>();
  const importFnMap = new Map<string, string>();
  const includedModules = new Map<string, AuditedPackageModule>();

  const localTypeNames = new Set(consumerAst.types.map((t) => t.name));
  const localFnNames = new Set(consumerAst.functions.map((f) => f.name));
  const localStateNames = new Set(consumerAst.states.map((s) => s.name));
  const localInputNames = new Set(consumerAst.inputs.map((i) => i.name));

  function bindImportedSymbol(sym: ExportedSymbolInfo, span: UseDecl["span"]): void {
    if (!sym.isPub) {
      diagnostics.push({
        code: "E_PRIVATE_SYMBOL",
        message: `Symbol '${sym.name}' in package '${sym.pkgName}' is private; mark it 'pub' to export it`,
        span,
      });
      return;
    }

    if (sym.kind === "type") {
      if (localTypeNames.has(sym.name) || importTypeMap.has(sym.name)) {
        diagnostics.push({
          code: "E_IMPORT_COLLISION",
          message: `Imported type '${sym.name}' collides with an existing declaration or import`,
          span,
        });
        return;
      }
      importTypeMap.set(sym.name, sym.mangledName);
    } else {
      if (
        localFnNames.has(sym.name) ||
        localStateNames.has(sym.name) ||
        localInputNames.has(sym.name) ||
        importFnMap.has(sym.name)
      ) {
        diagnostics.push({
          code: "E_IMPORT_COLLISION",
          message: `Imported function '${sym.name}' collides with an existing declaration or import`,
          span,
        });
        return;
      }
      importFnMap.set(sym.name, sym.mangledName);
    }

    const pkg = availableDeps.get(sym.pkgName);
    if (pkg) {
      const mod = pkg.modules[sym.moduleIndex];
      if (mod) {
        includedModules.set(`${sym.pkgName}::${sym.moduleIndex}`, mod);
      }
    }
  }

  for (const u of uses) {
    const pkgName = u.modulePath[0];
    if (!pkgName || !allowedDepNames.has(pkgName) || !availableDeps.has(pkgName)) {
      diagnostics.push({
        code: "E_UNKNOWN_MODULE",
        message: `Unknown dependency package '${pkgName ?? ""}' in 'use' declaration (declare it under [dependencies] in spl.toml)`,
        span: u.span,
      });
      continue;
    }
    const dep = availableDeps.get(pkgName)!;

    if (u.items && u.items.length > 0) {
      // `use pkg::{ a, b };` or `use pkg::submod::{ a, b };`
      let table: Map<string, ExportedSymbolInfo> | undefined;
      if (u.modulePath.length === 1) {
        table = dep.exportsBySymbol;
      } else if (u.modulePath.length === 2) {
        table = dep.exportsBySubmodule.get(u.modulePath[1]);
        if (!table) {
          diagnostics.push({
            code: "E_UNKNOWN_MODULE",
            message: `Unknown submodule '${u.modulePath[1]}' in package '${pkgName}'`,
            span: u.span,
          });
          continue;
        }
      } else {
        diagnostics.push({
          code: "E_UNKNOWN_MODULE",
          message: `Unsupported module path '${u.modulePath.join("::")}'`,
          span: u.span,
        });
        continue;
      }

      for (const item of u.items) {
        const sym = table.get(item);
        if (!sym) {
          diagnostics.push({
            code: "E_UNKNOWN_SYMBOL",
            message: `Symbol '${item}' not found in '${u.modulePath.join("::")}'`,
            span: u.span,
          });
          continue;
        }
        bindImportedSymbol(sym, u.span);
      }
    } else if (u.modulePath.length === 1) {
      // `use pkg;` -> import all pub symbols from pkg
      for (const sym of dep.exportsBySymbol.values()) {
        if (sym.isPub) bindImportedSymbol(sym, u.span);
      }
    } else if (u.modulePath.length === 2) {
      // `use pkg::sym;` OR `use pkg::submod;`
      const maybeSym = dep.exportsBySymbol.get(u.modulePath[1]);
      const maybeSub = dep.exportsBySubmodule.get(u.modulePath[1]);
      if (maybeSym) {
        bindImportedSymbol(maybeSym, u.span);
      } else if (maybeSub) {
        for (const sym of maybeSub.values()) {
          if (sym.isPub) bindImportedSymbol(sym, u.span);
        }
      } else {
        diagnostics.push({
          code: "E_UNKNOWN_SYMBOL",
          message: `Symbol or submodule '${u.modulePath[1]}' not found in package '${pkgName}'`,
          span: u.span,
        });
      }
    } else if (u.modulePath.length === 3) {
      // `use pkg::submod::sym;`
      const sub = dep.exportsBySubmodule.get(u.modulePath[1]);
      if (!sub) {
        diagnostics.push({
          code: "E_UNKNOWN_MODULE",
          message: `Unknown submodule '${u.modulePath[1]}' in package '${pkgName}'`,
          span: u.span,
        });
        continue;
      }
      const sym = sub.get(u.modulePath[2]);
      if (!sym) {
        diagnostics.push({
          code: "E_UNKNOWN_SYMBOL",
          message: `Symbol '${u.modulePath[2]}' not found in '${pkgName}::${u.modulePath[1]}'`,
          span: u.span,
        });
        continue;
      }
      bindImportedSymbol(sym, u.span);
    } else {
      diagnostics.push({
        code: "E_UNKNOWN_MODULE",
        message: `Unsupported module path '${u.modulePath.join("::")}'`,
        span: u.span,
      });
    }
  }

  if (diagnostics.length > 0) {
    throw new SplCompileError(diagnostics);
  }

  // Rewrite references inside consumerAst (without renaming consumer's own declarations)
  const rewrittenConsumer = rewriteProgramAst(
    consumerAst,
    {
      typeMap: importTypeMap,
      fnMap: importFnMap,
      stateMap: new Map(),
    },
    false
  );

  // Merge imported mangled dependency modules (deduplicated by name)
  const mergedTypes: TypeDecl[] = [];
  const mergedStates: StateDecl[] = [];
  const mergedFns: FnDecl[] = [];
  const seenTypes = new Set<string>();
  const seenStates = new Set<string>();
  const seenFns = new Set<string>();

  for (const mod of includedModules.values()) {
    for (const td of mod.mangledAst.types) {
      if (!seenTypes.has(td.name)) {
        seenTypes.add(td.name);
        mergedTypes.push(td);
      }
    }
    for (const st of mod.mangledAst.states) {
      if (!seenStates.has(st.name)) {
        seenStates.add(st.name);
        mergedStates.push(st);
      }
    }
    for (const fn of mod.mangledAst.functions) {
      if (!seenFns.has(fn.name)) {
        seenFns.add(fn.name);
        mergedFns.push(fn);
      }
    }
  }

  return {
    ...rewrittenConsumer,
    uses: [],
    types: [...mergedTypes, ...rewrittenConsumer.types],
    states: [...mergedStates, ...rewrittenConsumer.states],
    functions: [...mergedFns, ...rewrittenConsumer.functions],
  };
}

function buildMangledModuleAst(
  pkg: ResolvedPackage,
  moduleIndex: number,
  linkedAst: ProgramAst
): { mangledAst: ProgramAst; typeMap: Map<string, string>; fnMap: Map<string, string> } {
  const prefix = `__pkg_${sanitizeIdentPart(pkg.name)}__${moduleIndex}__`;
  const typeMap = new Map<string, string>();
  const stateMap = new Map<string, string>();
  const fnMap = new Map<string, string>();

  for (const td of linkedAst.types) {
    // Already-mangled symbols from transitive dependencies keep their globally unique prefix
    typeMap.set(td.name, td.name.startsWith("__pkg_") ? td.name : `${prefix}${td.name}`);
  }
  for (const st of linkedAst.states) {
    stateMap.set(st.name, st.name.startsWith("__pkg_") ? st.name : `${prefix}${st.name}`);
  }
  for (const fn of linkedAst.functions) {
    fnMap.set(fn.name, fn.name.startsWith("__pkg_") ? fn.name : `${prefix}${fn.name}`);
  }

  const mangledAst = rewriteProgramAst(
    linkedAst,
    { typeMap, fnMap, stateMap, remap: pkg.remap },
    true
  );

  return { mangledAst, typeMap, fnMap };
}

/**
 * Resolves, links, and statically audits every dependency package in `rootManifest`
 * against its attenuated capability catalog.
 */
export async function auditProjectDependencies(
  projectDir: string,
  rootManifest: PackageManifest,
  opts: ResolveDependenciesOptions = {}
): Promise<ProjectAuditResult> {
  const { resolved, lock } = await resolveDependencies(projectDir, rootManifest, opts);
  const audited = new Map<string, AuditedPackage>();

  function auditPackage(pkgName: string): AuditedPackage {
    const existing = audited.get(pkgName);
    if (existing) return existing;

    const pkg = resolved.get(pkgName);
    if (!pkg) {
      throw new Error(`Internal linker error: unresolved package '${pkgName}'`);
    }

    // Audit transitive dependencies first (post-order topological sort)
    for (const subName of pkg.dependencies) {
      auditPackage(subName);
    }

    const allowedSubs = new Set(pkg.dependencies);
    const modules: AuditedPackageModule[] = [];
    const capSet = new Set<string>();
    const exportsBySymbol = new Map<string, ExportedSymbolInfo>();
    const exportsBySubmodule = new Map<string, Map<string, ExportedSymbolInfo>>();

    for (let i = 0; i < pkg.moduleFiles.length; i++) {
      const mf = pkg.moduleFiles[i];
      const rawAst = parse(mf.source);
      const linkedAst = resolveUseDeclsIntoAst(rawAst, audited, allowedSubs);

      // Statically verify dependency against its attenuated catalog!
      let checked: CheckedProgram;
      try {
        checked = checkProgram(linkedAst, pkg.attenuatedCatalog);
      } catch (err) {
        if (err instanceof SplCompileError) {
          const prefixed = err.diagnostics.map((d) => ({
            ...d,
            message: `[dependency ${pkg.name} (${mf.relPath})] ${d.message}`,
          }));
          throw new SplCompileError(prefixed);
        }
        throw err;
      }

      for (const cap of checked.capabilities) {
        capSet.add(cap);
      }

      const { mangledAst, typeMap, fnMap } = buildMangledModuleAst(pkg, i, linkedAst);
      const modName = rawAst.moduleName ?? stemName(mf.relPath);
      const checkedFnMap = new Map(checked.functions.map((f) => [f.name, f]));
      const modSymbols = new Map<string, ExportedSymbolInfo>();

      for (const td of rawAst.types) {
        const info: ExportedSymbolInfo = {
          kind: "type",
          name: td.name,
          mangledName: typeMap.get(td.name)!,
          isPub: Boolean(td.isPub),
          signature: `pub type ${td.name} = ${formatTypeAstForPrompt(td.typeAst)}`,
          pkgName: pkg.name,
          moduleName: modName,
          moduleIndex: i,
        };
        modSymbols.set(td.name, info);
        if (!exportsBySymbol.has(td.name) || info.isPub) {
          exportsBySymbol.set(td.name, info);
        }
      }

      for (const fn of rawAst.functions) {
        const cfn = checkedFnMap.get(fn.name);
        const sig = cfn
          ? `${cfn.isAsync ? "async " : ""}fn ${fn.name}(${cfn.params
              .map((p) => `${p.name}: ${canonicalTypeString(p.type)}`)
              .join(", ")}) -> ${canonicalTypeString(cfn.retType)}`
          : undefined;
        const info: ExportedSymbolInfo = {
          kind: "fn",
          name: fn.name,
          mangledName: fnMap.get(fn.name)!,
          isPub: Boolean(fn.isPub),
          isAsync: Boolean(fn.isAsync),
          signature: sig,
          pkgName: pkg.name,
          moduleName: modName,
          moduleIndex: i,
        };
        modSymbols.set(fn.name, info);
        if (!exportsBySymbol.has(fn.name) || info.isPub) {
          exportsBySymbol.set(fn.name, info);
        }
      }

      exportsBySubmodule.set(modName, modSymbols);
      const stem = stemName(mf.relPath);
      if (stem !== modName && !exportsBySubmodule.has(stem)) {
        exportsBySubmodule.set(stem, modSymbols);
      }

      modules.push({
        pkgName: pkg.name,
        moduleIndex: i,
        relPath: mf.relPath,
        moduleName: modName,
        linkedAst,
        checked,
        mangledAst,
        symbols: modSymbols,
      });
    }

    const capabilities = sortKeysCodePoint(Array.from(capSet));
    const entry: AuditedPackage = {
      pkg,
      modules,
      capabilities,
      pure: capabilities.length === 0,
      exportsBySymbol,
      exportsBySubmodule,
    };
    audited.set(pkgName, entry);
    return entry;
  }

  for (const depName of Object.keys(rootManifest.dependencies)) {
    auditPackage(depName);
  }

  // Update lockfile entries with statically verified capabilities
  for (const lp of lock.packages) {
    const a = audited.get(lp.name);
    if (a) {
      lp.capabilities = [...a.capabilities];
    }
  }
  const lockSha256 = computeLockSha256(lock);

  function buildTreeNode(pkgName: string): AuditTreeNode {
    const a = audited.get(pkgName)!;
    return {
      name: a.pkg.name,
      version: a.pkg.version,
      source: a.pkg.source,
      sha256: a.pkg.sha256,
      pure: a.pure,
      capabilities: [...a.capabilities],
      remaps: a.pkg.remap,
      dependencies: a.pkg.dependencies.map(buildTreeNode),
    };
  }

  const directDeps = sortKeysCodePoint(Object.keys(rootManifest.dependencies));
  const auditTree = directDeps.map(buildTreeNode);

  // Collect catalog-locked importable module symbols & signatures for `spl translate`
  const importedModules: Record<string, string[]> = {};
  const importedSignatures: string[] = [];
  for (const depName of directDeps) {
    const a = audited.get(depName);
    if (!a) continue;
    const pubNames = sortKeysCodePoint(
      Array.from(a.exportsBySymbol.values())
        .filter((s) => s.isPub)
        .map((s) => s.name)
    );
    if (pubNames.length > 0) {
      importedModules[depName] = pubNames;
      for (const name of pubNames) {
        const info = a.exportsBySymbol.get(name)!;
        if (info.kind === "fn" && info.signature) {
          importedSignatures.push(`use ${depName}::${name}; // ${info.signature}`);
        } else if (info.kind === "type") {
          importedSignatures.push(`use ${depName}::${name}; // ${info.signature ?? `pub type ${name}`}`);
        }
      }
    }
  }

  return {
    resolved,
    audited,
    auditTree,
    lock,
    lockSha256,
    importedModules,
    importedSignatures,
  };
}

/**
 * Links an SPL root source file against an already-audited project dependency set
 * and statically checks the combined program against `hostCatalog`.
 */
export function linkAndCheckSource(
  rootSource: string,
  hostCatalog: SignatureCatalog,
  audit: ProjectAuditResult,
  directDepNames: string[]
): LinkedProjectCheckResult {
  const normalized = normalizeSplSource(rootSource);
  const rawAst = parse(normalized);
  const linkedAst = resolveUseDeclsIntoAst(rawAst, audit.audited, new Set(directDepNames));
  const checked = checkProgram(linkedAst, hostCatalog);
  return {
    source: normalized,
    sha256: sha256Hex(normalized),
    catalogSha256: computeCatalogSha256(hostCatalog),
    capabilities: checked.capabilities,
    ast: linkedAst,
    rawAst,
    linkedAst,
    checked,
    audit,
  };
}

/**
 * Convenience helper: audits dependencies of `projectDir` + `rootManifest` and links/checks `rootSource`.
 */
export async function auditAndLinkProject(
  rootSource: string,
  projectDir: string,
  rootManifest: PackageManifest,
  opts: ResolveDependenciesOptions = {}
): Promise<LinkedProjectCheckResult> {
  const audit = await auditProjectDependencies(projectDir, rootManifest, opts);
  return linkAndCheckSource(
    rootSource,
    rootManifest.catalog,
    audit,
    Object.keys(rootManifest.dependencies)
  );
}

/**
 * Renders a human-readable capability audit tree for `spl audit`.
 */
export function formatAuditTree(
  rootLabel: string,
  nodes: AuditTreeNode[],
  lockSha256?: string
): string {
  const lines: string[] = [rootLabel];

  function formatRemaps(r: ProfileRemap): string {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(r.models)) {
      if (k !== v) parts.push(`model:${k}->${v}`);
    }
    for (const [k, v] of Object.entries(r.decisions)) {
      if (k !== v) parts.push(`decision:${k}->${v}`);
    }
    for (const [k, v] of Object.entries(r.fs)) {
      if (k !== v) parts.push(`fs:${k}->${v}`);
    }
    for (const [k, v] of Object.entries(r.shell)) {
      if (k !== v) parts.push(`shell:${k}->${v}`);
    }
    return parts.length > 0 ? ` (remapped: ${parts.join(", ")})` : "";
  }

  function walk(items: AuditTreeNode[], prefix: string): void {
    items.forEach((node, idx) => {
      const isLast = idx === items.length - 1;
      const branch = isLast ? "└── " : "├── ";
      const capStr = node.pure
        ? "[pure — 0 capabilities]"
        : `[${node.capabilities.join(", ")}]${formatRemaps(node.remaps)}`;
      lines.push(`${prefix}${branch}${node.name} v${node.version}  ${capStr}`);
      const childPrefix = prefix + (isLast ? "    " : "│   ");
      if (node.dependencies.length > 0) {
        walk(node.dependencies, childPrefix);
      }
    });
  }

  if (nodes.length === 0) {
    lines.push("└── (no dependencies)");
  } else {
    walk(nodes, "");
  }

  if (lockSha256) {
    lines.push(`lock_sha256: ${lockSha256}`);
  }
  return lines.join("\n");
}
