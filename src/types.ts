import {
  INT64_MAX,
  INT64_MIN,
  SplObject,
  SplValue,
  compareCodePoints,
  escapeJsonString,
  makeSplObject,
  normalizeFloat,
  sortKeysCodePoint,
} from "./canonical.js";

export interface Span {
  line: number;
  col: number;
  offset: number;
  endOffset: number;
}

export interface SplDiagnostic {
  code: string;
  message: string;
  span?: Span;
  expected?: string;
  found?: string;
}

export class SplCompileError extends Error {
  constructor(public readonly diagnostics: SplDiagnostic[]) {
    super(diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    this.name = "SplCompileError";
  }
}

// --- Static Type Representation ---

export interface RecordField {
  name: string;
  type: SplType;
  optional?: boolean;
}

export interface TaggedUnionVariant {
  tags: string[];
  record: Extract<SplType, { kind: "record" }>;
}

export type SplType =
  | { kind: "null" }
  | { kind: "bool" }
  | { kind: "int" }
  | { kind: "float" }
  | { kind: "string" }
  | { kind: "json" }
  | { kind: "void" }
  | { kind: "error" }
  | { kind: "list"; elem: SplType }
  | { kind: "map"; value: SplType }
  | { kind: "record"; fields: RecordField[] }
  | { kind: "str_union"; literals: string[] }
  | { kind: "tagged_union"; tagField: string; variants: TaggedUnionVariant[] }
  | { kind: "nullable"; inner: SplType }
  | { kind: "fn"; params: SplType[]; ret: SplType };

export const T_NULL: SplType = { kind: "null" };
export const T_BOOL: SplType = { kind: "bool" };
export const T_INT: SplType = { kind: "int" };
export const T_FLOAT: SplType = { kind: "float" };
export const T_STRING: SplType = { kind: "string" };
export const T_JSON: SplType = { kind: "json" };
export const T_VOID: SplType = { kind: "void" };
export const T_ERROR: SplType = { kind: "error" };

export function makeList(elem: SplType): SplType {
  return { kind: "list", elem };
}

export function makeMap(value: SplType): SplType {
  return { kind: "map", value };
}

export function makeRecord(fields: RecordField[]): Extract<SplType, { kind: "record" }> {
  const sorted = fields
    .map((f): RecordField => (f.optional ? { name: f.name, type: f.type, optional: true } : { name: f.name, type: f.type }))
    .sort((a, b) => compareCodePoints(a.name, b.name));
  return { kind: "record", fields: sorted };
}

export function makeStrUnion(literals: string[]): Extract<SplType, { kind: "str_union" }> {
  const uniq = Array.from(new Set(literals)).sort(compareCodePoints);
  return { kind: "str_union", literals: uniq };
}

export function makeTaggedUnion(
  tagField: string,
  variants: TaggedUnionVariant[]
): Extract<SplType, { kind: "tagged_union" }> {
  const normalized = variants
    .map((v) => ({
      tags: Array.from(new Set(v.tags)).sort(compareCodePoints),
      record: v.record,
    }))
    .sort((a, b) => compareCodePoints(a.tags[0] ?? "", b.tags[0] ?? ""));
  return { kind: "tagged_union", tagField, variants: normalized };
}

export function findTaggedUnionDiscriminator(
  records: Array<Extract<SplType, { kind: "record" }>>
): Extract<SplType, { kind: "tagged_union" }> | null {
  if (records.length < 2) return null;
  const candidateNames = records[0].fields
    .filter((f) => !f.optional && f.type.kind === "str_union" && f.type.literals.length >= 1)
    .map((f) => f.name);

  for (const name of candidateNames) {
    const seenTags = new Set<string>();
    const variants: TaggedUnionVariant[] = [];
    let ok = true;
    for (const rec of records) {
      const f = rec.fields.find((x) => x.name === name);
      if (!f || f.optional || f.type.kind !== "str_union" || f.type.literals.length === 0) {
        ok = false;
        break;
      }
      for (const lit of f.type.literals) {
        if (seenTags.has(lit)) {
          ok = false;
          break;
        }
        seenTags.add(lit);
      }
      if (!ok) break;
      variants.push({ tags: f.type.literals, record: rec });
    }
    if (ok && variants.length === records.length) {
      return makeTaggedUnion(name, variants);
    }
  }
  return null;
}

export function makeNullable(inner: SplType): SplType {
  if (inner.kind === "null" || inner.kind === "nullable") return inner;
  return { kind: "nullable", inner };
}

export function makeFnType(params: SplType[], ret: SplType): SplType {
  return { kind: "fn", params, ret };
}

export const T_WEB_SEARCH_RESULT: SplType = makeRecord([
  { name: "snippet", type: T_STRING },
  { name: "title", type: T_STRING },
  { name: "url", type: T_STRING },
]);

export const T_WEB_FETCH_RESPONSE: SplType = makeRecord([
  { name: "body", type: T_STRING },
  { name: "content_type", type: T_STRING },
  { name: "headers", type: makeMap(T_STRING) },
  { name: "status", type: T_INT },
  { name: "truncated", type: T_BOOL },
  { name: "url", type: T_STRING },
]);

export const T_FS_STAT: SplType = makeRecord([
  { name: "exists", type: T_BOOL },
  { name: "is_dir", type: T_BOOL },
  { name: "is_file", type: T_BOOL },
  { name: "size_bytes", type: T_INT },
]);

export const T_SHELL_RESULT: SplType = makeRecord([
  { name: "exit_code", type: T_INT },
  { name: "stderr", type: T_STRING },
  { name: "stdout", type: T_STRING },
  { name: "truncated", type: T_BOOL },
]);

export const T_ERROR_RECORD: SplType = makeRecord([
  { name: "code", type: T_STRING },
  { name: "details", type: makeNullable(T_JSON) },
  { name: "message", type: T_STRING },
  { name: "retryable", type: T_BOOL },
]);

/**
 * §8.1 Canonical type string with zero extra spaces.
 */
export function canonicalTypeString(t: SplType): string {
  switch (t.kind) {
    case "null":
      return "null";
    case "bool":
      return "bool";
    case "int":
      return "int";
    case "float":
      return "float";
    case "string":
      return "string";
    case "json":
      return "json";
    case "void":
      return "void";
    case "error":
      return "Error";
    case "list":
      return `list<${canonicalTypeString(t.elem)}>`;
    case "map":
      return `map<string,${canonicalTypeString(t.value)}>`;
    case "record":
      return `{${t.fields.map((f) => `${f.name}${f.optional ? "?" : ""}:${canonicalTypeString(f.type)}`).join(",")}}`;
    case "str_union":
      return `(${t.literals.map((l) => escapeJsonString(l)).join("|")})`;
    case "tagged_union":
      return `(${t.variants.map((v) => canonicalTypeString(v.record)).join("|")})`;
    case "nullable":
      return `${canonicalTypeString(t.inner)}?`;
    case "fn":
      return `(${t.params.map(canonicalTypeString).join(",")})->${canonicalTypeString(t.ret)}`;
  }
}

export function typesEqual(a: SplType, b: SplType): boolean {
  return canonicalTypeString(a) === canonicalTypeString(b);
}

/**
 * Parse a canonical type string back to SplType (used by bytecode parser).
 */
export function parseCanonicalTypeString(input: string): SplType {
  let pos = 0;
  function parseType(): SplType {
    let base = parseBase();
    if (pos < input.length && input[pos] === "?") {
      pos++;
      base = makeNullable(base);
    }
    return base;
  }

  function parseBase(): SplType {
    if (input.startsWith("list<", pos)) {
      pos += 5;
      const elem = parseType();
      expect(">");
      return makeList(elem);
    }
    if (input.startsWith("map<string,", pos)) {
      pos += 11;
      const val = parseType();
      expect(">");
      return makeMap(val);
    }
    if (input[pos] === "{") {
      pos++;
      const fields: RecordField[] = [];
      if (input[pos] !== "}") {
        while (true) {
          const name = parseIdent();
          let optional = false;
          if (input[pos] === "?") {
            optional = true;
            pos++;
          }
          expect(":");
          const ft = parseType();
          fields.push(optional ? { name, type: ft, optional: true } : { name, type: ft });
          if (input[pos] === ",") {
            pos++;
            continue;
          }
          break;
        }
      }
      expect("}");
      return makeRecord(fields);
    }
    if (input[pos] === "(") {
      pos++;
      if (input[pos] === "{") {
        const recs: Array<Extract<SplType, { kind: "record" }>> = [];
        while (true) {
          const r = parseBase();
          if (r.kind !== "record") {
            throw new Error(`Expected record variant in tagged union in '${input}'`);
          }
          recs.push(r);
          if (input[pos] === "|") {
            pos++;
            continue;
          }
          break;
        }
        expect(")");
        const tu = findTaggedUnionDiscriminator(recs);
        if (!tu) throw new Error(`Invalid tagged union in canonical type '${input}'`);
        return tu;
      }
      const lits: string[] = [];
      while (true) {
        lits.push(parseQuotedString());
        if (input[pos] === "|") {
          pos++;
          continue;
        }
        break;
      }
      expect(")");
      return makeStrUnion(lits);
    }
    const id = parseIdent();
    switch (id) {
      case "null":
        return T_NULL;
      case "bool":
        return T_BOOL;
      case "int":
        return T_INT;
      case "float":
        return T_FLOAT;
      case "string":
        return T_STRING;
      case "json":
        return T_JSON;
      case "void":
        return T_VOID;
      case "Error":
        return T_ERROR;
      default:
        throw new Error(`Unknown canonical type token '${id}' in '${input}'`);
    }
  }

  function parseIdent(): string {
    const start = pos;
    while (pos < input.length && /[A-Za-z0-9_]/.test(input[pos])) pos++;
    if (pos === start) throw new Error(`Expected identifier at ${pos} in '${input}'`);
    return input.slice(start, pos);
  }

  function parseQuotedString(): string {
    expect('"');
    let out = "";
    while (pos < input.length) {
      const ch = input[pos++];
      if (ch === '"') return out;
      if (ch === "\\") {
        const esc = input[pos++];
        if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "u") {
          const hex = input.slice(pos, pos + 4);
          pos += 4;
          out += String.fromCharCode(parseInt(hex, 16));
        } else {
          throw new Error(`Invalid escape \\${esc}`);
        }
      } else {
        out += ch;
      }
    }
    throw new Error("Unterminated string literal in canonical type");
  }

