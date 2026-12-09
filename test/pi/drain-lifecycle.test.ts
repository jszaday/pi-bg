// #47 at the startTask level: output after the exit keeps reaching the log, the log closes when the runner's drain ends, and shutdown ends a drain.
import { describe, expect, it } from "vitest";
import type { ExitInfo, LogWriter, OutputSink, ProcessHandle, ProcessRunner, TaskSpec } from "../../src/contract.js";
import { commandTail, registerBgTools } from "../../src/pi/bg-tools.js";
import { killAll } from "../../src/pi/lifecycle.js";
import { MAX_FINISHED_RUNTIME } from "../../src/pi/runtime.js";
import { startTask } from "../../src/pi/start-task.js";
import { installAdoptionHooks, openLeftoverWindow, reportDelivered } from "../../src/pi/adopt.js";
import { MONITOR_BATCH_MS } from "../../src/core/monitor-policy.js";
import { FakeProcTable } from "../fakes/proctable.js";
import { makeHarness } from "./w6a-services.js";

const spec = (command: string): TaskSpec => ({ command, cwd: "/", hardTimeoutMs: null, bgTimeoutMs: null, notify: "done", startInBackground: true });
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

/** A runner whose tasks exit on demand and whose drain ends on demand (or on kill). */
function drainRunner() {
  const tasks: { sink: OutputSink; exit: (i?: ExitInfo) => void; endDrain: () => void; rejectDrain: (e: unknown) => void; kills: string[] }[] = [];
  const runner: ProcessRunner = {
    capabilities: { pid: true, splitStreams: true, gracefulTerm: true },
    start(_spec, sink): ProcessHandle {
      let exit!: (i: ExitInfo) => void;
      let endDrain!: () => void;
      let rejectDrain!: (e: unknown) => void;
      const exited = new Promise<ExitInfo>((r) => (exit = r));
      const drained = new Promise<void>((r, j) => { endDrain = r; rejectDrain = j; });
      const kills: string[] = [];
      tasks.push({ sink, exit: (i = { code: 0, signal: null }) => exit(i), endDrain, rejectDrain: (e) => rejectDrain(e), kills });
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

  it("counts draining finished tasks in the retention limit: only older ones over it are evicted, a draining one when its drain ends (#50)", async () => {
    const { h, tasks } = setup();
    const total = MAX_FINISHED_RUNTIME + 10;
    for (let i = 0; i < total; i++) {
      const r = startTask(h.s, spec(`t${i}`));
      if (!r.ok) throw new Error(r.message);
      tasks[i].exit();
      if (i < MAX_FINISHED_RUNTIME) tasks[i].endDrain(); // the newest 10 keep draining
      await h.flush();
    }
    const rings = () => [...h.s.runtime.values()].filter((rt) => !rt.evicted).length;
    expect(rings()).toBe(MAX_FINISHED_RUNTIME); // the 10 oldest drained ones were evicted; the draining ones are held back, not counted outside
    expect(h.s.runtime.get("bg1")?.evicted).toBe(true);
    expect(h.s.runtime.get(`bg${total}`)?.evicted).toBeUndefined(); // negative control: a draining task's ring is kept
    for (let i = MAX_FINISHED_RUNTIME; i < total; i++) tasks[i].endDrain();
    await h.flush();
    expect(rings()).toBe(MAX_FINISHED_RUNTIME);
  });

  it("a rejecting drain still clears draining, evicts and closes the log, with no unhandled rejection (#50)", async () => {
    const { h, closes, tasks } = setup();
    const unhandled: unknown[] = [];
    const on = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", on);
    try {
      const first = startTask(h.s, spec("server"));
      if (!first.ok) throw new Error(first.message);
      const rejectDrain = tasks[0].rejectDrain;
      tasks[0].exit();
      await h.flush();
      for (let i = 0; i < MAX_FINISHED_RUNTIME + 1; i++) {
        const r = startTask(h.s, spec(`t${i}`));
        if (!r.ok) throw new Error(r.message);
        tasks[i + 1].exit();
        tasks[i + 1].endDrain();
        await h.flush();
      }
      expect(h.s.runtime.get("bg1")?.draining).toBe(true);
      rejectDrain(new Error("pipe broke"));
      await h.flush();
      await new Promise((r) => setTimeout(r, 10));
      expect(h.s.runtime.get("bg1")?.draining).toBeUndefined();
      expect(h.s.runtime.get("bg1")?.evicted).toBe(true);
      expect(closes).toContain("bg1");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", on);
    }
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

describe("an adopted group job's output after the exit (#46, #47)", () => {
  /** bg1 exits leaving job pid 7 in its group; the job is adopted as bg2 and keeps writing to bg1's pipes. */
  async function adopted() {
    const x = setup();
    const procs = new FakeProcTable();
    procs.add(7, "s7");
    x.h.s.identify = procs.identify;
    x.h.s.signalPid = procs.signalPid;
    installAdoptionHooks(x.h.pi.asExtensionAPI(), x.h.s);
    const r = startTask(x.h.s, spec("srv &"));
    if (!r.ok) throw new Error(r.message);
    x.tasks[0].exit();
    await x.h.flush();
    const done = x.h.s.registry.dispatch("bg1", { type: "leftovers", leftovers: [{ pid: 7, start: "s7", pgid: 20_001, kind: "group", command: "srv" }] });
    openLeftoverWindow(x.h.s, done);
    reportDelivered(x.h.s, "bg1");
    await x.h.pi.callTool("bg_adopt", { id: "bg1", pid: 7 });
    return { ...x, procs };
  }
  const monitored = (h: ReturnType<typeof makeHarness>) => h.monitorSink.sent.map((m) => [m.batch.id, m.batch.lines]);

  it("wakes a bg_monitor started on the adopted task", async () => {
    const { h, tasks } = await adopted();
    await h.pi.callTool("bg_monitor", { id: "bg2", grep: "ready" });
    tasks[0].sink(enc("noise\nready\n"), "stdout");
    h.clock.advance(MONITOR_BATCH_MS);
    expect(monitored(h)).toEqual([["bg2", ["ready"]]]);
  });

  it("a monitor started mid-line skips the rest of that line, which began in the original task's output", async () => {
    const { h, tasks } = await adopted();
    tasks[0].sink(enc("not "), "stdout");
    await h.pi.callTool("bg_monitor", { id: "bg2", grep: "^ready$" });
    tasks[0].sink(enc("ready\nready\n"), "stdout");
    h.clock.advance(MONITOR_BATCH_MS);
    expect(monitored(h)).toEqual([["bg2", ["ready"]]]); // only the second line: the first one is "not ready"
  });

  it("falls back to the original task's ring when its log cannot be read, and says so", async () => {
    const { h, tasks } = await adopted();
    tasks[0].sink(enc("late\n"), "stdout");
    h.logs.read = async () => ({ error: "EIO" });
    const r = await h.pi.callTool("bg_output", { id: "bg2" });
    expect((r.structuredContent as { output: string; log_degraded: boolean })).toMatchObject({ output: "late", log_degraded: true });
  });

  it("stops relaying once the adopted task has ended", async () => {
    const { h, tasks, procs } = await adopted();
    await h.pi.callTool("bg_monitor", { id: "bg2" });
    procs.remove(7);
    h.clock.advance(1000); // the adopted handle's poll notices the exit
    await h.flush();
    expect(h.s.registry.get("bg2")?.state).toBe("exited");
    const before = h.monitorSink.sent.length;
    tasks[0].sink(enc("after\n"), "stdout");
    h.clock.advance(MONITOR_BATCH_MS);
    expect(h.monitorSink.sent.slice(before).filter((m) => m.batch.id === "bg2")).toEqual([]);
  });
});
