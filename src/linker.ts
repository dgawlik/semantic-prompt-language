import * as fs from "node:fs";
import * as path from "node:path";
import {
  SignatureCatalog,
  computeCatalogSha256,
  createEmptyCatalog,
  describeCatalogCapabilities,
  isCatalogEmpty,
  mergeSignatureCatalogs,
  parseCatalogText,
  validateCatalogWithinCeiling,
} from "./catalog.js";
import { sha256Hex, sortKeysCodePoint } from "./canonical.js";
import { CheckedProgram, checkProgram } from "./checker.js";
import {
  CheckResult,
  normalizeSplSource,
} from "./interpreter.js";
import {
  PackageManifest,
  ProfileRemap,
  ResolveDependenciesOptions,
  ResolvedPackage,
  SplLockfile,
  computeLockSha256,
  findSidecarCatalogForSpl,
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
      return t.typeArgs && t.typeArgs.length > 0
        ? `${t.name}[${t.typeArgs.map(formatTypeAstForPrompt).join(", ")}]`
        : t.name;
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
  capabilitiesSha256?: string;
  pure: boolean;
  capabilities: string[];
  remaps: ProfileRemap;
  dependencies: AuditTreeNode[];
}

export interface ProjectAuditResult {
  resolved: Map<string, ResolvedPackage>;
  audited: Map<string, AuditedPackage>;
  auditTree: AuditTreeNode[];
  directDeps: string[];
  lock: SplLockfile;
  lockSha256: string;
  importedModules: Record<string, string[]>;
  importedSignatures: string[];
}

export interface ModuleCapabilityReport {
  /** Display path relative to projectDir (or basename). */
  file: string;
  /** Logical module name (e.g. entry stem or sibling module name). */
  moduleName: string;
  /** Whether this is the entry point or a reachable sibling module. */
  role: "entry" | "sibling";
  /** Source of capabilities for this file (e.g. sidecar path, root manifest, or pure). */
  catalogSource: string;
  /** Capabilities declared in this file's catalog. */
  declaredCapabilities: string[];
  /** Statically used capabilities scanned from this file's own functions. */
  usedCapabilities: string[];
}

export interface LinkedProjectCheckResult extends CheckResult {
  rawAst: ProgramAst;
  linkedAst: ProgramAst;
  audit: ProjectAuditResult;
  /** Effective merged master catalog computed from entry + reachable sibling catalogs. */
  mergedCatalog: SignatureCatalog;
  /** SHA-256 of the computed merged master catalog. */
  mergedCatalogSha256: string;
  /** True when per-file sidecar catalogs or sibling `use self::` modules were used. */
  hasSplitOrMultisource: boolean;
  /** Per-file capability scan (entry + reachable siblings). */
  moduleCapabilities: ModuleCapabilityReport[];
}

export interface AuditAndLinkOptions extends ResolveDependenciesOptions {
  /** Absolute or relative path to the entry `.spl` file being checked/run/built. */
  entryFilePath?: string;
  /** Path to the root manifest (`spl.toml` / `catalog.toml`) so sidecar lookup ignores it. */
  manifestPath?: string;
}

function isMangledIdent(name: string): boolean {
  return name.startsWith("__pkg_") || name.startsWith("__self__");
}

function sanitizeIdentPart(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, "_");
}

function stemName(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.spl$/i, "");
}

function rewriteTypeAst(
  t: TypeAst,
  typeMap: Map<string, string>,
  boundTypeParams?: Set<string>
): TypeAst {
  switch (t.kind) {
    case "t_prim":
    case "t_str_lit":
      return t;
    case "t_named": {
      const mapped = boundTypeParams?.has(t.name) ? undefined : typeMap.get(t.name);
      const typeArgs = t.typeArgs
        ? t.typeArgs.map((a) => rewriteTypeAst(a, typeMap, boundTypeParams))
        : undefined;
      if (!mapped && !typeArgs) return t;
      return {
        ...t,
        ...(mapped ? { name: mapped } : {}),
        ...(typeArgs ? { typeArgs } : {}),
      };
    }
    case "t_list":
      return { ...t, elem: rewriteTypeAst(t.elem, typeMap, boundTypeParams) };
    case "t_map":
      return { ...t, value: rewriteTypeAst(t.value, typeMap, boundTypeParams) };
    case "t_nullable":
      return { ...t, inner: rewriteTypeAst(t.inner, typeMap, boundTypeParams) };
    case "t_union":
      return { ...t, members: t.members.map((m) => rewriteTypeAst(m, typeMap, boundTypeParams)) };
    case "t_record":
      return {
        ...t,
        fields: t.fields.map((f) => ({ ...f, type: rewriteTypeAst(f.type, typeMap, boundTypeParams) })),
      };
  }
}

