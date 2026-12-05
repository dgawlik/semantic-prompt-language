import * as fs from "node:fs";
import * as path from "node:path";
import { WebMethod, parseCatalogToml } from "./catalog.js";
import { escapeJsonString, sortKeysCodePoint } from "./canonical.js";
import { checkSource } from "./interpreter.js";
import { LOWER_RESERVED_IDENT_WORDS, TYPE_KEYWORD_ROOTS } from "./lark_grammar.js";
import { parsePackageManifestText, removeDependencyFromToml } from "./package.js";

// ============================================================================
// Zero-Dependency YAML 1.2 Subset + JSON Parser for OpenAPI 3.0 Specs
// ============================================================================

interface YamlLine {
  indent: number;
  text: string;
  lineNo: number;
}

function stripYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && raw[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function findTopLevelColon(s: string): number {
  let inSingle = false;
  let inDouble = false;
  let esc = false;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inDouble) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && s[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0 && (i + 1 === s.length || /\s/.test(s[i + 1]))) {
      return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let esc = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inDouble) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && s[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = s.slice(start).trim();
  if (last.length > 0) parts.push(last);
  return parts;
}

function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~" || s === "Null" || s === "NULL") return null;
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;

  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map((it) => parseYamlScalar(it));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const out: Record<string, unknown> = {};
    for (const pair of splitTopLevelCommas(inner)) {
      const ci = findTopLevelColon(pair);
      if (ci === -1) continue;
      const k = parseYamlKey(pair.slice(0, ci));
      const v = parseYamlScalar(pair.slice(ci + 1));
      out[k] = v;
    }
    return out;
  }
  if (/^[+-]?(?:0|[1-9][0-9]*)$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^[+-]?(?:[0-9]+\.[0-9]+|[0-9]+(?:\.[0-9]+)?[eE][+-]?[0-9]+)$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function parseYamlKey(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Parses a YAML 1.2 subset (mappings, sequences, block scalars, flow arrays/objects,
 * quoted & plain scalars) commonly used in OpenAPI 3.0 specifications.
 */
export function parseYaml(yamlText: string): unknown {
  const normalized = yamlText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  const lines: YamlLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") continue;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: raw.trimStart(), lineNo: i + 1 });
  }

  let idx = 0;

  function parseBlockScalar(parentIndent: number, header: string): string {
    const folded = header.startsWith(">");
    const chomp = header.endsWith("-") ? "strip" : header.endsWith("+") ? "keep" : "clip";
    const startLineNo = lines[idx - 1].lineNo;
    // Read directly from rawLines after startLineNo to preserve blank lines & exact indentation
    const collected: string[] = [];
    let blockIndent = -1;
    let rawIdx = startLineNo; // 0-based index of line following header
    while (rawIdx < rawLines.length) {
      const rl = rawLines[rawIdx];
      if (rl.trim() === "") {
        collected.push("");
        rawIdx++;
        continue;
      }
      const ind = rl.length - rl.trimStart().length;
      if (ind <= parentIndent) break;
      if (blockIndent === -1) blockIndent = ind;
      collected.push(rl.slice(Math.min(blockIndent, ind)));
      rawIdx++;
    }
    // Advance `idx` past consumed non-empty lines
    while (idx < lines.length && lines[idx].lineNo <= rawIdx) {
      idx++;
    }
    while (chomp === "strip" && collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
    }
    let body = folded ? collected.join(" ").replace(/\s+/g, " ").trim() : collected.join("\n");
    if (chomp === "clip" && body.length > 0) body += "\n";
    return body;
  }

  function isDoubleQuotedBalanced(s: string): boolean {
    if (!s.startsWith('"') || s.length < 2) return false;
    let esc = false;
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === "\\") {
        esc = true;
        continue;
      }
      if (ch === '"') return i === s.length - 1;
    }
    return false;
  }

  function isSingleQuotedBalanced(s: string): boolean {
    if (!s.startsWith("'") || s.length < 2) return false;
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") {
          i++;
          continue;
        }
        return i === s.length - 1;
      }
    }
    return false;
  }

  function isFlowBalanced(s: string): boolean {
    let inSingle = false;
    let inDouble = false;
    let esc = false;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inDouble) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'" && s[i + 1] === "'") i++;
        else if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
    }
    return depth <= 0 && !inSingle && !inDouble;
  }

  function parseInlineScalarValue(parentIndent: number, initialVal: string): unknown {
    let acc = initialVal;
    if (acc.startsWith('"')) {
      while (!isDoubleQuotedBalanced(acc) && idx < lines.length) {
        acc = `${acc} ${stripYamlComment(lines[idx].text)}`;
        idx++;
      }
      return parseYamlScalar(acc);
    }
    if (acc.startsWith("'")) {
      while (!isSingleQuotedBalanced(acc) && idx < lines.length) {
        acc = `${acc} ${stripYamlComment(lines[idx].text)}`;
        idx++;
      }
      return parseYamlScalar(acc);
    }
    if (acc.startsWith("[") || acc.startsWith("{")) {
      while (!isFlowBalanced(acc) && idx < lines.length) {
        acc = `${acc} ${stripYamlComment(lines[idx].text)}`;
        idx++;
      }
      return parseYamlScalar(acc);
    }
    while (idx < lines.length && lines[idx].indent > parentIndent) {
      acc = `${acc} ${stripYamlComment(lines[idx].text)}`;
      idx++;
    }
    return parseYamlScalar(acc);
  }

  function parseNode(minIndent: number): unknown {
    if (idx >= lines.length || lines[idx].indent < minIndent) return null;
    const cur = lines[idx];
    const clean = stripYamlComment(cur.text);
    if (clean === "-" || clean.startsWith("- ")) {
      return parseSequence(cur.indent);
    }
    if (findTopLevelColon(clean) !== -1) {
      return parseMapping(cur.indent);
    }
    idx++;
    return parseYamlScalar(clean);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < seqIndent) break;
      if (cur.indent > seqIndent) break;
      const clean = stripYamlComment(cur.text);
      if (clean !== "-" && !clean.startsWith("- ")) break;
      idx++;
      const rest = clean.length > 1 ? clean.slice(2).trim() : "";
      if (!rest) {
        if (idx < lines.length && lines[idx].indent > seqIndent) {
          arr.push(parseNode(lines[idx].indent));
        } else {
          arr.push(null);
        }
        continue;
      }
      if (/^[|>][+-]?$/.test(rest)) {
        arr.push(parseBlockScalar(seqIndent, rest));
        continue;
      }
      const colonIdx = findTopLevelColon(rest);
      if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
        // Inline mapping starting on the `- ` line
        const obj: Record<string, unknown> = {};
        const key = parseYamlKey(rest.slice(0, colonIdx));
        const valRaw = rest.slice(colonIdx + 1).trim();
        const itemIndent = seqIndent + 2;
        if (!valRaw) {
          if (idx < lines.length && lines[idx].indent > itemIndent) {
            obj[key] = parseNode(lines[idx].indent);
          } else if (idx < lines.length && lines[idx].indent === itemIndent && stripYamlComment(lines[idx].text).startsWith("-")) {
            obj[key] = parseSequence(lines[idx].indent);
          } else {
            obj[key] = null;
          }
        } else if (/^[|>][+-]?$/.test(valRaw)) {
          obj[key] = parseBlockScalar(itemIndent, valRaw);
        } else {
          obj[key] = parseInlineScalarValue(itemIndent, valRaw);
        }
        // Parse any sibling keys indented under this sequence item
        if (idx < lines.length && lines[idx].indent >= itemIndent) {
          const siblingIndent = lines[idx].indent;
          const restMap = parseMapping(siblingIndent);
          Object.assign(obj, restMap);
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(rest));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < mapIndent) break;
      if (cur.indent > mapIndent) break;
      const clean = stripYamlComment(cur.text);
      if (clean === "-" || clean.startsWith("- ")) break;
      const colonIdx = findTopLevelColon(clean);
      if (colonIdx === -1) break;
      idx++;
      const key = parseYamlKey(clean.slice(0, colonIdx));
      const valRaw = clean.slice(colonIdx + 1).trim();
      if (!valRaw) {
        if (idx < lines.length && lines[idx].indent > mapIndent) {
          obj[key] = parseNode(lines[idx].indent);
        } else if (
          idx < lines.length &&
          lines[idx].indent === mapIndent &&
          (stripYamlComment(lines[idx].text) === "-" || stripYamlComment(lines[idx].text).startsWith("- "))
        ) {
          obj[key] = parseSequence(lines[idx].indent);
        } else {
          obj[key] = null;
        }
      } else if (/^[|>][+-]?$/.test(valRaw)) {
        obj[key] = parseBlockScalar(mapIndent, valRaw);
      } else {
        obj[key] = parseInlineScalarValue(mapIndent, valRaw);
      }
    }
    return obj;
  }

  if (lines.length === 0) return {};
  return parseNode(lines[0].indent);
}

