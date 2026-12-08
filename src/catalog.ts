import { canonicalJsonStringify, sha256Hex, sortKeysCodePoint } from "./canonical.js";
import { parseToml } from "./toml.js";
import {
  JsonSchema,
  SplType,
  T_BOOL,
  T_FLOAT,
  T_INT,
  T_JSON,
  T_NULL,
  T_STRING,
  makeList,
  makeMap,
  makeNullable,
  makeRecord,
  makeStrUnion,
  splTypeToJsonSchema,
} from "./types.js";

export type FsPermission = "read" | "write" | "append" | "exists" | "list" | "stat" | "walk";
export type WebMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface ModelProfile {
  provider: string;
  model: string;
  max_output_tokens: number;
  temperature?: number;
  reasoning_effort?: ReasoningEffort;
  strict_schema: boolean;
  store?: boolean;
  timeout_ms?: number;
}

export interface DecisionProfile {
  adapter: string;
  model: string;
  top_logprobs?: number;
  temperature?: number;
  store?: boolean;
  timeout_ms?: number;
}

export interface ShellProfile {
  command: string;
  cwd_root: string;
  params_schema: JsonSchema;
  shell?: string;
  env_allowlist: string[];
  timeout_ms: number;
  max_stdout_bytes: number;
  max_stderr_bytes: number;
}

export interface FsRootConfig {
  permissions: FsPermission[];
  max_file_bytes: number;
}

export interface WebSearchPolicy {
  enabled: boolean;
  max_results_cap: number;
}

export interface WebFetchPolicy {
  enabled: boolean;
  allowed_methods: WebMethod[];
  allowed_domains: string[];
  denied_domains: string[];
  block_private_ips: boolean;
  max_redirects: number;
  max_response_bytes: number;
  timeout_ms?: number;
}

export interface EnvPolicy {
  allow: string[];
}

export interface ToolSignature {
  params_schema: JsonSchema;
  result_schema: JsonSchema;
  timeout_ms: number;
  description?: string;
}

export interface SignatureCatalog {
  spec_version: "5";
  models: Record<string, ModelProfile>;
  decisions: Record<string, DecisionProfile>;
  shell_profiles: Record<string, ShellProfile>;
  fs_roots: Record<string, FsRootConfig>;
  web: {
    search: WebSearchPolicy;
    fetch: WebFetchPolicy;
  };
  env?: EnvPolicy;
  js_tools: Record<string, ToolSignature>;
  mcp_tools: Record<string, Record<string, ToolSignature>>;
}

export interface EmbeddedWorkflowConfig {
  prompt?: string;
  output?: string;
  catalog?: string;
  inputs?: Record<string, unknown>;
  model?: string;
  max_attempts?: number;
  temperature?: number;
}

export interface ParsedWorkflowCatalog {
  catalog: SignatureCatalog;
  workflow?: EmbeddedWorkflowConfig;
  workflows?: EmbeddedWorkflowConfig[];
}

const READ_PERMS: FsPermission[] = ["read", "exists", "list", "stat"];
const READWRITE_PERMS: FsPermission[] = ["read", "write", "append", "exists", "list", "stat"];

const DEFAULT_MAX_FILE_BYTES = 1_048_576; // 1 MB
const DEFAULT_MAX_RESPONSE_BYTES = 524_288; // 512 KB
const DEFAULT_TOOL_TIMEOUT_MS = 10_000;
const DEFAULT_SHELL_TIMEOUT_MS = 10_000;
const DEFAULT_SHELL_OUTPUT_BYTES = 65_536;

export function createEmptyCatalog(): SignatureCatalog {
  return {
    spec_version: "5",
    models: {},
    decisions: {},
    shell_profiles: {},
    fs_roots: {},
    web: {
      search: { enabled: false, max_results_cap: 0 },
      fetch: {
        enabled: false,
        allowed_methods: [],
        allowed_domains: [],
        denied_domains: [],
        block_private_ips: true,
        max_redirects: 0,
        max_response_bytes: 0,
      },
    },
    js_tools: {},
    mcp_tools: {},
  };
}

/**
 * Parse a compact human-readable type shorthand (used in simplified catalog.json `args`/`returns`)
 * into a canonical JSON Schema.
 *
 * Examples:
 *   "int" -> { type: "integer" }
 *   "string?" -> { anyOf: [{ type: "string" }, { type: "null" }] }
 *   "list<string>" -> { type: "array", items: { type: "string" } }
 *   "\"free\" | \"pro\"" -> { type: "string", enum: ["free", "pro"] }
 *   { "amount_cents": "int", "note?": "string" } -> closed object JSON Schema
 */
