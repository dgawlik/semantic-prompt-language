"use client";

import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Cpu,
  Globe,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Wrench,
} from "lucide-react";
import { BASIC_EXAMPLE, DEFAULT_TRANSLATE_MODEL } from "@/lib/presets";
import { CodeBlock } from "./CodeBlock";

interface DiagnosticItem {
  code: string;
  message: string;
  span?: { line: number; col: number };
}

interface CompiledState {
  source: string;
  sha256: string;
  catalog_sha256: string;
  capabilities: string[];
  inputs: Array<{ name: string; type: string; required: boolean }>;
  states: Array<{ name: string; type: string }>;
  functions: Array<{ name: string; params: string[]; return_type: string; locals: number }>;
  attempts?: number;
  diagnosticsHistory?: DiagnosticItem[][];
  model?: string;
}

interface RunResponse {
  trace: {
    source_sha256: string;
    effects: Array<{
      seq: number;
      kind: string;
      target: string;
      args: Record<string, unknown>;
      outcome: {
        status: "ok" | "error";
        value?: unknown;
        decision_scores?: Record<string, number>;
        confidence?: number;
        error?: { code: string; message: string; retryable: boolean };
      };
    }>;
    result: {
      status: "ok" | "trap";
      value?: unknown;
      final_state?: Record<string, unknown> | null;
      trap_code?: string;
      trap_message?: string;
      metrics: {
        steps: number;
        peak_call_depth: number;
        peak_memory_bytes: number;
        effects_count: number;
      };
    };
  };
  replayVerified: boolean;
  normativeTraceSha256: string;
  error?: string;
}

type OutputTab = "spl" | "audit" | "run";