  function expect(ch: string): void {
    if (input[pos] !== ch) {
      throw new Error(`Expected '${ch}' at ${pos} in canonical type '${input}'`);
    }
    pos++;
  }

  const res = parseType();
  if (pos !== input.length) {
    throw new Error(`Trailing characters '${input.slice(pos)}' in canonical type '${input}'`);
  }
  return res;
}

export function isAssignable(from: SplType, to: SplType): boolean {
  if (typesEqual(from, to)) return true;
  if (to.kind === "json") {
    return from.kind !== "void";
  }
  if (to.kind === "nullable") {
    if (from.kind === "null") return true;
    if (from.kind === "nullable") return isAssignable(from.inner, to.inner);
    return isAssignable(from, to.inner);
  }
  if (to.kind === "string" && from.kind === "str_union") {
    return true;
  }
  if (to.kind === "str_union" && from.kind === "str_union") {
    return from.literals.every((l) => to.literals.includes(l));
  }
  if (to.kind === "list" && from.kind === "list") {
    return isAssignable(from.elem, to.elem);
  }
  if (to.kind === "map" && from.kind === "map") {
    return isAssignable(from.value, to.value);
  }
  if (to.kind === "record" && from.kind === "record") {
    const fromMap = new Map(from.fields.map((f) => [f.name, f]));
    const toMap = new Map(to.fields.map((f) => [f.name, f]));
    for (const [k] of fromMap) {
      if (!toMap.has(k)) return false;
    }
    for (const tf of to.fields) {
      const ff = fromMap.get(tf.name);
      if (!ff) {
        if (!tf.optional) return false;
        continue;
      }
      if (tf.optional) {
        const targetT = makeNullable(tf.type);
        if (!isAssignable(ff.type, targetT)) return false;
      } else {
        if (ff.optional) return false;
        if (!isAssignable(ff.type, tf.type)) return false;
      }
    }
    return true;
  }
  if (to.kind === "map" && from.kind === "record") {
    return from.fields.every((f) =>
      f.optional ? isAssignable(makeNullable(f.type), to.value) : isAssignable(f.type, to.value)
    );
  }
  if (to.kind === "tagged_union" && from.kind === "record") {
    return to.variants.some((v) => isAssignable(from, v.record));
  }
  if (to.kind === "tagged_union" && from.kind === "tagged_union") {
    return from.variants.every((fv) => to.variants.some((tv) => isAssignable(fv.record, tv.record)));
  }
  if (to.kind === "record" && from.kind === "error") {
    return isAssignable(T_ERROR_RECORD, to);
  }
  return false;
}

