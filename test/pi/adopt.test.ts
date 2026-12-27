// Issue #46: bg_adopt, the adoption window and the leftovers policy, over the fakes (fake clock, fake process table).
import { describe, expect, it } from "vitest";
import { leftoversText } from "../../src/core/format.js";
import type { Leftover, Task } from "../../src/contract.js";
import { installAdoptionHooks, openLeftoverWindow, reportDelivered, windowsFor } from "../../src/pi/adopt.js";
import { registerBgTools } from "../../src/pi/bg-tools.js";
import { killAll } from "../../src/pi/lifecycle.js";
import { FakeProcTable } from "../fakes/proctable.js";
import { makeHarness, type Harness } from "./w6a-services.js";

const exit0 = { code: 0, signal: null };
const left = (pid: number, kind: Leftover["kind"] = "group"): Leftover => ({ pid, start: `s${pid}`, pgid: 10_000, kind, command: `sleep ${pid}` });

interface Env {
  h: Harness;
  procs: FakeProcTable;
  original: Task;
  turn(): Promise<void>;
  adopt(pid: number, id?: string): Promise<{ ok: true; text: string; structured: Record<string, unknown> } | { ok: false; error: string }>;
}

/** A finished task `bg1` that left `leftovers`, registered the way the starter does after its exit scan. */
async function setup(leftovers: Leftover[], opts: { policy?: "report" | "stop"; notify?: "off" | "error" | "done"; log?: boolean; identify?: boolean; unreported?: boolean; pollMs?: number } = {}): Promise<Env> {
  const h = makeHarness();
  const procs = new FakeProcTable();
  for (const l of leftovers) procs.add(l.pid, l.start);
  h.s.identify = opts.identify === false ? null : procs.identify;
  h.s.signalPid = procs.signalPid;
  if (opts.pollMs !== undefined) h.s.identifyPollMs = opts.pollMs;
  h.config.leftovers = opts.policy ?? "report";
  registerBgTools(h.pi.asExtensionAPI(), h.s);
  installAdoptionHooks(h.pi.asExtensionAPI(), h.s);
  h.start("sleep 300 &", [{ at: 0, chunk: "started\n", exit: exit0 }], { notify: opts.notify ?? "done", log: opts.log });
  await h.flush();
  const done = h.s.registry.dispatch("bg1", { type: "leftovers", leftovers });
  openLeftoverWindow(h.s, done);
  if (!opts.unreported) reportDelivered(h.s, "bg1"); // the report was built into a result or a notification
  return {
    h,
    procs,
    original: done,
    turn: async () => {
      await h.pi.emit("turn_start", {});
      await h.pi.emit("turn_end", {});
    },
    adopt: async (pid, id = "bg1") => {
      try {
        const r = await h.pi.callTool("bg_adopt", { id, pid });
        return { ok: true, text: (r.content[0] as { text: string }).text, structured: r.structuredContent as Record<string, unknown> };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
  };
}

describe("bg_adopt", () => {
  it("adopts a group leftover: new running task with the pid, the original's log and an unknown exit code", async () => {
    const e = await setup([left(7)]);
    const r = await e.adopt(7);
    expect(r).toMatchObject({ ok: true, structured: { task_id: "bg2", from: "bg1", pid: 7, state: "background", output: "log" } });
    const t = e.h.s.registry.get("bg2")!;
    expect(t.state).toBe("background");
    expect(t.pid).toBe(7);
    expect(t.logPath).toBe(e.original.logPath);
    expect(t.spec.adopted).toEqual({ from: "bg1", output: "log" });
    expect(e.procs.signals).toEqual([]); // adopting sends nothing
  });

  it("reads the adopted job's output from the original task's log", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    const r = await e.h.pi.callTool("bg_output", { id: "bg2" });
    expect((r.structuredContent as { output: string }).output).toContain("started");
  });

  it("an escaped process is adopted with no output, and bg_output says so", async () => {
    const e = await setup([left(8, "escaped")]);
    const r = await e.adopt(8);
    expect(r).toMatchObject({ ok: true, structured: { output: "unavailable" } });
    expect((r as { text: string }).text).toContain("unavailable");
    expect(e.h.s.registry.get("bg2")!.logPath).toBeUndefined();
    const out = await e.h.pi.callTool("bg_output", { id: "bg2" });
    expect((out.content[0] as { text: string }).text).toContain("no output for it");
  });

  it("detects the exit by watching the pid: exited, exit code unknown, and says so", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    e.procs.remove(7);
    e.h.clock.advance(500);
    await e.h.flush();
    const t = e.h.s.registry.get("bg2")!;
    expect(t.state).toBe("exited");
    expect(t.exitCode).toBeNull();
    const st = await e.h.pi.callTool("bg_status", { id: "bg2" });
    expect((st.content[0] as { text: string }).text).toContain("exit code unknown");
  });

  it("negative control: while the pid and start time match, the task keeps running through many polls", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    e.h.clock.advance(5000);
    await e.h.flush();
    expect(e.h.s.registry.get("bg2")!.state).toBe("background");
  });

  it("a pid reused by another process ends the adopted task and is never signalled", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    e.procs.reuse(7, "other");
    e.h.clock.advance(500);
    await e.h.flush();
    expect(e.h.s.registry.get("bg2")!.state).toBe("exited");
    await e.h.pi.callTool("bg_kill", { id: "bg2" }).catch(() => undefined);
    expect(e.procs.signals).toEqual([]);
    expect(e.procs.alive(7)).toBe(true);
  });

  it("bg_kill sends TERM once and the task ends killed", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    const p = e.h.pi.callTool("bg_kill", { id: "bg2" });
    await e.h.flush();
    e.h.clock.advance(500);
    const r = await p;
    expect((r.structuredContent as { killed: string[] }).killed).toEqual(["bg2"]);
    expect(e.procs.signals).toEqual([{ pid: 7, signal: "SIGTERM" }]);
    expect(e.h.s.registry.get("bg2")!.state).toBe("killed");
    expect(e.procs.alive(7)).toBe(false);
  });

  it("bg_kill escalates to SIGKILL after the grace period for a process that ignores TERM", async () => {
    const e = await setup([left(7)]);
    e.procs.add(7, "s7", { ignoresTerm: true });
    await e.adopt(7);
    const p = e.h.pi.callTool("bg_kill", { id: "bg2" });
    await e.h.flush();
    e.h.clock.advance(3000);
    e.h.clock.advance(500);
    await p;
    expect(e.procs.signals.map((x) => x.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(e.h.s.registry.get("bg2")!.state).toBe("killed");
  });

  it("shutdown stops an adopted escaped process, once, and never signals its pid as a process group", async () => {
    const e = await setup([left(8, "escaped")]);
    await e.adopt(8);
    const groups: number[] = [];
    const p = killAll(e.h.s, (g) => groups.push(g));
    await e.h.flush();
    e.h.clock.advance(500);
    await p;
    expect(e.procs.signals).toEqual([{ pid: 8, signal: "SIGTERM" }]); // once: the process exited on TERM, and the hard-kill path found it gone
    expect(e.procs.alive(8)).toBe(false);
    expect(groups).not.toContain(8);
    expect(e.h.s.registry.get("bg2")!.state).toBe("killed");
  });
});

