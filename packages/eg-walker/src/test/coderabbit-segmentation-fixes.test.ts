import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import { EventGraph } from "../graph/event-graph";
import {
  EgWalkerEngine,
  OrdinaryDeleteSegmentation,
} from "../engine/eg-walker-engine";
import { SegmentedPlaceholderState } from "../engine/internals/segmented-placeholder";
import type { GraphEvent } from "../types";

const event = (
  id: string,
  parents: ReadonlyArray<string>,
  operation: GraphEvent["operation"],
  timestamp: number,
): GraphEvent => ({
  id,
  parentVersion: new Set(parents),
  operation,
  timestamp,
});

describe("CodeRabbit segmentation review fixes", () => {
  it("extends the treap tail slice when content length grows", () => {
    let serial = 0;
    const state = new SegmentedPlaceholderState<object>(
      3,
      "seg:0",
      () => `seg:${serial++}`,
    );
    expect(state.logicalSegments()).toHaveLength(1);
    expect(state.logicalSegments()[0]!.end).toBe(3);
    const slice = state.createInitialPhysicalSlice();
    expect(slice.end).toBe(3);

    state.extendContentLength(2);
    const after = state.logicalSegments();
    expect(after).toHaveLength(1);
    expect(after[0]!.end).toBe(5);
    expect(state.effectLength).toBe(5);
    expect(state.prepareLength).toBe(5);
    expect(slice.end).toBe(5);
    expect(slice.prepareLength).toBe(5);
    expect(slice.effectLength).toBe(5);
  });

  it("appends a fresh logical segment when the covered tail cannot grow in place", () => {
    let serial = 1;
    const state = new SegmentedPlaceholderState<object>(
      3,
      "seg:0",
      () => `seg:${serial++}`,
    );
    const slice = state.createInitialPhysicalSlice();
    state.deletePrepareVisible(0, 3, 3);
    expect(state.prepareLength).toBe(0);
    expect(state.effectLength).toBe(0);

    state.extendContentLength(2);
    expect(state.length).toBe(5);
    expect(state.prepareLength).toBe(2);
    expect(state.effectLength).toBe(2);
    expect(slice.end).toBe(5);
    expect(state.logicalSegments().length).toBeGreaterThan(1);
  });

  it("keeps recovery peak at least the restored record count", () => {
    const graph = new EventGraph();
    const events: GraphEvent[] = [
      event(
        "alice:0",
        [],
        { type: OPERATION_TYPE.INSERT, index: 0, text: "abcd" },
        1,
      ),
      event(
        "bob:0",
        ["alice:0"],
        { type: OPERATION_TYPE.DELETE, index: 1, length: 1 },
        2,
      ),
    ];
    for (const next of events) {
      graph.addEvent(next);
    }
    const engine = new EgWalkerEngine();
    engine.generate(events, "", {
      eventGraph: graph,
      ordinaryDeleteSegmentation: OrdinaryDeleteSegmentation.Compact,
      collectTransformedOperations: false,
    });
    const recovery = engine.captureRecoveryState();
    expect(recovery.ordinaryDeleteSegmentation).toBe(
      OrdinaryDeleteSegmentation.Compact,
    );
    expect(recovery.sequenceRecords.length).toBeGreaterThan(1);
    const restored = EgWalkerEngine.fromRecoveryState(recovery, graph);
    expect(restored.getStats().peakSequenceRecordCount).toBeGreaterThanOrEqual(
      recovery.sequenceRecords.length,
    );
  });

  it("preserves compact segmentation across in-memory recovery", () => {
    const graph = new EventGraph();
    const insert = event(
      "alice:0",
      [],
      { type: OPERATION_TYPE.INSERT, index: 0, text: "ab" },
      1,
    );
    graph.addEvent(insert);
    const engine = new EgWalkerEngine();
    engine.generate([insert], "", {
      eventGraph: graph,
      ordinaryDeleteSegmentation: OrdinaryDeleteSegmentation.Compact,
      experimentalSegmentedTypedRunExtension: true,
      collectTransformedOperations: false,
    });
    const recovery = engine.captureRecoveryState();
    expect(recovery.experimentalSegmentedTypedRunExtension).toBe(true);
    const restored = EgWalkerEngine.fromRecoveryState(recovery, graph);
    const del = event(
      "bob:0",
      ["alice:0"],
      { type: OPERATION_TYPE.DELETE, index: 0, length: 1 },
      2,
    );
    graph.addEvent(del);
    restored.applyEvent(del, graph);
    expect(restored.getStats().recordSplitByReason.deleteIsolate).toBe(0);
  });
});
