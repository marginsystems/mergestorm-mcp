import { CommandError } from "mergestorm/client";
import type { ToolPayload } from "./tools/types.js";

export type ToolResult = {
  isError?: boolean;
  content: ({ type: "text"; text: string } | NonNullable<ToolPayload["image"]>)[];
  structuredContent: Record<string, unknown>;
};

export function ok(payload: ToolPayload) {
  return {
    ...(payload.isError ? { isError: true } : {}),
    content: [
      { type: "text" as const, text: payload.summary },
      { type: "text" as const, text: JSON.stringify(payload.data) },
    ],
    structuredContent: payload.data,
  };
}

function callAgainWithTeam(err: CommandError): string | null {
  if (err.code !== "team_choice_required" || !err.teams?.length) return null;
  return `This is in more than one of your teams: ${err.teams.map(({ name }) => name).join(", ")}. Call the tool again with team set to one of them`;
}

export function fail(err: unknown) {
  const choice = err instanceof CommandError ? callAgainWithTeam(err) : null;
  const message =
    err instanceof CommandError
      ? err.code
        ? `Mergestorm request failed (${err.code}${err.reason ? `, reason ${err.reason}` : ""}): ${choice ?? err.message}.`
        : err.message
      : err instanceof Error
        ? err.message
        : String(err);
  return ok({
    isError: true,
    summary: message,
    data: {
      error: {
        message: choice ?? (err instanceof Error ? err.message : String(err)),
        ...(err instanceof CommandError ? {
          exit_code: err.exitCode,
          ...(err.code !== undefined ? { code: err.code } : {}),
          ...(err.reason !== undefined ? { reason: err.reason } : {}),
          ...(err.teams !== undefined ? { teams: err.teams } : {}),
          ...(err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {}),
        } : {}),
      },
    },
  });
}
