import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMergestormMcpServer, MCP_PERSONAL_TOOL_NAMES, MCP_SCAN_TOOL_NAMES, type MergestormMcpServerOptions } from "../server.js";

const KEY = "msk_live_team_member_aaaaaaaaaaaa";
const RED = "11111111-1111-4111-8111-111111111111";
const BLUE = "22222222-2222-4222-8222-222222222222";
const TWIN = "33333333-3333-4333-8333-333333333333";
const OTHER_TWIN = "44444444-4444-4444-8444-444444444444";
const TEAMS = [
  { id: RED, name: "Red", role: "member" },
  { id: BLUE, name: "Blue", role: "admin" },
  { id: TWIN, name: "Twin", role: "member" },
  { id: OTHER_TWIN, name: "twin", role: "member" },
];

type Seen = { method: string; url: string; team: string | null };
type Answer = { status?: number; workspace?: string | null; body: unknown };
type Route = (seen: Seen) => Answer | undefined;
type Data = Record<string, unknown>;

const headerOf = (request: IncomingMessage, name: string) => {
  const value = request.headers[name];
  return typeof value === "string" ? value : null;
};

async function teamApi(t: TestContext, route: Route = () => undefined) {
  const seen: Seen[] = [];
  const answer = (one: Seen): Answer => {
    if (one.url === "/api/v1/teams") return { workspace: null, body: { teams: TEAMS } };
    const routed = route(one);
    if (routed) return routed;
    if (one.url === "/api/v1/me") {
      return {
        body: {
          key: { prefix: "msk_live_team", name: null },
          plan_key: "pro",
          usage: { standard: { used: one.team === RED ? 10 : one.team === BLUE ? 20 : 1, limit: 100, remaining: null } },
        },
      };
    }
    if (one.url.startsWith("/api/v1/stacks/queue")) return { body: { entries: [] } };
    if (one.url.startsWith("/api/v1/stacks")) return { body: { stacks: [] } };
    return { status: 404, body: { error: "not_found" } };
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const one = { method: request.method ?? "", url: request.url ?? "", team: headerOf(request, "x-mergestorm-team-id") };
    seen.push(one);
    const { status = 200, workspace = one.team ?? "personal", body } = answer(one);
    response.writeHead(status, { "Content-Type": "application/json", ...(workspace ? { "x-mergestorm-workspace": workspace } : {}) });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, apiBase };
}

