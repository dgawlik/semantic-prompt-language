"use strict";

const vscode = require("vscode");
const {
  isSplCatalogToml,
  getCatalogCompletions,
  getCatalogHover,
} = require("./catalog-completion.js");
const {
  getSplCompletions,
  getSplHover,
} = require("./spl-completion.js");

function mapCompletionKind(kind) {
  switch (kind) {
    case "module":
      return vscode.CompletionItemKind.Module;
    case "property":
      return vscode.CompletionItemKind.Property;
    case "method":
      return vscode.CompletionItemKind.Method;
    case "function":
      return vscode.CompletionItemKind.Function;
    case "type":
      return vscode.CompletionItemKind.Interface;
    case "variable":
      return vscode.CompletionItemKind.Variable;
    case "value":
      return vscode.CompletionItemKind.EnumMember;
    default:
      return vscode.CompletionItemKind.Text;
  }
}

function toVsCodeItems(rawItems, position) {
  if (!rawItems || rawItems.length === 0) return undefined;
  return rawItems.map((it) => {
    const item = new vscode.CompletionItem(it.label, mapCompletionKind(it.kind));
    item.detail = it.detail;
    if (it.documentation) {
      item.documentation = new vscode.MarkdownString(it.documentation);
    }
    if (it.sortText) {
      item.sortText = it.sortText;
    }
    item.insertText = it.isSnippet
      ? new vscode.SnippetString(it.insertText)
      : it.insertText;
    if (typeof it.replaceStart === "number" && typeof it.replaceEnd === "number") {
      item.range = new vscode.Range(
        new vscode.Position(position.line, it.replaceStart),
        new vscode.Position(position.line, it.replaceEnd)
      );
    }
    return item;
  });
}

function activate(context) {
  const tomlSelector = [
    { scheme: "file", pattern: "**/*.toml" },
    { scheme: "untitled", language: "toml" },
  ];

  const splSelector = [
    { scheme: "file", pattern: "**/*.spl" },
    { scheme: "untitled", language: "spl" },
  ];

  const tomlCompletionProvider = vscode.languages.registerCompletionItemProvider(
    tomlSelector,
    {
      provideCompletionItems(document, position) {
        const text = document.getText();
        const filePath = document.uri.scheme === "file" ? document.uri.fsPath : document.fileName;
        if (!isSplCatalogToml(filePath, text)) {
          return undefined;
        }
        const rawItems = getCatalogCompletions(text, position.line, position.character, {
          filePath: document.uri.scheme === "file" ? document.uri.fsPath : undefined,
        });
        return toVsCodeItems(rawItems, position);
      },
    },
    "[",
    ".",
    '"',
    "=",
    " "
  );

  const tomlHoverProvider = vscode.languages.registerHoverProvider(tomlSelector, {
    provideHover(document, position) {
      const text = document.getText();
      const filePath = document.uri.scheme === "file" ? document.uri.fsPath : document.fileName;
      if (!isSplCatalogToml(filePath, text)) {
        return undefined;
      }
      const md = getCatalogHover(text, position.line, position.character);
      if (!md) return undefined;
      return new vscode.Hover(new vscode.MarkdownString(md));
    },
  });

  const splCompletionProvider = vscode.languages.registerCompletionItemProvider(
    splSelector,
    {
      provideCompletionItems(document, position) {
        const text = document.getText();
        const rawItems = getSplCompletions(text, position.line, position.character, {
          filePath: document.uri.scheme === "file" ? document.uri.fsPath : undefined,
        });
        return toVsCodeItems(rawItems, position);
      },
    },
    ".",
    ":",
    '"',
    "{",
    " "
  );

  const splHoverProvider = vscode.languages.registerHoverProvider(splSelector, {
    provideHover(document, position) {
      const text = document.getText();
      const md = getSplHover(text, position.line, position.character, {
        filePath: document.uri.scheme === "file" ? document.uri.fsPath : undefined,
      });
      if (!md) return undefined;
      return new vscode.Hover(new vscode.MarkdownString(md));
    },
  });

  context.subscriptions.push(
    tomlCompletionProvider,
    tomlHoverProvider,
    splCompletionProvider,
    splHoverProvider
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
