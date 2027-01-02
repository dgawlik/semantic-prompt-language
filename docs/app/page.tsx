import Link from "next/link";
import { ArrowRight, Download, Github, Play } from "lucide-react";
import { CodeBlock } from "@/components/CodeBlock";
import { PipelineDiagram, RuntimeSecurityDiagram } from "@/components/Diagrams";

const SPL_WALKTHROUGH = `module order_pipeline;

pub struct Order { id: string, total: number }

pub enum Status {
  Pending,
  Paid(number),
  Failed { reason: string },
}

pub async effect OrderRepo {
  fn save(id: string, payload_json: string) -> Result[Null, Error];
}

// Read-only row polymorphism + auto-inferred async effects
pub fn record_order(o: { readonly id: string, .. }, st: Status) -[OrderRepo]-> Result[string, Error] {
  let msg = match st {
    Status::Pending => "pending",
    Status::Paid(amt) => \`paid \${amt.to[string]()}\`,
    Status::Failed { reason } => \`failed: \${reason}\`,
  };
  OrderRepo.save(o.id, msg)?;
  Ok(\`#\${o.id}: \${msg}\`)
}

test "mocks async OrderRepo cleanly" {
  with_effects {
    OrderRepo: { save: (_id: string, _p: string) => Ok(null) },
  } {
    let o = Order { id: "A1", total: 42 };
    assert_eq(record_order(o, Status::Paid(o.total)), Ok("#A1: paid 42"));
  }
}`;

const MANIFEST_WALKTHROUGH = `[package]
name = "order_service"
version = "0.1.0"
kind = "app"
entry = "src/main.spl"

[test]
timeout_ms = 5000

[dependencies]
pricing = { path = "../pricing_lib" }
http_kit = { github = "acme/spl-http-kit", ref = "v1.2.0" }
vendor = { zip = "./vendor/csv.zip", sha256 = "e3b0c44..." }
wasm_bridge = { path = "./deps/wasm_bridge" }  # auto-bound JS/TS!`;

const CLI_WALKTHROUGH = `# 1. Scaffold a runnable app or reusable library package
spl init my_app --app

# 2. Generate live LLM context (EBNF + invariants + stdlib + SPL & JS/TS deps)
spl context my_app --deps-only

# 3. Link, typecheck, and run all mocked unit tests offline
spl check my_app

# 4. Formally verify contracts, explicit heap framing, loops & trap-freedom
spl verify examples/12_verified_ledger_app.spl
spl verify examples/13_unverified_buggy_ledger.spl --emit-test

# 5. Inspect full transitive effect tree & lockfile effect diffs
spl install my_app
spl audit my_app --diff --deny proc

# 6. Run app, or build standalone ESM JS + .d.ts + .effects.json (or native WasmGC)
spl run my_app
spl build my_app --out dist --target wasm-gc`;

const QUICKSTART_CLI = `git clone https://github.com/dgawlik/semantic-prompt-language.git
cd semantic-prompt-language
npm install && npm run build
npm test                        # 124/124 compiler, soundness, verification, runtime & WasmGC tests

# Formally verify a ledger app (pass) and inspect counterexamples on a buggy one (fail)
node dist/src/cli.js verify examples/12_verified_ledger_app.spl
node dist/src/cli.js verify examples/13_unverified_buggy_ledger.spl --emit-test

# Try an example or the SPL -> JS -> WASM Paddle Bounce game
node dist/src/cli.js check examples/wasm-game --all-tests
node dist/src/cli.js run   examples/wasm-game`;

const COMPARISON_ROWS = [
  {
    dim: "Type Soundness",
    raw: "TypeScript erases types at runtime; `any`, covariance & casts corrupt state",
    spl: "100% sound Algebraic Subtyping (invariant Array[T], in/out fields, Value Restriction)",
  },
  {
    dim: "Null & Indexing",
    raw: "`undefined` leaks on OOB `arr[99]`; null/undefined confusion",
    spl: "No `undefined`; `arr[i]` returns `Option[T]` (`Some(null)` vs `None`)",
  },
  {
    dim: "Numbers & Operators",
    raw: "`NaN !== NaN`, silent `1/0 === Infinity`, operator-precedence bugs",
    spl: "Strictly finite `number` (`-0`→`0`), Pony/Pyret flat binary operators, `checked_*`",
  },
  {
    dim: "Side Effects & Tests",
    raw: "Ambient I/O, manual `async`/`await` coloring, brittle global mocks",
    spl: "Compiler-inferred effects, automatic `async` + `$async` HOFs, scoped `with_effects`",
  },
  {
    dim: "JS/TS Interop",
    raw: "Unchecked external payloads & shared-mutation aliasing",
    spl: "Auto-bound `.d.ts`/`.ts`/`.js`, cycle-safe `FromJs`/`ToJs` clones, `JsRef[T]`",
  },
  {
    dim: "Formal Verification",
    raw: "External bolting or runtime-only assertions; silent aliasing & float rounding bugs",
    spl: "Built-in `spl verify` (deductive + bounded SMT), `readonly struct`, `modifies`, `!ref_eq`, Safe-Int + `QF_FP`",
  },
];

