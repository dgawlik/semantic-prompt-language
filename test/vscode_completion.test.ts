import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const completionMod = require(path.resolve("vscode-spl/catalog-completion.js")) as {
  isSplCatalogToml: (filePath: string | undefined, text: string) => boolean;
  getCatalogCompletions: (
    text: string,
    lineIndex: number,
    charIndex: number,
    opts?: { filePath?: string }
  ) => Array<{
    label: string;
    kind: string;
    insertText: string;
    isSnippet: boolean;
    detail?: string;
    documentation?: string;
    replaceStart?: number;
    replaceEnd?: number;
  }>;
  getCatalogHover: (text: string, lineIndex: number, charIndex: number) => string | null;
};

const splCompletionMod = require(path.resolve("vscode-spl/spl-completion.js")) as {
  getSplCompletions: (
    text: string,
    lineIndex: number,
    charIndex: number,
    opts?: { filePath?: string }
  ) => Array<{
    label: string;
    kind: string;
    insertText: string;
    isSnippet: boolean;
    detail?: string;
    documentation?: string;
    replaceStart?: number;
    replaceEnd?: number;
  }>;
  getSplHover: (
    text: string,
    lineIndex: number,
    charIndex: number,
    opts?: { filePath?: string }
  ) => string | null;
};

describe("VS Code Extension — catalog.toml / spl.toml / Sidecar Capability Completion", () => {
  it("completes capability section headers, keys, values, and dependency grant host profiles", () => {
    // 1. Typing `[` with VS Code auto-closed `]` replaces cleanly without duplicate brackets
    const headerDoc = "[]";
    const hdrItems = completionMod.getCatalogCompletions(headerDoc, 0, 1);
    const webFetch = hdrItems.find((i) => i.label === "[web.fetch]");
    assert.ok(webFetch, "must suggest [web.fetch]");
    assert.equal(webFetch.replaceStart, 0);
    assert.equal(webFetch.replaceEnd, 2);
    assert.ok(hdrItems.some((i) => i.label === "[entry]"), "must suggest [entry]");

    const kindItems = completionMod.getCatalogCompletions('[package]\nkind = ""', 1, 8);
    assert.ok(kindItems.some((i) => i.label === "app"));
    assert.ok(kindItems.some((i) => i.label === "lib"));

    const entryKeys = completionMod.getCatalogCompletions("[entry]\n", 1, 0);
    assert.ok(entryKeys.some((i) => i.label === "file"));
    assert.ok(entryKeys.some((i) => i.label === "fn"));

    // 2. Typing `[[` suggests [[workflows]]
    const arrItems = completionMod.getCatalogCompletions("[[]]", 0, 2);
    assert.ok(arrItems.some((i) => i.label === "[[workflows]]"));
    assert.equal(arrItems.some((i) => i.label === "[models]"), false);

    // 3. Keys inside [web.fetch] omit already declared keys
    const wfDoc = ['[web.fetch]', 'domains = ["api.example.com"]', ""].join("\n");
    const wfKeys = completionMod.getCatalogCompletions(wfDoc, 2, 0);
    assert.ok(wfKeys.some((i) => i.label === "methods"));
    assert.ok(wfKeys.some((i) => i.label === "block_private_ips"));
    assert.equal(wfKeys.some((i) => i.label === "domains"), false);

    // 4. Value completion inside quotes for methods, fs, and tool shorthand types
    const methodsDoc = '[web.fetch]\nmethods = [""]';
    const methodItems = completionMod.getCatalogCompletions(methodsDoc, 1, 12);
    assert.ok(methodItems.some((i) => i.label === "GET" && i.insertText === "GET"));
    assert.ok(methodItems.some((i) => i.label === "POST"));

    const fsDoc = '[fs]\nworkspace = ""';
    const fsItems = completionMod.getCatalogCompletions(fsDoc, 1, 13);
    assert.ok(fsItems.some((i) => i.label === "read" && i.insertText === "read"));
    assert.ok(fsItems.some((i) => i.label === "readwrite"));

    const toolDoc = '[tools.score]\nargs = { amount = "" }';
    const toolTypes = completionMod.getCatalogCompletions(toolDoc, 1, 19);
    assert.ok(toolTypes.some((i) => i.label === "int"));
    assert.ok(toolTypes.some((i) => i.label === "string[]"));

    // 5. Dependency grant remapping suggests host profiles from [models]
    const grantDoc = [
      "[models]",
      'default = "gpt-6-luna"',
      'fast = "gpt-4.1-mini"',
      "",
      "[dependencies.summarizer.grant.models]",
      'extractor = ""',
    ].join("\n");
    const grantVals = completionMod.getCatalogCompletions(grantDoc, 5, 13);
    assert.ok(grantVals.some((i) => i.label === "default"));
    assert.ok(grantVals.some((i) => i.label === "fast"));

    // 6. Hover documentation for headers & keys
    const hdrHover = completionMod.getCatalogHover("[web.fetch]\nblock_private_ips = true\n", 0, 4);
    assert.ok(hdrHover && hdrHover.includes("SSRF-protected"));
    const keyHover = completionMod.getCatalogHover("[web.fetch]\nblock_private_ips = true\n", 1, 4);
    assert.ok(keyHover && keyHover.includes("block_private_ips"));
  });

  it("reads parent master spl.toml ceiling for sidecar completions and ignores unrelated TOML files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-vscode-cap-"));
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "spl.toml"),
        [
          "[models]",
          'analyst = "gpt-6-luna"',
          "",
          "[fs]",
          'reports = "readwrite"',
          "",
          "[web.fetch]",
          'domains = ["api.github.com", "api.frankfurter.dev"]',
          'methods = ["GET"]',
          "",
          "[env]",
          'allow = ["GITHUB_TOKEN"]',
          "",
          "[tools.risk_score]",
          'args = { x = "int" }',
          'returns = { ok = "bool" }',
        ].join("\n"),
        "utf8"
      );

      const sidecarPath = path.join(dir, "src", "fetcher.toml");
      fs.writeFileSync(sidecarPath, "[web.fetch]\n", "utf8");

      assert.equal(completionMod.isSplCatalogToml(sidecarPath, "[web.fetch]\n"), true);

      // Sidecar [web.fetch] domains suggests parent master ceiling domains
      const domDoc = '[web.fetch]\ndomains = [""]';
      const domItems = completionMod.getCatalogCompletions(domDoc, 1, 12, { filePath: sidecarPath });
      assert.ok(domItems.some((i) => i.label === "api.github.com"));
      assert.ok(domItems.some((i) => i.label === "api.frankfurter.dev"));

      // Sidecar [models] keys suggests parent master ceiling profile `analyst`
      const modDoc = "[models]\n";
      const modItems = completionMod.getCatalogCompletions(modDoc, 1, 0, { filePath: sidecarPath });
      assert.ok(modItems.some((i) => i.label === "analyst"));

      // Sidecar [fs] keys suggests parent master ceiling root `reports`
      const fsDoc = "[fs]\n";
      const fsItems = completionMod.getCatalogCompletions(fsDoc, 1, 0, { filePath: sidecarPath });
      assert.ok(fsItems.some((i) => i.label === "reports"));

      // Sidecar `[` suggests ceiling JS tool `[tools.risk_score]`
      const secItems = completionMod.getCatalogCompletions("[", 0, 1, { filePath: sidecarPath });
      assert.ok(secItems.some((i) => i.label === "[tools.risk_score]"));

      // Unrelated Cargo.toml outside an SPL project is NOT treated as an SPL catalog
      const unrelatedDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-non-spl-"));
      try {
        const cargoPath = path.join(unrelatedDir, "Cargo.toml");
        fs.writeFileSync(cargoPath, '[package]\nname = "rust_app"\n', "utf8");
        assert.equal(completionMod.isSplCatalogToml(cargoPath, '[package]\nname = "rust_app"\n'), false);
      } finally {
        fs.rmSync(unrelatedDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completes MCP tools, JS tools, catalog profiles/roots, pipe-aware built-ins, and imported pub methods in .spl files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-vscode-spl-"));
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "packages", "math_pkg", "src"), { recursive: true });

      // Dependency package
      fs.writeFileSync(
        path.join(dir, "packages", "math_pkg", "src", "math_pkg.spl"),
        [
          "module math_pkg;",
          "pub type ScoreBox = { score: Int };",
          "fn private_helper() -> Int { return 1; }",
          "pub fn clamp_score(x: Int) -> ScoreBox { return #{ score: x }; }",
        ].join("\n"),
        "utf8"
      );

      // Sibling module
      fs.writeFileSync(
        path.join(dir, "src", "fetcher.spl"),
        [
          "module fetcher;",
          "fn internal_url() -> Str { return \"x\"; }",
          "pub async fn fetch_repo(repo: Str) -> Str { return repo; }",
        ].join("\n"),
        "utf8"
      );

      // Master spl.toml with models, fs, shell, env, tools, mcp, and dependency
      fs.writeFileSync(
        path.join(dir, "spl.toml"),
        [
          "[models]",
          'analyst = "gpt-6-luna"',
          "",
          "[decisions]",
          'router = "gpt-6-luna"',
          "",
          "[fs]",
          'workspace = "read"',
          'output = "readwrite"',
          "",
          "[env]",
          'allow = ["GITHUB_TOKEN"]',
          "",
          "[shell.git_status]",
          'command = "git status -- ${path}"',
          'args = { path = "string" }',
          "",
          "[tools.score_risk]",
          'description = "Score transaction risk"',
          'args = { amount_cents = "int", tier = "string" }',
          'returns = { score = "float" }',
          "",
          "[mcp.crm.get_customer]",
          'description = "Fetch customer from CRM"',
          'args = { customer_id = "string" }',
          'returns = { tier = "string" }',
          "",
          "[dependencies.math_pkg]",
          'path = "./packages/math_pkg"',
        ].join("\n"),
        "utf8"
      );

      const workflowPath = path.join(dir, "workflow.spl");

      // 1. MCP server & tool completion (`mcp.` -> `crm`, `mcp.crm.` -> `get_customer(#{ customer_id: ... })`)
      const mcpSrvs = splCompletionMod.getSplCompletions("let c = await mcp.", 0, 18, { filePath: workflowPath });
      assert.ok(mcpSrvs.some((i) => i.label === "crm"));

      const mcpTools = splCompletionMod.getSplCompletions("let c = await mcp.crm.", 0, 22, { filePath: workflowPath });
      const getCust = mcpTools.find((i) => i.label === "get_customer");
      assert.ok(getCust, "must suggest mcp.crm.get_customer");
      assert.match(getCust.insertText, /get_customer\(#\{ customer_id:/);
      assert.match(getCust.documentation ?? "", /Fetch customer from CRM/);

      // 2. Host JS tool completion (`tool.` -> `score_risk(#{ amount_cents: ..., tier: ... })`)
      const jsTools = splCompletionMod.getSplCompletions("let r = tool.", 0, 13, { filePath: workflowPath });
      const scoreRisk = jsTools.find((i) => i.label === "score_risk");
      assert.ok(scoreRisk, "must suggest tool.score_risk");
      assert.match(scoreRisk.insertText, /score_risk\(#\{ amount_cents:.*tier:/);

      // 3. Catalog string-literal completions (model, decision, fs, shell, sys.env)
      const modelProfs = splCompletionMod.getSplCompletions('await model.ask[Str]("")', 0, 22, { filePath: workflowPath });
      assert.ok(modelProfs.some((i) => i.label === "analyst"));

      const decProfs = splCompletionMod.getSplCompletions('await model.decide("")', 0, 20, { filePath: workflowPath });
      assert.ok(decProfs.some((i) => i.label === "router"));

      const fsRoots = splCompletionMod.getSplCompletions('fs.read("")', 0, 9, { filePath: workflowPath });
      assert.ok(fsRoots.some((i) => i.label === "workspace"));
      assert.ok(fsRoots.some((i) => i.label === "output"));

      const shellProfs = splCompletionMod.getSplCompletions('shell.run("")', 0, 11, { filePath: workflowPath });
      assert.ok(shellProfs.some((i) => i.label === "git_status"));

      const envVars = splCompletionMod.getSplCompletions('sys.env("")', 0, 9, { filePath: workflowPath });
      assert.ok(envVars.some((i) => i.label === "GITHUB_TOKEN"));

      // 4. Built-ins (standalone vs pipe-aware)
      const seqStandalone = splCompletionMod.getSplCompletions("let xs = seq.", 0, 13, { filePath: workflowPath });
      const mapStandalone = seqStandalone.find((i) => i.label === "map");
      assert.ok(mapStandalone && mapStandalone.insertText.startsWith("map(${1:items},"));

      const seqPiped = splCompletionMod.getSplCompletions("let xs = items |> seq.", 0, 22, { filePath: workflowPath });
      const mapPiped = seqPiped.find((i) => i.label === "map");
      assert.ok(mapPiped && mapPiped.insertText.startsWith("map((${1:x}) =>"));

      const strBuiltins = splCompletionMod.getSplCompletions("let s = str.", 0, 12, { filePath: workflowPath });
      assert.ok(strBuiltins.some((i) => i.label === "url_encode"));
      assert.ok(strBuiltins.some((i) => i.label === "parse_int"));

      // 5. `use` import discovery (siblings & local dependencies; private fns excluded)
      const useTop = splCompletionMod.getSplCompletions("use ", 0, 4, { filePath: workflowPath });
      assert.ok(useTop.some((i) => i.label === "self::fetcher"));
      assert.ok(useTop.some((i) => i.label === "math_pkg"));

      const useFetcher = splCompletionMod.getSplCompletions("use self::fetcher::{ ", 0, 21, { filePath: workflowPath });
      assert.ok(useFetcher.some((i) => i.label === "fetch_repo"));
      assert.equal(useFetcher.some((i) => i.label === "internal_url"), false, "private fn must not be suggested");

      const useMath = splCompletionMod.getSplCompletions("use math_pkg::{ ", 0, 16, { filePath: workflowPath });
      assert.ok(useMath.some((i) => i.label === "clamp_score"));
      assert.ok(useMath.some((i) => i.label === "ScoreBox"));
      assert.equal(useMath.some((i) => i.label === "private_helper"), false);

      // 6. Imported method & type completions inside workflow body
      const fullWorkflow = [
        "use self::fetcher::{ fetch_repo };",
        "use math_pkg::{ clamp_score, ScoreBox };",
        "pub async fn run(repo: Str) -> Str {",
        "  let data = await fet",
        "}",
      ].join("\n");
      const bodyItems = splCompletionMod.getSplCompletions(fullWorkflow, 3, 22, { filePath: workflowPath });
      const fetchItem = bodyItems.find((i) => i.label === "fetch_repo");
      assert.ok(fetchItem, "must complete imported fetch_repo");
      assert.equal(fetchItem.insertText, "fetch_repo(${1:repo})");
      assert.ok(bodyItems.some((i) => i.label === "clamp_score"));
      assert.ok(bodyItems.some((i) => i.label === "ScoreBox"));

      // 7. Hover docs for MCP tool, JS tool, built-in, and imported method
      const mcpHover = splCompletionMod.getSplHover("let c = await mcp.crm.get_customer(#{});", 0, 26, { filePath: workflowPath });
      assert.ok(mcpHover && mcpHover.includes("Fetch customer from CRM"));

      const toolHover = splCompletionMod.getSplHover("let r = tool.score_risk(#{});", 0, 16, { filePath: workflowPath });
      assert.ok(toolHover && toolHover.includes("Score transaction risk"));

      const builtinHover = splCompletionMod.getSplHover("let x = seq.map(xs, (a) => a);", 0, 13, { filePath: workflowPath });
      assert.ok(builtinHover && builtinHover.includes("seq.map"));

      const impHover = splCompletionMod.getSplHover(
        "use self::fetcher::{ fetch_repo };\nlet r = await fetch_repo(\"a/b\");",
        1,
        18,
        { filePath: workflowPath }
      );
      assert.ok(impHover && impHover.includes("async fn fetch_repo(repo: Str) -> Str") && impHover.includes("self::fetcher"));

      // 8. Auto-discovered vendored package under `dependencies/` (not listed in spl.toml [dependencies])
      fs.mkdirSync(path.join(dir, "dependencies", "vendored_util", "src"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "dependencies", "vendored_util", "catalog.toml"),
        '[package]\nname = "vendored_util"\nversion = "0.1.0"\nkind = "lib"\n',
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "dependencies", "vendored_util", "src", "vendored_util.spl"),
        "module vendored_util;\npub fn shout(s: Str) -> Str { return str.upper(s); }\n",
        "utf8"
      );
      const useWithVendor = splCompletionMod.getSplCompletions("use ", 0, 4, { filePath: workflowPath });
      assert.ok(useWithVendor.some((i) => i.label === "vendored_util"));
      const useVendorSyms = splCompletionMod.getSplCompletions("use vendored_util::{ ", 0, 21, { filePath: workflowPath });
      assert.ok(useVendorSyms.some((i) => i.label === "shout"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
