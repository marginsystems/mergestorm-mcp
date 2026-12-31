import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpClientFamily, mcpOutcome, measureStdioTool } from "./usage.js";

test("only a known client category and outcome leave the stdio server", () => {
  assert.equal(mcpClientFamily("Claude Code"), "claude_code");
  assert.equal(mcpClientFamily("codex-mcp-client"), "codex");
  assert.equal(mcpClientFamily("Claude Desktop"), "claude");
  assert.equal(mcpClientFamily("OpenCode"), "opencode");
  assert.equal(mcpClientFamily("private@client.test"), "other");
  assert.equal(mcpOutcome(true, "review_in_progress"), "waiting");
  assert.equal(mcpOutcome(true, "pr_not_open"), "nothing_to_do");
  assert.equal(mcpOutcome(true, "private text"), "error");
  assert.equal(mcpOutcome(false), "ok");
});

test("the local result does not wait for reporting, leak inputs or follow redirects", async (t) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const original = globalThis.fetch;
  t.after(() => { release(); globalThis.fetch = original; });
  const requests: RequestInit[] = [];
  globalThis.fetch = async (_, init) => {
    requests.push(init!);
    await held;
    throw new Error("offline");
  };
  const config = { apiBase: "https://api.example.test", apiKey: "test", ignoreEnv: true };
  const result = { isError: true, structuredContent: { error: { message: "private", code: "pr_not_open" } } };
  const callback = async () => result;
  assert.equal(await measureStdioTool("review_list", "private", callback, config), result);
  await assert.rejects(measureStdioTool("whoami", "private", async () => { throw new Error("private"); }, config), /private/);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.redirect, "error");
  assert.ok(!JSON.stringify(requests.map(r => r.body)).includes("private"));
  assert.deepEqual(requests.map(r => JSON.parse(String(r.body)).outcome), ["nothing_to_do", "error"]);
});
