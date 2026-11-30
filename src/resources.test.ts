import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MCP_HOSTED_RESOURCES, MCP_STDIO_RESOURCES } from "./resources.js";
import { createMergestormMcpServer } from "./server.js";

async function listAndRead(hosted: boolean) {
  const server = createMergestormMcpServer({
    hosted,
    chatId: null,
    config: { apiKey: "msk_live_x", apiBase: "http://127.0.0.1:1", ignoreEnv: true },
  });
  const client = new Client({ name: "resources-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const listed = await client.listResources();
    const contents = new Map<string, string>();
    for (const resource of listed.resources) {
      const read = await client.readResource({ uri: resource.uri });
      const first = read.contents[0] as { text?: string } | undefined;
      contents.set(resource.uri, first?.text ?? "");
    }
    return { resources: listed.resources, contents };
  } finally {
    await client.close();
    await server.close();
  }
}

test("stdio server exposes optional runbook resources on demand", async () => {
  const { resources, contents } = await listAndRead(false);
  assert.deepEqual(
    resources.map((r) => r.uri),
    MCP_STDIO_RESOURCES.map((r) => r.uri),
  );
  assert.match(contents.get("mergestorm://docs/stack-watch") ?? "", /mg stack watch/);
  assert.match(contents.get("mergestorm://docs/pr-loop") ?? "", /mergestorm-loop: dismiss/);
  assert.match(contents.get("mergestorm://docs/stack-bases") ?? "", /mg-stack-<n>/);
});

test("hosted server exposes hosted runbook resources without local mg or git instructions", async () => {
  const { resources, contents } = await listAndRead(true);
  assert.deepEqual(
    resources.map((r) => r.uri),
    MCP_HOSTED_RESOURCES.map((r) => r.uri),
  );
  for (const [uri, text] of contents) {
    assert.ok(text.length > 0, uri);
    for (const local of [/\bmg\b(?!-)/, /MS-WATCH/, /checkout/, /git push/]) {
      assert.doesNotMatch(text, local, uri);
    }
  }
  assert.match(contents.get("mergestorm://docs/stack-watch") ?? "", /cyclone_start/);
  assert.match(contents.get("mergestorm://docs/pr-loop") ?? "", /evidence_url/);
});
