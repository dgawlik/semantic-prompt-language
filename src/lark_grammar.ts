import { SignatureCatalog } from "./catalog.js";
import { escapeJsonString, sortKeysCodePoint } from "./canonical.js";
import { KEYWORDS } from "./lexer.js";
import { JsonSchema } from "./types.js";

export const EFFECT_NAMESPACE_ROOTS = ["fs", "mcp", "model", "shell", "tool", "web"] as const;
export const BUILTIN_NAMESPACE_ROOTS = ["json", "len", "list", "log", "map", "math", "rec", "seq", "str", "sys"] as const;
export const TYPE_KEYWORD_ROOTS = ["Bool", "Error", "Float", "Int", "Json", "List", "Map", "Null", "Str", "Void"] as const;

export const LOWER_RESERVED_IDENT_WORDS: readonly string[] = sortKeysCodePoint([
  ...KEYWORDS,
  ...EFFECT_NAMESPACE_ROOTS,
  ...BUILTIN_NAMESPACE_ROOTS,
  "main",
]);

export const RESERVED_IDENT_WORDS: readonly string[] = sortKeysCodePoint([
  ...LOWER_RESERVED_IDENT_WORDS,
  ...TYPE_KEYWORD_ROOTS,
]);

const RESERVED_WORD_SET = new Set<string>(RESERVED_IDENT_WORDS);

const UPPER_START_CHARS: string[] = [];
const LOWER_START_CHARS: string[] = ["_"];
const IDENT_CONT_CHARS: string[] = [];

for (let c = 48; c <= 57; c++) IDENT_CONT_CHARS.push(String.fromCharCode(c));
for (let c = 65; c <= 90; c++) {
  const ch = String.fromCharCode(c);
  UPPER_START_CHARS.push(ch);
  IDENT_CONT_CHARS.push(ch);
}
IDENT_CONT_CHARS.push("_");
for (let c = 97; c <= 122; c++) {
  const ch = String.fromCharCode(c);
  LOWER_START_CHARS.push(ch);
  IDENT_CONT_CHARS.push(ch);
}
LOWER_START_CHARS.sort((a, b) => a.charCodeAt(0) - b.charCodeAt(0));
const ALL_START_CHARS = [...UPPER_START_CHARS, ...LOWER_START_CHARS].sort(
  (a, b) => a.charCodeAt(0) - b.charCodeAt(0)
);

function formatCharClass(chars: string[]): string {
  if (chars.length === 0) return "";
  if (chars.length === 1) return chars[0];
  let out = "[";
  let i = 0;
  while (i < chars.length) {
    let j = i;
    while (j + 1 < chars.length && chars[j + 1].charCodeAt(0) === chars[j].charCodeAt(0) + 1) {
      j++;
    }
    const runLen = j - i + 1;
    if (runLen >= 3) {
      out += `${chars[i]}-${chars[j]}`;
    } else if (runLen === 2) {
      out += `${chars[i]}${chars[j]}`;
    } else {
      out += chars[i];
    }
    i = j + 1;
  }
  out += "]";
  return out;
}

interface TrieNode {
  isWord: boolean;
  children: Map<string, TrieNode>;
}

/**
 * Builds an exact, llguidance-compatible (lookaround-free, greedy-only) regular
 * expression matching identifiers minus every word in `excludedWords`.
 *
 * `casing`:
 * - `"all"` (default): `[A-Za-z_][0-9A-Za-z_]*`
 * - `"lower"`: `[a-z_][0-9A-Za-z_]*` (for variables, functions, modules)
 * - `"upper"`: `[A-Z][0-9A-Za-z_]*` (for PascalCase type names)
 */
