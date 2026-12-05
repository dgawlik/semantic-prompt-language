# SPL v5 VS Code Syntax Highlighting Extension

Provides TextMate syntax highlighting, bracket/comment/folding configuration, and code snippets for **SPL v5** (`.spl`) files—including named modules (`module`, `use`, `pub`), optional record fields (`field?: T`), discriminated tagged unions, pipes (`|>`), ranges (`..` / `..=`), template strings (`` `${expr}` ``), all effect namespaces (`model.*`, `web.*`, `fs.*`, `shell.run`, `tool.*`, `mcp.*`), and the full orthogonal standard library (`seq`, `rec`, `str`, `json`, `math`, `sys`).

## Install

From the repository root:

```bash
npm run install:vscode
```

Auto-detects installed extension directories for VS Code, VS Code Insiders, Cursor, Antigravity, and Windsurf. To install to a custom directory:

```bash
node vscode-spl/install.mjs --dir /path/to/extensions
```

Reload the editor window (`Developer: Reload Window`) after installing.

## Uninstall

```bash
npm run uninstall:vscode
```