// --- JSON Schema Mapping (§4.8) ---

export type JsonSchema = Record<string, unknown>;

export function splTypeToJsonSchema(
  t: SplType,
  opts: { strict?: boolean; forJsonDecode?: boolean } = {}
): { ok: true; schema: JsonSchema } | { ok: false; reason: string } {
  const strict = opts.strict ?? true;
  const forJsonDecode = opts.forJsonDecode ?? false;
  switch (t.kind) {
    case "null":
      return { ok: true, schema: { type: "null" } };
    case "bool":
      return { ok: true, schema: { type: "boolean" } };
    case "int":
      return { ok: true, schema: { type: "integer" } };
    case "float":
      return { ok: true, schema: { type: "number" } };
    case "string":
      return { ok: true, schema: { type: "string" } };
    case "void":
      return { ok: false, reason: "void cannot be converted to a JSON Schema" };
    case "fn":
      return { ok: false, reason: "function values cannot be converted to a JSON Schema" };
    case "json":
      if (strict) {
        return { ok: false, reason: "json type is not allowed in OpenAI strict JSON Schema mode" };
      }
      return { ok: true, schema: {} };
    case "error":
      return splTypeToJsonSchema(T_ERROR_RECORD, opts);
    case "str_union":
      return { ok: true, schema: { enum: [...t.literals], type: "string" } };
    case "tagged_union": {
      const branches: JsonSchema[] = [];
      for (const v of t.variants) {
        const vr = splTypeToJsonSchema(v.record, opts);
        if (!vr.ok) return vr;
        branches.push(vr.schema);
      }
      const schema: JsonSchema = { anyOf: branches };
      if (!strict) {
        schema["x-spl-discriminator"] = t.tagField;
      }
      return { ok: true, schema };
    }
    case "nullable": {
      const inner = splTypeToJsonSchema(t.inner, opts);
      if (!inner.ok) return inner;
      return { ok: true, schema: { anyOf: [inner.schema, { type: "null" }] } };
    }
    case "list": {
      const elem = splTypeToJsonSchema(t.elem, opts);
      if (!elem.ok) return elem;
      return { ok: true, schema: { items: elem.schema, type: "array" } };
    }
    case "map": {
      if (strict) {
        return { ok: false, reason: "map<string, T> is not allowed in OpenAI strict JSON Schema mode" };
      }
      const val = splTypeToJsonSchema(t.value, opts);
      if (!val.ok) return val;
      return { ok: true, schema: { additionalProperties: val.schema, type: "object" } };
    }
    case "record": {
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      const optionalKeys: string[] = [];
      for (const f of t.fields) {
        if (strict && f.optional) {
          return {
            ok: false,
            reason: `Optional record field '${f.name}?' is not allowed in OpenAI strict JSON Schema mode; use nullable '${f.name}: T?' instead`,
          };
        }
        const fieldType = f.optional ? makeNullable(f.type) : f.type;
        const fs = splTypeToJsonSchema(fieldType, opts);
        if (!fs.ok) return fs;
        properties[f.name] = fs.schema;
        if (strict) {
          required.push(f.name);
        } else if (f.optional) {
          optionalKeys.push(f.name);
        } else if (!forJsonDecode || f.type.kind !== "nullable") {
          required.push(f.name);
        }
      }
      const schema: JsonSchema = {
        additionalProperties: forJsonDecode ? true : false,
        properties,
        required,
        type: "object",
      };
      if (forJsonDecode) {
        schema["x-spl-strip-extra"] = true;
        if (optionalKeys.length > 0) {
          schema["x-spl-optional"] = optionalKeys;
        }
      }
      return { ok: true, schema };
    }
  }
}

