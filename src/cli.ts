#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  CheckResult,
  CheckedFunction,
  DependencyGrant,
  DependencySpec,
  EmbeddedWorkflowConfig,
  FsPermission,
  HostRuntime,
  JsToolHandler,
  McpClientManager,
  McpToolHandler,
  PackageManifest,
  SplCompileError,
  SplLockfile,
  SplType,
  TranspileTarget,
  WebMethod,
  auditAndLinkProject,
  auditProjectDependencies,
  buildSplTarget,
  canonicalJsonParse,
  canonicalJsonStringify,
  canonicalTraceJson,
  canonicalTypeString,
  checkSource,
  createEmptyCatalog,
  createOfficialOpenAiClient,
  findManifestInDir,
  formatAuditTree,
  generateSplPackageFromOpenApi,
  linkAndCheckSource,
  packSplPackage,
  parseLockfile,
  parseOpenApiDocument,
  parsePackageManifestText,
  publishSplPackage,
  removeDependencyFromToml,
  runProgram,
  serializeLockfile,
  translateProseToSpl,
  upsertDependencyGrantInToml,
  upsertDependencyInToml,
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
      `  ${c.cyan("run")}        Directly interpret .spl source (or a workflow .toml / .txt prose) in Node.js`,
      `  ${c.cyan("replay")}     Strictly verify a trace offline (--strict) or recover from a WAL`,
      `  ${c.cyan("inspect")}    Audit source SHA-256, catalog digest, capabilities, inputs, state, and functions`,
      `  ${c.cyan("check")}      Parse and statically type/capability-check an .spl source file`,
      `  ${c.cyan("init")}       Scaffold a starter spl.toml (or catalog.toml) with embedded [workflow]`,
      "",
      c.bold("PACKAGE & BUILD COMMANDS"),
      `  ${c.cyan("import")}     Generate a typed SPL package from an OpenAPI 3.0 YAML/JSON spec and wire into catalog`,
      `  ${c.cyan("add")}        Add a dependency (--path, --git, or registry version) to spl.toml & lock`,
      `  ${c.cyan("grant")}      Grant attenuated host capabilities to a dependency and verify audit`,
      `  ${c.cyan("remove")}     Remove a dependency from spl.toml and update spl.lock`,
      `  ${c.cyan("install")}    Fetch, cache, verify, and audit dependencies into spl.lock`,
      `  ${c.cyan("update")}     Re-resolve dependencies and refresh spl.lock`,
      `  ${c.cyan("audit")}      Display the statically verified capability tree of all dependencies`,
      `  ${c.cyan("pack")}       Bundle a package into a deterministic content-addressed .splpkg archive`,
      `  ${c.cyan("publish")}    Publish a .splpkg archive to a local or HTTP sparse registry`,
      `  ${c.cyan("build")}      Transpile an SPL file or package to TypeScript (--target ts) or Python (--target py)`,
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
      "Translate a self-contained workflow TOML (with embedded [workflow] prompt/output/inputs) or natural-language prose into verified SPL v5 source via OpenAI Lark CFG.",
      "If no file is given, uses ./catalog.toml (or -c) when it contains [workflow].prompt.",
      "",
      c.bold("OPTIONS"),
      "  -c, --catalog <file>       Signature Catalog TOML (auto-uses input .toml or ./catalog.toml)",
      "  -m, --model <id>           OpenAI model ID (default: workflow.model, $SPL_MODEL, catalog default, or gpt-5)",
      "  -o, --out <file.spl>       Output .spl path (overrides workflow.output; prints to stdout if both omitted)",
      "      --max-attempts <n>     Max check-repair attempts (default: workflow.max_attempts or 3)",
      "      --temperature <n>      Explicit temperature (omitted by default for reasoning models)",
      "      --no-stream            Disable live colorized streaming of generated SPL code",
      "  -q, --quiet                Suppress progress logs and streamed preview on stderr",
      "      --json                 Print machine-readable check summary JSON",
      "",
      c.bold("EXAMPLES"),
      "  spl translate examples/recipe/catalog.toml",
      "  spl translate workflow.txt -c catalog.toml -m gpt-5 -o workflow.spl",
    ],
    run: [
      `${c.bold("spl run")} <module.spl|catalog.toml|prose.txt|-> [catalog.toml] [options]`,
      "",
      "Parse, statically check, and interpret an SPL v5 module or program directly in Node.js.",
      "For named modules (`module <name>;`), opens an interactive menu to pick a function and enter arguments (JSON, plain text, or `@file` to load from a file), unless `--fn <name>` is given.",
      "Embedded `[workflow.inputs]` / `[inputs]` in the catalog TOML act as defaults and can be overridden via `-i`, `--input-json`, `--arg`, or interactively.",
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
      "Scaffold a starter self-contained catalog.toml (or a reusable library package with --lib) ready to translate and run.",
      "",
      c.bold("OPTIONS"),
      "      --lib                  Scaffold a reusable SPL library package (spl.toml + src/<pkg>.spl with [package]/[exports])",
      "  -n, --name <pkg>           Library package name when using --lib (default: directory name)",
      "      --force                Overwrite existing files if present",
    ],
    import: [
      `${c.bold("spl import")} <openapi.yml|openapi.json|url> [options]`,
      "",
      "Generate a statically verified SPL v5 package (types + async web.fetch client functions) from an OpenAPI 3.0 specification and register it in the project catalog.",
      "",
      c.bold("OPTIONS"),
      "  -n, --name <pkg>           SPL package & module name (default: sanitized OpenAPI info.title)",
      "  -o, --out <dir>            Output package directory (default: ./packages/<pkg>)",
      "      --base-url <url>       Override default server base URL from the OpenAPI spec",
      "  -c, --catalog <file>       Target spl.toml / catalog.toml to wire dependency + web.fetch grant into",
      "      --no-add               Generate the SPL package without modifying the project catalog",
      "      --json                 Print machine-readable summary JSON",
      "  -q, --quiet                Suppress status output",
      "",
      c.bold("EXAMPLE"),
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
      `${c.bold("spl audit")} [dir|spl.toml] [options]`,
      "",
      "Statically verify capability attenuation across every dependency and display the capability tree.",
      "",
      c.bold("OPTIONS"),
      "      --registry <dir|url>   Sparse registry directory or HTTP URL",
      "      --json                 Print audit tree as JSON",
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

  // 2. Fallback to current working directory
  const inCwd = findManifestInDir(process.cwd());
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
  catalog: ReturnType<typeof createEmptyCatalog>,
  manifest?: PackageManifest,
  manifestPath?: string,
  registry?: string
): Promise<{ checkedRes: CheckResult; lockSha256?: string }> {
  if (manifest && manifestPath && Object.keys(manifest.dependencies).length > 0) {
    const projectDir = path.dirname(path.resolve(manifestPath));
    const existingLock = loadExistingLockfile(projectDir);
    const linked = await auditAndLinkProject(source, projectDir, manifest, {
      registry,
      existingLock,
    });
    return { checkedRes: linked, lockSha256: linked.audit.lockSha256 };
  }
  return { checkedRes: checkSource(source, catalog) };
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
  return flagModel ?? process.env.SPL_MODEL ?? catalog.models.default?.model ?? "gpt-5";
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
    { name: "lib", takesValue: false },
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

  if (parsed.bools.lib) {
    const rawName = parsed.values.name ?? path.basename(targetDir);
    const pkgName = rawName.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "my_lib";
    const manifestPath = path.join(targetDir, "spl.toml");
    const modRel = `src/${pkgName}.spl`;
    const modPath = path.join(targetDir, modRel);

    if (!parsed.bools.force && (fs.existsSync(manifestPath) || fs.existsSync(modPath))) {
      throw new Error(`spl.toml or ${modRel} already exists in '${targetDir}'. Use --force to overwrite.`);
    }

    const libToml = [
      "[package]",
      `name = ${JSON.stringify(pkgName)}`,
      'version = "0.1.0"',
      'spl_version = "5"',
      `description = "Reusable SPL v5 library package"`,
      "",
      "[exports]",
      `modules = [${JSON.stringify(modRel)}]`,
      "",
      "[workflow]",
      `output = ${JSON.stringify(modRel)}`,
      'prompt = """',
      `Export reusable pure helper functions for ${pkgName}. Mark all exported functions and types with pub.`,
      '"""',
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
    console.log(`${c.green("✓")} Created library package ${c.cyan(pkgName)}`);
    console.log(`  ${c.dim("•")} ${c.cyan(displayManifest)}`);
    console.log(`  ${c.dim("•")} ${c.cyan(displayMod)}`);
    console.log("");
    console.log("Next steps:");
    console.log(`  1. spl check ${displayMod}`);
    console.log(`  2. spl add ${pkgName} --path ${formatDisplayPath(targetDir)}   # from a consumer project`);
    return;
  }

  const catPath = path.join(targetDir, "catalog.toml");

  if (!parsed.bools.force && fs.existsSync(catPath)) {
    throw new Error(`catalog.toml already exists in '${targetDir}'. Use --force to overwrite.`);
  }

  const starterCatalogToml = [
    "# SPL v5 Signature Catalog & Workflow — only declared capabilities are allowed.",
    "",
    "[workflow]",
    'output = "workflow.spl"',
    'prompt = """',
    "Take a string input called text.",
    'Use classifier_default to decide whether text is "positive", "negative", or "neutral" with min_confidence 0.7.',
    'If uncertain, return { sentiment: "uncertain", summary: "Needs human review" }.',
    "Otherwise ask the default model for a 1-sentence summary and return { sentiment, summary }.",
    '"""',
    "",
    "[workflow.inputs]",
    'text = "Loved the fast delivery!"',
    "",
    "[models]",
    'default = "gpt-6-luna"',
    "",
    "[decisions]",
    'classifier_default = "gpt-6-luna"',
    "",
    "[fs]",
    'output = "readwrite"',
    "",
  ].join("\n");

  fs.writeFileSync(catPath, starterCatalogToml, "utf8");

  const displayCat = formatDisplayPath(catPath);
  console.log(`${c.green("✓")} Created ${c.cyan(displayCat)}`);
  console.log("");
  console.log("Next steps:");
  console.log(`  1. spl translate ${displayCat}`);
  console.log(`  2. spl run ${displayCat}`);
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
  const resolvedCat = resolveCatalog(parsed.values.catalog, quiet, srcPath);
  const raw = readTextOrStdin(srcPath);

  let res: CheckResult;
  let lockSha256: string | undefined;
  try {
    const out = await checkSourceWithManifest(raw, resolvedCat.catalog, resolvedCat.manifest, resolvedCat.pathUsed);
    res = out.checkedRes;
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
  const visibleFns = prog.functions.filter((f) => !f.name.startsWith("__pkg_"));

  if (parsed.bools.json || !process.stdout.isTTY) {
    const info = {
      spec_version: "5",
      ...(prog.moduleName ? { module: prog.moduleName } : {}),
      source_sha256: res.sha256,
      catalog_sha256: res.catalogSha256,
      ...(lockSha256 ? { lock_sha256: lockSha256 } : {}),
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
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("check");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const srcPath = parsed.positionals[0];
  const quiet = Boolean(parsed.bools.quiet);
  const resolvedCat = resolveCatalog(parsed.values.catalog, quiet, srcPath);
  const src = readTextOrStdin(srcPath);

  try {
    const { checkedRes: res } = await checkSourceWithManifest(
      src,
      resolvedCat.catalog,
      resolvedCat.manifest,
      resolvedCat.pathUsed
    );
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

  let catalog: ReturnType<typeof createEmptyCatalog>;
  let workflow: EmbeddedWorkflowConfig | undefined;
  let manifest: PackageManifest | undefined;
  let manifestPathUsed: string | undefined;
  let prose: string;
  let outPath: string | undefined = parsed.values.out;

  if (tomlSourcePath) {
    if (!fs.existsSync(tomlSourcePath)) {
      throw new Error(`TOML workflow file not found: '${tomlSourcePath}'`);
    }
    const parsedToml = parsePackageManifestText(fs.readFileSync(tomlSourcePath, "utf8"), tomlSourcePath);
    workflow = parsedToml.workflow;
    manifest = parsedToml;
    manifestPathUsed = tomlSourcePath;
    if (parsed.values.catalog && path.resolve(parsed.values.catalog) !== path.resolve(tomlSourcePath)) {
      const alt = resolveCatalog(parsed.values.catalog, quiet);
      catalog = alt.catalog;
      manifest = alt.manifest;
      manifestPathUsed = alt.pathUsed;
    } else {
      catalog = parsedToml.catalog;
    }
    if (!workflow?.prompt) {
      throw new Error(
        `No '[workflow].prompt' found in '${tomlSourcePath}'. Add a 'prompt = """..."""' field under [workflow] or pass a prose file.`
      );
    }
    prose = workflow.prompt;
    if (!outPath && workflow.output) {
      outPath = resolveRelativeToConfig(workflow.output, tomlSourcePath);
    }
  } else {
    const resolved = resolveCatalog(parsed.values.catalog, quiet, rawTarget);
    catalog = resolved.catalog;
    workflow = resolved.workflow;
    manifest = resolved.manifest;
    manifestPathUsed = resolved.pathUsed;
    prose = readTextOrStdin(rawTarget);
  }

  let importedModules: Record<string, string[]> | undefined;
  let importedSignatures: string[] | undefined;
  let checkSourceFn: ((source: string) => CheckResult) | undefined;
  if (manifest && manifestPathUsed && Object.keys(manifest.dependencies).length > 0) {
    const projDir = path.dirname(path.resolve(manifestPathUsed));
    const audit = await auditProjectDependencies(projDir, manifest, {
      existingLock: loadExistingLockfile(projDir),
    });
    if (Object.keys(audit.importedModules).length > 0) {
      importedModules = audit.importedModules;
      importedSignatures = audit.importedSignatures;
    }
    const directDeps = Object.keys(manifest.dependencies);
    checkSourceFn = (code) => linkAndCheckSource(code, catalog, audit, directDeps);
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error(
      `OPENAI_API_KEY is not set.\n  PowerShell: $env:OPENAI_API_KEY="sk-..."\n  bash/zsh:   export OPENAI_API_KEY="sk-..."`
    );
  }

  const model = resolveTranslatorModel(parsed.values.model ?? workflow?.model, catalog);
  const maxAttempts =
    parsed.values["max-attempts"] !== undefined
      ? Number(parsed.values["max-attempts"])
      : (workflow?.max_attempts ?? 3);
  const temperature =
    parsed.values.temperature !== undefined ? Number(parsed.values.temperature) : workflow?.temperature;

  const client = createOfficialOpenAiClient();
  let printer: StreamingSplPrinter | null = null;

  const isLibrary = Boolean(manifest?.package || (manifest?.exports.modules.length ?? 0) > 0);
  const res = await translateProseToSpl({
    prose,
    catalog,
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
      const embeddedInputKeys = new Set(Object.keys(workflow?.inputs ?? {}));
      const reqInputs = res.checked.checked.inputs.filter((i) => !i.defaultExpr && !embeddedInputKeys.has(i.name));
      const reqMounts = [...getRequiredMountRoots(res.checked.capabilities, catalog).keys()];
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

  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("run");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  // Allow passing both `<module.spl> <catalog.toml>` (or `<catalog.toml> <module.spl>`) positionally
  let filePath = parsed.positionals[0];
  let catalogFlagPath = parsed.values.catalog;
  if (parsed.positionals.length >= 2 && !catalogFlagPath) {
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

  let catalog: ReturnType<typeof createEmptyCatalog>;
  let workflow: EmbeddedWorkflowConfig | undefined;
  let checkedRes: CheckResult;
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
      throw new Error(`TOML workflow file not found: '${filePath}'`);
    }
    baseDirs.push(path.dirname(path.resolve(filePath)));
    const parsedToml = parsePackageManifestText(fs.readFileSync(filePath, "utf8"), filePath);
    workflow = parsedToml.workflow;
    const altCat =
      catalogFlagPath && path.resolve(catalogFlagPath) !== path.resolve(filePath)
        ? resolveCatalog(catalogFlagPath, quiet)
        : undefined;
    catalog = altCat ? altCat.catalog : parsedToml.catalog;
    const activeManifest = altCat?.manifest ?? parsedToml;
    const activeManifestPath = altCat?.pathUsed ?? filePath;

    const resolvedSplPath = workflow?.output ? resolveRelativeToConfig(workflow.output, filePath) : undefined;
    if (resolvedSplPath && fs.existsSync(resolvedSplPath)) {
      displaySourcePath = formatDisplayPath(resolvedSplPath);
      baseDirs.push(path.dirname(path.resolve(resolvedSplPath)));
      if (!quiet) console.error(c.dim(`Running workflow: ${displaySourcePath}`, true));
      const splSrc = fs.readFileSync(resolvedSplPath, "utf8");
      try {
        const out = await checkSourceWithManifest(splSrc, catalog, activeManifest, activeManifestPath);
        checkedRes = out.checkedRes;
        lockSha256 = out.lockSha256;
      } catch (err) {
        if (err instanceof SplCompileError) {
          console.error(formatCompileError(err, splSrc));
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    } else if (workflow?.prompt) {
      checkedRes = await runTranslateInMemory(workflow.prompt, filePath);
    } else {
      throw new Error(
        `TOML file '${filePath}' has neither an existing '[workflow].output' .spl file nor a '[workflow].prompt' to translate.`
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
    const raw = readTextOrStdin(filePath);

    if (filePath.endsWith(".spl") || filePath === "-") {
      try {
        const out = await checkSourceWithManifest(raw, catalog, resolved.manifest, resolved.pathUsed);
        checkedRes = out.checkedRes;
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

  const prog = checkedRes.checked;
  const visibleFunctions = prog.functions.filter((f) => !f.name.startsWith("__pkg_"));
  const hasMain = visibleFunctions.some((f) => f.name === "main" && f.params.length === 0);
  const isModuleInvocation = Boolean(prog.moduleName || parsed.values.fn || !hasMain);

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
  const preselectedFn = parsed.values.fn ? prog.functions.find((f) => f.name === parsed.values.fn) : undefined;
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
    ...(workflow?.inputs ?? {}),
    ...explicitCliValues,
  };

  let entryFn: string | undefined;
  let entryArgs: Record<string, unknown> | undefined;

  if (isModuleInvocation) {
    const picked = await promptModuleInvocation({
      moduleName: prog.moduleName,
      fileLabel: displaySourcePath,
      functions: visibleFunctions,
      explicitFnName: parsed.values.fn,
      explicitArgs: explicitCliValues,
      defaultArgs: workflow?.inputs ?? {},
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
  const { catalog } = resolvedCat;
  const { checkedRes: replayChecked, lockSha256: replayLockSha256 } = await checkSourceWithManifest(
    src,
    catalog,
    resolvedCat.manifest,
    resolvedCat.pathUsed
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
      const found = findManifestInDir(resolved);
      if (!found) throw new Error(`No spl.toml found in '${flagPath}'`);
      return { manifestPath: found, projectDir: resolved };
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Manifest file not found: '${flagPath}'`);
    }
    return { manifestPath: resolved, projectDir: path.dirname(resolved) };
  }
  const dir = path.resolve(fallbackDir);
  const found = findManifestInDir(dir);
  if (!found) {
    throw new Error(`No spl.toml found in '${dir}'. Create one or run 'spl init'.`);
  }
  return { manifestPath: found, projectDir: path.dirname(found) };
}

async function cmdImport(rawArgs: string[]): Promise<void> {
  const parsed = parseFlags(rawArgs, [
    { name: "name", short: "n", takesValue: true },
    { name: "out", short: "o", takesValue: true },
    { name: "base-url", aliases: ["baseUrl"], takesValue: true },
    { name: "catalog", short: "c", aliases: ["manifest"], takesValue: true },
    { name: "no-add", takesValue: false },
    { name: "json", takesValue: false },
    { name: "quiet", short: "q", takesValue: false },
    { name: "help", short: "h", takesValue: false },
  ]);
  if (parsed.bools.help || parsed.positionals.length === 0) {
    printCommandHelp("import");
    if (!parsed.bools.help) process.exitCode = 1;
    return;
  }

  const specArg = parsed.positionals[0];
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

  const { manifestPath, projectDir } = resolveManifestForPkgCmd(
    parsed.values.manifest ?? parsed.positionals[0],
    "."
  );
  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  const existingLock = loadExistingLockfile(projectDir);
  const audit = await auditProjectDependencies(projectDir, manifest, {
    registry: parsed.values.registry,
    existingLock,
  });

  const rootLabel = manifest.package
    ? `${manifest.package.name} v${manifest.package.version}`
    : path.basename(projectDir);

  if (parsed.bools.json || !process.stdout.isTTY) {
    process.stdout.write(
      JSON.stringify(
        {
          root: rootLabel,
          lock_sha256: audit.lockSha256,
          dependencies: audit.auditTree,
        },
        null,
        2
      ) + "\n"
    );
    return;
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
    case "import":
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
    default: {
      const known = [
        "init",
        "inspect",
        "check",
        "translate",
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
