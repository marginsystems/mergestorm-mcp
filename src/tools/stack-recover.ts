import { z } from "zod";
import {
  CommandError,
  ensureLandPr,
  getEnrichedStack,
  resumeSeam,
  sameHead,
  stackBlockers,
  stackWatchObligation,
  syncStack,
  type Config,
  type EnsureLandPrResult,
  type ResumeSeamResult,
  type StackDto,
  type SyncStackResult,
  isTeamRefusal,
} from "mergestorm/client";
import { withWatchText } from "./stack-wait.js";
import type { ToolPayload } from "./types.js";

export const STACK_RECOVER_ACTIONS = ["resume_seam", "ensure_land_pr", "sync"] as const;
export type StackRecoverAction = (typeof STACK_RECOVER_ACTIONS)[number];

export const stackRecoverSchema = {
  stack_id: z.string().min(1),
  action: z.enum(STACK_RECOVER_ACTIONS),
  expected_head_sha: z.string().regex(/^[0-9a-fA-F]{7,40}$/).optional(),
  reopen: z.boolean().optional().describe(
    "Only with ensure_land_pr: open a land PR again after someone closed the last one without merging. Set it only when the human said this work should still land.",
  ),
};

export type StackRecoverInput = {
  stack_id: string;
  action: StackRecoverAction;
  expected_head_sha?: string;
  reopen?: boolean;
};

export type StackRecoverDeps = {
  getEnrichedStack?: (stackId: string, cfg?: Config) => Promise<StackDto | null>;
  resumeSeam?: (stackId: string, cfg?: Config) => Promise<ResumeSeamResult>;
  ensureLandPr?: (stackId: string, cfg?: Config, opts?: { reopen?: boolean }) => Promise<EnsureLandPrResult>;
  syncStack?: (stackId: string, cfg?: Config) => Promise<SyncStackResult>;
};

const MISSING_TRUNK_RE = /head invalid|branch.*(missing|deleted|not found)|reference does not exist|no_branch/i;

function isTrunkMissingDetail(detail: string | null | undefined): boolean {
  return Boolean(detail && MISSING_TRUNK_RE.test(detail));
}

function errorPayload(
  code: string,
  message: string,
  extra: Record<string, unknown>,
  reason?: string,
): ToolPayload {
  return {
    isError: true,
    summary: message,
    data: {
      ...extra,
      error: {
        code,
        message,
        ...(reason ? { reason } : {}),
      },
    },
  };
}

function askBeforeReopen(stackId: string): string {
  return `Ask the human whether stack ${stackId} should still land: its land PR was closed without merging. Only on their yes, call stack_recover with action "ensure_land_pr" and reopen true.`;
}

function syncNextAction(stackId: string, stack: StackDto): string | null {
  if (stack.archivedAt) return null;
  const state = stackBlockers(stack, []);
  if (state.busy.length > 0 || state.agents?.busy.vortex || state.agents?.busy.cyclone) {
    return `Vortex or Cyclone is currently working on stack ${stackId}; wait with stack_wait until agents are idle.`;
  }
  if (state.repair?.kind === "seam_review_stuck") {
    return `Call stack_recover with action "resume_seam" for stack ${stackId}, then watch with stack_wait.`;
  }
  if (state.repair?.kind === "land_pr_unavailable") {
    if (isTrunkMissingDetail(state.repair.detail)) return null;
    return `Call stack_recover with action "ensure_land_pr" for stack ${stackId}, then watch with stack_wait.`;
  }
  if (state.repair?.kind === "land_pr_closed") {
    return askBeforeReopen(stackId);
  }
  if (state.repair?.kind === "unit_abandoned" || state.repair?.kind === "auto_land_switched_off") {
    return null;
  }
  if (state.attention) {
    return `Inspect stack_status for ${stackId} and resolve #${state.attention.prNumber} (${state.attention.blocker}) before resuming stack_wait.`;
  }
  return `Stack ${stackId} synced with no immediate blocker; continue watching with stack_wait.`;
}