describe("bg_adopt refusals (cause and action in every message)", () => {
  const expectRefusal = (r: Awaited<ReturnType<Env["adopt"]>>, cause: RegExp) => {
    expect(r.ok).toBe(false);
    const m = (r as { error: string }).error;
    expect(m).toMatch(cause);
    expect(m).toMatch(/Action: \S/);
  };

  it("unknown task id", async () => {
    const e = await setup([left(7)]);
    expectRefusal(await e.adopt(7, "bg9"), /No task bg9/);
  });

  it("a pid the task never reported", async () => {
    const e = await setup([left(7)]);
    expectRefusal(await e.adopt(99), /pid 99 was not reported as outliving bg1 \(reported: 7\)/);
    expect(e.h.s.registry.list()).toHaveLength(1);
  });

  it("an already adopted pid, naming the adopting task", async () => {
    const e = await setup([left(7)]);
    expect((await e.adopt(7)).ok).toBe(true);
    expectRefusal(await e.adopt(7), /already adopted as bg2/);
    expect(e.h.s.registry.list()).toHaveLength(2);
  });

  it("the pid is gone", async () => {
    const e = await setup([left(7)]);
    e.procs.remove(7);
    expectRefusal(await e.adopt(7), /already exited/);
    expect(e.h.s.registry.list()).toHaveLength(1);
    // the claim was released: a live process of the same pid could still be adopted if it matched
    e.procs.add(7, "s7");
    expect((await e.adopt(7)).ok).toBe(true);
  });

  it("the pid was reused: refused, and the new owner is not signalled", async () => {
    const e = await setup([left(7)]);
    e.procs.reuse(7, "someone-else");
    expectRefusal(await e.adopt(7), /different process/);
    expect(e.procs.signals).toEqual([]);
    expect(e.h.s.registry.list()).toHaveLength(1);
  });

  it("the process table cannot be read", async () => {
    const e = await setup([left(7)]);
    e.procs.unreadable = true;
    expectRefusal(await e.adopt(7), /Could not read the process table/);
    expect(e.h.s.registry.list()).toHaveLength(1);
  });

  it("no identity support on this platform", async () => {
    const e = await setup([left(7)], { identify: false });
    expectRefusal(await e.adopt(7), /cannot read process identities/);
  });

  it("the window closed: after the agent's next turn (policy report: the process still runs)", async () => {
    const e = await setup([left(9)]);
    await e.h.pi.emit("turn_end", {}); // the turn that was running at report time ends: still open
    await e.h.pi.emit("turn_start", {}); // the agent's next turn
    await e.h.pi.emit("turn_end", {});
    expectRefusal(await e.adopt(9), /window .* has closed/);
    expect(e.procs.alive(9)).toBe(true);
  });

  it("negative control: during the agent's next turn the window is still open", async () => {
    const e = await setup([left(7)]);
    await e.h.pi.emit("turn_start", {});
    expect((await e.adopt(7)).ok).toBe(true);
  });

  it("the window closed under stop with the report never shown: the message does not claim a stop, and nothing was signalled", async () => {
    const e = await setup([left(7)], { policy: "stop", unreported: true });
    e.h.clock.advance(60_000);
    const r = await e.adopt(7);
    expectRefusal(r, /had not reached the agent/);
    expect((r as { error: string }).error).not.toMatch(/process was stopped/);
    expect(e.procs.signals).toEqual([]);
    expect(e.procs.alive(7)).toBe(true);
  });

  it("the window closed under stop: the message says the process was stopped", async () => {
    const e = await setup([left(7)], { policy: "stop" });
    await e.h.pi.emit("turn_start", {});
    await e.h.pi.emit("turn_end", {});
    expectRefusal(await e.adopt(7), /leftovers setting is stop/);
  });

  it("the running-task limit refuses and releases the claim", async () => {
    const e = await setup([left(7)]);
    e.h.config.maxRunningTasks = 0;
    expectRefusal(await e.adopt(7), /background tasks are running/);
    e.h.config.maxRunningTasks = 16;
    expect((await e.adopt(7)).ok).toBe(true);
  });
});

