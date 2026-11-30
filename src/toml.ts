/**
 * Self-contained TOML 1.0 parser (zero external dependencies) for SPL v5 catalog files.
 *
 * Supports:
 *  - Comments (`# ...`)
 *  - Bare, quoted, and dotted keys
 *  - Standard tables (`[a.b]`) and array of tables (`[[a.b]]`)
 *  - Basic strings (`"..."`), multi-line basic strings (`"""..."""`),
 *    literal strings (`'...'`), and multi-line literal strings (`'''...'''`)
 *  - Booleans (`true`, `false`), integers (decimal, `0x`, `0o`, `0b`, underscores),
 *    and floats (fractional, exponent, underscores, `inf`, `nan`)
 *  - Multi-line arrays (`[...]`) and inline tables (`{ ... }`)
 */

export class TomlParseError extends Error {
  constructor(
    message: string,
    public readonly line: number,
    public readonly col: number
  ) {
    super(`TOML parse error at ${line}:${col}: ${message}`);
    this.name = "TomlParseError";
  }
}

type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export type TomlTable = { [key: string]: TomlValue };

function isPlainObject(v: unknown): v is TomlTable {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class TomlParser {
  private pos = 0;
  private line = 1;
  private col = 1;
  private readonly src: string;

  // Track explicitly defined tables, inline tables, and dotted-created tables
  // so we can reject duplicate/illegal redefinitions per TOML 1.0.
  private readonly explicitTables = new WeakSet<TomlTable>();
  private readonly inlineTables = new WeakSet<TomlTable>();
  private readonly arrayTables = new WeakSet<TomlValue[]>();

  constructor(input: string) {
    if (input.charCodeAt(0) === 0xfeff) {
      throw new TomlParseError("UTF-8 BOM is not allowed in TOML files", 1, 1);
    }
    this.src = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private advance(): string {
    const ch = this.src[this.pos++] ?? "";
    if (ch === "\n") {
      this.line++;
      this.col = 1;
    } else {
      this.col++;
    }
    return ch;
  }

  private fail(msg: string, line = this.line, col = this.col): never {
    throw new TomlParseError(msg, line, col);
  }

  private skipWs(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t") {
        this.advance();
      } else {
        break;
      }
    }
  }

  private skipWsAndComments(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\n") {
        this.advance();
      } else if (ch === "#") {
        while (!this.eof() && this.peek() !== "\n") {
          this.advance();
        }
      } else {
        break;
      }
    }
  }

  private expectLineEnd(): void {
    this.skipWs();
    if (this.eof()) return;
    if (this.peek() === "#") {
      while (!this.eof() && this.peek() !== "\n") this.advance();
    }
    if (!this.eof()) {
      if (this.peek() === "\n") {
        this.advance();
      } else {
        this.fail(`Expected end of line, found '${this.peek()}'`);
      }
    }
  }

  parse(): TomlTable {
    const root: TomlTable = {};
    let currentTable: TomlTable = root;

    while (true) {
      this.skipWsAndComments();
      if (this.eof()) break;

      if (this.peek() === "[") {
        if (this.peek(1) === "[") {
          currentTable = this.parseArrayTableHeader(root);
        } else {
          currentTable = this.parseTableHeader(root);
        }
      } else {
        this.parseKeyValue(currentTable);
        this.expectLineEnd();
      }
    }

    return root;
  }

  private parseTableHeader(root: TomlTable): TomlTable {
    const startLine = this.line;
    const startCol = this.col;
    this.advance(); // '['
    this.skipWs();
    const keys = this.parseKeyPath();
    this.skipWs();
    if (this.peek() !== "]") {
      this.fail("Expected ']' to close table header");
    }
    this.advance(); // ']'
    this.expectLineEnd();

    let cur: TomlTable = root;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const isLast = i === keys.length - 1;
      const existing = cur[k];
      if (existing === undefined) {
        const next: TomlTable = {};
        cur[k] = next;
        if (isLast) this.explicitTables.add(next);
        cur = next;
      } else if (Array.isArray(existing) && this.arrayTables.has(existing)) {
        if (isLast) {
          this.fail(`Cannot redefine array of tables '${keys.join(".")}' as a table`, startLine, startCol);
        }
        const last = existing[existing.length - 1];
        if (!isPlainObject(last)) {
          this.fail(`Invalid array of tables entry for '${k}'`, startLine, startCol);
        }
        cur = last;
      } else if (isPlainObject(existing)) {
        if (this.inlineTables.has(existing)) {
          this.fail(`Cannot extend inline table '${keys.slice(0, i + 1).join(".")}'`, startLine, startCol);
        }
        if (isLast) {
          if (this.explicitTables.has(existing)) {
            this.fail(`Duplicate table header '[${keys.join(".")}]'`, startLine, startCol);
          }
          this.explicitTables.add(existing);
        }
        cur = existing;
      } else {
        this.fail(`Key '${keys.slice(0, i + 1).join(".")}' is already defined as a non-table value`, startLine, startCol);
      }
    }
    return cur;
  }

  private parseArrayTableHeader(root: TomlTable): TomlTable {
    const startLine = this.line;
    const startCol = this.col;
    this.advance(); // '['
    this.advance(); // '['
    this.skipWs();
    const keys = this.parseKeyPath();
    this.skipWs();
    if (this.peek() !== "]" || this.peek(1) !== "]") {
      this.fail("Expected ']]' to close array of tables header");
    }
    this.advance();
    this.advance();
    this.expectLineEnd();

    let cur: TomlTable = root;
    for (let i = 0; i < keys.length - 1; i++) {
      const k = keys[i];
      const existing = cur[k];
      if (existing === undefined) {
        const next: TomlTable = {};
        cur[k] = next;
        cur = next;
      } else if (Array.isArray(existing) && this.arrayTables.has(existing)) {
        const last = existing[existing.length - 1];
        if (!isPlainObject(last)) this.fail(`Invalid array of tables '${k}'`, startLine, startCol);
        cur = last;
      } else if (isPlainObject(existing)) {
        if (this.inlineTables.has(existing)) {
          this.fail(`Cannot extend inline table '${k}'`, startLine, startCol);
        }
        cur = existing;
      } else {
        this.fail(`Key '${k}' is already defined as a non-table value`, startLine, startCol);
      }
    }

    const lastKey = keys[keys.length - 1];
    const existingArr = cur[lastKey];
    let arr: TomlValue[];
    if (existingArr === undefined) {
      arr = [];
      this.arrayTables.add(arr);
      cur[lastKey] = arr;
    } else if (Array.isArray(existingArr) && this.arrayTables.has(existingArr)) {
      arr = existingArr;
    } else {
      this.fail(`Cannot append array-of-tables to existing non-array-table key '${keys.join(".")}'`, startLine, startCol);
    }

    const entry: TomlTable = {};
    this.explicitTables.add(entry);
    arr.push(entry);
    return entry;
  }

  private parseKeyValue(target: TomlTable): void {
    const startLine = this.line;
    const startCol = this.col;
    const keys = this.parseKeyPath();
    this.skipWs();
    if (this.peek() !== "=") {
      this.fail(`Expected '=' after key '${keys.join(".")}'`);
    }
    this.advance(); // '='
    this.skipWs();
    const val = this.parseValue();

    let cur: TomlTable = target;
    for (let i = 0; i < keys.length - 1; i++) {
      const k = keys[i];
      const existing = cur[k];
      if (existing === undefined) {
        const next: TomlTable = {};
        cur[k] = next;
        cur = next;
      } else if (isPlainObject(existing)) {
        if (this.inlineTables.has(existing)) {
          this.fail(`Cannot mutate inline table '${k}' via dotted key`, startLine, startCol);
        }
        cur = existing;
      } else {
        this.fail(`Key '${keys.slice(0, i + 1).join(".")}' is already defined as a non-table value`, startLine, startCol);
      }
    }

    const leaf = keys[keys.length - 1];
    if (Object.prototype.hasOwnProperty.call(cur, leaf)) {
      this.fail(`Duplicate key '${keys.join(".")}'`, startLine, startCol);
    }
    cur[leaf] = val;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [this.parseKeySegment()];
    while (true) {
      this.skipWs();
      if (this.peek() === ".") {
        this.advance();
        this.skipWs();
        parts.push(this.parseKeySegment());
      } else {
        break;
      }
    }
    return parts;
  }

  private parseKeySegment(): string {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString(false);
    if (ch === "'") return this.parseLiteralString(false);
    let out = "";
    while (!this.eof() && /[A-Za-z0-9_-]/.test(this.peek())) {
      out += this.advance();
    }
    if (out.length === 0) {
      this.fail(`Expected key name, found '${ch || "EOF"}'`);
    }
    return out;
  }

  private parseValue(): TomlValue {
    const ch = this.peek();
    if (ch === '"') {
      if (this.peek(1) === '"' && this.peek(2) === '"') {
        return this.parseBasicString(true);
      }
      return this.parseBasicString(false);
    }
    if (ch === "'") {
      if (this.peek(1) === "'" && this.peek(2) === "'") {
        return this.parseLiteralString(true);
      }
      return this.parseLiteralString(false);
    }
    if (ch === "[") {
      return this.parseArray();
    }
    if (ch === "{") {
      return this.parseInlineTable();
    }
    return this.parseBareValue();
  }

  private parseBasicString(multiline: boolean): string {
    const startLine = this.line;
    const startCol = this.col;
    if (multiline) {
      this.advance();
      this.advance();
      this.advance();
      if (this.peek() === "\n") this.advance();
    } else {
      this.advance();
    }

    let out = "";
    while (!this.eof()) {
      const ch = this.peek();
      if (multiline && ch === '"' && this.peek(1) === '"' && this.peek(2) === '"') {
        this.advance();
        this.advance();
        this.advance();
        // Up to two extra quotes immediately before closing """ are part of the string
        let extra = 0;
        while (this.peek() === '"' && extra < 2) {
          out += this.advance();
          extra++;
        }
        return out;
      }
      if (!multiline && ch === '"') {
        this.advance();
        return out;
      }
      if (!multiline && ch === "\n") {
        this.fail("Unterminated basic string literal", startLine, startCol);
      }
      if (ch === "\\") {
        this.advance();
        const esc = this.peek();
        if (multiline && (esc === "\n" || esc === " " || esc === "\t")) {
          // Line-ending backslash trims whitespace and newlines
          let sawNewline = false;
          while (!this.eof()) {
            const w = this.peek();
            if (w === " " || w === "\t") {
              this.advance();
            } else if (w === "\n") {
              sawNewline = true;
              this.advance();
            } else {
              break;
            }
          }
          if (!sawNewline) {
            this.fail("Invalid backslash followed by whitespace without newline");
          }
          continue;
        }
        this.advance();
        switch (esc) {
          case "b":
            out += "\b";
            break;
          case "t":
            out += "\t";
            break;
          case "n":
            out += "\n";
            break;
          case "f":
            out += "\f";
            break;
          case "r":
            out += "\r";
            break;
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "u":
            out += this.parseUnicodeEscape(4);
            break;
          case "U":
            out += this.parseUnicodeEscape(8);
            break;
          default:
            this.fail(`Invalid escape sequence '\\${esc}'`);
        }
      } else {
        out += this.advance();
      }
    }
    this.fail("Unterminated string literal", startLine, startCol);
  }

  private parseUnicodeEscape(digits: number): string {
    let hex = "";
    for (let i = 0; i < digits; i++) {
      const ch = this.advance();
      if (!/[0-9a-fA-F]/.test(ch)) {
        this.fail(`Invalid Unicode escape digit '${ch}'`);
      }
      hex += ch;
    }
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      this.fail(`Invalid Unicode scalar value U+${hex}`);
    }
    return String.fromCodePoint(cp);
  }

  private parseLiteralString(multiline: boolean): string {
    const startLine = this.line;
    const startCol = this.col;
    if (multiline) {
      this.advance();
      this.advance();
      this.advance();
      if (this.peek() === "\n") this.advance();
    } else {
      this.advance();
    }

    let out = "";
    while (!this.eof()) {
      const ch = this.peek();
      if (multiline && ch === "'" && this.peek(1) === "'" && this.peek(2) === "'") {
        this.advance();
        this.advance();
        this.advance();
        let extra = 0;
        while (this.peek() === "'" && extra < 2) {
          out += this.advance();
          extra++;
        }
        return out;
      }
      if (!multiline && ch === "'") {
        this.advance();
        return out;
      }
      if (!multiline && ch === "\n") {
        this.fail("Unterminated literal string", startLine, startCol);
      }
      out += this.advance();
    }
    this.fail("Unterminated literal string", startLine, startCol);
  }

  private parseArray(): TomlValue[] {
    this.advance(); // '['
    const items: TomlValue[] = [];
    while (true) {
      this.skipWsAndComments();
      if (this.peek() === "]") {
        this.advance();
        return items;
      }
      items.push(this.parseValue());
      this.skipWsAndComments();
      if (this.peek() === ",") {
        this.advance();
      } else if (this.peek() === "]") {
        this.advance();
        return items;
      } else {
        this.fail(`Expected ',' or ']' in array, found '${this.peek() || "EOF"}'`);
      }
    }
  }

  private parseInlineTable(): TomlTable {
    this.advance(); // '{'
    const table: TomlTable = {};
    this.inlineTables.add(table);

    this.skipWsAndComments();
    if (this.peek() === "}") {
      this.advance();
      return table;
    }

    while (true) {
      this.skipWsAndComments();
      if (this.peek() === "}") {
        this.advance();
        return table;
      }
      this.parseKeyValue(table);
      this.skipWsAndComments();
      if (this.peek() === ",") {
        this.advance();
      } else if (this.peek() === "}") {
        this.advance();
        return table;
      } else {
        this.fail(`Expected ',' or '}' in inline table, found '${this.peek() || "EOF"}'`);
      }
    }
  }

  private parseBareValue(): string | number | boolean {
    const startLine = this.line;
    const startCol = this.col;
    let raw = "";
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "#" || ch === "," || ch === "]" || ch === "}") {
        break;
      }
      raw += this.advance();
    }
    if (raw.length === 0) {
      this.fail(`Expected value, found '${this.peek() || "EOF"}'`, startLine, startCol);
    }

    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "inf" || raw === "+inf") return Infinity;
    if (raw === "-inf") return -Infinity;
    if (raw === "nan" || raw === "+nan" || raw === "-nan") return NaN;

    // Hex / Octal / Binary integers
    if (/^0x[0-9a-fA-F](_?[0-9a-fA-F])*$/.test(raw)) {
      return Number.parseInt(raw.slice(2).replace(/_/g, ""), 16);
    }
    if (/^0o[0-7](_?[0-7])*$/.test(raw)) {
      return Number.parseInt(raw.slice(2).replace(/_/g, ""), 8);
    }
    if (/^0b[01](_?[01])*$/.test(raw)) {
      return Number.parseInt(raw.slice(2).replace(/_/g, ""), 2);
    }

    // Decimal integer
    if (/^[+-]?(0|[1-9](_?[0-9])*)$/.test(raw)) {
      const n = Number(raw.replace(/_/g, ""));
      if (!Number.isFinite(n)) this.fail(`Integer out of range: '${raw}'`, startLine, startCol);
      return n;
    }

    // Float (fractional and/or exponent)
    if (
      /^[+-]?(0|[1-9](_?[0-9])*)(\.[0-9](_?[0-9])*)?([eE][+-]?[0-9](_?[0-9])*)?$/.test(raw) &&
      (raw.includes(".") || raw.includes("e") || raw.includes("E"))
    ) {
      const n = Number(raw.replace(/_/g, ""));
      if (!Number.isFinite(n)) this.fail(`Float out of range: '${raw}'`, startLine, startCol);
      return n;
    }

    this.fail(`Invalid TOML value '${raw}'`, startLine, startCol);
  }
}

export function parseToml(source: string): TomlTable {
  return new TomlParser(source).parse();
}
