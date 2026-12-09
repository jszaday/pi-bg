// #47 at the startTask level: output after the exit keeps reaching the log, the log closes when the runner's drain ends, and shutdown ends a drain.
import { describe, expect, it } from "vitest";
import type { ExitInfo, LogWriter, OutputSink, ProcessHandle, ProcessRunner, TaskSpec } from "../../src/contract.js";
import { commandTail, registerBgTools } from "../../src/pi/bg-tools.js";
import { killAll } from "../../src/pi/lifecycle.js";
import { MAX_FINISHED_RUNTIME } from "../../src/pi/runtime.js";
import { startTask } from "../../src/pi/start-task.js";
import { makeHarness } from "./w6a-services.js";

const spec = (command: string): TaskSpec => ({ command, cwd: "/", hardTimeoutMs: null, bgTimeoutMs: null, notify: "done", startInBackground: true });
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

/** A runner whose tasks exit on demand and whose drain ends on demand (or on kill). */
function drainRunner() {
  const tasks: { sink: OutputSink; exit: (i?: ExitInfo) => void; endDrain: () => void; kills: string[] }[] = [];
  const runner: ProcessRunner = {
    capabilities: { pid: true, splitStreams: true, gracefulTerm: true },
    start(_spec, sink): ProcessHandle {
      let exit!: (i: ExitInfo) => void;
      let endDrain!: () => void;
      const exited = new Promise<ExitInfo>((r) => (exit = r));
      const drained = new Promise<void>((r) => (endDrain = r));
      const kills: string[] = [];
      tasks.push({ sink, exit: (i = { code: 0, signal: null }) => exit(i), endDrain, kills });
      return { pid: 20_000 + tasks.length, exited, drained, kill: (sig) => { kills.push(sig); endDrain(); } };
    },
  };
  return { runner, tasks };
}

function setup() {
  const h = makeHarness();
  const closes: string[] = [];
  const open = h.logs.open.bind(h.logs);
  h.logs.open = (id) => {
    const w = open(id);
    if ("error" in w) return w;
    const close = w.close.bind(w);
    return { path: w.path, get degraded() { return w.degraded; }, write: (c, s) => w.write(c, s), close: async () => { closes.push(id); await close(); } } as LogWriter;
  };
  const d = drainRunner();
  h.s.runner = () => d.runner;
  registerBgTools(h.pi.asExtensionAPI(), h.s);
  return { h, closes, ...d };
}
const enc = (t: string) => new TextEncoder().encode(t);

describe("startTask with a draining runner (#47)", () => {
  it("closes the log only when the drain ends, and logs what arrives in between; the task is already exited", async () => {
    const { h, closes, tasks } = setup();
    const r = startTask(h.s, spec("a"));
    if (!r.ok) throw new Error(r.message);
    tasks[0].sink(enc("early\n"), "stdout");
    tasks[0].exit();
    await h.flush();
    expect(h.s.registry.get("bg1")?.state).toBe("exited");
    expect(closes).toEqual([]); // negative control: not closed at exit
    tasks[0].sink(enc("late\n"), "stdout");
    expect(h.logs.contents("bg1")).toBe("early\nlate\n");
    expect(h.s.registry.get("bg1")?.totalBytes).toBe(11); // output after the end still counts
    tasks[0].endDrain();
    await h.flush();
    expect(closes).toEqual(["bg1"]);
  });

  it("holds eviction back while a task drains, keeps logging, and evicts it once the drain ends", async () => {
    const { h, tasks } = setup();
    const first = startTask(h.s, spec("server"));
    if (!first.ok) throw new Error(first.message);
    tasks[0].exit();
    await h.flush();
    for (let i = 0; i < MAX_FINISHED_RUNTIME + 1; i++) {
      const r = startTask(h.s, spec(`t${i}`));
      if (!r.ok) throw new Error(r.message);
      tasks[i + 1].exit();
      tasks[i + 1].endDrain();
      await h.flush();
    }
    expect(h.s.runtime.get("bg1")?.evicted).toBeUndefined(); // negative control: the ring stays while the log may still fail
    tasks[0].sink(enc("late\n"), "stdout");
    expect(h.logs.contents("bg1")).toBe("late\n");
    h.logs.failWrites("disk full");
    tasks[0].sink(enc("lost-from-log\n"), "stdout");
    expect(h.s.registry.get("bg1")?.logDegraded).toBe(true);
    expect(sc(await h.pi.callTool("bg_output", { id: "bg1" })).output).toBe("late\nlost-from-log"); // the ring still answers
    tasks[0].endDrain();
    await h.flush();
    expect(h.s.runtime.get("bg1")?.evicted).toBeUndefined(); // a degraded log is never evicted from
  });

  it("evicts a finished task right after its drain ends", async () => {
    const { h, tasks } = setup();
    const first = startTask(h.s, spec("server"));
    if (!first.ok) throw new Error(first.message);
    tasks[0].exit();
    await h.flush();
    for (let i = 0; i < MAX_FINISHED_RUNTIME + 1; i++) {
      const r = startTask(h.s, spec(`t${i}`));
      if (!r.ok) throw new Error(r.message);
      tasks[i + 1].exit();
      tasks[i + 1].endDrain();
      await h.flush();
    }
    tasks[0].endDrain();
    await h.flush();
    expect(h.s.runtime.get("bg1")?.evicted).toBe(true);
  });

  it("bg_output withholds a half-written last line of an exited task while it drains, and releases it afterwards", async () => {
    const { h, tasks } = setup();
    const r = startTask(h.s, spec("a"));
    if (!r.ok) throw new Error(r.message);
    tasks[0].sink(enc("one\ntw"), "stdout");
    tasks[0].exit();
    await h.flush();
    expect(sc(await h.pi.callTool("bg_output", { id: "bg1", since: 0 })).output).toBe("one");
    tasks[0].endDrain();
    await h.flush();
    expect(sc(await h.pi.callTool("bg_output", { id: "bg1", since: 0 })).output).toBe("one\ntw");
  });

  it("a task that still drains among many finished ones keeps withholding its half-written line (bg_output and tail)", async () => {
    const { h, tasks } = setup();
    const first = startTask(h.s, spec("server"));
    if (!first.ok) throw new Error(first.message);
    tasks[0].sink(enc("one\ntw"), "stdout");
    tasks[0].exit();
    await h.flush();
    for (let i = 0; i < MAX_FINISHED_RUNTIME + 1; i++) {
      const r = startTask(h.s, spec(`t${i}`));
      if (!r.ok) throw new Error(r.message);
      tasks[i + 1].exit();
      tasks[i + 1].endDrain();
      await h.flush();
    }
    const a = sc(await h.pi.callTool("bg_output", { id: "bg1", since: 0 }));
    expect(a.output).toBe("one");
    tasks[0].sink(enc("o\n"), "stdout");
    const b = sc(await h.pi.callTool("bg_output", { id: "bg1", since: a.next_cursor }));
    expect(b.output).toBe("two");
    tasks[0].sink(enc("par"), "stdout");
    expect(await commandTail(h.s, h.s.registry.get("bg1")!, 5)).toEqual(["one", "two"]);
  });

  it("shutdown ends the drain of an exited task by killing its group", async () => {
    const { h, closes, tasks } = setup();
    const r = startTask(h.s, spec("a"));
    if (!r.ok) throw new Error(r.message);
    tasks[0].exit();
    await h.flush();
    expect(tasks[0].kills).toEqual([]);
    await killAll(h.s, () => undefined);
    await h.flush();
    expect(tasks[0].kills).toContain("kill");
    expect(closes).toEqual(["bg1"]);
  });
});
