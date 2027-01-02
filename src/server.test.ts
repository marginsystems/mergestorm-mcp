import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CommandError,formatReviewSubmitError,REVIEW_JOB_ENVELOPE_SCHEMA } from "mergestorm/client";
import assert from "node:assert/strict";
import { afterEach,describe,test } from "node:test";
import { createMergestormMcpServer,fail,MCP_TOOL_NAMES } from "./server.js";

describe("server-contract", { concurrency: false }, () => {
  const failures: Array<{ name: string; thrown: unknown; error: Record<string, unknown> }> = [
    {
      name: "installation refusal",
      thrown: new CommandError("Install Mergestorm Surge.", 1, "cyclone_not_connected", { reason: "surge_not_connected" }),
      error: { code: "cyclone_not_connected", message: "Install Mergestorm Surge.", exit_code: 1, reason: "surge_not_connected" },
    },
    {
      name: "rate limit with server-provided delay",
      thrown: new CommandError("Wait for a running review.", 7, "rate_limited", { retryAfterSeconds: 9 }),
      error: { code: "rate_limited", message: "Wait for a running review.", exit_code: 7, retry_after_seconds: 9 },
    },
    {
      name: "explicit zero delay and empty reason",
      thrown: new CommandError("Busy.", 1, "busy", { retryAfterSeconds: 0, reason: "" }),
      error: { code: "busy", message: "Busy.", exit_code: 1, retry_after_seconds: 0, reason: "" },
    },
    {
      name: "timeout with uncertain write outcome",
      thrown: new CommandError("Request timed out.", 1, "api_timeout"),
      error: { code: "api_timeout", message: "Request timed out.", exit_code: 1 },
    },
    {
      name: "command failure without a code",
      thrown: new CommandError("Unavailable."),
      error: { message: "Unavailable.", exit_code: 1 },
    },
    {
      name: "unexpected error",
      thrown: new Error("Unexpected failure."),
      error: { message: "Unexpected failure." },
    },
    {
      name: "non-error throw",
      thrown: "Unknown failure.",
      error: { message: "Unknown failure." },
    },
  ];

  for (const { name, thrown, error } of failures) {
    test(`tool failure preserves known fields for structured and text-only clients: ${name}`, () => {
      const result = fail(thrown);
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, { error });
      assert.deepEqual(JSON.parse(result.content[1]!.text), result.structuredContent);
      assert.ok(result.content[0]!.text.includes(String(error.message)));
      assert.equal("retryable" in result.structuredContent.error, false);
      assert.equal("request_id" in result.structuredContent.error, false);
    });
  }
});

