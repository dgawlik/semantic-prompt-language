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
import {
  AiRefactorContext,
  PackageRefactorGraph,
  VerifiedAiRefactorResult,
  spliceAndVerifyAiRefactor,
} from "../refactor.js";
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
    content?: Array<{
      type?: string;
      text?: string;
      annotations?: Array<{ type?: string; url?: string; title?: string }>;
    }>;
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
      const baseCompletionReq = {
        model: profile.model,
        messages: [
          { role: "system", content: sysPrompt },
          { role: "user", content: userPrompt },
        ],
        ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
        store: profile.store ?? false,
      };
      const reqOpts = {
        timeout: profile.timeout_ms ?? 30_000,
        maxRetries: 0,
      };
      const initialMaxTokens = options.length > 26 ? 4 : 1;

      let resp: Awaited<ReturnType<OpenAiClientLike["chat"]["completions"]["create"]>>;
      try {
        resp = await this.client.chat.completions.create(
          {
            ...baseCompletionReq,
            max_completion_tokens: initialMaxTokens,
            logprobs: true,
            top_logprobs: profile.top_logprobs ?? 20,
          },
          reqOpts
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/logprobs|top_logprobs/i.test(msg) && /unsupported|not supported|invalid/i.test(msg)) {
          resp = await this.client.chat.completions.create(
            {
              ...baseCompletionReq,
              max_completion_tokens: 512,
            },
            reqOpts
          );
        } else {
          throw err;
        }
      }

      // Some reasoning models consume max_completion_tokens on hidden reasoning and return empty content.
      if (
        !resp.choices?.[0]?.message?.content?.trim() &&
        !resp.choices?.[0]?.logprobs?.content?.length
      ) {
        resp = await this.client.chat.completions.create(
          {
            ...baseCompletionReq,
            max_completion_tokens: 512,
          },
          reqOpts
        );
      }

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
  inputs?: Record<string, unknown>;
  importedModules?: Record<string, string[]>;
  importedSignatures?: string[];
  isLibrary?: boolean;
  checkSourceFn?: (source: string) => CheckResult;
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
  const grammar =
    opts.larkGrammar ??
    buildCatalogLarkGrammar(opts.catalog, {
      importedModules: opts.importedModules,
    });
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
        "Translate the user's natural-language specification into a valid SPL named module conforming to NEW-LARK-SPEC via the emit_spl tool.",
        "The runtime owns all control flow. Push open-ended extraction/generation to `await model.ask[T](...)` and closed classification to `await model.decide(...)`.",
        "",
        "Language & Effect Reference (STRICT — follow NEW-LARK-SPEC syntax; do not invent keys, methods, or fields):",
        "- Named module structure: ALWAYS start with `module <descriptive_snake_case_name>;`, followed by optional `type Name = ...;` and `state name: Type = pure_init;` declarations, and ONE OR MORE functions `fn <name>(...) -> Ret { ... }` or `async fn <name>(...) -> Ret { ... }`.",
        ...(opts.isLibrary
          ? [
              "- Library package visibility: This module belongs to an exportable SPL package (`[package]` / `[exports]`). Mark EVERY intended exported function and data type with `pub` (`pub fn`, `pub async fn`, `pub type`); leave only internal helpers private.",
            ]
          : []),
        "- Infer signatures from the prompt: choose clear function names, typed parameters, and structured return types directly from what the prompt describes. Split distinct tasks into separate callable functions when natural. Do NOT emit `fn main()` or `input` declarations — pass inputs as function parameters.",
        "- Async coloring: Mark any function that uses `await` (for `model.*`, `web.*`, `fs.*`, `shell.run`, `tool.*`, `mcp.*`, `sys.http_req`, `sys.sleep_ms`, or calling another `async fn`) as `async fn` and call async operations with `await`. Keep purely computational functions as sync `fn`.",
        "- Types & Generics (bracket generics, capitalized primitives): `Null`, `Bool`, `Int`, `Float`, `Str`, `Json`, `Void`, `Error`, `T?`, `List[T]`, `Map[Str, T]`, `{ field: T, opt?: U }`, `\"a\" | \"b\"` (>=2 distinct string literals), and tagged record unions sharing a discriminator field. Rank-1 generic type aliases (`pub type ApiResult[T] = { ok: Bool, data?: T };`) and monomorphized generic functions (`pub fn first[T](xs: List[T]) -> T?`) are supported; type arguments are inferred from calls/pipes or passed explicitly as `first[Int](xs)`. No recursive types, no `Int | Str` unions, no implicit Int/Float coercion (use `as Float` / `as Int`).",
        "- Literals & constructors: Record/map literals ALWAYS use `#{ field: val, shorthand, ...base }` (supports object spread `...expr` for immutable record/map updates; never bare `{ ... }`, which is reserved for blocks). Use `List[T]()` or `Map[Str, T]()` for empty collections (or `let mut xs: List[T] = [];`).",
        "- Control flow (brace-delimited, no parens around conditions): `if cond { ... } else { ... }`, `switch x { case \"a\": { ... } default: { ... } }`, `for i in 0..n { ... }` or `for page in 1..=max_pages { ... }`, `loop { ... break; continue; }`, `try { ... } catch err { ... }`, `try? <expr>`. Logical ops are `and`, `or`, `!`.",
        "- Pipes & lambdas: Prefer `|>` left-to-right data pipelines with `seq.*` and expression lambdas `(x) => expr` / `(acc, x) => expr` (e.g., `xs |> seq.filter((o) => o.total >= min_total) |> seq.sort_by((o) => -o.total) |> seq.map((o) => o.id)`).",
        "- Value semantics: Lists/maps/strings are immutable values—NEVER call methods like `xs.push(v)` or discard pure calls. Reassign explicitly: `xs = seq.concat(xs, [v]);`.",
        "- Narrowing & `is` type checks: Access `T?` via `?.`, `??`, or narrow variables, dotted field paths (`resp.data.user`), and `let mut` bindings via `if x == null { return ...; }`, `if resp.data != null and resp.data.user != null { ... }`, `switch loc.tag { ... }`, or the runtime `is` operator (`if raw is ApiResult[User] { ... }`, `if loc is Airport { ... }`, `if !(raw is User) { return ...; }` — always parenthesize negated `is` as `!(x is Type)`).",
        "- Catalog Effects (call with `await` inside `async fn`):",
        "  - `await model.ask[T](profile_lit, prompt, #{ system: ..., input: ... })` -> `T` (ONLY `system` and `input` keys; any non-void value widens to `Json`)",
        "  - `await model.decide(profile_lit, prompt, [\"opt1\", \"opt2\"], #{ min_confidence: ..., system: ..., context: ... })` -> union or nullable if `min_confidence` set",
        "  - `await web.search(query, #{ max_results: ..., domain: ... })` -> `List[{ title: Str, url: Str, snippet: Str }]`",
        "  - `await web.fetch(url, #{ method: \"GET\", headers: #{}, body: ... })` or `await sys.http_req(method, url, headers, body)` -> `{ status: Int, url: Str, content_type: Str, headers: Map[Str, Str], body: Str, truncated: Bool }`",
        "  - `await fs.read/exists/list/stat/walk(root_lit, path)` and `await fs.write/append(root_lit, path, content)`",
        "  - `await shell.run(profile_lit, #{ ... })` -> `{ exit_code: Int, stdout: Str, stderr: Str, truncated: Bool }`",
        "  - `await tool.<name>(#{ ... })`, `await mcp.<server>.<tool>(#{ ... })`",
        "- Orthogonal Standard Library (all pipe-friendly with collection/record/string as 1st arg):",
        "  - `seq`: `map`, `filter`, `reduce`, `flat_map`, `sort_by`, `group_by`, `slice`, `len`, `concat`, `find`, `unique`",
        "  - `rec`: `get`, `set`, `del`, `keys`, `values`, `entries`, `merge`, `has`",
        "  - `str`: `split`, `join`, `trim`, `lower`, `upper`, `replace`, `match`, `fmt`, `slice`, `len`, `contains`, `starts_with`, `ends_with`, `base64_encode`, `base64_decode`, `url_encode`, `parse_float`, `parse_int`",
        "  - `json`: `parse`, `stringify`, `strip_nulls`",
        "  - `math`: `abs`, `min`, `max`, `floor`, `ceil`, `round`, `pow`, `clamp`",
        "  - `sys`: `now_ms`, `iso_date`, `date_add_days`, `sleep_ms` (async), `http_req` (async, requires web.fetch), `env`, `log`",
        "",
        "Idiomatic Named Module Example:",
        "```spl",
        "module security_review;",
        "",
        "type Review = { score: Int, summary: Str };",
        "type Finding = { path: Str, review: Review };",
        "",
        "async fn review_file(path: Str) -> Finding? {",
        "  let content = try? await fs.read(\"workspace\", path);",
        "  if content == null { return null; }",
        "  let review = try? await model.ask[Review](\"default\", \"Review file\", #{ input: #{ path, content } });",
        "  if review == null { return null; }",
        "  sys.log(`Reviewed ${path}: ${review.score}`);",
        "  return #{ path, review };",
        "}",
        "",
        "async fn review_directory(dir: Str, top_n: Int, report_file: Str) -> List[Finding] {",
        "  let files = try? await fs.walk(\"workspace\", dir) ?? List[Str]();",
        "  let mut findings = List[Finding]();",
        "  for path in files {",
        "    let finding = await review_file(path);",
        "    if finding != null {",
        "      findings = seq.concat(findings, [finding]);",
        "    }",
        "  }",
        "  let top = findings",
        "    |> seq.sort_by((f) => -f.review.score)",
        "    |> seq.slice(0, math.min(top_n, seq.len(findings)));",
        "  let report = await model.ask[Str](\"default\", \"Write Markdown report\", #{ input: top });",
        "  await fs.write(\"output\", report_file, report);",
        "  return top;",
        "}",
        "```",
        "",
        `Available Signature Catalog: ${catalogSummary}`,
        ...(opts.importedSignatures && opts.importedSignatures.length > 0
          ? [
              "",
              "Installed Package Imports (use `use <pkg>::{ sym1, sym2 };` after `module ...;` to call them):",
              ...opts.importedSignatures.map((s) => `- ${s}`),
            ]
          : []),
      ].join("\n"),
    },
    {
      role: "user",
      content:
        opts.inputs && Object.keys(opts.inputs).length > 0
          ? `${opts.prose}\n\nExample input parameter names and values (infer matching typed function parameters using these names and shapes):\n${canonicalJsonStringify(opts.inputs)}`
          : opts.prose,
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
      const checked = opts.checkSourceFn
        ? opts.checkSourceFn(code)
        : checkSource(code, opts.catalog);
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

export interface RefactorAiOptions {
  graph: PackageRefactorGraph;
  context: AiRefactorContext;
  instruction: string;
  client: OpenAiClientLike;
  model: string;
  preserveSignature?: boolean;
  allowNewCapabilities?: boolean;
  maxAttempts?: number;
  temperature?: number;
  maxOutputTokens?: number;
  larkGrammar?: string;
  stream?: boolean;
  onCodeDelta?: (delta: string, accumulated: string) => void;
  onProgress?: (event: TranslateProgressEvent) => void;
}

export interface RefactorAiResult {
  fragment: string;
  verified: VerifiedAiRefactorResult;
  attempts: number;
  diagnosticsHistory: SplDiagnostic[][];
}

/**
 * Targeted function refactoring using plain SPL text, graph-sliced context,
 * `fragmentMode: "fn_refactor"` Lark CFG constrained decoding, span splicing,
 * and a bounded static compile/invariant repair loop.
 */
export async function refactorFunctionWithAi(opts: RefactorAiOptions): Promise<RefactorAiResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const preserveSignature = opts.preserveSignature ?? true;
  const allowNewCapabilities = opts.allowNewCapabilities ?? false;
  const ctx = opts.context;

  const grammar =
    opts.larkGrammar ??
    buildCatalogLarkGrammar(ctx.activeCatalog, {
      fragmentMode: "fn_refactor",
    });
  const diagnosticsHistory: SplDiagnostic[][] = [];

  const catalogSummary = canonicalJsonStringify({
    models: Object.keys(ctx.activeCatalog.models),
    decisions: Object.keys(ctx.activeCatalog.decisions),
    shell_profiles: Object.fromEntries(
      Object.entries(ctx.activeCatalog.shell_profiles).map(([k, v]) => [k, v.params_schema])
    ),
    fs_roots: ctx.activeCatalog.fs_roots,
    web: ctx.activeCatalog.web,
    js_tools: ctx.activeCatalog.js_tools,
    mcp_tools: ctx.activeCatalog.mcp_tools,
  });

  const systemLines = [
    "Refactor the target SPL v5 function according to the user's instruction and emit ONLY the refactored function (plus any optional newly-extracted private helper functions or helper `type` aliases) via the `emit_spl` tool.",
    "",
    "Strict Refactoring Rules:",
    `- You MUST define '${ctx.targetFn.name}' in your output.`,
    preserveSignature
      ? `- You MUST preserve the exact signature, visibility (\`pub\`), and \`async\` modifier of '${ctx.targetFn.name}': \`${ctx.baselineSignature}\`.`
      : `- Signature changes are permitted, but all package callers listed below must remain valid and typecheck.`,
    allowNewCapabilities
      ? `- You may use any capability declared in the Active File Catalog below.`
      : `- You MUST NOT introduce new capabilities beyond what '${ctx.targetFn.name}' currently uses: [${ctx.baselineCapabilities.join(", ")}].`,
    "- Do NOT emit `module`, `use`, `input`, `state`, or unrelated existing functions—only the refactored target function and any new private helpers it introduces.",
    "- Follow SPL v5 syntax: record literals use `#{ ... }`, empty collections use `List[T]()` / `Map[Str, T]()`, logical ops are `and`/`or`/`!`, immutable value semantics (reassign results of `seq.*`/`rec.*`/`str.*`), rank-1 generics use `[T]` (`type Box[T] = ...;`, `fn f[T](...)`, `f[Int](...)`), narrow nullables/unions/Json via field-path `if x == null` / `?.` / `??` / `x is Type` / `!(x is Type)`, and call effects with `await` inside `async fn`.",
    "",
    `Active File Catalog: ${catalogSummary}`,
  ];

  const contextSections: string[] = [];
  if (ctx.fileHeaderLines.length > 0) {
    contextSections.push("File Header (read-only context):\n```spl\n" + ctx.fileHeaderLines.join("\n") + "\n```");
  }
  if (ctx.typeDeclSources.length > 0) {
    contextSections.push("Available Type Declarations (read-only context):\n```spl\n" + ctx.typeDeclSources.join("\n") + "\n```");
  }
  if (ctx.availableFnSignatures.length > 0) {
    contextSections.push(
      "Other Callable Functions in Scope (signatures only):\n```spl\n" +
        ctx.availableFnSignatures.join("\n") +
        "\n```"
    );
  }
  if (ctx.callerSummaries.length > 0) {
    contextSections.push("Known Callers in Package:\n" + ctx.callerSummaries.map((s) => `- ${s}`).join("\n"));
  }
  contextSections.push(
    `Target Function to Refactor (\`${ctx.targetFile.relPath}\`):\n\`\`\`spl\n${ctx.targetFnSource}\n\`\`\``
  );
  contextSections.push(`Refactoring Instruction:\n${opts.instruction}`);

  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: systemLines.join("\n") },
    { role: "user", content: contextSections.join("\n\n") },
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
              description: "Emit the refactored SPL v5 function (and optional private helpers/types) conforming to the Lark CFG.",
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
          `Model '${opts.model}' does not support OpenAI Lark CFG custom tools (${msg}). Use a GPT-5/GPT-6 model (e.g. -m gpt-6-luna).`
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
      const verified = spliceAndVerifyAiRefactor(opts.graph, ctx, code, {
        preserveSignature,
        allowNewCapabilities,
      });
      opts.onProgress?.({
        type: "checked",
        attempt,
        sha256: verified.linkedCheck.sha256,
        capabilities: verified.afterCapabilities,
      });
      return { fragment: verified.fragment, verified, attempts: attempt, diagnosticsHistory };
    } catch (err) {
      if (err instanceof SplCompileError) {
        lastError = err;
        diagnosticsHistory.push(err.diagnostics);
        opts.onProgress?.({ type: "repair", attempt, maxAttempts, diagnostics: err.diagnostics });
        messages.push({ role: "assistant", content: code });
        messages.push({
          role: "user",
          content: `Static/invariant check failed on attempt ${attempt}:\n\n${formatDiagnosticsForRepair(
            err.diagnostics,
            code
          )}\n\nFix all errors above and emit the refactored function(s) via emit_spl.`,
        });
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new Error("Refactoring failed after maximum attempts");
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
      return "Narrow variables or dotted field paths with `if x == null { return ...; }` / `if x != null { ... }` / `if x is Type { ... }`, or use `?.` / `??`.";
    case "E_TYPE_ARITY":
      return "Pass the exact number of generic type arguments in brackets, e.g. `ApiResult[User]` or `first[Int](xs)`.";
    case "E_TYPE_INFERENCE":
      return "Specify explicit generic type arguments at the call site, e.g. `fn_name[Str](...)`.";
    case "E_AMBIGUOUS_EMPTY_LIST":
      return "Use `List[T]()` or add an explicit type annotation `let mut xs: List[T] = [];`.";
    case "E_UNUSED_RESULT":
      return "Values are immutable; assign the returned value (e.g. `xs = seq.concat(xs, [item]);`).";
    case "E_AWAIT_OUTSIDE_ASYNC":
      return "Declare the enclosing function with `async fn` to use `await`.";
    case "E_ASYNC_CALL_IN_SYNC":
      return "Mark the calling function `async fn` and call the async function with `await`.";
    case "E_MISSING_AWAIT":
      return "Prefix the async call with `await`.";
    case "E_IMMUTABLE_BINDING":
      return "Declare mutable variables with `let mut name = ...;`.";
    case "E_SCHEMA_NOT_STRICT":
      return "Strict `model.ask<T>` requires closed records, lists, primitives, or string unions (not `json` or `map<string, T>`).";
    case "E_MISSING_RETURN":
      return "Ensure every branch of a non-void function ends with `return ...;`.";
    case "E_REFACTOR_SIGNATURE_CHANGED":
      return "Keep the exact original `pub`, `async`, parameter types, and return type of the target function.";
    case "E_REFACTOR_NEW_CAPABILITY":
      return "Do not call capabilities that were not already used by the target function.";
    case "E_REFACTOR_MISSING_TARGET":
      return "Include the target function with its exact name in the emitted fragment.";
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
 * Best-effort recovery of complete `{ title, url, snippet }` objects from a
 * truncated JSON response (e.g. when `max_output_tokens` cuts off mid-string).
 */
function recoverTruncatedWebSearchResults(
  raw: string,
  resp: ResponseObjectLike
): Array<{ title: string; url: string; snippet: string }> {
  const recovered: Array<{ title: string; url: string; snippet: string }> = [];

  // 1. Scan balanced JSON objects inside `"results": [...]`
  const arrStart = raw.indexOf("[");
  if (arrStart !== -1) {
    let i = arrStart + 1;
    while (i < raw.length) {
      const objStart = raw.indexOf("{", i);
      if (objStart === -1) break;
      let depth = 0;
      let inStr = false;
      let esc = false;
      let objEnd = -1;
      for (let j = objStart; j < raw.length; j++) {
        const ch = raw[j];
        if (inStr) {
          if (esc) {
            esc = false;
          } else if (ch === "\\") {
            esc = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            objEnd = j;
            break;
          }
        }
      }
      if (objEnd === -1) break;
      try {
        const item = JSON.parse(raw.slice(objStart, objEnd + 1)) as Record<string, unknown>;
        if (
          typeof item.title === "string" &&
          typeof item.url === "string" &&
          typeof item.snippet === "string"
        ) {
          recovered.push({ title: item.title, url: item.url, snippet: item.snippet });
        }
      } catch {
        // Skip malformed object fragment
      }
      i = objEnd + 1;
    }
  }

  if (recovered.length > 0) return recovered;

  // 2. Fall back to OpenAI web_search `url_citation` annotations if present
  const seenUrls = new Set<string>();
  for (const item of resp.output ?? []) {
    for (const part of item.content ?? []) {
      for (const ann of part.annotations ?? []) {
        if (ann.type === "url_citation" && typeof ann.url === "string" && !seenUrls.has(ann.url)) {
          seenUrls.add(ann.url);
          recovered.push({
            title: typeof ann.title === "string" && ann.title.trim() ? ann.title : ann.url,
            url: ann.url,
            snippet: "",
          });
        }
      }
    }
  }
  return recovered;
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
  const maxOutputTokens = options.maxOutputTokens ?? 4096;
  const timeoutMs = options.timeoutMs ?? 60_000;

  return async (query, opts) => {
    const q = opts.domain ? `site:${opts.domain} ${query}` : query;
    const resp = (await client.responses.create(
      {
        model,
        tools: [{ type: "web_search" }],
        input: `Search the web for: ${q}. Return up to ${opts.max_results} relevant web results with title, clean canonical url, and a brief 1-2 sentence snippet (under 200 characters).`,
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
    try {
      const parsed = JSON.parse(raw) as { results?: Array<{ title: string; url: string; snippet: string }> };
      return (parsed.results ?? []).slice(0, opts.max_results);
    } catch (parseErr) {
      const recovered = recoverTruncatedWebSearchResults(raw, resp);
      if (recovered.length > 0) {
        return recovered.slice(0, opts.max_results);
      }
      const reason = resp.status === "incomplete" ? ` (incomplete: ${resp.incomplete_details?.reason ?? "unknown"})` : "";
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      throw new Error(`OpenAI web.search returned invalid JSON${reason}: ${msg}`);
    }
  };
}

export function createOfficialOpenAiClient(apiKey = process.env.OPENAI_API_KEY): OpenAiClientLike {
  const client = new OpenAI({ apiKey, maxRetries: 0 });
  return client as unknown as OpenAiClientLike;
}
