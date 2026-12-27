// bg_adopt and the leftovers policy (issue #46; DESIGN section 12 "Adopting leftovers"): turns a reported leftover process into a background task,
// keeps the adoption windows, and applies the `leftovers` setting when a window closes. Pi-free: only the Services ports are used.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExitInfo, Leftover, ProcessHandle, Task, TaskId, TaskSpec, TimerHandle } from "../contract.js";
import { AdoptionWindows, stopLeftover, WINDOW_TIMER_MS, type StopOutcome } from "../core/adopt.js";
import { failure, leftoversStoppedText, type LeftoverFate } from "../core/format.js";
import type { TaskRegistry } from "../core/registry.js";
import { createTailBuffer } from "../core/tail.js";
import { evictFinished, type Services, type TaskRuntime } from "./runtime.js";

/** How often an adopted task's pid and start time are re-read to notice its exit. A read is one small `/proc` file (one `ps` call elsewhere). */
export const ADOPT_POLL_MS = 500;

/** Sends the signal; a process that exited between the identity check and the signal is not an error, anything else (EPERM) is. */
const defaultSignal = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
};

const signalOf = (s: Services) => s.signalPid ?? defaultSignal;

/**
 * Adoption state is keyed by the registry, not the Services object: with `lifecycle.keepOnReload` the next instance builds new Services around the same
 * registry, and a kept task that exits later still opens its window through the old instance's Services. `current` is the instance that owns the window
 * callbacks (config, UI); each instance claims it when it installs its hooks.
 */
interface Shared {
  windows: AdoptionWindows;
  current: Services;
  /** pids the stop policy took at a window close, per task: tells a late bg_adopt whether the process was really stopped. */
  stopTaken: Set<string>;
}
const shared = new WeakMap<TaskRegistry, Shared>();

function sharedFor(s: Services): Shared {
  const have = shared.get(s.registry);
  if (have) return have;
  const state: Shared = { current: s, stopTaken: new Set(), windows: undefined as unknown as AdoptionWindows };
  state.windows = new AdoptionWindows(s.clock, (taskId, unclaimed, reported) => {
    const cur = state.current;
    // A leftover whose pid was never shown to the agent is never stopped: it had no chance to adopt it.
    if (reported && cur.config().leftovers === "stop") {
      for (const l of unclaimed) state.stopTaken.add(`${taskId}:${l.pid}`);
      void stopUnclaimed(cur, taskId, unclaimed);
    }
  });
  shared.set(s.registry, state);
  return state;
}

/** The adoption windows shared by every instance around this registry; the close handler applies the `leftovers` setting of the current instance. */
export function windowsFor(s: Services): AdoptionWindows {
  return sharedFor(s).windows;
}

/**
 * Called when a task's leftovers were attached: they can be adopted until the window closes. The window starts timer-bound and unreported; the report's
 * delivery (`reportDelivered`) makes it end with the agent's next turn and lets `stop` act. No-op where processes cannot be identified.
 */
export function openLeftoverWindow(s: Services, task: Task): void {
  if (!s.identify || !task.leftovers?.length) return;
  windowsFor(s).open(task.id, task.leftovers, { kind: "timer", ms: WINDOW_TIMER_MS });
}

async function stopUnclaimed(s: Services, taskId: TaskId, unclaimed: Leftover[]): Promise<void> {
  const identify = s.identify;
  if (!identify) return;
  const deps = {
    clock: s.clock,
    identify,
    signal: signalOf(s),
    graceMs: s.config().kill.termGraceMs,
    onSignalError: (pid: number, e: unknown) => s.ui.notify(failure("signal_failed", { pid, error: e instanceof Error ? e.message : String(e) }), "warning"),
  };
  try {
    const outcomes = await Promise.all(unclaimed.map(async (l) => [l, await stopLeftover(deps, l)] as const));
    const done = outcomes.filter(([, o]) => o === "stopped" || o === "killed"); // "failed" was reported by onSignalError and is not a stop
    if (done.length > 0) s.ui.notify(leftoversStoppedText(taskId, done.map(([l, o]) => ({ pid: l.pid, outcome: o as "stopped" | "killed" }))), "info");
    for (const [l, o] of outcomes as (readonly [Leftover, StopOutcome])[]) {
      if (o === "unverified") s.ui.notify(failure("leftover_unverified", { id: taskId, pid: l.pid }), "warning");
    }
  } catch (e) {
    s.ui.notify(failure("kill_failed", { id: taskId, error: e instanceof Error ? e.message : String(e) }), "warning");
  }
}

/** The leftover report of `taskId` was put in front of the agent (built into a foreground result or a notification). */
export function reportDelivered(s: Services, taskId: TaskId): void {
  shared.get(s.registry)?.windows.markReported(taskId);
}

