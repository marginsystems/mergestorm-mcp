import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import { BoxApiError, boxKey, runOnBox, type Box, type BoxApi, type RunOptions } from "mergestorm/client";
import { z } from "zod";
import { BoxLog } from "./box-log.js";
import { BoxRuns } from "./box-runs.js";
import { boxList, boxRun, boxRunSchema, boxStop, boxTools, boxWait, type BoxRunInput } from "./box-tools.js";

type Deps = Parameters<typeof runOnBox>[1];
type Body = (deps: Deps, options: RunOptions) => Promise<number>;

const cfg = { apiKey: "msk_live_test", apiBase: "http://127.0.0.1:1", ignoreEnv: true };
let folder = "";

beforeEach((t) => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mcp-box-tools-")));
  const created = folder;
  process.env.MERGESTORM_SANDBOX_ROOT = folder;
  (t as TestContext).after(() => {
    delete process.env.MERGESTORM_SANDBOX_ROOT;
    rmSync(created, { recursive: true, force: true });
  });
});

function runsWith(t: TestContext, body: Body): BoxRuns {
  const runs = new BoxRuns({ runOnBox: async (options, deps) => ({ exitCode: await body(deps, options), abandoned: false }) });
  t.after(() => runs.close());
  return runs;
}

const print = (deps: Deps, text: string) => new Promise<void>((resolve) => deps.stdout.write(text, () => resolve()));

function inBox(deps: Deps, commandExit: number | null): void {
  Object.assign(deps.progress, { boxId: "box1", started: true, commandExit });
}

type Fetched = NonNullable<Deps["progress"]["fetch"]>;

function fetched(fields: Partial<Fetched>): Fetched {
  return { complete: true, written: 0, replaced: [], kept: [], hidden: [], failed: [], not_found: [], error: null, ...fields };
}

const box = (fields: Partial<Box>): Box => ({
  id: "b1", workspace_key: "k", label: "shop", size: 2, state: "running", waiting_for: null, requested_at: "2026-12-23T10:55:00Z", end_reason: null, ...fields,
});

function apiWith(boxes: Box[]) {
  const stopped: string[] = [];
  const api = { list: async () => boxes, stop: async (id: string) => (stopped.push(id), box({ id })) } as unknown as BoxApi;
  return { stopped, create: () => api };
}

test("a failing command is a normal result with its exit code, its box and its output", async (t) => {
  let seen: RunOptions | null = null;
  const runs = runsWith(t, async (deps, options) => {
    seen = options;
    inBox(deps, 1);
    await print(deps, "1 failing\n");
    return 1;
  });
  const result = await boxRun(runs, { cwd: folder, command: "npm test", size: "full", setup: false, env: ["CI"], fetch: ["dist/**"], timeout_s: 90, wait_s: 5 }, cfg);
  assert.equal(result.isError, false);
  assert.equal(result.summary, `The command ran in Mergestorm box box1 (${folder}) and exited with 1.`);
  const { status, command_ran, exit_code, box_id, output, omitted_bytes, next_args } = result.data;
  assert.deepEqual([status, command_ran, exit_code, box_id, output, omitted_bytes, next_args], ["finished", true, 1, "box1", "1 failing\n", 0, null]);
  assert.deepEqual(seen, { command: "npm test", slots: 4, machine: "linux", sizeGiven: true, setup: false, env: ["CI"], fetch: ["dist/**"], timeoutSeconds: 90, waitSeconds: 1800 });
});

test("a command whose output could not be saved keeps its result, and the answer names the missing output and how to read it", async (t) => {
  let full = true;
  const runs = runsWith(t, async (deps) => {
    inBox(deps, 1);
    await print(deps, "1 failing\n");
    full = false;
    await print(deps, "see above\n");
    return 1;
  });
  const createLog = BoxLog.create.bind(BoxLog);
  t.mock.method(BoxLog, "create", async (file: string) => {
    const log = await createLog(file);
    const handle = log["handle"];
    const write = handle.write.bind(handle) as (...args: unknown[]) => unknown;
    t.mock.method(handle, "write", async (...args: unknown[]) => {
      if (full) throw new Error("ENOSPC: no space left on device, write");
      return write(...args);
    });
    return log;
  });
  const result = await boxRun(runs, { cwd: folder, command: "npm test", wait_s: 5 }, cfg);
  assert.equal(result.summary, `The command ran in Mergestorm box box1 (${folder}) and exited with 1. Some of its output is missing, see notes.`);
  const { run_id, status, exit_code, output, notes, next_args } = result.data;
  assert.deepEqual([result.isError, status, exit_code, next_args], [false, "finished", 1, null]);
  assert.equal(output, "\n[mergestorm: 10 bytes of output are missing here]\nsee above\n");
  assert.deepEqual(notes, [
    `10 bytes of output could not be saved on this computer (ENOSPC: no space left on device, write). \`mergestorm run --resume ${run_id}\` in the worktree reads all of it again while the box is up`,
  ]);
  full = true;
  const silent = await boxRun(runsWith(t, async (deps) => {
    inBox(deps, 0);
    await print(deps, "lost\n");
    return 0;
  }), { cwd: folder, command: "npm test", wait_s: 5 }, cfg);
  assert.match(silent.summary, /exited with 0\. Some of its output is missing, see notes\.$/);
  const part = await boxWait(runs, { run_id: String(run_id), offset: 5 });
  assert.match(part.summary, /Output shows bytes 5 to \d+ of \d+; .* search log_file\. Some of its output is missing, see notes\.$/);
});

