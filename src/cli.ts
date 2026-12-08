#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  CheckResult,
  CheckedFunction,
  CliCapabilityFlags,
  DependencyGrant,
  DependencySpec,
  EmbeddedWorkflowConfig,
  FileRefactorEdit,
  FsPermission,
  HostRuntime,
  JsToolHandler,
  LinkedProjectCheckResult,
  McpClientManager,
  McpToolHandler,
  PackageManifest,
  SignatureCatalog,
  SplCompileError,
  SplLockfile,
  SplType,
  TranspileTarget,
  WebMethod,
  auditAndLinkProject,
  auditProjectDependencies,
  buildCatalogFromCliFlags,
  buildPackageRefactorGraph,
  buildSplTarget,
  canonicalJsonParse,
  canonicalJsonStringify,
  canonicalTraceJson,
  canonicalTypeString,
  checkSource,
  collectSiblingImportsForTranslate,
  createEmptyCatalog,
  createOfficialOpenAiClient,
  createSplFileWithAi,
  describeCatalogCapabilities,
  findManifestInDir,
  findSidecarCatalogForSpl,
  formatAuditTree,
  formatMasterCapabilitiesSummary,
  generateSplPackageFromOpenApi,
  hasAnyCliCapabilityFlags,
  importPackageToDependencies,
  isCatalogEmpty,
  linkAndCheckSource,
  moveFunctionInPackage,
  packSplPackage,
  parseCatalogText,
  parseLockfile,
  parseOpenApiDocument,
  parsePackageManifestText,
  prepareAiRefactorContext,
  publishSplPackage,
  refactorFunctionWithAi,
  removeDependencyFromToml,
  renameSymbolInPackage,
  resolveManifestEntry,
  runProgram,
  serializeLockfile,
  translateProseToSpl,
  upsertDependencyGrantInToml,
  upsertDependencyInToml,
  validateCatalogWithinCeiling,
  validateRuntimeValue,
  wireImportedPackageIntoCatalogToml,
  writeGeneratedOpenApiPackage,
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
      `  ${c.cyan("translate")}  Translate a workflow .toml (or prose .txt / -) into verified .spl source`,
      `  ${c.cyan("create")}     Create a new verified .spl module directly from a CLI prompt (alias: gen)`,
      `  ${c.cyan("run")}        Run an app package (via [entry] in spl.toml), or directly interpret a .spl / .toml / prose file`,
      `  ${c.cyan("replay")}     Strictly verify a trace offline (--strict) or recover from a WAL`,
      `  ${c.cyan("inspect")}    Audit source SHA-256, catalog digest, capabilities, inputs, state, and functions`,
      `  ${c.cyan("check")}      Parse and statically type/capability-check an app package or .spl source file`,
      `  ${c.cyan("init")}       Scaffold a new SPL app package (default) or library package (--lib)`,
      "",
      c.bold("PACKAGE & BUILD COMMANDS"),
      `  ${c.cyan("import")}     Import an SPL package into ./dependencies/ (with source & capabilities SHA-256) or an OpenAPI spec`,
      `  ${c.cyan("add")}        Add a dependency (--path, --git, or registry version) to spl.toml & lock`,
      `  ${c.cyan("grant")}      Grant attenuated host capabilities to a dependency and verify audit`,
      `  ${c.cyan("remove")}     Remove a dependency from spl.toml and update spl.lock`,
      `  ${c.cyan("install")}    Fetch, cache, verify, and audit dependencies into spl.lock`,
      `  ${c.cyan("update")}     Re-resolve dependencies and refresh spl.lock`,
      `  ${c.cyan("audit")}      Display the statically verified capability tree of all dependencies`,
      `  ${c.cyan("pack")}       Bundle a package into a deterministic content-addressed .splpkg archive`,
      `  ${c.cyan("publish")}    Publish a .splpkg archive to a local or HTTP sparse registry`,
      `  ${c.cyan("build")}      Transpile an SPL file or package to TypeScript (--target ts) or Python (--target py)`,
      `  ${c.cyan("refactor")}   Refactor existing functions (AI CFG-constrained rewrite, deterministic rename & move)`,
      "",
      c.bold("QUICK EXAMPLES"),
      `  ${c.dim("# 1. Translate directly from a self-contained catalog.toml (prompt + inputs + output embedded)")}`,
      "  spl translate examples/security_review/catalog.toml",
      "",
      `  ${c.dim("# 2. Inspect required capabilities & inputs")}`,
      "  spl inspect examples/security_review/workflow.spl -c examples/security_review/catalog.toml",
      "",
      `  ${c.dim("# 3. Run directly from catalog.toml or .spl (embedded [workflow.inputs] loaded automatically)")}`,
      "  spl run examples/recipe/catalog.toml",
      "  spl run examples/security_review/catalog.toml --mount workspace=. --mount output=./out --trace-out trace.json",
      "",
      `  ${c.dim("# 4. Verify deterministic replay offline (0 API calls)")}`,
      "  spl replay examples/security_review/workflow.spl -c examples/security_review/catalog.toml --trace trace.json --strict",
      "",
      `Run ${c.cyan("spl <command> --help")} for detailed options on any command.`,
    ].join("\n")
  );
}

function printCommandHelp(cmd: string): void {
  const helps: Record<string, string[]> = {
    translate: [
      `${c.bold("spl translate")} [catalog.toml|prose.txt|-] [options]`,
      "",
      "Translate a self-contained workflow TOML, a per-file sidecar TOML (e.g. src/fetcher.toml), [[workflows]], or prose into verified SPL v5 source via OpenAI Lark CFG.",
      "Sidecar TOMLs auto-discover the nearest parent spl.toml/catalog.toml ceiling and default output to <stem>.spl.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Master Signature Catalog / manifest TOML (auto-discovered for sidecar .toml)",
      "  -m, --model <id>           OpenAI model ID (default: workflow.model, $SPL_MODEL, catalog default, or gpt-6-luna)",
      "  -o, --out <file.spl>       Output .spl path (overrides workflow.output; sidecar .toml defaults to <stem>.spl)",
      "      --max-attempts <n>     Max check-repair attempts (default: workflow.max_attempts or 3)",
      "      --temperature <n>      Explicit temperature (omitted by default for reasoning models)",
      "      --no-stream            Disable live colorized streaming of generated SPL code",
      "  -q, --quiet                Suppress progress logs and streamed preview on stderr",
      "      --json                 Print machine-readable check summary JSON",
      "",
      c.bold("EXAMPLES"),
      "  spl translate examples/recipe/catalog.toml",
      "  spl translate workflow.txt -c catalog.toml -m gpt-6-luna -o workflow.spl",
    ],
    create: [
      `${c.bold("spl create")} <out.spl> "<prompt>" [options]`,
      `${c.bold("spl gen")}    <out.spl> "<prompt>" [options]`,
      "",
      "Create a brand-new verified SPL v5 module purely from the CLI — no hand-authored .toml or .txt required.",
      "Defaults to a pure module (0 capabilities) unless capability flags, an existing <stem>.toml sidecar, or --inherit-catalog is provided.",
      "All requested capabilities are validated against the parent catalog.toml ceiling before calling the LLM.",
      "",
      c.bold("OPTIONS"),
      "  -p, --prompt <text|->         Inline prompt (or '-' for stdin; alternative to positional prompt)",
      "  -c, --catalog <file>          Parent master catalog.toml / spl.toml (auto-discovered walking up)",
      "  -m, --model <id>              Translator OpenAI model ID (default: $SPL_MODEL, catalog default, or gpt-6-luna)",
      "      --allow-model <p>[=id]    Grant model.ask profile to generated code (repeatable)",
      "      --decision <p>[=id]       Grant model.decide profile to generated code (repeatable)",
      "      --fs <root>[=read|rw|..]  Grant virtual FS root permission (repeatable, e.g. --fs workspace=read)",
      "      --web-search              Grant web.search capability",
      "      --web-fetch               Grant web.fetch (inherits parent domains/methods)",
      "      --web-fetch-domain <dom>  Grant web.fetch domain (repeatable or comma-separated)",
      "      --web-fetch-method <M>    Grant web.fetch HTTP method (repeatable or comma-separated; default GET)",
      "      --env <VAR>               Grant environment variable access (repeatable or comma-separated)",
      "      --shell <profile>         Grant shell profile declared in parent catalog.toml (repeatable)",
      "      --tool <name>             Grant host JS tool declared in parent catalog.toml (repeatable)",
      "      --mcp <server>.<tool>     Grant MCP tool declared in parent catalog.toml (repeatable)",
      "      --inherit-catalog         Allow all capabilities from parent catalog.toml (no sidecar written)",
      "      --save-toml               Save <stem>.toml sidecar including [workflow].prompt",
      "      --no-sidecar              Do not write a <stem>.toml sidecar even when capability flags are passed",
      "      --lib                     Export functions with 'pub' (auto-enabled inside library packages)",
      "      --force                   Overwrite existing <out.spl> file",
      "      --dry-run                 Generate and verify without writing files to disk",
      "      --max-attempts <n>        Max compile-repair attempts (default: 3)",
      "      --temperature <n>         Explicit translator temperature",
      "      --no-stream               Disable live colorized streaming",
      "      --json                    Print machine-readable summary JSON",
      "  -q, --quiet                   Suppress progress output on stderr",
      "",
      c.bold("EXAMPLES"),
      '  spl create src/primes.spl "Generate list of primes up to given number"',
      '  spl create src/fetcher.spl "Fetch GitHub repo metadata" --web-fetch-domain api.github.com',
      '  spl gen src/summary.spl "Summarize file" --allow-model default --fs workspace=read --save-toml',
    ],
    refactor: [
      `${c.bold("spl refactor")} <file.spl> --fn <name> "<instruction>" [options]`,
      `${c.bold("spl refactor rename")} <file.spl> <old_name> <new_name> [options]`,
      `${c.bold("spl refactor move")} <src.spl> --fn <name> --to <dst.spl> [options]`,
      "",
      "Refactor existing SPL functions safely using a host-side Symbol/Call/Capability Graph:",
      "  • AI mode: slices minimal graph context, emits plain SPL via fn_refactor Lark CFG,",
      "    splices by AST span, and verifies typechecking + signature + capability invariants.",
      "  • rename: deterministically renames a fn or type and updates all callers & `use self::...`.",
      "  • move: deterministically moves a fn to a sibling module, rewrites imports, and verifies sidecar/ceiling capabilities.",
      "",
      c.bold("OPTIONS"),
      "  -f, --fn <name>              Target function name (AI mode & move)",
      "      --to <dst.spl>           Destination module file (move)",
      "  -c, --catalog <file>         Master manifest / catalog TOML (auto-discovered walking up)",
      "  -m, --model <id>             OpenAI model ID for AI refactor (default: $SPL_MODEL, catalog default, or gpt-6-luna)",
      "      --allow-signature-change Allow AI refactor to change target fn signature (default: preserve)",
      "      --allow-new-capabilities Allow AI refactor to use capabilities not previously used by target fn",
      "      --max-attempts <n>       Max compile/invariant repair attempts (default: 3)",
      "      --temperature <n>        Explicit temperature for AI refactor",
      "      --no-stream              Disable live streaming of refactored SPL code",
      "      --dry-run                Preview unified diff & capability report without modifying files",
      "      --json                   Print machine-readable refactor summary JSON",
      "  -q, --quiet                  Suppress progress output on stderr",
      "",
      c.bold("EXAMPLES"),
      '  spl refactor src/my_fetcher.spl --fn fetch_repo "add try? fallback and trim output"',
      "  spl refactor rename src/my_fetcher.spl fetch_repo get_repo --dry-run",
      "  spl refactor move src/my_fetcher.spl --fn parse_url --to src/urls.spl",
    ],
    run: [
      `${c.bold("spl run")} [app_dir|spl.toml|module.spl|prose.txt|-] [catalog.toml] [options]`,
      "",
      "Run an SPL app package (using [entry] in spl.toml / catalog.toml; defaults to current directory when omitted), or directly interpret a .spl / .toml / prose file.",
      "For named modules without a 0-arg main() or [entry].fn, opens an interactive menu to pick a function and enter arguments, unless `--fn <name>` is given.",
      "Embedded `[entry.inputs]` / `[workflow.inputs]` act as defaults and can be overridden via `-i`, `--input-json`, `--arg`, or interactively.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses 2nd positional .toml, input .toml, or ./catalog.toml)",
      "  -f, --fn <name>            Call a specific module function directly (skips interactive function menu)",
      "  -i, --inputs <file.json>   Input / argument values JSON file (alias: --input)",
      "      --input-json <json>    Inline JSON object for inputs / function arguments",
      "      --arg <key=value>      Pass individual typed input or function arg (repeatable; supports JSON & @file)",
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
      `${c.bold("spl inspect")} [app_dir|spl.toml|file.spl] [options]`,
      "",
      "Audit source SHA-256, catalog digest, capabilities, inputs, durable state, and functions (defaults to [entry].file in ./spl.toml).",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./spl.toml or ./catalog.toml)",
      "      --json                 Output inspection report as JSON",
    ],
    check: [
      `${c.bold("spl check")} [app_dir|spl.toml|source.spl|-] [options]`,
      "",
      "Parse and statically type/capability-check an app package (via [entry]) or .spl source file without executing.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses ./spl.toml or ./catalog.toml)",
      "  -q, --quiet                Suppress status message on stderr",
    ],
    init: [
      `${c.bold("spl init")} [directory] [options]`,
      "",
      "Scaffold a new SPL v5 app package (default: spl.toml with kind = \"app\", [entry], upper-cap defaults + src/main.spl) or a reusable library package (--lib).",
      "",
      c.bold("OPTIONS"),
      "      --app                  Scaffold an app package (default)",
      "      --empty                Scaffold an app package with empty src/ (no starter src/main.spl)",
      "      --lib                  Scaffold a reusable SPL library package (spl.toml with kind = \"lib\", [exports] + src/<pkg>.spl)",
      "  -n, --name <pkg>           Package name (default: directory name)",
      "      --force                Overwrite existing files if present",
    ],
    import: [
      `${c.bold("spl import")} <pkg-dir|pkg.splpkg|--git url | openapi.yml|openapi.json|url> [options]`,
      "",
      "Import an SPL package into ./dependencies/<name>/ (auto-discovered without editing catalog.toml), verifying capabilities against the host ceiling and pinning source_sha256 + capabilities_sha256.",
      "Also supports generating a typed SPL package from an OpenAPI 3.0 YAML/JSON specification.",
      "",
      c.bold("OPTIONS"),
      "  -n, --name <pkg>                 Override imported package name",
      "      --git <url>                  Import an SPL package from a Git repository",
      "      --tag <tag>                  Git tag to pin",
      "      --rev <commit>               Git commit SHA to pin",
      "      --branch <branch>            Git branch to track",
      "      --source-sha256 <hash>       Verify expected source_sha256 before copying into dependencies/",
      "      --capabilities-sha256 <hash> Verify expected capabilities_sha256 before copying into dependencies/",
      "  -c, --catalog <file>             Host catalog.toml (auto-discovered walking up from cwd)",
      "  -o, --out <dir>                  Output directory (OpenAPI mode only; default: ./packages/<pkg>)",
      "      --base-url <url>             Override OpenAPI default server base URL",
      "      --no-add                     OpenAPI mode: generate without modifying catalog.toml",
      "      --json                       Print machine-readable summary JSON",
      "  -q, --quiet                      Suppress status output",
      "",
      c.bold("EXAMPLES"),
      "  spl import ../package_to_import",
      "  spl import ./math_lib-0.1.0.splpkg --source-sha256 <sha256> --capabilities-sha256 <sha256>",
      "  spl import ./sabre-flightsearch-v1.yml --name sabre_flight_search",
    ],
    add: [
      `${c.bold("spl add")} <name[@version]> [options]`,
      "",
      "Add a dependency to spl.toml (defaults to pure — 0 capabilities) and update spl.lock.",
      "",
      c.bold("OPTIONS"),
      "      --path <dir>           Add a local path dependency",
      "      --git <url>            Add a Git repository dependency",
      "      --tag <tag>            Git tag to pin",
      "      --rev <commit>         Git commit SHA to pin",
      "      --branch <branch>      Git branch to track",
      "      --registry <dir|url>   Sparse registry directory or HTTP URL",
      "  -c, --manifest <file>      Path to spl.toml (default: ./spl.toml)",
    ],
    grant: [
      `${c.bold("spl grant")} <dep> [options]`,
      "",
      "Grant attenuated host capabilities to a dependency in spl.toml / catalog.toml and verify with spl audit.",
      "",
      c.bold("OPTIONS"),
      "      --from-manifest            Grant capabilities declared in the dependency's own manifest",
      "      --model <dep>[=<host>]     Grant model profile (repeatable, e.g. --model default=default)",
      "      --decision <dep>[=<host>]  Grant decision profile (repeatable)",
      "      --fs <root>[=<read|rw>]    Grant fs root permission (repeatable, e.g. --fs workspace=read)",
      "      --web-search               Grant web.search capability",
      "      --web-fetch-domain <dom>   Grant web.fetch domain (repeatable or comma-separated)",
      "      --web-fetch-method <M>     Grant web.fetch HTTP method (repeatable or comma-separated)",
      "      --env <VAR>                Grant environment variable access (repeatable or comma-separated)",
      "      --shell <dep>[=<host>]     Grant shell profile (repeatable)",
      "      --tool <name>              Grant host JS tool (repeatable)",
      "      --mcp <server>.<tool>      Grant MCP tool (repeatable)",
      "      --replace                  Replace existing grants for <dep> instead of merging",
      "  -c, --manifest <file>          Path to spl.toml / catalog.toml",
      "      --registry <dir|url>       Sparse registry URL or directory",
    ],
    remove: [
      `${c.bold("spl remove")} <name> [options]`,
      "",
      "Remove a dependency (and its capability grants) from spl.toml and update spl.lock.",
      "",
      c.bold("OPTIONS"),
      "  -c, --manifest <file>      Path to spl.toml (default: ./spl.toml)",
      "      --registry <dir|url>   Sparse registry for remaining dependencies",
    ],
    install: [
      `${c.bold("spl install")} [options]`,
      "",
      "Fetch, cache (~/.spl/cache), statically audit capabilities, and lock all dependencies declared in spl.toml.",
      "",
      c.bold("OPTIONS"),
      "      --frozen               Require existing spl.lock and fail on any integrity mismatch",
      "      --registry <dir|url>   Sparse registry directory or HTTP URL",
      "  -c, --manifest <file>      Path to spl.toml (default: ./spl.toml)",
    ],
    update: [
      `${c.bold("spl update")} [name] [options]`,
      "",
      "Re-resolve dependencies, audit capabilities, and rewrite spl.lock.",
      "",
      c.bold("OPTIONS"),
      "      --registry <dir|url>   Sparse registry directory or HTTP URL",
      "  -c, --manifest <file>      Path to spl.toml (default: ./spl.toml)",
    ],
    audit: [
      `${c.bold("spl audit")} [entry.spl|dir|spl.toml] [options]`,
      "",
      "Statically verify capability attenuation across every dependency, scan per-file capability sidecars & 'use self::' siblings, and print the computed merged master capabilities.",
      "",
      c.bold("OPTIONS"),
      "  -c, --manifest <file>      Path to spl.toml / catalog.toml",
      "      --registry <dir|url>   Sparse registry directory or HTTP URL",
      "      --json                 Print audit report as JSON",
    ],
    pack: [
      `${c.bold("spl pack")} [dir] [options]`,
      "",
      "Pack an SPL package into a deterministic gzipped .splpkg archive.",
      "",
      c.bold("OPTIONS"),
      "  -o, --out <file.splpkg>    Output archive path (default: ./dist/<name>-<version>.splpkg)",
    ],
    publish: [
      `${c.bold("spl publish")} [dir] --registry <dir|url>`,
      "",
      "Pack and publish an SPL package to a local directory or HTTP sparse registry.",
      "",
      c.bold("OPTIONS"),
      "      --registry <dir|url>   Target registry directory or HTTP URL (or $SPL_REGISTRY)",
    ],
    build: [
      `${c.bold("spl build")} <file.spl|dir|spl.toml> --target <ts|py> [options]`,
      "",
      "Transpile an SPL module or package (with linked dependencies) into standalone TypeScript or Python.",
      "",
      c.bold("OPTIONS"),
      "  -t, --target <ts|py>       Target language: ts (TypeScript) or py (Python)",
      "  -o, --out <dir>            Output directory (default: ./dist/<target>)",
      "      --registry <dir|url>   Sparse registry for resolving dependencies",
    ],
  };

  const lines = helps[cmd];
  if (lines) console.log(lines.join("\n"));
  else printMainHelp();
}

