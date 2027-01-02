import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BEARER_SETTINGS, type Config } from "mergestorm/client";
import { MCP_SERVER_ICONS, MCP_WEBSITE_URL } from "./brand-icons.js";
import {
  MCP_HOSTED_SERVER_INSTRUCTIONS,
  MCP_PR_LOOP_INSTRUCTIONS,
  MCP_STACK_BASE_INSTRUCTIONS,
  MCP_STACK_DONE_INSTRUCTIONS,
  MCP_STACK_WATCH_INSTRUCTIONS,
} from "./pr-loop-instructions.js";
import { registerMcpResources } from "./resources.js";
import { BoxRuns } from "./tools/box-runs.js";
import { boxTools } from "./tools/box-tools.js";
import { BROWSER_TOOL_NAMES, BrowserSessions, browserTools } from "./tools/browser-tools.js";
import { breezeChatId } from "./tools/chat-task.js";
import { credits } from "./tools/credits.js";
import { CYCLONE_JOB_WAIT_DEFAULT_S, CYCLONE_JOB_WAIT_MAX_S, CYCLONE_TASKS, cycloneJob, cycloneStart } from "./tools/cyclone-job.js";
import { hostedIssueCreateSchema, issueCreate, issueCreateSchema } from "./tools/issue-create.js";
import { issueReviewWait, issueReviewWaitSchema } from "./tools/issue-review-wait.js";
import {
  createMemoryToolHandlers,
  forgetMemorySchema,
  listMemoriesSchema,
  rememberSchema,
  searchMemorySchema,
  setMemoryModeSchema,
  updateMemorySchema,
} from "./tools/memory.js";
import { queueCancel, queueCancelSchema } from "./tools/queue-cancel.js";
import { queueStatus } from "./tools/queue-status.js";
import { repoScanStart, repoScanStartSchema, repoScanWait, repoScanWaitSchema } from "./tools/repo-scan.js";
import { repoSettingsGet, repoSettingsSet, repoSettingsSetSchema } from "./tools/repo-settings.js";
import { reviewDismiss, reviewDismissPreview } from "./tools/review-dismiss.js";
import { reviewList } from "./tools/review-list.js";
import { reviewStartPr, reviewStopPr } from "./tools/review-start.js";
import { reviewSubmit } from "./tools/review-submit.js";
import { reviewWaitPr } from "./tools/review-wait-pr.js";
import { reviewWait } from "./tools/review-wait.js";
import { settingsGet } from "./tools/settings-get.js";
import { settingsSet } from "./tools/settings-set.js";
import { stackEnqueue, stackRestack } from "./tools/stack-actions.js";
import { stackAdopt, stackAdoptSchema } from "./tools/stack-adopt.js";
import { stackList } from "./tools/stack-list.js";
import { stackPublish, stackPublishSchema, stackPublishStatus, stackPublishStatusSchema } from "./tools/stack-publish.js";
import { stackRecover, stackRecoverSchema } from "./tools/stack-recover.js";
import { stackSet } from "./tools/stack-set.js";
import { stackStatus } from "./tools/stack-status.js";
import { hostedToolResult, stackWait, stackWaitSchema } from "./tools/stack-wait.js";
import { surgeSetup } from "./tools/surge-setup.js";
import type { ListedTool, ToolSchema } from "./tools/types.js";
import { configForCall, namingTheTeam, teamArgument } from "./tools/team.js";
import { fail, ok, type ToolResult } from "./tool-result.js";
import { createWebToolHandlers, readWebPageSchema, webSearchSchema } from "./tools/web.js";
import { whoami } from "./tools/whoami.js";
import { measureStdioTool } from "./usage.js";

export { MCP_HOSTED_SERVER_INSTRUCTIONS };
export { fail };

export const MCP_SERVER_NAME = "mergestorm";
export const MCP_SERVER_VERSION = "0.2.75";

export const MCP_OPTIONAL_TOOL_GROUPS = ["memory", "web"] as const;
export const MCP_PRIVATE_TOOL_GROUPS = ["scan"] as const;
export type McpPrivateToolGroup = (typeof MCP_PRIVATE_TOOL_GROUPS)[number];
export type McpToolGroup = (typeof MCP_OPTIONAL_TOOL_GROUPS)[number] | McpPrivateToolGroup;

