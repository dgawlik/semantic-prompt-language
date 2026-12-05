# Sabre Flight Search API v1 — SPL v5 Support Specification

**Status:** Implemented (v2 — OpenAPI-to-SPL Package Import + `web.fetch` Headers)  
**Target API:** [Sabre Mosaic Flight Search API v1](https://developer.sabre.com/rest-api/flightsearch-api/v1/index.html) (`POST /v1/offers/flightSearch`) + [Sabre OAuth Token Create API v2](https://developer.sabre.com/rest-api/oauth-token-create-rest-api/v2) (`POST /v2/auth/token`)  
**Applies to:** SPL v5 compiler, Lark CFG generator, static checker, package manager/linker, AST interpreter, replay engine, CLI, and TypeScript/Python transpilers.

---

## 1. Goals & Architecture

### Goals
Enable SPL v5 (`spl import`, `spl translate`, `spl check`, `spl run`, `spl replay --strict`, and `spl build --target ts|py`) to:
1. **Generate a standalone SPL package directly from an OpenAPI 3.0 specification** via the `spl` CLI (`spl import`), containing typed `pub type` data models and `pub async fn` client functions implemented in pure SPL over `web.fetch`.
2. **Import that generated SPL package from the project's catalog (`spl.toml` / `catalog.toml`)** using SPL's existing `[dependencies]` + capability grant mechanism so `spl translate` locks `use <pkg>::{ ... };` in the Lark CFG automatically.
3. **Ensure `web.fetch` reliably sends custom HTTP headers** (such as `Authorization`, `Content-Type`, `Accept`, and OpenAPI `in: header` parameters) across the interpreter, replay engine, and transpiled TypeScript/Python runtimes, with secret redaction in traces.

### Design Principles (Aligned with `NEW-LARK-SPEC.md`)
- **No new effect namespace:** Generated API clients are ordinary SPL packages calling `await web.fetch(...)`. They inherit SPL's existing capability auditing (`spl audit`), lockfile pinning (`spl.lock`), offline replay (`spl replay --strict`), and dual TS/Python transpilation (`spl build --target ts|py`) with zero bespoke host adapters.
- **LL(1)-friendly Lark CFG:** Every grammar addition stays lookaround-free and deterministic under `llguidance` token masking.
- **TS/Python semantic intersection:** Every language and stdlib addition maps 1:1 to TypeScript and Python 3.10+ with zero external runtime dependencies.
- **Deny-by-default security & secret-free traces:** External domains, HTTP methods, and timeouts remain catalog-governed; `Authorization` and other sensitive headers are never persisted in plaintext inside `NormativeTrace` or WAL files.

---

## 2. Target API Contract Summary

### 2.1 Environments & Endpoints
| Purpose | Method | Path | Hosts |
|---|---|---|---|
| OAuth2 Token Create (v2) | `POST` | `/v2/auth/token` | `api.cert.platform.sabre.com` (cert), `api.platform.sabre.com` (prod) |
| Flight Search (v1) | `POST` | `/v1/offers/flightSearch` | `api.cert.platform.sabre.com` (cert), `api.platform.sabre.com` (prod) |

### 2.2 Authentication (`POST /v2/auth/token`)
- **Headers:**
  - `Content-Type: application/x-www-form-urlencoded`
  - `Authorization: Basic Base64(Base64(V1:<user>:<group>:<domain>) + ":" + Base64(<password>))`
- **Body:** `grant_type=client_credentials`
- **Response:** `{ "access_token": "<ATK>", "expires_in": 604800, "token_type": "bearer" }` (7-day TTL).
- Subsequent API requests send `Authorization: Bearer <access_token>` and `Content-Type: application/json` via `web.fetch` headers.

### 2.3 Flight Search Request (`POST /v1/offers/flightSearch`)
Key characteristics that must be supported cleanly in SPL:
- **Required field:** `departureLocation` only.
- **Optional fields & nested optional objects:** `arrivalLocations`, `departureDateRange` (`fromDate` required, `toDate` optional), `lengthsOfStay` (`1..21`), `processingOptions` (`publicContentPointOfSaleCountry`, `returnLowestNonStopFare`, `returnMode`, `returnFullOffers`, `returnOffersPerLengthOfStay`, `returnVirtualInterlines`, `budget`), `sources` (`providers`, `distributionModels`, `excludeProviders`, `excludeDistributionModels`), `configuration` (`customerCode`).
- **Polymorphic `Location` shape:**
  - Single location (`Airport`, `City`, `Country`, `Region`, `Theme`): uses `locationCode: Str`.
  - List location (`AirportList`, `CityList`, `CountryList`): uses `locationCodes: List[Str]`.
- **String enums with spaces and hyphens:**
  - `locationFilter`: `"Limit To" | "Exclude"`
  - `returnMode`: `"Per Day" | "Per Month" | "Per Date Range"`
  - `Theme` codes: `"BEACH" | "CARIBBEAN" | "DISNEY" | "GAMBLING" | "HISTORIC" | "MOUNTAINS" | "NATIONAL-PARKS" | "OUTDOORS" | "ROMANTIC" | "SHOPPING" | "SKIING" | "THEME-PARK"`
- **Local dates:** `YYYY-MM-DD` strings spanning up to 330 days ahead.

### 2.4 Flight Search Response
- **Top-level:** `{ timestamp: Str, flights: List[Flight], journeys: List[Journey], offers: List[BaseOffer] }`.
- **Omitted optional fields:** Fields such as `hiddenStops`, `disclosureAirlineCode`, `originAirportCode`, `destinationAirportCode`, `commercialModel`, `exchangeRate`, `requestedTravelerIndex`, `paymentTimeLimit`, and `isNonStop` are omitted from JSON when absent (not sent as `null`).
- **Evolving / extra fields:** Provider-dependent fields (e.g., `commercialModel` on `source`, ancillary items under `offers[].items[]`) may appear without being declared in every schema version.
- **String-encoded decimal prices:** `totalPrice.amount` (`"122.99"`), `fareTotal.equivalentFare` (`"100.18"`), `fareTotal.taxAmount` (`"22.81"`), `exchangeRate` (`"1.00000"`).
- **Payload size:** Open-destination / 330-day inspirational searches can exceed the current `512 KB` default `max_response_bytes`.

---

## 3. Language & Type System Extensions

### 3.1 Optional Record Fields (`field?: T`)

#### Syntax (Lark CFG & Parser)
Update `field_type` in `grammar/spl_v5.lark` and `src/lark_grammar.ts`:
```lark
field_type: FIELD_IDENT "?"? ":" type_expr
```
*(Keep `strict_field_type` unchanged without `?` so `model.ask[T]` under `strict_schema = true` continues to require all fields in OpenAI Strict JSON Schema mode.)*

#### Static Semantics (`src/types.ts`, `src/checker.ts`)
- Extend `SplType` record fields to `{ name: string; type: SplType; optional?: boolean }`.
- **Field read type:** Reading `rec.field` on an optional field `field?: T` yields `T?` (null-safe via `??`, `?.`, or `if x != null`).
- **Record literal construction:** A record literal `#{ ... }` checked against a record type MAY omit any field with `optional: true`. Omitted keys are **not inserted** into the runtime object.
- **Assignability:** A record `From` is assignable to `To` when:
  - Every required field of `To` exists in `From` with an assignable type.
  - Every optional field of `To` either is absent in `From` or has a type assignable to `To.field.type | null`.
  - `From` has no extra unknown fields not declared in `To`.
- **Canonical type string:** Represent optional fields as `name?:type` (e.g., `{fromDate:string,toDate?:string}`), preserving code-point key sorting.

#### Transpilation (`src/transpile.ts`)
| SPL | TypeScript (`--target ts`) | Python (`--target py`) |
|---|---|---|
| `type DateRange = { fromDate: Str, toDate?: Str };` | `export interface DateRange { fromDate: string; toDate?: string \| null; }` | `class DateRange(TypedDict, total=False): ...` (`Required` / `NotRequired`) |
| `r.toDate` | `(r.toDate ?? null)` | `_spl_opt_get(r, "toDate")` |

#### JSON Serialization Without `undefined`
- `json.stringify(v)` retains exact RFC 8259 behavior: absent optional keys are omitted; explicit `null` values serialize as `null`.
- Add `json.strip_nulls(v: Json) -> Json` (pure, pipe-friendly builtin): recursively removes any object property whose value is `null` (preserving array elements and primitives).
  ```spl
  let body = req |> json.strip_nulls() |> json.stringify();
  ```

---

### 3.2 Permissive External JSON Decoding (`Json as T`)

#### Problem Today
In `src/checker.ts` (`case "cast"`) and `src/types.ts` (`splTypeToJsonSchema` + `validateValueAgainstJsonSchema`):
1. `splTypeToJsonSchema(target, { strict: false })` emits `additionalProperties: false` and puts **every** field (including `T?`) into `required`.
2. `validateValueAgainstJsonSchema` raises `CAST_ERROR` whenever Sabre omits an optional field or returns an undeclared extra property.
3. Transpiled TS (`(expr as T)`) and Python (`expr`) emit unchecked casts, diverging from interpreter behavior.

#### Specification
1. **Non-strict schema generation (`splTypeToJsonSchema(t, { strict: false })`):**
   - For `record` types, only fields where `!f.optional && f.type.kind !== "nullable"` are placed in `required`.
   - Set `additionalProperties: true` (for non-strict JSON decoding casts only; `strict: true` for `model.ask[T]` remains strictly closed with `additionalProperties: false`).
2. **Runtime JSON cast decoding (`validateValueAgainstJsonSchema` in decode mode):**
   - Missing optional (`optional: true`) property → omitted from the resulting `SplObject` (reads yield `null`).
   - Missing required-but-nullable (`T?`) property → normalized to `null`.
   - Missing required non-nullable property → catchable `CAST_ERROR`.
   - Extra undeclared properties in external API payloads → stripped/ignored during decoding rather than failing with `CAST_ERROR`.
3. **Transpiler parity (`src/transpile.ts`, `src/transpile_runtime.ts`):**
   - Emit `_splDecodeJson<T>(expr, schema)` (TS) and `_spl_decode_json(expr, schema)` (Python) for `castKind === "json"` so `spl run` and `spl build` validate external responses identically.

---

### 3.3 Discriminated Record Unions (Phase 3 — Optional)

In Phase 1–2, OpenAPI `oneOf`/`anyOf` object variants (such as Sabre's `Location` and `BaseOffer`) are generated as records with optional fields (§3.1):
```spl
pub type Location = {
  locationType: "Airport" | "AirportList" | "City" | "CityList" | "Country" | "CountryList" | "Region" | "Theme",
  locationCode?: Str,
  locationCodes?: List[Str]
};
```
Phase 3 may optionally add discriminated tagged unions (`SingleLocation | ListLocation`) with exhaustive `switch` narrowing on the discriminator field.

---

## 4. Standard Library Additions

Add the following deterministic, pipe-friendly builtins to `grammar/spl_v5.lark`, `src/lark_grammar.ts`, `src/checker.ts`, `src/builtins.ts`, and `src/transpile_runtime.ts` (both TS and Python):

| Builtin | Signature | Behavior & Errors | TS Mapping | Python Mapping |
|---|---|---|---|---|
| `str.base64_encode` | `(s: Str) -> Str` | UTF-8 encodes `s` to standard RFC 4648 Base64. | `Buffer.from(s, "utf8").toString("base64")` (with `btoa` fallback) | `base64.b64encode(s.encode("utf-8")).decode("ascii")` |
| `str.base64_decode` | `(s: Str) -> Str` | Decodes RFC 4648 Base64 to UTF-8. Raises catchable `ENCODING_ERROR` on invalid input. | Strict Base64 decode to UTF-8 | `base64.b64decode(s, validate=True).decode("utf-8")` |
| `str.url_encode` | `(s: Str) -> Str` | RFC 3986 percent-encoding for path/query/form parameters. | `encodeURIComponent(s)` | `urllib.parse.quote(s, safe="")` |
| `str.parse_float` | `(s: Str) -> Float?` | Trims and parses finite float; returns `null` if invalid or non-finite. | `_splParseFloat(s)` | `_spl_parse_float(s)` |
| `str.parse_int` | `(s: Str) -> Int?` | Trims and parses signed 64-bit base-10 integer; returns `null` if invalid or out of range. | `_splParseInt(s)` | `_spl_parse_int(s)` |
| `json.strip_nulls` | `(v: Json) -> Json` | Recursively omits object properties whose value is `null`. | `_splStripNulls(v)` | `_spl_strip_nulls(v)` |
| `sys.date_add_days` | `(ymd: Str, days: Int) -> Str` | Adds `days` to a `YYYY-MM-DD` UTC calendar date and returns `YYYY-MM-DD`. Raises `INVALID_ARGUMENT` on bad date format. | UTC `Date` arithmetic | `datetime.date.fromisoformat(ymd) + timedelta(days=days)` |

---

## 5. `web.fetch` Headers, HTTP Hardening & Secret Safety

Because generated OpenAPI SPL packages execute HTTP calls directly via `await web.fetch(...)`, `web.fetch` must have first-class, rock-solid support for custom headers, REST methods, timeouts, dependency grants, and secret-safe tracing.

### 5.1 Sending Headers with `web.fetch`
Today `web.fetch(url, #{ method, headers, body })` already parses quoted header keys (e.g., `"Content-Type"`, `"Authorization"`) and passes `headers` to `fetch()` / `urllib.request.Request`. The following gaps must be closed so generated OpenAPI functions work cleanly in all cases:

1. **Allow nullable `headers` and `body` in `web.fetch` options (`src/checker.ts`, `src/interpreter.ts`, `src/host/web_adapter.ts`, `src/transpile_runtime.ts`):**
   - Change `web.fetch` option types in `src/checker.ts` from `{ headers: Map[Str, Str], body: Str }` to:
     ```ts
     {
       method: makeStrUnion(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
       headers: makeNullable(makeMap(T_STRING)),
       body: makeNullable(T_STRING),
     }
     ```
   - When `headers` is `null` or omitted, send `{}`; when `body` is `null` or omitted, omit the request body.
2. **Allow string-valued record literals & variables to widen to `Map[Str, Str]` (`src/types.ts`, `src/checker.ts`):**
   - Today `let h = #{ "Content-Type": "application/json", "Authorization": auth };` is inferred as a record `{ Authorization: Str, Content-Type: Str }` rather than `Map[Str, Str]`, causing `E_TYPE_MISMATCH` if passed to `web.fetch(url, #{ headers: h })` without an explicit `: Map[Str, Str]` annotation.
   - Fix: In `isAssignable(from, to)`, allow a `record` where every field is assignable to `to.value` (and non-optional, or nullable if `to.value` is nullable) to widen to `Map[Str, T]` (specifically enabling `{ "Authorization": Str, "Content-Type": Str } -> Map[Str, Str]`).
3. **Header forwarding & redirect safety (`src/host/web_adapter.ts`, `src/transpile_runtime.ts`):**
   - Forward all user-supplied headers verbatim on the target origin across the Node.js `WebAdapter`, TS `_spl_runtime.ts`, and Python `_spl_runtime.py`.
   - On HTTP 3xx redirects to a **different origin** (`scheme + host + port`), automatically strip sensitive headers (`authorization`, `proxy-authorization`, `cookie`) before following the redirect.
   - Normalize response header keys to lowercase in all three runtimes (already done in `WebAdapter` and Python `_SplSys.http_req`; ensure TS `sys.http_req` also lowercases keys via `k.toLowerCase()`).

### 5.2 HTTP Methods, Timeouts & Transpiler Parity
1. **Expand `WebMethod` (`src/catalog.ts`, `src/checker.ts`, `src/host/web_adapter.ts`):**
   - Support `"GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"` (default remains `["GET", "HEAD"]` when not configured).
   - Send `body` in `WebAdapter.fetch` for `"POST"`, `"PUT"`, `"PATCH"`, and `"DELETE"` (currently only `method === "POST"` forwards `body`).
2. **Configurable `timeout_ms` on `[web.fetch]` (`src/catalog.ts`, `src/host/web_adapter.ts`, `src/transpile_runtime.ts`):**
   - Add `timeout_ms: number` (default `30_000`) to `WebFetchPolicy`, enforced via `AbortSignal.timeout(policy.timeout_ms)` in Node/TS and `timeout=timeout_ms / 1000.0` in Python.
3. **Dependency grant support for HTTP methods (`src/package.ts`):**
   - Keep existing shorthand `fetch = ["api.cert.platform.sabre.com"]` (inherits host's `allowed_methods`, `max_response_bytes`, `timeout_ms`).
   - Also support table form under `[dependencies.<dep>.grant.web.fetch]` so a host can attenuate methods and domains independently:
     ```toml
     [dependencies.sabre_flight_search.grant.web.fetch]
     domains = ["api.cert.platform.sabre.com", "api.platform.sabre.com"]
     methods = ["POST"]
     ```
     *(Fails `Capability grant error` if any granted method or domain exceeds the host catalog's `[web.fetch]`.)*
4. **Transpiler policy parity & `sys.http_req` async fix (`src/checker.ts`, `src/transpile_runtime.ts`):**
   - Enforce `allowed_methods` and `timeout_ms` in TS and Python `DefaultSplHost.web.fetch`.
   - Route transpiled `sys.http_req` through `SPL_CATALOG` policy validation so it cannot bypass `allowed_domains`/`allowed_methods`.
   - Enforce `currentFnIsAsync` / `inAwaitExpr` on `sys.http_req` in `src/checker.ts`.

### 5.3 Secret Redaction in Traces & WAL (`src/interpreter.ts`)
Because `Authorization: Basic ...` and `Authorization: Bearer ...` headers are passed through `web.fetch`:
- Before writing `web.fetch` or `sys.http_req` effect records to `NormativeTrace` and WAL, redact sensitive header values (case-insensitive keys: `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`) to `"[REDACTED]"`.
- Apply the identical redaction transform before comparing `(seq, kind, target, canonical_args)` during `spl replay --strict` so offline replay succeeds deterministically while never writing live credentials to disk.
- Optionally support `[env] allow = ["SABRE_EPR", "SABRE_PASSWORD"]` in `spl.toml` / `catalog.toml` to restrict `sys.env(...)` calls to declared variable names.

---

## 6. OpenAPI 3.0 CLI Importer (`spl import`)

### 6.1 CLI Command (`src/cli.ts`, `src/openapi.ts`)
Running `spl import` generates a new, self-contained **SPL v5 package** from an OpenAPI 3.0 (YAML or JSON) specification and optionally wires it into the current project's catalog (`spl.toml` / `catalog.toml`):

```bash
spl import <openapi.yml|openapi.json> \
  [--name <pkg_name>] \
  [--out <dir>] \
  [--base-url <url>] \
  [--catalog <spl.toml|catalog.toml>] \
  [--no-add]
```

**Defaults & behavior:**
- **`<openapi.yml|openapi.json>`**: Path to a local OpenAPI 3.0 YAML or JSON file (or an `http(s)://` URL that returns valid YAML/JSON; if a portal like `developer.sabre.com` returns an HTML WAF page, fail with a clear error explaining how to save `spec.yml` locally and pass the file path).
- **`--name <pkg_name>`**: Valid snake_case SPL package/module name (defaults to sanitized `info.title`, e.g., `sabre_flight_search`).
- **`--out <dir>`**: Output directory for the generated SPL package (defaults to `./packages/<pkg_name>`).
- **`--base-url <url>`**: Optional override for the default server URL derived from OpenAPI `servers[0].url` (expanding OpenAPI `servers[0].variables` defaults, e.g., `https://api.cert.platform.sabre.com/v1/offers`).
- **Automatic catalog registration (unless `--no-add`):**
  - If `./spl.toml` or `./catalog.toml` (or `--catalog <file>`) exists in the working directory:
    1. Adds `[dependencies.<pkg_name>]` pointing to `path = "<relative_out_dir>"`.
    2. Adds `[dependencies.<pkg_name>.grant.web.fetch]` with the spec's server hostname(s) and HTTP method(s) (e.g., `domains = ["api.cert.platform.sabre.com"]`, `methods = ["POST"]`).
    3. Ensures the host catalog's `[web.fetch]` includes those domains and methods (or prints a clear notice if the user must approve them).
    4. Runs static verification (`auditAndLinkProject` / `checkSource`) on the generated package and updates `spl.lock`.

### 6.2 Generated SPL Package Layout
Running `spl import ./sabre-flightsearch-v1.yml --name sabre_flight_search` produces:

```text
packages/sabre_flight_search/
├── spl.toml                     # Package manifest ([package], [exports], [web.fetch])
└── src/
    └── sabre_flight_search.spl  # Generated `pub type` schemas + `pub async fn` API functions
```

#### Generated `packages/sabre_flight_search/spl.toml`
```toml
[package]
name = "sabre_flight_search"
version = "1.0.0"
spl_version = "5"
description = "Generated from OpenAPI 3.0: Sabre Flight Search API v1.0"

[exports]
modules = ["src/sabre_flight_search.spl"]

[web.fetch]
enabled = true
allowed_methods = ["POST"]
allowed_domains = ["api.cert.platform.sabre.com", "api.platform.sabre.com"]
max_response_bytes = 5_242_880
timeout_ms = 30_000
```

#### Generated Function Conventions (`src/<pkg>.spl`)
1. **Shared client config type:**
   ```spl
   pub type ClientConfig = {
     base_url?: Str,
     headers?: Map[Str, Str]
   };
   ```
   - `base_url` defaults to the OpenAPI spec's default server URL (e.g., `"https://api.cert.platform.sabre.com/v1/offers"`).
   - `headers` carries caller-supplied headers—most importantly `Authorization: Bearer <token>` and any custom headers (`Accept`, `X-Correlation-Id`, etc.)—which are merged with OpenAPI operation headers (`Content-Type: application/json` and any `in: header` parameters) via `rec.merge`.
2. **One `pub async fn` per OpenAPI operation:**
   - Function name derived from `operationId` (converted to snake_case, e.g., `flightSearch_post` → `flight_search_post`, or `<method>_<path>` if `operationId` is absent).
   - Parameters generated in deterministic order:
     1. Required path parameters (`in: path`) interpolated with `str.url_encode(...)`.
     2. Request body (`requestBody` JSON schema, typed as generated `pub type`).
     3. Optional query/header parameter record (if the operation defines `in: query` or `in: header` parameters).
     4. `config: ClientConfig` (for `base_url` override and `headers` such as `Authorization`).
   - Execution inside each generated function:
     1. Build URL (base URL + encoded path params + encoded non-null query params).
     2. Build `Map[Str, Str]` headers: start with `#{ "Content-Type": "application/json", "Accept": "application/json" }` (for JSON bodies), merge operation header params, then merge `config.headers` via `rec.merge` so caller headers (e.g., `"Authorization"`) are always sent in `web.fetch`.
     3. Serialize request body via `body |> json.strip_nulls() |> json.stringify()`.
     4. Call `let resp = await web.fetch(url, #{ method: "POST", headers, body: body_json });`.
     5. Return typed decoded response (e.g., `json.parse(resp.body) as FlightSearchResponse`) or return a structured result `{ ok: Bool, status: Int, data: Response?, raw_body: Str }` when error responses need inspection.
     *(Spec default: return `ResponseType` on HTTP 2xx and provide either a nullable `ResponseType?` or `{ status: Int, headers: Map[Str, Str], data: ResponseType?, error_body: Str? }` wrapper—see §6.4.)*

### 6.3 OpenAPI 3.0 → SPL Schema Mapping Rules
| OpenAPI 3.0 Construct | Generated SPL Type | Notes |
|---|---|---|
| `components.schemas.<Name>` | `pub type <PascalName> = ...;` | Topologically sorted; cycles fall back to `Json` (since SPL forbids recursive types) |
| `type: string` | `Str` | |
| `type: string, enum: [...]` (≥2) | `"A" \| "B" \| ...` | Exact string literal union |
| `type: string, enum: ["Only"]` (1) | `Str` | Single-value enum widens to `Str` |
| `type: integer` | `Int` | Checked 64-bit integer |
| `type: number` | `Float` | Finite float64 |
| `type: boolean` | `Bool` | |
| `type: array, items: T` | `List[T]` | |
| `type: object, additionalProperties: T` | `Map[Str, T]` | |
| `type: object, properties: { ... }` | `{ req: T, opt?: U }` | Properties not in `required` get `?` |
| `nullable: true` | `T?` | |
| `$ref: "#/components/schemas/X"` | `X` | Resolved to PascalCase `TYPE_IDENT` |
| `allOf: [A, B]` | Merged record `{ ...A, ...B }` | Combines properties & `required` sets |
| `oneOf` / `anyOf` (object variants) | Merged record with variant-specific fields marked `?` | Phase 3 can upgrade to discriminated unions |
| `securitySchemes` (`http` bearer / `oauth2` / `apiKey` header) | Emits `ClientConfig.headers` + optional helper (`bearer_headers(token: Str) -> Map[Str, Str]`, or `sabre_basic_auth_header(epr: Str, password: Str) -> Str`) | Keeps auth transparent & pure SPL |

### 6.4 Response & Error Return Contract
Each generated OpenAPI operation function returns a typed HTTP envelope so callers can inspect status codes (4xx/5xx from Sabre) without crashing on non-2xx JSON error bodies:
```spl
pub type FlightSearchResult = {
  ok: Bool,
  status: Int,
  data?: FlightSearchResponse,
  raw_body: Str,
  truncated: Bool
};
```
- When `resp.status >= 200 and resp.status < 300`: parses `json.parse(resp.body) as FlightSearchResponse` and returns `#{ ok: true, status: resp.status, data: parsed, raw_body: resp.body, truncated: resp.truncated }`.
- Otherwise: returns `#{ ok: false, status: resp.status, raw_body: resp.body, truncated: resp.truncated }`.

*(For operations with `204 No Content`, `data` is omitted.)*

### 6.5 Catalog Import & `spl translate` Integration
No special OpenAPI code is needed inside `spl translate` once the package is generated and listed in the consumer's catalog (`spl.toml` / `catalog.toml`):
- `auditAndLinkProject` (`src/linker.ts`) already resolves `[dependencies]`, verifies `[dependencies.<pkg>.grant.web]` against the host catalog, and extracts `importedModules` and `importedSignatures` for every `pub type` and `pub async fn`.
- `buildCatalogLarkGrammar` (`src/lark_grammar.ts`) already locks `use sabre_flight_search::{ ... };` to the exact generated types and functions.
- `translateProseToSpl` (`src/host/openai_adapter.ts`) already injects `importedSignatures` into the system prompt—enhance `formatExportedSignature` in `src/linker.ts` to also include `pub type` definitions (field names & enum literals) for imported packages so the LLM knows every request/response field during translation!

---

## 7. End-to-End Developer Experience

### Step 1 — Import OpenAPI Specs into SPL Packages
```bash
# Generate SPL packages from Sabre's OpenAPI 3.0 specs and wire them into ./spl.toml
spl import ./sabre-oauth-v2.yml --name sabre_oauth
spl import ./sabre-flightsearch-v1.yml --name sabre_flight_search
```

### Step 2 — Consumer Catalog (`spl.toml`)
```toml
[package]
name = "weekend_flight_finder"
version = "0.1.0"
spl_version = "5"

[workflow]
output = "src/finder.spl"
prompt = """
Authenticate with Sabre OAuth v2 using SABRE_EPR and SABRE_PASSWORD env vars,
search Sabre Flight Search from origin for BEACH destinations within the next 60 days
under max_budget_usd for stay_days nights, pick the 5 cheapest offers, and write a
1-sentence travel pitch for each.
"""

[models]
default = "gpt-5"

[env]
allow = ["SABRE_EPR", "SABRE_PASSWORD"]

[web.fetch]
enabled = true
allowed_methods = ["POST"]
allowed_domains = ["api.cert.platform.sabre.com", "api.platform.sabre.com"]
max_response_bytes = 5_242_880
timeout_ms = 30_000

[dependencies.sabre_oauth]
path = "./packages/sabre_oauth"

[dependencies.sabre_oauth.grant.web.fetch]
domains = ["api.cert.platform.sabre.com", "api.platform.sabre.com"]
methods = ["POST"]

[dependencies.sabre_flight_search]
path = "./packages/sabre_flight_search"

[dependencies.sabre_flight_search.grant.web.fetch]
domains = ["api.cert.platform.sabre.com", "api.platform.sabre.com"]
methods = ["POST"]
```

### Step 3 — Generated Package Function (`packages/sabre_flight_search/src/sabre_flight_search.spl`)
```spl
module sabre_flight_search;

pub type ClientConfig = {
  base_url?: Str,
  headers?: Map[Str, Str]
};

pub type Location = {
  locationType: "Airport" | "AirportList" | "City" | "CityList" | "Country" | "CountryList" | "Region" | "Theme",
  locationCode?: Str,
  locationCodes?: List[Str]
};

pub type ArrivalLocationFilter = {
  locationFilter: "Exclude" | "Limit To",
  location: Location
};

pub type DepartureDateRange = {
  fromDate: Str,
  toDate?: Str
};

pub type Budget = {
  maximumTotalFareAmount: Float,
  currencyCode: Str
};

pub type ProcessingOptions = {
  publicContentPointOfSaleCountry?: Str,
  returnLowestNonStopFare?: Bool,
  returnMode?: "Per Day" | "Per Month" | "Per Date Range",
  returnFullOffers?: Bool,
  returnOffersPerLengthOfStay?: Bool,
  returnVirtualInterlines?: Bool,
  budget?: Budget
};

pub type FlightSearchRequest = {
  departureLocation: Location,
  arrivalLocations?: List[ArrivalLocationFilter],
  departureDateRange?: DepartureDateRange,
  lengthsOfStay?: List[Int],
  processingOptions?: ProcessingOptions
};

// ... Flight, Journey, TotalPrice, BaseOffer, FlightSearchResponse ...

pub type FlightSearchResult = {
  ok: Bool,
  status: Int,
  data?: FlightSearchResponse,
  raw_body: Str,
  truncated: Bool
};

pub async fn flight_search_post(
  body: FlightSearchRequest,
  config: ClientConfig
) -> FlightSearchResult {
  let base = config.base_url ?? "https://api.cert.platform.sabre.com/v1/offers";
  let url = `${base}/flightSearch`;
  let default_headers: Map[Str, Str] = #{
    "Content-Type": "application/json",
    "Accept": "application/json"
  };
  let extra_headers = config.headers ?? Map[Str, Str]();
  let headers = rec.merge(default_headers, extra_headers);
  let payload = body |> json.strip_nulls() |> json.stringify();

  let resp = await web.fetch(url, #{
    method: "POST",
    headers,
    body: payload
  });

  if resp.status >= 200 and resp.status < 300 {
    let parsed = json.parse(resp.body) as FlightSearchResponse;
    return #{
      ok: true,
      status: resp.status,
      data: parsed,
      raw_body: resp.body,
      truncated: resp.truncated
    };
  }
  return #{
    ok: false,
    status: resp.status,
    raw_body: resp.body,
    truncated: resp.truncated
  };
}
```

### Step 4 — Consumer Workflow (`src/finder.spl`, Generated by `spl translate`)
```spl
module weekend_flight_finder;

use sabre_oauth::{ create_token };
use sabre_flight_search::{ flight_search_post, FlightSearchRequest };

pub type DealSummary = {
  destination: Str,
  departure_date: Str,
  price_usd: Float,
  currency: Str,
  pitch: Str
};

pub async fn find_beach_deals(
  origin: Str,
  max_budget_usd: Float,
  stay_days: Int
) -> List[DealSummary] {
  let epr = sys.env("SABRE_EPR") ?? "";
  let pwd = sys.env("SABRE_PASSWORD") ?? "";
  let basic = str.base64_encode(`${str.base64_encode(epr)}:${str.base64_encode(pwd)}`);

  let tok = await create_token(#{
    headers: #{
      "Authorization": `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded"
    }
  });
  let token_data = tok.data;
  if !tok.ok or token_data == null {
    return List[DealSummary]();
  }

  let today = str.slice(sys.iso_date(), 0, 10);
  let end_date = sys.date_add_days(today, 60);

  let req: FlightSearchRequest = #{
    departureLocation: #{ locationType: "Airport", locationCode: origin },
    arrivalLocations: [
      #{
        locationFilter: "Limit To",
        location: #{ locationType: "Theme", locationCode: "BEACH" }
      }
    ],
    departureDateRange: #{ fromDate: today, toDate: end_date },
    lengthsOfStay: [stay_days],
    processingOptions: #{
      publicContentPointOfSaleCountry: "US",
      returnFullOffers: true,
      returnMode: "Per Month",
      budget: #{ maximumTotalFareAmount: max_budget_usd, currencyCode: "USD" }
    }
  };

  let res = await flight_search_post(req, #{
    headers: #{ "Authorization": `Bearer ${token_data.access_token}` }
  });
  let search_data = res.data;
  if !res.ok or search_data == null {
    return List[DealSummary]();
  }

  let mut ranked = List[{ dest: Str, dep: Str, price: Float, currency: Str }]();
  for offer in search_data.offers {
    let parsed_price = str.parse_float(offer.totalPrice.amount);
    if parsed_price == null or parsed_price > max_budget_usd {
      continue;
    }
    let first_j_ref = offer.journeyRefs[0];
    let journey = search_data.journeys |> seq.find((j) => j.id == first_j_ref);
    if journey == null or seq.len(journey.flightRefs) == 0 {
      continue;
    }
    let first_f_ref = journey.flightRefs[0];
    let flight = search_data.flights |> seq.find((f) => f.id == first_f_ref);
    if flight == null {
      continue;
    }
    ranked = seq.concat(ranked, [#{
      dest: flight.arrivalAirportCode,
      dep: flight.departureDate,
      price: parsed_price,
      currency: offer.totalPrice.currencyCode
    }]);
  }

  let top = ranked
    |> seq.sort_by((r) => r.price)
    |> seq.slice(0, math.min(5, seq.len(ranked)));

  let mut out = List[DealSummary]();
  for item in top {
    let pitch = await model.ask[Str](
      "default",
      "Write a concise 1-sentence beach getaway pitch for this flight deal.",
      #{ input: item }
    );
    out = seq.concat(out, [#{
      destination: item.dest,
      departure_date: item.dep,
      price_usd: item.price,
      currency: item.currency,
      pitch
    }]);
  }
  return out;
}
```

---

## 8. Phased Implementation Plan & File Matrix

### Phase 1 — Language, Stdlib & `web.fetch` Headers Foundation
| File | Changes |
|---|---|
| `grammar/spl_v5.lark`, `src/lark_grammar.ts` | Add optional record field `field?: T`; add `str.base64_encode`, `str.base64_decode`, `str.url_encode`, `str.parse_float`, `str.parse_int`, `json.strip_nulls`, `sys.date_add_days`. |
| `src/parser.ts` | Parse optional `?` on record field type declarations. |
| `src/types.ts` | Add `optional?: boolean` to `SplType` record fields; update `canonicalTypeString`, `parseCanonicalTypeString`, `isAssignable` (including string-record → `Map[Str, Str]` widening); update non-strict `splTypeToJsonSchema` and `validateValueAgainstJsonSchema` for permissive external JSON decoding (§3.2). |
| `src/checker.ts` | Check optional record fields in types, literals, and property access (`T?`); allow nullable `headers` & `body` and `PUT`/`PATCH`/`DELETE` in `web.fetch`; fix `sys.http_req` async/await check; typecheck new stdlib builtins; enforce optional `[env].allow`. |
| `src/builtins.ts` | Implement `str.base64_encode`, `str.base64_decode`, `str.url_encode`, `str.parse_float`, `str.parse_int`, `json.strip_nulls`, `sys.date_add_days`. |
| `src/catalog.ts`, `src/package.ts` | Expand `WebMethod` (`PUT`, `PATCH`, `DELETE`), add `timeout_ms` to `WebFetchPolicy`, add optional `[env]` allowlist, and support table-form `[dependencies.<dep>.grant.web.fetch]` (`domains`, `methods`). |
| `src/host/web_adapter.ts` | Send `body` on `POST`/`PUT`/`PATCH`/`DELETE`; enforce `timeout_ms` via `AbortSignal.timeout`; forward headers on target origin and strip `Authorization`/`Cookie` on cross-origin redirects. |
| `src/interpreter.ts` | Redact sensitive HTTP headers in `NormativeTrace` and WAL (and normalize before replay comparison); use permissive decode mode for `castKind === "json"`; return `null` when accessing an omitted optional record field. |
| `src/transpile.ts`, `src/transpile_runtime.ts` | Emit TS/Python optional field types & null-safe reads; add new stdlib helpers; emit `_splDecodeJson` / `_spl_decode_json`; lowercase TS response header keys; enforce `allowed_methods`, `timeout_ms`, and `SPL_CATALOG` policy in TS/Python `web.fetch` and `sys.http_req`. |
| `src/linker.ts`, `src/host/openai_adapter.ts` | Include imported `pub type` definitions in `importedSignatures` for `translateProseToSpl`; document optional fields and new builtins in the translator system prompt. |

### Phase 2 — OpenAPI 3.0 → SPL Package CLI Importer (`spl import`)
| File | Changes |
|---|---|
| `src/openapi.ts` *(new)* | Parse OpenAPI 3.0 YAML/JSON, resolve `$ref`/`allOf`/`oneOf`/enums/optional properties, generate `spl.toml` + `src/<pkg>.spl` with `pub type` models and `pub async fn` endpoints calling `web.fetch` with merged headers, and emit readable diagnostic errors if a URL returns an HTML WAF page. |
| `src/cli.ts` | Add `spl import <spec> [--name ...] [--out ...] [--base-url ...] [--catalog ...] [--no-add]` command that generates the SPL package, wires `[dependencies.<pkg>]` + `[dependencies.<pkg>.grant.web.fetch]` into the project's `spl.toml`/`catalog.toml`, audits capabilities, and updates `spl.lock`. |
| `package.json` | Add minimal YAML parser dependency (or zero-dep YAML subset parser) for reading OpenAPI 3.0 `.yml`/`.yaml` specs. |

### Phase 3 — Discriminated Record Unions (Optional)
| File | Changes |
|---|---|
| `src/types.ts`, `src/parser.ts`, `src/checker.ts`, `src/lark_grammar.ts`, `src/transpile.ts` | Support tagged record unions (`oneOf`), discriminator narrowing in `switch`/`if`, and TS/Python union codegen. |

---

## 9. Verification & Test Plan

Add a dedicated test suite (`test/sabre_api.test.ts`) covering:
1. **`web.fetch` headers end-to-end:**
   - Sending `Authorization`, `Content-Type`, and custom headers via literal `#{ "Authorization": ... }`, typed `Map[Str, Str]`, and `rec.merge` across `spl run` (interpreter), `spl build --target ts`, and `spl build --target py`.
   - Verifying `Authorization` / `Cookie` headers are redacted to `"[REDACTED]"` in `NormativeTrace` and WAL, stripped on cross-origin redirects, and still pass `spl replay --strict`.
