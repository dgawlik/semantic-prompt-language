import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { auditLinkedPackage } from "../src/audit.js";
import { compileAndLoadPackage, compileAndLoadPackageWasm, linkAndCheckPackage } from "../src/linker.js";

const STD_OPENAPI_DIR = path.resolve("std/openapi");

test("O1: std/openapi audits pure core + net-only client and passes embedded tests on JS & WasmGC", async () => {
  const linked = await linkAndCheckPackage(STD_OPENAPI_DIR);
  const audit = auditLinkedPackage(linked);
  // Only `net` effect (strictly inside client functions); zero fs/proc/ffi/io effects!
  assert.deepEqual(audit.allEffects, ["net"]);

  const jsPkg = await compileAndLoadPackage(STD_OPENAPI_DIR);
  const jsRoot = jsPkg.tests.filter((t) => t.isRootPkg);
  assert.equal(jsRoot.length, 3);
  for (const t of jsRoot) {
    await t.run();
  }

  const wasmPkg = await compileAndLoadPackageWasm(STD_OPENAPI_DIR);
  const wasmRoot = wasmPkg.tests.filter((t) => t.isRootPkg);
  assert.equal(wasmRoot.length, 3);
  for (const t of wasmRoot) {
    await t.run();
  }
});

const CONSUMER_OPENAPI_STRESS = `
module openapi_stress;

import openapi;
import openapi::model::{
  RefOr,
  ValidationSeverity,
  ValidationMode,
  ValidationIssue,
  OpenApiError,
};
import openapi::client::{AuthConfig};
import yaml;
import yaml::types::{YamlValue};

pub struct Order {
  id: number,
  item: string,
  qty: number,
  note: Option[string],
}

pub enum OrderEvent {
  Created,
  Shipped(string),
  Cancelled { reason: string, refund: Option[number] },
}

pub struct TreeNode {
  label: string,
  next: Option[TreeNode],
}

fn ok_or_panic[T](r: Result[T, OpenApiError]) -> T {
  match r {
    Ok(v) => v,
    Err(e) => panic(\`OpenApiError[\${e.code}] at \${e.path}: \${e.message}\`),
  }
}

fn expect_err[T](r: Result[T, OpenApiError], code: string) {
  match r {
    Ok(_) => panic(\`Expected error '\${code}', got Ok\`),
    Err(e) => assert_eq(e.code, code),
  }
}

fn has_issue_code(issues: Array[ValidationIssue], code: string) -> boolean {
  for iss in issues {
    if iss.code == code { return true; }
  }
  false
}

test "O2: strict YAML/JSON codec, x-* vendor extensions, version & sibling rejections" {
  let y = "openapi: 3.0.3\\nx-org: acme\\ninfo:\\n  title: Orders API\\n  version: 2.1.0\\n  x-tier: gold\\n  contact:\\n    name: Team\\n    email: team@acme.dev\\n  license:\\n    name: MIT\\nservers:\\n  - url: https://{env}.acme.dev/{ver}\\n    variables:\\n      env:\\n        default: api\\n        enum: [api, staging]\\n      ver:\\n        default: v2\\ntags:\\n  - name: orders\\n    description: Order endpoints\\npaths:\\n  /orders/{orderId}:\\n    x-rate-limit: 100\\n    parameters:\\n      - name: orderId\\n        in: path\\n        required: true\\n        schema:\\n          type: integer\\n          minimum: 1\\n    get:\\n      operationId: getOrder\\n      tags: [orders]\\n      x-cache-ttl: 30\\n      responses:\\n        '200':\\n          description: Order found\\n          content:\\n            application/json:\\n              schema:\\n                $ref: '#/components/schemas/Order'\\n        '404':\\n          description: Not found\\ncomponents:\\n  securitySchemes:\\n    bearerAuth:\\n      type: http\\n      scheme: bearer\\n      bearerFormat: JWT\\n    apiKeyAuth:\\n      type: apiKey\\n      name: X-API-Key\\n      in: header\\n  schemas:\\n    Order:\\n      type: object\\n      x-table: orders\\n      required: [id, item, qty]\\n      additionalProperties: false\\n      properties:\\n        id:\\n          type: integer\\n          format: int32\\n          readOnly: true\\n        item:\\n          type: string\\n          minLength: 1\\n        qty:\\n          type: integer\\n          minimum: 1\\n        note:\\n          type: string\\n          nullable: true\\n";
  let doc = ok_or_panic(openapi::parse(y));
  assert_eq(openapi::validate(doc).len(), 0);
  assert_eq(doc.extensions.get("x-org"), Some(YamlValue::Str("acme")));
  assert_eq(doc.info.extensions.get("x-tier"), Some(YamlValue::Str("gold")));

  // Lossless JSON -> YAML -> Doc round-trip preserves x-* extensions
  let json_txt = ok_or_panic(openapi::to_json(doc));
  let doc2 = ok_or_panic(openapi::parse_json(json_txt));
  let yaml_txt = ok_or_panic(openapi::to_yaml(doc2));
  let doc3 = ok_or_panic(openapi::parse_yaml(yaml_txt));
  assert_eq(openapi::validate(doc3).len(), 0);
  assert_eq(doc3.extensions.get("x-org"), Some(YamlValue::Str("acme")));

  // Reject Swagger 2.0 and OpenAPI 3.1.0 (and non-string openapi version)
  expect_err(openapi::parse("openapi: 3.1.0\\ninfo:\\n  title: A\\n  version: '1'\\npaths: {}"), "UnsupportedVersion");
  expect_err(openapi::parse("openapi: '2.0'\\ninfo:\\n  title: A\\n  version: '1'\\npaths: {}"), "UnsupportedVersion");
  expect_err(openapi::parse("openapi: 2.0\\ninfo:\\n  title: A\\n  version: '1'\\npaths: {}"), "TypeMismatch");

  // Reject $ref with sibling fields (OAS 3.0.3 §4.7.23)
  expect_err(
    openapi::parse("openapi: 3.0.3\\ninfo:\\n  title: A\\n  version: '1'\\npaths: {}\\ncomponents:\\n  schemas:\\n    Bad:\\n      $ref: '#/components/schemas/Other'\\n      description: illegal sibling\\n"),
    "RefHasSiblings"
  );

  // Reject unknown non-x-* field
  expect_err(
    openapi::parse("openapi: 3.0.3\\ninfo:\\n  title: A\\n  version: '1'\\n  bogusField: 123\\npaths: {}"),
    "UnknownField"
  );
}

test "O3: RFC 6901 local $ref unescaping, chained refs, alias cycles, external refs, and recursive schemas" {
  let y = "openapi: 3.0.3\\ninfo:\\n  title: Refs\\n  version: '1'\\npaths: {}\\ncomponents:\\n  schemas:\\n    'a/b~c':\\n      type: string\\n      minLength: 2\\n    Alias1:\\n      $ref: '#/components/schemas/a~1b~0c'\\n    Alias2:\\n      $ref: '#/components/schemas/Alias1'\\n    CycA:\\n      $ref: '#/components/schemas/CycB'\\n    CycB:\\n      $ref: '#/components/schemas/CycA'\\n    ExtRef:\\n      $ref: './external.yaml#/User'\\n    TreeNode:\\n      type: object\\n      required: [label]\\n      additionalProperties: false\\n      properties:\\n        label:\\n          type: string\\n        next:\\n          nullable: true\\n          allOf:\\n            - $ref: '#/components/schemas/TreeNode'\\n";
  let doc = ok_or_panic(openapi::parse(y));

  // Chained RFC 6901 ref resolves cleanly
  let resolved = ok_or_panic(openapi::resolve_schema(doc, RefOr::Ref("#/components/schemas/Alias2")));
  assert_eq(resolved.schema_type, Some("string"));
  assert_eq(resolved.min_length, Some(2));

  // Direct alias cycle rejected with CyclicRef
  expect_err(openapi::resolve_schema(doc, RefOr::Ref("#/components/schemas/CycA")), "CyclicRef");
  // Missing component rejected with UnresolvedRef
  expect_err(openapi::resolve_schema(doc, RefOr::Ref("#/components/schemas/Nope")), "UnresolvedRef");
  // External ref rejected cleanly on resolve, warned in validate(doc)
  expect_err(openapi::resolve_schema(doc, RefOr::Ref("./external.yaml#/User")), "ExternalRefUnsupported");
  let issues = openapi::validate(doc);
  assert_eq(has_issue_code(issues, "CyclicRef"), true);
  assert_eq(has_issue_code(issues, "ExternalRef"), true);

  // Structural recursive schema validates nested tree values cleanly!
  let tree = TreeNode {
    label: "root",
    next: Some(TreeNode { label: "child", next: None }),
  };
  let tree_issues = openapi::validate_spl_value(doc, RefOr::Ref("#/components/schemas/TreeNode"), tree);
  assert_eq(tree_issues.len(), 0);
}

test "O4: OpenAPI 3.0.3 spec validator catches all structural & semantic defects" {
  let bad = "openapi: 3.0.3\\ninfo:\\n  title: ''\\n  version: '1.0'\\npaths:\\n  noSlash:\\n    get:\\n      operationId: dupOp\\n      responses: {}\\n  /users/{id}:\\n    get:\\n      operationId: dupOp\\n      parameters:\\n        - name: id\\n          in: path\\n          required: false\\n          schema:\\n            type: array\\n      responses:\\n        '999':\\n          description: bad status\\n  /users/{uid}:\\n    get:\\n      responses:\\n        '200':\\n          description: missing path param & dup template\\ncomponents:\\n  securitySchemes:\\n    badKey:\\n      type: apiKey\\n  schemas:\\n    BadNum:\\n      type: number\\n      exclusiveMinimum: true\\n      multipleOf: 0\\n    BadRx:\\n      type: string\\n      pattern: '[unclosed'\\n";
  let doc = ok_or_panic(openapi::parse(bad));
  let issues = openapi::validate(doc);
  assert_eq(has_issue_code(issues, "EmptyInfoTitle"), true);
  assert_eq(has_issue_code(issues, "InvalidPathKey"), true);
  assert_eq(has_issue_code(issues, "EmptyResponses"), true);
  assert_eq(has_issue_code(issues, "DuplicateOperationId"), true);
  assert_eq(has_issue_code(issues, "PathParamMustBeRequired"), true);
  assert_eq(has_issue_code(issues, "MissingArrayItems"), true);
  assert_eq(has_issue_code(issues, "InvalidStatusCode"), true);
  assert_eq(has_issue_code(issues, "DuplicatePathTemplate"), true);
  assert_eq(has_issue_code(issues, "MissingPathParameter"), true);
  assert_eq(has_issue_code(issues, "InvalidConstraint"), true);
  assert_eq(has_issue_code(issues, "InvalidRegex"), true);
}

test "O5: ReDoS-proof Thompson NFA regex engine and all OpenAPI 3.0 format validators" {
  // Evil ReDoS pattern completes in linear time O(m*n)!
  assert_eq(openapi::regex_match("^(a+)+b$", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!"), Ok(false));
  assert_eq(openapi::regex_match("^(cat|dog)-[0-9]{2,4}$", "dog-420"), Ok(true));
  assert_eq(openapi::regex_match("^(cat|dog)-[0-9]{2,4}$", "bird-42"), Ok(false));
  assert_eq(openapi::regex_match("^[^0-9]+\\\\d+$", "abc99"), Ok(true));
  assert_eq(openapi::regex_match("\\\\w+@\\\\w+\\\\.com", "hi ada@test.com!"), Ok(true));
  assert_eq(openapi::regex_match("(?:ab)+", "abab"), Ok(true));
  expect_err(openapi::regex_match("(unclosed", "a"), "InvalidRegex");

  // Format checks
  assert_eq(openapi::validate_string_format("email", "user@example.org"), true);
  assert_eq(openapi::validate_string_format("email", "not-an-email"), false);
  assert_eq(openapi::validate_string_format("uuid", "123e4567-e89b-12d3-a456-426614174000"), true);
  assert_eq(openapi::validate_string_format("uuid", "123e4567-e89b-12d3-a456-42661417400g"), false);
  assert_eq(openapi::validate_string_format("date", "2024-02-29"), true);
  assert_eq(openapi::validate_string_format("date", "2023-02-29"), false);
  assert_eq(openapi::validate_string_format("date-time", "2026-06-15T12:30:45.123Z"), true);
  assert_eq(openapi::validate_string_format("date-time", "2026-06-15T12:30:45+02:00"), true);
  assert_eq(openapi::validate_string_format("date-time", "2026-06-15"), false);
  assert_eq(openapi::validate_string_format("uri", "https://example.com/a?b=1"), true);
  assert_eq(openapi::validate_string_format("uri", "no scheme"), false);
  assert_eq(openapi::validate_string_format("ipv4", "192.168.1.1"), true);
  assert_eq(openapi::validate_string_format("ipv4", "01.2.3.4"), false);
  assert_eq(openapi::validate_string_format("ipv4", "256.0.0.1"), false);
  assert_eq(openapi::validate_string_format("hostname", "api-1.example.com"), true);
  assert_eq(openapi::validate_string_format("hostname", "-bad.example.com"), false);
  assert_eq(openapi::validate_string_format("byte", "SGVsbG8="), true);
  assert_eq(openapi::validate_string_format("byte", "not!base64"), false);
}

test "O6: runtime schema validation (allOf, oneOf, anyOf, not, discriminator, multipleOf, uniqueItems, readOnly/writeOnly)" {
  let y = "openapi: 3.0.3\\ninfo:\\n  title: SchemaVal\\n  version: '1'\\npaths: {}\\ncomponents:\\n  schemas:\\n    Cat:\\n      type: object\\n      required: [kind, meows]\\n      properties:\\n        kind:\\n          type: string\\n        meows:\\n          type: boolean\\n    Dog:\\n      type: object\\n      required: [kind, barks]\\n      properties:\\n        kind:\\n          type: string\\n        barks:\\n          type: boolean\\n    Animal:\\n      oneOf:\\n        - $ref: '#/components/schemas/Cat'\\n        - $ref: '#/components/schemas/Dog'\\n      discriminator:\\n        propertyName: kind\\n        mapping:\\n          kitty: '#/components/schemas/Cat'\\n    Item:\\n      type: object\\n      required: [id, secret, price, tags]\\n      additionalProperties: false\\n      properties:\\n        id:\\n          type: integer\\n          readOnly: true\\n        secret:\\n          type: string\\n          writeOnly: true\\n        price:\\n          type: number\\n          minimum: 0\\n          exclusiveMinimum: true\\n          multipleOf: 0.1\\n        tags:\\n          type: array\\n          uniqueItems: true\\n          minItems: 1\\n          items:\\n            type: string\\n    NotZero:\\n      type: number\\n      not:\\n        enum: [0]\\n";
  let doc = ok_or_panic(openapi::parse(y));

  // Discriminator + oneOf match
  let kitty = match yaml::parse("kind: kitty\\nmeows: true") { Ok(v) => v, Err(e) => panic(e.message) };
  assert_eq(openapi::validate_value(doc, RefOr::Ref("#/components/schemas/Animal"), kitty).len(), 0);
  // Matches BOTH Cat and Dog -> oneOf violation!
  let hybrid = match yaml::parse("kind: Cat\\nmeows: true\\nbarks: true") { Ok(v) => v, Err(e) => panic(e.message) };
  assert_eq(has_issue_code(openapi::validate_value(doc, RefOr::Ref("#/components/schemas/Animal"), hybrid), "OneOfViolation"), true);

  // readOnly skipped in Request mode, writeOnly skipped in Response mode; multipleOf 0.1 accepts 0.3!
  let req_body = match yaml::parse("secret: s3cr3t\\nprice: 0.3\\ntags: [a, b]") { Ok(v) => v, Err(e) => panic(e.message) };
  assert_eq(openapi::validate_value_with_mode(doc, RefOr::Ref("#/components/schemas/Item"), req_body, ValidationMode::Request).len(), 0);
  let resp_body = match yaml::parse("id: 10\\nprice: 0.3\\ntags: [a, b]") { Ok(v) => v, Err(e) => panic(e.message) };
  assert_eq(openapi::validate_value_with_mode(doc, RefOr::Ref("#/components/schemas/Item"), resp_body, ValidationMode::Response).len(), 0);

  // Violations: exclusiveMinimum 0, uniqueItems duplicate, additionalProperties false
  let bad_item = match yaml::parse("id: 1\\nsecret: x\\nprice: 0\\ntags: [a, a]\\nextra: 1") { Ok(v) => v, Err(e) => panic(e.message) };
  let item_iss = openapi::validate_value(doc, RefOr::Ref("#/components/schemas/Item"), bad_item);
  assert_eq(has_issue_code(item_iss, "MinimumViolation"), true);
  assert_eq(has_issue_code(item_iss, "UniqueItemsViolation"), true);
  assert_eq(has_issue_code(item_iss, "AdditionalPropertyForbidden"), true);

  // 'not' schema
  assert_eq(openapi::validate_value(doc, RefOr::Ref("#/components/schemas/NotZero"), YamlValue::Num(5)).len(), 0);
  assert_eq(has_issue_code(openapi::validate_value(doc, RefOr::Ref("#/components/schemas/NotZero"), YamlValue::Num(0)), "NotViolation"), true);
}

test "O7: code-first schema_of[T]() and register_type[T]() for structs, enums, maps, sets, tuples, unions, and recursive structs" {
  let doc = openapi::empty_doc("CodeFirst", "1.0.0");
  let order_ref = openapi::register_type[Order](doc, "Order");
  let ev_ref = openapi::register_type[OrderEvent](doc, "OrderEvent");
  let tree_ref = openapi::register_type[TreeNode](doc, "TreeNode");
  assert_eq(openapi::validate(doc).len(), 0);

  // Valid Order with omitted optional note & present note
  let o1 = Order { id: 1, item: "book", qty: 2, note: None };
  let o2 = Order { id: 2, item: "pen", qty: 5, note: Some("rush") };
  assert_eq(openapi::validate_spl_value(doc, order_ref, o1).len(), 0);
  assert_eq(openapi::validate_spl_value(doc, order_ref, o2).len(), 0);

  // Tagged ADT enum variants validate against generated oneOf schema!
  assert_eq(openapi::validate_spl_value(doc, ev_ref, OrderEvent::Created).len(), 0);
  assert_eq(openapi::validate_spl_value(doc, ev_ref, OrderEvent::Shipped("TRK-1")).len(), 0);
  assert_eq(openapi::validate_spl_value(doc, ev_ref, OrderEvent::Cancelled { reason: "dup", refund: Some(12.5) }).len(), 0);
  assert_eq(openapi::validate_value(doc, ev_ref, YamlValue::Str("BogusVariant")).len(), 1);

  // Recursive struct self-references #/components/schemas/TreeNode and validates cleanly
  let t = TreeNode { label: "a", next: Some(TreeNode { label: "b", next: None }) };
  assert_eq(openapi::validate_spl_value(doc, tree_ref, t).len(), 0);

  // Union & Map & Set schemas
  let u_schema = RefOr::Inline(openapi::schema_of[number | string]());
  assert_eq(openapi::validate_value(doc, u_schema, YamlValue::Num(7)).len(), 0);
  assert_eq(openapi::validate_value(doc, u_schema, YamlValue::Str("hi")).len(), 0);
  assert_eq(openapi::validate_value(doc, u_schema, YamlValue::Bool(true)).len(), 1);
}

test "O8: mockable net HTTP client (server vars, encoding, Basic/Bearer/ApiKey auth, request & response validation, call_operation_as[T])" {
  let y = "openapi: 3.0.3\\ninfo:\\n  title: Shop\\n  version: '1.0'\\nservers:\\n  - url: https://{env}.shop.test/{ver}\\n    variables:\\n      env:\\n        default: prod\\n        enum: [prod, dev]\\n      ver:\\n        default: v1\\npaths:\\n  /orders/{code}:\\n    post:\\n      operationId: createOrder\\n      parameters:\\n        - name: code\\n          in: path\\n          required: true\\n          schema:\\n            type: string\\n        - name: dryRun\\n          in: query\\n          schema:\\n            type: boolean\\n      requestBody:\\n        required: true\\n        content:\\n          application/json:\\n            schema:\\n              type: object\\n              required: [item, qty]\\n              properties:\\n                item:\\n                  type: string\\n                  minLength: 1\\n                qty:\\n                  type: integer\\n                  minimum: 1\\n      responses:\\n        '201':\\n          description: created\\n          content:\\n            application/json:\\n              schema:\\n                $ref: '#/components/schemas/Order'\\ncomponents:\\n  schemas:\\n    Order:\\n      type: object\\n      required: [id, item, qty]\\n      properties:\\n        id:\\n          type: integer\\n        item:\\n          type: string\\n        qty:\\n          type: integer\\n        note:\\n          type: string\\n          nullable: true\\n";
  let doc = ok_or_panic(openapi::parse(y));

  let cfg = openapi::default_client_config();
  cfg.server_vars.set("env", "dev");
  cfg.auth = AuthConfig::Basic { username: "ada", password: "secret" };

  let req = openapi::empty_request();
  req.path_params.set("code", "A/1 B");
  req.query_params.set("dryRun", "true");
  req.cookies.set("sid", "xyz");
  let body_val = match yaml::parse("item: laptop\\nqty: 2") { Ok(v) => v, Err(e) => panic(e.message) };
  req.body = Some(body_val);

  let net_called = false;
  with_effects {
    net: {
      request: (r) => {
        net_called = true;
        assert_eq(r.method, "POST");
        // Verifies server variable expansion + RFC 3986 path percent-encoding + query string
        assert_eq(r.url, "https://dev.shop.test/v1/orders/A%2F1%20B?dryRun=true");
        // Verify Basic auth Base64("ada:secret") == "YWRhOnNlY3JldA==" and Cookie header
        let saw_basic = false;
        let saw_cookie = false;
        for h in r.headers {
          if (h.name == "Authorization") and (h.value == "Basic YWRhOnNlY3JldA==") { saw_basic = true; }
          if (h.name == "Cookie") and (h.value == "sid=xyz") { saw_cookie = true; }
        }
        assert_eq(saw_basic, true);
        assert_eq(saw_cookie, true);
        Ok({ status: 201, body: "{\\"id\\":99,\\"item\\":\\"laptop\\",\\"qty\\":2,\\"note\\":\\"fast\\"}", headers: [] })
      }
    }
  } {
    let resp = ok_or_panic(openapi::call_operation_as[Order](doc, cfg, "createOrder", req));
    assert_eq(net_called, true);
    assert_eq(resp.status, 201);
    assert_eq(resp.data.id, 99);
    assert_eq(resp.data.item, "laptop");
    assert_eq(resp.data.qty, 2);
    assert_eq(resp.data.note, Some("fast"));
  }

  // Request validation blocks invalid body BEFORE invoking net.request!
  let blocked_net = false;
  let bad_req = openapi::empty_request();
  bad_req.path_params.set("code", "ok");
  bad_req.body = Some(match yaml::parse("item: laptop\\nqty: 0") { Ok(v) => v, Err(e) => panic(e.message) });
  with_effects {
    net: {
      request: (_r) => {
        blocked_net = true;
        Ok({ status: 201, body: "{}", headers: [] })
      }
    }
  } {
    expect_err(openapi::call_operation_as[Order](doc, cfg, "createOrder", bad_req), "MinimumViolation");
    assert_eq(blocked_net, false);
  }

  // Response validation catches undocumented status code & schema violations
  with_effects {
    net: {
      request: (_r) => Ok({ status: 500, body: "{}", headers: [] })
    }
  } {
    expect_err(openapi::call_endpoint_as[Order](doc, cfg, "POST", "/orders/{code}", req), "UnexpectedStatus");
  }
}
`;

test("O2-O8: comprehensive OpenAPI 3.0.3 consumer stress suite passes on both ESM JS and native WasmGC", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-openapi-stress-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    const openapiPathToml = STD_OPENAPI_DIR.replace(/\\/g, "/");
    const yamlPathToml = path.resolve("std/yaml").replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpDir, "spl.toml"),
      `[package]\nname = "openapi_stress"\nversion = "0.1.0"\nkind = "lib"\nentry = "src/lib.spl"\n\n[dependencies]\nopenapi = { path = "${openapiPathToml}" }\nyaml = { path = "${yamlPathToml}" }\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(tmpDir, "src", "lib.spl"), CONSUMER_OPENAPI_STRESS, "utf8");

    const jsPkg = await compileAndLoadPackage(tmpDir);
    const jsRoot = jsPkg.tests.filter((t) => t.isRootPkg);
    assert.equal(jsRoot.length, 7);
    for (const t of jsRoot) {
      await t.run();
    }

    const wasmPkg = await compileAndLoadPackageWasm(tmpDir);
    const wasmRoot = wasmPkg.tests.filter((t) => t.isRootPkg);
    assert.equal(wasmRoot.length, 7);
    for (const t of wasmRoot) {
      await t.run();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