// ============================================================================
// OpenAPI 3.0 Document Model & Importer
// ============================================================================

export interface OpenApiDocument {
  openapi: string;
  info?: { title?: string; version?: string; description?: string };
  servers?: Array<{
    url: string;
    variables?: Record<string, { default?: string; enum?: string[] }>;
  }>;
  paths: Record<string, Record<string, unknown>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
    parameters?: Record<string, Record<string, unknown>>;
    requestBodies?: Record<string, Record<string, unknown>>;
    responses?: Record<string, Record<string, unknown>>;
  };
}

export function parseOpenApiDocument(text: string, sourceLabel = "<input>"): OpenApiDocument {
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    throw new Error(
      `OpenAPI source '${sourceLabel}' returned HTML instead of YAML/JSON (the portal may be behind a WAF or login wall). Download the OpenAPI spec.yml locally and run 'spl import ./spec.yml'.`
    );
  }
  const raw = trimmed.startsWith("{") || trimmed.startsWith("[") ? JSON.parse(trimmed) : parseYaml(trimmed);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid OpenAPI document in '${sourceLabel}': expected top-level object`);
  }
  const doc = raw as Record<string, unknown>;
  if (typeof doc.openapi !== "string" || !doc.openapi.startsWith("3.")) {
    throw new Error(
      `Unsupported or missing OpenAPI version in '${sourceLabel}' (found '${String(doc.openapi ?? "")}'; expected OpenAPI 3.x)`
    );
  }
  if (!doc.paths || typeof doc.paths !== "object" || Array.isArray(doc.paths)) {
    throw new Error(`OpenAPI document '${sourceLabel}' is missing 'paths'`);
  }
  return doc as unknown as OpenApiDocument;
}

const LOWER_RESERVED_SET = new Set<string>(LOWER_RESERVED_IDENT_WORDS);
const TYPE_RESERVED_SET = new Set<string>([...TYPE_KEYWORD_ROOTS, "ClientConfig"]);
const SUPPORTED_HTTP_METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;

function toSnakeCase(raw: string): string {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  let ident = spaced || "api";
  if (/^[0-9]/.test(ident)) ident = `api_${ident}`;
  if (LOWER_RESERVED_SET.has(ident)) ident = `${ident}_op`;
  return ident;
}

function toPascalCase(raw: string): string {
  const parts = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  let ident = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("") || "Model";
  if (/^[0-9]/.test(ident)) ident = `T${ident}`;
  if (TYPE_RESERVED_SET.has(ident)) ident = `${ident}Model`;
  return ident;
}

function sanitizeFieldIdent(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_]/g, "_");
  if (!clean) return "field";
  return /^[0-9]/.test(clean) ? `f_${clean}` : clean;
}

function normalizeSemver(raw?: string): string {
  if (!raw) return "1.0.0";
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
  if (!m) return "1.0.0";
  return `${m[1]}.${m[2] ?? "0"}.${m[3] ?? "0"}`;
}

function extractServersAndDomains(doc: OpenApiDocument, baseUrlOverride?: string): {
  defaultBaseUrl: string;
  domains: string[];
} {
  const domains = new Set<string>();
  let defaultBaseUrl = baseUrlOverride?.replace(/\/+$/, "") ?? "";

  if (baseUrlOverride) {
    try {
      domains.add(new URL(baseUrlOverride).hostname.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  }

  for (const srv of doc.servers ?? []) {
    if (!srv || typeof srv.url !== "string") continue;
    const vars = srv.variables ?? {};
    const expandWith = (overrides: Record<string, string> = {}): string =>
      srv.url.replace(/\{([^}]+)\}/g, (_, k: string) => overrides[k] ?? vars[k]?.default ?? "");

    const defUrl = expandWith().replace(/\/+$/, "");
    if (!defaultBaseUrl && defUrl) defaultBaseUrl = defUrl;
    try {
      domains.add(new URL(defUrl).hostname.toLowerCase());
    } catch {
      // ignore relative URLs
    }

    // Also include enum values for server variables (e.g. Sabre cert + prod environments)
    for (const [vk, vdef] of Object.entries(vars)) {
      for (const ev of vdef?.enum ?? []) {
        const u = expandWith({ [vk]: String(ev) });
        try {
          domains.add(new URL(u).hostname.toLowerCase());
        } catch {
          // ignore
        }
      }
    }
  }

  if (!defaultBaseUrl) defaultBaseUrl = "https://api.example.com";
  if (domains.size === 0) {
    try {
      domains.add(new URL(defaultBaseUrl).hostname.toLowerCase());
    } catch {
      domains.add("*");
    }
  }

  return { defaultBaseUrl, domains: sortKeysCodePoint(domains) };
}

export interface GenerateOpenApiPackageOptions {
  packageName?: string;
  baseUrl?: string;
  version?: string;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

export interface GeneratedOpenApiPackage {
  packageName: string;
  version: string;
  defaultBaseUrl: string;
  domains: string[];
  methods: WebMethod[];
  splToml: string;
  moduleRelPath: string;
  splSource: string;
  operations: Array<{ name: string; method: WebMethod; path: string }>;
  types: string[];
}

export function generateSplPackageFromOpenApi(
  doc: OpenApiDocument,
  opts: GenerateOpenApiPackageOptions = {}
): GeneratedOpenApiPackage {
  const pkgName = toSnakeCase(opts.packageName ?? doc.info?.title ?? "openapi_client");
  const version = normalizeSemver(opts.version ?? doc.info?.version);
  const { defaultBaseUrl, domains } = extractServersAndDomains(doc, opts.baseUrl);
  const maxResponseBytes = opts.maxResponseBytes ?? 5_242_880;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  const compSchemas = doc.components?.schemas ?? {};
  const compParams = doc.components?.parameters ?? {};
  const compReqBodies = doc.components?.requestBodies ?? {};
  const compResponses = doc.components?.responses ?? {};

  function resolveRef(obj: unknown): Record<string, unknown> {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const rec = obj as Record<string, unknown>;
    if (typeof rec.$ref !== "string") return rec;
    const ref = rec.$ref;
    if (ref.startsWith("#/components/schemas/")) {
      return (compSchemas[ref.slice("#/components/schemas/".length)] ?? {}) as Record<string, unknown>;
    }
    if (ref.startsWith("#/components/parameters/")) {
      return (compParams[ref.slice("#/components/parameters/".length)] ?? {}) as Record<string, unknown>;
    }
    if (ref.startsWith("#/components/requestBodies/")) {
      return (compReqBodies[ref.slice("#/components/requestBodies/".length)] ?? {}) as Record<string, unknown>;
    }
    if (ref.startsWith("#/components/responses/")) {
      return (compResponses[ref.slice("#/components/responses/".length)] ?? {}) as Record<string, unknown>;
    }
    return {};
  }

  // Map original schema names -> sanitized PascalCase SPL type names
  const schemaNameToSpl = new Map<string, string>();
  const usedTypeNames = new Set<string>(["ClientConfig"]);
  for (const rawName of sortKeysCodePoint(Object.keys(compSchemas))) {
    let candidate = toPascalCase(rawName);
    let suffix = 2;
    while (usedTypeNames.has(candidate)) {
      candidate = `${toPascalCase(rawName)}${suffix++}`;
    }
    usedTypeNames.add(candidate);
    schemaNameToSpl.set(rawName, candidate);
  }

  // Detect cycles among component schemas so SPL's non-recursive type checker never sees a cycle
  const cyclicSchemas = new Set<string>();
  const schemaDeps = new Map<string, Set<string>>();

  function collectRefs(node: unknown, out: Set<string>): void {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const it of node) collectRefs(it, out);
      return;
    }
    const o = node as Record<string, unknown>;
    if (typeof o.$ref === "string" && o.$ref.startsWith("#/components/schemas/")) {
      out.add(o.$ref.slice("#/components/schemas/".length));
      return;
    }
    for (const v of Object.values(o)) collectRefs(v, out);
  }

  for (const [name, s] of Object.entries(compSchemas)) {
    const deps = new Set<string>();
    collectRefs(s, deps);
    schemaDeps.set(name, deps);
  }

  const topoOrder: string[] = [];
  const visitState = new Map<string, number>(); // 0=unvisited, 1=visiting, 2=done
  function visitSchema(name: string): void {
    const st = visitState.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      cyclicSchemas.add(name);
      return;
    }
    visitState.set(name, 1);
    for (const dep of sortKeysCodePoint(schemaDeps.get(name) ?? [])) {
      if (schemaNameToSpl.has(dep)) visitSchema(dep);
    }
    visitState.set(name, 2);
    topoOrder.push(name);
  }
  for (const name of sortKeysCodePoint(Object.keys(compSchemas))) {
    visitSchema(name);
  }

  interface MergedObjectInfo {
    properties: Record<string, Record<string, unknown>>;
    required: Set<string>;
  }

  function extractMergedObject(schema: Record<string, unknown>, activeRefs: Set<string>): MergedObjectInfo | null {
    const properties: Record<string, Record<string, unknown>> = {};
    const required = new Set<string>();
    let sawObject = false;

    if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/components/schemas/")) {
      const refName = schema.$ref.slice("#/components/schemas/".length);
      if (activeRefs.has(refName)) return null;
      const target = compSchemas[refName];
      if (!target) return null;
      const next = new Set(activeRefs);
      next.add(refName);
      return extractMergedObject(target, next);
    }

    if (Array.isArray(schema.allOf)) {
      for (const sub of schema.allOf) {
        if (!sub || typeof sub !== "object") continue;
        const m = extractMergedObject(sub as Record<string, unknown>, activeRefs);
        if (m) {
          sawObject = true;
          for (const [k, v] of Object.entries(m.properties)) properties[k] = v;
          for (const rk of m.required) required.add(rk);
        }
      }
    }

    if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
      sawObject = true;
      for (const [k, v] of Object.entries(schema.properties as Record<string, unknown>)) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          properties[k] = v as Record<string, unknown>;
        } else {
          properties[k] = {};
        }
      }
      if (Array.isArray(schema.required)) {
        for (const rk of schema.required) required.add(String(rk));
      }
    }

    return sawObject ? { properties, required } : null;
  }

  function schemaToSplType(
    rawSchema: unknown,
    inRecordField = false,
    activeRefs = new Set<string>()
  ): string {
    if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) return "Json";
    const s = rawSchema as Record<string, unknown>;
    const nullable = s.nullable === true;
    const wrapNull = (t: string): string => (nullable && !t.endsWith("?") ? `${t}?` : t);

    if (typeof s.$ref === "string" && s.$ref.startsWith("#/components/schemas/")) {
      const refName = s.$ref.slice("#/components/schemas/".length);
      if (activeRefs.has(refName) || cyclicSchemas.has(refName)) return "Json";
      const mapped = schemaNameToSpl.get(refName);
      return wrapNull(mapped ?? "Json");
    }

    if (Array.isArray(s.allOf)) {
      const merged = extractMergedObject(s, activeRefs);
      if (merged) {
        return wrapNull(renderRecordFields(merged.properties, merged.required, activeRefs));
      }
      if (s.allOf.length === 1) {
        return wrapNull(schemaToSplType(s.allOf[0], inRecordField, activeRefs));
      }
      return "Json";
    }

    const unionArr = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : null;
    if (unionArr && unionArr.length > 0) {
      const nonNull = unionArr.filter(
        (b) => !(b && typeof b === "object" && (b as Record<string, unknown>).type === "null")
      );
      const hasNull = nonNull.length !== unionArr.length || nullable;
      if (nonNull.length === 1) {
        const inner = schemaToSplType(nonNull[0], inRecordField, activeRefs);
        return hasNull && !inner.endsWith("?") ? `${inner}?` : inner;
      }
      // Merge object variants into a single record with optional variant-specific fields
      const mergedObjs: MergedObjectInfo[] = [];
      let allObj = true;
      for (const b of nonNull) {
        const m = extractMergedObject((b ?? {}) as Record<string, unknown>, activeRefs);
        if (!m) {
          allObj = false;
          break;
        }
        mergedObjs.push(m);
      }
      if (allObj && mergedObjs.length >= 2) {
        const allProps: Record<string, Record<string, unknown>> = {};
        const commonReq = new Set<string>();
        const firstKeys = Object.keys(mergedObjs[0].properties);
        for (const k of firstKeys) {
          if (mergedObjs.every((m) => m.required.has(k))) commonReq.add(k);
        }
        for (const m of mergedObjs) {
          for (const [k, v] of Object.entries(m.properties)) {
            if (!allProps[k]) {
              allProps[k] = v;
            } else if (Array.isArray(allProps[k].enum) && Array.isArray(v.enum)) {
              const combined = Array.from(new Set([...(allProps[k].enum as unknown[]), ...(v.enum as unknown[])]));
              allProps[k] = { type: "string", enum: combined };
            }
          }
        }
        const recStr = renderRecordFields(allProps, commonReq, activeRefs);
        return hasNull ? `${recStr}?` : recStr;
      }
      return "Json";
    }

    if (Array.isArray(s.enum)) {
      const strLits = Array.from(new Set(s.enum.filter((v): v is string => typeof v === "string")));
      if (strLits.length >= 2 && strLits.length === s.enum.length) {
        const u = strLits.map(escapeJsonString).join(" | ");
        return nullable ? `${u}?` : u;
      }
      if (strLits.length === 1 && s.enum.length === 1) {
        return inRecordField ? escapeJsonString(strLits[0]) : wrapNull("Str");
      }
      return "Json";
    }

    const typ = s.type;
    if (typ === "string") return wrapNull("Str");
    if (typ === "integer") return wrapNull("Int");
    if (typ === "number") return wrapNull("Float");
    if (typ === "boolean") return wrapNull("Bool");
    if (typ === "null") return "Null";
    if (typ === "array") {
      const elemT = schemaToSplType(s.items, false, activeRefs);
      return wrapNull(`List[${elemT}]`);
    }
    if (typ === "object" || s.properties) {
      if (s.properties && typeof s.properties === "object" && !Array.isArray(s.properties)) {
        const props = s.properties as Record<string, Record<string, unknown>>;
        const req = new Set(Array.isArray(s.required) ? s.required.map(String) : []);
        return wrapNull(renderRecordFields(props, req, activeRefs));
      }
      if (s.additionalProperties && typeof s.additionalProperties === "object") {
        const valT = schemaToSplType(s.additionalProperties, false, activeRefs);
        return wrapNull(`Map[Str, ${valT}]`);
      }
      return "Json";
    }
    return "Json";
  }

  function renderRecordFields(
    props: Record<string, Record<string, unknown>>,
    required: Set<string>,
    activeRefs: Set<string>
  ): string {
    const keys = sortKeysCodePoint(Object.keys(props));
    if (keys.length === 0) return "{}";
    const rendered = keys.map((rawK) => {
      const k = sanitizeFieldIdent(rawK);
      const isReq = required.has(rawK);
      const ft = schemaToSplType(props[rawK], true, activeRefs);
      // Avoid double `?` when optional field already nullable
      const cleanFt = !isReq && ft.endsWith("?") ? ft.slice(0, -1) : ft;
      return `${k}${isReq ? "" : "?"}: ${cleanFt}`;
    });
    return `{ ${rendered.join(", ")} }`;
  }

  // Emit top-level type declarations
  const typeDecls: string[] = [
    `pub type ClientConfig = { base_url?: Str, headers?: Map[Str, Str] };`,
  ];
  const emittedTypeNames: string[] = ["ClientConfig"];
  const splTypeByName = new Map<string, string>();

  for (const rawName of topoOrder) {
    if (cyclicSchemas.has(rawName)) continue;
    const splName = schemaNameToSpl.get(rawName)!;
    const rawSchema = compSchemas[rawName];
    const active = new Set<string>([rawName]);
    const splType = schemaToSplType(rawSchema, false, active);
    splTypeByName.set(splName, splType);
    typeDecls.push(`pub type ${splName} = ${splType};`);
    emittedTypeNames.push(splName);
  }

  function resolveSplAlias(typeExpr: string, seen = new Set<string>()): string {
    let t = typeExpr.trim();
    if (t.endsWith("?")) t = t.slice(0, -1).trim();
    if (seen.has(t)) return t;
    const aliased = splTypeByName.get(t);
    if (aliased) {
      seen.add(t);
      return resolveSplAlias(aliased, seen);
    }
    return t;
  }

  function isTemplateScalarSplType(typeExpr: string): boolean {
    const t = resolveSplAlias(typeExpr);
    if (t === "Str" || t === "Int" || t === "Float" || t === "Bool") return true;
    const parts = t.split("|").map((p) => p.trim());
    return parts.length > 0 && parts.every((p) => p.startsWith('"') && p.endsWith('"'));
  }

  function unwrapListElementSplType(typeExpr: string): string | null {
    const t = resolveSplAlias(typeExpr);
    if (t.startsWith("List[") && t.endsWith("]")) {
      return t.slice(5, -1).trim();
    }
    return null;
  }

  function serializeScalarToStrExpr(varExpr: string, typeExpr: string): string {
    if (isTemplateScalarSplType(typeExpr)) {
      return `\`${"${" + varExpr + "}"}\``;
    }
    return `json.stringify(${varExpr})`;
  }

  const usedMethods = new Set<WebMethod>();
  const usedFnNames = new Set<string>();
  const fnDecls: string[] = [];
  const operations: Array<{ name: string; method: WebMethod; path: string }> = [];

  function allocTypeName(base: string): string {
    let candidate = toPascalCase(base);
    let n = 2;
    while (usedTypeNames.has(candidate)) {
      candidate = `${toPascalCase(base)}${n++}`;
    }
    usedTypeNames.add(candidate);
    emittedTypeNames.push(candidate);
    return candidate;
  }

  for (const rawPath of sortKeysCodePoint(Object.keys(doc.paths))) {
    const pathItem = doc.paths[rawPath];
    if (!pathItem || typeof pathItem !== "object") continue;
    const pathLevelParams = Array.isArray(pathItem.parameters) ? pathItem.parameters.map(resolveRef) : [];

    for (const lowerMethod of SUPPORTED_HTTP_METHODS) {
      const rawOp = pathItem[lowerMethod];
      if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) continue;
      const op = rawOp as Record<string, unknown>;
      const upperMethod = lowerMethod.toUpperCase() as WebMethod;
      usedMethods.add(upperMethod);

      const rawOpId =
        typeof op.operationId === "string" && op.operationId.trim()
          ? op.operationId.trim()
          : `${lowerMethod}_${rawPath.replace(/[{}]/g, "")}`;
      let fnName = toSnakeCase(rawOpId);
      let fnIdx = 2;
      while (usedFnNames.has(fnName)) {
        fnName = `${toSnakeCase(rawOpId)}_${fnIdx++}`;
      }
      usedFnNames.add(fnName);
      operations.push({ name: fnName, method: upperMethod, path: rawPath });

      // Merge path-level and operation-level parameters
      const opParams = Array.isArray(op.parameters) ? op.parameters.map(resolveRef) : [];
      const paramMap = new Map<string, Record<string, unknown>>();
      for (const p of [...pathLevelParams, ...opParams]) {
        const key = `${String(p.in ?? "")}:${String(p.name ?? "")}`;
        if (p.name) paramMap.set(key, p);
      }
      const allParams = Array.from(paramMap.values());
      const pathParams = allParams.filter((p) => p.in === "path");
      const queryParams = allParams.filter((p) => p.in === "query");
      const headerParams = allParams.filter((p) => p.in === "header");

      // Request body
      let bodyKind: "none" | "json" | "form" | "text" = "none";
      let bodyTypeExpr = "Json";
      if (op.requestBody) {
        const rb = resolveRef(op.requestBody);
        const content = (rb.content ?? {}) as Record<string, Record<string, unknown>>;
        if (content["application/json"]) {
          bodyKind = "json";
          const bSchema = content["application/json"].schema;
          const resolvedT = schemaToSplType(bSchema, false);
          if (resolvedT.startsWith("{")) {
            const tn = allocTypeName(`${fnName}_request`);
            typeDecls.push(`pub type ${tn} = ${resolvedT};`);
            bodyTypeExpr = tn;
          } else {
            bodyTypeExpr = resolvedT;
          }
        } else if (content["application/x-www-form-urlencoded"]) {
          bodyKind = "form";
          bodyTypeExpr = "Map[Str, Str]";
        } else if (content["text/plain"]) {
          bodyKind = "text";
          bodyTypeExpr = "Str";
        }
      }

      // Response schema (first 2xx response)
      let respKind: "none" | "json" | "text" = "none";
      let respTypeExpr = "Json";
      const responses = (op.responses ?? {}) as Record<string, unknown>;
      const okCode = sortKeysCodePoint(Object.keys(responses)).find((code) => /^2\d\d$|^2XX$/i.test(code));
      if (okCode && okCode !== "204") {
        const okResp = resolveRef(responses[okCode]);
        const content = (okResp.content ?? {}) as Record<string, Record<string, unknown>>;
        if (content["application/json"]?.schema) {
          respKind = "json";
          const rt = schemaToSplType(content["application/json"].schema, false);
          if (rt.startsWith("{")) {
            const tn = allocTypeName(`${fnName}_response`);
            typeDecls.push(`pub type ${tn} = ${rt};`);
            respTypeExpr = tn;
          } else {
            respTypeExpr = rt;
          }
        } else if (content["text/plain"]) {
          respKind = "text";
          respTypeExpr = "Str";
        }
      }

      const resultTypeName = allocTypeName(`${fnName}_result`);
      const dataField = respKind !== "none" ? `, data?: ${respTypeExpr}` : "";
      typeDecls.push(
        `pub type ${resultTypeName} = { ok: Bool, status: Int, headers: Map[Str, Str]${dataField}, raw_body: Str, truncated: Bool };`
      );

      // Build parameter list
      const fnParams: string[] = [];
      const usedParamNames = new Set<string>(["config"]);
      const pathParamVarNames = new Map<string, string>();
      const pathParamTypes = new Map<string, string>();
      for (const pp of pathParams) {
        const rawN = String(pp.name);
        let vn = toSnakeCase(rawN);
        while (usedParamNames.has(vn)) vn = `${vn}_param`;
        usedParamNames.add(vn);
        pathParamVarNames.set(rawN, vn);
        const pt = schemaToSplType(pp.schema ?? { type: "string" }, false);
        pathParamTypes.set(rawN, pt);
        fnParams.push(`${vn}: ${pt}`);
      }

      if (bodyKind !== "none") {
        usedParamNames.add("body");
        fnParams.push(`body: ${bodyTypeExpr}`);
      }

      let queryTypeName: string | null = null;
      const queryParamTypes = new Map<string, string>();
      if (queryParams.length > 0) {
        queryTypeName = allocTypeName(`${fnName}_query`);
        const qFields = queryParams.map((qp) => {
          const k = sanitizeFieldIdent(String(qp.name));
          const req = qp.required === true;
          const ft = schemaToSplType(qp.schema ?? { type: "string" }, true);
          const cleanFt = !req && ft.endsWith("?") ? ft.slice(0, -1) : ft;
          queryParamTypes.set(String(qp.name), cleanFt);
          return `${k}${req ? "" : "?"}: ${cleanFt}`;
        });
        typeDecls.push(`pub type ${queryTypeName} = { ${qFields.join(", ")} };`);
        fnParams.push(`query: ${queryTypeName}`);
      }

      let headerParamTypeName: string | null = null;
      if (headerParams.length > 0) {
        headerParamTypeName = allocTypeName(`${fnName}_headers`);
        const hFields = headerParams.map((hp) => {
          const k = sanitizeFieldIdent(String(hp.name));
          const req = hp.required === true;
          return `${k}${req ? "" : "?"}: Str`;
        });
        typeDecls.push(`pub type ${headerParamTypeName} = { ${hFields.join(", ")} };`);
        fnParams.push(`op_headers: ${headerParamTypeName}`);
      }

      fnParams.push("config: ClientConfig");

      // Function body lines
      const bodyLines: string[] = [];
      bodyLines.push(`  let base = config.base_url ?? ${escapeJsonString(defaultBaseUrl)};`);

      // Path interpolation
      let pathExpr = escapeJsonString(rawPath);
      if (pathParams.length > 0) {
        const segments: string[] = [];
        let cursor = 0;
        const rx = /\{([^}]+)\}/g;
        let m: RegExpExecArray | null;
        while ((m = rx.exec(rawPath)) !== null) {
          if (m.index > cursor) segments.push(escapeJsonString(rawPath.slice(cursor, m.index)));
          const vn = pathParamVarNames.get(m[1]);
          if (vn) {
            const pt = pathParamTypes.get(m[1]) ?? "Str";
            const elemT = unwrapListElementSplType(pt);
            if (elemT) {
              const itemExpr = serializeScalarToStrExpr("item", elemT);
              segments.push(`str.url_encode(str.join(${vn} |> seq.map((item) => ${itemExpr}), ","))`);
            } else {
              segments.push(`str.url_encode(${serializeScalarToStrExpr(vn, pt)})`);
            }
          } else {
            segments.push(escapeJsonString(m[0]));
          }
          cursor = m.index + m[0].length;
        }
        if (cursor < rawPath.length) segments.push(escapeJsonString(rawPath.slice(cursor)));
        pathExpr = segments.join(" + ");
      }

      if (queryParams.length > 0) {
        bodyLines.push(`  let mut q_parts = List[Str]();`);
        for (const qp of queryParams) {
          const rawN = String(qp.name);
          const fieldN = sanitizeFieldIdent(rawN);
          const req = qp.required === true;
          const qt = queryParamTypes.get(rawN) ?? "Str";
          const elemT = unwrapListElementSplType(qt);
          const explode = qp.explode !== false;

          const emitQueryPush = (valExpr: string, indent: string): void => {
            if (elemT) {
              const itemExpr = serializeScalarToStrExpr("item", elemT);
              if (explode) {
                bodyLines.push(
                  `${indent}q_parts = seq.concat(q_parts, ${valExpr} |> seq.map((item) => ${escapeJsonString(`${rawN}=`)} + str.url_encode(${itemExpr})));`
                );
              } else {
                bodyLines.push(`${indent}if seq.len(${valExpr}) > 0 {`);
                bodyLines.push(
                  `${indent}  let joined_${fieldN} = str.join(${valExpr} |> seq.map((item) => ${itemExpr}), ",");`
                );
                bodyLines.push(
                  `${indent}  q_parts = seq.concat(q_parts, [${escapeJsonString(`${rawN}=`)} + str.url_encode(joined_${fieldN})]);`
                );
                bodyLines.push(`${indent}}`);
              }
            } else {
              const strExpr = serializeScalarToStrExpr(valExpr, qt);
              bodyLines.push(
                `${indent}q_parts = seq.concat(q_parts, [${escapeJsonString(`${rawN}=`)} + str.url_encode(${strExpr})]);`
              );
            }
          };

          if (req) {
            emitQueryPush(`query.${fieldN}`, "  ");
          } else {
            const vTmp = `q_${fieldN}`;
            bodyLines.push(`  let ${vTmp} = query.${fieldN};`);
            bodyLines.push(`  if ${vTmp} != null {`);
            emitQueryPush(vTmp, "    ");
            bodyLines.push(`  }`);
          }
        }
        bodyLines.push(`  let qs = if_qs_nonempty_placeholder;`);
        // Replace placeholder cleanly with SPL if/else (SPL doesn't have ternary `if` expr)
        bodyLines.pop();
        bodyLines.push(`  let mut url = base + ${pathExpr};`);
        bodyLines.push(`  if seq.len(q_parts) > 0 {`);
        bodyLines.push(`    url = url + "?" + str.join(q_parts, "&");`);
        bodyLines.push(`  }`);
      } else {
        bodyLines.push(`  let url = base + ${pathExpr};`);
      }

      // Headers construction (always supports sending custom headers via web.fetch)
      const defaultHdrEntries: string[] = [];
      if (bodyKind === "json") {
        defaultHdrEntries.push(`"Content-Type": "application/json"`);
      } else if (bodyKind === "form") {
        defaultHdrEntries.push(`"Content-Type": "application/x-www-form-urlencoded"`);
      } else if (bodyKind === "text") {
        defaultHdrEntries.push(`"Content-Type": "text/plain"`);
      }
      if (respKind === "json") {
        defaultHdrEntries.push(`"Accept": "application/json"`);
      }
      if (defaultHdrEntries.length > 0) {
        bodyLines.push(`  let mut headers: Map[Str, Str] = #{ ${defaultHdrEntries.join(", ")} };`);
      } else {
        bodyLines.push(`  let mut headers = Map[Str, Str]();`);
      }

      if (headerParams.length > 0) {
        for (const hp of headerParams) {
          const rawN = String(hp.name);
          const fieldN = sanitizeFieldIdent(rawN);
          const req = hp.required === true;
          if (req) {
            bodyLines.push(`  headers = rec.set(headers, ${escapeJsonString(rawN)}, op_headers.${fieldN});`);
          } else {
            const vTmp = `h_${fieldN}`;
            bodyLines.push(`  let ${vTmp} = op_headers.${fieldN};`);
            bodyLines.push(`  if ${vTmp} != null {`);
            bodyLines.push(`    headers = rec.set(headers, ${escapeJsonString(rawN)}, ${vTmp});`);
            bodyLines.push(`  }`);
          }
        }
      }

      bodyLines.push(`  let extra_headers = config.headers ?? Map[Str, Str]();`);
      bodyLines.push(`  headers = rec.merge(headers, extra_headers);`);

      // Body serialization & web.fetch invocation
      if (bodyKind === "json") {
        bodyLines.push(`  let payload = body |> json.strip_nulls() |> json.stringify();`);
        bodyLines.push(
          `  let resp = await web.fetch(url, #{ method: ${escapeJsonString(upperMethod)}, headers, body: payload });`
        );
      } else if (bodyKind === "form") {
        bodyLines.push(
          `  let form_pairs = rec.entries(body) |> seq.map((e) => str.url_encode(e.key) + "=" + str.url_encode(e.value));`
        );
        bodyLines.push(`  let payload = str.join(form_pairs, "&");`);
        bodyLines.push(
          `  let resp = await web.fetch(url, #{ method: ${escapeJsonString(upperMethod)}, headers, body: payload });`
        );
      } else if (bodyKind === "text") {
        bodyLines.push(
          `  let resp = await web.fetch(url, #{ method: ${escapeJsonString(upperMethod)}, headers, body });`
        );
      } else {
        bodyLines.push(`  let resp = await web.fetch(url, #{ method: ${escapeJsonString(upperMethod)}, headers });`);
      }

      // Response decoding
      if (respKind === "json") {
        bodyLines.push(`  if resp.status >= 200 and resp.status < 300 {`);
        bodyLines.push(`    let parsed = json.parse(resp.body) as ${respTypeExpr};`);
        bodyLines.push(
          `    return #{ ok: true, status: resp.status, headers: resp.headers, data: parsed, raw_body: resp.body, truncated: resp.truncated };`
        );
        bodyLines.push(`  }`);
        bodyLines.push(
          `  return #{ ok: false, status: resp.status, headers: resp.headers, raw_body: resp.body, truncated: resp.truncated };`
        );
      } else if (respKind === "text") {
        bodyLines.push(`  if resp.status >= 200 and resp.status < 300 {`);
        bodyLines.push(
          `    return #{ ok: true, status: resp.status, headers: resp.headers, data: resp.body, raw_body: resp.body, truncated: resp.truncated };`
        );
        bodyLines.push(`  }`);
        bodyLines.push(
          `  return #{ ok: false, status: resp.status, headers: resp.headers, raw_body: resp.body, truncated: resp.truncated };`
        );
      } else {
        bodyLines.push(
          `  return #{ ok: resp.status >= 200 and resp.status < 300, status: resp.status, headers: resp.headers, raw_body: resp.body, truncated: resp.truncated };`
        );
      }

      fnDecls.push(`pub async fn ${fnName}(${fnParams.join(", ")}) -> ${resultTypeName} {\n${bodyLines.join("\n")}\n}`);
    }
  }

  if (fnDecls.length === 0) {
    throw new Error("OpenAPI specification contains no supported HTTP operations (GET/HEAD/POST/PUT/PATCH/DELETE)");
  }

  const methods = sortKeysCodePoint(usedMethods) as WebMethod[];
  const moduleRelPath = `src/${pkgName}.spl`;
  const splSource = [
    `module ${pkgName};`,
    "",
    ...typeDecls,
    "",
    ...fnDecls,
    "",
  ].join("\n");

  const desc = (doc.info?.title ? `Generated from OpenAPI 3.0: ${doc.info.title}` : "Generated from OpenAPI 3.0").replace(
    /\s+/g,
    " "
  );
  const splToml = [
    "[package]",
    `name = ${escapeJsonString(pkgName)}`,
    `version = ${escapeJsonString(version)}`,
    `spl_version = "5"`,
    `description = ${escapeJsonString(desc)}`,
    "",
    "[exports]",
    `modules = [${escapeJsonString(moduleRelPath)}]`,
    "",
    "[web.fetch]",
    "enabled = true",
    `allowed_methods = [${methods.map(escapeJsonString).join(", ")}]`,
    `allowed_domains = [${domains.map(escapeJsonString).join(", ")}]`,
    `max_response_bytes = ${maxResponseBytes}`,
    `timeout_ms = ${timeoutMs}`,
    "",
  ].join("\n");

  // Self-verify generated SPL against its generated catalog before returning!
  const pkgCatalog = parseCatalogToml(splToml);
  checkSource(splSource, pkgCatalog);

  return {
    packageName: pkgName,
    version,
    defaultBaseUrl,
    domains,
    methods,
    splToml,
    moduleRelPath,
    splSource,
    operations,
    types: emittedTypeNames,
  };
}

