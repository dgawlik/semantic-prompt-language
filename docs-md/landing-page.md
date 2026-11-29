# Semantic Prompt Language (SPL v5)

**Deterministic · Natural Language · Replayable Workflows for Node.js**

SPL converts plain-English workflows into minimal, human-readable bytecode executed on a deterministic stack VM. **The VM—not the LLM—owns control flow.** Model calls are pushed down to explicit, schema-validated leaf effects, so every compiled workflow is auditable, sandboxed, and strictly replayable.

`[Try Interactive Translator](/docs#translator)` · `[Read Documentation](/docs)` · `[View on GitHub](https://github.com/dgawlik/semantic-prompt-language)`

---

## Why SPL?

Traditional agent loops let an LLM improvise branching, retries, and tool calls on every run. Small prompt drifts silently alter execution paths, hide permissions, and make bugs impossible to reproduce.

| | Traditional Agent Loop | Semantic Prompt Language (SPL v5) |
|---|---|---|
| **Control flow** | Model decides next step at runtime | Stack VM executes compiled bytecode deterministically |
| **Model outputs** | Often steer execution or shell commands | Untrusted data validated against strict JSON Schemas at the boundary |
| **Permissions** | Ambient access to all registered tools | Static `CAPS` manifest + SHA-256 `CATALOG` hash verified before PC `0000` |
| **Reproducibility** | Non-deterministic; hard to debug | Byte-identical `SPLB 5` compilation & strict offline trace replay |
| **Failure & state** | Partial side effects on crashes | Transactional `state` (atomic commit on exit, rollback on trap) + WAL recovery |

---

## How It Works

```text
Natural Language + catalog.json
   │  OpenAI Lark CFG Constrained Decoding + Bounded Compile-Repair Loop
   ▼
Typed SPL v5 Source  ──►  Static Type & Capability Checker
   │  ═══════════════ DETERMINISM BOUNDARY ═══════════════
   ▼
Canonical UTF-8 Stack Bytecode (.splb / SPLB 5)
   │  Deterministic Stack VM (Logical Limits + Sandboxed Effects + WAL)
   ▼
Result + Atomic Durable State Commit + Replayable Normative Trace
```

1. **Describe the workflow in prose + `catalog.json`:** Write what the workflow should do in natural language alongside a compact `catalog.json` declaring permitted models, folders, web domains, shell profiles, JS tools, and MCP servers.
2. **Constrained decoding via Lark CFG:** OpenAI's `llguidance` engine enforces SPL's Context-Free Grammar token-by-token, guaranteeing syntactically valid code—never arbitrary JavaScript or `eval()`.
3. **Static typechecking, capability verification & canonical bytecode:** The compiler checks strict types (`int`/`float`, nullability narrowing, exhaustive `switch`, pure state initializers) and catalog permissions. If any check fails, structured diagnostics feed back into a bounded compile-repair loop. Once valid, it emits byte-identical UTF-8 textual stack bytecode (`SPLB 5`) checksummed with SHA-256.
4. **Deterministic VM execution & offline replay:** The stack VM verifies the catalog digest and `CAPS` manifest at load time, enforces deterministic step/memory/effect limits, validates every external effect payload at runtime, commits `state` atomically on clean exit, and records every effect outcome for crash recovery or zero-API-call strict replay.

---

## From Prose to Bytecode in 30 Seconds

**1. Write plain-English instructions (`ticket.txt`):**
```text
Take a refund ticket input (id: int, text: string) and keep a persistent counter approved_count starting at 0.
Use classifier_default to classify the ticket as "approve" or "reject" with min_confidence 0.8.
- If below 0.8 (null), return "manual_review".
- If "approve", increment approved_count and ask default to write a brief 1-sentence approval reply.
- If "reject", return "rejected".
```

**2. Declare permissions in a minimal `catalog.json`:**
```json
{
  "models": { "default": "gpt-6-luna" },
  "decisions": { "classifier_default": "gpt-4.1-mini" }
}
```

**3. Compile, audit, run, and strictly replay from the CLI:**
```bash
# Compile natural language -> checksummed SPLB 5 bytecode (streams live colorized SPL)
spl translate ticket.txt -c catalog.json -o ticket.splb

# Audit SHA-256, exact capabilities (CAPS), inputs, and durable state before running
spl inspect ticket.splb

# Execute on the deterministic VM with transactional state & trace recording
spl run ticket.splb -c catalog.json -i ticket_inputs.json -s state.json --commit-state --trace-out trace.json

# Verify byte-identical execution offline (0 API calls; traps on REPLAY_DIVERGENCE)
spl replay ticket.splb --trace trace.json --strict
```

