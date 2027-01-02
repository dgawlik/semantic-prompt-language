// SPL v6 SMT-LIB2 Encoder & Sort/Term Builder (VERIFICATION_SPEC §6, §7, §10)
// Emits standard SMT-LIB2 v2.6 scripts accepted natively by Z3, cvc5, and the built-in solver.

import { CheckedProgram } from "./checker.js";
import { Ty } from "./types.js";
import { f64ToSmtFp } from "./smt_solver.js";

export const MAX_SAFE_INT = 9007199254740991n; // 2^53 - 1
export const MIN_SAFE_INT = -9007199254740991n; // -(2^53 - 1)
export const MAX_ARRAY_LEN = 4294967295n; // 2^32 - 1

export type NumberMode = "safe_int" | "qf_fp";

export function smtEscapeString(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

export function smtIntLit(n: bigint): string {
  return n < 0n ? `(- ${-n})` : `${n}`;
}

export function smtSanitizeIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

export function smtFpLit(val: number): string {
  return f64ToSmtFp(val);
}

export interface SmtDatatypeSpec {
  name: string;
  ctors: Array<{ name: string; fields: Array<{ name: string; sort: string }> }>;
}

export class SmtScriptBuilder {
  private readonly datatypes = new Map<string, SmtDatatypeSpec>();
  private readonly decls: string[] = [];
  private readonly declaredNames = new Set<string>();
  private readonly axioms: string[] = [];
  private readonly assertions: string[] = [];
  private readonly querySymbols: string[] = [];
  private readonly querySet = new Set<string>();
  private usesFp = false;
  private usesTdiv = false;
  private freshCounter = 0;

  constructor(public readonly checked: CheckedProgram, public readonly numberMode: NumberMode) {
    if (numberMode === "qf_fp") this.usesFp = true;
  }

  fresh(prefix: string): string {
    return `__${smtSanitizeIdent(prefix)}_${++this.freshCounter}`;
  }

  markUsesFp(): void {
    this.usesFp = true;
  }

  markUsesTdiv(): void {
    this.usesTdiv = true;
  }

  declareConst(name: string, sort: string, trackModel = false): string {
    if (!this.declaredNames.has(name)) {
      this.declaredNames.add(name);
      this.decls.push(`(declare-const ${name} ${sort})`);
    }
    if (trackModel && !this.querySet.has(name)) {
      this.querySet.add(name);
      this.querySymbols.push(name);
    }
    return name;
  }

  declareFun(name: string, argSorts: string[], retSort: string): string {
    if (!this.declaredNames.has(name)) {
      this.declaredNames.add(name);
      this.decls.push(`(declare-fun ${name} (${argSorts.join(" ")}) ${retSort})`);
    }
    return name;
  }

  addQuerySymbol(name: string): void {
    if (!this.querySet.has(name)) {
      this.querySet.add(name);
      this.querySymbols.push(name);
    }
  }

  addAxiom(expr: string): void {
    if (expr !== "true") this.axioms.push(expr);
  }

  addAssertion(expr: string): void {
    if (expr !== "true") this.assertions.push(expr);
  }

  getQuerySymbols(): string[] {
    return [...this.querySymbols];
  }

  /**
   * Map an SPL `Ty` into an SMT-LIB2 sort string, registering algebraic datatypes on demand.
   */
  sortForTy(ty: Ty | undefined): string {
    if (!ty) return "Int";
    const r = this.checked.solver.resolvePositive(ty);
    switch (r.kind) {
      case "prim":
        switch (r.name) {
          case "bigint":
            return "Int";
          case "number":
            if (this.numberMode === "qf_fp") {
              this.usesFp = true;
              return "(_ FloatingPoint 11 53)";
            }
            return "Int";
          case "boolean":
            return "Bool";
          case "string":
            return "String";
          case "Null":
            return "Int";
          default:
            return "Int";
        }
      case "tuple": {
        const elemSorts = r.elems.map((e) => this.sortForTy(e));
        const dtName = `Tuple_${elemSorts.length}_${elemSorts.map(shortSortTag).join("_")}`;
        if (!this.datatypes.has(dtName)) {
          this.datatypes.set(dtName, {
            name: dtName,
            ctors: [
              {
                name: `mk_${dtName}`,
                fields: elemSorts.map((s, i) => ({ name: `${dtName}_f${i}`, sort: s })),
              },
            ],
          });
        }
        return dtName;
      }
      case "readonly_array": {
        const elemSort = this.sortForTy(r.elem);
        const dtName = `RoArr_${shortSortTag(elemSort)}`;
        if (!this.datatypes.has(dtName)) {
          this.datatypes.set(dtName, {
            name: dtName,
            ctors: [
              {
                name: `mk_${dtName}`,
                fields: [
                  { name: `${dtName}_len`, sort: "Int" },
                  { name: `${dtName}_data`, sort: `(Array Int ${elemSort})` },
                ],
              },
            ],
          });
        }
        return dtName;
      }
      case "struct": {
        const sDecl = this.checked.structs.get(r.name);
        if (sDecl?.isReadonly) {
          const dtName = `RoStruct_${smtSanitizeIdent(r.name)}`;
          if (!this.datatypes.has(dtName)) {
            // Reserve first to avoid infinite recursion on recursive readonly structs
            this.datatypes.set(dtName, { name: dtName, ctors: [] });
            const fields = sDecl.fields.map((f) => {
              const ft = r.fields.get(f.name);
              return { name: `${dtName}_${smtSanitizeIdent(f.name)}`, sort: this.sortForTy(ft) };
            });
            this.datatypes.set(dtName, {
              name: dtName,
              ctors: [{ name: `mk_${dtName}`, fields }],
            });
          }
          return dtName;
        }
        // Mutable struct / Array / Range / Map / Set -> Ref (Int)
        if (r.name === "Range") {
          const dtName = "SplRange";
          if (!this.datatypes.has(dtName)) {
            this.datatypes.set(dtName, {
              name: dtName,
              ctors: [
                {
                  name: "mk_SplRange",
                  fields: [
                    { name: "SplRange_start", sort: "Int" },
                    { name: "SplRange_end", sort: "Int" },
                    { name: "SplRange_step", sort: "Int" },
                  ],
                },
              ],
            });
          }
          return dtName;
        }
        return "Int";
      }
      case "enum": {
        return this.ensureEnumDatatype(r.name, r.typeArgs);
      }
      case "array":
      case "record":
      default:
        return "Int";
    }
  }

  ensureEnumDatatype(enumName: string, typeArgs: Ty[] = []): string {
    if (enumName === "Option") {
      const innerSort = this.sortForTy(typeArgs[0]);
      const dtName = `Option_${shortSortTag(innerSort)}`;
      if (!this.datatypes.has(dtName)) {
        this.datatypes.set(dtName, {
          name: dtName,
          ctors: [
            { name: `Some_${shortSortTag(innerSort)}`, fields: [{ name: `Some_${shortSortTag(innerSort)}_0`, sort: innerSort }] },
            { name: `None_${shortSortTag(innerSort)}`, fields: [] },
          ],
        });
      }
      return dtName;
    }
    if (enumName === "Result") {
      const okSort = this.sortForTy(typeArgs[0]);
      const errSort = this.sortForTy(typeArgs[1]);
      const tag = `${shortSortTag(okSort)}_${shortSortTag(errSort)}`;
      const dtName = `Result_${tag}`;
      if (!this.datatypes.has(dtName)) {
        this.datatypes.set(dtName, {
          name: dtName,
          ctors: [
            { name: `Ok_${tag}`, fields: [{ name: `Ok_${tag}_0`, sort: okSort }] },
            { name: `Err_${tag}`, fields: [{ name: `Err_${tag}_0`, sort: errSort }] },
          ],
        });
      }
      return dtName;
    }
    if (enumName === "Ordering") {
      const dtName = "Ordering";
      if (!this.datatypes.has(dtName)) {
        this.datatypes.set(dtName, {
          name: dtName,
          ctors: [
            { name: "Ordering_Less", fields: [] },
            { name: "Ordering_Equal", fields: [] },
            { name: "Ordering_Greater", fields: [] },
          ],
        });
      }
      return dtName;
    }
    const eDecl = this.checked.enums.get(enumName);
    const dtName = `Enum_${smtSanitizeIdent(enumName)}`;
    if (eDecl && !this.datatypes.has(dtName)) {
      this.datatypes.set(dtName, { name: dtName, ctors: [] });
      const ctors = eDecl.variants.map((v) => {
        const cName = `${dtName}_${smtSanitizeIdent(v.name)}`;
        if (v.payload.kind === "unit") {
          return { name: cName, fields: [] };
        }
        if (v.payload.kind === "tuple") {
          return {
            name: cName,
            fields: v.payload.types.map((t, i) => ({
              name: `${cName}_${i}`,
              sort: this.sortForTypeAst(t),
            })),
          };
        }
        return {
          name: cName,
          fields: v.payload.fields.map((f) => ({
            name: `${cName}_${smtSanitizeIdent(f.name)}`,
            sort: this.sortForTypeAst(f.type),
          })),
        };
      });
      this.datatypes.set(dtName, { name: dtName, ctors });
    }
    return dtName;
  }

  private sortForTypeAst(t: { kind: string; name?: string }): string {
    if (t.kind === "t_prim") {
      if (t.name === "bigint") return "Int";
      if (t.name === "number") return this.numberMode === "qf_fp" ? "(_ FloatingPoint 11 53)" : "Int";
      if (t.name === "boolean") return "Bool";
      if (t.name === "string") return "String";
    }
    return "Int";
  }

  /**
   * Emits a complete standalone SMT-LIB2 script (without `(check-sat)` / `(get-value)`).
   */
  build(): string {
    const out: string[] = [];
    out.push("; Generated by SPL v6 Formal Verifier (VERIFICATION_SPEC.md)");
    out.push("(set-logic ALL)");

    // Emit algebraic datatypes
    if (this.datatypes.size > 0) {
      const dtList = Array.from(this.datatypes.values()).filter((d) => d.ctors.length > 0);
      if (dtList.length > 0) {
        const names = dtList.map((d) => `(${d.name} 0)`).join(" ");
        const bodies = dtList
          .map((d) => {
            const ctors = d.ctors
              .map((c) => {
                if (c.fields.length === 0) return `(${c.name})`;
                return `(${c.name} ${c.fields.map((f) => `(${f.name} ${f.sort})`).join(" ")})`;
              })
              .join(" ");
            return `(${ctors})`;
          })
          .join(" ");
        out.push(`(declare-datatypes (${names}) (${bodies}))`);
      }
    }

    // Truncating integer division/remainder matching JS/SPL BigInt semantics (VERIFICATION_SPEC §7.1)
    if (this.usesTdiv) {
      out.push(
        "(define-fun spl_tdiv ((a Int) (b Int)) Int (ite (>= a 0) (ite (>= b 0) (div a b) (- (div a (- b)))) (ite (>= b 0) (- (div (- a) b)) (div (- a) (- b)))))"
      );
      out.push("(define-fun spl_trem ((a Int) (b Int)) Int (- a (* (spl_tdiv a b) b)))");
    }

    // IEEE-754 finite float64 helpers (VERIFICATION_SPEC §7.2)
    if (this.usesFp) {
      out.push(
        "(define-fun spl_fp_finite ((x (_ FloatingPoint 11 53))) Bool (and (not (fp.isNaN x)) (not (fp.isInfinite x))))"
      );
      out.push(
        "(define-fun spl_fp_norm ((x (_ FloatingPoint 11 53))) (_ FloatingPoint 11 53) (fp.add RNE x (_ +zero 11 53)))"
      );
      out.push(
        "(define-fun spl_fp_valid_input ((x (_ FloatingPoint 11 53))) Bool (and (spl_fp_finite x) (not (and (fp.isZero x) (fp.isNegative x)))))"
      );
    }

    out.push(...this.decls);
    for (const ax of this.axioms) out.push(`(assert ${ax})`);
    for (const asrt of this.assertions) out.push(`(assert ${asrt})`);
    return out.join("\n");
  }
}

export function shortSortTag(sort: string): string {
  if (sort === "Int") return "Int";
  if (sort === "Bool") return "Bool";
  if (sort === "String") return "Str";
  if (sort.includes("FloatingPoint")) return "F64";
  return smtSanitizeIdent(sort);
}
