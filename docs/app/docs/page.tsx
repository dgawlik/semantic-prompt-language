import Link from "next/link";
import { ArrowRight, Play } from "lucide-react";
import { CodeBlock } from "@/components/CodeBlock";
import { PipelineDiagram, RuntimeSecurityDiagram } from "@/components/Diagrams";
import {
  CLI_COMMANDS,
  DOCS_TOC,
  EFFECTS_SAMPLE_SPL,
  EXAMPLES_LIST,
  JS_MAPPING_ROWS,
  LOCKFILE_SAMPLE,
  PACKAGE_TOML_SAMPLE,
  REFLECTION_SAMPLE_SPL,
  SOUNDNESS_INVARIANTS,
  SRC_MODULE_MAP,
  SYNTAX_SAMPLE_SPL,
  TRAITS_SAMPLE_SPL,
  TYPE_SYSTEM_ROWS,
  VERIFICATION_CLI_SAMPLE,
  VERIFICATION_ROWS,
  VERIFICATION_SAMPLE_SPL,
  WASM_BUILD_CLI,
} from "./docs-data";

export const metadata = {
  title: "SPL v6 Technical Documentation — Type System, Formal Verification, Effects & WASM",
  description:
    "Complete technical reference for SPL v6: Algebraic Subtyping, Formal Verification (SMT-LIB2, readonly struct, explicit heap), Pony/Pyret flat operators, traits, inferred effects, zero-wrapper reflection, JS/TS auto-FFI, packages, CLI, LLM Agent Skill, and WebAssembly.",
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
            <span className="bg-red-600 px-2.5 py-1 text-white">SPL v6 Reference</span>
            <span className="text-neutral-950">Algebraic Subtyping</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Inferred Effects</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">JS/TS &amp; WASM</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Agent Skill</span>
          </div>

          <h1 className="max-w-4xl text-3xl font-black tracking-tight text-neutral-950 sm:text-5xl">
            SPL v6 <span className="text-red-600">Technical Documentation</span>
          </h1>
          <p className="mt-4 max-w-3xl text-sm leading-relaxed text-neutral-700 sm:text-base">
            Authoritative reference matching <code className="font-semibold text-neutral-950">SPEC.md</code>,{" "}
            <code className="font-semibold text-neutral-950">VERIFICATION_SPEC.md</code>,{" "}
            <code className="font-semibold text-neutral-950">WASM_SPEC.md</code>,{" "}
            <code className="font-semibold text-neutral-950">RUNTIME.md</code>, and{" "}
            <code className="font-semibold text-neutral-950">grammar/spl_v6.ebnf</code>—covering the Algebraic Subtyping
            checker, formal verification (<code className="font-semibold text-neutral-950">spl verify</code>), Pony/Pyret
            flat operators, traits, inferred mockable effects, runtime reflection, auto-generated JS/TS FFI bindings,
            hardened packages, CLI commands, and WebAssembly compilation.
          </p>

          {/* Mobile Quick-Jump Pills */}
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
          {/* 00 / ARCHITECTURE */}
          <section id="architecture" className="scroll-mt-24">
            <SectionHeader
              num="00"
              eyebrow="Architecture"
              title="Compiler, Runtime & Toolchain Module Map"
              summary={
                <>
                  SPL v6 has <strong>zero runtime npm dependencies</strong>. Everything—lexer, parser, biunification
                  type solver, effect inferrer, ESM/.d.ts codegen, safe runtime, TOML/ZIP package resolver, JS/TS
                  auto-binder, and CLI—lives cleanly under <code className="font-semibold text-neutral-950">src/</code>.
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
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-bold text-red-600">{row.mod}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.role}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 01 / TYPE SYSTEM */}
          <section id="type-system" className="scroll-mt-24">
            <SectionHeader
              num="01"
              eyebrow="Type System"
              title="Algebraic Subtyping Lattice, Variance & Soundness Invariants"
              summary={
                <>
                  Global principal type inference via Simple-sub/MLsub biunification over{" "}
                  <code className="font-semibold text-neutral-950">Object</code> (⊤) and{" "}
                  <code className="font-semibold text-neutral-950">Never</code> (⊥), with built-in interfaces (
                  <code className="font-semibold text-neutral-950">Primitive</code>,{" "}
                  <code className="font-semibold text-neutral-950">Numeric</code>,{" "}
                  <code className="font-semibold text-neutral-950">Callable</code>,{" "}
                  <code className="font-semibold text-neutral-950">Composite</code>), nominal structs, structural row
                  polymorphism, and isorecursive ADTs.
                </>
              }
            />

            <div className="overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">SPL v6 Type</th>
                    <th className="px-4 py-3">JS Representation</th>
                    <th className="px-4 py-3">Semantics</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {TYPE_SYSTEM_ROWS.map((row) => (
                    <tr key={row.spl} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-bold text-neutral-950">{row.spl}</td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-red-600">{row.js}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-6 overflow-x-auto border border-neutral-950 bg-white">
              <div className="border-b border-neutral-950 bg-neutral-950 px-4 py-2.5 font-mono text-[11px] font-bold uppercase tracking-wider text-white">
                Key Soundness Invariants (SPEC §9)
              </div>
              <table className="w-full text-left text-xs sm:text-sm">
                <tbody className="divide-y divide-neutral-200">
                  {SOUNDNESS_INVARIANTS.map((r) => (
                    <tr key={r.case} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs font-bold text-red-600">{r.case}</td>
                      <td className="px-4 py-2.5 text-neutral-700">{r.rule}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 02 / SYNTAX & FLAT OPERATORS */}
          <section id="syntax-operators" className="scroll-mt-24">
            <SectionHeader
              num="02"
              eyebrow="Syntax & Pattern Matching"
              title="Pony/Pyret Flat Operators, Expression Blocks & Exhaustive Match"
              summary={
                <>
                  Defined formally in <code className="font-semibold text-neutral-950">grammar/spl_v6.ebnf</code>.
                  Mixing distinct binary operators without explicit parentheses (<code className="font-semibold text-red-600">1 + 2 * 3</code>)
                  or chaining comparisons (<code className="font-semibold text-red-600">a &lt; b &lt; c</code>) fails
                  at parse time (<code className="font-semibold text-red-600">E_FLAT_OP</code>). Blocks ending with an
                  expression evaluate to that value; blocks ending with <code className="font-semibold text-neutral-950">;</code> evaluate to{" "}
                  <code className="font-semibold text-neutral-950">null: Null</code>.
                </>
              }
            />
            <CodeBlock code={SYNTAX_SAMPLE_SPL} language="spl" title="ADTs, Exhaustive match, Flat Operators & Row Polymorphism" showLineNumbers />
          </section>

          {/* 03 / TRAITS & STDLIB */}
          <section id="traits-stdlib" className="scroll-mt-24">
            <SectionHeader
              num="03"
              eyebrow="Traits & Conversions"
              title="Uniform Runtime Dispatch, Coherence & Standard Library Shims"
              summary={
                <>
                  Traits support associated types, operator overloading (<code className="font-semibold text-neutral-950">Add</code>,{" "}
                  <code className="font-semibold text-neutral-950">Sub</code>,{" "}
                  <code className="font-semibold text-neutral-950">Mul</code>,{" "}
                  <code className="font-semibold text-neutral-950">Eq</code>,{" "}
                  <code className="font-semibold text-neutral-950">Ord: Eq</code>), and explicit conversions via{" "}
                  <code className="font-semibold text-neutral-950">From</code>/<code className="font-semibold text-neutral-950">To</code> and{" "}
                  <code className="font-semibold text-neutral-950">TryFrom</code>/<code className="font-semibold text-neutral-950">TryTo</code>.
                  Built-in primitive impls are sealed; orphan and duplicate impls are rejected statically. UFCS checks
                  inherent/trait methods before free functions; field closures invoke as{" "}
                  <code className="font-semibold text-neutral-950">(obj.f)(args)</code>.
                </>
              }
            />
            <CodeBlock code={TRAITS_SAMPLE_SPL} language="spl" title="Operator Traits with Derived != and <, <=, >, >=" showLineNumbers />
          </section>

          {/* 04 / EFFECTS & TEST MOCKING */}
          <section id="effects-testing" className="scroll-mt-24">
            <SectionHeader
              num="04"
              eyebrow="Side Effects & Testing"
              title="Compiler-Inferred Effects, Auto-Async & Scoped with_effects"
              summary={
                <>
                  Core sync effects (<code className="font-semibold text-neutral-950">env</code>,{" "}
                  <code className="font-semibold text-neutral-950">clock</code>,{" "}
                  <code className="font-semibold text-neutral-950">rand</code>,{" "}
                  <code className="font-semibold text-neutral-950">io</code>,{" "}
                  <code className="font-semibold text-neutral-950">ffi</code>), core async effects (
                  <code className="font-semibold text-neutral-950">fs</code>,{" "}
                  <code className="font-semibold text-neutral-950">net</code>,{" "}
                  <code className="font-semibold text-neutral-950">proc</code>,{" "}
                  <code className="font-semibold text-neutral-950">ffi_async</code>), and custom{" "}
                  <code className="font-semibold text-neutral-950">[async] effect</code> traits are inferred
                  transitively across the call graph. Functions using async effects automatically compile to JS{" "}
                  <code className="font-semibold text-neutral-950">async function</code>; effect-polymorphic HOFs emit
                  both sync and <code className="font-semibold text-neutral-950">$async</code> companions.
                </>
              }
            />
            <CodeBlock code={EFFECTS_SAMPLE_SPL} language="spl" title="Custom Async Effect, Dual-Mode HOF & Mocked Test" showLineNumbers />
          </section>

          {/* 05 / RUNTIME & REFLECTION */}
          <section id="runtime-reflection" className="scroll-mt-24">
            <SectionHeader
              num="05"
              eyebrow="Safe Runtime & Metadata"
              title="Zero-Wrapper Reflection, Finite Math & Traps"
              summary={
                <>
                  Every value exposes <code className="font-semibold text-neutral-950">.meta()</code> and{" "}
                  <code className="font-semibold text-neutral-950">meta[T]()</code> without boxing JS primitives.
                  SPL-allocated objects and arrays carry a non-enumerable{" "}
                  <code className="font-semibold text-neutral-950">[SPL_META]</code> symbol invisible to{" "}
                  <code className="font-semibold text-neutral-950">JSON.stringify</code> and JS loops, while constructors
                  expose type-checked <code className="font-semibold text-neutral-950">construct(args) -&gt; Result</code>.
                </>
              }
            />
            <RuntimeSecurityDiagram />
            <div className="mt-5">
              <CodeBlock code={REFLECTION_SAMPLE_SPL} language="spl" title="Reflection on Primitives, Empty Generic Arrays & Dynamic Constructors" showLineNumbers />
            </div>
          </section>

          {/* 06 / JS/TS INTEROP */}
          <section id="js-ffi" className="scroll-mt-24">
            <SectionHeader
              num="06"
              eyebrow="JS/TS Interop"
              title="Auto-Generated Sound FFI Bindings (RUNTIME.md §5)"
              summary={
                <>
                  JS/TS dependencies declared in <code className="font-semibold text-neutral-950">spl.toml</code> are
                  auto-detected and bound from <code className="font-semibold text-neutral-950">.d.ts</code>,{" "}
                  <code className="font-semibold text-neutral-950">.ts</code>, or{" "}
                  <code className="font-semibold text-neutral-950">.js</code>/<code className="font-semibold text-neutral-950">.mjs</code>{" "}
                  exports. Every boundary call runs iterative, cycle-safe{" "}
                  <code className="font-semibold text-neutral-950">FromJs</code>/<code className="font-semibold text-neutral-950">ToJs</code>{" "}
                  validation and catches JS exceptions into <code className="font-semibold text-neutral-950">Result::Err</code>.
                </>
              }
            />
            <div className="overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">TS / JS Type</th>
                    <th className="px-4 py-3">Generated SPL Type</th>
                    <th className="px-4 py-3">Runtime FFI Behavior</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {JS_MAPPING_ROWS.map((r) => (
                    <tr key={r.ts} className="hover:bg-neutral-50">
                      <td className="px-4 py-2.5 font-mono text-xs font-semibold text-neutral-950">{r.ts}</td>
                      <td className="px-4 py-2.5 font-mono text-xs font-bold text-red-600">{r.spl}</td>
                      <td className="px-4 py-2.5 text-neutral-700">{r.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 07 / PACKAGES & LOCKFILE */}
          <section id="packages-security" className="scroll-mt-24">
            <SectionHeader
              num="07"
              eyebrow="Package Toolchain"
              title="spl.toml, spl.lock, Hardened Zips & Acyclic Linking"
              summary={
                <>
                  Dependencies point to local folders, GitHub repositories, or local/HTTPS{" "}
                  <code className="font-semibold text-neutral-950">.zip</code> archives cached in{" "}
                  <code className="font-semibold text-neutral-950">~/.spl/cache</code> (
                  <code className="font-semibold text-neutral-950">$SPL_CACHE_DIR</code>). Zip extraction blocks
                  zip-slip paths, symlinks, and zip-bombs; single-version resolution catches diamond conflicts (
                  <code className="font-semibold text-red-600">E_DEP_CONFLICT</code>), and the module linker enforces an
                  acyclic DAG (<code className="font-semibold text-red-600">E_IMPORT_CYCLE</code>) with strict{" "}
                  <code className="font-semibold text-neutral-950">pub</code> visibility.
                </>
              }
            />
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={PACKAGE_TOML_SAMPLE} language="toml" title="spl.toml — Manifest & Dependencies" showLineNumbers />
              <CodeBlock code={LOCKFILE_SAMPLE} language="toml" title="spl.lock — Provenance & Effect Digests" showLineNumbers />
            </div>
          </section>

          {/* 08 / CLI & LLM SKILL */}
          <section id="cli-skill" className="scroll-mt-24">
            <SectionHeader
              num="08"
              eyebrow="CLI & LLM Skill"
              title="Command Line Reference & skills/spl-lang/SKILL.md"
              summary={
                <>
                  The repository ships an Agent Skill at{" "}
                  <code className="font-semibold text-neutral-950">skills/spl-lang/SKILL.md</code> embedding the full
                  EBNF grammar, typing invariants, stdlib catalog, and a live workflow that runs{" "}
                  <code className="font-semibold text-neutral-950">spl context</code> to inspect SPL &amp; JS/TS
                  dependencies before editing, then verifies every change with{" "}
                  <code className="font-semibold text-neutral-950">spl check</code> and{" "}
                  <code className="font-semibold text-neutral-950">spl audit --diff</code>.
                </>
              }
            />
            <div className="overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Command</th>
                    <th className="px-4 py-3">Behavior</th>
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

          {/* 09 / FORMAL VERIFICATION */}
          <section id="formal-verification" className="scroll-mt-24">
            <SectionHeader
              num="09"
              eyebrow="Formal Verification"
              title="Contracts, Deep Value Immutability & Hybrid SMT Verification"
              summary={
                <>
                  Specified in <code className="font-semibold text-neutral-950">VERIFICATION_SPEC.md</code>, SPL v6 adds
                  zero-breaking contextual contracts (<code className="font-semibold text-neutral-950">requires</code>,{" "}
                  <code className="font-semibold text-neutral-950">ensures</code>,{" "}
                  <code className="font-semibold text-neutral-950">modifies</code>,{" "}
                  <code className="font-semibold text-neutral-950">invariant</code>,{" "}
                  <code className="font-semibold text-neutral-950">decreases</code>,{" "}
                  <code className="font-semibold text-neutral-950">forall</code>/
                  <code className="font-semibold text-neutral-950">exists</code>), deeply immutable{" "}
                  <code className="font-semibold text-neutral-950">readonly struct</code> + covariant{" "}
                  <code className="font-semibold text-neutral-950">ReadonlyArray[T]</code>, and{" "}
                  <code className="font-semibold text-neutral-950">spl verify</code> supporting both deductive proofs and
                  bounded symbolic counterexample search over SMT-LIB2 (
                  <code className="font-semibold text-neutral-950">z3</code> /{" "}
                  <code className="font-semibold text-neutral-950">cvc5</code> or built-in solver).
                </>
              }
            />
            <div className="mb-5 overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Capability</th>
                    <th className="px-4 py-3">Guarantees &amp; Semantics</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {VERIFICATION_ROWS.map((row) => (
                    <tr key={row.feature} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-bold text-red-600">{row.feature}</td>
                      <td className="px-4 py-3 text-neutral-700">{row.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <CodeBlock code={VERIFICATION_SAMPLE_SPL} language="spl" title="verified_ledger.spl — Contracts, readonly struct & Explicit Heap" showLineNumbers />
              <CodeBlock code={VERIFICATION_CLI_SAMPLE} language="bash" title="CLI: Deductive, Bounded & SMT-LIB2 Inspection" />
            </div>
          </section>

          {/* 10 / EXAMPLES & WASM GAME */}
          <section id="examples-wasm" className="scroll-mt-24">
            <SectionHeader
              num="10"
              eyebrow="Examples & WebAssembly"
              title="13 Core Examples (Including Verified & Buggy Ledgers) + WebAssembly"
              summary={
                <>
                  Every file in <code className="font-semibold text-neutral-950">examples/</code> is automatically
                  typechecked, compiled, and tested by <code className="font-semibold text-neutral-950">npm test</code>.
                  <code className="font-semibold text-neutral-950"> examples/wasm-game</code> demonstrates a
                  multi-module SPL arcade game whose pure numeric kernel compiles via JS into a validated 667-byte
                  WebAssembly 1.0 binary (<code className="font-semibold text-neutral-950">dist/game.wasm</code>) with
                  a browser HTML5 Canvas frontend that runs over both HTTP and{" "}
                  <code className="font-semibold text-neutral-950">file://</code>.
                </>
              }
            />
            <div className="mb-5 overflow-x-auto border border-neutral-950 bg-white">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-[11px] uppercase tracking-wider text-white">
                  <tr>
                    <th className="px-4 py-3">Example</th>
                    <th className="px-4 py-3">Features Demonstrated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {EXAMPLES_LIST.map((ex) => (
                    <tr key={ex.file} className="hover:bg-neutral-50">
                      <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs font-bold text-red-600">{ex.file}</td>
                      <td className="px-4 py-2.5 text-neutral-700">{ex.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <CodeBlock code={WASM_BUILD_CLI} language="bash" title="Verify & Compile examples/wasm-game (SPL -> JS -> WASM)" />

            <div className="mt-8 flex flex-wrap items-center justify-between gap-4 border border-neutral-950 bg-neutral-50 p-6">
              <div>
                <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">Try It Now</div>
                <div className="mt-1 text-lg font-black text-neutral-950">
                  Compile, Inspect Types &amp; Run SPL v6 Live in the Browser
                </div>
              </div>
              <Link
                href="/playground"
                className="inline-flex items-center gap-2 bg-red-600 px-5 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-neutral-950"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Open Playground
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
