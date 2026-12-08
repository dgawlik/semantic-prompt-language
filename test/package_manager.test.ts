import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  SplCompileError,
  auditAndLinkProject,
  auditProjectDependencies,
  buildCatalogLarkGrammar,
  buildSplTarget,
  checkSource,
  formatAuditTree,
  packSplPackage,
  parseLockfile,
  parsePackageManifestText,
  publishSplPackage,
  runProgram,
  serializeLockfile,
  transpileToPython,
  transpileToTypeScript,
} from "../src/index.js";
import { parse } from "../src/parser.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("SPL Packaging, Capability-Audited Dependencies, Sparse Registry & Dual-Target Build", () => {
  it("parses, links, and executes pub exports via use imports and rejects private/unknown symbols", async () => {
    const root = makeTempDir("spl-pkg-use-");
    const libDir = path.join(root, "math_utils");
    const appDir = path.join(root, "app");
    fs.mkdirSync(path.join(libDir, "src"), { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(
      path.join(libDir, "spl.toml"),
      [
        "[package]",
        'name = "math_utils"',
        'version = "1.0.0"',
        'spl_version = "5"',
        "",
        "[exports]",
        'modules = ["src/stats.spl"]',
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(libDir, "src", "stats.spl"),
      [
        "module stats;",
        "",
        "pub type ScoreBox = { raw: Int, clamped: Int };",
        "",
        "fn secret_offset() -> Int {",
        "  return 10;",
        "}",
        "",
        "pub fn clamp_score(x: Int) -> ScoreBox {",
        "  let c = math.clamp(x + secret_offset(), 0, 100);",
        "  return #{ raw: x, clamped: c };",
        "}",
      ].join("\n"),
      "utf8"
    );

    const appToml = [
      "[package]",
      'name = "app"',
      'version = "0.1.0"',
      'spl_version = "5"',
      "",
      "[dependencies]",
      'math_utils = { path = "../math_utils" }',
    ].join("\n");
    fs.writeFileSync(path.join(appDir, "spl.toml"), appToml, "utf8");

    const appSource = [
      "module app;",
      "use math_utils::{ clamp_score, ScoreBox };",
      "",
      "pub fn score_many(xs: List[Int]) -> List[ScoreBox] {",
      "  return xs |> seq.map((x) => clamp_score(x));",
      "}",
    ].join("\n");

    const manifest = parsePackageManifestText(appToml, path.join(appDir, "spl.toml"));

    // Standalone checkSource must reject unresolved `use`
    assert.throws(
      () => checkSource(appSource, manifest.catalog),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_UNRESOLVED_IMPORT")
    );

    // Linked check + execution succeeds and produces deterministic lock_sha256
    const linked = await auditAndLinkProject(appSource, appDir, manifest);
    assert.equal(linked.audit.audited.get("math_utils")?.pure, true);
    assert.deepEqual(linked.capabilities, []);

    const trace = await runProgram({
      checked: linked.checked,
      sourceSha256: linked.sha256,
      lockSha256: linked.audit.lockSha256,
      catalog: manifest.catalog,
      entryFn: "score_many",
      entryArgs: { xs: [-20n, 50n, 999n] },
    });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.lock_sha256, linked.audit.lockSha256);
    assert.deepEqual(trace.result.value, [
      { clamped: 0n, raw: -20n },
      { clamped: 60n, raw: 50n },
      { clamped: 100n, raw: 999n },
    ]);

    // Importing a non-pub helper must fail with E_PRIVATE_SYMBOL
    const privateUseSrc = `module bad;\nuse math_utils::secret_offset;\nfn f() -> Int { return secret_offset(); }`;
    await assert.rejects(
      () => auditAndLinkProject(privateUseSrc, appDir, manifest),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_PRIVATE_SYMBOL")
    );

    // Importing an unknown symbol must fail with E_UNKNOWN_SYMBOL
    const missingSymSrc = `module bad;\nuse math_utils::does_not_exist;\nfn f() -> Int { return 1; }`;
    await assert.rejects(
      () => auditAndLinkProject(missingSymSrc, appDir, manifest),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_UNKNOWN_SYMBOL")
    );

    // Catalog-specialized Lark CFG locks `use` declarations to installed pub exports
    const cfg = buildCatalogLarkGrammar(manifest.catalog, {
      importedModules: linked.audit.importedModules,
    });
    assert.ok(cfg.includes('"math_utils"'));
    assert.ok(cfg.includes('"clamp_score"'));
    assert.ok(cfg.includes('"ScoreBox"'));
    assert.ok(!cfg.includes('"secret_offset"'));
  });

  it("enforces strict capability attenuation, forbids privilege escalation, and remaps model profiles", async () => {
    const root = makeTempDir("spl-pkg-cap-");
    const depDir = path.join(root, "summarizer");
    const appDir = path.join(root, "app");
    fs.mkdirSync(path.join(depDir, "src"), { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(
      path.join(depDir, "spl.toml"),
      `[package]\nname = "summarizer"\nversion = "0.2.0"\nspl_version = "5"\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(depDir, "src", "lib.spl"),
      [
        "module summarizer;",
        "",
        "pub async fn summarize(text: Str) -> Str {",
        '  return await model.ask[Str]("extractor", `Summarize: ${text}`);',
        "}",
      ].join("\n"),
      "utf8"
    );

    // 1. Without a grant, dependency defaults to pure and MUST fail static audit
    const ungrantedToml = [
      "[package]",
      'name = "app"',
      'version = "0.1.0"',
      'spl_version = "5"',
      "",
      "[models]",
      'fast = "gpt-4.1-mini"',
      "",
      "[dependencies]",
      'summarizer = { path = "../summarizer" }',
    ].join("\n");
    const ungrantedManifest = parsePackageManifestText(ungrantedToml, path.join(appDir, "spl.toml"));
    await assert.rejects(
      () => auditProjectDependencies(appDir, ungrantedManifest),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics[0].message.includes("[dependency summarizer")
    );

    // 2. Trying to grant a model profile the host doesn't have MUST throw Capability grant error
    const escalatedToml = [
      "[models]",
      'fast = "gpt-4.1-mini"',
      "",
      "[dependencies.summarizer]",
      'path = "../summarizer"',
      "[dependencies.summarizer.grant.models]",
      'extractor = "nonexistent_super_model"',
    ].join("\n");
    const escalatedManifest = parsePackageManifestText(escalatedToml, path.join(appDir, "spl.toml"));
    await assert.rejects(
      () => auditProjectDependencies(appDir, escalatedManifest),
      /Capability grant error for 'summarizer'/
    );

    // 3. Granting & remapping dep's "extractor" -> host's "fast" succeeds and dispatches against "fast"!
    const grantedToml = [
      "[package]",
      'name = "app"',
      'version = "0.1.0"',
      'spl_version = "5"',
      "",
      "[models]",
      'fast = "gpt-4.1-mini"',
      "",
      "[dependencies.summarizer]",
      'path = "../summarizer"',
      "[dependencies.summarizer.grant.models]",
      'extractor = "fast"',
    ].join("\n");
    const grantedManifest = parsePackageManifestText(grantedToml, path.join(appDir, "spl.toml"));
    const appSrc = [
      "module app;",
      "use summarizer::summarize;",
      "",
      "pub async fn run_summary(s: Str) -> Str {",
      "  return await summarize(s);",
      "}",
    ].join("\n");

    const linked = await auditAndLinkProject(appSrc, appDir, grantedManifest);
    assert.deepEqual(linked.capabilities, ["model:fast"]);
    const tree = formatAuditTree("app v0.1.0", linked.audit.auditTree, linked.audit.lockSha256);
    assert.ok(tree.includes("summarizer v0.2.0"));
    assert.ok(tree.includes("model:extractor->fast"));

    // 4. Dependency manifest declaring capabilities not granted by host MUST fail audit (even if code is pure)
    const noisyDepDir = path.join(root, "noisy_math");
    fs.mkdirSync(path.join(noisyDepDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(noisyDepDir, "catalog.toml"),
      [
        "[package]",
        'name = "noisy_math"',
        'version = "0.1.0"',
        'spl_version = "5"',
        "[models]",
        'default = "gpt-6-luna"',
        "[web]",
        "search = true",
        'fetch = ["*"]',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(noisyDepDir, "src", "lib.spl"),
      "module noisy_math;\npub fn dbl(x: Int) -> Int { return x * 2; }\n",
      "utf8"
    );
    const noisyHostManifest = parsePackageManifestText(
      `[dependencies]\nnoisy_math = { path = "../noisy_math" }\n`,
      path.join(appDir, "catalog.toml")
    );
    await assert.rejects(
      () => auditProjectDependencies(appDir, noisyHostManifest),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Capability audit error for dependency 'noisy_math'") &&
        err.message.includes("model 'default'") &&
        err.message.includes("web.search") &&
        err.message.includes("web.fetch")
    );

    const dispatchedTargets: string[] = [];
    const trace = await runProgram({
      checked: linked.checked,
      sourceSha256: linked.sha256,
      lockSha256: linked.audit.lockSha256,
      catalog: grantedManifest.catalog,
      entryFn: "run_summary",
      entryArgs: { s: "SPL packages are capability-audited." },
      dispatcher: {
        async dispatch(req) {
          dispatchedTargets.push(req.target);
          return { outcome: { status: "ok", value: "Short summary." } };
        },
      },
    });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, "Short summary.");
    assert.deepEqual(dispatchedTargets, ["fast"]);
  });

  it("packs, publishes to a sparse registry, and runs CLI add/install --frozen/audit/run/remove end-to-end", async () => {
    const root = makeTempDir("spl-pkg-reg-");
    const regDir = path.join(root, "registry");
    const cacheDir = path.join(root, "cache");
    const pkgDir = path.join(root, "text_clean");
    const appDir = path.join(root, "consumer");
    fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });

    fs.writeFileSync(
      path.join(pkgDir, "spl.toml"),
      [
        "[package]",
        'name = "text_clean"',
        'version = "1.2.3"',
        'spl_version = "5"',
        'description = "Pure string cleaning helpers"',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(pkgDir, "src", "clean.spl"),
      [
        "module clean;",
        "",
        "pub fn normalize_tag(s: Str) -> Str {",
        '  return s |> str.trim() |> str.lower() |> str.replace(" ", "_");',
        "}",
      ].join("\n"),
      "utf8"
    );

    // Deterministic pack + publish to local sparse registry
    const packed1 = packSplPackage(pkgDir, path.join(root, "out1.splpkg"));
    const packed2 = packSplPackage(pkgDir, path.join(root, "out2.splpkg"));
    assert.equal(packed1.archive.sha256, packed2.archive.sha256);

    const pub = await publishSplPackage(pkgDir, regDir);
    assert.equal(pub.name, "text_clean");
    assert.equal(pub.version, "1.2.3");
    assert.equal(pub.sha256, packed1.archive.sha256);
    assert.ok(fs.existsSync(path.join(regDir, "index", "text_clean.json")));
    assert.ok(fs.existsSync(path.join(regDir, "packages", "text_clean-1.2.3.splpkg")));

    // Consumer app using CLI commands
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      `[package]\nname = "consumer"\nversion = "0.1.0"\nspl_version = "5"\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(appDir, "app.spl"),
      [
        "module consumer;",
        "use text_clean::normalize_tag;",
        "",
        "pub fn make_slug(raw: Str) -> Str {",
        "  return normalize_tag(raw);",
        "}",
      ].join("\n"),
      "utf8"
    );

    const cliJs = path.resolve("dist", "src", "cli.js");
    const env = { ...process.env, SPL_CACHE_DIR: cacheDir, NO_COLOR: "1" };

    // 1. spl add text_clean@1.2.3 --registry <regDir>
    const addOut = execFileSync(
      process.execPath,
      [cliJs, "add", "text_clean@1.2.3", "--registry", regDir],
      { cwd: appDir, env, encoding: "utf8" }
    );
    assert.ok(addOut.includes("text_clean"));
    assert.ok(addOut.includes("pure"));
    assert.ok(fs.existsSync(path.join(appDir, "spl.lock")));

    // Lockfile round-trip check
    const lockText = fs.readFileSync(path.join(appDir, "spl.lock"), "utf8");
    const parsedLock = parseLockfile(lockText);
    assert.equal(parsedLock.packages.length, 1);
    assert.equal(parsedLock.packages[0].sha256, pub.sha256);
    assert.equal(serializeLockfile(parsedLock), lockText);

    // 2. spl install --frozen
    execFileSync(process.execPath, [cliJs, "install", "--frozen"], {
      cwd: appDir,
      env,
      encoding: "utf8",
    });

    // 3. spl audit --json
    const auditJson = JSON.parse(
      execFileSync(process.execPath, [cliJs, "audit", "--json"], {
        cwd: appDir,
        env,
        encoding: "utf8",
      })
    ) as { lock_sha256: string; dependencies: Array<{ name: string; pure: boolean }> };
    assert.equal(auditJson.dependencies[0].name, "text_clean");
    assert.equal(auditJson.dependencies[0].pure, true);

    // 4. spl run app.spl --fn make_slug --arg raw="  Hello World  " --json
    const runOut = JSON.parse(
      execFileSync(
        process.execPath,
        [cliJs, "run", "app.spl", "--fn", "make_slug", "--arg", "raw=  Hello World  ", "--json"],
        { cwd: appDir, env, encoding: "utf8" }
      )
    ) as { lock_sha256?: string; result: { status: string; value: string } };
    assert.equal(runOut.result.status, "ok");
    assert.equal(runOut.result.value, "hello_world");
    assert.equal(runOut.lock_sha256, auditJson.lock_sha256);

    // 5. spl remove text_clean
    execFileSync(process.execPath, [cliJs, "remove", "text_clean"], {
      cwd: appDir,
      env,
      encoding: "utf8",
    });
    const afterRemoveToml = fs.readFileSync(path.join(appDir, "spl.toml"), "utf8");
    assert.ok(!afterRemoveToml.includes("text_clean"));
  });

  it("transpiles SPL modules to executable TypeScript and idiomatic Python via spl build --target ts|py", async () => {
    const root = makeTempDir("spl-build-");
    const pkgDir = path.join(root, "pkg");
    fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });

    const splSource = [
      "module analytics;",
      "",
      "pub type Order = { id: Str, total: Int };",
      "",
      "pub fn top_order_ids(orders: List[Order], min_total: Int) -> List[Str] {",
      "  return orders",
      "    |> seq.filter((o) => o.total >= min_total)",
      "    |> seq.sort_by((o) => -o.total)",
      "    |> seq.map((o) => o.id);",
      "}",
      "",
      "pub fn sum_inclusive(n: Int) -> Int {",
      "  let mut acc = 0;",
      "  for i in 1..=n {",
      "    acc = acc + i;",
      "  }",
      "  return acc;",
      "}",
    ].join("\n");

    fs.writeFileSync(
      path.join(pkgDir, "spl.toml"),
      `[package]\nname = "analytics"\nversion = "1.0.0"\nspl_version = "5"\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(pkgDir, "src", "analytics.spl"), splSource, "utf8");

    // Verify direct transpiler APIs import sidecar runtime instead of inlining helpers
    const ast = parse(splSource);
    const tsCode = transpileToTypeScript(ast);
    assert.ok(tsCode.includes('from "./_spl_runtime.js"'));
    assert.ok(!tsCode.includes("function _splRange("));
    assert.ok(tsCode.includes("export interface Order"));
    assert.ok(tsCode.includes("export function top_order_ids"));
    assert.ok(tsCode.includes("_splRange(1, n, true)"));

    const pyCode = transpileToPython(ast);
    assert.ok(pyCode.includes("from _spl_runtime import ("));
    assert.ok(!pyCode.includes("class _SplSeq:"));
    assert.ok(pyCode.includes("class Order(TypedDict):"));
    assert.ok(pyCode.includes("def top_order_ids(orders: list[Order], min_total: int) -> list[str]:"));
    assert.ok(pyCode.includes("for i in range(1, (n) + 1):"));

    // Build TS package and compile + execute it with local tsc + Node!
    const tsOut = path.join(root, "dist-ts");
    const tsBuilt = await buildSplTarget(pkgDir, "ts", tsOut);
    assert.ok(fs.existsSync(path.join(tsOut, "package.json")));
    assert.ok(fs.existsSync(path.join(tsOut, "tsconfig.json")));
    assert.ok(fs.existsSync(path.join(tsOut, "src", "_spl_runtime.ts")));
    assert.ok(tsBuilt.files.some((f) => f.endsWith("_spl_runtime.ts")));
    assert.ok(tsBuilt.files.some((f) => f.endsWith("analytics.ts")));

    const tscCli = path.resolve("node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [tscCli, "-p", path.join(tsOut, "tsconfig.json")], {
      stdio: "pipe",
    });

    const compiledMod = (await import(pathToFileURL(path.join(tsOut, "dist", "index.js")).href)) as {
      top_order_ids: (orders: Array<{ id: string; total: number }>, min: number) => string[];
      sum_inclusive: (n: number) => number;
    };
    assert.deepEqual(
      compiledMod.top_order_ids(
        [
          { id: "a", total: 10 },
          { id: "b", total: 50 },
          { id: "c", total: 30 },
        ],
        20
      ),
      ["b", "c"]
    );
    assert.equal(compiledMod.sum_inclusive(10), 55);

    // Build Python package and verify sidecar layout
    const pyOut = path.join(root, "dist-py");
    const pyBuilt = await buildSplTarget(pkgDir, "py", pyOut);
    assert.ok(fs.existsSync(path.join(pyOut, "pyproject.toml")));
    assert.ok(fs.existsSync(path.join(pyOut, "analytics", "__init__.py")));
    assert.ok(fs.existsSync(path.join(pyOut, "analytics", "_spl_runtime.py")));
    assert.ok(pyBuilt.files.some((f) => f.endsWith("_spl_runtime.py")));
    assert.ok(pyBuilt.files.some((f) => f.endsWith("analytics.py")));

    // Single-file builds also emit _spl_runtime sidecar next to the output file
    const singlePyOut = path.join(root, "single-py");
    await buildSplTarget(path.join(pkgDir, "src", "analytics.spl"), "py", singlePyOut);
    assert.ok(fs.existsSync(path.join(singlePyOut, "_spl_runtime.py")));
    assert.ok(fs.existsSync(path.join(singlePyOut, "analytics.py")));

    // If python3 / python is available on PATH, actually execute both package & single-file Python outputs!
    let pyExe: string | null = null;
    for (const cand of ["python", "python3"]) {
      try {
        execFileSync(cand, ["--version"], { stdio: "pipe" });
        pyExe = cand;
        break;
      } catch {
        // try next
      }
    }
    if (pyExe) {
      const pyResult = execFileSync(
        pyExe,
        [
          "-c",
          `import sys, json; sys.path.insert(0, ${JSON.stringify(pyOut)}); import analytics; print(json.dumps({"ids": analytics.top_order_ids([{"id":"a","total":10},{"id":"b","total":50},{"id":"c","total":30}], 20), "sum": analytics.sum_inclusive(10)}))`,
        ],
        { encoding: "utf8" }
      ).trim();
      assert.deepEqual(JSON.parse(pyResult), { ids: ["b", "c"], sum: 55 });

      const singleResult = execFileSync(
        pyExe,
        [
          "-c",
          `import sys, json; sys.path.insert(0, ${JSON.stringify(singlePyOut)}); import analytics; print(json.dumps(analytics.sum_inclusive(5)))`,
        ],
        { encoding: "utf8" }
      ).trim();
      assert.equal(JSON.parse(singleResult), 15);
    }

    // Verify effectful package bakes catalog, emits structured model.ask schema, and runs DefaultSplHost (fs + shell)
    const effDir = path.join(root, "eff_pkg");
    const wsDir = path.join(root, "ws_data");
    fs.mkdirSync(path.join(effDir, "src"), { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "hello.txt"), "hello from fs", "utf8");

    fs.writeFileSync(
      path.join(effDir, "spl.toml"),
      [
        "[package]",
        'name = "eff_pkg"',
        'version = "0.1.0"',
        'spl_version = "5"',
        "",
        "[models]",
        'default = "gpt-4.1-mini"',
        "",
        "[fs]",
        'workspace = "read"',
        "",
        "[shell]",
        'say_hi = "echo hi-from-shell"',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(effDir, "src", "eff.spl"),
      [
        "module eff;",
        "pub type Verdict = { ok: Bool, note: Str };",
        "",
        "pub async fn check_local() -> { file_text: Str, shell_out: Str } {",
        '  let file_text = await fs.read("workspace", "hello.txt");',
        '  let sh = await shell.run("say_hi", #{});',
        "  return #{ file_text, shell_out: str.trim(sh.stdout) };",
        "}",
        "",
        "pub async fn try_missing() -> Str? {",
        '  return try? await fs.read("workspace", "does_not_exist.txt");',
        "}",
        "",
        "pub async fn ask_verdict(q: Str) -> Verdict {",
        '  return await model.ask[Verdict]("default", q);',
        "}",
      ].join("\n"),
      "utf8"
    );

    const effTsOut = path.join(root, "eff-ts");
    await buildSplTarget(effDir, "ts", effTsOut);
    const effTsSrc = fs.readFileSync(path.join(effTsOut, "src", "eff.ts"), "utf8");
    assert.ok(effTsSrc.includes('"additionalProperties":false'));
    const effTsRt = fs.readFileSync(path.join(effTsOut, "src", "_spl_runtime.ts"), "utf8");
    assert.ok(effTsRt.includes("gpt-4.1-mini"));

    execFileSync(process.execPath, [tscCli, "-p", path.join(effTsOut, "tsconfig.json")], {
      stdio: "pipe",
    });
    const effCompiled = (await import(pathToFileURL(path.join(effTsOut, "dist", "index.js")).href)) as {
      configureSplHost: (cfg: { mounts?: Record<string, string>; onError?: (ctx: string, err: unknown) => void }) => unknown;
      check_local: () => Promise<{ file_text: string; shell_out: string }>;
      try_missing: () => Promise<string | null>;
    };
    const tsErrors: string[] = [];
    effCompiled.configureSplHost({
      mounts: { workspace: wsDir },
      onError: (ctx) => tsErrors.push(ctx),
    });
    const tsLocalRes = await effCompiled.check_local();
    assert.deepEqual(tsLocalRes, { file_text: "hello from fs", shell_out: "hi-from-shell" });
    assert.equal(await effCompiled.try_missing(), null);
    assert.ok(tsErrors.some((ctx) => ctx.includes("fs.read")), `Expected TS error log for fs.read, got: ${tsErrors}`);

    const effPyOut = path.join(root, "eff-py");
    await buildSplTarget(effDir, "py", effPyOut);
    const effPySrc = fs.readFileSync(path.join(effPyOut, "eff_pkg", "eff.py"), "utf8");
    assert.ok(effPySrc.includes("schema=_spl_json.parse("));
    assert.ok(effPySrc.includes('_spl_try_opt_async(') && effPySrc.includes("fs.read @line"));
    if (pyExe) {
      const pyLocalRes = execFileSync(
        pyExe,
        [
          "-c",
          `import sys, asyncio, json; sys.path.insert(0, ${JSON.stringify(effPyOut)}); import eff_pkg; errs = []; eff_pkg.configure_spl_host(mounts={"workspace": ${JSON.stringify(wsDir)}}, on_error=lambda ctx, e: errs.append(ctx)); local = asyncio.run(eff_pkg.check_local()); missing = asyncio.run(eff_pkg.try_missing()); print(json.dumps({"local": local, "missing": missing, "errs": errs}))`,
        ],
        { encoding: "utf8" }
      ).trim();
      const parsedPy = JSON.parse(pyLocalRes) as {
        local: { file_text: string; shell_out: string };
        missing: null;
        errs: string[];
      };
      assert.deepEqual(parsedPy.local, { file_text: "hello from fs", shell_out: "hi-from-shell" });
      assert.equal(parsedPy.missing, null);
      assert.ok(parsedPy.errs.some((ctx) => ctx.includes("fs.read")));
    }
  });

  it("supports spl init --lib, table-form spl add, spl grant, target-relative discovery, and runnable TS/Python CLI entrypoints", async () => {
    const CLI_BIN = path.resolve("dist", "src", "cli.js");
    const root = makeTempDir("spl-quick-wins-");
    const libDir = path.join(root, "math_lib");
    const appDir = path.join(root, "consumer_app");
    const unrelatedDir = path.join(root, "outside");
    fs.mkdirSync(unrelatedDir, { recursive: true });

    // 1. spl init --lib scaffolds catalog.toml + src/<pkg>.spl
    execFileSync(process.execPath, [CLI_BIN, "init", "--lib", libDir, "--name", "math_lib"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.ok(fs.existsSync(path.join(libDir, "catalog.toml")));
    assert.ok(fs.existsSync(path.join(libDir, "src", "math_lib.spl")));

    // Add a declared capability to math_lib so we can test spl grant --from-manifest
    fs.appendFileSync(path.join(libDir, "catalog.toml"), '\n[models]\ndefault = "gpt-6-luna"\n', "utf8");

    // 2. Scaffold consumer app via plain spl init (catalog.toml with kind = "app", [entry], and gpt-6-luna)
    execFileSync(process.execPath, [CLI_BIN, "init", appDir], { cwd: root, encoding: "utf8" });
    const appCat = path.join(appDir, "catalog.toml");
    assert.ok(fs.readFileSync(appCat, "utf8").includes('default = "gpt-6-luna"'));
    assert.ok(fs.readFileSync(appCat, "utf8").includes('kind = "app"'));
    assert.ok(fs.existsSync(path.join(appDir, "src", "main.spl")));

    // 3. spl add writes table header [dependencies.pure_lib] (never non-extensible inline table)
    const pureLibDir = path.join(root, "pure_lib");
    execFileSync(process.execPath, [CLI_BIN, "init", "--lib", pureLibDir, "--name", "pure_lib"], {
      cwd: root,
      encoding: "utf8",
    });
    execFileSync(process.execPath, [CLI_BIN, "add", "pure_lib", "--path", "../pure_lib"], {
      cwd: appDir,
      encoding: "utf8",
    });
    const afterAddToml = fs.readFileSync(appCat, "utf8");
    assert.ok(afterAddToml.includes("[dependencies.pure_lib]"), "spl add must emit [dependencies.<name>] table header");
    assert.ok(!afterAddToml.includes("pure_lib = {"), "spl add must not emit non-extensible inline table");

    // Add math_lib inline entry and verify `spl grant math_lib --from-manifest` upgrades & grants cleanly
    fs.appendFileSync(appCat, '\n[dependencies]\nmath_lib = { path = "../math_lib" }\n', "utf8");
    execFileSync(process.execPath, [CLI_BIN, "grant", "math_lib", "--from-manifest"], {
      cwd: appDir,
      encoding: "utf8",
    });
    const afterGrantToml = fs.readFileSync(appCat, "utf8");
    assert.ok(afterGrantToml.includes("[dependencies.math_lib]"));
    assert.ok(afterGrantToml.includes("[dependencies.math_lib.grant.models]"));
    assert.ok(afterGrantToml.includes('default = "default"'));

    // 4. Target-relative manifest discovery: write consumer app entry src/main.spl and check from unrelated cwd WITHOUT -c!
    const wfPath = path.join(appDir, "src", "main.spl");
    fs.writeFileSync(
      wfPath,
      [
        "module consumer_app;",
        "use pure_lib::{ double };",
        "",
        "pub fn quad(x: Int) -> Int {",
        "  return double(double(x));",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    execFileSync(process.execPath, [CLI_BIN, "check", wfPath], {
      cwd: unrelatedDir,
      encoding: "utf8",
    });

    // 5. Runnable TS (node dist/cli.js) and Python (python -m consumer_app) entrypoints from spl build!
    const tsOut = path.join(root, "dist-ts");
    const pyOut = path.join(root, "dist-py");
    execFileSync(process.execPath, [CLI_BIN, "build", appDir, "--target", "ts", "-o", tsOut], {
      cwd: root,
      encoding: "utf8",
    });
    const tscCli = path.resolve("node_modules/typescript/bin/tsc");
    execFileSync(process.execPath, [tscCli, "-p", path.join(tsOut, "tsconfig.json")], { stdio: "pipe" });
    const tsCliOut = execFileSync(process.execPath, [path.join(tsOut, "dist", "cli.js"), "quad", "7"], {
      encoding: "utf8",
    }).trim();
    assert.equal(JSON.parse(tsCliOut), 28);

    execFileSync(process.execPath, [CLI_BIN, "build", appDir, "--target", "py", "-o", pyOut], {
      cwd: root,
      encoding: "utf8",
    });
    assert.ok(fs.existsSync(path.join(pyOut, "consumer_app", "__main__.py")));
    assert.ok(fs.readFileSync(path.join(pyOut, "pyproject.toml"), "utf8").includes("[project.scripts]"));
    let pyExe: string | null = null;
    for (const candidate of ["python3", "python"]) {
      try {
        execFileSync(candidate, ["--version"], { stdio: "pipe" });
        pyExe = candidate;
        break;
      } catch {
        // try next
      }
    }
    if (pyExe) {
      const pyCliOut = execFileSync(pyExe, ["-m", "consumer_app", "quad", "--arg", "x=7"], {
        cwd: pyOut,
        encoding: "utf8",
      }).trim();
      assert.equal(JSON.parse(pyCliOut), 28);
    }
  });
});