describe("the adoption window", () => {
  it("an unreported window (no result or notification carried the pids) is bounded by a timer, not by turns", async () => {
    const e = await setup([left(7)], { unreported: true });
    for (let i = 0; i < 2; i++) {
      await e.h.pi.emit("turn_start", {});
      await e.h.pi.emit("turn_end", {});
    }
    expect((await e.adopt(7)).ok).toBe(true); // turns do not close it
    const e2 = await setup([left(9)], { unreported: true });
    e2.h.clock.advance(59_999);
    expect(e2.procs.alive(9)).toBe(true);
    e2.h.clock.advance(1);
    expect((await e2.adopt(9)) as { ok: boolean }).toMatchObject({ ok: false });
  });

  it("a reported window ends with the agent's next turn, not the timer", async () => {
    const e = await setup([left(7)]);
    e.h.clock.advance(120_000);
    expect((await e.adopt(7)).ok).toBe(true);
  });
});

describe("leftovers policy when the window closes", () => {
  const closeWindow = async (e: Env) => {
    await e.h.pi.emit("turn_start", {});
    await e.h.pi.emit("turn_end", {});
    await e.h.pi.emit("turn_start", {});
    await e.h.pi.emit("turn_end", {});
  };
  // The turn in progress at report time does not count: the window closes with the first turn that starts after it opened.
  const closeAfterReport = async (e: Env) => {
    await e.h.pi.emit("turn_start", {});
    await e.h.pi.emit("turn_end", {});
  };

  it("report (default): nothing is signalled", async () => {
    const e = await setup([left(7), left(8, "escaped")]);
    await closeAfterReport(e);
    e.h.clock.advance(10_000);
    expect(e.procs.signals).toEqual([]);
    expect(e.procs.alive(7) && e.procs.alive(8)).toBe(true);
  });

  it("stop: TERM at the close, KILL after kill.termGraceMs for a process that ignores TERM; each only if still the same process", async () => {
    const e = await setup([left(7), left(8, "escaped")], { policy: "stop" });
    e.procs.add(8, "s8", { ignoresTerm: true });
    await closeAfterReport(e);
    expect(e.procs.signals.map((x) => `${x.pid}:${x.signal}`).sort()).toEqual(["7:SIGTERM", "8:SIGTERM"]);
    e.h.clock.advance(2999);
    expect(e.procs.signals).toHaveLength(2);
    e.h.clock.advance(1);
    await e.h.flush();
    expect(e.procs.signals.map((x) => `${x.pid}:${x.signal}`)).toContain("8:SIGKILL");
    expect(e.procs.alive(7) || e.procs.alive(8)).toBe(false);
    expect(e.h.ui.msgs.some((m) => /Stopped 2 process\(es\) left by bg1/.test(m))).toBe(true);
  });

  it("stop: an adopted leftover is not stopped, the unadopted one is", async () => {
    const e = await setup([left(7), left(8)], { policy: "stop" });
    expect((await e.adopt(7)).ok).toBe(true);
    await closeAfterReport(e);
    expect(e.procs.signals).toEqual([{ pid: 8, signal: "SIGTERM" }]);
    expect(e.procs.alive(7)).toBe(true);
    expect(e.h.s.registry.get("bg2")!.state).toBe("background");
  });

  it("stop: a pid reused before the window closes is not signalled", async () => {
    const e = await setup([left(7)], { policy: "stop" });
    e.procs.reuse(7, "other");
    await closeAfterReport(e);
    e.h.clock.advance(5000);
    expect(e.procs.signals).toEqual([]);
    expect(e.procs.alive(7)).toBe(true);
  });

  it("stop: an unreadable process table sends nothing and warns with cause and action", async () => {
    const e = await setup([left(7)], { policy: "stop" });
    e.procs.unreadable = true;
    await closeAfterReport(e);
    await e.h.flush();
    expect(e.procs.signals).toEqual([]);
    expect(e.h.ui.msgs.some((m) => /Could not read the process table to check pid 7/.test(m) && /Action:/.test(m))).toBe(true);
  });

  it("stop never stops a leftover whose pid was not shown to the agent: not at the timer, not after turns", async () => {
    const e = await setup([left(7)], { policy: "stop", unreported: true });
    await closeWindow(e);
    e.h.clock.advance(120_000);
    await e.h.flush();
    expect(e.procs.signals).toEqual([]);
    expect(e.procs.alive(7)).toBe(true);
    // the same setup with the report delivered does stop it (the negative control for the line above)
    const e2 = await setup([left(7)], { policy: "stop" });
    await closeAfterReport(e2);
    expect(e2.procs.signals).toEqual([{ pid: 7, signal: "SIGTERM" }]);
  });

  it("the setting is read when the window closes", async () => {
    const e = await setup([left(7)], { policy: "report" });
    e.h.config.leftovers = "stop";
    await closeAfterReport(e);
    expect(e.procs.signals).toHaveLength(1);
  });
});

