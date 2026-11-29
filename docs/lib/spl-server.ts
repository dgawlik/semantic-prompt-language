import {
  HostRuntime,
  OpenAiClientLike,
  SignatureCatalog,
  SplCompileError,
  WebSearchProvider,
  canonicalJsonStringify,
  canonicalTraceJson,
  canonicalTypeString,
  compileSource,
  createOfficialOpenAiClient,
  formatSplSource,
  runVm,
  sha256Hex,
  translateProseToSpl,
  validateSignatureCatalog,
} from "../../dist/src/index.js";
import { DEFAULT_TRANSLATE_MODEL, PLAYGROUND_CATALOG } from "./presets";

export const SPL_V5_LARK_GRAMMAR = `start: program

program: top_decl+ stmt* | stmt+

top_decl: type_decl
        | input_decl
        | state_decl
        | fn_decl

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
field_type: IDENT ":" type_expr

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
lvalue_seg: "." IDENT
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
mul_expr: cast_expr (MUL_OP cast_expr)*
cast_expr: unary_expr ("as" type_expr)?

unary_expr: UNARY_OP unary_expr
          | postfix_expr

postfix_expr: primary postfix_op*
postfix_op: "." IDENT
          | "?." IDENT
          | "[" expr "]"
          | "?.[" expr "]"
          | "(" arg_list? ")"

arg_list: expr ("," expr)* ","?

primary: effect_expr
       | literal
       | template_str
       | list_lit
       | record_lit
       | IDENT
       | "(" expr ")"

effect_expr: eff_ask
           | eff_decide
           | eff_web_search
           | eff_web_fetch
           | eff_fs
           | eff_shell
           | eff_js_tool
           | eff_mcp_tool

eff_ask: "model" "." "ask" "<" type_expr ">" "(" arg_list ")"
eff_decide: "model" "." "decide" "(" arg_list ")"
eff_web_search: "web" "." "search" "(" arg_list ")"
eff_web_fetch: "web" "." "fetch" "(" arg_list ")"
eff_fs: "fs" "." FS_OP "(" arg_list ")"
eff_shell: "shell" "." "run" "(" arg_list ")"
eff_js_tool: "tool" "." IDENT "(" expr ")"
eff_mcp_tool: "mcp" "." IDENT "." IDENT "(" expr ")"

FS_OP: "read" | "write" | "append" | "exists" | "list" | "stat"

literal: "null"
       | "true"
       | "false"
       | FLOAT
       | INT
       | STRING

list_lit: "[" arg_list? "]"
record_lit: "{" record_entry_list? "}"
record_entry_list: record_entry ("," record_entry)* ","?
record_entry: (IDENT | STRING) ":" expr

template_str: "\`" template_part* "\`"
template_part: TEMPLATE_TEXT
             | "\${" expr "}"

EQ_OP: "==" | "!="
REL_OP: "<=" | ">=" | "<" | ">"
SHIFT_OP: ">>>" | "<<" | ">>"
ADD_OP: "+" | "-"
MUL_OP: "*" | "/" | "%"
UNARY_OP: "!" | "-" | "~"

IDENT: /[A-Za-z_][A-Za-z0-9_]*/
FLOAT: /[0-9][0-9_]*\\.[0-9][0-9_]*([eE][+-]?[0-9]+)?|[0-9][0-9_]*[eE][+-]?[0-9]+/
INT: /0[xX][0-9a-fA-F][0-9a-fA-F_]*|[0-9][0-9_]*/
STRING: /"([^"\\\\\\r\\n]|\\\\["\\\\nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})*"/
TEMPLATE_TEXT: /([^\\\`\\\\$]|\\\\[\\\`\\\\$nrt]|\\\\u\\{[0-9a-fA-F]{1,6}\\})+/

%ignore /[ \\t\\r\\n]+/
`;

let cachedCatalog: SignatureCatalog | null = null;

export function getPlaygroundCatalog(): SignatureCatalog {
  if (!cachedCatalog) {
    cachedCatalog = validateSignatureCatalog(PLAYGROUND_CATALOG);
  }
  return cachedCatalog;
}

function requireServerOpenAiClient(): OpenAiClientLike {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "Server OPENAI_API_KEY is not configured. Set OPENAI_API_KEY in your environment (or Vercel Project Settings)."
    );
  }
  return createOfficialOpenAiClient(apiKey);
}

/**
 * Live `web.search` provider backed by OpenAI's built-in Responses `web_search` tool,
 * returning normalized `{ title, url, snippet }` records.
 */
