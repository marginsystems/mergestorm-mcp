import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CommandError } from "mergestorm/client";
import { assertInsideSandbox, assertRepositoryInsideSandbox } from "./sandbox.js";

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

test("assertRepositoryInsideSandbox refuses a repository around the sandbox root and accepts one in it or no repository", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "mcp-sandbox-repo-")));
  const repo = path.join(base, "repo");
  const nested = path.join(repo, "apps", "web");
  await mkdir(nested, { recursive: true });
  try {
    assert.equal(await assertRepositoryInsideSandbox(nested, nested), nested);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    for (const sandbox of [base, repo]) assert.equal(await assertRepositoryInsideSandbox(nested, sandbox), nested);
    await assert.rejects(
      () => assertRepositoryInsideSandbox(nested, nested),
      (err: unknown) => err instanceof CommandError && err.code === "usage" && err.message.includes(repo) && /MERGESTORM_SANDBOX_ROOT/.test(err.message),
    );
    await assert.rejects(() => assertRepositoryInsideSandbox(base, repo), /cwd must be inside/);
    await writeFile(path.join(repo, ".git", "config"), "[core\n");
    await assert.rejects(() => assertRepositoryInsideSandbox(nested, nested), /cannot tell whether the git repository is inside/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
