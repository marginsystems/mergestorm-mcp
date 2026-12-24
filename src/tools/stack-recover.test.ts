import assert from "node:assert/strict";
import { test } from "node:test";
import { CommandError, type StackDto } from "mergestorm/client";
import { STACK_RECOVER_ACTIONS, stackRecover, stackRecoverSchema } from "./stack-recover.js";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function makeStack(overrides: Partial<StackDto> = {}): StackDto {
  return {
    id: "stack-1",
    owner: "acme",
    repo: "widgets",
    trunkBranch: "main",
    landTarget: "main",
    archivedAt: null,
    layers: [{
      branch: "feat/a",
      parentBranch: "main",
      prNumber: 12,
      position: 1,
      state: "clean",
      openedAt: "2026-11-30T00:00:00Z",
      mergedAt: null,
      closedAt: null,
      additions: 10,
      deletions: 2,
      openAdditions: 10,
      openDeletions: 2,
      title: "Feat A",
      htmlUrl: "https://github.com/acme/widgets/pull/12",
      ciStatus: "success",
      reviewStatus: "approved",
      vortexStatus: "all_clear",
      cycloneStatus: null,
      checks: { total: 1, success: 1, pending: 0, failure: 0, failingName: null },
      conflictDetail: null,
      lastRestackedSha: null,
      mergeable: true,
      mergeableState: "clean",
      headSha: HEAD_A,
      mergeableHeadSha: HEAD_A,
    }],
    ...overrides,
  };
}

test("stack_recover excludes close from allowed actions", () => {
  assert.deepEqual([...STACK_RECOVER_ACTIONS], ["resume_seam", "ensure_land_pr", "sync"]);
  assert.equal(stackRecoverSchema.action.safeParse("close").success, false);
});

test("stack_recover resume_seam handles fresh and repeated requests", async () => {
  let calls = 0;
  const first = await stackRecover({ stack_id: "stack-1", action: "resume_seam", expected_head_sha: HEAD_A }, {}, {
    getEnrichedStack: async () => makeStack(),
    resumeSeam: async (id) => {
      calls++;
      assert.equal(id, "stack-1");
      return { seamPrNumber: 12, headSha: HEAD_A, duplicate: false };
    },
  });
  assert.notEqual(first.isError, true);
  assert.equal(calls, 1);
  assert.equal(first.data.repeated, false);
  assert.match(String(first.data.next_action), /stack_wait/);

  const repeated = await stackRecover({ stack_id: "stack-1", action: "resume_seam" }, {}, {
    getEnrichedStack: async () => makeStack(),
    resumeSeam: async () => ({ seamPrNumber: 12, headSha: HEAD_A, duplicate: true }),
  });
  assert.notEqual(repeated.isError, true);
  assert.equal(repeated.data.repeated, true);
  assert.match(repeated.summary, /already queued/i);
});

test("stack_recover refuses moved head before mutating", async () => {
  let mutated = 0;
  const result = await stackRecover({ stack_id: "stack-1", action: "resume_seam", expected_head_sha: HEAD_A }, {}, {
    getEnrichedStack: async () => makeStack({ layers: [{ ...makeStack().layers[0]!, headSha: HEAD_B, mergeableHeadSha: HEAD_B }] }),
    resumeSeam: async () => { mutated++; return {}; },
  });
  assert.equal(result.isError, true);
  assert.equal(mutated, 0);
  assert.equal((result.data.error as { code: string }).code, "head_changed");
  assert.equal(result.data.live_head_sha, HEAD_B);
  assert.match(String(result.data.next_action), /stack_status/);
});

test("stack_recover refuses resume_seam and ensure_land_pr while an agent is busy, but allows sync", async () => {
  const busyStack = makeStack({
    layers: [{
      ...makeStack().layers[0]!,
      vortexStatus: "reviewing",
      agentsBusy: { vortex: true, cyclone: false, headSha: HEAD_A },
    }],
  });
  let mutated = 0;
  const blocked = await stackRecover({ stack_id: "stack-1", action: "resume_seam" }, {}, {
    getEnrichedStack: async () => busyStack,
    resumeSeam: async () => { mutated++; return {}; },
  });
  assert.equal(blocked.isError, true);
  assert.equal(mutated, 0);
  assert.equal((blocked.data.error as { code: string }).code, "agents_busy");
  assert.match(String(blocked.data.next_action), /stack_wait/);

  const synced = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => busyStack,
    syncStack: async () => ({ stack: busyStack, deleted: false }),
  });
  assert.notEqual(synced.isError, true);
  assert.match(String(synced.data.next_action), /wait with stack_wait until agents are idle/i);
});

