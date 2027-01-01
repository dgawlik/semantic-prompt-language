# SPL v6 Language Support for VS Code

Syntax highlighting, bracket/comment configuration, snippets, hover docs, and effect/stdlib completions for **SPL v6** (`.spl`).

## Features
- Full TextMate grammar (`syntaxes/spl.tmLanguage.json`) matching `grammar/spl_v6.ebnf`:
  - Keywords, visibility modifiers (`pub`, `async`, `extern`, `readonly`, `mut`), and control flow (`match`, `with_effects`, `test`, `and`, `or`, `is`)
  - Primitive & built-in types (`number`, `string`, `boolean`, `bigint`, `symbol`, `Null`, `Object`, `Never`, `Array`, `Option`, `Result`, `Ordering`, `Map`, `Set`, `JsRef`, `JsValue`)
  - Built-in traits (`Add`, `Eq`, `Ord`, `From`, `To`, `TryFrom`, `TryTo`, `FromJs`, `ToJs`)
  - Effect namespaces (`fs.*`, `net.*`, `proc.*`, `env.*`, `clock.*`, `rand.*`, `io.*`) and effect arrows (`-[fs, clock]->`)
  - Recursive template-string interpolation (`` `Hello ${user.name}` ``)
  - Numbers & BigInts (`42`, `3.14e-2`, `0xFF`, `120n`, `0xFFn`)
- Code snippets (`fn`, `pfn`, `struct`, `enum`, `trait`, `impl`, `aeffect`, `match`, `testfx`)
- Dot-triggered completions for core effects (`fs.`, `net.`, `clock.`, etc.) and hover hints for core types/builtins

## Build a `.vsix` Package

Build a distributable `.vsix` archive (zero external dependencies):

```bash
npm run build:vscode
# Output: dist/spl-lang-6.0.0.vsix
code --install-extension dist/spl-lang-6.0.0.vsix
```

## Install Locally

From the repository root:

```bash
npm run install:vscode
```

Uninstall:

```bash
npm run uninstall:vscode
```

Then reload VS Code (`Ctrl+Shift+P` → **Developer: Reload Window**).
