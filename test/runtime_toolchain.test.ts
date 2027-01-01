import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SplCompileError,
  SplTrap,
  createZipBuffer,
  generateLlmContext,
  resolvePackageGraph,
  runTestWithTimeout,
  scaffoldPackage,
} from "../src/index.js";

const CLI = path.resolve("dist/src/cli.js");

function runCli(args: string[], envExtra?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envExtra },
  });
}

test("spl init (--app and --lib), spl check, and spl run app-vs-lib enforcement (§2.1, §6)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-rt-init-"));
  try {
    const appDir = path.join(tmp, "demo_app");
    const libDir = path.join(tmp, "demo_lib");

    const r1 = runCli(["init", appDir, "--app"]);
    assert.equal(r1.status, 0, r1.stderr);

    const r2 = runCli(["init", libDir, "--lib"]);
    assert.equal(r2.status, 0, r2.stderr);

    // spl check typechecks + runs tests on both
    const chkApp = runCli(["check", appDir]);
    assert.equal(chkApp.status, 0, chkApp.stderr);
    assert.match(chkApp.stdout, /1\/1 test\(s\) passed/);

    const chkLib = runCli(["check", libDir]);
    assert.equal(chkLib.status, 0, chkLib.stderr);
    assert.match(chkLib.stdout, /1\/1 test\(s\) passed/);

    // spl run succeeds on app
    const runApp = runCli(["run", appDir]);
    assert.equal(runApp.status, 0, runApp.stderr);
    assert.equal(JSON.parse(runApp.stdout.trim()), "Hello, SPL v6!");

    // spl run rejects bare lib package cleanly, but succeeds with --fn
    const runLibBare = runCli(["run", libDir]);
    assert.notEqual(runLibBare.status, 0);
    assert.match(runLibBare.stderr, /library \(kind = "lib"\)/);

    const runLibFn = runCli(["run", libDir, "--fn", "add", "--args", "[20, 22]"]);
    assert.equal(runLibFn.status, 0, runLibFn.stderr);
    assert.equal(JSON.parse(runLibFn.stdout.trim()), 42);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("spl install, --frozen, spl audit (--diff, --deny, --json), spl build, spl run & spl context end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-rt-e2e-"));
  const cacheDir = path.join(tmp, "cache");
  const env = { SPL_CACHE_DIR: cacheDir };
  try {
    // 1. Folder SPL dependency
    const folderDep = path.join(tmp, "clock_util");
    scaffoldPackage(folderDep, { kind: "lib", name: "clock_util" });
    fs.writeFileSync(
      path.join(folderDep, "src/lib.spl"),
      `
      module clock_util;
      pub fn current_stamp() -> number {
        clock.now_ms()
      }
      test "dep clock test" {
        with_effects { clock: { now_ms: () => 100 } } {
          assert_eq(current_stamp(), 100);
        }
      }
      `,
      "utf8"
    );

    // 2. Zip SPL dependency
    const zipDepPath = path.join(tmp, "fmt_pkg.zip");
    fs.writeFileSync(
      zipDepPath,
      createZipBuffer([
        { name: "spl.toml", content: '[package]\nname = "fmt_pkg"\nversion = "0.1.0"\nkind = "lib"\n' },
        { name: "src/lib.spl", content: 'pub fn bracket(s: string) -> string { `[${s}]` }\n' },
      ])
    );

    // 3. JS/TS dependency
    const jsDep = path.join(tmp, "js_slug");
    fs.mkdirSync(jsDep, { recursive: true });
    fs.writeFileSync(
      path.join(jsDep, "package.json"),
      JSON.stringify({ name: "js_slug", type: "module", main: "index.mjs", types: "index.d.ts" }),
      "utf8"
    );
    fs.writeFileSync(path.join(jsDep, "index.d.ts"), "export function slugify(text: string): string;\n", "utf8");
    fs.writeFileSync(
      path.join(jsDep, "index.mjs"),
      'export function slugify(text) { return text.toLowerCase().replace(/\\s+/g, "-"); }\n',
      "utf8"
    );

    // 4. Root app combining all 3 deps
    const appDir = path.join(tmp, "web_app");
    scaffoldPackage(appDir, { kind: "app", name: "web_app" });
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      [
        "[package]",
        'name = "web_app"',
        'version = "0.1.0"',
        'kind = "app"',
        "",
        "[dependencies]",
        'clock_util = { path = "../clock_util" }',
        'fmt_pkg = { zip = "../fmt_pkg.zip" }',
        'js_slug = { path = "../js_slug" }',
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(appDir, "src/main.spl"),
      `
      module web_app;
      import clock_util::{current_stamp};
      import fmt_pkg::{bracket};
      import js_slug;

      pub fn build_slug(title: string) -> Result[string, Error] {
        let slug = js_slug.slugify(title)?;
        let ts = current_stamp();
        Ok(bracket(\`\${slug}-\${ts.to[string]()}\`))
      }

      pub fn main() -> Result[string, Error] {
        build_slug("Hello SPL")
      }

      test "builds slug with mocked clock and ffi" {
        with_effects {
          clock: { now_ms: () => 42 },
          ffi: { "js_slug::slugify": (s: string) => "hello-spl" },
        } {
          assert_eq(build_slug("Hello SPL"), Ok("[hello-spl-42]"));
        }
      }
      `,
      "utf8"
    );

    // spl install writes spl.lock
    const inst = runCli(["install", appDir], env);
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(fs.existsSync(path.join(appDir, "spl.lock")), true);

    // spl check runs typecheck + root test (1/1); --all-tests runs dep test too (2/2)
    const chkRoot = runCli(["check", appDir], env);
    assert.equal(chkRoot.status, 0, chkRoot.stderr);
    assert.match(chkRoot.stdout, /1\/1 test\(s\) passed/);

    const chkAll = runCli(["check", appDir, "--all-tests"], env);
    assert.equal(chkAll.status, 0, chkAll.stderr);
    assert.match(chkAll.stdout, /2\/2 test\(s\) passed/);

    // spl run executes real JS dependency + clock!
    const ran = runCli(["run", appDir], env);
    assert.equal(ran.status, 0, ran.stderr);
    const parsedOut = JSON.parse(ran.stdout.trim());
    assert.equal(parsedOut.tag, "Ok");
    assert.match(parsedOut.values[0], /^\[hello-spl-\d+\]$/);

    // spl build produces dist/web_app.js, .d.ts, .effects.json
    const built = runCli(["build", appDir], env);
    assert.equal(built.status, 0, built.stderr);
    assert.equal(fs.existsSync(path.join(appDir, "dist/web_app.js")), true);
    assert.equal(fs.existsSync(path.join(appDir, "dist/web_app.d.ts")), true);
    assert.equal(fs.existsSync(path.join(appDir, "dist/web_app.effects.json")), true);

    // spl audit --json & --deny
    const audJson = runCli(["audit", appDir, "--json"], env);
    assert.equal(audJson.status, 0, audJson.stderr);
    const report = JSON.parse(audJson.stdout);
    assert.equal(report.allEffects.includes("clock"), true);
    assert.equal(report.allEffects.includes("ffi"), true);

    // --deny net passes (not used), --deny clock fails (used)
    assert.equal(runCli(["audit", appDir, "--deny", "net"], env).status, 0);
    assert.notEqual(runCli(["audit", appDir, "--deny", "clock"], env).status, 0);

    // Mutate folder dependency to add `net.fetch` -> `spl audit --diff` flags `+net`!
    fs.writeFileSync(
      path.join(folderDep, "src/lib.spl"),
      `
      module clock_util;
      pub fn current_stamp() -> number {
        let _r = net.fetch("https://example.com");
        clock.now_ms()
      }
      `,
      "utf8"
    );
    const diffOut = runCli(["audit", appDir, "--diff"], env);
    assert.equal(diffOut.status, 0, diffOut.stderr);
    assert.match(diffOut.stdout, /clock_util: \+net/);

    // spl context outputs grammar, invariants, stdlib, SPL deps, AND JS/TS bindings!
    const ctx = await generateLlmContext(appDir, { cacheDir });
    assert.match(ctx.markdown, /flat_binary_or_pipe_expr/);
    assert.match(ctx.markdown, /clock_util/);
    assert.match(ctx.markdown, /fmt_pkg/);
    assert.match(ctx.markdown, /pub extern fn slugify\(text: string\) -> string/);

    const cliCtx = runCli(["context", appDir, "--deps-only", "--json"], env);
    assert.equal(cliCtx.status, 0, cliCtx.stderr);
    const parsedCtx = JSON.parse(cliCtx.stdout);
    assert.equal(parsedCtx.dependencies.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("diamond dependency conflict fails with E_DEP_CONFLICT and unifies when pinned in root spl.toml (§3.1)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-rt-diamond-"));
  try {
    const sharedV1 = path.join(tmp, "shared_v1");
    const sharedV2 = path.join(tmp, "shared_v2");
    scaffoldPackage(sharedV1, { kind: "lib", name: "shared" });
    scaffoldPackage(sharedV2, { kind: "lib", name: "shared" });
    fs.writeFileSync(path.join(sharedV2, "src/lib.spl"), "pub fn add(a: number, b: number) -> number { a + b + 100 }\n", "utf8");

    const pkgA = path.join(tmp, "pkg_a");
    const pkgB = path.join(tmp, "pkg_b");
    scaffoldPackage(pkgA, { kind: "lib", name: "pkg_a" });
    scaffoldPackage(pkgB, { kind: "lib", name: "pkg_b" });
    fs.writeFileSync(
      path.join(pkgA, "spl.toml"),
      '[package]\nname = "pkg_a"\nkind = "lib"\n[dependencies]\nshared = { path = "../shared_v1" }\n',
      "utf8"
    );
    fs.writeFileSync(
      path.join(pkgB, "spl.toml"),
      '[package]\nname = "pkg_b"\nkind = "lib"\n[dependencies]\nshared = { path = "../shared_v2" }\n',
      "utf8"
    );

    const appDir = path.join(tmp, "app");
    scaffoldPackage(appDir, { kind: "app", name: "app" });
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      '[package]\nname = "app"\nkind = "app"\n[dependencies]\npkg_a = { path = "../pkg_a" }\npkg_b = { path = "../pkg_b" }\n',
      "utf8"
    );

    // Without root override -> E_DEP_CONFLICT
    await assert.rejects(
      () => resolvePackageGraph(appDir),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_DEP_CONFLICT"
    );

    // Pinning `shared` in root spl.toml unifies the diamond!
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      '[package]\nname = "app"\nkind = "app"\n[dependencies]\npkg_a = { path = "../pkg_a" }\npkg_b = { path = "../pkg_b" }\nshared = { path = "../shared_v1" }\n',
      "utf8"
    );
    const unified = await resolvePackageGraph(appDir);
    assert.equal(unified.packages.get("shared")?.rootDir, path.resolve(sharedV1));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("per-test timeout catches hanging async tests and spl run exits non-zero on Result::Err (§6, §8)", async () => {
  // Timeout harness
  await assert.rejects(
    () => runTestWithTimeout(() => new Promise(() => {}), {}, 50),
    (e: unknown) => e instanceof SplTrap && /timed out after 50ms/.test(e.message)
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-rt-exit-"));
  try {
    const appDir = path.join(tmp, "err_app");
    scaffoldPackage(appDir, { kind: "app", name: "err_app" });
    fs.writeFileSync(
      path.join(appDir, "src/main.spl"),
      `
      module err_app;
      pub fn main() -> Result[number, string] {
        Err("boom")
      }
      test "failing test" {
        assert_eq(1, 2);
      }
      `,
      "utf8"
    );

    // spl check fails on failing test, passes with --no-tests
    assert.notEqual(runCli(["check", appDir]).status, 0);
    assert.equal(runCli(["check", appDir, "--no-tests"]).status, 0);

    // spl run exits non-zero when main() returns Result::Err
    assert.notEqual(runCli(["run", appDir]).status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repository LLM skill exists at skills/spl-lang/SKILL.md with all required sections (§7)", () => {
  const skillPath = path.resolve("skills/spl-lang/SKILL.md");
  assert.equal(fs.existsSync(skillPath), true);
  const text = fs.readFileSync(skillPath, "utf8");
  assert.match(text, /name:\s*spl-lang/);
  assert.match(text, /grammar\/spl_v6\.ebnf/);
  assert.match(text, /spl context/);
  assert.match(text, /spl check/);
  assert.match(text, /spl audit/);
  assert.match(text, /Flat Binary Operators/i);
  assert.match(text, /Standard Library/i);
});

test("CLI runs when invoked through a symlinked/junctioned package path (npm link)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-cli-link-"));
  try {
    const linkDir = path.join(tmp, "spl-lang-link");
    fs.symlinkSync(process.cwd(), linkDir, process.platform === "win32" ? "junction" : "dir");
    const linkedCli = path.join(linkDir, "dist", "src", "cli.js");

    const helpRes = spawnSync(process.execPath, [linkedCli], { encoding: "utf8" });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /USAGE:/);

    const verRes = spawnSync(process.execPath, [linkedCli, "--version"], { encoding: "utf8" });
    assert.equal(verRes.status, 0, verRes.stderr);
    assert.match(verRes.stdout.trim(), /^6\.0\.0$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
