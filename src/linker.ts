import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  BlockExpr,
  Expr,
  FnDecl,
  ImportDecl,
  Pattern,
  ProgramAst,
  SplCompileError,
  Stmt,
  TopDecl,
  TypeAst,
  TypeRefAst,
} from "./ast.js";
import { CheckedProgram, checkProgram } from "./checker.js";
import { CompileOptions, CompileOutput, compileProgram } from "./codegen.js";
import { WasmCompileOutput, compileWasmProgram } from "./wasm_codegen.js";
import { instantiateSplWasm } from "./wasm_runtime.js";
import { GeneratedJsBindings, extractJsPackageBindings } from "./js_binder.js";
import {
  ResolveOptions,
  ResolvedPackage,
  ResolvedPackageGraph,
  resolvePackageGraph,
} from "./package.js";
import { parse } from "./parser.js";
import * as runtime from "./runtime.js";

export interface LinkedModuleInfo {
  moduleId: string;
  pkgName: string;
  modulePath: string;
  filePath?: string;
  prefix: string;
  isRootModule: boolean;
  isJsBinding: boolean;
  pubSymbols: Set<string>;
  allSymbols: Set<string>;
  ast: ProgramAst;
  jsBindings?: GeneratedJsBindings;
}

export interface LinkedPackageResult {
  graph: ResolvedPackageGraph;
  modules: LinkedModuleInfo[];
  mergedAst: ProgramAst;
  checked: CheckedProgram;
  symbolOrigin: Map<string, { pkgName: string; modulePath: string; origName: string; isPub: boolean }>;
  testOrigin: Map<string, { pkgName: string; modulePath: string; origName: string; isRoot: boolean }>;
  jsBindingsByDep: Map<string, GeneratedJsBindings>;
}

function collectTopLevelSymbols(ast: ProgramAst): { pubSymbols: Set<string>; allSymbols: Set<string> } {
  const pubSymbols = new Set<string>();
  const allSymbols = new Set<string>();
  for (const d of ast.decls) {
    if (d.kind === "impl" || d.kind === "test") continue;
    allSymbols.add(d.name);
    if (d.isPub) pubSymbols.add(d.name);
  }
  return { pubSymbols, allSymbols };
}

function resolveSplModuleFile(pkgDir: string, segs: string[]): string | undefined {
  const relBase = path.join(pkgDir, "src", ...segs);
  if (fs.existsSync(`${relBase}.spl`)) return `${relBase}.spl`;
  if (fs.existsSync(path.join(relBase, "mod.spl"))) return path.join(relBase, "mod.spl");
  return undefined;
}

/**
 * Links an entire multi-file SPL package graph (with JS/TS auto-bindings),
 * enforces acyclic module DAG & `pub` visibility, and runs the full static checker (RUNTIME.md §4–§5).
 */
