import Link from "next/link";
import { ArrowRight, Play } from "lucide-react";
import { CodeBlock } from "@/components/CodeBlock";

export const metadata = {
  title: "SPL v5 Documentation — Language, Packaging & Transpilation",
  description:
    "Complete guide to SPL v5 NEW-LARK-SPEC syntax, named modules, capability-audited spl.toml packaging, sparse registry commands, and dual-target TypeScript & Python transpilation.",
};

const MODULE_SYNTAX_EXAMPLE = `module analytics;

pub type Order = { id: Str, total: Int };

pub fn top_order_ids(orders: List[Order], min_total: Int) -> List[Str] {
  return orders
    |> seq.filter((o) => o.total >= min_total)
    |> seq.sort_by((o) => -o.total)
    |> seq.map((o) => o.id);
}

pub fn sum_inclusive(n: Int) -> Int {
  let mut acc = 0;
  for i in 1..=n {
    acc = acc + i;
  }
  return acc;
}

pub async fn fetch_summary(url: Str) -> Str? {
  let page = try? await web.fetch(url, #{ method: "GET" });
  if page == null { return null; }
  return await model.ask[Str]("default", "Summarize in 2 sentences", #{ input: page.body });
}`;

const EMBEDDED_WORKFLOW_TOML = `[workflow]
output = "workflow.spl"
prompt = """
Given a list of orders ({ id: Str, total: Int }) and a minimum threshold,
return the IDs of qualifying orders sorted descending by total.
"""

[workflow.inputs]
min_total = 20

[models]
default = "gpt-5"`;

const INTERACTIVE_RUN_CLI = `# Translate directly from a single TOML file (prompt, inputs & output embedded)
spl translate spl.toml

# Open the interactive function picker for a named module (accepts JSON, plain text, or @file)
spl run workflow.spl spl.toml

# Call a specific function directly with typed args and @file payloads
spl run workflow.spl spl.toml --fn summarize --arg document=@./notes.txt --arg top_n=5`;

const LIBRARY_MODULE_SPL = `// packages/math_utils/src/stats.spl
module stats;

pub type ScoreBox = { raw: Int, clamped: Int };

fn secret_offset() -> Int {
  return 10;          // private: importing raises E_PRIVATE_SYMBOL
}

pub fn clamp_score(x: Int) -> ScoreBox {
  let c = math.clamp(x + secret_offset(), 0, 100);
  return #{ raw: x, clamped: c };
}`;

const CONSUMER_SPL = `// app.spl
module app;
use math_utils::{ clamp_score, ScoreBox };
use summarizer::summarize;

pub async fn process(scores: List[Int], note: Str) -> { boxes: List[ScoreBox], summary: Str } {
  let boxes = scores |> seq.map((x) => clamp_score(x));
  let summary = await summarize(note);
  return #{ boxes, summary };
}`;

const PACKAGE_MANIFEST_TOML = `[package]
name = "invoice_pipeline"
version = "0.1.0"
spl_version = "5"

[models]
fast = "gpt-4.1-mini"

[fs]
workspace = "read"

[dependencies]
# Pure by default — 0 capabilities granted (cannot touch fs, web, shell, or models)
math_utils = { path = "../math_utils" }
text_clean = { version = "1.2.3", registry = "./registry" }
git_helper = { git = "https://github.com/org/spl-helper.git", tag = "v1.0.0" }

# Effectful dependency — explicitly granted & remapped to host profiles
[dependencies.summarizer]
path = "../summarizer"

[dependencies.summarizer.grant.models]
extractor = "fast"        # dependency's "extractor" executes on host's "fast" profile

[dependencies.summarizer.grant.fs]
workspace = "read"        # strict subset of host's [fs].workspace permissions`;

const AUDIT_OUTPUT = `invoice_pipeline v0.1.0
├── math_utils v1.0.0  [pure — 0 capabilities]
└── summarizer v0.2.0  [model:extractor] (remapped: model:extractor->fast)
lock_sha256: 9f4c81e2...`;

