import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ============================================================================
// 1. Structured Traps & FFI Errors (SPEC §6, §8.1)
// ============================================================================

export type TrapCode =
  | "DivisionByZero"
  | "NonFiniteNumber"
  | "IndexOutOfBounds"
  | "UnmockedEffect"
  | "Panic"
  | "InternalInvariant";

export class SplTrap extends Error {
  constructor(public readonly code: TrapCode, message: string) {
    super(`SplTrap[${code}]: ${message}`);
    this.name = "SplTrap";
  }
}

export class SplFfiError extends Error {
  constructor(public readonly code: string, message: string, public readonly path = "$") {
    super(`SplFfiError[${code}] at ${path}: ${message}`);
    this.name = "SplFfiError";
  }
}

export class SplEarlyReturn {
  constructor(public readonly value: unknown) {}
}

export function splPanic(msg: string): never {
  throw new SplTrap("Panic", String(msg));
}

// ============================================================================
// 2. Runtime Reflection & Zero-Wrapper Metadata (SPEC §7)
// ============================================================================

export const SPL_META: unique symbol = Symbol.for("spl.meta");
export const SPL_ENUM_TAG: unique symbol = Symbol.for("spl.enum_tag");
export const SPL_ENUM_NAME: unique symbol = Symbol.for("spl.enum_name");

export type TypeKind =
  | "Primitive"
  | "Struct"
  | "Record"
  | "Enum"
  | "Tuple"
  | "Array"
  | "Function"
  | "Union"
  | "Interface"
  | "JsRef"
  | "JsValue";

export interface FieldDescriptor {
  readonly name: string;
  readonly type: TypeDescriptor;
  readonly mutable: boolean;
}

export interface VariantDescriptor {
  readonly name: string;
  readonly payloadKind: "unit" | "tuple" | "struct";
  readonly tupleTypes?: readonly TypeDescriptor[];
  readonly fields?: readonly FieldDescriptor[];
}

export interface ConstructorDescriptor {
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly type: TypeDescriptor }[];
  readonly construct: (args: unknown[]) => SplResult<unknown, { code: string; message: string }>;
}

export interface TypeDescriptor {
  readonly name: string;
  readonly module: string;
  readonly kind: TypeKind;
  readonly typeArgs: readonly TypeDescriptor[];
  readonly fields: readonly FieldDescriptor[];
  readonly variants: readonly VariantDescriptor[];
  readonly constructors: readonly ConstructorDescriptor[];
  readonly elem?: TypeDescriptor;
  readonly tupleElems?: readonly TypeDescriptor[];
  readonly unionMembers?: readonly TypeDescriptor[];
}

export function attachMeta<T extends object>(obj: T, desc: TypeDescriptor): T {
  Object.defineProperty(obj, SPL_META, {
    value: desc,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return obj;
}

function makePrimDesc(name: string): TypeDescriptor {
  return Object.freeze({
    name,
    module: "std::core",
    kind: "Primitive" as const,
    typeArgs: Object.freeze([]),
    fields: Object.freeze([]),
    variants: Object.freeze([]),
    constructors: Object.freeze([]),
  });
}

export const DESC_NUMBER = makePrimDesc("number");
export const DESC_STRING = makePrimDesc("string");
export const DESC_BOOLEAN = makePrimDesc("boolean");
export const DESC_BIGINT = makePrimDesc("bigint");
export const DESC_SYMBOL = makePrimDesc("symbol");
export const DESC_NULL = makePrimDesc("Null");
export const DESC_OBJECT: TypeDescriptor = Object.freeze({
  name: "Object",
  module: "std::core",
  kind: "Interface",
  typeArgs: Object.freeze([]),
  fields: Object.freeze([]),
  variants: Object.freeze([]),
  constructors: Object.freeze([]),
});
export const DESC_NEVER: TypeDescriptor = Object.freeze({
  name: "Never",
  module: "std::core",
  kind: "Interface",
  typeArgs: Object.freeze([]),
  fields: Object.freeze([]),
  variants: Object.freeze([]),
  constructors: Object.freeze([]),
});
export const DESC_JS_VALUE: TypeDescriptor = Object.freeze({
  name: "JsValue",
  module: "std::ffi",
  kind: "JsValue",
  typeArgs: Object.freeze([]),
  fields: Object.freeze([]),
  variants: Object.freeze([]),
  constructors: Object.freeze([]),
});
export const DESC_FUNCTION: TypeDescriptor = Object.freeze({
  name: "Function",
  module: "std::core",
  kind: "Function",
  typeArgs: Object.freeze([]),
  fields: Object.freeze([]),
  variants: Object.freeze([]),
  constructors: Object.freeze([]),
});

export function makeArrayDesc(elem: TypeDescriptor): TypeDescriptor {
  return Object.freeze({
    name: `Array[${elem.name}]`,
    module: "std::core",
    kind: "Array",
    typeArgs: Object.freeze([elem]),
    fields: Object.freeze([]),
    variants: Object.freeze([]),
    constructors: Object.freeze([]),
    elem,
  });
}

export function makeTupleDesc(elems: TypeDescriptor[]): TypeDescriptor {
  const fields: FieldDescriptor[] = elems.map((t, idx) =>
    Object.freeze({ name: String(idx), type: t, mutable: false })
  );
  return Object.freeze({
    name: `(${elems.map((e) => e.name).join(", ")})`,
    module: "std::core",
    kind: "Tuple",
    typeArgs: Object.freeze([...elems]),
    fields: Object.freeze(fields),
    variants: Object.freeze([]),
    constructors: Object.freeze([]),
    tupleElems: Object.freeze([...elems]),
  });
}

export function makeRecordDesc(fields: FieldDescriptor[]): TypeDescriptor {
  const frozenFields = Object.freeze(fields.map((f) => Object.freeze({ ...f })));
  return Object.freeze({
    name: `{ ${frozenFields.map((f) => `${f.name}: ${f.type.name}`).join(", ")} }`,
    module: "std::core",
    kind: "Record",
    typeArgs: Object.freeze([]),
    fields: frozenFields,
    variants: Object.freeze([]),
    constructors: Object.freeze([]),
  });
}

export function makeUnionDesc(members: TypeDescriptor[]): TypeDescriptor {
  return Object.freeze({
    name: members.map((m) => m.name).join(" | "),
    module: "std::core",
    kind: "Union",
    typeArgs: Object.freeze([]),
    fields: Object.freeze([]),
    variants: Object.freeze([]),
    constructors: Object.freeze([]),
    unionMembers: Object.freeze([...members]),
  });
}

export function createPendingDesc(moduleName: string, name: string, kind: TypeKind): TypeDescriptor {
  return {
    name,
    module: moduleName,
    kind,
    typeArgs: [],
    fields: [],
    variants: [],
    constructors: [],
  };
}

export function finalizeStructDesc(
  target: TypeDescriptor,
  fields: FieldDescriptor[],
  typeArgs: TypeDescriptor[] = []
): TypeDescriptor {
  const built = makeStructDesc(target.module, target.name, fields, typeArgs);
  Object.assign(target as unknown as Record<string, unknown>, built);
  return Object.freeze(target);
}

export function finalizeEnumDesc(
  target: TypeDescriptor,
  variants: VariantDescriptor[],
  typeArgs: TypeDescriptor[] = []
): TypeDescriptor {
  const built = makeEnumDesc(target.module, target.name, variants, typeArgs);
  Object.assign(target as unknown as Record<string, unknown>, built);
  return Object.freeze(target);
}

export function makeStructDesc(
  moduleName: string,
  name: string,
  fields: FieldDescriptor[],
  typeArgs: TypeDescriptor[] = []
): TypeDescriptor {
  const frozenFields = Object.freeze(fields.map((f) => Object.freeze({ ...f })));
  const ctorRef: { desc?: TypeDescriptor } = {};
  const ctor: ConstructorDescriptor = Object.freeze({
    name,
    params: Object.freeze(frozenFields.map((f) => Object.freeze({ name: f.name, type: f.type }))),
    construct(args: unknown[]) {
      if (args.length !== frozenFields.length) {
        return Err({
          code: "ArityMismatch",
          message: `Constructor '${name}' expects ${frozenFields.length} argument(s), got ${args.length}`,
        });
      }
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < frozenFields.length; i++) {
        const f = frozenFields[i];
        if (!splRuntimeMatches(args[i], f.type)) {
          return Err({
            code: "TypeMismatch",
            message: `Argument '${f.name}' of '${name}' expects '${f.type.name}', got '${splMeta(args[i]).name}'`,
          });
        }
        obj[f.name] = args[i];
      }
      return Ok(attachMeta(obj, ctorRef.desc!));
    },
  });

  const desc: TypeDescriptor = Object.freeze({
    name: typeArgs.length > 0 ? `${name}[${typeArgs.map((t) => t.name).join(", ")}]` : name,
    module: moduleName,
    kind: "Struct",
    typeArgs: Object.freeze([...typeArgs]),
    fields: frozenFields,
    variants: Object.freeze([]),
    constructors: Object.freeze([ctor]),
  });
  ctorRef.desc = desc;
  return desc;
}

export function makeEnumDesc(
  moduleName: string,
  name: string,
  variants: VariantDescriptor[],
  typeArgs: TypeDescriptor[] = []
): TypeDescriptor {
  const frozenVariants = Object.freeze(variants.map((v) => Object.freeze({ ...v })));
  const descRef: { desc?: TypeDescriptor } = {};

  const constructors: ConstructorDescriptor[] = frozenVariants.map((v) => {
    const params =
      v.payloadKind === "unit"
        ? []
        : v.payloadKind === "tuple"
          ? (v.tupleTypes ?? []).map((t, i) => Object.freeze({ name: `_${i}`, type: t }))
          : (v.fields ?? []).map((f) => Object.freeze({ name: f.name, type: f.type }));

    return Object.freeze({
      name: `${name}::${v.name}`,
      params: Object.freeze(params),
      construct(args: unknown[]) {
        if (args.length !== params.length) {
          return Err({
            code: "ArityMismatch",
            message: `Constructor '${name}::${v.name}' expects ${params.length} argument(s), got ${args.length}`,
          });
        }
        for (let i = 0; i < params.length; i++) {
          if (!splRuntimeMatches(args[i], params[i].type)) {
            return Err({
              code: "TypeMismatch",
              message: `Argument '${params[i].name}' of '${name}::${v.name}' expects '${params[i].type.name}', got '${splMeta(args[i]).name}'`,
            });
          }
        }
        if (v.payloadKind === "unit") {
          return Ok(splEnumUnit(descRef.desc!, name, v.name));
        }
        if (v.payloadKind === "tuple") {
          return Ok(splEnumTuple(descRef.desc!, name, v.name, args));
        }
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < params.length; i++) {
          obj[params[i].name] = args[i];
        }
        return Ok(splEnumStruct(descRef.desc!, name, v.name, obj));
      },
    });
  });

  const desc: TypeDescriptor = Object.freeze({
    name: typeArgs.length > 0 ? `${name}[${typeArgs.map((t) => t.name).join(", ")}]` : name,
    module: moduleName,
    kind: "Enum",
    typeArgs: Object.freeze([...typeArgs]),
    fields: Object.freeze([]),
    variants: frozenVariants,
    constructors: Object.freeze(constructors),
  });
  descRef.desc = desc;
  return desc;
}

