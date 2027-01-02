import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CommandError } from "mergestorm/client";
import { assertInsideSandbox, assertRepositoryInsideSandbox, assertReviewInsideSandbox } from "./sandbox.js";

const GIT_SETTINGS = ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "protocol.file.allow=always"];

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", [...GIT_SETTINGS, ...args], { cwd, stdio: "ignore" });
}

async function temporaryFolder(t: TestContext): Promise<string> {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "mcp-sandbox-git-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

async function folderWith(folder: string, files: Record<string, string>): Promise<string> {
  await mkdir(folder, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), text);
  }
  return folder;
}

async function repositoryAt(folder: string): Promise<string> {
  await folderWith(folder, { "a.txt": "a" });
  git(folder, "init", "-q");
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", "first");
  return folder;
}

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

test("a linked worktree and a submodule are accepted although their git data lies outside the sandbox root", async (t) => {
  const base = await temporaryFolder(t);
  const main = await repositoryAt(path.join(base, "main"));
  const linked = path.join(base, "box", "linked");
  git(main, "worktree", "add", "-q", "--detach", linked);
  const nested = await folderWith(path.join(linked, "apps"), {});
  const superproject = await repositoryAt(path.join(base, "super"));
  git(superproject, "submodule", "add", "-q", main, "libs/vendor");
  const submodule = path.join(superproject, "libs", "vendor");

  for (const [cwd, root] of [[linked, linked], [nested, linked], [nested, path.dirname(linked)], [submodule, submodule], [submodule, path.dirname(submodule)]] as const) {
    assert.equal(await assertRepositoryInsideSandbox(cwd, root), cwd);
    await assertReviewInsideSandbox(cwd, root);
  }

  const namesWorktree = path.join(main, ".git", "worktrees", "linked", "gitdir");
  await writeFile(namesWorktree, `${path.relative(path.dirname(namesWorktree), path.join(linked, ".git"))}\n`);
  assert.equal(await assertRepositoryInsideSandbox(linked, linked), linked);
});

test("git data outside the sandbox root is refused when it does not name this worktree", async (t) => {
  const base = await temporaryFolder(t);
  const main = await repositoryAt(path.join(base, "main"));
  const mainGit = path.join(main, ".git");
  git(main, "config", "extensions.worktreeConfig", "true");
  const other = path.join(base, "other");
  git(main, "worktree", "add", "-q", "--detach", other);
  const otherGit = path.join(mainGit, "worktrees", "other");

  const box = path.join(base, "box");
  const gitFolderOfMain = { ".git/HEAD": "ref: refs/heads/main\n", ".git/commondir": `${mainGit}\n` };
  const file = await folderWith(path.join(box, "file"), { ".git": `gitdir: ${mainGit}\n` });
  const borrowed = await folderWith(path.join(box, "borrowed"), { ".git": await readFile(path.join(other, ".git"), "utf8") });
  const folder = await folderWith(path.join(box, "folder"), gitFolderOfMain);
  const link = await folderWith(path.join(box, "link"), {});
  await symlink(path.join(other, ".git"), path.join(link, ".git"));
  const separate = await folderWith(path.join(box, "separate"), {});
  git(separate, "init", "-q", "--separate-git-dir", path.join(base, "separate.git"));
  const parent = await repositoryAt(path.join(box, "parent"));
  const inParent = await folderWith(path.join(parent, "sub"), { ...gitFolderOfMain, ".git/config.worktree": `[core]\n\tworktree = ${parent}\n` });

  for (const [cwd, gitData] of [[file, mainGit], [borrowed, otherGit], [folder, mainGit], [link, otherGit], [separate, path.join(base, "separate.git")], [inParent, mainGit]] as const) {
    for (const check of [assertRepositoryInsideSandbox, assertReviewInsideSandbox]) {
      await assert.rejects(
        async () => check(cwd, box),
        (err: unknown) => err instanceof CommandError && err.code === "usage" && err.message.includes(`keeps its git data in ${gitData}, which is outside`) && /MERGESTORM_SANDBOX_ROOT/.test(err.message),
        cwd,
      );
    }
    assert.equal(await assertRepositoryInsideSandbox(cwd, base), cwd);
  }
});

test("a review works inside a repository around the sandbox root, unless the sandbox holds the git data", async (t) => {
  const base = await temporaryFolder(t);
  const main = await repositoryAt(path.join(base, "main"));
  git(main, "config", "extensions.worktreeConfig", "true");
  const repo = await repositoryAt(path.join(base, "repo"));
  const app = await folderWith(path.join(repo, "app"), {});
  await assertReviewInsideSandbox(app, app);
  await assert.rejects(assertReviewInsideSandbox(repo, app), /cwd must be inside/);
  const plain = await folderWith(path.join(base, "plain"), {});
  await assertReviewInsideSandbox(plain, plain);

  await folderWith(app, { ".git/HEAD": "ref: refs/heads/main\n", ".git/commondir": `${path.join(main, ".git")}\n`, ".git/config.worktree": `[core]\n\tworktree = ${repo}\n` });
  await assert.rejects(assertReviewInsideSandbox(app, app), /this works on the whole git repository, and .* is outside the configured sandbox root/);
});