/**
 * Runtime boundary validator: validates arbitrary JSON/host data against an SPL Type
 * and returns a canonical SplValue (bigint for int, normalized finite number for float,
 * code-point sorted objects/maps).
 */
/**
 * Exact runtime type predicate for SPL's `expr is Type` operator.
 * Distinguishes exact SPL runtime representations (`Int` is `bigint`, `Float` is `number`,
 * no implicit coercion) and verifies structural record/union/list/map membership without mutating `val`.
 */
export function matchesSplType(val: SplValue, t: SplType): boolean {
  switch (t.kind) {
    case "null":
    case "void":
      return val === null;
    case "bool":
      return typeof val === "boolean";
    case "int":
      return typeof val === "bigint";
    case "float":
      return typeof val === "number" && Number.isFinite(val);
    case "string":
      return typeof val === "string";
    case "json":
      return true;
    case "str_union":
      return typeof val === "string" && t.literals.includes(val);
    case "nullable":
      return val === null || matchesSplType(val, t.inner);
    case "list":
      return Array.isArray(val) && val.every((item) => matchesSplType(item, t.elem));
    case "map": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) return false;
      const obj = val as Record<string, SplValue>;
      for (const k of Object.keys(obj)) {
        if (!matchesSplType(obj[k], t.value)) return false;
      }
      return true;
    }
    case "error":
      return matchesSplType(val, T_ERROR_RECORD);
    case "tagged_union": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) return false;
      const obj = val as Record<string, SplValue>;
      const tagVal = obj[t.tagField];
      if (typeof tagVal !== "string") return false;
      const variant = t.variants.find((v) => v.tags.includes(tagVal));
      return variant ? matchesSplType(val, variant.record) : false;
    }
    case "record": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) return false;
      const obj = val as Record<string, SplValue>;
      for (const f of t.fields) {
        if (!Object.prototype.hasOwnProperty.call(obj, f.name)) {
          if (f.optional) continue;
          return false;
        }
        const expectedFieldType = f.optional ? makeNullable(f.type) : f.type;
        if (!matchesSplType(obj[f.name], expectedFieldType)) return false;
      }
      return true;
    }
    case "fn":
      return false;
  }
}

