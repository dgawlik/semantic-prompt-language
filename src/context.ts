import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractJsPackageBindings } from "./js_binder.js";
import { ResolveOptions, findPackageRoot, resolvePackageGraph } from "./package.js";
import { parse } from "./parser.js";

export interface ContextOptions extends ResolveOptions {
  depsOnly?: boolean;
  maxBytes?: number;
}

export interface DependencyContextInfo {
  name: string;
  lang: "spl" | "ts" | "js";
  source: string;
  exports: string[];
}

export interface LlmContextPayload {
  grammar: string;
  typingInvariants: string[];
  stdlibSummary: string[];
  dependencies: DependencyContextInfo[];
  markdown: string;
}

export const TYPING_INVARIANTS: string[] = [
  "Algebraic Subtyping lattice: Object is top (T <: Object); Never is bottom (Never <: T); unions A | B and intersections A & B.",
  "Pony/Pyret flat binary operators: NEVER mix distinct binary operators without explicit parentheses (`1 + (2 * 3)`, `(x < 10) and (y > 0)`); NEVER chain comparisons (`a < b < c` is a compile error).",
  "Immutable primitives (`number`, `string`, `boolean`, `bigint`, `symbol`, `Null`); `number` is strictly finite IEEE-754 float64 (`NaN`/`Infinity` forbidden; `-0` normalized to `0`; div-by-zero traps, use `.checked_div()`).",
  "`Array[T]` is strictly invariant (`Array[number]` is NOT `Array[Object]`). Mutable struct/record fields are write-invariant (`mut`) and read-covariant (`readonly`).",
  "HM Value Restriction: empty mutable allocations (`let xs = []`) are monomorphic until constrained by use or explicit annotation.",
  "Nominal structs are isolated from each other (`Admin` != `User`), yet structurally satisfy row constraints (`{ readonly name: string, .. }`).",
  "Binary operator traits (`+`, `-`, `==`, `<`) reject un-narrowed union operands (`number | string`); narrow with `match` first.",
  "ADTs (`enum`) are nominally tagged and have immutable covariant payloads; `match` must be exhaustive (guarded arms `if cond` do NOT satisfy exhaustiveness).",
  "Safe indexing: `arr[i]` returns `Option[T]` (`Some(v)` / `None`), never `undefined`. Statement `arr[i] = v;` traps on OOB; `arr.set(i, v)` returns `Result[Null, BoundsError]`.",
  "Conversions are explicit: infallible `.to[string]()`, fallible `.try_to[number]()` -> `Result[T, Error]`. Propagate `Option`/`Result` with `?`.",
  "Block expressions: last expression without `;` is the block value; trailing `;` evaluates to `null: Null`.",
  "UFCS priority: inherent/interface/trait method -> free fn in scope; call field closures as `(obj.field)(args)`.",
  "Effects (`fs`, `net`, `proc`, `env`, `clock`, `rand`, `io`, `ffi`, `ffi_async`, and custom `effect`/`async effect`) are inferred automatically with automatic `async` lowering.",
  "Tests deny unmocked effects by default: wrap effectful calls inside `with_effects { fs: { ... } } { ... }`.",
];

export const STDLIB_SUMMARY: string[] = [
  "Core ADTs: Option[T] { Some(T), None }, Result[T, E] { Ok(T), Err(E) }, Ordering { Less, Equal, Greater }",
  "Object methods (on ALL values incl. primitives): .meta() -> TypeInfo, .type_name() -> string, .to_string() -> string, .to[U]() -> U, .try_to[U]() -> Result[U, Error], .to_js() -> JsValue",
  "Numeric methods (`number`, `bigint`): .is_zero() -> boolean, .sign() -> number, .abs() -> Self; `number` math: .floor(), .ceil(), .round(), .sqrt(), .checked_add/sub/mul/div/rem/pow(b) -> Option[number], .checked_sqrt() -> Option[number]",
  "String methods: .len() -> number, .trim(), .to_upper(), .to_lower(), .split(sep) -> Array[string], .contains/starts_with/ends_with(s) -> boolean",
  "Array[T] methods: arr[i] -> Option[T], .get(i) -> Option[T], .set(i, v) -> Result[Null, Error], .len() -> number, .push(v) -> Null, .pop() -> Option[T], .map(f), .filter(f); free HOFs: map(arr, f), filter(arr, f), len(arr)",
  "Option / Result helpers: .is_some(), .is_none(), .is_ok(), .is_err(), .unwrap_or(fallback)",
  "Collections & JSON: Map[K, V]() (.get/.set/.has/.len), Set[T]() (.add/.has/.len), json_parse(s) -> Result[Object, Error], json_stringify(v) -> Result[string, Error]",
  "Reflection & FFI: meta[T]() -> TypeInfo (.name, .module, .kind, .fields, .construct(args) -> Result[Object, Error]), from_js[T](raw) -> Result[T, Error], to_js(v) -> JsValue, JsRef(raw)",
  "Testing & Traps: assert(cond), assert_eq(a, b), panic(msg) -> Never",
  "Built-in Effects: fs.{read_file, write_file, exists} [async], net.{fetch} [async], proc.{run} [async], env.{get} [sync], clock.{now_ms} [sync], rand.{next} [sync], io.{println} [sync]",
];

function locateGrammarFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve("grammar/spl_v6.ebnf"),
    path.resolve(here, "../../grammar/spl_v6.ebnf"),
    path.resolve(here, "../grammar/spl_v6.ebnf"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return fs.readFileSync(c, "utf8");
  }
  return "(* grammar/spl_v6.ebnf not found *)";
}

function summarizeSplPackageExports(pkgDir: string): string[] {
  const srcDir = path.join(pkgDir, "src");
  if (!fs.existsSync(srcDir)) return [];
  const exports: string[] = [];

  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.name.endsWith(".spl")) {
        try {
          const ast = parse(fs.readFileSync(full, "utf8"));
          const rel = path.relative(srcDir, full).replace(/\\/g, "/");
          for (const d of ast.decls) {
            if (d.kind === "impl" || d.kind === "test" || !d.isPub) continue;
            switch (d.kind) {
              case "fn": {
                const params = d.params.map((p) => `${p.name}${p.type ? ": ..." : ""}`).join(", ");
                const eff = d.effectCap ? ` -[${d.effectCap.join(", ")}]->` : " ->";
                exports.push(`[${rel}] pub fn ${d.name}(${params})${eff} ...`);
                break;
              }
              case "struct":
                exports.push(`[${rel}] pub struct ${d.name} { ${d.fields.map((f) => f.name).join(", ")} }`);
                break;
              case "enum":
                exports.push(`[${rel}] pub enum ${d.name} { ${d.variants.map((v) => v.name).join(", ")} }`);
                break;
              case "trait":
                exports.push(`[${rel}] pub trait ${d.name} { ${d.methods.map((m) => m.name).join(", ")} }`);
                break;
              case "effect":
                exports.push(`[${rel}] pub ${d.isAsync ? "async " : ""}effect ${d.name} { ${d.methods.map((m) => m.name).join(", ")} }`);
                break;
              case "type_alias":
                exports.push(`[${rel}] pub type ${d.name}`);
                break;
              case "extern_fn":
                exports.push(`[${rel}] pub ${d.isAsync ? "async " : ""}extern fn ${d.name}(...)`);
                break;
            }
          }
        } catch {
          // ignore unparseable scratch file
        }
      }
    }
  };

  walk(srcDir);
  return exports;
}

export async function generateLlmContext(
  targetPath: string,
  options: ContextOptions = {}
): Promise<LlmContextPayload> {
  const grammar = options.depsOnly ? "" : locateGrammarFile();
  const dependencies: DependencyContextInfo[] = [];

  const pkgRoot = findPackageRoot(targetPath);
  if (pkgRoot) {
    const graph = await resolvePackageGraph(pkgRoot, options);
    for (const pkg of graph.packages.values()) {
      if (pkg.name === graph.root.name) continue;
      if (pkg.lang === "spl") {
        dependencies.push({
          name: pkg.name,
          lang: "spl",
          source: pkg.source,
          exports: summarizeSplPackageExports(pkg.rootDir),
        });
      } else {
        const bindings = extractJsPackageBindings(pkg.name, pkg.rootDir);
        dependencies.push({
          name: pkg.name,
          lang: pkg.lang,
          source: pkg.source,
          exports: bindings.exports.map((e) => (e.note ? `${e.signature} // ${e.note}` : e.signature)),
        });
      }
    }
  }

  const mdParts: string[] = [];
  if (!options.depsOnly) {
    mdParts.push("# SPL v6 Authoring Context", "");
    mdParts.push("## Typing Invariants & Soundness Rules", ...TYPING_INVARIANTS.map((r) => `- ${r}`), "");
    mdParts.push("## Standard Library & Core Effects", ...STDLIB_SUMMARY.map((s) => `- ${s}`), "");
    mdParts.push("## EBNF Grammar (grammar/spl_v6.ebnf)", "```ebnf", grammar.trim(), "```", "");
  }

  mdParts.push("## Resolved Package Dependencies");
  if (dependencies.length === 0) {
    mdParts.push("_No external dependencies declared._");
  } else {
    for (const dep of dependencies) {
      mdParts.push(`### \`${dep.name}\` (${dep.lang}, \`${dep.source}\`)`);
      if (dep.exports.length === 0) {
        mdParts.push("- _(no exported symbols detected)_");
      } else {
        for (const exp of dep.exports) mdParts.push(`- \`${exp}\``);
      }
      mdParts.push("");
    }
  }

  let markdown = mdParts.join("\n");
  if (options.maxBytes && Buffer.byteLength(markdown, "utf8") > options.maxBytes) {
    markdown = Buffer.from(markdown, "utf8").subarray(0, options.maxBytes).toString("utf8") + "\n... [truncated]\n";
  }

  return {
    grammar,
    typingInvariants: options.depsOnly ? [] : TYPING_INVARIANTS,
    stdlibSummary: options.depsOnly ? [] : STDLIB_SUMMARY,
    dependencies,
    markdown,
  };
}
