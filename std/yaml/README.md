# `std/yaml` — Pure SPL v6 YAML 1.2 Serialization Package

A zero-dependency, 100% `[pure]` SPL v6 library package for parsing and serializing YAML 1.2 documents. Works on both the default ESM JS backend and native WasmGC (`--target wasm-gc`).

## Features

- **Data Model**: `YamlValue` (`YNull`, `YBool`, `YNum`, `YStr`, `YSeq`, `YMap`), `YamlEntry`, `YamlError`, plus constructors & accessors (`yaml_get`, `yaml_at`, `yaml_as_*`, `yaml_eq`).
- **YAML 1.2 Parser (`parse`)**:
  - Block mappings, block sequences, nested collections, and compact sequence-of-mappings (`- key: val`).
  - Inline flow sequences (`[...]`) and flow mappings (`{...}`), including nested & empty forms.
  - Literal (`|`, `|-`) and folded (`>`, `>-`) block scalars.
  - Core Schema scalar typing (`null`/`~`, booleans, strictly finite numbers, single/double-quoted strings with escapes, plain strings).
  - Full-line and inline `#` comments, `---`/`...` markers, CRLF normalization, and structured `YamlError { code, message, line }` diagnostics.
- **YAML 1.2 Serializer (`stringify`, `stringify_pretty`)**:
  - Clean block-style YAML with configurable indentation (default 2 spaces).
  - Automatic lossless quoting of ambiguous strings (`""`, `"true"`, `"null"`, `"42"`, `"a: b"`, multiline strings, whitespace-padded strings).

## Usage

Add `yaml` to your package's `spl.toml`:

```toml
[dependencies]
yaml = { path = "../../std/yaml" }
```

Import and use it in SPL:

```spl
import yaml::{YamlValue, parse, stringify, yaml_get, yaml_map, yaml_entry, yaml_str, yaml_num};

pub fn roundtrip() -> Result[string, Error] {
  let doc = yaml_map([
    yaml_entry("service", yaml_str("lunar")),
    yaml_entry("port", yaml_num(8080)),
  ]);
  let text = stringify(doc);
  let parsed = match parse(text) {
    Ok(v) => v,
    Err(e) => return Err({ code: e.code, message: e.message }),
  };
  match yaml_get(parsed, "service") {
    Some(YamlValue::YStr(s)) => Ok(s),
    _ => Err({ code: "Missing", message: "service key missing" }),
  }
}
```

## Verification

```bash
spl check std/yaml --all-tests
spl check std/yaml --target wasm-gc --all-tests
spl audit std/yaml
```
