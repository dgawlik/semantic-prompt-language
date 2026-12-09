export interface TocItem {
  id: string;
  num: string;
  label: string;
}

export const DOCS_TOC: TocItem[] = [
  { id: "inner-workings", num: "00", label: "Inner Workings" },
  { id: "syntax", num: "01", label: "SPL Language Syntax" },
  { id: "builtins", num: "01B", label: "Builtins & Effects" },
  { id: "cfg-translation", num: "02", label: "CFG & Translation" },
  { id: "runtime-audit", num: "02B", label: "Runtime, SHA-256 & Audit" },
  { id: "multimodule", num: "03", label: "Multi-Module Projects" },
  { id: "catalog", num: "04", label: "catalog.toml & Security" },
  { id: "transpilation", num: "05", label: "TS & Python Build" },
  { id: "cli", num: "06", label: "Command Line" },
  { id: "openapi", num: "07", label: "OpenAPI Imports" },
  { id: "mcp", num: "08", label: "MCP Integration" },
  { id: "tracing-replay", num: "09", label: "Tracing & Replay" },
  { id: "refactoring", num: "10", label: "Safe Refactoring" },
];

export const SRC_MODULE_MAP = [
  {
    mod: "src/lexer.ts & src/parser.ts",
    role: "UTF-8 BOM rejection, CRLF normalization, template brace tracking, and recursive-descent parsing into ProgramAst (also lowers legacy top-level scripts into fn main).",
  },
  {
    mod: "src/types.ts & src/checker.ts",
    role: "Strict type system, non-recursive aliases, optional fields, tagged unions, flow-sensitive nullability narrowing, exhaustiveness, E_UNUSED_RESULT, and static catalog verification.",
  },
  {
    mod: "src/canonical.ts & src/builtins.ts",
    role: "Checked 64-bit BigInt math, finite float normalization (-0.0 -> 0.0), code-point key sorting, pure value cloning, logical byte accounting, sha256Hex, and all pure stdlib builtins.",
  },
  {
    mod: "src/lark_grammar.ts",
    role: "Lookaround-free llguidance Lark CFG (grammar/spl_v5.lark), trie-based keyword-excluding identifier DFA regexes, and buildCatalogLarkGrammar specialization.",
  },
  {
    mod: "src/toml.ts & src/catalog.ts",
    role: "Zero-dependency TOML 1.0 parser (with inline table immutability), shorthand-to-canonical SignatureCatalog normalization, [workflow] extraction, and catalog_sha256.",
  },
  {
    mod: "src/package.ts & src/linker.ts",
    role: "Manifest resolution (spl.toml / catalog.toml), buildAttenuatedCatalog, validateDependencyDeclaredCapabilities, ~/.spl/cache, sparse registry .splpkg, spl.lock, and __pkg_ AST mangling.",
  },
  {
    mod: "src/refactor.ts",
    role: "Host-side Symbol, Call, Type & Capability Graph, span-based text splicing, deterministic cross-package rename & move, and AI refactor invariant verification.",
  },
  {
    mod: "src/interpreter.ts",
    role: "Direct Node.js AST interpreter: deterministic logical limits, value isolation, transactional state commit/rollback, sensitive header redaction, NormativeTrace, WAL, and strict replay.",
  },
  {
    mod: "src/openapi.ts",
    role: "Zero-dependency YAML 1.2 subset + JSON parser, OpenAPI 3.x schema compiler, exploded & comma-joined query serialization, client package generator, and manifest auto-wiring.",
  },
  {
    mod: "src/transpile.ts & src/transpile_runtime.ts",
    role: "Dual-target TypeScript & Python 3.10+ transpiler emitting standalone packages with zero-dependency _spl_runtime sidecars and baked DefaultSplHost.",
  },
  {
    mod: "src/host/* & src/cli.ts",
    role: "Sandboxed adapters (OpenAI Responses/Chat, virtual FS, SSRF web.fetch, quoted shell, JS tools, stdio/HTTP MCP client) plus the full spl CLI and interactive runner.",
  },
];

export const SYNTAX_MODULE_EXAMPLE = `module order_triage;

use pricing_pkg::{ apply_discount, DiscountResult };
use math_pkg::round_cents;

pub type Order = {
  id: Str,
  amount_cents: Int,
  note?: Str,                       // optional field (reads as Str?)
};

pub type ApiResult[T] = { ok: Bool, data?: T };  // rank-1 generic type alias

pub fn first[T](xs: List[T]) -> T? {             // monomorphized generic function
  if len(xs) == 0 { return null; }
  return xs[0];
}

pub type SingleLoc = { locationType: "Airport" | "City", locationCode: Str };
pub type ListLoc   = { locationType: "AirportList" | "CityList", locationCodes: List[Str] };
pub type Location  = SingleLoc | ListLoc;  // discriminated tagged record union

pub fn format_loc(loc: Location) -> Str {
  switch loc.locationType {
    case "Airport", "City": { return loc.locationCode; }
    case "AirportList", "CityList": { return str.join(loc.locationCodes, ","); }
  }
}

pub async fn evaluate(order: Order) -> { route: "auto" | "manual" | "reject", total_cents: Int } {
  let disc = apply_discount(order.amount_cents);
  let verdict = await model.decide(
    "classifier_default",
    "Classify order risk",
    ["auto", "manual", "reject"],
    #{ context: order, min_confidence: 0.75 }
  );
  let route = verdict ?? "manual";
  let note_tag = order.note ?? "none";
  sys.log(\`Order \${order.id}: \${route} (note=\${note_tag})\`);
  return #{ route, total_cents: round_cents(disc.final_cents) };
}`;

