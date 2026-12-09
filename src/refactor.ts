import * as fs from "node:fs";
import * as path from "node:path";
import { SignatureCatalog, parseCatalogText, validateCatalogWithinCeiling } from "./catalog.js";
import { sortKeysCodePoint } from "./canonical.js";
import { CheckedFunction } from "./checker.js";
import { normalizeSplSource } from "./interpreter.js";
import { LOWER_RESERVED_IDENT_WORDS, TYPE_KEYWORD_ROOTS } from "./lark_grammar.js";
import {
  LinkedProjectCheckResult,
  ProjectAuditResult,
  linkAndCheckSource,
} from "./linker.js";
import { PackageManifest, findSidecarCatalogForSpl } from "./package.js";
import { parse } from "./parser.js";
import {
  BlockStmt,
  Expr,
  FnDecl,
  ProgramAst,
  Span,
  SplCompileError,
  SplDiagnostic,
  Stmt,
  TypeAst,
  TypeDecl,
  UseDecl,
  canonicalTypeString,
} from "./types.js";

// --- Span-Based Text Editing & Unified Diff ---

export interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface FileRefactorEdit {
  absPath: string;
  relPath: string;
  before: string;
  after: string;
  diff: string;
  created?: boolean;
}

/**
 * Applies non-overlapping character-offset edits to `source` in reverse order.
 */
export function applyTextEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.start < 0 || cur.end < cur.start || cur.end > source.length) {
      throw new Error(`Invalid text edit span [${cur.start}, ${cur.end}] for source of length ${source.length}`);
    }
    if (i > 0) {
      const prev = sorted[i - 1];
      if (cur.end > prev.start) {
        throw new Error(`Overlapping text edits: [${cur.start}, ${cur.end}] overlaps [${prev.start}, ${prev.end}]`);
      }
    }
  }
  let out = source;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}

/**
 * Generates a readable unified diff between `before` and `after` with 3 context lines.
 */
export function formatUnifiedDiff(relPath: string, before: string, after: string, contextLines = 3): string {
  if (before === after) return "";
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");

  // Standard LCS DP over lines (source files are small/medium modules)
  const n = a.length;
  const m = b.length;
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  type DiffOp = { kind: "eq" | "del" | "add"; line: string; oldLine: number; newLine: number };
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "eq", line: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "del", line: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
    } else {
      ops.push({ kind: "add", line: b[j], oldLine: i + 1, newLine: j + 1 });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", line: a[i], oldLine: i + 1, newLine: j + 1 });
    i++;
  }
  while (j < m) {
    ops.push({ kind: "add", line: b[j], oldLine: i + 1, newLine: j + 1 });
    j++;
  }

  const changeIndices: number[] = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].kind !== "eq") changeIndices.push(k);
  }
  if (changeIndices.length === 0) return "";

  const hunks: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (hunks.length > 0 && start <= hunks[hunks.length - 1][1] + 1) {
      hunks[hunks.length - 1][1] = end;
    } else {
      hunks.push([start, end]);
    }
  }

  const lines: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const [hStart, hEnd] of hunks) {
    const slice = ops.slice(hStart, hEnd + 1);
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.kind !== "add") oldCount++;
      if (op.kind !== "del") newCount++;
    }
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.kind === "add" ? "+" : op.kind === "del" ? "-" : " ";
      lines.push(`${prefix}${op.line}`);
    }
  }
  return lines.join("\n");
}

// --- Capability Helpers ---

/**
 * Checks whether a single statically-recorded capability key (e.g. `web:fetch`,
 * `fs:workspace:read`, `model:default`, `mcp:crm.get`, `env:API_KEY`) is permitted
 * by `catalog`.
 */
export function isCapabilityCoveredByCatalog(cap: string, catalog: SignatureCatalog): boolean {
  if (cap === "web:search") return Boolean(catalog.web.search.enabled);
  if (cap === "web:fetch") return Boolean(catalog.web.fetch.enabled);
  if (cap === "env:*") return !catalog.env?.allow || catalog.env.allow.length === 0;
  if (cap.startsWith("env:")) {
    const varName = cap.slice(4);
    if (!catalog.env?.allow || catalog.env.allow.length === 0) return true;
    return catalog.env.allow.includes(varName);
  }
  if (cap.startsWith("model:")) {
    return Object.prototype.hasOwnProperty.call(catalog.models, cap.slice(6));
  }
  if (cap.startsWith("decision:")) {
    return Object.prototype.hasOwnProperty.call(catalog.decisions, cap.slice(9));
  }
  if (cap.startsWith("shell:")) {
    return Object.prototype.hasOwnProperty.call(catalog.shell_profiles, cap.slice(6));
  }
  if (cap.startsWith("tool:")) {
    return Object.prototype.hasOwnProperty.call(catalog.js_tools, cap.slice(5));
  }
  if (cap.startsWith("mcp:")) {
    const rest = cap.slice(4);
    const dot = rest.indexOf(".");
    if (dot === -1) return false;
    const srv = rest.slice(0, dot);
    const tool = rest.slice(dot + 1);
    return Boolean(catalog.mcp_tools[srv]?.[tool]);
  }
  if (cap.startsWith("fs:")) {
    const parts = cap.split(":");
    if (parts.length !== 3) return false;
    const [, root, op] = parts;
    const rootCfg = catalog.fs_roots[root];
    if (!rootCfg) return false;
    if (op === "walk") {
      return (
        rootCfg.permissions.includes("walk") ||
        (rootCfg.permissions.includes("list") && rootCfg.permissions.includes("stat"))
      );
    }
    return rootCfg.permissions.includes(op as "read" | "write" | "append" | "exists" | "list" | "stat" | "walk");
  }
  return false;
}

export function findMissingCapabilities(caps: readonly string[], catalog: SignatureCatalog): string[] {
  return sortKeysCodePoint(caps.filter((c) => !isCapabilityCoveredByCatalog(c, catalog)));
}

// --- AST Traversal Helpers (Scope-Aware References) ---

const RESERVED_IDENT_SET = new Set<string>([...LOWER_RESERVED_IDENT_WORDS, "main"]);
const BUILTIN_TYPE_SET = new Set<string>([
  ...TYPE_KEYWORD_ROOTS,
  "null",
  "bool",
  "int",
  "float",
  "string",
  "json",
  "void",
]);

function collectTypeRefsInTypeAst(
  t: TypeAst,
  out: Array<{ name: string; span: Span }>,
  boundTypeParams?: Set<string>
): void {
  switch (t.kind) {
    case "t_prim":
    case "t_str_lit":
      return;
    case "t_named":
      if (!boundTypeParams?.has(t.name)) {
        out.push({ name: t.name, span: t.span });
      }
      if (t.typeArgs) {
        for (const arg of t.typeArgs) collectTypeRefsInTypeAst(arg, out, boundTypeParams);
      }
      return;
    case "t_list":
      collectTypeRefsInTypeAst(t.elem, out, boundTypeParams);
      return;
    case "t_map":
      collectTypeRefsInTypeAst(t.value, out, boundTypeParams);
      return;
    case "t_nullable":
      collectTypeRefsInTypeAst(t.inner, out, boundTypeParams);
      return;
    case "t_union":
      for (const m of t.members) collectTypeRefsInTypeAst(m, out, boundTypeParams);
      return;
    case "t_record":
      for (const f of t.fields) collectTypeRefsInTypeAst(f.type, out, boundTypeParams);
      return;
  }
}

interface RefCollections {
  fnCalls: Array<{ name: string; span: Span }>;
  typeRefs: Array<{ name: string; span: Span }>;
  freeVars: Array<{ name: string; span: Span }>;
}