export const MCP_MEMORY_TOOL_NAMES = [
  "list_memories",
  "search_memory",
  "remember",
  "update_memory",
  "forget_memory",
  "get_memory_mode",
  "set_memory_mode",
] as const;

export const MCP_WEB_TOOL_NAMES = [
  "web_search",
  "read_web_page",
] as const;

export const MCP_SCAN_TOOL_NAMES = ["repo_scan_start", "repo_scan_wait"] as const;

export const MCP_CORE_TOOL_NAMES = [
  "whoami",
  "credits",
  "review_list",
  "review_submit",
  "review_wait",
  "review_wait_pr",
  "review_dismiss",
  "review_dismiss_preview",
  "review_start_pr",
  "review_stop_pr",
  "cyclone_start",
  "cyclone_job",
  "issue_create",
  "issue_review_wait",
  "stack_adopt",
  "stack_enqueue",
  "stack_list",
  "stack_publish",
  "stack_publish_status",
  "stack_recover",
  "stack_restack",
  "stack_set",
  "stack_status",
  "stack_wait",
  "queue_cancel",
  "queue_status",
  "settings_get",
  "settings_set",
  "repo_settings_get",
  "repo_settings_set",
  "surge_setup",
  "box_run",
  "box_wait",
  "box_list",
  "box_stop",
  ...BROWSER_TOOL_NAMES,
] as const;

export const MCP_ALL_TOOL_NAMES = [
  ...MCP_CORE_TOOL_NAMES,
  ...MCP_MEMORY_TOOL_NAMES,
  ...MCP_WEB_TOOL_NAMES,
] as const;

export const MCP_TOOL_NAMES = MCP_CORE_TOOL_NAMES;

export const MCP_WORKSPACE_TOOL_NAMES = ["review_submit", "review_wait", "stack_publish", "stack_publish_status", "box_run", "box_wait", "box_list", "box_stop", ...BROWSER_TOOL_NAMES] as const;

export const MCP_PERSONAL_TOOL_NAMES: readonly string[] = ["box_run", "box_wait", "box_list", "box_stop", ...BROWSER_TOOL_NAMES, ...MCP_MEMORY_TOOL_NAMES, ...MCP_WEB_TOOL_NAMES, ...MCP_SCAN_TOOL_NAMES];

export const MCP_HOSTED_TOOL_NAMES = MCP_CORE_TOOL_NAMES.filter(
  (name) => !(MCP_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name),
);

export const MCP_ALL_HOSTED_TOOL_NAMES = MCP_ALL_TOOL_NAMES.filter(
  (name) => !(MCP_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name),
);

export const MCP_SERVER_INSTRUCTIONS = [
  MCP_STACK_DONE_INSTRUCTIONS,
  MCP_PR_LOOP_INSTRUCTIONS,
  MCP_STACK_BASE_INSTRUCTIONS,
  MCP_STACK_WATCH_INSTRUCTIONS,
].join("\n\n");

export function parseMcpToolGroups(raw: string | null | undefined): Set<McpToolGroup> {
  const groups = new Set<McpToolGroup>();
  if (!raw) return groups;
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (token === "all") {
      for (const group of MCP_OPTIONAL_TOOL_GROUPS) groups.add(group);
    } else if (token === "memory" || token === "web" || token === "scan") {
      groups.add(token);
    }
  }
  return groups;
}

function resolveEnabledGroups({ includeTools, hosted, privateTools = [] }: MergestormMcpServerOptions, chatId: string | null): Set<McpToolGroup> {
  const asked = includeTools === "all" || (!includeTools && hosted && chatId) ? MCP_OPTIONAL_TOOL_GROUPS : includeTools ?? [];
  const groups = new Set<McpToolGroup>(asked);
  if (hosted) for (const group of MCP_PRIVATE_TOOL_GROUPS) groups.delete(group);
  for (const group of privateTools) groups.add(group);
  return groups;
}

export type MergestormMcpServerOptions = {
  config?: Config;
  hosted?: boolean;
  reportStdioUsage?: boolean;
  chatId?: string | null;
  includeTools?: ReadonlySet<McpToolGroup> | readonly McpToolGroup[] | "all";
  privateTools?: readonly McpPrivateToolGroup[];
  boxRuns?: BoxRuns;
  browsers?: BrowserSessions;
};

