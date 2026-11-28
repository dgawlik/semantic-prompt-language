import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as readline from "node:readline";
import { SplObject, SplRecoverableError, canonicalJsonParse, canonicalJsonStringify } from "../canonical.js";
import { McpToolHandler } from "./tools_adapter.js";

export interface StdioMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpMcpServerConfig {
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

export interface McpServersFile {
  mcpServers?: Record<string, McpServerConfig>;
  [serverName: string]: unknown;
}

function isHttpConfig(cfg: McpServerConfig): cfg is HttpMcpServerConfig {
  return typeof (cfg as HttpMcpServerConfig).url === "string";
}

function expandEnvVars(str: string): string {
  return str.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => process.env[name] ?? "");
}

function expandRecord(rec?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rec) return out;
  for (const [k, v] of Object.entries(rec)) {
    out[k] = expandEnvVars(String(v));
  }
  return out;
}

function toJsonRpcArgs(args: SplObject): Record<string, unknown> {
  return JSON.parse(canonicalJsonStringify(args)) as Record<string, unknown>;
}

function extractMcpToolResult(result: Record<string, unknown>): unknown {
  if (result.isError === true) {
    const content = Array.isArray(result.content) ? result.content : [];
    const firstText = content.find(
      (c): c is { type: string; text: string } =>
        Boolean(c && typeof c === "object" && (c as { type?: string }).type === "text")
    )?.text;
    throw new SplRecoverableError("TOOL_ERROR", firstText ?? "MCP tool returned isError=true", false);
  }

  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }

  const content = Array.isArray(result.content) ? result.content : [];
  const textParts = content
    .filter(
      (c): c is { type: string; text: string } =>
        Boolean(c && typeof c === "object" && (c as { type?: string }).type === "text" && typeof (c as { text?: unknown }).text === "string")
    )
    .map((c) => c.text);

  if (textParts.length === 0) return result;
  const combined = textParts.join("\n").trim();
  try {
    return canonicalJsonParse(combined);
  } catch {
    return combined;
  }
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

class StdioMcpSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private initialized = false;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  private stderrBuf = "";

  constructor(
    private readonly name: string,
    private readonly cfg: StdioMcpServerConfig
  ) {}

  private ensureSpawned(): void {
    if (this.child) return;
    const env = { ...process.env, ...expandRecord(this.cfg.env) };
    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
      cwd: this.cfg.cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf = (this.stderrBuf + chunk.toString("utf8")).slice(-4096);
    });

    child.on("error", (err) => {
      this.failAll(new SplRecoverableError("TOOL_ERROR", `MCP stdio server '${this.name}' spawn error: ${err.message}`, false));
    });

    child.on("exit", (code) => {
      this.failAll(
        new SplRecoverableError(
          "TOOL_ERROR",
          `MCP stdio server '${this.name}' exited (code=${String(code)})${this.stderrBuf ? `: ${this.stderrBuf.trim()}` : ""}`,
          true
        )
      );
      this.child = null;
      this.rl = null;
      this.initialized = false;
    });

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcResponse;
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const waiter = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          waiter.resolve(msg);
        }
      } catch {
        // Ignore non-JSON diagnostic lines written to stdout
      }
    });
  }

  private failAll(err: Error): void {
    for (const [, w] of this.pending) w.reject(err);
    this.pending.clear();
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    this.ensureSpawned();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child!.stdin.write(payload, "utf8", (err) => {
        if (err) {
          this.pending.delete(id);
          reject(new SplRecoverableError("TOOL_ERROR", `Failed writing to MCP '${this.name}': ${err.message}`, true));
        }
      });
    });
  }

  private sendNotification(method: string, params: Record<string, unknown> = {}): void {
    if (!this.child) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n", "utf8");
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    const initResp = await this.sendRequest("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "spl-v5", version: "5.0.0" },
    });
    if (initResp.error) {
      throw new SplRecoverableError(
        "TOOL_ERROR",
        `MCP '${this.name}' initialize failed: ${initResp.error.message ?? "unknown error"}`,
        false
      );
    }
    this.sendNotification("notifications/initialized");
    this.initialized = true;
  }

  async callTool(tool: string, args: SplObject): Promise<unknown> {
    await this.ensureInitialized();
    const resp = await this.sendRequest("tools/call", {
      name: tool,
      arguments: toJsonRpcArgs(args),
    });
    if (resp.error) {
      throw new SplRecoverableError(
        "TOOL_ERROR",
        `MCP '${this.name}.${tool}' error: ${resp.error.message ?? "unknown error"}`,
        true
      );
    }
    return extractMcpToolResult(resp.result ?? {});
  }

  async close(): Promise<void> {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.initialized = false;
    this.pending.clear();
  }
}