function walkExprRefs(
  expr: Expr,
  shadowed: Set<string>,
  out: RefCollections,
  boundTypeParams?: Set<string>
): void {
  switch (expr.kind) {
    case "lit_null":
    case "lit_bool":
    case "lit_int":
    case "lit_float":
    case "lit_string":
      return;
    case "template_str":
      for (const p of expr.parts) {
        if (p.kind === "expr") walkExprRefs(p.expr, shadowed, out, boundTypeParams);
      }
      return;
    case "list_lit":
      for (const it of expr.items) walkExprRefs(it, shadowed, out, boundTypeParams);
      return;
    case "typed_empty_list":
      collectTypeRefsInTypeAst(expr.elemTypeAst, out.typeRefs, boundTypeParams);
      return;
    case "typed_empty_map":
      collectTypeRefsInTypeAst(expr.valueTypeAst, out.typeRefs, boundTypeParams);
      return;
    case "record_lit":
      for (const e of expr.entries) {
        if (e.kind === "spread") walkExprRefs(e.expr, shadowed, out, boundTypeParams);
        else walkExprRefs(e.value, shadowed, out, boundTypeParams);
      }
      return;
    case "var_ref":
      if (!shadowed.has(expr.name)) {
        out.freeVars.push({ name: expr.name, span: expr.span });
      }
      return;
    case "unary":
      walkExprRefs(expr.operand, shadowed, out, boundTypeParams);
      return;
    case "binary":
      walkExprRefs(expr.left, shadowed, out, boundTypeParams);
      walkExprRefs(expr.right, shadowed, out, boundTypeParams);
      return;
    case "range":
      walkExprRefs(expr.start, shadowed, out, boundTypeParams);
      walkExprRefs(expr.end, shadowed, out, boundTypeParams);
      return;
    case "await":
    case "try_opt":
      walkExprRefs(expr.expr, shadowed, out, boundTypeParams);
      return;
    case "cast":
    case "type_check":
      walkExprRefs(expr.expr, shadowed, out, boundTypeParams);
      collectTypeRefsInTypeAst(expr.targetTypeAst, out.typeRefs, boundTypeParams);
      return;
    case "lambda": {
      const inner = new Set(shadowed);
      for (const p of expr.params) {
        inner.add(p.name);
        if (p.typeAst) collectTypeRefsInTypeAst(p.typeAst, out.typeRefs, boundTypeParams);
      }
      walkExprRefs(expr.body, inner, out, boundTypeParams);
      return;
    }
    case "prop_access":
      walkExprRefs(expr.object, shadowed, out, boundTypeParams);
      return;
    case "index_access":
      walkExprRefs(expr.object, shadowed, out, boundTypeParams);
      walkExprRefs(expr.index, shadowed, out, boundTypeParams);
      return;
    case "call":
      if (expr.callee.kind === "var_ref") {
        if (!shadowed.has(expr.callee.name) && !RESERVED_IDENT_SET.has(expr.callee.name)) {
          out.fnCalls.push({ name: expr.callee.name, span: expr.callee.span });
        }
      } else {
        walkExprRefs(expr.callee, shadowed, out, boundTypeParams);
      }
      if (expr.typeArgs) {
        for (const ta of expr.typeArgs) collectTypeRefsInTypeAst(ta, out.typeRefs, boundTypeParams);
      }
      for (const a of expr.args) walkExprRefs(a, shadowed, out, boundTypeParams);
      return;
    case "eff_ask":
      collectTypeRefsInTypeAst(expr.typeAst, out.typeRefs, boundTypeParams);
      for (const a of expr.args) walkExprRefs(a, shadowed, out, boundTypeParams);
      return;
    case "eff_decide":
    case "eff_web_search":
    case "eff_web_fetch":
    case "eff_fs":
    case "eff_shell":
      for (const a of expr.args) walkExprRefs(a, shadowed, out, boundTypeParams);
      return;
    case "eff_js_tool":
    case "eff_mcp_tool":
      walkExprRefs(expr.arg, shadowed, out, boundTypeParams);
      return;
  }
}

function walkBlockRefs(
  block: BlockStmt,
  parentShadowed: Set<string>,
  out: RefCollections,
  boundTypeParams?: Set<string>
): void {
  const shadowed = new Set(parentShadowed);
  for (const st of block.stmts) {
    walkStmtRefs(st, shadowed, out, boundTypeParams);
  }
}

function walkStmtRefs(
  stmt: Stmt,
  shadowed: Set<string>,
  out: RefCollections,
  boundTypeParams?: Set<string>
): void {
  switch (stmt.kind) {
    case "let":
      if (stmt.typeAst) collectTypeRefsInTypeAst(stmt.typeAst, out.typeRefs, boundTypeParams);
      walkExprRefs(stmt.init, shadowed, out, boundTypeParams);
      shadowed.add(stmt.name);
      return;
    case "assign":
      if (!shadowed.has(stmt.target.root)) {
        out.freeVars.push({ name: stmt.target.root, span: stmt.target.span });
      }
      for (const seg of stmt.target.segments) {
        if (seg.kind === "index") walkExprRefs(seg.index, shadowed, out, boundTypeParams);
      }
      walkExprRefs(stmt.value, shadowed, out, boundTypeParams);
      return;
    case "if":
      walkExprRefs(stmt.cond, shadowed, out, boundTypeParams);
      walkBlockRefs(stmt.thenBlock, shadowed, out, boundTypeParams);
      if (stmt.elseBranch) {
        if (stmt.elseBranch.kind === "block") walkBlockRefs(stmt.elseBranch, shadowed, out, boundTypeParams);
        else walkStmtRefs(stmt.elseBranch, shadowed, out, boundTypeParams);
      }
      return;
    case "switch":
      walkExprRefs(stmt.discriminant, shadowed, out, boundTypeParams);
      for (const sc of stmt.cases) walkBlockRefs(sc.body, shadowed, out, boundTypeParams);
      if (stmt.defaultBlock) walkBlockRefs(stmt.defaultBlock, shadowed, out, boundTypeParams);
      return;
    case "while":
      walkExprRefs(stmt.cond, shadowed, out, boundTypeParams);
      walkBlockRefs(stmt.body, shadowed, out, boundTypeParams);
      return;
    case "loop":
      walkBlockRefs(stmt.body, shadowed, out, boundTypeParams);
      return;
    case "for": {
      walkExprRefs(stmt.iterable, shadowed, out, boundTypeParams);
      const inner = new Set(shadowed);
      inner.add(stmt.itemName);
      walkBlockRefs(stmt.body, inner, out, boundTypeParams);
      return;
    }
    case "try": {
      walkBlockRefs(stmt.tryBlock, shadowed, out, boundTypeParams);
      const catchShadow = new Set(shadowed);
      catchShadow.add(stmt.errName);
      walkBlockRefs(stmt.catchBlock, catchShadow, out, boundTypeParams);
      return;
    }
    case "return":
      if (stmt.value) walkExprRefs(stmt.value, shadowed, out, boundTypeParams);
      return;
    case "break":
    case "continue":
      return;
    case "expr_stmt":
      walkExprRefs(stmt.expr, shadowed, out, boundTypeParams);
      return;
  }
}

function collectFnRefs(fn: FnDecl): RefCollections {
  const out: RefCollections = { fnCalls: [], typeRefs: [], freeVars: [] };
  const shadowed = new Set<string>();
  const boundTypeParams = fn.typeParams?.length ? new Set(fn.typeParams) : undefined;
  for (const p of fn.params) {
    shadowed.add(p.name);
    collectTypeRefsInTypeAst(p.typeAst, out.typeRefs, boundTypeParams);
  }
  collectTypeRefsInTypeAst(fn.retTypeAst, out.typeRefs, boundTypeParams);
  walkBlockRefs(fn.body, shadowed, out, boundTypeParams);
  return out;
}

function collectProgramRefs(ast: ProgramAst): RefCollections {
  const out: RefCollections = { fnCalls: [], typeRefs: [], freeVars: [] };
  for (const td of ast.types) {
    const boundTypeParams = td.typeParams?.length ? new Set(td.typeParams) : undefined;
    collectTypeRefsInTypeAst(td.typeAst, out.typeRefs, boundTypeParams);
  }
  const empty = new Set<string>();
  for (const inp of ast.inputs) {
    collectTypeRefsInTypeAst(inp.typeAst, out.typeRefs);
    if (inp.defaultExpr) walkExprRefs(inp.defaultExpr, empty, out);
  }
  for (const st of ast.states) {
    collectTypeRefsInTypeAst(st.typeAst, out.typeRefs);
    walkExprRefs(st.initExpr, empty, out);
  }
  for (const fn of ast.functions) {
    const r = collectFnRefs(fn);
    out.fnCalls.push(...r.fnCalls);
    out.typeRefs.push(...r.typeRefs);
    out.freeVars.push(...r.freeVars);
  }
  if (ast.topStmts.length > 0) {
    const topShadow = new Set<string>();
    for (const st of ast.topStmts) {
      walkStmtRefs(st, topShadow, out);
    }
  }
  return out;
}

