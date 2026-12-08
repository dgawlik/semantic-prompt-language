import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  OpenAiClientLike,
  auditProjectDependencies,
  buildCatalogLarkGrammar,
  buildPackageRefactorGraph,
  moveFunctionInPackage,
  parse,
  parsePackageManifestText,
  prepareAiRefactorContext,
  refactorFunctionWithAi,
  renameSymbolInPackage,
} from "../src/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
}

function createSampleAppPackage(root: string): {
  manifestPath: string;
  fetcherPath: string;
  workflowPath: string;
} {
  const manifestPath = path.join(root, "catalog.toml");
  const fetcherPath = path.join(root, "src", "fetcher.spl");
  const fetcherToml = path.join(root, "src", "fetcher.toml");
  const workflowPath = path.join(root, "src", "workflow.spl");

  writeFile(
    manifestPath,
    `[package]
name = "demo_app"
version = "0.1.0"
kind = "app"

[entry]
file = "src/workflow.spl"

[web.fetch]
enabled = true
allowed_domains = ["api.github.com"]
allowed_methods = ["GET"]
`
  );

  writeFile(
    fetcherToml,
    `[web.fetch]
enabled = true
allowed_domains = ["api.github.com"]
allowed_methods = ["GET"]
`
  );

  writeFile(
    fetcherPath,
    `module fetcher;

pub type RepoRef = { owner: Str, name: Str };

// Keep this comment intact!
pub fn build_url(r: RepoRef) -> Str {
  let clean = str.trim(r.name);
  return \`https://api.github.com/repos/\${r.owner}/\${clean}\`;
}

pub async fn fetch_repo(r: RepoRef) -> Str {
  let url = build_url(r);
  let resp = await web.fetch(url);
  return resp.body;
}
`
  );

  writeFile(
    workflowPath,
    `use self::fetcher::{ RepoRef, build_url, fetch_repo };

let target: RepoRef = #{ owner: "dgawlik", name: "spl" };
let _u = build_url(target);
return await fetch_repo(target);
`
  );

  return { manifestPath, fetcherPath, workflowPath };
}

function createMockOpenAiClient(responses: string[]): {
  client: OpenAiClientLike;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  let idx = 0;
  const client: OpenAiClientLike = {
    responses: {
      async create(params: Record<string, unknown>) {
        calls.push(params);
        const code = responses[Math.min(idx++, responses.length - 1)];
        return {
          id: `resp_${idx}`,
          output: [{ type: "custom_tool_call", name: "emit_spl", input: code }],
        };
      },
    },
    chat: {
      completions: {
        async create() {
          throw new Error("not used in refactor tests");
        },
      },
    },
  };
  return { client, calls };
}

test("parser includes leading pub keyword in FnDecl and TypeDecl spans plus nameSpan", () => {
  const src = `module m;\n\npub type Foo = { x: Int };\n\npub async fn bar(a: Foo) -> Int {\n  return a.x;\n}\n`;
  const ast = parse(src);
  const td = ast.types[0];
  const fn = ast.functions[0];
  assert.equal(src.slice(td.span.offset, td.span.endOffset), "pub type Foo = { x: Int };");
  assert.equal(src.slice(td.nameSpan!.offset, td.nameSpan!.endOffset), "Foo");
  assert.equal(src.slice(fn.span.offset, fn.span.endOffset), "pub async fn bar(a: Foo) -> Int {\n  return a.x;\n}");
  assert.equal(src.slice(fn.nameSpan!.offset, fn.nameSpan!.endOffset), "bar");
});

