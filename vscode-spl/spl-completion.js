"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  extractDeclaredCapabilities,
  findParentMasterToml,
} = require("./catalog-completion.js");

/**
 * Built-in method registry for SPL v5.
 * Each entry has:
 *  - name: method name
 *  - sig: full signature
 *  - snippet: call snippet (standalone)
 *  - pipeSnippet: call snippet when preceded by `|>` (if pipeable)
 *  - doc: Markdown documentation
 *  - async?: boolean
 */
const BUILTINS = {
  str: [
    { name: "trim", sig: "str.trim(s: Str) -> Str", snippet: "trim(${1:s})", pipeSnippet: "trim()", doc: "Strip leading and trailing whitespace." },
    { name: "lower", sig: "str.lower(s: Str) -> Str", snippet: "lower(${1:s})", pipeSnippet: "lower()", doc: "Convert string to lowercase." },
    { name: "upper", sig: "str.upper(s: Str) -> Str", snippet: "upper(${1:s})", pipeSnippet: "upper()", doc: "Convert string to uppercase." },
    { name: "len", sig: "str.len(s: Str) -> Int", snippet: "len(${1:s})", pipeSnippet: "len()", doc: "Number of Unicode code points in string." },
    { name: "split", sig: "str.split(s: Str, sep: Str) -> List[Str]", snippet: 'split(${1:s}, "${2:,}")', pipeSnippet: 'split("${1:,}")', doc: "Split string by separator." },
    { name: "join", sig: "str.join(items: List[Str], sep: Str) -> Str", snippet: 'join(${1:items}, "${2:, }")', pipeSnippet: 'join("${1:, }")', doc: "Join a list of strings with a separator." },
    { name: "contains", sig: "str.contains(s: Str, sub: Str) -> Bool", snippet: 'contains(${1:s}, "${2:sub}")', pipeSnippet: 'contains("${1:sub}")', doc: "Check if string contains substring." },
    { name: "starts_with", sig: "str.starts_with(s: Str, prefix: Str) -> Bool", snippet: 'starts_with(${1:s}, "${2:prefix}")', pipeSnippet: 'starts_with("${1:prefix}")', doc: "Check if string starts with prefix." },
    { name: "ends_with", sig: "str.ends_with(s: Str, suffix: Str) -> Bool", snippet: 'ends_with(${1:s}, "${2:suffix}")', pipeSnippet: 'ends_with("${1:suffix}")', doc: "Check if string ends with suffix." },
    { name: "slice", sig: "str.slice(s: Str, start: Int, end: Int) -> Str", snippet: "slice(${1:s}, ${2:0}, ${3:10})", pipeSnippet: "slice(${1:0}, ${2:10})", doc: "Slice string by Unicode code-point indices `[start, end)`." },
    { name: "replace", sig: "str.replace(s: Str, old: Str, new: Str) -> Str", snippet: 'replace(${1:s}, "${2:old}", "${3:new}")', pipeSnippet: 'replace("${1:old}", "${2:new}")', doc: "Replace all occurrences of `old` with `new`." },
    { name: "match", sig: "str.match(s: Str, pattern: Str) -> List[Str]", snippet: 'match(${1:s}, "${2:regex}")', pipeSnippet: 'match("${1:regex}")', doc: "Match regular expression and return capture groups (empty list if no match)." },
    { name: "fmt", sig: "str.fmt(template: Str, ...values) -> Str", snippet: 'fmt("${1:{}}", ${2:val})', pipeSnippet: "fmt(${1:val})", doc: "Format template string with positional `{}` placeholders." },
    { name: "base64_encode", sig: "str.base64_encode(s: Str) -> Str", snippet: "base64_encode(${1:s})", pipeSnippet: "base64_encode()", doc: "Encode UTF-8 string to Base64." },
    { name: "base64_decode", sig: "str.base64_decode(s: Str) -> Str", snippet: "base64_decode(${1:s})", pipeSnippet: "base64_decode()", doc: "Decode Base64 string to UTF-8 (raises recoverable `ENCODING_ERROR` on invalid input)." },
    { name: "url_encode", sig: "str.url_encode(s: Str) -> Str", snippet: "url_encode(${1:s})", pipeSnippet: "url_encode()", doc: "RFC 3986 percent-encode string for URLs/query params." },
    { name: "parse_int", sig: "str.parse_int(s: Str) -> Int?", snippet: "parse_int(${1:s})", pipeSnippet: "parse_int()", doc: "Parse decimal int64 or return `null`." },
    { name: "parse_float", sig: "str.parse_float(s: Str) -> Float?", snippet: "parse_float(${1:s})", pipeSnippet: "parse_float()", doc: "Parse finite float64 or return `null`." },
  ],
  seq: [
    { name: "map", sig: "seq.map(list: List[T], (x) => U) -> List[U]", snippet: "map(${1:items}, (${2:x}) => ${3:x})", pipeSnippet: "map((${1:x}) => ${2:x})", doc: "Transform every element in a list." },
    { name: "filter", sig: "seq.filter(list: List[T], (x) => Bool) -> List[T]", snippet: "filter(${1:items}, (${2:x}) => ${3:true})", pipeSnippet: "filter((${1:x}) => ${2:true})", doc: "Keep elements matching predicate." },
    { name: "flat_map", sig: "seq.flat_map(list: List[T], (x) => List[U]) -> List[U]", snippet: "flat_map(${1:items}, (${2:x}) => ${3:[x]})", pipeSnippet: "flat_map((${1:x}) => ${2:[x]})", doc: "Map each element to a list and flatten one level." },
    { name: "reduce", sig: "seq.reduce(list: List[T], init: U, (acc, x) => U) -> U", snippet: "reduce(${1:items}, ${2:0}, (${3:acc}, ${4:x}) => ${5:acc})", pipeSnippet: "reduce(${1:0}, (${2:acc}, ${3:x}) => ${4:acc})", doc: "Fold a list into a single accumulated value." },
    { name: "sort_by", sig: "seq.sort_by(list: List[T], (x) => Key) -> List[T]", snippet: "sort_by(${1:items}, (${2:x}) => ${3:x})", pipeSnippet: "sort_by((${1:x}) => ${2:x})", doc: "Stable ascending sort by key lambda (Int, Float, Str, or Bool)." },
    { name: "group_by", sig: "seq.group_by(list: List[T], (x) => Str) -> Map[Str, List[T]]", snippet: "group_by(${1:items}, (${2:x}) => ${3:x.kind})", pipeSnippet: "group_by((${1:x}) => ${2:x.kind})", doc: "Group elements into a `Map[Str, List[T]]` by string key." },
    { name: "find", sig: "seq.find(list: List[T], (x) => Bool) -> T?", snippet: "find(${1:items}, (${2:x}) => ${3:true})", pipeSnippet: "find((${1:x}) => ${2:true})", doc: "Return the first element matching predicate, or `null`." },
    { name: "slice", sig: "seq.slice(list: List[T], start: Int, end: Int) -> List[T]", snippet: "slice(${1:items}, ${2:0}, ${3:10})", pipeSnippet: "slice(${1:0}, ${2:10})", doc: "Return sub-list `[start, end)`." },
    { name: "concat", sig: "seq.concat(a: List[T], b: List[T]) -> List[T]", snippet: "concat(${1:a}, ${2:b})", pipeSnippet: "concat(${1:other})", doc: "Concatenate two lists of the same element type." },
    { name: "len", sig: "seq.len(list: List[T]) -> Int", snippet: "len(${1:items})", pipeSnippet: "len()", doc: "Return number of elements in list." },
    { name: "unique", sig: "seq.unique(list: List[T]) -> List[T]", snippet: "unique(${1:items})", pipeSnippet: "unique()", doc: "Deduplicate list preserving first-seen order." },
  ],
  rec: [
    { name: "keys", sig: "rec.keys(m: Map[Str, T] | Record) -> List[Str]", snippet: "keys(${1:m})", pipeSnippet: "keys()", doc: "Sorted keys of a map or record." },
    { name: "values", sig: "rec.values(m: Map[Str, T]) -> List[T]", snippet: "values(${1:m})", pipeSnippet: "values()", doc: "Values of a map in key-sorted order." },
    { name: "entries", sig: "rec.entries(m: Map[Str, T]) -> List[{ key: Str, value: T }]", snippet: "entries(${1:m})", pipeSnippet: "entries()", doc: "List of `{ key, value }` entries of a map." },
    { name: "has", sig: "rec.has(m: Map | Record, key: Str) -> Bool", snippet: 'has(${1:m}, "${2:key}")', pipeSnippet: 'has("${1:key}")', doc: "Check if key exists in map or record." },
    { name: "get", sig: "rec.get(m: Map[Str, T] | Record, key: Str) -> T?", snippet: 'get(${1:m}, "${2:key}")', pipeSnippet: 'get("${1:key}")', doc: "Safely look up key or return `null`." },
    { name: "set", sig: "rec.set(m: Map[Str, T], key: Str, value: T) -> Map[Str, T]", snippet: 'set(${1:m}, "${2:key}", ${3:val})', pipeSnippet: 'set("${1:key}", ${2:val})', doc: "Return a new map with `key` set to `value`." },
    { name: "del", sig: "rec.del(m: Map[Str, T], key: Str) -> Map[Str, T]", snippet: 'del(${1:m}, "${2:key}")', pipeSnippet: 'del("${1:key}")', doc: "Return a new map without `key`." },
    { name: "merge", sig: "rec.merge(a: Map[Str, T], b: Map[Str, T]) -> Map[Str, T]", snippet: "merge(${1:a}, ${2:b})", pipeSnippet: "merge(${1:other})", doc: "Merge two maps (`b` overrides `a`)." },
  ],
  json: [
    { name: "parse", sig: "json.parse(s: Str) -> Json", snippet: "parse(${1:s})", pipeSnippet: "parse()", doc: "Parse JSON string into `Json` (use `as MyType` to decode strictly)." },
    { name: "stringify", sig: "json.stringify(v: T) -> Str", snippet: "stringify(${1:val})", pipeSnippet: "stringify()", doc: "Serialize value to canonical compact JSON string." },
    { name: "strip_nulls", sig: "json.strip_nulls(v: T) -> Json", snippet: "strip_nulls(${1:val})", pipeSnippet: "strip_nulls()", doc: "Recursively remove `null` fields from records/maps (ideal before HTTP POST bodies)." },
  ],
  math: [
    { name: "abs", sig: "math.abs(x: Int | Float) -> Int | Float", snippet: "abs(${1:x})", pipeSnippet: "abs()", doc: "Absolute value." },
    { name: "min", sig: "math.min(a: T, b: T) -> T", snippet: "min(${1:a}, ${2:b})", pipeSnippet: "min(${1:b})", doc: "Minimum of two matching Int or Float values." },
    { name: "max", sig: "math.max(a: T, b: T) -> T", snippet: "max(${1:a}, ${2:b})", pipeSnippet: "max(${1:b})", doc: "Maximum of two matching Int or Float values." },
    { name: "clamp", sig: "math.clamp(x: T, lo: T, hi: T) -> T", snippet: "clamp(${1:x}, ${2:0}, ${3:100})", pipeSnippet: "clamp(${1:0}, ${2:100})", doc: "Clamp numeric value into `[lo, hi]`." },
    { name: "floor", sig: "math.floor(x: Float) -> Float", snippet: "floor(${1:x})", pipeSnippet: "floor()", doc: "Round float down to integer float." },
    { name: "ceil", sig: "math.ceil(x: Float) -> Float", snippet: "ceil(${1:x})", pipeSnippet: "ceil()", doc: "Round float up to integer float." },
    { name: "round", sig: "math.round(x: Float) -> Float", snippet: "round(${1:x})", pipeSnippet: "round()", doc: "Round float to nearest integer float." },
    { name: "pow", sig: "math.pow(base: T, exp: T) -> T", snippet: "pow(${1:base}, ${2:exp})", pipeSnippet: "pow(${1:exp})", doc: "Exponentiation (`base ** exp`)." },
  ],
  sys: [
    { name: "log", sig: "sys.log(...values) -> Void", snippet: "log(${1:msg})", doc: "Emit a structured diagnostic log (does not record a trace effect)." },
    { name: "now_ms", sig: "sys.now_ms() -> Int", snippet: "now_ms()", doc: "Current UTC Unix timestamp in milliseconds." },
    { name: "iso_date", sig: "sys.iso_date() -> Str", snippet: "iso_date()", doc: "Current UTC date/time in ISO-8601 format." },
    { name: "date_add_days", sig: "sys.date_add_days(ymd: Str, days: Int) -> Str", snippet: 'date_add_days(${1:date}, ${2:7})', doc: "Add `days` to a `YYYY-MM-DD` date string." },
    { name: "env", sig: "sys.env(name: Str) -> Str?", snippet: 'env("${1:API_KEY}")', doc: "Read an environment variable allowed by `[env].allow`, or `null`." },
    { name: "sleep_ms", sig: "await sys.sleep_ms(ms: Int) -> Null", snippet: "sleep_ms(${1:1000})", doc: "Asynchronously sleep for `ms` milliseconds (requires `async fn` + `await`).", async: true },
    { name: "http_req", sig: 'await sys.http_req(method, url, headers?, body?) -> WebFetchResponse', snippet: 'http_req("${1|GET,POST,PUT,PATCH,DELETE,HEAD|}", ${2:url}, ${3:null}, ${4:null})', doc: "Low-level HTTP request guarded by `[web.fetch]` policy (requires `async fn` + `await`).", async: true },
  ],
  list: [
    { name: "push", sig: "list.push(xs: List[T], item: T) -> List[T]", snippet: "push(${1:xs}, ${2:item})", doc: "Return new list with `item` appended." },
    { name: "slice", sig: "list.slice(xs: List[T], start: Int, end: Int) -> List[T]", snippet: "slice(${1:xs}, ${2:0}, ${3:10})", doc: "Return sub-list `[start, end)`." },
    { name: "concat", sig: "list.concat(a: List[T], b: List[T]) -> List[T]", snippet: "concat(${1:a}, ${2:b})", doc: "Concatenate two lists." },
    { name: "contains", sig: "list.contains(xs: List[T], item: T) -> Bool", snippet: "contains(${1:xs}, ${2:item})", doc: "Check whether list contains `item`." },
    { name: "sort_by", sig: 'list.sort_by(xs: List[R], field: Str, order: "asc" | "desc") -> List[R]', snippet: 'sort_by(${1:xs}, "${2:field}", "${3|asc,desc|}")', doc: "Sort list of records by dotted field path." },
  ],
  map: [
    { name: "has", sig: "map.has(m: Map[Str, T], key: Str) -> Bool", snippet: 'has(${1:m}, "${2:key}")', doc: "Check if map has `key`." },
    { name: "get", sig: "map.get(m: Map[Str, T], key: Str) -> T?", snippet: 'get(${1:m}, "${2:key}")', doc: "Get value for `key` or `null`." },
    { name: "set", sig: "map.set(m: Map[Str, T], key: Str, val: T) -> Map[Str, T]", snippet: 'set(${1:m}, "${2:key}", ${3:val})', doc: "Return new map with `key` set to `val`." },
    { name: "delete", sig: "map.delete(m: Map[Str, T], key: Str) -> Map[Str, T]", snippet: 'delete(${1:m}, "${2:key}")', doc: "Return new map without `key`." },
    { name: "keys", sig: "map.keys(m: Map[Str, T]) -> List[Str]", snippet: "keys(${1:m})", doc: "Return sorted list of keys." },
    { name: "values", sig: "map.values(m: Map[Str, T]) -> List[T]", snippet: "values(${1:m})", doc: "Return list of values." },
  ],
};

