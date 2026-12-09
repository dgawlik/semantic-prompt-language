import * as fs from "node:fs";
import * as path from "node:path";
import { SignatureCatalog, createEmptyCatalog, mergeSignatureCatalogs } from "./catalog.js";
import { auditAndLinkProject } from "./linker.js";
import {
  PackageManifest,
  ResolveDependenciesOptions,
  discoverPackageModuleFiles,
  findManifestInDir,
  findSidecarCatalogForSpl,
  parsePackageManifestText,
} from "./package.js";
import { parse } from "./parser.js";
import { getSplPythonRuntime, getSplTypeScriptRuntime } from "./transpile_runtime.js";
import {
  BlockStmt,
  CaseLiteral,
  Expr,
  JsonSchema,
  LValue,
  ProgramAst,
  SplType,
  Stmt,
  T_BOOL,
  T_ERROR,
  T_FLOAT,
  T_INT,
  T_JSON,
  T_NULL,
  T_STRING,
  T_VOID,
  TypeAst,
  TypeDecl,
  makeList,
  makeMap,
  makeNullable,
  makeRecord,
  makeStrUnion,
  findTaggedUnionDiscriminator,
  splTypeToJsonSchema,
} from "./types.js";

export { getSplPythonRuntime, getSplTypeScriptRuntime } from "./transpile_runtime.js";

export type TranspileTarget = "ts" | "py";

export interface TranspileOptions {
  /**
   * Module specifier for importing the generated SPL stdlib/runtime sidecar.
   * Defaults to `"./_spl_runtime.js"` (TS) or `"_spl_runtime"` (Python).
   * Pass `null` with `emitRuntime: true` to inline the runtime directly.
   */
  runtimeImport?: string | null;
  /**
   * When `true` and `runtimeImport` is `null`, inlines the runtime helpers
   * directly into the transpiled file instead of importing a sidecar.
   */
  emitRuntime?: boolean;
  /**
   * Optional catalog baked into inline runtime (when `runtimeImport: null, emitRuntime: true`).
   */
  catalog?: SignatureCatalog;
}

export const SPL_TS_RUNTIME_FILENAME = "_spl_runtime.ts";
export const SPL_PY_RUNTIME_FILENAME = "_spl_runtime.py";

const BUILTIN_NAMESPACES = new Set(["seq", "rec", "str", "list", "map", "json", "math", "sys"]);

