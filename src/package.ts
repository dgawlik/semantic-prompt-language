import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
  EmbeddedWorkflowConfig,
  FsPermission,
  SignatureCatalog,
  WebMethod,
  computeCatalogSha256,
  createEmptyCatalog,
  describeCatalogCapabilities,
  extractWorkflowConfig,
  extractWorkflowsConfig,
  isCatalogEmpty,
  mergeSignatureCatalogs,
  parseCatalogText,
  validateCatalogWithinCeiling,
  validateSignatureCatalog,
} from "./catalog.js";
import { canonicalJsonStringify, escapeJsonString, sha256Hex, sortKeysCodePoint } from "./canonical.js";
import { matchDomainPattern } from "./host/web_adapter.js";
import { parseToml } from "./toml.js";

export type PackageKind = "app" | "lib";

export interface EntryConfig {
  /** Relative path to the entry `.spl` file (e.g. `"src/main.spl"`). */
  file: string;
  /** Optional default function name to invoke when the entry file is a named module. */
  fn?: string;
  /** Optional default inputs / arguments for `spl run`. */
  inputs?: Record<string, unknown>;
}

export interface PackageMetadata {
  name: string;
  version: string;
  kind?: PackageKind;
  spl_version: "5";
  description?: string;
  license?: string;
  entry?: string;
}

export interface DependencyFsGrant {
  hostRoot: string;
  permissions: FsPermission[];
}

export interface DependencyWebFetchGrant {
  domains?: string[];
  methods?: WebMethod[];
}

export interface DependencyGrant {
  models?: Record<string, string>; // depProfile -> hostProfile
  decisions?: Record<string, string>; // depProfile -> hostProfile
  fs?: Record<string, DependencyFsGrant>; // depRoot -> { hostRoot, permissions }
  web?: {
    search?: boolean | number;
    fetch?: boolean | string[] | DependencyWebFetchGrant;
  };
  env?: string[];
  shell?: Record<string, string>; // depProfile -> hostProfile
  tools?: string[];
  mcp?: Record<string, string[]>; // server -> tool names
}

export interface DependencySpec {
  name: string;
  version?: string;
  path?: string;
  git?: string;
  tag?: string;
  rev?: string;
  branch?: string;
  registry?: string;
  grant?: DependencyGrant;
}

export interface PackageManifest {
  package?: PackageMetadata;
  kind?: PackageKind;
  entry?: EntryConfig;
  exports: { modules: string[] };
  requires?: Record<string, unknown>;
  dependencies: Record<string, DependencySpec>;
  catalog: SignatureCatalog;
  workflow?: EmbeddedWorkflowConfig;
  workflows?: EmbeddedWorkflowConfig[];
}

export interface ProfileRemap {
  models: Record<string, string>;
  decisions: Record<string, string>;
  fs: Record<string, string>;
  shell: Record<string, string>;
}

export interface AttenuatedCatalogResult {
  catalog: SignatureCatalog;
  remap: ProfileRemap;
}

export interface LockPackageEntry {
  name: string;
  version: string;
  source: string;
  sha256: string;
  capabilities_sha256?: string;
  capabilities: string[];
  dependencies: string[];
}

export interface VendoredPackageReceipt {
  name: string;
  version: string;
  source: string;
  source_sha256: string;
  capabilities_sha256: string;
  declared_capabilities: string[];
  imported_at: string;
}

export const VENDOR_RECEIPT_FILENAME = ".spl-import.json";
export const DEPENDENCIES_DIR_NAME = "dependencies";

export interface SplLockfile {
  lock_version: 1;
  packages: LockPackageEntry[];
}

export interface ResolvedPackage {
  name: string;
  version: string;
  source: string;
  dir: string;
  sha256: string;
  capabilitiesSha256: string;
  manifest: PackageManifest;
  moduleFiles: PackageModuleFile[];
  attenuatedCatalog: SignatureCatalog;
  remap: ProfileRemap;
  dependencies: string[];
}

export interface SparseIndexVersionEntry {
  name: string;
  version: string;
  sha256: string;
  filename: string;
  spl_version: "5";
  description?: string;
  dependencies: Record<string, string>;
}

export interface SparseIndexFile {
  name: string;
  versions: SparseIndexVersionEntry[];
}

export interface SplPkgArchive {
  format: "splpkg-v1";
  name: string;
  version: string;
  sha256: string;
  files: Record<string, string>;
}

const READ_PERMS: FsPermission[] = ["read", "exists", "list", "stat"];
const READWRITE_PERMS: FsPermission[] = ["read", "write", "append", "exists", "list", "stat"];

export function getDefaultSplCacheDir(): string {
  return process.env.SPL_CACHE_DIR
    ? path.resolve(process.env.SPL_CACHE_DIR)
    : path.join(os.homedir(), ".spl", "cache");
}

function normalizeFsPerms(raw: unknown, label: string): FsPermission[] {
  if (raw === "read" || raw === "ro") return [...READ_PERMS];
  if (raw === "readwrite" || raw === "rw" || raw === "write") return [...READWRITE_PERMS];
  if (Array.isArray(raw)) return raw.map(String) as FsPermission[];
  throw new Error(`${label}: expected "read", "readwrite", or permission array`);
}

function parseDependencyGrant(depName: string, raw: unknown): DependencyGrant | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`dependencies.${depName}.grant: must be a table`);
  }
  const o = raw as Record<string, unknown>;
  const grant: DependencyGrant = {};

  if (o.models && typeof o.models === "object" && !Array.isArray(o.models)) {
    grant.models = {};
    for (const [k, v] of Object.entries(o.models as Record<string, unknown>)) {
      grant.models[k] = String(v);
    }
  }
  if (o.decisions && typeof o.decisions === "object" && !Array.isArray(o.decisions)) {
    grant.decisions = {};
    for (const [k, v] of Object.entries(o.decisions as Record<string, unknown>)) {
      grant.decisions[k] = String(v);
    }
  }
  if (o.fs && typeof o.fs === "object" && !Array.isArray(o.fs)) {
    grant.fs = {};
    for (const [depRoot, val] of Object.entries(o.fs as Record<string, unknown>)) {
      if (typeof val === "string" || Array.isArray(val)) {
        grant.fs[depRoot] = {
          hostRoot: depRoot,
          permissions: normalizeFsPerms(val, `dependencies.${depName}.grant.fs.${depRoot}`),
        };
      } else if (val && typeof val === "object") {
        const fo = val as Record<string, unknown>;
        grant.fs[depRoot] = {
          hostRoot: typeof fo.root === "string" ? fo.root : depRoot,
          permissions: normalizeFsPerms(
            fo.permissions ?? "read",
            `dependencies.${depName}.grant.fs.${depRoot}`
          ),
        };
      }
    }
  }
  if (o.web && typeof o.web === "object" && !Array.isArray(o.web)) {
    const wo = o.web as Record<string, unknown>;
    grant.web = {};
    if (typeof wo.search === "boolean" || typeof wo.search === "number") {
      grant.web.search = wo.search;
    }
    if (typeof wo.fetch === "boolean") {
      grant.web.fetch = wo.fetch;
    } else if (Array.isArray(wo.fetch)) {
      grant.web.fetch = wo.fetch.map(String);
    } else if (wo.fetch && typeof wo.fetch === "object") {
      const fo = wo.fetch as Record<string, unknown>;
      const fg: DependencyWebFetchGrant = {};
      const doms = fo.domains ?? fo.allowed_domains;
      if (Array.isArray(doms)) fg.domains = doms.map(String);
      const meths = fo.methods ?? fo.allowed_methods;
      if (Array.isArray(meths)) fg.methods = meths.map(String) as WebMethod[];
      grant.web.fetch = fg;
    }
  }
  if (o.env !== undefined) {
    if (Array.isArray(o.env)) {
      grant.env = o.env.map(String);
    } else if (o.env && typeof o.env === "object") {
      const eo = o.env as Record<string, unknown>;
      const allow = eo.allow ?? eo.allowlist;
      if (Array.isArray(allow)) grant.env = allow.map(String);
    }
  }
  if (o.shell && typeof o.shell === "object" && !Array.isArray(o.shell)) {
    grant.shell = {};
    for (const [k, v] of Object.entries(o.shell as Record<string, unknown>)) {
      grant.shell[k] = String(v);
    }
  }
  if (Array.isArray(o.tools)) {
    grant.tools = o.tools.map(String);
  }
  if (o.mcp && typeof o.mcp === "object" && !Array.isArray(o.mcp)) {
    grant.mcp = {};
    for (const [srv, tools] of Object.entries(o.mcp as Record<string, unknown>)) {
      if (Array.isArray(tools)) {
        grant.mcp[srv] = tools.map(String);
      }
    }
  }

  return grant;
}