const NAMESPACE_ROOTS = [
  { name: "model", kind: "module", detail: "LLM effects (model.ask, model.decide)", doc: "Catalog-gated LLM generation and logprobs classification effects." },
  { name: "web", kind: "module", detail: "Web effects (web.search, web.fetch)", doc: "SSRF-protected web fetch and web search effects." },
  { name: "fs", kind: "module", detail: "Virtual FS effects (fs.read, fs.write, ...)", doc: "Virtual-root sandboxed filesystem operations." },
  { name: "shell", kind: "module", detail: "Shell template effect (shell.run)", doc: "Pre-approved catalog shell command execution." },
  { name: "tool", kind: "module", detail: "Host JS tools (tool.<name>)", doc: "Catalog-declared typed host JS tools." },
  { name: "mcp", kind: "module", detail: "MCP server tools (mcp.<server>.<tool>)", doc: "Catalog-declared Model Context Protocol server tools." },
  { name: "str", kind: "module", detail: "String standard library", doc: "Unicode code-point string helpers (`trim`, `split`, `join`, `replace`, `base64_encode`, `url_encode`, ...)." },
  { name: "seq", kind: "module", detail: "Sequence / list transforms", doc: "Pipe-friendly list transforms (`map`, `filter`, `flat_map`, `reduce`, `sort_by`, `group_by`, `find`, `unique`, ...)." },
  { name: "rec", kind: "module", detail: "Record / map helpers", doc: "Immutable map/record operations (`keys`, `values`, `entries`, `has`, `get`, `set`, `del`, `merge`)." },
  { name: "json", kind: "module", detail: "JSON helpers", doc: "`json.parse`, `json.stringify`, and `json.strip_nulls`." },
  { name: "math", kind: "module", detail: "Math helpers", doc: "`abs`, `min`, `max`, `clamp`, `floor`, `ceil`, `round`, `pow`." },
  { name: "sys", kind: "module", detail: "System helpers", doc: "`sys.log`, `sys.now_ms`, `sys.iso_date`, `sys.date_add_days`, `sys.env`, `sys.sleep_ms`, `sys.http_req`." },
  { name: "list", kind: "module", detail: "Legacy list helpers", doc: "`list.push`, `list.slice`, `list.concat`, `list.contains`, `list.sort_by`." },
  { name: "map", kind: "module", detail: "Legacy map helpers", doc: "`map.has`, `map.get`, `map.set`, `map.delete`, `map.keys`, `map.values`." },
];

