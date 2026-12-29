import { describe, expect, it } from "vitest";
import { checkpointToSave } from "./runner.js";

describe("checkpointToSave", () => {
  const previous = { highWater: "2026-10-04" };
  const next = { highWater: "2026-12-13" };

  it("advances only when every item was read", () => {
    expect(checkpointToSave(0, next, previous)).toBe(next);
    expect(checkpointToSave(1, next, previous)).toBe(previous);
  });

  it("carries the previous mark forward, and stays null on a failed first run", () => {
    expect(checkpointToSave(0, null, previous)).toBe(previous);
    expect(checkpointToSave(1, next, null)).toBeNull();
  });
});
