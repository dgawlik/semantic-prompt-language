import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { compileAndLoadPackage, compileAndLoadPackageWasm, createDeniedTestFx } from "../src/index.js";

const CLI = path.resolve("dist/src/cli.js");
const OPENAPI_PKG = path.resolve("std/openapi");

test("std/openapi passes spl check on both JS and native WasmGC, and audits as 100% pure", () => {
  const jsOut = execFileSync(process.execPath, [CLI, "check", OPENAPI_PKG, "--all-tests"], { encoding: "utf8" });
  assert.match(jsOut, /OK \(openapi\)/);
  assert.match(jsOut, /9\/9 test\(s\) passed/);

  const wasmOut = execFileSync(
    process.execPath,
    [CLI, "check", OPENAPI_PKG, "--target", "wasm-gc", "--all-tests"],
    { encoding: "utf8" }
  );
  assert.match(wasmOut, /OK \(openapi\)/);
  assert.match(wasmOut, /9\/9 test\(s\) passed/);

  const auditOut = execFileSync(process.execPath, [CLI, "audit", OPENAPI_PKG], { encoding: "utf8" });
  assert.match(auditOut, /Total effects: \(pure\)/);
});

test("std/openapi parses equivalent JSON and YAML OpenAPI 3.0 specs identically from a consumer package on JS & WasmGC", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-openapi-consumer-"));
  try {
    const openapiRel = path.relative(tmpDir, OPENAPI_PKG).replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]
name = "api_inspector"
version = "0.1.0"
kind = "app"
entry = "src/main.spl"

[dependencies]
openapi = { path = "${openapiRel}" }
`,
      "utf8"
    );
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "src/main.spl"),
      `module api_inspector;

import openapi::{parse, list_endpoints, resolve_schema_ref, schema_type_name};

pub fn summarize(raw: string) -> string {
  match parse(raw) {
    Err(e) => \`ERR:\${e.code}:\${e.path}\`,
    Ok(doc) => {
      let eps = list_endpoints(doc);
      let first_ep = match eps[0] {
        Some(s) => s,
        None => "none",
      };
      let user_ty = match resolve_schema_ref(doc, "#/components/schemas/User") {
        Some(s) => schema_type_name(s.schema_type),
        None => "missing",
      };
      \`\${doc.info.title}@\${doc.info.version}|\${first_ep}|\${user_ty}\`
    },
  }
}

pub fn main() -> string {
  summarize("openapi: 3.0.3\\ninfo:\\n  title: Demo\\n  version: \\"1.0\\"\\npaths:\\n  /health:\\n    get:\\n      responses:\\n        \\"200\\":\\n          description: OK\\n")
}

test "consumer summarizes OpenAPI spec" {
  assert_eq(main(), "Demo@1.0|GET /health|missing");
}
`,
      "utf8"
    );

    const yamlInput = `openapi: 3.0.3
info:
  title: Users API
  version: 2.1.0
paths:
  /users/{id}:
    get:
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: User found
components:
  schemas:
    User:
      type: object
      properties:
        id:
          type: string
`;

    const jsonInput = JSON.stringify(
      {
        openapi: "3.0.3",
        info: { title: "Users API", version: "2.1.0" },
        paths: {
          "/users/{id}": {
            get: {
              parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "User found" } },
            },
          },
        },
        components: {
          schemas: {
            User: { type: "object", properties: { id: { type: "string" } } },
          },
        },
      },
      null,
      2
    );

    const jsPkg = await compileAndLoadPackage(tmpDir);
    const wasmPkg = await compileAndLoadPackageWasm(tmpDir);

    assert.equal(await jsPkg.exports.summarize(yamlInput), "Users API@2.1.0|GET /users/{id}|object");
    assert.equal(await jsPkg.exports.summarize(jsonInput), "Users API@2.1.0|GET /users/{id}|object");
    assert.equal(await wasmPkg.exports.summarize(yamlInput), "Users API@2.1.0|GET /users/{id}|object");
    assert.equal(await wasmPkg.exports.summarize(jsonInput), "Users API@2.1.0|GET /users/{id}|object");

    for (const t of jsPkg.tests.filter((x) => x.isRootPkg)) {
      await t.run(createDeniedTestFx());
    }
    for (const t of wasmPkg.tests.filter((x) => x.isRootPkg)) {
      await t.run(createDeniedTestFx());
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