function resolveTypeAstToSplType(
  t: TypeAst,
  aliases: Map<string, TypeDecl>,
  seen = new Set<string>(),
  typeParamBindings?: Map<string, SplType>
): SplType {
  switch (t.kind) {
    case "t_prim":
      switch (t.name) {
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
      return T_JSON;
    case "t_named": {
      if (!t.typeArgs?.length && typeParamBindings?.has(t.name)) {
        return typeParamBindings.get(t.name)!;
      }
      const decl = aliases.get(t.name);
      if (!decl || seen.has(t.name)) return T_JSON;
      const next = new Set(seen);
      next.add(t.name);
      let nextBindings: Map<string, SplType> | undefined;
      if (decl.typeParams && decl.typeParams.length > 0 && t.typeArgs && t.typeArgs.length === decl.typeParams.length) {
        nextBindings = new Map();
        for (let i = 0; i < decl.typeParams.length; i++) {
          nextBindings.set(decl.typeParams[i], resolveTypeAstToSplType(t.typeArgs[i], aliases, seen, typeParamBindings));
        }
      }
      return resolveTypeAstToSplType(decl.typeAst, aliases, next, nextBindings);
    }
    case "t_str_lit":
      return makeStrUnion([t.value]);
    case "t_list":
      return makeList(resolveTypeAstToSplType(t.elem, aliases, seen, typeParamBindings));
    case "t_map":
      return makeMap(resolveTypeAstToSplType(t.value, aliases, seen, typeParamBindings));
    case "t_record":
      return makeRecord(
        t.fields.map((f) =>
          f.optional
            ? { name: f.name, type: resolveTypeAstToSplType(f.type, aliases, seen, typeParamBindings), optional: true }
            : { name: f.name, type: resolveTypeAstToSplType(f.type, aliases, seen, typeParamBindings) }
        )
      );
    case "t_nullable":
      return makeNullable(resolveTypeAstToSplType(t.inner, aliases, seen, typeParamBindings));
    case "t_union": {
      if (t.members.every((m) => m.kind === "t_str_lit")) {
        return makeStrUnion(
          t.members.map((m) => (m as Extract<TypeAst, { kind: "t_str_lit" }>).value)
        );
      }
      let hasNull = false;
      const recs: Array<Extract<SplType, { kind: "record" }>> = [];
      let allRecs = true;
      for (const m of t.members) {
        if (m.kind === "t_prim" && m.name === "null") {
          hasNull = true;
          continue;
        }
        const rm = resolveTypeAstToSplType(m, aliases, seen, typeParamBindings);
        if (rm.kind === "record") {
          recs.push(rm);
        } else if (rm.kind === "tagged_union") {
          for (const v of rm.variants) recs.push(v.record);
        } else {
          allRecs = false;
          break;
        }
      }
      if (allRecs && recs.length >= 2) {
        const tu = findTaggedUnionDiscriminator(recs);
        if (tu) return hasNull ? makeNullable(tu) : tu;
      }
      return T_JSON;
    }
  }
}

function getStructuredAskSchema(t: TypeAst, aliases: Map<string, TypeDecl>): JsonSchema | null {
  const splType = resolveTypeAstToSplType(t, aliases);
  if (splType.kind === "string") return null; // plain text
  const res = splTypeToJsonSchema(splType, { strict: false });
  return res.ok ? res.schema : null;
}

function getJsonDecodeSchema(t: TypeAst, aliases: Map<string, TypeDecl>): JsonSchema | null {
  const splType = resolveTypeAstToSplType(t, aliases);
  const res = splTypeToJsonSchema(splType, { strict: false, forJsonDecode: true });
  return res.ok ? res.schema : null;
}

function describeTryOptLabel(expr: Expr): string {
  const inner = expr.kind === "await" ? expr.expr : expr;
  switch (inner.kind) {
    case "eff_ask":
      return `model.ask @line ${expr.span.line}`;
    case "eff_decide":
      return `model.decide @line ${expr.span.line}`;
    case "eff_web_search":
      return `web.search @line ${expr.span.line}`;
    case "eff_web_fetch":
      return `web.fetch @line ${expr.span.line}`;
    case "eff_fs":
      return `fs.${inner.op} @line ${expr.span.line}`;
    case "eff_shell":
      return `shell.run @line ${expr.span.line}`;
    case "eff_js_tool":
      return `tool.${inner.name} @line ${expr.span.line}`;
    case "eff_mcp_tool":
      return `mcp.${inner.server}.${inner.tool} @line ${expr.span.line}`;
    case "call":
      if (inner.callee.kind === "prop_access" && inner.callee.object.kind === "var_ref") {
        return `${inner.callee.object.name}.${inner.callee.property} @line ${expr.span.line}`;
      }
      if (inner.callee.kind === "var_ref") {
        return `${inner.callee.name} @line ${expr.span.line}`;
      }
      return `line ${expr.span.line}`;
    default:
      return `line ${expr.span.line}`;
  }
}

function exprContainsAwait(expr: Expr): boolean {
  switch (expr.kind) {
    case "await":
      return true;
    case "lit_null":
    case "lit_bool":
    case "lit_int":
    case "lit_float":
    case "lit_string":
    case "typed_empty_list":
    case "typed_empty_map":
    case "var_ref":
      return false;
    case "template_str":
      return expr.parts.some((p) => p.kind === "expr" && exprContainsAwait(p.expr));
    case "list_lit":
      return expr.items.some(exprContainsAwait);
    case "record_lit":
      return expr.entries.some((e) => exprContainsAwait(e.kind === "spread" ? e.expr : e.value));
    case "unary":
      return exprContainsAwait(expr.operand);
    case "binary":
      return exprContainsAwait(expr.left) || exprContainsAwait(expr.right);
    case "range":
      return exprContainsAwait(expr.start) || exprContainsAwait(expr.end);
    case "lambda":
      return exprContainsAwait(expr.body);
    case "cast":
    case "type_check":
    case "try_opt":
      return exprContainsAwait(expr.expr);
    case "prop_access":
      return exprContainsAwait(expr.object);
    case "index_access":
      return exprContainsAwait(expr.object) || exprContainsAwait(expr.index);
    case "call":
      return exprContainsAwait(expr.callee) || expr.args.some(exprContainsAwait);
    case "eff_ask":
    case "eff_decide":
    case "eff_web_search":
    case "eff_web_fetch":
    case "eff_fs":
    case "eff_shell":
      return expr.args.some(exprContainsAwait);
    case "eff_js_tool":
    case "eff_mcp_tool":
      return exprContainsAwait(expr.arg);
  }
}

function programUsesEffects(ast: ProgramAst): boolean {
  let found = false;
  function visitExpr(e: Expr): void {
    if (found) return;
    switch (e.kind) {
      case "eff_ask":
      case "eff_decide":
      case "eff_web_search":
      case "eff_web_fetch":
      case "eff_fs":
      case "eff_shell":
      case "eff_js_tool":
      case "eff_mcp_tool":
        found = true;
        return;
      case "template_str":
        e.parts.forEach((p) => p.kind === "expr" && visitExpr(p.expr));
        return;
      case "list_lit":
        e.items.forEach(visitExpr);
        return;
      case "record_lit":
        e.entries.forEach((en) => visitExpr(en.kind === "spread" ? en.expr : en.value));
        return;
      case "unary":
        visitExpr(e.operand);
        return;
      case "binary":
        visitExpr(e.left);
        visitExpr(e.right);
        return;
      case "range":
        visitExpr(e.start);
        visitExpr(e.end);
        return;
      case "await":
      case "cast":
      case "type_check":
      case "try_opt":
        visitExpr(e.expr);
        return;
      case "lambda":
        visitExpr(e.body);
        return;
      case "prop_access":
        visitExpr(e.object);
        return;
      case "index_access":
        visitExpr(e.object);
        visitExpr(e.index);
        return;
      case "call":
        visitExpr(e.callee);
        e.args.forEach(visitExpr);
        return;
      default:
        return;
    }
  }
  function visitBlock(b: BlockStmt): void {
    for (const s of b.stmts) visitStmt(s);
  }
  function visitStmt(s: Stmt): void {
    if (found) return;
    switch (s.kind) {
      case "let":
        visitExpr(s.init);
        return;
      case "assign":
        visitExpr(s.value);
        return;
      case "if":
        visitExpr(s.cond);
        visitBlock(s.thenBlock);
        if (s.elseBranch) {
          if (s.elseBranch.kind === "block") visitBlock(s.elseBranch);
          else visitStmt(s.elseBranch);
        }
        return;
      case "switch":
        visitExpr(s.discriminant);
        s.cases.forEach((c) => visitBlock(c.body));
        if (s.defaultBlock) visitBlock(s.defaultBlock);
        return;
      case "while":
        visitExpr(s.cond);
        visitBlock(s.body);
        return;
      case "loop":
        visitBlock(s.body);
        return;
      case "for":
        visitExpr(s.iterable);
        visitBlock(s.body);
        return;
      case "try":
        visitBlock(s.tryBlock);
        visitBlock(s.catchBlock);
        return;
      case "return":
        if (s.value) visitExpr(s.value);
        return;
      case "expr_stmt":
        visitExpr(s.expr);
        return;
      default:
        return;
    }
  }
  ast.functions.forEach((f) => visitBlock(f.body));
  ast.topStmts.forEach(visitStmt);
  return found;
}

// ============================================================================
// TypeScript Transpiler (NEW-LARK-SPEC -> TypeScript)
// ============================================================================

function tsType(t: TypeAst): string {
  switch (t.kind) {
    case "t_prim":
      switch (t.name) {
        case "null":
          return "null";
        case "bool":
          return "boolean";
        case "int":
        case "float":
          return "number";
        case "string":
          return "string";
        case "json":
          return "unknown";
        case "void":
          return "void";
        case "Error":
          return "Error";
      }
      return "unknown";
    case "t_named":
      return t.typeArgs && t.typeArgs.length > 0
        ? `${t.name}<${t.typeArgs.map(tsType).join(", ")}>`
        : t.name;
    case "t_str_lit":
      return JSON.stringify(t.value);
    case "t_list": {
      const inner = tsType(t.elem);
      return inner.includes("|") ? `Array<${inner}>` : `${inner}[]`;
    }
    case "t_map":
      return `Record<string, ${tsType(t.value)}>`;
    case "t_record":
      return `{ ${t.fields
        .map((f) => `${f.name}${f.optional ? "?" : ""}: ${tsType(f.type)}${f.optional ? " | null" : ""}`)
        .join("; ")} }`;
    case "t_nullable":
      return `${tsType(t.inner)} | null`;
    case "t_union":
      return t.members.map(tsType).join(" | ");
  }
}

function escapeTsTemplateText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

function tsCaseLit(lit: CaseLiteral): string {
  if (lit.kind === "string") return JSON.stringify(lit.value);
  if (lit.kind === "int") return lit.value.toString();
  return lit.value ? "true" : "false";
}

function tsExpr(expr: Expr, typeAliases: Map<string, TypeDecl>): string {
  switch (expr.kind) {
    case "lit_null":
      return "null";
    case "lit_bool":
      return expr.value ? "true" : "false";
    case "lit_int":
      return expr.value.toString();
    case "lit_float":
      return String(expr.value);
    case "lit_string":
      return JSON.stringify(expr.value);
    case "template_str":
      return (
        "`" +
        expr.parts
          .map((p) => (p.kind === "text" ? escapeTsTemplateText(p.value) : `\${${tsExpr(p.expr, typeAliases)}}`))
          .join("") +
        "`"
      );
    case "list_lit":
      return `[${expr.items.map((it) => tsExpr(it, typeAliases)).join(", ")}]`;
    case "typed_empty_list":
      return `([] as ${tsType({ kind: "t_list", elem: expr.elemTypeAst, span: expr.span })})`;
    case "typed_empty_map":
      return `({} as Record<string, ${tsType(expr.valueTypeAst)}>)`;
    case "record_lit":
      return `{ ${expr.entries
        .map((e) => (e.kind === "spread" ? `...${tsExpr(e.expr, typeAliases)}` : `${JSON.stringify(e.key)}: ${tsExpr(e.value, typeAliases)}`))
        .join(", ")} }`;
    case "var_ref":
      return expr.name;
    case "unary":
      return `(${expr.op}${tsExpr(expr.operand, typeAliases)})`;
    case "binary": {
      const isNullCmp =
        (expr.op === "==" || expr.op === "!=") &&
        (expr.left.kind === "lit_null" || expr.right.kind === "lit_null");
      const op = isNullCmp ? expr.op : expr.op === "==" ? "===" : expr.op === "!=" ? "!==" : expr.op;
      return `(${tsExpr(expr.left, typeAliases)} ${op} ${tsExpr(expr.right, typeAliases)})`;
    }
    case "range":
      return `_splRange(${tsExpr(expr.start, typeAliases)}, ${tsExpr(expr.end, typeAliases)}, ${expr.inclusive ? "true" : "false"})`;
    case "await":
      return `(await ${tsExpr(expr.expr, typeAliases)})`;
    case "lambda": {
      const params = expr.params
        .map((p) => (p.typeAst ? `${p.name}: ${tsType(p.typeAst)}` : p.name))
        .join(", ");
      return `((${params}) => ${tsExpr(expr.body, typeAliases)})`;
    }
    case "cast": {
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "float") {
        return `Number(${tsExpr(expr.expr, typeAliases)})`;
      }
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "int") {
        return `Math.trunc(${tsExpr(expr.expr, typeAliases)})`;
      }
      const decodeSchema = getJsonDecodeSchema(expr.targetTypeAst, typeAliases);
      if (decodeSchema && expr.targetTypeAst.kind !== "t_prim") {
        return `_splDecodeJson<${tsType(expr.targetTypeAst)}>(${tsExpr(expr.expr, typeAliases)}, ${JSON.stringify(decodeSchema)})`;
      }
      return `(${tsExpr(expr.expr, typeAliases)} as ${tsType(expr.targetTypeAst)})`;
    }
    case "type_check": {
      const inner = tsExpr(expr.expr, typeAliases);
      if (expr.targetTypeAst.kind === "t_prim") {
        if (expr.targetTypeAst.name === "null") return `(${inner} === null)`;
        if (expr.targetTypeAst.name === "string") return `(typeof ${inner} === "string")`;
        if (expr.targetTypeAst.name === "bool") return `(typeof ${inner} === "boolean")`;
        if (expr.targetTypeAst.name === "json") return "true";
      }
      const schema = getJsonDecodeSchema(expr.targetTypeAst, typeAliases) ?? {};
      return `_splIs<${tsType(expr.targetTypeAst)}>(${inner}, ${JSON.stringify(schema)})`;
    }
    case "try_opt": {
      const label = JSON.stringify(describeTryOptLabel(expr.expr));
      if (exprContainsAwait(expr.expr)) {
        return `(await _splTryOptAsync(async () => ${tsExpr(expr.expr, typeAliases)}, ${label}))`;
      }
      return `_splTryOpt(() => ${tsExpr(expr.expr, typeAliases)}, ${label})`;
    }
    case "prop_access": {
      if (!expr.optional && expr.object.kind === "var_ref" && BUILTIN_NAMESPACES.has(expr.object.name)) {
        return `${expr.object.name}.${expr.property}`;
      }
      if (expr.optional) {
        return `(${tsExpr(expr.object, typeAliases)}?.${expr.property} ?? null)`;
      }
      return `_splProp(${tsExpr(expr.object, typeAliases)}.${expr.property})`;
    }
    case "index_access":
      return `${tsExpr(expr.object, typeAliases)}${expr.optional ? "?.[" : "["}${tsExpr(expr.index, typeAliases)}]`;
    case "call": {
      const typeArgsSuffix =
        expr.typeArgs && expr.typeArgs.length > 0
          ? `<${expr.typeArgs.map(tsType).join(", ")}>`
          : "";
      return `${tsExpr(expr.callee, typeAliases)}${typeArgsSuffix}(${expr.args.map((a) => tsExpr(a, typeAliases)).join(", ")})`;
    }
    case "eff_ask": {
      const args = expr.args.map((a) => tsExpr(a, typeAliases));
      const schema = getStructuredAskSchema(expr.typeAst, typeAliases);
      if (schema) {
        while (args.length < 3) args.push("{}");
        args.push(JSON.stringify(schema));
      }
      return `getSplHost().model.ask<${tsType(expr.typeAst)}>(${args.join(", ")})`;
    }
    case "eff_decide":
      return `getSplHost().model.decide(${expr.args.map((a) => tsExpr(a, typeAliases)).join(", ")})`;
    case "eff_web_search":
      return `getSplHost().web.search(${expr.args.map((a) => tsExpr(a, typeAliases)).join(", ")})`;
    case "eff_web_fetch":
      return `getSplHost().web.fetch(${expr.args.map((a) => tsExpr(a, typeAliases)).join(", ")})`;
    case "eff_fs":
      return `getSplHost().fs.${expr.op}(${expr.args.map((a) => tsExpr(a, typeAliases)).join(", ")})`;
    case "eff_shell":
      return `getSplHost().shell.run(${expr.args.map((a) => tsExpr(a, typeAliases)).join(", ")})`;
    case "eff_js_tool":
      return `getSplHost().tool[${JSON.stringify(expr.name)}](${tsExpr(expr.arg, typeAliases)})`;
    case "eff_mcp_tool":
      return `getSplHost().mcp[${JSON.stringify(expr.server)}][${JSON.stringify(expr.tool)}](${tsExpr(expr.arg, typeAliases)})`;
  }
}