export function splMeta(val: unknown): TypeDescriptor {
  if (val === null) return DESC_NULL;
  switch (typeof val) {
    case "number":
      return DESC_NUMBER;
    case "string":
      return DESC_STRING;
    case "boolean":
      return DESC_BOOLEAN;
    case "bigint":
      return DESC_BIGINT;
    case "symbol":
      return DESC_SYMBOL;
    case "function":
      return DESC_FUNCTION;
    case "object": {
      const m = (val as Record<symbol, unknown>)[SPL_META] as TypeDescriptor | undefined;
      if (m) return m;
      if (Array.isArray(val)) return makeArrayDesc(DESC_OBJECT);
      const keys = Object.keys(val as Record<string, unknown>);
      return makeRecordDesc(keys.map((k) => ({ name: k, type: splMeta((val as Record<string, unknown>)[k]), mutable: true })));
    }
    default:
      throw new SplTrap("InternalInvariant", `Unexpected JS value of type '${typeof val}' inside SPL core`);
  }
}

export function splTypeName(val: unknown): string {
  return splMeta(val).name;
}

export function splRuntimeMatches(val: unknown, desc: TypeDescriptor): boolean {
  if (desc === DESC_OBJECT || desc.name === "Object" || desc.kind === "JsValue") return true;
  if (desc === DESC_NEVER || desc.name === "Never") return false;
  if (desc.kind === "Primitive") {
    switch (desc.name) {
      case "number":
        return typeof val === "number" && Number.isFinite(val);
      case "string":
        return typeof val === "string";
      case "boolean":
        return typeof val === "boolean";
      case "bigint":
        return typeof val === "bigint";
      case "symbol":
        return typeof val === "symbol";
      case "Null":
        return val === null;
    }
  }
  if (desc.kind === "Interface") {
    if (desc.name === "Primitive") {
      return val === null || typeof val === "number" || typeof val === "string" || typeof val === "boolean" || typeof val === "bigint" || typeof val === "symbol";
    }
    if (desc.name === "Numeric") {
      return (typeof val === "number" && Number.isFinite(val)) || typeof val === "bigint";
    }
    if (desc.name === "Callable") return typeof val === "function";
    if (desc.name === "Composite") return typeof val === "object" && val !== null;
    return true;
  }
  if (desc.kind === "Union" && desc.unionMembers) {
    return desc.unionMembers.some((m) => splRuntimeMatches(val, m));
  }
  if (desc.kind === "Function") return typeof val === "function";
  if (typeof val !== "object" || val === null) return false;
  const valMeta = (val as Record<symbol, unknown>)[SPL_META] as TypeDescriptor | undefined;
  if (desc.kind === "Array") {
    if (!Array.isArray(val)) return false;
    const elemDesc = desc.elem ?? DESC_OBJECT;
    return val.every((item) => splRuntimeMatches(item, elemDesc));
  }
  if (desc.kind === "Tuple" && desc.tupleElems) {
    if (!Array.isArray(val) || val.length !== desc.tupleElems.length) return false;
    return desc.tupleElems.every((t, i) => splRuntimeMatches(val[i], t));
  }
  if (desc.kind === "Struct") {
    if (valMeta && valMeta.kind === "Struct" && valMeta.name.split("[")[0] === desc.name.split("[")[0]) {
      return desc.fields.every((f) => f.name in (val as object) && splRuntimeMatches((val as Record<string, unknown>)[f.name], f.type));
    }
    return false;
  }
  if (desc.kind === "Enum") {
    const eName = (val as Record<symbol, unknown>)[SPL_ENUM_NAME];
    if (eName !== desc.name.split("[")[0]) return false;
    return true;
  }
  if (desc.kind === "Record") {
    const rec = val as Record<string, unknown>;
    return desc.fields.every((f) => Object.prototype.hasOwnProperty.call(rec, f.name) && splRuntimeMatches(rec[f.name], f.type));
  }
  if (desc.kind === "JsRef") {
    return val instanceof JsRef;
  }
  return false;
}

// ============================================================================
// 3. Built-in ADTs: Option[T], Result[T, E], Ordering (SPEC §2.2, §3.3, §6)
// ============================================================================

export interface SplEnumValue {
  readonly [SPL_ENUM_NAME]: string;
  readonly [SPL_ENUM_TAG]: string;
  readonly _values?: readonly unknown[];
  readonly _fields?: Readonly<Record<string, unknown>>;
}

export function splEnumUnit(desc: TypeDescriptor, enumName: string, tag: string): SplEnumValue {
  const obj: Record<PropertyKey, unknown> = {};
  Object.defineProperty(obj, SPL_ENUM_NAME, { value: enumName, enumerable: false });
  Object.defineProperty(obj, SPL_ENUM_TAG, { value: tag, enumerable: false });
  attachMeta(obj, desc);
  return Object.freeze(obj) as unknown as SplEnumValue;
}

export function splEnumTuple(desc: TypeDescriptor, enumName: string, tag: string, values: unknown[]): SplEnumValue {
  const obj: Record<PropertyKey, unknown> = { _values: Object.freeze([...values]) };
  Object.defineProperty(obj, SPL_ENUM_NAME, { value: enumName, enumerable: false });
  Object.defineProperty(obj, SPL_ENUM_TAG, { value: tag, enumerable: false });
  attachMeta(obj, desc);
  return Object.freeze(obj) as unknown as SplEnumValue;
}

export function splEnumStruct(
  desc: TypeDescriptor,
  enumName: string,
  tag: string,
  fields: Record<string, unknown>
): SplEnumValue {
  const obj: Record<PropertyKey, unknown> = { _fields: Object.freeze({ ...fields }) };
  Object.defineProperty(obj, SPL_ENUM_NAME, { value: enumName, enumerable: false });
  Object.defineProperty(obj, SPL_ENUM_TAG, { value: tag, enumerable: false });
  attachMeta(obj, desc);
  return Object.freeze(obj) as unknown as SplEnumValue;
}

export const DESC_OPTION = (t: TypeDescriptor = DESC_OBJECT): TypeDescriptor =>
  makeEnumDesc(
    "std::core",
    "Option",
    [
      { name: "Some", payloadKind: "tuple", tupleTypes: [t] },
      { name: "None", payloadKind: "unit" },
    ],
    [t]
  );

export const DESC_RESULT = (t: TypeDescriptor = DESC_OBJECT, e: TypeDescriptor = DESC_OBJECT): TypeDescriptor =>
  makeEnumDesc(
    "std::core",
    "Result",
    [
      { name: "Ok", payloadKind: "tuple", tupleTypes: [t] },
      { name: "Err", payloadKind: "tuple", tupleTypes: [e] },
    ],
    [t, e]
  );

export const DESC_ORDERING = makeEnumDesc("std::core", "Ordering", [
  { name: "Less", payloadKind: "unit" },
  { name: "Equal", payloadKind: "unit" },
  { name: "Greater", payloadKind: "unit" },
]);

export type SplOption<T> = SplEnumValue & { readonly __splOption?: T };
export type SplResult<T, E> = SplEnumValue & { readonly __splResult?: [T, E] };

