import { randomUUID } from "node:crypto";
import { apiBase, apiFetch, loadConfig, resolveApiKey, type Config } from "mergestorm/client";

export function mcpClientFamily(name?: string | null) {
  switch (name?.trim().toLowerCase().replace(/[-_ ]+/g, " ")) {
    case "claude":
    case "claude desktop": return "claude";
    case "claude code": return "claude_code";
    case "codex":
    case "codex mcp client":
    case "codex cli":
    case "codex desktop": return "codex";
    case "cursor":
    case "cursor vscode": return "cursor";
    case "chatgpt": return "chatgpt";
    case "opencode": return "opencode";
    case "visual studio code":
    case "vscode": return "vscode";
    case "windsurf": return "windsurf";
    default: return "other";
  }
}

export type McpOutcome = "ok" | "waiting" | "nothing_to_do" | "error";

export function mcpOutcome(error: boolean, code?: unknown): McpOutcome {
  if (!error) return "ok";
  if (code === "review_in_progress") return "waiting";
  if (code === "pr_not_open" || code === "pr_not_found" || code === "nothing_to_do") return "nothing_to_do";
  return "error";
}

type MeasuredResult = { isError?: boolean; structuredContent?: Record<string, unknown> };

export async function measureStdioTool<T extends MeasuredResult>(
  tool: string,
  client: string | undefined,
  run: () => Promise<T>,
  config?: Config,
): Promise<T> {
  const started = performance.now();
  const invocationId = randomUUID();
  const account = config ? Promise.resolve(config) : loadConfig().catch(() => null);
  let outcome: McpOutcome = "error";
  try {
    const result = await run();
    const error = result.structuredContent?.error as { code?: unknown } | undefined;
    outcome = mcpOutcome(result.isError === true, error?.code);
    return result;
  } finally {
    const durationMs = Math.min(86_400_000, Math.max(0, Math.round(performance.now() - started)));
    void account.then(async (cfg) => {
      if (!cfg) return;
      const apiKey = resolveApiKey(cfg);
      if (!apiKey) return;
      await apiFetch({ apiKey, apiBase: apiBase(cfg), ignoreEnv: true }, "/api/analytics/mcp-usage", {
        method: "POST",
        json: { invocationId, tool, client: mcpClientFamily(client), outcome, durationMs },
        timeoutMs: 2_000,
        redirect: "error",
      });
    }).catch(() => {});
  }
}
