import {
  BinaryOp,
  BlockExpr,
  ContractClausesAst,
  EffectDecl,
  EnsuresClauseAst,
  EnumDecl,
  EnumVariantAst,
  EnumVariantPayloadAst,
  Expr,
  ExternFnDecl,
  FnDecl,
  ImplDecl,
  ImportDecl,
  LValue,
  LoopContractsAst,
  MatchArm,
  ParamAst,
  Pattern,
  ProgramAst,
  RecordFieldTypeAst,
  Span,
  SplCompileError,
  Stmt,
  StructDecl,
  StructFieldAst,
  TemplatePart,
  TestDecl,
  TopDecl,
  TraitDecl,
  TraitMethodSig,
  TypeAliasDecl,
  TypeAst,
  TypeParamAst,
  TypeRefAst,
  UnaryOp,
} from "./ast.js";
import { Token, tokenize } from "./lexer.js";

const BINARY_OPS = new Set<string>([
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "and",
  "or",
]);

const COMPARISON_OPS = new Set<string>(["==", "!=", "<", "<=", ">", ">="]);

const PRIM_TYPES = new Set([
  "number",
  "string",
  "boolean",
  "bigint",
  "symbol",
  "Null",
  "Object",
  "Never",
  "JsValue",
]);

function mergeSpan(a: Span, b: Span): Span {
  return { line: a.line, col: a.col, offset: a.offset, endOffset: b.endOffset };
}

