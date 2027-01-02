# `std/openai` Specification (SPL v6)

> **Package**: `std/openai` (`kind = "lib"`, pure SPL + mockable `net` & `env` effects)  
> **Dependencies**: `yaml = { path = "../yaml" }`, `openapi = { path = "../openapi" }`  
> **Target Backends**: ESM JavaScript & native WasmGC (`--target wasm-gc`)  
> **Compatibility**: OpenAI REST API (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/models`, `/v1/moderations`) & OpenAI-compatible servers (Ollama, vLLM, OpenRouter, Groq, Azure, LiteLLM)

---

## 1. Design Principles & Effect Hygiene

1. **Zero FFI & Cross-Backend Parity**: 100% pure SPL running identically on ESM JS and native WasmGC.
2. **Minimal, Explicit Effects**:
   - `types`, `schema`, `sse`, `client_new`, `tool_for[Args]`, `parse_tool_args[Args]` → **`[pure]`**
   - `client_from_env()` → **`[env]`** only
   - API calls (`chat_create`, `chat_as[T]`, `run_chat_tools`, `responses_create`, `respond_as[T]`, `embeddings_create`, `models_list`, `models_get`, `moderations_create`) → **`[net]`** only (locally mockable via `with_effects { net: { request: ... } }`)
3. **100% Sound Structured Outputs**: Auto-derives OpenAI `strict: true` JSON Schemas from any SPL type `T` via `openapi::schema_of[T]()`, transparently wraps non-object root types in `{"value": T}`, detects model refusals (`ModelRefusal`) and length truncation (`OutputTruncated`), and validates responses back into sound SPL `T` via `yaml::from_yaml_value[T]` / `materialize[T]`.

---

## 2. Configuration & Error Model (`src/types.spl`)

```spl
pub struct OpenAiClient {
  api_key: string,
  base_url: string,                // default: "https://api.openai.com/v1"
  organization: Option[string],    // sends OpenAI-Organization header
  project: Option[string],         // sends OpenAI-Project header
  extra_headers: Map[string, string],
  max_retries: number,             // default: 0; retries 408/409/429/5xx & network errors when > 0
}

pub struct OpenAiError {
  status: number,                  // HTTP status code (0 for client/network/parse errors)
  error_type: string,              // OpenAI error.type or local category
  code: string,                    // OpenAI error.code or local code (ModelRefusal, MissingApiKey, etc.)
  param: Option[string],           // OpenAI error.param
  message: string,
  request_id: Option[string],      // from x-request-id response header
  retryable: boolean,              // true for 408, 409, 429, 500, 502, 503, 504, NetworkError
  retry_after_secs: Option[number],// parsed from Retry-After header when numeric
}

pub struct TokenUsage {
  prompt_tokens: number,
  completion_tokens: number,
  total_tokens: number,
}
```

Constructors:
- `client_new(api_key: string) -> OpenAiClient` (`[pure]`)
- `client_with_base_url(base_url: string, api_key: string) -> OpenAiClient` (`[pure]`; omits `Authorization` header when `api_key == ""` for keyless local servers)
- `client_from_env() -[env]-> Result[OpenAiClient, OpenAiError]` (reads `OPENAI_API_KEY`, optional `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`; fails with `MissingApiKey` if `OPENAI_API_KEY` is absent or blank)

---

## 3. OpenAI Strict JSON Schema Conversion (`src/schema.spl`)

OpenAI's Structured Outputs (`strict: true`) requires JSON Schema rules stricter than OpenAPI 3.0:
- Every object schema sets `"additionalProperties": false` and lists **all** keys from `"properties"` in `"required"`.
- Every `nullable: true` field (`Option[U]`) converts to `{ "anyOf": [strict_schema(U), { "type": "null" }] }` (stripping OpenAPI 3.0's `nullable`).
- Root schema must have `"type": "object"`:
  - `strict_root_schema_for[T]() -> (boolean, YamlValue)` returns `(false, schema)` for non-nullable struct/record types, or `(true, { type: "object", properties: { value: inner }, required: ["value"], additionalProperties: false })` for non-object roots (arrays, enums, unions, primitives), transparently unwrapped on deserialization.

---

## 4. Chat Completions, Multimodal Content, Structured Outputs & Tools (`src/chat.spl`)

### 4.1 Messages & Multimodal Parts
- `ContentPart`: `Text(string)` | `ImageUrl { url: string, detail: Option[string] }`
- `MessageContent`: `Text(string)` | `Parts(Array[ContentPart])`
- `ToolCall { id: string, name: string, arguments: string }`
- `ChatMessage`: `role` (`"system" | "developer" | "user" | "assistant" | "tool"`), `content: Option[MessageContent]`, `name: Option[string]`, `tool_call_id: Option[string]`, `tool_calls: Array[ToolCall]`, `refusal: Option[string]`
- Constructors: `msg_system`, `msg_developer`, `msg_user`, `msg_user_parts`, `msg_assistant`, `msg_tool`, `part_text`, `part_image_url`.

### 4.2 Tools & Response Format
- `ToolDef { name: string, description: string, parameters: YamlValue, strict: boolean }`
- `tool_for[Args](name: string, description: string) -> ToolDef` — auto-generates OpenAI strict JSON Schema from SPL type `Args`!
- `parse_tool_args[Args](tc: ToolCall) -> Result[Args, OpenAiError]` — parses `tc.arguments` JSON and soundly materializes into `Args`!
- `ToolChoice`: `Auto`, `NoneChoice`, `Required`, `Function(string)`
- `ResponseFormat`: `Text`, `JsonObject`, `JsonSchema { name: string, description: Option[string], schema: YamlValue, strict: boolean }`

### 4.3 Chat API Functions
- `chat_create(client, req: ChatRequest) -[net]-> Result[ChatResponse, OpenAiError]`
- `chat_text(client, model, prompt) -[net]-> Result[string, OpenAiError]` (convenience single-turn helper)
- `chat_as[T](client, req: ChatRequest, schema_name: string) -[net]-> Result[StructuredResult[T], OpenAiError]` (sets `ResponseFormat::JsonSchema` with `strict_root_schema_for[T]()`, detects `ModelRefusal` & `OutputTruncated`, unwraps & materializes `T`)
- `run_chat_tools(client, req: ChatRequest, max_rounds: number, handler: (ToolCall) -> Result[string, string]) -[net]-> Result[ChatResponse, OpenAiError]` — loops while `choice.message.tool_calls.len() > 0` up to `max_rounds`, appending assistant + tool result messages; returns `Err("MaxToolRoundsExceeded")` if still requesting tools after `max_rounds`.

---

## 5. Responses API (`src/responses.spl`)

Supports OpenAI's modern `/v1/responses` endpoint:
- `ResponsesInput`: `Text(string)` | `Items(Array[YamlValue])`
- `ResponsesRequest`: `model`, `input`, `instructions: Option[string]`, `previous_response_id: Option[string]`, `temperature`, `top_p`, `max_output_tokens: Option[number]`, `tools: Array[ToolDef]`, `tool_choice: Option[ToolChoice]`, `text_format: Option[ResponseFormat]`, `store: Option[boolean]`, `metadata: Map[string, string]`
- `ResponseToolCall { id: string, call_id: string, name: string, arguments: string }`
- `ResponsesResult`: `id`, `model`, `status`, `output_text: string`, `refusal: Option[string]`, `tool_calls: Array[ResponseToolCall]`, `usage: Option[TokenUsage]`, `raw_output: Array[YamlValue]`
- Functions:
  - `responses_create(client, req) -[net]-> Result[ResponsesResult, OpenAiError]`
  - `respond_text(client, model, input) -[net]-> Result[string, OpenAiError]`
  - `respond_as[T](client, req, schema_name) -[net]-> Result[StructuredResult[T], OpenAiError]`

---

## 6. Companion Endpoints (`src/endpoints.spl`)

- **Embeddings (`/v1/embeddings`)**: `embeddings_create(client, req: EmbeddingRequest) -[net]-> Result[EmbeddingResponse, OpenAiError]` (supports single or batch string input, optional `dimensions` & `encoding_format`)
- **Models (`/v1/models`, `/v1/models/{id}`)**: `models_list(client) -[net]-> Result[Array[ModelInfo], OpenAiError]`, `models_get(client, model_id) -[net]-> Result[ModelInfo, OpenAiError]`
- **Moderations (`/v1/moderations`)**: `moderations_create(client, req: ModerationRequest) -[net]-> Result[ModerationResponse, OpenAiError]` (parses `flagged`, `categories: Map[string, boolean]`, `category_scores: Map[string, number]`)

---

## 7. Pure-SPL SSE Event Parser (`src/sse.spl`)

- `SseEvent { event: Option[string], data: string, id: Option[string], done: boolean }`
- `parse_sse(raw: string) -> Array[SseEvent]` — normalizes `\r\n`/`\r`, ignores `:` comment lines, joins multi-line `data:` fields with `\n`, strips single leading space after `:`, marks `data: [DONE]` with `done = true`.