export function shorthandToJsonSchema(spec: unknown): JsonSchema {
  if (spec === undefined || spec === null) {
    return { type: "object", properties: {}, required: [], additionalProperties: false };
  }
  if (typeof spec === "string") {
    const t = parseSimpleTypeString(spec.trim());
    const res = splTypeToJsonSchema(t, { strict: false });
    if (!res.ok) throw new Error(`Invalid catalog shorthand type '${spec}': ${res.reason}`);
    return res.schema;
  }
  if (typeof spec === "object" && !Array.isArray(spec)) {
    const obj = spec as Record<string, unknown>;
    // Already a standard JSON Schema if it has a JSON Schema `type` or `anyOf` or `enum` with schema shape
    if (
      (typeof obj.type === "string" &&
        ["object", "array", "string", "integer", "number", "boolean", "null"].includes(obj.type) &&
        ("properties" in obj || "items" in obj || "additionalProperties" in obj || Object.keys(obj).length === 1)) ||
      Array.isArray(obj.anyOf) ||
      Array.isArray(obj.enum)
    ) {
      return obj as JsonSchema;
    }

    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const rawKey of sortKeysCodePoint(Object.keys(obj))) {
      const optional = rawKey.endsWith("?");
      const key = optional ? rawKey.slice(0, -1) : rawKey;
      const valSpec = obj[rawKey];
      properties[key] = shorthandToJsonSchema(valSpec);
      if (!optional) {
        required.push(key);
      }
    }
    return {
      additionalProperties: false,
      properties,
      required,
      type: "object",
    };
  }
  throw new Error(`Invalid catalog type shorthand: ${JSON.stringify(spec)}`);
}

function parseSimpleTypeString(raw: string): SplType {
  const s = raw.trim();
  if (s.endsWith("?")) {
    return makeNullable(parseSimpleTypeString(s.slice(0, -1)));
  }
  if (s.includes("|")) {
    const parts = s.split("|").map((p) => p.trim());
    let hasNull = false;
    const lits: string[] = [];
    const others: string[] = [];
    for (const p of parts) {
      if (p === "null") hasNull = true;
      else if (p.startsWith('"') && p.endsWith('"')) lits.push(JSON.parse(p) as string);
      else if (p.startsWith("'") && p.endsWith("'")) lits.push(p.slice(1, -1));
      else others.push(p);
    }
    if (others.length === 0 && lits.length >= 2) {
      const u = makeStrUnion(lits);
      return hasNull ? makeNullable(u) : u;
    }
    if (lits.length === 0 && hasNull && others.length === 1) {
      return makeNullable(parseSimpleTypeString(others[0]));
    }
    throw new Error(`Unsupported union in catalog shorthand: '${raw}'`);
  }
  if (s.startsWith("list<") && s.endsWith(">")) {
    return makeList(parseSimpleTypeString(s.slice(5, -1)));
  }
  if (s.startsWith("map<") && s.endsWith(">")) {
    const inner = s.slice(4, -1);
    const comma = inner.indexOf(",");
    if (comma === -1) throw new Error(`Invalid map shorthand '${raw}'; expected map<string, T>`);
    return makeMap(parseSimpleTypeString(inner.slice(comma + 1)));
  }
  switch (s) {
    case "null":
      return T_NULL;
    case "bool":
    case "boolean":
      return T_BOOL;
    case "int":
    case "integer":
      return T_INT;
    case "float":
    case "number":
      return T_FLOAT;
    case "string":
      return T_STRING;
    case "json":
      return T_JSON;
    default:
      throw new Error(`Unknown type '${s}' in catalog shorthand`);
  }
}

const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

function normalizeModelProfile(name: string, raw: unknown): ModelProfile {
  if (typeof raw === "string") {
    return {
      provider: "openai",
      model: raw,
      max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      strict_schema: true,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`models.${name}: expected model ID string or object`);
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.model !== "string" || !o.model) {
    throw new Error(`models.${name}: missing 'model' string`);
  }
  const out: ModelProfile = {
    provider: typeof o.provider === "string" ? o.provider : "openai",
    model: o.model,
    max_output_tokens: typeof o.max_output_tokens === "number" ? o.max_output_tokens : DEFAULT_MAX_OUTPUT_TOKENS,
    strict_schema: typeof o.strict_schema === "boolean" ? o.strict_schema : true,
  };
  if (typeof o.temperature === "number") out.temperature = o.temperature;
  if (typeof o.reasoning_effort === "string") out.reasoning_effort = o.reasoning_effort as ReasoningEffort;
  if (typeof o.store === "boolean") out.store = o.store;
  if (typeof o.timeout_ms === "number") out.timeout_ms = o.timeout_ms;
  return out;
}

function normalizeDecisionProfile(name: string, raw: unknown): DecisionProfile {
  if (typeof raw === "string") {
    return {
      adapter: "openai_logprobs",
      model: raw,
      top_logprobs: 20,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`decisions.${name}: expected model ID string or object`);
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.model !== "string" || !o.model) {
    throw new Error(`decisions.${name}: missing 'model' string`);
  }
  const out: DecisionProfile = {
    adapter: typeof o.adapter === "string" ? o.adapter : "openai_logprobs",
    model: o.model,
    top_logprobs: typeof o.top_logprobs === "number" ? o.top_logprobs : 20,
  };
  if (typeof o.temperature === "number") out.temperature = o.temperature;
  if (typeof o.store === "boolean") out.store = o.store;
  if (typeof o.timeout_ms === "number") out.timeout_ms = o.timeout_ms;
  return out;
}

