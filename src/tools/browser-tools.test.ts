import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  BoxApiError, BrowserCleanupError, describeBrowserQueue,
  type BrowserClient, type BrowserConnection, type BrowserFrame, type BrowserOptions, type BrowserQueueStatus,
} from "mergestorm/client";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import { z } from "zod";
import { createMergestormMcpServer } from "../server.js";
import { BrowserSessions, browserActSchema, browserOpenSchema, browserTools } from "./browser-tools.js";

const cfg = { apiKey: "msk_live_test", apiBase: "http://127.0.0.1:1", ignoreEnv: true };
let cwd: string;

beforeEach((context) => {
  const previous = process.env.MERGESTORM_SANDBOX_ROOT;
  cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "remote-browser-tools-")));
  process.env.MERGESTORM_SANDBOX_ROOT = cwd;
  (context as TestContext).after(() => {
    if (previous === undefined) delete process.env.MERGESTORM_SANDBOX_ROOT;
    else process.env.MERGESTORM_SANDBOX_ROOT = previous;
    rmSync(cwd, { force: true, recursive: true });
  });
});

const frame: BrowserFrame = {
  image: "aW1hZ2U=", mimeType: "image/png", title: "Title", text: "Play",
  width: 800, height: 600, renderer: "Mesa", errors: [], url: "https://example.test/",
};

function connection(fields: Partial<BrowserConnection> = {}): BrowserConnection {
  return {
    frame, snapshot: "abc", boxId: randomUUID(), close: async () => {},
    capture: async () => ({ ...frame, text: "Current" }),
    ...fields,
  };
}