const PKG_MANAGER_CLI = `# Add local path, git, or sparse-registry dependencies (auto-audits & updates spl.lock)
spl add math_utils --path ../math_utils
spl add helper --git https://github.com/org/spl-helper.git --tag v1.0.0
spl add text_clean@1.2.3 --registry ./my-registry

# Install into ~/.spl/cache and verify spl.lock (use --frozen in CI)
spl install
spl install --frozen

# Audit statically verified capabilities across the entire dependency graph
spl audit
spl audit --json

# Refresh lockfile or remove a dependency (including its .grant tables)
spl update
spl remove text_clean

# Pack a deterministic .splpkg archive and publish to a local or HTTP sparse registry
spl pack ./packages/text_clean -o dist/text_clean-1.2.3.splpkg
spl publish ./packages/text_clean --registry ./my-registry
spl publish ./packages/text_clean --registry https://registry.example.com`;

const OPENAPI_IMPORT_CLI = `# Generate a typed SPL package from an OpenAPI 3.x YAML or JSON spec (local file or URL)
# and wire [web.fetch] + [dependencies.<pkg>.grant.web.fetch] into ./spl.toml or ./catalog.toml & spl.lock
spl import ./sabre-flightsearch-v1.yml --name sabre_flight_search
spl import https://fakestoreapi.com/docs-data --name fakestore --base-url https://fakestoreapi.com
spl import https://api.frankfurter.dev/v1/openapi.json --name frankfurter

# Optional overrides
spl import ./api.json --name payments --out ./packages/payments --base-url https://api.sandbox.example.com`;

const WEB_FETCH_GRANT_TOML = `# Host allowlist (must be a superset of all dependency grants)
# Valid methods: "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE" (default: ["GET", "HEAD"])
[web.fetch]
domains = ["fakestoreapi.com", "api.frankfurter.dev"]    # alias: allowed_domains
methods = ["GET", "POST", "PUT", "DELETE"]               # alias: allowed_methods

[dependencies.fakestore]
path = "packages/fakestore"

[dependencies.fakestore.grant.web.fetch]
domains = ["fakestoreapi.com"]
methods = ["GET", "POST", "PUT", "DELETE"]

[dependencies.frankfurter]
path = "packages/frankfurter"

[dependencies.frankfurter.grant.web.fetch]
domains = ["api.frankfurter.dev"]
methods = ["GET"]`;

const OPENAPI_USAGE_SPL = `module flight_deals;

use sabre_flight_search::{ flight_search_post, FlightSearchRequest };

// Optional record fields (field?: T) & tagged unions with switch narrowing
pub type SingleLoc = { locationType: "Airport" | "City", locationCode: Str };
pub type ListLoc = { locationType: "AirportList" | "CityList", locationCodes: List[Str] };
pub type Loc = SingleLoc | ListLoc;

pub async fn find_beach_deals(origin: Str, token: Str) -> List[Str] {
  let today = str.slice(sys.iso_date(), 0, 10);
  let req: FlightSearchRequest = #{
    departureLocation: #{ locationType: "Airport", locationCode: origin },
    departureDateRange: #{ fromDate: today, toDate: sys.date_add_days(today, 60) },
    lengthsOfStay: [3, 5]
  };

  // Generated client merges Content-Type/Accept + custom Authorization headers in web.fetch
  // Sensitive headers are redacted to "[REDACTED]" in traces while keeping strict replay deterministic
  let res = await flight_search_post(req, #{
    headers: #{ "Authorization": \`Bearer \${token}\` }
  });
  let data = res.data;
  if !res.ok or data == null { return List[Str](); }
  return data.offers
    |> seq.filter((o) => (str.parse_float(o.totalPrice.amount) ?? 999999.0) <= 500.0)
    |> seq.map((o) => o.id);
}`;

const BUILD_CLI = `# Transpile a package (with linked dependencies) into a standalone TypeScript npm package
spl build . --target ts -o dist/ts
# Emits: dist/ts/package.json, dist/ts/tsconfig.json, dist/ts/src/_spl_runtime.ts, dist/ts/src/index.ts, dist/ts/src/<mod>.ts

# Transpile into a standalone Python 3.10+ package (TypedDict + asyncio)
spl build . --target py -o dist/py
# Emits: dist/py/pyproject.toml, dist/py/<pkg>/_spl_runtime.py, dist/py/<pkg>/__init__.py, dist/py/<pkg>/<mod>.py

# Or transpile a single .spl file directly (emits _spl_runtime sidecar alongside)
spl build src/analytics.spl --target ts -o out_ts
spl build src/analytics.spl --target py -o out_py`;

