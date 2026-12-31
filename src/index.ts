import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as mergestormClient from "mergestorm/client";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  MCP_SERVER_VERSION,
  createMergestormMcpServer,
  parseMcpToolGroups,
  type McpToolGroup,
} from "./server.js";
import { endBoxRunsWithTheClient } from "./stdio-lifetime.js";
import { BoxRuns } from "./tools/box-runs.js";
import { BrowserSessions } from "./tools/browser-tools.js";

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

const STDIO_CLIENT_HEADER_NAME = "x-mergestorm-client";

export function configureStdioClientHeader(
  clientHeader: string,
  clientModule: { setDefaultClientHeader?: (value: string | null) => void } = mergestormClient,
  target: { fetch: typeof globalThis.fetch } = globalThis,
): void {
  if (typeof clientModule.setDefaultClientHeader === "function") {
    clientModule.setDefaultClientHeader(clientHeader);
    return;
  }
  const baseFetch = target.fetch;
  target.fetch = (input, init) => {
    const baseHeaders = input instanceof Request ? input.headers : undefined;
    const merged = new Headers(baseHeaders);
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        merged.set(key, value);
      }
    }
    if (merged.has("authorization") && !merged.has(STDIO_CLIENT_HEADER_NAME)) {
      merged.set(STDIO_CLIENT_HEADER_NAME, clientHeader);
      return baseFetch(input, { ...init, headers: merged });
    }
    return baseFetch(input, init);
  };
}

if (isDirectEntrypoint()) {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
  configureStdioClientHeader(`mergestorm-mcp/${MCP_SERVER_VERSION}`);
  const boxRuns = new BoxRuns();
  const browsers = new BrowserSessions();
  const server = createMergestormMcpServer({
    includeTools: resolveStdioToolGroups(), boxRuns, browsers,
    reportStdioUsage: !process.env.MERGESTORM_CHAT_ID && process.env.MERGESTORM_MCP_USAGE !== "0",
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  endBoxRunsWithTheClient({
    async close() {
      await Promise.allSettled([boxRuns.close(), browsers.close()]);
    },
  });
}
