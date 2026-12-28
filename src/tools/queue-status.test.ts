import assert from "node:assert/strict";
import { afterEach,describe,test } from "node:test";
import { queueStatus } from "./queue-status.js";

describe("handlers", { concurrency: false }, () => {

  const cfg = {
    apiKey: "msk_live_test_mcp_key",
    apiBase: "https://api.example.test",
  };

  let originalFetch: typeof globalThis.fetch | undefined;
  let originalApiKey: string | undefined;

  afterEach(() => {
    if (originalFetch) {
      globalThis.fetch = originalFetch;
      originalFetch = undefined;
    }
    if (originalApiKey === undefined) delete process.env.MERGESTORM_API_KEY;
    else process.env.MERGESTORM_API_KEY = originalApiKey;
    originalApiKey = undefined;
  });

  function mockFetch(
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    originalFetch ??= globalThis.fetch;
    globalThis.fetch = async (input) =>
      new Response(JSON.stringify(
        String(input).includes("/stacks/queue") && status === 200 && body && typeof body === "object" && "stacks" in body
          ? { entries: [] }
          : body,
      ), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });
  }

  test("queue_status says why an entry runs alone and drops the batch note that repeats it", async () => {
    const base = { stackId: "stack-1", owner: "acme", repo: "widgets", position: 1 };
    const held = "held out of batches: is a multi-PR stack; runs alone once the 1 older entry ahead of it has landed or bounced";
    const alone = (text: string) => ({ kind: "several_open_prs", text });
    mockFetch(200, {
      entries: [
        { ...base, id: "q1", state: "waiting", waitReason: "ci_pending on #42", alone: alone("Running alone: because") },
        { ...base, id: "q2", state: "queued", waitReason: held, alone: alone("Will run alone: because") },
        { ...base, id: "q3", state: "queued", waitReason: held },
      ],
    });
    const result = await queueStatus(undefined, cfg);
    assert.deepEqual(result.summary.split("\n"), [
      "waiting · acme/widgets · stack stack-1 · ci_pending on #42 · Running alone: because",
      "queued · acme/widgets · stack stack-1 · Will run alone: because",
      `queued · acme/widgets · stack stack-1 · ${held}`,
    ]);
  });

  test("queue_status names the CI job an entry waits for when it has no other note", async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 1_000).toISOString();
    const checks = [{ name: "CI scope", state: "queued", startedAt: minutesAgo(16), completedAt: null }];
    const base = { stackId: "stack-1", owner: "acme", repo: "widgets", position: 1, state: "running", ci: { sha: "abc", observedAt: minutesAgo(1), checks } };
    mockFetch(200, { entries: [{ ...base, id: "q1", waitReason: null }, { ...base, id: "q2", waitReason: "updating #42 from main" }] });
    const result = await queueStatus(undefined, cfg);
    assert.deepEqual(result.summary.split("\n"), [
      'running · acme/widgets · stack stack-1 · waiting on "CI scope", queued for 16m (0 of 1 checks passed)',
      "running · acme/widgets · stack stack-1 · updating #42 from main",
    ]);
  });

  test("queue_status lists live entries over the Bearer queue endpoint", async () => {
    originalFetch ??= globalThis.fetch;
    let requestUrl = "";
    let authorization = "";
    globalThis.fetch = async (input, init) => {
      requestUrl = String(input);
      authorization = new Headers(init?.headers).get("Authorization") ?? "";
      return Response.json({
        entries: [
          {
            id: "queue-1",
            stackId: "stack-1",
            owner: "acme",
            repo: "widgets",
            state: "waiting",
            position: 1,
          },
        ],
      });
    };

    const result = await queueStatus(undefined, cfg);
    assert.equal(requestUrl, "https://api.example.test/api/v1/stacks/queue");
    assert.equal(authorization, `Bearer ${cfg.apiKey}`);
    assert.equal(result.summary, "waiting · acme/widgets · stack stack-1");
    const entries = result.data.entries as Array<{ id: string }>;
    assert.equal(entries[0]?.id, "queue-1");
  });

  test("queue_status prints the stewardess's advice under its entry", async () => {
    const entry = { id: "queue-1", stackId: "stack-1", owner: "acme", repo: "widgets", state: "queued", position: 1 };
    const stewardess = { text: "Keep apart from #12: both change the claim function.", at: "2026-12-24T20:00:00Z" };
    mockFetch(200, { entries: [{ ...entry, stewardess }, { ...entry, id: "queue-2", stackId: "stack-2", stewardess: null }] });
    const result = await queueStatus(undefined, cfg);
    assert.equal(
      result.summary,
      "queued · acme/widgets · stack stack-1\n  Stewardess: Keep apart from #12: both change the claim function.\nqueued · acme/widgets · stack stack-2",
    );
  });

  test("queue_status says how long landing usually takes on live entries only", async () => {
    const entry = { id: "queue-1", stackId: "stack-1", owner: "acme", repo: "widgets", state: "queued", position: 1 };
    const landingTime = { medianSeconds: 180, p90Seconds: 720, landings: 20 };
    mockFetch(200, { entries: [{ ...entry, landingTime }, { ...entry, state: "running", landingTime: null }, { ...entry, state: "bounced", landingTime }] });
    const result = await queueStatus(undefined, cfg);
    assert.equal(
      result.summary,
      "queued · acme/widgets · stack stack-1 · Half land within 3 min, 9 of 10 within 12 min\nrunning · acme/widgets · stack stack-1\nbounced · acme/widgets · stack stack-1",
    );
  });

  test("queue_status describes bounced entries with kind and head sha", async () => {
    mockFetch(200, {
      entries: [
        {
          id: "queue-bounced",
          stackId: "stack-1",
          owner: "acme",
          repo: "widgets",
          state: "bounced",
          position: 0,
          waitReason: null,
          bounceReason: "ci_failure",
          bounceDetail: {
            kind: "ci_failure",
            prNumber: 42,
            headSha: "abcdef1234567890",
          },
          verifyHeadSha: null,
        },
      ],
    });

    const result = await queueStatus(undefined, cfg);
    assert.equal(
      result.summary,
      "bounced · acme/widgets#42 · stack stack-1 · ci_failure · abcdef1",
    );
  });

  test("queue_status filters all live and bounced entries by stack_id", async () => {
    mockFetch(200, {
      entries: [
        {
          id: "queue-1",
          stackId: "stack-1",
          owner: "acme",
          repo: "widgets",
          state: "queued",
          position: 1,
          waitReason: "awaiting_checks",
          bounceReason: null,
          bounceDetail: null,
          verifyHeadSha: "1234567890abcdef",
        },
        {
          id: "queue-bounced",
          stackId: "stack-1",
          owner: "acme",
          repo: "widgets",
          state: "bounced",
          position: 0,
          waitReason: null,
          bounceReason: "ci_failure",
          bounceDetail: {
            kind: "ci_failure",
            prNumber: 42,
            headSha: "abcdef1234567890",
          },
          verifyHeadSha: null,
        },
        {
          id: "queue-other-stack",
          stackId: "stack-2",
          owner: "acme",
          repo: "widgets",
          state: "queued",
          position: 2,
          waitReason: "awaiting_checks",
          bounceReason: null,
          bounceDetail: null,
          verifyHeadSha: "fedcba9876543210",
        },
      ],
    });

    const result = await queueStatus("stack-1", cfg);
    assert.equal(
      result.summary,
      "queued · acme/widgets · stack stack-1 · awaiting_checks · 1234567\n" +
        "bounced · acme/widgets#42 · stack stack-1 · ci_failure · abcdef1",
    );
    const entries = result.data.entries as Array<{ id: string }>;
    assert.deepEqual(entries.map((entry) => entry.id), ["queue-1", "queue-bounced"]);
    assert.doesNotMatch(result.summary, /stack-2/);
  });

  test("queue_status scopes stack lookups before the capped bounced history read", async () => {
    originalFetch ??= globalThis.fetch;
    let requestUrl = "";
    globalThis.fetch = async (input) => {
      requestUrl = String(input);
      const scoped = requestUrl.includes("?stackId=stack-1");
      return Response.json({
        entries: scoped
          ? [{
              id: "queue-bounced",
              stackId: "stack-1",
              owner: "acme",
              repo: "widgets",
              state: "bounced",
              bounceReason: "ci_failure",
            }]
          : Array.from({ length: 10 }, (_, index) => ({
              id: `other-${index}`,
              stackId: "other-stack",
              owner: "acme",
              repo: "widgets",
              state: "bounced",
            })),
      });
    };

    const result = await queueStatus("stack-1", cfg);
    assert.equal(requestUrl, "https://api.example.test/api/v1/stacks/queue?stackId=stack-1");
    assert.equal(result.isError, undefined);
    assert.equal((result.data.entries as Array<{ id: string }>)[0]?.id, "queue-bounced");
  });

  test("queue_status matches UUID stack filters case-insensitively", async () => {
    mockFetch(200, {
      entries: [
        {
          id: "queue-uuid",
          stackId: "123e4567-e89b-12d3-a456-426614174000",
          owner: "acme",
          repo: "widgets",
          state: "queued",
          position: 1,
          waitReason: "awaiting_checks",
          bounceReason: null,
          bounceDetail: null,
          verifyHeadSha: "1234567890abcdef",
        },
      ],
    });

    const result = await queueStatus("123E4567-E89B-12D3-A456-426614174000", cfg);
    assert.equal(result.isError, undefined);
    assert.deepEqual(
      (result.data.entries as Array<{ id: string }>).map((entry) => entry.id),
      ["queue-uuid"],
    );
  });

  test("queue_status describes an empty queue as neither live nor bounced", async () => {
    mockFetch(200, { entries: [] });
    const result = await queueStatus(undefined, cfg);
    assert.equal(result.isError, undefined);
    assert.equal(result.summary, "No merge queue entries (live or bounced)");
    assert.deepEqual(result.data.entries, []);
  });

  test("queue_status returns a structured not-found error for a stack filter", async () => {
    mockFetch(200, { entries: [] });
    const result = await queueStatus("not-queued", cfg);
    assert.equal(result.isError, true);
    assert.deepEqual(result.data.error, {
      code: "queue_entry_not_found",
      message: "Queue entry not found for stack: not-queued",
      stack_id: "not-queued",
    });
    assert.doesNotMatch((result.data.error as { message: string }).message, /Live/);
  });
});
