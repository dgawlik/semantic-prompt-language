# Simple Multi-Tool AI Agent (`examples/agent`)

A runnable SPL v6 agent package built on `std/openai`, demonstrating:

- **Typed tool definitions** (`openai::tool_for[Args]`) that derive OpenAI `strict: true` JSON Schemas directly from SPL structs (`CalcArgs`, `SaveNoteArgs`, `GetNoteArgs`, `TimeArgs`)
- **Sound tool decoding & safe math** (`openai::parse_tool_args[Args]`, checked arithmetic)
- **Multi-turn tool loop** (`openai::run_chat_tools`) with in-memory notes and `clock.now_ms()`
- **Strict Structured Outputs** (`openai::chat_as[AgentReport]`) returning a statically typed SPL struct
- **Auditable, mockable effects** (`env`, `net`, `clock`, `io`) verified offline on both ESM JS and native WasmGC

## Usage

```bash
# Run immediately offline (falls back to a simulated multi-tool run when OPENAI_API_KEY is unset)
node dist/src/cli.js run examples/agent

# Run live against OpenAI (or any OpenAI-compatible server via OPENAI_BASE_URL)
$env:OPENAI_API_KEY = "sk-..."
node dist/src/cli.js run examples/agent

# Verify type safety, tests (ESM JS & WasmGC), and inferred effects
node dist/src/cli.js check examples/agent
node dist/src/cli.js check examples/agent --target wasm-gc
node dist/src/cli.js audit examples/agent
```