export const SYNTAX_CONTROL_FLOW_EXAMPLE = `// Pipes, lambdas, ranges, typed empty constructors & flow-sensitive narrowing
let mut acc = 0;
for i in 1..=10 { acc = acc + i; }

let empty_list = List[Str]();
let headers = Map[Str, Str]();

let page = try? await web.fetch(url, #{ method: "GET" });
if page == null or page.status != 200 {
  return empty_list;
}
// 'page' is narrowed to non-null automatically after the guard!
try {
  let decoded = json.parse(page.body) as ApiPayload;  // permissive external JSON cast
  return decoded.items
    |> seq.filter((x) => x.active)
    |> seq.sort_by((x) => x.price)
    |> seq.map((x) => x.id);
} catch err {
  sys.log("Decode failed:", err.code, err.message);
  return empty_list;
}`;

export const TYPE_SYSTEM_ROWS = [
  { spl: "Int / int", runtime: "bigint (checked int64)", notes: "Signed 64-bit integer; traps NUM_OVERFLOW / DIV_BY_ZERO. No implicit coercion to Float." },
  { spl: "Float / float", runtime: "number (finite f64)", notes: "NaN/±Infinity trap FLOAT_NON_FINITE; -0.0 normalizes to 0.0." },
  { spl: "Bool / Str / Null / Void", runtime: "boolean / string / null", notes: "Strings use Unicode code-point indexing and code-point comparison." },
  { spl: "Json / Error", runtime: "SplValue / SplErrorValue", notes: "Error = { code: Str, message: Str, retryable: Bool, details: Json }." },
  { spl: "List[T] / Map[Str, T]", runtime: "SplValue[] / SplObject", notes: "Pure value semantics (copy-on-mutation). Map keys sorted by Unicode code point." },
  { spl: "T?", runtime: "T | null", notes: "Explicit nullability; field-path & mutable-safe narrowing via != null, is, and/or guards, ??, ?." },
  { spl: "{ a: Int, b?: Str }", runtime: "SplObject", notes: "Closed record. Optional fields (b?: T) may be omitted and read as T?." },
  { spl: '"a" | "b" | RecA | RecB', runtime: "string / SplObject", notes: "String literal enums & discriminated tagged record unions (is / if / switch narrowing)." },
  { spl: "Box[T] / fn f[T](...)", runtime: "Monomorphized concrete types", notes: "Rank-1 generic type aliases & monomorphized generic functions with type inference and `is` checks." },
];

export interface BuiltinEntry {
  sig: string;
  pipeable?: boolean;
  async?: boolean;
  desc: string;
}

export interface BuiltinGroup {
  ns: string;
  subtitle: string;
  items: BuiltinEntry[];
}

