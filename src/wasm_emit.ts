// Zero-dependency WebAssembly 3.0 / WasmGC Binary Module Encoder
// Targets unflagged Node 22/24+ & modern browsers:
//   - WasmGC (struct, array, rec, sub, ref.test, ref.cast, call_ref)
//   - Tail calls (return_call, return_call_ref)
//   - JS String Builtins (wasm:js-string)

export type ValType =
  | { kind: "i32" }
  | { kind: "i64" }
  | { kind: "f32" }
  | { kind: "f64" }
  | { kind: "anyref" }
  | { kind: "externref" }
  | { kind: "eqref" }
  | { kind: "i31ref" }
  | { kind: "funcref" }
  | { kind: "ref_extern" }
  | { kind: "ref"; typeIdx: number; nullable?: boolean };

export const VT_I32: ValType = { kind: "i32" };
export const VT_I64: ValType = { kind: "i64" };
export const VT_F32: ValType = { kind: "f32" };
export const VT_F64: ValType = { kind: "f64" };
export const VT_ANY: ValType = { kind: "anyref" };
export const VT_EXTERN: ValType = { kind: "externref" };
export const VT_REF_EXTERN: ValType = { kind: "ref_extern" };
export const VT_EQ: ValType = { kind: "eqref" };
export const VT_I31: ValType = { kind: "i31ref" };
export const VT_FUNC: ValType = { kind: "funcref" };

export function vtRef(typeIdx: number, nullable = false): ValType {
  return { kind: "ref", typeIdx, nullable };
}

export function valTypeEquals(a: ValType, b: ValType): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "ref" && b.kind === "ref") {
    return a.typeIdx === b.typeIdx && Boolean(a.nullable) === Boolean(b.nullable);
  }
  return true;
}

// Heap type constants (signed LEB128 negative encodings in WasmGC)
export const HT_FUNC = -0x10; // 0x70
export const HT_EXTERN = -0x11; // 0x6f
export const HT_ANY = -0x12; // 0x6e
export const HT_EQ = -0x13; // 0x6d
export const HT_I31 = -0x14; // 0x6c

export function encodeUleb128(val: number): number[] {
  const out: number[] = [];
  let v = val >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

export function encodeSleb128(val: number): number[] {
  const out: number[] = [];
  let v = val | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

export function encodeF64(num: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, num, true);
  return Array.from(new Uint8Array(buf));
}

export function encodeStr(str: string): number[] {
  const bytes = Array.from(Buffer.from(str, "utf8"));
  return [...encodeUleb128(bytes.length), ...bytes];
}

export function encodeVec(items: number[][]): number[] {
  const out = encodeUleb128(items.length);
  for (const item of items) {
    for (let i = 0; i < item.length; i++) out.push(item[i]);
  }
  return out;
}

export function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeUleb128(payload.length), ...payload];
}

export function encodeValType(vt: ValType): number[] {
  switch (vt.kind) {
    case "i32":
      return [0x7f];
    case "i64":
      return [0x7e];
    case "f32":
      return [0x7d];
    case "f64":
      return [0x7c];
    case "funcref":
      return [0x70];
    case "externref":
      return [0x6f];
    case "ref_extern":
      return [0x64, 0x6f];
    case "anyref":
      return [0x6e];
    case "eqref":
      return [0x6d];
    case "i31ref":
      return [0x6c];
    case "ref":
      return [vt.nullable ? 0x63 : 0x64, ...encodeSleb128(vt.typeIdx)];
  }
}

export interface StructFieldDef {
  type: ValType;
  mutable: boolean;
}

export type CompositeTypeDef =
  | { kind: "func"; params: ValType[]; results: ValType[] }
  | { kind: "struct"; fields: StructFieldDef[] }
  | { kind: "array"; elem: ValType; mutable: boolean };

export interface SubTypeDef {
  final?: boolean;
  supers?: number[];
  comp: CompositeTypeDef;
}