function withSessions(t: TestContext, open: BrowserClient["open"], idleMs?: number): BrowserSessions {
  const sessions = new BrowserSessions(cfg, { open }, idleMs);
  t.after(() => sessions.close());
  return sessions;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("only relative previews and credential-free web addresses inside the sandbox launch", async t => {
  const seen: BrowserOptions[] = [];
  const sessions = withSessions(t, async input => { seen.push(input); return connection(); });
  for (const target of [
    {}, { folder: "dist", url: frame.url }, { folder: "/etc" }, { folder: "build/../repo" },
    { folder: ".Git" }, { folder: "C:\\dist" }, { url: "file:///example" }, { url: "https://user:pwd@example.test/" },
  ]) {
    assert.equal((await sessions.open({ cwd, ...target })).isError, true);
  }
  await assert.rejects(sessions.open({ cwd: path.dirname(cwd), folder: "dist" }), /sandbox root/);
  const input = { cwd, folder: "dist", size: "nvidia" as const, setup: false as const, command: "npm run build", width: 800, height: 600 };
  const opened = await sessions.open({ ...input, wait_s: 5 });
  assert.equal(opened.data.status, "ready");
  await sessions.open({ cwd, url: frame.url });
  assert.deepEqual(seen, [input, { cwd, url: frame.url }]);
});

test("schemas bound the viewport, wait budget and input vocabulary", () => {
  const open = z.object(browserOpenSchema);
  const act = z.object(browserActSchema);
  const browser_id = randomUUID();
  for (const invalid of [{ width: 2561 }, { height: 0 }, { wait_s: 46 }, { size: "auto" }, { setup: true }]) {
    assert.equal(open.safeParse({ cwd, folder: "dist", ...invalid }).success, false);
  }
  for (const actions of [
    [], [{ type: "eval", source: "location.href" }], [{ type: "click", x: -1, y: 0 }],
    [{ type: "wheel", deltaX: 0.5, deltaY: 1 }], [{ type: "mouseDown", button: "back" }],
    [{ type: "text", text: "x".repeat(2001) }], Array(65).fill({ type: "press", key: "w" }),
    [{ type: "wait", ms: 5001 }, { type: "wait", ms: 5000 }],
  ]) {
    assert.equal(act.safeParse({ browser_id, actions }).success, false);
  }
  const actions = [{ type: "keyDown", key: "KeyW" }, { type: "wait", ms: 10_000 }, { type: "keyUp", key: "KeyW" }];
  assert.equal(act.safeParse({ browser_id, actions, operation_id: "drive-01" }).success, true);
  assert.equal(act.safeParse({ browser_id, actions, operation_id: "bad id" }).success, false);
});

test("each opening has its own connection and only its owning server can address it", async t => {
  const stopped: string[] = [];
  const open = async () => {
    const boxId = randomUUID();
    return connection({ boxId, close: async () => { stopped.push(boxId); } });
  };
  const own = withSessions(t, open);
  const other = withSessions(t, open);
  const [a, b] = await Promise.all([own.open({ cwd, folder: "dist" }), own.open({ cwd, folder: "dist" })]);
  const id = String(a.data.browser_id);
  assert.notEqual(id, b.data.browser_id);
  assert.notEqual(a.data.box_id, b.data.box_id);
  assert.equal((await other.snapshot(id, 0)).isError, true);
  assert.equal((await other.capture(id, [{ type: "press", key: "W" }])).isError, true);
  await other.stop(id);
  assert.equal(stopped.length, 0);
  await Promise.all([own.stop(id), own.stop(id)]);
  assert.deepEqual(stopped, [a.data.box_id]);
  assert.equal((await own.snapshot(id, 0)).isError, true);
  assert.equal((await own.snapshot(String(b.data.browser_id), 0)).data.text, "Current");
  await own.close();
  assert.deepEqual(stopped, [a.data.box_id, b.data.box_id]);
});

test("NVIDIA sessions on the same host expose separate handles and release only their own browser", async t => {
  const stopped: string[] = [];
  const open: BrowserClient["open"] = async ({ folder }) => {
    assert.ok(folder);
    const preview = { ...frame, renderer: "NVIDIA", title: folder };
    return connection({
      boxId: "shared-host", shared: true, frame: preview,
      capture: async () => preview, close: async () => { stopped.push(folder); },
    });
  };
  const a = withSessions(t, open);
  const b = withSessions(t, open);
  const first = await a.open({ cwd, size: "nvidia", folder: "build-a" });
  const second = await b.open({ cwd, size: "nvidia", folder: "build-b" });
  const firstId = String(first.data.browser_id);
  const secondId = String(second.data.browser_id);
  assert.notEqual(firstId, secondId);
  assert.equal((await a.snapshot(secondId, 0)).isError, true);
  await a.stop(secondId);
  assert.deepEqual(stopped, []);
  await a.stop(firstId);
  assert.deepEqual(stopped, ["build-a"]);
  const current = await b.snapshot(secondId, 0);
  assert.equal(current.data.title, "build-b");
  const acted = await b.capture(secondId, [{ type: "press", key: "w" }]);
  for (const result of [first, second, current, acted]) {
    assert.equal(result.data.status, "ready");
    assert.equal(result.data.shared, true);
    assert.equal("box_id" in result.data, false);
    assert.doesNotMatch(JSON.stringify(result), /shared-host/);
  }
  await b.stop(secondId);
  assert.deepEqual(stopped, ["build-a", "build-b"]);
});

test("the read-only queue reports API failures without trying to open a browser", async t => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "access_denied", message: "Access denied" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sessions = new BrowserSessions({ ...cfg, apiBase: `http://127.0.0.1:${address.port}` });
  t.after(() => sessions.close());
  const result = await sessions.queue();
  assert.equal(result.isError, true);
  assert.deepEqual(result.data.error, { code: "access_denied", message: result.summary });
  assert.deepEqual(requests, ["GET /api/v1/boxes/browser-queue"]);
});