const SPL_TYPES = [
  { name: "Str", snippet: "Str", doc: "UTF-8 string type." },
  { name: "Int", snippet: "Int", doc: "Checked 64-bit signed integer." },
  { name: "Float", snippet: "Float", doc: "Finite 64-bit IEEE-754 float." },
  { name: "Bool", snippet: "Bool", doc: "Boolean (`true` / `false`)." },
  { name: "Null", snippet: "Null", doc: "Null unit type." },
  { name: "Json", snippet: "Json", doc: "Dynamic JSON value (decode with `as MyType`)." },
  { name: "Void", snippet: "Void", doc: "Void function return type." },
  { name: "Error", snippet: "Error", doc: "Catchable runtime error record (`{ code, message, detail }`)." },
  { name: "List", snippet: "List[${1:Str}]", doc: "Homogeneous typed list." },
  { name: "Map", snippet: "Map[Str, ${1:Json}]", doc: "String-keyed typed map." },
];

/**
 * Extracts `module`, `pub fn`, `pub async fn`, `pub type`, local `fn`, `type`, `input`, `state`, `let`,
 * and `use` declarations from an SPL source string using lightweight resilient parsing.
 */
function parseSplDeclarations(source) {
  const text = String(source || "");
  const modMatch = /^\s*module\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/m.exec(text);
  const moduleName = modMatch ? modMatch[1] : undefined;

  const functions = [];
  const types = [];
  const inputs = [];
  const states = [];
  const locals = [];
  const uses = [];

  // Parse `use` declarations
  const useRe = /^\s*use\s+([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)(?:::\{\s*([^}]*)\s*\})?\s*;/gm;
  let um;
  while ((um = useRe.exec(text)) !== null) {
    const modulePath = um[1].split("::");
    const items = um[2]
      ? um[2]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    uses.push({ modulePath, items });
  }

  // Parse functions (`pub? async? fn name[T, ...]? (params) -> ret`)
  const fnRe = /^\s*(pub\s+)?(async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[([^\]]*)\])?\s*\(([^)]*)\)\s*->\s*([^{;\r\n]+)/gm;
  let fm;
  while ((fm = fnRe.exec(text)) !== null) {
    const isPub = Boolean(fm[1]);
    const isAsync = Boolean(fm[2]);
    const name = fm[3];
    const rawTypeParams = fm[4] ? fm[4].trim() : "";
    const tpSuffix = rawTypeParams ? `[${rawTypeParams}]` : "";
    const rawParams = fm[5].trim();
    const ret = fm[6].trim();
    const params = [];
    if (rawParams) {
      // Split top-level commas (respecting `{}` / `[]`)
      let depth = 0;
      let cur = "";
      for (const ch of rawParams) {
        if (ch === "{" || ch === "[" || ch === "(") depth++;
        else if (ch === "}" || ch === "]" || ch === ")") depth--;
        if (ch === "," && depth === 0) {
          if (cur.trim()) params.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) params.push(cur.trim());
    }
    const parsedParams = params.map((p) => {
      const idx = p.indexOf(":");
      return idx === -1
        ? { name: p.trim(), type: "Json" }
        : { name: p.slice(0, idx).trim(), type: p.slice(idx + 1).trim() };
    });
    const sig = `${isAsync ? "async " : ""}fn ${name}${tpSuffix}(${parsedParams.map((p) => `${p.name}: ${p.type}`).join(", ")}) -> ${ret}`;
    functions.push({ kind: "fn", name, isPub, isAsync, params: parsedParams, ret, signature: sig });
  }

  // Parse type declarations (`pub? type Name[T, ...]? = ...;`)
  const typeRe = /^\s*(pub\s+)?type\s+([A-Z][A-Za-z0-9_]*)\s*(?:\[([^\]]*)\])?\s*=\s*([^;]+);/gm;
  let tm;
  while ((tm = typeRe.exec(text)) !== null) {
    const isPub = Boolean(tm[1]);
    const name = tm[2];
    const rawTypeParams = tm[3] ? tm[3].trim() : "";
    const tpSuffix = rawTypeParams ? `[${rawTypeParams}]` : "";
    const rhs = tm[4].replace(/\s+/g, " ").trim();
    types.push({ kind: "type", name, isPub, signature: `type ${name}${tpSuffix} = ${rhs}` });
  }

  // Parse `input` & `state` & `let` bindings
  const inpRe = /^\s*input\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=;]+)/gm;
  let im;
  while ((im = inpRe.exec(text)) !== null) {
    inputs.push({ name: im[1], type: im[2].trim() });
  }

  const stRe = /^\s*state\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=]+)/gm;
  let sm;
  while ((sm = stRe.exec(text)) !== null) {
    states.push({ name: sm[1], type: sm[2].trim() });
  }

  const letRe = /\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^=;\r\n]+))?\s*=/g;
  let lm;
  const seenLocals = new Set();
  while ((lm = letRe.exec(text)) !== null) {
    if (lm[1] === "_" || seenLocals.has(lm[1])) continue;
    seenLocals.add(lm[1]);
    locals.push({ name: lm[1], type: lm[2] ? lm[2].trim() : undefined });
  }

  return { moduleName, functions, types, inputs, states, locals, uses };
}

/**
 * Resolves the active catalog (sidecar `<stem>.toml` if present, else nearest `spl.toml`/`catalog.toml`)
 * AND root manifest (`spl.toml` / `catalog.toml`) for an SPL file.
 */
