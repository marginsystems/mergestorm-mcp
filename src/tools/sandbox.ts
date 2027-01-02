import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CommandError } from "mergestorm/client";

export function mcpSandboxRoot(): string {
  return process.env.MERGESTORM_SANDBOX_ROOT?.trim() || process.cwd();
}

export async function assertInsideSandbox(cwd: string, sandboxRoot = mcpSandboxRoot()): Promise<string> {
  try {
    const [sandboxReal, cwdReal] = await Promise.all([
      realpath(resolve(sandboxRoot)),
      realpath(resolve(cwd)),
    ]);
    const relToSandbox = relative(sandboxReal, cwdReal);
    if (isAbsolute(relToSandbox) || relToSandbox === ".." || relToSandbox.startsWith(`..${sep}`)) {
      throw new CommandError("cwd must be inside the configured sandbox root", 2, "usage");
    }
    return cwdReal;
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError("cwd must be inside the configured sandbox root", 2, "usage");
  }
}

function isInsideSandbox(folder: string, sandboxRoot: string): Promise<boolean> {
  return assertInsideSandbox(folder, sandboxRoot).then(() => true, () => false);
}

function askGit(args: string[], cwd: string): SpawnSyncReturns<string> {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
}

function answerOf(asked: SpawnSyncReturns<string>): string {
  if (asked.status === 0) return asked.stdout.replace(/\r?\n$/, "");
  const detail = asked.stderr?.trim() || asked.error?.message || "git failed";
  throw new CommandError(`cannot tell whether the git repository is inside the configured sandbox root: ${detail}`, 2, "usage");
}

function worktreeTop(cwd: string): string | null {
  const asked = askGit(["rev-parse", "--show-toplevel"], cwd);
  return asked.status !== 0 && /not a git repository/i.test(asked.stderr ?? "") ? null : answerOf(asked);
}

async function gitFolder(which: "--absolute-git-dir" | "--git-common-dir", cwd: string): Promise<string> {
  return realpath(resolve(cwd, answerOf(askGit(["rev-parse", which], cwd))));
}

async function linkedWorktreeOf(gitDir: string, commonDir: string): Promise<string | null> {
  if (dirname(gitDir) !== join(commonDir, "worktrees")) return null;
  const link = await readFile(join(gitDir, "gitdir"), "utf8").catch(() => null);
  if (link === null) return null;
  const gitFile = resolve(gitDir, link.replace(/\r?\n$/, ""));
  return basename(gitFile) === ".git" ? realpath(dirname(gitFile)).catch(() => null) : null;
}

async function submoduleOf(gitDir: string, commonDir: string, cwd: string): Promise<string | null> {
  if (gitDir !== commonDir) return null;
  const asked = askGit(["config", "--get", "core.worktree"], cwd);
  return asked.status === 1 ? null : realpath(resolve(gitDir, answerOf(asked))).catch(() => null);
}

async function assertGitDataBelongs(cwd: string, top: string, sandboxRoot: string): Promise<void> {
  const gitDir = await gitFolder("--absolute-git-dir", cwd);
  const commonDir = await gitFolder("--git-common-dir", cwd);
  const gitData = (await isInsideSandbox(gitDir, sandboxRoot)) ? commonDir : gitDir;
  if (await isInsideSandbox(gitData, sandboxRoot)) return;
  const named = (await linkedWorktreeOf(gitDir, commonDir)) ?? (await submoduleOf(gitDir, commonDir, cwd));
  if (named === (await realpath(top))) return;
  throw new CommandError(
    `${top} keeps its git data in ${gitData}, which is outside the configured sandbox root; to allow it, set MERGESTORM_SANDBOX_ROOT to a folder that holds both`,
    2,
    "usage",
  );
}

async function assertGitDataInsideSandbox(cwd: string, top: string, sandboxRoot: string): Promise<void> {
  for (const folder of new Set([cwd, top])) await assertGitDataBelongs(folder, top, sandboxRoot);
}

function repositoryOutside(top: string): CommandError {
  return new CommandError(
    `this works on the whole git repository, and ${top} is outside the configured sandbox root; to allow it, set MERGESTORM_SANDBOX_ROOT to that folder`,
    2,
    "usage",
  );
}

export async function assertRepositoryInsideSandbox(cwd: string, sandboxRoot = mcpSandboxRoot()): Promise<string> {
  const cwdReal = await assertInsideSandbox(cwd, sandboxRoot);
  const top = worktreeTop(cwdReal);
  if (top === null) return cwdReal;
  if (!(await isInsideSandbox(top, sandboxRoot))) throw repositoryOutside(top);
  await assertGitDataInsideSandbox(cwdReal, top, sandboxRoot);
  return cwdReal;
}

export async function assertReviewInsideSandbox(cwd: string, sandboxRoot = mcpSandboxRoot()): Promise<void> {
  const cwdReal = await assertInsideSandbox(cwd, sandboxRoot);
  const top = worktreeTop(cwdReal);
  if (top === null) return;
  if (await isInsideSandbox(top, sandboxRoot)) await assertGitDataInsideSandbox(cwdReal, top, sandboxRoot);
  else if (await isInsideSandbox(await gitFolder("--absolute-git-dir", cwdReal), sandboxRoot)) throw repositoryOutside(top);
}