export function buildIdentExcludingRegex(
  excludedWords: Iterable<string>,
  casing: "all" | "lower" | "upper" = "all"
): string {
  const startBase =
    casing === "lower" ? LOWER_START_CHARS : casing === "upper" ? UPPER_START_CHARS : ALL_START_CHARS;
  const startSet = new Set(startBase);
  const root: TrieNode = { isWord: false, children: new Map() };
  let hasAny = false;

  for (const w of excludedWords) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(w) || !startSet.has(w[0])) continue;
    hasAny = true;
    let cur = root;
    for (let i = 0; i < w.length; i++) {
      const ch = w[i];
      let next = cur.children.get(ch);
      if (!next) {
        next = { isWord: false, children: new Map() };
        cur.children.set(ch, next);
      }
      cur = next;
    }
    cur.isWord = true;
  }

  if (!hasAny) {
    return `${formatCharClass(startBase)}[0-9A-Za-z_]*`;
  }

  function emitNode(node: TrieNode, isRoot: boolean): string {
    const childChars = new Set(node.children.keys());
    const alts: string[] = [];
    const base = isRoot ? startBase : IDENT_CONT_CHARS;
    const rest = formatCharClass(base.filter((ch) => !childChars.has(ch)));
    if (rest) {
      alts.push(`${rest}[0-9A-Za-z_]*`);
    }
    const sortedEntries = [...node.children.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [ch, child] of sortedEntries) {
      if (child.children.size === 0) {
        if (child.isWord) {
          alts.push(`${ch}[0-9A-Za-z_]+`);
        }
      } else {
        const sub = emitNode(child, false);
        alts.push(child.isWord ? `${ch}(${sub})` : `${ch}(${sub})?`);
      }
    }
    return alts.join("|");
  }

  return emitNode(root, true);
}

/**
 * Escapes an SPL string literal so it can appear as a Lark grammar literal
 * matching that exact quoted SPL string token (e.g. `default` -> `"\"default\""`).
 */
function larkQuotedSplString(value: string): string {
  return escapeJsonString(escapeJsonString(value));
}

function sanitizeRuleName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

function buildOptsRules(name: string, keys: readonly string[]): string[] {
  const keyAlts = keys.map((k) => escapeJsonString(k)).join(" | ");
  return [
    `${name}: "#{" (${name}_entry ("," ${name}_entry)* ","?)? "}"`,
    `${name}_entry: (${keyAlts}) ":" expr`,
  ];
}

/**
 * Builds a catalog-specialized Lark argument rule for an object `params_schema`
 * (used by `shell.run`, `tool.*`, and `mcp.*.*`), locking exact allowed field
 * keys at decode time while still permitting passing a variable (`IDENT`).
 */
function buildParamsArgRules(rulePrefix: string, schema: JsonSchema): { argRef: string; rules: string[] } {
  if (schema.type !== "object" || !schema.properties || typeof schema.properties !== "object") {
    return { argRef: "expr", rules: [] };
  }
  const props = schema.properties as Record<string, unknown>;
  const keys = sortKeysCodePoint(Object.keys(props));
  if (keys.length === 0) {
    return {
      argRef: rulePrefix,
      rules: [`${rulePrefix}: "#{" "}" | IDENT`],
    };
  }
  const entryRule = `${rulePrefix}_entry`;
  const entryAlts: string[] = [];
  for (const k of keys) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      const lit = escapeJsonString(k);
      entryAlts.push(!RESERVED_WORD_SET.has(k) ? `${lit} ":" expr` : `${lit} ":" expr`);
      if (!RESERVED_WORD_SET.has(k)) entryAlts.push(lit);
    } else {
      entryAlts.push(`${larkQuotedSplString(k)} ":" expr`);
    }
  }
  return {
    argRef: rulePrefix,
    rules: [
      `${rulePrefix}: "#{" (${entryRule} ("," ${entryRule})* ","?)? "}" | IDENT`,
      `${entryRule}: ${entryAlts.join(" | ")}`,
    ],
  };
}

const FS_READ_OPS = ["exists", "list", "read", "stat", "walk"] as const;
const FS_WRITE_OPS = ["append", "write"] as const;

