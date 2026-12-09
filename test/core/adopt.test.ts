// Issue #46, pure core: identity comparison, adoption windows (fake clock) and the stop policy (fake process table).
import { describe, expect, it } from "vitest";
import type { Leftover } from "../../src/contract.js";
import { AdoptionWindows, compareIdentity, stopLeftover, WINDOW_TIMER_MS } from "../../src/core/adopt.js";
import type { ProcEntry } from "../../src/core/leftovers.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeProcTable } from "../fakes/proctable.js";

const left = (pid: number, kind: Leftover["kind"] = "group"): Leftover => ({ pid, start: `s${pid}`, pgid: 1, kind, command: `cmd${pid}` });
const entry = (over: Partial<ProcEntry> = {}): ProcEntry => ({ pid: 5, ppid: 1, pgid: 5, stat: "S", start: "s5", args: "x", ...over });

describe("compareIdentity", () => {
  it("same pid and start time is the same process", () => expect(compareIdentity(entry(), "s5")).toBe("same"));
  it("a different start time is a reused pid", () => expect(compareIdentity(entry({ start: "later" }), "s5")).toBe("reused"));
  it("no process is gone, and so is a zombie", () => {
    expect(compareIdentity(null, "s5")).toBe("gone");
    expect(compareIdentity(entry({ stat: "Z" }), "s5")).toBe("gone");
  });
});

describe("AdoptionWindows", () => {
  const make = () => {
    const clock = new FakeClock();
    const closed: { id: string; pids: number[] }[] = [];
    const w = new AdoptionWindows(clock, (id, l) => closed.push({ id, pids: l.map((x) => x.pid) }));
    return { clock, closed, w };
  };

  it("a turn window closes at the end of the first turn that started after it opened", () => {
    const { w, closed } = make();
    w.open("bg1", [left(7)], { kind: "turn" });
    w.turnEnd(); // the turn that was running when the report arrived ends: still open
    expect(closed).toEqual([]);
    expect(w.claim("bg1", 7).ok).toBe(true);
    w.release("bg1", 7);
    w.turnStart();
    expect(closed).toEqual([]);
    w.turnEnd();
    expect(closed).toEqual([{ id: "bg1", pids: [7] }]);
  });

  it("negative control: a window opened inside turn N is not closed by turn N's end; it ends with turn N+1", () => {
    const { w, closed } = make();
    w.turnStart(); // turn N starts
    w.open("bg1", [left(7)], { kind: "turn" }); // the report arrives inside turn N
    w.turnEnd(); // turn N ends: the window was not armed by a turn that started before it opened
    expect(closed).toEqual([]);
    w.turnStart();
    w.turnEnd();
    expect(closed).toHaveLength(1);
  });

  it("a timer window closes after its bound and ignores turns", () => {
    const { w, clock, closed } = make();
    w.open("bg1", [left(7)], { kind: "timer", ms: 1000 });
    w.turnStart();
    w.turnEnd();
    expect(closed).toEqual([]);
    clock.advance(999);
    expect(closed).toEqual([]);
    clock.advance(1);
    expect(closed).toEqual([{ id: "bg1", pids: [7] }]);
  });

  it("claim failures: unknown task, unknown pid, already claimed, closed window", () => {
    const { w } = make();
    expect(w.claim("bg9", 7)).toEqual({ ok: false, reason: "unknown_pid" });
    w.open("bg1", [left(7)], { kind: "turn" });
    expect(w.claim("bg1", 8)).toEqual({ ok: false, reason: "unknown_pid" });
    expect(w.claim("bg1", 7).ok).toBe(true);
    expect(w.claim("bg1", 7)).toEqual({ ok: false, reason: "already_adopted" });
    w.commit("bg1", 7, "bg2");
    expect(w.claim("bg1", 7)).toEqual({ ok: false, reason: "already_adopted", by: "bg2" });
    w.open("bg3", [left(9)], { kind: "timer", ms: 5 });
  });

  it("a closed window refuses a late claim with window_closed, not unknown_pid", () => {
    const { w, clock } = make();
    w.open("bg1", [left(7)], { kind: "timer", ms: 5 });
    clock.advance(5);
    expect(w.claim("bg1", 7)).toEqual({ ok: false, reason: "window_closed" });
  });

  it("onClose receives only the leftovers nobody claimed; an empty remainder does not call it", () => {
    const { w, clock, closed } = make();
    w.open("bg1", [left(7), left(8)], { kind: "timer", ms: 5 });
    w.claim("bg1", 7);
    w.commit("bg1", 7, "bg2");
    clock.advance(5);
    expect(closed).toEqual([{ id: "bg1", pids: [8] }]);
    w.open("bg4", [left(1)], { kind: "timer", ms: 5 });
    w.claim("bg4", 1);
    clock.advance(5);
    expect(closed).toHaveLength(1);
  });

  it("a failed adoption releases the pid; after the window closed meanwhile it is closed", () => {
    const { w, clock } = make();
    w.open("bg1", [left(7)], { kind: "timer", ms: 5 });
    w.claim("bg1", 7);
    w.release("bg1", 7);
    expect(w.claim("bg1", 7).ok).toBe(true);
    w.release("bg1", 7);
    w.claim("bg1", 7);
    clock.advance(5);
    w.release("bg1", 7);
    expect(w.claim("bg1", 7)).toEqual({ ok: false, reason: "window_closed" });
  });

  it("dispose drops windows and timers without calling onClose", () => {
    const { w, clock, closed } = make();
    w.open("bg1", [left(7)], { kind: "timer", ms: 5 });
    w.dispose();
    clock.advance(10);
    expect(closed).toEqual([]);
    expect(clock.pending()).toBe(0);
  });
});

