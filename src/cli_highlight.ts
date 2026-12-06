const SPL_KEYWORDS = new Set([
  "module",
  "use",
  "pub",
  "type",
  "input",
  "state",
  "async",
  "await",
  "fn",
  "let",
  "mut",
  "if",
  "else",
  "switch",
  "case",
  "default",
  "while",
  "loop",
  "for",
  "in",
  "break",
  "continue",
  "return",
  "try",
  "catch",
  "as",
  "and",
  "or",
]);

const SPL_TYPES = new Set([
  "bool",
  "int",
  "float",
  "string",
  "json",
  "void",
  "Error",
  "list",
  "map",
  "Bool",
  "Int",
  "Float",
  "Str",
  "Json",
  "Void",
  "Null",
  "List",
  "Map",
]);
const SPL_CONSTANTS = new Set(["true", "false", "null"]);
const SPL_EFFECT_NS = new Set(["model", "web", "fs", "shell", "tool", "mcp"]);
const SPL_BUILTINS = new Set(["seq", "rec", "str", "list", "map", "math", "json", "sys", "len", "log"]);

const GUTTER_VISIBLE_WIDTH = 8; // "│   1 │ "

function ansi(enabled: boolean, code: string, text: string): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const TOKEN_RX =
  /(\/\/.*$|`(?:\\.|[^`])*`|"(?:\\.|[^"\\])*"|\b(?:model|web|fs|shell|tool|mcp)\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?|\b(?:seq|rec|str|list|map|math|json|sys)\.[A-Za-z_][A-Za-z0-9_]*|\b0[xX][0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|\?\?|\?\.\[|\?\.|\|>|=>|\.\.\.|\.\.=|\.\.|#\{|::|->|>>>|<<|>>|==|!=|<=|>=|&&|\|\|)/g;

/**
 * Syntax-highlight a single line of SPL v5 source using ANSI escape codes.
 */
export function highlightSplLine(line: string, useColor: boolean): string {
  if (!useColor) return line;
  let out = "";
  let last = 0;
  TOKEN_RX.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = TOKEN_RX.exec(line)) !== null) {
    if (m.index > last) {
      out += line.slice(last, m.index);
    }
    const word = m[0];
    if (word.startsWith("//")) {
      out += ansi(true, "2;37", word);
    } else if (word.startsWith('"') || word.startsWith("`")) {
      out += ansi(true, "32", word);
    } else if (word.includes(".") && SPL_EFFECT_NS.has(word.split(".")[0])) {
      out += ansi(true, "1;36", word);
    } else if (word.includes(".") && SPL_BUILTINS.has(word.split(".")[0])) {
      out += ansi(true, "36", word);
    } else if (word === "len" || word === "log") {
      out += ansi(true, "36", word);
    } else if (SPL_KEYWORDS.has(word)) {
      out += ansi(true, "1;35", word);
    } else if (SPL_TYPES.has(word)) {
      out += ansi(true, "33", word);
    } else if (SPL_CONSTANTS.has(word)) {
      out += ansi(true, "33", word);
    } else if (/^[0-9]/.test(word)) {
      out += ansi(true, "93", word);
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
      out += ansi(true, "93", word);
    } else if (
      word === "??" ||
      word === "?." ||
      word === "?.[" ||
      word === "->" ||
      word === "|>" ||
      word === "=>" ||
      word === "..." ||
      word === ".." ||
      word === "..=" ||
      word === "#{"
    ) {
      out += ansi(true, "95", word);
    } else {
      out += word;
    }
    last = TOKEN_RX.lastIndex;
  }

  if (last < line.length) {
    out += line.slice(last);
  }
  return out;
}

/**
 * Live streaming SPL pretty-printer & ANSI syntax highlighter.
 *
 * Repaints active lines in-place while they fit within a single terminal row,
 * and seamlessly switches to append-only streaming once a line reaches terminal
 * width so wrapped lines never duplicate.
 */
export class StreamingSplPrinter {
  private lineNum = 1;
  private currentLine = "";
  private atLineStart = true;
  private braceDepth = 0;
  private parenDepth = 0;
  private inDoubleQuote = false;
  private inTemplate = false;
  private escapeNext = false;
  private started = false;
  private pendingBreak = false;

  // Live TTY line-wrap protection state
  private lineHasPrinted = false;
  private lineWrapped = false;
  private writtenRawLen = 0;

  constructor(
    private readonly write: (chunk: string) => void,
    private readonly opts: { useColor: boolean; isTty: boolean; title?: string; columns?: number }
  ) {}

  private getMaxSingleRowCols(): number {
    const cols = this.opts.columns ?? process.stderr.columns ?? 80;
    return Math.max(40, cols - 1);
  }

  begin(title?: string): void {
    if (this.started) return;
    this.started = true;
    const label = title ?? this.opts.title ?? "SPL v5";
    const bar = `┌─ ${label} ${"─".repeat(Math.max(4, 54 - label.length))}`;
    this.write(ansi(this.opts.useColor, "2;36", bar) + "\n");
  }

