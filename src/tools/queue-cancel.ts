import { z } from "zod";
import { cancelMergeQueueEntry, type Config } from "mergestorm/client";
import type { ToolPayload } from "./types.js";

export const queueCancelSchema = {
  entry_id: z.string().min(1),
};

export type QueueCancelInput = {
  entry_id: string;
};

export type QueueCancelDeps = {
  cancelMergeQueueEntry?: (entryId: string, cfg?: Config) => Promise<unknown>;
};

export async function queueCancel(
  input: QueueCancelInput,
  cfg?: Config,
  deps: QueueCancelDeps = {},
): Promise<ToolPayload> {
  const entryId = input.entry_id.trim();
  const result = await (deps.cancelMergeQueueEntry ?? cancelMergeQueueEntry)(entryId, cfg);
  return {
    summary: `Cancelled merge queue entry ${entryId} as requested. Auto land is now off for its stack (reason: cancelled); do not re-arm Auto land automatically unless the operator asks.`,
    data: {
      entry_id: entryId,
      operator_requested: true,
      auto_land_off_reason: "cancelled",
      result,
    },
  };
}