const OPTION_DESC_DEFAULT = DESC_OPTION(DESC_OBJECT);
const RESULT_DESC_DEFAULT = DESC_RESULT(DESC_OBJECT, DESC_OBJECT);

export function Some<T>(value: T, elemDesc?: TypeDescriptor): SplOption<T> {
  return splEnumTuple(elemDesc ? DESC_OPTION(elemDesc) : OPTION_DESC_DEFAULT, "Option", "Some", [value]);
}

export const None: SplOption<never> = splEnumUnit(OPTION_DESC_DEFAULT, "Option", "None");

export function Ok<T, E = never>(value: T, okDesc?: TypeDescriptor, errDesc?: TypeDescriptor): SplResult<T, E> {
  const desc = okDesc || errDesc ? DESC_RESULT(okDesc ?? DESC_OBJECT, errDesc ?? DESC_OBJECT) : RESULT_DESC_DEFAULT;
  return splEnumTuple(desc, "Result", "Ok", [value]);
}

export function Err<E, T = never>(error: E, okDesc?: TypeDescriptor, errDesc?: TypeDescriptor): SplResult<T, E> {
  const desc = okDesc || errDesc ? DESC_RESULT(okDesc ?? DESC_OBJECT, errDesc ?? DESC_OBJECT) : RESULT_DESC_DEFAULT;
  return splEnumTuple(desc, "Result", "Err", [error]);
}

export const Ordering = Object.freeze({
  Less: splEnumUnit(DESC_ORDERING, "Ordering", "Less"),
  Equal: splEnumUnit(DESC_ORDERING, "Ordering", "Equal"),
  Greater: splEnumUnit(DESC_ORDERING, "Ordering", "Greater"),
});

export function isEnumTag(val: unknown, enumName: string, tag: string): boolean {
  if (typeof val !== "object" || val === null) return false;
  const r = val as Record<symbol, unknown>;
  return r[SPL_ENUM_NAME] === enumName && r[SPL_ENUM_TAG] === tag;
}

export function splTryProp(val: unknown): unknown {
  if (isEnumTag(val, "Option", "Some")) return (val as SplEnumValue)._values![0];
  if (isEnumTag(val, "Option", "None")) throw new SplEarlyReturn(None);
  if (isEnumTag(val, "Result", "Ok")) return (val as SplEnumValue)._values![0];
  if (isEnumTag(val, "Result", "Err")) throw new SplEarlyReturn(val);
  throw new SplTrap("InternalInvariant", `'?' operator expects Option or Result, got '${splTypeName(val)}'`);
}

// ============================================================================
// 4. Finite Number Arithmetic & Checked Ops (SPEC §2.2, §6)
// ============================================================================

export function splNormNum(n: number, op = "arithmetic"): number {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new SplTrap("NonFiniteNumber", `Non-finite number produced by ${op}`);
  }
  return n === 0 ? 0 : n;
}

