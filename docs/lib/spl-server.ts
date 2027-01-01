import {
  SplCompileError,
  SplTrap,
  compile,
  compileAndLoad,
  createDefaultFx,
  createDeniedTestFx,
  formatTy,
  runSplTests,
} from "../../dist/src/index.js";

function toJsonSafe(val: unknown): unknown {
  return JSON.parse(JSON.stringify(val, (_k, v) => (typeof v === "bigint" ? `${v}n` : v)));
}

export function serverCompileSpl(source: string) {
  try {
    const out = compile(source);
    const { checked, js, dts, effectsManifest } = out;
    const allEffects = Array.from(
      new Set(Object.values(effectsManifest).flatMap((m) => m.effects))
    ).sort();

    return {
      ok: true as const,
      moduleName: checked.moduleName,
      js,
      dts,
      allEffects,
      effectsManifest,
      structs: Array.from(checked.structs.keys()),
      enums: Array.from(checked.enums.keys()).filter((n) => !["Option", "Result", "Ordering"].includes(n)),
      traits: Array.from(checked.traits.keys()),
      functions: Array.from(checked.functions.entries()).map(([name, info]) => ({
        name,
        isPub: info.isPub,
        isAsync: info.isAsync,
        isEffectPolymorphic: info.isEffectPolymorphic,
        params: info.params.map((p) => `${p.name}: ${formatTy(checked.solver.resolvePositive(p.type))}`),
        returnType: formatTy(checked.solver.resolvePositive(info.retType)),
        effects: effectsManifest[name]?.effects ?? [],
      })),
      tests: checked.tests.map((t) => t.name),
    };
  } catch (err) {
    if (err instanceof SplCompileError) {
      return {
        ok: false as const,
        diagnostics: err.diagnostics,
      };
    }
    throw err;
  }
}

export async function serverRunSpl(params: { source: string; fnName?: string; args?: unknown[] }) {
  const fnName = params.fnName?.trim() || "main";
  const args = Array.isArray(params.args) ? params.args : [];
  try {
    const mod = compileAndLoad(params.source);
    const testResults = await runSplTests(params.source, createDeniedTestFx(), 3000);

    let runStatus: "ok" | "trap" | "no_entry" = "no_entry";
    let returnValue: unknown = null;
    let trapCode: string | undefined;
    let trapMessage: string | undefined;

    const targetFn = mod.exports[fnName] ?? mod.internal[fnName];
    if (targetFn) {
      try {
        const res = mod.exports[fnName]
          ? await targetFn(...args)
          : await targetFn(...args, createDefaultFx());
        runStatus = "ok";
        returnValue = toJsonSafe(res);
      } catch (err) {
        if (err instanceof SplTrap) {
          runStatus = "trap";
          trapCode = err.code;
          trapMessage = err.message;
        } else {
          runStatus = "trap";
          trapCode = "RuntimeError";
          trapMessage = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return {
      ok: true as const,
      fnName,
      runStatus,
      returnValue,
      trapCode,
      trapMessage,
      testResults,
    };
  } catch (err) {
    if (err instanceof SplCompileError) {
      return {
        ok: false as const,
        diagnostics: err.diagnostics,
      };
    }
    throw err;
  }
}
