#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  HostRuntime,
  JsToolHandler,
  McpClientManager,
  McpToolHandler,
  SplCompileError,
  SplType,
  canonicalJsonParse,
  canonicalJsonStringify,
  canonicalTraceJson,
  canonicalTypeString,
  checkSource,
  createEmptyCatalog,
  createOfficialOpenAiClient,
  parseCatalogText,
  runProgram,
  translateProseToSpl,
} from "./index.js";
import { EffectRecord, EffectStartEvent, NormativeTrace, RuntimeLimits, formatEffectArgsForDisplay } from "./interpreter.js";
import { StreamingSplPrinter, formatSplSource } from "./cli_highlight.js";

const CLI_VERSION = "5.0.0";

// --- Zero-dependency ANSI Styling (respects NO_COLOR and TTY) ---

const useColorStdout = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const useColorStderr = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;

function style(enabled: boolean, code: string, text: string): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const c = {
  bold: (s: string, err = false) => style(err ? useColorStderr : useColorStdout, "1", s),
  dim: (s: string, err = false) => style(err ? useColorStderr : useColorStdout, "2", s),
  red: (s: string, err = false) => style(err ? useColorStderr : useColorStdout, "31", s),
  green: (s: string, err = false) => style(err ? useColorStderr : useColorStdout, "32", s),
  yellow: (s: string, err = false) => style(err ? useColorStderr : useColorStdout, "33", s),
  cyan: (s: string, err = false) => style(err ? useColorStderr : useColorStdout, "36", s),
};

// --- Argument Parser with Short Flags, --k=v, Aliases & Typo Suggestions ---

interface FlagSpec {
  name: string;
  short?: string;
  aliases?: string[];
  takesValue: boolean;
  multi?: boolean;
}

interface ParsedArgs {
  positionals: string[];
  values: Record<string, string | undefined>;
  multi: Record<string, string[]>;
  bools: Record<string, boolean>;
}

function levenshtein(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function parseFlags(argv: string[], specs: FlagSpec[]): ParsedArgs {
  const byLong = new Map<string, FlagSpec>();
  const byShort = new Map<string, FlagSpec>();
  const allFlagNames: string[] = [];

  for (const s of specs) {
    byLong.set(s.name, s);
    allFlagNames.push(`--${s.name}`);
    for (const al of s.aliases ?? []) {
      byLong.set(al, s);
      allFlagNames.push(`--${al}`);
    }
    if (s.short) {
      byShort.set(s.short, s);
    }
  }

  const out: ParsedArgs = { positionals: [], values: {}, multi: {}, bools: {} };
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (afterDoubleDash || tok === "-" || !tok.startsWith("-")) {
      out.positionals.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }

    let spec: FlagSpec | undefined;
    let inlineVal: string | undefined;

    if (tok.startsWith("--")) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      const key = eq === -1 ? body : body.slice(0, eq);
      if (eq !== -1) inlineVal = body.slice(eq + 1);
      spec = byLong.get(key);
    } else if (tok.length === 2) {
      spec = byShort.get(tok.slice(1));
    }

    if (!spec) {
      const closest = allFlagNames
        .map((n) => ({ n, d: levenshtein(tok.split("=")[0], n) }))
        .sort((a, b) => a.d - b.d)[0];
      const hint = closest && closest.d <= 3 ? ` Did you mean ${c.cyan(closest.n, true)}?` : "";
      throw new Error(`Unknown flag '${tok}'.${hint} Run with --help to see supported options.`);
    }

    if (!spec.takesValue) {
      if (inlineVal !== undefined) {
        throw new Error(`Flag '--${spec.name}' does not take a value`);
      }
      out.bools[spec.name] = true;
      continue;
    }

    let val = inlineVal;
    if (val === undefined) {
      if (i + 1 >= argv.length) {
        throw new Error(`Flag '${tok}' requires a value`);
      }
      val = argv[++i];
    }

    if (spec.multi) {
      if (!out.multi[spec.name]) out.multi[spec.name] = [];
      out.multi[spec.name].push(val);
    } else {
      out.values[spec.name] = val;
    }
  }

  return out;
}

// --- Help Text ---

function printMainHelp(): void {
  console.log(
    [
      `${c.bold("SPL v5")} ${c.dim(`(v${CLI_VERSION})`)} — Translate natural language into statically verified SPL and interpret its AST directly in Node.js`,
      "",
      c.bold("USAGE"),
      "  spl <command> [options]",
      "",
      c.bold("COMMANDS"),
      `  ${c.cyan("translate")}  Translate natural-language prose (.txt or -) into verified .spl source`,
      `  ${c.cyan("run")}        Directly interpret .spl source (or auto-translate .txt prose) in Node.js`,
      `  ${c.cyan("replay")}     Strictly verify a trace offline (--strict) or recover from a WAL`,
      `  ${c.cyan("inspect")}    Audit source SHA-256, catalog digest, capabilities, inputs, state, and functions`,
      `  ${c.cyan("check")}      Parse and statically type/capability-check an .spl source file`,
      `  ${c.cyan("init")}       Scaffold a starter catalog.toml and workflow.txt`,
      "",
      c.bold("QUICK EXAMPLES"),
      `  ${c.dim("# 1. Translate prose -> verified .spl")}`,
      "  spl translate examples/security_review.txt -c examples/security_review.catalog.toml -m gpt-5 -o review.spl",
      "",
      `  ${c.dim("# 2. Inspect required capabilities & inputs")}`,
      "  spl inspect review.spl -c examples/security_review.catalog.toml",
      "",
      `  ${c.dim("# 3. Run .spl directly with inputs file or --arg key=value")}`,
      "  spl run review.spl -c examples/security_review.catalog.toml --mount workspace=. --mount output=./out --trace-out trace.json",
      `  spl run workflow.spl -c catalog.toml --arg raw_document="Invoice #1: $50 USD"`,
      "",
      `  ${c.dim("# 4. Verify deterministic replay offline (0 API calls)")}`,
      "  spl replay review.spl -c examples/security_review.catalog.toml --trace trace.json --strict",
      "",
      `Run ${c.cyan("spl <command> --help")} for detailed options on any command.`,
    ].join("\n")
  );
}

