import {
  isTeamRefusal,
  loadConfig,
  stackBlockersSummary,
  waitForStack,
  type StackWaitDependencies,
  StackWatchError,
  StackWatchTimeoutError,
  stackWatchBackgroundCommand,
  stackWatchObligation,
  type Config,
  type StackRepairHint,
  type StackWatchObligation,
  type StackWatchNextArgs,
  type StackWatchCursor,
  type StackWatchEnvelope,
} from "mergestorm/client";
import { z } from "zod";
import type { ToolResult } from "../tool-result.js";
import type { ToolPayload } from "./types.js";
import { chatTaskNote, trackInChat } from "./chat-task.js";

export const stackWaitSchema = {
  stack_id: z.string().trim().min(1),
  timeout_s: z.number().finite().min(0).max(45).default(45),
  enrolled_head_sha: z.string().nullable().optional(),
  after_finished_at: z.string().nullable().optional(),
  bounce_id: z.string().nullable().optional(),
  ci_failure_seen: z.string().nullable().optional(),
  ci_pending_seen: z.string().nullable().optional(),
  queue_stalled_seen: z.string().nullable().optional(),
};

export type StackWaitInput = {
  stack_id: string;
  timeout_s?: number;
  enrolled_head_sha?: string | null;
  after_finished_at?: string | null;
  bounce_id?: string | null;
  ci_failure_seen?: string | null;
  ci_pending_seen?: string | null;
  queue_stalled_seen?: string | null;
};

export function repairSummary(repair: StackRepairHint | null | undefined): string {
  if (!repair) return "";
  const files = "files" in repair && repair.files.length ? ` Files: ${repair.files.join(", ")}.` : "";
  const note = "note" in repair && repair.note ? ` ${repair.note}` : "";
  return `\nRepair #${repair.prNumber} (${repair.kind}).${files} ${repair.steps}${note}`;
}

export function withWatchText(watch: StackWatchObligation, body: string): string {
  return `${watch.message}\n\n${body}`;
}

export type HostedStackWatch = Omit<StackWatchObligation, "next"> & { next: { tool: "stack_wait"; args: StackWatchNextArgs } | null };

const KEEP_EARLIER_CURSOR = "If you already hold a cursor from an earlier stack_wait on this stack, keep passing that cursor instead.";

export function hostedStackWatch(watch: StackWatchObligation): HostedStackWatch {
  if (watch.done) {
    return {
      ...watch,
      next: null,
      message: watch.reason === "not_found"
        ? "No stack with this id exists for this account. Mergestorm deletes a stack once none of its layers is open, which can mean merged or closed, so landing is unconfirmed: check on GitHub that each PR is merged before reporting it landed. The watch is done."
        : watch.message,
    };
  }
  const args = watch.next?.args;
  const attention = watch.reason === "attention";
  const retry = watch.reason === "rate_limited" ? " Wait retry_after_seconds first." : "";
  const failed = watch.reason === "failed" ? " This read failed; if the next one fails too, tell the human the stack is no longer watched." : "";
  const keep = watch.message.includes(KEEP_EARLIER_CURSOR) ? ` ${KEEP_EARLIER_CURSOR}` : "";
  const resume = args
    ? attention
      ? ` After the blocker is handled, call stack_wait ${JSON.stringify(args)}.`
      : ` Next call: stack_wait ${JSON.stringify(args)}.`
    : "";
  return {
    ...watch,
    next: args && !attention ? { tool: "stack_wait", args } : null,
    message: `This stack is not landed and the watch is not done.${retry}${failed}${resume}${keep}`,
  };
}

type HostedStackRepair = Omit<StackRepairHint, "steps" | "note"> & { next_action: string };

