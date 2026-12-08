"use strict";

const fs = require("node:fs");
const path = require("node:path");

const KNOWN_MODELS = [
  "gpt-6-luna",
  "gpt-5",
  "gpt-5-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
];

const FS_PERMISSIONS = ["read", "write", "append", "exists", "list", "stat", "walk"];
const FS_SHORTHANDS = ["read", "readwrite", "ro", "rw"];
const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const SHELL_KINDS = ["powershell", "posix", "cmd"];
const SHORTHAND_SCHEMA_TYPES = [
  { label: "string", doc: "SPL Str / JSON string" },
  { label: "int", doc: "SPL Int / JSON integer" },
  { label: "float", doc: "SPL Float / JSON number" },
  { label: "bool", doc: "SPL Bool / JSON boolean" },
  { label: "json", doc: "Unconstrained JSON value" },
  { label: "string[]", doc: "SPL List[Str]" },
  { label: "int[]", doc: "SPL List[Int]" },
  { label: "float[]", doc: "SPL List[Float]" },
  { label: "bool[]", doc: "SPL List[Bool]" },
  { label: '"a" | "b"', doc: "Closed string literal union enum" },
];

/**
 * Top-level section header definitions with snippet templates and documentation.
 */
const SECTION_DEFINITIONS = [
  {
    header: "models",
    snippet: '[models]\n${1:default} = "${2:gpt-6-luna}"',
    detail: "LLM generation profiles (model.ask[T])",
    doc: "Declare named LLM profiles callable via `await model.ask[T](\"profile\", prompt)`.",
    sortGroup: "1",
  },
  {
    header: "models.<profile>",
    insertHeader: "models.${1:default}",
    snippet: '[models.${1:default}]\nmodel = "${2:gpt-6-luna}"\nmax_output_tokens = ${3:4096}\nstrict_schema = ${4:true}',
    detail: "Detailed LLM model profile table",
    doc: "Full model profile table with `model`, `max_output_tokens`, `strict_schema`, `temperature`, `store`, and `timeout_ms`.",
    sortGroup: "1",
  },
  {
    header: "decisions",
    snippet: '[decisions]\n${1:classifier_default} = "${2:gpt-6-luna}"',
    detail: "Classification profiles (model.decide)",
    doc: "Declare named decision profiles callable via `await model.decide(\"profile\", prompt, [\"a\", \"b\"])`.",
    sortGroup: "1",
  },
  {
    header: "decisions.<profile>",
    insertHeader: "decisions.${1:classifier_default}",
    snippet: '[decisions.${1:classifier_default}]\nmodel = "${2:gpt-6-luna}"\ntop_logprobs = ${3:20}',
    detail: "Detailed decision classifier profile",
    doc: "Full decision profile table with `model`, `adapter`, `top_logprobs`, `temperature`, `store`, and `timeout_ms`.",
    sortGroup: "1",
  },
  {
    header: "fs",
    snippet: '[fs]\n${1:workspace} = "${2|read,readwrite|}"',
    detail: "Virtual-root filesystem sandboxing (fs.*)",
    doc: "Map virtual root names to `\"read\"`, `\"readwrite\"`, or an explicit permission list (`read`, `write`, `append`, `exists`, `list`, `stat`, `walk`).",
    sortGroup: "1",
  },
  {
    header: "fs.<root>",
    insertHeader: "fs.${1:workspace}",
    snippet: '[fs.${1:workspace}]\npermissions = ["${2:read}", "${3:list}"]\nmax_file_bytes = ${4:1048576}',
    detail: "Detailed virtual FS root policy",
    doc: "Configure granular `permissions` and `max_file_bytes` for a virtual FS root.",
    sortGroup: "1",
  },
  {
    header: "web",
    snippet: '[web]\nsearch = ${1:true}\nfetch = ["${2:api.example.com}"]',
    detail: "Web search & HTTP fetch shorthand",
    doc: "Shorthand web capability policy: `search = true | <cap>` and `fetch = [\"domain.com\"] | true`.",
    sortGroup: "1",
  },
  {
    header: "web.search",
    snippet: "[web.search]\nenabled = ${1:true}\nmax_results_cap = ${2:5}",
    detail: "Web search capability (web.search)",
    doc: "Enable `web.search` and cap `max_results_cap` (default 5).",
    sortGroup: "1",
  },
  {
    header: "web.fetch",
    snippet: '[web.fetch]\ndomains = ["${1:api.example.com}"]\nmethods = ["${2:GET}"]',
    detail: "SSRF-protected HTTP fetch (web.fetch)",
    doc: "Allowlist `domains`, HTTP `methods`, `denied_domains`, `block_private_ips`, `max_redirects`, `max_response_bytes`, and `timeout_ms`.",
    sortGroup: "1",
  },
  {
    header: "env",
    snippet: '[env]\nallow = ["${1:API_KEY}"]',
    detail: "Environment variable allowlist (sys.env)",
    doc: "Restrict `sys.env(\"VAR\")` to an explicit list of environment variable names.",
    sortGroup: "1",
  },
  {
    header: "shell",
    snippet: '[shell]\n${1:git_status} = "${2:git status --porcelain}"',
    detail: "Pre-approved shell command templates (shell.run)",
    doc: "Shorthand shell command profiles callable via `shell.run(\"profile\", args)`.",
    sortGroup: "1",
  },
  {
    header: "shell.<profile>",
    insertHeader: "shell.${1:run_cmd}",
    snippet: '[shell.${1:run_cmd}]\ncommand = "${2:echo ${msg}}"\ncwd = "${3:workspace}"\nargs = { ${4:msg} = "string" }',
    detail: "Detailed shell profile with typed args",
    doc: "Define a shell template with `command`, `cwd`, typed `args`, `env_allowlist`, `shell`, `timeout_ms`, and output byte caps.",
    sortGroup: "1",
  },
  {
    header: "tools.<name>",
    insertHeader: "tools.${1:my_tool}",
    snippet: '[tools.${1:my_tool}]\nargs = { ${2:input} = "string" }\nreturns = { ${3:ok} = "bool" }',
    detail: "Typed host JS tool (tool.<name>)",
    doc: "Declare a host JS tool callable via `tool.<name>(args)` with typed `args`, `returns`, `description`, and `timeout_ms`.",
    sortGroup: "1",
  },
  {
    header: "mcp.<server>.<tool>",
    insertHeader: "mcp.${1:server}.${2:tool}",
    snippet: '[mcp.${1:server}.${2:tool}]\nargs = { ${3:id} = "string" }\nreturns = { ${4:result} = "string" }',
    detail: "Typed MCP server tool (mcp.<server>.<tool>)",
    doc: "Declare an MCP tool callable via `await mcp.<server>.<tool>(args)` with typed `args`, `returns`, and `timeout_ms`.",
    sortGroup: "1",
  },
  {
    header: "limits",
    snippet: "[limits]\nmax_steps = ${1:100000}\nmax_call_depth = ${2:64}\nmax_effects_total = ${3:64}",
    detail: "Deterministic interpreter execution limits",
    doc: "Override logical execution limits (`max_steps`, `max_call_depth`, `max_memory_bytes`, `max_effects_total`, etc.).",
    sortGroup: "2",
  },
  {
    header: "workflow",
    snippet: '[workflow]\nprompt = """\n${1:Describe what this SPL module should do.}\n"""',
    detail: "Embedded workflow prompt for spl translate / spl run",
    doc: "Configure `[workflow]` with `prompt`, optional `output`, `catalog`, `model`, `max_attempts`, and `temperature`.",
    sortGroup: "2",
  },
  {
    header: "workflow.inputs",
    snippet: '[workflow.inputs]\n${1:input_name} = "${2:value}"',
    detail: "Default input values for spl run",
    doc: "Default values automatically bound to SPL `input` declarations or module function parameters.",
    sortGroup: "2",
  },
  {
    header: "workflows",
    arrayTable: true,
    snippet: '[[workflows]]\noutput = "${1:src/module.spl}"\ncatalog = "${2:src/module.toml}"\nprompt = """\n${3:Describe this module.}\n"""',
    detail: "Multi-file ordered workflow step ([[workflows]])",
    doc: "Add an ordered multi-file translation step; earlier steps' `pub` exports are automatically available via `use self::<submod>`.",
    sortGroup: "2",
  },
  {
    header: "package",
    snippet: '[package]\nname = "${1:my_app}"\nversion = "${2:0.1.0}"\nkind = "${3|app,lib|}"\nspl_version = "5"',
    detail: "SPL app or library package metadata",
    doc: "Package identity (`name`, `version`, `kind = \"app\" | \"lib\"`, `spl_version = \"5\"`, `description`, `license`).",
    sortGroup: "1",
  },
  {
    header: "entry",
    snippet: '[entry]\nfile = "${1:src/main.spl}"',
    detail: "App package entry point for spl run / check / build",
    doc: "Declares the runnable entry `.spl` file (`file`), optional default function (`fn`), and `[entry.inputs]` for an app package.",
    sortGroup: "1",
  },
  {
    header: "entry.inputs",
    snippet: '[entry.inputs]\n${1:input_name} = "${2:value}"',
    detail: "Default inputs / arguments for app [entry]",
    doc: "Default input values automatically passed when running `spl run` on this app package.",
    sortGroup: "1",
  },
  {
    header: "exports",
    snippet: '[exports]\nmodules = ["${1:src/my_lib.spl}"]',
    detail: "Exported modules for library packages (kind = \"lib\")",
    doc: "Explicit list of `.spl` module files exported by a library package.",
    sortGroup: "3",
  },
  {
    header: "dependencies.<name>",
    insertHeader: "dependencies.${1:pkg_name}",
    snippet: '[dependencies.${1:pkg_name}]\npath = "${2:./packages/pkg_name}"',
    detail: "External dependency (pure by default)",
    doc: "Declare a local `path`, `git`, or registry `version` dependency. Defaults to 0 capabilities until granted.",
    sortGroup: "3",
  },
  {
    header: "dependencies.<name>.grant",
    insertHeader: "dependencies.${1:pkg_name}.grant",
    snippet: '[dependencies.${1:pkg_name}.grant]\ntools = ["${2:tool_name}"]',
    detail: "Attenuated dependency JS tool grants",
    doc: "Grant specific host JS tools to a dependency.",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.models",
    insertHeader: "dependencies.${1:pkg_name}.grant.models",
    snippet: '[dependencies.${1:pkg_name}.grant.models]\n${2:default} = "${3:default}"',
    detail: "Grant & remap model profiles to dependency",
    doc: "Map `<dep_profile> = \"<host_profile>\"` to grant attenuated model access.",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.decisions",
    insertHeader: "dependencies.${1:pkg_name}.grant.decisions",
    snippet: '[dependencies.${1:pkg_name}.grant.decisions]\n${2:classifier_default} = "${3:classifier_default}"',
    detail: "Grant & remap decision profiles to dependency",
    doc: "Map `<dep_profile> = \"<host_profile>\"` to grant attenuated decision access.",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.fs",
    insertHeader: "dependencies.${1:pkg_name}.grant.fs",
    snippet: '[dependencies.${1:pkg_name}.grant.fs]\n${2:workspace} = "${3|read,readwrite|}"',
    detail: "Grant attenuated FS roots to dependency",
    doc: "Grant a dependency read or readwrite access to a host FS root (or remap via `{ root = \"...\", permissions = \"read\" }`).",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.web",
    insertHeader: "dependencies.${1:pkg_name}.grant.web",
    snippet: "[dependencies.${1:pkg_name}.grant.web]\nsearch = ${2:true}",
    detail: "Grant web.search / web.fetch to dependency",
    doc: "Grant `search` and/or `fetch` capabilities to a dependency.",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.web.fetch",
    insertHeader: "dependencies.${1:pkg_name}.grant.web.fetch",
    snippet: '[dependencies.${1:pkg_name}.grant.web.fetch]\ndomains = ["${2:api.example.com}"]\nmethods = ["${3:GET}"]',
    detail: "Grant attenuated web.fetch domains & methods",
    doc: "Grant specific `domains` and HTTP `methods` to a dependency (must stay within host policy).",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.env",
    insertHeader: "dependencies.${1:pkg_name}.grant.env",
    snippet: '[dependencies.${1:pkg_name}.grant.env]\nallow = ["${2:API_KEY}"]',
    detail: "Grant env variables to dependency",
    doc: "Allow a dependency to read specific environment variables via `sys.env`.",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.shell",
    insertHeader: "dependencies.${1:pkg_name}.grant.shell",
    snippet: '[dependencies.${1:pkg_name}.grant.shell]\n${2:dep_cmd} = "${3:host_cmd}"',
    detail: "Grant & remap shell profiles to dependency",
    doc: "Map `<dep_profile> = \"<host_profile>\"` to grant shell execution.",
    sortGroup: "4",
  },
  {
    header: "dependencies.<name>.grant.mcp",
    insertHeader: "dependencies.${1:pkg_name}.grant.mcp",
    snippet: '[dependencies.${1:pkg_name}.grant.mcp]\n${2:server} = ["${3:tool_name}"]',
    detail: "Grant MCP tools to dependency",
    doc: "Map `<server> = [\"tool1\", ...]` to grant specific MCP tools to a dependency.",
    sortGroup: "4",
  },
];

