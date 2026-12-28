import {
  PrReviewPollTimeoutError,
  loadConfig,
  noPrReviewYetMessage,
  pollPrVortexReview,
  type Config,
} from "mergestorm/client";
import {
  payloadFromPrRateLimit,
  payloadFromPrReview,
  prReviewSummary,
  prReviewTarget,
  reviewGetPr,
} from "./review-get-pr.js";
import { MCP_PR_WAIT_DEFAULT_S, waitTimeoutMs } from "./review-submit.js";
import type { ToolPayload } from "./types.js";
import { chatTaskNote, trackInChat } from "./chat-task.js";

export type ReviewWaitPrOptions = {
  pollIntervalMs?: number;
  pass?: number;
  afterPass?: number;
  chatId?: string;
  signal?: AbortSignal;
};

export async function reviewWaitPr(
  owner: string,
  repo: string,
  prNumber: number,
  afterSha?: string,
  timeout_s?: number,
  cfg?: Config,
  opts: ReviewWaitPrOptions = {},
): Promise<ToolPayload> {
  const target = prReviewTarget(owner, repo, prNumber);
  const resolved = cfg ?? (await loadConfig());
  if (timeout_s === 0) {
    return reviewGetPr(target.owner, target.repo, target.prNumber, resolved, {
      afterSha,
      pass: opts.pass,
      afterPass: opts.afterPass,
      chatId: opts.chatId,
      signal: opts.signal,
    });
  }
  try {
    const envelope = await pollPrVortexReview(
      resolved,
      target.owner,
      target.repo,
      target.prNumber,
      {
        timeoutMs: waitTimeoutMs(timeout_s, MCP_PR_WAIT_DEFAULT_S),
        afterSha,
        pass: opts.pass,
        afterPass: opts.afterPass,
        intervalMs: opts.pollIntervalMs,
        chatId: opts.chatId,
        signal: opts.signal,
      },
    );
    return payloadFromPrReview(
      target.owner,
      target.repo,
      target.prNumber,
      envelope,
    );
  } catch (err) {
    if (err instanceof PrReviewPollTimeoutError) {
      const status = err.reviewSeen ? "in_progress" : "none";
      const expectedSha = afterSha?.trim().toLowerCase() ?? "";
      const observedSha = err.lastEnvelope?.head_sha?.trim().toLowerCase() ?? "";
      const headShaMatches =
        Boolean(
          observedSha &&
            expectedSha.length >= 7 &&
            (observedSha.startsWith(expectedSha) || expectedSha.startsWith(observedSha)),
        );
      const findingCount = headShaMatches
        ? err.lastEnvelope?.finding_count ?? null
        : null;
      const summary = prReviewSummary(target.owner, target.repo, target.prNumber, {
        status,
        head_sha: err.lastEnvelope?.head_sha ?? null,
        finding_count: findingCount,
        phase: err.lastEnvelope?.phase ?? null,
        newer_head_sha: err.lastEnvelope?.newer_head_sha,
      });
      const task = opts.chatId
        ? await trackInChat(resolved, opts.chatId, { kind: "review", owner: target.owner, repo: target.repo, prNumber: target.prNumber })
        : null;
      const shown = err.reviewSeen
        ? summary
        : `${summary} · ${noPrReviewYetMessage(target.owner, target.repo, target.prNumber, { afterSha, pass: opts.pass, afterPass: opts.afterPass })}`;
      return {
        summary: task ? `${shown} · ${chatTaskNote(task)}` : shown,
        data: {
          status,
          head_sha: err.lastEnvelope?.head_sha ?? null,
          pass: headShaMatches ? err.lastEnvelope?.pass ?? null : null,
          finding_count: findingCount,
          phase: err.lastEnvelope?.phase ?? null,
          ...(err.lastEnvelope?.newer_head_sha ? { newer_head_sha: err.lastEnvelope.newer_head_sha } : {}),
          error: err.message,
          ...(task ? { background_task: task } : {}),
        },
      };
    }
    const rateLimited = payloadFromPrRateLimit(
      err,
      target.owner,
      target.repo,
      target.prNumber,
    );
    if (rateLimited) return rateLimited;
    throw err;
  }
}
