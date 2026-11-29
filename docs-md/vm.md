# SPL Virtual Machine (`spl-vm`)

**A standalone, native Rust virtual machine with everything an agent needs built in—mapped to typed effect and built-in opcodes, sandboxed by capability, and strictly replayable.**

Instead of gluing together an LLM loop with ad-hoc Python/JS tool wrappers, `spl-vm` executes compiled `SPLB 6` bytecode directly as a single native binary. Control flow stays deterministic inside the VM, while every external interaction—model calls, filesystem access, web requests, shell commands, MCP servers, and custom tools—runs through explicit, policy-enforced effect opcodes.

---

## Two-Stage Execution Model

Running an SPL workflow is split cleanly into two stages separated by a hard **determinism and trust boundary**:

```text
Stage 1: Compile (Build Time)
  Natural Language (.txt) or SPL Source (.spl) + catalog.json
     │  Lark CFG Constrained Decoding + Static Type & Capability Checker
     ▼
  Canonical Bytecode (.splb / SPLB 6)
  (human-readable, SHA-256 addressed, embeds CATALOG hash & CAPS manifest)

═══════════════ VERIFICATION & CAPABILITY BOUNDARY ═══════════════

Stage 2: Execute (Run Time on spl-vm)
  spl-vm run workflow.splb -c catalog.json --mount workspace=. --mount output=./out
     │  1. Static 4-phase bytecode verifier (syntax, CATALOG, CAPS, CFG/types)
     │  2. Deterministic stack VM + built-in Rust effect runtime
     ▼
  Live effect & log stream (stderr) + Canonical Trace JSON (stdout) + Atomic State
```

1. **Stage 1 — Compile input text to bytecode:** Translate plain-English instructions (or compile `.spl` source) against a `catalog.json` into canonical UTF-8 `SPLB 6` bytecode. The output is a self-contained, git-diffable artifact pinned to the exact SHA-256 of the catalog and listing every capability it can ever touch in its `CAPS` header.
2. **Stage 2 — Run bytecode on `spl-vm` with explicit capabilities:** Pass the `.splb` artifact to the native `spl-vm` binary together with the authorized catalog, mounted directories, and server configs. You can compile once, audit the artifact with `spl-vm inspect` / `spl-vm verify`, and run it repeatedly without re-invoking a compiler or Node.js runtime.

---

## Built-In Agent Runtime (Effect & Built-In Opcodes)

Everything an agent needs is a first-class VM instruction—no host SDK boilerplate required.

### Effect Opcodes (`EFF_*`)

All external I/O and model calls map directly to dedicated async effect opcodes implemented natively inside `spl-vm`:

| SPL Namespace | Bytecode Opcode | What It Does | Native Runtime Implementation |
|---|---|---|---|
| `model.ask<T>(...)` | `EFF_ASK` | Open-ended text or strict structured extraction into `T` | Built-in OpenAI Responses API client (`reqwest` + `rustls`), strict JSON Schema validation at the boundary |
| `model.decide(...)` | `EFF_DECIDE` | Closed-set classification with optional `min_confidence` | Logprobs softmax over candidate options with deterministic tie-breaking and full score vectors in trace |
| `web.search(...)` | `EFF_WEB_SEARCH` | Scoped web search returning typed `{ title, url, snippet }` results | Built-in OpenAI web search integration with `max_results_cap` enforcement |
| `web.fetch(...)` | `EFF_WEB_FETCH` | HTTP/HTTPS requests returning status, headers, and bounded body | Hardened HTTP client with domain allow/deny rules, manual redirect checks, DNS pinning, and SSRF private-IP blocking |
| `fs.<op>(...)` | `EFF_FS` | `read`, `write`, `append`, `exists`, `list`, `stat` on virtual roots | Capability-based OS directory handles (`cap-std`) resistant to path traversal, symlinks, junctions, and TOCTOU escapes |
| `shell.run(...)` | `EFF_SHELL` | Execute named, preconfigured CLI commands | Direct `argv`-only process spawn (never `/bin/sh -c` or `cmd.exe /c`), allowlisted env, bounded pipes, full process-tree kill on timeout |
| `mcp.<server>.<tool>(...)` | `EFF_MCP_TOOL` | Call any tool exposed by an MCP server | Standards-compliant MCP client supporting both **stdio** and **Streamable HTTP / SSE** transports with lazy session lifecycle |
| `tool.<name>(...)` | `EFF_JS_TOOL` | Call custom local tool handlers (`.mjs` or any executable) | External newline-delimited JSON-RPC 2.0 stdio worker bridge with timeout isolation and output schema validation |

