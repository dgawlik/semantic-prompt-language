import { SignatureCatalog } from "./catalog.js";
import { escapeJsonString, sortKeysCodePoint } from "./canonical.js";
import { KEYWORDS } from "./lexer.js";

export const EFFECT_NAMESPACE_ROOTS = ["fs", "mcp", "model", "shell", "tool", "web"] as const;

export const RESERVED_IDENT_WORDS: readonly string[] = sortKeysCodePoint([
  ...KEYWORDS,
  ...EFFECT_NAMESPACE_ROOTS,
]);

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

const FS_READ_OPS = ["exists", "list", "read", "stat"] as const;
const FS_WRITE_OPS = ["append", "write"] as const;

export interface BuildLarkGrammarOptions {
  /**
   * When provided, specializes effect rules (`model.ask`, `model.decide`,
   * `web.search`, `web.fetch`, `fs.*`, `shell.run`, `tool.*`, `mcp.*`) to the
   * exact profiles, roots, permissions, and tools permitted by `catalog`.
   */
  catalog?: SignatureCatalog;
}

/**
 * Generates an llguidance-compatible SPL v5 Lark CFG, optionally specialized to
 * a `SignatureCatalog` so nonexistent profiles, FS roots, unauthorized ops,
 * tools, and invalid option keys are rejected at token decode time.
 */