function encodeCompositeType(c: CompositeTypeDef): number[] {
  switch (c.kind) {
    case "func":
      return [0x60, ...encodeVec(c.params.map(encodeValType)), ...encodeVec(c.results.map(encodeValType))];
    case "struct":
      return [
        0x5f,
        ...encodeVec(c.fields.map((f) => [...encodeValType(f.type), f.mutable ? 1 : 0])),
      ];
    case "array":
      return [0x5e, ...encodeValType(c.elem), c.mutable ? 1 : 0];
  }
}

function encodeSubType(st: SubTypeDef): number[] {
  const supers = st.supers ?? [];
  const isFinal = st.final ?? true;
  if (isFinal && supers.length === 0) {
    return encodeCompositeType(st.comp);
  }
  return [
    isFinal ? 0x4f : 0x50,
    ...encodeVec(supers.map(encodeUleb128)),
    ...encodeCompositeType(st.comp),
  ];
}

export interface ImportFuncDef {
  module: string;
  name: string;
  typeIdx: number;
}

export interface GlobalDef {
  type: ValType;
  mutable: boolean;
  init: number[];
}

export interface ExportDef {
  name: string;
  kind: 0x00 | 0x01 | 0x02 | 0x03; // func, table, mem, global
  index: number;
}

export class WasmFuncBuilder {
  readonly bytes: number[] = [];
  private readonly extraLocals: ValType[] = [];
  private readonly paramCount: number;

  constructor(paramCount: number) {
    this.paramCount = paramCount;
  }

  addLocal(type: ValType): number {
    const idx = this.paramCount + this.extraLocals.length;
    this.extraLocals.push(type);
    return idx;
  }

  emit(...b: number[]): this {
    for (let i = 0; i < b.length; i++) this.bytes.push(b[i]);
    return this;
  }

  // --- Control ---
  unreachable(): this {
    return this.emit(0x00);
  }
  nop(): this {
    return this.emit(0x01);
  }
  block(bt: number[]): this {
    return this.emit(0x02, ...bt);
  }
  loop(bt: number[]): this {
    return this.emit(0x03, ...bt);
  }
  if_(bt: number[]): this {
    return this.emit(0x04, ...bt);
  }
  else_(): this {
    return this.emit(0x05);
  }
  end(): this {
    return this.emit(0x0b);
  }
  br(depth: number): this {
    return this.emit(0x0c, ...encodeUleb128(depth));
  }
  brIf(depth: number): this {
    return this.emit(0x0d, ...encodeUleb128(depth));
  }
  brTable(targets: number[], defaultTarget: number): this {
    return this.emit(
      0x0e,
      ...encodeUleb128(targets.length),
      ...targets.flatMap(encodeUleb128),
      ...encodeUleb128(defaultTarget)
    );
  }
  return_(): this {
    return this.emit(0x0f);
  }
  call(fnIdx: number): this {
    return this.emit(0x10, ...encodeUleb128(fnIdx));
  }
  returnCall(fnIdx: number): this {
    return this.emit(0x12, ...encodeUleb128(fnIdx));
  }
  callRef(typeIdx: number): this {
    return this.emit(0x14, ...encodeUleb128(typeIdx));
  }
  returnCallRef(typeIdx: number): this {
    return this.emit(0x15, ...encodeUleb128(typeIdx));
  }
  drop(): this {
    return this.emit(0x1a);
  }

  // --- Locals & Globals ---
  localGet(idx: number): this {
    return this.emit(0x20, ...encodeUleb128(idx));
  }
  localSet(idx: number): this {
    return this.emit(0x21, ...encodeUleb128(idx));
  }
  localTee(idx: number): this {
    return this.emit(0x22, ...encodeUleb128(idx));
  }
  globalGet(idx: number): this {
    return this.emit(0x23, ...encodeUleb128(idx));
  }
  globalSet(idx: number): this {
    return this.emit(0x24, ...encodeUleb128(idx));
  }

