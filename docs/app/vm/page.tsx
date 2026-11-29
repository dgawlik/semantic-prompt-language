import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Cpu, FileCode2, Play, ShieldCheck, Terminal } from "lucide-react";
import { CodeBlock } from "@/components/CodeBlock";
import { VmArchitectureDiagram } from "@/components/Diagrams";

export const metadata: Metadata = {
  title: "SPL Virtual Machine (spl-vm) — SPL v5",
  description:
    "A standalone, native Rust virtual machine with built-in model, web, filesystem, shell, MCP, and tool effect opcodes, capability sandboxing, and strict replay.",
};

const CATALOG_EXAMPLE = `{
  "models": { "default": "gpt-6-luna" },
  "decisions": { "classifier_default": "gpt-4.1-mini" },
  "fs": {
    "workspace": "read",
    "output": "readwrite"
  },
  "web": {
    "search": true,
    "fetch": ["docs.rs", "*.example.org"]
  },
  "shell": {
    "git_status": {
      "cmd": ["git", "status", "--porcelain", "--", "\${path}"],
      "cwd": "workspace",
      "args": { "path?": "string" }
    }
  }
}`;

const LIVE_STDERR_SAMPLE = `[log] Scanning src directory...
[effect #0] fs workspace:list {"op":"list","path":"src","root":"workspace"}
[effect #1] fs workspace:read {"op":"read","path":"src/vm.ts","root":"workspace"}
[effect #2] model.ask default {"input":{"path":"src/vm.ts","source":"import ... (+14210 chars)"},"prompt":"Perform a security review..."}`;

const BUILD_AND_RUN_CLI = `# Build the standalone native Rust binary
cargo build --release --manifest-path vm/Cargo.toml

# Stage 1: Compile prose + catalog -> canonical SPLB 6 bytecode
spl translate examples/security_review.txt \\
  -c examples/security_review.catalog.json \\
  --emit-source examples/tmp/security_review.spl \\
  -o examples/tmp/security_review.splb

# Inspect & statically verify before running (0 side effects)
spl-vm inspect examples/tmp/security_review.splb
spl-vm verify examples/tmp/security_review.splb \\
  -c examples/security_review.catalog.json \\
  --mount workspace=. --mount output=examples/tmp

# Stage 2: Execute on spl-vm with explicit capabilities
spl-vm run examples/tmp/security_review.splb \\
  -c examples/security_review.catalog.json \\
  --mount workspace=. \\
  --mount output=examples/tmp \\
  --trace-out examples/tmp/trace.json

# Verify deterministic replay offline (0 API calls)
spl-vm replay examples/tmp/security_review.splb \\
  --trace examples/tmp/trace.json \\
  --strict`;

const EFFECT_OPCODES = [
  {
    spl: "model.ask<T>(...)",
    opcode: "EFF_ASK",
    purpose: "Open-ended text or strict structured extraction into T",
    impl: "Built-in OpenAI Responses API client (reqwest + rustls), strict JSON Schema validation at the boundary",
  },
  {
    spl: "model.decide(...)",
    opcode: "EFF_DECIDE",
    purpose: "Closed-set classification with optional min_confidence",
    impl: "Logprobs softmax over candidate options with deterministic tie-breaking and full score vectors in trace",
  },
  {
    spl: "web.search(...)",
    opcode: "EFF_WEB_SEARCH",
    purpose: "Scoped web search returning typed { title, url, snippet } results",
    impl: "Built-in OpenAI web search integration with max_results_cap enforcement",
  },
  {
    spl: "web.fetch(...)",
    opcode: "EFF_WEB_FETCH",
    purpose: "HTTP/HTTPS requests returning status, headers, and bounded body",
    impl: "Hardened HTTP client with domain allow/deny rules, manual redirect checks, DNS pinning, and SSRF private-IP blocking",
  },
  {
    spl: "fs.<op>(...)",
    opcode: "EFF_FS",
    purpose: "read, write, append, exists, list, stat on virtual roots",
    impl: "Capability-based OS directory handles (cap-std) resistant to path traversal, symlinks, junctions, and TOCTOU escapes",
  },
  {
    spl: "shell.run(...)",
    opcode: "EFF_SHELL",
    purpose: "Execute named, preconfigured CLI commands",
    impl: "Direct argv-only process spawn (never sh -c or cmd /c), allowlisted env, bounded pipes, full process-tree kill on timeout",
  },
  {
    spl: "mcp.<srv>.<tool>(...)",
    opcode: "EFF_MCP_TOOL",
    purpose: "Call any tool exposed by an MCP server",
    impl: "Standards-compliant MCP client supporting both stdio and Streamable HTTP / SSE transports with lazy session lifecycle",
  },
  {
    spl: "tool.<name>(...)",
    opcode: "EFF_JS_TOOL",
    purpose: "Call custom local tool handlers (.mjs or any executable)",
    impl: "External newline-delimited JSON-RPC 2.0 stdio worker bridge with timeout isolation and output schema validation",
  },
];

