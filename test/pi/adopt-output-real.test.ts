// Pins today's behavior behind the adoption texts (#46): a job started with `&` that prints after its task exited does not reach the sink, because
// own-spawn destroys the finished task's pipes (and the job is killed by SIGPIPE on its first write). A follow-up that keeps the pipes drained while the
// group lives should flip these assertions (follow-up: keep a finished task's pipes drained while its group lives).
import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { createOwnSpawnRunner, piShellEnv, resolveShell } from "../../src/adapters/index.js";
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

async function runJob(command: string, cwd: string): Promise<string> {
  const chunks: string[] = [];
  const h = runner.start({ command, cwd }, (c) => chunks.push(Buffer.from(c).toString()));
  if ("startError" in h) throw new Error(h.startError);
  groups.push(h.pid!);
  await h.exited;
  await sleep(1500); // the job's late write happens in this window
  return chunks.join("");
}

describe("output of a & job after its task exited (pins the current behavior)", () => {
  it("a late print never reaches the sink, and the job is killed before its next step", async () => {
    const d = tmp();
    const out = await runJob(`(sleep 0.7; echo late-out; echo survived > ${d}/survived) & echo early`, d);
    expect(out).toContain("early");
    expect(out).not.toContain("late-out");
    expect(existsSync(`${d}/survived`)).toBe(false); // SIGPIPE ended the job at its write
  }, 10_000);

  it("negative control: a job that logs to a file is unaffected by the closed pipes", async () => {
    const d = tmp();
    await runJob(`(sleep 0.7; echo late > ${d}/file; echo survived > ${d}/survived) >/dev/null 2>&1 & echo early`, d);
    expect(existsSync(`${d}/survived`)).toBe(true);
  }, 10_000);
});
