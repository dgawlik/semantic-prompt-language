import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { DecisionProfile, ModelProfile, SignatureCatalog } from "../catalog.js";
import {
  SplObject,
  SplRecoverableError,
  canonicalJsonParse,
  canonicalJsonStringify,
  normalizeFloat,
} from "../canonical.js";
import { CheckResult, EffectDispatchResult, checkSource } from "../interpreter.js";
import { buildCatalogLarkGrammar } from "../lark_grammar.js";
import { JsonSchema, SplCompileError, SplDiagnostic } from "../types.js";
import { WebSearchProvider } from "./web_adapter.js";

export interface ResponseStreamEventLike {
  type: string;
  delta?: string;
  input?: string;
  response?: {
    id?: string;
    output_text?: string;
    output?: Array<{
      type?: string;
      name?: string;
      input?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
    usage?: Record<string, unknown>;
  };
}

export interface ResponseObjectLike {
  id?: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output_text?: string;
  output?: Array<{
    type?: string;
    name?: string;
    input?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: Record<string, unknown>;
}

/**
 * Minimal structural interface over the official OpenAI SDK client so tests can
 * inject deterministic mocks while production uses `new OpenAI(...)`.
 */
export interface OpenAiClientLike {
  responses: {
    create(
      params: Record<string, unknown>,
      options?: Record<string, unknown>
    ): Promise<ResponseObjectLike | AsyncIterable<ResponseStreamEventLike>>;
  };
  chat: {
    completions: {
      create(params: Record<string, unknown>, options?: Record<string, unknown>): Promise<{
        id?: string;
        choices: Array<{
          message?: { content?: string | null };
          logprobs?: {
            content?: Array<{
              token: string;
              logprob: number;
              top_logprobs?: Array<{ token: string; logprob: number }>;
            }> | null;
          } | null;
        }>;
        usage?: Record<string, unknown>;
      }>;
    };
  };
}

export interface DecisionAdapter {
  decide(
    profile: DecisionProfile,
    prompt: string,
    options: string[],
    cfg: { min_confidence?: number; system?: string; context?: unknown }
  ): Promise<EffectDispatchResult>;
}

/**
 * §6.1 & §11 OpenAI Responses API adapter for `model.ask<T>`.
 */
export class OpenAiModelAskAdapter {
  constructor(private readonly client: OpenAiClientLike) {}

