import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  HostRuntime,
  SplCompileError,
  auditAndLinkProject,
  buildCatalogLarkGrammar,
  buildSplTarget,
  collectSiblingImportsForTranslate,
  formatMasterCapabilitiesSummary,
  parsePackageManifestText,
  runProgram,
} from "../src/index.js";

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliCaptureBoth(args: string[], cwd: string): { stdout: string; stderr: string; status: number } {
  const cliPath = path.resolve("dist/src/cli.js");
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
  });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    status: res.status ?? 1,
  };
}

describe("Multisource Modules (use self::...), Split Per-File Capabilities & Merged Master Catalog", () => {
  it("links intra-package use self::<submod> modules, enforces pub visibility, and rejects import cycles", async () => {
    const dir = makeTmpDir("spl-multisource-basic-");
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "spl.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");

      fs.writeFileSync(
        path.join(dir, "src/helpers.spl"),
        [
          "module helpers;",
          "fn secret_prefix() -> Str {",
          '  return "SECRET:";',
          "}",
          "pub fn clean(s: Str) -> Str {",
          "  return str.upper(str.trim(s));",
          "}",
          "pub type Tag = { label: Str };",
        ].join("\n"),
        "utf8"
      );

      // Transitive sibling: processor imports self::helpers
      fs.writeFileSync(
        path.join(dir, "src/processor.spl"),
        [
          "use self::helpers::{ clean, Tag };",
          "pub fn make_tag(raw: Str) -> Tag {",
          "  return #{ label: clean(raw) };",
          "}",
        ].join("\n"),
        "utf8"
      );

      const entryPath = path.join(dir, "workflow.spl");
      const entrySrc = [
        "use self::processor::make_tag;",
        "use self::helpers::{ clean };",
        'input raw: Str = "  hello world  ";',
        "fn main() -> Str {",
        "  let t = make_tag(raw);",
        '  return `${t.label}|${clean("ok")}`;',
        "}",
      ].join("\n");
      fs.writeFileSync(entryPath, entrySrc, "utf8");

      const manifest = parsePackageManifestText(fs.readFileSync(path.join(dir, "spl.toml"), "utf8"), path.join(dir, "spl.toml"));
      const linked = await auditAndLinkProject(entrySrc, dir, manifest, {
        entryFilePath: entryPath,
        manifestPath: path.join(dir, "spl.toml"),
      });

      assert.equal(linked.hasSplitOrMultisource, true);
      assert.deepEqual(linked.capabilities, []);
      assert.equal(linked.moduleCapabilities.length, 3);

      const trace = await runProgram({
        checked: linked.checked,
        sourceSha256: linked.sha256,
        catalog: linked.mergedCatalog,
        inputs: { raw: "  spl v5  " },
      });
      assert.equal(trace.result.status, "ok");
      assert.equal(trace.result.value, "SPL V5|OK");

      // Private symbol must be rejected with E_PRIVATE_SYMBOL
      const badPrivate = 'use self::helpers::{ secret_prefix };\nfn main() -> Str { return secret_prefix(); }\n';
      await assert.rejects(
        () => auditAndLinkProject(badPrivate, dir, manifest, { entryFilePath: entryPath, manifestPath: path.join(dir, "spl.toml") }),
        (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_PRIVATE_SYMBOL")
      );

      // Cycle detection between siblings: cyc_a <-> cyc_b
      fs.writeFileSync(
        path.join(dir, "src/cyc_a.spl"),
        "use self::cyc_b::fb;\npub fn fa() -> Int { return fb(); }\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "src/cyc_b.spl"),
        "use self::cyc_a::fa;\npub fn fb() -> Int { return fa(); }\n",
        "utf8"
      );
      const cycleEntry = "use self::cyc_a::fa;\nfn main() -> Int { return fa(); }\n";
      await assert.rejects(
        () => auditAndLinkProject(cycleEntry, dir, manifest, { entryFilePath: entryPath, manifestPath: path.join(dir, "spl.toml") }),
        (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_IMPORT_CYCLE")
      );

      // Cycle detection between entry and sibling: workflow -> cyc_self -> workflow
      fs.writeFileSync(
        path.join(dir, "src/cyc_self.spl"),
        "use self::workflow::helper;\npub fn bounce() -> Int { return helper(); }\n",
        "utf8"
      );
      const selfCycleEntry =
        "use self::cyc_self::bounce;\npub fn helper() -> Int { return 1; }\nfn main() -> Int { return bounce(); }\n";
      await assert.rejects(
        () => auditAndLinkProject(selfCycleEntry, dir, manifest, { entryFilePath: entryPath, manifestPath: path.join(dir, "spl.toml") }),
        (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_IMPORT_CYCLE")
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces per-file <stem>.toml least-privilege isolation, computes merged master catalog, and executes end-to-end", async () => {
    const dir = makeTmpDir("spl-split-caps-");
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "data_dir"), { recursive: true });
      fs.mkdirSync(path.join(dir, "out_dir"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data_dir/input.txt"), "  hello split caps  ", "utf8");

      // Empty root spl.toml -> pure bottom-up split mode
      const manifestPath = path.join(dir, "spl.toml");
      fs.writeFileSync(manifestPath, '[package]\nname = "split_demo"\nversion = "0.1.0"\n', "utf8");

      // Pure helper (NO sidecar -> 0 capabilities!)
      fs.writeFileSync(
        path.join(dir, "src/helpers.spl"),
        "pub fn normalize(s: Str) -> Str {\n  return str.upper(str.trim(s));\n}\n",
        "utf8"
      );

      // Reader module with its own sidecar granting ONLY fs.data = "read"
      fs.writeFileSync(path.join(dir, "src/reader.toml"), '[fs]\ndata = "read"\n', "utf8");
      fs.writeFileSync(
        path.join(dir, "src/reader.spl"),
        'pub fn load_input() -> Str {\n  return fs.read("data", "input.txt");\n}\n',
        "utf8"
      );

      // Entry workflow with its own sidecar granting ONLY fs.out = "readwrite"
      const entryPath = path.join(dir, "workflow.spl");
      fs.writeFileSync(path.join(dir, "workflow.toml"), '[fs]\nout = "readwrite"\n', "utf8");
      const entrySrc = [
        "use self::reader::{ load_input };",
        "use self::helpers::{ normalize };",
        "fn main() -> Str {",
        "  let raw = load_input();",
        "  let clean = normalize(raw);",
        '  let _ = fs.write("out", "result.txt", clean);',
        "  return clean;",
        "}",
      ].join("\n");
      fs.writeFileSync(entryPath, entrySrc, "utf8");

      const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
      const linked = await auditAndLinkProject(entrySrc, dir, manifest, {
        entryFilePath: entryPath,
        manifestPath,
      });

      assert.equal(linked.hasSplitOrMultisource, true);
      assert.deepEqual(linked.capabilities, ["fs:data:read", "fs:out:write"]);
      assert.ok(linked.mergedCatalog.fs_roots.data, "merged master catalog must contain data root");
      assert.ok(linked.mergedCatalog.fs_roots.out, "merged master catalog must contain out root");
      assert.equal(linked.moduleCapabilities.length, 3);

      const byFile = new Map(linked.moduleCapabilities.map((m) => [m.file, m]));
      assert.deepEqual(byFile.get("workflow.spl")?.usedCapabilities, ["fs:out:write"]);
      assert.equal(byFile.get("workflow.spl")?.catalogSource, "workflow.toml");
      assert.deepEqual(byFile.get("src/reader.spl")?.usedCapabilities, ["fs:data:read"]);
      assert.equal(byFile.get("src/reader.spl")?.catalogSource, "src/reader.toml");
      assert.deepEqual(byFile.get("src/helpers.spl")?.usedCapabilities, []);

      const summary = formatMasterCapabilitiesSummary(linked);
      assert.match(summary, /Computed merged master capabilities:/);
      assert.match(summary, /workflow\.spl/);
      assert.match(summary, /src\/reader\.spl/);
      assert.match(summary, /src\/helpers\.spl/);
      assert.match(summary, /Master capabilities \(used\): \[fs:data:read, fs:out:write\]/);
      assert.match(summary, /master_catalog_sha256:/);

      // Execute live with merged master catalog!
      const dispatcher = new HostRuntime({
        catalog: linked.mergedCatalog,
        fsRootMounts: {
          data: path.join(dir, "data_dir"),
          out: path.join(dir, "out_dir"),
        },
      });
      const trace = await runProgram({
        checked: linked.checked,
        sourceSha256: linked.sha256,
        catalog: linked.mergedCatalog,
        dispatcher,
      });
      assert.equal(trace.result.status, "ok");
      assert.equal(trace.result.value, "HELLO SPLIT CAPS");
      assert.equal(fs.readFileSync(path.join(dir, "out_dir/result.txt"), "utf8"), "HELLO SPLIT CAPS");

      // Least-privilege isolation test 1: entry workflow CANNOT directly read "data" (only reader.toml has it!)
      const sneakyEntry = [
        "use self::reader::{ load_input };",
        "fn main() -> Str {",
        '  let direct = fs.read("data", "input.txt");',
        "  return `${direct}:${load_input()}`;",
        "}",
      ].join("\n");
      await assert.rejects(
        () => auditAndLinkProject(sneakyEntry, dir, manifest, { entryFilePath: entryPath, manifestPath }),
        (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_UNKNOWN_CAPABILITY")
      );

      // Least-privilege isolation test 2: pure helpers.spl CANNOT call fs.read (no sidecar -> pure!)
      fs.writeFileSync(
        path.join(dir, "src/helpers.spl"),
        'pub fn normalize(s: Str) -> Str {\n  let _ = fs.read("data", "input.txt");\n  return s;\n}\n',
        "utf8"
      );
      await assert.rejects(
        () => auditAndLinkProject(entrySrc, dir, manifest, { entryFilePath: entryPath, manifestPath }),
        (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_UNKNOWN_CAPABILITY")
      );
      // Restore helpers.spl for CLI tests below
      fs.writeFileSync(
        path.join(dir, "src/helpers.spl"),
        "pub fn normalize(s: Str) -> Str {\n  return str.upper(str.trim(s));\n}\n",
        "utf8"
      );

      // CLI end-to-end: spl check, spl audit, spl inspect, spl run
      const checkRes = runCliCaptureBoth(["check", "workflow.spl"], dir);
      assert.equal(checkRes.status, 0, checkRes.stderr);
      assert.match(checkRes.stderr, /Computed merged master capabilities:/);
      assert.match(checkRes.stderr, /fs:data:read, fs:out:write/);

      const auditRes = runCliCaptureBoth(["audit", "workflow.spl", "--json"], dir);
      assert.equal(auditRes.status, 0, auditRes.stderr);
      const auditJson = JSON.parse(auditRes.stdout);
      assert.deepEqual(auditJson.master_capabilities, ["fs:data:read", "fs:out:write"]);
      assert.equal(auditJson.modules.length, 3);
      assert.equal(auditJson.master_catalog_sha256, linked.mergedCatalogSha256);

      const inspectRes = runCliCaptureBoth(["inspect", "workflow.spl", "--json"], dir);
      assert.equal(inspectRes.status, 0, inspectRes.stderr);
      const inspectJson = JSON.parse(inspectRes.stdout);
      assert.equal(inspectJson.master_catalog_sha256, linked.mergedCatalogSha256);
      assert.equal(inspectJson.functions.some((f: { name: string }) => f.name.startsWith("__self__")), false);

      const runRes = runCliCaptureBoth(
        ["run", "workflow.spl", "--mount", "data=./data_dir", "--mount", "out=./out_dir", "--result-only"],
        dir
      );
      assert.equal(runRes.status, 0, runRes.stderr);
      assert.match(runRes.stderr, /Computed merged master capabilities:/);
      const runOut = JSON.parse(runRes.stdout);
      assert.equal(runOut.status, "ok");
      assert.equal(runOut.value, "HELLO SPLIT CAPS");

      // Transpile end-to-end: spl build --target ts|py links self:: and bakes merged master catalog!
      const tsOut = path.join(dir, "dist_ts");
      const pyOut = path.join(dir, "dist_py");
      await buildSplTarget(entryPath, "ts", tsOut);
      await buildSplTarget(entryPath, "py", pyOut);

      const tsRuntime = fs.readFileSync(path.join(tsOut, "_spl_runtime.ts"), "utf8");
      const tsCode = fs.readFileSync(path.join(tsOut, "workflow.ts"), "utf8");
      const pyRuntime = fs.readFileSync(path.join(pyOut, "_spl_runtime.py"), "utf8");
      assert.match(tsRuntime, /"data"/);
      assert.match(tsRuntime, /"out"/);
      assert.match(pyRuntime, /\\"data\\"/);
      assert.match(pyRuntime, /\\"out\\"/);
      assert.doesNotMatch(tsCode, /export function __self__/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict root catalog.toml ceiling over per-file sidecar catalogs", async () => {
    const dir = makeTmpDir("spl-ceiling-");
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      const manifestPath = path.join(dir, "catalog.toml");
      fs.writeFileSync(
        manifestPath,
        [
          "[fs]",
          'data = "read"',
          "[web]",
          'fetch = ["api.example.com"]',
        ].join("\n"),
        "utf8"
      );

      // Within ceiling -> succeeds
      fs.writeFileSync(path.join(dir, "src/fetcher.toml"), '[web]\nfetch = ["api.example.com"]\n', "utf8");
      fs.writeFileSync(
        path.join(dir, "src/fetcher.spl"),
        'pub fn ping() -> Int {\n  let r = web.fetch("https://api.example.com/ok");\n  return r.status;\n}\n',
        "utf8"
      );
      const entryPath = path.join(dir, "workflow.spl");
      fs.writeFileSync(path.join(dir, "workflow.toml"), '[fs]\ndata = "read"\n', "utf8");
      const entrySrc = [
        "use self::fetcher::ping;",
        "fn main() -> Int {",
        '  let _ = fs.read("data", "x.txt");',
        "  return ping();",
        "}",
      ].join("\n");
      fs.writeFileSync(entryPath, entrySrc, "utf8");

      const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
      const ok = await auditAndLinkProject(entrySrc, dir, manifest, { entryFilePath: entryPath, manifestPath });
      assert.deepEqual(ok.capabilities, ["fs:data:read", "web:fetch"]);

      // Exceeds ceiling (disallowed domain) -> rejected!
      fs.writeFileSync(path.join(dir, "src/fetcher.toml"), '[web]\nfetch = ["evil.com"]\n', "utf8");
      await assert.rejects(
        () => auditAndLinkProject(entrySrc, dir, manifest, { entryFilePath: entryPath, manifestPath }),
        /Capability ceiling violation[\s\S]*evil\.com/
      );

      // Exceeds ceiling (escalated fs write permission) -> rejected!
      fs.writeFileSync(path.join(dir, "src/fetcher.toml"), '[web]\nfetch = ["api.example.com"]\n', "utf8");
      fs.writeFileSync(path.join(dir, "workflow.toml"), '[fs]\ndata = "readwrite"\n', "utf8");
      await assert.rejects(
        () => auditAndLinkProject(entrySrc, dir, manifest, { entryFilePath: entryPath, manifestPath }),
        /Capability ceiling violation[\s\S]*exceeds root catalog ceiling/
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports intra-package use self:: inside external dependency packages, [[workflows]], and Lark CFG locking", async () => {
    const dir = makeTmpDir("spl-multisource-pkg-");
    try {
      // External dependency package with two modules: util.spl imported by api.spl via `use self::util`
      const depDir = path.join(dir, "my_dep");
      fs.mkdirSync(path.join(depDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(depDir, "spl.toml"),
        '[package]\nname = "my_dep"\nversion = "0.1.0"\n[exports]\nmodules = ["src/api.spl", "src/util.spl"]\n',
        "utf8"
      );
      fs.writeFileSync(
        path.join(depDir, "src/util.spl"),
        "module util;\npub fn shout(s: Str) -> Str { return str.upper(s); }\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(depDir, "src/api.spl"),
        "module api;\nuse self::util::shout;\npub fn greet(name: Str) -> Str { return `HI ${shout(name)}`; }\n",
        "utf8"
      );

      // Consumer project with [[workflows]] + dependency
      const appDir = path.join(dir, "app");
      fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
      const manifestPath = path.join(appDir, "spl.toml");
      fs.writeFileSync(
        manifestPath,
        [
          "[dependencies.my_dep]",
          'path = "../my_dep"',
          "",
          "[[workflows]]",
          'output = "src/helper.spl"',
          'prompt = "Build helper"',
          "",
          "[[workflows]]",
          'output = "workflow.spl"',
          'catalog = "workflow.toml"',
          'prompt = "Build entry"',
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(appDir, "src/helper.spl"),
        "module helper;\npub fn wrap(x: Str) -> Str { return `[${x}]`; }\n",
        "utf8"
      );
      fs.writeFileSync(path.join(appDir, "workflow.toml"), "", "utf8");
      const entryPath = path.join(appDir, "workflow.spl");
      const entrySrc = [
        "use my_dep::greet;",
        "use self::helper::wrap;",
        'fn main() -> Str { return wrap(greet("world")); }',
      ].join("\n");
      fs.writeFileSync(entryPath, entrySrc, "utf8");

      const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
      assert.equal(manifest.workflows?.length, 2);
      assert.equal(manifest.workflows?.[1].catalog, "workflow.toml");

      const linked = await auditAndLinkProject(entrySrc, appDir, manifest, {
        entryFilePath: entryPath,
        manifestPath,
      });
      const trace = await runProgram({
        checked: linked.checked,
        sourceSha256: linked.sha256,
        catalog: linked.mergedCatalog,
      });
      assert.equal(trace.result.status, "ok");
      assert.equal(trace.result.value, "[HI WORLD]");

      // collectSiblingImportsForTranslate + Lark CFG locking for `self::helper`
      const sibImports = collectSiblingImportsForTranslate(appDir, manifest, { excludeFilePath: entryPath });
      assert.deepEqual(sibImports.importedModules["self::helper"], ["wrap"]);
      assert.ok(sibImports.importedSignatures.some((s) => s.includes("use self::helper::wrap")));

      const grammar = buildCatalogLarkGrammar(manifest.catalog, {
        importedModules: { ...linked.audit.importedModules, ...sibImports.importedModules },
      });
      assert.match(grammar, /"use" "self" "::" "helper" "::" "{" \("wrap"\)/);
      assert.match(grammar, /"use" "my_dep" "::" "{" \("greet" \| "shout"\)/);
      assert.doesNotMatch(grammar, /\(\?[!=<]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scaffolds empty multisource package via spl init --empty and auto-discovers master ceiling during spl translate sidecar.toml", () => {
    const dir = makeTmpDir("spl-init-empty-");
    try {
      const appDir = path.join(dir, "my_app");
      const initRes = runCliCaptureBoth(["init", "--empty", appDir], dir);
      assert.equal(initRes.status, 0, initRes.stderr);

      const masterPath = path.join(appDir, "catalog.toml");
      assert.ok(fs.existsSync(masterPath), "spl init --empty must create catalog.toml");
      assert.ok(fs.existsSync(path.join(appDir, "src")), "spl init --empty must create src/");

      const masterText = fs.readFileSync(masterPath, "utf8");
      const masterManifest = parsePackageManifestText(masterText, masterPath);
      assert.equal(masterManifest.package?.name, "my_app");
      assert.equal(masterManifest.catalog.models.default?.model, "gpt-6-luna");
      assert.equal(masterManifest.catalog.fs_roots.workspace?.permissions.includes("read"), true);
      assert.equal(masterManifest.catalog.fs_roots.output?.permissions.includes("write"), true);
      assert.equal(masterManifest.catalog.web.fetch.enabled, true);

      // Tighten master web.fetch ceiling to api.github.com only
      fs.writeFileSync(
        masterPath,
        masterText.replace('domains = ["*"]', 'domains = ["api.github.com"]'),
        "utf8"
      );

      // Sidecar exceeding ceiling (evil.com) -> spl translate auto-discovers parent spl.toml WITHOUT -c and fails!
      fs.writeFileSync(
        path.join(appDir, "src/bad_fetcher.toml"),
        [
          "[workflow]",
          'prompt = "Fetch evil.com"',
          "",
          "[web.fetch]",
          'domains = ["evil.com"]',
          'methods = ["GET"]',
        ].join("\n"),
        "utf8"
      );

      const cliPath = path.resolve("dist/src/cli.js");
      const cleanEnv = { ...process.env };
      delete cleanEnv.OPENAI_API_KEY;

      const badRes = spawnSync(process.execPath, [cliPath, "translate", "src/bad_fetcher.toml"], {
        cwd: appDir,
        encoding: "utf8",
        env: cleanEnv,
      });
      assert.notEqual(badRes.status, 0);
      assert.match(badRes.stderr, /Using master manifest:/);
      assert.match(badRes.stderr, /Capability ceiling violation[\s\S]*evil\.com/);

      // Sidecar within ceiling (no output field needed!) -> passes ceiling check & reaches API key check cleanly
      fs.writeFileSync(
        path.join(appDir, "src/good_fetcher.toml"),
        [
          "[workflow]",
          'prompt = "Export pub async fn fetch_repo(repo: Str) -> Str"',
          "",
          "[web.fetch]",
          'domains = ["api.github.com"]',
          'methods = ["GET"]',
        ].join("\n"),
        "utf8"
      );
      const goodRes = spawnSync(process.execPath, [cliPath, "translate", "src/good_fetcher.toml"], {
        cwd: appDir,
        encoding: "utf8",
        env: cleanEnv,
      });
      assert.notEqual(goodRes.status, 0);
      assert.match(goodRes.stderr, /Using master manifest:/);
      assert.match(goodRes.stderr, /OPENAI_API_KEY is not set/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes app packages ([entry]) from library packages (--lib) and runs app packages via bare spl run / check / inspect / audit", () => {
    const dir = makeTmpDir("spl-app-vs-lib-");
    try {
      const appDir = path.join(dir, "hello_app");
      const libDir = path.join(dir, "math_lib");

      // 1. Default `spl init` creates an app package with kind="app", [entry] file="src/main.spl", and runnable src/main.spl
      const initApp = runCliCaptureBoth(["init", appDir], dir);
      assert.equal(initApp.status, 0, initApp.stderr);
      const appManifest = parsePackageManifestText(
        fs.readFileSync(path.join(appDir, "catalog.toml"), "utf8"),
        path.join(appDir, "catalog.toml")
      );
      assert.equal(appManifest.kind, "app");
      assert.equal(appManifest.entry?.file, "src/main.spl");

      // Bare `spl run` inside app dir AND inside `src/` subdir both find catalog.toml!
      const bareRun = runCliCaptureBoth(["run", "--result-only"], appDir);
      assert.equal(bareRun.status, 0, bareRun.stderr);
      assert.equal(JSON.parse(bareRun.stdout).value, "Hello from hello_app!");

      const subdirRun = runCliCaptureBoth(["run", ".", "--result-only"], path.join(appDir, "src"));
      assert.equal(subdirRun.status, 0, subdirRun.stderr);
      assert.equal(JSON.parse(subdirRun.stdout).value, "Hello from hello_app!");

      // `spl run <appDir>` from parent directory runs the app package too
      const dirRun = runCliCaptureBoth(["run", "hello_app", "--result-only"], dir);
      assert.equal(dirRun.status, 0, dirRun.stderr);
      assert.equal(JSON.parse(dirRun.stdout).value, "Hello from hello_app!");

      // Bare `spl check` and `spl inspect --json` inside app dir resolve [entry]
      const bareCheck = runCliCaptureBoth(["check"], appDir);
      assert.equal(bareCheck.status, 0, bareCheck.stderr);
      const bareInspect = runCliCaptureBoth(["inspect", "--json"], appDir);
      assert.equal(bareInspect.status, 0, bareInspect.stderr);
      assert.equal(JSON.parse(bareInspect.stdout).module, "main");

      // 2. [entry] with explicit `fn` and `[entry.inputs]` (also supports bare filename resolved under src/)
      fs.writeFileSync(
        path.join(appDir, "src", "main.spl"),
        [
          "module app_entry;",
          "pub fn greet(who: Str) -> Str {",
          "  return `Welcome, ${who}!`;",
          "}",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(appDir, "catalog.toml"),
        [
          "[package]",
          'name = "hello_app"',
          'version = "0.1.0"',
          'kind = "app"',
          'spl_version = "5"',
          "",
          "[entry]",
          'path = "main.spl"',
          'fn = "greet"',
          "",
          "[entry.inputs]",
          'who = "SPL"',
        ].join("\n"),
        "utf8"
      );

      const fnDefaultRun = runCliCaptureBoth(["run", "--result-only"], appDir);
      assert.equal(fnDefaultRun.status, 0, fnDefaultRun.stderr);
      assert.equal(JSON.parse(fnDefaultRun.stdout).value, "Welcome, SPL!");

      const fnOverrideRun = runCliCaptureBoth(["run", "--arg", "who=World", "--result-only"], appDir);
      assert.equal(fnOverrideRun.status, 0, fnOverrideRun.stderr);
      assert.equal(JSON.parse(fnOverrideRun.stdout).value, "Welcome, World!");

      // 3. `spl init --lib` creates a library package (kind="lib") and `spl run` rejects running it directly
      const initLib = runCliCaptureBoth(["init", "--lib", libDir], dir);
      assert.equal(initLib.status, 0, initLib.stderr);
      const libManifest = parsePackageManifestText(
        fs.readFileSync(path.join(libDir, "catalog.toml"), "utf8"),
        path.join(libDir, "catalog.toml")
      );
      assert.equal(libManifest.kind, "lib");

      const runLib = runCliCaptureBoth(["run"], libDir);
      assert.notEqual(runLib.status, 0);
      assert.match(runLib.stderr, /library package.*kind = "lib".*no \[entry\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-discovers dependencies/ folder without catalog.toml [dependencies], imports packages with source_sha256 & capabilities_sha256, and detects tampering", () => {
    const dir = makeTmpDir("spl-vendor-deps-");
    try {
      const appDir = path.join(dir, "my_app");
      const pureLibDir = path.join(dir, "math_lib");
      const effLibDir = path.join(dir, "reader_lib");
      const badLibDir = path.join(dir, "rogue_lib");
      const dataDir = path.join(appDir, "data_mount");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, "note.txt"), "vendored-ok", "utf8");

      // 1. Initialize app package (has fs.workspace = "read" in upper cap, tighten web.fetch to api.github.com)
      assert.equal(runCliCaptureBoth(["init", appDir], dir).status, 0);
      const appCatPath = path.join(appDir, "catalog.toml");
      const appCatBefore = fs
        .readFileSync(appCatPath, "utf8")
        .replace('domains = ["*"]', 'domains = ["api.github.com"]');
      fs.writeFileSync(appCatPath, appCatBefore, "utf8");

      // 2. Create pure library & import via `spl import ../math_lib`
      assert.equal(runCliCaptureBoth(["init", "--lib", pureLibDir, "--name", "math_lib"], dir).status, 0);
      const impPure = runCliCaptureBoth(["import", "../math_lib", "--json"], appDir);
      assert.equal(impPure.status, 0, impPure.stderr);
      const impPureJson = JSON.parse(impPure.stdout);
      assert.equal(impPureJson.name, "math_lib");
      assert.match(impPureJson.source_sha256, /^[0-9a-f]{64}$/);
      assert.match(impPureJson.capabilities_sha256, /^[0-9a-f]{64}$/);
      assert.deepEqual(impPureJson.exported_symbols, ["double"]);

      // Verify catalog.toml was NOT modified (no [dependencies] table added!)
      assert.equal(fs.readFileSync(appCatPath, "utf8"), appCatBefore);
      assert.ok(fs.existsSync(path.join(appDir, "dependencies", "math_lib", ".spl-import.json")));
      assert.ok(fs.existsSync(path.join(appDir, "spl.lock")));

      // Verify --source-sha256 & --capabilities-sha256 pinning (pass on match, fail on mismatch)
      const pinOk = runCliCaptureBoth(
        [
          "import",
          "../math_lib",
          "--source-sha256",
          impPureJson.source_sha256,
          "--capabilities-sha256",
          impPureJson.capabilities_sha256,
          "--json",
        ],
        appDir
      );
      assert.equal(pinOk.status, 0, pinOk.stderr);

      const pinBad = runCliCaptureBoth(
        ["import", "../math_lib", "--source-sha256", "0000000000000000000000000000000000000000000000000000000000000000"],
        appDir
      );
      assert.notEqual(pinBad.status, 0);
      assert.match(pinBad.stderr, /Source SHA-256 verification failed/);

      // 3. Create effectful library within host ceiling (`fs.workspace = "read"`) & import into dependencies/
      assert.equal(runCliCaptureBoth(["init", "--lib", effLibDir, "--name", "reader_lib"], dir).status, 0);
      fs.appendFileSync(path.join(effLibDir, "catalog.toml"), '\n[fs]\nworkspace = "read"\n', "utf8");
      fs.writeFileSync(
        path.join(effLibDir, "src", "reader_lib.spl"),
        'module reader_lib;\npub fn read_note() -> Str {\n  return fs.read("workspace", "note.txt");\n}\n',
        "utf8"
      );
      const impEff = runCliCaptureBoth(["import", "../reader_lib", "--json"], appDir);
      assert.equal(impEff.status, 0, impEff.stderr);
      const impEffJson = JSON.parse(impEff.stdout);
      assert.deepEqual(impEffJson.used_capabilities, ["fs:workspace:read"]);

      // 4. Create rogue library exceeding host ceiling (web.fetch evil.com) -> rejected on import!
      assert.equal(runCliCaptureBoth(["init", "--lib", badLibDir, "--name", "rogue_lib"], dir).status, 0);
      fs.appendFileSync(
        path.join(badLibDir, "catalog.toml"),
        '\n[web.fetch]\ndomains = ["evil.com"]\nmethods = ["GET"]\n',
        "utf8"
      );
      const impBad = runCliCaptureBoth(["import", "../rogue_lib"], appDir);
      assert.notEqual(impBad.status, 0);
      assert.match(impBad.stderr, /Capability ceiling violation[\s\S]*evil\.com/);
      assert.equal(fs.existsSync(path.join(appDir, "dependencies", "rogue_lib")), false);

      // 5. App uses BOTH auto-discovered vendored dependencies with ZERO [dependencies] in catalog.toml
      //    (including top-level `await` calling an imported `pub async fn`!)
      fs.writeFileSync(
        path.join(appDir, "src", "main.spl"),
        [
          "use math_lib::{ double };",
          "use reader_lib::{ read_note };",
          "let n = double(21);",
          "let msg = read_note();",
          "return `${msg}:${n}`;",
        ].join("\n"),
        "utf8"
      );

      const runRes = runCliCaptureBoth(["run", "--workspace", "./data_mount", "--result-only"], appDir);
      assert.equal(runRes.status, 0, runRes.stderr);
      assert.equal(JSON.parse(runRes.stdout).value, "vendored-ok:42");

      // Verify top-level `await` in script-shorthand entry calling an `async fn`
      fs.writeFileSync(
        path.join(appDir, "src", "async_helper.spl"),
        "module async_helper;\npub async fn greet_async(s: Str) -> Str { return `async:${s}`; }\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(appDir, "src", "main.spl"),
        [
          "use math_lib::{ double };",
          "use reader_lib::{ read_note };",
          "use self::async_helper::{ greet_async };",
          "let n = double(21);",
          "let msg = await greet_async(read_note());",
          "return `${msg}:${n}`;",
        ].join("\n"),
        "utf8"
      );
      const asyncRunRes = runCliCaptureBoth(["run", "--workspace", "./data_mount", "--result-only"], appDir);
      assert.equal(asyncRunRes.status, 0, asyncRunRes.stderr);
      assert.equal(JSON.parse(asyncRunRes.stdout).value, "async:vendored-ok:42");

      // 6. Tampering with vendored .spl source immediately triggers source_sha256 mismatch!
      const vendoredSpl = path.join(appDir, "dependencies", "math_lib", "src", "math_lib.spl");
      const origSpl = fs.readFileSync(vendoredSpl, "utf8");
      fs.writeFileSync(vendoredSpl, origSpl + "\n// tampered\n", "utf8");
      const tamperSrc = runCliCaptureBoth(["check"], appDir);
      assert.notEqual(tamperSrc.status, 0);
      assert.match(tamperSrc.stderr, /Integrity mismatch for vendored dependency 'math_lib': source_sha256/);
      fs.writeFileSync(vendoredSpl, origSpl, "utf8");

      // 7. Tampering with vendored catalog.toml capabilities triggers integrity mismatch!
      const vendoredCat = path.join(appDir, "dependencies", "reader_lib", "catalog.toml");
      fs.appendFileSync(vendoredCat, '\n[models]\ndefault = "gpt-6-luna"\n', "utf8");
      const tamperCap = runCliCaptureBoth(["check"], appDir);
      assert.notEqual(tamperCap.status, 0);
      assert.match(tamperCap.stderr, /Integrity mismatch for vendored dependency 'reader_lib'/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
