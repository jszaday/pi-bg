import { execFile } from "node:child_process";
import { parsePs, type ProcEntry } from "../core/leftovers.js";

/** Reads the process table; null when it cannot be read (unsupported platform, no `ps`, timeout): leftovers are then not reported. */
export type ProcScan = () => Promise<ProcEntry[] | null>;

/** `ps` scan for Linux and macOS (null on Windows). macOS `ps` has no session id column, so `sid` is absent there. */
export function createProcScan(): ProcScan | null {
  if (process.platform === "win32") return null;
  const withSid = process.platform === "linux";
  const cols = `pid=,ppid=,pgid=,${withSid ? "sid=," : ""}stat=,lstart=,args=`;
  return () =>
    new Promise((resolve) => {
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