test("NVIDIA launch progress wakes pending snapshots through reservation", { timeout: 2000 }, async t => {
  const opening = deferred<BrowserConnection>();
  const queue: BrowserQueueStatus = {
    position: 2, waiting: 2, connected_hosts: 1, starting_hosts: 1, capacity: 3, available: 0, max_capacity: 6, reason: "turn",
  };
  let report!: Parameters<BrowserClient["open"]>[2];
  const sessions = withSessions(t, async (_input, signal, say) => {
    signal.addEventListener("abort", () => opening.resolve(connection({ shared: true })));
    report = say;
    say(describeBrowserQueue(queue), queue);
    return opening.promise;
  });
  const pending = await sessions.open({ cwd, folder: "dist", size: "nvidia", wait_s: 30 });
  const id = String(pending.data.browser_id);
  assert.equal(pending.data.status, "starting");
  assert.deepEqual(pending.data.queue, queue);
  assert.match(pending.summary, /Position 2 of 2/);
  assert.deepEqual(pending.data.next_args, { browser_id: id, wait_s: 30 });
  const atHead: BrowserQueueStatus = { ...queue, position: 1, waiting: 1, reason: "provider_capacity" };
  const advance = sessions.snapshot(id, 30);
  report(describeBrowserQueue(queue), { ...queue });
  await new Promise<void>(resolve => setImmediate(resolve));
  report(describeBrowserQueue(atHead), atHead);
  const poll = await advance;
  assert.deepEqual(poll.data.queue, atHead);
  assert.equal(poll.data.progress, describeBrowserQueue(atHead));
  assert.match(poll.summary, /Position 1 of 1/);
  const reservation = sessions.snapshot(id, 30);
  report("Opening the browser");
  const reserved = await reservation;
  assert.equal("queue" in reserved.data, false);
  assert.equal(reserved.data.progress, "Opening the browser");
  opening.resolve(connection({ shared: true }));
  const ready = await sessions.snapshot(id, 5);
  assert.equal(ready.data.status, "ready");
  assert.equal("queue" in ready.data, false);
});

test("polling a slow launch returns progress, then the first frame and a new snapshot", async t => {
  const opening = deferred<BrowserConnection>();
  const sessions = withSessions(t, async (_input, _signal, say) => {
    say("waiting for capacity");
    return opening.promise;
  });
  const result = await sessions.open({ cwd, folder: "dist", wait_s: 0 });
  const id = String(result.data.browser_id);
  assert.equal(result.data.progress, "waiting for capacity");
  assert.equal("queue" in result.data, false);
  assert.deepEqual(result.data.next_args, { browser_id: id, wait_s: 30 });
  assert.equal((await sessions.capture(id, [{ type: "press", key: "W" }])).isError, true);
  const poll = sessions.snapshot(id, 5);
  opening.resolve(connection());
  assert.equal((await poll).data.text, "Play");
  assert.equal((await sessions.snapshot(id, 0)).data.text, "Current");
});

test("the server closes late arrivals when the owner disconnects while opening", async t => {
  const opening = deferred<BrowserConnection>();
  let closed = 0;
  const sessions = withSessions(t, async (_input, signal) => {
    signal.addEventListener("abort", () => opening.resolve(connection({ close: async () => { closed++; } })));
    return opening.promise;
  });
  const pending = await sessions.open({ cwd, folder: "dist", wait_s: 0 });
  assert.equal(pending.data.status, "starting");
  await sessions.close();
  assert.equal(closed, 1);
  assert.equal((await sessions.open({ cwd, folder: "dist" })).isError, true);
});

test("cancelling browser_open aborts and releases a pending acquisition", async t => {
  const cancel = new AbortController();
  let cancelled = false;
  const sessions = withSessions(t, async (_input, signal) => {
    cancel.abort();
    return new Promise<BrowserConnection>((_resolve, reject) => {
      signal.addEventListener("abort", () => { cancelled = true; reject(signal.reason); });
    });
  });
  const result = await sessions.open({ cwd, folder: "dist" }, cancel.signal);
  assert.equal(result.isError, true);
  assert.equal(cancelled, true);
});

test("a cancelled open returns a retryable result if the connection fails to close", async t => {
  const cancel = new AbortController();
  let attempts = 0;
  const sessions = withSessions(t, async () => {
    cancel.abort();
    return connection({ close: async () => { if (++attempts === 1) throw new Error("Offline"); } });
  });
  const result = await sessions.open({ cwd, folder: "dist" }, cancel.signal);
  assert.equal(result.isError, true);
  assert.match(result.summary, /Retry browser_close/);
  assert.equal((await sessions.stop(String(result.data.browser_id))).data.status, "closed");
  assert.equal(attempts, 2);
});