function printCommandHelp(cmd: string): void {
  const helps: Record<string, string[]> = {
    translate: [
      `${c.bold("spl translate")} <prose.txt|-> [options]`,
      "",
      "Translate natural-language instructions into verified SPL v5 source via OpenAI Lark CFG.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./catalog.toml if present)",
      "  -m, --model <id>           OpenAI model ID (default: $SPL_MODEL, catalog default model, or gpt-5)",
      "  -o, --out <file.spl>       Write verified SPL source to file (prints to stdout if omitted)",
      "      --max-attempts <n>     Max check-repair attempts (default: 3)",
      "      --temperature <n>      Explicit temperature (omitted by default for reasoning models)",
      "      --no-stream            Disable live colorized streaming of generated SPL code",
      "  -q, --quiet                Suppress progress logs and streamed preview on stderr",
      "      --json                 Print machine-readable check summary JSON",
      "",
      c.bold("EXAMPLE"),
      "  spl translate workflow.txt -c catalog.toml -m gpt-5 -o workflow.spl",
    ],
    run: [
      `${c.bold("spl run")} <file.spl|prose.txt|-> [options]`,
      "",
      "Parse, statically check, and interpret an SPL v5 program (or auto-translate .txt prose) directly in Node.js.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./catalog.toml if present)",
      "  -i, --inputs <file.json>   Input values JSON file (alias: --input)",
      "      --input-json <json>    Inline JSON object for inputs",
      "      --arg <key=value>      Pass individual typed input (repeatable; auto-coerced to declared type)",
      "  -s, --state <file.json>    Initial durable state JSON file",
      "      --commit-state         Atomically overwrite --state file on clean exit (rolled back on trap)",
      "      --save-state <file>    Atomically write final state to a specific file on clean exit",
      "      --mount <root=dir>     Map any virtual FS / shell root to a host folder (repeatable)",
      "  -w, --workspace <dir>      Shorthand for --mount workspace=<dir>",
      "      --output <dir>         Shorthand for --mount output=<dir> (aliases: --out-dir, --out)",
      "      --js-tools <mod.mjs>   ESM module exporting host JS tool handlers",
      "      --mcp-config <file>    MCP servers JSON (stdio command/args & HTTP server url/headers)",
      "      --mcp-module <mod.mjs> Custom ESM module exporting default MCP handler(server, tool, args)",
      "      --limits <file.json>   Override runtime logical limits JSON",
      "      --wal <wal.jsonl>      Append-only effect write-ahead log (also resumes if non-empty)",
      "      --trace-out <file>     Save full canonical trace JSON to file",
      "  -m, --model <id>           Translator model if running a .txt prose file directly",
      "      --max-attempts <n>     Max check-repair attempts for .txt files (default: 3)",
      "      --temperature <n>      Optional translator temperature for .txt files",
      "      --json                 Print full canonical trace JSON to stdout (default when piped)",
      "      --result-only          Print only the result JSON object to stdout",
      "  -q, --quiet                Suppress progress logs on stderr",
      "",
      c.bold("EXAMPLES"),
      "  spl run ticket.spl -c catalog.toml -i ticket_inputs.json -s state.json --commit-state",
      '  spl run invoice.spl -c catalog.toml --arg raw_document="Acme Corp $50 USD"',
    ],
    replay: [
      `${c.bold("spl replay")} <file.spl> [options]`,
      "",
      "Strictly replay a recorded trace offline (0 API calls) or recover a crashed run from a WAL.",
      "",
      c.bold("OPTIONS"),
      "  -t, --trace <file.json>    Recorded trace JSON file",
      "      --strict               Strict offline replay (traps with REPLAY_DIVERGENCE on any mismatch)",
      "      --wal <wal.jsonl>      Partial effect WAL for crash recovery",
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./catalog.toml if present)",
      "  -i, --inputs <file.json>   Override inputs (for WAL recovery without trace)",
      "  -s, --state <file.json>    Initial state (for WAL recovery without trace)",
      "      --mount <root=dir>     Map virtual FS / shell root for live recovery (repeatable)",
      "  -w, --workspace <dir>      Shorthand for --mount workspace=<dir>",
      "      --output <dir>         Shorthand for --mount output=<dir> (aliases: --out-dir, --out)",
      "      --js-tools <mod.mjs>   Host JS tools for live recovery",
      "      --mcp-config <file>    MCP servers JSON for live recovery",
      "      --mcp-module <mod.mjs> MCP handler for live recovery",
      "      --trace-out <file>     Write replayed trace JSON to file",
      "      --json                 Output raw canonical trace JSON",
      "",
      c.bold("EXAMPLE"),
      "  spl replay ticket.spl -c catalog.toml --trace trace.json --strict",
    ],
    inspect: [
      `${c.bold("spl inspect")} <file.spl> [options]`,
      "",
      "Audit source SHA-256, catalog digest, capabilities, inputs, durable state, and functions.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./catalog.toml if present)",
      "      --json                 Output inspection report as JSON",
    ],
    check: [
      `${c.bold("spl check")} <source.spl|-> [options]`,
      "",
      "Parse and statically type/capability-check an SPL v5 source file without executing.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./catalog.toml if present)",
      "  -q, --quiet                Suppress status message on stderr",
    ],
    init: [
      `${c.bold("spl init")} [directory] [options]`,
      "",
      "Scaffold a starter catalog.toml and workflow.txt ready to translate and run.",
      "",
      c.bold("OPTIONS"),
      "      --force                Overwrite existing files if present",
    ],
  };

  const lines = helps[cmd];
  if (lines) console.log(lines.join("\n"));
  else printMainHelp();
}

