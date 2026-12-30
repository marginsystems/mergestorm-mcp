import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import { BoxApiError, boxKey, runOnBox, type Box, type BoxApi, type RunOptions } from "mergestorm/client";
import { z } from "zod";
import { BoxRuns } from "./box-runs.js";
import { boxList, boxRun, boxRunSchema, boxStop, boxTools, boxWait } from "./box-tools.js";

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

test("box_run keeps a full queue on the same cancellable run handle", async (t) => {
  const home = process.env.MERGESTORM_HOME;
  process.env.MERGESTORM_HOME = path.join(folder, "home");
  t.after(() => {
    if (home === undefined) delete process.env.MERGESTORM_HOME;
    else process.env.MERGESTORM_HOME = home;
  });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder });
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "first");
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
    return 75;
  }), { cwd: folder, command: "x", fetch: ["dist/**"], wait_s: 5 }, cfg);
  assert.equal(files.data.exit_code, 0);
  assert.match(files.summary, /exited with 0\. Not every file to fetch came back, see notes\./);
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
    assert.equal((missing.data.error as { code: string }).code, "run_not_found");
  }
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

test("box_list shows the account's boxes and this server's runs", async (t) => {
  const runs = runsWith(t, async (deps) => {
    inBox(deps, 2);
    return 2;
  });
  await boxRun(runs, { cwd: folder, command: "npm test", wait_s: 5 }, cfg);
  const listed = await boxList(runs, cfg, apiWith([box({ size: 4 })]).create);
  assert.equal(listed.summary, "1 box on this account. This MCP server started 1 run, 0 still going.");
  assert.deepEqual(listed.data.boxes, [{ box_id: "b1", label: "shop", state: "running", waiting_for: null, vcpus: 8, machine: "linux", requested_at: "2026-12-23T10:55:00Z" }]);
  const [row] = listed.data.runs as Array<Record<string, unknown>>;
  assert.deepEqual([row!.status, row!.exit_code, row!.box_id, row!.command], ["finished", 2, "box1", "npm test"]);
  const refused = await boxList(runs, cfg, () => ({ list: async () => Promise.reject(new BoxApiError("no", { status: 403, code: "boxes_not_available" })) }) as unknown as BoxApi);
  assert.deepEqual([refused.isError, refused.summary], [true, "Mergestorm Cloud requires an active paid plan, a paid-plan trial or a minute pack, and the account owner's key. Packs start at $5 with no subscription on https://mergestorm.ai/billing."]);
});

test("only waiting and listing are marked read-only", () => {
  const tools = boxTools(new BoxRuns());
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [["box_run", false], ["box_wait", true], ["box_list", true], ["box_stop", false]]);
  for (const tool of tools.filter((t) => t.name === "box_run" || t.name === "box_stop")) {
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.idempotentHint, false);
  }
});