  async ask(
    profile: ModelProfile,
    prompt: string,
    schema: JsonSchema,
    opts: { system?: string; input?: unknown }
  ): Promise<EffectDispatchResult> {
    const startMs = Date.now();
    const isPlainText = schema.type === "string" && !Array.isArray(schema.enum);
    const needsWrapper = !isPlainText && schema.type !== "object";
    const wireSchema: JsonSchema = needsWrapper
      ? {
          additionalProperties: false,
          properties: { value: schema },
          required: ["value"],
          type: "object",
        }
      : schema;

    const userContent =
      opts.input !== undefined
        ? `${prompt}\n\nINPUT_DATA:\n${canonicalJsonStringify(opts.input)}`
        : prompt;

    const inputMessages: Array<{ role: string; content: string }> = [];
    if (opts.system) inputMessages.push({ role: "system", content: opts.system });
    inputMessages.push({ role: "user", content: userContent });

    // §11.1 Explicitly specify every semantic parameter; never rely on SDK defaults
    const reqParams: Record<string, unknown> = {
      model: profile.model,
      input: inputMessages,
      max_output_tokens: profile.max_output_tokens,
      store: profile.store ?? false,
      ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
      ...(profile.reasoning_effort !== undefined ? { reasoning: { effort: profile.reasoning_effort } } : {}),
      text: isPlainText
        ? { format: { type: "text" } }
        : {
            format: {
              type: "json_schema",
              name: "spl_v5_output",
              strict: profile.strict_schema,
              schema: wireSchema,
            },
          },
    };

    try {
      const resp = (await this.client.responses.create(reqParams, {
        timeout: profile.timeout_ms ?? 120_000,
        maxRetries: 0,
      })) as ResponseObjectLike;

      const rawText = extractResponseText(resp);
      const meta = {
        provider_request_id: resp.id ?? null,
        latency_ms: Date.now() - startMs,
        usage: resp.usage ?? null,
      };

      const incompleteReason =
        resp.status === "incomplete" ? (resp.incomplete_details?.reason ?? "incomplete") : null;
      if (incompleteReason === "max_output_tokens" && (!rawText.trim() || !isPlainText)) {
        const reasoningTokens = (
          resp.usage?.output_tokens_details as { reasoning_tokens?: number } | undefined
        )?.reasoning_tokens;
        const rInfo = reasoningTokens !== undefined ? ` (reasoning_tokens=${reasoningTokens})` : "";
        return {
          outcome: {
            status: "error",
            error: new SplRecoverableError(
              "MODEL_OUTPUT_TRUNCATED",
              `Model response truncated at max_output_tokens=${profile.max_output_tokens}${rInfo}; increase max_output_tokens or set reasoning_effort in catalog.json`,
              true
            ).errObj,
          },
          non_normative_meta: meta,
        };
      }

      if (isPlainText) {
        return { outcome: { status: "ok", value: rawText }, non_normative_meta: meta };
      }

      let parsed: unknown;
      try {
        parsed = canonicalJsonParse(rawText);
      } catch (e) {
        return {
          outcome: {
            status: "error",
            error: new SplRecoverableError(
              "MODEL_SCHEMA_ERROR",
              `Model returned invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
              true
            ).errObj,
          },
          non_normative_meta: meta,
        };
      }

      const unwrapped = needsWrapper
        ? parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as SplObject).value
          : undefined
        : parsed;

      return {
        outcome: { status: "ok", value: unwrapped as SplObject },
        non_normative_meta: meta,
      };
    } catch (err) {
      return {
        outcome: {
          status: "error",
          error: new SplRecoverableError(
            "MODEL_ERROR",
            err instanceof Error ? err.message : String(err),
            true
          ).errObj,
        },
        non_normative_meta: { latency_ms: Date.now() - startMs },
      };
    }
  }
}

/**
 * §6.1 Reference `openai_logprobs` Decision API adapter.
 * Maps options to unambiguous single-token labels (A, B, ...), extracts logprobs,
 * applies numerically stable softmax over the closed option set, and enforces min_confidence.
 */
export class OpenAiLogprobsDecisionAdapter implements DecisionAdapter {
  constructor(private readonly client: OpenAiClientLike) {}

  async decide(
    profile: DecisionProfile,
    prompt: string,
    options: string[],
    cfg: { min_confidence?: number; system?: string; context?: unknown }
  ): Promise<EffectDispatchResult> {
    const startMs = Date.now();
    const labels = options.map((_, i) =>
      i < 26 ? String.fromCharCode(65 + i) : String(i)
    );

    const optionsMenu = options.map((opt, i) => `${labels[i]}: ${opt}`).join("\n");
    const sysPrompt = [
      cfg.system ?? "You are a strict classifier. Reply with ONLY the single label letter/number for the best option.",
      "Allowed labels:",
      optionsMenu,
    ].join("\n");

    const userPrompt =
      cfg.context !== undefined
        ? `${prompt}\n\nCONTEXT:\n${canonicalJsonStringify(cfg.context)}\n\nRespond with ONLY one label from [${labels.join(", ")}]:`
        : `${prompt}\n\nRespond with ONLY one label from [${labels.join(", ")}]:`;

    try {
      const resp = await this.client.chat.completions.create(
        {
          model: profile.model,
          messages: [
            { role: "system", content: sysPrompt },
            { role: "user", content: userPrompt },
          ],
          ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
          max_tokens: 1,
          logprobs: true,
          top_logprobs: profile.top_logprobs ?? 20,
          store: profile.store ?? false,
        },
        {
          timeout: profile.timeout_ms ?? 30_000,
          maxRetries: 0,
        }
      );

      const firstChoice = resp.choices?.[0];
      const tokenEntry = firstChoice?.logprobs?.content?.[0];
      const topLogprobs = tokenEntry?.top_logprobs ?? (tokenEntry ? [{ token: tokenEntry.token, logprob: tokenEntry.logprob }] : []);

      // Collect best logprob for each candidate option (matching label or exact option text)
      const optionLogprobs: number[] = new Array(options.length).fill(-100);
      let anyMatched = false;

      for (const lp of topLogprobs) {
        const cleaned = lp.token.trim();
        for (let i = 0; i < options.length; i++) {
          if (cleaned === labels[i] || cleaned === options[i]) {
            if (lp.logprob > optionLogprobs[i]) {
              optionLogprobs[i] = lp.logprob;
            }
            anyMatched = true;
          }
        }
      }

      // Fallback to raw emitted token text if logprobs didn't list labels
      if (!anyMatched && firstChoice?.message?.content) {
        const rawOut = firstChoice.message.content.trim();
        for (let i = 0; i < options.length; i++) {
          if (rawOut === labels[i] || rawOut === options[i]) {
            optionLogprobs[i] = 0;
            anyMatched = true;
          }
        }
      }

      if (!anyMatched) {
        return {
          outcome: {
            status: "error",
            error: new SplRecoverableError(
              "DECISION_ERROR",
              "Decision API response did not match any candidate option label",
              true
            ).errObj,
          },
          non_normative_meta: { provider_request_id: resp.id ?? null, latency_ms: Date.now() - startMs },
        };
      }

      // Numerically stable softmax across all candidate options
      const maxLp = Math.max(...optionLogprobs);
      const exps = optionLogprobs.map((lp) => Math.exp(lp - maxLp));
      const sumExp = exps.reduce((a, b) => a + b, 0);
      const probs = exps.map((e) => normalizeFloat(e / sumExp));

      const scores: Record<string, number> = {};
      let bestIdx = 0;
      for (let i = 0; i < options.length; i++) {
        scores[options[i]] = probs[i];
        // Strict `>` guarantees deterministic tie-breaking by option list index
        if (probs[i] > probs[bestIdx]) {
          bestIdx = i;
        }
      }

      const confidence = probs[bestIdx];
      const belowThreshold = cfg.min_confidence !== undefined && confidence < cfg.min_confidence;
      const chosen = belowThreshold ? null : options[bestIdx];

      return {
        outcome: {
          status: "ok",
          value: chosen,
          decision_scores: scores,
          confidence,
        },
        non_normative_meta: {
          provider_request_id: resp.id ?? null,
          latency_ms: Date.now() - startMs,
          usage: resp.usage ?? null,
        },
      };
    } catch (err) {
      return {
        outcome: {
          status: "error",
          error: new SplRecoverableError(
            "DECISION_ERROR",
            err instanceof Error ? err.message : String(err),
            true
          ).errObj,
        },
        non_normative_meta: { latency_ms: Date.now() - startMs },
      };
    }
  }
}

export function loadSplV5LarkGrammar(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../grammar/spl_v5.lark"),
    path.resolve(here, "../../../grammar/spl_v5.lark"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  throw new Error("Could not locate grammar/spl_v5.lark");
}

export type TranslateProgressEvent =
  | { type: "attempt_start"; attempt: number; maxAttempts: number; model: string }
  | { type: "code_delta"; attempt: number; delta: string }
  | { type: "attempt_end"; attempt: number; source: string }
  | { type: "repair"; attempt: number; maxAttempts: number; diagnostics: SplDiagnostic[] }
  | { type: "checked"; attempt: number; sha256: string; capabilities: string[] };

export interface TranslateOptions {
  prose: string;
  catalog: SignatureCatalog;
  client: OpenAiClientLike;
  model: string;
  maxAttempts?: number;
  temperature?: number;
  maxOutputTokens?: number;
  larkGrammar?: string;
  stream?: boolean;
  onCodeDelta?: (delta: string, accumulated: string) => void;
  onProgress?: (event: TranslateProgressEvent) => void;
}

export interface TranslateResult {
  source: string;
  checked: CheckResult;
  attempts: number;
  diagnosticsHistory: SplDiagnostic[][];
}

/**
 * §2 Prose-to-SPL translation using OpenAI Lark CFG constrained decoding
 * plus bounded compile-repair loop.
 */
export async function translateProseToSpl(opts: TranslateOptions): Promise<TranslateResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const grammar = opts.larkGrammar ?? buildCatalogLarkGrammar(opts.catalog);
  const diagnosticsHistory: SplDiagnostic[][] = [];

  const catalogSummary = canonicalJsonStringify({
    models: Object.keys(opts.catalog.models),
    decisions: Object.keys(opts.catalog.decisions),
    shell_profiles: Object.fromEntries(
      Object.entries(opts.catalog.shell_profiles).map(([k, v]) => [k, v.params_schema])
    ),
    fs_roots: opts.catalog.fs_roots,
    web: opts.catalog.web,
    js_tools: opts.catalog.js_tools,
    mcp_tools: opts.catalog.mcp_tools,
  });

  const messages: Array<{ role: string; content: string }> = [
    {
      role: "system",
      content: [
        "Translate the user's natural-language specification into valid SPL v5 source code via the emit_spl tool.",
        "The runtime owns all control flow. Push open-ended extraction/generation to model.ask<T>(...) and closed classification to model.decide(...).",
        "",
        "SPL v5 Language & Effect Reference (STRICT — do not invent option keys, methods, or fields):",
        "- Module header: `type Name = ...;`, `input name: Type;`, `state name: Type = pure_init;`, `fn helper(...) -> Ret { ... }`, `fn main() -> Ret { ... }` (0 params on main; do NOT mix `fn main` with top-level statements).",
        "- Types: `null`, `bool`, `int`, `float`, `string`, `json`, `void`, `Error`, `T?`, `list<T>`, `map<string, T>`, `{ field: T, ... }`, `\"a\" | \"b\"` (>=2 distinct string literals). No recursive types, no `int | string` unions, no implicit int/float coercion (use `as float` / `as int`).",
        "- Constructors & records: Use `list<T>()` or `map<T>()` for empty collections (or annotate `let mut xs: list<T> = [];`). Record shorthand `{ path, review }` is supported.",
        "- Value semantics: Lists/maps/strings are immutable values—NEVER call methods like `xs.push(v)` or discard pure built-ins. Always reassign: `xs = list.push(xs, v);`.",
        "- Mutability & Nullability: `let` is immutable, `let mut` is mutable. Access `T?` via `?.`, `??`, or narrow immutable bindings with `if (x == null) { return ...; }` / `if (x != null) { ... }`.",
        "- Error handling: Use `try? <expr>` (returns `T?`, turning any recoverable Error into `null`; pairs cleanly with `??` or `if (x == null) { continue; }`) for simple skip/fallback error handling without dummy sentinel values. Use `try { ... } catch (err) { ... }` when you need `err: Error` (`{ code: string, message: string, retryable: bool, details: json? }`).",
        "- model.ask<T>(profile_lit, prompt: string, opts?: { system?: string, input?: json }) -> T  [ONLY `system` and `input` are valid keys in opts! Any non-void SPL value (records, lists, primitives) widens directly to `json` — pass `{ input: findings }` directly without `json.parse(json.stringify(...))`.]",
        "- model.decide(profile_lit, prompt: string, [\"opt1\", \"opt2\", ...], opts?: { min_confidence?: float, system?: string, context?: json }) -> (\"opt1\" | \"opt2\" | ...) or nullable if `min_confidence` is set  [ONLY `min_confidence`, `system`, `context` are valid keys in opts! Any non-void SPL value widens directly to `json`.]",
        "- web.search(query: string, opts?: { max_results?: int, domain?: string }) -> list<{ title: string, url: string, snippet: string }>",
        "- web.fetch(url: string, opts?: { method?: \"GET\" | \"HEAD\" | \"POST\", headers?: map<string, string>, body?: string }) -> { status: int, url: string, content_type: string, headers: map<string, string>, body: string, truncated: bool }",
        "- fs.read/exists/list/stat/walk(root_lit, path) and fs.write/append(root_lit, path, content). Prefer `fs.walk(root, dir)` to list all files recursively as sorted relative paths (ready for `fs.read`); `fs.list(root, dir)` returns bare direct entry names only.",
        "- shell.run(profile_lit, args_record) -> { exit_code: int, stdout: string, stderr: string, truncated: bool }",
        "- tool.<name>(args_record), mcp.<server>.<tool>(args_record)",
        "- Pure built-ins: `len(x)`, `str.slice/split/join/trim/lower/upper/contains/starts_with/ends_with/replace`, `list.push/slice/concat/contains`, `list.sort_by(xs, \"field_or_nested.field\", \"asc\" | \"desc\")`, `map.has/get/set/delete/keys/values`, `math.abs/min/max/floor/ceil/round`, `json.parse`, `json.stringify`.",
        "- Logging built-in: `log(value, ...)` -> `void` (prints progress/debug lines to stderr without altering trace effects). Use `log(...)` as a statement to report key milestones.",
        "",
        "Idiomatic Example:",
        "```spl",
        "type Review = { score: int, summary: string };",
        "type Finding = { path: string, review: Review };",
        "fn main() -> void {",
        "  let files = try? fs.walk(\"workspace\", \"src\") ?? list<string>();",
        "  let mut findings = list<Finding>();",
        "  for (path in files) {",
        "    let content = try? fs.read(\"workspace\", path);",
        "    if (content == null) { continue; }",
        "    let review = try? model.ask<Review>(\"default\", \"Review file\", { input: { path, content } });",
        "    if (review == null) { continue; }",
        "    log(`Reviewed ${path}: ${review.score}`);",
        "    findings = list.push(findings, { path, review });",
        "  }",
        "  let ranked = list.sort_by(findings, \"review.score\", \"desc\");",
        "  let top3 = list.slice(ranked, 0, math.min(3, len(ranked)));",
        "  let report = model.ask<string>(\"default\", \"Write Markdown report\", { input: top3 });",
        "  fs.write(\"output\", \"report.md\", report);",
        "}",
        "```",
        "",
        `Available Signature Catalog: ${catalogSummary}`,
      ].join("\n"),
    },
    {
      role: "user",
      content: opts.prose,
    },
  ];

  let lastError: SplCompileError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    opts.onProgress?.({ type: "attempt_start", attempt, maxAttempts, model: opts.model });
    const wantStream = Boolean(opts.stream || opts.onCodeDelta);
    let resp: ResponseObjectLike | AsyncIterable<ResponseStreamEventLike>;
    try {
      resp = await opts.client.responses.create(
        {
          model: opts.model,
          input: messages,
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
          max_output_tokens: opts.maxOutputTokens ?? 16384,
          store: false,
          ...(wantStream ? { stream: true } : {}),
          tools: [
            {
              type: "custom",
              name: "emit_spl",
              description: "Emit syntactically valid SPL v5 source code conforming to the Lark CFG.",
              format: {
                type: "grammar",
                syntax: "lark",
                definition: grammar,
              },
            },
          ],
          tool_choice: { type: "custom", name: "emit_spl" },
        },
        { maxRetries: 0 }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Invalid value: 'custom'") || msg.includes("custom")) {
        throw new Error(
          `Model '${opts.model}' does not support OpenAI Lark CFG custom tools (${msg}). Use a GPT-5/GPT-6 model (e.g. -m gpt-5 or -m gpt-6-luna).`
        );
      }
      throw err;
    }

    let code = "";
    if (isAsyncIterable(resp)) {
      let sawCustomDelta = false;
      let doneInput = "";
      let fallbackText = "";
      let completedResp: ResponseObjectLike | undefined;

      for await (const ev of resp) {
        if (ev.type === "response.custom_tool_call_input.delta" && typeof ev.delta === "string") {
          sawCustomDelta = true;
          code += ev.delta;
          opts.onCodeDelta?.(ev.delta, code);
          opts.onProgress?.({ type: "code_delta", attempt, delta: ev.delta });
        } else if (ev.type === "response.custom_tool_call_input.done" && typeof ev.input === "string") {
          doneInput = ev.input;
        } else if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
          fallbackText += ev.delta;
        } else if (ev.type === "response.completed" && ev.response) {
          completedResp = ev.response;
        }
      }

      if (doneInput) {
        if (!sawCustomDelta) {
          opts.onCodeDelta?.(doneInput, doneInput);
          opts.onProgress?.({ type: "code_delta", attempt, delta: doneInput });
        }
        code = doneInput;
      } else if (!code && fallbackText) {
        code = fallbackText;
        opts.onCodeDelta?.(fallbackText, fallbackText);
        opts.onProgress?.({ type: "code_delta", attempt, delta: fallbackText });
      } else if (!code && completedResp) {
        code = extractLarkToolCode(completedResp);
        if (code) {
          opts.onCodeDelta?.(code, code);
          opts.onProgress?.({ type: "code_delta", attempt, delta: code });
        }
      }
    } else {
      code = extractLarkToolCode(resp);
      if (wantStream && code) {
        opts.onCodeDelta?.(code, code);
        opts.onProgress?.({ type: "code_delta", attempt, delta: code });
      }
    }

    opts.onProgress?.({ type: "attempt_end", attempt, source: code });

    try {
      const checked = checkSource(code, opts.catalog);
      opts.onProgress?.({
        type: "checked",
        attempt,
        sha256: checked.sha256,
        capabilities: checked.capabilities,
      });
      return { source: code, checked, attempts: attempt, diagnosticsHistory };
    } catch (err) {
      if (err instanceof SplCompileError) {
        lastError = err;
        diagnosticsHistory.push(err.diagnostics);
        opts.onProgress?.({ type: "repair", attempt, maxAttempts, diagnostics: err.diagnostics });
        messages.push({ role: "assistant", content: code });
        messages.push({
          role: "user",
          content: `Static check failed on attempt ${attempt}:\n\n${formatDiagnosticsForRepair(
            err.diagnostics,
            code
          )}\n\nFix all errors above and emit valid SPL v5 source code via emit_spl.`,
        });
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new Error("Translation failed after maximum attempts");
}

export function formatDiagnosticsForRepair(diagnostics: SplDiagnostic[], source: string): string {
  const lines = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const blocks: string[] = [];

  for (const d of diagnostics) {
    const loc = d.span ? `Line ${d.span.line}:${d.span.col}` : "Program";
    const parts = [`${loc} [${d.code}]: ${d.message}`];
    if (d.expected || d.found) {
      parts.push(`  expected: ${d.expected ?? "?"} | found: ${d.found ?? "?"}`);
    }
    if (d.span && lines[d.span.line - 1] !== undefined) {
      const lineNum = String(d.span.line);
      const srcLine = lines[d.span.line - 1];
      parts.push(`  ${lineNum} | ${srcLine}`);
      parts.push(`  ${" ".repeat(lineNum.length)} | ${" ".repeat(Math.max(0, d.span.col - 1))}^`);
    }
    const hint = repairHintForDiagnostic(d);
    if (hint) {
      parts.push(`  Hint: ${hint}`);
    }
    blocks.push(parts.join("\n"));
  }

  return blocks.join("\n\n");
}

function repairHintForDiagnostic(d: SplDiagnostic): string | null {
  switch (d.code) {
    case "E_NULLABLE_ACCESS":
      return "Narrow immutable bindings with `if (x == null) { continue; }` / `if (x != null) { ... }`, or use `?.` / `??`.";
    case "E_AMBIGUOUS_EMPTY_LIST":
      return "Use `list<T>()` or add an explicit type annotation `let mut xs: list<T> = [];`.";
    case "E_UNUSED_RESULT":
      return "SPL values are immutable; assign the result (e.g. `xs = list.push(xs, item);`).";
    case "E_IMMUTABLE_BINDING":
      return "Declare mutable variables with `let mut name = ...;`.";
    case "E_SCHEMA_NOT_STRICT":
      return "Strict `model.ask<T>` requires closed records, lists, primitives, or string unions (not `json` or `map<string, T>`).";
    case "E_MISSING_RETURN":
      return "Ensure every branch of a non-void function ends with `return ...;`.";
    default:
      return null;
  }
}

function extractResponseText(resp: {
  output_text?: string;
  output?: Array<{ content?: Array<{ text?: string }> }>;
}): string {
  if (typeof resp.output_text === "string") return resp.output_text;
  if (Array.isArray(resp.output)) {
    const chunks: string[] = [];
    for (const item of resp.output) {
      for (const c of item.content ?? []) {
        if (typeof c.text === "string") chunks.push(c.text);
      }
    }
    return chunks.join("");
  }
  return "";
}

function extractLarkToolCode(resp: {
  output_text?: string;
  output?: Array<{ type?: string; name?: string; input?: string; content?: Array<{ text?: string }> }>;
}): string {
  if (Array.isArray(resp.output)) {
    for (const item of resp.output) {
      if (item.type === "custom_tool_call" && item.name === "emit_spl" && typeof item.input === "string") {
        return item.input;
      }
    }
  }
  return extractResponseText(resp);
}

function isAsyncIterable<T>(v: unknown): v is AsyncIterable<T> {
  return Boolean(v && typeof v === "object" && Symbol.asyncIterator in (v as object));
}

export interface OpenAiWebSearchOptions {
  model?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

/**
 * Default `web.search` provider backed by OpenAI's Responses API `web_search` tool,
 * returning normalized `{ title, url, snippet }` records.
 */
export function createOpenAiWebSearchProvider(
  client: OpenAiClientLike,
  options: OpenAiWebSearchOptions = {}
): WebSearchProvider {
  const model = options.model ?? process.env.SPL_WEB_SEARCH_MODEL ?? "gpt-4.1-mini";
  const maxOutputTokens = options.maxOutputTokens ?? 1024;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return async (query, opts) => {
    const q = opts.domain ? `site:${opts.domain} ${query}` : query;
    const resp = (await client.responses.create(
      {
        model,
        tools: [{ type: "web_search" }],
        input: `Search the web for: ${q}. Return up to ${opts.max_results} relevant web results with title, url, and concise snippet.`,
        max_output_tokens: maxOutputTokens,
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
      { timeout: timeoutMs, maxRetries: 0 }
    )) as ResponseObjectLike;

    const raw = extractResponseText(resp);
    const parsed = JSON.parse(raw) as { results?: Array<{ title: string; url: string; snippet: string }> };
    return (parsed.results ?? []).slice(0, opts.max_results);
  };
}

export function createOfficialOpenAiClient(apiKey = process.env.OPENAI_API_KEY): OpenAiClientLike {
  const client = new OpenAI({ apiKey, maxRetries: 0 });
  return client as unknown as OpenAiClientLike;
}