/**
 * What the report of `taskId`'s leftovers must say under `stop` (#74), for a command result, a notification being sent or a bg_status.
 * Undefined under `report`, and where processes cannot be identified (no windows, so nothing is ever stopped).
 */
export function leftoverFate(s: Services, taskId: TaskId, via: "result" | "notification" | "status"): LeftoverFate | undefined {
  if (s.config().leftovers !== "stop" || !s.identify) return undefined;
  const state = shared.get(s.registry);
  // Read from the registry, not the window: a reload drops the windows and keeps the adopted tasks.
  const adopted = new Set(s.registry.list().filter((t) => t.spec.adopted?.from === taskId).map((t) => t.pid));
  if (s.registry.get(taskId)?.leftovers?.every((l) => adopted.has(l.pid))) return "adopted";
  const w = state?.windows.status(taskId);
  if (!w || w.closed) {
    const taken = s.registry.get(taskId)?.leftovers?.some((l) => state?.stopTaken.has(`${taskId}:${l.pid}`));
    return taken ? "stopped" : "kept";
  }
  if (w.reported) return via === "status" && w.armed ? "this_turn" : "next_turn";
  // Unreported: a result or notification being written is what will report it.
  return via === "status" ? "unlisted" : via === "notification" ? "on_delivery" : "next_turn";
}

/** Turn boundaries close windows; shutdown drops them (every adopted task is stopped by the normal shutdown path, and unadopted leftovers are not touched then). */
export function installAdoptionHooks(pi: ExtensionAPI, s: Services): void {
  sharedFor(s).current = s; // a reload's new instance takes over the window callbacks
  pi.on("turn_start", () => {
    shared.get(s.registry)?.windows.turnStart();
  });
  pi.on("turn_end", () => {
    shared.get(s.registry)?.windows.turnEnd();
  });
  pi.on("session_shutdown", () => {
    shared.get(s.registry)?.windows.dispose();
  });
}

/**
 * Handle of an adopted process. pi-bg is not its parent, so there is no exit code: `exited` resolves with `{ code: null, signal: null }` once the pid is gone or
 * its start time changed. Every signal is sent only after re-reading the process, so a reused pid is not hit except in the race between that read and the signal, including from the synchronous shutdown path.
 */
export function createAdoptedHandle(s: Services, pid: number, start: string): ProcessHandle {
  const identify = s.identify!;
  const signal = signalOf(s);
  let resolveExit!: (e: ExitInfo) => void;
  const exited = new Promise<ExitInfo>((r) => (resolveExit = r));
  let done = false;
  let pollTimer: TimerHandle | undefined;
  let killTimer: TimerHandle | undefined;
  const unref = (h: TimerHandle): void => (h as { unref?: () => void } | undefined)?.unref?.();

  const finish = (): void => {
    if (done) return;
    done = true;
    if (pollTimer !== undefined) s.clock.clearTimeout(pollTimer);
    if (killTimer !== undefined) s.clock.clearTimeout(killTimer);
    pollTimer = killTimer = undefined;
    resolveExit({ code: null, signal: null });
  };
  /** True while the process is still the adopted one; settles the exit as soon as it is not. */
  const stillSame = (): boolean => {
    if (done) return false;
    const id = identify(pid, start);
    if (id === "gone" || id === "reused") finish();
    return id === "same";
  };
  let fastUntil = 0; // after a signal the exit is expected soon: poll at the short interval until the kill attempt is over (about 2 x the grace), then go back to the normal one
  // Short enough to land inside killBoundMs for any kill.termGraceMs (the bound is about 1.67 x the grace), long enough not to spin.
  const fastMs = Math.max(10, Math.min(ADOPT_POLL_MS, Math.floor(s.config().kill.termGraceMs / 4)));
  const interval = (): number => (s.clock.now() < fastUntil ? fastMs : (s.identifyPollMs ?? ADOPT_POLL_MS));
  const poll = (): void => {
    pollTimer = undefined;
    stillSame();
    if (done) return; // gone or reused ends it; an unreadable table (unknown) keeps polling, so the exit is still noticed once reads recover
    pollTimer = s.clock.setTimeout(poll, interval());
    unref(pollTimer);
  };
  pollTimer = s.clock.setTimeout(poll, interval());
  unref(pollTimer);
  const speedUp = (): void => {
    fastUntil = s.clock.now() + 2 * s.config().kill.termGraceMs;
    if (done) return;
    if (pollTimer !== undefined) s.clock.clearTimeout(pollTimer);
    pollTimer = s.clock.setTimeout(poll, fastMs);
    unref(pollTimer);
  };

  return {
    pid,
    exited,
    probe: () => (done ? "gone" : identify(pid, start)),
    kill(sig) {
      if (!stillSame()) return;
      speedUp();
      const send = (sg: NodeJS.Signals): void => {
        try {
          signal(pid, sg);
        } catch (e) {
          // EPERM and the like: the process was not signalled. Say so now; bg_kill then reports that it did not exit.
          s.ui.notify(failure("signal_failed", { pid, error: e instanceof Error ? e.message : String(e) }), "warning");
        }
      };
      if (sig === "kill") {
        if (killTimer !== undefined) s.clock.clearTimeout(killTimer);
        killTimer = undefined;
        send("SIGKILL");
        return;
      }
      if (killTimer !== undefined) return; // a signal was sent and the escalation is pending: idempotent
      send(`SIG${sig.toUpperCase()}` as NodeJS.Signals);
      killTimer = s.clock.setTimeout(() => {
        killTimer = undefined;
        if (stillSame()) send("SIGKILL");
      }, s.config().kill.termGraceMs);
      unref(killTimer);
    },
  };
}

