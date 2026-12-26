import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STACK_WATCH_NOT_DONE_SENTENCE,
  StackWatchError,
  StackWatchTimeoutError,
  pollStackWatch,
  type StackDto,
  stackVerdict,
  stackWatchObligation,
  type StackWatchEnvelope,
  type StackRepairHint,
} from "mergestorm/client";
import { hostedStackWatch, hostedToolResult, repairSummary, stackWait } from "./stack-wait.js";

const openWatch = stackWatchObligation({ stackId: "stack-1", terminal: null, cursor: { enrolledHeadSha: "old-head" } });
const envelope: StackWatchEnvelope = {
  issues: [], currentCandidate: null, assessment: "available", busy: [], actAfter: null, waitingOn: [], agents: null,
  schema: "mergestorm.stack_watch/v1", status: "attention", stackId: "stack-1",
  blocker: "Conflict", bounceKind: null, prNumber: 12, headSha: "new-head",
  cursor: { stackId: "stack-1", enrolledHeadSha: "old-head" },
  repair: null, landGatePending: null, watch: openWatch,
};

function body(summary: string): string {
  assert.ok(summary.startsWith(`${STACK_WATCH_NOT_DONE_SENTENCE} `), summary);
  return summary.split("\n\n").slice(1).join("\n\n");
}

test("stack_wait passes cursor values unchanged and returns the poller envelope", async () => {
  const controller = new AbortController();
  const result = await stackWait({
    stack_id: "stack-1", timeout_s: 45,
    enrolled_head_sha: " ABC123 ", after_finished_at: "2026-09-19T10:00:00+07:00", bounce_id: "bounce-1",
  }, {}, { signal: controller.signal, pollStackWatch: async (_cfg, id, opts) => {
    assert.equal(id, "stack-1");
    assert.equal(opts?.timeoutMs, 45_000);
    assert.equal(opts?.signal, controller.signal);
    assert.deepEqual(opts?.cursor, {
      stackId: "stack-1", enrolledHeadSha: " ABC123 ", afterFinishedAt: "2026-09-19T10:00:00+07:00",
      bounceId: "bounce-1",
    });
    return envelope;
  } });
  assert.deepEqual(result.data, envelope);
  assert.equal(body(result.summary), "Stack stack-1 · attention · blocked: #12 Conflict");
  assert.notEqual(result.isError, true);
});

test("#8144: stack_wait passes ci_failure_seen through as the cursor's acknowledgement", async () => {
  await stackWait({ stack_id: "stack-1", ci_failure_seen: "eyJoZWFk" }, {}, { pollStackWatch: async (_cfg, _id, opts) => {
    assert.deepEqual(opts?.cursor, { stackId: "stack-1", enrolledHeadSha: null, ciFailureSeen: "eyJoZWFk" });
    return envelope;
  } });
});

test("#8171: stack_wait passes ci_pending_seen through as the cursor's reminder time", async () => {
  await stackWait({ stack_id: "stack-1", ci_pending_seen: "2026-12-01T15:39:02.000Z" }, {}, { pollStackWatch: async (_cfg, _id, opts) => {
    assert.deepEqual(opts?.cursor, { stackId: "stack-1", enrolledHeadSha: null, ciPendingSeenAt: "2026-12-01T15:39:02.000Z" });
    return envelope;
  } });
});

test("stack_wait passes queue_stalled_seen through and echoes it in the next cursor", async () => {
  const seenAt = "2026-12-10T14:18:23.000Z";
  const result = await stackWait({ stack_id: "stack-1", queue_stalled_seen: seenAt }, {}, { pollStackWatch: async (_cfg, _id, opts) => {
    assert.deepEqual(opts?.cursor, { stackId: "stack-1", enrolledHeadSha: null, queueStalledSeenAt: seenAt });
    return { ...envelope, status: "in_progress" as const, blocker: null, cursor: { ...envelope.cursor, queueStalledSeenAt: seenAt } };
  } });
  assert.match(JSON.stringify(result), /queue_stalled_seen/);
  assert.match(JSON.stringify(result), /--queue-stalled-seen 2026-12-10T14:18:23.000Z/);
});