test("stack_recover propagates unauthorized caller errors without inventing a next action", async () => {
  await assert.rejects(
    () => stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
      getEnrichedStack: async () => { throw new CommandError("Forbidden", 1, "forbidden"); },
    }),
    (err: unknown) => err instanceof CommandError && err.code === "forbidden",
  );
  await assert.rejects(
    () => stackRecover({ stack_id: "stack-1", action: "resume_seam" }, {}, {
      getEnrichedStack: async () => makeStack(),
      resumeSeam: async () => { throw new CommandError("API key invalid", 1, "auth_invalid"); },
    }),
    (err: unknown) => err instanceof CommandError && err.code === "auth_invalid",
  );
});

test("stack_recover ensure_land_pr refuses missing trunk or missing unit with next_action null and succeeds when trunk exists", async () => {
  let calls = 0;
  const noUnit = await stackRecover({ stack_id: "stack-1", action: "ensure_land_pr" }, {}, {
    getEnrichedStack: async () => makeStack(),
    ensureLandPr: async () => { calls++; return {}; },
  });
  assert.equal(noUnit.isError, true);
  assert.equal(calls, 0);
  assert.equal((noUnit.data.error as { code: string }).code, "unit_not_found");
  assert.equal(noUnit.data.next_action, null);

  const missingTrunk = await stackRecover({ stack_id: "stack-1", action: "ensure_land_pr" }, {}, {
    getEnrichedStack: async () => makeStack({
      unit: {
        id: "u-4",
        uNumber: 4,
        branch: "mg-stack-4",
        landTarget: "main",
        state: "awaiting_land",
        landPrNumber: null,
        landingBlockReason: "landing blocked: land_pr_unavailable: Validation Failed: head invalid",
        members: [],
        landPr: null,
      },
    }),
    ensureLandPr: async () => { calls++; return {}; },
  });
  assert.equal(missingTrunk.isError, true);
  assert.equal(calls, 0);
  assert.equal((missingTrunk.data.error as { code: string; reason?: string }).reason, "missing_trunk");
  assert.equal(missingTrunk.data.next_action, null);

  const liveUnitStack = makeStack({
    unit: {
      id: "u-4",
      uNumber: 4,
      branch: "mg-stack-4",
      landTarget: "main",
      state: "awaiting_land",
      landPrNumber: null,
      landingBlockReason: "landing blocked: land_pr_unavailable: transient 502",
      members: [],
      landPr: null,
    },
  });
  const created = await stackRecover({ stack_id: "stack-1", action: "ensure_land_pr" }, {}, {
    getEnrichedStack: async () => liveUnitStack,
    ensureLandPr: async () => ({ landPrNumber: 99, created: false, unitId: "u-4", uNumber: 4 }),
  });
  assert.notEqual(created.isError, true);
  assert.equal(created.data.repeated, true);
  assert.match(String(created.data.next_action), /#99.*stack_wait/);
});

test("stack_recover sync asks the human before opening a closed land PR again (#10617)", async () => {
  const stack = makeStack({
    layers: [{ ...makeStack().layers[0]!, state: "merged" }],
    unit: {
      id: "u-4",
      uNumber: 4,
      branch: "mg-stack-4",
      landTarget: "main",
      state: "growing",
      landPrNumber: 99,
      landingBlockReason: "landing blocked: land_pr_closed: land PR #99 was closed without merging at abcdef0",
      members: [],
      landPr: null,
    },
  });
  const synced = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => stack,
    syncStack: async () => ({ stack, deleted: false }),
  });
  assert.notEqual(synced.isError, true);
  assert.match(String(synced.data.next_action), /^Ask the human.*closed without merging.*Only on their yes.*"ensure_land_pr" and reopen true/);

  const sent: unknown[] = [];
  const refused = await stackRecover({ stack_id: "stack-1", action: "ensure_land_pr" }, {}, {
    getEnrichedStack: async () => stack,
    ensureLandPr: async (_id, _cfg, opts) => {
      sent.push(opts);
      throw new CommandError("Land PR #99 was closed without merging", 1, "land_pr_closed");
    },
  });
  assert.equal(refused.isError, true);
  assert.equal((refused.data.error as { code: string }).code, "land_pr_closed");
  assert.match(String(refused.data.next_action), /^Ask the human.*reopen true/);

  const reopened = await stackRecover({ stack_id: "stack-1", action: "ensure_land_pr", reopen: true }, {}, {
    getEnrichedStack: async () => stack,
    ensureLandPr: async (_id, _cfg, opts) => {
      sent.push(opts);
      return { landPrNumber: 100, created: true };
    },
  });
  assert.notEqual(reopened.isError, true);
  assert.match(String(reopened.data.next_action), /Land PR #100 opened/);
  assert.deepEqual(sent, [{ reopen: false }, { reopen: true }]);
});

