import { createHash } from "node:crypto";
import {
  CommandError,
  REVIEW_THREAD_SLUG_RE,
  ReviewPollTimeoutError,
  collectReviewInput,
  collectSwarmMaxInput,
  discoverTrunk,
  formatReviewSubmitError,
  loadConfig,
  loadReviewContext,
  pinAnswered,
  pollReview,
  rateLimitedMessage,
  reviewRefusalMessage,
  submitReview,
  submitSwarmMaxReview,
  type Config,
  type ReviewInput,
  type ReviewJobRow,
  type SubmittedReview,
} from "mergestorm/client";
import { payloadFromRateLimit, payloadFromRow } from "./envelope.js";
import { assertInsideSandbox, assertReviewInsideSandbox, mcpSandboxRoot } from "./sandbox.js";
import type { ToolPayload } from "./types.js";

/** Hard maximum for an explicitly requested MCP poll slice. */
export const MCP_WAIT_CEILING_S = 300;

/**
 * Default bound for local and PR review waits. Reviews can take minutes or hours;
 * Cursor kills a single MCP call around a minute, so this is one poll
 * slice. The skill loops until the review finishes.
 */
export const MCP_PR_WAIT_DEFAULT_S = 45;

export type ReviewSubmitInput = {
  cwd?: string;
  base?: string;
  head?: string;
  diff?: string;
  swarm?: "off" | "on" | "normal" | "max";
  swarm_max?: boolean;
  router?: string;
  specialists?: string[];
  context?: string;
  context_files?: string[];
  thread?: string;
  idempotency_key?: string;
  wait?: boolean;
  timeout_s?: number;
};

export type ReviewSubmitOptions = {
  pollIntervalMs?: number;
};

export function waitTimeoutMs(
  timeout_s?: number,
  defaultSeconds: number = MCP_PR_WAIT_DEFAULT_S,
): number {
  const seconds = timeout_s ?? defaultSeconds;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new CommandError("timeout_s must be a positive number of seconds", 2, "usage");
  }
  return Math.max(1, Math.round(Math.min(seconds, MCP_WAIT_CEILING_S) * 1_000));
}

async function submitCollected(
  cfg: Config,
  input: ReviewSubmitInput,
): Promise<SubmittedReview | null> {
  const context = () => loadReviewContext({
    context: input.context,
    contextFiles: input.context_files ?? [],
    cwd: input.cwd ?? process.cwd(),
    sandboxCwd: mcpSandboxRoot(),
  });
  if (input.swarm_max) {
    const cwd = input.cwd ?? process.cwd();
    await assertReviewInsideSandbox(cwd);
    const collected = await collectSwarmMaxInput(
      input.base?.trim() || discoverTrunk(cwd),
      input.head?.trim() || "HEAD",
      cwd,
      mcpSandboxRoot(),
    );
    if (!collected) return null;
    if (input.thread) collected.thread = input.thread;
    return submitSwarmMaxReview(cfg, collected, { ...(await context()), idempotencyKey: input.idempotency_key });
  }
  const collected = await resolveInput(input);
  if (!collected) return null;
  if (input.thread) collected.thread = input.thread;
  return submitReview(cfg, collected, {
    swarm: input.swarm === undefined ? undefined : input.swarm === "off" ? "off" : "max",
    ...(await context()),
    idempotencyKey: input.idempotency_key,
  });
}

async function resolveInput(input: ReviewSubmitInput): Promise<ReviewInput | null> {
  const cwd = input.cwd ?? process.cwd();
  const head = input.head?.trim() || "HEAD";
  const sandboxRoot = mcpSandboxRoot();
  if (input.diff?.trim()) {
    if (input.cwd !== undefined || !input.base?.trim()) {
      await assertInsideSandbox(cwd, sandboxRoot);
    }
    const branch = "local";
    const thread =
      input.thread?.trim() ||
      `local/diff-${createHash("sha256").update(input.diff).digest("hex").slice(0, 12)}`;
    return {
      thread,
      branch,
      baseLabel:
        input.base?.trim() ||
        (() => {
          try {
            return discoverTrunk(cwd);
          } catch {
            return "main";
          }
        })(),
      headLabel: head,
      diff: input.diff,
      files: [],
    };
  }

  await assertReviewInsideSandbox(cwd, sandboxRoot);
  const base = input.base?.trim() || discoverTrunk(cwd);
  return collectReviewInput(base, head, cwd, sandboxRoot);
}

export async function reviewSubmit(
  input: ReviewSubmitInput,
  cfg?: Config,
  opts: ReviewSubmitOptions = {},
): Promise<ToolPayload> {
  const resolved = cfg ?? (await loadConfig());
  const wait = input.wait === true;
  const timeoutMs = waitTimeoutMs(input.timeout_s);

  if (input.thread && !REVIEW_THREAD_SLUG_RE.test(input.thread)) {
    throw new CommandError("thread must be 1–120 chars [A-Za-z0-9._/-]", 2, "usage");
  }
  if (input.context === "-") {
    throw new CommandError(
      'context "-" (stdin) is not available over MCP; pass the text directly',
      2,
      "usage",
    );
  }

  if (input.swarm_max && (input.diff?.trim() || input.swarm === "off")) {
    throw new CommandError(
      "swarm_max reviews the committed repository, so it cannot be combined with diff or with swarm off",
      2,
      "usage",
    );
  }

  const submitted = await submitCollected(resolved, input);
  if (!submitted) {
    return payloadFromRow(null, { status: "no_changes" });
  }
  const jobId = submitted.row.job_id ?? submitted.row.id ?? null;

  if (submitted.status === 402) {
    return payloadFromRow(submitted.row, {
      jobId,
      status: "quota_exceeded",
      error: reviewRefusalMessage(submitted) ?? 
        "Review limit reached for this period. Add credits or upgrade at https://mergestorm.ai/billing",
    });
  }
  if (submitted.status === 429) {
    return payloadFromRow(submitted.row, {
      jobId,
      status: "rate_limited",
      error: reviewRefusalMessage(submitted) ?? rateLimitedMessage(submitted.retryAfterSeconds),
      retryAfterSeconds: submitted.retryAfterSeconds,
    });
  }
  if (submitted.status !== 202 && submitted.status !== 200) {
    return {
      ...payloadFromRow({ ...submitted.row, status: "failed" }, {
        jobId,
        error: formatReviewSubmitError(submitted.status, submitted.row),
      }),
      isError: true,
    };
  }
  if (!jobId) {
    throw new CommandError("Review API returned no job_id");
  }

  if (!wait) {
    return payloadFromRow(submitted.row, { jobId, status: submitted.row.status ?? "queued" });
  }

  let row: ReviewJobRow;
  try {
    row = await pollReview(pinAnswered(resolved), jobId, {
      timeoutMs,
      intervalMs: opts.pollIntervalMs,
    });
  } catch (err) {
    if (err instanceof ReviewPollTimeoutError) {
      return payloadFromRow(err.lastRow, {
        jobId,
        status: err.lastRow.status ?? "in_progress",
        error: err.detail,
      });
    }
    const rateLimited = payloadFromRateLimit(err, jobId);
    if (rateLimited) return rateLimited;
    throw err;
  }
  return payloadFromRow(row, { jobId });
}
