// SPL v6 Formal Verification Orchestrator, Counterexample Reconstructor & Reporter
// Implements VERIFICATION_SPEC §8, §10.

import * as fs from "node:fs";
import * as path from "node:path";
import { Span } from "./ast.js";
import { CheckedProgram, checkProgram } from "./checker.js";
import { parse } from "./parser.js";
import { NumberMode } from "./smt_emit.js";
import {
  SmtModelValue,
  SmtSolverBackend,
  createSmtSolver,
  formatModelValue,
} from "./smt_solver.js";
import {
  VerificationCondition,
  VerifyMode,
  generateVerificationConditions,
} from "./verify_ir.js";

export type VerifyStatus =
  | "PROVED"
  | "PROVED_WITH_ASSUMPTIONS"
  | "FAILED"
  | "UNKNOWN"
  | "UNWIND_EXCEEDED";

export interface CounterexampleEntry {
  name: string;
  value: string;
  aliases?: string;
}

export interface VcResult {
  id: string;
  fnName: string;
  kind: VerificationCondition["kind"];
  code: string;
  message: string;
  status: VerifyStatus;
  span?: Span;
  numberMode: NumberMode;
  solverUsed: string;
  counterexample?: CounterexampleEntry[];
  suggestedTest?: string;
  reason?: string;
  smtFile?: string;
}

export interface VerifyOptions {
  mode?: VerifyMode;
  bound?: number;
  fnFilter?: string;
  solver?: string;
  solverBackend?: SmtSolverBackend;
  timeoutMs?: number;
  rlimit?: number;
  checkTraps?: boolean;
  checkTermination?: boolean;
  strict?: boolean;
  emitSmtDir?: string;
  emitTest?: boolean;
  forceNumberMode?: NumberMode;
}

export interface VerifyReport {
  moduleName: string;
  mode: VerifyMode;
  solver: string;
  ok: boolean;
  summary: {
    total: number;
    proved: number;
    provedWithAssumptions: number;
    failed: number;
    unknown: number;
    unwindExceeded: number;
  };
  results: VcResult[];
  assumptionsUsedByFn: string[];
}

export function verifySource(source: string, options: VerifyOptions = {}): VerifyReport {
  const checked = checkProgram(parse(source));
  return verifyProgram(checked, options);
}

export function verifyProgram(checked: CheckedProgram, options: VerifyOptions = {}): VerifyReport {
  const mode: VerifyMode = options.mode ?? "deductive";
  const bound = options.bound ?? 8;
  const timeoutMs = options.timeoutMs ?? 5000;
  const rlimit = options.rlimit ?? 1_000_000;
  const strict = Boolean(options.strict);

  const backend = options.solverBackend ?? createSmtSolver(options.solver);

  const vcs = generateVerificationConditions(checked, {
    mode,
    bound,
    checkTraps: options.checkTraps ?? true,
    checkTermination: options.checkTermination ?? false,
    fnFilter: options.fnFilter,
    forceNumberMode: options.forceNumberMode,
  });

  if (options.emitSmtDir) {
    fs.mkdirSync(options.emitSmtDir, { recursive: true });
  }

  const results: VcResult[] = [];
  const assumptionsUsed = new Set<string>();

  for (const fnInfo of checked.functions.values()) {
    if (fnInfo.usesAssume) assumptionsUsed.add(fnInfo.name);
  }

  for (const vc of vcs) {
    let smtFile: string | undefined;
    if (options.emitSmtDir) {
      const safeName = vc.id.replace(/[^A-Za-z0-9_.-]/g, "_") + ".smt2";
      smtFile = path.join(options.emitSmtDir, safeName);
      fs.writeFileSync(smtFile, vc.smt2 + "\n(check-sat)\n", "utf8");
    }

    if (vc.isStaticError) {
      results.push({
        id: vc.id,
        fnName: vc.fnName,
        kind: vc.kind,
        code: vc.code,
        message: vc.message,
        status: "FAILED",
        span: vc.span,
        numberMode: vc.numberMode,
        solverUsed: backend.name,
        smtFile,
      });
      continue;
    }

    const resp = backend.solve({
      smt2: vc.smt2,
      querySymbols: vc.querySymbols,
      timeoutMs,
      rlimit,
    });

    if (vc.usesAssume) assumptionsUsed.add(vc.fnName);

    let status: VerifyStatus;
    let counterexample: CounterexampleEntry[] | undefined;
    let suggestedTest: string | undefined;

    if (resp.result === "unsat") {
      status = vc.usesAssume ? "PROVED_WITH_ASSUMPTIONS" : "PROVED";
    } else if (resp.result === "sat") {
      status = vc.kind === "unwind" ? "UNWIND_EXCEEDED" : "FAILED";
      counterexample = reconstructCounterexample(vc, resp.model);
      if (options.emitTest && status === "FAILED") {
        suggestedTest = buildCounterexampleTest(vc, counterexample);
      }
    } else {
      status = vc.kind === "unwind" ? "UNWIND_EXCEEDED" : "UNKNOWN";
    }

    results.push({
      id: vc.id,
      fnName: vc.fnName,
      kind: vc.kind,
      code: vc.code,
      message: vc.message,
      status,
      span: vc.span,
      numberMode: vc.numberMode,
      solverUsed: resp.solverUsed,
      counterexample,
      suggestedTest,
      reason: resp.reason,
      smtFile,
    });
  }

  const summary = {
    total: results.length,
    proved: results.filter((r) => r.status === "PROVED").length,
    provedWithAssumptions: results.filter((r) => r.status === "PROVED_WITH_ASSUMPTIONS").length,
    failed: results.filter((r) => r.status === "FAILED").length,
    unknown: results.filter((r) => r.status === "UNKNOWN").length,
    unwindExceeded: results.filter((r) => r.status === "UNWIND_EXCEEDED").length,
  };

  const ok =
    summary.failed === 0 &&
    summary.unknown === 0 &&
    (!strict || (summary.unwindExceeded === 0 && summary.provedWithAssumptions === 0));

  return {
    moduleName: checked.moduleName,
    mode,
    solver: backend.name,
    ok,
    summary,
    results,
    assumptionsUsedByFn: Array.from(assumptionsUsed).sort(),
  };
}