function parseDependencySpec(name: string, raw: unknown): DependencySpec {
  if (typeof raw === "string") {
    return { name, version: raw };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`dependencies.${name}: expected version string or dependency table`);
  }
  const o = raw as Record<string, unknown>;
  const spec: DependencySpec = { name };
  if (typeof o.version === "string") spec.version = o.version;
  if (typeof o.path === "string") spec.path = o.path;
  if (typeof o.git === "string") spec.git = o.git;
  if (typeof o.tag === "string") spec.tag = o.tag;
  if (typeof o.rev === "string") spec.rev = o.rev;
  if (typeof o.branch === "string") spec.branch = o.branch;
  if (typeof o.registry === "string") spec.registry = o.registry;
  spec.grant = parseDependencyGrant(name, o.grant);
  if (!spec.version && !spec.path && !spec.git) {
    throw new Error(`dependencies.${name}: specify 'version', 'path', or 'git'`);
  }
  return spec;
}

/**
 * Parses a unified `spl.toml` (or `catalog.toml`) manifest containing package metadata,
 * exports, dependencies (with capability grants), Signature Catalog, and optional `[workflow]`.
 */
export function parsePackageManifestText(text: string, filePath?: string): PackageManifest {
  const isJson =
    (filePath !== undefined && filePath.toLowerCase().endsWith(".json")) ||
    text.trimStart().startsWith("{");
  const raw = (isJson ? JSON.parse(text) : parseToml(text)) as Record<string, unknown>;

  let pkg: PackageMetadata | undefined;
  if (raw.package && typeof raw.package === "object" && !Array.isArray(raw.package)) {
    const p = raw.package as Record<string, unknown>;
    if (typeof p.name !== "string" || !p.name.trim()) {
      throw new Error("package.name: must be a non-empty string");
    }
    if (typeof p.version !== "string" || !p.version.trim()) {
      throw new Error("package.version: must be a non-empty semver string");
    }
    let pkgKind: PackageKind | undefined;
    if (p.kind !== undefined) {
      if (p.kind === "app" || p.kind === "lib" || p.kind === "library") {
        pkgKind = p.kind === "library" ? "lib" : p.kind;
      } else {
        throw new Error(`package.kind: expected "app" or "lib", got ${JSON.stringify(p.kind)}`);
      }
    }
    pkg = {
      name: p.name.trim(),
      version: p.version.trim(),
      ...(pkgKind ? { kind: pkgKind } : {}),
      spl_version: "5",
      ...(typeof p.description === "string" ? { description: p.description } : {}),
      ...(typeof p.license === "string" ? { license: p.license } : {}),
      ...(typeof p.entry === "string" ? { entry: p.entry } : {}),
    };
  }

  let entry: EntryConfig | undefined;
  if (raw.entry !== undefined) {
    if (typeof raw.entry === "string" && raw.entry.trim()) {
      entry = { file: raw.entry.trim() };
    } else if (raw.entry && typeof raw.entry === "object" && !Array.isArray(raw.entry)) {
      const e = raw.entry as Record<string, unknown>;
      const rawFile = e.file ?? e.path ?? e.main;
      if (typeof rawFile !== "string" || !rawFile.trim()) {
        throw new Error("[entry].file: must be a non-empty .spl file path (e.g. file = \"src/main.spl\")");
      }
      const rawFn = e.fn ?? e.function;
      const rawInputs =
        e.inputs && typeof e.inputs === "object" && !Array.isArray(e.inputs)
          ? (e.inputs as Record<string, unknown>)
          : undefined;
      entry = {
        file: rawFile.trim(),
        ...(typeof rawFn === "string" && rawFn.trim() ? { fn: rawFn.trim() } : {}),
        ...(rawInputs ? { inputs: rawInputs } : {}),
      };
    } else {
      throw new Error("[entry]: expected a table with 'file = \"...\"' or a path string");
    }
  } else if (pkg?.entry) {
    entry = { file: pkg.entry };
  }

  let modules: string[] = [];
  if (raw.exports && typeof raw.exports === "object" && !Array.isArray(raw.exports)) {
    const ex = raw.exports as Record<string, unknown>;
    if (Array.isArray(ex.modules)) {
      modules = ex.modules.map(String);
    }
  }

  const inferredKind: PackageKind | undefined =
    pkg?.kind ?? (entry ? "app" : modules.length > 0 ? "lib" : undefined);

  const dependencies: Record<string, DependencySpec> = {};
  if (raw.dependencies && typeof raw.dependencies === "object" && !Array.isArray(raw.dependencies)) {
    for (const [k, v] of Object.entries(raw.dependencies as Record<string, unknown>)) {
      dependencies[k] = parseDependencySpec(k, v);
    }
  }

  const requires =
    raw.requires && typeof raw.requires === "object" && !Array.isArray(raw.requires)
      ? (raw.requires as Record<string, unknown>)
      : undefined;

  return {
    ...(pkg ? { package: pkg } : {}),
    ...(inferredKind ? { kind: inferredKind } : {}),
    ...(entry ? { entry } : {}),
    exports: { modules },
    ...(requires ? { requires } : {}),
    dependencies,
    catalog: validateSignatureCatalog(raw),
    workflow: extractWorkflowConfig(raw),
    workflows: extractWorkflowsConfig(raw),
  };
}

/**
 * Resolves the entry point of a package manifest (`[entry]` takes priority over
 * legacy `[workflow].output` / `[[workflows]]`).
 */
export function resolveManifestEntry(
  manifest: PackageManifest,
  manifestPath: string
): { filePath?: string; fn?: string; inputs?: Record<string, unknown>; fromEntryTable: boolean } {
  const baseDir = path.dirname(path.resolve(manifestPath));
  if (manifest.entry?.file) {
    let resolved = path.resolve(baseDir, manifest.entry.file);
    if (!fs.existsSync(resolved) && !manifest.entry.file.includes("/") && !manifest.entry.file.includes("\\")) {
      const inSrc = path.resolve(baseDir, "src", manifest.entry.file);
      if (fs.existsSync(inSrc)) resolved = inSrc;
    }
    return {
      filePath: resolved,
      fn: manifest.entry.fn,
      inputs: manifest.entry.inputs,
      fromEntryTable: true,
    };
  }
  const legacyWf = manifest.workflow ?? manifest.workflows?.[manifest.workflows.length - 1];
  if (legacyWf?.output) {
    return {
      filePath: path.resolve(baseDir, legacyWf.output),
      inputs: legacyWf.inputs,
      fromEntryTable: false,
    };
  }
  return { fromEntryTable: false };
}

/**
 * Constructs an attenuated `SignatureCatalog` for a dependency package.
 * By default (no `grant`), a dependency receives ZERO capabilities (pure computation only).
 * Every granted capability MUST be a strict subset of `hostCatalog` (no privilege escalation).
 */
