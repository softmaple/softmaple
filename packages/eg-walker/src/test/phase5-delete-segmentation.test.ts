import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import {
  EgWalkerEngine,
  OrdinaryDeleteSegmentation,
} from "../engine/eg-walker-engine";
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

describe("Phase 5 delete segmentation", () => {
  it("keeps DeleteIsolate by default for partial typed-run deletes", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "alice:8",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 3 },
        timestamp: 8,
      },
    ];

    const generated = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
    });

    expect(generated.text).toBe("abfgh");
    expect(generated.stats.recordSplitByReason.deleteIsolate).toBeGreaterThan(
      0,
    );
  });

  it("avoids deleteIsolate for partial typed-run deletes when enabled", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "alice:8",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 3 },
        timestamp: 8,
      },
    ];

    const generated = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
      experimentalSegmentedOrdinaryDeletes: true,
    });

    expect(generated.text).toBe("abfgh");
    expect(generated.stats.recordSplitByReason.deleteIsolate).toBe(0);
    expect(generated.stats.sequenceRecordCount).toBe(1);
    expect(generated.stats.peakSequenceRecordCount).toBe(1);
  });

  it("keeps overlapping deletes and retreat/advance correct on segmented runs", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "bob:0",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 4 },
        timestamp: 100,
      },
      {
        id: "carol:0",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 3, length: 4 },
        timestamp: 101,
      },
    ];
    const graph = EventGraph.fromEvents(events);
    const engine = new EgWalkerEngine();
    engine.generate(events, "", {
      eventOrder: events,
      eventGraph: graph,
      experimentalSegmentedOrdinaryDeletes: true,
    });

    expect(engine.getText()).toBe("abh");
    expect(engine.getStats().recordSplitByReason.deleteIsolate).toBe(0);

    engine.transitionPrepareView(new Set(["alice:7"]), graph);
    expect(engine.getPrepareSlice(0, engine.getPrepareLength())).toBe(
      "abcdefgh",
    );

    engine.transitionPrepareView(new Set(["bob:0", "carol:0"]), graph);
    expect(engine.getPrepareSlice(0, engine.getPrepareLength())).toBe("abh");
    expect(engine.getText()).toBe("abh");
  });

  it("still physically splits for concurrent inserts into segmented runs", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "alice:8",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 2 },
        timestamp: 8,
      },
      {
        id: "bob:0",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.INSERT, index: 4, text: "X" },
        timestamp: 9,
      },
    ];

    const generated = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
      experimentalSegmentedOrdinaryDeletes: true,
    });

    // Bob inserts at prepare-index 4 in the undeleted parent view
    // ("abcdefgh"), so X lands between "d" and "e". Alice's concurrent
    // delete of "cd" leaves "ab" + X + "efgh".
    expect(generated.text).toBe("abXefgh");
    expect(generated.stats.recordSplitByReason.deleteIsolate).toBe(0);
    expect(
      generated.stats.recordSplitByReason.concurrentInsert,
    ).toBeGreaterThan(0);
  });

  it("does not grow peak records across repeated delete retreat/advance", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefghij"),
      {
        id: "bob:0",
        parentVersion: new Set(["alice:9"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 4 },
        timestamp: 50,
      },
    ];
    const graph = EventGraph.fromEvents(events);
    const engine = new EgWalkerEngine();
    engine.generate(events, "", {
      eventOrder: events,
      eventGraph: graph,
      experimentalSegmentedOrdinaryDeletes: true,
    });

    const tip = new Set(["bob:0"]);
    const base = new Set(["alice:9"]);
    engine.transitionPrepareView(base, graph);
    const afterFirst = engine.getStats().peakSequenceRecordCount;
    const splitsAfterFirst = engine.getStats().recordSplitCount;

    for (let cycle = 0; cycle < 64; cycle++) {
      engine.transitionPrepareView(tip, graph);
      engine.transitionPrepareView(base, graph);
    }

    const after = engine.getStats();
    expect(after.peakSequenceRecordCount).toBe(afterFirst);
    expect(after.recordSplitCount).toBe(splitsAfterFirst);
    expect(after.recordSplitByReason.deleteIsolate).toBe(0);
  });
});

describe("Phase 6 segmented typed-run extension", () => {
  it("extends a partially deleted compact run without deleteIsolate", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcd"),
      {
        id: "alice:4",
        parentVersion: new Set(["alice:3"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 1, length: 1 },
        timestamp: 4,
      },
      {
        id: "alice:5",
        parentVersion: new Set(["alice:4"]),
        operation: { type: OPERATION_TYPE.INSERT, index: 3, text: "e" },
        timestamp: 5,
      },
    ];

    const compact = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
      ordinaryDeleteSegmentation: OrdinaryDeleteSegmentation.Compact,
      experimentalSegmentedTypedRunExtension: true,
    });
    const control = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
    });

    expect(compact.text).toBe(control.text);
    expect(compact.text).toBe("acde");
    expect(compact.stats.recordSplitByReason.deleteIsolate).toBe(0);
  });
});

describe("Phase 6 compact ordinary delete segmentation", () => {
  it("matches treap text and avoids deleteIsolate", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "alice:8",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 3 },
        timestamp: 8,
      },
    ];

    const treap = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
      ordinaryDeleteSegmentation: OrdinaryDeleteSegmentation.Treap,
    });
    const compact = new EgWalkerEngine().generate(events, "", {
      eventOrder: events,
      ordinaryDeleteSegmentation: OrdinaryDeleteSegmentation.Compact,
    });

    expect(compact.text).toBe(treap.text);
    expect(compact.text).toBe("abfgh");
    expect(compact.stats.recordSplitByReason.deleteIsolate).toBe(0);
    expect(compact.stats.sequenceRecordCount).toBe(1);
  });

  it("matches treap prepare/effect after overlapping deletes and transitions", () => {
    const events: GraphEvent[] = [
      ...typedEvents("alice", 0, "abcdefgh"),
      {
        id: "bob:0",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 2, length: 4 },
        timestamp: 100,
      },
      {
        id: "carol:0",
        parentVersion: new Set(["alice:7"]),
        operation: { type: OPERATION_TYPE.DELETE, index: 3, length: 4 },
        timestamp: 101,
      },
    ];
    const graph = EventGraph.fromEvents(events);
    const make = (mode: "treap" | "compact") => {
      const engine = new EgWalkerEngine();
      engine.generate(events, "", {
        eventOrder: events,
        eventGraph: graph,
        ordinaryDeleteSegmentation: mode,
      });
      return engine;
    };

    const treap = make(OrdinaryDeleteSegmentation.Treap);
    const compact = make(OrdinaryDeleteSegmentation.Compact);
    expect(compact.getText()).toBe(treap.getText());
    expect(compact.getText()).toBe("abh");

    for (const engine of [treap, compact]) {
      engine.transitionPrepareView(new Set(["alice:7"]), graph);
    }
    expect(compact.getPrepareSlice(0, compact.getPrepareLength())).toBe(
      treap.getPrepareSlice(0, treap.getPrepareLength()),
    );

    for (const engine of [treap, compact]) {
      engine.transitionPrepareView(new Set(["bob:0", "carol:0"]), graph);
    }
    expect(compact.getPrepareSlice(0, compact.getPrepareLength())).toBe(
      treap.getPrepareSlice(0, treap.getPrepareLength()),
    );
    expect(compact.getText()).toBe(treap.getText());
  });
});
