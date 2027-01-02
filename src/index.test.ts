import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment,StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode,McpError } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe,test,type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MCP_SERVER_ICONS } from "./brand-icons.js";
import { configureStdioClientHeader } from "./index.js";
import { MCP_ALL_TOOL_NAMES, MCP_SCAN_TOOL_NAMES, MCP_SERVER_VERSION, MCP_TOOL_NAMES } from "./server.js";

const STDIO_CONNECT_TIMEOUT_MS = 20_000;
const STDIO_REQUEST_TIMEOUT_MS = 10_000;
const BOX_REQUEST_TIMEOUT_MS = 30_000;
const STDIO_TRANSPORT_CLOSE_MS = 4_000;
const STDIO_TEST_HEADROOM_MS = 5_000;

function stdioTestTimeout(requests: number): number {
  return STDIO_CONNECT_TIMEOUT_MS + requests * STDIO_REQUEST_TIMEOUT_MS + STDIO_TRANSPORT_CLOSE_MS + STDIO_TEST_HEADROOM_MS;
}

function structuredData(result: Record<string, unknown>): Record<string, unknown> {
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as Record<string, unknown>;
}

async function connectStdioClient(
  apiUrl: string,
  opts?: { extraArgs?: string[]; extraEnv?: Record<string, string> },
): Promise<Client> {
  const tsxCli = path.join(
    path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")),
    "dist/cli.mjs",
  );
  const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, entry, ...(opts?.extraArgs ?? [])],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...getDefaultEnvironment(),
      MERGESTORM_API_KEY: "msk_test_stdio_smoke",
      MERGESTORM_API_URL: apiUrl,
      MERGESTORM_MCP_USAGE: "0",
      ...(opts?.extraEnv ?? {}),
    },
  });
  const client = new Client({ name: "mergestorm-mcp-test", version: "0.0.0" });
  await client.connect(transport, { timeout: STDIO_CONNECT_TIMEOUT_MS });
  return client;
}