describe("leftover report text", () => {
  it("names bg_adopt with the task id", async () => {
    const e = await setup([left(7)]);
    const st = await e.h.pi.callTool("bg_status", { id: "bg1" });
    expect((st.content[0] as { text: string }).text).toContain("bg_adopt (id bg1 and the pid)");
  });
});

describe("the report says what the leftovers policy will do (#74)", () => {
  const status = async (e: Env): Promise<string> => ((await e.h.pi.callTool("bg_status", { id: "bg1" })).content[0] as { text: string }).text;
  const survives = /survives bg_kill and shutdown|killed at session end/;

  it("stop, report delivered: not adopted means stopped at the end of the next turn, then of this turn, then it has been acted on", async () => {
    const e = await setup([left(7), left(8, "escaped")], { policy: "stop" });
    let text = await status(e);
    expect(text).toContain("stops every process listed here that is not adopted, escaped ones included, when your next turn ends");
    expect(text).toContain("bg_adopt (id bg1 and the pid)");
    expect(text).not.toMatch(survives);
    await e.h.pi.emit("turn_start", {});
    text = await status(e);
    expect(text).toContain("when this turn ends");
    expect(text).not.toContain("next turn");
    await e.h.pi.emit("turn_end", {});
    text = await status(e);
    expect(text).toContain("tried to stop those not adopted");
    expect(text).not.toContain("bg_adopt (id");
    expect(text).not.toMatch(survives);
  });

  it("stop, report never delivered: the status does not claim a stop, while the window is open and after it closed", async () => {
    const e = await setup([left(7)], { policy: "stop", unreported: true });
    let text = await status(e);
    expect(text).toContain("a status view does not count");
    expect(text).not.toContain("to you");
    expect(text).toContain("within 60 s of the task ending");
    expect(text).not.toContain("when your next turn ends");
    e.h.clock.advance(60_000);
    text = await status(e);
    expect(text).toContain("has not stopped them and they may still be running");
    expect(text).toContain("kill <pid>");
    expect(text).not.toContain("bg_adopt (id");
    expect(e.procs.signals).toEqual([]);
  });

  it("stop, every listed pid adopted: the status says so and never tells the agent to kill them, before and after the window and a reload", async () => {
    const e = await setup([left(7), left(8, "escaped")], { policy: "stop" });
    await e.adopt(7);
    await e.adopt(8);
    const check = async (): Promise<void> => {
      const text = await status(e);
      expect(text).toContain("every process listed here was adopted");
      expect(text).not.toMatch(/kill <pid>|may still be running|tried to stop/);
    };
    await check();
    await e.turn();
    await e.turn();
    await check();
    await e.h.pi.emit("session_shutdown", {}); // a reload drops the windows and keeps the adopted tasks
    await check();
    expect(e.procs.signals).toEqual([]);
  });

  it("negative control: with one of two adopted, a closed window still says the other was acted on", async () => {
    const e = await setup([left(7), left(8)], { policy: "stop" });
    await e.adopt(7);
    await e.turn();
    await e.turn();
    const text = await status(e);
    expect(text).toContain("tried to stop those not adopted");
    expect(text).not.toContain("every process listed here was adopted");
  });

  it.each(["a refused signal", "an unreadable process table"])("stop, %s: neither the status nor bg_adopt claims the process was signalled or stopped", async (why) => {
    const e = await setup([left(7)], { policy: "stop" });
    if (why === "a refused signal") e.h.s.signalPid = () => { throw new Error("EPERM"); };
    else e.h.s.identify = () => "unknown";
    await e.turn();
    await e.turn();
    await e.h.flush();
    expect(e.procs.alive(7)).toBe(true);
    const text = await status(e);
    expect(text).toContain("tried to stop");
    expect(text).toContain("kill -0 <pid>");
    expect(text).not.toMatch(/has signalled|was stopped/);
    const r = await e.adopt(7);
    expect((r as { error: string }).error).toContain("tried to stop");
    expect((r as { error: string }).error).toContain("kill -0 7");
    expect((r as { error: string }).error).not.toMatch(/was stopped/);
  });

  it("negative control: under report the status keeps its text", async () => {
    const e = await setup([left(7), left(8, "escaped")]);
    expect(await status(e)).toContain(leftoversText([left(7), left(8, "escaped")], "bg1"));
    expect(await status(e)).toMatch(survives);
  });
});

