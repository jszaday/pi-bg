// Issue #47: a `&` job that writes after the shell exited must not get SIGPIPE; its output keeps flowing to the sink until EOF, group gone, kill or shutdown.
// Real own-spawn runner and real processes; cleanup is by pid with an assertion.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { createOwnSpawnRunner, piShellEnv, resolveShell } from "../../src/adapters/index.js";
import type { ProcessHandle } from "../../src/contract.js";
import { alive, cleanup, readPid, tmp, waitFor } from "../adapters/helpers.js";

const shell = resolveShell();
if ("error" in shell) throw new Error(shell.error);
const runner = createOwnSpawnRunner({ ...shell, env: () => piShellEnv(), termGraceMs: 300 });

const pgids: number[] = [];
afterEach(async () => {
  for (const p of pgids.splice(0)) {
    try { process.kill(-p, "SIGKILL"); } catch { /* gone */ }
    try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
    expect(await waitFor(() => !alive(p), 2000)).toBe(true);
  }
  cleanup();
});

function start(command: string, cwd: string) {
  const out: string[] = [];
  const h = runner.start({ command, cwd }, (c) => out.push(Buffer.from(c).toString()));
  if ("startError" in h) throw new Error(h.startError);
  pgids.push(h.pid!);
  return { h: h as ProcessHandle, text: () => out.join("") };
}

describe("draining a left-behind job's output (#47)", () => {
  it("delivers the late output, the job survives, and exited is not delayed", async () => {
    const d = tmp();
    const t0 = Date.now();
    const { h, text } = start(`(sleep 1; echo late-out; echo survived >> ${d}/f) & echo early`, d);
    await h.exited;
    expect(Date.now() - t0).toBeLessThan(800); // grace-bound, not job-bound
    expect(text()).toBe("early\n");
    expect(await waitFor(() => text().includes("late-out"), 4000)).toBe(true);
    expect(await waitFor(() => existsSync(`${d}/f`), 2000)).toBe(true);
    expect(readFileSync(`${d}/f`, "utf8")).toBe("survived\n");
    await h.drained; // EOF after the job ends
  }, 15_000);

  it("fast path: no group members left means drained resolves with exited", async () => {
    const { h } = start("echo hi", tmp());
    await h.exited;
    await expect(Promise.race([h.drained!.then(() => "done"), new Promise((r) => setTimeout(() => r("pending"), 200))])).resolves.toBe("done");
  });

  it("a kill ends the drain", async () => {
    const d = tmp();
    const { h } = start(`sleep 30 & echo $! > ${d}/pid`, d);
    await h.exited;
    const job = await readPid(`${d}/pid`);
    pgids.push(job);
    let drained = false;
    void h.drained!.then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(drained).toBe(false); // negative control: still draining while the job lives
    h.kill("term");
    expect(await waitFor(() => drained, 3000)).toBe(true);
    expect(await waitFor(() => !alive(job), 2000)).toBe(true);
  }, 15_000);

  it("a job that closes its output but lives on does not keep the drain open", async () => {
    const d = tmp();
    const { h } = start(`sleep 30 >&- 2>&- & echo $! > ${d}/pid`, d);
    await h.exited;
    pgids.push(await readPid(`${d}/pid`));
    await h.drained;
  }, 15_000);
});

describe("stdin of a task with leftover jobs (#47)", () => {
  // Pin, not a regression of the drain change: Node itself destroys ChildProcess.stdin when the child exits, so the drain never keeps it open.
  it("is closed when the task exits, so a job reading it gets EOF", async () => {
    const d = tmp();
    const out: string[] = [];
    const h = runner.start({ command: `exec 3<&0; cat <&3 & echo $! > ${d}/pid`, cwd: d, stdin: true }, (c) => out.push(Buffer.from(c).toString()));
    if ("startError" in h) throw new Error(h.startError);
    pgids.push(h.pid!);
    await h.exited;
    const job = await readPid(`${d}/pid`);
    pgids.push(job);
    expect(await waitFor(() => !alive(job), 3000)).toBe(true);
  }, 15_000);
});
