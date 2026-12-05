# Semantic Prompt Language (SPL) v5

**SPL v5** is a CLI translator, static checker, and direct Node.js AST interpreter that turns **natural-language instructions** into readable, verifiable, replayable `.spl` programs where **the deterministic runtime—not the LLM—owns control flow**.

You write plain-English workflow instructions + a compact `catalog.toml` declaring what models, folders, web domains, commands, or tools the workflow may use. The `spl` CLI translates your prose via **catalog-specialized OpenAI Lark CFG constrained decoding** and a **bounded check-repair loop** (streamed live with ANSI syntax coloring) into statically verified `.spl` source, then interprets its checked AST directly in Node.js while pushing model calls down to typed leaf effects (`model.decide` and `model.ask<T>`).

See [NEW-LARK-SPEC.md](./NEW-LARK-SPEC.md) and [SPEC.md](./SPEC.md) for the language specification and [docs-md/catalog.md](./docs-md/catalog.md) for the complete `spl.toml` / `catalog.toml` reference.

---

## Architecture & Guarantees

```text
Natural-language prose (.txt) + spl.toml / catalog.toml (with optional [dependencies] & [workflow])
   │  spl translate: Catalog- & dependency-locked OpenAI Lark CFG decoding + live syntax-colored stream
   │                 + multi-module linker + static type/capability checker + bounded check-repair loop
   ▼
Verified SPL v5 Module (.spl) + Content-Addressed Lockfile (spl.lock)
   │  ═══════════════ DETERMINISM BOUNDARY ═══════════════
   ├──► spl run:   Direct Node.js AST Interpreter + interactive module menu + sandboxed effects + WAL
   │       ▼
   │    Result + Atomic Durable State Commit + Normative Trace (.json, with lock_sha256)
   │       │  spl replay --strict: 0-API-call offline verification
   │       ▼
   │    Byte-identical Normative Trace (or REPLAY_DIVERGENCE trap)
   │
   └──► spl build --target ts|py: Dual-Target Transpiler -> standalone TypeScript or Python package
```

- **Runtime owns control flow:** Named modules (`module <name>;`), `pub`/`use` imports, optional record fields (`field?: T`), discriminated tagged record unions, pipes (`|>`), lambdas (`(x) => expr`), ranges (`0..n`, `1..=n`), `loop {}`, `while`/`for`, exhaustive `switch` with tag narrowing, `async`/`await`, `try`/`catch`, `try?`, checked 64-bit `Int`, finite `Float`, and orthogonal stdlib (`seq`, `rec`, `str`, `json`, `math`, `sys`) execute deterministically inside the AST interpreter.
- **OpenAPI 3.0 package import:** Run `spl import <spec.yml|spec.json>` to generate a statically checked SPL package (`pub type` models + `pub async fn` clients calling `web.fetch` with custom/auth headers) and wire its `[dependencies]` + `[web.fetch]` grant into `spl.toml` automatically.
- **Models are typed leaf data effects:**
  - `await model.decide`: Closed-set judgment via OpenAI logprob-scored softmax classifier with optional `min_confidence` thresholds and full probability vectors in the trace.
  - `await model.ask[T]`: Plain text or strict JSON-Schema-constrained generation via OpenAI Responses API, runtime-validated against `T`.
- **Capability-audited packages & strict offline replay:** Dependencies default to **pure (0 capabilities)** unless explicitly granted/remapped in `spl.toml`, verified statically before linking, and pinned by SHA-256 in `spl.lock` (`lock_sha256` recorded on every trace).
- **Dual-target transpilation:** Compile any verified `.spl` module or package (including linked dependencies) into standalone TypeScript (`--target ts`) or Python 3.10+ (`--target py`) with zero external runtime dependencies.
- **Transactional durable state:** `state` variables commit atomically only on clean exit and roll back on any trap.

---

## Under the Hood: Code Generation, Typechecking & Runtime Restrictions

### How Code Generation Creates & Typechecks Translated SPL

Translating natural language into verified SPL is a **4-stage pipeline** that separates probabilistic synthesis from deterministic checking and AST execution:

1. **Catalog-Specialized Lark CFG Constrained Decoding (`src/lark_grammar.ts`, `grammar/spl_v5.lark`):**
   `translateProseToSpl` dynamically specializes SPL's Lark Context-Free Grammar to your `catalog.toml`—locking allowed model/decision/shell profile literals, per-root read/write `fs.*` permissions and arities, `tool.*`/`mcp.*.*` names, parameter keys, and valid option keys—then sends it to OpenAI's Responses API (`syntax: "lark"`). OpenAI's `llguidance` engine masks token logits at every generation step so the model **cannot** emit syntax errors, invalid profiles/roots, arbitrary JavaScript, or dynamic code execution.
2. **Deterministic Lexing & Parsing (`src/lexer.ts`, `src/parser.ts`):**
   The emitted code is lexed (UTF-8 without BOM, CRLF normalized, 64-bit signed integer literal bounds checked, finite float literals verified) and parsed into a typed AST. Entry points are normalized to `fn main()` (either explicit `fn main` or script-shorthand top-level statements lowered to `main`, never both).
3. **Static Type Checking & Capability Verification (`src/checker.ts`):**
   A Context-Free Grammar guarantees *syntax*, not *semantics*—so the static checker enforces every language and security invariant before anything runs:
   - **Strict types & numerics:** No implicit `int`/`float` coercion (must cast explicitly via `as float` / `as int`), bitwise ops and `%` restricted to `int`, recursive type aliases forbidden (`E_RECURSIVE_TYPE`), and general unions forbidden (only closed string literal unions `"a" | "b"`, discriminated tagged record unions, and `T?`). Record types support optional fields (`field?: T`), string-valued records widen to `Map[Str, Str]` (e.g. for HTTP headers), and `Json as T` performs permissive external JSON decoding (tolerating omitted optional/nullable fields and stripping unknown extra API properties). Any non-void value widens directly into `json` fields such as `model.ask`'s `input` and `model.decide`'s `context`.
   - **Nullability & flow-sensitive narrowing:** Direct `.field` or `[i]` access on `T?` fails with `E_NULLABLE_ACCESS` unless narrowed via `if (x != null)`, compound checks (`if (a != null and b != null)`, `if (!ok or x == null) { return ...; }`, `p == null or p > 0`), coalesced with `??`, optional-chained with `?.`, or produced via `try? <expr>`. Tagged record unions narrow automatically inside `switch x.<tag>` and `if x.<tag> == "..."`.
   - **Control flow & purity:** `switch` over `bool` or string literal unions must be exhaustive (`E_NON_EXHAUSTIVE_SWITCH`); `let` bindings and `input`s are immutable unless declared `let mut`; non-void functions must return on every path (`E_MISSING_RETURN`); `state` initializers must be pure (no effects or input/state reads).
   - **Catalog & schema compliance:** Every profile/root name passed to `model.ask`, `model.decide`, `fs.*`, and `shell.run` MUST be a compile-time string literal present in `catalog.toml` (with required `fs` permissions verified statically). Tool/shell args and returns are type-checked against catalog schemas, and `model.ask<T>` verifies `T` maps to OpenAI strict JSON Schema (`E_SCHEMA_NOT_STRICT`).
