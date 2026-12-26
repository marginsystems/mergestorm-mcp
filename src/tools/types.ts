import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";


export type ToolPayload = {
  summary: string;
  data: Record<string, unknown>;
  image?: { type: "image"; data: string; mimeType: "image/jpeg" | "image/png" };
  isError?: boolean;
};

export type ListedTool = {
  name: string;
  title: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations: ToolAnnotations;
  run: (args: any, signal?: AbortSignal) => Promise<ToolPayload>;
};
