import { stat } from "node:fs/promises";
import path from "node:path";
import { BOX_SIZES, MAX_TIMEOUT_SECONDS, boxFailureText, createBoxApi, loadConfig, runOptions, stopEach, worktreeBoxes, type Box, type BoxApi, type Config, type RunOptions } from "mergestorm/client";
import { z } from "zod";
import type { LogPart } from "./box-log.js";
import { boxRunStatus, canResume, NEWEST_ENDED_RUNS, type BoxRun, type BoxRuns, type BoxRunStatus } from "./box-runs.js";
import { CLOUD_USAGE } from "./cloud.js";
import { assertRepositoryInsideSandbox } from "./sandbox.js";
import type { ListedTool, ToolPayload } from "./types.js";

const WAIT_SLICE_S = 45;
const STOP_WAIT_S = 12;
const OUTPUT_BYTES = 20_000;
const PROGRESS_OUTPUT_BYTES = 2_000;
const VCPUS_PER_SLOT = 2;
const COMMAND_PREVIEW_CHARS = 200;
const FETCHED_NAMES = 20;
const NAMED_RUNS = 5;
const NAMED_COMMAND_CHARS = 60;

const absoluteFolder = z.string().refine((value) => path.isAbsolute(value), "cwd must be an absolute path");
const waitSeconds = z.number().int().min(0).max(WAIT_SLICE_S).optional();

export const boxRunSchema = {
  cwd: absoluteFolder.describe("Absolute path of the folder to run in, inside the git worktree to send. Each worktree has its own box."),
  command: z.string().trim().min(1).max(20_000).optional().describe("Shell command, run with bash in the same folder of the box. Leave it out and name fetch to only bring files back from the worktree's running box: nothing is sent and nothing runs."),
  size: z.enum(["large", "full", "nvidia"]).optional().describe("large is 4 vCPU (default), full is 8 vCPU. A box that already runs keeps its size. Restricted nvidia is a separate Windows box with an NVIDIA GPU, usually an L4, and 4 vCPU. Batch performance measurements here on the exclusive GPU. Use browser_open for interactive previews."),
  setup: z.union([z.string().trim().min(1), z.literal(false)]).optional().describe("Command that replaces the automatic dependency install; false skips it."),
  env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(50).optional().describe("Names of local environment variables whose values the command needs. Nothing else from the environment is sent. Names that start with MERGESTORM_ are refused."),
  fetch: z.array(z.string().min(1)).max(20).optional().describe("Files to bring back when the command ends, as patterns relative to cwd, for example dist/**. They replace local files, except a sent file that changed here while the command ran. Broad patterns such as **, *.json or ./* leave out hidden names and git hooks. A pattern brings them back when it starts with a name, such as dist/**, or has a name in it that starts with a dot, such as **/.vite/*. The notes name what was replaced, kept or left out."),
  timeout_s: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).optional().describe("Time limit of the command, default 3600, at most 21600 (6 hours)."),
  wait_s: waitSeconds.describe("Wait this long for the result before returning, default 0."),
};

export const boxWaitSchema = {
  run_id: z.string().min(1),
  wait_s: waitSeconds.describe("Default 45, or 0 with offset."),
  offset: z.number().int().min(0).optional().describe("Read the output forward from this byte instead of its end."),
};

export const boxStopSchema = {
  run_id: z.string().min(1).optional().describe("Stop this run; the box stays."),
  box_id: z.string().min(1).optional().describe("Stop this box and every run in it. Never target a shared NVIDIA preview host."),
  cwd: absoluteFolder.optional().describe("Stop the worktree's regular Linux and NVIDIA boxes. Use browser_close for interactive browsers."),
  force: z.boolean().optional().describe("With box_id or cwd: stop also while runs still go there. Pass true only when every one of them is yours."),
};

type InputOf<Shape extends z.ZodRawShape> = z.infer<z.ZodObject<Shape>>;
export type BoxRunInput = InputOf<typeof boxRunSchema>;
export type BoxWaitInput = InputOf<typeof boxWaitSchema>;
export type BoxStopInput = InputOf<typeof boxStopSchema>;