export function InteractiveTranslator() {
  const [prose, setProse] = useState<string>(BASIC_EXAMPLE.prose);
  const [inputsText, setInputsText] = useState<string>(JSON.stringify(BASIC_EXAMPLE.defaultInputs, null, 2));

  const [activeTab, setActiveTab] = useState<OutputTab>("spl");
  const [editingSpl, setEditingSpl] = useState<boolean>(false);
  const [splDraft, setSplDraft] = useState<string>(BASIC_EXAMPLE.starterSpl);

  const [translating, setTranslating] = useState<boolean>(false);
  const [compiling, setCompiling] = useState<boolean>(false);
  const [running, setRunning] = useState<boolean>(false);

  const [compiled, setCompiled] = useState<CompiledState | null>(null);
  const [compileErrors, setCompileErrors] = useState<DiagnosticItem[] | null>(null);
  const [runResult, setRunResult] = useState<RunResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Check starter example immediately on mount so SPL Source + Audit are ready to inspect & run
  useEffect(() => {
    void compileSourceText(BASIC_EXAMPLE.starterSpl);
  }, []);

  const compileSourceText = async (src: string) => {
    setCompiling(true);
    setErrorMsg(null);
    setCompileErrors(null);
    try {
      const res = await fetch("/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: src }),
      });
      const data = await res.json();
      if (!data.ok) {
        setCompileErrors(data.diagnostics ?? [{ code: "E_COMPILE", message: data.error ?? "Compilation failed" }]);
        return;
      }
      setCompiled({
        source: data.source ?? src,
        sha256: data.sha256,
        catalog_sha256: data.catalog_sha256,
        capabilities: data.capabilities,
        inputs: data.inputs,
        states: data.states,
        functions: data.functions,
      });
      setSplDraft(data.source ?? src);
      setEditingSpl(false);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setCompiling(false);
    }
  };

  const handleTranslate = async () => {
    setTranslating(true);
    setErrorMsg(null);
    setCompileErrors(null);
    setRunResult(null);
    try {
      const res = await fetch("/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prose,
          model: DEFAULT_TRANSLATE_MODEL,
          maxAttempts: 3,
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || `Translation failed (${res.status})`);
      }
      setCompiled(data as CompiledState);
      setSplDraft(data.source);
      setEditingSpl(false);
      setActiveTab("spl");

      // Sync starter input template if declared inputs changed
      if (Array.isArray(data.inputs) && data.inputs.length > 0) {
        try {
          const cur = JSON.parse(inputsText || "{}");
          const missingAny = data.inputs.some(
            (i: { name: string; required: boolean }) => i.required && !(i.name in cur)
          );
          if (missingAny) {
            const nextObj: Record<string, unknown> = {};
            for (const i of data.inputs as Array<{ name: string; type: string }>) {
              nextObj[i.name] =
                i.type === "int"
                  ? 1
                  : i.type === "float"
                    ? 0.5
                    : i.type === "bool"
                      ? true
                      : "Semantic Prompt Language";
            }
            setInputsText(JSON.stringify(nextObj, null, 2));
          }
        } catch {
          // leave user's current JSON untouched
        }
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setTranslating(false);
    }
  };

  const handleRun = async () => {
    if (!compiled?.source) return;
    setRunning(true);
    setErrorMsg(null);
    try {
      const parsedInputs = JSON.parse(inputsText || "{}");
      const res = await fetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: compiled.source,
          inputs: parsedInputs,
          initialState: {},
        }),
      });
      const data = (await res.json()) as RunResponse;
      if (!res.ok || data.error) {
        throw new Error(data.error || `Execution failed (${res.status})`);
      }
      setRunResult(data);
      setActiveTab("run");
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="border border-neutral-950 bg-white shadow-[6px_6px_0px_0px_#0a0a0a]">
      {/* Baked-In Capability Policy Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-950 bg-neutral-950 px-5 py-3 text-white">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <span className="bg-red-600 px-2 py-0.5 font-bold uppercase tracking-wider text-white">
            MODEL: {DEFAULT_TRANSLATE_MODEL}
          </span>
          <span className="inline-flex items-center gap-1 border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-neutral-200">
            <Globe className="h-3 w-3 text-white" />
            web.search + web.fetch
          </span>
          <span className="inline-flex items-center gap-1 border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-neutral-200">
            <Sparkles className="h-3 w-3 text-white" />
            model.ask + model.decide
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <span className="inline-flex items-center gap-1 border border-red-600/80 bg-red-950/60 px-2 py-0.5 text-red-200">
            <Lock className="h-3 w-3 text-red-400" />
            fs.* RESTRICTED
          </span>
          <span className="inline-flex items-center gap-1 border border-red-600/80 bg-red-950/60 px-2 py-0.5 text-red-200">
            <Lock className="h-3 w-3 text-red-400" />
            shell.run RESTRICTED
          </span>
        </div>
      </div>

      {/* Main Split Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12">
        {/* Left Pane: Prose + Inputs */}
        <div className="flex flex-col border-b border-neutral-950 bg-neutral-50/70 p-5 lg:col-span-5 lg:border-b-0 lg:border-r">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
              01 / Natural-Language Workflow
            </span>
            <button
              type="button"
              onClick={() => {
                setProse(BASIC_EXAMPLE.prose);
                setInputsText(JSON.stringify(BASIC_EXAMPLE.defaultInputs, null, 2));
                setRunResult(null);
                void compileSourceText(BASIC_EXAMPLE.starterSpl);
              }}
              className="font-mono text-[11px] text-neutral-500 underline decoration-neutral-300 transition hover:text-red-600"
            >
              Reset Example
            </button>
          </div>

          <textarea
            value={prose}
            onChange={(e) => setProse(e.target.value)}
            rows={8}
            spellCheck={false}
            placeholder="Describe your workflow in plain English..."
            className="w-full resize-none border border-neutral-950 bg-white p-3.5 text-sm leading-relaxed text-neutral-950 outline-none focus:border-red-600"
          />

          <div className="mt-4">
            <label className="mb-1.5 block font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
              02 / Run Inputs (JSON)
            </label>
            <textarea
              value={inputsText}
              onChange={(e) => setInputsText(e.target.value)}
              rows={4}
              spellCheck={false}
              className="w-full resize-none border border-neutral-950 bg-white p-3 font-mono text-xs text-neutral-950 outline-none focus:border-red-600"
            />
          </div>

          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              disabled={translating}
              onClick={() => void handleTranslate()}
              className="inline-flex flex-1 items-center justify-center gap-2 bg-red-600 px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-neutral-950 disabled:opacity-60"
            >
              {translating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {translating ? "Translating (gpt-6-luna)..." : "Translate Prose → SPL"}
            </button>

            <button
              type="button"
              disabled={running || !compiled}
              onClick={() => void handleRun()}
              className="inline-flex items-center justify-center gap-2 border border-neutral-950 bg-neutral-950 px-4 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-white hover:text-neutral-950 disabled:opacity-50"
            >
              {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-3.5 w-3.5 fill-current" />}
              {running ? "Running..." : "Run Live"}
            </button>
          </div>

          <p className="mt-3 font-mono text-[11px] leading-relaxed text-neutral-500">
            Powered live on the server with <span className="font-semibold text-neutral-900">{DEFAULT_TRANSLATE_MODEL}</span>{" "}
            Lark CFG + real <span className="font-semibold text-neutral-900">web.search</span> /{" "}
            <span className="font-semibold text-neutral-900">web.fetch</span>. Try asking for file or shell access to
            see the compiler reject it statically.
          </p>
        </div>

        {/* Right Pane: SPL Source / Capabilities & AST / Run Results */}
        <div className="flex flex-col p-5 lg:col-span-7">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: "spl", label: "SPL Source", icon: Code2 },
                  { id: "audit", label: "Capabilities & AST", icon: Cpu },
                  { id: "run", label: "Run Results", icon: Play },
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

            {compiled && (
              <span className="inline-flex items-center gap-1.5 border border-neutral-950 bg-neutral-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-neutral-950">
                <CheckCircle2 className="h-3.5 w-3.5 text-red-600" />
                {compiled.attempts
                  ? compiled.attempts === 1
                    ? "Translated (1 attempt)"
                    : `Repaired in ${compiled.attempts} attempts`
                  : "Compiled"}
              </span>
            )}
          </div>

          {errorMsg && (
            <div className="mb-4 flex items-start gap-2.5 border border-red-600 bg-red-50 px-4 py-3 text-xs text-red-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
              <span className="font-mono">{errorMsg}</span>
            </div>
          )}

          {compiled?.diagnosticsHistory && compiled.diagnosticsHistory.length > 0 && activeTab === "spl" && (
            <div className="mb-4 border border-neutral-950 bg-red-50 px-4 py-3 text-xs">
              <div className="flex items-center gap-1.5 font-mono font-bold uppercase text-red-700">
                <Wrench className="h-3.5 w-3.5" />
                Compile-Repair Loop Fixed {compiled.diagnosticsHistory.length} Attempt(s)
              </div>
              <p className="mt-1 font-mono text-[11px] text-neutral-700">
                Caught {compiled.diagnosticsHistory.flat().map((d) => d.code).join(", ")} and repaired automatically via
                Lark CFG.
              </p>
            </div>
          )}

          {/* TAB 1: SPL Source */}
          {activeTab === "spl" && (
            <div className="flex flex-1 flex-col">
              <div className="mb-2 flex items-center justify-between font-mono text-[11px] text-neutral-500">
                <span>Statically typed SPL v5 · edit to test type &amp; restriction checks</span>
                <div className="flex items-center gap-2">
                  {editingSpl ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setSplDraft(compiled?.source ?? "");
                          setEditingSpl(false);
                          setCompileErrors(null);
                        }}
                        className="px-2 py-1 text-neutral-600 hover:text-neutral-950"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={compiling}
                        onClick={() => void compileSourceText(splDraft)}
                        className="inline-flex items-center gap-1 bg-red-600 px-2.5 py-1 font-bold uppercase text-white hover:bg-neutral-950"
                      >
                        {compiling ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                        Recompile
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditingSpl(true)}
                      className="border border-neutral-300 px-2.5 py-1 font-semibold uppercase text-neutral-800 hover:border-neutral-950"
                    >
                      Edit SPL
                    </button>
                  )}
                </div>
              </div>

              {compileErrors && (
                <div className="mb-3 space-y-1 border border-red-600 bg-red-50 p-3 font-mono text-xs text-red-900">
                  {compileErrors.map((d, i) => (
                    <div key={i}>
                      <span className="font-bold text-red-700">{d.code}</span>
                      {d.span ? <span className="text-neutral-500"> ({d.span.line}:{d.span.col})</span> : null}:{" "}
                      {d.message}
                    </div>
                  ))}
                </div>
              )}

              {editingSpl ? (
                <textarea
                  value={splDraft}
                  onChange={(e) => setSplDraft(e.target.value)}
                  rows={16}
                  spellCheck={false}
                  className="w-full flex-1 border border-red-600 bg-white p-4 font-mono text-xs leading-6 text-neutral-950 outline-none"
                />
              ) : (
                <CodeBlock
                  code={compiled?.source ?? "// Compiling..."}
                  language="spl"
                  title="workflow.spl"
                  maxHeight="420px"
                  showLineNumbers
                />
              )}
            </div>
          )}

          {/* TAB 2: Capabilities & AST Audit */}
          {activeTab === "audit" && compiled && (
            <div className="flex flex-1 flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <span className="border border-neutral-950 bg-neutral-50 px-2.5 py-1 text-neutral-900">
                  SHA-256: <strong className="text-red-600">{compiled.sha256.slice(0, 16)}…</strong>
                </span>
                <span className="border border-neutral-300 bg-white px-2.5 py-1 text-neutral-700">
                  Functions: {compiled.functions.length} · Inputs: {compiled.inputs.length}
                </span>
                {compiled.capabilities.map((cap) => (
                  <span
                    key={cap}
                    className="inline-flex items-center gap-1 border border-neutral-950 bg-neutral-950 px-2 py-1 text-white"
                  >
                    <ShieldCheck className="h-3 w-3 text-red-500" />
                    {cap}
                  </span>
                ))}
              </div>
              <CodeBlock
                code={JSON.stringify(
                  {
                    source_sha256: compiled.sha256,
                    catalog_sha256: compiled.catalog_sha256,
                    capabilities: compiled.capabilities,
                    inputs: compiled.inputs,
                    states: compiled.states,
                    functions: compiled.functions,
                  },
                  null,
                  2
                )}
                language="json"
                title="Static Capability & Signature Audit"
                maxHeight="390px"
              />
            </div>
          )}

          {/* TAB 3: Run Results */}
          {activeTab === "run" && (
            <div className="flex flex-1 flex-col">
              {!runResult ? (
                <div className="flex flex-1 flex-col items-center justify-center border border-dashed border-neutral-400 bg-neutral-50 p-10 text-center">
                  <Cpu className="mb-3 h-7 w-7 text-neutral-400" />
                  <div className="text-sm font-bold text-neutral-950">Ready to Interpret Verified SPL AST</div>
                  <p className="mt-1 max-w-md text-xs text-neutral-600">
                    Interprets the statically checked <code className="font-semibold text-neutral-950">.spl</code> AST directly in Node.js with{" "}
                    <code className="font-semibold text-neutral-950">{DEFAULT_TRANSLATE_MODEL}</code>,{" "}
                    <code className="font-semibold text-neutral-950">web.search</code>, and{" "}
                    <code className="font-semibold text-neutral-950">web.fetch</code>, then verifies strict offline
                    replay automatically.
                  </p>
                  <button
                    type="button"
                    disabled={running || !compiled}
                    onClick={() => void handleRun()}
                    className="mt-5 inline-flex items-center gap-2 bg-red-600 px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-neutral-950 disabled:opacity-50"
                  >
                    {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-3.5 w-3.5 fill-current" />}
                    {running ? "Executing Live..." : "Run Live & Verify Replay"}
                  </button>
                </div>
              ) : (
                <div className="space-y-4 border border-neutral-950 bg-white p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3">
                    <div className="flex items-center gap-2">
                      {runResult.trace.result.status === "ok" ? (
                        <span className="inline-flex items-center gap-1 bg-neutral-950 px-2.5 py-1 font-mono text-xs font-bold uppercase text-white">
                          <CheckCircle2 className="h-3.5 w-3.5 text-red-500" />
                          OK
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 bg-red-600 px-2.5 py-1 font-mono text-xs font-bold uppercase text-white">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          TRAP [{runResult.trace.result.trap_code}]
                        </span>
                      )}
                      {runResult.replayVerified && (
                        <span className="inline-flex items-center gap-1 border border-neutral-950 bg-neutral-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-neutral-950">
                          <ShieldCheck className="h-3.5 w-3.5 text-red-600" />
                          STRICT REPLAY VERIFIED
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[11px] text-neutral-500">
                      steps={runResult.trace.result.metrics.steps} · mem={runResult.trace.result.metrics.peak_memory_bytes}B
                      · effects={runResult.trace.result.metrics.effects_count}
                    </span>
                  </div>

                  <div>
                    <div className="mb-1.5 font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                      Return Value
                    </div>
                    <CodeBlock
                      code={JSON.stringify(
                        runResult.trace.result.value ?? runResult.trace.result.trap_message,
                        null,
                        2
                      )}
                      language="json"
                      maxHeight="200px"
                    />
                  </div>

                  {runResult.trace.result.final_state &&
                    Object.keys(runResult.trace.result.final_state).length > 0 && (
                      <div>
                        <div className="mb-1.5 font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                          Atomically Committed State
                        </div>
                        <CodeBlock
                          code={JSON.stringify(runResult.trace.result.final_state, null, 2)}
                          language="json"
                        />
                      </div>
                    )}

                  {runResult.trace.effects.length > 0 && (
                    <div>
                      <div className="mb-2 font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                        Recorded Effect Trace ({runResult.trace.effects.length})
                      </div>
                      <div className="divide-y divide-neutral-200 border border-neutral-950">
                        {runResult.trace.effects.map((eff) => (
                          <div key={eff.seq} className="bg-neutral-50 px-3 py-2 font-mono text-[11px]">
                            <div className="flex items-center justify-between">
                              <span>
                                <span className="text-neutral-400">#{eff.seq}</span>{" "}
                                <span className="font-bold text-neutral-950">{eff.kind}</span>{" "}
                                <span className="text-neutral-500">{eff.target}</span>
                              </span>
                              <span
                                className={
                                  eff.outcome.status === "ok"
                                    ? "font-bold text-neutral-950"
                                    : "font-bold text-red-600"
                                }
                              >
                                {eff.outcome.status === "ok" ? "OK" : `ERR:${eff.outcome.error?.code}`}
                              </span>
                            </div>
                            {eff.outcome.decision_scores && (
                              <div className="mt-2 space-y-1">
                                {Object.entries(eff.outcome.decision_scores).map(([label, prob]) => (
                                  <div key={label} className="flex items-center gap-2">
                                    <span className="w-28 truncate text-neutral-800">{label}</span>
                                    <div className="h-1.5 flex-1 bg-neutral-200">
                                      <div className="h-full bg-red-600" style={{ width: `${Math.round(prob * 100)}%` }} />
                                    </div>
                                    <span className="w-12 text-right text-neutral-600">
                                      {(prob * 100).toFixed(1)}%
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
