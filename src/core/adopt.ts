// Adopting leftover processes and stopping the ones nobody adopts (issue #46; DESIGN section 12 "Adopting leftovers").
// Pure: time from the injected clock, process identity and signals through ports, so every path runs against a fake process table.

import type { Clock, Leftover, Task, TaskId, TimerHandle } from "../contract.js";
import type { ProcEntry } from "./leftovers.js";
import { isNotificationDue } from "./notify-policy.js";

/** Whether a (pid, start time) pair still names the process that was reported. `unknown`: the process table could not be read. */
export type Identity = "same" | "gone" | "reused" | "unknown";

/** `entry` is the process now holding the pid (null: no such process). A zombie is gone for every purpose here: it cannot run or be signalled to any effect. */
export function compareIdentity(entry: ProcEntry | null, start: string): Identity {
  if (entry === null || entry.stat.startsWith("Z")) return "gone";
  return entry.start === start ? "same" : "reused";
}

export type WindowBound = { kind: "turn" } | { kind: "timer"; ms: number };

/** Upper bound of a timer-bounded window (notifications off or not due: nothing tells the agent about the report, so a turn boundary would be arbitrary). */
export const WINDOW_TIMER_MS = 60_000;

/**
 * How long a task's leftovers may be adopted. A task whose report reaches the agent (a foreground result, or a due notification) is open until the end of the agent's
 * next turn; otherwise a timer bounds it.
 */
export function windowBound(t: Task): WindowBound {
  const reported = t.handoffReason === undefined || isNotificationDue(t);
  return reported ? { kind: "turn" } : { kind: "timer", ms: WINDOW_TIMER_MS };
}

type EntryState = "open" | "claimed" | "adopted" | "closed";
interface Entry {
  leftover: Leftover;
  state: EntryState;
  adoptedBy?: TaskId;
}
interface Window {
  entries: Map<number, Entry>;
  bound: WindowBound;
  /** Turn windows close at the end of the first turn that started after they opened. */
  armed: boolean;
  closed: boolean;
  timer?: TimerHandle;
}

export type ClaimResult =
  | { ok: true; leftover: Leftover }
  | { ok: false; reason: "unknown_pid" | "window_closed" | "already_adopted"; by?: TaskId };

/**
 * Adoption windows, one per task whose leftovers were reported. `claim` takes a pid for adoption (refusing a second claim), `commit` or `release` settles it.
 * When a window closes, `onClose` receives the leftovers nobody claimed (once per window).
 */
export class AdoptionWindows {
  private readonly windows = new Map<TaskId, Window>();

  constructor(
    private readonly clock: Clock,
    private readonly onClose: (taskId: TaskId, unclaimed: Leftover[]) => void,
  ) {}

  open(taskId: TaskId, leftovers: Leftover[], bound: WindowBound): void {
    const prior = this.windows.get(taskId);
    if (prior?.timer !== undefined) this.clock.clearTimeout(prior.timer);
    const entries = new Map<number, Entry>();
    for (const l of leftovers) entries.set(l.pid, { leftover: l, state: "open" });
    const w: Window = { entries, bound, armed: false, closed: false };
    this.windows.set(taskId, w);
    if (bound.kind === "timer") w.timer = this.clock.setTimeout(() => this.close(taskId, w), bound.ms);
  }

  /** A turn began: windows opened before it now end with it. */
  turnStart(): void {
    for (const w of this.windows.values()) w.armed = true;
  }

  /** A turn ended: close every turn window that was armed by an earlier turn start. */
  turnEnd(): void {
    for (const [id, w] of [...this.windows]) if (!w.closed && w.bound.kind === "turn" && w.armed) this.close(id, w);
  }

  claim(taskId: TaskId, pid: number): ClaimResult {
    const e = this.windows.get(taskId)?.entries.get(pid);
    if (!e) return { ok: false, reason: "unknown_pid" };
    if (e.state === "adopted" || e.state === "claimed") return { ok: false, reason: "already_adopted", ...(e.adoptedBy !== undefined && { by: e.adoptedBy }) };
    if (e.state === "closed") return { ok: false, reason: "window_closed" };
    e.state = "claimed";
    return { ok: true, leftover: e.leftover };
  }

  /** The adoption failed before the task existed: the pid is open again (the window may have closed meanwhile, then it is closed). */
  release(taskId: TaskId, pid: number): void {
    const w = this.windows.get(taskId);
    const e = w?.entries.get(pid);
    if (w && e?.state === "claimed") e.state = w.closed ? "closed" : "open";
  }

  commit(taskId: TaskId, pid: number, adoptedBy: TaskId): void {
    const e = this.windows.get(taskId)?.entries.get(pid);
    if (e) {
      e.state = "adopted";
      e.adoptedBy = adoptedBy;
    }
  }

  dispose(): void {
    for (const w of this.windows.values()) if (w.timer !== undefined) this.clock.clearTimeout(w.timer);
    this.windows.clear();
  }

  private close(taskId: TaskId, w: Window): void {
    if (this.windows.get(taskId) !== w || w.closed) return;
    w.closed = true;
    if (w.timer !== undefined) this.clock.clearTimeout(w.timer);
    w.timer = undefined;
    const unclaimed: Leftover[] = [];
    for (const e of w.entries.values()) {
      if (e.state !== "open") continue;
      e.state = "closed";
      unclaimed.push(e.leftover);
    }
    // The window stays in the map, closed, so a late bg_adopt gets "window closed" and not "unknown pid".
    if (unclaimed.length > 0) this.onClose(taskId, unclaimed);
  }
}

export type StopOutcome = "stopped" | "killed" | "already_gone" | "reused" | "unverified";

export interface StopDeps {
  clock: Clock;
  /** Re-reads the process; null-safe through `Identity`. */
  identify(pid: number, start: string): Identity;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  graceMs: number;
}

/**
 * The `stop` policy for one leftover: TERM, wait `graceMs`, KILL; before each signal the process is re-read and must still match (pid and start time), so a
 * reused pid is never hit. `stopped`: gone after TERM; `killed`: needed KILL; `unverified`: the table could not be read, nothing was sent.
 */
export async function stopLeftover(d: StopDeps, l: Leftover): Promise<StopOutcome> {
  const first = d.identify(l.pid, l.start);
  if (first === "gone") return "already_gone";
  if (first === "reused") return "reused";
  if (first === "unknown") return "unverified";
  d.signal(l.pid, "SIGTERM");
  await new Promise<void>((resolve) => {
    const h = d.clock.setTimeout(resolve, d.graceMs);
    (h as { unref?: () => void } | undefined)?.unref?.();
  });
  const second = d.identify(l.pid, l.start);
  if (second === "gone" || second === "reused") return "stopped"; // reused: ours exited meanwhile, and the pid is somebody else's now
  if (second === "unknown") return "unverified";
  d.signal(l.pid, "SIGKILL");
  return "killed";
}
