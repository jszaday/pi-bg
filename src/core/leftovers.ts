// Leftover-process classification (issue #40; DESIGN section 12). Pure: a process table in, leftovers out; the platform scan is an adapter.
// Two sources: members of the task's process group (`&` jobs) and descendants of the shell that left the group (setsid, daemons).
// Descendants are found by ppid while the shell lives, so they are recorded by `track` during the run; once the shell has exited
// they are reparented to init and no ppid chain leads back to it. A process that double-forks before the first `track` is missed.

import type { Leftover } from "../contract.js";

/** One row of the process table. `start` is the platform's start-time string (identity together with `pid`); `sid` is absent where the platform has no session id. */
export interface ProcEntry {
  pid: number;
  ppid: number;
  pgid: number;
  sid?: number;
  stat: string;
  start: string;
  args: string;
}

/** pid -> start time of every process seen as a descendant of the task's shell. */
export type Tracked = Map<number, string>;

const COMMAND_CUT = 200;

const isZombie = (e: ProcEntry): boolean => e.stat.startsWith("Z");

/**
 * Parses `ps -o pid=,ppid=,pgid=[,sid=],stat=,lstart=,args=` output (lstart is five words, e.g. `Mon Nov 10 12:00:00 2026`).
 * Lines that do not parse are skipped.
 */
export function parsePs(out: string, withSid: boolean): ProcEntry[] {
  const fixed = withSid ? 4 : 3; // pid ppid pgid [sid]
  const rows: ProcEntry[] = [];
  for (const line of out.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < fixed + 1 + 5) continue;
    const nums = f.slice(0, fixed).map(Number);
    if (nums.some((n) => !Number.isInteger(n))) continue;
    const [pid, ppid, pgid] = nums;
    rows.push({
      pid,
      ppid,
      pgid,
      ...(withSid && { sid: nums[3] }),
      stat: f[fixed],
      start: f.slice(fixed + 1, fixed + 6).join(" "),
      args: f.slice(fixed + 6).join(" "),
    });
  }
  return rows;
}

/** Adds every live descendant of `rootPid` (and of already tracked processes that still match) to `tracked`. Never removes. */
export function track(tracked: Tracked, table: ProcEntry[], rootPid: number): void {
  const roots = new Set<number>([rootPid]);
  for (const e of table) if (tracked.get(e.pid) === e.start) roots.add(e.pid);
  const children = new Map<number, ProcEntry[]>();
  for (const e of table) children.set(e.ppid, [...(children.get(e.ppid) ?? []), e]);
  const queue = [...roots];
  const seen = new Set<number>(queue);
  while (queue.length > 0) {
    for (const c of children.get(queue.shift()!) ?? []) {
      if (seen.has(c.pid) || isZombie(c)) continue;
      seen.add(c.pid);
      tracked.set(c.pid, c.start);
      queue.push(c.pid);
    }
  }
}

/**
 * Leftovers of a task whose shell was `rootPid` and led process group `rootPid`: group members, plus tracked descendants (and same-session
 * processes where `sid` is known) that left the group. A tracked pid counts only if its start time still matches (pid reuse). Zombies do not count.
 */
export function classify(table: ProcEntry[], rootPid: number, tracked: Tracked): Leftover[] {
  const out: Leftover[] = [];
  for (const e of table) {
    if (e.pid === rootPid || isZombie(e)) continue;
    const inGroup = e.pgid === rootPid;
    const escaped = !inGroup && (tracked.get(e.pid) === e.start || (e.sid !== undefined && e.sid === rootPid));
    if (!inGroup && !escaped) continue;
    out.push({ pid: e.pid, start: e.start, pgid: e.pgid, kind: inGroup ? "group" : "escaped", command: e.args.length > COMMAND_CUT ? e.args.slice(0, COMMAND_CUT - 1) + "…" : e.args });
  }
  return out;
}