export function formatFnSignatureCanonical(cfn: CheckedFunction): string {
  const pubPrefix = cfn.isPub ? "pub " : "";
  const asyncPrefix = cfn.isAsync ? "async " : "";
  const params = cfn.params.map((p) => `${p.name}: ${canonicalTypeString(p.type)}`).join(", ");
  return `${pubPrefix}${asyncPrefix}fn ${cfn.name}(${params}) -> ${canonicalTypeString(cfn.retType)}`;
}

export function formatFnTypeSignatureForMatch(cfn: CheckedFunction): string {
  const pubPrefix = cfn.isPub ? "pub " : "";
  const asyncPrefix = cfn.isAsync ? "async " : "";
  const params = cfn.params.map((p) => canonicalTypeString(p.type)).join(", ");
  return `${pubPrefix}${asyncPrefix}fn ${cfn.name}(${params}) -> ${canonicalTypeString(cfn.retType)}`;
}

function formatTypeAstInline(t: TypeAst): string {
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
        ? `${t.name}[${t.typeArgs.map(formatTypeAstInline).join(", ")}]`
        : t.name;
    case "t_str_lit":
      return JSON.stringify(t.value);
    case "t_list":
      return `List[${formatTypeAstInline(t.elem)}]`;
    case "t_map":
      return `Map[Str, ${formatTypeAstInline(t.value)}]`;
    case "t_nullable":
      return `${formatTypeAstInline(t.inner)}?`;
    case "t_union":
      return t.members.map(formatTypeAstInline).join(" | ");
    case "t_record":
      return `{ ${t.fields.map((f) => `${f.name}${f.optional ? "?" : ""}: ${formatTypeAstInline(f.type)}`).join(", ")} }`;
  }
}

export function formatFnDeclHeader(fn: FnDecl): string {
  const pubPrefix = fn.isPub ? "pub " : "";
  const asyncPrefix = fn.isAsync ? "async " : "";
  const tpSuffix = fn.typeParams?.length ? `[${fn.typeParams.join(", ")}]` : "";
  const params = fn.params.map((p) => `${p.name}: ${formatTypeAstInline(p.typeAst)}`).join(", ");
  return `${pubPrefix}${asyncPrefix}fn ${fn.name}${tpSuffix}(${params}) -> ${formatTypeAstInline(fn.retTypeAst)}`;
}

// --- Host-Side Package Symbol, Call, Type & Capability Graph ---

export interface FnGraphNode {
  name: string;
  fileAbsPath: string;
  fileRelPath: string;
  isPub: boolean;
  isAsync: boolean;
  span: Span;
  nameSpan?: Span;
  decl: FnDecl;
  calls: string[];
  usesTypes: string[];
  freeVars: string[];
  checked?: CheckedFunction;
  capabilities: string[];
}

export interface TypeGraphNode {
  name: string;
  fileAbsPath: string;
  fileRelPath: string;
  isPub: boolean;
  span: Span;
  nameSpan?: Span;
  decl: TypeDecl;
  usesTypes: string[];
}

export interface FileGraphNode {
  absPath: string;
  relPath: string;
  stem: string;
  moduleName: string;
  source: string;
  ast: ProgramAst;
  sidecarCatalogPath?: string;
  effectiveCatalog: SignatureCatalog;
  functions: Map<string, FnGraphNode>;
  types: Map<string, TypeGraphNode>;
  uses: UseDecl[];
  linkedCheck?: LinkedProjectCheckResult;
}

export interface PackageRefactorGraph {
  projectDir: string;
  manifestPath?: string;
  manifest: PackageManifest;
  hostCatalog: SignatureCatalog;
  audit: ProjectAuditResult;
  directDeps: string[];
  files: Map<string, FileGraphNode>;
  filesByModuleName: Map<string, FileGraphNode>;
}

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "dependencies", "packages", ".spl-cache"]);

function discoverPackageSplFiles(projectDir: string, extraFiles: string[] = []): string[] {
  const absRoot = path.resolve(projectDir);
  const found = new Set<string>();

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".spl")) {
        found.add(path.resolve(full));
      }
    }
  }

  walk(absRoot);
  for (const ef of extraFiles) {
    if (ef && fs.existsSync(ef) && ef.endsWith(".spl")) {
      found.add(path.resolve(ef));
    }
  }
  return Array.from(found).sort();
}

export interface BuildRefactorGraphOptions {
  projectDir: string;
  manifest: PackageManifest;
  manifestPath?: string;
  audit: ProjectAuditResult;
  directDeps: string[];
  extraFiles?: string[];
  sourceOverrides?: Map<string, string>;
}

/**
 * Resolves the effective SignatureCatalog for a single `.spl` file, enforcing the
 * master ceiling when a `<stem>.toml` sidecar is present.
 */
export function resolveEffectiveCatalogForFile(
  fileAbsPath: string,
  manifest: PackageManifest,
  manifestPath?: string,
  explicitCatalogPath?: string
): { catalog: SignatureCatalog; sidecarPath?: string } {
  const hostCatalog = manifest.catalog;
  const sidecarPath = explicitCatalogPath
    ? path.resolve(explicitCatalogPath)
    : findSidecarCatalogForSpl(fileAbsPath, manifestPath);
  if (sidecarPath && fs.existsSync(sidecarPath)) {
    const subCat = parseCatalogText(fs.readFileSync(sidecarPath, "utf8"), sidecarPath);
    validateCatalogWithinCeiling(path.basename(sidecarPath), subCat, hostCatalog);
    return { catalog: subCat, sidecarPath };
  }
  return { catalog: hostCatalog };
}

/**
 * Builds the coarse package Symbol, Call, Type & Capability Graph for refactoring.
 */