export function buildSplV5LarkGrammar(opts: BuildLarkGrammarOptions = {}): string {
  const identRegex = buildIdentExcludingRegex(RESERVED_IDENT_WORDS);
  const effectAlts: string[] = [];
  const effectRules: string[] = [];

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
      'eff_ask: "model" "." "ask" "<" type_expr ">" "(" STRING "," expr ("," ask_opts)? ")"',
      'ask_opts: "{" (ask_opt_entry ("," ask_opt_entry)* ","?)? "}"',
      'ask_opt_entry: ("system" | "input") ":" expr',
      "",
      'eff_decide: "model" "." "decide" "(" STRING "," expr "," decide_options ("," decide_opts)? ")"',
      'decide_options: "[" STRING ("," STRING)+ ","? "]"',
      'decide_opts: "{" (decide_opt_entry ("," decide_opt_entry)* ","?)? "}"',
      'decide_opt_entry: ("min_confidence" | "system" | "context") ":" expr',
      "",
      'eff_web_search: "web" "." "search" "(" expr ("," web_search_opts)? ")"',
      'web_search_opts: "{" (web_search_opt_entry ("," web_search_opt_entry)* ","?)? "}"',
      'web_search_opt_entry: ("max_results" | "domain") ":" expr',
      "",
      'eff_web_fetch: "web" "." "fetch" "(" expr ("," web_fetch_opts)? ")"',
      'web_fetch_opts: "{" (web_fetch_opt_entry ("," web_fetch_opt_entry)* ","?)? "}"',
      'web_fetch_opt_entry: ("method" | "headers" | "body") ":" expr',
      "",
      'eff_fs: "fs" "." FS_READ_OP "(" STRING "," expr ")"',
      '      | "fs" "." FS_WRITE_OP "(" STRING "," expr "," expr ")"',
      'FS_READ_OP: "read" | "exists" | "list" | "stat"',
      'FS_WRITE_OP: "write" | "append"',
      "",
      'eff_shell: "shell" "." "run" "(" STRING "," expr ")"',
      'eff_js_tool: "tool" "." FIELD_IDENT "(" expr ")"',
      'eff_mcp_tool: "mcp" "." FIELD_IDENT "." FIELD_IDENT "(" expr ")"'
    );
  } else {
    const cat = opts.catalog;

    const modelProfiles = sortKeysCodePoint(Object.keys(cat.models));
    if (modelProfiles.length > 0) {
      effectAlts.push("eff_ask");
      const profRule = modelProfiles.map(larkQuotedSplString).join(" | ");
      effectRules.push(
        `eff_ask: "model" "." "ask" "<" type_expr ">" "(" (${profRule}) "," expr ("," ask_opts)? ")"`,
        'ask_opts: "{" (ask_opt_entry ("," ask_opt_entry)* ","?)? "}"',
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
        'decide_opts: "{" (decide_opt_entry ("," decide_opt_entry)* ","?)? "}"',
        'decide_opt_entry: ("min_confidence" | "system" | "context") ":" expr'
      );
    }

    if (cat.web.search.enabled) {
      effectAlts.push("eff_web_search");
      effectRules.push(
        'eff_web_search: "web" "." "search" "(" expr ("," web_search_opts)? ")"',
        'web_search_opts: "{" (web_search_opt_entry ("," web_search_opt_entry)* ","?)? "}"',
        'web_search_opt_entry: ("max_results" | "domain") ":" expr'
      );
    }

    if (cat.web.fetch.enabled) {
      effectAlts.push("eff_web_fetch");
      effectRules.push(
        'eff_web_fetch: "web" "." "fetch" "(" expr ("," web_fetch_opts)? ")"',
        'web_fetch_opts: "{" (web_fetch_opt_entry ("," web_fetch_opt_entry)* ","?)? "}"',
        'web_fetch_opt_entry: ("method" | "headers" | "body") ":" expr'
      );
    }

    const fsAlts: string[] = [];
    for (const rootName of sortKeysCodePoint(Object.keys(cat.fs_roots))) {
      const perms = new Set(cat.fs_roots[rootName].permissions);
      const rootLit = larkQuotedSplString(rootName);
      const readOps = FS_READ_OPS.filter((op) => perms.has(op));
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

    const shellProfiles = sortKeysCodePoint(Object.keys(cat.shell_profiles));
    if (shellProfiles.length > 0) {
      effectAlts.push("eff_shell");
      const profRule = shellProfiles.map(larkQuotedSplString).join(" | ");
      effectRules.push(`eff_shell: "shell" "." "run" "(" (${profRule}) "," expr ")"`);
    }

    const jsTools = sortKeysCodePoint(Object.keys(cat.js_tools));
    if (jsTools.length > 0) {
      effectAlts.push("eff_js_tool");
      const toolRule = jsTools.map((n) => escapeJsonString(n)).join(" | ");
      effectRules.push(`eff_js_tool: "tool" "." (${toolRule}) "(" expr ")"`);
    }

    const mcpAlts: string[] = [];
    for (const srv of sortKeysCodePoint(Object.keys(cat.mcp_tools))) {
      const tools = sortKeysCodePoint(Object.keys(cat.mcp_tools[srv]));
      if (tools.length > 0) {
        const toolsExpr = tools.map((t) => escapeJsonString(t)).join(" | ");
        mcpAlts.push(`"mcp" "." ${escapeJsonString(srv)} "." (${toolsExpr}) "(" expr ")"`);
      }
    }
    if (mcpAlts.length > 0) {
      effectAlts.push("eff_mcp_tool");
      effectRules.push(`eff_mcp_tool: ${mcpAlts.join("\n            | ")}`);
    }
  }

  const primaryEffectLine = effectAlts.length > 0 ? "       | effect_expr\n" : "";
  const effectSection =
    effectAlts.length > 0
      ? `effect_expr: ${effectAlts.join("\n           | ")}\n\n${effectRules.join("\n")}\n\n`
      : "";

  return `start: program

program: header_decl* (fn_decl+ | stmt+)

header_decl: type_decl
           | input_decl
           | state_decl

type_decl: "type" IDENT "=" type_expr ";"
input_decl: "input" IDENT ":" type_expr ("=" expr)? ";"
state_decl: "state" IDENT ":" type_expr "=" expr ";"
fn_decl: "fn" IDENT "(" param_list? ")" "->" type_expr block

param_list: param ("," param)*
param: IDENT ":" type_expr

type_expr: union_type
union_type: nullable_type ("|" nullable_type)*
nullable_type: base_type "?"?

base_type: "null"
         | "bool"
         | "int"
         | "float"
         | "string"
         | "json"
         | "void"
         | "Error"
         | "list" "<" type_expr ">"
         | "map" "<" "string" "," type_expr ">"
         | "{" field_type_list? "}"
         | STRING
         | IDENT

field_type_list: field_type ("," field_type)* ","?
field_type: FIELD_IDENT ":" type_expr

block: "{" stmt* "}"

stmt: let_stmt
    | assign_stmt
    | if_stmt
    | switch_stmt
    | while_stmt
    | for_stmt
    | try_stmt
    | return_stmt
    | break_stmt
    | continue_stmt
    | expr_stmt

let_stmt: "let" "mut"? IDENT (":" type_expr)? "=" expr ";"

assign_stmt: lvalue "=" expr ";"
lvalue: IDENT lvalue_seg*
lvalue_seg: "." FIELD_IDENT
          | "[" expr "]"

if_stmt: "if" "(" expr ")" block ("else" (if_stmt | block))?

switch_stmt: "switch" "(" expr ")" "{" switch_case* switch_default? "}"
switch_case: "case" case_lit ("," case_lit)* ":" block
switch_default: "default" ":" block
case_lit: STRING | INT | "true" | "false"

while_stmt: "while" "(" expr ")" block
for_stmt: "for" "(" IDENT "in" expr ")" block
try_stmt: "try" block "catch" "(" IDENT ")" block

return_stmt: "return" expr? ";"
break_stmt: "break" ";"
continue_stmt: "continue" ";"
expr_stmt: expr ";"

expr: coalesce_expr

coalesce_expr: or_expr ("??" or_expr)*
or_expr: and_expr ("||" and_expr)*
and_expr: bitor_expr ("&&" bitor_expr)*
bitor_expr: bitxor_expr ("|" bitxor_expr)*
bitxor_expr: bitand_expr ("^" bitand_expr)*
bitand_expr: eq_expr ("&" eq_expr)*
eq_expr: rel_expr (EQ_OP rel_expr)*
rel_expr: shift_expr (REL_OP shift_expr)*
shift_expr: add_expr (SHIFT_OP add_expr)*
add_expr: mul_expr (ADD_OP mul_expr)*
mul_expr: try_expr (MUL_OP try_expr)*
try_expr: "try" "?" try_expr
        | cast_expr
cast_expr: unary_expr ("as" nullable_type)?

unary_expr: UNARY_OP unary_expr
          | postfix_expr

postfix_expr: primary postfix_op*
postfix_op: "." FIELD_IDENT
          | "?." FIELD_IDENT
          | "[" expr "]"
          | "?.[" expr "]"
          | "(" arg_list? ")"

arg_list: expr ("," expr)* ","?

primary: literal
${primaryEffectLine}       | template_str
       | list_lit
       | record_lit
       | IDENT
       | "(" expr ")"

${effectSection}literal: "null"
       | "true"
       | "false"
       | FLOAT
       | INT
       | STRING

list_lit: "[" arg_list? "]"
record_lit: "{" record_entry_list? "}"
record_entry_list: record_entry ("," record_entry)* ","?
record_entry: (FIELD_IDENT | STRING) ":" expr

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
 * `translateProseToSpl`.
 */
export function buildCatalogLarkGrammar(catalog: SignatureCatalog): string {
  return buildSplV5LarkGrammar({ catalog });
}
