# `examples/agent` Specification — Simple Multi-Tool AI Agent (SPL v6)

> **Package**: `examples/agent` (`kind = "app"`, name `simple_agent`)  
> **Dependencies**: `openai = { path = "../../std/openai" }`  
> **Target Backends**: ESM JavaScript & native WasmGC (`--target wasm-gc`)  
> **Inferred Effects**: `env` (credentials/model), `net` (OpenAI API calls), `clock` (`get_time_ms` tool), `io` (`main()` output)

---

## 1. Purpose

Demonstrates how to build a sound, auditable, multi-tool AI agent in SPL v6 using `std/openai`:
1. **Typed Tool Definitions (`openai::tool_for[Args]`)**: Auto-generates OpenAI `strict: true` JSON Schemas directly from SPL structs (`CalcArgs`, `SaveNoteArgs`, `GetNoteArgs`, `TimeArgs`) with zero manual JSON Schema boilerplate.
2. **Sound Tool Dispatch (`openai::parse_tool_args[Args]`)**: Validates and decodes model tool-call JSON into concrete SPL structs with safe checked arithmetic (no division-by-zero traps).
3. **Agent Tool Loop (`openai::run_chat_tools`)**: Executes multi-turn tool calls up to a configurable round cap (`max_rounds = 6`).
4. **Structured Output Summary (`openai::chat_as[AgentReport]`)**: Converts the final answer into a typed `AgentReport { summary: string, confidence: number, follow_up: Option[string] }` using OpenAI Structured Outputs.
5. **Dual Execution Mode in `main()`**:
   - When `OPENAI_API_KEY` is set: uses `openai::client_from_env()` (optional `OPENAI_MODEL`, default `"gpt-4o-mini"`) to run live against OpenAI (or any OpenAI-compatible server via `OPENAI_BASE_URL`).
   - When `OPENAI_API_KEY` is unset: runs an offline simulated demo using `with_effects { net: { request: ... }, clock: { now_ms: ... } }` so `spl run examples/agent` always works immediately out-of-the-box.

---

## 2. Module Layout

```text
examples/agent/
├── SPEC.md
├── SPRINTS.md
├── README.md
├── spl.toml
└── src/
    ├── tools.spl   # Tool argument structs, AgentMemory, tool_definitions(), dispatch_tool()
    ├── agent.spl   # AgentReport, AgentOutcome, run_agent(), summarize_report()
    └── main.spl    # main() (live + offline demo fallback) & embedded unit tests
```