describe("identity polling cost and bg_kill on an unverifiable process", () => {
  it("where reads are expensive the poll interval is long, and a signal speeds it up so bg_kill still ends promptly", async () => {
    const e = await setup([left(7)], { pollMs: 5000 });
    await e.adopt(7);
    e.procs.remove(7);
    e.h.clock.advance(4999);
    await e.h.flush();
    expect(e.h.s.registry.get("bg2")!.state).toBe("background"); // not yet noticed (negative control for the short interval)
    e.h.clock.advance(1);
    await e.h.flush();
    expect(e.h.s.registry.get("bg2")!.state).toBe("exited");

    const e2 = await setup([left(7)], { pollMs: 5000 });
    await e2.adopt(7);
    const p = e2.h.pi.callTool("bg_kill", { id: "bg2" });
    await e2.h.flush();
    e2.h.clock.advance(500);
    const r = await p;
    expect((r.structuredContent as { killed: string[] }).killed).toEqual(["bg2"]);
  });

  it("an unreadable process table: bg_kill sends nothing and says why, with the task left running", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    e.procs.unreadable = true;
    const r = await e.h.pi.callTool("bg_kill", { id: "bg2" });
    const failed = (r.structuredContent as { killed: string[]; failed: { id: string; error: string }[] });
    expect(failed.killed).toEqual([]);
    expect(failed.failed).toHaveLength(1);
    expect(failed.failed[0].error).toMatch(/no signal was sent/);
    expect(failed.failed[0].error).toMatch(/Action: /);
    expect(failed.failed[0].error).not.toMatch(/SIGTERM|grace/);
    expect(e.procs.signals).toEqual([]);
    expect(e.h.s.registry.get("bg2")!.state).toBe("background");
    expect(e.h.s.registry.get("bg2")!.killCause).toBeUndefined();
    e.procs.unreadable = false; // negative control: once readable, the same call stops it
    const p = e.h.pi.callTool("bg_kill", { id: "bg2" });
    await e.h.flush();
    e.h.clock.advance(500);
    expect(((await p).structuredContent as { killed: string[] }).killed).toEqual(["bg2"]);
  });
});

