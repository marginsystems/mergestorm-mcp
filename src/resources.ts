import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MCP_HOSTED_PR_LOOP_RUNBOOK,
  MCP_HOSTED_STACK_WATCH_RUNBOOK,
  MCP_PR_LOOP_RUNBOOK,
  MCP_STACK_BASE_RUNBOOK,
  MCP_STACK_WATCH_RUNBOOK,
} from "./pr-loop-instructions.js";

export type McpDocResource = {
  name: string;
  uri: string;
  title: string;
  description: string;
  text: string;
};

export const MCP_STDIO_RESOURCES: readonly McpDocResource[] = [
  {
    name: "stack-watch-runbook",
    uri: "mergestorm://docs/stack-watch",
    title: "Stack-watch runbook",
    description: "Detailed stack_wait, busy-agent holds, bounce re-arming, and background watcher rules.",
    text: MCP_STACK_WATCH_RUNBOOK,
  },
  {
    name: "pr-loop-runbook",
    uri: "mergestorm://docs/pr-loop",
    title: "PR loop & finding dismissal runbook",
    description: "Detailed Vortex finding verification, review_dismiss, owner-decision, and unread-file rules.",
    text: MCP_PR_LOOP_RUNBOOK,
  },
  {
    name: "stack-bases-runbook",
    uri: "mergestorm://docs/stack-bases",
    title: "Stack PR bases runbook",
    description: "Rules for Mergestorm-owned bases (mg-stack-<n>, mg-park-*) and land PR conflict repair.",
    text: MCP_STACK_BASE_RUNBOOK,
  },
];

export const MCP_HOSTED_RESOURCES: readonly McpDocResource[] = [
  {
    name: "stack-watch-runbook",
    uri: "mergestorm://docs/stack-watch",
    title: "Hosted stack-watch guide",
    description: "Hosted stack_wait, busy-agent holds, Cyclone handoff, and Auto land re-arm rules.",
    text: MCP_HOSTED_STACK_WATCH_RUNBOOK,
  },
  {
    name: "pr-loop-runbook",
    uri: "mergestorm://docs/pr-loop",
    title: "Hosted Vortex findings guide",
    description: "Hosted review_wait_pr, review_dismiss, owner-decision, and unread-file rules.",
    text: MCP_HOSTED_PR_LOOP_RUNBOOK,
  },
];

export function registerMcpResources(server: McpServer, hosted: boolean): void {
  const resources = hosted ? MCP_HOSTED_RESOURCES : MCP_STDIO_RESOURCES;
  for (const resource of resources) {
    server.registerResource(
      resource.name,
      resource.uri,
      {
        title: resource.title,
        description: resource.description,
        mimeType: "text/markdown",
      },
      async () => ({
        contents: [
          {
            uri: resource.uri,
            mimeType: "text/markdown",
            text: resource.text,
          },
        ],
      }),
    );
  }
}