export async function linkAndCheckPackage(
  rootDir: string,
  options: ResolveOptions & { skipTestChecks?: boolean } = {}
): Promise<LinkedPackageResult> {
  const graph = await resolvePackageGraph(rootDir, options);
  const jsBindingsByDep = new Map<string, GeneratedJsBindings>();

  // Pre-extract JS/TS dependency bindings
  for (const pkg of graph.packages.values()) {
    if (pkg.lang === "ts" || pkg.lang === "js") {
      jsBindingsByDep.set(pkg.name, extractJsPackageBindings(pkg.name, pkg.rootDir));
    }
  }

  const modulesById = new Map<string, LinkedModuleInfo>();
  const orderedModules: LinkedModuleInfo[] = [];
  const activeStack: string[] = [];
  let modCounter = 0;

  const loadModule = (pkg: ResolvedPackage, modSegments: string[], isRootEntry: boolean): LinkedModuleInfo => {
    const modKey = modSegments.length > 0 ? `${pkg.name}::${modSegments.join("::")}` : pkg.name;

    // Acyclic module DAG check (§3.1)
    if (activeStack.includes(modKey)) {
      const cycle = [...activeStack.slice(activeStack.indexOf(modKey)), modKey].join(" -> ");
      throw new SplCompileError([
        { code: "E_IMPORT_CYCLE", message: `Circular module import detected: ${cycle} (§3.1)` },
      ]);
    }
    const cached = modulesById.get(modKey);
    if (cached) return cached;

    activeStack.push(modKey);

    let ast: ProgramAst;
    let filePath: string | undefined;
    let isJsBinding = false;
    let jsBindings: GeneratedJsBindings | undefined;

    if (pkg.lang === "ts" || pkg.lang === "js") {
      isJsBinding = true;
      jsBindings = jsBindingsByDep.get(pkg.name)!;
      filePath = jsBindings.sourceFile;
      ast = parse(jsBindings.splSource);
    } else {
      if (modSegments.length === 0) {
        filePath = pkg.entryFile ?? path.join(pkg.rootDir, pkg.kind === "app" ? "src/main.spl" : "src/lib.spl");
      } else {
        filePath = resolveSplModuleFile(pkg.rootDir, modSegments);
      }
      if (!filePath || !fs.existsSync(filePath)) {
        throw new SplCompileError([
          { code: "E_MODULE_NOT_FOUND", message: `Module '${modKey}' not found in package '${pkg.name}'` },
        ]);
      }
      ast = parse(fs.readFileSync(filePath, "utf8"));
    }

    const prefix = isRootEntry ? "" : `__m${++modCounter}_`;
    const { pubSymbols, allSymbols } = collectTopLevelSymbols(ast);

    const info: LinkedModuleInfo = {
      moduleId: modKey,
      pkgName: pkg.name,
      modulePath: modKey,
      filePath,
      prefix,
      isRootModule: isRootEntry,
      isJsBinding,
      pubSymbols,
      allSymbols,
      ast,
      jsBindings,
    };

    // Recursively load imported modules BEFORE pushing `info` (post-order topological sort!)
    for (const imp of ast.imports) {
      if (imp.path[0] === "std") continue; // std::* is built-in
      const target = resolveImportTarget(pkg, imp, graph);
      loadModule(target.pkg, target.subSegments, false);
    }

    activeStack.pop();
    modulesById.set(modKey, info);
    orderedModules.push(info);
    return info;
  };

  loadModule(graph.root, [], true);

  // Rewrite each module with deterministic prefixing & validate `pub` visibility (§4.1)
  const mergedDecls: TopDecl[] = [];
  const symbolOrigin = new Map<string, { pkgName: string; modulePath: string; origName: string; isPub: boolean }>();
  const testOrigin = new Map<string, { pkgName: string; modulePath: string; origName: string; isRoot: boolean }>();

  for (const mod of orderedModules) {
    const pkg = graph.packages.get(mod.pkgName)!;
    const directSymbolMap = new Map<string, string>();
    const namespaceMap = new Map<string, LinkedModuleInfo>();

    // Own top-level symbols map to prefixed names
    for (const sym of mod.allSymbols) {
      directSymbolMap.set(sym, `${mod.prefix}${sym}`);
    }

    // Resolve imports and check `pub` visibility
    for (const imp of mod.ast.imports) {
      if (imp.path[0] === "std") continue;
      const target = resolveImportTarget(pkg, imp, graph);
      const targetKey = target.subSegments.length > 0 ? `${target.pkg.name}::${target.subSegments.join("::")}` : target.pkg.name;
      const targetMod = modulesById.get(targetKey);
      if (!targetMod) {
        throw new SplCompileError([
          { code: "E_MODULE_NOT_FOUND", message: `Cannot resolve import '${imp.path.join("::")}'`, span: imp.span },
        ]);
      }

      if (imp.items && imp.items.length > 0) {
        for (const item of imp.items) {
          if (!targetMod.allSymbols.has(item)) {
            throw new SplCompileError([
              { code: "E_UNKNOWN_SYMBOL", message: `Module '${targetKey}' has no symbol '${item}'`, span: imp.span },
            ]);
          }
          if (!targetMod.pubSymbols.has(item)) {
            throw new SplCompileError([
              {
                code: "E_PRIVATE_SYMBOL",
                message: `Symbol '${item}' in module '${targetKey}' is private; mark it 'pub' to import it (§4.1)`,
                span: imp.span,
              },
            ]);
          }
          directSymbolMap.set(item, `${targetMod.prefix}${item}`);
        }
      } else {
        const nsName = imp.alias ?? imp.path[imp.path.length - 1];
        namespaceMap.set(nsName, targetMod);
      }
    }

    const rewritten = rewriteProgramDecls(mod, directSymbolMap, namespaceMap, symbolOrigin, testOrigin);
    mergedDecls.push(...rewritten);
  }

  const rootMod = orderedModules[orderedModules.length - 1];
  const mergedAst: ProgramAst = {
    moduleName: graph.root.name.replace(/[^A-Za-z0-9_]/g, "_"),
    imports: [],
    decls: mergedDecls,
    span: rootMod.ast.span,
  };

  const checked = checkProgram(mergedAst, { skipTestChecks: options.skipTestChecks });

  return {
    graph,
    modules: orderedModules,
    mergedAst,
    checked,
    symbolOrigin,
    testOrigin,
    jsBindingsByDep,
  };
}

