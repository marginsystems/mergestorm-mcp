import { CommandError } from "mergestorm/client";
import type { ToolPayload } from "./tools/types.js";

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

export function fail(err: unknown) {
  const message =
    err instanceof CommandError
      ? err.code
        ? `Mergestorm request failed (${err.code}${err.reason ? `, reason ${err.reason}` : ""}): ${err.message}.`
        : err.message
      : err instanceof Error
        ? err.message
        : String(err);
  return ok({
    isError: true,
    summary: message,
    data: {
      error: {
        message: err instanceof Error ? err.message : String(err),
        ...(err instanceof CommandError ? {
          exit_code: err.exitCode,
          ...(err.code !== undefined ? { code: err.code } : {}),
          ...(err.reason !== undefined ? { reason: err.reason } : {}),
          ...(err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {}),
        } : {}),
      },
    },
  });
}
