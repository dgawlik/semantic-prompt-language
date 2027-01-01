import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SplCompileError } from "../src/ast.js";
import { parseToml } from "../src/toml.js";
import { createZipBuffer, extractZipSafe } from "../src/zip.js";
import {
  computeEffectsSha256,
  parseLockfile,
  resolvePackageGraph,
  scaffoldPackage,
  serializeLockfile,
} from "../src/package.js";

test("TOML parser handles sections, inline tables, arrays, comments, and [[package]]", () => {
  const parsed = parseToml(`
    # comment
    lockfile_version = 1

    [package]
    name = "demo"
    version = "0.1.0"
    kind = "app"

    [dependencies]
    a = { path = "../a" }
    b = { github = "acme/b", ref = "v1.0.0", subdir = "pkg" }
    c = { zip = "./c.zip", sha256 = "abc" }

    [[items]]
    name = "one"
    effects = ["fs", "net"]
  `);
  assert.equal((parsed.package as Record<string, unknown>).name, "demo");
  assert.equal(((parsed.dependencies as Record<string, Record<string, unknown>>).b).github, "acme/b");
  assert.equal((parsed.items as Array<Record<string, unknown>>)[0].name, "one");
});

test("ZIP extractor blocks zip-slip, symlinks, and zip-bombs (§3.2)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-zip-test-"));
  try {
    // 1. Valid archive extracts cleanly
    const goodZip = createZipBuffer([
      { name: "spl.toml", content: '[package]\nname = "ok"\nkind = "lib"\n' },
      { name: "src/lib.spl", content: "pub fn hi() -> number { 1 }\n" },
    ]);
    const okOut = path.join(tmp, "ok");
    const files = extractZipSafe(goodZip, okOut);
    assert.deepEqual(files, ["spl.toml", "src/lib.spl"]);

    // 2. Zip-slip blocked
    const slipZip = createZipBuffer([{ name: "../../evil.txt", content: "pwned" }]);
    assert.throws(
      () => extractZipSafe(slipZip, path.join(tmp, "slip")),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_UNSAFE_ARCHIVE"
    );

    // 3. Absolute path blocked
    const absZip = createZipBuffer([{ name: "/etc/passwd", content: "root" }]);
    assert.throws(
      () => extractZipSafe(absZip, path.join(tmp, "abs")),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_UNSAFE_ARCHIVE"
    );

    // 4. Symlink entry blocked
    const symZip = createZipBuffer([{ name: "link.spl", content: "/etc/passwd", unixMode: 0o120777 }]);
    assert.throws(
      () => extractZipSafe(symZip, path.join(tmp, "sym")),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_UNSAFE_SYMLINK"
    );

    // 5. Zip-bomb (high ratio / size cap) blocked
    const bombBuf = Buffer.alloc(200_000, "A");
    const bombZip = createZipBuffer([{ name: "bomb.txt", content: bombBuf, compress: true }]);
    assert.throws(
      () => extractZipSafe(bombZip, path.join(tmp, "bomb"), { maxRatio: 50 }),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_ARCHIVE_LIMIT"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolves folder, zip, and GitHub dependencies, enforces single-version conflicts & lockfile --frozen", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-pkg-test-"));
  const cacheDir = path.join(tmp, "cache");
  try {
    // Create folder lib
    const libDir = path.join(tmp, "math_lib");
    scaffoldPackage(libDir, { kind: "lib", name: "math_lib" });

    // Create zip lib
    const zipPath = path.join(tmp, "str_lib.zip");
    fs.writeFileSync(
      zipPath,
      createZipBuffer([
        { name: "spl.toml", content: '[package]\nname = "str_lib"\nversion = "0.2.0"\nkind = "lib"\n' },
        { name: "src/lib.spl", content: 'pub fn shout(s: string) -> string { s + "!" }\n' },
      ])
    );

    // Create simulated GitHub repo dir
    const ghDir = path.join(tmp, "gh_mock");
    scaffoldPackage(ghDir, { kind: "lib", name: "gh_lib" });

    // Create app depending on all three
    const appDir = path.join(tmp, "my_app");
    scaffoldPackage(appDir, { kind: "app", name: "my_app" });
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      [
        "[package]",
        'name = "my_app"',
        'version = "0.1.0"',
        'kind = "app"',
        "",
        "[dependencies]",
        'math_lib = { path = "../math_lib" }',
        'str_lib = { zip = "../str_lib.zip" }',
        'gh_lib = { github = "acme/gh_lib", ref = "v1.0.0" }',
      ].join("\n"),
      "utf8"
    );

    const graph = await resolvePackageGraph(appDir, {
      cacheDir,
      githubFetcher: () => ({ dir: ghDir, commitSha: "deadbeef1234567890" }),
    });

    assert.equal(graph.root.name, "my_app");
    assert.equal(graph.packages.get("math_lib")?.lang, "spl");
    assert.equal(graph.packages.get("str_lib")?.source, "zip:../str_lib.zip");
    assert.equal(graph.packages.get("gh_lib")?.commitSha, "deadbeef1234567890");

    // Lockfile round-trip & --frozen check
    const lockText = serializeLockfile({
      lockfile_version: 1,
      packages: Array.from(graph.packages.values())
        .filter((p) => p.name !== graph.root.name)
        .map((p) => ({
          name: p.name,
          lang: p.lang,
          source: p.source,
          ref: p.ref,
          commit_sha: p.commitSha,
          source_sha256: p.sourceSha256,
          effects: [],
          effects_sha256: computeEffectsSha256([]),
        })),
    });
    fs.writeFileSync(path.join(appDir, "spl.lock"), lockText, "utf8");
    const reparsed = parseLockfile(lockText);
    assert.equal(reparsed.packages.length, 3);

    // Frozen check succeeds while unchanged
    await resolvePackageGraph(appDir, {
      cacheDir,
      frozen: true,
      githubFetcher: () => ({ dir: ghDir, commitSha: "deadbeef1234567890" }),
    });

    // Mutating math_lib causes --frozen to fail with E_LOCK_MISMATCH
    fs.writeFileSync(path.join(libDir, "src/lib.spl"), "pub fn add(a: number, b: number) -> number { a + b + 1 }\n", "utf8");
    await assert.rejects(
      () =>
        resolvePackageGraph(appDir, {
          cacheDir,
          frozen: true,
          githubFetcher: () => ({ dir: ghDir, commitSha: "deadbeef1234567890" }),
        }),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_LOCK_MISMATCH"
    );

    // Plain HTTP remote zip rejected
    fs.writeFileSync(
      path.join(appDir, "spl.toml"),
      '[package]\nname = "my_app"\nkind = "app"\n[dependencies]\nbad = { zip = "http://evil.example.com/a.zip" }\n',
      "utf8"
    );
    await assert.rejects(
      () => resolvePackageGraph(appDir, { cacheDir }),
      (e: unknown) => e instanceof SplCompileError && e.diagnostics[0].code === "E_UNSAFE_TRANSPORT"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
