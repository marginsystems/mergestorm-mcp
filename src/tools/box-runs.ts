import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { newRunProgress, runOnBox, type Config, type RunOnBoxResult, type RunOptions, type RunProgress } from "mergestorm/client";
import { BoxLog } from "./box-log.js";

const ENDED_RUNS_KEPT = 20;
const NOTES_KEPT = 30;
const CLOSING = "The MCP server is closing.";

export type BoxRunStatus = "starting" | "running" | "finished" | "did_not_run" | "unknown";

export type BoxRun = {
  id: string;
  cwd: string;
  options: RunOptions;
  progress: RunProgress;
  notes: string[];
  log: BoxLog;
  startedAt: number;
  endedAt: number | null;
  stops: number;
  result: RunOnBoxResult | null;
  done: Promise<void>;
};

type LiveRun = BoxRun & { signals: EventEmitter };

export function boxRunStatus(run: Pick<BoxRun, "result" | "progress">): BoxRunStatus {
  if (!run.result) return run.progress.started ? "running" : "starting";
  if (run.progress.commandExit !== null) return "finished";
  return run.progress.started ? "unknown" : "did_not_run";
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
}

async function settledWithin(done: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  let release = () => {};
  const waited = new Promise<void>((resolve) => (release = resolve));
  const timer = setTimeout(release, ms);
  signal?.addEventListener("abort", release, { once: true });
  try {
    await Promise.race([done, waited]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", release);
  }
}

export type BoxRunsOptions = { runOnBox?: typeof runOnBox; now?: () => number };

export class BoxRuns {
  private readonly runs = new Map<string, LiveRun>();
  private readonly now: () => number;
  private readonly runOnBox: typeof runOnBox;
  private folder: Promise<string> | null = null;
  private readonly starting = new Set<Promise<BoxRun>>();
  private closed = false;

  constructor(options: BoxRunsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.runOnBox = options.runOnBox ?? runOnBox;
  }

  get(id: string): BoxRun | null {
    return this.runs.get(id) ?? null;
  }

  list(): BoxRun[] {
    return [...this.runs.values()];
  }

  async start(cwd: string, options: RunOptions, config?: Config): Promise<BoxRun> {
    if (this.closed) throw new Error(CLOSING);
    const started = this.open(cwd, options, config);
    this.starting.add(started);
    try {
      return await started;
    } finally {
      this.starting.delete(started);
    }
  }

  async wait(run: BoxRun, seconds: number, signal?: AbortSignal): Promise<void> {
    if (run.result || seconds <= 0) return;
    await settledWithin(run.done, seconds * 1000, signal);
  }

  stop(run: BoxRun): void {
    const live = this.runs.get(run.id);
    if (!live || live.result) return;
    live.stops += 1;
    live.signals.emit("SIGTERM");
  }

  async close(): Promise<void> {
    this.closed = true;
    const live = [...this.runs.values()];
    for (const run of live) {
      this.stop(run);
      this.stop(run);
    }
    await Promise.all(live.map((run) => run.done));
    await Promise.all(live.map((run) => run.log.close()));
    this.runs.clear();
    await Promise.allSettled(this.starting);
    const folder = await this.folder?.catch(() => null);
    this.folder = null;
    if (folder) await rm(folder, { recursive: true, force: true });
  }

  private async open(cwd: string, options: RunOptions, config?: Config): Promise<BoxRun> {
    const id = `run-${randomBytes(6).toString("hex")}`;
    this.folder ??= mkdtemp(path.join(tmpdir(), "mergestorm-box-runs-"));
    const log = await BoxLog.create(path.join(await this.folder, `${id}.log`));
    await this.forgetOldRuns();
    if (this.closed) {
      await log.close();
      throw new Error(CLOSING);
    }
    const run: LiveRun = {
      id,
      cwd,
      options,
      progress: newRunProgress(),
      notes: [],
      log,
      startedAt: this.now(),
      endedAt: null,
      stops: 0,
      result: null,
      done: Promise.resolve(),
      signals: new EventEmitter(),
    };
    this.runs.set(id, run);
    run.done = this.follow(run, config);
    return run;
  }

  private async follow(run: LiveRun, config?: Config): Promise<void> {
    let result: RunOnBoxResult;
    try {
      result = await this.runOnBox(run.options, {
        ...(config ? { loadConfig: async () => config } : {}),
        cwd: run.cwd,
        env: process.env,
        stdout: run.log.sink,
        stderr: run.log.sink,
        signals: run.signals,
        progress: run.progress,
        say: (line) => {
          run.notes.push(stripVTControlCharacters(line));
          if (run.notes.length > NOTES_KEPT) run.notes.shift();
        },
      });
    } catch (error) {
      run.progress.failure = firstLine(error);
      result = { exitCode: 2, abandoned: false };
    }
    run.endedAt = this.now();
    run.result = result;
  }

  private async forgetOldRuns(): Promise<void> {
    const ended = [...this.runs.values()].filter((run) => run.result);
    for (const run of ended.slice(0, Math.max(0, ended.length - ENDED_RUNS_KEPT + 1))) {
      this.runs.delete(run.id);
      await run.log.close();
      await rm(run.log.file, { force: true });
    }
  }
}