export function splAdd(a: unknown, b: unknown, dict?: { add?: (x: unknown, y: unknown) => unknown }): unknown {
  if (dict?.add) return dict.add(a, b);
  if (typeof a === "number" && typeof b === "number") return splNormNum(a + b, "+");
  if (typeof a === "bigint" && typeof b === "bigint") return a + b;
  if (typeof a === "string" && typeof b === "string") return a + b;
  throw new SplTrap("InternalInvariant", `Cannot apply '+' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splSub(a: unknown, b: unknown, dict?: { sub?: (x: unknown, y: unknown) => unknown }): unknown {
  if (dict?.sub) return dict.sub(a, b);
  if (typeof a === "number" && typeof b === "number") return splNormNum(a - b, "-");
  if (typeof a === "bigint" && typeof b === "bigint") return a - b;
  throw new SplTrap("InternalInvariant", `Cannot apply '-' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splMul(a: unknown, b: unknown, dict?: { mul?: (x: unknown, y: unknown) => unknown }): unknown {
  if (dict?.mul) return dict.mul(a, b);
  if (typeof a === "number" && typeof b === "number") return splNormNum(a * b, "*");
  if (typeof a === "bigint" && typeof b === "bigint") return a * b;
  throw new SplTrap("InternalInvariant", `Cannot apply '*' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splDiv(a: unknown, b: unknown, dict?: { div?: (x: unknown, y: unknown) => unknown }): unknown {
  if (dict?.div) return dict.div(a, b);
  if (typeof a === "number" && typeof b === "number") {
    if (b === 0) throw new SplTrap("DivisionByZero", "Division by zero");
    return splNormNum(a / b, "/");
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    if (b === 0n) throw new SplTrap("DivisionByZero", "BigInt division by zero");
    return a / b;
  }
  throw new SplTrap("InternalInvariant", `Cannot apply '/' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splRem(a: unknown, b: unknown, dict?: { rem?: (x: unknown, y: unknown) => unknown }): unknown {
  if (dict?.rem) return dict.rem(a, b);
  if (typeof a === "number" && typeof b === "number") {
    if (b === 0) throw new SplTrap("DivisionByZero", "Remainder by zero");
    return splNormNum(a % b, "%");
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    if (b === 0n) throw new SplTrap("DivisionByZero", "BigInt remainder by zero");
    return a % b;
  }
  throw new SplTrap("InternalInvariant", `Cannot apply '%' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splPow(a: unknown, b: unknown, dict?: { pow?: (x: unknown, y: unknown) => unknown }): unknown {
  if (dict?.pow) return dict.pow(a, b);
  if (typeof a === "number" && typeof b === "number") return splNormNum(a ** b, "**");
  if (typeof a === "bigint" && typeof b === "bigint") {
    if (b < 0n) throw new SplTrap("NonFiniteNumber", "Negative exponent on bigint");
    return a ** b;
  }
  throw new SplTrap("InternalInvariant", `Cannot apply '**' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splNeg(a: unknown, dict?: { neg?: (x: unknown) => unknown }): unknown {
  if (dict?.neg) return dict.neg(a);
  if (typeof a === "number") return splNormNum(-a, "unary -");
  if (typeof a === "bigint") return -a;
  throw new SplTrap("InternalInvariant", `Cannot negate '${splTypeName(a)}'`);
}

export function splNot(a: unknown, dict?: { not?: (x: unknown) => unknown }): unknown {
  if (dict?.not) return dict.not(a);
  if (typeof a === "boolean") return !a;
  throw new SplTrap("InternalInvariant", `Cannot apply '!' to '${splTypeName(a)}'`);
}

export function splBitNot(a: unknown, dict?: { bit_not?: (x: unknown) => unknown }): unknown {
  if (dict?.bit_not) return dict.bit_not(a);
  if (typeof a === "number") return ~a;
  if (typeof a === "bigint") return ~a;
  throw new SplTrap("InternalInvariant", `Cannot apply '~' to '${splTypeName(a)}'`);
}

export function splBitOp(op: "&" | "|" | "^" | "<<" | ">>" | ">>>", a: unknown, b: unknown): unknown {
  if (typeof a === "number" && typeof b === "number") {
    switch (op) {
      case "&":
        return a & b;
      case "|":
        return a | b;
      case "^":
        return a ^ b;
      case "<<":
        return a << b;
      case ">>":
        return a >> b;
      case ">>>":
        return a >>> b;
    }
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    switch (op) {
      case "&":
        return a & b;
      case "|":
        return a | b;
      case "^":
        return a ^ b;
      case "<<":
        return a << b;
      case ">>":
        return a >> b;
      case ">>>":
        throw new SplTrap("InternalInvariant", "'>>>' is not defined on bigint");
    }
  }
  throw new SplTrap("InternalInvariant", `Cannot apply '${op}' to '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splEq(a: unknown, b: unknown, dict?: { eq?: (x: unknown, y: unknown) => boolean }): boolean {
  if (dict?.eq) return Boolean(dict.eq(a, b));
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a === "object" && typeof b === "object") {
    const ar = a as Record<PropertyKey, unknown>;
    const br = b as Record<PropertyKey, unknown>;
    if (ar[SPL_ENUM_NAME] && br[SPL_ENUM_NAME]) {
      if (ar[SPL_ENUM_NAME] !== br[SPL_ENUM_NAME] || ar[SPL_ENUM_TAG] !== br[SPL_ENUM_TAG]) return false;
      const av = ar._values as unknown[] | undefined;
      const bv = br._values as unknown[] | undefined;
      if (av && bv) return av.length === bv.length && av.every((x, i) => splEq(x, bv[i]));
      const af = ar._fields as Record<string, unknown> | undefined;
      const bf = br._fields as Record<string, unknown> | undefined;
      if (af && bf) {
        const ak = Object.keys(af);
        return ak.length === Object.keys(bf).length && ak.every((k) => splEq(af[k], bf[k]));
      }
      return true;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((x, i) => splEq(x, b[i]));
    }
    const ak = Object.keys(ar);
    const bk = Object.keys(br);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(br, k) && splEq(ar[k], br[k]));
  }
  return false;
}

export function splCmp(a: unknown, b: unknown, dict?: { cmp?: (x: unknown, y: unknown) => SplEnumValue }): SplEnumValue {
  if (dict?.cmp) return dict.cmp(a, b);
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? Ordering.Less : a > b ? Ordering.Greater : Ordering.Equal;
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? Ordering.Less : a > b ? Ordering.Greater : Ordering.Equal;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? Ordering.Less : a > b ? Ordering.Greater : Ordering.Equal;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? Ordering.Equal : !a && b ? Ordering.Less : Ordering.Greater;
  }
  throw new SplTrap("InternalInvariant", `Cannot compare '${splTypeName(a)}' and '${splTypeName(b)}'`);
}

export function splLt(a: unknown, b: unknown, dict?: { cmp?: (x: unknown, y: unknown) => SplEnumValue }): boolean {
  return isEnumTag(splCmp(a, b, dict), "Ordering", "Less");
}
export function splLte(a: unknown, b: unknown, dict?: { cmp?: (x: unknown, y: unknown) => SplEnumValue }): boolean {
  const c = splCmp(a, b, dict);
  return isEnumTag(c, "Ordering", "Less") || isEnumTag(c, "Ordering", "Equal");
}
export function splGt(a: unknown, b: unknown, dict?: { cmp?: (x: unknown, y: unknown) => SplEnumValue }): boolean {
  return isEnumTag(splCmp(a, b, dict), "Ordering", "Greater");
}
export function splGte(a: unknown, b: unknown, dict?: { cmp?: (x: unknown, y: unknown) => SplEnumValue }): boolean {
  const c = splCmp(a, b, dict);
  return isEnumTag(c, "Ordering", "Greater") || isEnumTag(c, "Ordering", "Equal");
}

export const checkedNum = {
  add(a: number, b: number): SplOption<number> {
    const r = a + b;
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
  sub(a: number, b: number): SplOption<number> {
    const r = a - b;
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
  mul(a: number, b: number): SplOption<number> {
    const r = a * b;
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
  div(a: number, b: number): SplOption<number> {
    if (b === 0) return None;
    const r = a / b;
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
  rem(a: number, b: number): SplOption<number> {
    if (b === 0) return None;
    const r = a % b;
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
  pow(a: number, b: number): SplOption<number> {
    const r = a ** b;
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
};

// ============================================================================
// 5. Safe Collections, Structs, Records & Indexing (SPEC §2.2, §6, §7.1)
// ============================================================================

export function splArray<T>(elemDesc: TypeDescriptor, items: T[]): T[] {
  return attachMeta([...items], makeArrayDesc(elemDesc));
}

export function splTuple<T extends unknown[]>(elemDescs: TypeDescriptor[], items: T): Readonly<T> {
  const arr = [...items] as T;
  attachMeta(arr, makeTupleDesc(elemDescs));
  return Object.freeze(arr);
}

export function splRecord<T extends Record<string, unknown>>(obj: T, desc?: TypeDescriptor): T {
  const fields: FieldDescriptor[] = Object.keys(obj).map((k) => ({
    name: k,
    type: splMeta(obj[k]),
    mutable: true,
  }));
  return attachMeta({ ...obj }, desc ?? makeRecordDesc(fields));
}

export function splStruct<T extends Record<string, unknown>>(desc: TypeDescriptor, obj: T): T {
  return attachMeta({ ...obj }, desc);
}

export function splIndexGet<T>(container: unknown, index: unknown): SplOption<T> {
  if (Array.isArray(container) && typeof index === "number") {
    if (!Number.isInteger(index) || index < 0 || index >= container.length) {
      return None;
    }
    const meta = splMeta(container);
    return Some(container[index] as T, meta.elem ?? DESC_OBJECT);
  }
  if (container instanceof SplMap) {
    return container.get(index) as SplOption<T>;
  }
  if (typeof container === "string" && typeof index === "number") {
    if (!Number.isInteger(index) || index < 0 || index >= container.length) return None;
    return Some(container[index] as unknown as T, DESC_STRING);
  }
  throw new SplTrap("InternalInvariant", `Cannot index '${splTypeName(container)}' with '${splTypeName(index)}'`);
}

export function splIndexSet(container: unknown, index: unknown, value: unknown): SplResult<null, { code: string; message: string }> {
  if (Array.isArray(container) && typeof index === "number") {
    if (!Number.isInteger(index) || index < 0 || index >= container.length) {
      return Err({
        code: "BoundsError",
        message: `Index ${index} out of bounds for Array of length ${container.length}`,
      });
    }
    container[index] = value;
    return Ok(null, DESC_NULL);
  }
  if (container instanceof SplMap) {
    container.set(index, value);
    return Ok(null, DESC_NULL);
  }
  return Err({
    code: "InvalidTarget",
    message: `Cannot assign index on '${splTypeName(container)}'`,
  });
}

export function splIndexSetTrap(container: unknown, index: unknown, value: unknown): void {
  const res = splIndexSet(container, index, value);
  if (isEnumTag(res, "Result", "Err")) {
    const err = res._values![0] as { message: string };
    throw new SplTrap("IndexOutOfBounds", err.message);
  }
}

export class SplMap<K, V> {
  private readonly inner = new Map<K, V>();
  constructor(private readonly keyDesc: TypeDescriptor = DESC_OBJECT, private readonly valDesc: TypeDescriptor = DESC_OBJECT) {
    attachMeta(this, Object.freeze({
      name: `Map[${keyDesc.name}, ${valDesc.name}]`,
      module: "std::map",
      kind: "Struct",
      typeArgs: Object.freeze([keyDesc, valDesc]),
      fields: Object.freeze([]),
      variants: Object.freeze([]),
      constructors: Object.freeze([]),
    }));
  }
  get(key: K): SplOption<V> {
    return this.inner.has(key) ? Some(this.inner.get(key)!, this.valDesc) : None;
  }
  set(key: K, value: V): null {
    this.inner.set(key, value);
    return null;
  }
  has(key: K): boolean {
    return this.inner.has(key);
  }
  delete(key: K): boolean {
    return this.inner.delete(key);
  }
  len(): number {
    return this.inner.size;
  }
  keys(): K[] {
    return splArray(this.keyDesc, Array.from(this.inner.keys()));
  }
  values(): V[] {
    return splArray(this.valDesc, Array.from(this.inner.values()));
  }
  iter(): () => SplOption<Readonly<[K, V]>> {
    const it = this.inner.entries();
    const elemDesc = makeTupleDesc([this.keyDesc, this.valDesc]);
    return () => {
      const next = it.next();
      if (next.done) return None;
      return Some(splTuple<[K, V]>([this.keyDesc, this.valDesc], [next.value[0], next.value[1]]), elemDesc);
    };
  }
}

export class SplSet<T> {
  private readonly inner = new Set<T>();
  constructor(private readonly elemDesc: TypeDescriptor = DESC_OBJECT) {
    attachMeta(this, Object.freeze({
      name: `Set[${elemDesc.name}]`,
      module: "std::set",
      kind: "Struct",
      typeArgs: Object.freeze([elemDesc]),
      fields: Object.freeze([]),
      variants: Object.freeze([]),
      constructors: Object.freeze([]),
    }));
  }
  add(val: T): null {
    this.inner.add(val);
    return null;
  }
  has(val: T): boolean {
    return this.inner.has(val);
  }
  delete(val: T): boolean {
    return this.inner.delete(val);
  }
  len(): number {
    return this.inner.size;
  }
  to_array(): T[] {
    return splArray(this.elemDesc, Array.from(this.inner.values()));
  }
  iter(): () => SplOption<T> {
    const it = this.inner.values();
    return () => {
      const next = it.next();
      return next.done ? None : Some(next.value, this.elemDesc);
    };
  }
}

export const DESC_RANGE: TypeDescriptor = makeStructDesc("std::core", "Range", [
  { name: "start", type: DESC_NUMBER, mutable: false },
  { name: "end", type: DESC_NUMBER, mutable: false },
  { name: "step", type: DESC_NUMBER, mutable: false },
]);

export class SplRange {
  public readonly start: number;
  public readonly end: number;
  public readonly step: number;
  constructor(start: number, end: number, step: number) {
    this.start = splNormNum(start, "range.start");
    this.end = splNormNum(end, "range.end");
    this.step = splNormNum(step, "range.step");
    if (this.step === 0) {
      throw new SplTrap("Panic", "range() step cannot be 0");
    }
    attachMeta(this, DESC_RANGE);
    Object.freeze(this);
  }
  len(): number {
    if (this.step > 0) {
      if (this.start >= this.end) return 0;
      let n = Math.ceil((this.end - this.start) / this.step);
      while (n > 0 && !(this.start + this.step * (n - 1) < this.end)) n--;
      while (this.start + this.step * n < this.end) n++;
      return splNormNum(n, "range.len");
    }
    if (this.start <= this.end) return 0;
    let n = Math.ceil((this.start - this.end) / (-this.step));
    while (n > 0 && !(this.start + this.step * (n - 1) > this.end)) n--;
    while (this.start + this.step * n > this.end) n++;
    return splNormNum(n, "range.len");
  }
  iter(): () => SplOption<number> {
    let k = 0;
    const { start, end, step } = this;
    return () => {
      const cur = splNormNum(start + step * k, "range.next");
      if (step > 0 ? cur < end : cur > end) {
        k += 1;
        return Some(cur, DESC_NUMBER);
      }
      return None;
    };
  }
}

export function splRange(a: number, b?: number, c?: number): SplRange {
  if (b === undefined) return new SplRange(0, a, 1);
  if (c === undefined) return new SplRange(a, b, 1);
  return new SplRange(a, b, c);
}

export function splIter(
  iterable: unknown,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): () => SplOption<unknown> {
  if (Array.isArray(iterable)) {
    const meta = splMeta(iterable);
    const elemDesc = meta.elem ?? DESC_OBJECT;
    let i = 0;
    return () => {
      if (i >= iterable.length) return None;
      const v = iterable[i++];
      return Some(v, elemDesc);
    };
  }
  if (iterable instanceof SplRange) return iterable.iter();
  if (iterable instanceof SplSet) return iterable.iter();
  if (iterable instanceof SplMap) return iterable.iter();
  if (typeof iterable === "string") {
    let i = 0;
    return () => {
      if (i >= iterable.length) return None;
      return Some(iterable[i++], DESC_STRING);
    };
  }
  if (traitDispatch) {
    return traitDispatch(iterable);
  }
  throw new SplTrap("InternalInvariant", `Value of type '${splTypeName(iterable)}' is not Iterable`);
}

export function splToArray(
  iterable: unknown,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): unknown[] {
  const next = splIter(iterable, traitDispatch);
  const out: unknown[] = [];
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    out.push(step._values![0]);
  }
  return splArray(DESC_OBJECT, out);
}

export function splMapSync(
  iterable: unknown,
  fn: (el: unknown) => unknown,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): unknown[] {
  const next = splIter(iterable, traitDispatch);
  const out: unknown[] = [];
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    out.push(fn(step._values![0]));
  }
  return splArray(DESC_OBJECT, out);
}

export async function splMapAsync(
  iterable: unknown,
  fn: (el: unknown) => Promise<unknown> | unknown,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): Promise<unknown[]> {
  const next = splIter(iterable, traitDispatch);
  const out: unknown[] = [];
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    out.push(await fn(step._values![0]));
  }
  return splArray(DESC_OBJECT, out);
}

export function splFilterSync(
  iterable: unknown,
  fn: (el: unknown) => boolean,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): unknown[] {
  const next = splIter(iterable, traitDispatch);
  const out: unknown[] = [];
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    const el = step._values![0];
    if (fn(el)) out.push(el);
  }
  return splArray(DESC_OBJECT, out);
}

export async function splFilterAsync(
  iterable: unknown,
  fn: (el: unknown) => Promise<boolean> | boolean,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): Promise<unknown[]> {
  const next = splIter(iterable, traitDispatch);
  const out: unknown[] = [];
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    const el = step._values![0];
    if (await fn(el)) out.push(el);
  }
  return splArray(DESC_OBJECT, out);
}

export function splReduceSync(
  iterable: unknown,
  init: unknown,
  fn: (acc: unknown, el: unknown) => unknown,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): unknown {
  const next = splIter(iterable, traitDispatch);
  let acc = init;
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    acc = fn(acc, step._values![0]);
  }
  return acc;
}

export async function splReduceAsync(
  iterable: unknown,
  init: unknown,
  fn: (acc: unknown, el: unknown) => Promise<unknown> | unknown,
  traitDispatch?: (target: unknown) => () => SplOption<unknown>
): Promise<unknown> {
  const next = splIter(iterable, traitDispatch);
  let acc = init;
  while (true) {
    const step = next();
    if (!isEnumTag(step, "Option", "Some")) break;
    acc = await fn(acc, step._values![0]);
  }
  return acc;
}

// ============================================================================
// 6. Conversions: From / To / TryFrom / TryTo & Object Methods (SPEC §3.2)
// ============================================================================

export function splToString(val: unknown): string {
  if (val === null) return "null";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (typeof val === "bigint") return `${val}n`;
  if (typeof val === "symbol") return val.toString();
  if (typeof val === "function") return `[Function ${val.name || "anonymous"}]`;
  if (typeof val === "object") {
    const r = val as Record<PropertyKey, unknown>;
    if (r[SPL_ENUM_NAME]) {
      const name = `${String(r[SPL_ENUM_NAME])}::${String(r[SPL_ENUM_TAG])}`;
      if (r._values) return `${name}(${(r._values as unknown[]).map(splToString).join(", ")})`;
      if (r._fields) {
        const fs = Object.entries(r._fields as Record<string, unknown>)
          .map(([k, v]) => `${k}: ${splToString(v)}`)
          .join(", ");
        return `${name} { ${fs} }`;
      }
      return name;
    }
    if (val instanceof SplRange) return `Range(${val.start}, ${val.end}, ${val.step})`;
    if (Array.isArray(val)) return `[${val.map(splToString).join(", ")}]`;
    const meta = splMeta(val);
    const fs = Object.entries(val as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${splToString(v)}`)
      .join(", ");
    return meta.kind === "Struct" ? `${meta.name} { ${fs} }` : `{ ${fs} }`;
  }
  return String(val);
}

export function splFrom(targetDesc: TypeDescriptor, val: unknown): unknown {
  if (targetDesc === DESC_STRING || targetDesc.name === "string") {
    return splToString(val);
  }
  if (splRuntimeMatches(val, targetDesc)) return val;
  throw new SplTrap("InternalInvariant", `No infallible From conversion from '${splTypeName(val)}' to '${targetDesc.name}'`);
}

export function splTryFrom(targetDesc: TypeDescriptor, val: unknown): SplResult<unknown, { code: string; message: string }> {
  if (targetDesc === DESC_NUMBER || targetDesc.name === "number") {
    if (typeof val === "number") {
      return Number.isFinite(val) ? Ok(val === 0 ? 0 : val, DESC_NUMBER) : Err({ code: "NonFinite", message: "Non-finite number" });
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return Err({ code: "ParseError", message: "Cannot parse empty string as number" });
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return Err({ code: "ParseError", message: `Cannot parse '${val}' as finite number` });
      return Ok(n === 0 ? 0 : n, DESC_NUMBER);
    }
    if (typeof val === "bigint") {
      const n = Number(val);
      if (!Number.isFinite(n) || BigInt(Math.trunc(n)) !== val) {
        return Err({ code: "PrecisionLoss", message: `BigInt ${val}n cannot be represented exactly as finite number` });
      }
      return Ok(n === 0 ? 0 : n, DESC_NUMBER);
    }
  }
  if (targetDesc === DESC_BIGINT || targetDesc.name === "bigint") {
    if (typeof val === "bigint") return Ok(val, DESC_BIGINT);
    if (typeof val === "number") {
      if (!Number.isInteger(val)) {
        return Err({ code: "NotAnInteger", message: `Number ${val} is not an integer and cannot convert to bigint` });
      }
      return Ok(BigInt(val), DESC_BIGINT);
    }
    if (typeof val === "string") {
      try {
        return Ok(BigInt(val.trim()), DESC_BIGINT);
      } catch {
        return Err({ code: "ParseError", message: `Cannot parse '${val}' as bigint` });
      }
    }
  }
  if (targetDesc === DESC_STRING || targetDesc.name === "string") {
    return Ok(splToString(val), DESC_STRING);
  }
  if (splRuntimeMatches(val, targetDesc)) {
    return Ok(val, targetDesc);
  }
  return Err({
    code: "ConversionFailed",
    message: `Cannot convert '${splTypeName(val)}' to '${targetDesc.name}'`,
  });
}

// ============================================================================
// 7. Cycle-Safe FFI Boundary: FromJs, ToJs, JsRef, Export Wrappers (SPEC §8.1)
// ============================================================================

export class JsRef<T = unknown> {
  constructor(public readonly raw: T, desc?: TypeDescriptor) {
    attachMeta(this, desc ?? Object.freeze({
      name: "JsRef",
      module: "std::ffi",
      kind: "JsRef",
      typeArgs: Object.freeze([]),
      fields: Object.freeze([]),
      variants: Object.freeze([]),
      constructors: Object.freeze([]),
    }));
  }
}

interface FromJsWorkItem {
  target: Record<string, unknown> | unknown[];
  key: string | number;
  raw: unknown;
  desc: TypeDescriptor;
  path: string;
}

/**
 * Iterative, memoized, cycle-safe runtime-validating FromJs (SPEC §8.1).
 * Clones mutable containers so external JS mutations cannot corrupt SPL values.
 */
export function splFromJs<T>(desc: TypeDescriptor, raw: unknown): SplResult<T, { code: string; message: string; path: string }> {
  const visited = new Map<object, unknown>();
  const worklist: FromJsWorkItem[] = [];

  const convertRoot = (val: unknown, d: TypeDescriptor, p: string): { ok: true; value: unknown } | { ok: false; err: { code: string; message: string; path: string } } => {
    if (d.kind === "JsValue") return { ok: true, value: val };
    if (d.kind === "JsRef") return { ok: true, value: val instanceof JsRef ? val : new JsRef(val, d) };

    // Option[T] <-> JS T | undefined boundary mapping (RUNTIME.md §5.1)
    if (d.kind === "Enum" && d.name.split("[")[0] === "Option") {
      const innerDesc = d.typeArgs[0] ?? DESC_OBJECT;
      if (val === undefined) {
        return { ok: true, value: None };
      }
      if (typeof val === "object" && val !== null) {
        const vr = val as Record<PropertyKey, unknown>;
        if (vr[SPL_ENUM_NAME] === "Option") return { ok: true, value: val };
        if (vr.tag === "None") return { ok: true, value: None };
        if (vr.tag === "Some" && Array.isArray(vr.values) && vr.values.length === 1) {
          const inner = splFromJs(innerDesc, vr.values[0]);
          if (isEnumTag(inner, "Result", "Err")) return { ok: false, err: inner._values![0] as { code: string; message: string; path: string } };
          return { ok: true, value: Some(inner._values![0], innerDesc) };
        }
      }
      const inner = splFromJs(innerDesc, val);
      if (isEnumTag(inner, "Result", "Err")) return { ok: false, err: inner._values![0] as { code: string; message: string; path: string } };
      return { ok: true, value: Some(inner._values![0], innerDesc) };
    }

    if (val === undefined) {
      return { ok: false, err: { code: "UndefinedNotAllowed", message: `Expected '${d.name}', got JS undefined`, path: p } };
    }

    if (d === DESC_OBJECT || d.name === "Object") {
      if (val === null || typeof val === "string" || typeof val === "boolean" || typeof val === "bigint" || typeof val === "symbol") {
        return { ok: true, value: val };
      }
      if (typeof val === "number") {
        if (!Number.isFinite(val)) {
          return { ok: false, err: { code: "NonFiniteNumber", message: `Non-finite number '${val}' rejected at FFI boundary`, path: p } };
        }
        return { ok: true, value: val === 0 ? 0 : val };
      }
      if (typeof val === "object") {
        if (visited.has(val)) return { ok: true, value: visited.get(val)! };
        if (Array.isArray(val)) {
          const clone = splArray(DESC_OBJECT, new Array(val.length));
          visited.set(val, clone);
          for (let i = 0; i < val.length; i++) {
            worklist.push({ target: clone, key: i, raw: val[i], desc: DESC_OBJECT, path: `${p}[${i}]` });
          }
          return { ok: true, value: clone };
        }
        const clone: Record<string, unknown> = {};
        const keys = Object.keys(val as Record<string, unknown>);
        attachMeta(clone, makeRecordDesc(keys.map((k) => ({ name: k, type: DESC_OBJECT, mutable: true }))));
        visited.set(val, clone);
        for (const k of keys) {
          worklist.push({ target: clone, key: k, raw: (val as Record<string, unknown>)[k], desc: DESC_OBJECT, path: `${p}.${k}` });
        }
        return { ok: true, value: clone };
      }
      return { ok: false, err: { code: "UnsupportedJsType", message: `Cannot convert JS '${typeof val}' to Object`, path: p } };
    }

    if (d.kind === "Primitive") {
      switch (d.name) {
        case "number":
          if (typeof val !== "number") return { ok: false, err: { code: "TypeMismatch", message: `Expected number, got ${typeof val}`, path: p } };
          if (!Number.isFinite(val)) return { ok: false, err: { code: "NonFiniteNumber", message: `Non-finite number '${val}' rejected`, path: p } };
          return { ok: true, value: val === 0 ? 0 : val };
        case "string":
          if (typeof val !== "string") return { ok: false, err: { code: "TypeMismatch", message: `Expected string, got ${typeof val}`, path: p } };
          return { ok: true, value: val };
        case "boolean":
          if (typeof val !== "boolean") return { ok: false, err: { code: "TypeMismatch", message: `Expected boolean, got ${typeof val}`, path: p } };
          return { ok: true, value: val };
        case "bigint":
          if (typeof val !== "bigint") return { ok: false, err: { code: "TypeMismatch", message: `Expected bigint, got ${typeof val}`, path: p } };
          return { ok: true, value: val };
        case "symbol":
          if (typeof val !== "symbol") return { ok: false, err: { code: "TypeMismatch", message: `Expected symbol, got ${typeof val}`, path: p } };
          return { ok: true, value: val };
        case "Null":
          if (val !== null) return { ok: false, err: { code: "TypeMismatch", message: `Expected null, got ${typeof val}`, path: p } };
          return { ok: true, value: null };
      }
    }

    if (d.kind === "Union" && d.unionMembers) {
      for (const m of d.unionMembers) {
        const sub = splFromJs(m, val);
        if (isEnumTag(sub, "Result", "Ok")) {
          return { ok: true, value: sub._values![0] };
        }
      }
      return { ok: false, err: { code: "UnionMismatch", message: `Value does not match any member of '${d.name}'`, path: p } };
    }

    if (d.kind === "Array") {
      if (!Array.isArray(val)) {
        return { ok: false, err: { code: "TypeMismatch", message: `Expected Array, got ${val === null ? "null" : typeof val}`, path: p } };
      }
      if (visited.has(val)) return { ok: true, value: visited.get(val)! };
      const elemDesc = d.elem ?? DESC_OBJECT;
      const clone = splArray(elemDesc, new Array(val.length));
      visited.set(val, clone);
      for (let i = 0; i < val.length; i++) {
        worklist.push({ target: clone, key: i, raw: val[i], desc: elemDesc, path: `${p}[${i}]` });
      }
      return { ok: true, value: clone };
    }

    if (d.kind === "Tuple" && d.tupleElems) {
      if (!Array.isArray(val) || val.length !== d.tupleElems.length) {
        return { ok: false, err: { code: "TypeMismatch", message: `Expected tuple of length ${d.tupleElems.length}`, path: p } };
      }
      const elems: unknown[] = [];
      for (let i = 0; i < d.tupleElems.length; i++) {
        const r = splFromJs(d.tupleElems[i], val[i]);
        if (isEnumTag(r, "Result", "Err")) return { ok: false, err: r._values![0] as { code: string; message: string; path: string } };
        elems.push(r._values![0]);
      }
      return { ok: true, value: splTuple([...d.tupleElems], elems) };
    }

    if (d.kind === "Struct" || d.kind === "Record") {
      if (typeof val !== "object" || val === null || Array.isArray(val)) {
        return { ok: false, err: { code: "TypeMismatch", message: `Expected object for '${d.name}'`, path: p } };
      }
      if (visited.has(val)) return { ok: true, value: visited.get(val)! };
      const rawRec = val as Record<string, unknown>;
      const clone: Record<string, unknown> = {};
      attachMeta(clone, d);
      visited.set(val, clone);
      for (const f of d.fields) {
        if (!Object.prototype.hasOwnProperty.call(rawRec, f.name)) {
          return { ok: false, err: { code: "MissingField", message: `Missing required field '${f.name}' for '${d.name}'`, path: `${p}.${f.name}` } };
        }
        worklist.push({ target: clone, key: f.name, raw: rawRec[f.name], desc: f.type, path: `${p}.${f.name}` });
      }
      return { ok: true, value: clone };
    }

    if (d.kind === "Enum") {
      // Accept already-tagged SPL enum values or `{ tag, values/fields }` plain JS representations
      if (typeof val === "object" && val !== null) {
        const vr = val as Record<PropertyKey, unknown>;
        if (vr[SPL_ENUM_NAME] === d.name.split("[")[0]) {
          return { ok: true, value: val };
        }
        const tag = vr.tag;
        if (typeof tag === "string") {
          const variant = d.variants.find((v) => v.name === tag);
          if (variant) {
            if (variant.payloadKind === "unit") {
              return { ok: true, value: splEnumUnit(d, d.name.split("[")[0], tag) };
            }
            if (variant.payloadKind === "tuple" && Array.isArray(vr.values) && variant.tupleTypes) {
              if (vr.values.length !== variant.tupleTypes.length) {
                return { ok: false, err: { code: "ArityMismatch", message: `Variant '${tag}' arity mismatch`, path: p } };
              }
              const converted: unknown[] = [];
              for (let i = 0; i < variant.tupleTypes.length; i++) {
                const sub = splFromJs(variant.tupleTypes[i], vr.values[i]);
                if (isEnumTag(sub, "Result", "Err")) return { ok: false, err: sub._values![0] as { code: string; message: string; path: string } };
                converted.push(sub._values![0]);
              }
              return { ok: true, value: splEnumTuple(d, d.name.split("[")[0], tag, converted) };
            }
            if (variant.payloadKind === "struct" && typeof vr.fields === "object" && vr.fields !== null && variant.fields) {
              const fieldsObj: Record<string, unknown> = {};
              const rawFields = vr.fields as Record<string, unknown>;
              for (const f of variant.fields) {
                const sub = splFromJs(f.type, rawFields[f.name]);
                if (isEnumTag(sub, "Result", "Err")) return { ok: false, err: sub._values![0] as { code: string; message: string; path: string } };
                fieldsObj[f.name] = sub._values![0];
              }
              return { ok: true, value: splEnumStruct(d, d.name.split("[")[0], tag, fieldsObj) };
            }
          }
        }
      }
      return { ok: false, err: { code: "TypeMismatch", message: `Expected enum '${d.name}'`, path: p } };
    }

    if (d.kind === "Function") {
      if (typeof val !== "function") return { ok: false, err: { code: "TypeMismatch", message: "Expected function", path: p } };
      return { ok: true, value: val };
    }

    return { ok: false, err: { code: "UnsupportedDescriptor", message: `Unsupported FFI target '${d.name}'`, path: p } };
  };

  const root = convertRoot(raw, desc, "$");
  if (!root.ok) return Err(root.err);

  // Process iterative worklist (cycle-safe, zero recursion overflow)
  while (worklist.length > 0) {
    const item = worklist.pop()!;
    const conv = convertRoot(item.raw, item.desc, item.path);
    if (!conv.ok) return Err(conv.err);
    (item.target as Record<string | number, unknown>)[item.key] = conv.value;
  }

  return Ok(root.value as T, desc);
}

/**
 * Iterative, memoized, cycle-safe deep-cloning ToJs (SPEC §8.1).
 */
export function splToJs(val: unknown): unknown {
  const visited = new Map<object, unknown>();
  const worklist: Array<{ target: Record<string, unknown> | unknown[]; key: string | number; src: unknown }> = [];

  const convert = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (v instanceof JsRef) return v.raw;
    if (visited.has(v)) return visited.get(v)!;

    const r = v as Record<PropertyKey, unknown>;
    if (r[SPL_ENUM_NAME]) {
      const out: Record<string, unknown> = { tag: r[SPL_ENUM_TAG] };
      visited.set(v, out);
      if (r._values) {
        const arr = new Array((r._values as unknown[]).length);
        out.values = arr;
        (r._values as unknown[]).forEach((el, idx) => worklist.push({ target: arr, key: idx, src: el }));
      }
      if (r._fields) {
        const fobj: Record<string, unknown> = {};
        out.fields = fobj;
        for (const [k, fv] of Object.entries(r._fields as Record<string, unknown>)) {
          worklist.push({ target: fobj, key: k, src: fv });
        }
      }
      return out;
    }

    if (Array.isArray(v)) {
      const arr = new Array(v.length);
      visited.set(v, arr);
      for (let i = 0; i < v.length; i++) {
        worklist.push({ target: arr, key: i, src: v[i] });
      }
      return arr;
    }

    const obj: Record<string, unknown> = {};
    visited.set(v, obj);
    for (const [k, fv] of Object.entries(v as Record<string, unknown>)) {
      worklist.push({ target: obj, key: k, src: fv });
    }
    return obj;
  };

  const root = convert(val);
  while (worklist.length > 0) {
    const item = worklist.pop()!;
    (item.target as Record<string | number, unknown>)[item.key] = convert(item.src);
  }
  return root;
}

/**
 * Wraps an exported SPL `pub fn` so untrusted JS callers cannot violate SPL soundness (SPEC §8.1).
 */
export function splExportWrap(
  fnName: string,
  paramDescs: TypeDescriptor[],
  isAsync: boolean,
  impl: (...args: unknown[]) => unknown
): (...args: unknown[]) => unknown {
  if (isAsync) {
    return async (...rawArgs: unknown[]) => {
      if (rawArgs.length !== paramDescs.length) {
        throw new SplFfiError("ArityMismatch", `Function '${fnName}' expects ${paramDescs.length} argument(s), got ${rawArgs.length}`);
      }
      const checked: unknown[] = [];
      for (let i = 0; i < paramDescs.length; i++) {
        const res = splFromJs(paramDescs[i], rawArgs[i]);
        if (isEnumTag(res, "Result", "Err")) {
          const e = res._values![0] as { code: string; message: string; path: string };
          throw new SplFfiError(e.code, `Invalid argument #${i} to '${fnName}': ${e.message}`, e.path);
        }
        checked.push(res._values![0]);
      }
      const out = await impl(...checked);
      return splToJs(out);
    };
  }
  return (...rawArgs: unknown[]) => {
    if (rawArgs.length !== paramDescs.length) {
      throw new SplFfiError("ArityMismatch", `Function '${fnName}' expects ${paramDescs.length} argument(s), got ${rawArgs.length}`);
    }
    const checked: unknown[] = [];
    for (let i = 0; i < paramDescs.length; i++) {
      const res = splFromJs(paramDescs[i], rawArgs[i]);
      if (isEnumTag(res, "Result", "Err")) {
        const e = res._values![0] as { code: string; message: string; path: string };
        throw new SplFfiError(e.code, `Invalid argument #${i} to '${fnName}': ${e.message}`, e.path);
      }
      checked.push(res._values![0]);
    }
    return splToJs(impl(...checked));
  };
}

function splArgToJs(v: unknown): unknown {
  if (isEnumTag(v, "Option", "None")) return undefined;
  if (isEnumTag(v, "Option", "Some")) return splToJs((v as SplEnumValue)._values![0]);
  return splToJs(v);
}

export function splCallJs<T>(retDesc: TypeDescriptor, fn: (...args: unknown[]) => unknown, args: unknown[]): SplResult<T, { code: string; message: string }> {
  try {
    const raw = fn(...args.map(splArgToJs));
    const normalizedRaw = retDesc === DESC_NULL && raw === undefined ? null : raw;
    const converted = splFromJs<T>(retDesc, normalizedRaw);
    if (isEnumTag(converted, "Result", "Err")) {
      const e = converted._values![0] as { code: string; message: string; path: string };
      return Err({ code: e.code, message: `${e.message} (at ${e.path})` });
    }
    return converted as SplResult<T, { code: string; message: string }>;
  } catch (err) {
    return Err({ code: "JsException", message: err instanceof Error ? err.message : String(err) });
  }
}

export async function splCallJsAsync<T>(
  retDesc: TypeDescriptor,
  fn: (...args: unknown[]) => Promise<unknown>,
  args: unknown[]
): Promise<SplResult<T, { code: string; message: string }>> {
  try {
    const raw = await fn(...args.map(splArgToJs));
    const normalizedRaw = retDesc === DESC_NULL && raw === undefined ? null : raw;
    const converted = splFromJs<T>(retDesc, normalizedRaw);
    if (isEnumTag(converted, "Result", "Err")) {
      const e = converted._values![0] as { code: string; message: string; path: string };
      return Err({ code: e.code, message: `${e.message} (at ${e.path})` });
    }
    return converted as SplResult<T, { code: string; message: string }>;
  } catch (err) {
    return Err({ code: "JsException", message: err instanceof Error ? err.message : String(err) });
  }
}

// ============================================================================
// 8. Scoped Effect Context & Standard Shims (SPEC §5, §8.2)
// ============================================================================

export interface SplHttpHeader {
  name: string;
  value: string;
}

export interface SplHttpRequest {
  method: string;
  url: string;
  headers?: SplHttpHeader[];
  body?: SplOption<string> | string | null;
}

export interface SplHttpResponse {
  status: number;
  body: string;
  headers: SplHttpHeader[];
}

export interface SplEffectContext {
  fs?: {
    read_file(p: string): Promise<SplResult<string, { code: string; message: string }>>;
    write_file(p: string, content: string): Promise<SplResult<null, { code: string; message: string }>>;
    exists(p: string): Promise<boolean>;
  };
  net?: {
    fetch(url: string): Promise<SplResult<{ status: number; body: string }, { code: string; message: string }>>;
    request(req: SplHttpRequest): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    get(url: string, headers?: SplHttpHeader[]): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    post(url: string, headers: SplHttpHeader[], body: string): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    put(url: string, headers: SplHttpHeader[], body: string): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    patch(url: string, headers: SplHttpHeader[], body: string): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    delete(url: string, headers?: SplHttpHeader[]): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    head(url: string, headers?: SplHttpHeader[]): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    options(url: string, headers?: SplHttpHeader[]): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
    trace(url: string, headers?: SplHttpHeader[]): Promise<SplResult<SplHttpResponse, { code: string; message: string }>>;
  };
  proc?: {
    run(cmd: string, args: string[]): Promise<SplResult<{ code: number; stdout: string; stderr: string }, { code: string; message: string }>>;
  };
  env?: {
    get(key: string): SplOption<string>;
  };
  clock?: {
    now_ms(): number;
  };
  rand?: {
    next(): number;
  };
  io?: {
    println(msg: string): null;
  };
  ffi?: Record<string, (...args: unknown[]) => unknown>;
  ffi_async?: Record<string, (...args: unknown[]) => Promise<unknown>>;
  [customEffect: string]: unknown;
}

export function createDefaultFx(): SplEffectContext {
  return {
    fs: {
      async read_file(p: string) {
        try {
          const text = await fs.readFile(p, "utf8");
          return Ok(text, DESC_STRING);
        } catch (err) {
          return Err({ code: "FsError", message: err instanceof Error ? err.message : String(err) });
        }
      },
      async write_file(p: string, content: string) {
        try {
          await fs.writeFile(p, content, "utf8");
          return Ok(null, DESC_NULL);
        } catch (err) {
          return Err({ code: "FsError", message: err instanceof Error ? err.message : String(err) });
        }
      },
      async exists(p: string) {
        try {
          await fs.access(p);
          return true;
        } catch {
          return false;
        }
      },
    },
    net: (() => {
      const DESC_HDR = makeRecordDesc([
        { name: "name", type: DESC_STRING, mutable: true },
        { name: "value", type: DESC_STRING, mutable: true },
      ]);
      const doRequest = async (req: SplHttpRequest): Promise<SplResult<SplHttpResponse, { code: string; message: string }>> => {
        try {
          const method = String(req.method || "GET").toUpperCase();
          const hdrs = new Headers();
          if (Array.isArray(req.headers)) {
            for (const h of req.headers) {
              if (h && typeof h.name === "string" && typeof h.value === "string") {
                hdrs.append(h.name, h.value);
              }
            }
          }
          let rawBody: string | undefined;
          if (typeof req.body === "string") {
            rawBody = req.body;
          } else if (req.body && isEnumTag(req.body, "Option", "Some")) {
            rawBody = String((req.body as unknown as { _values: unknown[] })._values[0] ?? "");
          }
          if (method === "TRACE") {
            // Fetch API forbids TRACE per spec; use Node's http/https so `net.trace` works end-to-end.
            const parsed = new URL(req.url);
            const mod = parsed.protocol === "https:" ? https : http;
            const rawHdrs: Record<string, string> = {};
            hdrs.forEach((v, k) => {
              rawHdrs[k] = v;
            });
            const nodeRes = await new Promise<{ status: number; body: string; headers: SplHttpHeader[] }>((resolve, reject) => {
              const r = mod.request(parsed, { method: "TRACE", headers: rawHdrs }, (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => {
                  const respHeaders: SplHttpHeader[] = [];
                  for (const [k, v] of Object.entries(res.headers)) {
                    if (typeof v === "string") respHeaders.push(splRecord({ name: k, value: v }, DESC_HDR));
                    else if (Array.isArray(v)) {
                      for (const item of v) respHeaders.push(splRecord({ name: k, value: item }, DESC_HDR));
                    }
                  }
                  resolve({
                    status: splNormNum(res.statusCode ?? 0, "net.status"),
                    body: Buffer.concat(chunks).toString("utf8"),
                    headers: respHeaders,
                  });
                });
              });
              r.on("error", reject);
              r.end();
            });
            return Ok(
              splRecord({
                status: nodeRes.status,
                body: nodeRes.body,
                headers: splArray(DESC_HDR, nodeRes.headers),
              })
            );
          }

          const init: RequestInit = { method, headers: hdrs };
          if (rawBody !== undefined && method !== "GET" && method !== "HEAD") {
            init.body = rawBody;
          }
          const res = await fetch(req.url, init);
          const body = method === "HEAD" ? "" : await res.text();
          const respHeaders: SplHttpHeader[] = [];
          res.headers.forEach((value, name) => {
            respHeaders.push(splRecord({ name, value }, DESC_HDR));
          });
          return Ok(
            splRecord({
              status: splNormNum(res.status, "net.status"),
              body,
              headers: splArray(DESC_HDR, respHeaders),
            })
          );
        } catch (err) {
          return Err({ code: "NetError", message: err instanceof Error ? err.message : String(err) });
        }
      };

      return {
        async fetch(url: string) {
          try {
            const res = await fetch(url);
            const body = await res.text();
            return Ok(splRecord({ status: splNormNum(res.status, "net.status"), body }));
          } catch (err) {
            return Err({ code: "NetError", message: err instanceof Error ? err.message : String(err) });
          }
        },
        request: doRequest,
        get: (url: string, headers: SplHttpHeader[] = []) => doRequest({ method: "GET", url, headers }),
        post: (url: string, headers: SplHttpHeader[], body: string) => doRequest({ method: "POST", url, headers, body }),
        put: (url: string, headers: SplHttpHeader[], body: string) => doRequest({ method: "PUT", url, headers, body }),
        patch: (url: string, headers: SplHttpHeader[], body: string) => doRequest({ method: "PATCH", url, headers, body }),
        delete: (url: string, headers: SplHttpHeader[] = []) => doRequest({ method: "DELETE", url, headers }),
        head: (url: string, headers: SplHttpHeader[] = []) => doRequest({ method: "HEAD", url, headers }),
        options: (url: string, headers: SplHttpHeader[] = []) => doRequest({ method: "OPTIONS", url, headers }),
        trace: (url: string, headers: SplHttpHeader[] = []) => doRequest({ method: "TRACE", url, headers }),
      };
    })(),
    proc: {
      async run(cmd: string, args: string[]) {
        try {
          const { stdout, stderr } = await execFileAsync(cmd, args);
          return Ok(splRecord({ code: 0, stdout: String(stdout), stderr: String(stderr) }));
        } catch (err: unknown) {
          const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
          return Err({ code: "ProcError", message: e.message ?? String(err) });
        }
      },
    },
    env: {
      get(key: string) {
        const v = process.env[key];
        return v === undefined ? None : Some(v, DESC_STRING);
      },
    },
    clock: {
      now_ms() {
        return splNormNum(Date.now(), "clock.now_ms");
      },
    },
    rand: {
      next() {
        return splNormNum(Math.random(), "rand.next");
      },
    },
    io: {
      println(msg: string) {
        console.log(msg);
        return null;
      },
    },
    ffi: {},
    ffi_async: {},
  };
}

export function createDeniedTestFx(): SplEffectContext {
  const deny = (effectName: string) =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          return () => {
            throw new SplTrap(
              "UnmockedEffect",
              `Effect '${effectName}.${String(prop)}' is denied in tests unless mocked with 'with_effects'`
            );
          };
        },
      }
    );
  return {
    fs: deny("fs") as SplEffectContext["fs"],
    net: deny("net") as SplEffectContext["net"],
    proc: deny("proc") as SplEffectContext["proc"],
    env: deny("env") as SplEffectContext["env"],
    clock: deny("clock") as SplEffectContext["clock"],
    rand: deny("rand") as SplEffectContext["rand"],
    io: deny("io") as SplEffectContext["io"],
    ffi: deny("ffi") as SplEffectContext["ffi"],
    ffi_async: deny("ffi_async") as SplEffectContext["ffi_async"],
  };
}

