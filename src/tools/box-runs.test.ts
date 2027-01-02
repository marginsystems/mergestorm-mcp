import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runOnBox, runOptions, type RunOptions } from "mergestorm/client";
import { BoxLog } from "./box-log.js";
import { BoxRuns, boxRunStatus, type BoxRun } from "./box-runs.js";

type Deps = Parameters<typeof runOnBox>[1];

const HOUR_MS = 60 * 60_000;

function runsWith(t: TestContext, body: (deps: Deps, options: RunOptions) => Promise<number>, now?: () => number): BoxRuns {
  const runs = new BoxRuns({ runOnBox: async (options, deps) => ({ exitCode: await body(deps, options), abandoned: false }), ...(now ? { now } : {}) });
  t.after(() => runs.close());
  return runs;
}

function commandExits(deps: Deps, code: number): number {
  deps.progress.started = true;
  deps.progress.commandExit = code;
  return code;
}

test("a run goes on after the wait that watched it was cut short", async (t) => {
  let finish = (_code: number) => {};
  const runs = runsWith(t, async (deps) => {
    deps.progress.started = true;
    return commandExits(deps, await new Promise<number>((resolve) => (finish = resolve)));
  });
  const run = await runs.start("/w", runOptions("npm test"));
  const cut = new AbortController();
  const waiting = runs.wait(run, 45, cut.signal);
  cut.abort();
  await waiting;
  assert.equal(boxRunStatus(run), "running");
  await runs.wait(run, 45, cut.signal);
  await runs.wait(run, 0);
  finish(3);
  await runs.wait(run, 45);
  assert.equal(boxRunStatus(run), "finished");
  assert.equal(runs.get(run.id), run);
});

test("the status tells a command that never started from one whose end is unknown", async (t) => {
  const runs = runsWith(t, async (deps) => {
    deps.progress.started = deps.cwd === "/started";
    return 75;
  });
  for (const [cwd, status] of [["/started", "unknown"], ["/not", "did_not_run"]] as const) {
    const run = await runs.start(cwd, runOptions("x"));
    assert.equal(boxRunStatus({ ...run, result: null, progress: { ...run.progress, started: false } }), "starting");
    await runs.wait(run, 5);
    assert.equal(boxRunStatus(run), status);
  }
});

test("input the CLI refuses ends the run with its first line as the reason", async (t) => {
  const runs = runsWith(t, async () => {
    throw new Error("--env TOKEN: TOKEN is not set here\nusage: mergestorm run");
  });
  const run = await runs.start("/w", runOptions("x"));
  await runs.wait(run, 5);
  assert.equal(boxRunStatus(run), "did_not_run");
  assert.equal(run.progress.failure, "--env TOKEN: TOKEN is not set here");
});

test("closing during a pending config read stops the run without waiting for config", async (t) => {
  const runs = new BoxRuns({
    runOnBox: (options, deps) => runOnBox(options, { ...deps, loadConfig: () => new Promise(() => {}) }),
  });
  t.after(() => runs.close());
  const run = await runs.start("/w", runOptions("npm test"));
  await runs.close();
  assert.equal(boxRunStatus(run), "did_not_run");
  assert.equal(run.progress.failure, "stopped before the command ran");
  assert.equal(existsSync(run.log.file), false);
});

test("closing asks every live run to stop and then to die, and removes the logs", async (t) => {
  const signals: string[] = [];
  const runs = runsWith(t, (deps) =>
    new Promise((resolve) => {
      deps.progress.started = true;
      deps.signals.on("SIGTERM", () => {
        signals.push(deps.cwd);
        if (signals.length === 2) resolve(130);
      });
    }));
  const run = await runs.start("/w", runOptions("npm test"));
  assert.ok(existsSync(run.log.file));
  await runs.close();
  assert.deepEqual(signals, ["/w", "/w"]);
  assert.equal(existsSync(run.log.file), false);
  assert.deepEqual(runs.list(), []);
  await assert.rejects(runs.start("/w", runOptions("x")), /closing/);
});

function loseConnection(deps: Deps): number {
  deps.progress.started = true;
  deps.progress.resumable = true;
  return 75;
}