const BUILTIN_GROUPS = [
  {
    title: "General & Logging",
    items: "len(x), log(val, ...)",
    note: "log(...) eagerly prints formatted progress/debug lines to stderr without affecting replay or trace effects.",
  },
  {
    title: "Strings (Unicode Code Points)",
    items: "str.slice, split, join, trim, lower, upper, contains, starts_with, ends_with, replace",
    note: "Indexed and compared strictly by Unicode scalar value across platforms.",
  },
  {
    title: "Lists (CoW Value Semantics)",
    items: "list.push, list.slice, list.concat, list.contains",
    note: "Pure value semantics backed by Copy-on-Write Arc storage—zero aliasing across bindings.",
  },
  {
    title: "Maps (Canonical Order)",
    items: "map.has, map.get, map.set, map.delete, map.keys, map.values",
    note: "Keys are always maintained and enumerated in canonical UTF-8 / code-point order.",
  },
  {
    title: "Math (Checked i64 & Finite f64)",
    items: "math.abs_i/f, min_i/f, max_i/f, floor, ceil, round",
    note: "Traps on i64 overflow or non-finite floats; normalizes -0.0 to +0.0.",
  },
  {
    title: "JSON",
    items: "json.stringify, json.parse",
    note: "Canonical sorted-key JSON serialization; invalid syntax raises catchable JSON_PARSE_ERROR.",
  },
];

const CAPABILITY_RULES = [
  {
    num: "01",
    title: "Static CATALOG & CAPS Gate Before PC 0000",
    body: "Every .splb file embeds CATALOG <sha256> and a bijective CAPS [...] manifest. If the catalog hash mismatches, a capability is unauthorized, or a required FS root isn't mounted via --mount, spl-vm refuses to start.",
  },
  {
    num: "02",
    title: "Filesystem Isolation via cap-std",
    body: "Each --mount <root>=<dir> opens a single OS directory handle at startup. Virtual paths reject .., backslashes, drive prefixes, NTFS alternate data streams (:), reserved Windows names, and any symlink or junction escaping the root.",
  },
  {
    num: "03",
    title: "Zero Shell Interpolation",
    body: "shell.run only invokes predeclared profiles with explicit argv templates and an explicit env_allowlist. Timeouts terminate the entire child process tree via Unix process groups or Windows Job Objects.",
  },
  {
    num: "04",
    title: "DNS-Pinned SSRF Network Guard",
    body: "web.fetch enforces method and domain allow/deny rules, resolves DNS up front, pins the validated socket IP against DNS rebinding, blocks private/loopback/link-local IPs on every redirect hop, and caps response bytes.",
  },
  {
    num: "05",
    title: "Strict Boundary Schema Validation",
    body: "Outputs from model.ask, mcp.*, and tool.* are treated as untrusted data and validated against compiled JSON Schemas and static SPL types before entering the VM operand stack.",
  },
  {
    num: "06",
    title: "Deterministic Resource Budgets",
    body: "Every run enforces explicit integer limits on max_steps, max_call_depth, max_operand_stack, max_memory_bytes, max_state_bytes, max_effects_total, and per-kind max_effects_by_kind.",
  },
];

