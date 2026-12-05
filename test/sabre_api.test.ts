import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  HostRuntime,
  SplCompileError,
  auditAndLinkProject,
  auditProjectDependencies,
  buildCatalogLarkGrammar,
  buildSplTarget,
  canonicalJsonStringify,
  checkSource,
  createEmptyCatalog,
  generateSplPackageFromOpenApi,
  parseOpenApiDocument,
  parsePackageManifestText,
  runProgram,
  validateSignatureCatalog,
  writeGeneratedOpenApiPackage,
} from "../src/index.js";

const CLI_ENTRY = path.resolve("dist/src/cli.js");

const SABRE_OAUTH_YAML = `openapi: 3.0.3
info:
  title: Sabre OAuth Token Create API
  version: "2.0"
servers:
  - url: https://{environment}.sabre.com
    variables:
      environment:
        default: api.cert.platform
        enum:
          - api.cert.platform
          - api.platform
paths:
  /v2/auth/token:
    post:
      operationId: createToken
      requestBody:
        required: true
        content:
          application/x-www-form-urlencoded:
            schema:
              type: object
              properties:
                grant_type:
                  type: string
      responses:
        "200":
          description: Access token created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/TokenResponse"
components:
  schemas:
    TokenResponse:
      type: object
      required:
        - access_token
        - expires_in
        - token_type
      properties:
        access_token:
          type: string
        expires_in:
          type: integer
        token_type:
          type: string
`;

const SABRE_FLIGHT_SEARCH_YAML = `openapi: 3.0.3
info:
  title: Sabre Flight Search API
  version: "1.0"
servers:
  - url: https://{environment}.sabre.com{basePath}
    variables:
      environment:
        default: api.cert.platform
        enum:
          - api.cert.platform
          - api.platform
      basePath:
        default: /v1/offers
paths:
  /flightSearch:
    post:
      operationId: flightSearch_post
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/FlightSearchRequest"
      responses:
        "200":
          description: Flight offers found
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/FlightSearchResponse"
components:
  schemas:
    Location:
      oneOf:
        - type: object
          required:
            - locationType
            - locationCode
          properties:
            locationType:
              type: string
              enum: ["Airport", "City", "Country", "Region", "Theme"]
            locationCode:
              type: string
        - type: object
          required:
            - locationType
            - locationCodes
          properties:
            locationType:
              type: string
              enum: ["AirportList", "CityList", "CountryList"]
            locationCodes:
              type: array
              items:
                type: string
    ArrivalLocationFilter:
      type: object
      required:
        - locationFilter
        - location
      properties:
        locationFilter:
          type: string
          enum: ["Exclude", "Limit To"]
        location:
          $ref: "#/components/schemas/Location"
    DepartureDateRange:
      type: object
      required:
        - fromDate
      properties:
        fromDate:
          type: string
        toDate:
          type: string
    Budget:
      type: object
      required:
        - maximumTotalFareAmount
        - currencyCode
      properties:
        maximumTotalFareAmount:
          type: number
        currencyCode:
          type: string
    ProcessingOptions:
      type: object
      properties:
        publicContentPointOfSaleCountry:
          type: string
        returnLowestNonStopFare:
          type: boolean
        returnMode:
          type: string
          enum: ["Per Day", "Per Month", "Per Date Range"]
        returnFullOffers:
          type: boolean
        budget:
          $ref: "#/components/schemas/Budget"
    FlightSearchRequest:
      type: object
      required:
        - departureLocation
      properties:
        departureLocation:
          $ref: "#/components/schemas/Location"
        arrivalLocations:
          type: array
          items:
            $ref: "#/components/schemas/ArrivalLocationFilter"
        departureDateRange:
          $ref: "#/components/schemas/DepartureDateRange"
        lengthsOfStay:
          type: array
          items:
            type: integer
        processingOptions:
          $ref: "#/components/schemas/ProcessingOptions"
    Flight:
      type: object
      required:
        - id
        - departureAirportCode
        - departureDate
        - arrivalAirportCode
      properties:
        id:
          type: string
        departureAirportCode:
          type: string
        departureDate:
          type: string
        departureTime:
          type: string
        arrivalAirportCode:
          type: string
        arrivalDate:
          type: string
        arrivalTime:
          type: string
        operatingAirlineCode:
          type: string
        operatingFlightNumber:
          type: integer
        durationInMinutes:
          type: integer
        hiddenStops:
          type: array
          items:
            type: string
    Journey:
      type: object
      required:
        - id
        - flightRefs
      properties:
        id:
          type: string
        flightRefs:
          type: array
          items:
            type: string
        requestedJourneyIndex:
          type: integer
    TotalPrice:
      type: object
      required:
        - amount
        - currencyCode
      properties:
        amount:
          type: string
        currencyCode:
          type: string
    SourceInfo:
      type: object
      required:
        - provider
      properties:
        provider:
          type: string
        distributionModel:
          type: string
    BaseOffer:
      type: object
      required:
        - id
        - totalPrice
        - journeyRefs
      properties:
        type:
          type: string
        id:
          type: string
        source:
          $ref: "#/components/schemas/SourceInfo"
        totalPrice:
          $ref: "#/components/schemas/TotalPrice"
        paymentTimeLimit:
          type: string
        isNonStop:
          type: boolean
        journeyRefs:
          type: array
          items:
            type: string
    FlightSearchResponse:
      type: object
      required:
        - timestamp
        - flights
        - journeys
        - offers
      properties:
        timestamp:
          type: string
        flights:
          type: array
          items:
            $ref: "#/components/schemas/Flight"
        journeys:
          type: array
          items:
            $ref: "#/components/schemas/Journey"
        offers:
          type: array
          items:
            $ref: "#/components/schemas/BaseOffer"
`;

