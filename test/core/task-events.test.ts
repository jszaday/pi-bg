import { describe, expect, it } from "vitest";
import type { Task, TaskSpec } from "../../src/contract.js";
import { newTask } from "../../src/core/task.js";
import { answerQuery, snapshotOf, startedEvent, transitionEvent, type BgQuery } from "../../src/core/task-events.js";

const spec = (over: Partial<TaskSpec> = {}): TaskSpec => ({
  command: "make all", cwd: "/tmp", hardTimeoutMs: null, bgTimeoutMs: 30_000, notify: "done", startInBackground: false, ...over,
});
const fg = (id = "bg1", over: Partial<TaskSpec> = {}): Task => newTask(id, spec(over), 1000);

describe("contract v1 mapping", () => {
  it("snapshot has exactly the contract fields for a running task", () => {
    expect(snapshotOf(fg())).toEqual({ id: "bg1", command: "make all", state: "foreground", startedAt: 1000 });
  });

  it("snapshot carries the label as description and the exit details of an ended task", () => {
    const t: Task = { ...fg("bg2", { label: "build" }), state: "killed", endedAt: 2000, exitCode: null, signal: "SIGTERM" };
    expect(snapshotOf(t)).toEqual({ id: "bg2", command: "make all", state: "killed", startedAt: 1000, endedAt: 2000, exitCode: null, signal: "SIGTERM", description: "build" });
  });

  it("snapshot key set is exactly the contract's (a renamed or added field fails)", () => {
    const CONTRACT_KEYS = ["command", "description", "endedAt", "exitCode", "id", "signal", "startedAt", "state"];
    const full: Task = { ...fg("bg2", { label: "x" }), state: "killed", endedAt: 2, exitCode: null, signal: "SIGTERM" };
    expect(Object.keys(snapshotOf(full)).sort()).toEqual(CONTRACT_KEYS);
    const renamed = Object.keys({ ...snapshotOf(full), started_at: 1 }).sort();
    expect(renamed).not.toEqual(CONTRACT_KEYS); // the check can fail
  });

  it("published payloads are frozen so a consumer cannot alter shared state", () => {
    const e = startedEvent(fg());
    expect(Object.isFrozen(e) && Object.isFrozen(e.task)).toBe(true);
    expect(() => { (e.task as { command: string }).command = "x"; }).toThrow(TypeError);
    const q: BgQuery = { v: 1 };
    answerQuery(q, [fg()]);
    expect(Object.isFrozen(q.reply) && Object.isFrozen(q.reply?.running) && Object.isFrozen(q.reply?.running[0])).toBe(true);
  });

  it("started event for a task created in the background reports state background", () => {
    expect(startedEvent(newTask("bg3", spec({ startInBackground: true }), 5))).toEqual({
      v: 1, kind: "started", task: { id: "bg3", command: "make all", state: "background", startedAt: 5 },
    });
  });

  it("publishes backgrounded for an applied handoff and ended for an applied exit or spawn failure", () => {
    const bg: Task = { ...fg(), state: "background" };
    expect(transitionEvent(bg, { type: "handoff", reason: "user", at: 2 }, true)?.kind).toBe("backgrounded");
    const done: Task = { ...fg(), state: "exited", endedAt: 3, exitCode: 0, signal: null };
    expect(transitionEvent(done, { type: "exit", code: 0, signal: null, at: 3 }, true)).toEqual({ v: 1, kind: "ended", task: snapshotOf(done) });
    const failed: Task = { ...fg(), state: "spawn_failed", endedAt: 3, error: "x" };
    expect(transitionEvent(failed, { type: "spawn_failed", error: "x", at: 3 }, true)?.kind).toBe("ended");
  });

  it("publishes nothing for unapplied events or non-transition events", () => {
    const done: Task = { ...fg(), state: "exited", endedAt: 3, exitCode: 0, signal: null };
    expect(transitionEvent(done, { type: "exit", code: 0, signal: null, at: 4 }, false)).toBeUndefined();
    expect(transitionEvent(fg(), { type: "output", bytes: 3, at: 1 }, true)).toBeUndefined();
    expect(transitionEvent(fg(), { type: "pid", pid: 4 }, true)).toBeUndefined();
    expect(transitionEvent(fg(), { type: "kill_requested", cause: "bg_kill", at: 1 }, true)).toBeUndefined();
  });
});

describe("query answer", () => {
  const tasks: Task[] = [
    fg("bg1"),
    { ...fg("bg2"), state: "background" },
    { ...fg("bg3"), state: "exited", endedAt: 2, exitCode: 0, signal: null },
    { ...fg("bg4"), state: "timed_out", endedAt: 2, exitCode: null, signal: "SIGKILL" },
  ];

  it("lists only foreground and background tasks", () => {
    const q: BgQuery = { v: 1 };
    expect(answerQuery(q, tasks)).toBe(true);
    expect(q.reply?.v).toBe(1);
    expect(q.reply?.running.map((s) => [s.id, s.state])).toEqual([["bg1", "foreground"], ["bg2", "background"]]);
  });

  it("an empty running set answers with an empty list, not an absent reply", () => {
    const q: BgQuery = { v: 1 };
    answerQuery(q, [tasks[2]]);
    expect(q.reply).toEqual({ v: 1, running: [] });
  });

  it("ignores an unknown version or a malformed payload", () => {
    const q = { v: 2 } as unknown as BgQuery;
    expect(answerQuery(q, tasks)).toBe(false);
    expect(q.reply).toBeUndefined();
    expect(answerQuery(undefined, tasks)).toBe(false);
    expect(answerQuery("x", tasks)).toBe(false);
  });
});