---

## Core Features

- **Virtual-root filesystem sandboxing:** Workflows only see explicitly mounted virtual roots (`--mount workspace=./src`). Path traversal (`..`, absolute paths) and symlink escapes are blocked unconditionally.
- **Leaf Decision & Generation APIs:**
  - `model.decide`: Closed-set judgment backed by logprob-scored softmax classification, optional `min_confidence` thresholds, and full probability vectors recorded in the trace.
  - `model.ask<T>`: Plain text or strict JSON-Schema-constrained output validated against `T` at the VM boundary.
- **Multi-step compilation & checksummed artifacts:** Compile once into human-readable, canonical `SPLB 5` bytecode (`CATALOG <sha256>`, `CAPS [...]`) and run it repeatedly across environments—every artifact is content-addressed by SHA-256.
- **Restricted capabilities by default:** Everything omitted from `catalog.json` is denied:
  - **Shell profiles (`shell.run`):** Named `argv`-only templates executed via `execFile` (`shell: false`)—zero shell interpolation, zero command injection.
  - **Network (`web.fetch` / `web.search`):** Domain allowlists, method restrictions, redirect/byte caps, and always-on SSRF private-IP blocking.
  - **Custom JS tools (`tool.<name>`):** Plug in typed `.mjs` handlers (`--js-tools`) with deep-cloned args and strict output schema validation.
  - **External MCP servers (`mcp.<server>.<tool>`):** Connect to both **stdio** (`command`/`args`) and **HTTP/SSE** (`url`/`headers`) MCP servers via standard `--mcp-config mcp_servers.json`.
- **Transactional durable state & WAL crash recovery:** Persistent `state` variables commit atomically only on normal exit and roll back completely on any trap. Append-only WAL logs (`--wal`) let crashed runs resume right where they left off.
- **Deterministic replay & logical limits:** Recorded runs replay offline with zero live calls and hard-trap with uncatchable `REPLAY_DIVERGENCE` on any mismatch. Integer budgets (`max_steps`, `max_call_depth`, `max_memory_bytes`, effect caps) and checked `i64` / finite `f64` math prevent runaway loops and NaN/overflow bugs.
- **First-class developer ergonomics:** Live syntax-colored streaming during `spl translate`, typed `--arg key=value` CLI inputs, `spl inspect --disasm`, and an installable VS Code extension for `.spl` and `.splb` syntax highlighting.

---

## Security & Trust Model

SPL separates **recoverable external failures** from **uncatchable VM invariants**:

- **Catchable inside SPL (`try / catch`):** Network errors, `POLICY_DENIED`, `FS_NOT_FOUND`, `MODEL_SCHEMA_ERROR`, `MODEL_OUTPUT_TRUNCATED`, and `TOOL_ERROR`—allowing workflows to retry or degrade gracefully.
- **Uncatchable VM traps:** `LIMIT_EXCEEDED`, `NUM_OVERFLOW`, `DIV_BY_ZERO`, `FLOAT_NON_FINITE`, `SHIFT_OUT_OF_RANGE`, `INDEX_OUT_OF_BOUNDS`, and `REPLAY_DIVERGENCE`. Generated code can never swallow a budget cap or bypass replay integrity.

---

## Built For

- **Automated triage & routing:** Combine deterministic business rules and host risk scorers with calibrated `model.decide` confidence thresholds and human-review fallbacks.
- **Strict document & invoice extraction:** Extract typed records with bounded `try`/`catch` retries and compute totals with checked 64-bit integer arithmetic inside the VM.
- **Auditable code & security reviews:** Mount a read-only `workspace` root, inspect files with `fs.list`/`fs.read`, aggregate findings across files, and write reports to an isolated `output` root.
- **Hybrid tool & MCP pipelines:** Orchestrate GitHub/CRM MCP servers, local JS tools, and argv-safe shell profiles with a single auditable capability manifest and full replay traces.

---

## Quick Start

```bash
git clone https://github.com/dgawlik/semantic-prompt-language.git
cd semantic-prompt-language
npm install && npm run build
npm link

# Scaffold a starter catalog.json and workflow.txt
spl init

# Optional: install VS Code syntax highlighting for .spl & .splb
npm run install:vscode
```

- **Full Specification:** [`SPEC.md`](../SPEC.md)
- **CLI & Configuration Guide:** [`README.md`](../README.md)
- **Interactive Translator & Docs:** [`/docs`](/docs)