export function splWithEffects<T>(
  baseFx: SplEffectContext,
  overrides: Partial<SplEffectContext>,
  body: (fx: SplEffectContext) => T
): T {
  const merged: SplEffectContext = { ...baseFx, ...overrides };
  return body(merged);
}

export function splRequireEffect<T>(fx: SplEffectContext | undefined, name: string): T {
  const handler = fx?.[name];
  if (!handler) {
    throw new SplTrap("UnmockedEffect", `Effect '${name}' has no handler in current effect context`);
  }
  return handler as T;
}

// ============================================================================
// 9. Standard Library Shims over JS Natives (SPEC §4, §8.2)
// ============================================================================

export const stdJson = {
  parse(text: string): SplResult<unknown, { code: string; message: string }> {
    try {
      const raw = JSON.parse(text);
      const res = splFromJs(DESC_OBJECT, raw);
      if (isEnumTag(res, "Result", "Err")) {
        const e = res._values![0] as { code: string; message: string; path: string };
        return Err({ code: e.code, message: e.message });
      }
      return res as SplResult<unknown, { code: string; message: string }>;
    } catch (err) {
      return Err({ code: "JsonParseError", message: err instanceof Error ? err.message : String(err) });
    }
  },
  stringify(val: unknown): SplResult<string, { code: string; message: string }> {
    try {
      return Ok(JSON.stringify(splToJs(val)), DESC_STRING);
    } catch (err) {
      return Err({ code: "JsonStringifyError", message: err instanceof Error ? err.message : String(err) });
    }
  },
};