export function validateRuntimeValue(
  val: unknown,
  t: SplType,
  path = "$"
): { ok: true; value: SplValue } | { ok: false; message: string } {
  switch (t.kind) {
    case "null":
    case "void":
      return val === null
        ? { ok: true, value: null }
        : { ok: false, message: `${path}: expected null` };

    case "bool":
      return typeof val === "boolean"
        ? { ok: true, value: val }
        : { ok: false, message: `${path}: expected bool` };

    case "int": {
      if (typeof val === "bigint") {
        if (val < INT64_MIN || val > INT64_MAX) {
          return { ok: false, message: `${path}: int64 out of range` };
        }
        return { ok: true, value: val };
      }
      if (typeof val === "number") {
        if (!Number.isFinite(val) || !Number.isInteger(val)) {
          return { ok: false, message: `${path}: expected integer` };
        }
        if (!Number.isSafeInteger(val)) {
          return { ok: false, message: `${path}: unsafe integer number; provide exact int64` };
        }
        return { ok: true, value: BigInt(val) };
      }
      return { ok: false, message: `${path}: expected int` };
    }

    case "float": {
      if (typeof val === "number") {
        if (!Number.isFinite(val)) {
          return { ok: false, message: `${path}: float must be finite` };
        }
        return { ok: true, value: normalizeFloat(val) };
      }
      if (typeof val === "bigint") {
        const num = Number(val);
        if (!Number.isFinite(num)) {
          return { ok: false, message: `${path}: float must be finite` };
        }
        return { ok: true, value: normalizeFloat(num) };
      }
      return { ok: false, message: `${path}: expected float` };
    }

    case "string":
      return typeof val === "string"
        ? { ok: true, value: val }
        : { ok: false, message: `${path}: expected string` };

    case "str_union":
      if (typeof val !== "string" || !t.literals.includes(val)) {
        return {
          ok: false,
          message: `${path}: expected one of ${t.literals.map(escapeJsonString).join(" | ")}`,
        };
      }
      return { ok: true, value: val };

    case "nullable":
      if (val === null) return { ok: true, value: null };
      return validateRuntimeValue(val, t.inner, path);

    case "list": {
      if (!Array.isArray(val)) return { ok: false, message: `${path}: expected list` };
      const out: SplValue[] = [];
      for (let i = 0; i < val.length; i++) {
        const res = validateRuntimeValue(val[i], t.elem, `${path}[${i}]`);
        if (!res.ok) return res;
        out.push(res.value);
      }
      return { ok: true, value: out };
    }

    case "map": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, message: `${path}: expected map object` };
      }
      const obj = val as Record<string, unknown>;
      const entries: Array<[string, SplValue]> = [];
      for (const k of sortKeysCodePoint(Object.keys(obj))) {
        const res = validateRuntimeValue(obj[k], t.value, `${path}.${k}`);
        if (!res.ok) return res;
        entries.push([k, res.value]);
      }
      return { ok: true, value: makeSplObject(entries) };
    }

    case "error":
      return validateRuntimeValue(val, T_ERROR_RECORD, path);

    case "tagged_union": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, message: `${path}: expected tagged union object` };
      }
      const obj = val as Record<string, unknown>;
      const tagVal = obj[t.tagField];
      if (typeof tagVal !== "string") {
        return { ok: false, message: `${path}.${t.tagField}: expected discriminator string` };
      }
      const variant = t.variants.find((v) => v.tags.includes(tagVal));
      if (!variant) {
        const allTags = t.variants.flatMap((v) => v.tags).map(escapeJsonString).join(" | ");
        return { ok: false, message: `${path}.${t.tagField}: unexpected tag '${tagVal}'; expected ${allTags}` };
      }
      return validateRuntimeValue(val, variant.record, path);
    }

    case "record": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, message: `${path}: expected record object` };
      }
      const obj = val as Record<string, unknown>;
      const allowed = new Set(t.fields.map((f) => f.name));
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) {
          return { ok: false, message: `${path}: unexpected extra field '${k}'` };
        }
      }
      const entries: Array<[string, SplValue]> = [];
      for (const f of t.fields) {
        if (!Object.prototype.hasOwnProperty.call(obj, f.name)) {
          if (f.optional) {
            continue;
          }
          if (f.type.kind === "nullable") {
            entries.push([f.name, null]);
            continue;
          }
          return { ok: false, message: `${path}: missing required field '${f.name}'` };
        }
        const expectedFieldType = f.optional ? makeNullable(f.type) : f.type;
        const res = validateRuntimeValue(obj[f.name], expectedFieldType, `${path}.${f.name}`);
        if (!res.ok) return res;
        entries.push([f.name, res.value]);
      }
      return { ok: true, value: makeSplObject(entries) };
    }

    case "json":
      return validateJsonValue(val, path);

    case "fn":
      return { ok: false, message: `${path}: function values are not valid runtime JSON boundary values` };
  }
}