  // --- Constants ---
  i32Const(v: number): this {
    return this.emit(0x41, ...encodeSleb128(v));
  }
  f64Const(v: number): this {
    return this.emit(0x44, ...encodeF64(v));
  }

  // --- i32 ops ---
  i32Eqz(): this {
    return this.emit(0x45);
  }
  i32Eq(): this {
    return this.emit(0x46);
  }
  i32Ne(): this {
    return this.emit(0x47);
  }
  i32LtS(): this {
    return this.emit(0x48);
  }
  i32LtU(): this {
    return this.emit(0x49);
  }
  i32GtS(): this {
    return this.emit(0x4a);
  }
  i32LeS(): this {
    return this.emit(0x4c);
  }
  i32GeS(): this {
    return this.emit(0x4e);
  }
  i32Add(): this {
    return this.emit(0x6a);
  }
  i32Sub(): this {
    return this.emit(0x6b);
  }
  i32Mul(): this {
    return this.emit(0x6c);
  }
  i32And(): this {
    return this.emit(0x71);
  }
  i32Or(): this {
    return this.emit(0x72);
  }
  i32Xor(): this {
    return this.emit(0x73);
  }
  i32Shl(): this {
    return this.emit(0x74);
  }
  i32ShrS(): this {
    return this.emit(0x75);
  }
  i32ShrU(): this {
    return this.emit(0x76);
  }

  // --- f64 ops ---
  f64Eq(): this {
    return this.emit(0x61);
  }
  f64Ne(): this {
    return this.emit(0x62);
  }
  f64Lt(): this {
    return this.emit(0x63);
  }
  f64Gt(): this {
    return this.emit(0x64);
  }
  f64Le(): this {
    return this.emit(0x65);
  }
  f64Ge(): this {
    return this.emit(0x66);
  }
  f64Abs(): this {
    return this.emit(0x99);
  }
  f64Neg(): this {
    return this.emit(0x9a);
  }
  f64Ceil(): this {
    return this.emit(0x9b);
  }
  f64Floor(): this {
    return this.emit(0x9c);
  }
  f64Trunc(): this {
    return this.emit(0x9d);
  }
  f64Nearest(): this {
    return this.emit(0x9e);
  }
  f64Sqrt(): this {
    return this.emit(0x9f);
  }
  f64Add(): this {
    return this.emit(0xa0);
  }
  f64Sub(): this {
    return this.emit(0xa1);
  }
  f64Mul(): this {
    return this.emit(0xa2);
  }
  f64Div(): this {
    return this.emit(0xa3);
  }
  i32TruncF64S(): this {
    return this.emit(0xaa);
  }
  i32TruncSatF64S(): this {
    return this.emit(0xfc, 0x02);
  }
  f64ConvertI32S(): this {
    return this.emit(0xb7);
  }
  f64ConvertI32U(): this {
    return this.emit(0xb8);
  }

