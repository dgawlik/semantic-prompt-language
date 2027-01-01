# `std/openapi` — Pure SPL v6 OpenAPI 3.0.x Parser & Validator (JSON & YAML)

A zero-JS-dependency, 100% `[pure]` SPL v6 library package for parsing and validating **OpenAPI 3.0.x** specifications from either **JSON** or **YAML** (built on [std/yaml](../yaml/README.md)). Runs identically on both ESM JS and native WasmGC (`--target wasm-gc`).

## Features

- **Unified JSON & YAML Input**:
  - `parse(raw)` — auto-detects JSON or YAML 1.2
  - `parse_json(raw)` — explicit JSON entrypoint
  - `parse_yaml(raw)` — explicit YAML entrypoint
- **Complete OpenAPI 3.0 Core Model**:
  - `OpenApiDoc`, `OpenApiInfo`, `OpenApiServer`, `OpenApiTag`
  - `OpenApiPathItem`, `OpenApiOperation`, `HttpMethod` (`GET`, `PUT`, `POST`, `DELETE`, `OPTIONS`, `Head`, `Patch`, `Trace`)
  - `OpenApiParameter` & `ParamLocation` (`query`, `header`, `path`, `cookie`), `OpenApiRequestBody`, `OpenApiResponse`, `MediaTypeEntry`
  - Recursive `OpenApiSchema` (`$ref`, `type`, `format`, `nullable`, `enum`, `required`, `properties`, `items`, `allOf`, `oneOf`, `anyOf`)
  - `OpenApiComponents` (`schemas`, `securitySchemes`)
- **Validation & Query Utilities**:
  - Validates OpenAPI `3.0.x` version, required `info` / `paths` / `responses`, leading `/` on paths, and `required: true` on `path` parameters with structured `OpenApiError { code, path, message }`.
  - `list_endpoints(doc)`, `find_operation(doc, path, method)`, and `resolve_schema_ref(doc, "#/components/schemas/...")`.

## Usage

Add `openapi` to your package's `spl.toml`:

```toml
[dependencies]
openapi = { path = "../../std/openapi" }
```

Import and parse JSON or YAML OpenAPI 3.0 specs:

```spl
import openapi::{OpenApiDoc, HttpMethod, parse, list_endpoints, find_operation, resolve_schema_ref};
```

## Verification

```bash
spl check std/openapi --all-tests
spl check std/openapi --target wasm-gc --all-tests
spl audit std/openapi
```
