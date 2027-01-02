# `std/openapi` Specification — OpenAPI 3.0.3 (SPL v6)

> **Package**: `std/openapi` (`kind = "lib"`, pure SPL core + mockable `net` HTTP client)  
> **Dependencies**: `yaml = { path = "../yaml" }`  
> **Target Backends**: ESM JavaScript & native WasmGC (`--target wasm-gc`)  
> **Standard**: OpenAPI Specification 3.0.3 (OAS 3.0.x)

---

## 1. Goals, Architecture & Effect Boundary

1. **Pure Core (Zero Effects)**: Document model, YAML/JSON parsing & serialization, RFC 6901 local `$ref` resolution, Thompson NFA regex engine, OpenAPI `format` validators, runtime payload schema validator, OpenAPI 3.0.3 spec linter/validator, and code-first `schema_of[T]()` reflection are **100% pure (zero effects)**.
2. **Mockable `net` Client**: The HTTP client module (`src/client.spl`) uses SPL's built-in `net.request(...)` effect, automatically lowered to async and locally mockable via `with_effects { net: { request: ... } }`.
3. **100% Type Soundness**:
   - Reference Objects modeled via `RefOr[T]` (`Ref(string) | Inline(T)`), enforcing OpenAPI 3.0.3 §4.7.23's no-siblings rule by construction.
   - `x-*` vendor extensions preserved losslessly in `extensions: Map[string, YamlValue]`; unknown non-`x-*` properties rejected strictly on parse.
   - Finite `number` safety preserved end-to-end; ReDoS-proof $O(m \cdot n)$ Thompson NFA regex matching; cycle-safe `$ref` resolution and `schema_of[T]()`.

---

## 2. Compiler Reflection Prerequisite (Non-Breaking Polish)

To make `schema_of[T]()` 100% statically typed on both JS and WasmGC without casts:
- Type `FieldInfo.type` as `TypeInfo` (was `Object`), `TypeInfo.typeArgs` as `Array[TypeInfo]`, and `TypeInfo.variants` as `Array[VariantInfo]` (`{ name: string, payloadKind: string, tupleTypes: Array[TypeInfo], fields: Array[FieldInfo] }`) in `src/checker.ts`.
- Populate `typeArgs: Object.freeze([...members])` on `makeUnionDesc` and normalize `tupleTypes: []` / `fields: []` on `VariantDescriptor`s in `src/runtime.ts`.
- Box nested `TypeDescriptor` objects as `HOST_KIND_TYPEINFO` in `src/wasm_runtime.ts` (`jsToWasm`) using a non-enumerable `SPL_TYPE_DESC` marker symbol so `TypeInfo` traversal works identically on WasmGC and JS.

---

## 3. OpenAPI 3.0.3 Data Model (`src/model.spl`)

### 3.1 Core Enums & Error Types

```spl
pub enum RefOr[T] {
  Ref(string),
  Inline(T),
}

pub enum AdditionalProperties {
  Bool(boolean),
  Schema(RefOr[Schema]),
}

pub enum ValidationSeverity {
  Error,
  Warning,
}

pub enum ValidationMode {
  Default,
  Request,
  Response,
}

pub struct OpenApiError {
  code: string,
  message: string,
  path: string,
}

pub struct ValidationIssue {
  severity: ValidationSeverity,
  code: string,
  message: string,
  path: string,
}
```

### 3.2 Document Objects

All extensible OpenAPI 3.0.3 objects include `extensions: Map[string, YamlValue]` for lossless `x-*` round-trips:

- **`OpenApiDoc`**: `openapi: string`, `info: Info`, `servers: Array[Server]`, `paths: Map[string, PathItem]`, `components: Option[Components]`, `security: Array[Map[string, Array[string]]]`, `tags: Array[Tag]`, `external_docs: Option[ExternalDocs]`, `extensions`
- **`Info`**: `title`, `version`, `description: Option[string]`, `terms_of_service: Option[string]`, `contact: Option[Contact]`, `license: Option[License]`, `extensions`
- **`Server`** & **`ServerVariable`**: `url`, `description`, `variables: Map[string, ServerVariable]` (`default_val`, `enum_vals`, `description`, `extensions`)
- **`PathItem`**: `ref_path: Option[string]`, `summary`, `description`, `get`, `put`, `post`, `delete`, `options`, `head`, `patch`, `trace: Option[Operation]`, `servers`, `parameters: Array[RefOr[Parameter]]`, `extensions`
- **`Operation`**: `tags`, `summary`, `description`, `external_docs`, `operation_id: Option[string]`, `parameters: Array[RefOr[Parameter]]`, `request_body: Option[RefOr[RequestBody]]`, `responses: Map[string, RefOr[Response]]`, `deprecated: boolean`, `security: Option[Array[Map[string, Array[string]]]]`, `servers`, `extensions`
- **`Parameter`**: `name`, `location` (serialized as `"in"`: `"query" | "header" | "path" | "cookie"`), `description`, `required: boolean`, `deprecated: boolean`, `allow_empty_value: boolean`, `style`, `explode: Option[boolean]`, `schema: Option[RefOr[Schema]]`, `example: Option[YamlValue]`, `extensions`
- **`RequestBody`**: `description`, `content: Map[string, MediaType]`, `required: boolean`, `extensions`
- **`Response`**: `description`, `headers: Map[string, RefOr[Header]]`, `content: Map[string, MediaType]`, `extensions`
- **`Header`**: `description`, `required: boolean`, `deprecated: boolean`, `schema: Option[RefOr[Schema]]`, `example: Option[YamlValue]`, `extensions`
- **`MediaType`**: `schema: Option[RefOr[Schema]]`, `example: Option[YamlValue]`, `extensions`
- **`Discriminator`**: `property_name: string`, `mapping: Map[string, string]`
- **`Schema`** (OAS 3.0.3 JSON Schema subset):
  - `schema_type: Option[string]` (`"null" | "boolean" | "object" | "array" | "number" | "string" | "integer"`)
  - `format`, `title`, `description`, `default_val: Option[YamlValue]`, `example: Option[YamlValue]`
  - `nullable: boolean`, `read_only: boolean`, `write_only: boolean`, `deprecated: boolean`
  - `enum_vals: Option[Array[YamlValue]]`
  - Numeric: `multiple_of`, `minimum`, `maximum: Option[number]`, `exclusive_minimum`, `exclusive_maximum: boolean`
  - String: `min_length`, `max_length: Option[number]`, `pattern: Option[string]`
  - Array: `items: Option[RefOr[Schema]]`, `min_items`, `max_items: Option[number]`, `unique_items: boolean`
  - Object: `properties: Map[string, RefOr[Schema]]`, `required: Array[string]`, `additional_properties: Option[AdditionalProperties]`, `min_properties`, `max_properties: Option[number]`
  - Composition: `all_of`, `one_of`, `any_of: Array[RefOr[Schema]]`, `not_schema: Option[RefOr[Schema]]`, `discriminator: Option[Discriminator]`
  - `extensions: Map[string, YamlValue]`
- **`Components`**: `schemas`, `responses`, `parameters`, `request_bodies`, `headers`, `security_schemes` (`Map[string, RefOr[...]]`), `extensions`
- **`SecurityScheme`**: `scheme_type` (`"apiKey" | "http" | "oauth2" | "openIdConnect"`), `description`, `name`, `location` (`"in"`), `scheme` (`"bearer" | "basic"`), `bearer_format`, `open_id_connect_url`, `extensions`

---

## 4. Codec Specification (`src/codec.spl`)

- `parse_yaml(src: string) -> Result[OpenApiDoc, OpenApiError]` — parses via `std/yaml`, decodes strictly into `OpenApiDoc`.
- `parse_json(src: string) -> Result[OpenApiDoc, OpenApiError]` — parses via built-in `json_parse` (strict JSON), converts to `YamlValue`, decodes strictly into `OpenApiDoc`.
- `parse(src: string) -> Result[OpenApiDoc, OpenApiError]` — trims leading whitespace; routes `{` to `parse_json` (falling back to `parse_yaml` if YAML flow syntax like unquoted keys/comments is used) and everything else to `parse_yaml`.
- `to_yaml(doc: OpenApiDoc) -> Result[string, OpenApiError]` — encodes to `YamlValue` (omitting empty/default optional fields cleanly while preserving all `x-*` extensions) and serializes via `std/yaml`.
- `to_json(doc: OpenApiDoc) -> Result[string, OpenApiError]` — encodes to `YamlValue` -> plain SPL value -> built-in `json_stringify`.
- **Strict Rules**:
  - `openapi` must match `3.0.<digits>` (rejects Swagger `2.0` and OpenAPI `3.1.x` with `UnsupportedVersion`).
  - Reference Objects (`{ "$ref": "..." }`) with any sibling key fail with `RefHasSiblings`.
  - Any unknown key NOT starting with `"x-"` fails with `UnknownField` (including JSONPath).
  - Keys starting with `"x-"` are preserved verbatim in `.extensions`.

