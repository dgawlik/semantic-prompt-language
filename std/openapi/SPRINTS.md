# `std/openapi` Implementation Sprints

Concentric evolutionary iterations implementing [SPEC.md](SPEC.md).

## Sprint 1: Compiler `TypeInfo` / `VariantInfo` Reflection Polish (JS + WasmGC)
- [x] Type `FieldInfo.type` as `TypeInfo`, `TypeInfo.typeArgs` as `Array[TypeInfo]`, and `TypeInfo.variants` as `Array[VariantInfo]` in `src/checker.ts`
- [x] Populate `typeArgs` in `makeUnionDesc`, normalize `tupleTypes`/`fields` arrays on `VariantDescriptor`, and stamp `SPL_TYPE_DESC` on all `TypeDescriptor`s in `src/runtime.ts`
- [x] Box nested `TypeDescriptor`s as `HOST_KIND_TYPEINFO` in `src/wasm_runtime.ts` (`jsToWasm`)
- [x] Verify existing compiler/runtime/wasm tests pass with zero regressions

## Sprint 2: Package Scaffold, OpenAPI 3.0.3 Model & Strict YAML/JSON Codec
- [x] Create `std/openapi/spl.toml` (`kind = "lib"`, `name = "openapi"`, dep `yaml = { path = "../yaml" }`)
- [x] Implement `std/openapi/src/model.spl` (full OAS 3.0.3 AST, `RefOr[T]`, `AdditionalProperties`, builder helpers)
- [x] Implement `std/openapi/src/codec.spl` (`parse_yaml`, `parse_json`, `parse`, `to_yaml`, `to_json`, `x-*` preservation, `$ref` no-siblings & strict unknown-field rejection)

## Sprint 3: Local `$ref` Resolver, Pure-SPL Regex, Format & Schema/Spec Validators
- [x] Implement `std/openapi/src/ref.spl` (RFC 6901 JSON Pointer unescaping, local `#/components/...` resolvers, unguarded alias-cycle detection)
- [x] Implement `std/openapi/src/regex.spl` (ReDoS-proof $O(m \cdot n)$ Thompson NFA regex engine in pure SPL)
- [x] Implement `std/openapi/src/format.spl` (pure-SPL OAS 3.0 `format` validators)
- [x] Implement `std/openapi/src/schema_val.spl` (runtime payload validator with `nullable`, numeric/string/array/object keywords, `allOf`/`oneOf`/`anyOf`/`not`, `discriminator`, `readOnly`/`writeOnly`, `$ref`)
- [x] Implement `std/openapi/src/spec_val.spl` (OpenAPI 3.0.3 document validator)

## Sprint 4: Code-First `schema_of[T]()`, Encoding Helpers, `net` HTTP Client & `lib.spl`
- [x] Implement `std/openapi/src/reflect.spl` (`schema_of[T]()`, `register_type[T](doc, name)` with recursive-type `$ref` cycle breaking)
- [x] Implement `std/openapi/src/encoding.spl` (pure-SPL URL percent-encoding, Base64 encoding, server URL template expansion)
- [x] Implement `std/openapi/src/client.spl` (mockable `net` client: `call_operation`, `call_operation_as[T]`, `call_endpoint`, `call_endpoint_as[T]`, auth, request/response validation)
- [x] Wire `std/openapi/src/lib.spl` facade & embedded unit tests
- [x] Verify `spl check std/openapi`, `spl check std/openapi --target wasm-gc`, and `spl audit std/openapi`

## Sprint 5: Stress Testing & Cross-Backend Verification (JS + WasmGC)
- [x] Write comprehensive stress test suite (`test/std_openapi.test.ts`) covering both ESM JS and native WasmGC
- [x] Stress test real-world Petstore-style OpenAPI 3.0 specs (YAML & JSON round-trips, `x-*` extensions, `$ref` cycles & recursive schemas, ReDoS patterns, all `format`s, `oneOf`/`anyOf`/`allOf`/`not`, `schema_of[T]()`, and mocked `net` client execution)
- [x] Run all live repository tests, `spl check std/openapi` (JS + WasmGC), and `spl audit std/openapi`
