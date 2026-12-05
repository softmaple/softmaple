import { describe, expect, it } from "vitest";

import { CompactOrdinaryVisibilityState } from "../engine/internals/compact-ordinary-visibility";

describe("CompactOrdinaryVisibilityState", () => {
  it("coalesces adjacent equivalent segments after cover-only retreat/advance", () => {
    let next = 0;
    const state = new CompactOrdinaryVisibilityState<object>(
      8,
      `seg:${next++}`,
      () => `seg:${next++}`,
    );
    const slice = state.createInitialPhysicalSlice();
    slice.attachOwner({});

    // Cover-only adjustments leave effect visibility intact, so the whole
    // span can collapse back to one logical segment.
    state.adjustPrepareRange(2, 6, 1);
    expect(state.logicalSegmentCount).toBe(3);
    state.adjustPrepareRange(2, 6, -1);

    expect(state.prepareLength).toBe(8);
    expect(state.effectLength).toBe(8);
    expect(state.logicalSegmentCount).toBe(1);
    expect(state.segmentCountDistribution().lengths).toEqual([8]);
  });

  it("keeps distinct covers for overlapping deletes without infinite coalescing", () => {
    let next = 0;
    const state = new CompactOrdinaryVisibilityState<object>(
      8,
      `seg:${next++}`,
      () => `seg:${next++}`,
    );
    state.createInitialPhysicalSlice().attachOwner({});

    state.applyDeleteRange(2, 6);
    state.applyDeleteRange(3, 5);

    expect(state.prepareLengthInRange(0, 8)).toBe(4);
    expect(state.logicalSegmentCount).toBeGreaterThan(1);
    expect(state.logicalSegmentCount).toBeLessThanOrEqual(8);
  });
});
