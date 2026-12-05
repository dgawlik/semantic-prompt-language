# SPL v5 Manifest & Signature Catalog (`spl.toml` / `catalog.toml`) Reference

The **Manifest & Signature Catalog** (`spl.toml` or `catalog.toml`) is the capability manifest, dependency policy, embedded workflow config, and type contract for every SPL v5 project. It declares which models, classifiers, filesystem roots, web policies, shell command templates, host JS tools, MCP tools, and capability-audited dependencies a workflow is allowed to call.

**Deny by default:** Anything omitted from `spl.toml` / `catalog.toml` does not exist to the program—it is stripped from the Lark CFG during translation, rejected by the static checker before execution, and blocked again by the runtime adapters. Dependencies also receive **zero capabilities by default (pure computation only)** unless explicitly granted under `[dependencies.<name>.grant]`.

---

## Table of Contents

1. [How the Manifest Is Loaded & Enforced](#1-how-the-catalog-is-loaded--enforced)
2. [Minimal & Complete Examples](#2-minimal--complete-examples)
3. [Top-Level Fields](#3-top-level-fields)
4. [Type Shorthand Reference (`args` / `returns`)](#4-type-shorthand-reference-args--returns)
5. [Models (`[models]`)](#5-models-models)
6. [Decisions (`[decisions]`)](#6-decisions-decisions)
7. [Virtual Filesystem (`[fs]` / `[fs_roots]`)](#7-virtual-filesystem-fs--fs_roots)
8. [Web Search & Fetch (`[web]`)](#8-web-search--fetch-web)
9. [Environment Variable Allowlist (`[env]`)](#9-environment-variable-allowlist-env)
10. [Shell Profiles (`[shell]` / `[shell_profiles]`)](#10-shell-profiles-shell--shell_profiles)
11. [Host JS Tools (`[tools]` / `[js_tools]`)](#11-host-js-tools-tools--js_tools)
12. [External MCP Tools (`[mcp]` / `[mcp_tools]`)](#12-external-mcp-tools-mcp--mcp_tools)
13. [Packages, Dependencies, OpenAPI Imports & Capability Grants](#13-packages-dependencies-openapi-imports--capability-grants)
14. [Canonical Normalization, `catalog_sha256` & `lock_sha256`](#14-canonical-normalization--catalog_sha256)
15. [Programmatic Loading & Legacy JSON Support](#15-programmatic-loading--legacy-json-support)
16. [Common Errors & Troubleshooting](#16-common-errors--troubleshooting)

---

## 1. How the Catalog Is Loaded & Enforced

### CLI Discovery

All CLI commands (`translate`, `check`, `inspect`, `run`, `replay`) accept `-c` / `--catalog <file>`:

```bash
spl translate workflow.txt -c catalog.toml -o workflow.spl
spl inspect workflow.spl -c catalog.toml
spl run workflow.spl -c catalog.toml --mount workspace=.
```

If `-c` is omitted, the CLI searches in order:
1. `./spl.toml` in the current working directory.
2. `./catalog.toml` in the current working directory.
3. `./catalog.json` (legacy fallback if no `.toml` manifest exists).
4. An empty catalog (pure computation only — all effects disabled).

Run `spl init` to scaffold a starter `catalog.toml` and `workflow.txt`.

### Three-Layer Enforcement

| Stage | What `catalog.toml` Controls |
|---|---|
| **1. Translation (Lark CFG)** | `buildCatalogLarkGrammar(catalog)` removes disabled effect families from the grammar, locks allowed profile/root/tool/MCP names, enforces `strict_type_expr` on strict `model.ask` profiles, and locks valid parameter keys from `params_schema.properties` at token decode time. |
| **2. Static Checking (`checkSource`)** | Verifies every profile, root, and tool name is a compile-time string literal declared in the catalog, checks FS permissions, type-checks tool/shell arguments and return values, checks OpenAI strict JSON Schema rules for `model.ask<T>`, and emits the auditable capability list (`model:default`, `fs:workspace:read`, etc.). |
| **3. Runtime Execution (`HostRuntime`)** | Enforces permissions, byte/timeout limits, domain/SSRF rules, virtual root confinement, and runtime schema validation on all external payloads. Every trace records `catalog_sha256` for replay integrity. |

---

## 2. Minimal & Complete Examples

### Minimal `catalog.toml`

```toml
[models]
default = "gpt-5"

[decisions]
classifier_default = "gpt-4.1-mini"
```

### Complete `catalog.toml`

Every section is optional—include only what your workflow needs:

```toml
spec_version = "5"

# 1. Generative models (model.ask<T>)
[models]
default = "gpt-5"

[models.fast]
model = "gpt-4.1-mini"
max_output_tokens = 4096
temperature = 0
strict_schema = true
timeout_ms = 30000

[models.deep]
model = "gpt-5"
reasoning_effort = "high"
max_output_tokens = 16384
strict_schema = true

# 2. Logprob-calibrated classifiers (model.decide)
[decisions]
router = "gpt-4.1-mini"

[decisions.strict_judge]
model = "gpt-4.1"
top_logprobs = 20
temperature = 0
timeout_ms = 20000

# 3. Sandboxed virtual filesystem roots (fs.*)
[fs]
workspace = "read"
output = "readwrite"

[fs.reports]
permissions = ["write", "append", "exists"]
max_file_bytes = 2_097_152   # 2 MB (underscores allowed in TOML numbers)

# 4. Web search & SSRF-protected HTTP fetch (web.search / web.fetch)
[web.search]
enabled = true
max_results_cap = 10

[web.fetch]
enabled = true
allowed_methods = ["GET", "HEAD", "POST"]
allowed_domains = ["docs.rs", "*.example.com"]
denied_domains = ["internal.example.com"]
block_private_ips = true
max_redirects = 3
max_response_bytes = 524_288 # 512 KB
timeout_ms = 30_000          # 30s

# 4b. Optional environment variable allowlist (sys.env)
[env]
allow = ["API_USER", "API_PASSWORD"]

# 5. Named shell commands (shell.run)
[shell]
pwd = "pwd"

[shell.git_status]
cmd = "git status --porcelain -- ${path}"
cwd = "workspace"
args = { "path?" = "string" }
env_allowlist = ["GIT_AUTHOR_NAME"]
timeout_ms = 10_000
max_stdout_bytes = 65_536
max_stderr_bytes = 65_536

# 6. Host JavaScript/TypeScript tools (tool.<name>)
[tools.score_risk]
description = "Compute deterministic risk score for a transaction"
args = { amount_cents = "int", account_age_days = "int", "country?" = "string" }
returns = { score = "float", flagged = "bool" }
timeout_ms = 5_000

# 7. External MCP server tools (mcp.<server>.<tool>)
[mcp.crm.get_customer]
description = "Fetch customer tier and account age from CRM"
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }
timeout_ms = 10_000
```

---

## 3. Top-Level Fields

| Key | Type | Required | Default | Description |
|---|---|---|---|---|
| `spec_version` | string | No | `"5"` | Must be `"5"` if provided; any other value throws a validation error. |
| `models` | table | No | `{}` | Named generative model profiles for `model.ask<T>`. |
| `decisions` | table | No | `{}` | Named classifier profiles for `model.decide`. |
| `fs` / `fs_roots` | table | No | `{}` | Named virtual filesystem roots for `fs.*`. `fs_roots` takes precedence if both are present. |
| `web` | table | No | disabled | Policy for `web.search` and `web.fetch`. |
| `env` | table / `string[]` | No | *(unrestricted)* | Optional allowlist restricting `sys.env("KEY")` calls (`[env] allow = [...]`). |
| `shell` / `shell_profiles` | table | No | `{}` | Named argv-only shell templates for `shell.run`. `shell_profiles` takes precedence if both are present. |
| `tools` / `js_tools` | table | No | `{}` | Typed host JS tool signatures for `tool.<name>`. `js_tools` takes precedence if both are present. |
| `mcp` / `mcp_tools` | table | No | `{}` | Typed external MCP tool signatures for `mcp.<server>.<tool>`. `mcp_tools` takes precedence if both are present. |
| `package` | table | No | *(omitted)* | Package metadata (`name`, `version`, `spl_version = "5"`, optional `description`, `license`, `entry`). |
| `exports` | table | No | auto-discovered | Exported `.spl` module paths (`modules = ["src/stats.spl"]`). Defaults to `src/*.spl` or `*.spl`. |
| `dependencies` | table | No | `{}` | Path, Git, or sparse-registry dependencies with optional `[dependencies.<name>.grant]` capability attenuation. |
| `workflow` | table | No | *(omitted)* | Embedded `prompt`, `output`, `model`, `max_attempts`, `temperature`, and `[workflow.inputs]` for single-file `spl translate` / `spl run`. |

> **TOML Tip:** You can write nested tables either as inline tables (`args = { id = "string" }`) or as subtable headers (`[tools.my_tool.args]`), and you can use `_` separators in numbers (`1_048_576`) and `#` comments anywhere.

---

## 4. Type Shorthand Reference (`args` / `returns`)

Shell profiles, JS tools, and MCP tools accept compact SPL type shorthands in `args` and `returns` instead of verbose JSON Schema. All object shorthands compile to **closed** JSON Schemas (`additionalProperties: false`).

### Primitive & Composite Type Strings

| Shorthand | Canonical JSON Schema | SPL Type |
|---|---|---|
| `"null"` | `{ "type": "null" }` | `null` |
| `"bool"` or `"boolean"` | `{ "type": "boolean" }` | `bool` |
| `"int"` or `"integer"` | `{ "type": "integer" }` | `int` |
| `"float"` or `"number"` | `{ "type": "number" }` | `float` |
| `"string"` | `{ "type": "string" }` | `string` |
| `"json"` | `{}` | `json` |
| `"T?"` (e.g. `"string?"`) | `{ "anyOf": [<T>, { "type": "null" }] }` | `T?` |
| `"T \| null"` | `{ "anyOf": [<T>, { "type": "null" }] }` | `T?` |
| `"list<T>"` | `{ "type": "array", "items": <T> }` | `list<T>` |
| `"map<string, T>"` | `{ "type": "object", "additionalProperties": <T> }` | `map<string, T>` |
| `'"a" \| "b" \| "c"'` | `{ "type": "string", "enum": ["a", "b", "c"] }` | `"a" \| "b" \| "c"` |
| `'"a" \| "b" \| null'` | `{ "anyOf": [{ "type": "string", "enum": ["a", "b"] }, { "type": "null" }] }` | `("a" \| "b")?` |

> **TOML String-Union Tip:** Wrap string unions in single-quoted TOML literal strings (`'...'`) so you never need to escape inner double quotes:
> ```toml
> tier = '"free" | "pro" | "enterprise"'
> ```

### Object Tables & Optional Fields

Any TOML table (inline or subtable) without JSON Schema keywords defines a closed record. Suffix a key with `?` (quoted in TOML) to mark the field optional:

```toml
[tools.create_ticket.args]
title = "string"
priority = '"low" | "medium" | "high"'
"assignee?" = "string"        # optional property (omitted from JSON Schema `required`)
tags = "list<string>"

[tools.create_ticket.args.metadata]
source = "string"
retry_count = "int"
```

When omitted, `args` defaults to an empty closed object `{}` (`additionalProperties: false`).

### Raw JSON Schema Escape Hatch

You can also pass raw JSON Schema directly via `params_schema` / `result_schema` (or inside `args` / `returns` as a table containing standard JSON Schema keys such as `type`, `properties`, `items`, `additionalProperties`, `anyOf`, or `enum`).

---

## 5. Models (`[models]`)

Declares profiles callable via `model.ask<T>("profile", prompt, opts?)`.

### Shorthand Form

```toml
[models]
default = "gpt-5"
mini = "gpt-4.1-mini"
```

### Full Table Form

```toml
[models.analyst]
provider = "openai"
model = "gpt-5"
max_output_tokens = 8192
temperature = 0
reasoning_effort = "medium"
strict_schema = true
store = false
timeout_ms = 60_000
```

### Field Reference

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `model` | string | Yes | — | Provider model ID (e.g. `"gpt-5"`, `"gpt-4.1"`, `"gpt-4.1-mini"`). |
| `provider` | string | No | `"openai"` | Model provider identifier. |
| `max_output_tokens` | int | No | `16384` | Maximum output tokens passed to the OpenAI Responses API. If a response hits this limit, the runtime raises a catchable `MODEL_OUTPUT_TRUNCATED` error. |
| `temperature` | float | No | *(omitted)* | Sampling temperature. Omitted by default so reasoning models (`gpt-5`, `o3`, etc.) that reject `temperature` work cleanly. |
| `reasoning_effort` | string | No | *(omitted)* | Reasoning effort for OpenAI reasoning models: `"none"`, `"minimal"`, `"low"`, `"medium"`, or `"high"`. |
| `strict_schema` | bool | No | `true` | When `true`, `model.ask<T>` requires OpenAI strict JSON Schema types (closed records, lists, primitives, string unions, nullables — no `json` or `map<string, T>`). Also locks the Lark CFG to `strict_type_expr` for this profile. |
| `store` | bool | No | `false` | Passed explicitly to OpenAI Responses API (`store: false` by default). |
| `timeout_ms` | int | No | `60000` | Request timeout in milliseconds (applied by the OpenAI adapter when omitted). |

---

## 6. Decisions (`[decisions]`)

Declares classifier profiles callable via `model.decide("profile", prompt, ["opt1", "opt2", ...], opts?)`.

### Shorthand Form

```toml
[decisions]
classifier_default = "gpt-4.1-mini"
```

### Full Table Form

```toml
[decisions.router]
adapter = "openai_logprobs"
model = "gpt-4.1-mini"
top_logprobs = 20
temperature = 0
store = false
timeout_ms = 30_000
```

### Field Reference

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `model` | string | Yes | — | Chat completions model ID supporting token logprobs. |
| `adapter` | string | No | `"openai_logprobs"` | Decision adapter key in `HostRuntime`. |
| `top_logprobs` | int | No | `20` | Number of top candidate token logprobs requested for softmax probability calibration. |
| `temperature` | float | No | *(omitted)* | Optional sampling temperature passed to the classifier call. |
| `store` | bool | No | `false` | Passed explicitly to OpenAI Chat Completions (`store: false` by default). |
| `timeout_ms` | int | No | `30000` | Request timeout in milliseconds. |

---

## 7. Virtual Filesystem (`[fs]` / `[fs_roots]`)

Declares logical root names callable via `fs.read`, `fs.write`, `fs.append`, `fs.exists`, `fs.list`, `fs.stat`, and `fs.walk`.

SPL programs **never** reference host paths—each root must be bound to a host directory at runtime from the CLI (or via `fsRootMounts` in `HostRuntime`):
- `--mount <root>=<dir>` (repeatable — maps any named root, e.g. `--mount artifacts=./build`)
- `-w, --workspace <dir>` (shorthand for `--mount workspace=<dir>`)
- `--output <dir>` / `--out-dir <dir>` / `--out <dir>` (shorthand for `--mount output=<dir>`, or `out=<dir>` if the catalog declares `out`)

### Configuration Forms

```toml
# 1. String shorthands
[fs]
workspace = "read"          # or "ro" -> read, exists, list, stat (also enables walk)
output = "readwrite"        # or "rw" -> read, write, append, exists, list, stat (also enables walk)

# 2. Explicit permission array (uses default 1 MB max_file_bytes)
write_only = ["write"]
walker = ["walk", "read"]

# 3. Full table with custom byte limit
[fs.artifacts]
permissions = ["read", "write", "append", "exists", "list", "stat"]
max_file_bytes = 5_242_880  # 5 MB
```

### Permissions & Field Reference

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `permissions` | string or `string[]` | Yes (in table form) | — | `"read"` / `"ro"`, `"readwrite"` / `"rw"`, or an explicit array of permissions from: `"read"`, `"write"`, `"append"`, `"exists"`, `"list"`, `"stat"`, `"walk"`. |
| `max_file_bytes` | int | No | `1048576` (1 MB) | Maximum allowed byte size per file for `fs.read`, `fs.write`, and `fs.append` (`curBytes + addBytes`). Exceeding this raises a catchable `FS_LIMIT_EXCEEDED` error. |

### Permission Details

- **Shorthand expansion:**
  - `"read"` / `"ro"` expands to `["read", "exists", "list", "stat"]`.
  - `"readwrite"` / `"rw"` / `"write"` (top-level string shorthand) expands to `["read", "write", "append", "exists", "list", "stat"]`.
  - For a **strictly write-only** root, pass an array: `out = ["write"]` or `permissions = ["write", "append"]`.
- **`fs.walk` authorization:** `fs.walk(root, dir)` is allowed whenever the root grants `"walk"` **or** grants both `"list"` and `"stat"`. This means every `"read"` and `"readwrite"` root automatically supports `fs.walk` without changing existing `catalog_sha256` hashes.
- **Built-in path confinement:** Null bytes, `\`, absolute paths (`/etc/passwd`), Windows drive prefixes (`C:...`), `..` traversal, and symlinks resolving outside the mounted root directory are always rejected with `POLICY_DENIED`.

---

## 8. Web Search & Fetch (`[web]`)

Both `web.search` and `web.fetch` are **disabled by default**.

### Shorthand Form

```toml
[web]
search = true                              # enabled = true, max_results_cap = 5
# search = 10                              # enabled = true, max_results_cap = 10
fetch = ["docs.rs", "*.example.com"]       # GET/HEAD to listed domains, SSRF protection on
# fetch = []                               # disabled — blocks all web.fetch requests
# fetch = true                             # GET/HEAD to any public domain (allowed_domains = ["*"])
```

### Full Table Form

Both concise keys (`domains`, `methods`) and canonical keys (`allowed_domains`, `allowed_methods`) are accepted in `[web.fetch]`:

```toml
[web.search]
enabled = true
max_results_cap = 10

[web.fetch]
enabled = true
domains = ["api.example.com", "*.docs.org"]                          # alias: `allowed_domains`
methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]          # alias: `allowed_methods`
denied_domains = ["secret.docs.org"]
block_private_ips = true
max_redirects = 3
max_response_bytes = 5_242_880             # 5 MB (default: 512 KB)
timeout_ms = 30_000                        # request timeout in ms (default: 30000)
```

### Field Reference

#### `[web.search]`

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | bool | `false` (or `true` when `[web.search]` table is present) | Enables `web.search(query, opts?)`. |
| `max_results_cap` | int | `5` (when enabled) | Hard upper bound on results returned per call, even if the SPL program asks for more. |

#### `[web.fetch]`

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | bool | `false` (or `true` when `[web.fetch]` has non-empty `allowed_domains`) | Enables `web.fetch(url, opts?)` and `sys.http_req(...)`. |
| `allowed_methods` (alias: `methods`) | `string[]` | `["GET", "HEAD"]` | Permitted HTTP methods (`"GET"`, `"HEAD"`, `"POST"`, `"PUT"`, `"PATCH"`, `"DELETE"`). Request `body` is forwarded for `POST`, `PUT`, `PATCH`, and `DELETE`. |
| `allowed_domains` (alias: `domains`) | `string[]` | `[]` | Domain allowlist. Empty array `[]` blocks all requests (deny-by-default). Use `["*"]` to allow any public domain (subject to `denied_domains` and `block_private_ips`), or `"*.example.com"` to match `example.com` and any subdomain. |
| `denied_domains` | `string[]` | `[]` | Domain denylist checked **before** `allowed_domains` (supports same wildcard syntax). |
| `block_private_ips` | bool | `true` | Blocks requests (and redirect targets) whose DNS resolves to loopback (`127.0.0.0/8`, `::1`), RFC1918 private ranges (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254/16`, `fe80::/10`), CGNAT (`100.64/10`), ULA (`fc00::/7`), or multicast/reserved IPs. |
| `max_redirects` | int | `3` | Maximum HTTP redirects followed (each redirect target is re-validated against domain and SSRF policies; `Authorization`, `Proxy-Authorization`, and `Cookie` headers are stripped automatically on cross-origin redirects). |
| `max_response_bytes` | int | `524288` (512 KB) | Response body cap in bytes. Larger responses are cleanly truncated and return `truncated: true`. |
| `timeout_ms` | int | `30000` (30s) | Request timeout in milliseconds (enforced in the AST interpreter and transpiled TS/Python runtimes). |

#### Sending Custom Headers & Trace Redaction

`web.fetch(url, #{ method, headers, body })` accepts `headers` as an inline record (`#{ "Authorization": "Bearer ...", "Content-Type": "application/json" }`), a string-valued record variable, a `Map[Str, Str]`, or `null` (likewise `body` may be `Str` or `null`). Sensitive headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `X-Auth-Token`) are sent live to the target host but redacted to `"[REDACTED]"` before writing `NormativeTrace` or WAL entries—allowing `spl replay --strict` to succeed offline without leaking credentials.

---

## 9. Environment Variable Allowlist (`[env]`)

Optionally restrict which environment variables a program may read via `sys.env("KEY")`:

```toml
[env]
allow = ["SABRE_EPR", "SABRE_PASSWORD"]
```

- When `[env]` is present, literal keys not listed in `allow` fail statically with `E_CAPABILITY_DENIED` (and dynamic keys not in `allow` raise a catchable `POLICY_DENIED` at runtime and in transpiled TS/Python).
- Allowed literal keys appear in `spl inspect` capabilities as `env:<KEY>`.
- Dependencies receive an empty `env` allowlist when the host declares `[env]` unless explicitly granted a subset under `[dependencies.<name>.grant.env]`.

---

## 10. Shell Profiles (`[shell]` / `[shell_profiles]`)

Declares named shell commands callable via `shell.run("profile", args)`.

Each profile runs inside the platform shell (`powershell.exe -NoProfile -NonInteractive -Command ...` on Windows, `/bin/sh -c ...` on macOS/Linux, or any custom shell via `shell = "bash"` / `"pwsh"` / `"cmd"`). Any `${param}` placeholder in the command is automatically shell-quoted for the active shell so untrusted arguments cannot break out or inject commands, and optional omitted/`null` arguments are cleanly dropped.

### String Shorthand (`[shell]`)

For zero-arg commands running in `workspace`:

```toml
[shell]
pwd = "pwd"
git_status = "git status --porcelain"
```

### Table Form (`[shell.<name>]`)

```toml
[shell.git_status]
cmd = "git status --porcelain -- ${path}"   # or `command = "..."`
cwd = "workspace"
# shell = "powershell"                      # optional override: "powershell", "pwsh", "cmd", "bash", "/bin/sh"
args = { "path?" = "string" }
env_allowlist = ["GIT_AUTHOR_NAME"]
timeout_ms = 10_000
max_stdout_bytes = 65_536
max_stderr_bytes = 65_536
```

*(Legacy array syntax `cmd = ["git", "status", "--", "${path}"]` is still accepted and normalized into a command string.)*

### Field Reference

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `cmd` / `command` | string (or `string[]`) | Yes (or string shorthand under `[shell]`) | — | Shell command template executed in the profile's shell. Supports `${param}` placeholders. |
| `shell` | string | No | `powershell.exe` (Windows) / `/bin/sh` (Unix) | Explicit shell executable (`"powershell"`, `"pwsh"`, `"cmd"`, `"bash"`, `"/bin/zsh"`, etc.). |
| `cwd` / `cwd_root` | string | No | `"workspace"` | Name of a virtual FS root mounted via `--workspace` / `--mount` to use as the working directory. |
| `args` / `params_schema` | table | No | `{}` (empty closed object) | Parameter contract validated at compile time, locked in the Lark CFG, and checked at runtime. |
| `env_allowlist` | `string[]` | No | `[]` | Additional environment variable names copied from `process.env` into the child process. Minimal OS vars (`PATH`, plus `PATHEXT`/`SystemRoot`/`ComSpec`/`TEMP`/`TMP` on Windows) are provided automatically; secrets like `OPENAI_API_KEY` are never exposed unless allowlisted. |
| `timeout_ms` | int | No | `10000` | Maximum execution time in milliseconds before the process is killed. |
| `max_stdout_bytes` | int | No | `65536` (64 KB) | Maximum stdout bytes captured (excess sets `truncated: true`). |
| `max_stderr_bytes` | int | No | `65536` (64 KB) | Maximum stderr bytes captured (excess sets `truncated: true`). |

**Return value in SPL:** Always `{ exit_code: int, stdout: string, stderr: string, truncated: bool }`. Non-zero exit codes are returned normally (not thrown) so workflows can branch on `exit_code`.

---

## 11. Host JS Tools (`[tools]` / `[js_tools]`)

Declares typed host JavaScript/TypeScript functions callable via `tool.<name>(args)`.

### Configuration

```toml
[tools.score_risk]
description = "Score refund risk from transaction amount and account age"
args = { amount_cents = "int", account_age_days = "int" }
returns = { score = "float", flagged = "bool" }
timeout_ms = 5_000

# Subtable style for complex tools
[tools.normalize_address]
timeout_ms = 3_000

[tools.normalize_address.args]
street = "string"
city = "string"
"postal_code?" = "string"

[tools.normalize_address.returns]
formatted = "string"
valid = "bool"
```

### Field Reference

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `args` / `params_schema` | table / schema | No | `{}` (empty closed object) | Input argument schema (keys are locked in the Lark CFG). |
| `returns` / `result_schema` | string / table / schema | No | `{}` (empty closed object) | Return type schema enforced statically and validated at runtime (violations raise `TOOL_SCHEMA_ERROR`). |
| `timeout_ms` | int | No | `10000` | Execution timeout in milliseconds. |
| `description` | string | No | *(omitted)* | Optional human-readable description (included in catalog metadata). |

### Runtime Wiring

Bind implementations at runtime via `--js-tools ./my_tools.mjs` (or `jsTools` in `HostRuntime`):

```js
// my_tools.mjs
export function score_risk({ amount_cents, account_age_days }) {
  const score = Number(amount_cents) / Math.max(1, Number(account_age_days) * 100);
  return { score: Math.min(1, score), flagged: score > 0.7 };
}
```

> **Note:** SPL `int` values arrive as JavaScript `BigInt`. Handlers may return either `number` or `BigInt` for `int` return fields.

---

## 12. External MCP Tools (`[mcp]` / `[mcp_tools]`)

Declares typed tools exposed by external Model Context Protocol servers, callable via `mcp.<server>.<tool>(args)`.

SPL deliberately separates **tool type signatures** (`catalog.toml`, hashed into `catalog_sha256`) from **server transport & credentials** (`mcp_servers.json`, passed via `--mcp-config`) so rotating tokens or switching staging/production endpoints never invalidates verified `.spl` programs or replay digests.

### Configuration

```toml
[mcp.github.get_issue]
description = "Read a GitHub issue by number"
args = { owner = "string", repo = "string", issue_number = "int" }
returns = { title = "string", state = '"open" | "closed"', body = "string?" }
timeout_ms = 15_000

[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }
```

### Field Reference

Identical to `[tools.<name>]`:

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `args` / `params_schema` | table / schema | No | `{}` (empty closed object) | Input argument schema (keys are locked in the Lark CFG). |
| `returns` / `result_schema` | string / table / schema | No | `{}` (empty closed object) | Return type schema enforced statically and validated at runtime. |
| `timeout_ms` | int | No | `10000` | RPC timeout in milliseconds. |
| `description` | string | No | *(omitted)* | Optional human-readable description. |

### Runtime Wiring

Pass server commands/URLs separately via `--mcp-config mcp_servers.json` (or `--mcp-module ./bridge.mjs`):

```bash
spl run triage.spl -c catalog.toml --mcp-config mcp_servers.json
```

---

## 13. Packages, Dependencies, OpenAPI Imports & Capability Grants

A unified `spl.toml` adds package metadata, module exports, embedded workflow prompts, and capability-audited dependencies alongside the Signature Catalog:

```toml
[package]
name = "invoice_pipeline"
version = "0.1.0"
spl_version = "5"
description = "Extract and validate invoices"

[exports]
modules = ["src/pipeline.spl"]

[workflow]
output = "src/pipeline.spl"
prompt = "Extract invoice totals and clamp scores using math_utils."

[workflow.inputs]
document = "Invoice #1042: $50 USD"

[models]
fast = "gpt-4.1-mini"

[fs]
workspace = "read"

[dependencies]
# Pure by default (0 capabilities)
math_utils = { path = "../math_utils" }
text_clean = { version = "1.2.3", registry = "./registry" }
helper = { git = "https://github.com/org/spl-helper.git", tag = "v1.0.0" }

# Explicit attenuated grant with profile remapping
[dependencies.summarizer]
path = "../summarizer"

[dependencies.summarizer.grant.models]
extractor = "fast"               # remaps dep's "extractor" -> host's "fast"

[dependencies.summarizer.grant.fs]
workspace = "read"               # must be a subset of host's [fs].workspace

[dependencies.summarizer.grant.web]
search = 5                       # capped to host's max_results_cap
fetch = ["docs.rs"]              # must match host's allowed_domains (inherits host methods)

# OpenAPI-generated REST API package (created & auto-wired via `spl import ./spec.yml`)
[dependencies.sabre_flight_search]
path = "./packages/sabre_flight_search"

[dependencies.sabre_flight_search.grant.web.fetch]
domains = ["api.cert.platform.sabre.com", "api.platform.sabre.com"]  # alias: `allowed_domains`
methods = ["POST"]               # alias: `allowed_methods`; strict subset of host's [web.fetch].methods

[dependencies.sabre_flight_search.grant.env]
allow = ["SABRE_EPR"]            # optional subset of host's [env].allow
```

- **Works in both `spl.toml` and `catalog.toml`:** A `catalog.toml` created by `spl init` accepts `[dependencies]` and `[dependencies.<name>.grant.*]` identically to `spl.toml` (auto-discovery prefers `spl.toml` → `catalog.toml` → `catalog.json`; only `spl publish` requires a `[package]` section).
- **Default pure:** Any dependency without a `.grant` table receives an empty `SignatureCatalog` and fails static checking (`spl audit` / `spl install` / `spl check`) if it attempts any effect.
- **Strict attenuation:** Every granted model, decision, FS root/permission, web search cap, web fetch domain & method, env var, shell profile, JS tool, or MCP tool must be a strict subset of the host catalog. Transitive dependencies are attenuated against their parent's attenuated catalog.
- **`pub` visibility & OpenAPI imports:** Only `pub fn`, `pub async fn`, and `pub type` symbols can be imported via `use <pkg>::{ ... };`. Non-`pub` symbols raise `E_PRIVATE_SYMBOL`. Running `spl import <spec.yml|spec.json|url> --name <pkg>` generates a complete SPL package (`spl.toml` + `src/<pkg>.spl`)—supporting array query parameters (`explode: true` and `explode: false`), single-element `allOf` aliases, and multi-line YAML descriptions—and automatically wires `[web.fetch]`, `[dependencies.<pkg>]`, `[dependencies.<pkg>.grant.web.fetch]`, and `spl.lock`.

---

## 14. Canonical Normalization, `catalog_sha256` & `lock_sha256`

Whether you write concise shorthand TOML (`[fs]`, `[shell]`, `[tools]`, `[mcp]`, `args`, `returns`) or verbose canonical form (`[fs_roots]`, `[shell_profiles]`, `[js_tools]`, `[mcp_tools]`, `params_schema`, `result_schema`), `validateSignatureCatalog` deterministically normalizes the catalog into the exact same canonical `SignatureCatalog` object before computing `catalog_sha256`:

```ts
catalog_sha256 = sha256(canonicalJsonStringify(normalizedCatalog))
```

This means:
- Comments, key order, whitespace, TOML formatting choices, and non-capability sections (`[package]`, `[exports]`, `[workflow]`, `[dependencies]`) **never** change `catalog_sha256`.
- Shorthand and equivalent canonical definitions produce the **exact same** `catalog_sha256`.
- Any change to permissions, model IDs, byte/timeout limits, domain policies, or tool schemas immediately changes `catalog_sha256` so audits and replay checks detect drift.
- Resolved dependency trees are pinned separately in canonical `spl.lock`, and `lock_sha256` is recorded on `NormativeTrace` whenever dependencies are linked.

Inspect a program's `catalog_sha256`, `lock_sha256`, and resolved capabilities anytime:

```bash
spl inspect workflow.spl -c spl.toml
spl audit
```

---

## 15. Programmatic Loading & Legacy JSON Support

From TypeScript / Node.js (`spl-lang-v5`):

```ts
import * as fs from "node:fs";
import {
  auditAndLinkProject,
  buildSplTarget,
  parseCatalogToml,
  parseCatalogText,
  parsePackageManifestText,
  validateSignatureCatalog,
} from "spl-lang-v5";

// Parse a full spl.toml manifest (package, exports, dependencies, catalog, workflow)
const manifest = parsePackageManifestText(fs.readFileSync("spl.toml", "utf8"), "spl.toml");

// Audit dependencies, link `use` imports, and check source
const linked = await auditAndLinkProject(fs.readFileSync("src/app.spl", "utf8"), ".", manifest);

// Transpile to TypeScript or Python
await buildSplTarget(".", "ts", "./dist/ts");
await buildSplTarget(".", "py", "./dist/py");

// Or parse just a Signature Catalog
const catalog = parseCatalogToml(fs.readFileSync("catalog.toml", "utf8"));
const autoCatalog = parseCatalogText(fs.readFileSync(filePath, "utf8"), filePath);
const inlineCatalog = validateSignatureCatalog({
  models: { default: "gpt-5" },
  fs: { workspace: "read" },
});
```

Legacy `.json` catalog files remain supported when explicitly passed via `-c catalog.json` or when `./catalog.json` exists without a `./spl.toml` or `./catalog.toml`.

---

## 16. Common Errors & Troubleshooting

| Error | Cause | Fix |
|---|---|---|
| `TOML parse error at L:C: Expected '=' after key` | Unquoted `?` in an optional key like `path? = "string"`. | Quote keys containing `?`: `"path?" = "string"`. |
| `TOML parse error at L:C: Duplicate table header` | Defining `[models]` twice in the same file. | Merge keys under one `[models]` table, or use distinct subtables `[models.default]` and `[models.fast]`. |
| `TOML parse error at L:C: Cannot extend inline table` | Defining `[web]` with `fetch = { ... }` and later adding `[web.fetch]`. | Pick either inline table syntax or `[web.fetch]` subtable syntax, not both. |
| `E_UNKNOWN_CAPABILITY` | SPL calls a model/decision/fs/shell/tool name not declared in `spl.toml` / `catalog.toml` (or ungranted to a dependency). | Add the entry to the manifest (or grant it under `[dependencies.<name>.grant]`). |
| `E_CAPABILITY_DENIED` | SPL calls `fs.write`/`fs.walk` without permission, or `sys.env("KEY")` not in `[env].allow`. | Grant the needed permission in `[fs]` or add the variable to `[env] allow = [...]`. |
| `Capability grant error for '<dep>'` | `[dependencies.<dep>.grant]` tries to grant a model/root/permission/domain/method/env var the host catalog does not have. | Declare the capability on the host catalog first, or narrow the dependency grant. |
| `E_PRIVATE_SYMBOL` | `use pkg::sym;` imports a function or type not marked `pub` in the dependency. | Mark the symbol `pub fn` / `pub async fn` / `pub type` in the library package. |
| `E_UNRESOLVED_IMPORT` | Running `checkSource` directly on a file with `use` declarations without a project manifest. | Run with `spl.toml` (`spl check` / `spl run`) or call `auditAndLinkProject(...)`. |
| `E_SCHEMA_NOT_STRICT` | `model.ask[Json]`, `model.ask[Map[Str, T]]`, or optional record fields (`field?: T`) used with a `strict_schema = true` profile. | Use closed records with nullable `field: T?`, or set `strict_schema = false` on that model profile. |
| `POLICY_DENIED: Shell profile cwd_root 'workspace' is not mounted` | A shell profile ran without `--mount workspace=<dir>`. | Pass `--mount workspace=.` (or the target directory) to `spl run`. |
| `POLICY_DENIED: Unknown or unmounted fs root` | An `fs.*` call referenced a root declared in `spl.toml` that wasn't mounted. | Pass `--mount <root>=<dir>` to `spl run`. |
