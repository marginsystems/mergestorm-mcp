import {
  CommandError,
  getReview,
  type Config,
  type ReviewJobRow,
} from "mergestorm/client";
import { payloadFromRateLimit, payloadFromRow } from "./envelope.js";
import type { ToolPayload } from "./types.js";

export async function reviewGet(jobId: string, cfg?: Config, opts: { signal?: AbortSignal } = {}): Promise<ToolPayload> {
  let row: unknown;
  try {
    row = await getReview(jobId, cfg, { signal: opts.signal });
  } catch (err) {
    const rateLimited = payloadFromRateLimit(err, jobId);
    if (rateLimited) return rateLimited;
    throw err;
  }
  if (
    !row ||
    typeof row !== "object" ||
    typeof (row as ReviewJobRow).status !== "string"
  ) {
    throw new CommandError(`Unexpected response for review ${jobId}.`);
  }
  return payloadFromRow(row as ReviewJobRow, { jobId });
}