test("size nvidia asks for the machine with the card", async (t) => {
  const seen: RunOptions[] = [];
  const runs = runsWith(t, async (deps, options) => {
    seen.push(options);
    inBox(deps, 0);
    return 0;
  });
  await boxRun(runs, { cwd: folder, command: "node fps.mjs", size: "nvidia", wait_s: 5 }, cfg);
  assert.deepEqual([seen[0]!.machine, seen[0]!.slots, seen[0]!.sizeGiven], ["nvidia", 2, true]);
  const tool = boxTools(runs).find((listed) => listed.name === "box_run")!;
  assert.match(tool.description, /real graphics card.*Windows.*measure-page <address or folder>.*no --use-gl or --use-angle.*renderer names NVIDIA/s);
  assert.match(tool.description, /On Linux a process left behind counts only for the processor time it uses\. On NVIDIA it runs until the box ends and uses no GPU minutes\./);
  assert.match(boxRunSchema.size.description ?? "", /an NVIDIA GPU, usually an L4/);
});

test("box_run names the tools that install themselves on a Linux machine", (t) => {
  const tool = boxTools(runsWith(t, async () => 0)).find((listed) => listed.name === "box_run")!;
  assert.match(tool.description, /Linux machines also have blender \(4\.4\.3\), ffmpeg, uv and shellcheck\. Each installs itself the first time a command calls it\. NVIDIA machines do not have them\./);
});

test("box_run returns at once with the call that waits for the result", async (t) => {
  let finish = () => {};
  const runs = runsWith(t, async (deps) => {
    deps.say("a new machine is starting (about a minute)");
    await new Promise<void>((resolve) => (finish = resolve));
    inBox(deps, 0);
    return 0;
  });
  const started = await boxRun(runs, { cwd: folder, command: "npm test" }, cfg);
  assert.deepEqual([started.data.status, started.data.command_ran, started.data.exit_code], ["starting", null, null]);
  assert.match(started.summary, /is getting a machine and sending the worktree to it\. The command has not run yet\. Call box_wait/);
  assert.deepEqual(started.data.notes, ["a new machine is starting (about a minute)"]);
  const next = started.data.next_args as { run_id: string; wait_s: number };
  assert.equal(next.wait_s, 45);
  finish();
  assert.equal((await boxWait(runs, next)).data.status, "finished");
});

function useOwnHome(t: TestContext): void {
  const home = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(folder, "home");
  t.after(() => {
    if (home === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = home;
  });
}

function commitInFolder(): void {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder });
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
}

test("box_run keeps a full queue on the same cancellable run handle", async (t) => {
  useOwnHome(t);
  commitInFolder();
  const cut = new AbortController();
  const api = { request: async () => { throw new BoxApiError("full", { status: 429, code: "box_queue_full", retryAfterSeconds: 10 }); } } as unknown as BoxApi;
  const runs = new BoxRuns({
    runOnBox: (options, deps) => runOnBox(options, {
      ...deps,
      createApi: () => api,
      say: line => {
        deps.say(line);
        if (line.includes("waiting for space")) cut.abort();
      },
    }),
  });
  t.after(() => runs.close());
  const { data } = await boxRun(runs, { cwd: folder, command: "true", wait_s: 10 }, cfg, cut.signal);
  assert.equal(data.status, "starting");
  assert.deepEqual(data.next_args, { run_id: data.run_id, wait_s: 45 });
  assert.deepEqual(data.notes, ["waiting for space in the machine queue"]);
  const stopped = await boxStop(runs, { run_id: String(data.run_id) }, cfg);
  assert.equal(stopped.data.status, "did_not_run");
  assert.equal(stopped.data.box_id, null);
});