4. **Bounded Check-Repair Loop (`src/host/openai_adapter.ts`):**
   If Stage 2 or 3 fails with `SplCompileError`, the translator feeds the structured diagnostics (`code`, `span`, `message`, `expected`, `found`—including allowed option keys) back to the model and retries up to `--max-attempts` (default `3`), still constrained by the catalog-specialized Lark CFG.

### How the Node.js AST Interpreter Enforces Restrictions

The AST interpreter (`src/interpreter.ts`) treats `.spl` programs and external effect responses as **mutually untrusted** and enforces 5 concentric restriction layers:

| Layer | Enforcement Point | What Happens on Violation |
|---|---|---|
| **1. Pre-Run Static Gate** | Before `main()` starts | Parses and runs `checkSource(source, catalog)` verifying types, catalog permissions, optional host capability allowlist, and closed-schema validation of all `inputs` + `initial_state`. Rejects execution on any mismatch. |
| **2. Deterministic Logical Limits** | Every statement, expression & allocation | Charges deterministic integer counters for `max_steps` (+1 per 64 items/code-points on deep ops), `max_call_depth`, `max_memory_bytes` (GC-independent formula: `8B` primitives, `16B + utf8` strings, `24B + sum` containers), `max_state_bytes`, `max_effects_total`, and `max_effects_by_kind`. Traps immediately with **uncatchable** `LIMIT_EXCEEDED`. |
| **3. Numeric & Value Safety** | Arithmetic, bitwise, indexing, mutation | Checked signed 64-bit `BigInt` traps `NUM_OVERFLOW` / `DIV_BY_ZERO`; shifts outside `0..63` trap `SHIFT_OUT_OF_RANGE`; `NaN`/`±Infinity` trap `FLOAT_NON_FINITE` (`-0.0 → 0.0`); OOB list/string access traps `INDEX_OUT_OF_BOUNDS`. All containers use pure value semantics (copy-on-mutation, zero aliasing). |
| **4. Sandboxed Effects & Boundary Validation** | Every effect expression | Host adapters enforce virtual FS roots + `realpath` symlink/traversal blocking, argv-only `execFile` (`shell: false`), SSRF private-IP + domain/redirect/byte limits on `web.fetch`, and tool timeouts. Every returned payload is runtime-validated against its declared SPL schema *before* entering program state. Failures raise a **catchable** `Error` (`MODEL_SCHEMA_ERROR`, `POLICY_DENIED`, `TOOL_ERROR`, etc.). |
| **5. Transactional State & Strict Replay** | Run commit & replay | `state` writes stage in memory and commit atomically **only** on clean return from `main`; any trap rolls back (`final_state: null`) and reports the exact `trap_fn` and 1-based `trap_line`. During replay, any byte difference in `(seq, kind, target, canonical_args)` hard-traps with **uncatchable** `REPLAY_DIVERGENCE`. |

> **Catchable `Error` vs. Uncatchable Runtime Trap:** `try { ... } catch (err) { ... }` and `try? <expr>` can catch recoverable external/effect failures (`MODEL_SCHEMA_ERROR`, `MODEL_OUTPUT_TRUNCATED`, `POLICY_DENIED`, `FS_NOT_FOUND`, `TOOL_ERROR`, `JSON_PARSE_ERROR`, `CAST_ERROR`) so workflows can retry or fall back gracefully. Runtime security and resource traps (`LIMIT_EXCEEDED`, `NUM_OVERFLOW`, `DIV_BY_ZERO`, `FLOAT_NON_FINITE`, `SHIFT_OUT_OF_RANGE`, `INDEX_OUT_OF_BOUNDS`, `REPLAY_DIVERGENCE`) **can never be caught**—generated code can never bypass budgets or replay integrity.

---

## Setup

Requires **Node.js 22+**.

```bash
npm install
npm run build
npm test
```

Optionally link `spl` globally (otherwise use `node dist/src/cli.js` or `npm run spl --`):

```bash
npm link
```

Set your OpenAI API key for `translate` and live model calls:

```powershell
# Windows PowerShell
$env:OPENAI_API_KEY="sk-..."

# macOS / Linux
export OPENAI_API_KEY="sk-..."
```

---

## Comprehensive `catalog.toml` Guide

`catalog.toml` tells the SPL compiler which models, folders, web domains, shell commands, and tools a program is allowed to use. Everything omitted is **disabled by default**, and safe runtime defaults are applied automatically so you never have to write boilerplate JSON Schema.

> For every field, default, shorthand vs canonical syntax, and security detail, see the full reference in **[`docs-md/catalog.md`](./docs-md/catalog.md)**.

### 1. Minimal `catalog.toml` (5 lines)

If your workflow only uses LLM generation and decisions, this is all you need:

```toml
[models]
default = "gpt-4.1"

[decisions]
classifier_default = "gpt-4.1-mini"
```

### 2. Full Human-Friendly `catalog.toml`

Every section is optional. Include only what your workflow uses (see [`examples/security_review.catalog.toml`](./examples/security_review.catalog.toml)):

