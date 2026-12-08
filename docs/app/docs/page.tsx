import Link from "next/link";
import { ArrowRight, Play } from "lucide-react";
import { CodeBlock } from "@/components/CodeBlock";
import { PipelineDiagram, RuntimeSecurityDiagram } from "@/components/Diagrams";
import {
  BUILD_CLI,
  BUILD_CONSUME_PY,
  BUILD_CONSUME_TS,
  BUILTIN_GROUPS,
  CFG_LOCK_ROWS,
  CLI_COMMANDS,
  DOCS_TOC,
  EFFECT_ROWS,
  FULL_CATALOG_TOML,
  MCP_CATALOG_TOML,
  MCP_CONFIG_JSON,
  MCP_RUN_CLI,
  MCP_SERVER_MJS,
  MCP_WORKFLOW_SPL,
  MULTIMODULE_APP_SPL,
  MULTIMODULE_AUDIT_OUT,
  MULTIMODULE_LIB_SPL,
  SPLIT_WORKFLOWS_TOML,
  OPENAPI_CLI,
  OPENAPI_USAGE_SPL,
  REFACTOR_CLI,
  REFACTOR_INVARIANTS,
  REFACTOR_MODES,
  REPLAY_CLI,
  RUNTIME_LIMIT_ROWS,
  SHA256_ROWS,
  SRC_MODULE_MAP,
  SYNTAX_CONTROL_FLOW_EXAMPLE,
  SYNTAX_MODULE_EXAMPLE,
  TRACE_JSON_EXAMPLE,
  TRANSPILATION_MAP,
  TYPE_SYSTEM_ROWS,
} from "./docs-data";

export const metadata = {
  title: "SPL v5 Technical Documentation — Language, Architecture, Sandbox & Transpilation",
  description:
    "Comprehensive reference for Semantic Prompt Language (SPL v5): inner workings, syntax, builtins, Lark CFG translation, SHA-256 auditing, multi-module packages, catalog.toml, TS/Python transpilation, CLI, OpenAPI import, MCP integration, and strict trace replay.",
};

function SectionHeader({
  num,
  eyebrow,
  title,
  summary,
}: {
  num: string;
  eyebrow: string;
  title: React.ReactNode;
  summary: React.ReactNode;
}) {
  return (
    <div className="mb-6 border-b border-neutral-200 pb-4">
      <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
        {num} / {eyebrow}
      </div>
      <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">{title}</h2>
      <p className="mt-2 max-w-3xl text-sm leading-relaxed text-neutral-600">{summary}</p>
    </div>
  );
}