export const BUILTIN_GROUPS: BuiltinGroup[] = [
  {
    ns: "Global Builtins",
    subtitle: "Top-level helpers available without a namespace prefix",
    items: [
      { sig: "len(val: Str | List | Map) -> Int", desc: "Return length of a string (Unicode code points), list (elements), or map/record (keys)." },
      { sig: "log(...values) -> Void", desc: "Emit a diagnostic log message without recording a trace effect." },
    ],
  },
  {
    ns: "str.*",
    subtitle: "Unicode code-point string standard library (all pipeable via |>)",
    items: [
      { sig: "str.trim(s: Str) -> Str", pipeable: true, desc: "Strip leading and trailing whitespace." },
      { sig: "str.lower(s: Str) -> Str", pipeable: true, desc: "Convert string to lowercase." },
      { sig: "str.upper(s: Str) -> Str", pipeable: true, desc: "Convert string to uppercase." },
      { sig: "str.len(s: Str) -> Int", pipeable: true, desc: "Number of Unicode code points in string." },
      { sig: "str.split(s: Str, sep: Str) -> List[Str]", pipeable: true, desc: "Split string by separator (empty sep splits into code points)." },
      { sig: "str.join(items: List[Str], sep: Str) -> Str", pipeable: true, desc: "Join a list of strings with a separator." },
      { sig: "str.contains(s: Str, sub: Str) -> Bool", pipeable: true, desc: "Check if string contains substring." },
      { sig: "str.starts_with(s: Str, prefix: Str) -> Bool", pipeable: true, desc: "Check if string starts with prefix." },
      { sig: "str.ends_with(s: Str, suffix: Str) -> Bool", pipeable: true, desc: "Check if string ends with suffix." },
      { sig: "str.slice(s: Str, start: Int, end: Int) -> Str", pipeable: true, desc: "Slice string by Unicode code-point indices [start, end)." },
      { sig: "str.replace(s: Str, old: Str, new: Str) -> Str", pipeable: true, desc: "Replace all occurrences of old with new." },
      { sig: "str.match(s: Str, pattern: Str) -> List[Str]", pipeable: true, desc: "Match regular expression (gu) and return capture groups (empty list if no match; raises REGEX_ERROR on invalid regex)." },
      { sig: "str.fmt(template: Str, ...values) -> Str", pipeable: true, desc: "Format template string with positional {} placeholders." },
      { sig: "str.base64_encode(s: Str) -> Str", pipeable: true, desc: "Encode UTF-8 string to standard RFC 4648 Base64." },
      { sig: "str.base64_decode(s: Str) -> Str", pipeable: true, desc: "Decode Base64 string to UTF-8 (raises recoverable ENCODING_ERROR on invalid input)." },
      { sig: "str.url_encode(s: Str) -> Str", pipeable: true, desc: "RFC 3986 percent-encode string for URLs/query params." },
      { sig: "str.parse_int(s: Str) -> Int?", pipeable: true, desc: "Parse decimal int64 or return null." },
      { sig: "str.parse_float(s: Str) -> Float?", pipeable: true, desc: "Parse finite float64 (normalizing -0.0 to 0.0) or return null." },
    ],
  },
  {
    ns: "seq.*",
    subtitle: "Pipe-friendly, value-semantic sequence & list transforms (all pipeable via |>)",
    items: [
      { sig: "seq.map(list: List[T], (x) => U) -> List[U]", pipeable: true, desc: "Transform every element in a list." },
      { sig: "seq.filter(list: List[T], (x) => Bool) -> List[T]", pipeable: true, desc: "Keep elements matching predicate." },
      { sig: "seq.flat_map(list: List[T], (x) => List[U]) -> List[U]", pipeable: true, desc: "Map each element to a list and flatten one level." },
      { sig: "seq.reduce(list: List[T], init: U, (acc, x) => U) -> U", pipeable: true, desc: "Fold a list into a single accumulated value." },
      { sig: "seq.sort_by(list: List[T], (x) => Key) -> List[T]", pipeable: true, desc: "Stable ascending sort by key lambda (Int, Float, Str, or Bool)." },
      { sig: "seq.group_by(list: List[T], (x) => Str) -> Map[Str, List[T]]", pipeable: true, desc: "Group elements into a canonical code-point-sorted Map[Str, List[T]] by string key." },
      { sig: "seq.find(list: List[T], (x) => Bool) -> T?", pipeable: true, desc: "Return the first element matching predicate, or null." },
      { sig: "seq.slice(list: List[T], start: Int, end: Int) -> List[T]", pipeable: true, desc: "Return cloned sub-list [start, end)." },
      { sig: "seq.concat(a: List[T], b: List[T]) -> List[T]", pipeable: true, desc: "Concatenate two lists of the same element type." },
      { sig: "seq.len(list: List[T]) -> Int", pipeable: true, desc: "Return number of elements in list." },
      { sig: "seq.unique(list: List[T]) -> List[T]", pipeable: true, desc: "Deduplicate list preserving first-seen order via deep structural equality." },
    ],
  },
  {
    ns: "rec.*",
    subtitle: "Immutable record & map helpers with Unicode code-point sorted keys (all pipeable via |>)",
    items: [
      { sig: "rec.keys(m: Map[Str, T] | Record) -> List[Str]", pipeable: true, desc: "Sorted keys of a map or record." },
      { sig: "rec.values(m: Map[Str, T]) -> List[T]", pipeable: true, desc: "Values of a map in key-sorted order." },
      { sig: "rec.entries(m: Map[Str, T]) -> List[{ key: Str, value: T }]", pipeable: true, desc: "List of { key, value } entries of a map in canonical key order." },
      { sig: "rec.has(m: Map | Record, key: Str) -> Bool", pipeable: true, desc: "Check if key exists in map or record." },
      { sig: "rec.get(m: Map[Str, T] | Record, key: Str) -> T?", pipeable: true, desc: "Safely look up key or return null." },
      { sig: "rec.set(m: Map[Str, T], key: Str, value: T) -> Map[Str, T]", pipeable: true, desc: "Return a new map with key set to value." },
      { sig: "rec.del(m: Map[Str, T], key: Str) -> Map[Str, T]", pipeable: true, desc: "Return a new map without key." },
      { sig: "rec.merge(a: Map[Str, T], b: Map[Str, T]) -> Map[Str, T]", pipeable: true, desc: "Shallow-merge two maps (b overrides a)." },
    ],
  },
  {
    ns: "json.*",
    subtitle: "Canonical JSON parsing, serialization & null stripping (all pipeable via |>)",
    items: [
      { sig: "json.parse(s: Str) -> Json", pipeable: true, desc: "Parse JSON string into Json (use `as MyType` to decode; raises JSON_PARSE_ERROR on invalid input)." },
      { sig: "json.stringify(v: T) -> Str", pipeable: true, desc: "Serialize value to canonical compact JSON string with code-point sorted object keys." },
      { sig: "json.strip_nulls(v: T) -> Json", pipeable: true, desc: "Recursively remove null fields from records/maps (ideal before HTTP POST bodies)." },
    ],
  },
  {
    ns: "math.*",
    subtitle: "Checked numeric builtins (all pipeable via |>); typed aliases abs_i/f, min_i/f, max_i/f also available",
    items: [
      { sig: "math.abs(x: Int | Float) -> Int | Float", pipeable: true, desc: "Absolute value (abs(INT64_MIN) traps NUM_OVERFLOW)." },
      { sig: "math.min(a: T, b: T) -> T", pipeable: true, desc: "Minimum of two matching Int or Float values." },
      { sig: "math.max(a: T, b: T) -> T", pipeable: true, desc: "Maximum of two matching Int or Float values." },
      { sig: "math.clamp(x: T, lo: T, hi: T) -> T", pipeable: true, desc: "Clamp numeric value into [lo, hi]." },
      { sig: "math.floor(x: Float) -> Float", pipeable: true, desc: "Round float down to integer float." },
      { sig: "math.ceil(x: Float) -> Float", pipeable: true, desc: "Round float up to integer float." },
      { sig: "math.round(x: Float) -> Float", pipeable: true, desc: "Round float to nearest integer float." },
      { sig: "math.pow(base: T, exp: T) -> T", pipeable: true, desc: "Exponentiation (base ** exp); negative Int exponent raises INVALID_ARGUMENT." },
    ],
  },
  {
    ns: "sys.*",
    subtitle: "System diagnostics, UTC time, allowlisted environment variables & async primitives",
    items: [
      { sig: "sys.log(...values) -> Void", desc: "Emit a structured diagnostic log (does not record a trace effect)." },
      { sig: "sys.now_ms() -> Int", desc: "Current UTC Unix timestamp in milliseconds." },
      { sig: "sys.iso_date() -> Str", desc: "Current UTC date/time in ISO-8601 format." },
      { sig: "sys.date_add_days(ymd: Str, days: Int) -> Str", desc: "Add days to a calendar-validated YYYY-MM-DD date string." },
      { sig: "sys.env(name: Str) -> Str?", desc: "Read an environment variable allowed by [env].allow, or null." },
      { sig: "await sys.sleep_ms(ms: Int) -> Null", async: true, desc: "Asynchronously sleep for ms milliseconds (requires async fn + await)." },
      { sig: "await sys.http_req(method, url, headers?, body?) -> WebFetchResponse", async: true, desc: "Low-level HTTP request guarded by [web.fetch] policy (requires async fn + await)." },
    ],
  },
  {
    ns: "list.*",
    subtitle: "Legacy list helpers",
    items: [
      { sig: "list.push(xs: List[T], item: T) -> List[T]", desc: "Return new list with item appended." },
      { sig: "list.slice(xs: List[T], start: Int, end: Int) -> List[T]", desc: "Return sub-list [start, end)." },
      { sig: "list.concat(a: List[T], b: List[T]) -> List[T]", desc: "Concatenate two lists." },
      { sig: "list.contains(xs: List[T], item: T) -> Bool", desc: "Check whether list contains item (deep structural equality)." },
      { sig: 'list.sort_by(xs: List[R], field: Str, order: "asc" | "desc") -> List[R]', desc: "Sort list of records by dotted field path." },
    ],
  },
  {
    ns: "map.*",
    subtitle: "Legacy map helpers",
    items: [
      { sig: "map.has(m: Map[Str, T], key: Str) -> Bool", desc: "Check if map has key." },
      { sig: "map.get(m: Map[Str, T], key: Str) -> T?", desc: "Get value for key or null." },
      { sig: "map.set(m: Map[Str, T], key: Str, val: T) -> Map[Str, T]", desc: "Return new map with key set to val." },
      { sig: "map.delete(m: Map[Str, T], key: Str) -> Map[Str, T]", desc: "Return new map without key." },
      { sig: "map.keys(m: Map[Str, T]) -> List[Str]", desc: "Return code-point sorted list of keys." },
      { sig: "map.values(m: Map[Str, T]) -> List[T]", desc: "Return list of values in canonical key order." },
    ],
  },
];