const FEATURES = [
  {
    num: "01",
    title: "Algebraic Subtyping & Row Polymorphism",
    body: "Simple-sub/MLsub biunification over Object (⊤), Never (⊥), unions, intersections, nominal structs, and structural row constraints with covariant reads and invariant writes.",
  },
  {
    num: "02",
    title: "Pony/Pyret Flat Operators & Traits",
    body: "Mixing distinct binary operators or chaining comparisons without parentheses is a compile error (E_FLAT_OP). Operator traits follow strict coherence & orphan rules with derived != and Ord.",
  },
  {
    num: "03",
    title: "Inferred Effects & Auto-Async Lowering",
    body: "Effects (fs, net, proc, env, clock, rand, io, ffi, custom effects) are inferred from bodies. Async functions and dual sync/$async HOF companions are lowered automatically.",
  },
  {
    num: "04",
    title: "Zero-Wrapper Runtime Reflection",
    body: "Primitives dispatch via typeof; SPL composites carry non-enumerable [SPL_META] descriptors exposing fields, variants, and type-checked ctor.construct(args) -> Result.",
  },
  {
    num: "05",
    title: "Packages, Hardened Zips & JS/TS Binding",
    body: "Point spl.toml dependencies at folders, GitHub repos, or .zip archives with zip-slip/symlink/zip-bomb protection, spl.lock pinning, and auto-generated sound JS/TS FFI bindings.",
  },
  {
    num: "06",
    title: "Formal Verification & SMT Proving",
    body: "Zero-breaking contracts (`requires`, `ensures`, `modifies`, `invariant`, `decreases`, `forall`/`exists`), deeply immutable `readonly struct` & `ReadonlyArray[T]`, explicit heap aliasing detection, Safe-Int + `QF_FP`, and `spl verify` (`z3`/`cvc5` or built-in solver).",
  },
];

const SHOWCASE_CARDS = [
  {
    title: "13 Self-Tested Core Examples (examples/01..13)",
    body: "Progressive executable modules covering primitives, flat operators, Algebraic Subtyping, recursive ADTs, traits, effects, reflection, FFI, and passing/failing formally verified ledger apps (`12_verified_ledger_app.spl` & `13_unverified_buggy_ledger.spl`).",
  },
  {
    title: "SPL → JS → WebAssembly Arcade (examples/wasm-game)",
    body: "Multi-module SPL Paddle Bounce game whose pure numeric physics kernel compiles via `spl build` to JS and then to a validated 667-byte WebAssembly 1.0 binary (`dist/game.wasm`) playable directly in index.html.",
  },
  {
    title: "Informational Effect Auditing (spl audit)",
    body: "Prints full package → module → function effect trees, detects newly added dependency effects with `--diff` against `spl.lock`, and supports CI gates with `--deny <effect>`.",
  },
  {
    title: "Deterministic Offline Tests (spl check)",
    body: "Links the full package graph, typechecks every module, and runs all root package tests under denied-by-default effects with per-test timeouts (`with_effects` required for mocks).",
  },
];