function normalizeFsRoot(name: string, raw: unknown): FsRootConfig {
  if (raw === "read" || raw === "ro") {
    return { permissions: [...READ_PERMS], max_file_bytes: DEFAULT_MAX_FILE_BYTES };
  }
  if (raw === "readwrite" || raw === "rw" || raw === "write") {
    return { permissions: [...READWRITE_PERMS], max_file_bytes: DEFAULT_MAX_FILE_BYTES };
  }
  if (Array.isArray(raw)) {
    return { permissions: raw as FsPermission[], max_file_bytes: DEFAULT_MAX_FILE_BYTES };
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`fs.${name}: expected "read", "readwrite", permission array, or config object`);
  }
  const o = raw as Record<string, unknown>;
  let permissions: FsPermission[];
  if (o.permissions === "read" || o.permissions === "ro") permissions = [...READ_PERMS];
  else if (o.permissions === "readwrite" || o.permissions === "rw") permissions = [...READWRITE_PERMS];
  else if (Array.isArray(o.permissions)) permissions = o.permissions as FsPermission[];
  else throw new Error(`fs_roots.${name}: permissions must be an array or "read"/"readwrite"`);

  return {
    permissions,
    max_file_bytes: typeof o.max_file_bytes === "number" ? o.max_file_bytes : DEFAULT_MAX_FILE_BYTES,
  };
}

function joinLegacyArgvToCommand(tokens: string[]): string {
  return tokens
    .map((tok) => {
      if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(tok)) return tok;
      if (/^[A-Za-z0-9_./:=+-]+$/.test(tok)) return tok;
      if (!tok.includes("'")) return `'${tok}'`;
      return `"${tok.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    })
    .join(" ");
}

function normalizeShellProfile(name: string, raw: unknown): ShellProfile {
  if (typeof raw === "string") {
    const command = raw.trim();
    if (!command) throw new Error(`shell.${name}: command string cannot be empty`);
    return {
      command,
      cwd_root: "workspace",
      params_schema: shorthandToJsonSchema(undefined),
      env_allowlist: [],
      timeout_ms: DEFAULT_SHELL_TIMEOUT_MS,
      max_stdout_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
      max_stderr_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`shell.${name}: must be a command string or table`);
  }
  const o = raw as Record<string, unknown>;

  let command: string;
  if (typeof o.command === "string") {
    command = o.command.trim();
  } else if (typeof o.cmd === "string") {
    command = o.cmd.trim();
  } else if (Array.isArray(o.cmd)) {
    const cmd = o.cmd.map(String);
    if (cmd.length === 0) throw new Error(`shell.${name}: cmd array cannot be empty`);
    command = joinLegacyArgvToCommand(cmd);
  } else if (typeof o.executable === "string") {
    const base = Array.isArray(o.base_argv) ? o.base_argv.map(String) : [];
    const tmpl = Array.isArray(o.argv_template) ? o.argv_template.map(String) : [];
    command = joinLegacyArgvToCommand([o.executable, ...base, ...tmpl]);
  } else {
    throw new Error(`shell.${name}: missing 'cmd' or 'command' string`);
  }
  if (!command) {
    throw new Error(`shell.${name}: command cannot be empty`);
  }

  const params_schema =
    o.params_schema !== undefined
      ? (o.params_schema as JsonSchema)
      : shorthandToJsonSchema(o.args);

  const out: ShellProfile = {
    command,
    cwd_root: typeof o.cwd_root === "string" ? o.cwd_root : typeof o.cwd === "string" ? o.cwd : "workspace",
    params_schema,
    env_allowlist: Array.isArray(o.env_allowlist) ? (o.env_allowlist as string[]) : [],
    timeout_ms: typeof o.timeout_ms === "number" ? o.timeout_ms : DEFAULT_SHELL_TIMEOUT_MS,
    max_stdout_bytes: typeof o.max_stdout_bytes === "number" ? o.max_stdout_bytes : DEFAULT_SHELL_OUTPUT_BYTES,
    max_stderr_bytes: typeof o.max_stderr_bytes === "number" ? o.max_stderr_bytes : DEFAULT_SHELL_OUTPUT_BYTES,
  };
  if (typeof o.shell === "string" && o.shell.trim()) {
    out.shell = o.shell.trim();
  }
  return out;
}

function normalizeWebPolicy(raw: unknown): SignatureCatalog["web"] {
  const base = createEmptyCatalog().web;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const o = raw as Record<string, unknown>;

  let search = base.search;
  if (o.search === true) {
    search = { enabled: true, max_results_cap: 5 };
  } else if (typeof o.search === "number") {
    search = { enabled: o.search > 0, max_results_cap: o.search };
  } else if (o.search && typeof o.search === "object" && !Array.isArray(o.search)) {
    const s = o.search as Record<string, unknown>;
    search = {
      enabled: typeof s.enabled === "boolean" ? s.enabled : true,
      max_results_cap: typeof s.max_results_cap === "number" ? s.max_results_cap : 5,
    };
  }

  let fetchPol = base.fetch;
  if (o.fetch === true) {
    fetchPol = {
      enabled: true,
      allowed_methods: ["GET", "HEAD"],
      allowed_domains: ["*"],
      denied_domains: [],
      block_private_ips: true,
      max_redirects: 3,
      max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
    };
  } else if (Array.isArray(o.fetch)) {
    const domains = o.fetch.map(String);
    fetchPol =
      domains.length === 0
        ? base.fetch
        : {
            enabled: true,
            allowed_methods: ["GET", "HEAD"],
            allowed_domains: domains,
            denied_domains: [],
            block_private_ips: true,
            max_redirects: 3,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
          };
  } else if (o.fetch && typeof o.fetch === "object") {
    const f = o.fetch as Record<string, unknown>;
    const allowedDomains = Array.isArray(f.allowed_domains)
      ? f.allowed_domains.map(String)
      : Array.isArray(f.domains)
        ? f.domains.map(String)
        : [];
    fetchPol = {
      enabled: typeof f.enabled === "boolean" ? f.enabled : allowedDomains.length > 0,
      allowed_methods: Array.isArray(f.allowed_methods)
        ? (f.allowed_methods as WebMethod[])
        : Array.isArray(f.methods)
          ? (f.methods as WebMethod[])
          : ["GET", "HEAD"],
      allowed_domains: allowedDomains,
      denied_domains: Array.isArray(f.denied_domains) ? f.denied_domains.map(String) : [],
      block_private_ips: typeof f.block_private_ips === "boolean" ? f.block_private_ips : true,
      max_redirects: typeof f.max_redirects === "number" ? f.max_redirects : 3,
      max_response_bytes:
        typeof f.max_response_bytes === "number" ? f.max_response_bytes : DEFAULT_MAX_RESPONSE_BYTES,
      ...(typeof f.timeout_ms === "number" ? { timeout_ms: f.timeout_ms } : {}),
    };
  }

  return { search, fetch: fetchPol };
}

function normalizeToolSignature(label: string, raw: unknown): ToolSignature {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label}: must be a tool signature object`);
  }
  const o = raw as Record<string, unknown>;
  const params_schema =
    o.params_schema !== undefined ? (o.params_schema as JsonSchema) : shorthandToJsonSchema(o.args);
  const result_schema =
    o.result_schema !== undefined ? (o.result_schema as JsonSchema) : shorthandToJsonSchema(o.returns);
  const out: ToolSignature = {
    params_schema,
    result_schema,
    timeout_ms: typeof o.timeout_ms === "number" ? o.timeout_ms : DEFAULT_TOOL_TIMEOUT_MS,
  };
  if (typeof o.description === "string") out.description = o.description;
  return out;
}

