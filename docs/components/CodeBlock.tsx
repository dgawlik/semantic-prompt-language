"use client";

import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

type Language = "spl" | "bash" | "json" | "toml" | "ts" | "ebnf" | "text";

interface Token {
  text: string;
  className?: string;
}

const SPL_KEYWORDS = new Set([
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
  "test",
  "with_effects",
  "extern",
  "readonly",
  "mut",
  "where",
]);

const SPL_TYPES = new Set([
  "number",
  "string",
  "boolean",
  "bigint",
  "symbol",
  "Null",
  "Object",
  "Never",
  "Primitive",
  "Numeric",
  "Callable",
  "Composite",
  "Array",
  "Option",
  "Result",
  "Ordering",
  "Map",
  "Set",
  "JsValue",
  "JsRef",
  "Error",
  "TypeInfo",
  "FieldInfo",
  "Self",
]);

const SPL_CONSTANTS = new Set(["true", "false", "null", "Some", "None", "Ok", "Err"]);
const SPL_EFFECT_NS = new Set(["fs", "net", "proc", "env", "clock", "rand", "io", "ffi", "ffi_async"]);
const SPL_BUILTINS = new Set([
  "map",
  "filter",
  "len",
  "meta",
  "from_js",
  "to_js",
  "json_parse",
  "json_stringify",
  "assert",
  "assert_eq",
  "panic",
  "checked_add",
  "checked_sub",
  "checked_mul",
  "checked_div",
  "checked_sqrt",
]);

function tokenizeSplLine(line: string): Token[] {
  const tokens: Token[] = [];
  const regex =
    /(\/\/.*$|`(?:\\.|[^`])*`|"(?:\\.|[^"\\])*"|\b(?:fs|net|proc|env|clock|rand|io)\.[A-Za-z_][A-Za-z0-9_]*|\b0[xX][0-9a-fA-F_]+n?\b|\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|\|>|=>|::|\.\.|->|>>>|<<|>>|==|!=|<=|>=|\*\*)/g;

  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ text: line.slice(last, m.index), className: "text-neutral-700" });
    }
    const word = m[0];
    if (word.startsWith("//")) {
      tokens.push({ text: word, className: "text-neutral-400 italic" });
    } else if (word.startsWith('"') || word.startsWith("`")) {
      tokens.push({ text: word, className: "text-neutral-600" });
    } else if (word.includes(".") && SPL_EFFECT_NS.has(word.split(".")[0])) {
      tokens.push({ text: word, className: "bg-red-50 px-1 font-semibold text-red-700" });
    } else if (SPL_BUILTINS.has(word)) {
      tokens.push({ text: word, className: "font-medium text-neutral-950 underline decoration-neutral-300" });
    } else if (SPL_KEYWORDS.has(word)) {
      tokens.push({ text: word, className: "font-bold text-red-600" });
    } else if (SPL_TYPES.has(word)) {
      tokens.push({ text: word, className: "font-semibold text-neutral-950" });
    } else if (SPL_CONSTANTS.has(word)) {
      tokens.push({ text: word, className: "font-semibold text-red-700" });
    } else if (/^[0-9]/.test(word)) {
      tokens.push({ text: word, className: "font-medium text-neutral-950" });
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
      tokens.push({ text: word, className: "font-semibold text-neutral-900" });
    } else if (word === "->" || word === "|>" || word === "=>" || word === "::" || word === "..") {
      tokens.push({ text: word, className: "font-bold text-red-600" });
    } else {
      tokens.push({ text: word, className: "text-neutral-950" });
    }
    last = regex.lastIndex;
  }
  if (last < line.length) {
    tokens.push({ text: line.slice(last), className: "text-neutral-700" });
  }
  return tokens;
}

const TS_KEYWORDS = new Set([
  "export",
  "import",
  "from",
  "interface",
  "type",
  "class",
  "async",
  "await",
  "function",
  "const",
  "let",
  "return",
  "if",
  "else",
  "for",
  "of",
  "while",
  "try",
  "catch",
  "true",
  "false",
  "null",
  "undefined",
]);

function tokenizeGenericCode(line: string, keywords: Set<string>, commentPrefix: string): Token[] {
  const commentRe = commentPrefix === "#" ? "#.*$" : "\\/\\/.*$";
  const rx = new RegExp(
    `(${commentRe}|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\b[A-Za-z_][A-Za-z0-9_]*\\b|\\b\\d+(?:\\.\\d+)?\\b)`,
    "g"
  );
  const out: Token[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(line)) !== null) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), className: "text-neutral-600" });
    const w = m[0];
    if (w.startsWith(commentPrefix)) out.push({ text: w, className: "text-neutral-400 italic" });
    else if (w.startsWith('"') || w.startsWith("'")) out.push({ text: w, className: "text-neutral-600" });
    else if (keywords.has(w)) out.push({ text: w, className: "font-bold text-red-600" });
    else if (/^[0-9]/.test(w)) out.push({ text: w, className: "font-medium text-neutral-950" });
    else out.push({ text: w, className: "text-neutral-950" });
    last = rx.lastIndex;
  }
  if (last < line.length) out.push({ text: line.slice(last), className: "text-neutral-600" });
  return out;
}

