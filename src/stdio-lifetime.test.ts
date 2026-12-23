import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { endBoxRunsWithTheClient } from "./stdio-lifetime.js";

function lifetime() {
  const stdin = new EventEmitter();
  const events: string[] = [];
  const host = Object.assign(new EventEmitter(), {
    exit(code: number) {
      events.push(`exit ${code}`);
      host.emit("exited");
    },
  });
  endBoxRunsWithTheClient({ close: async () => void events.push("closed") }, stdin, host);
  return { stdin, host, events };
}

test("a client that disconnects ends the runs and lets the process finish by itself", () => {
  const { stdin, events } = lifetime();
  stdin.emit("end");
  assert.deepEqual(events, ["closed"]);
});

test("a signal ends the runs before the process exits with that signal's code", async () => {
  for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const { host, events } = lifetime();
    const exited = once(host, "exited");
    host.emit(signal);
    await exited;
    assert.deepEqual(events, ["closed", `exit ${code}`]);
  }
});