/**
 * Validates and normalizes either a human-friendly shorthand `catalog.toml` (or JSON object)
 * or a full canonical SPL v5 Signature Catalog into the exact canonical `SignatureCatalog` representation.
 */
export function validateSignatureCatalog(raw: unknown): SignatureCatalog {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Signature catalog must be a TOML table or JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.spec_version !== undefined && obj.spec_version !== "5") {
    throw new Error(`Unsupported catalog spec_version: ${String(obj.spec_version)}`);
  }

  const models: Record<string, ModelProfile> = {};
  if (obj.models && typeof obj.models === "object" && !Array.isArray(obj.models)) {
    for (const [k, v] of Object.entries(obj.models as Record<string, unknown>)) {
      models[k] = normalizeModelProfile(k, v);
    }
  }

  const decisions: Record<string, DecisionProfile> = {};
  if (obj.decisions && typeof obj.decisions === "object" && !Array.isArray(obj.decisions)) {
    for (const [k, v] of Object.entries(obj.decisions as Record<string, unknown>)) {
      decisions[k] = normalizeDecisionProfile(k, v);
    }
  }

  const fs_roots: Record<string, FsRootConfig> = {};
  const rawFs = (obj.fs_roots ?? obj.fs) as Record<string, unknown> | undefined;
  if (rawFs && typeof rawFs === "object" && !Array.isArray(rawFs)) {
    for (const [k, v] of Object.entries(rawFs)) {
      fs_roots[k] = normalizeFsRoot(k, v);
    }
  }

  const shell_profiles: Record<string, ShellProfile> = {};
  const rawShell = (obj.shell_profiles ?? obj.shell) as Record<string, unknown> | undefined;
  if (rawShell && typeof rawShell === "object" && !Array.isArray(rawShell)) {
    for (const [k, v] of Object.entries(rawShell)) {
      shell_profiles[k] = normalizeShellProfile(k, v);
    }
  }

  const js_tools: Record<string, ToolSignature> = {};
  const rawTools = (obj.js_tools ?? obj.tools) as Record<string, unknown> | undefined;
  if (rawTools && typeof rawTools === "object" && !Array.isArray(rawTools)) {
    for (const [k, v] of Object.entries(rawTools)) {
      js_tools[k] = normalizeToolSignature(`tools.${k}`, v);
    }
  }

  const mcp_tools: Record<string, Record<string, ToolSignature>> = {};
  const rawMcp = (obj.mcp_tools ?? obj.mcp) as Record<string, unknown> | undefined;
  if (rawMcp && typeof rawMcp === "object" && !Array.isArray(rawMcp)) {
    for (const [srv, toolsObj] of Object.entries(rawMcp)) {
      if (!toolsObj || typeof toolsObj !== "object" || Array.isArray(toolsObj)) continue;
      mcp_tools[srv] = {};
      for (const [tName, tDef] of Object.entries(toolsObj as Record<string, unknown>)) {
        mcp_tools[srv][tName] = normalizeToolSignature(`mcp.${srv}.${tName}`, tDef);
      }
    }
  }

  let env: EnvPolicy | undefined;
  if (obj.env !== undefined) {
    if (Array.isArray(obj.env)) {
      env = { allow: obj.env.map(String) };
    } else if (obj.env && typeof obj.env === "object") {
      const eo = obj.env as Record<string, unknown>;
      const rawAllow = eo.allow ?? eo.allowlist;
      if (Array.isArray(rawAllow)) {
        env = { allow: rawAllow.map(String) };
      } else {
        throw new Error("env: expected 'allow' string array");
      }
    } else {
      throw new Error("env: expected table with 'allow' string array or string array");
    }
  }

  return {
    spec_version: "5",
    models,
    decisions,
    shell_profiles,
    fs_roots,
    web: normalizeWebPolicy(obj.web),
    ...(env ? { env } : {}),
    js_tools,
    mcp_tools,
  };
}

