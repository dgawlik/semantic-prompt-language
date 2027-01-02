import {
  BlockExpr,
  EnumDecl,
  Expr,
  FnDecl,
  MatchArm,
  Pattern,
  Stmt,
  StructDecl,
  TypeAst,
} from "./ast.js";
import { CheckedFnInfo, CheckedProgram, collectReifiedGenericFns } from "./checker.js";
import { Ty, formatTy } from "./types.js";

export interface CompileOptions {
  runtimeImport?: string;
}

export interface EffectManifestEntry {
  isPub: boolean;
  isAsync: boolean;
  isEffectPolymorphic: boolean;
  effects: string[];
}

export interface CompileOutput {
  js: string;
  bodyJs: string;
  dts: string;
  effectsManifest: Record<string, EffectManifestEntry>;
}

export function compileProgram(checked: CheckedProgram, options: CompileOptions = {}): CompileOutput {
  const runtimeImport = options.runtimeImport ?? "spl-lang/runtime";
  const lines: string[] = [];
  const dtsLines: string[] = [];
  const effectsManifest: Record<string, EffectManifestEntry> = {};

  let tmpId = 0;
  const freshTmp = (prefix = "__t"): string => `${prefix}${++tmpId}`;

  const isAsyncExpr = (expr: Expr, polyParamNames?: Set<string>): boolean => {
    switch (expr.kind) {
      case "method_call": {
        const info = checked.exprInfo.get(expr);
        if (info?.methodCall?.kind === "effect" && info.methodCall.isAsyncEffect) return true;
        if (info?.methodCall?.kind === "ufcs") {
          const fn = checked.functions.get(info.methodCall.targetName);
          if (fn?.isAsync) return true;
        }
        if (isAsyncExpr(expr.object, polyParamNames)) return true;
        if (expr.args.some((a) => isAsyncExpr(a, polyParamNames))) return true;
        if (
          info?.methodCall?.targetName === "arr.map" ||
          info?.methodCall?.targetName === "arr.filter" ||
          info?.methodCall?.targetName === "iter.map" ||
          info?.methodCall?.targetName === "iter.filter"
        ) {
          if (
            expr.args[0] &&
            (callbackIsAsync(expr.args[0]) ||
              (expr.args[0].kind === "ident" && Boolean(polyParamNames?.has(expr.args[0].name))))
          ) {
            return true;
          }
        }
        if (info?.methodCall?.targetName === "iter.reduce") {
          if (
            expr.args[1] &&
            (callbackIsAsync(expr.args[1]) ||
              (expr.args[1].kind === "ident" && Boolean(polyParamNames?.has(expr.args[1].name))))
          ) {
            return true;
          }
        }
        return false;
      }
      case "call": {
        if (expr.callee.kind === "ident") {
          if (polyParamNames?.has(expr.callee.name)) return true;
          const fn = checked.functions.get(expr.callee.name);
          if (fn?.isAsync) return true;
          if (
            fn?.isEffectPolymorphic &&
            expr.args.some(
              (a) => callbackIsAsync(a) || (a.kind === "ident" && Boolean(polyParamNames?.has(a.name)))
            )
          ) {
            return true;
          }
          if (
            (expr.callee.name === "map" || expr.callee.name === "filter") &&
            expr.args[1] &&
            (callbackIsAsync(expr.args[1]) ||
              (expr.args[1].kind === "ident" && Boolean(polyParamNames?.has(expr.args[1].name))))
          ) {
            return true;
          }
          if (
            expr.callee.name === "reduce" &&
            expr.args[2] &&
            (callbackIsAsync(expr.args[2]) ||
              (expr.args[2].kind === "ident" && Boolean(polyParamNames?.has(expr.args[2].name))))
          ) {
            return true;
          }
          const ext = checked.externs.get(expr.callee.name);
          if (ext?.isAsync) return true;
        }
        return isAsyncExpr(expr.callee, polyParamNames) || expr.args.some((a) => isAsyncExpr(a, polyParamNames));
      }
      case "block":
        return expr.stmts.some((s) => isAsyncStmt(s, polyParamNames)) || Boolean(expr.tail && isAsyncExpr(expr.tail, polyParamNames));
      case "if_expr":
        return (
          isAsyncExpr(expr.cond, polyParamNames) ||
          isAsyncExpr(expr.thenBranch, polyParamNames) ||
          Boolean(expr.elseBranch && isAsyncExpr(expr.elseBranch, polyParamNames))
        );
      case "match_expr":
        return (
          isAsyncExpr(expr.scrutinee, polyParamNames) ||
          expr.arms.some((a) => isAsyncExpr(a.body, polyParamNames) || Boolean(a.guard && isAsyncExpr(a.guard, polyParamNames)))
        );
      case "loop_expr":
        return isAsyncExpr(expr.body, polyParamNames);
      case "while_expr":
        return isAsyncExpr(expr.cond, polyParamNames) || isAsyncExpr(expr.body, polyParamNames);
      case "for_expr":
        return isAsyncExpr(expr.iter, polyParamNames) || isAsyncExpr(expr.body, polyParamNames);
      case "with_effects":
        return isAsyncExpr(expr.body, polyParamNames);
      case "binary":
        return isAsyncExpr(expr.left, polyParamNames) || isAsyncExpr(expr.right, polyParamNames);
      case "unary":
        return isAsyncExpr(expr.operand, polyParamNames);
      case "pipe":
        return isAsyncExpr(expr.left, polyParamNames) || isAsyncExpr(expr.right, polyParamNames);
      case "try_prop":
        return isAsyncExpr(expr.expr, polyParamNames);
      case "quantifier":
        return isAsyncExpr(expr.domain, polyParamNames) || isAsyncExpr(expr.body, polyParamNames);
      case "return_expr":
        return Boolean(expr.value && isAsyncExpr(expr.value, polyParamNames));
      case "array_lit":
      case "tuple_lit":
        return expr.elems.some((e) => isAsyncExpr(e, polyParamNames));
      case "record_lit":
        return expr.fields.some((f) => isAsyncExpr(f.value, polyParamNames));
      case "struct_lit":
        return Boolean(expr.base && isAsyncExpr(expr.base, polyParamNames)) || expr.fields.some((f) => isAsyncExpr(f.value, polyParamNames));
      case "field":
        return isAsyncExpr(expr.object, polyParamNames);
      case "index":
        return isAsyncExpr(expr.object, polyParamNames) || isAsyncExpr(expr.index, polyParamNames);
      case "template_str":
        return expr.parts.some((p) => p.kind === "expr" && isAsyncExpr(p.expr, polyParamNames));
      default:
        return false;
    }
  };

  const isAsyncStmt = (s: Stmt, polyParamNames?: Set<string>): boolean => {
    if (s.kind === "let_stmt") return isAsyncExpr(s.init, polyParamNames);
    if (s.kind === "assign_stmt") return isAsyncExpr(s.value, polyParamNames);
    return isAsyncExpr(s.expr, polyParamNames);
  };

  const callbackIsAsync = (expr: Expr): boolean => {
    if (expr.kind === "lambda") return isAsyncExpr(expr.body);
    if (expr.kind === "ident") {
      const fn = checked.functions.get(expr.name);
      if (fn?.isAsync) return true;
      const ext = checked.externs.get(expr.name);
      if (ext?.isAsync) return true;
    }
    const info = checked.exprInfo.get(expr);
    if (info) {
      for (const eff of info.effects) {
        if (checked.effects.get(eff)?.isAsync) return true;
      }
      const res = checked.solver.resolvePositive(info.type);
      if (res.kind === "fn") {
        for (const eff of res.effects.fixed) {
          if (checked.effects.get(eff)?.isAsync) return true;
        }
      }
    }
    return false;
  };

  // --- Type Descriptor Emission (§7.1) ---

  const emitTypeAstDesc = (ast: TypeAst, typeParamNames = new Set<string>()): string => {
    switch (ast.kind) {
      case "t_prim":
        switch (ast.name) {
          case "number":
            return "__rt.DESC_NUMBER";
          case "string":
            return "__rt.DESC_STRING";
          case "boolean":
            return "__rt.DESC_BOOLEAN";
          case "bigint":
            return "__rt.DESC_BIGINT";
          case "symbol":
            return "__rt.DESC_SYMBOL";
          case "Null":
            return "__rt.DESC_NULL";
          case "Object":
            return "__rt.DESC_OBJECT";
          case "Never":
            return "__rt.DESC_NEVER";
          case "JsValue":
            return "__rt.DESC_JS_VALUE";
        }
      case "t_array":
        return `__rt.makeArrayDesc(${emitTypeAstDesc(ast.elem, typeParamNames)})`;
      case "t_readonly_array":
        return `__rt.makeReadonlyArrayDesc(${emitTypeAstDesc(ast.elem, typeParamNames)})`;
      case "t_tuple":
        return `__rt.makeTupleDesc([${ast.elems.map((e) => emitTypeAstDesc(e, typeParamNames)).join(", ")}])`;
      case "t_union":
        return `__rt.makeUnionDesc([${ast.members.map((m) => emitTypeAstDesc(m, typeParamNames)).join(", ")}])`;
      case "t_intersection":
        return "__rt.DESC_OBJECT";
      case "t_record":
        return `__rt.makeRecordDesc([${ast.fields
          .map(
            (f) =>
              `{ name: ${JSON.stringify(f.name)}, type: ${emitTypeAstDesc(f.type, typeParamNames)}, mutable: ${f.mode !== "readonly"} }`
          )
          .join(", ")}])`;
      case "t_fn":
        return "__rt.DESC_FUNCTION";
      case "t_named": {
        if (typeParamNames.has(ast.name)) return `__type_${ast.name}`;
        if (ast.name === "Option") {
          return `__rt.DESC_OPTION(${ast.typeArgs[0] ? emitTypeAstDesc(ast.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"})`;
        }
        if (ast.name === "Result") {
          return `__rt.DESC_RESULT(${ast.typeArgs[0] ? emitTypeAstDesc(ast.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"}, ${ast.typeArgs[1] ? emitTypeAstDesc(ast.typeArgs[1], typeParamNames) : "__rt.DESC_OBJECT"})`;
        }
        if (ast.name === "Ordering") return "__rt.DESC_ORDERING";
        if (ast.name === "Range") return "__rt.DESC_RANGE";
        if (ast.name === "Map") {
          return `__rt.makeMapDesc(${ast.typeArgs[0] ? emitTypeAstDesc(ast.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"}, ${ast.typeArgs[1] ? emitTypeAstDesc(ast.typeArgs[1], typeParamNames) : "__rt.DESC_OBJECT"})`;
        }
        if (ast.name === "Set") {
          return `__rt.makeSetDesc(${ast.typeArgs[0] ? emitTypeAstDesc(ast.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"})`;
        }
        if (checked.structs.has(ast.name) || checked.enums.has(ast.name)) {
          return `__DESC_${ast.name}`;
        }
        return "__rt.DESC_OBJECT";
      }
    }
  };

  const emitTyDesc = (ty: Ty, typeParamNames = new Set<string>()): string => {
    const r = checked.solver.resolvePositive(ty);
    switch (r.kind) {
      case "prim":
        return `__rt.DESC_${r.name.toUpperCase()}`;
      case "top":
        return "__rt.DESC_OBJECT";
      case "bot":
        return "__rt.DESC_NEVER";
      case "js_value":
        return "__rt.DESC_JS_VALUE";
      case "array":
        return `__rt.makeArrayDesc(${emitTyDesc(r.elem, typeParamNames)})`;
      case "readonly_array":
        return `__rt.makeReadonlyArrayDesc(${emitTyDesc(r.elem, typeParamNames)})`;
      case "tuple":
        return `__rt.makeTupleDesc([${r.elems.map((e) => emitTyDesc(e, typeParamNames)).join(", ")}])`;
      case "union":
        return `__rt.makeUnionDesc([${r.members.map((m) => emitTyDesc(m, typeParamNames)).join(", ")}])`;
      case "struct":
        if (r.name === "Range") return "__rt.DESC_RANGE";
        if (r.name === "Map") {
          return `__rt.makeMapDesc(${r.typeArgs[0] ? emitTyDesc(r.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"}, ${r.typeArgs[1] ? emitTyDesc(r.typeArgs[1], typeParamNames) : "__rt.DESC_OBJECT"})`;
        }
        if (r.name === "Set") {
          return `__rt.makeSetDesc(${r.typeArgs[0] ? emitTyDesc(r.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"})`;
        }
        if (checked.structs.has(r.name)) return `__DESC_${r.name}`;
        return "__rt.DESC_OBJECT";
      case "enum":
        if (r.name === "Option") return `__rt.DESC_OPTION(${r.typeArgs[0] ? emitTyDesc(r.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"})`;
        if (r.name === "Result") return `__rt.DESC_RESULT(${r.typeArgs[0] ? emitTyDesc(r.typeArgs[0], typeParamNames) : "__rt.DESC_OBJECT"}, ${r.typeArgs[1] ? emitTyDesc(r.typeArgs[1], typeParamNames) : "__rt.DESC_OBJECT"})`;
        if (r.name === "Ordering") return "__rt.DESC_ORDERING";
        if (checked.enums.has(r.name)) return `__DESC_${r.name}`;
        return "__rt.DESC_OBJECT";
      case "record": {
        const fs: string[] = [];
        for (const [k, fp] of r.fields.entries()) {
          const ft = fp.read ?? fp.write ?? { kind: "top" as const };
          fs.push(`{ name: ${JSON.stringify(k)}, type: ${emitTyDesc(ft, typeParamNames)}, mutable: ${Boolean(fp.write)} }`);
        }
        return `__rt.makeRecordDesc([${fs.join(", ")}])`;
      }
      case "param":
        return typeParamNames.has(r.name) ? `__type_${r.name}` : "__rt.DESC_OBJECT";
      case "fn":
        return "__rt.DESC_FUNCTION";
      default:
        return "__rt.DESC_OBJECT";
    }
  };

  const reifiedGenericFns = collectReifiedGenericFns(checked);

  // --- Emit Struct & Enum Descriptors (Two-phase init for recursive/mutually-recursive types!) ---
  const emittedDescs: string[] = [];
  for (const s of checked.structs.values()) {
    emittedDescs.push(s.name);
    lines.push(
      `const __DESC_${s.name} = __rt.createPendingDesc(${JSON.stringify(checked.moduleName)}, ${JSON.stringify(s.name)}, "Struct");`
    );
  }
  for (const [name] of checked.enums.entries()) {
    if (name === "Option" || name === "Result" || name === "Ordering") continue;
    emittedDescs.push(name);
    lines.push(
      `const __DESC_${name} = __rt.createPendingDesc(${JSON.stringify(checked.moduleName)}, ${JSON.stringify(name)}, "Enum");`
    );
  }

  const deferredStructFinalize: Array<() => void> = [];
  for (const s of checked.structs.values()) {
    const invFields = checked.structInvariantFields.get(s.name);
    const fieldsJs = s.fields
      .map(
        (f) =>
          `{ name: ${JSON.stringify(f.name)}, type: ${emitTypeAstDesc(f.type)}, mutable: ${!s.isReadonly && !invFields?.has(f.name)} }`
      )
      .join(", ");
    deferredStructFinalize.push(() => {
      const invFn =
        s.invariants && s.invariants.length > 0
          ? `(self) => (${s.invariants
              .map((inv) => emitExpr(inv.expr, { asyncMode: false, polyParamNames: new Set(), typeParamNames: new Set() }))
              .join(" && ")})`
          : "undefined";
      const optsJs =
        s.isReadonly || (s.invariants && s.invariants.length > 0)
          ? `, [], { isReadonly: ${Boolean(s.isReadonly)}, invariantCheck: ${invFn} }`
          : "";
      lines.push(`__rt.finalizeStructDesc(__DESC_${s.name}, [${fieldsJs}]${optsJs});`);
    });
    if (s.isPub) {
      dtsLines.push(
        `export interface ${s.name}${s.typeParams.length ? `<${s.typeParams.map((tp) => tp.name).join(", ")}>` : ""} { ${s.fields
          .map((f) => `${s.isReadonly ? "readonly " : ""}${f.name}: ${typeAstToTs(f.type)};`)
          .join(" ")} }`
      );
    }
  }

  for (const [name, e] of checked.enums.entries()) {
    if (name === "Option" || name === "Result" || name === "Ordering") continue;
    const variantsJs = e.variants
      .map((v) => {
        if (v.payload.kind === "unit") {
          return `{ name: ${JSON.stringify(v.name)}, payloadKind: "unit" }`;
        }
        if (v.payload.kind === "tuple") {
          return `{ name: ${JSON.stringify(v.name)}, payloadKind: "tuple", tupleTypes: [${v.payload.types
            .map((t) => emitTypeAstDesc(t))
            .join(", ")}] }`;
        }
        return `{ name: ${JSON.stringify(v.name)}, payloadKind: "struct", fields: [${v.payload.fields
          .map((f) => `{ name: ${JSON.stringify(f.name)}, type: ${emitTypeAstDesc(f.type)}, mutable: false }`)
          .join(", ")}] }`;
      })
      .join(", ");
    lines.push(`__rt.finalizeEnumDesc(__DESC_${name}, [${variantsJs}]);`);
    if (e.isPub) {
      const variantsTs = e.variants
        .map((v) => {
          if (v.payload.kind === "unit") return `{ tag: ${JSON.stringify(v.name)} }`;
          if (v.payload.kind === "tuple") {
            return `{ tag: ${JSON.stringify(v.name)}; values: [${v.payload.types.map(typeAstToTs).join(", ")}] }`;
          }
          return `{ tag: ${JSON.stringify(v.name)}; fields: { ${v.payload.fields
            .map((f) => `${f.name}: ${typeAstToTs(f.type)}`)
            .join("; ")} } }`;
        })
        .join(" | ");
      dtsLines.push(
        `export type ${name}${e.typeParams.length ? `<${e.typeParams.map((tp) => tp.name).join(", ")}>` : ""} = ${variantsTs};`
      );
    }
  }

  // --- Expression & Statement Codegen ---

  interface EmitCtx {
    asyncMode: boolean;
    polyParamNames: Set<string>;
    typeParamNames: Set<string>;
  }

  const emitBlockBody = (block: BlockExpr, ectx: EmitCtx, returnTail: boolean): string => {
    const out: string[] = [];
    for (const st of block.stmts) {
      out.push(emitStmt(st, ectx));
    }
    if (block.tail) {
      if (!returnTail) {
        out.push(emitExprAsStmt(block.tail, ectx));
      } else if (block.tail.kind === "return_expr") {
        out.push(`return ${block.tail.value ? emitExpr(block.tail.value, ectx) : "null"};`);
      } else if (block.tail.kind === "break_expr") {
        out.push("break;");
      } else if (block.tail.kind === "continue_expr") {
        out.push("continue;");
      } else {
        out.push(`return ${emitExpr(block.tail, ectx)};`);
      }
    } else if (returnTail) {
      out.push("return null;");
    }
    return out.join("\n");
  };

  const emitExprAsStmt = (expr: Expr, ectx: EmitCtx): string => {
    switch (expr.kind) {
      case "break_expr":
        return "break;";
      case "continue_expr":
        return "continue;";
      case "quantifier": {
        const domJs = emitExpr(expr.domain, ectx);
        const bodyJs = emitExpr(expr.body, ectx);
        const helper = expr.quant === "forall" ? "__rt.splForall" : "__rt.splExists";
        return `${helper}(${domJs}, (${expr.binding}) => (${bodyJs}))`;
      }

      case "return_expr":
        return `throw new __rt.SplEarlyReturn(${expr.value ? emitExpr(expr.value, ectx) : "null"});`;
      case "if_expr": {
        const cond = emitExpr(expr.cond, ectx);
        const thenJs = emitBlockBody(expr.thenBranch, ectx, false);
        if (!expr.elseBranch) return `if (${cond}) {\n${thenJs}\n}`;
        const elseJs =
          expr.elseBranch.kind === "block"
            ? `{\n${emitBlockBody(expr.elseBranch, ectx, false)}\n}`
            : emitExprAsStmt(expr.elseBranch, ectx);
        return `if (${cond}) {\n${thenJs}\n} else ${elseJs}`;
      }
      case "loop_expr":
        return `while (true) {\n${emitBlockBody(expr.body, ectx, false)}\n}`;
      case "while_expr":
        return `while (${emitExpr(expr.cond, ectx)}) {\n${emitBlockBody(expr.body, ectx, false)}\n}`;
      case "for_expr": {
        const nextVar = freshTmp("__next");
        const stepVar = freshTmp("__step");
        return `{\nconst ${nextVar} = __getIter(${emitExpr(expr.iter, ectx)}, __fx);\nwhile (true) {\nconst ${stepVar} = ${nextVar}();\nif (!__rt.isEnumTag(${stepVar}, "Option", "Some")) break;\nlet ${expr.binding} = ${stepVar}._values[0];\n${emitBlockBody(expr.body, ectx, false)}\n}\n}`;
      }
      case "block":
        return `{\n${emitBlockBody(expr, ectx, false)}\n}`;
      default:
        return `${emitExpr(expr, ectx)};`;
    }
  };

  const emitStmt = (st: Stmt, ectx: EmitCtx): string => {
    if (st.kind === "let_stmt") {
      return `let ${st.name} = ${emitExpr(st.init, ectx)};`;
    }
    if (st.kind === "assign_stmt") {
      const val = emitExpr(st.value, ectx);
      if (st.target.kind === "lv_ident") return `${st.target.name} = ${val};`;
      if (st.target.kind === "lv_field") return `${emitExpr(st.target.object, ectx)}.${st.target.field} = ${val};`;
      return `__rt.splIndexSetTrap(${emitExpr(st.target.object, ectx)}, ${emitExpr(st.target.index, ectx)}, ${val});`;
    }
    return emitExprAsStmt(st.expr, ectx);
  };

  const emitPatternConditionAndBindings = (
    pat: Pattern,
    scrutVar: string,
    ectx: EmitCtx
  ): { cond: string; bindings: string[] } => {
    switch (pat.kind) {
      case "pat_wild":
        return { cond: "true", bindings: [] };
      case "pat_ident": {
        if (pat.type) {
          const desc = emitTypeAstDesc(pat.type, ectx.typeParamNames);
          return {
            cond: `__rt.splRuntimeMatches(${scrutVar}, ${desc})`,
            bindings: [`const ${pat.name} = ${scrutVar};`],
          };
        }
        return { cond: "true", bindings: [`const ${pat.name} = ${scrutVar};`] };
      }
      case "pat_lit": {
        const lit = pat.litKind === "bigint" ? `${pat.value}n` : JSON.stringify(pat.value);
        return { cond: `__rt.splEq(${scrutVar}, ${lit})`, bindings: [] };
      }
      case "pat_tuple": {
        const conds = [`Array.isArray(${scrutVar}) && ${scrutVar}.length === ${pat.elems.length}`];
        const bindings: string[] = [];
        pat.elems.forEach((p, idx) => {
          const sub = emitPatternConditionAndBindings(p, `${scrutVar}[${idx}]`, ectx);
          if (sub.cond !== "true") conds.push(sub.cond);
          bindings.push(...sub.bindings);
        });
        return { cond: conds.join(" && "), bindings };
      }
      case "pat_record": {
        const conds = [`typeof ${scrutVar} === "object" && ${scrutVar} !== null`];
        const bindings: string[] = [];
        for (const f of pat.fields) {
          const sub = emitPatternConditionAndBindings(f.pattern, `${scrutVar}[${JSON.stringify(f.name)}]`, ectx);
          if (sub.cond !== "true") conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
        return { cond: conds.join(" && "), bindings };
      }
      case "pat_variant": {
        let enumName = pat.enumName;
        if (!enumName) {
          if (pat.variantName === "Some" || pat.variantName === "None") enumName = "Option";
          else if (pat.variantName === "Ok" || pat.variantName === "Err") enumName = "Result";
          else if (pat.variantName === "Less" || pat.variantName === "Equal" || pat.variantName === "Greater") enumName = "Ordering";
        }
        const conds = [
          enumName
            ? `__rt.isEnumTag(${scrutVar}, ${JSON.stringify(enumName)}, ${JSON.stringify(pat.variantName)})`
            : `(${scrutVar} && ${scrutVar}[__rt.SPL_ENUM_TAG] === ${JSON.stringify(pat.variantName)})`,
        ];
        const bindings: string[] = [];
        if (pat.args) {
          pat.args.forEach((p, i) => {
            const sub = emitPatternConditionAndBindings(p, `${scrutVar}._values[${i}]`, ectx);
            if (sub.cond !== "true") conds.push(sub.cond);
            bindings.push(...sub.bindings);
          });
        }
        if (pat.fields) {
          for (const f of pat.fields) {
            const sub = emitPatternConditionAndBindings(f.pattern, `${scrutVar}._fields[${JSON.stringify(f.name)}]`, ectx);
            if (sub.cond !== "true") conds.push(sub.cond);
            bindings.push(...sub.bindings);
          }
        }
        return { cond: conds.join(" && "), bindings };
      }
      case "pat_or": {
        const subs = pat.patterns.map((p) => emitPatternConditionAndBindings(p, scrutVar, ectx));
        return {
          cond: `(${subs.map((s) => `(${s.cond})`).join(" || ")})`,
          bindings: subs[0]?.bindings ?? [],
        };
      }
    }
  };

  const emitExpr = (expr: Expr, ectx: EmitCtx): string => {
    const info = checked.exprInfo.get(expr);
    switch (expr.kind) {
      case "num_lit":
        return String(expr.value);
      case "bigint_lit":
        return `${expr.value}n`;
      case "str_lit":
        return JSON.stringify(expr.value);
      case "bool_lit":
        return expr.value ? "true" : "false";
      case "null_lit":
        return "null";

      case "template_str": {
        const chunks = expr.parts.map((p) =>
          p.kind === "text" ? JSON.stringify(p.value) : `__rt.splToString(${emitExpr(p.expr, ectx)})`
        );
        return chunks.length === 0 ? '""' : `(${chunks.join(" + ")})`;
      }

      case "ident": {
        if (expr.name === "None") return "__rt.None";
        if (expr.name === "Some") return "__rt.Some";
        if (expr.name === "Ok") return "__rt.Ok";
        if (expr.name === "Err") return "__rt.Err";
        if (checked.functions.has(expr.name)) return `__spl_${expr.name}`;
        return expr.name;
      }

      case "path_expr": {
        if (expr.segments.length === 2) {
          const [head, tail] = expr.segments;
          if (head === "Option" && tail === "None") return "__rt.None";
          if (head === "Option" && tail === "Some") return "__rt.Some";
          if (head === "Result" && tail === "Ok") return "__rt.Ok";
          if (head === "Result" && tail === "Err") return "__rt.Err";
          if (head === "Ordering") return `__rt.Ordering.${tail}`;
          if (checked.enums.has(head)) {
            const v = checked.enums.get(head)!.variants.find((x) => x.name === tail);
            if (v?.payload.kind === "unit") {
              return `__rt.splEnumUnit(__DESC_${head}, ${JSON.stringify(head)}, ${JSON.stringify(tail)})`;
            }
            return `((...__a) => __rt.splEnumTuple(__DESC_${head}, ${JSON.stringify(head)}, ${JSON.stringify(tail)}, __a))`;
          }
          if (checked.traits.has(head)) {
            return `((__self, ...__a) => __dispatchTrait(${JSON.stringify(head)}, ${JSON.stringify(tail)}, __self, __a, __fx))`;
          }
        }
        return expr.segments.join(".");
      }

      case "array_lit": {
        const elemDesc = info && info.type.kind === "array" ? emitTyDesc(info.type.elem, ectx.typeParamNames) : "__rt.DESC_OBJECT";
        return `__rt.splArray(${elemDesc}, [${expr.elems.map((e) => emitExpr(e, ectx)).join(", ")}])`;
      }

      case "tuple_lit": {
        const descs =
          info && info.type.kind === "tuple"
            ? info.type.elems.map((e) => emitTyDesc(e, ectx.typeParamNames)).join(", ")
            : expr.elems.map(() => "__rt.DESC_OBJECT").join(", ");
        return `__rt.splTuple([${descs}], [${expr.elems.map((e) => emitExpr(e, ectx)).join(", ")}])`;
      }

      case "record_lit":
        return `__rt.splRecord({ ${expr.fields.map((f) => `${JSON.stringify(f.name)}: ${emitExpr(f.value, ectx)}`).join(", ")} })`;

      case "struct_lit": {
        const obj = `{ ${expr.fields.map((f) => `${JSON.stringify(f.name)}: ${emitExpr(f.value, ectx)}`).join(", ")} }`;
        if (expr.variant) {
          return `__rt.splEnumStruct(__DESC_${expr.name}, ${JSON.stringify(expr.name)}, ${JSON.stringify(expr.variant)}, ${obj})`;
        }
        if (expr.base) {
          return `__rt.splStructUpdate(__DESC_${expr.name}, ${emitExpr(expr.base, ectx)}, ${obj})`;
        }
        return `__rt.splStruct(__DESC_${expr.name}, ${obj})`;
      }

      case "unary": {
        const opnd = emitExpr(expr.operand, ectx);
        const dict = info?.operatorImpl
          ? `{ ${info.operatorImpl.methodName}: __trait_${info.operatorImpl.traitName}__${info.operatorImpl.typeName}__${info.operatorImpl.methodName} }`
          : "undefined";
        if (expr.op === "-") return `__rt.splNeg(${opnd}, ${dict})`;
        if (expr.op === "!") return `__rt.splNot(${opnd}, ${dict})`;
        return `__rt.splBitNot(${opnd}, ${dict})`;
      }

      case "binary": {
        if (expr.op === "and") return `(${emitExpr(expr.left, ectx)} && ${emitExpr(expr.right, ectx)})`;
        if (expr.op === "or") return `(${emitExpr(expr.left, ectx)} || ${emitExpr(expr.right, ectx)})`;
        const l = emitExpr(expr.left, ectx);
        const r = emitExpr(expr.right, ectx);
        const dict = info?.operatorImpl
          ? `{ ${info.operatorImpl.methodName}: __trait_${info.operatorImpl.traitName}__${info.operatorImpl.typeName}__${info.operatorImpl.methodName} }`
          : "undefined";
        switch (expr.op) {
          case "+":
            return `__rt.splAdd(${l}, ${r}, ${dict})`;
          case "-":
            return `__rt.splSub(${l}, ${r}, ${dict})`;
          case "*":
            return `__rt.splMul(${l}, ${r}, ${dict})`;
          case "/":
            return `__rt.splDiv(${l}, ${r}, ${dict})`;
          case "%":
            return `__rt.splRem(${l}, ${r}, ${dict})`;
          case "**":
            return `__rt.splPow(${l}, ${r}, ${dict})`;
          case "==":
            return `__rt.splEq(${l}, ${r}, ${dict})`;
          case "!=":
            return `!__rt.splEq(${l}, ${r}, ${dict})`;
          case "<":
            return `__rt.splLt(${l}, ${r}, ${dict})`;
          case "<=":
            return `__rt.splLte(${l}, ${r}, ${dict})`;
          case ">":
            return `__rt.splGt(${l}, ${r}, ${dict})`;
          case ">=":
            return `__rt.splGte(${l}, ${r}, ${dict})`;
          case "&":
          case "|":
          case "^":
          case "<<":
          case ">>":
          case ">>>":
            return `__rt.splBitOp(${JSON.stringify(expr.op)}, ${l}, ${r})`;
        }
      }

      case "pipe": {
        const l = emitExpr(expr.left, ectx);
        if (expr.right.kind === "call") {
          const synthetic: Expr = {
            kind: "call",
            callee: expr.right.callee,
            typeArgs: expr.right.typeArgs,
            args: [expr.left, ...expr.right.args],
            span: expr.span,
          };
          return emitExpr(synthetic, ectx);
        }
        return `(${emitExpr(expr.right, ectx)})(${l})`;
      }

      case "is_expr":
        return `__rt.splRuntimeMatches(${emitExpr(expr.expr, ectx)}, ${emitTypeAstDesc(expr.type, ectx.typeParamNames)})`;

      case "try_prop":
        return `__rt.splTryProp(${emitExpr(expr.expr, ectx)})`;

      case "field":
        if (/^[0-9]+$/.test(expr.field)) return `${emitExpr(expr.object, ectx)}[${expr.field}]`;
        return `${emitExpr(expr.object, ectx)}.${expr.field}`;

      case "index":
        return `__rt.splIndexGet(${emitExpr(expr.object, ectx)}, ${emitExpr(expr.index, ectx)})`;

      case "method_call": {
        const mc = info?.methodCall;
        const args = expr.args.map((a) => emitExpr(a, ectx));

        if (mc?.kind === "effect") {
          const effCall = `__rt.splRequireEffect(__fx, ${JSON.stringify(mc.effectName)}).${mc.targetName}(${args.join(", ")})`;
          const rawRes = mc.isAsyncEffect ? `(await ${effCall})` : effCall;
          const effDecl = mc.effectName ? checked.effects.get(mc.effectName)?.decl : undefined;
          const sig = effDecl?.methods.find((m) => m.name === mc.targetName);
          if (sig?.contracts && sig.contracts.ensures.length > 0) {
            const pNames = sig.params.map((p) => p.name);
            const checks = sig.contracts.ensures
              .map((en) => {
                const bName = en.binder ?? "result";
                return `(((${bName}) => (${emitExpr(en.expr, { asyncMode: false, polyParamNames: new Set(), typeParamNames: ectx.typeParamNames })}))(__ev))`;
              })
              .join(" && ");
            const paramBinds = pNames.map((pn, i) => `const ${pn} = ${args[i]};`).join(" ");
            const body = `${paramBinds} return __rt.splCheckEffectEnsures(${rawRes}, (__ev) => (${checks}), ${JSON.stringify(`${mc.effectName}.${mc.targetName}`)});`;
            return mc.isAsyncEffect ? `(await (async () => { ${body} })())` : `((() => { ${body} })())`;
          }
          return rawRes;
        }

        const obj = emitExpr(expr.object, ectx);
        if (mc?.kind === "inherent") {
          return `__inh_${mc.targetName}(${[obj, ...args, "__fx"].join(", ")})`;
        }
        if (mc?.kind === "trait") {
          const recvTy = checked.exprInfo.get(expr.object)?.type;
          const res = recvTy ? checked.solver.resolvePositive(recvTy) : undefined;
          const tName = res && (res.kind === "struct" || res.kind === "enum") ? res.name : "";
          return `__trait_${mc.traitName}__${tName}__${mc.targetName}(${[obj, ...args, "__fx"].join(", ")})`;
        }
        if (mc?.kind === "ufcs") {
          const fnInfo = checked.functions.get(mc.targetName);
          const reifiedParams = reifiedGenericFns.get(mc.targetName);
          const typeDescArgs = reifiedParams
            ? reifiedParams.map((_, idx) =>
                expr.typeArgs?.[idx] ? emitTypeAstDesc(expr.typeArgs[idx], ectx.typeParamNames) : "__rt.DESC_OBJECT"
              )
            : [];
          const call = `__spl_${mc.targetName}(${[obj, ...args, "__fx", ...typeDescArgs].join(", ")})`;
          return fnInfo?.isAsync ? `(await ${call})` : call;
        }
        if (mc?.kind === "builtin_iface") {
          return emitBuiltinMethodCall(mc.targetName, obj, expr.typeArgs, args, expr.args, ectx);
        }
        return `${obj}.${expr.method}(${args.join(", ")})`;
      }

      case "call": {
        const args = expr.args.map((a) => emitExpr(a, ectx));
        if (expr.callee.kind === "ident") {
          const name = expr.callee.name;
          if (name === "meta") {
            return expr.typeArgs?.[0] ? emitTypeAstDesc(expr.typeArgs[0], ectx.typeParamNames) : "__rt.DESC_OBJECT";
          }
          if (name === "from_js") {
            const d = expr.typeArgs?.[0] ? emitTypeAstDesc(expr.typeArgs[0], ectx.typeParamNames) : "__rt.DESC_OBJECT";
            return `__rt.splFromJs(${d}, ${args[0]})`;
          }
          if (name === "materialize") {
            const d = expr.typeArgs?.[0] ? emitTypeAstDesc(expr.typeArgs[0], ectx.typeParamNames) : "__rt.DESC_OBJECT";
            return `__rt.splMaterialize(${d}, ${args[0]})`;
          }
          if (name === "ref_eq") {
            return `(${args[0]} === ${args[1]})`;
          }
          if (name === "to_js") return `__rt.splToJs(${args[0]})`;
          if (name === "Map") {
            const k = expr.typeArgs?.[0] ? emitTypeAstDesc(expr.typeArgs[0], ectx.typeParamNames) : "__rt.DESC_OBJECT";
            const v = expr.typeArgs?.[1] ? emitTypeAstDesc(expr.typeArgs[1], ectx.typeParamNames) : "__rt.DESC_OBJECT";
            return `new __rt.SplMap(${k}, ${v})`;
          }
          if (name === "Set") {
            const t = expr.typeArgs?.[0] ? emitTypeAstDesc(expr.typeArgs[0], ectx.typeParamNames) : "__rt.DESC_OBJECT";
            return `new __rt.SplSet(${t})`;
          }
          if (name === "JsRef") return `new __rt.JsRef(${args[0]})`;
          if (name === "panic") return `__rt.splPanic(${args[0]})`;
          if (name === "assert") return `__rt.splAssert(${args.join(", ")})`;
          if (name === "assume") return `__rt.splAssume(${args.join(", ")})`;
          if (name === "assert_eq") return `__rt.splAssertEq(${args.join(", ")})`;
          if (name === "len") return `${args[0]}.length`;
          if (name === "json_parse") return `__rt.stdJson.parse(${args[0]})`;
          if (name === "json_stringify") return `__rt.stdJson.stringify(${args[0]})`;
          if (name.startsWith("checked_")) {
            const sub = name.slice("checked_".length);
            if (sub === "sqrt") return `__rt.stdMath.checked_sqrt(${args[0]})`;
            return `__rt.checkedNum.${sub}(${args.join(", ")})`;
          }
          if (name === "Some") return `__rt.Some(${args[0]})`;
          if (name === "Ok") return `__rt.Ok(${args[0]})`;
          if (name === "Err") return `__rt.Err(${args[0]})`;
          if (name === "range") return `__rt.splRange(${args.join(", ")})`;
          if (name === "map") {
            const useAsync = (ectx.asyncMode && expr.args[1]?.kind === "ident" && ectx.polyParamNames.has(expr.args[1].name)) ||
              (expr.args[1] && callbackIsAsync(expr.args[1]));
            if (useAsync) {
              return `(await __rt.splMapAsync(${args[0]}, ${args[1]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)))`;
            }
            return `__rt.splMapSync(${args[0]}, ${args[1]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
          }
          if (name === "filter") {
            const useAsync = (ectx.asyncMode && expr.args[1]?.kind === "ident" && ectx.polyParamNames.has(expr.args[1].name)) ||
              (expr.args[1] && callbackIsAsync(expr.args[1]));
            if (useAsync) {
              return `(await __rt.splFilterAsync(${args[0]}, ${args[1]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)))`;
            }
            return `__rt.splFilterSync(${args[0]}, ${args[1]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
          }
          if (name === "reduce") {
            const useAsync = (ectx.asyncMode && expr.args[2]?.kind === "ident" && ectx.polyParamNames.has(expr.args[2].name)) ||
              (expr.args[2] && callbackIsAsync(expr.args[2]));
            if (useAsync) {
              return `(await __rt.splReduceAsync(${args[0]}, ${args[1]}, ${args[2]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)))`;
            }
            return `__rt.splReduceSync(${args[0]}, ${args[1]}, ${args[2]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
          }

          const ext = checked.externs.get(name);
          if (ext) {
            const retDesc = emitTypeAstDesc(ext.retType, ectx.typeParamNames);
            let ensArg = "";
            if (ext.contracts && ext.contracts.ensures.length > 0) {
              const checks = ext.contracts.ensures
                .map((en) => {
                  const bName = en.binder ?? "result";
                  return `(((${bName}) => (${emitExpr(en.expr, { asyncMode: false, polyParamNames: new Set(), typeParamNames: ectx.typeParamNames })}))(__ev))`;
                })
                .join(" && ");
              ensArg = `, (__ev) => (${checks})`;
            }
            if (ext.isAsync) {
              return `(await __rt.splCallJsAsync(${retDesc}, __rt.splRequireEffect(__fx, "ffi_async")[${JSON.stringify(ext.jsName)}], [${args.join(", ")}]${ensArg}))`;
            }
            return `__rt.splCallJs(${retDesc}, __rt.splRequireEffect(__fx, "ffi")[${JSON.stringify(ext.jsName)}], [${args.join(", ")}]${ensArg})`;
          }

          const fnInfo = checked.functions.get(name);
          if (fnInfo) {
            const needsAsyncCompanion =
              !fnInfo.isAsync &&
              fnInfo.isEffectPolymorphic &&
              (expr.args.some(callbackIsAsync) ||
                (ectx.asyncMode && expr.args.some((a) => a.kind === "ident" && ectx.polyParamNames.has(a.name))));
            const target = needsAsyncCompanion ? `__spl_${name}$async` : `__spl_${name}`;
            const reifiedParams = reifiedGenericFns.get(name);
            const typeDescArgs = reifiedParams
              ? reifiedParams.map((_, idx) =>
                  expr.typeArgs?.[idx] ? emitTypeAstDesc(expr.typeArgs[idx], ectx.typeParamNames) : "__rt.DESC_OBJECT"
                )
              : [];
            const call = `${target}(${[...args, "__fx", ...typeDescArgs].join(", ")})`;
            return fnInfo.isAsync || needsAsyncCompanion ? `(await ${call})` : call;
          }

          // Calling a callback parameter inside an async companion of an effect-polymorphic HOF!
          if (ectx.asyncMode && ectx.polyParamNames.has(name)) {
            return `(await ${name}(${args.join(", ")}))`;
          }
        }
        return `(${emitExpr(expr.callee, ectx)})(${args.join(", ")})`;
      }

      case "block": {
        const asyncBlock = ectx.asyncMode && isAsyncExpr(expr, ectx.polyParamNames);
        const body = emitBlockBody(expr, ectx, true);
        return asyncBlock ? `(await (async () => {\n${body}\n})())` : `((() => {\n${body}\n})())`;
      }

      case "if_expr": {
        const asyncIf = ectx.asyncMode && isAsyncExpr(expr, ectx.polyParamNames);
        const cond = emitExpr(expr.cond, ectx);
        const thenBody = emitBlockBody(expr.thenBranch, ectx, true);
        const elseBody = expr.elseBranch
          ? expr.elseBranch.kind === "block"
            ? emitBlockBody(expr.elseBranch, ectx, true)
            : `return ${emitExpr(expr.elseBranch, ectx)};`
          : "return null;";
        const fnWrap = `if (${cond}) {\n${thenBody}\n} else {\n${elseBody}\n}`;
        return asyncIf ? `(await (async () => {\n${fnWrap}\n})())` : `((() => {\n${fnWrap}\n})())`;
      }

      case "match_expr": {
        const asyncMatch = ectx.asyncMode && isAsyncExpr(expr, ectx.polyParamNames);
        const scrutVar = freshTmp("__m");
        const scrutJs = emitExpr(expr.scrutinee, ectx);
        const armsJs = expr.arms
          .map((arm: MatchArm) => {
            const { cond, bindings } = emitPatternConditionAndBindings(arm.pattern, scrutVar, ectx);
            const guardCheck = arm.guard ? `if (${emitExpr(arm.guard, ectx)}) ` : "";
            return `if (${cond}) {\n${bindings.join("\n")}\n${guardCheck}return ${emitExpr(arm.body, ectx)};\n}`;
          })
          .join("\n");
        const body = `const ${scrutVar} = ${scrutJs};\n${armsJs}\nthrow new __rt.SplTrap("InternalInvariant", "Non-exhaustive match at runtime");`;
        return asyncMatch ? `(await (async () => {\n${body}\n})())` : `((() => {\n${body}\n})())`;
      }

      case "loop_expr": {
        const asyncLoop = ectx.asyncMode && isAsyncExpr(expr, ectx.polyParamNames);
        const body = emitBlockBody(expr.body, ectx, false);
        const code = `while (true) {\n${body}\n}\nreturn null;`;
        return asyncLoop ? `(await (async () => {\n${code}\n})())` : `((() => {\n${code}\n})())`;
      }

      case "while_expr": {
        const asyncWhile = ectx.asyncMode && isAsyncExpr(expr, ectx.polyParamNames);
        const cond = emitExpr(expr.cond, ectx);
        const body = emitBlockBody(expr.body, ectx, false);
        const code = `while (${cond}) {\n${body}\n}\nreturn null;`;
        return asyncWhile ? `(await (async () => {\n${code}\n})())` : `((() => {\n${code}\n})())`;
      }

      case "for_expr": {
        const asyncFor = ectx.asyncMode && isAsyncExpr(expr, ectx.polyParamNames);
        const iter = emitExpr(expr.iter, ectx);
        const nextVar = freshTmp("__next");
        const stepVar = freshTmp("__step");
        const body = emitBlockBody(expr.body, ectx, false);
        const code = `const ${nextVar} = __getIter(${iter}, __fx);\nwhile (true) {\nconst ${stepVar} = ${nextVar}();\nif (!__rt.isEnumTag(${stepVar}, "Option", "Some")) break;\nlet ${expr.binding} = ${stepVar}._values[0];\n${body}\n}\nreturn null;`;
        return asyncFor ? `(await (async () => {\n${code}\n})())` : `((() => {\n${code}\n})())`;
      }

      case "quantifier": {
        const domJs = emitExpr(expr.domain, ectx);
        const bodyJs = emitExpr(expr.body, ectx);
        const helper = expr.quant === "forall" ? "__rt.splForall" : "__rt.splExists";
        return `${helper}(${domJs}, (${expr.binding}) => (${bodyJs}))`;
      }

      case "return_expr":
        return `(() => { throw new __rt.SplEarlyReturn(${expr.value ? emitExpr(expr.value, ectx) : "null"}); })()`;

      case "break_expr":
        return "break";

      case "continue_expr":
        return "continue";

      case "lambda": {
        const lamAsync = isAsyncExpr(expr.body);
        const lamCtx: EmitCtx = { asyncMode: lamAsync, polyParamNames: new Set(), typeParamNames: ectx.typeParamNames };
        const pList = expr.params.map((p) => p.name).join(", ");
        const bodyJs = emitExpr(expr.body, lamCtx);
        return `(${lamAsync ? "async " : ""}(${pList}) => (${bodyJs}))`;
      }

      case "with_effects": {
        const asyncWith = ectx.asyncMode || isAsyncExpr(expr.body, ectx.polyParamNames);
        const overrides = `{ ${expr.handlers.map((h) => `${JSON.stringify(h.effectName)}: ${emitExpr(h.handlerExpr, ectx)}`).join(", ")} }`;
        const bodyJs = emitBlockBody(expr.body, { ...ectx, asyncMode: asyncWith }, true);
        if (asyncWith) {
          return `(await __rt.splWithEffects(__fx, ${overrides}, async (__fx) => {\n${bodyJs}\n}))`;
        }
        return `__rt.splWithEffects(__fx, ${overrides}, (__fx) => {\n${bodyJs}\n})`;
      }
    }
  };

  const emitBuiltinMethodCall = (
    id: string,
    obj: string,
    typeArgs: TypeAst[] | undefined,
    args: string[],
    rawArgs: Expr[],
    ectx: EmitCtx
  ): string => {
    switch (id) {
      case "object.meta":
        return `__rt.splMeta(${obj})`;
      case "object.type_name":
        return `__rt.splTypeName(${obj})`;
      case "object.to_string":
        return `__rt.splToString(${obj})`;
      case "ffi.to_js":
        return `__rt.splToJs(${obj})`;
      case "reflect.get_field":
        return `__rt.splReflectGetField(${obj}, ${args[0]})`;
      case "reflect.field_entries":
        return `__rt.splReflectFieldEntries(${obj})`;
      case "reflect.elements":
        return `__rt.splReflectElements(${obj})`;
      case "reflect.map_entries":
        return `__rt.splReflectMapEntries(${obj})`;
      case "reflect.enum_info":
        return `__rt.splReflectEnumInfo(${obj})`;
      case "conv.to": {
        const td = typeArgs?.[0] ? emitTypeAstDesc(typeArgs[0], ectx.typeParamNames) : "__rt.DESC_STRING";
        return `__rt.splFrom(${td}, ${obj})`;
      }
      case "conv.try_to": {
        const td = typeArgs?.[0] ? emitTypeAstDesc(typeArgs[0], ectx.typeParamNames) : "__rt.DESC_NUMBER";
        return `__rt.splTryFrom(${td}, ${obj})`;
      }
      case "numeric.is_zero":
        return `__rt.splIsZero(${obj})`;
      case "numeric.sign":
        return `__rt.splSign(${obj})`;
      case "numeric.abs":
        return `__rt.splAbs(${obj})`;
      case "num.checked_add":
      case "num.checked_sub":
      case "num.checked_mul":
      case "num.checked_div":
      case "num.checked_rem":
      case "num.checked_pow":
        return `__rt.checkedNum.${id.slice("num.checked_".length)}(${obj}, ${args[0]})`;
      case "num.checked_sqrt":
        return `__rt.stdMath.checked_sqrt(${obj})`;
      case "num.floor":
      case "num.ceil":
      case "num.round":
      case "num.sqrt":
        return `__rt.stdMath.${id.slice("num.".length)}(${obj})`;
      case "str.len":
        return `${obj}.length`;
      case "str.trim":
        return `${obj}.trim()`;
      case "str.to_upper":
        return `${obj}.toUpperCase()`;
      case "str.to_lower":
        return `${obj}.toLowerCase()`;
      case "str.split":
        return `__rt.splArray(__rt.DESC_STRING, ${obj}.split(${args[0]}))`;
      case "str.contains":
        return `${obj}.includes(${args[0]})`;
      case "str.starts_with":
        return `${obj}.startsWith(${args[0]})`;
      case "str.ends_with":
        return `${obj}.endsWith(${args[0]})`;
      case "arr.len":
        return `${obj}.length`;
      case "arr.push":
        return `(${obj}.push(${args[0]}), null)`;
      case "arr.pop":
        return `(${obj}.length === 0 ? __rt.None : __rt.Some(${obj}.pop()))`;
      case "arr.get":
        return `__rt.splIndexGet(${obj}, ${args[0]})`;
      case "arr.set":
        return `__rt.splIndexSet(${obj}, ${args[0]}, ${args[1]})`;
      case "arr.freeze":
        return `__rt.splArrayFreeze(${obj})`;
      case "roarr.len":
        return `${obj}.length`;
      case "roarr.get":
        return `__rt.splIndexGet(${obj}, ${args[0]})`;
      case "range.len":
        return `${obj}.len()`;
      case "iter.iter":
        return `__getIter(${obj}, __fx)`;
      case "iter.to_array":
        return `__rt.splToArray(${obj}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
      case "arr.map":
      case "iter.map": {
        const useAsync =
          (ectx.asyncMode && rawArgs[0]?.kind === "ident" && ectx.polyParamNames.has(rawArgs[0].name)) ||
          (rawArgs[0] && callbackIsAsync(rawArgs[0]));
        if (useAsync) {
          return `(await __rt.splMapAsync(${obj}, ${args[0]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)))`;
        }
        return `__rt.splMapSync(${obj}, ${args[0]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
      }
      case "arr.filter":
      case "iter.filter": {
        const useAsync =
          (ectx.asyncMode && rawArgs[0]?.kind === "ident" && ectx.polyParamNames.has(rawArgs[0].name)) ||
          (rawArgs[0] && callbackIsAsync(rawArgs[0]));
        if (useAsync) {
          return `(await __rt.splFilterAsync(${obj}, ${args[0]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)))`;
        }
        return `__rt.splFilterSync(${obj}, ${args[0]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
      }
      case "iter.reduce": {
        const useAsync =
          (ectx.asyncMode && rawArgs[1]?.kind === "ident" && ectx.polyParamNames.has(rawArgs[1].name)) ||
          (rawArgs[1] && callbackIsAsync(rawArgs[1]));
        if (useAsync) {
          return `(await __rt.splReduceAsync(${obj}, ${args[0]}, ${args[1]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)))`;
        }
        return `__rt.splReduceSync(${obj}, ${args[0]}, ${args[1]}, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx))`;
      }
      case "opt.is_some":
        return `__rt.isEnumTag(${obj}, "Option", "Some")`;
      case "opt.is_none":
        return `__rt.isEnumTag(${obj}, "Option", "None")`;
      case "opt.unwrap_or":
        return `(__rt.isEnumTag(${obj}, "Option", "Some") ? ${obj}._values[0] : ${args[0]})`;
      case "res.is_ok":
        return `__rt.isEnumTag(${obj}, "Result", "Ok")`;
      case "res.is_err":
        return `__rt.isEnumTag(${obj}, "Result", "Err")`;
      case "res.unwrap_or":
        return `(__rt.isEnumTag(${obj}, "Result", "Ok") ? ${obj}._values[0] : ${args[0]})`;
      case "map.get":
        return `${obj}.get(${args[0]})`;
      case "map.set":
        return `${obj}.set(${args[0]}, ${args[1]})`;
      case "map.has":
        return `${obj}.has(${args[0]})`;
      case "map.len":
        return `${obj}.len()`;
      case "set.add":
        return `${obj}.add(${args[0]})`;
      case "set.has":
        return `${obj}.has(${args[0]})`;
      case "set.len":
        return `${obj}.len()`;
      case "reflect.construct":
        return `${obj}.constructors[0].construct(${args[0]})`;
      default:
        return `${obj}.${id}(${args.join(", ")})`;
    }
  };

  // --- Emit Deferred Struct Descriptors (after emitExpr is initialized) ---
  for (const run of deferredStructFinalize) run();

  // --- Emit Inherent & Trait Impl Methods ---

  const emitFnWrapperBody = (body: BlockExpr, ectx: EmitCtx): string => {
    const inner = emitBlockBody(body, ectx, true);
    return `try {\n${inner}\n} catch (__err) {\n  if (__err instanceof __rt.SplEarlyReturn) return __err.value;\n  throw __err;\n}`;
  };

  for (const [typeName, methods] of checked.inherentMethods.entries()) {
    for (const [mName, fn] of methods.entries()) {
      const pNames = [...(fn.hasSelf ? ["self"] : []), ...fn.params.map((p) => p.name), "__fx = __rt.createDefaultFx()"];
      const asyncFlag = isAsyncExpr(fn.body);
      const bodyJs = emitFnWrapperBody(fn.body, { asyncMode: asyncFlag, polyParamNames: new Set(), typeParamNames: new Set() });
      lines.push(`${asyncFlag ? "async " : ""}function __inh_${typeName}__${mName}(${pNames.join(", ")}) {\n${bodyJs}\n}`);
    }
  }

  const traitDispatchEntries: string[] = [];
  for (const ti of checked.traitImpls) {
    for (const fn of ti.impl.methods) {
      const fnId = `__trait_${ti.traitName}__${ti.targetName}__${fn.name}`;
      const pNames = [...(fn.hasSelf ? ["self"] : []), ...fn.params.map((p) => p.name), "__fx = __rt.createDefaultFx()"];
      const asyncFlag = isAsyncExpr(fn.body);
      const bodyJs = emitFnWrapperBody(fn.body, { asyncMode: asyncFlag, polyParamNames: new Set(), typeParamNames: new Set() });
      lines.push(`${asyncFlag ? "async " : ""}function ${fnId}(${pNames.join(", ")}) {\n${bodyJs}\n}`);
      traitDispatchEntries.push(
        `  ${JSON.stringify(`${ti.traitName}::${fn.name}::${ti.targetName}`)}: ${fnId},`
      );
    }
  }

  lines.push(`const __TRAIT_TABLE = {\n${traitDispatchEntries.join("\n")}\n};`);
  lines.push(
    `function __dispatchTrait(traitName, methodName, self, args, __fx) { const tn = __rt.splTypeName(self).split("[")[0]; const fn = __TRAIT_TABLE[\`\${traitName}::\${methodName}::\${tn}\`]; if (!fn) throw new __rt.SplTrap("InternalInvariant", \`No impl of \${traitName}::\${methodName} for \${tn}\`); return fn(self, ...args, __fx); }`
  );
  lines.push(
    `function __getIter(iterable, __fx) { return __rt.splIter(iterable, (__t) => __dispatchTrait("Iterable", "iter", __t, [], __fx)); }`
  );

  // --- Emit Functions (with Dual Sync/$async Companions for Effect-Polymorphic HOFs §5.2) ---

  const exportedNames: string[] = [];
  const internalNames: string[] = [];

  for (const info of checked.functions.values()) {
    const fn = info.decl!;
    internalNames.push(info.name);
    const paramNames = fn.params.map((p) => p.name);
    const polyParamNames = new Set(
      info.params.filter((p) => p.type.kind === "fn" || p.type.kind === "var").map((p) => p.name)
    );
    const typeParamNames = new Set(info.typeParams);

    const effsSorted = Array.from(info.inferredEffects).sort();
    effectsManifest[info.name] = {
      isPub: info.isPub,
      isAsync: info.isAsync,
      isEffectPolymorphic: info.isEffectPolymorphic,
      effects: effsSorted,
    };

    const reifiedParams = reifiedGenericFns.get(info.name) ?? [];
    const typeSigParams = reifiedParams.map((tp) => `__type_${tp} = __rt.DESC_OBJECT`);
    const sigParams = [...paramNames, "__fx = __rt.createDefaultFx()", ...typeSigParams].join(", ");
    const syncBody = emitFnWrapperBody(fn.body, {
      asyncMode: info.isAsync,
      polyParamNames,
      typeParamNames,
    });
    lines.push(`${info.isAsync ? "async " : ""}function __spl_${info.name}(${sigParams}) {\n${syncBody}\n}`);

    // Dual-mode async companion for effect-polymorphic HOFs (§5.2)
    if (info.isEffectPolymorphic && !info.isAsync) {
      const asyncBody = emitFnWrapperBody(fn.body, {
        asyncMode: true,
        polyParamNames,
        typeParamNames,
      });
      lines.push(`async function __spl_${info.name}$async(${sigParams}) {\n${asyncBody}\n}`);
    }

    // Exported pub fn wrapped with FFI boundary validation (§8.1) + runtime `requires` check (VERIFICATION_SPEC §9.3)
    if (info.isPub) {
      exportedNames.push(info.name);
      const paramDescs = info.params.map((p) => emitTyDesc(p.type)).join(", ");
      const reqCheck =
        fn.contracts && fn.contracts.requires.length > 0
          ? `, (${paramNames.join(", ")}) => (${fn.contracts.requires
              .map((r) => emitExpr(r.expr, { asyncMode: false, polyParamNames: new Set(), typeParamNames }))
              .join(" && ")})`
          : "";
      lines.push(
        `const ${info.name} = __rt.splExportWrap(${JSON.stringify(info.name)}, [${paramDescs}], ${info.isAsync}, (...__args) => __spl_${info.name}(...__args, typeof __defaultFx !== "undefined" ? __defaultFx : __rt.createDefaultFx())${reqCheck});`
      );
      if (info.isEffectPolymorphic && !info.isAsync) {
        exportedNames.push(`${info.name}$async`);
        lines.push(
          `const ${info.name}$async = __rt.splExportWrap(${JSON.stringify(`${info.name}$async`)}, [${paramDescs}], true, (...__args) => __spl_${info.name}$async(...__args, typeof __defaultFx !== "undefined" ? __defaultFx : __rt.createDefaultFx())${reqCheck});`
        );
      }

      // .d.ts declaration
      const tpTs = info.typeParams.length > 0 ? `<${info.typeParams.join(", ")}>` : "";
      const paramsTs = info.params.map((p) => `${p.name}: ${tyToTs(p.type, checked)}`).join(", ");
      const retTs = tyToTs(info.retType, checked);
      dtsLines.push(`export function ${info.name}${tpTs}(${paramsTs}): ${info.isAsync ? `Promise<${retTs}>` : retTs};`);
      if (info.isEffectPolymorphic && !info.isAsync) {
        dtsLines.push(`export function ${info.name}$async${tpTs}(${paramsTs}): Promise<${retTs}>;`);
      }
    }
  }

  // --- Emit Registered Tests (§5.3) ---
  lines.push("const __tests = [");
  for (const t of checked.tests) {
    const bodyJs = emitFnWrapperBody(t.body, { asyncMode: true, polyParamNames: new Set(), typeParamNames: new Set() });
    lines.push(
      `  { name: ${JSON.stringify(t.name)}, run: async (__fx = __rt.createDeniedTestFx()) => {\n${bodyJs}\n  } },`
    );
  }
  lines.push("];");

  const coreBody = lines.join("\n\n");

  const esmJs = [
    `// Generated by SPL v6 Compiler (module: ${checked.moduleName})`,
    `import * as __rt from ${JSON.stringify(runtimeImport)};`,
    "",
    coreBody,
    "",
    exportedNames.length > 0 ? `export { ${exportedNames.join(", ")} };` : "",
    "export { __tests };",
  ]
    .filter(Boolean)
    .join("\n");

  const bodyJs = [
    coreBody,
    `return {`,
    `  exports: { ${exportedNames.join(", ")} },`,
    `  internal: { ${internalNames.map((n) => `${n}: __spl_${n}`).join(", ")} },`,
    `  descriptors: { ${emittedDescs.map((n) => `${n}: __DESC_${n}`).join(", ")} },`,
    `  tests: __tests,`,
    `};`,
  ].join("\n\n");

  const dts = [
    `// Generated by SPL v6 Compiler (module: ${checked.moduleName})`,
    ...dtsLines,
    "",
  ].join("\n");

  return { js: esmJs, bodyJs, dts, effectsManifest };
}

function typeAstToTs(ast: TypeAst): string {
  switch (ast.kind) {
    case "t_prim":
      switch (ast.name) {
        case "Null":
          return "null";
        case "Object":
          return "unknown";
        case "Never":
          return "never";
        case "JsValue":
          return "unknown";
        default:
          return ast.name;
      }
    case "t_array":
      return `Array<${typeAstToTs(ast.elem)}>`;
    case "t_readonly_array":
      return `ReadonlyArray<${typeAstToTs(ast.elem)}>`;
    case "t_tuple":
      return `[${ast.elems.map(typeAstToTs).join(", ")}]`;
    case "t_union":
      return ast.members.map(typeAstToTs).join(" | ");
    case "t_intersection":
      return ast.members.map(typeAstToTs).join(" & ");
    case "t_record":
      return `{ ${ast.fields.map((f) => `${f.mode === "readonly" ? "readonly " : ""}${f.name}: ${typeAstToTs(f.type)}`).join("; ")} }`;
    case "t_fn":
      return `(${ast.params.map((p, i) => `arg${i}: ${typeAstToTs(p)}`).join(", ")}) => ${typeAstToTs(ast.ret)}`;
    case "t_named":
      if (ast.name === "Option") {
        const inner = ast.typeArgs[0] ? typeAstToTs(ast.typeArgs[0]) : "unknown";
        return `{ tag: "Some"; values: [${inner}] } | { tag: "None" }`;
      }
      if (ast.name === "Result") {
        const ok = ast.typeArgs[0] ? typeAstToTs(ast.typeArgs[0]) : "unknown";
        const err = ast.typeArgs[1] ? typeAstToTs(ast.typeArgs[1]) : "unknown";
        return `{ tag: "Ok"; values: [${ok}] } | { tag: "Err"; values: [${err}] }`;
      }
      return ast.typeArgs.length > 0 ? `${ast.name}<${ast.typeArgs.map(typeAstToTs).join(", ")}>` : ast.name;
  }
}

function tyToTs(ty: Ty, checked: CheckedProgram): string {
  const r = checked.solver.resolvePositive(ty);
  switch (r.kind) {
    case "top":
      return "unknown";
    case "bot":
      return "never";
    case "js_value":
      return "unknown";
    case "js_ref":
      return tyToTs(r.inner, checked);
    case "prim":
      return r.name === "Null" ? "null" : r.name;
    case "iface":
      return r.name === "Numeric" ? "number | bigint" : "unknown";
    case "array":
      return `Array<${tyToTs(r.elem, checked)}>`;
    case "readonly_array":
      return `ReadonlyArray<${tyToTs(r.elem, checked)}>`;
    case "tuple":
      return `[${r.elems.map((e) => tyToTs(e, checked)).join(", ")}]`;
    case "union":
      return r.members.map((m) => tyToTs(m, checked)).join(" | ");
    case "inter":
      return r.members.map((m) => tyToTs(m, checked)).join(" & ");
    case "struct":
      return r.typeArgs.length > 0 ? `${r.name}<${r.typeArgs.map((a) => tyToTs(a, checked)).join(", ")}>` : r.name;
    case "enum":
      if (r.name === "Option") {
        const inner = r.typeArgs[0] ? tyToTs(r.typeArgs[0], checked) : "unknown";
        return `{ tag: "Some"; values: [${inner}] } | { tag: "None" }`;
      }
      if (r.name === "Result") {
        const ok = r.typeArgs[0] ? tyToTs(r.typeArgs[0], checked) : "unknown";
        const err = r.typeArgs[1] ? tyToTs(r.typeArgs[1], checked) : "unknown";
        return `{ tag: "Ok"; values: [${ok}] } | { tag: "Err"; values: [${err}] }`;
      }
      return r.name;
    case "record": {
      const fs: string[] = [];
      for (const [k, fp] of r.fields.entries()) {
        const ft = fp.read ?? fp.write ?? { kind: "top" as const };
        fs.push(`${fp.write ? "" : "readonly "}${k}: ${tyToTs(ft, checked)}`);
      }
      return `{ ${fs.join("; ")} }`;
    }
    case "fn":
      return `(${r.params.map((p, i) => `arg${i}: ${tyToTs(p, checked)}`).join(", ")}) => ${tyToTs(r.ret, checked)}`;
    case "param":
      return r.name;
    default:
      return formatTy(r) === "Object" ? "unknown" : "unknown";
  }
}
