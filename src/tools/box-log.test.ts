import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoxLog } from "./box-log.js";

const print = (log: BoxLog, text: string) => new Promise<void>((resolve, reject) => log.sink.write(text, (error) => (error ? reject(error) : resolve())));

async function logWith(t: TestContext, text: string): Promise<BoxLog> {
  const folder = mkdtempSync(path.join(os.tmpdir(), "mcp-box-log-"));
  const log = await BoxLog.create(path.join(folder, "run.log"));
  t.after(async () => {
    await log.close();
    rmSync(folder, { recursive: true, force: true });
  });
  await print(log, text);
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

const FULL = "ENOSPC: no space left on device, write";

type Write = (data: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number }>;

function diskOf(t: TestContext, log: BoxLog, write: (real: Write) => Write) {
  const handle = log["handle"] as unknown as { write: Write };
  return t.mock.method(handle, "write", write(handle.write.bind(handle)));
}

test("output that cannot be saved leaves one line in its place, and the log goes on after it", async (t) => {
  const log = await logWith(t, "one\n");
  assert.equal(log.missing, null);
  const disk = diskOf(t, log, () => async () => {
    throw new Error(FULL);
  });
  await print(log, "two\n");
  await print(log, "three é\n");
  assert.deepEqual(log.missing, { bytes: 13, reason: FULL });
  assert.deepEqual(await log.readEnd(1000), { text: "one\n", from: 0, to: 4, total: 4 });
  disk.mock.restore();
  await print(log, "four\n");
  await print(log, "five\n");
  const text = "one\n\n[mergestorm: 13 bytes of output are missing here]\nfour\nfive\n";
  assert.deepEqual(await log.readEnd(1000), { text, from: 0, to: text.length, total: text.length });
  assert.equal(readFileSync(log.file, "utf8"), text);
  assert.deepEqual(log.missing, { bytes: 13, reason: FULL });
});

test("a write that fails half way leaves no half output in the file", async (t) => {
  const log = await logWith(t, "one\n");
  let writes = 0;
  const disk = diskOf(t, log, (real) => async (data, offset, length, position) => {
    writes += 1;
    if (writes === 2) throw new Error(FULL);
    return real(data, offset, Math.ceil(length / 2), position);
  });
  await print(log, "a long second line\n");
  assert.equal(writes, 2);
  assert.equal(readFileSync(log.file, "utf8"), "one\n");
  await print(log, "3\n");
  disk.mock.restore();
  assert.equal(readFileSync(log.file, "utf8"), "one\n\n[mergestorm: 19 bytes of output are missing here]\n3\n");
  assert.deepEqual([log.missing?.bytes, log.total], [19, statSync(log.file).size]);
});

test("a disk that takes nothing and names no error counts as a failed write", async (t) => {
  const log = await logWith(t, "one\n");
  diskOf(t, log, () => async () => ({ bytesWritten: 0 }));
  await print(log, "two\n");
  assert.deepEqual(log.missing, { bytes: 4, reason: "nothing was written" });
});

test("a log whose last write failed can be closed, and takes output after that without an error", { timeout: 10_000 }, async (t) => {
  const log = await logWith(t, "one\n");
  diskOf(t, log, () => async () => {
    throw new Error(FULL);
  });
  await print(log, "two\n");
  await log.close();
  await print(log, "late\n");
  assert.equal(readFileSync(log.file, "utf8"), "one\n");
});