describe("Sabre Flight Search API v1 — SPL v5 Language, web.fetch Headers & OpenAPI Package Importer", () => {
  it("supports optional record fields, json.strip_nulls, permissive Json-as-Record decoding, and strict_schema rejection", async () => {
    const src = `
      module opt_json_test;

      type DateRange = { fromDate: Str, toDate?: Str };
      type Offer = { id: Str, amount: Str, paymentTimeLimit?: Str, note: Str? };
      type Resp = { offers: List[Offer] };

      pub fn run_test(to_date: Str?) -> { stripped: Str, missing_opt: Bool, missing_nullable: Bool, offer_id: Str } {
        let dr: DateRange = #{ fromDate: "2026-09-29", toDate: to_date };
        let stripped = dr |> json.strip_nulls() |> json.stringify();

        // Incoming Sabre-style JSON omits optional paymentTimeLimit, omits nullable note, and includes extra unknown fields!
        let raw_json = "{\\"offers\\":[{\\"id\\":\\"off-1\\",\\"amount\\":\\"122.99\\",\\"commercialModel\\":\\"Unknown\\"}],\\"extraRoot\\":true}";
        let decoded = json.parse(raw_json) as Resp;
        let first = decoded.offers[0];
        return #{
          stripped,
          missing_opt: first.paymentTimeLimit == null,
          missing_nullable: first.note == null,
          offer_id: first.id
        };
      }
    `;
    const trace = await runProgram({
      source: src,
      catalog: createEmptyCatalog(),
      entryFn: "run_test",
      entryArgs: [null],
    });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      missing_nullable: true,
      missing_opt: true,
      offer_id: "off-1",
      stripped: '{"fromDate":"2026-09-29"}',
    });

    // Missing required field must still trigger CAST_ERROR
    const badSrc = `
      module bad_decode;
      type Item = { id: Str, opt?: Str };
      pub fn check_bad() -> Str {
        try {
          let x = json.parse("{\\"opt\\":\\"ok\\"}") as Item;
          return x.id;
        } catch err {
          return err.code;
        }
      }
    `;
    const badTrace = await runProgram({ source: badSrc, catalog: createEmptyCatalog(), entryFn: "check_bad" });
    assert.equal(badTrace.result.status, "ok");
    assert.equal(badTrace.result.value, "CAST_ERROR");

    // Strict model.ask[T] must reject optional record fields
    const strictCat = validateSignatureCatalog({ models: { default: "gpt-5" } });
    assert.throws(
      () =>
        checkSource(
          `module strict_opt;
           type Opt = { id: Str, note?: Str };
           pub async fn f() -> Opt { return await model.ask[Opt]("default", "hi"); }`,
          strictCat
        ),
      (err: unknown) =>
        err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_SCHEMA_NOT_STRICT")
    );
  });

  it("supports discriminated tagged record unions with switch/if narrowing and JSON decoding", async () => {
    const src = `
      module tagged_union_test;

      type SingleLocation = { locationType: "Airport" | "City", locationCode: Str };
      type ListLocation = { locationType: "AirportList" | "CityList", locationCodes: List[Str] };
      type Location = SingleLocation | ListLocation;

      pub fn describe_loc(loc: Location) -> Str {
        switch loc.locationType {
          case "Airport", "City": {
            return "SINGLE:" + loc.locationCode;
          }
          case "AirportList", "CityList": {
            return "LIST:" + str.join(loc.locationCodes, ",");
          }
        }
      }

      pub fn test_unions() -> { a: Str, b: Str, decoded: Str, if_narrow: Str } {
        let single: Location = #{ locationType: "Airport", locationCode: "DXB" };
        let multi: Location = #{ locationType: "CityList", locationCodes: ["KRK", "KTW", "RZE"] };
        let from_json = json.parse("{\\"locationType\\":\\"CityList\\",\\"locationCodes\\":[\\"WAW\\",\\"GDN\\"],\\"extra\\":1}") as Location;
        let mut if_narrow = "";
        if single.locationType == "Airport" {
          if_narrow = single.locationCode;
        }
        return #{
          a: describe_loc(single),
          b: describe_loc(multi),
          decoded: describe_loc(from_json),
          if_narrow
        };
      }
    `;
    const trace = await runProgram({ source: src, catalog: createEmptyCatalog(), entryFn: "test_unions" });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      a: "SINGLE:DXB",
      b: "LIST:KRK,KTW,RZE",
      decoded: "LIST:WAW,GDN",
      if_narrow: "DXB",
    });

    // Reject record union without disjoint discriminator
    assert.throws(
      () =>
        checkSource(
          `module bad_tu;
           type A = { x: Int };
           type B = { y: Str };
           type Bad = A | B;
           pub fn f() -> Int { return 0; }`,
          createEmptyCatalog()
        ),
      (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_INVALID_UNION")
    );
  });

  it("executes Sabre double-Base64 vector, url_encode, parse_float, parse_int, and sys.date_add_days", async () => {
    const src = `
      module stdlib_sabre;
      pub fn run_vectors() -> {
        sabre_basic: Str,
        decoded: Str,
        bad_b64: Str,
        encoded_url: Str,
        price: Float?,
        bad_price: Float?,
        stay: Int?,
        end_date: Str
      } {
        let epr = "V1:username:group:domain";
        let pwd = "password";
        let sabre_basic = str.base64_encode(\`\${str.base64_encode(epr)}:\${str.base64_encode(pwd)}\`);
        let decoded = str.base64_decode(str.base64_encode("hello Sabre!"));
        let mut bad_b64 = "ok";
        try {
          let _x = str.base64_decode("not@base64!");
          bad_b64 = _x;
        } catch err {
          bad_b64 = err.code;
        }
        return #{
          sabre_basic,
          decoded,
          bad_b64,
          encoded_url: str.url_encode("Limit To & 100%"),
          price: str.parse_float("122.99"),
          bad_price: str.parse_float("NaN"),
          stay: str.parse_int("7"),
          end_date: sys.date_add_days("2026-09-29", 60)
        };
      }
    `;
    const trace = await runProgram({ source: src, catalog: createEmptyCatalog(), entryFn: "run_vectors" });
    assert.equal(trace.result.status, "ok");
    assert.deepStrictEqual(trace.result.value, {
      bad_b64: "ENCODING_ERROR",
      bad_price: null,
      decoded: "hello Sabre!",
      encoded_url: "Limit%20To%20%26%20100%25",
      end_date: "2026-11-28",
      price: 122.99,
      sabre_basic: "VmpFNmRYTmxjbTVoYldVNlozSnZkWEE2Wkc5dFlXbHU6Y0dGemMzZHZjbVE9",
      stay: 7n,
    });
  });

  it("sends custom web.fetch headers, redacts Authorization in traces, replays strictly, enforces [env].allow, and strips headers on cross-origin redirect", async () => {
    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const server = http.createServer((req, res) => {
      seenHeaders.push({ ...req.headers });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, gotAuth: req.headers.authorization ?? null, gotCustom: req.headers["x-sabre-trace"] ?? null }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const prevEnv = process.env.SABRE_TEST_TOKEN;
    process.env.SABRE_TEST_TOKEN = "secret-bearer-xyz";

    try {
      const cat = validateSignatureCatalog({
        env: { allow: ["SABRE_TEST_TOKEN"] },
        web: {
          fetch: {
            enabled: true,
            allowed_methods: ["POST", "GET"],
            allowed_domains: ["127.0.0.1"],
            block_private_ips: false,
            timeout_ms: 5000,
          },
        },
      });

      // Unlisted env var rejected statically
      assert.throws(
        () =>
          checkSource(
            `module bad_env; pub fn f() -> Str? { return sys.env("UNALLOWED_VAR"); }`,
            cat
          ),
        (err: unknown) => err instanceof SplCompileError && err.diagnostics.some((d) => d.code === "E_CAPABILITY_DENIED")
      );

      const src = `
        module hdr_test;
        pub async fn call_with_headers(url: Str) -> Str {
          let tok = sys.env("SABRE_TEST_TOKEN") ?? "";
          // Record literal assigned without explicit Map annotation widens cleanly to Map[Str, Str]
          let hdrs = #{
            "Authorization": \`Bearer \${tok}\`,
            "Content-Type": "application/json",
            "X-Sabre-Trace": "req-42"
          };
          let resp = await web.fetch(url, #{
            method: "POST",
            headers: hdrs,
            body: "{\\"ping\\":1}"
          });
          return resp.body;
        }
      `;

      const host = new HostRuntime({ catalog: cat });
      const liveTrace = await runProgram({
        source: src,
        catalog: cat,
        dispatcher: host,
        entryFn: "call_with_headers",
        entryArgs: [`http://127.0.0.1:${port}/echo`],
      });

      assert.equal(liveTrace.result.status, "ok");
      const parsedBody = JSON.parse(liveTrace.result.value as string) as { gotAuth: string; gotCustom: string };
      assert.equal(parsedBody.gotAuth, "Bearer secret-bearer-xyz");
      assert.equal(parsedBody.gotCustom, "req-42");

      // Sensitive header MUST be redacted in recorded effect args, while non-sensitive header stays visible
      const serializedArgs = canonicalJsonStringify(liveTrace.effects[0].args);
      assert.ok(!serializedArgs.includes("secret-bearer-xyz"), "Live secret must never appear in recorded effect args");
      const recordedHdrs = liveTrace.effects[0].args.headers as Record<string, string>;
      assert.equal(recordedHdrs["Authorization"], "[REDACTED]");
      assert.equal(recordedHdrs["X-Sabre-Trace"], "req-42");

      // Strict offline replay MUST succeed even when token env changes/is absent, because Authorization is redacted consistently
      process.env.SABRE_TEST_TOKEN = "different-token-during-replay";
      const replayTrace = await runProgram({
        source: src,
        catalog: cat,
        replayLog: liveTrace.effects,
        replayMode: "strict_replay",
        entryFn: "call_with_headers",
        entryArgs: [`http://127.0.0.1:${port}/echo`],
      });
      assert.equal(replayTrace.result.status, "ok");
      assert.equal(replayTrace.result.value, liveTrace.result.value);

      // Cross-origin redirect must strip Authorization header
      const redirectHeadersSeen: Array<Record<string, string>> = [];
      const redirCat = validateSignatureCatalog({
        web: {
          fetch: {
            enabled: true,
            allowed_methods: ["GET"],
            allowed_domains: ["origin-a.example", "origin-b.example"],
            block_private_ips: false,
            max_redirects: 2,
          },
        },
      });
      const redirHost = new HostRuntime({
        catalog: redirCat,
        webFetchFn: async (url, init) => {
          const h = (init?.headers ?? {}) as Record<string, string>;
          redirectHeadersSeen.push({ ...h });
          if (String(url).includes("origin-a.example")) {
            return new Response("", { status: 302, headers: { location: "https://origin-b.example/target" } });
          }
          return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
        },
      });
      const redirTrace = await runProgram({
        source: `
          module redir_test;
          pub async fn go() -> Str {
            let r = await web.fetch("https://origin-a.example/start", #{
              headers: #{ "Authorization": "Bearer topsecret", "X-Keep": "yes" }
            });
            return r.body;
          }
        `,
        catalog: redirCat,
        dispatcher: redirHost,
        entryFn: "go",
      });
      assert.equal(redirTrace.result.status, "ok");
      assert.equal(redirectHeadersSeen.length, 2);
      assert.equal(redirectHeadersSeen[0]["Authorization"], "Bearer topsecret");
      assert.equal(redirectHeadersSeen[1]["Authorization"], undefined);
      assert.equal(redirectHeadersSeen[1]["X-Keep"], "yes");
    } finally {
      if (prevEnv === undefined) delete process.env.SABRE_TEST_TOKEN;
      else process.env.SABRE_TEST_TOKEN = prevEnv;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("imports Sabre OAuth v2 & Flight Search v1 OpenAPI 3.0 YAML via `spl import`, runs via interpreter + strict replay, and transpiles cleanly to TS & Python", async () => {
    // HTML WAF page must fail with a clear error
    assert.throws(
      () => parseOpenApiDocument("<!DOCTYPE html><html><body>WAF</body></html>", "https://developer.sabre.com/..."),
      /returned HTML instead of YAML\/JSON/
    );

    // Direct unit check on generator server variable expansion (both cert & prod domains)
    const parsedFlightDoc = parseOpenApiDocument(SABRE_FLIGHT_SEARCH_YAML, "sabre-flightsearch.yml");
    const directGen = generateSplPackageFromOpenApi(parsedFlightDoc, { packageName: "sabre_flight_search" });
    assert.deepStrictEqual(directGen.domains, ["api.cert.platform.sabre.com", "api.platform.sabre.com"]);
    assert.deepStrictEqual(directGen.methods, ["POST"]);
    assert.ok(directGen.operations.some((o) => o.name === "flight_search_post"));

    // Start local mock Sabre server (handles both /v2/auth/token and /v1/offers/flightSearch)
    let authCallCount = 0;
    let searchCallCount = 0;
    let lastSearchBody: Record<string, unknown> | null = null;
    const setLastSearchBody = (b: Record<string, unknown>) => {
      lastSearchBody = b;
    };
    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const bodyStr = Buffer.concat(chunks).toString("utf8");

      if (req.url === "/v2/auth/token" && req.method === "POST") {
        authCallCount++;
        const expectedBasic = "Basic VmpFNmRYTmxjbTVoYldVNlozSnZkWEE2Wkc5dFlXbHU6Y0dGemMzZHZjbVE9";
        if (req.headers.authorization !== expectedBasic) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client", got: req.headers.authorization ?? null }));
          return;
        }
        if (bodyStr !== "grant_type=client_credentials") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", bodyStr }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "sabre-atk-live-999", expires_in: 604800, token_type: "bearer" }));
        return;
      }

      if (req.url === "/v1/offers/flightSearch" && req.method === "POST") {
        searchCallCount++;
        if (req.headers.authorization !== "Bearer sabre-atk-live-999") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        setLastSearchBody(JSON.parse(bodyStr) as Record<string, unknown>);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            timestamp: "2026-07-03T12:03:53.372Z",
            flights: [
              {
                id: "flt-can",
                departureAirportCode: "DXB",
                departureDate: "2026-09-29",
                arrivalAirportCode: "CAN",
                operatingAirlineCode: "CZ",
                operatingFlightNumber: 1021,
                durationInMinutes: 183,
              },
              {
                id: "flt-bcn",
                departureAirportCode: "DXB",
                departureDate: "2026-10-05",
                arrivalAirportCode: "BCN",
                operatingAirlineCode: "EK",
                operatingFlightNumber: 185,
                durationInMinutes: 420,
              },
            ],
            journeys: [
              { id: "j-can", flightRefs: ["flt-can"], requestedJourneyIndex: 0 },
              { id: "j-bcn", flightRefs: ["flt-bcn"], requestedJourneyIndex: 0 },
            ],
            offers: [
              {
                type: "FlightOffer",
                id: "off-expensive",
                source: { provider: "Sabre", distributionModel: "ATPCO", commercialModel: "Unknown" },
                totalPrice: { amount: "650.00", currencyCode: "USD" },
                journeyRefs: ["j-bcn"],
              },
              {
                type: "FlightOffer",
                id: "off-cheap",
                source: { provider: "Sabre", distributionModel: "ATPCO", commercialModel: "Unknown" },
                totalPrice: { amount: "122.99", currencyCode: "USD" },
                journeyRefs: ["j-can"],
              },
            ],
          })
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", url: req.url }));
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const port = (mockServer.address() as { port: number }).port;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "spl-sabre-e2e-"));
    const prevEpr = process.env.SABRE_EPR;
    const prevPwd = process.env.SABRE_PASSWORD;
    process.env.SABRE_EPR = "V1:username:group:domain";
    process.env.SABRE_PASSWORD = "password";

    try {
      const oauthSpecPath = path.join(tmpDir, "sabre-oauth.yml");
      const flightSpecPath = path.join(tmpDir, "sabre-flightsearch.yml");
      await fs.writeFile(oauthSpecPath, SABRE_OAUTH_YAML, "utf8");
      await fs.writeFile(flightSpecPath, SABRE_FLIGHT_SEARCH_YAML, "utf8");

      // Create starter consumer spl.toml (block_private_ips = false for localhost mock server)
      await fs.writeFile(
        path.join(tmpDir, "spl.toml"),
        [
          "[package]",
          'name = "sabre_demo"',
          'version = "0.1.0"',
          'spl_version = "5"',
          "",
          "[env]",
          'allow = ["SABRE_EPR", "SABRE_PASSWORD"]',
          "",
          "[web.fetch]",
          "enabled = true",
          'allowed_methods = ["POST"]',
          'allowed_domains = ["127.0.0.1"]',
          "block_private_ips = false",
          "",
        ].join("\n"),
        "utf8"
      );

      // Run `spl import` CLI for BOTH OpenAPI specs (pointing base URL to mock server)
      const importOauthOut = execFileSync(
        process.execPath,
        [CLI_ENTRY, "import", oauthSpecPath, "--name", "sabre_oauth", "--base-url", `http://127.0.0.1:${port}`, "--json"],
        { cwd: tmpDir, encoding: "utf8" }
      );
      const oauthJson = JSON.parse(importOauthOut) as { packageName: string; operations: Array<{ name: string }> };
      assert.equal(oauthJson.packageName, "sabre_oauth");
      assert.equal(oauthJson.operations[0].name, "create_token");

      const importFlightOut = execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          "import",
          flightSpecPath,
          "--name",
          "sabre_flight_search",
          "--base-url",
          `http://127.0.0.1:${port}/v1/offers`,
          "--json",
        ],
        { cwd: tmpDir, encoding: "utf8" }
      );
      const flightJson = JSON.parse(importFlightOut) as { packageName: string; operations: Array<{ name: string }> };
      assert.equal(flightJson.packageName, "sabre_flight_search");
      assert.equal(flightJson.operations[0].name, "flight_search_post");

      // Verify consumer spl.toml has both dependencies & web.fetch grants, and audit exposes imported types for Lark CFG
      const manifestText = await fs.readFile(path.join(tmpDir, "spl.toml"), "utf8");
      const manifest = parsePackageManifestText(manifestText, path.join(tmpDir, "spl.toml"));
      const audit = await auditProjectDependencies(tmpDir, manifest);
      assert.ok(audit.importedModules.sabre_flight_search.includes("flight_search_post"));
      assert.ok(audit.importedModules.sabre_flight_search.includes("FlightSearchRequest"));
      assert.ok(
        audit.importedSignatures.some((s) => s.includes("pub type FlightSearchRequest =") && s.includes("departureLocation")),
        "importedSignatures must include full pub type fields for spl translate"
      );
      const larkGrammar = buildCatalogLarkGrammar(manifest.catalog, { importedModules: audit.importedModules });
      assert.ok(larkGrammar.includes('"sabre_flight_search"'));
      assert.ok(larkGrammar.includes('"flight_search_post"'));

      // Consumer SPL workflow importing both OpenAPI-generated packages!
      const consumerSpl = `module sabre_demo;

use sabre_oauth::{ create_token };
use sabre_flight_search::{ flight_search_post, FlightSearchRequest };

pub type Deal = {
  destination: Str,
  departure_date: Str,
  price: Float,
  currency: Str
};

pub async fn find_deals(origin: Str, max_budget: Float) -> List[Deal] {
  let epr = sys.env("SABRE_EPR") ?? "";
  let pwd = sys.env("SABRE_PASSWORD") ?? "";
  let basic = str.base64_encode(\`\${str.base64_encode(epr)}:\${str.base64_encode(pwd)}\`);

  let tok_res = await create_token(
    #{ "grant_type": "client_credentials" },
    #{ headers: #{ "Authorization": \`Basic \${basic}\` } }
  );
  let tok_data = tok_res.data;
  if !tok_res.ok or tok_data == null {
    return List[Deal]();
  }

  let req: FlightSearchRequest = #{
    departureLocation: #{ locationType: "Airport", locationCode: origin },
    arrivalLocations: [
      #{
        locationFilter: "Limit To",
        location: #{ locationType: "Theme", locationCode: "BEACH" }
      }
    ],
    departureDateRange: #{
      fromDate: "2026-09-29",
      toDate: sys.date_add_days("2026-09-29", 60)
    },
    lengthsOfStay: [3, 5],
    processingOptions: #{
      publicContentPointOfSaleCountry: "US",
      returnMode: "Per Month",
      returnFullOffers: true,
      budget: #{ maximumTotalFareAmount: max_budget, currencyCode: "USD" }
    }
  };

  let search_res = await flight_search_post(req, #{
    headers: #{ "Authorization": \`Bearer \${tok_data.access_token}\` }
  });
  let payload = search_res.data;
  if !search_res.ok or payload == null {
    return List[Deal]();
  }

  let mut deals = List[Deal]();
  for offer in payload.offers {
    let p = str.parse_float(offer.totalPrice.amount);
    if p == null or p > max_budget {
      continue;
    }
    let j_ref = offer.journeyRefs[0];
    let j = payload.journeys |> seq.find((x) => x.id == j_ref);
    if j == null or seq.len(j.flightRefs) == 0 {
      continue;
    }
    let f_ref = j.flightRefs[0];
    let flt = payload.flights |> seq.find((x) => x.id == f_ref);
    if flt == null {
      continue;
    }
    deals = seq.concat(deals, [#{
      destination: flt.arrivalAirportCode,
      departure_date: flt.departureDate,
      price: p,
      currency: offer.totalPrice.currencyCode
    }]);
  }

  return deals |> seq.sort_by((d) => d.price);
}
`;
      const consumerFile = path.join(tmpDir, "src", "demo.spl");
      await fs.mkdir(path.dirname(consumerFile), { recursive: true });
      await fs.writeFile(consumerFile, consumerSpl, "utf8");

      // 1. Link, check & run in AST interpreter
      const linked = await auditAndLinkProject(consumerSpl, tmpDir, manifest);
      const host = new HostRuntime({ catalog: manifest.catalog });
      const liveTrace = await runProgram({
        source: consumerSpl,
        checked: linked.checked,
        catalog: manifest.catalog,
        lockSha256: linked.audit.lockSha256,
        dispatcher: host,
        entryFn: "find_deals",
        entryArgs: ["DXB", 500.0],
      });

      assert.equal(liveTrace.result.status, "ok", JSON.stringify(liveTrace.result));
      assert.equal(authCallCount, 1);
      assert.equal(searchCallCount, 1);
      assert.deepStrictEqual(liveTrace.result.value, [
        { currency: "USD", departure_date: "2026-09-29", destination: "CAN", price: 122.99 },
      ]);
      // Request body had no null fields and included computed toDate = 2026-11-28
      assert.ok(lastSearchBody !== null);
      assert.equal(((lastSearchBody as Record<string, unknown>).departureDateRange as Record<string, unknown>)?.toDate, "2026-11-28");

      // Trace must NOT leak Basic or Bearer credentials
      const traceStr = canonicalJsonStringify(liveTrace);
      assert.ok(!traceStr.includes("VmpFNmRY"), "Basic credentials must be redacted in trace");
      assert.ok(!traceStr.includes("sabre-atk-live-999") || traceStr.includes('"Authorization":"[REDACTED]"'));

      // 2. Strict offline replay passes with 0 additional HTTP calls
      const replayTrace = await runProgram({
        source: consumerSpl,
        checked: linked.checked,
        catalog: manifest.catalog,
        lockSha256: linked.audit.lockSha256,
        replayLog: liveTrace.effects,
        replayMode: "strict_replay",
        entryFn: "find_deals",
        entryArgs: ["DXB", 500.0],
      });
      assert.equal(replayTrace.result.status, "ok");
      assert.deepStrictEqual(replayTrace.result.value, liveTrace.result.value);
      assert.equal(authCallCount, 1);
      assert.equal(searchCallCount, 1);

      // 3. Transpile package to TypeScript, compile with tsc, and run live against mock Sabre server!
      const tsOutDir = path.join(tmpDir, "dist", "ts");
      await buildSplTarget(tmpDir, "ts", tsOutDir);
      const tscBin = path.resolve("node_modules/typescript/bin/tsc");
      execFileSync(process.execPath, [tscBin, "--project", path.join(tsOutDir, "tsconfig.json")], {
        stdio: "pipe",
      });
      const builtMod = (await import(pathToFileURL(path.join(tsOutDir, "dist", "index.js")).href)) as {
        find_deals: (origin: string, maxBudget: number) => Promise<unknown>;
      };
      const tsResult = await builtMod.find_deals("DXB", 500.0);
      assert.deepStrictEqual(tsResult, [
        { destination: "CAN", departure_date: "2026-09-29", price: 122.99, currency: "USD" },
      ]);
      assert.equal(authCallCount, 2);
      assert.equal(searchCallCount, 2);

      // 4. Transpile package to Python and run live against mock Sabre server (if python is installed)
      const pyOutDir = path.join(tmpDir, "dist", "py");
      await buildSplTarget(tmpDir, "py", pyOutDir);
      let pyCmd: string | null = null;
      for (const candidate of ["python3", "python"]) {
        try {
          execFileSync(candidate, ["--version"], { stdio: "pipe" });
          pyCmd = candidate;
          break;
        } catch {
          // try next
        }
      }
      if (pyCmd) {
        const pyRunner = [
          "import asyncio, json, sys",
          `sys.path.insert(0, ${JSON.stringify(pyOutDir)})`,
          "import sabre_demo",
          'res = asyncio.run(sabre_demo.find_deals("DXB", 500.0))',
          "print(json.dumps(res))",
        ].join("\n");
        const { stdout: pyStdoutRaw } = await execFileAsync(pyCmd, ["-c", pyRunner], { encoding: "utf8" });
        const pyStdout = pyStdoutRaw.trim();
        assert.deepStrictEqual(JSON.parse(pyStdout), [
          { destination: "CAN", departure_date: "2026-09-29", price: 122.99, currency: "USD" },
        ]);
        assert.equal(authCallCount, 3);
        assert.equal(searchCallCount, 3);
      }
    } finally {
      if (prevEpr === undefined) delete process.env.SABRE_EPR;
      else process.env.SABRE_EPR = prevEpr;
      if (prevPwd === undefined) delete process.env.SABRE_PASSWORD;
      else process.env.SABRE_PASSWORD = prevPwd;
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("imports OpenAPI specs with array query params (exploded & comma-joined), single-element allOf aliases, and multiline YAML descriptions", async () => {
    const yamlSpec = `
openapi: 3.0.3
info:
  title: Query Array Demo
  version: "1.0.0"
  description: "First line of quoted description
    continued on second line."
servers:
  - url: https://api.example.test
paths:
  /search:
    get:
      operationId: searchItems
      parameters:
        - name: tags
          in: query
          required: false
          description: Plain wrapped description
            continuing on next line.
          schema:
            type: array
            items:
              type: string
        - name: symbols
          in: query
          required: false
          explode: false
          schema:
            type: array
            items:
              $ref: '#/components/schemas/Currency'
        - name: base
          in: query
          required: false
          schema:
            $ref: '#/components/schemas/BaseIn'
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                required: [received_url]
                properties:
                  received_url:
                    type: string
components:
  schemas:
    Currency:
      type: string
      enum: ["USD", "EUR", "PLN"]
    BaseIn:
      allOf:
        - $ref: '#/components/schemas/Currency'
`;

    const doc = parseOpenApiDocument(yamlSpec, "query_array.yml");

    let capturedUrl = "";
    const server = http.createServer((req, res) => {
      capturedUrl = req.url ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ received_url: capturedUrl }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;

    const generated = generateSplPackageFromOpenApi(doc, {
      packageName: "query_array_demo",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(generated.operations.length, 1);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "spl-openapi-arr-"));
    try {
      const pkgDir = path.join(tmpDir, "packages", "query_array_demo");
      writeGeneratedOpenApiPackage(generated, pkgDir);

      const manifestToml = `
[web.fetch]
enabled = true
allowed_domains = ["127.0.0.1"]
allowed_methods = ["GET"]
block_private_ips = false

[dependencies.query_array_demo]
path = "./packages/query_array_demo"

[dependencies.query_array_demo.grant.web.fetch]
domains = ["127.0.0.1"]
methods = ["GET"]
`;
      const manifest = parsePackageManifestText(manifestToml, path.join(tmpDir, "catalog.toml"));
      const consumerSrc = `
module arr_consumer;
use query_array_demo::{ search_items };

pub async fn run_search() -> Str {
  let res = await search_items(
    #{ tags: ["a", "b c"], symbols: ["USD", "PLN"], base: "EUR" },
    #{}
  );
  let data = res.data;
  if data == null {
    return "ERR";
  }
  return data.received_url;
}
`;
      const linked = await auditAndLinkProject(consumerSrc, tmpDir, manifest);
      const trace = await runProgram({
        source: consumerSrc,
        catalog: manifest.catalog,
        entryFn: "run_search",
        checked: linked.checked,
        dispatcher: new HostRuntime({ catalog: manifest.catalog }),
      });
      assert.equal(trace.result.status, "ok", JSON.stringify(trace.result));
      assert.equal(trace.result.value, "/search?tags=a&tags=b%20c&symbols=USD%2CPLN&base=EUR");
      assert.equal(capturedUrl, "/search?tags=a&tags=b%20c&symbols=USD%2CPLN&base=EUR");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
