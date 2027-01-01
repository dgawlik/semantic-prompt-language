# `std/toml` — Pure SPL v6 TOML v1.0 Reader

A zero-dependency, 100% `[pure]` SPL v6 library package for reading TOML v1.0 documents (including `spl.toml` manifests and `spl.lock` lockfiles). Runs identically on both ESM JS and native WasmGC (`--target wasm-gc`).

## Features

- **Data Model**: `TomlValue` (`TBool`, `TNum`, `TStr`, `TDateTime`, `TArray`, `TTable`), `TomlEntry`, `TomlError`, plus accessors (`toml_get`, `toml_get_path`, `toml_at`, `toml_as_*`, `toml_eq`).
- **TOML v1.0 Reader (`parse`)**:
  - Top-level key/value pairs, bare & quoted keys, dotted keys (`a.b.c = 1`, `site."spl.dev" = true`).
  - Table headers (`[package]`, `[a.b]`) and array-of-tables headers (`[[package]]`).
  - Multiline arrays with comments and trailing commas, plus nested inline tables (`{ ... }`).
  - Basic (`"..."`), literal (`'...'`), multiline basic (`"""..."""`), and multiline literal (`'''...'''`) strings.
  - Booleans, underscore-separated ints/floats, `0x` hex / `0o` octal / `0b` binary integers, and ISO-8601 dates/times/datetimes.
  - Structured `TomlError { code, message, line }` diagnostics for duplicate keys, syntax errors, and conflicting paths.

## Usage

Add `toml` to your package's `spl.toml`:

```toml
[dependencies]
toml = { path = "../../std/toml" }
```

Import and read TOML in SPL:

```spl
import toml::{TomlValue, parse, toml_get_path};

pub fn read_pkg_name(raw: string) -> Result[string, Error] {
  let doc = match parse(raw) {
    Ok(v) => v,
    Err(e) => return Err({ code: e.code, message: e.message }),
  };
  match toml_get_path(doc, "package.name") {
    Some(TomlValue::TStr(name)) => Ok(name),
    _ => Err({ code: "Missing", message: "package.name not found" }),
  }
}
```

## Verification

```bash
spl check std/toml --all-tests
spl check std/toml --target wasm-gc --all-tests
spl audit std/toml
```