/**
 * Registers an imported OpenAPI SPL package into a consumer project's `spl.toml` / `catalog.toml`:
 * - Merges required domains, methods, max_response_bytes, and timeout_ms into host `[web.fetch]`
 * - Upserts `[dependencies.<pkg>]` with `path = ...` and `[dependencies.<pkg>.grant.web.fetch]`
 */
export function wireImportedPackageIntoCatalogToml(
  tomlText: string,
  pkg: {
    packageName: string;
    relPath: string;
    domains: string[];
    methods: WebMethod[];
    maxResponseBytes?: number;
    timeoutMs?: number;
  }
): string {
  // Remove any previous declaration/grants for this dependency cleanly
  let cleaned = removeDependencyFromToml(tomlText, pkg.packageName).updated;
  const parsed = parsePackageManifestText(cleaned, "spl.toml");
  const curFetch = parsed.catalog.web.fetch;

  const mergedDomains = curFetch.allowed_domains.includes("*")
    ? ["*"]
    : sortKeysCodePoint(new Set([...curFetch.allowed_domains, ...pkg.domains]));
  const mergedMethods = sortKeysCodePoint(
    new Set([...(curFetch.enabled ? curFetch.allowed_methods : []), ...pkg.methods])
  ) as WebMethod[];
  const mergedMaxBytes = Math.max(curFetch.max_response_bytes || 0, pkg.maxResponseBytes ?? 5_242_880);
  const mergedTimeout = Math.max(curFetch.timeout_ms ?? 0, pkg.timeoutMs ?? 30_000);

  // Strip existing `[web.fetch]` table (and shorthand `fetch = ...` inside `[web]`) before appending normalized `[web.fetch]`
  const lines = cleaned.replace(/\r\n/g, "\n").split("\n");
  const outLines: string[] = [];
  let inWebTable = false;
  let skippingWebFetchTable = false;

  for (const line of lines) {
    const hdr = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (hdr) {
      const tbl = hdr[1].trim();
      inWebTable = tbl === "web";
      skippingWebFetchTable = tbl === "web.fetch";
      if (skippingWebFetchTable) continue;
      outLines.push(line);
      continue;
    }
    if (skippingWebFetchTable) continue;
    if (inWebTable && /^\s*fetch\s*=/.test(line)) continue;
    outLines.push(line);
  }

  // Trim trailing empty lines
  while (outLines.length > 0 && outLines[outLines.length - 1].trim() === "") {
    outLines.pop();
  }

  const normalizedRel = pkg.relPath.replace(/\\/g, "/");
  const grantBlock = [
    "",
    "[web.fetch]",
    "enabled = true",
    `allowed_methods = [${mergedMethods.map(escapeJsonString).join(", ")}]`,
    `allowed_domains = [${mergedDomains.map(escapeJsonString).join(", ")}]`,
    ...(curFetch.denied_domains.length > 0
      ? [`denied_domains = [${curFetch.denied_domains.map(escapeJsonString).join(", ")}]`]
      : []),
    `block_private_ips = ${curFetch.block_private_ips ? "true" : "false"}`,
    `max_redirects = ${curFetch.enabled ? curFetch.max_redirects : 3}`,
    `max_response_bytes = ${mergedMaxBytes}`,
    `timeout_ms = ${mergedTimeout}`,
    "",
    `[dependencies.${pkg.packageName}]`,
    `path = ${escapeJsonString(normalizedRel)}`,
    "",
    `[dependencies.${pkg.packageName}.grant.web.fetch]`,
    `domains = [${pkg.domains.map(escapeJsonString).join(", ")}]`,
    `methods = [${pkg.methods.map(escapeJsonString).join(", ")}]`,
    "",
  ];

  return [...outLines, ...grantBlock].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export interface WriteImportedOpenApiResult {
  generated: GeneratedOpenApiPackage;
  outDir: string;
  tomlPath: string;
  splPath: string;
}

export function writeGeneratedOpenApiPackage(
  generated: GeneratedOpenApiPackage,
  outDir: string
): WriteImportedOpenApiResult {
  const resolvedOut = path.resolve(outDir);
  const tomlPath = path.join(resolvedOut, "spl.toml");
  const splPath = path.join(resolvedOut, generated.moduleRelPath);
  fs.mkdirSync(path.dirname(splPath), { recursive: true });
  fs.writeFileSync(tomlPath, generated.splToml, "utf8");
  fs.writeFileSync(splPath, generated.splSource, "utf8");
  return { generated, outDir: resolvedOut, tomlPath, splPath };
}
