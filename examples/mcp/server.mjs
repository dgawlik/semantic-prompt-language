import * as readline from "node:readline";

const TOOLS = [
  {
    name: "add",
    description: "Add two numbers (a + b)",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "integer" },
        b: { type: "integer" },
      },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
  {
    name: "multiply",
    description: "Multiply two numbers (a * b)",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "integer" },
        b: { type: "integer" },
      },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handleToolCall(name, args) {
  const a = Number(args?.a);
  const b = Number(args?.b);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return {
      isError: true,
      content: [{ type: "text", text: "Arguments 'a' and 'b' must be finite numbers" }],
    };
  }

  let result;
  if (name === "add") {
    result = a + b;
  } else if (name === "multiply") {
    result = a * b;
  } else {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  }

  const payload = { result };
  return {
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Notifications have no id and expect no response
  if (msg.id === undefined || msg.id === null) {
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "spl-calc-mcp", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (msg.method === "tools/call") {
    const result = handleToolCall(msg.params?.name, msg.params?.arguments ?? {});
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result,
    });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
});
