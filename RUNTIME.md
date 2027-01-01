# SPL v6 Runtime, Package Toolchain & LLM Skill Specification

> **Status**: Specification (v6 — Companion to [SPEC.md](SPEC.md))  
> **Scope**: Package management (`spl.toml` / `spl.lock`), multi-file module linking, JS/TS dependency binding generation, effect auditing, test/check execution, runnable packaging, and the repository LLM authoring skill.

---

## 1. Overview & Goals

While [SPEC.md](SPEC.md) defines the SPL v6 language semantics and core runtime invariants, this document specifies the **SPL v6 developer toolchain and package host**:

1. **Package Lifecycle**: Initialize (`spl init`), resolve/lock (`spl install`, `spl update`), compile (`spl build`), check + test (`spl check`), run tests (`spl test`), and execute runnable apps (`spl run`).
2. **Flexible Dependency Sources**: Point dependencies directly at **local folders**, **GitHub repositories**, or **`.zip` archives** (local or HTTPS), supporting both SPL packages and JS/TS packages seamlessly.
3. **Informational Effect Auditing**: Inspect the complete transitive effect tree across packages, modules, functions, and FFI boundaries (`spl audit`), with lockfile effect-diff detection (`--diff`) and optional CI gates (`--deny`).
4. **Typecheck + Test Gate (`spl check`)**: Single verification command that links, typechecks, and runs all root package unit tests deterministically offline with per-test timeouts.
5. **First-Class LLM Skill**: A repository-bundled Agent Skill (`skills/spl-lang/SKILL.md`) paired with `spl context` that grounds LLMs in the authoritative EBNF grammar, typing invariants, standard library, and live definitions of every SPL and JS/TS dependency.

---

## 2. Package Model & Manifest (`spl.toml`)

### 2.1 Package Kinds & Directory Layout

Every SPL package is a directory containing a `spl.toml` manifest:

```text
my_pkg/
├── spl.toml          # Package manifest (name, version, kind, dependencies)
├── spl.lock          # Deterministic lockfile (commits, content hashes, effect digests)
├── src/
│   ├── main.spl      # Entry module for kind = "app" (must export `pub fn main`)
│   ├── lib.spl       # Root module for kind = "lib"
│   ├── utils.spl     # Submodule imported via `import self::utils;`
│   └── net/
│       └── mod.spl   # Nested submodule imported via `import self::net;`
└── dist/             # Compiled ESM .js, .d.ts, and .effects.json output (`spl build`)
```

- **Runnable Application (`kind = "app"`)**: Requires `src/main.spl` (or custom `[package].entry`) exporting `pub fn main() -> R` (where `R` may be `Null`, any value, or `Result[T, E]`). Runnable via `spl run`.
- **Reusable Library (`kind = "lib"`)**: Requires `src/lib.spl` exporting its public symbols via `pub`. Not runnable via bare `spl run` (refused with a clear diagnostic directing the user to `spl test`, `spl check`, or `spl run --fn <name>`).

### 2.2 Manifest Schema (`spl.toml`)

```toml
[package]
name = "order_service"
version = "0.1.0"
kind = "app"               # "app" (default) | "lib"
entry = "src/main.spl"     # optional; defaults to src/main.spl (app) or src/lib.spl (lib)

[test]
timeout_ms = 5000          # default per-test timeout (ms)

[dependencies]
# 1. Local folder (SPL package or JS/TS package; auto-detected)
pricing = { path = "../pricing_lib" }

# 2. GitHub repository (tag, branch, or 40-char commit SHA; optional monorepo subdir)
http_kit = { github = "acme/spl-http-kit", ref = "v1.2.0" }
mono_sub = { github = "acme/monorepo", ref = "main", subdir = "packages/auth" }

# 3. Zip archive (local file path or HTTPS URL; optional integrity sha256 & subdir)
vendor_csv = { zip = "./vendor/csv-0.4.0.zip" }
remote_lib = { zip = "https://example.com/releases/lib-1.0.zip", sha256 = "e3b0c44..." }

# 4. JS/TS dependency (auto-detected via package.json / .d.ts / .ts / .js, or explicit lang)
date_fns_lite = { path = "./js_helpers", lang = "ts" }
```

**Package Language Auto-Detection**:
- Contains `spl.toml` → **SPL package** (`lang = "spl"`).
- Otherwise contains `package.json`, `*.d.ts`, `*.ts`, or `*.js` / `*.mjs` → **JS/TS package** (`lang = "ts"` or `"js"`).
- If neither is found, dependency resolution fails with `E_INVALID_PACKAGE`.

