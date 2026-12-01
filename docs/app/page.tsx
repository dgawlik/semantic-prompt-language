import Link from "next/link";
import { ArrowRight, Github, Play } from "lucide-react";
import { CodeBlock } from "@/components/CodeBlock";
import { PipelineDiagram, RuntimeSecurityDiagram } from "@/components/Diagrams";

const PROSE_WALKTHROUGH = `[workflow]
output = "ticket.spl"
prompt = """
Classify a refund ticket ({ id: Int, text: Str }) using classifier_default
as "approve" or "reject" with min_confidence 0.8.
- If uncertain (null), return "manual_review".
- If "approve", ask default for a brief 1-sentence approval reply.
- If "reject", return "rejected".
"""

[workflow.inputs]
ticket = { id = 1042, text = "Charged twice on my April statement" }`;

const CATALOG_WALKTHROUGH = `[package]
name = "refund_triage"
version = "0.1.0"
spl_version = "5"

[models]
default = "gpt-6-luna"

[decisions]
classifier_default = "gpt-4.1-mini"

[dependencies]
text_clean = { path = "../text_clean" }   # pure — 0 capabilities by default`;

const CLI_WALKTHROUGH = `# 1. Translate directly from a self-contained spl.toml / catalog.toml
spl translate spl.toml

# 2. Audit dependency capabilities & inspect SHA-256 + lock_sha256
spl audit
spl inspect ticket.spl -c spl.toml

# 3. Run interactively (module function menu + JSON / @file args) or call directly
spl run ticket.spl spl.toml --fn triage_ticket --arg ticket=@./ticket.json --trace-out trace.json

# 4. Verify byte-identical execution offline (0 API calls; traps on REPLAY_DIVERGENCE)
spl replay ticket.spl -c spl.toml --trace trace.json --strict

# 5. Transpile verified SPL + linked dependencies into standalone TypeScript or Python
spl build . --target ts -o dist/ts
spl build . --target py -o dist/py`;

const QUICKSTART_CLI = `git clone https://github.com/dgawlik/semantic-prompt-language.git
cd semantic-prompt-language
npm install && npm run build
npm link

# Scaffold a starter catalog.toml and workflow.txt
spl init

# Optional: install VS Code syntax highlighting for .spl
npm run install:vscode`;

const COMPARISON_ROWS = [
  {
    dim: "Control flow",
    agent: "Model decides next step at runtime",
    spl: "Node.js AST interpreter executes statically verified SPL deterministically",
  },
  {
    dim: "Model outputs",
    agent: "Often steer execution or shell commands",
    spl: "Untrusted data validated against strict JSON Schemas at the boundary",
  },
  {
    dim: "Permissions",
    agent: "Ambient access to all registered tools",
    spl: "Static capability audit + SHA-256 catalog hash verified before execution starts",
  },
  {
    dim: "Reproducibility",
    agent: "Non-deterministic; hard to debug",
    spl: "SHA-256-addressed .spl source & strict offline trace replay",
  },
  {
    dim: "Failure & state",
    agent: "Partial side effects on crashes",
    spl: "Transactional state (atomic commit on exit, rollback on trap) + WAL recovery",
  },
];

const FEATURES = [
  {
    num: "01",
    title: "Virtual-Root Filesystem Sandboxing",
    body: "Workflows only access explicitly mounted virtual roots (--mount workspace=./src). Path traversal (.., absolute paths) and symlink escapes are blocked unconditionally.",
  },
  {
    num: "02",
    title: "Leaf Decision & Generation APIs",
    body: "model.decide runs logprob-scored softmax classification with min_confidence thresholds; model.ask<T> enforces plain text or strict JSON Schema validation at the runtime boundary.",
  },
  {
    num: "03",
    title: "Direct Verified AST Execution",
    body: "Translate once into readable, statically verified .spl source (with catalog-specialized Lark CFG) and interpret the checked AST directly in Node.js with SHA-256 integrity.",
  },
  {
    num: "04",
    title: "Capability-Audited Packaging",
    body: "Share modules with pub/use and spl.toml. Every dependency defaults to pure (0 capabilities) unless explicitly granted & remapped, verified statically by spl audit and pinned in spl.lock.",
  },
  {
    num: "05",
    title: "Dual-Target TS & Python Build",
    body: "Compile verified SPL modules and linked dependencies into standalone TypeScript (package.json + tsconfig) or Python 3.10+ (pyproject.toml + TypedDict) via spl build --target ts|py.",
  },
  {
    num: "06",
    title: "Strict Replay, WAL & Logical Limits",
    body: "Recorded runs include lock_sha256, replay offline with zero live calls, commit durable state atomically, and trap with uncatchable REPLAY_DIVERGENCE or LIMIT_EXCEEDED on violations.",
  },
];

