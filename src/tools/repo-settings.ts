import { z } from "zod";
import {
  BEARER_SETTINGS,
  CommandError,
  REPO_SETTINGS_KEYS,
  listRepoSettings,
  patchRepoSettings,
  getSettings,
  listTeams,
  loadConfig,
  pinAnswered,
  repoNotConnectedMessage,
  type Config,
  type RepoSettings,
  type RepoSettingsPatch,
} from "mergestorm/client";
import type { ToolPayload } from "./types.js";

const ARG_BY_KEY = {
  auto_patch_enabled: "auto_patch",
  auto_review_enabled: "auto_review",
  auto_land_default: "auto_land",
  auto_land_ignored_bots: "auto_land_ignored_bots",
  merge_queue_batch_enabled: "merge_queue_batch",
  merge_queue_batch_size: "merge_queue_batch_size",
  merge_queue_lands_alone_paths: "merge_queue_lands_alone_paths",
  merge_queue_overdrive: "merge_queue_overdrive",
  merge_queue_stewardess: "merge_queue_stewardess",
  merge_queue_merge_commits: "merge_queue_merge_commits",
  issue_review_enabled: "issue_review",
  issue_auto_review_enabled: "issue_auto_review",
  comment_requests_from_writers: "comment_requests_from_writers",
  vortex_review_language: "review_language",
} as const;

const BATCH_SIZE_ROW = BEARER_SETTINGS.find((row) => row.key === "merge_queue_batch_size") as { min: number; max: number };

type ReviewLanguageRow = Extract<(typeof BEARER_SETTINGS)[number], { key: "vortex_review_language" }>;

const REVIEW_LANGUAGE_ROW = BEARER_SETTINGS.find((row): row is ReviewLanguageRow => row.key === "vortex_review_language")!;
const reviewLanguage = z.enum(REVIEW_LANGUAGE_ROW.values);

export const repoSettingsSetSchema = {
  repo: z.string().min(3),
  auto_patch: z.boolean().nullable().optional(),
  auto_review: z.boolean().nullable().optional(),
  auto_land: z.boolean().nullable().optional(),
  auto_land_ignored_bots: z.boolean().nullable().optional(),
  merge_queue_batch: z.boolean().nullable().optional(),
  merge_queue_batch_size: z.number().int().min(BATCH_SIZE_ROW.min).max(BATCH_SIZE_ROW.max).nullable().optional(),
  merge_queue_lands_alone_paths: z.array(z.string()).nullable().optional(),
  merge_queue_overdrive: z.boolean().nullable().optional(),
  merge_queue_stewardess: z.boolean().nullable().optional(),
  merge_queue_merge_commits: z.boolean().nullable().optional(),
  issue_review: z.boolean().nullable().optional(),
  issue_auto_review: z.boolean().nullable().optional(),
  comment_requests_from_writers: z.boolean().nullable().optional(),
  review_language: reviewLanguage
    .nullable()
    .optional()
    .describe("Language of Vortex review comments, summaries and suggested fixes on GitHub for this repository. Code stays unchanged. null follows the account setting (default en). Translated reviews use some extra credits."),
};

function parseRepo(raw: unknown): { owner: string; repo: string } {
  const match = typeof raw === "string" ? /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(raw.trim()) : null;
  if (!match) throw new CommandError("repo takes <owner>/<repo>.", 2, "usage");
  return { owner: match[1]!, repo: match[2]! };
}

function words(value: boolean | number | string | string[] | null): string {
  if (value === null) return "inherit";
  if (Array.isArray(value)) return value.length === 0 ? "none" : value.join(",");
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value;
  return value ? "on" : "off";
}

function repoSettingsSummary(entry: RepoSettings): string {
  return `${entry.owner}/${entry.repo}: ${REPO_SETTINGS_KEYS.map((key) => `${ARG_BY_KEY[key]} ${words(entry[key])}`).join(" · ")}`;
}

export function repoSettingsPatchFromArgs(args: Record<string, unknown>): RepoSettingsPatch {
  const patch: RepoSettingsPatch = {};
  for (const key of REPO_SETTINGS_KEYS) {
    const value = args[ARG_BY_KEY[key]];
    if (value === undefined) continue;
    if (key === "merge_queue_batch_size") {
      if (value !== null && (typeof value !== "number" || !Number.isInteger(value))) {
        throw new CommandError(`${ARG_BY_KEY[key]} takes a whole number or null.`, 2, "usage");
      }
      patch[key] = value;
      continue;
    }
    if (key === "merge_queue_lands_alone_paths") {
      if (value !== null && !(Array.isArray(value) && value.every((entry) => typeof entry === "string"))) {
        throw new CommandError(`${ARG_BY_KEY[key]} takes a list of path patterns or null.`, 2, "usage");
      }
      patch[key] = value;
      continue;
    }
    if (key === "vortex_review_language") {
      const language = reviewLanguage.nullable().safeParse(value);
      if (!language.success) {
        throw new CommandError(`${ARG_BY_KEY[key]} takes a supported language code or null.`, 2, "usage");
      }
      patch[key] = language.data;
      continue;
    }
    if (value !== null && typeof value !== "boolean") {
      throw new CommandError(`${ARG_BY_KEY[key]} takes true, false, or null.`, 2, "usage");
    }
    patch[key] = value;
  }
  if (Object.keys(patch).length === 0) {
    throw new CommandError(
      `At least one of ${Object.values(ARG_BY_KEY).join(", ")} is required.`,
      2,
      "usage",
    );
  }
  return patch;
}

export async function repoSettingsGet(args: Record<string, unknown>, cfg?: Config, opts: { findsAccount?: boolean } = {}): Promise<ToolPayload> {
  const wanted = args.repo === undefined ? null : parseRepo(args.repo);
  let account = cfg ?? (await loadConfig());
  if (wanted && opts.findsAccount) {
    await getSettings(account, { repository: wanted });
    account = pinAnswered(account);
  }
  const all = await listRepoSettings(account);
  if (!wanted) {
    return {
      summary: all.length === 0 ? "No repositories are connected to this account." : all.map(repoSettingsSummary).join("\n"),
      data: { repos: all },
    };
  }
  const slug = `${wanted.owner}/${wanted.repo}`.toLowerCase();
  const entry = all.find((candidate) => `${candidate.owner}/${candidate.repo}`.toLowerCase() === slug);
  if (!entry) throw new CommandError(repoNotConnectedMessage(wanted.owner, wanted.repo, opts.findsAccount ? await listTeams(account).catch(() => []) : []));
  return { summary: repoSettingsSummary(entry), data: { ...entry } };
}

export async function repoSettingsSet(args: Record<string, unknown>, cfg?: Config): Promise<ToolPayload> {
  const { owner, repo } = parseRepo(args.repo);
  const entry = await patchRepoSettings(owner, repo, repoSettingsPatchFromArgs(args), cfg);
  return { summary: repoSettingsSummary(entry), data: { ...entry } };
}