function resolveImportTarget(
  currentPkg: ResolvedPackage,
  imp: ImportDecl,
  graph: ResolvedPackageGraph
): { pkg: ResolvedPackage; subSegments: string[] } {
  const head = imp.path[0];
  if (head === "self") {
    return { pkg: currentPkg, subSegments: imp.path.slice(1) };
  }
  const depPkgName = currentPkg.dependencies[head];
  if (!depPkgName || !graph.packages.has(depPkgName)) {
    throw new SplCompileError([
      {
        code: "E_UNKNOWN_DEP",
        message: `Unknown dependency '${head}' imported in package '${currentPkg.name}' (add it to [dependencies] in spl.toml)`,
        span: imp.span,
      },
    ]);
  }
  return { pkg: graph.packages.get(depPkgName)!, subSegments: imp.path.slice(1) };
}

function rewriteProgramDecls(
  mod: LinkedModuleInfo,
  symMap: Map<string, string>,
  nsMap: Map<string, LinkedModuleInfo>,
  symbolOrigin: Map<string, { pkgName: string; modulePath: string; origName: string; isPub: boolean }>,
  testOrigin: Map<string, { pkgName: string; modulePath: string; origName: string; isRoot: boolean }>
): TopDecl[] {
  const mapTypeName = (name: string): string => symMap.get(name) ?? name;

  const resolveNsSymbol = (ns: string, member: string, span: ImportDecl["span"]): string => {
    const targetMod = nsMap.get(ns)!;
    if (!targetMod.allSymbols.has(member)) {
      throw new SplCompileError([
        { code: "E_UNKNOWN_SYMBOL", message: `Module '${targetMod.moduleId}' has no symbol '${member}'`, span },
      ]);
    }
    if (!targetMod.pubSymbols.has(member)) {
      throw new SplCompileError([
        {
          code: "E_PRIVATE_SYMBOL",
          message: `Symbol '${member}' in module '${targetMod.moduleId}' is private; mark it 'pub' to access it (§4.1)`,
          span,
        },
      ]);
    }
    return `${targetMod.prefix}${member}`;
  };

  const rwTypeRef = (tr: TypeRefAst): TypeRefAst => ({
    ...tr,
    name: mapTypeName(tr.name),
    typeArgs: tr.typeArgs.map(rwType),
  });

  const rwType = (t: TypeAst): TypeAst => {
    switch (t.kind) {
      case "t_prim":
        return t;
      case "t_named":
        return { ...t, name: mapTypeName(t.name), typeArgs: t.typeArgs.map(rwType) };
      case "t_array":
        return { ...t, elem: rwType(t.elem) };
      case "t_readonly_array":
        return { ...t, elem: rwType(t.elem) };
      case "t_tuple":
        return { ...t, elems: t.elems.map(rwType) };
      case "t_record":
        return { ...t, fields: t.fields.map((f) => ({ ...f, type: rwType(f.type) })) };
      case "t_union":
        return { ...t, members: t.members.map(rwType) };
      case "t_intersection":
        return { ...t, members: t.members.map(rwType) };
      case "t_fn":
        return {
          ...t,
          params: t.params.map(rwType),
          effects: t.effects?.map(mapTypeName),
          ret: rwType(t.ret),
        };
    }
  };

  const rwPattern = (p: Pattern, locals: Set<string>): Pattern => {
    switch (p.kind) {
      case "pat_wild":
      case "pat_lit":
        return p;
      case "pat_ident":
        locals.add(p.name);
        return p.type ? { ...p, type: rwType(p.type) } : p;
      case "pat_tuple":
        return { ...p, elems: p.elems.map((e) => rwPattern(e, locals)) };
      case "pat_record":
        return { ...p, fields: p.fields.map((f) => ({ ...f, pattern: rwPattern(f.pattern, locals) })) };
      case "pat_variant":
        return {
          ...p,
          enumName: p.enumName ? mapTypeName(p.enumName) : undefined,
          args: p.args?.map((a) => rwPattern(a, locals)),
          fields: p.fields?.map((f) => ({ ...f, pattern: rwPattern(f.pattern, locals) })),
        };
      case "pat_or":
        return { ...p, patterns: p.patterns.map((x) => rwPattern(x, locals)) };
    }
  };

  const rwBlock = (b: BlockExpr, locals: Set<string>): BlockExpr => {
    const inner = new Set(locals);
    const stmts: Stmt[] = b.stmts.map((st) => {
      if (st.kind === "let_stmt") {
        const init = rwExpr(st.init, inner);
        inner.add(st.name);
        return { ...st, type: st.type ? rwType(st.type) : undefined, init };
      }
      if (st.kind === "assign_stmt") {
        const value = rwExpr(st.value, inner);
        const target =
          st.target.kind === "lv_ident"
            ? st.target
            : st.target.kind === "lv_field"
              ? { ...st.target, object: rwExpr(st.target.object, inner) }
              : { ...st.target, object: rwExpr(st.target.object, inner), index: rwExpr(st.target.index, inner) };
        return { ...st, target, value };
      }
      return { ...st, expr: rwExpr(st.expr, inner) };
    });
    return { ...b, stmts, tail: b.tail ? rwExpr(b.tail, inner) : undefined };
  };

  const rwExpr = (e: Expr, locals: Set<string>): Expr => {
    switch (e.kind) {
      case "num_lit":
      case "bigint_lit":
      case "str_lit":
      case "bool_lit":
      case "null_lit":
      case "break_expr":
      case "continue_expr":
        return e;
      case "template_str":
        return {
          ...e,
          parts: e.parts.map((p) => (p.kind === "expr" ? { kind: "expr", expr: rwExpr(p.expr, locals) } : p)),
        };
      case "ident":
        if (!locals.has(e.name) && symMap.has(e.name)) {
          return { ...e, name: symMap.get(e.name)! };
        }
        return e;
      case "path_expr": {
        if (e.segments.length === 2 && nsMap.has(e.segments[0])) {
          const target = resolveNsSymbol(e.segments[0], e.segments[1], e.span);
          return { kind: "ident", name: target, span: e.span };
        }
        if (e.segments.length === 3 && nsMap.has(e.segments[0])) {
          const targetEnum = resolveNsSymbol(e.segments[0], e.segments[1], e.span);
          return { ...e, segments: [targetEnum, e.segments[2]] };
        }
        if (e.segments.length >= 2 && symMap.has(e.segments[0])) {
          return { ...e, segments: [symMap.get(e.segments[0])!, ...e.segments.slice(1)] };
        }
        return e;
      }
      case "array_lit":
        return { ...e, elems: e.elems.map((x) => rwExpr(x, locals)) };
      case "tuple_lit":
        return { ...e, elems: e.elems.map((x) => rwExpr(x, locals)) };
      case "record_lit":
        return { ...e, fields: e.fields.map((f) => ({ ...f, value: rwExpr(f.value, locals) })) };
      case "struct_lit":
        return {
          ...e,
          name: mapTypeName(e.name),
          typeArgs: e.typeArgs?.map(rwType),
          base: e.base ? rwExpr(e.base, locals) : undefined,
          fields: e.fields.map((f) => ({ ...f, value: rwExpr(f.value, locals) })),
        };
      case "unary":
        return { ...e, operand: rwExpr(e.operand, locals) };
      case "binary":
        return { ...e, left: rwExpr(e.left, locals), right: rwExpr(e.right, locals) };
      case "pipe":
        return { ...e, left: rwExpr(e.left, locals), right: rwExpr(e.right, locals) };
      case "is_expr":
        return { ...e, expr: rwExpr(e.expr, locals), type: rwType(e.type) };
      case "try_prop":
        return { ...e, expr: rwExpr(e.expr, locals) };
      case "field":
        return { ...e, object: rwExpr(e.object, locals) };
      case "index":
        return { ...e, object: rwExpr(e.object, locals), index: rwExpr(e.index, locals) };
      case "method_call": {
        // Handle `ns.fn(args)` namespace call shorthand for imported modules!
        if (e.object.kind === "ident" && !locals.has(e.object.name) && nsMap.has(e.object.name)) {
          const targetSym = resolveNsSymbol(e.object.name, e.method, e.span);
          return {
            kind: "call",
            callee: { kind: "ident", name: targetSym, span: e.object.span },
            typeArgs: e.typeArgs?.map(rwType),
            args: e.args.map((a) => rwExpr(a, locals)),
            span: e.span,
          };
        }
        // Rewrite UFCS method name if it resolves to an imported free function (not a builtin method)
        const nextMethod = symMap.has(e.method) ? symMap.get(e.method)! : e.method;
        return {
          ...e,
          object: rwExpr(e.object, locals),
          method: nextMethod,
          typeArgs: e.typeArgs?.map(rwType),
          args: e.args.map((a) => rwExpr(a, locals)),
        };
      }
      case "call":
        return {
          ...e,
          callee: rwExpr(e.callee, locals),
          typeArgs: e.typeArgs?.map(rwType),
          args: e.args.map((a) => rwExpr(a, locals)),
        };
      case "block":
        return rwBlock(e, locals);
      case "if_expr":
        return {
          ...e,
          cond: rwExpr(e.cond, locals),
          thenBranch: rwBlock(e.thenBranch, locals),
          elseBranch: e.elseBranch
            ? e.elseBranch.kind === "block"
              ? rwBlock(e.elseBranch, locals)
              : (rwExpr(e.elseBranch, locals) as Extract<Expr, { kind: "if_expr" }>)
            : undefined,
        };
      case "match_expr":
        return {
          ...e,
          scrutinee: rwExpr(e.scrutinee, locals),
          arms: e.arms.map((arm) => {
            const armLocals = new Set(locals);
            const pattern = rwPattern(arm.pattern, armLocals);
            return {
              ...arm,
              pattern,
              guard: arm.guard ? rwExpr(arm.guard, armLocals) : undefined,
              body: rwExpr(arm.body, armLocals),
            };
          }),
        };
      case "loop_expr":
        return { ...e, body: rwBlock(e.body, locals) };
      case "while_expr":
        return { ...e, cond: rwExpr(e.cond, locals), body: rwBlock(e.body, locals) };
      case "for_expr": {
        const loopLocals = new Set(locals);
        loopLocals.add(e.binding);
        return { ...e, iter: rwExpr(e.iter, locals), body: rwBlock(e.body, loopLocals) };
      }
      case "quantifier": {
        const qLocals = new Set(locals);
        qLocals.add(e.binding);
        return { ...e, domain: rwExpr(e.domain, locals), body: rwExpr(e.body, qLocals) };
      }
      case "return_expr":
        return { ...e, value: e.value ? rwExpr(e.value, locals) : undefined };
      case "lambda": {
        const lamLocals = new Set(locals);
        const params = e.params.map((p) => {
          lamLocals.add(p.name);
          return { ...p, type: p.type ? rwType(p.type) : undefined };
        });
        return { ...e, params, retType: e.retType ? rwType(e.retType) : undefined, body: rwExpr(e.body, lamLocals) };
      }
      case "with_effects":
        return {
          ...e,
          handlers: e.handlers.map((h) => ({
            ...h,
            effectName: mapTypeName(h.effectName),
            handlerExpr: rwExpr(h.handlerExpr, locals),
          })),
          body: rwBlock(e.body, locals),
        };
    }
  };

  const rwFn = (fn: FnDecl, rename: boolean): FnDecl => {
    const locals = new Set<string>(fn.params.map((p) => p.name));
    if (fn.hasSelf) locals.add("self");
    const newName = rename ? `${mod.prefix}${fn.name}` : fn.name;
    if (rename) {
      symbolOrigin.set(newName, {
        pkgName: mod.pkgName,
        modulePath: mod.modulePath,
        origName: fn.name,
        isPub: fn.isPub,
      });
    }
    return {
      ...fn,
      name: newName,
      isPub: mod.isRootModule ? fn.isPub : false,
      params: fn.params.map((p) => ({ ...p, type: p.type ? rwType(p.type) : undefined })),
      effectCap: fn.effectCap?.map(mapTypeName),
      retType: fn.retType ? rwType(fn.retType) : undefined,
      body: rwBlock(fn.body, locals),
    };
  };

  const out: TopDecl[] = [];
  for (const d of mod.ast.decls) {
    switch (d.kind) {
      case "struct": {
        const newName = `${mod.prefix}${d.name}`;
        symbolOrigin.set(newName, { pkgName: mod.pkgName, modulePath: mod.modulePath, origName: d.name, isPub: d.isPub });
        out.push({
          ...d,
          name: newName,
          isPub: mod.isRootModule ? d.isPub : false,
          fields: d.fields.map((f) => ({ ...f, type: rwType(f.type) })),
        });
        break;
      }
      case "enum": {
        const newName = `${mod.prefix}${d.name}`;
        symbolOrigin.set(newName, { pkgName: mod.pkgName, modulePath: mod.modulePath, origName: d.name, isPub: d.isPub });
        out.push({
          ...d,
          name: newName,
          isPub: mod.isRootModule ? d.isPub : false,
          variants: d.variants.map((v) => ({
            ...v,
            payload:
              v.payload.kind === "unit"
                ? v.payload
                : v.payload.kind === "tuple"
                  ? { kind: "tuple", types: v.payload.types.map(rwType) }
                  : { kind: "struct", fields: v.payload.fields.map((f) => ({ ...f, type: rwType(f.type) })) },
          })),
        });
        break;
      }
      case "trait": {
        const newName = `${mod.prefix}${d.name}`;
        symbolOrigin.set(newName, { pkgName: mod.pkgName, modulePath: mod.modulePath, origName: d.name, isPub: d.isPub });
        out.push({
          ...d,
          name: newName,
          isPub: mod.isRootModule ? d.isPub : false,
          superTraits: d.superTraits.map(rwTypeRef),
          methods: d.methods.map((m) => ({
            ...m,
            params: m.params.map((p) => ({ ...p, type: p.type ? rwType(p.type) : undefined })),
            retType: rwType(m.retType),
          })),
        });
        break;
      }
      case "impl": {
        out.push({
          ...d,
          traitRef: d.traitRef ? rwTypeRef(d.traitRef) : undefined,
          targetType: rwType(d.targetType),
          assocBindings: d.assocBindings.map((a) => ({ ...a, type: rwType(a.type) })),
          methods: d.methods.map((m) => rwFn(m, false)),
        });
        break;
      }
      case "effect": {
        const newName = `${mod.prefix}${d.name}`;
        symbolOrigin.set(newName, { pkgName: mod.pkgName, modulePath: mod.modulePath, origName: d.name, isPub: d.isPub });
        out.push({
          ...d,
          name: newName,
          isPub: mod.isRootModule ? d.isPub : false,
          methods: d.methods.map((m) => ({
            ...m,
            params: m.params.map((p) => ({ ...p, type: p.type ? rwType(p.type) : undefined })),
            retType: rwType(m.retType),
          })),
        });
        break;
      }
      case "type_alias": {
        const newName = `${mod.prefix}${d.name}`;
        symbolOrigin.set(newName, { pkgName: mod.pkgName, modulePath: mod.modulePath, origName: d.name, isPub: d.isPub });
        out.push({
          ...d,
          name: newName,
          isPub: mod.isRootModule ? d.isPub : false,
          target: rwType(d.target),
        });
        break;
      }
      case "extern_fn": {
        const newName = `${mod.prefix}${d.name}`;
        symbolOrigin.set(newName, { pkgName: mod.pkgName, modulePath: mod.modulePath, origName: d.name, isPub: d.isPub });
        out.push({
          ...d,
          name: newName,
          isPub: mod.isRootModule ? d.isPub : false,
          params: d.params.map((p) => ({ ...p, type: p.type ? rwType(p.type) : undefined })),
          retType: rwType(d.retType),
        });
        break;
      }
      case "fn": {
        out.push(rwFn(d, true));
        break;
      }
      case "test": {
        const qualifiedTestName = mod.isRootModule ? d.name : `[${mod.modulePath}] ${d.name}`;
        testOrigin.set(qualifiedTestName, {
          pkgName: mod.pkgName,
          modulePath: mod.modulePath,
          origName: d.name,
          isRoot: mod.pkgName === mod.modulePath.split("::")[0] && mod.prefix === "" || mod.pkgName === (orderedPkgName(mod)),
        });
        out.push({
          ...d,
          name: qualifiedTestName,
          body: rwBlock(d.body, new Set()),
        });
        break;
      }
    }
  }
  return out;
}

