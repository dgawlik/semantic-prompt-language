import * as fs from "node:fs";
import * as path from "node:path";

export interface JsExportItem {
  kind: "fn" | "struct" | "class" | "type";
  name: string;
  isAsync?: boolean;
  signature: string;
  jsKey?: string;
  note?: string;
}

export interface GeneratedJsBindings {
  depName: string;
  sourceFile?: string;
  runtimeModulePath?: string;
  splSource: string;
  exports: JsExportItem[];
  fnBindings: Array<{ splName: string; exportName: string; jsKey: string; isAsync: boolean }>;
  effects: string[];
}

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * Sound TypeScript/JavaScript -> SPL v6 type mapping (RUNTIME.md §5.1).
 */
export function mapTsTypeToSpl(
  rawType: string | undefined,
  knownStructs: Set<string>,
  knownClasses: Set<string>
): { splType: string; isPromise: boolean; note?: string } {
  if (!rawType || !rawType.trim()) {
    return { splType: "JsValue", isPromise: false, note: "untyped JS fallback -> JsValue" };
  }
  let t = rawType.trim();

  // Strip outer parens
  while (t.startsWith("(") && t.endsWith(")")) {
    t = t.slice(1, -1).trim();
  }

  // Promise<T>
  if (/^Promise\s*<.+>$/.test(t)) {
    const inner = t.slice(t.indexOf("<") + 1, -1).trim();
    const mapped = mapTsTypeToSpl(inner, knownStructs, knownClasses);
    return { splType: mapped.splType, isPromise: true, note: mapped.note };
  }

  // Complex TS type-level constructs -> sound JsValue fallback
  if (/\b(keyof|infer|extends|typeof)\b/.test(t) || t.includes("=>")) {
    return { splType: "JsValue", isPromise: false, note: `complex TS type '${t}' -> JsValue` };
  }

  // Union types (check `T | undefined`)
  const unionParts = splitTopLevel(t, "|").map((s) => s.trim()).filter(Boolean);
  if (unionParts.length > 1) {
    const hasUndefined = unionParts.includes("undefined");
    const nonUndef = unionParts.filter((p) => p !== "undefined");
    if (hasUndefined) {
      if (nonUndef.length === 0) return { splType: "Option[JsValue]", isPromise: false };
      const inner = mapTsTypeToSpl(nonUndef.join(" | "), knownStructs, knownClasses);
      return { splType: `Option[${inner.splType}]`, isPromise: false, note: inner.note };
    }
    const mappedMembers = nonUndef.map((m) => mapTsTypeToSpl(m, knownStructs, knownClasses));
    return {
      splType: mappedMembers.map((m) => m.splType).join(" | "),
      isPromise: false,
      note: mappedMembers.find((m) => m.note)?.note,
    };
  }

  // Primitives & built-ins
  if (t === "number") return { splType: "number", isPromise: false };
  if (t === "string") return { splType: "string", isPromise: false };
  if (t === "boolean") return { splType: "boolean", isPromise: false };
  if (t === "bigint") return { splType: "bigint", isPromise: false };
  if (t === "symbol") return { splType: "symbol", isPromise: false };
  if (t === "null" || t === "void") return { splType: "Null", isPromise: false };
  if (t === "never") return { splType: "Never", isPromise: false };
  if (t === "undefined") return { splType: "Option[JsValue]", isPromise: false };
  if (t === "any" || t === "unknown" || t === "object" || t === "Object") {
    return { splType: "JsValue", isPromise: false };
  }

  // Arrays: `T[]`, `readonly T[]`, `Array<T>`, `ReadonlyArray<T>`
  if (t.startsWith("readonly ")) {
    t = t.slice("readonly ".length).trim();
  }
  if (t.endsWith("[]")) {
    const inner = mapTsTypeToSpl(t.slice(0, -2), knownStructs, knownClasses);
    return { splType: `Array[${inner.splType}]`, isPromise: false, note: inner.note };
  }
  if (/^(?:Array|ReadonlyArray)\s*<.+>$/.test(t)) {
    const inner = t.slice(t.indexOf("<") + 1, -1).trim();
    const mapped = mapTsTypeToSpl(inner, knownStructs, knownClasses);
    return { splType: `Array[${mapped.splType}]`, isPromise: false, note: mapped.note };
  }

  // Tuples `[A, B]`
  if (t.startsWith("[") && t.endsWith("]")) {
    const elems = splitTopLevel(t.slice(1, -1), ",").map((e) => mapTsTypeToSpl(e, knownStructs, knownClasses));
    return { splType: `(${elems.map((e) => e.splType).join(", ")})`, isPromise: false };
  }

  // Inline object literal `{ a: number; b?: string }`
  if (t.startsWith("{") && t.endsWith("}")) {
    const body = t.slice(1, -1).trim();
    if (!body) return { splType: "JsValue", isPromise: false };
    const entries = splitTopLevel(body.replace(/;/g, ","), ",").map((s) => s.trim()).filter(Boolean);
    const fields: string[] = [];
    for (const ent of entries) {
      const m = /^(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*(.+)$/.exec(ent);
      if (!m) return { splType: "JsValue", isPromise: false, note: `complex object type '${t}' -> JsValue` };
      const [, fName, opt, fType] = m;
      const mapped = mapTsTypeToSpl(fType, knownStructs, knownClasses);
      const finalType = opt ? `Option[${mapped.splType}]` : mapped.splType;
      fields.push(`${fName}: ${finalType}`);
    }
    return { splType: `{ ${fields.join(", ")} }`, isPromise: false };
  }

  // Built-in JS stateful classes -> opaque JsRef
  if (["Date", "RegExp", "Buffer", "Uint8Array", "Map", "Set", "Error", "URL"].includes(t) || knownClasses.has(t)) {
    return { splType: "JsRef[JsValue]", isPromise: false, note: `stateful JS class '${t}' -> JsRef` };
  }

  // Known exported interface/struct
  if (knownStructs.has(t)) {
    return { splType: t, isPromise: false };
  }

  return { splType: "JsValue", isPromise: false, note: `unmapped TS type '${t}' -> JsValue` };
}

function findJsEntryFiles(pkgDir: string): { typeFile?: string; runtimeFile?: string } {
  let typeFile: string | undefined;
  let runtimeFile: string | undefined;

  const pjPath = path.join(pkgDir, "package.json");
  if (fs.existsSync(pjPath)) {
    try {
      const pj = JSON.parse(fs.readFileSync(pjPath, "utf8")) as Record<string, unknown>;
      const typesField = typeof pj.types === "string" ? pj.types : typeof pj.typings === "string" ? pj.typings : undefined;
      if (typesField) {
        const cand = path.resolve(pkgDir, typesField);
        if (fs.existsSync(cand)) typeFile = cand;
      }
      if (typeof pj.main === "string") {
        const cand = path.resolve(pkgDir, pj.main);
        if (fs.existsSync(cand)) runtimeFile = cand;
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const typeCandidates = ["index.d.ts", "src/index.d.ts", "index.ts", "src/index.ts"];
  if (!typeFile) {
    for (const rel of typeCandidates) {
      const cand = path.join(pkgDir, rel);
      if (fs.existsSync(cand)) {
        typeFile = cand;
        break;
      }
    }
  }

  const runtimeCandidates = ["index.mjs", "index.js", "dist/index.js", "src/index.mjs", "src/index.js"];
  if (!runtimeFile) {
    for (const rel of runtimeCandidates) {
      const cand = path.join(pkgDir, rel);
      if (fs.existsSync(cand)) {
        runtimeFile = cand;
        break;
      }
    }
  }

  if (!typeFile && runtimeFile) typeFile = runtimeFile;

  // Fallback: first .d.ts, .ts, .mjs, or .js file in pkgDir
  if (!typeFile) {
    const all = fs.readdirSync(pkgDir);
    const pick =
      all.find((f) => f.endsWith(".d.ts")) ??
      all.find((f) => f.endsWith(".ts")) ??
      all.find((f) => f.endsWith(".mjs")) ??
      all.find((f) => f.endsWith(".js"));
    if (pick) {
      typeFile = path.join(pkgDir, pick);
      if (!runtimeFile && (pick.endsWith(".js") || pick.endsWith(".mjs"))) runtimeFile = typeFile;
    }
  }

  return { typeFile, runtimeFile };
}

/**
 * Inspects a JS/TS package directory and generates sound SPL v6 FFI bindings (RUNTIME.md §5).
 */
export function extractJsPackageBindings(depName: string, pkgDir: string): GeneratedJsBindings {
  const { typeFile, runtimeFile } = findJsEntryFiles(pkgDir);
  const exportsList: JsExportItem[] = [];
  const fnBindings: Array<{ splName: string; exportName: string; jsKey: string; isAsync: boolean }> = [];
  const splLines: string[] = [`// Auto-generated SPL FFI bindings for JS/TS dependency '${depName}'`, `module ${depName.replace(/[^A-Za-z0-9_]/g, "_")};`, ""];

  if (!typeFile || !fs.existsSync(typeFile)) {
    return {
      depName,
      sourceFile: typeFile,
      runtimeModulePath: runtimeFile,
      splSource: splLines.join("\n"),
      exports: exportsList,
      fnBindings,
      effects: [],
    };
  }

  const rawText = fs.readFileSync(typeFile, "utf8");
  const stripped = rawText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\r\n]*/g, "");

  const knownClasses = new Set<string>();
  const knownStructs = new Set<string>();

  // Pass 1: Discover exported classes & interfaces
  for (const m of stripped.matchAll(/export\s+(?:declare\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    knownClasses.add(m[1]);
  }
  for (const m of stripped.matchAll(/export\s+(?:declare\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}/g)) {
    knownStructs.add(m[1]);
  }

  // Emit class opaque JsRef aliases
  for (const cls of knownClasses) {
    const line = `pub type ${cls} = JsRef[JsValue];`;
    splLines.push(`// Stateful JS class '${cls}' mapped to opaque JsRef (§5.1)`);
    splLines.push(line);
    exportsList.push({ kind: "class", name: cls, signature: line, note: "opaque JsRef" });
  }

  // Emit exported interfaces as SPL structs
  for (const m of stripped.matchAll(/export\s+(?:declare\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}/g)) {
    const iName = m[1];
    const body = m[2].trim();
    const rawEntries = splitTopLevel(body.replace(/[\r\n;]+/g, ","), ",").map((s) => s.trim()).filter(Boolean);
    const fields: string[] = [];
    for (const ent of rawEntries) {
      const fm = /^(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*(.+)$/.exec(ent);
      if (!fm) continue;
      const [, fName, opt, fType] = fm;
      const mapped = mapTsTypeToSpl(fType, knownStructs, knownClasses);
      const finalType = opt ? `Option[${mapped.splType}]` : mapped.splType;
      fields.push(`  ${fName}: ${finalType},`);
    }
    const decl = `pub struct ${iName} {\n${fields.join("\n")}\n}`;
    splLines.push(decl);
    exportsList.push({ kind: "struct", name: iName, signature: `pub struct ${iName} { ${fields.map((f) => f.trim()).join(" ")} }` });
  }

  const seenFns = new Set<string>();
  const effectsSet = new Set<string>();

  const registerFn = (fnName: string, isAsyncKw: boolean, rawParams: string, rawRet?: string) => {
    if (seenFns.has(fnName)) return;
    seenFns.add(fnName);

    const paramParts = rawParams.trim() ? splitTopLevel(rawParams, ",") : [];
    const splParams: string[] = [];
    const notes: string[] = [];

    paramParts.forEach((p, idx) => {
      const clean = p.trim().replace(/^\.\.\./, "");
      if (!clean) return;
      // Handle `name?: Type = default` or `name: Type` or untyped `name`
      const withoutDefault = clean.split("=")[0].trim();
      const pm = /^([A-Za-z_][A-Za-z0-9_]*)(\?)?(?:\s*:\s*(.+))?$/.exec(withoutDefault);
      const pName = pm ? pm[1] : `arg${idx}`;
      const isOpt = Boolean(pm?.[2] || clean.includes("="));
      const pRawType = pm?.[3];
      const mapped = mapTsTypeToSpl(pRawType, knownStructs, knownClasses);
      if (mapped.note) notes.push(`${pName}: ${mapped.note}`);
      const finalType = isOpt && !mapped.splType.startsWith("Option[") ? `Option[${mapped.splType}]` : mapped.splType;
      splParams.push(`${pName}: ${finalType}`);
    });

    const retMapped = mapTsTypeToSpl(rawRet, knownStructs, knownClasses);
    if (retMapped.note) notes.push(`return: ${retMapped.note}`);
    const isAsync = isAsyncKw || retMapped.isPromise;
    const jsKey = `${depName}::${fnName}`;
    effectsSet.add(isAsync ? "ffi_async" : "ffi");

    const sig = `pub ${isAsync ? "async " : ""}extern fn ${fnName}(${splParams.join(", ")}) -> ${retMapped.splType} = ${JSON.stringify(jsKey)};`;
    if (notes.length > 0) {
      splLines.push(`// FFI notes: ${notes.join("; ")}`);
    }
    splLines.push(sig);
    exportsList.push({
      kind: "fn",
      name: fnName,
      isAsync,
      signature: sig,
      jsKey,
      note: notes.length > 0 ? notes.join("; ") : undefined,
    });
    fnBindings.push({ splName: fnName, exportName: fnName, jsKey, isAsync });
  };

  // Pass 2: Exported functions (`export [declare] [async] function foo(a: T): R`)
  for (const m of stripped.matchAll(
    /export\s+(?:declare\s+)?(async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)\s*(?::\s*([^;{]+))?/g
  )) {
    registerFn(m[2], Boolean(m[1]), m[3], m[4]);
  }

  // Pass 3: Exported arrow functions (`export const foo = [async] (a, b) => ...`)
  for (const m of stripped.matchAll(
    /export\s+(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(async\s+)?\(([^)]*)\)\s*(?::\s*([^=>{]+))?\s*=>/g
  )) {
    registerFn(m[1], Boolean(m[2]), m[3], m[4]);
  }

  return {
    depName,
    sourceFile: typeFile,
    runtimeModulePath: runtimeFile,
    splSource: splLines.join("\n") + "\n",
    exports: exportsList,
    fnBindings,
    effects: Array.from(effectsSet).sort(),
  };
}