export interface BuildLarkGrammarOptions {
  /**
   * When provided, specializes effect rules (`model.ask`, `model.decide`,
   * `web.search`, `web.fetch`, `fs.*`, `shell.run`, `tool.*`, `mcp.*`) to the
   * exact profiles, roots, permissions, tools, and parameter keys permitted by `catalog`.
   */
  catalog?: SignatureCatalog;
  /**
   * When true, restricts top-level programs to named modules (`module <name>;`)
   * with optional `use`/`type`/`state` declarations and one or more named functions
   * (`pub? async? fn <name>(...) -> Ret { ... }`), disallowing `fn main()` and top-level statements.
   */
  moduleOnly?: boolean;
  /**
   * Optional map of installed dependency module names -> exported `pub` symbol names,
   * locking `use <pkg>::{ ... };` declarations at decode time.
   */
  importedModules?: Record<string, string[]>;
  /**
   * When `"fn_refactor"`, constrains output strictly to optional helper `type` declarations
   * followed by one or more `fn` declarations (preventing edits to `module`, `use`, `input`,
   * `state`, or top-level statements during targeted function refactoring).
   */
  fragmentMode?: "fn_refactor";
}

/**
 * Generates a compact, llguidance-compatible NEW-LARK-SPEC SPL Lark CFG:
 * - Split casing (`IDENT` lowercase/snake_case vs `TYPE_IDENT` PascalCase) for a smaller lexer DFA
 * - Flat binary expression tier (precedence enforced by `parser.ts`)
 * - Unified `stmt` / `block` rules (jump/purity invariants enforced by `checker.ts`)
 * - Catalog-locked effect rules, strict `model.ask[T]` schemas, and `use` imports
 */