export function buildPackageRefactorGraph(opts: BuildRefactorGraphOptions): PackageRefactorGraph {
  const absRoot = path.resolve(opts.projectDir);
  const splFiles = discoverPackageSplFiles(absRoot, opts.extraFiles);
  const files = new Map<string, FileGraphNode>();
  const filesByModuleName = new Map<string, FileGraphNode>();

  for (const absPath of splFiles) {
    const raw = opts.sourceOverrides?.get(absPath) ?? fs.readFileSync(absPath, "utf8");
    const source = normalizeSplSource(raw);
    const ast = parse(source);
    const relPath = path.relative(absRoot, absPath).replace(/\\/g, "/");
    const stem = path.basename(absPath, ".spl");
    const moduleName = ast.moduleName ?? stem;

    const { catalog: effectiveCatalog, sidecarPath } = resolveEffectiveCatalogForFile(
      absPath,
      opts.manifest,
      opts.manifestPath
    );

    const functions = new Map<string, FnGraphNode>();
    for (const fn of ast.functions) {
      const refs = collectFnRefs(fn);
      functions.set(fn.name, {
        name: fn.name,
        fileAbsPath: absPath,
        fileRelPath: relPath,
        isPub: Boolean(fn.isPub),
        isAsync: Boolean(fn.isAsync),
        span: fn.span,
        nameSpan: fn.nameSpan,
        decl: fn,
        calls: Array.from(new Set(refs.fnCalls.map((c) => c.name))),
        usesTypes: Array.from(new Set(refs.typeRefs.map((t) => t.name))),
        freeVars: Array.from(new Set(refs.freeVars.map((v) => v.name))),
        capabilities: [],
      });
    }

    const types = new Map<string, TypeGraphNode>();
    for (const td of ast.types) {
      const tref: Array<{ name: string; span: Span }> = [];
      collectTypeRefsInTypeAst(td.typeAst, tref);
      types.set(td.name, {
        name: td.name,
        fileAbsPath: absPath,
        fileRelPath: relPath,
        isPub: Boolean(td.isPub),
        span: td.span,
        nameSpan: td.nameSpan,
        decl: td,
        usesTypes: Array.from(new Set(tref.map((t) => t.name))),
      });
    }

    // Attempt static link+check to populate per-function CheckedFunction + capabilities
    let linkedCheck: LinkedProjectCheckResult | undefined;
    try {
      const isLibrarySnippet =
        ast.moduleName === undefined &&
        ast.topStmts.length === 0 &&
        ast.functions.length > 0 &&
        !ast.functions.some((f) => f.name === "main");
      const checkSrc = isLibrarySnippet ? `module ${stem};\n${source}` : source;
      linkedCheck = linkAndCheckSource(checkSrc, opts.manifest.catalog, opts.audit, opts.directDeps, {
        projectDir: absRoot,
        rootManifest: opts.manifest,
        entryFilePath: absPath,
        manifestPath: opts.manifestPath,
        sourceOverrides: opts.sourceOverrides,
      });
      const checkedByName = new Map(linkedCheck.checked.functions.map((f) => [f.name, f]));
      for (const [fnName, fnNode] of functions.entries()) {
        const cfn = checkedByName.get(fnName);
        if (cfn) {
          fnNode.checked = cfn;
          fnNode.capabilities = [...(cfn.capabilities ?? [])];
        }
      }
    } catch {
      // Leave checked undefined if this unrelated sibling doesn't compile standalone;
      // target-file and caller verification will surface real errors directly.
    }

    const node: FileGraphNode = {
      absPath,
      relPath,
      stem,
      moduleName,
      source,
      ast,
      sidecarCatalogPath: sidecarPath,
      effectiveCatalog,
      functions,
      types,
      uses: ast.uses ?? [],
      linkedCheck,
    };

    files.set(absPath, node);
    if (!filesByModuleName.has(moduleName)) filesByModuleName.set(moduleName, node);
    if (!filesByModuleName.has(stem)) filesByModuleName.set(stem, node);
  }

  return {
    projectDir: absRoot,
    manifestPath: opts.manifestPath,
    manifest: opts.manifest,
    hostCatalog: opts.manifest.catalog,
    audit: opts.audit,
    directDeps: opts.directDeps,
    files,
    filesByModuleName,
  };
}

function fileMatchesSelfTarget(file: FileGraphNode, targetSubmod: string): boolean {
  return file.moduleName === targetSubmod || file.stem === targetSubmod;
}

/**
 * Checks a file source (with optional in-memory overrides for other package files)
 * via `linkAndCheckSource`, wrapping library snippets without `module ...;` cleanly.
 */
function verifyFileSourceWithOverrides(
  fileAbsPath: string,
  source: string,
  graph: PackageRefactorGraph,
  sourceOverrides: Map<string, string>,
  entryCatalogPath?: string
): LinkedProjectCheckResult {
  const normalized = normalizeSplSource(source);
  const ast = parse(normalized);
  const stem = path.basename(fileAbsPath, ".spl");
  const isLibrarySnippet =
    ast.moduleName === undefined &&
    ast.topStmts.length === 0 &&
    ast.functions.length > 0 &&
    !ast.functions.some((f) => f.name === "main");
  const checkSrc = isLibrarySnippet ? `module ${stem};\n${normalized}` : normalized;
  return linkAndCheckSource(checkSrc, graph.hostCatalog, graph.audit, graph.directDeps, {
    projectDir: graph.projectDir,
    rootManifest: graph.manifest,
    entryFilePath: fileAbsPath,
    manifestPath: graph.manifestPath,
    entryCatalogPath,
    sourceOverrides,
  });
}

// --- Deterministic Refactor 1: Rename Symbol Across Package ---

export interface RenameSymbolResult {
  kind: "fn" | "type";
  oldName: string;
  newName: string;
  edits: FileRefactorEdit[];
}

export function renameSymbolInPackage(
  graph: PackageRefactorGraph,
  targetFilePath: string,
  oldName: string,
  newName: string
): RenameSymbolResult {
  const absTarget = path.resolve(targetFilePath);
  const targetFile = graph.files.get(absTarget);
  if (!targetFile) {
    throw new Error(`Target file '${targetFilePath}' not found in package '${graph.projectDir}'`);
  }
  if (oldName === newName) {
    throw new Error(`New name '${newName}' is identical to '${oldName}'`);
  }

  const fnNode = targetFile.functions.get(oldName);
  const typeNode = targetFile.types.get(oldName);
  if (!fnNode && !typeNode) {
    throw new Error(`Symbol '${oldName}' not found as a function or type in '${targetFile.relPath}'`);
  }
  const kind: "fn" | "type" = fnNode ? "fn" : "type";

  // Validate identifier syntax & reserved words
  if (kind === "fn") {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(newName) || RESERVED_IDENT_SET.has(newName)) {
      throw new Error(`Invalid function name '${newName}' (must be a valid non-reserved SPL identifier)`);
    }
    if (oldName === "main") {
      throw new Error(`Cannot rename entry point function 'main'`);
    }
    if (
      targetFile.functions.has(newName) ||
      targetFile.ast.inputs.some((i) => i.name === newName) ||
      targetFile.ast.states.some((s) => s.name === newName) ||
      targetFile.uses.some((u) => (u.items ?? []).includes(newName))
    ) {
      throw new Error(`Name collision: '${newName}' already exists in '${targetFile.relPath}'`);
    }
  } else {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || BUILTIN_TYPE_SET.has(newName)) {
      throw new Error(`Invalid type name '${newName}' (must be a valid non-builtin SPL type identifier)`);
    }
    if (
      targetFile.types.has(newName) ||
      targetFile.uses.some((u) => (u.items ?? []).includes(newName))
    ) {
      throw new Error(`Name collision: type '${newName}' already exists in '${targetFile.relPath}'`);
    }
  }

  const pendingSources = new Map<string, string>();
  const editsByFile = new Map<string, TextEdit[]>();
  const addEdit = (absPath: string, edit: TextEdit) => {
    const arr = editsByFile.get(absPath) ?? [];
    arr.push(edit);
    editsByFile.set(absPath, arr);
  };

  // 1. Edits inside defining file
  const declNameSpan = kind === "fn" ? fnNode!.nameSpan : typeNode!.nameSpan;
  if (!declNameSpan) {
    throw new Error(`Missing declaration name span for '${oldName}' in '${targetFile.relPath}'`);
  }
  addEdit(absTarget, { start: declNameSpan.offset, end: declNameSpan.endOffset, replacement: newName });

  const targetRefs = collectProgramRefs(targetFile.ast);
  if (kind === "fn") {
    for (const c of targetRefs.fnCalls) {
      if (c.name === oldName) {
        addEdit(absTarget, { start: c.span.offset, end: c.span.endOffset, replacement: newName });
      }
    }
  } else {
    for (const tr of targetRefs.typeRefs) {
      if (tr.name === oldName) {
        addEdit(absTarget, { start: tr.span.offset, end: tr.span.endOffset, replacement: newName });
      }
    }
  }

  // 2. Edits across importing sibling files in the same package (when `pub`)
  const isPub = kind === "fn" ? fnNode!.isPub : typeNode!.isPub;
  if (isPub) {
    for (const [otherAbs, otherFile] of graph.files.entries()) {
      if (otherAbs === absTarget) continue;
      let importsOld = false;
      for (const u of otherFile.uses) {
        if (u.modulePath[0] !== "self" || u.modulePath.length < 2) continue;
        if (!fileMatchesSelfTarget(targetFile, u.modulePath[1])) continue;
        const items = u.items ?? [];
        const itemSpans = u.itemSpans ?? [];
        for (let idx = 0; idx < items.length; idx++) {
          if (items[idx] === oldName) {
            importsOld = true;
            const sp = itemSpans[idx];
            if (!sp) {
              throw new Error(`Missing import item span for '${oldName}' in '${otherFile.relPath}'`);
            }
            addEdit(otherAbs, { start: sp.offset, end: sp.endOffset, replacement: newName });
          }
        }
      }

      if (!importsOld) continue;

      // Guard against collision in importing file
      if (
        (kind === "fn" &&
          (otherFile.functions.has(newName) ||
            otherFile.ast.inputs.some((i) => i.name === newName) ||
            otherFile.ast.states.some((s) => s.name === newName))) ||
        (kind === "type" && otherFile.types.has(newName))
      ) {
        throw new Error(`Name collision: '${newName}' is already declared in importing file '${otherFile.relPath}'`);
      }

      const otherRefs = collectProgramRefs(otherFile.ast);
      if (kind === "fn") {
        for (const c of otherRefs.fnCalls) {
          if (c.name === oldName) {
            addEdit(otherAbs, { start: c.span.offset, end: c.span.endOffset, replacement: newName });
          }
        }
      } else {
        for (const tr of otherRefs.typeRefs) {
          if (tr.name === oldName) {
            addEdit(otherAbs, { start: tr.span.offset, end: tr.span.endOffset, replacement: newName });
          }
        }
      }
    }
  }

  // 3. Apply edits in memory & verify every affected file compiles cleanly
  const fileEdits: FileRefactorEdit[] = [];
  for (const [absPath, edits] of editsByFile.entries()) {
    const fNode = graph.files.get(absPath)!;
    const after = applyTextEdits(fNode.source, edits);
    pendingSources.set(absPath, after);
    fileEdits.push({
      absPath,
      relPath: fNode.relPath,
      before: fNode.source,
      after,
      diff: formatUnifiedDiff(fNode.relPath, fNode.source, after),
    });
  }

  for (const fe of fileEdits) {
    verifyFileSourceWithOverrides(fe.absPath, fe.after, graph, pendingSources);
  }

  return { kind, oldName, newName, edits: fileEdits };
}

