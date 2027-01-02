# `std/yaml` Implementation Sprints

Concentric evolutionary iterations implementing [SPEC.md](SPEC.md).

## Sprint 1: Sound Read-Only Reflection, Reified Generics & `materialize[T]` (Compiler + JS + WasmGC)
- [x] Add `Object` reflection methods (`get_field`, `field_entries`, `elements`, `map_entries`, `enum_info`) and `materialize[T](val)` to `src/checker.ts`
- [x] Tighten `splRuntimeMatches` for invariant `Array[T]` element descriptors in `src/runtime.ts` and `src/wasm_runtime.ts`
- [x] Implement reflection helpers & `splMaterialize` in `src/runtime.ts` and `src/codegen.ts` (including generic type-parameter descriptor passing)
- [x] Implement reflection helpers, `materialize[T]`, and generic `descId` passing in `src/wasm_ir.ts`, `src/wasm_codegen.ts`, and `src/wasm_runtime.ts`
- [x] Update `SPEC.md` and `BUILTINS.md` with new reflection built-ins
- [x] Verify existing compiler/runtime/wasm tests pass and add soundness tests for reflection & `materialize[T]` (JS + WasmGC)

## Sprint 2: `std/yaml` MVP — Package Scaffold, Types & Scalar Schema
- [x] Create `std/yaml/spl.toml` (`kind = "lib"`, `name = "yaml"`)
- [x] Implement `std/yaml/src/types.spl` (`YamlValue`, `YamlError`, `StringifyOptions`, `impl Eq for YamlValue`, helper constructors)
- [x] Implement `std/yaml/src/chars.spl` (reusable pure-SPL string slicing, char classification, whitespace/line helpers)
- [x] Implement `std/yaml/src/scalar.spl` (YAML 1.2 Core Schema scalar resolver, single/double-quoted unescaping, lossless plain-scalar safety & escaping)

## Sprint 3: Full YAML 1.2 Core Schema Parser (`std/yaml/src/parser.spl`)
- [x] Implement line tokenizer/cursor with tab-indentation rejection, CRLF normalization, comments, `%YAML 1.2`, `---`/`...` markers, and unsupported feature guards (`&`, `*`, `!`, `?`)
- [x] Implement block mappings, block sequences, compact nested sequences (`- - a`), compact mapping-in-sequence (`- a: 1`), and compact sequence-under-mapping (`k:\n- a`)
- [x] Implement flow sequences (`[...]`) and flow mappings (`{...}`), multiline flow, trailing commas, JSON-style unspaced colon after quoted keys
- [x] Implement literal (`|`) and folded (`>`) block scalars with chomping (`-`, `+`, clip) and explicit indentation (`1`..`9`)
- [x] Enforce duplicate-key rejection, `.inf`/`.nan` rejection, scalar key coercion, and max nesting depth

## Sprint 4: Emitter & Generic Reflection Codec (`emitter.spl`, `codec.spl`, `lib.spl`)
- [x] Implement `std/yaml/src/emitter.spl` (`stringify`, `stringify_with`, key sorting, indentation, trailing newline, depth guard)
- [x] Implement `std/yaml/src/codec.spl` (`to_yaml_value` with cycle/DAG tracking & `bigint`/enum/struct/collection support, `from_yaml_value[T]`, `stringify_value`, `stringify_value_with`, `parse_as[T]`)
- [x] Wire `std/yaml/src/lib.spl` facade and comprehensive SPL unit tests
- [x] Verify `spl check std/yaml` and `spl audit std/yaml` (confirm zero effects!)

## Sprint 5: Stress Testing & Cross-Backend Verification (JS + WasmGC)
- [x] Write comprehensive Vitest suite (`test/std_yaml.test.ts`) testing both ESM JS and WasmGC backends
- [x] Stress test round-trip properties, edge cases (Norway problem, quoted/escaped strings, block scalars, flow/block mixing, cycles, deep nesting, duplicate keys, `.inf`/`.nan`, prototype keys, unknown fields, optional fields, structs/enums/tuples/maps/sets)
- [x] Run full repository test suite (`npm test`), `spl check std/yaml`, and `spl audit std/yaml`