function reconstructCounterexample(
  vc: VerificationCondition,
  model: Map<string, SmtModelValue>
): CounterexampleEntry[] {
  const entries: CounterexampleEntry[] = [];
  const refOwners = new Map<string, string>(); // refInt -> first parameter name owning this ref

  for (const sym of vc.trackedSymbols) {
    const val = model.get(sym.smtName);
    if (!val) continue;
    let formatted = formatModelValue(val);
    let aliases: string | undefined;

    if (sym.isRef && val.kind === "int") {
      const refKey = val.value.toString();
      const owner = refOwners.get(refKey);
      const typeLabel = sym.ty && sym.ty.kind === "struct" ? sym.ty.name : "Ref";
      formatted = `${typeLabel}#${val.value}`;
      if (owner) {
        aliases = owner;
      } else {
        refOwners.set(refKey, sym.splName);
      }
    } else if (sym.ty && sym.ty.kind === "prim" && sym.ty.name === "number" && val.kind === "int") {
      // Safe-int number prints without `n` suffix
      formatted = val.value.toString();
    }

    entries.push({ name: sym.splName, value: formatted, aliases });
  }
  return entries;
}

function buildCounterexampleTest(vc: VerificationCondition, ce: CounterexampleEntry[]): string {
  const args = ce.filter((e) => e.name !== "self" && e.name !== "result").map((e) => e.value);
  return [
    `test "counterexample: ${vc.id}" {`,
    `  // Failing VC: ${vc.code} — ${vc.message}`,
    `  let _ = ${vc.fnName}(${args.join(", ")});`,
    `}`,
  ].join("\n");
}

export function formatVerifyReport(report: VerifyReport): string {
  const lines: string[] = [];
  lines.push(
    `SPL Verification Report (module: ${report.moduleName}, mode: ${report.mode}, solver: ${report.solver})`
  );
  lines.push(
    `  VCs: ${report.summary.total} total | ${report.summary.proved} proved | ${report.summary.provedWithAssumptions} with assumptions | ${report.summary.failed} failed | ${report.summary.unknown} unknown | ${report.summary.unwindExceeded} unwind exceeded`
  );

  for (const r of report.results) {
    if (r.status === "PROVED") continue;
    const loc = r.span ? ` (${r.span.line}:${r.span.col})` : "";
    lines.push("");
    lines.push(`[${r.status}] ${r.code}${loc}: ${r.message} (${r.id})`);
    if (r.reason) lines.push(`  Reason: ${r.reason}`);
    if (r.counterexample && r.counterexample.length > 0) {
      lines.push("  Counterexample:");
      for (const entry of r.counterexample) {
        const aliasNote = entry.aliases ? `  <-- aliases '${entry.aliases}' (ref_eq == true)` : "";
        lines.push(`    ${entry.name} = ${entry.value}${aliasNote}`);
      }
    }
    if (r.suggestedTest) {
      lines.push("  Suggested test:");
      for (const tl of r.suggestedTest.split("\n")) lines.push(`    ${tl}`);
    }
    if (r.smtFile) {
      lines.push(`  SMT-LIB2: ${r.smtFile}`);
    }
  }

  if (report.assumptionsUsedByFn.length > 0) {
    lines.push("");
    lines.push(`Warning: assume(...) used in: ${report.assumptionsUsedByFn.join(", ")}`);
  }

  return lines.join("\n");
}