  // --- Reference & WasmGC ops ---
  refNull(heapType: number): this {
    return this.emit(0xd0, ...encodeSleb128(heapType));
  }
  refIsNull(): this {
    return this.emit(0xd1);
  }
  refFunc(fnIdx: number): this {
    return this.emit(0xd2, ...encodeUleb128(fnIdx));
  }
  refEq(): this {
    return this.emit(0xd3);
  }
  structNew(typeIdx: number): this {
    return this.emit(0xfb, 0x00, ...encodeUleb128(typeIdx));
  }
  structNewDefault(typeIdx: number): this {
    return this.emit(0xfb, 0x01, ...encodeUleb128(typeIdx));
  }
  structGet(typeIdx: number, fieldIdx: number): this {
    return this.emit(0xfb, 0x02, ...encodeUleb128(typeIdx), ...encodeUleb128(fieldIdx));
  }
  structSet(typeIdx: number, fieldIdx: number): this {
    return this.emit(0xfb, 0x05, ...encodeUleb128(typeIdx), ...encodeUleb128(fieldIdx));
  }
  arrayNew(typeIdx: number): this {
    return this.emit(0xfb, 0x06, ...encodeUleb128(typeIdx));
  }
  arrayNewDefault(typeIdx: number): this {
    return this.emit(0xfb, 0x07, ...encodeUleb128(typeIdx));
  }
  arrayNewFixed(typeIdx: number, len: number): this {
    return this.emit(0xfb, 0x08, ...encodeUleb128(typeIdx), ...encodeUleb128(len));
  }
  arrayGet(typeIdx: number): this {
    return this.emit(0xfb, 0x0b, ...encodeUleb128(typeIdx));
  }
  arraySet(typeIdx: number): this {
    return this.emit(0xfb, 0x0e, ...encodeUleb128(typeIdx));
  }
  arrayLen(): this {
    return this.emit(0xfb, 0x0f);
  }
  arrayCopy(dstTypeIdx: number, srcTypeIdx: number): this {
    return this.emit(0xfb, 0x11, ...encodeUleb128(dstTypeIdx), ...encodeUleb128(srcTypeIdx));
  }
  refTest(heapType: number, nullable = false): this {
    return this.emit(0xfb, nullable ? 0x15 : 0x14, ...encodeSleb128(heapType));
  }
  refCast(heapType: number, nullable = false): this {
    return this.emit(0xfb, nullable ? 0x17 : 0x16, ...encodeSleb128(heapType));
  }
  anyConvertExtern(): this {
    return this.emit(0xfb, 0x1a);
  }
  externConvertAny(): this {
    return this.emit(0xfb, 0x1b);
  }

  encodeBody(): number[] {
    // Run-length encode contiguous identical local types
    const localRuns: number[][] = [];
    for (const vt of this.extraLocals) {
      const enc = encodeValType(vt);
      const prev = localRuns[localRuns.length - 1];
      if (prev && prev.length === 1 + enc.length && prev.slice(1).every((b, idx) => b === enc[idx])) {
        prev[0]++;
      } else {
        localRuns.push([1, ...enc]);
      }
    }
    const localDecls = localRuns.map(([count, ...vtBytes]) => [...encodeUleb128(count), ...vtBytes]);
    const body = [...encodeVec(localDecls), ...this.bytes, 0x0b];
    return [...encodeUleb128(body.length), ...body];
  }
}

export interface DefinedFuncEntry {
  typeIdx: number;
  builder: WasmFuncBuilder;
}

export class WasmModuleBuilder {
  private readonly typeEntries: number[][] = [];
  private nextTypeIdx = 0;
  private readonly funcTypeCache = new Map<string, number>();

  private readonly imports: ImportFuncDef[] = [];
  private readonly funcs: DefinedFuncEntry[] = [];
  private readonly globals: GlobalDef[] = [];
  private readonly exports: ExportDef[] = [];
  private readonly declaredFuncRefs = new Set<number>();

  /** Reserve a contiguous rec group of mutually recursive WasmGC types. */
  addRecGroup(defs: SubTypeDef[]): number[] {
    const start = this.nextTypeIdx;
    const indices: number[] = [];
    for (let i = 0; i < defs.length; i++) {
      indices.push(start + i);
    }
    this.nextTypeIdx += defs.length;
    if (defs.length === 1) {
      this.typeEntries.push(encodeSubType(defs[0]));
    } else {
      this.typeEntries.push([0x4e, ...encodeVec(defs.map(encodeSubType))]);
    }
    return indices;
  }

  /** Add or deduplicate a standalone function signature type. */
  addFuncType(params: ValType[], results: ValType[]): number {
    const key = JSON.stringify({ p: params, r: results });
    const existing = this.funcTypeCache.get(key);
    if (existing !== undefined) return existing;
    const idx = this.nextTypeIdx++;
    this.typeEntries.push(encodeCompositeType({ kind: "func", params, results }));
    this.funcTypeCache.set(key, idx);
    return idx;
  }

  /** Encode a block/if/loop result type (uses 1-byte valtype or registers a func type for typed refs). */
  blockType(result?: ValType): number[] {
    if (!result) return [0x40];
    if (result.kind !== "ref") return encodeValType(result);
    const tyIdx = this.addFuncType([], [result]);
    return encodeSleb128(tyIdx);
  }

