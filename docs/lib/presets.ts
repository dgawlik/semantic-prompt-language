export const DEFAULT_TRANSLATE_MODEL = "gpt-6-luna";

/**
 * Baked-in Playground Signature Catalog:
 * - Allowed: model.ask ("default" -> gpt-6-luna), model.decide ("classifier_default"),
 *            web.search, web.fetch (SSRF private-IP protection always enforced)
 * - Restricted (omitted): fs.*, shell.run, tool.*, mcp.*
 */
export const PLAYGROUND_CATALOG = {
  models: {
    default: {
      model: "gpt-6-luna",
      max_output_tokens: 16384,
      reasoning_effort: "low" as const,
    },
  },
  decisions: {
    classifier_default: "gpt-4.1-mini",
  },
  web: {
    search: true,
    fetch: ["*"],
  },
};

export const BASIC_EXAMPLE = {
  title: "Web Research Summary",
  prose: `Take a string input called topic.
Search the web for the topic (up to 3 results).
If there is at least one result, try fetching the first result URL with HTTP GET; if fetching fails, fall back to its search snippet.
Ask default to summarize what was found in 2 clear sentences, and return { topic, source_url, summary }.`,
  defaultInputs: {
    topic: "Semantic Prompt Language",
  },
  starterSpl: `input topic: string;

fn main() -> { topic: string, source_url: string, summary: string } {
  let results = web.search(topic, { max_results: 3 });
  let mut source_url = "";
  let mut content = "No search results found.";

  if (len(results) > 0) {
    let first = results[0];
    source_url = first.url;
    try {
      let page = web.fetch(first.url, { method: "GET" });
      content = page.body;
    } catch (err) {
      content = first.snippet;
    }
  }

  let summary = model.ask<string>(
    "default",
    \`Summarize the following source about "\${topic}" in 2 clear sentences.\`,
    { input: content }
  );

  return {
    topic: topic,
    source_url: source_url,
    summary: summary
  };
}`,
};
