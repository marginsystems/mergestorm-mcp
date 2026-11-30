import assert from "node:assert/strict";
import { test } from "node:test";
import { CommandError } from "mergestorm/client";
import { queueCancel } from "./queue-cancel.js";

test("queue_cancel calls cancelMergeQueueEntry and marks operator-requested cancellation", async () => {
  let calledWith = "";
  const result = await queueCancel({ entry_id: "entry-123" }, {}, {
    cancelMergeQueueEntry: async (id) => {
      calledWith = id;
      return { entry: { id, state: "cancelled" } };
    },
  });
  assert.equal(calledWith, "entry-123");
  assert.notEqual(result.isError, true);
  assert.equal(result.data.operator_requested, true);
  assert.equal(result.data.auto_land_off_reason, "cancelled");
  assert.match(result.summary, /Cancelled merge queue entry entry-123/);
  assert.match(result.summary, /do not re-arm Auto land automatically/i);
});

test("queue_cancel propagates repeated already_finished, missing entry, and unauthorized errors", async () => {
  await assert.rejects(
    () => queueCancel({ entry_id: "entry-123" }, {}, {
      cancelMergeQueueEntry: async () => { throw new CommandError("Merge queue entry already finished (landed).", 1, "already_finished", { reason: "landed" }); },
    }),
    (err: unknown) => err instanceof CommandError && err.code === "already_finished" && err.reason === "landed",
  );
  await assert.rejects(
    () => queueCancel({ entry_id: "missing" }, {}, {
      cancelMergeQueueEntry: async () => { throw new CommandError("Merge queue entry not found", 1, "entry_not_found"); },
    }),
    (err: unknown) => err instanceof CommandError && err.code === "entry_not_found",
  );
  await assert.rejects(
    () => queueCancel({ entry_id: "entry-123" }, {}, {
      cancelMergeQueueEntry: async () => { throw new CommandError("Forbidden", 1, "forbidden"); },
    }),
    (err: unknown) => err instanceof CommandError && err.code === "forbidden",
  );
});
