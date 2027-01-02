import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { newRunProgress, runOnBox, type Config, type RunOnBoxResult, type RunOptions, type RunProgress } from "mergestorm/client";
import { BoxLog } from "./box-log.js";

export const NEWEST_ENDED_RUNS = 20;
const ENDED_RUN_KEPT_MS = 60 * 60_000;
const ENDED_RUNS_LIMIT = 200;
const ENDED_LOGS_LIMIT_BYTES = 2_000_000_000;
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

type LiveRun = BoxRun & { signals: EventEmitter; config: Config | undefined };

export function boxRunStatus(run: Pick<BoxRun, "result" | "progress" | "options">): BoxRunStatus {
  if (run.options.command === null) return run.result ? "finished" : "running";
  if (!run.result) return run.progress.started ? "running" : "starting";
  if (run.progress.commandExit !== null) return "finished";
  return run.progress.started ? "unknown" : "did_not_run";
}

export function canResume({ result, progress }: Pick<BoxRun, "result" | "progress">): boolean {
  return result !== null && progress.resumable;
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

  endedLastFirst(): BoxRun[] {
    return this.list().filter((run) => run.result).reverse().sort((a, b) => b.endedAt! - a.endedAt!);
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

  resume(run: BoxRun): void {
    const lost = this.runs.get(run.id);
    if (!lost || this.closed || !canResume(lost)) return;
    lost.result = null;
    lost.endedAt = null;
    this.note(lost, "the connection was lost, reading on");
    lost.done = this.follow(lost, { ...lost.options, resume: lost.id });
  }

  stop(run: BoxRun): void {
    const live = this.runs.get(run.id);
    if (!live || live.result) return;
    live.stops += 1;
    live.signals.emit("SIGTERM");
  }

  async close(): Promise<void> {
    const live = [...this.runs.values()];
    for (const run of live) this.resume(run);
    this.closed = true;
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
    const log = await BoxLog.create(path.join(await this.logFolder(), `${id}.log`));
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
      config,
    };
    this.runs.set(id, run);
    run.done = this.follow(run, options);
    return run;
  }

  private async logFolder(): Promise<string> {
    const asked = this.folder;
    const known = await asked?.catch(() => null);
    if (known && existsSync(known)) return known;
    if (this.folder !== asked) return this.logFolder();
    this.folder = mkdtemp(path.join(tmpdir(), "mergestorm-box-runs-"));
    return this.folder;
  }

  private note(run: BoxRun, line: string): void {
    run.notes.push(stripVTControlCharacters(line));
    if (run.notes.length > NOTES_KEPT) run.notes.shift();
  }

  private async follow(run: LiveRun, options: RunOptions): Promise<void> {
    const { config } = run;
    let result: RunOnBoxResult;
    try {
      result = await this.runOnBox(options, {
        ...(config ? { loadConfig: async () => config } : {}),
        operationId: run.id,
        cwd: run.cwd,
        env: process.env,
        stdout: run.log.sink,
        stderr: run.log.sink,
        signals: run.signals,
        progress: run.progress,
        say: (line) => this.note(run, line),
      });
    } catch (error) {
      run.progress.failure = firstLine(error);
      result = { exitCode: 2, abandoned: false };
    }
    run.endedAt = this.now();
    run.result = result;
  }

  private async forgetOldRuns(): Promise<void> {
    const old: BoxRun[] = [];
    let logBytes = 0;
    for (const [index, run] of this.endedLastFirst().entries()) {
      logBytes += run.log.total;
      if (index < NEWEST_ENDED_RUNS - 1) continue;
      const recent = this.now() - run.endedAt! < ENDED_RUN_KEPT_MS;
      if (!recent || index >= ENDED_RUNS_LIMIT || logBytes > ENDED_LOGS_LIMIT_BYTES) old.push(run);
    }
    for (const run of old) this.runs.delete(run.id);
    for (const run of old) {
      await run.log.close();
      await rm(run.log.file, { force: true });
    }
  }
}