function validateJsonValue(
  val: unknown,
  path: string
): { ok: true; value: SplValue } | { ok: false; message: string } {
  if (val === null || typeof val === "boolean" || typeof val === "string") {
    return { ok: true, value: val };
  }
  if (typeof val === "bigint") {
    if (val < INT64_MIN || val > INT64_MAX) {
      return { ok: false, message: `${path}: int64 out of range` };
    }
    return { ok: true, value: val };
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      return { ok: false, message: `${path}: JSON number must be finite` };
    }
    return { ok: true, value: normalizeFloat(val) };
  }
  if (Array.isArray(val)) {
    const out: SplValue[] = [];
    for (let i = 0; i < val.length; i++) {
      const r = validateJsonValue(val[i], `${path}[${i}]`);
      if (!r.ok) return r;
      out.push(r.value);
    }
    return { ok: true, value: out };
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const entries: Array<[string, SplValue]> = [];
    for (const k of sortKeysCodePoint(Object.keys(obj))) {
      const r = validateJsonValue(obj[k], `${path}.${k}`);
      if (!r.ok) return r;
      entries.push([k, r.value]);
    }
    return { ok: true, value: makeSplObject(entries) };
  }
  return { ok: false, message: `${path}: unsupported JSON value type ${typeof val}` };
}

/**
 * Runtime validator against a JSON Schema (used for CAST_JSON and schema pool entries).
 */
export function validateValueAgainstJsonSchema(
  val: SplValue,
  schema: JsonSchema,
  path = "$"
): { ok: true; value: SplValue } | { ok: false; message: string } {
  if (Object.keys(schema).length === 0) {
    return validateJsonValue(val, path);
  }
  if (Array.isArray(schema.anyOf)) {
    const disc = typeof schema["x-spl-discriminator"] === "string" ? (schema["x-spl-discriminator"] as string) : null;
    if (disc && val !== null && typeof val === "object" && !Array.isArray(val)) {
      const tagVal = (val as SplObject)[disc];
      if (typeof tagVal === "string") {
        for (const branch of schema.anyOf as JsonSchema[]) {
          const bProps = branch.properties as Record<string, JsonSchema> | undefined;
          const tagSchema = bProps?.[disc];
          if (tagSchema && Array.isArray(tagSchema.enum) && (tagSchema.enum as unknown[]).includes(tagVal)) {
            return validateValueAgainstJsonSchema(val, branch, path);
          }
        }
      }
    }
    for (const branch of schema.anyOf as JsonSchema[]) {
      const r = validateValueAgainstJsonSchema(val, branch, path);
      if (r.ok) return r;
    }
    return { ok: false, message: `${path}: value did not match anyOf schema` };
  }
  if (Array.isArray(schema.enum)) {
    if (typeof val !== "string" || !(schema.enum as unknown[]).includes(val)) {
      return { ok: false, message: `${path}: value not in enum` };
    }
    return { ok: true, value: val };
  }
  switch (schema.type) {
    case "null":
      return validateRuntimeValue(val, T_NULL, path);
    case "boolean":
      return validateRuntimeValue(val, T_BOOL, path);
    case "integer":
      return validateRuntimeValue(val, T_INT, path);
    case "number":
      return validateRuntimeValue(val, T_FLOAT, path);
    case "string":
      return validateRuntimeValue(val, T_STRING, path);
    case "array": {
      if (!Array.isArray(val)) return { ok: false, message: `${path}: expected array` };
      const itemSchema = (schema.items ?? {}) as JsonSchema;
      const out: SplValue[] = [];
      for (let i = 0; i < val.length; i++) {
        const r = validateValueAgainstJsonSchema(val[i], itemSchema, `${path}[${i}]`);
        if (!r.ok) return r;
        out.push(r.value);
      }
      return { ok: true, value: out };
    }
    case "object": {
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, message: `${path}: expected object` };
      }
      const obj = val as SplObject;
      const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
      const optSet = new Set(Array.isArray(schema["x-spl-optional"]) ? (schema["x-spl-optional"] as string[]) : []);
      const stripExtra = schema["x-spl-strip-extra"] === true;
      const addProps = schema.additionalProperties;

      const entries: Array<[string, SplValue]> = [];
      for (const reqKey of req) {
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          return { ok: false, message: `${path}: missing required property '${reqKey}'` };
        }
      }
      // For declared non-optional nullable properties omitted in external JSON, materialize as null
      for (const pk of sortKeysCodePoint(Object.keys(props))) {
        if (!Object.prototype.hasOwnProperty.call(obj, pk) && !optSet.has(pk)) {
          const ps = props[pk];
          const acceptsNull =
            ps.type === "null" ||
            (Array.isArray(ps.anyOf) && (ps.anyOf as JsonSchema[]).some((b) => b.type === "null"));
          if (acceptsNull) {
            entries.push([pk, null]);
          }
        }
      }
      for (const k of sortKeysCodePoint(Object.keys(obj))) {
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          const r = validateValueAgainstJsonSchema(obj[k], props[k], `${path}.${k}`);
          if (!r.ok) return r;
          entries.push([k, r.value]);
        } else if (stripExtra) {
          // Ignore undeclared extra fields from evolving external REST responses
          continue;
        } else if (addProps === false) {
          return { ok: false, message: `${path}: additional property '${k}' not allowed` };
        } else if (addProps && typeof addProps === "object") {
          const r = validateValueAgainstJsonSchema(obj[k], addProps as JsonSchema, `${path}.${k}`);
          if (!r.ok) return r;
          entries.push([k, r.value]);
        } else {
          const r = validateJsonValue(obj[k], `${path}.${k}`);
          if (!r.ok) return r;
          entries.push([k, r.value]);
        }
      }
      return { ok: true, value: makeSplObject(entries) };
    }
    default:
      return validateJsonValue(val, path);
  }
}

