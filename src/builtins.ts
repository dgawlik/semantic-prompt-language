import {
  SplObject,
  SplRecoverableError,
  SplTrapError,
  SplValue,
  canonicalJsonParse,
  canonicalJsonStringify,
  checkInt64,
  codePointLength,
  codePointSlice,
  compareCodePoints,
  deepCloneSpl,
  deepEqualSpl,
  formatFloatCanonical,
  makeSplObject,
  normalizeFloat,
  sortKeysCodePoint,
  structuralWorkUnits,
} from "./canonical.js";

export interface BuiltinResult {
  value: SplValue;
  workUnits: number;
}

export interface BuiltinHooks {
  onLog?: (message: string, args: SplValue[]) => void;
}

export function formatLogArg(v: SplValue): string {
  if (typeof v === "string") return v;
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "bigint") return v.toString(10);
  if (typeof v === "number") return formatFloatCanonical(v);
  return canonicalJsonStringify(v);
}

export function formatLogArgs(args: SplValue[]): string {
  return args.map(formatLogArg).join(" ");
}

export function callBuiltin(id: string, args: SplValue[], hooks?: BuiltinHooks): BuiltinResult {
  switch (id) {
    case "log": {
      if (args.length < 1) {
        throw new SplTrapError("VM_INVARIANT_VIOLATION", "log() expects at least 1 argument");
      }
      const message = formatLogArgs(args);
      if (hooks?.onLog) {
        hooks.onLog(message, args.map(deepCloneSpl));
      } else {
        process.stderr.write(`[log] ${message}\n`);
      }
      return { value: null, workUnits: codePointLength(message) };
    }
    case "len": {
      const x = args[0];
      if (typeof x === "string") {
        const l = codePointLength(x);
        return { value: BigInt(l), workUnits: l };
      }
      if (Array.isArray(x)) {
        return { value: BigInt(x.length), workUnits: 1 };
      }
      if (x !== null && typeof x === "object") {
        const n = Object.keys(x).length;
        return { value: BigInt(n), workUnits: n };
      }
      throw new SplTrapError("VM_INVARIANT_VIOLATION", `len() unsupported runtime type`);
    }

    // --- str.* ---
    case "str.slice": {
      const s = args[0] as string;
      const start = Number(args[1] as bigint);
      const end = Number(args[2] as bigint);
      const res = codePointSlice(s, start, end);
      return { value: res, workUnits: codePointLength(s) };
    }
    case "str.split": {
      const s = args[0] as string;
      const sep = args[1] as string;
      const parts = sep === "" ? Array.from(s) : s.split(sep);
      return { value: parts, workUnits: codePointLength(s) };
    }
    case "str.join": {
      const parts = args[0] as string[];
      const sep = args[1] as string;
      const joined = parts.join(sep);
      return { value: joined, workUnits: codePointLength(joined) + parts.length };
    }
    case "str.trim": {
      const s = args[0] as string;
      return { value: s.trim(), workUnits: codePointLength(s) };
    }
    case "str.lower": {
      const s = args[0] as string;
      return { value: s.toLowerCase(), workUnits: codePointLength(s) };
    }
    case "str.upper": {
      const s = args[0] as string;
      return { value: s.toUpperCase(), workUnits: codePointLength(s) };
    }
    case "str.contains": {
      const s = args[0] as string;
      const sub = args[1] as string;
      return { value: s.includes(sub), workUnits: codePointLength(s) };
    }
    case "str.starts_with": {
      const s = args[0] as string;
      const p = args[1] as string;
      return { value: s.startsWith(p), workUnits: codePointLength(p) };
    }
    case "str.ends_with": {
      const s = args[0] as string;
      const p = args[1] as string;
      return { value: s.endsWith(p), workUnits: codePointLength(p) };
    }
    case "str.replace": {
      const s = args[0] as string;
      const from = args[1] as string;
      const to = args[2] as string;
      const out = s.split(from).join(to);
      return { value: out, workUnits: codePointLength(s) + codePointLength(out) };
    }
    case "str.len": {
      const s = args[0] as string;
      const l = codePointLength(s);
      return { value: BigInt(l), workUnits: l };
    }
    case "str.match": {
      const s = args[0] as string;
      const pattern = args[1] as string;
      try {
        const rx = new RegExp(pattern, "gu");
        const matches: SplValue[] = [];
        let m: RegExpExecArray | null;
        while ((m = rx.exec(s)) !== null) {
          matches.push(m[0]);
          if (m[0].length === 0) rx.lastIndex++;
        }
        return { value: matches, workUnits: codePointLength(s) + matches.length };
      } catch (err) {
        throw new SplRecoverableError(
          "REGEX_ERROR",
          `Invalid regex pattern '${pattern}': ${err instanceof Error ? err.message : String(err)}`,
          false
        );
      }
    }
    case "str.fmt": {
      const tpl = args[0] as string;
      const vals = args.slice(1).map(formatLogArg);
      let nextIdx = 0;
      const out = tpl.replace(/\{(\d*)\}/g, (full, idxStr: string) => {
        const i = idxStr === "" ? nextIdx++ : Number(idxStr);
        return i >= 0 && i < vals.length ? vals[i] : full;
      });
      return { value: out, workUnits: codePointLength(tpl) + codePointLength(out) };
    }

    // --- seq.* (pure non-callback list builtins) ---
    case "seq.len": {
      const xs = args[0] as SplValue[];
      return { value: BigInt(xs.length), workUnits: 1 };
    }
    case "seq.slice": {
      const xs = args[0] as SplValue[];
      const start = Number(args[1] as bigint);
      const end = Number(args[2] as bigint);
      if (start < 0 || end < start || end > xs.length) {
        throw new SplTrapError(
          "INDEX_OUT_OF_BOUNDS",
          `seq.slice [${start}, ${end}) out of bounds for length ${xs.length}`
        );
      }
      const next = xs.slice(start, end).map(deepCloneSpl);
      return { value: next, workUnits: next.length };
    }
    case "seq.concat": {
      const a = args[0] as SplValue[];
      const b = args[1] as SplValue[];
      const next = [...a.map(deepCloneSpl), ...b.map(deepCloneSpl)];
      return { value: next, workUnits: next.length };
    }
    case "seq.unique": {
      const xs = args[0] as SplValue[];
      const out: SplValue[] = [];
      let work = 0;
      for (const item of xs) {
        let seen = false;
        for (const existing of out) {
          work += structuralWorkUnits(item);
          if (deepEqualSpl(item, existing)) {
            seen = true;
            break;
          }
        }
        if (!seen) out.push(deepCloneSpl(item));
      }
      return { value: out, workUnits: Math.max(1, work) };
    }

    // --- rec.* (immutable map/record builtins) ---
    case "rec.has": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      return { value: Object.prototype.hasOwnProperty.call(m, k), workUnits: 1 };
    }
    case "rec.get": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      if (!Object.prototype.hasOwnProperty.call(m, k)) return { value: null, workUnits: 1 };
      return { value: deepCloneSpl(m[k]), workUnits: 1 };
    }
    case "rec.set": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      const v = args[2];
      const entries: Array<[string, SplValue]> = [];
      let replaced = false;
      for (const key of Object.keys(m)) {
        if (key === k) {
          entries.push([k, deepCloneSpl(v)]);
          replaced = true;
        } else {
          entries.push([key, deepCloneSpl(m[key])]);
        }
      }
      if (!replaced) entries.push([k, deepCloneSpl(v)]);
      return { value: makeSplObject(entries), workUnits: entries.length };
    }
    case "rec.del": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      const entries: Array<[string, SplValue]> = [];
      for (const key of Object.keys(m)) {
        if (key !== k) entries.push([key, deepCloneSpl(m[key])]);
      }
      return { value: makeSplObject(entries), workUnits: entries.length + 1 };
    }
    case "rec.keys": {
      const m = args[0] as SplObject;
      const keys = sortKeysCodePoint(Object.keys(m));
      return { value: keys, workUnits: keys.length };
    }
    case "rec.values": {
      const m = args[0] as SplObject;
      const keys = sortKeysCodePoint(Object.keys(m));
      const vals = keys.map((k) => deepCloneSpl(m[k]));
      return { value: vals, workUnits: vals.length };
    }
    case "rec.entries": {
      const m = args[0] as SplObject;
      const keys = sortKeysCodePoint(Object.keys(m));
      const entries = keys.map((k) =>
        makeSplObject([
          ["key", k],
          ["value", deepCloneSpl(m[k])],
        ])
      );
      return { value: entries, workUnits: entries.length };
    }
    case "rec.merge": {
      const a = args[0] as SplObject;
      const b = args[1] as SplObject;
      const map = new Map<string, SplValue>();
      for (const k of Object.keys(a)) map.set(k, deepCloneSpl(a[k]));
      for (const k of Object.keys(b)) map.set(k, deepCloneSpl(b[k]));
      return { value: makeSplObject(map.entries()), workUnits: map.size + 1 };
    }

    // --- list.* (value-semantic copies) ---
    case "list.push": {
      const xs = args[0] as SplValue[];
      const val = args[1];
      const next = [...xs.map(deepCloneSpl), deepCloneSpl(val)];
      return { value: next, workUnits: xs.length + 1 };
    }
    case "list.slice": {
      const xs = args[0] as SplValue[];
      const start = Number(args[1] as bigint);
      const end = Number(args[2] as bigint);
      if (start < 0 || end < start || end > xs.length) {
        throw new SplTrapError(
          "INDEX_OUT_OF_BOUNDS",
          `list.slice [${start}, ${end}) out of bounds for length ${xs.length}`
        );
      }
      const next = xs.slice(start, end).map(deepCloneSpl);
      return { value: next, workUnits: next.length };
    }
    case "list.concat": {
      const a = args[0] as SplValue[];
      const b = args[1] as SplValue[];
      const next = [...a.map(deepCloneSpl), ...b.map(deepCloneSpl)];
      return { value: next, workUnits: next.length };
    }
    case "list.contains": {
      const xs = args[0] as SplValue[];
      const target = args[1];
      let work = 0;
      for (const item of xs) {
        work += structuralWorkUnits(item);
        if (deepEqualSpl(item, target)) return { value: true, workUnits: work };
      }
      return { value: false, workUnits: work };
    }
    case "list.sort_by": {
      const xs = args[0] as SplValue[];
      const fieldPath = (args[1] as string).split(".");
      const order = args[2] as string;
      const desc = order === "desc";
      const readField = (item: SplValue): SplValue => {
        let cur: SplValue = item;
        for (const seg of fieldPath) {
          if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
            throw new SplTrapError("VM_INVARIANT_VIOLATION", `list.sort_by field '${seg}' on non-record`);
          }
          cur = cur[seg];
        }
        return cur;
      };
      const indexed = xs.map((val, idx) => ({ val: deepCloneSpl(val), key: readField(val), idx }));
      indexed.sort((a, b) => {
        let cmp = 0;
        if (typeof a.key === "bigint" && typeof b.key === "bigint") {
          cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
        } else if (typeof a.key === "number" && typeof b.key === "number") {
          cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
        } else if (typeof a.key === "string" && typeof b.key === "string") {
          cmp = compareCodePoints(a.key, b.key);
        } else if (typeof a.key === "boolean" && typeof b.key === "boolean") {
          cmp = a.key === b.key ? 0 : a.key ? 1 : -1;
        }
        if (cmp !== 0) return desc ? -cmp : cmp;
        return a.idx - b.idx;
      });
      const n = xs.length;
      const work = n <= 1 ? 1 : n * Math.ceil(Math.log2(n));
      return { value: indexed.map((x) => x.val), workUnits: work };
    }

    // --- map.* (value-semantic, canonical code-point order) ---
    case "map.has": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      return { value: Object.prototype.hasOwnProperty.call(m, k), workUnits: 1 };
    }
    case "map.get": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      if (!Object.prototype.hasOwnProperty.call(m, k)) return { value: null, workUnits: 1 };
      return { value: deepCloneSpl(m[k]), workUnits: 1 };
    }
    case "map.set": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      const v = args[2];
      const entries: Array<[string, SplValue]> = [];
      let replaced = false;
      for (const key of Object.keys(m)) {
        if (key === k) {
          entries.push([k, deepCloneSpl(v)]);
          replaced = true;
        } else {
          entries.push([key, deepCloneSpl(m[key])]);
        }
      }
      if (!replaced) entries.push([k, deepCloneSpl(v)]);
      return { value: makeSplObject(entries), workUnits: entries.length };
    }
    case "map.delete": {
      const m = args[0] as SplObject;
      const k = args[1] as string;
      const entries: Array<[string, SplValue]> = [];
      for (const key of Object.keys(m)) {
        if (key !== k) entries.push([key, deepCloneSpl(m[key])]);
      }
      return { value: makeSplObject(entries), workUnits: entries.length + 1 };
    }
    case "map.keys": {
      const m = args[0] as SplObject;
      const keys = sortKeysCodePoint(Object.keys(m));
      return { value: keys, workUnits: keys.length };
    }
    case "map.values": {
      const m = args[0] as SplObject;
      const keys = sortKeysCodePoint(Object.keys(m));
      const vals = keys.map((k) => deepCloneSpl(m[k]));
      return { value: vals, workUnits: vals.length };
    }

    // --- math.* ---
    case "math.abs": {
      const x = args[0];
      if (typeof x === "bigint") {
        return { value: checkInt64(x < 0n ? -x : x), workUnits: 1 };
      }
      return { value: normalizeFloat(Math.abs(x as number)), workUnits: 1 };
    }
    case "math.min": {
      const a = args[0];
      const b = args[1];
      if (typeof a === "bigint") {
        return { value: a < (b as bigint) ? a : (b as bigint), workUnits: 1 };
      }
      return { value: normalizeFloat(Math.min(normalizeFloat(a as number), normalizeFloat(b as number))), workUnits: 1 };
    }
    case "math.max": {
      const a = args[0];
      const b = args[1];
      if (typeof a === "bigint") {
        return { value: a > (b as bigint) ? a : (b as bigint), workUnits: 1 };
      }
      return { value: normalizeFloat(Math.max(normalizeFloat(a as number), normalizeFloat(b as number))), workUnits: 1 };
    }
    case "math.abs_i": {
      const x = args[0] as bigint;
      return { value: checkInt64(x < 0n ? -x : x), workUnits: 1 };
    }
    case "math.abs_f": {
      return { value: normalizeFloat(Math.abs(args[0] as number)), workUnits: 1 };
    }
    case "math.min_i": {
      const a = args[0] as bigint;
      const b = args[1] as bigint;
      return { value: a < b ? a : b, workUnits: 1 };
    }
    case "math.max_i": {
      const a = args[0] as bigint;
      const b = args[1] as bigint;
      return { value: a > b ? a : b, workUnits: 1 };
    }
    case "math.min_f": {
      const a = normalizeFloat(args[0] as number);
      const b = normalizeFloat(args[1] as number);
      return { value: normalizeFloat(Math.min(a, b)), workUnits: 1 };
    }
    case "math.max_f": {
      const a = normalizeFloat(args[0] as number);
      const b = normalizeFloat(args[1] as number);
      return { value: normalizeFloat(Math.max(a, b)), workUnits: 1 };
    }
    case "math.floor":
      return { value: normalizeFloat(Math.floor(args[0] as number)), workUnits: 1 };
    case "math.ceil":
      return { value: normalizeFloat(Math.ceil(args[0] as number)), workUnits: 1 };
    case "math.round":
      return { value: normalizeFloat(Math.round(args[0] as number)), workUnits: 1 };
    case "math.pow": {
      const base = args[0];
      const exp = args[1];
      if (typeof base === "bigint") {
        const e = exp as bigint;
        if (e < 0n) {
          throw new SplRecoverableError("INVALID_ARGUMENT", "math.pow integer exponent must be >= 0", false);
        }
        return { value: checkInt64(base ** e), workUnits: 1 };
      }
      return { value: normalizeFloat(Math.pow(base as number, exp as number)), workUnits: 1 };
    }
    case "math.clamp": {
      const v = args[0];
      const lo = args[1];
      const hi = args[2];
      if (typeof v === "bigint") {
        const low = lo as bigint;
        const high = hi as bigint;
        const clamped = v < low ? low : v > high ? high : v;
        return { value: clamped, workUnits: 1 };
      }
      const vf = normalizeFloat(v as number);
      const lof = normalizeFloat(lo as number);
      const hif = normalizeFloat(hi as number);
      return { value: normalizeFloat(Math.min(hif, Math.max(lof, vf))), workUnits: 1 };
    }

    // --- sys.* (non-async builtins) ---
    case "sys.log": {
      const message = formatLogArgs(args);
      if (hooks?.onLog) {
        hooks.onLog(message, args.map(deepCloneSpl));
      } else {
        process.stderr.write(`[log] ${message}\n`);
      }
      return { value: null, workUnits: codePointLength(message) };
    }
    case "sys.now_ms":
      return { value: BigInt(Date.now()), workUnits: 1 };
    case "sys.iso_date":
      return { value: new Date().toISOString(), workUnits: 1 };
    case "sys.env": {
      const key = args[0] as string;
      const val = process.env[key];
      return { value: val !== undefined ? val : null, workUnits: 1 };
    }

    // --- json.* ---
    case "json.stringify": {
      const s = canonicalJsonStringify(args[0]);
      return { value: s, workUnits: codePointLength(s) };
    }
    case "json.parse": {
      const text = args[0] as string;
      try {
        const parsed = canonicalJsonParse(text);
        return { value: parsed, workUnits: codePointLength(text) };
      } catch (err) {
        throw new SplRecoverableError(
          "JSON_PARSE_ERROR",
          err instanceof Error ? err.message : "Invalid JSON",
          false
        );
      }
    }

    default:
      throw new SplTrapError("VM_INVARIANT_VIOLATION", `Unknown built-in '${id}'`);
  }
}
