import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createMergestormMcpServer, parseMcpToolGroups, type McpToolGroup } from "./server.js";

export function resolveStdioToolGroups(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Set<McpToolGroup> | undefined {
  const specs: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--all-tools") {
      specs.push("all");
      continue;
    }
    if (arg.startsWith("--tools=")) {
      specs.push(arg.slice("--tools=".length));
      continue;
    }
    if (arg === "--tools" && argv[i + 1]) {
      specs.push(argv[++i]!);
    }
  }
  if (specs.length > 0) return parseMcpToolGroups(specs.join(","));
  const fromEnv = env.MERGESTORM_MCP_TOOLS?.trim();
  return fromEnv ? parseMcpToolGroups(fromEnv) : undefined;
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectEntrypoint()) {
  const server = createMergestormMcpServer({ includeTools: resolveStdioToolGroups() });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