describe("output texts are truthful about the original task's log", () => {
  it("adopting a group job says its later output keeps being appended to the log, with no SIGPIPE or 'not captured' claim", async () => {
    const e = await setup([left(7)]);
    const r = (await e.adopt(7)) as { text: string };
    expect(r.text).toMatch(/keeps being appended/);
    expect(r.text).toMatch(/holds the original task's stdout or stderr/);
    expect(r.text).not.toMatch(/SIGPIPE|not captured|ends at/);
    const st = await e.h.pi.callTool("bg_status", { id: "bg2" });
    const text = (st.content[0] as { text: string }).text;
    expect(text).toMatch(/keeps being appended/);
    expect(text).not.toMatch(/SIGPIPE|not captured|ends at/);
  });
  it("the leftover report no longer says a printing job is killed", async () => {
    expect(leftoversText([left(7)], "bg1")).not.toMatch(/SIGPIPE|no output/);
    // Where a job's later output goes is in the bg_adopt description (next test), not repeated in every report (#52).
  });
  it("the tool description carries the log behavior", async () => {
    const e = await setup([left(7)]);
    const d = (e.h.pi.tools.get("bg_adopt") as { description: string }).description;
    expect(d).toMatch(/keeps being appended/);
    expect(d).not.toMatch(/SIGPIPE|not captured/);
    expect(d).toMatch(/only that pid, not its children/);
  });
});

describe("review findings (Greptile round 1)", () => {
  it("a failed identity read does not end the exit watch: the exit is noticed once reads recover", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    e.procs.unreadable = true;
    e.h.clock.advance(2000); // several unreadable polls
    await e.h.flush();
    expect(e.h.s.registry.get("bg2")!.state).toBe("background");
    e.procs.remove(7);
    e.procs.unreadable = false;
    e.h.clock.advance(500);
    await e.h.flush();
    expect(e.h.s.registry.get("bg2")!.state).toBe("exited");
  });

  it("bg_status shows the original log's tail for an adopted group job (the empty ring is not preferred)", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    const st = await e.h.pi.callTool("bg_status", { id: "bg2" });
    expect((st.content[0] as { text: string }).text).toContain("started");
  });

  it("stop policy: a refused signal (EPERM) is not reported as a stop, and the operator is told", async () => {
    const e = await setup([left(7)], { policy: "stop" });
    e.procs.signalError = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    await e.h.pi.emit("turn_start", {});
    await e.h.pi.emit("turn_end", {});
    await e.h.flush();
    expect(e.h.ui.msgs.some((m) => /Stopped \d process/.test(m))).toBe(false);
    expect(e.h.ui.msgs.some((m) => /Could not signal pid 7: EPERM/.test(m) && /Action:/.test(m))).toBe(true);
    expect(e.procs.alive(7)).toBe(true);
  });

  it("bg_kill on an adopted task whose signal is refused says so and the task keeps running", async () => {
    const e = await setup([left(7)]);
    await e.adopt(7);
    e.procs.signalError = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    const p = e.h.pi.callTool("bg_kill", { id: "bg2" });
    await e.h.flush();
    e.h.clock.advance(6000);
    const r = await p;
    expect((r.structuredContent as { killed: string[] }).killed).toEqual([]);
    expect(e.h.ui.msgs.some((m) => /Could not signal pid 7: EPERM/.test(m))).toBe(true);
    expect(e.procs.alive(7)).toBe(true);
  });
});