---

## 5. `$ref` Resolution (`src/ref.spl`)

- Supports local JSON Pointers (`#/...`) per RFC 6901 (`~1` -> `/`, `~0` -> `~` in exact order).
- External `$ref`s (not starting with `"#/"`) return `Err("ExternalRefUnsupported")`.
- Typed resolvers: `resolve_schema`, `resolve_response`, `resolve_parameter`, `resolve_request_body`, `resolve_header`, `resolve_security_scheme`.
- **Cycle protection**: Tracks visited `$ref` targets along an alias chain (`A -> B -> A` fails with `CyclicRef`); structural recursive schemas (`Node.properties.next -> #/components/schemas/Node`) resolve cleanly at each step without failing.

---

## 6. Pure-SPL Regex (`src/regex.spl`), Format (`src/format.spl`) & Schema Validation (`src/schema_val.spl`)

### 6.1 Thompson NFA Regex Engine (`regex_match(pattern, input) -> Result[boolean, OpenApiError]`)
- Linear-time $O(m \cdot n)$ simulation (guaranteed ReDoS-proof).
- Supports: `^`, `$`, `.`, character classes `[abc]`, ranges `[a-z]`, negated `[^...]`, shorthand classes `\d`/`\D`/`\w`/`\W`/`\s`/`\S`, escapes, groups `(...)` and `(?:...)`, alternation `|`, quantifiers `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}` (capped expansion limit to prevent OOM).
- Unanchored by default per ECMA-262 / JSON Schema.

### 6.2 Standard OpenAPI 3.0 `format` Validators
- Numeric: `int32` ($[-2^{31}, 2^{31}-1]$), `int64` (integer within safe finite range), `float`, `double`.
- String: `email`, `uuid` (8-4-4-4-12 hex), `date` (`YYYY-MM-DD` with calendar month/day/leap-year check), `date-time` (RFC 3339 with `T`/`t`/` ` and `Z` or `±HH:MM`), `uri` (`scheme://...` or `scheme:...`), `ipv4` (4 octets `0..255`, no leading zeros), `hostname`, `byte` (valid Base64).

### 6.3 Runtime Payload Schema Validation (`validate_value`, `validate_value_with_mode`)
- Resolves `$ref`s on demand (with max recursion depth `64`).
- Validates: `nullable`, `type` (`null`, `boolean`, `integer`, `number`, `string`, `array`, `object`), `enum`, `minimum`/`maximum` + `exclusiveMinimum`/`exclusiveMaximum`, `multipleOf` (epsilon-safe), `minLength`/`maxLength`, `pattern`, `format`, `items`, `minItems`/`maxItems`, `uniqueItems`, `properties`, `required`, `additionalProperties` (`Bool` or `Schema`), `minProperties`/`maxProperties`, `allOf`, `oneOf` (exact count == 1), `anyOf` (count >= 1), `not`, `discriminator`, and `readOnly`/`writeOnly` awareness under `ValidationMode::Request` / `ValidationMode::Response`.
- Also accepts any SPL `Object` via `validate_spl_value(doc, schema, val: Object)` (converting via `yaml::to_yaml_value`).

---

## 7. OpenAPI 3.0.3 Spec Validator (`src/spec_val.spl`)

