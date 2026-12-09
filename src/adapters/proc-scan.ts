import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { parseProcStat, parsePs, type ProcEntry } from "../core/leftovers.js";

/** Reads the process table; null when it cannot be read (unsupported platform, no `ps`, timeout): leftovers are then not reported. */
export type ProcScan = () => Promise<ProcEntry[] | null>;

/** Linux: read /proc directly (no fork; start time is the kernel starttime in ticks). Null when /proc is unreadable. */
async function scanProc(): Promise<ProcEntry[] | null> {
  try {
    const names = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
    const rows = await Promise.all(
      names.map(async (n) => {
        try {
          const [stat, cmd] = await Promise.all([readFile(`/proc/${n}/stat`, "utf8"), readFile(`/proc/${n}/cmdline`, "utf8").catch(() => "")]);
          return parseProcStat(stat, cmd);
        } catch {
          return null; // exited while we read it
        }
      }),
    );
    const out = rows.filter((r): r is ProcEntry => r !== null);
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function scanPs(withSid: boolean): Promise<ProcEntry[] | null> {
  const cols = `pid=,ppid=,pgid=,${withSid ? "sid=," : ""}stat=,lstart=,args=`;
  return new Promise((resolve) => {
    try {
      execFile("ps", ["-A", "-ww", "-o", cols], { env: { ...process.env, LC_ALL: "C" }, timeout: 2000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null);
        const rows = parsePs(stdout, withSid);
        resolve(rows.length > 0 ? rows : null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Process-table scan (null on Windows). Linux reads /proc and falls back to `ps` with a session id column; other POSIX systems use `ps`
 * (macOS `ps` has no session id column, so `sid` is absent and the start time is `lstart`, one-second resolution).
 */
export function createProcScan(): ProcScan | null {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") return async () => (await scanProc()) ?? (await scanPs(true));
  return () => scanPs(false);
}

/** True when `pid` exists (a negative `pid` asks for a process group): `kill(pid, 0)` sends no signal. EPERM means it exists. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
