import { describe, expect, it } from "vitest";

import {
  IndexedSequence,
  type IndexedSequenceItem,
} from "../engine/indexed-sequence";
import {
  emptySequenceOpStats,
  SEQUENCE_OP_AGGREGATE_CATEGORIES,
} from "../engine/internals/sequence-op-stats";
import { unindexed } from "./test-helpers";

interface Item extends IndexedSequenceItem<Item> {
  readonly id: string;
  prepare: number;
  effect: number;
}

const item = (id: string, prepare = 1, effect = 1): Item =>
  unindexed({ id, prepare, effect });

describe("IndexedSequence sequence-op attribution", () => {
  it("keeps fine-grained counters at zero until profiling is enabled", () => {
    const sequence = new IndexedSequence<Item>(
      (value) => value.prepare,
      (value) => value.effect,
      [item("a"), item("b"), item("c")],
    );
    sequence.beginWeightBatch();
    sequence.refreshInBatch(sequence.at(0)!);
    sequence.refreshInBatch(sequence.at(1)!);
    sequence.endWeightBatch();

    const stats = sequence.getSequenceOpStats();
    expect(stats.weightRefresh + stats.weightNoOp).toBe(0);
    expect(sequence.getStructuralOperationCount()).toBeGreaterThan(0);
  });

  it("disables fine-grained counters when profiling is turned off", () => {
    const items = [item("a"), item("b"), item("c")];
    const sequence = new IndexedSequence<Item>(
      (value) => value.prepare,
      (value) => value.effect,
      items,
    );
    sequence.enableSequenceOpProfiling();
    sequence.restoreSequenceOpStats(emptySequenceOpStats());
    expect(sequence.itemAfter(items[0]!)).toBe(items[1]!);
    expect(sequence.getSequenceOpStats().cursorHit).toBeGreaterThan(0);

    sequence.setSequenceOpProfiling(false);
    sequence.restoreSequenceOpStats(emptySequenceOpStats());
    expect(sequence.itemAfter(items[0]!)).toBe(items[1]!);
    expect(sequence.isSequenceOpProfilingEnabled()).toBe(false);
    expect(sequence.getSequenceOpStats().cursorHit).toBe(0);
  });

  it("attributes aggregate categories that sum to the structural count", () => {
    const sequence = new IndexedSequence<Item>(
      (value) => value.prepare,
      (value) => value.effect,
      [item("a"), item("b"), item("c"), item("d")],
    );
    sequence.enableSequenceOpProfiling();
    sequence.restoreSequenceOpStats(emptySequenceOpStats());
    sequence.restoreStructuralOperationCount(0);

    const first = sequence.at(0)!;
    const second = sequence.at(1)!;
    sequence.beginWeightBatch();
    sequence.refreshInBatch(first);
    sequence.refreshInBatch(second);
    // Second refresh of an unchanged item is a no-op weight update.
    sequence.refreshInBatch(second);
    sequence.endWeightBatch();
    expect(sequence.itemAfter(first)).toBe(second);
    first.prepare = 0;
    sequence.beginWeightBatch();
    sequence.refreshInBatch(first);
    sequence.endWeightBatch();

    const stats = sequence.getSequenceOpStats();
    const aggregateSum = SEQUENCE_OP_AGGREGATE_CATEGORIES.reduce(
      (sum, category) => sum + stats[category],
      0,
    );
    expect(aggregateSum).toBe(sequence.getStructuralOperationCount());
    expect(stats.weightRefresh).toBeGreaterThan(0);
    expect(stats.weightNoOp).toBeGreaterThan(0);
    expect(stats.cursorHit + stats.cursorMiss).toBeGreaterThan(0);
  });

  it("invalidates leaf location after a structural insert shifts neighbours", () => {
    const items = [item("a"), item("b"), item("c")];
    const sequence = new IndexedSequence<Item>(
      (value) => value.prepare,
      (value) => value.effect,
      items,
    );
    sequence.enableSequenceOpProfiling();
    expect(sequence.itemAfter(items[0]!)).toBe(items[1]!);
    const inserted = item("x");
    expect(sequence.insertAfter(items[0]!, inserted)).toBe(true);
    // Cursor must still resolve the shifted neighbour correctly.
    expect(sequence.itemAfter(items[0]!)).toBe(inserted);
    expect(sequence.itemAfter(inserted)).toBe(items[1]!);
    const stats = sequence.getSequenceOpStats();
    expect(stats.cursorHit + stats.cursorMiss).toBeGreaterThan(0);
  });
});
