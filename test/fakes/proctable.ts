import type { Identity } from "../../src/core/adopt.js";

// Fake process table for adoption tests: identity reads and signals are scripted and observable.
// `dies` says which signals end a process (default: TERM does; a process in `ignoresTerm` survives it and dies on KILL).
export class FakeProcTable {
  private readonly procs = new Map<number, string>();
  private readonly ignoresTerm = new Set<number>();
  /** Every signal sent, in order. */
  readonly signals: { pid: number; signal: string }[] = [];
  /** When set, every identity read answers `unknown` (unreadable process table). */
  unreadable = false;
  /** When set, signalling throws this error (for example EPERM) and the process keeps running. */
  signalError: Error | undefined;

  add(pid: number, start: string, opts: { ignoresTerm?: boolean } = {}): this {
    this.procs.set(pid, start);
    if (opts.ignoresTerm) this.ignoresTerm.add(pid);
    return this;
  }

  /** The process exits. */
  remove(pid: number): void {
    this.procs.delete(pid);
  }

  /** The process exits and another one takes the pid. */
  reuse(pid: number, start: string): void {
    this.procs.set(pid, start);
  }

  alive(pid: number): boolean {
    return this.procs.has(pid);
  }

  readonly identify = (pid: number, start: string): Identity => {
    if (this.unreadable) return "unknown";
    const now = this.procs.get(pid);
    return now === undefined ? "gone" : now === start ? "same" : "reused";
  };

  readonly signalPid = (pid: number, signal: NodeJS.Signals): void => {
    if (this.signalError) throw this.signalError;
    this.signals.push({ pid, signal });
    if (!this.procs.has(pid)) return;
    if (signal === "SIGKILL" || (signal === "SIGTERM" && !this.ignoresTerm.has(pid))) this.procs.delete(pid);
  };
}
