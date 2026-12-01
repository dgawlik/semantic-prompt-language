import * as fs from "node:fs";
import * as path from "node:path";
import { auditAndLinkProject } from "./linker.js";
import {
  ResolveDependenciesOptions,
  discoverPackageModuleFiles,
  findManifestInDir,
  parsePackageManifestText,
} from "./package.js";
import { parse } from "./parser.js";
import {
  BlockStmt,
  CaseLiteral,
  Expr,
  FnDecl,
  LValue,
  ProgramAst,
  Stmt,
  TypeAst,
  TypeDecl,
} from "./types.js";

export type TranspileTarget = "ts" | "py";

export interface TranspileOptions {
  emitRuntime?: boolean;
}

const BUILTIN_NAMESPACES = new Set(["seq", "rec", "str", "list", "map", "json", "math", "sys"]);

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
      return expr.entries.some((e) => exprContainsAwait(e.value));
    case "unary":
      return exprContainsAwait(expr.operand);
    case "binary":
      return exprContainsAwait(expr.left) || exprContainsAwait(expr.right);
    case "range":
      return exprContainsAwait(expr.start) || exprContainsAwait(expr.end);
    case "lambda":
      return exprContainsAwait(expr.body);
    case "cast":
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
        e.entries.forEach((en) => visitExpr(en.value));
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

const TS_RUNTIME_SHIM = `// --- SPL Runtime Helpers ---
function _splRange(start: number, end: number, inclusive: boolean): number[] {
  const out: number[] = [];
  const limit = inclusive ? end + 1 : end;
  for (let i = start; i < limit; i++) out.push(i);
  return out;
}

const seq = {
  len: <T>(xs: readonly T[]): number => xs.length,
  map: <T, U>(xs: readonly T[], fn: (x: T) => U): U[] => xs.map(fn),
  filter: <T>(xs: readonly T[], fn: (x: T) => boolean): T[] => xs.filter(fn),
  reduce: <T, U>(xs: readonly T[], init: U, fn: (acc: U, x: T) => U): U => xs.reduce(fn, init),
  flat_map: <T, U>(xs: readonly T[], fn: (x: T) => U[]): U[] => xs.flatMap(fn),
  sort_by: <T>(xs: readonly T[], fn: (x: T) => number | string): T[] =>
    [...xs].sort((a, b) => {
      const ka = fn(a);
      const kb = fn(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    }),
  group_by: <T>(xs: readonly T[], fn: (x: T) => string): Record<string, T[]> => {
    const out: Record<string, T[]> = {};
    for (const x of xs) {
      const k = fn(x);
      (out[k] ??= []).push(x);
    }
    return out;
  },
  slice: <T>(xs: readonly T[], start: number, end?: number): T[] => xs.slice(start, end),
  concat: <T>(a: readonly T[], b: readonly T[]): T[] => [...a, ...b],
  find: <T>(xs: readonly T[], fn: (x: T) => boolean): T | null => xs.find(fn) ?? null,
  unique: <T>(xs: readonly T[]): T[] => {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const x of xs) {
      const k = JSON.stringify(x);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(x);
      }
    }
    return out;
  },
  push: <T>(xs: readonly T[], item: T): T[] => [...xs, item],
  join: (xs: readonly string[], sep: string): string => xs.join(sep),
  contains: <T>(xs: readonly T[], item: T): boolean => xs.some((x) => JSON.stringify(x) === JSON.stringify(item)),
};
const list = seq;

const rec = {
  get: <T>(m: Record<string, T>, k: string): T | null => (Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null),
  set: <T>(m: Record<string, T>, k: string, v: T): Record<string, T> => ({ ...m, [k]: v }),
  del: <T>(m: Record<string, T>, k: string): Record<string, T> => {
    const copy = { ...m };
    delete copy[k];
    return copy;
  },
  keys: (m: Record<string, unknown>): string[] => Object.keys(m).sort(),
  values: <T>(m: Record<string, T>): T[] => Object.keys(m).sort().map((k) => m[k]),
  entries: <T>(m: Record<string, T>): Array<{ key: string; value: T }> =>
    Object.keys(m).sort().map((key) => ({ key, value: m[key] })),
  merge: <T>(a: Record<string, T>, b: Record<string, T>): Record<string, T> => ({ ...a, ...b }),
  has: (m: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(m, k),
};
const map = rec;

const str = {
  len: (s: string): number => Array.from(s).length,
  split: (s: string, sep: string): string[] => s.split(sep),
  join: (xs: readonly string[], sep: string): string => xs.join(sep),
  trim: (s: string): string => s.trim(),
  lower: (s: string): string => s.toLowerCase(),
  upper: (s: string): string => s.toUpperCase(),
  replace: (s: string, from: string, to: string): string => s.split(from).join(to),
  match: (s: string, pattern: string): boolean => new RegExp(pattern).test(s),
  fmt: (tmpl: string, vals: Record<string, unknown>): string =>
    tmpl.replace(/\\{([A-Za-z0-9_]+)\\}/g, (_, k: string) => String(vals[k] ?? "")),
  slice: (s: string, start: number, end?: number): string => Array.from(s).slice(start, end).join(""),
  contains: (s: string, sub: string): boolean => s.includes(sub),
  starts_with: (s: string, p: string): boolean => s.startsWith(p),
  ends_with: (s: string, p: string): boolean => s.endsWith(p),
};

const json = {
  parse: (s: string): unknown => JSON.parse(s),
  stringify: (v: unknown): string => JSON.stringify(v),
};

const math = {
  abs: (x: number): number => Math.abs(x),
  min: (a: number, b: number): number => Math.min(a, b),
  max: (a: number, b: number): number => Math.max(a, b),
  floor: (x: number): number => Math.floor(x),
  ceil: (x: number): number => Math.ceil(x),
  round: (x: number): number => Math.round(x),
  pow: (a: number, b: number): number => Math.pow(a, b),
  clamp: (x: number, lo: number, hi: number): number => Math.min(Math.max(x, lo), hi),
};

const sys = {
  now_ms: (): number => Date.now(),
  iso_date: (ms?: number): string => new Date(ms ?? Date.now()).toISOString(),
  sleep_ms: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  env: (name: string): string | null => {
    const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    return p?.env?.[name] ?? null;
  },
  log: (msg: unknown, ...rest: unknown[]): void => {
    console.log(msg, ...rest);
  },
  http_req: async (
    method: string,
    url: string,
    headers: Record<string, string> = {},
    body?: string | null
  ): Promise<{ status: number; url: string; content_type: string; headers: Record<string, string>; body: string; truncated: boolean }> => {
    const res = await fetch(url, { method, headers, body: body ?? undefined });
    const text = await res.text();
    const outHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => { outHeaders[k] = v; });
    return {
      status: res.status,
      url: res.url,
      content_type: res.headers.get("content-type") ?? "",
      headers: outHeaders,
      body: text,
      truncated: false,
    };
  },
};
`;

