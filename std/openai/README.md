# `std/openai` — Pure SPL v6 OpenAI Client (Requests, Tools & Decisions)

A pure SPL v6 client for OpenAI's **Chat Completions API (`/v1/chat/completions`)** (compatible with OpenAI, Azure OpenAI, OpenRouter, Ollama, vLLM, and LiteLLM) with **function-calling tools** and **structured decisions**. Powered by SPL's core `net` HTTP effect (`net.post`) with zero JS FFI dependencies; compiles & runs identically on both ESM JS and native WasmGC (`--target wasm-gc`).

## Features

- **Client Configuration**: `new_client`, `client_from_env` (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_ORG_ID`), `client_with_base_url`, `client_with_model`, `client_with_org`.
- **Requests (`chat_completion`, `ask`)**: Full `ChatRequest` / `ChatResponse`, typed `Role` (`System`, `User`, `Assistant`, `Tool`), `Usage` token metrics, `ResponseFormat` (`Text`, `JsonObject`, `JsonSchema`), and structured `OpenAiError { code, status, message }`.
- **Tools & Agentic Decision Loop (`run_with_tools`)**: `ToolSpec`, `ToolParam`, `ToolChoice` (`Auto`, `None`, `Required`, `Named`), `ToolCall`, and bounded multi-turn `run_with_tools` dispatching tool calls to SPL handlers and returning `AgentDecision::FinalAnswer` or `AgentDecision::MaxStepsReached` with full `ToolTraceStep` history.
- **Structured Decisions (`decide`)**: Automatically emits a strict OpenAI `json_schema` `response_format` enumerating allowed `DecisionOption` IDs, validates the returned choice against the allowed set, and returns `Decision { choice, rationale, confidence, raw_json, usage }`.

## Verification

```bash
spl check std/openai --all-tests
spl check std/openai --target wasm-gc --all-tests
spl audit std/openai
```