function tokenizeLine(line: string, lang: Language): Token[] {
  if (lang === "spl") return tokenizeSplLine(line);
  if (lang === "ts") return tokenizeGenericCode(line, TS_KEYWORDS, "//");
  if (lang === "bash") {
    if (line.trimStart().startsWith("#")) return [{ text: line, className: "text-neutral-400 italic" }];
    return [{ text: line, className: "text-neutral-950" }];
  }
  if (lang === "ebnf") {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("(*")) return [{ text: line, className: "text-neutral-400 italic" }];
    const eq = line.indexOf("=");
    if (eq > 0 && !trimmed.startsWith("|")) {
      return [
        { text: line.slice(0, eq), className: "font-bold text-red-600" },
        { text: line.slice(eq), className: "text-neutral-800" },
      ];
    }
    return [{ text: line, className: "text-neutral-800" }];
  }
  if (lang === "json") {
    const out: Token[] = [];
    const rx = /("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(line)) !== null) {
      if (m.index > last) out.push({ text: line.slice(last, m.index), className: "text-neutral-500" });
      const w = m[0];
      const nextChar = line[rx.lastIndex];
      if (w.startsWith('"') && nextChar === ":") out.push({ text: w, className: "font-semibold text-neutral-950" });
      else if (w.startsWith('"')) out.push({ text: w, className: "text-neutral-600" });
      else if (/^[tfn]/.test(w)) out.push({ text: w, className: "font-bold text-red-600" });
      else out.push({ text: w, className: "font-medium text-neutral-950" });
      last = rx.lastIndex;
    }
    if (last < line.length) out.push({ text: line.slice(last), className: "text-neutral-500" });
    return out;
  }
  if (lang === "toml") {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) return [{ text: line, className: "text-neutral-400 italic" }];
    if (trimmed.startsWith("[")) return [{ text: line, className: "font-bold text-red-600" }];
    const out: Token[] = [];
    const rx = /(#.*$|"(?:\\.|[^"\\])*"|'[^']*'|\b(?:true|false)\b|-?\d[\d_]*(?:\.\d[\d_]*)?|[A-Za-z0-9_-]+(?=\s*=))/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(line)) !== null) {
      if (m.index > last) out.push({ text: line.slice(last, m.index), className: "text-neutral-500" });
      const w = m[0];
      if (w.startsWith("#")) out.push({ text: w, className: "text-neutral-400 italic" });
      else if (w.startsWith('"') || w.startsWith("'")) out.push({ text: w, className: "text-neutral-600" });
      else if (w === "true" || w === "false") out.push({ text: w, className: "font-bold text-red-600" });
      else if (/^-?\d/.test(w)) out.push({ text: w, className: "font-medium text-neutral-950" });
      else out.push({ text: w, className: "font-semibold text-neutral-950" });
      last = rx.lastIndex;
    }
    if (last < line.length) out.push({ text: line.slice(last), className: "text-neutral-500" });
    return out;
  }
  return [{ text: line, className: "text-neutral-800" }];
}

export function CodeBlock({
  code,
  language = "spl",
  title,
  maxHeight,
  showLineNumbers = false,
}: {
  code: string;
  language?: Language;
  title?: string;
  maxHeight?: string;
  showLineNumbers?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const lines = code.replace(/\r\n/g, "\n").split("\n");

  return (
    <div className="group relative overflow-hidden border border-neutral-950 bg-neutral-50">
      {title && (
        <div className="flex items-center justify-between border-b border-neutral-950 bg-neutral-950 px-4 py-2 text-white">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 bg-red-600" />
            <span className="font-mono text-[11px] font-medium uppercase tracking-wider">{title}</span>
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 border border-neutral-700 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-neutral-300 transition hover:border-white hover:text-white"
          >
            {copied ? <Check className="h-3 w-3 text-red-400" /> : <Copy className="h-3 w-3" />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
      {!title && (
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code"
          className="absolute right-2.5 top-2.5 z-10 inline-flex items-center gap-1 border border-neutral-300 bg-white px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-neutral-700 opacity-0 transition hover:border-neutral-950 hover:text-neutral-950 group-hover:opacity-100"
        >
          {copied ? <Check className="h-3 w-3 text-red-600" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      )}
      <pre
        className="overflow-auto p-4 font-mono text-[12.5px] leading-6"
        style={maxHeight ? { maxHeight } : undefined}
      >
        <code className="table w-full">
          {lines.map((line, i) => (
            <div key={i} className="table-row">
              {showLineNumbers && (
                <span className="table-cell select-none pr-4 text-right text-neutral-400">{i + 1}</span>
              )}
              <span className="table-cell whitespace-pre">
                {tokenizeLine(line, language).map((tok, j) => (
                  <span key={j} className={tok.className}>
                    {tok.text}
                  </span>
                ))}
                {line === "" ? "\n" : null}
              </span>
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}
