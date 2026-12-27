import { describe, expect, it } from "vitest";
import { classify, parseProcStat, parsePs, prune, track, type ProcEntry, type Tracked } from "../../src/core/leftovers.js";
import { leftoversText, notificationText, summaryText } from "../../src/core/format.js";

const p = (pid: number, ppid: number, pgid: number, sid: number, args = "x", start = `t${pid}`, stat = "S"): ProcEntry => ({ pid, ppid, pgid, sid, stat, start, args });
const SHELL = 100;

describe("parsePs", () => {
  it("parses columns including the five-word start time and spaced args", () => {
    const out = "  200   100   100   100 S    Mon Nov 10 12:00:00 2026 sleep 300\n  201 1 201 201 Ss Mon Nov 10 12:00:01 2026 /bin/sh -c echo hi\nbad line\n";
    expect(parsePs(out, true)).toEqual([
      { pid: 200, ppid: 100, pgid: 100, sid: 100, stat: "S", start: "Mon Nov 10 12:00:00 2026", args: "sleep 300" },
      { pid: 201, ppid: 1, pgid: 201, sid: 201, stat: "Ss", start: "Mon Nov 10 12:00:01 2026", args: "/bin/sh -c echo hi" },
    ]);
  });
  it("without a session column sid is absent", () => {
    const [e] = parsePs("200 100 100 S Mon Nov 10 12:00:00 2026 sleep 1", false);
    expect(e).toMatchObject({ pid: 200, pgid: 100, stat: "S" });
    expect("sid" in e).toBe(false);
  });
});

describe("classify", () => {
  it("reports group members as group, tracked escapees as escaped", () => {
    const tracked: Tracked = new Map([[300, "t300"]]);
    const table = [p(1, 0, 1, 1, "init"), p(200, 1, SHELL, SHELL, "sleep 300"), p(300, 1, 300, 300, "sleep 301")];
    expect(classify(table, SHELL, tracked)).toEqual([
      { pid: 200, start: "t200", pgid: SHELL, kind: "group", command: "sleep 300" },
      { pid: 300, start: "t300", pgid: 300, kind: "escaped", command: "sleep 301" },
    ]);
  });
  it("negative control: unrelated processes, zombies, the shell and a reused pid are not reported", () => {
    const tracked: Tracked = new Map([[300, "old-start"]]);
    const table = [p(1, 0, 1, 1), p(50, 1, 50, 50, "editor"), p(SHELL, 1, SHELL, SHELL, "sh"), p(201, 1, SHELL, SHELL, "dead", "t201", "Z"), p(300, 1, 300, 300, "other", "new-start")];
    expect(classify(table, SHELL, tracked)).toEqual([]);
  });
  it("a same-session process in another group counts as escaped when sid is known", () => {
    expect(classify([p(400, 1, 400, SHELL, "job")], SHELL, new Map())).toMatchObject([{ pid: 400, kind: "escaped" }]);
  });
  it("cuts long commands", () => {
    expect(classify([p(200, 1, SHELL, SHELL, "a".repeat(500))], SHELL, new Map())[0].command).toHaveLength(200);
  });
});

describe("classify without group members (a stop)", () => {
  it("skips group members but keeps tracked escapees", () => {
    const table = [p(200, 1, SHELL, SHELL, "job"), p(300, 1, 300, 300, "daemon")];
    expect(classify(table, SHELL, new Map([[300, "t300"]]), { group: false }).map((l) => l.pid)).toEqual([300]);
    expect(classify(table, SHELL, new Map([[300, "t300"]])).map((l) => l.pid)).toEqual([200, 300]);
  });
});

describe("parseProcStat", () => {
  it("reads ppid, pgrp, session and starttime, with a command name containing spaces and parentheses", () => {
    const stat = "321 (my (odd) cmd) S 100 100 100 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 987654 1000 10 18446744073709551615";
    expect(parseProcStat(stat, "sleep\u0000300\u0000")).toEqual({ pid: 321, ppid: 100, pgid: 100, sid: 100, stat: "S", start: "987654", args: "sleep 300" });
    expect(parseProcStat(stat, "")?.args).toBe("[my (odd) cmd]");
  });
  it("rejects garbage", () => {
    expect(parseProcStat("nonsense", "")).toBeNull();
    expect(parseProcStat("1 (x) S a b c", "")).toBeNull();
  });
});

