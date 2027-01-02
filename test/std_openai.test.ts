import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { auditLinkedPackage } from "../src/audit.js";
import { compileAndLoadPackage, compileAndLoadPackageWasm, linkAndCheckPackage } from "../src/linker.js";

const STD_OPENAI_DIR = path.resolve("std/openai");

test("AI1: std/openai audits only env + net effects and passes embedded tests on JS & WasmGC", async () => {
  const linked = await linkAndCheckPackage(STD_OPENAI_DIR);
  const audit = auditLinkedPackage(linked);
  assert.deepEqual(audit.allEffects, ["env", "net"]);

  const jsPkg = await compileAndLoadPackage(STD_OPENAI_DIR);
  const jsRoot = jsPkg.tests.filter((t) => t.isRootPkg);
  assert.equal(jsRoot.length, 3);
  for (const t of jsRoot) {
    await t.run();
  }

  const wasmPkg = await compileAndLoadPackageWasm(STD_OPENAI_DIR);
  const wasmRoot = wasmPkg.tests.filter((t) => t.isRootPkg);
  assert.equal(wasmRoot.length, 3);
  for (const t of wasmRoot) {
    await t.run();
  }
});

const CONSUMER_OPENAI_STRESS = `
module openai_stress;

import openai;
import openai::types::{OpenAiError};
import openai::chat::{ToolCall, ToolChoice};
import openapi::codec_helper;
import yaml;
import yaml::types::{YamlValue};

pub struct Report {
  title: string,
  rating: number,
  summary: Option[string],
}

pub struct CalcArgs {
  op: string,
  a: number,
  b: number,
}

fn ok_or_panic[T](r: Result[T, OpenAiError]) -> T {
  match r {
    Ok(v) => v,
    Err(e) => panic(\`OpenAiError[\${e.code}] (status=\${e.status.to[string]()}): \${e.message}\`),
  }
}

fn expect_err_code[T](r: Result[T, OpenAiError], code: string) {
  match r {
    Ok(_) => panic(\`Expected error '\${code}', got Ok\`),
    Err(e) => assert_eq(e.code, code),
  }
}

test "AI2: client_from_env, keyless local base_url, org/project & extra headers" {
  with_effects {
    env: { get: (_k: string) => None }
  } {
    expect_err_code(openai::client_from_env(), "MissingApiKey");
  }

  with_effects {
    env: {
      get: (k: string) => {
        if k == "OPENAI_API_KEY" { Some("sk-live") }
        else if k == "OPENAI_BASE_URL" { Some("https://gw.example/v1/") }
        else if k == "OPENAI_ORG_ID" { Some("org_1") }
        else if k == "OPENAI_PROJECT_ID" { Some("proj_2") }
        else { None }
      }
    }
  } {
    let c = ok_or_panic(openai::client_from_env());
    assert_eq(c.base_url, "https://gw.example/v1");
    assert_eq(c.organization, Some("org_1"));
    assert_eq(c.project, Some("proj_2"));
  }

  // Keyless local Ollama-compatible server omits Authorization header and includes extra_headers
  let local = openai::client_with_base_url("http://localhost:11434/v1/", "");
  local.extra_headers.set("X-Trace", "t-42");
  with_effects {
    net: {
      request: (r) => {
        assert_eq(r.url, "http://localhost:11434/v1/models");
        let saw_auth = false;
        let saw_trace = false;
        for h in r.headers {
          if h.name == "Authorization" { saw_auth = true; }
          if (h.name == "X-Trace") and (h.value == "t-42") { saw_trace = true; }
        }
        assert_eq(saw_auth, false);
        assert_eq(saw_trace, true);
        Ok({ status: 200, body: "{\\"data\\":[]}", headers: [] })
      }
    }
  } {
    let ms = ok_or_panic(openai::models_list(local));
    assert_eq(ms.len(), 0);
  }
}

test "AI3: Chat Completions multimodal parts, strict Structured Outputs (struct + non-object root wrap), refusal & truncation" {
  let c = openai::client_new("sk-test");

  // Multimodal user message + strict Report struct
  let mm = openai::msg_user_parts([
    openai::part_text("Describe this chart"),
    openai::part_image_url("https://img.test/chart.png", Some("high")),
  ]);
  let req = openai::chat_request("gpt-4o", [openai::msg_developer("Be concise"), mm]);

  with_effects {
    net: {
      request: (r: { readonly body: Option[string], .. }) => {
        let body_s = match r.body { Some(b) => b, None => "" };
        assert_eq(body_s.contains("image_url"), true);
        assert_eq(body_s.contains("\\"strict\\":true"), true);
        assert_eq(body_s.contains("\\"additionalProperties\\":false"), true);
        // Option field encoded via anyOf [string, null], NOT OpenAPI nullable:true
        assert_eq(body_s.contains("\\"nullable\\""), false);
        assert_eq(body_s.contains("\\"type\\":\\"null\\""), true);
        Ok({
          status: 200,
          body: "{\\"id\\":\\"chat-1\\",\\"model\\":\\"gpt-4o\\",\\"created\\":100,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":\\"{\\\\\\"title\\\\\\":\\\\\\"Q4\\\\\\",\\\\\\"rating\\\\\\":5,\\\\\\"summary\\\\\\":\\\\\\"Strong\\\\\\"}\\"},\\"finish_reason\\":\\"stop\\"}],\\"usage\\":{\\"prompt_tokens\\":12,\\"completion_tokens\\":9,\\"total_tokens\\":21}}",
          headers: [],
        })
      }
    }
  } {
    let res = ok_or_panic(openai::chat_as[Report](c, req, "Report"));
    assert_eq(res.data.title, "Q4");
    assert_eq(res.data.rating, 5);
    assert_eq(res.data.summary, Some("Strong"));
  }

  // Transparent non-object root wrapping for Array[string]
  let arr_req = openai::chat_request("gpt-4o-mini", [openai::msg_user("List 2 tags")]);
  with_effects {
    net: {
      request: (r: { readonly body: Option[string], .. }) => {
        let body_s = match r.body { Some(b) => b, None => "" };
        assert_eq(body_s.contains("\\"value\\""), true);
        Ok({
          status: 200,
          body: "{\\"id\\":\\"chat-2\\",\\"model\\":\\"gpt-4o-mini\\",\\"created\\":101,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":\\"{\\\\\\"value\\\\\\":[\\\\\\"spl\\\\\\",\\\\\\"wasm\\\\\\"]}\\"},\\"finish_reason\\":\\"stop\\"}]}",
          headers: [],
        })
      }
    }
  } {
    let res = ok_or_panic(openai::chat_as[Array[string]](c, arr_req, "TagList"));
    assert_eq(res.data, ["spl", "wasm"]);
  }

  // Model refusal -> ModelRefusal error
  with_effects {
    net: {
      request: (_r) => Ok({
        status: 200,
        body: "{\\"id\\":\\"chat-3\\",\\"model\\":\\"gpt-4o\\",\\"created\\":102,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":null,\\"refusal\\":\\"I cannot assist with that.\\"},\\"finish_reason\\":\\"stop\\"}]}",
        headers: [],
      })
    }
  } {
    expect_err_code(openai::chat_as[Report](c, arr_req, "Report"), "ModelRefusal");
  }

  // Truncated output (finish_reason=length) -> OutputTruncated
  with_effects {
    net: {
      request: (_r) => Ok({
        status: 200,
        body: "{\\"id\\":\\"chat-4\\",\\"model\\":\\"gpt-4o\\",\\"created\\":103,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":\\"{\\\\\\"title\\\\\\":\\\\\\"cut\\"},\\"finish_reason\\":\\"length\\"}]}",
        headers: [],
      })
    }
  } {
    expect_err_code(openai::chat_as[Report](c, arr_req, "Report"), "OutputTruncated");
  }
}

test "AI4: typed tool_for[CalcArgs], parse_tool_args, multi-tool run_chat_tools loop, and max_rounds guard" {
  let c = openai::client_new("sk-test");
  let req = openai::chat_request("gpt-4o", [openai::msg_user("Compute 3+4 and 5*6")]);
  req.tools = [openai::tool_for[CalcArgs]("calc", "Arithmetic calculator")];
  req.tool_choice = Some(ToolChoice::Auto);

  let step = 0;
  with_effects {
    net: {
      request: (_r) => {
        step = step + 1;
        if step == 1 {
          Ok({
            status: 200,
            body: "{\\"id\\":\\"t1\\",\\"model\\":\\"gpt-4o\\",\\"created\\":1,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":null,\\"tool_calls\\":[{\\"id\\":\\"tc1\\",\\"type\\":\\"function\\",\\"function\\":{\\"name\\":\\"calc\\",\\"arguments\\":\\"{\\\\\\"op\\\\\\":\\\\\\"add\\\\\\",\\\\\\"a\\\\\\":3,\\\\\\"b\\\\\\":4}\\"}},{\\"id\\":\\"tc2\\",\\"type\\":\\"function\\",\\"function\\":{\\"name\\":\\"calc\\",\\"arguments\\":\\"{\\\\\\"op\\\\\\":\\\\\\"mul\\\\\\",\\\\\\"a\\\\\\":5,\\\\\\"b\\\\\\":6}\\"}}]},\\"finish_reason\\":\\"tool_calls\\"}]}",
            headers: [],
          })
        } else {
          Ok({
            status: 200,
            body: "{\\"id\\":\\"t2\\",\\"model\\":\\"gpt-4o\\",\\"created\\":2,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":\\"Results: 7 and 30\\"},\\"finish_reason\\":\\"stop\\"}]}",
            headers: [],
          })
        }
      }
    }
  } {
    let seen_sum = 0;
    let resp = ok_or_panic(openai::run_chat_tools(c, req, 3, (tc: ToolCall) => {
      match openai::parse_tool_args[CalcArgs](tc) {
        Ok(args) => {
          let ans = if args.op == "add" { args.a + args.b } else { args.a * args.b };
          seen_sum = seen_sum + ans;
          Ok(ans.to[string]())
        },
        Err(e) => Err(e.message),
      }
    }));
    assert_eq(seen_sum, 37);
    match resp.choices[0] {
      Some(ch) => assert_eq(openai::message_text(ch.message), "Results: 7 and 30"),
      None => panic("missing final choice"),
    }
  }

  // Max rounds exceeded when model always asks for tools
  with_effects {
    net: {
      request: (_r) => Ok({
        status: 200,
        body: "{\\"id\\":\\"loop\\",\\"model\\":\\"gpt-4o\\",\\"created\\":1,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":null,\\"tool_calls\\":[{\\"id\\":\\"tc\\",\\"type\\":\\"function\\",\\"function\\":{\\"name\\":\\"calc\\",\\"arguments\\":\\"{\\\\\\"op\\\\\\":\\\\\\"add\\\\\\",\\\\\\"a\\\\\\":1,\\\\\\"b\\\\\\":1}\\"}}]},\\"finish_reason\\":\\"tool_calls\\"}]}",
        headers: [],
      })
    }
  } {
    expect_err_code(openai::run_chat_tools(c, req, 2, (_tc: ToolCall) => Ok("2")), "MaxToolRoundsExceeded");
  }
}

test "AI5: Responses API (/v1/responses) text, function_call decoding, respond_as[T], and refusal" {
  let c = openai::client_new("sk-test");
  let req = openai::responses_request("gpt-4.1", "Summarize release");
  req.instructions = Some("Respond concisely");
  req.previous_response_id = Some("resp_prev");
  req.metadata.set("env", "test");

  with_effects {
    net: {
      request: (r: { readonly url: string, readonly body: Option[string], .. }) => {
        assert_eq(r.url, "https://api.openai.com/v1/responses");
        let b = match r.body { Some(s) => s, None => "" };
        assert_eq(b.contains("previous_response_id"), true);
        Ok({
          status: 200,
          body: "{\\"id\\":\\"resp_1\\",\\"model\\":\\"gpt-4.1\\",\\"status\\":\\"completed\\",\\"output\\":[{\\"type\\":\\"message\\",\\"content\\":[{\\"type\\":\\"output_text\\",\\"text\\":\\"{\\\\\\"title\\\\\\":\\\\\\"v6\\\\\\",\\\\\\"rating\\\\\\":10,\\\\\\"summary\\\\\\":null}\\"}]},{\\"type\\":\\"function_call\\",\\"id\\":\\"fc_1\\",\\"call_id\\":\\"call_9\\",\\"name\\":\\"ping\\",\\"arguments\\":\\"{}\\"}],\\"usage\\":{\\"input_tokens\\":5,\\"output_tokens\\":7,\\"total_tokens\\":12}}",
          headers: [],
        })
      }
    }
  } {
    let raw = ok_or_panic(openai::responses_create(c, req));
    assert_eq(raw.id, "resp_1");
    assert_eq(raw.tool_calls.len(), 1);
    let typed = ok_or_panic(openai::respond_as[Report](c, req, "Report"));
    assert_eq(typed.data.title, "v6");
    assert_eq(typed.data.rating, 10);
    assert_eq(typed.data.summary.is_none(), true);
  }

  // Non-object root wrapping on respond_as[Array[number]]
  with_effects {
    net: {
      request: (_r) => Ok({
        status: 200,
        body: "{\\"id\\":\\"resp_2\\",\\"model\\":\\"gpt-4.1\\",\\"status\\":\\"completed\\",\\"output\\":[{\\"type\\":\\"message\\",\\"content\\":[{\\"type\\":\\"output_text\\",\\"text\\":\\"{\\\\\\"value\\\\\\":[1,2,3]}\\"}]}]}",
        headers: [],
      })
    }
  } {
    let nums = ok_or_panic(openai::respond_as[Array[number]](c, req, "Nums"));
    assert_eq(nums.data, [1, 2, 3]);
  }

  // Refusal part in Responses API
  with_effects {
    net: {
      request: (_r) => Ok({
        status: 200,
        body: "{\\"id\\":\\"resp_3\\",\\"model\\":\\"gpt-4.1\\",\\"status\\":\\"completed\\",\\"output\\":[{\\"type\\":\\"message\\",\\"content\\":[{\\"type\\":\\"refusal\\",\\"refusal\\":\\"Policy refusal\\"}]}]}",
        headers: [],
      })
    }
  } {
    expect_err_code(openai::respond_as[Report](c, req, "Report"), "ModelRefusal");
  }
}

test "AI6: Embeddings, Models, and Moderations endpoints" {
  let c = openai::client_new("sk-test");

  // Embeddings
  let emb_req = openai::embedding_request("text-embedding-3-small", ["hello", "world"]);
  emb_req.dimensions = Some(2);
  with_effects {
    net: {
      request: (r) => {
        assert_eq(r.url, "https://api.openai.com/v1/embeddings");
        Ok({
          status: 200,
          body: "{\\"model\\":\\"text-embedding-3-small\\",\\"data\\":[{\\"index\\":0,\\"embedding\\":[0.1,0.2]},{\\"index\\":1,\\"embedding\\":[0.3,0.4]}],\\"usage\\":{\\"prompt_tokens\\":4,\\"total_tokens\\":4}}",
          headers: [],
        })
      }
    }
  } {
    let er = ok_or_panic(openai::embeddings_create(c, emb_req));
    assert_eq(er.data.len(), 2);
    match er.data[1] {
      Some(item) => assert_eq(item.embedding, [0.3, 0.4]),
      None => panic("missing emb 1"),
    }
  }

  // Models get (URL-encoded)
  with_effects {
    net: {
      request: (r) => {
        assert_eq(r.url, "https://api.openai.com/v1/models/ft%3Agpt-4o%3Aorg");
        Ok({
          status: 200,
          body: "{\\"id\\":\\"ft:gpt-4o:org\\",\\"created\\":1700,\\"owned_by\\":\\"org\\"}",
          headers: [],
        })
      }
    }
  } {
    let mi = ok_or_panic(openai::models_get(c, "ft:gpt-4o:org"));
    assert_eq(mi.id, "ft:gpt-4o:org");
    assert_eq(mi.owned_by, "org");
  }

  // Moderations
  let mod_req = openai::moderation_request(["hello friend"]);
  with_effects {
    net: {
      request: (r) => {
        assert_eq(r.url, "https://api.openai.com/v1/moderations");
        Ok({
          status: 200,
          body: "{\\"id\\":\\"modr-1\\",\\"model\\":\\"omni-moderation-latest\\",\\"results\\":[{\\"flagged\\":false,\\"categories\\":{\\"violence\\":false},\\"category_scores\\":{\\"violence\\":0.001}}]}",
          headers: [],
        })
      }
    }
  } {
    let mr = ok_or_panic(openai::moderations_create(c, mod_req));
    assert_eq(mr.results.len(), 1);
    match mr.results[0] {
      Some(it) => {
        assert_eq(it.flagged, false);
        assert_eq(it.categories.get("violence"), Some(false));
        assert_eq(it.category_scores.get("violence"), Some(0.001));
      },
      None => panic("missing moderation item"),
    }
  }
}

test "AI7-AI8: OpenAiError parsing (x-request-id, retry-after), bounded retries on 429/503, and SSE parser" {
  // Non-retryable 401 fails immediately without retrying
  let c = openai::client_new("sk-bad");
  c.max_retries = 3;
  let attempts = 0;
  with_effects {
    net: {
      request: (_r) => {
        attempts = attempts + 1;
        Ok({
          status: 401,
          body: "{\\"error\\":{\\"message\\":\\"Invalid API key\\",\\"type\\":\\"invalid_request_error\\",\\"param\\":null,\\"code\\":\\"invalid_api_key\\"}}",
          headers: [{ name: "X-Request-Id", value: "req_401" }],
        })
      }
    }
  } {
    match openai::chat_text(c, "gpt-4o", "hi") {
      Ok(_) => panic("expected 401"),
      Err(e) => {
        assert_eq(e.status, 401);
        assert_eq(e.code, "invalid_api_key");
        assert_eq(e.request_id, Some("req_401"));
        assert_eq(e.retryable, false);
      },
    }
  }
  assert_eq(attempts, 1);

  // Retryable 429 -> 503 -> 200 succeeds on attempt 3 with max_retries = 2!
  let c_retry = openai::client_new("sk-ok");
  c_retry.max_retries = 2;
  let tries = 0;
  with_effects {
    net: {
      request: (_r) => {
        tries = tries + 1;
        if tries == 1 {
          Ok({
            status: 429,
            body: "{\\"error\\":{\\"message\\":\\"Rate limited\\",\\"type\\":\\"rate_limit_error\\",\\"code\\":\\"rate_limit_exceeded\\"}}",
            headers: [{ name: "Retry-After", value: "2" }, { name: "x-request-id", value: "req_rl" }],
          })
        } else if tries == 2 {
          Ok({ status: 503, body: "Service Unavailable", headers: [] })
        } else {
          Ok({
            status: 200,
            body: "{\\"id\\":\\"ok\\",\\"model\\":\\"gpt-4o\\",\\"created\\":1,\\"choices\\":[{\\"index\\":0,\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":\\"recovered\\"},\\"finish_reason\\":\\"stop\\"}]}",
            headers: [],
          })
        }
      }
    }
  } {
    assert_eq(ok_or_panic(openai::chat_text(c_retry, "gpt-4o", "hi")), "recovered");
  }
  assert_eq(tries, 3);

  // Rate limit with max_retries = 0 exposes retry_after_secs & retryable=true
  let c_no = openai::client_new("sk-ok");
  with_effects {
    net: {
      request: (_r) => Ok({
        status: 429,
        body: "{\\"error\\":{\\"message\\":\\"Slow down\\",\\"type\\":\\"rate_limit_error\\",\\"code\\":\\"rate_limit_exceeded\\"}}",
        headers: [{ name: "Retry-After", value: "5" }, { name: "x-request-id", value: "req_5" }],
      })
    }
  } {
    match openai::chat_text(c_no, "gpt-4o", "hi") {
      Ok(_) => panic("expected 429"),
      Err(e) => {
        assert_eq(e.status, 429);
        assert_eq(e.retryable, true);
        assert_eq(e.retry_after_secs, Some(5));
        assert_eq(e.request_id, Some("req_5"));
      },
    }
  }

  // SSE multi-line data + CRLF + comments + [DONE]
  let sse_txt = ": ping\\r\\nid: 1\\r\\nevent: chunk\\r\\ndata: line1\\r\\ndata: line2\\r\\n\\r\\ndata: [DONE]\\r\\n\\r\\n";
  let evs = openai::parse_sse(sse_txt);
  assert_eq(evs.len(), 2);
  match evs[0] {
    Some(e0) => {
      assert_eq(e0.id, Some("1"));
      assert_eq(e0.event, Some("chunk"));
      assert_eq(e0.data, "line1\\nline2");
      assert_eq(e0.done, false);
    },
    None => panic("missing e0"),
  }
  match evs[1] {
    Some(e1) => assert_eq(e1.done, true),
    None => panic("missing e1"),
  }
}
`;

