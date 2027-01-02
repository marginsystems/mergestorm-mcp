import {
  PERSONAL,
  loadConfig,
  workspaceInUse,
  workspaceLabel,
  type Config,
  type Workspace,
} from "mergestorm/client";
import { z } from "zod";
import type { ToolResult } from "../tool-result.js";

type Fields = Record<string, unknown>;

export const teamArgument = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe("Team to run in: a name or id from whoami, or personal. Omit it to use the account that has the repository, stack or review.");

const NAMES_NO_REPOSITORY: readonly string[] = ["whoami", "credits", "review_list", "stack_list", "queue_status", "settings_get", "settings_set"];

export async function configForCall(config: Config | undefined, team: string | undefined): Promise<Config> {
  const own = config ?? (await loadConfig());
  return { ...own, ...(team ? { team: { source: "flag" as const, name: team } } : {}) };
}

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

function nextCallInTeam(data: Fields, team: string): Fields {
  const out = { ...data };
  if (isFields(data.next_args)) out.next_args = { ...data.next_args, team };
  const watch = data.watch;
  if (isFields(watch) && isFields(watch.next) && isFields(watch.next.args)) {
    out.watch = { ...watch, next: { ...watch.next, args: { ...watch.next.args, team } } };
  }
  return out;
}

function teamText(workspace: Workspace | null, team: string | undefined, callsAgain: boolean): string {
  const named = workspace ? `\nTeam: ${workspaceLabel(workspace)}.` : "";
  return callsAgain && team && team.toLowerCase() !== PERSONAL ? `${named} Pass team ${JSON.stringify(team)} again in the next call.` : named;
}

export async function namingTheTeam(tool: string, result: ToolResult, cfg: Config, team: string | undefined): Promise<ToolResult> {
  if (result.isError) return result;
  const answered = await workspaceInUse(cfg);
  const workspace = answered?.type === "team" || NAMES_NO_REPOSITORY.includes(tool) ? answered : null;
  const continued = team ? nextCallInTeam(result.structuredContent, team) : result.structuredContent;
  if (!workspace && !team) return result;
  const data: Fields = { ...continued, ...(workspace ? { workspace } : {}) };
  const callsAgain = isFields(data.next_args) || (isFields(data.watch) && isFields(data.watch.next));
  const [summary, , ...rest] = result.content;
  const text = `${summary?.type === "text" ? summary.text : ""}${teamText(workspace, team, callsAgain)}`;
  return { ...result, content: [{ type: "text", text }, { type: "text", text: JSON.stringify(data) }, ...rest], structuredContent: data };
}