/**
 * Keys valid inside each section kind.
 */
const SECTION_KEYS = {
  workflow: [
    { key: "prompt", snippet: 'prompt = """\n${1:Describe the workflow.}\n"""', detail: "string", doc: "Natural-language specification translated to SPL via `spl translate`." },
    { key: "output", snippet: 'output = "${1:workflow.spl}"', detail: "string", doc: "Output `.spl` file path (sidecars default to `<stem>.spl`)." },
    { key: "catalog", snippet: 'catalog = "${1:workflow.toml}"', detail: "string", doc: "Optional explicit per-file capability catalog path." },
    { key: "model", snippet: 'model = "${1:gpt-6-luna}"', detail: "string", doc: "Translator model ID override for `spl translate`." },
    { key: "max_attempts", snippet: "max_attempts = ${1:3}", detail: "int (default: 3)", doc: "Max compile-repair attempts during `spl translate`." },
    { key: "temperature", snippet: "temperature = ${1:0}", detail: "float", doc: "Optional translator sampling temperature." },
  ],
  package: [
    { key: "name", snippet: 'name = "${1:my_app}"', detail: "string", doc: "SPL package name (lowercase snake_case identifier)." },
    { key: "version", snippet: 'version = "${1:0.1.0}"', detail: "semver string", doc: "Package semantic version." },
    { key: "kind", snippet: 'kind = "${1|app,lib|}"', detail: '"app" | "lib"', doc: 'Package kind: `"app"` (runnable via `[entry]`) or `"lib"` (reusable library exporting `[exports].modules`).' },
    { key: "spl_version", snippet: 'spl_version = "5"', detail: '"5"', doc: "Target SPL specification version (\"5\")." },
    { key: "description", snippet: 'description = "${1:SPL v5 package}"', detail: "string", doc: "Short human-readable package description." },
    { key: "license", snippet: 'license = "${1:MIT}"', detail: "string", doc: "SPDX license identifier." },
  ],
  entry: [
    { key: "file", snippet: 'file = "${1:src/main.spl}"', detail: "string (required)", doc: "Relative path to the app's entry `.spl` source file." },
    { key: "fn", snippet: 'fn = "${1:main}"', detail: "string (optional)", doc: "Optional default exported function name to invoke on `spl run`." },
  ],
  exports: [
    { key: "modules", snippet: 'modules = ["${1:src/my_pkg.spl}"]', detail: "string[]", doc: "List of exported `.spl` module paths relative to `spl.toml`." },
  ],
  models_profile: [
    { key: "model", snippet: 'model = "${1:gpt-6-luna}"', detail: "string (required)", doc: "OpenAI model identifier (e.g. `gpt-6-luna`, `gpt-5`)." },
    { key: "max_output_tokens", snippet: "max_output_tokens = ${1:4096}", detail: "int (default: 4096)", doc: "Maximum output tokens generated per `model.ask` call." },
    { key: "strict_schema", snippet: "strict_schema = ${1|true,false|}", detail: "bool (default: true)", doc: "Enforce OpenAI strict JSON Schema mode on `model.ask[T]` return types." },
    { key: "temperature", snippet: "temperature = ${1:0}", detail: "float", doc: "Optional sampling temperature (omit for reasoning models)." },
    { key: "store", snippet: "store = ${1|false,true|}", detail: "bool (default: false)", doc: "Whether provider may store request/response pairs." },
    { key: "timeout_ms", snippet: "timeout_ms = ${1:60000}", detail: "int (ms)", doc: "HTTP request timeout in milliseconds." },
  ],
  decisions_profile: [
    { key: "model", snippet: 'model = "${1:gpt-6-luna}"', detail: "string (required)", doc: "Model identifier for `model.decide` classification." },
    { key: "adapter", snippet: 'adapter = "${1:openai_logprobs}"', detail: "string", doc: "Decision adapter backend (`openai_logprobs`)." },
    { key: "top_logprobs", snippet: "top_logprobs = ${1:20}", detail: "int (default: 20)", doc: "Number of top logprobs inspected for confidence scoring." },
    { key: "temperature", snippet: "temperature = ${1:0}", detail: "float", doc: "Optional sampling temperature." },
    { key: "store", snippet: "store = ${1|false,true|}", detail: "bool", doc: "Whether provider may store request/response pairs." },
    { key: "timeout_ms", snippet: "timeout_ms = ${1:30000}", detail: "int (ms)", doc: "Request timeout in milliseconds." },
  ],
  fs_root: [
    { key: "permissions", snippet: 'permissions = ["${1:read}", "${2:list}"]', detail: 'string | string[]', doc: 'Allowed FS operations: `"read"`, `"readwrite"`, or array of `read`, `write`, `append`, `exists`, `list`, `stat`, `walk`.' },
    { key: "max_file_bytes", snippet: "max_file_bytes = ${1:1048576}", detail: "int (default: 1048576)", doc: "Maximum file read/write size in bytes (1 MB default)." },
  ],
  web: [
    { key: "search", snippet: "search = ${1:true}", detail: "bool | int", doc: "Enable `web.search` (`true` for cap 5, or explicit integer `max_results_cap`)." },
    { key: "fetch", snippet: 'fetch = ["${1:api.example.com}"]', detail: "bool | string[]", doc: "Enable `web.fetch` for specific domains (or `true` for wildcard `*`)." },
  ],
  web_search: [
    { key: "enabled", snippet: "enabled = ${1|true,false|}", detail: "bool", doc: "Enable or disable `web.search`." },
    { key: "max_results_cap", snippet: "max_results_cap = ${1:5}", detail: "int (default: 5)", doc: "Upper bound on results returned per `web.search` call." },
  ],
  web_fetch: [
    { key: "domains", snippet: 'domains = ["${1:api.example.com}"]', detail: "string[]", doc: "Allowlisted hostnames or wildcard patterns (e.g. `*.github.com`, `*`). Alias: `allowed_domains`." },
    { key: "methods", snippet: 'methods = ["${1:GET}", "${2:HEAD}"]', detail: "WebMethod[]", doc: "Allowed HTTP methods (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`). Alias: `allowed_methods`." },
    { key: "enabled", snippet: "enabled = ${1|true,false|}", detail: "bool", doc: "Explicitly enable or disable `web.fetch` (auto-enabled when `domains` is non-empty)." },
    { key: "denied_domains", snippet: 'denied_domains = ["${1:internal.example.com}"]', detail: "string[]", doc: "Explicitly denied hostnames/patterns (takes precedence over `domains`)." },
    { key: "block_private_ips", snippet: "block_private_ips = ${1|true,false|}", detail: "bool (default: true)", doc: "Block loopback, RFC1918 private, link-local, and cloud metadata IPs on initial URL and every redirect hop." },
    { key: "max_redirects", snippet: "max_redirects = ${1:3}", detail: "int (default: 3)", doc: "Maximum HTTP 3xx redirect hops followed." },
    { key: "max_response_bytes", snippet: "max_response_bytes = ${1:524288}", detail: "int (default: 524288)", doc: "Maximum response body size in bytes (512 KB default)." },
    { key: "timeout_ms", snippet: "timeout_ms = ${1:30000}", detail: "int (ms)", doc: "HTTP request timeout in milliseconds." },
    { key: "allowed_domains", snippet: 'allowed_domains = ["${1:api.example.com}"]', detail: "string[] (alias)", doc: "Canonical alias for `domains`." },
    { key: "allowed_methods", snippet: 'allowed_methods = ["${1:GET}", "${2:HEAD}"]', detail: "WebMethod[] (alias)", doc: "Canonical alias for `methods`." },
  ],
  env: [
    { key: "allow", snippet: 'allow = ["${1:API_KEY}"]', detail: "string[]", doc: "Exact environment variable names readable via `sys.env(name)`." },
  ],
  shell_profile: [
    { key: "command", snippet: 'command = "${1:git status -- ${path}}"', detail: "string (required)", doc: "Pre-approved command template; `${param}` placeholders are safely shell-quoted." },
    { key: "cwd", snippet: 'cwd = "${1:workspace}"', detail: "string (default: workspace)", doc: "Virtual FS root used as working directory. Alias: `cwd_root`." },
    { key: "args", snippet: 'args = { ${1:path} = "string" }', detail: "table", doc: "Shorthand typed parameter schema (use `\"param?\"` for optional args)." },
    { key: "env_allowlist", snippet: 'env_allowlist = ["${1:PATH}"]', detail: "string[]", doc: "Host environment variables forwarded to the child process." },
    { key: "shell", snippet: 'shell = "${1|powershell,posix,cmd|}"', detail: '"powershell" | "posix" | "cmd"', doc: "Explicit shell dialect for quoting & execution." },
    { key: "timeout_ms", snippet: "timeout_ms = ${1:15000}", detail: "int (default: 15000)", doc: "Command timeout in milliseconds." },
    { key: "max_stdout_bytes", snippet: "max_stdout_bytes = ${1:65536}", detail: "int (default: 65536)", doc: "Maximum captured stdout bytes." },
    { key: "max_stderr_bytes", snippet: "max_stderr_bytes = ${1:65536}", detail: "int (default: 65536)", doc: "Maximum captured stderr bytes." },
    { key: "cmd", snippet: 'cmd = "${1:echo ${msg}}"', detail: "string (alias)", doc: "Alias for `command`." },
    { key: "cwd_root", snippet: 'cwd_root = "${1:workspace}"', detail: "string (alias)", doc: "Canonical alias for `cwd`." },
    { key: "params_schema", snippet: "params_schema = { type = \"object\" }", detail: "JSON Schema", doc: "Full JSON Schema alternative to shorthand `args`." },
  ],
  tool_sig: [
    { key: "args", snippet: 'args = { ${1:input} = "string" }', detail: "table", doc: "Shorthand typed argument schema (e.g. `{ id = \"string\", limit? = \"int\" }`)." },
    { key: "returns", snippet: 'returns = { ${1:result} = "string" }', detail: "table | string", doc: "Shorthand typed return schema validated at the host boundary." },
    { key: "description", snippet: 'description = "${1:Describe what this tool does}"', detail: "string", doc: "Optional description injected into `spl translate` prompts." },
    { key: "timeout_ms", snippet: "timeout_ms = ${1:10000}", detail: "int (default: 10000)", doc: "Tool execution timeout in milliseconds." },
    { key: "params_schema", snippet: 'params_schema = { type = "object" }', detail: "JSON Schema", doc: "Full JSON Schema alternative to shorthand `args`." },
    { key: "result_schema", snippet: 'result_schema = { type = "object" }', detail: "JSON Schema", doc: "Full JSON Schema alternative to shorthand `returns`." },
  ],
  limits: [
    { key: "max_steps", snippet: "max_steps = ${1:100000}", detail: "int (default: 100000)", doc: "Maximum interpreter execution steps." },
    { key: "max_call_depth", snippet: "max_call_depth = ${1:64}", detail: "int (default: 64)", doc: "Maximum active call stack depth." },
    { key: "max_memory_bytes", snippet: "max_memory_bytes = ${1:16777216}", detail: "int (default: 16 MB)", doc: "Logical memory cap in bytes." },
    { key: "max_state_bytes", snippet: "max_state_bytes = ${1:1048576}", detail: "int (default: 1 MB)", doc: "Maximum serialized durable state size in bytes." },
    { key: "max_effects_total", snippet: "max_effects_total = ${1:64}", detail: "int (default: 64)", doc: "Total external effect calls allowed per run." },
    { key: "max_model_ask", snippet: "max_model_ask = ${1:16}", detail: "int (default: 16)", doc: "Max `model.ask` calls per run." },
    { key: "max_model_decide", snippet: "max_model_decide = ${1:32}", detail: "int (default: 32)", doc: "Max `model.decide` calls per run." },
    { key: "max_web_search", snippet: "max_web_search = ${1:16}", detail: "int (default: 16)", doc: "Max `web.search` calls per run." },
    { key: "max_web_fetch", snippet: "max_web_fetch = ${1:16}", detail: "int (default: 16)", doc: "Max `web.fetch` calls per run." },
    { key: "max_fs_ops", snippet: "max_fs_ops = ${1:32}", detail: "int (default: 32)", doc: "Max `fs.*` calls per run." },
    { key: "max_shell_ops", snippet: "max_shell_ops = ${1:8}", detail: "int (default: 8)", doc: "Max `shell.run` calls per run." },
    { key: "max_tool_ops", snippet: "max_tool_ops = ${1:32}", detail: "int (default: 32)", doc: "Max `tool.*` calls per run." },
    { key: "max_mcp_ops", snippet: "max_mcp_ops = ${1:32}", detail: "int (default: 32)", doc: "Max `mcp.*` calls per run." },
  ],
  dep_entry: [
    { key: "path", snippet: 'path = "${1:./packages/my_pkg}"', detail: "string", doc: "Local relative path to dependency package directory." },
    { key: "version", snippet: 'version = "${1:0.1.0}"', detail: "string", doc: "Exact package version from a sparse registry." },
    { key: "git", snippet: 'git = "${1:https://github.com/org/repo.git}"', detail: "string", doc: "Git repository URL." },
    { key: "tag", snippet: 'tag = "${1:v0.1.0}"', detail: "string", doc: "Pinned Git tag." },
    { key: "rev", snippet: 'rev = "${1:commit_sha}"', detail: "string", doc: "Pinned Git commit SHA." },
    { key: "branch", snippet: 'branch = "${1:main}"', detail: "string", doc: "Git branch name." },
    { key: "registry", snippet: 'registry = "${1:./registry}"', detail: "string", doc: "Sparse registry directory or HTTP URL." },
  ],
  dep_grant: [
    { key: "tools", snippet: 'tools = ["${1:tool_name}"]', detail: "string[]", doc: "Host JS tool names granted to this dependency." },
  ],
  dep_grant_web: [
    { key: "search", snippet: "search = ${1:true}", detail: "bool | int", doc: "Grant `web.search` (boolean or capped integer)." },
    { key: "fetch", snippet: 'fetch = ["${1:api.example.com}"]', detail: "bool | string[]", doc: "Grant `web.fetch` for listed domains." },
  ],
  dep_grant_web_fetch: [
    { key: "domains", snippet: 'domains = ["${1:api.example.com}"]', detail: "string[]", doc: "Attenuated `web.fetch` domains granted to this dependency." },
    { key: "methods", snippet: 'methods = ["${1:GET}"]', detail: "WebMethod[]", doc: "Attenuated HTTP methods granted to this dependency." },
  ],
};