class HttpMcpSession {
  private initialized = false;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(
    private readonly name: string,
    private readonly cfg: HttpMcpServerConfig
  ) {}

  private async postJsonRpc(body: Record<string, unknown>): Promise<JsonRpcResponse | null> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...expandRecord(this.cfg.headers),
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const res = await fetch(this.cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 400);
      throw new SplRecoverableError(
        "TOOL_ERROR",
        `MCP HTTP server '${this.name}' returned HTTP ${res.status}: ${errText}`,
        res.status >= 500
      );
    }

    if (res.status === 202 || res.status === 204) return null;
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!text.trim()) return null;

    if (ct.includes("text/event-stream")) {
      // Extract last JSON-RPC message from SSE `data:` frames
      let lastMsg: JsonRpcResponse | null = null;
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            lastMsg = JSON.parse(payload) as JsonRpcResponse;
          } catch {
            // ignore non-JSON SSE comments/pings
          }
        }
      }
      return lastMsg;
    }

    return JSON.parse(text) as JsonRpcResponse;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    const initResp = await this.postJsonRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "spl-v5", version: "5.0.0" },
      },
    });
    if (initResp?.error) {
      throw new SplRecoverableError(
        "TOOL_ERROR",
        `MCP HTTP '${this.name}' initialize failed: ${initResp.error.message ?? "unknown error"}`,
        false
      );
    }
    try {
      await this.postJsonRpc({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    } catch {
      // Some stateless HTTP MCP endpoints don't accept notification-only POSTs
    }
    this.initialized = true;
  }

  async callTool(tool: string, args: SplObject): Promise<unknown> {
    await this.ensureInitialized();
    const resp = await this.postJsonRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "tools/call",
      params: {
        name: tool,
        arguments: toJsonRpcArgs(args),
      },
    });
    if (!resp) {
      throw new SplRecoverableError("TOOL_ERROR", `MCP HTTP '${this.name}.${tool}' returned empty response`, true);
    }
    if (resp.error) {
      throw new SplRecoverableError(
        "TOOL_ERROR",
        `MCP HTTP '${this.name}.${tool}' error: ${resp.error.message ?? "unknown error"}`,
        true
      );
    }
    return extractMcpToolResult(resp.result ?? {});
  }

  async close(): Promise<void> {
    this.initialized = false;
    this.sessionId = null;
  }
}

/**
 * Multi-server MCP client supporting both external stdio processes (`command`/`args`)
 * and Streamable HTTP / SSE MCP servers (`url`/`headers`).
 */
export class McpClientManager {
  private sessions = new Map<string, StdioMcpSession | HttpMcpSession>();

  constructor(configs: Record<string, McpServerConfig>) {
    for (const [name, cfg] of Object.entries(configs)) {
      if (isHttpConfig(cfg)) {
        this.sessions.set(name, new HttpMcpSession(name, cfg));
      } else {
        this.sessions.set(name, new StdioMcpSession(name, cfg));
      }
    }
  }

  static fromConfigFileObject(raw: unknown): McpClientManager {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("MCP config must be a JSON object");
    }
    const obj = raw as McpServersFile;
    const servers = (obj.mcpServers && typeof obj.mcpServers === "object"
      ? obj.mcpServers
      : obj) as Record<string, McpServerConfig>;
    return new McpClientManager(servers);
  }

  asHandler(): McpToolHandler {
    return async (server, tool, args) => {
      const session = this.sessions.get(server);
      if (!session) {
        throw new SplRecoverableError(
          "TOOL_ERROR",
          `MCP server '${server}' is not configured in --mcp-config`,
          false
        );
      }
      return session.callTool(tool, args);
    };
  }

  async close(): Promise<void> {
    await Promise.all(Array.from(this.sessions.values()).map((s) => s.close()));
  }
}