2. **Type system, JSON interop & stdlib:**
   - Optional record fields (`field?: T`), omitted fields reading as `null`, and `json.strip_nulls`.
   - `Json as FlightSearchResponse` succeeding when Sabre omits optional fields (`hiddenStops`, `exchangeRate`, `paymentTimeLimit`) and includes extra fields (`commercialModel`), while rejecting missing required fields (`departureAirportCode`) with `CAST_ERROR`.
   - `model.ask[T]` with `strict_schema = true` remaining strictly closed.
   - Sabre double-Base64 vector: `V1:username:group:domain` + `password` → `VmpFNmRYTmxjbTVoYldVNlozSnZkWEE2Wkc5dFlXbHU6Y0dGemMzZHZjbVE9`.
   - `str.parse_float("122.99") == 122.99`, `str.parse_float("NaN") == null`, `sys.date_add_days("2026-09-29", 60) == "2026-11-28"`.
3. **OpenAPI CLI importer & catalog dependency linking:**
   - Run `spl import` on a Sabre Flight Search OpenAPI 3.0 YAML fixture to generate `packages/sabre_flight_search/{spl.toml, src/sabre_flight_search.spl}` and wire `[dependencies.sabre_flight_search]` into a consumer `spl.toml`.
   - Verify `spl audit`, `spl check`, `spl run` (against a local mock HTTP server asserting `Authorization: Bearer ...` and `Content-Type: application/json` headers and returning Sabre Scenario 1/2 payloads), `spl replay --strict`, and `spl build --target ts` / `--target py`.
