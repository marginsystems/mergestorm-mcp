import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CommandError } from "mergestorm/client";
import { assertInsideSandbox } from "./sandbox.js";

test("assertInsideSandbox accepts the sandbox root and nested directories, and rejects escapes and symlinks out", async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), "mcp-sandbox-root-"));
  const nested = path.join(sandbox, "pkg");
  const outside = await mkdtemp(path.join(os.tmpdir(), "mcp-sandbox-out-"));
  const escapeLink = path.join(sandbox, "escape");
  await mkdir(nested);
  await symlink(outside, escapeLink);
  try {
    assert.equal(await assertInsideSandbox(sandbox, sandbox), await realpath(sandbox));
    assert.equal(await assertInsideSandbox(nested, sandbox), await realpath(nested));
    for (const candidate of [outside, escapeLink, path.join(sandbox, "missing-dir")]) {
      await assert.rejects(
        () => assertInsideSandbox(candidate, sandbox),
        (err: unknown) => err instanceof CommandError && err.code === "usage" && /sandbox root/i.test(err.message),
      );
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
