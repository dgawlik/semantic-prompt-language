export interface Span {
  line: number;
  col: number;
  offset: number;
  endOffset: number;
}

export interface Diagnostic {
  code: string;
  message: string;
  span?: Span;
}

export class SplCompileError extends Error {
  constructor(public readonly diagnostics: Diagnostic[]) {
    super(
      diagnostics
        .map((d) => {
          const loc = d.span ? ` (${d.span.line}:${d.span.col})` : "";
          return `${d.code}${loc}: ${d.message}`;
        })
        .join("\n")
    );
    this.name = "SplCompileError";
  }
}

export interface TypeParamAst {
  name: string;
  bounds: TypeRefAst[];
  span: Span;
}

export interface TypeRefAst {
  name: string;
  typeArgs: TypeAst[];
  span: Span;
}

export interface RecordFieldTypeAst {
  name: string;
  type: TypeAst;
  mode: "mut" | "readonly";
  span: Span;
}

export type TypeAst =
  | { kind: "t_prim"; name: "number" | "string" | "boolean" | "bigint" | "symbol" | "Null" | "Object" | "Never" | "JsValue"; span: Span }
  | { kind: "t_named"; name: string; typeArgs: TypeAst[]; span: Span }
  | { kind: "t_array"; elem: TypeAst; span: Span }
  | { kind: "t_readonly_array"; elem: TypeAst; span: Span }
  | { kind: "t_tuple"; elems: TypeAst[]; span: Span }
  | { kind: "t_record"; fields: RecordFieldTypeAst[]; open: boolean; span: Span }
  | { kind: "t_union"; members: TypeAst[]; span: Span }
  | { kind: "t_intersection"; members: TypeAst[]; span: Span }
  | { kind: "t_fn"; params: TypeAst[]; effects?: string[]; ret: TypeAst; span: Span };

export interface EnsuresClauseAst {
  binder?: string;
  expr: Expr;
  span: Span;
}

export interface ContractClausesAst {
  requires: Array<{ expr: Expr; span: Span }>;
  ensures: EnsuresClauseAst[];
  modifies: Array<{ target: Expr; span: Span }>;
  decreases: Array<{ exprs: Expr[]; span: Span }>;
}

export interface LoopContractsAst {
  invariants: Array<{ expr: Expr; span: Span }>;
  decreases: Array<{ exprs: Expr[]; span: Span }>;
}

export interface ImportDecl {
  kind: "import";
  path: string[];
  items?: string[];
  alias?: string;
  span: Span;
}

export interface StructFieldAst {
  name: string;
  type: TypeAst;
  span: Span;
}

export interface StructDecl {
  kind: "struct";
  isPub: boolean;
  isReadonly?: boolean;
  name: string;
  typeParams: TypeParamAst[];
  fields: StructFieldAst[];
  invariants?: Array<{ expr: Expr; span: Span }>;
  span: Span;
}

export type EnumVariantPayloadAst =
  | { kind: "unit" }
  | { kind: "tuple"; types: TypeAst[] }
  | { kind: "struct"; fields: StructFieldAst[] };

export interface EnumVariantAst {
  name: string;
  payload: EnumVariantPayloadAst;
  span: Span;
}

export interface EnumDecl {
  kind: "enum";
  isPub: boolean;
  name: string;
  typeParams: TypeParamAst[];
  variants: EnumVariantAst[];
  span: Span;
}

export interface ParamAst {
  name: string;
  type?: TypeAst;
  span: Span;
}

export interface TraitMethodSig {
  name: string;
  typeParams: TypeParamAst[];
  hasSelf: boolean;
  params: ParamAst[];
  effectCap?: string[];
  retType: TypeAst;
  contracts?: ContractClausesAst;
  span: Span;
}

export interface TraitDecl {
  kind: "trait";
  isPub: boolean;
  name: string;
  typeParams: TypeParamAst[];
  superTraits: TypeRefAst[];
  assocTypes: string[];
  methods: TraitMethodSig[];
  span: Span;
}

export interface ImplDecl {
  kind: "impl";
  typeParams: TypeParamAst[];
  traitRef?: TypeRefAst;
  targetType: TypeAst;
  assocBindings: Array<{ name: string; type: TypeAst; span: Span }>;
  methods: FnDecl[];
  span: Span;
}

export interface EffectDecl {
  kind: "effect";
  isPub: boolean;
  isAsync: boolean;
  name: string;
  methods: TraitMethodSig[];
  span: Span;
}

export interface TypeAliasDecl {
  kind: "type_alias";
  isPub: boolean;
  name: string;
  typeParams: TypeParamAst[];
  target: TypeAst;
  span: Span;
}

export interface ExternFnDecl {
  kind: "extern_fn";
  isPub: boolean;
  isAsync: boolean;
  name: string;
  jsName: string;
  params: ParamAst[];
  retType: TypeAst;
  contracts?: ContractClausesAst;
  span: Span;
}

export interface FnDecl {
  kind: "fn";
  isPub: boolean;
  name: string;
  typeParams: TypeParamAst[];
  hasSelf: boolean;
  params: ParamAst[];
  effectCap?: string[];
  retType?: TypeAst;
  contracts?: ContractClausesAst;
  body: BlockExpr;
  span: Span;
}