describe("review findings (Greptile round 2)", () => {
  it("keepOnReload: a window opened through the old instance's Services is found, and acted on, by the new instance", async () => {
    const e = await setup([left(7)], { policy: "report", unreported: true });
    // The new instance: new Services around the same registry and runtime, with its own config (stop) and hooks.
    const s2 = { ...e.h.s, config: () => ({ ...e.h.config, leftovers: "stop" as const }) };
    const pi2 = new (await import("../fakes/index.js")).FakePi();
    installAdoptionHooks(pi2.asExtensionAPI(), s2);
    reportDelivered(s2, "bg1");
    expect(windowsFor(s2)).toBe(windowsFor(e.h.s)); // shared by registry
    await pi2.emit("turn_start", {});
    await pi2.emit("turn_end", {});
    expect(e.procs.signals).toEqual([{ pid: 7, signal: "SIGTERM" }]); // the new instance's setting applied
  });

  it("a small kill.termGraceMs: bg_kill with KILL on an adopted task is reported killed, not failed", async () => {
    const e = await setup([left(7)]);
    e.h.config.kill.termGraceMs = 100;
    await e.adopt(7);
    const p = e.h.pi.callTool("bg_kill", { id: "bg2", signal: "KILL" });
    await e.h.flush();
    for (let t = 0; t < 167; t += 10) { // the whole kill bound for a 100 ms grace, in steps so the exit can resolve between timers
      e.h.clock.advance(10);
      await e.h.flush();
    }
    const r = await p;
    expect((r.structuredContent as { killed: string[]; failed: unknown[] })).toMatchObject({ killed: ["bg2"], failed: [] });
  });

  it("after a failed kill attempt the identity poll returns to the normal interval (no fast polling forever)", async () => {
    const e = await setup([left(7)]);
    e.h.config.kill.termGraceMs = 100; // fast interval 25 ms
    let reads = 0;
    const base = e.h.s.identify!;
    e.h.s.identify = (pid, start) => (reads++, base(pid, start));
    await e.adopt(7);
    e.procs.signalError = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    const p = e.h.pi.callTool("bg_kill", { id: "bg2" });
    await e.h.flush();
    for (let t = 0; t < 400; t += 10) {
      e.h.clock.advance(10);
      await e.h.flush();
    }
    await p;
    const before = reads;
    for (let t = 0; t < 5000; t += 10) { // long after the kill attempt: about 10 normal 500 ms reads, not 200 fast ones
      e.h.clock.advance(10);
      await e.h.flush();
    }
    expect(reads - before).toBeLessThanOrEqual(15);
  });

  it("bg_output returns the original log's last line even without a newline (the log is complete)", async () => {
    const h = makeHarness();
    const procs = new FakeProcTable().add(7, "s7");
    h.s.identify = procs.identify;
    h.s.signalPid = procs.signalPid;
    registerBgTools(h.pi.asExtensionAPI(), h.s);
    h.start("printf ready &", [{ at: 0, chunk: "line1\nready", exit: exit0 }]);
    await h.flush();
    openLeftoverWindow(h.s, h.s.registry.dispatch("bg1", { type: "leftovers", leftovers: [left(7)] }));
    await h.pi.callTool("bg_adopt", { id: "bg1", pid: 7 });
    const r = await h.pi.callTool("bg_output", { id: "bg2" });
    expect((r.structuredContent as { output: string }).output).toBe("line1\nready");
    // negative control: the same unterminated line of a RUNNING task stays withheld
    h.start("printf partial", [{ at: 0, chunk: "a\npartial" }]);
    await h.flush();
    expect(((await h.pi.callTool("bg_output", { id: "bg3" })).structuredContent as { output: string }).output).toBe("a");
  });

  it("while the original task still drains (the job keeps writing to its log), the adopted task's read withholds a half-written last line", async () => {
    const h = makeHarness();
    const procs = new FakeProcTable().add(7, "s7");
    h.s.identify = procs.identify;
    h.s.signalPid = procs.signalPid;
    registerBgTools(h.pi.asExtensionAPI(), h.s);
    h.start("printf ready &", [{ at: 0, chunk: "line1\nrea", exit: exit0 }]);
    await h.flush();
    openLeftoverWindow(h.s, h.s.registry.dispatch("bg1", { type: "leftovers", leftovers: [left(7)] }));
    await h.pi.callTool("bg_adopt", { id: "bg1", pid: 7 });
    h.s.runtime.get("bg1")!.draining = true;
    expect(((await h.pi.callTool("bg_output", { id: "bg2" })).structuredContent as { output: string }).output).toBe("line1");
    delete h.s.runtime.get("bg1")!.draining; // the drain ended: the log is complete
    expect(((await h.pi.callTool("bg_output", { id: "bg2" })).structuredContent as { output: string }).output).toBe("line1\nrea");
  });
});