### Built-In Opcodes (`CALL_BUILTIN`)

Deterministic data manipulation and diagnostics are compiled to `CALL_BUILTIN` and never create external effect records:

- **General & Logging:** `len(x)`, `log(val, ...)` (eagerly prints formatted progress/debug messages to `stderr` without affecting replay or trace effects)
- **Strings (Unicode code-point semantics):** `str.slice`, `str.split`, `str.join`, `str.trim`, `str.lower`, `str.upper`, `str.contains`, `str.starts_with`, `str.ends_with`, `str.replace`
- **Lists (value-semantic CoW):** `list.push`, `list.slice`, `list.concat`, `list.contains`
- **Maps (canonical sorted keys):** `map.has`, `map.get`, `map.set`, `map.delete`, `map.keys`, `map.values`
- **Math (checked `i64` & finite `f64`):** `math.abs_i`, `math.abs_f`, `math.min_i`, `math.max_i`, `math.min_f`, `math.max_f`, `math.floor`, `math.ceil`, `math.round`
- **JSON:** `json.stringify` (canonical sorted-key JSON), `json.parse` (raises catchable `JSON_PARSE_ERROR`)

---

## Every Capability Is Configurable and Restricted

`spl-vm` follows **default-deny, capability-based security**. Anything not declared in `catalog.json`—and anything not explicitly mounted or configured at runtime—is rejected.

```json
{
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
      "cmd": ["git", "status", "--porcelain", "--", "${path}"],
      "cwd": "workspace",
      "args": { "path?": "string" }
    }
  }
}
```

How restrictions are enforced at every layer:

- **Static `CATALOG` & `CAPS` verification before PC `0000`:** Every `.splb` file embeds `CATALOG <sha256>` and a bijective `CAPS [...]` manifest (e.g. `["fs:output:write","fs:workspace:list","fs:workspace:read","model:default"]`). If the catalog hash mismatches, a capability is unauthorized, or a required filesystem root isn't mounted via `--mount`, `spl-vm` refuses to start.
- **Filesystem isolation (`cap-std`):** Each `--mount <root>=<dir>` opens a single OS directory handle at startup. Virtual paths reject `..`, backslashes, drive prefixes, NTFS alternate data streams (`:`), reserved Windows device names, and any symlink/junction escaping the root. File sizes are capped by `max_file_bytes`.
- **Zero shell injection:** `shell.run` only runs predeclared profiles with explicit `argv` templates and an explicit `env_allowlist`. Timeouts terminate the entire child process tree (Unix process groups / Windows Job Objects).
- **Network & SSRF hardening:** `web.fetch` enforces method and domain allow/deny lists, resolves DNS up front, pins the validated socket IP against DNS rebinding, blocks private/loopback/link-local/metadata IPs on every redirect hop, and caps response bytes.
- **Strict schema validation at every boundary:** Outputs from `model.ask`, `mcp.*`, and `tool.*` are treated as untrusted data and validated against compiled JSON Schemas and static SPL types before entering the VM stack.
- **Deterministic resource budgets:** Every run enforces logical limits on `max_steps`, `max_call_depth`, `max_operand_stack`, `max_memory_bytes`, `max_state_bytes`, `max_effects_total`, and per-kind `max_effects_by_kind`.

---

## Implemented in Rust, Compiles to a Native Binary

The VM lives in `./vm` as both a reusable Rust crate (`spl_vm`) and a standalone executable (`spl-vm`):

- **Zero runtime dependencies:** Compiles to a single native binary (`spl-vm` / `spl-vm.exe`) that executes `.splb` files directly—no Node.js, Python, or external interpreter needed at run time (unless you opt into `--js-tools` for JS tool handlers).
- **Mandatory static bytecode verifier:** Because `SPLB 6` includes a deduplicated `TYPES` pool and typed function/local signatures, `spl-vm` abstract-interprets the full CFG before running instruction `0000`—verifying stack heights, types, definite local initialization, flow-sensitive null narrowing, balanced `TRY_PUSH`/`TRY_POP` handlers, and pure `STATE` initializers without needing SPL source code.
- **Pure value semantics with Copy-on-Write:** Lists, maps, and records are backed by `Arc` with `Arc::make_mut`, giving strict no-aliasing value isolation with minimal copying overhead.
- **Cross-platform determinism:** Checked 64-bit signed integer arithmetic, finite IEEE-754 `f64` with `-0.0 -> +0.0` normalization and ECMAScript shortest round-trip formatting (`ryu-js`), Unicode scalar value string indexing and map key ordering, and deterministic step/memory accounting.
- **Clear separation of errors vs. traps:** Recoverable external failures (`FS_NOT_FOUND`, `POLICY_DENIED`, `MODEL_SCHEMA_ERROR`, `TOOL_ERROR`, `SHELL_ERROR`, etc.) can be caught with `try / catch`, whereas VM safety invariants (`LIMIT_EXCEEDED`, `NUM_OVERFLOW`, `DIV_BY_ZERO`, `FLOAT_NON_FINITE`, `INDEX_OUT_OF_BOUNDS`, `REPLAY_DIVERGENCE`) are **uncatchable traps** that immediately halt execution and roll back durable state.

