import * as fs from "node:fs";
import * as path from "node:path";
import {
  FsPermission,
  SignatureCatalog,
  WebMethod,
  createEmptyCatalog,
  isCatalogEmpty,
  jsonSchemaToSplType,
  validateCatalogWithinCeiling,
} from "./catalog.js";
import { JsonSchema, SplType } from "./types.js";
import { formatSplSource } from "./cli_highlight.js";
import {
  OpenAiClientLike,
  TranslateProgressEvent,
  TranslateResult,
  translateProseToSpl,
} from "./host/openai_adapter.js";
import { CheckResult } from "./interpreter.js";
import {
  LinkedProjectCheckResult,
  ProjectAuditResult,
  collectSiblingImportsForTranslate,
  linkAndCheckSource,
} from "./linker.js";
import { PackageManifest, findSidecarCatalogForSpl } from "./package.js";
import { parseCatalogText } from "./catalog.js";
import { escapeJsonString } from "./canonical.js";

const VALID_WEB_METHODS = new Set<WebMethod>(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const VALID_FS_PERMS = new Set<FsPermission>(["read", "write", "append", "exists", "list", "stat", "walk"]);

export interface CliCapabilityFlags {
  models?: string[];
  decisions?: string[];
  fs?: string[];
  webSearch?: boolean;
  webFetch?: boolean;
  webFetchDomains?: string[];
  webFetchMethods?: string[];
  env?: string[];
  shells?: string[];
  tools?: string[];
  mcps?: string[];
}

export function hasAnyCliCapabilityFlags(flags: CliCapabilityFlags): boolean {
  return Boolean(
    (flags.models && flags.models.length > 0) ||
      (flags.decisions && flags.decisions.length > 0) ||
      (flags.fs && flags.fs.length > 0) ||
      flags.webSearch ||
      flags.webFetch ||
      (flags.webFetchDomains && flags.webFetchDomains.length > 0) ||
      (flags.webFetchMethods && flags.webFetchMethods.length > 0) ||
      (flags.env && flags.env.length > 0) ||
      (flags.shells && flags.shells.length > 0) ||
      (flags.tools && flags.tools.length > 0) ||
      (flags.mcps && flags.mcps.length > 0)
  );
}

function splitCommaFlags(vals?: string[]): string[] {
  if (!vals) return [];
  return vals
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseFsPermShorthand(spec: string): FsPermission[] {
  const raw = spec.trim().toLowerCase();
  if (!raw || raw === "read" || raw === "ro") {
    return ["read", "exists", "list", "stat", "walk"];
  }
  if (raw === "rw" || raw === "readwrite") {
    return ["read", "write", "append", "exists", "list", "stat", "walk"];
  }
  const perms: FsPermission[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!VALID_FS_PERMS.has(part as FsPermission)) {
      throw new Error(
        `Invalid fs permission '${part}'. Expected 'read', 'rw', or comma-separated subset of: read, write, append, exists, list, stat, walk`
      );
    }
    if (!perms.includes(part as FsPermission)) perms.push(part as FsPermission);
  }
  return perms;
}

/**
 * Builds a least-privilege per-file `SignatureCatalog` from CLI flags, inheriting
 * exact profile/tool/MCP/shell schemas from `masterCatalog` when present, and
 * validating against `masterCatalog` as a strict ceiling when `masterCatalog` is non-empty.
 */
export function buildCatalogFromCliFlags(
  flags: CliCapabilityFlags,
  masterCatalog?: SignatureCatalog,
  defaultModelId = "gpt-6-luna"
): SignatureCatalog {
  const cat = createEmptyCatalog();
  const hasMasterCeiling = Boolean(masterCatalog && !isCatalogEmpty(masterCatalog));

  for (const mSpec of flags.models ?? []) {
    const eq = mSpec.indexOf("=");
    const profile = (eq === -1 ? mSpec : mSpec.slice(0, eq)).trim();
    const explicitModel = eq === -1 ? undefined : mSpec.slice(eq + 1).trim();
    if (!profile) throw new Error(`Invalid --model value '${mSpec}'`);
    const parentProf = masterCatalog?.models[profile];
    if (parentProf) {
      cat.models[profile] = {
        ...parentProf,
        ...(explicitModel ? { model: explicitModel } : {}),
      };
    } else {
      cat.models[profile] = {
        provider: "openai",
        model: explicitModel || defaultModelId,
        max_output_tokens: 4096,
        strict_schema: true,
        timeout_ms: 120_000,
      };
    }
  }

  for (const dSpec of flags.decisions ?? []) {
    const eq = dSpec.indexOf("=");
    const profile = (eq === -1 ? dSpec : dSpec.slice(0, eq)).trim();
    const explicitModel = eq === -1 ? undefined : dSpec.slice(eq + 1).trim();
    if (!profile) throw new Error(`Invalid --decision value '${dSpec}'`);
    const parentProf = masterCatalog?.decisions[profile];
    if (parentProf) {
      cat.decisions[profile] = {
        ...parentProf,
        ...(explicitModel ? { model: explicitModel } : {}),
      };
    } else {
      cat.decisions[profile] = {
        adapter: "openai_chat_logprobs",
        model: explicitModel || defaultModelId,
        top_logprobs: 20,
        timeout_ms: 60_000,
      };
    }
  }

  for (const fsSpec of flags.fs ?? []) {
    const eq = fsSpec.indexOf("=");
    const root = (eq === -1 ? fsSpec : fsSpec.slice(0, eq)).trim();
    const permStr = eq === -1 ? "read" : fsSpec.slice(eq + 1).trim();
    if (!root) throw new Error(`Invalid --fs value '${fsSpec}'`);
    const perms = parseFsPermShorthand(permStr);
    const parentRoot = masterCatalog?.fs_roots[root];
    cat.fs_roots[root] = {
      permissions: perms,
      max_file_bytes: parentRoot?.max_file_bytes ?? 1_048_576,
    };
  }

  if (flags.webSearch) {
    cat.web.search = {
      enabled: true,
      max_results_cap: masterCatalog?.web.search.max_results_cap ?? 5,
    };
  }

  const domains = splitCommaFlags(flags.webFetchDomains);
  const methodsRaw = splitCommaFlags(flags.webFetchMethods).map((m) => m.toUpperCase());
  for (const m of methodsRaw) {
    if (!VALID_WEB_METHODS.has(m as WebMethod)) {
      throw new Error(`Invalid HTTP method '${m}' in --web-fetch-method`);
    }
  }

  if (flags.webFetch || domains.length > 0 || methodsRaw.length > 0) {
    const parentFetch = masterCatalog?.web.fetch;
    const effectiveDomains =
      domains.length > 0
        ? domains
        : parentFetch?.enabled && parentFetch.allowed_domains.length > 0
          ? [...parentFetch.allowed_domains]
          : ["*"];
    const effectiveMethods: WebMethod[] =
      methodsRaw.length > 0
        ? (methodsRaw as WebMethod[])
        : parentFetch?.enabled && parentFetch.allowed_methods.length > 0
          ? [...parentFetch.allowed_methods]
          : ["GET"];
    cat.web.fetch = {
      enabled: true,
      allowed_domains: effectiveDomains,
      denied_domains: parentFetch?.denied_domains ? [...parentFetch.denied_domains] : [],
      allowed_methods: effectiveMethods,
      max_redirects: parentFetch?.max_redirects ?? 5,
      max_response_bytes: parentFetch?.max_response_bytes ?? 1_048_576,
      timeout_ms: parentFetch?.timeout_ms ?? 30_000,
      block_private_ips: parentFetch?.block_private_ips ?? true,
    };
  }

  const envVars = splitCommaFlags(flags.env);
  if (envVars.length > 0) {
    cat.env = { allow: Array.from(new Set(envVars)) };
  }

  for (const shName of splitCommaFlags(flags.shells)) {
    const parentShell = masterCatalog?.shell_profiles[shName];
    if (!parentShell) {
      throw new Error(
        `Shell profile '${shName}' is not declared in master catalog.toml; declare [shell.${shName}] in catalog.toml first.`
      );
    }
    cat.shell_profiles[shName] = { ...parentShell };
  }

  for (const toolName of splitCommaFlags(flags.tools)) {
    const parentTool = masterCatalog?.js_tools[toolName];
    if (!parentTool) {
      throw new Error(
        `Host JS tool '${toolName}' is not declared in master catalog.toml; declare [tools.${toolName}] in catalog.toml first.`
      );
    }
    cat.js_tools[toolName] = { ...parentTool };
  }

  for (const mcpSpec of splitCommaFlags(flags.mcps)) {
    const dot = mcpSpec.indexOf(".");
    if (dot === -1) {
      throw new Error(`Invalid --mcp '${mcpSpec}'; expected '<server>.<tool>'`);
    }
    const srv = mcpSpec.slice(0, dot).trim();
    const tool = mcpSpec.slice(dot + 1).trim();
    const parentMcp = masterCatalog?.mcp_tools[srv]?.[tool];
    if (!parentMcp) {
      throw new Error(
        `MCP tool '${srv}.${tool}' is not declared in master catalog.toml; declare [mcp.${srv}.${tool}] in catalog.toml first.`
      );
    }
    if (!cat.mcp_tools[srv]) cat.mcp_tools[srv] = {};
    cat.mcp_tools[srv][tool] = { ...parentMcp };
  }

  if (hasMasterCeiling && masterCatalog) {
    validateCatalogWithinCeiling("CLI flags", cat, masterCatalog);
  }

  return cat;
}

function formatSplTypeForToml(t: SplType): string {
  switch (t.kind) {
    case "null": return "null";
    case "bool": return "bool";
    case "int": return "int";
    case "float": return "float";
    case "string": return "string";
    case "json": return "json";
    case "void": return "void";
    case "error": return "Error";
    case "list": return `list<${formatSplTypeForToml(t.elem)}>`;
    case "map": return `map<string, ${formatSplTypeForToml(t.value)}>`;
    case "nullable": return `${formatSplTypeForToml(t.inner)}?`;
    case "str_union": return t.literals.map(escapeJsonString).join(" | ");
    case "tagged_union": return t.variants.map((v) => formatSplTypeForToml(v.record)).join(" | ");
    case "record":
      return `{ ${t.fields.map((f) => `${f.name}${f.optional ? "?" : ""}: ${formatSplTypeForToml(f.type)}`).join(", ")} }`;
    case "fn":
      return "json";
  }
}

function formatParamsSchemaForToml(schema: JsonSchema): string {
  const splT = jsonSchemaToSplType(schema);
  if (splT.kind === "record") {
    const entries = splT.fields.map((f) => {
      const ty = f.optional && f.type.kind !== "nullable" ? `${formatSplTypeForToml(f.type)}?` : formatSplTypeForToml(f.type);
      return `${f.name} = ${escapeJsonString(ty)}`;
    });
    return `{ ${entries.join(", ")} }`;
  }
  return escapeJsonString(formatSplTypeForToml(splT));
}

function formatResultSchemaForToml(schema: JsonSchema): string {
  const splT = jsonSchemaToSplType(schema);
  if (splT.kind === "record") {
    const entries = splT.fields.map((f) => {
      const ty = f.optional && f.type.kind !== "nullable" ? `${formatSplTypeForToml(f.type)}?` : formatSplTypeForToml(f.type);
      return `${f.name} = ${escapeJsonString(ty)}`;
    });
    return `{ ${entries.join(", ")} }`;
  }
  return escapeJsonString(formatSplTypeForToml(splT));
}

/**
 * Serializes a per-file `SignatureCatalog` (and optional `[workflow]` prompt)
 * into clean, readable TOML for `<stem>.toml` sidecars.
 */
export function serializeSidecarCatalogToml(
  catalog: SignatureCatalog,
  opts?: { prompt?: string; model?: string }
): string {
  const sections: string[] = [];

  if (opts?.prompt) {
    const safePrompt = opts.prompt.replace(/"""/g, '\\"\\"\\"');
    const wfLines = ["[workflow]", `prompt = """\n${safePrompt.trim()}\n"""`];
    if (opts.model) wfLines.push(`model = ${escapeJsonString(opts.model)}`);
    sections.push(wfLines.join("\n"));
  }

  const modelKeys = Object.keys(catalog.models).sort();
  if (modelKeys.length > 0) {
    const lines = ["[models]"];
    for (const k of modelKeys) {
      lines.push(`${k} = ${escapeJsonString(catalog.models[k].model)}`);
    }
    sections.push(lines.join("\n"));
  }

  const decKeys = Object.keys(catalog.decisions).sort();
  if (decKeys.length > 0) {
    const lines = ["[decisions]"];
    for (const k of decKeys) {
      lines.push(`${k} = ${escapeJsonString(catalog.decisions[k].model)}`);
    }
    sections.push(lines.join("\n"));
  }

  if (catalog.web.search.enabled || catalog.web.fetch.enabled) {
    if (catalog.web.search.enabled) {
      sections.push(
        ["[web.search]", "enabled = true", `max_results_cap = ${catalog.web.search.max_results_cap}`].join("\n")
      );
    }
    if (catalog.web.fetch.enabled) {
      const doms = catalog.web.fetch.allowed_domains.map(escapeJsonString).join(", ");
      const meths = catalog.web.fetch.allowed_methods.map(escapeJsonString).join(", ");
      sections.push(
        [
          "[web.fetch]",
          "enabled = true",
          `allowed_domains = [${doms}]`,
          `allowed_methods = [${meths}]`,
        ].join("\n")
      );
    }
  }

  const fsKeys = Object.keys(catalog.fs_roots).sort();
  for (const root of fsKeys) {
    const cfg = catalog.fs_roots[root];
    const perms = cfg.permissions.map(escapeJsonString).join(", ");
    sections.push([`[fs.${root}]`, `permissions = [${perms}]`].join("\n"));
  }

  if (catalog.env && catalog.env.allow.length > 0) {
    const vars = catalog.env.allow.map(escapeJsonString).join(", ");
    sections.push(["[env]", `allow = [${vars}]`].join("\n"));
  }

  for (const shName of Object.keys(catalog.shell_profiles).sort()) {
    const sh = catalog.shell_profiles[shName];
    const lines = [
      `[shell.${shName}]`,
      `command = ${escapeJsonString(sh.command)}`,
      `cwd_root = ${escapeJsonString(sh.cwd_root)}`,
      `args = ${formatParamsSchemaForToml(sh.params_schema)}`,
    ];
    if (sh.timeout_ms) lines.push(`timeout_ms = ${sh.timeout_ms}`);
    if (sh.env_allowlist.length > 0) {
      lines.push(`env_allowlist = [${sh.env_allowlist.map(escapeJsonString).join(", ")}]`);
    }
    sections.push(lines.join("\n"));
  }

  for (const toolName of Object.keys(catalog.js_tools).sort()) {
    const t = catalog.js_tools[toolName];
    const lines = [
      `[tools.${toolName}]`,
      `args = ${formatParamsSchemaForToml(t.params_schema)}`,
      `returns = ${formatResultSchemaForToml(t.result_schema)}`,
    ];
    if (t.timeout_ms) lines.push(`timeout_ms = ${t.timeout_ms}`);
    if (t.description) lines.push(`description = ${escapeJsonString(t.description)}`);
    sections.push(lines.join("\n"));
  }

  for (const srv of Object.keys(catalog.mcp_tools).sort()) {
    for (const toolName of Object.keys(catalog.mcp_tools[srv]).sort()) {
      const t = catalog.mcp_tools[srv][toolName];
      const lines = [
        `[mcp.${srv}.${toolName}]`,
        `args = ${formatParamsSchemaForToml(t.params_schema)}`,
        `returns = ${formatResultSchemaForToml(t.result_schema)}`,
      ];
      if (t.timeout_ms) lines.push(`timeout_ms = ${t.timeout_ms}`);
      if (t.description) lines.push(`description = ${escapeJsonString(t.description)}`);
      sections.push(lines.join("\n"));
    }
  }

  return sections.join("\n\n") + (sections.length > 0 ? "\n" : "");
}

export interface CreateSplFileOptions {
  outPath: string;
  prompt: string;
  projectDir: string;
  manifest: PackageManifest;
  manifestPath?: string;
  audit: ProjectAuditResult;
  directDeps: string[];
  client: OpenAiClientLike;
  model: string;
  capabilityFlags?: CliCapabilityFlags;
  inheritCatalog?: boolean;
  saveToml?: boolean;
  noSidecar?: boolean;
  force?: boolean;
  dryRun?: boolean;
  isLibrary?: boolean;
  maxAttempts?: number;
  temperature?: number;
  stream?: boolean;
  onProgress?: (event: TranslateProgressEvent) => void;
}

export interface CreateSplFileResult {
  outPath: string;
  sidecarPath?: string;
  sidecarWritten: boolean;
  sidecarContent?: string;
  source: string;
  translateResult: TranslateResult;
  linked?: LinkedProjectCheckResult;
  effectiveCatalog: SignatureCatalog;
}

/**
 * Generates a brand-new verified `.spl` module directly from a CLI prompt (and optional
 * least-privilege capability flags) without requiring a hand-authored `.toml` or `.txt` file.
 */
export async function createSplFileWithAi(opts: CreateSplFileOptions): Promise<CreateSplFileResult> {
  const absOut = path.resolve(opts.outPath);
  if (fs.existsSync(absOut) && !opts.force) {
    throw new Error(
      `File '${opts.outPath}' already exists. Pass --force to overwrite, or use 'spl refactor' to modify an existing function.`
    );
  }

  const hostCatalog = opts.manifest.catalog;
  const hostHasCeiling = !isCatalogEmpty(hostCatalog);
  const capFlags = opts.capabilityFlags ?? {};
  const hasExplicitFlags = hasAnyCliCapabilityFlags(capFlags);
  const existingSidecar = findSidecarCatalogForSpl(absOut, opts.manifestPath);

  let effectiveCatalog: SignatureCatalog;
  let shouldWriteSidecar = false;
  let existingSidecarUsed: string | undefined;

  if (hasExplicitFlags) {
    effectiveCatalog = buildCatalogFromCliFlags(capFlags, hostCatalog, opts.model);
    shouldWriteSidecar = !opts.noSidecar;
  } else if (existingSidecar && fs.existsSync(existingSidecar)) {
    effectiveCatalog = parseCatalogText(fs.readFileSync(existingSidecar, "utf8"), existingSidecar);
    if (hostHasCeiling) {
      validateCatalogWithinCeiling(path.basename(existingSidecar), effectiveCatalog, hostCatalog);
    }
    existingSidecarUsed = existingSidecar;
  } else if (opts.inheritCatalog) {
    effectiveCatalog = hostCatalog;
  } else {
    // Least-privilege default: pure module (0 capabilities)
    effectiveCatalog = createEmptyCatalog();
  }

  if (opts.saveToml && !opts.noSidecar) {
    shouldWriteSidecar = true;
  }

  const sidecarPath = path.join(path.dirname(absOut), `${path.basename(absOut, ".spl")}.toml`);
  const sidecarContent = shouldWriteSidecar
    ? serializeSidecarCatalogToml(effectiveCatalog, {
        ...(opts.saveToml ? { prompt: opts.prompt, model: opts.model } : {}),
      })
    : undefined;

  const sib = collectSiblingImportsForTranslate(opts.projectDir, opts.manifest, {
    excludeFilePath: absOut,
  });
  const mergedModules: Record<string, string[]> = {
    ...opts.audit.importedModules,
    ...sib.importedModules,
  };
  const mergedSigs = [...opts.audit.importedSignatures, ...sib.importedSignatures];
  const isLibrary =
    opts.isLibrary ??
    Boolean(opts.manifest.package?.kind === "lib" || (opts.manifest.package && !opts.manifest.entry));

  // If we generated a temporary in-memory sidecar catalog from CLI flags, validate against it directly
  let lastLinked: LinkedProjectCheckResult | undefined;
  const checkSourceFn = (code: string): CheckResult => {
    const linked = linkAndCheckSource(code, hasExplicitFlags ? effectiveCatalog : hostCatalog, opts.audit, opts.directDeps, {
      projectDir: opts.projectDir,
      rootManifest: hasExplicitFlags
        ? { ...opts.manifest, catalog: effectiveCatalog }
        : opts.manifest,
      entryFilePath: absOut,
      manifestPath: opts.manifestPath,
      entryCatalogPath: existingSidecarUsed,
    });
    lastLinked = linked;
    return linked;
  };

  // Suggest desired module name matching the target filename stem
  const targetStem = path.basename(absOut, ".spl").replace(/[^A-Za-z0-9_]/g, "_");
  const enrichedProse = `${opts.prompt.trim()}\n\nTarget module name: \`module ${targetStem};\``;

  const translateResult = await translateProseToSpl({
    prose: enrichedProse,
    catalog: effectiveCatalog,
    client: opts.client,
    model: opts.model,
    importedModules: Object.keys(mergedModules).length > 0 ? mergedModules : undefined,
    importedSignatures: mergedSigs.length > 0 ? mergedSigs : undefined,
    isLibrary,
    checkSourceFn,
    maxAttempts: opts.maxAttempts ?? 3,
    temperature: opts.temperature,
    stream: opts.stream,
    onProgress: opts.onProgress,
  });

  const formatted = formatSplSource(translateResult.source);

  let sidecarWritten = false;
  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, formatted, "utf8");
    if (shouldWriteSidecar && sidecarContent && sidecarContent.trim().length > 0) {
      fs.writeFileSync(sidecarPath, sidecarContent, "utf8");
      sidecarWritten = true;
    }
  }

  return {
    outPath: absOut,
    ...(shouldWriteSidecar && sidecarContent?.trim() ? { sidecarPath } : {}),
    sidecarWritten,
    sidecarContent,
    source: formatted,
    translateResult,
    linked: lastLinked,
    effectiveCatalog,
  };
}
