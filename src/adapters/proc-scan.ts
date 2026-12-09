import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { parseProcStat, parsePs, type ProcEntry } from "../core/leftovers.js";

/** Reads the process table. A failure to read it (no `ps`, unreadable /proc) rejects with the cause, null means no table; either way leftovers are not reported and one warning names the cause. */
export type ProcScan = () => Promise<ProcEntry[] | null>;

/** At most `limit` calls of `fn` run at once, so a scan of thousands of processes cannot exhaust the file-handle limit. Results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const PROC_READ_CONCURRENCY = 32;

/** Linux: read /proc directly (no fork; start time is the kernel starttime in ticks). Null when /proc is unreadable. */
async function scanProc(): Promise<ProcEntry[]> {
  const names = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const rows = await mapLimit(names, PROC_READ_CONCURRENCY, async (n) => {
    try {
      const [stat, cmd] = await Promise.all([readFile(`/proc/${n}/stat`, "utf8"), readFile(`/proc/${n}/cmdline`, "utf8").catch(() => "")]);
      return parseProcStat(stat, cmd);
    } catch {
      return null; // exited while we read it
    }
  });
  const out = rows.filter((r): r is ProcEntry => r !== null);
  if (out.length === 0) throw new Error("/proc listed no readable process");
  return out;
}

function scanPs(withSid: boolean): Promise<ProcEntry[]> {
  const cols = `pid=,ppid=,pgid=,${withSid ? "sid=," : ""}stat=,lstart=,args=`;
  return new Promise((resolve, reject) => {
    try {
      execFile("ps", ["-A", "-ww", "-o", cols], { env: { ...process.env, LC_ALL: "C" }, timeout: 2000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(new Error(`ps failed: ${err.message}`));
        const rows = parsePs(stdout, withSid);
        if (rows.length === 0) return reject(new Error("ps printed no parsable process row"));
        resolve(rows);
      });
    } catch (e) {
      reject(new Error(`ps could not be started: ${e instanceof Error ? e.message : String(e)}`));
    }
  });
}

/**
 * Process-table scan (null on Windows). Linux reads /proc and falls back to `ps` with a session id column; other POSIX systems use `ps`
 * (macOS `ps` has no session id column, so `sid` is absent and the start time is `lstart`, one-second resolution).
 */
export function createProcScan(): ProcScan | null {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") {
    return async () => {
      try {
        return await scanProc();
      } catch (procError) {
        try {
          return await scanPs(true);
        } catch (psError) {
          throw new Error(`${(procError as Error).message}; ${(psError as Error).message}`);
        }
      }
    };
  }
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