async function connect(t: TestContext, apiBase: string, options: MergestormMcpServerOptions = {}): Promise<Client> {
  const server = createMergestormMcpServer({ config: { apiKey: KEY, apiBase, ignoreEnv: true }, ...options });
  const client = new Client({ name: "team-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Data = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  const data = result.structuredContent as Data;
  assert.deepEqual(JSON.parse(content[1]!.text), data);
  return { failed: result.isError === true, text: content[0]!.text, data };
}

const errorOf = (data: Data) => data.error as Data;

for (const hosted of [false, true]) {
  test(`every ${hosted ? "hosted" : "local"} tool either takes a team or stays on the person's own account`, async (t) => {
    const { apiBase } = await teamApi(t);
    const client = await connect(t, apiBase, { hosted, includeTools: "all", privateTools: ["scan"] });
    const { tools } = await client.listTools();
    const descriptions = new Set<unknown>();
    for (const tool of tools) {
      const team = tool.inputSchema.properties?.team as Data | undefined;
      assert.equal(team === undefined, MCP_PERSONAL_TOOL_NAMES.includes(tool.name), tool.name);
      assert.ok(!tool.inputSchema.required?.includes("team"), tool.name);
      if (team) descriptions.add(team.description);
    }
    assert.equal(descriptions.size, 1);
    for (const name of MCP_SCAN_TOOL_NAMES) assert.ok(tools.some((tool) => tool.name === name), name);
  });
}

test("a Breeze chat is not offered a team, and its tools never ask for the teams", async (t) => {
  const { apiBase, seen } = await teamApi(t, ({ url }) =>
    url.startsWith("/api/v1/settings/repos") ? { body: { repos: [{ owner: "acme", repo: "shop" }] } } : undefined);
  const client = await connect(t, apiBase, { hosted: true, chatId: "6a1f0000-0000-4000-8000-000000000001" });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.filter((tool) => "team" in (tool.inputSchema.properties ?? {})), []);
  const me = await call(client, "whoami", { team: "Red" });
  assert.equal(me.failed, false);
  assert.equal("teams" in me.data, false);
  await call(client, "credits", { team: "Red" });
  await call(client, "repo_settings_get", { repo: "acme/shop" });
  assert.deepEqual(seen, [
    { method: "GET", url: "/api/v1/me", team: null },
    { method: "GET", url: "/api/v1/me", team: null },
    { method: "GET", url: "/api/v1/settings/repos", team: null },
  ]);
});

test("two hosted calls at once each stay in their own team", async (t) => {
  const { apiBase, seen } = await teamApi(t);
  const client = await connect(t, apiBase, { hosted: true });
  const [red, blue, own] = await Promise.all([
    call(client, "credits", { team: "Red" }),
    call(client, "credits", { team: BLUE }),
    call(client, "credits"),
  ]);
  const usedIn = ({ data }: { data: Data }) => ((data.usage as Data).standard as Data).used;
  assert.deepEqual([usedIn(red), usedIn(blue), usedIn(own)], [10, 20, 1]);
  assert.deepEqual(red.data.workspace, { type: "team", id: RED, name: "Red", role: "member" });
  assert.deepEqual(blue.data.workspace, { type: "team", id: BLUE, name: "Blue", role: "admin" });
  assert.deepEqual(own.data.workspace, { type: "personal", id: null, name: null, role: "owner" });
  assert.match(red.text, /Team: Red \(member\)/);
  assert.deepEqual(seen.filter(({ url }) => url === "/api/v1/me").map(({ team }) => team).sort(), [RED, BLUE, null].sort());
});

test("whoami shows the person, the team in use and the teams to choose from", async (t) => {
  const { apiBase } = await teamApi(t);
  const client = await connect(t, apiBase);
  const { data, text } = await call(client, "whoami", { team: "blue" });
  assert.equal(data.key_prefix, "msk_live_team");
  assert.deepEqual(data.teams, TEAMS);
  assert.equal((data.workspace as Data).id, BLUE);
  assert.match(text, /Teams: Red \(member\), Blue \(admin\)/);
});

for (const tool of ["review_list", "stack_list", "queue_status", "settings_get"]) {
  test(`${tool} says which account answered`, async (t) => {
    const { apiBase } = await teamApi(t, ({ url }) => {
      if (url.startsWith("/api/v1/reviews")) return { body: { reviews: [] } };
      if (url === "/api/v1/settings") return { body: { auto_review_enabled: true, ignored_bot_logins: [] } };
      return undefined;
    });
    const client = await connect(t, apiBase);
    const inRed = await call(client, tool, { team: "Red" });
    assert.equal(inRed.failed, false, inRed.text);
    assert.equal((inRed.data.workspace as Data).id, RED);
    const own = await call(client, tool);
    assert.equal((own.data.workspace as Data).type, "personal");
  });
}

test("an unknown and an ambiguous team name stop the call before it is sent", async (t) => {
  const { apiBase, seen } = await teamApi(t);
  const client = await connect(t, apiBase);
  const unknown = await call(client, "credits", { team: "Green" });
  assert.equal(unknown.failed, true);
  assert.equal(errorOf(unknown.data).code, "team_unknown");
  const ambiguous = await call(client, "credits", { team: "Twin" });
  assert.equal(errorOf(ambiguous.data).code, "team_ambiguous");
  assert.match(ambiguous.text, new RegExp(`${TWIN}, ${OTHER_TWIN}`));
  assert.ok(seen.every(({ url }) => url === "/api/v1/teams"));
});

test("a repository in two teams returns the teams and says to call again with one", async (t) => {
  const teams = [{ id: RED, name: "Red" }, { id: BLUE, name: "Blue" }];
  const { apiBase } = await teamApi(t, ({ url }) =>
    url.startsWith("/api/v1/settings?") ? { status: 409, workspace: null, body: { error: "team_choice_required", message: "Choose a team.", teams } } : undefined);
  const client = await connect(t, apiBase, { hosted: true });
  const { failed, text, data } = await call(client, "repo_settings_get", { repo: "acme/shop" });
  assert.equal(failed, true);
  assert.equal(errorOf(data).code, "team_choice_required");
  assert.deepEqual(errorOf(data).teams, teams);
  assert.match(text, /Red, Blue\. Call the tool again with team set to one of them/);
  assert.doesNotMatch(text, /--team/);
});

test("a team that needs a new sign-in keeps its code and its instructions", async (t) => {
  const message = "This team needs two-factor sign-in. Then reconnect Mergestorm in your MCP client.";
  const { apiBase } = await teamApi(t, ({ url }) =>
    url === "/api/v1/me" ? { status: 403, workspace: null, body: { error: "team_mfa_required", message } } : undefined);
  const client = await connect(t, apiBase, { hosted: true });
  const { failed, data } = await call(client, "credits", { team: "Red" });
  assert.equal(failed, true);
  assert.equal(errorOf(data).code, "team_mfa_required");
  assert.match(String(errorOf(data).message), /reconnect Mergestorm/);
});

test("repository settings are read in the account that has the repository", async (t) => {
  const { apiBase, seen } = await teamApi(t, ({ url, team }) => {
    if (url.startsWith("/api/v1/settings?")) return { workspace: RED, body: {} };
    if (url === "/api/v1/settings/repos") return { body: { repos: team === RED ? [{ owner: "acme", repo: "shop" }] : [] } };
    return undefined;
  });
  const client = await connect(t, apiBase);
  const { failed, text } = await call(client, "repo_settings_get", { repo: "acme/shop" });
  assert.equal(failed, false, text);
  assert.deepEqual(seen.filter(({ url }) => url !== "/api/v1/teams"), [
    { method: "GET", url: "/api/v1/settings?owner=acme&repo=shop", team: null },
    { method: "GET", url: "/api/v1/settings/repos", team: RED },
  ]);
});

for (const hosted of [false, true]) {
  test(`the next ${hosted ? "hosted" : "local"} stack wait stays in the team that was named`, async (t) => {
    const { apiBase, seen } = await teamApi(t, ({ url }) =>
      url.startsWith("/api/v1/stacks") && !url.includes("/queue") ? { body: { stacks: [{ id: "stack-1", layers: [] }] } } : undefined);
    const client = await connect(t, apiBase, { hosted });
    const first = await call(client, "stack_wait", { stack_id: "stack-1", timeout_s: 0, team: "Red" });
    assert.equal(first.failed, false, first.text);
    const next = (first.data.watch as { next: { args: Data } }).next.args;
    assert.equal(next.team, "Red");
    assert.match(first.text, /Pass team "Red" again in the next call/);
    await call(client, "stack_wait", { ...next, timeout_s: 0 });
    assert.ok(seen.filter(({ url }) => url.startsWith("/api/v1/stacks")).every(({ team }) => team === RED));
    const unnamed = await call(client, "stack_wait", { stack_id: "stack-1", timeout_s: 0 });
    assert.equal("team" in (unnamed.data.watch as { next: { args: Data } }).next.args, false);
  });
}

test("the next issue wait carries the team", async (t) => {
  const review = {
    owner: "acme", repo: "shop", number: 7, enabled: true, mode: "auto", state: "needs_answers", approvedBy: null, round: 1, maxRounds: 4,
    verdict: "needs_answers", summary: "One question.", points: [{ kind: "question", text: "Which repo?" }], commentUrl: null, next: "Answer it.",
    wait: { status: "points", reason: "needs_answers", verdictRound: 1, verdictAt: null, answeredAt: null, retryAt: null, minutes: null },
  };
  const { apiBase } = await teamApi(t, ({ url }) => (url.startsWith("/api/v1/stacks/issues/7/review") ? { body: review } : undefined));
  const client = await connect(t, apiBase, { hosted: true });
  const { data, text } = await call(client, "issue_review_wait", { owner: "acme", repo: "shop", number: 7, timeout_s: 0, team: "Red" });
  assert.equal((data.next_args as Data | undefined)?.team, "Red", text);
});

const REFUSED_CALLS: [string, Data][] = [
  ["issue_create", { owner: "acme", repo: "shop", title: "A problem" }],
  ["issue_review_wait", { owner: "acme", repo: "shop", number: 7, timeout_s: 0 }],
  ["stack_adopt", { owner: "acme", repo: "shop", pr_number: 7 }],
  ["stack_recover", { stack_id: "stack-1", action: "resume_seam" }],
  ["stack_set", { stack_id: "stack-1", auto_land: true }],
  ["stack_wait", { stack_id: "stack-1", timeout_s: 0 }],
  ["stack_status", { stack_id: "stack-1" }],
  ["cyclone_start", { owner: "acme", repo: "shop", pr_number: 7, task: "fix_ci" }],
  ["review_wait_pr", { owner: "acme", repo: "shop", pr_number: 7, timeout_s: 0 }],
];

for (const [tool, args] of REFUSED_CALLS) {
  test(`${tool} passes on the teams to choose from`, async (t) => {
    const teams = [{ id: RED, name: "Red" }, { id: BLUE, name: "Blue" }];
    const { apiBase } = await teamApi(t, () => ({ status: 409, workspace: null, body: { error: "team_choice_required", message: "Choose a team.", teams } }));
    const client = await connect(t, apiBase, { hosted: true });
    const { failed, text, data } = await call(client, tool, args);
    assert.equal(failed, true);
    assert.equal(errorOf(data).code, "team_choice_required", text);
    assert.deepEqual(errorOf(data).teams, teams);
    assert.match(text, /Call the tool again with team set to one of them/);
  });
}