export interface TestDecl {
  kind: "test";
  name: string;
  body: BlockExpr;
  span: Span;
}

export type TopDecl =
  | StructDecl
  | EnumDecl
  | TraitDecl
  | ImplDecl
  | EffectDecl
  | TypeAliasDecl
  | ExternFnDecl
  | FnDecl
  | TestDecl;

export interface ProgramAst {
  moduleName?: string;
  imports: ImportDecl[];
  decls: TopDecl[];
  span: Span;
}

export type BinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "**"
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&"
  | "|"
  | "^"
  | "<<"
  | ">>"
  | ">>>"
  | "and"
  | "or";

export type UnaryOp = "-" | "!" | "~";

export interface BlockExpr {
  kind: "block";
  stmts: Stmt[];
  tail?: Expr;
  span: Span;
}

export type Stmt =
  | { kind: "let_stmt"; name: string; type?: TypeAst; init: Expr; span: Span }
  | { kind: "assign_stmt"; target: LValue; value: Expr; span: Span }
  | { kind: "expr_stmt"; expr: Expr; span: Span };

export type LValue =
  | { kind: "lv_ident"; name: string; span: Span }
  | { kind: "lv_field"; object: Expr; field: string; span: Span }
  | { kind: "lv_index"; object: Expr; index: Expr; span: Span };

export type Pattern =
  | { kind: "pat_wild"; span: Span }
  | { kind: "pat_ident"; name: string; type?: TypeAst; span: Span }
  | { kind: "pat_lit"; value: number | bigint | string | boolean | null; litKind: "number" | "bigint" | "string" | "boolean" | "null"; span: Span }
  | { kind: "pat_variant"; enumName?: string; variantName: string; args?: Pattern[]; fields?: Array<{ name: string; pattern: Pattern }>; span: Span }
  | { kind: "pat_record"; fields: Array<{ name: string; pattern: Pattern }>; span: Span }
  | { kind: "pat_tuple"; elems: Pattern[]; span: Span }
  | { kind: "pat_or"; patterns: Pattern[]; span: Span };

export interface MatchArm {
  pattern: Pattern;
  guard?: Expr;
  body: Expr;
  span: Span;
}

export type TemplatePart =
  | { kind: "text"; value: string }
  | { kind: "expr"; expr: Expr };

export type Expr =
  | BlockExpr
  | { kind: "num_lit"; value: number; raw: string; span: Span }
  | { kind: "bigint_lit"; value: bigint; raw: string; span: Span }
  | { kind: "str_lit"; value: string; span: Span }
  | { kind: "template_str"; parts: TemplatePart[]; span: Span }
  | { kind: "bool_lit"; value: boolean; span: Span }
  | { kind: "null_lit"; span: Span }
  | { kind: "ident"; name: string; span: Span }
  | { kind: "path_expr"; segments: string[]; typeArgs?: TypeAst[]; span: Span }
  | { kind: "array_lit"; elems: Expr[]; span: Span }
  | { kind: "tuple_lit"; elems: Expr[]; span: Span }
  | { kind: "record_lit"; fields: Array<{ name: string; value: Expr; span: Span }>; span: Span }
  | { kind: "struct_lit"; name: string; variant?: string; typeArgs?: TypeAst[]; base?: Expr; fields: Array<{ name: string; value: Expr; span: Span }>; span: Span }
  | { kind: "unary"; op: UnaryOp; operand: Expr; span: Span }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr; span: Span }
  | { kind: "pipe"; left: Expr; right: Expr; span: Span }
  | { kind: "is_expr"; expr: Expr; type: TypeAst; span: Span }
  | { kind: "try_prop"; expr: Expr; span: Span }
  | { kind: "field"; object: Expr; field: string; span: Span }
  | { kind: "index"; object: Expr; index: Expr; span: Span }
  | { kind: "method_call"; object: Expr; method: string; typeArgs?: TypeAst[]; args: Expr[]; span: Span }
  | { kind: "call"; callee: Expr; typeArgs?: TypeAst[]; args: Expr[]; span: Span }
  | { kind: "if_expr"; cond: Expr; thenBranch: BlockExpr; elseBranch?: BlockExpr | Extract<Expr, { kind: "if_expr" }>; span: Span }
  | { kind: "match_expr"; scrutinee: Expr; arms: MatchArm[]; span: Span }
  | { kind: "loop_expr"; contracts?: LoopContractsAst; body: BlockExpr; span: Span }
  | { kind: "while_expr"; cond: Expr; contracts?: LoopContractsAst; body: BlockExpr; span: Span }
  | { kind: "for_expr"; binding: string; iter: Expr; contracts?: LoopContractsAst; body: BlockExpr; span: Span }
  | { kind: "quantifier"; quant: "forall" | "exists"; binding: string; domain: Expr; body: Expr; span: Span }
  | { kind: "return_expr"; value?: Expr; span: Span }
  | { kind: "break_expr"; span: Span }
  | { kind: "continue_expr"; span: Span }
  | { kind: "lambda"; params: ParamAst[]; retType?: TypeAst; body: Expr; span: Span }
  | { kind: "with_effects"; handlers: Array<{ effectName: string; handlerExpr: Expr; span: Span }>; body: BlockExpr; span: Span };