function createOpenAiWebSearchProvider(client: OpenAiClientLike): WebSearchProvider {
  return async (query, opts) => {
    const q = opts.domain ? `site:${opts.domain} ${query}` : query;
    const resp = (await client.responses.create(
      {
        model: "gpt-4.1-mini",
        tools: [{ type: "web_search" }],
        input: `Search the web for: ${q}. Return up to ${opts.max_results} relevant web results with title, url, and concise snippet.`,
        max_output_tokens: 1024,
        store: false,
        text: {
          format: {
            type: "json_schema",
            name: "web_search_results",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["results"],
              properties: {
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["title", "url", "snippet"],
                    properties: {
                      title: { type: "string" },
                      url: { type: "string" },
                      snippet: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      { timeout: 30_000, maxRetries: 0 }
    )) as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> };

    const raw =
      typeof resp.output_text === "string"
        ? resp.output_text
        : (resp.output ?? [])
            .flatMap((i) => i.content ?? [])
            .map((c) => c.text ?? "")
            .join("");

    const parsed = JSON.parse(raw) as { results?: Array<{ title: string; url: string; snippet: string }> };
    return (parsed.results ?? []).slice(0, opts.max_results);
  };
}

export function toJsonSafe<T>(val: T): unknown {
  return JSON.parse(canonicalJsonStringify(val));
}

export function serializeCompileMeta(compiled: ReturnType<typeof compileSource>) {
  return {
    bytecode: compiled.text,
    sha256: compiled.sha256,
    catalog_sha256: compiled.program.catalogSha256,
    capabilities: compiled.program.capabilities,
    inputs: compiled.program.inputs.map((i) => ({
      name: i.name,
      type: canonicalTypeString(i.type),
      required: i.defaultRef === "NONE",
    })),
    states: compiled.program.states.map((s) => ({
      name: s.name,
      type: canonicalTypeString(s.type),
      init: s.initRef,
    })),
    functions: compiled.program.functions.map((f) => ({
      name: f.name,
      params: f.paramTypes.map(canonicalTypeString),
      return_type: canonicalTypeString(f.retType),
      locals: f.locals,
      instructions: f.code.length,
    })),
    consts_count: compiled.program.consts.length,
    schemas_count: compiled.program.schemas.length,
  };
}

export async function serverTranslateProse(params: { prose: string; model?: string; maxAttempts?: number }) {
  const catalog = getPlaygroundCatalog();
  const client = requireServerOpenAiClient();
  const model = params.model?.trim() || DEFAULT_TRANSLATE_MODEL;

  const res = await translateProseToSpl({
    prose: params.prose,
    catalog,
    client,
    model,
    maxAttempts: Math.min(4, Math.max(1, params.maxAttempts ?? 3)),
    larkGrammar: SPL_V5_LARK_GRAMMAR,
  });

  return {
    model,
    source: formatSplSource(res.source),
    attempts: res.attempts,
    diagnosticsHistory: res.diagnosticsHistory,
    ...serializeCompileMeta(res.compiled),
  };
}

export function serverCompileSpl(source: string) {
  const catalog = getPlaygroundCatalog();
  try {
    const compiled = compileSource(source, catalog);
    return {
      ok: true as const,
      source: formatSplSource(source),
      ...serializeCompileMeta(compiled),
    };
  } catch (err) {
    if (err instanceof SplCompileError) {
      return {
        ok: false as const,
        diagnostics: err.diagnostics,
      };
    }
    throw err;
  }
}

export async function serverRunBytecode(params: {
  bytecode: string;
  inputs?: Record<string, unknown>;
  initialState?: Record<string, unknown>;
}) {
  const catalog = getPlaygroundCatalog();
  const client = requireServerOpenAiClient();

  // Sandboxed live HostRuntime:
  // - OpenAI model.ask (gpt-6-luna) & model.decide
  // - Live web.search (OpenAI web_search) & SSRF-protected web.fetch
  // - fs.*, shell.run, tool.*, mcp.* strictly restricted (absent from catalog & mounts)
  const dispatcher = new HostRuntime({
    catalog,
    openaiClient: client,
    webSearchProvider: createOpenAiWebSearchProvider(client),
  });

  const trace = await runVm({
    bytecode: params.bytecode,
    catalog,
    inputs: params.inputs ?? {},
    initialState: params.initialState ?? {},
    dispatcher,
  });

  const replayed = await runVm({
    bytecode: params.bytecode,
    inputs: trace.inputs,
    initialState: trace.initial_state,
    limits: trace.limits,
    replayLog: trace.effects,
    replayMode: "strict_replay",
  });

  const canonA = canonicalTraceJson(trace);
  const canonB = canonicalTraceJson(replayed);

  return {
    trace: toJsonSafe(trace),
    replayVerified: canonA === canonB,
    normativeTraceSha256: sha256Hex(canonA),
  };
}