  push(delta: string): void {
    if (!delta) return;
    if (!this.started) this.begin();

    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i];
      if (ch === "\r") continue;

      if (this.escapeNext) {
        this.escapeNext = false;
        this.writeChar(ch);
        continue;
      }

      if (this.inDoubleQuote) {
        if (ch === "\\") this.escapeNext = true;
        else if (ch === '"') this.inDoubleQuote = false;
        this.writeChar(ch);
        continue;
      }

      if (this.inTemplate) {
        if (ch === "\\") this.escapeNext = true;
        else if (ch === "`") this.inTemplate = false;
        if (ch === "\n") {
          this.commitLine();
        } else {
          this.writeChar(ch);
        }
        continue;
      }

      if (ch === "\n") {
        this.pendingBreak = false;
        this.commitLine();
        continue;
      }

      if ((ch === " " || ch === "\t") && (this.atLineStart || this.pendingBreak)) {
        continue;
      }

      if (this.pendingBreak) {
        if (ch === ";" || ch === "," || ch === ")" || ch === "]") {
          this.pendingBreak = false;
        } else {
          this.commitLine();
          this.pendingBreak = false;
        }
      }

      if (ch === '"') {
        this.inDoubleQuote = true;
        this.writeChar(ch);
        continue;
      }

      if (ch === "`") {
        this.inTemplate = true;
        this.writeChar(ch);
        continue;
      }

      if (ch === "(") {
        this.writeChar(ch);
        this.parenDepth++;
        continue;
      }

      if (ch === ")") {
        if (this.parenDepth > 0) this.parenDepth--;
        this.writeChar(ch);
        continue;
      }

      if (ch === "{") {
        const trimmed = this.currentLine.trimEnd();
        const isHashRecord = trimmed.endsWith("#");
        const isBlockBrace =
          !isHashRecord &&
          this.parenDepth === 0 &&
          (trimmed.endsWith(")") ||
            trimmed.endsWith("else") ||
            trimmed.endsWith("try") ||
            trimmed.endsWith("loop") ||
            trimmed.endsWith(":") ||
            /\b(fn|if|else|switch|while|loop|for|try|catch)\b/.test(trimmed));
        this.writeChar(ch);
        this.braceDepth++;
        if (isBlockBrace) {
          this.pendingBreak = true;
        }
        continue;
      }

      if (ch === "}") {
        if (this.braceDepth > 0) this.braceDepth--;
        if (!this.atLineStart && this.parenDepth === 0 && !this.currentLine.includes("{")) {
          this.commitLine();
        }
        this.writeChar(ch);
        if (this.parenDepth === 0 && !this.currentLine.includes("{")) {
          this.pendingBreak = true;
        }
        continue;
      }

      if (ch === ";" && this.parenDepth === 0) {
        this.writeChar(ch);
        this.pendingBreak = true;
        continue;
      }

      this.writeChar(ch);
    }

    if (this.opts.isTty && this.currentLine.length > 0) {
      this.flushPartialTtyLine();
    }
  }

  finish(): void {
    if (!this.started) return;
    if (this.currentLine.length > 0) {
      this.commitLine();
    }
    const bar = `└${"─".repeat(58)}`;
    this.write(ansi(this.opts.useColor, "2;36", bar) + "\n");
  }

  private writeChar(ch: string): void {
    if (this.atLineStart) {
      const level = this.braceDepth + (this.parenDepth > 0 ? 1 : 0);
      this.currentLine = "  ".repeat(level);
      this.atLineStart = false;
    }
    this.currentLine += ch;
  }

  private formatGutter(n: number): string {
    const num = String(n).padStart(3, " ");
    return ansi(this.opts.useColor, "2;36", "│ ") + ansi(this.opts.useColor, "2;37", `${num} │ `);
  }

  private highlightSuffix(suffix: string): string {
    if (!this.opts.useColor) return suffix;
    if (this.inDoubleQuote || this.inTemplate) {
      return ansi(true, "32", suffix);
    }
    return highlightSplLine(suffix, true);
  }

  private flushPartialTtyLine(): void {
    const maxCols = this.getMaxSingleRowCols();
    const visibleLen = GUTTER_VISIBLE_WIDTH + this.currentLine.length;

    if (!this.lineWrapped && visibleLen < maxCols) {
      const rendered = this.formatGutter(this.lineNum) + highlightSplLine(this.currentLine, this.opts.useColor);
      this.write(`\r\x1b[2K${rendered}`);
      this.lineHasPrinted = true;
      this.writtenRawLen = this.currentLine.length;
      return;
    }

    // Line has reached or exceeded terminal width: switch to append-only mode (no \r\x1b[2K!)
    if (!this.lineWrapped) {
      this.lineWrapped = true;
      if (!this.lineHasPrinted) {
        const rendered = this.formatGutter(this.lineNum) + highlightSplLine(this.currentLine, this.opts.useColor);
        this.write(rendered);
        this.lineHasPrinted = true;
        this.writtenRawLen = this.currentLine.length;
        return;
      }
    }

    if (this.currentLine.length > this.writtenRawLen) {
      const suffix = this.currentLine.slice(this.writtenRawLen);
      this.write(this.highlightSuffix(suffix));
      this.writtenRawLen = this.currentLine.length;
    }
  }

  private commitLine(): void {
    if (this.opts.isTty) {
      if (this.lineWrapped) {
        if (this.currentLine.length > this.writtenRawLen) {
          const suffix = this.currentLine.slice(this.writtenRawLen);
          this.write(this.highlightSuffix(suffix));
        }
        this.write("\n");
      } else {
        const rendered = this.formatGutter(this.lineNum) + highlightSplLine(this.currentLine, this.opts.useColor);
        this.write(`\r\x1b[2K${rendered}\n`);
      }
    } else {
      const rendered = this.formatGutter(this.lineNum) + highlightSplLine(this.currentLine, this.opts.useColor);
      this.write(`${rendered}\n`);
    }

    this.currentLine = "";
    this.atLineStart = true;
    this.lineHasPrinted = false;
    this.lineWrapped = false;
    this.writtenRawLen = 0;
    this.lineNum++;
  }
}

