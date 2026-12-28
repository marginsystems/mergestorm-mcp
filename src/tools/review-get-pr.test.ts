import assert from "node:assert/strict";
import { afterEach,describe,test } from "node:test";
import { prReviewSummary } from "./review-get-pr.js";

describe("review-pr", { concurrency: false }, () => {

  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
  });

  test("prReviewSummary includes sha, finding count, and phase for the host", () => {
    assert.equal(
      prReviewSummary("acme", "widgets", 12, {
        status: "completed",
        head_sha: "abc123def456",
        finding_count: 1,
        phase: null,
      }),
      "acme/widgets#12 · completed · sha abc123d · 1 finding",
    );
    assert.equal(
      prReviewSummary("acme", "widgets", 12, {
        status: "in_progress",
        head_sha: "abc123def456",
        finding_count: 0,
        phase: "synthesizing",
      }),
      "acme/widgets#12 · in_progress · sha abc123d · 0 findings · synthesizing",
    );
  });

  test("prReviewSummary names the commit the pull request moved on to after the review", () => {
    const review = { status: "completed", head_sha: "dd3839c000", finding_count: 0, phase: null };
    assert.equal(prReviewSummary("acme", "widgets", 12, review), "acme/widgets#12 · completed · sha dd3839c · 0 findings");
    assert.equal(
      prReviewSummary("acme", "widgets", 12, { ...review, newer_head_sha: "f581f86000" }),
      "acme/widgets#12 · completed · sha dd3839c · 0 findings · the pull request has moved on to f581f86, which this review does not cover: read that commit",
    );
  });

  test("prReviewSummary says which setting kept auto-review off", () => {
    const summary = (review: Partial<Parameters<typeof prReviewSummary>[3]>) => prReviewSummary("acme", "widgets", 12, { status: "skipped", head_sha: "abc123def456", ...review });
    assert.equal(summary({ skip_reason: "auto_review_off", auto_review_off_for: "stack" }), "acme/widgets#12 · skipped · sha abc123d · auto-review is off for this stack");
    assert.equal(summary({ skip_reason: "auto_review_off" }), "acme/widgets#12 · skipped · sha abc123d · auto-review is off for this pull request");
    assert.equal(summary({ skip_reason: "quota_exceeded" }), "acme/widgets#12 · skipped · sha abc123d");
  });
});
