import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  compileAndLoad,
  compileAndLoadPackage,
  compileAndLoadPackageWasm,
  compileAndLoadWasm,
  createDefaultFx,
  None,
} from "../src/index.js";

const CLI = path.resolve("dist/src/cli.js");
const OPENAI_PKG = path.resolve("std/openai");

test("SPL core net effect supports all HTTP methods (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS, TRACE, request) on JS & WasmGC", async () => {
  // Spin up a local loopback HTTP echo server to test real live HTTP methods!
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, {
        "content-type": "application/json",
        "x-echo-method": req.method ?? "",
        "x-echo-auth": String(req.headers["authorization"] ?? ""),
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(JSON.stringify({ method: req.method, body: bodyStr, auth: req.headers["authorization"] ?? "" }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/echo`;

  try {
    const src = `
      module http_methods_test;

      pub fn run_all_methods(url: string) -[net]-> Result[Array[string], Error] {
        let hdrs = [{ name: "Authorization", value: "Bearer tok" }];
        let r_get = net.get(url, hdrs)?;
        let r_post = net.post(url, hdrs, "post-body")?;
        let r_put = net.put(url, hdrs, "put-body")?;
        let r_patch = net.patch(url, hdrs, "patch-body")?;
        let r_del = net.delete(url, hdrs)?;
        let r_head = net.head(url, hdrs)?;
        let r_opt = net.options(url, hdrs)?;
        let r_trace = net.trace(url, hdrs)?;
        let r_req = net.request({ method: "POST", url: url, headers: hdrs, body: Some("req-body") })?;

        Ok([
          r_get.body,
          r_post.body,
          r_put.body,
          r_patch.body,
          r_del.body,
          \`HEAD:\${r_head.status.to[string]()}\`,
          r_opt.body,
          r_trace.body,
          r_req.body,
        ])
      }
    `;

    const jsMod = compileAndLoad(src);
    const jsRes = (await jsMod.exports.run_all_methods(baseUrl)) as { tag: string; values: [string[]] };
    assert.equal(jsRes.tag, "Ok");
    assert.match(jsRes.values[0][0], /"method":"GET"/);
    assert.match(jsRes.values[0][1], /"method":"POST".*"body":"post-body".*"auth":"Bearer tok"/);
    assert.match(jsRes.values[0][2], /"method":"PUT".*"body":"put-body"/);
    assert.match(jsRes.values[0][3], /"method":"PATCH".*"body":"patch-body"/);
    assert.match(jsRes.values[0][4], /"method":"DELETE"/);
    assert.equal(jsRes.values[0][5], "HEAD:200");
    assert.match(jsRes.values[0][6], /"method":"OPTIONS"/);
    assert.match(jsRes.values[0][7], /"method":"TRACE"/);
    assert.match(jsRes.values[0][8], /"method":"POST".*"body":"req-body"/);

    // Same program natively on WasmGC!
    const wasmMod = await compileAndLoadWasm(src);
    const wasmRes = (await wasmMod.exports.run_all_methods(baseUrl)) as { tag: string; values: [string[]] };
    assert.equal(wasmRes.tag, "Ok");
    assert.deepEqual(wasmRes.values[0], jsRes.values[0]);
  } finally {
    server.close();
  }
});

test("std/openai passes spl check on both JS and WasmGC, audits effects accurately, and works against a live mock OpenAI HTTP server", async () => {
  // 1. spl check on JS and WasmGC
  const jsCheck = execFileSync(process.execPath, [CLI, "check", OPENAI_PKG, "--all-tests"], { encoding: "utf8" });
  assert.match(jsCheck, /OK \(openai\)/);
  assert.match(jsCheck, /13\/13 test\(s\) passed/);

  const wasmCheck = execFileSync(
    process.execPath,
    [CLI, "check", OPENAI_PKG, "--target", "wasm-gc", "--all-tests"],
    { encoding: "utf8" }
  );
  assert.match(wasmCheck, /OK \(openai\)/);
  assert.match(wasmCheck, /13\/13 test\(s\) passed/);

  // 2. spl audit confirms only expected `net` & `env` effects (and zero ffi!)
  const auditOut = execFileSync(process.execPath, [CLI, "audit", OPENAI_PKG], { encoding: "utf8" });
  assert.match(auditOut, /Total effects: env, net/);

  // 3. Live local mock OpenAI HTTP server verifying real `net.post` end-to-end on both JS & WasmGC!
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        response_format?: { type?: string };
      };
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers["authorization"], "Bearer sk-live-mock");

      res.writeHead(200, { "content-type": "application/json" });
      if (parsed.response_format?.type === "json_schema") {
        res.end(
          JSON.stringify({
            id: "chatcmpl-dec",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({ choice: "ship", rationale: "All live checks passed", confidence: 0.98 }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
          })
        );
      } else {
        res.end(
          JSON.stringify({
            id: "chatcmpl-ask",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Live OpenAI WasmGC reply!" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15 },
          })
        );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const jsPkg = await compileAndLoadPackage(OPENAI_PKG);
    const wasmPkg = await compileAndLoadPackageWasm(OPENAI_PKG);

    for (const pkg of [jsPkg, wasmPkg]) {
      const client = pkg.internal.client_with_base_url(pkg.internal.new_client("sk-live-mock"), baseUrl);
      const reply = (await pkg.internal.ask(client, "Hello!", createDefaultFx())) as { _values: [string] };
      assert.equal(reply._values[0], "Live OpenAI WasmGC reply!");

      const decRes = (await pkg.internal.decide(
        client,
        {
          model: "gpt-4o-mini",
          prompt: "Ship release?",
          context: None,
          options: [
            { id: "ship", description: "Ship now" },
            { id: "hold", description: "Hold release" },
          ],
          temperature: None,
        },
        createDefaultFx()
      )) as { _values: [{ choice: string; confidence: number }] };
      assert.equal(decRes._values[0].choice, "ship");
      assert.equal(decRes._values[0].confidence, 0.98);
    }
  } finally {
    server.close();
  }
});