export async function stackRecover(
  input: StackRecoverInput,
  cfg?: Config,
  deps: StackRecoverDeps = {},
): Promise<ToolPayload> {
  const stackId = input.stack_id.trim();
  const readStack = deps.getEnrichedStack ?? getEnrichedStack;
  const live = await readStack(stackId, cfg);

  if (!live) {
    const watch = stackWatchObligation({ stackId, terminal: "not_found" });
    return errorPayload(
      "stack_not_found",
      `Stack ${stackId} was not found for this account. Mergestorm deletes a stack once none of its layers is open, which can mean merged or closed; landing is unconfirmed.`,
      {
        stack_id: stackId,
        action: input.action,
        stack_state: "missing_or_closed",
        confirmed_landed: false,
        next_action: null,
        watch,
      },
    );
  }

  if (live.archivedAt) {
    const watch = stackWatchObligation({ stackId, terminal: "archived" });
    return errorPayload(
      "stack_closed",
      `Stack ${stackId} is closed or archived (archivedAt ${live.archivedAt}), not confirmed landed. Automatic recovery does not run on closed stacks.`,
      {
        stack_id: stackId,
        action: input.action,
        stack_state: "closed",
        confirmed_landed: false,
        next_action: null,
        watch,
      },
    );
  }

  const liveBlockers = stackBlockers(live, []);
  const liveHeadSha =
    liveBlockers.currentCandidate?.headSha ??
    live.layers.find((layer) => !layer.mergedAt && !layer.closedAt)?.headSha ??
    null;

  if (input.expected_head_sha && (!liveHeadSha || !sameHead(liveHeadSha, input.expected_head_sha))) {
    const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
    const nextAction = `Refresh live state with stack_status for ${stackId} before retrying recovery on the new head.`;
    return errorPayload(
      "head_changed",
      `Refused ${input.action} on stack ${stackId}: expected head ${input.expected_head_sha}, live head is ${liveHeadSha ?? "unknown"}. ${nextAction}`,
      {
        stack_id: stackId,
        action: input.action,
        expected_head_sha: input.expected_head_sha,
        live_head_sha: liveHeadSha,
        next_action: nextAction,
        watch,
      },
    );
  }

  if (input.action !== "sync") {
    const busyVortex = liveBlockers.agents?.busy.vortex === true;
    const busyCyclone = liveBlockers.agents?.busy.cyclone === true;
    if (liveBlockers.busy.length > 0 || busyVortex || busyCyclone) {
      const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
      const nextAction = `Wait with stack_wait on ${stackId} until busy agents finish before running ${input.action}.`;
      return errorPayload(
        "agents_busy",
        `Refused ${input.action} on stack ${stackId}: Vortex or Cyclone is currently active on this stack. ${nextAction}`,
        {
          stack_id: stackId,
          action: input.action,
          busy: liveBlockers.busy,
          agents: liveBlockers.agents,
          next_action: nextAction,
          watch,
        },
      );
    }
  }

  if (input.action === "ensure_land_pr") {
    if (!live.unit) {
      const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
      return errorPayload(
        "unit_not_found",
        `Refused ensure_land_pr on stack ${stackId}: no review unit trunk exists for this stack.`,
        {
          stack_id: stackId,
          action: input.action,
          next_action: null,
          watch,
        },
      );
    }
    if (live.unit.state === "abandoned" || live.unit.state === "landed") {
      const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
      return errorPayload(
        "unit_terminal",
        `Refused ensure_land_pr on stack ${stackId}: review unit is ${live.unit.state}.`,
        {
          stack_id: stackId,
          action: input.action,
          unit_state: live.unit.state,
          confirmed_landed: live.unit.state === "landed",
          next_action: null,
          watch,
        },
      );
    }
    if (isTrunkMissingDetail(live.unit.landingBlockReason)) {
      const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
      return errorPayload(
        "ensure_land_pr_failed",
        `Refused ensure_land_pr on stack ${stackId}: owned trunk branch ${live.unit.branch} is missing (${live.unit.landingBlockReason}). Restore the trunk branch or ask the human how to proceed.`,
        {
          stack_id: stackId,
          action: input.action,
          trunk_branch: live.unit.branch,
          next_action: null,
          watch,
        },
        "missing_trunk",
      );
    }
  }

  try {
    if (input.action === "resume_seam") {
      const result = await (deps.resumeSeam ?? resumeSeam)(stackId, cfg);
      const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
      const pr = typeof result.seamPrNumber === "number" ? ` #${result.seamPrNumber}` : "";
      const head = typeof result.headSha === "string" && result.headSha ? ` at ${result.headSha.slice(0, 7)}` : "";
      const repeated = result.duplicate === true;
      const nextAction = repeated
        ? `Seam review is already queued or running for stack ${stackId}; call stack_wait with the returned cursor until it settles.`
        : `Seam review re-queued for stack ${stackId}; call stack_wait with the returned cursor until it settles.`;
      return {
        summary: withWatchText(watch, `${repeated ? "Seam review already queued" : "Seam review re-queued"}${pr}${head} on stack ${stackId}. Next: ${nextAction}`),
        data: {
          stack_id: stackId,
          action: input.action,
          repeated,
          result,
          next_action: nextAction,
          watch,
        },
      };
    }

    if (input.action === "ensure_land_pr") {
      const result = await (deps.ensureLandPr ?? ensureLandPr)(stackId, cfg, { reopen: input.reopen === true });
      const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
      const pr = typeof result.landPrNumber === "number"
        ? result.landPrNumber
        : typeof result.prNumber === "number"
          ? result.prNumber
          : null;
      const repeated = result.created === false;
      const nextAction = repeated
        ? `Land PR${pr != null ? ` #${pr}` : ""} already exists for stack ${stackId}; call stack_wait with the returned cursor until it lands.`
        : `Land PR${pr != null ? ` #${pr}` : ""} opened for stack ${stackId}; call stack_wait with the returned cursor until it lands.`;
      return {
        summary: withWatchText(watch, `${repeated ? "Land PR already open" : "Land PR ensured"}${pr != null ? ` #${pr}` : ""} on stack ${stackId}. Next: ${nextAction}`),
        data: {
          stack_id: stackId,
          action: input.action,
          repeated,
          result,
          next_action: nextAction,
          watch,
        },
      };
    }

    const result = await (deps.syncStack ?? syncStack)(stackId, cfg);
    if (result.deleted === true) {
      const watch = stackWatchObligation({ stackId, terminal: "not_found" });
      return {
        summary: withWatchText(
          watch,
          `Stack ${stackId} has no open layers and was deleted from Mergestorm (closed or merged — landing is unconfirmed; check GitHub).`,
        ),
        data: {
          stack_id: stackId,
          action: input.action,
          stack_state: "missing_or_closed",
          confirmed_landed: false,
          deleted: true,
          result,
          next_action: null,
          watch,
        },
      };
    }

    const syncedStack = result.stack ?? live;
    if (syncedStack.archivedAt) {
      const watch = stackWatchObligation({ stackId, terminal: "archived" });
      return {
        summary: withWatchText(watch, `Stack ${stackId} is closed or archived (not confirmed landed).`),
        data: {
          stack_id: stackId,
          action: input.action,
          stack_state: "closed",
          confirmed_landed: false,
          result,
          next_action: null,
          watch,
        },
      };
    }

    const watch = stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true });
    const nextAction = syncNextAction(stackId, syncedStack);
    return {
      summary: withWatchText(
        watch,
        `Synced stack ${stackId}.${nextAction ? ` Next: ${nextAction}` : ""}`,
      ),
      data: {
        stack_id: stackId,
        action: input.action,
        stack_state: "open",
        confirmed_landed: false,
        result,
        next_action: nextAction,
        watch,
      },
    };
  } catch (err) {
    if (isTeamRefusal(err)) throw err;
    if (err instanceof CommandError && err.code === "stack_not_found") {
      const watch = stackWatchObligation({ stackId, terminal: "not_found" });
      return errorPayload(
        "stack_not_found",
        `Stack ${stackId} was not found for this account. Landing is unconfirmed; check GitHub before reporting it landed.`,
        {
          stack_id: stackId,
          action: input.action,
          stack_state: "missing_or_closed",
          confirmed_landed: false,
          next_action: null,
          watch,
        },
      );
    }
    if (err instanceof CommandError && err.code === "land_pr_closed") {
      const nextAction = askBeforeReopen(stackId);
      return errorPayload(
        "land_pr_closed",
        `Refused ${input.action} on stack ${stackId}: its land PR was closed without merging, so it stays closed. ${nextAction}`,
        {
          stack_id: stackId,
          action: input.action,
          next_action: nextAction,
          watch: stackWatchObligation({ stackId, terminal: null, unread: true, freshCursor: true }),
        },
      );
    }
    throw err;
  }
}
