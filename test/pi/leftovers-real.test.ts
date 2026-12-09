// Issue #40: real processes. `sleep & ` stays in the task's group (reported as group); a perl `setsid` + exec (macOS has no setsid(1)) escapes it (reported as escaped
// because the sampler saw it while the shell ran). Every pid is read back and killed by pid at the end.
import { afterEach, describe, expect, it } from "vitest";
import { createOwnSpawnRunner, createProcScan, pidAlive, piShellEnv, resolveShell } from "../../src/adapters/index.js";
import type { TaskSpec } from "../../src/contract.js";
import { startTask } from "../../src/pi/start-task.js";
import { alive, cleanup, readPid, tmp, waitFor } from "../adapters/helpers.js";
import { w6bEnv, w6bFlush } from "./w6b-helpers.js";

const shell = resolveShell();
if ("error" in shell) throw new Error(shell.error);
const runner = createOwnSpawnRunner({ ...shell, env: () => piShellEnv(), termGraceMs: 300 });
const scan = createProcScan();

const pids: number[] = [];
let afterTicker: ReturnType<typeof setInterval> | undefined;
afterEach(() => {
  clearInterval(afterTicker);
  for (const p of pids.splice(0)) {
    try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  }
  cleanup();
});

const spec = (command: string, cwd: string): TaskSpec => ({ command, cwd, hardTimeoutMs: null, bgTimeoutMs: null, notify: "done", startInBackground: true });

describe.skipIf(scan === null)("leftover processes of an exited task (#40)", () => {
  it("reports the & job as group and the setsid process as escaped, and kills nothing", async () => {
    const e = w6bEnv({ runner });
    const s = { ...e.s, procs: scan, pidAlive };
    const d = tmp();
    const r = startTask(s, spec(`sleep 300 & echo $! > ${d}/g; perl -e 'use POSIX; POSIX::setsid(); exec @ARGV' sleep 301 & echo $! > ${d}/e; sleep 3`, d));
    if (!r.ok) throw new Error(r.message);
    const g = await readPid(`${d}/g`);
    pids.push(g);
    const x = await readPid(`${d}/e`);
    pids.push(x);
    // Premise check, so a platform without a working escapee fails here with its cause instead of in the report assertion.
    let pgidOfX: number | undefined;
    await waitFor(() => (scan!().then((t) => (pgidOfX = t?.find((q) => q.pid === x)?.pgid)), pgidOfX === x), 3000);
    expect(pgidOfX, "the escapee must have left the task's process group").toBe(x);
    const ticker = setInterval(() => e.clock.advance(2000), 300); // the starter samples on the (fake) clock
    afterTicker = ticker;
    expect(await waitFor(() => e.s.registry.get(r.task.id)?.state === "exited", 8000)).toBe(true);
    expect(await waitFor(() => (e.s.registry.get(r.task.id)?.leftovers?.length ?? 0) > 0, 5000)).toBe(true); // attached after the exit
    const left = e.s.registry.get(r.task.id)!.leftovers ?? [];
    expect(left.find((l) => l.pid === g)).toMatchObject({ kind: "group", pgid: r.handle.pid });
    expect(left.find((l) => l.pid === x)).toMatchObject({ kind: "escaped" });
    expect(left.every((l) => l.start.length > 0)).toBe(true);
    expect(alive(g) && alive(x)).toBe(true); // report only
    process.kill(g, "SIGKILL");
    process.kill(x, "SIGKILL");
    expect(await waitFor(() => !alive(g) && !alive(x), 3000)).toBe(true);
  }, 20_000);

  it("negative control: a task that leaves nothing reports no leftovers", async () => {
    const e = w6bEnv({ runner });
    const d = tmp();
    const r = startTask({ ...e.s, procs: scan, pidAlive }, spec("sleep 0.3", d));
    if (!r.ok) throw new Error(r.message);
    expect(await waitFor(() => e.s.registry.get(r.task.id)?.state === "exited", 5000)).toBe(true);
    await w6bFlush();
    expect(e.s.registry.get(r.task.id)!.leftovers).toBeUndefined();
  }, 10_000);

  it("Linux: the process table carries kernel start times that are stable between reads", async () => {
    if (process.platform !== "linux") return;
    const a = (await scan!())!.find((x) => x.pid === process.pid)!;
    const b = (await scan!())!.find((x) => x.pid === process.pid)!;
    expect(a.start).toMatch(/^\d+$/);
    expect(b.start).toBe(a.start);
  });
});

describe.skipIf(process.platform !== "linux")("same-session job in another group (#40 review)", () => {
  it("is reported as escaped by the session rule even though the group is empty and nothing was sampled", async () => {
    const e = w6bEnv({ runner });
    const d = tmp();
    // `set -m` gives the job its own group; the shell exits at once, so no sample ever ran and the task's group is empty.
    const r = startTask({ ...e.s, procs: scan }, spec(`set -m; sleep 302 > /dev/null 2>&1 & echo $! > ${d}/j; disown`, d));
    if (!r.ok) throw new Error(r.message);
    const j = await readPid(`${d}/j`);
    pids.push(j);
    expect(await waitFor(() => (e.s.registry.get(r.task.id)?.leftovers?.length ?? 0) > 0, 5000)).toBe(true);
    expect(e.s.registry.get(r.task.id)!.leftovers).toMatchObject([{ pid: j, kind: "escaped" }]);
  }, 15_000);

  it("negative control: with the cheap liveness precheck enabled the same job is skipped, which is why Linux does not wire it", async () => {
    const e = w6bEnv({ runner });
    const d = tmp();
    const r = startTask({ ...e.s, procs: scan, pidAlive }, spec(`set -m; sleep 303 > /dev/null 2>&1 & echo $! > ${d}/j; disown`, d));
    if (!r.ok) throw new Error(r.message);
    pids.push(await readPid(`${d}/j`));
    await r.leftoversDone;
    expect(e.s.registry.get(r.task.id)!.leftovers).toBeUndefined();
  }, 15_000);
});