// --- AST Definitions ---

export type TypeAst =
  | { kind: "t_prim"; name: "null" | "bool" | "int" | "float" | "string" | "json" | "void" | "Error"; span: Span }
  | { kind: "t_named"; name: string; typeArgs?: TypeAst[]; span: Span }
  | { kind: "t_str_lit"; value: string; span: Span }
  | { kind: "t_list"; elem: TypeAst; span: Span }
  | { kind: "t_map"; value: TypeAst; span: Span }
  | { kind: "t_record"; fields: Array<{ name: string; type: TypeAst; optional?: boolean; span: Span }>; span: Span }
  | { kind: "t_nullable"; inner: TypeAst; span: Span }
  | { kind: "t_union"; members: TypeAst[]; span: Span };

export interface UseDecl {
  kind: "use_decl";
  modulePath: string[];
  modulePathSpans?: Span[];
  items?: string[];
  itemSpans?: Span[];
  span: Span;
}

export interface TypeDecl {
  kind: "type_decl";
  name: string;
  nameSpan?: Span;
  typeParams?: string[];
  isPub?: boolean;
  typeAst: TypeAst;
  span: Span;
}

export interface InputDecl {
  kind: "input_decl";
  name: string;
  typeAst: TypeAst;
  defaultExpr?: Expr;
  span: Span;
}

export interface StateDecl {
  kind: "state_decl";
  name: string;
  typeAst: TypeAst;
  initExpr: Expr;
  span: Span;
}

export interface FnParam {
  name: string;
  typeAst: TypeAst;
  span: Span;
}

export interface FnDecl {
  kind: "fn_decl";
  name: string;
  nameSpan?: Span;
  typeParams?: string[];
  isPub?: boolean;
  isAsync?: boolean;
  params: FnParam[];
  retTypeAst: TypeAst;
  body: BlockStmt;
  span: Span;
}

export interface LambdaParam {
  name: string;
  typeAst?: TypeAst;
  span: Span;
}

export interface ProgramAst {
  moduleName?: string;
  uses?: UseDecl[];
  types: TypeDecl[];
  inputs: InputDecl[];
  states: StateDecl[];
  functions: FnDecl[];
  topStmts: Stmt[];
  span: Span;
}

export interface BlockStmt {
  kind: "block";
  stmts: Stmt[];
  span: Span;
}