/**
 * Format compact/single-line or unevenly indented SPL v5 source into clean,
 * 2-space indented multi-line SPL without altering strings, templates, or AST semantics.
 */
export function formatSplSource(source: string): string {
  const lines: string[] = [];
  let currentLine = "";
  let atLineStart = true;
  let braceDepth = 0;
  let parenDepth = 0;
  let inDoubleQuote = false;
  let inTemplate = false;
  let inLineComment = false;
  let escapeNext = false;
  let pendingBreak = false;

  const commitLine = () => {
    const cleaned = currentLine.trimEnd();
    // Collapse multiple consecutive blank lines to at most one
    if (cleaned.length === 0 && (lines.length === 0 || lines[lines.length - 1] === "")) {
      currentLine = "";
      atLineStart = true;
      return;
    }
    lines.push(cleaned);
    currentLine = "";
    atLineStart = true;
  };

  const writeChar = (ch: string) => {
    if (atLineStart) {
      const level = braceDepth + (parenDepth > 0 ? 1 : 0);
      currentLine = "  ".repeat(level);
      atLineStart = false;
    }
    currentLine += ch;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\r") continue;

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        commitLine();
      } else {
        writeChar(ch);
      }
      continue;
    }

    if (escapeNext) {
      escapeNext = false;
      writeChar(ch);
      continue;
    }

    if (inDoubleQuote) {
      if (ch === "\\") escapeNext = true;
      else if (ch === '"') inDoubleQuote = false;
      writeChar(ch);
      continue;
    }

    if (inTemplate) {
      if (ch === "\\") escapeNext = true;
      else if (ch === "`") inTemplate = false;
      if (ch === "\n") commitLine();
      else writeChar(ch);
      continue;
    }

    if (ch === "/" && source[i + 1] === "/") {
      if (pendingBreak) {
        commitLine();
        pendingBreak = false;
      }
      inLineComment = true;
      writeChar("/");
      continue;
    }

    if (ch === "\n") {
      pendingBreak = false;
      commitLine();
      continue;
    }

    if ((ch === " " || ch === "\t") && (atLineStart || pendingBreak)) {
      continue;
    }

    if (pendingBreak) {
      if (ch === ";" || ch === "," || ch === ")" || ch === "]") {
        pendingBreak = false;
      } else {
        commitLine();
        pendingBreak = false;
      }
    }

    if (ch === '"') {
      inDoubleQuote = true;
      writeChar(ch);
      continue;
    }

    if (ch === "`") {
      inTemplate = true;
      writeChar(ch);
      continue;
    }

    if (ch === "(") {
      writeChar(ch);
      parenDepth++;
      continue;
    }

    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      writeChar(ch);
      continue;
    }

    if (ch === "{") {
      const trimmed = currentLine.trimEnd();
      const isHashRecord = trimmed.endsWith("#");
      const isBlockBrace =
        !isHashRecord &&
        parenDepth === 0 &&
        (trimmed.endsWith(")") ||
          trimmed.endsWith("else") ||
          trimmed.endsWith("try") ||
          trimmed.endsWith("loop") ||
          trimmed.endsWith(":") ||
          /\b(fn|if|else|switch|while|loop|for|try|catch)\b/.test(trimmed));
      writeChar(ch);
      braceDepth++;
      if (isBlockBrace) {
        pendingBreak = true;
      }
      continue;
    }

    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      if (!atLineStart && parenDepth === 0 && !currentLine.includes("{")) {
        commitLine();
      }
      writeChar(ch);
      if (parenDepth === 0 && !currentLine.includes("{")) {
        pendingBreak = true;
      }
      continue;
    }

    if (ch === ";" && parenDepth === 0) {
      writeChar(ch);
      pendingBreak = true;
      continue;
    }

    writeChar(ch);
  }

  if (currentLine.trim().length > 0) {
    commitLine();
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.join("\n") + "\n";
}