export function buildAttenuatedCatalog(
  depName: string,
  hostCatalog: SignatureCatalog,
  grant?: DependencyGrant
): AttenuatedCatalogResult {
  const cat = createEmptyCatalog();
  const remap: ProfileRemap = { models: {}, decisions: {}, fs: {}, shell: {} };
  if (!grant) {
    return { catalog: cat, remap };
  }

  // Models (with profile remapping)
  for (const [depProf, hostProf] of Object.entries(grant.models ?? {})) {
    const cfg = hostCatalog.models[hostProf];
    if (!cfg) {
      throw new Error(
        `Capability grant error for '${depName}': host catalog does not declare model profile '${hostProf}'`
      );
    }
    cat.models[depProf] = { ...cfg };
    remap.models[depProf] = hostProf;
  }

  // Decisions (with profile remapping)
  for (const [depProf, hostProf] of Object.entries(grant.decisions ?? {})) {
    const cfg = hostCatalog.decisions[hostProf];
    if (!cfg) {
      throw new Error(
        `Capability grant error for '${depName}': host catalog does not declare decision profile '${hostProf}'`
      );
    }
    cat.decisions[depProf] = { ...cfg };
    remap.decisions[depProf] = hostProf;
  }

  // FS roots (must be subset of host permissions)
  for (const [depRoot, fsGrant] of Object.entries(grant.fs ?? {})) {
    const hostRootCfg = hostCatalog.fs_roots[fsGrant.hostRoot];
    if (!hostRootCfg) {
      throw new Error(
        `Capability grant error for '${depName}': host catalog does not declare fs root '${fsGrant.hostRoot}'`
      );
    }
    const hostPerms = new Set(hostRootCfg.permissions);
    for (const perm of fsGrant.permissions) {
      const ok =
        perm === "walk"
          ? hostPerms.has("walk") || (hostPerms.has("list") && hostPerms.has("stat"))
          : hostPerms.has(perm);
      if (!ok) {
        throw new Error(
          `Capability grant error for '${depName}': cannot grant fs '${perm}' on '${fsGrant.hostRoot}' (host lacks permission)`
        );
      }
    }
    cat.fs_roots[depRoot] = {
      permissions: [...fsGrant.permissions],
      max_file_bytes: hostRootCfg.max_file_bytes,
    };
    remap.fs[depRoot] = fsGrant.hostRoot;
  }

  // Web search & fetch (subset of host policy)
  if (grant.web) {
    if (grant.web.search) {
      if (!hostCatalog.web.search.enabled) {
        throw new Error(`Capability grant error for '${depName}': host catalog disables web.search`);
      }
      const reqCap = typeof grant.web.search === "number" ? grant.web.search : hostCatalog.web.search.max_results_cap;
      cat.web.search = {
        enabled: true,
        max_results_cap: Math.min(reqCap, hostCatalog.web.search.max_results_cap),
      };
    }
    if (grant.web.fetch) {
      if (!hostCatalog.web.fetch.enabled) {
        throw new Error(`Capability grant error for '${depName}': host catalog disables web.fetch`);
      }
      let requestedDomains: string[];
      let requestedMethods: WebMethod[] = [...hostCatalog.web.fetch.allowed_methods];
      if (grant.web.fetch === true) {
        requestedDomains = [...hostCatalog.web.fetch.allowed_domains];
      } else if (Array.isArray(grant.web.fetch)) {
        requestedDomains = [...grant.web.fetch];
      } else {
        requestedDomains = grant.web.fetch.domains
          ? [...grant.web.fetch.domains]
          : [...hostCatalog.web.fetch.allowed_domains];
        if (grant.web.fetch.methods) {
          for (const m of grant.web.fetch.methods) {
            if (!hostCatalog.web.fetch.allowed_methods.includes(m)) {
              throw new Error(
                `Capability grant error for '${depName}': web.fetch method '${m}' exceeds host allowed_methods`
              );
            }
          }
          requestedMethods = [...grant.web.fetch.methods];
        }
      }
      if (requestedDomains.length > 0) {
        for (const dom of requestedDomains) {
          if (dom === "*" && !hostCatalog.web.fetch.allowed_domains.includes("*")) {
            throw new Error(
              `Capability grant error for '${depName}': cannot grant wildcard web.fetch domain '*' when host restricts allowed_domains`
            );
          }
          const testHost = dom.startsWith("*.") ? `sub.${dom.slice(2)}` : dom;
          const allowedByHost =
            dom === "*"
              ? hostCatalog.web.fetch.allowed_domains.includes("*")
              : hostCatalog.web.fetch.allowed_domains.some((pat) => matchDomainPattern(testHost, pat));
          if (!allowedByHost) {
            throw new Error(
              `Capability grant error for '${depName}': web.fetch domain '${dom}' exceeds host allowed_domains`
            );
          }
        }
        cat.web.fetch = {
          ...hostCatalog.web.fetch,
          enabled: true,
          allowed_domains: requestedDomains,
          allowed_methods: requestedMethods,
        };
      }
    }
  }

  // Env allowlist (subset of host env allowlist if host defines one)
  if (grant.env) {
    if (hostCatalog.env) {
      for (const k of grant.env) {
        if (!hostCatalog.env.allow.includes(k)) {
          throw new Error(
            `Capability grant error for '${depName}': env variable '${k}' is not allowed by host [env].allow`
          );
        }
      }
    }
    cat.env = { allow: [...grant.env] };
  } else if (hostCatalog.env) {
    // When host restricts [env], ungranted dependencies get empty env allowlist
    cat.env = { allow: [] };
  }

  // Shell profiles
  for (const [depProf, hostProf] of Object.entries(grant.shell ?? {})) {
    const cfg = hostCatalog.shell_profiles[hostProf];
    if (!cfg) {
      throw new Error(
        `Capability grant error for '${depName}': host catalog does not declare shell profile '${hostProf}'`
      );
    }
    cat.shell_profiles[depProf] = { ...cfg };
    remap.shell[depProf] = hostProf;
  }

  // JS tools
  for (const toolName of grant.tools ?? []) {
    const cfg = hostCatalog.js_tools[toolName];
    if (!cfg) {
      throw new Error(`Capability grant error for '${depName}': host catalog does not declare tool '${toolName}'`);
    }
    cat.js_tools[toolName] = { ...cfg };
  }

  // MCP tools
  for (const [srv, tools] of Object.entries(grant.mcp ?? {})) {
    const hostSrv = hostCatalog.mcp_tools[srv];
    if (!hostSrv) {
      throw new Error(`Capability grant error for '${depName}': host catalog does not declare MCP server '${srv}'`);
    }
    cat.mcp_tools[srv] = {};
    for (const t of tools) {
      if (!hostSrv[t]) {
        throw new Error(`Capability grant error for '${depName}': host catalog does not declare MCP tool '${srv}.${t}'`);
      }
      cat.mcp_tools[srv][t] = { ...hostSrv[t] };
    }
  }

  return { catalog: cat, remap };
}

/**
 * Verifies that every capability declared in a dependency package's own manifest
 * (`spl.toml` / `catalog.toml`) is explicitly granted by the host in
 * `[dependencies.<depName>.grant.*]`. Prevents a dependency manifest from silently
 * introducing capabilities that are not approved by the host.
 */
export function validateDependencyDeclaredCapabilities(
  depName: string,
  depCatalog: SignatureCatalog,
  attenuatedCatalog: SignatureCatalog,
  grant?: DependencyGrant
): void {
  const ungranted: string[] = [];

  for (const prof of Object.keys(depCatalog.models)) {
    if (!attenuatedCatalog.models[prof]) {
      ungranted.push(`model '${prof}' (grant via [dependencies.${depName}.grant.models])`);
    }
  }
  for (const prof of Object.keys(depCatalog.decisions)) {
    if (!attenuatedCatalog.decisions[prof]) {
      ungranted.push(`decision '${prof}' (grant via [dependencies.${depName}.grant.decisions])`);
    }
  }
  for (const [root, depFs] of Object.entries(depCatalog.fs_roots)) {
    const grantedFs = attenuatedCatalog.fs_roots[root];
    if (!grantedFs) {
      ungranted.push(`fs root '${root}' (grant via [dependencies.${depName}.grant.fs])`);
    } else {
      const grantedSet = new Set(grantedFs.permissions);
      const missing = depFs.permissions.filter((p) =>
        p === "walk"
          ? !(grantedSet.has("walk") || (grantedSet.has("list") && grantedSet.has("stat")))
          : !grantedSet.has(p)
      );
      if (missing.length > 0) {
        ungranted.push(
          `fs root '${root}' permissions [${missing.join(", ")}] (grant via [dependencies.${depName}.grant.fs])`
        );
      }
    }
  }
  if (depCatalog.web.search.enabled && !attenuatedCatalog.web.search.enabled) {
    ungranted.push(`web.search (grant via [dependencies.${depName}.grant.web] search = true)`);
  }
  if (depCatalog.web.fetch.enabled) {
    if (!attenuatedCatalog.web.fetch.enabled) {
      ungranted.push(
        `web.fetch (domains: ${depCatalog.web.fetch.allowed_domains.join(", ") || "none"}, methods: ${depCatalog.web.fetch.allowed_methods.join(", ")}) (grant via [dependencies.${depName}.grant.web.fetch])`
      );
    } else {
      const missingMethods = depCatalog.web.fetch.allowed_methods.filter(
        (m) => !attenuatedCatalog.web.fetch.allowed_methods.includes(m)
      );
      if (missingMethods.length > 0) {
        ungranted.push(
          `web.fetch methods [${missingMethods.join(", ")}] (grant via [dependencies.${depName}.grant.web.fetch])`
        );
      }
      if (
        depCatalog.web.fetch.allowed_domains.length > 0 &&
        !depCatalog.web.fetch.allowed_domains.includes("*")
      ) {
        const hasOverlap = attenuatedCatalog.web.fetch.allowed_domains.some(
          (gDom) =>
            gDom === "*" ||
            depCatalog.web.fetch.allowed_domains.some((dDom) => {
              const testHost = gDom.startsWith("*.") ? `sub.${gDom.slice(2)}` : gDom;
              return matchDomainPattern(testHost, dDom);
            })
        );
        if (!hasOverlap) {
          ungranted.push(
            `web.fetch domains [${depCatalog.web.fetch.allowed_domains.join(", ")}] (none matched by granted domains [${attenuatedCatalog.web.fetch.allowed_domains.join(", ")}])`
          );
        }
      }
    }
  }
  if (depCatalog.env && depCatalog.env.allow.length > 0) {
    const grantedEnv = new Set(grant?.env ?? []);
    const missingEnv = depCatalog.env.allow.filter((k) => !grantedEnv.has(k));
    if (missingEnv.length > 0) {
      ungranted.push(
        `env [${missingEnv.join(", ")}] (grant via [dependencies.${depName}.grant.env])`
      );
    }
  }
  for (const prof of Object.keys(depCatalog.shell_profiles)) {
    if (!attenuatedCatalog.shell_profiles[prof]) {
      ungranted.push(`shell profile '${prof}' (grant via [dependencies.${depName}.grant.shell])`);
    }
  }
  for (const tool of Object.keys(depCatalog.js_tools)) {
    if (!attenuatedCatalog.js_tools[tool]) {
      ungranted.push(`tool '${tool}' (grant via [dependencies.${depName}.grant].tools)`);
    }
  }
  for (const [srv, tools] of Object.entries(depCatalog.mcp_tools)) {
    for (const tool of Object.keys(tools)) {
      if (!attenuatedCatalog.mcp_tools[srv]?.[tool]) {
        ungranted.push(`mcp tool '${srv}.${tool}' (grant via [dependencies.${depName}.grant.mcp])`);
      }
    }
  }

  if (ungranted.length > 0) {
    throw new Error(
      `Capability audit error for dependency '${depName}': package manifest declares ungranted capabilities:\n  - ${ungranted.join("\n  - ")}`
    );
  }
}

