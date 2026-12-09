import { afterEach, describe, expect, it } from "vitest";
import piBg from "../../src/index.js";
import { createIdAllocator } from "../../src/core/ids.js";
import { TaskRegistry } from "../../src/core/registry.js";
import { installTaskEvents } from "../../src/pi/task-events.js";
import { createTailBuffer } from "../../src/core/tail.js";
import { keepForReload, takeKept } from "../../src/pi/reload-slot.js";
import { FakeClock, FakePi } from "../fakes/index.js";
import { w8Ctx, w8Spec } from "./w8-helpers.js";

function bridge(active = () => true) {
  const pi = new FakePi();
  const registry = new TaskRegistry({ clock: new FakeClock(), ids: createIdAllocator(0) });
  const seen: unknown[] = [];
  pi.events.on("pi-bg:task", (e) => seen.push(e));
  const off = installTaskEvents(pi.asExtensionAPI(), { registry, active });
  const query = () => { const q: { v: 1; reply?: unknown } = { v: 1 }; pi.events.emit("pi-bg:query", q); return q; };
  return { pi, registry, seen, off, query };
}

describe("task events on pi.events", () => {
  it("publishes started, backgrounded and ended in order, and a query lists the running task", () => {
    const b = bridge();
    const t = b.registry.create(w8Spec({ command: "sleep 9", startInBackground: false }));
    b.registry.dispatch(t.id, { type: "output", bytes: 4, at: 1 });
    b.registry.dispatch(t.id, { type: "handoff", reason: "user", at: 2 });
    expect(b.query().reply).toMatchObject({ v: 1, running: [{ id: t.id, command: "sleep 9", state: "background" }] });
    b.registry.dispatch(t.id, { type: "exit", code: 0, signal: null, at: 3 });
    b.registry.dispatch(t.id, { type: "exit", code: 1, signal: null, at: 4 }); // absorbed: no second ended
    expect((b.seen as { kind: string }[]).map((e) => e.kind)).toEqual(["started", "backgrounded", "ended"]);
    expect(b.seen[2]).toMatchObject({ v: 1, task: { id: t.id, state: "exited", exitCode: 0, endedAt: 3 } });
    expect(b.query().reply).toEqual({ v: 1, running: [] });
  });

  it("an inactive pi-bg leaves the reply absent (negative control: active answers)", () => {
    let on = false;
    const b = bridge(() => on);
    expect(b.query().reply).toBeUndefined();
    on = true;
    expect(b.query().reply).toEqual({ v: 1, running: [] });
  });

  it("a throwing consumer does not break pi-bg", () => {
    const b = bridge();
    b.pi.events.on("pi-bg:task", () => { throw new Error("consumer bug"); });
    expect(() => b.registry.create(w8Spec())).not.toThrow();
    expect(() => b.registry.dispatch("bg1", { type: "exit", code: 0, signal: null, at: 1 })).not.toThrow();
  });

  it("uninstall stops events and query answers", () => {
    const b = bridge();
    b.off();
    b.registry.create(w8Spec());
    expect(b.seen).toEqual([]);
    expect(b.query().reply).toBeUndefined();
  });
});

describe("wiring in the extension", () => {
  const start = async (pi: FakePi) => pi.emit("session_start", { type: "session_start", reason: "startup" }, w8Ctx(pi, { isProjectTrusted: () => false }));
  const ask = (pi: FakePi) => { const q: { v: 1; reply?: unknown } = { v: 1 }; pi.events.emit("pi-bg:query", q); return q.reply; };

  it("answers queries once started, and not when disabled by --no-bg", async () => {
    const on = new FakePi();
    piBg(on.asExtensionAPI());
    await start(on);
    expect(ask(on)).toEqual({ v: 1, running: [] });

    const off = new FakePi();
    piBg(off.asExtensionAPI());
    off.setFlag("no-bg", true);
    await start(off);
    expect(ask(off)).toBeUndefined();
  });

  it("stops answering after session_shutdown and answers again after the next session_start", async () => {
    const pi = new FakePi();
    piBg(pi.asExtensionAPI());
    await start(pi);
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    expect(ask(pi)).toBeUndefined();
    await start(pi);
    expect(ask(pi)).toEqual({ v: 1, running: [] });
  });

  it("answers nothing before session_start completes, and answers after (negative control)", async () => {
    const pi = new FakePi();
    piBg(pi.asExtensionAPI());
    expect(ask(pi)).toBeUndefined();
    await start(pi);
    expect(ask(pi)).toEqual({ v: 1, running: [] });
  });

  it("shutdown with a running task publishes its ended event before the listeners are removed", async () => {
    const alloc = createIdAllocator(0);
    const registry = new TaskRegistry({ clock: new FakeClock(), ids: alloc });
    const t = registry.create(w8Spec({ command: "sleep 99" }));
    let exit!: () => void;
    const exited = new Promise<void>((r) => { exit = r; });
    const handle = { pid: 1, exited, kill: () => { registry.dispatch(t.id, { type: "exit", code: null, signal: "SIGTERM", at: 5 }); exit(); } };
    keepForReload({ registry, runtime: new Map([[t.id, { tail: createTailBuffer(1024), timers: [], handle }]]) as never, reseed: () => {}, release: () => {} });
    const pi = new FakePi();
    piBg(pi.asExtensionAPI());
    const seen: { kind: string; task: { id: string; state: string } }[] = [];
    pi.events.on("pi-bg:task", (e) => seen.push(e as never));
    await start(pi);
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
    expect(seen.map((e) => [e.kind, e.task.id, e.task.state])).toEqual([["ended", t.id, "killed"]]);
  });
});

afterEach(() => void takeKept());