---

## 3. Dependency Resolution, Caching, Security & Lockfile (`spl.lock`)

### 3.1 Single-Version Resolution & Acyclic Graph

- **Single-Version Rule**: Each logical dependency name resolves to **one** concrete package version across the entire dependency graph. If two transitive packages pin conflicting sources/commits for the same package name, resolution fails with `E_DEP_CONFLICT` until unified via an explicit entry in the root `spl.toml`.
- **Acyclic Package & Module DAG**: Circular package dependencies and circular module imports (`a -> b -> a`) are compile-time errors (`E_IMPORT_CYCLE`).

### 3.2 Global Content-Addressed Cache & Archive Security

- **Cache Location**: Remote GitHub repositories and downloaded/extracted `.zip` archives are cached globally in `~/.spl/cache/` (overridable via `$SPL_CACHE_DIR`), keyed by resolved commit SHA or archive SHA-256. Local `path` dependencies are read directly in place without copying.
- **Transport Security**: Remote zip URLs must use `https://` (plain `http://` is rejected except for `localhost` / `127.0.0.1`).
- **Archive Hardening (Zip-Slip, Symlinks & Zip-Bombs)**:
  - Reject any zip entry containing absolute paths (`/etc/...`, `C:\...`), `..` parent traversal segments, or NUL bytes (`E_UNSAFE_ARCHIVE`).
  - Reject symlinks inside zip archives or extracted packages that target paths outside the package root (`E_UNSAFE_SYMLINK`).
  - Enforce decompression limits (default: max `100 MB` uncompressed size, max `10,000` files, max `100:1` compression ratio) to prevent zip-bomb DoS (`E_ARCHIVE_LIMIT`).

### 3.3 Deterministic Lockfile (`spl.lock`)

`spl.lock` is generated/updated by `spl install` and `spl update`, pinning exact provenance and audited effect digests for every resolved dependency:

```toml
lockfile_version = 1

[[package]]
name = "http_kit"
lang = "spl"
source = "github:acme/spl-http-kit"
ref = "v1.2.0"
commit_sha = "8f4a9c2e1b..."
source_sha256 = "d7a8fbb307..."
effects = ["net"]
effects_sha256 = "3a1f09b2..."
```

- `source_sha256`: Canonical SHA-256 computed over sorted relative file paths and UTF-8 bytes of all package source files.
- `effects` & `effects_sha256`: Sorted list and digest of all effects inferred across the package (for JS/TS packages, includes `ffi` / `ffi_async`).
- `--frozen` mode fails immediately if `spl.lock` is missing or any resolved commit/hash diverges from the lockfile.

---

## 4. Multi-File Module Linking & Visibility

### 4.1 Import Resolution Rules

1. **Intra-Package Submodules**:
   - `import self::foo;` resolves to `src/foo.spl` or `src/foo/mod.spl`.
   - `import self::foo::{Bar, baz};` imports specific `pub` symbols into local scope.
   - `import self::foo as f;` binds the module namespace to alias `f`.
2. **External Dependencies**:
   - `import pricing;` imports the root module (`src/lib.spl` for SPL, or generated entry module for JS/TS) of dependency `pricing` declared in `spl.toml`.
   - `import pricing::tax;` imports submodule `tax` from dependency `pricing`.
3. **Visibility**:
   - Only `pub` declarations (`pub fn`, `pub struct`, `pub enum`, `pub trait`, `pub effect`, `pub type`, `pub extern fn`) are accessible outside their defining module.
   - Trait coherence and orphan rules ([SPEC.md §3.1](SPEC.md)) hold globally across the linked package graph.

---

## 5. Auto-Generated JS/TS Dependency Bindings

When an SPL package depends on a JS/TS folder, GitHub repository, or `.zip`, the toolchain inspects the dependency's public exports (using the TypeScript compiler API: `.d.ts` → `.ts` → `.js`/`.mjs`) and synthesizes **100% sound SPL FFI bindings** wrapped in `FromJs`/`ToJs` ([SPEC.md §8.1](SPEC.md)).

### 5.1 Sound TypeScript/JavaScript → SPL Type Mapping