test("a long log gives its end, says what is left out and can be read from any offset", async (t) => {
  const text = Array.from({ length: 20_000 }, (_, i) => `test ${i} ok\n`).join("");
  const runs = runsWith(t, async (deps) => {
    await print(deps, text);
    inBox(deps, 0);
    return 0;
  });
  const { data, summary } = await boxRun(runs, { cwd: folder, command: "npm test", wait_s: 5 }, cfg);
  assert.ok(String(data.output).endsWith("test 19999 ok\n"));
  assert.ok(String(data.output).length <= 20_000);
  assert.equal(Number(data.omitted_bytes) + String(data.output).length, text.length);
  assert.match(summary, new RegExp(`Output shows bytes ${data.output_from} to ${text.length} of ${text.length}; read other parts with box_wait offset`));
  const start = await boxWait(runs, { run_id: String(data.run_id), offset: 0 });
  assert.ok(String(start.data.output).startsWith("test 0 ok\ntest 1 ok\n"));
  const second = await boxWait(runs, { run_id: String(data.run_id), offset: Number(start.data.output_to) });
  assert.equal(String(start.data.output) + String(second.data.output), text.slice(0, Number(second.data.output_to)));
});

test("a command that did not run, or whose end is unknown, is an error that says so", async (t) => {
  const refused = await boxRun(runsWith(t, async (deps) => {
    deps.progress.failure = "Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing.";
    return 75;
  }), { cwd: folder, command: "x", wait_s: 5 }, cfg);
  assert.equal(refused.isError, true);
  assert.equal(refused.data.command_ran, false);
  assert.equal(refused.summary, "The command did not run, in a box or on this computer: Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing.");
  const lost = await boxRun(runsWith(t, async (deps) => {
    inBox(deps, null);
    deps.progress.failure = "the box was lost while the command ran (idle)";
    return 75;
  }), { cwd: folder, command: "x", wait_s: 5 }, cfg);
  assert.deepEqual([lost.isError, lost.data.command_ran, lost.data.exit_code], [true, null, null]);
  assert.match(lost.summary, /started in Mergestorm box box1, but its result is unknown: the box was lost/);
});

test("a run that only waited on its machine did not run its command", async (t) => {
  useOwnHome(t);
  commitInFolder();
  const endings = [
    [{ state: "timed_out", exit_code: 124, signal: null }, "it waited on the machine until its time limit."],
    [{ state: "exited", exit_code: null, signal: "SIGTERM" }, "stopped before the command ran."],
    [{ state: "failed", exit_code: 75, signal: null }, "its files could not be put in place on the machine."],
  ] as const;
  for (const [ending, reason] of endings) {
    const status = Buffer.from(JSON.stringify({ ...ending, next: 0, started: false }));
    const api = {
      request: async () => box({}),
      state: async () => ({ snapshots: [], runs: [] }),
      sync: async () => {},
      startRun: async () => ({ id: "r1", state: "running" }),
      readRun: async function* () {
        yield { type: 0, data: status };
      },
    } as unknown as BoxApi;
    const runs = new BoxRuns({ runOnBox: (options, deps) => runOnBox(options, { ...deps, createApi: () => api }) });
    t.after(() => runs.close());
    const { data, summary } = await boxRun(runs, { cwd: folder, command: "x", fetch: ["**"], wait_s: 10 }, cfg);
    assert.deepEqual([data.status, data.command_ran, data.exit_code, data.next_args], ["did_not_run", false, null, null]);
    assert.equal(summary, `The command did not run, in a box or on this computer: ${reason}`);
  }
});

test("a run ending during a log read returns the final status and output together", async (t) => {
  for (const offset of [undefined, 2]) {
    let finish = () => {};
    const runs = runsWith(t, async (deps) => {
      await new Promise<void>((resolve) => (finish = resolve));
      await print(deps, "x".repeat(3_000));
      inBox(deps, 7);
      return 7;
    });
    const { data } = await boxRun(runs, { cwd: folder, command: "x" }, cfg);
    const run = runs.get(String(data.run_id))!;
    const read = offset === undefined ? "readEnd" : "readFrom";
    t.mock.method(run.log, read, async () => {
      finish();
      await run.done;
      return { text: "", total: 0, from: 0, to: 0 };
    }, { times: 1 });
    const result = await boxWait(runs, { run_id: run.id, wait_s: 0, offset });
    assert.deepEqual([result.data.status, result.data.command_ran, result.data.exit_code, result.data.next_args], ["finished", true, 7, null]);
    assert.equal(result.data.output, "x".repeat(3_000 - (offset ?? 0)));
    assert.match(result.summary, /exited with 7/);
  }
});

test("a time limit and files that did not come back are named", async (t) => {
  const late = await boxRun(runsWith(t, async (deps) => {
    inBox(deps, 124);
    deps.progress.timedOut = true;
    return 124;
  }), { cwd: folder, command: "x", timeout_s: 9, wait_s: 5 }, cfg);
  assert.equal(late.data.timed_out, true);
  assert.match(late.summary, /exited with 124\. It reached its time limit of 9s\./);
  const own = await boxRun(runsWith(t, async (deps) => {
    inBox(deps, 124);
    deps.progress.runningSeconds = 9.1;
    return 124;
  }), { cwd: folder, command: "exit 124", timeout_s: 9, wait_s: 5 }, cfg);
  assert.equal(own.data.timed_out, false);
  assert.doesNotMatch(own.summary, /time limit/);
  const files = await boxRun(runsWith(t, async (deps) => {
    inBox(deps, 0);
    deps.progress.fetch = fetched({ complete: false });
    return 75;
  }), { cwd: folder, command: "x", fetch: ["dist/**"], wait_s: 5 }, cfg);
  assert.equal(files.data.exit_code, 0);
  assert.match(files.summary, /exited with 0\. Not every file to fetch came back, see notes\./);
});

