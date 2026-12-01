// Stateless MCP Streamable HTTP transport (JSON responses only, no SSE, no sessions).
// Middleware authenticates, validates Origin and body size, and rate limits before this runs.

const PROTOCOLS = ["2025-06-18", "2025-03-26"] as const;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 128;
const MAX_ERROR_LENGTH = 500;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type Id = string | number;
type Obj = Record<string, unknown>;

const EMPTY_INPUT = { type: "object", properties: {}, additionalProperties: false };

const BUILTIN_TOOLS: readonly Obj[] = [
  {
    name: "conversation_read",
    description: "Read the current conversation state.",
    inputSchema: EMPTY_INPUT,
  },
  {
    name: "conversation_next",
    description: "Lease the next conversation turn awaiting a response.",
    inputSchema: EMPTY_INPUT,
  },
  {
    name: "conversation_renew",
    description: "Extend the five-minute claim on a turn.",
    inputSchema: {type:"object", properties:{turnId:{type:"string"},lease:{type:"string"}}, required:["turnId","lease"], additionalProperties:false},
  },
  {
    name: "conversation_respond",
    description: "Respond to a leased turn with text and optional actions.",
    inputSchema: {
      type: "object",
      properties: {
        turnId: { type: "string" },
        lease: { type: "string" },
        text: { type: "string" },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              arguments: { type: "object" },
            },
            required: ["name", "arguments"],
            additionalProperties: false,
          },
        },
      },
      required: ["turnId", "lease", "text"],
      additionalProperties: false,
    },
  },
];

const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is Id =>
  (typeof v === "string" && v.length <= MAX_ID_LENGTH) ||
  (typeof v === "number" && Number.isSafeInteger(v));

const json = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const accepted = (): Response => new Response(null, { status: 202 });

const result = (id: Id, value: unknown): Response =>
  json({ jsonrpc: "2.0", id, result: value });

const error = (id: Id | null, code: number, message: string, status = 200): Response =>
  json({ jsonrpc: "2.0", id, error: { code, message } }, status);

function listTools(injected: readonly unknown[]): Obj[] {
  const tools = [...BUILTIN_TOOLS];
  const seen = new Set(tools.map((t) => t.name));
  for (const t of injected) {
    if (!isObj(t) || typeof t.name !== "string" || !t.name) continue;
    if (t.name.length > MAX_NAME_LENGTH || seen.has(t.name)) continue;
    seen.add(t.name);
    tools.push({
      ...t,
      inputSchema: isObj(t.inputSchema) ? t.inputSchema : { type: "object" },
    });
  }
  return tools;
}

// First line of the Error message only; never the stack.
function failureMessage(e: unknown): string {
  const raw = e instanceof Error && typeof e.message === "string" ? e.message : "";
  const line = raw.split("\n", 1)[0].trim().slice(0, MAX_ERROR_LENGTH);
  return line || "Tool call failed";
}

function toolResult(value: unknown): Obj {
  const structuredContent = isObj(value) ? value : { result: value ?? null };
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: false,
  };
}

export async function handleConversationMcp(
  body: unknown,
  tools: readonly unknown[],
  call: (name: string, args: unknown) => Promise<unknown>,
): Promise<Response> {
  if (body === undefined) return error(null, PARSE_ERROR, "Parse error", 400);
  // JSON-RPC batching is not supported (removed in 2025-06-18).
  if (!isObj(body) || body.jsonrpc !== "2.0") {
    return error(null, INVALID_REQUEST, "Invalid Request", 400);
  }

  const hasId = "id" in body;
  if (hasId && !isId(body.id)) {
    return error(null, INVALID_REQUEST, "Invalid id", 400);
  }

  if (typeof body.method !== "string") {
    // A client-sent response (result/error) needs no reply.
    if (hasId && ("result" in body || "error" in body)) return accepted();
    return error(hasId ? (body.id as Id) : null, INVALID_REQUEST, "Invalid Request", 400);
  }

  const method = body.method;
  // Notifications (notifications/initialized, cancelled, ...) never get a JSON-RPC reply.
  if (!hasId) return accepted();

  const id = body.id as Id;
  const params = body.params;
  if (params !== undefined && !isObj(params)) {
    return error(id, INVALID_PARAMS, "params must be an object");
  }

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      if (typeof requested !== "string") {
        return error(id, INVALID_PARAMS, "protocolVersion is required");
      }
      const protocolVersion = (PROTOCOLS as readonly string[]).includes(requested)
        ? requested
        : PROTOCOLS[0];
      return result(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "conversation", version: "1.0.0" },
      });
    }

    case "ping":
      return result(id, {});

    case "tools/list":
      return result(id, { tools: listTools(tools) });

    case "tools/call": {
      const name = params?.name;
      if (typeof name !== "string" || !name || name.length > MAX_NAME_LENGTH) {
        return error(id, INVALID_PARAMS, "name is required");
      }
      const args = params?.arguments ?? {};
      if (!isObj(args)) {
        return error(id, INVALID_PARAMS, "arguments must be an object");
      }
      if (!listTools(tools).some((t) => t.name === name)) {
        return error(id, INVALID_PARAMS, "Unknown tool");
      }
      try {
        return result(id, toolResult(await call(name, args)));
      } catch (e) {
        const status =
          typeof e === "object" && e !== null && "status" in e
            ? (e as { status?: unknown }).status
            : undefined;
        if (status === 401 || status === 429) throw e;
        return result(id, {
          content: [{ type: "text", text: failureMessage(e) }],
          isError: true,
        });
      }
    }

    default:
      return error(id, METHOD_NOT_FOUND, "Method not found");
  }
}