test("a run whose connection was lost is followed again under its own id, and one that ended is left alone", async (t) => {
  let now = 0;
  const followed: [string | undefined, string | undefined][] = [];
  const runs = runsWith(t, async (deps, { resume }) => {
    followed.push([deps.operationId, resume]);
    if (resume === undefined) return loseConnection(deps);
    deps.progress.resumable = false;
    return commandExits(deps, 3);
  }, () => now);
  const run = await runs.start("/w", runOptions("npm test"));
  await runs.wait(run, 5);
  assert.deepEqual([boxRunStatus(run), run.endedAt], ["unknown", 0]);
  now = 9;
  runs.resume(run);
  assert.deepEqual([boxRunStatus(run), run.endedAt, run.options.resume], ["running", null, undefined]);
  await runs.wait(run, 5);
  assert.deepEqual([boxRunStatus(run), run.endedAt], ["finished", 9]);
  runs.resume(run);
  assert.deepEqual([run.result?.exitCode, run.notes], [3, ["the connection was lost, reading on"]]);
  assert.deepEqual(followed, [[run.id, undefined], [run.id, run.id]]);
});

test("closing stops a run whose connection was lost", async (t) => {
  let stops = 0;
  const runs = runsWith(t, async (deps, { resume }) => {
    if (resume !== undefined) await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => (stops += 1) === 2 && resolve()));
    return loseConnection(deps);
  });
  const run = await runs.start("/w", runOptions("npm test"));
  await runs.wait(run, 5);
  await runs.close();
  assert.equal(stops, 2);
  runs.resume(run);
  assert.equal(boxRunStatus(run), "unknown");
});

async function endedRuns(runs: BoxRuns, count: number): Promise<BoxRun[]> {
  const ended: BoxRun[] = [];
  for (let i = 0; i < count; i += 1) {
    const run = await runs.start("/w", runOptions("x"));
    await runs.wait(run, 5);
    ended.push(run);
  }
  return ended;
}

const stillKnown = (runs: BoxRuns, asked: BoxRun[]) => asked.map((run) => runs.get(run.id) === run && existsSync(run.log.file));

test("old finished runs are forgotten with their logs, live ones are kept", async (t) => {
  let now = 0;
  const runs = runsWith(t, async (deps) => {
    if (deps.cwd === "/live") await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => resolve()));
    return commandExits(deps, 0);
  }, () => now);
  const live = await runs.start("/live", runOptions("x"));
  const ended = await endedRuns(runs, 60);
  now = HOUR_MS - 1;
  await endedRuns(runs, 1);
  assert.ok(stillKnown(runs, [live, ...ended]).every(Boolean));
  now = HOUR_MS;
  await endedRuns(runs, 1);
  assert.deepEqual(stillKnown(runs, ended), ended.map((_, index) => index >= 42));
  assert.deepEqual(ended.map((run) => existsSync(run.log.file)), ended.map((_, index) => index >= 42));
  assert.equal(runs.get(live.id), live);
  assert.equal(runs.list().length, 21);
  assert.equal(runs["starting"].size, 0);
});

test("a run that ended last is kept, also when it started first", async (t) => {
  let now = 0;
  let finish = () => {};
  const runs = runsWith(t, async (deps) => {
    if (deps.cwd === "/long") await new Promise<void>((resolve) => (finish = resolve));
    return commandExits(deps, deps.cwd === "/long" ? 3 : 0);
  }, () => now);
  const long = await runs.start("/long", runOptions("npm test"));
  const short = await endedRuns(runs, 30);
  now = 1;
  finish();
  await runs.wait(long, 5);
  now = 5 * HOUR_MS;
  await endedRuns(runs, 1);
  assert.deepEqual([runs.get(long.id)?.progress.commandExit, existsSync(long.log.file)], [3, true]);
  assert.deepEqual(stillKnown(runs, short), short.map((_, index) => index >= 12));
});

test("within the hour, 200 ended runs and 2 GB of their logs are the limit, and the newest 20 always stay", async (t) => {
  let logBytes = 0;
  t.mock.getter(BoxLog.prototype, "total", () => logBytes);
  const runs = runsWith(t, async (deps) => commandExits(deps, 0), () => 0);
  const ended = await endedRuns(runs, 205);
  assert.deepEqual(stillKnown(runs, ended), ended.map((_, index) => index >= 4));
  logBytes = 50_000_000;
  const next = await endedRuns(runs, 1);
  assert.deepEqual(stillKnown(runs, [...ended, ...next]), [...ended, ...next].map((_, index) => index >= 165));
  logBytes = 200_000_000;
  const last = await endedRuns(runs, 1);
  const all = [...ended, ...next, ...last];
  assert.deepEqual(stillKnown(runs, all), all.map((_, index) => index >= all.length - 20));
});