  /** Register an imported host function (must be added before calling defined function indices). */
  addImportFunc(module: string, name: string, params: ValType[], results: ValType[]): number {
    const typeIdx = this.addFuncType(params, results);
    const fnIdx = this.imports.length;
    this.imports.push({ module, name, typeIdx });
    return fnIdx;
  }

  /** Reserve a defined function slot and return its global function index & body builder. */
  addFunc(params: ValType[], results: ValType[]): { fnIdx: number; typeIdx: number; body: WasmFuncBuilder } {
    const typeIdx = this.addFuncType(params, results);
    const fnIdx = this.imports.length + this.funcs.length;
    const body = new WasmFuncBuilder(params.length);
    this.funcs.push({ typeIdx, builder: body });
    return { fnIdx, typeIdx, body };
  }

  /** Reserve a defined function with an explicit pre-existing func type index (e.g. from a rec group). */
  addFuncWithType(typeIdx: number, paramCount: number): { fnIdx: number; body: WasmFuncBuilder } {
    const fnIdx = this.imports.length + this.funcs.length;
    const body = new WasmFuncBuilder(paramCount);
    this.funcs.push({ typeIdx, builder: body });
    return { fnIdx, body };
  }

  addGlobal(type: ValType, mutable: boolean, init: number[]): number {
    const idx = this.globals.length;
    this.globals.push({ type, mutable, init });
    return idx;
  }

  exportFunc(name: string, fnIdx: number): void {
    this.exports.push({ name, kind: 0x00, index: fnIdx });
  }

  declareFuncRef(fnIdx: number): void {
    this.declaredFuncRefs.add(fnIdx);
  }

  finish(): Uint8Array {
    const sections: number[][] = [];

    // Section 1: Type section
    if (this.typeEntries.length > 0) {
      sections.push(encodeSection(1, encodeVec(this.typeEntries)));
    }

    // Section 2: Import section
    if (this.imports.length > 0) {
      const impItems = this.imports.map((imp) => [
        ...encodeStr(imp.module),
        ...encodeStr(imp.name),
        0x00, // func import
        ...encodeUleb128(imp.typeIdx),
      ]);
      sections.push(encodeSection(2, encodeVec(impItems)));
    }

    // Section 3: Function section
    if (this.funcs.length > 0) {
      sections.push(encodeSection(3, encodeVec(this.funcs.map((f) => encodeUleb128(f.typeIdx)))));
    }

    // Section 6: Global section
    if (this.globals.length > 0) {
      const globItems = this.globals.map((g) => [
        ...encodeValType(g.type),
        g.mutable ? 1 : 0,
        ...g.init,
        0x0b,
      ]);
      sections.push(encodeSection(6, encodeVec(globItems)));
    }

    // Section 7: Export section
    if (this.exports.length > 0) {
      const expItems = this.exports.map((e) => [...encodeStr(e.name), e.kind, ...encodeUleb128(e.index)]);
      sections.push(encodeSection(7, encodeVec(expItems)));
    }

    // Section 9: Declarative Element section for `ref.func`
    if (this.declaredFuncRefs.size > 0) {
      const refs = Array.from(this.declaredFuncRefs).sort((a, b) => a - b);
      const elemSeg = [0x03, 0x00, ...encodeVec(refs.map(encodeUleb128))];
      sections.push(encodeSection(9, encodeVec([elemSeg])));
    }

    // Section 10: Code section
    if (this.funcs.length > 0) {
      sections.push(encodeSection(10, encodeVec(this.funcs.map((f) => f.builder.encodeBody()))));
    }

    const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    const totalLen = header.length + sections.reduce((acc, s) => acc + s.length, 0);
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const b of header) out[offset++] = b;
    for (const s of sections) {
      out.set(s, offset);
      offset += s.length;
    }
    return out;
  }
}
