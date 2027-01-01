import { SplCompileError } from "./ast.js";

export type TomlValue =
  | string
  | number
  | boolean
  | TomlValue[]
  | { [key: string]: TomlValue };

export interface TomlTable {
  [key: string]: TomlValue;
}

function fail(message: string, line: number): never {
  throw new SplCompileError([
    { code: "E_TOML", message: `TOML parse error (line ${line}): ${message}` },
  ]);
}

function stripComment(raw: string): string {
  let inStr = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === "#") return raw.slice(0, i);
    }
  }
  return raw;
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inStr = false;
  let escape = false;
  let depthBrace = 0;
  let depthBracket = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inStr) {
      cur += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cur += ch;
      continue;
    }
    if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;

    if (ch === sep && depthBrace === 0 && depthBracket === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim().length > 0) parts.push(cur);
  return parts;
}

function parseTomlValue(raw: string, line: number): TomlValue {
  const s = raw.trim();
  if (!s) fail("Expected value", line);

  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      fail(`Invalid string literal ${s}`, line);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?[0-9][0-9_]*(\.[0-9][0-9_]*)?$/.test(s)) {
    const n = Number(s.replace(/_/g, ""));
    if (!Number.isFinite(n)) fail(`Non-finite number '${s}'`, line);
    return n;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((item) => parseTomlValue(item, line));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj: TomlTable = {};
    if (!inner) return obj;
    for (const pair of splitTopLevel(inner, ",")) {
      const eq = pair.indexOf("=");
      if (eq === -1) fail(`Expected '=' in inline table entry '${pair}'`, line);
      const k = parseKey(pair.slice(0, eq).trim(), line);
      const v = parseTomlValue(pair.slice(eq + 1), line);
      obj[k] = v;
    }
    return obj;
  }
  fail(`Unsupported TOML value '${s}'`, line);
}

function parseKey(raw: string, line: number): string {
  const k = raw.trim();
  if (!k) fail("Empty key", line);
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return k.slice(1, -1);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(k)) {
    fail(`Invalid TOML key '${k}'`, line);
  }
  return k;
}

export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable = root;
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const cleaned = stripComment(lines[idx]).trim();
    if (!cleaned) continue;

    // [[array_of_tables]]
    if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
      const header = cleaned.slice(2, -2).trim();
      const segs = header.split(".").map((s) => parseKey(s, lineNo));
      let target: TomlTable = root;
      for (let i = 0; i < segs.length - 1; i++) {
        const seg = segs[i];
        if (!target[seg] || typeof target[seg] !== "object" || Array.isArray(target[seg])) {
          target[seg] = {};
        }
        target = target[seg] as TomlTable;
      }
      const last = segs[segs.length - 1];
      if (!target[last]) target[last] = [];
      if (!Array.isArray(target[last])) fail(`Key '${header}' is not an array of tables`, lineNo);
      const nextTable: TomlTable = {};
      (target[last] as TomlValue[]).push(nextTable);
      current = nextTable;
      continue;
    }

    // [table]
    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const header = cleaned.slice(1, -1).trim();
      const segs = header.split(".").map((s) => parseKey(s, lineNo));
      let target: TomlTable = root;
      for (const seg of segs) {
        if (!target[seg]) target[seg] = {};
        if (typeof target[seg] !== "object" || Array.isArray(target[seg])) {
          fail(`Key '${header}' conflicts with non-table value`, lineNo);
        }
        target = target[seg] as TomlTable;
      }
      current = target;
      continue;
    }

    // key = value
    const eq = cleaned.indexOf("=");
    if (eq === -1) fail(`Expected 'key = value'`, lineNo);
    const key = parseKey(cleaned.slice(0, eq), lineNo);
    const val = parseTomlValue(cleaned.slice(eq + 1), lineNo);
    current[key] = val;
  }

  return root;
}

export function formatTomlScalar(v: TomlValue): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(formatTomlScalar).join(", ")}]`;
  const entries = Object.entries(v).map(([k, val]) => `${k} = ${formatTomlScalar(val)}`);
  return `{ ${entries.join(", ")} }`;
}