```toml
[models]
default = "gpt-4.1"
reasoning = { model = "gpt-6-luna", max_output_tokens = 4096 }

[decisions]
classifier_default = "gpt-4.1-mini"

[fs]
workspace = "read"
output = "readwrite"

[web]
search = true
fetch = ["example.com", "*.docs.org"]

[shell.git_status]
cmd = ["git", "status", "--porcelain", "--", "${path}"]
cwd = "workspace"
args = { "path?" = "string" }

[tools.score_risk]
args = { amount_cents = "int", account_age_days = "int" }
returns = { score = "float", flagged = "bool" }

[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }
```

### 3. Section-by-Section Reference & Defaults

| Section | Shorthand | What It Expands To (Automatic Defaults) |
|---|---|---|
| **`[models]`** | `default = "gpt-4.1"` | OpenAI Responses API, `max_output_tokens = 16384`, `strict_schema = true`, `store = false`, `temperature` omitted (safe for `gpt-5`/`gpt-6`/reasoning models). Override with `{ model = "...", max_output_tokens = 4096, temperature = 0 }`. |
| **`[decisions]`** | `classifier_default = "gpt-4.1-mini"` | `adapter = "openai_logprobs"`, `top_logprobs = 20`, `store = false`. Override with `{ model = "...", top_logprobs = 10 }`. |
| **`[fs]`** | `workspace = "read"` or `output = "readwrite"` | `"read"` grants `read`, `exists`, `list`, `stat` (plus `walk`); `"readwrite"` adds `write` and `append`. Max file size defaults to **1 MB**. Path traversal (`..`, absolute paths, symlink escapes) is always blocked. |
| **`[web]` (`search`)** | `search = true` (or a number like `10`) | Enables `web.search` with `max_results_cap = 5` (or the specified number). |
| **`[web]` (`fetch`)** | `fetch = ["example.com", "*.docs.org"]` (or `true`) | Enables `GET`/`HEAD` requests to the listed domains (`*` wildcard subdomains supported), **SSRF private/loopback IP blocking always on**, 30s default timeout, max 3 redirects (sensitive headers stripped on cross-origin redirects), 512 KB response cap, and automatic trace redaction for `Authorization`/`Cookie`/`X-Api-Key`. To allow additional methods (`"GET"`, `"HEAD"`, `"POST"`, `"PUT"`, `"PATCH"`, `"DELETE"`) or custom caps/timeouts, use `[web.fetch]` with `domains` (or `allowed_domains`) and `methods` (or `allowed_methods`). |
| **`[env]`** | `allow = ["API_KEY", "API_USER"]` | Optional allowlist restricting `sys.env("KEY")` both statically (`E_CAPABILITY_DENIED`) and at runtime (`POLICY_DENIED`). |
| **`[shell.<name>]`** | `cmd = ["git", "status", "--", "${path}"]`, `cwd = "workspace"`, `args = { "path?" = "string" }` | Runs directly via `execFile` (`shell: false`, zero shell interpolation!). Defaults: empty env, 10s timeout, 64 KB stdout/stderr cap. Optional `${param}` segments are omitted when `null`. |
| **`[tools.<name>]`** | `args = { ... }`, `returns = { ... }` | Registers a typed host JS tool (`tool.<name>(args)`). Defaults to 10s timeout. Arguments and return values are statically checked at compile time and validated at runtime. |
| **`[mcp.<server>.<tool>]`** | `args = { ... }`, `returns = { ... }` | Registers a typed MCP server tool (`mcp.<server>.<tool>(args)`). Defaults to 10s timeout. |

### 4. Type Shorthand for `args` and `returns`

Instead of verbose JSON Schema, write compact SPL types directly:

| Shorthand | Meaning |
|---|---|
| `"int"`, `"float"`, `"string"`, `"bool"`, `"json"` | Primitive / JSON types |
| `"string?"` | Nullable type (`string \| null`) |
| `"field?" = "string"` | Optional object property (may be omitted in calls) |
| `"list<string>"` | Homogeneous list |
| `"map<string, int>"` | String-keyed map |
| `'"free" \| "pro" \| "enterprise"'` | Closed string literal union (enum — single-quoted TOML literal string needs no escapes) |
| `{ nested = "int" }` | Closed nested object (`additionalProperties: false`) |

> **Full Canonical & JSON Compatibility:** Canonical table names (`spec_version`, `fs_roots`, `shell_profiles`, `js_tools`, `mcp_tools`, `params_schema`, `result_schema`) and legacy `.json` catalog files remain supported—shorthand normalizes deterministically into the exact same canonical representation before hashing `catalog_sha256`.

---

## Deep Dive: Shell Profiles, Custom JS Tools, and External MCP Servers

### 1. Shell Profiles (`shell.run`)

**What is a shell profile?**
A shell profile is a **named, pre-approved command template** declared in `catalog.toml` that executes a binary directly via `execFile` (`shell: false`) with an explicit `argv` array. SPL programs **never** run arbitrary shell strings (`/bin/sh -c` or `cmd.exe /c` are strictly forbidden), so metacharacters like `; rm -rf /`, `|`, `$(...)`, or backticks inside arguments are treated purely as literal strings—eliminating command injection by construction.

**Step 1 — Declare the profile in `catalog.toml`:**
```toml
[fs]
workspace = "read"

[shell.git_status]
cmd = ["git", "status", "--porcelain", "--", "${path}"]
cwd = "workspace"
args = { "path?" = "string" }

[shell.pytest_file]
cmd = ["pytest", "-q", "${test_file}"]
cwd = "workspace"
args = { test_file = "string" }
env_allowlist = ["PATH", "VIRTUAL_ENV"]
timeout_ms = 30000
```
- `cmd`: First element is the executable; remaining elements are argv tokens. Any `${name}` token is substituted from `args`. If an optional argument (marked with `?`, e.g., `"path?"`) is omitted or `null`, its token is cleanly skipped.
- `cwd`: Name of a virtual root from `[fs]` mounted via `--mount workspace=.` at runtime.
- `args`: Static parameter types checked at compile time and validated at runtime.
- Return value: Always `{ exit_code: int, stdout: string, stderr: string, truncated: bool }`. Non-zero exit codes are returned as normal data (not exceptions) so your workflow can branch on `exit_code`.