test("a command that passed while files are missing is an error result with exit code 0", async (t) => {
  const failed = Array.from({ length: 21 }, (_, i) => ({ path: `dist/${i}.js`, reason: "it is a symlink here" }));
  const report = fetched({ complete: false, written: 2, replaced: ["lock.json"], hidden: [".mcp.json"], failed, not_found: ["none/**"] });
  const ends = (commandExit: number, fetch: Fetched | null) => runsWith(t, async (deps) => {
    inBox(deps, commandExit);
    deps.progress.fetch = fetch;
    return commandExit || (fetch?.complete === false ? 75 : 0);
  });
  const input = { cwd: folder, command: "x", fetch: ["dist/**"], wait_s: 5 };
  const files = async (runs: BoxRuns) => (await boxList(runs, cfg, apiWith([]).create)).data.runs as { files_complete: boolean | null }[];

  const runs = ends(0, report);
  const missing = await boxRun(runs, input, cfg);
  assert.deepEqual([missing.isError, missing.data.status, missing.data.exit_code], [true, "finished", 0]);
  assert.deepEqual(missing.data.fetch, { ...report, failed: failed.slice(0, 20), failed_count: 21 });
  assert.equal((await files(runs))[0]!.files_complete, false);

  const failing = await boxRun(ends(3, report), input, cfg);
  assert.deepEqual([failing.isError, failing.data.exit_code], [false, 3]);
  assert.match(failing.summary, /exited with 3\. Not every file to fetch came back, see notes\./);

  for (const [fetch, complete] of [[fetched({ written: 1 }), true], [null, null]] as const) {
    const passing = ends(0, fetch);
    const passed = await boxRun(passing, input, cfg);
    assert.deepEqual([passed.isError, (await files(passing))[0]!.files_complete], [false, complete]);
    assert.doesNotMatch(passed.summary, /came back/);
  }

  const stoppable = runsWith(t, async (deps) => {
    await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => resolve()));
    inBox(deps, 0);
    deps.progress.fetch = fetched({ complete: false, error: "stopped before every file came back" });
    return 143;
  });
  const { data } = await boxRun(stoppable, { ...input, wait_s: 0 }, cfg);
  assert.equal((await boxStop(stoppable, { run_id: String(data.run_id) }, cfg)).isError, false);
});

test("box_run without a command only brings files back", async (t) => {
  let seen: RunOptions | null = null;
  let finish = () => {};
  const waiting = runsWith(t, async (deps, options) => {
    seen = options;
    deps.progress.boxId = "box1";
    await new Promise<void>((resolve) => (finish = resolve));
    deps.progress.fetch = fetched({ written: 3 });
    return 0;
  });
  const started = await boxRun(waiting, { cwd: folder, fetch: ["out/**"], size: "nvidia" }, cfg);
  assert.deepEqual([started.isError, started.data.status, started.data.command_ran, started.data.command, started.data.fetch], [false, "running", false, null, null]);
  assert.match(started.summary, /^run-\w+ is bringing files back from Mergestorm box box1 \(.*\), 0s so far\. Call box_wait with run_id run-\w+\.$/);
  assert.deepEqual(seen, { command: null, slots: 2, machine: "nvidia", sizeGiven: true, setup: null, env: [], fetch: ["out/**"], timeoutSeconds: 3600, waitSeconds: 1800 });
  const held = await boxStop(waiting, { box_id: "box1" }, cfg, apiWith([]).create);
  assert.match(held.summary, /^Nothing was stopped: 1 run is still going there: run-\w+ \(fetch out\/\*\*, 0s\)\./);
  finish();
  const done = await boxWait(waiting, started.data.next_args as { run_id: string });
  assert.deepEqual([done.isError, done.data.status, done.data.command_ran, done.data.exit_code, done.data.next_args], [false, "finished", false, null, null]);
  assert.deepEqual(done.data.fetch, { ...fetched({ written: 3 }), failed_count: 0 });
  assert.equal(done.summary, `Fetching from Mergestorm box box1 (${folder}) is done, 3 files written. No command ran.`);

  const ends = async (body: Body) => {
    const runs = runsWith(t, body);
    const result = await boxRun(runs, { cwd: folder, fetch: ["out/**"], wait_s: 5 }, cfg);
    const [row] = (await boxList(runs, cfg, apiWith([]).create)).data.runs as { files_complete: boolean | null }[];
    assert.deepEqual([result.isError, result.data.status, result.data.command_ran, result.data.exit_code, row!.files_complete], [true, "finished", false, null, false]);
    return result.summary;
  };
  assert.equal(await ends(async (deps) => {
    deps.progress.boxId = "box1";
    deps.progress.fetch = fetched({ complete: false, not_found: ["out/**"] });
    return 75;
  }), `Not every file to fetch came back from Mergestorm box box1 (${folder}): see notes.`);
  assert.equal(await ends(async (deps) => {
    deps.progress.failure = "this worktree has no running machine";
    deps.progress.fetch = fetched({ complete: false, error: deps.progress.failure });
    return 75;
  }), `Not every file to fetch came back (${folder}): this worktree has no running machine.`);
  assert.equal(await ends(async () => {
    throw new Error("--fetch ../x: a pattern is a relative path inside the worktree\nusage: mergestorm run");
  }), `Not every file to fetch came back (${folder}): --fetch ../x: a pattern is a relative path inside the worktree.`);
});