function orderedPkgName(mod: LinkedModuleInfo): string {
  return mod.isRootModule ? mod.pkgName : "__dep__";
}

export interface LoadedLinkedPackage {
  linked: LinkedPackageResult;
  compiled: CompileOutput;
  exports: Record<string, (...args: unknown[]) => unknown>;
  internal: Record<string, (...args: unknown[]) => unknown>;
  tests: Array<{ name: string; isRootPkg: boolean; run: (fx?: runtime.SplEffectContext) => Promise<unknown> }>;
  defaultFx: runtime.SplEffectContext;
}

/**
 * Compiles a linked package graph and dynamically binds any JS/TS dependency modules
 * into the runtime FFI effect context.
 */
export async function compileAndLoadPackage(
  rootDir: string,
  options: ResolveOptions & CompileOptions = {}
): Promise<LoadedLinkedPackage> {
  const linked = await linkAndCheckPackage(rootDir, options);
  const compiled = compileProgram(linked.checked, options);

  // Dynamically import JS/TS dependency runtime modules and attach to defaultFx.ffi / ffi_async
  const defaultFx = runtime.createDefaultFx();
  const ffiHandlers: Record<string, (...args: unknown[]) => unknown> = { ...(defaultFx.ffi ?? {}) };
  const ffiAsyncHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = { ...(defaultFx.ffi_async ?? {}) };

  for (const bindings of linked.jsBindingsByDep.values()) {
    if (bindings.runtimeModulePath && fs.existsSync(bindings.runtimeModulePath)) {
      const modUrl = pathToFileURL(path.resolve(bindings.runtimeModulePath)).href;
      const imported = (await import(modUrl)) as Record<string, unknown>;
      for (const fb of bindings.fnBindings) {
        const fn = imported[fb.exportName];
        if (typeof fn === "function") {
          if (fb.isAsync) {
            ffiAsyncHandlers[fb.jsKey] = fn as (...args: unknown[]) => Promise<unknown>;
          } else {
            ffiHandlers[fb.jsKey] = fn as (...args: unknown[]) => unknown;
          }
        }
      }
    }
  }
  defaultFx.ffi = ffiHandlers;
  defaultFx.ffi_async = ffiAsyncHandlers;

  const factory = new Function("__rt", "__defaultFx", compiled.bodyJs) as (
    rt: typeof runtime,
    fx: runtime.SplEffectContext
  ) => {
    exports: Record<string, (...args: unknown[]) => unknown>;
    internal: Record<string, (...args: unknown[]) => unknown>;
    descriptors: Record<string, runtime.TypeDescriptor>;
    tests: Array<{ name: string; run: (fx?: runtime.SplEffectContext) => Promise<unknown> }>;
  };
  const loaded = factory(runtime, defaultFx);

  const rootPkgName = linked.graph.root.name;
  const tests = loaded.tests.map((t) => {
    const meta = linked.testOrigin.get(t.name);
    const isRootPkg = meta ? meta.pkgName === rootPkgName : true;
    return { ...t, isRootPkg };
  });

  return {
    linked,
    compiled,
    exports: loaded.exports,
    internal: loaded.internal,
    tests,
    defaultFx,
  };
}