test("buildCatalogLarkGrammar supports fragmentMode: fn_refactor", () => {
  const root = makeTempDir("spl-ref-cfg-");
  try {
    const { manifestPath } = createSampleAppPackage(root);
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const grammar = buildCatalogLarkGrammar(manifest.catalog, { fragmentMode: "fn_refactor" });
    assert.ok(grammar.includes("program: type_decl* (fn_decl | main_fn_decl)+"));
    assert.ok(!grammar.includes("module_decl:"));
    assert.ok(!grammar.includes("use_decl:"));
    assert.ok(!grammar.includes("input_decl:"));
    assert.ok(!grammar.includes("state_decl:"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildPackageRefactorGraph extracts per-function capabilities and calls", async () => {
  const root = makeTempDir("spl-ref-graph-");
  try {
    const { manifestPath, fetcherPath } = createSampleAppPackage(root);
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const audit = await auditProjectDependencies(root, manifest);
    const graph = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });

    const fetcher = graph.files.get(path.resolve(fetcherPath))!;
    assert.ok(fetcher);
    assert.deepEqual(fetcher.functions.get("build_url")!.capabilities, []);
    assert.deepEqual(fetcher.functions.get("fetch_repo")!.capabilities, ["web:fetch"]);
    assert.deepEqual(fetcher.functions.get("fetch_repo")!.calls, ["build_url"]);
    assert.deepEqual(fetcher.functions.get("build_url")!.usesTypes, ["RepoRef"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("renameSymbolInPackage renames pub fn and pub type across package and preserves shadowed locals", async () => {
  const root = makeTempDir("spl-ref-rename-");
  try {
    const { manifestPath, fetcherPath, workflowPath } = createSampleAppPackage(root);
    // Add a function in fetcher that shadows `build_url` as a local variable to prove scope safety
    const origFetcher = fs.readFileSync(fetcherPath, "utf8");
    fs.writeFileSync(
      fetcherPath,
      origFetcher +
        `\nfn shadow_test() -> Str {\n  let build_url = "not_a_call";\n  return build_url;\n}\n`,
      "utf8"
    );

    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const audit = await auditProjectDependencies(root, manifest);
    const graph = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });

    const resFn = renameSymbolInPackage(graph, fetcherPath, "build_url", "make_repo_url");
    assert.equal(resFn.kind, "fn");
    assert.equal(resFn.edits.length, 2);

    const fetcherEdit = resFn.edits.find((e) => e.absPath === path.resolve(fetcherPath))!;
    const workflowEdit = resFn.edits.find((e) => e.absPath === path.resolve(workflowPath))!;

    assert.ok(fetcherEdit.after.includes("pub fn make_repo_url(r: RepoRef) -> Str"));
    assert.ok(fetcherEdit.after.includes("let url = make_repo_url(r);"));
    // Shadowed local variable must stay untouched!
    assert.ok(fetcherEdit.after.includes('let build_url = "not_a_call";'));
    assert.ok(workflowEdit.after.includes("use self::fetcher::{ RepoRef, make_repo_url, fetch_repo };"));
    assert.ok(workflowEdit.after.includes("let _u = make_repo_url(target);"));

    // Rename pub type across both files
    const resType = renameSymbolInPackage(graph, fetcherPath, "RepoRef", "GitHubRepo");
    assert.equal(resType.kind, "type");
    assert.equal(resType.edits.length, 2);
    const wfTypeEdit = resType.edits.find((e) => e.absPath === path.resolve(workflowPath))!;
    assert.ok(wfTypeEdit.after.includes("use self::fetcher::{ GitHubRepo, build_url, fetch_repo };"));
    assert.ok(wfTypeEdit.after.includes("let target: GitHubRepo ="));

    // Collision guard
    assert.throws(
      () => renameSymbolInPackage(graph, fetcherPath, "build_url", "fetch_repo"),
      /Name collision/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("moveFunctionInPackage moves pure fn to new sibling module and rewrites caller & source imports", async () => {
  const root = makeTempDir("spl-ref-move-");
  try {
    const { manifestPath, fetcherPath, workflowPath } = createSampleAppPackage(root);
    const urlsPath = path.join(root, "src", "urls.spl");
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const audit = await auditProjectDependencies(root, manifest);
    const graph = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });

    // Note: moving `build_url` uses `pub type RepoRef` from `fetcher`, AND `fetcher::fetch_repo`
    // calls `build_url` -> that would form a cycle (fetcher -> urls -> fetcher) which our
    // transactional verification MUST reject!
    assert.throws(
      () => moveFunctionInPackage(graph, fetcherPath, "build_url", urlsPath),
      /Circular|cycle/i
    );

    // Moving a self-contained helper with no cycle succeeds cleanly!
    fs.writeFileSync(
      fetcherPath,
      `module fetcher;

pub type RepoRef = { owner: Str, name: Str };

pub fn format_slug(owner: Str, name: Str) -> Str {
  return \`\${str.trim(owner)}/\${str.trim(name)}\`;
}

pub fn build_url(r: RepoRef) -> Str {
  let slug = format_slug(r.owner, r.name);
  return \`https://api.github.com/repos/\${slug}\`;
}

pub async fn fetch_repo(r: RepoRef) -> Str {
  let url = build_url(r);
  let resp = await web.fetch(url);
  return resp.body;
}
`,
      "utf8"
    );
    fs.writeFileSync(
      workflowPath,
      `use self::fetcher::{ RepoRef, format_slug, fetch_repo };

let target: RepoRef = #{ owner: "dgawlik", name: "spl" };
let _s = format_slug(target.owner, target.name);
return await fetch_repo(target);
`,
      "utf8"
    );

    const graph2 = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });

    const moved = moveFunctionInPackage(graph2, fetcherPath, "format_slug", urlsPath);
    assert.equal(moved.fnName, "format_slug");
    assert.deepEqual(moved.usedCapabilities, []);
    assert.equal(moved.edits.length, 3);

    const srcEdit = moved.edits.find((e) => e.absPath === path.resolve(fetcherPath))!;
    const dstEdit = moved.edits.find((e) => e.absPath === path.resolve(urlsPath))!;
    const wfEdit = moved.edits.find((e) => e.absPath === path.resolve(workflowPath))!;

    assert.ok(srcEdit.after.includes("use self::urls::{ format_slug };"));
    assert.ok(!srcEdit.after.includes("pub fn format_slug"));
    assert.ok(dstEdit.created);
    assert.ok(dstEdit.after.includes("module urls;"));
    assert.ok(dstEdit.after.includes("pub fn format_slug(owner: Str, name: Str) -> Str"));
    assert.ok(wfEdit.after.includes("use self::fetcher::{ RepoRef, fetch_repo };"));
    assert.ok(wfEdit.after.includes("use self::urls::{ format_slug };"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("moveFunctionInPackage enforces destination sidecar capability catalog", async () => {
  const root = makeTempDir("spl-ref-move-cap-");
  try {
    const { manifestPath, fetcherPath } = createSampleAppPackage(root);
    const pureDestPath = path.join(root, "src", "pure_dest.spl");
    const pureDestToml = path.join(root, "src", "pure_dest.toml");
    writeFile(pureDestPath, `module pure_dest;\n\npub fn noop() -> Int {\n  return 1;\n}\n`);
    // Sidecar explicitly denies web.fetch
    writeFile(pureDestToml, `[web.fetch]\nenabled = false\n`);

    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const audit = await auditProjectDependencies(root, manifest);
    const graph = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });

    assert.throws(
      () => moveFunctionInPackage(graph, fetcherPath, "fetch_repo", pureDestPath),
      /missing required capabilities: web:fetch/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("refactorFunctionWithAi splices by span, extracts helpers, and repairs signature/capability violations", async () => {
  const root = makeTempDir("spl-ref-ai-");
  try {
    const { manifestPath, fetcherPath } = createSampleAppPackage(root);
    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const audit = await auditProjectDependencies(root, manifest);
    const graph = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });

    const ctx = prepareAiRefactorContext(graph, fetcherPath, "build_url");
    assert.deepEqual(ctx.baselineCapabilities, []);
    assert.ok(ctx.callerSummaries.some((s) => s.includes("fetch_repo") || s.includes("workflow.spl")));

    // Attempt 1: violates --preserve-signature (changes return type to Int)
    // Attempt 2: violates --no-new-capabilities (makes it async? no, wait: calls web.fetch inside a helper? even simpler: keep signature & pure, extract helper fn + helper type!)
    const { client, calls } = createMockOpenAiClient([
      // Attempt 1: wrong signature (Int instead of Str)
      `pub fn build_url(r: RepoRef) -> Int {\n  return 42;\n}`,
      // Attempt 2: valid signature + extracted private helper type & fn
      `type CleanParts = { owner: Str, name: Str };\n\nfn normalize_parts(r: RepoRef) -> CleanParts {\n  return #{ owner: str.trim(r.owner), name: str.trim(r.name) };\n}\n\npub fn build_url(r: RepoRef) -> Str {\n  let p = normalize_parts(r);\n  return \`https://api.github.com/repos/\${p.owner}/\${p.name}\`;\n}`,
    ]);

    const res = await refactorFunctionWithAi({
      graph,
      context: ctx,
      instruction: "Extract owner/name normalization into a private helper and record type.",
      client,
      model: "gpt-5",
      preserveSignature: true,
      allowNewCapabilities: false,
      maxAttempts: 3,
    });

    assert.equal(res.attempts, 2);
    assert.equal(calls.length, 2);
    assert.equal(res.diagnosticsHistory.length, 1);
    assert.equal(res.diagnosticsHistory[0][0].code, "E_REFACTOR_SIGNATURE_CHANGED");

    // Verify surrounding comments & sibling functions were preserved byte-for-byte
    assert.ok(res.verified.splicedSource.includes("// Keep this comment intact!"));
    assert.ok(res.verified.splicedSource.includes("pub async fn fetch_repo(r: RepoRef) -> Str"));
    assert.ok(res.verified.splicedSource.includes("type CleanParts = { owner: Str, name: Str };"));
    assert.ok(res.verified.splicedSource.includes("fn normalize_parts(r: RepoRef) -> CleanParts"));
    assert.deepEqual(res.verified.addedCapabilities, []);

    // Verify --no-new-capabilities rejects adding web.fetch to a pure async fn
    fs.writeFileSync(
      fetcherPath,
      `module fetcher;\n\npub async fn pure_async(x: Str) -> Str {\n  return str.trim(x);\n}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(root, "src", "workflow.spl"),
      `use self::fetcher::{ pure_async };\nreturn await pure_async(" hi ");\n`,
      "utf8"
    );
    const graph2 = buildPackageRefactorGraph({
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
    });
    const ctx2 = prepareAiRefactorContext(graph2, fetcherPath, "pure_async");
    const mock2 = createMockOpenAiClient([
      // Attempt 1: tries to escalate to web.fetch
      `pub async fn pure_async(x: Str) -> Str {\n  let r = await web.fetch(\`https://api.github.com/\${x}\`);\n  return r.body;\n}`,
      // Attempt 2: stays pure
      `pub async fn pure_async(x: Str) -> Str {\n  return str.lower(str.trim(x));\n}`,
    ]);
    const res2 = await refactorFunctionWithAi({
      graph: graph2,
      context: ctx2,
      instruction: "Lowercase after trimming",
      client: mock2.client,
      model: "gpt-5",
      allowNewCapabilities: false,
      maxAttempts: 3,
    });
    assert.equal(res2.attempts, 2);
    assert.equal(res2.diagnosticsHistory[0][0].code, "E_REFACTOR_NEW_CAPABILITY");
    assert.deepEqual(res2.verified.afterCapabilities, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI spl refactor rename --dry-run and real write pass spl check", () => {
  const root = makeTempDir("spl-ref-cli-");
  try {
    const { fetcherPath, workflowPath } = createSampleAppPackage(root);
    const cliPath = path.resolve("dist/src/cli.js");

    // 1. Dry-run JSON mode leaves files untouched
    const dryOut = execFileSync(
      process.execPath,
      [cliPath, "refactor", "rename", fetcherPath, "fetch_repo", "load_repo", "--dry-run", "--json"],
      { cwd: root, encoding: "utf8" }
    );
    const dryJson = JSON.parse(dryOut);
    assert.equal(dryJson.mode, "rename");
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.files.length, 2);
    assert.ok(fs.readFileSync(fetcherPath, "utf8").includes("pub async fn fetch_repo"));

    // 2. Real rename writes cleanly and `spl check` passes
    execFileSync(
      process.execPath,
      [cliPath, "refactor", "rename", fetcherPath, "fetch_repo", "load_repo", "--quiet"],
      { cwd: root, encoding: "utf8" }
    );
    assert.ok(fs.readFileSync(fetcherPath, "utf8").includes("pub async fn load_repo"));
    assert.ok(fs.readFileSync(workflowPath, "utf8").includes("return await load_repo(target);"));

    execFileSync(process.execPath, [cliPath, "check", "--quiet"], { cwd: root, encoding: "utf8" });

    // 3. CLI `spl refactor move` to a new sibling module + `spl check`
    fs.writeFileSync(
      fetcherPath,
      `module fetcher;

pub type RepoRef = { owner: Str, name: Str };

pub fn clean_name(s: Str) -> Str {
  return str.trim(s);
}

pub async fn load_repo(r: RepoRef) -> Str {
  let clean = clean_name(r.name);
  let resp = await web.fetch(\`https://api.github.com/repos/\${r.owner}/\${clean}\`);
  return resp.body;
}
`,
      "utf8"
    );
    fs.writeFileSync(
      workflowPath,
      `use self::fetcher::{ RepoRef, clean_name, load_repo };

let target: RepoRef = #{ owner: "dgawlik", name: clean_name(" spl ") };
return await load_repo(target);
`,
      "utf8"
    );

    const stringsPath = path.join(root, "src", "strings.spl");
    const moveOut = execFileSync(
      process.execPath,
      [cliPath, "refactor", "move", fetcherPath, "--fn", "clean_name", "--to", stringsPath, "--json"],
      { cwd: root, encoding: "utf8" }
    );
    const moveJson = JSON.parse(moveOut);
    assert.equal(moveJson.mode, "move");
    assert.equal(moveJson.fnName, "clean_name");
    assert.equal(moveJson.files.length, 3);
    assert.ok(fs.existsSync(stringsPath));
    assert.ok(fs.readFileSync(stringsPath, "utf8").includes("pub fn clean_name(s: Str) -> Str"));

    execFileSync(process.execPath, [cliPath, "check", "--quiet"], { cwd: root, encoding: "utf8" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