export type AdoptResult = { ok: true; task: Task; leftover: Leftover } | { ok: false; message: string };

/** bg_adopt. Refuses (cause and action in the message) an unknown task or pid, an adopted one, a closed window, a gone or reused pid, and an unreadable process table. */
export function adoptLeftover(s: Services, id: TaskId, pid: number): AdoptResult {
  const refuse = (message: string): AdoptResult => ({ ok: false, message });
  const orig = s.registry.get(id);
  if (!orig) {
    const known = s.registry.list().map((t) => t.id).join(", ") || "none";
    return refuse(failure(s.registry.isStale(id) ? "stale_id" : "unknown_id", { id, known }));
  }
  const identify = s.identify;
  if (!identify) return refuse(failure("adopt_unavailable", { id }));
  const w = windowsFor(s);
  const claim = w.claim(id, pid);
  if (!claim.ok) {
    if (claim.reason === "already_adopted") return refuse(failure("adopt_already", { pid, ...(claim.by !== undefined && { by: claim.by }) }));
    if (claim.reason === "window_closed") return refuse(failure("adopt_window_closed", { id, pid, how: sharedFor(s).stopTaken.has(`${id}:${pid}`) ? "stopped" : s.config().leftovers === "stop" ? "unshown" : "running" }));
    const reported = (orig.leftovers ?? []).map((l) => l.pid).join(", ") || "none";
    return refuse(failure("adopt_unknown_pid", { id, pid, reported }));
  }
  const l = claim.leftover;
  const release = (message: string): AdoptResult => {
    w.release(id, pid);
    return refuse(message);
  };
  const same = identify(pid, l.start);
  if (same === "gone") return release(failure("adopt_gone", { id, pid }));
  if (same === "reused") return release(failure("adopt_reused", { id, pid }));
  if (same === "unknown") return release(failure("adopt_unverifiable", { id, pid }));
  const limit = s.config().maxRunningTasks;
  if (s.registry.running().length >= limit) return release(failure("task_limit", { limit }));

  const output = l.kind === "group" && orig.logPath !== undefined && !orig.logDegraded ? "log" : "unavailable";
  const spec: TaskSpec = {
    command: l.command,
    cwd: orig.spec.cwd,
    label: `adopted from ${id}`,
    hardTimeoutMs: null,
    bgTimeoutMs: null,
    notify: orig.spec.notify,
    startInBackground: true,
    adopted: { from: id, output },
  };
  const task = s.registry.create(spec);
  s.ui.refresh();
  const handle = createAdoptedHandle(s, pid, l.start);
  const rt: TaskRuntime = { tail: createTailBuffer(s.config().output.ringBytes), timers: [], handle };
  rt.onOutput = (chunk) => s.monitors.onOutput(task.id, chunk);
  s.runtime.set(task.id, rt);
  // A group job still writes to the original task's pipes: relay that output so bg_monitor on the adopted task sees it.
  const origRt = output === "log" ? s.runtime.get(id) : undefined;
  if (origRt) (origRt.relay ??= new Set()).add(rt);
  s.registry.dispatch(task.id, { type: "pid", pid });
  if (output === "log") s.registry.dispatch(task.id, { type: "log_path", path: orig.logPath! });
  w.commit(id, pid, task.id);
  void handle.exited.then((info) => {
    origRt?.relay?.delete(rt);
    try {
      s.registry.dispatch(task.id, { type: "exit", code: info.code, signal: info.signal, at: s.clock.now() });
    } catch (e) {
      s.ui.notify(failure("listener_failed", { id: task.id, error: e instanceof Error ? e.message : String(e) }), "error");
    }
    evictFinished(s);
  });
  return { ok: true, task: s.registry.get(task.id) ?? task, leftover: l };
}

/** True for a task that wraps an adopted process: the shutdown backstop must not treat its pid as a process group id. */
export const isAdopted = (t: Task): boolean => t.spec.adopted !== undefined;