`validate(doc: OpenApiDoc) -> Array[ValidationIssue]` checks:
1. `openapi` version is valid `3.0.x`.
2. `info.title` and `info.version` are non-empty.
3. Every path key starts with `"/"`, has balanced non-empty `{param}` templates, no duplicate `{param}` in the same path, and no duplicate equivalent templates (`/users/{id}` vs `/users/{uid}`).
4. Every path `{var}` has a matching `in: "path"` parameter with `required: true` (declared on `PathItem` or every `Operation`).
5. Every `Parameter` has valid `in` (`query`/`header`/`path`/`cookie`), unique `(name, in)` within its scope, and `required: true` whenever `in == "path"`.
6. Every `Operation.operationId` is globally unique.
7. Every `Operation.responses` is non-empty with valid status keys (`"default"`, `100`..`599`, or `1XX`..`5XX`).
8. Every local `$ref` resolves to an existing component of the matching section and has no direct alias cycle (`A -> B -> A`). External `$ref`s produce a `Warning`.
9. Schema sanity checks: valid `type`, `exclusiveMinimum`/`exclusiveMaximum` require `minimum`/`maximum`, `min <= max` for numeric/length/items/properties bounds, `multipleOf > 0`, `array` schema has `items` (warning/error), valid `pattern` regex syntax, valid `SecurityScheme` required fields per `type`.

---

## 8. Code-First SPL Reflection (`src/reflect.spl`)

- `schema_of[T]() -> Schema` — converts any SPL type `T` via `meta[T]()` into an OpenAPI 3.0 `Schema`:
  - `string` → `type: "string"`, `number` → `type: "number"`, `bigint` → `type: "integer", format: "int64"`, `boolean` → `type: "boolean"`, `Null` → `nullable: true`
  - `Option[U]` → schema of `U` with `nullable: true`
  - `Array[U]` → `type: "array", items: schema(U)`
  - `Set[U]` → `type: "array", items: schema(U), uniqueItems: true`
  - `Tuple (A, B, ...)` → `type: "array", minItems: N, maxItems: N`
  - `Map[string, V]` → `type: "object", additionalProperties: Schema(V)`
  - `Struct` / `Record` → `type: "object"`, `properties` for every field, `required` for all non-`Option` fields, `additionalProperties: false`
  - `Enum`:
    - Pure unit enum (`Red | Green | Blue`) → `type: "string", enum: ["Red", "Green", "Blue"]`
    - Tagged ADT enum → `oneOf` of externally-tagged variants (`"Unit"` string enum or single-property object `{ Variant: payload }`)
  - `Union (A | B)` → `anyOf: [schema(A), schema(B)]`
  - Recursive nominal types → self-reference emitted as `RefOr::Ref("#/components/schemas/<Name>")`!
- `register_type[T](doc: OpenApiDoc, name: string) -> RefOr[Schema]` — generates `schema_of[T]()`, stores it in `doc.components.schemas[name]`, and returns `RefOr::Ref("#/components/schemas/<name>")`.

---

## 9. Mockable `net` HTTP Client (`src/client.spl`)

```spl
pub enum AuthConfig {
  NoneAuth,
  Bearer(string),
  Basic { username: string, password: string },
  ApiKeyHeader { name: string, value: string },
  ApiKeyQuery { name: string, value: string },
}

pub struct ClientConfig {
  base_url: Option[string],
  server_vars: Map[string, string],
  default_headers: Map[string, string],
  auth: AuthConfig,
  validate_request: boolean,   // default: true
  validate_response: boolean,  // default: true
}

pub struct RequestInput {
  path_params: Map[string, string],
  query_params: Map[string, string],
  headers: Map[string, string],
  cookies: Map[string, string],
  body: Option[YamlValue],
}

pub struct ApiResponse[T] {
  status: number,
  headers: Array[{ name: string, value: string }],
  raw_body: string,
  data: T,
}
```

- `call_operation(doc, cfg, operation_id, req) -[net]-> Result[ApiResponse[YamlValue], OpenApiError]`
- `call_operation_as[T](doc, cfg, operation_id, req) -[net]-> Result[ApiResponse[T], OpenApiError]`
- `call_endpoint(doc, cfg, method, path_template, req) -[net]-> Result[ApiResponse[YamlValue], OpenApiError]`
- `call_endpoint_as[T](doc, cfg, method, path_template, req) -[net]-> Result[ApiResponse[T], OpenApiError]`
- Expands server URL variables, substitutes & percent-encodes `{path}` params, appends query params, injects auth (`Authorization: Bearer ...`, `Authorization: Basic <base64>`, API key header/query) & `Cookie` header, validates request parameters & JSON body against the spec when `validate_request == true`, invokes `net.request(...)`, matches response status (`exact` -> `2XX` range -> `default`), validates response JSON body against the spec when `validate_response == true`, and materializes into `T` for `*_as[T]`!
