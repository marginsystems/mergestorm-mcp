import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { MCP_SERVER_VERSION, createMergestormMcpServer, parseMcpToolGroups, type McpPrivateToolGroup, type McpToolGroup } from "./server.js";

export {
  MCP_ALL_HOSTED_TOOL_NAMES,
  MCP_ALL_TOOL_NAMES,
  MCP_CORE_TOOL_NAMES,
  MCP_HOSTED_SERVER_INSTRUCTIONS,
  MCP_HOSTED_TOOL_NAMES,
  MCP_MEMORY_TOOL_NAMES,
  MCP_SCAN_TOOL_NAMES,
  MCP_SERVER_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_WEB_TOOL_NAMES,
  parseMcpToolGroups,
  type McpPrivateToolGroup,
  type McpToolGroup,
} from "./server.js";

export const MCP_TOOLS_HEADER = "x-mergestorm-mcp-tools";
export { mcpClientFamily, mcpOutcome, type McpOutcome } from "./usage.js";

export type HostedMcpCaller = {
  apiKey: string;
  apiBase: string;
  chatId?: string | null;
  includeTools?: ReadonlySet<McpToolGroup> | readonly McpToolGroup[] | "all";
  privateTools?: readonly McpPrivateToolGroup[];
};

export function resolveHostedToolGroups(request: Request): Set<McpToolGroup> | undefined {
  let querySpec: string | null = null;
  try {
    querySpec = new URL(request.url).searchParams.get("tools");
  } catch {
    querySpec = null;
  }
  const spec = querySpec?.trim() || request.headers.get(MCP_TOOLS_HEADER)?.trim();
  return spec ? parseMcpToolGroups(spec) : undefined;
}

export async function handleHostedMcpRequest(request: Request, caller: HostedMcpCaller): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this endpoint is stateless, send JSON-RPC with POST." }, id: null },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const server = createMergestormMcpServer({
    hosted: true,
    chatId: caller.chatId ?? null,
    includeTools: caller.includeTools ?? resolveHostedToolGroups(request),
    ...(caller.privateTools ? { privateTools: caller.privateTools } : {}),
    config: {
      apiKey: caller.apiKey,
      apiBase: caller.apiBase,
      ignoreEnv: true,
      client: `mergestorm-mcp-hosted/${MCP_SERVER_VERSION}`,
    },
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