export function extractWorkflowConfig(raw: unknown): EmbeddedWorkflowConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  let wfObj: Record<string, unknown> | undefined;
  if (obj.workflow !== undefined) {
    if (!obj.workflow || typeof obj.workflow !== "object" || Array.isArray(obj.workflow)) {
      throw new Error("workflow: must be a TOML table or JSON object");
    }
    wfObj = obj.workflow as Record<string, unknown>;
  }

  const out: EmbeddedWorkflowConfig = {};

  const rawPrompt = wfObj?.prompt ?? obj.prompt;
  if (rawPrompt !== undefined) {
    if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
      throw new Error("workflow.prompt: must be a non-empty string");
    }
    out.prompt = rawPrompt.trim();
  }

  const rawOutput = wfObj?.output ?? wfObj?.out ?? obj.output ?? obj.out;
  if (rawOutput !== undefined) {
    if (typeof rawOutput !== "string" || !rawOutput.trim()) {
      throw new Error("workflow.output: must be a non-empty file path string");
    }
    out.output = rawOutput.trim();
  }

  const topInputs = obj.inputs;
  const wfInputs = wfObj?.inputs;
  if (topInputs !== undefined && (!topInputs || typeof topInputs !== "object" || Array.isArray(topInputs))) {
    throw new Error("inputs: must be a TOML table or JSON object");
  }
  if (wfInputs !== undefined && (!wfInputs || typeof wfInputs !== "object" || Array.isArray(wfInputs))) {
    throw new Error("workflow.inputs: must be a TOML table or JSON object");
  }
  if (topInputs !== undefined || wfInputs !== undefined) {
    out.inputs = {
      ...((topInputs as Record<string, unknown> | undefined) ?? {}),
      ...((wfInputs as Record<string, unknown> | undefined) ?? {}),
    };
  }

  if (wfObj?.catalog !== undefined) {
    if (typeof wfObj.catalog !== "string" || !wfObj.catalog.trim()) {
      throw new Error("workflow.catalog: must be a non-empty file path string");
    }
    out.catalog = wfObj.catalog.trim();
  }

  if (wfObj?.model !== undefined) {
    if (typeof wfObj.model !== "string" || !wfObj.model.trim()) {
      throw new Error("workflow.model: must be a non-empty string");
    }
    out.model = wfObj.model.trim();
  }

  if (wfObj?.max_attempts !== undefined) {
    if (typeof wfObj.max_attempts !== "number" || !Number.isInteger(wfObj.max_attempts) || wfObj.max_attempts < 1) {
      throw new Error("workflow.max_attempts: must be a positive integer");
    }
    out.max_attempts = wfObj.max_attempts;
  }

  if (wfObj?.temperature !== undefined) {
    if (typeof wfObj.temperature !== "number" || !Number.isFinite(wfObj.temperature)) {
      throw new Error("workflow.temperature: must be a finite number");
    }
    out.temperature = wfObj.temperature;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Extracts an ordered `[[workflows]]` array of multi-file workflow specs from a
 * parsed TOML/JSON manifest (each entry may specify `output`, `prompt`, `catalog`,
 * `inputs`, `model`, `max_attempts`, `temperature`).
 */
export function extractWorkflowsConfig(raw: unknown): EmbeddedWorkflowConfig[] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.workflows === undefined) return undefined;
  if (!Array.isArray(obj.workflows)) {
    throw new Error("workflows: expected an array of tables ([[workflows]])");
  }
  const out: EmbeddedWorkflowConfig[] = [];
  for (let i = 0; i < obj.workflows.length; i++) {
    const item = obj.workflows[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`workflows[${i}]: expected a table`);
    }
    const wf = extractWorkflowConfig({ workflow: item });
    if (wf) out.push(wf);
  }
  return out.length > 0 ? out : undefined;
}

function matchCatalogDomainPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase();
  if (pat === "*") return true;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(2);
    return host === suffix || host.endsWith("." + suffix);
  }
  return host === pat;
}

/**
 * Returns `true` when `cat` declares zero capabilities (pure computation only).
 */