function resolveSplProjectContext(splFilePath) {
  if (!splFilePath) {
    return {
      activeCaps: null,
      rootCaps: null,
      projectDir: undefined,
      sidecarPath: undefined,
      rootManifestPath: undefined,
    };
  }
  const absSpl = path.resolve(splFilePath);
  const splDir = path.dirname(absSpl);
  const stem = path.basename(absSpl, path.extname(absSpl));

  // Find root manifest walking up
  let rootManifestPath;
  let cur = splDir;
  for (let depth = 0; depth < 8; depth++) {
    for (const name of ["spl.toml", "catalog.toml"]) {
      const cand = path.join(cur, name);
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        rootManifestPath = cand;
        break;
      }
    }
    if (rootManifestPath) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // Check for sidecar `<stem>.toml` next to `<stem>.spl`
  let sidecarPath;
  const sidecarCand = path.join(splDir, `${stem}.toml`);
  const baseLower = path.basename(sidecarCand).toLowerCase();
  if (
    baseLower !== "spl.toml" &&
    baseLower !== "catalog.toml" &&
    (!rootManifestPath || path.resolve(sidecarCand) !== path.resolve(rootManifestPath)) &&
    fs.existsSync(sidecarCand) &&
    fs.statSync(sidecarCand).isFile()
  ) {
    sidecarPath = sidecarCand;
  }

  let rootCaps = null;
  if (rootManifestPath) {
    try {
      rootCaps = extractDeclaredCapabilities(fs.readFileSync(rootManifestPath, "utf8"));
    } catch {
      rootCaps = null;
    }
  }

  let sidecarCaps = null;
  if (sidecarPath) {
    try {
      sidecarCaps = extractDeclaredCapabilities(fs.readFileSync(sidecarPath, "utf8"));
    } catch {
      sidecarCaps = null;
    }
  }

  const projectDir = rootManifestPath ? path.dirname(rootManifestPath) : splDir;
  return {
    activeCaps: sidecarCaps || rootCaps,
    rootCaps,
    projectDir,
    sidecarPath,
    rootManifestPath,
  };
}

/**
 * Discovers all sibling `self::<submod>` modules and local path `[dependencies]` packages
 * along with their exported `pub fn`, `pub async fn`, and `pub type` symbols.
 */
function discoverImportableModules(splFilePath, projectCtx) {
  const selfModules = new Map(); // submodName -> { file, moduleName, symbols: Map(name -> sym) }
  const depPackages = new Map(); // pkgName -> { symbols: Map(name -> sym), submodules: Map(sub -> Map) }

  if (!projectCtx.projectDir) return { selfModules, depPackages };

  const absCurrent = splFilePath ? path.resolve(splFilePath) : undefined;
  const dirsToScan = new Set([
    projectCtx.projectDir,
    path.join(projectCtx.projectDir, "src"),
  ]);
  if (absCurrent) {
    const curDir = path.dirname(absCurrent);
    dirsToScan.add(curDir);
    dirsToScan.add(path.join(curDir, "src"));
  }

  const seenFiles = new Set();
  for (const dir of dirsToScan) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of entries) {
      if (!f.toLowerCase().endsWith(".spl")) continue;
      const full = path.resolve(dir, f);
      if (absCurrent && full === absCurrent) continue;
      if (seenFiles.has(full)) continue;
      seenFiles.add(full);
      try {
        const parsed = parseSplDeclarations(fs.readFileSync(full, "utf8"));
        const stem = path.basename(full, path.extname(full));
        const modName = parsed.moduleName || stem;
        const symbols = new Map();
        for (const t of parsed.types) {
          if (t.isPub) symbols.set(t.name, { ...t, from: `self::${modName}` });
        }
        for (const fn of parsed.functions) {
          if (fn.isPub) symbols.set(fn.name, { ...fn, from: `self::${modName}` });
        }
        const entry = {
          file: path.relative(projectCtx.projectDir, full).replace(/\\/g, "/"),
          moduleName: modName,
          stem,
          symbols,
        };
        if (!selfModules.has(modName)) selfModules.set(modName, entry);
        if (stem !== modName && !selfModules.has(stem)) selfModules.set(stem, entry);
      } catch {
        // skip unreadable file
      }
    }
  }

  const scanDepDirectory = (depName, depDir) => {
    const pkgSymbols = new Map();
    const submodules = new Map();
    const depScanDirs = [path.join(depDir, "src"), depDir];
    const depSeen = new Set();
    for (const d of depScanDirs) {
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
      let files;
      try {
        files = fs.readdirSync(d);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.toLowerCase().endsWith(".spl")) continue;
        const full = path.resolve(d, f);
        if (depSeen.has(full)) continue;
        depSeen.add(full);
        try {
          const parsed = parseSplDeclarations(fs.readFileSync(full, "utf8"));
          const stem = path.basename(full, path.extname(full));
          const subName = parsed.moduleName || stem;
          const subSyms = new Map();
          for (const t of parsed.types) {
            if (!t.isPub) continue;
            const sym = { ...t, from: depName };
            subSyms.set(t.name, sym);
            if (!pkgSymbols.has(t.name)) pkgSymbols.set(t.name, sym);
          }
          for (const fn of parsed.functions) {
            if (!fn.isPub) continue;
            const sym = { ...fn, from: depName };
            subSyms.set(fn.name, sym);
            if (!pkgSymbols.has(fn.name)) pkgSymbols.set(fn.name, sym);
          }
          submodules.set(subName, subSyms);
          if (stem !== subName && !submodules.has(stem)) submodules.set(stem, subSyms);
        } catch {
          // ignore
        }
      }
    }
    depPackages.set(depName, { symbols: pkgSymbols, submodules });
  };

  // Discover local path dependencies from root manifest
  if (projectCtx.rootCaps && projectCtx.rootCaps.dependencies) {
    for (const [depName, depSpec] of projectCtx.rootCaps.dependencies.entries()) {
      if (depSpec.path) {
        scanDepDirectory(depName, path.resolve(projectCtx.projectDir, depSpec.path));
      } else {
        depPackages.set(depName, { symbols: new Map(), submodules: new Map() });
      }
    }
  }

  // Auto-discover vendored packages under `<projectDir>/dependencies/<pkg>/`
  const vendoredRoot = path.join(projectCtx.projectDir, "dependencies");
  if (fs.existsSync(vendoredRoot) && fs.statSync(vendoredRoot).isDirectory()) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(vendoredRoot);
    } catch {
      dirs = [];
    }
    for (const entry of dirs) {
      const depDir = path.join(vendoredRoot, entry);
      if (!fs.existsSync(depDir) || !fs.statSync(depDir).isDirectory()) continue;
      let pkgName = entry;
      for (const mName of ["catalog.toml", "spl.toml"]) {
        const mp = path.join(depDir, mName);
        if (fs.existsSync(mp) && fs.statSync(mp).isFile()) {
          try {
            const mText = fs.readFileSync(mp, "utf8");
            const nm = /^\s*\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(mText);
            if (nm) pkgName = nm[1];
          } catch {
            // ignore
          }
          break;
        }
      }
      if (!depPackages.has(pkgName)) {
        scanDepDirectory(pkgName, depDir);
      }
    }
  }

  return { selfModules, depPackages };
}

/**
 * Resolves all symbols currently imported via `use ...;` in `parsedDoc`.
 */