export function buildSplV5LarkGrammar(opts: BuildLarkGrammarOptions = {}): string {
  const identRegex = buildIdentExcludingRegex(LOWER_RESERVED_IDENT_WORDS, "lower");
  const typeIdentRegex = buildIdentExcludingRegex(TYPE_KEYWORD_ROOTS, "upper");

  const effectAlts: string[] = [];
  const effectRules: string[] = [];
  const allowSysHttpReq = !opts.catalog || opts.catalog.web.fetch.enabled;

  if (!opts.catalog) {
    effectAlts.push(
      "eff_ask",
      "eff_decide",
      "eff_web_search",
      "eff_web_fetch",
      "eff_fs",
      "eff_shell",
      "eff_js_tool",
      "eff_mcp_tool"
    );
    effectRules.push(
      'eff_ask: "model" "." "ask" "[" strict_type_expr "]" "(" STRING "," expr ("," ask_opts)? ")"',
      ...buildOptsRules("ask_opts", ["system", "input"]),
      'eff_decide: "model" "." "decide" "(" STRING "," expr "," decide_options ("," decide_opts)? ")"',
      'decide_options: "[" STRING ("," STRING)+ ","? "]"',
      ...buildOptsRules("decide_opts", ["min_confidence", "system", "context"]),
      'eff_web_search: "web" "." "search" "(" expr ("," web_search_opts)? ")"',
      ...buildOptsRules("web_search_opts", ["max_results", "domain"]),
      'eff_web_fetch: "web" "." "fetch" "(" expr ("," web_fetch_opts)? ")"',
      ...buildOptsRules("web_fetch_opts", ["method", "headers", "body"]),
      'eff_fs: "fs" "." ("read" | "exists" | "list" | "stat" | "walk") "(" STRING "," expr ")"',
      '      | "fs" "." ("write" | "append") "(" STRING "," expr "," expr ")"',
      'eff_shell: "shell" "." "run" "(" STRING "," expr ")"',
      'eff_js_tool: "tool" "." FIELD_IDENT "(" expr ")"',
      'eff_mcp_tool: "mcp" "." FIELD_IDENT "." FIELD_IDENT "(" expr ")"'
    );
  } else {
    const cat = opts.catalog;

    // model.ask: strict vs non-strict profiles
    const strictModels: string[] = [];
    const nonStrictModels: string[] = [];
    for (const p of sortKeysCodePoint(Object.keys(cat.models))) {
      if (cat.models[p].strict_schema) strictModels.push(p);
      else nonStrictModels.push(p);
    }
    const askAlts: string[] = [];
    if (strictModels.length > 0) {
      const profRule = strictModels.map(larkQuotedSplString).join(" | ");
      askAlts.push(`"model" "." "ask" "[" strict_type_expr "]" "(" (${profRule}) "," expr ("," ask_opts)? ")"`);
    }
    if (nonStrictModels.length > 0) {
      const profRule = nonStrictModels.map(larkQuotedSplString).join(" | ");
      askAlts.push(`"model" "." "ask" "[" type_expr "]" "(" (${profRule}) "," expr ("," ask_opts)? ")"`);
    }
    if (askAlts.length > 0) {
      effectAlts.push("eff_ask");
      effectRules.push(`eff_ask: ${askAlts.join("\n       | ")}`, ...buildOptsRules("ask_opts", ["system", "input"]));
    }

    const decisionProfiles = sortKeysCodePoint(Object.keys(cat.decisions));
    if (decisionProfiles.length > 0) {
      effectAlts.push("eff_decide");
      const profRule = decisionProfiles.map(larkQuotedSplString).join(" | ");
      effectRules.push(
        `eff_decide: "model" "." "decide" "(" (${profRule}) "," expr "," decide_options ("," decide_opts)? ")"`,
        'decide_options: "[" STRING ("," STRING)+ ","? "]"',
        ...buildOptsRules("decide_opts", ["min_confidence", "system", "context"])
      );
    }

    if (cat.web.search.enabled) {
      effectAlts.push("eff_web_search");
      effectRules.push(
        'eff_web_search: "web" "." "search" "(" expr ("," web_search_opts)? ")"',
        ...buildOptsRules("web_search_opts", ["max_results", "domain"])
      );
    }

    if (cat.web.fetch.enabled) {
      effectAlts.push("eff_web_fetch");
      effectRules.push(
        'eff_web_fetch: "web" "." "fetch" "(" expr ("," web_fetch_opts)? ")"',
        ...buildOptsRules("web_fetch_opts", ["method", "headers", "body"])
      );
    }

    const fsAlts: string[] = [];
    for (const rootName of sortKeysCodePoint(Object.keys(cat.fs_roots))) {
      const perms = new Set(cat.fs_roots[rootName].permissions);
      const rootLit = larkQuotedSplString(rootName);
      const readOps = FS_READ_OPS.filter((op) =>
        op === "walk" ? perms.has("walk") || (perms.has("list") && perms.has("stat")) : perms.has(op)
      );
      if (readOps.length > 0) {
        fsAlts.push(`"fs" "." (${readOps.map((op) => `"${op}"`).join(" | ")}) "(" ${rootLit} "," expr ")"`);
      }
      const writeOps = FS_WRITE_OPS.filter((op) => perms.has(op));
      if (writeOps.length > 0) {
        fsAlts.push(`"fs" "." (${writeOps.map((op) => `"${op}"`).join(" | ")}) "(" ${rootLit} "," expr "," expr ")"`);
      }
    }
    if (fsAlts.length > 0) {
      effectAlts.push("eff_fs");
      effectRules.push(`eff_fs: ${fsAlts.join("\n      | ")}`);
    }

    const shellProfiles = sortKeysCodePoint(Object.keys(cat.shell_profiles));
    if (shellProfiles.length > 0) {
      effectAlts.push("eff_shell");
      const shellAlts: string[] = [];
      const shellParamRules: string[] = [];
      shellProfiles.forEach((p, idx) => {
        const built = buildParamsArgRules(`shell_args_${idx}_${sanitizeRuleName(p)}`, cat.shell_profiles[p].params_schema);
        shellAlts.push(`"shell" "." "run" "(" ${larkQuotedSplString(p)} "," ${built.argRef} ")"`);
        shellParamRules.push(...built.rules);
      });
      effectRules.push(`eff_shell: ${shellAlts.join("\n         | ")}`, ...shellParamRules);
    }

    const jsTools = sortKeysCodePoint(Object.keys(cat.js_tools));
    if (jsTools.length > 0) {
      effectAlts.push("eff_js_tool");
      const toolAlts: string[] = [];
      const toolParamRules: string[] = [];
      jsTools.forEach((name, idx) => {
        const built = buildParamsArgRules(`tool_args_${idx}_${sanitizeRuleName(name)}`, cat.js_tools[name].params_schema);
        toolAlts.push(`"tool" "." ${escapeJsonString(name)} "(" ${built.argRef} ")"`);
        toolParamRules.push(...built.rules);
      });
      effectRules.push(`eff_js_tool: ${toolAlts.join("\n           | ")}`, ...toolParamRules);
    }

    const mcpAlts: string[] = [];
    const mcpParamRules: string[] = [];
    let mcpIdx = 0;
    for (const srv of sortKeysCodePoint(Object.keys(cat.mcp_tools))) {
      for (const tool of sortKeysCodePoint(Object.keys(cat.mcp_tools[srv]))) {
        const built = buildParamsArgRules(
          `mcp_args_${mcpIdx++}_${sanitizeRuleName(srv)}_${sanitizeRuleName(tool)}`,
          cat.mcp_tools[srv][tool].params_schema
        );
        mcpAlts.push(`"mcp" "." ${escapeJsonString(srv)} "." ${escapeJsonString(tool)} "(" ${built.argRef} ")"`);
        mcpParamRules.push(...built.rules);
      }
    }
    if (mcpAlts.length > 0) {
      effectAlts.push("eff_mcp_tool");
      effectRules.push(`eff_mcp_tool: ${mcpAlts.join("\n            | ")}`, ...mcpParamRules);
    }
  }

  const primaryEffectLine = effectAlts.length > 0 ? "       | effect_expr\n" : "";
  const effectSection =
    effectAlts.length > 0
      ? `effect_expr: ${effectAlts.join(" | ")}\n${effectRules.join("\n")}\n\n`
      : "";

  const sysOps = allowSysHttpReq
    ? '"now_ms" | "iso_date" | "date_add_days" | "sleep_ms" | "env" | "log" | "http_req"'
    : '"now_ms" | "iso_date" | "date_add_days" | "sleep_ms" | "env" | "log"';

  const genericUseRule =
    'use_decl: "use" IDENT ("::" IDENT)? "::" ("{" (IDENT | TYPE_IDENT) ("," (IDENT | TYPE_IDENT))* ","? "}" | IDENT | TYPE_IDENT) ";"';

  let useRuleSection = genericUseRule;
  if (opts.importedModules && Object.keys(opts.importedModules).length > 0) {
    const useAlts: string[] = [];
    for (const modName of sortKeysCodePoint(Object.keys(opts.importedModules))) {
      const syms = sortKeysCodePoint(opts.importedModules[modName]);
      if (syms.length === 0) continue;
      const modParts = modName.split("::").map(escapeJsonString).join(' "::" ');
      const symChoice = syms.map(escapeJsonString).join(" | ");
      useAlts.push(
        `"use" ${modParts} "::" "{" (${symChoice}) ("," (${symChoice}))* ","? "}" ";"`,
        `"use" ${modParts} "::" (${symChoice}) ";"`
      );
    }
    if (useAlts.length > 0) {
      useRuleSection = `use_decl: ${useAlts.join("\n        | ")}`;
    }
  }

  const hasExplicitImports = Boolean(opts.importedModules && Object.keys(opts.importedModules).length > 0);
  const allowUseInModule = !opts.moduleOnly || hasExplicitImports;

  const programHeaderSection =
    opts.fragmentMode === "fn_refactor"
      ? `program: type_decl* (fn_decl | main_fn_decl)+

type_decl: "pub"? "type" TYPE_IDENT "=" type_expr ";"
fn_decl: "pub"? "async"? "fn" IDENT "(" param_list? ")" "->" type_expr block
main_fn_decl: "async"? "fn" "main" "(" ")" "->" type_expr block`
      : opts.moduleOnly
        ? `program: module_decl ${allowUseInModule ? "use_decl* " : ""}module_header_decl* fn_decl+

module_decl: "module" IDENT ";"
${allowUseInModule ? useRuleSection + "\n" : ""}module_header_decl: type_decl | state_decl

type_decl: "pub"? "type" TYPE_IDENT "=" type_expr ";"
state_decl: "state" IDENT ":" type_expr "=" expr ";"
fn_decl: "pub"? "async"? "fn" IDENT "(" param_list? ")" "->" type_expr block`
        : `program: module_decl use_decl* header_decl* fn_decl+
       | use_decl* header_decl* (fn_decl* main_fn_decl | stmt+)

module_decl: "module" IDENT ";"
${useRuleSection}
header_decl: type_decl | input_decl | state_decl

type_decl: "pub"? "type" TYPE_IDENT "=" type_expr ";"
input_decl: "input" IDENT ":" type_expr ("=" expr)? ";"
state_decl: "state" IDENT ":" type_expr "=" expr ";"
fn_decl: "pub"? "async"? "fn" IDENT "(" param_list? ")" "->" type_expr block
main_fn_decl: "async"? "fn" "main" "(" ")" "->" type_expr block`;

  return `start: program

${programHeaderSection}

param_list: param ("," param)*
param: IDENT ":" type_expr

type_expr: str_union_type | union_or_nullable_type
str_union_type: STRING ("|" STRING)+ "?"?
union_or_nullable_type: record_or_named_type ("|" record_or_named_type)+ "?"?
                      | nullable_type
record_or_named_type: "{" field_type_list? "}" | TYPE_IDENT
nullable_type: base_type "?"?
base_type: "Null" | "Bool" | "Int" | "Float" | "Str" | "Json" | "Void" | "Error"
         | "List" "[" type_expr "]"
         | "Map" "[" "Str" "," type_expr "]"
         | "{" field_type_list? "}"
         | TYPE_IDENT
field_type_list: field_type ("," field_type)* ","?
field_type: FIELD_IDENT "?"? ":" field_value_type
field_value_type: STRING ("|" STRING)* "?"? | union_or_nullable_type

strict_type_expr: str_union_type | strict_base_type "?"?
strict_base_type: "Null" | "Bool" | "Int" | "Float" | "Str"
                | "List" "[" strict_type_expr "]"
                | "{" strict_field_type_list? "}"
                | TYPE_IDENT
strict_field_type_list: strict_field_type ("," strict_field_type)* ","?
strict_field_type: FIELD_IDENT ":" strict_type_expr

block: "{" stmt* "}"

stmt: "let" "mut"? IDENT (":" type_expr)? "=" expr ";"
    | lvalue "=" expr ";"
    | if_stmt
    | switch_stmt
    | "loop" block
    | "for" IDENT "in" expr block
    | "try" block "catch" IDENT block
    | "return" expr? ";"
    | "break" ";"
    | "continue" ";"
    | expr ";"

lvalue: IDENT ("." FIELD_IDENT | "[" expr "]")*
if_stmt: "if" expr block ("else" (if_stmt | block))?
switch_stmt: "switch" expr "{" switch_case* switch_default? "}"
switch_case: "case" case_lit ("," case_lit)* ":" block
switch_default: "default" ":" block
case_lit: STRING | INT | "true" | "false"

expr: pipe_expr
pipe_expr: bin_expr ("|>" pipe_target)*
pipe_target: pipe_builtin_call | fn_call
bin_expr: unary_expr (BIN_OP unary_expr)*
unary_expr: ("await" | "try" "?" | UNARY_OP) unary_expr
          | postfix_expr ("as" nullable_type)?

postfix_expr: primary postfix_op*
postfix_op: "." FIELD_IDENT | "?." FIELD_IDENT | "[" expr "]" | "?.[" expr "]"

arg_list: expr ("," expr)* ","?
lambda1: "(" IDENT ")" "=>" expr
lambda2: "(" IDENT "," IDENT ")" "=>" expr

primary: literal
${primaryEffectLine}       | builtin_call
       | typed_empty_ctor
       | fn_call
       | template_str
       | list_lit
       | record_lit
       | IDENT
       | "(" expr ")"

fn_call: IDENT "(" arg_list? ")"
typed_empty_ctor: "List" "[" type_expr "]" "(" ")"
                | "Map" "[" ("Str" ",")? type_expr "]" "(" ")"

builtin_call: "seq" "." ("map" | "filter" | "flat_map" | "sort_by" | "group_by" | "find") "(" expr "," lambda1 ")"
            | "seq" "." "reduce" "(" expr "," expr "," lambda2 ")"
            | "seq" "." ("slice" | "concat" | "len" | "unique") "(" arg_list ")"
            | "rec" "." ("keys" | "values" | "entries" | "get" | "del" | "has" | "merge" | "set") "(" arg_list ")"
            | "str" "." ("trim" | "lower" | "upper" | "len" | "split" | "join" | "match" | "contains" | "starts_with" | "ends_with" | "slice" | "replace" | "fmt" | "base64_encode" | "base64_decode" | "url_encode" | "parse_float" | "parse_int") "(" arg_list ")"
            | "json" "." ("stringify" | "parse" | "strip_nulls") "(" expr ")"
            | "math" "." ("abs" | "floor" | "ceil" | "round" | "min" | "max" | "pow" | "clamp") "(" arg_list ")"
            | "sys" "." (${sysOps}) "(" arg_list? ")"

pipe_builtin_call: "seq" "." ("map" | "filter" | "flat_map" | "sort_by" | "group_by" | "find") "(" lambda1 ")"
                 | "seq" "." "reduce" "(" expr "," lambda2 ")"
                 | "seq" "." ("slice" | "concat" | "len" | "unique") "(" arg_list? ")"
                 | "rec" "." ("keys" | "values" | "entries" | "get" | "del" | "has" | "merge" | "set") "(" arg_list? ")"
                 | "str" "." ("trim" | "lower" | "upper" | "len" | "split" | "join" | "match" | "contains" | "starts_with" | "ends_with" | "slice" | "replace" | "base64_encode" | "base64_decode" | "url_encode" | "parse_float" | "parse_int") "(" arg_list? ")"
                 | "json" "." ("stringify" | "parse" | "strip_nulls") "(" ")"
                 | "math" "." ("abs" | "floor" | "ceil" | "round" | "min" | "max" | "pow" | "clamp") "(" arg_list? ")"

${effectSection}literal: "null" | "true" | "false" | FLOAT | INT | STRING
list_lit: "[" arg_list? "]"
record_lit: "#{" record_entry_list? "}"
record_entry_list: record_entry ("," record_entry)* ","?
record_entry: "..." expr | (FIELD_IDENT | STRING) ":" expr | IDENT

template_str: TEMPLATE_NO_SUB
            | TEMPLATE_HEAD expr (TEMPLATE_MIDDLE expr)* TEMPLATE_TAIL

BIN_OP: "??" | "or" | "and" | "==" | "!=" | "<=" | ">=" | "<" | ">" | "..=" | ".." | ">>>" | "<<" | ">>" | "+" | "-" | "*" | "/" | "%" | "|" | "^" | "&"
UNARY_OP: "!" | "-" | "~"

IDENT: /${identRegex}/
TYPE_IDENT: /${typeIdentRegex}/
FIELD_IDENT: /[A-Za-z_][A-Za-z0-9_]*/
FLOAT: /[0-9][0-9_]*\\.[0-9][0-9_]*([eE][+-]?[0-9]+)?|[0-9][0-9_]*[eE][+-]?[0-9]+/
INT: /0[xX][0-9a-fA-F][0-9a-fA-F_]*|[0-9][0-9_]*/
STRING: /"([^"\\\\\\r\\n]|\\\\["\\\\nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})*"/
TEMPLATE_NO_SUB: /\`(([^\`\\\\$]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})|\\$+([^\`\\\\\${]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\}))*\\$*\`/
TEMPLATE_HEAD: /\`(([^\`\\\\$]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})|\\$+([^\`\\\\\${]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\}))*\\$*\\$\\{/
TEMPLATE_MIDDLE: /\\}(([^\`\\\\$]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})|\\$+([^\`\\\\\${]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\}))*\\$*\\$\\{/
TEMPLATE_TAIL: /\\}(([^\`\\\\$]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})|\\$+([^\`\\\\\${]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\}))*\\$*\`/

%ignore /[ \\t\\r\\n]+/
`;
}

/**
 * Convenience helper for building a catalog-specialized Lark CFG for
 * `translateProseToSpl` (emits named modules consisting of one or more functions).
 */
export function buildCatalogLarkGrammar(
  catalog: SignatureCatalog,
  opts: {
    moduleOnly?: boolean;
    importedModules?: Record<string, string[]>;
    fragmentMode?: "fn_refactor";
  } = {}
): string {
  return buildSplV5LarkGrammar({
    catalog,
    moduleOnly: opts.moduleOnly ?? true,
    importedModules: opts.importedModules,
    fragmentMode: opts.fragmentMode,
  });
}
