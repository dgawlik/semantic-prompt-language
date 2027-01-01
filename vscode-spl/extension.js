"use strict";

const vscode = require("vscode");

const EFFECT_MEMBERS = {
  fs: [
    { name: "read_file", detail: "(path: string) -> Result[string, Error] [async]", doc: "Read UTF-8 file contents." },
    { name: "write_file", detail: "(path: string, content: string) -> Result[Null, Error] [async]", doc: "Write UTF-8 file contents." },
    { name: "exists", detail: "(path: string) -> boolean [async]", doc: "Check whether a path exists." },
  ],
  net: [
    { name: "fetch", detail: "(url: string) -> Result[{ status: number, body: string }, Error] [async]", doc: "Perform an HTTP request." },
  ],
  proc: [
    { name: "run", detail: "(cmd: string, args: Array[string]) -> Result[{ code: number, stdout: string, stderr: string }, Error] [async]", doc: "Execute an external process." },
  ],
  env: [
    { name: "get", detail: "(key: string) -> Option[string] [sync]", doc: "Read an environment variable." },
  ],
  clock: [
    { name: "now_ms", detail: "() -> number [sync]", doc: "Current epoch timestamp in milliseconds." },
  ],
  rand: [
    { name: "next", detail: "() -> number [sync]", doc: "Generate a finite random float in [0, 1)." },
  ],
  io: [
    { name: "println", detail: "(msg: string) -> Null [sync]", doc: "Write a line to stdout." },
  ],
};

const CORE_TYPES = [
  ["number", "Finite IEEE-754 float64 (NaN/Infinity forbidden; -0 normalized to 0)."],
  ["string", "Immutable UTF-16 string."],
  ["boolean", "Boolean literal true | false."],
  ["bigint", "Arbitrary-precision signed integer."],
  ["symbol", "Opaque identity token."],
  ["Null", "Unit type with sole value null (no undefined in SPL v6)."],
  ["Object", "Top type (⊤): every type T <: Object."],
  ["Never", "Bottom type (⊥): uninhabited diverging type."],
  ["Array", "Array[T] — mutable, strictly invariant resizable sequence; arr[i] -> Option[T]."],
  ["Option", "Option[T] — nominal enum { Some(T), None }."],
  ["Result", "Result[T, E] — nominal enum { Ok(T), Err(E) }."],
  ["Ordering", "Ordering — nominal enum { Less, Equal, Greater }."],
  ["Map", "Map[K, V] — mutable key-value map shim over JS Map."],
  ["Set", "Set[T] — mutable set shim over JS Set."],
  ["JsValue", "Untyped JS boundary value validated via FromJs / ToJs."],
  ["JsRef", "JsRef[T] — zero-copy opaque handle for stateful JS class instances."],
  ["Primitive", "Built-in interface for immutable primitive values."],
  ["Numeric", "Built-in interface implemented by number and bigint."],
];

const CORE_BUILTINS = [
  ["map", "(items: Array[A], f: (A) -[E]-> B) -[E]-> Array[B] — effect-polymorphic map."],
  ["filter", "(items: Array[A], f: (A) -[E]-> boolean) -[E]-> Array[A] — effect-polymorphic filter."],
  ["len", "(items: Array[T]) -> number — array length."],
  ["meta", "meta[T]() -> TypeInfo — runtime reflection descriptor (fields, variants, construct)."],
  ["from_js", "from_js[T](raw: JsValue) -> Result[T, FfiError] — cycle-safe runtime-validating FFI import."],
  ["to_js", "to_js(val: Object) -> JsValue — cycle-safe FFI export."],
  ["json_parse", "(text: string) -> Result[Object, Error] — strict finite JSON parser."],
  ["json_stringify", "(val: Object) -> Result[string, Error] — JSON serializer."],
  ["assert", "(cond: boolean) -> Null — traps if condition is false."],
  ["assert_eq", "(a: T, b: T) -> Null — traps if a != b."],
  ["panic", "(msg: string) -> Never — raises an uncatchable SplTrap::Panic."],
];

const HOVER_DOCS = new Map([
  ...CORE_TYPES,
  ...CORE_BUILTINS,
  ["with_effects", "Scoped concurrency-safe effect handler override used in tests: `with_effects { fs: { ... } } { ... }`."],
  ["and", "Short-circuiting boolean AND with flow-sensitive type narrowing (requires explicit parens when mixed with other operators)."],
  ["or", "Short-circuiting boolean OR with flow-sensitive type narrowing."],
  ["is", "Runtime type test operator (`x is Type`) enabling flow-sensitive narrowing."],
]);

function activate(context) {
  const completionProvider = vscode.languages.registerCompletionItemProvider(
    { language: "spl" },
    {
      provideCompletionItems(document, position) {
        const linePrefix = document.lineAt(position).text.slice(0, position.character);

        // Effect namespace member completion: `fs.`, `net.`, `clock.`, etc.
        const effMatch = /\b(fs|net|proc|env|clock|rand|io)\.$/.exec(linePrefix);
        if (effMatch) {
          const members = EFFECT_MEMBERS[effMatch[1]] || [];
          return members.map((m) => {
            const item = new vscode.CompletionItem(m.name, vscode.CompletionItemKind.Method);
            item.detail = m.detail;
            item.documentation = new vscode.MarkdownString(m.doc);
            return item;
          });
        }

        const items = [];
        for (const [name, doc] of CORE_TYPES) {
          const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.TypeParameter);
          item.detail = "SPL v6 type";
          item.documentation = new vscode.MarkdownString(doc);
          items.push(item);
        }
        for (const [name, doc] of CORE_BUILTINS) {
          const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Function);
          item.detail = "SPL v6 builtin";
          item.documentation = new vscode.MarkdownString(doc);
          items.push(item);
        }
        for (const eff of Object.keys(EFFECT_MEMBERS)) {
          const item = new vscode.CompletionItem(eff, vscode.CompletionItemKind.Module);
          item.detail = "SPL v6 core effect";
          items.push(item);
        }
        return items;
      },
    },
    "."
  );

  const hoverProvider = vscode.languages.registerHoverProvider(
    { language: "spl" },
    {
      provideHover(document, position) {
        const range = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
        if (!range) return null;
        const word = document.getText(range);
        const doc = HOVER_DOCS.get(word);
        if (!doc) return null;
        return new vscode.Hover(new vscode.MarkdownString(`**\`${word}\`** — ${doc}`), range);
      },
    }
  );

  context.subscriptions.push(completionProvider, hoverProvider);
}

function deactivate() {}

module.exports = { activate, deactivate };
