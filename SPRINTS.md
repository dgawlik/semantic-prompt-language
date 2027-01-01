# SPL v6 Implementation Sprints

Concentric evolutionary implementation plan derived from [SPEC.md](SPEC.md).

## Sprint 1: Core Runtime, Lexer, AST & Parser (MVP Core)
- [x] Replace legacy SPL v5 `src/` and `test/` modules and update `package.json` for SPL v6
- [x] Implement SPL v6 safe core runtime (`src/runtime.ts`): `SplTrap`, `SplFfiError`, finite `number` arithmetic + `checked_*`, `Option`/`Result`/`Ordering`, `[SPL_META]` zero-wrapper reflection & type-checked `construct`, safe `Array`/`Map`/`Set`/`String`/`Json` shims, cycle-safe `FromJs`/`ToJs`, `JsRef`, FFI export wrappers, scoped effect context (`__fx`, `with_effects`, denied test default)
- [x] Implement SPL v6 AST (`src/ast.ts`) and Lexer (`src/lexer.ts`)
- [x] Implement SPL v6 Recursive-Descent Parser (`src/parser.ts`) including Pony/Pyret flat operators, block expressions, structs, enums, traits, impls, effects, `match`, UFCS, `with_effects`, `test`, `extern`
- [x] Add Sprint 1 unit tests (`test/parser.test.ts`, `test/runtime.test.ts`) and verify `npm test` passes

## Sprint 2: Algebraic Subtyping & Static Checker
- [x] Implement Algebraic Subtyping lattice & biunification solver (`src/types.ts`): `Object` top, `Never` bottom, built-in interface hierarchy, invariant `Array[T]`, `in`/`out` mutable field polarity, closed object shapes, covariant tuples/ADT payloads, unions/intersections, isorecursive nominal types, effect sets
- [x] Implement Static Checker (`src/checker.ts`): Value Restriction, trait coherence & orphan rules, sealed builtin impls, `From`/`To`/`TryFrom`/`TryTo` blankets, binary-trait union rejection, derived `!=` & `Ord`
- [x] Implement UFCS lookup priority & ambiguity errors, exhaustive pattern matching (guard exclusion, unreachable arms, flow-sensitive narrowing)
- [x] Implement whole-body effect inference, effect polymorphism, sync/async effect classification, `pub fn` effect cap verification, and `test`/`with_effects` checking
- [x] Add Sprint 2 checker & soundness rejection tests (`test/checker.test.ts`) and verify `npm test` passes

## Sprint 3: TS/JS Compiler Backend, `.d.ts` Emission & CLI
- [x] Implement SPL v6 -> JS/TS + `.d.ts` + effect manifest compiler (`src/codegen.ts`)
- [x] Implement uniform runtime dispatch (trait dictionaries, reified `TypeDescriptor` params, implicit `__fx` threading)
- [x] Implement automatic `async` lowering + dual sync/`$async` companion emission for effect-polymorphic HOFs
- [x] Implement compiler-generated FFI validation wrappers on exported `pub fn`, `match` lowering, `?` propagation, UFCS, `with_effects`, and `test` blocks
- [x] Implement public compiler API (`src/index.ts`) and CLI (`src/cli.ts`: `check`, `build`, `run`, `test`, `inspect`)
- [x] Add Sprint 3 end-to-end compilation & execution tests (`test/codegen_e2e.test.ts`) and verify `npm test` passes

## Sprint 4: Stress Testing & Final Verification
- [x] Add comprehensive stress-test suite (`test/stress_soundness.test.ts`) verifying all 18 soundness invariants & corner cases in SPEC §9
- [x] Run full `npm run typecheck`, `npm test`, and CLI smoke tests (`check`, `build`, `run`, `test`, `inspect`)
- [x] Verify all checkboxes in `SPRINTS.md` are complete and report results

---

# SPL v6 Runtime, Toolchain & Skill Sprints ([RUNTIME.md](RUNTIME.md))

## Sprint 5: Manifest (`spl.toml`), Secure ZIP, Resolver & Lockfile (`spl.lock`)
- [x] Implement zero-dependency TOML parser & serializer (`src/toml.ts`)
- [x] Implement pure-Node secure ZIP reader/writer (`src/zip.ts`) with zip-slip, symlink, and zip-bomb (size/count/ratio) guards
- [x] Implement package manifest/lockfile & resolver (`src/package.ts`): `spl.toml` (`app`/`lib`), folders, GitHub repos, local/HTTPS `.zip` archives, global content-addressed cache (`$SPL_CACHE_DIR`), single-version conflict checks (`E_DEP_CONFLICT`), `source_sha256`, `--frozen`, and `spl init` scaffolding
- [x] Add Sprint 5 unit tests (`test/package_zip.test.ts`) and verify `npm test` passes

## Sprint 6: Sound JS/TS Auto-Binder & Multi-File Module Linker
- [x] Implement sound JS/TS dependency binder (`src/js_binder.ts`) mapping `.d.ts`/`.ts`/`.js` exports per RUNTIME §5.1 (`void -> Null`, `T | undefined -> Option[T]`, `Promise<T> -> async extern`, classes `-> JsRef`, untyped/complex `-> JsValue`)
- [x] Update `src/runtime.ts` FFI boundary to support `Option[T]` ↔ JS `undefined` marshaling cleanly
- [x] Implement multi-file package linker (`src/linker.ts`): `import self::...` & `import dep::...`, strict acyclic module DAG (`E_IMPORT_CYCLE`), `pub` visibility enforcement (`E_PRIVATE_SYMBOL`), and runtime JS dependency binding
- [x] Add Sprint 6 tests (`test/linker_js_interop.test.ts`) and verify `npm test` passes

## Sprint 7: Informational Effect Auditor, LLM Context, Agent Skill & Full CLI
- [x] Implement informational effect auditor (`src/audit.ts`): transitive effect tree, lockfile `--diff`, `--json`, and CI `--deny <effect>` flag
- [x] Implement live LLM context generator (`src/context.ts`) and repository Agent Skill (`skills/spl-lang/SKILL.md`)
- [x] Upgrade CLI (`src/cli.ts`) and public API (`src/index.ts`) with full package support for `init`, `install`, `update`, `check` (typecheck + root tests with per-test timeout, `--all-tests`, `--no-tests`), `test`, `build`, `run` (`app` vs `lib`, exit codes), `audit`, `context`, and `inspect`
- [x] Verify Sprint 7 builds cleanly and existing tests remain green

## Sprint 8: Stress-Testing All RUNTIME.md Invariants & Corner Cases
- [x] Add comprehensive stress-test suite (`test/runtime_toolchain.test.ts`) covering every row of RUNTIME.md §8 (zip-slip, zip-bomb, symlinks, HTTP rejection, diamond conflicts, circular imports, private visibility, hanging test timeout in `spl check`, `spl audit --diff` & `--deny`, `lib` vs `app` `spl run`, JS/TS live calls, `spl context` & `skills/spl-lang/SKILL.md`)
- [x] Run full `npm run typecheck`, `npm test`, and end-to-end CLI workflow checks
- [x] Check off all checkboxes in `SPRINTS.md` and report results