function hostedRepairNextAction(repair: StackRepairHint): string {
  switch (repair.kind) {
    case "merge_conflict":
    case "restack_conflict":
      return `Call cyclone_start with task "resolve_conflicts" for #${repair.prNumber}, then wait with cyclone_job until done.`;
    case "restack_failed":
      return "Call stack_restack to retry the restack, or call stack_status to inspect the restack error.";
    case "ci_failure":
      return `Call cyclone_start with task "fix_ci"${repair.failingCheck ? ` (failing_check: "${repair.failingCheck}")` : ""} for #${repair.prNumber}, then wait with cyclone_job until done.`;
    case "vortex_findings":
    case "cyclone_stalled":
      return `Read findings with review_wait_pr for #${repair.prNumber}; call cyclone_start with task "fix_findings" (then cyclone_job), or call review_dismiss for verified false alarms.`;
    case "vortex_failed":
    case "vortex_not_green":
      return `Check or start Vortex on #${repair.prNumber} with review_wait_pr or review_start_pr.`;
    case "auto_land_off":
      return "Resolve the bounce cause first, then re-arm with stack_set auto_land: true (or stack_enqueue).";
    case "auto_land_switched_off":
      return "Do not re-arm Auto land yourself; tell the human it is off and why.";
    case "seam_review_stuck":
      return "Call stack_recover with action \"resume_seam\" to re-queue the seam review at the live head (or tell the human to click Continue on the stack).";
    case "unit_abandoned":
      return "Do not retarget PR bases; ask the human whether to re-adopt or resubmit the stack.";
    case "land_pr_unavailable":
      return repair.detail && /head invalid|branch.*(missing|deleted|not found)|reference does not exist|no_branch/i.test(repair.detail)
        ? "Tell the human to restore the unit branch from the closed land PR or decide whether to close the stack."
        : "Call stack_recover with action \"ensure_land_pr\" if the unit branch still exists; if it is missing, tell the human to restore it from the closed land PR.";
    case "land_pr_closed":
      return "Ask the human whether this work should still land. Only on their yes, call stack_recover with action \"ensure_land_pr\" and reopen true to open a land PR again; otherwise leave it closed.";
    case "ci_unreadable":
      return "Tell the human to grant the Mergestorm GitHub App permission to read checks on this repository.";
    case "members_remaining":
      return "Close, retarget, or adopt the extra PR on the unit branch before queueing the land PR.";
    case "queue_stalled":
      return "Inspect queue_status and report the stalled merge queue entry to the human, then call stack_wait with the returned cursor (queue_stalled_seen) so the same stall is not reported again for 45 minutes.";
    case "vortex_skipped":
      if (repair.skipReason !== "ignored_author") return "Enable Vortex review on this repository or start a review with review_start_pr.";
      if (repair.autoLandIgnoredBots === undefined) return "Start a review with review_start_pr.";
      return repair.autoLandIgnoredBots
        ? "Start a review with review_start_pr. auto_land_ignored_bots is on, but Auto land still asks for a review of this pull request: it may be stacked with others, its author may not be a bot account, or an earlier review may hold it back."
        : "Start a review with review_start_pr. Or tell the human that a pull request by a bot on their ignore list can land without one when it is alone in its stack (auto_land_ignored_bots, in Settings → Merging): turning that on is their decision.";
    case "ci_pending":
    case "promote_failed":
    case "auto_land_waiting":
      return "Read stack_status for the live wait details and report or resolve the underlying blocker.";
  }
}

function hostedStackRepair(repair: StackRepairHint): HostedStackRepair {
  const { steps: _steps, note: _note, findings: _findings, ...facts } = repair as StackRepairHint & { note?: string; findings?: string };
  return { ...facts, next_action: hostedRepairNextAction(repair) };
}

function hostedRepairSummary(repair: StackRepairHint): string {
  const files = "files" in repair && repair.files.length ? ` Files: ${repair.files.join(", ")}.` : "";
  return `\nRepair #${repair.prNumber} (${repair.kind}).${files} Next: ${hostedRepairNextAction(repair)}`;
}