const USE_CASES = [
  {
    title: "Automated Triage & Routing",
    body: "Combine deterministic business rules and host risk scorers with calibrated model.decide confidence thresholds and human-review fallbacks.",
  },
  {
    title: "Strict Document Extraction",
    body: "Extract typed records with bounded try/catch or try? retries and compute totals with checked 64-bit integer arithmetic inside the interpreter.",
  },
  {
    title: "Auditable Code & Security Reviews",
    body: "Mount a read-only workspace root, inspect files with fs.list/fs.read, aggregate findings across files, and write reports to an isolated output root.",
  },
  {
    title: "Hybrid Tool & MCP Pipelines",
    body: "Orchestrate GitHub/CRM MCP servers, local JS tools, and argv-safe shell profiles with a single auditable capability manifest and full replay traces.",
  },
];

export default function LandingPage() {
  return (
    <div>
      {/* Hero */}
      <section className="bg-swiss-grid border-b border-neutral-950">
        <div className="mx-auto max-w-6xl px-6 pb-16 pt-16 sm:pb-24 sm:pt-24">
          <div className="mb-6 flex flex-wrap items-center gap-3 font-mono text-xs font-semibold uppercase tracking-widest">
            <span className="bg-red-600 px-2.5 py-1 text-white">SPL v5</span>
            <span className="text-neutral-950">Deterministic</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Natural Language</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Replayable Workflows for Node.js</span>
          </div>

          <h1 className="max-w-4xl text-4xl font-black tracking-tight text-neutral-950 sm:text-6xl sm:leading-[1.03]">
            Semantic Prompt Language.
            <br />
            <span className="text-red-600">The runtime owns control flow.</span>
          </h1>

          <p className="mt-6 max-w-2xl text-base leading-relaxed text-neutral-700 sm:text-lg">
            SPL converts plain-English workflows into readable, statically verified{" "}
            <code className="font-semibold text-neutral-950">.spl</code> programs interpreted directly in Node.js.
            Model calls are pushed down to explicit, schema-validated leaf effects, so every workflow is{" "}
            <strong className="font-semibold text-neutral-950">auditable, sandboxed, and strictly replayable.</strong>
          </p>

          <div className="mt-9 flex flex-wrap items-center gap-3">
            <Link
              href="/playground"
              className="inline-flex items-center gap-2 bg-red-600 px-6 py-3.5 font-mono text-xs font-bold uppercase tracking-wider text-white shadow-[4px_4px_0px_0px_#0a0a0a] transition hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Open Live Playground
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              href="/docs"
              className="inline-flex items-center gap-2 border border-neutral-950 bg-white px-6 py-3.5 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
            >
              Read Docs
              <ArrowRight className="h-4 w-4" />
            </Link>
            <a
              href="https://github.com/dgawlik/semantic-prompt-language"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 border border-neutral-300 bg-white px-5 py-3.5 font-mono text-xs font-bold uppercase tracking-wider text-neutral-700 transition hover:border-neutral-950 hover:text-neutral-950"
            >
              <Github className="h-4 w-4" />
              GitHub
            </a>
            <a
              href="https://github.com/dgawlik/semantic-prompt-language/blob/main/SPEC.md"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-3 font-mono text-xs font-semibold uppercase tracking-wider text-neutral-600 underline decoration-neutral-300 underline-offset-4 transition hover:text-red-600"
            >
              Read SPEC.md
            </a>
          </div>
        </div>
      </section>

      {/* How It Works + Pipeline SVG Diagram */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8 flex flex-col justify-between gap-2 border-b border-neutral-200 pb-4 sm:flex-row sm:items-end">
          <div>
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">01 / Architecture</div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">How It Works</h2>
          </div>
          <p className="font-mono text-xs text-neutral-500">
            Natural Language → Lark CFG → Static Check → Verified .spl → Node.js AST Interpreter
          </p>
        </div>

        <PipelineDiagram />

        <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
          {[
            {
              n: "1",
              t: "Prose + catalog.toml",
              d: "Write the workflow in plain English alongside a compact catalog declaring allowed models, folders, web domains, shell profiles, JS tools, and MCP servers.",
            },
            {
              n: "2",
              t: "Catalog-Specialized Lark CFG",
              d: "OpenAI llguidance masks token logits with SPL's Context-Free Grammar specialized to your catalog—locking profiles, FS roots, and option keys at decode time.",
            },
            {
              n: "3",
              t: "Static Type & Caps Check",
              d: "Typechecker verifies strict types, nullability, exhaustiveness, and catalog permissions (with a bounded check-repair loop), producing a readable .spl artifact.",
            },
            {
              n: "4",
              t: "AST Interpreter & Replay",
              d: "Interprets the checked AST directly in Node.js with logical limits, runtime schema checks, atomic state commits, and zero-API-call strict offline replay.",
            },
          ].map((step) => (
            <div key={step.n} className="border border-neutral-950 bg-white p-5">
              <div className="mb-2 inline-flex h-6 w-6 items-center justify-center bg-neutral-950 font-mono text-xs font-bold text-white">
                {step.n}
              </div>
              <h3 className="text-sm font-bold text-neutral-950">{step.t}</h3>
              <p className="mt-2 text-xs leading-relaxed text-neutral-600">{step.d}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Why SPL Comparison Table */}
      <section className="border-y border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">02 / Why SPL</div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              Traditional Agent Loops vs. SPL v5
            </h2>
            <p className="mt-2 max-w-2xl text-sm text-neutral-600">
              Agent loops let an LLM improvise branching, retries, and tool calls on every run. Small prompt drifts
              silently alter execution paths, hide permissions, and make bugs impossible to reproduce.
            </p>
          </div>

          <div className="overflow-x-auto border border-neutral-950 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-xs uppercase tracking-wider text-white">
                <tr>
                  <th className="px-5 py-3.5">Dimension</th>
                  <th className="px-5 py-3.5 text-neutral-400">Traditional Agent Loop</th>
                  <th className="px-5 py-3.5 text-red-400">Semantic Prompt Language (SPL v5)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.dim} className="hover:bg-neutral-50">
                    <td className="whitespace-nowrap px-5 py-3.5 font-mono text-xs font-bold uppercase text-neutral-950">
                      {row.dim}
                    </td>
                    <td className="px-5 py-3.5 text-neutral-500">{row.agent}</td>
                    <td className="px-5 py-3.5 font-medium text-neutral-950">{row.spl}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* 30-Second Walkthrough */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
          <div>
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              03 / 30-Second Walkthrough
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              From Prose to Verified SPL
            </h2>
          </div>
          <Link
            href="/playground"
            className="inline-flex items-center gap-1.5 font-mono text-xs font-bold uppercase tracking-wider text-red-600 hover:text-neutral-950"
          >
            Run live in Playground
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-5 lg:col-span-5">
            <CodeBlock code={PROSE_WALKTHROUGH} language="toml" title="1. [workflow] Embedded Prompt & Inputs" />
            <CodeBlock code={CATALOG_WALKTHROUGH} language="toml" title="2. spl.toml (Permissions & Dependencies)" />
          </div>
          <div className="lg:col-span-7">
            <CodeBlock code={CLI_WALKTHROUGH} language="bash" title="3. Translate, Audit, Run, Replay & Build" />
          </div>
        </div>
      </section>

      {/* Security & Trust Model + SVG Diagram */}
      <section className="border-y border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              04 / Security &amp; Trust Model
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              Catchable External Errors vs. Uncatchable Runtime Traps
            </h2>
          </div>

          <RuntimeSecurityDiagram />

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="border border-neutral-950 bg-white p-5">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
                Catchable Inside SPL (try / catch &amp; try?)
              </div>
              <p className="mt-2 text-xs leading-relaxed text-neutral-600">
                Network errors, <code className="font-semibold text-neutral-950">POLICY_DENIED</code>,{" "}
                <code className="font-semibold text-neutral-950">FS_NOT_FOUND</code>,{" "}
                <code className="font-semibold text-neutral-950">MODEL_SCHEMA_ERROR</code>,{" "}
                <code className="font-semibold text-neutral-950">MODEL_OUTPUT_TRUNCATED</code>, and{" "}
                <code className="font-semibold text-neutral-950">TOOL_ERROR</code>—allowing workflows to retry or fall
                back gracefully.
              </p>
            </div>
            <div className="border border-red-600 bg-red-50 p-5">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-red-700">
                Uncatchable Runtime Traps (Immediate Halt + Rollback)
              </div>
              <p className="mt-2 text-xs leading-relaxed text-red-950">
                <code className="font-semibold">LIMIT_EXCEEDED</code>, <code className="font-semibold">NUM_OVERFLOW</code>,{" "}
                <code className="font-semibold">DIV_BY_ZERO</code>,{" "}
                <code className="font-semibold">FLOAT_NON_FINITE</code>,{" "}
                <code className="font-semibold">SHIFT_OUT_OF_RANGE</code>,{" "}
                <code className="font-semibold">INDEX_OUT_OF_BOUNDS</code>, and{" "}
                <code className="font-semibold">REPLAY_DIVERGENCE</code>. Generated code can never bypass budgets or
                replay integrity.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Core Features */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">05 / Core Features</div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
            Engineered for Determinism &amp; Auditability
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => (
            <div key={f.num} className="border border-neutral-950 bg-white p-6">
              <div className="font-mono text-xs font-bold text-red-600">{f.num}</div>
              <h3 className="mt-2 text-base font-bold text-neutral-950">{f.title}</h3>
              <p className="mt-2 text-xs leading-relaxed text-neutral-600">{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Built For + Quick Start */}
      <section className="border-t border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
            <div className="lg:col-span-6">
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">06 / Built For</div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">Real Production Workflows</h2>
              <div className="mt-6 space-y-3">
                {USE_CASES.map((u) => (
                  <div key={u.title} className="border-l-2 border-red-600 bg-white py-3 pl-4 pr-4">
                    <h3 className="text-sm font-bold text-neutral-950">{u.title}</h3>
                    <p className="mt-1 text-xs leading-relaxed text-neutral-600">{u.body}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-6">
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">07 / Quick Start</div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">Install CLI &amp; Start Building</h2>
              <div className="mt-6">
                <CodeBlock code={QUICKSTART_CLI} language="bash" title="Local Setup (Node.js 22+)" />
              </div>
              <div className="mt-6 flex flex-wrap gap-3">
                <Link
                  href="/playground"
                  className="inline-flex items-center gap-2 bg-neutral-950 px-5 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-red-600"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Launch Live Playground
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