test("stack_wait defaults to 45 seconds and lets the poller enroll a fresh cursor", async () => {
  await stackWait({ stack_id: "stack-1" }, {}, { pollStackWatch: async (_cfg, _id, opts) => {
    assert.equal(opts?.timeoutMs, 45_000);
    assert.equal(opts?.cursor, undefined);
    return envelope;
  } });
});

test("stack_wait timeout returns waiting, preserving the last cursor", async () => {
  const last = { ...envelope, status: "waiting" as const, blocker: null };
  const result = await stackWait({ stack_id: "stack-1" }, {}, {
    pollStackWatch: async () => { throw new StackWatchTimeoutError(last); },
  });
  assert.deepEqual(result.data, last);
  assert.equal(
    body(result.summary),
    "Stack stack-1 · waiting · watch not finished: only with a confirmed host notification that resumes this task, run mg stack watch stack-1 as a background command and end your turn; otherwise call stack_wait again with timeout_s 45 and the same cursor: stack_id \"stack-1\", enrolled_head_sha \"old-head\"",
  );
  assert.notEqual(result.isError, true);
});

test("stack_wait in_progress summary keeps blockers and prints explicit null selectors", async () => {
  const result = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, {}, {
    pollStackWatch: async () => ({
      ...envelope,
      status: "in_progress",
      assessment: "unavailable",
      blocker: null,
      prNumber: null,
      issues: [{ prNumber: 13, headSha: null, blocker: "CI failed", bounceKind: null }],
      cursor: { stackId: "stack-1", enrolledHeadSha: null, afterFinishedAt: null, bounceId: "bounce-1" },
    }),
  });
  assert.equal(
    body(result.summary),
    "Stack stack-1 · in_progress · issues: #13 CI failed · assessment unavailable · watch not finished: only with a confirmed host notification that resumes this task, run mg stack watch stack-1 --bounce-id bounce-1 as a background command and end your turn; otherwise call stack_wait again with timeout_s 45 and the same cursor: stack_id \"stack-1\", enrolled_head_sha null, after_finished_at null, bounce_id \"bounce-1\"",
  );
});

test("stack_wait summary includes issues and unavailable assessment", async () => {
  const result = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, {}, {
    pollStackWatch: async () => ({
      ...envelope,
      assessment: "unavailable",
      blocker: null,
      prNumber: null,
      issues: [{ prNumber: 13, headSha: null, blocker: "CI failed", bounceKind: null }],
    }),
  });
  assert.equal(body(result.summary), "Stack stack-1 · attention · issues: #13 CI failed · assessment unavailable");
});

test("stack_wait returns poll errors as structured status data", async () => {
  const last = {
    ...envelope,
    status: "failed" as const,
    assessment: "unavailable" as const,
    issues: [{ prNumber: 13, headSha: null, blocker: "CI failed", bounceKind: null }],
  };
  const result = await stackWait({ stack_id: "stack-1" }, {}, {
    pollStackWatch: async () => { throw new StackWatchError("Stack poll failed (HTTP 429)", last, undefined, 9); },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.data, { ...last, retry_after_seconds: 9 });
  assert.equal(body(result.summary), "Stack stack-1 · failed · blocked: #12 Conflict · issues: #13 CI failed · assessment unavailable");
});

test("stack_wait rejects invalid timeout and missing id before polling", async () => {
  let polled = 0;
  for (const input of [{ stack_id: "" }, ...[-1, 46, 301, NaN, Infinity].map(timeout_s => ({ stack_id: "stack-1", timeout_s }))]) {
    await assert.rejects(() => stackWait(input, {}, {
      pollStackWatch: async () => { polled++; return envelope; },
    }));
    assert.equal(polled, 0);
  }
});

test("stack_wait only reads stack and queue snapshots", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const requests: string[] = [];
  const queueUrls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET");
    const url = new URL(String(input));
    t.mock.timers.tick(Number(url.searchParams.get("wait")) * 1000);
    const route = url.pathname;
    if (route.endsWith("/queue")) queueUrls.push(url);
    requests.push(route);
    return Response.json(route.endsWith("/queue") ? { entries: [] } : {
      stacks: [{ id: "stack-1", layers: [] }],
    });
  });
  const result = await stackWait({ stack_id: "stack-1", timeout_s: 1, enrolled_head_sha: "old-head", after_finished_at: "original" }, {
    apiKey: "test", apiBase: "https://api.example.test",
  });
  assert.deepEqual(requests, [
    "/api/v1/stacks/enrich", "/api/v1/stacks/queue", "/api/v1/stacks/queue", "/api/v1/stacks/enrich",
  ]);
  assert.equal(queueUrls[1]?.searchParams.get("wait"), "1");
  assert.equal(result.data.status, "waiting");
  assert.deepEqual(result.data.cursor, { stackId: "stack-1", enrolledHeadSha: "old-head", afterFinishedAt: "original" });
});