interface RewriteEnv {
  typeMap: Map<string, string>;
  fnMap: Map<string, string>;
  stateMap: Map<string, string>;
  remap?: ProfileRemap;
  boundTypeParams?: Set<string>;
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
      return { ...expr, elemTypeAst: rewriteTypeAst(expr.elemTypeAst, env.typeMap, env.boundTypeParams) };
    case "typed_empty_map":
      return { ...expr, valueTypeAst: rewriteTypeAst(expr.valueTypeAst, env.typeMap, env.boundTypeParams) };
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
        return p.typeAst ? { ...p, typeAst: rewriteTypeAst(p.typeAst, env.typeMap, env.boundTypeParams) } : p;
      });
      return { ...expr, params, body: rewriteExpr(expr.body, env, nextBound) };
    }
    case "cast":
    case "type_check":
      return {
        ...expr,
        expr: rewriteExpr(expr.expr, env, bound),
        targetTypeAst: rewriteTypeAst(expr.targetTypeAst, env.typeMap, env.boundTypeParams),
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
      const typeArgs = expr.typeArgs
        ? expr.typeArgs.map((a) => rewriteTypeAst(a, env.typeMap, env.boundTypeParams))
        : undefined;
      return { ...expr, callee, args, ...(typeArgs ? { typeArgs } : {}) };
    }
    case "eff_ask": {
      const args = expr.args.map((a, i) => {
        const rw = rewriteExpr(a, env, bound);
        return i === 0 ? (rewriteProfileLiteral(rw, env.remap?.models) ?? rw) : rw;
      });
      return { ...expr, typeAst: rewriteTypeAst(expr.typeAst, env.typeMap, env.boundTypeParams), args };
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
      const typeAst = stmt.typeAst ? rewriteTypeAst(stmt.typeAst, env.typeMap, env.boundTypeParams) : undefined;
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
  const types: TypeDecl[] = ast.types.map((td) => {
    const boundTp = td.typeParams?.length ? new Set(td.typeParams) : undefined;
    return {
      ...td,
      name: renameDeclarations ? (env.typeMap.get(td.name) ?? td.name) : td.name,
      typeAst: rewriteTypeAst(td.typeAst, env.typeMap, boundTp),
    };
  });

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
    const boundTp = fn.typeParams?.length ? new Set(fn.typeParams) : undefined;
    const fnEnv: RewriteEnv = boundTp ? { ...env, boundTypeParams: boundTp } : env;
    const paramBound = new Set<string>(inputs.map((i) => i.name));
    const params = fn.params.map((p) => {
      paramBound.add(p.name);
      return { ...p, typeAst: rewriteTypeAst(p.typeAst, env.typeMap, boundTp) };
    });
    return {
      ...fn,
      name: renameDeclarations ? (env.fnMap.get(fn.name) ?? fn.name) : fn.name,
      params,
      retTypeAst: rewriteTypeAst(fn.retTypeAst, env.typeMap, boundTp),
      body: rewriteBlock(fn.body, fnEnv, paramBound),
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
  allowedDepNames: Set<string>,
  selfSubmodules?: Map<string, AuditedPackageModule>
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

  function bindImportedSymbol(
    sym: ExportedSymbolInfo,
    span: UseDecl["span"],
    directModule?: AuditedPackageModule
  ): void {
    if (!sym.isPub) {
      const ownerDesc =
        sym.pkgName === "self"
          ? `sibling module 'self::${sym.moduleName}'`
          : `package '${sym.pkgName}'`;
      diagnostics.push({
        code: "E_PRIVATE_SYMBOL",
        message: `Symbol '${sym.name}' in ${ownerDesc} is private; mark it 'pub' to export it`,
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

    if (directModule) {
      includedModules.set(`${directModule.pkgName}::${directModule.moduleIndex}`, directModule);
      return;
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

    // Intra-package sibling module import: `use self::<submod>::...`
    if (pkgName === "self") {
      if (u.modulePath.length < 2) {
        diagnostics.push({
          code: "E_UNKNOWN_MODULE",
          message: `'use self::...' requires a sibling module name (e.g., 'use self::helpers::{ foo };')`,
          span: u.span,
        });
        continue;
      }
      const subName = u.modulePath[1];
      const selfMod = selfSubmodules?.get(subName);
      if (!selfMod) {
        diagnostics.push({
          code: "E_UNKNOWN_MODULE",
          message: `Unknown sibling module '${subName}' in 'use self::${subName}' (create '${subName}.spl' or 'src/${subName}.spl')`,
          span: u.span,
        });
        continue;
      }

      if (u.items && u.items.length > 0) {
        if (u.modulePath.length !== 2) {
          diagnostics.push({
            code: "E_UNKNOWN_MODULE",
            message: `Unsupported module path '${u.modulePath.join("::")}'`,
            span: u.span,
          });
          continue;
        }
        for (const item of u.items) {
          const sym = selfMod.symbols.get(item);
          if (!sym) {
            diagnostics.push({
              code: "E_UNKNOWN_SYMBOL",
              message: `Symbol '${item}' not found in 'self::${subName}'`,
              span: u.span,
            });
            continue;
          }
          bindImportedSymbol(sym, u.span, selfMod);
        }
      } else if (u.modulePath.length === 2) {
        // `use self::submod;` -> import all pub symbols from sibling module
        for (const sym of selfMod.symbols.values()) {
          if (sym.isPub) bindImportedSymbol(sym, u.span, selfMod);
        }
      } else if (u.modulePath.length === 3) {
        // `use self::submod::sym;`
        const symName = u.modulePath[2];
        const sym = selfMod.symbols.get(symName);
        if (!sym) {
          diagnostics.push({
            code: "E_UNKNOWN_SYMBOL",
            message: `Symbol '${symName}' not found in 'self::${subName}'`,
            span: u.span,
          });
          continue;
        }
        bindImportedSymbol(sym, u.span, selfMod);
      } else {
        diagnostics.push({
          code: "E_UNKNOWN_MODULE",
          message: `Unsupported module path '${u.modulePath.join("::")}'`,
          span: u.span,
        });
      }
      continue;
    }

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
  ownerName: string,
  moduleIndex: number,
  linkedAst: ProgramAst,
  remap?: ProfileRemap,
  prefixOverride?: string
): { mangledAst: ProgramAst; typeMap: Map<string, string>; fnMap: Map<string, string> } {
  const prefix = prefixOverride ?? `__pkg_${sanitizeIdentPart(ownerName)}__${moduleIndex}__`;
  const typeMap = new Map<string, string>();
  const stateMap = new Map<string, string>();
  const fnMap = new Map<string, string>();

  for (const td of linkedAst.types) {
    // Already-mangled symbols from transitive dependencies/siblings keep their globally unique prefix
    typeMap.set(td.name, isMangledIdent(td.name) ? td.name : `${prefix}${td.name}`);
  }
  for (const st of linkedAst.states) {
    stateMap.set(st.name, isMangledIdent(st.name) ? st.name : `${prefix}${st.name}`);
  }
  for (const fn of linkedAst.functions) {
    fnMap.set(fn.name, isMangledIdent(fn.name) ? fn.name : `${prefix}${fn.name}`);
  }

  const mangledAst = rewriteProgramAst(
    linkedAst,
    { typeMap, fnMap, stateMap, remap },
    true
  );

  return { mangledAst, typeMap, fnMap };
}

interface SelfTopoItem {
  relPath: string;
  modName: string;
  stem: string;
  rawAst: ProgramAst;
}

/**
 * Topologically sorts sibling modules in a package by their `use self::<submod>` edges
 * (dependencies before dependents), rejecting circular imports with `E_IMPORT_CYCLE`.
 */
function toposortSelfModules<T extends SelfTopoItem>(items: T[]): T[] {
  const keyToIdx = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!keyToIdx.has(it.modName)) keyToIdx.set(it.modName, i);
    if (!keyToIdx.has(it.stem)) keyToIdx.set(it.stem, i);
  }

  const state = new Array<0 | 1 | 2>(items.length).fill(0);
  const stack: number[] = [];
  const order: T[] = [];

  function visit(idx: number): void {
    if (state[idx] === 2) return;
    state[idx] = 1;
    stack.push(idx);

    const ast = items[idx].rawAst;
    for (const u of ast.uses ?? []) {
      if (u.modulePath[0] === "self" && u.modulePath.length >= 2) {
        const targetIdx = keyToIdx.get(u.modulePath[1]);
        if (targetIdx === undefined) continue;
        if (state[targetIdx] === 1) {
          const cycleStart = stack.indexOf(targetIdx);
          const cycleChain = [
            ...stack.slice(cycleStart).map((k) => items[k].modName),
            items[targetIdx].modName,
          ];
          throw new SplCompileError([
            {
              code: "E_IMPORT_CYCLE",
              message: `Circular 'use self::...' import cycle detected: ${cycleChain.join(" -> ")}`,
              span: u.span,
            },
          ]);
        }
        if (state[targetIdx] === 0) {
          visit(targetIdx);
        }
      }
    }

    stack.pop();
    state[idx] = 2;
    order.push(items[idx]);
  }

  for (let i = 0; i < items.length; i++) {
    if (state[i] === 0) visit(i);
  }
  return order;
}

function asLibraryCheckAst(ast: ProgramAst, fallbackModName: string): ProgramAst {
  if (
    ast.moduleName === undefined &&
    ast.topStmts.length === 0 &&
    !ast.functions.some((f) => f.name === "main")
  ) {
    return { ...ast, moduleName: fallbackModName };
  }
  return ast;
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
  const { resolved, lock, directDeps } = await resolveDependencies(projectDir, rootManifest, opts);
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

    // Parse & topologically sort intra-package `use self::...` modules
    const parsedPkgFiles = pkg.moduleFiles.map((mf) => {
      const rawAst = parse(mf.source);
      const stem = stemName(mf.relPath);
      const modName = rawAst.moduleName ?? stem;
      return { mf, rawAst, stem, modName, relPath: mf.relPath };
    });
    const orderedPkgFiles = toposortSelfModules(parsedPkgFiles);
    const pkgSelfModules = new Map<string, AuditedPackageModule>();
    const pkgFnCatalogs = new Map<string, SignatureCatalog>();

    for (let i = 0; i < orderedPkgFiles.length; i++) {
      const { mf, rawAst, stem, modName } = orderedPkgFiles[i];
      const linkedAst = resolveUseDeclsIntoAst(rawAst, audited, allowedSubs, pkgSelfModules);

      // Optional per-file capability sidecar inside dependency package (must stay within attenuatedCatalog)
      let modCatalog = pkg.attenuatedCatalog;
      if (mf.sidecarCatalogPath) {
        const sidecarText = fs.readFileSync(mf.sidecarCatalogPath, "utf8");
        const sidecarCat = parseCatalogText(sidecarText, mf.sidecarCatalogPath);
        validateCatalogWithinCeiling(
          `dependency ${pkg.name} (${path.relative(pkg.dir, mf.sidecarCatalogPath).replace(/\\/g, "/")})`,
          sidecarCat,
          pkg.attenuatedCatalog
        );
        modCatalog = sidecarCat;
      }

      const checkAst = asLibraryCheckAst(linkedAst, modName);

      // Statically verify dependency module against its catalog (per-file sidecar or attenuated catalog)!
      let checked: CheckedProgram;
      try {
        checked = checkProgram(checkAst, modCatalog, { fnCatalogs: pkgFnCatalogs });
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

      const { mangledAst, typeMap, fnMap } = buildMangledModuleAst(pkg.name, i, linkedAst, pkg.remap);
      const checkedFnMap = new Map(checked.functions.map((f) => [f.name, f]));
      const modSymbols = new Map<string, ExportedSymbolInfo>();

      for (const fn of rawAst.functions) {
        const mangledFn = fnMap.get(fn.name);
        if (mangledFn) pkgFnCatalogs.set(mangledFn, modCatalog);
      }

      for (const td of rawAst.types) {
        const tpSuffix = td.typeParams?.length ? `[${td.typeParams.join(", ")}]` : "";
        const info: ExportedSymbolInfo = {
          kind: "type",
          name: td.name,
          mangledName: typeMap.get(td.name)!,
          isPub: Boolean(td.isPub),
          signature: `pub type ${td.name}${tpSuffix} = ${formatTypeAstForPrompt(td.typeAst)}`,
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
        const tpSuffix = fn.typeParams?.length ? `[${fn.typeParams.join(", ")}]` : "";
        const sig = cfn
          ? `${cfn.isAsync ? "async " : ""}fn ${fn.name}(${cfn.params
              .map((p) => `${p.name}: ${canonicalTypeString(p.type)}`)
              .join(", ")}) -> ${canonicalTypeString(cfn.retType)}`
          : `${fn.isAsync ? "async " : ""}fn ${fn.name}${tpSuffix}(${fn.params
              .map((p) => `${p.name}: ${formatTypeAstForPrompt(p.typeAst)}`)
              .join(", ")}) -> ${formatTypeAstForPrompt(fn.retTypeAst)}`;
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
      if (stem !== modName && !exportsBySubmodule.has(stem)) {
        exportsBySubmodule.set(stem, modSymbols);
      }

      const auditedMod: AuditedPackageModule = {
        pkgName: pkg.name,
        moduleIndex: i,
        relPath: mf.relPath,
        moduleName: modName,
        linkedAst,
        checked,
        mangledAst,
        symbols: modSymbols,
      };
      modules.push(auditedMod);
      pkgSelfModules.set(modName, auditedMod);
      if (stem !== modName && !pkgSelfModules.has(stem)) {
        pkgSelfModules.set(stem, auditedMod);
      }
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

  for (const depName of directDeps) {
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
      capabilitiesSha256: a.pkg.capabilitiesSha256,
      pure: a.pure,
      capabilities: [...a.capabilities],
      remaps: a.pkg.remap,
      dependencies: a.pkg.dependencies.map(buildTreeNode),
    };
  }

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
    directDeps,
    lock,
    lockSha256,
    importedModules,
    importedSignatures,
  };
}

interface CandidateSiblingFile {
  absPath: string;
  relPath: string;
  stem: string;
}

function indexCandidateSiblingFiles(
  projectDir: string,
  manifest?: PackageManifest,
  entryFilePath?: string
): CandidateSiblingFile[] {
  const absRoot = path.resolve(projectDir);
  const absEntry = entryFilePath ? path.resolve(entryFilePath) : undefined;
  const seen = new Set<string>();
  const out: CandidateSiblingFile[] = [];

  function addFile(fullPath: string): void {
    const resolved = path.resolve(fullPath);
    if (absEntry && resolved === absEntry) return;
    if (seen.has(resolved)) return;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return;
    if (!resolved.toLowerCase().endsWith(".spl")) return;
    seen.add(resolved);
    const rel = path.relative(absRoot, resolved).replace(/\\/g, "/");
    out.push({
      absPath: resolved,
      relPath: rel.startsWith("..") ? path.basename(resolved) : rel,
      stem: path.basename(resolved, path.extname(resolved)),
    });
  }

  function scanDir(dir: string): void {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    for (const f of sortKeysCodePoint(fs.readdirSync(dir))) {
      if (f.toLowerCase().endsWith(".spl")) {
        addFile(path.join(dir, f));
      }
    }
  }

  if (manifest) {
    for (const modRel of manifest.exports.modules) {
      addFile(path.resolve(absRoot, modRel));
    }
    for (const wf of manifest.workflows ?? []) {
      if (wf.output) addFile(path.resolve(absRoot, wf.output));
    }
  }

  scanDir(path.join(absRoot, "src"));
  scanDir(absRoot);

  if (absEntry) {
    const entryDir = path.dirname(absEntry);
    if (entryDir !== absRoot) {
      scanDir(path.join(entryDir, "src"));
      scanDir(entryDir);
    }
  }

  return out;
}

interface ResolvedFileCatalog {
  catalog: SignatureCatalog;
  catalogSource: string;
  hasSidecar: boolean;
}

function resolvePerFileCatalog(
  absSplPath: string | undefined,
  projectDir: string | undefined,
  manifest: PackageManifest | undefined,
  manifestPath: string | undefined,
  rootCatalog: SignatureCatalog,
  explicitSidecarPath?: string
): ResolvedFileCatalog {
  const rootLabel = manifestPath
    ? path.basename(manifestPath)
    : "catalog.toml";
  const rootIsEmpty = isCatalogEmpty(rootCatalog);

  if (absSplPath || explicitSidecarPath) {
    const resolvedSpl = absSplPath ? path.resolve(absSplPath) : undefined;
    const absRoot = projectDir
      ? path.resolve(projectDir)
      : resolvedSpl
        ? path.dirname(resolvedSpl)
        : path.dirname(path.resolve(explicitSidecarPath!));

    // Priority 0: explicit sidecar path passed directly (e.g. `spl translate src/my_fetcher.toml`)
    let explicitCatalogPath: string | undefined = explicitSidecarPath
      ? path.resolve(explicitSidecarPath)
      : undefined;

    // Priority 1: explicit `catalog = "..."` from matching [[workflows]] entry
    if (!explicitCatalogPath && resolvedSpl && manifest?.workflows) {
      for (const wf of manifest.workflows) {
        if (wf.output && wf.catalog && path.resolve(absRoot, wf.output) === resolvedSpl) {
          explicitCatalogPath = path.resolve(absRoot, wf.catalog);
          break;
        }
      }
    }

    // Priority 2: auto-discovered sidecar `<stem>.toml` next to `<stem>.spl`
    const sidecarPath =
      explicitCatalogPath ?? (resolvedSpl ? findSidecarCatalogForSpl(resolvedSpl, manifestPath) : undefined);
    if (sidecarPath) {
      if (!fs.existsSync(sidecarPath)) {
        throw new Error(`Per-file capability catalog '${sidecarPath}' not found`);
      }
      const relSidecar = path.relative(absRoot, sidecarPath).replace(/\\/g, "/");
      const label = relSidecar.startsWith("..") ? path.basename(sidecarPath) : relSidecar;
      const sidecarCat = parseCatalogText(fs.readFileSync(sidecarPath, "utf8"), sidecarPath);
      if (!rootIsEmpty) {
        validateCatalogWithinCeiling(label, sidecarCat, rootCatalog);
      }
      return {
        catalog: sidecarCat,
        catalogSource: label,
        hasSidecar: true,
      };
    }
  }

  // Priority 3: fallback when no sidecar exists
  if (rootIsEmpty) {
    return {
      catalog: createEmptyCatalog(),
      catalogSource: "(pure — no catalog)",
      hasSidecar: false,
    };
  }
  return {
    catalog: rootCatalog,
    catalogSource: rootLabel,
    hasSidecar: false,
  };
}

interface AuditedSiblingInfo {
  module: AuditedPackageModule;
  absPath: string;
  relPath: string;
  modName: string;
  stem: string;
  resolvedCatalog: ResolvedFileCatalog;
  ownUsedCapabilities: string[];
  ownMangledFnNames: string[];
}

function loadReachableSelfModules(
  entryAst: ProgramAst,
  projectDir: string,
  manifest: PackageManifest | undefined,
  manifestPath: string | undefined,
  rootCatalog: SignatureCatalog,
  audit: ProjectAuditResult,
  allowedDepNames: Set<string>,
  entryFilePath?: string,
  sourceOverrides?: Map<string, string>
): {
  selfSubmodules: Map<string, AuditedPackageModule>;
  siblings: AuditedSiblingInfo[];
  fnCatalogs: Map<string, SignatureCatalog>;
  usedExternalDep: boolean;
} {
  const selfSubmodules = new Map<string, AuditedPackageModule>();
  const siblings: AuditedSiblingInfo[] = [];
  const fnCatalogs = new Map<string, SignatureCatalog>();
  let usedExternalDep = false;

  const entrySelfTargets = (entryAst.uses ?? [])
    .filter((u) => u.modulePath[0] === "self" && u.modulePath.length >= 2)
    .map((u) => u.modulePath[1]);

  if (entrySelfTargets.length === 0) {
    return { selfSubmodules, siblings, fnCatalogs, usedExternalDep };
  }

  const candidates = indexCandidateSiblingFiles(projectDir, manifest, entryFilePath);
  const absEntry = entryFilePath ? path.resolve(entryFilePath) : undefined;
  const absProjectDir = path.resolve(projectDir);
  if (sourceOverrides) {
    const existingAbs = new Set(candidates.map((c) => path.resolve(c.absPath)));
    for (const ovPath of sourceOverrides.keys()) {
      const absOv = path.resolve(ovPath);
      if (absOv === absEntry || existingAbs.has(absOv) || !absOv.endsWith(".spl")) continue;
      existingAbs.add(absOv);
      candidates.push({
        absPath: absOv,
        relPath: path.relative(absProjectDir, absOv).replace(/\\/g, "/"),
        stem: path.basename(absOv, ".spl"),
      });
    }
  }
  const readSiblingSource = (absPath: string): string => {
    const ov = sourceOverrides?.get(path.resolve(absPath));
    return ov !== undefined ? ov : fs.readFileSync(absPath, "utf8");
  };
  const byStem = new Map<string, CandidateSiblingFile>();
  for (const c of candidates) {
    if (!byStem.has(c.stem)) byStem.set(c.stem, c);
  }
  const byDeclaredMod = new Map<string, CandidateSiblingFile>();
  let scannedDeclaredMods = false;

  function findCandidate(subName: string): CandidateSiblingFile | undefined {
    const direct = byStem.get(subName);
    if (direct) return direct;
    if (!scannedDeclaredMods) {
      scannedDeclaredMods = true;
      for (const c of candidates) {
        try {
          const text = readSiblingSource(c.absPath);
          const m = /^\s*module\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/m.exec(text);
          if (m && !byDeclaredMod.has(m[1])) {
            byDeclaredMod.set(m[1], c);
          }
        } catch {
          // ignore unreadable candidate
        }
      }
    }
    return byDeclaredMod.get(subName);
  }

  const entryNames = new Set<string>();
  if (entryFilePath) entryNames.add(path.basename(entryFilePath, path.extname(entryFilePath)));
  if (entryAst.moduleName) entryNames.add(entryAst.moduleName);

  // Demand-driven discovery of all transitively reachable sibling modules
  const discoveredByAbs = new Map<
    string,
    { candidate: CandidateSiblingFile; rawAst: ProgramAst; modName: string; stem: string; relPath: string }
  >();
  const queue: string[] = [...entrySelfTargets];
  const queuedNames = new Set<string>(queue);

  while (queue.length > 0) {
    const targetName = queue.shift()!;
    const cand = findCandidate(targetName);
    if (!cand) continue; // Let resolveUseDeclsIntoAst emit E_UNKNOWN_MODULE with exact span
    if (discoveredByAbs.has(cand.absPath)) continue;

    const rawSource = normalizeSplSource(readSiblingSource(cand.absPath));
    let rawAst: ProgramAst;
    try {
      rawAst = parse(rawSource);
    } catch (err) {
      if (err instanceof SplCompileError) {
        throw new SplCompileError(
          err.diagnostics.map((d) => ({ ...d, message: `[${cand.relPath}] ${d.message}` }))
        );
      }
      throw err;
    }

    const modName = rawAst.moduleName ?? cand.stem;
    discoveredByAbs.set(cand.absPath, {
      candidate: cand,
      rawAst,
      modName,
      stem: cand.stem,
      relPath: cand.relPath,
    });

    for (const u of rawAst.uses ?? []) {
      if (u.modulePath[0] === "self" && u.modulePath.length >= 2) {
        const nextTarget = u.modulePath[1];
        if (entryNames.has(nextTarget)) {
          const entryLabel = entryAst.moduleName ?? (entryFilePath ? path.basename(entryFilePath, ".spl") : "entry");
          throw new SplCompileError([
            {
              code: "E_IMPORT_CYCLE",
              message: `Circular 'use self::...' import cycle detected: ${entryLabel} -> ${modName} -> ${nextTarget}`,
              span: u.span,
            },
          ]);
        }
        if (!queuedNames.has(nextTarget)) {
          queuedNames.add(nextTarget);
          queue.push(nextTarget);
        }
      } else if (u.modulePath[0] && u.modulePath[0] !== "self") {
        usedExternalDep = true;
      }
    }
  }

  // Register external dep mangled functions in fnCatalogs against rootCatalog (post-remap host profiles)
  for (const dep of audit.audited.values()) {
    for (const mod of dep.modules) {
      for (const fn of mod.mangledAst.functions) {
        fnCatalogs.set(fn.name, rootCatalog);
      }
    }
  }

  // Topologically sort reachable siblings (dependencies before dependents)
  const ordered = toposortSelfModules(Array.from(discoveredByAbs.values()));

  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    const resolvedCatalog = resolvePerFileCatalog(
      item.candidate.absPath,
      projectDir,
      manifest,
      manifestPath,
      rootCatalog
    );

    let linkedAst: ProgramAst;
    try {
      linkedAst = resolveUseDeclsIntoAst(item.rawAst, audit.audited, allowedDepNames, selfSubmodules);
    } catch (err) {
      if (err instanceof SplCompileError) {
        throw new SplCompileError(
          err.diagnostics.map((d) => ({ ...d, message: `[${item.relPath}] ${d.message}` }))
        );
      }
      throw err;
    }

    const checkAst = asLibraryCheckAst(linkedAst, item.modName);

    let checked: CheckedProgram;
    try {
      checked = checkProgram(checkAst, resolvedCatalog.catalog, { fnCatalogs });
    } catch (err) {
      if (err instanceof SplCompileError) {
        throw new SplCompileError(
          err.diagnostics.map((d) => ({ ...d, message: `[${item.relPath}] ${d.message}` }))
        );
      }
      throw err;
    }

    // Collect capabilities used specifically by this sibling's own functions (including monomorphized instances)
    const ownFnNames = new Set(item.rawAst.functions.map((f) => f.name));
    const ownCapSet = new Set<string>();
    for (const cfn of checked.functions) {
      const monoIdx = cfn.name.indexOf("__mono__");
      const baseName = monoIdx === -1 ? cfn.name : cfn.name.slice(0, monoIdx);
      if (ownFnNames.has(cfn.name) || ownFnNames.has(baseName)) {
        for (const cap of cfn.capabilities ?? []) ownCapSet.add(cap);
      }
    }
    const ownUsedCapabilities = sortKeysCodePoint(ownCapSet);

    const prefix = `__self__${sanitizeIdentPart(item.stem)}__${i}__`;
    const { mangledAst, typeMap, fnMap } = buildMangledModuleAst(
      "self",
      i,
      linkedAst,
      undefined,
      prefix
    );

    const ownMangledFnNames: string[] = [];
    for (const fn of item.rawAst.functions) {
      const mangled = fnMap.get(fn.name);
      if (mangled) {
        ownMangledFnNames.push(mangled);
        fnCatalogs.set(mangled, resolvedCatalog.catalog);
      }
    }

    const checkedFnMap = new Map(checked.functions.map((f) => [f.name, f]));
    const modSymbols = new Map<string, ExportedSymbolInfo>();

    for (const td of item.rawAst.types) {
      const tpSuffix = td.typeParams?.length ? `[${td.typeParams.join(", ")}]` : "";
      modSymbols.set(td.name, {
        kind: "type",
        name: td.name,
        mangledName: typeMap.get(td.name)!,
        isPub: Boolean(td.isPub),
        signature: `pub type ${td.name}${tpSuffix} = ${formatTypeAstForPrompt(td.typeAst)}`,
        pkgName: "self",
        moduleName: item.modName,
        moduleIndex: i,
      });
    }

    for (const fn of item.rawAst.functions) {
      const cfn = checkedFnMap.get(fn.name);
      const tpSuffix = fn.typeParams?.length ? `[${fn.typeParams.join(", ")}]` : "";
      const sig = cfn
        ? `${cfn.isAsync ? "async " : ""}fn ${fn.name}(${cfn.params
            .map((p) => `${p.name}: ${canonicalTypeString(p.type)}`)
            .join(", ")}) -> ${canonicalTypeString(cfn.retType)}`
        : `${fn.isAsync ? "async " : ""}fn ${fn.name}${tpSuffix}(${fn.params
            .map((p) => `${p.name}: ${formatTypeAstForPrompt(p.typeAst)}`)
            .join(", ")}) -> ${formatTypeAstForPrompt(fn.retTypeAst)}`;
      modSymbols.set(fn.name, {
        kind: "fn",
        name: fn.name,
        mangledName: fnMap.get(fn.name)!,
        isPub: Boolean(fn.isPub),
        isAsync: Boolean(fn.isAsync),
        signature: sig,
        pkgName: "self",
        moduleName: item.modName,
        moduleIndex: i,
      });
    }

    const auditedMod: AuditedPackageModule = {
      pkgName: "self",
      moduleIndex: i,
      relPath: item.relPath,
      moduleName: item.modName,
      linkedAst,
      checked,
      mangledAst,
      symbols: modSymbols,
    };

    selfSubmodules.set(item.modName, auditedMod);
    if (item.stem !== item.modName && !selfSubmodules.has(item.stem)) {
      selfSubmodules.set(item.stem, auditedMod);
    }

    siblings.push({
      module: auditedMod,
      absPath: item.candidate.absPath,
      relPath: item.relPath,
      modName: item.modName,
      stem: item.stem,
      resolvedCatalog,
      ownUsedCapabilities,
      ownMangledFnNames,
    });
  }

  return { selfSubmodules, siblings, fnCatalogs, usedExternalDep };
}

export interface LinkAndCheckOptions {
  projectDir?: string;
  rootManifest?: PackageManifest;
  entryFilePath?: string;
  manifestPath?: string;
  /** Optional explicit per-file sidecar TOML path for the entry file (overrides stem matching). */
  entryCatalogPath?: string;
  /** Optional in-memory source overrides keyed by absolute path (used for transactional multi-file refactors). */
  sourceOverrides?: Map<string, string>;
}

/**
 * Links an SPL root source file against an already-audited project dependency set
 * (and any reachable intra-package `use self::<submod>::...` sibling modules),
 * enforces per-file capability catalogs, and computes the merged master catalog.
 */
export function linkAndCheckSource(
  rootSource: string,
  hostCatalog: SignatureCatalog,
  audit: ProjectAuditResult,
  directDepNames: string[],
  opts: LinkAndCheckOptions = {}
): LinkedProjectCheckResult {
  const normalized = normalizeSplSource(rootSource);
  const rawAst = parse(normalized);
  const allowedDeps = new Set(directDepNames);

  const projectDir =
    opts.projectDir ??
    (opts.entryFilePath ? path.dirname(path.resolve(opts.entryFilePath)) : undefined);

  const entryResolved = resolvePerFileCatalog(
    opts.entryFilePath,
    projectDir,
    opts.rootManifest,
    opts.manifestPath,
    hostCatalog,
    opts.entryCatalogPath
  );

  let selfSubmodules: Map<string, AuditedPackageModule> | undefined;
  let siblings: AuditedSiblingInfo[] = [];
  const fnCatalogs = new Map<string, SignatureCatalog>();
  let usedExternalDep = (rawAst.uses ?? []).some((u) => u.modulePath[0] && u.modulePath[0] !== "self");

  // External dep mangled functions use hostCatalog (already audited pre-remap against attenuatedCatalog)
  for (const dep of audit.audited.values()) {
    for (const mod of dep.modules) {
      for (const fn of mod.mangledAst.functions) {
        fnCatalogs.set(fn.name, hostCatalog);
      }
    }
  }

  if (projectDir) {
    const loaded = loadReachableSelfModules(
      rawAst,
      projectDir,
      opts.rootManifest,
      opts.manifestPath,
      hostCatalog,
      audit,
      allowedDeps,
      opts.entryFilePath,
      opts.sourceOverrides
    );
    selfSubmodules = loaded.selfSubmodules;
    siblings = loaded.siblings;
    if (loaded.usedExternalDep) usedExternalDep = true;
    for (const [k, v] of loaded.fnCatalogs) {
      fnCatalogs.set(k, v);
    }
  }

  const linkedAst = resolveUseDeclsIntoAst(rawAst, audit.audited, allowedDeps, selfSubmodules);
  const checked = checkProgram(
    linkedAst,
    entryResolved.catalog,
    fnCatalogs.size > 0 ? { fnCatalogs } : undefined
  );

  // Compute entry file's own statically used capabilities (including monomorphized instances)
  const entryOwnFnNames = new Set(rawAst.functions.map((f) => f.name));
  if (rawAst.topStmts.length > 0) entryOwnFnNames.add("main");
  const entryOwnCapSet = new Set<string>();
  for (const cfn of checked.functions) {
    const monoIdx = cfn.name.indexOf("__mono__");
    const baseName = monoIdx === -1 ? cfn.name : cfn.name.slice(0, monoIdx);
    if (entryOwnFnNames.has(cfn.name) || entryOwnFnNames.has(baseName)) {
      for (const cap of cfn.capabilities ?? []) entryOwnCapSet.add(cap);
    }
  }
  const entryOwnUsedCaps = sortKeysCodePoint(entryOwnCapSet);

  // Compute merged master SignatureCatalog across entry + reachable siblings
  const anySidecar = entryResolved.hasSidecar || siblings.some((s) => s.resolvedCatalog.hasSidecar);
  let mergedCatalog: SignatureCatalog;
  if (!anySidecar) {
    mergedCatalog = hostCatalog;
  } else {
    const toMerge: SignatureCatalog[] = [];
    if (entryResolved.hasSidecar || entryOwnUsedCaps.length > 0) {
      toMerge.push(entryResolved.catalog);
    }
    for (const sib of siblings) {
      if (sib.resolvedCatalog.hasSidecar || sib.ownUsedCapabilities.length > 0) {
        toMerge.push(sib.resolvedCatalog.catalog);
      }
    }
    if (usedExternalDep && !isCatalogEmpty(hostCatalog)) {
      // Include host catalog if an external dep uses remapped host profiles
      const anyImpureDep = Array.from(audit.audited.values()).some((a) => !a.pure);
      if (anyImpureDep) toMerge.push(hostCatalog);
    }
    mergedCatalog = mergeSignatureCatalogs(toMerge);
  }
  const mergedCatalogSha256 = computeCatalogSha256(mergedCatalog);

  const absRoot = projectDir ? path.resolve(projectDir) : undefined;
  const entryFileDisplay = opts.entryFilePath
    ? absRoot
      ? (() => {
          const rel = path.relative(absRoot, path.resolve(opts.entryFilePath)).replace(/\\/g, "/");
          return rel.startsWith("..") ? path.basename(opts.entryFilePath) : rel;
        })()
      : path.basename(opts.entryFilePath)
    : rawAst.moduleName
      ? `${rawAst.moduleName}.spl`
      : "<entry>";
  const entryModName =
    rawAst.moduleName ??
    (opts.entryFilePath ? path.basename(opts.entryFilePath, path.extname(opts.entryFilePath)) : "main");

  const entrySourceLabel =
    !entryResolved.hasSidecar && anySidecar && entryOwnUsedCaps.length === 0
      ? "(pure — no sidecar)"
      : entryResolved.catalogSource;
  const entryDeclared =
    !entryResolved.hasSidecar && anySidecar && entryOwnUsedCaps.length === 0
      ? []
      : describeCatalogCapabilities(entryResolved.catalog);

  const moduleCapabilities: ModuleCapabilityReport[] = [
    {
      file: entryFileDisplay,
      moduleName: entryModName,
      role: "entry",
      catalogSource: entrySourceLabel,
      declaredCapabilities: entryDeclared,
      usedCapabilities: entryOwnUsedCaps,
    },
    ...siblings.map((sib): ModuleCapabilityReport => {
      const pureNoSidecar =
        !sib.resolvedCatalog.hasSidecar && anySidecar && sib.ownUsedCapabilities.length === 0;
      return {
        file: sib.relPath,
        moduleName: sib.modName,
        role: "sibling",
        catalogSource: pureNoSidecar ? "(pure — no sidecar)" : sib.resolvedCatalog.catalogSource,
        declaredCapabilities: pureNoSidecar ? [] : describeCatalogCapabilities(sib.resolvedCatalog.catalog),
        usedCapabilities: sib.ownUsedCapabilities,
      };
    }),
  ];

  return {
    source: normalized,
    sha256: sha256Hex(normalized),
    catalogSha256: mergedCatalogSha256,
    capabilities: checked.capabilities,
    ast: linkedAst,
    rawAst,
    linkedAst,
    checked,
    audit,
    mergedCatalog,
    mergedCatalogSha256,
    hasSplitOrMultisource: anySidecar || siblings.length > 0,
    moduleCapabilities,
  };
}

/**
 * Convenience helper: audits dependencies of `projectDir` + `rootManifest`,
 * links any external dependencies and intra-package `use self::...` siblings,
 * enforces per-file capability catalogs, and computes the merged master catalog.
 */
export async function auditAndLinkProject(
  rootSource: string,
  projectDir: string,
  rootManifest: PackageManifest,
  opts: AuditAndLinkOptions = {}
): Promise<LinkedProjectCheckResult> {
  const audit = await auditProjectDependencies(projectDir, rootManifest, opts);
  return linkAndCheckSource(
    rootSource,
    rootManifest.catalog,
    audit,
    audit.directDeps,
    {
      projectDir,
      rootManifest,
      entryFilePath: opts.entryFilePath,
      manifestPath: opts.manifestPath,
    }
  );
}

/**
 * Collects exported `pub fn` and `pub type` symbols from sibling `.spl` files in `projectDir`
 * so `spl translate` can grammar-lock and prompt `use self::<submod>::{ ... };`.
 */
export function collectSiblingImportsForTranslate(
  projectDir: string,
  manifest?: PackageManifest,
  opts: { excludeFilePath?: string } = {}
): { importedModules: Record<string, string[]>; importedSignatures: string[] } {
  const importedModules: Record<string, string[]> = {};
  const importedSignatures: string[] = [];
  const candidates = indexCandidateSiblingFiles(projectDir, manifest, opts.excludeFilePath);

  for (const cand of candidates) {
    let rawAst: ProgramAst;
    try {
      const src = normalizeSplSource(fs.readFileSync(cand.absPath, "utf8"));
      rawAst = parse(src);
    } catch {
      // Skip incomplete/unparseable sibling files while translating
      continue;
    }

    const modName = rawAst.moduleName ?? cand.stem;
    const modKey = `self::${modName}`;
    const pubNames: string[] = [];

    for (const td of rawAst.types) {
      if (!td.isPub) continue;
      pubNames.push(td.name);
      importedSignatures.push(
        `use ${modKey}::${td.name}; // pub type ${td.name} = ${formatTypeAstForPrompt(td.typeAst)}`
      );
    }
    for (const fn of rawAst.functions) {
      if (!fn.isPub) continue;
      pubNames.push(fn.name);
      const paramsStr = fn.params
        .map((p) => `${p.name}: ${formatTypeAstForPrompt(p.typeAst)}`)
        .join(", ");
      const retStr = formatTypeAstForPrompt(fn.retTypeAst);
      importedSignatures.push(
        `use ${modKey}::${fn.name}; // ${fn.isAsync ? "async " : ""}fn ${fn.name}(${paramsStr}) -> ${retStr}`
      );
    }

    const sortedPubs = sortKeysCodePoint(new Set(pubNames));
    if (sortedPubs.length > 0) {
      importedModules[modKey] = sortedPubs;
    }
  }

  return { importedModules, importedSignatures };
}

/**
 * Renders the per-file capability scan and computed merged master capabilities report.
 */
export function formatMasterCapabilitiesSummary(result: LinkedProjectCheckResult): string {
  const lines: string[] = ["Computed merged master capabilities:"];
  lines.push("  Modules:");
  for (const mod of result.moduleCapabilities) {
    const usedStr =
      mod.usedCapabilities.length > 0
        ? `[${mod.usedCapabilities.join(", ")}]`
        : "[pure — 0 capabilities]";
    const tag = mod.role === "entry" ? "entry" : `self::${mod.moduleName}`;
    lines.push(`    - ${mod.file} (${tag}, catalog: ${mod.catalogSource})  used: ${usedStr}`);
  }
  const mergedUsed =
    result.capabilities.length > 0
      ? `[${result.capabilities.join(", ")}]`
      : "[pure — 0 capabilities]";
  const mergedDeclared = describeCatalogCapabilities(result.mergedCatalog);
  const declaredStr =
    mergedDeclared.length > 0 ? `[${mergedDeclared.join(", ")}]` : "[none]";
  lines.push(`  Master capabilities (used): ${mergedUsed}`);
  lines.push(`  Master catalog (declared): ${declaredStr}`);
  lines.push(`  master_catalog_sha256: ${result.mergedCatalogSha256}`);
  return lines.join("\n");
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
