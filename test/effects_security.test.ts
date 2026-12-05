import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  HostRuntime,
  McpClientManager,
  OpenAiClientLike,
  SignatureCatalog,
  StreamingSplPrinter,
  checkSource,
  createEmptyCatalog,
  formatDiagnosticsForRepair,
  runProgram,
  translateProseToSpl,
  validateSignatureCatalog,
} from "../src/index.js";

function makeFullCatalog(): SignatureCatalog {
  const cat = createEmptyCatalog();
  cat.models.default = {
    provider: "openai",
    model: "gpt-4.1",
    max_output_tokens: 512,
    temperature: 0,
    strict_schema: true,
  };
  cat.decisions.cls = {
    adapter: "openai_logprobs",
    model: "gpt-4.1-mini",
    top_logprobs: 10,
    temperature: 0,
  };
  cat.fs_roots.ws = {
    permissions: ["read", "write", "append", "exists", "list", "stat"],
    max_file_bytes: 64,
  };
  cat.web.search = { enabled: true, max_results_cap: 2 };
  cat.web.fetch = {
    enabled: true,
    allowed_methods: ["GET", "HEAD"],
    allowed_domains: ["example.com", "*.docs.org"],
    denied_domains: ["secret.docs.org"],
    block_private_ips: true,
    max_redirects: 2,
    max_response_bytes: 16,
  };
  cat.shell_profiles.node_echo = {
    command: `node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1))); process.exit(Number(process.argv[2] || 0));' \${msg} \${code}`,
    cwd_root: "ws",
    params_schema: {
      type: "object",
      properties: {
        msg: { type: "string" },
        code: { type: "integer" },
      },
      required: ["msg", "code"],
      additionalProperties: false,
    },
    env_allowlist: [],
    timeout_ms: 5000,
    max_stdout_bytes: 28,
    max_stderr_bytes: 28,
  };
  cat.js_tools.double_it = {
    params_schema: {
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
      additionalProperties: false,
    },
    result_schema: {
      type: "object",
      properties: { out: { type: "integer" } },
      required: ["out"],
      additionalProperties: false,
    },
    timeout_ms: 1000,
  };
  cat.mcp_tools.crm = {
    get_tier: {
      params_schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      result_schema: {
        type: "object",
        properties: { tier: { type: "string", enum: ["free", "pro"] } },
        required: ["tier"],
        additionalProperties: false,
      },
      timeout_ms: 1000,
    },
  };
  return cat;
}