| TS / JS Construct | Generated SPL Binding | Runtime FFI Semantics |
| --- | --- | --- |
| `number` | `number` | Finite-checked by `FromJs`; rejects `NaN`/`±Infinity`; normalizes `-0`. |
| `string`, `boolean`, `bigint`, `symbol` | `string`, `boolean`, `bigint`, `symbol` | Exact primitive validation. |
| `null`, `void` | `Null` | JS `undefined` from `void` return normalizes to `null`. |
| `T \| undefined`, optional `x?: T` | `Option[T]` | `None` ↔ JS `undefined`; `Some(v)` ↔ validated `v`. |
| `T[]`, `Array<T>`, `readonly T[]` | `Array[T]` | Iterative cycle-safe deep clone on `FromJs`/`ToJs`. |
| Tuple `[A, B]` | `(A, B)` | Exact arity & element validation. |
| Plain data `interface` / object literal | Nominal `struct` / structural record | Required fields validated; optional fields mapped to `Option[T]`. |
| `Promise<T>` return | `async extern fn ... -> T` | Infers `ffi_async` effect; auto-awaited; returns `Result[T, FfiError]`. |
| Synchronous JS/TS function | `extern fn ... -> T` | Infers `ffi` effect; catches JS exceptions into `Result[T, FfiError]`. |
| Stateful JS class (`Date`, `Stream`, `class Foo`) | Opaque `JsRef[Foo]` | Zero-copy handle; methods exposed as FFI calls with boundary validation. |
| `any`, `unknown`, untyped `.js` exports, conditional/mapped types, complex overloads | `JsValue` | Sound fallback (never emits an unchecked/unsound cast); annotated with a diagnostic note in generated bindings & `spl context`. |

---

## 6. CLI Commands & Runtime Host Workflows

All commands operate on the current package directory (auto-discovering `spl.toml` walking upward) or an explicit `[path]` (package directory or single `.spl` file).

| Command | Behavior |
| --- | --- |
| `spl init [dir] [--app \| --lib] [--name <pkg>]` | Scaffolds `spl.toml`, `src/main.spl` (`--app`, default) or `src/lib.spl` (`--lib`), starter unit test, and `.gitignore`. |
| `spl install [--frozen]` | Resolves dependencies (folders, GitHub, zips), verifies security guards & hashes, analyzes effects, and writes/verifies `spl.lock`. |
| `spl update [dep]` | Re-resolves remote GitHub refs / zip archives, updates `spl.lock`, and prints any effect diff introduced by updated dependencies. |
| `spl check [path] [--all-tests] [--no-tests] [--timeout <ms>]` | **Primary verification gate**: links package graph + auto-generated JS/TS bindings, runs full Algebraic Subtyping & effect-cap check, and executes **all root package `test` blocks** under denied-by-default effects with per-test timeout (default `5000ms`). `--all-tests` includes dependency tests; `--no-tests` skips test execution for fast IDE diagnostics. |
| `spl test [path] [--filter <pat>] [--all] [--timeout <ms>]` | Runs SPL `test` blocks under `createDeniedTestFx()` (requiring explicit `with_effects` mocks). Fails with `SplTrap::UnmockedEffect` or timeout error on violation. |
| `spl build [path] [--out <dir>]` | Compiles the package graph to standalone ESM `.js`, TypeScript `.d.ts`, `.effects.json` manifest, and runtime shim in `dist/` (or `--out`). |
| `spl run [path] [--fn <name>] [--args <json>] [-- <app-args...>]` | Executes a runnable `app` package's `pub fn main()` (awaiting if async). Rejects `lib` packages unless `--fn <name>` is given. Exit codes: `0` on clean return or `Result::Ok`; non-zero on `Result::Err` or `SplTrap` (printing structured trap/error details to stderr). |
| `spl audit [path] [--diff] [--json] [--deny <eff>]` | **Informational effect auditor**: displays the complete transitive effect tree (`package -> module -> function -> effects`), including JS/TS `ffi`/`ffi_async` boundaries. `--diff` highlights effects added/removed compared to `spl.lock`. `--deny <eff>` (repeatable) exits non-zero in CI if denied effects appear anywhere in the graph. |
| `spl context [path] [--json] [--deps-only] [--max-bytes <n>]` | Generates compact, deterministic LLM context containing EBNF grammar, typing invariants, standard library signatures, and resolved public APIs of all SPL and JS/TS dependencies. |
| `spl inspect [path] [--json]` | Prints inferred function signatures, nominal types, effects, and reflection descriptors for a file or package. |

---

## 7. Repository LLM Skill (`skills/spl-lang/SKILL.md`)

The repository includes an Agent Skill at **`skills/spl-lang/SKILL.md`** that teaches LLMs how to write idiomatic, sound SPL v6 code on the first try.

### 7.1 Required Skill Contents