export function hostedToolResult<T extends Pick<ToolResult, "isError" | "content"> & { structuredContent?: ToolResult["structuredContent"] }>(result: T): T {
  const data = result.structuredContent;
  const watch = data?.watch as StackWatchObligation | undefined;
  const repair = data?.repair as StackRepairHint | null | undefined;
  const hasWatch = !!watch && typeof watch.message === "string";
  const hasRepair = !!repair && typeof repair.steps === "string";
  if (!data || (!hasWatch && !hasRepair)) return result;
  const summary = result.content[0];
  let text = summary?.type === "text" ? summary.text : "";
  const structured: Record<string, unknown> = { ...data };
  if (hasWatch) {
    const hosted = hostedStackWatch(watch);
    structured.watch = hosted;
    if (text.startsWith(watch.message)) text = `${hosted.message}${text.slice(watch.message.length)}`;
  }
  if (hasRepair) {
    const hosted = hostedStackRepair(repair);
    structured.repair = hosted;
    text = text.replace(repairSummary(repair), hostedRepairSummary(repair));
  }
  return { ...result, content: [{ type: "text", text }, { type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
}

function envelopeWatch(envelope: StackWatchEnvelope): StackWatchObligation {
  return envelope.watch ?? stackWatchObligation({
    stackId: envelope.stackId, terminal: null, cursor: envelope.cursor, status: envelope.status,
  });
}

function stackWaitSummary(envelope: StackWatchEnvelope, hosted = false): string {
  return withWatchText(envelopeWatch(envelope), `${stackWaitStatusLine(envelope, hosted)}${repairSummary(envelope.repair)}`);
}

function stackWaitStatusLine(envelope: StackWatchEnvelope, hosted: boolean): string {
  const base = `Stack ${envelope.stackId} · ${envelope.status}${stackBlockersSummary(envelope.blocker && envelope.prNumber != null ? { prNumber: envelope.prNumber, blocker: envelope.blocker } : null, envelope.issues, envelope.busy, envelope.landGatePending, envelope.actAfter ?? null, envelope.queueWait ?? null)}${envelope.assessment === "unavailable" ? " · assessment unavailable" : ""}`;
  if (envelopeWatch(envelope).done || (envelope.status !== "waiting" && envelope.status !== "in_progress")) return base;
  const selectors = [
    `stack_id ${JSON.stringify(envelope.cursor.stackId)}`,
    `enrolled_head_sha ${JSON.stringify(envelope.cursor.enrolledHeadSha)}`,
    ...(envelope.cursor.afterFinishedAt !== undefined ? [`after_finished_at ${JSON.stringify(envelope.cursor.afterFinishedAt)}`] : []),
    ...(envelope.cursor.bounceId !== undefined ? [`bounce_id ${JSON.stringify(envelope.cursor.bounceId)}`] : []),
    ...(envelope.cursor.ciFailureSeen !== undefined ? [`ci_failure_seen ${JSON.stringify(envelope.cursor.ciFailureSeen)}`] : []),
    ...(envelope.cursor.ciPendingSeenAt !== undefined ? [`ci_pending_seen ${JSON.stringify(envelope.cursor.ciPendingSeenAt)}`] : []),
    ...(envelope.cursor.queueStalledSeenAt !== undefined ? [`queue_stalled_seen ${JSON.stringify(envelope.cursor.queueStalledSeenAt)}`] : []),
  ];
  const background = hosted ? "" : `only with a confirmed host notification that resumes this task, run ${stackWatchBackgroundCommand(envelope.stackId, envelope.cursor)} as a background command and end your turn; otherwise `;
  return `${base} · watch not finished: ${background}call stack_wait again with timeout_s 45 and the same cursor: ${selectors.join(", ")}`;
}

export async function stackWait(
  input: StackWaitInput,
  cfg?: Config,
  deps: StackWaitDependencies & { signal?: AbortSignal; chatId?: string; hosted?: boolean } = {},
): Promise<ToolPayload> {
  const args = z.object(stackWaitSchema).parse(input);
  const config = cfg ?? await loadConfig();
  const cursor: StackWatchCursor | undefined =
    args.enrolled_head_sha !== undefined || args.after_finished_at !== undefined || args.bounce_id !== undefined ||
    args.ci_failure_seen !== undefined || args.ci_pending_seen !== undefined || args.queue_stalled_seen !== undefined
      ? {
          stackId: args.stack_id,
          enrolledHeadSha: args.enrolled_head_sha ?? null,
          ...(args.after_finished_at !== undefined ? { afterFinishedAt: args.after_finished_at } : {}),
          ...(args.bounce_id !== undefined ? { bounceId: args.bounce_id } : {}),
          ...(args.ci_failure_seen !== undefined ? { ciFailureSeen: args.ci_failure_seen } : {}),
          ...(args.ci_pending_seen !== undefined ? { ciPendingSeenAt: args.ci_pending_seen } : {}),
          ...(args.queue_stalled_seen !== undefined ? { queueStalledSeenAt: args.queue_stalled_seen } : {}),
        }
      : undefined;
  let envelope: StackWatchEnvelope;
  try {
    envelope = await waitForStack(config, args.stack_id, {
      timeoutMs: args.timeout_s * 1000,
      cursor,
      signal: deps.signal,
    }, deps);
  } catch (err) {
    if (err instanceof StackWatchError) {
      if (isTeamRefusal(err.cause)) throw err.cause;
      const envelope = { ...err.lastEnvelope, watch: envelopeWatch(err.lastEnvelope) };
      return {
        summary: stackWaitSummary(envelope, deps.hosted),
        data: {
          ...envelope,
          ...(err.retryAfterSeconds !== undefined ? { retry_after_seconds: err.retryAfterSeconds } : {}),
        },
        isError: !envelope.watch.done,
      };
    }
    if (!(err instanceof StackWatchTimeoutError)) throw err;
    envelope = err.lastEnvelope;
  }
  const sealed = { ...envelope, watch: envelopeWatch(envelope) };
  const task = deps.chatId && !sealed.watch.done
    ? await trackInChat(config, deps.chatId, { kind: "stack", stackId: sealed.stackId }, deps.signal)
    : null;
  return {
    summary: task ? `${stackWaitSummary(sealed, deps.hosted)}\n\n${chatTaskNote(task)}` : stackWaitSummary(sealed, deps.hosted),
    data: task ? { ...sealed, background_task: task } : sealed,
  };
}