export function isCatalogEmpty(cat: SignatureCatalog): boolean {
  return (
    Object.keys(cat.models).length === 0 &&
    Object.keys(cat.decisions).length === 0 &&
    Object.keys(cat.shell_profiles).length === 0 &&
    Object.keys(cat.fs_roots).length === 0 &&
    !cat.web.search.enabled &&
    !cat.web.fetch.enabled &&
    !(cat.env && cat.env.allow.length > 0) &&
    Object.keys(cat.js_tools).length === 0 &&
    Object.keys(cat.mcp_tools).length === 0
  );
}

/**
 * Deterministically merges multiple per-file / module `SignatureCatalog` objects into
 * a single master `SignatureCatalog` (union of capabilities; conflicting definitions for
 * the same named profile/tool throw a clear error).
 */
export function mergeSignatureCatalogs(catalogs: SignatureCatalog[]): SignatureCatalog {
  const merged = createEmptyCatalog();
  let anyWebFetch = false;
  const fetchDomains = new Set<string>();
  const fetchMethods = new Set<WebMethod>();
  let fetchDenied: Set<string> | null = null;
  let fetchBlockPrivate = true;
  let fetchMaxRedirects = 3;
  let fetchMaxBytes = DEFAULT_MAX_RESPONSE_BYTES;
  let fetchTimeoutMs: number | undefined;
  let anyEnv = false;
  const envAllow = new Set<string>();

  for (const cat of catalogs) {
    for (const [k, v] of Object.entries(cat.models)) {
      if (merged.models[k] && canonicalJsonStringify(merged.models[k]) !== canonicalJsonStringify(v)) {
        throw new Error(`Conflicting definitions for model profile '${k}' across per-file catalogs`);
      }
      merged.models[k] = { ...v };
    }
    for (const [k, v] of Object.entries(cat.decisions)) {
      if (merged.decisions[k] && canonicalJsonStringify(merged.decisions[k]) !== canonicalJsonStringify(v)) {
        throw new Error(`Conflicting definitions for decision profile '${k}' across per-file catalogs`);
      }
      merged.decisions[k] = { ...v };
    }
    for (const [k, v] of Object.entries(cat.shell_profiles)) {
      if (merged.shell_profiles[k] && canonicalJsonStringify(merged.shell_profiles[k]) !== canonicalJsonStringify(v)) {
        throw new Error(`Conflicting definitions for shell profile '${k}' across per-file catalogs`);
      }
      merged.shell_profiles[k] = { ...v, env_allowlist: [...v.env_allowlist] };
    }
    for (const [root, v] of Object.entries(cat.fs_roots)) {
      const prev = merged.fs_roots[root];
      if (!prev) {
        merged.fs_roots[root] = { permissions: [...v.permissions], max_file_bytes: v.max_file_bytes };
      } else {
        const permSet = new Set<FsPermission>([...prev.permissions, ...v.permissions]);
        merged.fs_roots[root] = {
          permissions: sortKeysCodePoint(permSet) as FsPermission[],
          max_file_bytes: Math.max(prev.max_file_bytes, v.max_file_bytes),
        };
      }
    }
    if (cat.web.search.enabled) {
      merged.web.search = {
        enabled: true,
        max_results_cap: merged.web.search.enabled
          ? Math.max(merged.web.search.max_results_cap, cat.web.search.max_results_cap)
          : cat.web.search.max_results_cap,
      };
    }
    if (cat.web.fetch.enabled) {
      anyWebFetch = true;
      for (const d of cat.web.fetch.allowed_domains) fetchDomains.add(d);
      for (const m of cat.web.fetch.allowed_methods) fetchMethods.add(m);
      if (fetchDenied === null) {
        fetchDenied = new Set(cat.web.fetch.denied_domains);
      } else {
        const nextDenied = new Set<string>();
        for (const d of fetchDenied) {
          if (cat.web.fetch.denied_domains.includes(d)) nextDenied.add(d);
        }
        fetchDenied = nextDenied;
      }
      if (!cat.web.fetch.block_private_ips) fetchBlockPrivate = false;
      fetchMaxRedirects = Math.max(fetchMaxRedirects, cat.web.fetch.max_redirects);
      fetchMaxBytes = Math.max(fetchMaxBytes, cat.web.fetch.max_response_bytes);
      if (cat.web.fetch.timeout_ms !== undefined) {
        fetchTimeoutMs =
          fetchTimeoutMs === undefined ? cat.web.fetch.timeout_ms : Math.max(fetchTimeoutMs, cat.web.fetch.timeout_ms);
      }
    }
    if (cat.env) {
      anyEnv = true;
      for (const k of cat.env.allow) envAllow.add(k);
    }
    for (const [k, v] of Object.entries(cat.js_tools)) {
      if (merged.js_tools[k] && canonicalJsonStringify(merged.js_tools[k]) !== canonicalJsonStringify(v)) {
        throw new Error(`Conflicting definitions for JS tool '${k}' across per-file catalogs`);
      }
      merged.js_tools[k] = { ...v };
    }
    for (const [srv, tools] of Object.entries(cat.mcp_tools)) {
      merged.mcp_tools[srv] = merged.mcp_tools[srv] ?? {};
      for (const [tName, v] of Object.entries(tools)) {
        if (
          merged.mcp_tools[srv][tName] &&
          canonicalJsonStringify(merged.mcp_tools[srv][tName]) !== canonicalJsonStringify(v)
        ) {
          throw new Error(`Conflicting definitions for MCP tool '${srv}.${tName}' across per-file catalogs`);
        }
        merged.mcp_tools[srv][tName] = { ...v };
      }
    }
  }

  if (anyWebFetch) {
    merged.web.fetch = {
      enabled: true,
      allowed_domains: sortKeysCodePoint(fetchDomains),
      allowed_methods: sortKeysCodePoint(fetchMethods) as WebMethod[],
      denied_domains: sortKeysCodePoint(fetchDenied ?? []),
      block_private_ips: fetchBlockPrivate,
      max_redirects: fetchMaxRedirects,
      max_response_bytes: fetchMaxBytes,
      ...(fetchTimeoutMs !== undefined ? { timeout_ms: fetchTimeoutMs } : {}),
    };
  }
  if (anyEnv) {
    merged.env = { allow: sortKeysCodePoint(envAllow) };
  }

  return validateSignatureCatalog(merged);
}