export const stdMath = {
  abs(x: number): number {
    return splNormNum(Math.abs(x), "math.abs");
  },
  floor(x: number): number {
    return splNormNum(Math.floor(x), "math.floor");
  },
  ceil(x: number): number {
    return splNormNum(Math.ceil(x), "math.ceil");
  },
  round(x: number): number {
    return splNormNum(Math.round(x), "math.round");
  },
  sqrt(x: number): number {
    return splNormNum(Math.sqrt(x), "math.sqrt");
  },
  checked_sqrt(x: number): SplOption<number> {
    if (x < 0) return None;
    const r = Math.sqrt(x);
    return Number.isFinite(r) ? Some(r === 0 ? 0 : r, DESC_NUMBER) : None;
  },
  min(a: number, b: number): number {
    return splNormNum(Math.min(a, b), "math.min");
  },
  max(a: number, b: number): number {
    return splNormNum(Math.max(a, b), "math.max");
  },
};

export function splAssert(cond: boolean, msg = "Assertion failed"): null {
  if (!cond) throw new SplTrap("Panic", msg);
  return null;
}

export function splAssertEq(a: unknown, b: unknown, msg?: string): null {
  if (!splEq(a, b)) {
    throw new SplTrap("Panic", msg ?? `Assertion failed: expected ${splToString(a)} == ${splToString(b)}`);
  }
  return null;
}

export function splIsZero(x: number | bigint): boolean {
  return x === 0 || x === 0n;
}

export function splSign(x: number | bigint): number {
  if (typeof x === "bigint") return x < 0n ? -1 : x > 0n ? 1 : 0;
  return x < 0 ? -1 : x > 0 ? 1 : 0;
}

export function splAbs(x: number | bigint): number | bigint {
  if (typeof x === "bigint") return x < 0n ? -x : x;
  return splNormNum(Math.abs(x), "abs");
}