**Step 2 — Reference it in natural-language prose (or SPL):**
```text
Run the git_status shell profile with no path filter. If exit_code is 0 and stdout is empty, return "clean", otherwise ask the default model to summarize the modified files.
```

**Step 3 — Run with `--mount` so the profile's `cwd` resolves safely:**
```bash
spl translate check_repo.txt -c catalog.toml -o check_repo.spl
spl run check_repo.spl -c catalog.toml --mount workspace=.
```

---

### 2. Custom JS Code Tools (`tool.<name>`)

Custom JS tools let you expose any deterministic or host-side JavaScript/TypeScript logic (pricing calculators, database clients, SDK calls, custom parsers) as a statically typed SPL effect.

**Step 1 — Declare the tool's signature in `catalog.toml`:**
```toml
[tools.score_risk]
args = { amount_cents = "int", account_age_days = "int" }
returns = { score = "float", flagged = "bool" }

[tools.lookup_sku]
args = { sku = "string" }
returns = { in_stock = "bool", price_cents = "int" }
timeout_ms = 3000
```

**Step 2 — Implement the handlers in an ESM `.mjs` file (e.g., `my_tools.mjs`):**
Export one function (sync or `async`) per tool name. Note that SPL `int` arguments arrive as JavaScript `BigInt` (and you can return either `number` or `BigInt` for `int` fields—the runtime boundary validates and normalizes everything against `returns`):

```js
// my_tools.mjs
export function score_risk({ amount_cents, account_age_days }) {
  const score = Number(amount_cents) / Math.max(1, Number(account_age_days) * 100);
  return {
    score: Math.min(1, score),
    flagged: score > 0.7,
  };
}

export async function lookup_sku({ sku }) {
  const res = await fetch(`https://inventory.internal/sku/${encodeURIComponent(sku)}`);
  const data = await res.json();
  return { in_stock: Boolean(data.qty > 0), price_cents: BigInt(data.price_cents) };
}
```

**Step 3 — Pass `--js-tools` when running:**
```bash
spl run workflow.spl -c catalog.toml --js-tools ./my_tools.mjs --inputs inputs.json
```
- Arguments are deep-cloned before calling your handler so tools cannot mutate interpreter state.
- Return values are strictly validated against `returns`; invalid outputs raise a catchable `TOOL_SCHEMA_ERROR`, and thrown errors raise `TOOL_ERROR`.
- Outcomes are recorded in the effect log, so `spl replay --strict` replays your workflow offline without re-running the JS tool.

---

### 3. External Stdio & HTTP Server MCPs (`mcp.<server>.<tool>`)

SPL separates **tool type signatures** (in `catalog.toml`, hashed into `catalog_sha256` for deterministic checking and replay) from **server transport & credentials** (in `mcp_servers.json`, passed at runtime via `--mcp-config` so swapping dev/prod endpoints or tokens never invalidates verified `.spl` programs!).

**Step 1 — Declare the MCP tool signatures in `catalog.toml`:**
```toml
[mcp.github.get_issue]
args = { owner = "string", repo = "string", issue_number = "int" }
returns = { title = "string", state = "string", body = "string?" }

[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }
```

**Step 2 — Configure external stdio and/or HTTP MCP servers in `mcp_servers.json`:**
Uses the standard `"mcpServers"` format (compatible with Claude Desktop, Cursor, VS Code, and Antigravity) with `${ENV_VAR}` expansion in `env` and `headers`:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}"
      }
    },
    "crm": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${CRM_MCP_TOKEN}"
      }
    }
  }
}
```
- **Stdio MCP (`command` + `args`):** SPL lazily spawns the server over newline-delimited JSON-RPC 2.0 stdin/stdout (`shell: false`), runs the `initialize` / `notifications/initialized` handshake, calls `tools/call`, and cleanly terminates the child process on exit.
- **HTTP Server MCP (`url` + `headers`):** Connects to Streamable HTTP / SSE MCP endpoints (`application/json` and `text/event-stream`), tracks `Mcp-Session-Id` automatically, and extracts `structuredContent` or JSON text content from `tools/call` responses.

**Step 3 — Run with `--mcp-config`:**
```bash
spl translate triage.txt -c catalog.toml -o triage.spl
spl run triage.spl -c catalog.toml --mcp-config mcp_servers.json --inputs inputs.json
```

*(For local mocks or custom programmatic MCP bridges, you can also pass `--mcp-module ./my_mcp_bridge.mjs` exporting `export default async function(server, tool, args) { ... }`.)*

---

### 4. OpenAPI 3.0 Import & Authenticated REST APIs (`spl import` + `web.fetch` Headers)

Generate a statically checked SPL package directly from any OpenAPI 3.0 YAML or JSON specification—complete with `pub type` request/response models and `pub async fn` client functions implemented over `web.fetch`:

**Step 1 — Import an OpenAPI 3.x spec from the CLI:**
```bash
# Generates ./packages/<name>/{spl.toml, src/<name>.spl}
# and wires [web.fetch], [dependencies.<name>], [dependencies.<name>.grant.web.fetch] & spl.lock
spl import ./sabre-flightsearch-v1.yml --name sabre_flight_search

# Or import directly from a live public OpenAPI 3.x URL:
spl import https://fakestoreapi.com/docs-data --name fakestore --base-url https://fakestoreapi.com
spl import https://api.frankfurter.dev/v1/openapi.json --name frankfurter
spl import https://api.spaceflightnewsapi.net/v4/schema/ --name spaceflight --base-url https://api.spaceflightnewsapi.net

# Optional flags:
#   -o, --out <dir>        Custom package directory (default: ./packages/<name>)
#       --base-url <url>   Override OpenAPI servers[0].url
#   -c, --catalog <file>   Target spl.toml / catalog.toml to register into
#       --no-add           Generate the package without modifying the project catalog
```
*(Works with both `spl.toml` and the `catalog.toml` created by `spl init`. Supports OpenAPI 3.x YAML/JSON including multi-line YAML descriptions, single-element `allOf` aliases, and exploded or comma-joined `explode: false` array query parameters. If a documentation portal sits behind a WAF/login page and returns HTML when fetched by URL, download `spec.yml` locally and pass the file path to `spl import`.)*