export type LValueSeg =
  | { kind: "field"; name: string; span: Span }
  | { kind: "index"; index: Expr; span: Span };

export interface LValue {
  root: string;
  segments: LValueSeg[];
  span: Span;
}

export type CaseLiteral =
  | { kind: "string"; value: string; span: Span }
  | { kind: "int"; value: bigint; span: Span }
  | { kind: "bool"; value: boolean; span: Span };

export interface SwitchCase {
  literals: CaseLiteral[];
  body: BlockStmt;
  span: Span;
}

export type Stmt =
  | { kind: "let"; mutable: boolean; name: string; typeAst?: TypeAst; init: Expr; span: Span }
  | { kind: "assign"; target: LValue; value: Expr; span: Span }
  | { kind: "if"; cond: Expr; thenBlock: BlockStmt; elseBranch?: BlockStmt | Extract<Stmt, { kind: "if" }>; span: Span }
  | { kind: "switch"; discriminant: Expr; cases: SwitchCase[]; defaultBlock?: BlockStmt; span: Span }
  | { kind: "while"; cond: Expr; body: BlockStmt; span: Span }
  | { kind: "loop"; body: BlockStmt; span: Span }
  | { kind: "for"; itemName: string; iterable: Expr; body: BlockStmt; span: Span }
  | { kind: "try"; tryBlock: BlockStmt; errName: string; catchBlock: BlockStmt; span: Span }
  | { kind: "return"; value?: Expr; span: Span }
  | { kind: "break"; span: Span }
  | { kind: "continue"; span: Span }
  | { kind: "expr_stmt"; expr: Expr; span: Span };

export type BinaryOp =
  | "??"
  | "||"
  | "&&"
  | "|"
  | "^"
  | "&"
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "<<"
  | ">>"
  | ">>>"
  | "+"
  | "-"
  | "*"
  | "/"
  | "%";

export type UnaryOp = "!" | "-" | "~";

export type FsOp = "read" | "write" | "append" | "exists" | "list" | "stat" | "walk";

export type TemplatePart =
  | { kind: "text"; value: string; span: Span }
  | { kind: "expr"; expr: Expr; span: Span };

export type RecordLitEntry =
  | { kind: "field"; key: string; value: Expr; span: Span }
  | { kind: "spread"; expr: Expr; span: Span };

export type Expr =
  | { kind: "lit_null"; span: Span }
  | { kind: "lit_bool"; value: boolean; span: Span }
  | { kind: "lit_int"; value: bigint; span: Span }
  | { kind: "lit_float"; value: number; span: Span }
  | { kind: "lit_string"; value: string; span: Span }
  | { kind: "template_str"; parts: TemplatePart[]; span: Span }
  | { kind: "list_lit"; items: Expr[]; span: Span }
  | { kind: "typed_empty_list"; elemTypeAst: TypeAst; span: Span }
  | { kind: "typed_empty_map"; valueTypeAst: TypeAst; span: Span }
  | { kind: "record_lit"; entries: RecordLitEntry[]; span: Span }
  | { kind: "var_ref"; name: string; span: Span }
  | { kind: "unary"; op: UnaryOp; operand: Expr; span: Span }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr; span: Span }
  | { kind: "range"; start: Expr; end: Expr; inclusive: boolean; span: Span }
  | { kind: "await"; expr: Expr; span: Span }
  | { kind: "lambda"; params: LambdaParam[]; body: Expr; span: Span }
  | { kind: "cast"; expr: Expr; targetTypeAst: TypeAst; span: Span }
  | { kind: "type_check"; expr: Expr; targetTypeAst: TypeAst; span: Span }
  | { kind: "try_opt"; expr: Expr; span: Span }
  | { kind: "prop_access"; object: Expr; property: string; optional: boolean; span: Span }
  | { kind: "index_access"; object: Expr; index: Expr; optional: boolean; span: Span }
  | { kind: "call"; callee: Expr; typeArgs?: TypeAst[]; args: Expr[]; span: Span }
  | { kind: "eff_ask"; typeAst: TypeAst; args: Expr[]; span: Span }
  | { kind: "eff_decide"; args: Expr[]; span: Span }
  | { kind: "eff_web_search"; args: Expr[]; span: Span }
  | { kind: "eff_web_fetch"; args: Expr[]; span: Span }
  | { kind: "eff_fs"; op: FsOp; args: Expr[]; span: Span }
  | { kind: "eff_shell"; args: Expr[]; span: Span }
  | { kind: "eff_js_tool"; name: string; arg: Expr; span: Span }
  | { kind: "eff_mcp_tool"; server: string; tool: string; arg: Expr; span: Span };
