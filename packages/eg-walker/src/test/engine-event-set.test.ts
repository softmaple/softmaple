import { describe, expect, it } from "vitest";

import { EngineEventSet } from "../engine/internals/engine-event-set";

describe("EngineEventSet", () => {
  it("covers a contiguous retained range in O(1)", () => {
    const events = new EngineEventSet();
    for (let localVersion = 10; localVersion < 20; localVersion++) {
      events.push(localVersion);
    }
    expect(events.coversRange(10, 20)).toBe(true);
    expect(events.coversRange(10, 21)).toBe(false);
    expect(events.coversRange(9, 20)).toBe(false);
    expect(events.coversRange(12, 15)).toBe(true);
  });

  it("falls back to membership for sparse engines", () => {
    const events = new EngineEventSet();
    events.push(0);
    events.push(2);
    events.push(3);
    expect(events.coversRange(2, 4)).toBe(true);
    expect(events.coversRange(0, 4)).toBe(false);
  });
});
