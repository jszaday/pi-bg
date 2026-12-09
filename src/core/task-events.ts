// Event contract v1 for other extensions (DESIGN section 18): pure mapping from tasks and registry events to the
// messages on Pi's shared event bus. Published payloads are shallow-frozen so one consumer cannot alter what the others see. No bus here; src/pi/task-events.ts owns the transport.
import type { Task, TaskEvent, TaskState } from "../contract.js";
import { isTerminal } from "./task.js";

export const TASK_CHANNEL = "pi-bg:task";
export const QUERY_CHANNEL = "pi-bg:query";

export interface BgTaskSnapshot {
  id: string;
  command: string;
  state: TaskState;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  description?: string;
}

export interface BgTaskEvent {
  v: 1;
  kind: "started" | "backgrounded" | "ended";
  task: BgTaskSnapshot;
}

export interface BgQuery {
  v: 1;
  reply?: { v: 1; running: BgTaskSnapshot[] };
}

export function snapshotOf(t: Task): BgTaskSnapshot {
  const s: BgTaskSnapshot = { id: t.id, command: t.spec.command, state: t.state, startedAt: t.startedAt };
  if (t.endedAt !== undefined) s.endedAt = t.endedAt;
  if (t.exitCode !== undefined) s.exitCode = t.exitCode;
  if (t.signal !== undefined) s.signal = t.signal;
  if (t.spec.label !== undefined) s.description = t.spec.label;
  return Object.freeze(s);
}

export function startedEvent(t: Task): BgTaskEvent {
  return Object.freeze({ v: 1, kind: "started", task: snapshotOf(t) });
}

/** The event for an applied registry transition, or undefined when it is not a published transition (output, pid, notify status, ...). */
export function transitionEvent(t: Task, ev: TaskEvent, applied: boolean): BgTaskEvent | undefined {
  if (!applied) return undefined;
  if (ev.type === "handoff") return Object.freeze({ v: 1, kind: "backgrounded", task: snapshotOf(t) });
  if ((ev.type === "exit" || ev.type === "spawn_failed") && isTerminal(t)) return Object.freeze({ v: 1, kind: "ended", task: snapshotOf(t) });
  return undefined;
}

/** Fills the reply slot of a well-formed v1 query; an unknown version or non-object is left untouched. Returns whether it answered. */
export function answerQuery(q: unknown, tasks: Task[]): boolean {
  if (typeof q !== "object" || q === null || (q as BgQuery).v !== 1) return false;
  (q as BgQuery).reply = Object.freeze({ v: 1, running: Object.freeze(tasks.filter((t) => !isTerminal(t)).map(snapshotOf)) as BgTaskSnapshot[] });
  return true;
}
