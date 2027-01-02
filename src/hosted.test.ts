import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  MCP_ALL_HOSTED_TOOL_NAMES,
  MCP_HOSTED_SERVER_INSTRUCTIONS,
  MCP_HOSTED_TOOL_NAMES,
  MCP_SCAN_TOOL_NAMES,
  MCP_SERVER_INSTRUCTIONS,
  MCP_SERVER_VERSION,
  MCP_TOOLS_HEADER,
  handleHostedMcpRequest,
  resolveHostedToolGroups,
  type McpPrivateToolGroup,
} from "./hosted.js";
import { MCP_TOOL_NAMES, MCP_WORKSPACE_TOOL_NAMES } from "./server.js";

const CALLER_KEY = "msk_live_caller_aaaaaaaaaaaaaaaaaaaa";
const ENV_KEY = "msk_live_process_env_bbbbbbbbbbbbbbbb";

async function fakeApi(t: { after: (fn: () => Promise<void> | void) => void }) {
  const seen: { url: string; authorization: string | undefined; client: string | undefined }[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    const rawClient = request.headers["x-mergestorm-client"];
    seen.push({
      url: request.url!,
      authorization: request.headers.authorization,
      client: typeof rawClient === "string" ? rawClient : undefined,
    });
    response.setHeader("Content-Type", "application/json");
    if (request.headers.authorization !== `Bearer ${CALLER_KEY}`) {
      response.statusCode = 401;
      response.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (request.url === "/api/v1/me") {
      response.end(JSON.stringify({ key: { prefix: "msk_live_call", name: "Breeze chat" }, plan_key: "pro" }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function inProcessClient(apiBase: string, apiKey: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL("https://mcp.test/api/v1/mcp"), {
    fetch: async (input, init) => handleHostedMcpRequest(new Request(input, init), { apiKey, apiBase }),
  });
  const client = new Client({ name: "hosted-test", version: "0.0.0" });
  return client.connect(transport).then(() => client);
}

test("hosted whoami answers as the calling key, never the process MERGESTORM_API_KEY", async (t) => {
  const api = await fakeApi(t);
  const savedKey = process.env.MERGESTORM_API_KEY;
  const savedUrl = process.env.MERGESTORM_API_URL;
  process.env.MERGESTORM_API_KEY = ENV_KEY;
  process.env.MERGESTORM_API_URL = "http://127.0.0.1:1";
  t.after(() => {
    if (savedKey === undefined) delete process.env.MERGESTORM_API_KEY;
    else process.env.MERGESTORM_API_KEY = savedKey;
    if (savedUrl === undefined) delete process.env.MERGESTORM_API_URL;
    else process.env.MERGESTORM_API_URL = savedUrl;
  });
  const client = await inProcessClient(api.base, CALLER_KEY);
  t.after(() => client.close());

  const result = await client.callTool({ name: "whoami", arguments: {} });
  assert.notEqual(result.isError, true);
  const data = result.structuredContent as Record<string, unknown>;
  assert.equal(data.key_prefix, "msk_live_call");
  assert.equal(data.api_base, null);
  assert.equal(data.config_path, null);
  assert.deepEqual(api.seen, ["/api/v1/me", "/api/v1/teams"].map((url) => ({
    url,
    authorization: `Bearer ${CALLER_KEY}`,
    client: `mergestorm-mcp-hosted/${MCP_SERVER_VERSION}`,
  })));
});

test("hosted endpoint lists every tool except the ones that read the local workspace", async (t) => {
  const api = await fakeApi(t);
  const client = await inProcessClient(api.base, CALLER_KEY);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [...MCP_HOSTED_TOOL_NAMES].sort());
  for (const name of MCP_WORKSPACE_TOOL_NAMES) assert.ok(!names.includes(name), name);
  assert.equal(MCP_HOSTED_TOOL_NAMES.length, MCP_TOOL_NAMES.length - MCP_WORKSPACE_TOOL_NAMES.length);
  const issue = tools.find((tool) => tool.name === "issue_create");
  assert.ok(issue);
  assert.ok(!("cwd" in (issue.inputSchema.properties ?? {})));
  assert.deepEqual([...(issue.inputSchema.required ?? [])].sort(), ["owner", "repo", "title"]);
  assert.equal(tools.find((tool) => tool.name === "stack_status")?.annotations?.readOnlyHint, true);
  const hints = (name: string) => {
    const annotations = tools.find((tool) => tool.name === name)?.annotations;
    return [annotations?.readOnlyHint, annotations?.destructiveHint, annotations?.idempotentHint];
  };
  assert.deepEqual([hints("review_dismiss"), hints("review_dismiss_preview")], [[false, true, true], [true, false, true]]);
});

test("hosted whoami with a key the API refuses returns the auth error, not another account", async (t) => {
  const api = await fakeApi(t);
  const client = await inProcessClient(api.base, "msk_live_wrong_cccccccccccccccccccc");
  t.after(() => client.close());
  const result = await client.callTool({ name: "whoami", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as { error: { code?: string } }).error.code, "auth_invalid");
});

test("hosted endpoint refuses GET because it keeps no session stream", async () => {
  const response = await handleHostedMcpRequest(new Request("https://mcp.test/api/v1/mcp", { method: "GET" }), {
    apiKey: CALLER_KEY,
    apiBase: "http://127.0.0.1:1",
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
});

test("hosted endpoint sends instructions for an agent with no checkout and no mg", async (t) => {
  const api = await fakeApi(t);
  const client = await inProcessClient(api.base, CALLER_KEY);
  t.after(() => client.close());
  const instructions = client.getInstructions();
  assert.equal(instructions, MCP_HOSTED_SERVER_INSTRUCTIONS);
  assert.notEqual(instructions, MCP_SERVER_INSTRUCTIONS);
  for (const kept of [
    /A stack is done only when watch\.done is true \(landed, or the human takes it back\)/,
    /Layer PRs merge into mg-stack-<n>, not the land target; only watch\.done with reason landed confirms landing/,
    /While watch\.done is false, call stack_wait with watch\.next\.args/,
    /attention names a layer needing action/,
    /in_progress with busy\[\], actAfter "agents_idle", or landGatePending means wait/,
    /Never retarget Mergestorm-owned bases \(mg-stack-<n>, mg-park-\*\)/,
    /Dismiss with review_dismiss only findings verified wrong or not actionable at the live head, or ones the author, the repository owner or someone with write access \(unless the account limits comment requests to its owner\) has said they decline/,
    /Leave Decision required \/ human-decision findings open/,
    /mergestorm-loop: dismiss/,
    /mergestorm:\/\/docs\/stack-watch/,
  ]) assert.match(instructions ?? "", kept);
  for (const dropped of [/\bmg\b(?!-)/, /MS-WATCH/, /background/, /checkout/, /patch/, /push/]) assert.doesNotMatch(instructions ?? "", dropped);
});

test("hosted tool descriptions are short, say what comes back, and carry no local-agent text", async (t) => {
  const api = await fakeApi(t);
  const client = await inProcessClient(api.base, CALLER_KEY);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.ok(!byName.has("review_wait"));
  for (const tool of tools) {
    assert.doesNotMatch(tool.description ?? "", /See server instructions|Do not pass 300|hosts drop long MCP calls|background watching|mg review|smallest correct patch/, tool.name);
  }
  for (const name of ["stack_wait", "stack_status", "review_dismiss"]) {
    assert.ok((byName.get(name)?.description ?? "").length <= 800, `${name}: ${byName.get(name)?.description?.length}`);
  }
  assert.match(byName.get("stack_wait")!.description!, /watch\.done true means stop/);
  assert.match(byName.get("review_dismiss")!.description!, /or ones the author, the repository owner or someone with write access \(unless the account limits comment requests to its owner\) declined \(keep as is\) or deferred \(fix later\)/);
  assert.match(byName.get("review_dismiss")!.description!, /For such a decision the reason quotes it; evidence_url \(their comment or a tracking issue\) is optional\./);
  assert.doesNotMatch(byName.get("review_dismiss")!.description!, /require/i);
  const timeout = (name: string) => (byName.get(name)!.inputSchema.properties as Record<string, { maximum?: number }>).timeout_s;
  assert.equal(timeout("stack_wait")?.maximum, 45);
  assert.equal(timeout("review_wait_pr")?.maximum, 45);
  assert.equal(timeout("cyclone_job")?.maximum, 45);
  assert.match(byName.get("cyclone_job")!.description!, /max 45s|45/);
  assert.doesNotMatch(byName.get("cyclone_job")!.description!, /100/);
  const invalid = await client.callTool({ name: "cyclone_job", arguments: { dispatch_id: "7b2e0000-0000-4000-8000-000000000002", timeout_s: 100 } });
  assert.equal(invalid.isError, true);
});

test("hosted endpoint supports opt-in memory and web tool groups via query, header, or chatId", async (t) => {
  const api = await fakeApi(t);
  const connectWith = async (url: string, headers?: Record<string, string>, chatId?: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (headers) {
          for (const [k, v] of Object.entries(headers)) request.headers.set(k, v);
        }
        return handleHostedMcpRequest(request, {
          apiKey: CALLER_KEY,
          apiBase: api.base,
          chatId,
          includeTools: resolveHostedToolGroups(request),
        });
      },
    });
    const client = new Client({ name: "hosted-opt-in", version: "0.0.0" });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  };

  const allByQuery = await connectWith("https://mcp.test/api/v1/mcp?tools=all");
  assert.deepEqual(
    (await allByQuery.listTools()).tools.map((tool) => tool.name).sort(),
    [...MCP_ALL_HOSTED_TOOL_NAMES].sort(),
  );

  const webByHeader = await connectWith("https://mcp.test/api/v1/mcp", { [MCP_TOOLS_HEADER]: "web" });
  const webNames = new Set((await webByHeader.listTools()).tools.map((tool) => tool.name));
  assert.ok(webNames.has("web_search"));
  assert.ok(webNames.has("read_web_page"));
  assert.ok(!webNames.has("remember"));

  const breezeChat = await connectWith("https://mcp.test/api/v1/mcp", undefined, "6a1f0000-0000-4000-8000-000000000001");
  assert.deepEqual(
    (await breezeChat.listTools()).tools.map((tool) => tool.name).sort(),
    [...MCP_ALL_HOSTED_TOOL_NAMES].sort(),
  );
});

test("a hosted caller gets the private scan group from the server only, never by asking for it", async (t) => {
  const api = await fakeApi(t);
  const scansWith = async (url: string, privateTools?: readonly McpPrivateToolGroup[]) => {
    const client = new Client({ name: "hosted-scan", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      fetch: async (input, init) => handleHostedMcpRequest(new Request(input, init), { apiKey: CALLER_KEY, apiBase: api.base, ...(privateTools ? { privateTools } : {}) }),
    }));
    t.after(() => client.close());
    return (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith("repo_scan"));
  };
  for (const query of ["", "?tools=all", "?tools=scan"]) {
    assert.deepEqual(await scansWith(`https://mcp.test/api/v1/mcp${query}`), [], query);
    assert.deepEqual(await scansWith(`https://mcp.test/api/v1/mcp${query}`, ["scan"]), [...MCP_SCAN_TOOL_NAMES], query);
  }
  assert.deepEqual(MCP_ALL_HOSTED_TOOL_NAMES.filter((name) => name.startsWith("repo_scan")), []);
});

test("hosted attention tool result guides a client without MCP resource support", async (t) => {
  const headSha = "a".repeat(40);
  const stackServer = createServer((request: IncomingMessage, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url?.includes("/queue")) {
      response.end(JSON.stringify({ entries: [] }));
      return;
    }
    response.end(JSON.stringify({
      stacks: [{
        id: "stack-1",
        owner: "acme",
        repo: "widgets",
        trunkBranch: "main",
        landTarget: "main",
        archivedAt: null,
        layers: [{
          branch: "feat/fix",
          parentBranch: "main",
          prNumber: 42,
          position: 0,
          state: "clean",
          openedAt: null,
          mergedAt: null,
          closedAt: null,
          additions: 10,
          deletions: 2,
          openAdditions: 10,
          openDeletions: 2,
          title: "Fix",
          htmlUrl: "https://github.com/acme/widgets/pull/42",
          ciStatus: "failure",
          reviewStatus: "approved",
          vortexStatus: "all_clear",
          cycloneStatus: null,
          checks: { total: 1, success: 0, pending: 0, failure: 1, failingName: "unit-tests" },
          conflictDetail: null,
          lastRestackedSha: null,
          mergeable: true,
          mergeableState: "clean",
          headSha,
          mergeableHeadSha: headSha,
        }],
      }],
    }));
  });
  await new Promise<void>((resolve) => stackServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => stackServer.close(() => resolve())));
  const apiBase = `http://127.0.0.1:${(stackServer.address() as AddressInfo).port}`;

  const client = await inProcessClient(apiBase, CALLER_KEY);
  t.after(() => client.close());

  const result = await client.callTool({ name: "stack_wait", arguments: { stack_id: "stack-1", timeout_s: 0 } });
  assert.notEqual(result.isError, true);
  const data = result.structuredContent as {
    status: string;
    repair: { kind: string; next_action: string };
    watch: { done: boolean; message: string };
  };
  assert.equal(data.status, "attention");
  assert.equal(data.repair.kind, "ci_failure");
  assert.match(data.repair.next_action, /cyclone_start.*fix_ci.*unit-tests.*#42.*cyclone_job/);
  assert.equal(data.watch.done, false);
  assert.match(data.watch.message, /After the blocker is handled, call stack_wait/);
  const text = (result.content as { type: string; text: string }[])[0]!.text;
  assert.match(text, /Next: Call cyclone_start with task "fix_ci"/);
  for (const local of [/git /, /push/, /\bmg\b/]) assert.doesNotMatch(text, local);
});