test("box_run needs a command or files, and refuses what only a command can use", async (t) => {
  let started = 0;
  const runs = runsWith(t, async () => (started += 1));
  const refused = async (input: Partial<BoxRunInput>) => {
    const result = await boxRun(runs, { cwd: folder, ...input }, cfg);
    assert.deepEqual([result.isError, (result.data.error as { code: string }).code], [true, "invalid_input"]);
    return result.summary;
  };
  for (const input of [{}, { fetch: [] }]) assert.equal(await refused(input), "Name a command, or fetch to only bring files back. Nothing was started.");
  for (const extra of [{ env: ["CI"] }, { setup: false as const }, { setup: "make" }, { timeout_s: 9 }]) {
    assert.equal(await refused({ fetch: ["x"], ...extra }), "env, setup and timeout_s need a command. Nothing was started.");
  }
  const outside = await boxRun(runs, { cwd: os.tmpdir(), fetch: ["x"] }, cfg);
  assert.match(outside.summary, /^No files were brought back: /);
  assert.equal(started, 0);
  const accepts = (input: Record<string, unknown>) => z.object(boxRunSchema).safeParse({ cwd: folder, ...input }).success;
  assert.deepEqual([accepts({ command: "x", timeout_s: 21_600 }), accepts({ command: "x", timeout_s: 21_601 }), accepts({ command: "" })], [true, false, false]);
});

test("a folder outside the sandbox, a file and a relative path start nothing", async (t) => {
  let started = 0;
  const runs = runsWith(t, async () => (started += 1));
  writeFileSync(path.join(folder, "a.txt"), "a");
  for (const cwd of [os.tmpdir(), path.join(folder, "a.txt"), path.join(folder, "missing")]) {
    const result = await boxRun(runs, { cwd, command: "x" }, cfg);
    assert.equal(result.isError, true);
    assert.match(result.summary, /^The command did not run/);
  }
  assert.equal(z.object(boxRunSchema).safeParse({ cwd: "app", command: "x" }).success, false);
  assert.equal(z.object(boxRunSchema).safeParse({ cwd: folder, command: "x", env: ["TOKEN=abc"] }).success, false);
  assert.equal(started, 0);
});

test("the server's own key is not sent to a box", async (t) => {
  const before = process.env.MERGESTORM_API_KEY;
  process.env.MERGESTORM_API_KEY = "msk_live_mine";
  t.after(() => {
    if (before === undefined) delete process.env.MERGESTORM_API_KEY;
    else process.env.MERGESTORM_API_KEY = before;
  });
  const runs = new BoxRuns();
  t.after(() => runs.close());
  const result = await boxRun(runs, { cwd: folder, command: "env", env: ["MERGESTORM_API_KEY"], wait_s: 5 }, cfg);
  assert.equal(result.data.status, "did_not_run");
  assert.equal(result.summary, "The command did not run, in a box or on this computer: --env MERGESTORM_API_KEY: variables that start with MERGESTORM_ stay on this computer.");
  assert.doesNotMatch(JSON.stringify(result), /msk_live_mine/);
});

test("a folder whose repository reaches outside the sandbox starts and stops nothing", async (t) => {
  let started = 0;
  const runs = runsWith(t, async () => (started += 1));
  execFileSync("git", ["init", "-q"], { cwd: folder });
  const app = path.join(folder, "app");
  mkdirSync(app);
  process.env.MERGESTORM_SANDBOX_ROOT = app;
  const result = await boxRun(runs, { cwd: app, command: "x" }, cfg);
  assert.equal(result.isError, true);
  assert.match(result.summary, /^The command did not run.*outside the configured sandbox root/);
  assert.equal(started, 0);
  let contacted = false;
  const stop = await boxStop(runs, { cwd: app }, cfg, () => {
    contacted = true;
    return apiWith([]).create();
  });
  assert.match(stop.summary, /outside the configured sandbox root/);
  assert.deepEqual([stop.isError, stop.data.stopped, contacted], [true, [], false]);
});