test("polling a failed open preserves the handle until cleanup succeeds", async t => {
  let attempts = 0;
  const sessions = withSessions(t, async () => {
    throw new BrowserCleanupError("Build failed", "box1", async () => {
      if (++attempts === 1) throw new Error("Offline");
    });
  });
  const result = await sessions.open({ cwd, folder: "dist" });
  const id = String(result.data.browser_id);
  assert.equal(result.data.box_id, "box1");
  assert.equal((await sessions.snapshot(id, 0)).data.box_id, "box1");
  assert.equal((await sessions.stop(id)).isError, true);
  assert.equal((await sessions.stop(id)).data.status, "closed");
  await sessions.stop(id);
  assert.equal(attempts, 2);
});

test("closing a pending browser reports a failed cleanup with the recovery instructions", async t => {
  const sessions = withSessions(t, async (_input, signal) => new Promise<BrowserConnection>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new BrowserCleanupError("Launch failed", "box1", async () => {
      throw new Error("Offline");
    })));
  }));
  const result = await sessions.open({ cwd, folder: "dist", wait_s: 0 });
  const closed = await sessions.stop(String(result.data.browser_id));
  assert.equal(closed.isError, true);
  assert.match(closed.summary, /box_stop with box_id box1/);
});

test("failed NVIDIA cleanup can be retried by browser handle without exposing a shared host", async t => {
  let attempts = 0;
  const sessions = withSessions(t, async () => {
    throw new BrowserCleanupError("Launch failed", "shared-host", async () => {
      if (++attempts === 1) throw new Error("Offline");
    }, true);
  });
  const failed = await sessions.open({ cwd, size: "nvidia", url: frame.url });
  const id = String(failed.data.browser_id);
  for (const result of [failed, await sessions.snapshot(id, 0), await sessions.stop(id)]) {
    assert.equal(result.isError, true);
    assert.match(result.summary, /browser_close/);
    assert.doesNotMatch(JSON.stringify(result), /box_stop|box_id|shared-host/);
  }
  assert.equal((await sessions.stop(id)).data.status, "closed");
  assert.equal(attempts, 2);
});

test("disconnect never recommends stopping a shared host after both close attempts fail", async t => {
  const messages: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { messages.push(args.join(" ")); });
  let attempts = 0;
  const sessions = new BrowserSessions(cfg, { open: async () => connection({
    boxId: "shared-host", shared: true, close: async () => { attempts++; throw new Error("Offline"); },
  }) });
  await sessions.open({ cwd, size: "nvidia", url: frame.url });
  await sessions.close();
  assert.equal(attempts, 2);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /could not confirm browser shutdown/);
  assert.doesNotMatch(messages[0]!, /box_stop|shared-host/);
});

test("opening failures retain the machine refusal code and never launch a fallback", async t => {
  let calls = 0;
  const sessions = withSessions(t, async () => {
    calls++;
    throw new BoxApiError("Daily GPU allowance exhausted.", { status: 403, code: "gpu_daily_limit" });
  });
  const result = await sessions.open({ cwd, folder: "dist", size: "nvidia" });
  assert.equal(calls, 1);
  assert.equal(result.isError, true);
  assert.deepEqual(result.data.error, { code: "gpu_daily_limit", message: "Daily GPU allowance exhausted." });
});

test("only one batch is in flight and a lost reply never causes automatic replay", async t => {
  const inFlight = deferred<void>();
  const seen: string[] = [];
  const sessions = withSessions(t, async () => connection({
    capture: async (actions, operation) => {
      if (!actions.length) return { ...frame, lastOperationId: seen.at(-1) };
      seen.push(operation);
      await inFlight.promise;
      throw new Error("Reply lost");
    },
  }));
  const id = String((await sessions.open({ cwd, folder: "dist" })).data.browser_id);
  const running = sessions.capture(id, [{ type: "press", key: "KeyW" }], "drive-01");
  assert.equal((await sessions.capture(id, [{ type: "press", key: "KeyS" }])).isError, true);
  inFlight.resolve();
  const result = await running;
  assert.match(result.summary, /browser_snapshot/);
  assert.equal(result.data.operation_id, "drive-01");
  assert.equal((await sessions.snapshot(id, 0)).data.last_operation_id, "drive-01");
  assert.deepEqual(seen, ["drive-01"]);
});