/**
 * Classifies a TOML header path (e.g. "web.fetch", "models.fast", "dependencies.foo.grant.models").
 */
function classifySection(header) {
  if (!header) return { kind: "root", parts: [] };
  const h = header.trim();
  if (h === "workflow" || h === "workflows") return { kind: "workflow", parts: [h] };
  if (h === "workflow.inputs") return { kind: "workflow_inputs", parts: ["workflow", "inputs"] };
  if (h === "package") return { kind: "package", parts: ["package"] };
  if (h === "entry") return { kind: "entry", parts: ["entry"] };
  if (h === "entry.inputs") return { kind: "entry_inputs", parts: ["entry", "inputs"] };
  if (h === "exports") return { kind: "exports", parts: ["exports"] };
  if (h === "models") return { kind: "models", parts: ["models"] };
  if (h.startsWith("models.")) return { kind: "models_profile", parts: h.split(".") };
  if (h === "decisions") return { kind: "decisions", parts: ["decisions"] };
  if (h.startsWith("decisions.")) return { kind: "decisions_profile", parts: h.split(".") };
  if (h === "fs" || h === "fs_roots") return { kind: "fs", parts: [h] };
  if (h.startsWith("fs.") || h.startsWith("fs_roots.")) return { kind: "fs_root", parts: h.split(".") };
  if (h === "web") return { kind: "web", parts: ["web"] };
  if (h === "web.search") return { kind: "web_search", parts: ["web", "search"] };
  if (h === "web.fetch") return { kind: "web_fetch", parts: ["web", "fetch"] };
  if (h === "env") return { kind: "env", parts: ["env"] };
  if (h === "shell" || h === "shell_profiles") return { kind: "shell", parts: [h] };
  if (h.startsWith("shell.") || h.startsWith("shell_profiles.")) return { kind: "shell_profile", parts: h.split(".") };
  if (h.startsWith("tools.") || h.startsWith("js_tools.")) return { kind: "tool_sig", parts: h.split(".") };
  if (h.startsWith("mcp.") && h.split(".").length >= 3) return { kind: "tool_sig", parts: h.split(".") };
  if (h === "limits") return { kind: "limits", parts: ["limits"] };
  if (/^dependencies\.[^.]+$/.test(h)) return { kind: "dep_entry", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant$/.test(h)) return { kind: "dep_grant", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.models$/.test(h)) return { kind: "dep_grant_models", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.decisions$/.test(h)) return { kind: "dep_grant_decisions", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.fs$/.test(h)) return { kind: "dep_grant_fs", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.web$/.test(h)) return { kind: "dep_grant_web", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.web\.fetch$/.test(h)) return { kind: "dep_grant_web_fetch", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.env$/.test(h)) return { kind: "env", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.shell$/.test(h)) return { kind: "dep_grant_shell", parts: h.split(".") };
  if (/^dependencies\.[^.]+\.grant\.mcp$/.test(h)) return { kind: "dep_grant_mcp", parts: h.split(".") };
  return { kind: "unknown", parts: h.split(".") };
}