export const EFFECT_ROWS = [
  {
    effect: "await model.ask[T](profile: Str, prompt: Str, opts?) -> T",
    gate: "[models.<profile>]",
    desc: "Structured LLM generation leaf effect (opts?: { system?, context?, temperature?, max_output_tokens? }). Enforces strict JSON Schema when strict_schema = true.",
  },
  {
    effect: "await model.decide(profile: Str, prompt: Str, options: List[Str], opts?) -> Union?",
    gate: "[decisions.<profile>]",
    desc: "Logprobs-calibrated classification leaf effect (opts?: { min_confidence?, system?, context? }). Returns null below min_confidence.",
  },
  {
    effect: "await web.fetch(url: Str, opts?) -> { status, body, headers, final_url, truncated }",
    gate: "[web.fetch]",
    desc: "SSRF-protected HTTP fetch (GET/HEAD/POST/PUT/PATCH/DELETE) with domain/method allowlists, private-IP DNS blocking, and trace header redaction.",
  },
  {
    effect: "await web.search(query: Str, opts?) -> List[{ title, url, snippet }]",
    gate: "[web.search]",
    desc: "Catalog-gated web search effect (opts?: { max_results?, domain? }).",
  },
  {
    effect: "await fs.read(root: Str, path: Str) -> Str",
    gate: "[fs.<root>] (read)",
    desc: "Read UTF-8 file contents from a virtual root (blocks .., backslashes, absolute paths, and symlink escapes).",
  },
  {
    effect: "await fs.write(root: Str, path: Str, content: Str) -> Null",
    gate: "[fs.<root>] (write)",
    desc: "Atomically write UTF-8 content to a file inside a virtual root.",
  },
  {
    effect: "await fs.append(root: Str, path: Str, content: Str) -> Null",
    gate: "[fs.<root>] (append)",
    desc: "Append UTF-8 content to a file inside a virtual root.",
  },
  {
    effect: "await fs.exists(root: Str, path: Str) -> Bool",
    gate: "[fs.<root>] (exists)",
    desc: "Check if a relative path exists inside a virtual root.",
  },
  {
    effect: "await fs.list(root: Str, dir: Str) -> List[Str]",
    gate: "[fs.<root>] (list)",
    desc: "List direct children of a directory (sorted by Unicode code point).",
  },
  {
    effect: "await fs.walk(root: Str, dir: Str) -> List[Str]",
    gate: "[fs.<root>] (walk)",
    desc: "Recursively list relative file paths under a directory (also permitted when list + stat are granted).",
  },
  {
    effect: "await fs.stat(root: Str, path: Str) -> { exists, is_file, is_dir, size_bytes }",
    gate: "[fs.<root>] (stat)",
    desc: "Return file/directory metadata inside a virtual root.",
  },
  {
    effect: "await shell.run(profile: Str, args: Record) -> { exit_code, stdout, stderr, truncated }",
    gate: "[shell.<profile>]",
    desc: "Execute a pre-approved shell command template with shell-specific quoting for ${param}, filtered env_allowlist, timeout, and output caps.",
  },
  {
    effect: "await tool.<name>(args: Record) -> ReturnType",
    gate: "[tools.<name>]",
    desc: "Call a catalog-declared host JS tool; arguments and return payloads are schema-validated at compile time and runtime.",
  },
  {
    effect: "await mcp.<server>.<tool>(args: Record) -> ReturnType",
    gate: "[mcp.<server>.<tool>]",
    desc: "Call a catalog-declared external stdio/HTTP MCP server tool; arguments and results are schema-validated at runtime.",
  },
];