test("a failed close remains retryable while the browser rejects further input", async t => {
  let stops = 0;
  const sessions = withSessions(t, async () => connection({
    close: async () => { if (++stops === 1) throw new Error("link unavailable"); },
  }));
  const id = String((await sessions.open({ cwd, folder: "dist" })).data.browser_id);
  assert.equal((await sessions.stop(id)).isError, true);
  assert.equal((await sessions.snapshot(id, 0)).isError, true);
  assert.equal((await sessions.stop(id)).data.status, "closed");
  await sessions.stop(id);
  assert.equal(stops, 2);
});

test("disconnect retries failed stops without closing successful sessions twice", async t => {
  const attempts = [0, 0];
  let next = 0;
  const sessions = withSessions(t, async () => {
    const index = next++;
    return connection({ close: async () => {
      attempts[index]++;
      if (index === 0 && attempts[index] === 1) throw new Error("Offline");
    } });
  });
  await sessions.open({ cwd, folder: "dist" });
  await sessions.open({ cwd, folder: "dist" });
  await Promise.all([sessions.close(), sessions.close()]);
  assert.deepEqual(attempts, [2, 1]);
});

test("idle browser cleanup closes only the expired handle", { timeout: 5000 }, async t => {
  const stopped = deferred<void>();
  const sessions = withSessions(t, async () => connection({ close: async () => stopped.resolve() }), 25);
  const id = String((await sessions.open({ cwd, folder: "dist" })).data.browser_id);
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  await stopped.promise;
  assert.equal((await sessions.snapshot(id, 0)).isError, true);
});

test("MCP delivers a single inline screenshot without echoing image data in the JSON", async t => {
  let stopped = 0;
  const sessions = withSessions(t, async () => connection({
    capture: async (actions, id) => {
      assert.deepEqual(actions, [{ type: "click", x: 15, y: 30 }]);
      return { ...frame, lastOperationId: id, errors: ["page issue"] };
    },
    close: async () => { stopped++; },
  }));
  const server = createMergestormMcpServer({ config: cfg, browsers: sessions });
  const client = new Client({ name: "browser-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.filter(tool => tool.name.startsWith("browser_")).map(tool => tool.name).sort(),
      browserTools(sessions).map(tool => tool.name).sort());
    const opened = await client.callTool({ name: "browser_open", arguments: { cwd, folder: "dist" } });
    const id = String((opened.structuredContent as Record<string, unknown>).browser_id);
    const acted = await client.callTool({ name: "browser_act", arguments: {
      browser_id: id, actions: [{ type: "click", x: 15, y: 30 }], operation_id: "click-001",
    } });
    for (const result of [opened, acted]) {
      assert.equal(result.isError, undefined);
      assert.ok(Array.isArray(result.content));
      assert.deepEqual(result.content.filter(block => block.type === "image"), [{ type: "image", mimeType: "image/png", data: frame.image }]);
      assert.doesNotMatch(JSON.stringify(result.structuredContent), /aW1hZ2U=/);
      assert.equal((result.structuredContent as Record<string, unknown>).muted, true);
    }
    assert.deepEqual((acted.structuredContent as Record<string, unknown>).errors, ["page issue"]);
    assert.equal((acted.structuredContent as Record<string, unknown>).operation_id, "click-001");
  } finally {
    await client.close();
    await server.close();
  }
  assert.equal(stopped, 1);
});

test("a terminated browser releases its dedicated box and retires its handle", async t => {
  let stopped = 0;
  const sessions = withSessions(t, async () => connection({
    capture: async () => { throw new BoxApiError("Session expired.", { status: 410, code: "browser_closed" }); },
    close: async () => { stopped++; },
  }));
  const id = String((await sessions.open({ cwd, folder: "dist" })).data.browser_id);
  const result = await sessions.snapshot(id, 0);
  assert.equal(result.isError, true);
  assert.equal(result.data.status, "closed");
  assert.equal(stopped, 1);
  assert.equal((await sessions.capture(id, [{ type: "press", key: "x" }])).isError, true);
});
