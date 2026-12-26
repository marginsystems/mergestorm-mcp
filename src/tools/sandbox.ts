import { spawnSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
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

function worktreeTop(cwd: string): string | null {
  const found = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  if (found.status === 0) return found.stdout.replace(/\r?\n$/, "");
  if (/not a git repository/i.test(found.stderr ?? "")) return null;
  const detail = found.stderr?.trim() || found.error?.message || "git failed";
  throw new CommandError(`cannot tell whether the git repository is inside the configured sandbox root: ${detail}`, 2, "usage");
}

export async function assertRepositoryInsideSandbox(cwd: string, sandboxRoot = mcpSandboxRoot()): Promise<string> {
  const cwdReal = await assertInsideSandbox(cwd, sandboxRoot);
  const top = worktreeTop(cwdReal);
  if (top === null) return cwdReal;
  try {
    await assertInsideSandbox(top, sandboxRoot);
  } catch {
    throw new CommandError(
      `this works on the whole git repository, and ${top} is outside the configured sandbox root; to allow it, set MERGESTORM_SANDBOX_ROOT to that folder`,
      2,
      "usage",
    );
  }
  return cwdReal;
}