describe("stdio", { concurrency: false }, () => {
  test("one activity per tool result even for two HTTP reads, independent of reporting failures", { timeout: stdioTestTimeout(4) }, async (t) => {
    const reports: Record<string, unknown>[] = [];
    const reads: string[] = [];
    let finish!: () => void;
    const observed = new Promise<void>(resolve => { finish = resolve; });
    const server = createServer(async (request, response) => {
      if (request.url === "/api/analytics/mcp-usage") {
        assert.equal(request.headers.authorization, "Bearer msk_test_stdio_smoke");
        assert.equal(request.headers["x-mergestorm-chat-id"], undefined);
        let body = "";
        for await (const chunk of request) body += chunk;
        reports.push(JSON.parse(body));
        response.writeHead(503).end();
        if (reports.length === 3) finish();
        return;
      }
      reads.push(request.url!);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/queue") ? { entries: [] } : { stacks: [{ id: "private-stack", layers: [] }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address() as AddressInfo;
    const client = await connectStdioClient(`http://127.0.0.1:${address.port}`, { extraEnv: { MERGESTORM_MCP_USAGE: "1" } });
    t.after(() => client.close());
    await client.listTools();
    for (let i = 0; i < 2; i += 1) {
      const result = await client.callTool({ name: "stack_wait", arguments: { stack_id: "private-stack", timeout_s: 0 } });
      assert.notEqual(result.isError, true);
    }
    const failed = await client.callTool({ name: "settings_set", arguments: {} });
    assert.equal(failed.isError, true);
    await observed;
    assert.equal(reads.length, 4);
    assert.equal(new Set(reports.map(report => report.invocationId)).size, 3);
    assert.deepEqual(reports.map(report => [report.tool, report.outcome]).sort(), [
      ["settings_set", "error"], ["stack_wait", "ok"], ["stack_wait", "ok"],
    ]);
    for (const report of reports) {
      assert.deepEqual(Object.keys(report).sort(), ["client", "durationMs", "invocationId", "outcome", "tool"]);
      assert.equal(report.client, "other");
      assert.ok(Number.isInteger(report.durationMs));
      assert.ok(!JSON.stringify(report).includes("private-stack"));
    }
  });

  test("stdio initialize lists tools with read-only and write annotations", { timeout: stdioTestTimeout(4) }, async (t) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      assert.equal(request.method, "GET");
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/queue") ? { entries: [] } : { stacks: [{ id: "stack-1", layers: [] }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = await connectStdioClient(`http://127.0.0.1:${address.port}`);
    try {
      const serverInfo = client.getServerVersion();
      assert.equal(serverInfo?.title, "Mergestorm");
      assert.deepEqual(serverInfo?.icons, MCP_SERVER_ICONS);
      assert.match(client.getInstructions() ?? "", /mergestorm-loop: dismiss/);
      assert.match(client.getInstructions() ?? "", /smallest correct patch/);
      assert.match(client.getInstructions() ?? "", /Never merge or rebase onto mg-park-\*/);
      assert.match(client.getInstructions() ?? "", /mg-stack-<n>/);
      assert.match(client.getInstructions() ?? "", /Never retarget a stack PR's GitHub base/);
      assert.match(client.getInstructions() ?? "", /in_progress with busy\[\] or actAfter "agents_idle" means Vortex or Cyclone is working on that PR: wait/);
      assert.match(client.getInstructions() ?? "", /mergestorm:\/\/docs\/stack-watch/);
      const resources = await client.listResources(undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.deepEqual(
        resources.resources.map((resource) => resource.uri).sort(),
        ["mergestorm://docs/pr-loop", "mergestorm://docs/stack-bases", "mergestorm://docs/stack-watch"],
      );
      const listed = await client.listTools(undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.deepEqual(
        listed.tools.map((tool) => tool.name).sort(),
        [...MCP_TOOL_NAMES].sort(),
      );
      assert.equal(listed.tools.length, 40);
      for (const name of ["box_run", "browser_open"]) {
        const description = listed.tools.find(tool => tool.name === name)?.description ?? "";
        assert.match(description, /NVIDIA access is restricted/);
        assert.match(description, /2 Surge minutes per billed minute \(20 held initially\)\. Full uses 4 \(40 held initially\)/);
        assert.match(description, /Queue time is free/);
      }
      const browser = listed.tools.find(tool => tool.name === "browser_open")?.description ?? "";
      assert.match(browser, /uploads the Git worktree at cwd for both folders and URLs/);
      assert.match(browser, /Time with a browser open counts.*browser_close/);
      for (const tool of listed.tools) assert.equal(tool.annotations?.title, tool.title, tool.name);
      const annotations = Object.fromEntries(listed.tools.map((tool) => {
        const { title: _title, ...hints } = tool.annotations ?? {};
        return [tool.name, hints];
      }));
      for (const name of [
        "whoami", "credits", "review_list", "review_wait", "review_wait_pr", "review_dismiss_preview", "stack_list",
        "stack_status", "stack_wait", "queue_status", "settings_get", "stack_publish_status", "repo_settings_get", "cyclone_job", "issue_review_wait", "box_wait", "box_list", "browser_snapshot", "browser_queue",
      ]) {
        assert.deepEqual(annotations[name], { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, name);
      }
      assert.deepEqual(annotations.review_submit, {
        readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
      });
      assert.deepEqual(annotations.stack_adopt, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
      for (const name of ["cyclone_start", "stack_restack", "box_run", "box_stop", "browser_open", "browser_act"]) {
        assert.deepEqual(annotations[name], { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, name);
      }
      assert.deepEqual(annotations.review_start_pr, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
      assert.deepEqual(annotations.surge_setup, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      for (const name of ["stack_set", "stack_recover", "queue_cancel", "review_dismiss", "stack_publish", "review_stop_pr", "stack_enqueue", "browser_close"]) {
        assert.deepEqual(annotations[name], { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }, name);
      }
      assert.deepEqual(annotations.settings_set, {
        readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
      });
      const surgeSetup = listed.tools.find((tool) => tool.name === "surge_setup");
      assert.match(surgeSetup?.description ?? "", /wants an alternative to GitHub-hosted runners/);
      assert.match(surgeSetup?.description ?? "", /a job can take longer than on GitHub[^.]*\. Without minutes the jobs keep running on GitHub-hosted runners/);
      for (const tool of listed.tools) {
        assert.doesNotMatch(tool.description ?? "", /This tool is read-only/, tool.name);
      }
      const reviewWait = listed.tools.find((tool) => tool.name === "review_wait");
      assert.match(reviewWait?.description ?? "", /^Read a local review job by job_id/);
      assert.equal((reviewWait?.inputSchema.properties?.timeout_s as { minimum?: number }).minimum, 0);
      const reviewWaitPr = listed.tools.find((tool) => tool.name === "review_wait_pr");
      assert.match(reviewWaitPr?.description ?? "", /Vortex pass/);
      assert.match(reviewWaitPr?.description ?? "", /after_pass only for a newer pass on the same head/);
      assert.match(reviewWaitPr?.description ?? "", /0 reads once, returns not_found if absent/);
      assert.equal((reviewWaitPr?.inputSchema.properties?.timeout_s as { minimum?: number }).minimum, 0);
      const stackAdopt = listed.tools.find((tool) => tool.name === "stack_adopt");
      assert.ok(stackAdopt);
      assert.deepEqual(stackAdopt.inputSchema.required, ["owner", "repo", "pr_number"]);
      assert.deepEqual(
        Object.keys(stackAdopt.inputSchema.properties ?? {}).sort(),
        ["auto_fix_ci", "auto_land", "auto_patch", "auto_resolve_conflicts", "auto_review", "owner", "pr_number", "repo", "team"],
      );
      const stackSet = listed.tools.find((tool) => tool.name === "stack_set");
      assert.ok(stackSet);
      assert.deepEqual(stackSet.inputSchema.required, ["stack_id"]);
      assert.deepEqual(
        Object.keys(stackSet.inputSchema.properties ?? {}).sort(),
        ["auto_fix_ci", "auto_land", "auto_patch", "auto_resolve_conflicts", "auto_review", "stack_id", "team"],
      );
      const stackWait = listed.tools.find((tool) => tool.name === "stack_wait");
      assert.ok(stackWait);
      assert.match(stackWait.description ?? "", /waiting or in_progress \(busy\[\]\/actAfter\/landGatePending\)/);
      assert.match(stackWait.description ?? "", /timeout_s: 1-45/);
      assert.match(stackWait.description ?? "", /call again with watch\.next\.args \(same cursor\)/);
      assert.match(stackWait.description ?? "", /watch\.done true means stop/);
      assert.match(stackWait.description ?? "", /failed means no snapshot was read/);
      assert.deepEqual(stackWait.inputSchema.required, ["stack_id"]);
      assert.deepEqual(Object.keys(stackWait.inputSchema.properties ?? {}).sort(),
        ["after_finished_at", "bounce_id", "ci_failure_seen", "ci_pending_seen", "enrolled_head_sha", "queue_stalled_seen", "stack_id", "team", "timeout_s"]);
      const timeout = stackWait.inputSchema.properties?.timeout_s as { default: number; maximum: number };
      assert.equal(timeout.default, 45);
      assert.equal(timeout.maximum, 45);
      const result = await client.callTool({ name: "stack_wait", arguments: {
        stack_id: "stack-1", timeout_s: 0, enrolled_head_sha: null, after_finished_at: null,
      } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.notEqual(result.isError, true);
      const data = result.structuredContent as Record<string, unknown>;
      assert.equal(data.schema, "mergestorm.stack_watch/v1");
      assert.equal(data.status, "waiting");
      assert.deepEqual(data.busy, []);
      assert.equal(data.assessment, "available");
      assert.deepEqual(data.issues, []);
      assert.deepEqual(requests, ["/api/v1/stacks/enrich?stackId=stack-1", "/api/v1/stacks/queue?stackId=stack-1"]);
      assert.deepEqual(data.cursor, {
        stackId: "stack-1", enrolledHeadSha: null, afterFinishedAt: null,
      });
      const invalid = await client.callTool({ name: "stack_wait", arguments: { stack_id: "stack-1", timeout_s: 301 } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.equal(invalid.isError, true);
      const queueStatus = listed.tools.find((tool) => tool.name === "queue_status");
      assert.ok(queueStatus);
      assert.deepEqual(queueStatus.annotations, { title: "Get merge queue status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      assert.deepEqual(queueStatus.inputSchema.required, undefined);
      assert.equal(
        (queueStatus.inputSchema.properties?.stack_id as { type?: string } | undefined)?.type,
        "string",
      );
    } finally {
      await client.close();
    }
  });

  test("stdio --tools=all enables every tool group with its annotations", { timeout: stdioTestTimeout(1) }, async () => {
    const allClient = await connectStdioClient("http://127.0.0.1:1", { extraArgs: ["--tools=all"] });
    try {
      const listed = await allClient.listTools(undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.deepEqual(
        listed.tools.map((tool) => tool.name).sort(),
        [...MCP_ALL_TOOL_NAMES].sort(),
      );
      assert.equal(listed.tools.length, 49);
      const annotations = Object.fromEntries(listed.tools.map((tool) => {
        const { title: _title, ...hints } = tool.annotations ?? {};
        return [tool.name, hints];
      }));
      for (const name of ["list_memories", "search_memory", "get_memory_mode", "web_search", "read_web_page"]) {
        assert.deepEqual(annotations[name], { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, name);
      }
      assert.deepEqual(annotations.remember, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
      for (const name of ["update_memory", "forget_memory", "set_memory_mode"]) {
        assert.deepEqual(annotations[name], { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }, name);
      }
    } finally {
      await allClient.close();
    }
  });

  test("stdio MERGESTORM_MCP_TOOLS enables only the groups it names", { timeout: stdioTestTimeout(1) }, async () => {
    const webClient = await connectStdioClient("http://127.0.0.1:1", { extraEnv: { MERGESTORM_MCP_TOOLS: "web" } });
    try {
      const names = new Set((await webClient.listTools(undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS })).tools.map((tool) => tool.name));
      assert.ok(names.has("web_search"));
      assert.ok(names.has("read_web_page"));
      assert.ok(!names.has("remember"));
    } finally {
      await webClient.close();
    }
  });

  test("stdio lists the scan tools only when their group is asked for by name", { timeout: stdioTestTimeout(1) }, async () => {
    const scanClient = await connectStdioClient("http://127.0.0.1:1", { extraArgs: ["--tools=scan"] });
    try {
      const { tools } = await scanClient.listTools(undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [...MCP_TOOL_NAMES, ...MCP_SCAN_TOOL_NAMES].sort());
      const hints = Object.fromEntries(tools.map((tool) => [tool.name, [tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint, tool.annotations?.idempotentHint]]));
      assert.deepEqual([hints["repo_scan_start"], hints["repo_scan_wait"]], [[false, false, true], [true, false, true]]);
    } finally {
      await scanClient.close();
    }
  });

  test("stdio without an opt-in lists only the default tools, with a chat id set", { timeout: stdioTestTimeout(1) }, async () => {
    const chatEnvClient = await connectStdioClient("http://127.0.0.1:1", {
      extraEnv: { MERGESTORM_CHAT_ID: "6a1f0000-0000-4000-8000-000000000001" },
    });
    try {
      const listed = await chatEnvClient.listTools(undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.deepEqual(
        listed.tools.map((tool) => tool.name).sort(),
        [...MCP_TOOL_NAMES].sort(),
      );
      assert.equal(listed.tools.length, 40);
    } finally {
      await chatEnvClient.close();
    }
  });

  test("stdio results preserve nulls and errors for structured and text-only clients", { timeout: stdioTestTimeout(5) }, async (t) => {
    const requests: Array<{ method: string; url: string; body: unknown; client: string | undefined }> = [];
    const server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request) text += chunk;
      const rawClient = request.headers["x-mergestorm-client"];
      requests.push({
        method: request.method!,
        url: request.url!,
        body: text ? JSON.parse(text) : null,
        client: typeof rawClient === "string" ? rawClient : undefined,
      });
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/api/v1/me") {
        response.end(JSON.stringify({ key: { prefix: "msk_test", name: null }, plan_key: null, plan_label_key: null, usage: null }));
      } else if (request.url === "/api/v1/stacks/stack-1") {
        response.end(JSON.stringify({ autoReviewOverride: null, autoPatchOverride: null }));
      } else if (request.url === "/api/v1/settings") {
        response.writeHead(429, { "Retry-After": "9" });
        response.end(JSON.stringify({ error: "rate_limited", retry_after_seconds: 9 }));
      } else {
        response.writeHead(500);
        response.end(JSON.stringify({ error: "unexpected_test_route" }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = await connectStdioClient(`http://127.0.0.1:${address.port}`);
    try {
      const identity = await client.callTool({ name: "whoami", arguments: {} }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.notEqual(identity.isError, true);
      const data = structuredData(identity);
      for (const key of ["key_name", "plan_key", "plan_label_key", "usage"]) assert.equal(data[key], null, key);

      const cleared = await client.callTool({ name: "stack_set", arguments: {
        stack_id: "stack-1", auto_review: null, auto_patch: null,
      } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.notEqual(cleared.isError, true);
      assert.equal(structuredData(cleared).auto_review, null);
      assert.equal(structuredData(cleared).auto_patch, null);
      assert.deepEqual(structuredData(cleared).result, { autoReviewOverride: null, autoPatchOverride: null });

      const invalid = await client.callTool({ name: "stack_set", arguments: { stack_id: "stack-1" } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.equal(invalid.isError, true);
      assert.equal((structuredData(invalid).error as { code: string }).code, "invalid_input");
      const usage = await client.callTool({ name: "settings_set", arguments: {} }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.equal(usage.isError, true);
      assert.equal((structuredData(usage).error as { code: string; exit_code: number }).code, "usage");
      assert.equal((structuredData(usage).error as { exit_code: number }).exit_code, 2);

      const limited = await client.callTool({ name: "settings_set", arguments: { auto_review_enabled: false } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.equal(limited.isError, true);
      assert.deepEqual(structuredData(limited).error, {
        code: "rate_limited",
        message: "Rate limited. Wait for a running review or mergestorm jobs. Retry after 9s.",
        exit_code: 7,
        retry_after_seconds: 9,
      });
      for (const result of [identity, cleared, invalid, usage, limited]) {
        const content = result.content as Array<{ type: string; text: string }>;
        assert.equal(content.length, 2);
        assert.equal(content[0]!.type, "text");
        assert.deepEqual(JSON.parse(content[1]!.text), result.structuredContent);
      }
      const expectedClient = `mergestorm-mcp/${MCP_SERVER_VERSION}`;
      assert.deepEqual(requests, [
        { method: "GET", url: "/api/v1/me", body: null, client: expectedClient },
        { method: "GET", url: "/api/v1/teams", body: null, client: expectedClient },
        { method: "PATCH", url: "/api/v1/stacks/stack-1", body: { autoReviewOverride: null, autoPatchOverride: null }, client: expectedClient },
        { method: "PATCH", url: "/api/v1/settings", body: { auto_review_enabled: false }, client: expectedClient },
      ]);
    } finally {
      await client.close();
    }
  });

  test("stdio cancellation aborts an active stack wait and resumes with its saved cursor", { timeout: stdioTestTimeout(3) }, async (t) => {
    const requests: string[] = [];
    let observeWait!: () => void;
    const waiting = new Promise<void>(resolve => { observeWait = resolve; });
    let observeAbort!: () => void;
    const aborted = new Promise<void>(resolve => { observeAbort = resolve; });
    const server = createServer((request, response) => {
      assert.equal(request.method, "GET");
      requests.push(request.url!);
      if (request.url!.includes("&wait=")) {
        response.on("close", observeAbort);
        observeWait();
        return;
      }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(request.url!.includes("/queue")
        ? { entries: [], fingerprint: "queue-1" }
        : { stacks: [{ id: "stack-1", layers: [] }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = await connectStdioClient(`http://127.0.0.1:${address.port}`);
    try {
      const snapshot = await client.callTool({ name: "stack_wait", arguments: {
        stack_id: "stack-1", timeout_s: 0, enrolled_head_sha: null, after_finished_at: null, bounce_id: null,
      } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      const saved = structuredData(snapshot);
      const next = (saved.watch as { next: { args: Record<string, unknown> } }).next.args;
      assert.deepEqual(saved.cursor, {
        stackId: "stack-1", enrolledHeadSha: null, afterFinishedAt: null, bounceId: null,
      });
      const controller = new AbortController();
      const pending = client.callTool({ name: "stack_wait", arguments: { ...next, timeout_s: 45 } }, undefined, { signal: controller.signal, timeout: STDIO_REQUEST_TIMEOUT_MS });
      const rejected = assert.rejects(pending, (err: unknown) => {
        assert.ok(err instanceof McpError);
        assert.equal(err.code, ErrorCode.RequestTimeout);
        assert.match(err.message, /AbortError/);
        return true;
      });
      await waiting;
      controller.abort();
      await rejected;
      await aborted;

      const resumed = await client.callTool({ name: "stack_wait", arguments: { ...next, timeout_s: 0 } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
      assert.notEqual(resumed.isError, true);
      assert.equal(structuredData(resumed).status, "waiting");
      assert.deepEqual(structuredData(resumed).cursor, saved.cursor);
      const content = resumed.content as Array<{ type: string; text: string }>;
      assert.deepEqual(JSON.parse(content[1]!.text), resumed.structuredContent);
      assert.equal((structuredData(resumed).watch as { done: boolean }).done, false);
      assert.deepEqual(requests.slice(-2), [
        "/api/v1/stacks/enrich?stackId=stack-1", "/api/v1/stacks/queue?stackId=stack-1",
      ]);
      assert.equal(requests.filter(url => url.includes("&wait=")).length, 1);
    } finally {
      await client.close();
    }
  });
});

type FakeRun = { child: ChildProcess; output: Buffer; code: number | null; signal: string | null; changed: EventEmitter };

async function startFakeBoxServer(t: TestContext) {
  const runs = new Map<string, FakeRun>();
  const signals: string[] = [];
  const stopped = new EventEmitter();
  const box = { id: "box1", workspace_key: "k", label: "l", size: 2, state: "running", waiting_for: null, requested_at: "2026-12-23T00:00:00Z", end_reason: null };
  const frame = (type: number, data: Buffer) => {
    const header = Buffer.alloc(5);
    header.writeUInt8(type, 0);
    header.writeUInt32BE(data.length, 1);
    return Buffer.concat([header, data]);
  };
  const startRun = (id: string, command: string) => {
    const child = spawn("sh", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const run: FakeRun = { child, output: Buffer.alloc(0), code: null, signal: null, changed: new EventEmitter() };
    for (const [stream, type] of [[child.stdout!, 1], [child.stderr!, 2]] as const) {
      stream.on("data", (chunk: Buffer) => {
        run.output = Buffer.concat([run.output, frame(type, chunk)]);
        run.changed.emit("change");
      });
    }
    child.on("close", (code, signal) => {
      Object.assign(run, { code, signal });
      run.changed.emit("change");
    });
    runs.set(id, run);
  };
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const url = new URL(request.url!, "http://box");
    const route = `${request.method} ${url.pathname.replace("/api/v1/boxes", "")}`;
    const json = (value: unknown) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(value));
    if (route === "POST " || route === "GET /box1") return void json({ box });
    if (route === "GET ") return void json({ boxes: [box] });
    if (route === "GET /box1/http/state") return void json({ snapshots: [], runs: [...runs.keys()] });
    if (route === "POST /box1/http/sync") return void json({});
    if (route === "POST /box1/http/runs") {
      const input = JSON.parse(Buffer.concat(parts).toString()) as { operation_id: string; command: string };
      startRun(input.operation_id, input.command);
      return void json({ run: { id: input.operation_id, state: "running" } });
    }
    const run = runs.get(url.pathname.split("/")[7]!)!;
    if (route.endsWith("/stop")) {
      const { signal } = JSON.parse(Buffer.concat(parts).toString()) as { signal: NodeJS.Signals };
      signals.push(signal);
      process.kill(-run.child.pid!, signal);
      json({ run: {} });
      return void stopped.emit(signal);
    }
    const since = Number(url.searchParams.get("since"));
    if (run.output.length <= since && run.code === null && run.signal === null) await once(run.changed, "change");
    const output = run.output.subarray(since);
    const ended = run.code !== null || run.signal !== null;
    const status = { state: ended ? "exited" : "running", exit_code: run.code, signal: run.signal, next: since + output.length };
    response.end(Buffer.concat([output, frame(0, Buffer.from(JSON.stringify(status)))]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const run of runs.values()) if (run.code === null && run.signal === null) process.kill(-run.child.pid!, "SIGKILL");
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, signals, stopped };
}

describe("boxes over stdio", { concurrency: false }, () => {
  test("an agent starts a command, waits for it, stops another, and leaves none running", { timeout: stdioTestTimeout(16) }, async (t) => {
    const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mcp-stdio-box-")));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: folder });
    git("init", "-q");
    git("commit", "-qm", "first", "--allow-empty");
    const boxServer = await startFakeBoxServer(t);
    const client = await connectStdioClient(boxServer.url, { extraEnv: { MERGESTORM_SANDBOX_ROOT: folder, MERGESTORM_HOME: path.join(folder, ".mergestorm") } });
    const call = async (name: string, args: Record<string, unknown>) =>
      structuredData(await client.callTool({ name, arguments: args }, undefined, { timeout: BOX_REQUEST_TIMEOUT_MS }));
    const ending = async (run_id: unknown) => {
      for (;;) {
        const seen = await call("box_wait", { run_id, wait_s: 1 });
        if (!["starting", "running"].includes(String(seen.status))) return seen;
      }
    };
    const running = async (command: string) => {
      const { run_id } = await call("box_run", { cwd: folder, command });
      while (!String((await call("box_wait", { run_id, wait_s: 0 })).output).includes("ready")) await setTimeout(20);
      return run_id;
    };
    try {
      const started = await call("box_run", { cwd: folder, command: "echo out; echo err >&2; exit 7" });
      assert.equal(started.exit_code, null);
      const ended = await ending(started.run_id);
      assert.deepEqual([ended.status, ended.command_ran, ended.exit_code, ended.box_id, ended.cwd], ["finished", true, 7, "box1", folder]);
      assert.deepEqual(String(ended.output).trim().split("\n").sort(), ["err", "out"]);

      const toStop = await running("echo ready; exec sleep 60");
      await call("box_stop", { run_id: toStop });
      const stoppedRun = await ending(toStop);
      assert.deepEqual([stoppedRun.status, stoppedRun.exit_code], ["finished", 143]);
      assert.equal(((await call("box_list", {})).runs as unknown[]).length, 2);

      await running("trap '' TERM; echo ready; while :; do sleep 0.1; done");
      const killed = once(boxServer.stopped, "SIGKILL");
      await client.close();
      await killed;
    } finally {
      await client.close();
    }
  });
});

test("the stdio server starts git with the working folder left out of the Windows program search", { timeout: stdioTestTimeout(1), skip: process.platform === "win32" }, async (t) => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mcp-stdio-git-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const [repo, bin, log] = ["repo", "bin", "log"].map((name) => path.join(base, name));
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  execFileSync(realGit, ["init", "-q", repo]);
  mkdirSync(bin);
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$NoDefaultCurrentDirectoryInExePath $*" >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const client = await connectStdioClient("http://127.0.0.1:1", {
    extraEnv: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, MERGESTORM_SANDBOX_ROOT: repo, MERGESTORM_HOME: path.join(base, "home") },
  });
  try {
    await client.callTool({ name: "stack_publish", arguments: { cwd: repo } }, undefined, { timeout: STDIO_REQUEST_TIMEOUT_MS });
  } finally {
    await client.close();
  }
  const starts = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(starts.filter((line) => !line.startsWith("1 ")), []);
});

describe("build-output", { concurrency: false }, () => {
  const execFileAsync = promisify(execFile);
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const distEntry = path.join(packageRoot, "dist/index.js");
  const shebang = "#!/usr/bin/env node";

  test("built executable has one shebang and valid syntax", async () => {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    await execFileAsync(npm, ["run", "build"], { cwd: packageRoot });

    const source = await readFile(distEntry, "utf8");
    const lines = source.split(/\r?\n/);
    assert.equal(lines[0], shebang);
    assert.notEqual(lines[1], shebang);
    assert.equal(source.match(/^#!\/usr\/bin\/env node$/gm)?.length, 1);

    await execFileAsync(process.execPath, ["--check", distEntry]);
  });

  test("configureStdioClientHeader falls back to fetch header injection when setDefaultClientHeader is absent", async () => {
    const calls: Headers[] = [];
    const target: { fetch: typeof globalThis.fetch } = {
      fetch: async (_input, init) => {
        calls.push(new Headers(init?.headers));
        return new Response(null, { status: 200 });
      },
    };
    configureStdioClientHeader("mergestorm-mcp/0.2.39", {}, target);

    await target.fetch("https://api.example.test/api/v1/me", {
      headers: { Authorization: "Bearer msk_test" },
    });
    assert.equal(calls[0]?.get("x-mergestorm-client"), "mergestorm-mcp/0.2.39");

    await target.fetch("https://api.example.test/api/v1/me", {
      headers: { Authorization: "Bearer msk_test", "X-Mergestorm-Client": "mergestorm-cli/0.3.74" },
    });
    assert.equal(calls[1]?.get("x-mergestorm-client"), "mergestorm-cli/0.3.74");

    await target.fetch("https://public.example.test/status");
    assert.equal(calls[2]?.get("x-mergestorm-client"), null);
  });
});