describe("report delivery", () => {
  const make = () => {
    const clock = new FakeClock();
    const closed: { id: string; reported: boolean }[] = [];
    const w = new AdoptionWindows(clock, (id, _l, reported) => closed.push({ id, reported }));
    return { clock, closed, w };
  };

  it("an unreported window is timer-bound: turns do not close it, the timer does, and onClose says unreported", () => {
    const { w, clock, closed } = make();
    w.open("bg1", [left(7)], { kind: "timer", ms: WINDOW_TIMER_MS });
    w.turnStart();
    w.turnEnd();
    expect(closed).toEqual([]);
    clock.advance(WINDOW_TIMER_MS);
    expect(closed).toEqual([{ id: "bg1", reported: false }]);
  });

  it("markReported makes it turn-bound: the timer no longer closes it, the next full turn does, and onClose says reported", () => {
    const { w, clock, closed } = make();
    w.open("bg1", [left(7)], { kind: "timer", ms: WINDOW_TIMER_MS });
    expect(w.isReported("bg1")).toBe(false);
    w.markReported("bg1");
    expect(w.isReported("bg1")).toBe(true);
    clock.advance(WINDOW_TIMER_MS * 2);
    expect(closed).toEqual([]);
    w.turnEnd(); // the turn in progress when it was reported
    expect(closed).toEqual([]);
    w.turnStart();
    w.turnEnd();
    expect(closed).toEqual([{ id: "bg1", reported: true }]);
  });

  it("markReported on an unknown or already closed window changes nothing", () => {
    const { w, clock, closed } = make();
    w.markReported("bg9");
    w.open("bg1", [left(7)], { kind: "timer", ms: 5 });
    clock.advance(5);
    w.markReported("bg1");
    expect(w.isReported("bg1")).toBe(false);
    expect(closed).toEqual([{ id: "bg1", reported: false }]);
  });
});

describe("stopLeftover (TERM, grace, KILL, each re-verified)", () => {
  const setup = (table: FakeProcTable) => {
    const clock = new FakeClock();
    return { clock, deps: { clock, identify: table.identify, signal: table.signalPid, graceMs: 3000 } };
  };
  const run = async (clock: FakeClock, p: Promise<string>): Promise<string> => {
    await Promise.resolve();
    clock.advance(3000);
    return p;
  };

  it("TERM is enough for a process that exits on it", async () => {
    const t = new FakeProcTable().add(7, "s7");
    const { clock, deps } = setup(t);
    expect(await run(clock, stopLeftover(deps, left(7)))).toBe("stopped");
    expect(t.signals).toEqual([{ pid: 7, signal: "SIGTERM" }]);
  });

  it("a process that ignores TERM gets KILL after the grace period, not before", async () => {
    const t = new FakeProcTable().add(7, "s7", { ignoresTerm: true });
    const { clock, deps } = setup(t);
    const p = stopLeftover(deps, left(7));
    await Promise.resolve();
    clock.advance(2999);
    expect(t.signals).toEqual([{ pid: 7, signal: "SIGTERM" }]);
    clock.advance(1);
    expect(await p).toBe("killed");
    expect(t.signals.map((x) => x.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(t.alive(7)).toBe(false);
  });

  it("pid gone: nothing is sent", async () => {
    const t = new FakeProcTable();
    const { deps } = setup(t);
    expect(await stopLeftover(deps, left(7))).toBe("already_gone");
    expect(t.signals).toEqual([]);
  });

  it("pid reused before TERM: nothing is sent", async () => {
    const t = new FakeProcTable().add(7, "other");
    const { deps } = setup(t);
    expect(await stopLeftover(deps, left(7))).toBe("reused");
    expect(t.signals).toEqual([]);
    expect(t.alive(7)).toBe(true);
  });

  it("pid reused during the grace period: no KILL reaches the new owner", async () => {
    const t = new FakeProcTable().add(7, "s7", { ignoresTerm: true });
    const { clock, deps } = setup(t);
    const p = stopLeftover(deps, left(7));
    await Promise.resolve();
    t.reuse(7, "other"); // ours exited, someone else took the pid
    clock.advance(3000);
    expect(await p).toBe("stopped");
    expect(t.signals).toEqual([{ pid: 7, signal: "SIGTERM" }]);
    expect(t.alive(7)).toBe(true);
  });

  it("unreadable process table: nothing is sent, before or after the grace period", async () => {
    const t = new FakeProcTable().add(7, "s7");
    t.unreadable = true;
    const { deps } = setup(t);
    expect(await stopLeftover(deps, left(7))).toBe("unverified");
    expect(t.signals).toEqual([]);
    const t2 = new FakeProcTable().add(8, "s8", { ignoresTerm: true });
    const { clock, deps: d2 } = setup(t2);
    const p = stopLeftover(d2, left(8));
    await Promise.resolve();
    t2.unreadable = true;
    clock.advance(3000);
    expect(await p).toBe("unverified");
    expect(t2.signals).toEqual([{ pid: 8, signal: "SIGTERM" }]);
  });
});