test("stack_wait shows the server verdict's blocker when the stack carries one and the local rule's when it does not", async () => {
  const local = {
    id: "stack-1", owner: "acme", repo: "widgets", trunkBranch: "main", landTarget: "main", archivedAt: null,
    layers: [{ prNumber: 12, position: 0, branch: "feature", parentBranch: "main", state: "clean", headSha: "h12",
      mergeableHeadSha: "h12", mergeable: true, ciStatus: "failure", checks: { failure: 1, failingName: "lint" } }],
  } as unknown as StackDto;
  const routes: string[] = [];
  const wait = (stack: StackDto) => stackWait({ stack_id: "stack-1", timeout_s: 0, bounce_id: "seen-bounce" }, {}, {
    pollStackWatch: (cfg, id, opts) => pollStackWatch(cfg, id, { ...opts, fetch: async (_cfg, route) => {
      routes.push(route);
      return { status: 200, body: route.includes("/stacks/queue") ? { entries: [] } : { stacks: [stack] } };
    } }),
  });
  const today = await wait(local);
  assert.equal(body(today.summary).split("\n")[0], "Stack stack-1 · attention · blocked: #12 CI failed — lint");
  assert.equal(routes[0], "/api/v1/stacks/enrich?stackId=stack-1&bounce_id=seen-bounce");
  const verdict = {
    ...stackVerdict(local, [], {}, Date.now()),
    state: "attention" as const, reason: "bounce", blocker: "Merge queue bounced", bounceKind: "merge_failed",
    prNumber: 12, headSha: "h12", repair: null,
    detail: { issues: [], currentCandidate: { prNumber: 12, headSha: "h12" }, busy: [], waitingOn: [], agents: null,
      landGatePending: null, queueWait: null },
    cursor: { bounceId: "server-bounce" },
  };
  const served = await wait({ ...local, verdict });
  assert.equal(body(served.summary), "Stack stack-1 · attention · blocked: #12 Merge queue bounced");
  const data = served.data as StackWatchEnvelope;
  assert.equal(data.bounceKind, "merge_failed");
  assert.deepEqual(data.cursor, { stackId: "stack-1", enrolledHeadSha: null, bounceId: "server-bounce" });
});

test("stack_wait in_progress summary names the agent holding the blocked PR", async () => {
  const result = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, {}, {
    pollStackWatch: async () => ({
      ...envelope,
      status: "in_progress",
      blocker: null,
      busy: [
        { prNumber: 12, headSha: "new-head", agent: "cyclone", blocker: "CI failed" },
        { prNumber: 12, headSha: "new-head", agent: "vortex", blocker: "CI failed" },
      ],
    }),
  });
  assert.ok(body(result.summary).startsWith("Stack stack-1 · in_progress · held: #12 CI failed while Cyclone patches and Vortex reviews · watch not finished"));
  assert.deepEqual((result.data as { busy: unknown[] }).busy.length, 2);
});

test("stack_wait in_progress names a merge conflict to act on after the agents", async () => {
  const held = { prNumber: 12, headSha: "new-head", blocker: "Merge conflicts vs main", bounceKind: null };
  const result = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, {}, {
    pollStackWatch: async () => ({
      ...envelope,
      status: "in_progress",
      blocker: held.blocker,
      issues: [held],
      actAfter: "agents_idle",
      waitingOn: ["vortex"],
      busy: [{ prNumber: 12, headSha: "new-head", agent: "vortex", blocker: held.blocker }],
    }),
  });
  assert.ok(body(result.summary).startsWith("Stack stack-1 · in_progress · blocked after the agents: #12 Merge conflicts vs main (plan the fix; act once Vortex reviews finish and the watch returns attention) · watch not finished"));
  const data = result.data as StackWatchEnvelope;
  assert.equal(data.actAfter, "agents_idle");
  assert.deepEqual(data.waitingOn, ["vortex"]);
  assert.equal(data.watch.done, false);
});