const HOSTED_WAIT_MAX_S = 45;

type ToolArgs<S extends ToolSchema> = S extends z.ZodObject ? z.infer<S> : S extends z.ZodRawShape ? z.infer<z.ZodObject<S>> : never;
type ToolListing<S extends ToolSchema> = { title?: string; description?: string; inputSchema?: S; annotations?: ToolAnnotations };
type ToolCall = { signal?: AbortSignal };
type ToolHandler<S extends ToolSchema> = (cfg: Config | undefined, args: ToolArgs<S>, call: ToolCall) => Promise<ToolResult>;

function listedAsClosedObject(input: ToolSchema | undefined, choosesTeam: boolean): z.ZodObject | null {
  if (!input && !choosesTeam) return null;
  const own = input instanceof z.ZodObject ? input : z.object(input ?? {});
  return (choosesTeam ? own.extend({ team: teamArgument }) : own).meta({ additionalProperties: false });
}

export function createMergestormMcpServer(options: MergestormMcpServerOptions = {}): McpServer {
  const { config, hosted = false } = options;
  const chatId = breezeChatId(options.chatId ?? (hosted ? null : process.env.MERGESTORM_CHAT_ID));
  const enabledGroups = resolveEnabledGroups(options, chatId);
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      title: "Mergestorm",
      version: MCP_SERVER_VERSION,
      websiteUrl: MCP_WEBSITE_URL,
      icons: MCP_SERVER_ICONS,
    },
    { instructions: hosted ? MCP_HOSTED_SERVER_INSTRUCTIONS : MCP_SERVER_INSTRUCTIONS },
  );
  registerMcpResources(server, hosted);

  const waitMaxS = hosted ? HOSTED_WAIT_MAX_S : 300;
  const addTool = <S extends ToolSchema>(name: string, tool: ToolListing<S>, handler: ToolHandler<S>): void => {
    if (hosted && (MCP_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name)) return;
    const choosesTeam = !chatId && !MCP_PERSONAL_TOOL_NAMES.includes(name);
    const { inputSchema, ...described } = tool;
    const listing = described.annotations && described.title
      ? { ...described, annotations: { ...described.annotations, title: described.title } }
      : described;
    const answer = async (input: Record<string, unknown>, call: ToolCall) => {
      const { team, ...args } = choosesTeam ? input : { ...input, team: undefined };
      const chosen = typeof team === "string" ? team : undefined;
      try {
        const cfg = choosesTeam ? await configForCall(config, chosen) : config;
        const result = await handler(cfg, args as ToolArgs<S>, call);
        return choosesTeam && cfg ? await namingTheTeam(name, result, cfg, chosen) : result;
      } catch (err) {
        return fail(err);
      }
    };
    const run = async (input: Record<string, unknown>, call: ToolCall) => {
      if (hosted) return hostedToolResult(await answer(input, call));
      if (!options.reportStdioUsage) return answer(input, call);
      return measureStdioTool(name, server.server.getClientVersion()?.name, () => answer(input, call), config);
    };
    const schema = listedAsClosedObject(inputSchema, choosesTeam);
    if (schema) server.registerTool(name, { ...listing, inputSchema: schema }, (input, call) => run(input, call));
    else server.registerTool(name, listing, (call) => run({}, call));
  };

  addTool(
    "whoami",
    {
      title: "Who am I",
      description: "Return the authenticated Mergestorm account, the team in use (workspace), the teams to choose from, key prefix, plan, API base (null on hosted), and server version.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg) => {
      return ok(await whoami(cfg, MCP_SERVER_VERSION, { listsTeams: !chatId }));
    },
  );

  addTool(
    "credits",
    {
      title: "Credits",
      description: "Current standard-credit usage and reset time.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg) => {
      return ok(await credits(cfg));
    },
  );

  addTool(
    "review_list",
    {
      title: "List reviews",
      description: "List recent Mergestorm review jobs: reviews started from the CLI, the API or review_submit. The reviews of a GitHub pull request are not here; read them with review_wait_pr.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { limit }) => {
      return ok(await reviewList(limit, cfg));
    },
  );

  addTool(
    "review_submit",
    {
      title: "Submit review",
      description:
        "Submit a local git diff (or explicit diff) for a Vortex review. Returns job_id immediately by default (wait: true polls 45s); loop review_wait until done. With swarm_max the call first uploads the committed repository, which can take minutes: if it is cut off, read review_list before you call it again.",
      inputSchema: {
        cwd: z.string().optional(),
        base: z.string().optional(),
        head: z.string().optional(),
        diff: z.string().optional(),
        swarm: z
          .enum(["off", "on", "normal", "max"])
          .optional()
          .describe("on enables Swarm mode, off runs a standard review; both are charged by usage. normal and max are older names for on. Omit for the account default."),
        swarm_max: z
          .boolean()
          .optional()
          .describe("true runs Swarm Max: uploads the committed repository (up to 100 MB compressed), runs Swarm, and searches the whole repository for what the change breaks. Charged by usage, more than Swarm; use it only when the user asks for it. Not with diff or swarm off."),
        router: z.string().optional().describe("Ignored. Use swarm instead."),
        specialists: z.array(z.string()).optional().describe("Ignored. Use swarm instead."),
        context: z.string().optional(),
        context_files: z.array(z.string().min(1)).max(10).optional(),
        thread: z.string().min(1).max(120).optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
        wait: z.boolean().optional(),
        timeout_s: z.number().positive().max(300).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await reviewSubmit(args, cfg));
    },
  );

  addTool(
    "review_wait",
    {
      title: "Wait for review",
      description:
        "Read a local review job by job_id. timeout_s: 0 reads once; otherwise polls one 45s slice and returns in_progress until done.",
      inputSchema: {
        job_id: z.string().min(1),
        timeout_s: z.number().min(0).max(300).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { job_id, timeout_s }, extra) => {
      return ok(await reviewWait(job_id, timeout_s, cfg, { signal: extra.signal }));
    },
  );

  addTool(
    "review_wait_pr",
    {
      title: "Wait for GitHub PR Vortex review",
      description: hosted
        ? "Read or wait (up to 45s; 0 reads once) for the Vortex pass on a GitHub PR (head SHA + pass). Pass after_sha for a pushed head and after_pass only for a newer pass on the same head. Returns verdict, findings, dismiss_ids, or in_progress/none. A finding with ownerDecision, and its dismiss_ids entry with owner_decision, is covered by an owner decision and needs no action."
        : "Read or wait (default 45s slice; 0 reads once, returns not_found if absent) for a PR's Vortex pass (head SHA + pass). Pass after_sha for a pushed head; pass after_pass only for a newer pass on the same head and keep it fixed across retries. Returns verdict, findings, dismiss_ids, or in_progress/none. A finding with ownerDecision, and its dismiss_ids entry with owner_decision, is covered by an owner decision and needs no action.",
      inputSchema: {
        owner: z.string().min(1),
        repo: z.string().min(1),
        pr_number: z.number().int().min(1),
        after_sha: z
          .string()
          .optional()
          .describe("The head SHA whose Vortex pass to return or wait for: after a push, the SHA you pushed, not the head before it. A pass at an older head is never returned for it."),
        pass: z.number().int().min(1).optional(),
        after_pass: z.number().int().min(1).optional(),
        timeout_s: z.number().min(0).max(waitMaxS).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { owner, repo, pr_number, after_sha, pass, after_pass, timeout_s }, extra) => {
      return ok(
        await reviewWaitPr(
          owner,
          repo,
          pr_number,
          after_sha,
          timeout_s,
          cfg,
          { pass, afterPass: after_pass, signal: extra.signal, ...(chatId ? { chatId } : {}) },
        ),
      );
    },
  );

  addTool(
    "review_dismiss",
    {
      title: "Dismiss Vortex findings",
      description:
        "Audited dismissal of Vortex findings at the PR's live head_sha: ones verified wrong/non-actionable, or ones the author, the repository owner or someone with write access (unless the account limits comment requests to its owner) declined (keep as is) or deferred (fix later). Pass finding_ids (comment id, offdiff-<n>, or dismiss_id; review_dismiss_preview lists them) or scope \"review\", plus reason (>=20 chars); omit review_id unless disambiguating multiple reviews. For such a decision the reason quotes it; evidence_url (their comment or a tracking issue) is optional. Returns gate status and stack watch.",
      inputSchema: {
        owner: z.string().min(1),
        repo: z.string().min(1),
        pr_number: z.number().int().min(1),
        head_sha: z.string().regex(/^[0-9a-fA-F]{40}$/),
        review_id: z.number().int().min(1).optional(),
        finding_ids: z.array(z.string().min(1)).max(50).optional(),
        scope: z.enum(["findings", "review"]).optional(),
        reason: z.string().optional(),
        evidence_url: z.string().url().optional(),
        preview: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await reviewDismiss(args, cfg));
    },
  );

  const prInput = {
    owner: z.string().min(1),
    repo: z.string().min(1),
    pr_number: z.number().int().min(1),
  };

  addTool(
    "review_dismiss_preview",
    {
      title: "List Vortex findings to dismiss",
      description:
        "List the open Vortex findings at the PR's live head_sha with the finding_ids review_dismiss takes, and what the seam gate says. Writes nothing. Omit review_id unless disambiguating multiple reviews.",
      inputSchema: {
        ...prInput,
        head_sha: z.string().regex(/^[0-9a-fA-F]{40}$/),
        review_id: z.number().int().min(1).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await reviewDismissPreview(args, cfg));
    },
  );

  addTool(
    "review_start_pr",
    {
      title: "Start Vortex review",
      description:
        "Start a Vortex review on an open PR (metered by usage). Optional head_sha must match live head; read results with review_wait_pr.",
      inputSchema: { ...prInput, head_sha: z.string().regex(/^[0-9a-fA-F]{7,40}$/).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await reviewStartPr(args, cfg, chatId));
    },
  );

  addTool(
    "review_stop_pr",
    {
      title: "Stop Vortex review",
      description: "Cancel a running Vortex review on a pull request.",
      inputSchema: prInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await reviewStopPr(args, cfg));
    },
  );

  addTool(
    "cyclone_start",
    {
      title: "Start Cyclone job",
      description:
        "Run Cyclone on a repo: fix_findings, fix_ci (optional failing_check), resolve_conflicts on pr_number, or build from brief in an empty repo. Returns dispatch_id; wait with cyclone_job until pushed, completed, or failed.",
      inputSchema: {
        task: z.enum(CYCLONE_TASKS),
        owner: z.string().min(1),
        repo: z.string().min(1),
        pr_number: z.number().int().min(1).optional(),
        failing_check: z.string().min(1).max(200).optional(),
        brief: z.string().min(1).max(4000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await cycloneStart(args, cfg, chatId));
    },
  );

  const cycloneWaitMaxS = hosted ? HOSTED_WAIT_MAX_S : CYCLONE_JOB_WAIT_MAX_S;

  addTool(
    "cyclone_job",
    {
      title: "Wait for Cyclone job",
      description: `Wait (default ${CYCLONE_JOB_WAIT_DEFAULT_S}s, max ${cycloneWaitMaxS}s; 0 reads once) for a Cyclone dispatch_id until pushed, completed, or failed.`,
      inputSchema: { dispatch_id: z.guid(), timeout_s: z.number().int().min(0).max(cycloneWaitMaxS).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { dispatch_id, timeout_s }, extra) => {
      return ok(await cycloneJob(dispatch_id, cfg, timeout_s ?? CYCLONE_JOB_WAIT_DEFAULT_S, { signal: extra.signal, maxWaitS: cycloneWaitMaxS }));
    },
  );

  addTool(
    "issue_create",
    {
      title: "Open GitHub issue",
      description: hosted
        ? "Open a GitHub issue via Surge (existing labels only; deduplicates recent open titles). Link PRs with Fixes #<number>; issue_review_wait reports whether the issue is approved."
        : "Open a GitHub issue via Surge (defaults to cwd origin; existing labels only; deduplicates recent open titles). Link PRs with Fixes #<number>; check approval with issue_review_wait before stack_publish.",
      inputSchema: hosted ? hostedIssueCreateSchema : issueCreateSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await issueCreate(args, cfg, hosted ? { parseGithubOriginRepo: () => null } : {}));
    },
  );

  addTool(
    "issue_review_wait",
    {
      title: "Wait for issue review",
      description:
        "Wait (up to 45s; 0 reads once) for a GitHub issue's Vortex verdict. Returns state, points, next, wait.status (approved, points, round_running, answered_waiting_for_round, stalled), and next_args to pass unchanged while waiting.",
      inputSchema: issueReviewWaitSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args, extra) => {
      return ok(await issueReviewWait(args, cfg, { signal: extra.signal }));
    },
  );

  addTool(
    "stack_adopt",
    {
      title: "Adopt PR stack",
      description:
        "Adopt an open GitHub PR chain into a Mergestorm stack (requires Surge). Optional policy overrides accept true/false/null (null clears). Moves 2+ PR bottom base to mg-stack-<n> and parks PR3+ on mg-park-*; leave those bases. Returns stack and watch.",
      inputSchema: stackAdoptSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await stackAdopt(args, cfg));
    },
  );

  addTool(
    "stack_list",
    {
      title: "List stacks",
      description: "List the current user's Mergestorm stacks.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg) => {
      return ok(await stackList(cfg));
    },
  );

  addTool(
    "stack_publish",
    {
      title: "Publish branch through Mergestorm",
      description:
        "Publish local branch commits from cwd via Surge without GitHub credentials, opening a PR and registering the stack. Omit base for trunk; stacking onto another branch requires extend: true. Idempotent on retries; replace_head replaces an exact remote SHA. Returns verified head, PR, stack, and watch.",
      inputSchema: stackPublishSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await stackPublish(args, cfg));
    },
  );

  addTool(
    "stack_publish_status",
    {
      title: "Read branch publication",
      description:
        "Read how far a stack_publish branch got (absent, pushed, opened, or registered) without writing.",
      inputSchema: stackPublishStatusSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await stackPublishStatus(args, cfg));
    },
  );

  addTool(
    "stack_set",
    {
      title: "Set stack policy",
      description:
        "Set per-stack automation overrides (auto_land boolean; auto_review, auto_patch, auto_resolve_conflicts, auto_fix_ci true/false/null). Requires at least one key; never changes account settings.",
      inputSchema: {
        stack_id: z.string().min(1),
        auto_land: z.boolean().optional(),
        auto_review: z.boolean().nullable().optional(),
        auto_patch: z.boolean().nullable().optional(),
        auto_resolve_conflicts: z.boolean().nullable().optional(),
        auto_fix_ci: z.boolean().nullable().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { stack_id, auto_land, auto_review, auto_patch, auto_resolve_conflicts, auto_fix_ci }) => {
      return ok(
        await stackSet(stack_id, {
          ...(auto_land !== undefined ? { auto_land } : {}),
          ...(auto_review !== undefined ? { auto_review } : {}),
          ...(auto_patch !== undefined ? { auto_patch } : {}),
          ...(auto_resolve_conflicts !== undefined ? { auto_resolve_conflicts } : {}),
          ...(auto_fix_ci !== undefined ? { auto_fix_ci } : {}),
        }, cfg),
      );
    },
  );

  addTool(
    "stack_restack",
    {
      title: "Restack stack",
      description: "Rebase an owned stack's layer branches onto their parents and push them. Does not enqueue or merge.",
      inputSchema: { stack_id: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, { stack_id }) => {
      return ok(await stackRestack(stack_id, cfg));
    },
  );

  addTool(
    "stack_enqueue",
    {
      title: "Send stack to merge queue",
      description: "Enqueue an owned stack into the merge queue to verify and land it. Restack first after a failed land.",
      inputSchema: { stack_id: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { stack_id }) => {
      return ok(await stackEnqueue(stack_id, cfg, chatId));
    },
  );

  addTool(
    "stack_status",
    {
      title: "Get stack status",
      description:
        "Read one owned stack with enriched checks, agent state, attention, held, issues, repair, currentCandidate, and watch. Use stack_wait to wait for changes.",
      inputSchema: {
        stack_id: z.string().min(1),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { stack_id }) => {
      return ok(await stackStatus(stack_id, cfg));
    },
  );

  addTool(
    "stack_wait",
    {
      title: "Wait for stack attention",
      description:
        "Wait (timeout_s: 1-45; 0 reads one snapshot) for a stack to need attention. Returns mergestorm.stack_watch/v1: attention names the PR, blocker, and repair; waiting or in_progress (busy[]/actAfter/landGatePending) ends this slice—call again with watch.next.args (same cursor); landed confirms a merge even after stack cleanup; failed means no snapshot was read; watch.done true means stop.",
      inputSchema: stackWaitSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args, extra) => {
      const payload = await stackWait(args, cfg, { signal: extra.signal, ...(chatId ? { chatId } : {}), hosted });
      return ok(payload);
    },
  );

  addTool(
    "queue_status",
    {
      title: "Get merge queue status",
      description: "List live merge queue entries and recent bounced entries, optionally filtered by stack_id.",
      inputSchema: {
        stack_id: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, { stack_id }) => {
      return ok(await queueStatus(stack_id, cfg));
    },
  );

  addTool(
    "stack_recover",
    {
      title: "Recover stuck stack state",
      description:
        "Run bounded recovery on an owned stack: resume_seam (re-queue a stuck seam review), ensure_land_pr (open or find the land PR for a promoted unit; one a person closed is opened again only with reopen true, on the human's yes), or sync (re-sync topology, CI, and display state). Never closes a stack; refuses moved expected_head_sha, busy agents (for resume_seam/ensure_land_pr), missing trunks, and closed or missing stacks (distinguished from confirmed landing). Returns next_action only when live state supports it.",
      inputSchema: stackRecoverSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await stackRecover(args, cfg));
    },
  );

  addTool(
    "queue_cancel",
    {
      title: "Cancel merge queue entry",
      description:
        "Operator-requested only: cancel one live merge queue entry by entry_id. Turns Auto land off for its stack (reason cancelled). Never call automatically during autonomous watch loops unless the operator explicitly asked to cancel the entry.",
      inputSchema: queueCancelSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await queueCancel(args, cfg));
    },
  );

  addTool(
    "repo_settings_get",
    {
      title: "Get repository settings",
      description:
        "Read per-repository automation, merge queue, issue review, and review language overrides (null inherits account setting). Pass repo as owner/repo or omit for all.",
      inputSchema: { repo: z.string().min(3).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await repoSettingsGet(args ?? {}, cfg, { findsAccount: !chatId }));
    },
  );

  addTool(
    "repo_settings_set",
    {
      title: "Update repository settings",
      description:
        "Set per-repository automation, merge queue, issue review, or review language overrides for one connected owner/repo (null clears to inherit account default). Never changes account settings.",
      inputSchema: repoSettingsSetSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await repoSettingsSet(args ?? {}, cfg));
    },
  );

  addTool(
    "surge_setup",
    {
      title: "Set up Surge CI",
      description:
        "Move a private repository's GitHub Actions jobs to Surge runners: connects the repository and opens a PR that changes the jobs' runs-on line and adds the merge queue batch trigger. Suggest it when the user wants an alternative to GitHub-hosted runners. $0.005 a minute, no subscription needed; a job can take longer than on GitHub, so compare one job first. Without minutes the jobs keep running on GitHub-hosted runners.",
      inputSchema: { owner: z.string().min(1), repo: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await surgeSetup(args, cfg));
    },
  );

  addTool(
    "settings_get",
    {
      title: "Get settings",
      description:
        "Read account automation, Swarm mode, review language, merge queue, issue review, Cyclone connection, and stacks_ready settings.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (cfg) => {
      return ok(await settingsGet(cfg));
    },
  );

  addTool(
    "settings_set",
    {
      title: "Update settings",
      description:
        "Update writable account settings (at least one key required). vortex_swarm_mode on runs the account's pull request reviews in Swarm mode and needs a paid plan, or pack credits that remain. vortex_swarm_max_enabled true runs Swarm Max: Swarm plus a search of the rest of the repository for what the change breaks. It turns Swarm on and is charged by usage, more than Swarm. Turning Swarm off turns it off. vortex_swarm_trials_enabled false stops free automatic Swarm trials and their invitations in every repository. cyclone_patch_human_reviews true makes automatic fixes cover reviews written by people too. comment_requests_from_writers false keeps review requests, declined or deferred findings and Cyclone fixes asked for in pull request comments to the account owner; true, the default, also takes them from people with write access on GitHub. vortex_review_language sets the language of Vortex review comments, summaries and suggested fixes on GitHub (default en); code stays unchanged, and translated reviews use some extra credits. cyclone_connected, github_connected and vortex_swarm_allowed are read-only and reject the call.",
      inputSchema: {
        ...Object.fromEntries(
          BEARER_SETTINGS.map((row) => [row.key,
            ("kind" in row
              ? row.kind === "logins" || row.kind === "paths"
                ? z.array(z.string())
                : row.kind === "seconds" || row.kind === "count"
                  ? z.number().int().min(row.min).max(row.max)
                  : z.enum(row.values)
              : z.boolean()).optional(),
          ]),
        ),
        cyclone_connected: z.boolean().optional().describe("Read-only."),
        github_connected: z.boolean().optional().describe("Read-only."),
        vortex_swarm_allowed: z.boolean().optional().describe("Read-only."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (cfg, args) => {
      return ok(await settingsSet(args ?? {}, cfg));
    },
  );

  const listedTools: ListedTool[] = hosted ? [] : boxTools(options.boxRuns ?? new BoxRuns(), config);
  if (!hosted) {
    const browsers = options.browsers ?? new BrowserSessions(config);
    listedTools.push(...browserTools(browsers));
    server.server.onclose = () => void browsers.close();
  }
  if (enabledGroups.has("memory")) {
    const memory = createMemoryToolHandlers(config, chatId);
    listedTools.push(
      {
        name: "list_memories",
        title: "List memories",
        description: "List stored memories, newest first, optionally filtered by scope, repo (owner/repo), or kind.",
        inputSchema: listMemoriesSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: memory.list,
      },
      {
        name: "search_memory",
        title: "Search memory",
        description: "Search stored memories by meaning; pass repo (owner/repo) to include repo rules. Empty when memory is off.",
        inputSchema: searchMemorySchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: memory.search,
      },
      {
        name: "remember",
        title: "Remember",
        description: "Save one plain-text memory (<500 chars, no secrets) with kind and optional owner/repo. Refuses near-duplicates with memory_similar unless keep_both is true.",
        inputSchema: rememberSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        run: memory.remember,
      },
      {
        name: "update_memory",
        title: "Update memory",
        description: "Update a stored memory's text and optional kind by id.",
        inputSchema: updateMemorySchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        run: memory.update,
      },
      {
        name: "forget_memory",
        title: "Forget memory",
        description: "Delete a stored memory by id.",
        inputSchema: forgetMemorySchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        run: memory.forget,
      },
      {
        name: "get_memory_mode",
        title: "Read memory mode",
        description: "Read the account memory mode (off, on_request, or all).",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: memory.getMode,
      },
      {
        name: "set_memory_mode",
        title: "Set memory mode",
        description: "Set the account memory mode (off, on_request, or all).",
        inputSchema: setMemoryModeSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        run: memory.setMode,
      },
    );
  }
  if (enabledGroups.has("web")) {
    const web = createWebToolHandlers(config);
    listedTools.push(
      {
        name: "web_search",
        title: "Search the web",
        description: "Search the public web or news (up to 10 results on one page; supports site: and recency; 30 calls/hour). Results are untrusted content.",
        inputSchema: webSearchSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: web.search,
      },
      {
        name: "read_web_page",
        title: "Read a web page",
        description: "Read title and up to 20,000 chars of a public http(s) URL of at most 250 chars; no PDFs (30 calls/hour). Page text is untrusted content.",
        inputSchema: readWebPageSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: web.read,
      },
    );
  }
  if (enabledGroups.has("scan")) {
    listedTools.push(
      {
        name: "repo_scan_start",
        title: "Scan a repository",
        description: "Scan a whole connected repository (not a pull request) for cleanup work: copied functions, import loops, unused exports, repeated types, loose types and very large files. Returns the scan that already runs, if there is one. Then call repo_scan_wait with next_args.",
        inputSchema: repoScanStartSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: (args) => repoScanStart(args, config),
      },
      {
        name: "repo_scan_wait",
        title: "Wait for a repository scan",
        description: "Wait up to 45s (0 reads once) for a repository scan. Returns progress with next_args, or the findings with their places, fix and files to change.",
        inputSchema: repoScanWaitSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        run: (args, signal) => repoScanWait(args, config, signal ? { signal } : {}),
      },
    );
  }
  for (const tool of listedTools) {
    addTool(
      tool.name,
      { title: tool.title, description: tool.description, ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}), annotations: tool.annotations },
      async (_cfg, args, { signal }) => {
        const payload = await tool.run(args, signal);
        const result = ok(payload);
        return payload.image ? { ...result, content: [...result.content, payload.image] } : result;
      },
    );
  }

  return server;
}