// --- Helpers ---

function resolveCatalog(flagPath: string | undefined, quiet: boolean): { catalog: ReturnType<typeof createEmptyCatalog>; pathUsed?: string } {
  if (flagPath) {
    if (!fs.existsSync(flagPath)) {
      throw new Error(`Catalog file not found: '${flagPath}'`);
    }
    return {
      catalog: parseCatalogText(fs.readFileSync(flagPath, "utf8"), flagPath),
      pathUsed: flagPath,
    };
  }
  const autoToml = path.resolve("catalog.toml");
  if (fs.existsSync(autoToml)) {
    if (!quiet) console.error(c.dim(`Using catalog: ./catalog.toml`, true));
    return {
      catalog: parseCatalogText(fs.readFileSync(autoToml, "utf8"), autoToml),
      pathUsed: autoToml,
    };
  }
  const autoJson = path.resolve("catalog.json");
  if (fs.existsSync(autoJson)) {
    if (!quiet) console.error(c.dim(`Using catalog: ./catalog.json`, true));
    return {
      catalog: parseCatalogText(fs.readFileSync(autoJson, "utf8"), autoJson),
      pathUsed: autoJson,
    };
  }
  return { catalog: createEmptyCatalog() };
}

function resolveCliMounts(
  parsed: ParsedArgs,
  catalog: ReturnType<typeof createEmptyCatalog>
): Record<string, string> {
  const mounts: Record<string, string> = {};
  if (parsed.values.workspace) {
    mounts.workspace = path.resolve(parsed.values.workspace);
  }
  if (parsed.values.output) {
    const outDir = path.resolve(parsed.values.output);
    const hasOut = Object.prototype.hasOwnProperty.call(catalog.fs_roots, "out");
    const hasOutput = Object.prototype.hasOwnProperty.call(catalog.fs_roots, "output");
    if (hasOut && !hasOutput) {
      mounts.out = outDir;
    } else if (hasOut && hasOutput) {
      mounts.output = outDir;
      mounts.out = outDir;
    } else {
      mounts.output = outDir;
    }
  }
  for (const spec of parsed.multi.mount ?? []) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)[=:](.+)$/.exec(spec);
    if (!m) {
      throw new Error(`Invalid --mount '${spec}'; expected <root>=<host_directory> or <root>:<host_directory>`);
    }
    mounts[m[1]] = path.resolve(m[2]);
  }
  return mounts;
}

function getRequiredMountRoots(
  capabilities: string[],
  catalog: ReturnType<typeof createEmptyCatalog>
): Map<string, string[]> {
  const required = new Map<string, string[]>();
  const add = (root: string, cap: string) => {
    const list = required.get(root) ?? [];
    if (!list.includes(cap)) list.push(cap);
    required.set(root, list);
  };
  for (const cap of capabilities) {
    if (cap.startsWith("fs:")) {
      const parts = cap.split(":");
      if (parts[1]) add(parts[1], cap);
    } else if (cap.startsWith("shell:")) {
      const profileName = cap.slice("shell:".length);
      const profile = catalog.shell_profiles[profileName];
      if (profile?.cwd_root) add(profile.cwd_root, cap);
    }
  }
  return required;
}

function formatMountFlagHint(root: string): string {
  if (root === "workspace") return "--workspace .";
  if (root === "output" || root === "out") return "--output ./out";
  return `--mount ${root}=<dir>`;
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function appendFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.appendFileSync(filePath, content, "utf8");
}

function resolveTranslatorModel(
  flagModel: string | undefined,
  catalog: ReturnType<typeof createEmptyCatalog>
): string {
  return flagModel ?? process.env.SPL_MODEL ?? catalog.models.default?.model ?? "gpt-5";
}

function coerceCliArg(rawVal: string, declaredType?: SplType): unknown {
  if (!declaredType) {
    try {
      return canonicalJsonParse(rawVal);
    } catch {
      return rawVal;
    }
  }
  const t = declaredType.kind === "nullable" ? declaredType.inner : declaredType;
  if (declaredType.kind === "nullable" && rawVal === "null") return null;
  if (t.kind === "string" || t.kind === "str_union") return rawVal;
  if (t.kind === "bool") {
    if (rawVal === "true") return true;
    if (rawVal === "false") return false;
    throw new Error(`Expected 'true' or 'false', got '${rawVal}'`);
  }
  if (t.kind === "int") {
    if (!/^-?\d+$/.test(rawVal)) throw new Error(`Expected integer, got '${rawVal}'`);
    return BigInt(rawVal);
  }
  if (t.kind === "float") {
    const n = Number(rawVal);
    if (!Number.isFinite(n)) throw new Error(`Expected finite float, got '${rawVal}'`);
    return n;
  }
  // list, map, record, json
  return canonicalJsonParse(rawVal);
}

async function loadJsTools(modPath?: string): Promise<Record<string, JsToolHandler> | undefined> {
  if (!modPath) return undefined;
  const mod = (await import(pathToFileURL(path.resolve(modPath)).href)) as Record<string, unknown>;
  return (mod.default && typeof mod.default === "object" ? mod.default : mod) as Record<string, JsToolHandler>;
}

async function loadMcpHandler(modPath?: string): Promise<McpToolHandler | undefined> {
  if (!modPath) return undefined;
  const mod = (await import(pathToFileURL(path.resolve(modPath)).href)) as Record<string, unknown>;
  const fn = mod.default ?? mod.mcpHandler;
  if (typeof fn !== "function") {
    throw new Error(`--mcp-module '${modPath}' must export a default or mcpHandler function`);
  }
  return fn as McpToolHandler;
}