test("box_stop stops one run and reports how it ended", async (t) => {
  const runs = runsWith(t, async (deps) => {
    inBox(deps, null);
    await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => resolve()));
    inBox(deps, 143);
    return 143;
  });
  const { data } = await boxRun(runs, { cwd: folder, command: "x" }, cfg);
  const run_id = String(data.run_id);
  const stopped = await boxStop(runs, { run_id }, cfg);
  assert.deepEqual([stopped.isError, stopped.data.exit_code], [false, 143]);
  assert.match(stopped.summary, /exited with 143\. It was asked to stop\./);
  for (const missing of [await boxStop(runs, { run_id: "run-x" }, cfg), await boxWait(runs, { run_id: "run-x" })]) {
    assert.deepEqual(missing.data.error, {
      code: "run_not_found",
      message: "This MCP server knows no run run-x. It only knows runs it started since it last connected. Of those that ended it always keeps the newest 20, and others for up to an hour while there are at most 200 of them and 2 GB of output. box_list names the latest. A run of an earlier server process can still be read with `mergestorm run --resume <run_id>` in its worktree, while its machine is up.",
    });
  }
});

test("box_wait and box_stop go on with a run whose connection was lost", async (t) => {
  const home = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(folder, "home");
  t.after(() => {
    if (home === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = home;
  });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder });
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
  const started: string[] = [];
  const stops: string[][] = [];
  let output: string[] = [];
  let exit: number | null = null;
  let failure: BoxApiError | null = null;
  const api = {
    request: async () => box({ id: "box1" }),
    get: async () => box({ id: "box1", end_reason: "idle" }),
    state: async () => ({ snapshots: [], runs: [] }),
    sync: async () => {},
    startRun: async (_box: string, request: { operation_id: string }) => void started.push(request.operation_id),
    stopRun: async (_box: string, id: string, signal: string) => {
      stops.push([id, signal]);
      exit = 143;
    },
    async *readRun(_box: string, _run: string, since: number) {
      let next = 0;
      for (const line of output) {
        if (next >= since) yield { type: 1, data: Buffer.from(line) };
        next += 5 + line.length;
      }
      if (failure) throw failure;
      yield { type: 0, data: Buffer.from(JSON.stringify({ state: exit === null ? "running" : "exited", exit_code: exit, signal: null, next })) };
    },
  } as unknown as BoxApi;
  let time = 0;
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      time += ms;
    },
  };
  const runs = new BoxRuns({ runOnBox: (options, deps) => runOnBox(options, { ...deps, createApi: () => api, clock }) });
  t.after(() => runs.close());
  const loseRun = async () => {
    output = ["one\n"];
    exit = null;
    failure = new BoxApiError("down", { status: 503 });
    const lost = await boxRun(runs, { cwd: folder, command: "npm test", wait_s: 30 }, cfg);
    const run_id = started.at(-1)!;
    assert.deepEqual([lost.isError, lost.data.run_id, lost.data.status, lost.data.output, lost.data.next_args], [true, run_id, "unknown", "one\n", { run_id, wait_s: 45 }]);
    assert.equal(lost.summary, `The connection to ${run_id} in Mergestorm box box1 was lost: No answer from the box for 180 seconds. The command may still be running. Call box_wait with run_id ${run_id} to read on, or box_stop to stop it.`);
    return run_id;
  };

  const waited = await loseRun();
  failure = null;
  assert.equal((await boxWait(runs, { run_id: waited, offset: 0 })).data.status, "unknown");
  output.push("two\n");
  exit = 3;
  const ended = await boxWait(runs, { run_id: waited });
  assert.deepEqual([ended.isError, ended.data.status, ended.data.exit_code, ended.data.output, ended.data.next_args], [false, "finished", 3, "one\ntwo\n", null]);

  const stoppable = await loseRun();
  failure = null;
  const stopped = await boxStop(runs, { run_id: stoppable }, cfg);
  assert.deepEqual([stopped.isError, stopped.data.exit_code, stops], [false, 143, [[stoppable, "SIGTERM"]]]);

  const over = await loseRun();
  failure = new BoxApiError("box_ended", { status: 410, code: "box_ended" });
  const gone = await boxWait(runs, { run_id: over });
  assert.equal(gone.summary, "The command started in Mergestorm box box1, but its result is unknown: the command was no longer running, but the machine ended before its result was read (idle).");
  assert.deepEqual([gone.isError, gone.data.status, gone.data.next_args], [true, "unknown", null]);
  assert.deepEqual(started, [waited, stoppable, over]);
});