const TS_HOST_BRIDGE = `export interface SplEffectHost {
  model: {
    ask<T = unknown>(profile: string, prompt: string, opts?: Record<string, unknown>): Promise<T>;
    decide(profile: string, prompt: string, options: string[], opts?: Record<string, unknown>): Promise<string | null>;
  };
  web: {
    search(query: string, opts?: Record<string, unknown>): Promise<Array<{ title: string; url: string; snippet: string }>>;
    fetch(url: string, opts?: Record<string, unknown>): Promise<{ status: number; url: string; content_type: string; headers: Record<string, string>; body: string; truncated: boolean }>;
  };
  fs: Record<string, (...args: unknown[]) => Promise<unknown>>;
  shell: { run(profile: string, params: Record<string, unknown>): Promise<{ exit_code: number; stdout: string; stderr: string; truncated: boolean }> };
  tool: Record<string, (arg: Record<string, unknown>) => Promise<unknown>>;
  mcp: Record<string, Record<string, (arg: Record<string, unknown>) => Promise<unknown>>>;
}

let __splHost: SplEffectHost = new Proxy({} as SplEffectHost, {
  get(_t, prop) {
    throw new Error(\`SPL effect host not configured (attempted to access '\${String(prop)}'). Call setSplHost(host) before invoking effectful functions.\`);
  },
});

export function setSplHost(host: SplEffectHost): void {
  __splHost = host;
}
`;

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
      return t.name;
    case "t_str_lit":
      return JSON.stringify(t.value);
    case "t_list": {
      const inner = tsType(t.elem);
      return inner.includes("|") ? `Array<${inner}>` : `${inner}[]`;
    }
    case "t_map":
      return `Record<string, ${tsType(t.value)}>`;
    case "t_record":
      return `{ ${t.fields.map((f) => `${f.name}: ${tsType(f.type)}`).join("; ")} }`;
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