export const CFG_LOCK_ROWS = [
  { source: "[models] / [decisions]", locked: "Profile string literals in model.ask and model.decide are locked strictly to declared profile names." },
  { source: "[fs]", locked: "Only permitted fs.<op> operations (read, write, list, walk, ...) and declared virtual root names exist in the grammar." },
  { source: "[web.search] / [web.fetch]", locked: "Omitted completely when disabled; [web.fetch] locks allowed HTTP method strings." },
  { source: "[shell] / [tools] / [mcp]", locked: "Locks profile/tool/MCP server paths and accepted argument record keys." },
  { source: "[dependencies] & self::", locked: "Locks use <pkg>::{ ... }; and intra-package use self::<submod>::{ ... }; strictly to exported pub symbols and injects full signatures into the prompt." },
];

export const RUNTIME_LIMIT_ROWS = [
  { limit: "max_steps", def: "100,000", desc: "Charged on every statement, expression, loop step, and +ceil(workUnits / 64) on deep container/string operations." },
  { limit: "max_call_depth", def: "64", desc: "Maximum active call stack frames." },
  { limit: "max_memory_bytes", def: "16 MB", desc: "GC-independent logical accounting (8 B primitives, 16 B + utf8 strings, 24 B + sum containers)." },
  { limit: "max_state_bytes", def: "1 MB", desc: "Serialized durable state cap." },
  { limit: "max_effects_total", def: "64", desc: "Total external effect calls per execution (plus per-kind caps: model.ask 16, model.decide 32, web.fetch 16, fs 32, shell 8, mcp_tool 32)." },
];

export const SHA256_ROWS = [
  {
    hash: "source_sha256",
    input: "LF-normalized .spl source text",
    norm: "Normalizes \\r\\n and \\r -> \\n so Windows and Unix match byte-for-byte.",
  },
  {
    hash: "catalog_sha256",
    input: "canonicalJsonStringify(normalizedCatalog)",
    norm: "Keys sorted by Unicode code point. Comments, formatting, TOML vs JSON, and [workflow]/[package]/[dependencies] never alter it.",
  },
  {
    hash: "Package sha256",
    input: "canonicalJsonStringify(files)",
    norm: "Maps { [relPath]: lfContent } for the manifest + all exported .spl files, sorted by key.",
  },
  {
    hash: "lock_sha256",
    input: "serializeLockfile(lock)",
    norm: "Canonical spl.lock TOML with packages sorted by name and capabilities/dependencies sorted by code point.",
  },
];

export const MULTIMODULE_LIB_SPL = `// packages/math_pkg/src/math_pkg.spl
module math_pkg;

pub type ScoreBox = { raw: Int, clamped: Int };

fn secret_offset() -> Int {
  return 10;          // private: importing raises E_PRIVATE_SYMBOL
}

pub fn clamp_score(x: Int) -> ScoreBox {
  let c = math.clamp(x + secret_offset(), 0, 100);
  return #{ raw: x, clamped: c };
}`;

export const MULTIMODULE_APP_SPL = `// workflow.spl
module main_workflow;

use math_pkg::{ clamp_score, ScoreBox };
use summarizer::summarize;

pub async fn run_pipeline(scores: List[Int], note: Str) -> { boxes: List[ScoreBox], summary: Str } {
  let boxes = scores |> seq.map((x) => clamp_score(x));
  let summary = await summarize(note);
  return #{ boxes, summary };
}`;

export const MULTIMODULE_AUDIT_OUT = `$ spl audit workflow.spl
Computed merged master capabilities:
  Modules:
    - workflow.spl (entry, catalog: workflow.toml)  used: [fs:out:write]
    - src/helpers.spl (self::helpers, catalog: (pure — no catalog))  used: [pure — 0 capabilities]
    - src/reader.spl (self::reader, catalog: src/reader.toml)  used: [fs:data:read]
  Master capabilities (used): [fs:data:read, fs:out:write]
  Master catalog (declared): [fs:data[exists,list,read,stat,walk], fs:out[append,exists,list,read,stat,walk,write]]
  master_catalog_sha256: 8d2f41a9...

invoice_pipeline v0.1.0
├── math_pkg v0.1.0    [pure — 0 capabilities]
└── summarizer v0.2.0  [model:extractor] (remapped: model:extractor->fast)
lock_sha256: 9f4c81e2...`;

export const SPLIT_WORKFLOWS_TOML = `# spl.toml — Split per-file capability sidecars (<stem>.toml) + ordered [[workflows]]
# Leave root capabilities empty for bottom-up merge, or declare a root ceiling that all sidecars must stay within.

[[workflows]]
output = "src/reader.spl"
catalog = "src/reader.toml"      # sidecar: grants ONLY [fs] data = "read"
prompt = "Export pub fn load_input() -> Str that reads input.txt from the data root."

[[workflows]]
output = "workflow.spl"
catalog = "workflow.toml"        # sidecar: grants ONLY [fs] out = "readwrite"
prompt = "Import load_input via use self::reader::{ load_input }; normalize it and write result.txt to out."`;