function resolveActiveImportedSymbols(parsedDoc, discovered) {
  const imported = new Map(); // localName -> sym
  for (const u of parsedDoc.uses) {
    const p = u.modulePath;
    if (p[0] === "self" && p.length >= 2) {
      const mod = discovered.selfModules.get(p[1]);
      if (!mod) continue;
      if (u.items && u.items.length > 0) {
        for (const item of u.items) {
          const sym = mod.symbols.get(item);
          if (sym) imported.set(sym.name, sym);
        }
      } else if (p.length === 2) {
        for (const sym of mod.symbols.values()) imported.set(sym.name, sym);
      } else if (p.length === 3) {
        const sym = mod.symbols.get(p[2]);
        if (sym) imported.set(sym.name, sym);
      }
    } else if (p[0]) {
      const pkg = discovered.depPackages.get(p[0]);
      if (!pkg) continue;
      if (u.items && u.items.length > 0) {
        const tbl = p.length === 2 ? pkg.submodules.get(p[1]) : pkg.symbols;
        if (!tbl) continue;
        for (const item of u.items) {
          const sym = tbl.get(item);
          if (sym) imported.set(sym.name, sym);
        }
      } else if (p.length === 1) {
        for (const sym of pkg.symbols.values()) imported.set(sym.name, sym);
      } else if (p.length === 2) {
        const sym = pkg.symbols.get(p[1]);
        const sub = pkg.submodules.get(p[1]);
        if (sym) imported.set(sym.name, sym);
        else if (sub) {
          for (const s of sub.values()) imported.set(s.name, s);
        }
      } else if (p.length === 3) {
        const sub = pkg.submodules.get(p[1]);
        const sym = sub ? sub.get(p[2]) : undefined;
        if (sym) imported.set(sym.name, sym);
      }
    }
  }
  return imported;
}

function buildRecordArgSnippet(args, startTabIndex = 1) {
  if (!args || args.length === 0) return "#{}";
  let idx = startTabIndex;
  const parts = args
    .filter((a) => !a.optional)
    .map((a) => {
      const placeholder =
        a.type === "int" || a.type === "float"
          ? `\${${idx++}:0}`
          : a.type === "bool"
            ? `\${${idx++}:true}`
            : a.type.endsWith("[]")
              ? `[\${${idx++}}]`
              : `"\${${idx++}:${a.name}}"`;
      return `${a.name}: ${placeholder}`;
    });
  if (parts.length === 0) return "#{}";
  return `#{ ${parts.join(", ")} }`;
}

function buildFnCallSnippet(fn) {
  if (!fn.params || fn.params.length === 0) return `${fn.name}()`;
  const args = fn.params.map((p, i) => `\${${i + 1}:${p.name}}`).join(", ");
  return `${fn.name}(${args})`;
}

/**
 * Computes code completion items for an SPL v5 `.spl` document at `(lineIndex, charIndex)`.
 */
