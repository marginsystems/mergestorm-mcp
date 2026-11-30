import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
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
    if (relToSandbox === ".." || relToSandbox.startsWith(`..${sep}`)) {
      throw new CommandError("cwd must be inside the configured sandbox root", 2, "usage");
    }
    return cwdReal;
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw new CommandError("cwd must be inside the configured sandbox root", 2, "usage");
  }
}