function refusal(code: string, message: string): ToolPayload {
  return { summary: message, data: { error: { code, message } }, isError: true };
}

function secondsOf(run: BoxRun): number {
  return Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function whatCameBack(run: BoxRun): string {
  const { progress, id, cwd } = run;
  const from = `${progress.boxId ? ` from Mergestorm box ${progress.boxId}` : ""} (${cwd})`;
  if (!run.result) return `${id} is bringing files back${from}, ${secondsOf(run)}s so far. Call box_wait with run_id ${id}.`;
  const report = progress.fetch;
  if (report?.complete) return `Fetching${from} is done, ${report.written} ${report.written === 1 ? "file" : "files"} written. No command ran.`;
  return `Not every file to fetch came back${from}: ${sentence(report?.error ?? progress.failure ?? "see notes")}`;
}

function whatHappened(run: BoxRun): string {
  const { progress, options, id, cwd } = run;
  if (options.command === null) return whatCameBack(run);
  const box = `Mergestorm box ${progress.boxId ?? "?"}`;
  const reason = sentence(progress.failure ?? "no reason was given");
  const again = `Call box_wait with run_id ${id}.`;
  switch (boxRunStatus(run)) {
    case "starting":
      return `${id} is getting a machine and sending the worktree to it. The command has not run yet. ${again}`;
    case "running":
      return `${id} is running in ${box} (${cwd}), ${secondsOf(run)}s so far. ${again}`;
    case "did_not_run":
      return `The command did not run, in a box or on this computer: ${reason}`;
    case "unknown":
      if (canResume(run)) return `The connection to ${id} in ${box} was lost: ${reason} The command may still be running. Call box_wait with run_id ${id} to read on, or box_stop to stop it.`;
      return run.stops > 0
        ? `The command in ${box} was asked to stop, but its result is unknown.`
        : `The command started in ${box}, but its result is unknown: ${reason}`;
    case "finished": {
      const limit = progress.timedOut ? ` It reached its time limit of ${options.timeoutSeconds}s.` : "";
      const stopped = run.stops > 0 ? " It was asked to stop." : "";
      const files = progress.fetch?.complete === false ? " Not every file to fetch came back, see notes." : "";
      return `The command ran in ${box} (${cwd}) and exited with ${progress.commandExit}.${limit}${stopped}${files}`;
    }
  }
}

function whatIsShown(run: BoxRun, part: LogPart): string {
  const missing = run.log.missing ? " Some of its output is missing, see notes." : "";
  if (part.total === 0) return missing || (run.progress.commandExit === null ? "" : " It printed nothing.");
  if (part.from === 0 && part.to === part.total) return missing;
  return ` Output shows bytes ${part.from} to ${part.to} of ${part.total}; read other parts with box_wait offset, or search log_file.${missing}`;
}

function notesOf({ id, notes, log }: BoxRun): string[] {
  if (!log.missing) return notes;
  const { bytes, reason } = log.missing;
  return [...notes, `${bytes} bytes of output could not be saved on this computer (${reason}). \`mergestorm run --resume ${id}\` in the worktree reads all of it again while the box is up`];
}

function filesComplete({ options, progress, result }: BoxRun): boolean | null {
  if (progress.fetch) return progress.fetch.complete;
  return options.command === null && result ? false : null;
}

function fetchReport({ fetch }: BoxRun["progress"]) {
  if (!fetch) return null;
  return {
    ...fetch,
    replaced: fetch.replaced.slice(0, FETCHED_NAMES),
    kept: fetch.kept.slice(0, FETCHED_NAMES),
    hidden: fetch.hidden.slice(0, FETCHED_NAMES),
    failed: fetch.failed.slice(0, FETCHED_NAMES),
    failed_count: fetch.failed.length,
  };
}

function isFailure(run: BoxRun, status: BoxRunStatus): boolean {
  if (status === "unknown") return true;
  if (!run.result || run.stops > 0) return false;
  return status === "did_not_run" || (filesComplete(run) === false && !run.progress.commandExit);
}

function commandPreview({ options }: BoxRun): string | null {
  return options.command?.slice(0, COMMAND_PREVIEW_CHARS) ?? null;
}

async function runPayload(run: BoxRun, offset?: number): Promise<ToolPayload> {
  const read = () => offset === undefined
    ? run.log.readEnd(run.result ? OUTPUT_BYTES : PROGRESS_OUTPUT_BYTES)
    : run.log.readFrom(offset, OUTPUT_BYTES);
  const wasActive = !run.result;
  let part = await read();
  if (wasActive && run.result) part = await read();
  const status = boxRunStatus(run);
  const { progress } = run;
  return {
    summary: whatHappened(run) + whatIsShown(run, part),
    data: {
      run_id: run.id,
      status,
      command_ran: status === "did_not_run" || run.options.command === null ? false : status === "finished" || status === "running" ? true : null,
      exit_code: progress.commandExit,
      timed_out: progress.timedOut === true,
      box_id: progress.boxId,
      cwd: run.cwd,
      command: commandPreview(run),
      seconds: secondsOf(run),
      fetch: fetchReport(progress),
      output: part.text,
      output_from: part.from,
      output_to: part.to,
      output_bytes: part.total,
      omitted_bytes: part.total - (part.to - part.from),
      log_file: run.log.file,
      notes: notesOf(run),
      next_args: run.result && !canResume(run) ? null : { run_id: run.id, wait_s: WAIT_SLICE_S },
    },
    isError: isFailure(run, status),
  };
}

function optionsOf(input: BoxRunInput): RunOptions {
  return {
    ...runOptions(input.command ?? null),
    ...(input.size ? { ...BOX_SIZES[input.size], sizeGiven: true } : {}),
    ...(input.setup !== undefined ? { setup: input.setup } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.timeout_s ? { timeoutSeconds: input.timeout_s } : {}),
  };
}

function missingCommand({ command, fetch, env, setup, timeout_s }: BoxRunInput): string | null {
  if (command !== undefined) return null;
  if (!fetch?.length) return "Name a command, or fetch to only bring files back.";
  return env?.length || setup !== undefined || timeout_s !== undefined ? "env, setup and timeout_s need a command." : null;
}

export async function boxRun(runs: BoxRuns, input: BoxRunInput, cfg?: Config, signal?: AbortSignal): Promise<ToolPayload> {
  const problem = missingCommand(input);
  if (problem) return refusal("invalid_input", `${problem} Nothing was started.`);
  let run: BoxRun;
  try {
    const cwd = await assertRepositoryInsideSandbox(input.cwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error("cwd is not a folder");
    run = await runs.start(cwd, optionsOf(input), cfg);
  } catch (error) {
    const nothing = input.command === undefined ? "No files were brought back" : "The command did not run, in a box or on this computer";
    return refusal("did_not_run", `${nothing}: ${sentence(boxFailureText(error))}`);
  }
  await runs.wait(run, input.wait_s ?? 0, signal);
  return runPayload(run);
}

function unknownRun(id: string): ToolPayload {
  return refusal(
    "run_not_found",
    `This MCP server knows no run ${id}. It only knows runs it started since it last connected. Of those that ended it always keeps the newest 20, and others for up to an hour while there are at most 200 of them and 2 GB of output. box_list names the latest. A run of an earlier server process can still be read with \`mergestorm run --resume <run_id>\` in its worktree, while its machine is up.`,
  );
}

export async function boxWait(runs: BoxRuns, input: BoxWaitInput, signal?: AbortSignal): Promise<ToolPayload> {
  const run = runs.get(input.run_id);
  if (!run) return unknownRun(input.run_id);
  if (input.offset === undefined) runs.resume(run);
  await runs.wait(run, input.wait_s ?? (input.offset === undefined ? WAIT_SLICE_S : 0), signal);
  return runPayload(run, input.offset);
}

type CreateApi = (cfg: Config) => BoxApi;

function boxRow(box: Box) {
  return {
    box_id: box.id,
    label: box.label,
    state: box.state,
    waiting_for: box.waiting_for,
    vcpus: box.size * VCPUS_PER_SLOT,
    machine: box.machine ?? "linux",
    requested_at: box.requested_at,
    ...(box.surge_minutes === undefined ? {} : { surge_minutes: box.surge_minutes }),
    ...(box.billing_hold === undefined ? {} : { billing_hold: box.billing_hold }),
  };
}

function runRow(run: BoxRun) {
  return {
    run_id: run.id,
    status: boxRunStatus(run),
    exit_code: run.progress.commandExit,
    box_id: run.progress.boxId,
    cwd: run.cwd,
    command: commandPreview(run),
    files_complete: filesComplete(run),
    seconds: secondsOf(run),
  };
}

export async function boxList(runs: BoxRuns, cfg?: Config, createApi: CreateApi = createBoxApi, signal?: AbortSignal): Promise<ToolPayload> {
  try {
    const boxes = await createApi(cfg ?? (await loadConfig())).list(signal);
    const known = runs.list();
    const going = known.filter((run) => !run.result).length;
    const notShown = new Set(runs.endedLastFirst().slice(NEWEST_ENDED_RUNS));
    return {
      summary: `${boxes.length} ${boxes.length === 1 ? "box" : "boxes"} on this account. This MCP server started ${known.length} ${known.length === 1 ? "run" : "runs"}, ${going} still going.`,
      data: { boxes: boxes.map(boxRow), runs: known.filter((run) => !notShown.has(run)).map(runRow), runs_not_shown: notShown.size },
    };
  } catch (error) {
    return refusal("box_list_failed", boxFailureText(error));
  }
}

function nothingStopped(code: string, message: string, details: Record<string, unknown> = {}): ToolPayload {
  return { summary: message, data: { stopped: [], ...details, error: { code, message } }, isError: true };
}

function runsStillGoing(boxIds: string[], going: BoxRun[]): ToolPayload {
  const named = going.slice(0, NAMED_RUNS).map((run) => `${run.id} (${(run.options.command ?? `fetch ${run.options.fetch.join(" ")}`).trim().split("\n")[0]!.slice(0, NAMED_COMMAND_CHARS)}, ${secondsOf(run)}s${canResume(run) ? ", connection lost" : ""})`);
  const more = going.length > NAMED_RUNS ? ` and ${going.length - NAMED_RUNS} more` : "";
  const [count, whose, yours] = going.length === 1
    ? ["1 run is", "It can belong to another agent or session", "it is yours"]
    : [`${going.length} runs are`, "They can belong to another agent or session", "all of them are yours"];
  return nothingStopped(
    "runs_going",
    `Nothing was stopped: ${count} still going there: ${named.join(", ")}${more}. ${whose}. Stop your own by run_id, or pass force: true when ${yours}.`,
    { not_stopped: boxIds, runs: going.map(runRow) },
  );
}

export async function boxStop(runs: BoxRuns, input: BoxStopInput, cfg?: Config, createApi: CreateApi = createBoxApi, signal?: AbortSignal): Promise<ToolPayload> {
  const { run_id, box_id, cwd, force } = input;
  if ([run_id, box_id, cwd].filter((value) => value !== undefined).length !== 1) {
    return nothingStopped("invalid_input", "Name one thing to stop: run_id, box_id or cwd. Nothing was stopped.");
  }
  if (run_id !== undefined) {
    const run = runs.get(run_id);
    if (!run) return unknownRun(run_id);
    runs.resume(run);
    runs.stop(run);
    await runs.wait(run, STOP_WAIT_S, signal);
    return runPayload(run);
  }
  try {
    const folder = cwd === undefined ? null : await assertRepositoryInsideSandbox(cwd);
    const api = createApi(cfg ?? (await loadConfig()));
    const boxes: { id: string }[] = folder === null ? [{ id: box_id! }] : await worktreeBoxes(api, folder);
    if (boxes.length === 0) return { summary: "This worktree has no box.", data: { stopped: [] } };
    const boxIds = boxes.map((box) => box.id);
    const going = runs.list().filter((run) => (!run.result || canResume(run)) && run.stops === 0 && run.progress.boxId !== null && boxIds.includes(run.progress.boxId));
    if (going.length > 0 && !force) return runsStillGoing(boxIds, going);
    const result = await stopEach(api, boxes, signal);
    const stopped = result.stopped.map((box) => box.id);
    const asked = stopped.length ? `Asked to stop: box ${stopped.join(" and box ")}. Any command in it ends with it.` : "";
    if (result.failed.length === 0) return { summary: asked, data: { stopped } };
    const message = result.failed.map(({ box, reason }) => sentence(`Did not stop box ${box.id}: ${reason}`)).join(" ");
    return {
      summary: [message, asked].filter(Boolean).join(" "),
      data: { stopped, not_stopped: result.failed.map(({ box }) => box.id), error: { code: "box_stop_failed", message } },
      isError: true,
    };
  } catch (error) {
    return nothingStopped("box_stop_failed", boxFailureText(error));
  }
}

export function boxTools(runs: BoxRuns, cfg?: Config): ListedTool[] {
  return [
    {
      name: "box_run",
      title: "Run a command in a Mergestorm box",
      description:
        "Run a command on Mergestorm Cloud. " + CLOUD_USAGE + " On Linux a process left behind counts only for the processor time it uses. On NVIDIA it runs until the box ends and uses no GPU minutes. Put related commands in one run: a Linux box ends 2 minutes after its last use, an NVIDIA box after 6. Runs of one worktree go side by side while its files stay the same. After an edit a run waits for the end of the earlier ones, and that counts toward timeout_s. A separate git worktree gets its own box. Sessions in one worktree share the box: stop it with box_stop and this cwd when the work is done, unless another session still uses this worktree. " +
        "Sends the Git worktree at cwd including uncommitted changes. Git-ignored untracked files and new files with recognized secret names stay local. Check the worktree and HEAD for other secrets before uploading. " +
        "Returns a run_id at once. Waits up to 30 minutes for a machine. Keep calling box_wait with this run_id for the exit code and output. " +
        "To bring more files back while the box still runs, call it with fetch and no command. " +
        "Linux machines also have blender (4.4.3), ffmpeg, uv and shellcheck. Each installs itself the first time a command calls it. NVIDIA machines do not have them. " +
        "For accounts with access, size nvidia runs on a real graphics card under Windows with Chrome, Firefox, Node, Git and Git Bash. Native packages are installed again. " +
        "Run measure-page <address or folder> for frame times, draw calls, CPU and GPU load. Fetch measure/** for report.json and page.png. Use measure-page --help for options. " +
        "Launch your own graphics checks in a window with no --use-gl or --use-angle flags. Trust results only when the WebGL renderer names NVIDIA.",
      inputSchema: boxRunSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      run: (args: BoxRunInput, signal) => boxRun(runs, args, cfg, signal),
    },
    {
      name: "box_wait",
      title: "Wait for a box run",
      description:
        "Wait up to 45s for a box_run command to end. Returns status (starting, running, finished, did_not_run, unknown), exit_code, fetch (which files came back) and the end of the output; while next_args is not null, call again with it. That also picks a run up again after its connection was lost. offset reads any other part of the output.",
      inputSchema: boxWaitSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      run: (args: BoxWaitInput, signal) => boxWait(runs, args, signal),
    },
    {
      name: "box_list",
      title: "List Mergestorm boxes",
      description: "List the account's boxes, from every session, and the runs this MCP server started: every live one and the 20 that ended last.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      run: (_args, signal) => boxList(runs, cfg, createBoxApi, signal),
    },
    {
      name: "box_stop",
      title: "Stop a box run or a box",
      description:
        "Stop one run by run_id, also after its connection was lost (a second call requests an immediate kill), one box by box_id, or the regular Linux and NVIDIA boxes of the worktree by cwd. Use browser_close for interactive browsers. Never stop a shared NVIDIA preview host. Sessions in one worktree share its boxes. Stop them when your work is done, unless another session still uses that worktree. While this server follows a run there, or lost its connection to one, box_id and cwd stop nothing and name it. Pass force: true only when every such run is yours. Runs of a terminal or another server are not seen. Never stop another session's run or another worktree's box unless the user asks.",
      inputSchema: boxStopSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      run: (args: BoxStopInput, signal) => boxStop(runs, args, cfg, createBoxApi, signal),
    },
  ];
}
