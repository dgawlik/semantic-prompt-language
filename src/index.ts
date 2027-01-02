export * from "./ast.js";
export * from "./lexer.js";
export * from "./parser.js";
export * from "./types.js";
export * from "./checker.js";
export * from "./codegen.js";
export * from "./runtime.js";
export * from "./toml.js";
export * from "./zip.js";
export * from "./package.js";
export * from "./js_binder.js";
export * from "./linker.js";
export * from "./audit.js";
export * from "./context.js";
export * from "./wasm_emit.js";
export * from "./wasm_ir.js";
export * from "./wasm_runtime.js";
export * from "./wasm_codegen.js";
export * from "./smt_solver.js";
export * from "./smt_emit.js";
export * from "./verify_ir.js";
export * from "./verifier.js";

import { parse } from "./parser.js";
import { CheckedProgram, checkProgram } from "./checker.js";
import { CompileOptions, CompileOutput, compileProgram } from "./codegen.js";
import { WasmCompileOutput, compileAndLoadWasm as compileAndLoadWasmChecked, compileWasmProgram } from "./wasm_codegen.js";
import { LoadedWasmSplModule } from "./wasm_runtime.js";
import { runTestWithTimeout } from "./linker.js";
import { VerifyOptions, VerifyReport, verifyProgram } from "./verifier.js";
import * as runtime from "./runtime.js";

export function check(source: string): CheckedProgram {
  return checkProgram(parse(source));
}

export function verify(source: string, options?: VerifyOptions): VerifyReport {
  return verifyProgram(check(source), options);
}

export function compile(source: string, options?: CompileOptions): CompileOutput & { checked: CheckedProgram } {
  const checked = check(source);
  const out = compileProgram(checked, options);
  return { ...out, checked };
}

export function compileWasm(source: string, options?: CompileOptions): WasmCompileOutput & { checked: CheckedProgram } {
  const checked = check(source);
  const out = compileWasmProgram(checked, options);
  return { ...out, checked };
}

export async function compileAndLoadWasm(
  source: string,
  externHandlers?: Record<string, (...args: unknown[]) => unknown>
): Promise<LoadedWasmSplModule & { compiled: WasmCompileOutput; checked: CheckedProgram }> {
  const checked = check(source);
  return compileAndLoadWasmChecked(checked, externHandlers);
}

export interface LoadedSplModule {
  exports: Record<string, (...args: unknown[]) => unknown>;
  internal: Record<string, (...args: unknown[]) => unknown>;
  descriptors: Record<string, runtime.TypeDescriptor>;
  tests: Array<{ name: string; run: (fx?: runtime.SplEffectContext) => Promise<unknown> }>;
  compiled: CompileOutput;
  checked: CheckedProgram;
}

export function compileAndLoad(source: string, options?: CompileOptions): LoadedSplModule {
  const { js, bodyJs, dts, effectsManifest, checked } = compile(source, options);
  const factory = new Function("__rt", bodyJs) as (
    rt: typeof runtime
  ) => {
    exports: Record<string, (...args: unknown[]) => unknown>;
    internal: Record<string, (...args: unknown[]) => unknown>;
    descriptors: Record<string, runtime.TypeDescriptor>;
    tests: Array<{ name: string; run: (fx?: runtime.SplEffectContext) => Promise<unknown> }>;
  };
  const loaded = factory(runtime);
  return {
    ...loaded,
    compiled: { js, bodyJs, dts, effectsManifest },
    checked,
  };
}

export interface TestRunResult {
  name: string;
  passed: boolean;
  error?: string;
}

export async function runSplTests(
  source: string,
  baseFx: runtime.SplEffectContext = runtime.createDeniedTestFx(),
  timeoutMs = 5000
): Promise<TestRunResult[]> {
  const mod = compileAndLoad(source);
  const results: TestRunResult[] = [];
  for (const t of mod.tests) {
    try {
      await runTestWithTimeout(t.run, baseFx, timeoutMs);
      results.push({ name: t.name, passed: true });
    } catch (err) {
      results.push({
        name: t.name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

export async function runSplTestsWasm(
  source: string,
  baseFx: runtime.SplEffectContext = runtime.createDeniedTestFx(),
  timeoutMs = 5000,
  externHandlers?: Record<string, (...args: unknown[]) => unknown>
): Promise<TestRunResult[]> {
  const mod = await compileAndLoadWasm(source, externHandlers);
  const results: TestRunResult[] = [];
  for (const t of mod.tests) {
    try {
      await runTestWithTimeout(t.run, baseFx, timeoutMs);
      results.push({ name: t.name, passed: true });
    } catch (err) {
      results.push({
        name: t.name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