/**
 * Verifies that every capability declared in `sub` (e.g. a per-file `<stem>.toml`)
 * stays strictly within `ceiling` (the root `catalog.toml` when root defines a ceiling).
 */
export function validateCatalogWithinCeiling(
  label: string,
  sub: SignatureCatalog,
  ceiling: SignatureCatalog
): void {
  const violations: string[] = [];

  for (const k of Object.keys(sub.models)) {
    if (!ceiling.models[k]) violations.push(`model '${k}' is not permitted by root catalog ceiling`);
  }
  for (const k of Object.keys(sub.decisions)) {
    if (!ceiling.decisions[k]) violations.push(`decision '${k}' is not permitted by root catalog ceiling`);
  }
  for (const [root, cfg] of Object.entries(sub.fs_roots)) {
    const ceilFs = ceiling.fs_roots[root];
    if (!ceilFs) {
      violations.push(`fs root '${root}' is not permitted by root catalog ceiling`);
    } else {
      const ceilPerms = new Set(ceilFs.permissions);
      for (const p of cfg.permissions) {
        const ok =
          p === "walk" ? ceilPerms.has("walk") || (ceilPerms.has("list") && ceilPerms.has("stat")) : ceilPerms.has(p);
        if (!ok) violations.push(`fs '${root}.${p}' exceeds root catalog ceiling`);
      }
    }
  }
  if (sub.web.search.enabled) {
    if (!ceiling.web.search.enabled) {
      violations.push("web.search is disabled by root catalog ceiling");
    } else if (sub.web.search.max_results_cap > ceiling.web.search.max_results_cap) {
      violations.push(
        `web.search max_results_cap (${sub.web.search.max_results_cap}) exceeds root ceiling (${ceiling.web.search.max_results_cap})`
      );
    }
  }
  if (sub.web.fetch.enabled) {
    if (!ceiling.web.fetch.enabled) {
      violations.push("web.fetch is disabled by root catalog ceiling");
    } else {
      for (const m of sub.web.fetch.allowed_methods) {
        if (!ceiling.web.fetch.allowed_methods.includes(m)) {
          violations.push(`web.fetch method '${m}' exceeds root ceiling [${ceiling.web.fetch.allowed_methods.join(", ")}]`);
        }
      }
      for (const dom of sub.web.fetch.allowed_domains) {
        if (dom === "*" && !ceiling.web.fetch.allowed_domains.includes("*")) {
          violations.push("web.fetch wildcard domain '*' exceeds root ceiling");
          continue;
        }
        const testHost = dom.startsWith("*.") ? `sub.${dom.slice(2)}` : dom;
        const ok =
          dom === "*"
            ? ceiling.web.fetch.allowed_domains.includes("*")
            : ceiling.web.fetch.allowed_domains.some((pat) => matchCatalogDomainPattern(testHost, pat));
        if (!ok) {
          violations.push(`web.fetch domain '${dom}' exceeds root ceiling [${ceiling.web.fetch.allowed_domains.join(", ")}]`);
        }
      }
      if (!sub.web.fetch.block_private_ips && ceiling.web.fetch.block_private_ips) {
        violations.push("web.fetch block_private_ips=false violates root ceiling");
      }
    }
  }
  if (sub.env && ceiling.env) {
    for (const k of sub.env.allow) {
      if (!ceiling.env.allow.includes(k)) {
        violations.push(`env '${k}' is not in root catalog [env].allow`);
      }
    }
  }
  for (const k of Object.keys(sub.shell_profiles)) {
    if (!ceiling.shell_profiles[k]) violations.push(`shell '${k}' is not permitted by root catalog ceiling`);
  }
  for (const k of Object.keys(sub.js_tools)) {
    if (!ceiling.js_tools[k]) violations.push(`tool '${k}' is not permitted by root catalog ceiling`);
  }
  for (const [srv, tools] of Object.entries(sub.mcp_tools)) {
    for (const tName of Object.keys(tools)) {
      if (!ceiling.mcp_tools[srv]?.[tName]) {
        violations.push(`mcp '${srv}.${tName}' is not permitted by root catalog ceiling`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Capability ceiling violation in '${label}':\n  - ${violations.join("\n  - ")}`
    );
  }
}

/**
 * Summarizes all capabilities declared in a `SignatureCatalog` as compact strings.
 */
export function describeCatalogCapabilities(cat: SignatureCatalog): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(cat.models)) out.push(`model:${k}(${v.model})`);
  for (const [k, v] of Object.entries(cat.decisions)) out.push(`decision:${k}(${v.model})`);
  for (const [root, v] of Object.entries(cat.fs_roots)) out.push(`fs:${root}[${v.permissions.join(",")}]`);
  if (cat.web.search.enabled) out.push(`web:search(cap=${cat.web.search.max_results_cap})`);
  if (cat.web.fetch.enabled) {
    out.push(`web:fetch([${cat.web.fetch.allowed_domains.join(",")}] ${cat.web.fetch.allowed_methods.join(",")})`);
  }
  if (cat.env && cat.env.allow.length > 0) out.push(`env:[${cat.env.allow.join(",")}]`);
  for (const k of Object.keys(cat.shell_profiles)) out.push(`shell:${k}`);
  for (const k of Object.keys(cat.js_tools)) out.push(`tool:${k}`);
  for (const [srv, tools] of Object.entries(cat.mcp_tools)) {
    for (const t of Object.keys(tools)) out.push(`mcp:${srv}.${t}`);
  }
  return sortKeysCodePoint(out);
}

export function parseCatalogToml(tomlText: string): SignatureCatalog {
  const parsed = parseToml(tomlText);
  return validateSignatureCatalog(parsed);
}

/**
 * Parse a Signature Catalog from TOML (default) or JSON (when `filePath` ends with `.json`
 * or the trimmed content begins with `{`).
 */
export function parseCatalogText(text: string, filePath?: string): SignatureCatalog {
  return parseWorkflowCatalogText(text, filePath).catalog;
}

/**
 * Parse both the normalized `SignatureCatalog` and optional embedded `[workflow]`
 * metadata (`prompt`, `output`, `inputs`, `model`, `max_attempts`, `temperature`)
 * from a TOML or JSON file. Embedded workflow fields do NOT affect `catalog_sha256`.
 */
export function parseWorkflowCatalogText(text: string, filePath?: string): ParsedWorkflowCatalog {
  const isJson =
    (filePath !== undefined && filePath.toLowerCase().endsWith(".json")) ||
    text.trimStart().startsWith("{");
  const raw: unknown = isJson ? JSON.parse(text) : parseToml(text);
  return {
    catalog: validateSignatureCatalog(raw),
    workflow: extractWorkflowConfig(raw),
    workflows: extractWorkflowsConfig(raw),
  };
}

export function parseWorkflowCatalogToml(tomlText: string): ParsedWorkflowCatalog {
  const raw = parseToml(tomlText);
  return {
    catalog: validateSignatureCatalog(raw),
    workflow: extractWorkflowConfig(raw),
    workflows: extractWorkflowsConfig(raw),
  };
}

export function computeCatalogSha256(catalog: SignatureCatalog): string {
  return sha256Hex(canonicalJsonStringify(catalog));
}

/**
 * Convert a JSON Schema from the Signature Catalog into an SPL static type.
 */
export function jsonSchemaToSplType(schema: JsonSchema): SplType {
  if (!schema || typeof schema !== "object" || Object.keys(schema).length === 0) {
    return T_JSON;
  }
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as JsonSchema[];
    const hasNull = branches.some((b) => b.type === "null");
    const nonNull = branches.filter((b) => b.type !== "null");
    if (hasNull && nonNull.length === 1) {
      return makeNullable(jsonSchemaToSplType(nonNull[0]));
    }
    return T_JSON;
  }
  if (Array.isArray(schema.enum)) {
    const lits = (schema.enum as unknown[]).filter((x): x is string => typeof x === "string");
    if (lits.length >= 2 && lits.length === schema.enum.length) {
      return makeStrUnion(lits);
    }
    if (lits.length === 1 && schema.enum.length === 1) {
      return T_STRING;
    }
    return T_JSON;
  }
  switch (schema.type) {
    case "null":
      return T_NULL;
    case "boolean":
      return T_BOOL;
    case "integer":
      return T_INT;
    case "number":
      return T_FLOAT;
    case "string":
      return T_STRING;
    case "array":
      return makeList(jsonSchemaToSplType((schema.items ?? {}) as JsonSchema));
    case "object": {
      const props = schema.properties as Record<string, JsonSchema> | undefined;
      if (props && typeof props === "object") {
        const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
        const fields = sortKeysCodePoint(Object.keys(props)).map((name) => {
          const ft = jsonSchemaToSplType(props[name]);
          return { name, type: required.has(name) ? ft : makeNullable(ft) };
        });
        return makeRecord(fields);
      }
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        return makeMap(jsonSchemaToSplType(schema.additionalProperties as JsonSchema));
      }
      return T_JSON;
    }
    default:
      return T_JSON;
  }
}
