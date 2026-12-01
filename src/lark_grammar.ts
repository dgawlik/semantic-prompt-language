import { SignatureCatalog } from "./catalog.js";
import { escapeJsonString, sortKeysCodePoint } from "./canonical.js";
import { KEYWORDS } from "./lexer.js";
import { JsonSchema } from "./types.js";

export const EFFECT_NAMESPACE_ROOTS = ["fs", "mcp", "model", "shell", "tool", "web"] as const;
export const BUILTIN_NAMESPACE_ROOTS = ["json", "len", "list", "log", "map", "math", "rec", "seq", "str", "sys"] as const;
export const TYPE_KEYWORD_ROOTS = ["Bool", "Error", "Float", "Int", "Json", "List", "Map", "Null", "Str", "Void"] as const;

export const RESERVED_IDENT_WORDS: readonly string[] = sortKeysCodePoint([
  ...KEYWORDS,
  ...EFFECT_NAMESPACE_ROOTS,
  ...BUILTIN_NAMESPACE_ROOTS,
  ...TYPE_KEYWORD_ROOTS,
  "main",
]);

const RESERVED_WORD_SET = new Set<string>(RESERVED_IDENT_WORDS);

const IDENT_START_CHARS: string[] = [];
const IDENT_CONT_CHARS: string[] = [];

for (let c = 48; c <= 57; c++) IDENT_CONT_CHARS.push(String.fromCharCode(c));
for (let c = 65; c <= 90; c++) {
  const ch = String.fromCharCode(c);
  IDENT_START_CHARS.push(ch);
  IDENT_CONT_CHARS.push(ch);
}
IDENT_START_CHARS.push("_");
IDENT_CONT_CHARS.push("_");
for (let c = 97; c <= 122; c++) {
  const ch = String.fromCharCode(c);
  IDENT_START_CHARS.push(ch);
  IDENT_CONT_CHARS.push(ch);
}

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

function charClassExcluding(isStart: boolean, excluded: Set<string>): string {
  const base = isStart ? IDENT_START_CHARS : IDENT_CONT_CHARS;
  const remaining = base.filter((ch) => !excluded.has(ch));
  return formatCharClass(remaining);
}

interface TrieNode {
  isWord: boolean;
  children: Map<string, TrieNode>;
}

function makeTrieNode(): TrieNode {
  return { isWord: false, children: new Map() };
}

/**
 * Builds an exact, llguidance-compatible (lookaround-free, greedy-only) regular
 * expression matching `[A-Za-z_][A-Za-z0-9_]*` minus every word in `excludedWords`.
 */
export function buildIdentExcludingRegex(excludedWords: Iterable<string>): string {
  const root = makeTrieNode();
  let hasAny = false;
  for (const w of excludedWords) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) continue;
    hasAny = true;
    let cur = root;
    for (let i = 0; i < w.length; i++) {
      const ch = w[i];
      let next = cur.children.get(ch);
      if (!next) {
        next = makeTrieNode();
        cur.children.set(ch, next);
      }
      cur = next;
    }
    cur.isWord = true;
  }
  if (!hasAny) {
    return "[A-Za-z_][A-Za-z0-9_]*";
  }

  function emitNode(node: TrieNode, isRoot: boolean): string {
    const childChars = new Set(node.children.keys());
    const alts: string[] = [];
    const rest = charClassExcluding(isRoot, childChars);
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
        if (child.isWord) {
          alts.push(`${ch}(${sub})`);
        } else {
          alts.push(`${ch}(${sub})?`);
        }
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
  const splLiteral = escapeJsonString(value);
  return escapeJsonString(splLiteral);
}

function sanitizeRuleName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]/g, "_");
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
    const isValidIdent = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k);
    if (isValidIdent) {
      const lit = escapeJsonString(k);
      if (!RESERVED_WORD_SET.has(k)) {
        entryAlts.push(`${lit} ":" expr`, lit);
      } else {
        entryAlts.push(`${lit} ":" expr`);
      }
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
}