export default function LandingPage() {
  return (
    <div>
      {/* Hero */}
      <section className="bg-swiss-grid border-b border-neutral-950">
        <div className="mx-auto max-w-6xl px-6 pb-16 pt-16 sm:pb-24 sm:pt-24">
          <div className="mb-6 flex flex-wrap items-center gap-3 font-mono text-xs font-semibold uppercase tracking-widest">
            <span className="bg-red-600 px-2.5 py-1 text-white">SPL v6</span>
            <span className="text-neutral-950">100% Sound Type System</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Inferred Effects</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">TS/JS &amp; WebAssembly</span>
          </div>

          <h1 className="max-w-4xl text-4xl font-black tracking-tight text-neutral-950 sm:text-6xl sm:leading-[1.03]">
            SPL v6.
            <br />
            <span className="text-red-600">Sound by construction. Built for LLMs &amp; JS.</span>
          </h1>

          <p className="mt-6 max-w-2xl text-base leading-relaxed text-neutral-700 sm:text-lg">
            A minimal, LLM-friendly language with{" "}
            <strong className="font-semibold text-neutral-950">Algebraic Subtyping</strong>, Pony/Pyret flat binary
            operators, exhaustive ADTs, compiler-inferred mockable effects, and zero-wrapper runtime reflection—compiling
            to idiomatic{" "}
            <code className="font-semibold text-neutral-950">ESM JS + .d.ts</code> and{" "}
            <code className="font-semibold text-neutral-950">WebAssembly</code> with zero runtime npm dependencies.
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
              SPEC.md
            </a>
            <a
              href="https://github.com/dgawlik/semantic-prompt-language/blob/main/RUNTIME.md"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-3 font-mono text-xs font-semibold uppercase tracking-wider text-neutral-600 underline decoration-neutral-300 underline-offset-4 transition hover:text-red-600"
            >
              RUNTIME.md
            </a>
          </div>

          <div className="mt-8 flex flex-col justify-between gap-4 border border-neutral-950 border-l-4 border-l-red-600 bg-white p-5 sm:flex-row sm:items-center">
            <div className="max-w-2xl">
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
                Start Here / Agent Skill
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-neutral-700">
                New to SPL v6? Start by downloading{" "}
                <code className="font-mono font-semibold text-neutral-950">SKILL.md</code> and adding it to your coding
                agent. It bundles the complete EBNF grammar, soundness invariants, standard library reference, and{" "}
                <code className="font-mono font-semibold text-neutral-950">spl check</code> /{" "}
                <code className="font-mono font-semibold text-neutral-950">spl context</code> workflow.
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              <a
                href="/api/skill"
                download="SKILL.md"
                className="inline-flex items-center gap-2 bg-neutral-950 px-4 py-2.5 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-red-600"
              >
                <Download className="h-3.5 w-3.5" />
                Download SKILL.md
              </a>
              <a
                href="https://github.com/dgawlik/semantic-prompt-language/blob/main/skills/spl-lang/SKILL.md"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 border border-neutral-300 bg-white px-3.5 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider text-neutral-700 transition hover:border-neutral-950 hover:text-neutral-950"
              >
                View on GitHub
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Architecture + Pipeline SVG Diagram */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8 flex flex-col justify-between gap-2 border-b border-neutral-200 pb-4 sm:flex-row sm:items-end">
          <div>
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">01 / Architecture</div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">How SPL v6 Works</h2>
          </div>
          <p className="font-mono text-xs text-neutral-500">
            SPL + JS/TS Deps → Biunification &amp; Effect Inference → ESM JS + .d.ts → Node / Browser / WASM
          </p>
        </div>

        <PipelineDiagram />

        <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
          {[
            {
              n: "1",
              t: "Packages & JS/TS Deps",
              d: "Declare folder, GitHub, or .zip dependencies in spl.toml. JS/TS packages auto-generate sound SPL FFI bindings from .d.ts/.ts/.js exports.",
            },
            {
              n: "2",
              t: "Algebraic Subtyping Check",
              d: "Global biunification enforces invariant Array[T], read/write row polarity, Value Restriction, flat binary operators, and exhaustive pattern matching.",
            },
            {
              n: "3",
              t: "Uniform JS + Auto-Async",
              d: "Compiles single unmangled generic ESM functions, TypeScript .d.ts declarations, dual sync/$async HOF companions, and validating FFI export wrappers.",
            },
            {
              n: "4",
              t: "Audit, Test & WASM",
              d: "Run offline tests via spl check with with_effects mocks, inspect transitive effect trees via spl audit --diff, or compile pure kernels to .wasm.",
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

      {/* Why SPL v6 Comparison Table */}
      <section className="border-y border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">02 / Why SPL v6</div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              TypeScript / Raw JS vs. SPL v6
            </h2>
            <p className="mt-2 max-w-2xl text-sm text-neutral-600">
              SPL v6 keeps zero-cost primitive interop with the JavaScript ecosystem while closing the classic runtime
              and type-system soundness holes that trip up both humans and LLMs.
            </p>
          </div>

          <div className="overflow-x-auto border border-neutral-950 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-xs uppercase tracking-wider text-white">
                <tr>
                  <th className="px-5 py-3.5">Dimension</th>
                  <th className="px-5 py-3.5 text-neutral-400">TypeScript / Raw JS</th>
                  <th className="px-5 py-3.5 text-red-400">SPL v6</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.dim} className="hover:bg-neutral-50">
                    <td className="whitespace-nowrap px-5 py-3.5 font-mono text-xs font-bold uppercase text-neutral-950">
                      {row.dim}
                    </td>
                    <td className="px-5 py-3.5 text-neutral-500">{row.raw}</td>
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
              Minimal Syntax, Full Soundness
            </h2>
          </div>
          <Link
            href="/playground"
            className="inline-flex items-center gap-1.5 font-mono text-xs font-bold uppercase tracking-wider text-red-600 hover:text-neutral-950"
          >
            Compile &amp; run in Playground
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <CodeBlock code={SPL_WALKTHROUGH} language="spl" title="1. src/main.spl — ADTs, Row Polymorphism & Mocked Effects" showLineNumbers />
          </div>
          <div className="space-y-5 lg:col-span-5">
            <CodeBlock code={MANIFEST_WALKTHROUGH} language="toml" title="2. spl.toml — Folders, GitHub, Zips & JS/TS" />
            <CodeBlock code={CLI_WALKTHROUGH} language="bash" title="3. Check, Audit, Run, Build & WASM" />
          </div>
        </div>
      </section>

      {/* Soundness & FFI Boundary */}
      <section className="border-y border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              04 / Soundness &amp; FFI Model
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              Recoverable Option / Result vs. Uncatchable Traps
            </h2>
          </div>

          <RuntimeSecurityDiagram />

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="border border-neutral-950 bg-white p-5">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
                Explicit Recoverable Errors (Option[T] &amp; Result[T, E] + ?)
              </div>
              <p className="mt-2 text-xs leading-relaxed text-neutral-600">
                Safe array reads (<code className="font-semibold text-neutral-950">arr[i] -&gt; Option[T]</code>),
                fallible writes (<code className="font-semibold text-neutral-950">arr.set(i, v)</code>), fallible
                conversions (<code className="font-semibold text-neutral-950">.try_to[number]()</code>), JSON parsing,
                dynamic <code className="font-semibold text-neutral-950">ctor.construct</code>, and every FFI call
                return typed <code className="font-semibold text-neutral-950">Option</code> /{" "}
                <code className="font-semibold text-neutral-950">Result</code> values with ergonomic{" "}
                <code className="font-semibold text-neutral-950">?</code> propagation.
              </p>
            </div>
            <div className="border border-red-600 bg-red-50 p-5">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-red-700">
                Uncatchable SplTrap &amp; FFI Boundary Protection
              </div>
              <p className="mt-2 text-xs leading-relaxed text-red-950">
                <code className="font-semibold">DivisionByZero</code>,{" "}
                <code className="font-semibold">NonFiniteNumber</code>,{" "}
                <code className="font-semibold">IndexOutOfBounds</code> (on statement{" "}
                <code className="font-semibold">arr[i] = v;</code>),{" "}
                <code className="font-semibold">UnmockedEffect</code>, and{" "}
                <code className="font-semibold">Panic</code> abort cleanly without untyped exception leaks. Exported{" "}
                <code className="font-semibold">pub fn</code> wrappers validate untrusted JS callers via{" "}
                <code className="font-semibold">FromJs</code>.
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
            18 Verified Soundness Invariants. Zero Runtime Dependencies.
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

      {/* Examples & Quick Start */}
      <section className="border-t border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
            <div className="lg:col-span-6">
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
                06 / Examples &amp; Toolchain
              </div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">Included in This Repository</h2>
              <div className="mt-6 space-y-3">
                {SHOWCASE_CARDS.map((u) => (
                  <div key={u.title} className="border-l-2 border-red-600 bg-white py-3 pl-4 pr-4">
                    <h3 className="text-sm font-bold text-neutral-950">{u.title}</h3>
                    <p className="mt-1 text-xs leading-relaxed text-neutral-600">{u.body}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-6">
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">07 / Quick Start</div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">Build, Test &amp; Run Locally</h2>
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
                <Link
                  href="/docs"
                  className="inline-flex items-center gap-2 border border-neutral-950 bg-white px-5 py-3 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
                >
                  Full Technical Reference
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