test("a run whose output could not be saved holds up no later start and no closing", { timeout: 20_000 }, async (t) => {
  let now = 0;
  const runs = runsWith(t, async (deps) => {
    await new Promise<void>((resolve) => deps.stdout.write("output\n", () => resolve()));
    return commandExits(deps, 3);
  }, () => now);
  const createLog = BoxLog.create.bind(BoxLog);
  const onFullDisk = t.mock.method(BoxLog, "create", async (file: string) => {
    const log = await createLog(file);
    t.mock.method(log["handle"], "write", async () => {
      throw new Error("ENOSPC: no space left on device, write");
    });
    return log;
  });
  const [full, alsoFull] = await endedRuns(runs, 2);
  onFullDisk.mock.restore();
  assert.deepEqual([boxRunStatus(full!), full!.progress.commandExit, full!.log.missing?.bytes], ["finished", 3, 7]);
  await endedRuns(runs, 18);
  now = HOUR_MS;
  await endedRuns(runs, 1);
  assert.deepEqual([runs.get(full!.id), existsSync(full!.log.file)], [null, false]);
  assert.equal(runs.get(alsoFull!.id), alsoFull);
  await runs.close();
  assert.equal(existsSync(alsoFull!.log.file), false);
});

test("a run that is clearing old runs when the server closes never starts", async (t) => {
  let now = 0;
  const started: string[] = [];
  const runs = runsWith(t, async (deps) => {
    started.push(deps.cwd);
    return commandExits(deps, 0);
  }, () => now);
  const [oldest] = await endedRuns(runs, 20);
  now = HOUR_MS;
  const late = assert.rejects(runs.start("/late", runOptions("x")), /closing/);
  while (runs.get(oldest!.id)) await new Promise((resolve) => setImmediate(resolve));
  await runs.close();
  await late;
  assert.equal(started.includes("/late"), false);
  assert.deepEqual(runs.list(), []);
});

async function privateTmpdir(t: TestContext): Promise<string> {
  const folder = await mkdtemp(path.join(tmpdir(), "box-runs-test-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = folder;
  t.after(async () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    await rm(folder, { recursive: true, force: true });
  });
  return folder;
}

test("runs start again after the folder for the logs could not be made, and after somebody deleted it", async (t) => {
  const folder = await privateTmpdir(t);
  const runs = runsWith(t, async (deps) => commandExits(deps, 0));
  const startTwo = () => Promise.all([runs.start("/w", runOptions("x")), runs.start("/w", runOptions("x"))]);
  process.env.TMPDIR = path.join(folder, "later");
  await assert.rejects(startTwo(), /ENOENT/);
  await mkdir(process.env.TMPDIR);
  const [first] = await startTwo();
  const logs = path.dirname(first.log.file);
  await rm(logs, { recursive: true });
  const again = await startTwo();
  assert.ok(again.every((run) => existsSync(run.log.file)));
  assert.equal(new Set(again.map((run) => path.dirname(run.log.file))).size, 1);
  assert.notEqual(path.dirname(again[0].log.file), logs);
  await runs.close();
  assert.deepEqual(await readdir(process.env.TMPDIR), []);
});

test("a start after the server closed leaves no folder behind", async (t) => {
  const folder = await privateTmpdir(t);
  const runs = runsWith(t, async (deps) => commandExits(deps, 0));
  await runs.wait(await runs.start("/w", runOptions("x")), 5);
  assert.equal((await readdir(folder)).length, 1);
  await runs.close();
  await assert.rejects(runs.start("/w", runOptions("x")), /closing/);
  assert.deepEqual(await readdir(folder), []);
});

test("closing waits for a start in progress, refuses it and leaves no folder behind", async (t) => {
  const folder = await privateTmpdir(t);
  const runs = runsWith(t, async (deps) => commandExits(deps, 0));
  const createLog = BoxLog.create.bind(BoxLog);
  const creating = new Promise<void>((resolve) => {
    t.mock.method(BoxLog, "create", async (file: string) => {
      resolve();
      await new Promise((later) => setTimeout(later, 200));
      return createLog(file);
    });
  });
  const refused = assert.rejects(runs.start("/w", runOptions("x")), /closing/);
  await creating;
  await runs.close();
  await refused;
  assert.deepEqual(runs.list(), []);
  assert.equal(runs["starting"].size, 0);
  assert.deepEqual(await readdir(folder), []);
});