/**
 * Generates an llguidance-compatible NEW-LARK-SPEC SPL Lark CFG (LL(1)-friendly,
 * bracket generics `List[T]` / `Map[Str, T]`, `#{}` records, `|>` pipes, lambdas,
 * `..` / `..=` ranges, `loop {}`, `async fn` / `await`, orthogonal `seq`/`rec`/`str`/`json`/`math`/`sys`
 * stdlib, and catalog-specialized awaitable SPL effects).
 */
export function buildSplV5LarkGrammar(opts: BuildLarkGrammarOptions = {}): string {
  const identRegex = buildIdentExcludingRegex(RESERVED_IDENT_WORDS);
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
      'ask_opts: "#{" (ask_opt_entry ("," ask_opt_entry)* ","?)? "}"',
      'ask_opt_entry: ("system" | "input") ":" expr',
      "",
      'eff_decide: "model" "." "decide" "(" STRING "," expr "," decide_options ("," decide_opts)? ")"',
      'decide_options: "[" STRING ("," STRING)+ ","? "]"',
      'decide_opts: "#{" (decide_opt_entry ("," decide_opt_entry)* ","?)? "}"',
      'decide_opt_entry: ("min_confidence" | "system" | "context") ":" expr',
      "",
      'eff_web_search: "web" "." "search" "(" expr ("," web_search_opts)? ")"',
      'web_search_opts: "#{" (web_search_opt_entry ("," web_search_opt_entry)* ","?)? "}"',
      'web_search_opt_entry: ("max_results" | "domain") ":" expr',
      "",
      'eff_web_fetch: "web" "." "fetch" "(" expr ("," web_fetch_opts)? ")"',
      'web_fetch_opts: "#{" (web_fetch_opt_entry ("," web_fetch_opt_entry)* ","?)? "}"',
      'web_fetch_opt_entry: ("method" | "headers" | "body") ":" expr',
      "",
      'eff_fs: "fs" "." FS_READ_OP "(" STRING "," expr ")"',
      '      | "fs" "." FS_WRITE_OP "(" STRING "," expr "," expr ")"',
      'FS_READ_OP: "read" | "exists" | "list" | "stat" | "walk"',
      'FS_WRITE_OP: "write" | "append"',
      "",
      'eff_shell: "shell" "." "run" "(" STRING "," expr ")"',
      'eff_js_tool: "tool" "." FIELD_IDENT "(" expr ")"',
      'eff_mcp_tool: "mcp" "." FIELD_IDENT "." FIELD_IDENT "(" expr ")"'
    );
  } else {
    const cat = opts.catalog;

    // model.ask: split strict vs non-strict profiles using bracket generics `[T]`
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
      effectRules.push(
        `eff_ask: ${askAlts.join("\n       | ")}`,
        'ask_opts: "#{" (ask_opt_entry ("," ask_opt_entry)* ","?)? "}"',
        'ask_opt_entry: ("system" | "input") ":" expr'
      );
    }

    const decisionProfiles = sortKeysCodePoint(Object.keys(cat.decisions));
    if (decisionProfiles.length > 0) {
      effectAlts.push("eff_decide");
      const profRule = decisionProfiles.map(larkQuotedSplString).join(" | ");
      effectRules.push(
        `eff_decide: "model" "." "decide" "(" (${profRule}) "," expr "," decide_options ("," decide_opts)? ")"`,
        'decide_options: "[" STRING ("," STRING)+ ","? "]"',
        'decide_opts: "#{" (decide_opt_entry ("," decide_opt_entry)* ","?)? "}"',
        'decide_opt_entry: ("min_confidence" | "system" | "context") ":" expr'
      );
    }

    if (cat.web.search.enabled) {
      effectAlts.push("eff_web_search");
      effectRules.push(
        'eff_web_search: "web" "." "search" "(" expr ("," web_search_opts)? ")"',
        'web_search_opts: "#{" (web_search_opt_entry ("," web_search_opt_entry)* ","?)? "}"',
        'web_search_opt_entry: ("max_results" | "domain") ":" expr'
      );
    }

    if (cat.web.fetch.enabled) {
      effectAlts.push("eff_web_fetch");
      effectRules.push(
        'eff_web_fetch: "web" "." "fetch" "(" expr ("," web_fetch_opts)? ")"',
        'web_fetch_opts: "#{" (web_fetch_opt_entry ("," web_fetch_opt_entry)* ","?)? "}"',
        'web_fetch_opt_entry: ("method" | "headers" | "body") ":" expr'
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
        const opsExpr = readOps.map((op) => `"${op}"`).join(" | ");
        fsAlts.push(`"fs" "." (${opsExpr}) "(" ${rootLit} "," expr ")"`);
      }
      const writeOps = FS_WRITE_OPS.filter((op) => perms.has(op));
      if (writeOps.length > 0) {
        const opsExpr = writeOps.map((op) => `"${op}"`).join(" | ");
        fsAlts.push(`"fs" "." (${opsExpr}) "(" ${rootLit} "," expr "," expr ")"`);
      }
    }
    if (fsAlts.length > 0) {
      effectAlts.push("eff_fs");
      effectRules.push(`eff_fs: ${fsAlts.join("\n      | ")}`);
    }

    // shell.run with per-profile locked param keys
    const shellProfiles = sortKeysCodePoint(Object.keys(cat.shell_profiles));
    if (shellProfiles.length > 0) {
      effectAlts.push("eff_shell");
      const shellAlts: string[] = [];
      const shellParamRules: string[] = [];
      shellProfiles.forEach((p, idx) => {
        const rulePrefix = `shell_args_${idx}_${sanitizeRuleName(p)}`;
        const built = buildParamsArgRules(rulePrefix, cat.shell_profiles[p].params_schema);
        shellAlts.push(`"shell" "." "run" "(" ${larkQuotedSplString(p)} "," ${built.argRef} ")"`);
        shellParamRules.push(...built.rules);
      });
      effectRules.push(`eff_shell: ${shellAlts.join("\n         | ")}`, ...shellParamRules);
    }

    // tool.<name> with per-tool locked param keys
    const jsTools = sortKeysCodePoint(Object.keys(cat.js_tools));
    if (jsTools.length > 0) {
      effectAlts.push("eff_js_tool");
      const toolAlts: string[] = [];
      const toolParamRules: string[] = [];
      jsTools.forEach((name, idx) => {
        const rulePrefix = `tool_args_${idx}_${sanitizeRuleName(name)}`;
        const built = buildParamsArgRules(rulePrefix, cat.js_tools[name].params_schema);
        toolAlts.push(`"tool" "." ${escapeJsonString(name)} "(" ${built.argRef} ")"`);
        toolParamRules.push(...built.rules);
      });
      effectRules.push(`eff_js_tool: ${toolAlts.join("\n           | ")}`, ...toolParamRules);
    }

    // mcp.<server>.<tool> with per-tool locked param keys
    const mcpAlts: string[] = [];
    const mcpParamRules: string[] = [];
    let mcpIdx = 0;
    for (const srv of sortKeysCodePoint(Object.keys(cat.mcp_tools))) {
      for (const tool of sortKeysCodePoint(Object.keys(cat.mcp_tools[srv]))) {
        const rulePrefix = `mcp_args_${mcpIdx++}_${sanitizeRuleName(srv)}_${sanitizeRuleName(tool)}`;
        const built = buildParamsArgRules(rulePrefix, cat.mcp_tools[srv][tool].params_schema);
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
      ? `effect_expr: ${effectAlts.join("\n           | ")}\n\n${effectRules.join("\n")}\n\n`
      : "";
  const sysHttpReqLine = allowSysHttpReq
    ? '            | "sys" "." "http_req" "(" expr "," expr "," expr "," expr ")"\n'
    : "";

  let useRuleSection: string;
  if (opts.importedModules && Object.keys(opts.importedModules).length > 0) {
    const useAlts: string[] = [];
    for (const modName of sortKeysCodePoint(Object.keys(opts.importedModules))) {
      const syms = sortKeysCodePoint(opts.importedModules[modName]);
      if (syms.length === 0) continue;
      const modLit = escapeJsonString(modName);
      const symChoice = syms.map(escapeJsonString).join(" | ");
      useAlts.push(
        `"use" ${modLit} "::" "{" (${symChoice}) ("," (${symChoice}))* ","? "}" ";"`,
        `"use" ${modLit} "::" (${symChoice}) ";"`
      );
    }
    useRuleSection =
      useAlts.length > 0
        ? `use_decl: ${useAlts.join("\n        | ")}`
        : 'use_decl: "use" IDENT "::" ("{" IDENT ("," IDENT)* ","? "}" | IDENT) ";"';
  } else {
    useRuleSection = 'use_decl: "use" IDENT "::" ("{" IDENT ("," IDENT)* ","? "}" | IDENT) ";"';
  }

  const hasExplicitImports = Boolean(opts.importedModules && Object.keys(opts.importedModules).length > 0);
  const allowUseInModule = !opts.moduleOnly || hasExplicitImports;

  const programHeaderSection = opts.moduleOnly
    ? `program: module_decl ${allowUseInModule ? "use_decl* " : ""}module_header_decl* fn_decl+

module_decl: "module" IDENT ";"
${allowUseInModule ? useRuleSection + "\n" : ""}module_header_decl: type_decl
                  | state_decl

type_decl: "pub"? "type" IDENT "=" type_expr ";"
state_decl: "state" IDENT ":" type_expr "=" pure_expr ";"
fn_decl: "pub"? "async"? "fn" IDENT "(" param_list? ")" "->" type_expr block`
    : `program: module_decl use_decl* header_decl* fn_decl+
       | header_decl* (fn_decl* main_fn_decl | stmt+)

module_decl: "module" IDENT ";"
${useRuleSection}
header_decl: type_decl
           | input_decl
           | state_decl

type_decl: "pub"? "type" IDENT "=" type_expr ";"
input_decl: "input" IDENT ":" type_expr ("=" pure_expr)? ";"
state_decl: "state" IDENT ":" type_expr "=" pure_expr ";"
fn_decl: "pub"? "async"? "fn" IDENT "(" param_list? ")" "->" type_expr block
main_fn_decl: "async"? "fn" "main" "(" ")" "->" type_expr block`;

  return `start: program

${programHeaderSection}

param_list: param ("," param)*
param: IDENT ":" type_expr

type_expr: str_union_type
         | nullable_type

str_union_type: STRING ("|" STRING)+ "?"?
nullable_type: base_type "?"?

base_type: "Null"
         | "Bool"
         | "Int"
         | "Float"
         | "Str"
         | "Json"
         | "Void"
         | "Error"
         | "List" "[" type_expr "]"
         | "Map" "[" "Str" "," type_expr "]"
         | "{" field_type_list? "}"
         | IDENT

field_type_list: field_type ("," field_type)* ","?
field_type: FIELD_IDENT ":" type_expr

strict_type_expr: str_union_type
                | strict_nullable_type

strict_nullable_type: strict_base_type "?"?
strict_base_type: "Null"
                | "Bool"
                | "Int"
                | "Float"
                | "Str"
                | "List" "[" strict_type_expr "]"
                | "{" strict_field_type_list? "}"
                | IDENT

strict_field_type_list: strict_field_type ("," strict_field_type)* ","?
strict_field_type: FIELD_IDENT ":" strict_type_expr

block: "{" stmt* "}"
loop_block: "{" loop_stmt* "}"

stmt: let_stmt
    | assign_stmt
    | if_stmt
    | switch_stmt
    | loop_ctrl_stmt
    | for_stmt
    | try_stmt
    | return_stmt
    | expr_stmt

loop_stmt: let_stmt
         | assign_stmt
         | loop_if_stmt
         | loop_switch_stmt
         | loop_ctrl_stmt
         | for_stmt
         | loop_try_stmt
         | return_stmt
         | break_stmt
         | continue_stmt
         | expr_stmt

let_stmt: "let" "mut"? IDENT (":" type_expr)? "=" expr ";"

assign_stmt: lvalue "=" expr ";"
lvalue: IDENT lvalue_seg*
lvalue_seg: "." FIELD_IDENT
          | "[" expr "]"

if_stmt: "if" expr block ("else" (if_stmt | block))?
loop_if_stmt: "if" expr loop_block ("else" (loop_if_stmt | loop_block))?

switch_stmt: "switch" expr "{" switch_case* switch_default? "}"
switch_case: "case" case_lit ("," case_lit)* ":" block
switch_default: "default" ":" block

loop_switch_stmt: "switch" expr "{" loop_switch_case* loop_switch_default? "}"
loop_switch_case: "case" case_lit ("," case_lit)* ":" loop_block
loop_switch_default: "default" ":" loop_block

case_lit: STRING | INT | "true" | "false"

loop_ctrl_stmt: "loop" loop_block
for_stmt: "for" IDENT "in" expr loop_block

try_stmt: "try" block "catch" IDENT block
loop_try_stmt: "try" loop_block "catch" IDENT loop_block

return_stmt: "return" expr? ";"
break_stmt: "break" ";"
continue_stmt: "continue" ";"
expr_stmt: expr ";"

pure_expr: literal
         | UNARY_OP pure_expr
         | typed_empty_ctor
         | "[" (pure_expr ("," pure_expr)* ","?)? "]"
         | "#{" (pure_record_entry ("," pure_record_entry)* ","?)? "}"
         | "(" pure_expr ")"

pure_record_entry: (FIELD_IDENT | STRING) ":" pure_expr

expr: pipe_expr

pipe_expr: coalesce_expr ("|>" pipe_target)*
pipe_target: pipe_builtin_call
           | fn_call

coalesce_expr: or_expr ("??" or_expr)*
or_expr: and_expr ("or" and_expr)*
and_expr: bitor_expr ("and" bitor_expr)*
bitor_expr: bitxor_expr ("|" bitxor_expr)*
bitxor_expr: bitand_expr ("^" bitand_expr)*
bitand_expr: eq_expr ("&" eq_expr)*
eq_expr: rel_expr (EQ_OP rel_expr)*
rel_expr: range_expr (REL_OP range_expr)*
range_expr: shift_expr (("..=" | "..") shift_expr)?
shift_expr: add_expr (SHIFT_OP add_expr)*
add_expr: mul_expr (ADD_OP mul_expr)*
mul_expr: try_expr (MUL_OP try_expr)*
try_expr: "try" "?" try_expr
        | cast_expr
cast_expr: unary_expr ("as" nullable_type)?

unary_expr: "await" unary_expr
          | UNARY_OP unary_expr
          | postfix_expr

postfix_expr: primary postfix_op*
postfix_op: "." FIELD_IDENT
          | "?." FIELD_IDENT
          | "[" expr "]"
          | "?.[" expr "]"

arg_list: expr ("," expr)* ","?

lambda1: "(" IDENT (":" type_expr)? ")" "=>" expr
lambda2: "(" IDENT (":" type_expr)? "," IDENT (":" type_expr)? ")" "=>" expr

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
            | "seq" "." "slice" "(" expr "," expr "," expr ")"
            | "seq" "." "concat" "(" expr "," expr ")"
            | "seq" "." ("len" | "unique") "(" expr ")"
            | "rec" "." ("keys" | "values" | "entries") "(" expr ")"
            | "rec" "." ("get" | "del" | "has" | "merge") "(" expr "," expr ")"
            | "rec" "." "set" "(" expr "," expr "," expr ")"
            | "str" "." ("trim" | "lower" | "upper" | "len") "(" expr ")"
            | "str" "." ("split" | "join" | "match" | "contains" | "starts_with" | "ends_with") "(" expr "," expr ")"
            | "str" "." ("slice" | "replace") "(" expr "," expr "," expr ")"
            | "str" "." "fmt" "(" arg_list ")"
            | "json" "." ("stringify" | "parse") "(" expr ")"
            | "math" "." ("abs" | "floor" | "ceil" | "round") "(" expr ")"
            | "math" "." ("min" | "max" | "pow") "(" expr "," expr ")"
            | "math" "." "clamp" "(" expr "," expr "," expr ")"
            | "sys" "." ("now_ms" | "iso_date") "(" ")"
            | "sys" "." ("sleep_ms" | "env") "(" expr ")"
            | "sys" "." "log" "(" arg_list ")"
${sysHttpReqLine}            | "len" "(" expr ")"
            | "log" "(" arg_list ")"

pipe_builtin_call: "seq" "." ("map" | "filter" | "flat_map" | "sort_by" | "group_by" | "find") "(" lambda1 ")"
                 | "seq" "." "reduce" "(" expr "," lambda2 ")"
                 | "seq" "." "slice" "(" expr "," expr ")"
                 | "seq" "." "concat" "(" expr ")"
                 | "seq" "." ("len" | "unique") "(" ")"
                 | "rec" "." ("keys" | "values" | "entries") "(" ")"
                 | "rec" "." ("get" | "del" | "has" | "merge") "(" expr ")"
                 | "rec" "." "set" "(" expr "," expr ")"
                 | "str" "." ("trim" | "lower" | "upper" | "len") "(" ")"
                 | "str" "." ("split" | "join" | "match" | "contains" | "starts_with" | "ends_with") "(" expr ")"
                 | "str" "." ("slice" | "replace") "(" expr "," expr ")"
                 | "json" "." ("stringify" | "parse") "(" ")"
                 | "math" "." ("abs" | "floor" | "ceil" | "round") "(" ")"
                 | "math" "." ("min" | "max" | "pow") "(" expr ")"
                 | "math" "." "clamp" "(" expr "," expr ")"

${effectSection}literal: "null"
       | "true"
       | "false"
       | FLOAT
       | INT
       | STRING

list_lit: "[" arg_list? "]"
record_lit: "#{" record_entry_list? "}"
record_entry_list: record_entry ("," record_entry)* ","?
record_entry: (FIELD_IDENT | STRING) ":" expr
            | IDENT

template_str: "\`" template_part* "\`"
template_part: TEMPLATE_TEXT
             | "\${" expr "}"

EQ_OP: "==" | "!="
REL_OP: "<=" | ">=" | "<" | ">"
SHIFT_OP: ">>>" | "<<" | ">>"
ADD_OP: "+" | "-"
MUL_OP: "*" | "/" | "%"
UNARY_OP: "!" | "-" | "~"

IDENT: /${identRegex}/
FIELD_IDENT: /[A-Za-z_][A-Za-z0-9_]*/
FLOAT: /[0-9][0-9_]*\\.[0-9][0-9_]*([eE][+-]?[0-9]+)?|[0-9][0-9_]*[eE][+-]?[0-9]+/
INT: /0[xX][0-9a-fA-F][0-9a-fA-F_]*|[0-9][0-9_]*/
STRING: /"([^"\\\\\\r\\n]|\\\\["\\\\nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})*"/
TEMPLATE_TEXT: /([^\`\\\\$]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\}|\\$+([^\`\\\\\${]|\\\\[\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\}))+/

%ignore /[ \\t\\r\\n]+/
`;
}

/**
 * Convenience helper for building a catalog-specialized Lark CFG for
 * `translateProseToSpl` (emits named modules consisting of one or more functions).
 */
export function buildCatalogLarkGrammar(
  catalog: SignatureCatalog,
  opts: { moduleOnly?: boolean; importedModules?: Record<string, string[]> } = {}
): string {
  return buildSplV5LarkGrammar({
    catalog,
    moduleOnly: opts.moduleOnly ?? true,
    importedModules: opts.importedModules,
  });
}
