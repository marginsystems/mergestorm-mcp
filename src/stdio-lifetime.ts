import type { EventEmitter } from "node:events";
import type { BoxRuns } from "./tools/box-runs.js";

const SIGNAL_EXITS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

export function endBoxRunsWithTheClient(
  runs: Pick<BoxRuns, "close">,
  stdin: Pick<EventEmitter, "once"> = process.stdin,
  host: Pick<EventEmitter, "once"> & { exit(code: number): void } = process,
): void {
  stdin.once("end", () => void runs.close());
  for (const [signal, code] of Object.entries(SIGNAL_EXITS)) {
    host.once(signal, () => void runs.close().finally(() => host.exit(code)));
  }
}