function readTextOrStdin(filePath: string): string {
  if (filePath === "-") return fs.readFileSync(0, "utf8");
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: '${filePath}'`);
  }
  return fs.readFileSync(filePath, "utf8");
}

function readWalJsonl(walPath: string): EffectRecord[] {
  if (!fs.existsSync(walPath)) return [];
  const raw = fs.readFileSync(walPath, "utf8").trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((line) => canonicalJsonParse(line) as unknown as EffectRecord);
}

function formatPrettyJson(val: unknown): string {
  return JSON.stringify(
    val,
    (_k, v) => (typeof v === "bigint" ? Number(v) : v),
    2
  );
}

function printEagerLog(message: string): void {
  process.stderr.write(`${c.green("[log]", true)} ${message}\n`);
}

function printEagerEffectStart(ev: EffectStartEvent): void {
  const tag = ev.replayed ? `[effect #${ev.seq} replay]` : `[effect #${ev.seq}]`;
  const argsStr = formatEffectArgsForDisplay(ev.args);
  process.stderr.write(
    `${c.dim(tag, true)} ${c.cyan(ev.kind, true)} ${c.yellow(ev.target, true)} ${c.dim(argsStr, true)}\n`
  );
}

function printEagerEffectOutcome(rec: EffectRecord): void {
  if (rec.outcome.status === "error") {
    process.stderr.write(
      `${c.dim(`[effect #${rec.seq}]`, true)} ${c.red(`err:${rec.outcome.error.code}`, true)} ${rec.outcome.error.message}\n`
    );
  } else if (rec.outcome.confidence !== undefined) {
    process.stderr.write(
      `${c.dim(`[effect #${rec.seq}]`, true)} ${c.green("ok", true)} ${c.dim(`(choice=${String(rec.outcome.value)}, confidence=${(rec.outcome.confidence * 100).toFixed(1)}%)`, true)}\n`
    );
  }
}

function printPrettyTrace(trace: NormativeTrace, savedStatePath?: string, traceOutPath?: string): void {
  const r = trace.result;
  if (r.status === "ok") {
    console.log(`${c.green(c.bold("✓ OK"))} ${c.dim(`(steps=${r.metrics.steps}, effects=${r.metrics.effects_count}, peak_mem=${r.metrics.peak_memory_bytes}B)`)}`);
    console.log("");
    console.log(c.bold("Result:"));
    console.log(typeof r.value === "string" ? r.value : formatPrettyJson(r.value));
    if (Object.keys(r.final_state).length > 0) {
      console.log("");
      console.log(c.bold("Durable State:") + (savedStatePath ? c.dim(` (committed -> ${savedStatePath})`) : ""));
      console.log(formatPrettyJson(r.final_state));
    }
  } else {
    console.log(`${c.red(c.bold(`✗ TRAP [${r.trap_code}]`))} ${c.dim(`at ${r.trap_fn}:line ${r.trap_line}`)}`);
    console.log(`  ${r.trap_message}`);
    console.log(c.dim(`  (durable state rolled back; steps=${r.metrics.steps}, effects=${r.metrics.effects_count})`));
  }

  if (trace.effects.length > 0) {
    console.log("");
    console.log(c.bold(`Effects (${trace.effects.length}):`));
    for (const e of trace.effects) {
      const badge = e.outcome.status === "ok" ? c.green("ok") : c.red(`err:${e.outcome.error.code}`);
      const extra =
        e.outcome.status === "ok" && e.outcome.confidence !== undefined
          ? c.dim(` (choice=${String(e.outcome.value)}, confidence=${(e.outcome.confidence * 100).toFixed(1)}%)`)
          : "";
      console.log(`  #${e.seq} ${c.cyan(`${e.kind}`)} ${c.dim(e.target)} -> ${badge}${extra}`);
    }
  }
  if (traceOutPath) {
    console.log("");
    console.log(c.dim(`Trace written to ${traceOutPath}`));
  }
}

function formatCompileError(err: SplCompileError, source?: string): string {
  const lines = source ? source.replace(/\r\n/g, "\n").split("\n") : [];
  const parts: string[] = [];
  for (const d of err.diagnostics) {
    const loc = d.span ? `${d.span.line}:${d.span.col}` : "?";
    parts.push(`${c.red(c.bold(d.code, true), true)} ${c.dim(`at ${loc}`, true)}: ${d.message}`);
    if (d.span && lines[d.span.line - 1] !== undefined) {
      const srcLine = lines[d.span.line - 1];
      parts.push(`  ${c.dim(`${d.span.line} |`, true)} ${srcLine}`);
      parts.push(`  ${" ".repeat(String(d.span.line).length + 2)}${" ".repeat(Math.max(0, d.span.col - 1))}${c.red("^", true)}`);
    }
  }
  return parts.join("\n");
}

// --- Subcommands ---

async function cmdInit(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "force", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("init");
    return;
  }
  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  fs.mkdirSync(targetDir, { recursive: true });

  const catPath = path.join(targetDir, "catalog.toml");
  const wfPath = path.join(targetDir, "workflow.txt");

  if (!parsed.bools.force && (fs.existsSync(catPath) || fs.existsSync(wfPath))) {
    throw new Error(`catalog.toml or workflow.txt already exists in '${targetDir}'. Use --force to overwrite.`);
  }

  const starterCatalogToml = [
    "# SPL v5 Signature Catalog — only declared capabilities are allowed.",
    "",
    "[models]",
    'default = "gpt-4.1"',
    "",
    "[decisions]",
    'classifier_default = "gpt-4.1-mini"',
    "",
    "[fs]",
    'output = "readwrite"',
    "",
  ].join("\n");

  const starterProse = [
    "Take a string input called text.",
    'Use classifier_default to decide whether text is "positive", "negative", or "neutral" with min_confidence 0.7.',
    'If uncertain, return { sentiment: "uncertain", summary: "Needs human review" }.',
    "Otherwise ask the default model for a 1-sentence summary and return { sentiment, summary }.",
  ].join("\n") + "\n";

  fs.writeFileSync(catPath, starterCatalogToml, "utf8");
  fs.writeFileSync(wfPath, starterProse, "utf8");

  console.log(`${c.green("✓")} Created ${c.cyan(path.relative(process.cwd(), catPath) || "catalog.toml")}`);
  console.log(`${c.green("✓")} Created ${c.cyan(path.relative(process.cwd(), wfPath) || "workflow.txt")}`);
  console.log("");
  console.log("Next steps:");
  console.log(`  1. spl translate workflow.txt -o workflow.spl`);
  console.log(`  2. spl run workflow.spl --arg text="Loved the fast delivery!"`);
}

async function cmdInspect(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "catalog", short: "c", takesValue: true },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("inspect");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const srcPath = parsed.positionals[0];
  const quiet = Boolean(parsed.bools.quiet);
  const { catalog } = resolveCatalog(parsed.values.catalog, quiet);
  const raw = readTextOrStdin(srcPath);

  let res: ReturnType<typeof checkSource>;
  try {
    res = checkSource(raw, catalog);
  } catch (err) {
    if (err instanceof SplCompileError) {
      console.error(formatCompileError(err, raw));
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const prog = res.checked;

  if (parsed.bools.json || !process.stdout.isTTY) {
    const info = {
      spec_version: "5",
      source_sha256: res.sha256,
      catalog_sha256: res.catalogSha256,
      capabilities: res.capabilities,
      inputs: prog.inputs.map((i) => ({
        name: i.name,
        type: canonicalTypeString(i.type),
        required: !i.defaultExpr,
      })),
      state: prog.states.map((s) => ({
        name: s.name,
        type: canonicalTypeString(s.type),
      })),
      functions: prog.functions.map((f) => ({
        name: f.name,
        params: f.params.map((p) => `${p.name}: ${canonicalTypeString(p.type)}`),
        return_type: canonicalTypeString(f.retType),
        locals: f.localsCount,
      })),
    };
    process.stdout.write(JSON.stringify(info, null, 2) + "\n");
    return;
  }

  console.log(`${c.bold("SPL v5 Program")} ${c.dim(`(${srcPath})`)}`);
  console.log(`  Source SHA-256   : ${c.cyan(res.sha256)}`);
  console.log(`  Catalog SHA-256  : ${c.dim(res.catalogSha256)}`);
  console.log(
    `  Capabilities     : ${
      res.capabilities.length > 0 ? res.capabilities.map((x) => c.yellow(x)).join(", ") : c.dim("(pure — none)")
    }`
  );

  console.log("");
  console.log(c.bold(`Inputs (${prog.inputs.length}):`));
  if (prog.inputs.length === 0) console.log(c.dim("  (none)"));
  for (const inp of prog.inputs) {
    const def = !inp.defaultExpr ? c.red("required") : c.dim("optional");
    console.log(`  ${c.cyan(inp.name)}: ${canonicalTypeString(inp.type)}  [${def}]`);
  }

  console.log("");
  console.log(c.bold(`Durable State (${prog.states.length}):`));
  if (prog.states.length === 0) console.log(c.dim("  (none)"));
  for (const st of prog.states) {
    console.log(`  ${c.cyan(st.name)}: ${canonicalTypeString(st.type)}`);
  }

  console.log("");
  console.log(c.bold(`Functions (${prog.functions.length}):`));
  for (const fn of prog.functions) {
    const sig = `${fn.name}(${fn.params.map((p) => `${p.name}: ${canonicalTypeString(p.type)}`).join(", ")}) -> ${canonicalTypeString(fn.retType)}`;
    console.log(`  ${c.cyan(sig)}  ${c.dim(`locals=${fn.localsCount}`)}`);
  }
}

async function cmdCheck(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "catalog", short: "c", takesValue: true },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("check");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const srcPath = parsed.positionals[0];
  const quiet = Boolean(parsed.bools.quiet);
  const { catalog } = resolveCatalog(parsed.values.catalog, quiet);
  const src = readTextOrStdin(srcPath);

  try {
    const res = checkSource(src, catalog);
    if (!quiet) {
      console.error(
        `${c.green("✓", true)} Verified ${c.cyan(srcPath, true)} ${c.dim(
          `(sha256: ${res.sha256.slice(0, 12)}..., caps: ${res.capabilities.join(", ") || "none"})`,
          true
        )}`
      );
    }
  } catch (err) {
    if (err instanceof SplCompileError) {
      console.error(formatCompileError(err, src));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

async function cmdTranslate(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "catalog", short: "c", takesValue: true },
    { name: "model", short: "m", takesValue: true },
    { name: "out", short: "o", takesValue: true },
    { name: "emit-source", aliases: ["emit-spl"], takesValue: true },
    { name: "max-attempts", takesValue: true },
    { name: "temperature", takesValue: true },
    { name: "no-stream", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "json", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("translate");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      `OPENAI_API_KEY is not set.\n  PowerShell: $env:OPENAI_API_KEY="sk-..."\n  bash/zsh:   export OPENAI_API_KEY="sk-..."`
    );
  }

  const prosePath = parsed.positionals[0];
  const quiet = Boolean(parsed.bools.quiet);
  const enableStream = !quiet && !parsed.bools["no-stream"];
  const { catalog } = resolveCatalog(parsed.values.catalog, quiet);
  const model = resolveTranslatorModel(parsed.values.model, catalog);
  const maxAttempts = Number(parsed.values["max-attempts"] ?? "3");
  const temperature = parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : undefined;
  const prose = readTextOrStdin(prosePath);

  const client = createOfficialOpenAiClient();
  let printer: StreamingSplPrinter | null = null;

  const res = await translateProseToSpl({
    prose,
    catalog,
    client,
    model,
    temperature,
    maxAttempts,
    stream: enableStream,
    onProgress: quiet
      ? undefined
      : (ev) => {
          if (ev.type === "attempt_start") {
            console.error(c.dim(`→ Translating ${prosePath} with ${ev.model} (attempt ${ev.attempt}/${ev.maxAttempts})...`, true));
            if (enableStream) {
              printer = new StreamingSplPrinter((chunk) => process.stderr.write(chunk), {
                useColor: useColorStderr,
                isTty: Boolean(process.stderr.isTTY),
                title: `SPL v5 · attempt ${ev.attempt}/${ev.maxAttempts} (${ev.model})`,
              });
            }
          } else if (ev.type === "code_delta") {
            printer?.push(ev.delta);
          } else if (ev.type === "attempt_end") {
            printer?.finish();
            printer = null;
          } else if (ev.type === "repair") {
            const codes = ev.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ");
            console.error(c.yellow(`  ↻ Attempt ${ev.attempt} failed static checks (${codes}) — repairing...`, true));
          }
        },
  });

  const formattedSource = formatSplSource(res.source);

  if (parsed.values["emit-source"]) {
    writeFileEnsuringDir(parsed.values["emit-source"], formattedSource);
    if (!quiet) console.error(`${c.green("✓", true)} Saved SPL source -> ${c.cyan(parsed.values["emit-source"], true)}`);
  }

  if (parsed.values.out) {
    writeFileEnsuringDir(parsed.values.out, formattedSource);
    if (parsed.bools.json) {
      process.stdout.write(
        JSON.stringify(
          {
            out: parsed.values.out,
            attempts: res.attempts,
            source_sha256: res.checked.sha256,
            capabilities: res.checked.capabilities,
          },
          null,
          2
        ) + "\n"
      );
    } else if (!quiet) {
      console.error(
        `${c.green("✓", true)} Translated ${prosePath} -> ${c.cyan(parsed.values.out, true)} in ${res.attempts} attempt(s)`
      );
      console.error(
        c.dim(
          `  sha256: ${res.checked.sha256.slice(0, 16)}...  caps: ${
            res.checked.capabilities.join(", ") || "(none)"
          }`,
          true
        )
      );
      const reqInputs = res.checked.checked.inputs.filter((i) => !i.defaultExpr);
      const reqMounts = [...getRequiredMountRoots(res.checked.capabilities, catalog).keys()];
      if (reqInputs.length > 0 || reqMounts.length > 0) {
        const hintParts = [
          ...reqInputs.map((i) => `--arg ${i.name}=<${canonicalTypeString(i.type)}>`),
          ...reqMounts.map(formatMountFlagHint),
        ];
        console.error(c.dim(`  Run: spl run ${parsed.values.out} ${hintParts.join(" ")}`, true));
      }
    }
  } else {
    process.stdout.write(formattedSource);
  }
}

async function cmdRun(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "catalog", short: "c", takesValue: true },
    { name: "inputs", short: "i", aliases: ["input"], takesValue: true },
    { name: "input-json", takesValue: true },
    { name: "arg", takesValue: true, multi: true },
    { name: "state", short: "s", takesValue: true },
    { name: "commit-state", takesValue: false },
    { name: "save-state", takesValue: true },
    { name: "mount", takesValue: true, multi: true },
    { name: "workspace", short: "w", takesValue: true },
    { name: "output", aliases: ["out-dir", "out"], takesValue: true },
    { name: "js-tools", takesValue: true },
    { name: "mcp-config", takesValue: true },
    { name: "mcp-module", takesValue: true },
    { name: "limits", takesValue: true },
    { name: "wal", takesValue: true },
    { name: "trace-out", aliases: ["save-trace"], takesValue: true },
    { name: "model", short: "m", takesValue: true },
    { name: "max-attempts", takesValue: true },
    { name: "temperature", takesValue: true },
    { name: "no-stream", takesValue: false },
    { name: "json", takesValue: false },
    { name: "result-only", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);

  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("run");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const filePath = parsed.positionals[0];
  const quiet = Boolean(parsed.bools.quiet);
  const { catalog } = resolveCatalog(parsed.values.catalog, quiet);
  const raw = readTextOrStdin(filePath);

  let checkedRes: ReturnType<typeof checkSource>;
  if (filePath.endsWith(".spl") || filePath === "-") {
    try {
      checkedRes = checkSource(raw, catalog);
    } catch (err) {
      if (err instanceof SplCompileError) {
        console.error(formatCompileError(err, raw));
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  } else {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is required to auto-translate natural-language prose");
    }
    const model = resolveTranslatorModel(parsed.values.model, catalog);
    const maxAttempts = Number(parsed.values["max-attempts"] ?? "3");
    const temperature = parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : undefined;
    const enableStream = !quiet && !parsed.bools["no-stream"];
    let runPrinter: StreamingSplPrinter | null = null;
    const translated = await translateProseToSpl({
      prose: raw,
      catalog,
      client: createOfficialOpenAiClient(),
      model,
      temperature,
      maxAttempts,
      stream: enableStream,
      onProgress: quiet
        ? undefined
        : (ev) => {
            if (ev.type === "attempt_start") {
              console.error(c.dim(`→ Translating ${filePath} with ${ev.model} (attempt ${ev.attempt}/${ev.maxAttempts})...`, true));
              if (enableStream) {
                runPrinter = new StreamingSplPrinter((chunk) => process.stderr.write(chunk), {
                  useColor: useColorStderr,
                  isTty: Boolean(process.stderr.isTTY),
                  title: `SPL v5 · attempt ${ev.attempt}/${ev.maxAttempts} (${ev.model})`,
                });
              }
            } else if (ev.type === "code_delta") {
              runPrinter?.push(ev.delta);
            } else if (ev.type === "attempt_end") {
              runPrinter?.finish();
              runPrinter = null;
            } else if (ev.type === "repair") {
              console.error(c.yellow(`  ↻ Attempt ${ev.attempt} failed static checks — repairing...`, true));
            }
          },
    });
    checkedRes = translated.checked;
  }

  const prog = checkedRes.checked;
  const inputTypeMap = new Map(prog.inputs.map((inp) => [inp.name, inp.type]));

  // Build inputs from --inputs / --input-json / repeatable --arg key=val
  const inputs: Record<string, unknown> = {};
  if (parsed.values.inputs) {
    Object.assign(inputs, canonicalJsonParse(fs.readFileSync(parsed.values.inputs, "utf8")) as Record<string, unknown>);
  }
  if (parsed.values["input-json"]) {
    Object.assign(inputs, canonicalJsonParse(parsed.values["input-json"]) as Record<string, unknown>);
  }
  for (const argSpec of parsed.multi.arg ?? []) {
    const eq = argSpec.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid --arg '${argSpec}'; expected key=value`);
    const k = argSpec.slice(0, eq);
    const v = argSpec.slice(eq + 1);
    inputs[k] = coerceCliArg(v, inputTypeMap.get(k));
  }

  // Friendly pre-flight check for missing required inputs
  const missing = prog.inputs.filter(
    (inp) => !inp.defaultExpr && !Object.prototype.hasOwnProperty.call(inputs, inp.name)
  );
  if (missing.length > 0) {
    const list = missing.map((m) => `  - ${m.name}: ${canonicalTypeString(m.type)}`).join("\n");
    const example = missing.map((m) => `--arg ${m.name}=...`).join(" ");
    throw new Error(
      `Missing required input(s) for ${filePath}:\n${list}\n\nProvide them via --inputs <file.json> or:\n  spl run ${filePath} ${example}`
    );
  }

  const statePath = parsed.values.state;
  const saveStatePath = parsed.values["save-state"] ?? (parsed.bools["commit-state"] ? statePath : undefined);
  const initialState =
    statePath && fs.existsSync(statePath)
      ? (canonicalJsonParse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>)
      : {};

  const limits = parsed.values.limits
    ? (JSON.parse(fs.readFileSync(parsed.values.limits, "utf8")) as Partial<RuntimeLimits>)
    : undefined;

  const walPath = parsed.values.wal;
  const existingWal = walPath ? readWalJsonl(walPath) : undefined;
  if (!quiet && existingWal && existingWal.length > 0) {
    console.error(c.yellow(`↻ Resuming from WAL '${walPath}' (${existingWal.length} recorded effect(s))`, true));
  }

  const fsRootMounts = resolveCliMounts(parsed, catalog);

  // Friendly pre-flight check for unmounted FS / shell roots required by the program
  const reqMountMap = getRequiredMountRoots(checkedRes.capabilities, catalog);
  const missingMounts = [...reqMountMap.entries()].filter(
    ([root]) => !Object.prototype.hasOwnProperty.call(fsRootMounts, root)
  );
  if (missingMounts.length > 0) {
    const list = missingMounts.map(([root, caps]) => `  - ${root} (required by ${caps.join(", ")})`).join("\n");
    const example = missingMounts.map(([root]) => formatMountFlagHint(root)).join(" ");
    throw new Error(
      `Missing virtual FS mount(s) for ${filePath}:\n${list}\n\nMap each root from the CLI using --workspace, --output, or --mount <root>=<dir>:\n  spl run ${filePath} ${example}`
    );
  }
  const jsTools = await loadJsTools(parsed.values["js-tools"]);
  let mcpManager: McpClientManager | undefined;
  let mcpHandler = await loadMcpHandler(parsed.values["mcp-module"]);
  if (parsed.values["mcp-config"]) {
    const rawMcp = JSON.parse(fs.readFileSync(parsed.values["mcp-config"], "utf8"));
    mcpManager = McpClientManager.fromConfigFileObject(rawMcp);
    mcpHandler = mcpManager.asHandler();
  }
  const openaiClient = process.env.OPENAI_API_KEY ? createOfficialOpenAiClient() : undefined;
  const dispatcher = new HostRuntime({ catalog, openaiClient, fsRootMounts, jsTools, mcpHandler });

  let trace: NormativeTrace;
  try {
    trace = await runProgram({
      checked: prog,
      sourceSha256: checkedRes.sha256,
      catalog,
      inputs,
      initialState,
      limits,
      dispatcher,
      replayLog: existingWal && existingWal.length > 0 ? existingWal : undefined,
      replayMode: existingWal && existingWal.length > 0 ? "recovery" : "live",
      onLog: quiet ? () => {} : (msg) => printEagerLog(msg),
      onEffectStart: quiet ? undefined : (ev) => printEagerEffectStart(ev),
      onEffectRecorded:
        walPath || !quiet
          ? (rec) => {
              if (walPath) {
                appendFileEnsuringDir(walPath, canonicalJsonStringify(rec) + "\n");
              }
              if (!quiet) {
                printEagerEffectOutcome(rec);
              }
            }
          : undefined,
      onCommitState: saveStatePath
        ? (finalState) => {
            writeFileEnsuringDir(saveStatePath, canonicalJsonStringify(finalState) + "\n");
          }
        : undefined,
    });
  } finally {
    await mcpManager?.close();
  }

  const traceOutPath = parsed.values["trace-out"];
  if (traceOutPath) {
    writeFileEnsuringDir(traceOutPath, canonicalJsonStringify(trace) + "\n");
  }

  if (parsed.bools["result-only"]) {
    process.stdout.write(canonicalJsonStringify(trace.result) + "\n");
  } else if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(canonicalJsonStringify(trace) + "\n");
  } else {
    printPrettyTrace(trace, saveStatePath, traceOutPath);
  }

  if (trace.result.status === "trap") {
    process.exitCode = 2;
  }
}

async function cmdReplay(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "trace", short: "t", takesValue: true },
    { name: "strict", takesValue: false },
    { name: "wal", takesValue: true },
    { name: "catalog", short: "c", takesValue: true },
    { name: "inputs", short: "i", aliases: ["input"], takesValue: true },
    { name: "state", short: "s", takesValue: true },
    { name: "mount", takesValue: true, multi: true },
    { name: "workspace", short: "w", takesValue: true },
    { name: "output", aliases: ["out-dir", "out"], takesValue: true },
    { name: "js-tools", takesValue: true },
    { name: "mcp-config", takesValue: true },
    { name: "mcp-module", takesValue: true },
    { name: "trace-out", aliases: ["save-trace"], takesValue: true },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);

  if (parsed.bools.help || parsed.positionals.length === 0 || (!parsed.values.trace && !parsed.values.wal)) {
    printCommandHelp("replay");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const srcPath = parsed.positionals[0];
  const src = readTextOrStdin(srcPath);
  const strict = Boolean(parsed.bools.strict);
  const quiet = Boolean(parsed.bools.quiet);
  const { catalog } = resolveCatalog(parsed.values.catalog, quiet);

  let inputs: Record<string, unknown> = {};
  let initialState: Record<string, unknown> = {};
  let limits: Partial<RuntimeLimits> | undefined;
  let replayLog: EffectRecord[] = [];
  let prevTrace: NormativeTrace | null = null;

  if (parsed.values.trace) {
    prevTrace = canonicalJsonParse(fs.readFileSync(parsed.values.trace, "utf8")) as unknown as NormativeTrace;
    inputs = prevTrace.inputs;
    initialState = prevTrace.initial_state;
    limits = prevTrace.limits;
    replayLog = prevTrace.effects as EffectRecord[];
  }
  if (parsed.values.wal) {
    replayLog = readWalJsonl(parsed.values.wal);
  }
  if (parsed.values.inputs) {
    inputs = canonicalJsonParse(fs.readFileSync(parsed.values.inputs, "utf8")) as Record<string, unknown>;
  }
  if (parsed.values.state && fs.existsSync(parsed.values.state)) {
    initialState = canonicalJsonParse(fs.readFileSync(parsed.values.state, "utf8")) as Record<string, unknown>;
  }

  let replayMcpManager: McpClientManager | undefined;
  let replayMcpHandler = strict ? undefined : await loadMcpHandler(parsed.values["mcp-module"]);
  if (!strict && parsed.values["mcp-config"]) {
    const rawMcp = JSON.parse(fs.readFileSync(parsed.values["mcp-config"], "utf8"));
    replayMcpManager = McpClientManager.fromConfigFileObject(rawMcp);
    replayMcpHandler = replayMcpManager.asHandler();
  }

  const dispatcher = strict
    ? undefined
    : new HostRuntime({
        catalog,
        openaiClient: process.env.OPENAI_API_KEY ? createOfficialOpenAiClient() : undefined,
        fsRootMounts: resolveCliMounts(parsed, catalog),
        jsTools: await loadJsTools(parsed.values["js-tools"]),
        mcpHandler: replayMcpHandler,
      });

  let trace: NormativeTrace;
  try {
    trace = await runProgram({
      source: src,
      catalog,
      inputs,
      initialState,
      limits,
      dispatcher,
      replayLog,
      replayMode: strict ? "strict_replay" : "recovery",
      onLog: quiet ? () => {} : (msg) => printEagerLog(msg),
      onEffectStart: quiet ? undefined : (ev) => printEagerEffectStart(ev),
      onEffectRecorded: quiet ? undefined : (rec) => printEagerEffectOutcome(rec),
    });
  } finally {
    await replayMcpManager?.close();
  }

  const traceOutPath = parsed.values["trace-out"];
  if (traceOutPath) {
    writeFileEnsuringDir(traceOutPath, canonicalJsonStringify(trace) + "\n");
  }

  if (strict && prevTrace) {
    const identical = canonicalTraceJson(trace) === canonicalTraceJson(prevTrace);
    if (!quiet) {
      console.error(
        identical
          ? `${c.green("✓", true)} Strict replay verified: byte-identical normative trace (${trace.effects.length} effect(s))`
          : `${c.red("✗", true)} Strict replay MISMATCH: normative trace diverged`
      );
    }
    if (!identical) {
      process.exitCode = 3;
      if (parsed.bools.json || !process.stdout.isTTY) {
        process.stdout.write(canonicalJsonStringify(trace) + "\n");
      }
      return;
    }
  }

  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(canonicalJsonStringify(trace) + "\n");
  } else {
    printPrettyTrace(trace, undefined, traceOutPath);
  }

  if (trace.result.status === "trap") {
    process.exitCode = 2;
  }
}

// --- Entry Point ---

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    if (cmd === "help" && args[1]) printCommandHelp(args[1]);
    else printMainHelp();
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log(`spl v${CLI_VERSION} (AST interpreter)`);
    return;
  }

  const rest = args.slice(1);
  switch (cmd) {
    case "init":
      return cmdInit(rest);
    case "inspect":
      return cmdInspect(rest);
    case "check":
      return cmdCheck(rest);
    case "translate":
      return cmdTranslate(rest);
    case "run":
      return cmdRun(rest);
    case "replay":
      return cmdReplay(rest);
    default: {
      const known = ["init", "inspect", "check", "translate", "run", "replay"];
      const closest = known.map((k) => ({ k, d: levenshtein(cmd, k) })).sort((a, b) => a.d - b.d)[0];
      const hint = closest && closest.d <= 3 ? ` Did you mean '${closest.k}'?` : "";
      throw new Error(`Unknown command '${cmd}'.${hint} Run 'spl --help' to see available commands.`);
    }
  }
}

main().catch((err) => {
  console.error(`${c.red("Error:", true)} ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