export function parse(source: string): ProgramAst {
  const tokens = tokenize(source);
  let pos = 0;

  const peek = (off = 0): Token => tokens[Math.min(pos + off, tokens.length - 1)];
  const prev = (): Token => tokens[Math.max(0, pos - 1)];

  const fail = (message: string, tok = peek(), code = "E_PARSE"): never => {
    throw new SplCompileError([{ code, message, span: tok.span }]);
  };

  const at = (kind: Token["kind"], value?: string): boolean => {
    const t = peek();
    return t.kind === kind && (value === undefined || t.value === value);
  };

  const atValue = (value: string): boolean => peek().value === value && peek().kind !== "STRING" && peek().kind !== "TEMPLATE_TEXT";

  const eat = (kind: Token["kind"], value?: string): Token | undefined => {
    if (at(kind, value)) {
      return tokens[pos++];
    }
    return undefined;
  };

  const expect = (kind: Token["kind"], value?: string, desc?: string): Token => {
    const t = eat(kind, value);
    if (!t) {
      fail(`Expected ${desc ?? (value ? `'${value}'` : kind)}, found '${peek().value || peek().kind}'`);
    }
    return t!;
  };

  const expectIdent = (desc = "identifier"): Token => {
    const t = peek();
    if (t.kind === "IDENT") {
      pos++;
      return t;
    }
    return fail(`Expected ${desc}, found '${t.value || t.kind}'`, t);
  };

  const expectMemberIdent = (desc = "field or method name"): Token => {
    const t = peek();
    if (t.kind === "IDENT" || t.kind === "KW") {
      pos++;
      return t;
    }
    return fail(`Expected ${desc}, found '${t.value || t.kind}'`, t);
  };

  // --- Top-Level Program ---

  const parseProgram = (): ProgramAst => {
    const startSpan = peek().span;
    let moduleName: string | undefined;
    if (eat("KW", "module")) {
      moduleName = expectIdent("module name").value;
      expect("PUNCT", ";");
    }

    const imports: ImportDecl[] = [];
    while (at("KW", "import")) {
      imports.push(parseImport());
    }

    const decls: TopDecl[] = [];
    while (!at("EOF")) {
      decls.push(parseTopDecl());
    }

    return {
      moduleName,
      imports,
      decls,
      span: mergeSpan(startSpan, prev().span),
    };
  };

  const parseImport = (): ImportDecl => {
    const start = expect("KW", "import").span;
    const path: string[] = [expectIdent("module path").value];
    let items: string[] | undefined;
    let alias: string | undefined;

    while (eat("PUNCT", "::")) {
      if (eat("PUNCT", "{")) {
        items = [];
        if (!at("PUNCT", "}")) {
          do {
            items.push(expectIdent("imported symbol").value);
          } while (eat("PUNCT", ",") && !at("PUNCT", "}"));
        }
        expect("PUNCT", "}");
        break;
      }
      path.push(expectIdent("module segment").value);
    }

    if (eat("KW", "as")) {
      alias = expectIdent("import alias").value;
    }
    const end = expect("PUNCT", ";").span;
    return { kind: "import", path, items, alias, span: mergeSpan(start, end) };
  };

  const parseTopDecl = (): TopDecl => {
    const isPub = Boolean(eat("KW", "pub"));
    const tok = peek();
    if (tok.kind === "KW") {
      switch (tok.value) {
        case "readonly":
          return parseStructDecl(isPub, true);
        case "struct":
          return parseStructDecl(isPub, false);
        case "enum":
          return parseEnumDecl(isPub);
        case "trait":
          return parseTraitDecl(isPub);
        case "impl":
          if (isPub) fail("'pub' is not allowed on 'impl' blocks", tok);
          return parseImplDecl();
        case "async":
          if (peek(1).kind === "KW" && peek(1).value === "effect") {
            return parseEffectDecl(isPub);
          }
          if (peek(1).kind === "KW" && peek(1).value === "extern") {
            return parseExternFnDecl(isPub);
          }
          fail("'async' is only valid on 'effect' or 'extern fn' declarations (functions infer async automatically)", tok);
        case "effect":
          return parseEffectDecl(isPub);
        case "type":
          return parseTypeAliasDecl(isPub);
        case "extern":
          return parseExternFnDecl(isPub);
        case "fn":
          return parseFnDecl(isPub, false);
        case "test":
          if (isPub) fail("'pub' is not allowed on 'test' declarations", tok);
          return parseTestDecl();
      }
    }
    return fail(`Unexpected token '${tok.value || tok.kind}' at top level`, tok);
  };

  const parseTypeParams = (): TypeParamAst[] => {
    if (!eat("PUNCT", "[")) return [];
    const params: TypeParamAst[] = [];
    if (!at("PUNCT", "]")) {
      do {
        const nameTok = expectIdent("type parameter");
        const bounds: TypeRefAst[] = [];
        if (eat("PUNCT", ":")) {
          bounds.push(parseTypeRef());
          while (eat("OP", "+")) {
            bounds.push(parseTypeRef());
          }
        }
        params.push({ name: nameTok.value, bounds, span: mergeSpan(nameTok.span, prev().span) });
      } while (eat("PUNCT", ",") && !at("PUNCT", "]"));
    }
    expect("PUNCT", "]");
    return params;
  };

  const parseTypeRef = (): TypeRefAst => {
    const nameTok = expectIdent("trait or type name");
    const typeArgs: TypeAst[] = [];
    if (eat("PUNCT", "[")) {
      if (!at("PUNCT", "]")) {
        do {
          typeArgs.push(parseType());
        } while (eat("PUNCT", ",") && !at("PUNCT", "]"));
      }
      expect("PUNCT", "]");
    }
    return { name: nameTok.value, typeArgs, span: mergeSpan(nameTok.span, prev().span) };
  };

  const parseStructFields = (): StructFieldAst[] => {
    expect("PUNCT", "{");
    const fields: StructFieldAst[] = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      const fName = expectIdent("field name");
      expect("PUNCT", ":");
      const fType = parseType();
      fields.push({ name: fName.value, type: fType, span: mergeSpan(fName.span, fType.span) });
      if (!eat("PUNCT", ",")) break;
    }
    expect("PUNCT", "}");
    return fields;
  };

  const parseFnContracts = (): ContractClausesAst | undefined => {
    const requires: Array<{ expr: Expr; span: Span }> = [];
    const ensures: EnsuresClauseAst[] = [];
    const modifies: Array<{ target: Expr; span: Span }> = [];
    const decreases: Array<{ exprs: Expr[]; span: Span }> = [];

    while (peek().kind === "IDENT") {
      const kw = peek().value;
      if (kw === "requires") {
        const start = tokens[pos++].span;
        const expr = parseExpr();
        requires.push({ expr, span: mergeSpan(start, expr.span) });
      } else if (kw === "ensures") {
        const start = tokens[pos++].span;
        let binder: string | undefined;
        if (
          at("PUNCT", "(") &&
          peek(1).kind === "IDENT" &&
          peek(2).kind === "PUNCT" &&
          peek(2).value === ")" &&
          peek(3).kind === "PUNCT" &&
          peek(3).value === "=>"
        ) {
          pos++; // (
          binder = tokens[pos++].value;
          pos++; // )
          pos++; // =>
        }
        const expr = parseExpr();
        ensures.push({ binder, expr, span: mergeSpan(start, expr.span) });
      } else if (kw === "modifies") {
        const start = tokens[pos++].span;
        do {
          const target = parseExpr();
          modifies.push({ target, span: mergeSpan(start, target.span) });
        } while (eat("PUNCT", ","));
      } else if (kw === "decreases") {
        const start = tokens[pos++].span;
        const exprs: Expr[] = [];
        do {
          exprs.push(parseExpr());
        } while (eat("PUNCT", ","));
        decreases.push({ exprs, span: mergeSpan(start, exprs[exprs.length - 1].span) });
      } else {
        break;
      }
    }

    if (requires.length === 0 && ensures.length === 0 && modifies.length === 0 && decreases.length === 0) {
      return undefined;
    }
    return { requires, ensures, modifies, decreases };
  };

  const parseLoopContracts = (): LoopContractsAst | undefined => {
    const invariants: Array<{ expr: Expr; span: Span }> = [];
    const decreases: Array<{ exprs: Expr[]; span: Span }> = [];

    while (peek().kind === "IDENT") {
      const kw = peek().value;
      if (kw === "invariant") {
        const start = tokens[pos++].span;
        const expr = parseExpr();
        invariants.push({ expr, span: mergeSpan(start, expr.span) });
      } else if (kw === "decreases") {
        const start = tokens[pos++].span;
        const exprs: Expr[] = [];
        do {
          exprs.push(parseExpr());
        } while (eat("PUNCT", ","));
        decreases.push({ exprs, span: mergeSpan(start, exprs[exprs.length - 1].span) });
      } else {
        break;
      }
    }

    if (invariants.length === 0 && decreases.length === 0) {
      return undefined;
    }
    return { invariants, decreases };
  };

  const parseStructDecl = (isPub: boolean, isReadonly: boolean): StructDecl => {
    const start = isReadonly ? expect("KW", "readonly").span : peek().span;
    expect("KW", "struct");
    const name = expectIdent("struct name").value;
    const typeParams = parseTypeParams();
    expect("PUNCT", "{");
    const fields: StructFieldAst[] = [];
    const invariants: Array<{ expr: Expr; span: Span }> = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      if (
        peek().kind === "IDENT" &&
        peek().value === "invariant" &&
        !(peek(1).kind === "PUNCT" && peek(1).value === ":")
      ) {
        const invStart = tokens[pos++].span;
        const expr = parseExpr();
        invariants.push({ expr, span: mergeSpan(invStart, expr.span) });
        if (!eat("PUNCT", ",") && !eat("PUNCT", ";")) {
          if (!at("PUNCT", "}")) break;
        }
        continue;
      }
      const fName = expectIdent("field name");
      expect("PUNCT", ":");
      const fType = parseType();
      fields.push({ name: fName.value, type: fType, span: mergeSpan(fName.span, fType.span) });
      if (!eat("PUNCT", ",")) break;
    }
    expect("PUNCT", "}");
    return {
      kind: "struct",
      isPub,
      isReadonly: isReadonly || undefined,
      name,
      typeParams,
      fields,
      invariants: invariants.length > 0 ? invariants : undefined,
      span: mergeSpan(start, prev().span),
    };
  };

  const parseEnumDecl = (isPub: boolean): EnumDecl => {
    const start = expect("KW", "enum").span;
    const name = expectIdent("enum name").value;
    const typeParams = parseTypeParams();
    expect("PUNCT", "{");
    const variants: EnumVariantAst[] = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      const vName = expectIdent("variant name");
      let payload: EnumVariantPayloadAst = { kind: "unit" };
      if (eat("PUNCT", "(")) {
        const types: TypeAst[] = [];
        if (!at("PUNCT", ")")) {
          do {
            types.push(parseType());
          } while (eat("PUNCT", ",") && !at("PUNCT", ")"));
        }
        expect("PUNCT", ")");
        payload = { kind: "tuple", types };
      } else if (at("PUNCT", "{")) {
        payload = { kind: "struct", fields: parseStructFields() };
      }
      variants.push({ name: vName.value, payload, span: mergeSpan(vName.span, prev().span) });
      if (!eat("PUNCT", ",")) break;
    }
    const end = expect("PUNCT", "}").span;
    return { kind: "enum", isPub, name, typeParams, variants, span: mergeSpan(start, end) };
  };

  const parseTraitMethodSig = (allowSelf: boolean): TraitMethodSig => {
    const start = expect("KW", "fn").span;
    const name = expectIdent("method name").value;
    const typeParams = parseTypeParams();
    const { hasSelf, params } = parseParamList(allowSelf, true);
    const { effectCap, retType } = parseReturnSig(true);
    const contracts = parseFnContracts();
    const end = expect("PUNCT", ";").span;
    return {
      name,
      typeParams,
      hasSelf,
      params,
      effectCap,
      retType: retType!,
      contracts,
      span: mergeSpan(start, end),
    };
  };

  const parseTraitDecl = (isPub: boolean): TraitDecl => {
    const start = expect("KW", "trait").span;
    const name = expectIdent("trait name").value;
    const typeParams = parseTypeParams();
    const superTraits: TypeRefAst[] = [];
    if (eat("PUNCT", ":")) {
      superTraits.push(parseTypeRef());
      while (eat("OP", "+")) {
        superTraits.push(parseTypeRef());
      }
    }
    expect("PUNCT", "{");
    const assocTypes: string[] = [];
    const methods: TraitMethodSig[] = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      if (eat("KW", "type")) {
        assocTypes.push(expectIdent("associated type name").value);
        expect("PUNCT", ";");
      } else {
        methods.push(parseTraitMethodSig(true));
      }
    }
    const end = expect("PUNCT", "}").span;
    return { kind: "trait", isPub, name, typeParams, superTraits, assocTypes, methods, span: mergeSpan(start, end) };
  };

  const parseImplDecl = (): ImplDecl => {
    const start = expect("KW", "impl").span;
    const typeParams = parseTypeParams();

    // Parse either `impl Trait[Args] for TargetType` or `impl TargetType`
    let traitRef: TypeRefAst | undefined;
    let targetType: TypeAst;

    const saved = pos;
    let parsedAsTrait = false;
    if (peek().kind === "IDENT") {
      try {
        const candidate = parseTypeRef();
        if (eat("KW", "for")) {
          traitRef = candidate;
          targetType = parseType();
          parsedAsTrait = true;
        }
      } catch {
        // backtrack
      }
    }
    if (!parsedAsTrait) {
      pos = saved;
      targetType = parseType();
    }

    expect("PUNCT", "{");
    const assocBindings: Array<{ name: string; type: TypeAst; span: Span }> = [];
    const methods: FnDecl[] = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      if (eat("KW", "type")) {
        const aStart = prev().span;
        const aName = expectIdent("associated type name").value;
        expect("OP", "=");
        const aType = parseType();
        const aEnd = expect("PUNCT", ";").span;
        assocBindings.push({ name: aName, type: aType, span: mergeSpan(aStart, aEnd) });
      } else {
        const mPub = Boolean(eat("KW", "pub"));
        methods.push(parseFnDecl(mPub, true));
      }
    }
    const end = expect("PUNCT", "}").span;
    return {
      kind: "impl",
      typeParams,
      traitRef,
      targetType: targetType!,
      assocBindings,
      methods,
      span: mergeSpan(start, end),
    };
  };

  const parseEffectDecl = (isPub: boolean): EffectDecl => {
    const start = peek().span;
    const isAsync = Boolean(eat("KW", "async"));
    expect("KW", "effect");
    const name = expectIdent("effect name").value;
    expect("PUNCT", "{");
    const methods: TraitMethodSig[] = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      methods.push(parseTraitMethodSig(false));
    }
    const end = expect("PUNCT", "}").span;
    return { kind: "effect", isPub, isAsync, name, methods, span: mergeSpan(start, end) };
  };

  const parseTypeAliasDecl = (isPub: boolean): TypeAliasDecl => {
    const start = expect("KW", "type").span;
    const name = expectIdent("type alias name").value;
    const typeParams = parseTypeParams();
    expect("OP", "=");
    const target = parseType();
    const end = expect("PUNCT", ";").span;
    return { kind: "type_alias", isPub, name, typeParams, target, span: mergeSpan(start, end) };
  };

  const parseExternFnDecl = (isPub: boolean): ExternFnDecl => {
    const start = peek().span;
    const isAsync = Boolean(eat("KW", "async"));
    expect("KW", "extern");
    const isAsyncAfter = Boolean(eat("KW", "async"));
    expect("KW", "fn");
    const name = expectIdent("extern fn name").value;
    const { params } = parseParamList(false, true);
    expect("PUNCT", "->");
    const retType = parseType();
    let jsName = name;
    if (eat("OP", "=")) {
      jsName = expect("STRING", undefined, "JS binding name").value;
    }
    const contracts = parseFnContracts();
    const end = expect("PUNCT", ";").span;
    return {
      kind: "extern_fn",
      isPub,
      isAsync: isAsync || isAsyncAfter,
      name,
      jsName,
      params,
      retType,
      contracts,
      span: mergeSpan(start, end),
    };
  };

  const parseParamList = (
    allowSelf: boolean,
    requireTypes: boolean
  ): { hasSelf: boolean; params: ParamAst[] } => {
    expect("PUNCT", "(");
    let hasSelf = false;
    const params: ParamAst[] = [];
    if (!at("PUNCT", ")")) {
      let first = true;
      do {
        if (first && allowSelf && peek().kind === "IDENT" && peek().value === "self" && !at("PUNCT", ":")) {
          // Check next token isn't ':'
          if (peek(1).value !== ":") {
            pos++;
            hasSelf = true;
            first = false;
            continue;
          }
        }
        first = false;
        const pName = expectIdent("parameter name");
        let pType: TypeAst | undefined;
        if (eat("PUNCT", ":")) {
          pType = parseType();
        } else if (requireTypes) {
          fail(`Parameter '${pName.value}' requires a type annotation`, pName);
        }
        params.push({ name: pName.value, type: pType, span: mergeSpan(pName.span, pType ? pType.span : pName.span) });
      } while (eat("PUNCT", ",") && !at("PUNCT", ")"));
    }
    expect("PUNCT", ")");
    return { hasSelf, params };
  };

  const parseReturnSig = (
    required: boolean
  ): { effectCap?: string[]; retType?: TypeAst } => {
    // Supports: `-> RetType` or `-[e1, e2]-> RetType`
    if (at("OP", "-") && peek(1).kind === "PUNCT" && peek(1).value === "[") {
      pos += 2; // consume `-` `[`
      const effects: string[] = [];
      if (!at("PUNCT", "]")) {
        do {
          effects.push(expectIdent("effect name").value);
        } while (eat("PUNCT", ",") && !at("PUNCT", "]"));
      }
      expect("PUNCT", "]");
      expect("PUNCT", "->");
      const retType = parseType();
      return { effectCap: effects, retType };
    }
    if (eat("PUNCT", "->")) {
      const retType = parseType();
      return { retType };
    }
    if (required) {
      fail("Expected return type '-> Type'");
    }
    return {};
  };

  const parseFnDecl = (isPub: boolean, allowSelf: boolean): FnDecl => {
    const start = expect("KW", "fn").span;
    const name = expectIdent("function name").value;
    const typeParams = parseTypeParams();
    const { hasSelf, params } = parseParamList(allowSelf, false);
    const { effectCap, retType } = parseReturnSig(false);
    const contracts = parseFnContracts();
    const body = parseBlock();
    return {
      kind: "fn",
      isPub,
      name,
      typeParams,
      hasSelf,
      params,
      effectCap,
      retType,
      contracts,
      body,
      span: mergeSpan(start, body.span),
    };
  };

  const parseTestDecl = (): TestDecl => {
    const start = expect("KW", "test").span;
    const name = expect("STRING", undefined, "test name").value;
    const body = parseBlock();
    return { kind: "test", name, body, span: mergeSpan(start, body.span) };
  };

  // --- Type Parsing ---

  const parseType = (): TypeAst => parseUnionType();

  const parseUnionType = (): TypeAst => {
    const first = parseIntersectionType();
    if (!at("OP", "|")) return first;
    const members: TypeAst[] = [first];
    while (eat("OP", "|")) {
      members.push(parseIntersectionType());
    }
    return { kind: "t_union", members, span: mergeSpan(first.span, members[members.length - 1].span) };
  };

  const parseIntersectionType = (): TypeAst => {
    const first = parsePrimaryType();
    if (!at("OP", "&")) return first;
    const members: TypeAst[] = [first];
    while (eat("OP", "&")) {
      members.push(parsePrimaryType());
    }
    return { kind: "t_intersection", members, span: mergeSpan(first.span, members[members.length - 1].span) };
  };

  const parsePrimaryType = (): TypeAst => {
    const tok = peek();

    // Parenthesized type, tuple type `(A, B)`, or function type `(A, B) -[E]-> R`
    if (eat("PUNCT", "(")) {
      const start = tok.span;
      const items: TypeAst[] = [];
      let trailingComma = false;
      if (!at("PUNCT", ")")) {
        do {
          if (at("PUNCT", ")")) {
            trailingComma = true;
            break;
          }
          items.push(parseType());
        } while (eat("PUNCT", ","));
      }
      const closeSpan = expect("PUNCT", ")").span;

      // Check for function arrow `->` or `-[E]->`
      if (at("PUNCT", "->") || (at("OP", "-") && peek(1).value === "[")) {
        const { effectCap, retType } = parseReturnSig(true);
        return {
          kind: "t_fn",
          params: items,
          effects: effectCap,
          ret: retType!,
          span: mergeSpan(start, retType!.span),
        };
      }

      if (items.length === 1 && !trailingComma) {
        return items[0];
      }
      return { kind: "t_tuple", elems: items, span: mergeSpan(start, closeSpan) };
    }

    // Structural / row-polymorphic record type `{ a: T, readonly b: U, .. }`
    if (eat("PUNCT", "{")) {
      const start = tok.span;
      const fields: RecordFieldTypeAst[] = [];
      let open = false;
      while (!at("PUNCT", "}") && !at("EOF")) {
        if (eat("PUNCT", "..")) {
          open = true;
          eat("PUNCT", ",");
          break;
        }
        const fStart = peek().span;
        let mode: "mut" | "readonly" = "mut";
        if (eat("KW", "readonly")) mode = "readonly";
        else if (eat("KW", "mut")) mode = "mut";
        const fName = expectIdent("record field name");
        expect("PUNCT", ":");
        const fType = parseType();
        fields.push({ name: fName.value, type: fType, mode, span: mergeSpan(fStart, fType.span) });
        if (!eat("PUNCT", ",")) break;
      }
      const end = expect("PUNCT", "}").span;
      return { kind: "t_record", fields, open, span: mergeSpan(start, end) };
    }

    // Primitive or Named / Generic Type
    if (tok.kind === "IDENT" || (tok.kind === "KW" && tok.value === "null")) {
      pos++;
      if (tok.value === "null" || PRIM_TYPES.has(tok.value)) {
        const primName = tok.value === "null" ? "Null" : (tok.value as Extract<TypeAst, { kind: "t_prim" }>["name"]);
        return { kind: "t_prim", name: primName, span: tok.span };
      }
      if (tok.value === "Array" && eat("PUNCT", "[")) {
        const elem = parseType();
        const end = expect("PUNCT", "]").span;
        return { kind: "t_array", elem, span: mergeSpan(tok.span, end) };
      }
      if (tok.value === "ReadonlyArray" && eat("PUNCT", "[")) {
        const elem = parseType();
        const end = expect("PUNCT", "]").span;
        return { kind: "t_readonly_array", elem, span: mergeSpan(tok.span, end) };
      }
      const typeArgs: TypeAst[] = [];
      if (eat("PUNCT", "[")) {
        if (!at("PUNCT", "]")) {
          do {
            typeArgs.push(parseType());
          } while (eat("PUNCT", ",") && !at("PUNCT", "]"));
        }
        expect("PUNCT", "]");
      }
      // Associated type projection `Self.Err`
      let name = tok.value;
      if (eat("PUNCT", ".")) {
        name = `${name}.${expectIdent("associated type").value}`;
      }
      return { kind: "t_named", name, typeArgs, span: mergeSpan(tok.span, prev().span) };
    }

    return fail(`Expected type, found '${tok.value || tok.kind}'`, tok);
  };

  // --- Blocks & Statements ---

  const parseBlock = (): BlockExpr => {
    const start = expect("PUNCT", "{").span;
    const stmts: Stmt[] = [];
    let tail: Expr | undefined;

    while (!at("PUNCT", "}") && !at("EOF")) {
      if (at("KW", "let")) {
        const lStart = expect("KW", "let").span;
        const name = expectIdent("variable name").value;
        let type: TypeAst | undefined;
        if (eat("PUNCT", ":")) {
          type = parseType();
        }
        expect("OP", "=");
        const init = parseExpr();
        const end = expect("PUNCT", ";").span;
        stmts.push({ kind: "let_stmt", name, type, init, span: mergeSpan(lStart, end) });
        continue;
      }

      const expr = parseExpr();

      // Check assignment statement `lvalue = expr;`
      if (eat("OP", "=")) {
        const lv = exprToLValue(expr);
        const value = parseExpr();
        const end = expect("PUNCT", ";").span;
        stmts.push({ kind: "assign_stmt", target: lv, value, span: mergeSpan(expr.span, end) });
        continue;
      }

      if (eat("PUNCT", ";")) {
        stmts.push({ kind: "expr_stmt", expr, span: mergeSpan(expr.span, prev().span) });
        continue;
      }

      // Block-like control expressions (if / match / loop / while / for / with_effects) can act as statements without ';' if more items follow
      if (!at("PUNCT", "}")) {
        if (isBlockLikeExpr(expr)) {
          stmts.push({ kind: "expr_stmt", expr, span: expr.span });
          continue;
        }
        fail("Expected ';' or '}' after expression in block", peek());
      }

      tail = expr;
      break;
    }

    const end = expect("PUNCT", "}").span;
    return { kind: "block", stmts, tail, span: mergeSpan(start, end) };
  };

  const isBlockLikeExpr = (expr: Expr): boolean =>
    expr.kind === "if_expr" ||
    expr.kind === "match_expr" ||
    expr.kind === "loop_expr" ||
    expr.kind === "while_expr" ||
    expr.kind === "for_expr" ||
    expr.kind === "with_effects" ||
    expr.kind === "block";

  const exprToLValue = (expr: Expr): LValue => {
    if (expr.kind === "ident") {
      return { kind: "lv_ident", name: expr.name, span: expr.span };
    }
    if (expr.kind === "field") {
      return { kind: "lv_field", object: expr.object, field: expr.field, span: expr.span };
    }
    if (expr.kind === "index") {
      return { kind: "lv_index", object: expr.object, index: expr.index, span: expr.span };
    }
    return fail("Invalid assignment target", { kind: "IDENT", value: "", span: expr.span });
  };

  // --- Expressions (with Pony/Pyret Flat Binary Operators §3.3) ---

  const parseExpr = (): Expr => {
    const tok = peek();
    if (tok.kind === "KW") {
      switch (tok.value) {
        case "return": {
          pos++;
          let value: Expr | undefined;
          if (!at("PUNCT", ";") && !at("PUNCT", "}") && !at("PUNCT", ",")) {
            value = parseExpr();
          }
          return { kind: "return_expr", value, span: mergeSpan(tok.span, value ? value.span : tok.span) };
        }
        case "break":
          pos++;
          return { kind: "break_expr", span: tok.span };
        case "continue":
          pos++;
          return { kind: "continue_expr", span: tok.span };
        case "loop": {
          pos++;
          const contracts = parseLoopContracts();
          const body = parseBlock();
          return { kind: "loop_expr", contracts, body, span: mergeSpan(tok.span, body.span) };
        }
        case "while": {
          pos++;
          const cond = parseExpr();
          const contracts = parseLoopContracts();
          const body = parseBlock();
          return { kind: "while_expr", cond, contracts, body, span: mergeSpan(tok.span, body.span) };
        }
        case "for": {
          pos++;
          const binding = expectIdent("loop variable").value;
          expect("KW", "in");
          const iter = parseExpr();
          const contracts = parseLoopContracts();
          const body = parseBlock();
          return { kind: "for_expr", binding, iter, contracts, body, span: mergeSpan(tok.span, body.span) };
        }
        case "with_effects": {
          pos++;
          expect("PUNCT", "{");
          const handlers: Array<{ effectName: string; handlerExpr: Expr; span: Span }> = [];
          while (!at("PUNCT", "}") && !at("EOF")) {
            const eName = expectIdent("effect name");
            expect("PUNCT", ":");
            const hExpr = parseExpr();
            handlers.push({ effectName: eName.value, handlerExpr: hExpr, span: mergeSpan(eName.span, hExpr.span) });
            if (!eat("PUNCT", ",")) break;
          }
          expect("PUNCT", "}");
          const body = parseBlock();
          return { kind: "with_effects", handlers, body, span: mergeSpan(tok.span, body.span) };
        }
      }
    }

    // Contextual bounded quantifiers: `forall x in domain => pred`, `exists x in domain => pred`
    if (
      tok.kind === "IDENT" &&
      (tok.value === "forall" || tok.value === "exists") &&
      peek(1).kind === "IDENT" &&
      peek(2).kind === "KW" &&
      peek(2).value === "in"
    ) {
      const quant = tokens[pos++].value as "forall" | "exists";
      const binding = expectIdent("quantifier variable").value;
      expect("KW", "in");
      const domain = parseExpr();
      expect("PUNCT", "=>");
      const body = parseExpr();
      return { kind: "quantifier", quant, binding, domain, body, span: mergeSpan(tok.span, body.span) };
    }

    // Try parsing lambda `(a, b) => expr` or `(a: T) -> R => expr`
    if (at("PUNCT", "(") && looksLikeLambda()) {
      return parseLambda();
    }

    return parseFlatBinaryOrPipe();
  };

  const looksLikeLambda = (): boolean => {
    // Scan matching ')' and see if followed by '=>' or '-> ... =>'
    let depth = 0;
    let idx = pos;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.kind === "PUNCT" && t.value === "(") depth++;
      else if (t.kind === "PUNCT" && t.value === ")") {
        depth--;
        if (depth === 0) {
          const next = tokens[idx + 1];
          if (!next) return false;
          if (next.kind === "PUNCT" && next.value === "=>") return true;
          if (next.kind === "PUNCT" && next.value === "->") {
            // Check if a '=>' appears before ';' or '{' or EOF at depth 0
            let k = idx + 2;
            let tDepth = 0;
            while (k < tokens.length) {
              const tk = tokens[k];
              if (tk.value === "(" || tk.value === "[" || tk.value === "{") tDepth++;
              else if (tk.value === ")" || tk.value === "]" || tk.value === "}") {
                if (tDepth === 0) return false;
                tDepth--;
              } else if (tDepth === 0 && tk.kind === "PUNCT" && tk.value === "=>") {
                return true;
              } else if (tDepth === 0 && tk.value === ";") {
                return false;
              }
              k++;
            }
          }
          return false;
        }
      }
      idx++;
    }
    return false;
  };

  const parseLambda = (): Expr => {
    const start = peek().span;
    const { params } = parseParamList(false, false);
    let retType: TypeAst | undefined;
    if (eat("PUNCT", "->")) {
      retType = parseType();
    }
    expect("PUNCT", "=>");
    const body = parseExpr();
    return { kind: "lambda", params, retType, body, span: mergeSpan(start, body.span) };
  };

  const isBinaryToken = (tok: Token): boolean =>
    (tok.kind === "OP" && BINARY_OPS.has(tok.value)) ||
    (tok.kind === "KW" && (tok.value === "and" || tok.value === "or"));

  const parseFlatBinaryOrPipe = (): Expr => {
    let left = parseIsExpr();

    // Check pipe chain `x |> f |> g`
    if (at("OP", "|>")) {
      while (eat("OP", "|>")) {
        const right = parseIsExpr();
        left = { kind: "pipe", left, right, span: mergeSpan(left.span, right.span) };
      }
      if (isBinaryToken(peek())) {
        fail(
          `Cannot mix '|>' with binary operator '${peek().value}' without parentheses (flat operator rule §3.3)`,
          peek(),
          "E_FLAT_OP"
        );
      }
      return left;
    }

    let activeOp: BinaryOp | undefined;
    while (isBinaryToken(peek())) {
      const opTok = tokens[pos++];
      const op = opTok.value as BinaryOp;

      if (activeOp === undefined) {
        activeOp = op;
      } else if (activeOp !== op) {
        fail(
          `Cannot mix operators '${activeOp}' and '${op}' without explicit parentheses (flat operator rule §3.3)`,
          opTok,
          "E_FLAT_OP"
        );
      } else if (COMPARISON_OPS.has(op)) {
        fail(
          `Comparison operator '${op}' cannot be chained without explicit parentheses and 'and' (flat operator rule §3.3)`,
          opTok,
          "E_FLAT_OP"
        );
      }

      const right = parseIsExpr();
      left = { kind: "binary", op, left, right, span: mergeSpan(left.span, right.span) };
    }

    if (at("OP", "|>")) {
      fail(
        `Cannot mix binary operator '${activeOp}' with '|>' without parentheses (flat operator rule §3.3)`,
        peek(),
        "E_FLAT_OP"
      );
    }

    return left;
  };

  const parseIsExpr = (): Expr => {
    const expr = parseUnaryExpr();
    if (eat("KW", "is")) {
      const type = parseType();
      return { kind: "is_expr", expr, type, span: mergeSpan(expr.span, type.span) };
    }
    return expr;
  };

  const parseUnaryExpr = (): Expr => {
    const tok = peek();
    if (tok.kind === "OP" && (tok.value === "-" || tok.value === "!" || tok.value === "~")) {
      pos++;
      const operand = parseUnaryExpr();
      return { kind: "unary", op: tok.value as UnaryOp, operand, span: mergeSpan(tok.span, operand.span) };
    }
    return parsePostfixExpr();
  };

  const parseArgList = (): Expr[] => {
    expect("PUNCT", "(");
    const args: Expr[] = [];
    if (!at("PUNCT", ")")) {
      do {
        if (at("PUNCT", ")")) break;
        args.push(parseExpr());
      } while (eat("PUNCT", ","));
    }
    expect("PUNCT", ")");
    return args;
  };

  const looksLikeTypeArgCall = (): boolean => {
    // Disambiguate `f[T](args)` / `x.to[string]()` from array indexing `arr[i]`
    // If matching `]` is immediately followed by `(` or `{` (for struct literal), it's type args!
    let depth = 0;
    let idx = pos;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.value === "[") depth++;
      else if (t.value === "]") {
        depth--;
        if (depth === 0) {
          const next = tokens[idx + 1];
          return Boolean(next && next.kind === "PUNCT" && next.value === "(");
        }
      } else if (t.value === ";" || t.kind === "EOF") {
        return false;
      }
      idx++;
    }
    return false;
  };

  const parseTypeArgList = (): TypeAst[] => {
    expect("PUNCT", "[");
    const args: TypeAst[] = [];
    if (!at("PUNCT", "]")) {
      do {
        args.push(parseType());
      } while (eat("PUNCT", ",") && !at("PUNCT", "]"));
    }
    expect("PUNCT", "]");
    return args;
  };

  const parsePostfixExpr = (): Expr => {
    let expr = parsePrimaryExpr();

    while (true) {
      if (eat("PUNCT", ".")) {
        // Tuple numeric field access `t.0` or named field/method
        if (peek().kind === "NUMBER" && /^[0-9]+$/.test(peek().value)) {
          const idxTok = tokens[pos++];
          expr = { kind: "field", object: expr, field: idxTok.value, span: mergeSpan(expr.span, idxTok.span) };
          continue;
        }
        const member = expectMemberIdent("field or method name");
        let typeArgs: TypeAst[] | undefined;
        if (at("PUNCT", "[") && looksLikeTypeArgCall()) {
          typeArgs = parseTypeArgList();
        }
        if (at("PUNCT", "(")) {
          const args = parseArgList();
          expr = {
            kind: "method_call",
            object: expr,
            method: member.value,
            typeArgs,
            args,
            span: mergeSpan(expr.span, prev().span),
          };
        } else {
          expr = { kind: "field", object: expr, field: member.value, span: mergeSpan(expr.span, member.span) };
        }
        continue;
      }

      if (at("PUNCT", "[")) {
        if (looksLikeTypeArgCall()) {
          const typeArgs = parseTypeArgList();
          const args = parseArgList();
          expr = { kind: "call", callee: expr, typeArgs, args, span: mergeSpan(expr.span, prev().span) };
          continue;
        }
        pos++; // consume '['
        const index = parseExpr();
        const end = expect("PUNCT", "]").span;
        expr = { kind: "index", object: expr, index, span: mergeSpan(expr.span, end) };
        continue;
      }

      if (at("PUNCT", "(")) {
        const args = parseArgList();
        expr = { kind: "call", callee: expr, args, span: mergeSpan(expr.span, prev().span) };
        continue;
      }

      if (eat("OP", "?")) {
        expr = { kind: "try_prop", expr, span: mergeSpan(expr.span, prev().span) };
        continue;
      }

      break;
    }

    return expr;
  };

  const looksLikeStructLiteral = (): boolean => {
    // Inside `{ ... }`, check if empty `{}`, starts with `..`, or `ident :` / `ident ,` / `ident }`
    // Note: only called after uppercase identifier or `Enum::Variant`
    if (!at("PUNCT", "{")) return false;
    const t1 = peek(1);
    const t2 = peek(2);
    if (t1.kind === "PUNCT" && (t1.value === "}" || t1.value === "..")) return true;
    if (t1.kind === "IDENT" && t2.kind === "PUNCT" && (t2.value === ":" || t2.value === "," || t2.value === "}")) {
      return true;
    }
    return false;
  };

  const parseFieldInitList = (): { base?: Expr; fields: Array<{ name: string; value: Expr; span: Span }> } => {
    expect("PUNCT", "{");
    let base: Expr | undefined;
    if (eat("PUNCT", "..")) {
      base = parseExpr();
      eat("PUNCT", ",");
    }
    const fields: Array<{ name: string; value: Expr; span: Span }> = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      const fName = expectIdent("field name");
      let value: Expr;
      if (eat("PUNCT", ":")) {
        value = parseExpr();
      } else {
        // Shorthand `{ name }` -> `{ name: name }`
        value = { kind: "ident", name: fName.value, span: fName.span };
      }
      fields.push({ name: fName.value, value, span: mergeSpan(fName.span, value.span) });
      if (!eat("PUNCT", ",")) break;
    }
    expect("PUNCT", "}");
    return { base, fields };
  };

  const parsePrimaryExpr = (): Expr => {
    const tok = peek();

    if (tok.kind === "NUMBER") {
      pos++;
      const num = Number(tok.value);
      if (!Number.isFinite(num)) {
        fail(`Number literal '${tok.value}' is not finite (§2.2)`, tok, "E_NON_FINITE");
      }
      return { kind: "num_lit", value: num === 0 ? 0 : num, raw: tok.value, span: tok.span };
    }

    if (tok.kind === "BIGINT") {
      pos++;
      const raw = tok.value.slice(0, -1);
      return { kind: "bigint_lit", value: BigInt(raw), raw: tok.value, span: tok.span };
    }

    if (tok.kind === "STRING") {
      pos++;
      return { kind: "str_lit", value: tok.value, span: tok.span };
    }

    if (tok.kind === "TEMPLATE_START") {
      pos++;
      const parts: TemplatePart[] = [];
      while (!at("TEMPLATE_END") && !at("EOF")) {
        if (at("TEMPLATE_TEXT")) {
          parts.push({ kind: "text", value: tokens[pos++].value });
        } else if (eat("TEMPLATE_EXPR_START")) {
          const expr = parseExpr();
          expect("PUNCT", "}");
          parts.push({ kind: "expr", expr });
        } else {
          fail("Unexpected token inside template string");
        }
      }
      const end = expect("TEMPLATE_END").span;
      return { kind: "template_str", parts, span: mergeSpan(tok.span, end) };
    }

    if (tok.kind === "KW") {
      if (tok.value === "true" || tok.value === "false") {
        pos++;
        return { kind: "bool_lit", value: tok.value === "true", span: tok.span };
      }
      if (tok.value === "null") {
        pos++;
        return { kind: "null_lit", span: tok.span };
      }
      if (tok.value === "if") {
        return parseIfExpr();
      }
      if (tok.value === "match") {
        return parseMatchExpr();
      }
    }

    if (at("PUNCT", "[")) {
      pos++;
      const elems: Expr[] = [];
      if (!at("PUNCT", "]")) {
        do {
          if (at("PUNCT", "]")) break;
          elems.push(parseExpr());
        } while (eat("PUNCT", ","));
      }
      const end = expect("PUNCT", "]").span;
      return { kind: "array_lit", elems, span: mergeSpan(tok.span, end) };
    }

    if (at("PUNCT", "(")) {
      pos++;
      if (eat("PUNCT", ")")) {
        return { kind: "tuple_lit", elems: [], span: mergeSpan(tok.span, prev().span) };
      }
      const first = parseExpr();
      if (eat("PUNCT", ",")) {
        const elems: Expr[] = [first];
        while (!at("PUNCT", ")") && !at("EOF")) {
          elems.push(parseExpr());
          if (!eat("PUNCT", ",")) break;
        }
        const end = expect("PUNCT", ")").span;
        return { kind: "tuple_lit", elems, span: mergeSpan(tok.span, end) };
      }
      expect("PUNCT", ")");
      return first;
    }

    // Disambiguate structural record literal `{ a: 1, b: 2 }` vs block expression `{ let x = 1; x }`
    if (at("PUNCT", "{")) {
      const t1 = peek(1);
      const t2 = peek(2);
      const isRecord =
        (t1.kind === "IDENT" && t2.kind === "PUNCT" && t2.value === ":") ||
        (t1.kind === "STRING" && t2.kind === "PUNCT" && t2.value === ":");
      if (isRecord) {
        const start = tok.span;
        expect("PUNCT", "{");
        const fields: Array<{ name: string; value: Expr; span: Span }> = [];
        while (!at("PUNCT", "}") && !at("EOF")) {
          const fTok = peek();
          if (fTok.kind !== "IDENT" && fTok.kind !== "STRING") {
            fail("Expected record field name", fTok);
          }
          pos++;
          expect("PUNCT", ":");
          const value = parseExpr();
          fields.push({ name: fTok.value, value, span: mergeSpan(fTok.span, value.span) });
          if (!eat("PUNCT", ",")) break;
        }
        const end = expect("PUNCT", "}").span;
        return { kind: "record_lit", fields, span: mergeSpan(start, end) };
      }
      return parseBlock();
    }

    if (tok.kind === "IDENT") {
      pos++;
      // Path expression `A::B` (Enum variant, Trait::method, module::fn)
      if (at("PUNCT", "::")) {
        const segments = [tok.value];
        while (eat("PUNCT", "::")) {
          segments.push(expectIdent("path segment").value);
        }
        // Struct-style enum variant literal `PaymentStatus::Failed { reason: "x" }`
        if (segments.length === 2 && /^[A-Z]/.test(segments[0]) && /^[A-Z]/.test(segments[1]) && looksLikeStructLiteral()) {
          const { base, fields } = parseFieldInitList();
          if (base) fail("Struct copy-update '..base' is not supported on enum variants", tok);
          return {
            kind: "struct_lit",
            name: segments[0],
            variant: segments[1],
            fields,
            span: mergeSpan(tok.span, prev().span),
          };
        }
        return { kind: "path_expr", segments, span: mergeSpan(tok.span, prev().span) };
      }

      // Struct literal `Order { id: "1", total: 10 }` or generic `Box[number] { value: 1 }` or copy-update `Order { ..base, total: 20 }`
      if (/^[A-Z]/.test(tok.value)) {
        const saved = pos;
        let typeArgs: TypeAst[] | undefined;
        if (at("PUNCT", "[")) {
          try {
            const ta = parseTypeArgList();
            if (looksLikeStructLiteral()) {
              typeArgs = ta;
            } else {
              pos = saved;
            }
          } catch {
            pos = saved;
          }
        }
        if (looksLikeStructLiteral()) {
          const { base, fields } = parseFieldInitList();
          return { kind: "struct_lit", name: tok.value, typeArgs, base, fields, span: mergeSpan(tok.span, prev().span) };
        }
      }

      return { kind: "ident", name: tok.value, span: tok.span };
    }

    return fail(`Unexpected token '${tok.value || tok.kind}' in expression`, tok);
  };

  const parseIfExpr = (): Extract<Expr, { kind: "if_expr" }> => {
    const start = expect("KW", "if").span;
    const cond = parseExpr();
    const thenBranch = parseBlock();
    let elseBranch: BlockExpr | Extract<Expr, { kind: "if_expr" }> | undefined;
    if (eat("KW", "else")) {
      if (at("KW", "if")) {
        elseBranch = parseIfExpr();
      } else {
        elseBranch = parseBlock();
      }
    }
    return {
      kind: "if_expr",
      cond,
      thenBranch,
      elseBranch,
      span: mergeSpan(start, elseBranch ? elseBranch.span : thenBranch.span),
    };
  };

  const parseMatchExpr = (): Extract<Expr, { kind: "match_expr" }> => {
    const start = expect("KW", "match").span;
    const scrutinee = parseExpr();
    expect("PUNCT", "{");
    const arms: MatchArm[] = [];
    while (!at("PUNCT", "}") && !at("EOF")) {
      const pattern = parsePattern();
      let guard: Expr | undefined;
      if (eat("KW", "if")) {
        guard = parseExpr();
      }
      expect("PUNCT", "=>");
      const body = parseExpr();
      arms.push({ pattern, guard, body, span: mergeSpan(pattern.span, body.span) });
      if (!eat("PUNCT", ",")) {
        if (!isBlockLikeExpr(body) && !at("PUNCT", "}")) {
          fail("Expected ',' or '}' after match arm", peek());
        }
      }
    }
    const end = expect("PUNCT", "}").span;
    return { kind: "match_expr", scrutinee, arms, span: mergeSpan(start, end) };
  };

  const parsePattern = (): Pattern => {
    const first = parseSinglePattern();
    if (!at("OP", "|")) return first;
    const patterns: Pattern[] = [first];
    while (eat("OP", "|")) {
      patterns.push(parseSinglePattern());
    }
    return { kind: "pat_or", patterns, span: mergeSpan(first.span, patterns[patterns.length - 1].span) };
  };

  const parseSinglePattern = (): Pattern => {
    const tok = peek();

    if (tok.kind === "IDENT" && tok.value === "_") {
      pos++;
      return { kind: "pat_wild", span: tok.span };
    }

    // Negative number/bigint literal pattern
    if (tok.kind === "OP" && tok.value === "-" && (peek(1).kind === "NUMBER" || peek(1).kind === "BIGINT")) {
      pos++;
      const numTok = tokens[pos++];
      if (numTok.kind === "BIGINT") {
        return {
          kind: "pat_lit",
          value: -BigInt(numTok.value.slice(0, -1)),
          litKind: "bigint",
          span: mergeSpan(tok.span, numTok.span),
        };
      }
      return {
        kind: "pat_lit",
        value: -Number(numTok.value),
        litKind: "number",
        span: mergeSpan(tok.span, numTok.span),
      };
    }

    if (tok.kind === "NUMBER") {
      pos++;
      const n = Number(tok.value);
      return { kind: "pat_lit", value: n === 0 ? 0 : n, litKind: "number", span: tok.span };
    }
    if (tok.kind === "BIGINT") {
      pos++;
      return { kind: "pat_lit", value: BigInt(tok.value.slice(0, -1)), litKind: "bigint", span: tok.span };
    }
    if (tok.kind === "STRING") {
      pos++;
      return { kind: "pat_lit", value: tok.value, litKind: "string", span: tok.span };
    }
    if (tok.kind === "KW" && (tok.value === "true" || tok.value === "false")) {
      pos++;
      return { kind: "pat_lit", value: tok.value === "true", litKind: "boolean", span: tok.span };
    }
    if (tok.kind === "KW" && tok.value === "null") {
      pos++;
      return { kind: "pat_lit", value: null, litKind: "null", span: tok.span };
    }

    // Tuple pattern `(a, b)`
    if (eat("PUNCT", "(")) {
      const elems: Pattern[] = [];
      if (!at("PUNCT", ")")) {
        do {
          elems.push(parsePattern());
        } while (eat("PUNCT", ",") && !at("PUNCT", ")"));
      }
      const end = expect("PUNCT", ")").span;
      return { kind: "pat_tuple", elems, span: mergeSpan(tok.span, end) };
    }

    // Record pattern `{ a, b: p }`
    if (eat("PUNCT", "{")) {
      const fields: Array<{ name: string; pattern: Pattern }> = [];
      while (!at("PUNCT", "}") && !at("EOF")) {
        const fName = expectIdent("field name");
        let pattern: Pattern;
        if (eat("PUNCT", ":")) {
          pattern = parsePattern();
        } else {
          pattern = { kind: "pat_ident", name: fName.value, span: fName.span };
        }
        fields.push({ name: fName.value, pattern });
        if (!eat("PUNCT", ",")) break;
      }
      const end = expect("PUNCT", "}").span;
      return { kind: "pat_record", fields, span: mergeSpan(tok.span, end) };
    }

    if (tok.kind === "IDENT") {
      pos++;
      // Qualified variant `Enum::Variant`
      if (eat("PUNCT", "::")) {
        const vName = expectIdent("variant name").value;
        return parseVariantPatternRest(tok.span, tok.value, vName);
      }
      // Unqualified capitalized variant `Some(x)`, `None`, `Ok(v)`, `Err(e)`
      if (/^[A-Z]/.test(tok.value)) {
        return parseVariantPatternRest(tok.span, undefined, tok.value);
      }
      // Typed binding pattern `n: number`
      if (eat("PUNCT", ":")) {
        const type = parseType();
        return { kind: "pat_ident", name: tok.value, type, span: mergeSpan(tok.span, type.span) };
      }
      return { kind: "pat_ident", name: tok.value, span: tok.span };
    }

    return fail(`Unexpected token '${tok.value || tok.kind}' in pattern`, tok);
  };

  const parseVariantPatternRest = (start: Span, enumName: string | undefined, variantName: string): Pattern => {
    if (eat("PUNCT", "(")) {
      const args: Pattern[] = [];
      if (!at("PUNCT", ")")) {
        do {
          args.push(parsePattern());
        } while (eat("PUNCT", ",") && !at("PUNCT", ")"));
      }
      const end = expect("PUNCT", ")").span;
      return { kind: "pat_variant", enumName, variantName, args, span: mergeSpan(start, end) };
    }
    if (eat("PUNCT", "{")) {
      const fields: Array<{ name: string; pattern: Pattern }> = [];
      while (!at("PUNCT", "}") && !at("EOF")) {
        const fName = expectIdent("variant field");
        let pattern: Pattern;
        if (eat("PUNCT", ":")) {
          pattern = parsePattern();
        } else {
          pattern = { kind: "pat_ident", name: fName.value, span: fName.span };
        }
        fields.push({ name: fName.value, pattern });
        if (!eat("PUNCT", ",")) break;
      }
      const end = expect("PUNCT", "}").span;
      return { kind: "pat_variant", enumName, variantName, fields, span: mergeSpan(start, end) };
    }
    return { kind: "pat_variant", enumName, variantName, span: mergeSpan(start, prev().span) };
  };

  return parseProgram();
}