describe("handlers", { concurrency: false }, () => {

  const cfg = {
    apiKey: "msk_live_test_mcp_key",
    apiBase: "https://api.example.test",
  };

  let originalFetch: typeof globalThis.fetch | undefined;
  let originalApiKey: string | undefined;

  afterEach(() => {
    if (originalFetch) {
      globalThis.fetch = originalFetch;
      originalFetch = undefined;
    }
    if (originalApiKey === undefined) delete process.env.MERGESTORM_API_KEY;
    else process.env.MERGESTORM_API_KEY = originalApiKey;
    originalApiKey = undefined;
  });

  function mockFetch(
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    originalFetch ??= globalThis.fetch;
    globalThis.fetch = async (input) =>
      new Response(JSON.stringify(
        String(input).includes("/stacks/queue") && status === 200 && body && typeof body === "object" && "stacks" in body
          ? { entries: [] }
          : body,
      ), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });
  }

  const settingsBody = {
    ignored_bot_logins: ["renovate"],
    vortex_bot_skip_check: "none",
    vortex_findings_check: "neutral",
    vortex_review_language: "en",
    cyclone_patch_failure_check: "failure",
    auto_review_enabled: true,
    auto_patch_enabled: false,
    auto_resolve_conflicts_enabled: false,
    auto_fix_ci_enabled: false,
    vortex_show_thinking_traces: false,
    repo_overview_enabled: true,
    review_unit_land_prs_enabled: false,
    cyclone_skip_ci_enabled: true,
    cyclone_patch_unverified_languages: false,
    cyclone_patch_human_reviews: false,
    comment_requests_from_writers: true,
    vortex_seam_specialist_enabled: true,
    vortex_governance_specialist_enabled: false,
    vortex_swarm_mode: "off",
    auto_land_default: false,
    auto_land_ignored_bots: false,
    auto_land_settle_seconds: 60,
    merge_queue_batch_enabled: false,
    merge_queue_batch_size: 4,
    merge_queue_lands_alone_paths: ["**/migrations/**", "db/migrate/**", ".github/workflows/**"],
    merge_queue_overdrive: false,
    merge_queue_stewardess: false,
    merge_queue_merge_commits: false,
    issue_review_enabled: false,
    cyclone_connected: true,
    github_connected: true,
  };

  test("MCP whoami returns an error payload when live account details are unavailable", async () => {
    originalApiKey = process.env.MERGESTORM_API_KEY;
    process.env.MERGESTORM_API_KEY = cfg.apiKey;
    mockFetch(404, { error: "not_found" });
    const server = createMergestormMcpServer();
    const client = new Client({ name: "whoami-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "whoami", arguments: {} });
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, { error: { message: "Live account details unavailable. Could not verify account with /me.", exit_code: 1 } });
      assert.match(JSON.stringify(result.content), /Live account details unavailable/);
      assert.doesNotMatch(JSON.stringify(result), /key_prefix|usage/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("every tool carries annotations.title and every input property declares a type", async () => {
    for (const hosted of [false, true]) {
      const server = createMergestormMcpServer({ hosted, chatId: null, config: { apiKey: "msk_live_x", apiBase: "http://127.0.0.1:1", ignoreEnv: true } });
      const client = new Client({ name: "directory-check-test", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const { tools } = await client.listTools();
        assert.ok(tools.length > 0);
        for (const tool of tools) {
          assert.ok(tool.title, tool.name);
          assert.equal(tool.annotations?.title, tool.title, tool.name);
          const props = (tool.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
          for (const [key, schema] of Object.entries(props)) {
            const typed = "type" in schema || "anyOf" in schema || "oneOf" in schema || "enum" in schema || "const" in schema;
            assert.ok(typed, `${tool.name}.${key}`);
          }
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  test("every tool with inputs lists them as a closed object, and a call that sends an unknown one runs without it", async () => {
    mockFetch(404, { error: "not_found" });
    for (const hosted of [false, true]) {
      const server = createMergestormMcpServer({ hosted, chatId: null, includeTools: "all", config: { apiKey: "msk_live_x", apiBase: "https://api.example.test", ignoreEnv: true } });
      const client = new Client({ name: "closed-input-test", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const { tools } = await client.listTools();
        const withInputs = tools.filter((tool) => Object.keys(tool.inputSchema.properties ?? {}).length > 0);
        assert.ok(withInputs.length > 20);
        for (const tool of withInputs) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
        const result = await client.callTool({ name: "stack_status", arguments: { stack_id: "s1", not_an_input: true } });
        assert.doesNotMatch(JSON.stringify(result.content), /Invalid arguments|validation|not_an_input/i);
        assert.match(JSON.stringify(result.content), /exit_code/);
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  test("cyclone_job takes any id written as a UUID, not only RFC 9562 versions", async () => {
    mockFetch(200, { dispatch_id: "11111111-1111-1111-1111-111111111111", owner: "acme", repo: "app", state: "completed" });
    const server = createMergestormMcpServer({ chatId: null, config: { apiKey: "msk_live_x", apiBase: "https://api.example.test", ignoreEnv: true } });
    const client = new Client({ name: "lenient-id-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const taken = await client.callTool({ name: "cyclone_job", arguments: { dispatch_id: "11111111-1111-1111-1111-111111111111", timeout_s: 0 } });
      assert.doesNotMatch(JSON.stringify(taken.content), /Invalid arguments|validation/i);
      const refused = await client.callTool({ name: "cyclone_job", arguments: { dispatch_id: "not-an-id", timeout_s: 0 } });
      assert.equal(refused.isError, true);
      assert.match(JSON.stringify(refused.content), /dispatch_id/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("hosted tool descriptions state facts about Mergestorm instead of directing GitHub actions", async () => {
    const server = createMergestormMcpServer({ hosted: true, chatId: null, config: { apiKey: "msk_live_x", apiBase: "http://127.0.0.1:1", ignoreEnv: true } });
    const client = new Client({ name: "directory-directive-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      for (const tool of tools) {
        for (const phrase of [/poll GitHub/i, /do not open a pull request/i, /Open the pull request only/i, /answer in ONE/i, /so post yours/i]) {
          assert.doesNotMatch(tool.description ?? "", phrase, tool.name);
        }
      }
      const issueCreate = tools.find((t) => t.name === "issue_create");
      assert.match(issueCreate?.description ?? "", /issue_review_wait reports whether the issue is approved\./);
      assert.doesNotMatch(issueCreate?.description ?? "", /refuses a pull request/);
      const reviewStartPr = tools.find((t) => t.name === "review_start_pr");
      assert.match(reviewStartPr?.description ?? "", /metered by usage/);
      assert.doesNotMatch(reviewStartPr?.description ?? "", /1 standard credit/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("review_submit offers swarm and keeps router and specialists as ignored inputs", async () => {
    const server = createMergestormMcpServer();
    const client = new Client({ name: "review-submit-schema-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "review_submit");
      assert.ok(tool);
      const props = tool.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>;
      assert.deepEqual(props.swarm?.enum, ["off", "on", "normal", "max"]);
      assert.match(props.swarm?.description ?? "", /older names for on/);
      assert.match(props.router?.description ?? "", /^Ignored\./);
      assert.match(props.specialists?.description ?? "", /^Ignored\./);
      assert.equal(props.router?.enum, undefined);
      assert.doesNotMatch(tool.description ?? "", /governance and seam cannot be requested/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("review_wait_pr says after_sha is the head to read the pass for, not the head before a push", async () => {
    const server = createMergestormMcpServer();
    const client = new Client({ name: "review-wait-pr-schema-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "review_wait_pr");
      assert.ok(tool);
      const props = tool.inputSchema.properties as Record<string, { description?: string }>;
      assert.match(props.after_sha?.description ?? "", /^The head SHA whose Vortex pass to return or wait for/);
      assert.match(props.after_sha?.description ?? "", /the SHA you pushed, not the head before it/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("the shared tool failure text carries a refusal's reason next to its code", () => {
    const surge = new CommandError("Install Mergestorm Surge.", 1, "cyclone_not_connected", { reason: "surge_not_connected" });
    const result = fail(surge);
    assert.equal(result.isError, true);
    assert.equal(result.content[0]!.text, "Mergestorm request failed (cyclone_not_connected, reason surge_not_connected): Install Mergestorm Surge..");
    assert.deepEqual(result.structuredContent, {
      error: {
        code: "cyclone_not_connected",
        message: "Install Mergestorm Surge.",
        exit_code: 1,
        reason: "surge_not_connected",
      },
    });
    assert.equal(
      fail(new CommandError("Connect Cyclone.", 1, "cyclone_not_connected")).content[0]!.text,
      "Mergestorm request failed (cyclone_not_connected): Connect Cyclone..",
    );
  });

  test("MCP stack_adopt rejects missing target fields before calling the API", async () => {
    originalFetch ??= globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return Response.json({}); };
    const server = createMergestormMcpServer();
    const client = new Client({ name: "adopt-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      for (const key of ["owner", "repo", "pr_number"]) {
        const args: Record<string, unknown> = { owner: "acme", repo: "widgets", pr_number: 42 };
        delete args[key];
        const result = await client.callTool({ name: "stack_adopt", arguments: args });
        assert.equal(result.isError, true);
      }
      assert.equal(calls, 0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("MCP settings_set schema accepts auto_land_settle_seconds over transport and bounds it", async () => {
    originalApiKey = process.env.MERGESTORM_API_KEY;
    process.env.MERGESTORM_API_KEY = cfg.apiKey;
    originalFetch ??= globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (_input, init) => {
      calls++;
      assert.deepEqual(JSON.parse(String(init?.body)), { auto_land_settle_seconds: 30 });
      return Response.json({ ...settingsBody, auto_land_settle_seconds: 30 });
    };
    const server = createMergestormMcpServer();
    const client = new Client({ name: "settings-settle-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "settings_set", arguments: { auto_land_settle_seconds: 30 } });
      assert.ok(!result.isError);
      assert.equal((result.structuredContent as Record<string, unknown>).auto_land_settle_seconds, 30);
      for (const value of [14, 301]) {
        const rejected = await client.callTool({ name: "settings_set", arguments: { auto_land_settle_seconds: value } });
        assert.equal(rejected.isError, true);
      }
      assert.equal(calls, 1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("MCP settings_set schema accepts lists and enums over transport", async () => {
    originalApiKey = process.env.MERGESTORM_API_KEY;
    process.env.MERGESTORM_API_KEY = cfg.apiKey;
    originalFetch ??= globalThis.fetch;
    const patch = { ignored_bot_logins: ["renovate"], vortex_findings_check: "failure", vortex_review_language: "ja", vortex_bot_skip_check: "neutral", cyclone_patch_failure_check: "neutral", vortex_swarm_mode: "on", vortex_swarm_max_enabled: true };
    globalThis.fetch = async (_input, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), patch);
      return Response.json({ ...settingsBody, ...patch });
    };
    const server = createMergestormMcpServer();
    const client = new Client({ name: "settings-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "settings_set", arguments: patch });
      assert.ok(!result.isError);
      assert.deepEqual(result.structuredContent, { ...settingsBody, ...patch });
      for (const key of ["cyclone_connected", "github_connected", "vortex_swarm_allowed"]) {
        const rejected = await client.callTool({ name: "settings_set", arguments: { ...patch, [key]: true } });
        assert.equal(rejected.isError, true);
        assert.match(JSON.stringify(rejected.content), /read-only/);
      }
      const olderName = await client.callTool({ name: "settings_set", arguments: { vortex_swarm_mode: "max" } });
      assert.equal(olderName.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("MCP settings tools offer the review language for the account and for one repository", async () => {
    originalFetch ??= globalThis.fetch;
    const sent: unknown[] = [];
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      return Response.json({ owner: "acme", repo: "app", ...body });
    };
    const server = createMergestormMcpServer({ chatId: null, config: { apiKey: cfg.apiKey, apiBase: cfg.apiBase, ignoreEnv: true } });
    const client = new Client({ name: "review-language-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const account = tools.find((tool) => tool.name === "settings_set")!;
      const codes = (account.inputSchema.properties as Record<string, { enum?: string[] }>).vortex_review_language?.enum ?? [];
      assert.equal(codes[0], "en");
      assert.ok(codes.includes("pt-BR"));
      assert.match(account.description ?? "", /vortex_review_language sets the language of Vortex review comments, summaries and suggested fixes on GitHub \(default en\); code stays unchanged, and translated reviews use some extra credits\./);
      const repo = tools.find((tool) => tool.name === "repo_settings_set")!;
      const offered = JSON.stringify(repo.inputSchema.properties?.review_language);
      for (const code of codes) assert.ok(offered.includes(`"${code}"`), code);
      for (const value of ["pt-BR", null]) {
        const result = await client.callTool({ name: "repo_settings_set", arguments: { repo: "acme/app", review_language: value } });
        assert.ok(!result.isError, String(value));
      }
      const refused = await client.callTool({ name: "repo_settings_set", arguments: { repo: "acme/app", review_language: "xx" } });
      assert.equal(refused.isError, true);
      assert.deepEqual(sent, [{ vortex_review_language: "pt-BR" }, { vortex_review_language: null }]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("review-pr", { concurrency: false }, () => {

  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
  });

  describe("PR review tools", { concurrency: false }, () => {

    test("registers PR review tools without changing stack tools", () => {
      assert.equal((MCP_TOOL_NAMES as readonly string[]).includes("review_get_pr"), false);
      assert.equal((MCP_TOOL_NAMES as readonly string[]).includes("review_get"), false);
      assert.ok(MCP_TOOL_NAMES.includes("review_wait_pr"));
      assert.ok(MCP_TOOL_NAMES.includes("queue_status"));
      assert.ok(MCP_TOOL_NAMES.includes("queue_cancel"));
      assert.deepEqual(
        MCP_TOOL_NAMES.filter((name) => name.startsWith("stack_")),
        ["stack_adopt", "stack_enqueue", "stack_list", "stack_publish", "stack_publish_status", "stack_recover", "stack_restack", "stack_set", "stack_status", "stack_wait"],
      );
    });
  });
});

describe("review-write", { concurrency: false }, () => {
  const cfg = {
    apiKey: "msk_live_test_mcp_write",
    apiBase: "https://api.example.test",
  };

  let originalFetch: typeof globalThis.fetch | undefined;

  afterEach(() => {
    if (originalFetch) {
      globalThis.fetch = originalFetch;
      originalFetch = undefined;
    }
  });

  function mockReviewFetch(
    responses: { status: number; body: unknown; raw?: boolean; headers?: Record<string, string> }[],
  ): { calls: () => number; posts: () => unknown[] } {
    originalFetch = globalThis.fetch;
    let n = 0;
    const posts: unknown[] = [];
    globalThis.fetch = async (_url, init) => {
      if (String(init?.method ?? "GET").toUpperCase() === "POST" && init?.body) {
        posts.push(JSON.parse(String(init.body)));
      }
      const r = responses[Math.min(n, responses.length - 1)]!;
      n += 1;
      return new Response(r.raw ? String(r.body) : JSON.stringify(r.body), {
        status: r.status,
        headers: { "Content-Type": "application/json", ...r.headers },
      });
    };
    return { calls: () => n, posts: () => posts };
  }

  describe("review write tools", { concurrency: false }, () => {

    for (const response of [
      { status: 413, body: "<html><body>413 Request Entity Too Large</body></html>", raw: true,
        headers: { "Content-Type": "text/html" } },
      { status: 413, body: { message: "Review payload too large" } },
    ]) {
      test(`review_submit handler preserves structured failure for ${response.raw ? "HTML" : "JSON"} 413`, async () => {
        const previousKey = process.env.MERGESTORM_API_KEY;
        process.env.MERGESTORM_API_KEY = cfg.apiKey;
        const server = createMergestormMcpServer();
        const client = new Client({ name: "review-submit-test", version: "1.0.0" });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
          const mock = mockReviewFetch([response]);
          await server.connect(serverTransport);
          await client.connect(clientTransport);
          const result = await client.callTool({
            name: "review_submit",
            arguments: { diff: "diff --git a/a b/a\n+changed\n", base: "main" },
          });
          assert.equal(result.isError, true);
          const data = (result.structuredContent ?? {}) as Record<string, unknown>;
          assert.equal(data.schema, REVIEW_JOB_ENVELOPE_SCHEMA);
          assert.equal(data.status, "failed");
          const error = String(data.error);
          assert.equal(error, formatReviewSubmitError(413, response.raw ? {} : response.body));
          assert.notEqual(error, "{}");
          assert.match(error, /no credits were charged/i);
          assert.match(error, /before a review job was created|No review job was created/);
          if (response.raw) assert.match(error, /HTTP 413/);
          else assert.match(error, /Review payload too large/);
          assert.equal(mock.calls(), 1);
        } finally {
          await client.close();
          await server.close();
          if (previousKey === undefined) delete process.env.MERGESTORM_API_KEY;
          else process.env.MERGESTORM_API_KEY = previousKey;
        }
      });
    }
  });
});