const GENERATED_TS = `// dist/ts/src/analytics.ts
import { _splRange, seq, list, rec, map, str, json, math, sys, len, log } from "./_spl_runtime.js";

export interface Order {
  id: string;
  total: number;
}

export function top_order_ids(orders: Order[], min_total: number): string[] {
  return seq.map(
    seq.sort_by(
      seq.filter(orders, ((o) => (o.total >= min_total))),
      ((o) => (-o.total))
    ),
    ((o) => o.id)
  );
}`;

const GENERATED_PY = `# dist/py/analytics/analytics.py
from __future__ import annotations
from typing import Any, Literal, TypedDict
from ._spl_runtime import _spl_get, _spl_seq

class Order(TypedDict):
    id: str
    total: int


def top_order_ids(orders: list[Order], min_total: int) -> list[str]:
    return _spl_seq.map(
        _spl_seq.sort_by(
            _spl_seq.filter(orders, (lambda o: (_spl_get(o, "total") >= min_total))),
            (lambda o: (-_spl_get(o, "total"))),
        ),
        (lambda o: _spl_get(o, "id")),
    )`;

const TRANSPILE_MAPPING_ROWS = [
  {
    spl: "pub type Order = { id: Str, note?: Str };",
    ts: "export interface Order { id: string; note?: string | null; }",
    py: "class Order(TypedDict, total=False): id: str; note: str | None",
  },
  {
    spl: "type Loc = SingleLoc | ListLoc;",
    ts: "export type Loc = SingleLoc | ListLoc;",
    py: "Loc = SingleLoc | ListLoc",
  },
  {
    spl: "json.parse(body) as Resp",
    ts: "_splDecodeJson<Resp>(json.parse(body), schema)",
    py: "_spl_decode_json(_spl_json.parse(body), schema)",
  },
  {
    spl: "List[T], Map[Str, T], T?",
    ts: "T[], Record<string, T>, T | null",
    py: "list[T], dict[str, T], T | None",
  },
  {
    spl: "pub fn / pub async fn",
    ts: "export function / export async function",
    py: "def / async def",
  },
  {
    spl: "xs |> seq.filter((o) => o.total >= 20)",
    ts: "seq.filter(xs, ((o) => (o.total >= 20)))",
    py: '_spl_seq.filter(xs, (lambda o: (_spl_get(o, "total") >= 20)))',
  },
  {
    spl: "for i in 1..=n { ... } / loop { ... }",
    ts: "for (const i of _splRange(1, n, true)) / while (true)",
    py: "for i in range(1, (n) + 1): / while True:",
  },
  {
    spl: "try? await web.fetch(url)",
    ts: "(await (async () => { try { return ... } catch { return null } })())",
    py: "(await _spl_try_opt_async(__spl_host.web.fetch(url)))",
  },
];