test("stack_wait text leads with the obligation, prints the repair, and data carries watch.next", async () => {
  const repair = {
    kind: "restack_conflict" as const, prNumber: 12, headSha: "new-head", branch: "feat/c", liveParent: "mg-stack-79",
    files: ["api/src/a.ts"], steps: "Merge mg-stack-79 into feat/c: git fetch origin, git merge origin/mg-stack-79.",
  };
  const result = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, {}, {
    pollStackWatch: async () => ({ ...envelope, repair }),
  });
  assert.ok(result.summary.startsWith("This stack is not landed. Your task is not done. Call stack_wait again with this cursor."));
  assert.match(result.summary, /\nRepair #12 \(restack_conflict\)\. Files: api\/src\/a\.ts\. Merge mg-stack-79 into feat\/c/);
  const data = result.data as StackWatchEnvelope;
  assert.deepEqual(data.watch.next, { tool: "stack_wait", command: "mg stack wait stack-1 --json", background: "mg stack watch stack-1",
    args: { stack_id: "stack-1", enrolled_head_sha: "old-head", timeout_s: 45 } });
  assert.deepEqual(data.repair, repair);
});

test("stack_wait on a landed stack says done and drops the keep-watching selectors", async () => {
  const landed = { ...envelope, status: "waiting" as const, blocker: null,
    watch: stackWatchObligation({ stackId: "stack-1", terminal: "landed" }) };
  const result = await stackWait({ stack_id: "stack-1" }, {}, { pollStackWatch: async () => landed });
  assert.ok(result.summary.startsWith("This stack is landed. The watch is done"));
  assert.doesNotMatch(result.summary, /watch not finished|Your task is not done/);
  assert.equal((result.data as StackWatchEnvelope).watch.done, true);
  assert.notEqual(result.isError, true);
});

test("stack_wait on a vanished stack is done: not_found, not an error", async () => {
  const gone = { ...envelope, status: "failed" as const, assessment: "unavailable" as const, blocker: null,
    watch: stackWatchObligation({ stackId: "stack-1", terminal: "not_found" }) };
  const result = await stackWait({ stack_id: "stack-1" }, {}, {
    readLanded: async () => null,
    pollStackWatch: async () => { throw new StackWatchError("Stack not found or not owned by the current user", gone); },
  });
  assert.notEqual(result.isError, true);
  assert.equal((result.data as StackWatchEnvelope).watch.reason, "not_found");
  assert.match(result.summary, /^No stack with this id exists/);
});

test("stack_wait fills watch for a poller that predates it", async () => {
  const { watch: _watch, ...legacy } = envelope;
  const result = await stackWait({ stack_id: "stack-1" }, {}, {
    pollStackWatch: async () => legacy as StackWatchEnvelope,
  });
  assert.equal((result.data as StackWatchEnvelope).watch.done, false);
  assert.ok(result.summary.startsWith(STACK_WATCH_NOT_DONE_SENTENCE));
});

test("a failed read keeps the obligation and stays an error", async () => {
  const failed = { ...envelope, status: "failed" as const, assessment: "unavailable" as const,
    watch: stackWatchObligation({ stackId: "stack-1", terminal: null, status: "failed", cursor: envelope.cursor }) };
  const result = await stackWait({ stack_id: "stack-1" }, {}, {
    pollStackWatch: async () => { throw new StackWatchError("boom", failed); },
  });
  assert.equal(result.isError, true);
  assert.equal((result.data as StackWatchEnvelope).watch.reason, "failed");
  assert.ok(result.summary.startsWith(STACK_WATCH_NOT_DONE_SENTENCE));
});

test("stack_wait repair summary prints a conflict note after the steps", () => {
  const repair = {
    kind: "merge_conflict" as const, prNumber: 7, headSha: "abc", branch: "feat/a", liveParent: "main", files: ["a.ts"],
    steps: "Merge main into feat/a.", note: "Cyclone will not resolve this conflict by itself.",
  };
  assert.equal(repairSummary(repair), "\nRepair #7 (merge_conflict). Files: a.ts. Merge main into feat/a. Cyclone will not resolve this conflict by itself.");
  assert.equal(repairSummary({ ...repair, note: undefined }), "\nRepair #7 (merge_conflict). Files: a.ts. Merge main into feat/a.");
});

