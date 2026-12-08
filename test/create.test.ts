import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  OpenAiClientLike,
  auditProjectDependencies,
  buildCatalogFromCliFlags,
  createSplFileWithAi,
  isCatalogEmpty,
  parseCatalogText,
  parsePackageManifestText,
  serializeSidecarCatalogToml,
} from "../src/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
}

function createMockOpenAiClient(code: string): OpenAiClientLike {
  return {
    responses: {
      async create() {
        return {
          id: "resp_create_1",
          output: [{ type: "custom_tool_call", name: "emit_spl", input: code }],
        };
      },
    },
    chat: {
      completions: {
        async create() {
          throw new Error("not used");
        },
      },
    },
  };
}

test("buildCatalogFromCliFlags enforces master ceiling and round-trips through serializeSidecarCatalogToml", () => {
  const master = parseCatalogText(
    `[models]
default = "gpt-6-luna"

[web.fetch]
enabled = true
allowed_domains = ["api.github.com", "example.com"]
allowed_methods = ["GET", "POST"]

[fs.workspace]
permissions = ["read", "write", "list", "exists", "stat", "walk"]

[env]
allow = ["GITHUB_TOKEN", "DEBUG"]

[tools.calc]
args = { a = "int", b = "int" }
returns = "int"

[mcp.crm.get_customer]
args = { id = "string" }
returns = { tier = "string" }
`,
    "catalog.toml"
  );

  // Attenuated subset succeeds
  const sub = buildCatalogFromCliFlags(
    {
      models: ["default"],
      webFetchDomains: ["api.github.com"],
      webFetchMethods: ["GET"],
      fs: ["workspace=read"],
      env: ["GITHUB_TOKEN"],
      tools: ["calc"],
      mcps: ["crm.get_customer"],
    },
    master
  );

  assert.equal(sub.models.default.model, "gpt-6-luna");
  assert.deepEqual(sub.web.fetch.allowed_domains, ["api.github.com"]);
  assert.deepEqual(sub.web.fetch.allowed_methods, ["GET"]);
  assert.deepEqual(sub.env?.allow, ["GITHUB_TOKEN"]);
  assert.ok(sub.js_tools.calc);
  assert.ok(sub.mcp_tools.crm?.get_customer);

  // Round-trip TOML serialization -> parseCatalogText
  const toml = serializeSidecarCatalogToml(sub, { prompt: "Fetch repo info", model: "gpt-6-luna" });
  const reparsed = parseCatalogText(toml, "sidecar.toml");
  assert.equal(reparsed.models.default.model, "gpt-6-luna");
  assert.deepEqual(reparsed.web.fetch.allowed_domains, ["api.github.com"]);
  assert.deepEqual(reparsed.web.fetch.allowed_methods, ["GET"]);
  assert.deepEqual(reparsed.env?.allow, ["GITHUB_TOKEN"]);
  assert.ok(reparsed.js_tools.calc);
  assert.ok(reparsed.mcp_tools.crm?.get_customer);

  // Exceeding master ceiling fails immediately
  assert.throws(
    () => buildCatalogFromCliFlags({ webFetchDomains: ["evil.example.org"] }, master),
    /ceiling|not permitted|not allowed/i
  );
  assert.throws(
    () => buildCatalogFromCliFlags({ fs: ["secrets=read"] }, master),
    /ceiling|not permitted|not allowed|root/i
  );
});

test("createSplFileWithAi creates pure library modules, capability sidecars, dry-run, and overwrite guards", async () => {
  const root = makeTempDir("spl-create-");
  try {
    const manifestPath = path.join(root, "catalog.toml");
    writeFile(
      manifestPath,
      `[package]
name = "math_and_net"
version = "0.1.0"
kind = "lib"

[exports]
modules = []

[web.fetch]
enabled = true
allowed_domains = ["api.github.com"]
allowed_methods = ["GET"]
`
    );

    const manifest = parsePackageManifestText(fs.readFileSync(manifestPath, "utf8"), manifestPath);
    const audit = await auditProjectDependencies(root, manifest);

    // 1. Pure creation by default (no sidecar TOML written)
    const primesPath = path.join(root, "src", "primes.spl");
    const primesRes = await createSplFileWithAi({
      outPath: primesPath,
      prompt: "Generate list of primes up to n",
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
      client: createMockOpenAiClient(
        `module primes;\n\npub fn is_prime(n: Int) -> Bool {\n  if n < 2 { return false; }\n  return true;\n}\n`
      ),
      model: "gpt-6-luna",
    });

    assert.ok(fs.existsSync(primesPath));
    assert.equal(primesRes.sidecarWritten, false);
    assert.ok(!fs.existsSync(path.join(root, "src", "primes.toml")));
    assert.ok(isCatalogEmpty(primesRes.effectiveCatalog));

    // 2. Overwrite guard without --force
    await assert.rejects(
      () =>
        createSplFileWithAi({
          outPath: primesPath,
          prompt: "Overwrite",
          projectDir: root,
          manifest,
          manifestPath,
          audit,
          directDeps: audit.directDeps,
          client: createMockOpenAiClient(`module primes;\npub fn f() -> Int { return 1; }`),
          model: "gpt-6-luna",
        }),
      /already exists/
    );

    // 3. Creation with explicit capability flags writes `<stem>.spl` + `<stem>.toml` sidecar
    const fetcherPath = path.join(root, "src", "gh_fetch.spl");
    const fetchRes = await createSplFileWithAi({
      outPath: fetcherPath,
      prompt: "Fetch GitHub repo JSON",
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
      capabilityFlags: { webFetchDomains: ["api.github.com"], webFetchMethods: ["GET"] },
      client: createMockOpenAiClient(
        `module gh_fetch;\n\npub async fn get_repo(repo: Str) -> Str {\n  let r = await web.fetch(\`https://api.github.com/repos/\${repo}\`);\n  return r.body;\n}\n`
      ),
      model: "gpt-6-luna",
    });

    assert.ok(fs.existsSync(fetcherPath));
    assert.equal(fetchRes.sidecarWritten, true);
    const sidecarPath = path.join(root, "src", "gh_fetch.toml");
    assert.ok(fs.existsSync(sidecarPath));
    assert.ok(fs.readFileSync(sidecarPath, "utf8").includes('allowed_domains = ["api.github.com"]'));

    // 4. Dry-run does not write files to disk
    const dryPath = path.join(root, "src", "dry_mod.spl");
    const dryRes = await createSplFileWithAi({
      outPath: dryPath,
      prompt: "Pure helper",
      projectDir: root,
      manifest,
      manifestPath,
      audit,
      directDeps: audit.directDeps,
      dryRun: true,
      client: createMockOpenAiClient(`module dry_mod;\npub fn one() -> Int { return 1; }`),
      model: "gpt-6-luna",
    });
    assert.ok(!fs.existsSync(dryPath));
    assert.ok(dryRes.source.includes("pub fn one() -> Int"));

    // 5. CLI enforces master ceiling up-front BEFORE checking OPENAI_API_KEY
    const cliPath = path.resolve("dist/src/cli.js");
    const envWithoutKey = { ...process.env };
    delete envWithoutKey.OPENAI_API_KEY;
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [cliPath, "create", "src/bad.spl", "fetch secret", "--web-fetch-domain", "evil.example.com"],
          { cwd: root, env: envWithoutKey, encoding: "utf8", stdio: "pipe" }
        ),
      /evil\.example\.com|ceiling|not permitted/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
