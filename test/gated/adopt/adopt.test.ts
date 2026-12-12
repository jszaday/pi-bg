// Issue #46, live: the real extension in a real AgentSession adopts a `sleep N &` job left by a finished command and stops it with bg_kill.
// The adoption turn is a response factory because the pid is only known after the first command ran. Every process is cleaned up by the PID read back from the command.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { alive, createLive, skipReason, until, type Live } from "../support/harness.js";

const skip = skipReason("adopt");
let live: Live | undefined;
const spawned: number[] = [];
afterEach(async () => {
  for (const p of spawned.splice(0)) {
    try { process.kill(p, "SIGKILL"); } catch { /* already gone */ }
  }
  await live?.cleanup();
  live = undefined;
});

/** Full text of a tool result: the shared helper keeps only the first content block, and the leftover report is appended as another one. */
const fullText = (l: Live, id: string): string =>
  (l.events.find((e: any) => e.type === "tool_execution_end" && e.toolCallId === id)?.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");

const readPid = (l: Live): number => {
  const pid = Number(readFileSync(join(l.cwd, "pid"), "utf8").trim());
  spawned.push(pid);
  return pid;
};

describe.skipIf(!!skip)("live bg_adopt (real pi-bg, real process)", () => {
  it("adopts the sleep job left by a finished command, then bg_kill stops it", async () => {
    live = await createLive();
    const l = live;
    let pid = 0;
    l.faux.setResponses([
      l.toolTurn(l.call("bash", { command: "sleep 3301 & echo $! > pid; true" }, "b1")),
      () => {
        pid = readPid(l);
        return l.toolTurn(l.call("bg_adopt", { id: "bg1", pid }, "a1"));
      },
      l.toolTurn(l.call("bg_status", { id: "bg2" }, "s1")),
      () => l.toolTurn(l.call("bg_kill", { id: "bg2" }, "k1")),
      l.text("done"),
    ]);
    await l.session.prompt("go");
    await until(() => l.toolResults().some((x) => x.id === "k1"), 15_000, "bg_kill to finish");
    const results = l.toolResults();
    expect(fullText(l, "b1")).toMatch(new RegExp(`pid ${pid} \\(group\\): `)); // the per-pid line carries the kind marker
    expect(fullText(l, "b1")).toContain("group: still in the task's process group"); // and the legend explains it once
    expect(fullText(l, "b1")).toContain("bg_adopt (id bg1 and the pid)");
    const adopt = results.find((x) => x.id === "a1")!;
    expect(adopt.isError).toBe(false);
    expect(adopt.text).toMatch(new RegExp(`Adopted pid ${pid} of bg1 as bg2`));
    expect(adopt.text).toContain("exit code will be unknown");
    expect(results.find((x) => x.id === "s1")!.text).toMatch(/bg2.*background|running/s);
    expect(results.find((x) => x.id === "k1")!.isError).toBe(false);
    await until(() => !alive(pid), 5000, `pid ${pid} to exit after bg_kill`);
    expect(alive(pid)).toBe(false);
  }, 40_000);

  it("negative control: without adopting, bg_kill on the finished task leaves the job running", async () => {
    live = await createLive();
    const l = live;
    l.faux.setResponses([
      l.toolTurn(l.call("bash", { command: "sleep 3302 & echo $! > pid; true" }, "b1")),
      l.toolTurn(l.call("bg_kill", { id: "bg1" }, "k1")),
      l.text("done"),
    ]);
    await l.session.prompt("go");
    const pid = readPid(l);
    expect(l.toolResults().find((x) => x.id === "k1")!.text).toMatch(/already finished|finished/i);
    expect(alive(pid)).toBe(true);
  }, 40_000);
});