test("a stop with no final status never claims the command was killed", async (t) => {
  const runs = runsWith(t, async (deps) => {
    inBox(deps, null);
    await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => resolve()));
    return 130;
  });
  const { data } = await boxRun(runs, { cwd: folder, command: "x" }, cfg);
  const stopped = await boxStop(runs, { run_id: String(data.run_id) }, cfg);
  assert.equal(stopped.data.status, "unknown");
  assert.equal(stopped.isError, true);
  assert.match(stopped.summary, /asked to stop.*unknown/);
  assert.doesNotMatch(stopped.summary, /was killed/);
});

test("box_stop takes exactly one target, and finds a box by its worktree", async (t) => {
  const home = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(folder, "home");
  t.after(() => {
    if (home === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = home;
  });
  const runs = runsWith(t, async () => 0);
  const { stopped, create } = apiWith([box({ id: "other" })]);
  for (const input of [{}, { box_id: "b1", cwd: folder }]) {
    assert.match((await boxStop(runs, input, cfg, create)).summary, /Nothing was stopped/);
  }
  execFileSync("git", ["init", "-q"], { cwd: folder });
  assert.equal((await boxStop(runs, { cwd: folder }, cfg, create)).summary, "This worktree has no box.");
  assert.deepEqual(stopped, []);
  assert.deepEqual((await boxStop(runs, { box_id: "other" }, cfg, create)).data, { stopped: ["other"] });
  assert.deepEqual(stopped, ["other"]);
  const outside = await boxStop(runs, { cwd: os.tmpdir() }, cfg, create);
  assert.deepEqual([outside.isError, outside.data.stopped], [true, []]);
});

test("box_stop by folder leaves dedicated browsers alone and reports ordinary boxes that failed to stop", async (t) => {
  const home = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(folder, "home");
  t.after(() => {
    if (home === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = home;
  });
  execFileSync("git", ["init", "-q"], { cwd: folder });
  const keys = [await boxKey(folder, "linux"), await boxKey(folder, "nvidia")];
  const boxes = [
    box({ id: "one", workspace_key: keys[0] }),
    box({ id: "other" }),
    box({ id: "browser", label: "browser · shop", workspace_key: "private-browser-key" }),
    box({ id: "two", workspace_key: keys[1], machine: "nvidia" }),
  ];
  const runs = runsWith(t, async () => 0);
  const { stopped, create } = apiWith(boxes);
  const both = await boxStop(runs, { cwd: folder }, cfg, create);
  assert.deepEqual([both.isError ?? false, both.data, stopped], [false, { stopped: ["one", "two"] }, ["one", "two"]]);
  const failing = { list: async () => boxes, stop: async (id: string) => (id === "one" ? Promise.reject(new BoxApiError("Lost the connection", { status: 0 })) : box({ id })) } as unknown as BoxApi;
  const partly = await boxStop(runs, { cwd: folder }, cfg, () => failing);
  assert.deepEqual([partly.isError, partly.data.stopped, partly.data.not_stopped], [true, ["two"], ["one"]]);
  assert.equal(partly.summary, "Did not stop box one: Lost the connection. Asked to stop: box two. Any command in it ends with it.");
});

test("box_stop leaves a box alone while another run goes there, and names the run", async (t) => {
  const home = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(folder, "home");
  let endEveryRun = () => {};
  const everyRunEnds = new Promise<void>((resolve) => (endEveryRun = resolve));
  t.after(() => {
    endEveryRun();
    if (home === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = home;
  });
  execFileSync("git", ["init", "-q"], { cwd: folder });
  const { stopped, create } = apiWith([
    box({ id: "linux", workspace_key: await boxKey(folder, "linux") }),
    box({ id: "card", workspace_key: await boxKey(folder, "nvidia"), machine: "nvidia" }),
    box({ id: "elsewhere" }),
  ]);
  const runs = runsWith(t, async (deps, options) => {
    const [boxId, state] = options.command!.split(" ");
    Object.assign(deps.progress, { boxId, started: state !== "waits", resumable: state === "lost" });
    if (state !== "ends" && state !== "lost") await everyRunEnds;
    return 0;
  });
  const start = async (command: string) => String((await boxRun(runs, { cwd: folder, command, wait_s: /ends|lost/.test(command) ? 5 : 0 }, cfg)).data.run_id);
  await start("linux ends");
  await start("elsewhere runs");
  const other = await start("linux runs");

  for (const [target, left] of [[{ cwd: folder }, ["linux", "card"]], [{ box_id: "linux" }, ["linux"]]] as const) {
    const refused = await boxStop(runs, target, cfg, create);
    assert.equal(refused.isError, true);
    assert.equal(
      refused.summary.replace(/\d+s\)/, "0s)"),
      `Nothing was stopped: 1 run is still going there: ${other} (linux runs, 0s). It can belong to another agent or session. Stop your own by run_id, or pass force: true when it is yours.`,
    );
    assert.deepEqual([(refused.data.error as { code: string }).code, refused.data.stopped, refused.data.not_stopped], ["runs_going", [], left]);
    assert.deepEqual((refused.data.runs as { run_id: string; status: string }[]).map((run) => [run.run_id, run.status]), [[other, "running"]]);
  }
  assert.deepEqual(stopped, []);
  assert.deepEqual((await boxStop(runs, { box_id: "card" }, cfg, create)).data, { stopped: ["card"] });
  assert.deepEqual((await boxStop(runs, { cwd: folder, force: true }, cfg, create)).data, { stopped: ["linux", "card"] });

  const lost = await start("card lost");
  const kept = await boxStop(runs, { box_id: "card" }, cfg, create);
  assert.match(kept.summary, /^Nothing was stopped: 1 run is still going there: run-\w+ \(card lost, \d+s, connection lost\)\. /);
  assert.deepEqual((kept.data.runs as { run_id: string; status: string }[]).map((run) => [run.run_id, run.status]), [[lost, "unknown"]]);
  await boxStop(runs, { run_id: lost }, cfg, create);
  assert.deepEqual((await boxStop(runs, { box_id: "card" }, cfg, create)).data, { stopped: ["card"] });

  for (let i = 0; i < 5; i += 1) await start("linux waits");
  const many = await boxStop(runs, { box_id: "linux" }, cfg, create);
  assert.match(many.summary, /^Nothing was stopped: 6 runs are still going there: .* and 1 more\. They can belong to .* when all of them are yours\.$/);
  for (const run of runs.list()) if (run.progress.boxId === "linux") runs.stop(run);
  assert.deepEqual((await boxStop(runs, { box_id: "linux" }, cfg, create)).data, { stopped: ["linux"] });
});

test("box_list shows the account's boxes and this server's runs", async (t) => {
  const runs = runsWith(t, async (deps) => {
    inBox(deps, 2);
    return 2;
  });
  await boxRun(runs, { cwd: folder, command: "npm test", wait_s: 5 }, cfg);
  const listed = await boxList(runs, cfg, apiWith([box({ size: 4 })]).create);
  assert.equal(listed.summary, "1 box on this account. This MCP server started 1 run, 0 still going.");
  assert.deepEqual(listed.data.boxes, [{ box_id: "b1", label: "shop", state: "running", waiting_for: null, vcpus: 8, machine: "linux", requested_at: "2026-12-23T10:55:00Z" }]);
  const withUse = await boxList(runs, cfg, apiWith([box({ surge_minutes: 6, billing_hold: "balance" }), box({ surge_minutes: 0, billing_hold: null })]).create);
  assert.deepEqual((withUse.data.boxes as Partial<Box>[]).map((listedBox) => [listedBox.surge_minutes, listedBox.billing_hold]), [[6, "balance"], [0, null]]);
  const [row] = listed.data.runs as Array<Record<string, unknown>>;
  assert.deepEqual([row!.status, row!.exit_code, row!.box_id, row!.command], ["finished", 2, "box1", "npm test"]);
  const refused = await boxList(runs, cfg, () => ({ list: async () => Promise.reject(new BoxApiError("no", { status: 403, code: "boxes_not_available" })) }) as unknown as BoxApi);
  assert.deepEqual([refused.isError, refused.summary], [true, "Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing."]);
});

test("box_list shows every live run and the 20 that ended last, and box_wait still answers for the others", async (t) => {
  const runs = runsWith(t, async (deps, options) => {
    inBox(deps, null);
    if (options.command === "live") await new Promise<void>((resolve) => deps.signals.on("SIGTERM", () => resolve()));
    inBox(deps, 0);
    return 0;
  });
  const start = async (command: string) => String((await boxRun(runs, { cwd: folder, command, wait_s: command === "live" ? 0 : 5 }, cfg)).data.run_id);
  const live = await start("live");
  const ended: string[] = [];
  for (let i = 0; i < 60; i += 1) ended.push(await start("npm test"));
  const listed = await boxList(runs, cfg, apiWith([]).create);
  assert.equal(listed.summary, "0 boxes on this account. This MCP server started 61 runs, 1 still going.");
  assert.deepEqual((listed.data.runs as { run_id: string }[]).map((run) => run.run_id), [live, ...ended.slice(40)]);
  assert.equal(listed.data.runs_not_shown, 40);
  assert.equal((await boxWait(runs, { run_id: ended[0]! })).data.exit_code, 0);
});

test("only waiting and listing are marked read-only", () => {
  const tools = boxTools(new BoxRuns());
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [["box_run", false], ["box_wait", true], ["box_list", true], ["box_stop", false]]);
  for (const tool of tools.filter((t) => t.name === "box_run" || t.name === "box_stop")) {
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.idempotentHint, false);
  }
});
