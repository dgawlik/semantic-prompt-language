import {
  CheckResult,
  HostRuntime,
  OpenAiClientLike,
  SignatureCatalog,
  SplCompileError,
  WebSearchProvider,
  buildCatalogLarkGrammar,
  canonicalJsonStringify,
  canonicalTraceJson,
  canonicalTypeString,
  checkSource,
  createOfficialOpenAiClient,
  formatSplSource,
  runProgram,
  sha256Hex,
  translateProseToSpl,
  validateSignatureCatalog,
} from "../../dist/src/index.js";
import { DEFAULT_TRANSLATE_MODEL, PLAYGROUND_CATALOG } from "./presets";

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

export function serializeCheckMeta(checkedRes: CheckResult) {
  const prog = checkedRes.checked;
  return {
    sha256: checkedRes.sha256,
    catalog_sha256: checkedRes.catalogSha256,
    capabilities: checkedRes.capabilities,
    inputs: prog.inputs.map((i) => ({
      name: i.name,
      type: canonicalTypeString(i.type),
      required: !i.defaultExpr,
    })),
    states: prog.states.map((s) => ({
      name: s.name,
      type: canonicalTypeString(s.type),
    })),
    functions: prog.functions.map((f) => ({
      name: f.name,
      params: f.params.map((p) => canonicalTypeString(p.type)),
      return_type: canonicalTypeString(f.retType),
      locals: f.localsCount,
    })),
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
    larkGrammar: buildCatalogLarkGrammar(catalog),
  });

  return {
    model,
    source: formatSplSource(res.source),
    attempts: res.attempts,
    diagnosticsHistory: res.diagnosticsHistory,
    ...serializeCheckMeta(res.checked),
  };
}

export function serverCompileSpl(source: string) {
  const catalog = getPlaygroundCatalog();
  try {
    const checkedRes = checkSource(source, catalog);
    return {
      ok: true as const,
      source: formatSplSource(source),
      ...serializeCheckMeta(checkedRes),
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

export async function serverRunSpl(params: {
  source: string;
  inputs?: Record<string, unknown>;
  initialState?: Record<string, unknown>;
}) {
  const catalog = getPlaygroundCatalog();
  const client = requireServerOpenAiClient();

  const dispatcher = new HostRuntime({
    catalog,
    openaiClient: client,
    webSearchProvider: createOpenAiWebSearchProvider(client),
  });

  const trace = await runProgram({
    source: params.source,
    catalog,
    inputs: params.inputs ?? {},
    initialState: params.initialState ?? {},
    dispatcher,
  });

  const replayed = await runProgram({
    source: params.source,
    catalog,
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