export const FULL_CATALOG_TOML = `# Both spl.toml and catalog.toml use the exact same parser.
# Auto-discovery precedence: spl.toml -> catalog.toml -> catalog.json

[workflow]
output = "workflow.spl"
model = "gpt-6-luna"
max_attempts = 3
prompt = """
List products from fakestore, pick the cheapest one, and convert its price via frankfurter.
"""

[workflow.inputs]
currency = "PLN"

[models]
default = "gpt-6-luna"

[decisions]
classifier_default = "gpt-6-luna"

[fs]
workspace = "read"                   # read, exists, list, stat, walk (1 MB cap)
output = "readwrite"                 # adds write, append

[web.search]
enabled = true
max_results_cap = 5

[web.fetch]
domains = ["fakestoreapi.com", "api.frankfurter.dev"]  # alias: allowed_domains
methods = ["GET", "POST", "PUT", "DELETE"]             # alias: allowed_methods
block_private_ips = true                               # always-on SSRF defense
max_redirects = 3
max_response_bytes = 524288                            # 512 KB default
timeout_ms = 30000

[env]
allow = ["API_KEY"]

[shell.git_status]
command = "git status --porcelain -- \${path}"
cwd = "workspace"
args = { "path?" = "string" }
env_allowlist = ["PATH"]

[tools.score_risk]
args = { amount_cents = "int", tier = '"free" | "pro"' }
returns = { score = "float", flagged = "bool" }

[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }

# Use table headers [dependencies.<name>] (NOT inline = { path = ... }) when adding .grant tables!
[dependencies.fakestore]
path = "./packages/fakestore"

[dependencies.fakestore.grant.web.fetch]
domains = ["fakestoreapi.com"]
methods = ["GET", "POST", "PUT", "DELETE"]

[dependencies.summarizer]
path = "./packages/summarizer"

[dependencies.summarizer.grant.models]
extractor = "default"                # remaps dep profile -> host [models].default`;

export const TRANSPILATION_MAP = [
  {
    spl: "pub type A = { id: Str, note?: Str };",
    ts: "export interface A { id: string; note?: string | null; }",
    py: "class A(TypedDict, total=False): id: Required[str]; note: NotRequired[str | None]",
  },
  {
    spl: "type Loc = Single | List;",
    ts: "export type Loc = Single | List;",
    py: "Loc = Single | List",
  },
  {
    spl: "json.parse(body) as Resp",
    ts: "_splDecodeJson<Resp>(json.parse(body), schema)",
    py: "_spl_decode_json(_spl_json.parse(body), schema)",
  },
  {
    spl: "xs |> seq.filter((o) => o.total >= 20)",
    ts: "seq.filter(xs, (o) => o.total >= 20)",
    py: "_spl_seq.filter(xs, lambda o: _spl_get(o, 'total') >= 20)",
  },
  {
    spl: "for i in 1..=n { ... } / loop { ... }",
    ts: "for (const i of _splRange(1, n, true)) / while (true)",
    py: "for i in range(1, n + 1): / while True:",
  },
  {
    spl: "try? await web.fetch(url)",
    ts: "(await (async () => { try { return ... } catch { return null } })())",
    py: "(await _spl_try_opt_async(__spl_host.web.fetch, url))",
  },
];

export const BUILD_CLI = `# Transpile package + linked dependencies to TypeScript npm package (with runnable dist/cli.js)
spl build . --target ts -o dist/ts
# Emits: dist/ts/{package.json, tsconfig.json, src/_spl_runtime.ts, src/index.ts, src/cli.ts, src/<mod>.ts}

# Transpile package + linked dependencies to Python 3.10+ package (with runnable python -m <pkg>)
spl build . --target py -o dist/py
# Emits: dist/py/{pyproject.toml, <pkg>/_spl_runtime.py, <pkg>/__init__.py, <pkg>/__main__.py, <pkg>/<mod>.py}`;

export const BUILD_CONSUME_TS = `import { configureSplHost, evaluate } from "./dist/ts/dist/index.js";

// Built-in DefaultSplHost uses OPENAI_API_KEY & baked SPL_CATALOG automatically
configureSplHost({ mounts: { workspace: "." } });
const res = await evaluate({ id: "ord_1", amount_cents: 5000 });`;

export const BUILD_CONSUME_PY = `# Run from dist/py (or pip install -e dist/py) — import as a package so relative imports resolve:
# python -c "import asyncio, my_pkg; print(asyncio.run(my_pkg.evaluate({'id': '1', 'amount_cents': 5000})))"
import asyncio
from my_pkg import configure_spl_host, evaluate

configure_spl_host(mounts={"workspace": "."})
res = asyncio.run(evaluate({"id": "ord_1", "amount_cents": 5000}))`;