describe("prune", () => {
  it("drops gone pids and pids whose start time changed; keeps matching ones", () => {
    const t: Tracked = new Map([[1, "a"], [2, "b"], [3, "c"]]);
    prune(t, [p(1, 0, 1, 1, "x", "a"), p(2, 0, 2, 2, "x", "other")]);
    expect([...t]).toEqual([[1, "a"]]);
  });
});

describe("track", () => {
  it("records descendants transitively and keeps them after the ancestry is gone", () => {
    const tracked: Tracked = new Map();
    track(tracked, [p(SHELL, 1, SHELL, SHELL), p(200, SHELL, 200, 200), p(201, 200, 200, 200), p(999, 1, 999, 999)], SHELL);
    expect([...tracked.keys()].sort()).toEqual([200, 201]);
    track(tracked, [p(201, 1, 200, 200)], SHELL); // reparented: still tracked, nothing dropped
    expect(tracked.size).toBe(2);
  });
  it("follows tracked processes' children after the shell is gone", () => {
    const tracked: Tracked = new Map([[200, "t200"]]);
    track(tracked, [p(200, 1, 200, 200), p(210, 200, 200, 200)], SHELL);
    expect(tracked.has(210)).toBe(true);
  });
});

describe("report text", () => {
  const l = [{ pid: 7, start: "s", pgid: 1, kind: "group" as const, command: "sleep 9" }, { pid: 8, start: "s", pgid: 8, kind: "escaped" as const, command: "srv" }];
  it("names both kinds and the action; empty gives nothing", () => {
    const t = leftoversText(l);
    expect(t).toContain("(group: still in the task's process group, killed at session end; escaped: left the process group, survives bg_kill and shutdown)");
    expect(t).toContain("pid 7 (group): sleep 9");
    expect(t).toContain("pid 8 (escaped): srv");
    expect(leftoversText([l[0]])).not.toContain("escaped:"); // the legend names only the kinds present (#52)
    expect(t).toContain("Action:");
    expect(leftoversText(undefined)).toBe("");
    expect(leftoversText([])).toBe("");
  });
  it("under stop names a next step that also works without bg_adopt, and claims no survival (#74)", () => {
    const fresh = leftoversText(l, "bg1", "next_turn");
    expect(fresh).toContain("escaped ones included, when your next turn ends");
    expect(fresh).toContain("call bg_adopt (id bg1 and the pid) before then");
    expect(fresh).toContain("Without that tool, start it again after that with bash run_in_background true, without & or setsid");
    expect(fresh).not.toMatch(/survives|session end/);
    expect(leftoversText([l[0]!], "bg1", "next_turn")).not.toContain("escaped");
    expect(leftoversText(l, "bg1", "unlisted")).toContain("without that tool");
  });

  it("when bg_adopt can no longer be used, says how to manage the process as a task instead (#74)", () => {
    for (const fate of ["on_delivery", "kept"] as const) {
      expect(leftoversText(l, "bg1", fate)).toContain("stop it with kill <pid> and start it again with bash run_in_background true");
    }
    expect(leftoversText(l, "bg1", "next_turn")).not.toContain("kill <pid>");
  });
  const base = { id: "bg1", command: "c", state: "exited" as const, startedAt: "", runtimeS: 1, totalBytes: 0, notify: "done" as const, notified: false, logDegraded: false };
  it("appears in notification, detail and list views only when present", () => {
    expect(notificationText({ redelivery: false, items: [{ task: { ...base, leftovers: l }, tail: [] }] })).toContain("outlived the task");
    expect(notificationText({ redelivery: false, items: [{ task: base, tail: [] }] })).not.toContain("outlived");
    expect(summaryText([{ ...base, leftovers: l }], [])).toContain("outlived the task");
    expect(summaryText([{ ...base, leftovers: l }, { ...base, id: "bg2" }])).toContain("exited (+2 left)");
    expect(summaryText([base], [])).not.toContain("outlived");
  });
});