// --- Helpers ---

function findNearestManifest(startDir: string): string | undefined {
  let cur = path.resolve(startDir);
  while (true) {
    const found = findManifestInDir(cur);
    if (found) return found;
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function resolveCatalog(
  flagPath: string | undefined,
  quiet: boolean,
  targetFilePath?: string
): {
  catalog: ReturnType<typeof createEmptyCatalog>;
  workflow?: EmbeddedWorkflowConfig;
  manifest?: PackageManifest;
  pathUsed?: string;
} {
  if (flagPath) {
    if (!fs.existsSync(flagPath)) {
      throw new Error(`Catalog/manifest file not found: '${flagPath}'`);
    }
    const manifest = parsePackageManifestText(fs.readFileSync(flagPath, "utf8"), flagPath);
    return {
      catalog: manifest.catalog,
      workflow: manifest.workflow,
      manifest,
      pathUsed: flagPath,
    };
  }

  // 1. Prefer manifest nearest to the target .spl file (walking up parent dirs like Cargo)
  if (targetFilePath && targetFilePath !== "-") {
    const targetDir = fs.existsSync(targetFilePath) && fs.statSync(targetFilePath).isDirectory()
      ? path.resolve(targetFilePath)
      : path.dirname(path.resolve(targetFilePath));
    const nearTarget = findNearestManifest(targetDir);
    if (nearTarget) {
      if (!quiet) console.error(c.dim(`Using manifest: ${formatDisplayPath(nearTarget)}`, true));
      const manifest = parsePackageManifestText(fs.readFileSync(nearTarget, "utf8"), nearTarget);
      return {
        catalog: manifest.catalog,
        workflow: manifest.workflow,
        manifest,
        pathUsed: nearTarget,
      };
    }
  }

  // 2. Fallback to nearest manifest walking up from current working directory
  const inCwd = findNearestManifest(process.cwd());
  if (inCwd) {
    if (!quiet) console.error(c.dim(`Using manifest: ${formatDisplayPath(inCwd)}`, true));
    const manifest = parsePackageManifestText(fs.readFileSync(inCwd, "utf8"), inCwd);
    return {
      catalog: manifest.catalog,
      workflow: manifest.workflow,
      manifest,
      pathUsed: inCwd,
    };
  }
  return { catalog: createEmptyCatalog() };
}

function loadExistingLockfile(projectDir: string): SplLockfile | undefined {
  const lockPath = path.join(projectDir, "spl.lock");
  if (!fs.existsSync(lockPath)) return undefined;
  return parseLockfile(fs.readFileSync(lockPath, "utf8"));
}

async function checkSourceWithManifest(
  source: string,
  catalog: SignatureCatalog,
  manifest?: PackageManifest,
  manifestPath?: string,
  registry?: string,
  entryFilePath?: string
): Promise<{
  checkedRes: CheckResult;
  effectiveCatalog: SignatureCatalog;
  linked?: LinkedProjectCheckResult;
  lockSha256?: string;
}> {
  const realEntryPath = entryFilePath && entryFilePath !== "-" ? path.resolve(entryFilePath) : undefined;
  const projectDir = manifestPath
    ? path.dirname(path.resolve(manifestPath))
    : realEntryPath
      ? path.dirname(realEntryPath)
      : undefined;

  if (projectDir) {
    const effectiveManifest: PackageManifest = manifest ?? {
      exports: { modules: [] },
      dependencies: {},
      catalog,
    };
    const existingLock = loadExistingLockfile(projectDir);
    const linked = await auditAndLinkProject(source, projectDir, effectiveManifest, {
      registry,
      existingLock,
      entryFilePath: realEntryPath,
      manifestPath,
    });
    const hasDeps = linked.audit.directDeps.length > 0;
    return {
      checkedRes: linked,
      effectiveCatalog: linked.mergedCatalog,
      linked,
      lockSha256: hasDeps ? linked.audit.lockSha256 : undefined,
    };
  }
  return { checkedRes: checkSource(source, catalog), effectiveCatalog: catalog };
}

function resolveRelativeToConfig(targetPath: string, configFilePath?: string): string {
  if (path.isAbsolute(targetPath) || !configFilePath) {
    return targetPath;
  }
  return path.resolve(path.dirname(path.resolve(configFilePath)), targetPath);
}

function formatDisplayPath(filePath: string): string {
  const rel = path.relative(process.cwd(), path.resolve(filePath));
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return filePath;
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
  return flagModel ?? process.env.SPL_MODEL ?? catalog.models.default?.model ?? "gpt-6-luna";
}

function resolveAtFilePath(rawRef: string, baseDirs: string[]): string {
  let cleaned = rawRef.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    cleaned = cleaned.slice(1, -1);
  }
  if (!cleaned) {
    throw new Error("Expected file path after '@' prefix");
  }
  const direct = path.resolve(cleaned);
  if (fs.existsSync(direct)) return direct;
  for (const dir of baseDirs) {
    const candidate = path.resolve(dir, cleaned);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`File not found for '@${cleaned}'`);
}

function coerceRawStringForType(rawVal: string, declaredType: SplType | undefined, fromFile: boolean): unknown {
  if (!declaredType) {
    try {
      return canonicalJsonParse(rawVal);
    } catch {
      return rawVal;
    }
  }
  const trimmed = rawVal.trim();
  if (declaredType.kind === "nullable" && trimmed === "null") return null;
  const t = declaredType.kind === "nullable" ? declaredType.inner : declaredType;

  if (t.kind === "string" || t.kind === "str_union") {
    if (!fromFile && rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      try {
        const parsed = canonicalJsonParse(rawVal);
        if (typeof parsed === "string") return parsed;
      } catch {
        // Fall back to literal plain text
      }
    }
    return rawVal;
  }
  if (t.kind === "bool") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    throw new Error(`Expected 'true' or 'false', got '${trimmed}'`);
  }
  if (t.kind === "int") {
    if (!/^-?\d+$/.test(trimmed)) throw new Error(`Expected integer, got '${trimmed}'`);
    return BigInt(trimmed);
  }
  if (t.kind === "float") {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) throw new Error(`Expected finite float, got '${trimmed}'`);
    return n;
  }
  if (t.kind === "json") {
    try {
      return canonicalJsonParse(trimmed);
    } catch {
      return rawVal;
    }
  }
  // list, map, record, error, null
  return canonicalJsonParse(trimmed);
}

/**
 * Parse a CLI or interactive argument value according to its declared SPL type.
 * Supports:
 *  - `@<path>` prefix to load plain text (for string/json) or JSON (for structured/typed values) from a file
 *  - `@@...` escape for a literal string starting with `@`
 *  - JSON literals or plain text for strings/primitives
 */
function coerceCliArg(rawVal: string, declaredType?: SplType, baseDirs: string[] = []): unknown {
  if (rawVal.startsWith("@@")) {
    return coerceRawStringForType(rawVal.slice(1), declaredType, false);
  }
  if (rawVal.startsWith("@") && rawVal.length > 1) {
    const resolved = resolveAtFilePath(rawVal.slice(1), baseDirs);
    const content = fs.readFileSync(resolved, "utf8");
    return coerceRawStringForType(content, declaredType, true);
  }
  return coerceRawStringForType(rawVal, declaredType, false);
}

function formatFnSignature(fn: CheckedFunction): string {
  const prefix = fn.isAsync ? "async " : "";
  const params = fn.params.map((p) => `${p.name}: ${canonicalTypeString(p.type)}`).join(", ");
  return `${prefix}${fn.name}(${params}) -> ${canonicalTypeString(fn.retType)}`;
}

function formatDefaultPreview(val: unknown): string {
  try {
    const s = canonicalJsonStringify(val);
    return s.length > 48 ? `${s.slice(0, 45)}...` : s;
  } catch {
    return String(val);
  }
}