const CLI_REFERENCE_ROWS = [
  { cmd: "spl init [dir] [--force]", desc: "Scaffold starter catalog.toml with embedded [workflow]." },
  {
    cmd: "spl translate [spl.toml|prose.txt|-] [-o out.spl]",
    desc: "Translate prose or [workflow].prompt via catalog- & dependency-locked Lark CFG.",
  },
  {
    cmd: "spl run <file.spl|spl.toml|.txt> [--fn name] [--arg k=v|@file]",
    desc: "Interpret .spl in Node.js (interactive function menu for named modules when --fn is omitted).",
  },
  {
    cmd: "spl inspect <file.spl> [-c spl.toml] [--json]",
    desc: "Audit source_sha256, catalog_sha256, lock_sha256, capabilities, inputs, state, and functions.",
  },
  {
    cmd: "spl check <file.spl|-> [-c spl.toml]",
    desc: "Parse, link dependencies, and statically type/capability-check without executing.",
  },
  {
    cmd: "spl replay <file.spl> --trace trace.json --strict",
    desc: "Verify byte-identical normative trace offline (0 API calls) or recover from a WAL.",
  },
  {
    cmd: "spl import <openapi.yml|json|url> [-n pkg] [-o dir]",
    desc: "Generate a typed SPL package (models + web.fetch functions) from OpenAPI 3.0 and wire it into spl.toml.",
  },
  {
    cmd: "spl add <name[@ver]> [--path|--git|--registry]",
    desc: "Add dependency to spl.toml (pure by default), audit capabilities, and write spl.lock.",
  },
  {
    cmd: "spl remove <name>",
    desc: "Remove a dependency (and any [dependencies.<name>.grant] tables) and update spl.lock.",
  },
  {
    cmd: "spl install [--frozen] [--registry dir|url]",
    desc: "Fetch into ~/.spl/cache, audit capabilities, and verify/write spl.lock.",
  },
  {
    cmd: "spl update [name] [--registry dir|url]",
    desc: "Re-resolve dependencies, re-audit capabilities, and refresh spl.lock.",
  },
  {
    cmd: "spl audit [dir|spl.toml] [--json]",
    desc: "Statically verify capability attenuation and print the full dependency capability tree.",
  },
  {
    cmd: "spl pack [dir] [-o out.splpkg]",
    desc: "Create a deterministic, SHA-256-verified gzipped .splpkg archive.",
  },
  {
    cmd: "spl publish [dir] --registry <dir|url>",
    desc: "Pack and publish a .splpkg bundle to a local directory or HTTP sparse registry.",
  },
  {
    cmd: "spl build <file.spl|dir|spl.toml> --target <ts|py> [-o dir]",
    desc: "Transpile an SPL module or package (with linked dependencies) to standalone TypeScript or Python.",
  },
];