export default function DocsPage() {
  return (
    <div>
      {/* Hero Header */}
      <section className="bg-swiss-grid border-b border-neutral-950">
        <div className="mx-auto max-w-7xl px-6 py-12 sm:py-16">
          <div className="mb-4 flex flex-wrap items-center gap-3 font-mono text-xs font-semibold uppercase tracking-widest">
            <span className="bg-red-600 px-2.5 py-1 text-white">SPL v5 Reference</span>
            <span className="text-neutral-950">Compiler &amp; VM</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Capabilities</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">OpenAPI &amp; MCP</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">TS &amp; Python</span>
          </div>

          <h1 className="max-w-4xl text-3xl font-black tracking-tight text-neutral-950 sm:text-5xl">
            SPL v5 <span className="text-red-600">Technical Documentation</span>
          </h1>
          <p className="mt-4 max-w-3xl text-sm leading-relaxed text-neutral-700 sm:text-base">
            Complete reference covering the inner workings of the SPL v5 library, language syntax, builtins and effects,
            Lark CFG constrained translation, runtime sandboxing and SHA-256 auditing, multi-module packaging,{" "}
            <code className="font-semibold text-neutral-950">catalog.toml</code> policies, TypeScript/Python
            transpilation, CLI, OpenAPI 3.x imports, MCP integration, and deterministic replay.
          </p>

          {/* Mobile / Tablet Quick-Jump Pills */}
          <div className="mt-6 flex flex-wrap gap-2 font-mono text-[11px] font-semibold uppercase tracking-wider lg:hidden">
            {DOCS_TOC.map((item) => (
              <a
                key={item.id}
                href={`#${item.id}`}
                className="border border-neutral-950 bg-white px-2.5 py-1 text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
              >
                {item.num} {item.label}
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* Main 2-Column Layout with Sticky Sidebar TOC */}
      <div className="mx-auto flex max-w-7xl gap-10 px-6 py-12">
        <aside className="hidden w-60 shrink-0 lg:block">
          <div className="sticky top-24 border border-neutral-950 bg-white p-4">
            <div className="mb-3 border-b border-neutral-200 pb-2 font-mono text-[11px] font-bold uppercase tracking-widest text-neutral-950">
              Contents
            </div>
            <nav className="space-y-1 font-mono text-xs">
              {DOCS_TOC.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  className="flex items-baseline gap-2.5 px-2 py-1.5 text-neutral-600 transition hover:bg-neutral-950 hover:text-white"
                >
                  <span className="w-7 shrink-0 font-bold text-red-600">{item.num}</span>
                  <span className="truncate">{item.label}</span>
                </a>
              ))}
            </nav>
            <div className="mt-4 border-t border-neutral-200 pt-3">
              <Link
                href="/playground"
                className="flex w-full items-center justify-center gap-1.5 bg-red-600 px-3 py-2 font-mono text-[11px] font-bold uppercase tracking-wider text-white transition hover:bg-neutral-950"
              >
                <Play className="h-3 w-3 fill-current" />
                Live Playground
              </Link>
            </div>
          </div>
        </aside>

        <main className="min-w-0 flex-1 space-y-20">
          {/* =====================================================
              00 / INNER WORKINGS OF THE LIBRARY
              ===================================================== */}
          <section id="inner-workings" className="scroll-mt-24">
            <SectionHeader
              num="00"
              eyebrow="Inner Workings"
              title="Architecture & Source Module Map"
              summary={
                <>
                  SPL separates <strong>probabilistic synthesis</strong> (turning plain English into{" "}
                  <code className="font-semibold text-neutral-950">.spl</code> under a catalog-specialized Lark CFG)
                  from <strong>deterministic verification, AST interpretation, strict replay, and transpilation</strong>.
                  Once verified, no LLM participates in control flow.
                </>
              }
            />

            <PipelineDiagram />

            <div className="mt-6 overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Module(s)</th>
                    <th className="px-4 py-3">Responsibility</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {SRC_MODULE_MAP.map((row) => (
                    <tr key={row.mod} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-bold text-red-600">
                        {row.mod}
                      </td>
                      <td className="px-4 py-3 text-neutral-700">{row.role}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* =====================================================
              01 / SPL LANGUAGE SYNTAX
              ===================================================== */}
          <section id="syntax" className="scroll-mt-24">
            <SectionHeader
              num="01"
              eyebrow="SPL Language Syntax"
              title="Named Modules, Types, Tagged Unions & Control Flow"
              summary={
                <>
                  SPL sits inside the deterministic semantic intersection of TypeScript and Python while staying
                  LL(1)-friendly for grammar-constrained decoding: <code className="font-semibold text-neutral-950">module name;</code>,{" "}
                  <code className="font-semibold text-neutral-950">pub</code>/<code className="font-semibold text-neutral-950">use</code>,{" "}
                  <code className="font-semibold text-neutral-950">{"#{ ... }"}</code> record literals, optional{" "}
                  <code className="font-semibold text-neutral-950">field?: T</code> keys, discriminated record unions,
                  pipes (<code className="font-semibold text-neutral-950">|&gt;</code>), ranges (<code className="font-semibold text-neutral-950">0..n</code> /{" "}
                  <code className="font-semibold text-neutral-950">1..=n</code>), flow-sensitive nullability narrowing,
                  and permissive external <code className="font-semibold text-neutral-950">Json as T</code> decoding.
                </>
              }
            />

            <CodeBlock code={SYNTAX_MODULE_EXAMPLE} language="spl" title="order_triage.spl — Modules, Optional Fields & Tagged Unions" showLineNumbers />

            <div className="mt-5">
              <CodeBlock code={SYNTAX_CONTROL_FLOW_EXAMPLE} language="spl" title="Pipes, Ranges, Narrowing, try? & External JSON Decoding" showLineNumbers />
            </div>

            <div className="mt-6 overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">SPL Type</th>
                    <th className="px-4 py-3">Runtime Representation</th>
                    <th className="px-4 py-3">Semantics</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {TYPE_SYSTEM_ROWS.map((row) => (
                    <tr key={row.spl} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-bold text-neutral-950">
                        {row.spl}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-red-600">{row.runtime}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="border border-neutral-950 bg-neutral-50 p-4 text-xs leading-relaxed text-neutral-700">
                <div className="mb-1 font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-950">
                  Immutability &amp; Unused Results
                </div>
                Variables are immutable (<code className="font-semibold text-neutral-950">let</code>) unless marked{" "}
                <code className="font-semibold text-neutral-950">let mut</code>. Discarding the return value of a pure
                expression statement is rejected at compile time with{" "}
                <code className="font-semibold text-red-600">E_UNUSED_RESULT</code>.
              </div>
              <div className="border border-neutral-950 bg-neutral-50 p-4 text-xs leading-relaxed text-neutral-700">
                <div className="mb-1 font-mono text-[11px] font-bold uppercase tracking-wider text-neutral-950">
                  Non-Recursive Aliases &amp; Strict Coercion
                </div>
                Recursive <code className="font-semibold text-neutral-950">type</code> cycles fail statically (
                <code className="font-semibold text-red-600">E_RECURSIVE_TYPE</code>) so every type lowers cleanly to
                finite JSON Schema. <code className="font-semibold text-neutral-950">Int</code> and{" "}
                <code className="font-semibold text-neutral-950">Float</code> require explicit{" "}
                <code className="font-semibold text-neutral-950">as</code> casts.
              </div>
            </div>
          </section>

          {/* =====================================================
              01B / BUILTINS AND EFFECTS
              ===================================================== */}
          <section id="builtins" className="scroll-mt-24">
            <SectionHeader
              num="01B"
              eyebrow="Builtins & Tools"
              title="Standard Library Builtins & Catalog-Gated Effects"
              summary={
                <>
                  Pure builtins (<code className="font-semibold text-neutral-950">src/builtins.ts</code>) share 1:1
                  semantics across the AST interpreter and transpiled TypeScript/Python runtimes. Every side-effecting
                  operation is <code className="font-semibold text-neutral-950">await</code>-ed, checked statically
                  against <code className="font-semibold text-neutral-950">catalog.toml</code>, and recorded in traces.
                </>
              }
            />

            <div className="space-y-6">
              {BUILTIN_GROUPS.map((g) => (
                <div key={g.ns} className="overflow-x-auto border border-neutral-950 bg-white">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-neutral-950 bg-neutral-50 px-4 py-2.5">
                    <div className="font-mono text-xs font-bold uppercase tracking-wider text-red-600">{g.ns}</div>
                    <div className="text-xs text-neutral-600">{g.subtitle}</div>
                  </div>
                  <table className="w-full text-left text-xs sm:text-sm">
                    <thead className="border-b border-neutral-200 bg-white font-mono text-[11px] uppercase tracking-wider text-neutral-500">
                      <tr>
                        <th className="px-4 py-2">Signature</th>
                        <th className="whitespace-nowrap px-3 py-2">Mode</th>
                        <th className="px-4 py-2">Description</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-200">
                      {g.items.map((item) => (
                        <tr key={item.sig} className="hover:bg-neutral-50">
                          <td className="px-4 py-2.5 font-mono text-xs font-semibold text-neutral-950">{item.sig}</td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px]">
                            {item.async ? (
                              <span className="border border-red-600 bg-red-50 px-1.5 py-0.5 text-red-700">await</span>
                            ) : item.pipeable ? (
                              <span className="border border-neutral-300 bg-neutral-100 px-1.5 py-0.5 text-neutral-700">|&gt;</span>
                            ) : (
                              <span className="text-neutral-400">sync</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-xs text-neutral-700">{item.desc}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>

            <div className="mt-8 overflow-x-auto border border-neutral-950 bg-white">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-neutral-950 bg-neutral-950 px-4 py-2.5 text-white">
                <div className="font-mono text-xs font-bold uppercase tracking-wider">Catalog-Gated Effects &amp; Tools</div>
                <div className="font-mono text-[11px] text-neutral-300">Always await-ed · statically verified &amp; trace-recorded</div>
              </div>
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-100 font-mono text-[11px] uppercase tracking-wider text-neutral-700">
                  <tr>
                    <th className="px-4 py-2.5">Effect / Tool Signature</th>
                    <th className="px-4 py-2.5">Catalog Gate</th>
                    <th className="px-4 py-2.5">Description</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {EFFECT_ROWS.map((row) => (
                    <tr key={row.effect} className="hover:bg-neutral-50">
                      <td className="px-4 py-3 font-mono text-xs font-bold text-neutral-950">{row.effect}</td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-red-600">{row.gate}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* =====================================================
              02 / CFG AND TYPECHECKING WHILE TRANSLATING
              ===================================================== */}
          <section id="cfg-translation" className="scroll-mt-24">
            <SectionHeader
              num="02"
              eyebrow="Constrained Translation"
              title="Lark CFG Token Masking & Bounded Compile-Repair Loop"
              summary={
                <>
                  During <code className="font-semibold text-neutral-950">spl translate</code>,{" "}
                  <code className="font-semibold text-neutral-950">buildCatalogLarkGrammar</code> compiles a
                  lookaround-free, trie-based <code className="font-semibold text-neutral-950">llguidance</code> Lark
                  CFG specialized to your exact catalog and installed dependencies. OpenAI token-masks the output
                  grammar, and SPL runs static linking + type checking with an automatic bounded repair loop (default 3
                  attempts).
                </>
              }
            />

            <div className="overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Catalog / Manifest Source</th>
                    <th className="px-4 py-3">What the Specialized Lark CFG Locks at Decode Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {CFG_LOCK_ROWS.map((row) => (
                    <tr key={row.source} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-bold text-red-600">
                        {row.source}
                      </td>
                      <td className="px-4 py-3 text-neutral-700">{row.locked}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
              {[
                {
                  step: "STEP 1",
                  title: "Prompt + Full Signatures",
                  body: "Injects catalog summary plus every direct dependency's exported pub type, pub fn, and pub async fn signatures.",
                },
                {
                  step: "STEP 2",
                  title: "Lark CFG Constrained Decode",
                  body: "Emits code through OpenAI Responses custom tool (emit_spl_v5) masked by spl_v5.lark; streams syntax-highlighted SPL live.",
                },
                {
                  step: "STEP 3",
                  title: "Static Check & Auto-Repair",
                  body: "Runs linkAndCheckSource; any type, nullability, or capability SplCompileError is fed back for targeted repair.",
                },
              ].map((c) => (
                <div key={c.step} className="border border-neutral-950 bg-white p-4">
                  <div className="font-mono text-[11px] font-bold uppercase tracking-widest text-red-600">{c.step}</div>
                  <div className="mt-1 text-sm font-bold text-neutral-950">{c.title}</div>
                  <p className="mt-1.5 text-xs leading-relaxed text-neutral-600">{c.body}</p>
                </div>
              ))}
            </div>
          </section>

          {/* =====================================================
              02B / RUNTIME CHECKS, SHA-256 CHECKSUMS & AUDITING
              ===================================================== */}
          <section id="runtime-audit" className="scroll-mt-24">
            <SectionHeader
              num="02B"
              eyebrow="Runtime Security & Integrity"
              title="Interpreter Sandbox, SHA-256 Checksums & Capability Auditing"
              summary={
                <>
                  <code className="font-semibold text-neutral-950">AstInterpreter</code> enforces deterministic logical
                  limits, checked 64-bit arithmetic, pure value isolation, and uncatchable VM traps. Four canonical
                  SHA-256 checksums pin source, catalog policy, package contents, and dependency lockfiles.
                </>
              }
            />

            <RuntimeSecurityDiagram />

            <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-2">
              <div className="overflow-x-auto border border-neutral-950 bg-white">
                <div className="border-b border-neutral-950 bg-neutral-950 px-4 py-2.5 font-mono text-[11px] font-bold uppercase tracking-wider text-white">
                  Default Deterministic Limits
                </div>
                <table className="w-full text-left text-xs">
                  <tbody className="divide-y divide-neutral-200">
                    {RUNTIME_LIMIT_ROWS.map((r) => (
                      <tr key={r.limit} className="hover:bg-neutral-50">
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono font-bold text-neutral-950">
                          {r.limit}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono font-bold text-red-600">{r.def}</td>
                        <td className="px-4 py-2.5 text-neutral-600">{r.desc}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="overflow-x-auto border border-neutral-950 bg-white">
                <div className="border-b border-neutral-950 bg-neutral-950 px-4 py-2.5 font-mono text-[11px] font-bold uppercase tracking-wider text-white">
                  The Four SHA-256 Checksums
                </div>
                <table className="w-full text-left text-xs">
                  <tbody className="divide-y divide-neutral-200">
                    {SHA256_ROWS.map((r) => (
                      <tr key={r.hash} className="hover:bg-neutral-50">
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono font-bold text-red-600">{r.hash}</td>
                        <td className="px-4 py-2.5 text-neutral-700">
                          <div className="font-mono text-[11px] font-semibold text-neutral-950">{r.input}</div>
                          <div className="mt-0.5 text-neutral-600">{r.norm}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="mt-5 border-l-4 border-red-600 bg-red-50/60 p-4 text-xs leading-relaxed text-neutral-800">
              <strong className="font-mono uppercase tracking-wider text-red-700">Two-Layer Dependency Audit: </strong>
              <code className="font-semibold text-neutral-950">spl audit</code> validates both (1){" "}
              <code className="font-semibold text-neutral-950">validateDependencyDeclaredCapabilities</code> — any
              capability declared in a dependency&apos;s manifest that is not explicitly granted by the host immediately
              fails audit even if unused in code — and (2) static AST checking of every module against its attenuated
              catalog.
            </div>
          </section>

          {/* =====================================================
              03 / MULTI-MODULE PROJECTS
              ===================================================== */}
          <section id="multimodule" className="scroll-mt-24">
            <SectionHeader
              num="03"
              eyebrow="Multi-Module Projects"
              title="Packages, use self:: Siblings, Split Capabilities & Sparse Registries"
              summary={
                <>
                  Organize projects across sibling files with{" "}
                  <code className="font-semibold text-neutral-950">use self::&lt;submod&gt;::...</code> and per-file{" "}
                  <code className="font-semibold text-neutral-950">&lt;stem&gt;.toml</code> capability sidecars, or share
                  reusable packages via local paths, Git repos, or sparse registries (
                  <code className="font-semibold text-neutral-950">.splpkg</code>). Entry points scan all reachable
                  modules, enforce per-file least privilege + optional root ceiling, and print the computed merged
                  master capabilities.
                </>
              }
            />

            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={MULTIMODULE_LIB_SPL} language="spl" title="Library: packages/math_pkg/src/math_pkg.spl" showLineNumbers />
              <CodeBlock code={MULTIMODULE_APP_SPL} language="spl" title="Consumer: workflow.spl" showLineNumbers />
            </div>

            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={SPLIT_WORKFLOWS_TOML} language="toml" title="Split Per-File Capabilities & [[workflows]] (spl.toml)" showLineNumbers />
              <CodeBlock code={MULTIMODULE_AUDIT_OUT} language="text" title="Computed Merged Master Capabilities & Dependency Audit" />
            </div>
          </section>

          {/* =====================================================
              04 / CATALOG.TOML AND RESTRICTIONS
              ===================================================== */}
          <section id="catalog" className="scroll-mt-24">
            <SectionHeader
              num="04"
              eyebrow="Policy & Sandboxing"
              title="catalog.toml / spl.toml Reference & Security Guards"
              summary={
                <>
                  Everything omitted from <code className="font-semibold text-neutral-950">catalog.toml</code> (or{" "}
                  <code className="font-semibold text-neutral-950">spl.toml</code>) is <strong>disabled by default</strong>.
                  Both files use the exact same parser and support <code className="font-semibold text-neutral-950">[dependencies]</code>{" "}
                  and <code className="font-semibold text-neutral-950">[dependencies.&lt;name&gt;.grant.*]</code> tables.
                </>
              }
            />

            <CodeBlock code={FULL_CATALOG_TOML} language="toml" title="catalog.toml — Full Capability Policy & Dependency Grants" showLineNumbers />

            <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
              {[
                {
                  title: "Virtual FS Symlink & Traversal Defense",
                  body: "Rejects null bytes, backslashes, absolute/drive paths, and '..'. Verifies realpath (walking ancestors for new write targets) so symlinks can never escape the mounted root.",
                },
                {
                  title: "SSRF Private-IP Blocking & Header Safety",
                  body: "DNS-checks initial URL and every redirect hop against loopback, RFC1918, cloud metadata (169.254/16), CGNAT, and ULA ranges. Strips Authorization/Cookie on cross-origin 3xx redirects and redacts secrets in traces.",
                },
                {
                  title: "Quoted Shell Command Templates",
                  body: "SPL programs cannot supply arbitrary shell strings. Every ${param} is escaped per target shell (PowerShell/POSIX/cmd) and runs with a stripped env_allowlist.",
                },
                {
                  title: "TOML 1.0 Inline Table Rule",
                  body: "When granting capabilities to a dependency, always declare [dependencies.<name>] as a table header (not inline = { path = ... }) before [dependencies.<name>.grant.*].",
                },
              ].map((card) => (
                <div key={card.title} className="border border-neutral-950 bg-neutral-50 p-4">
                  <div className="font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
                    {card.title}
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-neutral-600">{card.body}</p>
                </div>
              ))}
            </div>
          </section>

          {/* =====================================================
              05 / TRANSPILATION TO PYTHON & TYPESCRIPT
              ===================================================== */}
          <section id="transpilation" className="scroll-mt-24">
            <SectionHeader
              num="05"
              eyebrow="Dual-Target Transpilation"
              title="Compile SPL to Standalone TypeScript & Python"
              summary={
                <>
                  <code className="font-semibold text-neutral-950">spl build --target ts|py</code> emits clean,
                  zero-dependency TypeScript npm packages or Python 3.10+ packages (with{" "}
                  <code className="font-semibold text-neutral-950">TypedDict</code> +{" "}
                  <code className="font-semibold text-neutral-950">asyncio</code>), bundling linked dependencies and a
                  shared <code className="font-semibold text-neutral-950">_spl_runtime</code> sidecar with a baked{" "}
                  <code className="font-semibold text-neutral-950">DefaultSplHost</code>.
                </>
              }
            />

            <CodeBlock code={BUILD_CLI} language="bash" title="Build Commands & Emitted Package Layout" />

            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={BUILD_CONSUME_TS} language="ts" title="Consuming Transpiled TypeScript" />
              <CodeBlock code={BUILD_CONSUME_PY} language="py" title="Consuming Transpiled Python (Package Import)" />
            </div>

            <div className="mt-6 overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">SPL v5</th>
                    <th className="px-4 py-3 text-neutral-300">TypeScript (--target ts)</th>
                    <th className="px-4 py-3 text-red-400">Python (--target py)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200 font-mono">
                  {TRANSPILATION_MAP.map((row) => (
                    <tr key={row.spl} className="hover:bg-neutral-50">
                      <td className="px-4 py-3 font-semibold text-neutral-950">{row.spl}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.ts}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.py}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* =====================================================
              06 / COMMAND LINE
              ===================================================== */}
          <section id="cli" className="scroll-mt-24">
            <SectionHeader
              num="06"
              eyebrow="Command Line Interface"
              title="Complete spl CLI Reference"
              summary={
                <>
                  When <code className="font-semibold text-neutral-950">-c</code> is omitted, every command
                  auto-discovers manifests in order:{" "}
                  <code className="font-semibold text-neutral-950">spl.toml</code> →{" "}
                  <code className="font-semibold text-neutral-950">catalog.toml</code> →{" "}
                  <code className="font-semibold text-neutral-950">catalog.json</code>. Exit codes: <strong>0</strong>{" "}
                  success, <strong>1</strong> compile/CLI/audit error, <strong>2</strong> runtime VM trap.
                </>
              }
            />

            <div className="overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Command</th>
                    <th className="px-4 py-3">Description</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {CLI_COMMANDS.map((row) => (
                    <tr key={row.cmd} className="hover:bg-neutral-50">
                      <td className="px-4 py-3 font-mono text-xs font-bold text-red-600">{row.cmd}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* =====================================================
              07 / OPENAPI IMPORTS
              ===================================================== */}
          <section id="openapi" className="scroll-mt-24">
            <SectionHeader
              num="07"
              eyebrow="OpenAPI 3.x Client Generation"
              title="Import OpenAPI Specs into Pure-SPL Packages"
              summary={
                <>
                  <code className="font-semibold text-neutral-950">spl import</code> parses OpenAPI 3.x YAML/JSON
                  (zero external dependencies), expands server URL variables, compiles schemas into{" "}
                  <code className="font-semibold text-neutral-950">pub type</code> models (handling optional{" "}
                  <code className="font-semibold text-neutral-950">field?: T</code>, single-element{" "}
                  <code className="font-semibold text-neutral-950">allOf</code> aliases, enums, and cyclic refs),
                  serializes exploded &amp; comma-joined (<code className="font-semibold text-neutral-950">explode: false</code>)
                  array query params, generates <code className="font-semibold text-neutral-950">web.fetch</code> client
                  functions with <code className="font-semibold text-neutral-950">ClientConfig</code> headers, and
                  auto-wires grants into <code className="font-semibold text-neutral-950">catalog.toml</code> &amp;{" "}
                  <code className="font-semibold text-neutral-950">spl.lock</code>.
                </>
              }
            />

            <CodeBlock code={OPENAPI_CLI} language="bash" title="1. Import Local or Live OpenAPI 3.x Specifications" />
            <div className="mt-5">
              <CodeBlock code={OPENAPI_USAGE_SPL} language="spl" title="2. Call Imported Client Functions with Auth Headers" showLineNumbers />
            </div>
          </section>

          {/* =====================================================
              08 / MCP INTEGRATION WITH EXAMPLE
              ===================================================== */}
          <section id="mcp" className="scroll-mt-24">
            <SectionHeader
              num="08"
              eyebrow="Model Context Protocol"
              title="MCP Server Integration (Stdio & Streamable HTTP)"
              summary={
                <>
                  <code className="font-semibold text-neutral-950">McpClientManager</code> connects SPL workflows to
                  external stdio JSON-RPC 2.0 MCP servers and Streamable HTTP / SSE MCP servers (expanding{" "}
                  <code className="font-semibold text-neutral-950">{"${ENV_VAR}"}</code> placeholders). Every{" "}
                  <code className="font-semibold text-neutral-950">mcp.&lt;server&gt;.&lt;tool&gt;</code> call is locked
                  in the Lark CFG, verified statically before launch, and strictly schema-validated at runtime.
                </>
              }
            />

            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={MCP_CATALOG_TOML} language="toml" title="1. catalog.toml — Declare MCP Tool Schema" />
              <CodeBlock code={MCP_CONFIG_JSON} language="json" title="2. mcp.json — Stdio & HTTP Server Config" />
            </div>

            <div className="mt-5">
              <CodeBlock code={MCP_SERVER_MJS} language="ts" title="3. crm_mcp_server.mjs — Minimal Stdio MCP Server" showLineNumbers />
            </div>

            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={MCP_WORKFLOW_SPL} language="spl" title="4. triage.spl — Call MCP Tool Safely" showLineNumbers />
              <CodeBlock code={MCP_RUN_CLI} language="bash" title="5. Run & Record Replayable Trace" />
            </div>
          </section>

          {/* =====================================================
              09 / TRACING AND REPLAY
              ===================================================== */}
          <section id="tracing-replay" className="scroll-mt-24">
            <SectionHeader
              num="09"
              eyebrow="Determinism & Crash Recovery"
              title="NormativeTrace, Write-Ahead Logs & Strict Offline Replay"
              summary={
                <>
                  Every execution emits a canonical <code className="font-semibold text-neutral-950">NormativeTrace</code>{" "}
                  recording <code className="font-semibold text-neutral-950">source_sha256</code>,{" "}
                  <code className="font-semibold text-neutral-950">catalog_sha256</code>,{" "}
                  <code className="font-semibold text-neutral-950">lock_sha256</code>, and every effect in sequence
                  (with volatile telemetry separated into <code className="font-semibold text-neutral-950">non_normative_meta</code>{" "}
                  and sensitive headers redacted to <code className="font-semibold text-neutral-950">[REDACTED]</code>).
                </>
              }
            />

            <div className="mb-5 grid grid-cols-1 gap-4 md:grid-cols-3">
              {[
                {
                  mode: "live",
                  title: "Live Execution",
                  desc: "Dispatches effects via HostRuntime, records EffectRecords in sequence, and commits durable state atomically only on clean return.",
                },
                {
                  mode: "strict_replay",
                  title: "Strict Offline Replay",
                  desc: "0 live calls. Verifies SHA-256 digests and asserts byte-identical (seq, kind, target, args). Any drift traps uncatchable REPLAY_DIVERGENCE.",
                },
                {
                  mode: "recovery",
                  title: "WAL Crash Recovery",
                  desc: "Replays completed effects from an append-only JSONL Write-Ahead Log (--wal), then seamlessly switches to live dispatch for remaining work.",
                },
              ].map((m) => (
                <div key={m.mode} className="border border-neutral-950 bg-white p-4">
                  <div className="inline-block bg-neutral-950 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-widest text-white">
                    {m.mode}
                  </div>
                  <div className="mt-2 text-sm font-bold text-neutral-950">{m.title}</div>
                  <p className="mt-1 text-xs leading-relaxed text-neutral-600">{m.desc}</p>
                </div>
              ))}
            </div>

            <CodeBlock code={TRACE_JSON_EXAMPLE} language="json" title="NormativeTrace JSON Structure" showLineNumbers />
            <div className="mt-5">
              <CodeBlock code={REPLAY_CLI} language="bash" title="Recording, Crash-Recovery WAL & Strict Offline Replay" />
            </div>
          </section>

          {/* =====================================================
              10 / SAFE REFACTORING
              ===================================================== */}
          <section id="refactoring" className="scroll-mt-24">
            <SectionHeader
              num="10"
              eyebrow="Graph-Backed Refactoring"
              title="Safe Function Refactoring (AI CFG + Deterministic Rename & Move)"
              summary={
                <>
                  <code className="font-semibold text-neutral-950">spl refactor</code> (
                  <code className="font-semibold text-neutral-950">src/refactor.ts</code>) combines a host-side{" "}
                  <strong className="text-neutral-950">Symbol, Call, Type &amp; Capability Graph</strong> with plain SPL
                  text and <code className="font-semibold text-neutral-950">fn_refactor</code> Lark CFG decoding.
                  Mechanical refactors run deterministically with zero LLM tokens; semantic rewrites splice by AST byte
                  span and verify signature, caller, and capability invariants in memory before writing.
                </>
              }
            />

            <div className="mb-5 grid grid-cols-1 gap-4 md:grid-cols-3">
              {REFACTOR_MODES.map((m) => (
                <div key={m.mode} className="border border-neutral-950 bg-white p-4">
                  <div className="inline-block bg-neutral-950 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-widest text-white">
                    {m.mode}
                  </div>
                  <div className="mt-2 text-sm font-bold text-neutral-950">{m.title}</div>
                  <p className="mt-1 text-xs leading-relaxed text-neutral-600">{m.desc}</p>
                </div>
              ))}
            </div>

            <div className="mb-5 overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Invariant / Guard</th>
                    <th className="px-4 py-3">Diagnostic / Check</th>
                    <th className="px-4 py-3">Guarantee</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {REFACTOR_INVARIANTS.map((row) => (
                    <tr key={row.guard} className="hover:bg-neutral-50">
                      <td className="px-4 py-3 font-mono text-xs font-bold text-neutral-950">{row.guard}</td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-red-600">{row.code}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <CodeBlock code={REFACTOR_CLI} language="bash" title="AI Semantic Refactor, Deterministic Rename & Sidecar-Checked Move" />

            <div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-2 border-neutral-950 bg-neutral-50 p-6">
              <div>
                <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
                  Interactive Sandbox
                </div>
                <p className="mt-1 text-sm font-medium text-neutral-950">
                  Try translating prose to SPL, inspecting Lark CFG tokens, and running verified ASTs live in the browser.
                </p>
              </div>
              <Link
                href="/playground"
                className="inline-flex items-center gap-2 bg-red-600 px-5 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white shadow-[4px_4px_0px_0px_#0a0a0a] transition hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Open Live Playground
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