export interface PackageModuleFile {
  relPath: string;
  source: string;
  sidecarCatalogPath?: string;
}

/**
 * Finds an optional per-file capability sidecar `<stem>.toml` next to `<stem>.spl`
 * (ignoring `rootManifestPath`, `spl.toml`, and `catalog.toml`).
 */
export function findSidecarCatalogForSpl(splAbsPath: string, rootManifestPath?: string): string | undefined {
  const absSpl = path.resolve(splAbsPath);
  const dir = path.dirname(absSpl);
  const stem = path.basename(absSpl, path.extname(absSpl));
  const candidate = path.join(dir, `${stem}.toml`);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return undefined;
  if (rootManifestPath && path.resolve(candidate) === path.resolve(rootManifestPath)) {
    return undefined;
  }
  const baseLower = path.basename(candidate).toLowerCase();
  if (baseLower === "spl.toml" || baseLower === "catalog.toml") {
    return undefined;
  }
  return candidate;
}

/**
 * Discovers exported `.spl` files for a package directory.
 * Uses `[exports].modules` if declared, else `src/*.spl`, else `*.spl` in package root.
 */
export function discoverPackageModuleFiles(
  pkgDir: string,
  manifest: PackageManifest,
  rootManifestPath?: string
): PackageModuleFile[] {
  let relPaths: string[] = [];
  if (manifest.exports.modules.length > 0) {
    relPaths = [...manifest.exports.modules];
  } else {
    const srcDir = path.join(pkgDir, "src");
    if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
      relPaths = fs
        .readdirSync(srcDir)
        .filter((f) => f.endsWith(".spl"))
        .map((f) => `src/${f}`);
    } else {
      relPaths = fs.readdirSync(pkgDir).filter((f) => f.endsWith(".spl"));
    }
  }
  const sorted = sortKeysCodePoint(relPaths.map((p) => p.replace(/\\/g, "/")));
  return sorted.map((relPath) => {
    const full = path.resolve(pkgDir, relPath);
    if (!fs.existsSync(full)) {
      throw new Error(`Exported module file '${relPath}' not found in '${pkgDir}'`);
    }
    const raw = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const sidecarCatalogPath = findSidecarCatalogForSpl(full, rootManifestPath);
    return { relPath, source: raw, ...(sidecarCatalogPath ? { sidecarCatalogPath } : {}) };
  });
}

export function computePackageContentSha256(files: Record<string, string>): string {
  const normalized: Record<string, string> = {};
  for (const k of sortKeysCodePoint(Object.keys(files))) {
    normalized[k] = files[k].replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }
  return sha256Hex(canonicalJsonStringify(normalized));
}