**Configuring allowed `web.fetch` methods & domains (manually or via `spl import`):**
Both `[web.fetch]` and `[dependencies.<name>.grant.web.fetch]` accept **`methods`** (alias: `allowed_methods`) and **`domains`** (alias: `allowed_domains`). Valid HTTP methods are `"GET"`, `"HEAD"`, `"POST"`, `"PUT"`, `"PATCH"`, `"DELETE"` (default: `["GET", "HEAD"]`). Remember that the host `[web.fetch]` must allow a superset of every domain and method granted to any dependency:

```toml
# Host allowlist (superset of all dependency grants)
[web.fetch]
domains = ["fakestoreapi.com", "api.frankfurter.dev"]
methods = ["GET", "POST", "PUT", "DELETE"]

# Note: use table headers ([dependencies.<name>]), not inline tables (`= { path = ... }`),
# whenever adding `[dependencies.<name>.grant.*]` sub-tables (TOML 1.0 forbids extending inline tables).
[dependencies.fakestore]
path = "packages/fakestore"

[dependencies.fakestore.grant.web.fetch]
domains = ["fakestoreapi.com"]
methods = ["GET", "POST", "PUT", "DELETE"]

[dependencies.frankfurter]
path = "packages/frankfurter"

[dependencies.frankfurter.grant.web.fetch]
domains = ["api.frankfurter.dev"]
methods = ["GET"]
```

**Step 2 — Use the imported functions & send custom headers via `web.fetch`:**
Every generated operation accepts `config: ClientConfig` (`{ base_url?: Str, headers?: Map[Str, Str] }`), merges default headers (`Content-Type`, `Accept`, and OpenAPI `in: header` parameters) with `config.headers`, strips `null` optional fields via `json.strip_nulls()`, calls `await web.fetch(...)`, and permissively decodes the response (`json.parse(resp.body) as ResponseType`):

```spl
module flight_deals;

use sabre_flight_search::{ flight_search_post, FlightSearchRequest };

pub async fn search_beach(origin: Str, token: Str) -> List[Str] {
  let today = str.slice(sys.iso_date(), 0, 10);
  let req: FlightSearchRequest = #{
    departureLocation: #{ locationType: "Airport", locationCode: origin },
    arrivalLocations: [#{
      locationFilter: "Limit To",
      location: #{ locationType: "Theme", locationCode: "BEACH" }
    }],
    departureDateRange: #{ fromDate: today, toDate: sys.date_add_days(today, 60) },
    lengthsOfStay: [3, 5]
  };

  let res = await flight_search_post(req, #{
    headers: #{ "Authorization": `Bearer ${token}` }
  });
  let data = res.data;
  if !res.ok or data == null {
    return List[Str]();
  }
  return data.offers
    |> seq.filter((o) => (str.parse_float(o.totalPrice.amount) ?? 999999.0) <= 500.0)
    |> seq.map((o) => o.id);
}
```

**REST-Friendly Language, Stdlib & Security Features:**
- **Sending headers in `web.fetch`:** Pass `headers` as either an inline literal (`#{ "Authorization": "Bearer ...", "Content-Type": "application/json" }`), a string-valued record variable, or a `Map[Str, Str]` (`headers` and `body` may also be `null`). Supported methods: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`.
- **Automatic secret safety:** `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, and `X-Auth-Token` headers are automatically redacted to `"[REDACTED]"` in `NormativeTrace` and WAL files (while preserving `spl replay --strict`) and stripped on cross-origin 3xx redirects.
- **Optional record fields & tagged unions:** Declare optional keys with `field?: T` (omitted keys read as `null`; use `json.strip_nulls()` before `json.stringify()` to omit `null` values) and polymorphic variants as discriminated unions (`SingleLocation | ListLocation`) with exhaustive `switch loc.locationType` narrowing.
- **Encoding, parsing & date builtins:** `str.base64_encode`, `str.base64_decode`, `str.url_encode`, `str.parse_float`, `str.parse_int`, `json.strip_nulls`, and `sys.date_add_days(ymd, days)`.
- **Environment allowlist (`[env]`):** Optionally restrict `sys.env("KEY")` in `spl.toml` with `[env] allow = ["SABRE_EPR", "SABRE_PASSWORD"]` (and grant subsets to dependencies via `[dependencies.<name>.grant.env]`).

---

## CLI Workflow Guide

### 1. Scaffold a New Workflow (`spl init`)

```bash
spl init
```

Creates a self-contained starter `catalog.toml` (with embedded `[workflow]` prompt, output path, and `[workflow.inputs]`) in the current directory. When `./catalog.toml` exists, `-c` is optional—the CLI detects it automatically.

### 2. Translate Natural Language to Verified SPL (`spl translate`)

With `[workflow]` embedded in `catalog.toml` (`prompt`, `output`, and optional `[workflow.inputs]`), you only need to pass the TOML file (or omit it entirely when `./catalog.toml` is in the current directory):

```bash
# Single-file TOML translation (reads prompt, catalog, inputs context, and writes workflow.output)
spl translate examples/security_review/catalog.toml

# Or translate a standalone prose file with an explicit catalog and output path
spl translate examples/security_review/workflow.txt \
  -c examples/security_review/catalog.toml \
  -m gpt-6-luna \
  -o security_review.spl
```

- **Self-contained `[workflow]` TOML:** Put `prompt`, `output` (resolved relative to the `.toml` file), and `[workflow.inputs]` directly inside `catalog.toml`—these fields never affect `catalog_sha256`. CLI flags (`-o`, `-m`, `--max-attempts`, `--temperature`, `-i`, `--arg`) always override embedded values.
- **Live colorized streaming:** Generated SPL code streams live to `stderr` with line numbers, pretty indentation, and ANSI syntax coloring (disable with `--no-stream` or `-q`).
- **Bounded check-repair loop:** If the static checker catches any type, nullability, or capability error, structured diagnostics are automatically fed back to the model up to `--max-attempts` (default `3`).
- **Stdin support:** Pipe prose directly with `-`:
  ```bash
  echo "Take integer n and return n * 2." | spl translate - -o double.spl
  ```

### 3. Audit Verified SPL (`spl inspect` & `spl check`)

