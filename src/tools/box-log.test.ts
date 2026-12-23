import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoxLog } from "./box-log.js";

async function logWith(t: TestContext, text: string): Promise<BoxLog> {
  const folder = mkdtempSync(path.join(os.tmpdir(), "mcp-box-log-"));
  const log = await BoxLog.create(path.join(folder, "run.log"));
  t.after(async () => {
    await log.close();
    rmSync(folder, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => log.sink.write(text, (error) => (error ? reject(error) : resolve())));
  return log;
}

test("a short log is read whole, without colors, from a file only its user can read", async (t) => {
  const log = await logWith(t, "\u001b[31mred\u001b[0m\nplain\n");
  assert.deepEqual(await log.readEnd(1000), { text: "red\nplain\n", from: 0, to: 19, total: 19 });
  assert.equal(statSync(log.file).mode & 0o777, 0o600);
});

test("the end of a long log starts at a line, and reading on from an offset loses and repeats nothing", async (t) => {
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i} é😀\n`).join("");
  const log = await logWith(t, lines);
  const end = await log.readEnd(300);
  assert.match(end.text, /^line \d+ é😀\n/);
  assert.ok(end.text.endsWith("line 499 é😀\n"));
  assert.ok(end.from >= end.total - 300);
  let text = "";
  let at = 0;
  while (at < log.total) {
    const part = await log.readFrom(at, 333);
    assert.ok(part.to > at);
    assert.ok(part.text.endsWith("\n"));
    text += part.text;
    at = part.to;
  }
  assert.equal(text, lines);
  assert.deepEqual(await log.readFrom(log.total + 50, 10), { text: "", from: log.total, to: log.total, total: log.total });
});

test("one long line without breaks is cut between characters", async (t) => {
  const line = "😀".repeat(3000);
  const log = await logWith(t, line);
  assert.match((await log.readEnd(5001)).text, /^(😀)+$/u);
  let text = "";
  for (let at = 0; at < log.total; ) {
    const part = await log.readFrom(at, 1001);
    assert.ok(part.to > at);
    text += part.text;
    at = part.to;
  }
  assert.equal(text, line);
});