function parseInlineTableKeys(val) {
  const keys = [];
  const innerMatch = /\{([\s\S]*)\}/.exec(val);
  if (!innerMatch) return keys;
  const body = innerMatch[1];
  const re = /(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_?]*))\s*=\s*("[^"]*"|\{[^}]*\}|\[[^\]]*\]|[^,}]+)/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const rawKey = m[1] || m[2];
    const optional = rawKey.endsWith("?");
    const name = optional ? rawKey.slice(0, -1) : rawKey;
    const rawType = m[3].trim().replace(/^"|"$/g, "");
    keys.push({ name, optional, type: rawType });
  }
  return keys;
}

/**
 * Lightweight parser that extracts declared capability names & details (models, decisions, fs roots,
 * web.fetch domains/methods, env vars, shell profiles, tools, mcp servers/tools, dependencies) from a TOML string.
 * Designed to stay resilient on partially-typed / incomplete TOML buffers.
 */
function extractDeclaredCapabilities(tomlText) {
  const result = {
    models: new Map(), // profile -> model id
    decisions: new Map(), // profile -> model id
    fsRoots: new Map(), // root -> shorthand/desc
    fsRootPerms: new Map(), // root -> string[]
    webSearch: false,
    webFetchEnabled: false,
    webFetchDomains: [],
    webFetchMethods: [],
    envAllow: [],
    shellProfiles: [],
    shellDetails: new Map(), // profile -> { command?, cwd?, args: [{ name, optional, type }] }
    jsTools: [],
    toolDetails: new Map(), // name -> { args: [...], returns?: string, description?: string }
    mcpTools: new Map(), // server -> Set(tool)
    mcpDetails: new Map(), // `${server}.${tool}` -> { server, tool, args: [...], returns?: string, description?: string }
    dependencies: new Map(), // depName -> { path?: string }
  };

  const READ_PERMS = ["read", "exists", "list", "stat", "walk"];
  const RW_PERMS = ["read", "write", "append", "exists", "list", "stat", "walk"];

  const ensureToolDetail = (name) => {
    if (!result.toolDetails.has(name)) {
      result.toolDetails.set(name, { args: [], returns: undefined, description: undefined });
    }
    return result.toolDetails.get(name);
  };
  const ensureMcpDetail = (srv, tool) => {
    const k = `${srv}.${tool}`;
    if (!result.mcpDetails.has(k)) {
      result.mcpDetails.set(k, { server: srv, tool, args: [], returns: undefined, description: undefined });
    }
    return result.mcpDetails.get(k);
  };
  const ensureShellDetail = (prof) => {
    if (!result.shellDetails.has(prof)) {
      result.shellDetails.set(prof, { command: undefined, cwd: "workspace", args: [] });
    }
    return result.shellDetails.get(prof);
  };

  const lines = String(tomlText || "").split(/\r?\n/);
  let currentHeader = "";
  let inMultiline = false;

  for (const rawLine of lines) {
    if (inMultiline) {
      if (rawLine.includes('"""')) inMultiline = false;
      continue;
    }
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) continue;

    // Detect triple-quote multiline open (not closed on same line)
    const tqIdx = stripped.indexOf('"""');
    if (tqIdx !== -1 && stripped.indexOf('"""', tqIdx + 3) === -1) {
      inMultiline = true;
      continue;
    }

    const hdrMatch = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(stripped);
    if (hdrMatch) {
      currentHeader = hdrMatch[1].trim();
      const parts = currentHeader.split(".");
      if (parts[0] === "models" && parts.length === 2) {
        if (!result.models.has(parts[1])) result.models.set(parts[1], "gpt-6-luna");
      } else if (parts[0] === "decisions" && parts.length === 2) {
        if (!result.decisions.has(parts[1])) result.decisions.set(parts[1], "gpt-6-luna");
      } else if ((parts[0] === "fs" || parts[0] === "fs_roots") && parts.length === 2) {
        if (!result.fsRoots.has(parts[1])) {
          result.fsRoots.set(parts[1], "read");
          result.fsRootPerms.set(parts[1], [...READ_PERMS]);
        }
      } else if ((parts[0] === "shell" || parts[0] === "shell_profiles") && parts.length === 2) {
        if (!result.shellProfiles.includes(parts[1])) result.shellProfiles.push(parts[1]);
        ensureShellDetail(parts[1]);
      } else if ((parts[0] === "tools" || parts[0] === "js_tools") && parts.length === 2) {
        if (!result.jsTools.includes(parts[1])) result.jsTools.push(parts[1]);
        ensureToolDetail(parts[1]);
      } else if (parts[0] === "mcp" && parts.length >= 3) {
        const srv = parts[1];
        const tool = parts.slice(2).join(".");
        if (!result.mcpTools.has(srv)) result.mcpTools.set(srv, new Set());
        result.mcpTools.get(srv).add(tool);
        ensureMcpDetail(srv, tool);
      } else if (parts[0] === "dependencies" && parts.length === 2) {
        if (!result.dependencies.has(parts[1])) result.dependencies.set(parts[1], {});
      }
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(stripped);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    const val = kvMatch[2].trim();
    const strValMatch = /^"([^"]*)"$/.exec(val);
    const arrStrings = [];
    if (val.startsWith("[")) {
      const re = /"([^"]*)"/g;
      let m;
      while ((m = re.exec(val)) !== null) arrStrings.push(m[1]);
    }

    if (currentHeader === "models" && strValMatch) {
      result.models.set(key, strValMatch[1]);
    } else if (currentHeader.startsWith("models.") && key === "model" && strValMatch) {
      result.models.set(currentHeader.slice("models.".length), strValMatch[1]);
    } else if (currentHeader === "decisions" && strValMatch) {
      result.decisions.set(key, strValMatch[1]);
    } else if (currentHeader.startsWith("decisions.") && key === "model" && strValMatch) {
      result.decisions.set(currentHeader.slice("decisions.".length), strValMatch[1]);
    } else if (currentHeader === "fs" || currentHeader === "fs_roots") {
      const desc = strValMatch ? strValMatch[1] : val;
      result.fsRoots.set(key, desc);
      if (desc === "read" || desc === "ro") result.fsRootPerms.set(key, [...READ_PERMS]);
      else if (desc === "readwrite" || desc === "rw" || desc === "write") result.fsRootPerms.set(key, [...RW_PERMS]);
      else if (arrStrings.length > 0) result.fsRootPerms.set(key, arrStrings);
    } else if ((currentHeader.startsWith("fs.") || currentHeader.startsWith("fs_roots.")) && key === "permissions") {
      const rootName = currentHeader.split(".")[1];
      if (strValMatch && (strValMatch[1] === "read" || strValMatch[1] === "ro")) {
        result.fsRoots.set(rootName, "read");
        result.fsRootPerms.set(rootName, [...READ_PERMS]);
      } else if (strValMatch && (strValMatch[1] === "readwrite" || strValMatch[1] === "rw")) {
        result.fsRoots.set(rootName, "readwrite");
        result.fsRootPerms.set(rootName, [...RW_PERMS]);
      } else if (arrStrings.length > 0) {
        result.fsRoots.set(rootName, arrStrings.join(", "));
        result.fsRootPerms.set(rootName, arrStrings);
      }
    } else if ((currentHeader === "web" && key === "search" && val === "true") || (currentHeader === "web.search" && key === "enabled" && val === "true")) {
      result.webSearch = true;
    } else if (currentHeader === "web" && key === "fetch") {
      if (val === "true") {
        result.webFetchEnabled = true;
        result.webFetchDomains.push("*");
      } else if (arrStrings.length > 0) {
        result.webFetchEnabled = true;
        result.webFetchDomains.push(...arrStrings);
      }
    } else if (currentHeader === "web.fetch") {
      if (key === "enabled" && val === "true") result.webFetchEnabled = true;
      if (key === "domains" || key === "allowed_domains") {
        if (arrStrings.length > 0) result.webFetchEnabled = true;
        result.webFetchDomains.push(...arrStrings);
      }
      if (key === "methods" || key === "allowed_methods") {
        result.webFetchMethods.push(...arrStrings);
      }
    } else if (currentHeader === "env" && key === "allow") {
      result.envAllow.push(...arrStrings);
    } else if (currentHeader === "shell" || currentHeader === "shell_profiles") {
      if (!result.shellProfiles.includes(key)) result.shellProfiles.push(key);
      const det = ensureShellDetail(key);
      if (strValMatch) det.command = strValMatch[1];
    } else if (currentHeader.startsWith("shell.") || currentHeader.startsWith("shell_profiles.")) {
      const prof = currentHeader.split(".")[1];
      const det = ensureShellDetail(prof);
      if ((key === "command" || key === "cmd") && strValMatch) det.command = strValMatch[1];
      else if ((key === "cwd" || key === "cwd_root") && strValMatch) det.cwd = strValMatch[1];
      else if (key === "args") det.args = parseInlineTableKeys(val);
    } else if (currentHeader.startsWith("tools.") || currentHeader.startsWith("js_tools.")) {
      const tName = currentHeader.split(".")[1];
      const det = ensureToolDetail(tName);
      if (key === "args") det.args = parseInlineTableKeys(val);
      else if (key === "returns") det.returns = val;
      else if (key === "description" && strValMatch) det.description = strValMatch[1];
    } else if (currentHeader.startsWith("mcp.") && currentHeader.split(".").length >= 3) {
      const parts = currentHeader.split(".");
      const det = ensureMcpDetail(parts[1], parts.slice(2).join("."));
      if (key === "args") det.args = parseInlineTableKeys(val);
      else if (key === "returns") det.returns = val;
      else if (key === "description" && strValMatch) det.description = strValMatch[1];
    } else if (currentHeader === "dependencies") {
      const pathMatch = /path\s*=\s*"([^"]+)"/.exec(val);
      result.dependencies.set(key, pathMatch ? { path: pathMatch[1] } : {});
    } else if (/^dependencies\.[^.]+$/.test(currentHeader)) {
      const depName = currentHeader.split(".")[1];
      const dep = result.dependencies.get(depName) || {};
      if (key === "path" && strValMatch) dep.path = strValMatch[1];
      result.dependencies.set(depName, dep);
    }
  }

  result.webFetchDomains = Array.from(new Set(result.webFetchDomains));
  result.webFetchMethods = Array.from(new Set(result.webFetchMethods));
  result.envAllow = Array.from(new Set(result.envAllow));
  return result;
}