describe("§11.5.6 Effect Boundary Security, OpenAI SDK & Translator Tests", () => {
  it("enforces Virtual FS operations, size limits, path traversal, and symlink escape rejection", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "spl-fs-test-"));
    const wsDir = path.join(tmpBase, "ws");
    const outsideFile = path.join(tmpBase, "secret.txt");
    await fs.mkdir(wsDir, { recursive: true });
    await fs.writeFile(outsideFile, "TOP_SECRET", "utf8");

    // Attempt creating a symlink inside ws pointing outside (skip symlink check if OS denies symlink creation)
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, path.join(wsDir, "escape.txt"));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    try {
      const catalog = makeFullCatalog();
      const src = `
        fn tryRead(p: string) -> string {
          try {
            return fs.read("ws", p);
          } catch (err) {
            return "ERR:" + err.code;
          }
        }

        fn main() -> {
          ok: string,
          ex: bool,
          listed: list<string>,
          walked: list<string>,
          sz: int,
          trav: string,
          abs: string,
          tooBig: string,
          sym: string
        } {
          fs.write("ws", "b.txt", "hello");
          fs.append("ws", "b.txt", " world");
          fs.write("ws", "a.txt", "first");
          fs.write("ws", "sub/nested.txt", "deep");
          fs.write("ws", "sub/deeper/z.txt", "leaf");
          let st = fs.stat("ws", "b.txt");
          let mut tooBig = "ok";
          try {
            fs.write("ws", "big.txt", "0123456789012345678901234567890123456789012345678901234567890123456789");
          } catch (err) {
            tooBig = err.code;
          }
          return {
            ok: fs.read("ws", "b.txt"),
            ex: fs.exists("ws", "a.txt"),
            listed: fs.list("ws", "."),
            walked: fs.walk("ws", "."),
            sz: st.size_bytes,
            trav: tryRead("../secret.txt"),
            abs: tryRead("/etc/passwd"),
            tooBig: tooBig,
            sym: tryRead("escape.txt")
          };
        }
      `;
      const host = new HostRuntime({ catalog, fsRootMounts: { ws: wsDir } });
      const trace = await runProgram({ source: src, catalog, dispatcher: host });

      assert.equal(trace.result.status, "ok");
      const val = trace.result.value as Record<string, unknown>;
      assert.equal(val.ok, "hello world");
      assert.equal(val.ex, true);
      assert.equal(val.sz, 11n);
      assert.equal(val.trav, "ERR:POLICY_DENIED");
      assert.equal(val.abs, "ERR:POLICY_DENIED");
      assert.equal(val.tooBig, "FS_LIMIT_EXCEEDED");
      assert.ok((val.listed as string[]).includes("a.txt"));
      assert.ok((val.listed as string[]).includes("b.txt"));
      // fs.walk returns sorted recursive relative file paths and skips escaping symlinks
      assert.deepStrictEqual(val.walked, ["a.txt", "b.txt", "sub/deeper/z.txt", "sub/nested.txt"]);
      if (symlinkCreated) {
        assert.equal(val.sym, "ERR:POLICY_DENIED");
      }
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("enforces web.fetch domain policies, SSRF private-IP & redirect checks, truncation, and web.search caps", async () => {
    const catalog = makeFullCatalog();
    const src = `
      fn tryFetch(u: string) -> string {
        try {
          let r = web.fetch(u);
          return r.body + "|" + (r.truncated ? "T" : "F");
        } catch (err) {
          return "ERR:" + err.code;
        }
      }
      fn main() -> {
        okBody: string,
        okTrunc: bool,
        deniedDom: string,
        disallowedDom: string,
        ssrfLoopback: string,
        ssrfDns: string,
        ssrfRedir: string,
        searchLen: int
      } {
        let r = web.fetch("https://api.docs.org/page");
        let mut deniedDom = "";
        try { web.fetch("https://secret.docs.org/x"); } catch (e) { deniedDom = e.code; }
        let mut disallowedDom = "";
        try { web.fetch("https://evil.com/x"); } catch (e) { disallowedDom = e.code; }
        let mut ssrfLoopback = "";
        try { web.fetch("http://127.0.0.1/admin"); } catch (e) { ssrfLoopback = e.code; }
        let mut ssrfDns = "";
        try { web.fetch("https://example.com/private-dns"); } catch (e) { ssrfDns = e.code; }
        let mut ssrfRedir = "";
        try { web.fetch("https://redir.docs.org/go"); } catch (e) { ssrfRedir = e.code; }
        let sr = web.search("spl", { max_results: 10 });
        return {
          okBody: r.body,
          okTrunc: r.truncated,
          deniedDom: deniedDom,
          disallowedDom: disallowedDom,
          ssrfLoopback: ssrfLoopback,
          ssrfDns: ssrfDns,
          ssrfRedir: ssrfRedir,
          searchLen: len(sr)
        };
      }
    `;
    // Note: SPL v5 does not have ternary operator `?:`, remove unused tryFetch helper cleanly
    const cleanSrc = src.replace(/fn tryFetch[\s\S]*?fn main/, "fn main");

    const host = new HostRuntime({
      catalog,
      webDnsLookup: async (hostname) => {
        if (hostname === "example.com") return [{ address: "10.0.0.5", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
      webFetchFn: async (input) => {
        const u = String(input);
        if (u.includes("redir.docs.org")) {
          return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest/meta-data" } });
        }
        return new Response("0123456789ABCDEF_EXTRA_BYTES", {
          status: 200,
          headers: { "Content-Type": "text/plain", "X-Custom": "1" },
        });
      },
      webSearchProvider: async () => [
        { title: "A", url: "https://example.com/1", snippet: "s1" },
        { title: "B", url: "https://example.com/2", snippet: "s2" },
        { title: "C", url: "https://example.com/3", snippet: "s3" },
      ],
    });

    const trace = await runProgram({ source: cleanSrc, catalog, dispatcher: host });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      deniedDom: "POLICY_DENIED",
      disallowedDom: "POLICY_DENIED",
      okBody: "0123456789ABCDEF",
      okTrunc: true,
      searchLen: 2n,
      ssrfDns: "POLICY_DENIED",
      ssrfLoopback: "POLICY_DENIED",
      ssrfRedir: "POLICY_DENIED",
    });

    // Empty allowed_domains must block all fetch requests even when enabled = true
    const emptyAllowedCat = validateSignatureCatalog({
      web: { fetch: { enabled: true, allowed_domains: [] } },
    });
    let fetchCalled = false;
    const blockAllHost = new HostRuntime({
      catalog: emptyAllowedCat,
      webDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      webFetchFn: async () => {
        fetchCalled = true;
        return new Response("should not happen", { status: 200 });
      },
    });
    const blockedTrace = await runProgram({
      source: `
        fn main() -> string {
          try {
            let r = web.fetch("https://example.com");
            return r.body;
          } catch (e) {
            return e.code;
          }
        }
      `,
      catalog: emptyAllowedCat,
      dispatcher: blockAllHost,
    });
    assert.equal(blockedTrace.result.status, "ok");
    assert.equal(blockedTrace.result.value, "POLICY_DENIED");
    assert.equal(fetchCalled, false);
  });

  it("defaults HostRuntime web.search to OpenAI Responses web_search when openaiClient is provided", async () => {
    const catalog = validateSignatureCatalog({ web: { search: 2 } });
    let capturedReq: Record<string, unknown> | undefined;

    const mockClient: OpenAiClientLike = {
      responses: {
        async create(params) {
          capturedReq = params;
          return {
            id: "resp_ws_1",
            output_text: JSON.stringify({
              results: [
                { title: "One", url: "https://docs.example.com/1", snippet: "First" },
                { title: "Two", url: "https://docs.example.com/2", snippet: "Second" },
                { title: "Three", url: "https://docs.example.com/3", snippet: "Third" },
              ],
            }),
          };
        },
      },
      chat: { completions: { async create() { throw new Error("unused"); } } },
    };

    const host = new HostRuntime({ catalog, openaiClient: mockClient });
    const trace = await runProgram({
      source: `
        fn main() -> list<{ title: string, url: string, snippet: string }> {
          return web.search("spl language", { max_results: 5, domain: "docs.example.com" });
        }
      `,
      catalog,
      dispatcher: host,
    });

    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, [
      { snippet: "First", title: "One", url: "https://docs.example.com/1" },
      { snippet: "Second", title: "Two", url: "https://docs.example.com/2" },
    ]);
    assert.ok(capturedReq);
    assert.deepStrictEqual(capturedReq.tools, [{ type: "web_search" }]);
    assert.equal(capturedReq.store, false);
    assert.equal(capturedReq.max_output_tokens, 4096);
    assert.ok(String(capturedReq.input).includes("site:docs.example.com spl language"));

    // Truncated JSON from OpenAI web.search recovers complete result objects cleanly
    const truncatedClient: OpenAiClientLike = {
      responses: {
        async create() {
          return {
            id: "resp_ws_trunc",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output_text:
              '{"results":[{"title":"Headline A","url":"https://news.example.com/a","snippet":"Short A"},{"title":"Headline B","url":"https://news.example.com/b","snippet":"Unterminated...',
          };
        },
      },
      chat: { completions: { async create() { throw new Error("unused"); } } },
    };
    const truncHost = new HostRuntime({ catalog, openaiClient: truncatedClient });
    const truncTrace = await runProgram({
      source: `
        fn main() -> list<{ title: string, url: string, snippet: string }> {
          return web.search("today news", { max_results: 5 });
        }
      `,
      catalog,
      dispatcher: truncHost,
    });
    assert.equal(truncTrace.result.status, "ok");
    assert.deepStrictEqual(truncTrace.result.value, [
      { snippet: "Short A", title: "Headline A", url: "https://news.example.com/a" },
    ]);
  });

  it("runs shell.run via normal shell with safely quoted args, returning non-zero exit code & truncation", async () => {
    const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), "spl-shell-test-"));
    try {
      const catalog = makeFullCatalog();
      // Also test direct string shorthand shell command (e.g. `pwd`)
      catalog.shell_profiles.show_pwd = {
        command: "pwd",
        cwd_root: "ws",
        params_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
        env_allowlist: [],
        timeout_ms: 5000,
        max_stdout_bytes: 4096,
        max_stderr_bytes: 4096,
      };
      const src = `
        fn main() -> { code: int, out: string, trunc: bool, pwd_code: int, pwd_nonempty: bool } {
          let r = shell.run("node_echo", { msg: "safe; echo INJECTED && rm -rf /", code: 3 });
          let p = shell.run("show_pwd", {});
          return { code: r.exit_code, out: r.stdout, trunc: r.truncated, pwd_code: p.exit_code, pwd_nonempty: len(str.trim(p.stdout)) > 0 };
        }
      `;
      const host = new HostRuntime({ catalog, fsRootMounts: { ws: tmpWs } });
      const trace = await runProgram({ source: src, catalog, dispatcher: host });

      assert.equal(trace.result.status, "ok");
      const v = trace.result.value as { code: bigint; out: string; trunc: boolean; pwd_code: bigint; pwd_nonempty: boolean };
      assert.equal(v.code, 3n);
      assert.equal(v.trunc, true);
      assert.ok(v.out.includes('["safe; echo INJECTED'));
      assert.equal(v.pwd_code, 0n);
      assert.equal(v.pwd_nonempty, true);
    } finally {
      await fs.rm(tmpWs, { recursive: true, force: true });
    }
  });

  it("runs OpenAI model.decide (logprobs + min_confidence + scores), model.ask<T> (wrap/unwrap + schema rejection), JS & MCP tools", async () => {
    const catalog = makeFullCatalog();
    const seenParams: Record<string, unknown>[] = [];

    const mockClient: OpenAiClientLike = {
      responses: {
        async create(params) {
          seenParams.push(params);
          const inputArr = params.input as Array<{ content: string }>;
          const prompt = inputArr[inputArr.length - 1].content;
          if (prompt.includes("BAD_JSON")) {
            return { id: "resp_bad", output_text: '{"wrong_key": 123}' };
          }
          if (prompt.includes("NUMBERS")) {
            // Non-object schema list<int> is wrapped in { value: [...] }
            return { id: "resp_list", output_text: '{"value":[10,20,30]}' };
          }
          return { id: "resp_ok", output_text: "hello from responses" };
        },
      },
      chat: {
        completions: {
          async create(params) {
            seenParams.push(params);
            assert.equal("max_tokens" in params, false, "model.decide must use max_completion_tokens instead of deprecated max_tokens");
            assert.ok(typeof params.max_completion_tokens === "number" && params.max_completion_tokens >= 1);
            const msgs = params.messages as Array<{ content: string }>;
            const userMsg = msgs[msgs.length - 1].content;
            if (userMsg.includes("UNCERTAIN")) {
              return {
                id: "chat_unc",
                choices: [
                  {
                    message: { content: "A" },
                    logprobs: {
                      content: [
                        {
                          token: "A",
                          logprob: Math.log(0.55),
                          top_logprobs: [
                            { token: "A", logprob: Math.log(0.55) },
                            { token: "B", logprob: Math.log(0.45) },
                          ],
                        },
                      ],
                    },
                  },
                ],
              };
            }
            return {
              id: "chat_hi",
              choices: [
                {
                  message: { content: "B" },
                  logprobs: {
                    content: [
                      {
                        token: "B",
                        logprob: Math.log(0.9),
                        top_logprobs: [
                          { token: "B", logprob: Math.log(0.9) },
                          { token: "A", logprob: Math.log(0.1) },
                        ],
                      },
                    ],
                  },
                },
              ],
            };
          },
        },
      },
    };

    const src = `
      fn main() -> {
        d1: string,
        d2: string,
        nums: list<int>,
        badErr: string,
        jsOut: int,
        mcpTier: string
      } {
        let d1 = model.decide("cls", "CERTAIN", ["yes", "no"]);
        let d2 = model.decide("cls", "UNCERTAIN", ["yes", "no"], { min_confidence: 0.8 }) ?? "abstain";
        let nums = model.ask<list<int>>("default", "NUMBERS");
        let mut badErr = "none";
        try {
          let x = model.ask<{ ok: int }>("default", "BAD_JSON");
          badErr = \`\${x.ok}\`;
        } catch (err) {
          badErr = err.code;
        }
        let j = tool.double_it({ n: 21 });
        let m = mcp.crm.get_tier({ id: "u1" });
        return {
          d1: d1,
          d2: d2,
          nums: nums,
          badErr: badErr,
          jsOut: j.out,
          mcpTier: m.tier
        };
      }
    `;

    const host = new HostRuntime({
      catalog,
      openaiClient: mockClient,
      jsTools: {
        double_it: (args) => ({ out: (args.n as bigint) * 2n }),
      },
      mcpHandler: async (server, tool, args) => {
        assert.equal(server, "crm");
        assert.equal(tool, "get_tier");
        assert.equal(args.id, "u1");
        return { tier: "pro" };
      },
    });

    const trace = await runProgram({ source: src, catalog, dispatcher: host });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      badErr: "MODEL_SCHEMA_ERROR",
      d1: "no",
      d2: "abstain",
      jsOut: 42n,
      mcpTier: "pro",
      nums: [10n, 20n, 30n],
    });

    // Verify Decision API scores recorded in trace & sum to 1.0
    const decideRec = trace.effects[0];
    assert.equal(decideRec.kind, "model.decide");
    assert.equal(decideRec.outcome.status, "ok");
    const scores = decideRec.outcome.decision_scores!;
    assert.ok(Math.abs(scores.yes + scores.no - 1.0) < 1e-9);
    assert.ok(scores.no > 0.89);

    // Verify §11.1 explicit SDK parameters passed (never relying on defaults)
    assert.ok(seenParams.every((p) => p.store === false && p.temperature === 0));
  });

  it("executes §2 Lark CFG translator bounded compile-repair loop", async () => {
    const catalog = makeFullCatalog();
    let callNum = 0;

    const mockClient: OpenAiClientLike = {
      responses: {
        async create(params) {
          callNum++;
          // Verify catalog-specialized Lark CFG custom tool is explicitly passed
          const tools = params.tools as Array<{ type: string; format: { syntax: string; definition: string } }>;
          assert.equal(tools[0].type, "custom");
          assert.equal(tools[0].format.syntax, "lark");
          assert.ok(tools[0].format.definition.includes('"\\"default\\""'));
          assert.ok(tools[0].format.definition.includes('unary_expr: ("await" | "try" "?" | UNARY_OP) unary_expr'));
          const sysInput = params.input as Array<{ role: string; content: string }>;
          assert.ok(sysInput[0].content.includes("NEW-LARK-SPEC"));
          assert.ok(sysInput[0].content.includes("try? <expr>"));
          assert.ok(sysInput[0].content.includes("async fn"));
          assert.ok(sysInput[1].content.includes('"x":1'));

          if (callNum === 1) {
            // Syntactically valid NEW-LARK-SPEC module, but type error (Int + Float)
            return {
              output: [
                {
                  type: "custom_tool_call",
                  name: "emit_spl",
                  input: "module math_add; fn add_mixed() -> Float { return 1 + 2.5; }",
                },
              ],
            };
          }
          // Attempt 2: repaired after receiving formatted source-line + caret diagnostic
          const msgs = params.input as Array<{ content: string }>;
          assert.ok(msgs.some((m) => m.content.includes("Line 1:") && m.content.includes("[E_TYPE_MISMATCH]") && m.content.includes("^")));
          return {
            output: [
              {
                type: "custom_tool_call",
                name: "emit_spl",
                input: "module math_add; fn add_mixed() -> Float { return (1 as Float) + 2.5; }",
              },
            ],
          };
        },
      },
      chat: { completions: { async create() { throw new Error("unused"); } } },
    };

    const res = await translateProseToSpl({
      prose: "Add 1 and 2.5 and return a float",
      catalog,
      client: mockClient,
      model: "gpt-4.1",
      inputs: { x: 1 },
      maxAttempts: 3,
    });

    assert.equal(res.attempts, 2);
    assert.equal(res.diagnosticsHistory.length, 1);
    assert.equal(res.diagnosticsHistory[0][0].code, "E_TYPE_MISMATCH");

    // Verify formatDiagnosticsForRepair renders line/col, source line, caret, and targeted hint
    const unusedSrc = "fn main() -> list<int> {\n  let mut xs = list<int>();\n  list.push(xs, 1);\n  return xs;\n}";
    let formattedRepair = "";
    try {
      checkSource(unusedSrc, catalog);
    } catch (e: unknown) {
      formattedRepair = formatDiagnosticsForRepair((e as { diagnostics: Parameters<typeof formatDiagnosticsForRepair>[0] }).diagnostics, unusedSrc);
    }
    assert.ok(formattedRepair.includes("Line 3:3 [E_UNUSED_RESULT]:"));
    assert.ok(formattedRepair.includes("  3 |   list.push(xs, 1);"));
    assert.ok(formattedRepair.includes("    |   ^"));
    assert.ok(formattedRepair.includes("Hint: Values are immutable"));

    const trace = await runProgram({
      checked: res.checked.checked,
      sourceSha256: res.checked.sha256,
      catalog,
      entryFn: "add_mixed",
    });
    assert.equal(trace.result.status, "ok");
    assert.equal(trace.result.value, 3.5);
  });

  it("streams custom_tool_call_input deltas and pretty-prints ANSI-colored SPL via StreamingSplPrinter", async () => {
    const catalog = makeFullCatalog();
    const chunks = [
      'input x: int; fn main() -> string {',
      ' let v = model.decide("cls", "Go?", ["yes", "no"]);',
      ' return v; }',
    ];
    const mockStreamClient: OpenAiClientLike = {
      responses: {
        async create(params) {
          assert.equal(params.stream, true);
          return (async function* () {
            for (const c of chunks) {
              yield { type: "response.custom_tool_call_input.delta", delta: c };
            }
            yield { type: "response.custom_tool_call_input.done", input: chunks.join("") };
          })();
        },
      },
      chat: { completions: { async create() { throw new Error("unused"); } } },
    };

    const rendered: string[] = [];
    const printer = new StreamingSplPrinter((s) => rendered.push(s), {
      useColor: true,
      isTty: false,
      title: "SPL v5 · stream test",
    });

    const receivedDeltas: string[] = [];
    const res = await translateProseToSpl({
      prose: "Decide yes or no",
      catalog,
      client: mockStreamClient,
      model: "gpt-6-luna",
      stream: true,
      onCodeDelta: (d) => {
        receivedDeltas.push(d);
        printer.push(d);
      },
    });
    printer.finish();

    assert.equal(receivedDeltas.length, 3);
    assert.equal(res.attempts, 1);
    const out = rendered.join("");
    assert.ok(out.includes("┌─ SPL v5 · stream test"));
    assert.ok(out.includes("└"));
    assert.ok(out.includes("\x1b[1;36mmodel.decide\x1b[0m")); // bold cyan leaf effect
    assert.ok(out.includes("\x1b[1;35mfn\x1b[0m")); // bold magenta keyword
    assert.ok(out.includes("\x1b[32m\"cls\"\x1b[0m")); // green string
    // Compact single-line input was broken into multiple indented lines
    assert.ok(out.split("\n").length >= 6);

    // Regression: TTY line wrapping on lines wider than terminal columns must NEVER duplicate lines
    const ttyChunks: string[] = [];
    const ttyPrinter = new StreamingSplPrinter((s) => ttyChunks.push(s), {
      useColor: false,
      isTty: true,
      columns: 60,
      title: "wrap-test",
    });
    const longLine =
      'let msg = `This is a very long template string exceeding sixty columns so it wraps across multiple rows: ${x}`;';
    for (let i = 0; i < longLine.length; i += 6) {
      ttyPrinter.push(longLine.slice(i, i + 6));
    }
    ttyPrinter.finish();

    // Simulate a terminal interpreting \r\x1b[2K (only clears current physical row)
    let rawTty = ttyChunks.join("");
    const clearMatches = rawTty.match(/\r\x1b\[2K/g) ?? [];
    // Once wrapped past column 60, no more \r\x1b[2K may be emitted for the rest of that line!
    // Total chars before col 60 (~52 chars / 6 = ~8 repaints max), never one per 6-char chunk for the full 112 chars
    assert.ok(clearMatches.length <= 10, `Expected <= 10 single-row repaints before wrap, got ${clearMatches.length}`);
    // Verify the final substring after the last clear contains the complete longLine exactly once
    const afterLastClear = rawTty.slice(rawTty.lastIndexOf("\r\x1b[2K") + 5);
    const occurrences = afterLastClear.split("exceeding sixty columns").length - 1;
    assert.equal(occurrences, 1);
  });

  it("connects to real external stdio MCP and HTTP server MCP via McpClientManager", async () => {
    // 1. Real external stdio MCP server process (JSON-RPC 2.0 over stdin/stdout)
    const stdioServerScript = `
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');
        } else if (msg.method === 'tools/call' && msg.params.name === 'add') {
          const sum = Number(msg.params.arguments.a) + Number(msg.params.arguments.b);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ sum }) }] } }) + '\\n');
        }
      });
    `;

    // 2. Real local Streamable HTTP MCP server
    const httpServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const msg = JSON.parse(body);
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Mcp-Session-Id", "sess_test_1");
        if (msg.method === "initialize") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } }));
        } else if (msg.method === "notifications/initialized") {
          res.statusCode = 202;
          res.end();
        } else if (msg.method === "tools/call" && msg.params.name === "get_tier") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { structuredContent: { tier: "enterprise" } },
            })
          );
        } else {
          res.statusCode = 404;
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address() as { port: number };
    const httpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    const catalog = validateSignatureCatalog({
      mcp: {
        calc: {
          add: {
            args: { a: "int", b: "int" },
            returns: { sum: "int" },
          },
        },
        crm: {
          get_tier: {
            args: { id: "string" },
            returns: { tier: '"free" | "pro" | "enterprise"' },
          },
        },
      },
    });

    const manager = McpClientManager.fromConfigFileObject({
      mcpServers: {
        calc: { command: process.execPath, args: ["-e", stdioServerScript] },
        crm: { url: httpUrl },
      },
    });

    try {
      const src = `
        fn main() -> { sum: int, tier: string } {
          let c = mcp.calc.add({ a: 20, b: 22 });
          let t = mcp.crm.get_tier({ id: "u_99" });
          return { sum: c.sum, tier: t.tier };
        }
      `;
      const host = new HostRuntime({ catalog, mcpHandler: manager.asHandler() });
      const trace = await runProgram({ source: src, catalog, dispatcher: host });

      assert.equal(trace.result.status, "ok");
      assert.deepStrictEqual(trace.result.value, { sum: 42n, tier: "enterprise" });
    } finally {
      await manager.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("opens interactive function menu in CLI runner and accepts JSON and @file plain-text/JSON arguments", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "spl-cli-mod-test-"));
    try {
      const modPath = path.join(tmpDir, "demo.spl");
      const tomlPath = path.join(tmpDir, "catalog.toml");
      const textFile = path.join(tmpDir, "note.txt");
      const jsonFile = path.join(tmpDir, "meta.json");

      await fs.writeFile(
        modPath,
        `module demo_tools;

type Meta = { tag: string, weights: list<int> };

fn add_nums(a: int, b: int) -> int {
  return a + b;
}

fn format_report(body: string, meta: Meta) -> { tag: string, total: int, body_len: int, body: string } {
  let mut total = 0;
  for (w in meta.weights) {
    total = total + w;
  }
  return { tag: meta.tag, total, body_len: len(body), body };
}
`,
        "utf8"
      );
      await fs.writeFile(
        tomlPath,
        `[workflow]
output = "demo.spl"
prompt = "Demo module"

[workflow.inputs]
a = 10
b = 5
`,
        "utf8"
      );
      await fs.writeFile(textFile, "Line 1\nLine 2 with \"quotes\"", "utf8");
      await fs.writeFile(jsonFile, JSON.stringify({ tag: "urgent", weights: [3, 4, 5] }), "utf8");

      const cliPath = path.resolve("dist/src/cli.js");
      const runCli = (args: string[], stdinText?: string) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [cliPath, ...args], {
            cwd: tmpDir,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
          child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
          if (stdinText !== undefined) {
            child.stdin.write(stdinText, "utf8");
          }
          child.stdin.end();
        });

      // 1. Interactive menu given `<module.spl> <catalog.toml>`: pick #2 (`format_report`), pass `@note.txt` (plain text) & inline JSON
      const res1 = await runCli(
        ["run", "demo.spl", "catalog.toml", "--result-only"],
        `2\n@note.txt\n{"tag":"inline","weights":[10,20]}\n`
      );
      assert.equal(res1.code, 0, `stderr: ${res1.stderr}`);
      assert.ok(res1.stderr.includes("Module demo_tools"));
      assert.ok(res1.stderr.includes("1. add_nums(a: int, b: int) -> int"));
      assert.ok(res1.stderr.includes("2. format_report("));
      const parsed1 = JSON.parse(res1.stdout.trim()) as { status: string; value: Record<string, unknown> };
      assert.equal(parsed1.status, "ok");
      assert.deepStrictEqual(parsed1.value, {
        body: 'Line 1\nLine 2 with "quotes"',
        body_len: 27,
        tag: "inline",
        total: 30,
      });

      // 2. Interactive menu selecting function by name with `@meta.json` for structured record arg
      const res2 = await runCli(
        ["run", "demo.spl", "catalog.toml", "--result-only"],
        `format_report\nHello plain text\n@meta.json\n`
      );
      assert.equal(res2.code, 0, `stderr: ${res2.stderr}`);
      const parsed2 = JSON.parse(res2.stdout.trim()) as { status: string; value: Record<string, unknown> };
      assert.equal(parsed2.status, "ok");
      assert.deepStrictEqual(parsed2.value, {
        body: "Hello plain text",
        body_len: 16,
        tag: "urgent",
        total: 12,
      });

      // 3. Interactive menu picking #1 (`add_nums`) and pressing Enter twice to accept TOML [workflow.inputs] defaults (10, 5)
      const res3 = await runCli(["run", "demo.spl", "catalog.toml", "--result-only"], `1\n\n\n`);
      assert.equal(res3.code, 0, `stderr: ${res3.stderr}`);
      const parsed3 = JSON.parse(res3.stdout.trim()) as { status: string; value: number };
      assert.equal(parsed3.status, "ok");
      assert.equal(parsed3.value, 15);

      // 4. Non-interactive `--fn` with `--arg` supporting `@file`
      const res4 = await runCli([
        "run",
        "demo.spl",
        "catalog.toml",
        "--fn",
        "format_report",
        "--arg",
        "body=@note.txt",
        "--arg",
        "meta=@meta.json",
        "--result-only",
      ]);
      assert.equal(res4.code, 0, `stderr: ${res4.stderr}`);
      const parsed4 = JSON.parse(res4.stdout.trim()) as { status: string; value: Record<string, unknown> };
      assert.equal(parsed4.status, "ok");
      assert.deepStrictEqual(parsed4.value, {
        body: 'Line 1\nLine 2 with "quotes"',
        body_len: 27,
        tag: "urgent",
        total: 12,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