export interface LoadedLinkedWasmPackage {
  linked: LinkedPackageResult;
  compiled: WasmCompileOutput;
  exports: Record<string, (...args: unknown[]) => unknown>;
  internal: Record<string, (...args: unknown[]) => unknown>;
  tests: Array<{ name: string; isRootPkg: boolean; run: (fx?: runtime.SplEffectContext) => Promise<unknown> }>;
  defaultFx: runtime.SplEffectContext;
  wasmInstance: WebAssembly.Instance;
  wasmExports: Record<string, unknown>;
}

/**
 * Whole-program WasmGC compilation and loading for a linked SPL package (WASM_SPEC.md §1).
 */
export async function compileAndLoadPackageWasm(
  rootDir: string,
  options: ResolveOptions & CompileOptions = {}
): Promise<LoadedLinkedWasmPackage> {
  const linked = await linkAndCheckPackage(rootDir, options);
  const compiled = compileWasmProgram(linked.checked, options);

  const defaultFx = runtime.createDefaultFx();
  const ffiHandlers: Record<string, (...args: unknown[]) => unknown> = { ...(defaultFx.ffi ?? {}) };
  const ffiAsyncHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = { ...(defaultFx.ffi_async ?? {}) };
  const externHandlers: Record<string, (...args: unknown[]) => unknown> = {};

  for (const bindings of linked.jsBindingsByDep.values()) {
    if (bindings.runtimeModulePath && fs.existsSync(bindings.runtimeModulePath)) {
      const modUrl = pathToFileURL(path.resolve(bindings.runtimeModulePath)).href;
      const imported = (await import(modUrl)) as Record<string, unknown>;
      for (const fb of bindings.fnBindings) {
        const fn = imported[fb.exportName];
        if (typeof fn === "function") {
          externHandlers[fb.jsKey] = fn as (...args: unknown[]) => unknown;
          if (fb.isAsync) {
            ffiAsyncHandlers[fb.jsKey] = fn as (...args: unknown[]) => Promise<unknown>;
          } else {
            ffiHandlers[fb.jsKey] = fn as (...args: unknown[]) => unknown;
          }
        }
      }
    }
  }
  defaultFx.ffi = ffiHandlers;
  defaultFx.ffi_async = ffiAsyncHandlers;

  const loaded = await instantiateSplWasm(compiled.wasm, compiled.meta, externHandlers, defaultFx);
  const rootPkgName = linked.graph.root.name;
  const tests = loaded.tests.map((t) => {
    const meta = linked.testOrigin.get(t.name);
    const isRootPkg = meta ? meta.pkgName === rootPkgName : true;
    return { ...t, isRootPkg };
  });

  return {
    linked,
    compiled,
    exports: loaded.exports,
    internal: loaded.internal,
    tests,
    defaultFx,
    wasmInstance: loaded.wasmInstance,
    wasmExports: loaded.wasmExports,
  };
}

/**
 * Runs a single test with a strict per-test timeout (RUNTIME.md §6, §8).
 */
export async function runTestWithTimeout(
  testFn: (fx?: runtime.SplEffectContext) => Promise<unknown>,
  fx: runtime.SplEffectContext,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      testFn(fx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new runtime.SplTrap("Panic", `Test timed out after ${timeoutMs}ms (§6)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
