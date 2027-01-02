# `std/openai` Implementation Sprints

Concentric evolutionary iterations implementing [SPEC.md](SPEC.md).

## Sprint 1: Package Scaffold, Core Types, OpenAI Strict Schema & SSE Parser
- [x] Create `std/openai/spl.toml` (`kind = "lib"`, `name = "openai"`, deps `yaml` + `openapi`)
- [x] Implement `std/openai/src/types.spl` (`OpenAiClient`, `OpenAiError`, `TokenUsage`, `StructuredResult[T]`, `client_new`, `client_with_base_url`, `client_from_env`)
- [x] Implement `std/openai/src/schema.spl` (`to_openai_strict_schema`, `strict_root_schema_for[T]` with nullable `anyOf` conversion & transparent non-object root wrapping)
- [x] Implement `std/openai/src/sse.spl` (`SseEvent`, pure-SPL `parse_sse`)

## Sprint 2: HTTP Transport, Error Parser & Bounded Retry Layer
- [x] Implement `std/openai/src/http.spl` (headers, auth/org/project/custom headers, OpenAI JSON error + `x-request-id` + `retry-after` parsing, configurable `max_retries` for 408/409/429/5xx & network errors)

## Sprint 3: Chat Completions, Multimodal Content, Structured Outputs & Tools
- [x] Implement `std/openai/src/chat.spl` (`ChatMessage`, `ContentPart`, `ToolDef`, `ToolCall`, `ToolChoice`, `ResponseFormat`, `tool_for[Args]`, `parse_tool_args[Args]`, `chat_create`, `chat_text`, `chat_as[T]`, `run_chat_tools`)

## Sprint 4: Responses API, Embeddings, Models, Moderations & Public Facade
- [x] Implement `std/openai/src/responses.spl` (`ResponsesRequest`, `ResponsesResult`, `responses_create`, `respond_text`, `respond_as[T]`)
- [x] Implement `std/openai/src/endpoints.spl` (`embeddings_create`, `models_list`, `models_get`, `moderations_create`)
- [x] Wire `std/openai/src/lib.spl` facade & embedded unit tests
- [x] Verify `spl check std/openai`, `spl check std/openai --target wasm-gc`, and `spl audit std/openai`

## Sprint 5: Stress Testing & Cross-Backend Verification (JS + WasmGC)
- [x] Write comprehensive stress test suite (`test/std_openai.test.ts`) covering both ESM JS and native WasmGC
- [x] Stress test Chat Completions, multimodal inputs, Structured Outputs (struct + non-object root wrapping + refusal + truncation), typed tool calling & multi-round tool loop, Responses API, Embeddings, Models, Moderations, retries & error parsing, `client_from_env`, and SSE parsing
- [x] Run all live repository tests, `spl check std/openai` (JS + WasmGC), and `spl audit std/openai`