test("stack_recover distinguishes closed or missing stacks from a confirmed landing", async () => {
  const missing = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => null,
  });
  assert.equal(missing.isError, true);
  assert.equal(missing.data.stack_state, "missing_or_closed");
  assert.equal(missing.data.confirmed_landed, false);
  assert.equal(missing.data.next_action, null);
  assert.equal((missing.data.watch as { reason: string }).reason, "not_found");

  const closed = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => makeStack({ archivedAt: "2026-11-30T10:00:00Z" }),
  });
  assert.equal(closed.isError, true);
  assert.equal(closed.data.stack_state, "closed");
  assert.equal(closed.data.confirmed_landed, false);
  assert.equal(closed.data.next_action, null);

  const deletedBySync = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => makeStack(),
    syncStack: async () => ({ stack: null, chain: [], deleted: true }),
  });
  assert.notEqual(deletedBySync.isError, true);
  assert.equal(deletedBySync.data.stack_state, "missing_or_closed");
  assert.equal(deletedBySync.data.confirmed_landed, false);
  assert.equal(deletedBySync.data.next_action, null);
  assert.equal((deletedBySync.data.watch as { reason: string }).reason, "not_found");
  assert.match(deletedBySync.summary, /landing is unconfirmed/i);
});

test("stack_recover sync returns concrete next_action only when live state supports it", async () => {
  const stuckSeam = makeStack({
    layers: [{ ...makeStack().layers[0]!, headSha: HEAD_A, mergeableHeadSha: HEAD_A }],
    unit: {
      id: "u-4",
      uNumber: 4,
      branch: "mg-stack-4",
      landTarget: "main",
      state: "growing",
      landPrNumber: null,
      landingBlockReason: null,
      members: [
        {
          prNumber: 11,
          openedAt: null,
          mergedAt: "2026-11-30T00:00:00Z",
          closedAt: null,
          additions: null,
          deletions: null,
          openAdditions: null,
          openDeletions: null,
          branch: "feat/base",
          position: 0,
          seamState: "none",
          seamReviewedSha: null,
          promotedHeadSha: "promoted",
          promotedAt: "2026-11-30T00:00:00Z",
        },
        {
          prNumber: 12,
          openedAt: null,
          mergedAt: null,
          closedAt: null,
          additions: null,
          deletions: null,
          openAdditions: null,
          openDeletions: null,
          branch: "feat/a",
          position: 1,
          seamState: "reviewing",
          seamReviewedSha: HEAD_A,
          promotedHeadSha: null,
          promotedAt: "2026-11-30T00:00:00Z",
        },
      ],
      landPr: null,
    },
  });
  const seamSynced = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => stuckSeam,
    syncStack: async () => ({ stack: stuckSeam, deleted: false }),
  });
  assert.match(String(seamSynced.data.next_action), /stack_recover.*resume_seam/);

  const abandoned = makeStack({
    unit: {
      id: "u-4",
      uNumber: 4,
      branch: "mg-stack-4",
      landTarget: "main",
      state: "abandoned",
      landPrNumber: null,
      landingBlockReason: null,
      members: [],
      landPr: null,
    },
  });
  const abandonedSynced = await stackRecover({ stack_id: "stack-1", action: "sync" }, {}, {
    getEnrichedStack: async () => abandoned,
    syncStack: async () => ({ stack: abandoned, deleted: false }),
  });
  assert.equal(abandonedSynced.data.next_action, null);
});