export const CLI_COMMANDS = [
  { cmd: "spl init [dir] [--lib [-n pkg]] [--force]", desc: "Scaffold starter catalog.toml (gpt-6-luna default), or reusable library package (spl.toml + src/<pkg>.spl) with --lib." },
  { cmd: "spl translate [file|-] [-c cat.toml] [-m model] [--max-attempts 3] [-o out.spl]", desc: "Translate prose/TOML into verified .spl via catalog- & dependency-locked Lark CFG." },
  { cmd: 'spl create <out.spl> "<prompt>" [--allow-model p] [--fs root=read] [--web-fetch-domain d] [--inherit-catalog] [--save-toml]', desc: "Alias: spl gen. Create a new verified .spl module purely from the CLI (pure by default; capability flags checked against parent catalog.toml ceiling and saved to <stem>.toml)." },
  { cmd: "spl inspect <file.spl> [-c cat.toml] [--json]", desc: "Print source_sha256, catalog_sha256, lock_sha256, capabilities, inputs, state, and functions." },
  { cmd: "spl check <file.spl|-> [-c cat.toml]", desc: "Parse, link dependencies, audit capabilities, and statically type-check without running." },
  { cmd: "spl run <file.spl|cat.toml|prose.txt> [cat.toml] [--fn name] [--arg k=v|@file] [--mcp-config f] [--wal f] [--trace-out f]", desc: "Interpret .spl in Node.js (opens interactive function picker when --fn is omitted)." },
  { cmd: "spl replay <file.spl> [-c cat.toml] -t <trace.json> [--strict] [--wal wal.jsonl]", desc: "Verify byte-identical execution offline (0 live calls) or resume from a WAL." },
  { cmd: "spl import <spec.yml|json|url> [-n pkg] [-o dir] [--base-url url] [--no-add]", desc: "Generate typed SPL package from OpenAPI 3.x and wire [web.fetch] + grants + spl.lock." },
  { cmd: "spl add <name[@ver]> [--path dir | --git url [--tag|--rev|--branch] | --registry dir|url]", desc: "Add [dependencies.<name>] table (pure by default), audit capabilities, and update spl.lock." },
  { cmd: "spl grant <dep> [--from-manifest | --model dep=host | --web-fetch-domain d | --web-fetch-method M | --fs root=read | --env VAR]", desc: "Grant attenuated host capabilities to a dependency, verify with spl audit, and update spl.lock." },
  { cmd: "spl remove <name>", desc: "Remove dependency (and its .grant tables) and update spl.lock." },
  { cmd: "spl install [--frozen] [--registry dir|url]", desc: "Fetch into ~/.spl/cache, audit capabilities, and verify/write spl.lock." },
  { cmd: "spl update [name] [--registry dir|url]", desc: "Re-resolve dependencies, re-audit capabilities, and refresh spl.lock." },
  { cmd: "spl audit [dir|cat.toml] [--json]", desc: "Verify manifest & AST capability attenuation and display the dependency capability tree." },
  { cmd: "spl pack [dir] [-o out.splpkg] / spl publish [dir] --registry <dir|url>", desc: "Pack deterministic SHA-256 .splpkg archive and publish to local or HTTP sparse registry." },
  { cmd: "spl build <file.spl|dir|cat.toml> --target <ts|py> [-o out_dir]", desc: "Transpile module or package + linked dependencies into standalone TypeScript or Python." },
  { cmd: 'spl refactor <file.spl> --fn <name> "<instruction>" | rename | move [--dry-run]', desc: "AI CFG-constrained function refactor (preserving signature & capabilities by default) plus deterministic cross-package rename and sidecar-checked move." },
];

export const OPENAPI_CLI = `# Import local OpenAPI 3.x YAML/JSON or live public URLs directly into packages/<name>/
# Auto-wires [web.fetch], [dependencies.<name>], [dependencies.<name>.grant.web.fetch] & spl.lock
spl import ./sabre-flightsearch-v1.yml --name sabre_flight_search
spl import https://fakestoreapi.com/docs-data --name fakestore --base-url https://fakestoreapi.com
spl import https://api.frankfurter.dev/v1/openapi.json --name frankfurter
spl import https://api.spaceflightnewsapi.net/v4/schema/ --name spaceflight --base-url https://api.spaceflightnewsapi.net`;

export const OPENAPI_USAGE_SPL = `module flight_deals;

use sabre_flight_search::{ flight_search_post, FlightSearchRequest };

pub async fn search_beach(origin: Str, token: Str) -> List[Str] {
  let today = str.slice(sys.iso_date(), 0, 10);
  let req: FlightSearchRequest = #{
    departureLocation: #{ locationType: "Airport", locationCode: origin },
    departureDateRange: #{ fromDate: today, toDate: sys.date_add_days(today, 60) },
    lengthsOfStay: [3, 5]
  };

  // Merges default Content-Type/Accept + custom Authorization headers in web.fetch
  // Authorization is sent live but redacted to "[REDACTED]" in NormativeTrace & WAL
  let res = await flight_search_post(req, #{
    headers: #{ "Authorization": \`Bearer \${token}\` }
  });
  let data = res.data;
  if !res.ok or data == null { return List[Str](); }
  return data.offers
    |> seq.filter((o) => (str.parse_float(o.totalPrice.amount) ?? 999999.0) <= 500.0)
    |> seq.map((o) => o.id);
}`;

export const MCP_CATALOG_TOML = `[models]
default = "gpt-6-luna"

# Only declared MCP tools are reachable in the Lark CFG and static checker
[mcp.crm.get_customer]
args = { customer_id = "string" }
returns = { tier = '"free" | "pro" | "enterprise"', account_age_days = "int" }
timeout_ms = 10000`;

export const MCP_CONFIG_JSON = `{
  "mcpServers": {
    "crm": {
      "command": "node",
      "args": ["./crm_mcp_server.mjs"],
      "env": { "CRM_API_TOKEN": "\${CRM_API_TOKEN}" }
    },
    "remote_kb": {
      "url": "https://mcp.example.com/v1/mcp",
      "headers": { "Authorization": "Bearer \${KB_TOKEN}" }
    }
  }
}`;