Inspect the exact `source_sha256`, `catalog_sha256`, required capabilities, declared inputs, durable state, and functions before running anything:

```bash
spl inspect security_review.spl -c examples/security_review.catalog.toml
spl inspect security_review.spl -c examples/security_review.catalog.toml --json   # machine-readable JSON report
spl check security_review.spl -c examples/security_review.catalog.toml            # static type & capability check only
```

### 4. Passing Inputs (`-i`, `--arg`, `--input-json`)

Before running a `.spl` program, check what inputs it expects with `spl inspect`:

```bash
spl inspect ticket.spl -c catalog.toml
# Inputs (1):
#   ticket: {id:int,text:string}  [required]
```

You can supply inputs in **three ways** (and combine them—later sources override earlier ones in the order `--inputs` → `--input-json` → `--arg`):

#### Option A: JSON File (`-i` / `--inputs` / `--input`) — *Recommended for records, lists & PowerShell*

Create a JSON object whose top-level keys match the declared `input` names:

```json
{
  "ticket": {
    "id": 1042,
    "text": "Charged twice on my April statement"
  }
}
```

```bash
spl run ticket.spl -c catalog.toml -i ticket_inputs.json
```

#### Option B: Typed `--arg key=value` Flags & `@file` Loading (Repeatable) — *Best for primitives, quick overrides & file payloads*

Values are **automatically coerced** using the program's declared `input` or function parameter types (no JSON quoting needed for strings, ints, floats, bools, or `null`). Prefix any value with `@<path>` to load plain text (for `Str`/`Json`) or JSON (for structured types) directly from a file (use `@@...` for a literal leading `@`):

```bash
# Strings, integers, floats, booleans, and null
spl run routing.spl -c catalog.toml \
  --arg customer_id="cust_pro_42" \
  --arg refund_cents=4500 \
  --arg reason="Duplicate invoice"

# Load plain text or JSON directly from a file via @prefix
spl run analyzer.spl -c spl.toml --fn summarize --arg document=@./notes.txt

# Override a single field from a base JSON fixture
spl run research.spl -c catalog.toml \
  -i research_inputs.json \
  --arg out_file="custom_report.md"
```

#### Named Modules & Interactive Function Menu

When running a named module (`module <name>;` with one or more functions) without `--fn`, `spl run` opens an interactive menu listing each function signature and prompts for its arguments (accepting JSON, plain text, defaults from `[workflow.inputs]`, or `@<file>`):

```bash
# Interactive menu: choose function & enter args (JSON, plain text, or @file)
spl run examples/recipe/workflow.spl examples/recipe/catalog.toml

# Non-interactive direct function call
spl run examples/recipe/workflow.spl examples/recipe/catalog.toml --fn generate_recipe --arg dish="Ramen"
```

#### Option C: Inline JSON Object (`--input-json`)

```bash
# bash / zsh
spl run ticket.spl -c catalog.toml --input-json '{"ticket":{"id":42,"text":"Charged twice"}}'
```

> **Windows PowerShell tip:** PowerShell 5.1 strips unescaped inner double quotes in native argv strings—use `-i inputs.json` for nested JSON objects, or `--arg key="value"` for strings/numbers/booleans.

**Validation & Defaults:**
- Inputs with defaults (e.g. `input out_file: string = "brief.md";`) are optional.
- If any required input is missing, `spl run` prints the exact missing names, types, and a ready-to-copy `--arg` hint.
- All inputs are strictly validated against their SPL types before execution starts (closed records reject unknown fields, `int` enforces signed 64-bit bounds, `float` must be finite).
- **Inputs vs. Durable State:** Inputs (`-i` / `--arg`) are immutable per-run parameters; durable state (`-s state.json --commit-state`) persists across runs and commits atomically on clean completion.

### 5. Run SPL Directly (`spl run`)