function tsExpr(expr: Expr): string {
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
          .map((p) => (p.kind === "text" ? escapeTsTemplateText(p.value) : `\${${tsExpr(p.expr)}}`))
          .join("") +
        "`"
      );
    case "list_lit":
      return `[${expr.items.map(tsExpr).join(", ")}]`;
    case "typed_empty_list":
      return `([] as ${tsType({ kind: "t_list", elem: expr.elemTypeAst, span: expr.span })})`;
    case "typed_empty_map":
      return `({} as Record<string, ${tsType(expr.valueTypeAst)}>)`;
    case "record_lit":
      return `{ ${expr.entries.map((e) => `${JSON.stringify(e.key)}: ${tsExpr(e.value)}`).join(", ")} }`;
    case "var_ref":
      return expr.name;
    case "unary":
      return `(${expr.op}${tsExpr(expr.operand)})`;
    case "binary": {
      const op = expr.op === "==" ? "===" : expr.op === "!=" ? "!==" : expr.op;
      return `(${tsExpr(expr.left)} ${op} ${tsExpr(expr.right)})`;
    }
    case "range":
      return `_splRange(${tsExpr(expr.start)}, ${tsExpr(expr.end)}, ${expr.inclusive ? "true" : "false"})`;
    case "await":
      return `(await ${tsExpr(expr.expr)})`;
    case "lambda": {
      const params = expr.params
        .map((p) => (p.typeAst ? `${p.name}: ${tsType(p.typeAst)}` : p.name))
        .join(", ");
      return `((${params}) => ${tsExpr(expr.body)})`;
    }
    case "cast": {
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "float") {
        return `Number(${tsExpr(expr.expr)})`;
      }
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "int") {
        return `Math.trunc(${tsExpr(expr.expr)})`;
      }
      return `(${tsExpr(expr.expr)} as ${tsType(expr.targetTypeAst)})`;
    }
    case "try_opt": {
      if (exprContainsAwait(expr.expr)) {
        return `(await (async () => { try { return ${tsExpr(expr.expr)}; } catch { return null; } })())`;
      }
      return `(() => { try { return ${tsExpr(expr.expr)}; } catch { return null; } })()`;
    }
    case "prop_access":
      return `${tsExpr(expr.object)}${expr.optional ? "?." : "."}${expr.property}`;
    case "index_access":
      return `${tsExpr(expr.object)}${expr.optional ? "?.[" : "["}${tsExpr(expr.index)}]`;
    case "call":
      return `${tsExpr(expr.callee)}(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_ask":
      return `__splHost.model.ask<${tsType(expr.typeAst)}>(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_decide":
      return `__splHost.model.decide(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_web_search":
      return `__splHost.web.search(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_web_fetch":
      return `__splHost.web.fetch(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_fs":
      return `__splHost.fs.${expr.op}(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_shell":
      return `__splHost.shell.run(${expr.args.map(tsExpr).join(", ")})`;
    case "eff_js_tool":
      return `__splHost.tool[${JSON.stringify(expr.name)}](${tsExpr(expr.arg)})`;
    case "eff_mcp_tool":
      return `__splHost.mcp[${JSON.stringify(expr.server)}][${JSON.stringify(expr.tool)}](${tsExpr(expr.arg)})`;
  }
}

function tsLValue(lv: LValue): string {
  let out = lv.root;
  for (const seg of lv.segments) {
    out += seg.kind === "field" ? `.${seg.name}` : `[${tsExpr(seg.index)}]`;
  }
  return out;
}

function tsStmt(stmt: Stmt, indent: string): string {
  switch (stmt.kind) {
    case "let": {
      const kw = stmt.mutable ? "let" : "const";
      const ann = stmt.typeAst ? `: ${tsType(stmt.typeAst)}` : "";
      return `${indent}${kw} ${stmt.name}${ann} = ${tsExpr(stmt.init)};`;
    }
    case "assign":
      return `${indent}${tsLValue(stmt.target)} = ${tsExpr(stmt.value)};`;
    case "if": {
      let out = `${indent}if (${tsExpr(stmt.cond)}) {\n${tsBlockBody(stmt.thenBlock, indent + "  ")}\n${indent}}`;
      if (stmt.elseBranch) {
        if (stmt.elseBranch.kind === "block") {
          out += ` else {\n${tsBlockBody(stmt.elseBranch, indent + "  ")}\n${indent}}`;
        } else {
          out += ` else ${tsStmt(stmt.elseBranch, indent).trimStart()}`;
        }
      }
      return out;
    }
    case "switch": {
      const lines: string[] = [`${indent}switch (${tsExpr(stmt.discriminant)}) {`];
      for (const c of stmt.cases) {
        for (const lit of c.literals) {
          lines.push(`${indent}  case ${tsCaseLit(lit)}:`);
        }
        lines.push(`${indent}  {`);
        lines.push(tsBlockBody(c.body, indent + "    "));
        lines.push(`${indent}    break;`);
        lines.push(`${indent}  }`);
      }
      if (stmt.defaultBlock) {
        lines.push(`${indent}  default: {`);
        lines.push(tsBlockBody(stmt.defaultBlock, indent + "    "));
        lines.push(`${indent}    break;`);
        lines.push(`${indent}  }`);
      }
      lines.push(`${indent}}`);
      return lines.join("\n");
    }
    case "while":
      return `${indent}while (${tsExpr(stmt.cond)}) {\n${tsBlockBody(stmt.body, indent + "  ")}\n${indent}}`;
    case "loop":
      return `${indent}while (true) {\n${tsBlockBody(stmt.body, indent + "  ")}\n${indent}}`;
    case "for":
      return `${indent}for (const ${stmt.itemName} of ${tsExpr(stmt.iterable)}) {\n${tsBlockBody(stmt.body, indent + "  ")}\n${indent}}`;
    case "try":
      return `${indent}try {\n${tsBlockBody(stmt.tryBlock, indent + "  ")}\n${indent}} catch (${stmt.errName}) {\n${tsBlockBody(stmt.catchBlock, indent + "  ")}\n${indent}}`;
    case "return":
      return stmt.value !== undefined ? `${indent}return ${tsExpr(stmt.value)};` : `${indent}return;`;
    case "break":
      return `${indent}break;`;
    case "continue":
      return `${indent}continue;`;
    case "expr_stmt":
      return `${indent}${tsExpr(stmt.expr)};`;
  }
}

function tsBlockBody(block: BlockStmt, indent: string): string {
  return block.stmts.map((s) => tsStmt(s, indent)).join("\n");
}

/**
 * Transpiles an SPL v5 `ProgramAst` (including linked dependencies) into standalone TypeScript.
 */
export function transpileToTypeScript(ast: ProgramAst, opts: TranspileOptions = {}): string {
  const lines: string[] = [
    `// Generated by spl build --target ts${ast.moduleName ? ` (module ${ast.moduleName})` : ""}`,
    "",
  ];

  if (opts.emitRuntime !== false) {
    lines.push(TS_RUNTIME_SHIM);
  }
  if (programUsesEffects(ast)) {
    lines.push(TS_HOST_BRIDGE);
  }

  const rootFns = ast.functions.filter((f) => !f.name.startsWith("__pkg_"));
  const hasExplicitPub =
    rootFns.some((f) => f.isPub) || ast.types.some((t) => !t.name.startsWith("__pkg_") && t.isPub);

  for (const td of ast.types) {
    const isInternal = td.name.startsWith("__pkg_");
    const exp = !isInternal && (td.isPub || !hasExplicitPub) ? "export " : "";
    if (td.typeAst.kind === "t_record") {
      lines.push(`${exp}interface ${td.name} {`);
      for (const f of td.typeAst.fields) {
        lines.push(`  ${f.name}: ${tsType(f.type)};`);
      }
      lines.push("}");
    } else {
      lines.push(`${exp}type ${td.name} = ${tsType(td.typeAst)};`);
    }
    lines.push("");
  }

  for (const st of ast.states) {
    lines.push(`let ${st.name}: ${tsType(st.typeAst)} = ${tsExpr(st.initExpr)};`);
  }
  if (ast.states.length > 0) lines.push("");

  for (const fn of ast.functions) {
    const isInternal = fn.name.startsWith("__pkg_");
    const exp = !isInternal && (fn.isPub || !hasExplicitPub) ? "export " : "";
    const asyncKw = fn.isAsync ? "async " : "";
    const params = fn.params.map((p) => `${p.name}: ${tsType(p.typeAst)}`).join(", ");
    const ret = fn.isAsync ? `Promise<${tsType(fn.retTypeAst)}>` : tsType(fn.retTypeAst);
    lines.push(`${exp}${asyncKw}function ${fn.name}(${params}): ${ret} {`);
    if (fn.body.stmts.length > 0) {
      lines.push(tsBlockBody(fn.body, "  "));
    }
    lines.push("}");
    lines.push("");
  }

  if (ast.topStmts.length > 0) {
    const topAsync = ast.topStmts.some((s) => JSON.stringify(s).includes('"kind":"await"'));
    const inpParams = ast.inputs
      .map((i) => `${i.name}: ${tsType(i.typeAst)}${i.defaultExpr ? ` = ${tsExpr(i.defaultExpr)}` : ""}`)
      .join(", ");
    lines.push(`export ${topAsync ? "async " : ""}function main(${inpParams}) {`);
    lines.push(ast.topStmts.map((s) => tsStmt(s, "  ")).join("\n"));
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ============================================================================
// Python Transpiler (NEW-LARK-SPEC -> Python 3.10+)
// ============================================================================

const PY_RUNTIME_SHIM = `# --- SPL Runtime Helpers ---
import asyncio as _asyncio
import json as _json
import math as _math
import os as _os
import re as _re
import time as _time
from datetime import datetime as _datetime, timezone as _timezone
from typing import Any, Literal, TypedDict


def _spl_coalesce(a: Any, b: Any) -> Any:
    return b if a is None else a


def _spl_try_opt(thunk: Any) -> Any:
    try:
        return thunk()
    except Exception:
        return None


async def _spl_try_opt_async(coro: Any) -> Any:
    try:
        return await coro
    except Exception:
        return None


def _spl_get(obj: Any, key: str) -> Any:
    if isinstance(obj, dict):
        return obj[key]
    return getattr(obj, key)


def _spl_opt_get(obj: Any, key: str) -> Any:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(key)
    return getattr(obj, key, None)


def _spl_opt_idx(obj: Any, idx: Any) -> Any:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(idx)
    if isinstance(obj, (list, tuple, str)) and isinstance(idx, int) and 0 <= idx < len(obj):
        return obj[idx]
    return None


def _spl_set_prop(obj: Any, key: str, val: Any) -> None:
    if isinstance(obj, dict):
        obj[key] = val
    else:
        setattr(obj, key, val)


class _SplSeq:
    @staticmethod
    def len(xs: list[Any]) -> int:
        return len(xs)

    @staticmethod
    def map(xs: list[Any], fn: Any) -> list[Any]:
        return [fn(x) for x in xs]

    @staticmethod
    def filter(xs: list[Any], fn: Any) -> list[Any]:
        return [x for x in xs if fn(x)]

    @staticmethod
    def reduce(xs: list[Any], init: Any, fn: Any) -> Any:
        acc = init
        for x in xs:
            acc = fn(acc, x)
        return acc

    @staticmethod
    def flat_map(xs: list[Any], fn: Any) -> list[Any]:
        out: list[Any] = []
        for x in xs:
            out.extend(fn(x))
        return out

    @staticmethod
    def sort_by(xs: list[Any], fn: Any) -> list[Any]:
        return sorted(xs, key=fn)

    @staticmethod
    def group_by(xs: list[Any], fn: Any) -> dict[str, list[Any]]:
        out: dict[str, list[Any]] = {}
        for x in xs:
            k = fn(x)
            out.setdefault(k, []).append(x)
        return out

    @staticmethod
    def slice(xs: list[Any], start: int, end: int | None = None) -> list[Any]:
        return xs[start:end]

    @staticmethod
    def concat(a: list[Any], b: list[Any]) -> list[Any]:
        return [*a, *b]

    @staticmethod
    def find(xs: list[Any], fn: Any) -> Any:
        for x in xs:
            if fn(x):
                return x
        return None

    @staticmethod
    def unique(xs: list[Any]) -> list[Any]:
        seen: set[str] = set()
        out: list[Any] = []
        for x in xs:
            k = _json.dumps(x, sort_keys=True)
            if k not in seen:
                seen.add(k)
                out.append(x)
        return out

    @staticmethod
    def push(xs: list[Any], item: Any) -> list[Any]:
        return [*xs, item]

    @staticmethod
    def join(xs: list[str], sep: str) -> str:
        return sep.join(xs)

    @staticmethod
    def contains(xs: list[Any], item: Any) -> bool:
        return item in xs


class _SplRec:
    @staticmethod
    def get(m: dict[str, Any], k: str) -> Any:
        return m.get(k, None)

    @staticmethod
    def set(m: dict[str, Any], k: str, v: Any) -> dict[str, Any]:
        return {**m, k: v}

    @staticmethod
    def del_(m: dict[str, Any], k: str) -> dict[str, Any]:
        return {kk: vv for kk, vv in m.items() if kk != k}

    @staticmethod
    def keys(m: dict[str, Any]) -> list[str]:
        return sorted(m.keys())

    @staticmethod
    def values(m: dict[str, Any]) -> list[Any]:
        return [m[k] for k in sorted(m.keys())]

    @staticmethod
    def entries(m: dict[str, Any]) -> list[dict[str, Any]]:
        return [{"key": k, "value": m[k]} for k in sorted(m.keys())]

    @staticmethod
    def merge(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
        return {**a, **b}

    @staticmethod
    def has(m: dict[str, Any], k: str) -> bool:
        return k in m


setattr(_SplRec, "del", _SplRec.del_)


class _SplStr:
    @staticmethod
    def len(s: str) -> int:
        return len(s)

    @staticmethod
    def split(s: str, sep: str) -> list[str]:
        return s.split(sep)

    @staticmethod
    def join(xs: list[str], sep: str) -> str:
        return sep.join(xs)

    @staticmethod
    def trim(s: str) -> str:
        return s.strip()

    @staticmethod
    def lower(s: str) -> str:
        return s.lower()

    @staticmethod
    def upper(s: str) -> str:
        return s.upper()

    @staticmethod
    def replace(s: str, old: str, new: str) -> str:
        return s.replace(old, new)

    @staticmethod
    def match(s: str, pattern: str) -> bool:
        return _re.search(pattern, s) is not None

    @staticmethod
    def fmt(tmpl: str, vals: dict[str, Any]) -> str:
        return _re.sub(r"\\{([A-Za-z0-9_]+)\\}", lambda m: str(vals.get(m.group(1), "")), tmpl)

    @staticmethod
    def slice(s: str, start: int, end: int | None = None) -> str:
        return s[start:end]

    @staticmethod
    def contains(s: str, sub: str) -> bool:
        return sub in s

    @staticmethod
    def starts_with(s: str, prefix: str) -> bool:
        return s.startswith(prefix)

    @staticmethod
    def ends_with(s: str, suffix: str) -> bool:
        return s.endswith(suffix)


class _SplJson:
    @staticmethod
    def parse(s: str) -> Any:
        return _json.loads(s)

    @staticmethod
    def stringify(v: Any) -> str:
        return _json.dumps(v, separators=(",", ":"))


class _SplMath:
    @staticmethod
    def abs(x: int | float) -> int | float:
        return abs(x)

    @staticmethod
    def min(a: int | float, b: int | float) -> int | float:
        return min(a, b)

    @staticmethod
    def max(a: int | float, b: int | float) -> int | float:
        return max(a, b)

    @staticmethod
    def floor(x: float) -> int:
        return _math.floor(x)

    @staticmethod
    def ceil(x: float) -> int:
        return _math.ceil(x)

    @staticmethod
    def round(x: float) -> int:
        return round(x)

    @staticmethod
    def pow(a: int | float, b: int | float) -> float:
        return float(a ** b)

    @staticmethod
    def clamp(x: int | float, lo: int | float, hi: int | float) -> int | float:
        return min(max(x, lo), hi)


class _SplSys:
    @staticmethod
    def now_ms() -> int:
        return int(_time.time() * 1000)

    @staticmethod
    def iso_date(ms: int | None = None) -> str:
        ts = (_time.time() if ms is None else ms / 1000.0)
        return _datetime.fromtimestamp(ts, tz=_timezone.utc).isoformat()

    @staticmethod
    async def sleep_ms(ms: int) -> None:
        await _asyncio.sleep(ms / 1000.0)

    @staticmethod
    def env(name: str) -> str | None:
        return _os.environ.get(name)

    @staticmethod
    def log(msg: Any, *rest: Any) -> None:
        print(msg, *rest)


_spl_seq = _SplSeq
_spl_list = _SplSeq
_spl_rec = _SplRec
_spl_map = _SplRec
_spl_str = _SplStr
_spl_json = _SplJson
_spl_math = _SplMath
_spl_sys = _SplSys
`;

const PY_HOST_BRIDGE = `__spl_host: Any = None


def set_spl_host(host: Any) -> None:
    global __spl_host
    __spl_host = host
`;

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
      return t.name;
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

function pyExpr(expr: Expr): string {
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
    case "template_str":
      return (
        'f"' +
        expr.parts
          .map((p) => (p.kind === "text" ? escapePyFStringText(p.value) : `{${pyExpr(p.expr)}}`))
          .join("") +
        '"'
      );
    case "list_lit":
      return `[${expr.items.map(pyExpr).join(", ")}]`;
    case "typed_empty_list":
      return "[]";
    case "typed_empty_map":
      return "{}";
    case "record_lit":
      return `{${expr.entries.map((e) => `${JSON.stringify(e.key)}: ${pyExpr(e.value)}`).join(", ")}}`;
    case "var_ref":
      return expr.name;
    case "unary": {
      if (expr.op === "!") return `(not ${pyExpr(expr.operand)})`;
      return `(${expr.op}${pyExpr(expr.operand)})`;
    }
    case "binary": {
      if (expr.op === "??") {
        return `_spl_coalesce(${pyExpr(expr.left)}, ${pyExpr(expr.right)})`;
      }
      if (expr.op === "&&") {
        return `(${pyExpr(expr.left)} and ${pyExpr(expr.right)})`;
      }
      if (expr.op === "||") {
        return `(${pyExpr(expr.left)} or ${pyExpr(expr.right)})`;
      }
      if (expr.op === ">>>") {
        return `((${pyExpr(expr.left)} & 0xFFFFFFFFFFFFFFFF) >> ${pyExpr(expr.right)})`;
      }
      return `(${pyExpr(expr.left)} ${expr.op} ${pyExpr(expr.right)})`;
    }
    case "range":
      return expr.inclusive
        ? `range(${pyExpr(expr.start)}, (${pyExpr(expr.end)}) + 1)`
        : `range(${pyExpr(expr.start)}, ${pyExpr(expr.end)})`;
    case "await":
      return `(await ${pyExpr(expr.expr)})`;
    case "lambda": {
      const params = expr.params.map((p) => p.name).join(", ");
      return `(lambda ${params}: ${pyExpr(expr.body)})`;
    }
    case "cast": {
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "float") {
        return `float(${pyExpr(expr.expr)})`;
      }
      if (expr.targetTypeAst.kind === "t_prim" && expr.targetTypeAst.name === "int") {
        return `int(${pyExpr(expr.expr)})`;
      }
      return pyExpr(expr.expr);
    }
    case "try_opt": {
      if (expr.expr.kind === "await") {
        return `(await _spl_try_opt_async(${pyExpr(expr.expr.expr)}))`;
      }
      return `_spl_try_opt(lambda: ${pyExpr(expr.expr)})`;
    }
    case "prop_access": {
      if (!expr.optional && expr.object.kind === "var_ref" && BUILTIN_NAMESPACES.has(expr.object.name)) {
        const prop = expr.property === "del" ? "del_" : expr.property;
        return `_spl_${expr.object.name}.${prop}`;
      }
      return expr.optional
        ? `_spl_opt_get(${pyExpr(expr.object)}, ${JSON.stringify(expr.property)})`
        : `_spl_get(${pyExpr(expr.object)}, ${JSON.stringify(expr.property)})`;
    }
    case "index_access":
      return expr.optional
        ? `_spl_opt_idx(${pyExpr(expr.object)}, ${pyExpr(expr.index)})`
        : `${pyExpr(expr.object)}[${pyExpr(expr.index)}]`;
    case "call":
      return `${pyExpr(expr.callee)}(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_ask":
      return `__spl_host.model.ask(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_decide":
      return `__spl_host.model.decide(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_web_search":
      return `__spl_host.web.search(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_web_fetch":
      return `__spl_host.web.fetch(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_fs":
      return `__spl_host.fs.${expr.op}(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_shell":
      return `__spl_host.shell.run(${expr.args.map(pyExpr).join(", ")})`;
    case "eff_js_tool":
      return `__spl_host.tool[${JSON.stringify(expr.name)}](${pyExpr(expr.arg)})`;
    case "eff_mcp_tool":
      return `__spl_host.mcp[${JSON.stringify(expr.server)}][${JSON.stringify(expr.tool)}](${pyExpr(expr.arg)})`;
  }
}

function pyAssignStmt(lv: LValue, valExpr: string, indent: string): string {
  if (lv.segments.length === 0) {
    return `${indent}${lv.root} = ${valExpr}`;
  }
  let target = lv.root;
  for (let i = 0; i < lv.segments.length - 1; i++) {
    const seg = lv.segments[i];
    target =
      seg.kind === "field"
        ? `_spl_get(${target}, ${JSON.stringify(seg.name)})`
        : `${target}[${pyExpr(seg.index)}]`;
  }
  const last = lv.segments[lv.segments.length - 1];
  if (last.kind === "field") {
    return `${indent}_spl_set_prop(${target}, ${JSON.stringify(last.name)}, ${valExpr})`;
  }
  return `${indent}${target}[${pyExpr(last.index)}] = ${valExpr}`;
}

function pyBlockBody(block: BlockStmt, indent: string): string {
  if (block.stmts.length === 0) return `${indent}pass`;
  return block.stmts.map((s) => pyStmt(s, indent)).join("\n");
}

function pyStmt(stmt: Stmt, indent: string): string {
  switch (stmt.kind) {
    case "let": {
      const ann = stmt.typeAst ? `: ${pyType(stmt.typeAst)}` : "";
      return `${indent}${stmt.name}${ann} = ${pyExpr(stmt.init)}`;
    }
    case "assign":
      return pyAssignStmt(stmt.target, pyExpr(stmt.value), indent);
    case "if": {
      let out = `${indent}if ${pyExpr(stmt.cond)}:\n${pyBlockBody(stmt.thenBlock, indent + "    ")}`;
      let curElse = stmt.elseBranch;
      while (curElse) {
        if (curElse.kind === "if") {
          out += `\n${indent}elif ${pyExpr(curElse.cond)}:\n${pyBlockBody(curElse.thenBlock, indent + "    ")}`;
          curElse = curElse.elseBranch;
        } else {
          out += `\n${indent}else:\n${pyBlockBody(curElse, indent + "    ")}`;
          curElse = undefined;
        }
      }
      return out;
    }
    case "switch": {
      const lines: string[] = [`${indent}_spl_sw = ${pyExpr(stmt.discriminant)}`];
      stmt.cases.forEach((c, idx) => {
        const kw = idx === 0 ? "if" : "elif";
        const tuple = c.literals.map(pyCaseLit).join(", ") + (c.literals.length === 1 ? "," : "");
        lines.push(`${indent}${kw} _spl_sw in (${tuple}):`);
        lines.push(pyBlockBody(c.body, indent + "    "));
      });
      if (stmt.defaultBlock) {
        lines.push(`${indent}else:`);
        lines.push(pyBlockBody(stmt.defaultBlock, indent + "    "));
      }
      return lines.join("\n");
    }
    case "while":
      return `${indent}while ${pyExpr(stmt.cond)}:\n${pyBlockBody(stmt.body, indent + "    ")}`;
    case "loop":
      return `${indent}while True:\n${pyBlockBody(stmt.body, indent + "    ")}`;
    case "for":
      return `${indent}for ${stmt.itemName} in ${pyExpr(stmt.iterable)}:\n${pyBlockBody(stmt.body, indent + "    ")}`;
    case "try":
      return `${indent}try:\n${pyBlockBody(stmt.tryBlock, indent + "    ")}\n${indent}except Exception as ${stmt.errName}:\n${pyBlockBody(stmt.catchBlock, indent + "    ")}`;
    case "return":
      return stmt.value !== undefined ? `${indent}return ${pyExpr(stmt.value)}` : `${indent}return None`;
    case "break":
      return `${indent}break`;
    case "continue":
      return `${indent}continue`;
    case "expr_stmt":
      return `${indent}${pyExpr(stmt.expr)}`;
  }
}

/**
 * Transpiles an SPL v5 `ProgramAst` (including linked dependencies) into standalone Python 3.10+.
 */
export function transpileToPython(ast: ProgramAst, opts: TranspileOptions = {}): string {
  const lines: string[] = [
    `# Generated by spl build --target py${ast.moduleName ? ` (module ${ast.moduleName})` : ""}`,
    "from __future__ import annotations",
    "",
  ];

  if (opts.emitRuntime !== false) {
    lines.push(PY_RUNTIME_SHIM);
  } else {
    lines.push("from typing import Any, Literal, TypedDict", "");
  }

  if (programUsesEffects(ast)) {
    lines.push(PY_HOST_BRIDGE);
  }

  for (const td of ast.types) {
    if (td.typeAst.kind === "t_record") {
      lines.push(`class ${td.name}(TypedDict):`);
      if (td.typeAst.fields.length === 0) {
        lines.push("    pass");
      } else {
        for (const f of td.typeAst.fields) {
          lines.push(`    ${f.name}: ${pyType(f.type)}`);
        }
      }
    } else {
      lines.push(`${td.name} = ${pyType(td.typeAst)}`);
    }
    lines.push("");
    lines.push("");
  }

  const stateNames = ast.states.map((s) => s.name);
  for (const st of ast.states) {
    lines.push(`${st.name}: ${pyType(st.typeAst)} = ${pyExpr(st.initExpr)}`);
  }
  if (ast.states.length > 0) lines.push("");

  for (const fn of ast.functions) {
    const kw = fn.isAsync ? "async def" : "def";
    const params = fn.params.map((p) => `${p.name}: ${pyType(p.typeAst)}`).join(", ");
    lines.push(`${kw} ${fn.name}(${params}) -> ${pyType(fn.retTypeAst)}:`);
    if (stateNames.length > 0) {
      lines.push(`    global ${stateNames.join(", ")}`);
    }
    lines.push(pyBlockBody(fn.body, "    "));
    lines.push("");
    lines.push("");
  }

  if (ast.topStmts.length > 0) {
    const topAsync = ast.topStmts.some((s) => JSON.stringify(s).includes('"kind":"await"'));
    const inpParams = ast.inputs
      .map((i) => `${i.name}: ${pyType(i.typeAst)}${i.defaultExpr ? ` = ${pyExpr(i.defaultExpr)}` : ""}`)
      .join(", ");
    lines.push(`${topAsync ? "async def" : "def"} main(${inpParams}) -> Any:`);
    if (stateNames.length > 0) {
      lines.push(`    global ${stateNames.join(", ")}`);
    }
    lines.push(ast.topStmts.map((s) => pyStmt(s, "    ")).join("\n"));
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
 * Builds an SPL file or package directory into a ready-to-use TypeScript or Python package.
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
    let ast: ProgramAst;
    if (manifestPath) {
      const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
      if (Object.keys(manifest.dependencies).length > 0) {
        const linked = await auditAndLinkProject(source, projectDir, manifest, opts);
        ast = linked.linkedAst;
      } else {
        ast = parse(source);
      }
    } else {
      ast = parse(source);
    }

    const baseName = path.basename(resolvedInput, ".spl");
    const ext = target === "ts" ? ".ts" : ".py";
    const outFile = path.join(resolvedOut, `${baseName}${ext}`);
    const code = target === "ts" ? transpileToTypeScript(ast) : transpileToPython(ast);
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
  const modFiles = discoverPackageModuleFiles(projectDir, manifest);
  if (modFiles.length === 0) {
    throw new Error(`No .spl module files found in '${projectDir}'`);
  }

  const pyPkgName = pkgName.replace(/[^A-Za-z0-9_]/g, "_");
  const codeDir = target === "ts" ? path.join(resolvedOut, "src") : path.join(resolvedOut, pyPkgName);
  fs.mkdirSync(codeDir, { recursive: true });

  const modStems: string[] = [];
  for (const mf of modFiles) {
    let ast: ProgramAst;
    if (Object.keys(manifest.dependencies).length > 0) {
      const linked = await auditAndLinkProject(mf.source, projectDir, manifest, opts);
      ast = linked.linkedAst;
    } else {
      ast = parse(mf.source);
    }
    const stem = path.basename(mf.relPath, ".spl");
    modStems.push(stem);
    const outFile = path.join(codeDir, `${stem}.${target}`);
    const code = target === "ts" ? transpileToTypeScript(ast) : transpileToPython(ast);
    fs.writeFileSync(outFile, code, "utf8");
    emittedFiles.push(outFile);
  }

  if (target === "ts") {
    const barrelPath = path.join(codeDir, "index.ts");
    const barrel = modStems.map((s) => `export * from "./${s}.js";`).join("\n") + "\n";
    fs.writeFileSync(barrelPath, barrel, "utf8");
    emittedFiles.push(barrelPath);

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
          scripts: { build: "tsc" },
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
    const initBody = modStems.map((s) => `from .${s} import *  # noqa: F401,F403`).join("\n") + "\n";
    fs.writeFileSync(initPath, initBody, "utf8");
    emittedFiles.push(initPath);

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
      ].join("\n"),
      "utf8"
    );
    emittedFiles.push(pyprojectPath);
  }

  return { target, outDir: resolvedOut, files: emittedFiles };
}
