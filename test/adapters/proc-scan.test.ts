import { describe, expect, it } from "vitest";
import { mapLimit } from "../../src/adapters/proc-scan.js";

describe("mapLimit", () => {
  it("never runs more than the limit at once and keeps input order", async () => {
    let live = 0;
    let peak = 0;
    const out = await mapLimit([...Array(50).keys()], 4, async (n) => {
      peak = Math.max(peak, ++live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      return n * 2;
    });
    expect(peak).toBe(4);
    expect(out).toEqual([...Array(50).keys()].map((n) => n * 2));
  });
  it("handles fewer items than the limit and no items", async () => {
    expect(await mapLimit([1, 2], 8, async (n) => n)).toEqual([1, 2]);
    expect(await mapLimit([], 8, async (n) => n)).toEqual([]);
  });
});