/**
 * Finds nearest parent master manifest (`spl.toml` or `catalog.toml`) for a sidecar `.toml` file.
 */
function findParentMasterToml(filePath) {
  if (!filePath) return undefined;
  const abs = path.resolve(filePath);
  const baseLower = path.basename(abs).toLowerCase();
  if (baseLower === "spl.toml" || baseLower === "catalog.toml") return undefined;

  let cur = path.dirname(abs);
  for (let depth = 0; depth < 8; depth++) {
    for (const candidateName of ["spl.toml", "catalog.toml"]) {
      const cand = path.join(cur, candidateName);
      if (cand !== abs && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * Returns true when `filePath` / `text` looks like an SPL catalog, manifest, or sidecar TOML.
 */
function isSplCatalogToml(filePath, text) {
  const base = filePath ? path.basename(filePath).toLowerCase() : "";
  if (base === "catalog.toml" || base === "spl.toml") return true;
  if (!base.endsWith(".toml")) return false;

  // Sidecar next to `<stem>.spl` or inside an SPL project with a parent master manifest
  if (filePath) {
    const stem = path.basename(filePath, path.extname(filePath));
    const siblingSpl = path.join(path.dirname(filePath), `${stem}.spl`);
    if (fs.existsSync(siblingSpl)) return true;
    if (findParentMasterToml(filePath)) return true;
  }

  // Fallback heuristic for untitled/standalone SPL capability TOMLs
  return /^\s*\[\s*(?:workflow|models|decisions|fs|fs_roots|web|web\.fetch|web\.search|shell|tools|mcp|limits|env|exports)\b/m.test(
    String(text || "")
  );
}

/**
 * Inspects cursor position in `text` at (`lineIndex`, `charIndex`) and returns
 * active section header, existing keys in that section, and line prefix/suffix.
 */
function analyzeCursorContext(text, lineIndex, charIndex) {
  const lines = String(text || "").split(/\r?\n/);
  const currentLine = lines[lineIndex] ?? "";
  const prefix = currentLine.slice(0, charIndex);
  const suffix = currentLine.slice(charIndex);

  let sectionHeader = "";
  let inMultiline = false;
  const sectionKeys = new Set();

  for (let i = 0; i < lineIndex; i++) {
    const raw = lines[i];
    if (inMultiline) {
      if (raw.includes('"""')) inMultiline = false;
      continue;
    }
    const stripped = raw.replace(/#.*$/, "").trim();
    if (!stripped) continue;

    const tqIdx = stripped.indexOf('"""');
    if (tqIdx !== -1 && stripped.indexOf('"""', tqIdx + 3) === -1) {
      inMultiline = true;
      continue;
    }

    const hdrMatch = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(stripped);
    if (hdrMatch) {
      sectionHeader = hdrMatch[1].trim();
      sectionKeys.clear();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_-]+)\s*=/.exec(stripped);
    if (kvMatch) {
      sectionKeys.add(kvMatch[1]);
    }
  }

  // Also collect keys below cursor in the same section so we avoid duplicates
  for (let i = lineIndex + 1; i < lines.length; i++) {
    const stripped = lines[i].replace(/#.*$/, "").trim();
    if (!stripped) continue;
    if (/^\[\[?/.test(stripped)) break;
    const kvMatch = /^([A-Za-z0-9_-]+)\s*=/.exec(stripped);
    if (kvMatch) sectionKeys.add(kvMatch[1]);
  }

  return { currentLine, prefix, suffix, sectionHeader, sectionKeys, inMultiline };
}

/**
 * Computes code completion items for an SPL catalog/manifest/sidecar TOML file.
 * Returns an array of plain descriptors:
 * `{ label, kind, insertText, isSnippet, detail, documentation, sortText, replaceStart, replaceEnd }`.
 */
function getCatalogCompletions(text, lineIndex, charIndex, opts = {}) {
  const ctx = analyzeCursorContext(text, lineIndex, charIndex);
  if (ctx.inMultiline) return [];

  // Don't suggest inside a line comment
  let inStr = false;
  for (let i = 0; i < ctx.prefix.length; i++) {
    const ch = ctx.prefix[i];
    if (ch === '"' && ctx.prefix[i - 1] !== "\\") inStr = !inStr;
    if (ch === "#" && !inStr) return [];
  }

  const docCaps = extractDeclaredCapabilities(text);
  let masterCaps = opts.masterCaps || null;
  if (!masterCaps && opts.filePath) {
    const parentMaster = findParentMasterToml(opts.filePath);
    if (parentMaster) {
      try {
        masterCaps = extractDeclaredCapabilities(fs.readFileSync(parentMaster, "utf8"));
      } catch {
        masterCaps = null;
      }
    }
  }

  const { prefix, suffix, sectionHeader, sectionKeys } = ctx;

  // 1. Section header completion: line starts with `[` or `[[`
  const headerMatch = /^(\s*)(\[\[?)([^\]]*)$/.exec(prefix);
  if (headerMatch) {
    const startCol = headerMatch[1].length;
    const isDouble = headerMatch[2] === "[[";
    const typed = headerMatch[3].trim();
    const closeMatch = /^(\]\]?)/.exec(suffix);
    const replaceEnd = charIndex + (closeMatch ? closeMatch[1].length : 0);

    const items = [];
    for (const def of SECTION_DEFINITIONS) {
      if (isDouble && !def.arrayTable) continue;
      if (!isDouble && def.arrayTable && typed && !"workflows".startsWith(typed)) continue;
      const label = def.arrayTable ? `[[${def.header}]]` : `[${def.header}]`;
      items.push({
        label,
        kind: "module",
        insertText: def.snippet,
        isSnippet: true,
        detail: def.detail,
        documentation: def.doc,
        sortText: `${def.sortGroup}_${def.header}`,
        replaceStart: startCol,
        replaceEnd,
      });
    }

    // Dynamic master-ceiling section hints when editing a sidecar
    if (masterCaps) {
      for (const toolName of masterCaps.jsTools) {
        items.push({
          label: `[tools.${toolName}]`,
          kind: "module",
          insertText: `[tools.${toolName}]\nargs = { \${1:arg} = "string" }\nreturns = { \${2:ok} = "bool" }`,
          isSnippet: true,
          detail: "JS tool from master ceiling",
          documentation: `Host JS tool \`tool.${toolName}\` permitted by the master manifest ceiling.`,
          sortText: `0_tools.${toolName}`,
          replaceStart: startCol,
          replaceEnd,
        });
      }
      for (const [srv, tools] of masterCaps.mcpTools.entries()) {
        for (const tName of tools) {
          items.push({
            label: `[mcp.${srv}.${tName}]`,
            kind: "module",
            insertText: `[mcp.${srv}.${tName}]\nargs = { \${1:arg} = "string" }\nreturns = { \${2:result} = "string" }`,
            isSnippet: true,
            detail: "MCP tool from master ceiling",
            documentation: `MCP tool \`mcp.${srv}.${tName}\` permitted by the master manifest ceiling.`,
            sortText: `0_mcp.${srv}.${tName}`,
            replaceStart: startCol,
            replaceEnd,
          });
        }
      }
      for (const prof of masterCaps.shellProfiles) {
        items.push({
          label: `[shell.${prof}]`,
          kind: "module",
          insertText: `[shell.${prof}]\ncommand = "\${1:...}"\ncwd = "workspace"`,
          isSnippet: true,
          detail: "Shell profile from master ceiling",
          documentation: `Shell profile \`shell.${prof}\` permitted by the master manifest ceiling.`,
          sortText: `0_shell.${prof}`,
          replaceStart: startCol,
          replaceEnd,
        });
      }
    }

    return items;
  }

  const sec = classifySection(sectionHeader);

  // 2. Value completion (cursor is after `=`)
  const eqMatch = /^(\s*)([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(prefix);
  if (eqMatch) {
    const key = eqMatch[2];
    const rhs = eqMatch[3];

    // Check whether cursor is inside double quotes `"..."`
    const quoteCount = (rhs.match(/(?<!\\)"/g) || []).length;
    const insideQuotes = quoteCount % 2 === 1;
    let replaceStart = charIndex;
    let replaceEnd = charIndex;
    if (insideQuotes) {
      const lastQuoteIdx = prefix.lastIndexOf('"');
      replaceStart = lastQuoteIdx + 1;
      const nextQuoteRel = suffix.indexOf('"');
      if (nextQuoteRel !== -1 && !suffix.slice(0, nextQuoteRel).includes("\n")) {
        replaceEnd = charIndex + nextQuoteRel;
      }
    } else {
      const tokMatch = /([A-Za-z0-9_.*-]+)$/.exec(rhs);
      if (tokMatch) replaceStart = charIndex - tokMatch[1].length;
    }

    const wrapStr = (v) => (insideQuotes ? v : `"${v}"`);
    const makeVal = (label, insertVal, detail, doc, sortPrefix = "1", isSnippet = false) => ({
      label,
      kind: "value",
      insertText: insertVal,
      isSnippet,
      detail,
      documentation: doc,
      sortText: `${sortPrefix}_${label}`,
      replaceStart,
      replaceEnd,
    });

    // [package] kind = "app" | "lib"
    if (sec.kind === "package" && key === "kind") {
      return [
        makeVal("app", wrapStr("app"), "Runnable application package", "App package with `[entry]` runnable via `spl run`.", "0"),
        makeVal("lib", wrapStr("lib"), "Reusable library package", "Library package exporting modules via `[exports]` for `use <pkg>::...`.", "0"),
      ];
    }

    // Inline table shorthand schema types for `args = { foo = "|" }` / `returns = { ... }`
    if (sec.kind === "tool_sig" || (sec.kind === "shell_profile" && key === "args")) {
      if ((key === "args" || key === "returns") && rhs.includes("{")) {
        return SHORTHAND_SCHEMA_TYPES.map((t) =>
          makeVal(t.label, wrapStr(t.label), "SPL shorthand type", t.doc)
        );
      }
    }

    // [models] or [models.<p>] model = ...
    if (sec.kind === "models" || (sec.kind === "models_profile" && key === "model") || (sec.kind === "workflow" && key === "model")) {
      const models = new Set();
      if (masterCaps) {
        for (const m of masterCaps.models.values()) models.add(m);
      }
      for (const m of KNOWN_MODELS) models.add(m);
      return Array.from(models).map((m, idx) =>
        makeVal(m, wrapStr(m), masterCaps && Array.from(masterCaps.models.values()).includes(m) ? "Model (master ceiling)" : "Model ID", `OpenAI model profile \`${m}\`.`, idx < 2 ? "0" : "1")
      );
    }

    // [decisions] or [decisions.<p>]
    if (sec.kind === "decisions" || (sec.kind === "decisions_profile" && key === "model")) {
      const models = new Set();
      if (masterCaps) {
        for (const m of masterCaps.decisions.values()) models.add(m);
      }
      for (const m of KNOWN_MODELS) models.add(m);
      return Array.from(models).map((m) => makeVal(m, wrapStr(m), "Decision model ID", `Model profile \`${m}\` for \`model.decide\`.`));
    }
    if (sec.kind === "decisions_profile" && key === "adapter") {
      return [makeVal("openai_logprobs", wrapStr("openai_logprobs"), "Decision adapter", "OpenAI logprobs confidence adapter.")];
    }

    // [fs] or [dependencies.<name>.grant.fs]
    if (sec.kind === "fs" || sec.kind === "dep_grant_fs") {
      if (rhs.includes("[")) {
        return FS_PERMISSIONS.map((p) => makeVal(p, wrapStr(p), "FS permission", `Grant \`fs.${p}\` permission.`));
      }
      const items = FS_SHORTHANDS.map((s) =>
        makeVal(
          s,
          wrapStr(s),
          s === "read" || s === "ro" ? "read, exists, list, stat, walk" : "read + write, append",
          s === "read" || s === "ro"
            ? "Read-only virtual FS permissions (`read`, `exists`, `list`, `stat`, `walk`)."
            : "Read-write virtual FS permissions (`read`, `write`, `append`, `exists`, `list`, `stat`, `walk`)."
        )
      );
      if (sec.kind === "dep_grant_fs" && !insideQuotes) {
        for (const hostRoot of docCaps.fsRoots.keys()) {
          items.push(
            makeVal(
              `{ root = "${hostRoot}", permissions = "read" }`,
              `{ root = "${hostRoot}", permissions = "\${1|read,readwrite|}" }`,
              "Remap to host FS root",
              `Remap this dependency's root to host root \`${hostRoot}\`.`,
              "2",
              true
            )
          );
        }
      }
      return items;
    }

    // [fs.<root>] permissions = ...
    if (sec.kind === "fs_root" && key === "permissions") {
      if (rhs.includes("[")) {
        return FS_PERMISSIONS.map((p) => makeVal(p, wrapStr(p), "FS permission", `Allow \`fs.${p}\` on this root.`));
      }
      return FS_SHORTHANDS.map((s) => makeVal(s, wrapStr(s), "FS permission preset", `Preset \`${s}\`.`));
    }

    // [web.fetch] or [dependencies.<name>.grant.web.fetch]
    if (sec.kind === "web_fetch" || sec.kind === "dep_grant_web_fetch") {
      if (key === "methods" || key === "allowed_methods") {
        const list =
          masterCaps && masterCaps.webFetchMethods.length > 0 ? masterCaps.webFetchMethods : HTTP_METHODS;
        return list.map((m) => makeVal(m, wrapStr(m), "HTTP method", `Allow HTTP \`${m}\` requests.`));
      }
      if (key === "domains" || key === "allowed_domains") {
        const suggestions = [];
        if (masterCaps && masterCaps.webFetchDomains.length > 0) {
          for (const d of masterCaps.webFetchDomains) {
            suggestions.push(makeVal(d, wrapStr(d), "Domain (master ceiling)", `Domain allowed by master ceiling: \`${d}\`.`, "0"));
          }
        }
        if (suggestions.length === 0) {
          suggestions.push(makeVal("*", wrapStr("*"), "Wildcard domain", "Allow any public domain (SSRF private IPs still blocked)."));
        }
        return suggestions;
      }
      if (key === "enabled" || key === "block_private_ips") {
        return ["true", "false"].map((b) => makeVal(b, b, "boolean", `Set \`${key} = ${b}\`.`));
      }
    }

    // [web.search]
    if (sec.kind === "web_search" && key === "enabled") {
      return ["true", "false"].map((b) => makeVal(b, b, "boolean", `Enable or disable \`web.search\`.`));
    }

    // [env] allow = [...]
    if (sec.kind === "env" && key === "allow" && masterCaps && masterCaps.envAllow.length > 0) {
      return masterCaps.envAllow.map((v) =>
        makeVal(v, wrapStr(v), "Env var (master ceiling)", `Environment variable allowed by master ceiling.`, "0")
      );
    }

    // [shell.<profile>]
    if (sec.kind === "shell_profile") {
      if (key === "shell") {
        return SHELL_KINDS.map((s) => makeVal(s, wrapStr(s), "Shell dialect", `Execute with \`${s}\` quoting rules.`));
      }
      if (key === "cwd" || key === "cwd_root") {
        const roots = new Set(["workspace", ...docCaps.fsRoots.keys(), ...(masterCaps ? masterCaps.fsRoots.keys() : [])]);
        return Array.from(roots).map((r) => makeVal(r, wrapStr(r), "Virtual FS root", `Run shell command in mounted root \`${r}\`.`));
      }
    }

    // [dependencies.<name>.grant.models] -> host model profiles
    if (sec.kind === "dep_grant_models") {
      return Array.from(docCaps.models.keys()).map((p) =>
        makeVal(p, wrapStr(p), `Host model profile (${docCaps.models.get(p)})`, `Remap dependency profile to host \`[models].${p}\`.`, "0")
      );
    }
    if (sec.kind === "dep_grant_decisions") {
      return Array.from(docCaps.decisions.keys()).map((p) =>
        makeVal(p, wrapStr(p), `Host decision profile (${docCaps.decisions.get(p)})`, `Remap dependency profile to host \`[decisions].${p}\`.`, "0")
      );
    }
    if (sec.kind === "dep_grant_shell") {
      return docCaps.shellProfiles.map((p) =>
        makeVal(p, wrapStr(p), "Host shell profile", `Remap dependency shell profile to host \`[shell.${p}]\`.`, "0")
      );
    }
    if (sec.kind === "dep_grant" && key === "tools") {
      return docCaps.jsTools.map((t) =>
        makeVal(t, wrapStr(t), "Host JS tool", `Grant host tool \`tool.${t}\` to this dependency.`, "0")
      );
    }
    if (sec.kind === "dep_grant_mcp") {
      const srvTools = docCaps.mcpTools.get(key);
      if (srvTools) {
        return Array.from(srvTools).map((t) =>
          makeVal(t, wrapStr(t), `Host MCP tool (mcp.${key}.${t})`, `Grant MCP tool \`mcp.${key}.${t}\` to this dependency.`, "0")
        );
      }
    }

    // Booleans for models_profile / decisions_profile
    if ((sec.kind === "models_profile" || sec.kind === "decisions_profile") && (key === "strict_schema" || key === "store")) {
      return ["true", "false"].map((b) => makeVal(b, b, "boolean", `Set \`${key} = ${b}\`.`));
    }

    return [];
  }

  // 3. Key completion inside an active section (or root-level section suggestions on blank line)
  const keyPrefixMatch = /^(\s*)([A-Za-z0-9_-]*)$/.exec(prefix);
  if (!keyPrefixMatch) return [];
  const keyStart = keyPrefixMatch[1].length;

  const makeKeyItem = (k, snippet, detail, doc, sortPrefix = "1") => ({
    label: k,
    kind: "property",
    insertText: snippet,
    isSnippet: true,
    detail,
    documentation: doc,
    sortText: `${sortPrefix}_${k}`,
    replaceStart: keyStart,
    replaceEnd: charIndex,
  });

  // Root level (before any [section]): suggest section blocks directly!
  if (sec.kind === "root") {
    return SECTION_DEFINITIONS.map((def) => ({
      label: def.arrayTable ? `[[${def.header}]]` : `[${def.header}]`,
      kind: "module",
      insertText: def.snippet,
      isSnippet: true,
      detail: def.detail,
      documentation: def.doc,
      sortText: `${def.sortGroup}_${def.header}`,
      replaceStart: keyStart,
      replaceEnd: charIndex,
    }));
  }

  // Dynamic key suggestions inside shorthand map tables ([models], [decisions], [fs], [dependencies.*.grant.mcp])
  if (sec.kind === "models") {
    const items = [];
    if (masterCaps) {
      for (const [prof, modelId] of masterCaps.models.entries()) {
        if (sectionKeys.has(prof)) continue;
        items.push(makeKeyItem(prof, `${prof} = "\${1:${modelId}}"`, `From master ceiling (${modelId})`, `Model profile \`${prof}\` permitted by the master manifest ceiling.`, "0"));
      }
    }
    for (const defProf of ["default", "fast"]) {
      if (sectionKeys.has(defProf) || (masterCaps && masterCaps.models.has(defProf))) continue;
      items.push(makeKeyItem(defProf, `${defProf} = "\${1:gpt-6-luna}"`, "Model profile", `Declare \`model.ask\` profile \`"${defProf}"\`.`));
    }
    return items;
  }

  if (sec.kind === "decisions") {
    const items = [];
    if (masterCaps) {
      for (const [prof, modelId] of masterCaps.decisions.entries()) {
        if (sectionKeys.has(prof)) continue;
        items.push(makeKeyItem(prof, `${prof} = "\${1:${modelId}}"`, `From master ceiling (${modelId})`, `Decision profile \`${prof}\` permitted by the master manifest ceiling.`, "0"));
      }
    }
    if (!sectionKeys.has("classifier_default") && !(masterCaps && masterCaps.decisions.has("classifier_default"))) {
      items.push(makeKeyItem("classifier_default", 'classifier_default = "${1:gpt-6-luna}"', "Decision profile", 'Declare `model.decide` profile `"classifier_default"`.'));
    }
    return items;
  }

  if (sec.kind === "fs") {
    const items = [];
    if (masterCaps) {
      for (const [root, perm] of masterCaps.fsRoots.entries()) {
        if (sectionKeys.has(root)) continue;
        const defaultPerm = perm === "readwrite" || perm === "rw" ? "readwrite" : "read";
        items.push(makeKeyItem(root, `${root} = "\${1|read,readwrite|}"`, `FS root from master ceiling (${defaultPerm})`, `Virtual FS root \`"${root}"\` permitted by master ceiling.`, "0"));
      }
    }
    for (const [root, perm] of [["workspace", "read"], ["output", "readwrite"], ["data", "read"]]) {
      if (sectionKeys.has(root) || (masterCaps && masterCaps.fsRoots.has(root))) continue;
      items.push(makeKeyItem(root, `${root} = "\${1:${perm}}"`, `Virtual FS root (${perm})`, `Mountable virtual filesystem root \`"${root}"\`.`));
    }
    return items;
  }

  if (sec.kind === "dep_grant_mcp") {
    const items = [];
    for (const [srv, tools] of docCaps.mcpTools.entries()) {
      if (sectionKeys.has(srv)) continue;
      const firstTool = Array.from(tools)[0] || "tool";
      items.push(makeKeyItem(srv, `${srv} = ["\${1:${firstTool}}"]`, "Host MCP server", `Grant tools from host MCP server \`${srv}\`.`, "0"));
    }
    return items;
  }

  const staticKeys = SECTION_KEYS[sec.kind];
  if (staticKeys) {
    return staticKeys
      .filter((entry) => !sectionKeys.has(entry.key))
      .map((entry) => makeKeyItem(entry.key, entry.snippet, entry.detail, entry.doc));
  }

  return [];
}

/**
 * Provides hover documentation for a section header or key at `(lineIndex, charIndex)`.
 */
function getCatalogHover(text, lineIndex, charIndex) {
  const ctx = analyzeCursorContext(text, lineIndex, charIndex);
  const line = ctx.currentLine;

  // Hover on a section header `[web.fetch]`
  const hdrMatch = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
  if (hdrMatch) {
    const rawHdr = hdrMatch[1].trim();
    const sec = classifySection(rawHdr);
    const exact = SECTION_DEFINITIONS.find(
      (d) =>
        d.header === rawHdr ||
        (sec.kind === "models_profile" && d.header === "models.<profile>") ||
        (sec.kind === "decisions_profile" && d.header === "decisions.<profile>") ||
        (sec.kind === "fs_root" && d.header === "fs.<root>") ||
        (sec.kind === "shell_profile" && d.header === "shell.<profile>") ||
        (sec.kind === "tool_sig" && rawHdr.startsWith("tools.") && d.header === "tools.<name>") ||
        (sec.kind === "tool_sig" && rawHdr.startsWith("mcp.") && d.header === "mcp.<server>.<tool>") ||
        (sec.kind === "dep_entry" && d.header === "dependencies.<name>") ||
        (sec.kind === "dep_grant_web_fetch" && d.header === "dependencies.<name>.grant.web.fetch")
    );
    if (exact) {
      return `**[${rawHdr}]** — ${exact.detail}\n\n${exact.doc}`;
    }
  }

  // Hover on a key name before `=`
  const kvMatch = /^(\s*)([A-Za-z0-9_-]+)\s*=/.exec(line);
  if (kvMatch) {
    const start = kvMatch[1].length;
    const end = start + kvMatch[2].length;
    if (charIndex >= start && charIndex <= end) {
      const sec = classifySection(ctx.sectionHeader);
      const list = SECTION_KEYS[sec.kind] || [];
      const found = list.find((k) => k.key === kvMatch[2]);
      if (found) {
        return `**\`${found.key}\`** _(${found.detail})_\n\n${found.doc}`;
      }
    }
  }

  return null;
}

module.exports = {
  SECTION_DEFINITIONS,
  SECTION_KEYS,
  classifySection,
  extractDeclaredCapabilities,
  findParentMasterToml,
  isSplCatalogToml,
  getCatalogCompletions,
  getCatalogHover,
};