for (const cancelledOnly of [false, true]) {
  test(`stack_wait reports actual pending CI evidence after a same-head handoff: ${cancelledOnly}`, async () => {
    const headSha = "a".repeat(40);
    const stack: StackDto = { id: "stack-1", owner: "acme", repo: "widgets", trunkBranch: "main", landTarget: "main", archivedAt: null, layers: [{
      branch: "feature", parentBranch: "main", prNumber: 12, position: 0, state: "clean",
      openedAt: null, mergedAt: null, closedAt: null, additions: null, deletions: null,
      openAdditions: null, openDeletions: null, title: null, htmlUrl: null,
      ciStatus: "pending", reviewStatus: "approved", vortexStatus: null, cycloneStatus: null,
      checks: { total: 1, success: 0, pending: 1, failure: 0, failingName: null, cancelledOnly, namedRunsCompleteHeadSha: headSha },
      conflictDetail: null, lastRestackedSha: null, mergeable: true, mergeableState: "clean", headSha, mergeableHeadSha: headSha,
      cycloneCiHandoff: { headSha, reason: "ci_unverified", at: null },
    }] };
    let now = 0;
    const result = await stackWait({ stack_id: "stack-1" }, {}, {
      pollStackWatch: async (cfg, id) => pollStackWatch(cfg, id, { timeoutMs: 1, now: () => now, sleep: async () => { now += 2; },
        fetch: async (_cfg, route) => ({ status: 200, body: route.includes("/queue") ? { entries: [] } : { stacks: [stack] } }) }),
    });
    assert.equal(result.data.status, cancelledOnly ? "attention" : "waiting");
    assert.equal(result.data.blocker, cancelledOnly ? "CI did not finish — left for a person" : null);
    assert.equal(/cancelled checks/.test(result.summary), cancelledOnly);
  });
}