export default function DocsPage() {
  return (
    <div>
      {/* Header */}
      <section className="bg-swiss-grid border-b border-neutral-950">
        <div className="mx-auto max-w-6xl px-6 py-14 sm:py-16">
          <div className="mb-4 flex flex-wrap items-center gap-3 font-mono text-xs font-semibold uppercase tracking-widest">
            <span className="bg-red-600 px-2.5 py-1 text-white">SPL v5 Docs</span>
            <span className="text-neutral-950">NEW-LARK-SPEC</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">Packaging</span>
            <span className="text-red-600">/</span>
            <span className="text-neutral-950">TS &amp; Python Transpilation</span>
          </div>

          <h1 className="max-w-4xl text-3xl font-black tracking-tight text-neutral-950 sm:text-5xl">
            Language, Packaging &amp; <span className="text-red-600">Transpilation Guide</span>
          </h1>
          <p className="mt-4 max-w-2xl text-sm leading-relaxed text-neutral-700 sm:text-base">
            Everything you need to author named SPL modules, audit &amp; publish capability-restricted packages with{" "}
            <code className="font-semibold text-neutral-950">spl.toml</code>, and compile verified workflows to
            standalone TypeScript or Python.
          </p>

          <div className="mt-7 flex flex-wrap gap-2 font-mono text-[11px] font-semibold uppercase tracking-wider">
            {[
              { href: "#language", label: "01 Language" },
              { href: "#workflows", label: "02 Runner & TOML" },
              { href: "#packaging", label: "03 Packaging & Audit" },
              { href: "#registry", label: "04 Package Manager" },
              { href: "#openapi", label: "05 OpenAPI & HTTP" },
              { href: "#transpilation", label: "06 TS & Python Build" },
              { href: "#cli", label: "07 CLI Reference" },
            ].map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="border border-neutral-950 bg-white px-3 py-1.5 text-neutral-950 transition hover:bg-neutral-950 hover:text-white"
              >
                {item.label}
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* 01 Language & Modules */}
      <section id="language" className="mx-auto max-w-6xl px-6 py-14">
        <div className="mb-6 border-b border-neutral-200 pb-4">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
            01 / NEW-LARK-SPEC Syntax
          </div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">
            Named Modules, Pipes, Ranges &amp; Explicit Async
          </h2>
          <p className="mt-2 max-w-3xl text-sm text-neutral-600">
            Modern SPL translates natural language into named modules (<code className="font-semibold text-neutral-950">module name;</code>)
            with inferred function signatures, bracket generics (<code className="font-semibold text-neutral-950">List[T]</code>,{" "}
            <code className="font-semibold text-neutral-950">Map[Str, T]</code>), record literals (<code className="font-semibold text-neutral-950">{"#{ ... }"}</code>),
            left-to-right data pipes (<code className="font-semibold text-neutral-950">|&gt;</code>), expression lambdas,
            ranges (<code className="font-semibold text-neutral-950">0..n</code> / <code className="font-semibold text-neutral-950">1..=n</code>),
            infinite <code className="font-semibold text-neutral-950">loop {"{}"}</code>, and strict{" "}
            <code className="font-semibold text-neutral-950">async fn</code> / <code className="font-semibold text-neutral-950">await</code> coloring.
          </p>
        </div>

        <CodeBlock code={MODULE_SYNTAX_EXAMPLE} language="spl" title="analytics.spl (NEW-LARK-SPEC)" showLineNumbers />
      </section>

      {/* 02 Embedded Workflow & Interactive Runner */}
      <section id="workflows" className="border-y border-neutral-950 bg-neutral-50 py-14">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-6">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              02 / Single-File TOML &amp; Interactive Runner
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">
              Embedded <code className="text-red-600">[workflow]</code> &amp; <code className="text-red-600">@file</code> Arguments
            </h2>
            <p className="mt-2 max-w-3xl text-sm text-neutral-600">
              Embed your prompt, output path, and default inputs directly in <code className="font-semibold text-neutral-950">spl.toml</code> or{" "}
              <code className="font-semibold text-neutral-950">catalog.toml</code> (never altering{" "}
              <code className="font-semibold text-neutral-950">catalog_sha256</code>). Running a named module without{" "}
              <code className="font-semibold text-neutral-950">--fn</code> opens an interactive function menu supporting
              JSON literals, plain text, or <code className="font-semibold text-neutral-950">@&lt;path&gt;</code> to load
              arguments from disk.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="lg:col-span-5">
              <CodeBlock code={EMBEDDED_WORKFLOW_TOML} language="toml" title="spl.toml / catalog.toml" />
            </div>
            <div className="lg:col-span-7">
              <CodeBlock code={INTERACTIVE_RUN_CLI} language="bash" title="Translate & Invoke Named Modules" />
            </div>
          </div>
        </div>
      </section>

      {/* 03 Packaging & Capability Attenuation */}
      <section id="packaging" className="mx-auto max-w-6xl px-6 py-14">
        <div className="mb-6 border-b border-neutral-200 pb-4">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
            03 / Packaging &amp; Capability Attenuation
          </div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">
            <code className="text-red-600">pub</code> Exports, <code className="text-red-600">use</code> Imports &amp; Zero-Capability Defaults
          </h2>
          <p className="mt-2 max-w-3xl text-sm text-neutral-600">
            Every dependency in <code className="font-semibold text-neutral-950">spl.toml</code> defaults to{" "}
            <strong className="font-semibold text-neutral-950">pure computation (0 capabilities)</strong>. To allow a
            dependency to call a model, read files, or hit the web, you must explicitly grant a strict subset of your
            host catalog under <code className="font-semibold text-neutral-950">[dependencies.&lt;name&gt;.grant]</code>{" "}
            (with profile remapping). During <code className="font-semibold text-neutral-950">spl translate</code>, the
            Lark CFG automatically locks <code className="font-semibold text-neutral-950">use</code> imports to installed{" "}
            <code className="font-semibold text-neutral-950">pub</code> exports.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <CodeBlock code={LIBRARY_MODULE_SPL} language="spl" title="1. Library Package (pub Exports)" />
          <CodeBlock code={CONSUMER_SPL} language="spl" title="2. Consumer Module (use Imports)" />
        </div>

        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <CodeBlock code={PACKAGE_MANIFEST_TOML} language="toml" title="3. spl.toml (Dependencies & Capability Grants)" />
          </div>
          <div className="flex flex-col justify-between gap-4 lg:col-span-5">
            <CodeBlock code={AUDIT_OUTPUT} language="text" title="4. spl audit Output" />
            <div className="border border-neutral-950 bg-white p-5">
              <div className="font-mono text-xs font-bold uppercase tracking-wider text-red-600">
                Security Guarantees
              </div>
              <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-neutral-700">
                <li>
                  • <strong className="text-neutral-950">No privilege escalation:</strong> Grants cannot exceed host
                  models, FS permissions, web domains, or tool schemas.
                </li>
                <li>
                  • <strong className="text-neutral-950">Transitive attenuation:</strong> Sub-dependencies are checked
                  against their parent&apos;s attenuated catalog.
                </li>
                <li>
                  • <strong className="text-neutral-950">Replay provenance:</strong> Every linked run records{" "}
                  <code className="font-semibold text-neutral-950">lock_sha256</code> alongside{" "}
                  <code className="font-semibold text-neutral-950">source_sha256</code> and{" "}
                  <code className="font-semibold text-neutral-950">catalog_sha256</code>.
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      {/* 04 Package Manager & Sparse Registry */}
      <section id="registry" className="border-y border-neutral-950 bg-neutral-50 py-14">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-6">
            <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
              04 / Package Manager &amp; Sparse Registry
            </div>
            <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">
              Lockfiles (<code className="text-red-600">spl.lock</code>), Cache &amp; <code className="text-red-600">.splpkg</code> Publishing
            </h2>
            <p className="mt-2 max-w-3xl text-sm text-neutral-600">
              Supports local <code className="font-semibold text-neutral-950">path</code> dependencies,{" "}
              <code className="font-semibold text-neutral-950">git</code> repositories, and a Cargo-style sparse
              registry backed by either a local folder or an HTTP server. Packages are cached in{" "}
              <code className="font-semibold text-neutral-950">~/.spl/cache</code> (override via{" "}
              <code className="font-semibold text-neutral-950">SPL_CACHE_DIR</code>) and verified by SHA-256.
            </p>
          </div>

          <CodeBlock code={PKG_MANAGER_CLI} language="bash" title="Package Manager & Sparse Registry Workflow" />
        </div>
      </section>

      {/* 05 OpenAPI 3.0 Import & Authenticated REST APIs */}
      <section id="openapi" className="mx-auto max-w-6xl px-6 py-14">
        <div className="mb-6 border-b border-neutral-200 pb-4">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
            05 / OpenAPI 3.0 &amp; Authenticated REST APIs
          </div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">
            Generate SPL Packages with <code className="text-red-600">spl import</code> &amp;{" "}
            <code className="text-red-600">web.fetch</code> Headers
          </h2>
          <p className="mt-2 max-w-3xl text-sm text-neutral-600">
            Import any OpenAPI 3.0 YAML or JSON specification into a statically checked SPL package (
            <code className="font-semibold text-neutral-950">pub type</code> models with optional{" "}
            <code className="font-semibold text-neutral-950">field?: T</code> keys and{" "}
            <code className="font-semibold text-neutral-950">pub async fn</code> endpoints over{" "}
            <code className="font-semibold text-neutral-950">web.fetch</code>). Packages are wired into{" "}
            <code className="font-semibold text-neutral-950">spl.toml</code> with attenuated{" "}
            <code className="font-semibold text-neutral-950">[dependencies.&lt;pkg&gt;.grant.web.fetch]</code> domain &amp;
            method grants, automatic <code className="font-semibold text-neutral-950">Authorization</code> header
            redaction in traces, permissive <code className="font-semibold text-neutral-950">Json as T</code> decoding,
            and REST helpers (<code className="font-semibold text-neutral-950">str.base64_encode</code>,{" "}
            <code className="font-semibold text-neutral-950">str.url_encode</code>,{" "}
            <code className="font-semibold text-neutral-950">str.parse_float</code>,{" "}
            <code className="font-semibold text-neutral-950">json.strip_nulls</code>,{" "}
            <code className="font-semibold text-neutral-950">sys.date_add_days</code>).
          </p>
        </div>

        <CodeBlock code={OPENAPI_IMPORT_CLI} language="bash" title="1. Import OpenAPI 3.x Spec into an SPL Package" />
        <div className="mt-5">
          <CodeBlock code={WEB_FETCH_GRANT_TOML} language="toml" title="2. Configure Allowed web.fetch Methods & Dependency Grants (catalog.toml / spl.toml)" />
        </div>
        <div className="mt-5">
          <CodeBlock code={OPENAPI_USAGE_SPL} language="spl" title="3. Call Imported Client Functions with Auth Headers" showLineNumbers />
        </div>
      </section>

      {/* 06 Dual-Target Transpilation */}
      <section id="transpilation" className="border-t border-neutral-950 bg-white mx-auto max-w-6xl px-6 py-14">
        <div className="mb-6 border-b border-neutral-200 pb-4">
          <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
            06 / Dual-Target Transpilation
          </div>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">
            Compile SPL to Standalone TypeScript &amp; Python (<code className="text-red-600">spl build</code>)
          </h2>
          <p className="mt-2 max-w-3xl text-sm text-neutral-600">
            Transpile any verified <code className="font-semibold text-neutral-950">.spl</code> module or package
            (automatically bundling linked dependencies) into clean, zero-dependency{" "}
            <strong className="font-semibold text-neutral-950">TypeScript</strong> (<code className="font-semibold text-neutral-950">package.json</code>{" "}
            + <code className="font-semibold text-neutral-950">tsconfig.json</code>) or{" "}
            <strong className="font-semibold text-neutral-950">Python 3.10+</strong> (<code className="font-semibold text-neutral-950">pyproject.toml</code>{" "}
            + <code className="font-semibold text-neutral-950">TypedDict</code>). The generated{" "}
            <code className="font-semibold text-neutral-950">_spl_runtime</code> sidecar includes all stdlib helpers,
            your baked <code className="font-semibold text-neutral-950">SPL_CATALOG</code>, and a built-in default
            effect host (configurable via <code className="font-semibold text-neutral-950">configureSplHost</code> /{" "}
            <code className="font-semibold text-neutral-950">configure_spl_host</code> or replaceable via{" "}
            <code className="font-semibold text-neutral-950">setSplHost</code> /{" "}
            <code className="font-semibold text-neutral-950">set_spl_host</code>).
          </p>
        </div>

        <CodeBlock code={BUILD_CLI} language="bash" title="Building TypeScript & Python Targets" />

        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
          <CodeBlock code={GENERATED_TS} language="ts" title="Generated TypeScript (--target ts)" />
          <CodeBlock code={GENERATED_PY} language="py" title="Generated Python (--target py)" />
        </div>

        <div className="mt-6 overflow-x-auto border border-neutral-950 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-neutral-950 bg-neutral-950 font-mono uppercase tracking-wider text-white">
              <tr>
                <th className="px-4 py-3">SPL Construct</th>
                <th className="px-4 py-3">TypeScript (--target ts)</th>
                <th className="px-4 py-3">Python (--target py)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 font-mono">
              {TRANSPILE_MAPPING_ROWS.map((row) => (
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

      {/* 07 Full CLI Reference */}
      <section id="cli" className="border-t border-neutral-950 bg-neutral-50 py-14">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mb-6 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
            <div>
              <div className="font-mono text-xs font-bold uppercase tracking-widest text-red-600">
                07 / CLI Reference
              </div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-neutral-950">All 15 SPL Commands</h2>
            </div>
            <Link
              href="/playground"
              className="inline-flex items-center gap-2 bg-red-600 px-4 py-2.5 font-mono text-xs font-bold uppercase tracking-wider text-white transition hover:bg-neutral-950"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Try in Live Playground
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          <div className="overflow-x-auto border border-neutral-950 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-neutral-950 bg-neutral-950 font-mono uppercase tracking-wider text-white">
                <tr>
                  <th className="px-4 py-3">Command</th>
                  <th className="px-4 py-3">Description</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {CLI_REFERENCE_ROWS.map((row) => (
                  <tr key={row.cmd} className="hover:bg-neutral-50">
                    <td className="whitespace-nowrap px-4 py-3 font-mono font-semibold text-neutral-950">
                      {row.cmd}
                    </td>
                    <td className="px-4 py-3 text-neutral-700">{row.desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
