# `std/yaml` Implementation Sprints

Concentric evolutionary implementation plan derived from [SPEC.md](SPEC.md).

## Sprint 1: Package Scaffold, Core Data Model (`YamlValue`), Scalar Engine & MVP Round-Trip
- [x] Create `std/yaml/spl.toml` (`name = "yaml"`, `kind = "lib"`)
- [x] Implement `std/yaml/src/chars.spl` (input normalization, char classification, string slicing/joining, YAML 1.2 double-quoted & single-quoted escape decoding/encoding)
- [x] Implement `std/yaml/src/schema.spl` (YAML 1.2 Core Schema scalar classification: null, strict bool, decimal/octal/hex int, finite float, rejecting `.inf`/`-.inf`/`.nan` and overflow)
- [x] Implement `std/yaml/src/format.spl` (plain-scalar safety checks, double-quoted escaping, block literal formatting, indentation helpers)
- [x] Implement `std/yaml/src/lib.spl` MVP: `YamlValue`, `YamlError`, `YamlParseOptions`, `YamlStringifyOptions`, `Eq`, constructors/accessors, basic block mapping/sequence/scalar parser & serializer, and Sprint 1 embedded SPL tests
- [x] Verify `spl check std/yaml` passes all Sprint 1 tests

## Sprint 2: Full Block & Flow Collections, Multiline Scalars & Strict Syntax
- [x] Implement full block collections: nested block mappings, block sequences under mapping keys, compact seq-in-seq (`- - a`), compact map-in-seq (`- a: 1\n  b: 2`), explicit scalar keys (`? key\n: value`), null keys/values
- [x] Implement flow sequences `[...]` and flow mappings `{...}` (nested, multiline, trailing commas, inline comments, implicit null entries)
- [x] Implement multiline plain scalars, multiline single/double-quoted strings (with `\` line continuation), and block scalars (`|` literal and `>` folded with `-`/`+`/clip chomping and `1`–`9` indentation indicators)
- [x] Enforce strict YAML 1.2 rules: tab indentation rejection, duplicate key rejection (after scalar key coercion), complex key rejection, and `<<` as ordinary literal key
- [x] Upgrade serializer for `sort_keys`, `indent`, `flow_level`, multiline literal blocks, and strict round-trip quoting
- [x] Add Sprint 2 embedded SPL tests and verify `spl check std/yaml` passes

## Sprint 3: Multi-Document Streams (`---`/`...`), Explicit Tags (`!!`) & Bounded Anchors/Aliases (`&`/`*`)
- [x] Implement directives (`%YAML 1.2`, rejecting unsupported directives), `---` / `...` document markers, `parse_all` / `parse_all_with`, `stringify_all` / `stringify_all_with`, and `MultipleDocuments` rejection in `parse`
- [x] Implement explicit Core Schema tags (`!!null`, `!!bool`, `!!int`, `!!float`, `!!str`, `!!seq`, `!!map`, verbatim `!<tag:yaml.org,2002:...>`, non-specific `!`) with `TagMismatch` and `UnsupportedTag` validation
- [x] Implement per-document anchors (`&name`) and aliases (`*name`) with deep-cloning, cycle detection (`CyclicAlias`), alias-expansion budget (`AliasLimitExceeded`), and node budget (`NodeLimitExceeded`)
- [x] Add Sprint 3 embedded SPL tests and verify `spl check std/yaml` passes

## Sprint 4: Comprehensive Stress Testing, Dual JS + WasmGC Parity & Effect Audit
- [x] Create `test/std_yaml.test.ts` covering all 20 stress-test rows (`C1`–`C20`) from `std/yaml/SPEC.md`, including cross-package `import yaml`, Billion Laughs DoS, cyclic aliases, cyclic user `YamlValue` serialization, and property round-trip tests
- [x] Verify exact JS vs. native `--target wasm-gc` parity on `std/yaml` tests and API calls
- [x] Run `npm run typecheck`, `npm test`, `spl check std/yaml`, and `spl audit std/yaml` (confirming `effects = []`)
- [x] Check off all completed checkboxes in `std/yaml/SPRINTS.md` and report final results
