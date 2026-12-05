import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import { EgWalkerEngine } from "../engine/eg-walker-engine";
import { EventGraph } from "../graph/event-graph";
import type { GraphEvent } from "../types";

const typedEvents = (
  agent: string,
  startSequence: number,
  text: string,
): GraphEvent[] =>
  Array.from(text, (character, offset) => {
    const sequence = startSequence + offset;
    const id = `${agent}:${sequence}`;
    const parentVersion =
      sequence === 0
        ? new Set<string>()
        : new Set([`${agent}:${sequence - 1}`]);
    return {
      id,
      parentVersion,
      operation: {
        type: OPERATION_TYPE.INSERT,
        index: sequence,
        text: character,
      },
      timestamp: sequence,
    };
  });

describe("Phase 4 prepare fragmentation", () => {
  it("counts prepare-isolate splits for partial typed-run transitions", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "bob:0",
        parentVersion: new Set(["alice:2"]),
        operation: { type: OPERATION_TYPE.INSERT, index: 3, text: "x" },
        timestamp: 100,
      },
    ];

    const generated = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
    });

    expect(generated.stats.recordSplitByReason.prepareIsolate).toBeGreaterThan(
      0,
    );
    expect(generated.stats.recordSplitByReason.concurrentInsert).toBe(0);
  });

  it("does not grow peak records across repeated equivalent prepare transitions", () => {
    // Synthetic workload: advance into a concurrent branch and retreat back
    // to the shared prefix many times. Prepare-isolate splits that never
    // rejoin would make peak sequence records climb with each cycle.
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefghij"),
      {
        id: "bob:0",
        parentVersion: new Set(["alice:4"]),
        operation: { type: OPERATION_TYPE.INSERT, index: 5, text: "x" },
        timestamp: 50,
      },
    ];
    const graph = EventGraph.fromEvents(events);
    const engine = new EgWalkerEngine();
    engine.generate(events, "", { eventOrder: events, eventGraph: graph });

    const shared = new Set(["alice:4"]);
    const bobTip = new Set(["bob:0"]);
    engine.transitionPrepareView(shared, graph);
    const afterFirst = engine.getStats().peakSequenceRecordCount;
    const splitsAfterFirst = engine.getStats().recordSplitCount;

    for (let cycle = 0; cycle < 64; cycle++) {
      engine.transitionPrepareView(bobTip, graph);
      engine.transitionPrepareView(shared, graph);
    }

    const after = engine.getStats();
    // Peak may rise on the first isolating transition, but equivalent
    // retreat/advance cycles must not keep fragmenting the sequence.
    expect(after.peakSequenceRecordCount).toBe(afterFirst);
    expect(after.recordSplitCount).toBe(splitsAfterFirst);
  });
});