// --- Use-Declaration Manipulation Helpers (for Move) ---

function formatUseDeclLine(modulePath: string[], items: string[]): string {
  const uniq = Array.from(new Set(items));
  if (uniq.length === 1) {
    return `use ${modulePath.join("::")}::{ ${uniq[0]} };`;
  }
  return `use ${modulePath.join("::")}::{ ${uniq.join(", ")} };`;
}

function insertUseStatementsIntoSource(source: string, ast: ProgramAst, newUseLines: string[]): string {
  if (newUseLines.length === 0) return source;
  const block = newUseLines.join("\n");

  // Insert right after last existing `use` declaration
  if (ast.uses && ast.uses.length > 0) {
    const lastUse = ast.uses[ast.uses.length - 1];
    const insertPos = lastUse.span.endOffset;
    return source.slice(0, insertPos) + "\n" + block + source.slice(insertPos);
  }

  // Otherwise right after `module <name>;` if present
  const modMatch = /^[ \t]*module[ \t]+[A-Za-z_][A-Za-z0-9_]*[ \t]*;[ \t]*\r?\n?/m.exec(source);
  if (modMatch) {
    const insertPos = modMatch.index + modMatch[0].length;
    const needsLeadBlank = !source.slice(insertPos).startsWith("\n");
    return (
      source.slice(0, insertPos) +
      "\n" +
      block +
      (needsLeadBlank ? "\n\n" : "\n") +
      source.slice(insertPos).replace(/^\n+/, "")
    );
  }

  // Otherwise at the very top of the file
  return `${block}\n\n${source.replace(/^\n+/, "")}`;
}

function addItemsToSelfModuleUse(
  source: string,
  ast: ProgramAst,
  targetModPath: string[],
  itemsToAdd: string[]
): string {
  if (itemsToAdd.length === 0) return source;
  const key = targetModPath.join("::");
  const existing = (ast.uses ?? []).find((u) => u.modulePath.join("::") === key);
  if (existing && existing.items) {
    const merged = Array.from(new Set([...existing.items, ...itemsToAdd]));
    const replacement = formatUseDeclLine(existing.modulePath, merged);
    return applyTextEdits(source, [{ start: existing.span.offset, end: existing.span.endOffset, replacement }]);
  }
  return insertUseStatementsIntoSource(source, ast, [formatUseDeclLine(targetModPath, itemsToAdd)]);
}

function removeItemFromSelfUse(
  source: string,
  ast: ProgramAst,
  srcFile: FileGraphNode,
  symbolName: string
): { source: string; removed: boolean } {
  const edits: TextEdit[] = [];
  let removed = false;
  for (const u of ast.uses ?? []) {
    if (u.modulePath[0] !== "self" || u.modulePath.length < 2) continue;
    if (!fileMatchesSelfTarget(srcFile, u.modulePath[1])) continue;
    const items = u.items ?? [];
    if (!items.includes(symbolName)) continue;
    removed = true;
    const remaining = items.filter((x) => x !== symbolName);
    if (remaining.length === 0) {
      let start = u.span.offset;
      let end = u.span.endOffset;
      while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
      if (source[end] === "\n") end++;
      edits.push({ start, end, replacement: "" });
    } else {
      edits.push({
        start: u.span.offset,
        end: u.span.endOffset,
        replacement: formatUseDeclLine(u.modulePath, remaining),
      });
    }
  }
  return { source: applyTextEdits(source, edits), removed };
}

