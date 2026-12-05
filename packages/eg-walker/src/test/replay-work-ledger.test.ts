import { describe, expect, it } from "vitest";

import { OPERATION_TYPE } from "../constants/operation-types";
import { EgWalkerReplica } from "../core/replica";
import {
  emptyReplayWorkLedger,
  replayWorkRatios,
  splitExecutedReplaySuffix,
  splitReplaySuffix,
} from "../core/internals/replay-work-ledger";
import { EgWalkerEngine } from "../engine/eg-walker-engine";
import { EventGraph } from "../graph/event-graph";
import type { GraphEvent } from "../types";

const linearEvents = (author: string, count: number): GraphEvent[] => {
  const events: GraphEvent[] = [];
  let parent: ReadonlySet<string> = new Set();
  for (let i = 0; i < count; i++) {
    const event: GraphEvent = {
      id: `${author}:${i}`,
      parentVersion: parent,
      operation: { type: OPERATION_TYPE.INSERT, index: i, text: "x" },
      timestamp: i,
    };
    events.push(event);
    parent = new Set([event.id]);
  }
  return events;
};

describe("replay work ledger", () => {
  it("starts empty", () => {
    expect(emptyReplayWorkLedger()).toEqual({
      newlyIntegratedEvents: 0,
      replayEventApplications: 0,
      historicalEventReapplications: 0,
      newEventsProcessedThroughReplay: 0,
      executedReplayEventApplications: 0,
      executedHistoricalEventReapplications: 0,
      executedNewEventsProcessedThroughReplay: 0,
      fullReplayEpisodes: 0,
      partialReplayEpisodes: 0,
    });
  });

  it("turns sequence-op profiling off on a later generate without diagnostics", () => {
    const graph = new EventGraph();
    const concurrent: GraphEvent[] = [
      {
        id: "alice:0",
        parentVersion: new Set(),
        operation: { type: OPERATION_TYPE.INSERT, index: 0, text: "a" },
        timestamp: 0,
      },
      {
        id: "bob:0",
        parentVersion: new Set(),
        operation: { type: OPERATION_TYPE.INSERT, index: 0, text: "b" },
        timestamp: 1,
      },
    ];
    for (const next of concurrent) graph.addEvent(next);
    const engine = new EgWalkerEngine();
    engine.generate(concurrent, "", {
      eventGraph: graph,
      diagnoseSequenceOps: true,
      collectTransformedOperations: false,
    });
    expect(engine.captureRecoveryState().diagnoseSequenceOps).toBe(true);
    expect(
      Object.values(engine.getStats().sequenceOpStats).some(
        (count) => count > 0,
      ),
    ).toBe(true);

    engine.generate(concurrent, "", {
      eventGraph: graph,
      diagnoseSequenceOps: false,
      collectTransformedOperations: false,
    });
    expect(engine.captureRecoveryState().diagnoseSequenceOps).toBeUndefined();
    expect(
      Object.values(engine.getStats().sequenceOpStats).every(
        (count) => count === 0,
      ),
    ).toBe(true);
  });

  it("splits suffix into historical and newly received portions", () => {
    expect(splitReplaySuffix(100, 40, 10)).toEqual({
      suffixLength: 60,
      historicalInSuffix: 50,
      newInSuffix: 10,
    });
    expect(splitReplaySuffix(10, 0, 10)).toEqual({
      suffixLength: 10,
      historicalInSuffix: 0,
      newInSuffix: 10,
    });
    expect(splitReplaySuffix(50, 50, 5)).toEqual({
      suffixLength: 0,
      historicalInSuffix: 0,
      newInSuffix: 0,
    });
  });

  it("estimates executed suffix from retained base ahead of checkpoint", () => {
    // Checkpoint at 40, retained base advanced to 90, receive 10 into a
    // 100-event graph: credited historical is large; executed historical is 0.
    expect(splitReplaySuffix(100, 40, 10)).toEqual({
      suffixLength: 60,
      historicalInSuffix: 50,
      newInSuffix: 10,
    });
    expect(splitExecutedReplaySuffix(100, 90, 10)).toEqual({
      suffixLength: 10,
      historicalInSuffix: 0,
      newInSuffix: 10,
    });
  });

  it("computes ratios only when newly integrated events exist", () => {
    expect(
      replayWorkRatios({
        newlyIntegratedEvents: 0,
        replayEventApplications: 10,
        historicalEventReapplications: 8,
        newEventsProcessedThroughReplay: 2,
        executedReplayEventApplications: 4,
        executedHistoricalEventReapplications: 2,
        executedNewEventsProcessedThroughReplay: 2,
        fullReplayEpisodes: 1,
        partialReplayEpisodes: 0,
      }),
    ).toEqual({
      totalReplayRatio: null,
      historicalReplayAmplification: null,
      newEventReplayRatio: null,
    });
    expect(
      replayWorkRatios({
        newlyIntegratedEvents: 10,
        replayEventApplications: 60,
        historicalEventReapplications: 50,
        newEventsProcessedThroughReplay: 10,
        executedReplayEventApplications: 40,
        executedHistoricalEventReapplications: 30,
        executedNewEventsProcessedThroughReplay: 10,
        fullReplayEpisodes: 0,
        partialReplayEpisodes: 1,
      }),
    ).toEqual({
      totalReplayRatio: 6,
      historicalReplayAmplification: 5,
      newEventReplayRatio: 1,
    });
  });

  it("credits linear remote apply as newly integrated without historical replay", () => {
    const replica = new EgWalkerReplica("reader");
    replica.applyRemoteEvents(linearEvents("alice", 5));
    const stats = replica.getReplayStats();
    expect(stats.newlyIntegratedEvents).toBe(5);
    expect(stats.historicalEventReapplications).toBe(0);
    expect(stats.replayEventApplications).toBe(0);
    expect(stats.newEventsProcessedThroughReplay).toBe(0);
    expect(stats.incrementalApplies).toBe(5);
    expect(stats.totalReplayRatio).toBe(0);
    expect(stats.historicalReplayAmplification).toBe(0);
  });

  it("attributes concurrent merge suffix to historical plus new-through-replay", () => {
    const replica = new EgWalkerReplica("reader");
    replica.applyRemoteEvents(linearEvents("alice", 5));
    replica.insert(5, "L");
    replica.applyRemoteEvent({
      id: "bob:0",
      parentVersion: new Set(["alice:4"]),
      operation: { type: OPERATION_TYPE.INSERT, index: 5, text: "R" },
      timestamp: 10,
    });
    const stats = replica.getReplayStats();
    // 5 remote + 1 local + 1 concurrent remote
    expect(stats.newlyIntegratedEvents).toBe(7);
    expect(stats.partialReplays).toBe(1);
    // Suffix after checkpoint for the concurrent event: alice:4..bob plus local
    // path credits partialReplayEvents === 2 in the existing stats test.
    expect(stats.partialReplayEvents).toBe(2);
    expect(stats.replayEventApplications).toBe(2);
    expect(stats.historicalEventReapplications).toBe(1);
    expect(stats.newEventsProcessedThroughReplay).toBe(1);
    // When the retained base matches the selected checkpoint, executed-*
    // equals the checkpoint-keyed credits.
    expect(stats.executedReplayEventApplications).toBe(
      stats.replayEventApplications,
    );
    expect(stats.executedHistoricalEventReapplications).toBe(
      stats.historicalEventReapplications,
    );
    expect(stats.executedNewEventsProcessedThroughReplay).toBe(
      stats.newEventsProcessedThroughReplay,
    );
    expect(stats.historicalReplayAmplification).toBeCloseTo(1 / 7);
    expect(stats.replayEpisodeDiags).toEqual([]);
  });

  it("retains compact episode diagnostics when enabled", () => {
    const replica = new EgWalkerReplica("reader", "", undefined, {
      diagnoseReplayEpisodes: true,
    });
    replica.applyRemoteEvents(linearEvents("alice", 5));
    replica.insert(5, "L");
    replica.applyRemoteEvent({
      id: "bob:0",
      parentVersion: new Set(["alice:4"]),
      operation: { type: OPERATION_TYPE.INSERT, index: 5, text: "R" },
      timestamp: 10,
    });
    const diags = replica.getReplayStats().replayEpisodeDiags;
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      kind: "partial",
      batchReceivedEvents: 1,
      suffixLength: 2,
      historicalInSuffix: 1,
      newInSuffix: 1,
      engineReconstructed: true,
    });
  });

  it("rolls ledger counters back with a failed remote batch", () => {
    const replica = new EgWalkerReplica("reader");
    replica.applyRemoteEvents(linearEvents("alice", 3));
    const before = replica.getReplayStats();
    expect(() =>
      replica.applyRemoteEvents([
        {
          id: "bob:0",
          parentVersion: new Set(["alice:2"]),
          operation: { type: OPERATION_TYPE.INSERT, index: 1, text: "a" },
          timestamp: 10,
        },
        {
          id: "bob:1",
          parentVersion: new Set(["bob:0"]),
          operation: { type: OPERATION_TYPE.INSERT, index: 99, text: "x" },
          timestamp: 11,
        },
      ]),
    ).toThrow();
    expect(replica.getReplayStats()).toEqual(before);
  });
});
