import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadFromRow } from "./envelope.js";

const full = { total: 40, read: 40, partial: 0, unread: 0, partial_paths: [], unread_paths: [] };
const job = { job_id: "job_1", status: "completed", verdict: "comment" };

test("payloadFromRow says how many files a partial review read", () => {
  const coverage = { ...full, total: 42, unread: 2, unread_paths: ["a.ts", "b.ts"] };
  assert.equal(
    payloadFromRow({ ...job, truncated: true, findings: { coverage } }).summary,
    "job_1 · completed · comment · partial review: 40 of 42 files read in full",
  );
});

test("payloadFromRow adds nothing to a full review", () => {
  assert.equal(
    payloadFromRow({ ...job, truncated: false, findings: { coverage: full } }).summary,
    "job_1 · completed · comment",
  );
});

test("payloadFromRow marks an older partial job that has no counts", () => {
  assert.equal(
    payloadFromRow({ ...job, truncated: true, findings: {} }).summary,
    "job_1 · completed · comment · partial review: some changed lines were not read",
  );
});