1. **Authoritative EBNF Grammar**: References and summarizes [grammar/spl_v6.ebnf](grammar/spl_v6.ebnf) so the LLM follows exact SPL v6 syntax (especially Pony/Pyret flat binary operators, expression blocks, UFCS, and `match` arms).
2. **Typing Invariants & Soundness Rules**: Concise checklist of every rule from [SPEC.md §2–§9](SPEC.md):
   - No mixing distinct binary operators without parentheses; no chained comparisons (`a < b < c`).
   - `Array[T]` is invariant; mutable fields are write-invariant / read-covariant; Value Restriction on `let xs = []`.
   - Narrow unions (`number | string`) before binary operators (`+`, `==`, `<`).
   - `arr[i]` returns `Option[T]`; fallible conversions use `.try_to[T]()`; `?` propagates `Option`/`Result`.
   - Exhaustive `match` (guards do not satisfy exhaustiveness); `with_effects` mocks required in `test` blocks.
3. **Standard Library Reference**: Exact signatures for `Option`, `Result`, `Ordering`, `Array`, `string`, `number`/`checked_*`, `bigint`, `Map`, `Set`, `json_parse`/`json_stringify`, `meta`/`meta[T]`, `from_js`/`to_js`, `JsRef`, and core effects (`fs`, `net`, `proc`, `env`, `clock`, `rand`, `io`).
4. **Live Dependency Discovery Workflow**:
   - Instructs the LLM to run **`spl context`** (or read `spl.toml` + resolved SPL modules and JS/TS `.d.ts`/`.ts`/`.js` definitions) before writing code so it uses exact, verified APIs from every folder/GitHub/zip dependency—including auto-generated JS/TS FFI bindings.
   - Instructs the LLM to validate every change with **`spl check`** (verifying both static types and mocked unit tests) and review side effects with **`spl audit`**.

### 7.2 Single-Source-of-Truth Guarantee

- `spl context` reads [grammar/spl_v6.ebnf](grammar/spl_v6.ebnf), the compiler's built-in stdlib catalog, and the live resolved dependency graph (SPL AST exports + TypeScript compiler API extraction for JS/TS dependencies), eliminating manual documentation drift.

---

## 8. Corner-Case & Operational Verification Matrix

| Corner Case / Hazard | Risk if Unresolved | Normative Mitigation in `RUNTIME.md` |
| --- | --- | --- |
| Mutable GitHub branch / remote zip drift | Silent supply-chain changes or unreviewed new effects | `spl.lock` pins exact `commit_sha`, `source_sha256`, `effects`, `effects_sha256`; `spl audit --diff` flags new effects; `--frozen` rejects drift (§3.3, §6) |
| Zip-slip (`../../etc/passwd`) & escaping symlinks | Arbitrary file write/read outside cache dir | Strict entry-path validation & symlink rejection on extraction (§3.2) |
| Zip-bomb archive | Disk/memory exhaustion during `spl install` | Uncompressed byte cap (`100 MB`), file-count cap (`10,000`), and ratio cap (§3.2) |
| Diamond dependency version conflict | Nominal type mismatch (`utils::Id` v1 ≠ v2) | Single-version resolution per package name; conflict fails with `E_DEP_CONFLICT` until unified in root `spl.toml` (§3.1) |
| Circular module imports (`a -> b -> a`) | Divergent type/effect inference & JS TDZ errors | Strict acyclic module DAG; cycles rejected with `E_IMPORT_CYCLE` (§3.1) |
| Hanging `loop {}` inside test during `spl check` | `spl check` hangs indefinitely | Per-test timeout (default `5000ms`, configurable via `[test].timeout_ms` or `--timeout`) (§6) |
| Unmocked I/O in tests during `spl check` | Flaky, non-deterministic, or destructive checks | Tests run under `createDeniedTestFx()` and static unmocked-effect denial (§6, SPEC §5.3) |
| JS/TS `undefined`, classes & complex TS types | Soundness leak into SPL core | Sound auto-mapping: `T \| undefined -> Option[T]`, classes `-> JsRef[Class]`, complex/untyped `-> JsValue`, all wrapped in `FromJs`/`ToJs` + `Result` (§5.1) |
| Calling `spl run` on a library package | Confusing crash looking for `main()` | `kind = "lib"` rejected cleanly by bare `spl run` with actionable hint (§2.1, §6) |
| Stale LLM skill docs vs evolving stdlib/deps | LLM hallucinates outdated APIs or JS signatures | `skills/spl-lang/SKILL.md` references `grammar/spl_v6.ebnf` and invokes live `spl context` over resolved SPL + JS/TS deps (§7) |
