// SPL v6 External SMT-LIB2 Solver Driver & Sound Built-in Fallback (VERIFICATION_SPEC §10)
// Supports `z3`, `cvc5`, custom binary paths (`SPL_SMT_SOLVER`), deterministic timeouts/rlimits,
// S-expression model parsing, and a zero-dependency sound built-in solver (`builtin`) for
// linear integer/boolean/equality/array/ADT/FP-constant VCs.

import { execFileSync, spawnSync } from "node:child_process";

export type SmtCheckResult = "sat" | "unsat" | "unknown";

export type SmtModelValue =
  | { kind: "int"; value: bigint }
  | { kind: "bool"; value: boolean }
  | { kind: "string"; value: string }
  | { kind: "float"; value: number }
  | { kind: "adt"; ctor: string; args: SmtModelValue[] }
  | { kind: "raw"; text: string };

export interface SmtSolveRequest {
  smt2: string;
  querySymbols: string[];
  timeoutMs: number;
  rlimit: number;
}

export interface SmtSolveResponse {
  result: SmtCheckResult;
  model: Map<string, SmtModelValue>;
  rawOutput: string;
  solverUsed: string;
  reason?: string;
}

export interface SmtSolverBackend {
  readonly name: string;
  solve(req: SmtSolveRequest): SmtSolveResponse;
}

// ============================================================================
// 1. S-Expression Parser (for SMT-LIB2 scripts and solver model responses)
// ============================================================================

export type SExpr = string | SExpr[];