test("AI2-AI8: comprehensive OpenAI SDK consumer stress suite passes on both ESM JS and native WasmGC", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-openai-stress-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    const openaiPathToml = STD_OPENAI_DIR.replace(/\\/g, "/");
    const yamlPathToml = path.resolve("std/yaml").replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]\nname = "openai_stress"\nversion = "0.1.0"\nkind = "lib"\nentry = "src/lib.spl"\n\n[dependencies]\nopenai = { path = "${openaiPathToml}" }\nyaml = { path = "${yamlPathToml}" }\n`,
      "utf8"
    );
    // Clean unused import in consumer source
    fs.writeFileSync(
      path.join(tmpDir, "src", "lib.spl"),
      CONSUMER_OPENAI_STRESS.replace("import openapi::codec_helper;\n", ""),
      "utf8"
    );

    const jsPkg = await compileAndLoadPackage(tmpDir);
    const jsRoot = jsPkg.tests.filter((t) => t.isRootPkg);
    assert.equal(jsRoot.length, 6);
    for (const t of jsRoot) {
      await t.run();
    }

    const wasmPkg = await compileAndLoadPackageWasm(tmpDir);
    const wasmRoot = wasmPkg.tests.filter((t) => t.isRootPkg);
    assert.equal(wasmRoot.length, 6);
    for (const t of wasmRoot) {
      await t.run();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