async function promptModuleInvocation(opts: {
  moduleName?: string;
  fileLabel: string;
  functions: CheckedFunction[];
  explicitFnName?: string;
  explicitArgs: Record<string, unknown>;
  defaultArgs: Record<string, unknown>;
  baseDirs: string[];
}): Promise<{ fn: CheckedFunction; args: Record<string, unknown> } | null> {
  const { moduleName, fileLabel, functions, explicitFnName, explicitArgs, defaultArgs, baseDirs } = opts;

  // Check if we can resolve everything without opening readline at all
  if (explicitFnName) {
    const chosen = functions.find((f) => f.name === explicitFnName);
    if (!chosen) {
      const avail = functions.map((f) => f.name).join(", ");
      throw new Error(`Function '${explicitFnName}' not found (available: ${avail})`);
    }
    const merged: Record<string, unknown> = {};
    const missingParams: CheckedFunction["params"] = [];
    for (const p of chosen.params) {
      if (Object.prototype.hasOwnProperty.call(explicitArgs, p.name)) {
        merged[p.name] = explicitArgs[p.name];
      } else if (Object.prototype.hasOwnProperty.call(defaultArgs, p.name)) {
        merged[p.name] = defaultArgs[p.name];
      } else {
        missingParams.push(p);
      }
    }
    if (missingParams.length === 0) {
      return { fn: chosen, args: merged };
    }
    if (!process.stdin.isTTY) {
      const list = missingParams.map((m) => `  - ${m.name}: ${canonicalTypeString(m.type)}`).join("\n");
      const hint = missingParams.map((m) => `--arg ${m.name}=...`).join(" ");
      throw new Error(
        `Missing required argument(s) for ${chosen.name}:\n${list}\n\nProvide them via --inputs <file.json> or:\n  spl run ${fileLabel} --fn ${chosen.name} ${hint}`
      );
    }
  }

  const isInteractiveTty = Boolean(process.stdin.isTTY);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: isInteractiveTty,
  });

  // For piped/non-TTY stdin, buffer all incoming lines so fast EOF never drops queued answers
  const queuedLines: string[] = [];
  let stdinClosed = false;
  let lineWaiter: ((line: string | null) => void) | null = null;
  if (!isInteractiveTty) {
    rl.on("line", (line) => {
      if (lineWaiter) {
        const w = lineWaiter;
        lineWaiter = null;
        w(line);
      } else {
        queuedLines.push(line);
      }
    });
    rl.on("close", () => {
      stdinClosed = true;
      if (lineWaiter) {
        const w = lineWaiter;
        lineWaiter = null;
        w(null);
      }
    });
  }

  const askLine = async (promptText: string): Promise<string | null> => {
    if (isInteractiveTty) {
      try {
        return await rl.question(promptText);
      } catch {
        return null;
      }
    }
    process.stderr.write(promptText);
    if (queuedLines.length > 0) {
      return queuedLines.shift()!;
    }
    if (stdinClosed) {
      return null;
    }
    return new Promise<string | null>((resolve) => {
      lineWaiter = resolve;
    });
  };

  try {
    let chosen: CheckedFunction | undefined;
    if (explicitFnName) {
      chosen = functions.find((f) => f.name === explicitFnName);
    } else {
      const header = moduleName ? `Module ${c.bold(moduleName, true)}` : c.bold("SPL v5 Module", true);
      process.stderr.write(`\n${header} ${c.dim(`(${fileLabel})`, true)}\n`);
      process.stderr.write(`${c.bold("Select a function to call:", true)}\n`);
      functions.forEach((fn, idx) => {
        process.stderr.write(`  ${c.cyan(String(idx + 1), true)}. ${formatFnSignature(fn)}\n`);
      });

      while (!chosen) {
        const rangeLabel = functions.length === 1 ? "1" : `1-${functions.length}`;
        const rawChoice = await askLine(
          `${c.bold("Function", true)} ${c.dim(`[${rangeLabel}, name, default 1, or q to quit]`, true)}: `
        );
        if (rawChoice === null) return null;
        const trimmed = rawChoice.trim();
        if (trimmed === "") {
          chosen = functions[0];
          break;
        }
        if (trimmed.toLowerCase() === "q" || trimmed.toLowerCase() === "quit" || trimmed.toLowerCase() === "exit") {
          return null;
        }
        if (/^\d+$/.test(trimmed)) {
          const idx = Number(trimmed) - 1;
          if (idx >= 0 && idx < functions.length) {
            chosen = functions[idx];
            break;
          }
        }
        const byName = functions.find((f) => f.name === trimmed);
        if (byName) {
          chosen = byName;
          break;
        }
        process.stderr.write(
          `${c.red("Invalid selection.", true)} Enter a number (${rangeLabel}), function name, or 'q' to quit.\n`
        );
      }
    }

    if (!chosen) return null;

    const finalArgs: Record<string, unknown> = {};
    const paramsToAsk = chosen.params.filter((p) => !Object.prototype.hasOwnProperty.call(explicitArgs, p.name));
    for (const p of chosen.params) {
      if (Object.prototype.hasOwnProperty.call(explicitArgs, p.name)) {
        finalArgs[p.name] = explicitArgs[p.name];
      }
    }

    if (paramsToAsk.length > 0) {
      process.stderr.write(
        `\n${c.bold(`Arguments for ${chosen.name}`, true)} ${c.dim("(enter JSON, plain text, or @<file>):", true)}\n`
      );
      for (const p of paramsToAsk) {
        const hasDefault = Object.prototype.hasOwnProperty.call(defaultArgs, p.name);
        const defaultVal = hasDefault ? defaultArgs[p.name] : undefined;
        const typeLabel = canonicalTypeString(p.type);
        const hintParts: string[] = [];
        if (hasDefault) {
          hintParts.push(`default: ${formatDefaultPreview(defaultVal)}`);
        } else if (p.type.kind === "nullable") {
          hintParts.push("default: null");
        }
        const hintStr = hintParts.length > 0 ? ` ${c.dim(`[${hintParts.join(", ")}]`, true)}` : "";

        while (true) {
          const rawAnswer = await askLine(`  ${c.cyan(p.name, true)} ${c.dim(`(${typeLabel})`, true)}${hintStr}: `);
          if (rawAnswer === null) {
            throw new Error(`Input aborted before providing argument '${p.name}'`);
          }
          if (rawAnswer === "" && hasDefault) {
            const vRes = validateRuntimeValue(defaultVal, p.type, p.name);
            if (vRes.ok) {
              finalArgs[p.name] = vRes.value;
              break;
            }
            process.stderr.write(`  ${c.red("Default invalid:", true)} ${vRes.message}\n`);
            continue;
          }
          if (rawAnswer === "" && p.type.kind === "nullable") {
            finalArgs[p.name] = null;
            break;
          }
          try {
            const parsedVal = coerceCliArg(rawAnswer, p.type, baseDirs);
            const vRes = validateRuntimeValue(parsedVal, p.type, p.name);
            if (!vRes.ok) {
              throw new Error(vRes.message);
            }
            finalArgs[p.name] = vRes.value;
            break;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`  ${c.red("Invalid value:", true)} ${msg}\n`);
            if (!process.stdin.isTTY) {
              throw new Error(`Invalid argument '${p.name}': ${msg}`);
            }
          }
        }
      }
      process.stderr.write("\n");
    }

    return { fn: chosen, args: finalArgs };
  } finally {
    rl.close();
  }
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
    { name: "app", takesValue: false },
    { name: "empty", aliases: ["multi", "package"], takesValue: false },
    { name: "lib", aliases: ["library"], takesValue: false },
    { name: "name", short: "n", takesValue: true },
    { name: "force", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("init");
    return;
  }
  const targetDir = path.resolve(parsed.positionals[0] ?? ".");
  fs.mkdirSync(targetDir, { recursive: true });

  const rawName = parsed.values.name ?? path.basename(targetDir);
  const pkgName = rawName.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "my_app";
  const manifestPath = path.join(targetDir, "catalog.toml");

  if (parsed.bools.lib) {
    const modRel = `src/${pkgName}.spl`;
    const modPath = path.join(targetDir, modRel);

    if (!parsed.bools.force && (fs.existsSync(manifestPath) || fs.existsSync(modPath))) {
      throw new Error(`catalog.toml or ${modRel} already exists in '${targetDir}'. Use --force to overwrite.`);
    }

    const libToml = [
      "[package]",
      `name = ${JSON.stringify(pkgName)}`,
      'version = "0.1.0"',
      'kind = "lib"',
      'spl_version = "5"',
      'description = "Reusable SPL v5 library package"',
      "",
      "[exports]",
      `modules = [${JSON.stringify(modRel)}]`,
      "",
    ].join("\n");

    const starterMod = [
      `module ${pkgName};`,
      "",
      "pub fn double(x: Int) -> Int {",
      "  return x * 2;",
      "}",
      "",
    ].join("\n");

    fs.mkdirSync(path.dirname(modPath), { recursive: true });
    fs.writeFileSync(manifestPath, libToml, "utf8");
    fs.writeFileSync(modPath, starterMod, "utf8");

    const displayManifest = formatDisplayPath(manifestPath);
    const displayMod = formatDisplayPath(modPath);
    console.log(`${c.green("✓")} Created library package ${c.cyan(pkgName)} ${c.dim('(kind = "lib")')}`);
    console.log(`  ${c.dim("•")} ${c.cyan(displayManifest)}`);
    console.log(`  ${c.dim("•")} ${c.cyan(displayMod)}`);
    console.log("");
    console.log("Next steps:");
    console.log(`  1. spl check ${displayMod}`);
    console.log(`  2. spl add ${pkgName} --path ${formatDisplayPath(targetDir)}   # from an app package`);
    return;
  }

  // Default (or --app / --empty): scaffold an SPL app package with [entry] + upper-cap defaults
  const srcDir = path.join(targetDir, "src");
  const entryRel = "src/main.spl";
  const entryPath = path.join(targetDir, entryRel);

  if (!parsed.bools.force && (fs.existsSync(manifestPath) || (!parsed.bools.empty && fs.existsSync(entryPath)))) {
    throw new Error(`catalog.toml or ${entryRel} already exists in '${targetDir}'. Use --force to overwrite.`);
  }

  const appToml = [
    "# SPL v5 App Package Manifest & Master Capability Ceiling (upper cap).",
    "# Per-file sidecar TOMLs (e.g. src/fetcher.toml, src/main.toml) declare only the",
    "# capabilities each file needs and are validated strictly against this ceiling.",
    "",
    "[package]",
    `name = ${JSON.stringify(pkgName)}`,
    'version = "0.1.0"',
    'kind = "app"',
    'spl_version = "5"',
    "",
    "[entry]",
    `file = ${JSON.stringify(entryRel)}`,
    "",
    "[models]",
    'default = "gpt-6-luna"',
    'fast = "gpt-6-luna"',
    "",
    "[decisions]",
    'classifier_default = "gpt-6-luna"',
    "",
    "[fs]",
    'workspace = "read"',
    'output = "readwrite"',
    "",
    "[web.search]",
    "enabled = true",
    "max_results_cap = 5",
    "",
    "[web.fetch]",
    'domains = ["*"]',
    'methods = ["GET", "HEAD"]',
    "",
  ].join("\n");

  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(manifestPath, appToml, "utf8");

  if (!parsed.bools.empty) {
    const starterMain = [
      "module main;",
      "",
      "pub fn main() -> Str {",
      `  return "Hello from ${pkgName}!";`,
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(entryPath, starterMain, "utf8");
  }

  const displayManifest = formatDisplayPath(manifestPath);
  const displaySrc = formatDisplayPath(srcDir);
  const displayEntry = formatDisplayPath(entryPath);
  console.log(`${c.green("✓")} Created app package ${c.cyan(pkgName)} ${c.dim('(kind = "app")')}`);
  console.log(`  ${c.dim("•")} ${c.cyan(displayManifest)} ${c.dim("([entry] + master capability ceiling)")}`);
  if (!parsed.bools.empty) {
    console.log(`  ${c.dim("•")} ${c.cyan(displayEntry)}`);
  } else {
    console.log(`  ${c.dim("•")} ${c.cyan(displaySrc + "/")}`);
  }
  console.log("");
  console.log("Next steps:");
  if (!parsed.bools.empty) {
    console.log(`  1. spl run ${formatDisplayPath(targetDir)}        # runs [entry] (${entryRel})`);
    console.log(`  2. Add sibling modules in ${displaySrc}/ (e.g. fetcher.toml -> spl translate ${displaySrc}/fetcher.toml)`);
    console.log(`  3. spl check  |  spl audit  |  spl build --target ts`);
  } else {
    console.log(`  1. Add sidecar module TOMLs in ${displaySrc}/ (e.g. ${displaySrc}/fetcher.toml) and run: spl translate ${displaySrc}/fetcher.toml`);
    console.log(`  2. Write or translate ${displayEntry}`);
    console.log(`  3. spl run  |  spl check  |  spl audit`);
  }
}

