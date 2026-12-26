import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runOnBox, runOptions } from "mergestorm/client";
import { BoxLog } from "./box-log.js";
import { BoxRuns, boxRunStatus } from "./box-runs.js";

type Deps = Parameters<typeof runOnBox>[1];

function runsWith(t: TestContext, body: (deps: Deps) => Promise<number>): BoxRuns {
  const runs = new BoxRuns({ runOnBox: async (_options, deps) => ({ exitCode: await body(deps), abandoned: false }) });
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
    assert.equal(boxRunStatus({ result: null, progress: { ...run.progress, started: false } }), "starting");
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

test("old finished runs are forgotten with their logs, live ones are kept", async (t) => {
  const runs = runsWith(t, async (deps) => {
    if (deps.cwd === "/live") await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => resolve()));
    return commandExits(deps, 0);
  });
  const live = await runs.start("/live", runOptions("x"));
  const first = await runs.start("/w", runOptions("x"));
  await runs.wait(first, 5);
  for (let i = 0; i < 20; i += 1) await runs.wait(await runs.start("/w", runOptions("x")), 5);
  assert.equal(runs.get(first.id), null);
  assert.equal(existsSync(first.log.file), false);
  assert.equal(runs.get(live.id), live);
  assert.equal(runs.list().length, 21);
  assert.equal(runs["starting"].size, 0);
});

test("a run that is clearing old runs when the server closes never starts", async (t) => {
  const started: string[] = [];
  const runs = runsWith(t, async (deps) => {
    started.push(deps.cwd);
    return commandExits(deps, 0);
  });
  const oldest = await runs.start("/w", runOptions("x"));
  await runs.wait(oldest, 5);
  for (let i = 0; i < 19; i += 1) await runs.wait(await runs.start("/w", runOptions("x")), 5);
  const late = assert.rejects(runs.start("/late", runOptions("x")), /closing/);
  while (runs.get(oldest.id)) await new Promise((resolve) => setImmediate(resolve));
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