function getSplCompletions(text, lineIndex, charIndex, opts = {}) {
  const lines = String(text || "").split(/\r?\n/);
  const currentLine = lines[lineIndex] ?? "";
  const prefix = currentLine.slice(0, charIndex);
  const suffix = currentLine.slice(charIndex);

  // Skip inside `//` single-line comment
  let inStr = false;
  for (let i = 0; i < prefix.length; i++) {
    if ((prefix[i] === '"' || prefix[i] === "`") && prefix[i - 1] !== "\\") inStr = !inStr;
    if (!inStr && prefix[i] === "/" && prefix[i + 1] === "/") return [];
  }

  const projectCtx = opts.projectCtx || resolveSplProjectContext(opts.filePath);
  const activeCaps = opts.activeCaps !== undefined ? opts.activeCaps : projectCtx.activeCaps;
  const parsedDoc = parseSplDeclarations(text);
  const discovered = opts.discovered || discoverImportableModules(opts.filePath, projectCtx);
  const importedSymbols = resolveActiveImportedSymbols(parsedDoc, discovered);

  // ------------------------------------------------------------------
  // 1. Inside `use ...` import declaration
  // ------------------------------------------------------------------
  const useLineMatch = /^\s*use\s+(.*)$/.exec(prefix);
  if (useLineMatch) {
    const afterUse = useLineMatch[1];

    // 1a. Inside `use mod::{ ... }`
    const braceMatch = /^([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)::\{\s*([^}]*)$/.exec(afterUse);
    if (braceMatch) {
      const modParts = braceMatch[1].split("::");
      const alreadyListed = new Set(
        braceMatch[2]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      );
      const tokMatch = /([A-Za-z0-9_]*)$/.exec(prefix);
      const replaceStart = charIndex - (tokMatch ? tokMatch[1].length : 0);

      let symTable = null;
      if (modParts[0] === "self" && modParts.length === 2) {
        symTable = discovered.selfModules.get(modParts[1])?.symbols ?? null;
      } else if (modParts[0]) {
        const pkg = discovered.depPackages.get(modParts[0]);
        if (pkg) symTable = modParts.length === 2 ? pkg.submodules.get(modParts[1]) ?? null : pkg.symbols;
      }
      if (!symTable) return [];

      const items = [];
      for (const sym of symTable.values()) {
        if (alreadyListed.has(sym.name)) continue;
        items.push({
          label: sym.name,
          kind: sym.kind === "type" ? "type" : "function",
          insertText: sym.name,
          isSnippet: false,
          detail: sym.signature,
          documentation: `Exported \`pub\` ${sym.kind} from \`${sym.from}\`.`,
          sortText: `0_${sym.name}`,
          replaceStart,
          replaceEnd: charIndex,
        });
      }
      return items;
    }

    // 1b. After `use self::` -> list sibling modules
    const selfMatch = /^self::([A-Za-z0-9_]*)$/.exec(afterUse);
    if (selfMatch) {
      const replaceStart = charIndex - selfMatch[1].length;
      const seen = new Set();
      const items = [];
      for (const [key, mod] of discovered.selfModules.entries()) {
        if (seen.has(mod.file)) continue;
        seen.add(mod.file);
        const pubCount = mod.symbols.size;
        items.push({
          label: mod.moduleName,
          kind: "module",
          insertText: `${mod.moduleName}::{ \${1} };`,
          isSnippet: true,
          detail: `${mod.file} (${pubCount} pub symbol${pubCount === 1 ? "" : "s"})`,
          documentation: `Intra-package sibling module \`self::${mod.moduleName}\` (\`${mod.file}\`).`,
          sortText: `0_${key}`,
          replaceStart,
          replaceEnd: charIndex,
        });
      }
      return items;
    }

    // 1c. After `use <mod>::` or `use self::<sub>::` -> list pub symbols & submodules
    const afterColons = /^([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)::([A-Za-z0-9_]*)$/.exec(afterUse);
    if (afterColons) {
      const modParts = afterColons[1].split("::");
      const replaceStart = charIndex - afterColons[2].length;
      const items = [];
      let symTable = null;
      let submodules = null;

      if (modParts[0] === "self" && modParts.length === 2) {
        symTable = discovered.selfModules.get(modParts[1])?.symbols ?? null;
      } else if (modParts[0]) {
        const pkg = discovered.depPackages.get(modParts[0]);
        if (pkg) {
          if (modParts.length === 1) {
            symTable = pkg.symbols;
            submodules = pkg.submodules;
          } else if (modParts.length === 2) {
            symTable = pkg.submodules.get(modParts[1]) ?? null;
          }
        }
      }

      if (symTable) {
        for (const sym of symTable.values()) {
          items.push({
            label: sym.name,
            kind: sym.kind === "type" ? "type" : "function",
            insertText: `${sym.name};`,
            isSnippet: false,
            detail: sym.signature,
            documentation: `Import \`${sym.name}\` from \`${sym.from}\`.`,
            sortText: `0_${sym.name}`,
            replaceStart,
            replaceEnd: charIndex,
          });
        }
      }
      if (submodules) {
        for (const subName of submodules.keys()) {
          items.push({
            label: subName,
            kind: "module",
            insertText: `${subName}::{ \${1} };`,
            isSnippet: true,
            detail: `Submodule of ${modParts[0]}`,
            documentation: `Import symbols from submodule \`${modParts[0]}::${subName}\`.`,
            sortText: `1_${subName}`,
            replaceStart,
            replaceEnd: charIndex,
          });
        }
      }
      return items;
    }

    // 1d. Right after `use ` -> list `self::<mod>` and `[dependencies]`
    const topUseTok = /([A-Za-z0-9_]*)$/.exec(afterUse);
    const replaceStart = charIndex - (topUseTok ? topUseTok[1].length : 0);
    const items = [];
    if (discovered.selfModules.size > 0) {
      items.push({
        label: "self",
        kind: "module",
        insertText: "self::",
        isSnippet: false,
        detail: `Sibling modules (${discovered.selfModules.size})`,
        documentation: "Import from an intra-package sibling `.spl` module.",
        sortText: "0_self",
        replaceStart,
        replaceEnd: charIndex,
      });
      const seenFiles = new Set();
      for (const mod of discovered.selfModules.values()) {
        if (seenFiles.has(mod.file)) continue;
        seenFiles.add(mod.file);
        items.push({
          label: `self::${mod.moduleName}`,
          kind: "module",
          insertText: `self::${mod.moduleName}::{ \${1} };`,
          isSnippet: true,
          detail: `${mod.file} (${mod.symbols.size} pub)`,
          documentation: `Import pub symbols from sibling module \`${mod.file}\`.`,
          sortText: `0_self::${mod.moduleName}`,
          replaceStart,
          replaceEnd: charIndex,
        });
      }
    }
    for (const [depName, pkg] of discovered.depPackages.entries()) {
      items.push({
        label: depName,
        kind: "module",
        insertText: `${depName}::{ \${1} };`,
        isSnippet: true,
        detail: `Dependency package (${pkg.symbols.size} pub)`,
        documentation: `Import pub symbols from dependency \`${depName}\`.`,
        sortText: `1_${depName}`,
        replaceStart,
        replaceEnd: charIndex,
      });
    }
    return items;
  }

  // ------------------------------------------------------------------
  // 2. String-literal capability arguments (`model.ask[T]("|")`, `fs.read("|")`, `shell.run("|")`, `sys.env("|")`)
  // ------------------------------------------------------------------
  const quoteCount = (prefix.match(/(?<!\\)"/g) || []).length;
  if (quoteCount % 2 === 1 && activeCaps) {
    const lastQuote = prefix.lastIndexOf('"');
    const beforeQuote = prefix.slice(0, lastQuote);
    const replaceStart = lastQuote + 1;
    const nextQuoteRel = suffix.indexOf('"');
    const replaceEnd = nextQuoteRel !== -1 ? charIndex + nextQuoteRel : charIndex;

    const mkStr = (label, detail, doc) => ({
      label,
      kind: "value",
      insertText: label,
      isSnippet: false,
      detail,
      documentation: doc,
      sortText: `0_${label}`,
      replaceStart,
      replaceEnd,
    });

    if (/\bmodel\.ask\s*\[[^\]]+\]\s*\(\s*$/.test(beforeQuote)) {
      return Array.from(activeCaps.models.entries()).map(([p, m]) =>
        mkStr(p, `Model profile (${m})`, `Declared \`[models].${p} = "${m}"\`.`)
      );
    }
    if (/\bmodel\.decide\s*\(\s*$/.test(beforeQuote)) {
      return Array.from(activeCaps.decisions.entries()).map(([p, m]) =>
        mkStr(p, `Decision profile (${m})`, `Declared \`[decisions].${p} = "${m}"\`.`)
      );
    }
    const fsCallMatch = /\bfs\.(read|write|append|exists|list|stat|walk)\s*\(\s*$/.exec(beforeQuote);
    if (fsCallMatch) {
      const op = fsCallMatch[1];
      return Array.from(activeCaps.fsRoots.keys()).map((root) => {
        const perms = activeCaps.fsRootPerms?.get(root) || [];
        const allowed = perms.length === 0 || perms.includes(op) || (op === "walk" && perms.includes("list") && perms.includes("stat"));
        return mkStr(
          root,
          allowed ? `FS root (${activeCaps.fsRoots.get(root)})` : `FS root (missing '${op}' permission)`,
          `Virtual FS root \`"${root}"\` permissions: \`${perms.join(", ") || activeCaps.fsRoots.get(root)}\`.`
        );
      });
    }
    if (/\bshell\.run\s*\(\s*$/.test(beforeQuote)) {
      return activeCaps.shellProfiles.map((p) => {
        const det = activeCaps.shellDetails?.get(p);
        return mkStr(p, det?.command ? `Shell: ${det.command}` : "Shell profile", `Declared \`[shell.${p}]\`.`);
      });
    }
    if (/\bsys\.env\s*\(\s*$/.test(beforeQuote)) {
      return activeCaps.envAllow.map((v) =>
        mkStr(v, "Allowed env var", `Declared in \`[env].allow\`.`)
      );
    }
    if (/\bmethod\s*:\s*$/.test(beforeQuote)) {
      const methods = activeCaps.webFetchMethods.length > 0 ? activeCaps.webFetchMethods : ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
      return methods.map((m) => mkStr(m, "Allowed HTTP method", `Permitted \`web.fetch\` method.`));
    }
    return [];
  }

  // ------------------------------------------------------------------
  // 3. Member / Namespace completion after `.`
  // ------------------------------------------------------------------

  // 3a. `mcp.<server>.<tool>`
  const mcpToolMatch = /\bmcp\.([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]*)$/.exec(prefix);
  if (mcpToolMatch) {
    const srv = mcpToolMatch[1];
    const replaceStart = charIndex - mcpToolMatch[2].length;
    const tools = activeCaps?.mcpTools?.get(srv);
    if (!tools) return [];
    const items = [];
    for (const tName of tools) {
      const det = activeCaps.mcpDetails?.get(`${srv}.${tName}`);
      const argSnip = buildRecordArgSnippet(det?.args, 1);
      const sigParts = det?.args?.length
        ? `{ ${det.args.map((a) => `${a.name}${a.optional ? "?" : ""}: ${a.type}`).join(", ")} }`
        : "{}";
      const retStr = det?.returns ? ` -> ${det.returns}` : "";
      items.push({
        label: tName,
        kind: "method",
        insertText: `${tName}(${argSnip})`,
        isSnippet: true,
        detail: `await mcp.${srv}.${tName}(${sigParts})${retStr}`,
        documentation: det?.description || `Catalog-declared MCP tool \`mcp.${srv}.${tName}\`.`,
        sortText: `0_${tName}`,
        replaceStart,
        replaceEnd: charIndex,
      });
    }
    return items;
  }

  // 3b. `mcp.<server>`
  const mcpSrvMatch = /\bmcp\.([A-Za-z0-9_]*)$/.exec(prefix);
  if (mcpSrvMatch) {
    const replaceStart = charIndex - mcpSrvMatch[1].length;
    if (!activeCaps || !activeCaps.mcpTools || activeCaps.mcpTools.size === 0) return [];
    const items = [];
    for (const [srv, tools] of activeCaps.mcpTools.entries()) {
      items.push({
        label: srv,
        kind: "module",
        insertText: `${srv}.`,
        isSnippet: false,
        detail: `MCP server (${tools.size} tool${tools.size === 1 ? "" : "s"}: ${Array.from(tools).join(", ")})`,
        documentation: `Declared MCP server \`mcp.${srv}\` with tools: ${Array.from(tools).map((t) => `\`${t}\``).join(", ")}.`,
        sortText: `0_${srv}`,
        replaceStart,
        replaceEnd: charIndex,
      });
    }
    return items;
  }

  // 3c. `tool.<name>`
  const jsToolMatch = /\btool\.([A-Za-z0-9_]*)$/.exec(prefix);
  if (jsToolMatch) {
    const replaceStart = charIndex - jsToolMatch[1].length;
    if (!activeCaps || !activeCaps.jsTools || activeCaps.jsTools.length === 0) return [];
    return activeCaps.jsTools.map((tName) => {
      const det = activeCaps.toolDetails?.get(tName);
      const argSnip = buildRecordArgSnippet(det?.args, 1);
      const sigParts = det?.args?.length
        ? `{ ${det.args.map((a) => `${a.name}${a.optional ? "?" : ""}: ${a.type}`).join(", ")} }`
        : "{}";
      const retStr = det?.returns ? ` -> ${det.returns}` : "";
      return {
        label: tName,
        kind: "method",
        insertText: `${tName}(${argSnip})`,
        isSnippet: true,
        detail: `tool.${tName}(${sigParts})${retStr}`,
        documentation: det?.description || `Catalog-declared host JS tool \`tool.${tName}\`.`,
        sortText: `0_${tName}`,
        replaceStart,
        replaceEnd: charIndex,
      };
    });
  }

  // 3d. `model.` / `web.` / `fs.` / `shell.` / built-in namespaces (`str.`, `seq.`, `rec.`, `json.`, `math.`, `sys.`, `list.`, `map.`)
  const nsMatch = /(\|>\s*)?\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]*)$/.exec(prefix);
  if (nsMatch) {
    const isPiped = Boolean(nsMatch[1]);
    const ns = nsMatch[2];
    const replaceStart = charIndex - nsMatch[3].length;

    if (ns === "model") {
      const firstModel = activeCaps && activeCaps.models.size > 0 ? Array.from(activeCaps.models.keys())[0] : "default";
      const firstDec = activeCaps && activeCaps.decisions.size > 0 ? Array.from(activeCaps.decisions.keys())[0] : "classifier_default";
      return [
        {
          label: "ask",
          kind: "method",
          insertText: `ask[\${1:Str}]("\${2:${firstModel}}", \${3:prompt})`,
          isSnippet: true,
          detail: "await model.ask[T](profile: Str, prompt: Str, opts?) -> T",
          documentation: `Structured LLM generation leaf effect.\n\nDeclared profiles: ${
            activeCaps && activeCaps.models.size > 0
              ? Array.from(activeCaps.models.keys()).map((k) => `\`${k}\``).join(", ")
              : "_(none in catalog)_"
          }`,
          sortText: "0_ask",
          replaceStart,
          replaceEnd: charIndex,
        },
        {
          label: "decide",
          kind: "method",
          insertText: `decide("\${1:${firstDec}}", \${2:prompt}, ["\${3:yes}", "\${4:no}"])`,
          isSnippet: true,
          detail: "await model.decide(profile: Str, prompt: Str, options: List[Str], opts?) -> Union",
          documentation: `Logprobs-calibrated classification leaf effect.\n\nDeclared profiles: ${
            activeCaps && activeCaps.decisions.size > 0
              ? Array.from(activeCaps.decisions.keys()).map((k) => `\`${k}\``).join(", ")
              : "_(none in catalog)_"
          }`,
          sortText: "0_decide",
          replaceStart,
          replaceEnd: charIndex,
        },
      ];
    }

    if (ns === "web") {
      const domainsDesc = activeCaps && activeCaps.webFetchDomains.length > 0
        ? `Allowed domains: ${activeCaps.webFetchDomains.map((d) => `\`${d}\``).join(", ")}`
        : "Not enabled in active catalog";
      return [
        {
          label: "fetch",
          kind: "method",
          insertText: `fetch(\${1:url})`,
          isSnippet: true,
          detail: "await web.fetch(url: Str, opts?) -> { status, body, headers, final_url, truncated }",
          documentation: `SSRF-protected HTTP fetch.\n\n${domainsDesc}`,
          sortText: "0_fetch",
          replaceStart,
          replaceEnd: charIndex,
        },
        {
          label: "search",
          kind: "method",
          insertText: `search(\${1:query})`,
          isSnippet: true,
          detail: "await web.search(query: Str, opts?) -> List[{ title, url, snippet }]",
          documentation: `Web search effect (${activeCaps?.webSearch ? "enabled in catalog" : "not enabled in active catalog"}).`,
          sortText: "0_search",
          replaceStart,
          replaceEnd: charIndex,
        },
      ];
    }

    if (ns === "fs") {
      const firstRoot = activeCaps && activeCaps.fsRoots.size > 0 ? Array.from(activeCaps.fsRoots.keys())[0] : "workspace";
      const fsOps = [
        { op: "read", sig: "fs.read(root: Str, path: Str) -> Str", snippet: `read("\${1:${firstRoot}}", "\${2:file.txt}")`, doc: "Read UTF-8 file contents." },
        { op: "write", sig: "fs.write(root: Str, path: Str, content: Str) -> Null", snippet: `write("\${1:${firstRoot}}", "\${2:out.txt}", \${3:content})`, doc: "Atomically write UTF-8 content to file." },
        { op: "append", sig: "fs.append(root: Str, path: Str, content: Str) -> Null", snippet: `append("\${1:${firstRoot}}", "\${2:log.txt}", \${3:line})`, doc: "Append UTF-8 content to file." },
        { op: "exists", sig: "fs.exists(root: Str, path: Str) -> Bool", snippet: `exists("\${1:${firstRoot}}", "\${2:file.txt}")`, doc: "Check if relative path exists inside virtual root." },
        { op: "list", sig: "fs.list(root: Str, dir: Str) -> List[Str]", snippet: `list("\${1:${firstRoot}}", "\${2:.}")`, doc: "List direct children of directory." },
        { op: "walk", sig: "fs.walk(root: Str, dir: Str) -> List[Str]", snippet: `walk("\${1:${firstRoot}}", "\${2:.}")`, doc: "Recursively list relative file paths under directory." },
        { op: "stat", sig: "fs.stat(root: Str, path: Str) -> { exists, is_file, is_dir, size_bytes }", snippet: `stat("\${1:${firstRoot}}", "\${2:file.txt}")`, doc: "Return file metadata." },
      ];
      return fsOps.map((f) => ({
        label: f.op,
        kind: "method",
        insertText: f.snippet,
        isSnippet: true,
        detail: f.sig,
        documentation: f.doc,
        sortText: `0_${f.op}`,
        replaceStart,
        replaceEnd: charIndex,
      }));
    }

    if (ns === "shell") {
      const firstProf = activeCaps && activeCaps.shellProfiles.length > 0 ? activeCaps.shellProfiles[0] : "cmd";
      const det = activeCaps?.shellDetails?.get(firstProf);
      const argSnip = buildRecordArgSnippet(det?.args, 2);
      return [
        {
          label: "run",
          kind: "method",
          insertText: `run("\${1:${firstProf}}", ${argSnip})`,
          isSnippet: true,
          detail: "shell.run(profile: Str, args: Record) -> { exit_code, stdout, stderr, truncated }",
          documentation: `Execute a pre-approved shell command template.\n\nDeclared profiles: ${
            activeCaps && activeCaps.shellProfiles.length > 0
              ? activeCaps.shellProfiles.map((p) => `\`${p}\``).join(", ")
              : "_(none in catalog)_"
          }`,
          sortText: "0_run",
          replaceStart,
          replaceEnd: charIndex,
        },
      ];
    }

    if (BUILTINS[ns]) {
      return BUILTINS[ns]
        .filter((b) => !isPiped || Boolean(b.pipeSnippet))
        .map((b) => ({
          label: b.name,
          kind: "method",
          insertText: isPiped && b.pipeSnippet ? b.pipeSnippet : b.snippet,
          isSnippet: true,
          detail: b.sig,
          documentation: b.doc,
          sortText: `0_${b.name}`,
          replaceStart,
          replaceEnd: charIndex,
        }));
    }

    return [];
  }

  // ------------------------------------------------------------------
  // 4. General identifier / type / imported symbol / namespace completion
  // ------------------------------------------------------------------
  const tokMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(prefix);
  const replaceStart = charIndex - (tokMatch ? tokMatch[1].length : 0);
  const beforeTok = prefix.slice(0, replaceStart);
  const inTypePos = /(?::|->|\bas\s+|\[|,)\s*$/.test(beforeTok) && !/#\{[^}]*$/.test(beforeTok);

  const items = [];
  const added = new Set();

  // 4a. Imported symbols (functions & types from `use ...;`)
  for (const sym of importedSymbols.values()) {
    added.add(sym.name);
    if (sym.kind === "type") {
      items.push({
        label: sym.name,
        kind: "type",
        insertText: sym.name,
        isSnippet: false,
        detail: `${sym.signature} (${sym.from})`,
        documentation: `Imported type from \`${sym.from}\`.`,
        sortText: inTypePos ? `0_${sym.name}` : `1_${sym.name}`,
        replaceStart,
        replaceEnd: charIndex,
      });
    } else {
      items.push({
        label: sym.name,
        kind: "function",
        insertText: buildFnCallSnippet(sym),
        isSnippet: true,
        detail: `${sym.signature} (${sym.from})`,
        documentation: `Imported ${sym.isAsync ? "`async` " : ""}function from \`${sym.from}\`.\n\n\`\`\`spl\n${sym.signature}\n\`\`\``,
        sortText: `0_${sym.name}`,
        replaceStart,
        replaceEnd: charIndex,
      });
    }
  }

  // 4b. Local functions, types, inputs, states, and locals
  for (const fn of parsedDoc.functions) {
    if (added.has(fn.name)) continue;
    added.add(fn.name);
    items.push({
      label: fn.name,
      kind: "function",
      insertText: buildFnCallSnippet(fn),
      isSnippet: true,
      detail: fn.signature,
      documentation: `Local ${fn.isAsync ? "`async` " : ""}function.`,
      sortText: `0_${fn.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }
  for (const t of parsedDoc.types) {
    if (added.has(t.name)) continue;
    added.add(t.name);
    items.push({
      label: t.name,
      kind: "type",
      insertText: t.name,
      isSnippet: false,
      detail: t.signature,
      documentation: "Local type alias.",
      sortText: inTypePos ? `0_${t.name}` : `2_${t.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }
  for (const inp of parsedDoc.inputs) {
    if (added.has(inp.name)) continue;
    added.add(inp.name);
    items.push({
      label: inp.name,
      kind: "variable",
      insertText: inp.name,
      isSnippet: false,
      detail: `input ${inp.name}: ${inp.type}`,
      documentation: "Workflow `input` parameter.",
      sortText: `1_${inp.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }
  for (const st of parsedDoc.states) {
    if (added.has(st.name)) continue;
    added.add(st.name);
    items.push({
      label: st.name,
      kind: "variable",
      insertText: st.name,
      isSnippet: false,
      detail: `state ${st.name}: ${st.type}`,
      documentation: "Durable transactional `state` binding.",
      sortText: `1_${st.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }
  for (const loc of parsedDoc.locals) {
    if (added.has(loc.name)) continue;
    added.add(loc.name);
    items.push({
      label: loc.name,
      kind: "variable",
      insertText: loc.name,
      isSnippet: false,
      detail: loc.type ? `let ${loc.name}: ${loc.type}` : `local ${loc.name}`,
      documentation: "Local variable.",
      sortText: `1_${loc.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }

  // 4c. Built-in types
  for (const ty of SPL_TYPES) {
    items.push({
      label: ty.name,
      kind: "type",
      insertText: ty.snippet,
      isSnippet: ty.snippet.includes("${"),
      detail: "SPL built-in type",
      documentation: ty.doc,
      sortText: inTypePos ? `0_${ty.name}` : `3_${ty.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }

  // 4d. Namespace roots & top-level built-ins (`log`, `len`)
  for (const ns of NAMESPACE_ROOTS) {
    items.push({
      label: ns.name,
      kind: "module",
      insertText: ns.name,
      isSnippet: false,
      detail: ns.detail,
      documentation: ns.doc,
      sortText: `2_${ns.name}`,
      replaceStart,
      replaceEnd: charIndex,
    });
  }
  items.push(
    {
      label: "log",
      kind: "function",
      insertText: "log(${1:msg})",
      isSnippet: true,
      detail: "log(...values) -> Void",
      documentation: "Emit a diagnostic log message without recording a trace effect.",
      sortText: "2_log",
      replaceStart,
      replaceEnd: charIndex,
    },
    {
      label: "len",
      kind: "function",
      insertText: "len(${1:val})",
      isSnippet: true,
      detail: "len(val: Str | List | Map) -> Int",
      documentation: "Return length of a string, list, or map.",
      sortText: "2_len",
      replaceStart,
      replaceEnd: charIndex,
    }
  );

  return items;
}

/**
 * Provides hover documentation for `.spl` files (built-ins, effects, MCP/JS tools, imported & local symbols).
 */
function getSplHover(text, lineIndex, charIndex, opts = {}) {
  const lines = String(text || "").split(/\r?\n/);
  const line = lines[lineIndex] ?? "";

  // Extract dotted identifier under cursor (e.g. `mcp.crm.get_customer`, `seq.map`, `fetch_repo`)
  let start = charIndex;
  let end = charIndex;
  while (start > 0 && /[A-Za-z0-9_.]/.test(line[start - 1])) start--;
  while (end < line.length && /[A-Za-z0-9_.]/.test(line[end])) end++;
  const expr = line.slice(start, end).replace(/^\.+|\.+$/g, "");
  if (!expr) return null;

  const projectCtx = opts.projectCtx || resolveSplProjectContext(opts.filePath);
  const activeCaps = opts.activeCaps !== undefined ? opts.activeCaps : projectCtx.activeCaps;
  const parts = expr.split(".");

  // MCP tool hover: `mcp.<server>.<tool>`
  if (parts[0] === "mcp" && parts.length >= 3 && activeCaps) {
    const srv = parts[1];
    const tName = parts.slice(2).join(".");
    const det = activeCaps.mcpDetails?.get(`${srv}.${tName}`);
    if (det) {
      const sigArgs = det.args.length
        ? `{ ${det.args.map((a) => `${a.name}${a.optional ? "?" : ""}: ${a.type}`).join(", ")} }`
        : "{}";
      return `**\`await mcp.${srv}.${tName}(${sigArgs})${det.returns ? ` -> ${det.returns}` : ""}\`**\n\n${det.description || "Catalog-declared MCP server tool."}`;
    }
  }

  // Host JS tool hover: `tool.<name>`
  if (parts[0] === "tool" && parts.length === 2 && activeCaps) {
    const det = activeCaps.toolDetails?.get(parts[1]);
    if (det) {
      const sigArgs = det.args.length
        ? `{ ${det.args.map((a) => `${a.name}${a.optional ? "?" : ""}: ${a.type}`).join(", ")} }`
        : "{}";
      return `**\`tool.${parts[1]}(${sigArgs})${det.returns ? ` -> ${det.returns}` : ""}\`**\n\n${det.description || "Catalog-declared host JS tool."}`;
    }
  }

  // Built-in hover: `<ns>.<method>`
  if (parts.length === 2 && BUILTINS[parts[0]]) {
    const found = BUILTINS[parts[0]].find((b) => b.name === parts[1]);
    if (found) {
      return `**\`${found.sig}\`**\n\n${found.doc}`;
    }
  }

  // Imported or local symbol hover
  if (parts.length === 1) {
    const parsedDoc = parseSplDeclarations(text);
    const discovered = opts.discovered || discoverImportableModules(opts.filePath, projectCtx);
    const imported = resolveActiveImportedSymbols(parsedDoc, discovered);
    const imp = imported.get(parts[0]);
    if (imp) {
      return `\`\`\`spl\n${imp.signature}\n\`\`\`\n\nImported from \`${imp.from}\`.`;
    }
    const localFn = parsedDoc.functions.find((f) => f.name === parts[0]);
    if (localFn) return `\`\`\`spl\n${localFn.signature}\n\`\`\``;
    const localType = parsedDoc.types.find((t) => t.name === parts[0]);
    if (localType) return `\`\`\`spl\n${localType.signature}\n\`\`\``;
  }

  return null;
}

module.exports = {
  BUILTINS,
  parseSplDeclarations,
  resolveSplProjectContext,
  discoverImportableModules,
  getSplCompletions,
  getSplHover,
};