export function collectPackageFiles(pkgDir: string, manifestPath: string, manifest: PackageManifest): Record<string, string> {
  const files: Record<string, string> = {};
  const manifestName = path.basename(manifestPath);
  files[manifestName] = fs.readFileSync(manifestPath, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (const mod of discoverPackageModuleFiles(pkgDir, manifest, manifestPath)) {
    files[mod.relPath] = mod.source;
    if (mod.sidecarCatalogPath) {
      const relSidecar = path.relative(pkgDir, mod.sidecarCatalogPath).replace(/\\/g, "/");
      files[relSidecar] = fs.readFileSync(mod.sidecarCatalogPath, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    }
  }
  return files;
}

/**
 * Serializes `SplLockfile` into deterministic canonical TOML.
 */
export function serializeLockfile(lock: SplLockfile): string {
  const lines: string[] = [
    "# Auto-generated by spl — do not edit manually.",
    `lock_version = ${lock.lock_version}`,
    "",
  ];
  const sorted = [...lock.packages].sort((a, b) => a.name.localeCompare(b.name));
  for (const p of sorted) {
    lines.push("[[package]]");
    lines.push(`name = ${escapeJsonString(p.name)}`);
    lines.push(`version = ${escapeJsonString(p.version)}`);
    lines.push(`source = ${escapeJsonString(p.source)}`);
    lines.push(`sha256 = ${escapeJsonString(p.sha256)}`);
    if (p.capabilities_sha256) {
      lines.push(`capabilities_sha256 = ${escapeJsonString(p.capabilities_sha256)}`);
    }
    lines.push(`capabilities = [${sortKeysCodePoint(p.capabilities).map(escapeJsonString).join(", ")}]`);
    lines.push(`dependencies = [${sortKeysCodePoint(p.dependencies).map(escapeJsonString).join(", ")}]`);
    lines.push("");
  }
  return lines.join("\n");
}

export function parseLockfile(tomlText: string): SplLockfile {
  const raw = parseToml(tomlText) as Record<string, unknown>;
  const pkgsRaw = Array.isArray(raw.package) ? (raw.package as Array<Record<string, unknown>>) : [];
  const packages: LockPackageEntry[] = pkgsRaw.map((p) => ({
    name: String(p.name ?? ""),
    version: String(p.version ?? "0.0.0"),
    source: String(p.source ?? ""),
    sha256: String(p.sha256 ?? ""),
    ...(typeof p.capabilities_sha256 === "string" && p.capabilities_sha256
      ? { capabilities_sha256: p.capabilities_sha256 }
      : {}),
    capabilities: Array.isArray(p.capabilities) ? p.capabilities.map(String) : [],
    dependencies: Array.isArray(p.dependencies) ? p.dependencies.map(String) : [],
  }));
  return {
    lock_version: 1,
    packages: packages.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function computeLockSha256(lock: SplLockfile): string {
  return sha256Hex(serializeLockfile(lock));
}

export function findManifestInDir(dir: string): string | undefined {
  for (const name of ["catalog.toml", "spl.toml", "catalog.json"]) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return undefined;
}

/**
 * Packs a package directory into a deterministic gzipped `.splpkg` bundle.
 */
export function packSplPackage(
  projectDir: string,
  outPath?: string
): { archive: SplPkgArchive; outPath: string; bytes: Buffer } {
  const manifestPath = findManifestInDir(projectDir);
  if (!manifestPath) {
    throw new Error(`No spl.toml found in '${projectDir}'`);
  }
  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  const name = manifest.package?.name ?? path.basename(path.resolve(projectDir));
  const version = manifest.package?.version ?? "0.1.0";
  const files = collectPackageFiles(projectDir, manifestPath, manifest);
  const pkgSha = computePackageContentSha256(files);

  const archive: SplPkgArchive = {
    format: "splpkg-v1",
    name,
    version,
    sha256: pkgSha,
    files,
  };
  const jsonBytes = Buffer.from(canonicalJsonStringify(archive), "utf8");
  const gzBytes = zlib.gzipSync(jsonBytes, { level: 9 });

  const destPath = outPath
    ? path.resolve(outPath)
    : path.resolve(projectDir, "dist", `${name}-${version}.splpkg`);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, gzBytes);
  return { archive, outPath: destPath, bytes: gzBytes };
}

/**
 * Unpacks and SHA-256-verifies a `.splpkg` bundle into `destDir`.
 */
export function unpackSplPackage(gzBytes: Buffer, destDir: string, expectedSha256?: string): SplPkgArchive {
  const raw = zlib.gunzipSync(gzBytes).toString("utf8");
  const archive = JSON.parse(raw) as SplPkgArchive;
  if (archive.format !== "splpkg-v1" || !archive.files || typeof archive.files !== "object") {
    throw new Error("Invalid .splpkg archive format");
  }
  const actualSha = computePackageContentSha256(archive.files);
  if (actualSha !== archive.sha256) {
    throw new Error(`Corrupted .splpkg archive '${archive.name}': internal sha256 mismatch`);
  }
  if (expectedSha256 && actualSha !== expectedSha256) {
    throw new Error(
      `Integrity failure for '${archive.name}@${archive.version}': expected sha256 ${expectedSha256}, got ${actualSha}`
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const [relPath, content] of Object.entries(archive.files)) {
    if (relPath.includes("..") || path.isAbsolute(relPath)) {
      throw new Error(`Unsafe file path '${relPath}' in .splpkg archive`);
    }
    const target = path.resolve(destDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return archive;
}

/**
 * Publishes a packed `.splpkg` into a Cargo-style sparse index (local directory or HTTP URL).
 */
export async function publishSplPackage(
  projectDir: string,
  registryTarget: string
): Promise<{ name: string; version: string; sha256: string; indexLocation: string }> {
  const manifestPath = findManifestInDir(projectDir);
  if (!manifestPath) throw new Error(`No spl.toml found in '${projectDir}'`);
  const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
  if (!manifest.package) {
    throw new Error("Publishing requires a [package] section with 'name' and 'version' in spl.toml");
  }

  const { name, version, description } = manifest.package;
  const tmpPkgPath = path.join(os.tmpdir(), `spl-publish-${name}-${version}-${process.pid}.splpkg`);
  const packed = packSplPackage(projectDir, tmpPkgPath);
  const filename = `${name}-${version}.splpkg`;

  const depVersions: Record<string, string> = {};
  for (const [k, d] of Object.entries(manifest.dependencies)) {
    depVersions[k] = d.version ?? (d.git ? `git+${d.git}` : `path:${d.path ?? ""}`);
  }

  const entry: SparseIndexVersionEntry = {
    name,
    version,
    sha256: packed.archive.sha256,
    filename,
    spl_version: "5",
    ...(description ? { description } : {}),
    dependencies: depVersions,
  };

  try {
    if (/^https?:\/\//i.test(registryTarget)) {
      const base = registryTarget.replace(/\/+$/, "");
      const putPkg = await fetch(`${base}/packages/${filename}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(packed.bytes),
      });
      if (!putPkg.ok) {
        throw new Error(`Registry package upload failed (HTTP ${putPkg.status})`);
      }
      const postIdx = await fetch(`${base}/index/${name}.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry),
      });
      if (!postIdx.ok) {
        throw new Error(`Registry index update failed (HTTP ${postIdx.status})`);
      }
      return { name, version, sha256: entry.sha256, indexLocation: `${base}/index/${name}.json` };
    }

    // Local directory sparse index (great for offline/shared-drive/CI registries)
    const regDir = path.resolve(registryTarget);
    const pkgDir = path.join(regDir, "packages");
    const idxDir = path.join(regDir, "index");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(idxDir, { recursive: true });

    fs.writeFileSync(path.join(pkgDir, filename), packed.bytes);

    const idxFile = path.join(idxDir, `${name}.json`);
    let index: SparseIndexFile = { name, versions: [] };
    if (fs.existsSync(idxFile)) {
      index = JSON.parse(fs.readFileSync(idxFile, "utf8")) as SparseIndexFile;
    }
    index.versions = index.versions.filter((v) => v.version !== version);
    index.versions.push(entry);
    index.versions.sort((a, b) => a.version.localeCompare(b.version));
    fs.writeFileSync(idxFile, JSON.stringify(index, null, 2) + "\n", "utf8");

    return { name, version, sha256: entry.sha256, indexLocation: idxFile };
  } finally {
    if (fs.existsSync(tmpPkgPath)) {
      fs.unlinkSync(tmpPkgPath);
    }
  }
}

function fetchGitRepoToCache(spec: DependencySpec, cacheDir: string): { dir: string; source: string } {
  const gitUrl = spec.git!;
  const ref = spec.rev ?? spec.tag ?? spec.branch ?? "HEAD";
  const key = sha256Hex(`${gitUrl}#${ref}`).slice(0, 16);
  const dest = path.join(cacheDir, "git", `${spec.name}-${key}`);

  if (!fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    execFileSync("git", ["clone", "--quiet", gitUrl, dest], { stdio: "pipe", shell: false });
  }
  if (ref !== "HEAD") {
    execFileSync("git", ["-C", dest, "checkout", "--quiet", ref], { stdio: "pipe", shell: false });
  }
  const resolvedRev = execFileSync("git", ["-C", dest, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  }).trim();

  return { dir: dest, source: `git+${gitUrl}#${resolvedRev}` };
}

async function fetchRegistryPackageToCache(
  spec: DependencySpec,
  defaultRegistry: string | undefined,
  cacheDir: string,
  expectedSha?: string
): Promise<{ dir: string; source: string; version: string }> {
  const reg = spec.registry ?? defaultRegistry ?? process.env.SPL_REGISTRY;
  if (!reg) {
    throw new Error(
      `Dependency '${spec.name}@${spec.version ?? "*"}' requires a registry (pass --registry, set SPL_REGISTRY, or specify 'registry' in spl.toml)`
    );
  }
  let idx: SparseIndexFile;
  if (/^https?:\/\//i.test(reg)) {
    const base = reg.replace(/\/+$/, "");
    const res = await fetch(`${base}/index/${spec.name}.json`);
    if (!res.ok) throw new Error(`Package '${spec.name}' not found in registry '${reg}' (HTTP ${res.status})`);
    idx = (await res.json()) as SparseIndexFile;
  } else {
    const idxFile = path.resolve(reg, "index", `${spec.name}.json`);
    if (!fs.existsSync(idxFile)) {
      throw new Error(`Package '${spec.name}' not found in local registry '${reg}'`);
    }
    idx = JSON.parse(fs.readFileSync(idxFile, "utf8")) as SparseIndexFile;
  }

  const wanted = spec.version?.replace(/^[\^~]/, "");
  const chosen = wanted
    ? idx.versions.find((v) => v.version === wanted)
    : idx.versions[idx.versions.length - 1];
  if (!chosen) {
    throw new Error(`Version '${spec.version}' of '${spec.name}' not found in registry '${reg}'`);
  }
  if (expectedSha && chosen.sha256 !== expectedSha) {
    throw new Error(`Lockfile sha256 mismatch for '${spec.name}@${chosen.version}'`);
  }

  const unpackDir = path.join(cacheDir, "pkg", `${spec.name}-${chosen.version}-${chosen.sha256.slice(0, 12)}`);
  if (!fs.existsSync(unpackDir)) {
    let gzBytes: Buffer;
    if (/^https?:\/\//i.test(reg)) {
      const base = reg.replace(/\/+$/, "");
      const res = await fetch(`${base}/packages/${chosen.filename}`);
      if (!res.ok) throw new Error(`Failed downloading '${chosen.filename}' (HTTP ${res.status})`);
      gzBytes = Buffer.from(await res.arrayBuffer());
    } else {
      const pkgFile = path.resolve(reg, "packages", chosen.filename);
      gzBytes = fs.readFileSync(pkgFile);
    }
    unpackSplPackage(gzBytes, unpackDir, chosen.sha256);
  }

  return {
    dir: unpackDir,
    source: `registry+${reg}#${chosen.filename}`,
    version: chosen.version,
  };
}

export interface ResolveDependenciesOptions {
  cacheDir?: string;
  registry?: string;
  existingLock?: SplLockfile;
  strictLock?: boolean;
}

function computeDependencyEffectiveCatalog(
  pkgDir: string,
  depManifest: PackageManifest,
  depManifestPath: string
): SignatureCatalog {
  const catalogs: SignatureCatalog[] = [depManifest.catalog];
  for (const mod of discoverPackageModuleFiles(pkgDir, depManifest, depManifestPath)) {
    if (mod.sidecarCatalogPath) {
      catalogs.push(parseCatalogText(fs.readFileSync(mod.sidecarCatalogPath, "utf8"), mod.sidecarCatalogPath));
    }
  }
  return catalogs.length === 1 ? catalogs[0] : mergeSignatureCatalogs(catalogs);
}

export function buildGrantFromCatalog(depCatalog: SignatureCatalog): DependencyGrant {
  const grant: DependencyGrant = {};
  if (Object.keys(depCatalog.models).length > 0) {
    grant.models = {};
    for (const k of Object.keys(depCatalog.models)) grant.models[k] = k;
  }
  if (Object.keys(depCatalog.decisions).length > 0) {
    grant.decisions = {};
    for (const k of Object.keys(depCatalog.decisions)) grant.decisions[k] = k;
  }
  if (Object.keys(depCatalog.fs_roots).length > 0) {
    grant.fs = {};
    for (const [root, cfg] of Object.entries(depCatalog.fs_roots)) {
      grant.fs[root] = { hostRoot: root, permissions: [...cfg.permissions] };
    }
  }
  if (depCatalog.web.search.enabled || depCatalog.web.fetch.enabled) {
    grant.web = {};
    if (depCatalog.web.search.enabled) {
      grant.web.search = depCatalog.web.search.max_results_cap;
    }
    if (depCatalog.web.fetch.enabled) {
      grant.web.fetch = {
        domains: [...depCatalog.web.fetch.allowed_domains],
        methods: [...depCatalog.web.fetch.allowed_methods],
      };
    }
  }
  if (depCatalog.env && depCatalog.env.allow.length > 0) {
    grant.env = [...depCatalog.env.allow];
  }
  if (Object.keys(depCatalog.shell_profiles).length > 0) {
    grant.shell = {};
    for (const k of Object.keys(depCatalog.shell_profiles)) grant.shell[k] = k;
  }
  if (Object.keys(depCatalog.js_tools).length > 0) {
    grant.tools = Object.keys(depCatalog.js_tools);
  }
  if (Object.keys(depCatalog.mcp_tools).length > 0) {
    grant.mcp = {};
    for (const [srv, tools] of Object.entries(depCatalog.mcp_tools)) {
      const names = Object.keys(tools);
      if (names.length > 0) grant.mcp[srv] = names;
    }
  }
  return grant;
}

function hasAnyGrant(grant?: DependencyGrant): boolean {
  if (!grant) return false;
  return Boolean(
    (grant.models && Object.keys(grant.models).length > 0) ||
      (grant.decisions && Object.keys(grant.decisions).length > 0) ||
      (grant.fs && Object.keys(grant.fs).length > 0) ||
      grant.web?.search ||
      grant.web?.fetch ||
      (grant.env && grant.env.length > 0) ||
      (grant.shell && Object.keys(grant.shell).length > 0) ||
      (grant.tools && grant.tools.length > 0) ||
      (grant.mcp && Object.keys(grant.mcp).length > 0)
  );
}

export function readVendoredReceipt(pkgDir: string): VendoredPackageReceipt | undefined {
  const receiptPath = path.join(pkgDir, VENDOR_RECEIPT_FILENAME);
  if (!fs.existsSync(receiptPath) || !fs.statSync(receiptPath).isFile()) return undefined;
  return JSON.parse(fs.readFileSync(receiptPath, "utf8")) as VendoredPackageReceipt;
}

/**
 * Auto-discovers vendored packages located under `<projectDir>/dependencies/<pkg>/`.
 */
export function discoverVendoredDependencies(projectDir: string): DependencySpec[] {
  const depsRoot = path.join(path.resolve(projectDir), DEPENDENCIES_DIR_NAME);
  if (!fs.existsSync(depsRoot) || !fs.statSync(depsRoot).isDirectory()) {
    return [];
  }
  const out: DependencySpec[] = [];
  for (const entry of sortKeysCodePoint(fs.readdirSync(depsRoot))) {
    const depDir = path.join(depsRoot, entry);
    if (!fs.statSync(depDir).isDirectory()) continue;
    const manifestPath = findManifestInDir(depDir);
    if (!manifestPath) continue;
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const depName = manifest.package?.name ?? entry;
    out.push({
      name: depName,
      path: `./${DEPENDENCIES_DIR_NAME}/${entry}`,
    });
  }
  return out;
}

/**
 * Recursively resolves all dependencies declared in `rootManifest` AND auto-discovered
 * from `<projectDir>/dependencies/`, enforces source/capabilities SHA-256 integrity
 * and capability attenuation against `rootManifest.catalog`, and returns the resolved
 * dependency map plus a canonical `SplLockfile`.
 */
export async function resolveDependencies(
  projectDir: string,
  rootManifest: PackageManifest,
  opts: ResolveDependenciesOptions = {}
): Promise<{
  resolved: Map<string, ResolvedPackage>;
  lock: SplLockfile;
  lockSha256: string;
  directDeps: string[];
}> {
  const cacheDir = opts.cacheDir ?? getDefaultSplCacheDir();
  const lockMap = new Map<string, LockPackageEntry>(
    (opts.existingLock?.packages ?? []).map((p) => [p.name, p])
  );
  const resolved = new Map<string, ResolvedPackage>();
  const visiting = new Set<string>();

  async function resolveOne(
    spec: DependencySpec,
    parentDir: string,
    parentCatalog: SignatureCatalog
  ): Promise<ResolvedPackage> {
    if (resolved.has(spec.name)) {
      return resolved.get(spec.name)!;
    }
    if (visiting.has(spec.name)) {
      throw new Error(`Cyclic package dependency detected involving '${spec.name}'`);
    }
    visiting.add(spec.name);

    const locked = opts.strictLock ? lockMap.get(spec.name) : undefined;

    let pkgDir: string;
    let sourceLabel: string;
    if (spec.path) {
      pkgDir = path.resolve(parentDir, spec.path);
      if (!fs.existsSync(pkgDir)) {
        throw new Error(`Path dependency '${spec.name}' directory not found: '${pkgDir}'`);
      }
      sourceLabel = `path:${spec.path.replace(/\\/g, "/")}`;
    } else if (spec.git) {
      const fetched = fetchGitRepoToCache(spec, cacheDir);
      pkgDir = fetched.dir;
      sourceLabel = fetched.source;
    } else {
      const fetched = await fetchRegistryPackageToCache(spec, opts.registry, cacheDir, locked?.sha256);
      pkgDir = fetched.dir;
      sourceLabel = fetched.source;
    }

    const depManifestPath = findManifestInDir(pkgDir);
    if (!depManifestPath) {
      throw new Error(`Dependency '${spec.name}' at '${pkgDir}' is missing catalog.toml / spl.toml`);
    }
    const depManifest = parsePackageManifestText(fs.readFileSync(depManifestPath, "utf8"), depManifestPath);
    const depEffectiveCatalog = computeDependencyEffectiveCatalog(pkgDir, depManifest, depManifestPath);
    const files = collectPackageFiles(pkgDir, depManifestPath, depManifest);
    const pkgSha = computePackageContentSha256(files);
    const capabilitiesSha = computeCatalogSha256(depEffectiveCatalog);

    // Verify vendored receipt (`.spl-import.json`) integrity whenever present!
    const receipt = readVendoredReceipt(pkgDir);
    if (receipt) {
      if (receipt.source_sha256 !== pkgSha) {
        throw new Error(
          `Integrity mismatch for vendored dependency '${spec.name}': source_sha256 expected ${receipt.source_sha256}, found ${pkgSha} (re-run 'spl import' to update)`
        );
      }
      if (receipt.capabilities_sha256 !== capabilitiesSha) {
        throw new Error(
          `Capability integrity mismatch for vendored dependency '${spec.name}': capabilities_sha256 expected ${receipt.capabilities_sha256}, found ${capabilitiesSha} (re-run 'spl import' to review & approve)`
        );
      }
    }

    if (locked && locked.sha256 && locked.sha256 !== pkgSha) {
      throw new Error(
        `Lockfile integrity mismatch for '${spec.name}': lock has ${locked.sha256}, found ${pkgSha}`
      );
    }
    if (locked && locked.capabilities_sha256 && locked.capabilities_sha256 !== capabilitiesSha) {
      throw new Error(
        `Lockfile capabilities_sha256 mismatch for '${spec.name}': lock has ${locked.capabilities_sha256}, found ${capabilitiesSha}`
      );
    }

    // Effective grant: explicit `[dependencies.<name>.grant]` wins; otherwise a verified vendored receipt
    // may approve its declared capabilities strictly within `parentCatalog` ceiling.
    const effectiveGrant: DependencyGrant | undefined = hasAnyGrant(spec.grant)
      ? spec.grant
      : receipt && !isCatalogEmpty(depEffectiveCatalog)
        ? buildGrantFromCatalog(depEffectiveCatalog)
        : spec.grant;

    const attenuated = buildAttenuatedCatalog(spec.name, parentCatalog, effectiveGrant);
    validateDependencyDeclaredCapabilities(spec.name, depEffectiveCatalog, attenuated.catalog, effectiveGrant);

    const moduleFiles = discoverPackageModuleFiles(pkgDir, depManifest, depManifestPath);
    const subSpecs = new Map<string, DependencySpec>();
    for (const s of Object.values(depManifest.dependencies)) subSpecs.set(s.name, s);
    for (const v of discoverVendoredDependencies(pkgDir)) {
      if (!subSpecs.has(v.name)) subSpecs.set(v.name, v);
    }
    const subDepNames: string[] = [];
    for (const subSpec of subSpecs.values()) {
      subDepNames.push(subSpec.name);
      // Transitive dependencies can NEVER exceed their parent's attenuated catalog!
      await resolveOne(subSpec, pkgDir, attenuated.catalog);
    }

    const pkgEntry: ResolvedPackage = {
      name: spec.name,
      version: depManifest.package?.version ?? spec.version ?? "0.0.0",
      source: receipt?.source ?? sourceLabel,
      dir: pkgDir,
      sha256: pkgSha,
      capabilitiesSha256: capabilitiesSha,
      manifest: depManifest,
      moduleFiles,
      attenuatedCatalog: attenuated.catalog,
      remap: attenuated.remap,
      dependencies: sortKeysCodePoint(subDepNames),
    };

    visiting.delete(spec.name);
    resolved.set(spec.name, pkgEntry);
    return pkgEntry;
  }

  const rootSpecs = new Map<string, DependencySpec>();
  for (const spec of Object.values(rootManifest.dependencies)) {
    rootSpecs.set(spec.name, spec);
  }
  for (const vendored of discoverVendoredDependencies(projectDir)) {
    if (!rootSpecs.has(vendored.name)) {
      rootSpecs.set(vendored.name, vendored);
    }
  }

  for (const spec of rootSpecs.values()) {
    await resolveOne(spec, projectDir, rootManifest.catalog);
  }

  const lockPackages: LockPackageEntry[] = Array.from(resolved.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => ({
      name: p.name,
      version: p.version,
      source: p.source,
      sha256: p.sha256,
      capabilities_sha256: p.capabilitiesSha256,
      capabilities: [],
      dependencies: p.dependencies,
    }));

  const lock: SplLockfile = { lock_version: 1, packages: lockPackages };
  return {
    resolved,
    lock,
    lockSha256: computeLockSha256(lock),
    directDeps: sortKeysCodePoint(Array.from(rootSpecs.keys())),
  };
}

export interface ImportPackageOptions {
  /** Override package directory name under `dependencies/`. */
  name?: string;
  /** Optional Git ref options when importing from `--git`. */
  git?: string;
  tag?: string;
  rev?: string;
  branch?: string;
  /** Optional expected `source_sha256` to enforce on import. */
  expectedSourceSha256?: string;
  /** Optional expected `capabilities_sha256` to enforce on import. */
  expectedCapabilitiesSha256?: string;
  cacheDir?: string;
}

export interface ImportPackageResult {
  name: string;
  version: string;
  source: string;
  destDir: string;
  sourceSha256: string;
  capabilitiesSha256: string;
  declaredCapabilities: string[];
  filesCopied: string[];
}

/**
 * Imports an SPL library package from a local directory, `.splpkg` archive, or Git URL
 * into `<projectDir>/dependencies/<name>/`, validating capabilities against `rootManifest.catalog`
 * and writing a pinned `.spl-import.json` receipt containing `source_sha256` and `capabilities_sha256`.
 */
export function importPackageToDependencies(
  sourceTarget: string | undefined,
  projectDir: string,
  rootManifest: PackageManifest,
  opts: ImportPackageOptions = {}
): ImportPackageResult {
  const absProjectDir = path.resolve(projectDir);
  let srcDir: string;
  let sourceLabel: string;
  let cleanupTmp: string | undefined;

  try {
    if (opts.git) {
      const cacheDir = opts.cacheDir ?? getDefaultSplCacheDir();
      const fetched = fetchGitRepoToCache(
        {
          name: opts.name ?? path.basename(opts.git, ".git"),
          git: opts.git,
          tag: opts.tag,
          rev: opts.rev,
          branch: opts.branch,
        },
        cacheDir
      );
      srcDir = fetched.dir;
      sourceLabel = fetched.source;
    } else if (sourceTarget && sourceTarget.toLowerCase().endsWith(".splpkg")) {
      const absArchive = path.resolve(sourceTarget);
      if (!fs.existsSync(absArchive)) {
        throw new Error(`Package archive not found: '${sourceTarget}'`);
      }
      cleanupTmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-import-pkg-"));
      unpackSplPackage(fs.readFileSync(absArchive), cleanupTmp, opts.expectedSourceSha256);
      srcDir = cleanupTmp;
      sourceLabel = `archive:${path.basename(absArchive)}`;
    } else if (sourceTarget) {
      const absSrc = path.resolve(sourceTarget);
      if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isDirectory()) {
        throw new Error(`SPL package directory not found: '${sourceTarget}'`);
      }
      srcDir = absSrc;
      const rel = path.relative(absProjectDir, absSrc).replace(/\\/g, "/");
      sourceLabel = `vendor:${rel}`;
    } else {
      throw new Error("Expected a package directory, .splpkg archive, or --git <url>");
    }

    const srcManifestPath = findManifestInDir(srcDir);
    if (!srcManifestPath) {
      throw new Error(`Source package '${srcDir}' is missing catalog.toml / spl.toml`);
    }
    const srcManifest = parsePackageManifestText(fs.readFileSync(srcManifestPath, "utf8"), srcManifestPath);
    const pkgName = opts.name ?? srcManifest.package?.name ?? path.basename(srcDir);
    const version = srcManifest.package?.version ?? "0.1.0";

    const files = collectPackageFiles(srcDir, srcManifestPath, srcManifest);
    const sourceSha256 = computePackageContentSha256(files);
    const depEffectiveCatalog = computeDependencyEffectiveCatalog(srcDir, srcManifest, srcManifestPath);
    const capabilitiesSha256 = computeCatalogSha256(depEffectiveCatalog);
    const declaredCapabilities = describeCatalogCapabilities(depEffectiveCatalog);

    if (opts.expectedSourceSha256 && opts.expectedSourceSha256 !== sourceSha256) {
      throw new Error(
        `Source SHA-256 verification failed for '${pkgName}': expected ${opts.expectedSourceSha256}, got ${sourceSha256}`
      );
    }
    if (opts.expectedCapabilitiesSha256 && opts.expectedCapabilitiesSha256 !== capabilitiesSha256) {
      throw new Error(
        `Capabilities SHA-256 verification failed for '${pkgName}': expected ${opts.expectedCapabilitiesSha256}, got ${capabilitiesSha256}`
      );
    }

    // Enforce host master ceiling before copying into dependencies/!
    if (!isCatalogEmpty(depEffectiveCatalog)) {
      validateCatalogWithinCeiling(
        `imported package '${pkgName}' (${path.basename(srcManifestPath)})`,
        depEffectiveCatalog,
        rootManifest.catalog
      );
    }

    const destDir = path.join(absProjectDir, DEPENDENCIES_DIR_NAME, pkgName);
    if (path.resolve(destDir) === path.resolve(srcDir)) {
      throw new Error(`Source package is already inside '${destDir}'`);
    }

    // Cleanly replace destination folder with the verified files + receipt
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });

    const filesCopied: string[] = [];
    for (const [relPath, content] of Object.entries(files)) {
      const dst = path.join(destDir, relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content, "utf8");
      filesCopied.push(relPath);
    }

    const receipt: VendoredPackageReceipt = {
      name: pkgName,
      version,
      source: sourceLabel,
      source_sha256: sourceSha256,
      capabilities_sha256: capabilitiesSha256,
      declared_capabilities: declaredCapabilities,
      imported_at: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(destDir, VENDOR_RECEIPT_FILENAME),
      JSON.stringify(receipt, null, 2) + "\n",
      "utf8"
    );

    return {
      name: pkgName,
      version,
      source: sourceLabel,
      destDir,
      sourceSha256,
      capabilitiesSha256,
      declaredCapabilities,
      filesCopied: sortKeysCodePoint(filesCopied),
    };
  } finally {
    if (cleanupTmp) {
      fs.rmSync(cleanupTmp, { recursive: true, force: true });
    }
  }
}

/**
 * Adds or updates a dependency entry inside a `spl.toml` / `catalog.toml` text using
 * a standard `[dependencies.<name>]` table header (never an inline table), so
 * `[dependencies.<name>.grant.*]` sub-tables can always be added without TOML 1.0 errors.
 */
export function upsertDependencyInToml(tomlText: string, spec: DependencySpec): string {
  const sourceLines: string[] = [];
  if (spec.path) {
    sourceLines.push(`path = ${escapeJsonString(spec.path)}`);
  } else if (spec.git) {
    sourceLines.push(`git = ${escapeJsonString(spec.git)}`);
    if (spec.tag) sourceLines.push(`tag = ${escapeJsonString(spec.tag)}`);
    if (spec.rev) sourceLines.push(`rev = ${escapeJsonString(spec.rev)}`);
    if (spec.branch) sourceLines.push(`branch = ${escapeJsonString(spec.branch)}`);
  } else {
    sourceLines.push(`version = ${escapeJsonString(spec.version ?? "0.1.0")}`);
    if (spec.registry) sourceLines.push(`registry = ${escapeJsonString(spec.registry)}`);
  }

  const lines = tomlText.replace(/\r\n/g, "\n").split("\n");
  const escaped = spec.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tableHeaderRx = new RegExp(`^\\s*\\[dependencies\\.${escaped}\\]\\s*(#.*)?$`);
  const inlineKeyRx = new RegExp(`^\\s*${escaped}\\s*=`);

  // 1. Strip any legacy inline `name = ...` under `[dependencies]` so we don't duplicate
  const cleaned: string[] = [];
  let inBareDeps = false;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      inBareDeps = /^\s*\[dependencies\]\s*(#.*)?$/.test(line);
      cleaned.push(line);
      continue;
    }
    if (inBareDeps && inlineKeyRx.test(line)) {
      continue;
    }
    cleaned.push(line);
  }

  // 2. If `[dependencies.<name>]` already exists, update its source fields in place
  const existingIdx = cleaned.findIndex((l) => tableHeaderRx.test(l));
  if (existingIdx !== -1) {
    let secEnd = cleaned.length;
    for (let i = existingIdx + 1; i < cleaned.length; i++) {
      if (/^\s*\[/.test(cleaned[i])) {
        secEnd = i;
        break;
      }
    }
    const keptExtra: string[] = [];
    for (let i = existingIdx + 1; i < secEnd; i++) {
      const l = cleaned[i];
      if (/^\s*(path|git|tag|rev|branch|version|registry)\s*=/.test(l)) continue;
      if (l.trim() === "" && i === secEnd - 1) continue;
      keptExtra.push(l);
    }
    const replacement = [
      `[dependencies.${spec.name}]`,
      ...sourceLines,
      ...keptExtra,
      ...(secEnd < cleaned.length ? [""] : []),
    ];
    cleaned.splice(existingIdx, secEnd - existingIdx, ...replacement);
    return cleaned.join("\n").replace(/\n*$/, "\n");
  }

  // 3. Otherwise append a fresh `[dependencies.<name>]` table
  const base = cleaned.join("\n").trimEnd();
  return `${base}${base ? "\n\n" : ""}[dependencies.${spec.name}]\n${sourceLines.join("\n")}\n`;
}

/**
 * Serializes and replaces `[dependencies.<depName>.grant*]` tables inside a manifest
 * (automatically upgrading any inline `depName = { ... }` entry to `[dependencies.<depName>]`).
 */
export function upsertDependencyGrantInToml(
  tomlText: string,
  spec: DependencySpec,
  grant: DependencyGrant
): string {
  // First ensure `[dependencies.<name>]` is a table header (not an inline table)
  let updated = upsertDependencyInToml(tomlText, spec);

  // Strip any existing `[dependencies.<name>.grant...]` sub-tables
  const escaped = spec.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const grantHeaderRx = new RegExp(`^\\s*\\[dependencies\\.${escaped}\\.grant(\\.|\\])`);
  const lines = updated.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      if (grantHeaderRx.test(line)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) out.push(line);
  }

  const grantBlocks: string[] = [];

  if (grant.models && Object.keys(grant.models).length > 0) {
    grantBlocks.push(
      [
        `[dependencies.${spec.name}.grant.models]`,
        ...sortKeysCodePoint(Object.keys(grant.models)).map(
          (k) => `${k} = ${escapeJsonString(grant.models![k])}`
        ),
      ].join("\n")
    );
  }

  if (grant.decisions && Object.keys(grant.decisions).length > 0) {
    grantBlocks.push(
      [
        `[dependencies.${spec.name}.grant.decisions]`,
        ...sortKeysCodePoint(Object.keys(grant.decisions)).map(
          (k) => `${k} = ${escapeJsonString(grant.decisions![k])}`
        ),
      ].join("\n")
    );
  }

  if (grant.fs && Object.keys(grant.fs).length > 0) {
    const fsLines = [`[dependencies.${spec.name}.grant.fs]`];
    for (const depRoot of sortKeysCodePoint(Object.keys(grant.fs))) {
      const fg = grant.fs[depRoot];
      const permsToml = `[${fg.permissions.map(escapeJsonString).join(", ")}]`;
      if (fg.hostRoot === depRoot) {
        fsLines.push(`${depRoot} = ${permsToml}`);
      } else {
        fsLines.push(`${depRoot} = { root = ${escapeJsonString(fg.hostRoot)}, permissions = ${permsToml} }`);
      }
    }
    grantBlocks.push(fsLines.join("\n"));
  }

  if (grant.web?.search !== undefined && grant.web.search !== false) {
    grantBlocks.push(
      [
        `[dependencies.${spec.name}.grant.web]`,
        `search = ${typeof grant.web.search === "number" ? grant.web.search : "true"}`,
      ].join("\n")
    );
  }

  if (grant.web?.fetch) {
    const f = grant.web.fetch;
    if (f === true) {
      grantBlocks.push(`[dependencies.${spec.name}.grant.web.fetch]\ndomains = ["*"]`);
    } else if (Array.isArray(f)) {
      grantBlocks.push(
        `[dependencies.${spec.name}.grant.web.fetch]\ndomains = [${f.map(escapeJsonString).join(", ")}]`
      );
    } else {
      const wfLines = [`[dependencies.${spec.name}.grant.web.fetch]`];
      if (f.domains && f.domains.length > 0) {
        wfLines.push(`domains = [${f.domains.map(escapeJsonString).join(", ")}]`);
      }
      if (f.methods && f.methods.length > 0) {
        wfLines.push(`methods = [${f.methods.map(escapeJsonString).join(", ")}]`);
      }
      if (wfLines.length > 1) grantBlocks.push(wfLines.join("\n"));
    }
  }

  if (grant.env && grant.env.length > 0) {
    grantBlocks.push(
      `[dependencies.${spec.name}.grant.env]\nallow = [${grant.env.map(escapeJsonString).join(", ")}]`
    );
  }

  if (grant.shell && Object.keys(grant.shell).length > 0) {
    grantBlocks.push(
      [
        `[dependencies.${spec.name}.grant.shell]`,
        ...sortKeysCodePoint(Object.keys(grant.shell)).map(
          (k) => `${k} = ${escapeJsonString(grant.shell![k])}`
        ),
      ].join("\n")
    );
  }

  if (grant.tools && grant.tools.length > 0) {
    grantBlocks.push(
      `[dependencies.${spec.name}.grant]\ntools = [${grant.tools.map(escapeJsonString).join(", ")}]`
    );
  }

  if (grant.mcp && Object.keys(grant.mcp).length > 0) {
    const mcpLines = [`[dependencies.${spec.name}.grant.mcp]`];
    for (const srv of sortKeysCodePoint(Object.keys(grant.mcp))) {
      mcpLines.push(`${srv} = [${grant.mcp[srv].map(escapeJsonString).join(", ")}]`);
    }
    grantBlocks.push(mcpLines.join("\n"));
  }

  updated = out.join("\n").trimEnd();
  if (grantBlocks.length === 0) return `${updated}\n`;
  return `${updated}\n\n${grantBlocks.join("\n\n")}\n`;
}

/**
 * Removes a dependency entry (and any `[dependencies.<name>...]` subtables) from `spl.toml`.
 */
export function removeDependencyFromToml(tomlText: string, depName: string): { updated: string; removed: boolean } {
  const lines = tomlText.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inDeps = false;
  let skippingSubtable = false;
  let removed = false;
  const escaped = depName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRx = new RegExp(`^\\s*${escaped}\\s*=`);
  const subtableRx = new RegExp(`^\\s*\\[dependencies\\.${escaped}(\\.|\\])`);

  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      if (subtableRx.test(line)) {
        skippingSubtable = true;
        inDeps = false;
        removed = true;
        continue;
      }
      skippingSubtable = false;
      inDeps = /^\s*\[dependencies\]\s*(#.*)?$/.test(line);
      out.push(line);
      continue;
    }
    if (skippingSubtable) continue;
    if (inDeps && keyRx.test(line)) {
      removed = true;
      continue;
    }
    out.push(line);
  }
  return { updated: out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", removed };
}
