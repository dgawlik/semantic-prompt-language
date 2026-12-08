# SPL v5 VS Code Extension

Provides TextMate syntax highlighting, bracket/comment/folding configuration, snippets, and **full code completion + hover documentation** for both **`.spl` source files** and **`catalog.toml` / `spl.toml` / per-file sidecar `<stem>.toml` files**:

- **`.spl` IntelliSense**:
  - **Catalog tools & MCP**: `tool.<name>`, `mcp.<server>.<tool>` (with typed `#{ ... }` argument snippets & descriptions), plus string-literal completion for `model.ask[T]("...")`, `model.decide("...")`, `fs.<op>("...")`, `shell.run("...")`, `sys.env("...")`, and `web.fetch` methods — respecting per-file `<stem>.toml` sidecars when present.
  - **Built-in stdlib (pipe-aware)**: `str.*`, `seq.*`, `rec.*`, `json.*`, `math.*`, `sys.*`, `list.*`, `map.*`, `log()`, `len()`, automatically omitting the piped first argument after `|>`.
  - **Imports & symbols**: `use self::<submod>::{ ... }` and `use <pkg>::{ ... }` auto-discover sibling `.spl` files and local `[dependencies]` packages, and complete imported `pub fn` / `pub async fn` / `pub type` symbols directly in code with full signatures and hover docs.
- **`catalog.toml` / `spl.toml` / sidecar `.toml` IntelliSense**:
  - Section snippets, section-aware keys & values, host profile remapping in `[dependencies.*.grant.*]`, and master-ceiling-aware sidecar suggestions.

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