const RUST_ARCHITECTURE_POINTS = [
  {
    num: "01",
    title: "Single Native Binary, Zero Runtime Dependencies",
    body: "Lives in ./vm as both a reusable Rust library crate (spl_vm) and a standalone native binary (spl-vm). Executes .splb bytecode directly without Node.js or Python unless you opt into --js-tools.",
  },
  {
    num: "02",
    title: "Mandatory 4-Phase Static Bytecode Verifier",
    body: "SPLB 6 carries a deduplicated TYPES pool and typed function/local signatures so spl-vm abstract-interprets the full CFG before PC 0000—verifying stack heights, types, local init, null narrowing, TRY handlers, and pure STATE initializers with no source required.",
  },
  {
    num: "03",
    title: "Copy-on-Write Value Isolation",
    body: "Lists, maps, and records are backed by Arc with Arc::make_mut, enforcing pure no-aliasing value semantics while avoiding unnecessary deep copies.",
  },
  {
    num: "04",
    title: "Cross-Platform Determinism",
    body: "Checked 64-bit signed integer arithmetic, finite IEEE-754 f64 with ryu-js shortest round-trip formatting and -0.0 normalization, Unicode scalar string indexing, and deterministic step/memory accounting.",
  },
];

const CLI_COMMANDS = [
  {
    cmd: "spl-vm run <file.splb>",
    desc: "Verify and execute bytecode with -c, --mount, --mcp-config, --js-tools, --tools-worker, -i/--arg, -s/--commit-state, --wal, --limits, --trace-out, --result-only, and -q.",
  },
  {
    cmd: "spl-vm run --envelope <file|->",
    desc: "Machine-to-machine JSON Run Envelope mode (also used automatically by spl run --vm rust).",
  },
  {
    cmd: "spl-vm verify <file.splb>",
    desc: "Run the full 4-phase static bytecode verifier and capability authorization check without executing.",
  },
  {
    cmd: "spl-vm inspect <file.splb>",
    desc: "Audit bytecode SHA-256, catalog digest, CAPS manifest, inputs, durable state, function signatures, and optional --disasm.",
  },
  {
    cmd: "spl-vm replay <file.splb>",
    desc: "Offline --strict trace verification (0 API calls) or live --wal crash recovery.",
  },
];