Pass inputs from a JSON file (`-i` / `--inputs`), inline JSON (`--input-json`), or typed `--arg key=value` flags (auto-coerced to the program's declared `input` types—no shell JSON quoting headaches):

```bash
# Using an inputs file + durable transactional state + WAL + trace output
spl run ticket.spl \
  -c catalog.toml \
  -i ticket_inputs.json \
  -s state.json --commit-state \
  --wal run.wal.jsonl \
  --trace-out trace.json

# Using typed --arg flags directly
spl run invoice.spl \
  -c catalog.toml \
  --arg raw_document="Invoice from Acme Corp: $155 USD"

# Mount virtual FS roots and load JS / MCP tool modules
spl run routing.spl \
  -c catalog.toml \
  -i refund_inputs.json \
  --mount workspace=. \
  --mount output=./out_sandbox \
  --js-tools ./js_tools.mjs \
  --mcp-module ./mcp_handler.mjs

# Translate & run a .txt prose file in one shot
spl run examples/security_review.txt -c examples/security_review.catalog.toml --mount workspace=. --mount output=./out
```

Output is colorized and human-readable on a TTY, and switches automatically to pure canonical JSON when piped (or when `--json` / `--result-only` is passed).

### 6. Strict Offline Replay & Crash Recovery (`spl replay`)

```bash
# Verify byte-identical normative trace offline (0 API calls; traps on REPLAY_DIVERGENCE)
spl replay ticket.spl -c catalog.toml --trace trace.json --strict

# Resume a crashed run from its append-only WAL
spl replay ticket.spl \
  --wal run.wal.jsonl \
  -c catalog.toml \
  -i ticket_inputs.json \
  -s state.json
```

---

## Packaging & Capability-Audited Package Manager

SPL v5 treats packages as **capability-audited, content-addressed libraries**. A single `spl.toml` manifest combines package metadata, exported modules, dependencies (with explicit capability grants), your Signature Catalog, and optional `[workflow]` settings. When present, `./spl.toml` is auto-discovered before `./catalog.toml` and `./catalog.json`.

### 1. Exporting & Importing Modules (`pub` & `use`)

Mark types and functions `pub` in library modules to expose them to consumers; non-`pub` symbols stay private (`E_PRIVATE_SYMBOL` if imported):

```spl
// packages/math_utils/src/stats.spl
module stats;

pub type ScoreBox = { raw: Int, clamped: Int };

fn secret_offset() -> Int {
  return 10;
}

pub fn clamp_score(x: Int) -> ScoreBox {
  let c = math.clamp(x + secret_offset(), 0, 100);
  return #{ raw: x, clamped: c };
}
```

Import exported symbols in a consumer module using `use`:

```spl
// app.spl
module app;
use math_utils::{ clamp_score, ScoreBox };   // or: use math_utils::clamp_score;

pub fn score_many(xs: List[Int]) -> List[ScoreBox] {
  return xs |> seq.map((x) => clamp_score(x));
}
```

When translating with `spl translate`, the Lark CFG automatically locks `use` declarations strictly to the `pub` symbols exported by your installed dependencies so the LLM can call library functions safely without hallucinating names.

### 2. Package Manifest (`spl.toml` or `catalog.toml`) & Capability Attenuation

Every dependency receives **zero capabilities by default (pure computation only)**. Both `spl.toml` and `catalog.toml` (generated by `spl init`) support `[dependencies]` and `[dependencies.<name>.grant]` identically (`spl.toml` takes precedence if both exist in the same folder; see [`examples/multi_module/`](./examples/multi_module/) for a complete working project). If a dependency needs model, decision, FS, web, env, shell, JS tool, or MCP access, you must explicitly grant it under `[dependencies.<name>.grant]`. Grants can **never** exceed the host catalog (attempting privilege escalation fails with a `Capability grant error`) and can **remap** profile/root names:

```toml
[package]
name = "invoice_pipeline"
version = "0.1.0"
spl_version = "5"

[models]
fast = "gpt-4.1-mini"

[fs]
workspace = "read"

[dependencies]
# Pure dependency — 0 capabilities granted (cannot touch fs, web, shell, or models)
math_utils = { path = "../math_utils" }
text_clean = { version = "1.2.3", registry = "./registry" }
git_helper = { git = "https://github.com/org/spl-helper.git", tag = "v1.0.0" }

# Effectful dependency — explicitly granted & remapped to host's "fast" model profile
[dependencies.summarizer]
path = "../summarizer"

[dependencies.summarizer.grant.models]
extractor = "fast"        # dependency's "extractor" profile executes on host's "fast" profile

[dependencies.summarizer.grant.fs]
workspace = "read"        # strict subset of host's [fs].workspace permissions
```

### 3. Package Manager Commands & Lockfile (`spl.lock`)

Dependencies are fetched into `~/.spl/cache` (override with `SPL_CACHE_DIR`), statically type- and capability-checked against their attenuated catalogs, and pinned in canonical `spl.lock` (with `lock_sha256` automatically recorded on `spl run` traces):

```bash
# Add local path, git, or sparse-registry dependencies (auto-audits & updates spl.lock)
spl add math_utils --path ../math_utils
spl add helper --git https://github.com/org/spl-helper.git --tag v1.0.0
spl add text_clean@1.2.3 --registry ./my-registry

# Install & verify dependencies from spl.toml / spl.lock
spl install
spl install --frozen                # CI mode: fail if spl.lock is missing or any sha256 diverges

# Refresh lockfile or remove a dependency
spl update
spl remove text_clean

# Audit the statically verified capability tree of all dependencies
spl audit
spl audit --json
```

Example `spl audit` output:

```text
invoice_pipeline v0.1.0
├── math_utils v1.0.0  [pure — 0 capabilities]
└── summarizer v0.2.0  [model:extractor] (remapped: model:extractor->fast)
lock_sha256: 9f4c...
```

### 4. Packing & Publishing to a Sparse Registry (`.splpkg`)

SPL ships a Cargo-style sparse registry protocol that works with **either a local directory** (great for offline, monorepo, or CI artifact registries) **or an HTTP server** (`PUT /packages/<name>-<version>.splpkg`, `POST /index/<name>.json`):

```bash
# Create a deterministic, SHA-256-verified gzipped .splpkg archive
spl pack                                  # writes ./dist/<name>-<version>.splpkg
spl pack ./packages/text_clean -o out.splpkg

# Publish directly to a local directory or HTTP sparse registry (or set $SPL_REGISTRY)
spl publish ./packages/text_clean --registry ./my-registry
spl publish ./packages/text_clean --registry https://registry.example.com
```

---

## Dual-Target Transpilation (`spl build --target ts|py`)

Once an SPL module or package is verified, compile it directly into standalone, human-readable **TypeScript** or **Python 3.10+** (with all linked dependencies bundled and the SPL stdlib/builtins emitted once in a shared `_spl_runtime.ts` / `_spl_runtime.py` sidecar imported by every module—zero external runtime dependencies):

```bash
# Transpile a package directory (or spl.toml) into a ready-to-build TypeScript npm package
spl build . --target ts -o dist/ts
# Emits: dist/ts/package.json, dist/ts/tsconfig.json, dist/ts/src/_spl_runtime.ts, dist/ts/src/index.ts, dist/ts/src/<module>.ts

# Transpile into a ready-to-install Python 3.10+ package (TypedDict + asyncio)
spl build . --target py -o dist/py
# Emits: dist/py/pyproject.toml, dist/py/<pkg>/_spl_runtime.py, dist/py/<pkg>/__init__.py, dist/py/<pkg>/<module>.py

# Or transpile a single .spl file directly (also writes _spl_runtime.ts / _spl_runtime.py alongside)
spl build src/analytics.spl --target ts -o out_ts
spl build src/analytics.spl --target py -o out_py
```

### 1:1 Language Mapping (`NEW-LARK-SPEC` → TS & Python)

| SPL Construct | TypeScript (`--target ts`) | Python (`--target py`) |
|---|---|---|
| `pub type Order = { id: Str, note?: Str };` | `export interface Order { id: string; note?: string \| null; }` | `class Order(TypedDict, total=False): id: str; note: str \| None` |
| `type Loc = SingleLoc \| ListLoc;` | `export type Loc = SingleLoc \| ListLoc;` | `Loc = SingleLoc \| ListLoc` |
| `json.parse(body) as Resp` | `_splDecodeJson<Resp>(json.parse(body), schema)` | `_spl_decode_json(_spl_json.parse(body), schema)` |
| `List[T]`, `Map[Str, T]`, `T?` | `T[]`, `Record<string, T>`, `T \| null` | `list[T]`, `dict[str, T]`, `T \| None` |
| `pub fn f(...) -> R` / `pub async fn` | `export function f(...): R` / `export async function` | `def f(...) -> R:` / `async def f(...) -> R:` |
| `xs \|> seq.filter((o) => o.total >= 20)` | `seq.filter(xs, ((o) => (o.total >= 20)))` | `_spl_seq.filter(xs, (lambda o: (_spl_get(o, "total") >= 20)))` |
| `for i in 1..=n { ... }` / `loop { ... }` | `for (const i of _splRange(1, n, true))` / `while (true)` | `for i in range(1, (n) + 1):` / `while True:` |
| `try? await expr` | `(await (async () => { try { return ... } catch { return null } })())` | `(await _spl_try_opt_async(...))` |

### Running Effectful Transpiled Modules

Pure modules run immediately with zero setup. Effectful modules (`model.*`, `web.*`, `fs.*`, `shell.*`, `tool.*`, `mcp.*`) **also work out of the box** via the built-in zero-dependency `DefaultSplHost` pre-baked with your `spl.toml` / `catalog.toml` policy (reading `OPENAI_API_KEY` automatically for `model.ask`, `model.decide`, and `web.search`, enforcing `web.fetch` domains, and executing declared `shell.*` and `fs.*` roots). Customize mounts/tools via `configureSplHost` / `configure_spl_host` or swap the entire host with `setSplHost` / `set_spl_host`:

```ts
// TypeScript consumer (works immediately with OPENAI_API_KEY)
import { configureSplHost, summarize_doc } from "./dist/ts/dist/index.js";
configureSplHost({ mounts: { workspace: "." }, tools: { score_risk: myScorer } }); // optional
const summary = await summarize_doc("...");
```

```python
# Python consumer — run from the `dist/py` parent directory (or install with `pip install -e dist/py`)
# Note: import as a package rather than running `python <pkg>/workflow.py` directly,
# because modules use relative imports (`from ._spl_runtime import ...`).
import asyncio
from my_pkg import configure_spl_host, summarize_doc
configure_spl_host(mounts={"workspace": "."}, tools={"score_risk": my_scorer})  # optional
summary = asyncio.run(summarize_doc("..."))
```
Or invoke directly from `dist/py` on the CLI: `python -c "import asyncio, my_pkg; print(asyncio.run(my_pkg.summarize_doc('...')))"`.

---

## VS Code Extension & Docs Website

- **VS Code Syntax Highlighting (`.spl`):**
  ```bash
  npm run install:vscode      # auto-detects VS Code, Cursor, Antigravity, Windsurf
  npm run uninstall:vscode
  ```
- **Interactive Documentation & Playground Website (`docs/` — Next.js + Vercel):**
  ```bash
  npm --prefix docs run dev   # http://localhost:3000 (Overview, /docs, /playground)
  ```
  Deploy to Vercel by pointing the project's Root Directory to `docs` (optionally set `OPENAI_API_KEY` in Vercel Environment Variables for server-side Live CFG mode).

---

## Full CLI Reference

Run `spl <command> --help` for detailed flags and examples.

| Command | Summary |
|---|---|
| `spl init [dir] [--force]` | Scaffold starter self-contained `catalog.toml` with embedded `[workflow]` |
| `spl translate [spl.toml\|catalog.toml\|prose.txt\|-] [-c cat.toml] [-m model] [--temperature n] [--max-attempts 3] [-o out.spl] [--no-stream]` | Translate a workflow `.toml` (or prose) into a verified `.spl` named module via catalog- & dependency-locked OpenAI Lark CFG |
| `spl inspect <file.spl> [-c spl.toml] [--json]` | Audit source SHA-256, catalog digest, `lock_sha256`, capabilities, inputs, state, and functions |
| `spl check <file.spl\|-> [-c spl.toml]` | Parse, link dependencies, and statically type/capability-check an `.spl` file without executing |
| `spl run <file.spl\|spl.toml\|.txt> [spl.toml] [--fn name] [-i inputs.json] [--arg k=v\|@file]... [-s state.json] [--commit-state] [--mount root=dir]... [--js-tools mod.mjs] [--mcp-config file.json] [--wal wal.jsonl] [--trace-out trace.json] [--json\|--result-only]` | Interpret `.spl` AST in Node.js (opens interactive function menu for named modules when `--fn` is omitted) |
| `spl replay <file.spl> [-c spl.toml] -t <trace.json> [--strict] [--wal wal.jsonl]` | Strictly verify a trace offline or resume from a WAL |
| `spl import <openapi.yml\|json\|url> [-n pkg] [-o dir] [--base-url url] [-c spl.toml] [--no-add]` | Generate a statically checked SPL package (types + `web.fetch` functions) from an OpenAPI 3.0 spec and wire it into `spl.toml` & `spl.lock` |
| `spl add <name[@version]> [--path dir \| --git url [--tag\|--rev\|--branch] \| --registry dir\|url]` | Add a dependency to `spl.toml` (defaults to pure), audit capabilities, and update `spl.lock` |
| `spl remove <name>` | Remove a dependency (and its `[dependencies.<name>.grant]` tables) from `spl.toml` and update `spl.lock` |
| `spl install [--frozen] [--registry dir\|url]` | Fetch, cache (`~/.spl/cache`), statically audit capabilities, and verify/write `spl.lock` |
| `spl update [name] [--registry dir\|url]` | Re-resolve dependencies, re-audit capabilities, and refresh `spl.lock` |
| `spl audit [dir\|spl.toml] [--registry dir\|url] [--json]` | Statically verify capability attenuation across all dependencies and display the capability tree |
| `spl pack [dir] [-o out.splpkg]` | Pack an SPL package into a deterministic, SHA-256-verified `.splpkg` archive |
| `spl publish [dir] --registry <dir\|url>` | Pack and publish a `.splpkg` archive to a local or HTTP sparse registry |
| `spl build <file.spl\|dir\|spl.toml> --target <ts\|py> [-o out_dir] [--registry dir\|url]` | Transpile an SPL file or package (with linked dependencies) into standalone TypeScript or Python |