export const MCP_SERVER_MJS = `// crm_mcp_server.mjs — Minimal stdio JSON-RPC 2.0 MCP server
import * as readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: req.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "crm", version: "1.0.0" } }
    }) + "\\n");
  } else if (req.method === "tools/call" && req.params?.name === "get_customer") {
    const id = req.params.arguments?.customer_id;
    const payload = id === "cust_42"
      ? { tier: "enterprise", account_age_days: 730 }
      : { tier: "free", account_age_days: 14 };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: req.id,
      result: { content: [{ type: "text", text: JSON.stringify(payload) }] }
    }) + "\\n");
  }
});`;

export const MCP_WORKFLOW_SPL = `// triage.spl
module crm_triage;

pub async fn check_priority(customer_id: Str) -> { priority: Str, tier: Str } {
  let cust = await mcp.crm.get_customer(#{ customer_id });
  if cust.tier == "enterprise" and cust.account_age_days >= 365 {
    return #{ priority: "p0_vip", tier: cust.tier };
  }
  return #{ priority: "standard", tier: cust.tier };
}`;

export const MCP_RUN_CLI = `spl run triage.spl -c catalog.toml --fn check_priority \\
  --arg customer_id=cust_42 \\
  --mcp-config mcp.json \\
  --trace-out trace.json`;

export const TRACE_JSON_EXAMPLE = `{
  "spec_version": "5",
  "module": "crm_triage",
  "entry_fn": "check_priority",
  "entry_args": { "customer_id": "cust_42" },
  "source_sha256": "e3b0c442...",
  "catalog_sha256": "9f86d081...",
  "lock_sha256": "355379ae...",
  "inputs": {},
  "initial_state": {},
  "effects": [
    {
      "seq": 0,
      "kind": "mcp_tool",
      "target": "crm.get_customer",
      "args": { "customer_id": "cust_42" },
      "outcome": { "status": "ok", "value": { "account_age_days": 730, "tier": "enterprise" } }
    }
  ],
  "result": {
    "status": "ok",
    "value": { "priority": "p0_vip", "tier": "enterprise" },
    "final_state": {},
    "metrics": { "steps": 14, "peak_call_depth": 1, "peak_memory_bytes": 412, "effects_count": 1 }
  }
}`;

export const REPLAY_CLI = `# 1. Run live with crash-safe append-only WAL + durable state commit + trace output
spl run workflow.spl -c catalog.toml --wal run.wal.jsonl --trace-out trace.json -s state.json --commit-state

# 2. Crash recovery: re-run with the same WAL to replay completed effects and continue live
spl run workflow.spl -c catalog.toml --wal run.wal.jsonl --trace-out trace.json -s state.json --commit-state

# 3. Strict offline verification (0 live calls; traps uncatchable REPLAY_DIVERGENCE on any drift)
spl replay workflow.spl -c catalog.toml --trace trace.json --strict`;

export const REFACTOR_MODES = [
  {
    mode: "ai · fn_refactor CFG",
    title: "Semantic Function Refactor",
    desc: "Graph-slices only the target fn, types, callable signatures, and callers. Constrains OpenAI output to type_decl* fn_decl+, splices at fn.span, and verifies signature + capability invariants in a repair loop.",
  },
  {
    mode: "deterministic · rename",
    title: "Cross-Package Symbol Rename",
    desc: "Zero-LLM AST span rewrite of any fn or type across the defining file and all use self::... callers. Respects lexical shadowing, rejects name collisions, and typechecks all affected files in memory.",
  },
  {
    mode: "deterministic · move",
    title: "Capability-Checked Module Move",
    desc: "Moves a fn into an existing or new sibling .spl module, rewrites use self::... imports, rejects private-dependency or cycle hazards, and verifies destination <stem>.toml + master catalog.toml ceiling.",
  },
];

export const REFACTOR_INVARIANTS = [
  {
    guard: "--preserve-signature (default)",
    code: "E_REFACTOR_SIGNATURE_CHANGED",
    desc: "Prevents AI refactors from altering pub, async, parameter types, or return type unless --allow-signature-change is explicitly passed.",
  },
  {
    guard: "No capability escalation (default)",
    code: "E_REFACTOR_NEW_CAPABILITY",
    desc: "Enforces caps(after) ⊆ caps(before) across the target fn and extracted helpers unless --allow-new-capabilities is passed (always bounded by sidecar & master ceiling).",
  },
  {
    guard: "Transactional sourceOverrides",
    code: "Caller & cycle verification",
    desc: "Typechecks every edited file and every package caller in memory via linkAndCheckSource before writing atomically (or previewing unified diffs with --dry-run).",
  },
];

export const REFACTOR_CLI = `# 1. AI semantic refactor (preserves signature & capabilities by default; preview unified diff)
spl refactor src/my_fetcher.spl --fn fetch_repo "add try? fallback and extract URL helper" --dry-run

# 2. Allow adding a sidecar-permitted capability during semantic refactor
spl refactor src/my_fetcher.spl --fn fetch_repo "retry once on 5xx with sys.sleep_ms" --allow-new-capabilities

# 3. Deterministic cross-package rename (updates callers and use self::...)
spl refactor rename src/my_fetcher.spl fetch_repo get_repo

# 4. Deterministic cross-module move (verifies destination sidecar .toml + master ceiling)
spl refactor move src/my_fetcher.spl --fn format_slug --to src/urls.spl`;