test("stack_wait from a Breeze chat tracks the stack as a background task while it is not done and says so", async () => {
  const realFetch = globalThis.fetch;
  const posted: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ task: { id: "t1", title: "Land the stack on acme/app" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const waiting = { ...envelope, status: "waiting" as const, blocker: null };
    const result = await stackWait({ stack_id: "stack-1" }, { apiKey: "ms_test", apiBase: "https://api.example.test" }, {
      chatId: "6a1f0000-0000-4000-8000-000000000001",
      pollStackWatch: async () => { throw new StackWatchTimeoutError(waiting); },
    });
    assert.deepEqual(posted, [{ chat_id: "6a1f0000-0000-4000-8000-000000000001", kind: "stack", stack_id: "stack-1" }]);
    assert.match(result.summary, /This chat tracks it as background task t1/);
    assert.deepEqual((result.data as { background_task?: unknown }).background_task, { id: "t1", title: "Land the stack on acme/app" });
    const landed: StackWatchEnvelope = { ...envelope, watch: stackWatchObligation({ stackId: "stack-1", terminal: "landed" }) };
    await stackWait({ stack_id: "stack-1" }, { apiKey: "ms_test" }, { chatId: "6a1f0000-0000-4000-8000-000000000001", pollStackWatch: async () => landed });
    assert.equal(posted.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a hosted watch keeps the cursor and the next stack_wait call but drops the mg commands and the background watcher", () => {
  const hosted = hostedStackWatch(openWatch);
  assert.equal(hosted.done, false);
  assert.deepEqual(hosted.next, { tool: "stack_wait", args: openWatch.next!.args });
  assert.equal(hosted.message, `This stack is not landed and the watch is not done. Next call: stack_wait ${JSON.stringify(openWatch.next!.args)}.`);
  for (const local of [/\bmg\b/, /MS-WATCH/, /background/, /push/]) assert.doesNotMatch(JSON.stringify(hosted), local);
  const limited = hostedStackWatch(stackWatchObligation({ stackId: "stack-1", terminal: null, status: "rate_limited", retryAfterSeconds: 9 }));
  assert.match(limited.message, /Wait retry_after_seconds first\./);
  const missing = hostedStackWatch(stackWatchObligation({ stackId: "stack-1", terminal: "not_found" }));
  assert.equal(missing.done, true);
  assert.doesNotMatch(missing.message, /gh pr view/);
  const landed = stackWatchObligation({ stackId: "stack-1", terminal: "landed" });
  assert.equal(hostedStackWatch(landed).message, landed.message);
});

test("a hosted tool result gets the hosted watch in its text and its structured content", () => {
  const data = { stack_id: "stack-1", watch: openWatch };
  const result = hostedToolResult({
    content: [{ type: "text" as const, text: `${openWatch.message}\n\nStack stack-1 · waiting` }, { type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
  });
  const hosted = hostedStackWatch(openWatch);
  assert.equal(result.content[0]!.text, `${hosted.message}\n\nStack stack-1 · waiting`);
  assert.deepEqual(result.structuredContent, { stack_id: "stack-1", watch: hosted });
  assert.deepEqual(JSON.parse(result.content[1]!.text), result.structuredContent);
  const plain = { content: [{ type: "text" as const, text: "ok" }], structuredContent: { key_prefix: "msk" } };
  assert.equal(hostedToolResult(plain), plain);
});

test("a hosted stack_wait status line names only the next stack_wait call, not the background watcher", async () => {
  const waiting: StackWatchEnvelope = { ...envelope, status: "waiting", blocker: null, prNumber: null };
  const config = { apiKey: "msk_test", apiBase: "http://127.0.0.1:1" } as Parameters<typeof stackWait>[1];
  const hosted = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, config, { pollStackWatch: async () => waiting, hosted: true });
  assert.match(hosted.summary, /watch not finished: call stack_wait again with timeout_s 45/);
  const local = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, config, { pollStackWatch: async () => waiting });
  assert.match(local.summary, /run mg stack watch stack-1/);
});

test("a hosted result keeps a repair's facts, adds hosted next_action, and drops local git and push steps", () => {
  const repair: StackRepairHint = {
    kind: "merge_conflict", prNumber: 12, headSha: "new-head", branch: "feature", liveParent: "main", files: ["a.ts"],
    steps: "git fetch origin main && git merge origin/main, fix a.ts, then git push", note: "Never force push.",
  };
  const data = { stack: { id: "stack-1" }, repair, watch: openWatch };
  const result = hostedToolResult({
    content: [{ type: "text" as const, text: `${openWatch.message}\n\nStack stack-1 · attention${repairSummary(repair)}` }, { type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
  });
  assert.deepEqual(result.structuredContent!.repair, {
    kind: "merge_conflict",
    prNumber: 12,
    headSha: "new-head",
    branch: "feature",
    liveParent: "main",
    files: ["a.ts"],
    next_action: 'Call cyclone_start with task "resolve_conflicts" for #12, then wait with cyclone_job until done.',
  });
  assert.ok(result.content[0]!.text.endsWith(
    'Stack stack-1 · attention\nRepair #12 (merge_conflict). Files: a.ts. Next: Call cyclone_start with task "resolve_conflicts" for #12, then wait with cyclone_job until done.',
  ), result.content[0]!.text);
  for (const local of [/git /, /push/, /\bmg\b/]) assert.doesNotMatch(result.content.map((part) => part.text).join("\n"), local);
});

test("hostedToolResult supplies actionable next_action across hosted attention repair kinds without local commands", () => {
  const cases: Array<[StackRepairHint, RegExp]> = [
    [{ kind: "ci_failure", prNumber: 12, headSha: "abc", branch: "feat", failingCheck: "lint", steps: "Run lint locally and git push" }, /cyclone_start.*fix_ci.*lint.*#12/],
    [{ kind: "vortex_findings", prNumber: 12, headSha: "abc", branch: "feat", handoff: null, findings: "f1", steps: "Fix and push" }, /review_wait_pr.*cyclone_start.*fix_findings.*review_dismiss/],
    [{ kind: "auto_land_off", prNumber: 12, headSha: "abc", branch: "feat", bounceKind: "ci_timeout", steps: "Fix and re-arm" }, /stack_set auto_land: true/],
    [{ kind: "auto_land_switched_off", prNumber: 12, headSha: "abc", branch: "feat", offReason: "cancelled", steps: "Tell human" }, /Do not re-arm Auto land/],
    [{ kind: "seam_review_stuck", prNumber: 12, headSha: "abc", branch: "feat", seamState: "reviewing", steps: "Click continue" }, /click Continue/],
    [{ kind: "restack_failed", prNumber: 12, headSha: "abc", branch: "feat", liveParent: "main", restackKind: "api_error", steps: "mg stack restack" }, /stack_restack/],
    [{ kind: "unit_abandoned", prNumber: 12, headSha: "abc", branch: "feat", steps: "Do not retarget" }, /Do not retarget PR bases/],
    [{ kind: "land_pr_closed", prNumber: 12, headSha: "abc", branch: "feat", detail: null, steps: "mg stack ensure-land-pr stack-1" }, /Ask the human.*Only on their yes.*ensure_land_pr.*reopen true/],
    [{ kind: "vortex_skipped", prNumber: 12, headSha: "abc", branch: "feat", skipReason: "repo_disabled", steps: "mg settings" }, /^Enable Vortex review on this repository or start a review with review_start_pr\.$/],
    [{ kind: "vortex_skipped", prNumber: 12, headSha: "abc", branch: "feat", skipReason: "ignored_author", steps: "mg settings" }, /^Start a review with review_start_pr\.$/],
    [{ kind: "vortex_skipped", prNumber: 12, headSha: "abc", branch: "feat", skipReason: "ignored_author", autoLandIgnoredBots: false, steps: "mg settings" }, /^Start a review with review_start_pr\. Or tell the human that a pull request by a bot on their ignore list can land without one when it is alone in its stack \(auto_land_ignored_bots, in Settings → Merging\): turning that on is their decision\.$/],
    [{ kind: "vortex_skipped", prNumber: 12, headSha: "abc", branch: "feat", skipReason: "ignored_author", autoLandIgnoredBots: true, steps: "mg settings" }, /^Start a review with review_start_pr\. auto_land_ignored_bots is on, but Auto land still asks for a review of this pull request: .*may hold it back\.$/],
  ];
  for (const [repair, expected] of cases) {
    const data = { stack: { id: "stack-1" }, repair, watch: openWatch };
    const result = hostedToolResult({
      content: [{ type: "text" as const, text: `${openWatch.message}\n\nStack stack-1 · attention${repairSummary(repair)}` }, { type: "text" as const, text: JSON.stringify(data) }],
      structuredContent: data,
    });
    const hostedRepair = result.structuredContent!.repair as unknown as { next_action: string };
    assert.match(hostedRepair.next_action, expected, repair.kind);
    for (const local of [/git /, /push/, /\bmg\b/]) assert.doesNotMatch(result.content.map((part) => part.text).join("\n"), local, repair.kind);
  }
});

test("stack_wait checks landed queue evidence after cleanup and keeps the cursor", async () => {
  const gone = { ...envelope, status: "failed" as const, assessment: "unavailable" as const, blocker: null,
    watch: stackWatchObligation({ stackId: "stack-1", terminal: "not_found" }) };
  const pollStackWatch = async () => { throw new StackWatchError("gone", gone); };
  for (const [stackId, numbers, expected] of [
    ["stack-1", [210], "landed"], ["stack-2", [210], "not_found"], ["stack-1", [], "not_found"],
    ["stack-1", [0], "not_found"], ["stack-1", null, "landing_unconfirmed"],
  ] as const) {
    const result = await stackWait({ stack_id: "stack-1", timeout_s: 0 }, {}, {
      pollStackWatch,
      readLanded: async (_, id, opts) => {
        assert.equal(id, "stack-1");
        assert.ok(opts?.timeoutMs);
        if (!numbers) throw new Error("offline");
        return { stackId, state: "landed", landedPrNumbers: numbers } as never;
      },
    });
    const data = result.data as StackWatchEnvelope;
    assert.equal(data.watch.reason, expected);
    assert.equal(data.watch.done, true);
    assert.equal(data.watch.next, null);
    assert.deepEqual(data.cursor, gone.cursor);
    if (expected === "landed") {
      assert.equal(data.status, "landed");
      assert.match(result.summary, /merge queue landed #210/);
      assert.doesNotMatch(result.summary, /failed|unavailable/);
    }
  }
});