export function parseSExprs(input: string): SExpr[] {
  const out: SExpr[] = [];
  let i = 0;
  const n = input.length;

  const skipWs = (): void => {
    while (i < n) {
      const ch = input[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === ";") {
        while (i < n && input[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };

  const readOne = (): SExpr | undefined => {
    skipWs();
    if (i >= n) return undefined;
    const ch = input[i];
    if (ch === "(") {
      i++;
      const list: SExpr[] = [];
      while (true) {
        skipWs();
        if (i >= n) break;
        if (input[i] === ")") {
          i++;
          break;
        }
        const item = readOne();
        if (item === undefined) break;
        list.push(item);
      }
      return list;
    }
    if (ch === ")") {
      i++;
      return undefined;
    }
    if (ch === '"') {
      i++;
      let str = '"';
      while (i < n) {
        if (input[i] === '"' && input[i + 1] === '"') {
          str += '""';
          i += 2;
        } else if (input[i] === '"') {
          str += '"';
          i++;
          break;
        } else {
          str += input[i++];
        }
      }
      return str;
    }
    if (ch === "|") {
      i++;
      let sym = "|";
      while (i < n && input[i] !== "|") sym += input[i++];
      if (i < n) {
        sym += "|";
        i++;
      }
      return sym;
    }
    let atom = "";
    while (i < n) {
      const c = input[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "(" || c === ")" || c === ";") break;
      atom += c;
      i++;
    }
    return atom;
  };

  while (true) {
    skipWs();
    if (i >= n) break;
    const expr = readOne();
    if (expr !== undefined) out.push(expr);
  }
  return out;
}

export function formatSExpr(e: SExpr): string {
  if (typeof e === "string") return e;
  return `(${e.map(formatSExpr).join(" ")})`;
}

export function parseSmtValue(e: SExpr): SmtModelValue {
  if (typeof e === "string") {
    if (e === "true") return { kind: "bool", value: true };
    if (e === "false") return { kind: "bool", value: false };
    if (/^-?[0-9]+$/.test(e)) return { kind: "int", value: BigInt(e) };
    if (e.startsWith('"') && e.endsWith('"')) {
      return { kind: "string", value: e.slice(1, -1).replace(/""/g, '"') };
    }
    return { kind: "raw", text: e };
  }
  if (e.length === 2 && e[0] === "-" && typeof e[1] === "string" && /^[0-9]+$/.test(e[1])) {
    return { kind: "int", value: -BigInt(e[1]) };
  }
  // IEEE-754 floating point literal: (fp #bS #bEEE... #bMMM...) or (_ +zero 11 53) / (_ NaN 11 53)
  if (e.length === 4 && e[0] === "fp" && typeof e[1] === "string" && typeof e[2] === "string" && typeof e[3] === "string") {
    const bits = parseBitVec(e[1], 1) + parseBitVec(e[2], 11) + parseBitVec(e[3], 52);
    if (bits.length === 64) {
      return { kind: "float", value: bits64ToF64(bits) };
    }
  }
  if (e.length === 4 && e[0] === "_") {
    if (e[1] === "+zero" || e[1] === "-zero") return { kind: "float", value: 0 };
    if (e[1] === "+oo") return { kind: "float", value: Infinity };
    if (e[1] === "-oo") return { kind: "float", value: -Infinity };
    if (e[1] === "NaN") return { kind: "float", value: NaN };
  }
  if (e.length >= 1 && typeof e[0] === "string" && !["as", "store", "lambda", "let"].includes(e[0])) {
    return { kind: "adt", ctor: e[0], args: e.slice(1).map(parseSmtValue) };
  }
  return { kind: "raw", text: formatSExpr(e) };
}

function parseBitVec(lit: string, width: number): string {
  if (lit.startsWith("#b")) return lit.slice(2).padStart(width, "0");
  if (lit.startsWith("#x")) {
    return BigInt("0x" + lit.slice(2))
      .toString(2)
      .padStart(width, "0");
  }
  return "";
}

function bits64ToF64(bits: string): number {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  const hi = parseInt(bits.slice(0, 32), 2) >>> 0;
  const lo = parseInt(bits.slice(32, 64), 2) >>> 0;
  view.setUint32(0, hi, false);
  view.setUint32(4, lo, false);
  return view.getFloat64(0, false);
}

export function f64ToSmtFp(val: number): string {
  if (Number.isNaN(val)) return "(_ NaN 11 53)";
  if (val === Infinity) return "(_ +oo 11 53)";
  if (val === -Infinity) return "(_ -oo 11 53)";
  if (val === 0) return Object.is(val, -0) ? "(_ -zero 11 53)" : "(_ +zero 11 53)";
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, val, false);
  const hi = view.getUint32(0, false).toString(2).padStart(32, "0");
  const lo = view.getUint32(4, false).toString(2).padStart(32, "0");
  const bits = hi + lo;
  return `(fp #b${bits[0]} #b${bits.slice(1, 12)} #b${bits.slice(12)})`;
}

export function formatModelValue(v: SmtModelValue): string {
  switch (v.kind) {
    case "int":
      return `${v.value}n`;
    case "bool":
      return v.value ? "true" : "false";
    case "string":
      return JSON.stringify(v.value);
    case "float":
      return Number.isFinite(v.value) ? String(v.value) : String(v.value);
    case "adt":
      return v.args.length === 0 ? v.ctor : `${v.ctor}(${v.args.map(formatModelValue).join(", ")})`;
    case "raw":
      return v.text;
  }
}

// ============================================================================
// 2. External SMT-LIB2 Subprocess Solver (`z3` / `cvc5`)
// ============================================================================

export interface DetectedSolver {
  kind: "z3" | "cvc5" | "custom";
  command: string;
  version?: string;
}

export function detectExternalSolver(preferred?: string): DetectedSolver | undefined {
  const candidates: Array<{ kind: "z3" | "cvc5" | "custom"; cmd: string }> = [];
  if (preferred && preferred !== "auto" && preferred !== "builtin") {
    const lower = preferred.toLowerCase();
    const kind = lower.includes("cvc5") ? "cvc5" : lower.includes("z3") ? "z3" : "custom";
    candidates.push({ kind, cmd: preferred });
  } else if (process.env.SPL_SMT_SOLVER && process.env.SPL_SMT_SOLVER !== "builtin") {
    const envCmd = process.env.SPL_SMT_SOLVER;
    const kind = envCmd.toLowerCase().includes("cvc5") ? "cvc5" : envCmd.toLowerCase().includes("z3") ? "z3" : "custom";
    candidates.push({ kind, cmd: envCmd });
  } else {
    candidates.push({ kind: "z3", cmd: "z3" });
    candidates.push({ kind: "cvc5", cmd: "cvc5" });
  }

  for (const c of candidates) {
    try {
      const out = execFileSync(c.cmd, ["--version"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { kind: c.kind, command: c.cmd, version: out.trim().split(/\r?\n/)[0] };
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

export class ExternalSmtSolver implements SmtSolverBackend {
  public readonly name: string;

  constructor(private readonly detected: DetectedSolver) {
    this.name = detected.kind === "custom" ? detected.command : detected.kind;
  }

  solve(req: SmtSolveRequest): SmtSolveResponse {
    const headerLines: string[] = ["(set-option :produce-models true)"];
    if (this.detected.kind === "z3") {
      if (req.rlimit > 0) headerLines.push(`(set-option :rlimit ${req.rlimit})`);
      if (req.timeoutMs > 0) headerLines.push(`(set-option :timeout ${req.timeoutMs})`);
    }
    const footerLines: string[] = ["(check-sat)"];
    if (req.querySymbols.length > 0) {
      footerLines.push(`(get-value (${req.querySymbols.join(" ")}))`);
    }
    const fullScript = [...headerLines, req.smt2, ...footerLines].join("\n") + "\n";

    const args =
      this.detected.kind === "cvc5"
        ? ["--lang", "smt2", "--produce-models", `--tlimit=${req.timeoutMs}`]
        : ["-in", "-smt2"];

    const res = spawnSync(this.detected.command, args, {
      input: fullScript,
      encoding: "utf8",
      timeout: Math.max(req.timeoutMs + 2000, 3000),
      maxBuffer: 8 * 1024 * 1024,
    });

    if (res.error) {
      return {
        result: "unknown",
        model: new Map(),
        rawOutput: res.stderr || res.error.message,
        solverUsed: this.name,
        reason: `Solver error: ${res.error.message}`,
      };
    }

    const stdout = (res.stdout ?? "").trim();
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const first = lines[0];
    if (first === "unsat") {
      return { result: "unsat", model: new Map(), rawOutput: stdout, solverUsed: this.name };
    }
    if (first === "sat") {
      const model = new Map<string, SmtModelValue>();
      const rest = lines.slice(1).join("\n");
      const exprs = parseSExprs(rest);
      for (const expr of exprs) {
        if (Array.isArray(expr)) {
          for (const pair of expr) {
            if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string") {
              model.set(pair[0], parseSmtValue(pair[1]));
            }
          }
        }
      }
      return { result: "sat", model, rawOutput: stdout, solverUsed: this.name };
    }
    return {
      result: "unknown",
      model: new Map(),
      rawOutput: stdout || (res.stderr ?? ""),
      solverUsed: this.name,
      reason: first || res.stderr?.trim() || "Solver timed out or returned unknown",
    };
  }
}

// ============================================================================
// 3. Zero-Dependency Sound Built-in SMT-LIB2 Solver (`builtin`)
//    Soundness invariant:
//      - `sat` is returned ONLY after directly evaluating every assertion to `true`.
//      - `unsat` is returned ONLY after deriving an exact contradiction via DPLL
//        case-splitting + Read-over-Write array reduction + ADT distinctness +
//        exact rational/integer linear feasibility (Fourier-Motzkin / Simplex).
//      - Anything outside the decidable fragment returns `unknown`.
// ============================================================================

interface DeclInfo {
  name: string;
  sort: SExpr;
}

interface DatatypeInfo {
  name: string;
  ctors: Map<string, Array<{ name: string; sort: SExpr }>>;
}

interface DefineFunInfo {
  name: string;
  params: Array<{ name: string; sort: SExpr }>;
  body: SExpr;
}

type ConcreteVal = bigint | boolean | string | number | { __adt: string; args: ConcreteVal[] } | { __arr: Map<string, ConcreteVal>; defaultVal: ConcreteVal };

function isAdtVal(v: ConcreteVal): v is { __adt: string; args: ConcreteVal[] } {
  return typeof v === "object" && v !== null && "__adt" in v;
}

function isArrVal(v: ConcreteVal): v is { __arr: Map<string, ConcreteVal>; defaultVal: ConcreteVal } {
  return typeof v === "object" && v !== null && "__arr" in v;
}

function concreteKey(v: ConcreteVal): string {
  if (typeof v === "bigint") return `i:${v}`;
  if (typeof v === "boolean") return `b:${v}`;
  if (typeof v === "string") return `s:${v}`;
  if (typeof v === "number") return `f:${Object.is(v, -0) ? "0" : String(v)}`;
  if (isAdtVal(v)) return `a:${v.__adt}(${v.args.map(concreteKey).join(",")})`;
  return "arr";
}

function concreteEq(a: ConcreteVal, b: ConcreteVal): boolean {
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a === "bigint" || typeof a === "boolean" || typeof a === "string") return a === b;
  if (isAdtVal(a) && isAdtVal(b)) {
    return a.__adt === b.__adt && a.args.length === b.args.length && a.args.every((x, i) => concreteEq(x, b.args[i]));
  }
  if (isArrVal(a) && isArrVal(b)) {
    if (!concreteEq(a.defaultVal, b.defaultVal)) return false;
    const keys = new Set([...a.__arr.keys(), ...b.__arr.keys()]);
    for (const k of keys) {
      const av = a.__arr.get(k) ?? a.defaultVal;
      const bv = b.__arr.get(k) ?? b.defaultVal;
      if (!concreteEq(av, bv)) return false;
    }
    return true;
  }
  return false;
}

function toModelValue(v: ConcreteVal): SmtModelValue {
  if (typeof v === "bigint") return { kind: "int", value: v };
  if (typeof v === "boolean") return { kind: "bool", value: v };
  if (typeof v === "string") return { kind: "string", value: v };
  if (typeof v === "number") return { kind: "float", value: v };
  if (isAdtVal(v)) return { kind: "adt", ctor: v.__adt, args: v.args.map(toModelValue) };
  return { kind: "raw", text: "<array>" };
}

// Linear integer expression: constant + sum(coeff * var)
interface LinExpr {
  constTerm: bigint;
  terms: Map<string, bigint>;
}

function linConst(c: bigint): LinExpr {
  return { constTerm: c, terms: new Map() };
}

function linVar(name: string, coeff = 1n): LinExpr {
  const terms = new Map<string, bigint>();
  if (coeff !== 0n) terms.set(name, coeff);
  return { constTerm: 0n, terms };
}

function linAdd(a: LinExpr, b: LinExpr, scaleB = 1n): LinExpr {
  const terms = new Map(a.terms);
  for (const [k, v] of b.terms.entries()) {
    const next = (terms.get(k) ?? 0n) + v * scaleB;
    if (next === 0n) terms.delete(k);
    else terms.set(k, next);
  }
  return { constTerm: a.constTerm + b.constTerm * scaleB, terms };
}

function linScale(a: LinExpr, k: bigint): LinExpr {
  if (k === 0n) return linConst(0n);
  const terms = new Map<string, bigint>();
  for (const [v, c] of a.terms.entries()) terms.set(v, c * k);
  return { constTerm: a.constTerm * k, terms };
}

function bigGcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function bigFloorDiv(a: bigint, b: bigint): bigint {
  // b > 0
  if (a >= 0n) return a / b;
  return -((-a + b - 1n) / b);
}

/**
 * Inequality: sum(coeff * var) <= rhs  (i.e. lhs - rhs <= 0)
 */
interface LinIneq {
  terms: Map<string, bigint>;
  rhs: bigint;
}

function normalizeIneq(expr: LinExpr): LinIneq {
  // expr <= 0  <=>  sum(terms) <= -constTerm
  const terms = new Map<string, bigint>();
  let g = 0n;
  for (const [k, v] of expr.terms.entries()) {
    if (v !== 0n) {
      terms.set(k, v);
      g = bigGcd(g, v);
    }
  }
  let rhs = -expr.constTerm;
  if (g > 1n) {
    for (const [k, v] of terms.entries()) terms.set(k, v / g);
    rhs = bigFloorDiv(rhs, g); // sound integer tightening!
  }
  return { terms, rhs };
}

/**
 * Exact Fourier-Motzkin elimination over integer inequalities (with integer GCD tightening).
 * Returns "unsat" ONLY when a mathematical contradiction `0 <= -c` (c > 0) is derived!
 * Returns "sat_or_unknown" with bounds map when no contradiction is found.
 */
function checkLinearIneqs(ineqs: LinIneq[], maxWork = 400): "unsat" | "feasible" | "unknown" {
  // First simplify and check trivial contradictions
  let current: LinIneq[] = [];
  const seen = new Set<string>();
  const keyOf = (iq: LinIneq): string => {
    const ks = Array.from(iq.terms.keys()).sort();
    return `${ks.map((k) => `${iq.terms.get(k)}*${k}`).join("+")}<=${iq.rhs}`;
  };

  const addIneq = (iq: LinIneq, target: LinIneq[], seenSet: Set<string>): boolean => {
    if (iq.terms.size === 0) {
      return iq.rhs >= 0n; // false means 0 <= negative => UNSAT!
    }
    const key = keyOf(iq);
    if (!seenSet.has(key)) {
      seenSet.add(key);
      target.push(iq);
    }
    return true;
  };

  for (const iq of ineqs) {
    if (!addIneq(iq, current, seen)) return "unsat";
  }

  // Track variable set
  const vars = new Set<string>();
  for (const iq of current) for (const k of iq.terms.keys()) vars.add(k);

  // Eliminate variables one by one (smallest branching product first)
  let work = 0;
  const remainingVars = new Set(vars);
  while (remainingVars.size > 0) {
    let bestVar: string | undefined;
    let bestScore = Infinity;
    for (const v of remainingVars) {
      let pos = 0;
      let neg = 0;
      for (const iq of current) {
        const c = iq.terms.get(v) ?? 0n;
        if (c > 0n) pos++;
        else if (c < 0n) neg++;
      }
      const score = pos * neg;
      if (score < bestScore) {
        bestScore = score;
        bestVar = v;
      }
    }
    if (!bestVar) break;
    remainingVars.delete(bestVar);

    const posList: LinIneq[] = [];
    const negList: LinIneq[] = [];
    const rest: LinIneq[] = [];
    for (const iq of current) {
      const c = iq.terms.get(bestVar) ?? 0n;
      if (c > 0n) posList.push(iq);
      else if (c < 0n) negList.push(iq);
      else rest.push(iq);
    }

    if (posList.length * negList.length > maxWork) return "unknown";
    const next: LinIneq[] = [];
    const nextSeen = new Set<string>();
    for (const r of rest) {
      if (!addIneq(r, next, nextSeen)) return "unsat";
    }

    for (const p of posList) {
      const cp = p.terms.get(bestVar)!; // > 0
      for (const ng of negList) {
        work++;
        if (work > maxWork * 4) return "unknown";
        const cn = -ng.terms.get(bestVar)!; // > 0
        // Combine cn * p + cp * ng to cancel bestVar
        const combinedTerms = new Map<string, bigint>();
        for (const [k, v] of p.terms.entries()) {
          if (k === bestVar) continue;
          const nv = (combinedTerms.get(k) ?? 0n) + v * cn;
          if (nv === 0n) combinedTerms.delete(k);
          else combinedTerms.set(k, nv);
        }
        for (const [k, v] of ng.terms.entries()) {
          if (k === bestVar) continue;
          const nv = (combinedTerms.get(k) ?? 0n) + v * cp;
          if (nv === 0n) combinedTerms.delete(k);
          else combinedTerms.set(k, nv);
        }
        const combRhs = p.rhs * cn + ng.rhs * cp;
        const norm = normalizeIneq({ constTerm: -combRhs, terms: combinedTerms });
        if (!addIneq(norm, next, nextSeen)) return "unsat";
      }
    }
    current = next;
  }

  return "feasible";
}

export class BuiltinSmtSolver implements SmtSolverBackend {
  public readonly name = "builtin";

  solve(req: SmtSolveRequest): SmtSolveResponse {
    const startTime = Date.now();
    const forms = parseSExprs(req.smt2);

    const decls = new Map<string, DeclInfo>();
    const datatypes = new Map<string, DatatypeInfo>();
    const ctorToDt = new Map<string, { dt: string; fields: Array<{ name: string; sort: SExpr }> }>();
    const accessorToCtor = new Map<string, { dt: string; ctor: string; idx: number }>();
    const defineFuns = new Map<string, DefineFunInfo>();
    const rawAssertions: SExpr[] = [];

    for (const f of forms) {
      if (!Array.isArray(f) || f.length === 0) continue;
      const head = f[0];
      if (head === "declare-const" && typeof f[1] === "string") {
        decls.set(f[1], { name: f[1], sort: f[2] });
      } else if (head === "declare-fun" && typeof f[1] === "string" && Array.isArray(f[2])) {
        if (f[2].length === 0) {
          decls.set(f[1], { name: f[1], sort: f[3] });
        }
      } else if (head === "define-fun" && typeof f[1] === "string" && Array.isArray(f[2])) {
        const params: Array<{ name: string; sort: SExpr }> = [];
        for (const p of f[2]) {
          if (Array.isArray(p) && p.length === 2 && typeof p[0] === "string") {
            params.push({ name: p[0], sort: p[1] });
          }
        }
        defineFuns.set(f[1], { name: f[1], params, body: f[4] });
      } else if (head === "declare-datatypes" && Array.isArray(f[1]) && Array.isArray(f[2])) {
        for (let di = 0; di < f[1].length; di++) {
          const dtDecl = f[1][di];
          const dtName = Array.isArray(dtDecl) ? String(dtDecl[0]) : String(dtDecl);
          const ctorsExpr = f[2][di];
          const dtInfo: DatatypeInfo = { name: dtName, ctors: new Map() };
          if (Array.isArray(ctorsExpr)) {
            for (const c of ctorsExpr) {
              if (!Array.isArray(c) || typeof c[0] !== "string") continue;
              const cName = c[0];
              const fields: Array<{ name: string; sort: SExpr }> = [];
              for (let fi = 1; fi < c.length; fi++) {
                const fld = c[fi];
                if (Array.isArray(fld) && fld.length === 2 && typeof fld[0] === "string") {
                  fields.push({ name: fld[0], sort: fld[1] });
                  accessorToCtor.set(fld[0], { dt: dtName, ctor: cName, idx: fi - 1 });
                }
              }
              dtInfo.ctors.set(cName, fields);
              ctorToDt.set(cName, { dt: dtName, fields });
            }
          }
          datatypes.set(dtName, dtInfo);
        }
      } else if (head === "assert" && f.length >= 2) {
        rawAssertions.push(f[1]);
      }
    }

    // Inline non-recursive define-fun and let bindings
    const inlineExpr = (e: SExpr, env: Map<string, SExpr>, depth = 0): SExpr => {
      if (depth > 40) return e;
      if (typeof e === "string") {
        const sub = env.get(e);
        if (sub !== undefined) return sub;
        const df = defineFuns.get(e);
        if (df && df.params.length === 0) return inlineExpr(df.body, new Map(), depth + 1);
        return e;
      }
      if (e.length === 0) return e;
      if (e[0] === "let" && Array.isArray(e[1]) && e.length >= 3) {
        const nextEnv = new Map(env);
        for (const b of e[1]) {
          if (Array.isArray(b) && b.length === 2 && typeof b[0] === "string") {
            nextEnv.set(b[0], inlineExpr(b[1], env, depth + 1));
          }
        }
        return inlineExpr(e[2], nextEnv, depth + 1);
      }
      if ((e[0] === "forall" || e[0] === "exists") && Array.isArray(e[1]) && e.length >= 3) {
        const nextEnv = new Map(env);
        for (const b of e[1]) {
          if (Array.isArray(b) && typeof b[0] === "string") nextEnv.delete(b[0]);
        }
        return [e[0], e[1], inlineExpr(e[2], nextEnv, depth + 1)];
      }
      const head = e[0];
      if (typeof head === "string" && defineFuns.has(head)) {
        const df = defineFuns.get(head)!;
        if (df.params.length === e.length - 1) {
          const callEnv = new Map<string, SExpr>();
          for (let i = 0; i < df.params.length; i++) {
            callEnv.set(df.params[i].name, inlineExpr(e[i + 1], env, depth + 1));
          }
          return inlineExpr(df.body, callEnv, depth + 1);
        }
      }
      return e.map((x) => inlineExpr(x, env, depth + 1));
    };

    const assertions = rawAssertions.map((a) => simplifySExpr(inlineExpr(a, new Map()), ctorToDt, accessorToCtor));

    // Concrete evaluator (for 100%-sound SAT verification)
    const evalConcrete = (e: SExpr, env: Map<string, ConcreteVal>): ConcreteVal | undefined => {
      if (typeof e === "string") {
        if (e === "true") return true;
        if (e === "false") return false;
        if (/^-?[0-9]+$/.test(e)) return BigInt(e);
        if (e.startsWith('"') && e.endsWith('"')) return e.slice(1, -1).replace(/""/g, '"');
        if (ctorToDt.has(e) && ctorToDt.get(e)!.fields.length === 0) return { __adt: e, args: [] };
        return env.get(e);
      }
      if (e.length === 0) return undefined;
      const h = e[0];
      if (Array.isArray(h)) {
        // ((_ is Ctor) x) or ((as const ...) v)
        if (h.length === 3 && h[0] === "_" && h[1] === "is" && typeof h[2] === "string") {
          const v = evalConcrete(e[1], env);
          if (v === undefined || !isAdtVal(v)) return undefined;
          return v.__adt === h[2];
        }
        if (h.length === 3 && h[0] === "as" && h[1] === "const") {
          const dv = evalConcrete(e[1], env);
          if (dv === undefined) return undefined;
          return { __arr: new Map(), defaultVal: dv };
        }
        return undefined;
      }
      if (h === "_" && e.length === 4) {
        if (e[1] === "+zero" || e[1] === "-zero") return 0;
        if (e[1] === "+oo") return Infinity;
        if (e[1] === "-oo") return -Infinity;
        if (e[1] === "NaN") return NaN;
      }
      if (h === "fp" && e.length === 4) {
        const pv = parseSmtValue(e);
        return pv.kind === "float" ? pv.value : undefined;
      }
      if (h === "not") {
        const v = evalConcrete(e[1], env);
        return typeof v === "boolean" ? !v : undefined;
      }
      if (h === "and") {
        for (let i = 1; i < e.length; i++) {
          const v = evalConcrete(e[i], env);
          if (v === false) return false;
          if (v !== true) return undefined;
        }
        return true;
      }
      if (h === "or") {
        let sawUndef = false;
        for (let i = 1; i < e.length; i++) {
          const v = evalConcrete(e[i], env);
          if (v === true) return true;
          if (v === undefined) sawUndef = true;
        }
        return sawUndef ? undefined : false;
      }
      if (h === "=>" && e.length === 3) {
        const a = evalConcrete(e[1], env);
        if (a === false) return true;
        const b = evalConcrete(e[2], env);
        if (a === true && typeof b === "boolean") return b;
        return undefined;
      }
      if (h === "ite" && e.length === 4) {
        const c = evalConcrete(e[1], env);
        if (c === true) return evalConcrete(e[2], env);
        if (c === false) return evalConcrete(e[3], env);
        return undefined;
      }
      if (h === "=") {
        const a = evalConcrete(e[1], env);
        const b = evalConcrete(e[2], env);
        if (a === undefined || b === undefined) return undefined;
        return concreteEq(a, b);
      }
      if (h === "distinct") {
        const vals = e.slice(1).map((x) => evalConcrete(x, env));
        if (vals.some((v) => v === undefined)) return undefined;
        for (let i = 0; i < vals.length; i++) {
          for (let j = i + 1; j < vals.length; j++) {
            if (concreteEq(vals[i]!, vals[j]!)) return false;
          }
        }
        return true;
      }
      if (h === "+" || h === "-" || h === "*" || h === "div" || h === "mod" || h === "abs" || h === "<" || h === "<=" || h === ">" || h === ">=") {
        const vals = e.slice(1).map((x) => evalConcrete(x, env));
        if (vals.some((v) => typeof v !== "bigint")) return undefined;
        const ns = vals as bigint[];
        if (h === "+") return ns.reduce((a, b) => a + b, 0n);
        if (h === "-") return ns.length === 1 ? -ns[0] : ns.slice(1).reduce((a, b) => a - b, ns[0]);
        if (h === "*") return ns.reduce((a, b) => a * b, 1n);
        if (h === "abs") return ns[0] < 0n ? -ns[0] : ns[0];
        if (h === "div") {
          if (ns[1] === 0n) return 0n;
          // SMT Euclidean div
          const b = ns[1];
          const q = ns[0] / b;
          const r = ns[0] % b;
          if (r >= 0n) return q;
          return b > 0n ? q - 1n : q + 1n;
        }
        if (h === "mod") {
          if (ns[1] === 0n) return 0n;
          const b = ns[1] < 0n ? -ns[1] : ns[1];
          const r = ns[0] % b;
          return r >= 0n ? r : r + b;
        }
        if (h === "<") return ns[0] < ns[1];
        if (h === "<=") return ns[0] <= ns[1];
        if (h === ">") return ns[0] > ns[1];
        if (h === ">=") return ns[0] >= ns[1];
      }
      // IEEE-754 QF_FP operations (JS Float64 IS IEEE-754 binary64 RNE!)
      if (h === "fp.add" || h === "fp.sub" || h === "fp.mul" || h === "fp.div" || h === "fp.rem") {
        const a = evalConcrete(e[2], env);
        const b = evalConcrete(e[3], env);
        if (typeof a !== "number" || typeof b !== "number") return undefined;
        if (h === "fp.add") return a + b;
        if (h === "fp.sub") return a - b;
        if (h === "fp.mul") return a * b;
        if (h === "fp.div") return a / b;
        if (h === "fp.rem") return a % b;
      }
      if (h === "fp.neg" || h === "fp.abs" || h === "fp.sqrt") {
        const a = evalConcrete(h === "fp.sqrt" ? e[2] : e[1], env);
        if (typeof a !== "number") return undefined;
        if (h === "fp.neg") return -a;
        if (h === "fp.abs") return Math.abs(a);
        return Math.sqrt(a);
      }
      if (h === "fp.eq" || h === "fp.lt" || h === "fp.leq" || h === "fp.gt" || h === "fp.geq") {
        const a = evalConcrete(e[1], env);
        const b = evalConcrete(e[2], env);
        if (typeof a !== "number" || typeof b !== "number") return undefined;
        if (h === "fp.eq") return a === b;
        if (h === "fp.lt") return a < b;
        if (h === "fp.leq") return a <= b;
        if (h === "fp.gt") return a > b;
        return a >= b;
      }
      if (h === "fp.isNaN" || h === "fp.isInfinite" || h === "fp.isZero" || h === "fp.isNegative") {
        const a = evalConcrete(e[1], env);
        if (typeof a !== "number") return undefined;
        if (h === "fp.isNaN") return Number.isNaN(a);
        if (h === "fp.isInfinite") return !Number.isNaN(a) && !Number.isFinite(a);
        if (h === "fp.isZero") return a === 0;
        return a < 0 || Object.is(a, -0);
      }
      if (h === "select" && e.length === 3) {
        const arr = evalConcrete(e[1], env);
        const idx = evalConcrete(e[2], env);
        if (!arr || !isArrVal(arr) || idx === undefined) return undefined;
        return arr.__arr.get(concreteKey(idx)) ?? arr.defaultVal;
      }
      if (h === "store" && e.length === 4) {
        const arr = evalConcrete(e[1], env);
        const idx = evalConcrete(e[2], env);
        const val = evalConcrete(e[3], env);
        if (!arr || !isArrVal(arr) || idx === undefined || val === undefined) return undefined;
        const copy = new Map(arr.__arr);
        copy.set(concreteKey(idx), val);
        return { __arr: copy, defaultVal: arr.defaultVal };
      }
      if (ctorToDt.has(h)) {
        const args = e.slice(1).map((a) => evalConcrete(a, env));
        if (args.some((x) => x === undefined)) return undefined;
        return { __adt: h, args: args as ConcreteVal[] };
      }
      if (accessorToCtor.has(h) && e.length === 2) {
        const v = evalConcrete(e[1], env);
        const acc = accessorToCtor.get(h)!;
        if (v && isAdtVal(v) && v.__adt === acc.ctor) return v.args[acc.idx];
        return undefined;
      }
      if ((h === "forall" || h === "exists") && Array.isArray(e[1]) && e[1].length === 1) {
        // Evaluate bounded integer quantifiers directly over finite range when bounds are concrete!
        const bVar = Array.isArray(e[1][0]) ? String(e[1][0][0]) : "";
        const body = e[2];
        const bounds = extractQuantifierRange(bVar, body, env, evalConcrete);
        if (bounds && bounds.hi - bounds.lo <= 64n) {
          for (let k = bounds.lo; k < bounds.hi; k++) {
            const sub = new Map(env);
            sub.set(bVar, k);
            const r = evalConcrete(bounds.pred, sub);
            if (h === "forall" && r === false) return false;
            if (h === "exists" && r === true) return true;
            if (r === undefined) return undefined;
          }
          return h === "forall";
        }
        return undefined;
      }
      return undefined;
    };

    // --- Phase A: Sound Deductive UNSAT Proof via DPLL + Rewrite + LIA ---
    const deadline = startTime + Math.max(req.timeoutMs, 1000);
    const dedResult = proveUnsatDpll(assertions, decls, datatypes, ctorToDt, accessorToCtor, deadline);
    if (dedResult === "unsat") {
      return { result: "unsat", model: new Map(), rawOutput: "unsat", solverUsed: this.name };
    }

    // --- Phase B: Sound Counterexample Search (100% Model-Verified SAT) ---
    const modelEnv = searchConcreteModel(assertions, decls, datatypes, evalConcrete, deadline);
    if (modelEnv) {
      const model = new Map<string, SmtModelValue>();
      for (const sym of req.querySymbols) {
        const v = evalConcrete(sym, modelEnv);
        if (v !== undefined) model.set(sym, toModelValue(v));
      }
      for (const [k, v] of modelEnv.entries()) {
        if (!model.has(k)) model.set(k, toModelValue(v));
      }
      return { result: "sat", model, rawOutput: "sat", solverUsed: this.name };
    }

    return {
      result: "unknown",
      model: new Map(),
      rawOutput: "unknown",
      solverUsed: this.name,
      reason: "Built-in solver could not decide VC (install z3 or cvc5 for full SMT support)",
    };
  }
}

function extractQuantifierRange(
  varName: string,
  body: SExpr,
  env: Map<string, ConcreteVal>,
  evalC: (e: SExpr, env: Map<string, ConcreteVal>) => ConcreteVal | undefined
): { lo: bigint; hi: bigint; pred: SExpr } | undefined {
  // Pattern: (=> (and (<= lo v) (< v hi)) pred) or (and (and (<= lo v) (< v hi)) pred)
  if (!Array.isArray(body) || body.length !== 3) return undefined;
  if (body[0] !== "=>" && body[0] !== "and") return undefined;
  const guard = body[1];
  const pred = body[2];
  if (!Array.isArray(guard) || guard[0] !== "and" || guard.length !== 3) return undefined;
  const g1 = guard[1];
  const g2 = guard[2];
  if (Array.isArray(g1) && g1[0] === "<=" && g1[2] === varName && Array.isArray(g2) && g2[0] === "<" && g2[1] === varName) {
    const lo = evalC(g1[1], env);
    const hi = evalC(g2[2], env);
    if (typeof lo === "bigint" && typeof hi === "bigint") {
      return { lo, hi, pred };
    }
  }
  return undefined;
}

function simplifySExpr(
  e: SExpr,
  ctorToDt: Map<string, { dt: string; fields: Array<{ name: string; sort: SExpr }> }>,
  accessorToCtor: Map<string, { dt: string; ctor: string; idx: number }>
): SExpr {
  if (typeof e === "string") return e;
  if (e.length === 0) return e;
  const simp = e.map((x) => simplifySExpr(x, ctorToDt, accessorToCtor));
  const h = simp[0];

  // Boolean simplifications
  if (h === "not" && simp.length === 2) {
    if (simp[1] === "true") return "false";
    if (simp[1] === "false") return "true";
    if (Array.isArray(simp[1]) && simp[1][0] === "not") return simp[1][1];
  }
  if (h === "and") {
    const flat: SExpr[] = [];
    for (let i = 1; i < simp.length; i++) {
      if (simp[i] === "false") return "false";
      if (simp[i] === "true") continue;
      if (Array.isArray(simp[i]) && simp[i][0] === "and") flat.push(...(simp[i] as SExpr[]).slice(1));
      else flat.push(simp[i]);
    }
    if (flat.length === 0) return "true";
    if (flat.length === 1) return flat[0];
    return ["and", ...flat];
  }
  if (h === "or") {
    const flat: SExpr[] = [];
    for (let i = 1; i < simp.length; i++) {
      if (simp[i] === "true") return "true";
      if (simp[i] === "false") continue;
      if (Array.isArray(simp[i]) && simp[i][0] === "or") flat.push(...(simp[i] as SExpr[]).slice(1));
      else flat.push(simp[i]);
    }
    if (flat.length === 0) return "false";
    if (flat.length === 1) return flat[0];
    return ["or", ...flat];
  }
  if (h === "=>" && simp.length === 3) {
    if (simp[1] === "false" || simp[2] === "true") return "true";
    if (simp[1] === "true") return simp[2];
    if (simp[2] === "false") return simplifySExpr(["not", simp[1]], ctorToDt, accessorToCtor);
  }
  if (h === "ite" && simp.length === 4) {
    if (simp[1] === "true") return simp[2];
    if (simp[1] === "false") return simp[3];
    if (formatSExpr(simp[2]) === formatSExpr(simp[3])) return simp[2];
  }
  if (h === "=" && simp.length === 3) {
    if (formatSExpr(simp[1]) === formatSExpr(simp[2])) return "true";
    if (simp[1] === "true") return simp[2];
    if (simp[2] === "true") return simp[1];
    if (simp[1] === "false") return simplifySExpr(["not", simp[2]], ctorToDt, accessorToCtor);
    if (simp[2] === "false") return simplifySExpr(["not", simp[1]], ctorToDt, accessorToCtor);
    // ADT constructor equality / distinctness
    const c1 = typeof simp[1] === "string" ? simp[1] : Array.isArray(simp[1]) && typeof simp[1][0] === "string" ? simp[1][0] : undefined;
    const c2 = typeof simp[2] === "string" ? simp[2] : Array.isArray(simp[2]) && typeof simp[2][0] === "string" ? simp[2][0] : undefined;
    if (c1 && c2 && ctorToDt.has(c1) && ctorToDt.has(c2)) {
      if (c1 !== c2) return "false";
      const a1 = Array.isArray(simp[1]) ? simp[1].slice(1) : [];
      const a2 = Array.isArray(simp[2]) ? simp[2].slice(1) : [];
      if (a1.length === 0) return "true";
      return simplifySExpr(["and", ...a1.map((x, i) => ["=", x, a2[i]])], ctorToDt, accessorToCtor);
    }
  }
  // ADT tester ((_ is C) (C2 ...))
  if (Array.isArray(h) && h.length === 3 && h[0] === "_" && h[1] === "is" && typeof h[2] === "string" && simp.length === 2) {
    const arg = simp[1];
    const c = typeof arg === "string" ? arg : Array.isArray(arg) && typeof arg[0] === "string" ? arg[0] : undefined;
    if (c && ctorToDt.has(c)) return c === h[2] ? "true" : "false";
  }
  // ADT accessor (field (C ...))
  if (typeof h === "string" && accessorToCtor.has(h) && simp.length === 2) {
    const acc = accessorToCtor.get(h)!;
    const arg = simp[1];
    if (Array.isArray(arg) && arg[0] === acc.ctor && arg.length > acc.idx + 1) {
      return arg[acc.idx + 1];
    }
  }
  // Array Read-over-Write on syntactically identical indices: (select (store A i v) i) -> v
  if (h === "select" && simp.length === 3 && Array.isArray(simp[1])) {
    const arr = simp[1];
    if (arr[0] === "store" && arr.length === 4 && formatSExpr(arr[2]) === formatSExpr(simp[2])) {
      return arr[3];
    }
    if (Array.isArray(arr[0]) && arr[0][0] === "as" && arr[0][1] === "const" && arr.length === 2) {
      return arr[1];
    }
  }
  // Constant FP simplification (exact IEEE-754)
  if (typeof h === "string" && h.startsWith("fp.")) {
    const fpVal = tryEvalConstFp(simp);
    if (fpVal !== undefined) {
      if (typeof fpVal === "boolean") return fpVal ? "true" : "false";
      return parseSExprs(f64ToSmtFp(fpVal))[0];
    }
  }

  return simp;
}

function tryEvalConstFp(e: SExpr): number | boolean | undefined {
  if (typeof e === "string") return undefined;
  const h = e[0];
  if (h === "fp" || (h === "_" && e.length === 4)) {
    const pv = parseSmtValue(e);
    return pv.kind === "float" ? pv.value : undefined;
  }
  if (h === "fp.add" || h === "fp.sub" || h === "fp.mul" || h === "fp.div" || h === "fp.rem") {
    const a = tryEvalConstFp(e[2]);
    const b = tryEvalConstFp(e[3]);
    if (typeof a !== "number" || typeof b !== "number") return undefined;
    if (h === "fp.add") return a + b;
    if (h === "fp.sub") return a - b;
    if (h === "fp.mul") return a * b;
    if (h === "fp.div") return a / b;
    return a % b;
  }
  if (h === "fp.neg" || h === "fp.abs" || h === "fp.sqrt") {
    const a = tryEvalConstFp(h === "fp.sqrt" ? e[2] : e[1]);
    if (typeof a !== "number") return undefined;
    if (h === "fp.neg") return -a;
    if (h === "fp.abs") return Math.abs(a);
    return Math.sqrt(a);
  }
  if (h === "fp.eq" || h === "fp.lt" || h === "fp.leq" || h === "fp.gt" || h === "fp.geq") {
    const a = tryEvalConstFp(e[1]);
    const b = tryEvalConstFp(e[2]);
    if (typeof a !== "number" || typeof b !== "number") return undefined;
    if (h === "fp.eq") return a === b;
    if (h === "fp.lt") return a < b;
    if (h === "fp.leq") return a <= b;
    if (h === "fp.gt") return a > b;
    return a >= b;
  }
  if (h === "fp.isNaN" || h === "fp.isInfinite" || h === "fp.isZero" || h === "fp.isNegative") {
    const a = tryEvalConstFp(e[1]);
    if (typeof a !== "number") return undefined;
    if (h === "fp.isNaN") return Number.isNaN(a);
    if (h === "fp.isInfinite") return !Number.isNaN(a) && !Number.isFinite(a);
    if (h === "fp.isZero") return a === 0;
    return a < 0 || Object.is(a, -0);
  }
  return undefined;
}

function exprToLin(e: SExpr, subst: Map<string, SExpr>): LinExpr | undefined {
  if (typeof e === "string") {
    if (/^-?[0-9]+$/.test(e)) return linConst(BigInt(e));
    if (e === "true" || e === "false") return undefined;
    if (subst.has(e)) return exprToLin(subst.get(e)!, subst);
    return linVar(e);
  }
  if (e.length === 0) return undefined;
  const h = e[0];
  if (h === "+") {
    let acc = linConst(0n);
    for (let i = 1; i < e.length; i++) {
      const sub = exprToLin(e[i], subst);
      if (!sub) return undefined;
      acc = linAdd(acc, sub);
    }
    return acc;
  }
  if (h === "-") {
    if (e.length === 2) {
      const sub = exprToLin(e[1], subst);
      return sub ? linScale(sub, -1n) : undefined;
    }
    let acc = exprToLin(e[1], subst);
    if (!acc) return undefined;
    for (let i = 2; i < e.length; i++) {
      const sub = exprToLin(e[i], subst);
      if (!sub) return undefined;
      acc = linAdd(acc, sub, -1n);
    }
    return acc;
  }
  if (h === "*" && e.length === 3) {
    const l = exprToLin(e[1], subst);
    const r = exprToLin(e[2], subst);
    if (!l || !r) return undefined;
    if (l.terms.size === 0) return linScale(r, l.constTerm);
    if (r.terms.size === 0) return linScale(l, r.constTerm);
    // Nonlinear product treated as opaque term key (sound over-approximation!)
    return linVar(`__term:${formatSExpr(e)}`);
  }
  // Treat uninterpreted / select / accessor terms as opaque integer variables (sound!)
  return linVar(`__term:${formatSExpr(e)}`);
}

function substituteExpr(e: SExpr, target: string, replacement: SExpr): SExpr {
  if (typeof e === "string") return e === target ? replacement : e;
  if (e.length > 0 && (e[0] === "forall" || e[0] === "exists") && Array.isArray(e[1])) {
    const bound = new Set(e[1].map((b) => (Array.isArray(b) ? String(b[0]) : "")));
    if (bound.has(target)) return e;
  }
  return e.map((x) => substituteExpr(x, target, replacement));
}

function proveUnsatDpll(
  assertions: SExpr[],
  decls: Map<string, DeclInfo>,
  datatypes: Map<string, DatatypeInfo>,
  ctorToDt: Map<string, { dt: string; fields: Array<{ name: string; sort: SExpr }> }>,
  accessorToCtor: Map<string, { dt: string; ctor: string; idx: number }>,
  deadline: number
): "unsat" | "unknown" {
  let branches = 0;
  const maxBranches = 256;

  // Rewrite `not` inward (NNF)
  const nnf = (e: SExpr, neg: boolean): SExpr => {
    const s = simplifySExpr(e, ctorToDt, accessorToCtor);
    if (!neg) {
      if (Array.isArray(s) && s[0] === "not") return nnf(s[1], true);
      if (Array.isArray(s) && s[0] === "=>") return ["or", nnf(s[1], true), nnf(s[2], false)];
      if (Array.isArray(s) && s[0] === "and") return ["and", ...s.slice(1).map((x) => nnf(x, false))];
      if (Array.isArray(s) && s[0] === "or") return ["or", ...s.slice(1).map((x) => nnf(x, false))];
      return s;
    }
    if (s === "true") return "false";
    if (s === "false") return "true";
    if (Array.isArray(s)) {
      const h = s[0];
      if (h === "not") return nnf(s[1], false);
      if (h === "and") return ["or", ...s.slice(1).map((x) => nnf(x, true))];
      if (h === "or") return ["and", ...s.slice(1).map((x) => nnf(x, true))];
      if (h === "=>") return ["and", nnf(s[1], false), nnf(s[2], true)];
      if (h === "ite") return ["ite", s[1], nnf(s[2], true), nnf(s[3], true)];
      if (h === "<") return [">=", s[1], s[2]];
      if (h === "<=") return [">", s[1], s[2]];
      if (h === ">") return ["<=", s[1], s[2]];
      if (h === ">=") return ["<", s[1], s[2]];
      // Skolemize negated forall: not (forall ((x T)) body) => body[x := sk_x] negated!
      if (h === "forall" && Array.isArray(s[1]) && s[1].length === 1 && Array.isArray(s[1][0])) {
        const vName = String(s[1][0][0]);
        const sk = `__sk_${vName}_${++branches}`;
        return nnf(substituteExpr(s[2], vName, sk), true);
      }
    }
    return ["not", s];
  };

  // Find first `ite` or `(select (store A i v) j)` inside expression to case-split cleanly
  const findSplit = (e: SExpr): { kind: "ite"; cond: SExpr } | { kind: "row"; i: SExpr; j: SExpr } | undefined => {
    if (typeof e === "string") return undefined;
    if (e[0] === "forall" || e[0] === "exists") return undefined;
    if (e[0] === "ite" && e.length === 4) return { kind: "ite", cond: e[1] };
    if (e[0] === "select" && e.length === 3 && Array.isArray(e[1]) && e[1][0] === "store" && e[1].length === 4) {
      if (formatSExpr(e[1][2]) !== formatSExpr(e[2])) {
        return { kind: "row", i: e[1][2], j: e[2] };
      }
    }
    for (let k = 1; k < e.length; k++) {
      const sub = findSplit(e[k]);
      if (sub) return sub;
    }
    return undefined;
  };

  const replaceSelectStore = (e: SExpr, iStr: string, jStr: string, equal: boolean): SExpr => {
    if (typeof e === "string") return e;
    if (e[0] === "select" && e.length === 3 && Array.isArray(e[1]) && e[1][0] === "store" && e[1].length === 4) {
      if (formatSExpr(e[1][2]) === iStr && formatSExpr(e[2]) === jStr) {
        return equal
          ? replaceSelectStore(e[1][3], iStr, jStr, equal)
          : replaceSelectStore(["select", e[1][1], e[2]], iStr, jStr, equal);
      }
    }
    return e.map((x) => replaceSelectStore(x, iStr, jStr, equal));
  };

  const replaceCond = (e: SExpr, condStr: string, val: "true" | "false"): SExpr => {
    if (formatSExpr(e) === condStr) return val;
    if (typeof e === "string") return e;
    return e.map((x) => replaceCond(x, condStr, val));
  };

  const solveCube = (rawClauses: SExpr[], depth: number): "unsat" | "unknown" => {
    if (Date.now() > deadline || branches > maxBranches || depth > 40) return "unknown";

    // Flatten conjunctions
    const clauses: SExpr[] = [];
    const queue = [...rawClauses];
    while (queue.length > 0) {
      const c = simplifySExpr(queue.pop()!, ctorToDt, accessorToCtor);
      if (c === "false") return "unsat";
      if (c === "true") continue;
      if (Array.isArray(c) && c[0] === "and") {
        for (let i = c.length - 1; i >= 1; i--) queue.push(c[i]);
      } else {
        clauses.push(c);
      }
    }

    // Direct contradiction check: `P` and `(not P)`
    const posSet = new Set<string>();
    const negSet = new Set<string>();
    for (const c of clauses) {
      if (Array.isArray(c) && c[0] === "not") {
        const s = formatSExpr(c[1]);
        if (posSet.has(s)) return "unsat";
        negSet.add(s);
      } else {
        const s = formatSExpr(c);
        if (negSet.has(s)) return "unsat";
        posSet.add(s);
      }
    }

    // Unit propagation for boolean atoms (`x`, `(not x)`) and simple symbol equalities `(= x val)`
    for (const c of clauses) {
      if (typeof c === "string" && c !== "true" && c !== "false") {
        const next = clauses.map((x) => (x === c ? "true" : replaceCond(x, c, "true")));
        if (next.some((x, idx) => formatSExpr(x) !== formatSExpr(clauses[idx]))) {
          return solveCube(next, depth + 1);
        }
      }
      if (Array.isArray(c) && c[0] === "not" && typeof c[1] === "string") {
        const atom = c[1];
        const next = clauses.map((x) => (formatSExpr(x) === formatSExpr(c) ? "true" : replaceCond(x, atom, "false")));
        if (next.some((x, idx) => formatSExpr(x) !== formatSExpr(clauses[idx]))) {
          return solveCube(next, depth + 1);
        }
      }
      // Simple variable = constant or variable = ADT constructor propagation
      if (Array.isArray(c) && c[0] === "=" && c.length === 3) {
        const [a, b] = [c[1], c[2]];
        if (typeof a === "string" && !/^-?[0-9]+$/.test(a) && !ctorToDt.has(a)) {
          const bStr = formatSExpr(b);
          if (!bStr.includes(a)) {
            const next = clauses.map((x) => (x === c ? "true" : substituteExpr(x, a, b)));
            if (next.some((x, idx) => formatSExpr(x) !== formatSExpr(clauses[idx]))) {
              return solveCube(next, depth + 1);
            }
          }
        } else if (typeof b === "string" && !/^-?[0-9]+$/.test(b) && !ctorToDt.has(b)) {
          const aStr = formatSExpr(a);
          if (!aStr.includes(b)) {
            const next = clauses.map((x) => (x === c ? "true" : substituteExpr(x, b, a)));
            if (next.some((x, idx) => formatSExpr(x) !== formatSExpr(clauses[idx]))) {
              return solveCube(next, depth + 1);
            }
          }
        }
      }
    }

    // Instantiate universal hypotheses `(forall ((i Int)) ...)` at ground terms appearing in the cube (sound weakening!)
    const groundTerms = collectIntTerms(clauses);
    const extraInsts: SExpr[] = [];
    for (const c of clauses) {
      if (Array.isArray(c) && c[0] === "forall" && Array.isArray(c[1]) && c[1].length === 1 && Array.isArray(c[1][0])) {
        const vName = String(c[1][0][0]);
        for (const t of groundTerms) {
          const inst = nnf(substituteExpr(c[2], vName, t), false);
          const instStr = formatSExpr(inst);
          if (!posSet.has(instStr)) {
            extraInsts.push(inst);
            posSet.add(instStr);
          }
        }
      }
    }
    if (extraInsts.length > 0 && depth < 15) {
      // Remove the forall after instantiating once at all current ground terms (sound!)
      const remaining = clauses.filter((c) => !(Array.isArray(c) && c[0] === "forall"));
      return solveCube([...remaining, ...extraInsts], depth + 1);
    }

    // Quick LIA + integer-disjointness contradiction check BEFORE expensive heap store splitting!
    {
      const quickIneqs: LinIneq[] = [];
      const emptySubst = new Map<string, SExpr>();
      const neqConst = new Map<string, Set<bigint>>();
      const loBound = new Map<string, bigint>();
      const hiBound = new Map<string, bigint>();

      for (const c of clauses) {
        if (!Array.isArray(c)) continue;
        if (c[0] === "not" && Array.isArray(c[1]) && c[1][0] === "=" && c[1].length === 3) {
          const [a, b] = [c[1][1], c[1][2]];
          if (typeof a === "string" && typeof b === "string") {
            if (/^-?[0-9]+$/.test(a) && !/^-?[0-9]+$/.test(b)) {
              const s = neqConst.get(b) ?? new Set<bigint>();
              s.add(BigInt(a));
              neqConst.set(b, s);
            } else if (/^-?[0-9]+$/.test(b) && !/^-?[0-9]+$/.test(a)) {
              const s = neqConst.get(a) ?? new Set<bigint>();
              s.add(BigInt(b));
              neqConst.set(a, s);
            }
          }
          continue;
        }
        if (c.length === 3 && (c[0] === "<" || c[0] === "<=" || c[0] === ">" || c[0] === ">=" || c[0] === "=")) {
          const l = exprToLin(c[1], emptySubst);
          const r = exprToLin(c[2], emptySubst);
          if (!l || !r) continue;
          if (c[0] === "<=") quickIneqs.push(normalizeIneq(linAdd(l, r, -1n)));
          else if (c[0] === "<") quickIneqs.push(normalizeIneq(linAdd(linAdd(l, r, -1n), linConst(1n))));
          else if (c[0] === ">=") quickIneqs.push(normalizeIneq(linAdd(r, l, -1n)));
          else if (c[0] === ">") quickIneqs.push(normalizeIneq(linAdd(linAdd(r, l, -1n), linConst(1n))));
          else if (c[0] === "=") {
            quickIneqs.push(normalizeIneq(linAdd(l, r, -1n)));
            quickIneqs.push(normalizeIneq(linAdd(r, l, -1n)));
          }
        }
      }

      // Immediate constant contradiction (e.g. `30 <= 0` => `0 <= -30`) before any splitting!
      for (const iq of quickIneqs) {
        if (iq.terms.size === 0 && iq.rhs < 0n) return "unsat";
      }

      // Extract tight single-variable integer bounds [lo, hi] and check if all integers in [lo, hi] are excluded by neqConst!
      for (const iq of quickIneqs) {
        if (iq.terms.size === 1) {
          const [[v, coeff]] = Array.from(iq.terms.entries());
          if (coeff === 1n) {
            const prev = hiBound.get(v);
            if (prev === undefined || iq.rhs < prev) hiBound.set(v, iq.rhs);
          } else if (coeff === -1n) {
            const lb = -iq.rhs;
            const prev = loBound.get(v);
            if (prev === undefined || lb > prev) loBound.set(v, lb);
          }
        }
      }
      for (const [v, excl] of neqConst.entries()) {
        const lo = loBound.get(v);
        const hi = hiBound.get(v);
        if (lo !== undefined && hi !== undefined && hi - lo <= 32n) {
          let anyAllowed = false;
          for (let k = lo; k <= hi; k++) {
            if (!excl.has(k)) {
              anyAllowed = true;
              break;
            }
          }
          if (!anyAllowed) return "unsat";
        }
      }
    }

    // Case-split on `ite` or Read-over-Write `(select (store A i v) j)`
    // Scan from the negated goal (end of clauses) backwards so goal-relevant splits happen first!
    for (let ci = clauses.length - 1; ci >= 0; ci--) {
      const sp = findSplit(clauses[ci]);
      if (sp) {
        branches += 2;
        if (sp.kind === "ite") {
          const cs = formatSExpr(sp.cond);
          const r1 = solveCube([nnf(sp.cond, false), ...clauses.map((x) => replaceCond(x, cs, "true"))], depth + 1);
          if (r1 !== "unsat") return "unknown";
          return solveCube([nnf(sp.cond, true), ...clauses.map((x) => replaceCond(x, cs, "false"))], depth + 1);
        } else {
          const is = formatSExpr(sp.i);
          const js = formatSExpr(sp.j);
          const r1 = solveCube(
            [["=", sp.i, sp.j], ...clauses.map((x) => replaceSelectStore(x, is, js, true))],
            depth + 1
          );
          if (r1 !== "unsat") return "unknown";
          return solveCube(
            [["not", ["=", sp.i, sp.j]], ...clauses.map((x) => replaceSelectStore(x, is, js, false))],
            depth + 1
          );
        }
      }
    }

    // Case-split on top-level `or`
    const orIdx = clauses.findIndex((c) => Array.isArray(c) && c[0] === "or");
    if (orIdx !== -1) {
      const orClause = clauses[orIdx] as SExpr[];
      const rest = [...clauses.slice(0, orIdx), ...clauses.slice(orIdx + 1)];
      branches += orClause.length - 1;
      for (let i = 1; i < orClause.length; i++) {
        const sub = solveCube([orClause[i], ...rest], depth + 1);
        if (sub !== "unsat") return "unknown";
      }
      return "unsat";
    }

    // Case-split on `(not (= a b))` for integer terms -> `(or (< a b) (> a b))`
    const neqIdx = clauses.findIndex((c) => {
      if (!Array.isArray(c) || c[0] !== "not" || !Array.isArray(c[1]) || c[1][0] !== "=") return false;
      const lhs = exprToLin(c[1][1], new Map());
      const rhs = exprToLin(c[1][2], new Map());
      return Boolean(lhs && rhs);
    });
    if (neqIdx !== -1) {
      const eq = (clauses[neqIdx] as SExpr[])[1] as SExpr[];
      const rest = [...clauses.slice(0, neqIdx), ...clauses.slice(neqIdx + 1)];
      branches += 2;
      const r1 = solveCube([["<", eq[1], eq[2]], ...rest], depth + 1);
      if (r1 !== "unsat") return "unknown";
      return solveCube([[">", eq[1], eq[2]], ...rest], depth + 1);
    }

    // Check finite-enum datatype exhaustiveness: if `((_ is C1) x)` is false for all ctors of `x`'s datatype -> unsat!
    for (const [vName, dInfo] of decls.entries()) {
      const dt = typeof dInfo.sort === "string" ? datatypes.get(dInfo.sort) : undefined;
      if (!dt || dt.ctors.size === 0) continue;
      let allElim = true;
      for (const ctor of dt.ctors.keys()) {
        const testerStr = `((_ is ${ctor}) ${vName})`;
        if (!negSet.has(testerStr)) {
          allElim = false;
          break;
        }
      }
      if (allElim) return "unsat";
    }

    // Pure conjunctive cube: collect all linear integer inequalities & check exact LIA feasibility!
    const ineqs: LinIneq[] = [];
    const emptySubst = new Map<string, SExpr>();

    // Sound Euclidean division axioms for any `(div a b)` term appearing in the cube:
    // If `a >= 0` and `b >= 1`, then `0 <= (div a b) <= a`!
    const divTerms: Array<{ term: SExpr; a: SExpr; b: SExpr }> = [];
    const collectDivs = (e: SExpr): void => {
      if (typeof e === "string" || e.length === 0) return;
      if (e[0] === "div" && e.length === 3) divTerms.push({ term: e, a: e[1], b: e[2] });
      for (let i = 1; i < e.length; i++) collectDivs(e[i]);
    };
    clauses.forEach(collectDivs);

    for (const c of clauses) {
      if (!Array.isArray(c) || c.length !== 3) continue;
      const op = c[0];
      if (op === "<" || op === "<=" || op === ">" || op === ">=" || op === "=") {
        const l = exprToLin(c[1], emptySubst);
        const r = exprToLin(c[2], emptySubst);
        if (!l || !r) continue;
        if (op === "<=") {
          ineqs.push(normalizeIneq(linAdd(l, r, -1n)));
        } else if (op === "<") {
          ineqs.push(normalizeIneq(linAdd(linAdd(l, r, -1n), linConst(1n))));
        } else if (op === ">=") {
          ineqs.push(normalizeIneq(linAdd(r, l, -1n)));
        } else if (op === ">") {
          ineqs.push(normalizeIneq(linAdd(linAdd(r, l, -1n), linConst(1n))));
        } else if (op === "=") {
          ineqs.push(normalizeIneq(linAdd(l, r, -1n)));
          ineqs.push(normalizeIneq(linAdd(r, l, -1n)));
        }
      }
    }

    // Add sound Euclidean division bounds when `a >= 0` and `b > 0` are implied by `ineqs`
    for (const dt of divTerms) {
      const aLin = exprToLin(dt.a, emptySubst);
      const bLin = exprToLin(dt.b, emptySubst);
      const qLin = exprToLin(dt.term, emptySubst);
      if (aLin && bLin && qLin) {
        const aNonNeg = checkLinearIneqs([...ineqs, normalizeIneq(linAdd(aLin, linConst(1n)))]) === "unsat"; // a <= -1 unsat => a >= 0
        const bPos = checkLinearIneqs([...ineqs, normalizeIneq(bLin)]) === "unsat"; // b <= 0 unsat => b >= 1
        if (aNonNeg && bPos) {
          ineqs.push(normalizeIneq(linScale(qLin, -1n))); // 0 <= div(a, b)
          ineqs.push(normalizeIneq(linAdd(qLin, aLin, -1n))); // div(a, b) <= a
        }
      }
    }

    if (ineqs.length > 0 && checkLinearIneqs(ineqs) === "unsat") {
      return "unsat";
    }

    return "unknown";
  };

  const nnfAssertions = assertions.map((a) => nnf(a, false));
  return solveCube(nnfAssertions, 0);
}

function collectIntTerms(clauses: SExpr[]): SExpr[] {
  const out: SExpr[] = [];
  const seen = new Set<string>();
  const add = (e: SExpr): void => {
    const s = formatSExpr(e);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(e);
    }
  };
  const walk = (e: SExpr): void => {
    if (typeof e === "string") {
      if (/^-?[0-9]+$/.test(e) || e.startsWith("__sk_")) add(e);
      return;
    }
    if (e.length === 0 || e[0] === "forall" || e[0] === "exists") return;
    if (e[0] === "select" && e.length === 3) {
      add(e[2]);
    }
    for (let i = 1; i < e.length; i++) walk(e[i]);
  };
  for (const c of clauses) walk(c);
  if (out.length === 0) add("0");
  return out.slice(0, 12);
}

function searchConcreteModel(
  assertions: SExpr[],
  decls: Map<string, DeclInfo>,
  datatypes: Map<string, DatatypeInfo>,
  evalC: (e: SExpr, env: Map<string, ConcreteVal>) => ConcreteVal | undefined,
  deadline: number
): Map<string, ConcreteVal> | undefined {
  // Collect integer/float/string constants mentioned in assertions for smart boundary seeding
  const intSeeds = new Set<bigint>([0n, 1n, -1n, 2n, -2n, 5n, 10n, 50n, 100n, 9007199254740991n, 9007199254740992n]);
  const fpSeeds = new Set<number>([0, 1, -1, 0.5, 0.1, 0.2, 1e308, -1e308]);
  const strSeeds = new Set<string>(["", "a", "b"]);

  const harvestSeeds = (e: SExpr): void => {
    if (typeof e === "string") {
      if (/^-?[0-9]+$/.test(e)) {
        const v = BigInt(e);
        intSeeds.add(v);
        intSeeds.add(v - 1n);
        intSeeds.add(v + 1n);
      } else if (e.startsWith('"') && e.endsWith('"')) {
        strSeeds.add(e.slice(1, -1));
      }
      return;
    }
    if (e[0] === "fp") {
      const pv = parseSmtValue(e);
      if (pv.kind === "float" && Number.isFinite(pv.value)) fpSeeds.add(pv.value);
      return;
    }
    for (const x of e) harvestSeeds(x);
  };
  assertions.forEach(harvestSeeds);

  const declList = Array.from(decls.values());
  const intPool = Array.from(intSeeds).slice(0, 14);
  const fpPool = Array.from(fpSeeds).slice(0, 8);
  const strPool = Array.from(strSeeds).slice(0, 4);

  const makeCandidates = (sort: SExpr, depth = 0): ConcreteVal[] => {
    if (sort === "Bool") return [true, false];
    if (sort === "Int") return intPool;
    if (sort === "String") return strPool;
    if (Array.isArray(sort) && sort[0] === "_" && sort[1] === "FloatingPoint") return fpPool;
    if (Array.isArray(sort) && sort[0] === "Array") {
      const valSort = sort[2];
      const baseVals = depth < 1 ? makeCandidates(valSort, depth + 1).slice(0, 3) : [0n];
      const out: ConcreteVal[] = [];
      for (const dv of baseVals) {
        out.push({ __arr: new Map(), defaultVal: dv });
      }
      // Also allow 1-entry customized arrays for heap/array counterexamples
      if (baseVals.length >= 2) {
        const m = new Map<string, ConcreteVal>();
        m.set("i:0", baseVals[1]);
        out.push({ __arr: m, defaultVal: baseVals[0] });
        const m2 = new Map<string, ConcreteVal>();
        m2.set("i:0", baseVals[0]);
        m2.set("i:1", baseVals[1]);
        out.push({ __arr: m2, defaultVal: baseVals[0] });
      }
      return out;
    }
    if (typeof sort === "string" && datatypes.has(sort) && depth < 2) {
      const dt = datatypes.get(sort)!;
      const out: ConcreteVal[] = [];
      for (const [cName, fields] of dt.ctors.entries()) {
        if (fields.length === 0) {
          out.push({ __adt: cName, args: [] });
        } else {
          const fieldCands = fields.map((f) => makeCandidates(f.sort, depth + 1).slice(0, 3));
          // Cartesian product capped at 6 per ctor
          const build = (idx: number, acc: ConcreteVal[]): void => {
            if (out.length >= 12) return;
            if (idx === fields.length) {
              out.push({ __adt: cName, args: [...acc] });
              return;
            }
            for (const c of fieldCands[idx]) {
              acc.push(c);
              build(idx + 1, acc);
              acc.pop();
            }
          };
          build(0, []);
        }
      }
      return out;
    }
    return [0n];
  };

  // Extract direct equalities `(= var const)` AND derived equalities `(= var expr)` (e.g. post-call heap values)
  // so DFS only searches independent inputs and computes derived vars deterministically!
  const pinned = new Map<string, ConcreteVal>();
  const derivedDefs: Array<{ name: string; rhs: SExpr }> = [];
  const derivedSet = new Set<string>();
  const flatAsserts: SExpr[] = [];
  const flattenAnd = (e: SExpr): void => {
    if (Array.isArray(e) && e[0] === "and") {
      for (let i = 1; i < e.length; i++) flattenAnd(e[i]);
    } else {
      flatAsserts.push(e);
    }
  };
  assertions.forEach(flattenAnd);

  // Pull out equalities inside `(not (=> (and ...) goal))` -> `(and ... (not goal))`
  const expandedAsserts: SExpr[] = [];
  for (const a of flatAsserts) {
    if (Array.isArray(a) && a[0] === "not" && Array.isArray(a[1]) && a[1][0] === "=>") {
      flattenAnd(a[1][1]);
      expandedAsserts.push(a[1][1]);
    }
  }
  void expandedAsserts;

  for (const a of flatAsserts) {
    if (Array.isArray(a) && a[0] === "=" && a.length === 3) {
      if (typeof a[1] === "string" && decls.has(a[1])) {
        const v = evalC(a[2], new Map());
        if (v !== undefined) {
          pinned.set(a[1], v);
        } else if (!derivedSet.has(a[1]) && !formatSExpr(a[2]).includes(a[1]) && a[1].startsWith("__")) {
          derivedSet.add(a[1]);
          derivedDefs.push({ name: a[1], rhs: a[2] });
        }
      } else if (typeof a[2] === "string" && decls.has(a[2])) {
        const v = evalC(a[1], new Map());
        if (v !== undefined) {
          pinned.set(a[2], v);
        } else if (!derivedSet.has(a[2]) && !formatSExpr(a[1]).includes(a[2]) && a[2].startsWith("__")) {
          derivedSet.add(a[2]);
          derivedDefs.push({ name: a[2], rhs: a[1] });
        }
      }
    }
  }

  // Only search over variables actually referenced in assertions
  const usedSyms = new Set<string>();
  const collectUsed = (e: SExpr): void => {
    if (typeof e === "string") {
      if (decls.has(e)) usedSyms.add(e);
      return;
    }
    for (const x of e) collectUsed(x);
  };
  assertions.forEach(collectUsed);

  const varCandidates = declList
    .filter((d) => usedSyms.has(d.name) && !derivedSet.has(d.name))
    .map((d) => ({
      name: d.name,
      vals: pinned.has(d.name) ? [pinned.get(d.name)!] : makeCandidates(d.sort),
    }));

  const env = new Map<string, ConcreteVal>();
  let checks = 0;
  const maxChecks = 8000;

  const evalDerived = (): void => {
    for (const def of derivedDefs) {
      const dv = evalC(def.rhs, env);
      if (dv !== undefined) env.set(def.name, dv);
      else env.delete(def.name);
    }
  };

  const checkPartialConsistent = (): boolean => {
    evalDerived();
    for (const a of flatAsserts) {
      if (evalC(a, env) === false) return false;
    }
    return true;
  };

  const checkAll = (): boolean => {
    evalDerived();
    for (const a of assertions) {
      if (evalC(a, env) !== true) return false;
    }
    return true;
  };

  // Backtracking search with immediate partial-assignment pruning
  const dfs = (idx: number): boolean => {
    if (checks >= maxChecks || Date.now() > deadline) return false;
    if (idx === varCandidates.length) {
      checks++;
      return checkAll();
    }
    const vc = varCandidates[idx];
    const limit = varCandidates.length > 5 ? Math.min(vc.vals.length, 5) : vc.vals.length;
    for (let i = 0; i < limit; i++) {
      env.set(vc.name, vc.vals[i]);
      if (checkPartialConsistent() && dfs(idx + 1)) return true;
    }
    env.delete(vc.name);
    return false;
  };

  if (dfs(0)) return new Map(env);

  // Randomized fallback over full candidate pool for larger variable counts
  let seed = 0x51a7c0de;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let trial = 0; trial < 2500 && Date.now() <= deadline; trial++) {
    env.clear();
    for (const vc of varCandidates) {
      // Half the time test aliasing between Int/Ref variables!
      if (trial % 4 === 0 && vc.vals.length > 0 && typeof vc.vals[0] === "bigint") {
        env.set(vc.name, vc.vals[0]);
      } else {
        env.set(vc.name, vc.vals[nextRand() % vc.vals.length]);
      }
    }
    if (checkAll()) return new Map(env);
  }

  return undefined;
}

export function createSmtSolver(preferred?: string): SmtSolverBackend {
  if (preferred === "builtin") {
    return new BuiltinSmtSolver();
  }
  const ext = detectExternalSolver(preferred);
  if (ext) {
    return new ExternalSmtSolver(ext);
  }
  if (preferred && preferred !== "auto") {
    throw new Error(
      `SMT solver '${preferred}' not found on PATH. Install Z3 (https://github.com/Z3Prover/z3) or cvc5, set SPL_SMT_SOLVER, or pass --solver builtin.`
    );
  }
  return new BuiltinSmtSolver();
}
