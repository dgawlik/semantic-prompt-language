"use client";

import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Cpu,
  FileCode2,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { PLAYGROUND_PRESETS, PlaygroundPreset } from "@/lib/presets";
import { CodeBlock } from "./CodeBlock";

interface DiagnosticItem {
  code: string;
  message: string;
  span?: { line: number; col: number };
}

interface CompiledState {
  moduleName: string;
  js: string;
  dts: string;
  allEffects: string[];
  structs: string[];
  enums: string[];
  traits: string[];
  functions: Array<{
    name: string;
    isPub: boolean;
    isAsync: boolean;
    isEffectPolymorphic: boolean;
    params: string[];
    returnType: string;
    effects: string[];
  }>;
  tests: string[];
}

interface RunState {
  fnName: string;
  runStatus: "ok" | "trap" | "no_entry";
  returnValue: unknown;
  trapCode?: string;
  trapMessage?: string;
  testResults: Array<{ name: string; passed: boolean; error?: string }>;
}

type OutputTab = "output" | "audit" | "run";

export function InteractiveTranslator() {
  const [selectedPreset, setSelectedPreset] = useState<string>(PLAYGROUND_PRESETS[0].id);
  const [source, setSource] = useState<string>(PLAYGROUND_PRESETS[0].source);

  const [activeTab, setActiveTab] = useState<OutputTab>("run");
  const [compiling, setCompiling] = useState<boolean>(false);
  const [running, setRunning] = useState<boolean>(false);

  const [compiled, setCompiled] = useState<CompiledState | null>(null);
  const [compileErrors, setCompileErrors] = useState<DiagnosticItem[] | null>(null);
  const [runResult, setRunResult] = useState<RunState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runCheckAndExecute = async (src: string, switchToRun = false) => {
    setCompiling(true);
    setRunning(true);
    setErrorMsg(null);
    setCompileErrors(null);
    try {
      const compRes = await fetch("/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: src }),
      });
      const compData = await compRes.json();
      if (!compData.ok) {
        setCompiled(null);
        setRunResult(null);
        setCompileErrors(compData.diagnostics ?? [{ code: "E_COMPILE", message: compData.error ?? "Compilation failed" }]);
        return;
      }
      setCompiled(compData as CompiledState);

      const execRes = await fetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: src }),
      });
      const execData = await execRes.json();
      if (!execData.ok) {
        setCompileErrors(execData.diagnostics ?? [{ code: "E_RUN", message: execData.error ?? "Run failed" }]);
        return;
      }
      setRunResult(execData as RunState);
      if (switchToRun) setActiveTab("run");
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setCompiling(false);
      setRunning(false);
    }
  };

  useEffect(() => {
    void runCheckAndExecute(PLAYGROUND_PRESETS[0].source, false);
  }, []);

  const handleSelectPreset = (preset: PlaygroundPreset) => {
    setSelectedPreset(preset.id);
    setSource(preset.source);
    void runCheckAndExecute(preset.source, true);
  };

  return (
    <div className="border border-neutral-950 bg-white shadow-[6px_6px_0px_0px_#0a0a0a]">
      {/* Top Strip: Presets & Soundness Badges */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-950 bg-neutral-950 px-5 py-3 text-white">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <span className="bg-red-600 px-2 py-0.5 font-bold uppercase tracking-wider text-white">SPL v6 COMPILER</span>
          {PLAYGROUND_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => handleSelectPreset(p)}
              className={`border px-2.5 py-0.5 uppercase tracking-wider transition ${
                selectedPreset === p.id
                  ? "border-white bg-white font-bold text-neutral-950"
                  : "border-neutral-700 bg-neutral-900 text-neutral-300 hover:border-white hover:text-white"
              }`}
            >
              {p.badge}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 font-mono text-[11px] text-neutral-300">
          <span className="inline-flex items-center gap-1 border border-neutral-700 bg-neutral-900 px-2 py-0.5">
            <ShieldCheck className="h-3 w-3 text-red-500" />
            Tests Denied-FX Sandbox
          </span>
        </div>
      </div>

      {/* Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12">
        {/* Left Pane: SPL v6 Editor */}
        <div className="flex flex-col border-b border-neutral-950 bg-neutral-50/70 p-5 lg:col-span-6 lg:border-b-0 lg:border-r">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
              01 / SPL v6 Source Editor
            </span>
            <span className="font-mono text-[11px] text-neutral-500">
              {PLAYGROUND_PRESETS.find((p) => p.id === selectedPreset)?.title}
            </span>
          </div>

          <textarea
            value={source}
            onChange={(e) => setSource(e.target.value)}
            rows={20}
            spellCheck={false}
            className="w-full flex-1 resize-none border border-neutral-950 bg-white p-3.5 font-mono text-xs leading-6 text-neutral-950 outline-none focus:border-red-600"
          />

          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              disabled={compiling || running}
              onClick={() => void runCheckAndExecute(source, true)}
              className="inline-flex flex-1 items-center justify-center gap-2 bg-red-600 px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-neutral-950 disabled:opacity-60"
            >
              {compiling || running ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 fill-current" />
              )}
              {compiling || running ? "Checking & Running..." : "Check, Compile & Run"}
            </button>

            <button
              type="button"
              disabled={compiling}
              onClick={() => {
                const cur = PLAYGROUND_PRESETS.find((p) => p.id === selectedPreset) ?? PLAYGROUND_PRESETS[0];
                setSource(cur.source);
                void runCheckAndExecute(cur.source, false);
              }}
              className="inline-flex items-center justify-center gap-2 border border-neutral-950 bg-white px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reset
            </button>
          </div>

          <p className="mt-3 font-mono text-[11px] leading-relaxed text-neutral-500">
            Try breaking an invariant—e.g. write <span className="font-semibold text-neutral-900">1 + 2 * 3</span>{" "}
            (flat op error), remove a <span className="font-semibold text-neutral-900">match</span> arm, or call{" "}
            <span className="font-semibold text-neutral-900">fs.read_file</span> in a test without{" "}
            <span className="font-semibold text-neutral-900">with_effects</span>.
          </p>
        </div>

        {/* Right Pane: Run & Tests / Types & Effects / Emitted JS + .d.ts */}
        <div className="flex flex-col p-5 lg:col-span-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: "run", label: "Run & Tests", icon: Play },
                  { id: "audit", label: "Types & Effects", icon: Cpu },
                  { id: "output", label: "JS & .d.ts", icon: FileCode2 },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`inline-flex items-center gap-1.5 border px-3 py-1.5 font-mono text-xs font-semibold uppercase tracking-wider transition ${
                    activeTab === id
                      ? "border-neutral-950 bg-neutral-950 text-white"
                      : "border-neutral-300 bg-white text-neutral-600 hover:border-neutral-950 hover:text-neutral-950"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </div>

            {compiled && !compileErrors && (
              <span className="inline-flex items-center gap-1.5 border border-neutral-950 bg-neutral-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-neutral-950">
                <CheckCircle2 className="h-3.5 w-3.5 text-red-600" />
                Sound ({compiled.moduleName})
              </span>
            )}
          </div>

          {errorMsg && (
            <div className="mb-4 flex items-start gap-2.5 border border-red-600 bg-red-50 px-4 py-3 text-xs text-red-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
              <span className="font-mono">{errorMsg}</span>
            </div>
          )}

          {compileErrors && (
            <div className="mb-4 space-y-1.5 border border-red-600 bg-red-50 p-4 font-mono text-xs text-red-900">
              <div className="font-bold uppercase text-red-700">Static Compiler Diagnostics</div>
              {compileErrors.map((d, i) => (
                <div key={i}>
                  <span className="font-bold text-red-700">{d.code}</span>
                  {d.span ? <span className="text-neutral-500"> ({d.span.line}:{d.span.col})</span> : null}: {d.message}
                </div>
              ))}
            </div>
          )}

          {/* TAB 1: Run & Tests */}
          {activeTab === "run" && runResult && (
            <div className="space-y-4">
              <div className="border border-neutral-950 bg-white p-4">
                <div className="mb-2 flex items-center justify-between border-b border-neutral-200 pb-2">
                  <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-950">
                    pub fn {runResult.fnName}() Result
                  </span>
                  {runResult.runStatus === "ok" ? (
                    <span className="bg-neutral-950 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-white">
                      OK
                    </span>
                  ) : runResult.runStatus === "trap" ? (
                    <span className="bg-red-600 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-white">
                      TRAP [{runResult.trapCode}]
                    </span>
                  ) : (
                    <span className="border border-neutral-300 px-2 py-0.5 font-mono text-[10px] uppercase text-neutral-500">
                      No main()
                    </span>
                  )}
                </div>
                <CodeBlock
                  code={JSON.stringify(
                    runResult.runStatus === "trap" ? runResult.trapMessage : runResult.returnValue,
                    null,
                    2
                  )}
                  language="json"
                  maxHeight="180px"
                />
              </div>

              <div className="border border-neutral-950 bg-white p-4">
                <div className="mb-2 font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-950">
                  Embedded SPL Unit Tests ({runResult.testResults.filter((t) => t.passed).length}/
                  {runResult.testResults.length} Passed)
                </div>
                {runResult.testResults.length === 0 ? (
                  <p className="font-mono text-xs text-neutral-500">No `test "..."` blocks declared.</p>
                ) : (
                  <div className="divide-y divide-neutral-200 border border-neutral-200">
                    {runResult.testResults.map((t) => (
                      <div key={t.name} className="flex items-start justify-between gap-2 px-3 py-2 font-mono text-xs">
                        <span className="text-neutral-900">{t.name}</span>
                        {t.passed ? (
                          <span className="font-bold text-neutral-950">PASS</span>
                        ) : (
                          <span className="font-bold text-red-600">FAIL: {t.error}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: Types & Effects Audit */}
          {activeTab === "audit" && compiled && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <span className="border border-neutral-950 bg-neutral-50 px-2.5 py-1 text-neutral-900">
                  Effects:{" "}
                  <strong className="text-red-600">
                    {compiled.allEffects.length > 0 ? compiled.allEffects.join(", ") : "(pure)"}
                  </strong>
                </span>
                <span className="border border-neutral-300 bg-white px-2.5 py-1 text-neutral-700">
                  Structs: {compiled.structs.length} · Enums: {compiled.enums.length} · Traits: {compiled.traits.length}
                </span>
              </div>

              <div className="overflow-x-auto border border-neutral-950 bg-white">
                <table className="w-full text-left font-mono text-xs">
                  <thead className="border-b border-neutral-950 bg-neutral-950 text-[10px] uppercase tracking-wider text-white">
                    <tr>
                      <th className="px-3 py-2">Function</th>
                      <th className="px-3 py-2">Inferred Signature</th>
                      <th className="px-3 py-2">Effects</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-200">
                    {compiled.functions.map((f) => (
                      <tr key={f.name} className="hover:bg-neutral-50">
                        <td className="whitespace-nowrap px-3 py-2 font-bold text-neutral-950">
                          {f.isPub ? "pub " : ""}
                          {f.name}
                          {f.isAsync ? <span className="ml-1 text-red-600">[async]</span> : null}
                        </td>
                        <td className="px-3 py-2 text-neutral-700">
                          ({f.params.join(", ")}) -&gt; {f.returnType}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-red-600">
                          {f.effects.length > 0 ? f.effects.join(", ") : "pure"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 3: Emitted JS & .d.ts */}
          {activeTab === "output" && compiled && (
            <div className="space-y-4">
              <CodeBlock code={compiled.dts} language="ts" title={`${compiled.moduleName}.d.ts`} maxHeight="160px" />
              <CodeBlock code={compiled.js} language="ts" title={`${compiled.moduleName}.js (ESM)`} maxHeight="280px" showLineNumbers />
            </div>
          )}

          {!compiled && !compileErrors && (
            <div className="flex flex-1 items-center justify-center border border-dashed border-neutral-300 p-10 font-mono text-xs text-neutral-500">
              <Code2 className="mr-2 h-4 w-4" />
              Compiling SPL v6...
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