function removeDeclSpanCleanly(source: string, span: Span): string {
  let start = span.offset;
  let end = span.endOffset;
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
  while (end < source.length && (source[end] === " " || source[end] === "\t")) end++;
  if (source[end] === "\n") end++;
  // Collapse double blank lines left behind
  while (start > 1 && source[start - 1] === "\n" && source[start - 2] === "\n" && source[end] === "\n") {
    end++;
  }
  return (source.slice(0, start) + source.slice(end)).replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// --- Deterministic Refactor 2: Move Function Between Sibling Modules ---

export interface MoveFunctionResult {
  fnName: string;
  fromRelPath: string;
  toRelPath: string;
  usedCapabilities: string[];
  edits: FileRefactorEdit[];
}

export function moveFunctionInPackage(
  graph: PackageRefactorGraph,
  srcFilePath: string,
  fnName: string,
  dstFilePath: string
): MoveFunctionResult {
  const absSrc = path.resolve(srcFilePath);
  const absDst = path.resolve(dstFilePath);
  if (absSrc === absDst) {
    throw new Error(`Source and destination files are the same ('${srcFilePath}')`);
  }
  const srcFile = graph.files.get(absSrc);
  if (!srcFile) {
    throw new Error(`Source file '${srcFilePath}' not found in package '${graph.projectDir}'`);
  }
  if (fnName === "main") {
    throw new Error(`Cannot move entry point function 'main'`);
  }
  const fnNode = srcFile.functions.get(fnName);
  if (!fnNode) {
    throw new Error(`Function '${fnName}' not found in '${srcFile.relPath}'`);
  }

  // Ensure baseline checked so we have accurate per-function capabilities
  if (!fnNode.checked) {
    const check = verifyFileSourceWithOverrides(absSrc, srcFile.source, graph, new Map());
    const cfn = check.checked.functions.find((f) => f.name === fnName);
    if (cfn) {
      fnNode.checked = cfn;
      fnNode.capabilities = [...(cfn.capabilities ?? [])];
    }
  }

  const dstRelPath = path.relative(graph.projectDir, absDst).replace(/\\/g, "/");
  const dstStem = path.basename(absDst, ".spl");
  const existingDst = graph.files.get(absDst);
  const dstCreated = !existingDst;
  const dstSourceBefore = existingDst ? existingDst.source : `module ${dstStem};\n`;
  const dstAstBefore = existingDst ? existingDst.ast : parse(dstSourceBefore);
  const dstModName = dstAstBefore.moduleName ?? dstStem;

  if (existingDst && existingDst.functions.has(fnName)) {
    throw new Error(`Destination '${dstRelPath}' already defines a function named '${fnName}'`);
  }
  if ((dstAstBefore.uses ?? []).some((u) => (u.items ?? []).includes(fnName))) {
    throw new Error(`Destination '${dstRelPath}' already imports a symbol named '${fnName}'`);
  }

  // 1. Check capabilities against destination sidecar & master ceiling
  const usedCaps = [...fnNode.capabilities];
  const { catalog: dstCatalog, sidecarPath: dstSidecarPath } = resolveEffectiveCatalogForFile(
    absDst,
    graph.manifest,
    graph.manifestPath
  );
  const missingInMaster = findMissingCapabilities(usedCaps, graph.hostCatalog);
  if (missingInMaster.length > 0) {
    throw new Error(
      `Cannot move '${fnName}' to '${dstRelPath}': master catalog ceiling does not grant required capabilities: ${missingInMaster.join(", ")}`
    );
  }
  const missingInDst = findMissingCapabilities(usedCaps, dstCatalog);
  if (missingInDst.length > 0) {
    const targetLabel = dstSidecarPath ? path.relative(graph.projectDir, dstSidecarPath) : dstRelPath;
    throw new Error(
      `Cannot move '${fnName}' to '${dstRelPath}': destination capability catalog '${targetLabel}' is missing required capabilities: ${missingInDst.join(", ")}. Add them to '${targetLabel}' first.`
    );
  }

  // 2. Check references from `fnName` to symbols inside `srcFile`
  const srcInputNames = new Set(srcFile.ast.inputs.map((i) => i.name));
  const srcStateNames = new Set(srcFile.ast.states.map((s) => s.name));
  for (const v of fnNode.freeVars) {
    if (srcInputNames.has(v) || srcStateNames.has(v)) {
      throw new Error(
        `Cannot move '${fnName}': it references module-local input/state '${v}' in '${srcFile.relPath}'`
      );
    }
  }

  const neededFromSrc: string[] = [];
  const privateBlockers: string[] = [];
  for (const callee of fnNode.calls) {
    if (callee === fnName) continue;
    const localCallee = srcFile.functions.get(callee);
    if (localCallee) {
      if (localCallee.isPub) neededFromSrc.push(callee);
      else privateBlockers.push(`fn ${callee}`);
    }
  }
  for (const tName of fnNode.usesTypes) {
    const localType = srcFile.types.get(tName);
    if (localType) {
      if (localType.isPub) neededFromSrc.push(tName);
      else privateBlockers.push(`type ${tName}`);
    }
  }
  if (privateBlockers.length > 0) {
    throw new Error(
      `Cannot move '${fnName}' to '${dstRelPath}': it depends on private declarations in '${srcFile.relPath}' (${privateBlockers.join(", ")}). Mark them 'pub' or move them first.`
    );
  }

  // External / sibling imports from `srcFile` that `fnName` uses -> propagate to `dstFile`
  const referencedSymbols = new Set<string>([...fnNode.calls, ...fnNode.usesTypes]);
  const importsToPropagate = new Map<string, { modulePath: string[]; items: string[] }>();
  for (const u of srcFile.uses) {
    const usedItems = (u.items ?? []).filter((it) => referencedSymbols.has(it));
    if (usedItems.length === 0) continue;
    // Don't self-import dst from itself!
    if (u.modulePath[0] === "self" && u.modulePath[1] && (u.modulePath[1] === dstModName || u.modulePath[1] === dstStem)) {
      continue;
    }
    const key = u.modulePath.join("::");
    const entry = importsToPropagate.get(key) ?? { modulePath: u.modulePath, items: [] };
    for (const it of usedItems) {
      if (!entry.items.includes(it)) entry.items.push(it);
    }
    importsToPropagate.set(key, entry);
  }
  if (neededFromSrc.length > 0) {
    const srcPath = ["self", srcFile.moduleName];
    const key = srcPath.join("::");
    const entry = importsToPropagate.get(key) ?? { modulePath: srcPath, items: [] };
    for (const sym of neededFromSrc) {
      if (!entry.items.includes(sym)) entry.items.push(sym);
    }
    importsToPropagate.set(key, entry);
  }

  // 3. Determine whether `srcFile` still calls `fnName` from remaining functions / topStmts
  let srcStillCallsMoved = false;
  for (const [otherFnName, otherFn] of srcFile.functions.entries()) {
    if (otherFnName === fnName) continue;
    if (otherFn.calls.includes(fnName)) {
      srcStillCallsMoved = true;
      break;
    }
  }
  if (!srcStillCallsMoved && srcFile.ast.topStmts.length > 0) {
    const topRefs: RefCollections = { fnCalls: [], typeRefs: [], freeVars: [] };
    const topShadow = new Set<string>();
    for (const st of srcFile.ast.topStmts) walkStmtRefs(st, topShadow, topRefs);
    if (topRefs.fnCalls.some((c) => c.name === fnName)) srcStillCallsMoved = true;
  }

  // 4. Build updated `srcFile` and `dstFile`
  let fnText = srcFile.source.slice(fnNode.span.offset, fnNode.span.endOffset);
  const needsPub = fnNode.isPub || srcStillCallsMoved;
  if (needsPub && !fnNode.isPub) {
    fnText = `pub ${fnText}`;
  }

  let srcAfter = removeDeclSpanCleanly(srcFile.source, fnNode.span);
  if (srcStillCallsMoved) {
    const srcAstAfterRemove = parse(srcAfter);
    srcAfter = addItemsToSelfModuleUse(srcAfter, srcAstAfterRemove, ["self", dstModName], [fnName]);
  }

  let dstAfter = dstSourceBefore.trimEnd() + "\n\n" + fnText.trimEnd() + "\n";
  // Remove any existing import of `fnName` from `srcFile` in `dstFile` (unlikely since we checked collision, but clean)
  for (const imp of importsToPropagate.values()) {
    const curDstAst = parse(dstAfter);
    dstAfter = addItemsToSelfModuleUse(dstAfter, curDstAst, imp.modulePath, imp.items);
  }

  const pendingSources = new Map<string, string>();
  pendingSources.set(absSrc, srcAfter);
  pendingSources.set(absDst, dstAfter);

  const edits: FileRefactorEdit[] = [
    {
      absPath: absSrc,
      relPath: srcFile.relPath,
      before: srcFile.source,
      after: srcAfter,
      diff: formatUnifiedDiff(srcFile.relPath, srcFile.source, srcAfter),
    },
    {
      absPath: absDst,
      relPath: dstRelPath,
      before: dstCreated ? "" : dstSourceBefore,
      after: dstAfter,
      diff: formatUnifiedDiff(dstRelPath, dstCreated ? "" : dstSourceBefore, dstAfter),
      created: dstCreated,
    },
  ];

  // 5. Rewrite `use self::<srcMod>::{ ..., fnName, ... }` in all other package files to point to `self::<dstMod>`
  for (const [otherAbs, otherFile] of graph.files.entries()) {
    if (otherAbs === absSrc || otherAbs === absDst) continue;
    const rem = removeItemFromSelfUse(otherFile.source, otherFile.ast, srcFile, fnName);
    if (!rem.removed) continue;
    const updatedAst = parse(rem.source);
    const otherAfter = addItemsToSelfModuleUse(rem.source, updatedAst, ["self", dstModName], [fnName]);
    pendingSources.set(otherAbs, otherAfter);
    edits.push({
      absPath: otherAbs,
      relPath: otherFile.relPath,
      before: otherFile.source,
      after: otherAfter,
      diff: formatUnifiedDiff(otherFile.relPath, otherFile.source, otherAfter),
    });
  }

  // 6. Transactional verification across dst, src (if non-empty), and every updated caller
  verifyFileSourceWithOverrides(absDst, dstAfter, graph, pendingSources, dstSidecarPath);
  const srcParsedAfter = parse(srcAfter);
  if (srcParsedAfter.functions.length > 0 || srcParsedAfter.topStmts.length > 0) {
    verifyFileSourceWithOverrides(absSrc, srcAfter, graph, pendingSources, srcFile.sidecarCatalogPath);
  }
  for (const fe of edits) {
    if (fe.absPath === absSrc || fe.absPath === absDst) continue;
    verifyFileSourceWithOverrides(fe.absPath, fe.after, graph, pendingSources);
  }

  return {
    fnName,
    fromRelPath: srcFile.relPath,
    toRelPath: dstRelPath,
    usedCapabilities: usedCaps,
    edits,
  };
}

// --- Phase 1: Graph-Sliced Context & Span-Splice Verification for AI Refactoring ---

export interface AiRefactorContext {
  targetFile: FileGraphNode;
  targetFn: FnGraphNode;
  targetFnSource: string;
  baselineSignature: string;
  baselineTypeSignature: string;
  baselineCapabilities: string[];
  fileHeaderLines: string[];
  typeDeclSources: string[];
  availableFnSignatures: string[];
  callerSummaries: string[];
  importingFiles: FileGraphNode[];
  activeCatalog: SignatureCatalog;
  sidecarCatalogPath?: string;
}

export function prepareAiRefactorContext(
  graph: PackageRefactorGraph,
  targetFilePath: string,
  fnName: string,
  explicitCatalogPath?: string
): AiRefactorContext {
  const absTarget = path.resolve(targetFilePath);
  const targetFile = graph.files.get(absTarget);
  if (!targetFile) {
    throw new Error(`Target file '${targetFilePath}' not found in package '${graph.projectDir}'`);
  }
  const targetFn = targetFile.functions.get(fnName);
  if (!targetFn) {
    const avail = Array.from(targetFile.functions.keys());
    throw new Error(
      `Function '${fnName}' not found in '${targetFile.relPath}'${
        avail.length > 0 ? ` (available: ${avail.join(", ")})` : ""
      }`
    );
  }

  const { catalog: activeCatalog, sidecarPath: sidecarCatalogPath } = resolveEffectiveCatalogForFile(
    absTarget,
    graph.manifest,
    graph.manifestPath,
    explicitCatalogPath
  );

  // Verify baseline compiles so we have exact CheckedFunction + capabilities
  const baseCheck = verifyFileSourceWithOverrides(absTarget, targetFile.source, graph, new Map(), sidecarCatalogPath);
  const baseCheckedFn = baseCheck.checked.functions.find((f) => f.name === fnName);
  if (!baseCheckedFn) {
    throw new Error(`Function '${fnName}' missing from checked program for '${targetFile.relPath}'`);
  }
  targetFn.checked = baseCheckedFn;
  targetFn.capabilities = [...(baseCheckedFn.capabilities ?? [])];

  const targetFnSource = targetFile.source.slice(targetFn.span.offset, targetFn.span.endOffset);
  const baselineSignature = formatFnSignatureCanonical(baseCheckedFn);
  const baselineTypeSignature = formatFnTypeSignatureForMatch(baseCheckedFn);

  // Header context (module, use, input, state)
  const fileHeaderLines: string[] = [];
  if (targetFile.ast.moduleName) fileHeaderLines.push(`module ${targetFile.ast.moduleName};`);
  for (const u of targetFile.uses) {
    fileHeaderLines.push(targetFile.source.slice(u.span.offset, u.span.endOffset));
  }
  for (const inp of targetFile.ast.inputs) {
    fileHeaderLines.push(targetFile.source.slice(inp.span.offset, inp.span.endOffset));
  }
  for (const st of targetFile.ast.states) {
    fileHeaderLines.push(targetFile.source.slice(st.span.offset, st.span.endOffset));
  }

  // Type declarations in file (transitively referenced first, then any remaining file types)
  const typeDeclSources: string[] = [];
  for (const td of targetFile.ast.types) {
    typeDeclSources.push(targetFile.source.slice(td.span.offset, td.span.endOffset));
  }

  // Available function signatures (local siblings + imported from self:: & dependencies)
  const availableFnSignatures: string[] = [];
  for (const [otherName, otherFn] of targetFile.functions.entries()) {
    if (otherName === fnName) continue;
    availableFnSignatures.push(
      otherFn.checked ? formatFnSignatureCanonical(otherFn.checked) : formatFnDeclHeader(otherFn.decl)
    );
  }

  // Imported symbol signatures from `use self::...` and external dependencies
  for (const u of targetFile.uses) {
    const items = u.items ?? [];
    if (u.modulePath[0] === "self" && u.modulePath.length >= 2) {
      const sib = graph.filesByModuleName.get(u.modulePath[1]);
      if (!sib) continue;
      for (const it of items) {
        const sfn = sib.functions.get(it);
        if (sfn) {
          availableFnSignatures.push(
            `${sfn.checked ? formatFnSignatureCanonical(sfn.checked) : formatFnDeclHeader(sfn.decl)}  // from self::${u.modulePath[1]}`
          );
        }
        const stype = sib.types.get(it);
        if (stype) {
          typeDeclSources.push(
            `${sib.source.slice(stype.span.offset, stype.span.endOffset)}  // from self::${u.modulePath[1]}`
          );
        }
      }
    } else if (u.modulePath[0]) {
      const pkg = graph.audit.audited.get(u.modulePath[0]);
      if (!pkg) continue;
      const symMap =
        u.modulePath.length >= 2 ? pkg.exportsBySubmodule.get(u.modulePath[1]) : pkg.exportsBySymbol;
      if (!symMap) continue;
      for (const it of items) {
        const exp = symMap.get(it);
        if (!exp?.signature) continue;
        if (exp.kind === "type") typeDeclSources.push(`${exp.signature};  // from ${u.modulePath.join("::")}`);
        else availableFnSignatures.push(`${exp.signature}  // from ${u.modulePath.join("::")}`);
      }
    }
  }

  // Find callers across the package (for context & post-refactor caller verification)
  const callerSummaries: string[] = [];
  const importingFiles: FileGraphNode[] = [];
  for (const [otherName, otherFn] of targetFile.functions.entries()) {
    if (otherName !== fnName && otherFn.calls.includes(fnName)) {
      callerSummaries.push(`${targetFile.relPath}: ${formatFnDeclHeader(otherFn.decl)}`);
    }
  }
  if (targetFn.isPub) {
    for (const [otherAbs, otherFile] of graph.files.entries()) {
      if (otherAbs === absTarget) continue;
      const importsTarget = otherFile.uses.some(
        (u) =>
          u.modulePath[0] === "self" &&
          u.modulePath.length >= 2 &&
          fileMatchesSelfTarget(targetFile, u.modulePath[1]) &&
          (u.items ?? []).includes(fnName)
      );
      if (!importsTarget) continue;
      importingFiles.push(otherFile);
      for (const otherFn of otherFile.functions.values()) {
        if (otherFn.calls.includes(fnName)) {
          callerSummaries.push(`${otherFile.relPath}: ${formatFnDeclHeader(otherFn.decl)}`);
        }
      }
      if (otherFile.ast.topStmts.length > 0) {
        callerSummaries.push(`${otherFile.relPath}: <top-level entry>`);
      }
    }
  }

  return {
    targetFile,
    targetFn,
    targetFnSource,
    baselineSignature,
    baselineTypeSignature,
    baselineCapabilities: [...targetFn.capabilities],
    fileHeaderLines,
    typeDeclSources,
    availableFnSignatures,
    callerSummaries,
    importingFiles,
    activeCatalog,
    sidecarCatalogPath,
  };
}

export interface VerifyAiRefactorOptions {
  preserveSignature?: boolean;
  allowNewCapabilities?: boolean;
}

export interface VerifiedAiRefactorResult {
  splicedSource: string;
  fragment: string;
  linkedCheck: LinkedProjectCheckResult;
  beforeSignature: string;
  afterSignature: string;
  beforeCapabilities: string[];
  afterCapabilities: string[];
  addedCapabilities: string[];
  removedCapabilities: string[];
  edit: FileRefactorEdit;
}

/**
 * Splices an LLM-emitted `fn_refactor` fragment into the target file at `targetFn.span`,
 * validates fragment isolation + package-wide typechecking + signature/capability invariants,
 * and throws `SplCompileError` on any violation so the bounded repair loop can fix it.
 */
export function spliceAndVerifyAiRefactor(
  graph: PackageRefactorGraph,
  ctx: AiRefactorContext,
  rawFragment: string,
  opts: VerifyAiRefactorOptions = {}
): VerifiedAiRefactorResult {
  const preserveSignature = opts.preserveSignature ?? true;
  const allowNewCapabilities = opts.allowNewCapabilities ?? false;
  const fragment = normalizeSplSource(rawFragment).trim();

  // 1. Parse fragment in isolation to ensure it only contains types + functions & retains target fn
  const fragAst = parse(`module __refactor_fragment__;\n${fragment}`);
  const diags: SplDiagnostic[] = [];

  if (fragAst.uses && fragAst.uses.length > 0) {
    diags.push({
      code: "E_REFACTOR_FORBIDDEN_DECL",
      message: "Refactored fragment must not declare 'use' statements; only helper 'type' and 'fn' declarations are allowed",
    });
  }
  if (fragAst.inputs.length > 0 || fragAst.states.length > 0 || fragAst.topStmts.length > 0) {
    diags.push({
      code: "E_REFACTOR_FORBIDDEN_DECL",
      message: "Refactored fragment must only contain helper 'type' declarations and 'fn' declarations",
    });
  }
  const targetInFrag = fragAst.functions.find((f) => f.name === ctx.targetFn.name);
  if (!targetInFrag) {
    diags.push({
      code: "E_REFACTOR_MISSING_TARGET",
      message: `Refactored fragment must still define function '${ctx.targetFn.name}'`,
    });
  }
  if (diags.length > 0) {
    throw new SplCompileError(diags);
  }

  // 2. Splice helper `type` declarations cleanly before the first function if needed,
  // and splice function(s) directly at `targetFn.span`!
  let splicedSource: string;
  if (fragAst.types.length === 0) {
    splicedSource = applyTextEdits(ctx.targetFile.source, [
      { start: ctx.targetFn.span.offset, end: ctx.targetFn.span.endOffset, replacement: fragment },
    ]);
  } else {
    // Separate type decls (must appear before fn decls in SPL top-level ordering) from fn decls
    const normalizedFrag = normalizeSplSource(`module __refactor_fragment__;\n${fragment}`);
    const prefixLen = "module __refactor_fragment__;\n".length;
    const typeTexts = fragAst.types.map((td) =>
      normalizedFrag.slice(td.span.offset, td.span.endOffset).trim()
    );
    const fnTexts = fragAst.functions.map((fd) =>
      normalizedFrag.slice(fd.span.offset, fd.span.endOffset).trim()
    );
    const fnReplacement = fnTexts.join("\n\n");

    const firstFn = ctx.targetFile.ast.functions[0];
    if (firstFn && firstFn.span.offset < ctx.targetFn.span.offset) {
      // Insert new helper types right before the first function, and splice functions at targetFn.span
      splicedSource = applyTextEdits(ctx.targetFile.source, [
        { start: firstFn.span.offset, end: firstFn.span.offset, replacement: `${typeTexts.join("\n")}\n\n` },
        { start: ctx.targetFn.span.offset, end: ctx.targetFn.span.endOffset, replacement: fnReplacement },
      ]);
    } else {
      // Target fn is the first function in the file — safe to place helper types right above it
      const combined = `${typeTexts.join("\n")}\n\n${fnReplacement}`;
      void prefixLen;
      splicedSource = applyTextEdits(ctx.targetFile.source, [
        { start: ctx.targetFn.span.offset, end: ctx.targetFn.span.endOffset, replacement: combined },
      ]);
    }
  }

  // 3. Verify target file compiles cleanly via linkAndCheckSource
  const overrides = new Map<string, string>([[ctx.targetFile.absPath, splicedSource]]);
  let linkedCheck: LinkedProjectCheckResult;
  try {
    linkedCheck = verifyFileSourceWithOverrides(
      ctx.targetFile.absPath,
      splicedSource,
      graph,
      overrides,
      ctx.sidecarCatalogPath
    );
  } catch (err) {
    if (err instanceof SplCompileError && preserveSignature && targetInFrag) {
      const beforeHeader = formatFnDeclHeader(ctx.targetFn.decl);
      const afterHeader = formatFnDeclHeader(targetInFrag);
      if (
        Boolean(targetInFrag.isPub) !== ctx.targetFn.isPub ||
        Boolean(targetInFrag.isAsync) !== ctx.targetFn.isAsync ||
        targetInFrag.params.length !== ctx.targetFn.decl.params.length ||
        formatTypeAstInline(targetInFrag.retTypeAst) !== formatTypeAstInline(ctx.targetFn.decl.retTypeAst)
      ) {
        throw new SplCompileError([
          {
            code: "E_REFACTOR_SIGNATURE_CHANGED",
            message: `Refactor changed function signature of '${ctx.targetFn.name}' while --preserve-signature is active`,
            expected: beforeHeader,
            found: afterHeader,
          },
          ...err.diagnostics,
        ]);
      }
    }
    throw err;
  }

  // 4. Verify signature & capability invariants
  const afterCheckedFn = linkedCheck.checked.functions.find((f) => f.name === ctx.targetFn.name);
  if (!afterCheckedFn) {
    throw new SplCompileError([
      {
        code: "E_REFACTOR_MISSING_TARGET",
        message: `Refactored file does not contain checked function '${ctx.targetFn.name}'`,
      },
    ]);
  }

  const afterSignature = formatFnSignatureCanonical(afterCheckedFn);
  const afterTypeSignature = formatFnTypeSignatureForMatch(afterCheckedFn);
  const invariantDiags: SplDiagnostic[] = [];

  if (preserveSignature && afterTypeSignature !== ctx.baselineTypeSignature) {
    invariantDiags.push({
      code: "E_REFACTOR_SIGNATURE_CHANGED",
      message: `Refactor changed function signature of '${ctx.targetFn.name}' while --preserve-signature is active`,
      expected: ctx.baselineSignature,
      found: afterSignature,
    });
  }

  // Collect union of capabilities used by target fn + any newly extracted helper fns in the fragment
  const fragFnNames = new Set(fragAst.functions.map((f) => f.name));
  const afterCapSet = new Set<string>();
  for (const cfn of linkedCheck.checked.functions) {
    if (fragFnNames.has(cfn.name)) {
      for (const cap of cfn.capabilities ?? []) afterCapSet.add(cap);
    }
  }
  const afterCapabilities = sortKeysCodePoint(afterCapSet);
  const beforeCapSet = new Set(ctx.baselineCapabilities);
  const addedCapabilities = afterCapabilities.filter((c) => !beforeCapSet.has(c));
  const removedCapabilities = ctx.baselineCapabilities.filter((c) => !afterCapSet.has(c));

  if (!allowNewCapabilities && addedCapabilities.length > 0) {
    invariantDiags.push({
      code: "E_REFACTOR_NEW_CAPABILITY",
      message: `Refactor introduced new capabilities not used by '${ctx.targetFn.name}' before (${addedCapabilities.join(", ")}). Remove those calls or re-run with --allow-new-capabilities.`,
    });
  }

  if (invariantDiags.length > 0) {
    throw new SplCompileError(invariantDiags);
  }

  // 5. Verify all sibling callers across the package still compile against the refactored file
  for (const callerFile of ctx.importingFiles) {
    try {
      verifyFileSourceWithOverrides(callerFile.absPath, callerFile.source, graph, overrides);
    } catch (err) {
      if (err instanceof SplCompileError) {
        throw new SplCompileError(
          err.diagnostics.map((d) => ({
            ...d,
            message: `[caller ${callerFile.relPath}] ${d.message}`,
          }))
        );
      }
      throw err;
    }
  }

  return {
    splicedSource,
    fragment,
    linkedCheck,
    beforeSignature: ctx.baselineSignature,
    afterSignature,
    beforeCapabilities: ctx.baselineCapabilities,
    afterCapabilities,
    addedCapabilities,
    removedCapabilities,
    edit: {
      absPath: ctx.targetFile.absPath,
      relPath: ctx.targetFile.relPath,
      before: ctx.targetFile.source,
      after: splicedSource,
      diff: formatUnifiedDiff(ctx.targetFile.relPath, ctx.targetFile.source, splicedSource),
    },
  };
}