function resolveFileOrAppEntryTarget(
  rawTarget: string | undefined,
  catalogFlag: string | undefined,
  quiet: boolean
): {
  srcPath: string;
  catalog: SignatureCatalog;
  manifest?: PackageManifest;
  manifestPath?: string;
} | null {
  let manifestPath: string | undefined;
  if (!rawTarget) {
    manifestPath = catalogFlag ? path.resolve(catalogFlag) : findNearestManifest(process.cwd());
    if (!manifestPath) return null;
  } else if (rawTarget !== "-" && fs.existsSync(rawTarget) && fs.statSync(rawTarget).isDirectory()) {
    manifestPath = findNearestManifest(path.resolve(rawTarget));
    if (!manifestPath) {
      throw new Error(`No catalog.toml found in '${rawTarget}'`);
    }
  } else if (rawTarget.toLowerCase().endsWith(".toml")) {
    manifestPath = path.resolve(rawTarget);
  }

  if (manifestPath) {
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Manifest file not found: '${manifestPath}'`);
    }
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const entry = resolveManifestEntry(manifest, manifestPath);
    if (!entry.filePath) {
      const pkgLabel = manifest.package?.name ?? path.basename(path.dirname(manifestPath));
      if (manifest.kind === "lib") {
        throw new Error(
          `Package '${pkgLabel}' is a library package (kind = "lib") with no [entry]. Pass a specific module file (e.g. '${manifest.exports.modules[0] ?? `src/${pkgLabel}.spl`}').`
        );
      }
      throw new Error(
        `Manifest '${formatDisplayPath(manifestPath)}' has no [entry] table (add '[entry]\\nfile = "src/main.spl"').`
      );
    }
    if (!fs.existsSync(entry.filePath)) {
      throw new Error(`Entry file '${formatDisplayPath(entry.filePath)}' declared in '${formatDisplayPath(manifestPath)}' not found.`);
    }
    return {
      srcPath: entry.filePath,
      catalog: manifest.catalog,
      manifest,
      manifestPath,
    };
  }

  const resolvedCat = resolveCatalog(catalogFlag, quiet, rawTarget);
  return {
    srcPath: rawTarget!,
    catalog: resolvedCat.catalog,
    manifest: resolvedCat.manifest,
    manifestPath: resolvedCat.pathUsed,
  };
}

async function cmdInspect(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "catalog", short: "c", takesValue: true },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("inspect");
    return;
  }

  const quiet = Boolean(parsed.bools.quiet);
  const target = resolveFileOrAppEntryTarget(parsed.positionals[0], parsed.values.catalog, quiet);
  if (!target) {
    printCommandHelp("inspect");
    process.exitCode = 1;
    return;
  }
  const srcPath = target.srcPath;
  const raw = readTextOrStdin(srcPath);

  let res: CheckResult;
  let linked: LinkedProjectCheckResult | undefined;
  let lockSha256: string | undefined;
  try {
    const out = await checkSourceWithManifest(
      raw,
      target.catalog,
      target.manifest,
      target.manifestPath,
      undefined,
      srcPath
    );
    res = out.checkedRes;
    linked = out.linked;
    lockSha256 = out.lockSha256;
  } catch (err) {
    if (err instanceof SplCompileError) {
      console.error(formatCompileError(err, raw));
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const prog = res.checked;
  const visibleFns = prog.functions.filter((f) => !f.name.startsWith("__pkg_") && !f.name.startsWith("__self__"));

  if (parsed.bools.json || !process.stdout.isTTY) {
    const info = {
      spec_version: "5",
      ...(prog.moduleName ? { module: prog.moduleName } : {}),
      source_sha256: res.sha256,
      catalog_sha256: res.catalogSha256,
      ...(lockSha256 ? { lock_sha256: lockSha256 } : {}),
      capabilities: res.capabilities,
      ...(linked?.hasSplitOrMultisource
        ? {
            master_catalog_sha256: linked.mergedCatalogSha256,
            master_catalog_declared: describeCatalogCapabilities(linked.mergedCatalog),
            modules: linked.moduleCapabilities,
          }
        : {}),
      inputs: prog.inputs.map((i) => ({
        name: i.name,
        type: canonicalTypeString(i.type),
        required: !i.defaultExpr,
      })),
      state: prog.states.map((s) => ({
        name: s.name,
        type: canonicalTypeString(s.type),
      })),
      functions: visibleFns.map((f) => ({
        name: f.name,
        params: f.params.map((p) => `${p.name}: ${canonicalTypeString(p.type)}`),
        return_type: canonicalTypeString(f.retType),
        locals: f.localsCount,
      })),
    };
    process.stdout.write(JSON.stringify(info, null, 2) + "\n");
    return;
  }

  console.log(
    `${c.bold(prog.moduleName ? `SPL v5 Module '${prog.moduleName}'` : "SPL v5 Program")} ${c.dim(`(${srcPath})`)}`
  );
  console.log(`  Source SHA-256   : ${c.cyan(res.sha256)}`);
  console.log(`  Catalog SHA-256  : ${c.dim(res.catalogSha256)}`);
  if (lockSha256) {
    console.log(`  Lock SHA-256     : ${c.dim(lockSha256)}`);
  }
  console.log(
    `  Capabilities     : ${
      res.capabilities.length > 0 ? res.capabilities.map((x) => c.yellow(x)).join(", ") : c.dim("(pure — none)")
    }`
  );
  if (linked?.hasSplitOrMultisource) {
    console.log("");
    console.log(formatMasterCapabilitiesSummary(linked));
  }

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
  console.log(c.bold(`Functions (${visibleFns.length}):`));
  for (const fn of visibleFns) {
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
  if (parsed.bools.help) {
    printCommandHelp("check");
    return;
  }

  const quiet = Boolean(parsed.bools.quiet);
  const target = resolveFileOrAppEntryTarget(parsed.positionals[0], parsed.values.catalog, quiet);
  if (!target) {
    printCommandHelp("check");
    process.exitCode = 1;
    return;
  }
  const srcPath = target.srcPath;
  const src = readTextOrStdin(srcPath);

  try {
    const { checkedRes: res, linked } = await checkSourceWithManifest(
      src,
      target.catalog,
      target.manifest,
      target.manifestPath,
      undefined,
      srcPath
    );
    if (!quiet) {
      console.error(
        `${c.green("✓", true)} Verified ${c.cyan(formatDisplayPath(srcPath), true)} ${c.dim(
          `(sha256: ${res.sha256.slice(0, 12)}..., caps: ${res.capabilities.join(", ") || "none"})`,
          true
        )}`
      );
      if (linked?.hasSplitOrMultisource) {
        console.error(formatMasterCapabilitiesSummary(linked));
      }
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
  if (parsed.bools.help) {
    printCommandHelp("translate");
    return;
  }

  const quiet = Boolean(parsed.bools.quiet);
  const enableStream = !quiet && !parsed.bools["no-stream"];

  let rawTarget = parsed.positionals[0];
  let tomlSourcePath: string | undefined;

  if (!rawTarget) {
    if (parsed.values.catalog) {
      tomlSourcePath = parsed.values.catalog;
      rawTarget = parsed.values.catalog;
    } else if (fs.existsSync(path.resolve("spl.toml"))) {
      tomlSourcePath = path.resolve("spl.toml");
      rawTarget = "./spl.toml";
    } else if (fs.existsSync(path.resolve("catalog.toml"))) {
      tomlSourcePath = path.resolve("catalog.toml");
      rawTarget = "./catalog.toml";
    } else {
      printCommandHelp("translate");
      process.exitCode = 1;
      return;
    }
  } else if (rawTarget.toLowerCase().endsWith(".toml")) {
    tomlSourcePath = rawTarget;
  }

  let catalog: SignatureCatalog;
  let workflow: EmbeddedWorkflowConfig | undefined;
  let workflowsList: EmbeddedWorkflowConfig[] | undefined;
  let manifest: PackageManifest | undefined;
  let manifestPathUsed: string | undefined;
  let explicitSidecarCatalogPath: string | undefined;
  let isSidecarToml = false;
  let prose: string = "";
  let outPath: string | undefined = parsed.values.out;

  if (tomlSourcePath) {
    if (!fs.existsSync(tomlSourcePath)) {
      throw new Error(`TOML workflow file not found: '${tomlSourcePath}'`);
    }
    const absToml = path.resolve(tomlSourcePath);
    const baseLower = path.basename(absToml).toLowerCase();
    isSidecarToml = baseLower !== "spl.toml" && baseLower !== "catalog.toml";

    const parsedToml = parsePackageManifestText(fs.readFileSync(absToml, "utf8"), absToml);
    workflow = parsedToml.workflow;
    workflowsList = parsedToml.workflows;
    manifest = parsedToml;
    manifestPathUsed = absToml;

    if (parsed.values.catalog && path.resolve(parsed.values.catalog) !== absToml) {
      const alt = resolveCatalog(parsed.values.catalog, quiet);
      catalog = alt.catalog;
      manifest = alt.manifest;
      manifestPathUsed = alt.pathUsed;
      if (isSidecarToml) explicitSidecarCatalogPath = absToml;
    } else if (isSidecarToml) {
      // Auto-discover nearest parent master manifest (spl.toml / catalog.toml) for ceiling & deps
      const parentMaster = findNearestManifest(path.dirname(absToml));
      if (parentMaster && path.resolve(parentMaster) !== absToml) {
        if (!quiet) console.error(c.dim(`Using master manifest: ${formatDisplayPath(parentMaster)}`, true));
        const masterManifest = parsePackageManifestText(fs.readFileSync(parentMaster, "utf8"), parentMaster);
        catalog = masterManifest.catalog;
        manifest = masterManifest;
        manifestPathUsed = parentMaster;
        explicitSidecarCatalogPath = absToml;
      } else {
        catalog = parsedToml.catalog;
      }
    } else {
      catalog = parsedToml.catalog;
    }

    if (!workflowsList?.length) {
      if (!workflow?.prompt) {
        throw new Error(
          `No '[workflow].prompt' or '[[workflows]]' found in '${tomlSourcePath}'. Add a 'prompt = """..."""' field under [workflow] or [[workflows]], or pass a prose file.`
        );
      }
      prose = workflow.prompt;
      if (!outPath && workflow.output) {
        outPath = resolveRelativeToConfig(workflow.output, absToml);
        if (isSidecarToml && !quiet) {
          const tomlStem = path.basename(absToml, path.extname(absToml));
          const outStem = path.basename(outPath, path.extname(outPath));
          if (tomlStem !== outStem || path.dirname(path.resolve(outPath)) !== path.dirname(absToml)) {
            console.error(
              c.yellow(
                `Warning: Sidecar '${formatDisplayPath(absToml)}' writes to '${formatDisplayPath(outPath)}' (different name/dir). Omit 'output' or match the filename stem ('${outStem}.toml') so spl check/run/audit auto-discover its per-file capabilities.`,
                true
              )
            );
          }
        }
      } else if (!outPath && isSidecarToml) {
        // Sidecar TOMLs default output to sibling `<stem>.spl` (e.g. src/fetcher.toml -> src/fetcher.spl)
        const stem = path.basename(absToml, path.extname(absToml));
        outPath = path.join(path.dirname(absToml), `${stem}.spl`);
      }
    }
  } else {
    const resolved = resolveCatalog(parsed.values.catalog, quiet, rawTarget);
    catalog = resolved.catalog;
    workflow = resolved.workflow;
    manifest = resolved.manifest;
    manifestPathUsed = resolved.pathUsed;
    prose = readTextOrStdin(rawTarget);
  }

  const projDir = manifestPathUsed
    ? path.dirname(path.resolve(manifestPathUsed))
    : outPath
      ? path.dirname(path.resolve(outPath))
      : process.cwd();
  const effectiveManifest: PackageManifest = manifest ?? {
    exports: { modules: [] },
    dependencies: {},
    catalog,
  };
  const projectAudit = await auditProjectDependencies(projDir, effectiveManifest, {
    existingLock: loadExistingLockfile(projDir),
  });
  const directDeps = projectAudit.directDeps;

  const resolveStepCatalog = (stepOutPath?: string, explicitCat?: string): SignatureCatalog => {
    const rootIsEmpty = isCatalogEmpty(catalog);
    const sidecarPath = explicitCat
      ? resolveRelativeToConfig(explicitCat, tomlSourcePath ?? manifestPathUsed)
      : stepOutPath
        ? findSidecarCatalogForSpl(stepOutPath, manifestPathUsed)
        : undefined;
    if (sidecarPath) {
      if (!fs.existsSync(sidecarPath)) {
        throw new Error(`Per-file capability catalog '${sidecarPath}' not found`);
      }
      const subCat = parseCatalogText(fs.readFileSync(sidecarPath, "utf8"), sidecarPath);
      if (!rootIsEmpty) {
        validateCatalogWithinCeiling(formatDisplayPath(sidecarPath), subCat, catalog);
      }
      return subCat;
    }
    return catalog;
  };

  // Validate per-file capability ceiling up-front (before checking OPENAI_API_KEY)
  const prevalidatedSingleCatalog =
    !(workflowsList && workflowsList.length > 0 && tomlSourcePath)
      ? resolveStepCatalog(outPath, workflow?.catalog ?? explicitSidecarCatalogPath)
      : undefined;
  if (workflowsList && workflowsList.length > 0 && tomlSourcePath) {
    for (let idx = 0; idx < workflowsList.length; idx++) {
      const wf = workflowsList[idx];
      if (wf.output) {
        resolveStepCatalog(resolveRelativeToConfig(wf.output, tomlSourcePath), wf.catalog);
      }
    }
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      `OPENAI_API_KEY is not set.\n  PowerShell: $env:OPENAI_API_KEY="sk-..."\n  bash/zsh:   export OPENAI_API_KEY="sk-..."`
    );
  }

  const client = createOfficialOpenAiClient();

  const buildCombinedImports = (excludeFilePath?: string) => {
    const sib = collectSiblingImportsForTranslate(projDir, effectiveManifest, { excludeFilePath });
    const mergedModules: Record<string, string[]> = {
      ...projectAudit.importedModules,
      ...sib.importedModules,
    };
    const mergedSigs = [...projectAudit.importedSignatures, ...sib.importedSignatures];
    return {
      importedModules: Object.keys(mergedModules).length > 0 ? mergedModules : undefined,
      importedSignatures: mergedSigs.length > 0 ? mergedSigs : undefined,
    };
  };

  // Multi-file [[workflows]] translation mode
  if (workflowsList && workflowsList.length > 0 && tomlSourcePath) {
    const stepResults: Array<{
      out: string;
      attempts: number;
      source_sha256: string;
      capabilities: string[];
    }> = [];
    let lastLinked: LinkedProjectCheckResult | undefined;

    for (let idx = 0; idx < workflowsList.length; idx++) {
      const wf = workflowsList[idx];
      if (!wf.prompt) {
        throw new Error(`[[workflows]] entry #${idx + 1} in '${tomlSourcePath}' is missing 'prompt'`);
      }
      if (!wf.output) {
        throw new Error(`[[workflows]] entry #${idx + 1} in '${tomlSourcePath}' is missing 'output'`);
      }
      const stepOutPath = resolveRelativeToConfig(wf.output, tomlSourcePath);
      const stepCatalog = resolveStepCatalog(stepOutPath, wf.catalog);
      const { importedModules, importedSignatures } = buildCombinedImports(stepOutPath);
      const stepIsLibrary =
        idx < workflowsList.length - 1 ||
        Boolean(effectiveManifest.package) ||
        effectiveManifest.exports.modules.some((m) => path.resolve(projDir, m) === path.resolve(stepOutPath));

      const model = resolveTranslatorModel(
        parsed.values.model ?? wf.model ?? stepCatalog.models.default?.model,
        catalog
      );
      const maxAttempts =
        parsed.values["max-attempts"] !== undefined
          ? Number(parsed.values["max-attempts"])
          : (wf.max_attempts ?? 3);
      const temperature =
        parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : wf.temperature;

      let stepPrinter: StreamingSplPrinter | null = null;
      const stepLabel = `[${idx + 1}/${workflowsList.length}] ${formatDisplayPath(stepOutPath)}`;
      const res = await translateProseToSpl({
        prose: wf.prompt,
        catalog: stepCatalog,
        client,
        model,
        inputs: wf.inputs,
        importedModules,
        importedSignatures,
        isLibrary: stepIsLibrary,
        checkSourceFn: (code) => {
          const linked = linkAndCheckSource(code, catalog, projectAudit, directDeps, {
            projectDir: projDir,
            rootManifest: effectiveManifest,
            entryFilePath: stepOutPath,
            manifestPath: manifestPathUsed,
          });
          lastLinked = linked;
          return linked;
        },
        temperature,
        maxAttempts,
        stream: enableStream,
        onProgress: quiet
          ? undefined
          : (ev) => {
              if (ev.type === "attempt_start") {
                console.error(
                  c.dim(`→ Translating ${stepLabel} with ${ev.model} (attempt ${ev.attempt}/${ev.maxAttempts})...`, true)
                );
                if (enableStream) {
                  stepPrinter = new StreamingSplPrinter((chunk) => process.stderr.write(chunk), {
                    useColor: useColorStderr,
                    isTty: Boolean(process.stderr.isTTY),
                    title: `SPL v5 · ${stepLabel} · attempt ${ev.attempt}/${ev.maxAttempts} (${ev.model})`,
                  });
                }
              } else if (ev.type === "code_delta") {
                stepPrinter?.push(ev.delta);
              } else if (ev.type === "attempt_end") {
                stepPrinter?.finish();
                stepPrinter = null;
              } else if (ev.type === "repair") {
                const codes = ev.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ");
                console.error(c.yellow(`  ↻ Attempt ${ev.attempt} failed static checks (${codes}) — repairing...`, true));
              }
            },
      });

      const formatted = formatSplSource(res.source);
      writeFileEnsuringDir(stepOutPath, formatted);
      const displayOut = formatDisplayPath(stepOutPath);
      stepResults.push({
        out: displayOut,
        attempts: res.attempts,
        source_sha256: res.checked.sha256,
        capabilities: res.checked.capabilities,
      });
      if (!quiet && !parsed.bools.json) {
        console.error(
          `${c.green("✓", true)} Translated ${stepLabel} -> ${c.cyan(displayOut, true)} in ${res.attempts} attempt(s)`
        );
      }
    }

    if (parsed.bools.json) {
      process.stdout.write(
        JSON.stringify(
          {
            workflows: stepResults,
            ...(lastLinked
              ? {
                  master_capabilities: lastLinked.capabilities,
                  master_catalog_sha256: lastLinked.mergedCatalogSha256,
                  modules: lastLinked.moduleCapabilities,
                }
              : {}),
          },
          null,
          2
        ) + "\n"
      );
    } else if (!quiet && lastLinked?.hasSplitOrMultisource) {
      console.error("");
      console.error(formatMasterCapabilitiesSummary(lastLinked));
    }
    return;
  }

  const effectiveStepCatalog = prevalidatedSingleCatalog ?? resolveStepCatalog(outPath, workflow?.catalog ?? explicitSidecarCatalogPath);
  const { importedModules, importedSignatures } = buildCombinedImports(outPath);
  let lastSingleLinked: LinkedProjectCheckResult | undefined;
  const checkSourceFn = (code: string): CheckResult => {
    const linked = linkAndCheckSource(code, catalog, projectAudit, directDeps, {
      projectDir: projDir,
      rootManifest: effectiveManifest,
      entryFilePath: outPath,
      manifestPath: manifestPathUsed,
      entryCatalogPath: workflow?.catalog
        ? resolveRelativeToConfig(workflow.catalog, tomlSourcePath ?? manifestPathUsed)
        : explicitSidecarCatalogPath,
    });
    lastSingleLinked = linked;
    return linked;
  };

  const model = resolveTranslatorModel(
    parsed.values.model ?? workflow?.model ?? effectiveStepCatalog.models.default?.model,
    catalog
  );
  const maxAttempts =
    parsed.values["max-attempts"] !== undefined
      ? Number(parsed.values["max-attempts"])
      : (workflow?.max_attempts ?? 3);
  const temperature =
    parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : workflow?.temperature;

  let printer: StreamingSplPrinter | null = null;

  const relOutPath = outPath ? path.relative(projDir, path.resolve(outPath)).replace(/\\/g, "/") : "";
  const isLibrary =
    relOutPath.startsWith("src/") ||
    Boolean(
      outPath &&
        effectiveManifest.exports.modules.some((m) => path.resolve(projDir, m) === path.resolve(outPath!))
    ) ||
    Boolean(manifest?.package && !isSidecarToml && (manifest.exports.modules.length ?? 0) > 0);
  const res = await translateProseToSpl({
    prose,
    catalog: effectiveStepCatalog,
    client,
    model,
    inputs: workflow?.inputs,
    importedModules,
    importedSignatures,
    isLibrary,
    checkSourceFn,
    temperature,
    maxAttempts,
    stream: enableStream,
    onProgress: quiet
      ? undefined
      : (ev) => {
          if (ev.type === "attempt_start") {
            console.error(c.dim(`→ Translating ${rawTarget} with ${ev.model} (attempt ${ev.attempt}/${ev.maxAttempts})...`, true));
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

  if (outPath) {
    writeFileEnsuringDir(outPath, formattedSource);
    const displayOut = formatDisplayPath(outPath);
    if (parsed.bools.json) {
      process.stdout.write(
        JSON.stringify(
          {
            out: displayOut,
            attempts: res.attempts,
            source_sha256: res.checked.sha256,
            capabilities: res.checked.capabilities,
            ...(lastSingleLinked?.hasSplitOrMultisource
              ? {
                  master_catalog_sha256: lastSingleLinked.mergedCatalogSha256,
                  modules: lastSingleLinked.moduleCapabilities,
                }
              : {}),
          },
          null,
          2
        ) + "\n"
      );
    } else if (!quiet) {
      console.error(
        `${c.green("✓", true)} Translated ${rawTarget} -> ${c.cyan(displayOut, true)} in ${res.attempts} attempt(s)`
      );
      console.error(
        c.dim(
          `  sha256: ${res.checked.sha256.slice(0, 16)}...  caps: ${
            res.checked.capabilities.join(", ") || "(none)"
          }`,
          true
        )
      );
      if (lastSingleLinked?.hasSplitOrMultisource) {
        console.error(formatMasterCapabilitiesSummary(lastSingleLinked));
      }
      const embeddedInputKeys = new Set(Object.keys(workflow?.inputs ?? {}));
      const reqInputs = res.checked.checked.inputs.filter((i) => !i.defaultExpr && !embeddedInputKeys.has(i.name));
      const reqMounts = [
        ...getRequiredMountRoots(res.checked.capabilities, lastSingleLinked?.mergedCatalog ?? effectiveStepCatalog).keys(),
      ];
      if (tomlSourcePath) {
        const hintParts = [
          ...reqInputs.map((i) => `--arg ${i.name}=<${canonicalTypeString(i.type)}>`),
          ...reqMounts.map(formatMountFlagHint),
        ];
        const suffix = hintParts.length > 0 ? ` ${hintParts.join(" ")}` : "";
        console.error(c.dim(`  Run: spl run ${formatDisplayPath(tomlSourcePath)}${suffix}`, true));
      } else if (reqInputs.length > 0 || reqMounts.length > 0) {
        const hintParts = [
          ...reqInputs.map((i) => `--arg ${i.name}=<${canonicalTypeString(i.type)}>`),
          ...reqMounts.map(formatMountFlagHint),
        ];
        console.error(c.dim(`  Run: spl run ${displayOut} ${hintParts.join(" ")}`, true));
      }
    }
  } else {
    process.stdout.write(formattedSource);
  }
}

async function cmdRun(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "catalog", short: "c", takesValue: true },
    { name: "fn", short: "f", aliases: ["function"], takesValue: true },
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

  if (parsed.bools.help) {
    printCommandHelp("run");
    return;
  }

  // Allow running an app package with zero args (`spl run`), a directory (`spl run .` / `spl run my_app`),
  // a manifest (`spl run spl.toml`), or a direct file (`spl run module.spl [catalog.toml]`)
  let filePath = parsed.positionals[0];
  let catalogFlagPath = parsed.values.catalog;
  if (!filePath) {
    const found = catalogFlagPath ? path.resolve(catalogFlagPath) : findNearestManifest(process.cwd());
    if (!found) {
      printCommandHelp("run");
      process.exitCode = 1;
      return;
    }
    filePath = found;
  } else if (filePath !== "-" && fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    const found = findNearestManifest(path.resolve(filePath));
    if (!found) {
      throw new Error(`No catalog.toml found in '${filePath}'`);
    }
    filePath = found;
  } else if (parsed.positionals.length >= 2 && !catalogFlagPath) {
    const [p0, p1] = parsed.positionals;
    if (p1.toLowerCase().endsWith(".toml")) {
      filePath = p0;
      catalogFlagPath = p1;
    } else if (p0.toLowerCase().endsWith(".toml")) {
      filePath = p1;
      catalogFlagPath = p0;
    }
  }
  const quiet = Boolean(parsed.bools.quiet);

  let catalog: SignatureCatalog;
  let workflow: EmbeddedWorkflowConfig | undefined;
  let defaultEntryInputs: Record<string, unknown> | undefined;
  let defaultEntryFn: string | undefined;
  let ranFromEntryTable = false;
  let checkedRes: CheckResult;
  let linkedRes: LinkedProjectCheckResult | undefined;
  let lockSha256: string | undefined;
  let displaySourcePath = filePath;
  const baseDirs: string[] = [];

  const runTranslateInMemory = async (proseText: string, label: string): Promise<CheckResult> => {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is required to auto-translate natural-language prose");
    }
    const model = resolveTranslatorModel(parsed.values.model ?? workflow?.model, catalog);
    const maxAttempts =
      parsed.values["max-attempts"] !== undefined
        ? Number(parsed.values["max-attempts"])
        : (workflow?.max_attempts ?? 3);
    const temperature =
      parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : workflow?.temperature;
    const enableStream = !quiet && !parsed.bools["no-stream"];
    let runPrinter: StreamingSplPrinter | null = null;
    const translated = await translateProseToSpl({
      prose: proseText,
      catalog,
      client: createOfficialOpenAiClient(),
      model,
      inputs: workflow?.inputs,
      temperature,
      maxAttempts,
      stream: enableStream,
      onProgress: quiet
        ? undefined
        : (ev) => {
            if (ev.type === "attempt_start") {
              console.error(c.dim(`→ Translating ${label} with ${ev.model} (attempt ${ev.attempt}/${ev.maxAttempts})...`, true));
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
    return translated.checked;
  };

  if (filePath.toLowerCase().endsWith(".toml")) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Manifest/TOML file not found: '${filePath}'`);
    }
    baseDirs.push(path.dirname(path.resolve(filePath)));
    const parsedToml = parsePackageManifestText(fs.readFileSync(filePath, "utf8"), filePath);
    workflow = parsedToml.workflow ?? parsedToml.workflows?.[parsedToml.workflows.length - 1];
    const altCat =
      catalogFlagPath && path.resolve(catalogFlagPath) !== path.resolve(filePath)
        ? resolveCatalog(catalogFlagPath, quiet)
        : undefined;
    catalog = altCat ? altCat.catalog : parsedToml.catalog;
    const activeManifest = altCat?.manifest ?? parsedToml;
    const activeManifestPath = altCat?.pathUsed ?? filePath;

    const resolvedEntry = resolveManifestEntry(parsedToml, filePath);
    if (parsedToml.kind === "lib" && !resolvedEntry.filePath) {
      const pkgLabel = parsedToml.package?.name ?? path.basename(path.dirname(path.resolve(filePath)));
      const sampleMod = parsedToml.exports.modules[0] ?? `src/${pkgLabel}.spl`;
      throw new Error(
        `Package '${pkgLabel}' is a library package (kind = "lib") and has no [entry]. Run a module directly (e.g. 'spl run ${sampleMod} --fn <fn>') or add an [entry] table to make it an app.`
      );
    }

    const resolvedSplPath = resolvedEntry.filePath;
    defaultEntryFn = resolvedEntry.fn;
    defaultEntryInputs = resolvedEntry.inputs ?? workflow?.inputs;
    ranFromEntryTable = resolvedEntry.fromEntryTable;

    if (resolvedSplPath && fs.existsSync(resolvedSplPath)) {
      displaySourcePath = formatDisplayPath(resolvedSplPath);
      baseDirs.push(path.dirname(path.resolve(resolvedSplPath)));
      if (!quiet) {
        const pkgPrefix = parsedToml.package?.name ? `${parsedToml.package.name} (` : "";
        const pkgSuffix = parsedToml.package?.name ? ")" : "";
        console.error(
          c.dim(
            resolvedEntry.fromEntryTable
              ? `Running app: ${pkgPrefix}${displaySourcePath}${pkgSuffix}`
              : `Running workflow: ${displaySourcePath}`,
            true
          )
        );
      }
      const splSrc = fs.readFileSync(resolvedSplPath, "utf8");
      try {
        const out = await checkSourceWithManifest(
          splSrc,
          catalog,
          activeManifest,
          activeManifestPath,
          undefined,
          resolvedSplPath
        );
        checkedRes = out.checkedRes;
        catalog = out.effectiveCatalog;
        linkedRes = out.linked;
        lockSha256 = out.lockSha256;
      } catch (err) {
        if (err instanceof SplCompileError) {
          console.error(formatCompileError(err, splSrc));
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    } else if (resolvedEntry.fromEntryTable && resolvedSplPath) {
      throw new Error(
        `App entry file '${formatDisplayPath(resolvedSplPath)}' declared in [entry].file does not exist.`
      );
    } else if (workflow?.prompt) {
      checkedRes = await runTranslateInMemory(workflow.prompt, filePath);
    } else {
      throw new Error(
        `Manifest '${formatDisplayPath(filePath)}' has no [entry] table (e.g. [entry]\\nfile = "src/main.spl") and no [workflow].`
      );
    }
  } else {
    if (filePath !== "-") {
      baseDirs.push(path.dirname(path.resolve(filePath)));
    }
    const resolved = resolveCatalog(catalogFlagPath, quiet, filePath);
    if (resolved.pathUsed) {
      baseDirs.push(path.dirname(path.resolve(resolved.pathUsed)));
    }
    catalog = resolved.catalog;
    workflow = resolved.workflow;
    defaultEntryInputs = resolved.manifest?.entry?.inputs ?? resolved.workflow?.inputs;
    const raw = readTextOrStdin(filePath);

    if (filePath.endsWith(".spl") || filePath === "-") {
      try {
        const out = await checkSourceWithManifest(
          raw,
          catalog,
          resolved.manifest,
          resolved.pathUsed,
          undefined,
          filePath
        );
        checkedRes = out.checkedRes;
        catalog = out.effectiveCatalog;
        linkedRes = out.linked;
        lockSha256 = out.lockSha256;
      } catch (err) {
        if (err instanceof SplCompileError) {
          console.error(formatCompileError(err, raw));
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    } else {
      checkedRes = await runTranslateInMemory(raw, filePath);
    }
  }

  if (!quiet && linkedRes?.hasSplitOrMultisource) {
    console.error(formatMasterCapabilitiesSummary(linkedRes));
  }

  const prog = checkedRes.checked;
  const visibleFunctions = prog.functions.filter(
    (f) => !f.name.startsWith("__pkg_") && !f.name.startsWith("__self__")
  );
  const hasMain = visibleFunctions.some((f) => f.name === "main" && f.params.length === 0);
  const explicitFnName = parsed.values.fn ?? defaultEntryFn ?? (ranFromEntryTable && hasMain ? "main" : undefined);
  const isModuleInvocation = Boolean(prog.moduleName || explicitFnName || !hasMain);

  // Build explicit CLI values from --inputs -> --input-json -> repeatable --arg key=val (supports @file)
  const explicitCliValues: Record<string, unknown> = {};
  if (parsed.values.inputs) {
    Object.assign(
      explicitCliValues,
      canonicalJsonParse(fs.readFileSync(parsed.values.inputs, "utf8")) as Record<string, unknown>
    );
  }
  if (parsed.values["input-json"]) {
    Object.assign(explicitCliValues, canonicalJsonParse(parsed.values["input-json"]) as Record<string, unknown>);
  }

  const inputTypeMap = new Map<string, SplType>(prog.inputs.map((inp) => [inp.name, inp.type]));
  // If --fn is specified, also seed param types for --arg coercion
  const preselectedFn = explicitFnName ? prog.functions.find((f) => f.name === explicitFnName) : undefined;
  const paramTypeMap = new Map<string, SplType>(
    (preselectedFn ? preselectedFn.params : prog.functions.flatMap((f) => f.params)).map((p) => [p.name, p.type])
  );
  for (const argSpec of parsed.multi.arg ?? []) {
    const eq = argSpec.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid --arg '${argSpec}'; expected key=value`);
    const k = argSpec.slice(0, eq);
    const v = argSpec.slice(eq + 1);
    const declaredType = inputTypeMap.get(k) ?? paramTypeMap.get(k);
    explicitCliValues[k] = coerceCliArg(v, declaredType, baseDirs);
  }

  const inputs: Record<string, unknown> = {
    ...(defaultEntryInputs ?? {}),
    ...explicitCliValues,
  };

  let entryFn: string | undefined;
  let entryArgs: Record<string, unknown> | undefined;

  if (isModuleInvocation) {
    const picked = await promptModuleInvocation({
      moduleName: prog.moduleName,
      fileLabel: displaySourcePath,
      functions: visibleFunctions,
      explicitFnName,
      explicitArgs: explicitCliValues,
      defaultArgs: defaultEntryInputs ?? {},
      baseDirs,
    });
    if (!picked) {
      return;
    }
    entryFn = picked.fn.name;
    entryArgs = picked.args;
  }

  // Friendly pre-flight check for missing required top-level `input` declarations (legacy programs)
  const missing = prog.inputs.filter(
    (inp) => !inp.defaultExpr && !Object.prototype.hasOwnProperty.call(inputs, inp.name)
  );
  if (missing.length > 0) {
    const list = missing.map((m) => `  - ${m.name}: ${canonicalTypeString(m.type)}`).join("\n");
    const example = missing.map((m) => `--arg ${m.name}=...`).join(" ");
    throw new Error(
      `Missing required input(s) for ${displaySourcePath}:\n${list}\n\nProvide them via --inputs <file.json> or:\n  spl run ${displaySourcePath} ${example}`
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
      lockSha256,
      catalog,
      entryFn,
      entryArgs,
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
  const resolvedCat = resolveCatalog(parsed.values.catalog, quiet, srcPath);
  const {
    checkedRes: replayChecked,
    effectiveCatalog: catalog,
    lockSha256: replayLockSha256,
  } = await checkSourceWithManifest(
    src,
    resolvedCat.catalog,
    resolvedCat.manifest,
    resolvedCat.pathUsed,
    undefined,
    srcPath
  );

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
      checked: replayChecked.checked,
      sourceSha256: replayChecked.sha256,
      lockSha256: replayLockSha256,
      catalog,
      entryFn: prevTrace?.entry_fn,
      entryArgs: prevTrace?.entry_args,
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

// --- Package Manager & Dual-Target Build Commands ---

function resolveManifestForPkgCmd(flagPath?: string, fallbackDir = "."): { manifestPath: string; projectDir: string } {
  if (flagPath) {
    const resolved = path.resolve(flagPath);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const found = findNearestManifest(resolved);
      if (!found) throw new Error(`No catalog.toml found in '${flagPath}'`);
      return { manifestPath: found, projectDir: path.dirname(found) };
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Manifest file not found: '${flagPath}'`);
    }
    return { manifestPath: resolved, projectDir: path.dirname(resolved) };
  }
  const dir = path.resolve(fallbackDir);
  const found = findNearestManifest(dir);
  if (!found) {
    throw new Error(`No catalog.toml found in '${dir}'. Create one or run 'spl init'.`);
  }
  return { manifestPath: found, projectDir: path.dirname(found) };
}

async function cmdImport(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "name", short: "n", takesValue: true },
    { name: "out", short: "o", takesValue: true },
    { name: "base-url", aliases: ["baseUrl"], takesValue: true },
    { name: "catalog", short: "c", aliases: ["manifest"], takesValue: true },
    { name: "git", takesValue: true },
    { name: "tag", takesValue: true },
    { name: "rev", takesValue: true },
    { name: "branch", takesValue: true },
    { name: "source-sha256", aliases: ["verify-source-sha", "source-hash"], takesValue: true },
    { name: "capabilities-sha256", aliases: ["verify-caps-sha", "caps-hash"], takesValue: true },
    { name: "no-add", takesValue: false },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || (parsed.positionals.length === 0 && !parsed.values.git)) {
    printCommandHelp("import");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const specArg = parsed.positionals[0];
  const isLocalDir =
    Boolean(specArg) &&
    !/^https?:\/\//i.test(specArg) &&
    fs.existsSync(path.resolve(specArg)) &&
    fs.statSync(path.resolve(specArg)).isDirectory();
  const isSplArchive = Boolean(specArg) && specArg.toLowerCase().endsWith(".splpkg");
  const isSplPackageImport = Boolean(parsed.values.git) || isLocalDir || isSplArchive;

  if (isSplPackageImport) {
    const { manifestPath, projectDir } = resolveManifestForPkgCmd(parsed.values.catalog, ".");
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const imported = importPackageToDependencies(specArg, projectDir, manifest, {
      name: parsed.values.name,
      git: parsed.values.git,
      tag: parsed.values.tag,
      rev: parsed.values.rev,
      branch: parsed.values.branch,
      expectedSourceSha256: parsed.values["source-sha256"],
      expectedCapabilitiesSha256: parsed.values["capabilities-sha256"],
    });

    // Statically audit the newly vendored package; roll back destDir if compilation/audit fails
    let audit: Awaited<ReturnType<typeof auditProjectDependencies>>;
    try {
      audit = await auditProjectDependencies(projectDir, manifest);
    } catch (err) {
      fs.rmSync(imported.destDir, { recursive: true, force: true });
      throw err;
    }

    const lockPath = path.join(projectDir, "spl.lock");
    fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");
    const auditedPkg = audit.audited.get(imported.name);
    const usedCapabilities = auditedPkg?.capabilities ?? [];
    const exportedSymbols = audit.importedModules[imported.name] ?? [];

    if (parsed.bools.json || !process.stdout.isTTY) {
      process.stdout.write(
        JSON.stringify(
          {
            name: imported.name,
            version: imported.version,
            source: imported.source,
            dest: formatDisplayPath(imported.destDir),
            source_sha256: imported.sourceSha256,
            capabilities_sha256: imported.capabilitiesSha256,
            declared_capabilities: imported.declaredCapabilities,
            used_capabilities: usedCapabilities,
            exported_symbols: exportedSymbols,
            files: imported.filesCopied,
            lock_sha256: audit.lockSha256,
          },
          null,
          2
        ) + "\n"
      );
      return;
    }

    if (!parsed.bools.quiet) {
      console.log(
        `${c.green("✓")} Imported ${c.cyan(imported.name)} ${c.dim(`v${imported.version}`)} -> ${c.cyan(formatDisplayPath(imported.destDir))}`
      );
      console.log(`  source_sha256       : ${c.cyan(imported.sourceSha256)}`);
      console.log(`  capabilities_sha256 : ${c.cyan(imported.capabilitiesSha256)}`);
      console.log(
        `  capabilities        : ${
          usedCapabilities.length > 0
            ? c.yellow(`[${usedCapabilities.join(", ")}]`)
            : imported.declaredCapabilities.length > 0
              ? c.yellow(`[${imported.declaredCapabilities.join(", ")}]`)
              : c.dim("[pure — 0 capabilities]")
        }`
      );
      if (exportedSymbols.length > 0) {
        console.log(
          c.dim(`  Use in SPL          : use ${imported.name}::{ ${exportedSymbols.join(", ")} };`)
        );
      }
      console.log(c.dim(`  lock_sha256         : ${audit.lockSha256}`));
    }
    return;
  }

  let specText: string;
  if (/^https?:\/\//i.test(specArg)) {
    const resp = await fetch(specArg, { headers: { Accept: "application/yaml, application/json, text/yaml, */*" } });
    if (!resp.ok) {
      throw new Error(`Failed to fetch OpenAPI spec '${specArg}': HTTP ${resp.status}`);
    }
    specText = await resp.text();
  } else {
    const absSpec = path.resolve(specArg);
    if (!fs.existsSync(absSpec)) {
      throw new Error(`OpenAPI spec file not found: '${specArg}'`);
    }
    specText = fs.readFileSync(absSpec, "utf8");
  }

  const doc = parseOpenApiDocument(specText, specArg);
  const generated = generateSplPackageFromOpenApi(doc, {
    packageName: parsed.values.name,
    baseUrl: parsed.values["base-url"],
  });

  // Determine project catalog (if wiring into current project)
  let manifestPath: string | undefined;
  let projectDir = process.cwd();
  if (!parsed.bools["no-add"]) {
    if (parsed.values.catalog) {
      manifestPath = path.resolve(parsed.values.catalog);
      projectDir = path.dirname(manifestPath);
      if (!fs.existsSync(manifestPath)) {
        fs.writeFileSync(
          manifestPath,
          `[package]\nname = ${JSON.stringify(path.basename(projectDir))}\nversion = "0.1.0"\nspl_version = "5"\n`,
          "utf8"
        );
      }
    } else {
      const found = findManifestInDir(process.cwd());
      if (found) {
        manifestPath = found;
        projectDir = path.dirname(found);
      }
    }
  }

  const outDir = parsed.values.out
    ? path.resolve(parsed.values.out)
    : path.resolve(projectDir, "packages", generated.packageName);
  const written = writeGeneratedOpenApiPackage(generated, outDir);

  let lockPath: string | undefined;
  let lockSha256: string | undefined;
  if (manifestPath && !parsed.bools["no-add"]) {
    let relPath = path.relative(projectDir, written.outDir).replace(/\\/g, "/");
    if (!relPath.startsWith(".")) relPath = `./${relPath}`;
    const before = fs.readFileSync(manifestPath, "utf8");
    const updated = wireImportedPackageIntoCatalogToml(before, {
      packageName: generated.packageName,
      relPath,
      domains: generated.domains,
      methods: generated.methods,
    });
    const manifest = parsePackageManifestText(updated, manifestPath);
    const audit = await auditProjectDependencies(projectDir, manifest);
    fs.writeFileSync(manifestPath, updated, "utf8");
    lockPath = path.join(projectDir, "spl.lock");
    fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");
    lockSha256 = audit.lockSha256;
  }

  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(
      JSON.stringify(
        {
          packageName: generated.packageName,
          version: generated.version,
          outDir: formatDisplayPath(written.outDir),
          splToml: formatDisplayPath(written.tomlPath),
          splFile: formatDisplayPath(written.splPath),
          defaultBaseUrl: generated.defaultBaseUrl,
          domains: generated.domains,
          methods: generated.methods,
          types: generated.types,
          operations: generated.operations,
          ...(manifestPath ? { catalog: formatDisplayPath(manifestPath) } : {}),
          ...(lockPath ? { lockfile: formatDisplayPath(lockPath), lock_sha256: lockSha256 } : {}),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  if (!parsed.bools.quiet) {
    console.log(
      `${c.green("✓")} Imported OpenAPI package ${c.cyan(generated.packageName)} ${c.dim(`v${generated.version}`)} -> ${c.cyan(formatDisplayPath(written.outDir))}`
    );
    console.log(
      c.dim(
        `  Generated ${generated.types.length} type(s) and ${generated.operations.length} function(s) (${generated.operations.map((o) => o.name).join(", ")})`
      )
    );
    if (manifestPath) {
      console.log(
        c.dim(
          `  Wired into ${formatDisplayPath(manifestPath)} with web.fetch grant [${generated.methods.join(", ")}] -> [${generated.domains.join(", ")}]`
        )
      );
    }
  }
}

async function cmdAdd(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "path", takesValue: true },
    { name: "git", takesValue: true },
    { name: "tag", takesValue: true },
    { name: "rev", takesValue: true },
    { name: "branch", takesValue: true },
    { name: "registry", takesValue: true },
    { name: "manifest", short: "c", aliases: ["catalog"], takesValue: true },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("add");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const rawSpec = parsed.positionals[0];
  let name = rawSpec;
  let version: string | undefined;
  const atIdx = rawSpec.lastIndexOf("@");
  if (atIdx > 0) {
    name = rawSpec.slice(0, atIdx);
    version = rawSpec.slice(atIdx + 1);
  }

  const spec: DependencySpec = { name };
  if (parsed.values.path) {
    spec.path = parsed.values.path;
  } else if (parsed.values.git) {
    spec.git = parsed.values.git;
    if (parsed.values.tag) spec.tag = parsed.values.tag;
    if (parsed.values.rev) spec.rev = parsed.values.rev;
    if (parsed.values.branch) spec.branch = parsed.values.branch;
  } else {
    spec.version = version ?? "0.1.0";
    if (parsed.values.registry) spec.registry = parsed.values.registry;
  }

  let manifestPath: string;
  let projectDir: string;
  if (parsed.values.manifest) {
    manifestPath = path.resolve(parsed.values.manifest);
    projectDir = path.dirname(manifestPath);
  } else {
    const found = findManifestInDir(process.cwd());
    if (found) {
      manifestPath = found;
      projectDir = path.dirname(found);
    } else {
      projectDir = process.cwd();
      manifestPath = path.join(projectDir, "spl.toml");
      fs.writeFileSync(
        manifestPath,
        `[package]\nname = ${JSON.stringify(path.basename(projectDir))}\nversion = "0.1.0"\nspl_version = "5"\n`,
        "utf8"
      );
    }
  }

  const beforeText = fs.readFileSync(manifestPath, "utf8");
  const updatedText = upsertDependencyInToml(beforeText, spec);
  const manifest = parsePackageManifestText(updatedText, manifestPath);

  // Verify resolution & static capability audit before writing files
  const audit = await auditProjectDependencies(projectDir, manifest, {
    registry: parsed.values.registry,
  });

  fs.writeFileSync(manifestPath, updatedText, "utf8");
  const lockPath = path.join(projectDir, "spl.lock");
  fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");

  if (!parsed.bools.quiet) {
    const auditedDep = audit.audited.get(name);
    const capBadge = auditedDep?.pure
      ? c.green("[pure — 0 capabilities]")
      : c.yellow(`[${auditedDep?.capabilities.join(", ") ?? ""}]`);
    console.log(
      `${c.green("✓")} Added ${c.cyan(name)} ${c.dim(`v${auditedDep?.pkg.version ?? "0.0.0"}`)} ${capBadge}`
    );
    console.log(c.dim(`  Updated ${formatDisplayPath(manifestPath)} and ${formatDisplayPath(lockPath)} (lock_sha256: ${audit.lockSha256.slice(0, 12)}...)`));
  }
}

async function cmdGrant(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "from-manifest", takesValue: false },
    { name: "model", takesValue: true, multi: true },
    { name: "decision", takesValue: true, multi: true },
    { name: "fs", takesValue: true, multi: true },
    { name: "web-search", takesValue: false },
    { name: "web-fetch-domain", takesValue: true, multi: true },
    { name: "web-fetch-method", takesValue: true, multi: true },
    { name: "env", takesValue: true, multi: true },
    { name: "shell", takesValue: true, multi: true },
    { name: "tool", takesValue: true, multi: true },
    { name: "mcp", takesValue: true, multi: true },
    { name: "replace", takesValue: false },
    { name: "manifest", short: "c", aliases: ["catalog"], takesValue: true },
    { name: "registry", takesValue: true },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("grant");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const depName = parsed.positionals[0];
  const { manifestPath, projectDir } = resolveManifestForPkgCmd(parsed.values.manifest);
  const beforeText = fs.readFileSync(manifestPath, "utf8");
  const curManifest = parsePackageManifestText(beforeText, manifestPath);
  const depSpec = curManifest.dependencies[depName];
  if (!depSpec) {
    throw new Error(`Dependency '${depName}' is not declared in '${formatDisplayPath(manifestPath)}'`);
  }

  const grant: DependencyGrant = parsed.bools.replace || !depSpec.grant
    ? {}
    : JSON.parse(JSON.stringify(depSpec.grant)) as DependencyGrant;

  const parsePair = (raw: string): [string, string] => {
    const eq = raw.indexOf("=");
    return eq === -1 ? [raw.trim(), raw.trim()] : [raw.slice(0, eq).trim(), raw.slice(eq + 1).trim()];
  };

  if (parsed.bools["from-manifest"]) {
    if (!depSpec.path) {
      throw new Error("--from-manifest currently supports local path dependencies");
    }
    const depDir = path.resolve(projectDir, depSpec.path);
    const depManifestPath = findManifestInDir(depDir);
    if (!depManifestPath) {
      throw new Error(`Dependency '${depName}' at '${depDir}' is missing spl.toml / catalog.toml`);
    }
    const depCat = parsePackageManifestText(fs.readFileSync(depManifestPath, "utf8"), depManifestPath).catalog;
    const hostCat = curManifest.catalog;

    for (const m of Object.keys(depCat.models)) {
      grant.models = grant.models ?? {};
      grant.models[m] = hostCat.models[m] ? m : (hostCat.models.default ? "default" : m);
    }
    for (const d of Object.keys(depCat.decisions)) {
      grant.decisions = grant.decisions ?? {};
      grant.decisions[d] = hostCat.decisions[d] ? d : (hostCat.decisions.classifier_default ? "classifier_default" : d);
    }
    for (const [root, cfg] of Object.entries(depCat.fs_roots)) {
      grant.fs = grant.fs ?? {};
      grant.fs[root] = { hostRoot: root, permissions: [...cfg.permissions] };
    }
    if (depCat.web.search.enabled) {
      grant.web = grant.web ?? {};
      grant.web.search = depCat.web.search.max_results_cap;
    }
    if (depCat.web.fetch.enabled) {
      grant.web = grant.web ?? {};
      grant.web.fetch = {
        domains: [...depCat.web.fetch.allowed_domains],
        methods: [...depCat.web.fetch.allowed_methods],
      };
    }
    if (depCat.env && depCat.env.allow.length > 0) {
      grant.env = Array.from(new Set([...(grant.env ?? []), ...depCat.env.allow]));
    }
    for (const s of Object.keys(depCat.shell_profiles)) {
      grant.shell = grant.shell ?? {};
      grant.shell[s] = s;
    }
    for (const t of Object.keys(depCat.js_tools)) {
      grant.tools = Array.from(new Set([...(grant.tools ?? []), t]));
    }
    for (const fullMcp of Object.keys(depCat.mcp_tools)) {
      const dot = fullMcp.indexOf(".");
      if (dot !== -1) {
        const srv = fullMcp.slice(0, dot);
        const tool = fullMcp.slice(dot + 1);
        grant.mcp = grant.mcp ?? {};
        grant.mcp[srv] = Array.from(new Set([...(grant.mcp[srv] ?? []), tool]));
      }
    }
  }

  for (const m of parsed.multi.model ?? []) {
    const [depP, hostP] = parsePair(m);
    grant.models = grant.models ?? {};
    grant.models[depP] = hostP;
  }
  for (const d of parsed.multi.decision ?? []) {
    const [depP, hostP] = parsePair(d);
    grant.decisions = grant.decisions ?? {};
    grant.decisions[depP] = hostP;
  }
  for (const f of parsed.multi.fs ?? []) {
    const [lhs, permRaw] = parsePair(f);
    const colon = lhs.indexOf(":");
    const depRoot = colon === -1 ? lhs : lhs.slice(0, colon).trim();
    const hostRoot = colon === -1 ? lhs : lhs.slice(colon + 1).trim();
    const perms: FsPermission[] =
      permRaw === "readwrite" || permRaw === "rw" || permRaw === "write"
        ? ["read", "exists", "list", "stat", "walk", "write", "append"]
        : ["read", "exists", "list", "stat", "walk"];
    grant.fs = grant.fs ?? {};
    grant.fs[depRoot] = { hostRoot, permissions: perms };
  }
  if (parsed.bools["web-search"]) {
    grant.web = grant.web ?? {};
    grant.web.search = true;
  }
  const doms = (parsed.multi["web-fetch-domain"] ?? [])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const meths = (parsed.multi["web-fetch-method"] ?? [])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean) as WebMethod[];
  if (doms.length > 0 || meths.length > 0) {
    grant.web = grant.web ?? {};
    const prev =
      grant.web.fetch && typeof grant.web.fetch === "object" && !Array.isArray(grant.web.fetch)
        ? grant.web.fetch
        : Array.isArray(grant.web.fetch)
          ? { domains: grant.web.fetch }
          : {};
    grant.web.fetch = {
      ...(prev.domains || doms.length > 0 ? { domains: Array.from(new Set([...(prev.domains ?? []), ...doms])) } : {}),
      ...(prev.methods || meths.length > 0 ? { methods: Array.from(new Set([...(prev.methods ?? []), ...meths])) } : {}),
    };
  }
  const envVars = (parsed.multi.env ?? [])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  if (envVars.length > 0) {
    grant.env = Array.from(new Set([...(grant.env ?? []), ...envVars]));
  }
  for (const s of parsed.multi.shell ?? []) {
    const [depP, hostP] = parsePair(s);
    grant.shell = grant.shell ?? {};
    grant.shell[depP] = hostP;
  }
  for (const t of parsed.multi.tool ?? []) {
    grant.tools = Array.from(new Set([...(grant.tools ?? []), t.trim()]));
  }
  for (const m of parsed.multi.mcp ?? []) {
    const dot = m.indexOf(".");
    if (dot === -1) throw new Error(`Invalid --mcp value '${m}'; expected '<server>.<tool>'`);
    const srv = m.slice(0, dot).trim();
    const tool = m.slice(dot + 1).trim();
    grant.mcp = grant.mcp ?? {};
    grant.mcp[srv] = Array.from(new Set([...(grant.mcp[srv] ?? []), tool]));
  }

  const updatedText = upsertDependencyGrantInToml(beforeText, depSpec, grant);
  const updatedManifest = parsePackageManifestText(updatedText, manifestPath);
  const audit = await auditProjectDependencies(projectDir, updatedManifest, {
    registry: parsed.values.registry,
  });

  fs.writeFileSync(manifestPath, updatedText, "utf8");
  const lockPath = path.join(projectDir, "spl.lock");
  fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");

  if (!parsed.bools.quiet) {
    const auditedDep = audit.audited.get(depName);
    const capBadge = auditedDep?.pure
      ? c.green("[pure — 0 capabilities]")
      : c.yellow(`[${auditedDep?.capabilities.join(", ") ?? ""}]`);
    console.log(`${c.green("✓")} Updated grants for ${c.cyan(depName)} ${capBadge}`);
    console.log(
      c.dim(
        `  Updated ${formatDisplayPath(manifestPath)} and ${formatDisplayPath(lockPath)} (lock_sha256: ${audit.lockSha256.slice(0, 12)}...)`
      )
    );
  }
}

async function cmdRemove(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "manifest", short: "c", aliases: ["catalog"], takesValue: true },
    { name: "registry", takesValue: true },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("remove");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const depName = parsed.positionals[0];
  const { manifestPath, projectDir } = resolveManifestForPkgCmd(parsed.values.manifest);
  const before = fs.readFileSync(manifestPath, "utf8");
  const { updated, removed } = removeDependencyFromToml(before, depName);
  if (!removed) {
    throw new Error(`Dependency '${depName}' not found in '${formatDisplayPath(manifestPath)}'`);
  }

  fs.writeFileSync(manifestPath, updated, "utf8");
  const manifest = parsePackageManifestText(updated, manifestPath);
  const audit = await auditProjectDependencies(projectDir, manifest, {
    registry: parsed.values.registry,
  });
  const lockPath = path.join(projectDir, "spl.lock");
  fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");

  if (!parsed.bools.quiet) {
    console.log(`${c.green("✓")} Removed ${c.cyan(depName)} from ${formatDisplayPath(manifestPath)}`);
  }
}

async function cmdInstall(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "frozen", takesValue: false },
    { name: "registry", takesValue: true },
    { name: "manifest", short: "c", aliases: ["catalog"], takesValue: true },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("install");
    return;
  }

  const { manifestPath, projectDir } = resolveManifestForPkgCmd(parsed.values.manifest, parsed.positionals[0] ?? ".");
  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  const lockPath = path.join(projectDir, "spl.lock");
  const existingLock = loadExistingLockfile(projectDir);

  if (parsed.bools.frozen && !existingLock) {
    throw new Error(`--frozen specified but '${formatDisplayPath(lockPath)}' does not exist`);
  }

  const audit = await auditProjectDependencies(projectDir, manifest, {
    registry: parsed.values.registry,
    existingLock,
    strictLock: Boolean(parsed.bools.frozen),
  });

  if (!parsed.bools.frozen) {
    fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");
  }

  if (!parsed.bools.quiet) {
    const count = audit.lock.packages.length;
    console.log(
      `${c.green("✓")} Installed & audited ${count} package(s) ${c.dim(`(lock_sha256: ${audit.lockSha256.slice(0, 12)}...)`)}`
    );
    if (count > 0) {
      const rootLabel = manifest.package
        ? `${manifest.package.name} v${manifest.package.version}`
        : path.basename(projectDir);
      console.log(formatAuditTree(rootLabel, audit.auditTree));
    }
  }
}

async function cmdUpdate(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "registry", takesValue: true },
    { name: "manifest", short: "c", aliases: ["catalog"], takesValue: true },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("update");
    return;
  }

  const { manifestPath, projectDir } = resolveManifestForPkgCmd(parsed.values.manifest);
  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  const audit = await auditProjectDependencies(projectDir, manifest, {
    registry: parsed.values.registry,
    strictLock: false,
  });

  const lockPath = path.join(projectDir, "spl.lock");
  fs.writeFileSync(lockPath, serializeLockfile(audit.lock), "utf8");

  if (!parsed.bools.quiet) {
    console.log(
      `${c.green("✓")} Updated ${audit.lock.packages.length} package(s) in ${formatDisplayPath(lockPath)} ${c.dim(`(lock_sha256: ${audit.lockSha256.slice(0, 12)}...)`)}`
    );
  }
}

async function cmdAudit(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "registry", takesValue: true },
    { name: "manifest", short: "c", aliases: ["catalog"], takesValue: true },
    { name: "json", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("audit");
    return;
  }

  const targetArg = parsed.positionals[0];

  // Entry-point `.spl` scan mode: `spl audit workflow.spl`
  if (targetArg && targetArg.toLowerCase().endsWith(".spl")) {
    const absEntry = path.resolve(targetArg);
    if (!fs.existsSync(absEntry)) {
      throw new Error(`Entry file not found: '${targetArg}'`);
    }
    const resolvedCat = resolveCatalog(parsed.values.manifest, true, absEntry);
    const src = fs.readFileSync(absEntry, "utf8");
    const projectDir = resolvedCat.pathUsed
      ? path.dirname(path.resolve(resolvedCat.pathUsed))
      : path.dirname(absEntry);
    const effectiveManifest: PackageManifest = resolvedCat.manifest ?? {
      exports: { modules: [] },
      dependencies: {},
      catalog: resolvedCat.catalog,
    };
    const existingLock = loadExistingLockfile(projectDir);
    const linked = await auditAndLinkProject(src, projectDir, effectiveManifest, {
      registry: parsed.values.registry,
      existingLock,
      entryFilePath: absEntry,
      manifestPath: resolvedCat.pathUsed,
    });
    const rootLabel = formatDisplayPath(absEntry);

    if (parsed.bools.json || !process.stdout.isTTY) {
      process.stdout.write(
        JSON.stringify(
          {
            root: rootLabel,
            master_capabilities: linked.capabilities,
            master_catalog_declared: describeCatalogCapabilities(linked.mergedCatalog),
            master_catalog_sha256: linked.mergedCatalogSha256,
            modules: linked.moduleCapabilities,
            lock_sha256: linked.audit.lockSha256,
            dependencies: linked.audit.auditTree,
          },
          null,
          2
        ) + "\n"
      );
      return;
    }

    console.log(formatMasterCapabilitiesSummary(linked));
    if (linked.audit.auditTree.length > 0) {
      console.log("");
      console.log(formatAuditTree(rootLabel, linked.audit.auditTree, linked.audit.lockSha256));
    }
    return;
  }

  const { manifestPath, projectDir } = resolveManifestForPkgCmd(
    parsed.values.manifest ?? targetArg,
    "."
  );
  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  const existingLock = loadExistingLockfile(projectDir);
  const audit = await auditProjectDependencies(projectDir, manifest, {
    registry: parsed.values.registry,
    existingLock,
  });

  // Also scan configured app [entry] or legacy entry workflow if present on disk
  const resolvedEntry = resolveManifestEntry(manifest, manifestPath);
  let entryLinked: LinkedProjectCheckResult | undefined;
  if (resolvedEntry.filePath && fs.existsSync(resolvedEntry.filePath) && fs.statSync(resolvedEntry.filePath).isFile()) {
    const entrySrc = fs.readFileSync(resolvedEntry.filePath, "utf8");
    entryLinked = linkAndCheckSource(
      entrySrc,
      manifest.catalog,
      audit,
      audit.directDeps,
      {
        projectDir,
        rootManifest: manifest,
        entryFilePath: resolvedEntry.filePath,
        manifestPath,
      }
    );
  }

  const rootLabel = manifest.package
    ? `${manifest.package.name} v${manifest.package.version}`
    : path.basename(projectDir);

  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(
      JSON.stringify(
        {
          root: rootLabel,
          ...(entryLinked
            ? {
                master_capabilities: entryLinked.capabilities,
                master_catalog_declared: describeCatalogCapabilities(entryLinked.mergedCatalog),
                master_catalog_sha256: entryLinked.mergedCatalogSha256,
                modules: entryLinked.moduleCapabilities,
              }
            : {}),
          lock_sha256: audit.lockSha256,
          dependencies: audit.auditTree,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  if (entryLinked?.hasSplitOrMultisource) {
    console.log(formatMasterCapabilitiesSummary(entryLinked));
    console.log("");
  }
  console.log(formatAuditTree(rootLabel, audit.auditTree, audit.lockSha256));
}

async function cmdPack(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "out", short: "o", takesValue: true },
    { name: "json", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("pack");
    return;
  }

  const pkgDir = path.resolve(parsed.positionals[0] ?? ".");
  const result = packSplPackage(pkgDir, parsed.values.out);

  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(
      JSON.stringify(
        {
          name: result.archive.name,
          version: result.archive.version,
          sha256: result.archive.sha256,
          out: formatDisplayPath(result.outPath),
          bytes: result.bytes.length,
          files: Object.keys(result.archive.files),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  console.log(
    `${c.green("✓")} Packed ${c.cyan(`${result.archive.name}@${result.archive.version}`)} -> ${c.cyan(formatDisplayPath(result.outPath))} ${c.dim(`(${result.bytes.length} bytes, sha256: ${result.archive.sha256.slice(0, 12)}...)`)}`
  );
}

async function cmdPublish(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "registry", takesValue: true },
    { name: "json", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("publish");
    return;
  }

  const pkgDir = path.resolve(parsed.positionals[0] ?? ".");
  const registry = parsed.values.registry ?? process.env.SPL_REGISTRY;
  if (!registry) {
    throw new Error("Publishing requires --registry <dir|url> or $SPL_REGISTRY");
  }

  const result = await publishSplPackage(pkgDir, registry);
  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  console.log(
    `${c.green("✓")} Published ${c.cyan(`${result.name}@${result.version}`)} -> ${c.cyan(result.indexLocation)} ${c.dim(`(sha256: ${result.sha256.slice(0, 12)}...)`)}`
  );
}

async function cmdBuild(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "target", short: "t", takesValue: true },
    { name: "out", short: "o", takesValue: true },
    { name: "registry", takesValue: true },
    { name: "json", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help) {
    printCommandHelp("build");
    return;
  }

  const targetRaw = (parsed.values.target ?? "ts").toLowerCase();
  if (targetRaw !== "ts" && targetRaw !== "py") {
    throw new Error(`Unsupported build target '${targetRaw}'; expected 'ts' or 'py'`);
  }
  const target = targetRaw as TranspileTarget;
  const inputPath = parsed.positionals[0] ?? ".";
  const outDir = parsed.values.out ?? path.join("dist", target);

  let result: Awaited<ReturnType<typeof buildSplTarget>>;
  try {
    result = await buildSplTarget(inputPath, target, outDir, {
      registry: parsed.values.registry,
    });
  } catch (err) {
    if (err instanceof SplCompileError) {
      const src =
        fs.existsSync(inputPath) && fs.statSync(inputPath).isFile() && inputPath.endsWith(".spl")
          ? fs.readFileSync(inputPath, "utf8")
          : undefined;
      console.error(formatCompileError(err, src));
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(
      JSON.stringify(
        {
          target: result.target,
          outDir: formatDisplayPath(result.outDir),
          files: result.files.map(formatDisplayPath),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  console.log(
    `${c.green("✓")} Built ${target === "ts" ? "TypeScript" : "Python"} target -> ${c.cyan(formatDisplayPath(result.outDir))}`
  );
  for (const f of result.files) {
    console.log(`  ${c.dim("•")} ${formatDisplayPath(f)}`);
  }
}

function colorizeUnifiedDiff(diff: string): string {
  if (!diff) return "";
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---")) return c.bold(line);
      if (line.startsWith("@@")) return c.cyan(line);
      if (line.startsWith("+")) return c.green(line);
      if (line.startsWith("-")) return c.red(line);
      return c.dim(line);
    })
    .join("\n");
}

function writeRefactorEditsAtomically(edits: FileRefactorEdit[]): void {
  for (const e of edits) {
    fs.mkdirSync(path.dirname(e.absPath), { recursive: true });
    const tmpPath = `${e.absPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, e.after, "utf8");
    fs.renameSync(tmpPath, e.absPath);
  }
}

async function cmdRefactor(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printCommandHelp("refactor");
    return;
  }

  const first = args[0];
  const isSubcmd = first === "rename" || first === "move";
  const subcmd: "ai" | "rename" | "move" = isSubcmd ? first : "ai";
  const subArgs = isSubcmd ? args.slice(1) : args;

  const parsed = parseFlags(subArgs, [
    { name: "fn", short: "f", takesValue: true },
    { name: "to", takesValue: true },
    { name: "catalog", short: "c", aliases: ["manifest"], takesValue: true },
    { name: "model", short: "m", takesValue: true },
    { name: "preserve-signature", takesValue: false },
    { name: "allow-signature-change", takesValue: false },
    { name: "allow-new-capabilities", takesValue: false },
    { name: "max-attempts", takesValue: true },
    { name: "temperature", takesValue: true },
    { name: "no-stream", takesValue: false },
    { name: "dry-run", takesValue: false },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);

  if (parsed.bools.help) {
    printCommandHelp("refactor");
    return;
  }

  const quiet = Boolean(parsed.bools.quiet);
  const dryRun = Boolean(parsed.bools["dry-run"]);
  const jsonMode = Boolean(parsed.bools.json);

  const fileArg = parsed.positionals[0];
  if (!fileArg) {
    throw new Error(
      subcmd === "rename"
        ? "Usage: spl refactor rename <file.spl> <old_name> <new_name> [--dry-run]"
        : subcmd === "move"
          ? "Usage: spl refactor move <src.spl> --fn <name> --to <dst.spl> [--dry-run]"
          : 'Usage: spl refactor <file.spl> --fn <name> "<instruction>" [--dry-run]'
    );
  }
  const absFile = path.resolve(fileArg);
  if (!fs.existsSync(absFile)) {
    throw new Error(`SPL file '${fileArg}' not found`);
  }

  // Resolve master manifest / catalog walking up from the target file
  const resolved = resolveCatalog(parsed.values.catalog, quiet, absFile);
  const manifestPathUsed = resolved.pathUsed;
  const projDir = manifestPathUsed ? path.dirname(path.resolve(manifestPathUsed)) : path.dirname(absFile);
  const effectiveManifest: PackageManifest = resolved.manifest ?? {
    exports: { modules: [] },
    dependencies: {},
    catalog: resolved.catalog,
  };
  const projectAudit = await auditProjectDependencies(projDir, effectiveManifest, {
    existingLock: loadExistingLockfile(projDir),
  });
  const graph = buildPackageRefactorGraph({
    projectDir: projDir,
    manifest: effectiveManifest,
    manifestPath: manifestPathUsed,
    audit: projectAudit,
    directDeps: projectAudit.directDeps,
    extraFiles: [absFile],
  });

  if (subcmd === "rename") {
    const oldName = parsed.positionals[1];
    const newName = parsed.positionals[2];
    if (!oldName || !newName) {
      throw new Error("Usage: spl refactor rename <file.spl> <old_name> <new_name> [--dry-run]");
    }
    const result = renameSymbolInPackage(graph, absFile, oldName, newName);
    if (!dryRun) {
      writeRefactorEditsAtomically(result.edits);
    }
    if (jsonMode) {
      process.stdout.write(
        JSON.stringify(
          {
            mode: "rename",
            kind: result.kind,
            oldName: result.oldName,
            newName: result.newName,
            dryRun,
            files: result.edits.map((e) => ({ path: e.relPath, diff: e.diff })),
          },
          null,
          2
        ) + "\n"
      );
      return;
    }
    console.log(
      `${c.green("✓")} ${dryRun ? "[dry-run] Would rename" : "Renamed"} ${result.kind} ${c.cyan(result.oldName)} -> ${c.cyan(result.newName)} (${result.edits.length} file${result.edits.length === 1 ? "" : "s"})`
    );
    for (const e of result.edits) {
      if (e.diff) console.log("\n" + colorizeUnifiedDiff(e.diff));
    }
    return;
  }

  if (subcmd === "move") {
    const fnName = parsed.values.fn ?? parsed.positionals[1];
    const dstArg = parsed.values.to ?? parsed.positionals[2];
    if (!fnName || !dstArg) {
      throw new Error("Usage: spl refactor move <src.spl> --fn <name> --to <dst.spl> [--dry-run]");
    }
    const absDst = path.resolve(dstArg);
    const result = moveFunctionInPackage(graph, absFile, fnName, absDst);
    if (!dryRun) {
      writeRefactorEditsAtomically(result.edits);
    }
    if (jsonMode) {
      process.stdout.write(
        JSON.stringify(
          {
            mode: "move",
            fnName: result.fnName,
            from: result.fromRelPath,
            to: result.toRelPath,
            usedCapabilities: result.usedCapabilities,
            dryRun,
            files: result.edits.map((e) => ({ path: e.relPath, created: Boolean(e.created), diff: e.diff })),
          },
          null,
          2
        ) + "\n"
      );
      return;
    }
    console.log(
      `${c.green("✓")} ${dryRun ? "[dry-run] Would move" : "Moved"} fn ${c.cyan(result.fnName)} (${result.fromRelPath} -> ${result.toRelPath}, ${result.edits.length} file${result.edits.length === 1 ? "" : "s"})`
    );
    if (result.usedCapabilities.length > 0) {
      console.log(`  Capabilities verified: ${c.dim(result.usedCapabilities.join(", "))}`);
    }
    for (const e of result.edits) {
      if (e.diff) console.log("\n" + colorizeUnifiedDiff(e.diff));
    }
    return;
  }

  // AI semantic refactoring: `spl refactor <file.spl> --fn <name> "<instruction>"`
  const fnName = parsed.values.fn;
  const instruction = parsed.positionals.slice(1).join(" ").trim();
  if (!fnName || !instruction) {
    throw new Error('Usage: spl refactor <file.spl> --fn <name> "<instruction>" [--dry-run]');
  }

  const preserveSignature = !parsed.bools["allow-signature-change"];
  const allowNewCapabilities = Boolean(parsed.bools["allow-new-capabilities"]);
  const maxAttempts = parsed.values["max-attempts"] !== undefined ? Number(parsed.values["max-attempts"]) : 3;
  const temperature =
    parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : undefined;
  const model =
    parsed.values.model ??
    process.env.SPL_MODEL ??
    resolved.catalog.models.default?.model ??
    "gpt-6-luna";

  // Pre-build context & verify baseline compiles BEFORE checking OPENAI_API_KEY
  const ctx = prepareAiRefactorContext(graph, absFile, fnName);

  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      `OPENAI_API_KEY is not set.\n  PowerShell: $env:OPENAI_API_KEY="sk-..."\n  bash/zsh:   export OPENAI_API_KEY="sk-..."`
    );
  }

  const client = createOfficialOpenAiClient();
  const streamEnabled = !quiet && !parsed.bools["no-stream"];
  let printer: StreamingSplPrinter | null = null;

  const result = await refactorFunctionWithAi({
    graph,
    context: ctx,
    instruction,
    client,
    model,
    preserveSignature,
    allowNewCapabilities,
    maxAttempts,
    temperature,
    stream: streamEnabled,
    onProgress: (ev) => {
      if (quiet) return;
      if (ev.type === "attempt_start") {
        console.error(
          c.dim(
            `[attempt ${ev.attempt}/${ev.maxAttempts}] Refactoring ${ctx.targetFile.relPath}::${fnName} with ${ev.model} (fn_refactor Lark CFG)...`,
            true
          )
        );
        if (streamEnabled) {
          printer = new StreamingSplPrinter((chunk) => process.stderr.write(chunk), {
            useColor: useColorStderr,
            isTty: Boolean(process.stderr.isTTY),
            title: `${ctx.targetFile.relPath}::${fnName}`,
          });
        }
      } else if (ev.type === "code_delta") {
        printer?.push(ev.delta);
      } else if (ev.type === "attempt_end") {
        printer?.finish();
        printer = null;
      } else if (ev.type === "repair") {
        console.error(
          c.yellow(
            `  Static/invariant check failed (${ev.diagnostics.length} issue${ev.diagnostics.length === 1 ? "" : "s"}); repairing (${ev.attempt}/${ev.maxAttempts})...`,
            true
          )
        );
      }
    },
  });

  if (!dryRun) {
    writeRefactorEditsAtomically([result.verified.edit]);
  }

  if (jsonMode) {
    process.stdout.write(
      JSON.stringify(
        {
          mode: "ai",
          file: result.verified.edit.relPath,
          fnName,
          attempts: result.attempts,
          dryRun,
          beforeSignature: result.verified.beforeSignature,
          afterSignature: result.verified.afterSignature,
          beforeCapabilities: result.verified.beforeCapabilities,
          afterCapabilities: result.verified.afterCapabilities,
          addedCapabilities: result.verified.addedCapabilities,
          removedCapabilities: result.verified.removedCapabilities,
          diff: result.verified.edit.diff,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  console.log(
    `${c.green("✓")} ${dryRun ? "[dry-run] Would refactor" : "Refactored"} ${c.cyan(`${result.verified.edit.relPath}::${fnName}`)} in ${result.attempts} attempt${result.attempts === 1 ? "" : "s"}`
  );
  const capSummary =
    result.verified.addedCapabilities.length === 0 && result.verified.removedCapabilities.length === 0
      ? "unchanged"
      : [
          ...result.verified.addedCapabilities.map((x) => `+${x}`),
          ...result.verified.removedCapabilities.map((x) => `-${x}`),
        ].join(", ");
  console.log(`  Capabilities: ${c.dim(capSummary)}`);
  if (result.verified.edit.diff) {
    console.log("\n" + colorizeUnifiedDiff(result.verified.edit.diff));
  }
}

async function cmdCreate(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    printCommandHelp("create");
    return;
  }

  const parsed = parseFlags(args, [
    { name: "prompt", short: "p", takesValue: true },
    { name: "catalog", short: "c", aliases: ["manifest"], takesValue: true },
    { name: "model", short: "m", takesValue: true },
    { name: "allow-model", takesValue: true, multi: true },
    { name: "decision", takesValue: true, multi: true },
    { name: "fs", takesValue: true, multi: true },
    { name: "web-search", takesValue: false },
    { name: "web-fetch", takesValue: false },
    { name: "web-fetch-domain", takesValue: true, multi: true },
    { name: "web-fetch-method", takesValue: true, multi: true },
    { name: "env", takesValue: true, multi: true },
    { name: "shell", takesValue: true, multi: true },
    { name: "tool", takesValue: true, multi: true },
    { name: "mcp", takesValue: true, multi: true },
    { name: "inherit-catalog", takesValue: false },
    { name: "save-toml", takesValue: false },
    { name: "no-sidecar", takesValue: false },
    { name: "lib", takesValue: false },
    { name: "force", takesValue: false },
    { name: "dry-run", takesValue: false },
    { name: "max-attempts", takesValue: true },
    { name: "temperature", takesValue: true },
    { name: "no-stream", takesValue: false },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);

  if (parsed.bools.help) {
    printCommandHelp("create");
    return;
  }

  const quiet = Boolean(parsed.bools.quiet);
  const dryRun = Boolean(parsed.bools["dry-run"]);
  const jsonMode = Boolean(parsed.bools.json);
  const force = Boolean(parsed.bools.force);

  const rawOut = parsed.positionals[0];
  if (!rawOut) {
    throw new Error('Usage: spl create <out.spl> "<prompt>" [options]');
  }
  const outPath = rawOut.endsWith(".spl") ? rawOut : `${rawOut}.spl`;
  const absOut = path.resolve(outPath);

  if (fs.existsSync(absOut) && !force) {
    throw new Error(
      `File '${outPath}' already exists. Pass --force to overwrite, or use 'spl refactor' to modify an existing function.`
    );
  }

  let promptText = parsed.values.prompt ?? parsed.positionals.slice(1).join(" ").trim();
  if (promptText === "-") {
    promptText = fs.readFileSync(0, "utf8").trim();
  }
  if (!promptText) {
    throw new Error('Missing prompt. Usage: spl create <out.spl> "<prompt>" [options]');
  }

  // Discover parent master manifest / catalog walking up from outPath's directory (or cwd)
  const searchStart = fs.existsSync(path.dirname(absOut)) ? path.dirname(absOut) : process.cwd();
  const nearest = parsed.values.catalog ? undefined : findNearestManifest(searchStart);
  let catalog = createEmptyCatalog();
  let manifest: PackageManifest | undefined;
  let manifestPathUsed: string | undefined;

  if (parsed.values.catalog) {
    const res = resolveCatalog(parsed.values.catalog, quiet, absOut);
    catalog = res.catalog;
    manifest = res.manifest;
    manifestPathUsed = res.pathUsed;
  } else if (nearest) {
    if (!quiet) console.error(c.dim(`Using manifest: ${formatDisplayPath(nearest)}`, true));
    manifest = parsePackageManifestText(fs.readFileSync(nearest, "utf8"), nearest);
    catalog = manifest.catalog;
    manifestPathUsed = nearest;
  }

  const projDir = manifestPathUsed ? path.dirname(path.resolve(manifestPathUsed)) : path.dirname(absOut);
  const effectiveManifest: PackageManifest = manifest ?? {
    exports: { modules: [] },
    dependencies: {},
    catalog,
  };

  const capFlags: CliCapabilityFlags = {
    models: parsed.multi["allow-model"],
    decisions: parsed.multi.decision,
    fs: parsed.multi.fs,
    webSearch: Boolean(parsed.bools["web-search"]),
    webFetch: Boolean(parsed.bools["web-fetch"]),
    webFetchDomains: parsed.multi["web-fetch-domain"],
    webFetchMethods: parsed.multi["web-fetch-method"],
    env: parsed.multi.env,
    shells: parsed.multi.shell,
    tools: parsed.multi.tool,
    mcps: parsed.multi.mcp,
  };

  const model = resolveTranslatorModel(parsed.values.model, catalog);
  const maxAttempts = parsed.values["max-attempts"] !== undefined ? Number(parsed.values["max-attempts"]) : 3;
  const temperature = parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : undefined;

  // Pre-validate CLI capability flags against master ceiling BEFORE checking OPENAI_API_KEY
  if (hasAnyCliCapabilityFlags(capFlags)) {
    buildCatalogFromCliFlags(capFlags, catalog, model);
  } else {
    const existingSidecar = findSidecarCatalogForSpl(absOut, manifestPathUsed);
    if (existingSidecar && fs.existsSync(existingSidecar)) {
      const subCat = parseCatalogText(fs.readFileSync(existingSidecar, "utf8"), existingSidecar);
      if (!isCatalogEmpty(catalog)) {
        validateCatalogWithinCeiling(formatDisplayPath(existingSidecar), subCat, catalog);
      }
    }
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      `OPENAI_API_KEY is not set.\n  PowerShell: $env:OPENAI_API_KEY="sk-..."\n  bash/zsh:   export OPENAI_API_KEY="sk-..."`
    );
  }

  const projectAudit = await auditProjectDependencies(projDir, effectiveManifest, {
    existingLock: loadExistingLockfile(projDir),
  });

  if (!quiet) {
    if (hasAnyCliCapabilityFlags(capFlags)) {
      const capsDesc = describeCatalogCapabilities(buildCatalogFromCliFlags(capFlags, catalog, model));
      console.error(c.dim(`Capabilities: ${capsDesc.join(", ")}`, true));
    } else if (parsed.bools["inherit-catalog"]) {
      const capsDesc = describeCatalogCapabilities(catalog);
      console.error(c.dim(`Capabilities (inherited): ${capsDesc.length > 0 ? capsDesc.join(", ") : "pure"}`, true));
    } else {
      const existingSidecar = findSidecarCatalogForSpl(absOut, manifestPathUsed);
      if (existingSidecar && fs.existsSync(existingSidecar)) {
        console.error(c.dim(`Using sidecar catalog: ${formatDisplayPath(existingSidecar)}`, true));
      } else {
        console.error(
          c.dim(
            `Capabilities: pure (pass --web-fetch-domain, --fs, --allow-model, or --inherit-catalog to grant effects)`,
            true
          )
        );
      }
    }
  }

  const client = createOfficialOpenAiClient();
  const enableStream = !quiet && !parsed.bools["no-stream"];
  let printer: StreamingSplPrinter | null = null;

  const result = await createSplFileWithAi({
    outPath: absOut,
    prompt: promptText,
    projectDir: projDir,
    manifest: effectiveManifest,
    manifestPath: manifestPathUsed,
    audit: projectAudit,
    directDeps: projectAudit.directDeps,
    client,
    model,
    capabilityFlags: capFlags,
    inheritCatalog: Boolean(parsed.bools["inherit-catalog"]),
    saveToml: Boolean(parsed.bools["save-toml"]),
    noSidecar: Boolean(parsed.bools["no-sidecar"]),
    force,
    dryRun,
    isLibrary: parsed.bools.lib ? true : undefined,
    maxAttempts,
    temperature,
    stream: enableStream,
    onProgress: quiet
      ? undefined
      : (ev) => {
          if (ev.type === "attempt_start") {
            console.error(
              c.dim(
                `→ Creating ${formatDisplayPath(absOut)} with ${ev.model} (attempt ${ev.attempt}/${ev.maxAttempts})...`,
                true
              )
            );
            if (enableStream) {
              printer = new StreamingSplPrinter((chunk) => process.stderr.write(chunk), {
                useColor: useColorStderr,
                isTty: Boolean(process.stderr.isTTY),
                title: `SPL v5 · ${formatDisplayPath(absOut)} · attempt ${ev.attempt}/${ev.maxAttempts} (${ev.model})`,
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

  if (jsonMode) {
    process.stdout.write(
      JSON.stringify(
        {
          out: formatDisplayPath(result.outPath),
          ...(result.sidecarPath ? { sidecar: formatDisplayPath(result.sidecarPath), sidecarWritten: result.sidecarWritten } : {}),
          dryRun,
          attempts: result.translateResult.attempts,
          source_sha256: result.translateResult.checked.sha256,
          capabilities: result.translateResult.checked.capabilities,
          ...(dryRun ? { source: result.source } : {}),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  console.log(
    `${c.green("✓")} ${dryRun ? "[dry-run] Would create" : "Created"} ${c.cyan(formatDisplayPath(result.outPath))} in ${result.translateResult.attempts} attempt(s) (caps: ${result.translateResult.checked.capabilities.join(", ") || "pure"})`
  );
  if (result.sidecarPath) {
    console.log(
      `  ${c.dim("•")} ${dryRun ? "Would write sidecar:" : "Sidecar:"} ${c.cyan(formatDisplayPath(result.sidecarPath))}`
    );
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
    case "create":
    case "gen":
      return cmdCreate(rest);
    case "run":
      return cmdRun(rest);
    case "replay":
      return cmdReplay(rest);
    case "import":
    case "import-pkg":
    case "vendor":
    case "import-openapi":
      return cmdImport(rest);
    case "add":
      return cmdAdd(rest);
    case "grant":
      return cmdGrant(rest);
    case "remove":
      return cmdRemove(rest);
    case "install":
      return cmdInstall(rest);
    case "update":
      return cmdUpdate(rest);
    case "audit":
      return cmdAudit(rest);
    case "pack":
      return cmdPack(rest);
    case "publish":
      return cmdPublish(rest);
    case "build":
      return cmdBuild(rest);
    case "refactor":
      return cmdRefactor(rest);
    default: {
      const known = [
        "init",
        "inspect",
        "check",
        "translate",
        "create",
        "gen",
        "run",
        "replay",
        "import",
        "add",
        "grant",
        "remove",
        "install",
        "update",
        "audit",
        "pack",
        "publish",
        "build",
        "refactor",
      ];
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