---

## Live Observability, Durable State & Strict Replay

- **Eager execution visibility (`stderr`):** During execution, `spl-vm` eagerly prints each effect with its arguments right before dispatch and flushes every `log(...)` call immediately to `stderr` (suppressible with `-q` / `--quiet`), while keeping `stdout` reserved for clean canonical trace JSON:
  ```text
  [log] Scanning src directory...
  [effect #0] fs workspace:list {"op":"list","path":"src","root":"workspace"}
  [effect #1] fs workspace:read {"op":"read","path":"src/vm.ts","root":"workspace"}
  [effect #2] model.ask default {"input":{"path":"src/vm.ts","source":"import ... (+14210 chars)"},"prompt":"Perform a security review..."}
  ```
- **Transactional durable `state`:** Persistent `state` variables are staged in memory and written atomically via temp-file + `fsync` + rename (`--commit-state` or `--save-state`) **only** when `main()` completes cleanly. Any trap rolls state back completely.
- **Append-only WAL & offline strict replay:** Passing `--wal run.wal.jsonl` durably syncs every completed effect before continuing so crashed workflows resume without repeating completed calls. Passing `--trace trace.json --strict` replays an entire run offline with **zero** API or I/O calls, trapping with `REPLAY_DIVERGENCE` on any argument or control-flow mismatch.

---

## Building and Using `spl-vm`

### Build the Native Binary

```bash
cargo build --release --manifest-path vm/Cargo.toml
# Binary at: ./vm/target/release/spl-vm (or spl-vm.exe on Windows)
```

### Two-Stage Workflow Example

**Stage 1 — Compile prose + catalog to `SPLB 6` bytecode:**

```bash
spl translate examples/security_review.txt \
  -c examples/security_review.catalog.json \
  --emit-source examples/tmp/security_review.spl \
  -o examples/tmp/security_review.splb
```

**Inspect & statically verify before running (no execution, 0 side effects):**

```bash
spl-vm inspect examples/tmp/security_review.splb
spl-vm verify examples/tmp/security_review.splb \
  -c examples/security_review.catalog.json \
  --mount workspace=. --mount output=examples/tmp
```

**Stage 2 — Execute on `spl-vm` with explicit capabilities:**

```bash
spl-vm run examples/tmp/security_review.splb \
  -c examples/security_review.catalog.json \
  --mount workspace=. \
  --mount output=examples/tmp \
  --trace-out examples/tmp/trace.json
```

**Verify deterministic replay offline (0 API calls):**

```bash
spl-vm replay examples/tmp/security_review.splb \
  --trace examples/tmp/trace.json \
  --strict
```

### CLI Commands Reference

| Command | Purpose |
|---|---|
| `spl-vm run <file.splb>` | Verify and execute bytecode with `-c`, `--mount`, `--mcp-config`, `--js-tools`, `--tools-worker`, `-i`/`--arg`, `-s`/`--commit-state`, `--wal`, `--limits`, `--trace-out`, `--result-only`, `-q` |
| `spl-vm run --envelope <file\|->` | Machine-to-machine JSON Run Envelope mode (also used automatically by `spl run --vm rust`) |
| `spl-vm verify <file.splb>` | Run the full 4-phase static bytecode verifier and capability authorization check without executing |
| `spl-vm inspect <file.splb>` | Print bytecode SHA-256, catalog digest, `CAPS` manifest, inputs, state, function signatures, and optional `--disasm` |
| `spl-vm replay <file.splb>` | Offline `--strict` trace verification or live `--wal` crash recovery |

---

## Further Reading

- **Normative VM Engineering Specification:** [`VM-SPEC.md`](../VM-SPEC.md)
- **SPL Language Specification:** [`SPEC.md`](../SPEC.md)
- **Project Overview:** [`landing-page.md`](./landing-page.md)