export default function VmPage() {
  return (
    <div>
      {/* Hero */}
      <section className="bg-swiss-grid border-b border-neutral-950">
        <div className="mx-auto max-w-6xl px-6 pb-16 pt-16 sm:pb-24 sm:pt-24">
          <div className="mb-6 flex flex-wrap items-center gap-3 font-mono text-xs font-semibold uppercase tracking-widest">
            <span className="bg-red-600 px-2.5 py-1 text-white">spl-vm</span>
            <span className="text-neutral-950">Native Rust Binary</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">SPLB 6</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Built-In Agent Runtime</span>
          </div>

          <h1 className="max-w-4xl text-4xl font-black tracking-tight text-neutral-950 sm:text-6xl sm:leading-[1.03]">
            SPL Virtual Machine.
            <br />
            <span className="text-red-600">Everything an agent needs, built in.</span>
          </h1>

          <p className="mt-6 max-w-2xl text-base leading-relaxed text-neutral-700 sm:text-lg">
            A standalone native Rust virtual machine that executes compiled{" "}
            <code className="font-mono font-semibold text-neutral-950">SPLB 6</code> bytecode directly. Models, MCP
            servers, virtual filesystem I/O, hardened web access, shell profiles, and deterministic built-ins map
            straight to typed opcodes—with{" "}
            <strong className="font-semibold text-neutral-950">
              every capability configurable, restricted, and strictly replayable.
            </strong>
          </p>

          <div className="mt-9 flex flex-wrap items-center gap-3">
            <Link
              href="/playground"
              className="inline-flex items-center gap-2 bg-red-600 px-6 py-3.5 font-mono text-xs font-bold uppercase tracking-wider text-white shadow-[4px_4px_0px_0px_#0a0a0a] transition hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Try Live Playground
              <ArrowRight className="h-4 w-4" />
            </Link>
            <a
              href="https://github.com/dgawlik/semantic-prompt-language/blob/main/VM-SPEC.md"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 border border-neutral-950 bg-white px-6 py-3.5 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
            >
              <FileCode2 className="h-4 w-4" />
              Read VM-SPEC.md
            </a>
            <a
              href="https://github.com/dgawlik/semantic-prompt-language/tree/main/vm"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-3 font-mono text-xs font-semibold uppercase tracking-wider text-neutral-600 underline decoration-neutral-300 underline-offset-4 transition hover:text-red-600"
            >
              Browse ./vm Rust Crate
            </a>
          </div>
        </div>
      </section>

      {/* 01 / Two-Stage Execution Model */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8 flex flex-col justify-between gap-2 border-b border-neutral-200 pb-4 sm:flex-row sm:items-end">
          <div>
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              01 / Execution Model
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              Two-Stage Compile &amp; Run Pipeline
            </h2>
          </div>
          <p className="font-mono text-xs text-neutral-500">
            1. Compile input text to bytecode → 2. Run bytecode on spl-vm with capabilities
          </p>
        </div>

        <VmArchitectureDiagram />

        <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2">
          <div className="border border-neutral-950 bg-white p-6">
            <div className="mb-3 inline-flex items-center gap-2 bg-neutral-950 px-2.5 py-1 font-mono text-[11px] font-bold uppercase tracking-wider text-white">
              Stage 1 / Compile
            </div>
            <h3 className="text-lg font-bold text-neutral-950">Compile Input Text to Canonical Bytecode</h3>
            <p className="mt-2 text-sm leading-relaxed text-neutral-600">
              Translate plain-English instructions (or compile <code className="font-mono text-neutral-950">.spl</code>{" "}
              source) against <code className="font-mono text-neutral-950">catalog.json</code> into canonical UTF-8{" "}
              <code className="font-mono text-neutral-950">SPLB 6</code> bytecode. The compiled artifact is
              human-readable, git-diffable, content-addressed by SHA-256, and embeds the exact{" "}
              <code className="font-mono text-neutral-950">CATALOG</code> hash and{" "}
              <code className="font-mono text-neutral-950">CAPS</code> manifest.
            </p>
          </div>

          <div className="border border-neutral-950 bg-white p-6">
            <div className="mb-3 inline-flex items-center gap-2 bg-red-600 px-2.5 py-1 font-mono text-[11px] font-bold uppercase tracking-wider text-white">
              Stage 2 / Execute
            </div>
            <h3 className="text-lg font-bold text-neutral-950">Run Bytecode on spl-vm with Capabilities</h3>
            <p className="mt-2 text-sm leading-relaxed text-neutral-600">
              Pass the <code className="font-mono text-neutral-950">.splb</code> file to the native{" "}
              <code className="font-mono text-neutral-950">spl-vm</code> binary with authorized catalog, mounted
              virtual roots (<code className="font-mono text-neutral-950">--mount</code>), and MCP configs. Compile
              once, audit with <code className="font-mono text-neutral-950">spl-vm inspect</code> /{" "}
              <code className="font-mono text-neutral-950">verify</code>, and execute repeatedly with zero Node.js
              dependency.
            </p>
          </div>
        </div>
      </section>

      {/* 02 / Built-in Agent Runtime (Effect & Built-in Opcodes) */}
      <section className="border-y border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              02 / Built-In Agent Runtime
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              Effect &amp; Built-In Opcodes
            </h2>
            <p className="mt-2 max-w-2xl text-sm text-neutral-600">
              Everything an agent needs—including standard MCP servers—is wired directly into first-class VM effect
              opcodes (<code className="font-mono font-semibold text-neutral-950">EFF_*</code>) and deterministic
              built-in opcodes (<code className="font-mono font-semibold text-neutral-950">CALL_BUILTIN</code>).
            </p>
          </div>

          <div className="overflow-x-auto border border-neutral-950 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-neutral-950 bg-neutral-950 font-mono text-xs uppercase tracking-wider text-white">
                <tr>
                  <th className="px-4 py-3.5">SPL Namespace</th>
                  <th className="px-4 py-3.5 text-red-400">Opcode</th>
                  <th className="px-4 py-3.5">Capability</th>
                  <th className="px-4 py-3.5">Native Rust Implementation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200 text-xs sm:text-sm">
                {EFFECT_OPCODES.map((row) => (
                  <tr key={row.opcode} className="hover:bg-neutral-50">
                    <td className="whitespace-nowrap px-4 py-3.5 font-mono text-xs font-semibold text-neutral-950">
                      {row.spl}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 font-mono text-xs font-bold text-red-700">
                      <span className="bg-red-50 px-1.5 py-0.5">{row.opcode}</span>
                    </td>
                    <td className="px-4 py-3.5 text-neutral-800">{row.purpose}</td>
                    <td className="px-4 py-3.5 text-neutral-600">{row.impl}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-10">
            <div className="mb-4 flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
              <Cpu className="h-4 w-4 text-red-600" />
              Deterministic Built-In Opcodes (CALL_BUILTIN)
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
              {BUILTIN_GROUPS.map((g) => (
                <div key={g.title} className="border border-neutral-950 bg-white p-5">
                  <h3 className="text-sm font-bold text-neutral-950">{g.title}</h3>
                  <div className="mt-2 bg-neutral-100 px-2.5 py-1.5 font-mono text-[11px] font-medium text-neutral-900">
                    {g.items}
                  </div>
                  <p className="mt-2.5 text-xs leading-relaxed text-neutral-600">{g.note}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 03 / Configurable & Restricted Capabilities */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
            03 / Capability Security
          </div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
            Every Capability Is Configurable &amp; Restricted
          </h2>
          <p className="mt-2 max-w-2xl text-sm text-neutral-600">
            Default-deny by construction. Anything omitted from{" "}
            <code className="font-mono font-semibold text-neutral-950">catalog.json</code>—or unmounted at runtime—is
            unconditionally blocked.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <CodeBlock
              code={CATALOG_EXAMPLE}
              language="json"
              title="catalog.json (Explicit Capability Policy)"
            />
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:col-span-7">
            {CAPABILITY_RULES.map((rule) => (
              <div key={rule.num} className="border border-neutral-950 bg-white p-5">
                <div className="font-mono text-xs font-bold text-red-600">{rule.num}</div>
                <h3 className="mt-1.5 text-sm font-bold text-neutral-950">{rule.title}</h3>
                <p className="mt-2 text-xs leading-relaxed text-neutral-600">{rule.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 04 / Native Rust Architecture & Safety Model */}
      <section className="border-y border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              04 / Rust Native Binary
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
              Built in Rust for Static Soundness &amp; Determinism
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {RUST_ARCHITECTURE_POINTS.map((pt) => (
              <div key={pt.num} className="border border-neutral-950 bg-white p-6">
                <div className="font-mono text-xs font-bold text-red-600">{pt.num}</div>
                <h3 className="mt-2 text-base font-bold text-neutral-950">{pt.title}</h3>
                <p className="mt-2 text-xs leading-relaxed text-neutral-600">{pt.body}</p>
              </div>
            ))}
          </div>

          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="border border-neutral-950 bg-white p-5">
              <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950">
                <ShieldCheck className="h-4 w-4 text-neutral-950" />
                Catchable External Errors (try / catch)
              </div>
              <p className="mt-2 text-xs leading-relaxed text-neutral-600">
                <code className="font-semibold text-neutral-950">FS_NOT_FOUND</code>,{" "}
                <code className="font-semibold text-neutral-950">POLICY_DENIED</code>,{" "}
                <code className="font-semibold text-neutral-950">MODEL_SCHEMA_ERROR</code>,{" "}
                <code className="font-semibold text-neutral-950">TOOL_ERROR</code>,{" "}
                <code className="font-semibold text-neutral-950">SHELL_ERROR</code>, and{" "}
                <code className="font-semibold text-neutral-950">JSON_PARSE_ERROR</code> can be handled cleanly inside
                SPL for retries or graceful fallbacks.
              </p>
            </div>
            <div className="border border-red-600 bg-red-50 p-5">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-red-700">
                Uncatchable VM Traps (Immediate Halt + State Rollback)
              </div>
              <p className="mt-2 text-xs leading-relaxed text-red-950">
                <code className="font-semibold">LIMIT_EXCEEDED</code>,{" "}
                <code className="font-semibold">NUM_OVERFLOW</code>,{" "}
                <code className="font-semibold">DIV_BY_ZERO</code>,{" "}
                <code className="font-semibold">FLOAT_NON_FINITE</code>,{" "}
                <code className="font-semibold">INDEX_OUT_OF_BOUNDS</code>, and{" "}
                <code className="font-semibold">REPLAY_DIVERGENCE</code> bypass{" "}
                <code className="font-semibold">try / catch</code> unconditionally.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* 05 / Live Observability, Durable State & Strict Replay */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
            05 / Observability, State &amp; Replay
          </div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
            Eager Execution Tracing, Atomic State &amp; Offline Replay
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-6">
            <CodeBlock
              code={LIVE_STDERR_SAMPLE}
              language="text"
              title="Live stderr Stream (stdout stays pure canonical JSON)"
            />
          </div>
          <div className="space-y-4 lg:col-span-6">
            <div className="border-l-2 border-red-600 bg-neutral-50 py-3.5 pl-4 pr-4">
              <h3 className="text-sm font-bold text-neutral-950">Eager Effect &amp; Log Streaming</h3>
              <p className="mt-1 text-xs leading-relaxed text-neutral-600">
                Every effect is printed to <code className="font-mono text-neutral-950">stderr</code> with its
                arguments right before dispatch alongside immediate{" "}
                <code className="font-mono text-neutral-950">log(...)</code> output (suppressible with{" "}
                <code className="font-mono text-neutral-950">-q</code>), while{" "}
                <code className="font-mono text-neutral-950">stdout</code> emits clean canonical trace JSON.
              </p>
            </div>
            <div className="border-l-2 border-neutral-950 bg-neutral-50 py-3.5 pl-4 pr-4">
              <h3 className="text-sm font-bold text-neutral-950">Atomic Durable State</h3>
              <p className="mt-1 text-xs leading-relaxed text-neutral-600">
                Persistent <code className="font-mono text-neutral-950">state</code> variables commit atomically via
                temp-file + <code className="font-mono text-neutral-950">fsync</code> + rename (
                <code className="font-mono text-neutral-950">--commit-state</code> /{" "}
                <code className="font-mono text-neutral-950">--save-state</code>) only on clean exit from{" "}
                <code className="font-mono text-neutral-950">main()</code>, and roll back on any trap.
              </p>
            </div>
            <div className="border-l-2 border-neutral-950 bg-neutral-50 py-3.5 pl-4 pr-4">
              <h3 className="text-sm font-bold text-neutral-950">WAL Recovery &amp; Strict Offline Replay</h3>
              <p className="mt-1 text-xs leading-relaxed text-neutral-600">
                <code className="font-mono text-neutral-950">--wal run.wal.jsonl</code> durably syncs each completed
                effect so crashed runs resume mid-flight.{" "}
                <code className="font-mono text-neutral-950">--trace trace.json --strict</code> replays a recorded run
                with zero live calls and traps with{" "}
                <code className="font-mono text-neutral-950">REPLAY_DIVERGENCE</code> on any mismatch.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* 06 / Build & CLI Quick Reference */}
      <section className="border-t border-neutral-950 bg-neutral-50 py-16">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-8 flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
                06 / Build &amp; CLI Reference
              </div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950 sm:text-3xl">
                Build Once, Audit, Run &amp; Replay
              </h2>
            </div>
            <div className="inline-flex items-center gap-1.5 font-mono text-xs text-neutral-500">
              <Terminal className="h-3.5 w-3.5 text-red-600" />
              ./vm/target/release/spl-vm
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="lg:col-span-7">
              <CodeBlock
                code={BUILD_AND_RUN_CLI}
                language="bash"
                title="Build spl-vm & Execute a Two-Stage Security Review Workflow"
              />
            </div>

            <div className="flex flex-col justify-between gap-5 lg:col-span-5">
              <div className="overflow-hidden border border-neutral-950 bg-white">
                <div className="border-b border-neutral-950 bg-neutral-950 px-4 py-2.5 font-mono text-xs font-bold uppercase tracking-wider text-white">
                  spl-vm Subcommands
                </div>
                <div className="divide-y divide-neutral-200">
                  {CLI_COMMANDS.map((item) => (
                    <div key={item.cmd} className="p-4">
                      <div className="font-mono text-xs font-bold text-red-600">{item.cmd}</div>
                      <p className="mt-1 text-xs leading-relaxed text-neutral-600">{item.desc}</p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-3">
                <Link
                  href="/playground"
                  className="inline-flex items-center gap-2 bg-neutral-950 px-5 py-3 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-red-600"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Launch Playground
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
                <a
                  href="https://github.com/dgawlik/semantic-prompt-language/blob/main/VM-SPEC.md"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 border border-neutral-950 bg-white px-5 py-3 font-mono text-xs font-bold uppercase tracking-wider text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
                >
                  Full VM-SPEC.md
                </a>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