function tsLValue(lv: LValue, typeAliases: Map<string, TypeDecl>): string {
  let out = lv.root;
  for (const seg of lv.segments) {
    out += seg.kind === "field" ? `.${seg.name}` : `[${tsExpr(seg.index, typeAliases)}]`;
  }
  return out;
}

function tsStmt(stmt: Stmt, indent: string, typeAliases: Map<string, TypeDecl>): string {
  switch (stmt.kind) {
    case "let": {
      const kw = stmt.mutable ? "let" : "const";
      const ann = stmt.typeAst ? `: ${tsType(stmt.typeAst)}` : "";
      return `${indent}${kw} ${stmt.name}${ann} = ${tsExpr(stmt.init, typeAliases)};`;
    }
    case "assign":
      return `${indent}${tsLValue(stmt.target, typeAliases)} = ${tsExpr(stmt.value, typeAliases)};`;
    case "if": {
      let out = `${indent}if (${tsExpr(stmt.cond, typeAliases)}) {\n${tsBlockBody(stmt.thenBlock, indent + "  ", typeAliases)}\n${indent}}`;
      if (stmt.elseBranch) {
        if (stmt.elseBranch.kind === "block") {
          out += ` else {\n${tsBlockBody(stmt.elseBranch, indent + "  ", typeAliases)}\n${indent}}`;
        } else {
          out += ` else ${tsStmt(stmt.elseBranch, indent, typeAliases).trimStart()}`;
        }
      }
      return out;
    }
    case "switch": {
      const lines: string[] = [`${indent}switch (${tsExpr(stmt.discriminant, typeAliases)}) {`];
      for (const c of stmt.cases) {
        for (const lit of c.literals) {
          lines.push(`${indent}  case ${tsCaseLit(lit)}:`);
        }
        lines.push(`${indent}  {`);
        lines.push(tsBlockBody(c.body, indent + "    ", typeAliases));
        lines.push(`${indent}    break;`);
        lines.push(`${indent}  }`);
      }
      if (stmt.defaultBlock) {
        lines.push(`${indent}  default: {`);
        lines.push(tsBlockBody(stmt.defaultBlock, indent + "    ", typeAliases));
        lines.push(`${indent}    break;`);
        lines.push(`${indent}  }`);
      }
      lines.push(`${indent}}`);
      return lines.join("\n");
    }
    case "while":
      return `${indent}while (${tsExpr(stmt.cond, typeAliases)}) {\n${tsBlockBody(stmt.body, indent + "  ", typeAliases)}\n${indent}}`;
    case "loop":
      return `${indent}while (true) {\n${tsBlockBody(stmt.body, indent + "  ", typeAliases)}\n${indent}}`;
    case "for":
      return `${indent}for (const ${stmt.itemName} of ${tsExpr(stmt.iterable, typeAliases)}) {\n${tsBlockBody(stmt.body, indent + "  ", typeAliases)}\n${indent}}`;
    case "try":
      return `${indent}try {\n${tsBlockBody(stmt.tryBlock, indent + "  ", typeAliases)}\n${indent}} catch (${stmt.errName}) {\n${tsBlockBody(stmt.catchBlock, indent + "  ", typeAliases)}\n${indent}}`;
    case "return":
      return stmt.value !== undefined ? `${indent}return ${tsExpr(stmt.value, typeAliases)};` : `${indent}return;`;
    case "break":
      return `${indent}break;`;
    case "continue":
      return `${indent}continue;`;
    case "expr_stmt":
      return `${indent}${tsExpr(stmt.expr, typeAliases)};`;
  }
}

