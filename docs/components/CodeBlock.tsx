"use client";

import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

type Language = "spl" | "splb" | "bash" | "json" | "text";

interface Token {
  text: string;
  className?: string;
}

const SPL_KEYWORDS = new Set([
  "type",
  "input",
  "state",
  "fn",
  "let",
  "mut",
  "if",
  "else",
  "switch",
  "case",
  "default",
  "while",
  "for",
  "in",
  "break",
  "continue",
  "return",
  "try",
  "catch",
  "as",
]);

const SPL_TYPES = new Set(["bool", "int", "float", "string", "json", "void", "Error", "list", "map"]);
const SPL_CONSTANTS = new Set(["true", "false", "null"]);
const SPL_EFFECT_NS = new Set(["model", "web", "fs", "shell", "tool", "mcp"]);
const SPL_BUILTINS = new Set(["str", "list", "map", "math", "json", "len", "log"]);

function tokenizeSplLine(line: string): Token[] {
  const tokens: Token[] = [];
  const regex =
    /(\/\/.*$|`(?:\\.|[^`])*`|"(?:\\.|[^"\\])*"|\b(?:model|web|fs|shell|tool|mcp)\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?|\b(?:str|list|map|math|json)\.[A-Za-z_][A-Za-z0-9_]*|\b0[xX][0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|\?\?|\?\.\[|\?\.|->|>>>|<<|>>|==|!=|<=|>=|&&|\|\|)/g;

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
    } else if (word.includes(".") && SPL_BUILTINS.has(word.split(".")[0])) {
      tokens.push({ text: word, className: "font-medium text-neutral-950 underline decoration-neutral-300" });
    } else if (word === "len" || word === "log") {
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
    } else if (word === "??" || word === "?." || word === "?.[" || word === "->") {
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

function tokenizeSplbLine(line: string): Token[] {
  const tokens: Token[] = [];
  const dirMatch = /^(SPLB|CATALOG|CAPS|INPUTS|STATE|CONSTS|TYPES|SCHEMAS|FN|END)(\b.*)$/.exec(line);
  if (dirMatch) {
    tokens.push({ text: dirMatch[1], className: "font-bold text-red-600" });
    if (dirMatch[2]) tokens.push({ text: dirMatch[2], className: "text-neutral-800" });
    return tokens;
  }

  const insMatch = /^(\s*)(\d{4,}:)(\s+)([A-Z0-9_]+)(.*)$/.exec(line);
  if (insMatch) {
    tokens.push({ text: insMatch[1] });
    tokens.push({ text: insMatch[2], className: "text-neutral-400" });
    tokens.push({ text: insMatch[3] });
    const op = insMatch[4];
    const opClass = op.startsWith("EFF_")
      ? "bg-red-50 px-1 font-bold text-red-700"
      : op.startsWith("JMP") || op.startsWith("CALL") || op === "RET" || op.startsWith("TRY_")
        ? "font-bold text-neutral-950"
        : "font-medium text-neutral-800";
    tokens.push({ text: op, className: opClass });
    if (insMatch[5]) {
      tokens.push({ text: insMatch[5], className: "text-neutral-600" });
    }
    return tokens;
  }

  const poolMatch = /^(\s*)(c\d+|t\d+|s\d+)(\s+)([IFSJ]\s+)?(.*)$/.exec(line);
  if (poolMatch) {
    tokens.push({ text: poolMatch[1] });
    tokens.push({ text: poolMatch[2], className: "font-bold text-neutral-950" });
    tokens.push({ text: poolMatch[3] });
    if (poolMatch[4]) tokens.push({ text: poolMatch[4], className: "font-bold text-red-600" });
    tokens.push({ text: poolMatch[5], className: "text-neutral-600" });
    return tokens;
  }

  return [{ text: line, className: "text-neutral-800" }];
}

function tokenizeLine(line: string, lang: Language): Token[] {
  if (lang === "spl") return tokenizeSplLine(line);
  if (lang === "splb") return tokenizeSplbLine(line);
  if (lang === "bash") {
    if (line.trimStart().startsWith("#")) return [{ text: line, className: "text-neutral-400 italic" }];
    return [{ text: line, className: "text-neutral-950" }];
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
