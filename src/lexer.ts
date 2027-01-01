import { Span, SplCompileError } from "./ast.js";

export type TokenKind =
  | "IDENT"
  | "NUMBER"
  | "BIGINT"
  | "STRING"
  | "TEMPLATE_START"
  | "TEMPLATE_TEXT"
  | "TEMPLATE_EXPR_START"
  | "TEMPLATE_END"
  | "KW"
  | "PUNCT"
  | "OP"
  | "EOF";

export interface Token {
  kind: TokenKind;
  value: string;
  span: Span;
}

export const KEYWORDS = new Set([
  "module",
  "import",
  "as",
  "pub",
  "fn",
  "struct",
  "enum",
  "trait",
  "impl",
  "for",
  "in",
  "effect",
  "async",
  "type",
  "let",
  "if",
  "else",
  "match",
  "loop",
  "while",
  "return",
  "break",
  "continue",
  "and",
  "or",
  "is",
  "true",
  "false",
  "null",
  "test",
  "with_effects",
  "extern",
  "readonly",
  "mut",
  "where",
]);

const MULTI_OPS = [
  ">>>",
  "**",
  "==",
  "!=",
  "<=",
  ">=",
  "<<",
  ">>",
  "|>",
  "=>",
  "->",
  "::",
  "..",
];