function tsBlockBody(block: BlockStmt, indent: string, typeAliases: Map<string, TypeDecl>): string {
  return block.stmts.map((s) => tsStmt(s, indent, typeAliases)).join("\n");
}

/**
 * Transpiles an SPL v5 `ProgramAst` (including linked dependencies) into clean TypeScript
 * importing SPL's stdlib/builtins and default effect host from `_spl_runtime.ts`.
 */
export function transpileToTypeScript(ast: ProgramAst, opts: TranspileOptions = {}): string {
  const typeAliases = new Map<string, TypeDecl>(ast.types.map((td) => [td.name, td]));
  const lines: string[] = [
    `// Generated by spl build --target ts${ast.moduleName ? ` (module ${ast.moduleName})` : ""}`,
  ];

  const hasEffects = programUsesEffects(ast);
  const runtimeImport = opts.runtimeImport === undefined ? "./_spl_runtime.js" : opts.runtimeImport;

  if (runtimeImport) {
    const imports = ["_splDecodeJson", "_splIs", "_splProp", "_splRange", "_splTryOpt", "_splTryOptAsync", "seq", "list", "rec", "map", "str", "json", "math", "sys", "len", "log"];
    if (hasEffects) imports.push("configureSplHost", "getSplHost", "setSplHost");
    lines.push(`import { ${imports.join(", ")} } from ${JSON.stringify(runtimeImport)};`);
    if (hasEffects) {
      lines.push(`export { configureSplHost, setSplHost };`);
      lines.push(`export type { SplEffectHost, SplHostConfig } from ${JSON.stringify(runtimeImport)};`);
    }
    lines.push("");
  } else if (opts.emitRuntime) {
    lines.push("", getSplTypeScriptRuntime(opts.catalog));
  } else {
    lines.push("");
  }

  const isInternalName = (n: string) => n.startsWith("__pkg_") || n.startsWith("__self__");
  const rootFns = ast.functions.filter((f) => !isInternalName(f.name));
  const hasExplicitPub =
    rootFns.some((f) => f.isPub) || ast.types.some((t) => !isInternalName(t.name) && t.isPub);

  for (const td of ast.types) {
    const isInternal = isInternalName(td.name);
    const exp = !isInternal && (td.isPub || !hasExplicitPub) ? "export " : "";
    const tpSuffix = td.typeParams && td.typeParams.length > 0 ? `<${td.typeParams.join(", ")}>` : "";
    if (td.typeAst.kind === "t_record") {
      lines.push(`${exp}interface ${td.name}${tpSuffix} {`);
      for (const f of td.typeAst.fields) {
        lines.push(`  ${f.name}${f.optional ? "?" : ""}: ${tsType(f.type)}${f.optional ? " | null" : ""};`);
      }
      lines.push("}");
    } else {
      lines.push(`${exp}type ${td.name}${tpSuffix} = ${tsType(td.typeAst)};`);
    }
    lines.push("");
  }

  for (const st of ast.states) {
    lines.push(`let ${st.name}: ${tsType(st.typeAst)} = ${tsExpr(st.initExpr, typeAliases)};`);
  }
  if (ast.states.length > 0) lines.push("");

  for (const fn of ast.functions) {
    const isInternal = isInternalName(fn.name);
    const exp = !isInternal && (fn.isPub || !hasExplicitPub) ? "export " : "";
    const asyncKw = fn.isAsync ? "async " : "";
    const tpSuffix = fn.typeParams && fn.typeParams.length > 0 ? `<${fn.typeParams.join(", ")}>` : "";
    const params = fn.params.map((p) => `${p.name}: ${tsType(p.typeAst)}`).join(", ");
    const ret = fn.isAsync ? `Promise<${tsType(fn.retTypeAst)}>` : tsType(fn.retTypeAst);
    lines.push(`${exp}${asyncKw}function ${fn.name}${tpSuffix}(${params}): ${ret} {`);
    if (fn.body.stmts.length > 0) {
      lines.push(tsBlockBody(fn.body, "  ", typeAliases));
    }
    lines.push("}");
    lines.push("");
  }

  if (ast.topStmts.length > 0) {
    const topAsync = ast.topStmts.some((s) => JSON.stringify(s).includes('"kind":"await"'));
    const inpParams = ast.inputs
      .map((i) => `${i.name}: ${tsType(i.typeAst)}${i.defaultExpr ? ` = ${tsExpr(i.defaultExpr, typeAliases)}` : ""}`)
      .join(", ");
    lines.push(`export ${topAsync ? "async " : ""}function main(${inpParams}) {`);
    lines.push(ast.topStmts.map((s) => tsStmt(s, "  ", typeAliases)).join("\n"));
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ============================================================================
// Python Transpiler (NEW-LARK-SPEC -> Python 3.10+)
// ============================================================================

function pyType(t: TypeAst): string {
  switch (t.kind) {
    case "t_prim":
      switch (t.name) {
        case "null":
        case "void":
          return "None";
        case "bool":
          return "bool";
        case "int":
          return "int";
        case "float":
          return "float";
        case "string":
          return "str";
        case "json":
          return "Any";
        case "Error":
          return "Exception";
      }
      return "Any";
    case "t_named":
      return t.typeArgs && t.typeArgs.length > 0
        ? `${t.name}[${t.typeArgs.map(pyType).join(", ")}]`
        : t.name;
    case "t_str_lit":
      return `Literal[${JSON.stringify(t.value)}]`;
    case "t_list":
      return `list[${pyType(t.elem)}]`;
    case "t_map":
      return `dict[str, ${pyType(t.value)}]`;
    case "t_record":
      return "dict[str, Any]";
    case "t_nullable":
      return `${pyType(t.inner)} | None`;
    case "t_union": {
      if (t.members.every((m) => m.kind === "t_str_lit")) {
        const lits = t.members.map((m) => JSON.stringify((m as Extract<TypeAst, { kind: "t_str_lit" }>).value));
        return `Literal[${lits.join(", ")}]`;
      }
      return t.members.map(pyType).join(" | ");
    }
  }
}

function escapePyFStringText(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\{/g, "{{")
    .replace(/\}/g, "}}");
}

function pyCaseLit(lit: CaseLiteral): string {
  if (lit.kind === "string") return JSON.stringify(lit.value);
  if (lit.kind === "int") return lit.value.toString();
  return lit.value ? "True" : "False";
}

function pyExpr(expr: Expr, typeAliases: Map<string, TypeDecl>): string {
  switch (expr.kind) {
    case "lit_null":
      return "None";
    case "lit_bool":
      return expr.value ? "True" : "False";
    case "lit_int":
      return expr.value.toString();
    case "lit_float":
      return String(expr.value);
    case "lit_string":
      return JSON.stringify(expr.value);
    case "template_str": {
      const renderedParts = expr.parts.map((p) =>
        p.kind === "text" ? { isText: true as const, raw: p.value } : { isText: false as const, code: pyExpr(p.expr, typeAliases) }
      );
      const needsJoin = renderedParts.some((p) => !p.isText && (p.code.includes('"') || p.code.includes("\\")));
      if (needsJoin) {
        const items = renderedParts.map((p) => (p.isText ? JSON.stringify(p.raw) : `str(${p.code})`));
        return `"".join([${items.join(", ")}])`;
      }
      return (
        'f"' +
        renderedParts
          .map((p) => (p.isText ? escapePyFStringText(p.raw) : `{${p.code}}`))
          .join("") +
        '"'
      );
    }
    case "list_lit":
      return `[${expr.items.map((it) => pyExpr(it, typeAliases)).join(", ")}]`;
    case "typed_empty_list":
      return "[]";
    case "typed_empty_map":
      return "{}";
    case "record_lit":
      return `{${expr.entries
        .map((e) => (e.kind === "spread" ? `**${pyExpr(e.expr, typeAliases)}` : `${JSON.stringify(e.key)}: ${pyExpr(e.value, typeAliases)}`))
        .join(", ")}}`;
    case "var_ref":
      return expr.name;
    case "unary": {
      if (expr.op === "!") return `(not ${pyExpr(expr.operand, typeAliases)})`;
      return `(${expr.op}${pyExpr(expr.operand, typeAliases)})`;
    }
    case "binary": {
      if (expr.op === "??") {
        return `_spl_coalesce(${pyExpr(expr.left, typeAliases)}, ${pyExpr(expr.right, typeAliases)})`;
      }
      if (expr.op === "&&") {
        return `(${pyExpr(expr.left, typeAliases)} and ${pyExpr(expr.right, typeAliases)})`;
      }
      if (expr.op === "||") {
        return `(${pyExpr(expr.left, typeAliases)} or ${pyExpr(expr.right, typeAliases)})`;
      }
      if (expr.op === ">>>") {
        return `((${pyExpr(expr.left, typeAliases)} & 0xFFFFFFFFFFFFFFFF) >> ${pyExpr(expr.right, typeAliases)})`;
      }
      return `(${pyExpr(expr.left, typeAliases)} ${expr.op} ${pyExpr(expr.right, typeAliases)})`;
    }
    case "range":
      return expr.inclusive
        ? `range(${pyExpr(expr.start, typeAliases)}, (${pyExpr(expr.end, typeAliases)}) + 1)`
        : `range(${pyExpr(expr.start, typeAliases)}, ${pyExpr(expr.end, typeAliases)})`;
    case "await":
      return `(await ${pyExpr(expr.expr, typeAliases)})`;
    case "lambda": {
      const params = expr.params.map((p) => p.name).join(", ");
      return `(lambda ${params}: ${pyExpr(expr.body, typeAliases)})`;
    }
    case "cast": {
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "float") {
        return `float(${pyExpr(expr.expr, typeAliases)})`;
      }
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "int") {
        return `int(${pyExpr(expr.expr, typeAliases)})`;
      }
      const decodeSchema = getJsonDecodeSchema(expr.targetTypeAst, typeAliases);
      if (decodeSchema && expr.targetTypeAst.kind !== "t_prim") {
        return `_spl_decode_json(${pyExpr(expr.expr, typeAliases)}, _spl_json.parse(${JSON.stringify(JSON.stringify(decodeSchema))}))`;
      }
      return pyExpr(expr.expr, typeAliases);
    }
    case "type_check": {
      const inner = pyExpr(expr.expr, typeAliases);
      if (expr.targetTypeAst.kind === "t_prim") {
        if (expr.targetTypeAst.name === "null") return `(${inner} is None)`;
        if (expr.targetTypeAst.name === "string") return `isinstance(${inner}, str)`;
        if (expr.targetTypeAst.name === "bool") return `isinstance(${inner}, bool)`;
        if (expr.targetTypeAst.name === "json") return "True";
      }
      const schema = getJsonDecodeSchema(expr.targetTypeAst, typeAliases) ?? {};
      return `_spl_is(${inner}, _spl_json.parse(${JSON.stringify(JSON.stringify(schema))}))`;
    }
    case "try_opt": {
      const label = JSON.stringify(describeTryOptLabel(expr.expr));
      if (expr.expr.kind === "await") {
        return `(await _spl_try_opt_async(${pyExpr(expr.expr.expr, typeAliases)}, ${label}))`;
      }
      return `_spl_try_opt(lambda: ${pyExpr(expr.expr, typeAliases)}, ${label})`;
    }
    case "prop_access": {
      if (!expr.optional && expr.object.kind === "var_ref" && BUILTIN_NAMESPACES.has(expr.object.name)) {
        const prop = expr.property === "del" ? "del_" : expr.property;
        return `_spl_${expr.object.name}.${prop}`;
      }
      return expr.optional
        ? `_spl_opt_get(${pyExpr(expr.object, typeAliases)}, ${JSON.stringify(expr.property)})`
        : `_spl_get(${pyExpr(expr.object, typeAliases)}, ${JSON.stringify(expr.property)})`;
    }
    case "index_access":
      return expr.optional
        ? `_spl_opt_idx(${pyExpr(expr.object, typeAliases)}, ${pyExpr(expr.index, typeAliases)})`
        : `${pyExpr(expr.object, typeAliases)}[${pyExpr(expr.index, typeAliases)}]`;
    case "call": {
      if (expr.callee.kind === "var_ref" && expr.callee.name === "len") {
        return `_spl_len(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
      }
      if (expr.callee.kind === "var_ref" && expr.callee.name === "log") {
        return `_spl_log(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
      }
      return `${pyExpr(expr.callee, typeAliases)}(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
    }
    case "eff_ask": {
      const args = expr.args.map((a) => pyExpr(a, typeAliases));
      const schema = getStructuredAskSchema(expr.typeAst, typeAliases);
      if (schema) {
        while (args.length < 3) args.push("None");
        args.push(`schema=_spl_json.parse(${JSON.stringify(JSON.stringify(schema))})`);
      }
      return `get_spl_host().model.ask(${args.join(", ")})`;
    }
    case "eff_decide":
      return `get_spl_host().model.decide(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
    case "eff_web_search":
      return `get_spl_host().web.search(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
    case "eff_web_fetch":
      return `get_spl_host().web.fetch(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
    case "eff_fs":
      return `get_spl_host().fs.${expr.op}(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
    case "eff_shell":
      return `get_spl_host().shell.run(${expr.args.map((a) => pyExpr(a, typeAliases)).join(", ")})`;
    case "eff_js_tool":
      return `get_spl_host().tool[${JSON.stringify(expr.name)}](${pyExpr(expr.arg, typeAliases)})`;
    case "eff_mcp_tool":
      return `get_spl_host().mcp[${JSON.stringify(expr.server)}][${JSON.stringify(expr.tool)}](${pyExpr(expr.arg, typeAliases)})`;
  }
}

function pyAssignStmt(lv: LValue, valExpr: string, indent: string, typeAliases: Map<string, TypeDecl>): string {
  if (lv.segments.length === 0) {
    return `${indent}${lv.root} = ${valExpr}`;
  }
  let target = lv.root;
  for (let i = 0; i < lv.segments.length - 1; i++) {
    const seg = lv.segments[i];
    target =
      seg.kind === "field"
        ? `_spl_get(${target}, ${JSON.stringify(seg.name)})`
        : `${target}[${pyExpr(seg.index, typeAliases)}]`;
  }
  const last = lv.segments[lv.segments.length - 1];
  if (last.kind === "field") {
    return `${indent}_spl_set_prop(${target}, ${JSON.stringify(last.name)}, ${valExpr})`;
  }
  return `${indent}${target}[${pyExpr(last.index, typeAliases)}] = ${valExpr}`;
}

function pyBlockBody(block: BlockStmt, indent: string, typeAliases: Map<string, TypeDecl>): string {
  if (block.stmts.length === 0) return `${indent}pass`;
  return block.stmts.map((s) => pyStmt(s, indent, typeAliases)).join("\n");
}

function pyStmt(stmt: Stmt, indent: string, typeAliases: Map<string, TypeDecl>): string {
  switch (stmt.kind) {
    case "let": {
      const ann = stmt.typeAst ? `: ${pyType(stmt.typeAst)}` : "";
      return `${indent}${stmt.name}${ann} = ${pyExpr(stmt.init, typeAliases)}`;
    }
    case "assign":
      return pyAssignStmt(stmt.target, pyExpr(stmt.value, typeAliases), indent, typeAliases);
    case "if": {
      let out = `${indent}if ${pyExpr(stmt.cond, typeAliases)}:\n${pyBlockBody(stmt.thenBlock, indent + "    ", typeAliases)}`;
      let curElse = stmt.elseBranch;
      while (curElse) {
        if (curElse.kind === "if") {
          out += `\n${indent}elif ${pyExpr(curElse.cond, typeAliases)}:\n${pyBlockBody(curElse.thenBlock, indent + "    ", typeAliases)}`;
          curElse = curElse.elseBranch;
        } else {
          out += `\n${indent}else:\n${pyBlockBody(curElse, indent + "    ", typeAliases)}`;
          curElse = undefined;
        }
      }
      return out;
    }
    case "switch": {
      const lines: string[] = [`${indent}_spl_sw = ${pyExpr(stmt.discriminant, typeAliases)}`];
      stmt.cases.forEach((c, idx) => {
        const kw = idx === 0 ? "if" : "elif";
        const tuple = c.literals.map(pyCaseLit).join(", ") + (c.literals.length === 1 ? "," : "");
        lines.push(`${indent}${kw} _spl_sw in (${tuple}):`);
        lines.push(pyBlockBody(c.body, indent + "    ", typeAliases));
      });
      if (stmt.defaultBlock) {
        lines.push(`${indent}else:`);
        lines.push(pyBlockBody(stmt.defaultBlock, indent + "    ", typeAliases));
      }
      return lines.join("\n");
    }
    case "while":
      return `${indent}while ${pyExpr(stmt.cond, typeAliases)}:\n${pyBlockBody(stmt.body, indent + "    ", typeAliases)}`;
    case "loop":
      return `${indent}while True:\n${pyBlockBody(stmt.body, indent + "    ", typeAliases)}`;
    case "for":
      return `${indent}for ${stmt.itemName} in ${pyExpr(stmt.iterable, typeAliases)}:\n${pyBlockBody(stmt.body, indent + "    ", typeAliases)}`;
    case "try":
      return `${indent}try:\n${pyBlockBody(stmt.tryBlock, indent + "    ", typeAliases)}\n${indent}except Exception as ${stmt.errName}:\n${pyBlockBody(stmt.catchBlock, indent + "    ", typeAliases)}`;
    case "return":
      return stmt.value !== undefined ? `${indent}return ${pyExpr(stmt.value, typeAliases)}` : `${indent}return None`;
    case "break":
      return `${indent}break`;
    case "continue":
      return `${indent}continue`;
    case "expr_stmt":
      return `${indent}${pyExpr(stmt.expr, typeAliases)}`;
  }
}

/**
 * Transpiles an SPL v5 `ProgramAst` (including linked dependencies) into clean Python 3.10+
 * importing SPL's stdlib/builtins and default effect host from `_spl_runtime.py`.
 */
export function transpileToPython(ast: ProgramAst, opts: TranspileOptions = {}): string {
  const typeAliases = new Map<string, TypeDecl>(ast.types.map((td) => [td.name, td]));
  const allTypeVars = new Set<string>();
  for (const td of ast.types) {
    for (const tp of td.typeParams ?? []) allTypeVars.add(tp);
  }
  for (const fn of ast.functions) {
    for (const tp of fn.typeParams ?? []) allTypeVars.add(tp);
  }
  const typingImports =
    allTypeVars.size > 0
      ? "from typing import Any, Generic, Literal, TypedDict, TypeVar"
      : "from typing import Any, Literal, TypedDict";
  const lines: string[] = [
    `# Generated by spl build --target py${ast.moduleName ? ` (module ${ast.moduleName})` : ""}`,
    "from __future__ import annotations",
    "",
    typingImports,
  ];

  const hasEffects = programUsesEffects(ast);
  const runtimeImport = opts.runtimeImport === undefined ? "_spl_runtime" : opts.runtimeImport;

  if (runtimeImport) {
    const imports = [
      "_spl_coalesce",
      "_spl_decode_json",
      "_spl_get",
      "_spl_is",
      "_spl_json",
      "_spl_len",
      "_spl_list",
      "_spl_log",
      "_spl_map",
      "_spl_math",
      "_spl_opt_get",
      "_spl_opt_idx",
      "_spl_rec",
      "_spl_seq",
      "_spl_set_prop",
      "_spl_str",
      "_spl_sys",
      "_spl_try_opt",
      "_spl_try_opt_async",
    ];
    if (hasEffects) imports.push("configure_spl_host", "get_spl_host", "set_spl_host");
    lines.push(`from ${runtimeImport} import (`);
    for (const sym of imports) {
      lines.push(`    ${sym},`);
    }
    lines.push(")");
    lines.push("");
    lines.push("");
  } else if (opts.emitRuntime) {
    const inlineRuntime = getSplPythonRuntime(opts.catalog).replace(
      /^\s*from __future__ import annotations\r?\n/m,
      ""
    );
    lines.push("", inlineRuntime, "");
  } else {
    lines.push("");
  }

  if (allTypeVars.size > 0) {
    for (const tv of Array.from(allTypeVars).sort()) {
      lines.push(`${tv} = TypeVar(${JSON.stringify(tv)})`);
    }
    lines.push("");
    lines.push("");
  }

  for (const td of ast.types) {
    const isGeneric = Boolean(td.typeParams && td.typeParams.length > 0);
    if (td.typeAst.kind === "t_record") {
      if (isGeneric) {
        lines.push(`class ${td.name}(Generic[${td.typeParams!.join(", ")}], dict[str, Any]):`);
      } else {
        const hasOptional = td.typeAst.fields.some((f) => f.optional);
        lines.push(hasOptional ? `class ${td.name}(TypedDict, total=False):` : `class ${td.name}(TypedDict):`);
      }
      if (td.typeAst.fields.length === 0) {
        lines.push("    pass");
      } else {
        for (const f of td.typeAst.fields) {
          lines.push(`    ${f.name}: ${pyType(f.type)}${f.optional ? " | None" : ""}`);
        }
      }
    } else if (isGeneric && td.typeAst.kind === "t_named" && td.typeParams!.includes(td.typeAst.name)) {
      lines.push(`class ${td.name}(Generic[${td.typeParams!.join(", ")}]):`);
      lines.push("    pass");
    } else {
      lines.push(`${td.name} = ${pyType(td.typeAst)}`);
    }
    lines.push("");
    lines.push("");
  }

  const stateNames = ast.states.map((s) => s.name);
  for (const st of ast.states) {
    lines.push(`${st.name}: ${pyType(st.typeAst)} = ${pyExpr(st.initExpr, typeAliases)}`);
  }
  if (ast.states.length > 0) lines.push("");

  for (const fn of ast.functions) {
    const kw = fn.isAsync ? "async def" : "def";
    const params = fn.params.map((p) => `${p.name}: ${pyType(p.typeAst)}`).join(", ");
    lines.push(`${kw} ${fn.name}(${params}) -> ${pyType(fn.retTypeAst)}:`);
    if (stateNames.length > 0) {
      lines.push(`    global ${stateNames.join(", ")}`);
    }
    lines.push(pyBlockBody(fn.body, "    ", typeAliases));
    lines.push("");
    lines.push("");
  }

  if (ast.topStmts.length > 0) {
    const topAsync = ast.topStmts.some((s) => JSON.stringify(s).includes('"kind":"await"'));
    const inpParams = ast.inputs
      .map((i) => `${i.name}: ${pyType(i.typeAst)}${i.defaultExpr ? ` = ${pyExpr(i.defaultExpr, typeAliases)}` : ""}`)
      .join(", ");
    lines.push(`${topAsync ? "async def" : "def"} main(${inpParams}) -> Any:`);
    if (stateNames.length > 0) {
      lines.push(`    global ${stateNames.join(", ")}`);
    }
    lines.push(ast.topStmts.map((s) => pyStmt(s, "    ", typeAliases)).join("\n"));
    lines.push("");
  }

  return lines.join("\n").replace(/\n{4,}/g, "\n\n\n").trimEnd() + "\n";
}

export interface BuildTargetResult {
  target: TranspileTarget;
  outDir: string;
  files: string[];
}

/**
 * Builds an SPL file or package directory into a ready-to-use TypeScript or Python library
 * with a shared `_spl_runtime.ts` / `_spl_runtime.py` sidecar (pre-baked with the catalog
 * and a zero-dependency default effect host).
 */
export async function buildSplTarget(
  inputPath: string,
  target: TranspileTarget,
  outDir: string,
  opts: ResolveDependenciesOptions = {}
): Promise<BuildTargetResult> {
  const resolvedInput = path.resolve(inputPath);
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });

  const emittedFiles: string[] = [];

  if (fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isFile() && resolvedInput.endsWith(".spl")) {
    const source = fs.readFileSync(resolvedInput, "utf8");
    const projectDir = path.dirname(resolvedInput);
    const manifestPath = findManifestInDir(projectDir);
    const sidecarPath = findSidecarCatalogForSpl(resolvedInput, manifestPath);
    const rawAst = parse(source);
    const needsLink =
      Boolean(sidecarPath) ||
      (rawAst.uses?.length ?? 0) > 0 ||
      Boolean(manifestPath && Object.keys(parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath).dependencies).length > 0);
    let ast: ProgramAst = rawAst;
    let catalog: SignatureCatalog = createEmptyCatalog();
    if (needsLink) {
      const manifest: PackageManifest = manifestPath
        ? parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath)
        : { exports: { modules: [] }, dependencies: {}, catalog: createEmptyCatalog() };
      const linked = await auditAndLinkProject(source, projectDir, manifest, {
        ...opts,
        entryFilePath: resolvedInput,
        manifestPath,
      });
      ast = linked.linkedAst;
      catalog = linked.mergedCatalog;
    } else if (manifestPath) {
      catalog = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath).catalog;
    }

    const runtimePath = path.join(
      resolvedOut,
      target === "ts" ? SPL_TS_RUNTIME_FILENAME : SPL_PY_RUNTIME_FILENAME
    );
    fs.writeFileSync(
      runtimePath,
      target === "ts" ? getSplTypeScriptRuntime(catalog) : getSplPythonRuntime(catalog),
      "utf8"
    );
    emittedFiles.push(runtimePath);

    const baseName = path.basename(resolvedInput, ".spl");
    const ext = target === "ts" ? ".ts" : ".py";
    const outFile = path.join(resolvedOut, `${baseName}${ext}`);
    const code =
      target === "ts"
        ? transpileToTypeScript(ast, { runtimeImport: "./_spl_runtime.js" })
        : transpileToPython(ast, { runtimeImport: "_spl_runtime" });
    fs.writeFileSync(outFile, code, "utf8");
    emittedFiles.push(outFile);
    return { target, outDir: resolvedOut, files: emittedFiles };
  }

  // Directory or spl.toml build
  const projectDir =
    fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isDirectory()
      ? resolvedInput
      : path.dirname(resolvedInput);
  const manifestPath =
    fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isFile()
      ? resolvedInput
      : findManifestInDir(projectDir);

  if (!manifestPath) {
    throw new Error(`No spl.toml or .spl file found at '${inputPath}'`);
  }

  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  const pkgName = manifest.package?.name ?? path.basename(projectDir);
  const pkgVersion = manifest.package?.version ?? "0.1.0";

  // App packages with `[entry]` (and no `[exports].modules`) build from their entry file (which links siblings)
  let modFiles: ReturnType<typeof discoverPackageModuleFiles>;
  if (manifest.entry?.file && manifest.exports.modules.length === 0) {
    const absEntry = path.resolve(projectDir, manifest.entry.file);
    if (!fs.existsSync(absEntry)) {
      throw new Error(`App entry file '${manifest.entry.file}' not found in '${projectDir}'`);
    }
    const rawEntry = fs.readFileSync(absEntry, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const sidecarCatalogPath = findSidecarCatalogForSpl(absEntry, manifestPath);
    modFiles = [
      {
        relPath: manifest.entry.file.replace(/\\/g, "/"),
        source: rawEntry,
        ...(sidecarCatalogPath ? { sidecarCatalogPath } : {}),
      },
    ];
  } else {
    modFiles = discoverPackageModuleFiles(projectDir, manifest, manifestPath);
  }
  if (modFiles.length === 0) {
    throw new Error(`No .spl module files found in '${projectDir}'`);
  }

  const pyPkgName = pkgName.replace(/[^A-Za-z0-9_]/g, "_");
  const codeDir = target === "ts" ? path.join(resolvedOut, "src") : path.join(resolvedOut, pyPkgName);
  fs.mkdirSync(codeDir, { recursive: true });

  const modStems: string[] = [];
  const mergedCatalogs: SignatureCatalog[] = [];
  for (const mf of modFiles) {
    const absModPath = path.resolve(projectDir, mf.relPath);
    const rawAst = parse(mf.source);
    const needsLink =
      Boolean(mf.sidecarCatalogPath) ||
      (rawAst.uses?.length ?? 0) > 0 ||
      Object.keys(manifest.dependencies).length > 0;
    let ast: ProgramAst = rawAst;
    if (needsLink) {
      const linked = await auditAndLinkProject(mf.source, projectDir, manifest, {
        ...opts,
        entryFilePath: absModPath,
        manifestPath,
      });
      ast = linked.linkedAst;
      mergedCatalogs.push(linked.mergedCatalog);
    } else {
      mergedCatalogs.push(manifest.catalog);
    }
    const stem = path.basename(mf.relPath, ".spl");
    modStems.push(stem);
    const outFile = path.join(codeDir, `${stem}.${target}`);
    const code =
      target === "ts"
        ? transpileToTypeScript(ast, { runtimeImport: "./_spl_runtime.js" })
        : transpileToPython(ast, { runtimeImport: "._spl_runtime" });
    fs.writeFileSync(outFile, code, "utf8");
    emittedFiles.push(outFile);
  }

  const masterCatalog =
    mergedCatalogs.length > 0 ? mergeSignatureCatalogs(mergedCatalogs) : manifest.catalog;
  const runtimePath = path.join(
    codeDir,
    target === "ts" ? SPL_TS_RUNTIME_FILENAME : SPL_PY_RUNTIME_FILENAME
  );
  fs.writeFileSync(
    runtimePath,
    target === "ts" ? getSplTypeScriptRuntime(masterCatalog) : getSplPythonRuntime(masterCatalog),
    "utf8"
  );
  emittedFiles.push(runtimePath);

  if (target === "ts") {
    const barrelPath = path.join(codeDir, "index.ts");
    const barrel = [
      `export { SPL_CATALOG, configureSplHost, createDefaultSplHost, setSplHost } from "./_spl_runtime.js";`,
      `export type { SplEffectHost, SplHostConfig } from "./_spl_runtime.js";`,
      ...modStems.map((s) => `export * from "./${s}.js";`),
      "",
    ].join("\n");
    fs.writeFileSync(barrelPath, barrel, "utf8");
    emittedFiles.push(barrelPath);

    const tsCliPath = path.join(codeDir, "cli.ts");
    const tsCli = [
      `#!/usr/bin/env node`,
      `import * as pkg from "./index.js";`,
      "",
      `const RESERVED = new Set(["SPL_CATALOG", "configureSplHost", "createDefaultSplHost", "setSplHost"]);`,
      `const exportedFns = Object.entries(pkg).filter(([k, v]) => !RESERVED.has(k) && typeof v === "function") as Array<[string, (...args: unknown[]) => unknown]>;`,
      "",
      `function parseScalar(raw: string): unknown {`,
      `  try { return JSON.parse(raw); } catch { return raw; }`,
      `}`,
      "",
      `async function main(): Promise<void> {`,
      `  const proc = (globalThis as { process?: { argv?: string[]; exitCode?: number } }).process;`,
      `  const argv = (proc?.argv ?? []).slice(2);`,
      `  if (argv.includes("-h") || argv.includes("--help") || argv.includes("--list")) {`,
      `    console.log("Usage: node dist/cli.js <fn_name> [json_arg ...] [--args '[...]']");`,
      `    console.log("Exported functions: " + exportedFns.map(([k]) => k).join(", "));`,
      `    return;`,
      `  }`,
      `  let fnName = argv[0];`,
      `  let rest = argv.slice(1);`,
      `  if (!fnName || fnName.startsWith("-")) {`,
      `    if (exportedFns.length === 1) { fnName = exportedFns[0][0]; rest = argv; }`,
      `    else {`,
      `      console.log("Available functions: " + exportedFns.map(([k]) => k).join(", "));`,
      `      console.log("Usage: node dist/cli.js <fn_name> [arg1 arg2 ...]");`,
      `      return;`,
      `    }`,
      `  }`,
      `  const entry = exportedFns.find(([k]) => k === fnName);`,
      `  if (!entry) {`,
      `    console.error(\`Unknown function '\${fnName}'. Available: \${exportedFns.map(([k]) => k).join(", ")}\`);`,
      `    if (proc) proc.exitCode = 1;`,
      `    return;`,
      `  }`,
      `  const callArgs: unknown[] = [];`,
      `  for (let i = 0; i < rest.length; i++) {`,
      `    if (rest[i] === "--args" && rest[i + 1] !== undefined) {`,
      `      const parsed = JSON.parse(rest[++i]);`,
      `      if (Array.isArray(parsed)) callArgs.push(...parsed); else callArgs.push(parsed);`,
      `    } else if (rest[i] === "--arg" && rest[i + 1] !== undefined) {`,
      `      const raw = rest[++i];`,
      `      const eq = raw.indexOf("=");`,
      `      callArgs.push(parseScalar(eq === -1 ? raw : raw.slice(eq + 1)));`,
      `    } else {`,
      `      callArgs.push(parseScalar(rest[i]));`,
      `    }`,
      `  }`,
      `  const result = await entry[1](...callArgs);`,
      `  console.log(JSON.stringify(result, null, 2));`,
      `}`,
      "",
      `main().catch((err) => {`,
      `  console.error(err instanceof Error ? err.message : String(err));`,
      `  const proc = (globalThis as { process?: { exitCode?: number } }).process;`,
      `  if (proc) proc.exitCode = 1;`,
      `});`,
      "",
    ].join("\n");
    fs.writeFileSync(tsCliPath, tsCli, "utf8");
    emittedFiles.push(tsCliPath);

    const pkgJsonPath = path.join(resolvedOut, "package.json");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify(
        {
          name: pkgName,
          version: pkgVersion,
          type: "module",
          main: "./dist/index.js",
          types: "./dist/index.d.ts",
          bin: { [pkgName]: "./dist/cli.js" },
          scripts: { build: "tsc", start: "node dist/cli.js" },
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    emittedFiles.push(pkgJsonPath);

    const tsconfigPath = path.join(resolvedOut, "tsconfig.json");
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2022", "DOM"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            declaration: true,
            outDir: "dist",
            rootDir: "src",
            strict: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    emittedFiles.push(tsconfigPath);
  } else {
    const initPath = path.join(codeDir, "__init__.py");
    const initBody = [
      "from ._spl_runtime import DefaultSplHost, SPL_CATALOG, configure_spl_host, set_spl_host  # noqa: F401",
      ...modStems.map((s) => `from .${s} import *  # noqa: F401,F403`),
      "",
    ].join("\n");
    fs.writeFileSync(initPath, initBody, "utf8");
    emittedFiles.push(initPath);

    const pyMainPath = path.join(codeDir, "__main__.py");
    const pyMainBody = [
      "from __future__ import annotations",
      "import asyncio",
      "import inspect",
      "import json",
      "import sys",
      "from . import __dict__ as _pkg_ns",
      "",
      '_RESERVED = {"DefaultSplHost", "SPL_CATALOG", "configure_spl_host", "set_spl_host"}',
      "",
      "",
      "def _exported_functions() -> dict[str, object]:",
      "    return {",
      '        k: v for k, v in _pkg_ns.items()',
      '        if not k.startswith("_") and k not in _RESERVED and inspect.isfunction(v)',
      "    }",
      "",
      "",
      "def _parse_scalar(raw: str):",
      "    try:",
      "        return json.loads(raw)",
      "    except Exception:",
      "        return raw",
      "",
      "",
      "def main(argv: list[str] | None = None) -> None:",
      "    args = list(sys.argv[1:] if argv is None else argv)",
      "    fns = _exported_functions()",
      '    if any(a in ("-h", "--help", "--list") for a in args):',
      `        print("Usage: python -m ${pyPkgName} <fn_name> [--arg k=v ...] [--args '{...}']")`,
      '        print("Exported functions:", ", ".join(sorted(fns.keys())))',
      "        return",
      "    if not args or args[0].startswith(\"-\"):",
      "        if len(fns) == 1:",
      "            fn_name = next(iter(fns.keys()))",
      "            rest = args",
      "        else:",
      '            print("Available functions:", ", ".join(sorted(fns.keys())))',
      `            print("Usage: python -m ${pyPkgName} <fn_name> [--arg k=v ...]")`,
      "            return",
      "    else:",
      "        fn_name = args[0]",
      "        rest = args[1:]",
      "    if fn_name not in fns:",
      "        avail = ', '.join(sorted(fns.keys()))",
      '        print(f"Unknown function {fn_name!r}. Available: {avail}", file=sys.stderr)',
      "        sys.exit(1)",
      "    fn = fns[fn_name]",
      "    pos_args: list[object] = []",
      "    kw_args: dict[str, object] = {}",
      "    i = 0",
      "    while i < len(rest):",
      '        if rest[i] == "--args" and i + 1 < len(rest):',
      "            parsed = json.loads(rest[i + 1])",
      "            if isinstance(parsed, dict):",
      "                kw_args.update(parsed)",
      "            elif isinstance(parsed, list):",
      "                pos_args.extend(parsed)",
      "            else:",
      "                pos_args.append(parsed)",
      "            i += 2",
      '        elif rest[i] == "--arg" and i + 1 < len(rest):',
      "            raw = rest[i + 1]",
      '            if "=" in raw:',
      '                k, v = raw.split("=", 1)',
      "                kw_args[k] = _parse_scalar(v)",
      "            else:",
      "                pos_args.append(_parse_scalar(raw))",
      "            i += 2",
      "        else:",
      "            pos_args.append(_parse_scalar(rest[i]))",
      "            i += 1",
      "    if inspect.iscoroutinefunction(fn):",
      "        res = asyncio.run(fn(*pos_args, **kw_args))",
      "    else:",
      "        res = fn(*pos_args, **kw_args)",
      "    print(json.dumps(res, indent=2))",
      "",
      "",
      'if __name__ == "__main__":',
      "    main()",
      "",
    ].join("\n");
    fs.writeFileSync(pyMainPath, pyMainBody, "utf8");
    emittedFiles.push(pyMainPath);

    const pyprojectPath = path.join(resolvedOut, "pyproject.toml");
    fs.writeFileSync(
      pyprojectPath,
      [
        "[build-system]",
        'requires = ["setuptools>=68"]',
        'build-backend = "setuptools.build_meta"',
        "",
        "[project]",
        `name = ${JSON.stringify(pkgName)}`,
        `version = ${JSON.stringify(pkgVersion)}`,
        'requires-python = ">=3.10"',
        "",
        "[project.scripts]",
        `${JSON.stringify(pkgName)} = ${JSON.stringify(`${pyPkgName}.__main__:main`)}`,
        "",
      ].join("\n"),
      "utf8"
    );
    emittedFiles.push(pyprojectPath);
  }

  return { target, outDir: resolvedOut, files: emittedFiles };
}
