// Behavior behind the adoption texts (#46, #47): a job started with `&` that prints after its task exited keeps its pipes, so its output goes on reaching
// the original task's log (what bg_output reads for an adopted group job) and the job is not killed by SIGPIPE. Before #47 own-spawn destroyed the finished
// task's pipes: the late print was lost and the job died at its write; these assertions fail against that behavior.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { createFsLogStore, createOwnSpawnRunner, piShellEnv, resolveShell } from "../../src/adapters/index.js";
import { cleanup, tmp } from "../adapters/helpers.js";

const shell = resolveShell();
if ("error" in shell) throw new Error(shell.error);
const runner = createOwnSpawnRunner({ ...shell, env: () => piShellEnv(), termGraceMs: 300 });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let groups: number[] = [];
afterEach(() => {
  for (const g of groups.splice(0)) {
    try { process.kill(-g, "SIGKILL"); } catch { /* gone */ }
  }
  cleanup();
});

/** Runs the command the way startTask does: the sink appends to the task's log; waits past the job's late write, then returns the log's text. */
async function runJob(command: string, cwd: string): Promise<string> {
  const logs = createFsLogStore({ baseDir: tmp(), sessionId: "real", maxLogBytes: 1_000_000 });
  const log = logs.open("bg1");
  if ("error" in log) throw new Error(log.error);
  const h = runner.start({ command, cwd }, (c, stream) => log.write(c, stream));
  if ("startError" in h) throw new Error(h.startError);
  groups.push(h.pid!);
  await h.exited;
  await sleep(1500); // the job's late write happens in this window
  const r = await logs.read("bg1", "combined", 0, 100_000);
  if ("error" in r) throw new Error(r.error);
  void log.close();
  return Buffer.from(r.bytes).toString();
}

describe("output of a & job after its task exited", () => {
  it("a late print reaches the original task's log, and the job survives its write", async () => {
    const d = tmp();
    const out = await runJob(`(sleep 0.7; echo late-out; echo survived > ${d}/survived) & echo early`, d);
    expect(out).toContain("early");
    expect(out).toContain("late-out"); // the old behavior lost it
    expect(existsSync(`${d}/survived`)).toBe(true); // the old behavior: SIGPIPE ended the job at its write
  }, 10_000);

  it("negative control: a job that logs to a file is unaffected, and its output stays out of the log", async () => {
    const d = tmp();
    const out = await runJob(`(sleep 0.7; echo late > ${d}/file; echo survived > ${d}/survived) >/dev/null 2>&1 & echo early`, d);
    expect(existsSync(`${d}/survived`)).toBe(true);
    expect(out).toContain("early");
    expect(out).not.toContain("late");
  }, 10_000);
});