const SINGLE_OPS = new Set(["+", "-", "*", "/", "%", "<", ">", "&", "|", "^", "!", "~", "=", "?"]);
const PUNCTS = new Set(["(", ")", "{", "}", "[", "]", ",", ";", ":", "."]);

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const makeSpan = (startLine: number, startCol: number, startOff: number, endOff: number): Span => ({
    line: startLine,
    col: startCol,
    offset: startOff,
    endOffset: endOff,
  });

  const fail = (message: string, startLine = line, startCol = col, startOff = i): never => {
    throw new SplCompileError([
      {
        code: "E_LEX",
        message,
        span: makeSpan(startLine, startCol, startOff, Math.min(source.length, startOff + 1)),
      },
    ]);
  };

  const advance = (): string => {
    const ch = source[i++];
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  const peek = (offset = 0): string => source[i + offset] ?? "";

  const lexString = (): Token => {
    const sl = line;
    const sc = col;
    const so = i;
    advance(); // opening "
    let out = "";
    while (i < source.length) {
      const ch = advance();
      if (ch === '"') {
        return { kind: "STRING", value: out, span: makeSpan(sl, sc, so, i) };
      }
      if (ch === "\n" || ch === "\r") {
        fail("Unterminated string literal", sl, sc, so);
      }
      if (ch === "\\") {
        if (i >= source.length) fail("Unterminated escape sequence", sl, sc, so);
        const esc = advance();
        switch (esc) {
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "0":
            out += "\0";
            break;
          default:
            fail(`Invalid escape sequence '\\${esc}'`, line, col - 1, i - 1);
        }
      } else {
        out += ch;
      }
    }
    return fail("Unterminated string literal", sl, sc, so);
  };

  const lexTemplate = (): void => {
    const sl = line;
    const sc = col;
    const so = i;
    advance(); // opening `
    tokens.push({ kind: "TEMPLATE_START", value: "`", span: makeSpan(sl, sc, so, i) });

    let textStartLine = line;
    let textStartCol = col;
    let textStartOff = i;
    let buf = "";

    const flushText = () => {
      if (buf.length > 0) {
        tokens.push({ kind: "TEMPLATE_TEXT", value: buf, span: makeSpan(textStartLine, textStartCol, textStartOff, i) });
        buf = "";
      }
    };

    while (i < source.length) {
      const ch = peek();
      if (ch === "`") {
        flushText();
        const el = line;
        const ec = col;
        const eo = i;
        advance();
        tokens.push({ kind: "TEMPLATE_END", value: "`", span: makeSpan(el, ec, eo, i) });
        return;
      }
      if (ch === "$" && peek(1) === "{") {
        flushText();
        const el = line;
        const ec = col;
        const eo = i;
        advance();
        advance();
        tokens.push({ kind: "TEMPLATE_EXPR_START", value: "${", span: makeSpan(el, ec, eo, i) });
        // Lex tokens inside ${ ... } tracking brace depth
        let depth = 1;
        while (i < source.length && depth > 0) {
          skipWhitespaceAndComments();
          if (i >= source.length) fail("Unterminated template expression", el, ec, eo);
          if (peek() === "}") {
            depth--;
            if (depth === 0) {
              const cl = line;
              const cc = col;
              const co = i;
              advance();
              tokens.push({ kind: "PUNCT", value: "}", span: makeSpan(cl, cc, co, i) });
              break;
            }
          }
          if (peek() === "{") {
            depth++;
          }
          lexSingleToken();
        }
        textStartLine = line;
        textStartCol = col;
        textStartOff = i;
        continue;
      }
      if (ch === "\\") {
        advance();
        if (i >= source.length) fail("Unterminated escape in template string", sl, sc, so);
        const esc = advance();
        switch (esc) {
          case "`":
            buf += "`";
            break;
          case "\\":
            buf += "\\";
            break;
          case "$":
            buf += "$";
            break;
          case "n":
            buf += "\n";
            break;
          case "r":
            buf += "\r";
            break;
          case "t":
            buf += "\t";
            break;
          default:
            fail(`Invalid escape '\\${esc}' in template string`, line, col - 1, i - 1);
        }
      } else {
        buf += advance();
      }
    }
    fail("Unterminated template string literal", sl, sc, so);
  };

  const skipWhitespaceAndComments = (): void => {
    while (i < source.length) {
      const ch = peek();
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        advance();
        continue;
      }
      if (ch === "/" && peek(1) === "/") {
        while (i < source.length && peek() !== "\n") advance();
        continue;
      }
      if (ch === "/" && peek(1) === "*") {
        const sl = line;
        const sc = col;
        const so = i;
        advance();
        advance();
        let closed = false;
        while (i < source.length) {
          if (peek() === "*" && peek(1) === "/") {
            advance();
            advance();
            closed = true;
            break;
          }
          advance();
        }
        if (!closed) fail("Unterminated block comment", sl, sc, so);
        continue;
      }
      break;
    }
  };

  const lexNumber = (): Token => {
    const sl = line;
    const sc = col;
    const so = i;
    let raw = "";
    if (peek() === "0" && (peek(1) === "x" || peek(1) === "X")) {
      raw += advance() + advance();
      while (/[0-9a-fA-F_]/.test(peek())) raw += advance();
      if (peek() === "n") {
        raw += advance();
        return { kind: "BIGINT", value: raw.replace(/_/g, ""), span: makeSpan(sl, sc, so, i) };
      }
      return { kind: "NUMBER", value: raw.replace(/_/g, ""), span: makeSpan(sl, sc, so, i) };
    }

    while (/[0-9_]/.test(peek())) raw += advance();
    let isFloat = false;
    if (peek() === "." && /[0-9]/.test(peek(1))) {
      isFloat = true;
      raw += advance();
      while (/[0-9_]/.test(peek())) raw += advance();
    }
    if (peek() === "e" || peek() === "E") {
      isFloat = true;
      raw += advance();
      if (peek() === "+" || peek() === "-") raw += advance();
      if (!/[0-9]/.test(peek())) fail("Invalid exponent in number literal", sl, sc, so);
      while (/[0-9_]/.test(peek())) raw += advance();
    }
    if (peek() === "n") {
      if (isFloat) fail("BigInt literal cannot have decimal point or exponent", sl, sc, so);
      raw += advance();
      return { kind: "BIGINT", value: raw.replace(/_/g, ""), span: makeSpan(sl, sc, so, i) };
    }
    return { kind: "NUMBER", value: raw.replace(/_/g, ""), span: makeSpan(sl, sc, so, i) };
  };

  const lexSingleToken = (): void => {
    const ch = peek();
    if (!ch) return;

    if (ch === '"') {
      tokens.push(lexString());
      return;
    }
    if (ch === "`") {
      lexTemplate();
      return;
    }
    if (/[0-9]/.test(ch)) {
      tokens.push(lexNumber());
      return;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const sl = line;
      const sc = col;
      const so = i;
      let id = "";
      while (/[A-Za-z0-9_]/.test(peek())) id += advance();
      tokens.push({
        kind: KEYWORDS.has(id) ? "KW" : "IDENT",
        value: id,
        span: makeSpan(sl, sc, so, i),
      });
      return;
    }

    for (const op of MULTI_OPS) {
      if (source.startsWith(op, i)) {
        const sl = line;
        const sc = col;
        const so = i;
        for (let k = 0; k < op.length; k++) advance();
        tokens.push({
          kind: op === "=>" || op === "->" || op === "::" || op === ".." ? "PUNCT" : "OP",
          value: op,
          span: makeSpan(sl, sc, so, i),
        });
        return;
      }
    }

    if (SINGLE_OPS.has(ch)) {
      const sl = line;
      const sc = col;
      const so = i;
      advance();
      tokens.push({ kind: "OP", value: ch, span: makeSpan(sl, sc, so, i) });
      return;
    }

    if (PUNCTS.has(ch)) {
      const sl = line;
      const sc = col;
      const so = i;
      advance();
      tokens.push({ kind: "PUNCT", value: ch, span: makeSpan(sl, sc, so, i) });
      return;
    }

    fail(`Unexpected character '${ch}'`);
  };

  while (i < source.length) {
    skipWhitespaceAndComments();
    if (i >= source.length) break;
    lexSingleToken();
  }

  tokens.push({ kind: "EOF", value: "", span: makeSpan(line, col, i, i) });
  return tokens;
}
